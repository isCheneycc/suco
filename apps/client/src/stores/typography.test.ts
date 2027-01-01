import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TYPOGRAPHY, fontFamilyClass, parseTypographyOverrides, resolveTypography } from "./typography.ts";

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
