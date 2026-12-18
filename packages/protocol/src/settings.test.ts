import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_SETTINGS, parseStoredSettings, Settings, SettingsPatch } from "./settings.ts";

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
