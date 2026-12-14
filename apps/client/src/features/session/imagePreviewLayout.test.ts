import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  estimatedPreviewRoom,
  matchesPreviewRoom,
  PREVIEW_INSET_X,
  PREVIEW_INSET_Y,
  previewDrawnSize,
} from "./imagePreviewLayout.ts";

describe("estimatedPreviewRoom", () => {
  it("subtracts preview chrome insets from window size", () => {
    assert.deepEqual(estimatedPreviewRoom({ width: 1280, height: 820 }), {
      width: 1280 - PREVIEW_INSET_X,
      height: 820 - PREVIEW_INSET_Y,
    });
  });

  it("returns null when the window cannot fit the preview chrome", () => {
    assert.equal(estimatedPreviewRoom({ width: 120, height: 800 }), null);
    assert.equal(estimatedPreviewRoom({ width: 800, height: 124 }), null);
    assert.equal(estimatedPreviewRoom({ width: 0, height: 0 }), null);
  });
});

describe("matchesPreviewRoom", () => {
  it("rejects the pre-attach 390×844 default modal layout and accepts the real window layout", () => {
    const win = { width: 1280, height: 820 };
    assert.equal(matchesPreviewRoom({ width: 270, height: 720 }, win), false);
    assert.equal(matchesPreviewRoom({ width: 1160, height: 696 }, win), true);
    assert.equal(matchesPreviewRoom({ width: 1159, height: 697 }, win), true);
    assert.equal(matchesPreviewRoom({ width: 1150, height: 696 }, win), false);
  });
});

describe("previewDrawnSize", () => {
  it("keeps small images at 1x without upscaling", () => {
    assert.deepEqual(previewDrawnSize({ width: 1160, height: 696 }, { width: 320, height: 240 }), {
      width: 320,
      height: 240,
      fit: "cover",
    });
  });

  it("scales wide and tall images proportionally to fit the room", () => {
    const wide = previewDrawnSize({ width: 1000, height: 600 }, { width: 2000, height: 1000 });
    assert.deepEqual(wide, { width: 1000, height: 500, fit: "cover" });

    const tall = previewDrawnSize({ width: 1000, height: 600 }, { width: 800, height: 2400 });
    assert.deepEqual(tall, { width: 200, height: 600, fit: "cover" });
  });

  it("falls back to contain when a degenerate dimension clamps up to 1pt", () => {
    const strip = previewDrawnSize({ width: 1000, height: 600 }, { width: 5000, height: 2 });
    assert.deepEqual(strip, { width: 1000, height: 1, fit: "contain" });
  });

  it("returns null for missing or non-positive inputs", () => {
    assert.equal(previewDrawnSize(null, { width: 100, height: 100 }), null);
    assert.equal(previewDrawnSize({ width: 100, height: 100 }, null), null);
    assert.equal(previewDrawnSize({ width: 100, height: 100 }, { width: 0, height: 100 }), null);
  });
});
