import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { THREAD_SEARCH_QUERY_MAX, type ThreadSearchHit } from "@suco/protocol/client";
import {
  activeFindIndex,
  beginRemoteFind,
  completeRemoteFind,
  createFindNavState,
  EMPTY_REMOTE_FIND_STATE,
  failRemoteFind,
  findEntryIndexByKey,
  invalidateRemoteFind,
  isRemoteQueryTooLong,
  mergeThreadFindMatches,
  nextRemotePageParams,
  reconcileFindAfterRemoteLoad,
  resetRemoteFind,
  resumePendingFindStep,
  shouldQueryRemoteHistory,
  stepThreadFind,
} from "./threadFind.ts";

function hit(itemId: string, ordinal: number): ThreadSearchHit {
  return {
    itemId,
    ordinal,
    kind: "assistant_message",
    snippet: `match ${itemId}`,
    match: { start: 0, length: 5 },
    createdAt: ordinal * 1000,
  };
}

describe("threadFind coordinator", () => {
  test("shouldQueryRemoteHistory and query_too_long notice when query exceeds THREAD_SEARCH_QUERY_MAX", () => {
    assert.equal(shouldQueryRemoteHistory({ query: "foo", hasMore: false, oldestLoadedOrdinal: 50 }), null);
    assert.equal(shouldQueryRemoteHistory({ query: "   ", hasMore: true, oldestLoadedOrdinal: 50 }), null);
    const tooLong = "x".repeat(THREAD_SEARCH_QUERY_MAX + 1);
    assert.equal(isRemoteQueryTooLong(tooLong), true);
    assert.equal(isRemoteQueryTooLong("ok"), false);
    assert.equal(shouldQueryRemoteHistory({ query: tooLong, hasMore: true, oldestLoadedOrdinal: 50 }), null);
    assert.deepEqual(shouldQueryRemoteHistory({ query: "  needle  ", hasMore: true, oldestLoadedOrdinal: 50 }), {
      query: "needle",
      beforeOrdinal: 50,
    });

    const merged = mergeThreadFindMatches({
      query: tooLong,
      localMatches: [{ kind: "local", rowIndex: 1, rowKey: "m1" }],
      remote: EMPTY_REMOTE_FIND_STATE,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 50,
      loadedItemIds: new Set(["m1"]),
    });
    assert.equal(merged.queryTooLong, true);
    assert.equal(merged.remoteStatus, "query_too_long");
    assert.equal(merged.hasMoreMatches, true);
    assert.equal(merged.canFetchNextRemotePage, false);
    assert.equal(merged.localCount, 1);
  });

  test("discards stale remote responses and rejections after newer queries or reset", () => {
    const s1 = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "alpha", 100);
    assert.equal(s1.status, "loading");

    const s2 = beginRemoteFind(s1, "beta", 100);
    assert.strictEqual(completeRemoteFind(s2, s1.seq, "alpha", { hits: [hit("old", 10)], hasMore: false }), s2);
    assert.strictEqual(failRemoteFind(s2, s1.seq, "alpha", new Error("stale")), s2);

    const s3 = completeRemoteFind(s2, s2.seq, "beta", { hits: [hit("h1", 20)], hasMore: true });
    assert.equal(s3.status, "ready");
    assert.equal(s3.hits.length, 1);
    assert.equal(s3.hasMore, true);

    const s4 = resetRemoteFind(s3);
    assert.equal(s4.status, "idle");
    assert.equal(completeRemoteFind(s4, s2.seq, "beta", { hits: [hit("h2", 5)], hasMore: false }), s4);
  });

  test("merges local visible hits first and deduplicates loaded/in-suffix remote hits", () => {
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 100);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [
        hit("loaded-by-ordinal", 100),
        hit("loaded-by-id", 90),
        hit("remote-1", 80),
        hit("remote-1", 80),
        hit("remote-2", 40),
      ],
      hasMore: true,
    });

    const merged = mergeThreadFindMatches({
      query: "needle",
      localMatches: [
        { kind: "local", rowIndex: 12, rowKey: "local-newest" },
        { kind: "local", rowIndex: 4, rowKey: "local-older" },
      ],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 100,
      loadedItemIds: new Set(["local-newest", "local-older", "loaded-by-id"]),
    });

    assert.equal(merged.localCount, 2);
    assert.equal(merged.remoteCount, 2);
    assert.equal(merged.hasMoreMatches, true);
    assert.deepEqual(
      merged.entries.map((e) => (e.kind === "local" ? `L:${e.rowKey}` : `R:${e.itemId}@${e.ordinal}`)),
      ["L:local-newest", "L:local-older", "R:remote-1@80", "R:remote-2@40"],
    );
    assert.equal(findEntryIndexByKey(merged.entries, "remote-2"), 3);
    assert.equal(findEntryIndexByKey(merged.entries, "local-older"), 1);
    assert.equal(findEntryIndexByKey(merged.entries, "missing"), -1);
  });

  test("remote candidates A, B, C where A loads collapsed/invisible -> Next visits B without skipping", () => {
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 200);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("A", 150), hit("B", 120), hit("C", 90)],
      hasMore: false,
    });

    let nav = createFindNavState();
    const beforeLoad = mergeThreadFindMatches({
      query: "needle",
      localMatches: [],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 200,
      loadedItemIds: new Set(),
      dismissedRemoteIds: nav.dismissedRemoteIds,
    });

    const step1 = stepThreadFind(nav, beforeLoad, 1);
    assert.equal(step1.action.kind, "jump_remote");
    if (step1.action.kind === "jump_remote") assert.equal(step1.action.entry.itemId, "A");
    nav = step1.nav;

    const afterLoadA = mergeThreadFindMatches({
      query: "needle",
      localMatches: [],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 145,
      loadedItemIds: new Set(["A"]),
      dismissedRemoteIds: nav.dismissedRemoteIds,
    });
    const reconciled = reconcileFindAfterRemoteLoad(nav, afterLoadA, {
      targetItemId: "A",
      targetOrdinal: 150,
      resolvedRowKey: null,
    });
    assert.equal(reconciled.landedIndex, -1);
    nav = reconciled.nav;
    assert.equal(nav.activeKey, null);
    assert.equal(nav.dismissedRemoteIds.has("A"), true);

    const step2 = stepThreadFind(nav, afterLoadA, 1);
    assert.equal(step2.action.kind, "jump_remote");
    if (step2.action.kind === "jump_remote") assert.equal(step2.action.entry.itemId, "B");
  });

  test("invisible A(150) while B(120) loads local and C(90) stays remote -> forward & backward both hit local B", () => {
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 201);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("A", 150), hit("B", 120), hit("C", 90)],
      hasMore: false,
    });

    const initial = mergeThreadFindMatches({
      query: "needle",
      localMatches: [{ kind: "local", rowIndex: 10, rowKey: "L0", ordinal: 250 }],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 201,
      loadedItemIds: new Set(["L0"]),
    });

    let nav = createFindNavState(
      initial.entries[0] as { kind: "local"; rowIndex: number; rowKey: string; ordinal: number },
    );
    const stepToA = stepThreadFind(nav, initial, 1);
    assert.equal(stepToA.action.kind, "jump_remote");
    nav = stepToA.nav;

    const afterLoad = mergeThreadFindMatches({
      query: "needle",
      localMatches: [
        { kind: "local", rowIndex: 10, rowKey: "L0", ordinal: 250 },
        { kind: "local", rowIndex: 3, rowKey: "B", ordinal: 120 },
      ],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 101,
      loadedItemIds: new Set(["L0", "A", "B"]),
      dismissedRemoteIds: nav.dismissedRemoteIds,
    });

    const reconciledA = reconcileFindAfterRemoteLoad(nav, afterLoad, {
      targetItemId: "A",
      targetOrdinal: 150,
      resolvedRowKey: null,
    });
    nav = reconciledA.nav;

    const forwardToB = stepThreadFind(nav, afterLoad, 1);
    assert.equal(forwardToB.action.kind, "focus_local");
    if (forwardToB.action.kind === "focus_local") assert.equal(forwardToB.action.entry.rowKey, "B");

    const forwardToC = stepThreadFind(forwardToB.nav, afterLoad, 1);
    assert.equal(forwardToC.action.kind, "jump_remote");
    if (forwardToC.action.kind === "jump_remote") assert.equal(forwardToC.action.entry.itemId, "C");

    const backFromCToB = stepThreadFind(forwardToC.nav, afterLoad, -1);
    assert.equal(backFromCToB.action.kind, "focus_local");
    if (backFromCToB.action.kind === "focus_local") assert.equal(backFromCToB.action.entry.rowKey, "B");

    const backFromInvisibleA = stepThreadFind(nav, afterLoad, -1);
    assert.equal(backFromInvisibleA.action.kind, "focus_local");
    if (backFromInvisibleA.action.kind === "focus_local") assert.equal(backFromInvisibleA.action.entry.rowKey, "L0");
  });

  test("remote A and B merging into the same episode row on load -> no revisit and does not skip C", () => {
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 200);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("A", 150), hit("B", 140), hit("C", 90)],
      hasMore: false,
    });

    let nav = createFindNavState();
    const initial = mergeThreadFindMatches({
      query: "needle",
      localMatches: [],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 200,
      loadedItemIds: new Set(),
    });

    const step1 = stepThreadFind(nav, initial, 1);
    assert.equal(step1.action.kind, "jump_remote");
    nav = step1.nav;

    const afterMerge = mergeThreadFindMatches({
      query: "needle",
      localMatches: [{ kind: "local", rowIndex: 2, rowKey: "ep:1" }],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 130,
      loadedItemIds: new Set(["A", "B"]),
    });
    const reconciled = reconcileFindAfterRemoteLoad(nav, afterMerge, {
      targetItemId: "A",
      targetOrdinal: 150,
      resolvedRowKey: "ep:1",
    });
    assert.equal(reconciled.landedIndex, 0);
    nav = reconciled.nav;
    assert.equal(activeFindIndex(nav, afterMerge.entries), 0);

    const step2 = stepThreadFind(nav, afterMerge, 1);
    assert.equal(step2.action.kind, "jump_remote");
    if (step2.action.kind === "jump_remote") assert.equal(step2.action.entry.itemId, "C");
  });

  test("stepping past page 1 tail fetches page 2, preserves pendingStep, resumes onto page 2, and wraps only once exhausted", () => {
    const page1Hits = Array.from({ length: 50 }, (_, i) => hit(`r${i + 1}`, 500 - i * 5));
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 600);
    remote = completeRemoteFind(remote, remote.seq, "needle", { hits: page1Hits, hasMore: true });

    let nav = createFindNavState();
    const merged1 = mergeThreadFindMatches({
      query: "needle",
      localMatches: [],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 600,
      loadedItemIds: new Set(),
    });
    nav = { ...nav, activeKey: "r50", phase: "remote", lastRemoteOrdinal: page1Hits[49]!.ordinal };

    const tailStep = stepThreadFind(nav, merged1, 1);
    assert.equal(tailStep.action.kind, "fetch_next_remote_page");
    assert.equal(tailStep.nav.pendingStep, 1);
    nav = tailStep.nav;

    const nextParams = nextRemotePageParams({
      remote,
      query: "needle",
      hasMoreHistory: true,
      oldestLoadedOrdinal: 600,
    });
    assert.deepEqual(nextParams, { query: "needle", beforeOrdinal: page1Hits[49]!.ordinal });
    remote = beginRemoteFind(remote, "needle", nextParams.beforeOrdinal);

    const mergedLoading = mergeThreadFindMatches({
      query: "needle",
      localMatches: [],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 600,
      loadedItemIds: new Set(),
    });
    assert.equal(stepThreadFind(nav, mergedLoading, 1).action.kind, "none");
    assert.equal(resumePendingFindStep(nav, mergedLoading), null);

    remote = completeRemoteFind(remote, remote.seq, "needle", { hits: [hit("r51", 200)], hasMore: false });
    const merged2 = mergeThreadFindMatches({
      query: "needle",
      localMatches: [],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 600,
      loadedItemIds: new Set(),
    });
    const resumed = resumePendingFindStep(nav, merged2);
    assert.ok(resumed);
    assert.equal(resumed.action.kind, "jump_remote");
    if (resumed.action.kind === "jump_remote") assert.equal(resumed.action.entry.itemId, "r51");
    assert.equal(resumed.nav.pendingStep, null);

    const wrapped = stepThreadFind(resumed.nav, merged2, 1);
    assert.equal(wrapped.action.kind, "jump_remote");
    if (wrapped.action.kind === "jump_remote") assert.equal(wrapped.action.entry.itemId, "r1");
  });

  test("strict cursor progression stops on empty hasMore response and preserves hits on failure with explicit retry", () => {
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 300);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("p1-a", 280), hit("p1-b", 250)],
      hasMore: true,
    });

    const p2 = nextRemotePageParams({
      remote,
      query: "needle",
      hasMoreHistory: true,
      oldestLoadedOrdinal: 300,
    });
    assert.deepEqual(p2, { query: "needle", beforeOrdinal: 250 });

    // Failure preserves hits, blocks auto-retry, clears pendingStep, and allows explicit retry on cursor 250.
    const err = new Error("timeout");
    const loading2 = beginRemoteFind(remote, "needle", p2.beforeOrdinal);
    const failed = failRemoteFind(loading2, loading2.seq, "needle", err);
    const mergedFailed = mergeThreadFindMatches({
      query: "needle",
      localMatches: [{ kind: "local", rowIndex: 1, rowKey: "local-1" }],
      remote: failed,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 300,
      loadedItemIds: new Set(["local-1"]),
    });
    assert.equal(mergedFailed.entries.length, 3);
    assert.equal(mergedFailed.remoteStatus, "failed");
    assert.strictEqual(mergedFailed.remoteError, err);
    assert.equal(mergedFailed.canFetchNextRemotePage, false);
    const resumedFail = resumePendingFindStep(
      { ...createFindNavState(), activeKey: "p1-b", phase: "remote", lastRemoteOrdinal: 250, pendingStep: 1 },
      mergedFailed,
    );
    assert.ok(resumedFail);
    assert.equal(resumedFail.action.kind, "none");
    assert.equal(resumedFail.nav.pendingStep, null);

    const retryParams = nextRemotePageParams({
      remote: failed,
      query: "needle",
      hasMoreHistory: true,
      oldestLoadedOrdinal: 300,
      retry: true,
    });
    assert.deepEqual(retryParams, { query: "needle", beforeOrdinal: 250 });

    // Anomalous empty response with `hasMore: true` terminates cleanly without looping.
    const retrying = beginRemoteFind(failed, "needle", retryParams.beforeOrdinal);
    const stalled = completeRemoteFind(retrying, retrying.seq, "needle", { hits: [], hasMore: true });
    assert.equal(stalled.hasMore, false);
    assert.equal(
      nextRemotePageParams({ remote: stalled, query: "needle", hasMoreHistory: true, oldestLoadedOrdinal: 300 }),
      null,
    );
  });

  test("invalidateRemoteFind ignores live tail events, drops rolled-back hits, cancels overlapping in-flight, and refreshes on reconnect", () => {
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 400);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("r350", 350), hit("r200", 200)],
      hasMore: false,
    });

    // Live tail message >= topBeforeOrdinal (400) is a zero-churn reference-equal no-op.
    assert.strictEqual(invalidateRemoteFind(remote, { fromOrdinal: 501, itemId: "m501" }), remote);

    // Rollback from 300 drops r350 while keeping r200.
    const rolled = invalidateRemoteFind(remote, { fromOrdinal: 300, dropHitsFrom: true });
    assert.deepEqual(
      rolled.hits.map((h) => h.itemId),
      ["r200"],
    );
    assert.equal(rolled.topBeforeOrdinal, 300);

    // Overlapping in-flight request is cancelled on rollback (`seq++`), while disjoint older request keeps running.
    const inFlightHigh = beginRemoteFind(remote, "needle", 400);
    const cancelledHigh = invalidateRemoteFind(inFlightHigh, { fromOrdinal: 300, dropHitsFrom: true });
    assert.equal(cancelledHigh.seq, inFlightHigh.seq + 1);
    assert.equal(cancelledHigh.status, "idle");
    assert.strictEqual(
      completeRemoteFind(cancelledHigh, inFlightHigh.seq, "needle", { hits: [hit("ghost", 350)], hasMore: false }),
      cancelledHigh,
    );

    const inFlightLow = beginRemoteFind(remote, "needle", 200);
    const keptLow = invalidateRemoteFind(inFlightLow, { fromOrdinal: 300, dropHitsFrom: true });
    assert.equal(keptLow.seq, inFlightLow.seq);
    assert.equal(keptLow.status, "loading");

    // Failed retry cursor above rollback is clamped, never auto-retried.
    const failedHigh = failRemoteFind(inFlightHigh, inFlightHigh.seq, "needle", new Error("net"));
    const clampedFailed = invalidateRemoteFind(failedHigh, { fromOrdinal: 300, dropHitsFrom: true });
    assert.equal(clampedFailed.status, "failed");
    assert.equal(clampedFailed.lastRequestedBeforeOrdinal, 300);

    // Reconnect invalidation (`fromOrdinal: 1`) marks coverage stale and replaces ghost hits on refresh.
    const reconnected = invalidateRemoteFind(remote, { fromOrdinal: 1 });
    assert.equal(reconnected.hasRequested, false);
    assert.equal(reconnected.status, "idle");
    const refreshParams = nextRemotePageParams({
      remote: reconnected,
      query: "needle",
      hasMoreHistory: true,
      oldestLoadedOrdinal: 400,
    });
    assert.deepEqual(refreshParams, { query: "needle", beforeOrdinal: 400 });
    const refreshing = beginRemoteFind(reconnected, "needle", refreshParams.beforeOrdinal);
    const refreshed = completeRemoteFind(refreshing, refreshing.seq, "needle", {
      hits: [hit("r200", 200)],
      hasMore: false,
    });
    assert.deepEqual(
      refreshed.hits.map((h) => h.itemId),
      ["r200"],
    );
  });

  test("reconnect invalidation after pagination failure stays failed without auto-retry, then explicit retry restarts from oldestLoadedOrdinal and clears stale older hits", () => {
    // Page 1 succeeds (< 400) with hits [350, 250] and hasMore: true.
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 400);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("old-350", 350), hit("old-250", 250)],
      hasMore: true,
    });

    // Page 2 (< 250) fails.
    const page2 = beginRemoteFind(remote, "needle", 250);
    const failed = failRemoteFind(page2, page2.seq, "needle", new Error("timeout"));

    // Reconnect invalidation (`fromOrdinal: 1`) preserves failed status and never auto-retries.
    const invalidated = invalidateRemoteFind(failed, { fromOrdinal: 1 });
    assert.equal(invalidated.status, "failed");
    assert.equal(invalidated.topBeforeOrdinal, undefined);

    // A subsequent rollback before retry must NOT resurrect `topBeforeOrdinal` or re-enable the stale cursor 250.
    const invalidatedThenRolled = invalidateRemoteFind(invalidated, { fromOrdinal: 450, dropHitsFrom: true });
    assert.equal(invalidatedThenRolled.status, "failed");
    assert.equal(invalidatedThenRolled.topBeforeOrdinal, undefined);
    assert.equal(
      nextRemotePageParams({
        remote: invalidatedThenRolled,
        query: "needle",
        hasMoreHistory: true,
        oldestLoadedOrdinal: 400,
      }),
      null,
    );

    // Explicit retry restarts from current oldestLoadedOrdinal (400), clearing stale hits so a new hasMore: true
    // first page never leaks pre-reconnect lower-ordinal hits (e.g. old-250).
    const retryParams = nextRemotePageParams({
      remote: invalidatedThenRolled,
      query: "needle",
      hasMoreHistory: true,
      oldestLoadedOrdinal: 400,
      retry: true,
    });
    assert.deepEqual(retryParams, { query: "needle", beforeOrdinal: 400 });

    const retrying = beginRemoteFind(invalidatedThenRolled, "needle", retryParams.beforeOrdinal);
    assert.deepEqual(retrying.hits, []);
    assert.equal(retrying.topBeforeOrdinal, 400);

    const rebuilt = completeRemoteFind(retrying, retrying.seq, "needle", {
      hits: [hit("new-380", 380), hit("new-320", 320)],
      hasMore: true,
    });
    assert.deepEqual(
      rebuilt.hits.map((h) => h.itemId),
      ["new-380", "new-320"],
    );
    assert.equal(rebuilt.hasMore, true);
    assert.equal(rebuilt.nextBeforeOrdinal, 320);
  });
});
