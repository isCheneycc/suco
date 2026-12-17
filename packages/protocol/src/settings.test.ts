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

describe("Antigravity CLI path", () => {
  test("keeps automatic discovery for old settings and distinguishes reset from no change", () => {
    assert.equal(parseStoredSettings("{}").settings.antigravityCliPath, null);
    assert.deepEqual(SettingsPatch.parse({}), {});
    assert.deepEqual(SettingsPatch.parse({ antigravityCliPath: null }), { antigravityCliPath: null });
    for (const path of ["/Users/Example Person/bin/agy", "/opt/cli/antigravity"]) {
      const patch = SettingsPatch.parse({ antigravityCliPath: path });
      assert.equal(patch.antigravityCliPath, path);
      assert.equal(parseStoredSettings(JSON.stringify(patch)).settings.antigravityCliPath, path);
    }
  });

  test("rejects commands and malformed paths and isolates a bad persisted field", () => {
    for (const path of ["", "agy", "bin/agy", "~/bin/agy", "/tmp/agy --flag", "/bin/sh", "/x\0/agy", "/x\n/agy"]) {
      assert.equal(SettingsPatch.safeParse({ antigravityCliPath: path }).success, false, path);
    }
    const result = parseStoredSettings(JSON.stringify({ antigravityCliPath: "/bin/sh", editor: "zed" }));
    assert.equal(result.status, "partial");
    assert.deepEqual(result.invalidFields, ["antigravityCliPath"]);
    assert.equal(result.settings.antigravityCliPath, null);
    assert.equal(result.settings.editor, "zed");
  });
});
