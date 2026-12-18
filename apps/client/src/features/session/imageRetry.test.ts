import assert from "node:assert/strict";
import test from "node:test";
import { canKeepImage, type ImageRequest } from "./imageRetry.ts";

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
