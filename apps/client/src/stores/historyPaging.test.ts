import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item, ThreadHistory, Turn } from "@suco/protocol";
import { type ConversationRow, fromHistory, orderedEntries } from "./conversation.ts";
import { buildRows } from "./messageRows.ts";
import {
  canNativeListPreserveRow,
  captureVisibleKeyRebind,
  createHistoryBoundary,
  didHistoryAdvance,
  historyBurstLimit,
  historyPrefetchThreshold,
  historyStep,
  NATIVE_LIST_KEY_DIFF_LIMIT,
  needsEmptyHistoryRecovery,
  resolveVisibleKeyRebind,
} from "./historyPaging.ts";
import { compactHistoryWork } from "./historyWorkRuns.ts";
import {
  pagingTrimLimitsForPressure,
  trimWindowAroundViewport,
  trimWindowForPaging,
  viewportTrimLimitsForPressure,
} from "./historyWindow.ts";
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

function makeRangeRows(startTurn: number, endTurn: number, hasMore = true, hasNewer = false): ConversationRow[] {
  const turns: Turn[] = [];
  const items: Item[] = [];
  for (let i = startTurn; i <= endTurn; i++) {
    const tid = `turn-${i}`;
    turns.push(makeTurn(tid, i));
    items.push(userItem(`u-${i}`, tid, i * 2 - 1), assistantItem(`a-${i}`, tid, i * 2));
  }
  const base = fromHistory({ sequence: 1, threadId: "t1", hasMore, turns, items, requests: [] });
  const state = hasNewer ? { ...base, hasNewer: true } : base;
  return buildRows(
    { state, entries: orderedEntries(state), tasks: [], pending: [], clearPending: false, queue: [] },
    [],
  );
}

function stubRow(key: string): ConversationRow {
  return { kind: "divider", key };
}

test("canNativeListPreserveRow covers single-end, real sliding-window pagination, settled trim, fold key changes, neighbor order, and 4096 boundary", () => {
  // Single-end prepend, append, head trim, tail trim.
  const base = makeRangeRows(10, 20);
  const prepended = makeRangeRows(1, 20, false);
  const appended = makeRangeRows(10, 30);
  const headTrimmed = makeRangeRows(15, 20);
  const tailTrimmed = makeRangeRows(10, 15, true, true);
  assert.equal(canNativeListPreserveRow(base, prepended, "u-10", 0), true);
  assert.equal(canNativeListPreserveRow(base, appended, "u-10", 0), true);
  assert.equal(canNativeListPreserveRow(base, headTrimmed, "u-15", 10), true);
  assert.equal(canNativeListPreserveRow(base, tailTrimmed, "u-10", 0), true);

  // Real sliding-window pagination (both loadOlder + tail trim and loadNewer + head trim) across pressure tiers.
  const turns: Turn[] = [];
  const items: Item[] = [];
  for (let i = 301; i <= 500; i++) {
    const tid = `turn-${i}`;
    turns.push(makeTurn(tid, i));
    items.push(userItem(`u-${i}`, tid, i * 2 - 1), assistantItem(`a-${i}`, tid, i * 2));
  }
  const beforeUp = makeRangeRows(351, 500, true, false);
  const mergedUp = fromHistory({ sequence: 1, threadId: "t1", hasMore: true, turns, items, requests: [] });
  for (const level of ["normal", "high", "critical"] as const) {
    const trimmedUp = trimWindowForPaging(
      mergedUp,
      "older",
      { firstOrdinal: 703, lastOrdinal: 718 },
      pagingTrimLimitsForPressure(level),
    );
    const afterUp = buildRows(
      { state: trimmedUp, entries: orderedEntries(trimmedUp), tasks: [], pending: [], clearPending: false, queue: [] },
      [],
    );
    const beforeIdx = beforeUp.findIndex((r) => r.key === "u-352");
    assert.equal(canNativeListPreserveRow(beforeUp, afterUp, "u-352", beforeIdx), true);
  }

  // Settled two-sided trim preserves surviving visible anchor row natively.
  const settledTrimmed = trimWindowAroundViewport(mergedUp, 801, 820, viewportTrimLimitsForPressure("normal"));
  const beforeSettled = buildRows(
    { state: mergedUp, entries: orderedEntries(mergedUp), tasks: [], pending: [], clearPending: false, queue: [] },
    [],
  );
  const afterSettled = buildRows(
    {
      state: settledTrimmed,
      entries: orderedEntries(settledTrimmed),
      tasks: [],
      pending: [],
      clearPending: false,
      queue: [],
    },
    [],
  );
  const settledIdx = beforeSettled.findIndex((r) => r.key === "u-401");
  assert.equal(canNativeListPreserveRow(beforeSettled, afterSettled, "u-401", settledIdx), true);

  // Missing anchor key or empty lists cannot be preserved natively.
  assert.equal(canNativeListPreserveRow(base, headTrimmed, "u-10", 0), false);
  assert.equal(canNativeListPreserveRow([], base, "u-10"), false);
  assert.equal(canNativeListPreserveRow(base, [], "u-10"), false);

  // Exact NSH 0.11.1 `FULL_KEY_DIFF_LIMIT` (4096) boundary on two-sided diffs.
  const makeStubRange = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => stubRow(`k-${start + i}`));
  const atLimitBefore = makeStubRange(100, NATIVE_LIST_KEY_DIFF_LIMIT);
  const atLimitAfter = makeStubRange(0, NATIVE_LIST_KEY_DIFF_LIMIT);
  assert.equal(canNativeListPreserveRow(atLimitBefore, atLimitAfter, "k-200", 100), true);

  const overInsertedAfter = makeStubRange(0, NATIVE_LIST_KEY_DIFF_LIMIT + 1);
  assert.equal(canNativeListPreserveRow(atLimitBefore, overInsertedAfter, "k-200", 100), false);

  const overRemovedBefore = makeStubRange(100, NATIVE_LIST_KEY_DIFF_LIMIT + 1);
  assert.equal(canNativeListPreserveRow(overRemovedBefore, atLimitAfter, "k-200", 100), false);

  // Rows in an unchanged suffix or prefix remain preserved even when the changed middle exceeds 4096.
  const hugeMidBefore = [...makeStubRange(100, NATIVE_LIST_KEY_DIFF_LIMIT + 10), stubRow("tail-anchor")];
  const hugeMidAfter = [...makeStubRange(0, NATIVE_LIST_KEY_DIFF_LIMIT + 10), stubRow("tail-anchor")];
  assert.equal(canNativeListPreserveRow(hugeMidBefore, hugeMidAfter, "tail-anchor", hugeMidBefore.length - 1), true);

  // Mirror `ListDiff::stayed`: sole surviving row stays anchored, while a row moved past surviving neighbors does not.
  const soleBefore = [stubRow("a"), stubRow("b"), stubRow("c")];
  const soleAfter = [stubRow("x"), stubRow("b"), stubRow("y")];
  assert.equal(canNativeListPreserveRow(soleBefore, soleAfter, "b", 1), true);

  const movedBefore = [stubRow("a"), stubRow("b"), stubRow("c")];
  const movedAfter = [stubRow("x"), stubRow("a"), stubRow("m"), stubRow("b"), stubRow("n"), stubRow("c"), stubRow("y")];
  assert.equal(canNativeListPreserveRow(movedBefore, movedAfter, "b", 1), false);
});

test("createHistoryBoundary skips absolute restore on normal sliding windows and restores folds, short pages, >4096 fallbacks, and guards late measurements", async () => {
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

  // 1) Normal two-sided sliding window (loadOlder + tail trim and loadNewer + head trim) where the visible top row
  //    keeps its key returns `null` so NSH preserves row heights and scroll momentum natively.
  const slideBefore = makeRangeRows(351, 500, true, false);
  const slideAfterUp = makeRangeRows(301, 400, true, true);
  const slideAnchorIdx = slideBefore.findIndex((r) => r.key === "u-352");
  const boundarySlideUp = createHistoryBoundary();
  boundarySlideUp.observe(
    slideBefore,
    { top: 180, viewport: 600, content: 3000 },
    { index: slideAnchorIdx, key: "u-352" },
    async () => ({ index: slideAnchorIdx, offset: 14 }),
  );
  await Promise.resolve();
  assert.equal(await boundarySlideUp.merged(slideAfterUp), null);

  const slideAfterDown = makeRangeRows(351, 450, true, true);
  const downIdx = slideAfterUp.findIndex((r) => r.key === "u-390");
  const boundarySlideDown = createHistoryBoundary();
  boundarySlideDown.observe(
    slideAfterUp,
    { top: 2200, viewport: 600, content: 3000 },
    { index: downIdx, key: "u-390" },
    async () => ({ index: downIdx, offset: 22 }),
  );
  await Promise.resolve();
  assert.equal(await boundarySlideDown.merged(slideAfterDown), null);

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

  // 2) Head-trim drops c1 from a collapsed episode so its synthetic key changes while c2 survives:
  //    even without `forceExact`, boundary restores the surviving episode at index 0 with exact offset 18.
  const boundaryFoldTrim = createHistoryBoundary();
  boundaryFoldTrim.observe(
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
  assert.deepEqual(await boundaryFoldTrim.merged(headTrimmedRows), { index: 0, offset: 18 });

  // 3) Pre-merge measurement where `onViewableItemsChanged` lagged by 1 row (`visible.index = epIndex - 1`,
  //    `measureScrollPosition` returned `epIndex` BEFORE merge): restores when the lagged fold changed key,
  //    and skips restore when the lagged row's key survived natively.
  const boundaryLagFold = createHistoryBoundary();
  boundaryLagFold.observe(
    beforeRows,
    { top: 400, viewport: 600, content: 1400 },
    { index: epIndex - 1, key: beforeRows[epIndex - 1]!.key },
    async () => ({ index: epIndex, offset: 9 }),
  );
  await Promise.resolve();
  assert.deepEqual(await boundaryLagFold.merged(headTrimmedRows), { index: 0, offset: 9 });

  const boundaryLagNative = createHistoryBoundary();
  boundaryLagNative.observe(
    slideBefore,
    { top: 180, viewport: 600, content: 3000 },
    { index: slideAnchorIdx - 1, key: slideBefore[slideAnchorIdx - 1]!.key },
    async () => ({ index: slideAnchorIdx, offset: 9 }),
  );
  await Promise.resolve();
  assert.equal(await boundaryLagNative.merged(slideAfterUp), null);

  // 4) Ultra-short page (`content < viewport`) disables native anchoring via spacer: still restores exact row.
  const shortBefore = makeRangeRows(10, 11);
  const shortAfter = makeRangeRows(1, 11, false);
  const boundaryShort = createHistoryBoundary();
  boundaryShort.observe(
    shortBefore,
    { top: 0, viewport: 600, content: 160 },
    { index: 0, key: shortBefore[0]!.key },
    async () => ({ index: 0, offset: 0 }),
  );
  await Promise.resolve();
  assert.deepEqual(await boundaryShort.merged(shortAfter), {
    index: shortAfter.findIndex((r) => r.key === shortBefore[0]!.key),
    offset: 0,
  });

  // 5) Oversized two-sided diff (> 4096 changed middle) falls back to explicit exact restore.
  const hugeBefore = Array.from({ length: NATIVE_LIST_KEY_DIFF_LIMIT + 10 }, (_, i) => stubRow(`k-${100 + i}`));
  const hugeAfter = Array.from({ length: NATIVE_LIST_KEY_DIFF_LIMIT + 10 }, (_, i) => stubRow(`k-${i}`));
  const boundaryHuge = createHistoryBoundary();
  boundaryHuge.observe(
    hugeBefore,
    { top: 400, viewport: 600, content: 8000 },
    { index: 5, key: "k-105" },
    async () => ({ index: 5, offset: 12 }),
  );
  await Promise.resolve();
  assert.deepEqual(await boundaryHuge.merged(hugeAfter), { index: 105, offset: 12 });

  // 6) Late measurement (`measure()` resolves AFTER `merged()`):
  //    a) Normal sliding window resolves `null` immediately without even waiting on the slow measurement.
  let resolveNever!: (value: { index: number; offset: number } | null) => void;
  const pendingMeasure = new Promise<{ index: number; offset: number } | null>((resolve) => {
    resolveNever = resolve;
  });
  const boundaryLateNative = createHistoryBoundary();
  boundaryLateNative.observe(
    slideBefore,
    { top: 180, viewport: 600, content: 3000 },
    { index: slideAnchorIdx, key: "u-352" },
    () => pendingMeasure,
  );
  assert.equal(await boundaryLateNative.merged(slideAfterUp), null);
  resolveNever({ index: slideAnchorIdx, offset: 14 });

  //    b) Late measurement with mismatched index (cannot trust post-merge index against pre-merge rows) returns `null`.
  let resolveMismatch!: (value: { index: number; offset: number } | null) => void;
  const boundaryLateMismatch = createHistoryBoundary();
  boundaryLateMismatch.observe(
    beforeRows,
    { top: 400, viewport: 600, content: 1400 },
    { index: epIndex - 1, key: beforeRows[epIndex - 1]!.key },
    () =>
      new Promise((resolve) => {
        resolveMismatch = resolve;
      }),
  );
  const mismatchPromise = boundaryLateMismatch.merged(headTrimmedRows);
  resolveMismatch({ index: epIndex, offset: 9 });
  assert.equal(await mismatchPromise, null);

  //    c) A new `observe()` (even with identical key/index/top) after `merged()` started cancels the late restore.
  let resolveSuperseded!: (value: { index: number; offset: number } | null) => void;
  const boundarySuperseded = createHistoryBoundary();
  boundarySuperseded.observe(
    beforeRows,
    { top: 400, viewport: 600, content: 1400 },
    { index: epIndex, key: beforeRows[epIndex]!.key },
    () =>
      new Promise((resolve) => {
        resolveSuperseded = resolve;
      }),
  );
  const supersededPromise = boundarySuperseded.merged(headTrimmedRows);
  boundarySuperseded.observe(
    beforeRows,
    { top: 400, viewport: 600, content: 1400 },
    { index: epIndex, key: beforeRows[epIndex]!.key },
    async () => ({ index: epIndex, offset: 0 }),
  );
  resolveSuperseded({ index: epIndex, offset: 18 });
  assert.equal(await supersededPromise, null);

  //    d) Late measurement on a fold-key change with matching index and no intervening action still restores.
  let resolveLateFold!: (value: { index: number; offset: number } | null) => void;
  const boundaryLateFold = createHistoryBoundary();
  boundaryLateFold.observe(
    beforeRows,
    { top: 400, viewport: 600, content: 1400 },
    { index: epIndex, key: beforeRows[epIndex]!.key },
    () =>
      new Promise((resolve) => {
        resolveLateFold = resolve;
      }),
  );
  const lateFoldPromise = boundaryLateFold.merged(headTrimmedRows);
  resolveLateFold({ index: epIndex, offset: 18 });
  assert.deepEqual(await lateFoldPromise, { index: 0, offset: 18 });
});

function makeCollapsedWorkWindow(startOrdinal: number, count: number): ConversationRow[] {
  const items = Array.from({ length: count }, (_, i) =>
    cmdItem(`cmd-${startOrdinal + i}`, "turn-work", startOrdinal + i),
  );
  const base = fromHistory({
    sequence: 1,
    threadId: "t1",
    hasMore: true,
    turns: [makeTurn("turn-work", 1)],
    items,
    requests: [],
  });
  const state = { ...compactHistoryWork(base), hasNewer: true };
  return buildRows(
    { state, entries: orderedEntries(state), tasks: [], pending: [], clearPending: false, queue: [] },
    [],
  );
}

test("M1: captureVisibleKeyRebind and resolveVisibleKeyRebind rebind index-deduped same-range windows and reject cross-frame drift", () => {
  // 1) Real single-row collapsed work-run window swap (201..300 -> 701..800), both projecting to 1 row at index 0..0.
  const win201 = makeCollapsedWorkWindow(201, 100);
  const win701 = makeCollapsedWorkWindow(701, 100);
  assert.equal(win201.length, 1);
  assert.equal(win701.length, 1);
  assert.notEqual(win201[0]!.key, win701[0]!.key);

  const staleFirst = { index: 0, key: win201[0]!.key };
  const staleLast = { index: 0, key: win201[0]!.key };

  // Aligned window or streaming copy with identical keys is an immediate no-op (`null`).
  assert.equal(captureVisibleKeyRebind(win201, staleFirst, staleLast), null);
  assert.equal(captureVisibleKeyRebind([...win201], staleFirst, staleLast), null);

  // Missing or out-of-bounds indices return `null` (native will emit when range shrinks/initializes).
  assert.equal(captureVisibleKeyRebind(win701, undefined, staleLast), null);
  assert.equal(captureVisibleKeyRebind(win701, staleFirst, undefined), null);
  assert.equal(captureVisibleKeyRebind(win701, { index: -1, key: "x" }, staleLast), null);
  assert.equal(captureVisibleKeyRebind(win701, { index: 1, key: "x" }, { index: 0, key: "y" }), null);
  assert.equal(captureVisibleKeyRebind(win701, staleFirst, { index: 1, key: "x" }), null);
  assert.equal(captureVisibleKeyRebind([], staleFirst, staleLast), null);

  // Same-index window swap (0..0 -> 0..0): capture detects stale key, and valid measurement confirms rebind.
  const singleCandidate = captureVisibleKeyRebind(win701, staleFirst, staleLast);
  assert.ok(singleCandidate !== null);
  assert.deepEqual(
    resolveVisibleKeyRebind(
      singleCandidate,
      { rows: win701, first: staleFirst, last: staleLast },
      { index: 0, offset: 0 },
    ),
    {
      first: { index: 0, key: win701[0]!.key },
      last: { index: 0, key: win701[0]!.key },
    },
  );

  // 2) Multi-row same-index window swap (e.g. 2..5 -> 2..5), single-edge mismatch, and streaming row array copy.
  const pageA = makeRangeRows(1, 10, true, true);
  const pageB = makeRangeRows(51, 60, true, true);
  const firstA = { index: 2, key: pageA[2]!.key };
  const lastA = { index: 5, key: pageA[5]!.key };
  const multiCandidate = captureVisibleKeyRebind(pageB, firstA, lastA);
  assert.ok(multiCandidate !== null);

  // Streaming patch creates a new array reference while keeping keys at 2 and 5: rebind still succeeds.
  const streamedPageB = pageB.slice();
  assert.deepEqual(
    resolveVisibleKeyRebind(
      multiCandidate,
      { rows: streamedPageB, first: firstA, last: lastA },
      { index: 2, offset: 14 },
    ),
    {
      first: { index: 2, key: pageB[2]!.key },
      last: { index: 5, key: pageB[5]!.key },
    },
  );

  // Single-edge mismatch (only `last` changed key while `first` stayed aligned) still captures and rebinds `last`.
  const lastOnlyCandidate = captureVisibleKeyRebind(pageB, { index: 2, key: pageB[2]!.key }, lastA);
  assert.ok(lastOnlyCandidate !== null);
  assert.deepEqual(
    resolveVisibleKeyRebind(
      lastOnlyCandidate,
      { rows: pageB, first: { index: 2, key: pageB[2]!.key }, last: lastA },
      { index: 2, offset: 4 },
    ),
    {
      first: { index: 2, key: pageB[2]!.key },
      last: { index: 5, key: pageB[5]!.key },
    },
  );

  // 3) Cross-frame & lifecycle rejection guards:
  //    a) Invalid or null measurement.
  assert.equal(resolveVisibleKeyRebind(multiCandidate, { rows: pageB, first: firstA, last: lastA }, null), null);
  assert.equal(
    resolveVisibleKeyRebind(multiCandidate, { rows: pageB, first: firstA, last: lastA }, { index: 2.5, offset: 0 }),
    null,
  );
  assert.equal(
    resolveVisibleKeyRebind(
      multiCandidate,
      { rows: pageB, first: firstA, last: lastA },
      { index: 2, offset: Number.NaN },
    ),
    null,
  );

  //    b) Measured top index disagrees with stale `first.index` (list actually scrolled elsewhere).
  assert.equal(
    resolveVisibleKeyRebind(multiCandidate, { rows: pageB, first: firstA, last: lastA }, { index: 3, offset: 0 }),
    null,
  );

  //    c) Native `onViewableItemsChange` already updated `first` or `last` while measurement was in flight.
  assert.equal(
    resolveVisibleKeyRebind(
      multiCandidate,
      { rows: pageB, first: { index: 2, key: pageB[2]!.key }, last: lastA },
      { index: 2, offset: 0 },
    ),
    null,
  );
  assert.equal(
    resolveVisibleKeyRebind(
      multiCandidate,
      { rows: pageB, first: firstA, last: { index: 6, key: pageA[6]!.key } },
      { index: 2, offset: 0 },
    ),
    null,
  );
  assert.equal(
    resolveVisibleKeyRebind(
      multiCandidate,
      { rows: pageB, first: undefined, last: undefined },
      { index: 2, offset: 0 },
    ),
    null,
  );

  //    d) Rows at `first.index` or `last.index` changed again (another seek/merge) or shrank during measurement.
  const pageC = makeRangeRows(101, 110, true, true);
  assert.equal(
    resolveVisibleKeyRebind(multiCandidate, { rows: pageC, first: firstA, last: lastA }, { index: 2, offset: 0 }),
    null,
  );
  assert.equal(
    resolveVisibleKeyRebind(
      multiCandidate,
      { rows: pageB.slice(0, 4), first: firstA, last: lastA },
      { index: 2, offset: 0 },
    ),
    null,
  );
});
