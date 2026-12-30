import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { RuntimeRequestRecord, Task, Thread } from "@suco/protocol";
import {
  buildDelegationRows,
  childWasMade,
  delegationOrder,
  delegationTally,
  type DelegationRow,
  type DelegationView,
  locateStep,
  matchesQuery,
  taskElapsedMs,
  taskErrorProvider,
  taskSummaryBinding,
  taskSummaryOwner,
  taskSelection,
} from "./delegations.ts";
import { createOpenUiBlockStateStore, openUiBlockStateKey } from "./openUiBlockState.ts";
import { EMPTY_STATE, type OrchestrationState } from "./orchestrationState.ts";
import { thread, workspace } from "./testFixtures.ts";

const CODEX = { provider: "codex", model: "sol", effort: null, speed: null, ultracode: false } as const;
const CLAUDE = { provider: "claude", model: "opus", effort: null, speed: null, ultracode: false } as const;

/** Task #`number`, delegated by `requester` to the child `c<number>`, in wave `wave`. */
function task(number: number, requester: string, wave: string, patch: Partial<Task> = {}): Task {
  return {
    id: `t${number}`,
    requesterThreadId: requester,
    childThreadId: `c${number}`,
    title: `title ${number}`,
    task: `task text ${number}`,
    context: null,
    projectId: null,
    target: CODEX,
    contextMode: "task_only",
    permissionMode: "auto",
    writeScope: null,
    scopeCheck: null,
    source: "agent",
    generation: 1,
    status: "completed",
    summary: null,
    error: null,
    outerTaskId: null,
    outerGeneration: null,
    startedAt: 1,
    workMs: 0,
    resultTurnId: null,
    ordinal: number * 10,
    number,
    waveId: wave,
    waveTitle: `wave ${wave}`,
    waveStartedAt: number,
    createdAt: number,
    updatedAt: number,
    completedAt: null,
    ...patch,
  };
}

function state(tasks: Task[], threads: Thread[] = [], requests: RuntimeRequestRecord[] = []): OrchestrationState {
  const children = tasks.map((t) =>
    thread(t.childThreadId, { origin: "delegation", parentThreadId: t.requesterThreadId }),
  );
  return {
    ...EMPTY_STATE,
    threads: new Map([...children, ...threads].map((t) => [t.id, t])),
    tasks: new Map(tasks.map((t) => [t.id, t])),
    pendingRequests: new Map(requests.map((r) => [r.threadId, [r]])),
  };
}

const label = (t: Task) => (t.target.provider === "codex" ? `Codex ${t.target.model}` : `Claude ${t.target.model}`);
const VIEW: DelegationView = { query: "", filter: "all", grouping: "wave", sort: "newest", toggled: new Set() };

/** Rows as short strings: groups with their tallies, tasks by number and indent. */
function outline(rows: DelegationRow[]): string[] {
  return rows.map((row) => {
    if (row.kind === "group") {
      const t = row.tally;
      return `${row.expanded ? "v" : ">"} ${row.title} (${t.total} ${t.running}/${t.waiting}/${t.failed})`;
    }
    return `${"  ".repeat(row.entry.depth + 1)}#${row.entry.task.number}`;
  });
}

// The main conversation "p": wave A (#1 implement with #2, #3 nested under it in its child c1, then #4 from a
// wake-up), wave B (#5), wave C (#6 on Claude).
const TASKS = [
  task(1, "p", "A"),
  task(2, "c1", "A", { status: "running" }),
  task(3, "c1", "A", { status: "failed", target: CLAUDE }),
  task(4, "p", "A"),
  task(5, "p", "B", { status: "pending_approval" }),
  task(6, "p", "C", { target: CLAUDE, title: "Review the refund flow" }),
];

describe("delegations Tab", () => {
  test("by wave: groups closed by default, newest first, each with its tally", () => {
    const { rows, matched } = buildDelegationRows(state(TASKS), TASKS, VIEW, label);
    assert.equal(matched, 6);
    assert.deepEqual(outline(rows), ["> wave C (1 0/0/0)", "> wave B (1 0/1/0)", "> wave A (4 1/0/1)"]);
  });

  test("an opened wave shows its task chain as a tree; oldest first puts #1 on top", () => {
    const view = { ...VIEW, sort: "oldest" as const, toggled: new Set(["wave:A"]) };
    const { rows } = buildDelegationRows(state(TASKS), TASKS, view, label);
    assert.deepEqual(outline(rows), [
      "v wave A (4 1/0/1)",
      "  #1",
      "    #2",
      "    #3",
      "  #4",
      "> wave B (1 0/1/0)",
      "> wave C (1 0/0/0)",
    ]);
    const newest = buildDelegationRows(state(TASKS), TASKS, { ...view, sort: "newest" }, label).rows;
    assert.deepEqual(outline(newest).slice(2, 7), ["v wave A (4 1/0/1)", "  #4", "  #1", "    #3", "    #2"]);
  });

  test("model groups use the selection of the displayed generation, including declined follow-ups", () => {
    const tasks = [
      task(1, "p", "A"),
      task(2, "p", "A", { generation: 2, resultModel: CLAUDE }),
      task(3, "p", "A", { generation: 2, status: "denied", followupModel: { ...CLAUDE, speed: "fast" } }),
    ];
    const snapshot = state(tasks);
    const { rows } = buildDelegationRows(
      snapshot,
      tasks,
      { ...VIEW, grouping: "model" },
      (t) => taskSelection(snapshot, t).model,
    );
    assert.deepEqual(
      rows.flatMap((r) => (r.kind === "group" ? [[r.groupKey, r.provider, r.title, r.tally.total]] : [])),
      [
        ["model:claude/opus", "claude", "opus", 2],
        ["model:codex/sol", "codex", "sol", 1],
      ],
    );
  });

  test("by model: one group a model, its tasks in order", () => {
    const view = { ...VIEW, grouping: "model" as const, toggled: new Set(["model:claude/opus"]) };
    const { rows } = buildDelegationRows(state(TASKS), TASKS, view, label);
    assert.deepEqual(outline(rows), ["v Claude opus (2 0/0/1)", "  #6", "  #3", "> Codex sol (4 1/1/0)"]);
    assert.equal(rows[0]?.kind === "group" && rows[0].provider, "claude");
  });

  test("a search opens the groups it matches: by #number, by digits, by title, task text or model name", () => {
    const find = (query: string) => outline(buildDelegationRows(state(TASKS), TASKS, { ...VIEW, query }, label).rows);
    assert.deepEqual(find("#1"), ["v wave A (1 0/0/0)", "  #1"]);
    assert.deepEqual(find(" # 6 "), ["v wave C (1 0/0/0)", "  #6"]);
    assert.deepEqual(find("refund"), ["v wave C (1 0/0/0)", "  #6"]);
    assert.deepEqual(find("TEXT 5"), ["v wave B (1 0/1/0)", "  #5"]);
    assert.deepEqual(find("claude"), ["v wave C (1 0/0/0)", "  #6", "v wave A (1 0/0/1)", "  #3"]);
    // A parent the search leaves out: the match stands at the top of its group.
    assert.deepEqual(find("#2"), ["v wave A (1 1/0/0)", "  #2"]);
    assert.deepEqual(find("nothing like it"), []);
    // A closed group stays closed while searching once the user closes it.
    const closed = buildDelegationRows(
      state(TASKS),
      TASKS,
      { ...VIEW, query: "#1", toggled: new Set(["wave:A"]) },
      label,
    );
    assert.deepEqual(outline(closed.rows), ["> wave A (1 0/0/0)"]);
    assert.equal(closed.matched, 1);
  });

  test("digits match the number and text with them", () => {
    const t = task(12, "p", "A", { title: "fix 3 bugs" });
    assert.ok(matchesQuery(t, "12", "Codex sol"));
    assert.ok(matchesQuery(t, "3", "Codex sol"));
    assert.ok(!matchesQuery(t, "#3", "Codex sol"));
    assert.ok(matchesQuery(t, "SOL", "Codex sol"));
  });

  test("filters: running (waiting on the user included), failed, and the ones the user chatted in", () => {
    const chatted = thread("c4", { origin: "delegation", parentThreadId: "p", userMessagedAt: 5 });
    // The user chatted on in #6's child after it completed, and its turn asks for an approval.
    const asking = { id: "r", threadId: "c6", request: { kind: "tool_approval" } } as unknown as RuntimeRequestRecord;
    const s = state(TASKS, [chatted], [asking]);
    const ids = (filter: DelegationView["filter"]) =>
      buildDelegationRows(s, TASKS, { ...VIEW, filter }, label)
        .rows.filter((r) => r.kind === "task")
        .map((r) => (r.kind === "task" ? r.entry.task.number : 0));
    assert.deepEqual(ids("running"), [6, 5, 2]);
    assert.deepEqual(ids("failed"), [3]);
    assert.deepEqual(ids("chatted"), [4]);
    assert.deepEqual(ids("all"), []);
  });

  test("the badge counts all, running, waiting (approvals and open requests in children), failed, chatted", () => {
    const request = { id: "r", threadId: "c1", request: { kind: "tool_approval" } } as unknown as RuntimeRequestRecord;
    const chatted = thread("c6", { origin: "delegation", parentThreadId: "p", userMessagedAt: 1 });
    assert.deepEqual(delegationTally(state(TASKS, [chatted], [request]), TASKS), {
      total: 6,
      running: 1,
      waiting: 2,
      failed: 1,
      chatted: 1,
    });
    assert.deepEqual(delegationTally(state([]), []), { total: 0, running: 0, waiting: 0, failed: 0, chatted: 0 });
  });

  test("a single wave stays closed too; a child deleted is told from one never made", () => {
    const tasks = [
      task(1, "p", "A"),
      // Stopped while it waited for its first approval: its child was never made.
      task(2, "p", "A", { status: "cancelled", generation: 2, startedAt: null }),
      task(3, "p", "A", { status: "pending_approval", startedAt: null }),
      task(4, "p", "A", { status: "denied", generation: 1, startedAt: null }),
      // Stopped while a follow-up waited for approval: it had a child.
      task(5, "p", "A", { status: "cancelled", generation: 3, startedAt: null }),
      // Approved once its project was removed: failed before it ran (as the Host records it), no child.
      task(6, "p", "A", { status: "failed", generation: 1, startedAt: null }),
      // Ran and failed; and a follow-up the user declined: both had a child.
      task(7, "p", "A", { status: "failed", generation: 1, startedAt: 5 }),
      task(8, "p", "A", { status: "denied", generation: 2, startedAt: null }),
    ];
    const s: OrchestrationState = { ...EMPTY_STATE, tasks: new Map(tasks.map((t) => [t.id, t])) };
    assert.deepEqual(outline(buildDelegationRows(s, tasks, VIEW, label).rows), ["> wave A (8 0/1/2)"]);
    const open = buildDelegationRows(s, tasks, { ...VIEW, sort: "oldest", toggled: new Set(["wave:A"]) }, label).rows;
    assert.deepEqual(
      open.flatMap((r) =>
        r.kind === "task" ? [[r.entry.task.number, r.entry.childExists, r.entry.childDeleted]] : [],
      ),
      [
        [1, false, true],
        [2, false, false],
        [3, false, false],
        [4, false, false],
        [5, false, true],
        [6, false, false],
        [7, false, true],
        [8, false, true],
      ],
    );
  });

  test("55 delegations in 8 waves fold into 8 rows", () => {
    const many = Array.from({ length: 55 }, (_, i) => task(i + 1, "p", `W${Math.floor(i / 7)}`));
    const { rows } = buildDelegationRows(state(many), many, VIEW, label);
    assert.equal(rows.length, 8);
    assert.equal(rows[0]?.kind === "group" && rows[0].title, "wave W7");
  });
});

const ready = (
  oldestOrdinal: number | null,
  hasMore: boolean,
  more: { loadingOlder?: boolean; olderError?: string } = {},
) =>
  ({
    status: "ready",
    state: { hasMore, oldestOrdinal },
    loadingOlder: more.loadingOlder ?? false,
    olderError: more.olderError ?? null,
  }) as const;

const detachedReady = (
  oldestOrdinal: number | null,
  newestOrdinal: number | null,
  opts: { hasMore?: boolean; loadingOlder?: boolean; loadingNewer?: boolean; newerError?: string | null } = {},
) => ({
  status: "ready" as const,
  state: {
    hasMore: opts.hasMore ?? true,
    oldestOrdinal,
    hasNewer: true,
    newestOrdinal,
  },
  loadingOlder: opts.loadingOlder ?? false,
  olderError: null,
  loadingNewer: opts.loadingNewer ?? false,
  newerError: opts.newerError ?? null,
});

describe("side panel order", () => {
  test("goes through the Tab's order with every group open, whatever is folded", () => {
    // Wave A opened as a tree, newest first: C, B, then A's chain (#4, #1 with #3, #2 under it).
    assert.deepEqual(delegationOrder(state(TASKS), TASKS, VIEW, label, "c1"), ["c6", "c5", "c4", "c1", "c3", "c2"]);
    const oldest = { ...VIEW, sort: "oldest" as const };
    assert.deepEqual(delegationOrder(state(TASKS), TASKS, oldest, label, "c1"), ["c1", "c2", "c3", "c4", "c5", "c6"]);
  });

  test("keeps to the Tab's filter, unless the open one is not in it; skips tasks without their child", () => {
    const failed = { ...VIEW, filter: "failed" as const };
    assert.deepEqual(delegationOrder(state(TASKS), TASKS, failed, label, "c3"), ["c3"]);
    assert.deepEqual(delegationOrder(state(TASKS), TASKS, failed, label, "c6"), ["c6", "c5", "c4", "c1", "c3", "c2"]);
    const s = state(TASKS);
    const gone = { ...s, threads: new Map([...s.threads].filter(([id]) => id !== "c5")) };
    assert.deepEqual(delegationOrder(gone, TASKS, VIEW, label, "c6"), ["c6", "c4", "c1", "c3", "c2"]);
  });
});

describe("locate in the conversation", () => {
  test("waits for the conversation, loads older pages until the block is in, then shows it", () => {
    assert.deepEqual(locateStep(undefined, 5), { kind: "wait" });
    assert.deepEqual(locateStep({ status: "loading" }, 5), { kind: "wait" });
    assert.deepEqual(locateStep(ready(300, true), 5), { kind: "loadOlder" });
    assert.deepEqual(locateStep(ready(300, true, { loadingOlder: true }), 5), { kind: "wait" });
    assert.deepEqual(locateStep(ready(200, true), 200), { kind: "show" });
    // The oldest page: whatever is not in it is not there at all.
    assert.deepEqual(locateStep(ready(40, false), 5), { kind: "show" });
    assert.deepEqual(locateStep(ready(null, false), 5), { kind: "show" });
  });

  test("a failure stops it with the error, and says what a retry would do", () => {
    assert.deepEqual(locateStep({ status: "failed", error: "boom", forbidden: false }, 5), {
      kind: "failed",
      error: "boom",
      retry: "history",
    });
    assert.deepEqual(locateStep({ status: "failed", error: "no", forbidden: true }, 5), {
      kind: "failed",
      error: "no",
      retry: null,
    });
    assert.deepEqual(locateStep(ready(300, true, { olderError: "timeout" }), 5), {
      kind: "failed",
      error: "timeout",
      retry: "older",
    });
  });

  test("handles detached windows with hasNewer in both directions and reports newer errors", () => {
    assert.deepEqual(locateStep(detachedReady(100, 200), 150), { kind: "show" });
    assert.deepEqual(locateStep(detachedReady(100, 200), 50), { kind: "loadOlder" });
    assert.deepEqual(locateStep(detachedReady(100, 200), 250), { kind: "loadNewer" });
    assert.deepEqual(locateStep(detachedReady(100, 200, { loadingNewer: true }), 250), { kind: "wait" });
    assert.deepEqual(locateStep(detachedReady(100, 200, { loadingNewer: true }), 50), { kind: "wait" });
    assert.deepEqual(locateStep(detachedReady(100, 200, { newerError: "net" }), 250), {
      kind: "failed",
      error: "net",
      retry: "older",
    });
    // Beginning of thread (`hasMore: false`, `hasNewer: true`): older target shows (notFound), newer target loads newer.
    assert.deepEqual(locateStep(detachedReady(10, 100, { hasMore: false }), 5), { kind: "show" });
    assert.deepEqual(locateStep(detachedReady(10, 100, { hasMore: false }), 250), { kind: "loadNewer" });
  });
});

describe("taskElapsedMs and childWasMade with paused workMs", () => {
  test("accumulates workMs across pause/resume and retains elapsed time when paused or cancelled", () => {
    // Pending before first run: no timer.
    assert.equal(
      taskElapsedMs(task(1, "p", "A", { status: "pending_approval", startedAt: null, workMs: 0 }), 5000),
      null,
    );
    // Running first segment: 2s elapsed.
    assert.equal(taskElapsedMs(task(1, "p", "A", { status: "running", startedAt: 1000, workMs: 0 }), 3000), 2000);
    // Paused waiting on subtask (`startedAt: null`, `workMs: 2000`): keeps showing 2s instead of hiding.
    assert.equal(taskElapsedMs(task(1, "p", "A", { status: "running", startedAt: null, workMs: 2000 }), 99_000), 2000);
    // Woken up after 1h wait: adds only the active segment onto `workMs` (2s + 1s = 3s).
    assert.equal(
      taskElapsedMs(task(1, "p", "A", { status: "running", startedAt: 3_602_000, workMs: 2000 }), 3_603_000),
      3000,
    );
    // Completed after wake-up: reports full `workMs` (3s), not just last segment (`completedAt - startedAt = 1s`).
    assert.equal(
      taskElapsedMs(
        task(1, "p", "A", { status: "completed", startedAt: 3_602_000, completedAt: 3_603_000, workMs: 3000 }),
        3_605_000,
      ),
      3000,
    );
    // Cancelled while paused (`startedAt: null`, `workMs: 2000`): retains 2s and still knows child was made.
    const pausedCancel = task(1, "p", "A", {
      status: "cancelled",
      generation: 2,
      startedAt: null,
      completedAt: 3_602_500,
      workMs: 2000,
    });
    assert.equal(taskElapsedMs(pausedCancel, 3_605_000), 2000);
    assert.equal(childWasMade(pausedCancel), true);
    // Instant 0ms completion falls back to `completedAt - startedAt` (0).
    assert.equal(
      taskElapsedMs(task(1, "p", "A", { status: "completed", startedAt: 1000, completedAt: 1000, workMs: 0 }), 2000),
      0,
    );
  });
});

test("deleted child summaries keep the actual inherited, isolated or cross-project workspace", () => {
  const parent = thread("parent", { projectId: "p", workspaceId: "inherited" });
  const inherited = { ...workspace, id: "inherited", path: "/inherited", kind: "worktree" as const };
  const isolated = { ...inherited, id: "isolated", path: "/isolated" };
  const workspaces = new Map([
    [workspace.id, workspace],
    [inherited.id, inherited],
    [isolated.id, isolated],
  ]);
  const current = {
    ...state([], [parent]),
    workspaces,
    projects: new Map([["p", { id: "p", name: "P", createdAt: 0, defaultWorkspaceId: "w" }]]),
  };
  const shared = task(1, "parent", "wave", { projectId: "p" });
  const explicit = { ...shared, workspaceMode: "worktree" as const, workspaceId: isolated.id };
  assert.equal(taskSummaryBinding(current, shared).folder, "/inherited");
  assert.equal(taskSummaryBinding(current, explicit).folder, "/isolated");
  assert.deepEqual(taskSummaryBinding(current, explicit), {
    threadId: undefined,
    folder: "/isolated",
    workspacePath: "/isolated",
    assetWorkspaceId: "isolated",
    recordedOnly: false,
  });
  const removed = {
    ...current,
    workspaces: new Map([[isolated.id, { ...isolated, deliveryState: "removed" as const }]]),
  };
  assert.deepEqual(taskSummaryBinding(removed, explicit), {
    threadId: undefined,
    folder: null,
    workspacePath: "/isolated",
    assetWorkspaceId: "isolated",
    recordedOnly: true,
  });
  workspaces.delete(isolated.id);
  assert.equal(taskSummaryBinding(current, explicit).folder, null);
  const cross = { ...current, threads: new Map([[parent.id, { ...parent, projectId: "elsewhere" }]]) };
  assert.equal(taskSummaryBinding(cross, shared).folder, "/p");
});

test("taskErrorProvider prefers failed result turn provider, then live child thread provider, then initial target", () => {
  const t = task(1, "parent", "wave", { target: CODEX, resultTurnId: "turn-2" });
  assert.equal(taskErrorProvider(t, "codex", "antigravity"), "antigravity");
  assert.equal(taskErrorProvider(t, "antigravity", undefined), "antigravity");
  assert.equal(taskErrorProvider(t, undefined, undefined), "codex");
});

test("Stage 1.2b (S2): taskSummaryOwner isolates delegation summary OpenUI block state per task & generation under requesterThreadId", () => {
  const t1g1 = task(1, "req-1", "wave", { generation: 1 });
  const t1g2 = task(1, "req-1", "wave", { generation: 2 });
  const t2g1 = task(2, "req-1", "wave", { generation: 1 });

  const k1 = openUiBlockStateKey(t1g1.requesterThreadId, taskSummaryOwner(t1g1), "openuiFence", 0);
  const k2 = openUiBlockStateKey(t1g2.requesterThreadId, taskSummaryOwner(t1g2), "openuiFence", 0);
  const k3 = openUiBlockStateKey(t2g1.requesterThreadId, taskSummaryOwner(t2g1), "openuiFence", 0);
  assert.ok(k1 && k2 && k3);
  assert.notEqual(k1, k2);
  assert.notEqual(k1, k3);

  const store = createOpenUiBlockStateStore({ maxEntries: 8 });
  store.set(k1, JSON.stringify({ tab: "a" }));
  store.set(k2, JSON.stringify({ tab: "b" }));
  store.set(k3, JSON.stringify({ tab: "c" }));
  assert.equal(store.size(), 3);
  assert.equal(store.deleteThread("req-1"), 3);
  assert.equal(store.size(), 0);
});
