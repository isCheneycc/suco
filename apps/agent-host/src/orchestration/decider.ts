import { deliver } from "./communicationDecider.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ACTIVE_TASK_STATUSES,
  type ArtifactRef,
  type Command,
  type FailedAssetBinding,
  FRESH_ENVIRONMENT_SETTINGS,
  type InlineAssetBinding,
  type PermissionMode,
  type ProviderId,
  Settings,
  type SettingsPatch,
  stashDocHasVisibleContent,
  TASK_DELIVERABLES_MAX,
  type Thread,
} from "@suco/protocol";
import { assertNever } from "@suco/shared";
import { reference } from "../resources/model.ts";
import { initialWorkspace, localId } from "../workspaces/binding.ts";
import { bindWorkspace, removedWorkspaces } from "./workspaceDecider.ts";
import * as conversation from "./conversationDecider.ts";
import * as files from "./fileDecider.ts";
import * as rewind from "./rewindDecider.ts";
import * as side from "./sideDecider.ts";
import * as tasks from "./taskDecider.ts";
import type { LegacyUiUndoLookup } from "./legacyUiUndo.ts";
import type { QueueAssetUndoSnapshot } from "./queueAssetUndo.ts";
import type { ReadModel } from "./readModel.ts";
import { CommandRejected, type EventDraft } from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ActiveTaskGeneration {
  readonly generation: number;
  readonly originSince: number;
}

/**
 * Synchronous Host admission checks consulted by real decision branches before committing external commands.
 * Pure domain deciders report the concrete target/permission they are about to act on; the Host enforces
 * provider availability, identity epochs, capability support, and live session deliverability without
 * duplicating domain branching or leaking Registry/RPC concerns into orchestration.
 */
export interface CommandAdmission {
  /** Rejects if `provider` cannot accept new work or cannot enforce `permissionMode`. */
  checkExecution(provider: ProviderId, permissionMode: PermissionMode): void;
  /** Rejects if `provider` is blocked on an account/runtime identity change since the request began. */
  checkIdentity(provider: ProviderId): void;
  /** Rejects if a live message-question reply cannot be delivered on `provider` under `permissionMode`. */
  checkQuestionReply(
    provider: ProviderId,
    permissionMode: PermissionMode,
    threadId: string,
    sourceItemId: string,
  ): void;
}

export interface DecideContext {
  environmentId: string;
  scratchRoot: string;
  readModel: ReadModel;
  now: number;
  /** Ids for entities the Host creates (turns). Recorded in the events, so replay never calls it. */
  newId: () => string;
  /** Read-only check for Host-local in-memory undo evidence of recently withdrawn legacy UI queue entries. */
  legacyUiUndo?: LegacyUiUndoLookup;
  /** Derived from the sender's own outputs at dispatch, never supplied by the caller. */
  deliveryArtifacts?: ArtifactRef[];
  /** Closed inline asset bindings pre-resolved at dispatch for `thread.sendMessage` / `thread.deliver`. */
  inlineAssets?: {
    readonly inlineAssets?: readonly InlineAssetBinding[];
    readonly failedAssets?: readonly FailedAssetBinding[];
    readonly assetBindingTruncated?: true;
  };
  /** Incrementally updated closed inline asset bindings precomputed at dispatch for `queue.edit`. */
  editedInlineAssets?: {
    readonly inlineAssets: readonly InlineAssetBinding[];
    readonly failedAssets: readonly FailedAssetBinding[];
    readonly assetBindingTruncated: boolean;
  };
  /** Trusted Host-held undo snapshots of closed inline asset bindings keyed by `messageId` for `queue.restore`. */
  restoredInlineAssets?: ReadonlyMap<string, QueueAssetUndoSnapshot>;
  /**
   * Synchronous in-memory Host check: true if `provider` is blocked on an identity/source change or had a
   * confirmed identity change since `since`. Consulted only on automatic delivery boundaries, never persisted.
   */
  providerIdentityChangedSince?: (provider: ProviderId, since: number) => boolean;
  /** In-memory start record for an active task's current generation (unaffected by updatedAt/startedAt churn). */
  taskGenerationStart?: (taskId: string, generation: number) => ActiveTaskGeneration | undefined;
  /** Synchronous Host admission checks supplied for external RPC commands. */
  admission?: CommandAdmission;
}

/**
 * Turns one command into the events it causes, or refuses it. Pure apart from reading projections: no I/O, so
 * the Orchestrator can run it inside the write transaction. An empty result means "already in that state".
 */
export function decide(command: Command, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  switch (command.type) {
    case "worktree.commit": {
      const { workspace, action, remove } = command;
      if (
        !workspace.managed ||
        workspace.kind !== "worktree" ||
        !workspace.projectId ||
        !readModel.project(workspace.projectId) ||
        workspace.environmentId !== ctx.environmentId
      )
        throw new CommandRejected("invalid_workspace", "invalid worktree ownership");
      const saved = readModel.workspace(workspace.id);
      if (action === "create") {
        if (
          saved ||
          !workspace.sourceWorkspaceId ||
          readModel.workspace(workspace.sourceWorkspaceId)?.projectId !== workspace.projectId
        )
          throw new CommandRejected("invalid_workspace", "invalid worktree source");
        return [{ type: "workspace.created", payload: { workspace } }];
      }
      if (!saved || saved.checkoutId !== workspace.checkoutId || !saved.managed)
        throw new CommandRejected("invalid_workspace", "worktree changed");
      const events: EventDraft[] = [];
      if (action !== "remove") events.push({ type: "workspace.updated", payload: { workspace } });
      if (remove) events.push({ type: "workspace.removed", payload: { workspaceId: workspace.id } });
      return events;
    }
    case "artifact.publish": {
      const { artifact, revision, manifest } = command.publication;
      const source = revision.sourceTurnId;
      if (
        artifact.environmentId !== ctx.environmentId ||
        !readModel.thread(artifact.threadId) ||
        (artifact.turnId !== null && readModel.turn(artifact.turnId)?.threadId !== artifact.threadId) ||
        (source !== null && readModel.turn(source)?.threadId !== artifact.threadId)
      )
        throw new CommandRejected("resource_invalid", "invalid artifact owner");
      if (command.intent === "deliver") {
        if (artifact.role === "capture") {
          throw new CommandRejected("resource_invalid", "cannot deliver a tool capture artifact");
        }
        const turn = source !== null ? readModel.turn(source) : undefined;
        if (
          !turn ||
          turn.threadId !== artifact.threadId ||
          turn.status !== "running" ||
          turn.interruptRequestedAt !== null
        ) {
          throw new CommandRejected("turn_stale", "Publishing deliverables requires a running turn");
        }
        if (turn.taskId !== null && turn.generation !== null) {
          const deliveredIds = readModel.taskDeliverableArtifactIds(artifact.threadId, turn.taskId, turn.generation);
          if (!deliveredIds.has(artifact.id) && deliveredIds.size >= TASK_DELIVERABLES_MAX) {
            throw new CommandRejected(
              "deliverables_limit_exceeded",
              `At most ${TASK_DELIVERABLES_MAX} distinct deliverables are allowed per task generation; combine related files into a multi-file bundle or revise an existing deliverable`,
            );
          }
        }
        const deliveryItemId = command.deliveryItemId ?? ctx.newId();
        if (readModel.messageIdTaken(deliveryItemId)) {
          throw new CommandRejected("message_exists", `delivery item ${deliveryItemId} already exists`);
        }
        const artifactRef = reference(artifact, revision, manifest);
        return [
          { type: "artifact.published", payload: command.publication },
          {
            type: "item.recorded",
            payload: {
              item: {
                id: deliveryItemId,
                threadId: artifact.threadId,
                turnId: source!,
                ordinal: conversation.takeOrdinal(ctx, artifact.threadId),
                kind: "artifact_delivery",
                resources: [artifactRef],
                createdAt: now,
                updatedAt: now,
              },
            },
          },
        ];
      }
      return [{ type: "artifact.published", payload: command.publication }];
    }
    case "annotation.record":
      if (command.annotation.environmentId !== ctx.environmentId)
        throw new CommandRejected("resource_invalid", "wrong annotation environment");
      return [{ type: "annotation.recorded", payload: { annotation: command.annotation } }];
    case "project.create": {
      if (readModel.project(command.projectId)) {
        throw new CommandRejected("project_exists", `project ${command.projectId} already exists`);
      }
      const taken = readModel.projectByPath(command.path);
      if (taken) throw new CommandRejected("project_path_taken", `${command.path} is already project ${taken.id}`);
      const workspace = initialWorkspace(
        ctx.environmentId,
        localId(command.projectId),
        command.projectId,
        command.path,
        now,
      );
      return [
        { type: "workspace.created", payload: { workspace } },
        {
          type: "project.created",
          payload: {
            project: { id: command.projectId, name: command.name, defaultWorkspaceId: workspace.id, createdAt: now },
          },
        },
      ];
    }
    case "project.rename": {
      const project = requireProject(readModel, command.projectId);
      if (project.name === command.name) return [];
      return [{ type: "project.renamed", payload: { projectId: project.id, name: command.name, updatedAt: now } }];
    }
    case "project.delete": {
      const project = requireProject(readModel, command.projectId);
      const threads = checkDeletion(readModel, command);
      return [
        ...endOrphanedTasks(ctx, threads),
        ...threads.map((t) => ({ type: "thread.deleted", payload: { threadId: t.id } }) as const),
        { type: "project.deleted", payload: { projectId: project.id } },
        ...removedWorkspaces(readModel, threads, project.id),
      ];
    }
    case "thread.create": {
      if (readModel.thread(command.threadId)) {
        throw new CommandRejected("thread_exists", `thread ${command.threadId} already exists`);
      }
      if (command.projectId !== null) requireProject(readModel, command.projectId);
      const parent = command.parentThreadId ? requireLiveParent(readModel, command.parentThreadId) : null;
      if (parent?.origin === "side")
        throw new CommandRejected("side_invalid", "a side chat has no child conversations");
      // The parent's context as it is now, read with the first turn: its records so far, after its last `/clear` (one
      // still pending leaves nothing). Nothing there: the child starts blank after all.
      const summary = parent && command.contextMode === "with_summary";
      const through = summary ? readModel.nextItemOrdinal(parent.id) - 1 : 0;
      const after = !summary ? 0 : parent.contextClearPending ? through : readModel.contextStart(parent.id) - 1;
      const binding = bindWorkspace(ctx, command.projectId, command.threadId, parent, command.workspaceId);
      return [
        ...binding.events,
        {
          type: "thread.created",
          payload: {
            thread: {
              id: command.threadId,
              workspaceId: binding.workspace.id,
              projectId: command.projectId,
              title: command.title,
              parentThreadId: parent?.id ?? null,
              rootThreadId: parent?.rootThreadId ?? command.threadId,
              // Depth counts delegations only: a child conversation of the user's may delegate as far as
              // its parent may, whatever the sidebar shows it under.
              depth: parent?.depth ?? 0,
              origin: "user",
              model: command.model,
              permissionMode: command.permissionMode,
              pinnedAt: null,
              archivedAt: null,
              archivedWith: null,
              contextClearPending: false,
              userMessagedAt: null,
              promotedAt: null,
              parentSummaryThrough: through > after ? through : null,
              parentSummaryAfter: through > after ? after : null,
              groupId: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        },
      ];
    }
    case "thread.rename": {
      const thread = requireThread(readModel, command.threadId);
      if (thread.title === command.title) return [];
      return [{ type: "thread.renamed", payload: { threadId: thread.id, title: command.title, updatedAt: now } }];
    }
    case "group.create": {
      if (readModel.group(command.groupId)) {
        throw new CommandRejected("group_exists", `group ${command.groupId} already exists`);
      }
      return [
        {
          type: "group.created",
          payload: { group: { id: command.groupId, name: command.name, createdAt: now, updatedAt: now } },
        },
      ];
    }
    case "group.rename": {
      const group = requireGroup(readModel, command.groupId);
      if (group.name === command.name) return [];
      return [{ type: "group.renamed", payload: { groupId: group.id, name: command.name, updatedAt: now } }];
    }
    case "group.delete":
      return [{ type: "group.deleted", payload: { groupId: requireGroup(readModel, command.groupId).id } }];
    case "thread.setGroup": {
      const thread = requireThread(readModel, command.threadId);
      if (command.groupId !== null) requireGroup(readModel, command.groupId);
      if (thread.groupId === command.groupId) return [];
      return [{ type: "thread.groupChanged", payload: { threadId: thread.id, groupId: command.groupId } }];
    }
    case "thread.setPinned": {
      const thread = requireThread(readModel, command.threadId);
      if ((thread.pinnedAt !== null) === command.pinned) return [];
      return [
        {
          type: "thread.pinSet",
          payload: { threadId: thread.id, pinnedAt: command.pinned ? now : null, updatedAt: now },
        },
      ];
    }
    case "thread.setPromoted": {
      const thread = requireThread(readModel, command.threadId);
      if (thread.origin === "user" || thread.origin === "side") {
        throw new CommandRejected(
          "thread_not_delegated",
          `thread ${thread.id} is the user's own: only delegated threads are brought into the sidebar`,
        );
      }
      if ((thread.promotedAt !== null) === command.promoted) return [];
      if (command.promoted && thread.archivedAt !== null) {
        throw new CommandRejected("thread_archived", `thread ${thread.id} is archived`);
      }
      return [
        {
          type: "thread.promotedSet",
          payload: { threadId: thread.id, promotedAt: command.promoted ? now : null },
        },
      ];
    }
    case "thread.archive": {
      const thread = requireThread(readModel, command.threadId);
      const targets = [thread, ...(command.includeChildren ? readModel.descendants(thread.id) : [])].filter(
        (t) => t.archivedAt === null,
      );
      return targets.flatMap((t) => [
        {
          type: "thread.archived",
          payload: { threadId: t.id, archivedAt: now, archivedWith: t.id === thread.id ? null : thread.id },
        } as const,
        ...conversation.pauseQueueForArchive(readModel, t.id, now),
      ]);
    }
    case "thread.unarchive": {
      const thread = requireThread(readModel, command.threadId);
      const along = command.withArchivedWith
        ? readModel.descendants(thread.id).filter((t) => t.archivedAt !== null && t.archivedWith === thread.id)
        : [];
      return [thread, ...along]
        .filter((t) => t.archivedAt !== null)
        .map((t) => ({ type: "thread.unarchived", payload: { threadId: t.id, updatedAt: now } }) as const);
    }
    case "thread.delete": {
      requireThread(readModel, command.threadId);
      const threads = checkDeletion(readModel, command);
      return [
        ...endOrphanedTasks(ctx, threads),
        ...threads.map((t) => ({ type: "thread.deleted", payload: { threadId: t.id } }) as const),
        ...removedWorkspaces(readModel, threads),
      ];
    }
    case "thread.setModel": {
      const thread = requireThread(readModel, command.threadId);
      if (isDeepStrictEqual(thread.model, command.model)) return [];
      const nextThread = { ...thread, model: command.model, updatedAt: now };
      return [
        { type: "thread.modelSet", payload: { threadId: thread.id, model: command.model, updatedAt: now } },
        ...(command.model.provider !== thread.model.provider
          ? conversation.reprepareQueueForModelChange(ctx, nextThread)
          : []),
      ];
    }
    case "thread.setPermissionMode": {
      const thread = requireThread(readModel, command.threadId);
      if (thread.permissionMode === command.permissionMode) return [];
      const nextThread = { ...thread, permissionMode: command.permissionMode, updatedAt: now };
      return [
        {
          type: "thread.permissionModeSet",
          payload: { threadId: thread.id, permissionMode: command.permissionMode, updatedAt: now },
        },
        ...conversation.pauseQueueForPermissionChange(ctx, nextThread),
      ];
    }
    case "thread.retryCodex":
      return conversation.retryCodex(command, ctx);
    case "thread.sendMessage":
      return conversation.sendMessage(command, ctx);
    case "thread.replyMessageQuestion":
      return conversation.replyMessageQuestion(command, ctx);
    case "thread.clearContext":
      return conversation.clearContext(command, ctx);
    case "thread.setGeneratedTitle":
      return conversation.setGeneratedTitle(command, ctx);
    case "turn.markUndone":
      return conversation.markUndone(command, ctx);
    case "queue.edit":
      return conversation.editQueued(command, ctx);
    case "queue.remove":
      return conversation.removeQueued(command, ctx);
    case "queue.sendNow":
      return conversation.sendNow(command, ctx);
    case "queue.resume":
      return conversation.resumeQueue(command, ctx);
    case "queue.restore":
      return conversation.restoreQueued(command, ctx);
    case "tasks.interrupt":
    case "turn.interrupt":
      return conversation.interrupt(command, ctx);
    case "request.respond":
      return conversation.respond(command, ctx);
    case "host.recover":
      return conversation.recover(ctx);
    case "settings.update": {
      const inspected = readModel.inspectSettings();
      if (inspected.status === "corrupt") {
        throw new CommandRejected("settings_corrupt", inspected.error);
      }
      if (inspected.status === "unsupported_version") {
        throw new CommandRejected("settings_unsupported_version", inspected.error);
      }
      const current = inspected.settings;
      const rawProviderModesIsObject =
        inspected.raw !== null &&
        Object.hasOwn(inspected.raw, "providerPermissionModes") &&
        typeof inspected.raw.providerPermissionModes === "object" &&
        inspected.raw.providerPermissionModes !== null &&
        !Array.isArray(inspected.raw.providerPermissionModes);
      const rawEffortOverridesIsObject =
        inspected.raw !== null &&
        Object.hasOwn(inspected.raw, "effortOverrides") &&
        typeof inspected.raw.effortOverrides === "object" &&
        inspected.raw.effortOverrides !== null &&
        !Array.isArray(inspected.raw.effortOverrides);
      const mergedEffortOverrides = { ...current.effortOverrides };
      if (command.patch.effortOverrides !== undefined) {
        for (const [key, value] of Object.entries(command.patch.effortOverrides)) {
          if (value === null) delete mergedEffortOverrides[key];
          else if (value !== undefined) mergedEffortOverrides[key] = value;
        }
      }
      const parsed = Settings.parse({
        ...current,
        ...command.patch,
        providerRuntimes: { ...current.providerRuntimes, ...command.patch.providerRuntimes },
        providerPermissionModes: { ...current.providerPermissionModes, ...command.patch.providerPermissionModes },
        effortOverrides: mergedEffortOverrides,
        speedPreferences: { ...current.speedPreferences, ...command.patch.speedPreferences },
      });
      const next: Settings = {
        ...parsed,
        disabledProviders: [...new Set(parsed.disabledProviders)],
      };
      if (next.defaultProjectId !== null && next.defaultProjectId !== current.defaultProjectId) {
        requireProject(readModel, next.defaultProjectId);
      }
      const touchesInvalidField = inspected.invalidFields.some(
        (field) => Object.hasOwn(command.patch, field) && command.patch[field] !== undefined,
      );
      const touchesInvalidProviderMode =
        command.patch.providerPermissionModes !== undefined &&
        inspected.invalidProviderModes.some((provider) =>
          Object.hasOwn(command.patch.providerPermissionModes!, provider),
        );
      if (isDeepStrictEqual(next, current) && !touchesInvalidField && !touchesInvalidProviderMode) return [];
      const normalizedPatch: SettingsPatch = { ...command.patch };
      if (normalizedPatch.disabledProviders !== undefined) {
        normalizedPatch.disabledProviders = next.disabledProviders;
      }
      if (
        normalizedPatch.providerPermissionModes !== undefined &&
        inspected.raw !== null &&
        Object.hasOwn(inspected.raw, "providerPermissionModes") &&
        !rawProviderModesIsObject
      ) {
        normalizedPatch.providerPermissionModes = next.providerPermissionModes;
      }
      if (
        normalizedPatch.effortOverrides !== undefined &&
        inspected.raw !== null &&
        Object.hasOwn(inspected.raw, "effortOverrides") &&
        !rawEffortOverridesIsObject
      ) {
        normalizedPatch.effortOverrides = next.effortOverrides;
      }
      return [{ type: "settings.changed", payload: { settings: next, patch: normalizedPatch } }];
    }
    case "data.clear": {
      if (
        readModel.activeTurns().length > 0 ||
        readModel.tasks().some((t) => ACTIVE_TASK_STATUSES.includes(t.status)) ||
        readModel.pendingDeliveryRequests().length > 0
      ) {
        throw new CommandRejected("threads_running", "stop active turns and tasks before clearing environment data");
      }
      // Children before parents, as deletes go; then the projects and the groups, then the settings.
      const threads = readModel.threads().toSorted((a, b) => b.depth - a.depth);
      const inspected = readModel.inspectSettings();
      const shouldResetSettings =
        inspected.status !== "ok" || !isDeepStrictEqual(inspected.settings, FRESH_ENVIRONMENT_SETTINGS);
      return [
        ...threads.map((t) => ({ type: "thread.deleted", payload: { threadId: t.id } }) as const),
        ...readModel.projects().map((p) => ({ type: "project.deleted", payload: { projectId: p.id } }) as const),
        ...readModel.workspaces().map((w) => ({ type: "workspace.removed", payload: { workspaceId: w.id } }) as const),
        ...readModel.groups().map((g) => ({ type: "group.deleted", payload: { groupId: g.id } }) as const),
        ...readModel
          .composerStashes()
          .map((s) => ({ type: "stash.deleted", payload: { stashId: s.id, preserveResources: false } }) as const),
        ...(shouldResetSettings
          ? [{ type: "settings.changed", payload: { settings: FRESH_ENVIRONMENT_SETTINGS } } as const]
          : []),
      ];
    }
    case "stash.create": {
      if (readModel.stash(command.stashId)) {
        throw new CommandRejected("stash_exists", `stash ${command.stashId} already exists`);
      }
      const resources = command.resources ?? [];
      if (command.text.trim() === "" && !stashDocHasVisibleContent(command.doc.json) && resources.length === 0) {
        throw new CommandRejected("empty_message", "a stash needs text or an attachment");
      }
      return [
        {
          type: "stash.created",
          payload: {
            stash: {
              id: command.stashId,
              doc: command.doc,
              text: command.text,
              resources,
              source: command.source,
              createdAt: now,
            },
          },
        },
      ];
    }
    case "stash.delete": {
      if (!readModel.stash(command.stashId)) {
        throw new CommandRejected("stash_not_found", `stash ${command.stashId} does not exist`);
      }
      return [{ type: "stash.deleted", payload: { stashId: command.stashId, preserveResources: true } }];
    }
    case "stash.restore": {
      if (readModel.stash(command.stash.id)) return [];
      if (
        command.stash.text.trim() === "" &&
        !stashDocHasVisibleContent(command.stash.doc.json) &&
        command.stash.resources.length === 0
      ) {
        throw new CommandRejected("empty_message", "a stash needs text or an attachment");
      }
      return [{ type: "stash.created", payload: { stash: command.stash } }];
    }
    case "threads.archiveIdle": {
      const { retention } = readModel.settings();
      if (retention === "forever") return [];
      const before = now - Number(retention) * DAY_MS;
      return readModel.idleRootThreads(before).flatMap((id) => {
        const descendants = readModel.descendants(id).filter((t) => t.archivedAt === null);
        return [
          { type: "thread.archived", payload: { threadId: id, archivedAt: now, archivedWith: null } } as const,
          ...conversation.pauseQueueForArchive(readModel, id, now),
          ...descendants.flatMap((t) => [
            { type: "thread.archived", payload: { threadId: t.id, archivedAt: now, archivedWith: id } } as const,
            ...conversation.pauseQueueForArchive(readModel, t.id, now),
          ]),
        ];
      });
    }
    case "thread.bindNative":
      return conversation.bindNative(command, ctx);
    case "thread.rollBack":
      return rewind.rollBack(command, ctx);
    case "thread.fork":
      return rewind.fork(command, ctx);
    case "side.destroy":
      return side.destroySide(command, ctx);
    case "side.open":
      return side.openSide(command, ctx);
    case "side.promote":
      return side.promoteSide(command, ctx);
    case "thread.invite":
      return conversation.invite(command, ctx);
    case "turn.markStarted":
      return conversation.markStarted(command, ctx);
    case "turn.markHandoff":
      return conversation.markHandoff(command, ctx);
    case "turn.setChecklist":
      return conversation.setChecklist(command, ctx);
    case "task.delegate":
      return tasks.delegate(command, ctx);
    case "task.followup":
      return tasks.followup(command, ctx);
    case "task.recordScopeCheck":
      return tasks.recordScopeCheck(command, ctx);
    case "task.cancel":
      return tasks.cancel(command, ctx);
    case "thread.deliver":
      return deliver(command, ctx);
    case "thread.reportToParent":
      return tasks.reportToParent(command, ctx);
    case "turn.adopt":
      return conversation.adopt(command, ctx);
    case "turn.markSteered":
      return conversation.markSteered(command, ctx);
    case "turn.markCompleted":
      return conversation.markCompleted(command, ctx);
    case "queue.markSteerFailed":
      return conversation.markSteerFailed(command, ctx);
    case "queue.markSteerUncertain":
      return conversation.markSteerUncertain(command, ctx);
    case "queue.prepareResolved":
      return conversation.resolveQueuePrepare(command, ctx);
    case "queue.pauseForProviderChange":
      return conversation.pauseQueueForProviderChange(command, ctx);
    case "item.record":
      return conversation.recordItem(command, ctx);
    case "request.record":
      return conversation.recordRequest(command, ctx);
    case "request.markCancelled":
      return conversation.markRequestCancelled(command, ctx);
    case "request.markDelivery":
      return conversation.markRequestDelivery(command, ctx);
    case "files.captureTurn": {
      const { set } = command.capture;
      const turn = readModel.turn(set.turnId);
      if (
        !turn ||
        turn.completedAt === null ||
        turn.workspaceId !== set.workspaceId ||
        turn.workspaceVersion !== set.workspaceVersion ||
        set.environmentId !== ctx.environmentId ||
        (readModel.turnCapture(turn.id)?.set.captureVersion ?? 0) >= set.captureVersion
      )
        return [];
      return [{ type: "files.turnCaptured", payload: command.capture }];
    }
    case "files.recordTouches":
      return files.recordTouches(command, ctx);
    case "files.markConflictsNotified":
      return files.markConflictsNotified(command, ctx);
    default:
      return assertNever(command, "unknown command");
  }
}

function requireProject(readModel: ReadModel, id: string) {
  const project = readModel.project(id);
  if (!project) throw new CommandRejected("project_not_found", `project ${id} not found`);
  return project;
}

function requireGroup(readModel: ReadModel, id: string) {
  const group = readModel.group(id);
  if (!group) throw new CommandRejected("group_not_found", `group ${id} not found`);
  return group;
}

/** The conversation a new child conversation goes under: there and not archived. */
function requireLiveParent(readModel: ReadModel, id: string): Thread {
  const parent = readModel.thread(id);
  if (!parent) throw new CommandRejected("parent_not_found", `parent conversation ${id} not found`);
  if (parent.archivedAt !== null) {
    throw new CommandRejected("parent_archived", `parent conversation ${id} is archived`);
  }
  return parent;
}

function requireThread(readModel: ReadModel, id: string) {
  const thread = readModel.thread(id);
  if (!thread) throw new CommandRejected("thread_not_found", `thread ${id} not found`);
  return thread;
}

/**
 * Tasks run by threads about to be deleted for a requester that stays: they end as cancelled (the requester's
 * delegation block keeps the record, "child deleted"), so none stays running with no child to run it.
 */
function endOrphanedTasks(ctx: DecideContext, threads: readonly Thread[]): EventDraft[] {
  const gone = new Set(threads.map((t) => t.id));
  const events: EventDraft[] = [];
  for (const thread of threads) {
    const task = ctx.readModel.taskOfChild(thread.id);
    if (task && !gone.has(task.requesterThreadId)) events.push(...tasks.cancelTask(ctx, task, true, new Set(), gone));
  }
  return events;
}

export type DeleteCommand = Extract<Command, { type: "thread.delete" | "project.delete" }>;
/** What a delete removes is decided by its target alone. */
export type DeletionScope = { type: "thread.delete"; threadId: string } | { type: "project.delete"; projectId: string };

/**
 * The threads a delete removes, children before parents. A thread takes its descendants, except one
 * archived on its own ("archive a child to keep it": `archivedWith` null), which stays with everything under it.
 * A project takes every thread in it, archived ones included, each with its descendants as above (also those in
 * other projects). `threads.deletionPreview` and the RPC layer's stop before the delete use this too.
 */
export function deletionTargets(readModel: ReadModel, command: DeletionScope): Thread[] {
  // Refuse at preview, before stopping any running turns, and again in the transaction.
  if (
    command.type === "project.delete" &&
    readModel.workspaces().some((w) => w.projectId === command.projectId && w.kind === "worktree" && w.managed)
  )
    throw new CommandRejected("workspace_in_use", "remove managed worktrees before deleting the project");
  const roots =
    command.type === "thread.delete"
      ? [readModel.thread(command.threadId)].filter((t) => t !== undefined)
      : readModel.threadsInProject(command.projectId);
  if (command.type === "thread.delete" && roots[0]?.origin === "side") {
    throw new CommandRejected("side_invalid", "use side.destroy for a shared side chat");
  }
  const doomed = new Map<string, Thread>();
  for (const root of roots) {
    doomed.set(root.id, root);
    const kept = new Set<string>();
    // Parents come before children, so whether a parent stays is known when its children are reached.
    for (const d of readModel.descendants(root.id)) {
      if (kept.has(d.parentThreadId ?? "") || (d.archivedAt !== null && d.archivedWith === null)) kept.add(d.id);
      else doomed.set(d.id, d);
    }
  }
  return [...doomed.values()].toSorted((a, b) => b.depth - a.depth);
}

/** Identifies a set of ids, so a confirmation of it stays a small fixed size however many there are. */
export function digestIds(ids: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([...new Set(ids)].toSorted()))
    .digest("hex");
}

export const deletionDigest = (threads: readonly Thread[]): string => digestIds(threads.map((t) => t.id));

/** Refuses a delete whose set changed since the user confirmed it. */
export function checkConfirmed(command: DeleteCommand, threads: readonly Thread[]): void {
  if (command.confirmed.digest === deletionDigest(threads)) return;
  throw new CommandRejected(
    "deletion_scope_changed",
    `the ${threads.length} thread(s) the delete would remove are not the ones that were confirmed`,
  );
}

/**
 * The threads the delete removes, refused if they changed since the confirmation or one of them is running:
 * the RPC layer stops them first, and one that started again meanwhile must not lose its turn's record.
 */
function checkDeletion(readModel: ReadModel, command: DeleteCommand): Thread[] {
  const threads = deletionTargets(readModel, command);
  checkConfirmed(command, threads);
  const running = threads.filter((t) => readModel.activeTurn(t.id)).length;
  if (running > 0) throw new CommandRejected("threads_running", `${running} thread(s) to delete are running`);
  return threads;
}
