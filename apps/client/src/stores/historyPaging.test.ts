import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item, ThreadHistory, Turn } from "@suco/protocol";
import { fromHistory, orderedEntries } from "./conversation.ts";
import { buildRows } from "./messageRows.ts";
import {
  createHistoryBoundary,
  didHistoryAdvance,
  historyBurstLimit,
  historyPrefetchThreshold,
  historyStep,
  needsEmptyHistoryRecovery,
  needsForcedAnchorRestore,
} from "./historyPaging.ts";
import { checkHistoryProgress, createHistoryLoader, STALLED_HISTORY } from "./historyLoader.ts";

const full = { top: 300, viewport: 600, content: 900 };
const short = { top: 0, viewport: 600, content: 135 };

test("opening fills short screens across all pressure tiers and stops once content exceeds viewport", () => {
  assert.equal(historyStep("opening", 0, full, "normal"), "stop");
  assert.equal(historyStep("opening", 0, full, "high"), "stop");
  assert.equal(historyStep("opening", 0, full, "critical"), "stop");
  for (const pressure of ["normal", "high", "deep", "critical"] as const) {
    assert.equal(historyStep("opening", 0, short, pressure), "load");
    assert.equal(historyStep("opening", 2, short, pressure), "load");
    assert.equal(historyStep("opening", 3, short, pressure), "pause");
  }
  assert.equal(historyStep("opening", 0, { ...short, viewport: 0 }, "normal"), "wait");
});

test("pressure only tightens prefetch distance and burst size without blocking edge scrolling", () => {
  assert.equal(historyPrefetchThreshold(600, "normal"), 600);
  assert.equal(historyPrefetchThreshold(600, "high"), 240);
  assert.equal(historyPrefetchThreshold(600, "deep"), 240);
  assert.equal(historyPrefetchThreshold(600, "critical"), 1);

  assert.equal(historyBurstLimit("up", "normal"), 3);
  assert.equal(historyBurstLimit("up", "high"), 2);
  assert.equal(historyBurstLimit("up", "critical"), 1);

  // Normal: prefetches 1 full screen ahead.
  assert.equal(historyStep("up", 0, { top: 550, viewport: 600, content: 2000 }, "normal"), "load");
  assert.equal(historyStep("up", 0, { top: 601, viewport: 600, content: 2000 }, "normal"), "wait");
  assert.equal(historyStep("up", 1, { top: 601, viewport: 600, content: 2000 }, "normal"), "stop");

  // High / deep: waits until within tighter prefetch window, caps short-page burst at 2.
  assert.equal(historyStep("up", 0, { top: 300, viewport: 600, content: 2000 }, "high"), "wait");
  assert.equal(historyStep("up", 0, { top: 200, viewport: 600, content: 2000 }, "high"), "load");
  assert.equal(historyStep("up", 2, short, "high"), "pause");

  // Critical: no early prefetch, but reaching the boundary STILL loads automatically (no manual button needed).
  assert.equal(historyStep("up", 0, { top: 50, viewport: 600, content: 2000 }, "critical"), "wait");
  assert.equal(historyStep("up", 0, { top: 1, viewport: 600, content: 2000 }, "critical"), "load");
  assert.equal(historyStep("up", 1, { top: 0, viewport: 600, content: 2000 }, "critical"), "pause");
  assert.equal(historyStep("explicit", 0, short, "critical"), "load");
  assert.equal(historyStep("explicit", 1, short, "critical"), "pause");
});

test("downward paging mirrors upward thresholds using bottom distance", () => {
  const middle = { top: 1000, bottom: 500, viewport: 600, content: 2100 };
  assert.equal(historyStep("down", 0, middle, "normal"), "load");
  assert.equal(historyStep("down", 0, { ...middle, bottom: 601 }, "normal"), "wait");
  assert.equal(historyStep("down", 1, { ...middle, bottom: 601 }, "normal"), "stop");
  assert.equal(historyStep("down", 0, { ...middle, bottom: 300 }, "high"), "wait");
  assert.equal(historyStep("down", 0, { ...middle, bottom: 200 }, "high"), "load");
  assert.equal(historyStep("down", 0, { ...middle, bottom: 20 }, "critical"), "wait");
  assert.equal(historyStep("down", 0, { ...middle, bottom: 1 }, "critical"), "load");
  assert.equal(historyStep("down", 1, { ...middle, bottom: 0 }, "critical"), "pause");
});

test("didHistoryAdvance checks strict cursor progress in both directions", () => {
  assert.equal(didHistoryAdvance("older", 100, 50, true), true);
  assert.equal(didHistoryAdvance("older", 100, 100, true), false);
  assert.equal(didHistoryAdvance("older", 100, 120, true), false);
  assert.equal(didHistoryAdvance("older", 100, null, true), false);
  assert.equal(didHistoryAdvance("older", 100, 100, false), true);

  assert.equal(didHistoryAdvance("newer", 100, 150, true), true);
  assert.equal(didHistoryAdvance("newer", 100, 100, true), false);
  assert.equal(didHistoryAdvance("newer", 100, 80, true), false);
  assert.equal(didHistoryAdvance("newer", 100, null, true), false);
  assert.equal(didHistoryAdvance("newer", 100, 100, false), true);
});

test("every non-terminal page must supply a strictly older cursor, including an initial empty page", () => {
  for (const [before, oldestOrdinal] of [
    [null, null],
    [20, null],
    [20, 20],
    [20, 21],
  ] as const) {
    assert.throws(
      () => checkHistoryProgress({ hasMore: true, oldestOrdinal }, before),
      (e) => e === STALLED_HISTORY,
    );
  }
  checkHistoryProgress({ hasMore: true, oldestOrdinal: 10 }, 20);
  checkHistoryProgress({ hasMore: false, oldestOrdinal: 20 }, 20);
  checkHistoryProgress({ hasMore: false, oldestOrdinal: null }, null);
});

test("a speculative page without a cursor cannot be promoted as an empty conversation", async () => {
  let reads = 0;
  const published: unknown[] = [];
  const loader = createHistoryLoader(
    async (threadId) => ({ threadId, turns: [], items: [], requests: [], hasMore: ++reads < 3, sequence: 0 }),
    {
      loading() {},
      ready: (_, state) => published.push(state.hasMore),
      failed: (_, error) => published.push(error),
    },
  );
  await loader.load("thread", true);
  assert.deepEqual(published, []);
  await loader.load("thread");
  assert.deepEqual(published, [STALLED_HISTORY]);
  await loader.load("thread");
  assert.deepEqual(published, [STALLED_HISTORY, false]);
});

test("rollback can recover with stale native geometry, but a trim or another empty page cannot restart the budget", () => {
  assert.ok(needsEmptyHistoryRecovery(501, 501));
  assert.ok(!needsEmptyHistoryRecovery(501, 550));
  assert.ok(!needsEmptyHistoryRecovery(null, 401));
  const empty = { ...full, empty: true, top: 1320, content: 2000 };
  assert.equal(historyStep("opening", 0, empty, "normal"), "load");
  assert.equal(historyStep("opening", 1, { ...empty, content: 0 }, "normal"), "load");
  assert.equal(historyStep("opening", 3, empty, "normal"), "pause");
  // Opening recovery works under critical pressure too (bounded at 3 pages).
  assert.equal(historyStep("opening", 0, empty, "critical"), "load");
  assert.equal(historyStep("opening", 3, empty, "critical"), "pause");
});

test("M2: needsForcedAnchorRestore distinguishes single-end native compensation from head-trim and two-sided mutations", () => {
  // Single-end prepend (`oldest` decreased, `newest` unchanged): NSH native compensation handles it.
  assert.equal(needsForcedAnchorRestore({ oldest: 100, newest: 200 }, { oldest: 50, newest: 200 }), false);
  // Single-end append (`oldest` unchanged, `newest` increased): NSH native compensation handles it.
  assert.equal(needsForcedAnchorRestore({ oldest: 100, newest: 200 }, { oldest: 100, newest: 250 }), false);
  // Head trim (`oldest` moved forward during loadNewer or settled trim): MUST force exact anchor restoration.
  assert.equal(needsForcedAnchorRestore({ oldest: 100, newest: 200 }, { oldest: 150, newest: 250 }), true);
  assert.equal(needsForcedAnchorRestore({ oldest: 100, newest: 200 }, { oldest: 150, newest: 200 }), true);
  // Two-sided mutation (prepend older + trim newer tail): `<List>` splice is unavailable, MUST force restore.
  assert.equal(needsForcedAnchorRestore({ oldest: 100, newest: 300 }, { oldest: 50, newest: 220 }), true);
});

const TEST_MODEL = { provider: "claude", model: "m", effort: null, speed: null, ultracode: false } as const;

function makeTurn(id: string, ordinal: number): Turn {
  return {
    id,
    threadId: "t1",
    ordinal,
    status: "completed",
    workspaceId: "w",
    workspaceVersion: 1,
    requestedBy: "user",
    model: TEST_MODEL,
    freshContext: false,
    undoneAt: null,
    handoff: null,
    checklist: null,
    taskId: null,
    generation: null,
    guest: null,
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    createdAt: ordinal,
    startedAt: ordinal,
    completedAt: ordinal + 1,
  };
}

function cmdItem(id: string, turnId: string, ordinal: number): Item {
  return {
    id,
    threadId: "t1",
    turnId,
    ordinal,
    createdAt: ordinal,
    updatedAt: ordinal,
    kind: "tool_call",
    tool: { kind: "command", command: id, cwd: null },
    status: "completed",
    output: "ok",
  } as Item;
}

function userItem(id: string, turnId: string, ordinal: number): Item {
  return {
    id,
    threadId: "t1",
    turnId,
    ordinal,
    createdAt: ordinal,
    updatedAt: ordinal,
    kind: "user_message",
    text: id,
    resources: [],
    origin: "user",
    taskId: null,
    references: [],
  } as Item;
}

function assistantItem(id: string, turnId: string, ordinal: number): Item {
  return {
    id,
    threadId: "t1",
    turnId,
    ordinal,
    createdAt: ordinal,
    updatedAt: ordinal,
    kind: "assistant_message",
    text: id,
  } as Item;
}

test("M2: createHistoryBoundary preserves native compensation on single-end append and restores exact anchor on head trim (including head-trimmed folds and 1-row visible lag)", async () => {
  const t0 = makeTurn("turn-0", 1);
  const t1 = makeTurn("turn-1", 2);
  const makeRows = (items: Item[]) => {
    const page: ThreadHistory = {
      sequence: 1,
      threadId: "t1",
      hasMore: true,
      turns: [t0, t1],
      items,
      requests: [],
    };
    const state = fromHistory(page);
    return buildRows(
      { state, entries: orderedEntries(state), tasks: [], pending: [], clearPending: false, queue: [] },
      [],
    );
  };

  const beforeRows = makeRows([
    userItem("u0", "turn-0", 10),
    assistantItem("m1", "turn-0", 20),
    userItem("u1", "turn-1", 30),
    cmdItem("c1", "turn-1", 31),
    cmdItem("c2", "turn-1", 32),
    assistantItem("m3", "turn-1", 40),
  ]);
  const epIndex = beforeRows.findIndex((r) => r.kind === "episode");
  assert.ok(epIndex >= 1);

  // 1) Pure single-end append (`forceExact: false`) leaves NSH native compensation alone (`null`).
  const boundary1 = createHistoryBoundary();
  boundary1.observe(
    beforeRows,
    { top: 400, viewport: 600, content: 1400 },
    { index: epIndex, key: beforeRows[epIndex]!.key },
    async () => ({ index: epIndex, offset: 18 }),
  );
  await Promise.resolve();
  const appendedRows = makeRows([
    userItem("u0", "turn-0", 10),
    assistantItem("m1", "turn-0", 20),
    userItem("u1", "turn-1", 30),
    cmdItem("c1", "turn-1", 31),
    cmdItem("c2", "turn-1", 32),
    assistantItem("m3", "turn-1", 40),
    assistantItem("m4", "turn-1", 50),
  ]);
  assert.equal(await boundary1.merged(appendedRows, { forceExact: false }), null);

  // 2) Head-trim (`forceExact: true`) drops m1, m2, and c1 (trimming the head of the collapsed episode so only c2 survives)
  //    while appending m4: boundary resolves the surviving episode at index 0 with exact offset 18!
  const boundary2 = createHistoryBoundary();
  boundary2.observe(
    beforeRows,
    { top: 400, viewport: 600, content: 1400 },
    { index: epIndex, key: beforeRows[epIndex]!.key },
    async () => ({ index: epIndex, offset: 18 }),
  );
  await Promise.resolve();
  const headTrimmedRows = makeRows([
    cmdItem("c2", "turn-1", 32),
    assistantItem("m3", "turn-1", 40),
    assistantItem("m4", "turn-1", 50),
  ]);
  assert.deepEqual(await boundary2.merged(headTrimmedRows, { forceExact: true }), { index: 0, offset: 18 });

  // 3) Pre-merge measurement where `onViewableItemsChanged` lagged by 1 row (`visible.index = epIndex - 1`,
  //    `measureScrollPosition` returned `epIndex` BEFORE merge): still restores the exact measured pre-merge row!
  const boundary3 = createHistoryBoundary();
  boundary3.observe(
    beforeRows,
    { top: 400, viewport: 600, content: 1400 },
    { index: epIndex - 1, key: beforeRows[epIndex - 1]!.key },
    async () => ({ index: epIndex, offset: 9 }),
  );
  await Promise.resolve();
  assert.deepEqual(await boundary3.merged(headTrimmedRows, { forceExact: true }), { index: 0, offset: 9 });
});
