import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, describe, test } from "node:test";
import type { ContentBlockEnvelope, Item, Turn } from "@suco/protocol";
import { fingerprintUiFenceBody, isValidPrecompiledUiEntry } from "@suco/shared";
import { HISTORY_PAGE_BYTES, type HistoryPagePayload } from "../api/historyPage.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { startHost } from "../host.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { newSecret, TestSocket } from "../testing/hostClient.ts";
import {
  createHostUiPrecompileCache,
  enrichAssistantItemWithPrecompiledUi,
  enrichThreadHistoryWithPrecompiledUi,
  HOST_UI_MIN_USEFUL_BUDGET_BYTES,
  mayContainNativeUiBlocks,
} from "./compiler.ts";

const quiet = () => {};
const randomBase = () => 50000 + Math.floor(Math.random() * 2000);

function makeAssistantItem(
  id: string,
  ordinal: number,
  text: string,
  blocks?: ContentBlockEnvelope[],
): Extract<Item, { kind: "assistant_message" }> {
  return {
    id,
    threadId: "t-ui",
    turnId: `turn-${ordinal}`,
    ordinal,
    kind: "assistant_message",
    text,
    ...(blocks ? { blocks } : {}),
    createdAt: ordinal * 1000,
    updatedAt: ordinal * 1000,
  };
}

function makeTurn(id: string, ordinal: number): Turn {
  return {
    id,
    threadId: "t-ui",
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
    completedAt: ordinal * 1000 + 200,
    error: null,
    usage: null,
    handoff: null,
    interruptRequestedAt: null,
    undoneAt: null,
    guest: null,
    checklist: null,
  };
}

const AMDAHL_FENCE = [
  "性能估算如下：",
  "```suco-ui",
  JSON.stringify({
    title: "Amdahl 加速估算",
    fallbackText: "Amdahl 降级文本",
    initialState: { duration: 1200, parallel: 0.4, cores: 3 },
    computed: {
      speedup: "1 / ((1 - parallel) + parallel / cores)",
      optimized: "duration / speedup",
      savedPct: "(duration - optimized) / duration",
    },
    root: {
      type: "stack",
      children: [
        {
          type: "metric",
          label: "优化后耗时",
          value: "{{fixed(optimized, 0)}} ms",
          delta: "-{{percent((duration - optimized) / duration, 1)}}",
          tone: "positive",
        },
        {
          type: "callout",
          tone: "info",
          text: "加速比 {{fixed(speedup, 2)}}x",
          visibleWhen: { expr: "speedup > 1.2" },
        },
      ],
    },
  }),
  "```",
].join("\n");

describe("Host UI precompilation pipeline", () => {
  test("skips plain text, regular code fences, user messages, and non-suco.ui v1 blocks in O(1) without caching", () => {
    const cache = createHostUiPrecompileCache();

    const plainText = makeAssistantItem("i-plain", 1, "普通回复没有任何 UI 块");
    const tsCode = makeAssistantItem("i-code", 2, "```ts\nconst x = 1;\n```");
    const unknownBlock = makeAssistantItem("i-other", 3, "看地图", [
      { type: "acme.map", version: 1, payload: { lat: 39.9 }, fallbackText: "Beijing" },
      { type: "suco.ui", version: 2, payload: { v: 2 }, fallbackText: "Future UI" },
    ]);
    const userItem: Item = {
      id: "u-1",
      threadId: "t-ui",
      turnId: "turn-1",
      ordinal: 1,
      kind: "user_message",
      text: AMDAHL_FENCE,
      resources: [],
      origin: "user",
      taskId: null,
      references: [],
      createdAt: 1000,
      updatedAt: 1000,
    };

    assert.equal(mayContainNativeUiBlocks(plainText.text, plainText.blocks), false);
    assert.equal(mayContainNativeUiBlocks(tsCode.text, tsCode.blocks), false);
    assert.equal(mayContainNativeUiBlocks(unknownBlock.text, unknownBlock.blocks), false);

    assert.equal(enrichAssistantItemWithPrecompiledUi(plainText, undefined, { cache }), plainText);
    assert.equal(enrichAssistantItemWithPrecompiledUi(tsCode, undefined, { cache }), tsCode);
    assert.equal(enrichAssistantItemWithPrecompiledUi(unknownBlock, undefined, { cache }), unknownBlock);
    assert.equal(enrichAssistantItemWithPrecompiledUi(userItem, undefined, { cache }), userItem);
    assert.equal(cache.size(), 0);

    const plainHistory: HistoryPagePayload = {
      threadId: "t-ui",
      turns: [makeTurn("turn-1", 1)],
      items: [userItem, plainText, tsCode, unknownBlock],
      requests: [],
      hasMore: false,
    };
    assert.equal(enrichThreadHistoryWithPrecompiledUi(plainHistory, HISTORY_PAGE_BYTES, { cache }), plainHistory);
    assert.equal(cache.size(), 0);
  });

  test("enriches UI items immutably, hits bounded LRU cache, and evicts by maxEntries and maxBytes", () => {
    const cache = createHostUiPrecompileCache({ maxEntries: 2, maxBytes: 128 * 1024 });
    const item = makeAssistantItem("i-1", 1, AMDAHL_FENCE);
    const enriched1 = enrichAssistantItemWithPrecompiledUi(item, undefined, { cache });

    // Source object is never mutated.
    assert.equal(item.precompiledUi, undefined);
    assert.notEqual(enriched1, item);
    assert.equal(enriched1.precompiledUi?.length, 1);
    assert.equal(isValidPrecompiledUiEntry(enriched1.precompiledUi![0]), true);
    assert.equal(cache.size(), 1);
    assert.ok(cache.estimatedBytes() > 0);

    // Same content hits cache (size stays 1).
    const item2 = makeAssistantItem("i-2", 2, AMDAHL_FENCE);
    const enriched2 = enrichAssistantItemWithPrecompiledUi(item2, undefined, { cache });
    assert.equal(cache.size(), 1);
    assert.deepEqual(enriched2.precompiledUi, enriched1.precompiledUi);

    // Adding 2 more distinct UI blocks evicts the oldest (maxEntries = 2).
    const makeDistinct = (n: number) =>
      makeAssistantItem(
        `i-d-${n}`,
        n + 10,
        `\`\`\`suco-ui\n${JSON.stringify({ root: { type: "text", content: `Card ${n}` } })}\n\`\`\``,
      );
    enrichAssistantItemWithPrecompiledUi(makeDistinct(1), undefined, { cache });
    assert.equal(cache.size(), 2);
    enrichAssistantItemWithPrecompiledUi(makeDistinct(2), undefined, { cache });
    assert.equal(cache.size(), 2);

    // Byte-cap eviction: tight maxBytes keeps totalBytes <= maxBytes.
    const tightCache = createHostUiPrecompileCache({ maxEntries: 10, maxBytes: 4096, maxEntryBytes: 4096 });
    for (let i = 0; i < 6; i++) {
      enrichAssistantItemWithPrecompiledUi(makeDistinct(i + 20), undefined, { cache: tightCache });
      assert.ok(tightCache.estimatedBytes() <= 4096);
    }
  });

  test("enforces per-item and history-page byte budgets without overflowing, early-exits below min threshold (M5), and detaches SlicedString on long Markdown + short invalid fence (M4)", () => {
    const earlyCache = createHostUiPrecompileCache();
    const older = makeAssistantItem("i-old", 1, AMDAHL_FENCE);
    const newer = makeAssistantItem("i-new", 2, AMDAHL_FENCE);

    // M5: Budget below HOST_UI_MIN_USEFUL_BUDGET_BYTES (128) early-returns WITHOUT compiling or caching.
    assert.equal(HOST_UI_MIN_USEFUL_BUDGET_BYTES, 128);
    const tooTight = enrichAssistantItemWithPrecompiledUi(older, HOST_UI_MIN_USEFUL_BUDGET_BYTES - 1, {
      cache: earlyCache,
    });
    assert.equal(tooTight, older);
    assert.equal(tooTight.precompiledUi, undefined);
    assert.equal(earlyCache.size(), 0);

    // M4: Long Markdown prefix + short invalid fence stores compact detached failure strings with matching rawHash.
    const longPrefix = "长前言内容 ".repeat(20_000);
    const invalidBody = "{broken json";
    const longMsg = makeAssistantItem("i-long-bad", 3, `${longPrefix}\n\`\`\`suco-ui\n${invalidBody}\n\`\`\``);
    const detachCache = createHostUiPrecompileCache();
    const enrichedBad = enrichAssistantItemWithPrecompiledUi(longMsg, undefined, { cache: detachCache });
    assert.equal(enrichedBad.precompiledUi?.length, 1);
    const badEntry = enrichedBad.precompiledUi![0]!;
    assert.equal(badEntry.rawHash, fingerprintUiFenceBody(invalidBody));
    assert.equal(isValidPrecompiledUiEntry(badEntry), true);
    assert.deepEqual(badEntry.result, { ok: false, reason: "invalid_json", fallbackText: invalidBody });
    assert.ok(detachCache.estimatedBytes() < 2048, "cached failure entry must not retain 120KB prefix footprint");

    const cache = createHostUiPrecompileCache();
    const history: HistoryPagePayload = {
      threadId: "t-ui",
      turns: [makeTurn("turn-1", 1), makeTurn("turn-2", 2)],
      items: [older, newer],
      requests: [],
      hasMore: false,
    };

    const baseBytes = Buffer.byteLength(JSON.stringify(history));
    const singleWireOverhead = cache.getOrCompile(AMDAHL_FENCE).wireBytes;
    assert.ok(singleWireOverhead > 100);

    // Budget fits exactly ONE precompiledUi payload -> newest item gets it, older item gracefully omits it!
    const oneFitsBudget = baseBytes + singleWireOverhead + 8;
    const partial = enrichThreadHistoryWithPrecompiledUi(history, oneFitsBudget, { cache });
    assert.ok(Buffer.byteLength(JSON.stringify(partial)) <= oneFitsBudget);
    assert.equal(history.items[0]!.kind === "assistant_message" && history.items[0]!.precompiledUi, undefined);
    assert.equal(history.items[1]!.kind === "assistant_message" && history.items[1]!.precompiledUi, undefined);

    const olderOut = partial.items[0]!;
    const newerOut = partial.items[1]!;
    assert.equal(olderOut.kind === "assistant_message" && olderOut.precompiledUi, undefined);
    assert.equal(newerOut.kind === "assistant_message" && newerOut.precompiledUi?.length, 1);

    // Generous budget enriches both items within budget.
    const full = enrichThreadHistoryWithPrecompiledUi(history, HISTORY_PAGE_BYTES, { cache });
    assert.ok(Buffer.byteLength(JSON.stringify(full)) <= HISTORY_PAGE_BYTES);
    assert.equal(full.items[0]!.kind === "assistant_message" && full.items[0]!.precompiledUi?.length, 1);
    assert.equal(full.items[1]!.kind === "assistant_message" && full.items[1]!.precompiledUi?.length, 1);
  });

  test("Host integration: injects transient precompiledUi on ws item.recorded & thread.history, supports computed search, and never persists to SQLite", async () => {
    const secret = newSecret();
    const scratchRoot = makeTempDir("suco-ui-host-");
    const adapter = new FakeAdapter({ provider: "codex" });
    const host = await startHost({
      secret,
      databasePath: ":memory:",
      portBase: randomBase(),
      log: quiet,
      adapters: () => [adapter],
      quotaIntervalMs: 0,
      scratchRoot,
    });
    after(async () => {
      await host.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    });
    await host.providers.refresh("codex");

    const socket = await TestSocket.open(host.port, secret);
    await socket.snapshot();

    const codexThread = {
      ...THREAD_DEFAULTS,
      model: { ...THREAD_DEFAULTS.model, provider: "codex" as const },
    };
    await socket.request("orchestration.dispatch", {
      commandId: "cmd-ui-1",
      command: { type: "thread.create", threadId: "t-genui", projectId: null, title: "GenUI", ...codexThread },
    });
    await socket.request("orchestration.dispatch", {
      commandId: "cmd-ui-2",
      command: { type: "thread.sendMessage", threadId: "t-genui", messageId: "m-user-1", text: "给我看 Amdahl 估算" },
    });
    await host.sessions.idle();
    socket.drain();

    // Emit assistant reply containing a computed suco-ui block.
    adapter.sessions[0]!.reply(AMDAHL_FENCE);
    await host.sessions.idle();

    // 1. Live WebSocket `item.recorded` event carries valid precompiledUi!
    let liveAssistant: Extract<Item, { kind: "assistant_message" }> | undefined;
    for (let i = 0; i < 10 && !liveAssistant; i++) {
      const msg = await socket.next();
      if (msg.type !== "eventBatch") continue;
      for (const ev of msg.events) {
        const typed = ev as { type?: string; payload?: { item?: Item } };
        if (typed.type === "item.recorded" && typed.payload?.item?.kind === "assistant_message") {
          liveAssistant = typed.payload.item;
          break;
        }
      }
    }
    assert.ok(liveAssistant, "expected live item.recorded for assistant_message");
    assert.equal(liveAssistant.precompiledUi?.length, 1);
    assert.equal(isValidPrecompiledUiEntry(liveAssistant.precompiledUi![0]), true);

    // 2. `thread.history` RPC response carries valid precompiledUi!
    const historyResp = await socket.request("thread.history", {
      threadId: "t-genui",
      beforeOrdinal: null,
      limit: 10,
    });
    assert.equal(historyResp.type, "response");
    if (historyResp.type !== "response") return;
    const page = historyResp.result as HistoryPagePayload;
    const histAssistant = page.items.find(
      (it): it is Extract<Item, { kind: "assistant_message" }> => it.kind === "assistant_message",
    );
    assert.ok(histAssistant);
    assert.equal(histAssistant.precompiledUi?.length, 1);
    assert.equal(isValidPrecompiledUiEntry(histAssistant.precompiledUi![0]), true);

    // 3. `thread.search` (⌘F) finds initial computed results ("880 ms" and "26.7%")!
    for (const query of ["880 ms", "26.7%"]) {
      const searchResp = await socket.request("thread.search", { threadId: "t-genui", query });
      assert.equal(searchResp.type, "response");
      if (searchResp.type === "response") {
        const res = searchResp.result as { hits: Array<{ snippet: string }> };
        assert.equal(res.hits.length, 1, `expected thread.search hit for computed query ${query}`);
        assert.equal(res.hits[0]!.snippet.includes(query), true);
      }
    }

    // 4. SQLite `items` and `events` tables must NEVER contain `precompiledUi` — even if an internal `item.record`
    // command attempts to supply `precompiledUi` directly (M7: stripped by PersistedAssistantMessageContent + projector).
    const activeTurnId = page.turns[0]!.id;
    host.orchestrator.dispatch({
      commandId: "suco:test:record-with-precompiled",
      command: {
        type: "item.record",
        threadId: "t-genui",
        turnId: activeTurnId,
        itemId: "i-forced-precompiled",
        content: {
          kind: "assistant_message",
          text: AMDAHL_FENCE,
          precompiledUi: histAssistant.precompiledUi,
        } as unknown as Extract<Item, { kind: "assistant_message" }>,
      },
    });

    const itemRows = host.db.prepare("SELECT content FROM items WHERE thread_id = ?").all("t-genui") as Array<{
      content: string;
    }>;
    assert.ok(itemRows.length >= 3);
    for (const row of itemRows) {
      assert.equal(row.content.includes("precompiledUi"), false, "items.content must never persist precompiledUi");
    }
    const eventRows = host.db.prepare("SELECT payload FROM events WHERE type = 'item.recorded'").all() as Array<{
      payload: string;
    }>;
    assert.ok(eventRows.length >= 2);
    for (const row of eventRows) {
      assert.equal(row.payload.includes("precompiledUi"), false, "events.payload must never persist precompiledUi");
    }

    socket.close();
  });

  test("Stage 2.1: precompiles flowchart layout coordinates, extended charts, L2 styles, and buttons cleanly with wire guard parity", () => {
    const cache = createHostUiPrecompileCache();
    const stage2Fence = [
      "架构与进度如下：",
      "```suco-ui",
      JSON.stringify({
        title: "架构与控制面板",
        initialState: { hue: 200, cores: 4 },
        computed: { pct: "cores * 10" },
        root: {
          type: "stack",
          children: [
            {
              type: "box",
              style: { background: { expr: "hsl(hue, 70, 50)" }, radius: "md", height: 48 },
              children: [],
            },
            { type: "progress", label: "利用率", value: { expr: "pct" }, max: 100 },
            {
              type: "flowchart",
              title: "消息流",
              direction: "LR",
              nodes: [
                { id: "in", label: "输入" },
                { id: "proc", label: "预编译", subtitle: "Host" },
                { id: "out", label: "渲染" },
              ],
              edges: [
                { from: "in", to: "proc", label: "JSON" },
                { from: "proc", to: "out", label: "IR" },
                { from: "out", to: "in", label: "交互", dashed: true },
              ],
            },
          ],
        },
      }),
      "```",
    ].join("\n");

    const item = makeAssistantItem("i-stage2", 1, stage2Fence);
    const enriched = enrichAssistantItemWithPrecompiledUi(item, undefined, { cache });
    assert.equal(enriched.precompiledUi?.length, 1);
    const roundTripped = JSON.parse(JSON.stringify(enriched.precompiledUi![0])) as unknown;
    assert.equal(isValidPrecompiledUiEntry(roundTripped), true);
    if (!isValidPrecompiledUiEntry(roundTripped)) return;
    assert.equal(roundTripped.result.ok, true);
    if (roundTripped.result.ok) {
      assert.ok(roundTripped.result.searchText.includes("消息流"));
      assert.ok(roundTripped.result.searchText.includes("预编译"));
      assert.ok(roundTripped.result.searchText.includes("交互"));
      const root = roundTripped.result.doc.root;
      assert.equal(root.type, "stack");
      const flow = root.children[2]!;
      assert.equal(flow.type, "flowchart");
      assert.equal(flow.layout.nodes.length, 3);
      assert.equal(flow.layout.edges[2]!.isBackEdge, true);
    }
  });
});
