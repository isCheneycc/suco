import assert from "node:assert/strict";
import test from "node:test";
import {
  canKeepImage,
  imageFailureForRequest,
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

test("a zero grant budget disables reuse", () => {
  const cache = createImageGrantCache(0);
  cache.set({ ...granted, expiresAt: 60_000, url: "http://127.0.0.1:4300/a" });
  assert.equal(cache.size(), 0);
});

test("grant hits refresh recency and pruning keeps the original expiry", () => {
  const cache = createImageGrantCache(2);
  let validA = true;
  const grantA = { ...request, asset: "env/a", valid: () => validA, expiresAt: 60_000, url: "http://127.0.0.1:4300/a" };
  const grantB = { ...request, asset: "env/b", valid: () => true, expiresAt: 20_000, url: "http://127.0.0.1:4300/b" };
  const grantC = { ...request, asset: "env/c", valid: () => true, expiresAt: 80_000, url: "http://127.0.0.1:4300/c" };

  cache.set(grantA);
  cache.set(grantB);
  assert.equal(cache.size(), 2);

  // Hitting grantA refreshes its recency, so inserting grantC evicts grantB instead of grantA.
  assert.equal(cache.get({ ...request, asset: "env/a" }, () => null, 10_000)?.url, grantA.url);
  cache.set(grantC);
  assert.equal(
    cache.get({ ...request, asset: "env/b" }, () => null, 10_000),
    null,
  );
  assert.equal(cache.get({ ...request, asset: "env/a" }, () => null, 10_000)?.url, grantA.url);
  assert.equal(cache.get({ ...request, asset: "env/c" }, () => null, 10_000)?.url, grantC.url);

  // Prune drops only expired or device-invalidated entries and leaves valid grants untouched without extending expiry.
  validA = false;
  assert.equal(cache.prune(10_000), 1);
  assert.equal(cache.size(), 1);
  assert.equal(cache.get({ ...request, asset: "env/c" }, () => null, 74_999)?.expiresAt, 80_000);
  // Still expires strictly at margin / expiry boundary.
  assert.equal(
    cache.get({ ...request, asset: "env/c" }, () => null, 75_000),
    null,
  );
  assert.equal(cache.prune(80_000), 1);
  assert.equal(cache.size(), 0);
});

test("repeated prune across 0-60s every 5s preserves valid grants so remounts only miss at t=0s and t=55s", () => {
  const cache = createImageGrantCache();
  const imgReq: ImageRequest = { ...request, asset: "env/img", attempt: 0 };
  const expiredReq: ImageRequest = { ...request, asset: "env/expiring", attempt: 1 };
  cache.set({
    ...expiredReq,
    valid: () => true,
    expiresAt: 60_000,
    url: "http://127.0.0.1:4300/expiring",
  });

  const missTimes: number[] = [];
  let seq = 0;

  for (let t = 0; t <= 60_000; t += 5_000) {
    cache.prune(t);
    const hit = cache.get(imgReq, () => null, t);
    if (!hit) {
      missTimes.push(t);
      cache.set({
        ...imgReq,
        valid: () => true,
        expiresAt: t + 60_000,
        url: `http://127.0.0.1:4300/img-${++seq}`,
      });
    }
  }

  assert.deepEqual(missTimes, [0, 55_000]);
  // At t=60_000 the older grant is expired and pruned; the refreshed t=55_000 grant remains reusable at t=65_000.
  assert.equal(
    cache.get(expiredReq, () => null, 60_000),
    null,
  );
  assert.equal(cache.prune(65_000), 0);
  assert.equal(cache.get(imgReq, () => null, 65_000)?.url, "http://127.0.0.1:4300/img-2");
});

test("only the loaded, still mounted snapshot survives ticket expiry, never a new read", () => {
  const snapshot = { ...granted, live: undefined, version: "digest" };
  assert.equal(canKeepImage(snapshot, snapshot, null, 101, snapshot), true);
  assert.equal(canKeepImage(snapshot, snapshot, null, 101), false);
  assert.equal(canKeepImage(snapshot, snapshot, null, 101, { ...snapshot }), false);
  assert.equal(canReuseGrant(snapshot, snapshot, null, 101), false);
  for (const mutable of [granted, { ...snapshot, version: undefined }, { ...granted, version: "v1" }]) {
    assert.equal(canKeepImage(mutable, mutable, null, 101, mutable), false);
  }
});

test("retaining decoded pixels still requires the same resource, attempt and authorization", () => {
  const shown = { ...granted, live: undefined, version: "v1" };
  for (const change of [
    { endpoint: { ...request.endpoint } },
    { version: "v2" },
    { asset: "another" },
    { filePath: "other.png" },
    { attempt: 1 },
    { live: request.live },
  ]) {
    assert.equal(canKeepImage(shown, { ...shown, ...change }, null, 101, shown), false);
  }
  assert.equal(canKeepImage(shown, shown, "decoder failed", 101, shown), false);
  const revoked = { ...shown, valid: () => false };
  assert.equal(canKeepImage(revoked, revoked, null, 101, revoked), false);
});

test("a terminal decoder error survives ticket eviction until an explicit retry or source change", () => {
  const cache = createImageGrantCache();
  const failed = { ...granted, url: "first", live: undefined, version: "v1" };
  cache.set(failed);
  const terminal = { request: failed, reason: "" };
  cache.prune(101);
  assert.equal(cache.size(), 0);
  assert.equal(imageFailureForRequest(terminal, { ...failed }), "");
  assert.equal(imageFailureForRequest(terminal, { ...failed, attempt: 1 }), null);
  assert.equal(imageFailureForRequest(terminal, { ...failed, endpoint: { ...failed.endpoint } }), null);
  assert.equal(imageFailureForRequest(terminal, { ...failed, version: "v2" }), null);
});

test("createImageGrantCache separates distinct artifact filePaths under the same asset key", () => {
  const cache = createImageGrantCache(4);
  const reqA: ImageRequest = { ...request, live: undefined, version: "rev1", filePath: "a.png" };
  const reqB: ImageRequest = { ...request, live: undefined, version: "rev1", filePath: "b.png" };
  cache.set({ ...reqA, valid: () => true, expiresAt: 60_000, url: "http://127.0.0.1:4300/a" });
  cache.set({ ...reqB, valid: () => true, expiresAt: 60_000, url: "http://127.0.0.1:4300/b" });

  assert.equal(cache.size(), 2);
  assert.equal(cache.get(reqA, () => null, 10_000)?.url, "http://127.0.0.1:4300/a");
  assert.equal(cache.get(reqB, () => null, 10_000)?.url, "http://127.0.0.1:4300/b");

  cache.forget(reqA.asset, "http://127.0.0.1:4300/a");
  assert.equal(
    cache.get(reqA, () => null, 10_000),
    null,
  );
  assert.equal(cache.get(reqB, () => null, 10_000)?.url, "http://127.0.0.1:4300/b");
});
