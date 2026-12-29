import { canSteerInto, canRetryCodex, resourceName, sameEffectiveModel } from "@suco/protocol";
import type {
  ResourceRef,
  Command,
  GuestTurn,
  Item,
  ModelSelection,
  MessageOrigin,
  MessageSkillMention,
  PermissionMode,
  ProviderId,
  QueueEntry,
  RuntimeAnswer,
  RuntimeRequest,
  Task,
  Thread,
  Turn,
  TurnRequester,
  UiSubmittedActionRef,
} from "@suco/protocol";
import { isDeepStrictEqual } from "node:util";
import {
  ACTIVE_TASK_STATUSES,
  ACTIVE_TURN_STATUSES,
  isUiActionSlashCommand,
  MAX_GUEST_CHAIN,
  rebaseSkillMentions,
  shownText,
  threadReference,
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
  validateMessageSkillMentions,
} from "@suco/protocol";
import { submittedLinks } from "./sessionAccess.ts";
import { defaultThreadTitle } from "@suco/shared";
import type { DecideContext } from "./decider.ts";
import { isLegacyUiActionSource, type LegacyUiUndoLookup } from "./legacyUiUndo.ts";
import {
  formatMessageQuestionDisplayText,
  isQuestionReplyEntry,
  resolveMessageQuestionAnswers,
} from "./messageQuestions.ts";
import type { ReadModel } from "./readModel.ts";
import { capPermission } from "./turnPermissions.ts";
import {
  queueAdded,
  queueNow,
  queueRemoved,
  queueTaken,
  takeOrdinal,
  takeTurnOrdinal,
  taskNow,
  turnStaged,
} from "./staged.ts";
import {
  answerDelegation,
  authorizeFollowup,
  cancelTask,
  markTaskStarted,
  runningOuter,
  settleIdleTask,
  taskTurnEnded,
} from "./taskDecider.ts";
import { CommandRejected, type EventDraft } from "./types.ts";
import { validateElicitationAnswer, validateUserInputAnswer } from "./userInputValidation.ts";
import { validateOpenUiFenceSubmitAction } from "../ui/openuiActions.ts";

// Decisions for turns, the Host-owned queue and runtime requests. Pure apart
// from reading projections, like the rest of the decider. The Session Manager carries them out.

type Of<T extends Command["type"]> = Extract<Command, { type: T }>;

/** Error recorded on turns a dead Host left running. */
export const HOST_RESTARTED = "The Host restarted before this turn finished";

export { takeOrdinal };

export function retryCodex(command: Of<"thread.retryCodex">, ctx: DecideContext): EventDraft[] {
  const { readModel } = ctx;
  const thread = requireLiveThread(readModel, command.threadId);
  const turn = readModel.latestTurn(thread.id);
  const input = turn && readModel.turnInput(turn.id);
  // Check at commit, including double clicks, another device sending and workspace changes.
  if (
    !turn ||
    turn.id !== command.turnId ||
    !canRetryCodex(turn) ||
    thread.contextClearPending ||
    thread.origin === "side" ||
    turn.workspaceId !== thread.workspaceId ||
    turn.workspaceVersion !== readModel.requireWorkspace(thread.workspaceId).version ||
    input?.kind !== "user_message" ||
    input.origin !== "user" ||
    (!turn.guest && !sameEffectiveModel(input.oneTurnBase ?? turn.model, thread.model)) ||
    busy(ctx, thread.id, readModel.queue(thread.id))
  ) {
    throw new CommandRejected("turn_stale", "stale Codex retry");
  }
  if (
    thread.permissionMode !== command.expectedPermissionMode ||
    thread.permissionMode !== (turn.expectedPermissionMode ?? input.codexRetryPermission)
  ) {
    throw new CommandRejected("permission_mode_changed", "permission mode changed before retry");
  }
  return requestTurn(
    ctx,
    thread,
    {
      id: ctx.newId(),
      text: input.text,
      resources: input.resources,
      references: input.references,
      session: input.session,
      skills: input.skills,
      guest: turn.guest ?? (input.oneTurnBase ? userGuest(turn.model) : null),
      expectedPermissionMode: thread.permissionMode,
      codexRetry: { mode: command.mode, before: input.codexRetry?.before ?? input.ordinal },
    },
    "user",
    ctx.newId(),
    turn.model,
  );
}

export function sendMessage(command: Of<"thread.sendMessage">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const thread = requireLiveThread(readModel, command.threadId);
  if (command.expectedPermissionMode !== undefined && thread.permissionMode !== command.expectedPermissionMode) {
    throw new CommandRejected(
      "permission_mode_changed",
      `thread ${thread.id} permissionMode is ${thread.permissionMode}, expected ${command.expectedPermissionMode}`,
    );
  }
  if (readModel.messageIdTaken(command.messageId)) {
    throw new CommandRejected("message_exists", `message ${command.messageId} already exists`);
  }
  const resources = command.resources ?? [];
  requireBody(command.text, resources);
  if (command.uiAction !== undefined) {
    validateUiActionSubmission(readModel, thread.id, command.text, command.uiAction, {
      resources,
      references: command.references ?? [],
      skills: command.skills ?? [],
      sessionIds: command.sessionIds ?? [],
    });
  }
  const links = submittedLinks(readModel, thread.id, command);
  if (command.uiAction?.source === "openuiFence") {
    assertOpenUiSubmissionContextClean({ session: links.session });
  }
  if (command.skills !== undefined) {
    const skillError = validateMessageSkillMentions(command.text, command.skills);
    if (skillError !== null) throw new CommandRejected("invalid_skill_mentions", skillError);
  }
  // Until a small model names it, a conversation is called by its first message.
  const title =
    thread.title === ""
      ? defaultThreadTitle(
          shownText(command.text, command.sessionIds ?? command.references ?? []),
          resources.map(resourceName),
        )
      : "";
  const named: EventDraft[] =
    title === "" ? [] : [{ type: "thread.renamed", payload: { threadId: thread.id, title, updatedAt: now } }];
  const queue = readModel.queue(thread.id);
  const guest = userGuest(command.modelOverride ?? null);
  const message = {
    id: command.messageId,
    text: command.text,
    resources,
    references: command.references ?? [],
    ...links,
    ...(command.skills !== undefined ? { skills: command.skills } : {}),
    guest,
    ...(command.expectedPermissionMode !== undefined ? { expectedPermissionMode: command.expectedPermissionMode } : {}),
    ...(command.uiAction !== undefined ? { uiAction: command.uiAction } : {}),
  };
  if (!busy(ctx, thread.id, queue) && !firstRunnable(queue)) {
    return [...named, ...requestTurn(ctx, thread, message, "user")];
  }
  const entry: QueueEntry = {
    ...message,
    threadId: thread.id,
    position: (queue.at(-1)?.position ?? 0) + 1,
    steering: false,
    preparing: false,
    pausedAt: null,
    pauseReason: null,
    origin: "user",
    taskId: null,
    generation: null,
    createdAt: now,
  };
  const events: EventDraft[] = [...named, { type: "queue.added", payload: { entry } }];
  // A message for another speaker than the running turn's waits for it to end instead (never sent to the wrong model).
  const activeTurn = readModel.activeTurn(thread.id);
  if (
    command.steer &&
    busy(ctx, thread.id, queue) &&
    !command.text.trimStart().startsWith("/") &&
    canSteerInto(activeTurn, guest)
  ) {
    events.push({ type: "queue.steerRequested", payload: { threadId: thread.id, entryId: entry.id } });
    return events;
  }
  // Idle with runnable entries should not happen (a finished turn starts the next), but never leave them stuck.
  events.push(...startNext(ctx, thread, [...queue, entry]));
  return events;
}

export interface ValidatedMessageQuestionSource {
  thread: Thread;
  sourceItem: Extract<Item, { kind: "assistant_message" }> & {
    questions: NonNullable<Extract<Item, { kind: "assistant_message" }>["questions"]>;
  };
  sourceTurn: Turn;
  activeTurn: Turn;
}

/**
 * Validates the persisted ownership, permission, messageId uniqueness, and active-turn eligibility
 * of `thread.replyMessageQuestion`. Shared by the decider and RPC commit boundary so both enforce
 * identical conditions and rejection-code precedence.
 */
export function validateMessageQuestionSource(
  readModel: ReadModel,
  command: Of<"thread.replyMessageQuestion">,
): ValidatedMessageQuestionSource {
  const thread = requireLiveThread(readModel, command.threadId);
  if (thread.permissionMode !== command.expectedPermissionMode) {
    throw new CommandRejected(
      "permission_mode_changed",
      `thread ${thread.id} permissionMode is ${thread.permissionMode}, expected ${command.expectedPermissionMode}`,
    );
  }
  if (readModel.messageIdTaken(command.messageId)) {
    throw new CommandRejected("message_exists", `message ${command.messageId} already exists`);
  }
  const sourceItem = readModel.item(command.sourceItemId);
  if (
    !sourceItem ||
    sourceItem.threadId !== thread.id ||
    sourceItem.kind !== "assistant_message" ||
    sourceItem.partialSnapshot === true ||
    !sourceItem.questions ||
    sourceItem.questions.length === 0
  ) {
    throw new CommandRejected(
      "question_not_found",
      `message question source item ${command.sourceItemId} does not exist in thread ${thread.id}`,
    );
  }
  const sourceTurn = readModel.turn(sourceItem.turnId);
  const activeTurn = readModel.activeTurn(thread.id);
  if (
    !sourceTurn ||
    sourceTurn.threadId !== thread.id ||
    !activeTurn ||
    activeTurn.id !== sourceTurn.id ||
    activeTurn.status !== "running" ||
    activeTurn.interruptRequestedAt !== null
  ) {
    throw new CommandRejected("question_expired", `question group ${sourceItem.id} is no longer active for delivery`);
  }
  if (sourceTurn.expectedPermissionMode != null && sourceTurn.expectedPermissionMode !== thread.permissionMode) {
    throw new CommandRejected(
      "permission_mode_changed",
      `thread ${thread.id} permissionMode is ${thread.permissionMode}, turn requires ${sourceTurn.expectedPermissionMode}`,
    );
  }
  return {
    thread,
    sourceItem: sourceItem as ValidatedMessageQuestionSource["sourceItem"],
    sourceTurn,
    activeTurn,
  };
}

export function replyMessageQuestion(command: Of<"thread.replyMessageQuestion">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const { thread, sourceItem, sourceTurn } = validateMessageQuestionSource(readModel, command);
  const { resolved, questionIndices } = resolveMessageQuestionAnswers(sourceItem.questions, command.answers);
  const states = readModel.messageQuestionStates(thread.id, sourceItem.id);
  for (const questionIndex of questionIndices) {
    if (states.answered.has(questionIndex)) {
      throw new CommandRejected(
        "question_already_answered",
        `question #${questionIndex} on item ${sourceItem.id} was already answered`,
      );
    }
    if (states.inFlight.has(questionIndex)) {
      throw new CommandRejected(
        "question_in_flight",
        `question #${questionIndex} on item ${sourceItem.id} already has an in-flight reply`,
      );
    }
    if (states.uncertain.has(questionIndex)) {
      throw new CommandRejected(
        "question_reply_uncertain",
        `question #${questionIndex} on item ${sourceItem.id} has an unconfirmed reply; dismiss it first`,
      );
    }
  }
  const queue = readModel.queue(thread.id);
  // Preserve target guest speaker identity (even if thread.model now matches) while recording the user as author.
  const guest: GuestTurn | null = sourceTurn.guest
    ? {
        model: sourceTurn.guest.model,
        invitedBy: "user",
        inviter: null,
        fromTurnId: null,
        chain: 0,
        requestId: null,
        asOf: 0,
      }
    : null;
  const entry: QueueEntry = {
    id: command.messageId,
    threadId: thread.id,
    text: formatMessageQuestionDisplayText(resolved),
    resources: [],
    references: [],
    position: (queue.at(-1)?.position ?? 0) + 1,
    steering: false,
    preparing: false,
    pausedAt: null,
    pauseReason: null,
    origin: "user",
    taskId: null,
    generation: null,
    guest,
    expectedPermissionMode: command.expectedPermissionMode,
    questionReply: { sourceItemId: sourceItem.id, questionIndices },
    createdAt: now,
  };
  return [
    { type: "queue.added", payload: { entry } },
    { type: "queue.steerRequested", payload: { threadId: thread.id, entryId: entry.id }, questionAnswers: resolved },
  ];
}

export function clearContext(command: Of<"thread.clearContext">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const thread = requireLiveThread(readModel, command.threadId);
  // A "send now" the provider has not confirmed counts too: it may still join the old conversation.
  if (busy(ctx, thread.id, readModel.queue(thread.id))) {
    throw new CommandRejected("thread_busy", "clear the context once the running turn has ended");
  }
  if (thread.contextClearPending) return [];
  return [{ type: "thread.contextCleared", payload: { threadId: thread.id, clearedAt: now } }];
}

export function setGeneratedTitle(
  command: Of<"thread.setGeneratedTitle">,
  { readModel, now }: DecideContext,
): EventDraft[] {
  const thread = readModel.thread(command.threadId);
  // Rollback can remove the source turn while leaving the default title unchanged.
  if (readModel.turn(command.turnId)?.threadId !== command.threadId) return [];
  // Gone, renamed by the user meanwhile, or already this: nothing to do.
  if (!thread || thread.title !== command.replaces || command.title === "" || command.title === thread.title) return [];
  return [{ type: "thread.renamed", payload: { threadId: thread.id, title: command.title, updatedAt: now } }];
}

export function markUndone(command: Of<"turn.markUndone">, { readModel, now }: DecideContext): EventDraft[] {
  const turn = readModel.turn(command.turnId);
  if (!turn || turn.threadId !== command.threadId) {
    throw new CommandRejected("turn_not_found", `no turn ${command.turnId} in ${command.threadId}`);
  }
  if (turn.undoneAt !== null) return [];
  return [{ type: "turn.undone", payload: { threadId: turn.threadId, turnId: turn.id, undoneAt: now } }];
}

export function editQueued(command: Of<"queue.edit">, ctx: DecideContext): EventDraft[] {
  const { readModel } = ctx;
  const { thread, entry } = requireQueued(readModel, command.threadId, command.messageId);
  requireUserEntry(entry);
  if (isQuestionReplyEntry(entry)) {
    throw new CommandRejected("message_locked", `message question reply ${entry.id} cannot be edited`);
  }
  if (command.skills !== undefined) {
    const skillError = validateMessageSkillMentions(command.text, command.skills, { allowLegacySyntax: true });
    if (skillError !== null) throw new CommandRejected("invalid_skill_mentions", skillError);
  }
  const nextSkills =
    command.skills !== undefined
      ? command.skills
      : entry.skills !== undefined
        ? rebaseSkillMentions(entry.text, command.text, entry.skills, { allowLegacySyntax: true })
        : undefined;
  if (entry.text === command.text && isDeepStrictEqual(entry.skills, nextSkills)) return [];
  requireBody(command.text, entry.resources);
  if (entry.uiAction !== undefined) {
    if (command.text.trim().length === 0) {
      throw new CommandRejected("empty_message", "a UI action submission requires visible non-empty text");
    }
    if (isUiActionSlashCommand(command.text)) {
      throw new CommandRejected("ui_action_invalid", "a UI action submission cannot start with a slash command");
    }
    if (entry.uiAction.source === "openuiFence") {
      assertOpenUiSubmissionContextClean({
        resources: entry.resources,
        references: entry.references.filter((id) => command.text.includes(threadReference(id))),
        skills: nextSkills ?? [],
        session:
          entry.session?.kind === "links"
            ? { ...entry.session, ids: entry.session.ids.filter((id) => command.text.includes(threadReference(id))) }
            : entry.session,
      });
    }
  }
  // Editing is plain text: a referenced conversation whose marker is gone is no longer referenced; none is added.
  const session =
    entry.session?.kind === "links"
      ? { ...entry.session, ids: entry.session.ids.filter((id) => command.text.includes(threadReference(id))) }
      : undefined;
  const references = entry.references.filter((id) => command.text.includes(threadReference(id)));
  const events: EventDraft[] = [
    {
      type: "queue.edited",
      payload: {
        threadId: entry.threadId,
        entryId: entry.id,
        text: command.text,
        references,
        ...(session ? { session } : {}),
        ...(nextSkills !== undefined ? { skills: nextSkills } : {}),
      },
    },
  ];
  if (entry.preparing) {
    const nextQueue = readModel.queue(thread.id).map((e) =>
      e.id === entry.id
        ? {
            ...e,
            text: command.text,
            references,
            ...(session ? { session } : {}),
            ...(nextSkills !== undefined ? { skills: nextSkills } : {}),
            preparing: false,
          }
        : e,
    );
    events.push(...startNext(ctx, thread, nextQueue));
  }
  return events;
}

export function removeQueued(command: Of<"queue.remove">, ctx: DecideContext): EventDraft[] {
  const { readModel } = ctx;
  const { thread, entry } = requireQueued(readModel, command.threadId, command.messageId);
  if (entry.session?.kind !== "incoming") requireUserEntry(entry);
  const events: EventDraft[] = [{ type: "queue.removed", payload: { threadId: entry.threadId, entryId: entry.id } }];
  if (entry.preparing) {
    const rest = readModel.queue(thread.id).filter((e) => e.id !== entry.id);
    events.push(...startNext(ctx, thread, rest));
  }
  return events;
}

export function sendNow(command: Of<"queue.sendNow">, ctx: DecideContext): EventDraft[] {
  const { readModel } = ctx;
  const thread = requireLiveThread(readModel, command.threadId);
  const entry = readModel.queueEntry(command.messageId);
  if (!entry || entry.threadId !== thread.id) {
    throw new CommandRejected("message_not_found", `no queued message ${command.messageId} in ${thread.id}`);
  }
  if (entry.steering || entry.preparing) return [];
  requireUserEntry(entry);
  if (isQuestionReplyEntry(entry)) {
    throw new CommandRejected("message_locked", `message question reply ${entry.id} cannot be sent as a queued turn`);
  }
  if (entry.expectedPermissionMode != null && entry.expectedPermissionMode !== thread.permissionMode) {
    throw new CommandRejected(
      "permission_mode_changed",
      `thread ${thread.id} permissionMode is ${thread.permissionMode}, expected ${entry.expectedPermissionMode}`,
    );
  }
  if (!busy(ctx, thread.id, readModel.queue(thread.id))) {
    return requestTurn(ctx, thread, entry, "user");
  }
  if (entry.text.trimStart().startsWith("/")) {
    throw new CommandRejected("steer_unsupported", "slash commands wait for the turn to end (PRD §4.2)");
  }
  const active = readModel.activeTurn(thread.id);
  if (!canSteerInto(active, entry.guest)) {
    throw new CommandRejected(
      "steer_unsupported",
      "a message for another model than the one running waits for its turn to end",
    );
  }
  return [{ type: "queue.steerRequested", payload: { threadId: thread.id, entryId: entry.id } }];
}

interface ResumeQueuePlan {
  thread: Thread;
  pausedIds: string[];
  confirmedPermissionMode: PermissionMode | undefined;
  nextQueue: QueueEntry[];
}

/**
 * Validates `queue.resume` permission/scope constraints and builds the post-resume queue.
 * Shared by `resumeQueue` and `nextQueuedTurnTarget` so RPC commit-boundary checks stay single-source.
 */
function planResumeQueue(command: Of<"queue.resume">, readModel: ReadModel): ResumeQueuePlan {
  const thread = requireLiveThread(readModel, command.threadId);
  if (command.expectedPermissionMode !== undefined && command.expectedPermissionMode !== thread.permissionMode) {
    throw new CommandRejected(
      "permission_mode_changed",
      `thread ${thread.id} permissionMode is ${thread.permissionMode}, expected ${command.expectedPermissionMode}`,
    );
  }
  const queue = readModel.queue(thread.id);
  if (command.entryIds !== undefined) {
    const requested = new Set(command.entryIds);
    if (queue.some((e) => requested.has(e.id) && isQuestionReplyEntry(e))) {
      throw new CommandRejected("message_locked", "message question replies cannot be resumed into the queue");
    }
  }
  const heldEntries = queue.filter(
    (e) =>
      !isQuestionReplyEntry(e) &&
      !e.steering &&
      !e.preparing &&
      e.pausedAt !== null &&
      (command.releaseMessageId
        ? e.id === command.releaseMessageId && e.session?.kind === "incoming" && e.pauseReason === "awaiting_release"
        : e.pauseReason !== "awaiting_release"),
  );
  if (
    command.releaseMessageId &&
    (heldEntries.length !== 1 ||
      command.entryIds?.length !== 1 ||
      command.entryIds[0] !== command.releaseMessageId ||
      command.expectedPermissionMode !== thread.permissionMode)
  )
    throw new CommandRejected("message_locked", "Select exactly one waiting message to release");
  let pausedEntries: QueueEntry[];
  if (command.entryIds !== undefined) {
    const allowed = new Set(command.entryIds);
    pausedEntries = heldEntries.filter((e) => allowed.has(e.id));
  } else {
    // Without an explicit entryIds scope, refuse cross-mode rebinding of protected entries so entries
    // that paused while the command was in flight cannot piggyback on another entry's confirmation.
    if (
      heldEntries.some((e) => e.expectedPermissionMode != null && e.expectedPermissionMode !== thread.permissionMode)
    ) {
      throw new CommandRejected(
        "permission_mode_changed",
        `thread ${thread.id} permissionMode is ${thread.permissionMode}, cross-mode resume requires explicit entryIds and expectedPermissionMode`,
      );
    }
    pausedEntries = heldEntries;
  }
  const hasProtectedPaused = pausedEntries.some((e) => e.expectedPermissionMode != null);
  if (
    command.expectedPermissionMode === undefined &&
    pausedEntries.some((e) => e.expectedPermissionMode != null && e.expectedPermissionMode !== thread.permissionMode)
  ) {
    throw new CommandRejected(
      "permission_mode_changed",
      `thread ${thread.id} permissionMode is ${thread.permissionMode}, protected paused entries require explicit expectedPermissionMode`,
    );
  }
  const pausedIds = pausedEntries.map((e) => e.id);
  const pausedSet = new Set(pausedIds);
  const confirmedPermissionMode = hasProtectedPaused ? thread.permissionMode : undefined;
  const nextQueue = queue.map((e) => {
    if (!pausedSet.has(e.id)) return e;
    return {
      ...e,
      pausedAt: null,
      pauseReason: null,
      ...(e.expectedPermissionMode != null ? { expectedPermissionMode: thread.permissionMode } : {}),
    };
  });
  return { thread, pausedIds, confirmedPermissionMode, nextQueue };
}

/**
 * Providers of every valid queued entry that `queue.resume` unpauses or `queue.restore` inserts as runnable
 * (regardless of prior pause reason, excluding stale task entries and entries that remain paused).
 * Leaves canonical command rejections to the decider so RPC availability checks never mask them.
 */
export function resumedIdentityProviders(
  command: Of<"queue.resume" | "queue.restore">,
  readModel: ReadModel,
  now = Date.now(),
): Set<ProviderId> {
  const providers = new Set<ProviderId>();
  const ctx: DecideContext = { environmentId: "", scratchRoot: "", readModel, now, newId: () => "" };
  if (command.type === "queue.resume") {
    let plan: ResumeQueuePlan;
    try {
      plan = planResumeQueue(command, readModel);
    } catch (error) {
      // Leave canonical rejections to the decider.
      if (error instanceof CommandRejected) return providers;
      throw error;
    }
    for (const id of plan.pausedIds) {
      const entry = readModel.queueEntry(id);
      if (!entry) continue;
      const provider = queuedEntryProvider(ctx, plan.thread, entry);
      if (provider) providers.add(provider);
    }
    return providers;
  }
  const thread = readModel.thread(command.threadId);
  if (!thread || thread.archivedAt !== null) return providers;
  let entries: QueueEntry[];
  try {
    entries = buildRestoredQueue(command, readModel, thread, now).entries;
  } catch (error) {
    // Leave canonical rejections to the decider.
    if (error instanceof CommandRejected) return providers;
    throw error;
  }
  for (const entry of entries) {
    if (entry.pausedAt !== null) continue;
    const provider = queuedEntryProvider(ctx, thread, entry);
    if (provider) providers.add(provider);
  }
  return providers;
}

export function resumeQueue(command: Of<"queue.resume">, ctx: DecideContext): EventDraft[] {
  const { thread, pausedIds, confirmedPermissionMode, nextQueue } = planResumeQueue(command, ctx.readModel);
  const events: EventDraft[] = [];
  if (pausedIds.length > 0) {
    events.push({
      type: "queue.resumed",
      payload: {
        threadId: thread.id,
        entryIds: pausedIds,
        ...(confirmedPermissionMode !== undefined ? { confirmedPermissionMode } : {}),
      },
    });
  }
  events.push(...startNext(ctx, thread, nextQueue));
  return events;
}

/** Use exactly the same queue, owner generation and follow-up authorization as startNext.
 * The capability check and the turn must always target the same provider and grant. */
export function nextQueuedTurnTarget(
  command: Of<"queue.resume" | "queue.restore">,
  readModel: ReadModel,
  now = Date.now(),
): { provider: ProviderId; mode: PermissionMode } | undefined {
  const thread = readModel.thread(command.threadId);
  if (!thread || readModel.activeTurn(thread.id)) return undefined;
  let queue: readonly QueueEntry[];
  if (command.type === "queue.resume") {
    try {
      queue = planResumeQueue(command, readModel).nextQueue;
    } catch (error) {
      // Leave canonical rejections to the decider.
      if (error instanceof CommandRejected) return undefined;
      throw error;
    }
  } else {
    const { entries, ordered } = buildRestoredQueue(command, readModel, thread, now);
    if (!entries.length) return undefined;
    queue = ordered;
  }
  const ctx: DecideContext = { environmentId: "", scratchRoot: "", readModel, now, newId: () => "" };
  const { next, delegated } = selectNextTurn(ctx, thread, queue);
  if (!next) return undefined;
  return {
    provider: (delegated?.followupModel ?? next.guest?.model ?? thread.model).provider,
    mode: delegated ? capPermission(thread.permissionMode, delegated.permissionMode) : thread.permissionMode,
  };
}

/**
 * Computes the restored queue entries and their merged, position-ordered queue using the exact same
 * deduplication and `messageIdTaken` rules as `restoreQueued` (also used by RPC commit-boundary checks).
 * For retired legacy UI entries (`fence` / `block`), `session_unavailable` from `submittedLinks` is
 * classified as `ui_action_invalid` so mixed-batch restore can isolate the legacy entry instead of
 * blocking ordinary entries; ordinary entries, OpenUI entries, and all other errors stay unchanged.
 */
export function buildRestoredQueue(
  command: Of<"queue.restore">,
  readModel: DecideContext["readModel"],
  thread: Thread,
  now: number,
): { entries: QueueEntry[]; ordered: QueueEntry[]; selected: Of<"queue.restore">["entries"] } {
  const queue = readModel.queue(thread.id);
  // Back already (an undo sent twice), or one id given twice: left as it is.
  const seen = new Set<string>();
  const selected = command.entries.filter((e) => {
    if (seen.has(e.messageId) || readModel.messageIdTaken(e.messageId)) return false;
    seen.add(e.messageId);
    return true;
  });
  if (selected.length === 0) return { entries: [], ordered: queue, selected };
  // Where they were, unless asked otherwise or a message queued since took a place: then after the others, in order.
  const taken = new Set(queue.map((e) => e.position));
  const keepPlaces = !command.atEnd && selected.every((e) => !taken.has(e.position));
  let last = queue.at(-1)?.position ?? 0;
  const entries: QueueEntry[] = selected.map((e) => {
    let links: ReturnType<typeof submittedLinks>;
    try {
      links = submittedLinks(readModel, thread.id, e);
    } catch (error) {
      if (
        e.uiAction !== undefined &&
        isLegacyUiActionSource(e.uiAction.source) &&
        error instanceof CommandRejected &&
        error.code === "session_unavailable"
      ) {
        throw new CommandRejected(
          "ui_action_invalid",
          `legacy UI action ${e.uiAction.source}:${e.uiAction.blockIndex}:${e.uiAction.actionId} on item ${e.uiAction.sourceItemId} references an unavailable session link`,
        );
      }
      throw error;
    }
    const guest = userGuest(e.modelOverride ?? null);
    const expected = e.expectedPermissionMode ?? null;
    const permissionMismatch = expected !== null && expected !== thread.permissionMode;
    const pauseReason = e.pauseReason ?? (permissionMismatch ? "permission_changed" : null);
    return {
      id: e.messageId,
      threadId: thread.id,
      text: e.text,
      resources: e.resources,
      references: e.references,
      ...links,
      ...(e.skills !== undefined ? { skills: e.skills } : {}),
      position: keepPlaces ? e.position : ++last,
      steering: false,
      preparing: false,
      pausedAt: pauseReason ? now : null,
      pauseReason,
      origin: "user",
      taskId: null,
      generation: null,
      guest,
      ...(expected ? { expectedPermissionMode: expected } : {}),
      ...(e.uiAction !== undefined ? { uiAction: e.uiAction } : {}),
      createdAt: now,
    };
  });
  const ordered = [...queue, ...entries].toSorted((a, b) => a.position - b.position);
  return { entries, ordered, selected };
}

export function restoreQueued(command: Of<"queue.restore">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const thread = requireLiveThread(readModel, command.threadId);
  const { entries, ordered, selected } = buildRestoredQueue(command, readModel, thread, now);
  if (entries.length === 0) return [];
  const seenUiActions = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const raw = selected[i]!;
    requireBody(e.text, e.resources);
    if (e.uiAction !== undefined) {
      if (isLegacyUiActionSource(e.uiAction.source)) {
        validateLegacyUiActionRestore(readModel, thread.id, raw, e.uiAction, ctx.legacyUiUndo, now);
      } else {
        validateUiActionSubmission(readModel, thread.id, e.text, e.uiAction, {
          resources: e.resources,
          references: e.references,
          skills: e.skills ?? [],
          sessionIds: raw.sessionIds ?? [],
          session: e.session,
        });
      }
      const key = `${e.uiAction.sourceItemId}\0${e.uiAction.source}\0${e.uiAction.blockIndex}\0${e.uiAction.actionId}`;
      if (seenUiActions.has(key)) {
        throw new CommandRejected(
          "ui_action_already_submitted",
          `UI action ${e.uiAction.source}:${e.uiAction.blockIndex}:${e.uiAction.actionId} on item ${e.uiAction.sourceItemId} is duplicated in restore`,
        );
      }
      seenUiActions.add(key);
    }
    if (e.skills !== undefined) {
      const skillError = validateMessageSkillMentions(e.text, e.skills, { allowLegacySyntax: true });
      if (skillError !== null) throw new CommandRejected("invalid_skill_mentions", skillError);
    }
  }
  return [
    ...entries.map((entry): EventDraft => ({ type: "queue.added", payload: { entry } })),
    ...startNext(ctx, thread, ordered),
  ];
}

export function interrupt(command: Of<"turn.interrupt" | "tasks.interrupt">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const thread = requireThread(readModel, command.threadId);
  const events: EventDraft[] = [];
  const turn = readModel.activeTurn(thread.id);
  if (command.type === "turn.interrupt") {
    if (turn?.id !== command.turnId) throw new CommandRejected("turn_stale", "the selected turn is no longer active");
  } else {
    const tasks = readModel.tasksRequestedBy(thread.id).filter((t) => ACTIVE_TASK_STATUSES.includes(t.status));
    if (
      turn ||
      tasks.length !== command.tasks.length ||
      tasks.some((t) => !command.tasks.some((target) => target.taskId === t.id && target.generation === t.generation))
    ) {
      throw new CommandRejected("turn_stale", "the selected tasks changed");
    }
  }
  const withTasks = command.type === "tasks.interrupt" || command.withTasks !== false;
  // The task tree below goes too, even when the thread itself is idle, waiting for its tasks.
  if (withTasks) {
    for (const task of readModel.tasksRequestedBy(thread.id)) events.push(...cancelTask(ctx, task, false));
  }
  // Waiting on those tasks to settle its own task, with no turn of that task running (idle, or the user chatting
  // there): that task ends here, as a stopped task turn would have ended it.
  if (withTasks) events.push(...settleIdleTask(ctx, thread.id));
  // The agent's invitations (`invite_reply`) go with the user's stop, as its tasks do; the user's own messages wait.
  const invitations = withTasks ? readModel.queue(thread.id).filter((e) => e.guest?.invitedBy === "agent") : [];
  for (const entry of invitations) events.push(queueRemoved(ctx, entry));
  const withdrawn = new Set(invitations.map((e) => e.id));
  if (!turn) return events;
  if (turn.interruptRequestedAt === null) {
    events.push({
      type: "turn.interruptRequested",
      payload: { threadId: thread.id, turnId: turn.id, requestedAt: now },
    });
  }
  // Stopping also holds back what was queued behind the turn until the user resumes.
  const toPause = readModel
    .queue(thread.id)
    .filter((e) => e.pausedAt === null && !withdrawn.has(e.id) && !isQuestionReplyEntry(e));
  if (toPause.length > 0) {
    events.push({
      type: "queue.paused",
      payload: { threadId: thread.id, entryIds: toPause.map((e) => e.id), pausedAt: now, reason: "stopped" },
    });
  }
  return events;
}

export function respond(command: Of<"request.respond">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const request = readModel.request(command.requestId);
  if (!request || request.threadId !== command.threadId) {
    throw new CommandRejected("request_not_found", `no request ${command.requestId} in ${command.threadId}`);
  }
  if (request.status !== "pending") {
    throw new CommandRejected("request_not_pending", `request ${request.id} is ${request.status}`);
  }
  if (request.runtimeInstanceId !== command.runtimeInstanceId) {
    throw new CommandRejected("stale_runtime", "the runtime binding changed");
  }
  if (request.pendingVersion !== command.pendingVersion) {
    throw new CommandRejected("request_stale", "the pending request changed");
  }
  const problem = answerProblem(request.request, command.answer);
  if (problem) throw new CommandRejected("answer_invalid", problem);
  const answered: EventDraft = {
    type: "request.answered",
    payload: { threadId: request.threadId, requestId: request.id, answer: command.answer, answeredAt: now },
  };
  // Asked by Suco itself: the answer is carried out here, not by a provider.
  if (request.request.kind === "delegation_approval") {
    return [answered, ...answerDelegation(ctx, request.request, command.answer.kind === "approve")];
  }
  return [answered];
}

/** Why `answer` does not fit `request`, or `null` when it does. */
export function answerProblem(request: RuntimeRequest, answer: RuntimeAnswer): string | null {
  switch (request.kind) {
    case "tool_approval":
      if (answer.kind !== "approve" && answer.kind !== "deny") return "a tool approval takes approve or deny";
      if (answer.kind === "approve" && answer.scope === "session" && !request.allowForSession) {
        return "this request cannot be approved for the whole session";
      }
      return null;
    case "plan_approval":
      if (answer.kind !== "approve" && answer.kind !== "deny") return "a plan approval takes approve or deny";
      if (answer.kind === "approve" && answer.scope === "session") return "a plan is approved once";
      return null;
    case "delegation_approval":
      if (answer.kind !== "approve" && answer.kind !== "deny") return "a delegation approval takes approve or deny";
      if (answer.kind === "approve" && answer.scope === "session") return "a delegation is approved once";
      return null;
    case "elicitation":
      return validateElicitationAnswer(request, answer);
    case "user_input":
      return validateUserInputAnswer(request, answer, { secretMode: "redacted" });
    default:
      return "unknown request kind";
  }
}

export function recover(ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const events: EventDraft[] = [];
  const active = readModel.activeTurns();
  // A task that settles here wakes its requester with the wake-up held, like the rest of the queues: nothing starts
  // before the Session Manager runs, and the user resumes it.
  for (const turn of active) events.push(...closeTurn(ctx, turn, "interrupted", HOST_RESTARTED, null, true));
  const closedWithTurn = new Set(active.map((t) => t.id));
  // Host-owned approvals survive recovery, but buttons from before the restart must not.
  for (const request of readModel.pendingRequests()) {
    if (
      request.request.kind === "delegation_approval" &&
      !events.some((e) => e.type === "request.closed" && e.payload.requestId === request.id)
    ) {
      events.push({
        type: "request.opened",
        payload: { request: { ...request, pendingVersion: request.pendingVersion + 1 } },
      });
    }
  }
  const expiring = readModel
    .pendingRequests()
    // Suco's own requests (a delegation to approve) do not depend on a provider session: they wait on.
    .filter((r) => r.request.kind !== "delegation_approval")
    .filter((r) => r.turnId === null || !closedWithTurn.has(r.turnId));
  for (const request of expiring) {
    events.push({
      type: "request.closed",
      payload: { threadId: request.threadId, requestId: request.id, status: "expired", closedAt: now },
    });
  }
  for (const request of readModel.pendingDeliveryRequests()) {
    events.push({
      type: "request.deliveryUpdated",
      payload: { threadId: request.threadId, requestId: request.id, status: "uncertain" },
    });
  }
  for (const threadId of readModel.threadsWithQueue()) {
    const queue = readModel.queue(threadId);
    // Whether an in-flight steer reached the provider is unknowable now: the message stays queued, paused.
    const uncertain = queue.filter((e) => e.steering);
    for (const entry of uncertain) {
      events.push({ type: "queue.steerFailed", payload: { threadId, entryId: entry.id, position: entry.position } });
    }
    if (uncertain.length > 0) {
      events.push({
        type: "queue.paused",
        payload: { threadId, entryIds: uncertain.map((e) => e.id), pausedAt: now, reason: "steer_uncertain" },
      });
    }
    const toPause = queue
      .filter((e) => e.pausedAt === null && !e.steering && !isQuestionReplyEntry(e))
      .map((e) => e.id);
    if (toPause.length > 0) {
      events.push({
        type: "queue.paused",
        payload: { threadId, entryIds: toPause, pausedAt: now, reason: "host_restarted" },
      });
    }
  }
  return events;
}

export function bindNative(command: Of<"thread.bindNative">, { readModel }: DecideContext): EventDraft[] {
  const thread = requireThread(readModel, command.threadId);
  const guestModel = command.guestModel ?? null;
  if (readModel.nativeThreadId(thread.id, command.provider, guestModel) === command.nativeThreadId) return [];
  return [
    {
      type: "thread.nativeBound",
      payload: { threadId: thread.id, provider: command.provider, nativeThreadId: command.nativeThreadId, guestModel },
    },
  ];
}

/**
 * The thread's agent hands another model the floor for one turn (Suco MCP `invite_reply`): the
 * invitation queues behind the inviting turn, locked as a task's message is. Refused (`invite_refused`) from a turn
 * that is not running, from a delegated task's turn (its result is settled by that turn, and a turn queued after it
 * would come too late or keep the task waiting), from a turn being stopped (the stop withdrew the others), to the
 * inviting model itself, and past `MAX_GUEST_CHAIN` agent invitations for one request, side by side or one after
 * another (the user's own message starts a new count).
 */
export function invite(command: Of<"thread.invite">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const thread = requireLiveThread(readModel, command.threadId);
  // Sent again (a retried call): queued once.
  if (readModel.messageIdTaken(command.messageId)) return [];
  const from = readModel.turn(command.fromTurnId);
  // Running: a turn its provider has not started yet (pending) has made no call, so this one is another's (one that
  // ended before it came in).
  if (!from || from.threadId !== thread.id || from.status !== "running") {
    throw new CommandRejected("invite_refused", "invite_reply works only from a turn that is running");
  }
  if (from.interruptRequestedAt !== null) {
    throw new CommandRejected("invite_refused", "the user stopped this turn: do not invite anyone now");
  }
  if (from.taskId !== null) {
    throw new CommandRejected(
      "invite_refused",
      "this turn works on a delegated task: report back to the conversation that delegated it instead of inviting another model",
    );
  }
  if (sameSpeaker(from.model, command.target)) {
    throw new CommandRejected(
      "invite_refused",
      `${command.target.provider}/${command.target.model} is the model running this turn: answer yourself`,
    );
  }
  // The request it answers: for an invited guest, its own latest confirmed user steer once one has joined it, else
  // the request the invitation recorded along the relay; otherwise the latest request the turn has taken, as of now.
  const turnSteer = from.guest?.invitedBy === "agent" ? readModel.latestTurnUserMessage(from.id) : undefined;
  const answered =
    from.guest?.invitedBy === "agent" && !turnSteer
      ? { requestId: from.guest.requestId, asOf: from.guest.asOf }
      : {
          requestId: turnSteer?.id ?? readModel.latestRequest(thread.id)?.id ?? null,
          asOf: readModel.nextItemOrdinal(thread.id) - 1,
        };
  const chain = readModel.invitationsFor(thread.id, answered.requestId) + 1;
  if (chain > MAX_GUEST_CHAIN) {
    throw new CommandRejected(
      "invite_refused",
      `${MAX_GUEST_CHAIN} invited replies for this request already: answer the user yourself; the next message from the user starts a new count`,
    );
  }
  const queue = queueNow(ctx, thread.id);
  const pauseForProvider = ctx.providerIdentityChangedSince?.(command.target.provider, from.createdAt) === true;
  const entry: QueueEntry = {
    id: command.messageId,
    threadId: thread.id,
    text: command.text,
    resources: [],
    references: [],
    position: (queue.at(-1)?.position ?? 0) + 1,
    steering: false,
    preparing: false,
    pausedAt: pauseForProvider ? now : null,
    pauseReason: pauseForProvider ? "provider_changed" : null,
    origin: "agent",
    taskId: null,
    generation: null,
    guest: { model: command.target, invitedBy: "agent", inviter: from.model, fromTurnId: from.id, chain, ...answered },
    createdAt: now,
  };
  const added = queueAdded(ctx, entry);
  return pauseForProvider ? [added] : [added, ...startNext(ctx, thread, queueNow(ctx, thread.id))];
}

export function markStarted(command: Of<"turn.markStarted">, { readModel, now }: DecideContext): EventDraft[] {
  const turn = requireTurn(readModel, command.threadId, command.turnId);
  if (turn.status !== "pending") return [];
  return [
    {
      type: "turn.started",
      payload: {
        threadId: turn.threadId,
        turnId: turn.id,
        nativeTurnId: command.nativeTurnId,
        startedAt: now,
        conversation: command.conversation,
        ...(command.appliedEffort !== undefined ? { appliedEffort: command.appliedEffort } : {}),
        ...(command.effortSource !== undefined ? { effortSource: command.effortSource } : {}),
      },
    },
  ];
}

export function markHandoff(command: Of<"turn.markHandoff">, { readModel }: DecideContext): EventDraft[] {
  const turn = requireTurn(readModel, command.threadId, command.turnId);
  const { conversation, handoff } = command;
  // Pending → confirmed or cleared, for the conversation it was recorded for; a confirmed package stays.
  if (turn.handoff !== null && !turn.handoff.uncertain) return [];
  if (turn.handoff !== null && readModel.turnConversation(turn.id) !== conversation) return [];
  if (turn.handoff === null && handoff === null) return [];
  return [
    { type: "turn.handoffDelivered", payload: { threadId: turn.threadId, turnId: turn.id, conversation, handoff } },
  ];
}

export function setChecklist(command: Of<"turn.setChecklist">, { readModel, now }: DecideContext): EventDraft[] {
  const turn = requireTurn(readModel, command.threadId, command.turnId);
  if (turn.status !== "pending" && turn.status !== "running") return [];
  const steps = command.steps;
  const rawExplanation = command.explanation?.trim() ?? "";
  const explanation = steps.length === 0 || rawExplanation === "" ? null : rawExplanation;
  const prev = turn.checklist;
  if (steps.length === 0) {
    if (prev === null || prev.steps.length === 0) return [];
    return [
      {
        type: "turn.checklistUpdated",
        payload: {
          threadId: turn.threadId,
          turnId: turn.id,
          checklist: { steps: [], explanation: null, updatedAt: now },
        },
      },
    ];
  }
  if (prev !== null && prev.explanation === explanation && isDeepStrictEqual(prev.steps, steps)) return [];
  return [
    {
      type: "turn.checklistUpdated",
      payload: { threadId: turn.threadId, turnId: turn.id, checklist: { steps, explanation, updatedAt: now } },
    },
  ];
}

export function adopt(command: Of<"turn.adopt">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const thread = requireThread(readModel, command.threadId);
  const entries = command.messageIds
    .map((id) => readModel.queueEntry(id))
    .filter((e): e is QueueEntry => e !== undefined && e.threadId === thread.id && !isQuestionReplyEntry(e));
  if (entries.length === 0) return [];
  const active = readModel.activeTurn(thread.id);
  const events: EventDraft[] = [];
  let turnId: string;
  let rest: QueueEntry[];
  if (active) {
    // The Host already started another turn: the provider is running these as part of it.
    turnId = active.id;
    rest = entries;
  } else {
    const [first, ...others] = entries as [QueueEntry, ...QueueEntry[]];
    const requested = requestTurn(ctx, thread, first, "user", command.turnId, command.model);
    events.push(...requested, {
      type: "turn.started",
      payload: {
        threadId: thread.id,
        turnId: command.turnId,
        nativeTurnId: command.nativeTurnId,
        startedAt: now,
        conversation: command.conversation,
        ...(command.appliedEffort !== undefined ? { appliedEffort: command.appliedEffort } : {}),
        ...(command.effortSource !== undefined ? { effortSource: command.effortSource } : {}),
      },
    });
    turnId = command.turnId;
    rest = others;
  }
  for (const entry of rest) events.push(steered(entry, turnId, takeOrdinal(ctx, thread.id), now));
  return events;
}

export function markSteered(command: Of<"turn.markSteered">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const turn = requireTurn(readModel, command.threadId, command.turnId);
  const entry = readModel.queueEntry(command.messageId);
  if (!entry || entry.threadId !== turn.threadId) return [];
  if (isQuestionReplyEntry(entry)) {
    if (!entry.steering) return [];
    const sourceItem = readModel.item(entry.questionReply!.sourceItemId);
    if (
      !sourceItem ||
      sourceItem.threadId !== turn.threadId ||
      sourceItem.turnId !== turn.id ||
      sourceItem.kind !== "assistant_message" ||
      !sourceItem.questions?.length
    ) {
      return [];
    }
  }
  const events: EventDraft[] = [steered(entry, turn.id, takeOrdinal(ctx, turn.threadId), now)];
  // Confirmed after its turn ended: the queue waited for this answer (see `busy`) and can go on now.
  const thread = readModel.thread(turn.threadId);
  if (thread && thread.archivedAt === null && turn.status !== "pending" && turn.status !== "running") {
    events.push(
      ...startNext(
        ctx,
        thread,
        readModel.queue(thread.id).filter((e) => e.id !== entry.id),
      ),
    );
  }
  return events;
}

export function markCompleted(command: Of<"turn.markCompleted">, ctx: DecideContext): EventDraft[] {
  const { readModel } = ctx;
  const turn = requireTurn(readModel, command.threadId, command.turnId);
  if (turn.status !== "pending" && turn.status !== "running") return [];
  const events = closeTurn(
    ctx,
    turn,
    command.status,
    command.error,
    command.usage,
    false,
    command.nativeAnchor ?? null,
  );
  const thread = readModel.thread(turn.threadId);
  // `ending`: this command ends the turn, but the projection still shows it running until the events apply.
  if (thread && thread.archivedAt === null) {
    events.push(...startNext(ctx, thread, queueNow(ctx, thread.id), turn.id));
  }
  return events;
}

export function markSteerFailed(command: Of<"queue.markSteerFailed">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const entry = readModel.queueEntry(command.messageId);
  if (!entry || entry.threadId !== command.threadId || !entry.steering) return [];
  const queue = readModel.queue(entry.threadId);
  if (isQuestionReplyEntry(entry)) {
    const events: EventDraft[] = [
      {
        type: "queue.removed",
        payload: { threadId: entry.threadId, entryId: entry.id, reason: "steer_rejected" },
      },
    ];
    const thread = readModel.thread(entry.threadId);
    if (thread && thread.archivedAt === null) {
      events.push(
        ...startNext(
          ctx,
          thread,
          queue.filter((e) => e.id !== entry.id),
        ),
      );
    }
    return events;
  }
  const position = Math.min(...queue.map((e) => e.position)) - 1;
  const events: EventDraft[] = [
    { type: "queue.steerFailed", payload: { threadId: entry.threadId, entryId: entry.id, position } },
  ];
  const thread = readModel.thread(entry.threadId);
  if (thread && thread.archivedAt === null) {
    const permissionMismatch =
      entry.expectedPermissionMode != null && entry.expectedPermissionMode !== thread.permissionMode;
    const fallbackProvider = queuedEntryProvider(ctx, thread, entry);
    const providerChanged =
      entry.pausedAt === null &&
      fallbackProvider !== null &&
      ctx.providerIdentityChangedSince?.(fallbackProvider, entry.createdAt) === true;
    const pauseReason = permissionMismatch
      ? ("permission_changed" as const)
      : (command.pauseReason ?? (providerChanged ? ("provider_changed" as const) : null));
    if (pauseReason) {
      events.push({
        type: "queue.paused",
        payload: { threadId: entry.threadId, entryIds: [entry.id], pausedAt: now, reason: pauseReason },
      });
    }
    const updated = queue.map((e) =>
      e.id === entry.id
        ? {
            ...e,
            steering: false,
            preparing: false,
            position,
            ...(pauseReason ? { pausedAt: now, pauseReason } : {}),
          }
        : e,
    );
    events.push(
      ...startNext(
        ctx,
        thread,
        updated.toSorted((a, b) => a.position - b.position),
      ),
    );
  } else if (thread && thread.archivedAt !== null) {
    events.push({
      type: "queue.paused",
      payload: { threadId: entry.threadId, entryIds: [entry.id], pausedAt: now, reason: "archived" },
    });
  }
  return events;
}

/**
 * Pauses unpaused, non-steering queued messages when a thread is archived so they never run unexpectedly on
 * unarchive or block native archive convergence. In-flight steers and existing pause reasons are preserved.
 */
export function pauseQueueForArchive(readModel: ReadModel, threadId: string, now: number): EventDraft[] {
  const toPause = readModel
    .queue(threadId)
    .filter((e) => e.pausedAt === null && !e.steering && !isQuestionReplyEntry(e))
    .map((e) => e.id);
  if (toPause.length === 0) return [];
  return [
    {
      type: "queue.paused",
      payload: { threadId, entryIds: toPause, pausedAt: now, reason: "archived" },
    },
  ];
}

/**
 * Pauses unpaused, non-steering queued messages whose `expectedPermissionMode` no longer matches `nextThread.permissionMode`
 * so a permission escalation never runs them silently (R1-4). If pausing cancels an in-flight front-of-queue
 * `preparing` entry, advances the queue so subsequent runnable messages continue without stalling.
 */
export function pauseQueueForPermissionChange(ctx: DecideContext, nextThread: Thread): EventDraft[] {
  const queue = ctx.readModel.queue(nextThread.id);
  const toPause = queue.filter(
    (e) =>
      e.pausedAt === null &&
      !e.steering &&
      !isQuestionReplyEntry(e) &&
      e.expectedPermissionMode != null &&
      e.expectedPermissionMode !== nextThread.permissionMode,
  );
  if (toPause.length === 0) return [];
  const pauseIds = new Set(toPause.map((e) => e.id));
  const cancelledPreparing = toPause.filter((e) => e.preparing);
  const events: EventDraft[] = [
    ...cancelledPreparing.map((e): EventDraft => ({
      type: "queue.prepareCancelled",
      payload: { threadId: nextThread.id, entryId: e.id },
    })),
    {
      type: "queue.paused",
      payload: {
        threadId: nextThread.id,
        entryIds: [...pauseIds],
        pausedAt: ctx.now,
        reason: "permission_changed",
      },
    },
  ];
  if (cancelledPreparing.length > 0 && nextThread.archivedAt === null) {
    const nextQueue = queue.map((e) =>
      pauseIds.has(e.id)
        ? { ...e, preparing: false, pausedAt: ctx.now, pauseReason: "permission_changed" as const }
        : e,
    );
    events.push(...startNext(ctx, nextThread, nextQueue));
  }
  return events;
}

/**
 * Resolves the provider a queued entry will actually execute on (matching `selectNextTurn` / `requestTurn`),
 * or `null` for stale task entries that will be dropped without running a turn.
 */
function queuedEntryProvider(ctx: DecideContext, thread: Thread, entry: QueueEntry): ProviderId | null {
  const delegated = queuedTask(ctx, entry);
  if (delegated === "stale") return null;
  return (delegated?.followupModel ?? entry.guest?.model ?? thread.model).provider;
}

/**
 * Pauses unpaused, non-steering queued messages whose actual target provider matches `command.provider`
 * (including guest overrides and delegated follow-ups) when that provider's account or runtime source changes,
 * so old content is never automatically delivered to a new identity. Preserves stricter existing pause reasons,
 * in-flight steers, message-question replies, and permission-change guards.
 */
export function pauseQueueForProviderChange(
  command: Of<"queue.pauseForProviderChange">,
  ctx: DecideContext,
): EventDraft[] {
  const { readModel, now } = ctx;
  const events: EventDraft[] = [];
  for (const threadId of readModel.threadsWithQueue()) {
    const thread = readModel.thread(threadId);
    if (!thread) continue;
    const queue = readModel.queue(threadId);
    const matched = queue.filter(
      (e) =>
        e.pausedAt === null &&
        !e.steering &&
        !isQuestionReplyEntry(e) &&
        queuedEntryProvider(ctx, thread, e) === command.provider,
    );
    if (matched.length === 0) continue;

    const cancelledPreparing = matched.filter((e) => e.preparing);
    for (const entry of cancelledPreparing) {
      events.push({
        type: "queue.prepareCancelled",
        payload: { threadId: thread.id, entryId: entry.id },
      });
    }

    const permissionChangedIds: string[] = [];
    const providerChangedIds: string[] = [];
    for (const entry of matched) {
      if (entry.expectedPermissionMode != null && entry.expectedPermissionMode !== thread.permissionMode) {
        permissionChangedIds.push(entry.id);
      } else {
        providerChangedIds.push(entry.id);
      }
    }
    if (permissionChangedIds.length > 0) {
      events.push({
        type: "queue.paused",
        payload: {
          threadId: thread.id,
          entryIds: permissionChangedIds,
          pausedAt: now,
          reason: "permission_changed",
        },
      });
    }
    if (providerChangedIds.length > 0) {
      events.push({
        type: "queue.paused",
        payload: {
          threadId: thread.id,
          entryIds: providerChangedIds,
          pausedAt: now,
          reason: "provider_changed",
        },
      });
    }

    if (cancelledPreparing.length > 0 && thread.archivedAt === null) {
      const permissionSet = new Set(permissionChangedIds);
      const providerSet = new Set(providerChangedIds);
      const nextQueue = queue.map((e) => {
        if (permissionSet.has(e.id)) {
          return { ...e, preparing: false, pausedAt: now, pauseReason: "permission_changed" as const };
        }
        if (providerSet.has(e.id)) {
          return { ...e, preparing: false, pausedAt: now, pauseReason: "provider_changed" as const };
        }
        return e;
      });
      events.push(...startNext(ctx, thread, nextQueue));
    }
  }
  return events;
}

/**
 * If a front-of-queue entry targeting the thread's own model is currently `preparing` when the thread's
 * model changes, cancel its legacy preparation and dispatch against the new target provider.
 */
export function reprepareQueueForModelChange(ctx: DecideContext, nextThread: Thread): EventDraft[] {
  if (nextThread.archivedAt !== null) return [];
  const queue = ctx.readModel.queue(nextThread.id);
  const preparing = queue.find((e) => e.preparing && e.guest === null);
  if (!preparing) return [];
  const nextQueue = queue.map((e) => (e.id === preparing.id ? { ...e, preparing: false } : e));
  return [
    { type: "queue.prepareCancelled", payload: { threadId: nextThread.id, entryId: preparing.id } },
    ...startNext(ctx, nextThread, nextQueue),
  ];
}

/** Complete an outstanding pre-upgrade job once, subject to current queue, workspace and permission checks. */
export function resolveQueuePrepare(command: Of<"queue.prepareResolved">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const thread = readModel.thread(command.threadId);
  if (!thread || thread.archivedAt !== null) return [];
  const entry = readModel.queueEntry(command.entryId);
  if (!entry || entry.threadId !== thread.id || !entry.preparing || entry.pausedAt !== null || entry.steering) {
    return [];
  }
  if (readModel.queuePrepareId(entry.id) !== command.prepareId) return [];
  if (readModel.activeTurn(thread.id) !== undefined) return [];

  const queue = readModel.queue(thread.id);
  const workspace = readModel.requireWorkspace(thread.workspaceId);
  const effectiveProvider = (entry.guest?.model ?? thread.model).provider;

  // A legacy preparation must never dispatch to a stale target.
  if (
    effectiveProvider !== command.targetProvider ||
    thread.workspaceId !== command.workspaceId ||
    workspace.version !== command.workspaceVersion
  ) {
    const nextQueue = queue.map((e) => (e.id === entry.id ? { ...e, preparing: false } : e));
    return [
      { type: "queue.prepareCancelled", payload: { threadId: thread.id, entryId: entry.id } },
      ...startNext(ctx, thread, nextQueue),
    ];
  }

  // Permission mode changed while preparing: pause with `permission_changed` instead of escalating silently.
  if (entry.expectedPermissionMode != null && entry.expectedPermissionMode !== thread.permissionMode) {
    const nextQueue = queue.map((e) =>
      e.id === entry.id ? { ...e, preparing: false, pausedAt: now, pauseReason: "permission_changed" as const } : e,
    );
    return [
      { type: "queue.prepareCancelled", payload: { threadId: thread.id, entryId: entry.id } },
      {
        type: "queue.paused",
        payload: { threadId: thread.id, entryIds: [entry.id], pausedAt: now, reason: "permission_changed" },
      },
      ...startNext(ctx, thread, nextQueue),
    ];
  }

  if (command.outcome === "ready") {
    return requestTurn(ctx, thread, entry, "user");
  }

  const pauseReason =
    command.outcome === "check_failed" ? ("skill_check_failed" as const) : ("skill_unavailable" as const);
  const nextQueue = queue.map((e) => (e.id === entry.id ? { ...e, preparing: false, pausedAt: now, pauseReason } : e));
  return [
    { type: "queue.prepareCancelled", payload: { threadId: thread.id, entryId: entry.id } },
    {
      type: "queue.paused",
      payload: { threadId: thread.id, entryIds: [entry.id], pausedAt: now, reason: pauseReason },
    },
    ...startNext(ctx, thread, nextQueue),
  ];
}

export function markSteerUncertain(command: Of<"queue.markSteerUncertain">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const entry = readModel.queueEntry(command.messageId);
  if (!entry || entry.threadId !== command.threadId || !entry.steering) return [];
  const threadId = entry.threadId;
  const events: EventDraft[] = [
    { type: "queue.steerFailed", payload: { threadId, entryId: entry.id, position: entry.position } },
    { type: "queue.paused", payload: { threadId, entryIds: [entry.id], pausedAt: now, reason: "steer_uncertain" } },
  ];
  const thread = readModel.thread(threadId);
  if (thread && thread.archivedAt === null) {
    const updated = readModel
      .queue(threadId)
      .map((e) =>
        e.id === entry.id ? { ...e, steering: false, pausedAt: now, pauseReason: "steer_uncertain" as const } : e,
      );
    events.push(...startNext(ctx, thread, updated));
  }
  return events;
}

export function recordItem(command: Of<"item.record">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const turn = requireTurn(readModel, command.threadId, command.turnId);
  const existing = readModel.item(command.itemId);
  if (existing && existing.turnId !== turn.id) {
    throw new CommandRejected("message_exists", `item ${command.itemId} belongs to another turn`);
  }
  if (command.content.kind === "context_compaction" || existing?.kind === "context_compaction") {
    if (!ACTIVE_TURN_STATUSES.includes(turn.status)) return [];
    if (existing?.kind === "context_compaction" && existing.status !== "running") return [];
  }
  if (existing && isDeepStrictEqual(contentOf(existing), command.content)) return [];
  const item = {
    id: command.itemId,
    threadId: turn.threadId,
    turnId: turn.id,
    ordinal: existing?.ordinal ?? takeOrdinal(ctx, turn.threadId),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    ...command.content,
  } satisfies Item;
  return [
    {
      type: "item.recorded",
      payload: {
        item,
        ...(command.physicalKeys ? { physicalKeys: command.physicalKeys } : {}),
        ...(command.fileVersions ? { fileVersions: command.fileVersions } : {}),
      },
    },
  ];
}

export function recordRequest(command: Of<"request.record">, ctx: DecideContext): EventDraft[] {
  const { readModel, now } = ctx;
  const thread = requireThread(readModel, command.threadId);
  if (readModel.request(command.requestId)) return [];
  const turn = command.turnId === null ? undefined : readModel.turn(command.turnId);
  return [
    {
      type: "request.opened",
      payload: {
        request: {
          id: command.requestId,
          runtimeInstanceId: command.runtimeInstanceId,
          pendingVersion: 1,
          threadId: thread.id,
          turnId: turn && turn.threadId === thread.id ? turn.id : null,
          ordinal: takeOrdinal(ctx, thread.id),
          request: command.request,
          status: "pending",
          answer: null,
          createdAt: now,
          closedAt: null,
        },
      },
    },
  ];
}

export function markRequestCancelled(
  command: Of<"request.markCancelled">,
  { readModel, now }: DecideContext,
): EventDraft[] {
  const request = readModel.request(command.requestId);
  if (!request || request.threadId !== command.threadId || request.status !== "pending") return [];
  return [
    {
      type: "request.closed",
      payload: {
        threadId: request.threadId,
        requestId: request.id,
        status: command.status ?? "cancelled",
        closedAt: now,
      },
    },
  ];
}

export function markRequestDelivery(command: Of<"request.markDelivery">, { readModel }: DecideContext): EventDraft[] {
  const request = readModel.request(command.requestId);
  if (!request || request.threadId !== command.threadId || request.status !== "answered") return [];
  if (request.deliveryStatus === command.status) return [];
  return [
    {
      type: "request.deliveryUpdated",
      payload: {
        threadId: request.threadId,
        requestId: request.id,
        status: command.status,
      },
    },
  ];
}

// ---------- helpers ----------

/** First queued entry that may start a turn: not paused, not being steered, not already preparing, not a targeted question reply. */
export function firstRunnable(queue: readonly QueueEntry[]): QueueEntry | undefined {
  return queue.find((e) => e.pausedAt === null && !e.steering && !e.preparing && !isQuestionReplyEntry(e));
}

/**
 * Whether the thread must not start a turn now: one is pending or running, a "send now" steer is still unresolved,
 * or a legacy outbox job still owns the front-of-queue entry (`preparing`).
 * `queue` is the thread's queue as it will be after the current command; `ending` a turn the command ends.
 */
function busy(ctx: DecideContext, threadId: string, queue: readonly QueueEntry[], ending?: string): boolean {
  const active = ctx.readModel.activeTurn(threadId);
  return (
    (active !== undefined && active.id !== ending) ||
    turnStaged(ctx, threadId) ||
    queue.some((e) => e.steering || e.preparing)
  );
}

/**
 * Selects the next entry of `queue` (in run order) that `startNext` would pass to `requestTurn`,
 * collecting any cleanup or hold events for skipped entries. Returns `next: undefined` when busy or nothing is startable.
 */
function selectNextTurn(
  ctx: DecideContext,
  thread: Thread,
  queue: readonly QueueEntry[],
  ending?: string,
): { events: EventDraft[]; next: QueueEntry | undefined; delegated?: Task | null } {
  if (busy(ctx, thread.id, queue, ending)) return { events: [], next: undefined };
  const events: EventDraft[] = [];
  let rest = queue;
  for (;;) {
    const next = firstRunnable(rest);
    if (!next) return { events, next: undefined };
    let delegated = queuedTask(ctx, next);
    if (delegated === "stale") {
      events.push(queueRemoved(ctx, next));
      rest = rest.filter((e) => e.id !== next.id);
      continue;
    }
    if (delegated && next.origin === "agent") {
      const decision = authorizeFollowup(ctx, next, delegated, thread);
      if (Array.isArray(decision)) {
        events.push(...decision);
        rest = rest.filter((e) => e.id !== next.id);
        continue;
      }
      delegated = decision;
    }
    // A queued message constrained to a prior permission mode pauses instead of escalating silently (R1-4).
    if (next.expectedPermissionMode != null && next.expectedPermissionMode !== thread.permissionMode) {
      events.push({
        type: "queue.paused",
        payload: { threadId: thread.id, entryIds: [next.id], pausedAt: ctx.now, reason: "permission_changed" },
      });
      rest = rest.filter((e) => e.id !== next.id);
      continue;
    }
    return { events, next, delegated };
  }
}

/**
 * Starts a turn with the first runnable
 * entry of `queue` (in run order), if the thread is not busy.
 */
export function startNext(
  ctx: DecideContext,
  thread: Thread,
  queue: readonly QueueEntry[],
  ending?: string,
): EventDraft[] {
  const { events, next, delegated } = selectNextTurn(ctx, thread, queue, ending);
  if (!next) return events;
  return [...events, ...requestTurn(ctx, thread, { ...next, delegated }, "user")];
}

/**
 * Resolve the turn's owner once, before dequeue. A nested result resumes only the generation
 * that asked for it. An obsolete result must never start an unrestricted conversation turn.
 */
function queuedTask(ctx: DecideContext, entry: QueueEntry): Task | null | "stale" {
  if (!entry.taskId || entry.origin === "user") return null;
  if (entry.origin === "system" && entry.generation === null) return null; // Direct reports to a parent.
  const source = taskNow(ctx, entry.taskId);
  if (!source || source.generation !== entry.generation) return "stale";
  let owner = source;
  if (entry.origin === "system") {
    if (!source.outerTaskId) return null;
    const outer = runningOuter(ctx, source);
    if (!outer) return "stale";
    owner = outer;
  }
  return owner.status === "running" && owner.childThreadId === entry.threadId ? owner : "stale";
}

/** The same model, whatever its effort or speed: one provider conversation of a thread's guests per model. */
function sameSpeaker(a: Pick<ModelSelection, "provider" | "model">, b: Pick<ModelSelection, "provider" | "model">) {
  return a.provider === b.provider && a.model === b.model;
}

/** Keep a deliberate one-turn pick even if the main picker still matches it at enqueue time. */
export function userGuest(override: ModelSelection | null): GuestTurn | null {
  if (override === null) return null;
  return { model: override, invitedBy: "user", inviter: null, fromTurnId: null, chain: 0, requestId: null, asOf: 0 };
}

/** A message says something: text, or at least one attachment. */
function requireBody(text: string, resources: readonly ResourceRef[]): void {
  if (text.trim() === "" && resources.length === 0) {
    throw new CommandRejected("empty_message", "a message needs text or an attachment");
  }
}

interface OpenUiSubmissionContextCheck {
  readonly resources?: readonly unknown[];
  readonly references?: readonly unknown[];
  readonly skills?: readonly unknown[];
  readonly sessionIds?: readonly unknown[];
  readonly session?: unknown;
}

/** Enforces that an OpenUI submission carries ONLY visible message text (no undeclared attachments, refs, skills, or session links). */
function assertOpenUiSubmissionContextClean(context?: OpenUiSubmissionContextCheck): void {
  if (!context) return;
  const hasSession =
    context.session !== undefined &&
    (typeof context.session !== "object" ||
      context.session === null ||
      !("ids" in context.session) ||
      !Array.isArray((context.session as { ids?: unknown }).ids) ||
      (context.session as { ids: unknown[] }).ids.length > 0);
  if (
    (context.resources && context.resources.length > 0) ||
    (context.references && context.references.length > 0) ||
    (context.skills && context.skills.length > 0) ||
    (context.sessionIds && context.sessionIds.length > 0) ||
    hasSession
  ) {
    throw new CommandRejected(
      "ui_action_invalid",
      "an OpenUI submit action cannot attach undeclared resources, references, session links, or skills",
    );
  }
}

/** Validates an active Generative UI card action submission: rejects retired legacy sources (`fence` / `block`), enforces visible non-empty non-slash text, same-thread interactive assistant source, strict OpenUI AST verification, clean submission context, and single-use dedup. */
function validateUiActionSubmission(
  readModel: ReadModel,
  threadId: string,
  text: string,
  uiAction: UiSubmittedActionRef,
  extra?: OpenUiSubmissionContextCheck,
): void {
  if (text.trim().length === 0) {
    throw new CommandRejected("empty_message", "a UI action submission requires visible non-empty text");
  }
  if (isUiActionSlashCommand(text)) {
    throw new CommandRejected("ui_action_invalid", "a UI action submission cannot start with a slash command");
  }
  if (isLegacyUiActionSource(uiAction.source)) {
    throw new CommandRejected(
      "ui_action_invalid",
      `legacy UI action source ${uiAction.source} no longer accepts new submissions`,
    );
  }
  const sourceItem = readModel.item(uiAction.sourceItemId);
  if (
    !sourceItem ||
    sourceItem.threadId !== threadId ||
    sourceItem.kind !== "assistant_message" ||
    sourceItem.partialSnapshot === true
  ) {
    throw new CommandRejected(
      "ui_action_invalid",
      `UI action source item ${uiAction.sourceItemId} is not an interactive assistant message in thread ${threadId}`,
    );
  }
  assertOpenUiSubmissionContextClean(extra);
  const checked = validateOpenUiFenceSubmitAction(sourceItem.text, uiAction.blockIndex, uiAction.actionId);
  if (!checked.ok) {
    throw new CommandRejected(
      "ui_action_invalid",
      `OpenUI submit action ${uiAction.blockIndex}:${uiAction.actionId} on item ${uiAction.sourceItemId} rejected (${checked.reason})`,
    );
  }
  if (readModel.hasSubmittedUiAction(threadId, uiAction)) {
    throw new CommandRejected(
      "ui_action_already_submitted",
      `UI action ${uiAction.source}:${uiAction.blockIndex}:${uiAction.actionId} on item ${uiAction.sourceItemId} was already submitted`,
    );
  }
}

/** Validates restoring an actively withdrawn historical legacy UI queue entry against live Host-local undo evidence, current source validity, and single-use deduplication. Pure: never mutates undo state. */
function validateLegacyUiActionRestore(
  readModel: ReadModel,
  threadId: string,
  raw: Of<"queue.restore">["entries"][number],
  uiAction: UiSubmittedActionRef,
  legacyUiUndo: LegacyUiUndoLookup | undefined,
  now: number,
): void {
  if (raw.text.trim().length === 0) {
    throw new CommandRejected("empty_message", "a UI action submission requires visible non-empty text");
  }
  if (isUiActionSlashCommand(raw.text)) {
    throw new CommandRejected("ui_action_invalid", "a UI action submission cannot start with a slash command");
  }
  const sourceItem = readModel.item(uiAction.sourceItemId);
  if (
    !sourceItem ||
    sourceItem.threadId !== threadId ||
    sourceItem.kind !== "assistant_message" ||
    sourceItem.partialSnapshot === true
  ) {
    throw new CommandRejected(
      "ui_action_invalid",
      `UI action source item ${uiAction.sourceItemId} is not an interactive assistant message in thread ${threadId}`,
    );
  }
  if (uiAction.source === "fence") {
    if (sourceItem.text.trim().length === 0) {
      throw new CommandRejected(
        "ui_action_invalid",
        `UI action source item ${uiAction.sourceItemId} has no fence text`,
      );
    }
  } else {
    const block = Array.isArray(sourceItem.blocks) ? sourceItem.blocks[uiAction.blockIndex] : undefined;
    if (!block || block.type !== UI_BLOCK_TYPE || block.version !== UI_BLOCK_VERSION) {
      throw new CommandRejected(
        "ui_action_invalid",
        `UI action source item ${uiAction.sourceItemId} has no ${UI_BLOCK_TYPE} v${UI_BLOCK_VERSION} block at index ${uiAction.blockIndex}`,
      );
    }
  }
  if (!legacyUiUndo?.matches(threadId, raw, now)) {
    throw new CommandRejected(
      "ui_action_invalid",
      `legacy UI action ${uiAction.source}:${uiAction.blockIndex}:${uiAction.actionId} on item ${uiAction.sourceItemId} cannot be restored without matching live undo evidence`,
    );
  }
  if (readModel.hasSubmittedUiAction(threadId, uiAction)) {
    throw new CommandRejected(
      "ui_action_already_submitted",
      `UI action ${uiAction.source}:${uiAction.blockIndex}:${uiAction.actionId} on item ${uiAction.sourceItemId} was already submitted`,
    );
  }
}

/** A message that starts a turn: the user's, or one carrying a delegated task (`agent`) or a wake-up (`system`). */
export interface TurnMessage {
  codexRetry?: Extract<Item, { kind: "user_message" }>["codexRetry"];
  id: string;
  text: string;
  resources: ResourceRef[];
  origin?: MessageOrigin;
  taskId?: string | null;
  /** The work this turn resumes. On a wake-up taskId identifies the reporting child instead. */
  delegated?: Task | null | undefined;
  references?: readonly string[];
  session?: QueueEntry["session"];
  skills?: readonly MessageSkillMention[];
  /** Another model speaks in the turn (its `guest`); the turn then runs on `guest.model`. */
  guest?: GuestTurn | null;
  /** Optional permission mode constraint carried into the Turn record (R1-4). */
  expectedPermissionMode?: PermissionMode | null;
  /** Generative UI card action that originated this user message. */
  uiAction?: UiSubmittedActionRef;
}

export function requestTurn(
  ctx: DecideContext,
  thread: Thread,
  message: TurnMessage,
  requestedBy: TurnRequester,
  turnId: string = ctx.newId(),
  model: ModelSelection = message.guest?.model ?? thread.model,
  workspaceVersion = ctx.readModel.requireWorkspace(thread.workspaceId).version,
): EventDraft[] {
  const { now } = ctx;
  const origin = message.origin ?? "user";
  // A user can override just the effort via @. Keep it queued with its selection, then use the
  // conversation's native session when the speaker is unchanged.
  const ownPick = message.guest?.invitedBy === "user" && sameSpeaker(model, thread.model);
  const guest = ownPick ? null : (message.guest ?? null);
  const task = message.delegated;
  if (task?.followupModel) model = task.followupModel;
  queueTaken(ctx, message.id);
  const turn: Turn = {
    workspaceId: thread.workspaceId,
    workspaceVersion,
    id: turnId,
    threadId: thread.id,
    ordinal: takeTurnOrdinal(ctx, thread.id),
    status: "pending",
    requestedBy: origin === "user" ? requestedBy : origin,
    model,
    freshContext: thread.contextClearPending,
    undoneAt: null,
    handoff: null,
    checklist: null,
    taskId: task?.id ?? null,
    generation: task?.generation ?? null,
    guest,
    ...(message.expectedPermissionMode ? { expectedPermissionMode: message.expectedPermissionMode } : {}),
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    createdAt: now,
    startedAt: null,
    completedAt: null,
  };
  const item: Item = {
    id: message.id,
    threadId: thread.id,
    turnId: turn.id,
    ordinal: takeOrdinal(ctx, thread.id),
    createdAt: now,
    updatedAt: now,
    kind: "user_message",
    text: message.text,
    resources: message.resources,
    origin,
    taskId: message.taskId ?? null,
    ...(task ? { delegationGrant: task.permissionMode } : {}),
    references: [...(message.references ?? [])],
    ...(message.session ? { session: message.session } : {}),
    ...(message.skills !== undefined ? { skills: [...message.skills] } : {}),
    ...(guest ? { guest } : {}),
    ...(ownPick ? { oneTurnBase: thread.model } : {}),
    // A retry needs the original permission even for ordinary sends without a strict
    // precondition. The initial delivery can still adopt a tightened permission.
    ...(model.provider === "codex" &&
    requestedBy === "user" &&
    thread.origin !== "side" &&
    !message.expectedPermissionMode
      ? { codexRetryPermission: thread.permissionMode }
      : {}),
    ...(message.codexRetry ? { codexRetry: message.codexRetry } : {}),
    ...(message.uiAction !== undefined ? { uiAction: message.uiAction } : {}),
  };
  const events: EventDraft[] = [{ type: "turn.requested", payload: { turn, message: item } }];
  if (task) events.push(...markTaskStarted(ctx, task));
  return events;
}

function steered(entry: QueueEntry, turnId: string, ordinal: number, now: number): EventDraft {
  const message: Item = {
    id: entry.id,
    threadId: entry.threadId,
    turnId,
    ordinal,
    createdAt: now,
    updatedAt: now,
    kind: "user_message",
    text: entry.text,
    resources: entry.resources,
    origin: entry.origin,
    taskId: entry.taskId,
    references: entry.references,
    ...(entry.session ? { session: entry.session } : {}),
    ...(entry.skills !== undefined ? { skills: entry.skills } : {}),
    steered: true,
    ...(entry.guest ? { guest: entry.guest } : {}),
    ...(entry.uiAction !== undefined ? { uiAction: entry.uiAction } : {}),
    ...(entry.questionReply !== undefined ? { questionReply: entry.questionReply } : {}),
  };
  return { type: "turn.steered", payload: { threadId: entry.threadId, turnId, message } };
}

/**
 * Ends a turn: open tool calls become interrupted, its pending requests expire. A turn working on a delegated task
 * settles the task and wakes its requester.
 */
function closeTurn(
  ctx: DecideContext,
  turn: Turn,
  status: "completed" | "interrupted" | "failed",
  error: string | null,
  usage: Turn["usage"],
  /** Recovery: a wake-up this queues waits, paused. */
  hold = false,
  nativeAnchor: string | null = null,
): EventDraft[] {
  const { readModel, now } = ctx;
  const events: EventDraft[] = [];
  for (const item of readModel.runningToolItems(turn.id)) {
    if (item.kind !== "tool_call") continue;
    events.push({ type: "item.recorded", payload: { item: { ...item, status: "interrupted", updatedAt: now } } });
  }
  const compactionEndStatus = status === "failed" ? "failed" : "interrupted";
  for (const item of readModel.runningCompactionItems(turn.id)) {
    if (item.kind !== "context_compaction") continue;
    events.push({
      type: "item.recorded",
      payload: { item: { ...item, status: compactionEndStatus, updatedAt: now } },
    });
  }
  for (const request of readModel.pendingRequests(turn.threadId).filter((r) => r.turnId === turn.id)) {
    events.push({
      type: "request.closed",
      payload: { threadId: request.threadId, requestId: request.id, status: "expired", closedAt: now },
    });
  }
  events.push({
    type: "turn.completed",
    payload: { threadId: turn.threadId, turnId: turn.id, status, error, usage, completedAt: now, nativeAnchor },
  });
  const workEndAt = hold ? readModel.turnLastActivityAt(turn) : now;
  events.push(...taskTurnEnded(ctx, turn, status, error, hold, workEndAt));
  return events;
}

function contentOf(item: Item): unknown {
  const { id: _id, threadId: _t, turnId: _u, ordinal: _o, createdAt: _c, updatedAt: _a, ...content } = item;
  return content;
}

function requireThread(readModel: ReadModel, id: string): Thread {
  const thread = readModel.thread(id);
  if (!thread) throw new CommandRejected("thread_not_found", `thread ${id} not found`);
  return thread;
}

/** A thread that can take new work: exists and is not archived. */
export function requireLiveThread(readModel: ReadModel, id: string): Thread {
  const thread = requireThread(readModel, id);
  if (thread.archivedAt !== null) throw new CommandRejected("thread_archived", `thread ${id} is archived`);
  return thread;
}

function requireTurn(readModel: ReadModel, threadId: string, turnId: string): Turn {
  const turn = readModel.turn(turnId);
  if (!turn || turn.threadId !== threadId) {
    throw new CommandRejected("turn_not_found", `no turn ${turnId} in thread ${threadId}`);
  }
  return turn;
}

/** Editing and removal both require a live thread and a message not being sent yet. */
function requireQueued(readModel: ReadModel, threadId: string, messageId: string) {
  const thread = requireLiveThread(readModel, threadId);
  const entry = readModel.queueEntry(messageId);
  if (!entry || entry.threadId !== thread.id) {
    throw new CommandRejected("message_not_found", `no queued message ${messageId} in ${thread.id}`);
  }
  if (entry.steering) throw new CommandRejected("message_steering", `message ${messageId} is being sent now`);
  return { thread, entry };
}

/**
 * A task or wake-up waits its turn as Suco queued it: editing or dropping it would leave its task without a turn,
 * and sending it early would skip the checks it gets when it starts. Stopping the task withdraws it.
 */
function requireUserEntry(entry: QueueEntry): void {
  if (entry.origin !== "user") {
    throw new CommandRejected("message_locked", `message ${entry.id} was queued by ${entry.origin}, not the user`);
  }
}
