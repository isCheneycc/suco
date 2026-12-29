import assert from "node:assert/strict";
import { test } from "node:test";
import { compareNameMatches, fuzzyBaseScore, fuzzyFilter, fuzzyScore, matchName } from "./fuzzy.ts";

test("a query matches its letters in order, case-insensitively", () => {
  assert.notEqual(fuzzyScore("apps/agent-host/src/host.ts", "AHost"), null);
  assert.equal(fuzzyScore("host.ts", "tsh"), null);
  assert.equal(fuzzyScore("anything", ""), 0);
});

test("word starts and runs of letters rank first, then shorter texts", () => {
  const paths = ["src/xhxoxsxt.ts", "src/host.ts", "src/ghost-protocol.ts", "docs/host/index.md"];
  assert.deepEqual(
    fuzzyFilter(paths, "host", (p) => p, 10),
    ["src/host.ts", "docs/host/index.md", "src/ghost-protocol.ts", "src/xhxoxsxt.ts"],
  );
});

test("the limit keeps the best, and an empty query keeps the order", () => {
  assert.deepEqual(
    fuzzyFilter(["b", "ab", "a"], "a", (s) => s, 2),
    ["a", "ab"],
  );
  assert.deepEqual(
    fuzzyFilter(["c", "b", "a"], "", (s) => s, 2),
    ["c", "b"],
  );
});

test("fuzzyBaseScore returns exact integer relevance without length-penalty drift", () => {
  const shortText = "gpt-6";
  const veryLongText = `gpt-6-${"x".repeat(800)}`;
  assert.equal(fuzzyBaseScore(shortText, "gpt"), fuzzyBaseScore(veryLongText, "gpt"));
  assert.equal(fuzzyBaseScore("anything", ""), 0);
  assert.equal(fuzzyBaseScore("abc", "z"), null);
});

test("matchName enforces strict five-tier precedence and scores subsequence quality", () => {
  const candidates = [
    "tiny-arm",
    "x-i-y-m",
    "ez-admin-new-module",
    "inspect-memory",
    "animate",
    "a-im",
    "imagegen",
    "im",
    "review",
  ];
  const ranked = candidates
    .map((name) => ({ name, match: matchName(name, "im") }))
    .filter((item): item is { name: string; match: NonNullable<typeof item.match> } => item.match !== null)
    .toSorted((a, b) => compareNameMatches(a.match, b.match))
    .map((item) => [item.name, item.match.kind]);

  assert.deepEqual(ranked, [
    ["im", "exact"],
    ["imagegen", "prefix"],
    ["a-im", "wordPrefix"],
    ["animate", "substring"],
    ["x-i-y-m", "subsequence"],
    ["inspect-memory", "subsequence"],
    ["ez-admin-new-module", "subsequence"],
    ["tiny-arm", "subsequence"],
  ]);
  assert.equal(matchName("cat:atlas", "AT")?.kind, "wordPrefix");
  assert.equal(matchName("foo", "")?.kind, "prefix");
  assert.equal(matchName("", "")?.kind, "exact");
});
