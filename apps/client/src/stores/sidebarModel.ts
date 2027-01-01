// The session list as rows: pinned threads first, then the user's own groups,
// then one group per project, then "no project". A top row the user put in a group is listed there and not again
// under its project, with its project's name before its title; "by project" lists every row under its project as
// before. Since v0.2 delegations stay out of it (the delegations Tab lists them): the conversations the user started,
// their own child conversations indented under them (one level at most), and on each row a 7-state status machine
// (approval > input > running > failed > waiting > completed > idle) with informational labels for blocking states.
// Pure, for node:test.
import type {
  ModelSelection,
  OrchestrationEvent,
  Project,
  RuntimeRequestRecord,
  Task,
  Thread,
  ThreadGroup,
  UnknownEvent,
} from "@suco/protocol/client";
import { childWasMade } from "./delegations.ts";
import { tr } from "./i18n.ts";
import { failureKey } from "./liveStrip.ts";
import type { OrchestrationState } from "./orchestrationState.ts";
import { isApprovalRequest, isInputRequest, isPendingBlockingRequest, requestLinkedTaskId } from "./requestSpecs.ts";
import {
  EMPTY_SIDEBAR_ORDER,
  forgetThreadOrder,
  isSidebarOrderEmpty,
  promoteThreadInOrderedContainer,
  removeGroupFromOrder,
  removeProjectFromOrder,
  type SidebarOrder,
  sortByManualOrder,
} from "./sidebarOrder.ts";

/** Shown for a thread without a title yet (the first message names it). */
export const UNTITLED = "新对话";
export const untitledSession = () => tr("session.untitled");

export const SIDEBAR_PAGE_SIZE = 10;

/** Group keys: a project id, a user group's `groupKey`, or these two. */
export const PINNED_GROUP = "pinned";
export const NO_PROJECT_GROUP = "no-project";
/** A user group's fold key, apart from project ids and the two above. */
export const groupKey = (groupId: string) => `group:${groupId}`;

/** How the sidebar lists conversations: in the user's groups first (the default), or each under its project alone. */
export type SidebarMode = "grouped" | "byProject";

/** The 7-state sidebar status machine in priority order (approval > input > running > failed > waiting > completed > idle). */
export type SidebarStatusKind = "approval" | "input" | "running" | "failed" | "waiting" | "completed" | "idle";

export type FailedSource =
  | { kind: "own" }
  | { kind: "delegation"; taskNumber: number; count: number }
  | { kind: "child"; count: number };

export interface SidebarThreadStatus {
  kind: SidebarStatusKind;
  /** Short badge text for blocking states (`待授权` / `委派待授权` / `子会话待授权` / `待输入` / `委派待输入` / `子会话待输入`). */
  badge: string | null;
  /** For `waiting`: active delegation return-chain count (>= 2 displays the count beside the clock). */
  waitingCount: number;
  /** For `running`: unread delegation failure count in bubble scope (> 0 overlays a 5pt red dot on DotMatrix). */
  runningFailedCount: number;
  /** For `running`: whether interrupt was requested on own active turn. */
  stopping: boolean;
  /** For `running`: guest model speaking in `invite_reply` turns, else `null`. */
  guestModel: ModelSelection | null;
  /** For `failed`: where the failure came from, for tooltip copy. */
  failedSource: FailedSource | null;
}

/** Secondary activity summary of visible children under a parent row (shown on collapsed line 2 without repeating alerts). */
export interface CollapsedChildSummary {
  running: number;
  failed: number;
  unread: number;
}

export type SidebarRow =
  | { kind: "more"; key: string; groupKey: string; limit: number }
  | { kind: "pinnedHeader"; key: string }
  | { kind: "groupHeader"; key: string; group: ThreadGroup; collapsed: boolean; threadCount: number }
  | { kind: "projectHeader"; key: string; project: Project; collapsed: boolean; threadCount: number }
  | { kind: "noProjectHeader"; key: string; collapsed: boolean }
  /** A project group with no visible thread. */
  | { kind: "empty"; key: string; groupKey: string }
  /** A user group with no visible thread: still listed, to rename, delete or move conversations into. */
  | { kind: "groupEmpty"; key: string; groupKey: string }
  | {
      kind: "thread";
      key: string;
      thread: Thread;
      /** Indent level in the list (0 for a group's top-level rows, 1 for expanded children). */
      level: number;
      /** Number of visible child rows hanging under this top-level row (0 for leaf rows and children). */
      childCount: number;
      hasChildren: boolean;
      expanded: boolean;
      /** For child rows (`level > 0`): true on the last child of a cluster (draws 5pt rounded `└` + 6pt tail space). */
      isLastChild: boolean;
      /** True for any child/delegated thread (`parentThreadId !== null || isDelegated(thread)`), keeping 2-line model display even when pinned or orphaned. */
      showModelLine: boolean;
      /** A pending or running own turn. */
      running: boolean;
      /** Computed 7-state status shown on the right of line 1. */
      status: SidebarThreadStatus;
      /** Summary of visible children under a parent row (`childCount > 0`). */
      childSummary: CollapsedChildSummary;
      /**
       * Before the title: for a top row in a user group, its project (when it has one); for a child, when it runs in
       * another project than the row it hangs under.
       */
      projectName: string | null;
      /** Kept when its parent was archived: shown top-level with a note. */
      parentArchived: boolean;
      /** What the delegations under it (not listed themselves, or actively chaining back via `outerTaskId`) are doing. */
      delegations: DelegationActivity;
    };

/** The delegations below a row: running, waiting on the user (approval or a request), failed and kept. */
export interface DelegationActivity {
  running: number;
  pending: number;
  failed: number;
}

/** Delegated conversations: listed in the delegations Tab, not in the sidebar, unless brought in. */
export const isDelegated = (thread: Thread) => thread.origin === "delegation" || thread.origin === "discussion";

/**
 * A side chat ("旁聊"): shown only in its conversation's side panel. Never a row, never in search, the
 * archive or anything else that lists conversations, pinned or orphaned alike.
 */
export const isSide = (thread: Pick<Thread, "origin">) => thread.origin === "side";

export interface SidebarOptions {
  /** Group keys (project ids, `groupKey`s, `NO_PROJECT_GROUP`) the user folded. */
  collapsedGroups: ReadonlySet<string>;
  /** Top-level rows requested per unpinned group. */
  limits?: ReadonlyMap<string, number>;
  selectedId?: string | null;
  /** Threads whose children are shown. */
  expandedThreads: ReadonlySet<string>;
  /** `grouped` when not given. */
  mode?: SidebarMode;
  /** Threads whose own background turn completed unread (`sidebarActivity`). */
  unreadCompleted?: ReadonlySet<string>;
  /** Threads whose own non-task background turn failed unread (`sidebarActivity`). */
  unreadFailed?: ReadonlySet<string>;
  /** Delegation failure keys (`failureKey(task)`) already seen by the user (`side.ts`). */
  seenFailures?: ReadonlySet<string>;
  /** Cutoff timestamp before which delegation task failures count as seen (`SEEN_SINCE`). */
  seenSince?: number;
  /** Optional device-local manual order for groups, projects, and per-container top-level threads. */
  order?: SidebarOrder;
  /** Empty projects temporarily hidden from the sidebar (projects with visible threads are never hidden). */
  hiddenProjects?: ReadonlySet<string>;
}

const newestFirst = (a: Thread, b: Thread) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1);
const oldestFirst = (a: Thread, b: Thread) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
const oldestSectionFirst = (a: { id: string; createdAt: number }, b: { id: string; createdAt: number }) =>
  a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);

const EMPTY_SET: ReadonlySet<string> = new Set();
const NO_ACTIVITY: DelegationActivity = { running: 0, pending: 0, failed: 0 };
const NO_CHILD_SUMMARY: CollapsedChildSummary = { running: 0, failed: 0, unread: 0 };

const isLiveThread = (state: OrchestrationState, id: string) => {
  const t = state.threads.get(id);
  return t !== undefined && t.archivedAt === null && !isSide(t);
};

/**
 * Whether a thread has a row of its own. Archived ones never do; a delegation when the user brought it in, or when
 * hiding it would lose it: pinned (under "pinned"), or with no live parent to count it under (archived or gone: kept
 * on its own).
 */
export function listed(state: OrchestrationState, thread: Thread): boolean {
  if (thread.archivedAt !== null || isSide(thread)) return false;
  if (!isDelegated(thread) || thread.pinnedAt !== null || thread.promotedAt !== null) return true;
  const parent = thread.parentThreadId === null ? undefined : state.threads.get(thread.parentThreadId);
  return !parent || parent.archivedAt !== null;
}

/**
 * The row each listed thread hangs under, one level in (one level of indent at most): its nearest ancestor
 * that is a top row itself, past delegations not listed and other child rows alike (a grandchild lines up with its
 * parent). `null`: a top row, with no parent, pinned (listed under "pinned" on its own), or with an archived or missing
 * ancestor before any top row (it then stands alone).
 */
function anchors(state: OrchestrationState): (thread: Thread) => Thread | null {
  const memo = new Map<string, Thread | null>();
  const anchorOf = (thread: Thread): Thread | null => {
    const known = memo.get(thread.id);
    if (known !== undefined) return known;
    memo.set(thread.id, null); // a cycle (never made by the Host) ends here
    let anchor: Thread | null = null;
    if (thread.pinnedAt === null) {
      const seen = new Set([thread.id]);
      for (let id = thread.parentThreadId; id !== null && !seen.has(id);) {
        seen.add(id);
        const ancestor = state.threads.get(id);
        if (!ancestor || ancestor.archivedAt !== null) break;
        if (listed(state, ancestor) && anchorOf(ancestor) === null) {
          anchor = ancestor;
          break;
        }
        id = ancestor.parentThreadId;
      }
    }
    memo.set(thread.id, anchor);
    return anchor;
  };
  return anchorOf;
}

/**
 * The top row that shows `threadId`, itself or the row it is listed under; for a thread not listed (a delegation), the
 * one its nearest listed ancestor shows under. A child listed under that thread shows there: the row to expand.
 * `null` past an archived or missing thread.
 */
export function topRowOf(state: OrchestrationState, threadId: string): string | null {
  const anchorOf = anchors(state);
  const seen = new Set<string>();
  for (let id: string | null = threadId; id !== null && !seen.has(id);) {
    seen.add(id);
    const thread = state.threads.get(id);
    if (!thread || thread.archivedAt !== null) return null;
    if (listed(state, thread)) return anchorOf(thread)?.id ?? thread.id;
    id = thread.parentThreadId;
  }
  return null;
}

const isActiveTask = (state: OrchestrationState, task: Task): boolean =>
  task.status === "pending_approval" || (task.status === "running" && isLiveThread(state, task.childThreadId));

/**
 * Whether a failed task still counts on its requester: live non-side child thread, or a pre-start failure whose child
 * thread was never created (`!childWasMade(task)`). Archived and deleted children stay filtered out.
 */
const isFailureVisible = (state: OrchestrationState, task: Task): boolean => {
  const child = state.threads.get(task.childThreadId);
  if (child !== undefined) return child.archivedAt === null && !isSide(child);
  return !childWasMade(task);
};

/** Follows one active `outerTaskId` link with matching `outerGeneration`, stopping on cycles or broken links. */
function nextActiveOuterTask(state: OrchestrationState, cur: Task, seen: Set<string>): Task | null {
  if (cur.outerTaskId === null || cur.outerTaskId === undefined || seen.has(cur.outerTaskId)) return null;
  seen.add(cur.outerTaskId);
  const outer = state.tasks.get(cur.outerTaskId);
  if (
    !outer ||
    outer.status !== "running" ||
    outer.childThreadId !== cur.requesterThreadId ||
    !isActiveTask(state, outer)
  )
    return null;
  if (cur.outerGeneration != null && outer.generation !== cur.outerGeneration) return null;
  return outer;
}

/**
 * Returns the direct root task (`root.requesterThreadId === threadId`) when `task` is active and belongs to `threadId`'s
 * active return chain via `outerTaskId` with matching `outerGeneration`; `null` otherwise. Independent tasks
 * (`outerTaskId === null`) and generation-mismatched links stop at the boundary.
 */
export function activeReturnRootOf(
  state: OrchestrationState,
  task: Task,
  threadId: string,
  hiddenOnly = false,
): Task | null {
  if (!isActiveTask(state, task)) return null;
  const visible = (t: Task) => {
    const child = state.threads.get(t.childThreadId);
    return child && listed(state, child);
  };
  if (hiddenOnly && visible(task)) return null;
  if (task.requesterThreadId === threadId) return task;
  const seen = new Set<string>([task.id]);
  let cur: Task | null = task;
  while ((cur = nextActiveOuterTask(state, cur, seen))) {
    if (hiddenOnly && visible(cur)) return null;
    if (cur.requesterThreadId === threadId) return cur;
  }
  return null;
}

/** Resolve the incoming task of the request's thread. Task approvals outlive the turn that issued them. */
export function delegatedRequestTask(state: OrchestrationState, record: RuntimeRequestRecord): Task | null {
  const child = state.threads.get(record.threadId);
  if (!child || child.archivedAt !== null || !isDelegated(child)) return null;
  let task: Task | undefined;
  let generation: number | null;
  if (record.request.kind === "delegation_approval") {
    const next = state.tasks.get(record.request.taskId);
    if (!next || next.status !== "pending_approval" || next.requesterThreadId !== child.id || !next.outerTaskId)
      return null;
    task = state.tasks.get(next.outerTaskId);
    generation = next.outerGeneration;
  } else {
    const turn = state.activeTurns.get(child.id);
    if (!turn || turn.id !== record.turnId || turn.requestedBy === "user" || !turn.taskId) return null;
    task = state.tasks.get(turn.taskId);
    generation = turn.generation;
  }
  if (
    !task ||
    task.status !== "running" ||
    task.childThreadId !== child.id ||
    task.requesterThreadId !== child.parentThreadId
  )
    return null;
  return generation != null && generation !== task.generation ? null : task;
}

/**
 * Walks `outerTaskId` links starting from an active `task`, yielding the first active root task seen for each
 * requester thread along the return chain (matching `activeReturnRootOf(..., false)`).
 */
function walkActiveReturnRoots(state: OrchestrationState, task: Task, visit: (root: Task) => void): void {
  if (!isActiveTask(state, task)) return;
  const seenTasks = new Set<string>([task.id]);
  const seenRequesters = new Set<string>([task.requesterThreadId]);
  visit(task);
  let cur: Task | null = task;
  while ((cur = nextActiveOuterTask(state, cur, seenTasks))) {
    if (!seenRequesters.has(cur.requesterThreadId)) {
      seenRequesters.add(cur.requesterThreadId);
      visit(cur);
    }
  }
}

/**
 * Walks `outerTaskId` links to find every root task whose active return chain includes `task`.
 * Independent tasks started inside a promoted/pinned thread have `outerTaskId === null` and never climb to an old parent.
 */
function activeReturnRootTasks(state: OrchestrationState, threadId: string): Set<string> {
  const roots = new Set<string>();
  for (const task of state.tasks.values()) {
    const root = activeReturnRootOf(state, task, threadId);
    if (root) roots.add(root.id);
  }
  return roots;
}

/** True when `threadId` has a non-paused `system` or `agent` queue entry waiting for the Host to start its turn. */
function hasPendingAutoQueue(state: OrchestrationState, threadId: string): boolean {
  const entries = state.queues.get(threadId);
  if (!entries) return false;
  return entries.some((e) => e.pausedAt === null && (e.origin === "system" || e.origin === "agent"));
}

/**
 * True when `threadId` has no active turn of its own and is waiting for delegated work to report back (including
 * nested `outerTaskId` chains) or for a non-paused `system`/`agent` queue entry to start. Manual `origin: "user"`
 * child threads never trigger parent waiting.
 */
export function isThreadWaiting(state: OrchestrationState, threadId: string): boolean {
  if (state.activeTurns.has(threadId)) return false;
  return activeReturnRootTasks(state, threadId).size > 0 || hasPendingAutoQueue(state, threadId);
}

const pendingBlockingRequestsOf = (state: OrchestrationState, threadId: string): readonly RuntimeRequestRecord[] =>
  (state.pendingRequests.get(threadId) ?? []).filter((r) => isPendingBlockingRequest(r));

interface ThreadSelfStatus {
  status: SidebarThreadStatus;
  /** Unread delegation failures belonging to this thread's direct/hidden delegation scope. */
  unreadDelegationFailures: number;
  /** First unread failed delegation task number (for tooltip copy). */
  firstFailedTaskNumber: number;
  /** True when this thread has an unread own-turn failure or unread delegation failure (including own task failure). */
  hasAnyUnreadFailure: boolean;
}

export function buildSidebar(state: OrchestrationState, options: SidebarOptions): SidebarRow[] {
  const visible = [...state.threads.values()].filter((t) => listed(state, t));
  const anchorOf = anchors(state);
  const children = new Map<string, Thread[]>();
  const topLevel: Thread[] = [];
  const listedAnchorById = new Map<string, string | null>();
  for (const thread of visible) {
    const anchor = anchorOf(thread);
    listedAnchorById.set(thread.id, anchor?.id ?? null);
    if (anchor) {
      const list = children.get(anchor.id);
      if (list) list.push(thread);
      else children.set(anchor.id, [thread]);
    } else {
      topLevel.push(thread);
    }
  }
  for (const list of children.values()) list.sort(oldestFirst);

  const unreadCompleted = options.unreadCompleted ?? EMPTY_SET;
  const unreadFailed = options.unreadFailed ?? EMPTY_SET;
  const seenFailures = options.seenFailures ?? EMPTY_SET;
  const seenSince = options.seenSince ?? 0;

  // Build lookup indexes once per buildSidebar pass.
  const liveChildrenByParent = new Map<string, Thread[]>();
  for (const t of state.threads.values()) {
    if (t.archivedAt !== null || isSide(t) || t.parentThreadId === null) continue;
    const list = liveChildrenByParent.get(t.parentThreadId);
    if (list) list.push(t);
    else liveChildrenByParent.set(t.parentThreadId, [t]);
  }
  for (const list of liveChildrenByParent.values()) list.sort(oldestFirst);

  const taskByChild = new Map<string, Task>();
  const tasksByRequester = new Map<string, Task[]>();
  for (const task of state.tasks.values()) {
    const prev = taskByChild.get(task.childThreadId);
    if (!prev || (task.createdAt ?? 0) >= (prev.createdAt ?? 0)) {
      taskByChild.set(task.childThreadId, task);
    }
    const list = tasksByRequester.get(task.requesterThreadId);
    if (list) list.push(task);
    else tasksByRequester.set(task.requesterThreadId, [task]);
  }
  for (const list of tasksByRequester.values()) {
    list.sort((a, b) => (a.number ?? 0) - (b.number ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }

  const isUnreadTaskFailure = (task: Task): boolean =>
    task.status === "failed" &&
    isFailureVisible(state, task) &&
    (task.completedAt ?? task.updatedAt ?? 0) >= seenSince &&
    !seenFailures.has(failureKey(task));

  const nearestListedCache = new Map<string, string | null>();
  const nearestListedId = (threadId: string): string | null => {
    if (nearestListedCache.has(threadId)) return nearestListedCache.get(threadId)!;
    const seen = new Set<string>();
    let result: string | null = null;
    for (let id: string | null = threadId; id !== null && !seen.has(id);) {
      if (nearestListedCache.has(id)) {
        result = nearestListedCache.get(id)!;
        break;
      }
      seen.add(id);
      const t = state.threads.get(id);
      if (!t || t.archivedAt !== null || isSide(t)) {
        result = null;
        break;
      }
      if (listed(state, t)) {
        result = t.id;
        break;
      }
      id = t.parentThreadId;
    }
    for (const id of seen) nearestListedCache.set(id, result);
    return result;
  };

  /** True when `nearestListed` is a visible direct child anchored under top-level `targetThreadId`. */
  const isDirectChildOf = (nearestListed: string | null, targetThreadId: string): boolean =>
    nearestListed !== null &&
    listedAnchorById.get(targetThreadId) === null &&
    listedAnchorById.get(nearestListed) === targetThreadId;

  // Pre-aggregate active return roots and hidden delegated blockers once per buildSidebar pass (O(K + R))
  // instead of scanning all tasks and pending requests per visible thread (O(T * (K + R))).
  const waitingRootsByThread = new Map<string, Set<string>>();
  const hiddenApprovalThreads = new Set<string>();
  const hiddenInputThreads = new Set<string>();

  for (const task of state.tasks.values()) {
    const nearest = task.status === "pending_approval" ? nearestListedId(task.requesterThreadId) : null;
    walkActiveReturnRoots(state, task, (root) => {
      const target = root.requesterThreadId;
      let roots = waitingRootsByThread.get(target);
      if (!roots) {
        roots = new Set();
        waitingRootsByThread.set(target, roots);
      }
      roots.add(root.id);
      // A task may arrive one event before its approval request.
      if (
        task.status === "pending_approval" &&
        target !== task.requesterThreadId &&
        !isDirectChildOf(nearest, target)
      ) {
        hiddenApprovalThreads.add(target);
      }
    });
  }

  for (const [id, requests] of state.pendingRequests) {
    const nearest = nearestListedId(id);
    for (const record of requests) {
      if (!isPendingBlockingRequest(record)) continue;
      const approval = isApprovalRequest(record);
      const input = isInputRequest(record);
      if (!approval && !input) continue;
      const source = delegatedRequestTask(state, record);
      if (!source) continue;
      walkActiveReturnRoots(state, source, (root) => {
        const target = root.requesterThreadId;
        if (target === id || isDirectChildOf(nearest, target)) return;
        if (approval) hiddenApprovalThreads.add(target);
        if (input) hiddenInputThreads.add(target);
      });
    }
  }

  /**
   * Hidden live delegation descendants strictly below `rootId` (stops at any `listed` thread boundary so promoted or
   * pinned child rows own their own independent sub-delegations and never infect their old parent).
   */
  const hiddenDelegationsOf = (rootId: string): Thread[] => {
    const out: Thread[] = [];
    const seen = new Set<string>([rootId]);
    const queue = [rootId];
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      for (const kid of liveChildrenByParent.get(id) ?? []) {
        if (seen.has(kid.id)) continue;
        seen.add(kid.id);
        if (listed(state, kid)) continue;
        out.push(kid);
        queue.push(kid.id);
      }
    }
    return out;
  };

  /** Computes the status of a single listed thread from itself, its hidden delegations, and its active `outerTaskId` return chains. */
  const computeSelfStatus = (thread: Thread): ThreadSelfStatus => {
    const ownReqs = pendingBlockingRequestsOf(state, thread.id);
    const ownTasks = tasksByRequester.get(thread.id) ?? [];
    const hiddenKids = hiddenDelegationsOf(thread.id);

    const ownApproval = ownReqs.some(isApprovalRequest) || ownTasks.some((task) => task.status === "pending_approval");
    const ownInput = ownReqs.some(isInputRequest);
    const hiddenApproval = hiddenApprovalThreads.has(thread.id);
    const hiddenInput = hiddenInputThreads.has(thread.id);
    const failedTasks = new Map<string, Task>();

    // Own requested tasks that failed unread (including pre-start failures whose child thread was never created).
    for (const t of ownTasks) {
      if (isUnreadTaskFailure(t)) failedTasks.set(t.id, t);
    }
    // If this listed thread itself IS a promoted/pinned delegation whose own task failed unread, count it on its own row.
    const ownIncomingTask = taskByChild.get(thread.id);
    const ownTaskFailed = ownIncomingTask !== undefined && isUnreadTaskFailure(ownIncomingTask);

    for (const hid of hiddenKids) {
      for (const subTask of tasksByRequester.get(hid.id) ?? []) {
        if (isUnreadTaskFailure(subTask)) failedTasks.set(subTask.id, subTask);
      }
    }

    const unreadDelegationFailures = failedTasks.size;
    const firstFailedTaskNumber = [...failedTasks.values()][0]?.number ?? 0;
    const hasOwnFailure = unreadFailed.has(thread.id) || ownTaskFailed;
    const hasAnyUnreadFailure = hasOwnFailure || unreadDelegationFailures > 0;

    // 4. Resolve strict 7-state priority: approval > input > running > failed > waiting > completed > idle.
    if (ownApproval || hiddenApproval) {
      return {
        status: {
          kind: "approval",
          badge: ownApproval ? tr("sidebar.badgeApproval") : tr("sidebar.badgeDelegationApproval"),
          waitingCount: 0,
          runningFailedCount: unreadDelegationFailures,
          stopping: false,
          guestModel: null,
          failedSource: null,
        },
        unreadDelegationFailures,
        firstFailedTaskNumber,
        hasAnyUnreadFailure,
      };
    }

    if (ownInput || hiddenInput) {
      return {
        status: {
          kind: "input",
          badge: ownInput ? tr("sidebar.badgeInput") : tr("sidebar.badgeDelegationInput"),
          waitingCount: 0,
          runningFailedCount: unreadDelegationFailures,
          stopping: false,
          guestModel: null,
          failedSource: null,
        },
        unreadDelegationFailures,
        firstFailedTaskNumber,
        hasAnyUnreadFailure,
      };
    }

    const activeTurn = state.activeTurns.get(thread.id);
    if (activeTurn) {
      return {
        status: {
          kind: "running",
          badge: null,
          waitingCount: 0,
          runningFailedCount: unreadDelegationFailures,
          stopping: activeTurn.interruptRequestedAt !== null,
          guestModel: activeTurn.guest?.model ?? null,
          failedSource: null,
        },
        unreadDelegationFailures,
        firstFailedTaskNumber,
        hasAnyUnreadFailure,
      };
    }

    if (hasOwnFailure || unreadDelegationFailures > 0) {
      return {
        status: {
          kind: "failed",
          badge: null,
          waitingCount: 0,
          runningFailedCount: unreadDelegationFailures,
          stopping: false,
          guestModel: null,
          failedSource: hasOwnFailure
            ? { kind: "own" }
            : { kind: "delegation", taskNumber: firstFailedTaskNumber, count: unreadDelegationFailures },
        },
        unreadDelegationFailures,
        firstFailedTaskNumber,
        hasAnyUnreadFailure,
      };
    }

    const waitingCount = waitingRootsByThread.get(thread.id)?.size ?? 0;
    if (waitingCount > 0 || hasPendingAutoQueue(state, thread.id)) {
      return {
        status: {
          kind: "waiting",
          badge: null,
          waitingCount,
          runningFailedCount: 0,
          stopping: false,
          guestModel: null,
          failedSource: null,
        },
        unreadDelegationFailures: 0,
        firstFailedTaskNumber: 0,
        hasAnyUnreadFailure: false,
      };
    }

    if (unreadCompleted.has(thread.id)) {
      return {
        status: {
          kind: "completed",
          badge: null,
          waitingCount: 0,
          runningFailedCount: 0,
          stopping: false,
          guestModel: null,
          failedSource: null,
        },
        unreadDelegationFailures: 0,
        firstFailedTaskNumber: 0,
        hasAnyUnreadFailure: false,
      };
    }

    return {
      status: {
        kind: "idle",
        badge: null,
        waitingCount: 0,
        runningFailedCount: 0,
        stopping: false,
        guestModel: null,
        failedSource: null,
      },
      unreadDelegationFailures: 0,
      firstFailedTaskNumber: 0,
      hasAnyUnreadFailure: false,
    };
  };

  // Precompute each visible thread's own+hidden status once so collapsed parents can aggregate without recomputing.
  const selfStatusById = new Map<string, ThreadSelfStatus>();
  for (const t of visible) selfStatusById.set(t.id, computeSelfStatus(t));

  /** Combines a parent's own+hidden status with its visible children (bubbling blockers/failures only while collapsed). */
  const resolveParentStatus = (
    parent: Thread,
    kids: readonly Thread[],
    expanded: boolean,
  ): { status: SidebarThreadStatus; childSummary: CollapsedChildSummary } => {
    const self = selfStatusById.get(parent.id)!;
    if (kids.length === 0) return { status: self.status, childSummary: NO_CHILD_SUMMARY };

    let runningKids = 0;
    let failedKids = 0;
    let unreadKids = 0;
    const runningKidIds = new Set<string>();
    let collapsedApprovalChild: Thread | null = null;
    let collapsedInputChild: Thread | null = null;

    for (const kid of kids) {
      const ks = selfStatusById.get(kid.id)!;
      if (ks.status.kind === "running") {
        runningKids++;
        runningKidIds.add(kid.id);
      }
      if (ks.hasAnyUnreadFailure) failedKids++;
      if (ks.status.kind === "completed") unreadKids++;
      if (!expanded) {
        if (!collapsedApprovalChild && ks.status.kind === "approval") collapsedApprovalChild = kid;
        if (!collapsedInputChild && ks.status.kind === "input") collapsedInputChild = kid;
      }
    }

    const childSummary: CollapsedChildSummary = {
      running: runningKids,
      failed: failedKids,
      unread: unreadKids,
    };

    // When expanded, visible children display their own rows right below the parent — no duplicate bubbling.
    if (expanded) return { status: self.status, childSummary };

    const s = self.status;
    // Priority 1: approval (own/hidden delegation already beats collapsed child).
    if (s.kind === "approval") return { status: s, childSummary };
    if (collapsedApprovalChild) {
      return {
        status: {
          kind: "approval",
          badge: tr("sidebar.badgeChildApproval"),
          waitingCount: 0,
          runningFailedCount: s.runningFailedCount,
          stopping: false,
          guestModel: null,
          failedSource: null,
        },
        childSummary,
      };
    }

    // Priority 2: input (own/hidden delegation beats collapsed child).
    if (s.kind === "input") return { status: s, childSummary };
    if (collapsedInputChild) {
      return {
        status: {
          kind: "input",
          badge: tr("sidebar.badgeChildInput"),
          waitingCount: 0,
          runningFailedCount: s.runningFailedCount,
          stopping: false,
          guestModel: null,
          failedSource: null,
        },
        childSummary,
      };
    }

    // Priority 3: running (own turn stays running; keep red dot if hidden delegation failed).
    if (s.kind === "running") return { status: s, childSummary };

    // Priority 4: failed (own/hidden delegation already failed, or a collapsed visible child failed).
    if (s.kind === "failed") return { status: s, childSummary };
    if (failedKids > 0) {
      return {
        status: {
          kind: "failed",
          badge: null,
          waitingCount: 0,
          runningFailedCount: 0,
          stopping: false,
          guestModel: null,
          failedSource: { kind: "child", count: failedKids },
        },
        childSummary,
      };
    }

    // Priority 5: waiting — while collapsed, deduplicate root tasks already represented by a running visible child on line 2.
    if (s.kind === "waiting") {
      const waitingRoots = activeReturnRootTasks(state, parent.id);
      let remainingWaitingCount = 0;
      for (const rootId of waitingRoots) {
        const rootTask = state.tasks.get(rootId);
        const turn = rootTask ? state.activeTurns.get(rootTask.childThreadId) : undefined;
        if (
          rootTask &&
          runningKidIds.has(rootTask.childThreadId) &&
          turn?.taskId === rootTask.id &&
          turn.generation === rootTask.generation
        ) {
          continue;
        }
        remainingWaitingCount++;
      }
      if (remainingWaitingCount > 0 || hasPendingAutoQueue(state, parent.id)) {
        return {
          status: remainingWaitingCount === s.waitingCount ? s : { ...s, waitingCount: remainingWaitingCount },
          childSummary,
        };
      }
      return {
        status: {
          kind: unreadCompleted.has(parent.id) ? "completed" : "idle",
          badge: null,
          waitingCount: 0,
          runningFailedCount: 0,
          stopping: false,
          guestModel: null,
          failedSource: null,
        },
        childSummary,
      };
    }

    // Priority 6/7: completed / idle (any running visible child stays on collapsed line 2).
    return { status: s, childSummary };
  };

  const activity = delegationActivity(state);
  const rows: SidebarRow[] = [];
  const projectNameOf = (thread: Thread) =>
    thread.projectId === null ? null : (state.projects.get(thread.projectId)?.name ?? null);

  /** `inUserGroup`: a top row in one of the user's groups, which names its project. */
  const pushThread = (
    thread: Thread,
    level: number,
    groupProjectId: string | null,
    inUserGroup = false,
    isLastChild = false,
  ) => {
    // Only a top row has children: everything under it is listed one level in.
    const kids = level === 0 ? (children.get(thread.id) ?? []) : [];
    const expanded = kids.length > 0 && options.expandedThreads.has(thread.id);
    const parent = thread.parentThreadId === null ? undefined : state.threads.get(thread.parentThreadId);
    const { status, childSummary } =
      level === 0
        ? resolveParentStatus(thread, kids, expanded)
        : { status: selfStatusById.get(thread.id)!.status, childSummary: NO_CHILD_SUMMARY };

    rows.push({
      kind: "thread",
      key: `thread:${thread.id}`,
      thread,
      level,
      childCount: kids.length,
      hasChildren: kids.length > 0,
      expanded,
      isLastChild,
      showModelLine: thread.parentThreadId !== null || isDelegated(thread),
      running: state.activeTurns.has(thread.id),
      status,
      childSummary,
      projectName: (level > 0 ? thread.projectId !== groupProjectId : inUserGroup) ? projectNameOf(thread) : null,
      parentArchived: parent !== undefined && parent.archivedAt !== null,
      delegations: activity(thread.id),
    });
    if (expanded) {
      kids.forEach((kid, idx) => pushThread(kid, 1, thread.projectId, false, idx === kids.length - 1));
    }
  };

  const pinned = topLevel
    .filter((t) => t.pinnedAt !== null)
    .toSorted((a, b) => b.pinnedAt! - a.pinnedAt! || newestFirst(a, b));
  if (pinned.length > 0) {
    rows.push({ kind: "pinnedHeader", key: `header:${PINNED_GROUP}` });
    for (const thread of pinned) pushThread(thread, 0, thread.projectId);
  }

  // Keep a family together, including an older selection from search or a session needing attention.
  const keepVisible = new Set<string>();
  for (const [id, self] of selfStatusById) {
    if (id === options.selectedId || (self.status.kind !== "idle" && self.status.kind !== "completed")) {
      keepVisible.add(listedAnchorById.get(id) ?? id);
    }
  }
  const pushPage = (key: string, threads: Thread[], inUserGroup = false) => {
    const limit = options.limits?.get(key) ?? SIDEBAR_PAGE_SIZE;
    let firstHidden: number | undefined;
    for (const [index, thread] of threads.entries()) {
      if (index < limit || keepVisible.has(thread.id)) pushThread(thread, 0, thread.projectId, inUserGroup);
      else firstHidden ??= index;
    }
    if (firstHidden !== undefined) rows.push({ kind: "more", key: `more:${key}`, groupKey: key, limit: firstHidden });
  };

  // A top row in a group the client knows; one whose group is gone stays with its project.
  const groups = options.mode === "byProject" ? new Map<string, ThreadGroup>() : state.groups;
  /** Groups with a row of theirs listed, under "pinned" too: not empty, though nothing shows under them. */
  const occupied = new Set<string>();
  const byContainer = new Map<string, Thread[]>();
  for (const t of topLevel) {
    if (t.groupId !== null && groups.has(t.groupId)) occupied.add(t.groupId);
    if (t.pinnedAt !== null) continue;
    const key = threadContainerKey(state, t, groups);
    const list = byContainer.get(key);
    if (list) list.push(t);
    else byContainer.set(key, [t]);
  }

  const order = options.order;
  const sortThreads = (key: string, list: readonly Thread[]) =>
    sortByManualOrder(list, order?.threads[key], newestFirst, "head");

  const userGroups = sortByManualOrder([...groups.values()], order?.groups, oldestSectionFirst, "tail");
  for (const group of userGroups) {
    const key = groupKey(group.id);
    const collapsed = options.collapsedGroups.has(key);
    const raw = byContainer.get(key) ?? [];
    rows.push({ kind: "groupHeader", key: `header:${key}`, group, collapsed, threadCount: raw.length });
    if (collapsed) continue;
    const threads = sortThreads(key, raw);
    if (!occupied.has(group.id)) rows.push({ kind: "groupEmpty", key: `empty:${key}`, groupKey: key });
    pushPage(key, threads, true);
  }

  const projects = orderedProjects(state, order);
  for (const project of projects) {
    const raw = byContainer.get(project.id) ?? [];
    if (raw.length === 0 && options.hiddenProjects?.has(project.id)) continue;
    const collapsed = options.collapsedGroups.has(project.id);
    rows.push({ kind: "projectHeader", key: `header:${project.id}`, project, collapsed, threadCount: raw.length });
    if (collapsed) continue;
    const threads = sortThreads(project.id, raw);
    if (threads.length === 0) rows.push({ kind: "empty", key: `empty:${project.id}`, groupKey: project.id });
    pushPage(project.id, threads);
  }

  // Threads without a project, plus any whose project the client does not know (should not happen).
  const loose = byContainer.get(NO_PROJECT_GROUP) ?? [];
  if (loose.length > 0) {
    const collapsed = options.collapsedGroups.has(NO_PROJECT_GROUP);
    rows.push({ kind: "noProjectHeader", key: `header:${NO_PROJECT_GROUP}`, collapsed });
    if (!collapsed) pushPage(NO_PROJECT_GROUP, sortThreads(NO_PROJECT_GROUP, loose));
  }
  return rows;
}

function orderedProjects(state: OrchestrationState, order?: SidebarOrder): Project[] {
  return sortByManualOrder([...state.projects.values()], order?.projects, oldestSectionFirst, "tail");
}

/** Returns all project ids in their resolved sidebar order (including currently hidden projects). */
export function allOrderedProjectIds(state: OrchestrationState, order?: SidebarOrder): string[] {
  return orderedProjects(state, order).map((p) => p.id);
}

/** Resolves a thread's project-level container key (`projectId` if known, else `NO_PROJECT_GROUP`). */
function projectContainerKey(state: OrchestrationState, thread: Thread): string {
  return thread.projectId !== null && state.projects.has(thread.projectId) ? thread.projectId : NO_PROJECT_GROUP;
}

/** Resolves the sidebar container key for an unpinned top-level thread under `groups`. */
function threadContainerKey(
  state: OrchestrationState,
  thread: Thread,
  groups: ReadonlyMap<string, ThreadGroup>,
): string {
  if (thread.groupId !== null && groups.has(thread.groupId)) return groupKey(thread.groupId);
  return projectContainerKey(state, thread);
}

/**
 * Returns all unpinned top-level thread ids currently belonging to `containerKey`, in their resolved sidebar order
 * (including items hidden behind a "Show more" page so drag reordering preserves hidden rows' relative positions).
 */
export function containerThreadIds(
  state: OrchestrationState,
  containerKey: string,
  options: Pick<SidebarOptions, "mode" | "order"> = {},
): string[] {
  const anchorOf = anchors(state);
  const groups = options.mode === "byProject" ? new Map<string, ThreadGroup>() : state.groups;
  const members: Thread[] = [];

  for (const thread of state.threads.values()) {
    if (!listed(state, thread) || thread.pinnedAt !== null || anchorOf(thread) !== null) continue;
    if (threadContainerKey(state, thread, groups) === containerKey) members.push(thread);
  }
  return sortByManualOrder(members, options.order?.threads[containerKey], newestFirst, "head").map((t) => t.id);
}

function promoteThreadAtDestination(
  order: SidebarOrder,
  state: OrchestrationState,
  threadId: string,
  includeByProjectForGrouped: boolean,
): SidebarOrder {
  const thread = state.threads.get(threadId);
  if (!thread || !listed(state, thread) || thread.pinnedAt !== null || anchors(state)(thread) !== null) return order;

  let next = order;
  const inKnownGroup = thread.groupId !== null && state.groups.has(thread.groupId);
  if (inKnownGroup) {
    const gKey = groupKey(thread.groupId!);
    if (next.threads[gKey] !== undefined) {
      next = promoteThreadInOrderedContainer(
        next,
        gKey,
        threadId,
        containerThreadIds(state, gKey, { mode: "grouped", order: next }),
      );
    }
    if (includeByProjectForGrouped) {
      const pKey = projectContainerKey(state, thread);
      if (next.threads[pKey] !== undefined) {
        next = promoteThreadInOrderedContainer(
          next,
          pKey,
          threadId,
          containerThreadIds(state, pKey, { mode: "byProject", order: next }),
        );
      }
    }
    return next;
  }

  const pKey = projectContainerKey(state, thread);
  if (next.threads[pKey] !== undefined) {
    next = promoteThreadInOrderedContainer(
      next,
      pKey,
      threadId,
      containerThreadIds(state, pKey, { mode: "grouped", order: next }),
    );
  }
  return next;
}

/**
 * Pure reducer keeping device-local `SidebarOrder` aligned with live orchestration events (post-initial-load):
 * - Prunes deleted projects, groups, and threads (batch `group.deleted` removes the group order and lets returning
 *   threads follow their project's existing order).
 * - Clears a thread's old manual rank on archive, pin/unpin, or group change.
 * - For unarchive, unpin, and explicit group moves: when the destination container ALREADY has a manual order,
 *   places the returning thread at index 0 so it never lands behind newer unlisted threads; untouched containers
 *   remain sparse and keep Suco's native `createdAt` ordering.
 */
export function applySidebarOrderEvent(
  order: SidebarOrder,
  event: OrchestrationEvent | UnknownEvent,
  state: OrchestrationState,
): SidebarOrder {
  if (isSidebarOrderEmpty(order)) return order;
  switch (event.type) {
    case "project.deleted":
      return removeProjectFromOrder(order, event.payload.projectId);
    case "group.deleted":
      return removeGroupFromOrder(order, event.payload.groupId, groupKey(event.payload.groupId));
    case "thread.deleted":
    case "thread.archived":
      return forgetThreadOrder(order, event.payload.threadId);
    case "thread.pinSet": {
      const cleaned = forgetThreadOrder(order, event.payload.threadId);
      if (event.payload.pinnedAt !== null) return cleaned;
      return promoteThreadAtDestination(cleaned, state, event.payload.threadId, true);
    }
    case "thread.unarchived": {
      const cleaned = forgetThreadOrder(order, event.payload.threadId);
      return promoteThreadAtDestination(cleaned, state, event.payload.threadId, true);
    }
    case "thread.groupChanged": {
      const cleaned = forgetThreadOrder(order, event.payload.threadId);
      return promoteThreadAtDestination(cleaned, state, event.payload.threadId, false);
    }
    default:
      return order;
  }
}

/**
 * Reconciles `SidebarOrder` against a caught-up `OrchestrationState` (after initial load or snapshot reset):
 * prunes deleted projects/groups/threads and threads that are now archived, pinned, non-top-level, or belong to
 * another container, while preserving valid `group:*` orders regardless of the currently active `SidebarMode`.
 */
export function reconcileSidebarOrder(order: SidebarOrder, state: OrchestrationState): SidebarOrder {
  if (isSidebarOrderEmpty(order)) return order;
  const projects = order.projects.filter((id) => state.projects.has(id));
  const groups = order.groups.filter((id) => state.groups.has(id));
  const anchorOf = anchors(state);

  let changed = projects.length !== order.projects.length || groups.length !== order.groups.length;
  const threads: Record<string, readonly string[]> = {};

  for (const [key, ids] of Object.entries(order.threads)) {
    const isGroup = key.startsWith("group:");
    const groupId = isGroup ? key.slice("group:".length) : null;
    if (isGroup && !state.groups.has(groupId!)) {
      changed = true;
      continue;
    }
    if (!isGroup && key !== NO_PROJECT_GROUP && !state.projects.has(key)) {
      changed = true;
      continue;
    }
    const kept = ids.filter((id) => {
      const thread = state.threads.get(id);
      if (!thread || !listed(state, thread) || thread.pinnedAt !== null || anchorOf(thread) !== null) return false;
      if (isGroup) return thread.groupId === groupId;
      return projectContainerKey(state, thread) === key;
    });
    if (kept.length !== ids.length) changed = true;
    if (kept.length > 0) threads[key] = kept.length === ids.length ? ids : kept;
  }

  if (!changed) return order;
  const next: SidebarOrder = {
    projects: projects.length === order.projects.length ? order.projects : projects,
    groups: groups.length === order.groups.length ? order.groups : groups,
    threads,
  };
  return isSidebarOrderEmpty(next) ? EMPTY_SIDEBAR_ORDER : next;
}

/** Project ids that currently have at least one unpinned top-level visible thread in `mode`. */
function nonEmptyProjectIds(state: OrchestrationState, mode: SidebarMode): Set<string> {
  const anchorOf = anchors(state);
  const groups = mode === "byProject" ? new Map<string, ThreadGroup>() : state.groups;
  const occupied = new Set<string>();
  for (const thread of state.threads.values()) {
    if (!listed(state, thread) || thread.pinnedAt !== null || anchorOf(thread) !== null) continue;
    const key = threadContainerKey(state, thread, groups);
    if (key === thread.projectId && state.projects.has(key)) occupied.add(key);
  }
  return occupied;
}

/**
 * Reconciles `hiddenProjects` against a caught-up `OrchestrationState` and active `SidebarMode`:
 * drops deleted projects and projects that now have at least one visible unpinned top-level session in `mode`.
 * Side chats, unpromoted delegations under live parents, and child threads anchored under another parent never
 * unhide their project. Returns the original Set reference when nothing changed.
 */
export function reconcileHiddenProjects(
  hidden: ReadonlySet<string>,
  state: OrchestrationState,
  mode: SidebarMode,
): ReadonlySet<string> {
  if (hidden.size === 0) return hidden;
  const nonEmpty = nonEmptyProjectIds(state, mode);
  let next: Set<string> | undefined;
  for (const id of hidden) {
    if (!state.projects.has(id) || nonEmpty.has(id)) {
      (next ??= new Set(hidden)).delete(id);
    }
  }
  return next ?? hidden;
}

/**
 * What the delegations under each listed thread are doing: tasks running, tasks waiting for the user's approval and
 * requests open in hidden delegation children, tasks that failed. A promoted or pinned delegation stops independent
 * new tasks (`outerTaskId === null`) from infecting its old parent; nested tasks linked by an active `outerTaskId`
 * chain still bubble to the outer requester.
 */
export function delegationActivity(state: OrchestrationState): (threadId: string) => DelegationActivity {
  const totals = new Map<string, DelegationActivity>();
  const live = (id: string) => isLiveThread(state, id);

  const bump = (id: string, key: keyof DelegationActivity) => {
    const current = totals.get(id) ?? { ...NO_ACTIVITY };
    current[key] += 1;
    totals.set(id, current);
  };

  const taskByChild = new Map<string, Task>();
  for (const task of state.tasks.values()) {
    const prev = taskByChild.get(task.childThreadId);
    if (!prev || (task.createdAt ?? 0) >= (prev.createdAt ?? 0)) taskByChild.set(task.childThreadId, task);
  }

  /** True when `task` is `ancestorTaskId` or explicitly chains to it via `outerTaskId` links with matching generation. */
  const chainsTo = (task: Task, ancestorTaskId: string): boolean => {
    const seen = new Set<string>();
    let cur: Task | undefined = task;
    while (cur) {
      if (cur.id === ancestorTaskId) return true;
      if (!cur.outerTaskId || seen.has(cur.outerTaskId)) return false;
      seen.add(cur.outerTaskId);
      const outer = state.tasks.get(cur.outerTaskId);
      if (!outer) return false;
      if (cur.outerGeneration != null && outer.generation !== cur.outerGeneration) return false;
      cur = outer;
    }
    return false;
  };

  /**
   * Walks from `requesterThreadId` up to the nearest listed row, continuing past a promoted/pinned delegation ONLY when
   * `task` explicitly chains into that delegation's incoming task via `outerTaskId`.
   */
  const addUpTask = (task: Task, key: keyof DelegationActivity) => {
    const seenThreads = new Set<string>();
    const bumped = new Set<string>();
    for (let id: string | null = task.requesterThreadId; id !== null && !seenThreads.has(id);) {
      seenThreads.add(id);
      const thread = state.threads.get(id);
      if (!thread || thread.archivedAt !== null || isSide(thread)) return;
      if (key === "pending" && !activeReturnRootOf(state, task, id)) return;
      if (listed(state, thread)) {
        if (!bumped.has(id)) {
          bumped.add(id);
          bump(id, key);
        }
        const apart = thread.pinnedAt !== null || thread.promotedAt !== null;
        if (!isDelegated(thread) || !apart || !live(thread.parentThreadId ?? "")) return;
        const incoming = taskByChild.get(thread.id);
        if (!incoming || !chainsTo(task, incoming.id)) return;
      }
      id = thread.parentThreadId;
    }
  };

  for (const task of state.tasks.values()) {
    const childLive = live(task.childThreadId);
    if (task.status === "running" && childLive) addUpTask(task, "running");
    else if (task.status === "pending_approval") addUpTask(task, "pending");
    else if (task.status === "failed" && isFailureVisible(state, task)) addUpTask(task, "failed");
  }
  for (const [threadId, requests] of state.pendingRequests) {
    const thread = state.threads.get(threadId);
    if (!thread || thread.archivedAt !== null || !isDelegated(thread)) continue;
    for (const request of requests) {
      if (!isPendingBlockingRequest(request)) continue;
      if (requestLinkedTaskId(request.request) !== null) continue;
      const incomingTask = delegatedRequestTask(state, request);
      if (incomingTask) addUpTask(incomingTask, "pending");
    }
  }
  return (threadId) => totals.get(threadId) ?? NO_ACTIVITY;
}

/** The tasks a thread's delegations Tab lists: those it and every thread below it delegated (archived ones too). */
export function tasksUnder(state: OrchestrationState, threadId: string): Task[] {
  const scope = new Set([threadId, ...descendantsOf(state, threadId).map((t) => t.id)]);
  return [...state.tasks.values()].filter((t) => scope.has(t.requesterThreadId));
}

/** Every descendant of `threadId` (archived ones too), parents before children. */
export function descendantsOf(state: OrchestrationState, threadId: string): Thread[] {
  const byParent = new Map<string, Thread[]>();
  for (const thread of state.threads.values()) {
    if (thread.parentThreadId === null) continue;
    const list = byParent.get(thread.parentThreadId);
    if (list) list.push(thread);
    else byParent.set(thread.parentThreadId, [thread]);
  }
  const result: Thread[] = [];
  const queue = [threadId];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    for (const child of byParent.get(id) ?? []) {
      result.push(child);
      queue.push(child.id);
    }
  }
  return result;
}

/**
 * The archive view's entries, newest first: conversations archived on their own, and those archived
 * with a conversation that no longer brings them back (restored or deleted since): no other way leads to those.
 */
export function archivedEntries(state: OrchestrationState): Thread[] {
  return [...state.threads.values()]
    .filter((t) => {
      if (t.archivedAt === null || isSide(t)) return false;
      if (t.archivedWith === null) return true;
      const owner = state.threads.get(t.archivedWith);
      return !owner || owner.archivedAt === null;
    })
    .toSorted((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0));
}
