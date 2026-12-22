import assert from "node:assert/strict";
import { test } from "node:test";
import { changeBindings, createDiffData, type DiffQuery } from "./diffData.ts";

const query: DiffQuery = { threadId: "t", workspaceId: "w", path: "src/a", oldPath: null, revision: 1 };

test("list and viewer share a read, but owner, workspace, path, rename and revision are independent", async () => {
  let reads = 0;
  const data = createDiffData({
    change: async () => null,
    diff: async (q) => ({ path: q.path, patch: String(++reads), truncated: false, binary: false }),
  });
  const initial = data.diff(query);
  assert.equal(initial, data.diff({ ...query }));
  assert.equal(data.change(query), data.change({ ...query }));
  assert.notEqual(data.change(query), data.change({ ...query, threadId: "peer" }));
  assert.equal(await data.change(query), null);
  for (const patch of [
    { threadId: "peer" },
    { workspaceId: "other" },
    { path: "src/b" },
    { oldPath: "src/b" },
    { revision: 2 },
  ])
    assert.notEqual(initial, data.diff({ ...query, ...patch }));
  assert.equal(reads, 6);
  data.clear();
  assert.notEqual(initial, data.diff(query));
});

test("late failure after cache reset cannot evict the replacement. Failures are retryable", async () => {
  let reject!: (error: Error) => void;
  let first = true;
  const data = createDiffData({
    change: async () => {
      throw new Error("forbidden");
    },
    diff: (q) => {
      if (first) {
        first = false;
        return new Promise((_, fail) => {
          reject = fail;
        });
      }
      return Promise.resolve({ path: q.path, patch: "new", truncated: false, binary: false });
    },
  });
  const old = data.diff(query);
  data.clear();
  const current = data.diff(query);
  reject(new Error("stale"));
  await assert.rejects(old, /stale/);
  assert.equal(current, data.diff(query));
  const denied = data.change(query);
  await assert.rejects(denied, /forbidden/);
  const retry = data.change(query);
  assert.notEqual(retry, denied);
  await assert.rejects(retry, /forbidden/);
});

test("undo belongs to one thread instance across snapshots, workspace changes and ID reuse", () => {
  const old = { id: "t", workspaceId: "w", createdAt: 1 };
  const forgotten: string[] = [];
  const bindings = changeBindings((id) => forgotten.push(id));
  bindings.track(old);
  const undo = bindings.capture("t");
  bindings.reconcile(new Map([["t", { ...old }]]));
  assert.equal(undo(), true);
  bindings.reconcile(new Map([["t", { ...old, workspaceId: "other" }]]));
  assert.equal(undo(), false);
  bindings.track(old);
  const second = bindings.capture("t");
  bindings.forget("t");
  bindings.track(old);
  assert.equal(second(), false);
  bindings.reconcile(new Map([["t", { ...old, createdAt: 2 }]]));
  assert.deepEqual(forgotten, ["t", "t", "t"]);
});

test("enforces byte budget on cached diffs and bypasses caching oversized diffs while keeping in-flight dedup", async () => {
  let reads = 0;
  let releaseOversized!: () => void;
  const data = createDiffData(
    {
      change: async () => null,
      diff: async (q) => {
        reads++;
        if (q.path === "huge.ts") {
          await new Promise<void>((resolve) => {
            releaseOversized = resolve;
          });
          return { path: q.path, patch: "x".repeat(600), truncated: false, binary: false };
        }
        return { path: q.path, patch: "a".repeat(200), truncated: false, binary: false };
      },
    },
    { maxDiffEntries: 10, maxDiffBytes: 1_500, maxSingleDiffBytes: 1_000 },
  );

  // Two ~660B diffs fit inside 1500B budget.
  const d1 = data.diff({ ...query, path: "a.ts" });
  const d2 = data.diff({ ...query, path: "b.ts" });
  await Promise.all([d1, d2]);
  assert.equal(data.diff({ ...query, path: "a.ts" }), d1);
  // Adding a third ~660B diff evicts LRU ("b.ts") because "a.ts" was just touched.
  const d3 = data.diff({ ...query, path: "c.ts" });
  await d3;
  assert.equal(data.diff({ ...query, path: "a.ts" }), d1);
  assert.notEqual(data.diff({ ...query, path: "b.ts" }), d2);

  // Oversized diff (~1456B > 1000B): concurrent callers share the in-flight promise, then it bypasses warm cache.
  const beforeHuge = reads;
  const h1 = data.diff({ ...query, path: "huge.ts" });
  const h2 = data.diff({ ...query, path: "huge.ts" });
  assert.equal(h1, h2);
  releaseOversized();
  await h1;
  assert.equal(reads, beforeHuge + 1);
  const h3 = data.diff({ ...query, path: "huge.ts" });
  assert.notEqual(h3, h1);
  releaseOversized();
  await h3;
  assert.equal(reads, beforeHuge + 2);
});

test("forgetThread and pressure trim evict targeted or excess diffs without breaking healthy entries", async () => {
  let reads = 0;
  const data = createDiffData(
    {
      change: async () => null,
      diff: async (q) => ({ path: q.path, patch: `${++reads}:${"a".repeat(200)}`, truncated: false, binary: false }),
    },
    { maxDiffEntries: 4, maxDiffBytes: 4_000, maxSingleDiffBytes: 2_000 },
  );

  const t1a = data.diff({ ...query, threadId: "t1", path: "a.ts" });
  const t2a = data.diff({ ...query, threadId: "t2", path: "a.ts" });
  const t2b = data.diff({ ...query, threadId: "t2", path: "b.ts" });
  await Promise.all([t1a, t2a, t2b]);
  assert.ok(data.estimatedBytes() > 0);

  // forgetThread removes only t1 entries, preserving t2.
  data.forgetThread("t1");
  assert.notEqual(data.diff({ ...query, threadId: "t1", path: "a.ts" }), t1a);
  assert.equal(data.diff({ ...query, threadId: "t2", path: "a.ts" }), t2a);
  assert.equal(data.diff({ ...query, threadId: "t2", path: "b.ts" }), t2b);

  // trim("high") halves capacity (4 -> 2), evicting oldest while keeping newest.
  data.trim("high");
  assert.equal(data.diff({ ...query, threadId: "t2", path: "b.ts" }), t2b);

  // trim("critical") clears all settled diffs.
  data.trim("critical");
  assert.equal(data.estimatedBytes(), 0);
  assert.notEqual(data.diff({ ...query, threadId: "t2", path: "b.ts" }), t2b);
});

test("forgetThread cancels in-flight diff caching so late resolution cannot pollute settledDiffs or supersede retries", async () => {
  let resolveStale!: (value: { path: string; patch: string; truncated: boolean; binary: boolean }) => void;
  let calls = 0;
  const data = createDiffData({
    change: async () => null,
    diff: (q) => {
      calls++;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve({ path: q.path, patch: `fresh-${calls}`, truncated: false, binary: false });
    },
  });

  const stale = data.diff({ ...query, threadId: "t1", path: "race.ts" });
  // Thread deleted while diff read is still in flight.
  data.forgetThread("t1");

  // Late resolution of the stale promise must NOT populate settledDiffs.
  resolveStale({ path: "race.ts", patch: "stale", truncated: false, binary: false });
  assert.equal((await stale).patch, "stale");
  assert.equal(data.estimatedBytes(), 0);

  // Subsequent request for the same key issues a fresh read instead of returning the stale promise.
  const fresh = data.diff({ ...query, threadId: "t1", path: "race.ts" });
  assert.notEqual(fresh, stale);
  assert.equal((await fresh).patch, "fresh-2");
  assert.equal(calls, 2);
});
