import assert from "node:assert/strict";
import { test } from "node:test";
import { historyStep, needsEmptyHistoryRecovery } from "./historyPaging.ts";
import { checkHistoryProgress, createHistoryLoader, STALLED_HISTORY } from "./historyLoader.ts";

const full = { top: 300, viewport: 600, content: 900 };
const short = { top: 0, viewport: 600, content: 135 };

test("opening a scrollable page does not prefetch, even when already inside the threshold", () => {
  assert.equal(historyStep("opening", 0, full, "normal"), "stop");
  assert.equal(historyStep("up", 0, full, "normal"), "load");
  assert.equal(historyStep("up", 1, { ...full, top: 900, content: 1500 }, "normal"), "stop");
  assert.equal(historyStep("opening", 0, { ...short, viewport: 0 }, "normal"), "wait");
});

test("a series of collapsed pages cannot cause an unbounded backfill", () => {
  for (const demand of ["opening", "up", "explicit"] as const) {
    assert.equal(historyStep(demand, 0, short, "normal"), "load");
    assert.equal(historyStep(demand, 2, short, "normal"), "load");
    assert.equal(historyStep(demand, 3, short, "normal"), "pause");
  }
  assert.equal(historyStep("opening", 1, full, "normal"), "stop");
});

test("deep reading loads one page at the boundary; critical pressure requires an explicit request", () => {
  assert.equal(historyStep("up", 0, full, "deep"), "wait");
  assert.equal(historyStep("up", 0, short, "deep"), "load");
  assert.equal(historyStep("up", 1, short, "deep"), "pause");
  assert.equal(historyStep("up", 0, short, "critical"), "pause");
  assert.equal(historyStep("explicit", 0, short, "critical"), "load");
  assert.equal(historyStep("explicit", 1, short, "critical"), "pause");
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

test("upward intent can arrive before the threshold, while an earlier page cannot authorize more distant reads", () => {
  const distant = { top: 901, viewport: 900, content: 2000 };
  assert.equal(historyStep("up", 0, distant, "normal"), "wait");
  assert.equal(historyStep("up", 0, { ...distant, top: 900 }, "normal"), "load");
  assert.equal(historyStep("up", 1, distant, "normal"), "stop");
  assert.equal(historyStep("opening", 0, distant, "normal"), "stop");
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
  assert.equal(historyStep("opening", 0, empty, "critical"), "pause");
});
