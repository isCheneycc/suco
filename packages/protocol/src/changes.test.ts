import assert from "node:assert/strict";
import { test } from "node:test";
import { GitChanges, GitHeadState, TurnFileChange } from "./changes.ts";

const SHA1 = "a".repeat(40);
const SHA256 = "b".repeat(64);
const KEY = "c".repeat(64);

test("the summary is required and consistent with the visible inventory", () => {
  const ready = { state: "ready", top: "/repo", branch: null, head: null, files: [], total: 0, truncated: false };
  const summary = { total: 0, mine: 0, added: 0, removed: 0 };
  assert.ok(GitChanges.safeParse({ ...ready, summary }).success);
  assert.ok(!GitChanges.safeParse(ready).success);
  assert.ok(!GitChanges.safeParse({ ...ready, summary, truncated: true }).success);
  assert.ok(!GitChanges.safeParse({ ...ready, summary: { ...summary, total: 1 } }).success);
  assert.ok(!GitChanges.safeParse({ ...ready, summary: { ...summary, mine: 1 } }).success);
});

test("GitHeadState and TurnFileChange.runtimeEvidence validate head/index baselines and preserve legacy rows", () => {
  for (const ok of ["absent", `100644:${SHA1}`, `160000:${SHA256}`]) assert.ok(GitHeadState.safeParse(ok).success);
  for (const bad of [
    `100644:${"0".repeat(40)}`,
    `040000:${SHA1}`,
    `000000:${"0".repeat(40)}`,
    `100644:${"a".repeat(39)}`,
  ])
    assert.ok(!GitHeadState.safeParse(bad).success);

  const file = (extra: Record<string, unknown> = {}, rename = false) =>
    TurnFileChange.safeParse({
      repoPath: "src/a.ts",
      oldRepoPath: rename ? "src/old.ts" : null,
      changeType: rename ? "rename" : "modify",
      beforePresent: true,
      beforeDigest: SHA1,
      beforeMode: "100644",
      afterPresent: true,
      afterDigest: SHA256,
      afterMode: "100755",
      toolEvidence: [],
      runtimeEvidence: { physicalKey: KEY, oldPhysicalKey: rename ? KEY : null, ...extra },
      peerTouched: false,
      attribution: "confirmed",
      attributionReason: null,
    }).success;

  assert.ok(file()); // legacy row without baseline fields
  assert.ok(file({ headState: `100644:${SHA1}`, indexState: "absent" }));
  assert.ok(!file({ oldHeadState: "absent" }));
  assert.ok(!file({ oldIndexState: `100644:${SHA1}` }));
  assert.ok(file({ headState: "absent", oldHeadState: "absent", oldIndexState: `100644:${SHA1}` }, true));
});
