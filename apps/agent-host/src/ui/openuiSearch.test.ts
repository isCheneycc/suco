import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { describe, test } from "node:test";
import {
  isOpenUiSearchEntry,
  type ContentBlockEnvelope,
  type Item,
  type OpenUiSearchEntry,
  type Turn,
} from "@suco/protocol";
import { fingerprintOpenUiFenceBody } from "@suco/shared";
import { HISTORY_PAGE_BYTES, type HistoryPagePayload } from "../api/historyPage.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { startHost } from "../host.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { newSecret, TestSocket } from "../testing/hostClient.ts";
import {
  boundOpenUiSearchWireBudget,
  createOpenUiSearchCache,
  enrichAssistantItemWithOpenUiSearch,
  fitHistoryPageWithOpenUiSearch,
  mayContainOpenUiFences,
  measureOpenUiSearchWireBytes,
  OPENUI_SEARCH_MAX_MESSAGE_WIRE_BYTES,
  OPENUI_SEARCH_MIN_USEFUL_BUDGET_BYTES,
} from "./openuiSearch.ts";

function makeAssistantItem(
  id: string,
  ordinal: number,
  text: string,
  blocks?: ContentBlockEnvelope[],
): Extract<Item, { kind: "assistant_message" }> {
  return {
    id,
    threadId: "t-openui-search",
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
    threadId: "t-openui-search",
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

const SAMPLE_OPENUI_BODY = 'root = Col([Text("值班表"), SubmitButton("确认", "go", "确认")])';
const SAMPLE_OPENUI_HASH = "f:1o:cd874bf88a70f360";
const SAMPLE_LEGACY_FENCE =
  '~~~suco-ui\n{"version":1,"fallbackText":"旧摘要","root":{"type":"text","content":"旧正文"}}\n~~~';
const SAMPLE_OPENUI_FENCE = `~~~openui\n${SAMPLE_OPENUI_BODY}\n~~~`;
const SAMPLE_MERMAID_FENCE = "~~~mermaid\nflowchart LR\nA[登记] --> B[提交]\n~~~";
const SAMPLE_FUTURE_BLOCKS: ContentBlockEnvelope[] = [
  { type: "future.block", version: 5, payload: {}, fallbackText: "未知结构摘要" },
];

const BASELINE_SAMPLES: ReadonlyArray<{
  readonly name: string;
  readonly text: string;
  readonly expectedSearch: readonly OpenUiSearchEntry[];
}> = [
  {
    name: "plain",
    text: `${SAMPLE_OPENUI_FENCE}\n\n${SAMPLE_OPENUI_FENCE}`,
    expectedSearch: [
      { index: 0, rawHash: SAMPLE_OPENUI_HASH, text: "值班表\n确认" },
      { index: 1, rawHash: SAMPLE_OPENUI_HASH, text: "值班表\n确认" },
    ],
  },
  {
    name: "mixed",
    text: `${SAMPLE_OPENUI_FENCE}\n\n${SAMPLE_MERMAID_FENCE}\n\n${SAMPLE_OPENUI_FENCE}`,
    expectedSearch: [
      { index: 0, rawHash: SAMPLE_OPENUI_HASH, text: "值班表\n确认" },
      { index: 1, rawHash: SAMPLE_OPENUI_HASH, text: "值班表\n确认" },
    ],
  },
  {
    name: "overflow",
    text: [
      SAMPLE_LEGACY_FENCE,
      SAMPLE_LEGACY_FENCE,
      SAMPLE_LEGACY_FENCE,
      SAMPLE_LEGACY_FENCE,
      SAMPLE_OPENUI_FENCE,
    ].join("\n\n"),
    expectedSearch: [],
  },
  {
    name: "unknown",
    text: [
      SAMPLE_LEGACY_FENCE,
      SAMPLE_LEGACY_FENCE,
      "~~~openui v2\nroot = Text(1)\n~~~",
      SAMPLE_LEGACY_FENCE,
      SAMPLE_OPENUI_FENCE,
    ].join("\n\n"),
    expectedSearch: [],
  },
  {
    name: "open",
    text: `~~~openui\n${SAMPLE_OPENUI_BODY}`,
    expectedSearch: [{ index: 0, rawHash: SAMPLE_OPENUI_HASH, text: "值班表\n确认" }],
  },
  {
    name: "legacy",
    text: SAMPLE_LEGACY_FENCE,
    expectedSearch: [],
  },
  {
    name: "footnote",
    text: `内容[^1]\n\n[^1]: 说明\n\n    ~~~openui\n    ${SAMPLE_OPENUI_BODY}\n    ~~~`,
    expectedSearch: [],
  },
];

describe("Standalone Host OpenUI search projection, cache, and transport pagination", () => {
  test("matches all 7 mixed-budget baseline samples independently of legacy precompilation", () => {
    const cache = createOpenUiSearchCache();
    for (let i = 0; i < BASELINE_SAMPLES.length; i++) {
      const sample = BASELINE_SAMPLES[i]!;
      const item = makeAssistantItem(`i-${sample.name}`, i + 1, sample.text, SAMPLE_FUTURE_BLOCKS);
      const enriched = enrichAssistantItemWithOpenUiSearch(item, undefined, { cache });

      assert.equal(item.openUiSearch, undefined, `${sample.name}: source item must not be mutated`);
      assert.equal(
        "precompiledUi" in enriched,
        false,
        `${sample.name}: standalone search must not attach precompiledUi`,
      );

      const actualSearch = enriched.openUiSearch ?? [];
      assert.deepEqual(actualSearch, sample.expectedSearch, `${sample.name}: openUiSearch mismatch`);
      for (const entry of actualSearch) {
        assert.equal(isOpenUiSearchEntry(entry), true);
      }

      const rawPage: HistoryPagePayload = {
        threadId: "t-openui-search",
        turns: [makeTurn(`turn-${i + 1}`, i + 1)],
        items: [item],
        requests: [],
        hasMore: false,
      };
      const fitted = fitHistoryPageWithOpenUiSearch(rawPage, HISTORY_PAGE_BYTES, { cache });
      const pageItem = fitted.items[0]!;
      assert.equal(pageItem.kind, "assistant_message");
      if (pageItem.kind === "assistant_message") {
        assert.deepEqual(pageItem.openUiSearch ?? [], sample.expectedSearch, `${sample.name}: history page mismatch`);
      }
    }
  });

  test("skips plain text, legacy suco-ui, regular fences, and user messages without caching", () => {
    const cache = createOpenUiSearchCache();
    const plain = makeAssistantItem("i-plain", 1, "普通消息");
    const code = makeAssistantItem("i-code", 2, "```ts\nconst a = 1;\n```");
    const legacy = makeAssistantItem("i-legacy", 3, SAMPLE_LEGACY_FENCE);
    const userItem: Item = {
      id: "u-1",
      threadId: "t-openui-search",
      turnId: "turn-1",
      ordinal: 1,
      kind: "user_message",
      text: SAMPLE_OPENUI_FENCE,
      resources: [],
      origin: "user",
      taskId: null,
      references: [],
      createdAt: 1000,
      updatedAt: 1000,
    };

    assert.equal(mayContainOpenUiFences(plain.text), false);
    assert.equal(mayContainOpenUiFences(code.text), false);
    assert.equal(mayContainOpenUiFences(legacy.text), false);
    assert.equal(mayContainOpenUiFences(SAMPLE_OPENUI_FENCE), true);

    assert.equal(enrichAssistantItemWithOpenUiSearch(plain, undefined, { cache }), plain);
    assert.equal(enrichAssistantItemWithOpenUiSearch(code, undefined, { cache }), code);
    assert.equal(enrichAssistantItemWithOpenUiSearch(legacy, undefined, { cache }), legacy);
    assert.equal(enrichAssistantItemWithOpenUiSearch(userItem, undefined, { cache }), userItem);
    assert.equal(cache.size(), 0);

    const history: HistoryPagePayload = {
      threadId: "t-openui-search",
      turns: [makeTurn("turn-1", 1)],
      items: [userItem, plain, code, legacy],
      requests: [],
      hasMore: false,
    };
    const fitted = fitHistoryPageWithOpenUiSearch(history, HISTORY_PAGE_BYTES, { cache });
    assert.equal(fitted.items.length, history.items.length);
    for (let i = 0; i < history.items.length; i++) {
      assert.equal(fitted.items[i], history.items[i]);
    }
    assert.equal(cache.size(), 0);
  });

  test("enforces bounded LRU eviction, shares text-only cache key across different blocks, and detaches SlicedStrings", () => {
    const cache = createOpenUiSearchCache({ maxEntries: 2, maxBytes: 16 * 1024 });
    const itemA = makeAssistantItem("i-a", 1, SAMPLE_OPENUI_FENCE, SAMPLE_FUTURE_BLOCKS);
    const itemB = makeAssistantItem("i-b", 2, SAMPLE_OPENUI_FENCE, [
      { type: "other.block", version: 1, payload: { x: 1 }, fallbackText: "other" },
    ]);

    const enrichedA = enrichAssistantItemWithOpenUiSearch(itemA, undefined, { cache });
    const enrichedB = enrichAssistantItemWithOpenUiSearch(itemB, undefined, { cache });
    assert.equal(cache.size(), 1, "identical text with different blocks must hit the same OpenUI search cache entry");
    assert.deepEqual(enrichedA.openUiSearch, enrichedB.openUiSearch);

    const makeDistinct = (n: number) =>
      makeAssistantItem(`i-d-${n}`, n + 10, `\`\`\`openui\nroot = Text("卡片 ${n}")\n\`\`\``);
    enrichAssistantItemWithOpenUiSearch(makeDistinct(1), undefined, { cache });
    assert.equal(cache.size(), 2);
    enrichAssistantItemWithOpenUiSearch(makeDistinct(2), undefined, { cache });
    assert.equal(cache.size(), 2, "maxEntries must evict oldest entry");

    const tightCache = createOpenUiSearchCache({ maxEntries: 10, maxBytes: 2048, maxEntryBytes: 2048 });
    for (let i = 0; i < 8; i++) {
      enrichAssistantItemWithOpenUiSearch(makeDistinct(i + 20), undefined, { cache: tightCache });
      assert.ok(tightCache.estimatedBytes() <= 2048);
    }

    // Long Markdown prefix + short OpenUI block must not retain the large parent prefix footprint.
    const detachCache = createOpenUiSearchCache();
    const longPrefix = "长前言内容 ".repeat(20_000);
    const shortBody = 'root = Text("短卡片")';
    const longItem = makeAssistantItem("i-long", 99, `${longPrefix}\n\`\`\`openui\n${shortBody}\n\`\`\``);
    const enrichedLong = enrichAssistantItemWithOpenUiSearch(longItem, undefined, { cache: detachCache });
    assert.equal(enrichedLong.openUiSearch?.length, 1);
    assert.equal(enrichedLong.openUiSearch![0]!.rawHash, fingerprintOpenUiFenceBody(shortBody));
    assert.equal(enrichedLong.openUiSearch![0]!.text, "短卡片");
    assert.ok(detachCache.estimatedBytes() < 2048, "cached entry must detach strings from 120KB prefix");
  });

  test("enforces 32 KiB wire cap, surrogate-pair-safe truncation, and single-item minimum budget threshold", () => {
    const cache = createOpenUiSearchCache();
    const sizedOpenUiText =
      '```openui\nroot = Col([Title("预算边界测试卡片"), Text("用于验证单条消息剩余字节预算在精确阈值处的行为与回退逻辑")])\n```';
    const item = makeAssistantItem("i-budget", 1, sizedOpenUiText);

    // Below 128 B early-returns without caching.
    assert.equal(OPENUI_SEARCH_MIN_USEFUL_BUDGET_BYTES, 128);
    const belowMin = enrichAssistantItemWithOpenUiSearch(item, OPENUI_SEARCH_MIN_USEFUL_BUDGET_BYTES - 1, { cache });
    assert.equal(belowMin, item);
    assert.equal(cache.size(), 0);

    // Exact boundary check: budget < wireBytes skips, budget === wireBytes attaches.
    const batch = cache.getOrProject(sizedOpenUiText);
    assert.ok(batch.wireBytes > OPENUI_SEARCH_MIN_USEFUL_BUDGET_BYTES);
    assert.equal(enrichAssistantItemWithOpenUiSearch(item, batch.wireBytes - 1, { cache }), item);
    const exact = enrichAssistantItemWithOpenUiSearch(item, batch.wireBytes, { cache });
    assert.equal(exact.openUiSearch?.length, 1);
    assert.equal(measureOpenUiSearchWireBytes(exact.openUiSearch!), batch.wireBytes);

    // 4 heavily escaped blocks strictly respect 32 KiB wire budget.
    const escapedBlob = '\\"\\\\'.repeat(4_000);
    const fourBlocksText = [1, 2, 3, 4]
      .map((n) => `\`\`\`openui\nroot = Col([Title("块${n}标题"), Text("${escapedBlob}")])\n\`\`\``)
      .join("\n\n");
    const fourBatch = cache.getOrProject(fourBlocksText);
    assert.equal(fourBatch.entries.length, 4);
    assert.ok(fourBatch.wireBytes <= OPENUI_SEARCH_MAX_MESSAGE_WIRE_BYTES);
    for (let i = 0; i < 4; i++) {
      assert.ok(fourBatch.entries[i]!.text.includes(`块${i + 1}标题`));
    }

    // Surrogate-pair emoji truncation must never split a UTF-16 surrogate pair.
    const emojiEntries: OpenUiSearchEntry[] = [{ index: 0, rawHash: "f:1:0000000000000001", text: "😀".repeat(200) }];
    const boundedEmoji = boundOpenUiSearchWireBudget(emojiEntries, 200);
    assert.ok(measureOpenUiSearchWireBytes(boundedEmoji) <= 200);
    const truncated = boundedEmoji[0]!.text;
    assert.ok(truncated.length > 0);
    const lastCode = truncated.charCodeAt(truncated.length - 1);
    assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, "must not end on an unpaired high surrogate");
  });

  test("fitHistoryPageWithOpenUiSearch preserves multi-item search within 1 MiB and protects single oversized items", () => {
    const cache = createOpenUiSearchCache();
    const openUiItem = makeAssistantItem(
      "i-openui-latest",
      20,
      `说明：\n\`\`\`openui\nroot = Col([Title("市集排班总表", "md"), Text("${"排班明细".repeat(120)}")])\n\`\`\``,
    );
    const fillerItems = Array.from({ length: 19 }, (_, idx) =>
      makeAssistantItem(`i-pad-${idx + 1}`, idx + 1, "P".repeat(54_500)),
    );
    const turns = Array.from({ length: 20 }, (_, idx) => makeTurn(`turn-${idx + 1}`, idx + 1));
    const rawPage: HistoryPagePayload = {
      threadId: "t-openui-search",
      turns,
      items: [...fillerItems, openUiItem],
      requests: [],
      hasMore: false,
    };

    const fitted = fitHistoryPageWithOpenUiSearch(rawPage, HISTORY_PAGE_BYTES, { cache });
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= HISTORY_PAGE_BYTES);
    assert.equal(fitted.hasMore, true);
    const loaded = fitted.items.find((it) => it.id === "i-openui-latest");
    assert.ok(loaded && loaded.kind === "assistant_message");
    assert.equal(loaded.openUiSearch?.length, 1);
    assert.ok(loaded.openUiSearch![0]!.text.includes("市集排班总表"));

    // Single item just below 1 MiB: attaching openUiSearch pushes it over 1 MiB -> stripped to stay <= 1 MiB.
    const singleBigText =
      "A".repeat(1_045_000) +
      `\n\`\`\`openui\nroot = Col([Title("超长消息搜索", "md"), Text("${"明细内容".repeat(200)}")])\n\`\`\``;
    const singleRawPage: HistoryPagePayload = {
      threadId: "t-openui-search",
      turns: [makeTurn("turn-single", 1)],
      items: [makeAssistantItem("i-single-big", 1, singleBigText)],
      requests: [],
      hasMore: false,
    };
    assert.ok(Buffer.byteLength(JSON.stringify(singleRawPage)) < HISTORY_PAGE_BYTES);
    const singleFitted = fitHistoryPageWithOpenUiSearch(singleRawPage, HISTORY_PAGE_BYTES, { cache });
    assert.equal(singleFitted.items.length, 1);
    assert.equal(singleFitted.items[0]!.kind === "assistant_message" && singleFitted.items[0]!.openUiSearch, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(singleFitted)) <= HISTORY_PAGE_BYTES);

    // Single item already > 1 MiB: never deadlocks pagination and strips openUiSearch instead of inflating further.
    const oversizedRawPage: HistoryPagePayload = {
      threadId: "t-openui-search",
      turns: [makeTurn("turn-over", 1)],
      items: [makeAssistantItem("i-oversized", 1, `${"B".repeat(HISTORY_PAGE_BYTES + 1024)}\n${SAMPLE_OPENUI_FENCE}`)],
      requests: [],
      hasMore: false,
    };
    const oversizedFitted = fitHistoryPageWithOpenUiSearch(oversizedRawPage, HISTORY_PAGE_BYTES, { cache });
    assert.equal(oversizedFitted.items.length, 1);
    assert.equal(
      oversizedFitted.items[0]!.kind === "assistant_message" && oversizedFitted.items[0]!.openUiSearch,
      undefined,
    );
  });

  test("fitHistoryPageWithOpenUiSearch supports after and around fit directions and protects oversized anchors", () => {
    const cache = createOpenUiSearchCache();
    const openUiAnchor = makeAssistantItem(
      "i-openui-anchor",
      3,
      `说明：\n\`\`\`openui\nroot = Col([Title("锚点排班", "md"), Text("${"排班明细".repeat(60)}")])\n\`\`\``,
    );
    const items = [
      makeAssistantItem("i-1", 1, "P".repeat(350_000)),
      makeAssistantItem("i-2", 2, "P".repeat(350_000)),
      openUiAnchor,
      makeAssistantItem("i-4", 4, "P".repeat(350_000)),
      makeAssistantItem("i-5", 5, "P".repeat(350_000)),
    ];
    const turns = [1, 2, 3, 4, 5].map((n) => makeTurn(`turn-${n}`, n));
    const rawPage: HistoryPagePayload = {
      threadId: "t-openui-search",
      turns,
      items,
      requests: [],
      hasMore: false,
      hasNewer: false,
    };

    const around = fitHistoryPageWithOpenUiSearch(rawPage, HISTORY_PAGE_BYTES, {
      cache,
      fit: { mode: "around", aroundOrdinal: 3 },
    });
    assert.ok(Buffer.byteLength(JSON.stringify(around)) <= HISTORY_PAGE_BYTES);
    assert.equal(around.hasMore, true);
    assert.equal(around.hasNewer, true);
    const anchorItem = around.items.find((it) => it.id === "i-openui-anchor");
    assert.ok(anchorItem && anchorItem.kind === "assistant_message");
    assert.equal(anchorItem.openUiSearch?.length, 1);
    assert.ok(anchorItem.openUiSearch![0]!.text.includes("锚点排班"));

    const after = fitHistoryPageWithOpenUiSearch({ ...rawPage, hasMore: true }, HISTORY_PAGE_BYTES, {
      cache,
      fit: { mode: "after" },
    });
    assert.ok(Buffer.byteLength(JSON.stringify(after)) <= HISTORY_PAGE_BYTES);
    assert.equal(after.items[0]!.id, "i-1");
    assert.equal(after.hasMore, true);
    assert.equal(after.hasNewer, true);

    // Oversized single OpenUI anchor strips openUiSearch instead of inflating past 1 MiB.
    const bigAnchorText =
      "Z".repeat(1_045_000) +
      `\n\`\`\`openui\nroot = Col([Title("超大锚点", "md"), Text("${"细节内容".repeat(200)}")])\n\`\`\``;
    const bigAnchorPage: HistoryPagePayload = {
      threadId: "t-openui-search",
      turns: [makeTurn("turn-1", 1), makeTurn("turn-2", 2), makeTurn("turn-3", 3)],
      items: [
        makeAssistantItem("i-prev", 1, "prev"),
        makeAssistantItem("i-big-anchor", 2, bigAnchorText),
        makeAssistantItem("i-next", 3, "next"),
      ],
      requests: [],
      hasMore: false,
      hasNewer: false,
    };
    const singleRawAnchor: HistoryPagePayload = {
      ...bigAnchorPage,
      turns: [bigAnchorPage.turns[1]!],
      items: [bigAnchorPage.items[1]!],
    };
    assert.ok(Buffer.byteLength(JSON.stringify(singleRawAnchor)) < HISTORY_PAGE_BYTES);
    const fittedBig = fitHistoryPageWithOpenUiSearch(bigAnchorPage, HISTORY_PAGE_BYTES, {
      cache,
      fit: { mode: "around", aroundOrdinal: 2 },
    });
    assert.deepEqual(
      fittedBig.items.map((i) => i.id),
      ["i-big-anchor"],
    );
    assert.equal(fittedBig.hasMore, true);
    assert.equal(fittedBig.hasNewer, true);
    assert.equal(fittedBig.items[0]!.kind === "assistant_message" && fittedBig.items[0]!.openUiSearch, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(fittedBig)) <= HISTORY_PAGE_BYTES);
  });

  test("fitHistoryPageWithOpenUiSearch projects OpenUI lazily and skips discarded or already-oversized items", () => {
    const cache = createOpenUiSearchCache({ maxEntries: 64 });
    const halfMiB = "M".repeat(520 * 1024);
    const items = Array.from({ length: 10 }, (_, idx) =>
      makeAssistantItem(
        `i-lazy-${idx + 1}`,
        idx + 1,
        `${halfMiB}\n\`\`\`openui\nroot = Text("延迟投影 ${idx + 1}")\n\`\`\``,
      ),
    );
    const turns = Array.from({ length: 10 }, (_, idx) => makeTurn(`turn-${idx + 1}`, idx + 1));
    const rawPage: HistoryPagePayload = {
      threadId: "t-openui-search",
      turns,
      items,
      requests: [],
      hasMore: false,
      hasNewer: false,
    };

    const fitted = fitHistoryPageWithOpenUiSearch(rawPage, HISTORY_PAGE_BYTES, {
      cache,
      fit: { mode: "around", aroundOrdinal: 5 },
    });
    assert.deepEqual(
      fitted.items.map((i) => i.ordinal),
      [5],
    );
    assert.equal(fitted.hasMore, true);
    assert.equal(fitted.hasNewer, true);
    assert.equal(fitted.items[0]!.kind === "assistant_message" && fitted.items[0]!.openUiSearch?.length, 1);
    // Only the kept anchor should have been projected/cached; discarded 520 KiB neighbors must not pollute the cache.
    assert.equal(cache.size(), 1);

    // A raw item already exceeding 1 MiB should not be projected or cached at all.
    cache.clear();
    const oversizedPage: HistoryPagePayload = {
      threadId: "t-openui-search",
      turns: [makeTurn("turn-raw-big", 1)],
      items: [
        makeAssistantItem(
          "i-raw-big",
          1,
          `${"R".repeat(HISTORY_PAGE_BYTES + 2048)}\n\`\`\`openui\nroot = Text("无需投影")\n\`\`\``,
        ),
      ],
      requests: [],
      hasMore: false,
      hasNewer: false,
    };
    const fittedOversized = fitHistoryPageWithOpenUiSearch(oversizedPage, HISTORY_PAGE_BYTES, {
      cache,
      fit: { mode: "before" },
    });
    assert.equal(fittedOversized.items.length, 1);
    assert.equal(
      fittedOversized.items[0]!.kind === "assistant_message" && fittedOversized.items[0]!.openUiSearch,
      undefined,
    );
    assert.equal(cache.size(), 0);
  });

  test("live WS item.recorded and thread.history carry openUiSearch without persisting it in SQLite", async () => {
    const OPENUI_BODY = [
      'root = Card([Title("市集排班总览", "md"), Text("晴天外摆主会场"), SubmitButton("确认排班", "confirm", "HIDDEN_SUBMIT_MSG")])',
    ].join("\n");
    const OPENUI_FENCE = `\`\`\`openui\n${OPENUI_BODY}\n\`\`\``;
    const expectedHash = fingerprintOpenUiFenceBody(OPENUI_BODY);

    const secret = newSecret();
    const scratchRoot = makeTempDir("suco-openui-host-");
    const adapter = new FakeAdapter({ provider: "codex" });
    const host = await startHost({
      secret,
      databasePath: ":memory:",
      portBase: 48000 + Math.floor(Math.random() * 2000),
      log: () => {},
      adapters: () => [adapter],
      quotaIntervalMs: 0,
      scratchRoot,
    });
    try {
      await host.providers.refresh("codex");
      const socket = await TestSocket.open(host.port, secret);
      await socket.snapshot();
      const codexThread = {
        ...THREAD_DEFAULTS,
        model: { ...THREAD_DEFAULTS.model, provider: "codex" as const },
      };
      await socket.request("orchestration.dispatch", {
        commandId: "cmd-openui-1",
        command: { type: "thread.create", threadId: "t-openui", projectId: null, title: "OpenUI", ...codexThread },
      });
      await socket.request("orchestration.dispatch", {
        commandId: "cmd-openui-2",
        command: { type: "thread.sendMessage", threadId: "t-openui", messageId: "m-u1", text: "生成排班表" },
      });
      await host.sessions.idle();
      socket.drain();

      adapter.sessions[0]!.reply(OPENUI_FENCE);
      await host.sessions.idle();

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
      assert.ok(liveAssistant, "expected live item.recorded for OpenUI assistant_message");
      assert.equal(liveAssistant.openUiSearch?.length, 1);
      assert.ok(liveAssistant.openUiSearch![0]!.text.includes("晴天外摆主会场"));
      assert.equal(liveAssistant.openUiSearch![0]!.text.includes("HIDDEN_SUBMIT_MSG"), false);

      const historyResp = await socket.request("thread.history", {
        threadId: "t-openui",
        beforeOrdinal: null,
        limit: 10,
      });
      assert.equal(historyResp.type, "response");
      if (historyResp.type === "response") {
        const page = historyResp.result as HistoryPagePayload;
        const histAssistant = page.items.find(
          (it): it is Extract<Item, { kind: "assistant_message" }> => it.kind === "assistant_message",
        );
        assert.ok(histAssistant);
        assert.equal(histAssistant.openUiSearch?.length, 1);
        assert.equal(histAssistant.openUiSearch![0]!.rawHash, expectedHash);

        // Attempt to force-persist openUiSearch via item.record must be stripped from SQLite.
        host.orchestrator.dispatch({
          commandId: "cmd-openui-force-persist",
          command: {
            type: "item.record",
            threadId: "t-openui",
            turnId: page.turns[0]!.id,
            itemId: "i-forced-openui-search",
            content: {
              kind: "assistant_message",
              text: OPENUI_FENCE,
              openUiSearch: histAssistant.openUiSearch,
            } as unknown as Extract<Item, { kind: "assistant_message" }>,
          },
        });
      }

      const itemRows = host.db.prepare("SELECT content FROM items WHERE thread_id = ?").all("t-openui") as Array<{
        content: string;
      }>;
      for (const row of itemRows) {
        assert.equal(row.content.includes("openUiSearch"), false, "items.content must never persist openUiSearch");
      }
      const eventRows = host.db.prepare("SELECT payload FROM events WHERE type = 'item.recorded'").all() as Array<{
        payload: string;
      }>;
      for (const row of eventRows) {
        assert.equal(row.payload.includes("openUiSearch"), false, "events.payload must never persist openUiSearch");
      }
      socket.close();
    } finally {
      await host.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  });
});
