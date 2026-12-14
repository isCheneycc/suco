import assert from "node:assert/strict";
import { test } from "node:test";
import { fuzzyFilter, fuzzyScore } from "./fuzzy.ts";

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
