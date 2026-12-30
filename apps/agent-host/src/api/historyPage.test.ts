import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_FRAME_BYTES, type Item, type RuntimeRequestRecord, type Turn } from "@suco/protocol";
import {
  fitHistoryPageToBudget,
  HISTORY_PAGE_BYTES,
  HISTORY_PAGE_MAX_FRAME_BYTES,
  type HistoryPagePayload,
} from "./historyPage.ts";

function makeTurn(id: string, ordinal: number): Turn {
  return {
    id,
    threadId: "t-1",
    ordinal,
    status: "completed",
    requestedBy: "user",
    model: { provider: "codex", model: "gpt-6.3-astra", effort: null, speed: null, ultracode: false },
    appliedEffort: null,
    freshContext: false,
    taskId: null,
    generation: null,
    workspaceId: "ws-1",
    workspaceVersion: 1,
    nativeTurnId: null,
    createdAt: ordinal * 1000,
    startedAt: ordinal * 1000,
    completedAt: ordinal * 1000 + 500,
    error: null,
    usage: null,
    handoff: null,
    interruptRequestedAt: null,
    undoneAt: null,
    guest: null,
    checklist: null,
  };
}

function makeItem(id: string, turnId: string, ordinal: number, text: string): Item {
  return {
    id,
    threadId: "t-1",
    turnId,
    ordinal,
    kind: "assistant_message",
    text,
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
  };
}

function makeRequest(id: string, turnId: string | null, ordinal: number): RuntimeRequestRecord {
  return {
    id,
    threadId: "t-1",
    turnId,
    ordinal,
    runtimeInstanceId: null,
    pendingVersion: 1,
    status: "pending",
    request: {
      kind: "plan_approval",
      plan: "step 1",
    },
    answer: null,
    deliveryStatus: null,
    createdAt: ordinal * 1000,
    closedAt: null,
  };
}

describe("fitHistoryPageToBudget", () => {
  test("defaults soft page budget to 1 MiB", () => {
    assert.equal(HISTORY_PAGE_BYTES, 1024 * 1024);
  });

  test("returns the full page untouched when within budget", () => {
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [makeTurn("turn-1", 1), makeTurn("turn-2", 2)],
      items: [makeItem("i-1", "turn-1", 1, "hello"), makeItem("i-2", "turn-2", 2, "world")],
      requests: [makeRequest("r-1", "turn-2", 3)],
      hasMore: false,
    };
    const fitted = fitHistoryPageToBudget(page, 64 * 1024);
    assert.equal(fitted.hasMore, false);
    assert.deepEqual(
      fitted.items.map((i) => i.id),
      ["i-1", "i-2"],
    );
    assert.deepEqual(
      fitted.requests.map((r) => r.id),
      ["r-1"],
    );
    assert.deepEqual(
      fitted.turns.map((t) => t.id),
      ["turn-1", "turn-2"],
    );
  });

  test("slices newest entries within budget, drops unreferenced older turns, and sets hasMore=true", () => {
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [makeTurn("turn-1", 1), makeTurn("turn-2", 2), makeTurn("turn-3", 3)],
      items: [
        makeItem("i-1", "turn-1", 1, "a".repeat(3000)),
        makeItem("i-2", "turn-2", 2, "b".repeat(3000)),
        makeItem("i-3", "turn-3", 3, "c".repeat(3000)),
      ],
      requests: [],
      hasMore: false,
    };
    // Budget comfortably holds 2 items + 2 turns (~7 KB) but not 3 items (~10 KB).
    const maxBytes = 8200;
    const fitted = fitHistoryPageToBudget(page, maxBytes);
    assert.equal(fitted.hasMore, true);
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= maxBytes);
    assert.deepEqual(
      fitted.items.map((i) => i.id),
      ["i-2", "i-3"],
    );
    assert.deepEqual(
      fitted.turns.map((t) => t.id),
      ["turn-2", "turn-3"],
    );
  });

  test("always keeps at least one oversized entry so backward pagination never deadlocks", () => {
    const huge = "x".repeat(20_000);
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [makeTurn("turn-1", 1), makeTurn("turn-2", 2)],
      items: [makeItem("i-1", "turn-1", 1, "small"), makeItem("i-2", "turn-2", 2, huge)],
      requests: [],
      hasMore: false,
    };
    const fitted = fitHistoryPageToBudget(page, 4096);
    assert.equal(fitted.hasMore, true);
    assert.deepEqual(
      fitted.items.map((i) => i.id),
      ["i-2"],
    );
    assert.deepEqual(
      fitted.turns.map((t) => t.id),
      ["turn-2"],
    );
  });

  test("handles empty history pages cleanly", () => {
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [],
      items: [],
      requests: [],
      hasMore: false,
    };
    const fitted = fitHistoryPageToBudget(page, 1024);
    assert.equal(fitted, page);
    assert.equal(Object.hasOwn(fitted, "hasNewer"), false);

    const emptyAfter = fitHistoryPageToBudget(page, 1024, { mode: "after" });
    assert.equal(emptyAfter.hasNewer, false);
    const emptyAround = fitHistoryPageToBudget(page, 1024, { mode: "around", aroundOrdinal: 5 });
    assert.equal(emptyAround.hasNewer, false);
  });

  test("before mode preserves legacy shape without adding hasNewer", () => {
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [makeTurn("turn-1", 1), makeTurn("turn-2", 2)],
      items: [makeItem("i-1", "turn-1", 1, "a".repeat(3000)), makeItem("i-2", "turn-2", 2, "b".repeat(3000))],
      requests: [],
      hasMore: false,
    };
    const fitted = fitHistoryPageToBudget(page, 4500, { mode: "before" });
    assert.equal(fitted.hasMore, true);
    assert.equal(Object.hasOwn(fitted, "hasNewer"), false);
    assert.deepEqual(
      fitted.items.map((i) => i.id),
      ["i-2"],
    );
  });

  test("after mode keeps entries from the near-cursor (oldest) end forwards, updates hasNewer, and preserves hasMore", () => {
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [makeTurn("turn-1", 1), makeTurn("turn-2", 2), makeTurn("turn-3", 3)],
      items: [
        makeItem("i-1", "turn-1", 10, "a".repeat(3000)),
        makeItem("i-2", "turn-2", 11, "b".repeat(3000)),
        makeItem("i-3", "turn-3", 12, "c".repeat(3000)),
      ],
      requests: [],
      hasMore: true,
      hasNewer: false,
    };
    const maxBytes = 8200;
    const fitted = fitHistoryPageToBudget(page, maxBytes, { mode: "after" });
    assert.equal(fitted.hasMore, true);
    assert.equal(fitted.hasNewer, true);
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= maxBytes);
    assert.deepEqual(
      fitted.items.map((i) => i.id),
      ["i-1", "i-2"],
    );
    assert.deepEqual(
      fitted.turns.map((t) => t.id),
      ["turn-1", "turn-2"],
    );
  });

  test("after mode keeps at least one oversized near-cursor entry so forward pagination never deadlocks", () => {
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [makeTurn("turn-1", 1), makeTurn("turn-2", 2)],
      items: [makeItem("i-1", "turn-1", 10, "x".repeat(20_000)), makeItem("i-2", "turn-2", 11, "small")],
      requests: [],
      hasMore: true,
      hasNewer: false,
    };
    const fitted = fitHistoryPageToBudget(page, 4096, { mode: "after" });
    assert.equal(fitted.hasMore, true);
    assert.equal(fitted.hasNewer, true);
    assert.deepEqual(
      fitted.items.map((i) => i.id),
      ["i-1"],
    );
    assert.deepEqual(
      fitted.turns.map((t) => t.id),
      ["turn-1"],
    );
  });

  test("around mode preserves the anchor, expands contiguously on both sides, and updates both flags", () => {
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [1, 2, 3, 4, 5].map((n) => makeTurn(`turn-${n}`, n)),
      items: [
        makeItem("i-1", "turn-1", 1, "a".repeat(2500)),
        makeItem("i-2", "turn-2", 2, "b".repeat(2500)),
        makeItem("i-3", "turn-3", 3, "c".repeat(2500)),
        makeItem("i-4", "turn-4", 4, "d".repeat(2500)),
        makeItem("i-5", "turn-5", 5, "e".repeat(2500)),
      ],
      requests: [],
      hasMore: false,
      hasNewer: false,
    };
    // Fits ~3 items + 3 turns (~9.5 KB), not all 5 (~15.5 KB).
    const maxBytes = 10_500;
    const fitted = fitHistoryPageToBudget(page, maxBytes, { mode: "around", aroundOrdinal: 3 });
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= maxBytes);
    assert.deepEqual(
      fitted.items.map((i) => i.ordinal),
      [2, 3, 4],
    );
    assert.deepEqual(
      fitted.turns.map((t) => t.id),
      ["turn-2", "turn-3", "turn-4"],
    );
    assert.equal(fitted.hasMore, true);
    assert.equal(fitted.hasNewer, true);
  });

  test("around mode stops on a blocked side without creating holes while filling the other side", () => {
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [1, 2, 3, 4, 5].map((n) => makeTurn(`turn-${n}`, n)),
      items: [
        makeItem("i-1", "turn-1", 1, "tiny"),
        makeItem("i-2", "turn-2", 2, "H".repeat(20_000)),
        makeItem("i-3", "turn-3", 3, "anchor"),
        makeItem("i-4", "turn-4", 4, "next-1"),
        makeItem("i-5", "turn-5", 5, "next-2"),
      ],
      requests: [],
      hasMore: false,
      hasNewer: false,
    };
    const fitted = fitHistoryPageToBudget(page, 6000, { mode: "around", aroundOrdinal: 3 });
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 6000);
    // Must not skip i-2 to include i-1; must include anchor i-3 and right neighbors i-4, i-5.
    assert.deepEqual(
      fitted.items.map((i) => i.ordinal),
      [3, 4, 5],
    );
    assert.equal(fitted.hasMore, true);
    assert.equal(fitted.hasNewer, false);
  });

  test("around mode keeps an oversized anchor alone and preserves requests sharing the ordinal space", () => {
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns: [makeTurn("turn-1", 1), makeTurn("turn-2", 2)],
      items: [makeItem("i-1", "turn-1", 1, "before"), makeItem("i-3", "turn-2", 3, "x".repeat(20_000))],
      requests: [makeRequest("r-2", null, 2), makeRequest("r-4", "turn-2", 4)],
      hasMore: false,
      hasNewer: false,
    };
    // Oversized anchor at ordinal 3 -> keeps only i-3, both flags become true.
    const oversizedAnchor = fitHistoryPageToBudget(page, 4096, { mode: "around", aroundOrdinal: 3 });
    assert.deepEqual(
      oversizedAnchor.items.map((i) => i.id),
      ["i-3"],
    );
    assert.deepEqual(oversizedAnchor.requests, []);
    assert.equal(oversizedAnchor.hasMore, true);
    assert.equal(oversizedAnchor.hasNewer, true);

    // Anchor at request ordinal 2 -> keeps i-1 and r-2, stops before oversized i-3.
    const requestAnchor = fitHistoryPageToBudget(page, 4096, { mode: "around", aroundOrdinal: 2 });
    assert.deepEqual(
      requestAnchor.items.map((i) => i.id),
      ["i-1"],
    );
    assert.deepEqual(
      requestAnchor.requests.map((r) => r.id),
      ["r-2"],
    );
    assert.equal(requestAnchor.hasMore, false);
    assert.equal(requestAnchor.hasNewer, true);
  });

  test("strictly caps multi-entry pages below the 8 MiB WebSocket frame limit even if caller passes a larger budget", () => {
    assert.ok(HISTORY_PAGE_MAX_FRAME_BYTES < MAX_FRAME_BYTES - 64 * 1024);
    const chunk = "m".repeat(1_500_000);
    const turns = [1, 2, 3, 4, 5, 6].map((n) => makeTurn(`turn-${n}`, n));
    const items = [1, 2, 3, 4, 5, 6].map((n) => makeItem(`i-${n}`, `turn-${n}`, n, chunk));
    const page: HistoryPagePayload = {
      threadId: "t-1",
      turns,
      items,
      requests: [],
      hasMore: false,
      hasNewer: false,
    };
    // Total raw payload is ~9 MiB (> 8 MiB). Even with maxBytes=12 MiB, output must stay <= HISTORY_PAGE_MAX_FRAME_BYTES.
    const fitted = fitHistoryPageToBudget(page, 12 * 1024 * 1024, { mode: "after" });
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= HISTORY_PAGE_MAX_FRAME_BYTES);
    assert.ok(fitted.items.length >= 1 && fitted.items.length < 6);
    assert.equal(fitted.items[0]!.ordinal, 1);
    assert.equal(fitted.hasNewer, true);
  });
});
