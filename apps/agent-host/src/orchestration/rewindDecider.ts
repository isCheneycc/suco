import { bindWorkspace } from "./workspaceDecider.ts";
import type { Command, NativeCut, ProviderId, Task, Thread, Turn } from "@suco/protocol";
import { ACTIVE_TASK_STATUSES, ACTIVE_TURN_STATUSES } from "@suco/protocol";
import { forkTitle } from "@suco/shared";
import type { DecideContext } from "./decider.ts";
import { isQuestionReplyEntry } from "./messageQuestions.ts";
import type { ReadModel } from "./readModel.ts";
import { CommandRejected, type EventDraft } from "./types.ts";

// Rollback and fork: which turns go or are copied, checked here for both the
// decider and the RPC layer (which cuts the provider conversations before the command). Pure apart from reading
// projections, like the rest of the decider.

type Of<T extends Command["type"]> = Extract<Command, { type: T }>;

/** What rolling `thread` back to before a turn discards. */
export interface RollbackScope {
  thread: Thread;
  /** The turns that go: the one rolled back to and every later one, in order. */
  turns: Turn[];
  /** The first thread position they hold: requests and delegation blocks from here on go too. */
  fromOrdinal: number;
  /** Delegation blocks that go (their tasks are over and reported). */
  tasks: Task[];
}

/**
 * The scope of rolling `threadId` back to before `fromTurnId`, or why not: the thread is not idle (`thread_busy`: a
 * turn, a "send now", a request, or a message from an agent or Suco waiting), a turn that would go worked on a
 * delegated task (`turn_locked`), or a delegation that would go still runs or waits for approval (`tasks_running`).
 */
export function rollbackScope(read: ReadModel, threadId: string, fromTurnId: string): RollbackScope {
  const thread = read.thread(threadId);
  if (!thread) throw new CommandRejected("thread_not_found", `thread ${threadId} not found`);
  if (thread.archivedAt !== null) throw new CommandRejected("thread_archived", `thread ${threadId} is archived`);
  const from = read.turn(fromTurnId);
  if (!from || from.threadId !== thread.id) {
    throw new CommandRejected("turn_not_found", `no turn ${fromTurnId} in thread ${thread.id}`);
  }
  if (read.activeTurn(thread.id)) throw new CommandRejected("thread_busy", "roll back once the running turn has ended");
  const queue = read.queue(thread.id);
  if (queue.some((e) => e.steering)) {
    throw new CommandRejected("thread_busy", "a message is being sent into the conversation; roll back once it is in");
  }
  if (queue.some((e) => e.origin !== "user")) {
    throw new CommandRejected("thread_busy", "a delegated task's report or an invitation is waiting to run");
  }
  if (read.pendingRequests(thread.id).length > 0) {
    throw new CommandRejected("thread_busy", "answer the conversation's open requests before rolling back");
  }
  const turns = read.turnsFrom(thread.id, from.ordinal);
  if (turns.some((t) => ACTIVE_TURN_STATUSES.includes(t.status))) {
    throw new CommandRejected("thread_busy", "roll back once the running turn has ended");
  }
  if (turns.some((t) => t.taskId !== null)) {
    throw new CommandRejected(
      "turn_locked",
      "a turn that would be discarded worked on a delegated task; its task depends on it",
    );
  }
  const fromOrdinal = read.turnStart(from.id) ?? read.nextItemOrdinal(thread.id);
  const tasks = read.tasksRequestedBy(thread.id).filter((t) => t.ordinal >= fromOrdinal);
  const active = tasks.filter((t) => ACTIVE_TASK_STATUSES.includes(t.status));
  if (active.length > 0) {
    throw new CommandRejected(
      "tasks_running",
      `${active.length} delegated task(s) that would be discarded are still running or waiting for approval; stop them first`,
    );
  }
  return { thread, turns, fromOrdinal, tasks };
}

/** One bound provider conversation of a thread, and what of it a cut after a turn keeps. */
export interface ConversationPlan {
  provider: ProviderId;
  guestModel: string | null;
  /** Its id as bound now. */
  conversation: string;
  /** The turns that went to it and are kept, in order, with the provider's id of the last entry each left there. */
  kept: { turn: Turn; anchor: string | null }[];
  /** Turns after the cut went to it too: it saw something that is not kept. */
  later: boolean;
  /** It was handed a package it never confirmed: it is never resumed anyway. */
  uncertain: boolean;
}

/** The thread's bound provider conversations, with what of each a cut after turn ordinal `through` keeps. */
export function conversationPlans(read: ReadModel, threadId: string, through: number): ConversationPlan[] {
  return read.conversations(threadId).map(({ provider, guestModel, nativeThreadId }) => {
    const turns = read.conversationTurns(threadId, nativeThreadId);
    return {
      provider,
      guestModel,
      conversation: nativeThreadId,
      kept: turns.filter((t) => t.turn.ordinal <= through),
      later: turns.some((t) => t.turn.ordinal > through),
      uncertain: read.handoffUncertain(threadId, nativeThreadId),
    };
  });
}

/** The turn a fork of `sourceId` goes through: `throughTurnId`, or the latest finished one (`null`). */
export function forkThrough(read: ReadModel, sourceId: string, throughTurnId: string | null): Turn {
  if (throughTurnId !== null) {
    const turn = read.turn(throughTurnId);
    if (!turn || turn.threadId !== sourceId) {
      throw new CommandRejected("turn_not_found", `no turn ${throughTurnId} in thread ${sourceId}`);
    }
    if (ACTIVE_TURN_STATUSES.includes(turn.status)) {
      throw new CommandRejected("turn_not_finished", "fork from a turn once it has finished");
    }
    return turn;
  }
  const finished = read.turnsFrom(sourceId).findLast((t) => !ACTIVE_TURN_STATUSES.includes(t.status));
  if (!finished) throw new CommandRejected("turn_not_finished", "the conversation has no finished turn to fork from");
  return finished;
}

/**
 * What a rollback's preview counted, as its confirmation is checked against (`thread.rollBack.scope`): the turns that
 * go, the last of them, and the next position (positions are never used twice, so any record added since moves it).
 */
export function rollbackScopeKey(read: ReadModel, threadId: string, turns: readonly { id: string }[]): string {
  return `${turns.length}:${turns.at(-1)!.id}:${read.nextItemOrdinal(threadId)}`;
}

export function rollBack(command: Of<"thread.rollBack">, ctx: DecideContext): EventDraft[] {
  const { readModel: read, now } = ctx;
  const { thread, turns, fromOrdinal, tasks } = rollbackScope(read, command.threadId, command.fromTurnId);
  if (command.scope !== null && rollbackScopeKey(read, thread.id, turns) !== command.scope) {
    throw new CommandRejected(
      "rollback_scope_changed",
      "the conversation recorded more since the rollback was previewed; preview it again",
    );
  }
  const first = turns[0]!;
  // The delegations that go keep their children, brought into the sidebar so they stay at hand.
  const promoted = tasks
    .map((t) => read.thread(t.childThreadId))
    .filter((c): c is Thread => c !== undefined && c.archivedAt === null && c.promotedAt === null)
    .map((c) => c.id);
  // Paused queued messages whose UI card source item is removed by this rollback must drop their stale `uiAction`.
  const clearedQueueUiActionIds = read
    .queue(thread.id)
    .filter((entry) => {
      if (entry.uiAction === undefined) return false;
      const sourceItem = read.item(entry.uiAction.sourceItemId);
      return !sourceItem || sourceItem.threadId !== thread.id || sourceItem.ordinal >= fromOrdinal;
    })
    .map((entry) => entry.id);
  // Paused uncertain question replies whose source question item is removed by this rollback are discarded.
  const removedQuestionReplyEvents: EventDraft[] = read
    .queue(thread.id)
    .filter((entry) => {
      if (!isQuestionReplyEntry(entry)) return false;
      const sourceItem = read.item(entry.questionReply!.sourceItemId);
      return !sourceItem || sourceItem.threadId !== thread.id || sourceItem.ordinal >= fromOrdinal;
    })
    .map((entry) => ({
      type: "queue.removed",
      payload: { threadId: thread.id, entryId: entry.id },
    }));
  return [
    ...removedQuestionReplyEvents,
    {
      type: "thread.rolledBack",
      payload: {
        threadId: thread.id,
        fromTurnOrdinal: first.ordinal,
        fromOrdinal,
        conversations: command.conversations,
        // A `/clear` made right before the first turn that goes is pending again: it came after what stays.
        contextClearPending: first.freshContext,
        promoted: [...new Set(promoted)],
        lastTaskNumber: tasks.length > 0 ? read.lastTaskNumber(thread.rootThreadId) : null,
        ...(clearedQueueUiActionIds.length > 0 ? { clearedQueueUiActionIds } : {}),
        rolledBackAt: now,
      },
    },
  ];
}

export function fork(command: Of<"thread.fork">, ctx: DecideContext): EventDraft[] {
  const { readModel: read, now } = ctx;
  if (read.thread(command.threadId)) {
    throw new CommandRejected("thread_exists", `thread ${command.threadId} already exists`);
  }
  const source = read.thread(command.sourceThreadId);
  if (!source) throw new CommandRejected("thread_not_found", `thread ${command.sourceThreadId} not found`);
  if (source.origin === "side") throw new CommandRejected("side_invalid", "turn the side chat into a child instead");
  const through = forkThrough(read, source.id, command.throughTurnId);
  if (read.hasPendingDeliveryThrough(source.id, through.ordinal)) {
    throw new CommandRejected(
      "thread_busy",
      "cannot fork while an answered request in the fork range is still being delivered",
    );
  }
  // Under the source, as a child conversation of the user's own: there and not archived.
  if (command.asChild && source.archivedAt !== null) {
    throw new CommandRejected("parent_archived", `parent conversation ${source.id} is archived`);
  }
  const parent = command.asChild ? source : null;
  const binding = bindWorkspace(ctx, source.projectId, command.threadId, source.projectId === null ? parent : source);
  const thread: Thread = {
    workspaceId: binding.workspace.id,
    id: command.threadId,
    projectId: source.projectId,
    title: command.title === "" ? forkTitle(source.title, undefined, command.locale) : command.title,
    parentThreadId: parent?.id ?? null,
    rootThreadId: parent?.rootThreadId ?? command.threadId,
    // Depth counts delegations only: under its source, it may delegate as far as the source may.
    depth: parent?.depth ?? 0,
    origin: "user",
    model: source.model,
    permissionMode: source.permissionMode,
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
  const conversations: NativeCut[] = command.conversations.filter((c) => c.to !== null);
  return [
    ...binding.events,
    {
      type: "thread.forked",
      payload: { thread, sourceThreadId: source.id, throughTurnOrdinal: through.ordinal, conversations },
    },
  ];
}
