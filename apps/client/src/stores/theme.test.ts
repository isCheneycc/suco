import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  accentVars,
  BUILT_THEME,
  composeTheme,
  CUSTOM_THEME_EXAMPLE,
  CUSTOM_THEME_MAX_LENGTH,
  DEFAULT_ACCENT,
  extractThemeTypography,
  parseAccentOverride,
  parseCustomTheme,
  resolveThemeColor,
  type ThemeError,
} from "./theme.ts";

test("the built theme here is nsh.json's, which setTheme replaces whole", () => {
  const nsh = JSON.parse(readFileSync(new URL("../../nsh.json", import.meta.url), "utf8")) as { theme: unknown };
  assert.deepEqual(BUILT_THEME, nsh.theme);
});

test("custom primary colors reach buttons unless overridden by button-specific colors", () => {
  const primary = { primary: "#fafafa", "primary-foreground": "#111111" };
  const theme = composeTheme("orange", {
    light: primary,
    dark: { ...primary, action: "#abcabc", "action-hover": "#888888", "action-foreground": "#222222" },
  })?.cssVars;
  assert.equal(theme?.light?.action, primary.primary);
  assert.notEqual(theme?.light?.["action-hover"], primary.primary);
  assert.equal(theme?.light?.["action-foreground"], primary["primary-foreground"]);
  assert.equal(theme?.dark?.action, "#abcabc");
  assert.equal(theme?.dark?.["action-hover"], "#888888");
  assert.equal(theme?.dark?.["action-foreground"], "#222222");
});

test("partial primary overrides keep the original companion color and hover feedback", () => {
  const base = accentVars("orange").light;
  const bg = composeTheme("orange", { light: { primary: "#ffffff" } })?.cssVars.light;
  assert.equal(bg?.action, "#ffffff");
  assert.equal(bg?.["action-foreground"], base["primary-foreground"]);
  assert.notEqual(bg?.["action-hover"], bg?.action);
  const fg = composeTheme("orange", { light: { "primary-foreground": "#000000" } })?.cssVars.light;
  assert.equal(fg?.action, base.primary);
  assert.equal(fg?.["action-foreground"], "#000000");
});

test("resolveThemeColor resolves built-in, accent, and custom theme overrides across schemes", () => {
  assert.equal(resolveThemeColor("action-foreground", "light"), "#ffffff");
  assert.equal(resolveThemeColor("action-foreground", "dark"), "#1c1c1c");
  assert.equal(resolveThemeColor("warning", "light"), BUILT_THEME.cssVars.light.warning);
  assert.equal(resolveThemeColor("warning", "dark"), BUILT_THEME.cssVars.dark.warning);
  assert.equal(resolveThemeColor("action-foreground", "light", "blue"), "#ffffff");
  assert.equal(
    resolveThemeColor("action-foreground", "light", "orange", { light: { "action-foreground": "#123456" } }),
    "#123456",
  );
  assert.equal(
    resolveThemeColor("action-foreground", "light", "orange", { light: { "primary-foreground": "#654321" } }),
    "#654321",
  );
});

test("palette ids and historic names are independent of the current default", () => {
  assert.equal(parseAccentOverride("orange"), "orange");
  assert.equal(parseAccentOverride("blue"), "blue");
  assert.equal(parseAccentOverride("teal"), "teal");
  assert.equal(parseAccentOverride("purple"), "purple");
  assert.equal(parseAccentOverride("lime"), "lime");
  assert.equal(parseAccentOverride("red"), "red");
  assert.equal(parseAccentOverride("terracotta"), "orange");
  assert.equal(parseAccentOverride("plum"), "purple");
  assert.equal(parseAccentOverride("amber"), "lime");
  assert.equal(parseAccentOverride("neon"), undefined);
  assert.equal(parseAccentOverride("toString"), undefined);
  assert.equal(parseAccentOverride(undefined), undefined);
});

test("the theme is built in order: the built one, the accent over it, the user's variables over both", () => {
  assert.equal(composeTheme(DEFAULT_ACCENT, {}), null, "nothing changed: the built theme");
  const custom = parseCustomTheme('{"light":{"primary":"#111111","background":"#fafafa"},"theme":{"radius":"1rem"}}');
  assert.ok(custom.ok);
  const theme = composeTheme("blue", custom.theme);
  assert.ok(theme);
  const { light, dark, theme: shared } = theme.cssVars;
  const blue = accentVars("blue");
  // Every built variable is still there: setTheme takes the theme whole.
  assert.deepEqual(Object.keys(light!).toSorted(), Object.keys(BUILT_THEME.cssVars.light).toSorted());
  assert.deepEqual(Object.keys(dark!).toSorted(), Object.keys(BUILT_THEME.cssVars.dark).toSorted());
  assert.equal(light!.primary, "#111111", "the user's variable wins over the accent");
  assert.equal(light!.ring, blue.light.ring, "the accent's where the user set nothing");
  assert.equal(dark!.primary, blue.dark.primary);
  assert.equal(light!.background, "#fafafa");
  assert.equal(dark!.background, BUILT_THEME.cssVars.dark.background);
  assert.equal(light!.border, BUILT_THEME.cssVars.light.border);
  assert.equal(shared!.radius, "1rem");
  // The built accent with variables of the user's.
  assert.equal(
    composeTheme(DEFAULT_ACCENT, { theme: { radius: 4 } })?.cssVars.light?.primary,
    accentVars(DEFAULT_ACCENT).light.primary,
  );
});

test("a custom theme validates structure, CSS colors, fonts, lengths, and reports offending fields", () => {
  assert.deepEqual(parseCustomTheme(""), { ok: true, theme: {} });
  assert.deepEqual(parseCustomTheme('{"cssVars":{"dark":{"primary":"#ffffff"}}}'), {
    ok: true,
    theme: { dark: { primary: "#ffffff" } },
  });
  assert.ok(parseCustomTheme(CUSTOM_THEME_EXAMPLE).ok, "the example reads");
  assert.ok(parseCustomTheme('{"theme":{"radius":".5rem"}}').ok, "leading-dot CSS length is valid");
  for (const valid of [
    "transparent",
    "#abc",
    "#aabbccdd",
    "rgb(255, 0, 128)",
    "rgba(255, 0, 128, 0.5)",
    "rgb(255 0 128 / 50%)",
    "rgb(100% 0 0)",
    "rgb(255 50% 0 / .5)",
    "hsl(210deg, 50%, 40%)",
    "hsl(210 50% 40% / .8)",
    "oklch(0.62 0.14 35 / 0.8)",
    "oklab(60% -0.1 0.1)",
  ]) {
    assert.ok(parseCustomTheme(JSON.stringify({ light: { primary: valid } })).ok, `accepts ${valid}`);
  }

  const invalidCases: readonly [input: string, kind: ThemeError["kind"], fieldPath?: string][] = [
    ["{", "invalidJson"],
    ["[]", "expectedObject"],
    [" ".repeat(CUSTOM_THEME_MAX_LENGTH + 1), "tooLong"],
    ['{"colors":{}}', "unknownScope", "colors"],
    ['{"light":[]}', "scopeNotObject", "light"],
    ['{"light":{"primry":"#fff"}}', "unknownVar", "primry"],
    ['{"theme":{"primary":"#fff"}}', "unknownVar", "primary"],
    ['{"light":{"primary":""}}', "colorEmpty", "light.primary"],
    ['{"light":{"primary":true}}', "colorEmpty", "light.primary"],
    ['{"light":{"primary":123}}', "colorEmpty", "light.primary"],
    ['{"light":{"primary":"not-a-color"}}', "colorInvalid", "light.primary"],
    ['{"light":{"primary":"rgb(banana)"}}', "colorInvalid", "light.primary"],
    ['{"light":{"primary":"hsl( )"}}', "colorInvalid", "light.primary"],
    ['{"light":{"primary":"oklch(1 / /)"}}', "colorInvalid", "light.primary"],
    ['{"light":{"primary":"rgb(1, 2, 3, 4, 5)"}}', "colorInvalid", "light.primary"],
    ['{"light":{"primary":"rgb(1, 2 3)"}}', "colorInvalid", "light.primary"],
    ['{"light":{"primary":"rgb(100%, 0, 0)"}}', "colorInvalid", "light.primary"],
    ['{"light":{"primary":"oklch(0.5, 0.1, 30)"}}', "colorInvalid", "light.primary"],
    ['{"light":{"primary":"hsl(120, 50, 50)"}}', "colorInvalid", "light.primary"],
    ['{"theme":{"radius":"banana"}}', "radiusInvalid", "theme.radius"],
    ['{"theme":{"radius":-4}}', "radiusRange", "theme.radius"],
    ['{"theme":{"radius-xl":"bad"}}', "radiusInvalid", "theme.radius-xl"],
    ['{"theme":{"radius-xl":-2}}', "radiusRange", "theme.radius-xl"],
    ['{"theme":{"font-size-reply":99}}', "fontSizeRange", "theme.font-size-reply"],
    ['{"theme":{"font-sans":"bad[font]"}}', "fontInvalid", "theme.font-sans"],
    ...[11.9, "16.1pt", 28, "12em", "14", null].map((v): [string, ThemeError["kind"], string] => [
      JSON.stringify({ theme: { "font-size-ui": v } }),
      "fontSizeRange",
      "theme.font-size-ui",
    ]),
    ...["", "bad[font]", "bad;token", 42].map((v): [string, ThemeError["kind"], string] => [
      JSON.stringify({ theme: { "font-ui": v } }),
      "fontInvalid",
      "theme.font-ui",
    ]),
  ];
  for (const [input, kind, fieldPath] of invalidCases) {
    const result = parseCustomTheme(input);
    assert.equal(result.ok, false, `should reject ${input.slice(0, 60)}`);
    assert.equal(result.detail.kind, kind, `detail.kind for ${input.slice(0, 60)}`);
    if (fieldPath) {
      assert.ok(result.error.includes(fieldPath), `error "${result.error}" should identify "${fieldPath}"`);
    }
  }

  const rich = parseCustomTheme(
    '{"theme":{"radius":"0.75rem","font-sans":"Inter, PingFang SC","font-mono":"JetBrains Mono","font-size-reply":18,"font-size-code":"13pt"},"light":{"primary":"oklch(0.6 0.15 40)"}}',
  );
  assert.ok(rich.ok);
  const composed = composeTheme(DEFAULT_ACCENT, rich.theme);
  assert.deepEqual(
    composed?.cssVars.theme,
    { ...BUILT_THEME.cssVars.theme, radius: "0.75rem" },
    "derived radius steps stay linked and font tokens stay out of NSH cssVars",
  );
  assert.deepEqual(extractThemeTypography(rich.theme), {
    uiFont: null,
    uiSize: null,
    sansFont: "Inter, PingFang SC",
    monoFont: "JetBrains Mono",
    replySize: 18,
    composerSize: null,
    codeSize: 13,
  });
});

test("custom radius tokens normalize legacy units for NSH", () => {
  // Legacy `pt`, `em`, and bare `"0"` values accepted by Suco's validator are normalized to NSH-supported units.
  const legacy = parseCustomTheme(
    '{"theme":{"radius":"8pt","radius-md":".5em","radius-xl":"0","radius-2xl":18},"light":{"background":"#fafafa"}}',
  );
  assert.ok(legacy.ok);
  const composed = composeTheme(DEFAULT_ACCENT, legacy.theme);
  assert.equal(composed?.cssVars.theme?.radius, "8px");
  assert.equal(composed?.cssVars.theme?.["radius-md"], ".5rem");
  assert.equal(composed?.cssVars.theme?.["radius-xl"], "0px");
  assert.equal(composed?.cssVars.theme?.["radius-2xl"], 18);
  assert.equal(composed?.cssVars.theme?.["radius-lg"], "var(--radius)");
  assert.equal(composed?.cssVars.light?.background, "#fafafa");
  // Numeric zero radius stays valid and preserves proportional scaling formulas.
  const sharp = parseCustomTheme('{"theme":{"radius":0}}');
  assert.ok(sharp.ok);
  const sharpComposed = composeTheme(DEFAULT_ACCENT, sharp.theme);
  assert.equal(sharpComposed?.cssVars.theme?.radius, 0);
  assert.equal(sharpComposed?.cssVars.theme?.["radius-md"], "calc(var(--radius) * 0.75)");
  // Explicit derived radius step overrides pass through intact.
  const radiusStep = parseCustomTheme('{"theme":{"radius-xl":"14px","radius-2xl":18}}');
  assert.ok(radiusStep.ok);
  const stepComposed = composeTheme(DEFAULT_ACCENT, radiusStep.theme);
  assert.equal(stepComposed?.cssVars.theme?.["radius-xl"], "14px");
  assert.equal(stepComposed?.cssVars.theme?.["radius-2xl"], 18);
});

test("UI theme overrides stay separate from the reading and code fonts and NSH theme", () => {
  for (const [value, expected] of [
    [12, 12],
    ["14.5pt", 15],
    ["16px", 16],
  ] as const) {
    const parsed = parseCustomTheme(JSON.stringify({ theme: { "font-ui": " PingFang SC ", "font-size-ui": value } }));
    assert.ok(parsed.ok);
    assert.deepEqual(extractThemeTypography(parsed.theme), {
      uiFont: "PingFang SC",
      uiSize: expected,
      sansFont: null,
      monoFont: null,
      replySize: null,
      composerSize: null,
      codeSize: null,
    });
    assert.equal(composeTheme(DEFAULT_ACCENT, parsed.theme), null);
  }
});
