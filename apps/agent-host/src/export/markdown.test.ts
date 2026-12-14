import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Command } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { exportConversations, fileName } from "./markdown.ts";

test("every conversation becomes a Markdown file with its messages", async () => {
  const db = openDatabase(":memory:");
  const o = new Orchestrator(db, { now: () => Date.UTC(2026, 11, 7, 8, 30) });
  let n = 0;
  const run = (command: Command) => o.dispatch({ commandId: `c${++n}`, command });
  run({ type: "thread.create", threadId: "t1", projectId: null, title: "计划/草稿", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "hello there" });
  const dir = makeTempDir("suco-export-");
  try {
    const { folder, files } = await exportConversations(o.readModel, dir, new Date(Date.UTC(2026, 11, 7, 8, 30)));
    assert.equal(files, 1);
    assert.equal(folder, join(dir, "Suco-export-202612070830"));
    const [name] = readdirSync(folder);
    assert.equal(name, "计划_草稿-t1.md");
    const text = readFileSync(join(folder, name!), "utf8");
    assert.match(text, /^# 计划\/草稿\n/);
    assert.match(text, /## 你（2026-12-07 08:30）\n\nhello there/);
    assert.match(text, /- 项目：无项目/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});

test("file names drop characters file systems refuse", () => {
  const thread = { id: "abcdef123456", title: 'a:b*c?"d<e>|\u0001' } as never;
  assert.equal(fileName(thread), "a_b_c__d_e___-abcdef123456.md");
});

test("same titles and id prefixes get files of their own; a second export the same minute gets a new folder", async () => {
  const db = openDatabase(":memory:");
  const o = new Orchestrator(db);
  let n = 0;
  const run = (command: Command) => o.dispatch({ commandId: `c${++n}`, command });
  run({ type: "thread.create", threadId: "thread-aaa1", projectId: null, title: "同名", ...THREAD_DEFAULTS });
  // Ids that read the same once made safe for file names.
  run({ type: "thread.create", threadId: "a:b", projectId: null, title: "同名", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "a_b", projectId: null, title: "同名", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "thread-aaa2", projectId: null, title: "同名", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: "thread-aaa1", messageId: "m1", text: "first" });
  run({ type: "thread.sendMessage", threadId: "thread-aaa2", messageId: "m2", text: "second" });
  const dir = makeTempDir("suco-export-");
  try {
    const at = new Date(Date.UTC(2026, 11, 7, 8, 30));
    const one = await exportConversations(o.readModel, dir, at);
    const texts = readdirSync(one.folder).map((f) => readFileSync(join(one.folder, f), "utf8"));
    assert.equal(texts.length, 4);
    assert.ok(texts.some((t) => t.includes("first")) && texts.some((t) => t.includes("second")));
    const two = await exportConversations(o.readModel, dir, at);
    assert.equal(two.folder, join(dir, "Suco-export-202612070830-2"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});
