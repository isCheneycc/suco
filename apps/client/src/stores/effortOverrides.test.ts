import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ModelInfo } from "@suco/protocol";
import { withFallbackLocale } from "./i18n.ts";
import {
  clearProviderOverridesPatch,
  describeModelInheritedDefault,
  formatModelSettingsSummary,
  modelOverridesForProvider,
  orphanOverrideProviders,
  providerOverrideKeys,
  providerSupportedEfforts,
  savedEffortSummary,
  unlistedModelOverrides,
} from "./effortOverrides.ts";

const NEON: ModelInfo = {
  id: "gemini-4-neon",
  label: "Gemini 4 Neon",
  efforts: ["low", "medium", "high", "xhigh"],
  defaultEffort: "medium",
  defaultEffortSource: "known_default",
  speeds: [],
  isDefault: true,
};

const HYDROGEN: ModelInfo = {
  id: "gemini-4-hydrogen",
  label: "Gemini 4 Hydrogen",
  efforts: ["low", "medium", "high"],
  defaultEffort: "medium",
  defaultEffortSource: "known_default",
  speeds: [],
  isDefault: false,
};

const ORCHESTRATOR: ModelInfo = {
  id: "orchestrator",
  label: "Orchestrator",
  efforts: [],
  defaultEffort: null,
  defaultEffortSource: null,
  speeds: [],
  isDefault: false,
};

const CLAUDE_OPUS: ModelInfo = {
  id: "opus",
  label: "Opus 5.5",
  efforts: ["low", "medium", "high"],
  defaultEffort: null,
  defaultEffortSource: null,
  speeds: [],
  isDefault: true,
};

describe("effortOverrides settings helpers", () => {
  test("saved effort summaries distinguish defaults, model overrides and absent settings", () => {
    const saved = { codex: "high", "legacy/old": "low" } as const;
    withFallbackLocale("en", () => {
      assert.equal(savedEffortSummary(saved, "claude"), null);
      assert.equal(savedEffortSummary(saved, "codex"), "Saved default: High");
      assert.equal(savedEffortSummary(saved, "legacy"), "1 model override");
      const combined = { ...saved, "codex/old": "low" } as const;
      assert.equal(savedEffortSummary(combined, "codex"), "Saved default: High, plus 1 model override");
      assert.equal(
        savedEffortSummary({ ...combined, "codex/new": "high" }, "codex"),
        "Saved default: High, plus 2 model overrides",
      );
    });
    withFallbackLocale("zh-CN", () => {
      assert.equal(
        savedEffortSummary({ ...saved, "codex/old": "low" }, "codex"),
        "已保存默认强度：高，及 1 个模型覆盖",
      );
    });
  });

  test("providerSupportedEfforts returns canonical sorted union plus optional extra tier", () => {
    assert.deepEqual(providerSupportedEfforts([ORCHESTRATOR, HYDROGEN, NEON]), ["low", "medium", "high", "xhigh"]);
    assert.deepEqual(providerSupportedEfforts([HYDROGEN], "ultra"), ["low", "medium", "high", "ultra"]);
    assert.deepEqual(providerSupportedEfforts(null, "high"), ["high"]);
    assert.deepEqual(providerSupportedEfforts([]), []);
  });

  test("providerOverrideKeys, modelOverridesForProvider, and clearProviderOverridesPatch isolate one provider", () => {
    const overrides = {
      antigravity: "high" as const,
      "antigravity/gemini-4-neon": "low" as const,
      "antigravity/old-model": "medium" as const,
      "codex/gpt-6.3-astra": "xhigh" as const,
    };

    assert.deepEqual(providerOverrideKeys(overrides, "antigravity"), [
      "antigravity",
      "antigravity/gemini-4-neon",
      "antigravity/old-model",
    ]);
    assert.deepEqual(modelOverridesForProvider(overrides, "antigravity"), [
      { key: "antigravity/gemini-4-neon", model: "gemini-4-neon", effort: "low" },
      { key: "antigravity/old-model", model: "old-model", effort: "medium" },
    ]);
    assert.deepEqual(clearProviderOverridesPatch(overrides, "antigravity"), {
      antigravity: null,
      "antigravity/gemini-4-neon": null,
      "antigravity/old-model": null,
    });
  });

  test("unlistedModelOverrides surfaces retired models and effort-less models that still hold overrides", () => {
    const overrides = {
      antigravity: "high" as const,
      "antigravity/gemini-4-neon": "low" as const,
      "antigravity/orchestrator": "high" as const,
      "antigravity/retired-model": "medium" as const,
    };
    assert.deepEqual(unlistedModelOverrides(overrides, "antigravity", [NEON, HYDROGEN, ORCHESTRATOR]), [
      { key: "antigravity/orchestrator", model: "orchestrator", effort: "high" },
      { key: "antigravity/retired-model", model: "retired-model", effort: "medium" },
    ]);
  });

  test("describeModelInheritedDefault reflects provider override when supported, else model inherent default, else unspecified", () => {
    // Provider override supported by model -> inherits provider override
    assert.deepEqual(
      describeModelInheritedDefault({
        provider: "antigravity",
        model: HYDROGEN,
        overrides: { antigravity: "high" },
      }),
      { kind: "provider", effort: "high" },
    );

    // Provider override unsupported by model (`xhigh` not in HYDROGEN.efforts) -> falls back to model default
    assert.deepEqual(
      describeModelInheritedDefault({
        provider: "antigravity",
        model: HYDROGEN,
        overrides: { antigravity: "xhigh" },
      }),
      { kind: "model", effort: "medium" },
    );

    // No provider override, model has inherent default -> model default
    assert.deepEqual(
      describeModelInheritedDefault({
        provider: "antigravity",
        model: NEON,
        overrides: {},
      }),
      { kind: "model", effort: "medium" },
    );

    // No provider override and model has no known default (e.g. Claude) -> unspecified
    assert.deepEqual(
      describeModelInheritedDefault({
        provider: "claude",
        model: CLAUDE_OPUS,
        overrides: {},
      }),
      { kind: "unspecified", effort: null },
    );

    // Unsupported provider override on model with no inherent default -> unspecified
    assert.deepEqual(
      describeModelInheritedDefault({
        provider: "claude",
        model: CLAUDE_OPUS,
        overrides: { claude: "ultra" },
      }),
      { kind: "unspecified", effort: null },
    );
  });

  test("orphanOverrideProviders lists unique providers absent from live snapshots", () => {
    const overrides = {
      codex: "high" as const,
      "legacy/m1": "low" as const,
      "legacy/m2": "medium" as const,
      "antigravity/gemini-4-neon": "low" as const,
    };
    assert.deepEqual(orphanOverrideProviders(overrides, ["codex", "claude"]), ["legacy", "antigravity"]);
  });

  test("formatModelSettingsSummary formats custom effort count and visible model ratio in zh-CN and en", () => {
    withFallbackLocale("zh-CN", () => {
      assert.equal(formatModelSettingsSummary(0, 9, 9), "显示 9 / 9 个模型");
      assert.equal(formatModelSettingsSummary(2, 7, 9), "2 个自定义强度 · 显示 7 / 9 个模型");
      assert.equal(formatModelSettingsSummary(0, 0, 3), "显示 0 / 3 个模型");
    });
    withFallbackLocale("en", () => {
      assert.equal(formatModelSettingsSummary(0, 1, 1), "Showing 1 / 1 model");
      assert.equal(formatModelSettingsSummary(0, 4, 4), "Showing 4 / 4 models");
      assert.equal(formatModelSettingsSummary(1, 3, 4), "1 custom effort · Showing 3 / 4 models");
      assert.equal(formatModelSettingsSummary(2, 2, 4), "2 custom efforts · Showing 2 / 4 models");
    });
  });
});
