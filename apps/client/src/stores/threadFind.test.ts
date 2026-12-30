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
  type FindNavState,
  invalidateRemoteFind,
  MAX_FIND_GAP_FILL_PAGES,
  mergeThreadFindMatches,
  needsRemoteFindRefresh,
  needsRemoteTopRefresh,
  nextRemotePageParams,
  reconcileFindAfterRemoteLoad,
  resetRemoteFind,
  resumePendingFindStep,
  shouldQueryRemoteHistory,
  stepFindIndex,
  stepThreadFind,
  unqueriedRemoteRanges,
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

  test("detached window searches both newer and older unloaded pages, deduplicates only loaded bounds, and paginates without skipping newer hits", () => {
    // At beginning of thread (`hasMore: false`, `hasNewer: true`): still queries remote from top (`beforeOrdinal: undefined`).
    assert.deepEqual(
      shouldQueryRemoteHistory({ query: "needle", hasMore: false, hasNewer: true, oldestLoadedOrdinal: 1 }),
      { query: "needle", beforeOrdinal: undefined },
    );

    // Middle detached window [100 .. 200] (`hasMore: true`, `hasNewer: true`).
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", undefined);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("newer-1", 500), hit("newer-2", 350), hit("in-window", 150), hit("older-1", 50)],
      hasMore: false,
    });
    assert.equal(remote.coveredTop, true);

    const merged = mergeThreadFindMatches({
      query: "needle",
      localMatches: [{ kind: "local", rowIndex: 2, rowKey: "local-150", ordinal: 150 }],
      remote,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 100,
      hasNewerHistory: true,
      newestLoadedOrdinal: 200,
      loadedItemIds: new Set(["local-150"]),
    });
    assert.equal(merged.localCount, 1);
    assert.equal(merged.remoteCount, 3);
    assert.deepEqual(
      merged.entries.map((e) => (e.kind === "local" ? `L:${e.rowKey}` : `R:${e.itemId}@${e.ordinal}`)),
      ["R:newer-1@500", "R:newer-2@350", "L:local-150", "R:older-1@50"],
    );

    // Pagination in a detached window [100 .. 200]: page 1 stops at ordinal 400 with `hasMore: true`.
    // Must NOT clamp cursor to oldestLoadedOrdinal (100), which would skip [201 .. 399]!
    let paged = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", undefined);
    paged = completeRemoteFind(paged, paged.seq, "needle", {
      hits: [hit("h1", 900), hit("h2", 400)],
      hasMore: true,
    });
    assert.deepEqual(
      nextRemotePageParams({
        remote: paged,
        query: "needle",
        hasMoreHistory: true,
        oldestLoadedOrdinal: 100,
        hasNewerHistory: true,
        newestLoadedOrdinal: 200,
      }),
      { query: "needle", beforeOrdinal: 400 },
    );

    // Page 2 crosses into loaded window [100 .. 200] (lowest 150): jumps cleanly to oldestLoadedOrdinal (100) when hasMoreHistory=true,
    // and stops cleanly when hasMoreHistory=false!
    paged = beginRemoteFind(paged, "needle", 400);
    paged = completeRemoteFind(paged, paged.seq, "needle", {
      hits: [hit("h3", 300), hit("h4", 150)],
      hasMore: true,
    });
    assert.deepEqual(
      nextRemotePageParams({
        remote: paged,
        query: "needle",
        hasMoreHistory: true,
        oldestLoadedOrdinal: 100,
        hasNewerHistory: true,
        newestLoadedOrdinal: 200,
      }),
      { query: "needle", beforeOrdinal: 100 },
    );
    assert.equal(
      nextRemotePageParams({
        remote: paged,
        query: "needle",
        hasMoreHistory: false,
        oldestLoadedOrdinal: 1,
        hasNewerHistory: true,
        newestLoadedOrdinal: 200,
      }),
      null,
    );
    const exhaustedAtStart = mergeThreadFindMatches({
      query: "needle",
      localMatches: [],
      remote: paged,
      hasMoreHistory: false,
      oldestLoadedOrdinal: 1,
      hasNewerHistory: true,
      newestLoadedOrdinal: 200,
      loadedItemIds: new Set(),
    });
    assert.equal(exhaustedAtStart.hasMoreMatches, false);
  });

  test("attached search that detaches after seek triggers top-down refresh and recovers if refresh fails", () => {
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 500);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("old-1", 400), hit("old-2", 50)],
      hasMore: false,
    });
    assert.equal(remote.coveredTop, false);
    assert.equal(needsRemoteTopRefresh({ remote, query: "needle", hasNewerHistory: false }), false);
    assert.equal(needsRemoteTopRefresh({ remote, query: "needle", hasNewerHistory: true }), true);

    // Top-down refresh fails: must preserve older hits, keep coveredTop=false, and allow explicit retry.
    const started = beginRemoteFind(remote, "needle", undefined);
    assert.equal(started.coveredTop, false);
    const failed = failRemoteFind(started, started.seq, "needle", new Error("net"));
    assert.equal(failed.coveredTop, false);
    assert.equal(needsRemoteTopRefresh({ remote: failed, query: "needle", hasNewerHistory: true }), false);
    assert.deepEqual(
      nextRemotePageParams({
        remote: failed,
        query: "needle",
        hasMoreHistory: false,
        oldestLoadedOrdinal: 1,
        hasNewerHistory: true,
        newestLoadedOrdinal: 100,
        retry: true,
      }),
      { query: "needle", beforeOrdinal: undefined },
    );

    // Retry succeeds and merges newer hits [580, 520] with older hits [400, 50].
    const retrying = beginRemoteFind(failed, "needle", undefined);
    const refreshed = completeRemoteFind(retrying, retrying.seq, "needle", {
      hits: [hit("top-1", 580), hit("top-2", 520), hit("old-1", 400), hit("old-2", 50)],
      hasMore: false,
    });
    assert.equal(refreshed.coveredTop, true);
    assert.equal(refreshed.hasMore, false);
    assert.deepEqual(
      refreshed.hits.map((h) => h.itemId),
      ["top-1", "top-2", "old-1", "old-2"],
    );
  });

  test("M4: stepping backward or forward across unqueried remote gap fills the gap first without skipping intermediate hits", () => {
    // Reading window [100 .. 200] with local hit at 150.
    // Page 1 from top (`beforeOrdinal: undefined`) returns hits down to 400 (`hasMore: true`), leaving two unqueried gaps:
    //   [201, 400) between the loaded window and page 1's floor, and [1, 100) older than the loaded window.
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", undefined);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("r900", 900), hit("r400", 400)],
      hasMore: true,
    });

    const local150 = { kind: "local" as const, rowIndex: 5, rowKey: "m150", ordinal: 150 };
    const buildMerged = (r: typeof remote, dismissed?: ReadonlySet<string>) =>
      mergeThreadFindMatches({
        query: "needle",
        localMatches: [local150],
        remote: r,
        hasMoreHistory: true,
        oldestLoadedOrdinal: 100,
        hasNewerHistory: true,
        newestLoadedOrdinal: 200,
        loadedItemIds: new Set(["m150"]),
        dismissedRemoteIds: dismissed,
      });

    assert.deepEqual(
      unqueriedRemoteRanges({
        remote,
        query: "needle",
        hasMoreHistory: true,
        oldestLoadedOrdinal: 100,
        hasNewerHistory: true,
        newestLoadedOrdinal: 200,
      }),
      [
        { start: 201, end: 400 },
        { start: 1, end: 100 },
      ],
    );

    const merged1 = buildMerged(remote);
    assert.deepEqual(
      merged1.entries.map((e) => (e.kind === "local" ? `L:${e.rowKey}` : `R:${e.itemId}@${e.ordinal}`)),
      ["R:r900@900", "R:r400@400", "L:m150"],
    );

    // 1) Backward (⇧Enter, step = -1) from L:m150 MUST NOT jump straight to R:r400@400!
    //    It must request the unqueried gap [201, 400) with `beforeOrdinal: 400` and preserve `pendingStep: -1`.
    let nav = createFindNavState(local150);
    const backStep1 = stepThreadFind(nav, merged1, -1);
    assert.deepEqual(backStep1.action, { kind: "fetch_next_remote_page", beforeOrdinal: 400 });
    assert.equal(backStep1.nav.pendingStep, -1);
    assert.equal(backStep1.nav.gapFillPages, 1);
    nav = backStep1.nav;

    // Gap page 2 returns [300, 250] with `hasMore: true`: gap [201, 250) still remains between 150 and 250!
    // Resuming `pendingStep: -1` must fetch `beforeOrdinal: 250` before landing on 250 (in case 220 exists).
    remote = beginRemoteFind(remote, "needle", 400);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("r300", 300), hit("r250", 250)],
      hasMore: true,
    });
    const merged2 = buildMerged(remote);
    const resumed2 = resumePendingFindStep(nav, merged2);
    assert.ok(resumed2);
    assert.deepEqual(resumed2.action, { kind: "fetch_next_remote_page", beforeOrdinal: 250 });
    assert.equal(resumed2.nav.pendingStep, -1);
    assert.equal(resumed2.nav.gapFillPages, 2);
    nav = resumed2.nav;

    // Gap page 3 returns [180 (inside loaded window, deduped), 80] with `hasMore: false` -> gap [201, 250) is now closed!
    // Resuming `pendingStep: -1` MUST land on the exact nearest newer hit `R:r250@250`!
    remote = beginRemoteFind(remote, "needle", 250);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("in-win-180", 180), hit("r80", 80)],
      hasMore: false,
    });
    const merged3 = buildMerged(remote);
    const resumed3 = resumePendingFindStep(nav, merged3);
    assert.ok(resumed3);
    assert.equal(resumed3.action.kind, "jump_remote");
    if (resumed3.action.kind === "jump_remote") assert.equal(resumed3.action.entry.itemId, "r250");
    assert.equal(resumed3.nav.pendingStep, null);

    // Subsequent backward steps continue in exact nearest order: 250 -> 300 -> 400.
    const next300 = stepThreadFind(resumed3.nav, merged3, -1);
    assert.equal(next300.action.kind, "jump_remote");
    if (next300.action.kind === "jump_remote") assert.equal(next300.action.entry.itemId, "r300");
    const next400 = stepThreadFind(next300.nav, merged3, -1);
    assert.equal(next400.action.kind, "jump_remote");
    if (next400.action.kind === "jump_remote") assert.equal(next400.action.entry.itemId, "r400");

    // 2) Reverse direction: forward (Enter, step = +1) from R:r400@400 across the SAME gap [201, 400).
    let fwdRemote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", undefined);
    fwdRemote = completeRemoteFind(fwdRemote, fwdRemote.seq, "needle", {
      hits: [hit("r900", 900), hit("r400", 400)],
      hasMore: true,
    });
    const fwdMerged1 = buildMerged(fwdRemote);
    let fwdNav: FindNavState = {
      ...createFindNavState(),
      activeKey: "r400",
      phase: "remote",
      lastRemoteOrdinal: 400,
    };
    const fwdStep = stepThreadFind(fwdNav, fwdMerged1, 1);
    assert.deepEqual(fwdStep.action, { kind: "fetch_next_remote_page", beforeOrdinal: 400 });
    assert.equal(fwdStep.nav.pendingStep, 1);
    fwdNav = fwdStep.nav;

    // Gap page returns [300, 250] (`hasMore: true`). Because [300, 400) is now fully covered, resuming `+1`
    // immediately lands on `R:r300@300` without needing to fetch [201, 250) yet!
    fwdRemote = beginRemoteFind(fwdRemote, "needle", 400);
    fwdRemote = completeRemoteFind(fwdRemote, fwdRemote.seq, "needle", {
      hits: [hit("r300", 300), hit("r250", 250)],
      hasMore: true,
    });
    const fwdMerged2 = buildMerged(fwdRemote);
    const fwdResumed = resumePendingFindStep(fwdNav, fwdMerged2);
    assert.ok(fwdResumed);
    assert.equal(fwdResumed.action.kind, "jump_remote");
    if (fwdResumed.action.kind === "jump_remote") assert.equal(fwdResumed.action.entry.itemId, "r300");
    assert.equal(fwdResumed.nav.pendingStep, null);

    // 3) Forward (Enter, step = +1) from L:m150 past the local tail directly targets older gap [1, 100)
    //    using `beforeOrdinal: 100` (NOT 400), while keeping [201, 400) intact as unqueried!
    let tailRemote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", undefined);
    tailRemote = completeRemoteFind(tailRemote, tailRemote.seq, "needle", {
      hits: [hit("r900", 900), hit("r400", 400)],
      hasMore: true,
    });
    const tailMerged1 = buildMerged(tailRemote);
    const tailStep = stepThreadFind(createFindNavState(local150), tailMerged1, 1);
    assert.deepEqual(tailStep.action, { kind: "fetch_next_remote_page", beforeOrdinal: 100 });
    assert.equal(tailStep.nav.pendingStep, 1);

    tailRemote = beginRemoteFind(tailRemote, "needle", 100);
    tailRemote = completeRemoteFind(tailRemote, tailRemote.seq, "needle", {
      hits: [hit("r80", 80)],
      hasMore: false,
    });
    const tailMerged2 = buildMerged(tailRemote);
    // [201, 400) is still unqueried!
    assert.deepEqual(tailMerged2.unqueriedRanges, [{ start: 201, end: 400 }]);
    const tailResumed = resumePendingFindStep(tailStep.nav, tailMerged2);
    assert.ok(tailResumed);
    assert.equal(tailResumed.action.kind, "jump_remote");
    if (tailResumed.action.kind === "jump_remote") assert.equal(tailResumed.action.entry.itemId, "r80");
  });

  test("M4: gap fill failure allows explicit retry without auto-loop, collapsed remote cursor crosses gap, and gap fill is bounded", () => {
    const local150 = { kind: "local" as const, rowIndex: 5, rowKey: "m150", ordinal: 150 };
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", undefined);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("r900", 900), hit("r400", 400)],
      hasMore: true,
    });

    const merge = (r: typeof remote, dismissed?: ReadonlySet<string>) =>
      mergeThreadFindMatches({
        query: "needle",
        localMatches: [local150],
        remote: r,
        hasMoreHistory: true,
        oldestLoadedOrdinal: 100,
        hasNewerHistory: true,
        newestLoadedOrdinal: 200,
        loadedItemIds: new Set(["m150"]),
        dismissedRemoteIds: dismissed,
      });

    // 1) Failure + explicit retry preserves searchedRanges and never auto-retries.
    const step1 = stepThreadFind(createFindNavState(local150), merge(remote), -1);
    assert.deepEqual(step1.action, { kind: "fetch_next_remote_page", beforeOrdinal: 400 });
    const reqErr = new Error("rpc timeout");
    const loading = beginRemoteFind(remote, "needle", 400);
    const failed = failRemoteFind(loading, loading.seq, "needle", reqErr);
    const mergedFailed = merge(failed);
    assert.equal(mergedFailed.remoteStatus, "failed");
    assert.deepEqual(mergedFailed.unqueriedRanges, [
      { start: 201, end: 400 },
      { start: 1, end: 100 },
    ]);
    // Resuming on failure clears pendingStep (no auto-retry loop).
    const resumedFail = resumePendingFindStep(step1.nav, mergedFailed);
    assert.ok(resumedFail);
    assert.equal(resumedFail.action.kind, "none");
    assert.equal(resumedFail.nav.pendingStep, null);

    // Pressing the same direction again from L:m150 MUST stay on m150 without jumping over unqueried [201, 400) to 400!
    const repeatSameDir = stepThreadFind(resumedFail.nav, mergedFailed, -1);
    assert.equal(repeatSameDir.action.kind, "none");
    assert.equal(repeatSameDir.nav.activeKey, "m150");
    assert.equal(repeatSameDir.nav.pendingStep, null);

    // Reverse direction from R:400 across the same failed gap [201, 400) also stays put instead of jumping to m150.
    const navAt400: FindNavState = {
      ...createFindNavState(),
      activeKey: "r400",
      phase: "remote",
      lastRemoteOrdinal: 400,
    };
    const crossFrom400 = stepThreadFind(navAt400, mergedFailed, 1);
    assert.equal(crossFrom400.action.kind, "none");
    assert.equal(crossFrom400.nav.activeKey, "r400");

    // Confirmed contiguous hits (e.g. R:900 <-> R:400 inside covered [400, Infinity), or local hits inside [100, 200])
    // remain freely navigable in both directions even while [201, 400) is failed.
    const contiguousUp = stepThreadFind(navAt400, mergedFailed, -1);
    assert.equal(contiguousUp.action.kind, "jump_remote");
    if (contiguousUp.action.kind === "jump_remote") assert.equal(contiguousUp.action.entry.itemId, "r900");
    const contiguousDown = stepThreadFind(contiguousUp.nav, mergedFailed, 1);
    assert.equal(contiguousDown.action.kind, "jump_remote");
    if (contiguousDown.action.kind === "jump_remote") assert.equal(contiguousDown.action.entry.itemId, "r400");

    const local180 = { kind: "local" as const, rowIndex: 8, rowKey: "m180", ordinal: 180 };
    const mergedFailedTwoLocals = mergeThreadFindMatches({
      query: "needle",
      localMatches: [local180, local150],
      remote: failed,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 100,
      hasNewerHistory: true,
      newestLoadedOrdinal: 200,
      loadedItemIds: new Set(["m180", "m150"]),
    });
    const localStepUp = stepThreadFind(createFindNavState(local150), mergedFailedTwoLocals, -1);
    assert.equal(localStepUp.action.kind, "focus_local");
    if (localStepUp.action.kind === "focus_local") assert.equal(localStepUp.action.entry.rowKey, "m180");
    const localStepBlocked = stepThreadFind(localStepUp.nav, mergedFailedTwoLocals, -1);
    assert.equal(localStepBlocked.action.kind, "none");
    assert.equal(localStepBlocked.nav.activeKey, "m180");

    // Collapsed/invisible remote cursor at 400 stepping across failed [201, 400) stays put (never skips to 150),
    // while stepping backward into confirmed [400, Infinity) still lands on R:900.
    const collapsedAt400: FindNavState = {
      ...createFindNavState(),
      activeKey: null,
      phase: "remote",
      lastRemoteOrdinal: 400,
      dismissedRemoteIds: new Set(["r400"]),
    };
    const mergedFailedCollapsed = merge(failed, collapsedAt400.dismissedRemoteIds);
    assert.equal(stepThreadFind(collapsedAt400, mergedFailedCollapsed, 1).action.kind, "none");
    const collapsedTo900 = stepThreadFind(collapsedAt400, mergedFailedCollapsed, -1);
    assert.equal(collapsedTo900.action.kind, "jump_remote");
    if (collapsedTo900.action.kind === "jump_remote") assert.equal(collapsedTo900.action.entry.itemId, "r900");

    // Explicit retry re-issues `beforeOrdinal: 400`, succeeds, and unblocks stepping onto R:250.
    const retryParams = nextRemotePageParams({
      remote: failed,
      query: "needle",
      hasMoreHistory: true,
      oldestLoadedOrdinal: 100,
      hasNewerHistory: true,
      newestLoadedOrdinal: 200,
      retry: true,
    });
    assert.deepEqual(retryParams, { query: "needle", beforeOrdinal: 400 });
    const retrying = beginRemoteFind(failed, "needle", retryParams.beforeOrdinal);
    const recovered = completeRemoteFind(retrying, retrying.seq, "needle", {
      hits: [hit("r300", 300), hit("r250", 250)],
      hasMore: false,
    });
    const afterRetryStep = stepThreadFind(resumedFail.nav, merge(recovered), -1);
    assert.equal(afterRetryStep.action.kind, "jump_remote");
    if (afterRetryStep.action.kind === "jump_remote") assert.equal(afterRetryStep.action.entry.itemId, "r250");

    // 2) Collapsed/invisible remote hit (`phase === "remote"`, `activeKey === null`, `lastRemoteOrdinal === 400`)
    //    crossing an unqueried gap [201, 400) when stepping forward (+1) fills the gap before falling back to local 150.
    const collapsedNav = {
      ...createFindNavState(),
      activeKey: null,
      phase: "remote" as const,
      lastRemoteOrdinal: 400,
      dismissedRemoteIds: new Set(["r400"]),
    };
    const mergedCollapsed = merge(remote, collapsedNav.dismissedRemoteIds);
    const collapsedStep = stepThreadFind(collapsedNav, mergedCollapsed, 1);
    assert.deepEqual(collapsedStep.action, { kind: "fetch_next_remote_page", beforeOrdinal: 400 });
    assert.equal(collapsedStep.nav.pendingStep, 1);

    // 3) Bounded gap-fill cap (`MAX_FIND_GAP_FILL_PAGES`): an enormous unclosed gap stops auto-chaining at the cap.
    let boundedRemote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", undefined);
    boundedRemote = completeRemoteFind(boundedRemote, boundedRemote.seq, "needle", {
      hits: [hit("top", 5000)],
      hasMore: true,
    });
    let boundedNav = createFindNavState(local150);
    let action = stepThreadFind(boundedNav, merge(boundedRemote), -1);
    let fetches = 0;
    while (action.action.kind === "fetch_next_remote_page") {
      fetches++;
      const cursor = action.action.beforeOrdinal;
      assert.ok(cursor !== undefined);
      boundedRemote = beginRemoteFind(boundedRemote, "needle", cursor);
      boundedRemote = completeRemoteFind(boundedRemote, boundedRemote.seq, "needle", {
        hits: [hit(`p${fetches}`, cursor - 100)],
        hasMore: true,
      });
      const resumed = resumePendingFindStep(action.nav, merge(boundedRemote));
      assert.ok(resumed);
      action = resumed;
    }
    assert.equal(fetches, MAX_FIND_GAP_FILL_PAGES);
    assert.equal(action.action.kind, "none");
    assert.equal(action.nav.pendingStep, null);
    boundedNav = action.nav;
    assert.equal(boundedNav.gapFillPages, 0);
  });

  test("detached top coverage invalidation on background reply 501, rollback, stale in-flight protection, error retry, and reconnect", () => {
    const local150 = { kind: "local" as const, rowIndex: 5, rowKey: "m150", ordinal: 150 };
    // Detached window [100, 200]; top page covered [400, Infinity) with hits [450, 400],
    // older page covered [1, 100) with hit [80].
    let remote = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", undefined);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("r450", 450), hit("r400", 400)],
      hasMore: true,
    });
    remote = beginRemoteFind(remote, "needle", 100);
    remote = completeRemoteFind(remote, remote.seq, "needle", {
      hits: [hit("r80", 80)],
      hasMore: false,
    });
    assert.equal(remote.coveredTop, true);
    assert.equal(needsRemoteTopRefresh({ remote, query: "needle", hasNewerHistory: true }), false);
    assert.equal(
      needsRemoteFindRefresh({ remote, query: "needle", hasMoreHistory: true, hasNewerHistory: true }),
      false,
    );

    // 1) Background assistant reply persisted at 501: trims [400, Infinity) -> [400, 501), keeps [1, 100) & hits [450, 400, 80].
    const after501 = invalidateRemoteFind(remote, { fromOrdinal: 501, itemId: "r501" });
    assert.equal(after501.coveredTop, false);
    assert.deepEqual(
      after501.hits.map((h) => h.itemId),
      ["r450", "r400", "r80"],
    );
    assert.deepEqual(
      unqueriedRemoteRanges({
        remote: after501,
        query: "needle",
        hasMoreHistory: true,
        oldestLoadedOrdinal: 100,
        hasNewerHistory: true,
        newestLoadedOrdinal: 200,
      }),
      [
        { start: 501, end: Infinity },
        { start: 201, end: 400 },
      ],
    );
    assert.equal(needsRemoteTopRefresh({ remote: after501, query: "needle", hasNewerHistory: true }), true);
    assert.equal(
      needsRemoteFindRefresh({ remote: after501, query: "needle", hasMoreHistory: true, hasNewerHistory: true }),
      true,
    );

    // Top refresh returns [501, 450, 400] (`hasMore: true`): merges cleanly in descending order and preserves r80.
    const refreshing = beginRemoteFind(after501, "needle", undefined);
    const refreshed = completeRemoteFind(refreshing, refreshing.seq, "needle", {
      hits: [hit("r501", 501), hit("r450", 450), hit("r400", 400)],
      hasMore: true,
    });
    assert.equal(refreshed.coveredTop, true);
    assert.deepEqual(
      refreshed.hits.map((h) => h.itemId),
      ["r501", "r450", "r400", "r80"],
    );
    assert.equal(needsRemoteTopRefresh({ remote: refreshed, query: "needle", hasNewerHistory: true }), false);

    // 2) Rollback from 450: immediately drops r501 and r450 while keeping r400 and r80 and trimming coverage to [400, 450).
    const rolled = invalidateRemoteFind(refreshed, { fromOrdinal: 450, dropHitsFrom: true });
    assert.equal(rolled.coveredTop, false);
    assert.deepEqual(
      rolled.hits.map((h) => h.itemId),
      ["r400", "r80"],
    );
    assert.deepEqual(
      unqueriedRemoteRanges({
        remote: rolled,
        query: "needle",
        hasMoreHistory: true,
        oldestLoadedOrdinal: 100,
        hasNewerHistory: true,
        newestLoadedOrdinal: 200,
      }),
      [
        { start: 450, end: Infinity },
        { start: 201, end: 400 },
      ],
    );
    const postRollbackReq = beginRemoteFind(rolled, "needle", undefined);
    const postRollbackDone = completeRemoteFind(postRollbackReq, postRollbackReq.seq, "needle", {
      hits: [hit("r400", 400)],
      hasMore: true,
    });
    assert.equal(postRollbackDone.coveredTop, true);
    assert.deepEqual(
      postRollbackDone.hits.map((h) => h.itemId),
      ["r400", "r80"],
    );

    // 3) Stale in-flight request write-back prevention vs disjoint pagination protection:
    // 3a) Overlapping top request (`beforeOrdinal: undefined`) is cancelled (`seq++`, status -> "idle") when 501 arrives;
    //     its late response is discarded!
    const inFlightTop = beginRemoteFind(remote, "needle", undefined);
    const invalidatedTop = invalidateRemoteFind(inFlightTop, { fromOrdinal: 501, itemId: "r501" });
    assert.equal(invalidatedTop.seq, inFlightTop.seq + 1);
    assert.equal(invalidatedTop.status, "idle");
    assert.equal(
      needsRemoteFindRefresh({
        remote: invalidatedTop,
        query: "needle",
        hasMoreHistory: true,
        hasNewerHistory: true,
      }),
      true,
    );
    assert.strictEqual(
      completeRemoteFind(invalidatedTop, inFlightTop.seq, "needle", {
        hits: [hit("r450", 450), hit("r400", 400)],
        hasMore: true,
      }),
      invalidatedTop,
    );

    // 3b) Disjoint gap-fill request (`beforeOrdinal: 400`) is NOT cancelled when 501 arrives (`400 <= 501`):
    //     completes its page cleanly and then schedules top refresh without losing [300, 250].
    const inFlightGap = beginRemoteFind(remote, "needle", 400);
    const invalidatedDisjoint = invalidateRemoteFind(inFlightGap, { fromOrdinal: 501, itemId: "r501" });
    assert.equal(invalidatedDisjoint.seq, inFlightGap.seq);
    assert.equal(invalidatedDisjoint.status, "loading");
    assert.equal(invalidatedDisjoint.coveredTop, false);
    const gapDone = completeRemoteFind(invalidatedDisjoint, inFlightGap.seq, "needle", {
      hits: [hit("r300", 300), hit("r250", 250)],
      hasMore: true,
    });
    assert.equal(gapDone.status, "ready");
    assert.equal(gapDone.coveredTop, false);
    assert.deepEqual(
      gapDone.hits.map((h) => h.itemId),
      ["r450", "r400", "r300", "r250", "r80"],
    );
    assert.equal(needsRemoteTopRefresh({ remote: gapDone, query: "needle", hasNewerHistory: true }), true);

    // 4) Failed state preservation: disjoint 501 does NOT auto-retry a failed 400 request; rollback past 400 clamps retry cursor.
    const failedGap = failRemoteFind(inFlightGap, inFlightGap.seq, "needle", new Error("timeout"));
    const failedAfter501 = invalidateRemoteFind(failedGap, { fromOrdinal: 501, itemId: "r501" });
    assert.equal(failedAfter501.status, "failed");
    assert.equal(failedAfter501.lastRequestedBeforeOrdinal, 400);
    assert.equal(
      needsRemoteFindRefresh({ remote: failedAfter501, query: "needle", hasMoreHistory: true, hasNewerHistory: true }),
      false,
    );
    const failedAfterRollback = invalidateRemoteFind(failedGap, { fromOrdinal: 300, dropHitsFrom: true });
    assert.equal(failedAfterRollback.status, "failed");
    assert.equal(failedAfterRollback.lastRequestedBeforeOrdinal, undefined);
    assert.deepEqual(
      nextRemotePageParams({
        remote: failedAfterRollback,
        query: "needle",
        hasMoreHistory: true,
        oldestLoadedOrdinal: 100,
        hasNewerHistory: true,
        newestLoadedOrdinal: 200,
        retry: true,
      }),
      { query: "needle", beforeOrdinal: undefined },
    );

    // 5) Attached window [400, 500] ignores new live 501 (returns exact same reference, zero RPC churn).
    let attached = beginRemoteFind(EMPTY_REMOTE_FIND_STATE, "needle", 400);
    attached = completeRemoteFind(attached, attached.seq, "needle", {
      hits: [hit("r200", 200)],
      hasMore: false,
    });
    assert.strictEqual(invalidateRemoteFind(attached, { fromOrdinal: 501, itemId: "r501" }), attached);

    // 6) Reconnect snapshot invalidation (`fromOrdinal: 1`): replaces ghost hits in refreshed range while preserving unaffected older hits.
    const reconnected = invalidateRemoteFind(refreshed, { fromOrdinal: 1 });
    assert.equal(reconnected.coveredTop, false);
    assert.deepEqual(
      reconnected.hits.map((h) => h.itemId),
      ["r501", "r450", "r400", "r80"],
    );
    const afterReconnectReq = beginRemoteFind(reconnected, "needle", undefined);
    // Suppose r450 was deleted/edited during disconnect; Host returns [501, 400] with hasMore=true (`coveredRange=[400, Infinity)`).
    const afterReconnectDone = completeRemoteFind(afterReconnectReq, afterReconnectReq.seq, "needle", {
      hits: [hit("r501", 501), hit("r400", 400)],
      hasMore: true,
    });
    assert.deepEqual(
      afterReconnectDone.hits.map((h) => h.itemId),
      ["r501", "r400", "r80"],
    );
    const mergedAfterReconnect = mergeThreadFindMatches({
      query: "needle",
      localMatches: [local150],
      remote: afterReconnectDone,
      hasMoreHistory: true,
      oldestLoadedOrdinal: 100,
      hasNewerHistory: true,
      newestLoadedOrdinal: 200,
      loadedItemIds: new Set(["m150"]),
    });
    assert.deepEqual(
      mergedAfterReconnect.entries.map((e) => (e.kind === "local" ? `L:${e.rowKey}` : `R:${e.itemId}`)),
      ["R:r501", "R:r400", "L:m150", "R:r80"],
    );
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
