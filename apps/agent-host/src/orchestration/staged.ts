import type { QueueEntry, Task } from "@suco/protocol";
import type { DecideContext } from "./decider.ts";
import type { EventDraft } from "./types.ts";

// What the command being decided has done so far. Its events are projected only once the whole command is decided,
// so a decision that builds on an earlier one of the same command (two tasks finishing in one recovery, a wake-up
// after a cancel) reads it from here instead of the projection.

interface Staged {
  itemOrdinals: Map<string, number>;
  turnOrdinals: Map<string, number>;
  /** Threads given a turn. */
  started: Set<string>;
  /** Queue entries added, by thread. */
  queued: Map<string, QueueEntry[]>;
  /** Queue entries removed or turned into a turn. */
  removed: Set<string>;
  tasks: Map<string, Task>;
  /** The last task number given, by task tree. */
  taskNumbers: Map<string, number>;
}

const all = new WeakMap<DecideContext, Staged>();

function staged(ctx: DecideContext): Staged {
  let s = all.get(ctx);
  if (!s) {
    s = {
      itemOrdinals: new Map(),
      turnOrdinals: new Map(),
      started: new Set(),
      queued: new Map(),
      removed: new Set(),
      tasks: new Map(),
      taskNumbers: new Map(),
    };
    all.set(ctx, s);
  }
  return s;
}

/** The next position in the thread for an item, request or delegation block, unique across this command. */
export function takeOrdinal(ctx: DecideContext, threadId: string): number {
  const taken = staged(ctx).itemOrdinals;
  const ordinal = Math.max(ctx.readModel.nextItemOrdinal(threadId), (taken.get(threadId) ?? 0) + 1);
  taken.set(threadId, ordinal);
  return ordinal;
}

/** The next turn number in the thread, unique across this command; the thread now counts as busy. */
export function takeTurnOrdinal(ctx: DecideContext, threadId: string): number {
  const s = staged(ctx);
  const ordinal = Math.max(ctx.readModel.nextTurnOrdinal(threadId), (s.turnOrdinals.get(threadId) ?? 0) + 1);
  s.turnOrdinals.set(threadId, ordinal);
  s.started.add(threadId);
  return ordinal;
}

/** The next `#N` in the task tree under `rootThreadId`, unique across this command. */
export function takeTaskNumber(ctx: DecideContext, rootThreadId: string): number {
  const taken = staged(ctx).taskNumbers;
  const number = Math.max(ctx.readModel.lastTaskNumber(rootThreadId), taken.get(rootThreadId) ?? 0) + 1;
  taken.set(rootThreadId, number);
  return number;
}

/** Whether this command already gave the thread a turn. */
export function turnStaged(ctx: DecideContext, threadId: string): boolean {
  return staged(ctx).started.has(threadId);
}

/** The task as this command left it. */
export function taskNow(ctx: DecideContext, id: string): Task | undefined {
  return staged(ctx).tasks.get(id) ?? ctx.readModel.task(id);
}

/** Tasks the thread delegated, as this command left them. */
export function tasksRequestedNow(ctx: DecideContext, threadId: string): Task[] {
  return ctx.readModel.tasksRequestedBy(threadId).map((t) => taskNow(ctx, t.id) ?? t);
}

/** Records a task change and returns its event. */
export function taskEvent(ctx: DecideContext, task: Task, created = false): EventDraft {
  staged(ctx).tasks.set(task.id, task);
  return created ? { type: "task.created", payload: { task } } : { type: "task.changed", payload: { task } };
}

/** The thread's queue as this command left it, in run order. */
export function queueNow(ctx: DecideContext, threadId: string): QueueEntry[] {
  const s = staged(ctx);
  return [...ctx.readModel.queue(threadId), ...(s.queued.get(threadId) ?? [])]
    .filter((e) => !s.removed.has(e.id))
    .toSorted((a, b) => a.position - b.position);
}

export function queueAdded(ctx: DecideContext, entry: QueueEntry): EventDraft {
  const s = staged(ctx);
  s.queued.set(entry.threadId, [...(s.queued.get(entry.threadId) ?? []), entry]);
  return { type: "queue.added", payload: { entry } };
}

export function queueRemoved(ctx: DecideContext, entry: Pick<QueueEntry, "id" | "threadId">): EventDraft {
  staged(ctx).removed.add(entry.id);
  return { type: "queue.removed", payload: { threadId: entry.threadId, entryId: entry.id } };
}

/** A queued entry this command turned into a turn (`turn.requested` takes it off the queue). */
export function queueTaken(ctx: DecideContext, entryId: string): void {
  staged(ctx).removed.add(entryId);
}
