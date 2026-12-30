import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type {
  Item,
  OrchestrationEvent,
  RuntimeRequestRecord,
  ThreadHistory,
  TurnChecklist,
} from "@suco/protocol/client";
import { EPISODE_CHECKLIST_REVEAL_KEY, type EpisodeStep } from "./conversation.ts";
import { STALLED_HISTORY } from "./historyLoader.ts";
import type { ThreadHistoryQuery } from "./historyWindow.ts";
import {
  buildEpisodeWorkRows,
  buildToolGroupWorkRows,
  estimateWorkListHeight,
  findWorkRevealIndex,
  flattenEpisodeStepsForRuns,
  hasHistoryWorkChunks,
  splitOrdinalRangeToChunks,
  type HistoryWorkChunkDescriptor,
  type ToolGroupItemRow,
} from "./historyWorkRows.ts";
import {
  createHistoryWorkDetailStore,
  fetchHistoryWorkChunk,
  HISTORY_WORK_MISMATCH,
  historyWorkLimitsForPressure,
  type ToolOutputTarget,
} from "./historyWorkDetails.ts";
import type { HistoryWorkRun } from "./historyWorkRuns.ts";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";

function makeToolItem(
  ordinal: number,
  options: {
    id?: string;
    threadId?: string;
    turnId?: string;
    command?: string;
    output?: string | null;
    outputDeferred?: true;
    status?: "running" | "completed" | "failed" | "declined" | "interrupted";
    mcpSuco?: boolean;
  } = {},
): Extract<Item, { kind: "tool_call" }> {
  const id = options.id ?? `tool-${ordinal}`;
  return {
    id,
    threadId: options.threadId ?? "t1",
    turnId: options.turnId ?? "turn-1",
    ordinal,
    kind: "tool_call",
    tool: options.mcpSuco
      ? { kind: "mcp", server: "suco", tool: "delegate_task", input: {} }
      : { kind: "command", command: options.command ?? `echo ${ordinal}`, cwd: "/repo" },
    status: options.status ?? "completed",
    output: options.output !== undefined ? options.output : `out-${ordinal}`,
    ...(options.outputDeferred ? { outputDeferred: true } : {}),
    createdAt: ordinal * 10,
    updatedAt: ordinal * 10 + 1,
  };
}

function makeOutputTarget(
  ordinal: number,
  options: { id?: string; threadId?: string; turnId?: string } = {},
): ToolOutputTarget {
  return {
    id: options.id ?? `tool-${ordinal}`,
    threadId: options.threadId ?? "t1",
    turnId: options.turnId ?? "turn-1",
    ordinal,
  };
}

function makeReasoningItem(
  ordinal: number,
  options: { id?: string; threadId?: string; turnId?: string; text?: string } = {},
): Extract<Item, { kind: "reasoning" }> {
  return {
    id: options.id ?? `reason-${ordinal}`,
    threadId: options.threadId ?? "t1",
    turnId: options.turnId ?? "turn-1",
    ordinal,
    kind: "reasoning",
    text: options.text ?? `thinking ${ordinal}`,
    createdAt: ordinal * 10,
    updatedAt: ordinal * 10 + 1,
  };
}

function makeAssistantItem(ordinal: number, turnId = "turn-1"): Extract<Item, { kind: "assistant_message" }> {
  return {
    id: `asst-${ordinal}`,
    threadId: "t1",
    turnId,
    ordinal,
    kind: "assistant_message",
    text: `commentary ${ordinal}`,
    createdAt: ordinal * 10,
    updatedAt: ordinal * 10 + 1,
  };
}

function makeRequest(ordinal: number, turnId = "turn-1"): RuntimeRequestRecord {
  return {
    id: `req-${ordinal}`,
    threadId: "t1",
    turnId,
    ordinal,
    runtimeInstanceId: null,
    pendingVersion: 1,
    status: "answered",
    request: {
      kind: "tool_approval",
      tool: { kind: "command", command: "rm -rf /tmp/x", cwd: "/repo" },
      reason: "confirm",
      allowForSession: true,
    },
    answer: { kind: "approve", scope: "once" },
    createdAt: ordinal * 10,
    closedAt: ordinal * 10 + 5,
  };
}

function makeToolStep(item: Extract<Item, { kind: "tool_call" }>): Extract<EpisodeStep, { kind: "tool" }> {
  return { kind: "tool", key: item.id, item, liveOutput: null };
}

function makeRun(
  firstOrdinal: number,
  lastOrdinal: number,
  options: { threadId?: string; turnId?: string; firstId?: string; lastId?: string; toolCount?: number } = {},
): HistoryWorkRun {
  return {
    threadId: options.threadId ?? "t1",
    turnId: options.turnId ?? "turn-1",
    firstId: options.firstId ?? `tool-${firstOrdinal}`,
    lastId: options.lastId ?? `tool-${lastOrdinal}`,
    firstOrdinal,
    lastOrdinal,
    toolCount: options.toolCount ?? lastOrdinal - firstOrdinal + 1,
  };
}

function makePage(
  items: readonly Item[],
  options: { threadId?: string; hasMore?: boolean; requests?: readonly RuntimeRequestRecord[]; sequence?: number } = {},
): ThreadHistory {
  return {
    threadId: options.threadId ?? "t1",
    sequence: options.sequence ?? 1,
    turns: [],
    items: [...items],
    requests: [...(options.requests ?? [])],
    hasMore: options.hasMore ?? false,
    hasNewer: true,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function build1000ToolRows() {
  const steps: EpisodeStep[] = [makeToolStep(makeToolItem(1)), makeToolStep(makeToolItem(1000))];
  return buildEpisodeWorkRows([], steps, [makeRun(1, 1000)], 10);
}

function buildFoldRows(turnId: string, startOrd: number, endOrd: number) {
  const steps: EpisodeStep[] = [
    makeToolStep(makeToolItem(startOrd, { turnId })),
    makeToolStep(makeToolItem(endOrd, { turnId })),
  ];
  return buildEpisodeWorkRows([], steps, [makeRun(startOrd, endOrd, { turnId })], 10);
}

function makeMockFetcher(outputLen = 64) {
  const calls: ThreadHistoryQuery[] = [];
  const fetchHistory = async (query: ThreadHistoryQuery): Promise<ThreadHistory> => {
    calls.push(query);
    const end = query.beforeOrdinal! - 1;
    const start = Math.max(1, end - query.limit + 1);
    const items = Array.from({ length: end - start + 1 }, (_, i) =>
      makeToolItem(start + i, { output: "x".repeat(outputLen) }),
    );
    return makePage(items, { hasMore: start > 1 });
  };
  return { calls, fetchHistory };
}

describe("historyWorkDetails assembly and command_group flattening", () => {
  test("flattens only command_groups overlapping a HistoryWorkRun without duplicating or dropping commands", () => {
    const cmd0 = makeToolStep(makeToolItem(1, { id: "cmd-0" }));
    const first = makeToolStep(makeToolItem(2, { id: "tool-2" }));
    const last = makeToolStep(makeToolItem(41, { id: "tool-41" }));
    const cmdAfter = makeToolStep(makeToolItem(42, { id: "cmd-42" }));
    const other1 = makeToolStep(makeToolItem(50, { id: "other-50" }));
    const other2 = makeToolStep(makeToolItem(51, { id: "other-51" }));
    const commentary: EpisodeStep = { kind: "commentary", key: "asst-45", item: makeAssistantItem(45) };
    const reqStep: EpisodeStep = { kind: "request", key: "req-46", request: makeRequest(46) };

    const steps: EpisodeStep[] = [
      { kind: "command_group", key: "cmdgroup:cmd-0", items: [cmd0, first, last, cmdAfter] },
      commentary,
      reqStep,
      { kind: "command_group", key: "cmdgroup:other-50", items: [other1, other2] },
    ];
    const run = makeRun(2, 41);
    const checklist: TurnChecklist = {
      explanation: "plan",
      steps: [{ title: "step 1", status: "completed" }],
      updatedAt: 100,
    };

    const flat = flattenEpisodeStepsForRuns(steps, [run]);
    assert.deepEqual(
      flat.map((s) => s.key),
      ["cmd-0", "tool-2", "tool-41", "cmd-42", "asst-45", "req-46", "cmdgroup:other-50"],
    );

    const rows = buildEpisodeWorkRows([checklist], steps, [run], 10);
    assert.equal(hasHistoryWorkChunks(rows), true);

    assert.equal(rows[0]!.kind, "outer");
    assert.equal(rows[0]!.key, EPISODE_CHECKLIST_REVEAL_KEY);
    assert.equal(rows[1]!.key, "cmd-0");
    assert.equal(rows[2]!.key, "tool-2");

    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    assert.deepEqual(
      chunks.map((c) => [c.startOrdinal, c.endOrdinal]),
      [
        [3, 9],
        [10, 19],
        [20, 29],
        [30, 39],
        [40, 40],
      ],
    );
    // Endpoints remain outer steps right before and after the chunks.
    const firstIdx = rows.findIndex((r) => r.key === "tool-2");
    const lastIdx = rows.findIndex((r) => r.key === "tool-41");
    assert.equal(lastIdx - firstIdx - 1, chunks.length);
    assert.equal(rows[lastIdx + 1]!.key, "cmd-42");
    assert.equal(rows[lastIdx + 2]!.key, "asst-45");
    assert.equal(rows[lastIdx + 3]!.key, "req-46");
    assert.equal(rows[lastIdx + 4]!.key, "cmdgroup:other-50");

    // Reveal lookup finds checklists, ordinary steps, endpoints, and inner command_group entries.
    assert.equal(findWorkRevealIndex(rows, EPISODE_CHECKLIST_REVEAL_KEY), 0);
    assert.equal(findWorkRevealIndex(rows, "tool-2"), firstIdx);
    assert.equal(findWorkRevealIndex(rows, "tool-41"), lastIdx);
    assert.equal(findWorkRevealIndex(rows, "other-51"), lastIdx + 4);
    assert.equal(findWorkRevealIndex(rows, "missing"), -1);
  });

  test("preserves multiple runs and any surviving intermediate outer item without duplicates or gaps", () => {
    const steps: EpisodeStep[] = [
      makeToolStep(makeToolItem(1)),
      makeToolStep(makeToolItem(15)),
      makeToolStep(makeToolItem(35)),
      { kind: "commentary", key: "asst-36", item: makeAssistantItem(36) },
      makeToolStep(makeToolItem(40)),
      makeToolStep(makeToolItem(80)),
    ];
    const rows = buildEpisodeWorkRows([], steps, [makeRun(1, 35), makeRun(40, 80)], 10);
    const covered: number[] = [];
    for (const row of rows) {
      if (row.kind === "chunk") {
        for (let o = row.startOrdinal; o <= row.endOrdinal; o++) covered.push(o);
      } else if (row.data.kind === "step" && row.data.step.kind === "tool") {
        covered.push(row.data.step.item.ordinal);
      }
    }
    const expected = [...Array.from({ length: 35 }, (_, i) => i + 1), ...Array.from({ length: 41 }, (_, i) => i + 40)];
    assert.deepEqual(covered, expected);
  });

  test("keeps chunk keys stable when an older run coalesces with a newer run", () => {
    const smaller = splitOrdinalRangeToChunks(makeRun(501, 1000), 502, 999, 10);
    const larger = splitOrdinalRangeToChunks(makeRun(1, 1000), 2, 999, 10);
    const largerKeys = new Set(larger.map((c) => c.key));
    // Every aligned chunk from 510..999 keeps the exact same key after coalescing.
    for (const chunk of smaller) {
      if (chunk.startOrdinal >= 510) assert.equal(largerKeys.has(chunk.key), true);
    }
  });

  test("assembles ToolGroup rows with interleaved chunks and handles no-run folds cleanly", () => {
    const itemRows: ToolGroupItemRow[] = [
      { kind: "item", key: "tool-1", item: makeToolItem(1), turn: undefined, liveOutput: null },
      { kind: "item", key: "tool-50", item: makeToolItem(50), turn: undefined, liveOutput: null },
      { kind: "item", key: "reason-51", item: makeReasoningItem(51), turn: undefined, liveOutput: null },
    ];
    const withoutRuns = buildToolGroupWorkRows(itemRows, undefined);
    assert.equal(hasHistoryWorkChunks(withoutRuns), false);
    assert.equal(withoutRuns.length, 3);

    const withRun = buildToolGroupWorkRows(itemRows, [makeRun(1, 50)], 10);
    assert.equal(hasHistoryWorkChunks(withRun), true);
    assert.equal(withRun[0]!.key, "tool-1");
    assert.equal(withRun.at(-2)!.key, "tool-50");
    assert.equal(withRun.at(-1)!.key, "reason-51");
    assert.equal(estimateWorkListHeight(withRun, 340, false), 340);
  });
});

describe("fetchHistoryWorkChunk cursor stepping and validation", () => {
  const chunk: HistoryWorkChunkDescriptor = {
    kind: "chunk",
    key: "workchunk:t1:turn-1:10:19",
    threadId: "t1",
    turnId: "turn-1",
    runFirstId: "tool-1",
    runLastId: "tool-1000",
    runFirstOrdinal: 1,
    runLastOrdinal: 1000,
    startOrdinal: 10,
    endOrdinal: 19,
    count: 10,
  };

  test("completes a chunk across multiple Host byte-budget-truncated batches including interleaved reasoning", async () => {
    const queries: ThreadHistoryQuery[] = [];
    const byCursor = new Map<number, ThreadHistory>([
      [20, makePage([makeToolItem(18), makeToolItem(19)], { hasMore: true })],
      [18, makePage([makeToolItem(14), makeReasoningItem(15), makeToolItem(16), makeToolItem(17)], { hasMore: true })],
      [14, makePage([makeToolItem(10), makeToolItem(11), makeToolItem(12), makeToolItem(13)], { hasMore: true })],
    ]);

    const result = await fetchHistoryWorkChunk(chunk, async (query) => {
      queries.push(query);
      const page = byCursor.get(query.beforeOrdinal!);
      assert.ok(page, `unexpected beforeOrdinal=${query.beforeOrdinal}`);
      return page;
    });

    assert.ok(result);
    assert.deepEqual(queries, [
      { threadId: "t1", beforeOrdinal: 20, limit: 10, toolOutput: "defer" },
      { threadId: "t1", beforeOrdinal: 18, limit: 8, toolOutput: "defer" },
      { threadId: "t1", beforeOrdinal: 14, limit: 4, toolOutput: "defer" },
    ]);
    assert.deepEqual(
      result.items.map((item) => item.ordinal),
      [10, 11, 12, 13, 14, 15, 16, 17, 18, 19],
    );
    assert.equal(result.items[5]!.kind, "reasoning");
    assert.ok(result.bytes > 0);
  });

  test("rejects rollback turn mismatch, missing boundary, gaps, requests, and non-work items", async () => {
    // 1. Wrong turnId after rollback.
    await assert.rejects(
      fetchHistoryWorkChunk(chunk, async () =>
        makePage(Array.from({ length: 10 }, (_, i) => makeToolItem(10 + i, { turnId: i === 5 ? "turn-2" : "turn-1" }))),
      ),
      (err) => err === HISTORY_WORK_MISMATCH,
    );

    // 2. Missing upper boundary (thread rolled back below cursorEnd).
    await assert.rejects(
      fetchHistoryWorkChunk(chunk, async () => makePage([makeToolItem(10), makeToolItem(15)], { hasMore: true })),
      (err) => err === HISTORY_WORK_MISMATCH,
    );

    // 3. Contiguity gap inside batch (ordinal 17 missing).
    await assert.rejects(
      fetchHistoryWorkChunk(chunk, async () =>
        makePage([makeToolItem(16), makeToolItem(18), makeToolItem(19)], { hasMore: true }),
      ),
      (err) => err === HISTORY_WORK_MISMATCH,
    );

    // 4. RuntimeRequestRecord inside open interval.
    await assert.rejects(
      fetchHistoryWorkChunk(chunk, async () =>
        makePage(
          Array.from({ length: 9 }, (_, i) => makeToolItem(i < 5 ? 10 + i : 11 + i)),
          { requests: [makeRequest(15)] },
        ),
      ),
      (err) => err === HISTORY_WORK_MISMATCH,
    );

    // 5. Non-history-work item (assistant_message or suco MCP tool).
    await assert.rejects(
      fetchHistoryWorkChunk(chunk, async () =>
        makePage([...Array.from({ length: 9 }, (_, i) => makeToolItem(10 + i)), makeAssistantItem(19)]),
      ),
      (err) => err === HISTORY_WORK_MISMATCH,
    );
    await assert.rejects(
      fetchHistoryWorkChunk(chunk, async () =>
        makePage([...Array.from({ length: 9 }, (_, i) => makeToolItem(10 + i)), makeToolItem(19, { mcpSuco: true })]),
      ),
      (err) => err === HISTORY_WORK_MISMATCH,
    );

    // 6. Premature hasMore: false before reaching startOrdinal.
    await assert.rejects(
      fetchHistoryWorkChunk(chunk, async () => makePage([makeToolItem(18), makeToolItem(19)], { hasMore: false })),
      (err) => err === STALLED_HISTORY,
    );
  });

  test("stops cleanly before issuing subsequent batches when aborted mid-fetch", async () => {
    let calls = 0;
    let aborted = false;
    const result = await fetchHistoryWorkChunk(
      chunk,
      async () => {
        calls++;
        aborted = true;
        return makePage([makeToolItem(18), makeToolItem(19)], { hasMore: true });
      },
      () => aborted,
    );
    assert.equal(result, null);
    assert.equal(calls, 1);
  });
});

describe("createHistoryWorkDetailStore bounded loading, eviction, and invalidation", () => {
  test("only fetches mounted/viewable chunks, caps concurrency, and prioritizes viewable over overscan", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    assert.equal(chunks.length, 100);

    const pending: Array<{ query: ThreadHistoryQuery; gate: ReturnType<typeof deferred<ThreadHistory>> }> = [];
    let peakConcurrent = 0;
    let currentConcurrent = 0;

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        currentConcurrent++;
        peakConcurrent = Math.max(peakConcurrent, currentConcurrent);
        const gate = deferred<ThreadHistory>();
        pending.push({ query, gate });
        try {
          return await gate.promise;
        } finally {
          currentConcurrent--;
        }
      },
    });
    store.syncRows(rows, "fold-1");

    // Mount 4 chunks (0, 1, 2, 3), mark 2 & 3 as viewable so they must jump ahead of overscan 0 & 1.
    store.mountChunk(chunks[0]!);
    store.mountChunk(chunks[1]!);
    store.mountChunk(chunks[2]!);
    store.mountChunk(chunks[3]!);
    store.setViewableChunks([chunks[2]!.key, chunks[3]!.key], "fold-1");
    await flush();

    assert.equal(peakConcurrent, 2);
    assert.equal(pending.length, 2);
    assert.deepEqual(
      pending.map((p) => p.query.beforeOrdinal! - 1),
      [chunks[2]!.endOrdinal, chunks[3]!.endOrdinal],
    );

    // Unmount overscan chunks 0 & 1 before they ever start: 0 RPCs sent for them.
    store.unmountChunk(chunks[0]!.key);
    store.unmountChunk(chunks[1]!.key);

    for (const p of pending) {
      const end = p.query.beforeOrdinal! - 1;
      const start = end - p.query.limit + 1;
      p.gate.resolve(
        makePage(
          Array.from({ length: p.query.limit }, (_, i) => makeToolItem(start + i)),
          { hasMore: true },
        ),
      );
    }
    await flush();

    assert.equal(pending.length, 2);
    assert.equal(store.loadedCount(), 2);
    assert.equal(store.getChunkState(chunks[2]!.key).status, "ready");
    assert.equal(store.getChunkState(chunks[3]!.key).status, "ready");
    assert.equal(store.getChunkState(chunks[0]!.key).status, "idle");
    store.dispose();
  });

  test("discards late in-flight responses when scrolled out, hidden, or disposed", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    const gate = deferred<ThreadHistory>();
    let stateChanges = 0;

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      onStateChange: () => {
        stateChanges++;
      },
      fetchHistory: () => gate.promise,
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "loading");

    // Scroll out while RPC is still in flight.
    store.unmountChunk(chunks[0]!.key);
    const changesBeforeLate = stateChanges;
    gate.resolve(
      makePage(
        Array.from({ length: chunks[0]!.count }, (_, i) => makeToolItem(chunks[0]!.startOrdinal + i)),
        { hasMore: true },
      ),
    );
    await flush();

    assert.equal(store.loadedCount(), 0);
    assert.equal(store.estimatedBytes(), 0);
    assert.equal(store.getChunkState(chunks[0]!.key).status, "idle");
    assert.equal(stateChanges, changesBeforeLate);
    store.dispose();
  });

  test("bounds resident chunks and bytes while scrolling across 1000 tools and handles pressure trims without thrashing", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    let pressure: MemoryPressureLevel = "normal";
    // Each tool ~10 KiB -> each 10-item chunk ~100 KiB. Normal maxBytes = 512 KiB (~5 chunks).
    const { calls, fetchHistory } = makeMockFetcher(5_000);

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => pressure,
      isForbiddenError: () => false,
      fetchHistory,
    });
    store.syncRows(rows, "fold-1");

    let maxLoadedSeen = 0;
    let maxBytesSeen = 0;
    for (let i = 0; i < 20; i++) {
      const c = chunks[i]!;
      store.mountChunk(c);
      store.setViewableChunks([c.key], "fold-1");
      await flush();
      maxLoadedSeen = Math.max(maxLoadedSeen, store.loadedCount());
      maxBytesSeen = Math.max(maxBytesSeen, store.estimatedBytes());
      if (i >= 2) store.unmountChunk(chunks[i - 2]!.key);
    }

    const normalLimits = historyWorkLimitsForPressure("normal");
    assert.ok(maxLoadedSeen <= normalLimits.maxChunks, `expected <= ${normalLimits.maxChunks}, got ${maxLoadedSeen}`);
    assert.ok(maxBytesSeen <= normalLimits.maxBytes + 120 * 1024, `expected bounded bytes, got ${maxBytesSeen}`);

    // Escalate to critical: trim drops non-viewable chunks down to budget while protecting the viewable chunk.
    pressure = "critical";
    store.trim("critical");
    assert.equal(store.getChunkState(chunks[19]!.key).status, "ready");
    assert.ok(store.loadedCount() <= historyWorkLimitsForPressure("critical").maxChunks);

    // Overscan chunk mounted under critical pressure must NOT trigger an evict-refetch loop.
    const callsBeforeOverscan = calls.length;
    store.mountChunk(chunks[18]!);
    await flush();
    assert.equal(calls.length, callsBeforeOverscan);
    store.dispose();
  });

  test("does not repeatedly prefetch a mounted neighbour that cannot fit beside the visible chunk", async () => {
    const rows = build1000ToolRows();
    const [first, next] = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    assert.ok(first && next);
    // Either chunk fits in 512 KiB, but the two together do not.
    const { calls, fetchHistory } = makeMockFetcher(16_000);
    const pending: Array<() => void> = [];
    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory,
      schedule: (fn) => pending.push(fn),
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(first);
    store.mountChunk(next);
    store.setViewableChunks([first.key], "fold-1");
    for (let i = 0; i < 6 && pending.length; ++i) {
      pending.shift()!();
      await flush();
    }
    assert.equal(calls.length, 2);
    assert.equal(store.getChunkState(first.key).status, "ready");
    assert.equal(store.getChunkState(next.key).status, "idle");
    store.setViewableChunks([next.key], "fold-1");
    pending.shift()!();
    await flush();
    assert.equal(store.getChunkState(next.key).status, "ready");
    store.dispose();
  });

  test("clears on session switch (hide) and reloads cleanly on reactivation regardless of mount/active order", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    const { fetchHistory } = makeMockFetcher(32);

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory,
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[5]!);
    store.setViewableChunks([chunks[5]!.key], "fold-1");
    await flush();
    assert.equal(store.loadedCount(), 1);

    // Switch away (hidden warm slot).
    store.setActive(false);
    store.unmountChunk(chunks[5]!.key);
    assert.equal(store.loadedCount(), 0);
    assert.equal(store.estimatedBytes(), 0);

    // Switch back: even if child mounts BEFORE parent calls setActive(true), chunk still loads.
    store.mountChunk(chunks[5]!);
    store.setActive(true);
    await flush();
    assert.equal(store.getChunkState(chunks[5]!.key).status, "ready");
    store.dispose();
  });

  test("handles transient failure with diagnostic preservation + explicit retry, and latches forbidden auth loss", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    let mode: "fail" | "ok" | "forbidden" = "fail";
    const transientErr = new Error("socket timed out");
    const forbiddenErr = Object.assign(new Error("Access denied"), { code: "forbidden" });
    let attempts = 0;

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: (err) => (err as { code?: string })?.code === "forbidden",
      fetchHistory: async (query) => {
        attempts++;
        if (mode === "fail") throw transientErr;
        if (mode === "forbidden") throw forbiddenErr;
        const end = query.beforeOrdinal! - 1;
        const start = end - query.limit + 1;
        return makePage(
          Array.from({ length: query.limit }, (_, i) => makeToolItem(start + i)),
          { hasMore: true },
        );
      },
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();

    const failed = store.getChunkState(chunks[0]!.key);
    assert.equal(failed.status, "error");
    assert.equal(failed.forbidden, false);
    assert.equal(failed.error, transientErr);
    assert.equal(attempts, 1);

    // Retry recovers cleanly.
    mode = "ok";
    store.retryChunk(chunks[0]!.key);
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "ready");
    assert.equal(attempts, 2);

    // Forbidden RPC clears cached chunks and blocks retry until global recovery.
    mode = "forbidden";
    store.mountChunk(chunks[1]!);
    store.setViewableChunks([chunks[0]!.key, chunks[1]!.key], "fold-1");
    await flush();

    assert.equal(store.loadedCount(), 0);
    const authLost = store.getChunkState(chunks[0]!.key);
    assert.equal(authLost.status, "error");
    assert.equal(authLost.forbidden, true);

    const attemptsBeforeRetry = attempts;
    store.retryChunk(chunks[0]!.key);
    await flush();
    assert.equal(attempts, attemptsBeforeRetry);

    // Recovery from global forbidden clears latch and allows loading again.
    mode = "ok";
    store.setGlobalForbidden(false);
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "ready");
    store.dispose();
  });

  test("invalidates cached and in-flight chunks on rollback, item update, reset, and row change", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    const { fetchHistory } = makeMockFetcher(32);

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory,
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();
    assert.equal(store.loadedCount(), 1);

    // Rollback affecting this run clears cached chunk.
    const rollbackEvent: OrchestrationEvent = {
      sequence: 10,
      eventId: "ev-10",
      occurredAt: 1000,
      commandId: null,
      type: "thread.rolledBack",
      payload: {
        threadId: "t1",
        fromTurnOrdinal: 1,
        fromOrdinal: 500,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: 0,
        rolledBackAt: 1000,
      },
    };
    store.onOrchestrationEvent(rollbackEvent);
    assert.equal(store.loadedCount(), 0);

    // Re-sync after a fresh run, then verify item.recorded overlapping chunk invalidates it.
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();
    assert.equal(store.loadedCount(), 1);

    const itemRecordedEvent: OrchestrationEvent = {
      sequence: 11,
      eventId: "ev-11",
      occurredAt: 1100,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeToolItem(chunks[0]!.startOrdinal) },
    };
    store.onOrchestrationEvent(itemRecordedEvent);
    assert.equal(store.getChunkState(chunks[0]!.key).status, "idle");

    // Reload, then verify syncRows drops stale chunks when run endpoint metadata changes.
    await flush();
    assert.equal(store.loadedCount(), 1);
    const updatedSteps: EpisodeStep[] = [
      makeToolStep(makeToolItem(1, { id: "tool-1-v2" })),
      makeToolStep(makeToolItem(1000, { id: "tool-1000-v2" })),
    ];
    const updatedRows = buildEpisodeWorkRows(
      [],
      updatedSteps,
      [makeRun(1, 1000, { firstId: "tool-1-v2", lastId: "tool-1000-v2" })],
      10,
    );
    store.syncRows(updatedRows, "fold-1");
    assert.equal(store.loadedCount(), 0);

    // Reload under updated rows, then verify thread.deleted for another thread is ignored while own thread clears.
    await flush();
    assert.equal(store.loadedCount(), 1);
    store.onOrchestrationEvent({
      sequence: 12,
      eventId: "ev-12",
      occurredAt: 1200,
      commandId: null,
      type: "thread.deleted",
      payload: { threadId: "t-other" },
    });
    assert.equal(store.loadedCount(), 1);
    store.onOrchestrationEvent({
      sequence: 13,
      eventId: "ev-13",
      occurredAt: 1300,
      commandId: null,
      type: "thread.deleted",
      payload: { threadId: "t1" },
    });
    assert.equal(store.loadedCount(), 0);

    // Reset clears cached chunks.
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();
    assert.equal(store.loadedCount(), 1);
    store.onReset();
    assert.equal(store.loadedCount(), 0);
    store.dispose();
  });

  test("discards late in-flight chunk response when rollback hits the same run mid-fetch", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    const gate = deferred<ThreadHistory>();

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: () => gate.promise,
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "loading");

    store.onOrchestrationEvent({
      sequence: 20,
      eventId: "ev-20",
      occurredAt: 2000,
      commandId: null,
      type: "thread.rolledBack",
      payload: {
        threadId: "t1",
        fromTurnOrdinal: 1,
        fromOrdinal: 2,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: 0,
        rolledBackAt: 2000,
      },
    });
    assert.equal(store.getChunkState(chunks[0]!.key).status, "idle");

    gate.resolve(
      makePage(
        Array.from({ length: chunks[0]!.count }, (_, i) => makeToolItem(chunks[0]!.startOrdinal + i)),
        { hasMore: true },
      ),
    );
    await flush();
    assert.equal(store.loadedCount(), 0);
    assert.equal(store.getChunkState(chunks[0]!.key).status, "idle");
    store.dispose();
  });
});

describe("createHistoryWorkDetailStore tool output fetching, batching, and release semantics", () => {
  test("getOutputState is strictly read-only and single expanded tool fetches with toolOutput: full", async () => {
    const queries: ThreadHistoryQuery[] = [];
    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        queries.push(query);
        return makePage([makeToolItem(7, { output: "full stdout 7" })], { hasMore: true });
      },
    });

    assert.deepEqual(store.getOutputState("tool-7"), { status: "idle" });
    await flush();
    assert.equal(queries.length, 0);

    const release = store.mountOutputs([makeOutputTarget(7)]);
    await flush();
    assert.deepEqual(queries, [{ threadId: "t1", beforeOrdinal: 8, limit: 1, toolOutput: "full" }]);
    assert.deepEqual(store.getOutputState("tool-7"), { status: "ready", output: "full stdout 7" });
    assert.equal(store.loadedCount(), 1);
    assert.ok(store.estimatedBytes() > 0);

    release(true);
    assert.deepEqual(store.getOutputState("tool-7"), { status: "idle" });
    assert.equal(store.loadedCount(), 0);
    assert.equal(store.estimatedBytes(), 0);
    store.dispose();
  });

  test("auto-batches contiguous ordinals up to 16 without reading unexpanded tools and handles byte-truncated pages", async () => {
    const queries: ThreadHistoryQuery[] = [];
    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        queries.push(query);
        const end = query.beforeOrdinal! - 1;
        const start = Math.max(1, end - query.limit + 1);
        // Simulate Host byte truncation: return at most 6 items per page in reverse order to also verify sorting.
        const pageStart = Math.max(start, end - 5);
        const items = Array.from({ length: end - pageStart + 1 }, (_, i) =>
          makeToolItem(end - i, { output: `body-${end - i}` }),
        );
        return makePage(items, { hasMore: pageStart > 1 });
      },
    });

    // Separate mounts for adjacent ordinals 10..12 auto-batch, while ordinal 14 stays isolated (13 is unexpanded).
    const r1 = store.mountOutputs([makeOutputTarget(12)]);
    const r2 = store.mountOutputs([makeOutputTarget(10), makeOutputTarget(11)]);
    const r3 = store.mountOutputs([makeOutputTarget(14)]);
    await flush();

    assert.equal(
      queries.some((q) => q.beforeOrdinal === 13 && q.limit === 3 && q.toolOutput === "full"),
      true,
    );
    assert.equal(
      queries.some((q) => q.beforeOrdinal === 15 && q.limit === 1 && q.toolOutput === "full"),
      true,
    );
    // Unexpanded ordinal 13 was never requested.
    for (const q of queries) {
      const end = q.beforeOrdinal! - 1;
      const start = end - q.limit + 1;
      assert.equal(start <= 13 && 13 <= end, false, `must not fetch unexpanded ordinal 13: ${JSON.stringify(q)}`);
    }
    assert.deepEqual(store.getOutputState("tool-10"), { status: "ready", output: "body-10" });
    assert.deepEqual(store.getOutputState("tool-11"), { status: "ready", output: "body-11" });
    assert.deepEqual(store.getOutputState("tool-12"), { status: "ready", output: "body-12" });
    assert.deepEqual(store.getOutputState("tool-14"), { status: "ready", output: "body-14" });
    assert.deepEqual(store.getOutputState("tool-13"), { status: "idle" });

    r1(true);
    r2(true);
    r3(true);
    queries.length = 0;

    // 20 contiguous ordinals split into batch 1..16 (truncated into 3 pages by Host) and batch 17..20.
    const rLarge = store.mountOutputs(Array.from({ length: 20 }, (_, i) => makeOutputTarget(i + 1)));
    await flush();

    assert.equal(
      queries.every((q) => q.toolOutput === "full" && q.limit <= 16),
      true,
    );
    assert.equal(
      queries.some((q) => q.beforeOrdinal === 17 && q.limit === 16),
      true,
    );
    assert.equal(
      queries.some((q) => q.beforeOrdinal === 21 && q.limit === 4),
      true,
    );
    for (let ord = 1; ord <= 20; ord++) {
      assert.deepEqual(store.getOutputState(`tool-${ord}`), { status: "ready", output: `body-${ord}` });
    }
    rLarge(true);
    store.dispose();
  });

  test("handles overlapping mountOutputs demands, idempotent disposers, scroll-out reuse, and partial in-flight release", async () => {
    const queries: ThreadHistoryQuery[] = [];
    const gate = deferred<ThreadHistory>();
    let useGate = false;
    let stateChanges = 0;

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      onStateChange: () => {
        stateChanges++;
      },
      fetchHistory: async (query) => {
        queries.push(query);
        if (useGate) return gate.promise;
        const end = query.beforeOrdinal! - 1;
        const start = end - query.limit + 1;
        return makePage(
          Array.from({ length: query.limit }, (_, i) => makeToolItem(start + i, { output: `out-${start + i}` })),
          { hasMore: start > 1 },
        );
      },
    });

    // Duplicate items inside one call and overlapping items across two calls.
    const rel1 = store.mountOutputs([makeOutputTarget(1), makeOutputTarget(1), makeOutputTarget(2)]);
    const rel2 = store.mountOutputs([makeOutputTarget(2), makeOutputTarget(3)]);
    await flush();
    assert.equal(queries.length, 1);
    assert.equal(store.loadedCount(), 3);

    // Collapsing rel1 drops tool-1, keeps tool-2 because rel2 still demands it.
    rel1(true);
    assert.equal(store.getOutputState("tool-1").status, "idle");
    assert.deepEqual(store.getOutputState("tool-2"), { status: "ready", output: "out-2" });
    assert.deepEqual(store.getOutputState("tool-3"), { status: "ready", output: "out-3" });

    // Calling rel1 again must be a no-op and must not affect rel2's reference on tool-2.
    rel1(true);
    assert.deepEqual(store.getOutputState("tool-2"), { status: "ready", output: "out-2" });

    // Scrolling out rel2 (dropLoaded: false) keeps ready entries for bounded reuse.
    rel2(false);
    assert.deepEqual(store.getOutputState("tool-2"), { status: "ready", output: "out-2" });
    const queriesBeforeRemount = queries.length;
    const rel3 = store.mountOutputs([makeOutputTarget(2), makeOutputTarget(3)]);
    await flush();
    assert.equal(queries.length, queriesBeforeRemount);
    rel3(true);
    assert.equal(store.loadedCount(), 0);

    // Partial release of an in-flight batch commits only still-demanded items.
    useGate = true;
    const relA = store.mountOutputs([makeOutputTarget(10)]);
    const relB = store.mountOutputs([makeOutputTarget(11)]);
    await flush();
    assert.equal(store.getOutputState("tool-10").status, "loading");
    assert.equal(store.getOutputState("tool-11").status, "loading");

    relA(false);
    assert.equal(store.getOutputState("tool-10").status, "idle");
    gate.resolve(makePage([makeToolItem(10, { output: "out-10" }), makeToolItem(11, { output: "out-11" })]));
    await flush();
    assert.equal(store.getOutputState("tool-10").status, "idle");
    assert.deepEqual(store.getOutputState("tool-11"), { status: "ready", output: "out-11" });
    relB(true);

    // Full release while in-flight discards late response without spurious notifications.
    const gate2 = deferred<ThreadHistory>();
    const store2 = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      onStateChange: () => {
        stateChanges++;
      },
      fetchHistory: () => gate2.promise,
    });
    const relSolo = store2.mountOutputs([makeOutputTarget(20)]);
    await flush();
    assert.equal(store2.getOutputState("tool-20").status, "loading");
    relSolo(false);
    const changesBeforeLate = stateChanges;
    gate2.resolve(makePage([makeToolItem(20, { output: "late" })]));
    await flush();
    assert.equal(store2.getOutputState("tool-20").status, "idle");
    assert.equal(store2.loadedCount(), 0);
    assert.equal(stateChanges, changesBeforeLate);
    store2.dispose();
    store.dispose();
  });

  test("rejects mismatched, deferred, null, empty, non-tool, request, and stalled outputs without faking empty success", async () => {
    const badCases: Array<{
      name: string;
      target: ToolOutputTarget;
      page: ThreadHistory;
      expectedErr: unknown;
    }> = [
      {
        name: "page threadId mismatch",
        target: makeOutputTarget(5),
        page: makePage([makeToolItem(5)], { threadId: "t-other" }),
        expectedErr: HISTORY_WORK_MISMATCH,
      },
      {
        name: "item turnId mismatch",
        target: makeOutputTarget(5, { turnId: "turn-1" }),
        page: makePage([makeToolItem(5, { turnId: "turn-2" })]),
        expectedErr: HISTORY_WORK_MISMATCH,
      },
      {
        name: "item id mismatch",
        target: makeOutputTarget(5, { id: "tool-5" }),
        page: makePage([makeToolItem(5, { id: "tool-5-other" })]),
        expectedErr: HISTORY_WORK_MISMATCH,
      },
      {
        name: "non-tool item kind",
        target: makeOutputTarget(5),
        page: makePage([makeReasoningItem(5, { id: "tool-5" })]),
        expectedErr: HISTORY_WORK_MISMATCH,
      },
      {
        name: "still outputDeferred under toolOutput full",
        target: makeOutputTarget(5),
        page: makePage([makeToolItem(5, { output: "ignored", outputDeferred: true })]),
        expectedErr: HISTORY_WORK_MISMATCH,
      },
      {
        name: "null output",
        target: makeOutputTarget(5),
        page: makePage([makeToolItem(5, { output: null })]),
        expectedErr: HISTORY_WORK_MISMATCH,
      },
      {
        name: "empty string output",
        target: makeOutputTarget(5),
        page: makePage([makeToolItem(5, { output: "" })]),
        expectedErr: HISTORY_WORK_MISMATCH,
      },
      {
        name: "request at target ordinal",
        target: makeOutputTarget(5),
        page: makePage([], { requests: [makeRequest(5)] }),
        expectedErr: HISTORY_WORK_MISMATCH,
      },
      {
        name: "empty page stalled",
        target: makeOutputTarget(5),
        page: makePage([], { hasMore: false }),
        expectedErr: STALLED_HISTORY,
      },
      {
        name: "rolled back below target ordinal",
        target: makeOutputTarget(5),
        page: makePage([makeToolItem(4)], { hasMore: true }),
        expectedErr: HISTORY_WORK_MISMATCH,
      },
    ];

    for (const tc of badCases) {
      const store = createHistoryWorkDetailStore({
        threadId: "t1",
        getPressure: () => "normal",
        isForbiddenError: () => false,
        fetchHistory: async () => tc.page,
      });
      const release = store.mountOutputs([tc.target]);
      await flush();
      const state = store.getOutputState(tc.target.id);
      assert.equal(state.status, "error", `${tc.name}: expected error, got ${state.status}`);
      assert.equal(state.forbidden, false, tc.name);
      assert.equal(state.error, tc.expectedErr, tc.name);
      assert.equal(store.loadedCount(), 0, tc.name);
      release(true);
      store.dispose();
    }

    // Invalid target (wrong threadId) is isolated and does not poison valid contiguous sibling.
    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        const end = query.beforeOrdinal! - 1;
        return makePage([makeToolItem(end, { output: `valid-${end}` })], { hasMore: true });
      },
    });
    const rel = store.mountOutputs([makeOutputTarget(5, { threadId: "t-wrong" }), makeOutputTarget(6)]);
    await flush();
    const bad = store.getOutputState("tool-5");
    assert.equal(bad.status, "error");
    assert.equal(bad.error, HISTORY_WORK_MISMATCH);
    assert.deepEqual(store.getOutputState("tool-6"), { status: "ready", output: "valid-6" });
    rel(true);
    store.dispose();
  });

  test("supports retryOutputs and latches/recovers global forbidden across chunks and outputs", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    let mode: "fail" | "ok" | "forbidden" = "fail";
    const transientErr = new Error("output timeout");
    const forbiddenErr = Object.assign(new Error("Access denied"), { code: "forbidden" });
    let attempts = 0;

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: (err) => (err as { code?: string })?.code === "forbidden",
      fetchHistory: async (query) => {
        attempts++;
        if (mode === "fail") throw transientErr;
        if (mode === "forbidden") throw forbiddenErr;
        const end = query.beforeOrdinal! - 1;
        const start = end - query.limit + 1;
        return makePage(
          Array.from({ length: query.limit }, (_, i) => makeToolItem(start + i, { output: `ok-${start + i}` })),
          { hasMore: start > 1 },
        );
      },
    });

    const rel = store.mountOutputs([makeOutputTarget(5)]);
    await flush();
    const failed = store.getOutputState("tool-5");
    assert.equal(failed.status, "error");
    assert.equal(failed.forbidden, false);
    assert.equal(failed.error, transientErr);

    mode = "ok";
    store.retryOutputs(["tool-5"]);
    await flush();
    assert.deepEqual(store.getOutputState("tool-5"), { status: "ready", output: "ok-5" });

    // Trigger forbidden on chunk fetch: clears ready output too and blocks retryOutputs.
    mode = "forbidden";
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();

    assert.equal(store.loadedCount(), 0);
    const outForbidden = store.getOutputState("tool-5");
    assert.equal(outForbidden.status, "error");
    assert.equal(outForbidden.forbidden, true);
    const chunkForbidden = store.getChunkState(chunks[0]!.key);
    assert.equal(chunkForbidden.status, "error");
    assert.equal(chunkForbidden.forbidden, true);

    const beforeRetry = attempts;
    store.retryOutputs(["tool-5"]);
    await flush();
    assert.equal(attempts, beforeRetry);

    // Recovering from global forbidden reloads both chunk and demanded output.
    mode = "ok";
    store.setGlobalForbidden(false);
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "ready");
    assert.deepEqual(store.getOutputState("tool-5"), { status: "ready", output: "ok-5" });
    rel(true);
    store.dispose();
  });
});

describe("createHistoryWorkDetailStore multi-fold isolation, shared budget, and output lifecycle", () => {
  test("isolates parallel folds by foldKey across syncRows, setViewableChunks, and releaseFold", async () => {
    const rowsA = buildFoldRows("turn-a", 1, 50);
    const rowsB = buildFoldRows("turn-b", 101, 150);
    const chunksA = rowsA.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    const chunksB = rowsB.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    const queries: ThreadHistoryQuery[] = [];

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        queries.push(query);
        const end = query.beforeOrdinal! - 1;
        const start = end - query.limit + 1;
        const turnId = end >= 100 ? "turn-b" : "turn-a";
        return makePage(
          Array.from({ length: query.limit }, (_, i) =>
            makeToolItem(start + i, { turnId, output: `out-${start + i}` }),
          ),
          { hasMore: start > 1 },
        );
      },
    });

    store.syncRows(rowsA, "fold-a");
    store.syncRows(rowsB, "fold-b");
    store.mountChunk(chunksA[0]!);
    store.mountChunk(chunksB[0]!);
    store.setViewableChunks([chunksA[0]!.key], "fold-a");
    store.setViewableChunks([chunksB[0]!.key], "fold-b");
    const relOut = store.mountOutputs([makeOutputTarget(50, { turnId: "turn-a" })]);
    await flush();

    assert.equal(store.getChunkState(chunksA[0]!.key).status, "ready");
    assert.equal(store.getChunkState(chunksB[0]!.key).status, "ready");
    assert.equal(store.getOutputState("tool-50").status, "ready");

    // Updating fold-b rows or viewable set must not disturb fold-a.
    store.setViewableChunks([chunksB[1]!.key], "fold-b");
    store.mountChunk(chunksB[1]!);
    await flush();
    assert.equal(store.getChunkState(chunksA[0]!.key).status, "ready");
    assert.equal(store.getChunkState(chunksB[1]!.key).status, "ready");

    // releaseFold("fold-b", false) releases demand but retains loaded chunks for scroll-back reuse.
    store.releaseFold("fold-b", false);
    assert.equal(store.getChunkState(chunksB[0]!.key).status, "ready");
    assert.equal(store.getChunkState(chunksA[0]!.key).status, "ready");

    const queriesBeforeReenter = queries.length;
    store.syncRows(rowsB, "fold-b");
    store.mountChunk(chunksB[0]!);
    store.setViewableChunks([chunksB[0]!.key], "fold-b");
    await flush();
    assert.equal(queries.length, queriesBeforeReenter);

    // releaseFold("fold-b", true) drops fold-b loaded chunks without touching fold-a or mounted outputs.
    store.releaseFold("fold-b", true);
    assert.equal(store.getChunkState(chunksB[0]!.key).status, "idle");
    assert.equal(store.getChunkState(chunksB[1]!.key).status, "idle");
    assert.equal(store.getChunkState(chunksA[0]!.key).status, "ready");
    assert.equal(store.getOutputState("tool-50").status, "ready");

    // Re-syncing fold-b after stale metadata change invalidates retained chunks.
    store.syncRows(rowsB, "fold-b");
    store.mountChunk(chunksB[0]!);
    store.setViewableChunks([chunksB[0]!.key], "fold-b");
    await flush();
    assert.equal(store.getChunkState(chunksB[0]!.key).status, "ready");
    store.releaseFold("fold-b", false);
    const updatedRowsB = buildEpisodeWorkRows(
      [],
      [
        makeToolStep(makeToolItem(101, { id: "tool-101-v2", turnId: "turn-b" })),
        makeToolStep(makeToolItem(150, { id: "tool-150-v2", turnId: "turn-b" })),
      ],
      [makeRun(101, 150, { turnId: "turn-b", firstId: "tool-101-v2", lastId: "tool-150-v2" })],
      10,
    );
    store.syncRows(updatedRowsB, "fold-b");
    assert.equal(store.getChunkState(chunksB[0]!.key).status, "idle");

    relOut(true);
    store.dispose();
  });

  test("shares byte budget and eviction across chunks and outputs without thrashing visible chunks or in-use outputs", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    let pressure: MemoryPressureLevel = "normal";
    // Each output string ~200 KiB UTF-16 (100_000 chars). Normal maxBytes = 512 KiB; critical = 128 KiB.
    const bigBody = "a".repeat(100_000);
    const calls: ThreadHistoryQuery[] = [];

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => pressure,
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        calls.push(query);
        const end = query.beforeOrdinal! - 1;
        const start = end - query.limit + 1;
        const body = query.toolOutput === "full" ? bigBody : "x".repeat(5_000);
        return makePage(
          Array.from({ length: query.limit }, (_, i) => makeToolItem(start + i, { output: body })),
          { hasMore: start > 1 },
        );
      },
    });

    // Load 2 scrolled-out big outputs (~400 KiB) + 1 viewable chunk (~100 KiB) = ~500 KiB.
    const rel1 = store.mountOutputs([makeOutputTarget(1)]);
    const rel2 = store.mountOutputs([makeOutputTarget(50)]);
    await flush();
    rel1(false);
    rel2(false);
    assert.equal(store.loadedCount(), 2);

    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "ready");

    // Loading an active big output pushes over 512 KiB -> evicts oldest scrolled-out output (tool-1),
    // while keeping viewable chunk and active output intact.
    const relActive = store.mountOutputs([makeOutputTarget(60)]);
    await flush();
    assert.equal(store.getOutputState("tool-1").status, "idle");
    assert.equal(store.getOutputState("tool-60").status, "ready");
    assert.equal(store.getChunkState(chunks[0]!.key).status, "ready");

    // Under critical pressure (128 KiB), trim evicts remaining scrolled-out output (tool-50)
    // while protecting both the viewable chunk and the actively mounted oversized output (no thrashing).
    pressure = "critical";
    store.trim("critical");
    assert.equal(store.getOutputState("tool-50").status, "idle");
    assert.equal(store.getOutputState("tool-60").status, "ready");
    assert.equal(store.getChunkState(chunks[0]!.key).status, "ready");

    // Mounting an overscan chunk while over critical byte budget must not prefetch/thrash.
    const callsBeforeOverscan = calls.length;
    store.mountChunk(chunks[1]!);
    await flush();
    assert.equal(calls.length, callsBeforeOverscan);

    // Releasing the active oversized output with dropLoaded: false lets eviction reclaim it immediately.
    relActive(false);
    assert.equal(store.getOutputState("tool-60").status, "idle");
    assert.equal(store.getChunkState(chunks[0]!.key).status, "ready");
    store.dispose();
  });

  test("shares concurrency cap across chunks and output batches and bounds scrolled-out output count", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    const pending: Array<{ query: ThreadHistoryQuery; gate: ReturnType<typeof deferred<ThreadHistory>> }> = [];
    let peakConcurrent = 0;

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "critical",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        const gate = deferred<ThreadHistory>();
        pending.push({ query, gate });
        peakConcurrent = Math.max(peakConcurrent, pending.length);
        return gate.promise;
      },
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    const rel = store.mountOutputs([makeOutputTarget(1)]);
    await flush();

    // Critical pressure caps total concurrent RPCs across chunks + outputs to 1.
    assert.equal(store.inFlightCount(), 1);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.query.toolOutput, "defer");

    const first = pending.shift()!;
    first.gate.resolve(
      makePage(
        Array.from({ length: first.query.limit }, (_, i) => makeToolItem(chunks[0]!.startOrdinal + i)),
        { hasMore: true },
      ),
    );
    await flush();

    // After chunk settles, the queued output batch takes the single concurrency slot.
    assert.equal(store.inFlightCount(), 1);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.query.toolOutput, "full");
    const second = pending.shift()!;
    second.gate.resolve(makePage([makeToolItem(1, { output: "body-1" })], { hasMore: false }));
    await flush();

    assert.equal(peakConcurrent, 1);
    assert.equal(store.inFlightCount(), 0);
    assert.deepEqual(store.getOutputState("tool-1"), { status: "ready", output: "body-1" });
    rel(true);
    store.dispose();

    // Many tiny scrolled-out outputs are bounded by count under critical pressure (2 * 8 = 16).
    const { fetchHistory } = makeMockFetcher(4);
    const bounded = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "critical",
      isForbiddenError: () => false,
      fetchHistory,
    });
    const relMany = bounded.mountOutputs(Array.from({ length: 24 }, (_, i) => makeOutputTarget(i + 1)));
    await flush();
    // While actively mounted, all 24 remain ready without thrashing.
    assert.equal(bounded.loadedCount(), 24);
    // Scrolling out (dropLoaded: false) evicts oldest down to the critical count cap (16).
    relMany(false);
    assert.equal(bounded.loadedCount(), 16);
    assert.equal(bounded.getOutputState("tool-1").status, "idle");
    assert.equal(bounded.getOutputState("tool-24").status, "ready");
    bounded.dispose();
  });

  test("handles output lifecycle: hide/reactivate, item.recorded, partial rollback, reset, clear, and dispose", async () => {
    let version = 1;
    const gate = deferred<ThreadHistory>();
    let holdOrdinal: number | null = null;

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        const end = query.beforeOrdinal! - 1;
        if (holdOrdinal !== null && end === holdOrdinal) return gate.promise;
        const start = end - query.limit + 1;
        return makePage(
          Array.from({ length: query.limit }, (_, i) => {
            const ord = start + i;
            return makeToolItem(ord, {
              turnId: version >= 4 && ord >= 15 ? "turn-2" : "turn-1",
              output: `v${version}-out-${ord}`,
            });
          }),
          { hasMore: start > 1 },
        );
      },
    });

    // Load two outputs at ordinal 5 and ordinal 20.
    const rel5 = store.mountOutputs([makeOutputTarget(5)]);
    const rel20 = store.mountOutputs([makeOutputTarget(20)]);
    await flush();
    assert.deepEqual(store.getOutputState("tool-5"), { status: "ready", output: "v1-out-5" });
    assert.deepEqual(store.getOutputState("tool-20"), { status: "ready", output: "v1-out-20" });

    // Hide clears resident outputs; reactivation reloads both mounted outputs.
    store.setActive(false);
    assert.equal(store.loadedCount(), 0);
    assert.equal(store.estimatedBytes(), 0);
    version = 2;
    store.setActive(true);
    await flush();
    assert.deepEqual(store.getOutputState("tool-5"), { status: "ready", output: "v2-out-5" });
    assert.deepEqual(store.getOutputState("tool-20"), { status: "ready", output: "v2-out-20" });

    // item.recorded invalidates matching output and reloads fresh body while demanded.
    version = 3;
    store.onOrchestrationEvent({
      sequence: 30,
      eventId: "ev-30",
      occurredAt: 3000,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeToolItem(5) },
    });
    assert.equal(store.getOutputState("tool-5").status, "idle");
    assert.deepEqual(store.getOutputState("tool-20"), { status: "ready", output: "v2-out-20" });
    await flush();
    assert.deepEqual(store.getOutputState("tool-5"), { status: "ready", output: "v3-out-5" });

    // Rollback from ordinal 15 drops ordinal 20 (including in-flight) while keeping ordinal 5 intact.
    holdOrdinal = 25;
    const rel25 = store.mountOutputs([makeOutputTarget(25)]);
    await flush();
    assert.equal(store.getOutputState("tool-25").status, "loading");

    store.onOrchestrationEvent({
      sequence: 31,
      eventId: "ev-31",
      occurredAt: 3100,
      commandId: null,
      type: "thread.rolledBack",
      payload: {
        threadId: "t1",
        fromTurnOrdinal: 2,
        fromOrdinal: 15,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: 0,
        rolledBackAt: 3100,
      },
    });
    assert.deepEqual(store.getOutputState("tool-5"), { status: "ready", output: "v3-out-5" });
    assert.equal(store.getOutputState("tool-20").status, "idle");
    assert.equal(store.getOutputState("tool-25").status, "idle");

    // Late response for rolled-back in-flight output is discarded.
    gate.resolve(makePage([makeToolItem(25, { output: "stale-25" })]));
    await flush();
    assert.equal(store.getOutputState("tool-25").status, "idle");

    // Stale pre-rollback release handle does not affect a newly mounted post-rollback target at same id.
    holdOrdinal = null;
    version = 4;
    const rel20Fresh = store.mountOutputs([makeOutputTarget(20, { turnId: "turn-2" })]);
    await flush();
    assert.deepEqual(store.getOutputState("tool-20"), { status: "ready", output: "v4-out-20" });
    rel20(true);
    rel25(true);
    assert.deepEqual(store.getOutputState("tool-20"), { status: "ready", output: "v4-out-20" });

    // onReset reloads currently demanded outputs.
    version = 5;
    store.onReset();
    assert.equal(store.loadedCount(), 0);
    await flush();
    assert.deepEqual(store.getOutputState("tool-5"), { status: "ready", output: "v5-out-5" });
    assert.deepEqual(store.getOutputState("tool-20"), { status: "ready", output: "v5-out-20" });

    // onClear drops loaded outputs, demands, and forbidden latch.
    store.setGlobalForbidden(true);
    assert.equal(store.getOutputState("tool-5").status, "error");
    store.onClear();
    assert.equal(store.getOutputState("tool-5").status, "idle");
    assert.equal(store.loadedCount(), 0);

    // Mounting while hidden then activating works cleanly; dispose silences everything.
    store.setActive(false);
    const relHidden = store.mountOutputs([makeOutputTarget(8)]);
    store.setActive(true);
    await flush();
    assert.deepEqual(store.getOutputState("tool-8"), { status: "ready", output: "v5-out-8" });

    rel5(true);
    rel20Fresh(true);
    relHidden(false);
    store.dispose();
    assert.equal(store.loadedCount(), 0);
    assert.equal(store.estimatedBytes(), 0);
    assert.equal(store.getOutputState("tool-8").status, "idle");
  });
});

describe("createHistoryWorkDetailStore chunk-output consistency and mid-batch pagination pruning", () => {
  test("keeps expanded interior output and its chunk consistent across 14 scrolled chunks under all pressures, and drops orphan outputs when budget forces eviction", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    assert.ok(chunks.length >= 16);
    // Chunk 0 covers ordinals [2..9], containing tool #6 (ordinal 6).
    assert.equal(chunks[0]!.startOrdinal <= 6 && 6 <= chunks[0]!.endOrdinal, true);

    for (const level of ["normal", "high", "critical"] as const) {
      const { fetchHistory } = makeMockFetcher(48);
      const store = createHistoryWorkDetailStore({
        threadId: "t1",
        getPressure: () => level,
        isForbiddenError: () => false,
        fetchHistory,
      });
      store.syncRows(rows, "fold-1");
      store.mountChunk(chunks[0]!);
      store.setViewableChunks([chunks[0]!.key], "fold-1");
      await flush();

      const releaseTool6 = store.mountOutputs([makeOutputTarget(6)]);
      await flush();
      assert.equal(store.getChunkState(chunks[0]!.key).status, "ready", level);
      assert.equal(store.getOutputState("tool-6").status, "ready", level);

      // Scroll away: preserve expanded intent via release(false) and scroll past 14 chunks.
      releaseTool6(false);
      store.unmountChunk(chunks[0]!.key);
      for (let i = 1; i <= 14; i++) {
        store.mountChunk(chunks[i]!);
        store.setViewableChunks([chunks[i]!.key], "fold-1");
        await flush();
        if (i >= 2) store.unmountChunk(chunks[i - 1]!.key);
      }

      // With 1 viewable chunk, budget still fits the viewable chunk + chunk0 + tool-6 in all three pressure levels.
      const chunk0State = store.getChunkState(chunks[0]!.key);
      const tool6State = store.getOutputState("tool-6");
      assert.equal(chunk0State.status, "ready", `${level}: chunk0 must stay ready alongside cached tool-6`);
      assert.equal(tool6State.status, "ready", `${level}: tool-6 must stay ready`);
      const revealIdx = findWorkRevealIndex(rows, "tool-6", (key) => {
        const s = store.getChunkState(key);
        return s.status === "ready" ? s.items : undefined;
      });
      assert.equal(revealIdx >= 0, true, `${level}: findWorkRevealIndex must locate tool-6`);
      assert.ok(store.loadedCount() <= historyWorkLimitsForPressure(level).maxChunks + 1, level);
      store.dispose();
    }

    // When budget truly leaves no room (critical maxChunks=2 with 2 viewable chunks), evicting chunk0 also
    // drops its un-demanded interior output, while keeping outer standalone/endpoint outputs and other folds intact.
    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "critical",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        const end = query.beforeOrdinal! - 1;
        const start = Math.max(1, end - query.limit + 1);
        return makePage(
          Array.from({ length: end - start + 1 }, (_, i) => {
            const ord = start + i;
            if (ord === 1005) return makeToolItem(ord, { id: "other-1005", turnId: "turn-other", output: "other-out" });
            return makeToolItem(ord, { output: "x".repeat(48) });
          }),
          { hasMore: start > 1 },
        );
      },
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();

    const relInterior = store.mountOutputs([makeOutputTarget(6)]);
    const relOuterEndpoint = store.mountOutputs([makeOutputTarget(1)]);
    const relOtherTurn = store.mountOutputs([makeOutputTarget(1005, { id: "other-1005", turnId: "turn-other" })]);
    await flush();
    relInterior(false);
    relOuterEndpoint(false);
    relOtherTurn(false);
    store.unmountChunk(chunks[0]!.key);

    // 2 viewable chunks fill critical maxChunks=2 -> chunk0 must be evicted together with un-demanded tool-6.
    store.mountChunk(chunks[13]!);
    store.mountChunk(chunks[14]!);
    store.setViewableChunks([chunks[13]!.key, chunks[14]!.key], "fold-1");
    await flush();

    assert.equal(store.getChunkState(chunks[0]!.key).status, "idle");
    assert.equal(store.getOutputState("tool-6").status, "idle");
    assert.equal(store.getOutputState("tool-1").status, "ready");
    assert.equal(store.getOutputState("other-1005").status, "ready");
    store.dispose();
  });

  test("releases orphaned interior output when virtual recycling evicts overscan chunk before release(false)", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    const { calls, fetchHistory } = makeMockFetcher(48);

    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "critical",
      isForbiddenError: () => false,
      fetchHistory,
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();

    const relInterior = store.mountOutputs([makeOutputTarget(6)]);
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "ready");
    assert.equal(store.getOutputState("tool-6").status, "ready");

    // chunk0 remains mounted as overscan while 2 new chunks become viewable (fills critical maxChunks=2).
    // Pass 4 evicts overscan chunk0 while tool-6 is still mounted (demanded).
    store.mountChunk(chunks[13]!);
    store.mountChunk(chunks[14]!);
    store.setViewableChunks([chunks[13]!.key, chunks[14]!.key], "fold-1");
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "idle");
    assert.equal(store.getOutputState("tool-6").status, "ready");

    // Now the recycled cell finishes unmounting and calls release(false): orphan tool-6 must be dropped too.
    const callsBeforeRelease = calls.length;
    relInterior(false);
    store.unmountChunk(chunks[0]!.key);
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "idle");
    assert.equal(store.getOutputState("tool-6").status, "idle");
    assert.equal(calls.length, callsBeforeRelease);
    store.dispose();
  });

  test("drops un-demanded interior outputs through syncRows and item.recorded without affecting outer, other-fold, or demanded outputs", async () => {
    const rows = build1000ToolRows();
    const chunks = rows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");
    const rowsWithoutChunk0 = rows.filter((row) => row.key !== chunks[0]!.key);
    const otherFoldRows = buildFoldRows("turn-other", 1101, 1150);
    const otherFoldChunks = otherFoldRows.filter((r): r is HistoryWorkChunkDescriptor => r.kind === "chunk");

    // 1. After scrolling 14 chunks with all mounts released, syncRows removing chunk0 (either partial rows or [])
    // releases chunk0 + interior tool-6 across all pressure levels with zero leftover bytes, while preserving
    // outer standalone/endpoint outputs, other folds, other turns, and still-demanded outputs.
    for (const level of ["normal", "high", "critical"] as const) {
      for (const mode of ["empty", "withoutFirst"] as const) {
        const store = createHistoryWorkDetailStore({
          threadId: "t1",
          getPressure: () => level,
          isForbiddenError: () => false,
          fetchHistory: async (query) => {
            const end = query.beforeOrdinal! - 1;
            const start = Math.max(1, end - query.limit + 1);
            return makePage(
              Array.from({ length: end - start + 1 }, (_, i) => {
                const ord = start + i;
                if (ord >= 1100) {
                  return makeToolItem(ord, { turnId: "turn-other", output: "y".repeat(48) });
                }
                return makeToolItem(ord, { output: "x".repeat(2000) });
              }),
              { hasMore: start > 1 },
            );
          },
        });
        store.syncRows(rows, "fold-1");
        store.mountChunk(chunks[0]!);
        store.setViewableChunks([chunks[0]!.key], "fold-1");
        await flush();

        const relTool6 = store.mountOutputs([makeOutputTarget(6)]);
        await flush();
        relTool6(false);
        store.unmountChunk(chunks[0]!.key);

        for (let i = 1; i <= 14; i++) {
          store.mountChunk(chunks[i]!);
          store.setViewableChunks([chunks[i]!.key], "fold-1");
          await flush();
          store.unmountChunk(chunks[i]!.key);
        }

        // All fold-1 mounts are released; chunk0 and tool-6 are both ready.
        assert.equal(store.getChunkState(chunks[0]!.key).status, "ready", `${level}/${mode}`);
        assert.equal(store.getOutputState("tool-6").status, "ready", `${level}/${mode}`);

        // Also hold an outer endpoint, an other-fold output, and a still-demanded interior output (tool-7).
        const relOuter = store.mountOutputs([makeOutputTarget(1)]);
        const relOtherFold = store.mountOutputs([makeOutputTarget(1105, { turnId: "turn-other" })]);
        store.syncRows(otherFoldRows, "fold-other");
        store.mountChunk(otherFoldChunks[0]!);
        store.setViewableChunks([otherFoldChunks[0]!.key], "fold-other");
        const relDemanded = store.mountOutputs([makeOutputTarget(7)]);
        await flush();
        relOuter(false);
        relOtherFold(false);
        store.unmountChunk(otherFoldChunks[0]!.key);

        // Removing chunk0 via syncRows must immediately drop un-demanded tool-6 without touching outer/other/demanded.
        store.syncRows(mode === "empty" ? [] : rowsWithoutChunk0, "fold-1");
        assert.equal(store.getChunkState(chunks[0]!.key).status, "idle", `${level}/${mode}`);
        assert.equal(store.getOutputState("tool-6").status, "idle", `${level}/${mode}`);
        assert.equal(store.getOutputState("tool-1").status, "ready", `${level}/${mode}`);
        assert.equal(store.getOutputState("tool-1105").status, "ready", `${level}/${mode}`);
        assert.equal(store.getChunkState(otherFoldChunks[0]!.key).status, "ready", `${level}/${mode}`);
        assert.equal(store.getOutputState("tool-7").status, "ready", `${level}/${mode}`);

        // Once the still-demanded interior tool-7 calls release(false), it is also cleaned up (owningChunkDropped).
        relDemanded(false);
        assert.equal(store.getOutputState("tool-7").status, "idle", `${level}/${mode}`);

        // Dropping remaining outer/other-fold entries leaves 0 entries and 0 bytes (no leaked interior outputs).
        store.releaseFold("fold-other", true);
        store.mountOutputs([makeOutputTarget(1)])(true);
        if (mode === "withoutFirst") store.syncRows([], "fold-1");
        assert.equal(store.getOutputState("tool-6").status, "idle", `${level}/${mode}`);
        assert.equal(store.getOutputState("tool-7").status, "idle", `${level}/${mode}`);
        assert.equal(store.getOutputState("tool-1105").status, "idle", `${level}/${mode}`);
        assert.equal(store.loadedCount(), 0, `${level}/${mode}`);
        assert.equal(store.estimatedBytes(), 0, `${level}/${mode}`);
        store.dispose();
      }
    }

    // 2. item.recorded invalidating an unmounted chunk also releases its un-demanded interior output,
    // while a still-demanded output survives and stays retained when the chunk reloads.
    const { fetchHistory } = makeMockFetcher(64);
    const store = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory,
    });
    store.syncRows(rows, "fold-1");
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();

    const relTool6 = store.mountOutputs([makeOutputTarget(6)]);
    const relTool7 = store.mountOutputs([makeOutputTarget(7)]);
    await flush();
    relTool6(false);
    store.unmountChunk(chunks[0]!.key);

    // Unmounted chunk0 invalidated by item.recorded on sibling ordinal 8 drops un-demanded tool-6.
    store.onOrchestrationEvent({
      sequence: 40,
      eventId: "ev-40",
      occurredAt: 4000,
      commandId: null,
      type: "item.recorded",
      payload: { item: makeToolItem(8) },
    });
    assert.equal(store.getChunkState(chunks[0]!.key).status, "idle");
    assert.equal(store.getOutputState("tool-6").status, "idle");
    assert.equal(store.getOutputState("tool-7").status, "ready");

    // Reloading chunk0 resets owningChunkDropped on tool-7 so a later release(false) retains tool-7 alongside chunk0.
    store.mountChunk(chunks[0]!);
    store.setViewableChunks([chunks[0]!.key], "fold-1");
    await flush();
    assert.equal(store.getChunkState(chunks[0]!.key).status, "ready");
    relTool7(false);
    assert.equal(store.getOutputState("tool-7").status, "ready");
    store.dispose();
  });

  test("prunes collapsed targets before subsequent truncated full-output pages and regroups remaining demands on holes", async () => {
    // Case A: [3, 4, 5, 6], collapse 3 while Page 1 returns [5, 6] -> Page 2 must request only [4] (not [3, 4]).
    const queriesA: ThreadHistoryQuery[] = [];
    const gateA = deferred<ThreadHistory>();
    let pageCallsA = 0;
    const storeA = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        queriesA.push(query);
        pageCallsA++;
        if (pageCallsA === 1) return gateA.promise;
        const end = query.beforeOrdinal! - 1;
        const start = end - query.limit + 1;
        return makePage(
          Array.from({ length: query.limit }, (_, i) => makeToolItem(start + i, { output: `full-${start + i}` })),
          { hasMore: start > 1 },
        );
      },
    });
    const rel3 = storeA.mountOutputs([makeOutputTarget(3)]);
    const rel456 = storeA.mountOutputs([makeOutputTarget(4), makeOutputTarget(5), makeOutputTarget(6)]);
    await flush();
    assert.deepEqual(queriesA, [{ threadId: "t1", beforeOrdinal: 7, limit: 4, toolOutput: "full" }]);

    // Collapse 3 while Page 1 is in-flight, then Host returns truncated [5, 6].
    rel3(true);
    gateA.resolve(
      makePage([makeToolItem(5, { output: "full-5" }), makeToolItem(6, { output: "full-6" })], { hasMore: true }),
    );
    await flush();

    assert.deepEqual(queriesA, [
      { threadId: "t1", beforeOrdinal: 7, limit: 4, toolOutput: "full" },
      { threadId: "t1", beforeOrdinal: 5, limit: 1, toolOutput: "full" },
    ]);
    assert.equal(storeA.getOutputState("tool-3").status, "idle");
    assert.deepEqual(storeA.getOutputState("tool-4"), { status: "ready", output: "full-4" });
    assert.deepEqual(storeA.getOutputState("tool-5"), { status: "ready", output: "full-5" });
    assert.deepEqual(storeA.getOutputState("tool-6"), { status: "ready", output: "full-6" });
    rel456(true);
    storeA.dispose();

    // Case B: [3, 4, 5, 6], collapse both 3 and 4 while Page 1 returns [5, 6] -> 0 follow-up RPCs, 5/6 committed.
    const queriesB: ThreadHistoryQuery[] = [];
    const gateB = deferred<ThreadHistory>();
    const storeB = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        queriesB.push(query);
        return gateB.promise;
      },
    });
    const rel34 = storeB.mountOutputs([makeOutputTarget(3), makeOutputTarget(4)]);
    const rel56 = storeB.mountOutputs([makeOutputTarget(5), makeOutputTarget(6)]);
    await flush();
    rel34(true);
    gateB.resolve(
      makePage([makeToolItem(5, { output: "full-5" }), makeToolItem(6, { output: "full-6" })], { hasMore: true }),
    );
    await flush();
    assert.equal(queriesB.length, 1);
    assert.equal(storeB.getOutputState("tool-3").status, "idle");
    assert.equal(storeB.getOutputState("tool-4").status, "idle");
    assert.deepEqual(storeB.getOutputState("tool-5"), { status: "ready", output: "full-5" });
    assert.deepEqual(storeB.getOutputState("tool-6"), { status: "ready", output: "full-6" });
    rel56(true);
    storeB.dispose();

    // Case C: [2, 3, 4, 5, 6], collapse 4 (hole at cursorEnd) while Page 1 returns [5, 6] -> commits 5/6
    // immediately and regroups remaining [2, 3] via existing scheduler without ever fetching 4 or re-fetching 5/6.
    const queriesC: ThreadHistoryQuery[] = [];
    const gateC = deferred<ThreadHistory>();
    let pageCallsC = 0;
    const storeC = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        queriesC.push(query);
        pageCallsC++;
        if (pageCallsC === 1) return gateC.promise;
        const end = query.beforeOrdinal! - 1;
        const start = end - query.limit + 1;
        return makePage(
          Array.from({ length: query.limit }, (_, i) => makeToolItem(start + i, { output: `full-${start + i}` })),
          { hasMore: start > 1 },
        );
      },
    });
    const rel23 = storeC.mountOutputs([makeOutputTarget(2), makeOutputTarget(3)]);
    const rel4 = storeC.mountOutputs([makeOutputTarget(4)]);
    const rel56c = storeC.mountOutputs([makeOutputTarget(5), makeOutputTarget(6)]);
    await flush();
    rel4(true);
    gateC.resolve(
      makePage([makeToolItem(5, { output: "full-5" }), makeToolItem(6, { output: "full-6" })], { hasMore: true }),
    );
    await flush();

    assert.deepEqual(queriesC, [
      { threadId: "t1", beforeOrdinal: 7, limit: 5, toolOutput: "full" },
      { threadId: "t1", beforeOrdinal: 4, limit: 2, toolOutput: "full" },
    ]);
    assert.deepEqual(storeC.getOutputState("tool-2"), { status: "ready", output: "full-2" });
    assert.deepEqual(storeC.getOutputState("tool-3"), { status: "ready", output: "full-3" });
    assert.equal(storeC.getOutputState("tool-4").status, "idle");
    assert.deepEqual(storeC.getOutputState("tool-5"), { status: "ready", output: "full-5" });
    assert.deepEqual(storeC.getOutputState("tool-6"), { status: "ready", output: "full-6" });
    rel23(true);
    rel56c(true);
    storeC.dispose();

    // Case D: [2, 3, 4, 5, 6], collapse middle 3 while Page 1 returns [5, 6] -> commits 5/6 immediately and
    // regroups remaining [2] and [4] separately without ever requesting 3 or re-requesting 5/6.
    const queriesD: ThreadHistoryQuery[] = [];
    const gateD = deferred<ThreadHistory>();
    let pageCallsD = 0;
    const storeD = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: async (query) => {
        queriesD.push(query);
        pageCallsD++;
        if (pageCallsD === 1) return gateD.promise;
        const end = query.beforeOrdinal! - 1;
        const start = end - query.limit + 1;
        return makePage(
          Array.from({ length: query.limit }, (_, i) => makeToolItem(start + i, { output: `full-${start + i}` })),
          { hasMore: start > 1 },
        );
      },
    });
    const rel2 = storeD.mountOutputs([makeOutputTarget(2)]);
    const rel3d = storeD.mountOutputs([makeOutputTarget(3)]);
    const rel456d = storeD.mountOutputs([makeOutputTarget(4), makeOutputTarget(5), makeOutputTarget(6)]);
    await flush();
    rel3d(true);
    gateD.resolve(
      makePage([makeToolItem(5, { output: "full-5" }), makeToolItem(6, { output: "full-6" })], { hasMore: true }),
    );
    await flush();

    assert.equal(queriesD.length, 3);
    for (const q of queriesD.slice(1)) {
      const end = q.beforeOrdinal! - 1;
      const start = end - q.limit + 1;
      assert.equal(start <= 3 && 3 <= end, false, `must not request collapsed ordinal 3: ${JSON.stringify(q)}`);
      assert.equal(end >= 5, false, `must not re-request already received 5/6: ${JSON.stringify(q)}`);
    }
    assert.deepEqual(storeD.getOutputState("tool-2"), { status: "ready", output: "full-2" });
    assert.equal(storeD.getOutputState("tool-3").status, "idle");
    assert.deepEqual(storeD.getOutputState("tool-4"), { status: "ready", output: "full-4" });
    assert.deepEqual(storeD.getOutputState("tool-5"), { status: "ready", output: "full-5" });
    assert.deepEqual(storeD.getOutputState("tool-6"), { status: "ready", output: "full-6" });
    rel2(true);
    rel456d(true);
    storeD.dispose();

    // Case E: [3, 4, 5, 6], collapse 3 while Page 1 returns [5, 6] with hasMore: false -> still stalls for active 4.
    const gateE = deferred<ThreadHistory>();
    const storeE = createHistoryWorkDetailStore({
      threadId: "t1",
      getPressure: () => "normal",
      isForbiddenError: () => false,
      fetchHistory: () => gateE.promise,
    });
    const rel3e = storeE.mountOutputs([makeOutputTarget(3)]);
    const rel456e = storeE.mountOutputs([makeOutputTarget(4), makeOutputTarget(5), makeOutputTarget(6)]);
    await flush();
    rel3e(true);
    gateE.resolve(
      makePage([makeToolItem(5, { output: "full-5" }), makeToolItem(6, { output: "full-6" })], { hasMore: false }),
    );
    await flush();
    assert.equal(storeE.getOutputState("tool-3").status, "idle");
    const err4 = storeE.getOutputState("tool-4");
    assert.equal(err4.status, "error");
    assert.equal(err4.error, STALLED_HISTORY);
    rel456e(true);
    storeE.dispose();
  });
});
