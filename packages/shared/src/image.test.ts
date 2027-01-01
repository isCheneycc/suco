import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sniffImageMime } from "./image.ts";

describe("sniffImageMime", () => {
  test("sniffs PNG, JPEG, GIF, and WebP signatures and rejects empty, truncated, non-WebP RIFF, and spoofed text bytes", () => {
    assert.equal(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), "image/png");
    assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
    assert.equal(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), "image/gif");
    assert.equal(
      sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])),
      "image/webp",
    );

    assert.equal(sniffImageMime(new Uint8Array(0)), undefined);
    assert.equal(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e])), undefined);
    assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8])), undefined);
    assert.equal(
      sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45])),
      undefined,
    );
    assert.equal(sniffImageMime(new TextEncoder().encode("fake.png plain text payload")), undefined);
  });
});
