// Sidebar unread activity tracking (completed & self-turn failed): pure reducer over orchestration events so node:test
// covers every transition.
//
// Why `seenTurns` is needed: `stores/host.ts` invokes `onOrchestrationEvent` AFTER `applyEvent` has already removed the
// completed turn from `state.activeTurns`, so we cache active turn metadata (`threadId`, `taskId`, `stopped`) on
// `turn.requested`, `turn.interruptRequested`, and snapshot baselines.
//
// Cold-start vs incremental reconnect replay (`apps/agent-host/src/api/ws.ts`): when a client starts cold with <= 5000
// events in SQLite, Host replays every historical event one by one rather than sending a snapshot. We keep
// `bootstrapped = false` until initial `orchestrationSync().loaded` catch-up finishes (including the final replayed
// event at `sequence === head`), silencing historical completions; once bootstrapped, brief-disconnect incremental
// replays consume events past `readSeq` normally.
import type { OrchestrationEvent, Thread, UnknownEvent } from "@suco/protocol";
import type { OrchestrationState } from "./orchestrationState.ts";
import { isSide, isThreadWaiting, listed } from "./sidebarModel.ts";

export interface SeenTurn {
  readonly threadId: string;
  readonly taskId: string | null;
  readonly stopped: boolean;
}

export interface UnreadTurnFailure {
  readonly turnId: string;
  readonly error: string | null;
  readonly sequence: number;
}

export interface SidebarActivityState {
  /** True once the client has caught up with the Host at least once in this process. */
  readonly bootstrapped: boolean;
  /** Turns observed while active, keyed by turn id. */
  readonly seenTurns: ReadonlyMap<string, SeenTurn>;
  /** Threads whose own background turn finished unread. */
  readonly unreadCompleted: ReadonlySet<string>;
  /** Threads whose own non-task background turn failed unread. */
  readonly unreadFailed: ReadonlyMap<string, UnreadTurnFailure>;
  /** Highest orchestration sequence viewed per thread (prevents duplicate unread marks on incremental replay). */
  readonly readSeq: ReadonlyMap<string, number>;
}

export const EMPTY_SIDEBAR_ACTIVITY: SidebarActivityState = {
  bootstrapped: false,
  seenTurns: new Map(),
  unreadCompleted: new Set(),
  unreadFailed: new Map(),
  readSeq: new Map(),
};

export interface ActivityEventContext {
  /** Current `orchestrationSync().loaded` flag (may flip to `true` on the final cold-start replayed event). */
  loaded: boolean;
  /** Thread ids currently visible to the user (see `visibleThreadIds`). */
  viewedThreads: ReadonlySet<string>;
}

export interface VisibilityInput {
  /** False when the main window is closed while `stayInMenuBar` is enabled. */
  windowOpen: boolean;
  mainView: { kind: "home" } | { kind: "archived" } | { kind: "thread"; threadId: string };
  sideView: { threadId: string } | null;
  /** True when the side panel fills the main view, hiding `mainView`. */
  sideMaximized: boolean;
}

/**
 * Threads actually visible to the user right now: empty while the window is closed, and excluding the main view's
 * thread while a maximized side panel covers it.
 */
export function visibleThreadIds(input: VisibilityInput): ReadonlySet<string> {
  const out = new Set<string>();
  if (!input.windowOpen) return out;
  const sideHidesMain = input.sideView !== null && input.sideMaximized;
  if (input.mainView.kind === "thread" && !sideHidesMain) out.add(input.mainView.threadId);
  if (input.sideView !== null) out.add(input.sideView.threadId);
  return out;
}

function withoutThread(activity: SidebarActivityState, threadId: string, dropReadSeq = false): SidebarActivityState {
  const hasCompleted = activity.unreadCompleted.has(threadId);
  const hasFailed = activity.unreadFailed.has(threadId);
  const hasReadSeq = dropReadSeq && activity.readSeq.has(threadId);
  let hasTurn = false;
  for (const seen of activity.seenTurns.values()) {
    if (seen.threadId === threadId) {
      hasTurn = true;
      break;
    }
  }
  if (!hasCompleted && !hasFailed && !hasReadSeq && !hasTurn) return activity;
  const unreadCompleted = hasCompleted ? new Set(activity.unreadCompleted) : activity.unreadCompleted;
  if (hasCompleted) (unreadCompleted as Set<string>).delete(threadId);
  const unreadFailed = hasFailed ? new Map(activity.unreadFailed) : activity.unreadFailed;
  if (hasFailed) (unreadFailed as Map<string, UnreadTurnFailure>).delete(threadId);
  const readSeq = hasReadSeq ? new Map(activity.readSeq) : activity.readSeq;
  if (hasReadSeq) (readSeq as Map<string, number>).delete(threadId);
  const seenTurns = hasTurn
    ? new Map([...activity.seenTurns].filter(([, t]) => t.threadId !== threadId))
    : activity.seenTurns;
  return { ...activity, seenTurns, unreadCompleted, unreadFailed, readSeq };
}

function clearThreadUnread(activity: SidebarActivityState, threadId: string): SidebarActivityState {
  const hasCompleted = activity.unreadCompleted.has(threadId);
  const hasFailed = activity.unreadFailed.has(threadId);
  if (!hasCompleted && !hasFailed) return activity;
  const unreadCompleted = hasCompleted ? new Set(activity.unreadCompleted) : activity.unreadCompleted;
  if (hasCompleted) (unreadCompleted as Set<string>).delete(threadId);
  const unreadFailed = hasFailed ? new Map(activity.unreadFailed) : activity.unreadFailed;
  if (hasFailed) (unreadFailed as Map<string, UnreadTurnFailure>).delete(threadId);
  return { ...activity, unreadCompleted, unreadFailed };
}

/**
 * Rebuilds `seenTurns` from a snapshot or initial empty subscription and prunes unread entries for threads that are
 * gone or archived. Sets `bootstrapped` once `loaded` is true.
 */
export function syncSidebarActivityBaseline(
  activity: SidebarActivityState,
  state: OrchestrationState,
  loaded: boolean,
): SidebarActivityState {
  const seenTurns = new Map<string, SeenTurn>();
  for (const turn of state.activeTurns.values()) {
    const prev = activity.seenTurns.get(turn.id);
    seenTurns.set(turn.id, {
      threadId: turn.threadId,
      taskId: turn.taskId,
      stopped: (prev?.stopped ?? false) || turn.interruptRequestedAt !== null,
    });
  }
  const keep = (id: string) => {
    const t = state.threads.get(id);
    return t !== undefined && t.archivedAt === null && !isSide(t);
  };
  const unreadCompleted = new Set([...activity.unreadCompleted].filter(keep));
  const unreadFailed = new Map([...activity.unreadFailed].filter(([id]) => keep(id)));
  const readSeq = new Map([...activity.readSeq].filter(([id]) => state.threads.has(id)));
  return {
    bootstrapped: activity.bootstrapped || loaded,
    seenTurns,
    unreadCompleted,
    unreadFailed,
    readSeq,
  };
}

/** Marks threads currently displayed in `mainView` or `sideView` as read, clearing unread completed and failed flags. */
export function markThreadsViewed(
  activity: SidebarActivityState,
  threadIds: Iterable<string>,
  sequence: number,
): SidebarActivityState {
  let next = activity;
  let readSeq: Map<string, number> | null = null;
  for (const id of threadIds) {
    next = clearThreadUnread(next, id);
    const prev = (readSeq ?? next.readSeq).get(id) ?? 0;
    if (sequence > prev) {
      readSeq ??= new Map(next.readSeq);
      readSeq.set(id, sequence);
    }
  }
  return readSeq ? { ...next, readSeq } : next;
}

const isListedThread = (state: OrchestrationState, thread: Thread) => listed(state, thread);

/**
 * Applies one orchestration event (already reduced into `postState`) to the sidebar activity state.
 */
export function applySidebarActivityEvent(
  activity: SidebarActivityState,
  event: OrchestrationEvent | UnknownEvent,
  postState: OrchestrationState,
  context: ActivityEventContext,
): SidebarActivityState {
  const wasBootstrapped = activity.bootstrapped;
  let next = activity;

  switch (event.type) {
    case "turn.requested": {
      const { turn } = event.payload;
      const seenTurns = new Map(next.seenTurns);
      seenTurns.set(turn.id, {
        threadId: turn.threadId,
        taskId: turn.taskId,
        stopped: turn.interruptRequestedAt !== null,
      });
      next = clearThreadUnread({ ...next, seenTurns }, turn.threadId);
      break;
    }
    case "turn.interruptRequested": {
      const seen = next.seenTurns.get(event.payload.turnId);
      if (seen && !seen.stopped) {
        const seenTurns = new Map(next.seenTurns);
        seenTurns.set(event.payload.turnId, { ...seen, stopped: true });
        next = { ...next, seenTurns };
      }
      break;
    }
    case "thread.archived":
    case "thread.deleted": {
      next = withoutThread(next, event.payload.threadId, event.type === "thread.deleted");
      break;
    }
    case "turn.completed": {
      const { threadId, turnId, status, error } = event.payload;
      const seen = next.seenTurns.get(turnId);
      if (seen) {
        const seenTurns = new Map(next.seenTurns);
        seenTurns.delete(turnId);
        next = { ...next, seenTurns };
      }
      // During cold-start replay (including the final event at `sequence === head` that flips `loaded` to true),
      // stay completely silent so historical turns never light up the sidebar.
      if (!wasBootstrapped) break;

      const thread = postState.threads.get(threadId);
      if (!thread || thread.archivedAt !== null || isSide(thread)) break;

      if (context.viewedThreads.has(threadId)) {
        const prev = next.readSeq.get(threadId) ?? 0;
        if (event.sequence > prev) {
          const readSeq = new Map(next.readSeq);
          readSeq.set(threadId, event.sequence);
          next = { ...next, readSeq };
        }
        break;
      }

      const lastRead = next.readSeq.get(threadId) ?? 0;
      if (event.sequence <= lastRead) break;
      if (status === "interrupted" || seen?.stopped) break;

      const isTaskTurn = seen ? seen.taskId !== null : false;

      if (status === "failed") {
        // Task turn failures are tracked authoritatively via `state.tasks` + shared `seenFailures`/`SEEN_SINCE`.
        if (isTaskTurn) break;
        const unreadFailed = new Map(next.unreadFailed);
        unreadFailed.set(threadId, { turnId, error, sequence: event.sequence });
        const unreadCompleted = next.unreadCompleted.has(threadId)
          ? new Set(next.unreadCompleted)
          : next.unreadCompleted;
        if (unreadCompleted !== next.unreadCompleted) (unreadCompleted as Set<string>).delete(threadId);
        next = { ...next, unreadFailed, unreadCompleted };
        break;
      }

      if (status === "completed") {
        // Exclude hidden delegation task turns (not listed in the sidebar).
        if (isTaskTurn && !isListedThread(postState, thread)) break;
        // Exclude intermediate turns that yield to wait for delegated work or queued agent/system follow-up.
        if (postState.activeTurns.has(threadId) || isThreadWaiting(postState, threadId)) break;
        if (!next.unreadCompleted.has(threadId)) {
          const unreadCompleted = new Set(next.unreadCompleted);
          unreadCompleted.add(threadId);
          next = { ...next, unreadCompleted };
        }
      }
      break;
    }
    default:
      break;
  }

  if (!wasBootstrapped && context.loaded) {
    return { ...next, bootstrapped: true };
  }
  return next;
}
