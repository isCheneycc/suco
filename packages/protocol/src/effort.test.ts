import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  effortOverrideKey,
  parseEffortOverrideKey,
  resolveEffectiveDefaultEffort,
  resolveExecutionEffort,
  resolveInherentDefaultEffort,
  UnsupportedEffortError,
} from "./effort.ts";

describe("effort override keys", () => {
  test("parses provider and provider/model keys (splitting on first slash)", () => {
    assert.deepEqual(parseEffortOverrideKey("codex"), { provider: "codex", model: null });
    assert.deepEqual(parseEffortOverrideKey("antigravity/gemini-4-neon"), {
      provider: "antigravity",
      model: "gemini-4-neon",
    });
    assert.deepEqual(parseEffortOverrideKey("openrouter/anthropic/claude-opus-5-5"), {
      provider: "openrouter",
      model: "anthropic/claude-opus-5-5",
    });
    assert.equal(effortOverrideKey("codex"), "codex");
    assert.equal(effortOverrideKey("codex", "gpt-6.3-astra"), "codex/gpt-6.3-astra");
  });

  test("rejects malformed keys", () => {
    assert.equal(parseEffortOverrideKey(""), null);
    assert.equal(parseEffortOverrideKey("Codex"), null);
    assert.equal(parseEffortOverrideKey("/gemini-4-neon"), null);
    assert.equal(parseEffortOverrideKey("codex/"), null);
    assert.equal(parseEffortOverrideKey("bad provider/model"), null);
    assert.equal(parseEffortOverrideKey(`codex/${"a".repeat(201)}`), null);
  });
});

describe("resolveInherentDefaultEffort", () => {
  test("prefers provider default over known default and validates against efforts", () => {
    assert.deepEqual(resolveInherentDefaultEffort(["low", "medium", "high"], "high", "medium"), {
      effort: "high",
      source: "provider_default",
    });
    assert.deepEqual(resolveInherentDefaultEffort(["low", "medium", "high"], null, "medium"), {
      effort: "medium",
      source: "known_default",
    });
    assert.deepEqual(resolveInherentDefaultEffort(["low", "medium", "high"], "xhigh", "medium"), {
      effort: "medium",
      source: "known_default",
    });
    assert.deepEqual(resolveInherentDefaultEffort(["low", "medium"], "xhigh", "high"), {
      effort: null,
      source: null,
    });
    assert.deepEqual(resolveInherentDefaultEffort([], "medium", "medium"), {
      effort: null,
      source: null,
    });
  });
});

describe("resolveEffectiveDefaultEffort", () => {
  const efforts = ["low", "medium", "high", "xhigh"] as const;

  test("follows priority: model override > resolvedModel override > provider override > provider default > known default > unspecified", () => {
    const base = {
      provider: "claude" as const,
      model: "default",
      resolvedModel: "claude-opus-5-5",
      efforts: ["low", "medium", "high", "max"] as const,
      defaultEffort: null,
      defaultEffortSource: null,
    };

    assert.deepEqual(
      resolveEffectiveDefaultEffort({
        ...base,
        overrides: {
          "claude/default": "max",
          "claude/claude-opus-5-5": "high",
          claude: "low",
        },
      }),
      { effort: "max", source: "override_model" },
    );

    assert.deepEqual(
      resolveEffectiveDefaultEffort({
        ...base,
        overrides: {
          "claude/claude-opus-5-5": "high",
          claude: "low",
        },
      }),
      { effort: "high", source: "override_model" },
    );

    assert.deepEqual(
      resolveEffectiveDefaultEffort({
        ...base,
        overrides: { claude: "low" },
      }),
      { effort: "low", source: "override_provider" },
    );

    assert.deepEqual(
      resolveEffectiveDefaultEffort({
        provider: "codex",
        model: "gpt-6.3-astra",
        efforts,
        defaultEffort: "medium",
        defaultEffortSource: "provider_default",
        overrides: {},
      }),
      { effort: "medium", source: "provider_default" },
    );

    assert.deepEqual(
      resolveEffectiveDefaultEffort({
        provider: "antigravity",
        model: "gemini-4-neon",
        efforts,
        defaultEffort: "medium",
        defaultEffortSource: "known_default",
        overrides: {},
      }),
      { effort: "medium", source: "known_default" },
    );

    assert.deepEqual(resolveEffectiveDefaultEffort({ ...base, overrides: {} }), {
      effort: null,
      source: "unspecified",
    });
  });

  test("skips automatic candidates unsupported by the model and falls through", () => {
    assert.deepEqual(
      resolveEffectiveDefaultEffort({
        provider: "antigravity",
        model: "gemini-4-carbon",
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        defaultEffortSource: "known_default",
        overrides: {
          "antigravity/gemini-4-carbon": "ultra",
          antigravity: "xhigh",
        },
      }),
      { effort: "medium", source: "known_default" },
    );

    assert.deepEqual(
      resolveEffectiveDefaultEffort({
        provider: "antigravity",
        model: "gemini-4-carbon",
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
        defaultEffortSource: "known_default",
        overrides: {
          "antigravity/gemini-4-carbon": "ultra",
          antigravity: "high",
        },
      }),
      { effort: "high", source: "override_provider" },
    );

    assert.deepEqual(
      resolveEffectiveDefaultEffort({
        provider: "antigravity",
        model: "gemini-pro-orchestrator",
        efforts: [],
        defaultEffort: null,
        defaultEffortSource: null,
        overrides: { antigravity: "high", "antigravity/gemini-pro-orchestrator": "high" },
      }),
      { effort: null, source: "unspecified" },
    );
  });
});

describe("resolveExecutionEffort", () => {
  test("explicit effort throws UnsupportedEffortError when unsupported on a known model (never downgrades)", () => {
    assert.throws(
      () =>
        resolveExecutionEffort({
          explicit: "ultra",
          modelKnown: true,
          provider: "antigravity",
          model: "gemini-4-carbon",
          efforts: ["low", "medium", "high"],
          defaultEffort: "medium",
          defaultEffortSource: "known_default",
          overrides: { antigravity: "high" },
        }),
      (error: unknown) => {
        assert.ok(error instanceof UnsupportedEffortError);
        assert.equal(error.model, "gemini-4-carbon");
        assert.equal(error.effort, "ultra");
        assert.deepEqual(error.supportedEfforts, ["low", "medium", "high"]);
        assert.match(error.message, /gemini-4-carbon has no effort ultra; efforts: low, medium, high/);
        return true;
      },
    );
  });

  test("explicit effort on an unknown model passes through to the provider", () => {
    assert.deepEqual(
      resolveExecutionEffort({
        explicit: "max",
        modelKnown: false,
        provider: "claude",
        model: "claude-opus-5-5-20261201",
        efforts: [],
        defaultEffort: null,
        defaultEffortSource: null,
        overrides: { claude: "low" },
      }),
      { effort: "max", source: "explicit" },
    );
  });

  test("explicit supported effort overrides all configured defaults", () => {
    assert.deepEqual(
      resolveExecutionEffort({
        explicit: "low",
        modelKnown: true,
        provider: "codex",
        model: "gpt-6.3-astra",
        efforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
        defaultEffortSource: "provider_default",
        overrides: { "codex/gpt-6.3-astra": "xhigh" },
      }),
      { effort: "low", source: "explicit" },
    );
  });

  test("automatic effort on unknown model applies configured overrides instead of filtering against empty efforts", () => {
    assert.deepEqual(
      resolveExecutionEffort({
        explicit: null,
        modelKnown: false,
        provider: "claude",
        model: "claude-opus-5-5-20261201",
        efforts: [],
        defaultEffort: null,
        defaultEffortSource: null,
        overrides: { claude: "high" },
      }),
      { effort: "high", source: "override_provider" },
    );
  });
});
