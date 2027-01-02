import assert from "node:assert/strict";
import { test } from "node:test";
import { toggleFavorite } from "./favoriteModels.ts";
import { setModelHidden } from "./hiddenModels.ts";
import { tr, withFallbackLocale } from "./i18n.ts";
import { FAVORITES_TAB, resolveModelPickerTab } from "./modelPickerTab.ts";
import { setProviderEffort } from "./providerEfforts.ts";
import { accentVars, composeTheme, DEFAULT_ACCENT } from "./theme.ts";
import {
  changeLayout,
  changePreference,
  changeSessionLayout,
  sidebarTransition,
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
  messageBubbleStyle: "ink",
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
  const layout = changeLayout(runtime.layout, { sidebarOpen, sidebarWidth: DEFAULT_LAYOUT.sidebarWidth });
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
  assert.deepEqual(resolveLayout(restored.runtime.layout, { ...DEFAULT_LAYOUT, sidebarWidth: 300 }), {
    ...DEFAULT_LAYOUT,
    sidebarOpen,
    sidebarWidth: 300,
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

test("legacy device widths do not override the default or a saved session width", () => {
  const { runtime } = parseUiState({
    layout: { rightWidth: 548, sideWidth: 417, rightOpen: false, sidebarWidth: 280 },
    sessionLayouts: { existing: { rightWidth: 625 } },
  });
  const device = resolveLayout(runtime.layout);
  assert.equal(resolveSessionLayout(device, runtime.sessionLayouts, "new").rightWidth, DEFAULT_LAYOUT.rightWidth);
  assert.equal(resolveSessionLayout(device, runtime.sessionLayouts, "existing").rightWidth, 625);
  assert.deepEqual(JSON.parse(serializeUiState({}, runtime)).layout, { rightOpen: false, sidebarWidth: 280 });
});

test("session preferences survive restarts and leave the device layout and other sessions alone", () => {
  const runtime = parseUiState({ layout: { sidebarWidth: 280 } }).runtime;
  const device = resolveLayout(runtime.layout);
  const a = changeSessionLayout(device, runtime.sessionLayouts, "a", { rightWidth: 800 });
  const both = changeSessionLayout(device, a, "b", { rightWidth: 410 });
  assert.equal(resolveSessionLayout(device, a, "b").rightWidth, DEFAULT_LAYOUT.rightWidth);
  const raw = serializeUiState({}, { ...runtime, sessionLayouts: both });
  const restored = parseUiStorage(raw).runtime;
  const resized = resolveLayout({ ...restored.layout, sidebarWidth: 340 });
  const forSession = (id: string | null) => resolveSessionLayout(resized, restored.sessionLayouts, id);
  assert.deepEqual(forSession("a"), { ...resized, rightWidth: 800 });
  assert.equal(forSession("b").rightWidth, 410);
  assert.equal(forSession("new").rightWidth, DEFAULT_LAYOUT.rightWidth);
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
    messageBubbleStyle: "ink",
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

test("explicit device preferences survive default changes and typography reset is scoped", () => {
  const source = changePreference({}, { type: "composerSource", value: false });
  const mode = changePreference(source, { type: "sidebarMode", value: "grouped" });
  const bubble = changePreference(mode, { type: "messageBubbleStyle", value: "imessage" });
  const aa = changePreference(bubble, { type: "fontAntialiased", value: true });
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
  assert.equal(restored.preferences.messageBubbleStyle, "imessage");
  assert.deepEqual(changePreference(restored.overrides, { type: "resetTypography" }), {
    ...bubble,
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
      messageBubbleStyle: "classic",
      layout: { rightOpen: "true", sidebarWidth: 1 },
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
    layout: { sidebarWidth: 240 },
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
    for (const locale of ["zh-CN", "en"] as const) {
      withFallbackLocale(locale, () => {
        assert.equal(formatUiStorageError(invalidVer.detail), tr("settings.storageInvalidVersion"));
      });
    }
  }

  // Unsupported higher schemaVersion yields a structured bilingual error so callers avoid overwriting it.
  const newer = parseUiStorage(JSON.stringify({ schemaVersion: 2, accent: "blue" }));
  assert.equal(newer.status, "error");
  assert.deepEqual(newer.detail, { kind: "unsupportedVersion", found: 2, supported: 1 });
  for (const locale of ["zh-CN", "en"] as const) {
    withFallbackLocale(locale, () => {
      assert.equal(
        formatUiStorageError(newer.detail),
        tr("settings.storageUnsupportedVersion", { found: 2, supported: 1 }),
      );
    });
  }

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
    for (const locale of ["zh-CN", "en"] as const) {
      withFallbackLocale(locale, () => {
        assert.equal(formatUiStorageError(nonObject.detail), tr("settings.storageExpectedObject"));
      });
    }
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

test("hiddenProjects persists sparsely, deduplicates ids, and ignores malformed entries", () => {
  // Empty hiddenProjects is omitted from serialized JSON.
  assert.equal("hiddenProjects" in JSON.parse(serializeUiState({}, empty)), false);

  // Valid ids round-trip cleanly.
  const raw = serializeUiState({}, { ...empty, hiddenProjects: ["p1", "p2"] });
  assert.deepEqual(JSON.parse(raw), { schemaVersion: 1, hiddenProjects: ["p1", "p2"] });
  const parsed = parseUiStorage(raw);
  assert.equal(parsed.status, "ok");
  assert.deepEqual(parsed.runtime.hiddenProjects, ["p1", "p2"]);

  // Deduplicates and drops non-string / empty entries without losing other preferences.
  const noisy = parseUiStorage(
    JSON.stringify({ schemaVersion: 1, hiddenProjects: ["p1", "", 42, null, "p2", "p1"], accent: "blue" }),
  );
  assert.equal(noisy.status, "ok");
  assert.deepEqual(noisy.runtime.hiddenProjects, ["p1", "p2"]);
  assert.equal(noisy.overrides.accent, "blue");

  // Non-array malformed value falls back to empty and is omitted on next save.
  const invalid = parseUiStorage(JSON.stringify({ schemaVersion: 1, hiddenProjects: { p1: true }, accent: "teal" }));
  assert.equal(invalid.status, "ok");
  assert.deepEqual(invalid.runtime.hiddenProjects, []);
  assert.deepEqual(JSON.parse(serializeUiState(invalid.overrides, invalid.runtime)), {
    schemaVersion: 1,
    accent: "teal",
  });
});
