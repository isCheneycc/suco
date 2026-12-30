// The delegations Tab: every task a conversation and everything below it
// delegated, by wave (default) or by model, newest or oldest first, searched and filtered; and the steps "locate in
// the conversation" goes through. Pure, for node:test: the panel passes the model labels in.
import type { ProviderId, Task } from "@suco/protocol/client";
import { containingWorkRun, type HistoryWorkRun } from "./historyWorkRuns.ts";
import type { OrchestrationState } from "./orchestrationState.ts";
import { isPendingBlockingRequest, requestLinkedTaskId } from "./requestSpecs.ts";

/** Stable per-generation owner identity for a delegation block's summary Markdown and embedded UI blocks (S2). */
export function taskSummaryOwner(task: Pick<Task, "id" | "generation">): string {
  return `delegation:${task.id}:${task.generation}`;
}

/** Mirror bindWorkspace even after the child thread is deleted. A removed explicit
 * Worktree must never redirect a relative path into the project's default checkout. */
export function taskSummaryBinding(state: OrchestrationState, task: Task) {
  const child = state.threads.get(task.childThreadId);
  const requester = state.threads.get(task.requesterThreadId);
  const id =
    child?.workspaceId ??
    task.workspaceId ??
    (task.workspaceMode === "worktree"
      ? undefined
      : requester?.projectId === task.projectId
        ? requester.workspaceId
        : task.projectId === null
          ? undefined
          : state.projects.get(task.projectId)?.defaultWorkspaceId);
  const workspace = id ? state.workspaces.get(id) : undefined;
  const source = workspace?.projectId === task.projectId ? workspace : undefined;
  const available = !!source && source.deliveryState !== "removed";
  return {
    threadId: available ? child?.id : undefined,
    folder: available ? source.path : null,
    workspacePath: source?.path,
    assetWorkspaceId: source?.id,
    recordedOnly: !available,
  };
}

/** Active and completed turns retain their executed tier even after the child changes its next selection. */
export function taskSelection(state: OrchestrationState, task: Task) {
  const active = state.activeTurns.get(task.childThreadId);
  if (active?.taskId === task.id && active.generation === task.generation) return active.model;
  if (task.resultModel) return task.resultModel;
  if (task.followupModel) return task.followupModel;
  if (task.status === "pending_approval") {
    for (const { request } of state.pendingRequests.get(task.requesterThreadId) ?? []) {
      if (request.kind === "delegation_approval" && request.taskId === task.id) return request.target;
    }
  }
  if (task.status === "running" && task.generation > 1)
    return state.threads.get(task.childThreadId)?.model ?? task.target;
  return task.target;
}

export type DelegationSort = "newest" | "oldest";
export type DelegationGrouping = "wave" | "model";
export type DelegationFilter = "all" | "running" | "failed" | "chatted";

export interface DelegationView {
  query: string;
  filter: DelegationFilter;
  grouping: DelegationGrouping;
  sort: DelegationSort;
  /**
   * Groups the user opened or closed against the default (closed, or open while a search or filter narrows the list).
   * Cleared when the search, filter or grouping changes.
   */
  toggled: ReadonlySet<string>;
}

export interface DelegationEntry {
  task: Task;
  /** Indent in its group: how many of its outer tasks (the tasks that made its requester) the group shows above it. */
  depth: number;
  /** The child conversation exists (it is made once the task may run, and goes when deleted). */
  childExists: boolean;
  /** It had a child conversation, deleted since (one never made is not "deleted"). */
  childDeleted: boolean;
  /** The user wrote in the child conversation themselves ("我聊过"). */
  chatted: boolean;
  /** Waits on the user: the task's approval, or a request open in its child. */
  waiting: boolean;
}

export interface DelegationTally {
  total: number;
  running: number;
  waiting: number;
  failed: number;
}

export type DelegationRow =
  | {
      kind: "group";
      key: string;
      groupKey: string;
      /** The wave's words, or the model's name. */
      title: string;
      /** By model: whose model. */
      provider: Task["target"]["provider"] | null;
      /** By wave: when it began. */
      startedAt: number | null;
      tally: DelegationTally;
      expanded: boolean;
    }
  | { kind: "task"; key: string; entry: DelegationEntry };

/**
 * Whether the task ever had its child conversation, made when it first runs. Not while its first generation never
 * started (waiting for the first approval, that approval declined, or failed on it: its project was removed
 * meanwhile), nor when it was stopped while it waited (a cancel bumps the generation: 2 with no start yet). From a
 * follow-up on (generation 2 and up otherwise), it had one.
 */
export function childWasMade(task: Task): boolean {
  if (task.startedAt !== null || task.workMs > 0 || task.scopeCheck !== null || task.resultTurnId !== null) return true;
  if (task.generation === 1) return false;
  return !(task.status === "cancelled" && task.generation === 2);
}

/**
 * Actual provider that produced `task.error`: the failed result turn when known, else the child thread's current model,
 * else the task's initial target provider (conservative fallback when the child thread is gone).
 */
export function taskErrorProvider(
  task: Pick<Task, "target" | "resultTurnId">,
  childModelProvider?: ProviderId,
  resultTurnProvider?: ProviderId,
): ProviderId {
  return resultTurnProvider ?? childModelProvider ?? task.target.provider;
}

/** Total active or settled work duration for a task (ms), or `null` before it has worked. */
export function taskElapsedMs(task: Task, now: number): number | null {
  if (task.status === "running") {
    if (task.startedAt !== null) return task.workMs + Math.max(0, now - task.startedAt);
    return task.workMs > 0 ? task.workMs : null;
  }
  if (task.workMs > 0) return task.workMs;
  if (task.startedAt !== null && task.completedAt !== null) return Math.max(0, task.completedAt - task.startedAt);
  return null;
}

const EMPTY_TALLY: DelegationTally = { total: 0, running: 0, waiting: 0, failed: 0 };

/** A task as the Tab and the live strip see it: whether its child is there, and whether it waits on the user. */
export function delegationEntryOf(state: OrchestrationState, task: Task): DelegationEntry {
  const child = state.threads.get(task.childThreadId);
  const requests = state.pendingRequests.get(task.childThreadId) ?? [];
  return {
    task,
    depth: 0,
    childExists: child !== undefined,
    childDeleted: child === undefined && childWasMade(task),
    chatted: child?.userMessagedAt != null,
    waiting:
      task.status === "pending_approval" ||
      requests.some((r) => isPendingBlockingRequest(r) && requestLinkedTaskId(r.request) === null),
  };
}

function tallyOf(entries: readonly DelegationEntry[]): DelegationTally {
  const tally = { ...EMPTY_TALLY };
  for (const e of entries) {
    tally.total++;
    if (e.task.status === "running") tally.running++;
    if (e.waiting) tally.waiting++;
    if (e.task.status === "failed") tally.failed++;
  }
  return tally;
}

/** The Tab's badge and the filters' counts, over `tasks`. */
export function delegationTally(
  state: OrchestrationState,
  tasks: readonly Task[],
): DelegationTally & { chatted: number } {
  const entries = tasks.map((t) => delegationEntryOf(state, t));
  return { ...tallyOf(entries), chatted: entries.filter((e) => e.chatted).length };
}

/** "运行中" takes in what waits on the user too: an approval, or a request open in the child. */
const isRunning = (e: DelegationEntry) => e.task.status === "running" || e.waiting;

function passesFilter(e: DelegationEntry, filter: DelegationFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "running":
      return isRunning(e);
    case "failed":
      return e.task.status === "failed";
    case "chatted":
      return e.chatted;
  }
}

/**
 * Whether the search matches: `#12` is that number alone; digits match that number or text with them; other words
 * match the title, the task text or the model's name (with its provider's), ignoring case.
 */
export function matchesQuery(task: Task, query: string, modelLabel: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  const numbered = /^#\s*(\d+)$/.exec(q);
  if (numbered) return task.number === Number(numbered[1]);
  if (/^\d+$/.test(q) && task.number === Number(q)) return true;
  return [task.title, task.task, modelLabel].some((text) => text.toLowerCase().includes(q));
}

/** Whether the search or a filter narrows the list (groups then open by default). */
export const narrowed = (view: Pick<DelegationView, "query" | "filter">) =>
  view.query.trim() !== "" || view.filter !== "all";

const byNumber = (sort: DelegationSort) => (a: DelegationEntry, b: DelegationEntry) =>
  sort === "oldest" ? a.task.number - b.task.number : b.task.number - a.task.number;

/**
 * A group's entries as a tree: a task under the task whose child conversation delegated it, when the group shows that
 * one too; siblings in the chosen order.
 */
function asTree(entries: DelegationEntry[], sort: DelegationSort): DelegationEntry[] {
  const byChild = new Map(entries.map((e) => [e.task.childThreadId, e]));
  const children = new Map<string, DelegationEntry[]>();
  const roots: DelegationEntry[] = [];
  for (const e of entries) {
    const parent = byChild.get(e.task.requesterThreadId);
    if (parent && parent !== e) {
      const list = children.get(parent.task.id);
      if (list) list.push(e);
      else children.set(parent.task.id, [e]);
    } else roots.push(e);
  }
  const out: DelegationEntry[] = [];
  const seen = new Set<string>();
  const walk = (e: DelegationEntry, depth: number) => {
    if (seen.has(e.task.id)) return;
    seen.add(e.task.id);
    out.push({ ...e, depth });
    for (const kid of (children.get(e.task.id) ?? []).toSorted(byNumber(sort))) walk(kid, depth + 1);
  };
  for (const root of roots.toSorted(byNumber(sort))) walk(root, 0);
  return out;
}

export interface DelegationList {
  rows: DelegationRow[];
  /** Tasks the search and filter let through. */
  matched: number;
}

export function buildDelegationRows(
  state: OrchestrationState,
  tasks: readonly Task[],
  view: DelegationView,
  modelLabel: (task: Task) => string,
  /** Every group open, whatever the view says (the order "上一条 / 下一条" go through). */
  expandAll = false,
): DelegationList {
  const entries = tasks
    .map((t) => delegationEntryOf(state, t))
    .filter((e) => passesFilter(e, view.filter) && matchesQuery(e.task, view.query, modelLabel(e.task)));

  const groups = new Map<
    string,
    { title: string; provider: Task["target"]["provider"] | null; startedAt: number | null; entries: DelegationEntry[] }
  >();
  for (const e of entries) {
    const t = e.task;
    const selection = view.grouping === "model" ? taskSelection(state, t) : null;
    const key = selection ? `model:${selection.provider}/${selection.model}` : `wave:${t.waveId}`;
    let group = groups.get(key);
    if (!group) {
      group = selection
        ? { title: modelLabel(t), provider: selection.provider, startedAt: null, entries: [] }
        : { title: t.waveTitle, provider: null, startedAt: t.waveStartedAt, entries: [] };
      groups.set(key, group);
    }
    group.entries.push(e);
  }
  // Groups in the order of their first task (the lowest number), as the entries go.
  const first = (list: DelegationEntry[]) => Math.min(...list.map((e) => e.task.number));
  const ordered = [...groups].toSorted(([, a], [, b]) =>
    view.sort === "oldest" ? first(a.entries) - first(b.entries) : first(b.entries) - first(a.entries),
  );
  const openByDefault = narrowed(view);
  const rows: DelegationRow[] = [];
  for (const [groupKey, group] of ordered) {
    const expanded = expandAll || openByDefault !== view.toggled.has(groupKey);
    rows.push({
      kind: "group",
      key: `group:${groupKey}`,
      groupKey,
      title: group.title,
      provider: group.provider,
      startedAt: group.startedAt,
      tally: tallyOf(group.entries),
      expanded,
    });
    if (!expanded) continue;
    const list =
      view.grouping === "wave" ? asTree(group.entries, view.sort) : group.entries.toSorted(byNumber(view.sort));
    for (const entry of list) rows.push({ kind: "task", key: `task:${entry.task.id}`, entry });
  }
  return { rows, matched: entries.length };
}

/**
 * The child conversations "上一条 / 下一条" in the side panel go through: the tasks as the Tab lists them (its search,
 * filter, grouping and order, every group open), those whose child is there. When `current` is not among them (opened
 * from elsewhere while the Tab is narrowed), every task in the Tab's order.
 */
export function delegationOrder(
  state: OrchestrationState,
  tasks: readonly Task[],
  view: DelegationView,
  modelLabel: (task: Task) => string,
  current: string,
): string[] {
  const children = (v: DelegationView) =>
    buildDelegationRows(state, tasks, v, modelLabel, true).rows.flatMap((row) =>
      row.kind === "task" && row.entry.childExists ? [row.entry.task.childThreadId] : [],
    );
  const shown = children(view);
  return shown.includes(current) ? shown : children({ ...view, query: "", filter: "all" });
}

// ---------- "定位到主对话" ----------

/** What the requester's conversation has loaded, as far as locating needs it (`ConversationLoad`). */
export type LoadedConversation =
  | undefined
  | { status: "loading" }
  | { status: "failed"; error: unknown; forbidden: boolean }
  | {
      status: "ready";
      state: {
        hasMore: boolean;
        oldestOrdinal: number | null;
        hasNewer?: boolean;
        newestOrdinal?: number | null;
        historyWorkRuns?: readonly HistoryWorkRun[];
      };
      loadingOlder: boolean;
      olderError: unknown | null;
      loadingNewer?: boolean;
      newerError?: unknown | null;
    };

/**
 * The next step to bring the delegation block at `ordinal` into the loaded conversation: wait (loading),
 * fetch older/newer history (via `reader.seek` or paging), show it (loaded across the target), or stop on
 * a failure with its error.
 */
export type LocateStep =
  | { kind: "wait" }
  | { kind: "seek" }
  | { kind: "loadOlder" }
  | { kind: "loadNewer" }
  | { kind: "show" }
  | { kind: "failed"; error: unknown; retry: "history" | "older" | null };

export function locateStep(load: LoadedConversation, ordinal: number): LocateStep {
  if (load === undefined || load.status === "loading") return { kind: "wait" };
  if (load.status === "failed") return { kind: "failed", error: load.error, retry: load.forbidden ? null : "history" };
  const { state } = load;
  if (containingWorkRun(state, ordinal)) {
    return load.loadingOlder || load.loadingNewer ? { kind: "wait" } : { kind: "seek" };
  }
  const below = state.hasMore && (state.oldestOrdinal === null || ordinal < state.oldestOrdinal);
  if (below) {
    if (load.olderError !== null) return { kind: "failed", error: load.olderError, retry: "older" };
    if (load.loadingOlder || load.loadingNewer === true) return { kind: "wait" };
    return { kind: "loadOlder" };
  }
  const above =
    state.hasNewer === true &&
    (state.newestOrdinal === undefined || state.newestOrdinal === null || ordinal > state.newestOrdinal);
  if (above) {
    if (load.newerError != null) return { kind: "failed", error: load.newerError, retry: "older" };
    if (load.loadingOlder || load.loadingNewer === true) return { kind: "wait" };
    return { kind: "loadNewer" };
  }
  return { kind: "show" };
}
