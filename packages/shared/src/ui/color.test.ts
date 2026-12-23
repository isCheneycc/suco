import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  cssColorToHex,
  formatHslCss,
  formatRgbCss,
  hexWithAlpha,
  hslToRgb,
  isUiColorToken,
  isValidUiBackgroundValue,
  isValidUiColorValue,
  normalizeUiBackgroundValue,
  normalizeUiColorValue,
  parseCssColorToRgba,
  toHexByte,
} from "./color.ts";

describe("shared unified CSS color module", () => {
  test("parses, normalizes, and converts hex/rgb/rgba/hsl/hsla/transparent consistently", () => {
    assert.equal(toHexByte(-5), "00");
    assert.equal(toHexByte(127.6), "80");
    assert.equal(toHexByte(300), "ff");

    assert.equal(formatRgbCss(300, -5, 128), "#ff0080");
    assert.equal(formatRgbCss(255, 0, 128, 0.5), "rgba(255, 0, 128, 0.5)");
    assert.equal(formatHslCss(-30, 150, -10), "hsl(330, 100%, 0%)");
    assert.equal(formatHslCss(390, 60, 50, 0.5), "hsla(30, 60%, 50%, 0.5)");

    const [r, g, b] = hslToRgb(180, 100, 50);
    assert.deepEqual([Math.round(r), Math.round(g), Math.round(b)], [0, 255, 255]);

    assert.deepEqual(parseCssColorToRgba("transparent"), { r: 0, g: 0, b: 0, a: 0 });
    assert.deepEqual(parseCssColorToRgba("#0f8"), { r: 0, g: 255, b: 136, a: 1 });
    assert.deepEqual(parseCssColorToRgba("rgb(200 0 0 / 50%)"), { r: 200, g: 0, b: 0, a: 0.5 });
    assert.equal(parseCssColorToRgba("primary"), null);
    assert.equal(parseCssColorToRgba("javascript:alert(1)"), null);

    assert.equal(cssColorToHex("#abc"), "#aabbcc");
    assert.equal(cssColorToHex("#abcd"), "#aabbccdd");
    assert.equal(cssColorToHex("transparent"), "#00000000");
    assert.equal(cssColorToHex("rgb(200, 0, 0)"), "#c80000");
    assert.equal(cssColorToHex("rgba(200, 0, 0, 0.5)"), "#c8000080");
    assert.equal(cssColorToHex("hsl(24, 65%, 55%)"), "#d77d42");
    assert.equal(cssColorToHex("hsl(0.5turn 100% 50%)"), "#00ffff");
    assert.equal(cssColorToHex("hsl(200grad, 100%, 50%)"), "#00ffff");
    assert.equal(cssColorToHex("primary"), null);
    assert.equal(cssColorToHex("linear-gradient(90deg, #fff, #000)"), null);

    assert.equal(hexWithAlpha("#c8000080", 0.5), "#c8000040");
    assert.equal(hexWithAlpha("rgba(200, 0, 0, 0.5)", 0.5), "#c8000040");
    assert.equal(hexWithAlpha("#e76b35", 0.2), "#e76b3533");
    assert.equal(hexWithAlpha("primary", 0.5), "primary");

    assert.equal(isUiColorToken("primary"), true);
    assert.equal(isUiColorToken("#fff"), false);
    assert.equal(normalizeUiColorValue("HSL(180DEG, 50%, 40%)"), "hsl(180deg, 50%, 40%)");
    assert.equal(isValidUiColorValue("rgb(300, 0, 0)"), false);
    assert.equal(
      normalizeUiBackgroundValue("LINEAR-GRADIENT(TO   RIGHT, primary, #fff)"),
      "linear-gradient(to right, primary, #fff)",
    );
    assert.equal(isValidUiBackgroundValue("linear-gradient(90deg, #111, #222)"), true);

    // S1: Expression channel clamping mode accepts out-of-range finite channels while strict mode rejects them.
    assert.equal(parseCssColorToRgba("rgb(300, 0, 0)"), null);
    assert.deepEqual(parseCssColorToRgba("rgb(300, 0, 0)", { clampChannels: true }), { r: 255, g: 0, b: 0, a: 1 });
    assert.deepEqual(parseCssColorToRgba("rgba(255, 0, 0, 1.2)", { clampChannels: true }), {
      r: 255,
      g: 0,
      b: 0,
      a: 1,
    });
    assert.deepEqual(parseCssColorToRgba("rgb(100% 101% 0%)", { clampChannels: true }), {
      r: 255,
      g: 255,
      b: 0,
      a: 1,
    });
  });
});
