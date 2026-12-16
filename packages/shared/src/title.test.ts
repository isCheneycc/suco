import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cleanGeneratedTitle,
  defaultThreadTitle,
  FORK_TITLE_SUFFIX,
  FORK_TITLE_SUFFIX_EN,
  forkTitle,
  forkTitleSuffix,
} from "./title.ts";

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

test("forkTitle uses creation-time locale suffix, prevents stacked suffixes across locales, and keeps literal titles intact", () => {
  assert.equal(forkTitleSuffix(), FORK_TITLE_SUFFIX);
  assert.equal(forkTitleSuffix("zh-CN"), FORK_TITLE_SUFFIX);
  assert.equal(forkTitleSuffix("en"), FORK_TITLE_SUFFIX_EN);

  assert.equal(forkTitle("  Fix queue pause  ", undefined, "en"), "Fix queue pause (Fork)");
  assert.equal(forkTitle("支付改版", undefined, "en"), "支付改版 (Fork)");
  assert.equal(forkTitle("Payment redesign", undefined, "zh-CN"), "Payment redesign（分叉）");

  // Repeat-fork deduplication works across both Chinese and English suffixes (including spaces between them).
  assert.equal(forkTitle("Plan (Fork)", undefined, "en"), "Plan (Fork)");
  assert.equal(forkTitle("Plan (fork)", undefined, "en"), "Plan (Fork)");
  assert.equal(forkTitle("Plan（分叉）", undefined, "en"), "Plan (Fork)");
  assert.equal(forkTitle("Plan (Fork)（分叉）", undefined, "zh-CN"), "Plan（分叉）");
  assert.equal(forkTitle("Plan (Fork) （分叉）", undefined, "en"), "Plan (Fork)");
  assert.equal(forkTitle("Plan (Fork) （分叉）", undefined, "zh-CN"), "Plan（分叉）");
  assert.equal(forkTitle("Plan（分叉） (Fork)", undefined, "en"), "Plan (Fork)");

  // Truncation re-normalizes trailing suffixes so cutting right after a mid-title suffix never doubles it.
  assert.equal(forkTitle(`${"A".repeat(186)} (Fork) guide`, 200, "en"), `${"A".repeat(186)} (Fork)`);
  assert.equal(forkTitle(`${"A".repeat(192)}（分叉） guide`, 200, "zh-CN"), `${"A".repeat(192)}（分叉）`);
  assert.equal(forkTitle("(Fork) guide", 14, "en"), "(Fork)");

  // Mid-title / attached tokens stay intact; sole-suffix titles and tight/non-positive maxLength stay safe.
  assert.equal(forkTitle("Design (Fork) review", undefined, "en"), "Design (Fork) review (Fork)");
  assert.equal(forkTitle("check(Fork)", undefined, "zh-CN"), "check(Fork)（分叉）");
  assert.equal(forkTitle("（分叉）", undefined, "en"), "（分叉）");
  assert.equal(forkTitle("(Fork)", undefined, "zh-CN"), "(Fork)");
  assert.equal(forkTitle("abcdef", 3, "en"), "abc");
  assert.equal(forkTitle("abcdef", 0, "en"), "");
  assert.equal(forkTitle("abcdef", -5, "en"), "");

  // English suffix honors maxLength without splitting surrogate pairs.
  const longEn = forkTitle("😀".repeat(150), 200, "en");
  assert.ok(longEn.length <= 200);
  assert.ok(longEn.endsWith(FORK_TITLE_SUFFIX_EN));
  assert.equal(longEn.slice(0, -FORK_TITLE_SUFFIX_EN.length), "😀".repeat(96));
  assert.equal(forkTitle("abcdefghij", 12, "en"), "abcde (Fork)");
});
