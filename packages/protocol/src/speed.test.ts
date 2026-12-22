import assert from "node:assert/strict";
import { test } from "node:test";
import { parseStoredSettings } from "./settings.ts";
import { availablePreference, preferredSpeed, resolveSpeed, speedIntent, speedKey } from "./speed.ts";

const tiers = [
  { id: "ultrafast", label: "Ultra Fast", available: false, disabledReason: "disabled", extraBilling: false },
  { id: "priority", label: "Fast", aliases: ["fast"], available: true, disabledReason: null, extraBilling: false },
  { id: "next", label: "New tier", available: null, disabledReason: null, extraBilling: true },
];

test("speed decisions use the catalog, not ordering or a fixed set of tiers", () => {
  assert.deepEqual(resolveSpeed(tiers, speedIntent("standard"), "next"), { ok: true, speed: null });
  assert.deepEqual(resolveSpeed(tiers, speedIntent("fast"), null), { ok: true, speed: "priority", tier: tiers[1] });
  assert.deepEqual(resolveSpeed(tiers, speedIntent(undefined), "next"), { ok: true, speed: "next", tier: tiers[2] });
  assert.deepEqual(resolveSpeed(tiers, speedIntent("ultrafast"), null), {
    ok: false,
    reason: "unavailable",
    id: "ultrafast",
    detail: "disabled",
  });
  assert.deepEqual(resolveSpeed([], speedIntent("fast"), null), { ok: false, reason: "unsupported", id: "fast" });
});

test("a disabled preference stays editable while execution uses standard", () => {
  const settings = parseStoredSettings(JSON.stringify({ speedPreferences: { "codex/other": "ultrafast" } })).settings;
  const saved = preferredSpeed(settings, "codex", "other");
  assert.equal(saved, "ultrafast");
  assert.equal(availablePreference(tiers, saved), null);
  settings.speedPreferences["codex/other"] = null;
  const restored = tiers.map((tier) => ({ ...tier, available: true }));
  assert.equal(availablePreference(restored, preferredSpeed(settings, "codex", "other")), null);
});

test("legacy default speed is scoped to the matching provider and model, including ids containing slashes", () => {
  const key = speedKey("codex", "team/m");
  const model = { provider: "codex", model: "team/m", speed: "priority", effort: null, ultracode: false };
  const settings = parseStoredSettings(JSON.stringify({ defaultModel: model })).settings;
  assert.equal(preferredSpeed(settings, "codex", "team/m"), "priority");
  assert.equal(preferredSpeed(settings, "claude", "team/m"), null);
  const explicit = parseStoredSettings(
    JSON.stringify({ defaultModel: model, speedPreferences: { [key]: null } }),
  ).settings;
  assert.equal(preferredSpeed(explicit, "codex", "team/m"), null);
});
