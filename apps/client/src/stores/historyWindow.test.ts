import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setImmediate as settleRequests } from "node:timers/promises";
import type { Item, LiveItem, OrchestrationEvent, Turn } from "@suco/protocol";
import { fromHistory, orderedEntries, type ConversationState } from "./conversation.ts";
import { estimateConversationBytes, trimConversationToTail, WORK_RUN_OVERHEAD_BYTES } from "./conversationBudget.ts";
import { visibleProtectionOrdinalRange } from "./historyAnchor.ts";
import { STALLED_HISTORY } from "./historyLoader.ts";
import { createHistoryScrollNavigation } from "./historyScrollNavigation.ts";
import { compactHistoryWork } from "./historyWorkRuns.ts";
import { buildRows } from "./messageRows.ts";
import {
  appendWindowPage,
  createHistoryReaderCore,
  LEGACY_HISTORY_WINDOW,
  pagingTrimLimitsForPressure,
  prependWindowPage,
  sliceAnchorWindow,
  stateFromAroundPage,
  stitchWithLiveTail,
  trimWindowAroundViewport,
  trimWindowForPaging,
  viewportTrimLimitsForPressure,
  visibleHistoryLoad,
  windowBounds,
  windowContainsOrdinal,
  type ThreadHistoryPage,
  type ThreadHistoryQuery,
  type WindowReaderLoad,
} from "./historyWindow.ts";
import { AnchorPrefetcher, HistoryWindowCache } from "./historyWindowCache.ts";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";

const MODEL = { provider: "codex", model: "gpt-6.3-astra", effort: null, speed: null, ultracode: false } as const;

function makeTurn(threadId: string, ordinal: number, status: Turn["status"] = "completed"): Turn {
  return {
    id: `${threadId}-turn-${ordinal}`,
    threadId,
    ordinal,
    status,
    requestedBy: "user",
    model: MODEL,
    appliedEffort: null,
    freshContext: false,
    taskId: null,
    generation: null,
    workspaceId: "ws-1",
    workspaceVersion: 1,
    nativeTurnId: null,
    createdAt: ordinal * 1000,
    startedAt: ordinal * 1000,
    completedAt: status === "completed" ? ordinal * 1000 + 100 : null,
    error: null,
    usage: null,
    handoff: null,
    interruptRequestedAt: null,
    undoneAt: null,
    guest: null,
    checklist: null,
  };
}

function makeItem(threadId: string, ordinal: number, text = `msg-${ordinal}`, turnOrdinal = ordinal): Item {
  return {
    id: `${threadId}-i-${ordinal}`,
    threadId,
    turnId: `${threadId}-turn-${turnOrdinal}`,
    ordinal,
    kind: "assistant_message",
    text,
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
  };
}

function makePage(
  threadId: string,
  from: number,
  to: number,
  options: {
    sequence?: number;
    hasMore?: boolean;
    hasNewer?: boolean;
    textLen?: number;
    runningLastTurn?: boolean;
  } = {},
): ThreadHistoryPage {
  const turns: Turn[] = [];
  const items: Item[] = [];
  for (let o = from; o <= to; o++) {
    const status = options.runningLastTurn && o === to ? "running" : "completed";
    turns.push(makeTurn(threadId, o, status));
    items.push(makeItem(threadId, o, options.textLen ? "x".repeat(options.textLen) : `msg-${o}`));
  }
  return {
    sequence: options.sequence ?? 10,
    threadId,
    turns,
    items,
    requests: [],
    hasMore: options.hasMore ?? from > 1,
    ...(options.hasNewer !== undefined ? { hasNewer: options.hasNewer } : {}),
  };
}

function itemEvent(sequence: number, item: Item): OrchestrationEvent {
  return {
    sequence,
    eventId: `e-${sequence}`,
    occurredAt: sequence * 100,
    commandId: null,
    type: "item.recorded",
    payload: { item },
  } as OrchestrationEvent;
}

function rollbackEvent(
  sequence: number,
  threadId: string,
  fromTurnOrdinal: number,
  fromOrdinal: number,
): OrchestrationEvent {
  return {
    sequence,
    eventId: `e-${sequence}`,
    occurredAt: sequence * 100,
    commandId: null,
    type: "thread.rolledBack",
    payload: {
      threadId,
      fromTurnOrdinal,
      fromOrdinal,
      conversations: [],
      contextClearPending: false,
      promoted: [],
      lastTaskNumber: null,
      rolledBackAt: sequence * 100,
    },
  } as OrchestrationEvent;
}

function deleteEvent(sequence: number, threadId: string): OrchestrationEvent {
  return {
    sequence,
    eventId: `e-${sequence}`,
    occurredAt: sequence * 100,
    commandId: null,
    type: "thread.deleted",
    payload: { threadId },
  } as OrchestrationEvent;
}

function assertContiguousOrdinals(items: ReadonlyMap<string, Item>): { min: number; max: number } {
  const ordinals = [...items.values()].map((item) => item.ordinal).toSorted((a, b) => a - b);
  assert.ok(ordinals.length > 0, "expected non-empty window");
  for (let i = 1; i < ordinals.length; i++) {
    assert.equal(ordinals[i], ordinals[i - 1]! + 1, `ordinal hole between ${ordinals[i - 1]} and ${ordinals[i]}`);
  }
  return { min: ordinals[0]!, max: ordinals.at(-1)! };
}

describe("historyWindow pure operations", () => {
  test("windowContainsOrdinal checks bounds and exhausted edges accurately", () => {
    const middle = fromHistory(makePage("t1", 50, 100, { hasMore: true, hasNewer: true }));
    assert.equal(windowContainsOrdinal(middle, 49), false);
    assert.equal(windowContainsOrdinal(middle, 50), true);
    assert.equal(windowContainsOrdinal(middle, 75), true);
    assert.equal(windowContainsOrdinal(middle, 100), true);
    assert.equal(windowContainsOrdinal(middle, 101), false);

    const suffix = fromHistory(makePage("t1", 50, 100, { hasMore: true, hasNewer: false }));
    assert.equal(windowContainsOrdinal(suffix, 49), false);
    assert.equal(windowContainsOrdinal(suffix, 150), true);

    const prefix = fromHistory(makePage("t1", 1, 50, { hasMore: false, hasNewer: true }));
    assert.equal(windowContainsOrdinal(prefix, 1), true);
    assert.equal(windowContainsOrdinal(prefix, 51), false);

    const emptyAll = fromHistory({
      sequence: 1,
      threadId: "t1",
      turns: [],
      items: [],
      requests: [],
      hasMore: false,
      hasNewer: false,
    });
    assert.equal(windowContainsOrdinal(emptyAll, 5), true);
  });

  test("stateFromAroundPage replays buffered events and rejects empty stalled boundaries", () => {
    const around = makePage("t1", 50, 60, { sequence: 10, hasMore: true, hasNewer: true });
    const inWindowUpdate = itemEvent(11, makeItem("t1", 55, "updated-55"));
    const futureOut = itemEvent(12, makeItem("t1", 99, "outside-99"));
    const state = stateFromAroundPage(around, [inWindowUpdate, futureOut]);
    assert.equal((state.items.get("t1-i-55") as Extract<Item, { kind: "assistant_message" }>).text, "updated-55");
    assert.equal(state.items.has("t1-i-99"), false);
    assert.equal(state.hasNewer, true);

    assert.throws(
      () =>
        stateFromAroundPage({
          sequence: 10,
          threadId: "t1",
          turns: [],
          items: [],
          requests: [],
          hasMore: true,
          hasNewer: false,
        }),
      (err) => err === STALLED_HISTORY,
    );
    assert.throws(
      () =>
        stateFromAroundPage({
          sequence: 10,
          threadId: "t1",
          turns: [],
          items: [],
          requests: [],
          hasMore: false,
          hasNewer: true,
        }),
      (err) => err === STALLED_HISTORY,
    );
  });

  test("prependWindowPage preserves hasNewer/newestOrdinal and replays buffered events including rollback", () => {
    const initial = fromHistory(makePage("t1", 101, 150, { sequence: 20, hasMore: true, hasNewer: true }));
    const olderPage = makePage("t1", 51, 100, { sequence: 22, hasMore: true });
    const updated80 = itemEvent(23, makeItem("t1", 80, "updated-80"));
    const future200 = itemEvent(24, makeItem("t1", 200, "outside-newer"));

    const merged = prependWindowPage(initial, olderPage, [updated80, future200], 101);
    assert.equal(merged.hasMore, true);
    assert.equal(merged.hasNewer, true);
    assert.equal(merged.oldestOrdinal, 51);
    assert.equal(windowBounds(merged).newest, 150);
    assert.equal((merged.items.get("t1-i-80") as Extract<Item, { kind: "assistant_message" }>).text, "updated-80");
    assert.equal(merged.items.has("t1-i-200"), false);

    // Non-advancing cursor throws STALLED_HISTORY.
    assert.throws(
      () => prependWindowPage(initial, makePage("t1", 101, 110, { sequence: 25, hasMore: true }), [], 101),
      (err) => err === STALLED_HISTORY,
    );
  });

  test("appendWindowPage detects legacy Host, enforces forward progress, preserves hasMore, and re-attaches without gap", () => {
    const detached = fromHistory(makePage("t1", 1, 50, { sequence: 20, hasMore: false, hasNewer: true }));

    // Legacy Host omits hasNewer -> must refuse merge.
    const legacyTail = makePage("t1", 901, 1000, { sequence: 21, hasMore: true });
    assert.throws(
      () => appendWindowPage(detached, legacyTail, [], 50),
      (err) => err === LEGACY_HISTORY_WINDOW,
    );

    // Stalled forward cursor (hasNewer: true without advancing newestOrdinal) -> throws STALLED_HISTORY.
    assert.throws(
      () =>
        appendWindowPage(
          detached,
          { sequence: 22, threadId: "t1", turns: [], items: [], requests: [], hasMore: true, hasNewer: true },
          [],
          50,
        ),
      (err) => err === STALLED_HISTORY,
    );

    // Mid-way page keeps hasMore=false (from state, NOT page.hasMore=true!) and hasNewer=true.
    const page2 = makePage("t1", 51, 80, { sequence: 25, hasMore: true, hasNewer: true });
    const mid = appendWindowPage(detached, page2, [], 50);
    assert.equal(mid.hasMore, false);
    assert.equal(mid.hasNewer, true);
    assert.equal(mid.oldestOrdinal, 1);
    assert.equal(windowBounds(mid).newest, 80);

    // Final page with hasNewer: false + buffered live event 101 re-attaches seamlessly with zero gap.
    const page3 = makePage("t1", 81, 100, { sequence: 30, hasMore: true, hasNewer: false });
    const live101 = itemEvent(31, makeItem("t1", 101, "live-101"));
    const attached = appendWindowPage(mid, page3, [live101], 80);
    assert.equal(attached.hasMore, false);
    assert.equal(attached.hasNewer, undefined);
    assert.equal(attached.oldestOrdinal, 1);
    assert.equal(windowBounds(attached).newest, 101);
    assert.equal(attached.items.has("t1-i-101"), true);
    assert.equal(attached.sequence, 31);
  });

  test("stitchWithLiveTail adopts, stitches microtask-raced tail, and never creates a hole", () => {
    const win = fromHistory(makePage("t1", 50, 100, { sequence: 30, hasMore: true, hasNewer: false }));
    const widerLive = fromHistory(makePage("t1", 40, 102, { sequence: 32, hasMore: true, hasNewer: false }));
    const adopted = stitchWithLiveTail(win, widerLive);
    assert.equal(adopted.kind, "adoptLive");
    assert.equal(adopted.state, widerLive);

    const overlappingLive = fromHistory(makePage("t1", 80, 102, { sequence: 32, hasMore: true, hasNewer: false }));
    const stitched = stitchWithLiveTail(win, overlappingLive);
    assert.equal(stitched.kind, "stitched");
    assert.equal(stitched.state.oldestOrdinal, 50);
    assert.equal(stitched.state.items.has("t1-i-102"), true);
    assert.equal(stitched.state.sequence, 32);

    // Live tail starting strictly after 101 would leave a gap -> must not merge.
    const disjointLive = fromHistory(makePage("t1", 120, 150, { sequence: 32, hasMore: true, hasNewer: false }));
    const kept = stitchWithLiveTail(win, disjointLive);
    assert.equal(kept.kind, "keep");
    assert.equal(kept.state, win);
  });

  test("trimWindowAroundViewport protects visible range and min screenful under pressure while shedding far pages", () => {
    const deep = fromHistory(makePage("t1", 1, 400, { sequence: 50, hasMore: false, hasNewer: false }));
    // Reading near the middle (195..205): trims both older and newer sides, setting hasMore=true & hasNewer=true.
    const trimmed = trimWindowAroundViewport(deep, 195, 205, viewportTrimLimitsForPressure("normal"));
    assert.notEqual(trimmed, deep);
    assert.equal(trimmed.hasMore, true);
    assert.equal(trimmed.hasNewer, true);
    assert.ok(trimmed.oldestOrdinal! <= 195);
    assert.ok(windowBounds(trimmed).newest! >= 205);
    assert.equal(trimmed.items.size, 200);

    // Reading near the bottom (385..400): snaps to live tail instead of detaching.
    const nearTail = trimWindowAroundViewport(deep, 385, 400, viewportTrimLimitsForPressure("normal"));
    assert.equal(nearTail.hasMore, true);
    assert.equal(nearTail.hasNewer, undefined);
    assert.equal(windowBounds(nearTail).newest, 400);

    // Under critical pressure with giant messages, still preserves full visible range + minimum screenful (>= 12 entries).
    const heavy = fromHistory(makePage("t1", 1, 150, { sequence: 50, hasMore: false, textLen: 40_000 }));
    const criticalLimits = viewportTrimLimitsForPressure("critical");
    const criticalTrimmed = trimWindowAroundViewport(heavy, 70, 74, criticalLimits);
    assert.ok(criticalTrimmed.items.size >= criticalLimits.minWindowEntries);
    for (let o = 70; o <= 74; o++) {
      assert.equal(criticalTrimmed.items.has(`t1-i-${o}`), true);
    }
  });

  test("sliceAnchorWindow shrinks deep history into a lightweight anchor slice preserving minEntries", () => {
    const deep = fromHistory(makePage("t1", 1, 300, { sequence: 10, hasMore: false }));
    const sliced = sliceAnchorWindow(deep, 120);
    assert.ok(sliced.items.size <= 60);
    assert.ok(sliced.items.size >= 16);
    assert.equal(sliced.items.has("t1-i-120"), true);
    assert.equal(sliced.hasMore, true);
    assert.equal(sliced.hasNewer, true);
    assert.ok(estimateConversationBytes(sliced) < estimateConversationBytes(deep));
  });

  test("trimWindowForPaging ignores missing, invalid, or disjoint viewports and only trims far opposite end", () => {
    const big = fromHistory(makePage("t1", 1, 500, { sequence: 20, hasMore: false, hasNewer: false }));
    const limits = pagingTrimLimitsForPressure("normal");

    // Missing, invalid, or disjoint viewports never drop content.
    assert.equal(trimWindowForPaging(big, "older", undefined, limits), big);
    assert.equal(trimWindowForPaging(big, "older", { firstOrdinal: 0, lastOrdinal: 10 }, limits), big);
    assert.equal(trimWindowForPaging(big, "older", { firstOrdinal: Number.NaN, lastOrdinal: 10 }, limits), big);
    assert.equal(trimWindowForPaging(big, "older", { firstOrdinal: 900, lastOrdinal: 910 }, limits), big);

    // Direction "older": preserves [1..viewport] (newly fetched older page + visible rows), trims only far newer end.
    const olderTrimmed = trimWindowForPaging(big, "older", { firstOrdinal: 105, lastOrdinal: 120 }, limits);
    assert.equal(olderTrimmed.oldestOrdinal, 1);
    assert.equal(olderTrimmed.hasMore, false);
    assert.equal(olderTrimmed.hasNewer, true);
    assert.equal(olderTrimmed.items.size, limits.targetEntries);
    assert.equal(windowBounds(olderTrimmed).newest, 200);
    assert.equal(olderTrimmed.items.has("t1-i-1"), true);
    assert.equal(olderTrimmed.items.has("t1-i-120"), true);

    // Direction "newer": preserves [viewport..500] (visible rows + newly fetched newer page + tail), trims only far top.
    const newerTrimmed = trimWindowForPaging(big, "newer", { firstOrdinal: 380, lastOrdinal: 395 }, limits);
    assert.equal(newerTrimmed.hasMore, true);
    assert.equal(newerTrimmed.hasNewer, undefined);
    assert.equal(newerTrimmed.oldestOrdinal, 301);
    assert.equal(windowBounds(newerTrimmed).newest, 500);
    assert.equal(newerTrimmed.items.size, limits.targetEntries);
    assert.equal(newerTrimmed.items.has("t1-i-380"), true);
    assert.equal(newerTrimmed.items.has("t1-i-500"), true);

    // Under critical pressure when [newPage + viewport] already exceeds targetEntries, never drops the new page or visible rows.
    const criticalLimits = pagingTrimLimitsForPressure("critical");
    const critState = fromHistory(makePage("t1", 1, 200, { sequence: 20, hasMore: true, hasNewer: true }));
    const critTrimmed = trimWindowForPaging(
      critState,
      "older",
      { firstOrdinal: 105, lastOrdinal: 120 },
      criticalLimits,
    );
    assert.equal(critTrimmed.oldestOrdinal, 1);
    assert.equal(windowBounds(critTrimmed).newest, 120);
    assert.equal(critTrimmed.items.size, 120);

    // Lazy viewport source is not called when under paging trigger, and called once when over trigger.
    const small = fromHistory(makePage("t1", 1, 250, { sequence: 20, hasMore: false, hasNewer: false }));
    let smallCalls = 0;
    assert.equal(
      trimWindowForPaging(
        small,
        "older",
        () => {
          smallCalls++;
          return { firstOrdinal: 10, lastOrdinal: 20 };
        },
        limits,
      ),
      small,
    );
    assert.equal(smallCalls, 0);

    let undefCalls = 0;
    assert.equal(
      trimWindowForPaging(
        big,
        "older",
        () => {
          undefCalls++;
          return undefined;
        },
        limits,
      ),
      big,
    );
    assert.equal(undefCalls, 1);
  });
});

describe("createHistoryReaderCore lifecycle and concurrency", () => {
  class FakeForbiddenError extends Error {
    readonly code = "forbidden";
  }

  function createHarness(
    options: {
      threadId?: string;
      pane?: "main" | "side";
      initialOrdinal?: number | null;
      initialGlobal?: WindowReaderLoad;
      cache?: HistoryWindowCache;
      prefetcher?: AnchorPrefetcher;
      pressure?: MemoryPressureLevel;
    } = {},
  ) {
    const threadId = options.threadId ?? "t1";
    const pane = options.pane ?? "main";
    let active = true;
    let localLoad: WindowReaderLoad | null = null;
    let globalLoad: WindowReaderLoad | undefined = options.initialGlobal;
    let pressure: MemoryPressureLevel = options.pressure ?? "normal";
    let openCount = 0;
    let retryCount = 0;
    let pruneCount = 0;
    let globalTrimResult = false;
    const queries: Array<{
      query: ThreadHistoryQuery;
      resolve: (page: ThreadHistoryPage) => void;
      reject: (error: unknown) => void;
    }> = [];
    const cache = options.cache ?? new HistoryWindowCache();

    const core = createHistoryReaderCore({
      threadId,
      pane,
      initialOrdinal: options.initialOrdinal ?? null,
      isActive: () => active,
      getLocalLoad: () => localLoad,
      setLocalLoad: (next) => {
        localLoad = next;
      },
      getGlobalLoad: () => globalLoad,
      openGlobal: () => {
        openCount++;
      },
      retryGlobal: () => {
        retryCount++;
      },
      tryTrimGlobalTail: () => globalTrimResult,
      scheduleGlobalPrune: () => {
        pruneCount++;
      },
      fetchHistory: (query) =>
        new Promise<ThreadHistoryPage>((resolve, reject) => {
          queries.push({ query, resolve, reject });
        }),
      joinPrefetch: (id, ord) => options.prefetcher?.join(id, ord) ?? null,
      isForbiddenError: (err) => err instanceof FakeForbiddenError,
      getPressure: () => pressure,
      cache,
    });

    core.init();

    return {
      core,
      cache,
      queries,
      load: () => localLoad ?? globalLoad,
      visible: () => visibleHistoryLoad(localLoad, () => globalLoad),
      getLocal: () => localLoad,
      setGlobal: (next: WindowReaderLoad | undefined) => {
        globalLoad = next;
      },
      setActive: (next: boolean) => {
        const prev = active;
        active = next;
        if (next && !prev) core.onActivate();
        else if (!next && prev) core.onHide();
      },
      setPressure: (next: MemoryPressureLevel) => {
        pressure = next;
      },
      setGlobalTrimResult: (next: boolean) => {
        globalTrimResult = next;
      },
      counts: () => ({ openCount, retryCount, pruneCount }),
    };
  }

  function scrollHarness() {
    const tail = fromHistory(makePage("t1", 901, 1000));
    const h = createHarness({
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });
    let ready = true;
    let owned = false;
    const landings: number[] = [];
    const frames = new Set<() => void>();
    const navigation = createHistoryScrollNavigation({
      reader: h.core,
      load: h.visible,
      active: () => true,
      ready: () => ready,
      begin() {
        // Acquiring the viewport cancels the previous owner, even for a retry.
        navigation.cancel();
        assert.equal(owned, false);
        owned = true;
      },
      finish() {
        assert.equal(owned, true);
        owned = false;
      },
      land(ordinal, atStart) {
        assert.equal(owned, true);
        assert.equal(atStart, ordinal === 1);
        landings.push(ordinal);
      },
      jumpToEnd: () => h.core.latest(),
      pending() {},
      interval: 0,
      nextFrame(run) {
        frames.add(run);
        return () => frames.delete(run);
      },
    });
    function frame() {
      const batch = Array.from(frames);
      frames.clear();
      for (const run of batch) run();
    }
    function start() {
      navigation.start({ progress: 1, fraction: 0.01 }, 1000);
    }
    async function fail(progress: number) {
      start();
      navigation.release(progress);
      h.queries.at(-1)!.reject(new Error("timeout"));
      await settleRequests();
      assert.equal(h.visible()?.status, "failed");
      assert.equal(owned, false);
      ready = false;
    }
    function mount() {
      ready = true;
      navigation.ready();
    }
    function oldest() {
      const load = h.visible();
      assert.equal(load?.status, "ready");
      return load.state.oldestOrdinal;
    }
    return { ...h, navigation, start, fail, oldest, mount, frame, landings, owned: () => owned };
  }

  describe("explicit scrollbar seeks", () => {
    test("retry keeps its target while the old tail returns first and the same window then changes contents", async () => {
      const h = scrollHarness();
      await h.fail(0.5);
      assert.ok(h.navigation.retry());
      assert.equal(h.oldest(), 901);
      h.mount();
      h.frame();
      assert.equal(h.owned(), true);
      assert.deepEqual(h.landings, []);
      assert.deepEqual(
        h.queries.map(({ query }) => query.aroundOrdinal),
        [501, 501],
      );
      h.queries[1]!.resolve(makePage("t1", 452, 551, { hasNewer: true }));
      await settleRequests();
      assert.equal(h.oldest(), 452);
      h.frame();
      h.mount();
      h.frame();
      assert.deepEqual(h.landings, [501]);
      assert.equal(h.owned(), false);
    });

    test("taking over a restored local window cancels the retried seek and ignores a late page", async () => {
      const h = scrollHarness();
      const first = h.core.seek(501);
      h.queries[0]!.resolve(makePage("t1", 452, 551, { hasNewer: true }));
      await first;
      await h.fail(0);
      assert.ok(h.navigation.retry());
      h.mount();
      assert.equal(h.oldest(), 452);
      h.navigation.cancel();
      h.queries[2]!.resolve(makePage("t1", 1, 100, { hasNewer: true }));
      await settleRequests();
      h.frame();
      assert.equal(h.oldest(), 452);
      assert.deepEqual(h.landings, []);
      assert.equal(h.owned(), false);
    });

    test("a second failure still retries the exact start and waits for a late mount on a cache hit", async () => {
      const h = scrollHarness();
      await h.fail(0);
      assert.ok(h.navigation.retry());
      h.queries[1]!.reject(new Error("still offline"));
      await settleRequests();
      assert.equal(h.owned(), false);
      h.cache.putBrowse("t1", fromHistory(makePage("t1", 1, 100, { hasNewer: true })));
      assert.ok(h.navigation.retry());
      await settleRequests();
      assert.equal(h.queries.length, 2);
      assert.equal(h.oldest(), 1);
      h.frame();
      assert.deepEqual(h.landings, []);
      h.mount();
      h.frame();
      h.frame();
      assert.deepEqual(h.landings, [1]);
      assert.equal(h.owned(), false);
    });

    test("cancel works without a visible window after the live tail was evicted", async () => {
      const h = scrollHarness();
      await h.fail(0);
      h.setGlobal(undefined);
      assert.ok(h.navigation.retry());
      assert.equal(h.visible()?.status, "loading");
      h.navigation.cancel();
      h.queries[1]!.resolve(makePage("t1", 1, 100, { hasNewer: true }));
      await settleRequests();
      assert.equal(h.getLocal(), null);
      assert.equal(h.owned(), false);
      assert.deepEqual(h.landings, []);
    });

    test("a superseding navigation cancels a scheduled landing after the response", async () => {
      const h = scrollHarness();
      await h.fail(0.5);
      assert.ok(h.navigation.retry());
      h.mount();
      h.queries[1]!.resolve(makePage("t1", 452, 551, { hasNewer: true }));
      await settleRequests();
      h.navigation.cancel();
      h.frame();
      assert.deepEqual(h.landings, []);
      assert.equal(h.owned(), false);
    });

    test("a failed drag survives teardown, but permission loss cannot be retried", async () => {
      const h = scrollHarness();
      h.start();
      h.navigation.move(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      h.queries[0]!.reject(new Error("offline"));
      await Promise.resolve();
      h.navigation.cancelDrag();
      await settleRequests();
      assert.ok(h.navigation.retry());
      h.queries[1]!.reject(new FakeForbiddenError());
      await settleRequests();
      assert.equal(h.navigation.retry(), false);
      h.navigation.cancel();
      assert.equal(h.visible()?.status, "failed");
      assert.equal(h.owned(), false);
    });

    test("dismissed scrollbar errors do not claim unrelated failures", async () => {
      const h = scrollHarness();
      await h.fail(0);
      h.navigation.cancel();
      assert.equal(h.oldest(), 901);
      const other = h.core.seek(220);
      h.queries[1]!.reject(new Error("unrelated"));
      await other;
      assert.equal(h.navigation.retry(), false);
      assert.equal(h.visible()?.status, "failed");
    });
  });

  test("live mode shares global tail and forks into isolated local window on loadOlder without mutating global", async () => {
    const tail = fromHistory(makePage("t1", 101, 200, { sequence: 20, hasMore: true }));
    const h = createHarness({
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });

    assert.equal(h.getLocal(), null);
    assert.equal(h.load()?.status, "ready");

    const olderPromise = h.core.loadOlder();
    assert.equal(h.queries.length, 1);
    assert.deepEqual(h.queries[0]!.query, { threadId: "t1", beforeOrdinal: 101, limit: 100 });
    assert.notEqual(h.getLocal(), null);
    const loadingSnap = h.load();
    assert.equal(loadingSnap?.status, "ready");
    assert.equal(loadingSnap.loadingOlder, true);

    h.queries[0]!.resolve(makePage("t1", 1, 100, { sequence: 20, hasMore: false }));
    await olderPromise;

    const ready = h.load();
    assert.equal(ready?.status, "ready");
    assert.equal(ready.state.oldestOrdinal, 1);
    assert.equal(ready.state.items.size, 200);
    // Global tail remained compact at 100 items!
    assert.equal(tail.items.size, 100);

    // Calling latest() drops local window and returns to shared global live tail.
    h.core.latest();
    assert.equal(h.getLocal(), null);
    const tailSnap = h.load();
    assert.equal(tailSnap?.status, "ready");
    assert.equal(tailSnap.state, tail);
  });

  test("seek is no-op inside window, cancels stale seek, surfaces failure, and retries cleanly", async () => {
    const h = createHarness({ initialOrdinal: 50 });
    assert.equal(h.queries.length, 1);
    assert.deepEqual(h.queries[0]!.query, { threadId: "t1", beforeOrdinal: null, limit: 100, aroundOrdinal: 50 });
    assert.equal(h.load()?.status, "loading");

    // Start a newer seek(300) before seek(50) finishes: seek(50) response must be ignored.
    const second = h.core.seek(300);
    assert.equal(h.queries.length, 2);
    h.queries[0]!.resolve(makePage("t1", 1, 100, { sequence: 10, hasMore: false, hasNewer: true }));
    await Promise.resolve();
    assert.equal(h.load()?.status, "loading");

    // Second seek fails -> load reflects failed without rejecting; retry() re-seeks 300.
    const networkErr = new Error("timeout");
    h.queries[1]!.reject(networkErr);
    await second;
    const failed = h.load();
    assert.equal(failed?.status, "failed");
    assert.equal(failed.error, networkErr);
    assert.equal(failed.forbidden, false);

    h.core.retry();
    assert.equal(h.queries.length, 3);
    assert.deepEqual(h.queries[2]!.query, { threadId: "t1", beforeOrdinal: null, limit: 100, aroundOrdinal: 300 });
    h.queries[2]!.resolve(makePage("t1", 251, 350, { sequence: 15, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    const ready = h.load();
    assert.equal(ready?.status, "ready");
    assert.equal(ready.state.hasNewer, true);

    // Seeking within [251..350] is a no-op (no new RPC).
    await h.core.seek(310);
    assert.equal(h.queries.length, 3);
  });

  test("loadNewer advances forward and seamlessly adopts global live tail on reaching end", async () => {
    const tail = fromHistory(makePage("t1", 101, 150, { sequence: 25, hasMore: true }));
    const h = createHarness({
      initialOrdinal: 60,
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });
    h.queries[0]!.resolve(makePage("t1", 1, 100, { sequence: 20, hasMore: false, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();

    // Load newer page that reaches tail (hasNewer: false) while global tail [101..150] has sequence 25.
    const newerPromise = h.core.loadNewer();
    assert.deepEqual(h.queries[1]!.query, { threadId: "t1", beforeOrdinal: null, limit: 100, afterOrdinal: 100 });
    // Live event 151 arrives while loadNewer is in flight.
    const ev151 = itemEvent(26, makeItem("t1", 151, "brand-new"));
    h.core.onEvent(ev151);
    h.queries[1]!.resolve(makePage("t1", 101, 150, { sequence: 25, hasMore: true, hasNewer: false }));
    await newerPromise;

    const ready = h.load();
    assert.equal(ready?.status, "ready");
    assert.equal(ready.state.hasNewer, undefined);
    assert.equal(ready.state.oldestOrdinal, 1);
    assert.equal(ready.state.items.has("t1-i-151"), true);
    assert.equal(ready.state.items.size, 151);
  });

  test("old Host without hasNewer fails loadNewer without corrupting detached window", async () => {
    const h = createHarness({ initialOrdinal: 50 });
    h.queries[0]!.resolve(makePage("t1", 1, 100, { sequence: 10, hasMore: false, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();

    const p = h.core.loadNewer();
    // Legacy Host returns tail without `hasNewer`.
    h.queries[1]!.resolve(makePage("t1", 901, 1000, { sequence: 11, hasMore: true }));
    await p;

    const ready = h.load();
    assert.equal(ready?.status, "ready");
    assert.equal(ready.state.hasNewer, true);
    assert.equal(ready.state.items.size, 100);
    assert.equal(ready.state.items.has("t1-i-901"), false);
    assert.equal(ready.newerError, LEGACY_HISTORY_WINDOW);
  });

  test("hide shrinks deep window into Anchor Zone and re-activate restores even if global tail moved on", async () => {
    const cache = new HistoryWindowCache();
    const tail = fromHistory(makePage("t1", 301, 400, { sequence: 20, hasMore: true }));
    const h = createHarness({
      cache,
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });

    // Scroll up 2 pages so local window has 300 items (101..400).
    let p = h.core.loadOlder();
    h.queries[0]!.resolve(makePage("t1", 201, 300, { sequence: 20, hasMore: true }));
    await p;
    p = h.core.loadOlder();
    h.queries[1]!.resolve(makePage("t1", 101, 200, { sequence: 20, hasMore: true }));
    await p;
    const expandedLoad = h.load();
    assert.equal(expandedLoad?.status, "ready");
    assert.equal(expandedLoad.state.items.size, 300);

    // Remember reading position at 180 and switch away.
    h.core.remember(180);
    h.setActive(false);

    // While hidden only the shared cache should track the parked window.
    assert.equal(h.getLocal(), null);
    const parked = cache.findCovering("main", "t1", 180);
    assert.ok(parked && parked.items.size <= 60 && parked.items.has("t1-i-180"));
    assert.equal(cache.anchorCount, 1);
    const update = itemEvent(21, makeItem("t1", 180, "updated"));
    cache.applyEvent(update);
    h.core.onEvent(update);
    h.setActive(true);
    assert.equal(h.queries.length, 2);
    const reactivated = h.load();
    assert.equal(reactivated?.status, "ready");
    assert.deepEqual(reactivated.state.items.get("t1-i-180"), makeItem("t1", 180, "updated"));
    h.setActive(false);

    // Unmount and mount a brand-new reader at initialOrdinal=180 while global tail is [301..400]:
    // hits Anchor Zone with ZERO RPCs!
    h.core.dispose();
    const h2 = createHarness({
      cache,
      initialOrdinal: 180,
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });
    assert.equal(h2.queries.length, 0);
    const h2Load = h2.load();
    assert.equal(h2Load?.status, "ready");
    assert.equal(h2Load.state.items.has("t1-i-180"), true);
  });

  test("rollback cutting detached window clears hasNewer, cancels in-flight loadNewer, and clears invalidated anchor", async () => {
    const h = createHarness({ initialOrdinal: 80 });
    h.queries[0]!.resolve(makePage("t1", 51, 100, { sequence: 20, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    h.core.remember(90);

    // Start loadNewer, then rollback arrives at fromOrdinal=85 (cutting through our window & remembered anchor 90).
    const newerPromise = h.core.loadNewer();
    h.core.onEvent(rollbackEvent(25, "t1", 85, 85));

    const ready = h.load();
    assert.equal(ready?.status, "ready");
    assert.equal(ready.state.hasNewer, undefined);
    assert.equal(windowBounds(ready.state).newest, 84);
    assert.equal(ready.loadingNewer, false);
    assert.equal(h.cache.getRememberedOrdinal("main", "t1"), null);

    // Stale loadNewer response resolves afterwards and must be ignored.
    h.queries[1]!.resolve(makePage("t1", 101, 120, { sequence: 21, hasMore: true, hasNewer: false }));
    await newerPromise;
    const afterStale = h.load();
    assert.equal(afterStale?.status, "ready");
    assert.equal(windowBounds(afterStale.state).newest, 84);
  });

  test("forbidden error purges cache, surfaces forbidden failure, and blocks retry", async () => {
    const cache = new HistoryWindowCache();
    cache.putAnchor("main", "t1", fromHistory(makePage("t1", 1, 50, { hasNewer: true })), 25);
    assert.equal(cache.anchorCount, 1);

    const h = createHarness({ cache, initialOrdinal: 200 });
    h.queries[0]!.reject(new FakeForbiddenError("no read scope"));
    await Promise.resolve();
    await Promise.resolve();

    const failed = h.load();
    assert.equal(failed?.status, "failed");
    assert.equal(failed.forbidden, true);
    assert.equal(cache.anchorCount, 0);

    // Retry must be a no-op for forbidden failures.
    h.core.retry();
    assert.equal(h.queries.length, 1);
  });

  test("joins an in-flight AnchorPrefetcher request with its held events without issuing a duplicate RPC", async () => {
    const cache = new HistoryWindowCache();
    let resolvePrefetch!: (page: ThreadHistoryPage) => void;
    const prefetcher = new AnchorPrefetcher(
      () =>
        new Promise<ThreadHistoryPage>((resolve) => {
          resolvePrefetch = resolve;
        }),
      cache,
    );

    const prefetchDone = prefetcher.prefetch("t1", 250);
    // An event arrives while hover prefetch is in flight BEFORE the reader even mounts.
    prefetcher.event(itemEvent(15, makeItem("t1", 250, "fresh-while-hovering")));

    const h = createHarness({ cache, prefetcher, initialOrdinal: 250 });
    // Joined the in-flight prefetch instead of calling fetchHistory!
    assert.equal(h.queries.length, 0);
    assert.equal(h.load()?.status, "loading");

    resolvePrefetch(makePage("t1", 201, 300, { sequence: 12, hasMore: true, hasNewer: true }));
    await prefetchDone;
    await Promise.resolve();

    const ready = h.load();
    assert.equal(ready?.status, "ready");
    assert.equal(
      (ready.state.items.get("t1-i-250") as Extract<Item, { kind: "assistant_message" }>).text,
      "fresh-while-hovering",
    );
  });

  test("trim delegates to global tail trim in live mode when tail-attached, and forks detached window when scrolled up", () => {
    const bigTail = fromHistory(makePage("t1", 1, 400, { sequence: 20, hasMore: false }));
    const h = createHarness({
      initialGlobal: { status: "ready", state: bigTail, loadingOlder: false, olderError: null },
    });

    // Near bottom -> delegates to tryTrimGlobalTail.
    h.setGlobalTrimResult(true);
    assert.equal(h.core.trim(380, 400), true);
    assert.equal(h.getLocal(), null);

    // Scrolled far up -> forks into detached local window [..], leaving global to prune separately.
    assert.equal(h.core.trim(50, 60), true);
    const local = h.getLocal();
    assert.equal(local?.status, "ready");
    assert.equal(local.state.hasNewer, true);
    assert.ok(local.state.items.has("t1-i-50"));
    assert.ok(local.state.items.has("t1-i-60"));
    assert.ok(h.counts().pruneCount >= 1);
  });

  test("a shared tail veto forks just the pane trimming at the end", () => {
    const state = fromHistory(makePage("t1", 1, 400, { sequence: 20, hasMore: false }));
    const initialGlobal = { status: "ready" as const, state, loadingOlder: false, olderError: null };
    const main = createHarness({ initialGlobal });
    const side = createHarness({ initialGlobal, pane: "side" });
    main.setGlobalTrimResult(false);
    assert.equal(main.core.trim(385, 393), true);
    const local = main.getLocal();
    assert.equal(local?.status, "ready");
    assert.ok(local.state.hasMore);
    assert.ok(local.state.items.has("t1-i-385"));
    assert.equal(side.load(), initialGlobal);
    assert.equal(state.items.size, 400);
    assert.equal(state.items.has("t1-i-1"), true);
  });

  test("a locate supersedes paging and preserves its target when the earlier read settles late", async () => {
    const state = fromHistory(makePage("t1", 501, 600, { sequence: 10, hasMore: true }));
    const h = createHarness({ initialGlobal: { status: "ready", state, loadingOlder: false, olderError: null } });
    const older = h.core.loadOlder();
    const jump = h.core.seek(55);
    h.queries[1]!.resolve(makePage("t1", 5, 104, { sequence: 11, hasMore: true, hasNewer: true }));
    await jump;
    const afterJump = h.load();
    assert.equal(afterJump?.status, "ready");
    assert.ok(afterJump.state.items.has("t1-i-55"));
    h.queries[0]!.resolve(makePage("t1", 401, 500, { sequence: 10, hasMore: true }));
    await older;
    assert.equal(h.load(), afterJump);
    h.core.latest();
    assert.equal(h.getLocal(), null);
  });

  test("onReset re-seeks active reader and defers hidden reader; thread.deleted clears everything", async () => {
    const h = createHarness({ initialOrdinal: 80 });
    h.queries[0]!.resolve(makePage("t1", 51, 100, { sequence: 20, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    h.core.remember(80);

    // Active reader reconnects -> automatically re-seeks 80.
    h.core.onReset(true);
    assert.equal(h.queries.length, 2);
    assert.deepEqual(h.queries[1]!.query, { threadId: "t1", beforeOrdinal: null, limit: 100, aroundOrdinal: 80 });
    h.queries[1]!.resolve(makePage("t1", 51, 100, { sequence: 30, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();

    // Hidden reader reconnects -> drops stale localLoad without fetching until reactivated.
    h.setActive(false);
    h.cache.onReset(new Set(["t1"]));
    h.core.onReset(true);
    assert.equal(h.getLocal(), null);
    assert.equal(h.queries.length, 2);

    h.setActive(true);
    assert.equal(h.queries.length, 3);

    // Thread deletion cancels in-flight seek and clears localLoad.
    h.core.onEvent(deleteEvent(40, "t1"));
    assert.equal(h.getLocal(), null);
    h.queries[2]!.resolve(makePage("t1", 51, 100, { sequence: 35, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    assert.equal(h.getLocal(), null);
  });

  test("M2: continuous upward paging stays bounded in entries and bytes across 12 pages without ever re-fetching", async () => {
    const totalItems = 1300;
    const tail = fromHistory(makePage("t1", 1201, totalItems, { sequence: 10, hasMore: true }));
    const h = createHarness({
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });
    const limits = pagingTrimLimitsForPressure("normal");
    let peakEntries = 0;
    let peakBytes = 0;
    let trimCount = 0;
    let maxAfterTrimEntries = 0;
    const seenBefore = new Set<number | null>();

    for (let step = 0; step < 12; step++) {
      const beforeLoad = h.load();
      assert.equal(beforeLoad?.status, "ready");
      const prevOldest = beforeLoad.state.oldestOrdinal!;
      const prevCount = beforeLoad.state.items.size;
      assert.equal(seenBefore.has(prevOldest), false, `cursor loop detected at beforeOrdinal=${prevOldest}`);
      seenBefore.add(prevOldest);

      const viewport = { firstOrdinal: prevOldest + 2, lastOrdinal: prevOldest + 16 };
      const p = h.core.loadOlder(viewport);
      const q = h.queries.at(-1)!;
      assert.equal(q.query.beforeOrdinal, prevOldest);
      const pageFrom = Math.max(1, prevOldest - 100);
      q.resolve(makePage("t1", pageFrom, prevOldest - 1, { sequence: 10 + step, hasMore: pageFrom > 1 }));
      await p;

      const afterLoad = h.load();
      assert.equal(afterLoad?.status, "ready");
      const { min, max } = assertContiguousOrdinals(afterLoad.state.items);
      assert.equal(min, pageFrom, "newly fetched older page must never be trimmed");
      assert.ok(max >= viewport.lastOrdinal, "visible viewport must stay intact");
      if (afterLoad.state.items.size < prevCount + (prevOldest - pageFrom)) {
        trimCount++;
        maxAfterTrimEntries = Math.max(maxAfterTrimEntries, afterLoad.state.items.size);
      }
      peakEntries = Math.max(peakEntries, afterLoad.state.items.size);
      peakBytes = Math.max(peakBytes, estimateConversationBytes(afterLoad.state));
      assert.ok(
        afterLoad.state.items.size <= limits.pagingTriggerEntries,
        `expected settled post-merge entries <= ${limits.pagingTriggerEntries}, got ${afterLoad.state.items.size}`,
      );
      assert.ok(
        estimateConversationBytes(afterLoad.state) <= limits.pagingTriggerBytes,
        `expected settled post-merge bytes <= ${limits.pagingTriggerBytes}`,
      );
    }

    const finalLoad = h.load();
    assert.equal(finalLoad?.status, "ready");
    assert.equal(finalLoad.state.oldestOrdinal, 1);
    assert.equal(finalLoad.state.hasMore, false);
    assert.equal(finalLoad.state.hasNewer, true);
    assert.ok(trimCount >= 5, `expected repeated bounded trims across 12 pages, got ${trimCount}`);
    assert.ok(maxAfterTrimEntries <= limits.targetEntries);
    assert.ok(peakEntries <= limits.pagingTriggerEntries);
    assert.ok(peakBytes <= limits.pagingTriggerBytes);
  });

  test("M2: continuous downward paging trims far top, keeps firstVisible for anchor compensation, and re-attaches live tail", async () => {
    const totalItems = 1300;
    const tail = fromHistory(makePage("t1", 1201, totalItems, { sequence: 50, hasMore: true }));
    const h = createHarness({
      initialOrdinal: 10,
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });
    h.queries[0]!.resolve(makePage("t1", 1, 100, { sequence: 50, hasMore: false, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();

    const limits = pagingTrimLimitsForPressure("normal");
    let peakEntries = 0;
    let trimmedTopCount = 0;

    for (let step = 0; step < 12; step++) {
      const beforeLoad = h.load();
      assert.equal(beforeLoad?.status, "ready");
      const prevOldest = beforeLoad.state.oldestOrdinal!;
      const prevNewest = windowBounds(beforeLoad.state).newest!;
      const viewport = { firstOrdinal: prevNewest - 16, lastOrdinal: prevNewest - 2 };

      const p = h.core.loadNewer(viewport);
      const q = h.queries.at(-1)!;
      assert.equal("afterOrdinal" in q.query ? q.query.afterOrdinal : null, prevNewest);
      const pageFrom = prevNewest + 1;
      const pageTo = Math.min(totalItems, prevNewest + 100);
      q.resolve(makePage("t1", pageFrom, pageTo, { sequence: 50, hasMore: true, hasNewer: pageTo < totalItems }));
      await p;

      const afterLoad = h.load();
      assert.equal(afterLoad?.status, "ready");
      const { min, max } = assertContiguousOrdinals(afterLoad.state.items);
      assert.equal(max, pageTo, "newly fetched newer page must never be trimmed");
      assert.ok(min <= viewport.firstOrdinal, "first visible ordinal must remain loaded for UI anchor compensation");
      if (afterLoad.state.oldestOrdinal! > prevOldest) trimmedTopCount++;
      peakEntries = Math.max(peakEntries, afterLoad.state.items.size);
      assert.ok(afterLoad.state.items.size <= limits.pagingTriggerEntries);
    }

    assert.ok(
      trimmedTopCount >= 4,
      `expected repeated top reclamations during 12-page downward scroll, got ${trimmedTopCount}`,
    );
    assert.ok(peakEntries <= limits.pagingTriggerEntries);
    // Final page reached live tail and global tail [1201..1300] was cleanly stitched/attached.
    const finalLoad = h.load();
    assert.equal(finalLoad?.status, "ready");
    assert.equal(finalLoad.state.hasNewer, undefined);
    assert.equal(windowBounds(finalLoad.state).newest, totalItems);
  });

  test("M2: byte-heavy continuous paging stays bounded under byte budget even with few entries, and high/critical tighten bounds", async () => {
    // 40 items/page * 9_000 chars (~18 KiB/item) ≈ 720 KiB/page; 8 pages = ~5.8 MiB raw without trimming.
    const tail = fromHistory(makePage("t1", 321, 360, { sequence: 10, hasMore: true, textLen: 9_000 }));
    const h = createHarness({
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
      pressure: "normal",
    });
    const normalLimits = pagingTrimLimitsForPressure("normal");
    let peakNormalBytes = 0;

    for (let step = 0; step < 8; step++) {
      const before = h.load();
      assert.equal(before?.status, "ready");
      const prevOldest = before.state.oldestOrdinal!;
      const viewport = { firstOrdinal: prevOldest + 1, lastOrdinal: prevOldest + 4 };
      const p = h.core.loadOlder(viewport);
      const pageFrom = prevOldest - 40;
      h.queries
        .at(-1)!
        .resolve(makePage("t1", pageFrom, prevOldest - 1, { sequence: 10, hasMore: pageFrom > 1, textLen: 9_000 }));
      await p;
      const after = h.load();
      assert.equal(after?.status, "ready");
      const bytes = estimateConversationBytes(after.state);
      peakNormalBytes = Math.max(peakNormalBytes, bytes);
      assert.ok(
        bytes <= normalLimits.pagingTriggerBytes,
        `normal bytes ${bytes} exceeded ${normalLimits.pagingTriggerBytes}`,
      );
      assert.equal(after.state.oldestOrdinal, pageFrom);
    }
    assert.ok(peakNormalBytes <= normalLimits.pagingTriggerBytes);

    // Under high pressure, further paging stays bounded by high paging trigger and trims back to <= high targetBytes.
    const tailHigh = fromHistory(makePage("t1", 401, 440, { sequence: 10, hasMore: true, textLen: 9_000 }));
    const hHigh = createHarness({
      initialGlobal: { status: "ready", state: tailHigh, loadingOlder: false, olderError: null },
      pressure: "high",
    });
    const highLimits = pagingTrimLimitsForPressure("high");
    let highTrims = 0;
    for (let step = 0; step < 5; step++) {
      const beforeHigh = hHigh.load();
      assert.equal(beforeHigh?.status, "ready");
      const prevOldest = beforeHigh.state.oldestOrdinal!;
      const prevCount = beforeHigh.state.items.size;
      const pHigh = hHigh.core.loadOlder({ firstOrdinal: prevOldest + 1, lastOrdinal: prevOldest + 4 });
      hHigh.queries
        .at(-1)!
        .resolve(makePage("t1", prevOldest - 40, prevOldest - 1, { sequence: 10, hasMore: true, textLen: 9_000 }));
      await pHigh;
      const afterHigh = hHigh.load();
      assert.equal(afterHigh?.status, "ready");
      const bytes = estimateConversationBytes(afterHigh.state);
      assert.ok(
        bytes <= highLimits.pagingTriggerBytes,
        `high bytes ${bytes} exceeded ${highLimits.pagingTriggerBytes}`,
      );
      if (afterHigh.state.items.size < prevCount + 40) {
        highTrims++;
        assert.ok(bytes <= highLimits.targetBytes, `post-trim high bytes ${bytes} exceeded ${highLimits.targetBytes}`);
      }
    }
    assert.ok(highTrims >= 2, `expected high-pressure byte trims across 5 pages, got ${highTrims}`);
  });

  test("M2: missing viewport never drops content, and concurrent loadOlder+loadNewer never creates a hole", async () => {
    const tail = fromHistory(makePage("t1", 501, 600, { sequence: 10, hasMore: true }));
    const h = createHarness({
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });

    // Load 4 pages WITHOUT viewport -> stays intact (500 entries) because caller omitted viewport.
    for (let step = 0; step < 4; step++) {
      const prev = h.load();
      assert.equal(prev?.status, "ready");
      const oldest = prev.state.oldestOrdinal!;
      const p = h.core.loadOlder();
      h.queries.at(-1)!.resolve(makePage("t1", oldest - 100, oldest - 1, { sequence: 10, hasMore: true }));
      await p;
    }
    const withoutViewport = h.load();
    assert.equal(withoutViewport?.status, "ready");
    assert.equal(withoutViewport.state.items.size, 500);

    // Start from detached window [201..600] (400 entries) with BOTH loadOlder and loadNewer in flight:
    // loadOlder settling first MUST NOT trim newer end while loadNewer is in flight, so no hole forms.
    const h2 = createHarness({ initialOrdinal: 400 });
    h2.queries[0]!.resolve(makePage("t1", 201, 600, { sequence: 20, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();

    const pOlder = h2.core.loadOlder({ firstOrdinal: 205, lastOrdinal: 215 });
    const pNewer = h2.core.loadNewer({ firstOrdinal: 205, lastOrdinal: 215 });
    h2.queries[1]!.resolve(makePage("t1", 101, 200, { sequence: 20, hasMore: true }));
    await pOlder;
    // Newer end (600) must still be present while loadNewer(afterOrdinal=600) is in flight!
    const mid = h2.load();
    assert.equal(mid?.status, "ready");
    assert.equal(windowBounds(mid.state).newest, 600);

    h2.queries[2]!.resolve(makePage("t1", 601, 700, { sequence: 20, hasMore: true, hasNewer: true }));
    await pNewer;
    const afterBoth = h2.load();
    assert.equal(afterBoth?.status, "ready");
    assertContiguousOrdinals(afterBoth.state.items);
  });

  test("S1: cancelSeek restores prior local window with in-flight events and ignores late success and late failure", async () => {
    const h = createHarness({ initialOrdinal: 300 });
    h.queries[0]!.resolve(makePage("t1", 251, 350, { sequence: 20, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();

    // Start explicit seek(50) while viewing [251..350].
    const seekSuccess = h.core.seek(50);
    assert.equal(h.load()?.status, "loading");
    const before = h.visible();
    assert.equal(before?.status, "ready");
    assert.equal(before.state.oldestOrdinal, 251);
    // In-window update arrives while seek is in flight.
    h.core.onEvent(itemEvent(21, makeItem("t1", 300, "live-edit-during-seek")));
    const edited = h.visible();
    assert.equal(edited?.status, "ready");
    assert.notEqual(edited.state, before.state);

    // Cancel explicit seek -> restores [251..350] WITH the in-flight edit!
    h.core.cancelSeek();
    const restored = h.load();
    assert.equal(restored?.status, "ready");
    assert.equal(restored.state, edited.state);
    assert.equal(restored.state.oldestOrdinal, 251);
    assert.equal(windowBounds(restored.state).newest, 350);
    assert.equal(
      (restored.state.items.get("t1-i-300") as Extract<Item, { kind: "assistant_message" }>).text,
      "live-edit-during-seek",
    );

    // Late success from cancelled seek(50) must NOT replace restored window.
    h.queries[1]!.resolve(makePage("t1", 1, 100, { sequence: 22, hasMore: false, hasNewer: true }));
    await seekSuccess;
    assert.equal(h.load(), restored);

    // Chained explicit seeks (seek(50) -> seek(800)) then cancelSeek -> late failures of BOTH are ignored.
    const seekA = h.core.seek(50);
    const seekB = h.core.seek(800);
    h.core.cancelSeek();
    const restoredAgain = h.load();
    assert.equal(restoredAgain?.status, "ready");
    assert.equal(restoredAgain.state.oldestOrdinal, 251);

    h.queries[2]!.reject(new Error("late-fail-A"));
    h.queries[3]!.reject(new Error("late-fail-B"));
    await Promise.all([seekA, seekB]);
    assert.equal(h.load(), restoredAgain);

    // Explicit seek that fails transiently (non-forbidden) can also be cancelled back to the prior window.
    const seekFail = h.core.seek(50);
    h.queries[4]!.reject(new Error("transient-fail"));
    await seekFail;
    assert.equal(h.load()?.status, "failed");
    h.core.cancelSeek();
    const afterCancelFail = h.load();
    assert.equal(afterCancelFail?.status, "ready");
    assert.equal(afterCancelFail.state.oldestOrdinal, 251);
  });

  test("S1: cancelSeek respects in-flight rollback, never resurrects forbidden/cleared/reset state, and falls back to global when no prior window", async () => {
    // 1) Rollback cutting prior window during explicit seek -> restored window reflects rollback (no resurrection).
    const h = createHarness({ initialOrdinal: 300 });
    h.queries[0]!.resolve(makePage("t1", 251, 350, { sequence: 20, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();

    const seek1 = h.core.seek(50);
    h.core.onEvent(rollbackEvent(25, "t1", 310, 310));
    h.core.cancelSeek();
    const postRollback = h.load();
    assert.equal(postRollback?.status, "ready");
    assert.equal(postRollback.state.hasNewer, undefined);
    assert.equal(windowBounds(postRollback.state).newest, 309);
    assert.equal(postRollback.state.items.has("t1-i-310"), false);
    h.queries[1]!.resolve(makePage("t1", 1, 100, { sequence: 22, hasMore: false, hasNewer: true }));
    await seek1;
    assert.equal(h.load(), postRollback);

    // 2) Forbidden error during explicit seek -> cancelSeek MUST NOT resurrect prior window or clear forbidden.
    const seekForbidden = h.core.seek(50);
    h.queries[2]!.reject(new FakeForbiddenError("revoked"));
    await seekForbidden;
    const forbiddenLoad = h.load();
    assert.equal(forbiddenLoad?.status, "failed");
    assert.equal(forbiddenLoad.forbidden, true);
    h.core.cancelSeek();
    assert.equal(h.load(), forbiddenLoad);

    // 3) Global forbidden / onClear during in-flight seek -> cancelSeek never resurrects prior window.
    const hClear = createHarness({ initialOrdinal: 300 });
    hClear.queries[0]!.resolve(makePage("t1", 251, 350, { sequence: 20, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    const seekBeforeClear = hClear.core.seek(50);
    hClear.core.onClear();
    hClear.core.cancelSeek();
    assert.equal(hClear.getLocal(), null);
    hClear.queries[1]!.resolve(makePage("t1", 1, 100, { sequence: 21, hasMore: false, hasNewer: true }));
    await seekBeforeClear;
    assert.equal(hClear.getLocal(), null);

    // 4) Initial explicit seek with no prior ready window -> cancelSeek falls back to global.
    const globalTail = fromHistory(makePage("t1", 401, 500, { sequence: 30, hasMore: true }));
    const hNoPrior = createHarness({
      initialGlobal: { status: "loading" },
    });
    const seekInit = hNoPrior.core.seek(50);
    assert.equal(hNoPrior.load()?.status, "loading");
    hNoPrior.setGlobal({ status: "ready", state: globalTail, loadingOlder: false, olderError: null });
    assert.equal(hNoPrior.visible()?.status, "loading");
    hNoPrior.core.cancelSeek();
    assert.equal(hNoPrior.getLocal(), null);
    assert.equal(hNoPrior.load()?.status, "ready");
    hNoPrior.queries[0]!.resolve(makePage("t1", 1, 100, { sequence: 30, hasMore: false, hasNewer: true }));
    await seekInit;
    assert.equal(hNoPrior.getLocal(), null);

    // A subsequent jump from a mounted live tail keeps showing its current contents.
    const seekFromTail = hNoPrior.core.seek(50);
    const visible = hNoPrior.visible();
    assert.equal(visible?.status, "ready");
    assert.equal(visible.state, globalTail);
    hNoPrior.setGlobal({ status: "failed", error: "revoked", forbidden: true });
    assert.equal(hNoPrior.visible()?.status, "failed");
    hNoPrior.core.onGlobalForbidden();
    hNoPrior.queries[1]!.resolve(makePage("t1", 1, 100, { sequence: 30, hasMore: false, hasNewer: true }));
    await seekFromTail;
    assert.equal(hNoPrior.visible()?.status, "failed");
  });

  test("S1: cancelSeek does not disrupt cold restore, bottom following, or active loadOlder", async () => {
    // 1) Cold restore from initialOrdinal must NOT be cancelled by cancelSeek().
    const hCold = createHarness({ initialOrdinal: 150 });
    assert.equal(hCold.load()?.status, "loading");
    hCold.core.cancelSeek();
    assert.equal(hCold.load()?.status, "loading");
    hCold.queries[0]!.resolve(makePage("t1", 101, 200, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    const coldReady = hCold.load();
    assert.equal(coldReady?.status, "ready");
    assert.equal(coldReady.state.items.has("t1-i-150"), true);

    // 2) Live tail following + active loadOlder must NOT be disrupted by cancelSeek().
    const tail = fromHistory(makePage("t1", 201, 300, { sequence: 10, hasMore: true }));
    const hLive = createHarness({
      initialGlobal: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });
    hLive.core.cancelSeek();
    assert.equal(hLive.getLocal(), null);

    const pOlder = hLive.core.loadOlder();
    hLive.core.cancelSeek();
    hLive.queries[0]!.resolve(makePage("t1", 101, 200, { sequence: 10, hasMore: true }));
    await pOlder;
    const olderReady = hLive.load();
    assert.equal(olderReady?.status, "ready");
    assert.equal(olderReady.state.oldestOrdinal, 101);
  });

  test("M2 lazy viewport: in-flight scroll or find jump is preserved across delayed older/newer responses", async () => {
    // 1) Older direction: start at 201..500 with viewport 205..220; user moves to 450 before 101..200 arrives.
    const hOlder = createHarness({ initialOrdinal: 210 });
    hOlder.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 20, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();

    let currentViewport: { firstOrdinal: number; lastOrdinal: number } | undefined = {
      firstOrdinal: 205,
      lastOrdinal: 220,
    };
    let olderGetterCalls = 0;
    const pOlder = hOlder.core.loadOlder(() => {
      olderGetterCalls++;
      return currentViewport;
    });
    // Getter must NOT be sampled when dispatching the RPC.
    assert.equal(olderGetterCalls, 0);

    // While RPC is in flight, user scrolls / jumps via ⌘F to 450.
    currentViewport = { firstOrdinal: 445, lastOrdinal: 455 };
    hOlder.queries[1]!.resolve(makePage("t1", 101, 200, { sequence: 21, hasMore: true }));
    await pOlder;

    assert.equal(olderGetterCalls, 1);
    const afterOlder = hOlder.load();
    assert.equal(afterOlder?.status, "ready");
    const olderSpan = assertContiguousOrdinals(afterOlder.state.items);
    assert.equal(olderSpan.min, 101);
    assert.ok(olderSpan.max >= 455, `expected moved viewport 450..455 preserved, got max=${olderSpan.max}`);
    assert.equal(afterOlder.state.items.has("t1-i-450"), true);

    // 2) Symmetric newer direction (detached & tail-attaching): start at 201..500 with viewport 480..495;
    //    user moves to 250 before 501..600 arrives.
    for (const reachesTail of [false, true]) {
      const hNewer = createHarness({ initialOrdinal: 490 });
      hNewer.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 30, hasMore: true, hasNewer: true }));
      await Promise.resolve();
      await Promise.resolve();

      let newerViewport: { firstOrdinal: number; lastOrdinal: number } | undefined = {
        firstOrdinal: 480,
        lastOrdinal: 495,
      };
      let newerGetterCalls = 0;
      const pNewer = hNewer.core.loadNewer(() => {
        newerGetterCalls++;
        return newerViewport;
      });
      assert.equal(newerGetterCalls, 0);

      newerViewport = { firstOrdinal: 245, lastOrdinal: 255 };
      hNewer.queries[1]!.resolve(makePage("t1", 501, 600, { sequence: 31, hasMore: true, hasNewer: !reachesTail }));
      await pNewer;

      assert.equal(newerGetterCalls, 1);
      const afterNewer = hNewer.load();
      assert.equal(afterNewer?.status, "ready");
      const newerSpan = assertContiguousOrdinals(afterNewer.state.items);
      assert.equal(newerSpan.max, 600);
      assert.ok(newerSpan.min <= 245, `expected moved viewport 245..250 preserved, got min=${newerSpan.min}`);
      assert.equal(afterNewer.state.items.has("t1-i-250"), true);
      assert.equal(afterNewer.state.hasNewer, reachesTail ? undefined : true);
    }
  });

  test("M2 lazy viewport: untrusted/undefined skips merge trim, unchanged viewport trims normally in both directions", async () => {
    // 1) Getter returns undefined at merge time (e.g. navigation active / ownership lost) -> skip merge trim for settled trim.
    const hSkipOlder = createHarness({ initialOrdinal: 210 });
    hSkipOlder.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    let skipOlderCalls = 0;
    const pSkipOlder = hSkipOlder.core.loadOlder(() => {
      skipOlderCalls++;
      return undefined;
    });
    hSkipOlder.queries[1]!.resolve(makePage("t1", 101, 200, { sequence: 11, hasMore: true }));
    await pSkipOlder;
    assert.equal(skipOlderCalls, 1);
    const skipOlderLoad = hSkipOlder.load();
    assert.equal(skipOlderLoad?.status, "ready");
    assert.equal(skipOlderLoad.state.items.size, 400);
    assert.equal(skipOlderLoad.state.oldestOrdinal, 101);
    assert.equal(windowBounds(skipOlderLoad.state).newest, 500);

    const hSkipNewer = createHarness({ initialOrdinal: 490 });
    hSkipNewer.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    let skipNewerCalls = 0;
    const pSkipNewer = hSkipNewer.core.loadNewer(() => {
      skipNewerCalls++;
      return undefined;
    });
    hSkipNewer.queries[1]!.resolve(makePage("t1", 501, 600, { sequence: 11, hasMore: true, hasNewer: true }));
    await pSkipNewer;
    assert.equal(skipNewerCalls, 1);
    const skipNewerLoad = hSkipNewer.load();
    assert.equal(skipNewerLoad?.status, "ready");
    assert.equal(skipNewerLoad.state.items.size, 400);
    assert.equal(skipNewerLoad.state.oldestOrdinal, 201);
    assert.equal(windowBounds(skipNewerLoad.state).newest, 600);

    // 2) Same viewport unchanged during RPC -> normal bounded reclamation trims far end to targetEntries (200).
    const hSteadyOlder = createHarness({ initialOrdinal: 210 });
    hSteadyOlder.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    let steadyOlderCalls = 0;
    const pSteadyOlder = hSteadyOlder.core.loadOlder(() => {
      steadyOlderCalls++;
      return { firstOrdinal: 205, lastOrdinal: 220 };
    });
    hSteadyOlder.queries[1]!.resolve(makePage("t1", 101, 200, { sequence: 11, hasMore: true }));
    await pSteadyOlder;
    assert.equal(steadyOlderCalls, 1);
    const steadyOlderLoad = hSteadyOlder.load();
    assert.equal(steadyOlderLoad?.status, "ready");
    assert.equal(steadyOlderLoad.state.oldestOrdinal, 101);
    assert.equal(windowBounds(steadyOlderLoad.state).newest, 300);
    assert.equal(steadyOlderLoad.state.items.size, 200);

    const hSteadyNewer = createHarness({ initialOrdinal: 490 });
    hSteadyNewer.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    let steadyNewerCalls = 0;
    const pSteadyNewer = hSteadyNewer.core.loadNewer(() => {
      steadyNewerCalls++;
      return { firstOrdinal: 480, lastOrdinal: 495 };
    });
    hSteadyNewer.queries[1]!.resolve(makePage("t1", 501, 600, { sequence: 11, hasMore: true, hasNewer: true }));
    await pSteadyNewer;
    assert.equal(steadyNewerCalls, 1);
    const steadyNewerLoad = hSteadyNewer.load();
    assert.equal(steadyNewerLoad?.status, "ready");
    assert.equal(steadyNewerLoad.state.oldestOrdinal, 401);
    assert.equal(windowBounds(steadyNewerLoad.state).newest, 600);
    assert.equal(steadyNewerLoad.state.items.size, 200);
  });

  test("M2 lazy viewport: getter is never called when under budget, stale/superseded, hidden, disposed, failed, or opposite req in flight", async () => {
    let calls = 0;
    const getter = () => {
      calls++;
      return { firstOrdinal: 205, lastOrdinal: 220 };
    };

    // 1) Under budget (200 <= 384) -> getter not called.
    const hSmall = createHarness({ initialOrdinal: 210 });
    hSmall.queries[0]!.resolve(makePage("t1", 201, 300, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    const pSmall = hSmall.core.loadOlder(getter);
    hSmall.queries[1]!.resolve(makePage("t1", 101, 200, { sequence: 11, hasMore: true }));
    await pSmall;
    assert.equal(calls, 0);

    // 2) Superseded by seek() before response arrives -> getter not called.
    const hSeek = createHarness({ initialOrdinal: 210 });
    hSeek.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    const pSuperseded = hSeek.core.loadOlder(getter);
    const pJump = hSeek.core.seek(50);
    hSeek.queries[1]!.resolve(makePage("t1", 101, 200, { sequence: 11, hasMore: true }));
    await pSuperseded;
    assert.equal(calls, 0);
    hSeek.queries[2]!.resolve(makePage("t1", 1, 100, { sequence: 12, hasMore: false, hasNewer: true }));
    await pJump;
    assert.equal(calls, 0);

    // 3) Hidden / disposed / reset before response arrives -> getter not called.
    const hDispose = createHarness({ initialOrdinal: 210 });
    hDispose.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    const pDisposed = hDispose.core.loadOlder(getter);
    hDispose.core.dispose();
    hDispose.queries[1]!.resolve(makePage("t1", 101, 200, { sequence: 11, hasMore: true }));
    await pDisposed;
    assert.equal(calls, 0);

    const hHide = createHarness({ initialOrdinal: 490 });
    hHide.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    const pHidden = hHide.core.loadNewer(getter);
    hHide.setActive(false);
    hHide.queries[1]!.resolve(makePage("t1", 501, 600, { sequence: 11, hasMore: true, hasNewer: true }));
    await pHidden;
    assert.equal(calls, 0);

    // 4) RPC error -> getter not called.
    const hErr = createHarness({ initialOrdinal: 210 });
    hErr.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    const pErr = hErr.core.loadOlder(getter);
    hErr.queries[1]!.reject(new Error("offline"));
    await pErr;
    assert.equal(calls, 0);

    // 5) Opposite direction request in flight -> getter not called when first finishes.
    const hBoth = createHarness({ initialOrdinal: 210 });
    hBoth.queries[0]!.resolve(makePage("t1", 201, 500, { sequence: 10, hasMore: true, hasNewer: true }));
    await Promise.resolve();
    await Promise.resolve();
    const pBothOlder = hBoth.core.loadOlder(getter);
    const pBothNewer = hBoth.core.loadNewer(() => ({ firstOrdinal: 245, lastOrdinal: 255 }));
    hBoth.queries[1]!.resolve(makePage("t1", 101, 200, { sequence: 11, hasMore: true }));
    await pBothOlder;
    assert.equal(calls, 0);
    hBoth.queries[2]!.resolve(makePage("t1", 501, 600, { sequence: 12, hasMore: true, hasNewer: true }));
    await pBothNewer;
    assert.equal(calls, 0);
  });
});

function makeUserItem(threadId: string, ordinal: number, text = `prompt-${ordinal}`, turnOrdinal = 1): Item {
  return {
    id: `${threadId}-user-${ordinal}`,
    threadId,
    turnId: `${threadId}-turn-${turnOrdinal}`,
    ordinal,
    kind: "user_message",
    origin: "user",
    taskId: null,
    text,
    resources: [],
    references: [],
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
  };
}

function makeToolItem(
  threadId: string,
  ordinal: number,
  turnOrdinal = 1,
  options: { status?: "completed" | "running"; output?: string } = {},
): Item {
  return {
    id: `${threadId}-tool-${ordinal}`,
    threadId,
    turnId: `${threadId}-turn-${turnOrdinal}`,
    ordinal,
    kind: "tool_call",
    tool: { kind: "command", command: `cmd-${ordinal}`, cwd: null },
    status: options.status ?? "completed",
    output: options.output ?? `out-${ordinal}`,
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
  };
}

interface LongFoldDataset {
  readonly threadId: string;
  readonly turn: Turn;
  readonly items: readonly Item[];
}

function makeLongFoldDataset(threadId: string, toolCount: number): LongFoldDataset {
  const turn = makeTurn(threadId, 1, "completed");
  const items: Item[] = [makeUserItem(threadId, 1, "run 1000 tools", 1)];
  for (let i = 0; i < toolCount; i++) {
    items.push(makeToolItem(threadId, 2 + i, 1));
  }
  items.push(makeItem(threadId, 2 + toolCount, "final concise reply", 1));
  return { threadId, turn, items };
}

function sliceLongFoldPage(dataset: LongFoldDataset, query: ThreadHistoryQuery, sequence = 10): ThreadHistoryPage {
  const all = dataset.items;
  const limit = query.limit;
  let start = 0;
  let end = all.length;

  if (query.aroundOrdinal !== undefined) {
    const idx = all.findIndex((item) => item.ordinal >= query.aroundOrdinal!);
    const center = idx < 0 ? all.length - 1 : idx;
    const half = Math.floor(limit / 2);
    start = Math.max(0, center - half);
    end = Math.min(all.length, start + limit);
    start = Math.max(0, end - limit);
  } else if (query.afterOrdinal !== undefined) {
    const idx = all.findIndex((item) => item.ordinal > query.afterOrdinal!);
    start = idx < 0 ? all.length : idx;
    end = Math.min(all.length, start + limit);
  } else if (query.beforeOrdinal !== null) {
    const idx = all.findIndex((item) => item.ordinal >= query.beforeOrdinal!);
    end = idx < 0 ? all.length : idx;
    start = Math.max(0, end - limit);
  } else {
    start = Math.max(0, all.length - limit);
    end = all.length;
  }

  const slice = all.slice(start, end);
  const isNewQuery = query.aroundOrdinal !== undefined || query.afterOrdinal !== undefined;
  return {
    sequence,
    threadId: dataset.threadId,
    turns: slice.length > 0 ? [dataset.turn] : [],
    items: slice,
    requests: [],
    hasMore: start > 0,
    ...(isNewQuery ? { hasNewer: end < all.length } : {}),
  };
}

function buildTestRows(state: ConversationState, live: readonly LiveItem[] = []) {
  return buildRows(
    {
      state,
      entries: orderedEntries(state),
      tasks: [],
      pending: [],
      clearPending: false,
      queue: [],
    },
    live,
  );
}

describe("HistoryWorkRun long-fold compaction and bounding", () => {
  test("single-turn 1000-tool fold pages upward to user ordinal 1 under normal and critical pressure without oscillation", async () => {
    const scenarios: ReadonlyArray<{
      readonly pressure: MemoryPressureLevel;
      readonly burstPages: number;
    }> = [
      { pressure: "normal", burstPages: 3 },
      { pressure: "critical", burstPages: 1 },
      { pressure: "critical", burstPages: 2 },
    ];

    for (const scenario of scenarios) {
      const threadId = `long-${scenario.pressure}-${scenario.burstPages}`;
      const dataset = makeLongFoldDataset(threadId, 1000); // ordinals 1 (user), 2..1001 (tools), 1002 (reply)
      const cache = new HistoryWindowCache();
      let local: WindowReaderLoad | null = null;
      const initialTailPage = sliceLongFoldPage(dataset, { threadId, beforeOrdinal: null, limit: 100 }, 10);
      const globalInitialState = fromHistory(initialTailPage);
      const globalLoad: WindowReaderLoad = {
        status: "ready",
        state: globalInitialState,
        loadingOlder: false,
        olderError: null,
      };
      const queries: ThreadHistoryQuery[] = [];

      const createReader = () =>
        createHistoryReaderCore({
          threadId,
          pane: "main",
          initialOrdinal: null,
          isActive: () => true,
          getLocalLoad: () => local,
          setLocalLoad: (next) => {
            local = next;
          },
          getGlobalLoad: () => globalLoad,
          openGlobal: () => {},
          retryGlobal: () => {},
          tryTrimGlobalTail: () => false,
          scheduleGlobalPrune: () => {},
          fetchHistory: async (q) => {
            queries.push(q);
            return sliceLongFoldPage(dataset, q, 10);
          },
          joinPrefetch: () => null,
          isForbiddenError: () => false,
          getPressure: () => scenario.pressure,
          cache,
          pageSize: 100,
        });

      const core = createReader();
      core.init();

      // Confirm real buildRows + visibleProtectionOrdinalRange on initial global tail protects [1001..1002].
      const initialRows = buildTestRows(globalInitialState);
      const initialVp = visibleProtectionOrdinalRange(initialRows, 0, initialRows.length - 1, {
        direction: "older",
        hasNewer: false,
      });
      assert.deepEqual(initialVp, { firstOrdinal: 1001, lastOrdinal: 1002 });

      // Step 0: opening loadOlder without a viewport (simulates opening a folded turn before scroll viewport exists).
      await core.loadOlder();
      const readLocal = (): WindowReaderLoad | null => local;
      const afterOpening = readLocal();
      assert.ok(afterOpening && afterOpening.status === "ready");
      let prevOldest = afterOpening.state.oldestOrdinal!;
      assert.equal(prevOldest, 803);
      assert.equal(afterOpening.state.historyWorkRuns?.length, 1);

      let safety = 0;
      while (safety++ < 30) {
        const current = (local ?? globalLoad) as Extract<WindowReaderLoad, { status: "ready" }>;
        if (!current.state.hasMore) break;

        for (let step = 0; step < scenario.burstPages; step++) {
          const cur = (local ?? globalLoad) as Extract<WindowReaderLoad, { status: "ready" }>;
          if (!cur.state.hasMore) break;
          const rows = buildTestRows(cur.state);
          const vp = visibleProtectionOrdinalRange(rows, 0, rows.length - 1, {
            direction: "older",
            hasNewer: cur.state.hasNewer,
          });
          assert.ok(vp, "expected real visible protection range");
          await core.loadOlder(() => vp);
          const after = (local ?? globalLoad) as Extract<WindowReaderLoad, { status: "ready" }>;
          assert.ok(
            after.state.oldestOrdinal! < prevOldest,
            `[${scenario.pressure}/${scenario.burstPages}] expected strict progress, got ${after.state.oldestOrdinal} from ${prevOldest}`,
          );
          prevOldest = after.state.oldestOrdinal!;
        }

        // Settled trim with real visibleProtectionOrdinalRange must not revert progress or trap in oscillation.
        const beforeTrim = (local ?? globalLoad) as Extract<WindowReaderLoad, { status: "ready" }>;
        const rowsBeforeTrim = buildTestRows(beforeTrim.state);
        const trimVp = visibleProtectionOrdinalRange(rowsBeforeTrim, 0, rowsBeforeTrim.length - 1, {
          hasNewer: beforeTrim.state.hasNewer,
        });
        assert.ok(trimVp);
        core.trim(trimVp.firstOrdinal, trimVp.lastOrdinal);
        const afterTrim = (local ?? globalLoad) as Extract<WindowReaderLoad, { status: "ready" }>;
        assert.equal(afterTrim.state.oldestOrdinal, prevOldest);
      }

      const finalReady = (local ?? globalLoad) as Extract<WindowReaderLoad, { status: "ready" }>;
      assert.equal(finalReady.state.hasMore, false);
      assert.equal(finalReady.state.oldestOrdinal, 1);
      assert.equal(finalReady.state.items.has(`${threadId}-user-1`), true);
      assert.equal(finalReady.state.items.has(`${threadId}-i-1002`), true);
      assert.equal(finalReady.state.items.size, 4);
      assert.deepEqual(finalReady.state.historyWorkRuns, [
        {
          threadId,
          turnId: `${threadId}-turn-1`,
          firstId: `${threadId}-tool-2`,
          lastId: `${threadId}-tool-1001`,
          firstOrdinal: 2,
          lastOrdinal: 1001,
          toolCount: 1000,
        },
      ]);

      // Real buildRows attaches the coalesced HistoryWorkRun to the fold row.
      const finalRows = buildTestRows(finalReady.state);
      const foldRow = finalRows.find((r) => r.kind === "episode" || r.kind === "tools");
      assert.ok(foldRow && (foldRow.kind === "episode" || foldRow.kind === "tools"));
      assert.equal(foldRow.historyWorkRuns?.length, 1);
      assert.equal(foldRow.historyWorkRuns?.[0]?.toolCount, 1000);

      // Shared global live tail remains completely untouched (uncompacted 100 raw items for Overview/other panes).
      assert.equal(globalLoad.state.items.size, 100);
      assert.equal(globalLoad.state.historyWorkRuns, undefined);

      // A whole collapsed turn can fit on one screen. Following the end has
      // no reading ordinal, but must not replace the fold with 99 tail steps.
      const readsBeforeSwitch = queries.length;
      core.remember(null);
      core.onHide();
      core.remember(null);
      assert.equal(readLocal(), null);
      cache.trimForPressure(scenario.pressure);
      core.onActivate();
      core.latest();
      const restored = readLocal();
      assert.ok(restored && restored.status === "ready");
      assert.equal(restored.state.oldestOrdinal, 1);
      assert.equal(restored.state.historyWorkRuns?.[0]?.toolCount, 1000);
      assert.equal(restored.state.items.size, 4);
      assert.equal(restored.state.items.has(`${threadId}-i-1002`), true);
      assert.equal(queries.length, readsBeforeSwitch);
      assert.equal(cache.getRememberedOrdinal("main", threadId), null);
      assert.equal(restored.state.hasNewer, undefined);
      // With three sessions the list's follow-end effect may run before
      // the hidden reader's activation effect, reversing the order above.
      core.onHide();
      core.latest();
      core.remember(null);
      core.onActivate();
      const followed = readLocal();
      assert.ok(followed && followed.status === "ready");
      assert.equal(followed.state.oldestOrdinal, 1);
      assert.equal(followed.state.historyWorkRuns?.[0]?.toolCount, 1000);
      assert.equal(queries.length, readsBeforeSwitch);
      // Cold remount uses the same bounded tail. A reset must invalidate it.
      core.dispose();
      local = null;
      const remounted = createReader();
      remounted.init();
      remounted.latest();
      const reopened = readLocal();
      assert.ok(reopened && reopened.status === "ready");
      assert.equal(reopened.state.historyWorkRuns?.[0]?.toolCount, 1000);
      assert.equal(queries.length, readsBeforeSwitch);
      remounted.dispose();
      assert.ok(cache.compactTail("main", threadId));
      assert.equal(cache.compactTail("side", threadId), null);
      cache.onReset(new Set([threadId]));
      assert.equal(cache.compactTail("main", threadId), null);
      assert.equal(globalLoad.state.items.has(`${threadId}-i-1002`), true);
      assert.equal(globalLoad.state.oldestOrdinal, 903);
      assert.ok(queries.length <= 10);
    }
  });

  test("reverse loadNewer across 1000-tool turn stitches into live tail and re-compacts without reintroducing interior bodies", async () => {
    const threadId = "long-newer";
    const dataset = makeLongFoldDataset(threadId, 1000);
    const cache = new HistoryWindowCache();
    const startPage = sliceLongFoldPage(dataset, { threadId, beforeOrdinal: null, limit: 100, aroundOrdinal: 1 }, 10);
    let local: WindowReaderLoad | null = {
      status: "ready",
      state: compactHistoryWork(fromHistory(startPage)),
      loadingOlder: false,
      olderError: null,
      loadingNewer: false,
      newerError: null,
    };
    const globalTailState = fromHistory(sliceLongFoldPage(dataset, { threadId, beforeOrdinal: null, limit: 100 }, 10));
    const globalLoad: WindowReaderLoad = {
      status: "ready",
      state: globalTailState,
      loadingOlder: false,
      olderError: null,
    };

    const core = createHistoryReaderCore({
      threadId,
      pane: "main",
      initialOrdinal: null,
      isActive: () => true,
      getLocalLoad: () => local,
      setLocalLoad: (next) => {
        local = next;
      },
      getGlobalLoad: () => globalLoad,
      openGlobal: () => {},
      retryGlobal: () => {},
      tryTrimGlobalTail: () => false,
      scheduleGlobalPrune: () => {},
      fetchHistory: async (q) => sliceLongFoldPage(dataset, q, 10),
      joinPrefetch: () => null,
      isForbiddenError: () => false,
      getPressure: () => "critical",
      cache,
      pageSize: 100,
    });

    let steps = 0;
    while (steps++ < 20) {
      const cur = (local ?? globalLoad) as Extract<WindowReaderLoad, { status: "ready" }>;
      if (cur.state.hasNewer !== true) break;
      const rows = buildTestRows(cur.state);
      const vp = visibleProtectionOrdinalRange(rows, 0, rows.length - 1, {
        direction: "newer",
        hasNewer: cur.state.hasNewer,
      });
      await core.loadNewer(vp ? () => vp : undefined);
    }

    // Must remain local compacted (not decompacted into 100 raw live-tail items), attached to tail with zero overlap.
    assert.ok(local && local.status === "ready");
    assert.equal(local.state.hasNewer, undefined);
    assert.equal(local.state.hasMore, false);
    assert.equal(local.state.items.size, 4);
    assert.equal(local.state.items.has(`${threadId}-user-1`), true);
    assert.equal(local.state.items.has(`${threadId}-i-1002`), true);
    assert.deepEqual(local.state.historyWorkRuns, [
      {
        threadId,
        turnId: `${threadId}-turn-1`,
        firstId: `${threadId}-tool-2`,
        lastId: `${threadId}-tool-1001`,
        firstOrdinal: 2,
        lastOrdinal: 1001,
        toolCount: 1000,
      },
    ]);

    // Direct stitchWithLiveTail check when live tail covers window start: avoids adoptLive decompaction.
    const partialRunWindow = compactHistoryWork(
      fromHistory({
        sequence: 10,
        threadId,
        turns: [dataset.turn],
        items: dataset.items.slice(902), // 903..1002
        requests: [],
        hasMore: true,
      }),
    );
    const stitched = stitchWithLiveTail(partialRunWindow, globalTailState);
    assert.equal(stitched.kind, "stitched");
    assert.equal(stitched.state.items.size, 3); // 903, 1001, 1002
    assert.equal(stitched.state.historyWorkRuns?.length, 1);
  });

  test("expanded fold protection range keeps outer window compacted and bounded instead of retaining 1000 raw items", () => {
    const threadId = "long-expanded";
    const dataset = makeLongFoldDataset(threadId, 1000);
    const extraTurns: Turn[] = [dataset.turn];
    const extraItems: Item[] = [...dataset.items];
    for (let o = 1003; o <= 1352; o++) {
      extraTurns.push(makeTurn(threadId, o));
      extraItems.push(makeItem(threadId, o, `after-${o}`, o));
    }
    const compacted = compactHistoryWork(
      fromHistory({
        sequence: 10,
        threadId,
        turns: extraTurns,
        items: extraItems,
        requests: [],
        hasMore: false,
      }),
    );
    assert.equal(compacted.historyWorkRuns?.length, 1);
    assert.equal(compacted.items.size, 354); // 1, 2, 1001, 1002 + 350 extra

    const rows = buildTestRows(compacted);
    const foldIdx = rows.findIndex((r) => r.kind === "episode" || r.kind === "tools");
    assert.ok(foldIdx >= 0);

    // Expanded fold protects full [2..1001] range; because interior is compacted, core is only 2 entries.
    const expandedVp = visibleProtectionOrdinalRange(rows, foldIdx, foldIdx + 1, {
      isEpisodeOpen: () => true,
      isToolsOpen: () => true,
    });
    assert.deepEqual(expandedVp, { firstOrdinal: 2, lastOrdinal: 1002 });

    const trimmed = trimWindowAroundViewport(
      compacted,
      expandedVp.firstOrdinal,
      expandedVp.lastOrdinal,
      viewportTrimLimitsForPressure("critical"),
    );
    assert.ok(trimmed.items.size <= 80);
    assert.equal(trimmed.items.has(`${threadId}-tool-2`), true);
    assert.equal(trimmed.items.has(`${threadId}-tool-1001`), true);
    assert.equal(trimmed.historyWorkRuns?.length, 1);
    assert.equal(trimmed.hasNewer, true);
  });

  test("windowContainsOrdinal rejects compacted interior; seek(500) fetches real aroundOrdinal page and resists settled trim & tail events", async () => {
    const threadId = "long-seek";
    const dataset = makeLongFoldDataset(threadId, 1000);
    const cache = new HistoryWindowCache();
    const compactedFull = compactHistoryWork(
      fromHistory({
        sequence: 10,
        threadId,
        turns: [dataset.turn],
        items: [...dataset.items],
        requests: [],
        hasMore: false,
      }),
    );

    assert.equal(windowContainsOrdinal(compactedFull, 1), true);
    assert.equal(windowContainsOrdinal(compactedFull, 2), true);
    assert.equal(windowContainsOrdinal(compactedFull, 1001), true);
    assert.equal(windowContainsOrdinal(compactedFull, 1002), true);
    assert.equal(windowContainsOrdinal(compactedFull, 500), false);

    // Park the compacted window in cache under endpoint 1001: it must NEVER impersonate an interior hit for 500.
    cache.putAnchor("main", threadId, compactedFull, 1001);
    assert.equal(cache.findCovering("main", threadId, 500), null);
    assert.ok(cache.findCovering("main", threadId, 1001));

    let local: WindowReaderLoad | null = {
      status: "ready",
      state: compactedFull,
      loadingOlder: false,
      olderError: null,
      loadingNewer: false,
      newerError: null,
    };
    const globalLoad: WindowReaderLoad = {
      status: "ready",
      state: fromHistory(sliceLongFoldPage(dataset, { threadId, beforeOrdinal: null, limit: 100 }, 10)),
      loadingOlder: false,
      olderError: null,
    };
    const queries: ThreadHistoryQuery[] = [];

    const core = createHistoryReaderCore({
      threadId,
      pane: "main",
      initialOrdinal: null,
      isActive: () => true,
      getLocalLoad: () => local,
      setLocalLoad: (next) => {
        local = next;
      },
      getGlobalLoad: () => globalLoad,
      openGlobal: () => {},
      retryGlobal: () => {},
      tryTrimGlobalTail: () => false,
      scheduleGlobalPrune: () => {},
      fetchHistory: async (q) => {
        queries.push(q);
        return sliceLongFoldPage(dataset, q, 10);
      },
      joinPrefetch: () => null,
      isForbiddenError: () => false,
      getPressure: () => "normal",
      cache,
      pageSize: 100,
    });

    await core.seek(500);
    assert.equal(queries.length, 1);
    assert.equal(queries[0]?.aroundOrdinal, 500);
    assert.ok(local && local.status === "ready");
    assert.equal(local.state.items.has(`${threadId}-tool-500`), true);
    assert.equal(local.state.historyWorkRuns, undefined);

    // Settled trim within budget must NOT compact the freshly sought aroundOrdinal hit.
    assert.equal(core.trim(495, 505), false);
    assert.equal(local.state.items.has(`${threadId}-tool-500`), true);

    // Unrelated background tail event (ordinal 2000) must NOT compact the sought window or lose item 500.
    core.onEvent({
      sequence: 11,
      eventId: "e-11",
      occurredAt: 1100,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeItem(threadId, 2000, "new tail msg", 2) },
    } as OrchestrationEvent);
    assert.equal(local.state.items.has(`${threadId}-tool-500`), true);
    assert.equal(local.state.historyWorkRuns, undefined);
  });

  test("one-sided trims, rollback, trimConversationToTail, global-tail local fork, and byte accounting keep HistoryWorkRun consistent", () => {
    const threadId = "long-slice";
    const dataset = makeLongFoldDataset(threadId, 200); // 1 (user), 2..201 (tools), 202 (reply)
    const turns: Turn[] = [dataset.turn];
    const items: Item[] = [...dataset.items];
    for (let o = 203; o <= 400; o++) {
      turns.push(makeTurn(threadId, o));
      items.push(makeItem(threadId, o, `tail-${o}`, o));
    }
    const base = compactHistoryWork(
      fromHistory({
        sequence: 10,
        threadId,
        turns,
        items,
        requests: [],
        hasMore: false,
      }),
    );
    assert.equal(base.historyWorkRuns?.length, 1);

    // Byte estimation includes fixed metadata overhead per HistoryWorkRun.
    const { historyWorkRuns: _omitted, ...withoutRuns } = base;
    assert.equal(estimateConversationBytes(base) - estimateConversationBytes(withoutRuns), WORK_RUN_OVERHEAD_BYTES);

    // Older-side trim dropping firstId (2) keeps lastId (201) -> removes run, oldestOrdinal = 201, hasMore = true.
    // Next loadOlder uses beforeOrdinal=201 and never skips interior 3..200.
    const olderTrimmed = trimWindowAroundViewport(base, 390, 400, {
      triggerEntries: 10,
      triggerBytes: 1024 * 1024,
      targetEntries: 200,
      targetBytes: 1024 * 1024,
      minWindowEntries: 12,
      tailSnapEntries: 4,
      headSnapEntries: 4,
    });
    assert.equal(olderTrimmed.items.has(`${threadId}-tool-2`), false);
    assert.equal(olderTrimmed.items.has(`${threadId}-tool-201`), true);
    assert.equal(olderTrimmed.historyWorkRuns, undefined);
    assert.equal(olderTrimmed.oldestOrdinal, 201);
    assert.equal(olderTrimmed.hasMore, true);

    // Newer-side trim dropping lastId (201) keeps firstId (2) -> removes run, newestOrdinal = 2, hasNewer = true.
    // Next loadNewer uses afterOrdinal=2 and never skips interior 3..200.
    const newerTrimmed = trimWindowAroundViewport(base, 1, 2, {
      triggerEntries: 10,
      triggerBytes: 1024 * 1024,
      targetEntries: 2,
      targetBytes: 1024 * 1024,
      minWindowEntries: 2,
      tailSnapEntries: 0,
      headSnapEntries: 0,
    });
    assert.equal(newerTrimmed.items.has(`${threadId}-tool-2`), true);
    assert.equal(newerTrimmed.items.has(`${threadId}-tool-201`), false);
    assert.equal(newerTrimmed.historyWorkRuns, undefined);
    assert.equal(newerTrimmed.newestOrdinal, 2);
    assert.equal(newerTrimmed.hasNewer, true);

    // trimConversationToTail also drops HistoryWorkRun when firstId is trimmed off the older end.
    const tailTrimmed = trimConversationToTail(base, { maxEntries: 200, maxBytes: 1024 * 1024 });
    assert.equal(tailTrimmed.items.has(`${threadId}-tool-2`), false);
    assert.equal(tailTrimmed.items.has(`${threadId}-tool-201`), true);
    assert.equal(tailTrimmed.historyWorkRuns, undefined);

    // Rollback inside the run drops the dead HistoryWorkRun via retainedWorkRuns.
    let local: WindowReaderLoad | null = {
      status: "ready",
      state: base,
      loadingOlder: false,
      olderError: null,
      loadingNewer: false,
      newerError: null,
    };
    const core = createHistoryReaderCore({
      threadId,
      pane: "main",
      initialOrdinal: null,
      isActive: () => true,
      getLocalLoad: () => local,
      setLocalLoad: (next) => {
        local = next;
      },
      getGlobalLoad: () => undefined,
      openGlobal: () => {},
      retryGlobal: () => {},
      tryTrimGlobalTail: () => false,
      scheduleGlobalPrune: () => {},
      fetchHistory: async () => makePage(threadId, 1, 1),
      joinPrefetch: () => null,
      isForbiddenError: () => false,
      getPressure: () => "normal",
      cache: new HistoryWindowCache(),
    });
    core.onEvent({
      sequence: 11,
      eventId: "rb-11",
      occurredAt: 1100,
      commandId: null,
      type: "thread.rolledBack",
      payload: {
        threadId,
        fromTurnOrdinal: 1,
        fromOrdinal: 100,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: null,
        rolledBackAt: 1100,
      },
    } as OrchestrationEvent);
    assert.ok(local && local.status === "ready");
    assert.equal(local.state.historyWorkRuns, undefined);

    // Settled trim on an over-budget global tail forks locally with compaction without mutating shared global tail.
    const bigGlobalRaw = fromHistory({
      sequence: 20,
      threadId: "global-big",
      turns: [makeTurn("global-big", 1, "completed")],
      items: [
        makeUserItem("global-big", 1, "prompt", 1),
        ...Array.from({ length: 350 }, (_, idx) => makeToolItem("global-big", 2 + idx, 1)),
        makeItem("global-big", 352, "done", 1),
      ],
      requests: [],
      hasMore: false,
    });
    let globalLocal: WindowReaderLoad | null = null;
    let tryTrimGlobalCalled = 0;
    const globalReader = createHistoryReaderCore({
      threadId: "global-big",
      pane: "main",
      initialOrdinal: null,
      isActive: () => true,
      getLocalLoad: () => globalLocal,
      setLocalLoad: (next) => {
        globalLocal = next;
      },
      getGlobalLoad: () => ({
        status: "ready",
        state: bigGlobalRaw,
        loadingOlder: false,
        olderError: null,
      }),
      openGlobal: () => {},
      retryGlobal: () => {},
      tryTrimGlobalTail: () => {
        tryTrimGlobalCalled++;
        return true;
      },
      scheduleGlobalPrune: () => {},
      fetchHistory: async () => makePage("global-big", 1, 1),
      joinPrefetch: () => null,
      isForbiddenError: () => false,
      getPressure: () => "normal",
      cache: new HistoryWindowCache(),
    });
    assert.equal(globalReader.trim(351, 352), true);
    assert.equal(tryTrimGlobalCalled, 0);
    const readGlobalLocal = (): WindowReaderLoad | null => globalLocal;
    const trimmedGlobalLocal = readGlobalLocal();
    assert.ok(trimmedGlobalLocal && trimmedGlobalLocal.status === "ready");
    assert.equal(trimmedGlobalLocal.state.items.size, 4);
    assert.equal(trimmedGlobalLocal.state.historyWorkRuns?.length, 1);
    assert.equal(bigGlobalRaw.items.size, 352);
    assert.equal(bigGlobalRaw.historyWorkRuns, undefined);
  });

  test("long running turn compacts settled tools on live growth while keeping running tool, unfinished reply, and live stream visible", () => {
    const threadId = "long-running";
    const runningTurn = makeTurn(threadId, 1, "running");
    const initialItems: Item[] = [makeUserItem(threadId, 1, "investigate", 1)];
    for (let o = 2; o <= 120; o++) {
      initialItems.push(makeToolItem(threadId, o, 1, { status: "completed" }));
    }
    let local: WindowReaderLoad | null = {
      status: "ready",
      state: fromHistory({
        sequence: 10,
        threadId,
        turns: [runningTurn],
        items: initialItems,
        requests: [],
        hasMore: false,
      }),
      loadingOlder: false,
      olderError: null,
      loadingNewer: false,
      newerError: null,
    };

    const core = createHistoryReaderCore({
      threadId,
      pane: "main",
      initialOrdinal: null,
      isActive: () => true,
      getLocalLoad: () => local,
      setLocalLoad: (next) => {
        local = next;
      },
      getGlobalLoad: () => undefined,
      openGlobal: () => {},
      retryGlobal: () => {},
      tryTrimGlobalTail: () => false,
      scheduleGlobalPrune: () => {},
      fetchHistory: async () => makePage(threadId, 1, 1),
      joinPrefetch: () => null,
      isForbiddenError: () => false,
      getPressure: () => "critical", // triggerEntries = 120
      cache: new HistoryWindowCache(),
    });

    // Item 121 pushes items.size to 121 (> critical triggerEntries 120), triggering live compaction of 2..121.
    core.onEvent({
      sequence: 11,
      eventId: "e-11",
      occurredAt: 1100,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeToolItem(threadId, 121, 1, { status: "completed" }) },
    } as OrchestrationEvent);

    // Running tool 122 + empty unfinished assistant_message 123 arrive while turn is still running.
    core.onEvent({
      sequence: 12,
      eventId: "e-12",
      occurredAt: 1200,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeToolItem(threadId, 122, 1, { status: "running", output: "" }) },
    } as OrchestrationEvent);
    core.onEvent({
      sequence: 13,
      eventId: "e-13",
      occurredAt: 1300,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeItem(threadId, 123, "", 1) },
    } as OrchestrationEvent);

    assert.ok(local && local.status === "ready");
    assert.equal(local.state.historyWorkRuns?.length, 1);
    assert.equal(local.state.historyWorkRuns?.[0]?.firstOrdinal, 2);
    assert.equal(local.state.historyWorkRuns?.[0]?.lastOrdinal, 121);
    assert.equal(local.state.items.has(`${threadId}-tool-122`), true);
    assert.equal(local.state.items.has(`${threadId}-i-123`), true);

    const liveStream: LiveItem = {
      threadId,
      turnId: `${threadId}-turn-1`,
      itemId: `${threadId}-i-123`,
      kind: "assistant_message",
      text: "streaming partial answer...",
      truncated: false,
    };
    const rows = buildTestRows(local.state, [liveStream]);
    assert.ok(rows.some((row) => row.kind === "live" && row.live.text === "streaming partial answer..."));
    assert.ok(
      rows.some(
        (row) =>
          (row.kind === "item" && row.item.id === `${threadId}-tool-122`) ||
          (row.kind === "tools" && row.rows.some((r) => r.key === `${threadId}-tool-122`)) ||
          (row.kind === "episode" && row.innerKeys.includes(`${threadId}-tool-122`)),
      ),
    );
  });
});
