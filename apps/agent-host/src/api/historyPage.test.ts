import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, RuntimeRequestRecord, Turn } from "@suco/protocol";
import { fitHistoryPageToBudget, HISTORY_PAGE_BYTES, type HistoryPagePayload } from "./historyPage.ts";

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
  });
});
