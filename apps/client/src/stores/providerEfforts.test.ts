import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ModelInfo } from "@suco/protocol";
import {
  commitPreviewEffort,
  nearestSupportedEffort,
  parseProviderEfforts,
  referenceModelForProvider,
  resolveEffortForModel,
  resolveModelSwitchEffort,
  setProviderEffort,
  titleDefaultEffort,
} from "./providerEfforts.ts";

const CODEX_SOL: ModelInfo = {
  id: "gpt-6.2-sol",
  label: "GPT-6.2-Sol",
  efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  defaultEffort: "low",
  speeds: [],
  isDefault: true,
};

const CODEX_LUNA: ModelInfo = {
  id: "gpt-6-luna",
  label: "GPT-6-Luna",
  efforts: ["low", "medium", "high"],
  defaultEffort: "medium",
  speeds: [],
  isDefault: false,
};

const AG_NEON: ModelInfo = {
  id: "gemini-4-neon",
  label: "Gemini 4 Neon",
  efforts: ["low", "medium", "high", "xhigh"],
  defaultEffort: "high",
  speeds: [],
  isDefault: true,
};

const AG_CARBON: ModelInfo = {
  id: "gemini-4-carbon",
  label: "Gemini 4 Carbon",
  efforts: ["low", "medium", "high"],
  defaultEffort: "high",
  speeds: [],
  isDefault: false,
};

const NO_EFFORT_MODEL: ModelInfo = {
  id: "orchestrator",
  label: "Orchestrator",
  efforts: [],
  defaultEffort: null,
  speeds: [],
  isDefault: false,
};

describe("providerEfforts", () => {
  test("parses persisted maps safely and ignores corrupted entries", () => {
    assert.deepEqual(parseProviderEfforts(null), {});
    assert.deepEqual(parseProviderEfforts(["low"]), {});
    assert.deepEqual(
      parseProviderEfforts({
        codex: "xhigh",
        antigravity: "high",
        BadId: "low",
        claude: "bogus",
      }),
      { codex: "xhigh", antigravity: "high" },
    );

    const updated = setProviderEffort({ codex: "low" }, "antigravity", "high");
    assert.deepEqual(updated, { codex: "low", antigravity: "high" });
    assert.equal(setProviderEffort(updated, "codex", "low"), updated);
  });

  test("clamps unsupported efforts to the nearest supported tier", () => {
    assert.equal(nearestSupportedEffort("ultra", AG_NEON.efforts, AG_NEON.defaultEffort), "xhigh");
    assert.equal(nearestSupportedEffort("xhigh", AG_CARBON.efforts, AG_CARBON.defaultEffort), "high");
    assert.equal(nearestSupportedEffort("low", AG_NEON.efforts, AG_NEON.defaultEffort), "low");
    // Exact tie (`xhigh` between `high` and `max`) prefers defaultEffort if tied, else conservative lower tier.
    assert.equal(nearestSupportedEffort("xhigh", ["low", "high", "max"], "max"), "max");
    assert.equal(nearestSupportedEffort("xhigh", ["low", "high", "max"], "low"), "high");
    assert.equal(nearestSupportedEffort("high", []), null);
  });

  test("same-provider model switch keeps current effort unchanged (or clamps nearest when unsupported)", () => {
    const remembered = { codex: "ultra" as const };
    // Even if remembered has "ultra", switching within Codex from current "medium" keeps "medium".
    assert.equal(
      resolveEffortForModel({
        fromProvider: "codex",
        fromEffort: "medium",
        targetProvider: "codex",
        targetModel: CODEX_LUNA,
        remembered,
      }),
      "medium",
    );
    // Switching within Codex from "xhigh" to a model capped at "high" clamps to "high".
    assert.equal(
      resolveEffortForModel({
        fromProvider: "codex",
        fromEffort: "xhigh",
        targetProvider: "codex",
        targetModel: CODEX_LUNA,
        remembered,
      }),
      "high",
    );
  });

  test("first cross-provider switch inherits current effort (clamped), and returning restores remembered effort", () => {
    // 1. Codex ("ultra") -> Antigravity (never remembered before): inherits "ultra" clamped to "xhigh" (not reset to low).
    assert.equal(
      resolveEffortForModel({
        fromProvider: "codex",
        fromEffort: "ultra",
        targetProvider: "antigravity",
        targetModel: AG_NEON,
        remembered: { codex: "ultra" },
      }),
      "xhigh",
    );

    // 2. Codex ("low") -> Antigravity (never remembered before): inherits "low".
    assert.equal(
      resolveEffortForModel({
        fromProvider: "codex",
        fromEffort: "low",
        targetProvider: "antigravity",
        targetModel: AG_NEON,
        remembered: { codex: "low" },
      }),
      "low",
    );

    // 3. Antigravity previously remembered as "high" -> switching from Codex ("low") restores "high".
    assert.equal(
      resolveEffortForModel({
        fromProvider: "codex",
        fromEffort: "low",
        targetProvider: "antigravity",
        targetModel: AG_NEON,
        remembered: { codex: "low", antigravity: "high" },
      }),
      "high",
    );

    // 4. Returning from Antigravity ("high") back to Codex (remembered "ultra") restores "ultra".
    assert.equal(
      resolveEffortForModel({
        fromProvider: "antigravity",
        fromEffort: "high",
        targetProvider: "codex",
        targetModel: CODEX_SOL,
        remembered: { codex: "ultra", antigravity: "high" },
      }),
      "ultra",
    );

    // 5. Remembered "xhigh" on Antigravity targeting a model capped at "high" clamps cleanly to "high".
    assert.equal(
      resolveEffortForModel({
        fromProvider: "codex",
        fromEffort: "low",
        targetProvider: "antigravity",
        targetModel: AG_CARBON,
        remembered: { antigravity: "xhigh" },
      }),
      "high",
    );

    // 6. Models without efforts always yield null.
    assert.equal(
      resolveEffortForModel({
        fromProvider: "codex",
        fromEffort: "high",
        targetProvider: "antigravity",
        targetModel: NO_EFFORT_MODEL,
        remembered: { antigravity: "high" },
      }),
      null,
    );
  });

  test("resolveModelSwitchEffort isolates Settings vs Threads, survives restarts, preserves legacy explicit effort, and never promotes inherited effort (R4-1, R5-1, R7-1, R7-2)", () => {
    // 1. Settings starts on legacy Codex ("high", effortInherited=false) with empty memory -> switch to Antigravity:
    //    backfills Codex ("high"), and Settings selection atomically carries { effort: "high", effortInherited: true }.
    let remembered = parseProviderEfforts({});
    const settingsToAg = resolveModelSwitchEffort({
      fromProvider: "codex",
      fromExplicitEffort: "high",
      fromEffectiveEffort: "high",
      fromEffortInherited: false,
      targetProvider: "antigravity",
      targetModel: AG_NEON,
      remembered,
    });
    assert.equal(settingsToAg.effort, "high");
    assert.equal(settingsToAg.effortInherited, true);
    assert.deepEqual(settingsToAg.backfill, { provider: "codex", effort: "high" });
    remembered = setProviderEffort(remembered, settingsToAg.backfill!.provider, settingsToAg.backfill!.effort);

    // 2. Separately, an existing Codex thread ("low", effortInherited=false) switches to Antigravity:
    //    thread selection gets its own { effort: "low", effortInherited: true } without touching Settings' selection.
    const threadToAg = resolveModelSwitchEffort({
      fromProvider: "codex",
      fromExplicitEffort: "low",
      fromEffectiveEffort: "low",
      fromEffortInherited: false,
      targetProvider: "antigravity",
      targetModel: AG_NEON,
      remembered,
    });
    assert.equal(threadToAg.effort, "low");
    assert.equal(threadToAg.effortInherited, true);
    assert.equal(threadToAg.backfill, null);

    // 3. Back in Settings (even after remount or immediate restart because `effortInherited: true` lives inside the
    //    saved Settings defaultModel JSON!), switching Settings back to Codex does NOT promote Antigravity ("high").
    const settingsBackToCodex = resolveModelSwitchEffort({
      fromProvider: "antigravity",
      fromExplicitEffort: settingsToAg.effort,
      fromEffectiveEffort: settingsToAg.effort,
      fromEffortInherited: settingsToAg.effortInherited,
      targetProvider: "codex",
      targetModel: CODEX_SOL,
      remembered,
    });
    assert.equal(settingsBackToCodex.effort, "high");
    assert.equal(settingsBackToCodex.effortInherited, false);
    assert.equal(settingsBackToCodex.backfill, null);
    assert.equal(remembered.antigravity, undefined);

    // 4. Same-provider switch within Antigravity keeps `effortInherited: true` intact.
    const withinAg = resolveModelSwitchEffort({
      fromProvider: "antigravity",
      fromExplicitEffort: threadToAg.effort,
      fromEffectiveEffort: threadToAg.effort,
      fromEffortInherited: threadToAg.effortInherited,
      targetProvider: "antigravity",
      targetModel: AG_CARBON,
      remembered,
    });
    assert.equal(withinAg.effort, "low");
    assert.equal(withinAg.effortInherited, true);
    assert.equal(withinAg.backfill, null);

    // 5. After changing Codex to "low", switching to Antigravity inherits "low" (Antigravity was never saved).
    remembered = setProviderEffort(remembered, "codex", "low");
    const codexLowToAg = resolveModelSwitchEffort({
      fromProvider: "codex",
      fromExplicitEffort: "low",
      fromEffectiveEffort: "low",
      fromEffortInherited: false,
      targetProvider: "antigravity",
      targetModel: AG_NEON,
      remembered,
    });
    assert.equal(codexLowToAg.effort, "low");
    assert.equal(codexLowToAg.effortInherited, true);
  });

  test("referenceModelForProvider picks default model with efforts first, then first effort-capable model", () => {
    assert.equal(referenceModelForProvider(null), null);
    assert.equal(referenceModelForProvider([]), null);
    assert.equal(referenceModelForProvider([NO_EFFORT_MODEL, AG_NEON, AG_CARBON])?.id, "gemini-4-neon");
    assert.equal(
      referenceModelForProvider([{ ...NO_EFFORT_MODEL, isDefault: true }, AG_CARBON])?.id,
      "gemini-4-carbon",
    );
    assert.equal(referenceModelForProvider([NO_EFFORT_MODEL])?.id, "orchestrator");
  });

  test("untouched slider (fromExplicitEffort === null) never promotes the previous model's default into an explicit choice", () => {
    // Same-provider switch when user never touched effort slider keeps effort: null
    const sameProvider = resolveModelSwitchEffort({
      fromProvider: "antigravity",
      fromExplicitEffort: null,
      fromEffectiveEffort: "medium",
      fromEffortInherited: false,
      targetProvider: "antigravity",
      targetModel: AG_CARBON,
      remembered: {},
    });
    assert.deepEqual(sameProvider, { effort: null, effortInherited: false, backfill: null });

    // Cross-provider switch with no remembered effort and no override also stays effort: null
    const crossProvider = resolveModelSwitchEffort({
      fromProvider: "antigravity",
      fromExplicitEffort: null,
      fromEffectiveEffort: "medium",
      fromEffortInherited: false,
      targetProvider: "codex",
      targetModel: CODEX_SOL,
      remembered: {},
    });
    assert.deepEqual(crossProvider, { effort: null, effortInherited: false, backfill: null });
  });

  test("settings effortOverrides take precedence over device memory and previous explicit effort", () => {
    const overrides = {
      codex: "high" as const,
      "antigravity/gemini-4-carbon": "low" as const,
      "claude/claude-opus-5-5": "high" as const,
    };

    // 1. Model-level override resets effort to null on both same-provider and cross-provider switches.
    const sameProviderModelOverride = resolveModelSwitchEffort({
      fromProvider: "antigravity",
      fromExplicitEffort: "xhigh",
      fromEffectiveEffort: "xhigh",
      fromEffortInherited: false,
      targetProvider: "antigravity",
      targetModel: AG_CARBON,
      remembered: { antigravity: "xhigh" },
      overrides,
    });
    assert.deepEqual(sameProviderModelOverride, { effort: null, effortInherited: false, backfill: null });

    const crossProviderModelOverride = resolveModelSwitchEffort({
      fromProvider: "codex",
      fromExplicitEffort: "ultra",
      fromEffectiveEffort: "ultra",
      fromEffortInherited: false,
      targetProvider: "antigravity",
      targetModel: AG_CARBON,
      remembered: { antigravity: "high" },
      overrides,
    });
    assert.equal(crossProviderModelOverride.effort, null);
    assert.equal(crossProviderModelOverride.effortInherited, false);
    assert.deepEqual(crossProviderModelOverride.backfill, { provider: "codex", effort: "ultra" });

    // 2. Claude alias matching via resolvedModel hits model-level override.
    const claudeOpusAlias: ModelInfo = {
      id: "opus",
      label: "Opus 5.5",
      resolvedModel: "claude-opus-5-5",
      efforts: ["low", "medium", "high"],
      defaultEffort: null,
      speeds: [],
      isDefault: false,
    };
    const toClaudeOpus = resolveModelSwitchEffort({
      fromProvider: "codex",
      fromExplicitEffort: "low",
      fromEffectiveEffort: "low",
      fromEffortInherited: false,
      targetProvider: "claude",
      targetModel: claudeOpusAlias,
      remembered: { claude: "low" },
      overrides,
    });
    assert.equal(toClaudeOpus.effort, null);
    assert.equal(toClaudeOpus.effortInherited, false);

    // 3. Cross-provider switch hitting provider-level override resets effort to null instead of restoring old memory.
    const crossProviderOverride = resolveModelSwitchEffort({
      fromProvider: "antigravity",
      fromExplicitEffort: "low",
      fromEffectiveEffort: "low",
      fromEffortInherited: false,
      targetProvider: "codex",
      targetModel: CODEX_SOL,
      remembered: { codex: "ultra" },
      overrides,
    });
    assert.equal(crossProviderOverride.effort, null);
    assert.equal(crossProviderOverride.effortInherited, false);

    // 4. Same-provider switch with only a provider-level override preserves explicit slider value in the current session.
    const sameProviderWithProviderOverride = resolveModelSwitchEffort({
      fromProvider: "codex",
      fromExplicitEffort: "low",
      fromEffectiveEffort: "low",
      fromEffortInherited: false,
      targetProvider: "codex",
      targetModel: CODEX_LUNA,
      remembered: { codex: "low" },
      overrides,
    });
    assert.equal(sameProviderWithProviderOverride.effort, "low");

    // 5. Unsupported provider-level override falls through to remembered effort instead of blocking it.
    const unsupportedOverride = resolveModelSwitchEffort({
      fromProvider: "antigravity",
      fromExplicitEffort: "low",
      fromEffectiveEffort: "low",
      fromEffortInherited: false,
      targetProvider: "codex",
      targetModel: CODEX_LUNA,
      remembered: { codex: "medium" },
      overrides: { codex: "ultra" },
    });
    assert.equal(unsupportedOverride.effort, "medium");

    // 6. resolveEffortForModel mirrors override_model and cross-provider override_provider rules.
    assert.equal(
      resolveEffortForModel({
        fromProvider: "antigravity",
        fromEffort: "xhigh",
        targetProvider: "antigravity",
        targetModel: AG_CARBON,
        remembered: { antigravity: "xhigh" },
        overrides,
      }),
      null,
    );
    assert.equal(
      resolveEffortForModel({
        fromProvider: "antigravity",
        fromEffort: "low",
        targetProvider: "codex",
        targetModel: CODEX_SOL,
        remembered: { codex: "ultra" },
        overrides,
      }),
      null,
    );
  });

  test("R1-1: commitPreviewEffort preserves explicit cross-provider preview choice ahead of settings overrides", () => {
    assert.equal(commitPreviewEffort("high", AG_NEON, "medium"), "high");
    // Previewed `xhigh` on reference model Neon clamps cleanly to `high` when picking Carbon (capped at `high`).
    assert.equal(commitPreviewEffort("xhigh", AG_CARBON, "medium"), "high");
    assert.equal(commitPreviewEffort(undefined, AG_NEON, "medium"), undefined);
    assert.equal(commitPreviewEffort("high", NO_EFFORT_MODEL, null), undefined);
  });

  test("R1-2: re-selecting the same (provider, model) keeps explicit effort even when a model override exists", () => {
    const res = resolveModelSwitchEffort({
      fromProvider: "antigravity",
      fromModel: "gemini-4-neon",
      fromExplicitEffort: "high",
      fromEffectiveEffort: "high",
      fromEffortInherited: false,
      targetProvider: "antigravity",
      targetModel: AG_NEON,
      remembered: {},
      overrides: { "antigravity/gemini-4-neon": "medium" },
    });
    assert.deepEqual(res, { effort: "high", effortInherited: false, backfill: null });
  });

  test("R1-8: titleDefaultEffort mirrors adapter.complete() low-cost strategy isolated from session overrides", () => {
    assert.equal(titleDefaultEffort("antigravity", AG_NEON), "low");
    assert.equal(titleDefaultEffort("codex", CODEX_LUNA), "low");
    assert.equal(titleDefaultEffort("claude", { efforts: ["low", "medium", "high"], defaultEffort: null }), null);
    assert.equal(titleDefaultEffort("antigravity", NO_EFFORT_MODEL), null);
  });
});
