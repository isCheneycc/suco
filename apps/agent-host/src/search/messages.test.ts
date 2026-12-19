import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, describe, test } from "node:test";
import {
  type Command,
  modelMention,
  RpcMethods,
  THREAD_SEARCH_MAX_RESULTS,
  THREAD_SEARCH_SNIPPET_MAX,
  threadReference,
} from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers } from "../api/rpc.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { isItemsFtsReady, ITEMS_FTS_BACKFILL_META_KEY, runItemsFtsBackfillStep } from "./ftsBackfill.ts";
import { likeLiteral, searchMessages, snippetOf } from "./messages.ts";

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
