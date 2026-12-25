import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Project, Thread, ThreadGroup, Turn } from "@suco/protocol";
import { EMPTY_STATE, type OrchestrationState } from "./orchestrationState.ts";
import {
  buildSidebarDragIndex,
  canAcceptSidebarDrop,
  createSidebarDragController,
  dragPayloadForRow,
  IDLE_DRAG_VIEW,
  isRowDimmedByDrag,
  parseSidebarDragPayload,
  resolveSidebarDrop,
  sameSidebarDragPayload,
  type SidebarDragViewState,
} from "./sidebarDrag.ts";
import { buildSidebar, containerThreadIds, groupKey, NO_PROJECT_GROUP } from "./sidebarModel.ts";
import {
  EMPTY_SIDEBAR_ORDER,
  type SidebarOrder,
  type SidebarOrderStore,
  withGroupOrder,
  withProjectOrder,
  withThreadOrder,
} from "./sidebarOrder.ts";
import { thread } from "./testFixtures.ts";

const project = (id: string, createdAt: number): Project => ({
  id,
  name: id,
  defaultWorkspaceId: id,
  createdAt,
});

const group = (id: string, createdAt: number): ThreadGroup => ({
  id,
  name: id,
  createdAt,
  updatedAt: createdAt,
});

const childThread = (id: string, parent: Thread, createdAt: number): Thread =>
  thread(id, {
    parentThreadId: parent.id,
    rootThreadId: parent.rootThreadId,
    depth: parent.depth + 1,
    origin: "user",
    projectId: parent.projectId,
    createdAt,
  });

function makeState(projects: Project[], groups: ThreadGroup[], threads: Thread[]): OrchestrationState {
  return {
    ...EMPTY_STATE,
    projects: new Map(projects.map((p) => [p.id, p])),
    groups: new Map(groups.map((g) => [g.id, g])),
    threads: new Map(threads.map((t) => [t.id, t])),
  };
}

const drainMicrotasks = () => Promise.resolve();

function runKeepVisibleScenario(opts: {
  ids: string[];
  selectedId?: string | null;
  runningIds?: string[];
  initialLimit: number;
  dragId: string;
  dropRowKey: string;
  dropY: number;
}) {
  const threads = opts.ids.map((id, i) => thread(id, { projectId: "p1", createdAt: 100 - i }));
  const baseState = makeState([project("p1", 1)], [], threads);
  const state: OrchestrationState = {
    ...baseState,
    activeTurns: new Map(
      (opts.runningIds ?? []).map((id) => [
        id,
        {
          id: `turn-${id}`,
          threadId: id,
          taskId: null,
          requestedBy: "user",
          generation: null,
          interruptRequestedAt: null,
          guest: null,
        } as Turn,
      ]),
    ),
  };

  const limits = new Map<string, number>([["p1", opts.initialLimit]]);
  let order: SidebarOrder = EMPTY_SIDEBAR_ORDER;
  const store: SidebarOrderStore = {
    read: () => order,
    reorderProjects: (ids) => {
      order = withProjectOrder(order, ids);
    },
    reorderGroups: (ids) => {
      order = withGroupOrder(order, ids);
    },
    reorderThreads: (key, ids) => {
      order = withThreadOrder(order, key, ids);
    },
  };

  const buildVisible = () =>
    buildSidebar(state, {
      limits,
      selectedId: opts.selectedId ?? null,
      collapsedGroups: new Set(),
      expandedThreads: new Set(),
      mode: "grouped",
      order,
    });

  const initialRows = buildVisible();
  const index = buildSidebarDragIndex(initialRows);
  const controller = createSidebarDragController({
    getIndex: () => index,
    getAllContainerThreadIds: (containerKey) =>
      containerThreadIds(state, containerKey, { mode: "grouped", order: store.read() }),
    getContainerPageLimit: (key) => limits.get(key) ?? opts.initialLimit,
    ensureContainerPageLimit: (key, minLimit) => {
      if ((limits.get(key) ?? opts.initialLimit) < minLimit) limits.set(key, minLimit);
    },
    orderStore: store,
    onStateChange: () => {},
  });

  const payload = { kind: "thread" as const, threadId: opts.dragId, containerKey: "p1" };
  controller.dropOnRow(opts.dropRowKey, payload, opts.dropY, 32);

  const finalRows = buildVisible();
  const visibleIds = finalRows.filter((r) => r.kind === "thread").map((r) => r.thread.id);
  const hasMore = finalRows.some((r) => r.kind === "more");
  return { visibleIds, hasMore, limit: limits.get("p1"), persisted: order.threads.p1 };
}

function makeFixture() {
  const parent = thread("t-parent", { projectId: "p1", createdAt: 20 });
  const c1 = childThread("t-c1", parent, 21);
  const c2 = childThread("t-c2", parent, 22);
  const state = makeState(
    [project("p1", 1), project("p2", 2), project("p3", 3)],
    [group("g1", 1), group("g2", 2)],
    [
      thread("t-pin", { projectId: "p1", pinnedAt: 100, createdAt: 100 }),
      thread("t-g1-a", { projectId: "p1", groupId: "g1", createdAt: 40 }),
      thread("t-g1-b", { projectId: "p2", groupId: "g1", createdAt: 30 }),
      thread("t-g2-a", { projectId: "p1", groupId: "g2", createdAt: 25 }),
      thread("t-top", { projectId: "p1", createdAt: 30 }),
      parent,
      c1,
      c2,
      thread("t-bot", { projectId: "p1", createdAt: 10 }),
      ...Array.from({ length: 12 }, (_, i) => thread(`p2-t${i}`, { projectId: "p2", createdAt: 100 - i })),
      thread("t-loose-1", { projectId: null, createdAt: 15 }),
      thread("t-loose-2", { projectId: null, createdAt: 10 }),
    ],
  );
  const all = buildSidebar(state, {
    collapsedGroups: new Set(["p3"]),
    expandedThreads: new Set(["t-parent"]),
    mode: "grouped",
  });
  let end = 0;
  if (all[0]?.kind === "pinnedHeader") {
    end = 1;
    while (all[end]?.kind === "thread") end++;
  }
  const rows = all.slice(end);
  const index = buildSidebarDragIndex(rows);
  return { state, rows, index };
}

describe("sidebarDrag", () => {
  test("validates drag payloads and blocks child, pinned, no-project, empty, more, and renaming rows", () => {
    assert.deepEqual(parseSidebarDragPayload({ kind: "project", projectId: "p1" }), {
      kind: "project",
      projectId: "p1",
    });
    assert.equal(parseSidebarDragPayload({ kind: "project", projectId: "" }), null);
    assert.equal(parseSidebarDragPayload({ kind: "thread", threadId: "t1" }), null);
    assert.equal(parseSidebarDragPayload("not-an-object"), null);

    const { rows, index } = makeFixture();
    const byKey = new Map(rows.map((r) => [r.key, r]));

    assert.deepEqual(dragPayloadForRow(index, byKey.get("header:p1")!, null), {
      kind: "project",
      projectId: "p1",
    });
    assert.deepEqual(dragPayloadForRow(index, byKey.get("header:group:g1")!, null), {
      kind: "group",
      groupId: "g1",
    });
    assert.deepEqual(dragPayloadForRow(index, byKey.get("thread:t-top")!, null), {
      kind: "thread",
      threadId: "t-top",
      containerKey: "p1",
    });
    // Non-draggable rows
    assert.equal(dragPayloadForRow(index, byKey.get("thread:t-c1")!, null), undefined);
    assert.equal(dragPayloadForRow(index, byKey.get("thread:t-top")!, "t-top"), undefined);
    assert.equal(dragPayloadForRow(index, byKey.get(`header:${NO_PROJECT_GROUP}`)!, null), undefined);
    assert.equal(dragPayloadForRow(index, byKey.get("more:p2")!, null), undefined);
    // Threads inside no-project ARE draggable
    assert.deepEqual(dragPayloadForRow(index, byKey.get("thread:t-loose-1")!, null), {
      kind: "thread",
      threadId: "t-loose-1",
      containerKey: NO_PROJECT_GROUP,
    });
  });

  test("resolves project block drops across expanded rows with adjacent deadzones and no-project guard", () => {
    const { index } = makeFixture();
    const dragP1 = { kind: "project" as const, projectId: "p1" };

    // Cannot drop projects onto groups or no-project
    assert.equal(canAcceptSidebarDrop(index, "header:group:g1", dragP1), false);
    assert.equal(canAcceptSidebarDrop(index, `header:${NO_PROJECT_GROUP}`, dragP1), false);
    assert.equal(canAcceptSidebarDrop(index, "thread:t-loose-1", dragP1), false);
    assert.equal(canAcceptSidebarDrop(index, "header:p2", dragP1), true);
    assert.equal(canAcceptSidebarDrop(index, "thread:p2-t0", dragP1), true);

    // Self block is a no-op
    assert.equal(resolveSidebarDrop(index, "header:p1", dragP1, 20, 32), null);
    assert.equal(resolveSidebarDrop(index, "thread:t-top", dragP1, 20, 32), null);

    // Adjacent below (p2): top 20% of header is deadzone, past that targets after p2, canonicalized onto header:p3
    assert.equal(resolveSidebarDrop(index, "header:p2", dragP1, 2, 32), null);
    assert.deepEqual(resolveSidebarDrop(index, "header:p2", dragP1, 16, 32), {
      kind: "project",
      targetId: "p2",
      side: "after",
      lineRowKey: "header:p3",
      lineEdge: "before",
      isSectionEdge: true,
    });
    assert.deepEqual(resolveSidebarDrop(index, "thread:p2-t3", dragP1, 10, 32), {
      kind: "project",
      targetId: "p2",
      side: "after",
      lineRowKey: "header:p3",
      lineEdge: "before",
      isSectionEdge: true,
    });

    // Non-adjacent collapsed p3: top half -> before header:p3 (exact same visual anchor as after p2!),
    // bottom half -> after p3, canonicalized onto header:no-project so the line sits centered in the gap.
    const beforeP3 = resolveSidebarDrop(index, "header:p3", dragP1, 5, 32);
    assert.deepEqual(beforeP3, {
      kind: "project",
      targetId: "p3",
      side: "before",
      lineRowKey: "header:p3",
      lineEdge: "before",
      isSectionEdge: true,
    });
    const afterP2 = resolveSidebarDrop(index, "more:p2", dragP1, 20, 32);
    assert.equal(afterP2?.lineRowKey, beforeP3?.lineRowKey);
    assert.equal(afterP2?.lineEdge, beforeP3?.lineEdge);

    assert.deepEqual(resolveSidebarDrop(index, "header:p3", dragP1, 28, 32), {
      kind: "project",
      targetId: "p3",
      side: "after",
      lineRowKey: `header:${NO_PROJECT_GROUP}`,
      lineEdge: "before",
      isSectionEdge: true,
    });

    // Dragging p3 over bottom of p1 vs top of p2 resolves to the exact same visual anchor (no double-snap offset)
    const dragP3 = { kind: "project" as const, projectId: "p3" };
    const afterP1 = resolveSidebarDrop(index, "thread:t-bot", dragP3, 28, 32);
    const beforeP2 = resolveSidebarDrop(index, "header:p2", dragP3, 4, 32);
    assert.equal(afterP1?.lineRowKey, "header:p2");
    assert.equal(afterP1?.lineEdge, "before");
    assert.equal(beforeP2?.lineRowKey, "header:p2");
    assert.equal(beforeP2?.lineEdge, "before");

    // When no following section exists at the bottom of the list, `after` falls back to the last row's bottom edge
    const tailOnlyState = makeState([project("p1", 1), project("p2", 2)], [], []);
    const tailIndex = buildSidebarDragIndex(
      buildSidebar(tailOnlyState, { collapsedGroups: new Set(), expandedThreads: new Set(), mode: "grouped" }),
    );
    assert.deepEqual(resolveSidebarDrop(tailIndex, "empty:p2", dragP1, 28, 32), {
      kind: "project",
      targetId: "p2",
      side: "after",
      lineRowKey: "empty:p2",
      lineEdge: "after",
      isSectionEdge: true,
    });

    // Adjacent above (dragging p2 over p1): bottom 20% of p1's last row is deadzone; above targets before header:p1
    const dragP2 = { kind: "project" as const, projectId: "p2" };
    assert.equal(resolveSidebarDrop(index, "thread:t-bot", dragP2, 30, 32), null);
    assert.deepEqual(resolveSidebarDrop(index, "thread:t-bot", dragP2, 10, 32), {
      kind: "project",
      targetId: "p1",
      side: "before",
      lineRowKey: "header:p1",
      lineEdge: "before",
      isSectionEdge: true,
    });
  });

  test("resolves thread drops within same container, keeping expanded parent-child clusters intact", () => {
    const { index } = makeFixture();
    const dragTop = { kind: "thread" as const, threadId: "t-top", containerKey: "p1" };
    const dragBot = { kind: "thread" as const, threadId: "t-bot", containerKey: "p1" };
    const dragParent = { kind: "thread" as const, threadId: "t-parent", containerKey: "p1" };

    // Cross-container rejected
    assert.equal(canAcceptSidebarDrop(index, "thread:p2-t0", dragTop), false);
    assert.equal(canAcceptSidebarDrop(index, "thread:t-g1-a", dragTop), false);
    assert.equal(resolveSidebarDrop(index, "thread:p2-t0", dragTop, 10, 32), null);

    // Adjacent no-op: t-top before t-parent is already where t-top sits
    assert.equal(resolveSidebarDrop(index, "thread:t-parent", dragTop, 5, 46), null);

    // Hovering bottom half of expanded parent OR any of its child rows snaps after the cluster,
    // canonicalized onto the next top-level thread's `before` edge (same anchor as hovering top half of t-bot)
    assert.deepEqual(resolveSidebarDrop(index, "thread:t-parent", dragTop, 35, 46), {
      kind: "thread",
      targetId: "t-parent",
      side: "after",
      containerKey: "p1",
      lineRowKey: "thread:t-bot",
      lineEdge: "before",
      isSectionEdge: false,
    });
    assert.deepEqual(resolveSidebarDrop(index, "thread:t-c1", dragTop, 5, 42), {
      kind: "thread",
      targetId: "t-parent",
      side: "after",
      containerKey: "p1",
      lineRowKey: "thread:t-bot",
      lineEdge: "before",
      isSectionEdge: false,
    });
    assert.deepEqual(resolveSidebarDrop(index, "thread:t-bot", dragTop, 4, 32), {
      kind: "thread",
      targetId: "t-bot",
      side: "before",
      containerKey: "p1",
      lineRowKey: "thread:t-bot",
      lineEdge: "before",
      isSectionEdge: false,
    });
    // Dropping after the very last thread in a non-paginated container uses its bottom edge
    assert.deepEqual(resolveSidebarDrop(index, "thread:t-bot", dragTop, 28, 32), {
      kind: "thread",
      targetId: "t-bot",
      side: "after",
      containerKey: "p1",
      lineRowKey: "thread:t-bot",
      lineEdge: "after",
      isSectionEdge: false,
    });

    // t-bot is already immediately after t-parent's cluster -> hovering t-c1/t-c2 is a no-op
    assert.equal(resolveSidebarDrop(index, "thread:t-c1", dragBot, 10, 42), null);
    assert.equal(resolveSidebarDrop(index, "thread:t-c2", dragBot, 10, 42), null);

    // Dragging t-bot onto p1's header targets top (before t-top)
    assert.deepEqual(resolveSidebarDrop(index, "header:p1", dragBot, 16, 32), {
      kind: "thread",
      targetId: "t-top",
      side: "before",
      containerKey: "p1",
      lineRowKey: "thread:t-top",
      lineEdge: "before",
      isSectionEdge: false,
    });
    // Dragging already-first t-top onto header is a no-op
    assert.equal(resolveSidebarDrop(index, "header:p1", dragTop, 16, 32), null);

    // Hovering own children while dragging t-parent is a no-op
    assert.equal(resolveSidebarDrop(index, "thread:t-c1", dragParent, 10, 42), null);

    // Hovering "more:p2" while dragging p2-t0 targets after p2-t9 (canonicalized onto more:p2's top seam)
    const dragP2First = { kind: "thread" as const, threadId: "p2-t0", containerKey: "p2" };
    assert.deepEqual(resolveSidebarDrop(index, "more:p2", dragP2First, 12, 32), {
      kind: "thread",
      targetId: "p2-t9",
      side: "after",
      containerKey: "p2",
      lineRowKey: "more:p2",
      lineEdge: "before",
      isSectionEdge: false,
    });
  });

  test("dims entire dragged project, group, or parent-child cluster", () => {
    const { index } = makeFixture();
    const dragP1 = { kind: "project" as const, projectId: "p1" };
    assert.equal(isRowDimmedByDrag(index, "header:p1", dragP1), true);
    assert.equal(isRowDimmedByDrag(index, "thread:t-top", dragP1), true);
    assert.equal(isRowDimmedByDrag(index, "thread:t-c2", dragP1), true);
    assert.equal(isRowDimmedByDrag(index, "header:p2", dragP1), false);

    const dragParent = { kind: "thread" as const, threadId: "t-parent", containerKey: "p1" };
    assert.equal(isRowDimmedByDrag(index, "thread:t-parent", dragParent), true);
    assert.equal(isRowDimmedByDrag(index, "thread:t-c1", dragParent), true);
    assert.equal(isRowDimmedByDrag(index, "thread:t-c2", dragParent), true);
    assert.equal(isRowDimmedByDrag(index, "thread:t-top", dragParent), false);
  });

  test("controller survives per-event microtask drain (NSH run_jobs), cancels pending leave, and preserves hidden paginated threads", async () => {
    const { state, index } = makeFixture();
    let order: SidebarOrder = EMPTY_SIDEBAR_ORDER;
    const store: SidebarOrderStore = {
      read: () => order,
      reorderProjects: (ids) => {
        order = withProjectOrder(order, ids);
      },
      reorderGroups: (ids) => {
        order = withGroupOrder(order, ids);
      },
      reorderThreads: (key, ids) => {
        order = withThreadOrder(order, key, ids);
      },
    };

    const viewHistory: SidebarDragViewState[] = [];
    const committedKeys: string[] = [];
    const pendingMacrotasks = new Set<() => void>();
    const flushMacrotasks = () => {
      const tasks = Array.from(pendingMacrotasks);
      pendingMacrotasks.clear();
      for (const fn of tasks) fn();
    };

    const controller = createSidebarDragController({
      getIndex: () => index,
      getAllContainerThreadIds: (containerKey) =>
        containerThreadIds(state, containerKey, { mode: "grouped", order: store.read() }),
      orderStore: store,
      onStateChange: (next) => viewHistory.push(next),
      onBeforeCommit: (key) => committedKeys.push(key),
      scheduleLeave: (fn) => {
        pendingMacrotasks.add(fn);
        return () => pendingMacrotasks.delete(fn);
      },
    });

    const dragP2First = { kind: "thread" as const, threadId: "p2-t0", containerKey: "p2" };
    controller.enterRow("thread:p2-t0", dragP2First);
    await drainMicrotasks();
    controller.leaveRow();
    // Simulate NSH's `dispatch_event()` draining all JS microtasks immediately after `DragLeave`:
    // active drag state must NOT flicker to IDLE before `DragEnter(next)` runs.
    await drainMicrotasks();
    assert.equal(viewHistory.at(-1)?.active?.kind, "thread");
    assert.equal(pendingMacrotasks.size, 1);

    controller.enterRow("more:p2", dragP2First);
    await drainMicrotasks();
    // `enterRow` actively cancelled the pending leave macrotask.
    assert.equal(pendingMacrotasks.size, 0);

    controller.overRow("more:p2", dragP2First, 10, 32);
    await drainMicrotasks();
    flushMacrotasks();

    assert.equal(
      viewHistory.some((s) => s.active === null),
      false,
    );
    assert.equal(viewHistory.at(-1)?.plan?.targetId, "p2-t9");

    // Dropping on "more:p2" saves all 12 ids so hidden p2-t10 & p2-t11 stay at the tail, not unlisted at head
    controller.dropOnRow("more:p2", dragP2First, 10, 32);
    assert.deepEqual(committedKeys, ["thread:p2-t0"]);
    assert.deepEqual(order.threads.p2, [
      "p2-t1",
      "p2-t2",
      "p2-t3",
      "p2-t4",
      "p2-t5",
      "p2-t6",
      "p2-t7",
      "p2-t8",
      "p2-t9",
      "p2-t0",
      "p2-t10",
      "p2-t11",
    ]);
    assert.deepEqual(viewHistory.at(-1), IDLE_DRAG_VIEW);

    // Simulating Escape / leaving sidebar: macrotask fires with no subsequent enter and resets cleanly
    const dragG1 = { kind: "group" as const, groupId: "g1" };
    controller.enterSurface(dragG1);
    assert.deepEqual(viewHistory.at(-1), { active: dragG1, plan: null });
    controller.leaveSurface();
    assert.equal(pendingMacrotasks.size, 1);
    flushMacrotasks();
    assert.deepEqual(viewHistory.at(-1), IDLE_DRAG_VIEW);

    // reset() cancels any pending leave macrotask immediately
    controller.enterSurface(dragG1);
    controller.leaveSurface();
    assert.equal(pendingMacrotasks.size, 1);
    controller.reset();
    assert.equal(pendingMacrotasks.size, 0);
    assert.deepEqual(viewHistory.at(-1), IDLE_DRAG_VIEW);

    // Dropping on fallback surface does not commit
    controller.enterSurface(dragG1);
    controller.dropOnSurface();
    assert.deepEqual(order.groups, []);
    assert.equal(committedKeys.length, 1);

    // Group reorder commits via orderStore
    controller.dropOnRow("header:group:g2", dragG1, 20, 32);
    assert.deepEqual(order.groups, ["g2", "g1"]);
    assert.deepEqual(committedKeys, ["thread:p2-t0", `header:${groupKey("g1")}`]);

    // Shared payload equality helper covers null/undefined and value checks
    assert.equal(sameSidebarDragPayload(undefined, undefined), true);
    assert.equal(sameSidebarDragPayload(null, undefined), false);
    assert.equal(sameSidebarDragPayload(dragG1, { kind: "group", groupId: "g1" }), true);
    assert.equal(sameSidebarDragPayload(dragG1, { kind: "group", groupId: "g2" }), false);
  });

  test("paginated keepVisible drag keeps dragged and previously visible threads on screen without leaking hidden rows", () => {
    // 1. Selected old session E past limit=3: dragging A onto "more:p1" keeps A visible and D,F hidden
    const s1 = runKeepVisibleScenario({
      ids: ["A", "B", "C", "D", "E", "F"],
      selectedId: "E",
      initialLimit: 3,
      dragId: "A",
      dropRowKey: "more:p1",
      dropY: 16,
    });
    assert.deepEqual(s1.visibleIds, ["B", "C", "E", "A"]);
    assert.equal(s1.hasMore, true);
    assert.equal(s1.limit, 4);
    assert.deepEqual(s1.persisted, ["B", "C", "E", "A", "D", "F"]);

    // 2. Running old session E past limit=3: dragging E before A keeps C visible and D,F hidden
    const s2 = runKeepVisibleScenario({
      ids: ["A", "B", "C", "D", "E", "F"],
      runningIds: ["E"],
      initialLimit: 3,
      dragId: "E",
      dropRowKey: "thread:A",
      dropY: 4,
    });
    assert.deepEqual(s2.visibleIds, ["E", "A", "B", "C"]);
    assert.equal(s2.hasMore, true);
    assert.equal(s2.limit, 4);
    assert.deepEqual(s2.persisted, ["E", "A", "B", "C", "D", "F"]);

    // 3. Boundary case: selected D sits right at index === limit (3) with E hidden; dragging D before A keeps C visible
    const s3 = runKeepVisibleScenario({
      ids: ["A", "B", "C", "D", "E"],
      selectedId: "D",
      initialLimit: 3,
      dragId: "D",
      dropRowKey: "thread:A",
      dropY: 4,
    });
    assert.deepEqual(s3.visibleIds, ["D", "A", "B", "C"]);
    assert.equal(s3.hasMore, true);
    assert.equal(s3.limit, 4);
    assert.deepEqual(s3.persisted, ["D", "A", "B", "C", "E"]);

    // 4. Regular drag within first page [A, B, C] while E is selected: E stays untouched at index 4, limit stays 3
    const s4 = runKeepVisibleScenario({
      ids: ["A", "B", "C", "D", "E", "F"],
      selectedId: "E",
      initialLimit: 3,
      dragId: "A",
      dropRowKey: "thread:B",
      dropY: 28,
    });
    assert.deepEqual(s4.visibleIds, ["B", "A", "C", "E"]);
    assert.equal(s4.hasMore, true);
    assert.equal(s4.limit, 3);
    assert.deepEqual(s4.persisted, ["B", "A", "C", "D", "E", "F"]);
  });
});
