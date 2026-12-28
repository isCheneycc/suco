import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, describe, test } from "node:test";
import {
  type Command,
  IN_THREAD_SEARCH_MAX_RESULTS,
  modelMention,
  RpcMethods,
  THREAD_SEARCH_MAX_RESULTS,
  THREAD_SEARCH_SNIPPET_MAX,
  threadReference,
} from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers, InvalidRequest } from "../api/rpc.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { project as projectHostEvent } from "../orchestration/projector.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { isItemsFtsReady, ITEMS_FTS_BACKFILL_META_KEY, runItemsFtsBackfillStep } from "./ftsBackfill.ts";
import {
  buildMessageSearchQuery,
  buildThreadSearchCandidateQuery,
  searchMessages,
  searchThreadMessages,
  snippetOf,
} from "./messages.ts";

const scratch = makeTempDir("suco-search-");
after(() => rmSync(scratch, { recursive: true, force: true }));

function makeOpenUiCard(visible: string, hidden = ""): string {
  return [
    "```openui",
    "$show = false",
    `root = Card([Text(${JSON.stringify(visible)})${hidden ? `, Text($show ? ${JSON.stringify(hidden)} : "")` : ""}])`,
    "```",
  ].join("\n");
}

function makeHeavyOpenUiBlock(msgIdx: number, blockIdx: number): string {
  const rows = Array.from({ length: 60 }, (_, r) => `{ label: "Row_${msgIdx}_${blockIdx}_${r}", val: ${r} }`).join(
    ", ",
  );
  return [
    "```openui",
    `items = [${rows}]`,
    `root = Card([Title("Card_${msgIdx}_${blockIdx}", "md"), @Each(items, "it", Text(it.label))])`,
    "```",
  ].join("\n");
}

function setup() {
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const handlers = createRpcHandlers(orchestrator, providers, sessions);
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  let ordinal = 0;
  let at = 1000;
  /** A recorded item, as the projector writes one (the search reads the table, not the events). */
  const item = (threadId: string, content: Record<string, unknown>, id = `i${++ordinal}`) => {
    db.prepare(
      `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
       VALUES (?, ?, 'turn', ?, ?, ?, ?, ?)`,
    ).run(id, threadId, ++ordinal, content.kind as string, JSON.stringify(content), ++at, at);
    return id;
  };
  const user = (threadId: string, text: string, extra: Record<string, unknown> = {}) =>
    item(threadId, {
      kind: "user_message",
      text,
      resources: [],
      origin: "user",
      taskId: null,
      references: [],
      ...extra,
    });
  const reply = (threadId: string, text: string) => item(threadId, { kind: "assistant_message", text });
  const thread = (id: string) =>
    run({ type: "thread.create", threadId: id, projectId: null, title: id, ...THREAD_DEFAULTS });
  return { db, handlers, run, user, reply, item, thread };
}

describe("threads.search", () => {
  test("finds Chinese and English text in the user's messages and the replies, newest first, ignoring ASCII case", async () => {
    const s = setup();
    await s.thread("a");
    await s.thread("b");
    const first = s.user("a", "帮我修复登录失败的问题");
    const second = s.reply("b", "The Login flow now retries; 登录失败 is gone.");
    s.reply("a", "unrelated words");

    const zh = searchMessages(s.db, "登录失败");
    assert.deepEqual(
      zh.hits.map((h) => [h.itemId, h.threadId, h.kind]),
      [
        [second, "b", "assistant_message"],
        [first, "a", "user_message"],
      ],
    );
    assert.equal(zh.hasMore, false);
    const en = searchMessages(s.db, "login FLOW");
    assert.deepEqual(
      en.hits.map((h) => h.itemId),
      [second],
    );
    assert.equal(en.hits[0]!.snippet, "The Login flow now retries; 登录失败 is gone.");
    assert.deepEqual(en.hits[0]!.match, { start: 4, length: 10 });
    assert.equal(en.hits[0]!.ordinal > 0, true);
  });

  test("punctuation in short and full-text queries matches literally", async () => {
    const s = setup();
    await s.thread("a");
    const percent = s.user("a", "进度 100% 完成");
    s.user("a", "进度 1000 完成");
    const underscore = s.user("a", "rename snake_case here");
    s.user("a", "rename snakeXcase here");
    const slash = s.user("a", "path C:\\temp\\x");

    assert.deepEqual(
      searchMessages(s.db, "100%").hits.map((h) => h.itemId),
      [percent],
    );
    assert.deepEqual(
      searchMessages(s.db, "e_c").hits.map((h) => h.itemId),
      [underscore],
    );
    assert.deepEqual(
      searchMessages(s.db, "\\temp").hits.map((h) => h.itemId),
      [slash],
    );
    for (const [literal, itemId] of [
      ["%", percent],
      ["_", underscore],
      ["\\", slash],
    ] as const) {
      assert.deepEqual(
        searchMessages(s.db, literal).hits.map((h) => h.itemId),
        [itemId],
      );
      assert.deepEqual(
        searchThreadMessages(s.db, "a", literal).hits.map((h) => h.itemId),
        [itemId],
      );
    }
  });

  test("hidden markers never match and never show; messages the conversation hides are left out", async () => {
    const s = setup();
    await s.thread("a");
    await s.thread("b");
    const tagged = s.user("a", `问 @Codex Luna${modelMention("codex", "gpt-6-luna", "reply")} 看看日志`, {
      references: ["b"],
    });
    s.user("a", `参考 ${threadReference("b")} 的结论`, { references: ["b"] });
    s.user("a", `读「设计」${threadReference("b")}的讨论`, { session: { kind: "links", ownerId: "a", ids: ["b"] } });
    assert.equal(searchMessages(s.db, "设计").hits[0]?.snippet, "读「设计」的讨论");
    // Suco's own note (a finished task) and an agent's note to a model it invited are not shown as messages.
    s.user("a", "suco-model 任务完成通知", { origin: "system" });
    s.user("a", "邀请说明 suco-model", {
      origin: "agent",
      guest: { invitedBy: "agent", model: THREAD_DEFAULTS.model, chain: 1, asOf: 1, requestId: null },
    });

    assert.deepEqual(searchMessages(s.db, "suco-model").hits, []);
    assert.deepEqual(searchMessages(s.db, "suco-thread").hits, []);
    assert.deepEqual(searchMessages(s.db, "gpt-6-luna").hits, []);
    const hit = searchMessages(s.db, "看看日志").hits;
    assert.deepEqual(
      hit.map((h) => h.itemId),
      [tagged],
    );
    assert.equal(hit[0]!.snippet, "问 @Codex Luna 看看日志");
    // Text that only reads as the query once a marker is gone is found too.
    const across = s.user("a", `请问 @Codex Sol${modelMention("codex", "sol")}，完成了吗？`);
    assert.deepEqual(
      searchMessages(s.db, "Sol，").hits.map((h) => h.itemId),
      [across],
    );
    const acrossThread = s.user("a", `看 ${threadReference("b")}这条`, { references: ["b"] });
    assert.deepEqual(
      searchMessages(s.db, "看 这条").hits.map((h) => h.itemId),
      [acrossThread],
    );
    // A marker the message does not reference is text the user sees, as the conversation shows it.
    const stray = s.user("a", "原样 [suco-thread:zz] 文本");
    assert.deepEqual(
      searchMessages(s.db, "suco-thread:zz").hits.map((h) => h.itemId),
      [stray],
    );
  });

  test("archived conversations are searched unless left out", async () => {
    const s = setup();
    await s.thread("a");
    await s.thread("old");
    const live = s.user("a", "共同关键词 一");
    const archived = s.user("old", "共同关键词 二");
    await s.run({ type: "thread.archive", threadId: "old", includeChildren: true });

    assert.deepEqual(
      searchMessages(s.db, "共同关键词").hits.map((h) => h.itemId),
      [archived, live],
    );
    assert.deepEqual(
      searchMessages(s.db, "共同关键词", { includeArchived: false }).hits.map((h) => h.itemId),
      [live],
    );
    // Through the RPC handler: the same, defaulting to archived ones included.
    const viaRpc = await s.handlers["threads.search"]({ query: "共同关键词" });
    assert.equal(viaRpc.hits.length, 2);
  });

  test("the limit caps the hits and says there are more; the snippet is cut around the match", async () => {
    const s = setup();
    await s.thread("a");
    for (let i = 0; i < THREAD_SEARCH_MAX_RESULTS + 3; i++) s.user("a", `重复的 needle ${i}`);
    const capped = searchMessages(s.db, "needle", { limit: 5 });
    assert.equal(capped.hits.length, 5);
    assert.equal(capped.hasMore, true);
    assert.equal(searchMessages(s.db, "needle", { limit: THREAD_SEARCH_MAX_RESULTS + 10 }).hasMore, false);

    const long = `${"前".repeat(300)} 目标词 ${"后".repeat(300)}`;
    const id = s.user("a", long);
    const [hit] = searchMessages(s.db, "目标词").hits;
    assert.equal(hit!.itemId, id);
    assert.ok(hit!.snippet.length <= THREAD_SEARCH_SNIPPET_MAX);
    assert.ok(hit!.snippet.startsWith("…") && hit!.snippet.endsWith("…"));
    assert.equal(hit!.snippet.slice(hit!.match!.start, hit!.match!.start + hit!.match!.length), "目标词");
  });

  test("the request schema trims the query, refuses an empty or too long one and caps the limit", () => {
    const params = RpcMethods["threads.search"].params;
    assert.equal(params.parse({ query: "  词  " }).query, "词");
    assert.equal(params.safeParse({ query: "   " }).success, false);
    assert.equal(params.safeParse({ query: "x".repeat(201) }).success, false);
    assert.equal(params.safeParse({ query: "x", limit: THREAD_SEARCH_MAX_RESULTS + 1 }).success, false);
    assert.equal(params.safeParse({ query: "x", limit: 0 }).success, false);
    assert.equal(params.safeParse({ query: "\uD800" }).success, false);
    // A read: a session without the read scope is refused (`forbidden`) by the gateway before the handler runs.
    assert.equal(RpcMethods["threads.search"].scope, "read");
  });

  test("FTS5 index stays synced across updates, deletes, short queries, quotes, emoji, and resource names", async () => {
    const s = setup();
    await s.thread("a");
    const envId = (s.db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get() as { value: string })
      .value;
    const msgId = s.user("a", '先看 "quoted" 进度', {
      resources: [
        {
          kind: "user_input",
          environmentId: envId,
          inputId: "11111111-1111-4111-8111-111111111111",
          name: "architecture-spec.pdf",
          mime: "application/pdf",
          size: 42,
          blobDigest: "a".repeat(64),
          mediaKind: "file",
        },
      ],
    });
    const emojiId = s.reply("a", "收到 😀😀 马上修");

    // Quoted punctuation & resource names resolve through FTS5.
    assert.deepEqual(
      searchMessages(s.db, '"quoted"').hits.map((h) => h.itemId),
      [msgId],
    );
    assert.deepEqual(
      searchMessages(s.db, "architecture-spec").hits.map((h) => h.itemId),
      [msgId],
    );
    // Two code-point emoji & short 2-char Chinese fallback cleanly outside trigram length.
    assert.deepEqual(
      searchMessages(s.db, "😀😀").hits.map((h) => h.itemId),
      [emojiId],
    );
    assert.deepEqual(
      searchMessages(s.db, "马上").hits.map((h) => h.itemId),
      [emojiId],
    );

    // Updating item content replaces old FTS5 tokens cleanly.
    s.db
      .prepare("UPDATE items SET content = ? WHERE id = ?")
      .run(JSON.stringify({ kind: "assistant_message", text: "全新索引验证内容" }), emojiId);
    assert.deepEqual(searchMessages(s.db, "马上修").hits, []);
    assert.deepEqual(
      searchMessages(s.db, "索引验证").hits.map((h) => h.itemId),
      [emojiId],
    );

    // Deleting an item removes it from FTS5.
    s.db.prepare("DELETE FROM items WHERE id = ?").run(emojiId);
    assert.deepEqual(searchMessages(s.db, "索引验证").hits, []);
  });

  test("resumable chunked FTS5 backfill falls back safely while pending and uses indexed plan once ready", async () => {
    const s = setup();
    await s.thread("a");
    const first = s.user("a", "第一批历史消息 alpha");
    const second = s.reply("a", "第二批历史消息 beta");
    const third = s.user("a", "第三批历史消息 gamma");

    // Simulate a deferred large-DB upgrade: clear FTS5 and set a pending backfill cursor.
    s.db.exec("DELETE FROM items_fts");
    const maxRowid = (s.db.prepare("SELECT max(rowid) AS m FROM items").get() as { m: number }).m;
    s.db
      .prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)")
      .run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: 0, target: maxRowid }));
    assert.equal(isItemsFtsReady(s.db), false);

    // Searches remain accurate via compatible fallback before backfill finishes.
    assert.deepEqual(
      searchMessages(s.db, "beta").hits.map((h) => h.itemId),
      [second],
    );

    // Updating a row before backfill reaches it (trigger writes to items_fts) must not conflict with backfill.
    s.db
      .prepare("UPDATE items SET content = ? WHERE id = ?")
      .run(JSON.stringify({ kind: "assistant_message", text: "第二批历史消息 beta 更新版" }), second);

    // Advance chunk by chunk (batchSize = 1) until done.
    let steps = 0;
    while (runItemsFtsBackfillStep(s.db, 1)) steps++;
    assert.ok(steps >= 2);
    assert.equal(isItemsFtsReady(s.db), true);

    assert.deepEqual(
      searchMessages(s.db, "alpha").hits.map((h) => h.itemId),
      [first],
    );
    assert.deepEqual(
      searchMessages(s.db, "更新版").hits.map((h) => h.itemId),
      [second],
    );
    assert.deepEqual(
      searchMessages(s.db, "gamma").hits.map((h) => h.itemId),
      [third],
    );

    // Verify actual production FTS5 query plan drives from FTS5 + partial marked index with zero full-table SCAN items.
    const ftsQuery = buildMessageSearchQuery(["alpha"], true, true);
    assert.equal(ftsQuery.mode, "fts");
    const plan = s.db.prepare(`EXPLAIN QUERY PLAN ${ftsQuery.sql}`).all(...ftsQuery.params) as { detail: string }[];
    assert.ok(plan.some((p) => p.detail.includes("items_fts")));
    assert.ok(plan.some((p) => p.detail.includes("items_search_marked")));
    assert.ok(!plan.some((p) => p.detail === "SCAN items" || p.detail.includes("items_search_order")));
  });

  test("projects legacy suco-ui fences and structured blocks as read-only summaries or static root flowcharts while keeping user code verbatim", async () => {
    const s = setup();
    await s.thread("t1");
    await s.thread("t2");

    // Dynamic legacy card with explicit fallbackText -> indexes fallbackText only, never dynamic body or JSON keys.
    const uiFenceDoc = {
      version: 1,
      initialState: { mode: "compact", used: 42, showSecret: false, tab: "active" },
      computed: { total: "used * 2" },
      title: "Footprint ({{mode}})",
      fallbackText: "旧版内存卡片摘要：42 MB",
      root: {
        type: "stack",
        children: [
          { type: "metric", label: "RSS", value: "{{used}} MB ({{total}} MB)" },
          {
            type: "flowchart",
            title: "NestedFlowNotStaticRoot",
            direction: "LR",
            nodes: [{ id: "a", label: "NestedIngressNode" }],
            edges: [],
          },
          {
            type: "button",
            label: "ApproveDeploy",
            action: { kind: "submit", actionId: "approve", message: "SECRET_SUBMIT_TEMPLATE_ONLY" },
          },
          { type: "text", content: "HiddenBranchOnly", visibleWhen: { stateKey: "showSecret", equals: true } },
        ],
      },
    };
    const uiFenceText = ["Summary below:", "```suco-ui", JSON.stringify(uiFenceDoc), "```"].join("\n");
    const uiFenceId = s.reply("t1", uiFenceText);

    // Compliant static root flowchart in uppercase tilde fence -> indexes title, nodes, subtitles, and edge labels.
    const tildeFlowId = s.reply(
      "t1",
      [
        "~~~SUCO-UI",
        JSON.stringify({
          version: 1,
          title: "静态外层标题",
          fallbackText: "STATIC_FLOW_FALLBACK_NOT_USED",
          root: {
            type: "flowchart",
            title: "PipelineTopo",
            direction: "LR",
            nodes: [
              { id: "a", label: "IngressNode", subtitle: "TLS Edge" },
              { id: "b", label: "WorkerPool" },
            ],
            edges: [{ from: "a", to: "b", label: "GrpcStream" }],
          },
        }),
        "~~~",
      ].join("\n"),
    );

    // Pure structured blocks: legacy dynamic suco.ui v1 uses fallbackText, static root flowchart uses flowchart text,
    // unknown future block uses fallbackText only (never opaque payload).
    const pureBlocksId = s.item("t1", {
      kind: "assistant_message",
      text: "",
      blocks: [
        {
          type: "suco.ui",
          version: 1,
          payload: {
            initialState: { env: "prod" },
            title: "Deploy ({{env}})",
            root: { type: "metric", label: "Latency", value: "12 ms" },
          },
          fallbackText: "Deploy fallback 12 ms",
        },
      ],
    });
    const staticFlowBlockId = s.item("t1", {
      kind: "assistant_message",
      text: "",
      blocks: [
        {
          type: "suco.ui",
          version: 1,
          payload: {
            root: {
              type: "flowchart",
              title: "结构块静态图",
              nodes: [
                { id: "x", label: "结构入口" },
                { id: "y", label: "结构归档" },
              ],
              edges: [{ from: "x", to: "y", label: "流转边" }],
            },
          },
          fallbackText: "",
        },
      ],
    });
    const omittedTextBlocksId = s.item("t1", {
      kind: "assistant_message",
      blocks: [
        {
          type: "vendor.future_map",
          version: 9,
          payload: { internalGeoHash: "wx4g0b" },
          fallbackText: "北京 39.9N 116.4E",
        },
      ],
    });

    // Shared 4-block native budget degrades 5th static flowchart block to fallbackText only; malformed JSON uses fallbackText.
    const fiveBlocksText = [
      ...Array.from({ length: 4 }, (_, idx) =>
        [
          "```suco-ui",
          JSON.stringify({
            fallbackText: `BudgetSummary${idx}`,
            root: { type: "text", content: `BudgetHiddenBody${idx}` },
          }),
          "```",
        ].join("\n"),
      ),
      [
        "```suco-ui",
        JSON.stringify({
          fallbackText: "FifthBlockFallbackVisible",
          root: {
            type: "flowchart",
            nodes: [{ id: "a", label: "FifthFlowchartHiddenBeyondBudget" }],
          },
        }),
        "```",
      ].join("\n"),
    ].join("\n");
    const fiveBlocksId = s.reply("t2", fiveBlocksText);
    const brokenUiId = s.reply(
      "t2",
      '```suco-ui\n{"fallbackText":"BrokenUiReadableFallback","root":{"type":"nope"}}\n```',
    );

    // User message containing a suco-ui code fence must stay verbatim code text (never projected or rewritten).
    const userCodeText =
      '```suco-ui\n{"initialState":{"userKey":"UserCodeSnippet"},"root":{"type":"text","content":"x"}}\n```';
    const userCodeId = s.user("t2", userCodeText);

    // 1. FTS (>= 3 code points): read-only summaries, static root flowchart fences/blocks, unknown fallbackText match.
    for (const [query, expectedId] of [
      ["旧版内存卡片摘要", uiFenceId],
      ["静态外层标题", tildeFlowId],
      ["PipelineTopo", tildeFlowId],
      ["IngressNode", tildeFlowId],
      ["TLS Edge", tildeFlowId],
      ["GrpcStream", tildeFlowId],
      ["Deploy fallback", pureBlocksId],
      ["结构块静态图", staticFlowBlockId],
      ["结构入口", staticFlowBlockId],
      ["流转边", staticFlowBlockId],
      ["39.9N 116.4E", omittedTextBlocksId],
      ["BudgetSummary0", fiveBlocksId],
      ["FifthBlockFallbackVisible", fiveBlocksId],
      ["BrokenUiReadableFallback", brokenUiId],
    ] as const) {
      const globalRes = searchMessages(s.db, query);
      assert.deepEqual(
        globalRes.hits.map((h) => h.itemId),
        [expectedId],
        `expected global ⌘K hit for "${query}"`,
      );
      assert.ok(
        !globalRes.hits[0]!.snippet.includes('"initialState"'),
        `snippet must not leak raw JSON for "${query}"`,
      );
      // Parity with in-thread ⌘F snippet & match offsets.
      const threadId = globalRes.hits[0]!.threadId;
      const inThread = searchThreadMessages(s.db, threadId, query);
      assert.equal(globalRes.hits[0]!.snippet, inThread.hits[0]?.snippet, `⌘K and ⌘F snippet parity for "${query}"`);
      assert.deepEqual(globalRes.hits[0]!.match, inThread.hits[0]?.match, `⌘K and ⌘F match parity for "${query}"`);
    }

    // 2. Short (< 3 code point) queries match summaries and static flowcharts without raw JSON.
    for (const [query, expectedId] of [
      ["42", uiFenceId],
      ["12", pureBlocksId],
      ["北京", omittedTextBlocksId],
    ] as const) {
      const res = searchMessages(s.db, query);
      assert.deepEqual(
        res.hits.map((h) => h.itemId),
        [expectedId],
        `expected short ⌘K hit for "${query}"`,
      );
    }

    // 3. Retired dynamic card bodies, nested flowcharts, submit templates, opaque block payloads,
    // over-budget flowchart bodies, and raw JSON keys never match assistant UI/blocks messages.
    for (const excluded of [
      "Footprint (compact)",
      "NestedIngressNode",
      "ApproveDeploy",
      "HiddenBranchOnly",
      "SECRET_SUBMIT_TEMPLATE_ONLY",
      "BudgetHiddenBody0",
      "wx4g0b",
      "internalGeoHash",
      "FifthFlowchartHiddenBeyondBudget",
      "visibleWhen",
    ]) {
      assert.deepEqual(searchMessages(s.db, excluded).hits, [], `must not match excluded text "${excluded}"`);
    }

    // 4. User message with suco-ui fence remains searchable as raw code, and persisted content is untouched.
    assert.deepEqual(
      searchMessages(s.db, "initialState").hits.map((h) => h.itemId),
      [userCodeId],
    );
    assert.deepEqual(
      searchMessages(s.db, "UserCodeSnippet").hits.map((h) => h.itemId),
      [userCodeId],
    );
    const storedAssistant = s.db.prepare("SELECT content FROM items WHERE id = ?").get(uiFenceId) as {
      content: string;
    };
    assert.equal(JSON.parse(storedAssistant.content).text, uiFenceText);
    const storedUser = s.db.prepare("SELECT content FROM items WHERE id = ?").get(userCodeId) as { content: string };
    assert.equal(JSON.parse(storedUser.content).text, userCodeText);
  });

  test("honors archive/side filters, ordering, limit/hasMore, and stays synced across insert, upsert, update, and delete", async () => {
    const s = setup();
    await s.thread("live");
    await s.thread("archived");
    s.db
      .prepare(
        `INSERT INTO threads (id, project_id, workspace_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('side-ui', NULL, 'w', 'side', 'live', 'live', 1, 'side', ?, 'ask', 1000, 1000)`,
      )
      .run(JSON.stringify(THREAD_DEFAULTS.model));

    const plain1 = s.user("live", "sharedterm plain older");
    const ui2 = s.reply(
      "archived",
      '```suco-ui\n{"version":1,"fallbackText":"ArchivedUi sharedterm middle","root":{"type":"metric","label":"ArchivedUi","value":"hidden"}}\n```',
    );
    const blocks3 = s.item("live", {
      kind: "assistant_message",
      text: "",
      blocks: [{ type: "vendor.note", version: 1, payload: {}, fallbackText: "sharedterm newest block" }],
    });
    const sideUi = s.reply(
      "side-ui",
      '```suco-ui\n{"version":1,"fallbackText":"sharedterm side chat only","root":{"type":"text","content":"hidden"}}\n```',
    );
    await s.run({ type: "thread.archive", threadId: "archived", includeChildren: true });

    // Ordering (newest first), side exclusion, archived toggle, and limit/hasMore.
    assert.deepEqual(
      searchMessages(s.db, "sharedterm").hits.map((h) => h.itemId),
      [blocks3, ui2, plain1],
    );
    assert.deepEqual(
      searchMessages(s.db, "sharedterm", { includeArchived: false }).hits.map((h) => h.itemId),
      [blocks3, plain1],
    );
    const capped = searchMessages(s.db, "sharedterm", { limit: 2 });
    assert.deepEqual(
      capped.hits.map((h) => h.itemId),
      [blocks3, ui2],
    );
    assert.equal(capped.hasMore, true);
    // Side chat UI still searchable via ⌘F.
    assert.deepEqual(
      searchThreadMessages(s.db, "side-ui", "sharedterm").hits.map((h) => h.itemId),
      [sideUi],
    );

    // Upsert (ON CONFLICT DO UPDATE as projector.ts uses): placeholder -> UI -> updated UI -> plain -> tool_call -> delete.
    const upsert = s.db.prepare(
      `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
       VALUES (?, 'live', 'turn', 900, ?, ?, 5000, 5000)
       ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, content = excluded.content, updated_at = excluded.updated_at`,
    );
    upsert.run("lifecycle-ui", "assistant_message", JSON.stringify({ kind: "assistant_message", text: "" }));
    const rowid = (s.db.prepare("SELECT rowid FROM items WHERE id = 'lifecycle-ui'").get() as { rowid: number }).rowid;
    assert.equal(s.db.prepare("SELECT body FROM item_search_text WHERE item_rowid = ?").get(rowid), undefined);

    upsert.run(
      "lifecycle-ui",
      "assistant_message",
      JSON.stringify({
        kind: "assistant_message",
        text: '```suco-ui\n{"version":1,"fallbackText":"PhaseOne 33 ops","initialState":{"v":11},"root":{"type":"metric","label":"PhaseOne","value":"hidden"}}\n```',
      }),
    );
    assert.deepEqual(
      searchMessages(s.db, "33 ops").hits.map((h) => h.itemId),
      ["lifecycle-ui"],
    );
    assert.deepEqual(
      searchMessages(s.db, "33").hits.map((h) => h.itemId),
      ["lifecycle-ui"],
    );
    assert.ok(s.db.prepare("SELECT body FROM item_search_text WHERE item_rowid = ?").get(rowid) !== undefined);

    // Update UI -> different UI replaces old tokens cleanly.
    upsert.run(
      "lifecycle-ui",
      "assistant_message",
      JSON.stringify({
        kind: "assistant_message",
        text: '```suco-ui\n{"version":1,"fallbackText":"PhaseTwo 77 ops","root":{"type":"metric","label":"PhaseTwo","value":"hidden"}}\n```',
      }),
    );
    assert.deepEqual(searchMessages(s.db, "33 ops").hits, []);
    assert.deepEqual(
      searchMessages(s.db, "77 ops").hits.map((h) => h.itemId),
      ["lifecycle-ui"],
    );

    // Update UI -> plain removes sparse item_search_text row and indexes plain text.
    upsert.run(
      "lifecycle-ui",
      "assistant_message",
      JSON.stringify({ kind: "assistant_message", text: "PlainReplacementToken" }),
    );
    assert.equal(s.db.prepare("SELECT body FROM item_search_text WHERE item_rowid = ?").get(rowid), undefined);
    assert.deepEqual(searchMessages(s.db, "77 ops").hits, []);
    assert.deepEqual(
      searchMessages(s.db, "PlainReplacementToken").hits.map((h) => h.itemId),
      ["lifecycle-ui"],
    );

    // Update back to UI then convert to tool_call removes both FTS and item_search_text.
    upsert.run(
      "lifecycle-ui",
      "assistant_message",
      JSON.stringify({
        kind: "assistant_message",
        text: '```suco-ui\n{"version":1,"fallbackText":"BeforeToolKind","root":{"type":"text","content":"hidden"}}\n```',
      }),
    );
    assert.deepEqual(
      searchMessages(s.db, "BeforeToolKind").hits.map((h) => h.itemId),
      ["lifecycle-ui"],
    );
    upsert.run("lifecycle-ui", "tool_call", JSON.stringify({ kind: "tool_call", text: "BeforeToolKind" }));
    assert.equal(s.db.prepare("SELECT body FROM item_search_text WHERE item_rowid = ?").get(rowid), undefined);
    assert.deepEqual(searchMessages(s.db, "BeforeToolKind").hits, []);

    // Delete UI row cleans up both item_search_text and items_fts.
    const blocksRowid = (s.db.prepare("SELECT rowid FROM items WHERE id = ?").get(blocks3) as { rowid: number }).rowid;
    assert.ok(s.db.prepare("SELECT body FROM item_search_text WHERE item_rowid = ?").get(blocksRowid) !== undefined);
    s.db.prepare("DELETE FROM items WHERE id = ?").run(blocks3);
    assert.equal(s.db.prepare("SELECT body FROM item_search_text WHERE item_rowid = ?").get(blocksRowid), undefined);
    assert.deepEqual(searchMessages(s.db, "newest block").hits, []);
  });

  test("production query plans avoid full-table scan and content sorting, keep item_search_text sparse, and handle UI-scoped backfill", async () => {
    const s = setup();
    await s.thread("t1");
    await s.thread("t2");

    const bigPadding = "x".repeat(2048);
    for (let i = 0; i < 60; i++) {
      s.user("t1", `ordinary user message ${i} ${bigPadding}`);
      s.reply("t2", `ordinary assistant reply ${i} ${bigPadding}`);
    }
    let newestUiId = "";
    for (let i = 0; i < 40; i++) {
      newestUiId = s.reply(
        i % 2 === 0 ? "t1" : "t2",
        [
          "```suco-ui",
          JSON.stringify({
            initialState: { idx: i, base: 40 + (i === 39 ? 2 : 0) },
            title: `CardTitle${i}`,
            fallbackText: `${(40 + (i === 39 ? 2 : 0)) * 2} units`,
            root: {
              type: "stack",
              children: [
                { type: "metric", label: "Val", value: "{{doubled}} units" },
                { type: "text", content: `NoisePad ${bigPadding}` },
              ],
            },
          }),
          "```",
        ].join("\n"),
      );
    }

    // Sparse index invariant: only the 40 assistant UI messages exist in item_search_text; raw JSON keys are absent from FTS.
    assert.equal((s.db.prepare("SELECT count(*) AS n FROM item_search_text").get() as { n: number }).n, 40);
    assert.equal(
      (
        s.db.prepare("SELECT count(*) AS n FROM items_fts WHERE items_fts MATCH '\"initialState\"'").get() as {
          n: number;
        }
      ).n,
      0,
    );

    // 1. FTS mode plan & bytecode: drives from items_fts + items_search_marked, never scans items or sorts i.content.
    const ftsQuery = buildMessageSearchQuery(["84", "units"], true, true);
    assert.equal(ftsQuery.mode, "fts");
    const ftsPlan = s.db.prepare(`EXPLAIN QUERY PLAN ${ftsQuery.sql}`).all(...ftsQuery.params) as { detail: string }[];
    assert.ok(ftsPlan.some((p) => p.detail.includes("items_fts")));
    assert.ok(ftsPlan.some((p) => p.detail.includes("items_search_marked")));
    assert.ok(ftsPlan.some((p) => p.detail.includes("SEARCH i USING INTEGER PRIMARY KEY (rowid=?)")));
    assert.ok(
      !ftsPlan.some(
        (p) =>
          p.detail === "SCAN items" || p.detail.includes("items_search_order") || p.detail.includes("item_search_text"),
      ),
    );
    const ftsBytecode = s.db.prepare(`EXPLAIN ${ftsQuery.sql}`).all(...ftsQuery.params) as {
      opcode: string;
      p4: string | null;
    }[];
    const sorterInserts = ftsBytecode.filter((op) => op.opcode === "SorterInsert");
    assert.ok(sorterInserts.length >= 1);
    for (const op of sorterInserts) {
      assert.ok(op.p4 === "1" || op.p4 === "3", `SorterInsert must carry only lightweight sort keys, got ${op.p4}`);
    }

    // 2. Short mode plan: streams items_search_order with PK LEFT-JOIN to item_search_text and zero TEMP B-TREE.
    const shortQuery = buildMessageSearchQuery(["84"], true, true);
    assert.equal(shortQuery.mode, "short");
    const shortPlan = s.db.prepare(`EXPLAIN QUERY PLAN ${shortQuery.sql}`).all(...shortQuery.params) as {
      detail: string;
    }[];
    assert.ok(shortPlan.some((p) => p.detail.includes("items_search_order")));
    assert.ok(shortPlan.some((p) => p.detail.includes("SEARCH s USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN")));
    assert.ok(!shortPlan.some((p) => p.detail.includes("TEMP B-TREE") || p.detail === "SCAN i"));

    assert.deepEqual(
      searchMessages(s.db, "84 units").hits.map((h) => h.itemId),
      [newestUiId],
    );
    assert.deepEqual(
      searchMessages(s.db, "84").hits.map((h) => h.itemId),
      [newestUiId],
    );

    // 3. Backfill-fallback mode plan (including pending cursor range) & UI-scoped resumable backfill: preserves neighboring plain messages while catching up UI rows.
    const fallbackQuery = buildMessageSearchQuery(["84", "units"], true, false, { cursor: 10, target: 200 });
    assert.equal(fallbackQuery.mode, "backfill_fallback");
    const fallbackPlan = s.db.prepare(`EXPLAIN QUERY PLAN ${fallbackQuery.sql}`).all(...fallbackQuery.params) as {
      detail: string;
    }[];
    assert.ok(fallbackPlan.some((p) => p.detail.includes("items_search_order")));
    assert.ok(fallbackPlan.some((p) => p.detail.includes("SEARCH s USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN")));
    assert.ok(!fallbackPlan.some((p) => p.detail.includes("TEMP B-TREE") || p.detail === "SCAN i"));

    // Verify pending cursor range excludes stale s.body ONLY for (cursor, target] while reusing s.body for <= cursor and > target.
    const uiRows = s.db
      .prepare(
        "SELECT rowid, id FROM items WHERE kind = 'assistant_message' AND content LIKE '%suco-ui%' ORDER BY rowid ASC",
      )
      .all() as { rowid: number; id: string }[];
    assert.equal(uiRows.length, 40);
    const processedRow = uiRows[0]!;
    const pendingRow = uiRows[39]!;
    assert.equal(pendingRow.id, newestUiId);
    // Corrupt pendingRow's sparse projection with stale text and tag processedRow's sparse projection with a sentinel
    // to prove <= cursor reuses s.body while (cursor, target] falls back to live projection in both Stage 1 and Stage 2.
    s.db.prepare("UPDATE item_search_text SET body = 'STALE_PENDING_ONLY' WHERE item_rowid = ?").run(pendingRow.rowid);
    s.db
      .prepare("UPDATE item_search_text SET body = 'REUSED_PROCESSED_BODY' WHERE item_rowid = ?")
      .run(processedRow.rowid);
    s.db
      .prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)")
      .run(
        ITEMS_FTS_BACKFILL_META_KEY,
        JSON.stringify({ cursor: processedRow.rowid, target: pendingRow.rowid, scope: "ui" }),
      );
    assert.equal(isItemsFtsReady(s.db), false);
    assert.deepEqual(searchMessages(s.db, "STALE_PENDING_ONLY").hits, []);
    assert.deepEqual(
      searchMessages(s.db, "84 units").hits.map((h) => h.itemId),
      [newestUiId],
    );
    assert.deepEqual(
      searchMessages(s.db, "84").hits.map((h) => h.itemId),
      [newestUiId],
    );
    assert.deepEqual(
      searchMessages(s.db, "REUSED_PROCESSED_BODY").hits.map((h) => h.itemId),
      [processedRow.id],
    );

    const maxRowid = (s.db.prepare("SELECT max(rowid) AS m FROM items").get() as { m: number }).m;
    s.db.exec("DELETE FROM item_search_text");
    s.db
      .prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)")
      .run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: 0, target: maxRowid, scope: "ui" }));
    assert.equal(isItemsFtsReady(s.db), false);

    // Mid-backfill searches remain accurate for both unbackfilled UI rows and plain messages, without leaking raw JSON.
    assert.deepEqual(
      searchMessages(s.db, "84 units").hits.map((h) => h.itemId),
      [newestUiId],
    );
    assert.deepEqual(searchMessages(s.db, "initialState").hits, []);
    assert.equal(searchMessages(s.db, "ordinary user message 0").hits.length, 1);

    let uiSteps = 0;
    while (runItemsFtsBackfillStep(s.db, 10)) uiSteps++;
    assert.ok(uiSteps >= 3);
    assert.equal(isItemsFtsReady(s.db), true);
    assert.equal((s.db.prepare("SELECT count(*) AS n FROM item_search_text").get() as { n: number }).n, 40);
    // Neighboring plain messages remain indexed in items_fts after scope:"ui" backfill!
    assert.equal(searchMessages(s.db, "ordinary user message 0").hits.length, 1);
    assert.equal(searchMessages(s.db, "ordinary assistant reply 59").hits.length, 1);
    assert.deepEqual(
      searchMessages(s.db, "84 units").hits.map((h) => h.itemId),
      [newestUiId],
    );
  });

  test("preserves non-ASCII case-insensitive short/fallback matches on projected UI rows before and after backfill while keeping CJK/ASCII on SQL filtering", async () => {
    const s = setup();
    await s.thread("t1");

    const cyrillicUiId = s.reply(
      "t1",
      [
        "```suco-ui",
        JSON.stringify({
          version: 1,
          fallbackText: "Код: РФ",
          initialState: { region: "рф" },
          root: { type: "text", content: "Код: {{upper(region)}}" },
        }),
        "```",
      ].join("\n"),
    );
    const frenchUiId = s.reply(
      "t1",
      [
        "```suco-ui",
        JSON.stringify({
          version: 1,
          fallbackText: "Bienvenue à ÉCOLE normale",
          root: { type: "text", content: "Hidden" },
        }),
        "```",
      ].join("\n"),
    );
    const cjkUiId = s.reply(
      "t1",
      [
        "```suco-ui",
        JSON.stringify({
          version: 1,
          fallbackText: "北京节点正常",
          root: { type: "text", content: "Hidden" },
        }),
        "```",
      ].join("\n"),
    );
    const plainFrenchId = s.reply("t1", "Plain ÉCOLE message");

    const assertMatchesAndParity = (label: string) => {
      for (const [query, expectedId] of [
        ["рф", cyrillicUiId],
        ["é", frenchUiId],
        ["北京", cjkUiId],
      ] as const) {
        const globalRes = searchMessages(s.db, query);
        assert.deepEqual(
          globalRes.hits.map((h) => h.itemId),
          [expectedId],
          `${label}: global ⌘K hit for "${query}"`,
        );
        const inThread = searchThreadMessages(s.db, "t1", query);
        const matchingInThread = inThread.hits.find((h) => h.itemId === expectedId);
        assert.ok(matchingInThread, `${label}: ⌘F hit for "${query}"`);
        assert.equal(globalRes.hits[0]!.snippet, matchingInThread.snippet, `${label}: snippet parity for "${query}"`);
        assert.deepEqual(globalRes.hits[0]!.match, matchingInThread.match, `${label}: match parity for "${query}"`);
      }
      // Plain messages stay on existing ASCII case rule (non-UI plain "ÉCOLE" is not altered by UI non-ASCII case guard).
      assert.ok(!searchMessages(s.db, "é").hits.some((h) => h.itemId === plainFrenchId));
    };

    // 1. Query-builder SQL guard: only non-ASCII cased queries include `s.item_rowid IS NOT NULL`; CJK/ASCII/FTS do not.
    const cyrillicQuery = buildMessageSearchQuery(["рф"], true, true);
    assert.equal(cyrillicQuery.mode, "short");
    assert.ok(cyrillicQuery.sql.includes("OR s.item_rowid IS NOT NULL"));
    const cyrillicPlan = s.db.prepare(`EXPLAIN QUERY PLAN ${cyrillicQuery.sql}`).all(...cyrillicQuery.params) as {
      detail: string;
    }[];
    assert.ok(cyrillicPlan.some((p) => p.detail.includes("items_search_order")));
    assert.ok(cyrillicPlan.some((p) => p.detail.includes("SEARCH s USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN")));
    assert.ok(!cyrillicPlan.some((p) => p.detail.includes("TEMP B-TREE")));

    for (const q of [
      buildMessageSearchQuery(["北京"], true, true),
      buildMessageSearchQuery(["ok"], true, true),
      buildMessageSearchQuery(["84"], true, true),
      buildMessageSearchQuery(["😀😀"], true, true),
      buildMessageSearchQuery(["北京"], true, false),
      buildMessageSearchQuery(["école"], true, true),
    ]) {
      assert.ok(
        !q.sql.includes("OR s.item_rowid IS NOT NULL"),
        `mode=${q.mode} must not bypass SQL filtering with s.item_rowid IS NOT NULL`,
      );
    }
    assert.ok(buildMessageSearchQuery(["рф"], true, false).sql.includes("OR s.item_rowid IS NOT NULL"));

    // 2. Ready (post-backfill / trigger-projected) state.
    assertMatchesAndParity("ready");

    // 3. Pending backfill state: unbackfilled rows (`s.item_rowid IS NULL`), partially backfilled rows, and post-backfill.
    const maxRowid = (s.db.prepare("SELECT max(rowid) AS m FROM items").get() as { m: number }).m;
    s.db.exec("DELETE FROM item_search_text");
    s.db
      .prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)")
      .run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: 0, target: maxRowid, scope: "ui" }));
    assert.equal(isItemsFtsReady(s.db), false);
    assertMatchesAndParity("before-backfill");

    // Partial backfill: first UI row projected (s.item_rowid IS NOT NULL), remaining UI rows still unbackfilled.
    assert.equal(runItemsFtsBackfillStep(s.db, 1), true);
    assert.equal((s.db.prepare("SELECT count(*) AS n FROM item_search_text").get() as { n: number }).n, 1);
    assertMatchesAndParity("mid-backfill");

    while (runItemsFtsBackfillStep(s.db, 1)) {
      // drain remaining UI rows
    }
    assert.equal(isItemsFtsReady(s.db), true);
    assertMatchesAndParity("after-backfill");
  });
});

describe("snippetOf", () => {
  test("flattens lines and keeps surrogate pairs whole at a cut", () => {
    assert.deepEqual(snippetOf("第一行\n\n  第二行 找我", "找我"), {
      snippet: "第一行 第二行 找我",
      match: { start: 8, length: 2 },
    });
    const emoji = "😀".repeat(100);
    const cut = snippetOf(`${emoji}找我`, "找我")!;
    assert.ok(!/[\uD800-\uDBFF]$|^…?[\uDC00-\uDFFF]/.test(cut.snippet.replace(/…$/, "")));
    assert.equal(cut.snippet.slice(cut.match!.start, cut.match!.start + 2), "找我");
    assert.equal(snippetOf("abc", "zzz"), null);
  });
});

describe("thread.search (in-thread ⌘F)", () => {
  test("searches only the requested thread, ordered by ordinal DESC, with beforeOrdinal pagination and hasMore", async () => {
    const s = setup();
    await s.thread("t1");
    await s.thread("t2");
    const m1 = s.user("t1", "第一次提到 内存优化 指标");
    s.reply("t2", "另一个会话的 内存优化 不应出现");
    const m2 = s.reply("t1", "第二次分析 内存优化 方案");
    const m3 = s.user("t1", "第三次确认 内存优化 完成");

    const all = searchThreadMessages(s.db, "t1", "内存优化");
    assert.deepEqual(
      all.hits.map((h) => h.itemId),
      [m3, m2, m1],
    );
    assert.equal(all.hasMore, false);
    assert.ok(all.hits[0]!.ordinal > all.hits[1]!.ordinal && all.hits[1]!.ordinal > all.hits[2]!.ordinal);

    // Paginate newest-first using limit + beforeOrdinal.
    const page1 = searchThreadMessages(s.db, "t1", "内存优化", { limit: 2 });
    assert.deepEqual(
      page1.hits.map((h) => h.itemId),
      [m3, m2],
    );
    assert.equal(page1.hasMore, true);

    const page2 = searchThreadMessages(s.db, "t1", "内存优化", {
      beforeOrdinal: page1.hits.at(-1)!.ordinal,
      limit: 2,
    });
    assert.deepEqual(
      page2.hits.map((h) => h.itemId),
      [m1],
    );
    assert.equal(page2.hasMore, false);

    // No match returns empty hits with hasMore=false.
    assert.deepEqual(searchThreadMessages(s.db, "t1", "完全不存在的词"), { hits: [], hasMore: false });
  });

  test("excludes rolled-back items while keeping pre-rollback surviving items (< ordinal_floor) and post-rollback items", async () => {
    const s = setup();
    await s.thread("t1");
    const insertTurn = (id: string, ordinal: number) =>
      s.db
        .prepare(
          `INSERT INTO turns (workspace_id, workspace_version, id, thread_id, ordinal, status, requested_by, model, created_at)
           VALUES ('w', 1, ?, 't1', ?, 'completed', 'user', ?, 1000)`,
        )
        .run(id, ordinal, JSON.stringify(THREAD_DEFAULTS.model));
    const insertItem = (id: string, turnId: string, ordinal: number, kind: string, text: string) =>
      s.db
        .prepare(
          `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
           VALUES (?, 't1', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          turnId,
          ordinal,
          kind,
          JSON.stringify(
            kind === "user_message"
              ? { kind, text, resources: [], origin: "user", taskId: null, references: [] }
              : { kind, text },
          ),
          1000 + ordinal,
          1000 + ordinal,
        );

    insertTurn("turn-1", 1);
    insertItem("keep-1", "turn-1", 1, "user_message", "保留历史 keyword alpha");
    insertTurn("turn-2", 2);
    insertItem("drop-2", "turn-2", 4, "assistant_message", "已回滚幽灵 keyword beta");

    // Project a real rollback of turn 2: raises threads.ordinal_floor to 4 and deletes turn-2 items + items_fts rows.
    projectHostEvent(s.db, {
      sequence: 10,
      eventId: "e-rb",
      occurredAt: 2000,
      commandId: null,
      type: "thread.rolledBack",
      payload: {
        threadId: "t1",
        fromTurnOrdinal: 2,
        fromOrdinal: 4,
        conversations: [],
        contextClearPending: false,
        promoted: [],
        lastTaskNumber: null,
        rolledBackAt: 2000,
      },
    });
    const floor = (s.db.prepare("SELECT ordinal_floor FROM threads WHERE id = 't1'").get() as { ordinal_floor: number })
      .ordinal_floor;
    assert.equal(floor, 4);

    // Post-rollback turn gets ordinal > ordinal_floor.
    insertTurn("turn-3", 3);
    insertItem("after-3", "turn-3", 5, "assistant_message", "回滚后新增 keyword gamma");

    const res = searchThreadMessages(s.db, "t1", "keyword");
    assert.deepEqual(
      res.hits.map((h) => h.itemId),
      ["after-3", "keep-1"],
    );
    assert.deepEqual(searchThreadMessages(s.db, "t1", "已回滚幽灵").hits, []);
  });

  test("supports side chats, child threads, short queries, hidden markers, and suco-ui fenced blocks", async () => {
    const s = setup();
    await s.thread("main");
    // Create a side chat directly via projector/table to mirror origin = 'side'.
    s.db
      .prepare(
        `INSERT INTO threads (id, project_id, workspace_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('side-1', NULL, 'w', 'side', 'main', 'main', 1, 'side', ?, 'ask', 1000, 1000)`,
      )
      .run(JSON.stringify(THREAD_DEFAULTS.model));
    const sideMsg = s.user("side-1", "旁聊短词 OK 与 @Codex Sol" + modelMention("codex", "sol") + "，确认");
    const uiMsg = s.reply(
      "side-1",
      '```suco-ui\n{"version":1,"title":"Q4 内存看板","root":{"type":"metric","label":"RSS","value":"59 MB"}}\n```',
    );

    // Global threads.search skips side chats, while in-thread searchThreadMessages finds them.
    assert.deepEqual(searchMessages(s.db, "Q4 内存看板").hits, []);
    assert.deepEqual(
      searchThreadMessages(s.db, "side-1", "Q4 内存看板").hits.map((h) => h.itemId),
      [uiMsg],
    );
    // Short (<3 code point) query uses single-thread substring filter and finds ASCII case-insensitively.
    assert.deepEqual(
      searchThreadMessages(s.db, "side-1", "ok").hits.map((h) => h.itemId),
      [sideMsg],
    );
    // Hidden markers never leak into matches, while visible text across markers still matches.
    assert.deepEqual(searchThreadMessages(s.db, "side-1", "suco-model").hits, []);
    assert.deepEqual(
      searchThreadMessages(s.db, "side-1", "Sol，").hits.map((h) => h.itemId),
      [sideMsg],
    );
  });

  test("M8 + M10: projects legacy read-only summaries, structured blocks fallbackText, and non-ASCII short queries accurately", async () => {
    const s = setup();
    await s.thread("t1");
    const uiFenceId = s.reply(
      "t1",
      [
        "Below is the dashboard:",
        "```suco-ui",
        JSON.stringify({
          initialState: { mode: "compact", showSecret: false },
          title: "Footprint ({{mode}})",
          fallbackText: "Memory Footprint Summary 59 MB",
          root: {
            type: "stack",
            children: [
              { type: "metric", label: "RSS", value: "59 MB" },
              { type: "text", content: "HiddenBranchOnly", visibleWhen: { stateKey: "showSecret", equals: true } },
            ],
          },
        }),
        "```",
      ].join("\n"),
    );
    const blockMsgId = s.item("t1", {
      kind: "assistant_message",
      text: "Check attachment:",
      blocks: [
        {
          type: "vendor.future_map",
          version: 9,
          payload: { internalGeoHash: "wx4g0b" },
          fallbackText: "Beijing 39.9N 116.4E",
        },
      ],
    });
    const frenchId = s.reply("t1", "Bienvenue à ÉCOLE normale");

    // Read-only summary matches, while raw JSON key `initialState`, templated title, and hidden branch never match.
    assert.deepEqual(
      searchThreadMessages(s.db, "t1", "Memory Footprint Summary").hits.map((h) => h.itemId),
      [uiFenceId],
    );
    assert.deepEqual(searchThreadMessages(s.db, "t1", "Footprint (compact)").hits, []);
    assert.deepEqual(searchThreadMessages(s.db, "t1", "initialState").hits, []);
    assert.deepEqual(searchThreadMessages(s.db, "t1", "HiddenBranchOnly").hits, []);

    // Unknown block type matches via fallbackText, never via opaque payload keys.
    assert.deepEqual(
      searchThreadMessages(s.db, "t1", "Beijing 39.9N").hits.map((h) => h.itemId),
      [blockMsgId],
    );
    assert.deepEqual(searchThreadMessages(s.db, "t1", "wx4g0b").hits, []);

    // ASCII short query (<3 code points) still reaches suco-ui / blocks supplemental candidates.
    assert.deepEqual(
      searchThreadMessages(s.db, "t1", "59").hits.map((h) => h.itemId),
      [uiFenceId],
    );

    // Non-ASCII short query (`é` against `ÉCOLE`) matches case-insensitively via JS toLowerCase().
    const accentHit = searchThreadMessages(s.db, "t1", "é");
    assert.deepEqual(
      accentHit.hits.map((h) => h.itemId),
      [frenchId],
    );
    assert.ok(accentHit.hits[0]!.match !== null);
  });

  test("M10: production candidate query plans avoid full-table SCAN, exclude i.content from sorting, and handle large corpus limit=1", async () => {
    const s = setup();
    await s.thread("t1");
    await s.thread("t2");
    const bigPad = "padding ".repeat(800);
    let newestId = "";
    for (let i = 0; i < 60; i++) {
      s.reply("t2", `other thread needle ${i} ${bigPad}`);
      newestId = s.reply("t1", `target thread needle ${i} ${bigPad}`);
    }

    // Verify actual production SQL plans across all 4 query modes (fts, short, thread_scan, backfill_fallback).
    for (const ftsTerms of [["needle"], ["école"], ["code\u0000中文"], ["84", "units"], ["abi"], ["token"]] as const) {
      const ftsQuery = buildThreadSearchCandidateQuery("t1", Number.MAX_SAFE_INTEGER, ftsTerms, true);
      assert.equal(ftsQuery.mode, "fts", `expected fts mode for ${JSON.stringify(ftsTerms)}`);
      assert.equal(ftsQuery.sql.toLowerCase().includes("select i.ordinal as ord, i.rowid as rid"), true);
      // Ready FTS must not pull every assistant UI/blocks row in the supplemental UNION branch,
      // and must never pass embedded NUL to FTS5 MATCH.
      assert.ok(
        !ftsQuery.sql.includes("suco-ui") && !ftsQuery.sql.includes("openui") && !ftsQuery.sql.includes('"blocks"'),
      );
      assert.ok(!String(ftsQuery.params[0]).includes("\0"));
      const ftsPlan = s.db.prepare(`EXPLAIN QUERY PLAN ${ftsQuery.sql}`).all(...ftsQuery.params) as {
        detail: string;
      }[];
      assert.ok(ftsPlan.some((p) => p.detail.includes("items_fts")));
      assert.ok(ftsPlan.some((p) => p.detail.includes("SEARCH i USING INTEGER PRIMARY KEY (rowid=?)")));
      assert.ok(
        ftsPlan.some((p) => p.detail.includes("SEARCH i USING INDEX") && p.detail.includes("thread_id=?")),
        `FTS supplemental branch must use thread_id index: ${JSON.stringify(ftsPlan)}`,
      );
      assert.ok(ftsPlan.some((p) => p.detail.includes("SEARCH s USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN")));
      assert.ok(!ftsPlan.some((p) => p.detail === "SCAN items" || p.detail.includes("items_search_order")));

      // Verify SQLite VM SorterInsert in FTS mode sorts ONLY the 2 lightweight columns (ord, rid), never i.content.
      const ftsBytecode = s.db.prepare(`EXPLAIN ${ftsQuery.sql}`).all(...ftsQuery.params) as {
        opcode: string;
        p4: string | null;
      }[];
      const sorterInserts = ftsBytecode.filter((op) => op.opcode === "SorterInsert");
      assert.ok(sorterInserts.length >= 1);
      for (const op of sorterInserts) {
        assert.equal(op.p4, "2", `SorterInsert must carry only (ord, rid), got ${op.p4}`);
      }
    }

    for (const [terms, ftsReady, pendingRange, expectedMode, expectJoin] of [
      [["ok"], true, null, "short", true],
      [["北京"], true, null, "short", true],
      [["😀😀"], true, null, "short", true],
      [["k值"], true, null, "short", true],
      [["éco"], true, null, "short", true],
      [["a\u0000b"], true, null, "short", true],
      [["i"], true, null, "short", true],
      [["k"], true, null, "short", true],
      [["é"], true, null, "thread_scan", false],
      [["ქარ"], true, null, "thread_scan", false],
      [["рф"], false, { cursor: 10, target: 200 }, "thread_scan", false],
      [["needle"], false, { cursor: 10, target: 200 }, "backfill_fallback", true],
      [["北京"], false, { cursor: 10, target: 200 }, "backfill_fallback", true],
      [["k值"], false, { cursor: 10, target: 200 }, "backfill_fallback", true],
      [["abi"], false, { cursor: 10, target: 200 }, "backfill_fallback", true],
    ] as const) {
      const q = buildThreadSearchCandidateQuery("t1", Number.MAX_SAFE_INTEGER, terms, ftsReady, pendingRange);
      assert.equal(
        q.mode,
        expectedMode,
        `expected ${expectedMode} for ${JSON.stringify(terms)} (ftsReady=${ftsReady})`,
      );
      if (expectedMode === "short") {
        assert.ok(!q.sql.includes("suco-ui") && !q.sql.includes("openui") && !q.sql.includes('"blocks"'));
      }
      if (expectedMode === "backfill_fallback") {
        assert.ok(q.sql.includes("i.rowid <= ? OR i.rowid > ?"));
        assert.ok(q.sql.includes("s.item_rowid IS NULL"));
      }
      const plan = s.db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as { detail: string }[];
      assert.ok(
        plan.some((p) => p.detail.includes("SEARCH i USING INDEX") && p.detail.includes("thread_id=?")),
        `${expectedMode} plan must use (thread_id, ordinal) index: ${JSON.stringify(plan)}`,
      );
      if (expectJoin) {
        assert.ok(plan.some((p) => p.detail.includes("SEARCH s USING INTEGER PRIMARY KEY (rowid=?) LEFT-JOIN")));
      }
      assert.ok(
        !plan.some(
          (p) => p.detail.includes("TEMP B-TREE") || p.detail === "SCAN i" || p.detail.includes("items_search_order"),
        ),
      );
    }

    // Large corpus with limit=1 returns only the newest hit in t1 and signals hasMore=true cleanly.
    const one = searchThreadMessages(s.db, "t1", "needle", { limit: 1 });
    assert.equal(one.hits.length, 1);
    assert.equal(one.hits[0]!.itemId, newestId);
    assert.equal(one.hasMore, true);
  });

  test("RPC handler enforces read scope, params schema, and requireThread existence check", async () => {
    const s = setup();
    await s.thread("t1");
    const msgId = s.reply("t1", "RPC thread.search smoke hit");

    assert.equal(RpcMethods["thread.search"].scope, "read");
    const params = RpcMethods["thread.search"].params;
    assert.equal(params.parse({ threadId: "t1", query: "  smoke  " }).query, "smoke");
    assert.equal(params.safeParse({ threadId: "t1", query: "   " }).success, false);
    assert.equal(params.safeParse({ threadId: "t1", query: "x".repeat(201) }).success, false);
    assert.equal(params.safeParse({ threadId: "t1", query: "\uD800" }).success, false);
    assert.equal(params.safeParse({ threadId: "t1", query: "x", beforeOrdinal: 0 }).success, false);
    assert.equal(params.safeParse({ threadId: "t1", query: "x", limit: 0 }).success, false);
    assert.equal(
      params.safeParse({ threadId: "t1", query: "x", limit: IN_THREAD_SEARCH_MAX_RESULTS + 1 }).success,
      false,
    );
    assert.equal(params.safeParse({ threadId: "t1", query: "x", extraField: 1 }).success, false);

    const res = await s.handlers["thread.search"]({ threadId: "t1", query: "smoke" });
    assert.equal(res.hasMore, false);
    assert.deepEqual(
      res.hits.map((h) => h.itemId),
      [msgId],
    );

    await assert.rejects(
      () => s.handlers["thread.search"]({ threadId: "missing-thread", query: "smoke" }),
      InvalidRequest,
    );
  });

  test("Stage 4: thread.search indexes compliant static root flowcharts while degrading nested/dynamic legacy blocks to summaries", async () => {
    const s = setup();
    await s.thread("t-s2");
    const staticFlowId = s.reply(
      "t-s2",
      [
        "系统架构拓扑：",
        "```suco-ui",
        JSON.stringify({
          version: 1,
          fallbackText: "静态拓扑摘要",
          root: {
            type: "flowchart",
            title: "分布式推理拓扑",
            direction: "LR",
            nodes: [
              { id: "gw", label: "网关节点", subtitle: "TLS 终结" },
              { id: "wk", label: "推理集群", subtitle: "GPU 池" },
            ],
            edges: [{ from: "gw", to: "wk", label: "gRPC 双向流" }],
          },
        }),
        "```",
      ].join("\n"),
    );
    const nestedDynamicId = s.reply(
      "t-s2",
      [
        "检查清单：",
        "```suco-ui",
        JSON.stringify({
          version: 1,
          fallbackText: "上线灰度摘要",
          initialState: { showHidden: false },
          root: {
            type: "stack",
            children: [
              {
                type: "taskList",
                title: "上线步骤",
                items: [{ id: "s1", label: "灰度切流", status: "in_progress", detail: "10% 权重" }],
              },
              {
                type: "button",
                label: "立即确认发布",
                action: { kind: "submit", actionId: "ship_now", message: "SECRET_SUBMIT_TEMPLATE_ONLY" },
              },
              {
                type: "text",
                content: "HIDDEN_STAGE2_BRANCH",
                visibleWhen: { stateKey: "showHidden", equals: true },
              },
            ],
          },
        }),
        "```",
      ].join("\n"),
    );

    for (const q of ["分布式推理拓扑", "网关节点", "TLS 终结", "gRPC 双向流"]) {
      assert.deepEqual(
        searchThreadMessages(s.db, "t-s2", q).hits.map((h) => h.itemId),
        [staticFlowId],
        `expected thread.search hit for "${q}"`,
      );
    }
    assert.deepEqual(
      searchThreadMessages(s.db, "t-s2", "上线灰度摘要").hits.map((h) => h.itemId),
      [nestedDynamicId],
    );

    // Retired dynamic card controls/branches, non-visible submit templates, and raw JSON/layout keys never match.
    for (const excluded of [
      "灰度切流",
      "立即确认发布",
      "HIDDEN_STAGE2_BRANCH",
      "SECRET_SUBMIT_TEMPLATE_ONLY",
      "arrowDirection",
      "isBackEdge",
    ]) {
      assert.deepEqual(
        searchThreadMessages(s.db, "t-s2", excluded).hits,
        [],
        `must not match excluded text "${excluded}"`,
      );
    }
  });

  test("OpenUI: threads.search (⌘K) and thread.search (⌘F) index deterministic visible OpenUI text and exclude hidden branches, overlays, submit payloads, and volatile expressions", async () => {
    const s = setup();
    await s.thread("t-openui-search");
    const msgId = s.reply(
      "t-openui-search",
      [
        "排班卡片如下：",
        "```openui",
        "$rain = false",
        "root = Card([hdr, sub, vis, pop, btn, dyn])",
        'hdr = Title("星光市集排班表", "md")',
        'sub = Text("共12个摊位")',
        'vis = Text($rain ? "HIDDEN_RAIN_BRANCH" : "晴天外摆主会场")',
        'pop = Popover("查看说明", [Text("HIDDEN_POPOVER_BODY")])',
        'btn = SubmitButton("确认排班方案", "confirm_market_plan", "HIDDEN_SUBMIT_PAYLOAD", "primary")',
        'dyn = Text(@Today() == "2099-01-01" ? "HIDDEN_VOLATILE_YES" : "HIDDEN_VOLATILE_NO")',
        "```",
      ].join("\n"),
    );

    for (const q of ["星光市集排班表", "共12个摊位", "晴天外摆主会场", "查看说明", "确认排班方案"]) {
      assert.deepEqual(
        searchMessages(s.db, q).hits.map((h) => h.itemId),
        [msgId],
        `expected threads.search hit for "${q}"`,
      );
      assert.deepEqual(
        searchThreadMessages(s.db, "t-openui-search", q).hits.map((h) => h.itemId),
        [msgId],
        `expected thread.search hit for "${q}"`,
      );
    }

    for (const excluded of [
      "HIDDEN_RAIN_BRANCH",
      "HIDDEN_POPOVER_BODY",
      "HIDDEN_SUBMIT_PAYLOAD",
      "confirm_market_plan",
      "HIDDEN_VOLATILE_YES",
      "HIDDEN_VOLATILE_NO",
      "CardHeader",
    ]) {
      assert.deepEqual(searchMessages(s.db, excluded).hits, [], `threads.search must exclude "${excluded}"`);
      assert.deepEqual(
        searchThreadMessages(s.db, "t-openui-search", excluded).hits,
        [],
        `thread.search must exclude "${excluded}"`,
      );
    }
  });

  test("reuses trusted item_search_text without re-evaluating OpenUI or legacy UI across FTS, short CJK, short ASCII, and non-ASCII cased queries", async () => {
    const s = setup();
    await s.thread("t-reuse");
    const envId = (s.db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get() as { value: string })
      .value;

    const openUiId = s.reply(
      "t-reuse",
      [
        "```openui",
        'rows = [{ name: "OPENUI_LIVE_ORIGINAL 原文 71 ЁЖ" }]',
        'root = Card([@Each(rows, "r", Text(r.name))])',
        "```",
      ].join("\n"),
    );
    const legacyUiId = s.reply(
      "t-reuse",
      [
        "```suco-ui",
        JSON.stringify({
          version: 1,
          fallbackText: "LEGACY_LIVE_ORIGINAL 旧图 72 ЁЛ",
          root: { type: "text", content: "HIDDEN_LEGACY_DYNAMIC" },
        }),
        "```",
      ].join("\n"),
    );
    const multilineUiId = s.reply(
      "t-reuse",
      ["```openui", 'root = Card([Text("跨行首段"), Text("跨行尾段")])', "```"].join("\n"),
    );
    const plainFrenchId = s.reply("t-reuse", "Bienvenue à ÉCOLE normale");
    const markedUserId = s.user("t-reuse", `请问 @Codex Sol${modelMention("codex", "sol")}，确认`, {
      resources: [
        {
          kind: "user_input",
          environmentId: envId,
          inputId: "22222222-2222-4222-8222-222222222222",
          name: "design-spec.pdf",
          mime: "application/pdf",
          size: 16,
          blobDigest: "b".repeat(64),
          mediaKind: "file",
        },
      ],
    });

    // Replace sparse projection & FTS body for the two UI messages with sentinel projections while keeping
    // raw items.content untouched: any hit on the original text would prove Stage 2 re-evaluated the UI block.
    const rowidOf = (id: string) =>
      (s.db.prepare("SELECT rowid FROM items WHERE id = ?").get(id) as { rowid: number }).rowid;
    const setTrustedProjection = (id: string, body: string) => {
      const rid = rowidOf(id);
      const delFts = s.db.prepare("DELETE FROM items_fts WHERE rowid = ?");
      const insFts = s.db.prepare("INSERT INTO items_fts(rowid, body) VALUES (?, ?)");
      delFts.setReadBigInts(true);
      insFts.setReadBigInts(true);
      s.db.prepare("UPDATE item_search_text SET body = ? WHERE item_rowid = ?").run(body, rid);
      delFts.run(rid);
      insFts.run(rid, body);
    };

    setTrustedProjection(openUiId, "SENTINEL_OPENUI_ONLY 哨兵甲 91 РФ");
    setTrustedProjection(legacyUiId, "SENTINEL_LEGACY_ONLY 哨兵乙 92 ДЖ");

    // FTS (>= 3 code points), short CJK, short ASCII, and non-ASCII cased all reuse trusted item_search_text.
    for (const [query, expectedId] of [
      ["SENTINEL_OPENUI_ONLY", openUiId],
      ["SENTINEL_LEGACY_ONLY", legacyUiId],
      ["哨兵甲", openUiId],
      ["甲", openUiId],
      ["哨兵", legacyUiId], // newest first (legacyUiId > openUiId) -> check first hit below
      ["91", openUiId],
      ["92", legacyUiId],
      ["рф", openUiId],
      ["дж", legacyUiId],
    ] as const) {
      const res = searchThreadMessages(s.db, "t-reuse", query);
      if (query === "哨兵") {
        assert.deepEqual(
          res.hits.map((h) => h.itemId),
          [legacyUiId, openUiId],
        );
      } else {
        assert.deepEqual(
          res.hits.map((h) => h.itemId),
          [expectedId],
          `expected sentinel hit for "${query}"`,
        );
      }
    }

    // Original un-projected raw OpenUI / legacy UI content is never re-evaluated when trusted projection exists.
    for (const rawOnly of ["OPENUI_LIVE_ORIGINAL", "原文", "71", "ёж", "LEGACY_LIVE_ORIGINAL", "旧图", "72", "ёл"]) {
      assert.deepEqual(
        searchThreadMessages(s.db, "t-reuse", rawOnly).hits,
        [],
        `must not re-evaluate trusted UI row for "${rawOnly}"`,
      );
    }

    // Plain non-ASCII cased, hidden markers, attachments (long & short), and cross-line UI text stay intact.
    assert.deepEqual(
      searchThreadMessages(s.db, "t-reuse", "é").hits.map((h) => h.itemId),
      [plainFrenchId],
    );
    assert.deepEqual(
      searchThreadMessages(s.db, "t-reuse", "Sol，").hits.map((h) => h.itemId),
      [markedUserId],
    );
    assert.deepEqual(searchThreadMessages(s.db, "t-reuse", "suco-model").hits, []);
    assert.deepEqual(
      searchThreadMessages(s.db, "t-reuse", "design-spec").hits.map((h) => h.itemId),
      [markedUserId],
    );
    assert.deepEqual(
      searchThreadMessages(s.db, "t-reuse", "pd").hits.map((h) => h.itemId),
      [markedUserId],
    );
    assert.deepEqual(
      searchThreadMessages(s.db, "t-reuse", "跨行首段 跨行尾段").hits.map((h) => h.itemId),
      [multilineUiId],
    );
  });

  test("partial backfill trusts <= cursor and > target projections while live-computing (cursor, target] across query modes, pagination, side chats, and archived threads", async () => {
    const s = setup();
    await s.thread("t-bf");
    await s.thread("t-arch");
    s.db
      .prepare(
        `INSERT INTO threads (id, project_id, workspace_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('t-side', NULL, 'w', 'side', 't-bf', 't-bf', 1, 'side', ?, 'ask', 1000, 1000)`,
      )
      .run(JSON.stringify(THREAD_DEFAULTS.model));

    const processedId = s.reply(
      "t-bf",
      ["```openui", 'root = Card([Text("PROCESSED_RAW_SHOULD_NOT_RECOMPUTE 共享词")])', "```"].join("\n"),
    );
    const pendingOpenUiId = s.reply(
      "t-bf",
      [
        "```openui",
        "$hide = false",
        'root = Card([Text("LIVE_PENDING_OPENUI 待回填 42 БГ 共享词"), Text($hide ? "HIDDEN_PENDING_BRANCH" : "VISIBLE_PENDING_BRANCH")])',
        "```",
      ].join("\n"),
    );
    const pendingLegacyId = s.reply(
      "t-bf",
      [
        "```suco-ui",
        JSON.stringify({
          version: 1,
          fallbackText: "LIVE_PENDING_LEGACY 共享词",
          root: { type: "text", content: "RETIRED_PENDING_BODY" },
        }),
        "```",
      ].join("\n"),
    );
    const sidePendingId = s.reply(
      "t-side",
      ["```openui", 'root = Card([Text("SIDE_PENDING_LIVE")])', "```"].join("\n"),
    );
    const archPendingId = s.reply(
      "t-arch",
      ["```openui", 'root = Card([Text("ARCH_PENDING_LIVE")])', "```"].join("\n"),
    );
    await s.run({ type: "thread.archive", threadId: "t-arch", includeChildren: true });

    const rowidOf = (id: string) =>
      (s.db.prepare("SELECT rowid FROM items WHERE id = ?").get(id) as { rowid: number }).rowid;
    const processedRid = rowidOf(processedId);
    const pendingOpenUiRid = rowidOf(pendingOpenUiId);
    const pendingLegacyRid = rowidOf(pendingLegacyId);
    const sidePendingRid = rowidOf(sidePendingId);
    const archPendingRid = rowidOf(archPendingId);

    // Seed sentinels on <= cursor and stale pre-upgrade projections on (cursor, target].
    s.db
      .prepare("UPDATE item_search_text SET body = ? WHERE item_rowid = ?")
      .run("REUSED_PROCESSED_UI 已覆盖 31 РФ 共享词", processedRid);
    s.db
      .prepare("UPDATE item_search_text SET body = ? WHERE item_rowid = ?")
      .run("STALE_PENDING_OPENUI 旧投影 88 ЪЫ", pendingOpenUiRid);
    s.db
      .prepare("UPDATE item_search_text SET body = ? WHERE item_rowid = ?")
      .run("STALE_PENDING_LEGACY", pendingLegacyRid);
    s.db
      .prepare("UPDATE item_search_text SET body = ? WHERE item_rowid = ?")
      .run("STALE_SIDE_PROJECTION", sidePendingRid);
    s.db
      .prepare("UPDATE item_search_text SET body = ? WHERE item_rowid = ?")
      .run("STALE_ARCH_PROJECTION", archPendingRid);

    const targetRid = archPendingRid;
    s.db
      .prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)")
      .run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: processedRid, target: targetRid, scope: "ui" }));
    assert.equal(isItemsFtsReady(s.db), false);

    // Insert a post-upgrade row (> target) and tag its sparse projection with a sentinel.
    const postUpgradeId = s.reply(
      "t-bf",
      ["```openui", 'root = Card([Text("POST_UPGRADE_RAW_SHOULD_NOT_RECOMPUTE 共享词")])', "```"].join("\n"),
    );
    const postUpgradeRid = rowidOf(postUpgradeId);
    assert.ok(postUpgradeRid > targetRid);
    s.db
      .prepare("UPDATE item_search_text SET body = ? WHERE item_rowid = ?")
      .run("REUSED_NEW_UI 新写入 53 ДЖ 共享词", postUpgradeRid);

    const assertMidBackfill = (label: string) => {
      // 1. <= cursor and > target reuse their trusted sparse projections without re-evaluating items.content.
      for (const [query, expectedId] of [
        ["REUSED_PROCESSED_UI", processedId],
        ["已覆盖", processedId],
        ["覆盖", processedId],
        ["31", processedId],
        ["рф", processedId],
        ["REUSED_NEW_UI", postUpgradeId],
        ["新写入", postUpgradeId],
        ["写入", postUpgradeId],
        ["53", postUpgradeId],
        ["дж", postUpgradeId],
      ] as const) {
        assert.deepEqual(
          searchThreadMessages(s.db, "t-bf", query).hits.map((h) => h.itemId),
          [expectedId],
          `${label}: trusted reuse for "${query}"`,
        );
      }
      assert.deepEqual(searchThreadMessages(s.db, "t-bf", "PROCESSED_RAW_SHOULD_NOT_RECOMPUTE").hits, []);
      assert.deepEqual(searchThreadMessages(s.db, "t-bf", "POST_UPGRADE_RAW_SHOULD_NOT_RECOMPUTE").hits, []);

      // 2. (cursor, target] treats stale projections as invalid and computes fresh visible text live.
      for (const stale of [
        "STALE_PENDING_OPENUI",
        "旧投影",
        "88",
        "ъы",
        "STALE_PENDING_LEGACY",
        "HIDDEN_PENDING_BRANCH",
        "RETIRED_PENDING_BODY",
      ]) {
        assert.deepEqual(
          searchThreadMessages(s.db, "t-bf", stale).hits,
          [],
          `${label}: reject stale/hidden "${stale}"`,
        );
      }
      for (const [query, expectedId] of [
        ["LIVE_PENDING_OPENUI", pendingOpenUiId],
        ["待回填", pendingOpenUiId],
        ["回填", pendingOpenUiId],
        ["42", pendingOpenUiId],
        ["бг", pendingOpenUiId],
        ["LIVE_PENDING_LEGACY", pendingLegacyId],
      ] as const) {
        assert.deepEqual(
          searchThreadMessages(s.db, "t-bf", query).hits.map((h) => h.itemId),
          [expectedId],
          `${label}: live pending match for "${query}"`,
        );
      }

      // 3. Ordering & beforeOrdinal pagination stay exact across > target, (cursor, target], and <= cursor.
      const page1 = searchThreadMessages(s.db, "t-bf", "共享词", { limit: 2 });
      assert.deepEqual(
        page1.hits.map((h) => h.itemId),
        [postUpgradeId, pendingLegacyId],
      );
      assert.equal(page1.hasMore, true);
      const page2 = searchThreadMessages(s.db, "t-bf", "共享词", {
        beforeOrdinal: page1.hits.at(-1)!.ordinal,
        limit: 2,
      });
      assert.deepEqual(
        page2.hits.map((h) => h.itemId),
        [pendingOpenUiId, processedId],
      );
      assert.equal(page2.hasMore, false);

      // 4. Side chats and archived threads honor the exact same pending-range live fallback in ⌘F.
      assert.deepEqual(searchThreadMessages(s.db, "t-side", "STALE_SIDE_PROJECTION").hits, []);
      assert.deepEqual(
        searchThreadMessages(s.db, "t-side", "SIDE_PENDING_LIVE").hits.map((h) => h.itemId),
        [sidePendingId],
      );
      assert.deepEqual(searchThreadMessages(s.db, "t-arch", "STALE_ARCH_PROJECTION").hits, []);
      assert.deepEqual(
        searchThreadMessages(s.db, "t-arch", "ARCH_PENDING_LIVE").hits.map((h) => h.itemId),
        [archPendingId],
      );
    };

    assertMidBackfill("scope:ui");

    // Same guarantees hold for `scope: "all"` pending backfill.
    s.db
      .prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)")
      .run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: processedRid, target: targetRid, scope: "all" }));
    assertMidBackfill("scope:all");

    // Switch back to scope: "ui" and drain chunk by chunk until ready; stale entries are replaced in FTS + item_search_text.
    s.db
      .prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)")
      .run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: processedRid, target: targetRid, scope: "ui" }));
    let steps = 0;
    while (runItemsFtsBackfillStep(s.db, 1)) steps++;
    assert.ok(steps >= 3);
    assert.equal(isItemsFtsReady(s.db), true);

    assert.deepEqual(searchThreadMessages(s.db, "t-bf", "STALE_PENDING_OPENUI").hits, []);
    assert.deepEqual(
      searchThreadMessages(s.db, "t-bf", "LIVE_PENDING_OPENUI").hits.map((h) => h.itemId),
      [pendingOpenUiId],
    );
    assert.deepEqual(
      searchThreadMessages(s.db, "t-bf", "LIVE_PENDING_LEGACY").hits.map((h) => h.itemId),
      [pendingLegacyId],
    );
    assert.deepEqual(
      searchThreadMessages(s.db, "t-side", "SIDE_PENDING_LIVE").hits.map((h) => h.itemId),
      [sidePendingId],
    );
    assert.deepEqual(
      searchThreadMessages(s.db, "t-arch", "ARCH_PENDING_LIVE").hits.map((h) => h.itemId),
      [archPendingId],
    );
  });

  test("in-memory multi-block @Each OpenUI corpus searches accurately without recompiling trusted projections", async () => {
    const s = setup();
    await s.thread("t-heavy");

    const messageCount = 200;
    const ins = s.db.prepare(
      "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, 't-heavy', 'turn', ?, 'assistant_message', ?, ?, ?)",
    );
    s.db.exec("BEGIN");
    for (let i = 1; i <= messageCount; i++) {
      const text = [0, 1, 2, 3].map((b) => makeHeavyOpenUiBlock(i, b)).join("\n\n");
      ins.run(`heavy-${i}`, i, JSON.stringify({ kind: "assistant_message", text }), 1000 + i, 1000 + i);
    }
    s.db.exec("COMMIT");

    assert.equal((s.db.prepare("SELECT count(*) AS n FROM item_search_text").get() as { n: number }).n, messageCount);

    // Miss and hit across ready FTS, short ASCII, short CJK, and non-ASCII cased queries.
    assert.deepEqual(searchThreadMessages(s.db, "t-heavy", "nonexistent_heavy_query"), { hits: [], hasMore: false });
    const hit = searchThreadMessages(s.db, "t-heavy", "Row_100_2_30");
    assert.deepEqual(
      hit.hits.map((h) => h.itemId),
      ["heavy-100"],
    );
    assert.equal(hit.hasMore, false);
    assert.deepEqual(searchThreadMessages(s.db, "t-heavy", "zz"), { hits: [], hasMore: false });
    assert.deepEqual(searchThreadMessages(s.db, "t-heavy", "无词"), { hits: [], hasMore: false });
    assert.deepEqual(searchThreadMessages(s.db, "t-heavy", "рф"), { hits: [], hasMore: false });

    // Pagination on a shared token across the heavy corpus preserves ordinal DESC order.
    const page1 = searchThreadMessages(s.db, "t-heavy", "Card_19", { limit: 3 });
    assert.equal(page1.hits.length, 3);
    assert.equal(page1.hasMore, true);
    assert.deepEqual(
      page1.hits.map((h) => h.itemId),
      ["heavy-199", "heavy-198", "heavy-197"],
    );
    const page2 = searchThreadMessages(s.db, "t-heavy", "Card_19", {
      beforeOrdinal: page1.hits.at(-1)!.ordinal,
      limit: 3,
    });
    assert.deepEqual(
      page2.hits.map((h) => h.itemId),
      ["heavy-196", "heavy-195", "heavy-194"],
    );
  });

  test("common ASCII substrings do not flood thread search with unrelated rows", async () => {
    const s = setup();
    await s.thread("t-plain");
    for (let i = 0; i < 100; i++) s.reply("t-plain", `const app = map(env => format(env.toString())); // ${i}`);
    for (const term of ["api", "ok", "token", "k", "ki", "fork"]) {
      const q = buildThreadSearchCandidateQuery("t-plain", Number.MAX_SAFE_INTEGER, [term], true);
      assert.equal(s.db.prepare(q.sql).all(...q.params).length, 0, term);
    }
    const ascii = s.reply("t-plain", "token API");
    const unicode = s.reply("t-plain", makeOpenUiCard("toKen APİ"));
    for (const term of ["token", "api", "k"]) {
      assert.deepEqual(
        searchThreadMessages(s.db, "t-plain", term).hits.map((hit) => hit.itemId),
        [unicode, ascii],
      );
    }
  });

  test("Unicode case-folding (İ/K/Georgian Mtavruli/ÉCOLE), marked OpenUI, and embedded U+0000 stay sound across ready and pending backfill", async () => {
    const s = setup();
    await s.thread("t-uni");

    const i1 = s.reply("t-uni", makeOpenUiCard("İstanbul", "HIDDEN_BRANCH_TOKEN"));
    const i2 = s.reply("t-uni", makeOpenUiCard("K值", "HIDDEN_KELVIN_BRANCH"));
    const i3 = s.reply("t-uni", makeOpenUiCard("ᲥᲐᲠᲗᲣᲚᲘ", "HIDDEN_GEORGIAN_BRANCH"));
    const i4 = s.reply("t-uni", "K值");
    const marked = `@X${modelMention("codex", "sol")} İstanbul`;
    const i5 = s.user("t-uni", marked);
    const i6 = s.reply("t-uni", makeOpenUiCard(marked));
    const i7 = s.reply("t-uni", "code\u0000中文");
    const i8 = s.reply("t-uni", makeOpenUiCard("code\u0000中文", "HIDDEN_NUL_BRANCH"));
    const i9 = s.reply("t-uni", "plain item with i");
    const i10 = s.reply("t-uni", "ÉCOLE");
    const i11 = s.reply("t-uni", makeOpenUiCard("abİ"));
    const i12 = s.reply("t-uni", makeOpenUiCard("ab\u0000中文长测试"));

    const assertAll = (label: string, expectGlobalMarkedOnly: boolean) => {
      // 1. Turkish dotted İ (`i`, `İstanbul`, `abi`), Kelvin K (`k值`), Georgian Mtavruli (`ქარ`), French (`éco`, `école`).
      assert.deepEqual(
        searchThreadMessages(s.db, "t-uni", "i").hits.map((h) => h.itemId),
        [i11, i9, i6, i5, i1],
        `${label}: ⌘F "i"`,
      );
      assert.deepEqual(
        searchThreadMessages(s.db, "t-uni", "İstanbul").hits.map((h) => h.itemId),
        [i6, i5, i1],
        `${label}: ⌘F "İstanbul"`,
      );
      assert.deepEqual(
        searchThreadMessages(s.db, "t-uni", "abi").hits.map((h) => h.itemId),
        [i11],
        `${label}: ⌘F "abi" matches abİ`,
      );
      assert.deepEqual(
        searchThreadMessages(s.db, "t-uni", "k值").hits.map((h) => h.itemId),
        [i4, i2],
        `${label}: ⌘F "k值" matches both plain and OpenUI K值`,
      );
      assert.deepEqual(
        searchThreadMessages(s.db, "t-uni", "ქარ").hits.map((h) => h.itemId),
        [i3],
        `${label}: ⌘F "ქარ" matches ᲥᲐᲠᲗᲣᲚᲘ`,
      );
      assert.deepEqual(
        searchThreadMessages(s.db, "t-uni", "éco").hits.map((h) => h.itemId),
        [i10],
        `${label}: ⌘F "éco" matches ÉCOLE`,
      );
      assert.deepEqual(
        searchThreadMessages(s.db, "t-uni", "école").hits.map((h) => h.itemId),
        [i10],
        `${label}: ⌘F "école" matches ÉCOLE`,
      );

      // 2. Complete limit:1 pagination for "i" never drops hits or signals premature hasMore=false.
      const walked: string[] = [];
      let beforeOrdinal: number | undefined;
      for (;;) {
        const page = searchThreadMessages(s.db, "t-uni", "i", { limit: 1, beforeOrdinal });
        assert.equal(page.hits.length, 1, `${label}: expected 1 hit per page`);
        walked.push(page.hits[0]!.itemId);
        if (!page.hasMore) break;
        beforeOrdinal = page.hits[0]!.ordinal;
      }
      assert.deepEqual(walked, [i11, i9, i6, i5, i1], `${label}: ⌘F "i" limit:1 pagination`);

      // 3. ⌘K preserves pre-existing marked OpenUI contract (`@X{suco-model:codex/sol} İstanbul` hits "i").
      const globalHits = searchMessages(s.db, "i").hits;
      assert.equal(globalHits.find((h) => h.itemId === i6)?.snippet, "@X İstanbul", `${label}: marked OpenUI body`);
      const globalI = globalHits.map((h) => h.itemId);
      assert.ok(globalI.includes(i9) && globalI.includes(i5), `${label}: ⌘K "i" includes plain/user hits`);
      if (expectGlobalMarkedOnly) {
        assert.deepEqual(globalI, [i9, i6, i5], `${label}: ⌘K ready "i" keeps original global contract`);
      }

      // 4. Hidden OpenUI branches and model mention markers never match in ⌘F or ⌘K.
      for (const hidden of [
        "HIDDEN_BRANCH_TOKEN",
        "HIDDEN_KELVIN_BRANCH",
        "HIDDEN_GEORGIAN_BRANCH",
        "HIDDEN_NUL_BRANCH",
        "suco-model",
      ]) {
        assert.deepEqual(searchThreadMessages(s.db, "t-uni", hidden).hits, [], `${label}: ⌘F hides "${hidden}"`);
        assert.deepEqual(searchMessages(s.db, hidden).hits, [], `${label}: ⌘K hides "${hidden}"`);
      }

      // 5. Embedded U+0000 (NUL) in plain/OpenUI bodies and in queries itself never truncates or throws FTS syntax error.
      assert.deepEqual(
        searchThreadMessages(s.db, "t-uni", "中文").hits.map((h) => h.itemId),
        [i12, i8, i7],
        `${label}: ⌘F "中文" across embedded NUL`,
      );
      assert.deepEqual(
        searchMessages(s.db, "中文").hits.map((h) => h.itemId),
        [i12, i8, i7],
        `${label}: ⌘K "中文" across embedded NUL`,
      );
      assert.deepEqual(
        searchThreadMessages(s.db, "t-uni", "中文长").hits.map((h) => h.itemId),
        [i12],
        `${label}: ⌘F "中文长" across embedded NUL`,
      );
      for (const [nulQuery, expected] of [
        ["code\u0000中文", [i8, i7]],
        ["ab\u0000中文长", [i12]],
        ["\u0000中文", [i12, i8, i7]],
        ["\u0000", [i12, i8, i7]],
        ["a\u0000中", []],
        ["\u0000\u0000\u0000", []],
      ] as const) {
        assert.deepEqual(
          searchThreadMessages(s.db, "t-uni", nulQuery).hits.map((h) => h.itemId),
          expected,
          `${label}: ⌘F NUL query ${JSON.stringify(nulQuery)}`,
        );
        assert.deepEqual(
          searchMessages(s.db, nulQuery).hits.map((h) => h.itemId),
          expected,
          `${label}: ⌘K NUL query ${JSON.stringify(nulQuery)}`,
        );
      }
    };

    // Ready state (post-trigger / backfilled).
    assert.equal(isItemsFtsReady(s.db), true);
    assertAll("ready", true);

    // Partial backfill state: <= cursor (i1..i4) trusted, (cursor, target] (i5..i11) live-projected, > target (i12) trusted.
    const rowidOf = (id: string) =>
      (s.db.prepare("SELECT rowid FROM items WHERE id = ?").get(id) as { rowid: number }).rowid;
    const cursorRid = rowidOf(i4);
    const targetRid = rowidOf(i11);
    s.db.prepare("UPDATE item_search_text SET body = 'STALE_PENDING_ONLY' WHERE item_rowid = ?").run(rowidOf(i8));
    s.db.prepare("UPDATE item_search_text SET body = 'STALE_PENDING_ONLY' WHERE item_rowid = ?").run(rowidOf(i11));
    s.db
      .prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)")
      .run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: cursorRid, target: targetRid, scope: "ui" }));
    assert.equal(isItemsFtsReady(s.db), false);

    assertAll("partial-backfill", false);
    assert.deepEqual(searchThreadMessages(s.db, "t-uni", "STALE_PENDING_ONLY").hits, []);

    // Drain remaining backfill and re-verify ready state.
    while (runItemsFtsBackfillStep(s.db, 2)) {
      // finish backfill
    }
    assert.equal(isItemsFtsReady(s.db), true);
    assertAll("post-backfill", true);
    assert.deepEqual(searchThreadMessages(s.db, "t-uni", "STALE_PENDING_ONLY").hits, []);
  });
});
