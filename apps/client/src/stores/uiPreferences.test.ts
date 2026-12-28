import assert from "node:assert/strict";
import { test } from "node:test";
import { ROW_DENSITY } from "./density.ts";
import { toggleFavorite } from "./favoriteModels.ts";
import { setModelHidden } from "./hiddenModels.ts";
import { withFallbackLocale } from "./i18n.ts";
import { FAVORITES_TAB, resolveModelPickerTab } from "./modelPickerTab.ts";
import { setProviderEffort } from "./providerEfforts.ts";
import { accentVars, BUILT_THEME, composeTheme, DEFAULT_ACCENT, extractThemeTypography } from "./theme.ts";
import { bodyTextClass, themedTextStyle, uiTextClass, uiWeight } from "./typography.ts";
import {
  changeLayout,
  changePreference,
  changeSessionLayout,
  sidebarTransition,
  CONVERSATION_WIDTH_CLASSES,
  DEFAULT_LAYOUT,
  formatUiStorageError,
  parseUiState,
  parseUiStorage,
  reconcileSessionLayouts,
  resolveLayout,
  resolveSessionLayout,
  resolveUiPreferences,
  serializeUiState,
  UI_DEFAULTS,
  UI_STORAGE_KEY,
  type UiOverrides,
  type UiPreferences,
} from "./uiPreferences.ts";

const empty = parseUiState(undefined).runtime;
const saved = (overrides: UiOverrides) => JSON.parse(serializeUiState(overrides, empty));
const next: UiPreferences = {
  ...UI_DEFAULTS,
  appearance: "dark",
  accent: "blue",
  conversationWidth: "wide",
  density: { sidebar: "compact" },
  typography: {
    ...UI_DEFAULTS.typography,
    ui: { size: 13, weight: 500 },
    reply: { size: 15, weight: 500 },
  },
};

test("ordinary device state saves only the touched layout fields and no product defaults", () => {
  assert.equal(UI_STORAGE_KEY, "suco.ui");
  const { overrides, preferences, runtime } = parseUiState({});
  assert.deepEqual(preferences, UI_DEFAULTS);
  assert.deepEqual(saved(overrides), { schemaVersion: 1 });
  const sidebarOpen = !DEFAULT_LAYOUT.sidebarOpen;
  const layout = changeLayout(runtime.layout, { sidebarOpen, rightWidth: DEFAULT_LAYOUT.rightWidth });
  const state = {
    ...runtime,
    layout,
    collapsedGroups: ["group:g"],
    expandedThreads: ["t"],
    favoriteModels: toggleFavorite(runtime.favoriteModels, "codex", "m"),
    hiddenModels: setModelHidden(runtime.hiddenModels, "codex", "legacy-m", true),
    providerEfforts: setProviderEffort(runtime.providerEfforts, "codex", "high"),
  };
  const json = JSON.parse(serializeUiState(overrides, state));
  assert.deepEqual(json, {
    schemaVersion: 1,
    layout: { sidebarOpen },
    collapsedGroups: ["group:g"],
    expandedThreads: ["t"],
    favoriteModels: [{ provider: "codex", model: "m" }],
    hiddenModels: [{ provider: "codex", model: "legacy-m" }],
    providerEfforts: { codex: "high" },
  });
  const restored = parseUiState(json, next);
  assert.deepEqual(restored.runtime, state);
  assert.deepEqual(restored.preferences, next);
  assert.deepEqual(resolveLayout(restored.runtime.layout, { ...DEFAULT_LAYOUT, rightWidth: 530 }), {
    ...DEFAULT_LAYOUT,
    sidebarOpen,
    rightWidth: 530,
  });
});

test("model picker remembers only well-formed choices in version 1 device state", () => {
  for (const tab of [FAVORITES_TAB, "codex", "third-party"]) {
    const raw = serializeUiState({}, { ...empty, modelPickerTab: tab });
    assert.deepEqual(JSON.parse(raw), { schemaVersion: 1, modelPickerTab: tab });
    assert.equal(parseUiStorage(raw).runtime.modelPickerTab, tab);
  }
  for (const tab of [undefined, null, "", "__unknown__", "too long".repeat(10), 1, ["codex"]]) {
    const state = parseUiStorage(JSON.stringify({ schemaVersion: 1, modelPickerTab: tab, language: "en" }));
    assert.equal(state.status, "ok");
    assert.equal(state.runtime.modelPickerTab, null);
    assert.deepEqual(JSON.parse(serializeUiState(state.overrides, state.runtime)), {
      schemaVersion: 1,
      language: "en",
    });
  }
  const newer = parseUiStorage(JSON.stringify({ schemaVersion: 2, modelPickerTab: "codex" }));
  assert.equal(newer.status, "error");
  assert.equal(newer.runtime.modelPickerTab, null);
});

test("model picker honors explicit tabs across sessions, falling back only while the tab is absent", () => {
  const checking = { provider: "codex", ready: false };
  const claude = { provider: "claude", ready: true };
  const other = { provider: "third-party", ready: true };
  const resolve = (tab: string | null, list = [checking, claude, other], current = "third-party") =>
    resolveModelPickerTab(tab, list, current, (p) => p.ready);

  assert.equal(resolve(FAVORITES_TAB), FAVORITES_TAB);
  assert.equal(resolve(FAVORITES_TAB, []), FAVORITES_TAB);
  assert.equal(resolve("codex"), "codex");
  assert.equal(resolve("codex", [claude, other]), "third-party");
  assert.equal(resolve("claude", [checking, claude, other], "codex"), "claude");
  assert.equal(resolve(null), "third-party");
  assert.equal(resolve("unknown", [checking, claude], "codex"), "claude");
  assert.equal(resolve(null, [checking]), "codex");
  assert.equal(resolve("codex", []), null);
});

test("the device default accepts a legacy workbench drag", () => {
  const legacy = parseUiState({ layout: { sideWidth: 417 } }).runtime.layout;
  const both = parseUiState({ layout: { rightWidth: 510, sideWidth: 417 } }).runtime.layout;
  const wide = parseUiState({ layout: { rightWidth: 850 } }).runtime.layout;
  const tooNarrow = parseUiState({ layout: { rightWidth: 120 } }).runtime.layout;
  assert.deepEqual(legacy, { rightWidth: 417 });
  assert.deepEqual(both, { rightWidth: 510 });
  assert.deepEqual(wide, { rightWidth: 850 });
  assert.deepEqual(tooNarrow, { rightWidth: 360 });
  assert.deepEqual(changeLayout(legacy, { rightWidth: 820 }), { rightWidth: 820 });
});

test("session preferences survive restarts and leave the device layout and other sessions alone", () => {
  const runtime = parseUiState({ layout: { sideWidth: 510, sidebarWidth: 280 } }).runtime;
  const device = resolveLayout(runtime.layout);
  const a = changeSessionLayout(device, runtime.sessionLayouts, "a", { rightWidth: 800 });
  const both = changeSessionLayout(device, a, "b", { rightWidth: 410 });
  assert.equal(resolveSessionLayout(device, a, "b").rightWidth, 510);
  const raw = serializeUiState({}, { ...runtime, sessionLayouts: both });
  const restored = parseUiStorage(raw).runtime;
  const resized = resolveLayout({ ...restored.layout, sidebarWidth: 340 });
  const forSession = (id: string | null) => resolveSessionLayout(resized, restored.sessionLayouts, id);
  assert.deepEqual(forSession("a"), { ...resized, rightWidth: 800 });
  assert.equal(forSession("b").rightWidth, 410);
  assert.equal(forSession("new").rightWidth, 510);
  assert.equal(forSession(null), resized);
});

test("unchanged sizes cost no entry and resetting or deleting a session drops its override", () => {
  const set = (rightWidth: number, layouts = empty.sessionLayouts) =>
    changeSessionLayout(DEFAULT_LAYOUT, layouts, "a", { rightWidth });
  assert.equal(set(DEFAULT_LAYOUT.rightWidth), empty.sessionLayouts);
  const changed = set(680);
  assert.equal(set(680, changed), changed);
  assert.equal(set(NaN, changed), changed);
  assert.equal(
    reconcileSessionLayouts(changed, () => true),
    changed,
  );
  const both = changeSessionLayout(DEFAULT_LAYOUT, changed, "b", { rightWidth: 390 });
  assert.deepEqual(
    reconcileSessionLayouts(both, (id) => id === "a"),
    changed,
  );
  const reset = set(DEFAULT_LAYOUT.rightWidth, changed);
  assert.equal(serializeUiState({}, { ...empty, sessionLayouts: reset }), serializeUiState({}, empty));
});

test("session layout storage accepts only session-scoped dimensions", () => {
  const { sessionLayouts } = parseUiState({
    sessionLayouts: { a: { rightWidth: 210, sidebarOpen: false }, b: { rightWidth: "500" }, c: null },
  }).runtime;
  assert.deepEqual(resolveSessionLayout(DEFAULT_LAYOUT, sessionLayouts, "a"), { ...DEFAULT_LAYOUT, rightWidth: 360 });
  assert.equal(sessionLayouts.size, 1);
});

test("an explicit operating system or fixed appearance survives a product default change", () => {
  assert.equal(parseUiState({}, next).preferences.appearance, "dark");
  for (const value of ["system", "light", "dark"] as const) {
    const choice = changePreference({}, { type: "appearance", value });
    assert.deepEqual(saved(choice), { schemaVersion: 1, appearance: value });
    assert.equal(parseUiState(saved(choice), next).preferences.appearance, value);
    const reset = changePreference(choice, { type: "resetAppearancePreference" });
    assert.deepEqual(saved(reset), { schemaVersion: 1 });
    assert.equal(resolveUiPreferences(reset, next).appearance, "dark");
  }
});

test("an explicit current accent stays pinned and resetting it retains other choices and theme variables", () => {
  const choices: UiOverrides = {
    appearance: "system",
    typography: { reply: { size: 18 } },
    conversationWidth: "medium",
    density: { sidebar: "compact" },
    fontAntialiased: false,
  };
  const pinned = changePreference(choices, { type: "accent", value: DEFAULT_ACCENT });
  const later = { ...next, accent: DEFAULT_ACCENT === next.accent ? ("teal" as const) : next.accent };
  const restored = parseUiState(saved(pinned), later);
  assert.equal(restored.preferences.accent, DEFAULT_ACCENT);
  assert.equal(restored.overrides.accent, DEFAULT_ACCENT);
  const reset = changePreference(restored.overrides, { type: "resetAccent" });
  assert.deepEqual(saved(reset), { schemaVersion: 1, ...choices });
  const resolved = resolveUiPreferences(reset, later);
  assert.equal(resolved.accent, later.accent);
  const custom = { light: { primary: "#123456" } };
  const theme = composeTheme(resolved.accent, custom, later.accent);
  assert.equal(theme?.cssVars.light?.primary, "#123456");
  assert.equal(theme?.cssVars.light?.ring, accentVars(later.accent).light.ring);
  assert.equal(theme?.cssVars.dark?.primary, accentVars(later.accent).dark.primary);
  assert.deepEqual(custom, { light: { primary: "#123456" } });
});

test("each role's size and weight is independent, even if it later matches a new default", () => {
  const size = changePreference({}, { type: "text", role: "reply", field: "size", value: 15 });
  assert.deepEqual(saved(size), { schemaVersion: 1, typography: { reply: { size: 15 } } });
  const restored = parseUiState(saved(size), next);
  assert.deepEqual(restored.overrides, size);
  assert.equal(restored.preferences.typography.reply.weight, 500);
  assert.equal(
    resolveUiPreferences(restored.overrides, {
      ...next,
      typography: { ...next.typography, reply: { size: 17, weight: 600 } },
    }).typography.reply.size,
    15,
  );
  const both = changePreference(size, { type: "text", role: "reply", field: "weight", value: 700 });
  const code = changePreference(both, { type: "text", role: "code", field: "weight", value: 600 });
  const weight = changePreference(code, { type: "text", role: "reply", field: "size", value: null });
  assert.deepEqual(saved(weight), { schemaVersion: 1, typography: { reply: { weight: 700 }, code: { weight: 600 } } });
  const codeOnly = changePreference(weight, { type: "text", role: "reply", field: "weight", value: null });
  assert.deepEqual(saved(codeOnly), { schemaVersion: 1, typography: { code: { weight: 600 } } });
  assert.deepEqual(changePreference(codeOnly, { type: "text", role: "code", field: "weight", value: null }), {});
  assert.deepEqual(saved(size), { schemaVersion: 1, typography: { reply: { size: 15 } } });
});

test("booleans and sidebar mode remain explicit until reset and typography reset is scoped", () => {
  const source = changePreference({}, { type: "composerSource", value: false });
  const mode = changePreference(source, { type: "sidebarMode", value: "grouped" });
  const aa = changePreference(mode, { type: "fontAntialiased", value: true });
  const choices = { ...aa, accent: DEFAULT_ACCENT, typography: { ui: { weight: 600 } } };
  const restored = parseUiState(saved(choices), {
    ...next,
    composerSource: true,
    fontAntialiased: false,
    sidebarMode: "byProject",
  });
  assert.equal(restored.preferences.fontAntialiased, true);
  assert.equal(restored.preferences.composerSource, false);
  assert.equal(restored.preferences.sidebarMode, "grouped");
  assert.deepEqual(changePreference(restored.overrides, { type: "resetTypography" }), {
    ...mode,
    accent: DEFAULT_ACCENT,
  });
});

test("width and density default actions remove only the selected field", () => {
  const width = changePreference({}, { type: "conversationWidth", value: "wide" });
  const tree = changePreference(width, { type: "density", surface: "tree", value: "compact" });
  const both = changePreference(tree, { type: "density", surface: "sidebar", value: "compact" });
  const cleared = changePreference(parseUiState(saved(both)).overrides, {
    type: "density",
    surface: "sidebar",
    value: "default",
  });
  assert.deepEqual(cleared, tree);
  const inherited = changePreference(cleared, { type: "conversationWidth", value: "default" });
  assert.deepEqual(saved(inherited), { schemaVersion: 1, density: { tree: "compact" } });
  assert.deepEqual(changePreference(inherited, { type: "density", surface: "tree", value: "default" }), {});
  assert.equal(resolveUiPreferences(inherited, next).density.sidebar, "compact");
});

test("version changes reach actual CSS classes, row metrics, palette and individual file overrides", () => {
  const old: UiPreferences = {
    ...UI_DEFAULTS,
    accent: "orange",
    density: { sidebar: "default" },
    conversationWidth: "default",
    typography: { ...UI_DEFAULTS.typography, ui: { size: 14, weight: 400 }, reply: { size: 16, weight: 400 } },
  };
  const previous = parseUiState({}, old);
  const json = JSON.parse(serializeUiState(previous.overrides, previous.runtime));
  const current = parseUiState(json, next).preferences;
  const before = previous.preferences;
  assert.equal(uiTextClass(before.typography.ui, "sm"), "text-sm");
  assert.equal(uiTextClass(current.typography.ui, "sm"), "text-[13px] leading-[19px] font-[500]");
  assert.equal(uiWeight(before.typography.ui.weight, 500), 500);
  assert.equal(uiWeight(current.typography.ui.weight, 500), 600);
  assert.equal(bodyTextClass(before.typography.reply, 1.7), "text-[16px] leading-[27px] font-[400]");
  assert.equal(bodyTextClass(current.typography.reply, 1.7), "text-[15px] leading-[26px] font-[500]");
  assert.equal(CONVERSATION_WIDTH_CLASSES[before.conversationWidth], "max-w-[760px]");
  assert.equal(CONVERSATION_WIDTH_CLASSES[current.conversationWidth], "max-w-[1080px]");
  assert.equal(ROW_DENSITY.sidebar[before.density.sidebar].style.minHeight, 32);
  assert.equal(ROW_DENSITY.sidebar[current.density.sidebar].style.minHeight, 26);
  const original = composeTheme(before.accent, {}, old.accent) ?? BUILT_THEME;
  assert.equal(original.cssVars.light?.primary, "#e76b35");
  const theme = composeTheme(undefined, {}, next.accent) ?? BUILT_THEME;
  assert.equal(theme.cssVars.light?.primary, "#0271e3");
  assert.equal(theme.cssVars.dark?.primary, "#2997ff");
  const file = { light: { ring: "#112233" }, theme: { "font-size-reply": 18 } };
  const merged = composeTheme(current.accent, file, next.accent);
  assert.deepEqual(merged?.cssVars.light, { ...theme.cssVars.light, ring: "#112233" });
  assert.deepEqual(merged?.cssVars.dark, theme.cssVars.dark);
  const fonts = extractThemeTypography(file);
  const chosen = resolveUiPreferences({ typography: { ui: { size: 16 }, reply: { size: 20, weight: 600 } } }, next);
  assert.equal(
    bodyTextClass(themedTextStyle("reply", chosen.typography, fonts), 1.7),
    "text-[18px] leading-[31px] font-[600]",
  );
  assert.equal(
    uiTextClass(themedTextStyle("ui", chosen.typography, fonts), "sm"),
    "text-[16px] leading-[23px] font-[500]",
  );
});

test("invalid fields never become explicit defaults on the next save", () => {
  for (const malformed of [null, [], "v2", 42]) assert.deepEqual(parseUiState(malformed).overrides, {});
  const state = parseUiState(
    {
      appearance: "auto",
      accent: "unknown",
      sidebarMode: 4,
      composerSource: 0,
      fontAntialiased: "true",
      typography: { ui: { size: 30, weight: 450 }, code: { size: 12, weight: null } },
      density: { sidebar: "dense", tree: "default", foo: "compact" },
      conversationWidth: "default",
      layout: { rightOpen: "true", sidebarWidth: 1, sideWidth: 9999, rightWidth: NaN },
      collapsedGroups: ["g", 0],
      expandedThreads: null,
    },
    next,
  );
  assert.deepEqual(state.overrides, { typography: { code: { size: 12 } } });
  assert.equal(state.preferences.accent, next.accent);
  assert.deepEqual(JSON.parse(serializeUiState(state.overrides, state.runtime)), {
    schemaVersion: 1,
    typography: { code: { size: 12 } },
    layout: { sidebarWidth: 240, rightWidth: 9999 },
    collapsedGroups: ["g"],
  });
});

test("revealing a palette result or a new group does not change the saved sidebar choice", () => {
  for (const previous of [{}, { sidebarMode: "grouped" }, { sidebarMode: "byProject" }] as const) {
    const project = sidebarTransition(previous, "revealProject");
    assert.equal(project.temporaryMode, "byProject");
    const changed = changePreference(project.overrides, { type: "composerSource", value: true });
    assert.deepEqual(parseUiState(saved(changed)).overrides, { ...previous, composerSource: true });
    const group = sidebarTransition(project.overrides, "newGroup");
    assert.equal(group.temporaryMode, "grouped");
    assert.deepEqual(parseUiState(saved(group.overrides)).overrides, previous);
    const chosen = sidebarTransition(group.overrides, "grouped");
    assert.equal(chosen.temporaryMode, null);
    assert.deepEqual(saved(chosen.overrides), { schemaVersion: 1, sidebarMode: "grouped" });
  }
});

test("returning from dark to system remains explicit until only the appearance is reset", () => {
  const rest: UiOverrides = {
    accent: "blue",
    density: { sidebar: "compact" },
    conversationWidth: "medium",
    typography: { reply: { size: 18 } },
    fontAntialiased: false,
    composerSource: true,
  };
  const dark = changePreference(rest, { type: "appearance", value: "dark" });
  assert.equal(dark.appearance, "dark");
  const system = changePreference(dark, { type: "appearance", value: "system" });
  const runtime = { ...empty, customTheme: '{"light":{"ring":"#123456"}}' };
  const restored = parseUiState(JSON.parse(serializeUiState(system, runtime)), next);
  assert.equal(restored.overrides.appearance, "system");
  assert.equal(restored.preferences.appearance, "system");
  const reset = changePreference(restored.overrides, { type: "resetAppearancePreference" });
  assert.deepEqual(reset, rest);
  assert.equal(resolveUiPreferences(reset).appearance, UI_DEFAULTS.appearance);
  const later = parseUiState(JSON.parse(serializeUiState(reset, restored.runtime)), next);
  assert.equal(later.preferences.appearance, next.appearance);
  assert.deepEqual(later.overrides, rest);
  assert.equal(later.runtime.customTheme, runtime.customTheme);
});

test("language preference persists sparsely, survives appearance resets, and restores system default without losing other preferences", () => {
  // Default / follow-system omits the language key and writes no other preference defaults.
  const base = parseUiState({});
  assert.equal(base.overrides.language, undefined);
  assert.equal(base.preferences.language, "system");
  assert.deepEqual(saved(base.overrides), { schemaVersion: 1 });

  // Explicit choice saves only `language` and survives restart.
  const enOnly = changePreference(base.overrides, { type: "language", value: "en" });
  assert.deepEqual(saved(enOnly), { schemaVersion: 1, language: "en" });
  const restarted = parseUiState(saved(enOnly));
  assert.equal(restarted.overrides.language, "en");
  assert.equal(restarted.preferences.language, "en");

  // Resetting appearance sub-sections keeps explicit language untouched.
  const withAppearance: UiOverrides = {
    language: "en",
    appearance: "dark",
    accent: "blue",
    conversationWidth: "wide",
    typography: { reply: { size: 17 } },
    density: { sidebar: "compact" },
    fontAntialiased: false,
  };
  const afterAppearanceReset = changePreference(
    changePreference(changePreference(withAppearance, { type: "resetAppearancePreference" }), { type: "resetAccent" }),
    { type: "resetTypography" },
  );
  assert.equal(afterAppearanceReset.language, "en");
  assert.deepEqual(saved(afterAppearanceReset), {
    schemaVersion: 1,
    language: "en",
    conversationWidth: "wide",
    density: { sidebar: "compact" },
  });

  // Switching language back to "system" removes `language` without losing font, accent, or layout prefs.
  const runtimeWithWidth = { ...empty, layout: changeLayout(empty.layout, { sidebarWidth: 280 }) };
  const backToSystem = changePreference(withAppearance, { type: "language", value: "system" });
  assert.equal(backToSystem.language, undefined);
  const serialized = JSON.parse(serializeUiState(backToSystem, runtimeWithWidth));
  assert.equal("language" in serialized, false);
  assert.equal(serialized.accent, "blue");
  assert.deepEqual(serialized.typography, { reply: { size: 17 } });
  assert.deepEqual(serialized.layout, { sidebarWidth: 280 });

  // Invalid language values in storage are ignored without corrupting other preferences.
  const invalidLang = parseUiState({ language: "fr-FR", accent: "teal" });
  assert.equal(invalidLang.overrides.language, undefined);
  assert.equal(invalidLang.preferences.language, "system");
  assert.equal(invalidLang.preferences.accent, "teal");
});

test("parseUiStorage distinguishes missing config from parse/corruption/version errors", () => {
  assert.equal(parseUiStorage(null).status, "missing");

  const ok = parseUiStorage(JSON.stringify({ schemaVersion: 1, language: "zh-CN", accent: "blue" }));
  assert.equal(ok.status, "ok");
  assert.equal(ok.overrides.language, "zh-CN");
  assert.equal(ok.overrides.accent, "blue");

  // Legacy unversioned object and invalid schemaVersion values are rejected without falling back silently.
  for (const payload of [
    JSON.stringify({ language: "zh-CN", accent: "blue" }),
    JSON.stringify({ schemaVersion: 0, accent: "blue" }),
    JSON.stringify({ schemaVersion: "1", accent: "blue" }),
    JSON.stringify({ schemaVersion: 1.5, accent: "blue" }),
  ]) {
    const invalidVer = parseUiStorage(payload);
    assert.equal(invalidVer.status, "error", payload);
    assert.deepEqual(invalidVer.detail, { kind: "invalidSchemaVersion" });
    assert.equal(
      withFallbackLocale("zh-CN", () => formatUiStorageError(invalidVer.detail)),
      "本地偏好的 schemaVersion 无效",
    );
    assert.equal(
      withFallbackLocale("en", () => formatUiStorageError(invalidVer.detail)),
      "Local preferences have an invalid schemaVersion",
    );
  }

  // Unsupported higher schemaVersion yields a structured bilingual error so callers avoid overwriting it.
  const newer = parseUiStorage(JSON.stringify({ schemaVersion: 2, accent: "blue" }));
  assert.equal(newer.status, "error");
  assert.deepEqual(newer.detail, { kind: "unsupportedVersion", found: 2, supported: 1 });
  assert.equal(
    withFallbackLocale("zh-CN", () => formatUiStorageError(newer.detail)),
    "本地偏好版本（v2）不受当前版本支持（需要 v1）",
  );
  assert.equal(
    withFallbackLocale("en", () => formatUiStorageError(newer.detail)),
    "Local preferences version (v2) is not supported (expected v1)",
  );

  // Storage readError preserves original diagnostic message in both locales.
  assert.equal(
    withFallbackLocale("zh-CN", () => formatUiStorageError({ kind: "readError", message: "EIO: storage unreadable" })),
    "EIO: storage unreadable",
  );
  assert.equal(
    withFallbackLocale("en", () => formatUiStorageError({ kind: "readError", message: "EIO: storage unreadable" })),
    "EIO: storage unreadable",
  );

  const corrupt = parseUiStorage("{not-valid-json");
  assert.equal(corrupt.status, "error");
  assert.equal(corrupt.detail.kind, "parseError");
  assert.ok(corrupt.error.length > 0);
  // Raw JSON parser error stays intact regardless of UI locale.
  assert.equal(
    withFallbackLocale("zh-CN", () => formatUiStorageError(corrupt.detail)),
    corrupt.detail.message,
  );
  assert.equal(
    withFallbackLocale("en", () => formatUiStorageError(corrupt.detail)),
    corrupt.detail.message,
  );

  // Valid non-object JSON payloads use a structured bilingual error formatted at display time.
  for (const payload of ["[]", "123", '"hello"', "true", "null"]) {
    const nonObject = parseUiStorage(payload);
    assert.equal(nonObject.status, "error");
    assert.deepEqual(nonObject.detail, { kind: "expectedObject" });
    assert.equal(
      withFallbackLocale("zh-CN", () => formatUiStorageError(nonObject.detail)),
      "配置内容不是有效的 JSON 对象",
    );
    assert.equal(
      withFallbackLocale("en", () => formatUiStorageError(nonObject.detail)),
      "Expected a JSON object",
    );
  }
});

test("sidebarOrder persists sparsely in suco.ui and ignores malformed entries", () => {
  const withOrder = {
    ...empty,
    sidebarOrder: {
      projects: ["p2", "p1"],
      groups: ["g2", "g1"],
      threads: { p1: ["t2", "t1"] },
    },
  };
  const raw = serializeUiState({}, withOrder);
  assert.deepEqual(JSON.parse(raw), {
    schemaVersion: 1,
    sidebarOrder: {
      projects: ["p2", "p1"],
      groups: ["g2", "g1"],
      threads: { p1: ["t2", "t1"] },
    },
  });
  const parsed = parseUiStorage(raw);
  assert.equal(parsed.status, "ok");
  assert.deepEqual(parsed.runtime.sidebarOrder, withOrder.sidebarOrder);

  const malformed = parseUiStorage(
    JSON.stringify({ schemaVersion: 1, sidebarOrder: { projects: [1, ""], threads: "bad" }, accent: "blue" }),
  );
  assert.equal(malformed.status, "ok");
  assert.deepEqual(malformed.runtime.sidebarOrder, empty.sidebarOrder);
  assert.deepEqual(JSON.parse(serializeUiState(malformed.overrides, malformed.runtime)), {
    schemaVersion: 1,
    accent: "blue",
  });
});

test("only model-specific @ choices survive independently from provider effort", () => {
  const { runtime, overrides } = parseUiState({
    providerEfforts: { codex: "high" },
    mentionEfforts: { codex: "low", "codex/a/b": "medium", "codex/b": "bad" },
  });
  assert.deepEqual(runtime.mentionEfforts, { "codex/a/b": "medium" });
  const restored = parseUiState(JSON.parse(serializeUiState(overrides, runtime))).runtime;
  assert.deepEqual(restored.mentionEfforts, runtime.mentionEfforts);
  assert.deepEqual(restored.providerEfforts, { codex: "high" });
});
