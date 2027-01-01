import assert from "node:assert/strict";
import { test } from "node:test";
import type { RpcResult } from "@suco/protocol/client";
import { createWorkspaceWatches, type WorkspaceWatchSnapshot } from "./workspaceWatches.ts";

function setup() {
  let socket = {};
  const calls: string[] = [];
  const errors: unknown[] = [];
  const updates: [string, WorkspaceWatchSnapshot | null][] = [];
  const starts: {
    id: string;
    resolve: (result: RpcResult<"git.watchChanges">) => void;
    reject: (error: unknown) => void;
  }[] = [];
  const pool = createWorkspaceWatches(
    () => socket,
    ({ threadId, workspaceId, enabled, watchId }) => {
      calls.push(`${enabled ? "+" : "-"}${threadId}@${workspaceId}`);
      return enabled
        ? new Promise((resolve, reject) => starts.push({ id: watchId!, resolve, reject }))
        : Promise.resolve({ top: null });
    },
    (error) => errors.push(error),
    (workspaceId, snapshot) => updates.push([workspaceId, snapshot]),
  );
  return {
    pool,
    calls,
    starts,
    errors,
    updates,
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

test("tracks checkoutId updates and reprobes confirmed non-repositories in place", async () => {
  const { pool, calls, starts, updates } = setup();
  const a = pool.acquire("a", "w", 1)!;
  starts[0]!.resolve({ top: null });
  await Promise.resolve();
  assert.equal(a.checkoutId(), null);

  pool.reprobe("w");
  starts[1]!.resolve({ top: "/inited", checkoutId: "chk-new" });
  await Promise.resolve();
  assert.equal(a.top(), "/inited");
  assert.equal(a.checkoutId(), "chk-new");
  assert.equal(updates.at(-1)?.[1]?.checkoutId, "chk-new");

  pool.reprobe("w"); // active git watch is not reprobed
  assert.deepEqual(calls, ["+a@w", "+a@w"]);
  a.release();
  await Promise.resolve();
  assert.equal(updates.at(-1)?.[1], null);
});

test("markLost invalidates only the registered owner, resists late registration replies and old sessions, and recovers on reprobe", async () => {
  const { pool, calls, starts, updates, reconnect } = setup();
  // Two different workspaces sharing the same repo top under different owners.
  const a1 = pool.acquire("a1", "w1", 1)!;
  const a2 = pool.acquire("a2", "w1", 1)!;
  const b = pool.acquire("b", "w2", 1)!;

  // Early loss while w1 is still registering must not be overwritten by the late success response.
  assert.equal(pool.markLost(starts[0]!.id, "/repo", "lost-early"), "w1");
  assert.equal(a1.failed(), true);
  assert.equal(a2.failed(), true);
  assert.equal(a1.top(), undefined);
  assert.equal(updates.at(-1)?.[0], "w1");
  assert.equal(updates.at(-1)?.[1]?.lost, true);

  starts[0]!.resolve({ top: "/repo", checkoutId: "ck-1" });
  starts[1]!.resolve({ top: "/repo", checkoutId: "ck-1" });
  await Promise.resolve();
  assert.equal(a1.failed(), true);
  assert.equal(a1.top(), undefined);
  // Sibling workspace w2 on the same top is untouched.
  assert.equal(b.failed(), false);
  assert.equal(b.top(), "/repo");

  // Members are preserved: even after a1 releases, reprobe re-registers w1 under a2.
  a1.release();
  pool.reprobe("w1");
  starts[2]!.resolve({ top: "/repo", checkoutId: "ck-1" });
  await Promise.resolve();
  assert.equal(a2.failed(), false);
  assert.equal(a2.top(), "/repo");
  assert.deepEqual(calls, ["+a1@w1", "+b@w2", "-a1@w1", "+a2@w1"]);

  // Stale owner or old socket loss cannot pollute the current watch.
  assert.equal(pool.markLost(starts[0]!.id, "/repo"), null);
  assert.equal(a2.failed(), false);
  a2.release();
  await Promise.resolve();
  const replacement = pool.acquire("a2", "w1", 1)!;
  assert.equal(pool.markLost(starts[2]!.id, "/repo"), null);
  starts[3]!.resolve({ top: "/repo" });
  await Promise.resolve();
  assert.equal(replacement.top(), "/repo");
  assert.equal(replacement.failed(), false);
  reconnect();
  assert.equal(pool.markLost(starts[3]!.id, "/repo"), null);
  assert.equal(replacement.failed(), false);
});
