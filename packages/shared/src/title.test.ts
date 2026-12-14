import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanGeneratedTitle, defaultThreadTitle, FORK_TITLE_SUFFIX, forkTitle } from "./title.ts";

test("a default title is the first 20 characters of the message, or the first attachment's name", () => {
  assert.equal(
    defaultThreadTitle("  帮我看看\n这个仓库里 Host 重启后队列为什么会暂停，然后修一下", []),
    "帮我看看 这个仓库里 Host 重启后队",
  );
  assert.equal(defaultThreadTitle("short", ["a.png"]), "short");
  assert.equal(defaultThreadTitle(" ", ["截图.png", "b.txt"]), "截图.png");
  assert.equal(defaultThreadTitle("", []), "");
  assert.equal([...defaultThreadTitle("😀".repeat(30), [])].length, 20);
});

test("a generated title drops quotes, labels, headings and a final full stop", () => {
  assert.equal(cleanGeneratedTitle("“修复队列暂停问题”。\n解释……"), "修复队列暂停问题");
  assert.equal(cleanGeneratedTitle("Title: Fix queue pause."), "Fix queue pause");
  assert.equal(cleanGeneratedTitle("## 标题：排查 Host 重启"), "排查 Host 重启");
  assert.equal(cleanGeneratedTitle("   "), "");
  assert.equal(cleanGeneratedTitle("Chinese title, at most 20 characters: 先运行 sleep 再回复"), "先运行 sleep 再回复");
  assert.equal(cleanGeneratedTitle("Fix: login loop"), "Fix: login loop", "a colon in a title without a label stays");
  assert.equal(cleanGeneratedTitle("修复标题栏：窗口失焦"), "修复标题栏：窗口失焦");
  assert.equal(cleanGeneratedTitle("Fix title bar: focus loss"), "Fix title bar: focus loss");
});

test("a fork left untitled is called after its source, cut to fit the title limit without splitting a character", () => {
  assert.equal(forkTitle("  修复队列暂停  "), `修复队列暂停${FORK_TITLE_SUFFIX}`);
  assert.equal(forkTitle(" "), "");
  const long = forkTitle("😀".repeat(150));
  assert.ok(long.length <= 200);
  assert.ok(long.endsWith(FORK_TITLE_SUFFIX));
  assert.equal(long.slice(0, -FORK_TITLE_SUFFIX.length), "😀".repeat(98));
  assert.equal(forkTitle("abcdef", 8), `abcd${FORK_TITLE_SUFFIX}`);
});
