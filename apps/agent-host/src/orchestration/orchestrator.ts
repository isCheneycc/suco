import { contains, assertManagedCheckout } from "../workspaces/checkoutIdentity.ts";
import { join } from "node:path";
import { assertDisjointManagedRoots, SessionDrafts } from "../resources/sessionDrafts.ts";
import {
  isArtifactRevisionAuthorized,
  isUserInputAuthorized,
  isWorkspaceSnapshotAuthorized,
} from "../resources/access.ts";
import { classifyAssetResolveError } from "../resources/assets.ts";
import { deliveryArtifacts } from "../resources/delivery.ts";
import { ResourceStore } from "../resources/store.ts";
import { clearFileEvidence, linkFileEffect } from "../checkpoints/fileEvidence.ts";
import { RestorePlans } from "../checkpoints/restorePlans.ts";
import { randomUUID } from "node:crypto";
import {
  ACTIVE_TASK_STATUSES,
  type ArtifactRef,
  Command,
  type CommandAck,
  type FailedAssetBinding,
  formatAssetUri,
  Id,
  INTERNAL_COMMAND_ID_PREFIX,
  type InlineAssetBinding,
  type OrchestrationEvent,
  type ProviderId,
  type RequestDeliveryStatus,
  type ResourceRef,
  type Workspace,
} from "@suco/protocol";
import { createFailedAssetCollector, recordInlineAssets, updateInlineAssetsForEdit } from "../sessions/recordAssets.ts";
import { type Database, environmentId, transaction } from "../storage/db.ts";
import { defaultScratchRoot } from "../storage/workspaces.ts";
import { archiveSnapshot, archiveReactor, CODEX_ARCHIVE, CodexArchives } from "./codexArchives.ts";
import { deliveryParties } from "./communicationDecider.ts";
import { type ActiveTaskGeneration, type CommandAdmission, decide } from "./decider.ts";
import { EventStore } from "./eventStore.ts";
import { intentDigest } from "./intentDigest.ts";
import { LegacyUiUndoStore, type LegacyUiUndoOptions, type LegacyUiUndoTransaction } from "./legacyUiUndo.ts";
import type { ResolvedMessageQuestionAnswer } from "./messageQuestions.ts";
import { project } from "./projector.ts";
import {
  QueueAssetUndoStore,
  type QueueAssetUndoOptions,
  type QueueAssetUndoSnapshot,
  type QueueAssetUndoTransaction,
} from "./queueAssetUndo.ts";
import { ReadModel } from "./readModel.ts";
import { CommandRejected, type Reactor } from "./types.ts";

export interface OrchestratorOptions {
  scratchRoot?: string;
  resourcesRoot?: string;
  draftsRoot?: string;
  knownProviders?: readonly ProviderId[];
  /** Maps committed events to outbox effects; none by default. */
  reactor?: Reactor;
  now?: () => number;
  newId?: () => string;
  /** Bounds for in-memory undo evidence of actively withdrawn legacy UI queue entries. */
  legacyUiUndo?: LegacyUiUndoOptions;
  /** Bounds for in-memory undo snapshots of closed inline asset bindings on withdrawn queue entries. */
  queueAssetUndo?: QueueAssetUndoOptions;
  /**
   * Synchronous in-memory Host check: true if `provider` is blocked on an identity/source change or had a
   * confirmed identity change since `since`. Passed through to `DecideContext` for automatic delivery guards.
   */
  providerIdentityChangedSince?: (provider: string, since: number) => boolean;
  /** A listener threw after a commit; the commit itself stands. */
  onListenerError?: (error: unknown) => void;
}

/** A command with its id: a client's (validated as `CommandEnvelope` by the WS gateway) or an internal one. */
export interface Envelope {
  commandId: string;
  command: Command;
  /** Bound by the Host before path resolution or secret redaction. Never read from the wire. */
  identity?: CommandIdentity;
  /** Synchronous Host-side admission checks for external RPC commands. Never read from the wire. */
  admission?: CommandAdmission;
  rpcResult?: unknown;
  /**
   * Internal Host opt-out for ephemeral, randomly-keyed commands (e.g. `SessionManager`'s `item.record`)
   * with no retry/idempotency semantics so they do not accumulate permanent `command_receipts` rows.
   * Defaults to `true`. Never accepted from wire envelopes.
   */
  recordReceipt?: boolean;
}

export interface CommandIdentity {
  actorId: string;
  digest: string;
}

export function assertSameCommand(stored: CommandIdentity, incoming: CommandIdentity) {
  if (stored.actorId !== incoming.actorId || stored.digest !== incoming.digest) {
    throw new CommandRejected("command_conflict", "command id belongs to a different actor or intent");
  }
}

/** Host-local transient data bound to one committed batch; never enters SQLite, event payloads, or WS. */
export interface CommittedLocalData {
  readonly questionAnswers?: ReadonlyMap<string, readonly ResolvedMessageQuestionAnswer[]>;
}

/** In-memory only. Delayed execution must recheck the issuing device, even after the socket has closed. */
export type CommittedListener = (
  events: readonly OrchestrationEvent[],
  authorize?: () => void,
  local?: CommittedLocalData,
) => void;

/**
 * Command → events → projections + command receipt + outbox, all in one SQLite transaction.
 * Dispatch is synchronous end to end, so commands are serialized by construction and listeners see events in
 * sequence order right after they commit.
 */
export class Orchestrator {
  readonly environmentId: string;
  readonly #scratchRoot: string;
  readonly drafts: SessionDrafts;
  readonly resources: ResourceStore;
  readonly codexArchives: CodexArchives;
  readonly readModel: ReadModel;
  readonly events: EventStore;
  readonly restorePlans: RestorePlans;
  readonly #db: Database;
  readonly #reactor: Reactor;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #listeners = new Set<CommittedListener>();
  readonly #onListenerError: (error: unknown) => void;
  readonly #legacyUiUndo: LegacyUiUndoStore;
  readonly #queueAssetUndo: QueueAssetUndoStore;
  readonly #providerIdentityChangedSince?: (provider: ProviderId, since: number) => boolean;
  readonly #activeTaskGenerations = new Map<string, ActiveTaskGeneration>();

  constructor(db: Database, options: OrchestratorOptions = {}) {
    this.#db = db;
    this.environmentId = environmentId(db);
    this.#scratchRoot = options.scratchRoot ?? defaultScratchRoot(db);
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? randomUUID;
    this.#onListenerError = options.onListenerError ?? ((error) => console.error(error));
    this.#legacyUiUndo = new LegacyUiUndoStore(options.legacyUiUndo);
    this.#queueAssetUndo = new QueueAssetUndoStore(options.queueAssetUndo);
    this.#providerIdentityChangedSince = options.providerIdentityChangedSince;
    this.readModel = new ReadModel(db, {
      knownProviders: options.knownProviders,
      environmentId: this.environmentId,
    });
    this.codexArchives = new CodexArchives(db, this.readModel, this.#now);
    const resourcesRoot = options.resourcesRoot ?? join(this.#scratchRoot, "resources");
    const draftsRoot = options.draftsRoot ?? join(this.#scratchRoot, "drafts");
    assertDisjointManagedRoots(resourcesRoot, draftsRoot);
    this.drafts = new SessionDrafts(draftsRoot, this.environmentId);
    this.resources = new ResourceStore(resourcesRoot, this, db);
    this.events = new EventStore(db);
    this.#reactor = options.reactor ?? (() => []);
    this.restorePlans = new RestorePlans(db, this.environmentId, this.#onListenerError);
  }

  /**
   * Commits a command. Throws `CommandRejected` (nothing written) when the command is invalid in the current
   * state. A commandId that was already committed returns its stored result without running it again.
   */
  dispatch(envelope: Envelope, authorize?: () => void): CommandAck {
    return this.dispatchAll([envelope], undefined, authorize)[0]!;
  }

  /**
   * Commits several commands in one transaction, all or nothing: if any is rejected, none is written.
   * `alsoInTransaction` runs inside the same transaction after the commands (the Effect Worker marks its outbox
   * row done there, so an effect's commands and its completion commit together).
   */
  dispatchAll(
    envelopes: readonly Envelope[],
    alsoInTransaction?: () => void,
    authorize?: () => void,
    afterCommit?: (acks: CommandAck[]) => void,
  ): CommandAck[] {
    const committed: OrchestrationEvent[] = [];
    const questionAnswers = new Map<string, readonly ResolvedMessageQuestionAnswer[]>();
    const legacyUiUndoTx = this.#legacyUiUndo.beginTransaction();
    const queueAssetUndoTx = this.#queueAssetUndo.beginTransaction();
    const taskGenTx = new ActiveTaskGenerationTx(this.#activeTaskGenerations);
    const acks = transaction(this.#db, () => {
      const results = envelopes.map((envelope) =>
        this.#apply(envelope, committed, questionAnswers, legacyUiUndoTx, queueAssetUndoTx, taskGenTx),
      );
      alsoInTransaction?.();
      return results;
    });
    legacyUiUndoTx.commit();
    queueAssetUndoTx.commit();
    taskGenTx.commit();
    afterCommit?.(acks);
    if (committed.length > 0) {
      const local: CommittedLocalData | undefined = questionAnswers.size > 0 ? { questionAnswers } : undefined;
      for (const listener of this.#listeners) {
        try {
          listener(committed, authorize, local);
        } catch (error) {
          this.#onListenerError(error);
        }
      }
    }
    return acks;
  }

  identity(actorId: string, intent: unknown): CommandIdentity {
    const digest = intentDigest([this.environmentId, intent]);
    return { actorId, digest };
  }

  clearScope(): string {
    return this.identity("host", [
      "clear",
      this.events.headSequence(),
      this.events.meta("clear_epoch"),
      this.resources.ids().toSorted(),
    ]).digest;
  }

  rpcResult(commandId: string, identity: CommandIdentity): unknown {
    if (!this.receipt(commandId, identity)) return undefined;
    const result = this.#db
      .prepare("SELECT result_json FROM command_receipts WHERE command_id=?")
      .get(commandId)?.result_json;
    if (typeof result !== "string") throw new CommandRejected("command_conflict", "no RPC result for this command");
    return JSON.parse(result);
  }

  /** RPCs such as a stop of an already completed turn can succeed without a domain event. */
  recordResult(commandId: string, identity: CommandIdentity, method: string, result: unknown): void {
    if (this.receipt(commandId, identity)) return;
    this.#db
      .prepare(
        "INSERT INTO command_receipts(command_id,actor_id,command_digest,command_type,committed_at,result_json) VALUES(?,?,?,?,?,?)",
      )
      .run(commandId, identity.actorId, identity.digest, method, this.#now(), JSON.stringify(result));
  }

  /** Unscoped lookups are only for internal bookkeeping such as recovery. */
  receipt(commandId: string, identity?: CommandIdentity): CommandAck | undefined {
    const row = this.#db
      .prepare("SELECT last_sequence,actor_id,command_digest FROM command_receipts WHERE command_id = ?")
      .get(commandId);
    if (!row) {
      if (identity) {
        const op = this.#db
          .prepare(
            "SELECT actor_id,json_extract(result_json,'$.digest') AS digest FROM worktree_operations WHERE command_id=?",
          )
          .get(commandId);
        if (op) assertSameCommand({ actorId: String(op.actor_id), digest: String(op.digest) }, identity);
      }
      return;
    }
    if (identity)
      assertSameCommand({ actorId: row.actor_id as string, digest: row.command_digest as string }, identity);
    return { sequence: row.last_sequence as number | null, duplicate: true };
  }

  hasReceiptFor(commandId: string, actorId: string) {
    const row = this.#db.prepare("SELECT actor_id FROM command_receipts WHERE command_id=?").get(commandId);
    if (!row) return false;
    if (row.actor_id !== actorId) throw new CommandRejected("command_conflict", "another actor owns this receipt");
    return true;
  }

  /** The stored provider delivery outcome for a committed `request.respond` command receipt, if any. */
  receiptDeliveryStatus(commandId: string): RequestDeliveryStatus | null {
    const row = this.#db.prepare("SELECT delivery_status FROM command_receipts WHERE command_id = ?").get(commandId) as
      | { delivery_status: string | null }
      | undefined;
    return (row?.delivery_status as RequestDeliveryStatus | null) ?? null;
  }

  /** Records the provider delivery outcome on a committed `request.respond` command receipt (carries no plaintext). */
  setReceiptDelivery(commandId: string, status: "delivered" | "failed" | "uncertain"): void {
    this.#db.prepare("UPDATE command_receipts SET delivery_status = ? WHERE command_id = ?").run(status, commandId);
  }

  #verifyExecution(w: Workspace) {
    if (w.kind !== "worktree") return;
    try {
      assertManagedCheckout(w);
    } catch (error) {
      throw new CommandRejected("invalid_workspace", "checkout changed: " + String(error));
    }
  }

  /** Runs inside the caller's transaction. */
  #apply(
    envelope: Envelope,
    committed: OrchestrationEvent[],
    questionAnswers: Map<string, readonly ResolvedMessageQuestionAnswer[]>,
    legacyUiUndoTx: LegacyUiUndoTransaction,
    queueAssetUndoTx: QueueAssetUndoTransaction,
    taskGenTx: ActiveTaskGenerationTx,
  ): CommandAck {
    // Validated here, the one entry every writer goes through (RPC, effects, later harness events), so no
    // source can store what the protocol forbids (lone surrogates, untrimmed titles, …). Throws, writing nothing.
    const commandId = Id.parse(envelope.commandId);
    const command = Command.parse(envelope.command);
    const recordReceipt = envelope.recordReceipt ?? true;
    if (!recordReceipt) {
      if (
        command.type !== "item.record" ||
        !commandId.startsWith(`${INTERNAL_COMMAND_ID_PREFIX}session:`) ||
        envelope.rpcResult !== undefined ||
        envelope.admission !== undefined ||
        (envelope.identity !== undefined && envelope.identity.actorId !== "host")
      ) {
        throw new Error(`recordReceipt: false is not permitted for command ${command.type} (${commandId})`);
      }
    }
    const actorId = envelope.identity?.actorId ?? "host";
    const identity = recordReceipt ? (envelope.identity ?? this.identity("host", command)) : undefined;
    if (recordReceipt) {
      const existing = this.receipt(commandId, identity);
      if (existing) return existing;
    }

    if (
      (command.type === "project.delete" || command.type === "data.clear") &&
      this.#db.prepare("SELECT 1 FROM worktree_operations WHERE status='pending' LIMIT 1").get()
    )
      throw new CommandRejected("workspace_in_use", "worktree operation in progress");
    if (command.type === "data.clear") {
      if (command.environmentId !== this.environmentId)
        throw new CommandRejected("environment_mismatch", "wrong target environment");
      if (command.expectedScope !== this.clearScope()) {
        throw new CommandRejected("deletion_scope_changed", "environment changed since confirmation");
      }
      this.resources.clear();
      this.#db.exec(
        "DELETE FROM worktree_operations; DELETE FROM outbox; DELETE FROM codex_archives; UPDATE command_receipts SET result_json = NULL WHERE result_json IS NOT NULL",
      );
    }
    const now = this.#now();
    const initialReceiptDelivery: RequestDeliveryStatus | null =
      command.type === "request.respond"
        ? this.readModel.request(command.requestId)?.request.kind === "delegation_approval"
          ? "delivered"
          : "pending"
        : null;
    if ((command.type === "task.delegate" || command.type === "task.followup") && command.inputResources?.length) {
      const sourceId =
        command.type === "task.delegate" ? command.threadId : this.readModel.task(command.taskId)?.requesterThreadId;
      const source = sourceId && this.readModel.thread(sourceId);
      if (!source || source.archivedAt !== null)
        throw new CommandRejected("thread_not_found", "attachment source is unavailable");
      for (const ref of command.inputResources) {
        // An input pin may have disappeared since selection (e.g. during a worktree checkout).
        if (!this.resources.staged(ref)) this.resources.assets.transferSource(formatAssetUri(ref), source);
        this.resources.commit(ref, `agent:${source.id}`, source.workspaceId, source.id);
      }
    }
    if (command.type === "stash.create" && command.resources?.length) {
      const sourceThread = command.source.threadId ? this.readModel.thread(command.source.threadId) : undefined;
      command.resources = command.resources.map((ref) =>
        this.resources.commit(ref, actorId, sourceThread?.workspaceId ?? "", sourceThread?.id),
      );
    }
    if (command.type === "stash.restore" && command.stash.resources.length) {
      for (const ref of command.stash.resources) this.resources.read(ref);
    }
    let deliveryRefs: ArtifactRef[] | undefined;
    let inlineAssets:
      | {
          readonly inlineAssets?: readonly InlineAssetBinding[];
          readonly failedAssets?: readonly FailedAssetBinding[];
          readonly assetBindingTruncated?: true;
        }
      | undefined;
    let editedInlineAssets:
      | {
          readonly inlineAssets: readonly InlineAssetBinding[];
          readonly failedAssets: readonly FailedAssetBinding[];
          readonly assetBindingTruncated: boolean;
        }
      | undefined;
    let restoredInlineAssets: ReadonlyMap<string, QueueAssetUndoSnapshot> | undefined;
    if (command.type === "thread.deliver") {
      const senderId = deliveryParties(this.readModel, command).sender.id;
      deliveryRefs = deliveryArtifacts(this.resources, senderId, command.text, command.attachments);
      if (command.text.includes("suco://")) {
        const allowedRevisionIds = new Set(deliveryRefs.map((ref) => ref.revisionId));
        inlineAssets = recordInlineAssets(
          this.resources.assets,
          senderId,
          command.turnId,
          command.text,
          undefined,
          (ref) => ref.kind === "artifact_revision" && allowedRevisionIds.has(ref.revisionId),
        );
      }
    } else if (
      command.type === "thread.sendMessage" &&
      command.text.includes("suco://") &&
      this.readModel.thread(command.threadId)
    ) {
      inlineAssets = recordInlineAssets(this.resources.assets, command.threadId, undefined, command.text);
    } else if (command.type === "queue.edit") {
      const entry = this.readModel.queueEntry(command.messageId);
      if (
        entry &&
        entry.threadId === command.threadId &&
        entry.text !== command.text &&
        this.readModel.thread(command.threadId)
      ) {
        editedInlineAssets = updateInlineAssetsForEdit(this.resources.assets, command.threadId, entry, command.text);
      }
    } else if (command.type === "queue.restore") {
      const thread = this.readModel.thread(command.threadId);
      if (thread) {
        const restored = new Map<string, QueueAssetUndoSnapshot>();
        const existingQueued = new Set(this.readModel.queue(command.threadId).map((e) => e.id));
        const seenIds = new Set<string>();
        for (const entry of command.entries) {
          // Match `buildRestoredQueue` first-entry deduplication so duplicate messageIds in one restore batch
          // can never bind a later entry's snapshot onto an earlier entry's altered text (R2-M2).
          if (seenIds.has(entry.messageId)) continue;
          seenIds.add(entry.messageId);
          if (existingQueued.has(entry.messageId) || this.readModel.messageIdTaken(entry.messageId)) continue;
          const snapshot = queueAssetUndoTx.lookup(command.threadId, entry.messageId, entry.text);
          if (!snapshot) continue;
          const keptInline: InlineAssetBinding[] = [];
          const failures = createFailedAssetCollector(snapshot.failedAssets);
          for (const binding of snapshot.inlineAssets ?? []) {
            // Re-verify live thread-level authorization at restore time so expired `edit_pin`s or lost grants
            // cannot be re-granted by `queue.restore` (R2-M1).
            let authorized = true;
            if (binding.ref.kind === "artifact_revision") {
              const artifact = this.resources.findArtifact(binding.ref.artifactId);
              authorized =
                artifact !== null &&
                isArtifactRevisionAuthorized(
                  this.readModel,
                  this.resources,
                  thread,
                  artifact,
                  binding.ref.revisionId,
                  now,
                );
            } else if (binding.ref.kind === "user_input") {
              authorized = isUserInputAuthorized(
                this.readModel,
                this.#db,
                this.environmentId,
                thread,
                binding.ref.inputId,
                { now },
              );
            } else if (binding.ref.kind === "workspace_file" && binding.ref.digest) {
              authorized = isWorkspaceSnapshotAuthorized(
                this.readModel,
                this.#db,
                this.environmentId,
                thread,
                binding.ref.workspaceId,
                binding.ref.repoPath,
                binding.ref.digest,
                { now },
              );
            }
            if (!authorized) {
              failures.add(binding.target, "outside_scope");
              continue;
            }
            try {
              this.resources.readPinned(binding.ref, thread.workspaceId, thread.id);
              keptInline.push(binding);
            } catch (error) {
              failures.add(binding.target, classifyAssetResolveError(error).reason);
            }
          }
          const truncated = snapshot.assetBindingTruncated === true || failures.truncated;
          if (keptInline.length || failures.items.length || truncated) {
            restored.set(entry.messageId, {
              ...(keptInline.length ? { inlineAssets: keptInline } : {}),
              ...(failures.items.length ? { failedAssets: failures.items } : {}),
              ...(truncated ? { assetBindingTruncated: true as const } : {}),
            });
          }
        }
        if (restored.size > 0) restoredInlineAssets = restored;
      }
    }
    const drafts = decide(command, {
      environmentId: this.environmentId,
      scratchRoot: this.#scratchRoot,
      readModel: this.readModel,
      now,
      newId: this.#newId,
      legacyUiUndo: legacyUiUndoTx,
      deliveryArtifacts: deliveryRefs,
      ...(inlineAssets ? { inlineAssets } : {}),
      ...(editedInlineAssets ? { editedInlineAssets } : {}),
      ...(restoredInlineAssets ? { restoredInlineAssets } : {}),
      providerIdentityChangedSince: this.#providerIdentityChangedSince,
      taskGenerationStart: (taskId, generation) => taskGenTx.generationStart(taskId, generation),
      ...(envelope.admission ? { admission: envelope.admission } : {}),
    });
    // A send can both enqueue and start the same message. Pin its attachments once, after admission.
    let sentResources: ResourceRef[] | undefined;
    let sequence: number | null = null;
    for (const draft of drafts) {
      // Restoring history can only reuse existing pins. Ignore duplicates exactly as the decider does.
      if (
        command.type === "thread.retryCodex" &&
        draft.type === "turn.requested" &&
        draft.payload.message.kind === "user_message"
      ) {
        for (const ref of draft.payload.message.resources)
          this.resources.readPinned(ref, draft.payload.turn.workspaceId, command.threadId);
      }
      if (command.type === "queue.restore" && draft.type === "queue.added") {
        const thread = this.readModel.thread(command.threadId)!;
        for (const ref of draft.payload.entry.resources) this.resources.readPinned(ref, thread.workspaceId, thread.id);
      }
      if (draft.type === "request.answered" && draft.payload.answer.kind === "approve") {
        const request = this.readModel.request(draft.payload.requestId)?.request;
        const task = request?.kind === "delegation_approval" ? this.readModel.task(request.taskId) : undefined;
        const id = task
          ? (task.workspaceId ?? this.readModel.thread(task.childThreadId)?.workspaceId)
          : this.readModel.thread(draft.payload.threadId)?.workspaceId;
        if (id) this.#verifyExecution(this.readModel.requireWorkspace(id));
      }
      // A binding cannot appear between the last safety check and Git removing its directory.
      if (
        draft.type === "thread.created" ||
        draft.type === "thread.forked" ||
        draft.type === "thread.sideOpened" ||
        draft.type === "turn.requested"
      ) {
        const id = draft.type === "turn.requested" ? draft.payload.turn.workspaceId : draft.payload.thread.workspaceId;
        const w = this.readModel.requireWorkspace(id);
        // Automatic wakes and queued successors must not undo a denial, cancellation or
        // completion. SessionManager refuses execution separately on a branch switch.
        const automatic =
          draft.type === "turn.requested" &&
          (draft.payload.turn.requestedBy === "system" ||
            drafts.some((d) => d.type === "turn.completed") ||
            command.type === "queue.pauseForProviderChange");
        if (!automatic) this.#verifyExecution(w);
        // A turn requested by completing its predecessor must commit with it. The
        // existing binding prevents removal and SessionManager waits on RestoreGate.
        if (
          draft.type !== "turn.requested" &&
          w.kind === "worktree" &&
          this.#db
            .prepare(
              "SELECT 1 FROM worktree_operations WHERE status='pending' AND kind IN ('remove','deliver') AND workspace_id=?",
            )
            .get(id)
        )
          throw new CommandRejected("workspace_in_use", "worktree operation in progress");
      }
      if (draft.type === "workspace.created" && draft.payload.workspace.kind === "local") {
        const path = draft.payload.workspace.path;
        if (
          this.#db
            .prepare(
              "SELECT target_path FROM worktree_operations WHERE status='pending' AND kind IN ('remove','deliver')",
            )
            .all()
            .some((row) => contains(String(row.target_path), path))
        )
          throw new CommandRejected("workspace_in_use", "worktree operation in progress");
      }
      if (draft.type === "turn.requested")
        this.restorePlans.assertWritable(this.readModel.requireWorkspace(draft.payload.turn.workspaceId));
      if (draft.type === "thread.forked")
        this.resources.validateFork(draft.payload.sourceThreadId, draft.payload.throughTurnOrdinal);
      if (draft.type === "thread.sidePromoted")
        this.resources.validatePromotion(draft.payload.sideThreadId, draft.payload.running);
      if (command.type === "thread.sendMessage" && command.resources?.length) {
        const message =
          draft.type === "queue.added"
            ? draft.payload.entry
            : draft.type === "turn.requested" && draft.payload.message.kind === "user_message"
              ? draft.payload.message
              : undefined;
        if (message?.id === command.messageId) {
          if (!sentResources) {
            const thread = this.readModel.thread(command.threadId)!;
            sentResources = command.resources.map((ref) =>
              this.resources.commit(ref, actorId, thread.workspaceId, thread.id),
            );
          }
          message.resources = sentResources;
        }
      }
      const event = this.events.append(draft, now, recordReceipt ? commandId : null);
      const snapshot = command.type === "data.clear" ? undefined : archiveSnapshot(this.readModel, event);
      legacyUiUndoTx.beforeProject(command, event, this.readModel);
      queueAssetUndoTx.beforeProject(command, event, this.readModel);
      project(this.#db, event);
      taskGenTx.observe(event, this.readModel);
      legacyUiUndoTx.afterProject(command, event, this.readModel);
      queueAssetUndoTx.afterProject(command, event);
      const archives = archiveReactor(event, snapshot);
      for (const effect of archives) this.codexArchives.supersede(effect.payload);
      for (const effect of [...this.#reactor(event), ...archives]) {
        const info = this.#db
          .prepare(
            `INSERT INTO outbox (kind, payload, source_sequence, status, available_at, created_at, updated_at)
             VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
          )
          .run(effect.kind, JSON.stringify(effect.payload), event.sequence, effect.availableAt ?? now, now, now);
        linkFileEffect(this.#db, Number(info.lastInsertRowid), effect.kind, effect.payload, event.sequence);
      }
      committed.push(event);
      if (draft.type === "queue.steerRequested" && draft.questionAnswers) {
        questionAnswers.set(draft.payload.entryId, draft.questionAnswers);
      }
      sequence = event.sequence;
    }
    if (command.type === "data.clear") {
      clearFileEvidence(this.#db);
      this.events.advanceReplayFloor(this.events.headSequence());
      legacyUiUndoTx.stageClear();
      queueAssetUndoTx.stageClear();
      taskGenTx.stageClear();
    }
    if (command.type === "host.recover") {
      this.#db
        .prepare("UPDATE command_receipts SET delivery_status = 'uncertain' WHERE delivery_status = 'pending'")
        .run();
      this.#db
        .prepare(
          `UPDATE outbox SET available_at = ?, updated_at = ?
           WHERE kind = ? AND status = 'pending' AND json_extract(payload, '$.reason') = 'rearchive'`,
        )
        .run(now, now, CODEX_ARCHIVE);
    }
    if (recordReceipt) {
      this.#db
        .prepare(
          "INSERT INTO command_receipts (command_id, command_type, last_sequence, committed_at, delivery_status, actor_id, command_digest, result_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          commandId,
          command.type,
          sequence,
          now,
          initialReceiptDelivery,
          identity!.actorId,
          identity!.digest,
          envelope.rpcResult === undefined ? null : JSON.stringify(envelope.rpcResult),
        );
    }
    return { sequence, duplicate: false };
  }

  /** Called synchronously after each commit that produced events. Returns an unsubscribe function. */
  onCommitted(listener: CommittedListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

/**
 * Transactional overlay for active task generation start timestamps so rolled-back commands never mutate
 * in-memory tracking, same-generation updates (`startedAt`/`updatedAt`/`scopeCheck`/approval) never reset
 * the generation's origin time, and terminal or deleted tasks are pruned on commit.
 */
class ActiveTaskGenerationTx {
  readonly #base: Map<string, ActiveTaskGeneration>;
  readonly #staged = new Map<string, ActiveTaskGeneration | null>();
  #cleared = false;

  constructor(base: Map<string, ActiveTaskGeneration>) {
    this.#base = base;
  }

  #get(taskId: string): ActiveTaskGeneration | undefined {
    if (this.#staged.has(taskId)) return this.#staged.get(taskId) ?? undefined;
    if (this.#cleared) return undefined;
    return this.#base.get(taskId);
  }

  generationStart(taskId: string, generation: number): ActiveTaskGeneration | undefined {
    const entry = this.#get(taskId);
    return entry && entry.generation === generation ? entry : undefined;
  }

  observe(event: OrchestrationEvent, readModel: ReadModel): void {
    if (event.type === "task.created" || event.type === "task.changed") {
      const task = event.payload.task;
      if (!ACTIVE_TASK_STATUSES.includes(task.status)) {
        this.#staged.set(task.id, null);
        return;
      }
      const prev = this.#get(task.id);
      if (prev && prev.generation === task.generation) return;
      let originSince = event.occurredAt;
      const requesterTurn = readModel.activeTurn(task.requesterThreadId);
      if (requesterTurn) {
        originSince = Math.min(originSince, requesterTurn.createdAt);
      }
      if (task.outerTaskId && task.outerGeneration !== null) {
        const outerTracked = this.generationStart(task.outerTaskId, task.outerGeneration);
        const outerOrigin = outerTracked?.originSince ?? readModel.task(task.outerTaskId)?.createdAt;
        if (outerOrigin !== undefined) {
          originSince = Math.min(originSince, outerOrigin);
        }
      }
      this.#staged.set(task.id, { generation: task.generation, originSince });
      return;
    }
    if (event.type === "thread.deleted" || event.type === "thread.rolledBack") {
      for (const taskId of this.#trackedIds()) {
        const task = readModel.task(taskId);
        if (!task || !ACTIVE_TASK_STATUSES.includes(task.status)) {
          this.#staged.set(taskId, null);
        }
      }
    }
  }

  stageClear(): void {
    this.#cleared = true;
    this.#staged.clear();
  }

  commit(): void {
    if (this.#cleared) this.#base.clear();
    for (const [taskId, entry] of this.#staged) {
      if (entry === null) this.#base.delete(taskId);
      else this.#base.set(taskId, entry);
    }
  }

  #trackedIds(): string[] {
    const ids = new Set<string>();
    if (!this.#cleared) {
      for (const id of this.#base.keys()) ids.add(id);
    }
    for (const [id, entry] of this.#staged) {
      if (entry === null) ids.delete(id);
      else ids.add(id);
    }
    return [...ids];
  }
}
