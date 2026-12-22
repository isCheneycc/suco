import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { THREAD_SEARCH_QUERY_MAX, type ThreadSearchHit } from "@suco/protocol/client";
import {
  activeFindIndex,
  beginRemoteFind,
  clampFindIndex,
  completeRemoteFind,
  createFindNavState,
  EMPTY_REMOTE_FIND_STATE,
  failRemoteFind,
  findEntryIndexByKey,
  mergeThreadFindMatches,
  nextRemotePageParams,
  reconcileFindAfterRemoteLoad,
  resetRemoteFind,
  resumePendingFindStep,
  shouldQueryRemoteHistory,
  stepFindIndex,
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
  test("shouldQueryRemoteHistory and S3 query_too_long notice when query exceeds THREAD_SEARCH_QUERY_MAX", () => {
    assert.equal(shouldQueryRemoteHistory({ query: "foo", hasMore: false, oldestLoadedOrdinal: 50 }), null);
    assert.equal(shouldQueryRemoteHistory({ query: "   ", hasMore: true, oldestLoadedOrdinal: 50 }), null);
    const tooLong = "x".repeat(THREAD_SEARCH_QUERY_MAX + 1);
    assert.equal(shouldQueryRemoteHistory({ query: tooLong, hasMore: true, oldestLoadedOrdinal: 50 }), null);
    assert.deepEqual(shouldQueryRemoteHistory({ query: "  needle  ", hasMore: true, oldestLoadedOrdinal: 50 }), {
      query: "needle",
      beforeOrdinal: 50,
    });

    // S3: >200 chars with unloaded history surfaces `query_too_long` and `hasMoreMatches = true` instead of silent ready.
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

  test("merges local visible hits first and deduplicates loaded/in-window remote hits", () => {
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

  test("M8 regression #1: remote candidates A, B, C where A loads collapsed/invisible -> Next visits B without skipping", () => {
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

    // Step 1: jump to A.
    const step1 = stepThreadFind(nav, beforeLoad, 1);
    assert.equal(step1.action.kind, "jump_remote");
    if (step1.action.kind === "jump_remote") assert.equal(step1.action.entry.itemId, "A");
    nav = step1.nav;

    // A loads (oldestLoadedOrdinal drops to 145), but A is inside a collapsed code block -> absent from localMatches!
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

    // Next navigation MUST visit B (ordinal 120), NOT skip to C!
    const step2 = stepThreadFind(nav, afterLoadA, 1);
    assert.equal(step2.action.kind, "jump_remote");
    if (step2.action.kind === "jump_remote") assert.equal(step2.action.entry.itemId, "B");
  });

  test("R2-M2: A(150) collapsed invisible while B(120) loads as visible local hit and C(90) stays remote -> forward & backward both hit focus_local B", () => {
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 201);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("A", 150), hit("B", 120), hit("C", 90)],
      hasMore: false,
    });

    let nav = createFindNavState();
    const initial = mergeThreadFindMatches({
      query: "needle",
      localMatches: [{ kind: "local", rowIndex: 10, rowKey: "L0", ordinal: 250 }],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 201,
      loadedItemIds: new Set(["L0"]),
      dismissedRemoteIds: nav.dismissedRemoteIds,
    });

    // Step from L0 -> A (jump_remote).
    nav = createFindNavState(
      initial.entries[0] as { kind: "local"; rowIndex: number; rowKey: string; ordinal: number },
    );
    const stepToA = stepThreadFind(nav, initial, 1);
    assert.equal(stepToA.action.kind, "jump_remote");
    if (stepToA.action.kind === "jump_remote") assert.equal(stepToA.action.entry.itemId, "A");
    nav = stepToA.nav;

    // History page loads down to oldestLoadedOrdinal=101: A(150) is collapsed/invisible, B(120) becomes a visible
    // local match (with ordinal 120), and C(90) remains remote.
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
    assert.deepEqual(
      afterLoad.entries.map((e) => (e.kind === "local" ? `L:${e.rowKey}@${e.ordinal}` : `R:${e.itemId}@${e.ordinal}`)),
      ["L:L0@250", "L:B@120", "R:C@90"],
    );

    const reconciledA = reconcileFindAfterRemoteLoad(nav, afterLoad, {
      targetItemId: "A",
      targetOrdinal: 150,
      resolvedRowKey: null,
    });
    assert.equal(reconciledA.landedIndex, -1);
    nav = reconciledA.nav;

    // Forward (+1) from invisible A(150) MUST land on local B(120) instead of skipping to remote C(90)!
    const forwardToB = stepThreadFind(nav, afterLoad, 1);
    assert.equal(forwardToB.action.kind, "focus_local");
    if (forwardToB.action.kind === "focus_local") assert.equal(forwardToB.action.entry.rowKey, "B");

    // Stepping forward from B(120) reaches C(90), and stepping backward from C(90) returns to focus_local B(120).
    const forwardToC = stepThreadFind(forwardToB.nav, afterLoad, 1);
    assert.equal(forwardToC.action.kind, "jump_remote");
    if (forwardToC.action.kind === "jump_remote") assert.equal(forwardToC.action.entry.itemId, "C");

    const backFromCToB = stepThreadFind(forwardToC.nav, afterLoad, -1);
    assert.equal(backFromCToB.action.kind, "focus_local");
    if (backFromCToB.action.kind === "focus_local") assert.equal(backFromCToB.action.entry.rowKey, "B");

    // Backward (-1) from invisible A(150) returns to nearest newer L0(250).
    const backFromInvisibleA = stepThreadFind(nav, afterLoad, -1);
    assert.equal(backFromInvisibleA.action.kind, "focus_local");
    if (backFromInvisibleA.action.kind === "focus_local") assert.equal(backFromInvisibleA.action.entry.rowKey, "L0");

    // And if C(90) itself loads collapsed/invisible, backward (-1) from invisible C(90) lands on local B(120)!
    const afterLoadC = mergeThreadFindMatches({
      query: "needle",
      localMatches: [
        { kind: "local", rowIndex: 10, rowKey: "L0", ordinal: 250 },
        { kind: "local", rowIndex: 3, rowKey: "B", ordinal: 120 },
      ],
      remote,
      hasMoreHistory: false,
      oldestLoadedOrdinal: 1,
      loadedItemIds: new Set(["L0", "A", "B", "C"]),
      dismissedRemoteIds: new Set(["A", "C"]),
    });
    const reconciledC = reconcileFindAfterRemoteLoad(forwardToC.nav, afterLoadC, {
      targetItemId: "C",
      targetOrdinal: 90,
      resolvedRowKey: null,
    });
    const backFromInvisibleC = stepThreadFind(reconciledC.nav, afterLoadC, -1);
    assert.equal(backFromInvisibleC.action.kind, "focus_local");
    if (backFromInvisibleC.action.kind === "focus_local") assert.equal(backFromInvisibleC.action.entry.rowKey, "B");
  });

  test("M8 regression #2: remote A and B merge into the same episode row on load -> no revisit and does not skip C", () => {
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

    // Step 1: jump to A.
    const step1 = stepThreadFind(nav, initial, 1);
    assert.equal(step1.action.kind, "jump_remote");
    nav = step1.nav;

    // Loading page brings BOTH A (150) and B (140) into the loaded window, merged into episode row `ep:1`.
    const afterMerge = mergeThreadFindMatches({
      query: "needle",
      localMatches: [{ kind: "local", rowIndex: 2, rowKey: "ep:1" }],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 130,
      loadedItemIds: new Set(["A", "B"]),
    });
    assert.deepEqual(
      afterMerge.entries.map((e) => (e.kind === "local" ? e.rowKey : e.itemId)),
      ["ep:1", "C"],
    );

    const reconciled = reconcileFindAfterRemoteLoad(nav, afterMerge, {
      targetItemId: "A",
      targetOrdinal: 150,
      resolvedRowKey: "ep:1",
    });
    assert.equal(reconciled.landedIndex, 0);
    nav = reconciled.nav;
    assert.equal(activeFindIndex(nav, afterMerge.entries), 0);

    // Next step MUST land directly on C (no duplicate visit to ep:1 and never skips C).
    const step2 = stepThreadFind(nav, afterMerge, 1);
    assert.equal(step2.action.kind, "jump_remote");
    if (step2.action.kind === "jump_remote") assert.equal(step2.action.entry.itemId, "C");
  });

  test("M8 regression #3 + M9: reaching the end of page 1 while page 2 is available/loading preserves pending intent without wrapping", () => {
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
    // Jump directly to the 50th remote hit (`r50`, index 49).
    nav = { ...nav, activeKey: "r50", phase: "remote", lastRemoteOrdinal: page1Hits[49]!.ordinal };

    // Pressing Next at the tail MUST NOT wrap to r1; it requests page 2 and saves `pendingStep: 1`.
    const tailStep = stepThreadFind(nav, merged1, 1);
    assert.equal(tailStep.action.kind, "fetch_next_remote_page");
    assert.equal(tailStep.nav.pendingStep, 1);
    nav = tailStep.nav;

    // While page 2 is in flight, pressing Next again keeps pending intent and still never wraps.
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
    const whileLoadingStep = stepThreadFind(nav, mergedLoading, 1);
    assert.equal(whileLoadingStep.action.kind, "none");
    assert.equal(whileLoadingStep.nav.pendingStep, 1);
    assert.equal(resumePendingFindStep(nav, mergedLoading), null);

    // Page 2 arrives with r51 (`hasMore: false`) -> resuming pending step advances straight to r51!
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

    // Only once confirmed exhausted (`hasMore: false`) does stepping past r51 wrap modulo to r1.
    const wrapped = stepThreadFind(resumed.nav, merged2, 1);
    assert.equal(wrapped.action.kind, "jump_remote");
    if (wrapped.action.kind === "jump_remote") assert.equal(wrapped.action.entry.itemId, "r1");
  });

  test("M8 regression #4: entire remote page invisible -> cursor advances strictly to next page without re-querying same cursor", () => {
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 300);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("inv1", 280), hit("inv2", 250)],
      hasMore: true,
    });

    // Both inv1 & inv2 are dismissed/invisible while oldestLoadedOrdinal stays 300.
    const dismissed = new Set(["inv1", "inv2"]);
    const merged1 = mergeThreadFindMatches({
      query: "needle",
      localMatches: [],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 300,
      loadedItemIds: new Set(),
      dismissedRemoteIds: dismissed,
    });
    assert.equal(merged1.entries.length, 0);
    assert.equal(merged1.canFetchNextRemotePage, true);

    const p2 = nextRemotePageParams({
      remote,
      query: "needle",
      hasMoreHistory: true,
      oldestLoadedOrdinal: 300,
    });
    // Strictly advances from 300 -> 250 (lowest ordinal on page 1).
    assert.deepEqual(p2, { query: "needle", beforeOrdinal: 250 });

    // Dispatch page 2 at 250; even if Host anomalously returns empty with `hasMore: true`, it stops (never loops on 250).
    remote = beginRemoteFind(remote, "needle", p2.beforeOrdinal);
    remote = completeRemoteFind(remote, remote.seq, "needle", { hits: [], hasMore: true });
    assert.equal(remote.hasMore, false);
    assert.equal(
      nextRemotePageParams({
        remote,
        query: "needle",
        hasMoreHistory: true,
        oldestLoadedOrdinal: 300,
      }),
      null,
    );
  });

  test("M8 regression #5: next-page failure preserves existing hits and error, allows explicit retry, and never auto-loops", () => {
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

    const err = new Error("timeout");
    remote = beginRemoteFind(remote, "needle", p2.beforeOrdinal);
    remote = failRemoteFind(remote, remote.seq, "needle", err);

    const nav = {
      ...createFindNavState(),
      activeKey: "p1-b",
      phase: "remote" as const,
      lastRemoteOrdinal: 250,
      pendingStep: 1 as const,
    };
    const mergedFailed = mergeThreadFindMatches({
      query: "needle",
      localMatches: [{ kind: "local", rowIndex: 1, rowKey: "local-1" }],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 300,
      loadedItemIds: new Set(["local-1"]),
    });

    // Existing page 1 hits + local hits are preserved alongside the error.
    assert.equal(mergedFailed.entries.length, 3);
    assert.equal(mergedFailed.remoteStatus, "failed");
    assert.strictEqual(mergedFailed.remoteError, err);
    // Auto-pagination is disabled on failure (no automatic retry loop).
    assert.equal(mergedFailed.canFetchNextRemotePage, false);
    assert.equal(
      nextRemotePageParams({ remote, query: "needle", hasMoreHistory: true, oldestLoadedOrdinal: 300 }),
      null,
    );
    // Pending step clears cleanly instead of looping.
    const resumed = resumePendingFindStep(nav, mergedFailed);
    assert.ok(resumed);
    assert.equal(resumed.action.kind, "none");
    assert.equal(resumed.nav.pendingStep, null);

    // Explicit user retry re-issues the exact failed cursor (`250`) while still keeping page 1 hits.
    const retryParams = nextRemotePageParams({
      remote,
      query: "needle",
      hasMoreHistory: true,
      oldestLoadedOrdinal: 300,
      retry: true,
    });
    assert.deepEqual(retryParams, { query: "needle", beforeOrdinal: 250 });
    const retried = beginRemoteFind(remote, "needle", retryParams.beforeOrdinal);
    assert.equal(retried.hits.length, 2);
    assert.equal(retried.error, null);
  });

  test("clampFindIndex and stepFindIndex wrap cleanly across combined local + remote totals", () => {
    assert.equal(clampFindIndex(0, 0), null);
    assert.equal(clampFindIndex(-1, 3), null);
    assert.equal(clampFindIndex(5, 3), 2);
    assert.equal(stepFindIndex(0, 0, 1), null);
    assert.equal(stepFindIndex(-1, 3, 1), 0);
    assert.equal(stepFindIndex(-1, 3, -1), 2);
    assert.equal(stepFindIndex(0, 4, 1), 1);
    assert.equal(stepFindIndex(3, 4, 1), 0);
    assert.equal(stepFindIndex(0, 4, -1), 3);
  });
});
