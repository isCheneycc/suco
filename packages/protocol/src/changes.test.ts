import assert from "node:assert/strict";
import { test } from "node:test";
import { GitChanges } from "./changes.ts";

test("the summary is required and consistent with the visible inventory", () => {
  const ready = { state: "ready", top: "/repo", branch: null, head: null, files: [], total: 0, truncated: false };
  const summary = { total: 0, mine: 0, added: 0, removed: 0 };
  assert.ok(GitChanges.safeParse({ ...ready, summary }).success);
  assert.ok(!GitChanges.safeParse(ready).success);
  assert.ok(!GitChanges.safeParse({ ...ready, summary, truncated: true }).success);
  assert.ok(!GitChanges.safeParse({ ...ready, summary: { ...summary, total: 1 } }).success);
  assert.ok(!GitChanges.safeParse({ ...ready, summary: { ...summary, mine: 1 } }).success);
});
