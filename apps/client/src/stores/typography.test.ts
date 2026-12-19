import assert from "node:assert/strict";
import { test } from "node:test";
import { withFallbackLocale } from "./i18n.ts";
import { extractThemeTypography } from "./theme.ts";
import {
  codeMetrics,
  DEFAULT_TYPOGRAPHY,
  fontFamilyClass,
  UI_DESIGN_BASE,
  TEXT_WEIGHTS,
  lineHeight,
  parseTypographyOverrides,
  resolveTypography,
  TEXT_SIZES,
  textChoices,
  uiTextClass,
  uiWeight,
} from "./typography.ts";

const parseTypography = (saved: unknown) => resolveTypography(parseTypographyOverrides(saved));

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
    ui: DEFAULT_TYPOGRAPHY.ui,
    reply: { size: 18, weight: 500 },
    composer: { size: DEFAULT_TYPOGRAPHY.composer.size, weight: 600 },
    code: { size: 12, weight: DEFAULT_TYPOGRAPHY.code.weight },
  });
});

test("each default is selectable and line heights round to whole points", () => {
  for (const role of ["ui", "reply", "composer", "code"] as const) {
    assert.ok(TEXT_SIZES[role].includes(DEFAULT_TYPOGRAPHY[role].size));
    assert.ok(TEXT_WEIGHTS.includes(DEFAULT_TYPOGRAPHY[role].weight));
  }
  assert.equal(lineHeight(16, 1.7), 27);
  assert.equal(lineHeight(14, 20 / 13), 22);
});

test("UI choices round-trip independently", () => {
  assert.deepEqual(TEXT_SIZES.ui, [12, 13, 14, 15, 16]);
  for (const ui of [
    { size: 16, weight: 400 },
    { size: 14, weight: 700 },
    { size: 12, weight: 500 },
  ]) {
    const saved = { ...DEFAULT_TYPOGRAPHY, ui };
    const restored = parseTypography(JSON.parse(JSON.stringify(saved)));
    assert.deepEqual(restored, saved);
  }
  assert.deepEqual(parseTypography({ ui: { size: 17, weight: 450 } }), DEFAULT_TYPOGRAPHY);
});

test("UI labels keep their relative sizes and scale line spacing, with a floor for small captions", () => {
  const regular = UI_DESIGN_BASE;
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

test("changing the actual product default cannot move the component design baseline", () => {
  const original = DEFAULT_TYPOGRAPHY.ui;
  try {
    DEFAULT_TYPOGRAPHY.ui = { size: 13, weight: 500 };
    const ui = parseTypography({}).ui;
    assert.equal(uiTextClass(ui, "sm"), "text-[13px] leading-[19px] font-[500]");
    assert.equal(uiWeight(ui.weight, 500), 600);
    assert.equal(uiTextClass(UI_DESIGN_BASE, "sm"), "text-sm");
  } finally {
    DEFAULT_TYPOGRAPHY.ui = original;
  }
});

test("code previews and diff rows use the file size override and preserve the device weight", () => {
  const chosen = { ...DEFAULT_TYPOGRAPHY, code: { size: 14, weight: 600 } };
  const file = extractThemeTypography({ theme: { "font-size-code": "18pt" } });
  assert.deepEqual(codeMetrics(chosen, file), { size: 18, weight: 600, rowHeight: 28 });
  assert.deepEqual(codeMetrics(chosen, extractThemeTypography({})), { size: 14, weight: 600, rowHeight: 22 });
});

test("font choices always separate inheritance from every fixed size and weight", () => {
  const weights: Record<number, string> = { 400: "常规", 500: "中等", 600: "半粗", 700: "粗体" };
  for (const role of ["ui", "reply", "composer", "code"] as const) {
    const { size, weight } = DEFAULT_TYPOGRAPHY[role];
    assert.deepEqual(textChoices(role, "size"), [
      { value: "default", title: `跟随默认（${size} pt）` },
      ...TEXT_SIZES[role].map((n) => ({ value: String(n), title: `${n} pt` })),
    ]);
    assert.deepEqual(textChoices(role, "weight"), [
      { value: "default", title: `跟随默认（${weights[weight]}）` },
      { value: "400", title: "常规" },
      { value: "500", title: "中等" },
      { value: "600", title: "半粗" },
      { value: "700", title: "粗体" },
    ]);
  }
  const changed = { ...DEFAULT_TYPOGRAPHY, ui: { size: 13, weight: 500 } };
  assert.deepEqual(textChoices("ui", "size", changed)[0], { value: "default", title: "跟随默认（13 pt）" });
  assert.deepEqual(textChoices("ui", "weight", changed)[0], { value: "default", title: "跟随默认（中等）" });
  for (const field of ["size", "weight"] as const) {
    const items = textChoices("ui", field, changed);
    assert.deepEqual(items.slice(1), textChoices("ui", field).slice(1));
    assert.equal(new Set(items.map((item) => item.title)).size, items.length);
  }
  withFallbackLocale("en", () => {
    assert.deepEqual(textChoices("ui", "size")[0], { value: "default", title: "Default (14 pt)" });
    assert.deepEqual(textChoices("ui", "weight")[0], { value: "default", title: "Default (Regular)" });
    assert.deepEqual(textChoices("reply", "size")[0], { value: "default", title: "Default (16 pt)" });
    assert.deepEqual(textChoices("ui", "weight", changed)[0], { value: "default", title: "Default (Medium)" });
  });
});

test("fontFamilyClass always ensures a generic system fallback without duplicating existing generics", () => {
  assert.equal(fontFamilyClass([null, undefined, "  "], "sans-serif"), "");
  assert.equal(fontFamilyClass(["Figtree"], "sans-serif"), "font-[family-name:Figtree,sans-serif]");
  assert.equal(
    fontFamilyClass(['"IBM Plex Sans", PingFang SC', "Figtree"], "sans-serif"),
    "font-[family-name:IBM_Plex_Sans,PingFang_SC,Figtree,sans-serif]",
  );
  assert.equal(fontFamilyClass(["Inter, system-ui"], "sans-serif"), "font-[family-name:Inter,system-ui]");
  assert.equal(fontFamilyClass(["Sans-Serif"], "sans-serif"), "font-[family-name:Sans-Serif,sans-serif]");
  assert.equal(fontFamilyClass(["Katagami Mono"], "monospace"), "font-[family-name:Katagami_Mono,monospace]");
  assert.equal(
    fontFamilyClass(["JetBrains Mono, ui-monospace", "Katagami Mono"], "monospace"),
    "font-[family-name:JetBrains_Mono,ui-monospace,Katagami_Mono]",
  );
});
