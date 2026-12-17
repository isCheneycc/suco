import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { withFallbackLocale } from "./i18n.ts";
import {
  ACCENTS,
  accentVars,
  BUILT_THEME,
  composeTheme,
  CUSTOM_THEME_EXAMPLE,
  CUSTOM_THEME_MAX_LENGTH,
  DEFAULT_ACCENT,
  extractThemeTypography,
  formatThemeError,
  parseAccentOverride,
  parseCustomTheme,
  themeFileSeed,
} from "./theme.ts";
import { DEFAULT_TYPOGRAPHY, themedTextStyle } from "./typography.ts";

test("the built theme here is nsh.json's, which setTheme replaces whole", () => {
  const nsh = JSON.parse(readFileSync(new URL("../../nsh.json", import.meta.url), "utf8")) as { theme: unknown };
  assert.deepEqual(BUILT_THEME, nsh.theme);
});

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].toSorted((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
/** A custom theme's error, asserting it has one. */
const error = (text: string) => {
  const result = parseCustomTheme(text);
  assert.ok(!result.ok, text);
  return result.error;
};

test("the built theme uses the default palette for all accent variables", () => {
  const built = accentVars(DEFAULT_ACCENT);
  for (const scheme of ["light", "dark"] as const) {
    for (const [name, value] of Object.entries(built[scheme])) {
      assert.equal(value, BUILT_THEME.cssVars[scheme][name as keyof (typeof BUILT_THEME.cssVars)["light"]], name);
    }
  }
});

test("all six palettes keep their accent colors and readable foregrounds", () => {
  assert.deepEqual(
    ACCENTS.map(({ id, light, dark }) => [id, light.color, light.on, dark.color, dark.on]),
    [
      ["orange", "#e76b35", "#1c1c1c", "#ff9361", "#1c1c1c"],
      ["teal", "#297a78", "#ffffff", "#59b5ac", "#1c1c1c"],
      ["blue", "#0271e3", "#ffffff", "#2997ff", "#1c1c1c"],
      ["purple", "#7864b5", "#ffffff", "#ab97e8", "#1c1c1c"],
      ["lime", "#637e69", "#000000", "#a4c1a7", "#1c1c1c"],
      ["red", "#b96355", "#000000", "#e19484", "#1c1c1c"],
    ],
  );
  for (const accent of ACCENTS) {
    assert.ok(contrast(accent.light.color, accent.light.on) >= 4.5, `${accent.id} light`);
    assert.ok(contrast(accent.dark.color, accent.dark.on) >= 4.5, `${accent.id} dark`);
  }
});

test("filled buttons use readable white labels in light mode and retain dark-mode colors", () => {
  for (const accent of ACCENTS) {
    const { light, dark } = (composeTheme(accent.id, {}) ?? BUILT_THEME).cssVars;
    assert.equal(light?.["action-foreground"], "#ffffff");
    assert.equal(dark?.["action-foreground"], accent.dark.on);
    assert.equal(dark?.action, accent.dark.color);
    for (const scheme of [light, dark]) {
      for (const key of ["action", "action-hover"] as const) {
        assert.ok(contrast(String(scheme?.[key]), String(scheme?.["action-foreground"])) >= 4.5, accent.id);
      }
    }
    if (accent.id === "blue") assert.equal(light?.action, accent.light.color);
  }
});

test("destructive buttons use dedicated high-contrast destructive-foreground unaffected by accent switches", () => {
  assert.equal(BUILT_THEME.cssVars.light["destructive-foreground"], "#ffffff");
  assert.equal(BUILT_THEME.cssVars.dark["destructive-foreground"], "#1c1c1c");
  assert.ok(
    contrast(BUILT_THEME.cssVars.light.destructive, BUILT_THEME.cssVars.light["destructive-foreground"]) >= 4.5,
    "light destructive contrast",
  );
  assert.ok(
    contrast(BUILT_THEME.cssVars.dark.destructive, BUILT_THEME.cssVars.dark["destructive-foreground"]) >= 4.5,
    "dark destructive contrast",
  );
  for (const accent of ACCENTS) {
    const vars = (composeTheme(accent.id, {}) ?? BUILT_THEME).cssVars;
    assert.equal(vars.light?.["destructive-foreground"], "#ffffff", accent.id);
    assert.equal(vars.dark?.["destructive-foreground"], "#1c1c1c", accent.id);
  }
  const custom = composeTheme("orange", {
    light: { "destructive-foreground": "#fafafa" },
    dark: { "destructive-foreground": "#111111" },
  })?.cssVars;
  assert.equal(custom?.light?.["destructive-foreground"], "#fafafa");
  assert.equal(custom?.dark?.["destructive-foreground"], "#111111");
  assert.equal(BUILT_THEME.cssVars.light["skill-chip"], "#e7e7e6");
  assert.equal(BUILT_THEME.cssVars.dark["skill-chip"], "#3b3b3b");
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
  const bg = composeTheme("orange", { light: { primary: "#ffffff" } })?.cssVars.light;
  assert.equal(bg?.action, "#ffffff");
  assert.equal(bg?.["action-foreground"], "#1c1c1c");
  assert.notEqual(bg?.["action-hover"], bg?.action);
  const fg = composeTheme("orange", { light: { "primary-foreground": "#000000" } })?.cssVars.light;
  assert.equal(fg?.action, "#e76b35");
  assert.equal(fg?.["action-foreground"], "#000000");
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
  // Every built variable is still there: setTheme takes the theme whole.
  assert.deepEqual(Object.keys(light!).toSorted(), Object.keys(BUILT_THEME.cssVars.light).toSorted());
  assert.deepEqual(Object.keys(dark!).toSorted(), Object.keys(BUILT_THEME.cssVars.dark).toSorted());
  assert.equal(light!.primary, "#111111", "the user's variable wins over the accent");
  assert.equal(light!.ring, "#0271e3", "the accent's where the user set nothing");
  assert.equal(light!["primary-foreground"], "#ffffff");
  assert.equal(dark!.primary, "#2997ff");
  assert.equal(dark!["primary-foreground"], "#1c1c1c");
  assert.equal(dark!["sidebar-ring"], "#2997ff");
  assert.equal(dark!["sidebar-primary-foreground"], "#1c1c1c");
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

test("a custom theme is read with its structure and names checked; NSH checks the values", () => {
  assert.deepEqual(parseCustomTheme(""), { ok: true, theme: {} });
  assert.deepEqual(parseCustomTheme('{"cssVars":{"dark":{"primary":"#ffffff"}}}'), {
    ok: true,
    theme: { dark: { primary: "#ffffff" } },
  });
  assert.ok(parseCustomTheme(CUSTOM_THEME_EXAMPLE).ok, "the example reads");
  assert.match(error("{"), /^不是有效的 JSON：/);
  assert.match(error("[]"), /应为对象/);
  assert.match(error('{"colors":{}}'), /不认识的键 "colors"/);
  assert.match(error('{"light":[]}'), /"light" 应为对象/);
  assert.match(error('{"light":{"primry":"#fff"}}'), /"light" 里没有变量 "primry"/);
  assert.match(error('{"theme":{"primary":"#fff"}}'), /"theme" 里没有变量 "primary"/);
  assert.match(error('{"light":{"primary":""}}'), /"light.primary" 应为非空颜色字符串/);
  assert.match(error('{"light":{"primary":true}}'), /应为非空颜色字符串/);
  assert.match(error('{"light":{"primary":123}}'), /应为非空颜色字符串/);
  assert.match(error('{"light":{"primary":"not-a-color"}}'), /不是有效的颜色值/);
  assert.match(error('{"light":{"primary":"rgb(banana)"}}'), /不是有效的颜色值/);
  assert.match(error('{"light":{"primary":"hsl( )"}}'), /不是有效的颜色值/);
  assert.match(error('{"light":{"primary":"oklch(1 / /)"}}'), /不是有效的颜色值/);
  assert.match(error('{"light":{"primary":"rgb(1, 2, 3, 4, 5)"}}'), /不是有效的颜色值/);
  assert.match(error('{"light":{"primary":"rgb(1, 2 3)"}}'), /不是有效的颜色值/);
  assert.match(error('{"light":{"primary":"rgb(100%, 0, 0)"}}'), /不是有效的颜色值/);
  assert.match(error('{"light":{"primary":"oklch(0.5, 0.1, 30)"}}'), /不是有效的颜色值/);
  assert.match(error('{"light":{"primary":"hsl(120, 50, 50)"}}'), /不是有效的颜色值/);
  assert.match(error('{"theme":{"radius":"banana"}}'), /"theme.radius" 应为有效长度/);
  assert.match(error('{"theme":{"radius":-4}}'), /"theme.radius" 应为 0 到/);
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
  assert.match(error('{"theme":{"font-size-reply":99}}'), /"theme.font-size-reply" 应为 10 到 28/);
  assert.match(error('{"theme":{"font-sans":"bad[font]"}}'), /"theme.font-sans" 应为有效的字体名称/);
  assert.match(error(" ".repeat(CUSTOM_THEME_MAX_LENGTH + 1)), /超过/);
  const rich = parseCustomTheme(
    '{"theme":{"radius":"0.75rem","font-sans":"Inter, PingFang SC","font-mono":"JetBrains Mono","font-size-reply":18,"font-size-code":"13pt"},"light":{"primary":"oklch(0.6 0.15 40)"}}',
  );
  assert.ok(rich.ok);
  const composed = composeTheme(DEFAULT_ACCENT, rich.theme);
  assert.deepEqual(composed?.cssVars.theme, { radius: "0.75rem" }, "font tokens stay out of NSH cssVars");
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

test("semantic link and file tokens have readable contrast, survive accent switches, and allow custom overrides", () => {
  for (const scheme of ["light", "dark"] as const) {
    const vars = BUILT_THEME.cssVars[scheme];
    assert.ok(contrast(vars.link, vars.background) >= 4.5, `${scheme} link vs background`);
    assert.ok(contrast(vars.file, vars.background) >= 4.5, `${scheme} file vs background`);
  }
  for (const a of ACCENTS) {
    const vars = accentVars(a.id);
    assert.equal("link" in vars.light, false, `${a.id} light does not override link`);
    assert.equal("file" in vars.light, false, `${a.id} light does not override file`);
    assert.equal("link" in vars.dark, false, `${a.id} dark does not override link`);
    assert.equal("file" in vars.dark, false, `${a.id} dark does not override file`);
    const composed = composeTheme(a.id, {});
    if (composed) {
      assert.equal(composed.cssVars.light?.link, BUILT_THEME.cssVars.light.link);
      assert.equal(composed.cssVars.light?.file, BUILT_THEME.cssVars.light.file);
      assert.equal(composed.cssVars.dark?.link, BUILT_THEME.cssVars.dark.link);
      assert.equal(composed.cssVars.dark?.file, BUILT_THEME.cssVars.dark.file);
    }
  }
  const custom = parseCustomTheme(
    '{"light":{"link":"#123456","file":"#234567"},"dark":{"link":"#88ccff","file":"#66bbaa"}}',
  );
  assert.ok(custom.ok);
  const composed = composeTheme("teal", custom.theme);
  assert.equal(composed?.cssVars.light?.link, "#123456");
  assert.equal(composed?.cssVars.light?.file, "#234567");
  assert.equal(composed?.cssVars.dark?.link, "#88ccff");
  assert.equal(composed?.cssVars.dark?.file, "#66bbaa");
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
  for (const value of [11.9, "16.1pt", 28, "12em", "14", null]) {
    const parsed = parseCustomTheme(JSON.stringify({ theme: { "font-size-ui": value } }));
    assert.ok(!parsed.ok);
    assert.match(parsed.error, /"theme.font-size-ui" 应为 12 到 16/);
  }
  for (const value of ["", "bad[font]", "bad;token", 42]) {
    const parsed = parseCustomTheme(JSON.stringify({ theme: { "font-ui": value } }));
    assert.ok(!parsed.ok);
    assert.match(parsed.error, /"theme.font-ui" 应为有效的字体名称/);
  }
});

test("opening a missing theme file cannot pin the example palette, radius or fonts", () => {
  for (const current of ["", "  \n "]) {
    const seed = themeFileSeed(current);
    assert.equal(seed, "{}\n");
    const parsed = parseCustomTheme(seed);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.theme, {});
    assert.equal(composeTheme(DEFAULT_ACCENT, parsed.theme), null);
    const nextAccent = ACCENTS.find((accent) => accent.id !== DEFAULT_ACCENT)!;
    const nextTheme = composeTheme(undefined, parsed.theme, nextAccent.id);
    assert.equal(nextTheme?.cssVars.light?.primary, nextAccent.light.color);
    assert.equal(nextTheme?.cssVars.dark?.primary, nextAccent.dark.color);
    assert.deepEqual(nextTheme?.cssVars.theme, BUILT_THEME.cssVars.theme);
    const fonts = extractThemeTypography(parsed.theme);
    const future = { ...DEFAULT_TYPOGRAPHY, reply: { size: 17, weight: 500 } };
    assert.deepEqual(themedTextStyle("reply", future, fonts), future.reply);
  }
  const active = '{"theme":{"font-size-code":18}}\n';
  assert.equal(themeFileSeed(active), active);
});

test("structured theme errors translate cleanly at display time across locale switches", () => {
  // Parsed before English locale activates (while fallback is zh-CN): detail remains structured.
  const parsed = withFallbackLocale("zh-CN", () =>
    parseCustomTheme(JSON.stringify({ theme: { unknownColor: "#fff" } })),
  );
  assert.ok(!parsed.ok);
  assert.deepEqual(parsed.detail, { kind: "unknownVar", scope: "theme", name: "unknownColor" });
  assert.equal(
    withFallbackLocale("zh-CN", () => formatThemeError(parsed.detail)),
    '"theme" 里没有变量 "unknownColor"',
  );
  assert.equal(
    withFallbackLocale("en", () => formatThemeError(parsed.detail)),
    'Unknown variable "unknownColor" in "theme"',
  );
});
