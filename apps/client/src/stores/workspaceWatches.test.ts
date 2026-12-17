import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkspaceWatches } from "./workspaceWatches.ts";

function setup() {
  let socket = {};
  const calls: string[] = [];
  const errors: unknown[] = [];
  const starts: { resolve: (result: { top: string | null }) => void; reject: (error: unknown) => void }[] = [];
  const pool = createWorkspaceWatches(
    () => socket,
    ({ threadId, workspaceId, enabled }) => {
      calls.push(`${enabled ? "+" : "-"}${threadId}@${workspaceId}`);
      return enabled
        ? new Promise((resolve, reject) => starts.push({ resolve, reject }))
        : Promise.resolve({ top: null });
    },
    (error) => errors.push(error),
  );
  return {
    pool,
    calls,
    starts,
    errors,
    reconnect: () => {
      socket = {};
    },
  };
}

test("a same-workspace handoff keeps the socket watch even across a zero-ref cleanup", async () => {
  const { pool, calls, starts } = setup();
  const a = pool.acquire("a", "w", 1)!;
  a.release();
  const b = pool.acquire("b", "w", 1)!;
  starts[0]!.resolve({ top: "/repo" });
  await Promise.resolve();
  assert.equal(b.top(), "/repo");
  assert.deepEqual(calls, ["+a@w"]);
  const c = pool.acquire("c", "other", 1)!;
  b.release();
  await Promise.resolve();
  assert.deepEqual(calls, ["+a@w", "+c@other", "-a@w"]);
  c.release();
  await Promise.resolve();
  assert.equal(calls.at(-1), "-c@other");
});

test("deleting the host owner rebinds a sibling, stale replies never replace the new top", async () => {
  const { pool, calls, starts } = setup();
  pool.acquire("a", "w", 1)!.release();
  const b = pool.acquire("b", "w", 1)!;
  pool.forget("a");
  starts[1]!.resolve({ top: "/new" });
  starts[0]!.resolve({ top: "/old" });
  await Promise.resolve();
  assert.equal(b.top(), "/new");
  assert.deepEqual(calls, ["+a@w", "-a@w", "+b@w"]);
  pool.clear();
  b.release();
  await Promise.resolve();
  assert.equal(calls.length, 4);
});

test("socket replacement does not disable the new watch, version changes and failed registrations retry", async () => {
  const { pool, calls, starts, errors, reconnect } = setup();
  const old = pool.acquire("a", "w", 1)!;
  reconnect();
  const a = pool.acquire("a", "w", 1)!;
  old.release();
  starts[0]!.reject("old");
  starts[1]!.reject("denied");
  await Promise.resolve();
  assert.deepEqual(errors, ["denied"]);
  a.release();
  pool.acquire("b", "w", 1)!.release();
  const c = pool.acquire("c", "w", 2)!;
  starts[3]!.resolve({ top: "/checkout" });
  await Promise.resolve();
  assert.equal(c.top(), "/checkout");
  assert.deepEqual(calls, ["+a@w", "+a@w", "-a@w", "+b@w", "-b@w", "+c@w"]);
});

test("a confirmed non-repository is probed again on handoff and observes a new git init", async () => {
  const { pool, calls, starts } = setup();
  const a = pool.acquire("a", "w", 1)!;
  starts[0]!.resolve({ top: null });
  await Promise.resolve();
  a.release();
  const b = pool.acquire("b", "w", 1)!;
  assert.deepEqual(calls, ["+a@w", "+b@w"]);
  starts[1]!.resolve({ top: "/new-repo" });
  await Promise.resolve();
  assert.equal(b.top(), "/new-repo");
});
