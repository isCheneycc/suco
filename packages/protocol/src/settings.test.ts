import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_SETTINGS, failSafeSettings, parseStoredSettings, Settings, SettingsPatch } from "./settings.ts";

describe("settings effortOverrides schema and parseStoredSettings", () => {
  test("defaults effortOverrides to empty object and accepts valid provider/model overrides", () => {
    assert.deepEqual(DEFAULT_SETTINGS.effortOverrides, {});
    const parsed = Settings.parse({
      effortOverrides: {
        codex: "high",
        "antigravity/gemini-4-neon": "xhigh",
        "openrouter/anthropic/claude-opus-5-5": "max",
      },
    });
    assert.deepEqual(parsed.effortOverrides, {
      codex: "high",
      "antigravity/gemini-4-neon": "xhigh",
      "openrouter/anthropic/claude-opus-5-5": "max",
    });

    const patch = SettingsPatch.parse({
      effortOverrides: { codex: null, "antigravity/gemini-4-carbon": "low" },
    });
    assert.deepEqual(patch.effortOverrides, { codex: null, "antigravity/gemini-4-carbon": "low" });
  });

  test("isolates malformed effortOverrides entries without tightening permissions or disabling providers", () => {
    const inspected = parseStoredSettings(
      JSON.stringify({
        schemaVersion: 1,
        defaultPermissionMode: "auto",
        disabledProviders: [],
        effortOverrides: {
          codex: "high",
          "antigravity/gemini-4-neon": "bogus",
          "INVALID KEY": "low",
          "claude/": "medium",
          "claude/opus": "max",
        },
      }),
    );

    assert.equal(inspected.status, "partial");
    assert.deepEqual(inspected.invalidFields, ["effortOverrides"]);
    assert.deepEqual(inspected.settings.effortOverrides, {
      codex: "high",
      "claude/opus": "max",
    });
    assert.equal(inspected.settings.defaultPermissionMode, "auto");
    assert.deepEqual(inspected.settings.disabledProviders, []);
  });

  test("isolates non-object effortOverrides without tightening permissions or disabling providers", () => {
    const inspected = parseStoredSettings(
      JSON.stringify({
        schemaVersion: 1,
        defaultPermissionMode: "full",
        disabledProviders: [],
        effortOverrides: ["high"],
      }),
    );

    assert.equal(inspected.status, "partial");
    assert.deepEqual(inspected.invalidFields, ["effortOverrides"]);
    assert.deepEqual(inspected.settings.effortOverrides, {});
    assert.equal(inspected.settings.defaultPermissionMode, "full");
    assert.deepEqual(inspected.settings.disabledProviders, []);
  });
});

describe("provider runtimes", () => {
  test("migrates the legacy path unless a preference already exists", () => {
    assert.deepEqual(parseStoredSettings("{}").settings.providerRuntimes, {});
    const old = { antigravityCliPath: "/my cli/agy" };
    assert.deepEqual(parseStoredSettings(JSON.stringify(old)).settings.providerRuntimes, {
      antigravity: { mode: "custom", path: old.antigravityCliPath },
    });
    const prefs = { antigravity: { mode: "system" }, codex: { mode: "managed" } };
    assert.deepEqual(
      parseStoredSettings(JSON.stringify({ ...old, providerRuntimes: prefs })).settings.providerRuntimes,
      prefs,
    );
  });
  test("reads legacy auto as system without accepting it on new writes", () => {
    const providerRuntimes = { antigravity: { mode: "auto" }, codex: { mode: "managed" } };
    const stored = parseStoredSettings(JSON.stringify({ providerRuntimes, antigravityCliPath: "/old/agy" }));
    assert.equal(stored.status, "ok");
    assert.deepEqual(stored.invalidFields, []);
    assert.deepEqual(stored.settings.providerRuntimes, {
      antigravity: { mode: "system" },
      codex: { mode: "managed" },
    });
    assert.equal(SettingsPatch.safeParse({ providerRuntimes }).success, false);
    const malformed = parseStoredSettings(
      JSON.stringify({ providerRuntimes: { codex: { mode: "auto", path: "/x" } } }),
    );
    assert.equal(malformed.status, "partial");
    assert.deepEqual(malformed.invalidFields, ["providerRuntimes"]);
  });

  test("isolates an invalid path and rejects shell arguments", () => {
    for (const path of ["", "agy", "bin/agy", "~/bin/agy", "/x\0/agy", "/x\n/agy"])
      assert.equal(SettingsPatch.safeParse({ providerRuntimes: { codex: { mode: "custom", path } } }).success, false);
    assert.equal(
      SettingsPatch.safeParse({ providerRuntimes: { codex: { mode: "system", args: ["-c"] } } }).success,
      false,
    );
    const result = parseStoredSettings(JSON.stringify({ antigravityCliPath: "/bin/sh", editor: "zed" }));
    assert.equal(result.status, "partial");
    assert.deepEqual(result.invalidFields, ["providerRuntimes"]);
    assert.deepEqual(result.settings.providerRuntimes, {});
    assert.equal(result.settings.editor, "zed");
  });
});

describe("generativeUi setting", () => {
  test("defaults to true in Settings/DEFAULT_SETTINGS and missing legacy rows, and false in failSafeSettings", () => {
    assert.equal(DEFAULT_SETTINGS.generativeUi, true);
    assert.equal(Settings.parse({}).generativeUi, true);
    assert.equal(Settings.parse({ generativeUi: false }).generativeUi, false);
    assert.equal(failSafeSettings().generativeUi, false);

    const missingRow = parseStoredSettings(null);
    assert.equal(missingRow.status, "missing");
    assert.equal(missingRow.settings.generativeUi, true);

    const legacyRow = parseStoredSettings(JSON.stringify({ schemaVersion: 1, sendKey: "mod+enter" }));
    assert.equal(legacyRow.status, "ok");
    assert.deepEqual(legacyRow.invalidFields, []);
    assert.equal(legacyRow.settings.generativeUi, true);
    assert.equal(legacyRow.settings.sendKey, "mod+enter");

    const explicitOff = parseStoredSettings(JSON.stringify({ schemaVersion: 1, generativeUi: false }));
    assert.equal(explicitOff.status, "ok");
    assert.equal(explicitOff.settings.generativeUi, false);
  });

  test("isolates non-boolean generativeUi to conservative false fallback and validates SettingsPatch", () => {
    for (const bad of ["true", "false", 1, 0, null, {}, []]) {
      const inspected = parseStoredSettings(
        JSON.stringify({
          schemaVersion: 1,
          defaultPermissionMode: "auto",
          disabledProviders: [],
          generativeUi: bad,
        }),
      );
      assert.equal(inspected.status, "partial", `expected partial for ${JSON.stringify(bad)}`);
      assert.deepEqual(inspected.invalidFields, ["generativeUi"]);
      assert.equal(inspected.settings.generativeUi, false);
      assert.equal(inspected.settings.defaultPermissionMode, "auto");
      assert.deepEqual(inspected.settings.disabledProviders, []);
      assert.equal(SettingsPatch.safeParse({ generativeUi: bad }).success, false);
    }

    assert.deepEqual(SettingsPatch.parse({ generativeUi: false }), { generativeUi: false });
    assert.deepEqual(SettingsPatch.parse({ generativeUi: true }), { generativeUi: true });
    assert.deepEqual(SettingsPatch.parse({}), {});
  });
});
