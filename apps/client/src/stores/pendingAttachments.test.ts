import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ResourceRef } from "@suco/protocol/client";
import {
  collectUnusedLocalUrls,
  isHomeDraftImageAttachment,
  isPendingImage,
  type PendingAttachment,
} from "./pendingAttachments.ts";

function makeRef(mime: string, overrides: Partial<Extract<ResourceRef, { kind: "user_input" }>> = {}): ResourceRef {
  return {
    kind: "user_input",
    environmentId: "env-1",
    inputId: "in-1",
    name: "file",
    mime,
    size: 128,
    blobDigest: "sha256:abc",
    mediaKind: "image",
    ...overrides,
  };
}

describe("pending image classification", () => {
  test("handles extensionless uploads, spoofed names, failed images, and >5 MiB file-kind images", () => {
    const uploadingNoExt: PendingAttachment = {
      localId: 1,
      name: "clipboard",
      status: "uploading",
      localUrl: "blob:1",
      isImage: true,
    };
    const uploadingSpoofed: PendingAttachment = {
      localId: 2,
      name: "spoofed.png",
      status: "uploading",
      isImage: false,
    };
    const largeReadyImage: PendingAttachment = {
      localId: 3,
      name: "retina.png",
      status: "ready",
      attachment: makeRef("image/png", { name: "retina.png", mediaKind: "file", size: 6 * 1024 * 1024 }),
      localUrl: "blob:3",
    };
    const failedPng: PendingAttachment = { localId: 4, name: "shot.png", status: "failed", error: "err" };

    assert.equal(isPendingImage(uploadingNoExt), true);
    assert.equal(isPendingImage(uploadingSpoofed), false);
    assert.equal(isPendingImage(largeReadyImage), true);
    assert.equal(isPendingImage(failedPng), false);

    assert.equal(isHomeDraftImageAttachment(uploadingNoExt), true);
    assert.equal(isHomeDraftImageAttachment(uploadingSpoofed), false);
    assert.equal(isHomeDraftImageAttachment(largeReadyImage), true);
    assert.equal(isHomeDraftImageAttachment(failedPng), true);
  });
});

describe("collectUnusedLocalUrls", () => {
  test("preserves carried-over and cross-key URLs; revokes dropped, failed, and non-image URLs once", () => {
    const uploading: PendingAttachment = {
      localId: 1,
      name: "a.png",
      status: "uploading",
      localUrl: "blob:keep",
      isImage: true,
    };
    const readySameUrl: PendingAttachment = {
      localId: 1,
      name: "a.png",
      status: "ready",
      attachment: makeRef("image/png", { name: "a.png" }),
      localUrl: "blob:keep",
    };
    const failed: PendingAttachment = { localId: 1, name: "a.png", status: "failed", error: "boom" };
    const readyNonImage: PendingAttachment = {
      localId: 1,
      name: "a.png",
      status: "ready",
      attachment: makeRef("application/octet-stream", { name: "a.png", mediaKind: "file" }),
    };

    assert.deepEqual(collectUnusedLocalUrls([uploading], [[readySameUrl]]), []);
    assert.deepEqual(collectUnusedLocalUrls([uploading], [[failed]]), ["blob:keep"]);
    assert.deepEqual(collectUnusedLocalUrls([uploading], [[readyNonImage]]), ["blob:keep"]);
    assert.deepEqual(collectUnusedLocalUrls([uploading, readySameUrl], []), ["blob:keep"]);
    assert.deepEqual(collectUnusedLocalUrls([uploading], [[failed], [{ ...uploading, localId: 9 }]]), []);
  });
});
