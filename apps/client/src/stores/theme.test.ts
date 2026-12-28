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
    contrast(BUILT_THEME.cssVars.light["destructive-hover"], BUILT_THEME.cssVars.light["destructive-foreground"]) >=
      4.5,
    "light destructive-hover contrast",
  );
  assert.ok(
    contrast(BUILT_THEME.cssVars.dark.destructive, BUILT_THEME.cssVars.dark["destructive-foreground"]) >= 4.5,
    "dark destructive contrast",
  );
  assert.ok(
    contrast(BUILT_THEME.cssVars.dark["destructive-hover"], BUILT_THEME.cssVars.dark["destructive-foreground"]) >= 4.5,
    "dark destructive-hover contrast",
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
  assert.equal(BUILT_THEME.cssVars.light["skill-chip-selected"], "#dadad8");
  assert.equal(BUILT_THEME.cssVars.dark["skill-chip"], "#3b3b3b");
  assert.equal(BUILT_THEME.cssVars.dark["skill-chip-selected"], "#4a4a4a");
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

const hexChannel = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
const compositeOver = (fgHex: string, alpha: number, bgHex: string) => {
  const mix = (i: number) => Math.round(hexChannel(fgHex, i) * alpha + hexChannel(bgHex, i) * (1 - alpha));
  return `#${[1, 3, 5].map((i) => mix(i).toString(16).padStart(2, "0")).join("")}`;
};
const parseRgba = (css: string): [string, number] => {
  const m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/.exec(css);
  assert.ok(m, `expected rgba(): ${css}`);
  const hex = `#${[1, 2, 3].map((i) => Number(m[i]).toString(16).padStart(2, "0")).join("")}`;
  return [hex, Number(m[4])];
};

test("built radius tokens lock the approved 4pt concentric scale and normalize legacy units for NSH", () => {
  assert.deepEqual(BUILT_THEME.cssVars.theme, {
    radius: "0.5rem",
    "radius-xs": "calc(var(--radius) * 0.25)",
    "radius-sm": "calc(var(--radius) * 0.5)",
    "radius-md": "calc(var(--radius) * 0.75)",
    "radius-lg": "var(--radius)",
    "radius-xl": "calc(var(--radius) * 1.5)",
    "radius-2xl": "calc(var(--radius) * 2)",
    "radius-3xl": "calc(var(--radius) * 2.5)",
  });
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
});

test("semantic link, file, caution, and hover tokens have readable contrast, survive accent switches, and allow custom overrides", () => {
  const fileCategoryPairs = [
    ["file", "file-hover"],
    ["file-pdf", "file-pdf-hover"],
    ["file-code", "file-code-hover"],
    ["file-doc", "file-doc-hover"],
    ["file-config", "file-config-hover"],
    ["file-data", "file-data-hover"],
    ["file-media", "file-media-hover"],
    ["file-shell", "file-shell-hover"],
    ["file-folder", "file-folder-hover"],
  ] as const;
  for (const scheme of ["light", "dark"] as const) {
    const vars = BUILT_THEME.cssVars[scheme];
    const selectedMenuBg = compositeOver(vars.foreground, 0.1, vars.popover);
    // OutputLabel highlights both the title and its muted extension.
    const paperAlpha = scheme === "light" ? 0.1 : 0.16;
    for (const [base, title] of [
      ...fileCategoryPairs,
      ["file-generic", "file-generic"],
      ["file-slide", "foreground"],
    ] as const) {
      const paper = compositeOver(vars[base], paperAlpha, vars.background);
      assert.ok(contrast(vars[title], paper) >= 4.5, `${scheme} ${title} vs highlighted ${base} paper`);
      assert.ok(contrast(vars["muted-foreground"], paper) >= 4.5, `${scheme} suffix vs highlighted ${base} paper`);
    }
    assert.ok(contrast(vars.link, vars.background) >= 4.5, `${scheme} link vs background`);
    assert.ok(contrast(vars["link-hover"], vars.background) >= 4.5, `${scheme} link-hover vs background`);
    for (const [baseKey, hoverKey] of fileCategoryPairs) {
      const baseHex = vars[baseKey];
      const hoverHex = vars[hoverKey];
      assert.ok(contrast(baseHex, vars.background) >= 4.5, `${scheme} ${baseKey} vs background`);
      assert.ok(contrast(baseHex, vars.secondary) >= 4.5, `${scheme} ${baseKey} vs message bubble`);
      assert.ok(contrast(hoverHex, vars.background) >= 4.5, `${scheme} ${hoverKey} vs background`);
      assert.ok(contrast(hoverHex, vars.secondary) >= 4.5, `${scheme} ${hoverKey} vs message bubble`);
      assert.ok(
        contrast(hoverHex, vars.background) > contrast(baseHex, vars.background),
        `${scheme} ${hoverKey} enhances contrast vs background`,
      );
      assert.ok(
        contrast(hoverHex, vars.secondary) > contrast(baseHex, vars.secondary),
        `${scheme} ${hoverKey} enhances contrast vs secondary`,
      );
      if (scheme === "light") {
        assert.ok(luminance(hoverHex) < luminance(baseHex), `light ${hoverKey} darkens ${baseKey}`);
      } else {
        assert.ok(luminance(hoverHex) > luminance(baseHex), `dark ${hoverKey} lightens ${baseKey}`);
      }
      assert.notEqual(hoverHex, vars.foreground, `${scheme} ${hoverKey} stays distinct from body text`);
      assert.notEqual(hoverHex, baseHex, `${scheme} ${hoverKey} differs from ${baseKey}`);
    }
    assert.ok(contrast(vars.caution, vars.background) >= 4.5, `${scheme} caution vs background`);
    assert.ok(contrast(vars.caution, vars.popover) >= 4.5, `${scheme} caution vs popover`);
    assert.ok(contrast(vars.caution, vars.accent) >= 4.5, `${scheme} caution vs accent (hover/expanded)`);
    assert.ok(contrast(vars.caution, selectedMenuBg) >= 4.5, `${scheme} caution vs selected menu row`);
    assert.notEqual(vars["link-hover"], vars.link, `${scheme} link-hover differs from default link color`);
    // Segmented-control numeric badges (`WorkbenchSubBar`: `bg-warning/20` and `bg-foreground/10` with `text-foreground`)
    // must remain AA readable on selected `control-active` and unselected `control-track` over `background` & `secondary`.
    const [trackHex, trackAlpha] = parseRgba(vars["control-track"]);
    for (const [label, surface] of [
      ["selected control-active", vars["control-active"]],
      ["unselected track over background", compositeOver(trackHex, trackAlpha, vars.background)],
      ["unselected track over secondary", compositeOver(trackHex, trackAlpha, vars.secondary)],
    ] as const) {
      const warnBadgeBg = compositeOver(vars.warning, 0.2, surface);
      const neutralBadgeBg = compositeOver(vars.foreground, 0.1, surface);
      assert.ok(contrast(vars.foreground, warnBadgeBg) >= 4.5, `${scheme} warning badge on ${label}`);
      assert.ok(contrast(vars.foreground, neutralBadgeBg) >= 4.5, `${scheme} neutral badge on ${label}`);
    }
  }
  for (const a of ACCENTS) {
    const vars = accentVars(a.id);
    const preservedKeys = [
      "link",
      "link-hover",
      ...fileCategoryPairs.flat(),
      "caution",
      "control-track",
      "control-active",
      "scrim",
    ] as const;
    for (const key of preservedKeys) {
      assert.equal(key in vars.light, false, `${a.id} light does not override ${key}`);
      assert.equal(key in vars.dark, false, `${a.id} dark does not override ${key}`);
    }
    const composed = composeTheme(a.id, {});
    if (composed) {
      for (const key of ["link", "link-hover", ...fileCategoryPairs.flat(), "caution", "destructive-hover"] as const) {
        assert.equal(composed.cssVars.light?.[key], BUILT_THEME.cssVars.light[key]);
        assert.equal(composed.cssVars.dark?.[key], BUILT_THEME.cssVars.dark[key]);
      }
    }
  }
  // Overriding base interactive colors without explicit hover keys derives color-mix hover variants automatically.
  const custom = parseCustomTheme(
    '{"light":{"link":"#123456","file":"#234567","file-code":"#116655","file-pdf":"#992233","file-shell":"#445566","destructive":"#aa2222"},"dark":{"link":"#88ccff","file":"#66bbaa","file-hover":"#99eedd","file-code":"#55ddcc","file-data":"#77cc88","file-data-hover":"#aaeebb"}}',
  );
  assert.ok(custom.ok);
  const composed = composeTheme("teal", custom.theme);
  assert.equal(composed?.cssVars.light?.link, "#123456");
  assert.equal(composed?.cssVars.light?.["link-hover"], "color-mix(in srgb, #123456 80%, #000000)");
  assert.equal(composed?.cssVars.light?.file, "#234567");
  assert.equal(composed?.cssVars.light?.["file-hover"], "color-mix(in srgb, #234567 80%, #000000)");
  assert.equal(composed?.cssVars.light?.["file-code-hover"], "color-mix(in srgb, #116655 80%, #000000)");
  assert.equal(composed?.cssVars.light?.["file-pdf-hover"], "color-mix(in srgb, #992233 80%, #000000)");
  assert.equal(composed?.cssVars.light?.["file-shell-hover"], "color-mix(in srgb, #445566 80%, #000000)");
  assert.equal(composed?.cssVars.light?.["destructive-hover"], "color-mix(in srgb, #aa2222 80%, #000000)");
  assert.equal(composed?.cssVars.dark?.link, "#88ccff");
  assert.equal(composed?.cssVars.dark?.["link-hover"], "color-mix(in srgb, #88ccff 80%, #ffffff)");
  assert.equal(composed?.cssVars.dark?.file, "#66bbaa");
  assert.equal(composed?.cssVars.dark?.["file-hover"], "#99eedd");
  assert.equal(composed?.cssVars.dark?.["file-code-hover"], "color-mix(in srgb, #55ddcc 80%, #ffffff)");
  assert.equal(composed?.cssVars.dark?.["file-data-hover"], "#aaeebb");
  // Destructive hover derivation must follow the effective `destructive-foreground` contrast rather than assuming
  // dark mode always uses dark button text (and vice versa in light mode).
  const invertedDestructive = parseCustomTheme(
    JSON.stringify({
      dark: { destructive: "#b8432f", "destructive-foreground": "#ffffff" },
      light: { destructive: "#ec7f6a", "destructive-foreground": "#1c1c1c" },
    }),
  );
  assert.ok(invertedDestructive.ok);
  const invertedComposed = composeTheme(DEFAULT_ACCENT, invertedDestructive.theme);
  assert.equal(
    invertedComposed?.cssVars.dark?.["destructive-hover"],
    "color-mix(in srgb, #b8432f 80%, #000000)",
    "dark theme with white destructive-foreground darkens fill on hover to preserve contrast",
  );
  assert.equal(
    invertedComposed?.cssVars.light?.["destructive-hover"],
    "color-mix(in srgb, #ec7f6a 80%, #ffffff)",
    "light theme with dark destructive-foreground lightens fill on hover to preserve contrast",
  );
  assert.ok(
    contrast("#ffffff", compositeOver("#b8432f", 0.8, "#000000")) >= 4.5,
    "derived dark destructive-hover keeps AA contrast with white label",
  );
  assert.ok(
    contrast("#1c1c1c", compositeOver("#ec7f6a", 0.8, "#ffffff")) >= 4.5,
    "derived light destructive-hover keeps AA contrast with dark label",
  );
  // Intermediate gray foreground chooses the higher-contrast mix direction for both dark and light fills,
  // including non-hex CSS color formats (`oklch`, `rgb`, `hsl`).
  const midGray = parseCustomTheme(
    JSON.stringify({
      dark: { destructive: "rgb(17, 17, 17)", "destructive-foreground": "#757575" },
      light: { destructive: "hsl(0 0% 93%)", "destructive-foreground": "oklch(0.56 0 0)" },
    }),
  );
  assert.ok(midGray.ok);
  const midGrayComposed = composeTheme(DEFAULT_ACCENT, midGray.theme);
  assert.equal(
    midGrayComposed?.cssVars.dark?.["destructive-hover"],
    "color-mix(in srgb, rgb(17, 17, 17) 80%, #000000)",
  );
  assert.equal(midGrayComposed?.cssVars.light?.["destructive-hover"], "color-mix(in srgb, hsl(0 0% 93%) 80%, #ffffff)");
  // Derived radius steps can also be individually overridden with explicit lengths and report their exact key on error.
  const radiusStep = parseCustomTheme('{"theme":{"radius-xl":"14px","radius-2xl":18}}');
  assert.ok(radiusStep.ok);
  const stepComposed = composeTheme(DEFAULT_ACCENT, radiusStep.theme);
  assert.equal(stepComposed?.cssVars.theme?.["radius-xl"], "14px");
  assert.equal(stepComposed?.cssVars.theme?.["radius-2xl"], 18);
  assert.match(error('{"theme":{"radius-xl":"bad"}}'), /"theme.radius-xl" 应为有效长度/);
  assert.match(error('{"theme":{"radius-xl":-2}}'), /"theme.radius-xl" 应为 0 到/);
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
