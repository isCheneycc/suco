import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, OrchestrationEvent, RuntimeRequestRecord, ThreadHistory, Turn } from "@suco/protocol";
import { ProtectedLruOrder } from "./boundedCache.ts";
import {
  applyConversationEvent,
  fromHistory,
  prependHistoryWithBufferedEvents,
  type ConversationState,
} from "./conversation.ts";
import {
  estimateConversationBytes,
  pruneConversationsWithBudget,
  trimConversationToTail,
  type ConversationProtectionTier,
} from "./conversationBudget.ts";
import { historyIsDeep } from "./historyPaging.ts";

function makeDeepZeros(count: number, nesting: number): unknown {
  let node: unknown = Array.from({ length: count }, () => 0);
  for (let d = 0; d < nesting; d++) node = [node];
  return node;
}

function makeSingleItemState(item: Item): ConversationState {
  return {
    threadId: "t-1",
    sequence: 10,
    turns: new Map([["t-1-turn-1", makeTurn("t-1-turn-1", 1)]]),
    items: new Map([[item.id, item]]),
    requests: new Map(),
    hasMore: false,
    oldestOrdinal: 1,
  };
}

function makeTurn(id: string, ordinal: number, status: Turn["status"] = "completed"): Turn {
  return {
    id,
    threadId: "t-1",
    ordinal,
    status,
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

function makeItem(threadId: string, turnId: string, ordinal: number, text: string): Item {
  return {
    id: `${threadId}-i-${ordinal}`,
    threadId,
    turnId,
    ordinal,
    kind: "assistant_message",
    text,
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
  };
}

function makePendingRequest(threadId: string, turnId: string | null, ordinal: number): RuntimeRequestRecord {
  return {
    id: `${threadId}-r-${ordinal}`,
    threadId,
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

function makeConversation(
  threadId: string,
  count: number,
  textLen: number,
  options: { runningTurnIndex?: number; pendingReqOrdinal?: number; hasMore?: boolean } = {},
): ConversationState {
  const turns = new Map<string, Turn>();
  const items = new Map<string, Item>();
  const requests = new Map<string, RuntimeRequestRecord>();
  for (let i = 1; i <= count; i++) {
    const turnId = `${threadId}-turn-${i}`;
    const status = options.runningTurnIndex === i ? "running" : "completed";
    turns.set(turnId, makeTurn(turnId, i, status));
    const item = makeItem(threadId, turnId, i, "a".repeat(textLen));
    items.set(item.id, item);
  }
  if (options.pendingReqOrdinal !== undefined) {
    const req = makePendingRequest(threadId, null, options.pendingReqOrdinal);
    requests.set(req.id, req);
  }
  return {
    threadId,
    sequence: 100,
    turns,
    items,
    requests,
    hasMore: options.hasMore ?? false,
    oldestOrdinal: count > 0 ? 1 : null,
  };
}

describe("trimConversationToTail", () => {
  test("trims older entries into a contiguous suffix, drops unreferenced turns, and marks hasMore=true", () => {
    const state = makeConversation("t-1", 10, 500);
    const trimmed = trimConversationToTail(state, { maxEntries: 3, maxBytes: 100_000 });
    assert.notEqual(trimmed, state);
    assert.equal(trimmed.hasMore, true);
    assert.equal(trimmed.oldestOrdinal, 8);
    assert.deepEqual(
      [...trimmed.items.values()].map((i) => i.ordinal).toSorted((a, b) => a - b),
      [8, 9, 10],
    );
    assert.deepEqual(
      [...trimmed.turns.values()].map((t) => t.ordinal).toSorted((a, b) => a - b),
      [8, 9, 10],
    );
  });

  test("returns the exact same reference when already within limits", () => {
    const state = makeConversation("t-1", 3, 200);
    const trimmed = trimConversationToTail(state, { maxEntries: 10, maxBytes: 100_000 });
    assert.equal(trimmed, state);
  });

  test("never drops running turns or pending requests and preserves contiguity above them", () => {
    // Turn 4 is running; even with maxEntries=2, suffix must include ordinal 4..10 without holes.
    const state = makeConversation("t-1", 10, 500, { runningTurnIndex: 4 });
    const trimmed = trimConversationToTail(state, { maxEntries: 2, maxBytes: 2_000 });
    assert.equal(trimmed.hasMore, true);
    assert.equal(trimmed.oldestOrdinal, 4);
    assert.deepEqual(
      [...trimmed.items.values()].map((i) => i.ordinal).toSorted((a, b) => a - b),
      [4, 5, 6, 7, 8, 9, 10],
    );
  });

  test("respects explicit minOrdinal floor (post-find baseline trim) without dropping newer messages", () => {
    const state = makeConversation("t-1", 12, 200);
    const trimmed = trimConversationToTail(state, { minOrdinal: 9 });
    assert.equal(trimmed.hasMore, true);
    assert.equal(trimmed.oldestOrdinal, 9);
    assert.deepEqual(
      [...trimmed.items.values()].map((i) => i.ordinal).toSorted((a, b) => a - b),
      [9, 10, 11, 12],
    );
  });
});

describe("pruneConversationsWithBudget", () => {
  type Load = { status: "ready"; state: ConversationState; olderError: unknown | null };

  test("evicts cold conversations first, then trims background and hot, and never touches active", () => {
    const order = new ProtectedLruOrder();
    const cold1 = makeConversation("cold-1", 4, 2_000); // ~17 KB
    const bg1 = makeConversation("bg-1", 8, 2_000); // ~33 KB
    const hot1 = makeConversation("hot-1", 8, 2_000); // ~33 KB
    const active1 = makeConversation("active-1", 8, 2_000); // ~33 KB

    const map = new Map<string, Load>([
      ["cold-1", { status: "ready", state: cold1, olderError: null }],
      ["bg-1", { status: "ready", state: bg1, olderError: null }],
      ["hot-1", { status: "ready", state: hot1, olderError: null }],
      ["active-1", { status: "ready", state: active1, olderError: null }],
    ]);
    for (const id of map.keys()) order.touch(id);

    const tiers: Record<string, ConversationProtectionTier> = {
      "cold-1": "cold",
      "bg-1": "background",
      "hot-1": "hot",
      "active-1": "active",
    };

    // Total ~116 KB; set budget to 60 KB so cold-1 is evicted and bg-1 + hot-1 are trimmed, while active-1 is untouched.
    const result = pruneConversationsWithBudget(map, order, {
      classify: (id) => tiers[id]!,
      replaceState: (load, nextState) => ({ ...load, state: nextState, olderError: null }),
      maxUnprotected: 12,
      maxTotalBytes: 60_000,
      tailMaxEntries: 2,
      tailMaxBytes: 12_000,
    });

    assert.deepEqual(result.evicted, ["cold-1"]);
    assert.deepEqual(result.trimmed, ["bg-1", "hot-1"]);
    assert.equal(result.next.has("cold-1"), false);
    assert.equal(result.next.get("bg-1")!.state.items.size, 2);
    assert.equal(result.next.get("hot-1")!.state.items.size, 2);
    assert.equal(result.next.get("active-1")!.state, active1);
    assert.ok(estimateConversationBytes(result.next.get("bg-1")!.state) < estimateConversationBytes(bg1));
  });

  test("returns the exact same Map when within both count and byte budgets", () => {
    const order = new ProtectedLruOrder();
    const c1 = makeConversation("c-1", 2, 100);
    const map = new Map<string, Load>([["c-1", { status: "ready", state: c1, olderError: null }]]);
    order.touch("c-1");

    const result = pruneConversationsWithBudget(map, order, {
      classify: () => "cold",
      replaceState: (load, nextState) => ({ ...load, state: nextState }),
      maxUnprotected: 12,
      maxTotalBytes: 1_000_000,
    });

    assert.equal(result.next, map);
    assert.deepEqual(result.evicted, []);
    assert.deepEqual(result.trimmed, []);
  });
});

describe("M1 & S2 regression coverage", () => {
  test("M1: late out-of-window item.recorded does not break contiguous suffix or pull oldestOrdinal backward on trim", () => {
    const initialPage: ThreadHistory = {
      sequence: 50,
      threadId: "t-1",
      turns: Array.from({ length: 10 }, (_, i) => makeTurn(`turn-${102 + i}`, 102 + i)),
      items: Array.from({ length: 10 }, (_, i) => makeItem("t-1", `turn-${102 + i}`, 102 + i, "msg")),
      requests: [],
      hasMore: true,
    };
    let state = fromHistory(initialPage);
    assert.equal(state.oldestOrdinal, 102);

    // Late subagent tool updates arrive for unloaded earlier ordinals 10 and 20.
    const late10 = {
      sequence: 51,
      eventId: "e-51",
      occurredAt: 1,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeItem("t-1", "turn-10", 10, "late-10") },
    } as OrchestrationEvent;
    const late20 = {
      sequence: 52,
      eventId: "e-52",
      occurredAt: 2,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeItem("t-1", "turn-20", 20, "late-20") },
    } as OrchestrationEvent;

    state = applyConversationEvent(state, late10);
    state = applyConversationEvent(state, late20);
    assert.equal(state.sequence, 52);
    assert.equal(state.items.has("t-1-i-10"), false);
    assert.equal(state.items.has("t-1-i-20"), false);
    assert.equal(state.oldestOrdinal, 102);

    // Trimming only ever moves oldestOrdinal forward, never skipping unloaded ordinals 21..101.
    const trimmed = trimConversationToTail(state, { maxEntries: 4, maxBytes: 100_000 });
    assert.equal(trimmed.oldestOrdinal, 108);
    assert.equal(trimmed.hasMore, true);
  });

  test("M1: buffered events during in-flight loadOlder update newly prepended items while ignoring still-unloaded ones", () => {
    const initialPage: ThreadHistory = {
      sequence: 50,
      threadId: "t-1",
      turns: [makeTurn("turn-102", 102), makeTurn("turn-103", 103)],
      items: [makeItem("t-1", "turn-102", 102, "v1"), makeItem("t-1", "turn-103", 103, "v1")],
      requests: [],
      hasMore: true,
    };
    let state = fromHistory(initialPage);

    // While loadOlder(beforeOrdinal: 102) is in flight (DB read at seq 54), events 55 (ordinal 80) and 56 (ordinal 10) arrive.
    const ev80 = {
      sequence: 55,
      eventId: "e-55",
      occurredAt: 55,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeItem("t-1", "turn-80", 80, "updated-at-seq-55") },
    } as OrchestrationEvent;
    const ev10 = {
      sequence: 56,
      eventId: "e-56",
      occurredAt: 56,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeItem("t-1", "turn-10", 10, "still-unloaded-at-seq-56") },
    } as OrchestrationEvent;

    // Live apply skips both (outside [102..103]), advancing sequence to 56.
    state = applyConversationEvent(state, ev80);
    state = applyConversationEvent(state, ev10);
    assert.equal(state.sequence, 56);
    assert.equal(state.items.has("t-1-i-80"), false);

    // Now the older page [50..101] captured at sequence 54 arrives with stale ordinal 80.
    const olderPage: ThreadHistory = {
      sequence: 54,
      threadId: "t-1",
      turns: [makeTurn("turn-50", 50), makeTurn("turn-80", 80)],
      items: [makeItem("t-1", "turn-50", 50, "old-50"), makeItem("t-1", "turn-80", 80, "stale-at-seq-54")],
      requests: [],
      hasMore: true,
    };

    const merged = prependHistoryWithBufferedEvents(state, olderPage, [ev80, ev10]);
    assert.equal(merged.oldestOrdinal, 50);
    assert.equal(merged.sequence, 56);
    // Ordinal 80 received the newer seq-55 payload, while ordinal 10 remains outside [50..103].
    const item80 = merged.items.get("t-1-i-80");
    assert.equal(item80?.kind === "assistant_message" ? item80.text : null, "updated-at-seq-55");
    assert.equal(merged.items.has("t-1-i-10"), false);

    // Trimming afterwards stays monotonic >= 50.
    const retrimmed = trimConversationToTail(merged, { maxEntries: 2, maxBytes: 100_000 });
    assert.equal(retrimmed.oldestOrdinal, 102);
  });

  test("S2: trimConversationToTail counts Turn checklist/error bytes against maxBytes", () => {
    const turns = new Map<string, Turn>();
    const items = new Map<string, Item>();
    const heavySteps = Array.from({ length: 40 }, (_, s) => ({
      title: `step-${s}-` + "x".repeat(400),
      status: "completed" as const,
    }));
    for (let i = 1; i <= 40; i++) {
      const turnId = `heavy-turn-${i}`;
      turns.set(turnId, {
        ...makeTurn(turnId, i, "completed"),
        checklist: { steps: heavySteps, explanation: "e".repeat(500), updatedAt: i * 1000 },
      });
      // Short item text, but each Turn carries ~34 KB of checklist data (~1.4 MB total).
      const item = makeItem("t-1", turnId, i, "ok");
      items.set(item.id, item);
    }
    const state: ConversationState = {
      threadId: "t-1",
      sequence: 100,
      turns,
      items,
      requests: new Map(),
      hasMore: false,
      oldestOrdinal: 1,
    };
    assert.ok(estimateConversationBytes(state) > 1_000_000);

    const trimmed = trimConversationToTail(state, { maxEntries: 100, maxBytes: 200_000 });
    assert.notEqual(trimmed, state);
    assert.ok(trimmed.turns.size < 40);
    assert.ok(estimateConversationBytes(trimmed) <= 200_000);
  });

  test("M13: estimateConversationBytes accounts for structured assistant_message.blocks payloads", () => {
    const baseState = makeConversation("t-1", 2, 100);
    const baseBytes = estimateConversationBytes(baseState);

    const heavyPayload = {
      rows: Array.from({ length: 100 }, (_, i) => ({ name: `item-${i}`, value: "v".repeat(80) })),
    };
    const itemWithBlocks: Item = {
      id: "t-1-i-2",
      threadId: "t-1",
      turnId: "t-1-turn-2",
      ordinal: 2,
      kind: "assistant_message",
      text: "a".repeat(100),
      blocks: [
        {
          type: "suco.ui",
          version: 1,
          payload: heavyPayload,
          fallbackText: "Summary fallback ".repeat(20),
        },
      ],
      createdAt: 2000,
      updatedAt: 2000,
    };
    const nextItems = new Map(baseState.items);
    nextItems.set(itemWithBlocks.id, itemWithBlocks);
    const withBlocksState: ConversationState = { ...baseState, items: nextItems };
    const withBlocksBytes = estimateConversationBytes(withBlocksState);

    assert.ok(
      withBlocksBytes - baseBytes > 16_000,
      `expected structured blocks bytes delta > 16 KB, got ${withBlocksBytes - baseBytes}`,
    );
  });

  test("R2-M4: unknownPayloadBytes accounts for deep structured block payloads up to protocol depth 32", () => {
    // Wrap an 8,000-element zero array inside 15 nested arrays (depth 16 > old depth-5 cutoff) across 8 blocks
    // (64,000 zero numbers total -> ~512 KiB of numeric payload, NOT truncated to ~2.7 KiB).
    const baseState = makeConversation("t-1", 1, 10);
    const baseBytes = estimateConversationBytes(baseState);
    const deepItem: Item = {
      id: "t-1-i-1",
      threadId: "t-1",
      turnId: "t-1-turn-1",
      ordinal: 1,
      kind: "assistant_message",
      text: "a".repeat(10),
      blocks: Array.from({ length: 8 }, (_, idx) => ({
        type: "vendor.matrix",
        version: 1,
        payload: makeDeepZeros(8_000, 15),
        fallbackText: `Matrix ${idx}`,
      })),
      createdAt: 1000,
      updatedAt: 1000,
    };
    const nextItems = new Map(baseState.items);
    nextItems.set(deepItem.id, deepItem);
    const delta = estimateConversationBytes({ ...baseState, items: nextItems }) - baseBytes;
    assert.ok(delta > 500_000, `expected deep 8-block zero payload > 500 KiB, got ${delta}`);
  });

  test("estimateConversationBytes penalizes deeply nested unknown structured block payloads (>32 levels)", () => {
    let nestedUnknown: unknown = { leaf: "deep" };
    for (let d = 0; d < 40; d++) nestedUnknown = { next: nestedUnknown };
    const baseItem = makeItem("t-1", "t-1-turn-1", 1, "Summary");
    const baseBytes = estimateConversationBytes(makeSingleItemState(baseItem));
    const deepBlockBytes = estimateConversationBytes(
      makeSingleItemState({
        ...(baseItem as Extract<Item, { kind: "assistant_message" }>),
        blocks: [{ type: "future.block", version: 1, payload: nestedUnknown, fallbackText: "Deep" }],
      }),
    );
    assert.ok(
      deepBlockBytes - baseBytes > 2_500,
      `expected truncated unknown payload penalty, got ${deepBlockBytes - baseBytes}`,
    );
  });

  test("estimateConversationBytes accounts for transient assistant_message.openUiSearch entries", () => {
    const baseItem = makeItem("t-1", "t-1-turn-1", 1, '```openui\nroot = Title("Hi")\n```');
    const baseBytes = estimateConversationBytes(makeSingleItemState(baseItem));
    const entry = { index: 0, rawHash: "f:10:abcdef0123456789", text: "排班详情".repeat(500) };
    const withOpenUiSearchBytes = estimateConversationBytes(
      makeSingleItemState({
        ...(baseItem as Extract<Item, { kind: "assistant_message" }>),
        openUiSearch: [entry],
      }),
    );
    assert.equal(withOpenUiSearchBytes - baseBytes, 64 + entry.rawHash.length * 2 + entry.text.length * 2);
  });

  test("estimateConversationBytes accounts for failedAssets on user and assistant messages", () => {
    const failed = [{ target: "suco://ref/123-4", reason: "outside_scope" as const }];
    const expectedDelta = 48 + failed[0]!.target.length * 2 + failed[0]!.reason.length * 2;

    const assistantBase = makeItem("t-1", "t-1-turn-1", 1, "reply");
    const assistantDelta =
      estimateConversationBytes(
        makeSingleItemState({
          ...(assistantBase as Extract<Item, { kind: "assistant_message" }>),
          failedAssets: failed,
        }),
      ) - estimateConversationBytes(makeSingleItemState(assistantBase));
    assert.equal(assistantDelta, expectedDelta);

    const userBase: Extract<Item, { kind: "user_message" }> = {
      id: "t-1-u-1",
      threadId: "t-1",
      turnId: "t-1-turn-1",
      ordinal: 1,
      kind: "user_message",
      text: "hello",
      resources: [],
      origin: "user",
      taskId: null,
      references: [],
      createdAt: 1000,
      updatedAt: 1000,
    };
    const userDelta =
      estimateConversationBytes(makeSingleItemState({ ...userBase, failedAssets: failed })) -
      estimateConversationBytes(makeSingleItemState(userBase));
    assert.equal(userDelta, expectedDelta);
  });
});

test("tail trim respects minOrdinal floor and historyIsDeep detects deep conversations", () => {
  const state = makeConversation("history", 1600, 10);
  const tailLimits = { maxEntries: 200, maxBytes: 2 * 1024 * 1024 };
  assert.ok(historyIsDeep(state));
  const next = trimConversationToTail(state, { ...tailLimits, minOrdinal: 1300 });
  assert.equal(next.oldestOrdinal, 1300);
  assert.equal(next.items.size, 301);
  assert.ok(!historyIsDeep(next));
  assert.equal(trimConversationToTail(state, tailLimits).items.size, 200);
  assert.ok(historyIsDeep(makeConversation("big", 10, 1024 * 1024)));
});

describe("long running turn capping and proactive background tail limits", () => {
  test("allowTrimRunningTurn trims persisted items of a long running turn while keeping pending requests and running Turn metadata", () => {
    const runningTurn = makeTurn("long-run", 1, "running");
    const items = new Map<string, Item>();
    for (let i = 1; i <= 50; i++) {
      const it = makeItem("t-1", "long-run", i, "x".repeat(500));
      items.set(it.id, it);
    }
    const pendingReq = makePendingRequest("t-1", "long-run", 42);
    const state: ConversationState = {
      threadId: "t-1",
      sequence: 100,
      turns: new Map([["long-run", runningTurn]]),
      items,
      requests: new Map([[pendingReq.id, pendingReq]]),
      hasMore: false,
      oldestOrdinal: 1,
    };

    // With allowTrimRunningTurn, trims older persisted items while preserving pendingReq at 42 and running Turn metadata.
    const trimmed = trimConversationToTail(state, {
      maxEntries: 5,
      maxBytes: 100_000,
      allowTrimRunningTurn: true,
    });
    assert.equal(trimmed.hasMore, true);
    assert.equal(trimmed.oldestOrdinal, 42);
    assert.equal(trimmed.requests.has(pendingReq.id), true);
    assert.equal(trimmed.turns.get("long-run"), runningTurn);
    assert.equal(trimmed.items.size, 9); // ordinals 42..50 contiguous

    // Without any pending request, trims all the way down to maxEntries while still preserving running Turn metadata.
    const noPending: ConversationState = { ...state, requests: new Map() };
    const trimmedNoPending = trimConversationToTail(noPending, {
      maxEntries: 5,
      maxBytes: 100_000,
      allowTrimRunningTurn: true,
    });
    assert.equal(trimmedNoPending.hasMore, true);
    assert.equal(trimmedNoPending.oldestOrdinal, 46);
    assert.equal(trimmedNoPending.items.size, 5);
    assert.equal(trimmedNoPending.turns.get("long-run"), runningTurn);
  });

  test("pruneConversationsWithBudget proactively caps oversized background turns while sparing hot slots under global budget, then falls back in cold -> background -> hot order and evicts demoted cold entries", () => {
    const order = new ProtectedLruOrder();
    const runningTurn = makeTurn("bg-run", 1, "running");
    const items = new Map<string, Item>();
    for (let i = 1; i <= 30; i++) {
      const it = makeItem("bg-1", "bg-run", i, "x".repeat(200));
      items.set(it.id, it);
    }
    const bgState: ConversationState = {
      threadId: "bg-1",
      sequence: 50,
      turns: new Map([["bg-run", runningTurn]]),
      items,
      requests: new Map(),
      hasMore: false,
      oldestOrdinal: 1,
    };
    const hotState = makeConversation("hot-1", 30, 200);
    const activeState = makeConversation("active-1", 30, 200);
    type Load = { status: "ready"; state: ConversationState; olderError: unknown | null };
    const map = new Map<string, Load>([
      ["bg-1", { status: "ready", state: bgState, olderError: null }],
      ["hot-1", { status: "ready", state: hotState, olderError: null }],
      ["active-1", { status: "ready", state: activeState, olderError: null }],
    ]);
    order.touch("bg-1");
    order.touch("hot-1");
    order.touch("active-1");

    const tiers: Record<string, ConversationProtectionTier> = {
      "bg-1": "background",
      "hot-1": "hot",
      "active-1": "active",
    };

    // Below global budget: Step 1.5 proactively caps `background` only; `hot` and `active` stay untouched.
    const underGlobal = pruneConversationsWithBudget(map, order, {
      classify: (id) => tiers[id]!,
      replaceState: (load, nextState) => ({ ...load, state: nextState }),
      maxUnprotected: 12,
      maxTotalBytes: 32 * 1024 * 1024,
      tailMaxEntries: 10,
      tailMaxBytes: 100_000,
      allowTrimRunningTurn: true,
      perEntryTailTriggerEntries: 20,
      perEntryTailTriggerBytes: 500_000,
    });

    assert.deepEqual(underGlobal.trimmed, ["bg-1"]);
    assert.equal(underGlobal.next.get("bg-1")!.state.items.size, 10);
    assert.equal(underGlobal.next.get("bg-1")!.state.turns.get("bg-run"), runningTurn);
    assert.equal(underGlobal.next.get("hot-1")!.state, hotState);
    assert.equal(underGlobal.next.get("active-1")!.state, activeState);

    // Above global budget: Step 3 trims `hot` as fallback when total bytes exceed `maxTotalBytes`.
    const hotFallback = pruneConversationsWithBudget(underGlobal.next, order, {
      classify: (id) => tiers[id]!,
      replaceState: (load, nextState) => ({ ...load, state: nextState }),
      maxUnprotected: 12,
      maxTotalBytes:
        estimateConversationBytes(activeState) +
        estimateConversationBytes(underGlobal.next.get("bg-1")!.state) +
        12_000,
      tailMaxEntries: 5,
      tailMaxBytes: 10_000,
      allowTrimRunningTurn: true,
      perEntryTailTriggerEntries: 20,
      perEntryTailTriggerBytes: 500_000,
    });

    assert.deepEqual(hotFallback.evicted, []);
    assert.ok(hotFallback.trimmed.includes("hot-1"));
    assert.equal(hotFallback.next.get("hot-1")!.state.items.size, 5);
    assert.equal(hotFallback.next.get("active-1")!.state, activeState);

    // Once unmounted from the warm slot pool and demoted to `cold`, normal eviction reclaims it.
    tiers["hot-1"] = "cold";
    const demoted = pruneConversationsWithBudget(hotFallback.next, order, {
      classify: (id) => tiers[id]!,
      replaceState: (load, nextState) => ({ ...load, state: nextState }),
      maxUnprotected: 0,
      maxTotalBytes: 32 * 1024 * 1024,
    });

    assert.deepEqual(demoted.evicted, ["hot-1"]);
    assert.equal(demoted.next.has("hot-1"), false);
  });
});
