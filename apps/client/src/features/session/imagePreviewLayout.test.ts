import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  constrainPreviewZoom,
  estimatedPreviewRoom,
  FIT_ZOOM,
  INLINE_IMAGE_PLACEHOLDER,
  inlineImageSize,
  matchesPreviewRoom,
  PREVIEW_INSET_X,
  PREVIEW_INSET_Y,
  previewDrawnSize,
  previewWheelFactor,
  thumbImageSize,
  zoomPreviewAt,
} from "./imagePreviewLayout.ts";

describe("thumbImageSize", () => {
  it("preserves natural aspect ratio for wide and square thumbnails without cropping", () => {
    // 2.75:1 wide image at height=84 (maxW=280) and height=60 (maxW=200)
    const wide84 = thumbImageSize({ width: 1100, height: 400 }, 84);
    assert.deepEqual(wide84, { width: 231, height: 84, fit: "cover" });
    assert.equal(wide84.width / wide84.height, 1100 / 400);

    const wide60 = thumbImageSize({ width: 1100, height: 400 }, 60);
    assert.deepEqual(wide60, { width: 165, height: 60, fit: "cover" });
    assert.equal(wide60.width / wide60.height, 1100 / 400);

    // 1:1 square image
    assert.deepEqual(thumbImageSize({ width: 512, height: 512 }, 84), { width: 84, height: 84, fit: "cover" });
    assert.deepEqual(thumbImageSize({ width: 512, height: 512 }, 60), { width: 60, height: 60, fit: "cover" });
  });

  it("shrinks height for ultra-wide images instead of cropping horizontal edges", () => {
    const ultra84 = thumbImageSize({ width: 2000, height: 400 }, 84);
    assert.deepEqual(ultra84, { width: 280, height: 56, fit: "cover" });
    assert.equal(ultra84.width / ultra84.height, 5);

    const ultra60 = thumbImageSize({ width: 2000, height: 400 }, 60);
    assert.deepEqual(ultra60, { width: 200, height: 40, fit: "cover" });
    assert.equal(ultra60.width / ultra60.height, 5);
  });

  it("clamps extreme aspect ratios and falls back to contain without cropping", () => {
    assert.deepEqual(thumbImageSize({ width: 2000, height: 200 }, 84), { width: 280, height: 36, fit: "contain" });
    assert.deepEqual(thumbImageSize({ width: 40, height: 400 }, 84), { width: 24, height: 84, fit: "contain" });
  });

  it("keeps fixed square tiles when square=true or before pixels load", () => {
    assert.deepEqual(thumbImageSize({ width: 1100, height: 400 }, 48, { square: true }), {
      width: 48,
      height: 48,
      fit: "cover",
    });
    assert.deepEqual(thumbImageSize(null, 84), { width: 84, height: 84, fit: "cover" });
    assert.deepEqual(thumbImageSize({ width: 0, height: 100 }, 60), { width: 60, height: 60, fit: "cover" });
  });
});

describe("inlineImageSize", () => {
  it("fits square, wide, small, and tall images cleanly without upscaling or letterbox bars", () => {
    assert.deepEqual(inlineImageSize({ width: 512, height: 512 }), { width: 280, height: 280, fit: "cover" });
    assert.deepEqual(inlineImageSize({ width: 1100, height: 400 }), { width: 460, height: 167, fit: "cover" });
    assert.deepEqual(inlineImageSize({ width: 80, height: 80 }), { width: 80, height: 80, fit: "cover" });
    assert.deepEqual(inlineImageSize({ width: 600, height: 1200 }), { width: 140, height: 280, fit: "cover" });
  });

  it("enforces the minimum side floor with contain for tiny or extreme-aspect images", () => {
    assert.deepEqual(inlineImageSize({ width: 20, height: 20 }), { width: 48, height: 48, fit: "contain" });
    assert.deepEqual(inlineImageSize({ width: 2000, height: 100 }), { width: 460, height: 48, fit: "contain" });
    assert.deepEqual(inlineImageSize({ width: 100, height: 2000 }), { width: 48, height: 280, fit: "contain" });
  });

  it("uses a compact placeholder before natural pixels are known", () => {
    assert.deepEqual(inlineImageSize(null), {
      width: INLINE_IMAGE_PLACEHOLDER.width,
      height: INLINE_IMAGE_PLACEHOLDER.height,
      fit: "contain",
    });
    assert.deepEqual(inlineImageSize({ width: 0, height: 100 }), {
      width: INLINE_IMAGE_PLACEHOLDER.width,
      height: INLINE_IMAGE_PLACEHOLDER.height,
      fit: "contain",
    });
  });
});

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

describe("preview zoom geometry", () => {
  const room = { width: 800, height: 600 };
  const point = { x: 600, y: 200 };

  it("keeps the same image point under the cursor across successive zooms", () => {
    const twice = zoomPreviewAt(FIT_ZOOM, 2, point, room, room);
    assert.deepEqual(twice, { scale: 2, x: -200, y: 100 });
    const more = zoomPreviewAt(twice, 2.5, point, room, room);
    assert.deepEqual(more, { scale: 2.5, x: -300, y: 150 });
    assert.deepEqual(zoomPreviewAt(more, 1, point, room, room), FIT_ZOOM);
  });

  it("clamps panning to the visible edges, centering a dimension that still fits", () => {
    const wide = { width: 800, height: 240 };
    const dragged = { scale: 2, x: -1300, y: 500 };
    assert.deepEqual(constrainPreviewZoom(dragged, wide, room), { scale: 2, x: -400, y: 0 });
    assert.deepEqual(constrainPreviewZoom(dragged, wide, { width: 1600, height: 400 }), { scale: 2, x: 0, y: 40 });
  });

  it("limits extreme deltas and centers a reduced picture", () => {
    const max = zoomPreviewAt(FIT_ZOOM, 100, point, room, room);
    assert.equal(max.scale, 8);
    assert.deepEqual(zoomPreviewAt(max, 0, point, room, room), { scale: 0.25, x: 0, y: 0 });
  });

  it("keeps precise scrolling continuous and opposite wheel movements reversible", () => {
    for (const mode of ["lines", "points"] as const) {
      const up = previewWheelFactor(-1, mode);
      assert.ok(up > previewWheelFactor(-0.5, mode) && previewWheelFactor(-0.5, mode) > 1);
      assert.ok(Math.abs(up * previewWheelFactor(1, mode) - 1) < 1e-10);
      assert.equal(previewWheelFactor(0, mode), 1);
    }
  });
});
