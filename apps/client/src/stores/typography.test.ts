import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_TYPOGRAPHY,
  isDefaultTypography,
  lineHeight,
  parseTypography,
  TEXT_SIZES,
  uiTextClass,
  uiWeight,
} from "./typography.ts";

test("nothing saved, or something unreadable, is the default", () => {
  assert.deepEqual(parseTypography(undefined), DEFAULT_TYPOGRAPHY);
  assert.deepEqual(parseTypography("16"), DEFAULT_TYPOGRAPHY);
  assert.deepEqual(parseTypography({ reply: null }), DEFAULT_TYPOGRAPHY);
});

test("keeps what was picked, and only sizes and weights still offered", () => {
  const read = parseTypography({
    reply: { size: 18, weight: 500 },
    composer: { size: 99, weight: 600 },
    code: { size: 12, weight: 450 },
  });
  assert.deepEqual(read, {
    ui: { size: 14, weight: 400 },
    reply: { size: 18, weight: 500 },
    composer: { size: DEFAULT_TYPOGRAPHY.composer.size, weight: 600 },
    code: { size: 12, weight: DEFAULT_TYPOGRAPHY.code.weight },
  });
  assert.equal(isDefaultTypography(read), false);
  assert.equal(isDefaultTypography(parseTypography({})), true);
});

test("the defaults are the ones asked for: replies 16, the composer and code 14, regular weight", () => {
  assert.deepEqual(DEFAULT_TYPOGRAPHY, {
    ui: { size: 14, weight: 400 },
    reply: { size: 16, weight: 400 },
    composer: { size: 14, weight: 400 },
    code: { size: 14, weight: 400 },
  });
  assert.equal(lineHeight(16, 1.7), 27);
  assert.equal(lineHeight(14, 20 / 13), 22);
});

test("UI choices round-trip independently and a UI-only change enables reset", () => {
  assert.deepEqual(TEXT_SIZES.ui, [12, 13, 14, 15, 16]);
  for (const ui of [
    { size: 16, weight: 400 },
    { size: 14, weight: 700 },
    { size: 12, weight: 500 },
  ]) {
    const saved = { ...DEFAULT_TYPOGRAPHY, ui };
    const restored = parseTypography(JSON.parse(JSON.stringify(saved)));
    assert.deepEqual(restored, saved);
    assert.equal(isDefaultTypography(restored), false);
  }
  assert.deepEqual(parseTypography({ ui: { size: 17, weight: 450 } }), DEFAULT_TYPOGRAPHY);
});

test("UI labels keep their relative sizes and scale line spacing, with a floor for small captions", () => {
  const regular = DEFAULT_TYPOGRAPHY.ui;
  assert.equal(uiTextClass(regular, "sm"), "text-sm");
  assert.equal(uiTextClass(regular, 11.5, 400, 16), "text-[11.5px] leading-[16px]");
  const small = { size: 12, weight: 400 };
  assert.equal(uiTextClass(small, 11, 400, 16), "text-[10px] leading-[15px]");
  assert.equal(uiTextClass(small, "sm"), "text-[12px] leading-[17px]");
  const large = { size: 16, weight: 500 };
  assert.equal(uiTextClass(large, 13.5), "text-[15.5px] font-[500]");
  assert.equal(uiTextClass(large, "xs", 400, 17), "text-[14px] leading-[20px] font-[500]");
  assert.equal(uiTextClass(large, "sm", 500), "text-[16px] leading-[23px] font-[600]");
});

test("emphasis advances with the UI weight, capped at bold", () => {
  const weights = [400, 500, 600, 700];
  const levels = (base: number) => weights.map((weight) => uiWeight(base, weight));
  assert.deepEqual(levels(400), [400, 500, 600, 700]);
  assert.deepEqual(levels(500), [500, 600, 700, 700]);
  assert.deepEqual(levels(600), [600, 700, 700, 700]);
  assert.deepEqual(levels(700), [700, 700, 700, 700]);
});
