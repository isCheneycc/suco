import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, OrchestrationEvent, Turn } from "@suco/protocol";
import { fromHistory } from "./conversation.ts";
import { WORK_RUN_OVERHEAD_BYTES } from "./conversationBudget.ts";
import { type ThreadHistoryPage, windowBounds } from "./historyWindow.ts";
import { AnchorPrefetcher, HistoryWindowCache } from "./historyWindowCache.ts";
import { compactHistoryWork } from "./historyWorkRuns.ts";

const MODEL = { provider: "codex", model: "gpt-6.3-astra", effort: null, speed: null, ultracode: false } as const;

function makeTurn(threadId: string, ordinal: number): Turn {
  return {
    id: `${threadId}-turn-${ordinal}`,
    threadId,
    ordinal,
    status: "completed",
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
    completedAt: ordinal * 1000 + 100,
    error: null,
    usage: null,
    handoff: null,
    interruptRequestedAt: null,
    undoneAt: null,
    guest: null,
    checklist: null,
  };
}

function makeItem(threadId: string, ordinal: number, text = `msg-${ordinal}`): Item {
  return {
    id: `${threadId}-i-${ordinal}`,
    threadId,
    turnId: `${threadId}-turn-${ordinal}`,
    ordinal,
    kind: "assistant_message",
    text,
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
  };
}

function makeState(
  threadId: string,
  from: number,
  to: number,
  options: { hasMore?: boolean; hasNewer?: boolean; textLen?: number; sequence?: number } = {},
) {
  const turns: Turn[] = [];
  const items: Item[] = [];
  for (let o = from; o <= to; o++) {
    turns.push(makeTurn(threadId, o));
    items.push(makeItem(threadId, o, options.textLen ? "a".repeat(options.textLen) : `msg-${o}`));
  }
  return fromHistory({
    sequence: options.sequence ?? 10,
    threadId,
    turns,
    items,
    requests: [],
    hasMore: options.hasMore ?? from > 1,
    ...(options.hasNewer !== undefined ? { hasNewer: options.hasNewer } : {}),
  });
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

function rollbackEvent(sequence: number, threadId: string, fromOrdinal: number): OrchestrationEvent {
  return {
    sequence,
    eventId: `e-${sequence}`,
    occurredAt: sequence * 100,
    commandId: null,
    type: "thread.rolledBack",
    payload: {
      threadId,
      fromTurnOrdinal: fromOrdinal,
      fromOrdinal,
      conversations: [],
      contextClearPending: false,
      promoted: [],
      lastTaskNumber: null,
      rolledBackAt: sequence * 100,
    },
  } as OrchestrationEvent;
}

describe("HistoryWindowCache two-zone isolation and budgets", () => {
  test("protects 6 parked sessions in Anchor Zone from continuous Browse Zone churn", () => {
    const cache = new HistoryWindowCache({
      maxAnchorSessions: 6,
      maxAnchorBytes: 2 * 1024 * 1024,
      maxBrowseEntries: 3,
      maxBrowseBytes: 512 * 1024,
      maxBrowseItemBytes: 256 * 1024,
    });

    // Park 6 sessions at mid-history anchor positions.
    for (let s = 1; s <= 6; s++) {
      const id = `session-${s}`;
      cache.setRememberedOrdinal("main", id, 150);
      cache.putAnchor("main", id, makeState(id, 1, 300, { hasMore: false, hasNewer: false }), 150);
    }
    assert.equal(cache.anchorCount, 6);

    // Flood Browse Zone with 20 deep-browse sessions: must NEVER evict any of the 6 parked Anchor Zone sessions.
    for (let b = 1; b <= 20; b++) {
      const id = `browse-${b}`;
      cache.putBrowse(id, makeState(id, 1, 40, { hasMore: true, hasNewer: true, textLen: 500 }));
    }
    assert.ok(cache.browseCount <= 3);
    assert.equal(cache.anchorCount, 6);
    for (let s = 1; s <= 6; s++) {
      const hit = cache.findCovering("main", `session-${s}`, 150);
      assert.ok(hit, `expected session-${s} anchor window to survive browse churn`);
      assert.ok(hit.items.size <= 60);
    }
  });

  test("evicts oldest Anchor Zone session past 6 while retaining its remembered ordinal for hover prefetch", () => {
    const cache = new HistoryWindowCache({ maxAnchorSessions: 6 });
    for (let s = 1; s <= 7; s++) {
      const id = `s-${s}`;
      cache.setRememberedOrdinal("main", id, s * 100);
      cache.putAnchor("main", id, makeState(id, s * 100 - 20, s * 100 + 20, { hasNewer: true }), s * 100);
    }
    assert.equal(cache.anchorCount, 6);
    assert.equal(cache.findCovering("main", "s-1", 100), null);
    // Remembered ordinal still persists so hovering s-1 prefetches aroundOrdinal=100.
    assert.equal(cache.getRememberedOrdinal("main", "s-1"), 100);
    assert.ok(cache.findCovering("main", "s-7", 700));
  });

  test("keeps main and side pane anchors isolated for the same thread and drops on remember(null)", () => {
    const cache = new HistoryWindowCache();
    cache.setRememberedOrdinal("main", "t1", 50);
    cache.putAnchor("main", "t1", makeState("t1", 30, 70, { hasNewer: true }), 50);
    cache.setRememberedOrdinal("side", "t1", 250);
    cache.putAnchor("side", "t1", makeState("t1", 230, 270, { hasNewer: true }), 250);

    assert.equal(cache.findCovering("main", "t1", 50)?.items.has("t1-i-50"), true);
    assert.equal(cache.findCovering("side", "t1", 250)?.items.has("t1-i-250"), true);

    cache.setRememberedOrdinal("main", "t1", null);
    assert.equal(cache.getRememberedOrdinal("main", "t1"), null);
    assert.equal(cache.getRememberedOrdinal("side", "t1"), 250);
    assert.equal(cache.anchorCount, 1);
  });

  test("applyEvent updates in-window items, caps growing tail-attached anchors, and invalidates on rollback/delete", () => {
    const cache = new HistoryWindowCache();
    // Tail-attached anchor parked at ordinal 50 in [1..60].
    cache.setRememberedOrdinal("main", "t1", 50);
    cache.putAnchor("main", "t1", makeState("t1", 1, 60, { hasMore: false, hasNewer: false, sequence: 10 }), 50);

    // 25 new live tail items arrive -> anchor auto-re-slices around 50 and detaches (`hasNewer: true`), stopping growth!
    for (let o = 61; o <= 85; o++) {
      cache.applyEvent(itemEvent(10 + (o - 60), makeItem("t1", o, `live-${o}`)));
    }
    const afterGrowth = cache.findCovering("main", "t1", 50);
    assert.ok(afterGrowth);
    assert.ok(afterGrowth.items.size <= 60);
    assert.equal(afterGrowth.hasNewer, true);
    assert.ok(windowBounds(afterGrowth).newest! < 85);

    // In-window update refreshes item 50 cleanly.
    cache.applyEvent(itemEvent(100, makeItem("t1", 50, "edited-50")));
    assert.equal(
      (cache.findCovering("main", "t1", 50)!.items.get("t1-i-50") as Extract<Item, { kind: "assistant_message" }>).text,
      "edited-50",
    );

    // Rollback before anchor 50 clears both anchor window and remembered ordinal.
    cache.applyEvent(rollbackEvent(101, "t1", 40));
    assert.equal(cache.findCovering("main", "t1", 50), null);
    assert.equal(cache.getRememberedOrdinal("main", "t1"), null);
  });

  test("trimForPressure shrinks Browse Zone and Anchor Zone without collapsing anchor below minEntries", () => {
    const cache = new HistoryWindowCache();
    for (let s = 1; s <= 6; s++) {
      const id = `s-${s}`;
      cache.putAnchor("main", id, makeState(id, 1, 60, { hasNewer: true, textLen: 1000 }), 30);
    }
    cache.putBrowse("b-1", makeState("b-1", 1, 40, { hasNewer: true, textLen: 500 }));
    const bytesBefore = cache.estimatedBytes();

    cache.trimForPressure("high");
    assert.ok(cache.estimatedBytes() < bytesBefore);
    for (let s = 1; s <= 6; s++) {
      const hit = cache.findCovering("main", `s-${s}`, 30);
      assert.ok(hit);
      assert.ok(hit.items.size >= 12);
    }

    cache.trimForPressure("critical");
    assert.equal(cache.browseCount, 0);
    for (let s = 1; s <= 6; s++) {
      const id = `s-${s}`;
      const hit = cache.findCovering("main", id, 30);
      assert.ok(hit && hit.items.has(`${id}-i-30`), `expected a warm return to ${id}`);
      cache.putAnchor("main", id, hit, 30, "critical");
    }
    assert.ok(cache.estimatedBytes() <= 768 * 1024);
  });

  test("critical pressure keeps parked live tails small even as the next replies arrive", () => {
    const cache = new HistoryWindowCache({ maxBrowseEntries: 0 });
    cache.putAnchor("main", "t", makeState("t", 1, 20), 19, "critical");
    for (let n = 21; n <= 65; n++) {
      cache.applyEvent(itemEvent(n, makeItem("t", n)), "critical");
    }
    const hit = cache.findCovering("main", "t", 19);
    assert.ok(hit && hit.items.has("t-i-19"));
    assert.ok(hit.items.size <= 20);
    assert.equal(hit.hasNewer, true);
    assert.equal(cache.putBrowse("t", hit, "high"), false);
  });

  test("parking large messages shares the critical byte budget across six anchors", () => {
    const cache = new HistoryWindowCache();
    for (let n = 1; n <= 6; n++) {
      const id = "large-" + n;
      cache.putAnchor("main", id, makeState(id, 1, 60, { textLen: 6750 }), 30, "critical");
    }
    cache.setRememberedOrdinal("main", "huge", 1);
    cache.putAnchor("main", "huge", makeState("huge", 1, 1, { textLen: 200000 }), 1, "critical");
    assert.equal(cache.getRememberedOrdinal("main", "huge"), 1);
    assert.equal(cache.findCovering("main", "huge", 1), null);
    for (let n = 1; n <= 6; n++) {
      const id = "large-" + n;
      assert.ok(cache.findCovering("main", id, 30)?.items.has(id + "-i-30"));
    }
    assert.ok(cache.estimatedBytes() <= 768 * 1024);
  });

  test("onReset clears window payloads while preserving remembered ordinals only for live threads", () => {
    const cache = new HistoryWindowCache();
    cache.setRememberedOrdinal("main", "alive", 120);
    cache.setRememberedOrdinal("main", "gone", 80);
    cache.putAnchor("main", "alive", makeState("alive", 100, 140, { hasNewer: true }), 120);

    cache.onReset(new Set(["alive"]));
    assert.equal(cache.anchorCount, 0);
    assert.equal(cache.getRememberedOrdinal("main", "alive"), 120);
    assert.equal(cache.getRememberedOrdinal("main", "gone"), null);

    cache.clear();
    assert.equal(cache.getRememberedOrdinal("main", "alive"), null);
  });
});

describe("AnchorPrefetcher", () => {
  test("runs at most one speculative prefetch at a time, writes to Browse Zone, and swallows pure-hover errors", async () => {
    const cache = new HistoryWindowCache();
    const calls: Array<{
      id: string;
      ordinal: number;
      resolve: (page: ThreadHistoryPage) => void;
      reject: (error: unknown) => void;
    }> = [];
    const prefetcher = new AnchorPrefetcher(
      (id, ordinal) =>
        new Promise<ThreadHistoryPage>((resolve, reject) => {
          calls.push({ id, ordinal, resolve, reject });
        }),
      cache,
    );

    const p1 = prefetcher.prefetch("t1", 200);
    // Second concurrent prefetch is ignored (single-slot discipline).
    await prefetcher.prefetch("t2", 300);
    assert.equal(calls.length, 1);

    calls[0]!.resolve({
      sequence: 10,
      threadId: "t1",
      turns: [makeTurn("t1", 200)],
      items: [makeItem("t1", 200, "prefetched")],
      requests: [],
      hasMore: true,
      hasNewer: true,
    });
    await p1;
    assert.equal(cache.anchorCount, 0);
    assert.equal(cache.browseCount, 1);
    assert.ok(cache.findCovering("main", "t1", 200));

    // Pure hover failure stays silent and frees the slot for subsequent prefetches.
    const p2 = prefetcher.prefetch("t2", 300);
    calls[1]!.reject(new Error("offline"));
    await p2;
    assert.equal(cache.findCovering("main", "t2", 300), null);

    // Slot is free again; legacy Host response (missing hasNewer) is ignored.
    const p3 = prefetcher.prefetch("t3", 50);
    calls[2]!.resolve({
      sequence: 11,
      threadId: "t3",
      turns: [makeTurn("t3", 999)],
      items: [makeItem("t3", 999, "tail")],
      requests: [],
      hasMore: true,
    });
    await p3;
    assert.equal(cache.findCovering("main", "t3", 50), null);
  });
});

function makeToolItem(threadId: string, ordinal: number, turnOrdinal = 1): Item {
  return {
    id: `${threadId}-tool-${ordinal}`,
    threadId,
    turnId: `${threadId}-turn-${turnOrdinal}`,
    ordinal,
    kind: "tool_call",
    tool: { kind: "command", command: `cmd-${ordinal}`, cwd: null },
    status: "completed",
    output: `out-${ordinal}`,
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
  };
}

function makeCompactedToolState(threadId: string, toolCount: number) {
  const turn = makeTurn(threadId, 1);
  const items: Item[] = [];
  for (let o = 1; o <= toolCount; o++) {
    items.push(makeToolItem(threadId, o, 1));
  }
  return compactHistoryWork(
    fromHistory({
      sequence: 10,
      threadId,
      turns: [turn],
      items,
      requests: [],
      hasMore: false,
      hasNewer: false,
    }),
  );
}

describe("HistoryWindowCache with compacted HistoryWorkRun", () => {
  test("never parks or serves a compacted run as a hit for an unmaterialized interior ordinal", () => {
    const cache = new HistoryWindowCache();
    const compacted = makeCompactedToolState("t-run", 100); // run 1..100, only endpoints 1 & 100 materialized
    assert.equal(compacted.historyWorkRuns?.length, 1);

    // Parking under an unmaterialized interior anchor (50) is rejected.
    cache.putAnchor("main", "t-run", compacted, 50);
    assert.equal(cache.anchorCount, 0);

    // Parking under an endpoint (100) succeeds; interior lookup (50) still misses, endpoints hit.
    cache.putAnchor("main", "t-run", compacted, 100);
    assert.equal(cache.anchorCount, 1);
    assert.equal(cache.findCovering("main", "t-run", 50), null);
    assert.ok(cache.findCovering("main", "t-run", 1));
    assert.ok(cache.findCovering("main", "t-run", 100));
  });

  test("re-compacts interior event updates, drops runs on rollback, and accounts for run metadata bytes", () => {
    const cache = new HistoryWindowCache();
    const compacted = makeCompactedToolState("t-ev", 100);
    const { historyWorkRuns: _omitted, ...noRuns } = compacted;
    const cacheNoRuns = new HistoryWindowCache();

    cache.putAnchor("main", "t-ev", compacted, 100);
    cacheNoRuns.putAnchor("main", "t-ev", noRuns, 100);
    assert.equal(cache.estimatedBytes() - cacheNoRuns.estimatedBytes(), WORK_RUN_OVERHEAD_BYTES);

    // Late event touching an interior ordinal re-compacts instead of leaking body items into the cached window.
    cache.applyEvent(itemEvent(11, makeToolItem("t-ev", 50, 1)));
    const afterEvent = cache.findCovering("main", "t-ev", 100);
    assert.ok(afterEvent);
    assert.equal(afterEvent.items.size, 2);
    assert.equal(afterEvent.historyWorkRuns?.length, 1);

    // Rollback inside the run drops both the invalidated anchor and its HistoryWorkRun.
    cache.applyEvent(rollbackEvent(12, "t-ev", 60));
    assert.equal(cache.findCovering("main", "t-ev", 100), null);
    assert.equal(cache.anchorCount, 0);
  });

  test("trimForPressure drops HistoryWorkRun metadata when slicing removes one endpoint", () => {
    const cache = new HistoryWindowCache();
    const turn1 = makeTurn("t-press", 1);
    const items: Item[] = [];
    const turns: Turn[] = [turn1];
    for (let o = 1; o <= 60; o++) {
      items.push(makeToolItem("t-press", o, 1));
    }
    for (let o = 61; o <= 100; o++) {
      turns.push(makeTurn("t-press", o));
      items.push(makeItem("t-press", o, "m".repeat(500)));
    }
    const compacted = compactHistoryWork(
      fromHistory({
        sequence: 10,
        threadId: "t-press",
        turns,
        items,
        requests: [],
        hasMore: false,
        hasNewer: false,
      }),
    );
    assert.equal(compacted.historyWorkRuns?.length, 1);

    // Park near ordinal 80 (normal allows 60 entries so both 1 & 60 survive initially).
    cache.putAnchor("main", "t-press", compacted, 80, "normal");
    const before = cache.findCovering("main", "t-press", 80);
    assert.ok(before);
    assert.equal(before.historyWorkRuns?.length, 1);

    // Critical pressure shrinks to <= 20 entries around 80, dropping endpoints 1 and 60 and removing the run.
    cache.trimForPressure("critical");
    const after = cache.findCovering("main", "t-press", 80);
    assert.ok(after);
    assert.ok(after.items.size <= 20);
    assert.equal(after.historyWorkRuns, undefined);
  });
});
