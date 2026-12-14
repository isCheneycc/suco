import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ACCENTS,
  accentVars,
  BUILT_THEME,
  composeTheme,
  CUSTOM_THEME_EXAMPLE,
  CUSTOM_THEME_MAX_LENGTH,
  DEFAULT_ACCENT,
  extractThemeTypography,
  parseAccent,
  parseCustomTheme,
} from "./theme.ts";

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

test("five accents, the built one first and its colors the built ones; text on each reads at 4.5:1", () => {
  assert.equal(ACCENTS.length, 5);
  assert.deepEqual(
    ACCENTS.map((a) => a.id),
    ["orange", "blue", "teal", "purple", "lime"],
  );
  assert.equal(DEFAULT_ACCENT, "orange");
  const built = accentVars("orange");
  for (const scheme of ["light", "dark"] as const) {
    for (const [name, value] of Object.entries(built[scheme])) {
      assert.equal(value, BUILT_THEME.cssVars[scheme][name as keyof (typeof BUILT_THEME.cssVars)["light"]], name);
    }
  }
  assert.ok(contrast(ACCENTS[0]!.dark.color, ACCENTS[0]!.dark.on) >= 4.5, "orange dark");
  for (const accent of ACCENTS.slice(1)) {
    assert.ok(contrast(accent.light.color, accent.light.on) >= 4.5, `${accent.id} light`);
    assert.ok(contrast(accent.dark.color, accent.dark.on) >= 4.5, `${accent.id} dark`);
  }
  assert.equal(parseAccent("orange"), "orange");
  assert.equal(parseAccent("blue"), "blue");
  assert.equal(parseAccent("teal"), "teal");
  assert.equal(parseAccent("purple"), "purple");
  assert.equal(parseAccent("lime"), "lime");
  assert.equal(parseAccent("terracotta"), "orange");
  assert.equal(parseAccent("plum"), "purple");
  assert.equal(parseAccent("amber"), "lime");
  assert.equal(parseAccent("neon"), "orange");
  assert.equal(parseAccent("toString"), "orange");
  assert.equal(parseAccent(undefined), "orange");
});

test("the theme is built in order: the built one, the accent over it, the user's variables over both", () => {
  assert.equal(composeTheme("orange", {}), null, "nothing changed: the built theme");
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
  assert.equal(composeTheme("orange", { theme: { radius: 4 } })?.cssVars.light?.primary, "#e27341");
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
  const composed = composeTheme("orange", rich.theme);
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
    assert.equal(composeTheme("orange", parsed.theme), null);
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
