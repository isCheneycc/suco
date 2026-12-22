import assert from "node:assert/strict";
import test from "node:test";
import {
  canKeepImage,
  canReuseGrant,
  createImageGrantCache,
  GRANT_REUSE_MARGIN_MS,
  isRetryableImageGrantError,
  nextImageAutoRetryDelay,
  sameImageRequestIdentity,
  type ImageRequest,
} from "./imageRetry.ts";

const request = {
  asset: "env/asset",
  endpoint: { port: 4300 },
  attempt: 0,
  live: { workspaceId: "space", revision: "v1" },
  filePath: "index.png",
};
const granted = { ...request, valid: () => true, expiresAt: 100 };
const keep = (change: Partial<ImageRequest>) => canKeepImage(granted, { ...request, ...change }, null, 99);

test("a mounted image survives a new live object with the same scope and revision", () => {
  assert.equal(keep({ live: { ...request.live } }), true);
  assert.equal(keep({ live: { threadId: "space", revision: "v1" } }), false);
  assert.equal(keep({ live: { workspaceId: "other", revision: "v1" } }), false);
  assert.equal(keep({ live: { ...request.live, revision: "v2" } }), false);
  assert.equal(keep({ live: undefined }), false);
  const attachment = { ...request, live: undefined, filePath: undefined };
  assert.equal(canKeepImage({ ...granted, ...attachment }, attachment, null, 99), true);
});

test("reconnect on the same port, reset and grant expiry invalidate an image", () => {
  assert.equal(keep({ endpoint: { ...request.endpoint } }), false);
  assert.equal(canKeepImage({ ...granted, valid: () => false }, request, null, 99), false);
  assert.equal(canKeepImage(granted, request, null, 100), false);
});

test("a different asset, member, retry or decoder failure always needs a fresh read", () => {
  assert.equal(keep({ asset: "other/asset" }), false);
  assert.equal(keep({ filePath: "next.png" }), false);
  assert.equal(keep({ attempt: 1 }), false);
  assert.equal(canKeepImage(granted, request, "", 99), false);
  assert.equal(canKeepImage(granted, request, "decode failed", 99), false);
});

test("canReuseGrant enforces safety margin and rejects retries, failures, or mismatched scope", () => {
  const fresh = { ...request, valid: () => true, expiresAt: 60_000 };
  assert.equal(canReuseGrant(fresh, request, null, 60_000 - GRANT_REUSE_MARGIN_MS - 1), true);
  assert.equal(canReuseGrant(fresh, request, null, 60_000 - GRANT_REUSE_MARGIN_MS), false);
  // Retrying increments attempt, so an older grant (attempt 0) is never reused for attempt 1.
  assert.equal(canReuseGrant(fresh, { ...request, attempt: 1 }, null, 1_000), false);
  // Once retry attempt 1 succeeds and is cached, opening preview on attempt 1 reuses it.
  assert.equal(canReuseGrant({ ...fresh, attempt: 1 }, { ...request, attempt: 1 }, null, 1_000), true);
  assert.equal(canReuseGrant(fresh, request, "401", 1_000), false);
  assert.equal(canReuseGrant(fresh, { ...request, endpoint: { port: 4300 } }, null, 1_000), false);
  assert.equal(
    canReuseGrant(fresh, { ...request, live: { workspaceId: "space", revision: "v2" } }, null, 1_000),
    false,
  );
});

test("createImageGrantCache reuses valid grants, forgets failed urls, evicts oldest, and clears on reset", () => {
  const cache = createImageGrantCache(2);
  let alive = true;
  const grantA = { ...request, asset: "env/a", valid: () => alive, expiresAt: 60_000, url: "http://127.0.0.1:4300/a" };
  const grantB = { ...request, asset: "env/b", valid: () => alive, expiresAt: 60_000, url: "http://127.0.0.1:4300/b" };
  const grantC = { ...request, asset: "env/c", valid: () => alive, expiresAt: 60_000, url: "http://127.0.0.1:4300/c" };

  cache.set(grantA);
  assert.equal(cache.get({ ...request, asset: "env/a" }, () => null, 10_000)?.url, grantA.url);
  assert.equal(
    cache.get({ ...request, asset: "env/a" }, () => null, 55_000),
    null,
  );

  cache.set(grantB);
  cache.set(grantC);
  // Bounded to 2 entries: oldest (env/a) was evicted.
  assert.equal(
    cache.get({ ...request, asset: "env/a" }, () => null, 10_000),
    null,
  );
  assert.equal(cache.get({ ...request, asset: "env/b" }, () => null, 10_000)?.url, grantB.url);
  assert.equal(cache.get({ ...request, asset: "env/c" }, () => null, 10_000)?.url, grantC.url);

  // Forget only drops matching url.
  cache.forget("env/b", "http://127.0.0.1:4300/other");
  assert.equal(cache.get({ ...request, asset: "env/b" }, () => null, 10_000)?.url, grantB.url);
  cache.forget("env/b", grantB.url);
  assert.equal(
    cache.get({ ...request, asset: "env/b" }, () => null, 10_000),
    null,
  );

  // Invalidated deviceCache drops entry.
  alive = false;
  assert.equal(
    cache.get({ ...request, asset: "env/c" }, () => null, 10_000),
    null,
  );

  alive = true;
  cache.set(grantC);
  cache.clear();
  assert.equal(
    cache.get({ ...request, asset: "env/c" }, () => null, 10_000),
    null,
  );
});

test("nextImageAutoRetryDelay schedules bounded silent backoff and stops when exhausted or non-retryable", () => {
  assert.equal(nextImageAutoRetryDelay(0, true), 300);
  assert.equal(nextImageAutoRetryDelay(1, true), 900);
  assert.equal(nextImageAutoRetryDelay(2, true), null);
  assert.equal(nextImageAutoRetryDelay(-1, true), null);
  assert.equal(nextImageAutoRetryDelay(0, false), null);
});

test("isRetryableImageGrantError rejects permanent protocol/domain errors and allows transient errors", () => {
  assert.equal(isRetryableImageGrantError({ code: "command_rejected", reason: "resource_invalid" }), false);
  assert.equal(isRetryableImageGrantError({ code: "forbidden" }), false);
  assert.equal(isRetryableImageGrantError({ code: "invalid_params" }), false);
  assert.equal(isRetryableImageGrantError({ code: "protocol_mismatch" }), false);
  assert.equal(isRetryableImageGrantError({ code: "timeout" }), true);
  assert.equal(isRetryableImageGrantError({ code: "connection_lost" }), true);
  assert.equal(isRetryableImageGrantError({ code: "internal" }), true);
});

test("sameImageRequestIdentity distinguishes live.revision and filePath changes", () => {
  assert.equal(sameImageRequestIdentity(request, { ...request }), true);
  assert.equal(
    sameImageRequestIdentity(request, { ...request, live: { workspaceId: "space", revision: "v2" } }),
    false,
  );
  assert.equal(sameImageRequestIdentity(request, { ...request, filePath: "other.png" }), false);
});
