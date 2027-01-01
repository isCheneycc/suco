import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, OrchestrationEvent, Turn } from "@suco/protocol";
import { applyConversationEvent, fromHistory } from "./conversation.ts";
import { STALLED_HISTORY } from "./historyLoader.ts";
import { compactHistoryWork } from "./historyWorkRuns.ts";
import {
  createHistoryController,
  HISTORY_WINDOW_PAGE_SIZE,
  prependOlderPage,
  type ThreadHistoryPage,
  type ThreadHistoryQuery,
  type WindowReaderLoad,
} from "./historyWindow.ts";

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

function makeToolItem(threadId: string, ordinal: number, turnOrdinal = 1): Item {
  return {
    id: `${threadId}-cmd-${ordinal}`,
    threadId,
    turnId: `${threadId}-turn-${turnOrdinal}`,
    ordinal,
    kind: "tool_call",
    tool: { kind: "command", command: `echo ${ordinal}`, cwd: null },
    status: "completed",
    output: null,
    outputDeferred: true,
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
  };
}

function makePage(
  threadId: string,
  from: number,
  to: number,
  options: { sequence?: number; hasMore?: boolean; textLen?: number } = {},
): ThreadHistoryPage {
  const turns: Turn[] = [];
  const items: Item[] = [];
  for (let o = from; o <= to; o++) {
    turns.push(makeTurn(threadId, o));
    items.push(makeItem(threadId, o, options.textLen ? "x".repeat(options.textLen) : `msg-${o}`));
  }
  return {
    sequence: options.sequence ?? 10,
    threadId,
    turns,
    items,
    requests: [],
    hasMore: options.hasMore ?? from > 1,
  };
}

function makeToolRunPage(
  threadId: string,
  from: number,
  to: number,
  options: { sequence?: number; hasMore?: boolean } = {},
): ThreadHistoryPage {
  const items: Item[] = [];
  for (let o = from; o <= to; o++) items.push(makeToolItem(threadId, o, 1));
  return {
    sequence: options.sequence ?? 10,
    threadId,
    turns: [makeTurn(threadId, 1)],
    items,
    requests: [],
    hasMore: options.hasMore ?? from > 1,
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

class FakeForbiddenError extends Error {
  readonly code = "forbidden";
}

interface PendingQuery {
  readonly query: ThreadHistoryQuery;
  readonly resolve: (page: ThreadHistoryPage) => void;
  readonly reject: (error: unknown) => void;
}

function createHarness(initial: Record<string, WindowReaderLoad> = {}) {
  const loads = new Map<string, WindowReaderLoad>(Object.entries(initial));
  const queries: PendingQuery[] = [];
  const queryWaiters: Array<{ index: number; resolve: (q: PendingQuery) => void }> = [];
  const initialWaiters = new Map<string, Array<() => void>>();
  const initialWaitRegistered = new Map<string, Array<() => void>>();
  let setLoadCount = 0;

  const controller = createHistoryController({
    getLoad: (id) => loads.get(id),
    setLoad: (id, next) => {
      setLoadCount++;
      loads.set(id, next);
    },
    waitForInitialLoad: (id) =>
      new Promise<void>((resolve) => {
        const list = initialWaiters.get(id) ?? [];
        list.push(resolve);
        initialWaiters.set(id, list);
        const onReg = initialWaitRegistered.get(id);
        initialWaitRegistered.delete(id);
        if (onReg) for (const fn of onReg) fn();
      }),
    fetchHistory: (query) =>
      new Promise<ThreadHistoryPage>((resolve, reject) => {
        const index = queries.length;
        const entry: PendingQuery = { query, resolve, reject };
        queries.push(entry);
        for (let i = queryWaiters.length - 1; i >= 0; i--) {
          if (queryWaiters[i]!.index === index) {
            const waiter = queryWaiters.splice(i, 1)[0]!;
            waiter.resolve(entry);
          }
        }
      }),
    isForbiddenError: (err) => err instanceof FakeForbiddenError,
  });

  const waitForQuery = (index: number): Promise<PendingQuery> => {
    const existing = queries[index];
    if (existing) return Promise.resolve(existing);
    return new Promise<PendingQuery>((resolve) => {
      queryWaiters.push({ index, resolve });
    });
  };

  const waitForInitialWaiter = (id: string): Promise<void> => {
    if ((initialWaiters.get(id)?.length ?? 0) > 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const list = initialWaitRegistered.get(id) ?? [];
      list.push(resolve);
      initialWaitRegistered.set(id, list);
    });
  };

  const dispatchEvent = (event: OrchestrationEvent) => {
    controller.onEvent(event);
    if (event.type === "thread.deleted") {
      loads.delete(event.payload.threadId);
      return;
    }
    const id =
      event.type === "item.recorded"
        ? event.payload.item.threadId
        : event.type === "thread.rolledBack"
          ? event.payload.threadId
          : undefined;
    if (!id) return;
    const cur = loads.get(id);
    if (cur?.status !== "ready") return;
    const nextState = applyConversationEvent(cur.state, event);
    if (nextState !== cur.state) loads.set(id, { ...cur, state: nextState });
  };

  const settleInitial = (id: string, next: WindowReaderLoad) => {
    loads.set(id, next);
    const list = initialWaiters.get(id);
    initialWaiters.delete(id);
    if (list) for (const fn of list) fn();
  };

  return {
    controller,
    loads,
    queries,
    waitForQuery,
    waitForInitialWaiter,
    dispatchEvent,
    settleInitial,
    setLoadCount: () => setLoadCount,
  };
}

describe("unidirectional history core", () => {
  test("prependOlderPage replays buffered edits/rollbacks, rejects stalled cursors, and compacts long tool runs", () => {
    const tail = fromHistory(makePage("t1", 101, 150, { sequence: 20, hasMore: true }));
    const olderPage = makePage("t1", 51, 100, { sequence: 20, hasMore: true });
    const edit80 = itemEvent(21, makeItem("t1", 80, "updated-80"));
    const rollbackFrom140 = rollbackEvent(22, "t1", 140, 140);

    const merged = prependOlderPage(tail, olderPage, [edit80, rollbackFrom140], 101);
    assert.equal(merged.oldestOrdinal, 51);
    assert.equal(merged.hasMore, true);
    assert.equal((merged.items.get("t1-i-80") as Extract<Item, { kind: "assistant_message" }>).text, "updated-80");
    assert.equal(merged.items.has("t1-i-140"), false);
    assert.equal(merged.items.has("t1-i-139"), true);

    // Non-advancing cursor throws STALLED_HISTORY.
    assert.throws(
      () => prependOlderPage(tail, makePage("t1", 101, 110, { sequence: 25, hasMore: true }), [], 101),
      (err) => err === STALLED_HISTORY,
    );

    // Long settled tool run across page boundary compacts to its two real endpoints.
    const toolTail = compactHistoryWork(fromHistory(makeToolRunPage("t1", 51, 100, { sequence: 10, hasMore: true })));
    const toolOlder = makeToolRunPage("t1", 1, 50, { sequence: 10, hasMore: false });
    const compacted = prependOlderPage(toolTail, toolOlder, [], 51);
    assert.equal(compacted.items.size, 2);
    assert.equal(compacted.oldestOrdinal, 1);
    assert.equal(compacted.historyWorkRuns?.length, 1);
    assert.equal(compacted.historyWorkRuns?.[0]?.toolCount, 100);
  });

  test("loadOlder deduplicates concurrent calls, preserves state on error, and revokes on forbidden", async () => {
    const tail = fromHistory(makePage("t1", 101, 200, { sequence: 20, hasMore: true }));
    const h = createHarness({
      t1: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });

    const p1 = h.controller.loadOlder("t1");
    const p2 = h.controller.loadOlder("t1");
    assert.equal(h.queries.length, 1);
    assert.deepEqual(h.queries[0]!.query, { threadId: "t1", beforeOrdinal: 101, limit: HISTORY_WINDOW_PAGE_SIZE });

    const netErr = new Error("timeout");
    h.queries[0]!.reject(netErr);
    assert.deepEqual(await Promise.all([p1, p2]), ["failed", "failed"]);

    const afterErr = h.loads.get("t1");
    assert.equal(afterErr?.status, "ready");
    assert.equal(afterErr.loadingOlder, false);
    assert.equal(afterErr.olderError, netErr);
    assert.equal(afterErr.state.items.size, 100);

    // Auth revocation replaces ready state with forbidden failure.
    const p3 = h.controller.loadOlder("t1");
    const forbidden = new FakeForbiddenError("denied");
    h.queries[1]!.reject(forbidden);
    assert.equal(await p3, "failed");
    assert.deepEqual(h.loads.get("t1"), { status: "failed", error: forbidden, forbidden: true });
  });

  test("setHold defers loadOlder merge across multiple reader tokens, buffers live events, and commits synchronously when the last hold releases", async () => {
    const tail = fromHistory(makePage("t1", 101, 200, { sequence: 20, hasMore: true }));
    const h = createHarness({
      t1: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });

    const readerA = Symbol("readerA");
    const readerB = Symbol("readerB");
    h.controller.setHold("t1", readerA, true);
    h.controller.setHold("t1", readerB, true);

    const pending = h.controller.loadOlder("t1");
    const q0 = await h.waitForQuery(0);
    q0.resolve(makePage("t1", 1, 100, { sequence: 20, hasMore: false }));
    await Promise.resolve();

    // Still held: state untouched while loadingOlder stays true.
    const whileHeld = h.loads.get("t1");
    assert.equal(whileHeld?.status, "ready");
    assert.equal(whileHeld.state.oldestOrdinal, 101);
    assert.equal(whileHeld.loadingOlder, true);

    // Live edit to both loaded tail (150) and held older page (50) arrives during drag.
    h.dispatchEvent(itemEvent(21, makeItem("t1", 150, "edited-150")));
    h.dispatchEvent(itemEvent(22, makeItem("t1", 50, "edited-50")));

    // Releasing only readerA keeps the merge held because readerB is still active.
    h.controller.setHold("t1", readerA, false);
    assert.equal((h.loads.get("t1") as Extract<WindowReaderLoad, { status: "ready" }>).state.oldestOrdinal, 101);

    // Releasing the last active hold commits synchronously with both buffered edits applied.
    h.controller.setHold("t1", readerB, false);
    assert.equal(await pending, "loaded");

    const merged = h.loads.get("t1");
    assert.equal(merged?.status, "ready");
    assert.equal(merged.loadingOlder, false);
    assert.equal(merged.state.oldestOrdinal, 1);
    assert.equal(merged.state.hasMore, false);
    assert.equal(
      (merged.state.items.get("t1-i-150") as Extract<Item, { kind: "assistant_message" }>).text,
      "edited-150",
    );
    assert.equal((merged.state.items.get("t1-i-50") as Extract<Item, { kind: "assistant_message" }>).text, "edited-50");
  });

  test("setHold defers merge for in-flight loadUntilOrdinal, buffers live events, and commits once on release after cancellation", async () => {
    const tail = fromHistory(makePage("t1", 201, 300, { sequence: 20, hasMore: true }));
    const h = createHarness({
      t1: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });

    const holdToken = Symbol("thumbDrag");
    let cancelled = false;
    const jump = h.controller.loadUntilOrdinal("t1", 50, { isCancelled: () => cancelled });
    const q0 = await h.waitForQuery(0);
    assert.equal(q0.query.beforeOrdinal, 201);

    // User grabs the scrollbar thumb while loadUntilOrdinal's page fetch is in flight.
    h.controller.setHold("t1", holdToken, true);
    const writesBeforeResolve = h.setLoadCount();
    q0.resolve(makePage("t1", 101, 200, { sequence: 20, hasMore: true }));
    await Promise.resolve();

    // Merge is held; live edits to both the loaded tail and the held older page are buffered.
    const heldLoad = h.loads.get("t1");
    assert.equal(heldLoad?.status, "ready");
    assert.equal(heldLoad.state.oldestOrdinal, 201);
    assert.equal(heldLoad.loadingOlder, true);
    assert.equal(h.setLoadCount(), writesBeforeResolve);

    h.dispatchEvent(itemEvent(21, makeItem("t1", 250, "edited-250")));
    h.dispatchEvent(itemEvent(22, makeItem("t1", 150, "edited-150")));

    // Cancelling locate while thumb is still held does not commit early.
    cancelled = true;
    assert.equal((h.loads.get("t1") as Extract<WindowReaderLoad, { status: "ready" }>).state.oldestOrdinal, 201);

    // Releasing the hold commits the held page exactly once with buffered events and issues no next page.
    h.controller.setHold("t1", holdToken, false);
    assert.equal(await jump, "cancelled");
    assert.equal(h.queries.length, 1);
    assert.equal(h.setLoadCount(), writesBeforeResolve + 1);

    const merged = h.loads.get("t1");
    assert.equal(merged?.status, "ready");
    assert.equal(merged.loadingOlder, false);
    assert.equal(merged.state.oldestOrdinal, 101);
    assert.equal(
      (merged.state.items.get("t1-i-250") as Extract<Item, { kind: "assistant_message" }>).text,
      "edited-250",
    );
    assert.equal(
      (merged.state.items.get("t1-i-150") as Extract<Item, { kind: "assistant_message" }>).text,
      "edited-150",
    );
  });

  test("thread deletion and reset safely discard in-flight and held older pages without clearing active drag locks", async () => {
    const tail = fromHistory(makePage("t1", 101, 200, { sequence: 20, hasMore: true }));
    const h = createHarness({
      t1: { status: "ready", state: tail, loadingOlder: false, olderError: null },
    });

    const pDel = h.controller.loadOlder("t1");
    h.dispatchEvent(deleteEvent(21, "t1"));
    h.queries[0]!.resolve(makePage("t1", 1, 100, { sequence: 20, hasMore: false }));
    assert.equal(await pDel, "cancelled");
    assert.equal(h.loads.has("t1"), false);

    // Reset discards a held page cleanly while preserving a live reader's thread hold token.
    h.loads.set("t2", {
      status: "ready",
      state: fromHistory(makePage("t2", 101, 200, { sequence: 10, hasMore: true })),
      loadingOlder: false,
      olderError: null,
    });
    const holdToken = Symbol("drag");
    h.controller.setHold("t2", holdToken, true);
    const pReset = h.controller.loadOlder("t2");
    (await h.waitForQuery(1)).resolve(makePage("t2", 1, 100, { sequence: 10, hasMore: false }));
    await Promise.resolve();
    h.controller.reset();
    assert.equal(await pReset, "cancelled");
    assert.equal((h.loads.get("t2") as Extract<WindowReaderLoad, { status: "ready" }>).state.oldestOrdinal, 101);

    // Subsequent loadOlder while the same drag token is still held remains deferred until release.
    const pAfterReset = h.controller.loadOlder("t2");
    (await h.waitForQuery(2)).resolve(makePage("t2", 1, 100, { sequence: 10, hasMore: false }));
    await Promise.resolve();
    assert.equal((h.loads.get("t2") as Extract<WindowReaderLoad, { status: "ready" }>).state.oldestOrdinal, 101);
    h.controller.setHold("t2", holdToken, false);
    assert.equal(await pAfterReset, "loaded");
    assert.equal((h.loads.get("t2") as Extract<WindowReaderLoad, { status: "ready" }>).state.oldestOrdinal, 1);
  });

  test("loadUntilOrdinal waits for initial load and stops cleanly on cancel without dropping loaded pages", async () => {
    const h = createHarness({ t1: { status: "loading" } });
    let cancelled = false;
    const jump = h.controller.loadUntilOrdinal("t1", 50, { isCancelled: () => cancelled });
    await h.waitForInitialWaiter("t1");

    h.settleInitial("t1", {
      status: "ready",
      state: fromHistory(makePage("t1", 201, 300, { sequence: 10, hasMore: true })),
      loadingOlder: false,
      olderError: null,
    });
    const q0 = await h.waitForQuery(0);
    assert.equal(q0.query.beforeOrdinal, 201);

    cancelled = true;
    q0.resolve(makePage("t1", 101, 200, { sequence: 10, hasMore: true }));
    assert.equal(await jump, "cancelled");
    assert.equal(h.queries.length, 1);
    assert.equal((h.loads.get("t1") as Extract<WindowReaderLoad, { status: "ready" }>).state.oldestOrdinal, 101);
  });

  test("loadUntilOrdinal reaches target across pages and returns not_found when exhausted", async () => {
    const h = createHarness({
      t1: {
        status: "ready",
        state: fromHistory(makePage("t1", 201, 300, { sequence: 10, hasMore: true })),
        loadingOlder: false,
        olderError: null,
      },
    });

    const jump = h.controller.loadUntilOrdinal("t1", 50);
    (await h.waitForQuery(0)).resolve(makePage("t1", 101, 200, { sequence: 10, hasMore: true }));
    (await h.waitForQuery(1)).resolve(makePage("t1", 10, 100, { sequence: 10, hasMore: false }));
    assert.equal(await jump, "reached");
    assert.equal(await h.controller.loadUntilOrdinal("t1", 5), "not_found");
  });

  test("loadUntilOrdinal enforces maxEntries/maxBytes limits while compacted settled tool runs do not exhaust entry quota", async () => {
    const h = createHarness({
      plain: {
        status: "ready",
        state: fromHistory(makePage("plain", 201, 300, { sequence: 10, hasMore: true })),
        loadingOlder: false,
        olderError: null,
      },
      tools: {
        status: "ready",
        state: compactHistoryWork(fromHistory(makeToolRunPage("tools", 201, 300, { sequence: 10, hasMore: true }))),
        loadingOlder: false,
        olderError: null,
      },
    });

    const plainJump = h.controller.loadUntilOrdinal("plain", 1, { maxEntries: 150 });
    (await h.waitForQuery(0)).resolve(makePage("plain", 101, 200, { sequence: 10, hasMore: true }));
    assert.equal(await plainJump, "limit");
    assert.equal(h.queries.length, 1);

    // Already-reached target succeeds even when entry count already exceeds maxEntries.
    assert.equal(await h.controller.loadUntilOrdinal("plain", 150, { maxEntries: 50 }), "reached");

    // Byte limit stops before fetching another page when current suffix exceeds maxBytes.
    assert.equal(await h.controller.loadUntilOrdinal("plain", 1, { maxBytes: 1024 }), "limit");
    assert.equal(h.queries.length, 1);

    // Compacted settled tool runs stay at 2 endpoint items across 3 pages -> reaches ordinal 1 under maxEntries: 50.
    const toolJump = h.controller.loadUntilOrdinal("tools", 1, { maxEntries: 50 });
    (await h.waitForQuery(1)).resolve(makeToolRunPage("tools", 101, 200, { sequence: 10, hasMore: true }));
    (await h.waitForQuery(2)).resolve(makeToolRunPage("tools", 1, 100, { sequence: 10, hasMore: false }));
    assert.equal(await toolJump, "reached");
    assert.equal((h.loads.get("tools") as Extract<WindowReaderLoad, { status: "ready" }>).state.items.size, 2);
  });

  test("loadUntilOrdinal preserves olderError and returns failed on error", async () => {
    const h = createHarness({
      t1: {
        status: "ready",
        state: fromHistory(makePage("t1", 101, 200, { sequence: 10, hasMore: true })),
        loadingOlder: false,
        olderError: null,
      },
    });

    const failJump = h.controller.loadUntilOrdinal("t1", 10);
    const boom = new Error("offline");
    (await h.waitForQuery(0)).reject(boom);
    assert.equal(await failJump, "failed");
    assert.equal((h.loads.get("t1") as Extract<WindowReaderLoad, { status: "ready" }>).olderError, boom);
  });
});
