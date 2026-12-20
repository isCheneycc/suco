import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileResolution } from "@suco/protocol";
import { createFileResolveCache, createLatestRequestGuard } from "./fileResolveCache.ts";

test("R1-2: never caches missing or ambiguous results and expires resolved results after TTL", async () => {
  let clock = 1_000;
  const cache = createFileResolveCache({ ttlMs: 2_000, now: () => clock });
  let calls = 0;

  // Missing is not cached: a file created immediately afterward resolves on the next click.
  const first = await cache.resolve(
    "k:new",
    async () => {
      calls++;
      return { status: "missing" };
    },
    () => true,
  );
  assert.deepEqual(first, { status: "missing" });
  const second = await cache.resolve(
    "k:new",
    async () => {
      calls++;
      return { status: "resolved", repoPath: "src/new.ts", absolutePath: "/ws/src/new.ts" };
    },
    () => true,
  );
  assert.equal(calls, 2);
  assert.deepEqual(second, { status: "resolved", repoPath: "src/new.ts", absolutePath: "/ws/src/new.ts" });

  // Resolved hits cache within TTL.
  const third = await cache.resolve(
    "k:new",
    async () => {
      calls++;
      return { status: "missing" };
    },
    () => true,
  );
  assert.equal(calls, 2);
  assert.deepEqual(third, second);

  // After TTL, cache expires and fetches fresh result.
  clock += 2_000;
  const fourth = await cache.resolve(
    "k:new",
    async () => {
      calls++;
      return { status: "missing" };
    },
    () => true,
  );
  assert.equal(calls, 3);
  assert.deepEqual(fourth, { status: "missing" });

  // Ambiguous is never cached either.
  const ambig: FileResolution = {
    status: "ambiguous",
    query: "dup.ts",
    count: 2,
    candidates: ["a/dup.ts", "b/dup.ts"],
  };
  assert.deepEqual(
    await cache.resolve(
      "k:dup",
      async () => {
        calls++;
        return ambig;
      },
      () => true,
    ),
    ambig,
  );
  assert.deepEqual(
    await cache.resolve(
      "k:dup",
      async () => {
        calls++;
        return { status: "resolved", repoPath: "a/dup.ts", absolutePath: "/ws/a/dup.ts" };
      },
      () => true,
    ),
    { status: "resolved", repoPath: "a/dup.ts", absolutePath: "/ws/a/dup.ts" },
  );
  assert.equal(calls, 5);

  // Outside-workspace resolutions are never cached so external path/symlink checks stay fresh.
  const external: FileResolution = { status: "outside_workspace", absolutePath: "/Users/alice/notes.md" };
  assert.deepEqual(
    await cache.resolve(
      "k:ext",
      async () => {
        calls++;
        return external;
      },
      () => true,
    ),
    external,
  );
  assert.deepEqual(
    await cache.resolve(
      "k:ext",
      async () => {
        calls++;
        return { status: "missing" };
      },
      () => true,
    ),
    { status: "missing" },
  );
  assert.equal(calls, 7);
});

test("a shared failed resolution preserves the error and allows an immediate retry", async () => {
  const cache = createFileResolveCache();
  const error = new Error("connection lost");
  const resolved: FileResolution = { status: "resolved", repoPath: "a.ts", absolutePath: "/ws/a.ts" };
  let attempts = 0;
  const resolve = () =>
    cache.resolve(
      "a.ts",
      async () => {
        if (++attempts === 1) throw error;
        return resolved;
      },
      () => true,
    );
  const first = resolve();
  assert.equal(resolve(), first);
  await assert.rejects(first, (reason) => reason === error);
  assert.deepEqual(await resolve(), resolved);
  assert.equal(attempts, 2);
});

test("R1-1: latest request guard blocks cross-thread, superseded, and session-changed completions", () => {
  const guard = createLatestRequestGuard<string | null>();
  const sessionA = {};
  const sessionB = {};
  let cacheValid = true;

  const slowReq = guard.begin("thread-A", sessionA, () => cacheValid);
  // Same thread, same session -> current
  assert.equal(slowReq.isCurrent("thread-A", sessionA), true);
  // Switched to thread-B while in-flight -> blocked
  assert.equal(slowReq.isCurrent("thread-B", sessionA), false);
  // Session changed -> blocked
  assert.equal(slowReq.isCurrent("thread-A", sessionB), false);
  // Session became undefined -> blocked
  assert.equal(slowReq.isCurrent("thread-A", undefined), false);

  // Newer request in same thread supersedes earlier slow request
  const fastReq = guard.begin("thread-A", sessionA, () => cacheValid);
  assert.equal(slowReq.isCurrent("thread-A", sessionA), false);
  assert.equal(fastReq.isCurrent("thread-A", sessionA), true);

  // Invalidating device cache or guard rejects pending requests
  cacheValid = false;
  assert.equal(fastReq.isCurrent("thread-A", sessionA), false);
  cacheValid = true;
  guard.invalidate();
  assert.equal(fastReq.isCurrent("thread-A", sessionA), false);
});
