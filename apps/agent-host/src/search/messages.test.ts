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
  buildThreadSearchCandidateQuery,
  likeLiteral,
  searchMessages,
  searchThreadMessages,
  snippetOf,
} from "./messages.ts";

const scratch = makeTempDir("suco-search-");
after(() => rmSync(scratch, { recursive: true, force: true }));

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

  test("LIKE wildcards in the query match only themselves", async () => {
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
    assert.equal(likeLiteral("a%b_c\\d"), "a\\%b\\_c\\\\d");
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

    // Verify FTS5 query plan drives from FTS5 + partial marked index with zero full-table SCAN items.
    const plan = s.db
      .prepare(
        `EXPLAIN QUERY PLAN
         WITH candidates(rid) AS MATERIALIZED (
           SELECT rowid AS rid FROM items_fts WHERE items_fts MATCH '"alpha"'
           UNION
           SELECT rowid AS rid FROM items INDEXED BY items_search_marked
           WHERE kind IN ('user_message', 'assistant_message')
             AND (instr(content, '{suco-model') > 0 OR instr(content, '[suco-thread:') > 0)
         )
         SELECT i.id FROM candidates c CROSS JOIN items i ON i.rowid = c.rid`,
      )
      .all() as { detail: string }[];
    assert.ok(plan.some((p) => p.detail.includes("items_fts")));
    assert.ok(plan.some((p) => p.detail.includes("items_search_marked")));
    assert.ok(!plan.some((p) => p.detail === "SCAN items" || p.detail.includes("items_search_order")));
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
    // Short (<3 code point) query uses single-thread LIKE path and finds ASCII case-insensitively.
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

  test("M8 + M10: projects suco-ui interpolated titles, structured blocks fallbackText, and non-ASCII short queries accurately", async () => {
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

    // suco-ui interpolated title matches, while raw JSON key `initialState` and hidden branch never match.
    assert.deepEqual(
      searchThreadMessages(s.db, "t1", "Footprint (compact)").hits.map((h) => h.itemId),
      [uiFenceId],
    );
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

    // Verify actual production SQL plans across all 3 query modes (fts, short_ascii, short_non_ascii).
    const ftsQuery = buildThreadSearchCandidateQuery("t1", Number.MAX_SAFE_INTEGER, ["needle"], true);
    assert.equal(ftsQuery.mode, "fts");
    assert.equal(ftsQuery.sql.toLowerCase().includes("select i.ordinal as ord, i.rowid as rid"), true);
    const ftsPlan = s.db.prepare(`EXPLAIN QUERY PLAN ${ftsQuery.sql}`).all(...ftsQuery.params) as { detail: string }[];
    assert.ok(ftsPlan.some((p) => p.detail.includes("items_fts")));
    assert.ok(ftsPlan.some((p) => p.detail.includes("SEARCH i USING INTEGER PRIMARY KEY (rowid=?)")));
    assert.ok(
      ftsPlan.some((p) => p.detail.includes("SEARCH i USING INDEX") && p.detail.includes("thread_id=?")),
      `FTS supplemental branch must use thread_id index: ${JSON.stringify(ftsPlan)}`,
    );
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

    for (const [terms, expectedMode] of [
      [["ok"], "short_ascii"],
      [["é"], "short_non_ascii"],
    ] as const) {
      const q = buildThreadSearchCandidateQuery("t1", Number.MAX_SAFE_INTEGER, terms, true);
      assert.equal(q.mode, expectedMode);
      const plan = s.db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as { detail: string }[];
      assert.ok(
        plan.some((p) => p.detail.includes("SEARCH i USING INDEX") && p.detail.includes("thread_id=?")),
        `${expectedMode} plan must use (thread_id, ordinal) index: ${JSON.stringify(plan)}`,
      );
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

  test("Stage 2.1: thread.search indexes flowchart nodes/subtitles/edge labels, taskList, sankey, fileRef, and button labels while hiding layout internals", async () => {
    const s = setup();
    await s.thread("t-s2");
    const msgId = s.reply(
      "t-s2",
      [
        "系统架构与检查清单：",
        "```suco-ui",
        JSON.stringify({
          initialState: { showHidden: false },
          root: {
            type: "stack",
            children: [
              {
                type: "flowchart",
                title: "分布式推理拓扑",
                direction: "LR",
                nodes: [
                  { id: "gw", label: "网关节点", subtitle: "TLS 终结" },
                  { id: "wk", label: "推理集群", subtitle: "GPU 池" },
                ],
                edges: [{ from: "gw", to: "wk", label: "gRPC 双向流" }],
              },
              {
                type: "taskList",
                title: "上线步骤",
                items: [{ id: "s1", label: "灰度切流", status: "in_progress", detail: "10% 权重" }],
              },
              {
                type: "fileRef",
                path: "packages/shared/src/uiFlowchartLayout.ts",
                label: "布局实现",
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

    for (const q of [
      "分布式推理拓扑",
      "网关节点",
      "TLS 终结",
      "gRPC 双向流",
      "灰度切流",
      "10% 权重",
      "uiFlowchartLayout.ts",
      "立即确认发布",
    ]) {
      assert.deepEqual(
        searchThreadMessages(s.db, "t-s2", q).hits.map((h) => h.itemId),
        [msgId],
        `expected thread.search hit for "${q}"`,
      );
    }

    // Hidden branches, non-visible submit message templates, and raw JSON/layout keys never match.
    for (const excluded of ["HIDDEN_STAGE2_BRANCH", "SECRET_SUBMIT_TEMPLATE_ONLY", "arrowDirection", "isBackEdge"]) {
      assert.deepEqual(
        searchThreadMessages(s.db, "t-s2", excluded).hits,
        [],
        `must not match excluded text "${excluded}"`,
      );
    }
  });
});
