import assert from "node:assert/strict";
import { resetEligibility } from "./providers.ts";
import { test } from "node:test";
import { ProviderId, RpcMethods, Settings, SettingsPatch, TitleModel } from "./index.ts";

test("ProviderId accepts open lowercase slugs and rejects invalid identifiers", () => {
  for (const ok of ["claude", "codex", "gemini", "opencode", "acp-v1", "my_agent_2", "a"]) {
    assert.equal(ProviderId.safeParse(ok).success, true, ok);
  }
  for (const bad of ["", "Claude", "-leading", "_leading", "has space", "a/b", "a".repeat(65)]) {
    assert.equal(ProviderId.safeParse(bad).success, false, bad);
  }
});

test("TitleModel and Settings.titleModel parse null, off, ModelSelection, and legacy auto", () => {
  const legacyDefault = Settings.parse({});
  assert.equal(legacyDefault.titleModel, null);

  const legacyAuto = Settings.parse({ sendKey: "mod+enter", titleModel: "auto" });
  assert.equal(legacyAuto.titleModel, null);
  assert.equal(legacyAuto.sendKey, "mod+enter");

  assert.equal(TitleModel.parse(null), null);
  assert.equal(TitleModel.parse("off"), "off");
  const custom = TitleModel.parse({
    provider: "codex",
    model: "gpt-6-luna",
    effort: "low",
    speed: null,
  });
  assert.deepEqual(custom, {
    provider: "codex",
    model: "gpt-6-luna",
    effort: "low",
    speed: null,
    ultracode: false,
  });

  assert.equal(TitleModel.safeParse("auto").success, false);
  assert.equal(TitleModel.safeParse("custom").success, false);
  assert.equal(TitleModel.safeParse("").success, false);
  assert.equal(TitleModel.safeParse({ provider: "codex", model: "", effort: null, speed: null }).success, false);
  assert.equal(Settings.safeParse({ titleModel: "custom" }).success, false);

  const nullSettings = Settings.parse({ titleModel: null });
  assert.equal(nullSettings.titleModel, null);

  const offSettings = Settings.parse({ titleModel: "off" });
  assert.equal(offSettings.titleModel, "off");

  const customSettings = Settings.parse({
    titleModel: { provider: "antigravity", model: "gemini-4-hydrogen", effort: "low", speed: null },
  });
  assert.deepEqual(customSettings.titleModel, {
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    effort: "low",
    speed: null,
    ultracode: false,
  });

  assert.equal(SettingsPatch.parse({}).titleModel, undefined);
  assert.equal(SettingsPatch.parse({ titleModel: null }).titleModel, null);
  assert.equal(SettingsPatch.parse({ titleModel: "off" }).titleModel, "off");
  assert.deepEqual(SettingsPatch.parse({ titleModel: custom }).titleModel, custom);
  assert.equal(SettingsPatch.safeParse({ titleModel: "auto" }).success, false);
});

test("CLI setup accepts only fixed local actions and a cancellable operation id", () => {
  const setup = RpcMethods["providers.installRuntime"];
  assert.deepEqual(setup.scope, ["read", "admin"]);
  const request = { provider: "antigravity", requestId: crypto.randomUUID() };
  for (const provider of ["antigravity", "codex"]) assert.ok(setup.params.safeParse({ ...request, provider }).success);
  for (const extra of [
    { action: "install" },
    { requestId: "" },
    { executable: "/tmp/agy" },
    { args: ["--no-browser"] },
    { url: "https://example.invalid/install.sh" },
  ]) {
    assert.equal(setup.params.safeParse({ ...request, ...extra }).success, false);
  }
});

test("manual Codex reset respects strict usage thresholds, expiry and actual windows", () => {
  const hour = 3600000;
  const now = Date.now();
  const state = (usedPercent: number, expiresAt: number | null, id = "codex:primary", resetsAt: number | null = null) =>
    resetEligibility(
      { key: "a".repeat(64), expiresAt: expiresAt === null ? null : now + expiresAt },
      [{ id, usedPercent, durationMins: 10080, scope: null, resetsAt }],
      now,
    );
  assert.equal(state(20, null), "insufficient");
  assert.equal(state(21, null), "eligible");
  assert.equal(state(1, 48 * hour + 1), "insufficient");
  assert.equal(state(1, 48 * hour), "eligible");
  assert.equal(state(0, 48 * hour), "full");
  assert.equal(state(95, 0), "expired");
  assert.equal(state(100, null, "other:primary"), "unavailable");
  assert.equal(state(100, null, "codex:primary", 0), "unavailable");
});
