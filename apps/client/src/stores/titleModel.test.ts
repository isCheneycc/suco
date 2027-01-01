import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ModelInfo, ProviderId, ProviderSnapshot, ProviderStatus } from "@suco/protocol";
import { tr } from "./i18n.ts";
import {
  pickInitialTitleModel,
  providerSupportsTitleModel,
  resolveDisplayedTitleModel,
  resolveTitleModelAvailability,
  resolveTitleModelOnEnable,
  sanitizeTitleModelSelection,
} from "./titleModel.ts";

const READY: ProviderStatus = {
  state: "ready",
  version: "1.0.0",
  executable: "/usr/bin/cli",
  account: { label: null, plan: null, billing: "subscription" },
};

const model = (
  id: string,
  label: string,
  efforts: ModelInfo["efforts"] = ["low", "medium", "high"],
  isDefault = false,
): ModelInfo => ({
  id,
  label,
  efforts,
  defaultEffort: efforts.includes("high") ? "high" : (efforts[0] ?? null),
  speeds: [],
  isDefault,
});

const snap = (provider: ProviderId, models: ModelInfo[] | null, status: ProviderStatus = READY): ProviderSnapshot => ({
  provider,
  displayName: provider,
  status,
  models,
  commands: [],
  plugins: [],
  discoveryError: null,
  quota: null,
  capabilities: {
    steer: true,
    titleGeneration: true,
    permissionModes: ["plan", "ask", "auto", "review", "full"],
    contextBreakdown: false,
    promptSuggestions: false,
    ultracode: false,
    directGoalClear: false,
    accent: "foreground",
    mcpStatus: true,
  },
  updatedAt: 1,
});

describe("titleModel helpers", () => {
  test("manual-only catalogs allow choosing a title model without saving or invoking one automatically", () => {
    const snapshots = [snap("grok", [{ ...model("gemini-4-hydrogen", "Hydrogen"), automaticTitle: false }])];
    const availability = resolveTitleModelAvailability(snapshots);
    assert.equal(availability.kind, "manual");
    assert.equal(availability.reference.model, "gemini-4-hydrogen");
    assert.equal(resolveTitleModelOnEnable(null, availability), null);
    assert.equal(resolveDisplayedTitleModel(null, snapshots), null);
    assert.deepEqual(resolveDisplayedTitleModel(availability.reference, snapshots), availability.reference);
  });

  test("the displayed automatic title model skips manual-only models, including lightweight defaults", () => {
    const snapshots = [
      snap("grok", [
        { ...model("gemini-4-hydrogen", "Hydrogen", ["high"], true), automaticTitle: false },
        model("grok-4.6", "Grok 4.6"),
      ]),
    ];
    assert.deepEqual(pickInitialTitleModel(snapshots), {
      provider: "grok",
      model: "grok-4.6",
      effort: "low",
      speed: null,
      ultracode: false,
    });
  });

  test("pickInitialTitleModel prefers lightweight model with lowest effort from enabled ready providers", () => {
    const snapshots = [
      snap("codex", [
        model("gpt-6.2-sol", "GPT-6.2 Sol", ["low", "high"], true),
        model("gpt-6-luna", "GPT-6 Luna", ["high", "low"]),
      ]),
      snap("antigravity", [
        model("gemini-4-neon", "Gemini 4 Neon", ["low", "high"], true),
        model("gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "high"]),
      ]),
    ];

    assert.deepEqual(pickInitialTitleModel(snapshots, []), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "low",
      speed: null,
      ultracode: false,
    });

    // When codex is disabled, picks antigravity's lightweight model.
    assert.deepEqual(pickInitialTitleModel(snapshots, ["codex"]), {
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      effort: "low",
      speed: null,
      ultracode: false,
    });

    // When first provider has no lightweight model, checks later ready enabled providers first.
    const heavyFirst = [
      snap("codex", [model("gpt-6.2-sol", "GPT-6.2 Sol", ["low", "high"], true)]),
      snap("antigravity", [model("gemini-4-hydrogen", "Gemini 4 Hydrogen", ["medium", "low"])]),
    ];
    assert.deepEqual(pickInitialTitleModel(heavyFirst, []), {
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      effort: "low",
      speed: null,
      ultracode: false,
    });
  });

  test("pickInitialTitleModel falls back to default model at lowest effort, or null when unavailable", () => {
    const snapshots = [
      snap("codex", [
        model("gpt-6.2-astra", "Astra", ["medium", "high"]),
        model("gpt-6.2-sol", "Sol", ["medium", "high"], true),
      ]),
    ];
    assert.deepEqual(pickInitialTitleModel(snapshots, []), {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
      speed: null,
      ultracode: false,
    });
    assert.equal(pickInitialTitleModel(snapshots, ["codex"]), null);
    assert.equal(pickInitialTitleModel([snap("codex", null, { state: "checking" })], []), null);
    assert.equal(pickInitialTitleModel(null, []), null);
  });

  test("resolveTitleModelAvailability distinguishes loading, all_disabled, empty, and ready states", () => {
    assert.deepEqual(resolveTitleModelAvailability(null, []), { kind: "loading" });
    assert.deepEqual(resolveTitleModelAvailability([snap("codex", null, { state: "checking" })], []), {
      kind: "loading",
    });
    assert.deepEqual(resolveTitleModelAvailability([snap("codex", null, READY)], []), {
      kind: "loading",
    });
    assert.deepEqual(resolveTitleModelAvailability([snap("codex", [model("gpt-6-luna", "Luna")])], ["codex"]), {
      kind: "all_disabled",
    });
    assert.deepEqual(
      resolveTitleModelAvailability([{ ...snap("codex", null, READY), discoveryError: "model/list timeout" }], []),
      { kind: "error", message: tr("provider.titleDiscoveryFailed", { error: "model/list timeout" }) },
    );
    assert.deepEqual(
      resolveTitleModelAvailability([snap("codex", null, { state: "error", message: "spawn ENOENT", at: 1 })], []),
      { kind: "error", message: tr("provider.titleDetectFailed", { error: "spawn ENOENT" }) },
    );
    assert.deepEqual(
      resolveTitleModelAvailability(
        [snap("codex", [], { state: "not_logged_in", version: "1.0", message: "out" })],
        [],
      ),
      { kind: "empty" },
    );
    const ready = resolveTitleModelAvailability([snap("codex", [model("gpt-6-luna", "Luna", ["low", "high"])])], []);
    assert.equal(ready.kind, "ready");
    if (ready.kind === "ready") {
      assert.equal(ready.initial.model, "gpt-6-luna");
      assert.equal(ready.initial.effort, "low");
    }
  });

  test("sanitizeTitleModelSelection strips cyber and forces ultracode false", () => {
    const sanitized = sanitizeTitleModelSelection({
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "low",
      speed: "priority",
      ultracode: true,
      cyber: "daybreakBlue",
    });
    assert.deepEqual(sanitized, {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "low",
      speed: "priority",
      ultracode: false,
    });
    assert.equal("cyber" in sanitized, false);
  });

  test("only providers advertising title generation are available, regardless of their name", () => {
    const provider = snap("grok", [model("grok-3-mini", "Grok 3 Mini", ["low", "high"], true)]);
    assert.equal(providerSupportsTitleModel(provider), true);
    provider.capabilities.titleGeneration = false;
    assert.equal(providerSupportsTitleModel(provider), false);
    const grokOnly = [provider];
    assert.equal(pickInitialTitleModel(grokOnly, []), null);
    assert.deepEqual(resolveTitleModelAvailability(grokOnly, []), { kind: "empty" });

    const grokAndCodex = [...grokOnly, snap("codex", [model("gpt-6.2-sol", "GPT-6.2 Sol", ["medium", "high"], true)])];
    assert.deepEqual(pickInitialTitleModel(grokAndCodex, []), {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "medium",
      speed: null,
      ultracode: false,
    });

    // pendingSwitch account/source pauses title model selection; version keeps it available.
    const rebindPending: ProviderSnapshot = {
      ...snap("codex", [model("gpt-6-luna", "GPT-6 Luna", ["low", "high"], true)]),
      pendingSwitch: { reason: "account" },
    };
    const versionPending: ProviderSnapshot = {
      ...snap("codex", [model("gpt-6-luna", "GPT-6 Luna", ["low", "high"], true)]),
      pendingSwitch: { reason: "version", detectedVersion: "0.180.0" },
    };
    assert.equal(pickInitialTitleModel([rebindPending], []), null);
    assert.deepEqual(resolveTitleModelAvailability([rebindPending], []), { kind: "empty" });
    assert.equal(pickInitialTitleModel([versionPending], [])?.model, "gpt-6-luna");
  });
});
