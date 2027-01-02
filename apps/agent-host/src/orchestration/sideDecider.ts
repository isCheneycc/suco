import type { Command, NativeCut, SideAnchor, Thread } from "@suco/protocol";
import { createHash } from "node:crypto";
import {
  ACTIVE_TASK_STATUSES,
  ACTIVE_TURN_STATUSES,
  cutTextTail,
  isQuestionReplyEntry,
  toWellFormedText,
} from "@suco/protocol";
import type { DecideContext } from "./decider.ts";
import type { ReadModel } from "./readModel.ts";
import { CommandRejected, type EventDraft } from "./types.ts";

// Side chats ("旁聊", `/side`): a thread of `origin: "side"` under the conversation it was opened
// from, read-only by default, shown only in that conversation's side panel. Its provider sessions are temporary forks
// the Session Manager keeps in memory (never bound); only its records live here. Pure apart from reading projections.

type Of<T extends Command["type"]> = Extract<Command, { type: T }>;

/** The side chat `id`: there, and one. */
export function requireSide(read: ReadModel, id: string): Thread {
  const thread = read.thread(id);
  if (!thread) throw new CommandRejected("thread_not_found", `thread ${id} not found`);
  if (thread.origin !== "side") throw new CommandRejected("side_invalid", `thread ${id} is not a side chat`);
  return thread;
}

/** The conversation a side chat is opened from: there, not archived, not a side chat itself. */
export function requireSideOwner(read: ReadModel, id: string): Thread {
  const owner = read.thread(id);
  if (!owner) throw new CommandRejected("thread_not_found", `thread ${id} not found`);
  if (owner.origin === "side") throw new CommandRejected("side_invalid", "a side chat cannot open a side chat");
  if (owner.archivedAt !== null) throw new CommandRejected("thread_archived", `thread ${id} is archived`);
  return owner;
}

export function openSide(command: Of<"side.open">, ctx: DecideContext): EventDraft[] {
  const { readModel: read, now } = ctx;
  const owner = requireSideOwner(read, command.ownerThreadId);
  if (read.thread(command.threadId)) {
    throw new CommandRejected("thread_exists", `thread ${command.threadId} already exists`);
  }
  if (read.sideChatOf(owner.id)) throw new CommandRejected("side_invalid", "the conversation already has a side chat");
  const thread: Thread = {
    id: command.threadId,
    projectId: owner.projectId,
    workspaceId: owner.workspaceId,
    title: "",
    parentThreadId: owner.id,
    // In the owner's task tree: a conversation without a project shares its scratch folder, where the provider
    // keeps the conversation it forks.
    rootThreadId: owner.rootThreadId,
    depth: owner.depth,
    origin: "side",
    model: owner.model,
    // Read-only by default: it must not get in the way of the main conversation's changes.
    permissionMode: "plan",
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
  return [{ type: "thread.sideOpened", payload: { thread, anchor: command.anchor } }];
}

/** Maximum length stored in `SideAnchor.mainRunningPrompt` / `mainRunningPartial`. */
export const SIDE_ANCHOR_TEXT_CHARS = 4000;

/** Clips a running turn's combined reply text to the tail stored in `SideAnchor.mainRunningPartial`. */
export const clipSidePartial = (reply: string): string | null => cutTextTail(reply, SIDE_ANCHOR_TEXT_CHARS) || null;

/**
 * Whether the main conversation `ownerId` moved on since `anchor`: another turn finished, another one runs, new
 * items were recorded, or the same running turn produced more reply text. A side chat then no longer forks it as it
 * is now (it would see more than its anchor), and one nothing was asked in yet branches off again.
 */
export function sideAnchorMoved(read: ReadModel, ownerId: string, anchor: SideAnchor, runningReply?: string): boolean {
  const finished = read.turnsFrom(ownerId).findLast((t) => !ACTIVE_TURN_STATUSES.includes(t.status));
  const active = read.activeTurn(ownerId);
  if ((finished?.id ?? null) !== anchor.throughTurnId || (active?.id ?? null) !== anchor.runningTurnId) {
    return true;
  }
  if (read.nextItemOrdinal(ownerId) - 1 !== anchor.throughOrdinal) return true;
  if (active && runningReply !== undefined && clipSidePartial(runningReply) !== anchor.mainRunningPartial) {
    return true;
  }
  return false;
}

/** The owner's turn a promoted side chat copies through: its anchor's, while it is still there and finished. */
export function promoteThrough(read: ReadModel, side: Thread): { ordinal: number; id: string } | null {
  const anchor = read.sideAnchor(side.id);
  if (!anchor?.throughTurnId || side.parentThreadId === null) return null;
  const turn = read.turn(anchor.throughTurnId);
  if (!turn || turn.threadId !== side.parentThreadId || ACTIVE_TURN_STATUSES.includes(turn.status)) return null;
  return { ordinal: turn.ordinal, id: turn.id };
}

export function promotionRunning(read: ReadModel, side: Thread, through: ReturnType<typeof promoteThrough>) {
  // The owner's turn that ran when the side chat opened: the side chat saw what it held then.
  const anchor = read.sideAnchor(side.id);
  const runningTurn = anchor?.runningTurnId ? read.turn(anchor.runningTurnId) : undefined;
  return anchor &&
    runningTurn &&
    runningTurn.threadId === side.parentThreadId &&
    (!through || runningTurn.ordinal > through.ordinal)
    ? {
        turnId: runningTurn.id,
        throughOrdinal: anchor.throughOrdinal,
        openedAt: side.createdAt,
        partial: anchor.mainRunningPartial === null ? null : toWellFormedText(anchor.mainRunningPartial),
      }
    : null;
}

export function sideVersion(read: ReadModel, side: Thread): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        side,
        read.latestTurn(side.id),
        read.nextItemOrdinal(side.id),
        read.queue(side.id),
        read.pendingRequests(side.id),
        read.artifactHeads(side.id),
      ]),
    )
    .digest("hex");
}

function checkVersion(read: ReadModel, side: Thread, expected: string) {
  if (
    read.activeTurn(side.id) ||
    read.pendingRequests(side.id).length ||
    read.hasPendingDeliveryForThread(side.id) ||
    read.queue(side.id).some((entry) => entry.steering || entry.pausedAt === null) ||
    read.tasksRequestedBy(side.id).some((task) => ACTIVE_TASK_STATUSES.includes(task.status))
  ) {
    throw new CommandRejected("thread_busy", "the side chat is still running");
  }
  if (sideVersion(read, side) !== expected)
    throw new CommandRejected("deletion_scope_changed", "the shared side chat changed");
}

export function destroySide(command: Of<"side.destroy">, { readModel: read }: DecideContext): EventDraft[] {
  const side = requireSide(read, command.threadId);
  checkVersion(read, side, command.expectedVersion);
  return [{ type: "thread.deleted", payload: { threadId: side.id } }];
}

export function promoteSide(command: Of<"side.promote">, ctx: DecideContext): EventDraft[] {
  const { readModel: read, now } = ctx;
  const side = requireSide(read, command.sideThreadId);
  checkVersion(read, side, command.expectedVersion);
  if (read.thread(command.threadId)) {
    throw new CommandRejected("thread_exists", `thread ${command.threadId} already exists`);
  }
  const owner = side.parentThreadId === null ? undefined : read.thread(side.parentThreadId);
  if (!owner) throw new CommandRejected("parent_not_found", `the side chat ${side.id} has no conversation`);
  if (owner.archivedAt !== null) throw new CommandRejected("parent_archived", `conversation ${owner.id} is archived`);
  if (read.activeTurn(side.id)) {
    throw new CommandRejected("thread_busy", "the side chat is still running; turn it into a child once it is done");
  }
  if (read.queue(side.id).some((e) => e.steering)) {
    throw new CommandRejected("thread_busy", "a message is being sent into the side chat");
  }
  const through = promoteThrough(read, side);
  // A child conversation of the user's own under the owner, at its delegation depth, as a fork is.
  const thread: Thread = {
    id: command.threadId,
    projectId: owner.projectId,
    workspaceId: owner.workspaceId,
    title: command.title,
    parentThreadId: owner.id,
    rootThreadId: owner.rootThreadId,
    depth: owner.depth,
    origin: "user",
    model: side.model,
    permissionMode: owner.permissionMode,
    pinnedAt: null,
    archivedAt: null,
    archivedWith: null,
    contextClearPending: false,
    userMessagedAt: side.userMessagedAt,
    promotedAt: null,
    parentSummaryThrough: null,
    parentSummaryAfter: null,
    groupId: null,
    promotedFromSideId: side.id,
    createdAt: now,
    updatedAt: now,
  };
  const conversations: NativeCut[] = through ? command.conversations.filter((c) => c.to !== null) : [];
  if (through && read.hasPendingDeliveryThrough(owner.id, through.ordinal)) {
    throw new CommandRejected(
      "thread_busy",
      "cannot promote side chat while an answered request in the copied range is still being delivered",
    );
  }
  if (read.hasPendingDeliveryForThread(side.id)) {
    throw new CommandRejected(
      "thread_busy",
      "cannot promote side chat while an answered request in the side chat is still being delivered",
    );
  }
  const running = promotionRunning(read, side, through);
  // Uncertain message-question replies belong strictly to the temporary side session and must not transfer.
  const removedQuestionReplyEvents: EventDraft[] = read
    .queue(side.id)
    .filter(isQuestionReplyEntry)
    .map((entry) => ({
      type: "queue.removed",
      payload: { threadId: side.id, entryId: entry.id },
    }));
  return [
    ...removedQuestionReplyEvents,
    through
      ? {
          type: "thread.forked",
          payload: { thread, sourceThreadId: owner.id, throughTurnOrdinal: through.ordinal, conversations },
        }
      : { type: "thread.created", payload: { thread } },
    { type: "thread.sidePromoted", payload: { sideThreadId: side.id, threadId: thread.id, running } },
    { type: "thread.deleted", payload: { threadId: side.id } },
  ];
}
