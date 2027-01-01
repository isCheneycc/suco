import { summaryWithAssetUris } from "../sessions/recordAssets.ts";
import { bindWorkspace } from "./workspaceDecider.ts";
import { createHash } from "node:crypto";
import {
  ACTIVE_TASK_STATUSES,
  type Command,
  DelegationInputs,
  cutText,
  deliverableOf,
  formatAssetUri,
  MAX_DELEGATION_DEPTH,
  MESSAGE_REFERENCES_MAX,
  modelMentionsIn,
  PARENT_REPORT_PREFIX,
  type ProviderId,
  type ResourceRef,
  SCOPE_PATHS_MAX,
  type QueueEntry,
  type RuntimeRequest,
  type Task,
  TASK_DELIVERABLES_MAX,
  TASK_SUMMARY_MAX_LENGTH,
  type Thread,
  threadReferencesIn,
  type Turn,
} from "@suco/protocol";
import { writeScopeNote } from "../delegation/writeScope.ts";
import { atLeastAsStrict, delegatedMode } from "../harnesses/permissions.ts";
import type { DecideContext } from "./decider.ts";
import { requestTurn, requireLiveThread, startNext, type TurnMessage } from "./conversationDecider.ts";
import {
  queueAdded,
  queueNow,
  queueRemoved,
  takeOrdinal,
  takeTaskNumber,
  taskEvent,
  taskNow,
  tasksRequestedNow,
  turnStaged,
} from "./staged.ts";
import { CommandRejected, type EventDraft } from "./types.ts";
import { delegationSource } from "./turnPermissions.ts";
import { waveFor, waveRequestOf } from "./waves.ts";

// Delegated tasks: a child thread created for the task, a turn per generation (the task,
// then each follow-up), and a wake-up queued on the requester when the child is done. Pure, like every decider: the
// Suco MCP tools check who may do what and then dispatch these commands.
//
// Nesting: a child that delegates while working on its own task ties the new task to that task's generation
// (`outerTaskId`, `outerGeneration`). Its task then settles only once every such task has reported back, by the
// turn that takes in the last result.

type Of<T extends Command["type"]> = Extract<Command, { type: T }>;
type DelegationRequest = Extract<RuntimeRequest, { kind: "delegation_approval" }>;
type WakeReason = "finished" | "denied" | "followup_denied" | "cancelled";

const isActive = (task: Task) => ACTIVE_TASK_STATUSES.includes(task.status);

/** Adds the running generation's elapsed time to `task.workMs`; unchanged when not running. */
function accumulatedWorkMs(task: Task, now: number): number {
  if (task.status !== "running" || task.startedAt === null) return task.workMs;
  return task.workMs + Math.max(0, now - task.startedAt);
}

/**
 * Whether the requester works on a request of the user's that names `target` with `@model` (`modelMention`): the
 * delegation is then theirs ("你指定"), also from a later turn of the same request ("have @A do it, then
 * @B review it": B is delegated once A's result woke the requester), and whatever the user locked it to (`;reply`
 * asks for an in-place reply, yet the delegation still names their model). A follow-up from the requester's own
 * requester is a new request, the agent's.
 */
function mentioned(ctx: DecideContext, requester: Thread, target: Task["target"]): boolean {
  const latest = ctx.readModel.latestRequest(requester.id);
  return (
    latest?.kind === "user_message" &&
    latest.origin === "user" &&
    modelMentionsIn(latest.text).some((m) => m.provider === target.provider && m.model === target.model)
  );
}

interface PassedThreadLinks {
  /** Legacy full-access thread references (`ReadModel.referencedThread`). */
  references: string[];
  /** Chat-only links (`ReadModel.hasChatLink`), strictly preserved as `session.kind === "links"`. */
  chatLinks: string[];
}

/**
 * Resolves conversations passed from `requester` to a child task/follow-up, merging explicit
 * `referencedThreads` with legacy `[suco-thread:<id>]` text markers:
 * - Any explicit `referencedThreads` ID that `requester` holds neither full reference nor chat-link
 *   access to (or that does not exist) is rejected with `session_unavailable`.
 * - Targets with full legacy access go to `references`; targets with chat-only access stay strictly
 *   downgraded in `chatLinks` (`session: { kind: "links", ownerId: childThreadId, ids }`) and are
 *   never escalated into `references`.
 * - Total combined count must not exceed `MESSAGE_REFERENCES_MAX`.
 */
function resolvePassedLinks(
  ctx: DecideContext,
  requester: Thread,
  text: string,
  explicitIds?: readonly string[],
  asOf?: number,
): PassedThreadLinks {
  const { readModel } = ctx;
  const hasFull = (id: string) => readModel.referencedThread(requester.id, id, asOf);
  const hasChat = (id: string) => !requester.contextClearPending && readModel.hasChatLink(requester.id, id);

  const explicit = [...new Set(explicitIds ?? [])];
  for (const id of explicit) {
    if (!readModel.thread(id) || (!hasFull(id) && !hasChat(id))) {
      throw new CommandRejected("session_unavailable", `conversation ${id} is not linked to this session`);
    }
  }

  const combined = [...new Set([...explicit, ...threadReferencesIn(text)])];
  const references: string[] = [];
  const chatLinks: string[] = [];
  for (const id of combined) {
    if (hasFull(id)) references.push(id);
    else if (hasChat(id)) chatLinks.push(id);
  }
  const total = references.length + chatLinks.length;
  if (total > MESSAGE_REFERENCES_MAX) {
    throw new CommandRejected(
      "too_many_references",
      `the task names ${total} conversations to pass on; at most ${MESSAGE_REFERENCES_MAX} fit one task or follow-up: name fewer, or split the work`,
    );
  }
  return { references, chatLinks };
}

/**
 * Resolves settled links for an approval request (`delegation_approval`): preserves full legacy `references`
 * and structured chat-only `sessionLinks` settled when the request was opened. Legacy pre-v57 pending
 * requests without `sessionLinks` conservatively receive no chat-only links rather than rescanning text
 * against post-request grants, and chat links never escalate into `references`.
 */
function passedLinksForApproval(
  ctx: DecideContext,
  requester: Thread,
  text: string,
  asOf: number,
  settledReferences?: readonly string[],
  settledSessionLinks?: readonly string[],
): PassedThreadLinks {
  const { readModel } = ctx;
  const references = (
    settledReferences ?? threadReferencesIn(text).filter((id) => readModel.referencedThread(requester.id, id, asOf))
  ).slice(0, MESSAGE_REFERENCES_MAX);
  const fullSet = new Set(references);
  const remaining = Math.max(0, MESSAGE_REFERENCES_MAX - references.length);
  const chatLinks =
    remaining === 0 || settledSessionLinks === undefined
      ? []
      : [...new Set(settledSessionLinks)].filter((id) => !fullSet.has(id)).slice(0, remaining);
  return { references, chatLinks };
}

/** The agent of a thread delegated (Suco MCP `delegate_task`). */
export function delegate(command: Of<"task.delegate">, ctx: DecideContext): EventDraft[] {
  const requester = requireLiveThread(ctx.readModel, command.threadId);
  const source = delegationSource(ctx.readModel, requester);
  const permissionMode = delegatedMode(source.authority, ctx.readModel.settings(), command.permissionMode);
  if (
    command.workspaceMode === "worktree" &&
    (!command.workspaceId || !ctx.readModel.workspace(command.workspaceId)?.managed)
  )
    throw new CommandRejected("invalid_workspace", "isolated task needs a managed worktree");
  return createTask(ctx, requester, {
    workspaceId: command.workspaceMode === "worktree" ? command.workspaceId : undefined,
    taskId: command.taskId,
    childThreadId: command.childThreadId,
    title: command.title,
    task: command.task,
    summary: command.summary,
    contextMode: command.contextMode,
    target: command.target,
    inputResources: command.inputResources ?? [],
    referencedThreads: command.referencedThreads,
    permissionMode,
    projectId: command.projectId,
    writeScope: command.writeScope ?? null,
    source: mentioned(ctx, requester, command.target) ? "user" : "agent",
    ...source,
    extraBillingSpeed: command.extraBillingSpeed,
  });
}

interface NewTask {
  inputResources: DelegationInputs;
  referencedThreads?: readonly string[] | undefined;
  workspaceId?: string | undefined;
  taskId: string;
  childThreadId: string;
  title: string;
  task: string;
  summary: string | null;
  contextMode: Task["contextMode"];
  target: Task["target"];
  permissionMode: Task["permissionMode"];
  projectId: string | null;
  writeScope: Task["writeScope"];
  source: Task["source"];
  authority: Task["permissionMode"];
  extraBillingSpeed: string | undefined;
  outerTaskId: string | null;
  outerGeneration: number | null;
}

function createTask(ctx: DecideContext, requester: Thread, input: NewTask): EventDraft[] {
  const { readModel, now } = ctx;
  if (readModel.task(input.taskId)) throw new CommandRejected("task_exists", `task ${input.taskId} already exists`);
  if (readModel.thread(input.childThreadId)) {
    throw new CommandRejected("thread_exists", `thread ${input.childThreadId} already exists`);
  }
  // Checked here too, not only by the MCP tools, which list no delegating tools at the limit.
  if (requester.depth >= MAX_DELEGATION_DEPTH) {
    throw new CommandRejected("depth_exceeded", `a conversation at depth ${requester.depth} cannot delegate`);
  }
  if (input.projectId !== null && !readModel.project(input.projectId)) {
    throw new CommandRejected("project_not_found", `project ${input.projectId} not found`);
  }
  const passed = resolvePassedLinks(ctx, requester, input.task, input.referencedThreads);
  const request = waveRequestOf(readModel.latestWaveMessage(requester.id));
  const ownTask = readModel.taskOfChild(requester.id);
  const wave = waveFor({
    taskId: input.taskId,
    title: input.title,
    now,
    outer: input.outerTaskId ? taskNow(ctx, input.outerTaskId) : undefined,
    request,
    requestTask: request?.taskId ? taskNow(ctx, request.taskId) : undefined,
    ownTask: ownTask && taskNow(ctx, ownTask.id),
  });
  const needsApproval =
    input.extraBillingSpeed !== undefined || !atLeastAsStrict(input.permissionMode, input.authority);
  const pauseTargetForProvider =
    !needsApproval &&
    shouldPauseForProviderChange(
      ctx,
      input.target.provider,
      freshOriginSince(ctx, requester.id, input.outerTaskId, input.outerGeneration),
    );
  const task: Task = {
    id: input.taskId,
    ...(input.workspaceId ? { workspaceMode: "worktree", workspaceId: input.workspaceId } : {}),
    requesterThreadId: requester.id,
    childThreadId: input.childThreadId,
    title: input.title,
    task: input.task,
    context: input.contextMode === "with_summary" ? input.summary : null,
    projectId: input.projectId,
    target: input.target,
    contextMode: input.contextMode,
    permissionMode: input.permissionMode,
    writeScope: input.writeScope,
    scopeCheck: null,
    source: input.source,
    generation: 1,
    status: needsApproval ? "pending_approval" : "running",
    summary: null,
    error: null,
    outerTaskId: input.outerTaskId,
    outerGeneration: input.outerGeneration,
    startedAt: needsApproval || pauseTargetForProvider ? null : now,
    workMs: 0,
    resultTurnId: null,
    ordinal: takeOrdinal(ctx, requester.id),
    number: takeTaskNumber(ctx, requester.rootThreadId),
    ...wave,
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  };
  const events: EventDraft[] = [taskEvent(ctx, task, true)];
  if (needsApproval) {
    events.push(
      approvalRequest(
        ctx,
        task,
        requester,
        input.authority,
        null,
        task.target,
        input.inputResources,
        input.extraBillingSpeed,
        passed,
      ),
    );
    return events;
  }
  events.push(...spawnChild(ctx, task, requester, input.inputResources, passed, pauseTargetForProvider));
  return events;
}

/** Ask once for any extra billing and permission escalation before starting the child. */
function approvalRequest(
  ctx: DecideContext,
  task: Task,
  requester: Thread,
  /** The authority being compared: the originating turn or the grant already held by this generation. */
  fromMode: Task["permissionMode"],
  pendingFollowup: DelegationRequest["followup"],
  /** The model that will do the work: the child's current one for a follow-up. */
  target: Task["target"],
  inputResources: DelegationInputs,
  extraBillingSpeed?: string,
  settledLinks?: PassedThreadLinks,
): EventDraft {
  const { now } = ctx;
  const links = pendingFollowup ? undefined : (settledLinks ?? resolvePassedLinks(ctx, requester, task.task));
  return {
    type: "request.opened",
    payload: {
      request: {
        id: ctx.newId(),
        runtimeInstanceId: null,
        pendingVersion: 1,
        threadId: requester.id,
        turnId: null,
        ordinal: takeOrdinal(ctx, requester.id),
        request: {
          kind: "delegation_approval",
          ...(inputResources.length ? { inputResources } : {}),
          taskId: task.id,
          title: task.title,
          task: pendingFollowup?.message ?? task.task,
          target,
          permissionMode: task.permissionMode,
          requesterMode: fromMode,
          ...(extraBillingSpeed ? { extraBillingSpeed } : {}),
          projectId: task.projectId,
          // A new task's full references and chat-only session links are settled separately (including empty `[]`);
          // chat-only links never enter `references` and never pick up links granted while awaiting approval.
          ...(links
            ? {
                references: [...links.references],
                sessionLinks: [...links.chatLinks],
              }
            : {}),
          followup: pendingFollowup,
        },
        status: "pending",
        answer: null,
        createdAt: now,
        closedAt: null,
      },
    },
  };
}

/** Creates the child thread and starts its first turn with the task (and the requester's summary, if any). */
function spawnChild(
  ctx: DecideContext,
  task: Task,
  requester: Thread,
  inputResources: DelegationInputs,
  passed?: PassedThreadLinks,
  pauseForProvider = false,
): EventDraft[] {
  const { now } = ctx;
  if (task.workspaceMode === "worktree" && !task.workspaceId)
    throw new CommandRejected("invalid_workspace", "missing task worktree");
  const binding = bindWorkspace(ctx, task.projectId, task.childThreadId, requester, task.workspaceId);
  const child: Thread = {
    workspaceId: binding.workspace.id,
    id: task.childThreadId,
    projectId: task.projectId,
    title: task.title,
    parentThreadId: requester.id,
    rootThreadId: requester.rootThreadId,
    depth: requester.depth + 1,
    origin: "delegation",
    model: task.target,
    permissionMode: task.permissionMode,
    pinnedAt: null,
    archivedAt: null,
    archivedWith: null,
    contextClearPending: false,
    userMessagedAt: null,
    promotedAt: null,
    parentSummaryThrough: null,
    parentSummaryAfter: null,
    groupId: null,
    createdAt: now,
    updatedAt: now,
  };
  const body = task.writeScope ? `${task.task}\n\n${writeScopeNote(task.writeScope)}` : task.task;
  const text = task.context
    ? `Context from the conversation that delegated this task:\n${task.context}\n\nTask:\n${body}`
    : body;
  const links = passed ?? passedLinksForApproval(ctx, requester, task.task, task.createdAt);
  const session =
    links.chatLinks.length > 0
      ? ({ kind: "links", ownerId: child.id, ids: links.chatLinks.slice(0, MESSAGE_REFERENCES_MAX) } as const)
      : undefined;
  const message: TurnMessage = {
    id: ctx.newId(),
    text,
    resources: inputResources,
    origin: "agent",
    taskId: task.id,
    delegated: task,
    // From the task alone: the summary is the requester's own words, not what it asked the child to look at.
    references: links.references.slice(0, MESSAGE_REFERENCES_MAX),
    ...(session ? { session } : {}),
  };
  if (pauseForProvider) {
    const entry: QueueEntry = {
      id: message.id,
      threadId: child.id,
      text: message.text,
      resources: message.resources,
      position: 1,
      steering: false,
      preparing: false,
      pausedAt: now,
      pauseReason: "provider_changed",
      origin: "agent",
      taskId: task.id,
      generation: task.generation,
      references: [...(message.references ?? [])],
      ...(session ? { session } : {}),
      guest: null,
      createdAt: now,
    };
    return [...binding.events, { type: "thread.created", payload: { thread: child } }, queueAdded(ctx, entry)];
  }
  return [
    ...binding.events,
    { type: "thread.created", payload: { thread: child } },
    ...requestTurn(ctx, child, message, "agent", ctx.newId(), child.model, binding.workspace.version),
  ];
}

/**
 * More work on a task, in the same child thread (Suco MCP `task_followup`). It is the task's next generation at
 * once (an older wake-up still queued goes stale), tied to the task the requester works on now. The child runs in
 * its own permission mode: looser than the requester's is now (either changed since), the user approves first.
 */
export function followup(command: Of<"task.followup">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const task = requireTask(ctx, command.taskId);
  const child = readModel.thread(task.childThreadId);
  if (!child) throw new CommandRejected("task_not_started", `task ${task.id} has no child conversation`);
  if (task.status === "pending_approval") {
    throw new CommandRejected("task_not_started", `task ${task.id} waits for the user's approval`);
  }
  requireLiveThread(readModel, child.id);
  const requester = requireLiveThread(readModel, task.requesterThreadId);
  if (readModel.messageIdTaken(command.messageId)) {
    throw new CommandRejected("message_exists", `message ${command.messageId} already exists`);
  }
  const passed = resolvePassedLinks(ctx, requester, command.message, command.referencedThreads);
  const { authority, outerTaskId, outerGeneration } = delegationSource(readModel, requester);
  // Still the result its outer task waits for: a follow-up for other work would leave that task waiting forever.
  const bound = runningOuter(ctx, task);
  if (bound && (outerTaskId !== bound.id || outerGeneration !== bound.generation)) {
    throw new CommandRejected(
      "task_bound",
      `task ${task.id} belongs to task ${bound.id}, still in progress: follow it up from that task's work`,
    );
  }
  const {
    followupModel: _previousFollowup,
    resources: _prevResources,
    totalDeliverables: _prevTotalDeliverables,
    deliverablesTruncated: _prevDeliverablesTruncated,
    resultModel: _prevModel,
    resultAppliedEffort: _prevEffort,
    resultEffortSource: _prevSource,
    ...taskBase
  } = task;
  const next: Task = {
    ...taskBase,
    // Keep the approved selection stable across queueing, including implicit follow-ups.
    followupModel: command.speed === undefined ? child.model : { ...child.model, speed: command.speed },
    generation: task.generation + 1,
    outerTaskId,
    outerGeneration,
    // The mode the follow-up may run in: the child's now (approved below when looser than the requester's).
    permissionMode: child.permissionMode,
    summary: null,
    error: null,
    workMs: accumulatedWorkMs(task, now),
    resultTurnId: null,
    updatedAt: now,
    completedAt: null,
  };
  const inputResources = command.inputResources ?? [];
  if (command.extraBillingSpeed !== undefined || !atLeastAsStrict(child.permissionMode, authority)) {
    const waiting: Task = { ...next, status: "pending_approval", startedAt: null };
    // Full references and chat-only links are settled separately (including empty `[]`); chat-only links never enter `references`.
    const pending = {
      messageId: command.messageId,
      message: command.message,
      references: [...passed.references],
      sessionLinks: [...passed.chatLinks],
    };
    return [
      taskEvent(ctx, waiting),
      approvalRequest(
        ctx,
        waiting,
        requester,
        authority,
        pending,
        next.followupModel ?? child.model,
        inputResources,
        command.extraBillingSpeed,
      ),
    ];
  }
  return queueFollowup(ctx, next, child, command.messageId, command.message, passed, inputResources, true);
}

/**
 * Runs generation `next` of the task with `message`, behind whatever the child is doing.
 */
function queueFollowup(
  ctx: DecideContext,
  next: Task,
  child: Thread,
  messageId: string,
  message: string,
  passed: PassedThreadLinks,
  inputResources: DelegationInputs,
  fresh = false,
) {
  const { now } = ctx;
  // `startedAt` stays null while queued behind another turn in the child; `markTaskStarted` sets it when the turn starts.
  const running: Task = { ...next, status: "running", startedAt: null, updatedAt: now };
  const targetProvider = (next.followupModel ?? child.model).provider;
  const pauseForProvider = shouldPauseForProviderChange(
    ctx,
    targetProvider,
    fresh
      ? freshOriginSince(ctx, next.requesterThreadId, next.outerTaskId, next.outerGeneration)
      : generationOriginSince(ctx, next, next.generation),
  );
  const session =
    passed.chatLinks.length > 0
      ? ({ kind: "links", ownerId: child.id, ids: passed.chatLinks.slice(0, MESSAGE_REFERENCES_MAX) } as const)
      : undefined;
  const entry: QueueEntry = {
    id: messageId,
    threadId: child.id,
    // Said again with each follow-up: the child's context may have been cleared since (`/clear`).
    text: next.writeScope ? `${message}\n\n${writeScopeNote(next.writeScope)}` : message,
    resources: inputResources,
    position: (queueNow(ctx, child.id).at(-1)?.position ?? 0) + 1,
    steering: false,
    preparing: false,
    pausedAt: pauseForProvider ? now : null,
    pauseReason: pauseForProvider ? "provider_changed" : null,
    origin: "agent",
    taskId: running.id,
    generation: running.generation,
    references: passed.references.slice(0, MESSAGE_REFERENCES_MAX),
    ...(session ? { session } : {}),
    guest: null,
    createdAt: now,
  };
  const added = queueAdded(ctx, entry);
  if (pauseForProvider) return [taskEvent(ctx, running), added];
  return [taskEvent(ctx, running), added, ...startNext(ctx, child, queueNow(ctx, child.id))];
}

/** Honor a changed selection at dequeue within the originating work's authority.
 * Otherwise return the events that hold this follow-up for explicit approval. */
export function authorizeFollowup(
  ctx: DecideContext,
  entry: QueueEntry,
  task: Task,
  child: Thread,
): Task | EventDraft[] {
  const { readModel, now } = ctx;
  const mode = child.permissionMode;
  if (atLeastAsStrict(mode, task.permissionMode)) return task;
  const requester = readModel.thread(task.requesterThreadId);
  if (!requester) return task;
  // A separate user turn in the requester must not enlarge a nested task's grant.
  const outer = runningOuter(ctx, task);
  if (
    atLeastAsStrict(mode, requester.permissionMode) &&
    (!task.outerTaskId || (outer && atLeastAsStrict(mode, outer.permissionMode)))
  ) {
    return { ...task, permissionMode: mode };
  }
  const waiting: Task = {
    ...task,
    status: "pending_approval",
    permissionMode: mode,
    startedAt: null,
    workMs: accumulatedWorkMs(task, now),
    updatedAt: now,
  };
  return [
    queueRemoved(ctx, entry),
    taskEvent(ctx, waiting),
    approvalRequest(
      ctx,
      waiting,
      requester,
      task.permissionMode,
      {
        messageId: entry.id,
        message: entry.text,
        references: [...entry.references],
        sessionLinks: entry.session?.kind === "links" ? [...entry.session.ids] : [],
      },
      task.followupModel ?? child.model,
      DelegationInputs.parse(entry.resources),
    ),
  ];
}

/** `task.cancel`: the client's, or Suco MCP `task_cancel` (which checked the caller is the requester). */
export function cancel(command: Of<"task.cancel">, ctx: DecideContext): EventDraft[] {
  const task = requireTask(ctx, command.taskId);
  if (task.generation !== command.generation)
    throw new CommandRejected("turn_stale", "the selected task generation changed");
  return cancelTask(ctx, task, true);
}

/**
 * Stops a task and the tasks below it, or withdraws the wake-up of one that finished but has not reported yet: a
 * newer generation, so whatever the child still reports or a queued wake-up is stale. The child's task turn is
 * stopped; a turn the user started there runs on. Nobody is woken, except (`notify`) a requester that is itself
 * a child idly waiting on this task for its own task: it is told, so it can finish that task.
 */
export function cancelTask(
  ctx: DecideContext,
  task: Task,
  notify: boolean,
  seen = new Set<string>(),
  /** A delete: only these threads are stopped and gone through; others (kept, archived on their own) run on. */
  scope?: ReadonlySet<string>,
): EventDraft[] {
  const { readModel, now } = ctx;
  const current = taskNow(ctx, task.id) ?? task;
  if (seen.has(current.id)) return [];
  seen.add(current.id);
  const wakeUp = pendingWake(ctx, current);
  if (!isActive(current) && !wakeUp) return [];
  const cancelled: Task = {
    ...current,
    generation: current.generation + 1,
    status: "cancelled",
    workMs: accumulatedWorkMs(current, now),
    updatedAt: now,
    completedAt: now,
  };
  const events: EventDraft[] = [taskEvent(ctx, cancelled)];
  if (wakeUp) events.push(queueRemoved(ctx, wakeUp));
  for (const request of readModel.pendingRequests(current.requesterThreadId)) {
    if (request.request.kind === "delegation_approval" && request.request.taskId === current.id) {
      events.push({
        type: "request.closed",
        payload: { threadId: request.threadId, requestId: request.id, status: "cancelled", closedAt: now },
      });
    }
  }
  for (const entry of queueNow(ctx, current.childThreadId)) {
    if (entry.taskId === current.id && entry.origin === "agent") events.push(queueRemoved(ctx, entry));
  }
  const inScope = !scope || scope.has(current.childThreadId);
  const turn = inScope ? readModel.activeTurn(current.childThreadId) : undefined;
  if (turn && turn.taskId === current.id && turn.interruptRequestedAt === null) {
    events.push({
      type: "turn.interruptRequested",
      payload: { threadId: turn.threadId, turnId: turn.id, requestedAt: now },
    });
  }
  if (inScope) {
    for (const below of readModel.tasksRequestedBy(current.childThreadId)) {
      if (!scope || scope.has(below.childThreadId)) events.push(...cancelTask(ctx, below, false, seen, scope));
    }
  }
  if (notify && waitsIdly(ctx, cancelled)) events.push(...wake(ctx, cancelled, "cancelled", false, current.generation));
  return events;
}

/**
 * The thread is a child whose task waits only on tasks it delegated, with no turn of that task running: once
 * nothing is left to wait for (they were stopped), its task ends as interrupted, as a stopped turn would have.
 */
export function settleIdleTask(ctx: DecideContext, threadId: string): EventDraft[] {
  const own = ctx.readModel.taskOfChild(threadId);
  const task = own && taskNow(ctx, own.id);
  if (!task || task.status !== "running" || turnStaged(ctx, threadId)) return [];
  // A turn of the task's current generation settles it when it ends; a turn of the user's own does not.
  const turn = ctx.readModel.activeTurn(threadId);
  if (turn && turn.taskId === task.id && turn.generation === task.generation) return [];
  // A follow-up still queued is work to come, not waiting.
  if (queueNow(ctx, threadId).some((e) => e.taskId === task.id && e.generation === task.generation)) return [];
  if (waitsOnSubtasks(ctx, task)) return [];
  return settle(ctx, task, "interrupted", null, null, false);
}

/**
 * A turn's write-scope check, gathered into the task's: its files join those found before, its error
 * replaces the last one. Turns are checked in order; one at or before the last checked is a repeat.
 */
export function recordScopeCheck(command: Of<"task.recordScopeCheck">, ctx: DecideContext): EventDraft[] {
  const task = requireTask(ctx, command.taskId);
  const turn = ctx.readModel.turn(command.turnId);
  if (task.writeScope === null || turn?.taskId !== task.id) return [];
  const before = task.scopeCheck;
  const through = before?.throughTurnId ? ctx.readModel.turn(before.throughTurnId) : undefined;
  if (through && turn.ordinal <= through.ordinal) return [];
  const paths = [...new Set([...(before?.paths ?? []), ...command.paths])];
  const scopeCheck: Task["scopeCheck"] = {
    throughTurnId: turn.id,
    paths: paths.slice(0, SCOPE_PATHS_MAX),
    more: (before?.more ?? false) || command.more || paths.length > SCOPE_PATHS_MAX,
    error: command.error ?? before?.error ?? null,
  };
  return [taskEvent(ctx, { ...task, scopeCheck, updatedAt: ctx.now })];
}

/** The id of the message a turn's `report_to_parent` queues on the parent: one per turn, known again on a retry. */
export function reportMessageId(turnId: string): string {
  return `report-${createHash("sha256").update(turnId).digest("hex").slice(0, 32)}`;
}

/**
 * `report_to_parent`: the user asked the agent of a child conversation, in a turn of theirs there, to
 * report to the conversation it came from. One message from Suco goes to the parent's queue, ahead of the rest like a
 * wake-up and never steered in: it starts when the parent is idle, waits behind a running turn, and stays held while
 * the user's stop (or a restart) holds that queue. A delegated child reports to its task's requester, and its task
 * takes the report's summary, so the delegation block shows it; that one message is all the requester gets.
 */
export function reportToParent(command: Of<"thread.reportToParent">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const child = requireLiveThread(readModel, command.threadId);
  if (child.origin === "side") {
    throw new CommandRejected(
      "report_refused",
      `side chat ${child.id} hands replies back from its panel, not by report`,
    );
  }
  if (child.parentThreadId === null) {
    throw new CommandRejected("parent_not_found", `thread ${child.id} has no parent conversation`);
  }
  const turn = readModel.activeTurn(child.id);
  // Running: a turn its provider has not started yet (pending) has made no call, so this one is another's.
  if (!turn || turn.id !== command.turnId || turn.status !== "running") {
    throw new CommandRejected("report_refused", `turn ${command.turnId} is not the one running in ${child.id}`);
  }
  if (turn.interruptRequestedAt !== null) {
    throw new CommandRejected("report_refused", "the user stopped this turn: do not report to the parent now");
  }
  // A task's turn reports back by itself when it ends; reporting from it too would tell the requester twice.
  if (turn.taskId !== null) {
    throw new CommandRejected(
      "report_refused",
      `this turn works on delegated task ${turn.taskId}: its result goes back to the requester by itself when the turn ends, so do not call report_to_parent`,
    );
  }
  // Only the user asks for a report: not a wake-up, nor a model another one invited.
  if (turn.requestedBy !== "user" || turn.guest?.invitedBy === "agent") {
    throw new CommandRejected(
      "report_refused",
      "only a turn the user started in this conversation may report to the parent, when they ask for it",
    );
  }
  const task = readModel.taskOfChild(child.id);
  const parentId = task?.requesterThreadId ?? child.parentThreadId;
  const parent = readModel.thread(parentId);
  if (!parent) throw new CommandRejected("parent_not_found", `parent conversation ${parentId} not found`);
  if (parent.archivedAt !== null) {
    throw new CommandRejected("parent_archived", `parent conversation ${parent.id} is archived`);
  }
  const messageId = reportMessageId(turn.id);
  if (readModel.messageIdTaken(messageId)) {
    throw new CommandRejected(
      "already_reported_in_turn",
      "this turn has reported to the parent already: one report per turn; tell the user it was sent",
    );
  }
  const events: EventDraft[] = [];
  const current = task && taskNow(ctx, task.id);
  if (current) {
    events.push(taskEvent(ctx, { ...current, summary: command.summary ?? summarize(command.message), updatedAt: now }));
  }
  const queue = queueNow(ctx, parent.id);
  // Held by the user's stop or a restart: it waits with the rest until the user resumes (a message stuck in an
  // uncertain steer holds only itself).
  const held = queue.find(
    (e) => e.pausedAt !== null && e.pauseReason !== "steer_uncertain" && e.pauseReason !== "awaiting_release",
  );
  const pauseReason =
    held?.pauseReason ??
    (shouldPauseForProviderChange(ctx, parent.model.provider, turn.createdAt) ? "provider_changed" : null);
  const entry: QueueEntry = {
    id: messageId,
    threadId: parent.id,
    text: parentReportText(child, turn.model, current ?? null, command.message, command.summary ?? null),
    resources: [],
    position: (queue[0]?.position ?? 1) - 1,
    steering: false,
    preparing: false,
    pausedAt: pauseReason ? now : null,
    pauseReason,
    origin: "system",
    taskId: null,
    generation: null,
    // The child it is from: the parent's view names it, and its agent may read it (it is in the same tree anyway).
    references: [child.id],
    guest: null,
    createdAt: now,
  };
  events.push(queueAdded(ctx, entry));
  if (!pauseReason) events.push(...startNext(ctx, parent, queueNow(ctx, parent.id)));
  return events;
}

/** What the parent's agent reads when a child conversation reports to it (`report_to_parent`). */
export function parentReportText(
  child: Thread,
  model: Pick<Task["target"], "provider" | "model">,
  task: Task | null,
  message: string,
  summary: string | null,
): string {
  const title = child.title ? ` ("${child.title}")` : "";
  const from = task
    ? `the child working on task ${task.id} ("${task.title}") that you delegated, reporting after the user chatted there`
    : "a conversation the user started from this one, not a task you delegated";
  return (
    `${PARENT_REPORT_PREFIX}${child.id}${title}, ${model.provider}/${model.model}, sent at the user's request: ${from}.\n` +
    (summary ? `Summary: ${summary}\n` : "") +
    `Report:\n${message}\n` +
    `For more detail, call thread_read with threadId "${child.id}". Then continue: take the report into account, or ` +
    `tell the user what you make of it.`
  );
}

/** Persist the same grant as the turn input together with this generation's start. */
export function markTaskStarted(ctx: DecideContext, task: Task): EventDraft[] {
  if (task.startedAt !== null) return [];
  return [taskEvent(ctx, { ...task, startedAt: ctx.now, updatedAt: ctx.now })];
}

/**
 * A turn working on a task ended. For the task's current generation, unless results of tasks it
 * delegated meanwhile are still to come or to be read (the turn that reads the last one settles it), the task takes
 * the turn's outcome and its requester is woken. Stale turns change nothing.
 */
export function taskTurnEnded(
  ctx: DecideContext,
  turn: Turn,
  status: "completed" | "interrupted" | "failed",
  error: string | null,
  hold: boolean,
  workEndAt = ctx.now,
): EventDraft[] {
  if (!turn.taskId) return [];
  const task = taskNow(ctx, turn.taskId);
  if (!task || task.status !== "running" || task.generation !== turn.generation) return [];
  if (waitsOnSubtasks(ctx, task)) {
    // Pause active timing while waiting on delegated subtasks so idle wait or Host downtime is not billed;
    // the wake-up turn restarts `startedAt` via `markTaskStarted`.
    if (task.startedAt === null) return [];
    return [
      taskEvent(ctx, {
        ...task,
        workMs: accumulatedWorkMs(task, workEndAt),
        startedAt: null,
        updatedAt: ctx.now,
      }),
    ];
  }
  return settle(ctx, task, status, error, turn.id, hold, workEndAt);
}

function settle(
  ctx: DecideContext,
  task: Task,
  status: "completed" | "interrupted" | "failed",
  error: string | null,
  turnId: string | null,
  hold: boolean,
  workEndAt = ctx.now,
): EventDraft[] {
  const { readModel, now } = ctx;
  const reply = turnId === null ? null : readModel.lastReplyMessage(task.childThreadId, turnId);
  const resultTurn = turnId === null ? undefined : readModel.turn(turnId);
  const {
    resources: _prevResources,
    totalDeliverables: _prevTotalDeliverables,
    deliverablesTruncated: _prevDeliverablesTruncated,
    resultModel: _prevModel,
    resultAppliedEffort: _prevEffort,
    resultEffortSource: _prevSource,
    ...taskBase
  } = task;
  const includeResultModel =
    resultTurn !== undefined &&
    (resultTurn.effortSource !== undefined ||
      resultTurn.model.provider !== task.target.provider ||
      resultTurn.model.model !== task.target.model ||
      resultTurn.model.speed !== task.target.speed);
  const deliverables = readModel.deliverablesSummary(
    task.childThreadId,
    { taskId: task.id, generation: task.generation },
    TASK_DELIVERABLES_MAX,
  );
  const formatRef = (ref: ResourceRef) => readModel.formatShortRef(ref) ?? formatAssetUri(ref);
  const done: Task = {
    ...taskBase,
    ...(deliverables.resources.length ? { resources: deliverables.resources } : {}),
    ...(deliverables.totalDeliverables > 0 ? { totalDeliverables: deliverables.totalDeliverables } : {}),
    ...(deliverables.deliverablesTruncated ? { deliverablesTruncated: true as const } : {}),
    status,
    summary: reply === null ? null : summarize(summaryWithAssetUris(reply, formatRef)),
    error: status === "failed" ? error : null,
    workMs: accumulatedWorkMs(task, workEndAt),
    resultTurnId: turnId,
    ...(includeResultModel ? { resultModel: resultTurn.model } : {}),
    ...(resultTurn?.effortSource !== undefined
      ? {
          resultAppliedEffort: resultTurn.appliedEffort ?? null,
          resultEffortSource: resultTurn.effortSource,
        }
      : {}),
    updatedAt: now,
    completedAt: now,
  };
  return [taskEvent(ctx, done), ...wake(ctx, done, "finished", hold)];
}

/** Tasks the child delegated for this generation of `task` that are still running or whose result waits in its queue. */
function waitsOnSubtasks(ctx: DecideContext, task: Task): boolean {
  return tasksRequestedNow(ctx, task.childThreadId).some(
    (sub) =>
      sub.outerTaskId === task.id &&
      sub.outerGeneration === task.generation &&
      (isActive(sub) || pendingWake(ctx, sub) !== undefined),
  );
}

/** The generation that requested this work, only while it is still running. */
export function runningOuter(ctx: DecideContext, task: Task): Task | undefined {
  if (!task.outerTaskId) return undefined;
  const outer = taskNow(ctx, task.outerTaskId);
  return outer?.status === "running" && outer.generation === task.outerGeneration ? outer : undefined;
}

/** The requester of `task` is a child working on the task `task` belongs to, with no turn of its own for it. */
function waitsIdly(ctx: DecideContext, task: Task): boolean {
  const outer = runningOuter(ctx, task);
  if (!outer) return false;
  if (turnStaged(ctx, task.requesterThreadId)) return false;
  const turn = ctx.readModel.activeTurn(task.requesterThreadId);
  return !turn || turn.taskId !== outer.id || turn.generation !== outer.generation;
}

/** The automatic wake-up for the task's current generation still queued on its requester. */
function pendingWake(ctx: DecideContext, task: Task): QueueEntry | undefined {
  return queueNow(ctx, task.requesterThreadId).find(
    (e) => e.origin === "system" && e.taskId === task.id && e.generation === task.generation,
  );
}

/** The user's answer to a delegation or follow-up approval. */
export function answerDelegation(ctx: DecideContext, request: DelegationRequest, approved: boolean): EventDraft[] {
  const { readModel, now } = ctx;
  const task = taskNow(ctx, request.taskId);
  if (!task || task.status !== "pending_approval") return [];
  const requester = readModel.thread(task.requesterThreadId);
  if (!requester) return [];
  if (request.followup) {
    const child = readModel.thread(task.childThreadId);
    if (approved && child && child.archivedAt === null && !readModel.messageIdTaken(request.followup.messageId)) {
      // Loosened again while the user decided: what they approved no longer covers it, so they are asked again.
      if (!atLeastAsStrict(child.permissionMode, request.permissionMode)) {
        // Settled before the task's time moves on (a request from before they were kept has none yet).
        const settled = passedLinksForApproval(
          ctx,
          requester,
          request.followup.message,
          task.updatedAt,
          request.followup.references,
          request.followup.sessionLinks,
        );
        const asked = {
          ...request.followup,
          references: [...settled.references],
          sessionLinks: [...settled.chatLinks],
        };
        const waiting: Task = { ...task, permissionMode: child.permissionMode, updatedAt: now };
        return [
          taskEvent(ctx, waiting),
          approvalRequest(
            ctx,
            waiting,
            requester,
            request.permissionMode,
            asked,
            task.followupModel ?? child.model,
            request.inputResources ?? [],
            request.extraBillingSpeed,
          ),
        ];
      }
      ctx.admission?.checkExecution((task.followupModel ?? child.model).provider, child.permissionMode);
      // A request from before references were kept: as of when it was asked (the task changed last then).
      const passed = passedLinksForApproval(
        ctx,
        requester,
        request.followup.message,
        task.updatedAt,
        request.followup.references,
        request.followup.sessionLinks,
      );
      return queueFollowup(
        ctx,
        task,
        child,
        request.followup.messageId,
        request.followup.message,
        passed,
        request.inputResources ?? [],
      );
    }
    const denied: Task = { ...task, status: "denied", updatedAt: now, completedAt: now };
    return [taskEvent(ctx, denied), ...wake(ctx, denied, "followup_denied")];
  }
  if (!approved) {
    const denied: Task = { ...task, status: "denied", updatedAt: now, completedAt: now };
    return [taskEvent(ctx, denied), ...wake(ctx, denied, "denied")];
  }
  // The project it was to run in was removed while the user decided: never run it somewhere else.
  if (task.projectId !== null && !readModel.project(task.projectId)) {
    const failed: Task = {
      ...task,
      status: "failed",
      error: "The project this task was to run in was removed before the user approved it; it did not run.",
      updatedAt: now,
      completedAt: now,
    };
    return [taskEvent(ctx, failed), ...wake(ctx, failed, "finished")];
  }
  // The settings may have tightened while the user decided: the child gets what they allow now.
  const permissionMode = delegatedMode(task.permissionMode, readModel.settings());
  ctx.admission?.checkExecution(task.target.provider, permissionMode);
  const pauseTargetForProvider = shouldPauseForProviderChange(
    ctx,
    task.target.provider,
    generationOriginSince(ctx, task, task.generation),
  );
  const running: Task = {
    ...task,
    permissionMode,
    status: "running",
    startedAt: pauseTargetForProvider ? null : now,
    updatedAt: now,
  };
  const passed = passedLinksForApproval(
    ctx,
    requester,
    task.task,
    task.createdAt,
    request.references,
    request.sessionLinks,
  );
  return [
    taskEvent(ctx, running),
    ...spawnChild(ctx, running, requester, request.inputResources ?? [], passed, pauseTargetForProvider),
  ];
}

function freshOriginSince(
  ctx: DecideContext,
  requesterThreadId: string,
  outerTaskId: string | null,
  outerGeneration: number | null,
): number {
  let since = ctx.now;
  const turn = ctx.readModel.activeTurn(requesterThreadId);
  if (turn) since = Math.min(since, turn.createdAt);
  if (outerTaskId && outerGeneration !== null) {
    const outer = taskNow(ctx, outerTaskId);
    if (outer) since = Math.min(since, generationOriginSince(ctx, outer, outerGeneration));
  }
  return since;
}

function generationOriginSince(ctx: DecideContext, task: Task, generation: number, seen = new Set<string>()): number {
  const tracked = ctx.taskGenerationStart?.(task.id, generation);
  if (tracked) return tracked.originSince;
  let since = task.createdAt;
  if (task.outerTaskId && task.outerGeneration !== null && !seen.has(task.id)) {
    seen.add(task.id);
    const outer = taskNow(ctx, task.outerTaskId);
    if (outer) since = Math.min(since, generationOriginSince(ctx, outer, task.outerGeneration, seen));
  }
  return since;
}

function shouldPauseForProviderChange(ctx: DecideContext, provider: ProviderId, since: number): boolean {
  return ctx.providerIdentityChangedSince?.(provider, since) === true;
}

/**
 * Queues the wake-up on the requester, ahead of its other queued messages, and starts it when idle. `hold`
 * (recovery): it waits, paused, like the rest of the queues after a restart.
 */
function wake(
  ctx: DecideContext,
  task: Task,
  why: WakeReason,
  hold = false,
  sinceGeneration = task.generation,
): EventDraft[] {
  const { readModel, now } = ctx;
  const requester = readModel.thread(task.requesterThreadId);
  if (!requester || requester.archivedAt !== null) return [];
  let pauseReason: QueueEntry["pauseReason"] = hold ? "host_restarted" : null;
  if (!hold && ctx.providerIdentityChangedSince) {
    const outer = runningOuter(ctx, task);
    const targetProvider = (outer?.followupModel ?? requester.model).provider;
    let since = generationOriginSince(ctx, task, sinceGeneration);
    if (outer) {
      since = Math.min(since, generationOriginSince(ctx, outer, outer.generation));
    }
    if (shouldPauseForProviderChange(ctx, targetProvider, since)) {
      pauseReason = "provider_changed";
    }
  }
  const entry: QueueEntry = {
    id: ctx.newId(),
    threadId: requester.id,
    text: wakeText(task, why, (ref) => readModel.formatShortRef(ref)),
    resources: [],
    position: (queueNow(ctx, requester.id)[0]?.position ?? 1) - 1,
    steering: false,
    preparing: false,
    pausedAt: pauseReason ? now : null,
    pauseReason,
    origin: "system",
    taskId: task.id,
    generation: task.generation,
    references: [],
    guest: null,
    createdAt: now,
  };
  const added = queueAdded(ctx, entry);
  if (pauseReason) return [added];
  return [added, ...startNext(ctx, requester, queueNow(ctx, requester.id))];
}

/** What the requester's agent reads (ask it to report the result, not just the status). */
export function wakeText(task: Task, why: WakeReason, formatShortRef?: (ref: ResourceRef) => string | null): string {
  const who = `${task.target.provider}/${task.target.model}`;
  const name = `delegated task ${task.id} ("${task.title}", ${who})`;
  switch (why) {
    case "denied":
      return `[Suco] The user declined ${name}: it did not run. Continue without it, or ask the user.`;
    case "followup_denied":
      return `[Suco] The user declined your follow-up to ${name}: it did not run. Continue without it, or ask the user.`;
    case "cancelled":
      return `[Suco] ${name[0]!.toUpperCase()}${name.slice(1)} was cancelled; it will not report back. Continue without it.`;
    default: {
      const head = `[Suco] ${name[0]!.toUpperCase()}${name.slice(1)} ${task.status} (generation ${task.generation}).`;
      const summary = task.summary ? `\nResult summary: ${cutText(task.summary, 500, "…")}` : "";
      const error = task.error ? `\nError: ${cutText(task.error, 500, "…")}` : "";
      const deliverables = (task.resources ?? []).map((ref) => deliverableOf(ref, formatShortRef?.(ref)));
      const truncation = task.deliverablesTruncated
        ? ` (${deliverables.length} of ${task.totalDeliverables ?? deliverables.length} shown; truncated)`
        : "";
      return `${head}${summary}${error}\ndeliverables${truncation}: ${JSON.stringify(deliverables)}\nCall task_status with taskId "${task.id}" to read the full result, then continue: report the result to the user, or act on it.`;
    }
  }
}

function summarize(text: string): string {
  return cutText(text, TASK_SUMMARY_MAX_LENGTH, "…");
}

function requireTask(ctx: DecideContext, id: string): Task {
  const task = taskNow(ctx, id);
  if (!task) throw new CommandRejected("task_not_found", `task ${id} not found`);
  return task;
}
