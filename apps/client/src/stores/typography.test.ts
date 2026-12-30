import assert from "node:assert/strict";
import { test } from "node:test";
import { withFallbackLocale } from "./i18n.ts";
import { extractThemeTypography } from "./theme.ts";
import {
  bodyTextClass,
  codeMetrics,
  composerHeadingMetrics,
  DEFAULT_TYPOGRAPHY,
  fontFamilyClass,
  HOST_LINE_RATIOS,
  hostTextMetrics,
  INLINE_BLOCK_KINDS,
  INLINE_ICON_SIZES,
  INLINE_STANDALONE_ICON_SIZES,
  inlineMetricsForHost,
  inlineMonoMetrics,
  inlineTextClass,
  lineHeight,
  listMarkerClass,
  markdownListFontClasses,
  orderedListLayout,
  parseTypographyOverrides,
  resolveTypography,
  TEXT_SIZES,
  TEXT_WEIGHTS,
  textBlockMetrics,
  textChoices,
  themedTextStyle,
  UI_DESIGN_BASE,
  UI_ICON_SIZES,
  uiIconSize,
  uiLabelTextClass,
  uiListMarkerClass,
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
    assert.equal(uiIconSize(ui), 14);
    assert.equal(uiLabelTextClass(ui), "text-[13px] font-[500] leading-[1.4]");
    assert.equal(uiTextClass(UI_DESIGN_BASE, "sm"), "text-sm");
    assert.equal(uiIconSize(UI_DESIGN_BASE), 16);
    assert.equal(uiLabelTextClass(UI_DESIGN_BASE), "text-[14px] leading-[1.4]");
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

test("listMarkerClass tracks body size, leading and theme overrides one weight step bolder", () => {
  assert.equal(listMarkerClass({ size: 16, weight: 400 }, 1.7), "text-[16px] leading-[27px] font-[500] tabular-nums");
  assert.equal(listMarkerClass({ size: 18, weight: 500 }, 1.7), "text-[18px] leading-[31px] font-[600] tabular-nums");
  assert.equal(listMarkerClass({ size: 20, weight: 600 }, 1.6), "text-[20px] leading-[32px] font-[700] tabular-nums");
  assert.equal(listMarkerClass({ size: 14, weight: 700 }, 1.5), "text-[14px] leading-[21px] font-[700] tabular-nums");
  assert.equal(listMarkerClass({ size: 14, weight: 400 }), "text-[14px] font-[500] tabular-nums");

  const theme = extractThemeTypography({ theme: { "font-size-reply": "19pt", "font-size-composer": "16pt" } });
  const chosen = resolveTypography({ reply: { size: 14, weight: 500 }, composer: { size: 12, weight: 600 } });
  const reply = themedTextStyle("reply", chosen, theme);
  const composer = themedTextStyle("composer", chosen, theme);
  assert.equal(bodyTextClass(reply, 1.7), "text-[19px] leading-[32px] font-[500]");
  assert.equal(listMarkerClass(reply, 1.7), "text-[19px] leading-[32px] font-[600] tabular-nums");
  assert.equal(bodyTextClass(composer, 1.5), "text-[16px] leading-[24px] font-[600]");
  assert.equal(listMarkerClass(composer, 1.5), "text-[16px] leading-[24px] font-[700] tabular-nums");
});

test("uiListMarkerClass tracks UI scale, leading and weight cap across text settings", () => {
  assert.equal(uiListMarkerClass(UI_DESIGN_BASE, "sm", 24), "text-sm leading-[24px] font-[500] tabular-nums");
  assert.equal(uiListMarkerClass(UI_DESIGN_BASE, 13, 20), "text-[13px] leading-[20px] font-[500] tabular-nums");

  const larger = { size: 16, weight: 500 };
  assert.equal(uiTextClass(larger, "sm", 400, 24), "text-[16px] leading-[27px] font-[500]");
  assert.equal(uiListMarkerClass(larger, "sm", 24), "text-[16px] leading-[27px] font-[600] tabular-nums");
  assert.equal(uiTextClass(larger, 13, 400, 20), "text-[15px] leading-[23px] font-[500]");
  assert.equal(uiListMarkerClass(larger, 13, 20), "text-[15px] leading-[23px] font-[600] tabular-nums");

  const boldSmall = { size: 12, weight: 700 };
  assert.equal(uiListMarkerClass(boldSmall, 13, 20), "text-[11px] leading-[17px] font-[700] tabular-nums");
  assert.equal(uiListMarkerClass(boldSmall, "sm", 24), "text-[12px] leading-[21px] font-[700] tabular-nums");
});

test("orderedListLayout scales indent and marker width so two-digit tabular markers fit inside the clipped editor", () => {
  assert.deepEqual(orderedListLayout(10), { indent: 20, markerWidth: 32 });
  assert.deepEqual(orderedListLayout(12), { indent: 21, markerWidth: 32 });
  assert.deepEqual(orderedListLayout(14), { indent: 24, markerWidth: 32 });
  assert.deepEqual(orderedListLayout(16), { indent: 27, markerWidth: 32 });
  assert.deepEqual(orderedListLayout(18), { indent: 30, markerWidth: 34 });
  assert.deepEqual(orderedListLayout(28), { indent: 46, markerWidth: 50 });

  // Cover every valid non-UI theme font size (10–28pt in theme.ts, superset of TEXT_SIZES.composer) so both viewport
  // room (indent + 4 - 6) and marker box inner width (markerWidth - 6) clear Figtree Bold two-digit width (~1.512x).
  for (let size = 10; size <= 28; size += 1) {
    const { indent, markerWidth } = orderedListLayout(size);
    const worstCaseTwoDigit = size * 1.52;
    assert.ok(indent + 4 - 6 >= worstCaseTwoDigit, `viewport clips two-digit marker at ${size}pt`);
    assert.ok(markerWidth - 6 >= worstCaseTwoDigit, `marker box clips/wraps two-digit marker at ${size}pt`);
  }
});

test("markdownListFontClasses isolates unordered bullet font and resets ordered lists and nested prose blocks", () => {
  const body = "font-[family-name:Figtree,sans-serif] antialiased";
  const bullet = "font-[family-name:Katagami_Mono,monospace] antialiased";
  const classes = markdownListFontClasses(body, bullet);
  assert.deepEqual(classes, {
    unorderedList: bullet,
    orderedList: body,
    heading: body,
    blockquote: body,
    table: body,
    details: body,
  });
});

test("inlineMetricsForHost preserves default proportions and stays inside host line budgets across 10-28pt", () => {
  const defaultComposer = inlineMetricsForHost(hostTextMetrics(DEFAULT_TYPOGRAPHY.composer, "composer"), "composer");
  assert.equal(defaultComposer.host.lineHeight, 21);
  assert.equal(inlineTextClass(defaultComposer.label), "text-[14px] leading-[18px] font-[400]");
  assert.equal(inlineTextClass(defaultComposer.detail), "text-[12px] leading-[18px] font-[400]");
  assert.equal(inlineTextClass(defaultComposer.compact), "text-[14px] leading-[18px] font-[500]");
  assert.equal(inlineTextClass(defaultComposer.keycap), "text-[11px] leading-[13px] font-[500]");
  assert.equal(defaultComposer.iconSize, 12);
  assert.equal(defaultComposer.compactIconSize, 12);
  assert.equal(defaultComposer.providerIconSize, 13);

  const defaultMessage = inlineMetricsForHost(hostTextMetrics(DEFAULT_TYPOGRAPHY.reply, "message"), "prose");
  assert.equal(defaultMessage.host.lineHeight, 26);
  assert.equal(inlineTextClass(defaultMessage.label), "text-[15px] leading-[20px] font-[400]");
  assert.equal(inlineTextClass(defaultMessage.compact), "text-[14px] leading-[18px] font-[500]");
  assert.equal(defaultMessage.bordered.padY, 1);
  assert.equal(inlineTextClass(defaultMessage.bordered.label), "text-[15px] leading-[18px] font-[500]");
  assert.equal(inlineTextClass(defaultMessage.bordered.detail), "text-[13px] leading-[18px] font-[400]");
  assert.equal(defaultMessage.standaloneProviderIconSize, 14);
  assert.equal(defaultMessage.standaloneIconSize, 16);
  assert.equal(defaultMessage.middleIconOffsetY, -1.5);
  assert.equal(defaultMessage.skeletonHeight, 20);

  // Full 10-28pt theme range (superset of TEXT_SIZES) across all hosts and weights.
  for (const host of ["composer", "message", "reply"] as const) {
    const mode = host === "composer" ? "composer" : "prose";
    for (let size = 10; size <= 28; size += 1) {
      for (const weight of TEXT_WEIGHTS) {
        const hostMetrics = hostTextMetrics({ size, weight }, host);
        const m = inlineMetricsForHost(hostMetrics, mode);
        assert.equal(m.host.lineHeight, lineHeight(size, HOST_LINE_RATIOS[host]));
        // Primary and secondary texts share tight leading strictly below host lineHeight.
        assert.equal(m.detail.lineHeight, m.label.lineHeight);
        assert.ok(m.label.lineHeight <= m.host.lineHeight - 2, `${host} ${size}pt label leading`);
        assert.ok(m.compact.lineHeight <= m.host.lineHeight - 2, `${host} ${size}pt compact leading`);
        assert.ok(m.labelEmphasized.weight >= weight && m.labelEmphasized.weight <= 700);
        // Bordered pill chrome (border 1pt + padY on top and bottom) fits inside host lineHeight.
        const borderedTotal = m.bordered.label.lineHeight + 2 * (1 + m.bordered.padY);
        assert.equal(m.bordered.detail.lineHeight, m.bordered.label.lineHeight);
        assert.ok(borderedTotal <= m.host.lineHeight - 1, `${host} ${size}pt bordered total ${borderedTotal}`);
        assert.ok(m.bordered.iconSize <= m.bordered.label.lineHeight);
        // Keycap (1pt border top & bottom) fits inside host lineHeight.
        assert.ok(m.keycap.lineHeight + 2 <= m.host.lineHeight - 1, `${host} ${size}pt keycap`);
        // Icons stay discrete and never taller than their enclosing box.
        const middleBound = Math.max(10, Math.floor(m.host.lineHeight - 0.25 * size - 1));
        assert.ok(INLINE_ICON_SIZES.includes(m.iconSize));
        assert.ok(INLINE_ICON_SIZES.includes(m.compactIconSize));
        assert.ok(INLINE_STANDALONE_ICON_SIZES.includes(m.standaloneIconSize));
        assert.ok(m.iconSize <= m.label.lineHeight);
        assert.ok(m.compactIconSize <= m.compact.lineHeight);
        assert.ok(m.providerIconSize <= m.label.lineHeight);
        assert.ok(
          m.standaloneIconSize <= middleBound,
          `${host} ${size}pt standaloneIcon ${m.standaloneIconSize} > ${middleBound}`,
        );
        assert.ok(m.standaloneProviderIconSize <= Math.max(10, Math.floor(0.5 * m.host.lineHeight + 0.35 * size)));
        assert.ok(m.skeletonHeight <= middleBound);
      }
    }
  }
});

test("textBlockMetrics and composerHeadingMetrics keep heading and table attachments within block budgets across 10-28pt", () => {
  for (const host of ["message", "reply"] as const) {
    for (let baseSize = 10; baseSize <= 28; baseSize += 1) {
      const style = { size: baseSize, weight: 400 };
      for (const block of INLINE_BLOCK_KINDS) {
        const blockHost = textBlockMetrics(host, style, block);
        const m = inlineMetricsForHost(blockHost, "prose");
        const middleBound = Math.max(10, Math.floor(blockHost.lineHeight - 0.25 * blockHost.size - 1));
        assert.ok(
          m.label.lineHeight <= blockHost.lineHeight - 1,
          `${host} ${baseSize}pt ${block} label ${m.label.lineHeight} > ${blockHost.lineHeight - 1}`,
        );
        assert.ok(
          m.compact.lineHeight <= blockHost.lineHeight - 1,
          `${host} ${baseSize}pt ${block} compact ${m.compact.lineHeight}`,
        );
        const borderedTotal = m.bordered.label.lineHeight + 2 * (1 + m.bordered.padY);
        assert.ok(
          borderedTotal <= blockHost.lineHeight,
          `${host} ${baseSize}pt ${block} bordered ${borderedTotal} > ${blockHost.lineHeight}`,
        );
        assert.ok(
          m.skeletonHeight <= middleBound,
          `${host} ${baseSize}pt ${block} skeleton ${m.skeletonHeight} > ${middleBound}`,
        );
        assert.ok(
          m.standaloneIconSize <= middleBound,
          `${host} ${baseSize}pt ${block} standaloneIcon ${m.standaloneIconSize} > ${middleBound}`,
        );
        assert.ok(
          m.standaloneProviderIconSize <= Math.max(10, Math.floor(0.5 * blockHost.lineHeight + 0.35 * blockHost.size)),
        );
      }
    }
  }

  // Review M1 regressions: Message 20pt table/h4, Reply 14pt h4, Composer 28pt h3.
  const msg20Table = inlineMetricsForHost(textBlockMetrics("message", { size: 20, weight: 400 }, "table"), "prose");
  assert.ok(msg20Table.label.lineHeight < msg20Table.host.lineHeight);
  const msg20H4 = inlineMetricsForHost(textBlockMetrics("message", { size: 20, weight: 400 }, "h4"), "prose");
  assert.ok(msg20H4.label.lineHeight < msg20H4.host.lineHeight);
  const reply14H4 = inlineMetricsForHost(textBlockMetrics("reply", { size: 14, weight: 400 }, "h4"), "prose");
  assert.equal(reply14H4.bordered.padY, 0);
  assert.ok(reply14H4.bordered.label.lineHeight + 2 <= reply14H4.host.lineHeight);

  for (let size = 10; size <= 28; size += 1) {
    const style = { size, weight: 400 };
    const body = inlineMetricsForHost(hostTextMetrics(style, "composer"), "composer");
    const headings = composerHeadingMetrics(style);
    for (const level of [1, 2, 3] as const) {
      assert.ok(headings[level].size > size, `composer ${size}pt h${level} size`);
      assert.ok(headings[level].lineHeight >= body.host.lineHeight, `composer ${size}pt h${level} lineHeight`);
      assert.ok(body.label.lineHeight <= headings[level].lineHeight - 2, `composer ${size}pt tag inside h${level}`);
    }
  }
});

test("inlineMetricsForHost respects tighter custom block lineHeight and stays independent of UI size", () => {
  // Review S1/R2-M1 tight-host counterexamples: 10/13 bordered+keycap+standaloneIcon and 22/28 middle skeleton.
  const tinyTight = inlineMetricsForHost({ size: 10, weight: 400, lineHeight: 13 }, "prose");
  assert.equal(tinyTight.bordered.padY, 0);
  assert.ok(tinyTight.bordered.label.lineHeight + 2 <= 13);
  assert.ok(tinyTight.keycap.lineHeight + 2 <= 13);
  assert.equal(tinyTight.standaloneIconSize, 10);
  assert.equal(tinyTight.skeletonHeight, 10);

  const headingTight = inlineMetricsForHost({ size: 22, weight: 600, lineHeight: 28 }, "prose");
  assert.ok(headingTight.skeletonHeight <= 21);
  assert.ok(headingTight.standaloneIconSize <= 21);

  const tightHeading = inlineMetricsForHost({ size: 20, weight: 600, lineHeight: 25 }, "prose");
  assert.ok(tightHeading.label.lineHeight <= 23);
  assert.ok(tightHeading.bordered.label.lineHeight + 2 * (1 + tightHeading.bordered.padY) <= 24);
  assert.ok(tightHeading.skeletonHeight <= 19);

  // Changing UI typography cannot affect composer/message/reply inline metrics.
  const uiSmall = resolveTypography({ ui: { size: 12, weight: 400 } });
  const uiLarge = resolveTypography({ ui: { size: 16, weight: 700 } });
  assert.deepEqual(
    inlineMetricsForHost(hostTextMetrics(uiSmall.composer, "composer"), "composer"),
    inlineMetricsForHost(hostTextMetrics(uiLarge.composer, "composer"), "composer"),
  );
  assert.deepEqual(
    inlineMetricsForHost(hostTextMetrics(uiSmall.reply, "message"), "prose"),
    inlineMetricsForHost(hostTextMetrics(uiLarge.reply, "message"), "prose"),
  );
});

test("inlineMonoMetrics caps size to host label and derives leading from final monoSize across 10-28pt", () => {
  for (const host of ["message", "reply"] as const) {
    for (let hostSize = 10; hostSize <= 28; hostSize += 1) {
      const m = inlineMetricsForHost(hostTextMetrics({ size: hostSize, weight: 400 }, host), "prose");
      for (let codeSize = 10; codeSize <= 28; codeSize += 1) {
        const mono = inlineMonoMetrics(m, codeSize);
        assert.ok(mono.size <= m.label.size, `mono size capped at ${hostSize}/${codeSize}`);
        assert.equal(mono.size, Math.max(10, Math.min(codeSize, m.label.size)));
        assert.ok(mono.lineHeight <= m.label.lineHeight);
        assert.equal(mono.lineHeight, Math.max(12, Math.min(m.label.lineHeight, Math.round(mono.size * 1.35))));
      }
    }
  }
  // Regression check: 27pt message + 10pt code derives 14pt leading (not 35pt) so small mono stays compact.
  const largeMessage = inlineMetricsForHost(hostTextMetrics({ size: 27, weight: 400 }, "message"), "prose");
  assert.deepEqual(inlineMonoMetrics(largeMessage, 10), { size: 10, weight: 400, lineHeight: 14 });
});

test("uiIconSize steps text-paired UI icons across discrete optical sizes and tracks theme overrides", () => {
  assert.deepEqual(
    TEXT_SIZES.ui.map((size) => uiIconSize({ size, weight: 400 }, 16)),
    [14, 14, 16, 16, 18],
  );
  assert.deepEqual(
    TEXT_SIZES.ui.map((size) => uiIconSize({ size, weight: 400 }, 14)),
    [12, 12, 14, 14, 16],
  );
  assert.deepEqual(
    TEXT_SIZES.ui.map((size) => uiIconSize({ size, weight: 400 }, 12)),
    [12, 12, 12, 12, 14],
  );
  assert.deepEqual(
    TEXT_SIZES.ui.map((size) => uiIconSize({ size, weight: 400 }, 20)),
    [18, 18, 20, 20, 20],
  );
  for (const base of UI_ICON_SIZES) {
    assert.equal(uiIconSize(UI_DESIGN_BASE, base), base);
  }
  const themedSmall = themedTextStyle(
    "ui",
    DEFAULT_TYPOGRAPHY,
    extractThemeTypography({ theme: { "font-size-ui": "12pt" } }),
  );
  const themedLarge = themedTextStyle(
    "ui",
    DEFAULT_TYPOGRAPHY,
    extractThemeTypography({ theme: { "font-size-ui": "16pt" } }),
  );
  assert.equal(uiIconSize(themedSmall), 14);
  assert.equal(uiIconSize(themedLarge), 18);
  // Weight changes do not alter the discrete icon size.
  assert.equal(uiIconSize({ size: 14, weight: 700 }), 16);
});

test("uiLabelTextClass preserves unitless 1.4 leading across UI sizes, weights, and theme overrides", () => {
  assert.deepEqual(
    TEXT_SIZES.ui.map((size) => uiLabelTextClass({ size, weight: 400 })),
    [
      "text-[12px] leading-[1.4]",
      "text-[13px] leading-[1.4]",
      "text-[14px] leading-[1.4]",
      "text-[15px] leading-[1.4]",
      "text-[16px] leading-[1.4]",
    ],
  );
  assert.equal(uiLabelTextClass({ size: 16, weight: 700 }), "text-[16px] font-[700] leading-[1.4]");
  assert.equal(uiLabelTextClass({ size: 14, weight: 500 }, 500), "text-[14px] font-[600] leading-[1.4]");
  assert.equal(uiLabelTextClass({ size: 16, weight: 700 }, 600), "text-[16px] font-[700] leading-[1.4]");
  const themed = themedTextStyle(
    "ui",
    { ...DEFAULT_TYPOGRAPHY, ui: { size: 14, weight: 500 } },
    extractThemeTypography({ theme: { "font-size-ui": "16pt" } }),
  );
  assert.equal(uiLabelTextClass(themed), "text-[16px] font-[500] leading-[1.4]");
});
