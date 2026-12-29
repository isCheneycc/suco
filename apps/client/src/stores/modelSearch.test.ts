import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderId } from "@suco/protocol";
import { type SearchableModel, searchModels } from "./modelSearch.ts";

function model(
  provider: ProviderId,
  providerName: string,
  id: string,
  label: string,
): SearchableModel<{ key: string; label: string; provider: ProviderId }> {
  const key = `model:${provider}:${id}`;
  return { item: { key, label, provider }, provider, providerName, label, id, key };
}

function grokBuildCatalog() {
  return [
    model("grok", "Grok Build", "auto", "Auto"),
    model("grok", "Grok Build", "grok-4.7", "Grok 4.7"),
    model("grok", "Grok Build", "grok-4.6", "Grok 4.6"),
    model("grok", "Grok Build", "composer-2.5", "Composer 2.5"),
    model("grok", "Grok Build", "claude-opus-5.6", "Claude Opus 5.6"),
    model("grok", "Grok Build", "claude-opus-5.5", "Claude Opus 5.5"),
    model("grok", "Grok Build", "claude-sonnet-4.7", "Claude Sonnet 4.7"),
    model("grok", "Grok Build", "gpt-5.5", "GPT-5.5"),
    model("grok", "Grok Build", "gpt-5.4", "GPT-5.4"),
    model("grok", "Grok Build", "gpt-5.2", "GPT-5.2"),
    model("grok", "Grok Build", "gpt-5.1", "GPT-5.1"),
    model("grok", "Grok Build", "kimi-k3", "Kimi K3"),
    model("grok", "Grok Build", "glm-5.2", "GLM 5.2"),
    model("grok", "Grok Build", "glm-5.3", "GLM 5.3"),
    ...Array.from({ length: 46 }, (_, i) =>
      model("grok", "Grok Build", `extra-${i}`, `M${String(i).padStart(2, "0")}`),
    ),
  ];
}

function multiProviderCatalog() {
  return [
    model("codex", "Codex", "gpt-6.3-astra", "GPT-6.3-Astra"),
    model("codex", "Codex", "gpt-6.1-terra", "GPT-6.1 Terra"),
    model("codex", "Codex", "gpt-6.1-sol", "GPT-6.1-Sol"),
    model("codex", "Codex", "gpt-5.3-codex", "GPT-5.3-Codex"),
    model("antigravity", "Antigravity", "gemini-neon", "Gemini Neon"),
    model("antigravity", "Antigravity", "gemini-carbon", "Gemini Carbon"),
    model("antigravity", "Antigravity", "gemini-helium", "Gemini Helium"),
    model("antigravity", "Antigravity", "gemini-argon", "Gemini Argon"),
    ...grokBuildCatalog(),
  ];
}

test("searching grok on a 60-model Grok Build catalog returns only Grok models and suppresses partial provider noise", () => {
  const catalog = multiProviderCatalog();
  // Even when `Grok Build / Auto` is starred, it must not appear ahead of or alongside `Grok 4.7` / `Grok 4.6`.
  const result = searchModels(catalog, "grok", {
    favorites: [{ provider: "grok", model: "auto" }],
    limit: 50,
  });
  assert.deepEqual(
    result.items.map((m) => m.label),
    ["Grok 4.7", "Grok 4.6"],
  );
  assert.equal(result.truncated, false);

  // Favoriting `Grok 4.6` puts it ahead of `Grok 4.7` within the same `prefix` tier.
  const favGrok = searchModels(catalog, "grok", {
    favorites: [{ provider: "grok", model: "grok-4.6" }],
    limit: 50,
  });
  assert.deepEqual(
    favGrok.items.map((m) => m.label),
    ["Grok 4.6", "Grok 4.7"],
  );
});

test("partial provider queries supplement up to 3 models when no strong model matches, while full provider names browse the catalog in order", () => {
  const catalog = multiProviderCatalog();

  // `grokb` has no strong model-name match: previews top 3 Grok Build models in favorite + catalog order (not shortest-name order).
  const partial = searchModels(catalog, "grokb", {
    favorites: [{ provider: "grok", model: "claude-opus-5.6" }],
    limit: 50,
  });
  assert.deepEqual(
    partial.items.map((m) => m.label),
    ["Claude Opus 5.6", "Auto", "Grok 4.7"],
  );
  assert.equal(partial.truncated, false);

  // `anti` previews top 3 Antigravity models in catalog order.
  const anti = searchModels(catalog, "anti", { limit: 50 });
  assert.deepEqual(
    anti.items.map((m) => m.label),
    ["Gemini Neon", "Gemini Carbon", "Gemini Helium"],
  );
  assert.equal(anti.truncated, false);

  // Full provider display name (`grokbuild` or `grok build`) shows favorites first, then exact catalog order up to limit.
  for (const query of ["grokbuild", "grok build"]) {
    const full = searchModels(catalog, query, {
      favorites: [{ provider: "grok", model: "claude-opus-5.6" }],
      limit: 50,
    });
    assert.equal(full.items.length, 50);
    assert.equal(full.truncated, true);
    assert.deepEqual(
      full.items.slice(0, 6).map((m) => m.label),
      ["Claude Opus 5.6", "Auto", "Grok 4.7", "Grok 4.6", "Composer 2.5", "Claude Opus 5.5"],
    );
  }

  // Full provider display name ignores spaces and Unicode whitespace (e.g. `Anti Gravity` matches `Antigravity`).
  for (const query of ["Antigravity", "Anti Gravity", "anti  gravity", "ANTI\u3000GRAVITY"]) {
    assert.deepEqual(
      searchModels(catalog, query, { limit: 50 }).items.map((m) => m.label),
      ["Gemini Neon", "Gemini Carbon", "Gemini Helium", "Gemini Argon"],
      query,
    );
  }

  // Full provider name `codex` ranks the model-name match `GPT-5.3-Codex` first and keeps the other Codex models below it.
  const codex = searchModels(catalog, "codex", {
    favorites: [{ provider: "codex", model: "gpt-6.1-terra" }],
    limit: 50,
  });
  assert.deepEqual(
    codex.items.map((m) => m.label),
    ["GPT-5.3-Codex", "GPT-6.1 Terra", "GPT-6.3-Astra", "GPT-6.1-Sol"],
  );
});

test("compact space-free model queries preserve word boundaries and never split partial providers on numeric versions", () => {
  const catalog = multiProviderCatalog();

  // `grok4.7` is a compact exact match on `Grok 4.7` and must not pull in `Claude Sonnet 4.7`.
  assert.deepEqual(
    searchModels(catalog, "grok4.7", { limit: 50 }).items.map((m) => m.label),
    ["Grok 4.7"],
  );
  // `grok4` is a compact prefix on Grok 4.x models only.
  assert.deepEqual(
    searchModels(catalog, "grok4", { limit: 50 }).items.map((m) => m.label),
    ["Grok 4.7", "Grok 4.6"],
  );
  // `opus5.6` preserves the original word-start boundary on `Claude Opus 5.6` (`wordPrefix` > `substring`).
  const opusCatalog = [
    model("grok", "Grok Build", "x", "Xopus5.6"),
    model("grok", "Grok Build", "claude-opus-5.6", "Claude Opus 5.6"),
  ];
  assert.deepEqual(
    searchModels(opusCatalog, "opus5.6", { limit: 50 }).items.map((m) => m.label),
    ["Claude Opus 5.6", "Xopus5.6"],
  );
  // `gpt-6.1terra` is a compact exact match on `GPT-6.1 Terra`.
  assert.deepEqual(
    searchModels(catalog, "gpt-6.1terra", { limit: 50 }).items.map((m) => m.label),
    ["GPT-6.1 Terra"],
  );
  // `grok47` falls back to subsequence on `Grok 4.7` without splitting into `Grok` + `47`.
  assert.deepEqual(
    searchModels(catalog, "grok47", { limit: 50 }).items.map((m) => m.label),
    ["Grok 4.7"],
  );
  // Unicode whitespace (NBSP, full-width space, tab) preserves word boundaries and matches normal-space queries.
  for (const sep of ["\u00A0", "\u3000", "\t"]) {
    const unicodeSpaceCatalog = [
      model("grok", "Grok Build", "x", "Xopus5.6"),
      model("grok", "Grok Build", "claude-opus-5.6", `Claude${sep}Opus 5.6`),
    ];
    assert.deepEqual(
      searchModels(unicodeSpaceCatalog, "opus5.6", { limit: 50 }).items.map((m) => m.key),
      ["model:grok:claude-opus-5.6", "model:grok:x"],
    );
    assert.deepEqual(
      searchModels(unicodeSpaceCatalog, "claude opus 5.6", { limit: 50 }).items.map((m) => m.key),
      ["model:grok:claude-opus-5.6"],
    );
  }
  // Erroneous internal space does not collapse into `grok`.
  assert.deepEqual(searchModels(catalog, "g rok", { limit: 50 }).items, []);
});

test("bounded cross-field matching supports provider+model disambiguation while rejecting file paths and noisy spans", () => {
  const catalog = multiProviderCatalog();

  // Partial first-word provider + non-numeric model part works with or without separators.
  for (const query of ["grokopus", "grok-opus", "grok:opus", "grok opus"]) {
    assert.deepEqual(
      searchModels(catalog, query, { limit: 50 }).items.map((m) => m.label),
      ["Claude Opus 5.6", "Claude Opus 5.5"],
    );
  }
  assert.deepEqual(
    searchModels(catalog, "grok claude", { limit: 50 }).items.map((m) => m.label),
    ["Claude Opus 5.6", "Claude Opus 5.5", "Claude Sonnet 4.7"],
  );

  // Full provider names allow numeric model parts (`codex6.3`, `grokbuild5.5`).
  assert.deepEqual(
    searchModels(catalog, "codex6.3", { limit: 50 }).items.map((m) => m.label),
    ["GPT-6.3-Astra"],
  );
  assert.deepEqual(
    searchModels(catalog, "grokbuild5.5", { limit: 50 }).items.map((m) => m.label),
    ["GPT-5.5", "Claude Opus 5.5"],
  );
  assert.deepEqual(
    searchModels(catalog, "codexgpt", { limit: 50 }).items.map((m) => m.label),
    ["GPT-6.1-Sol", "GPT-6.3-Astra", "GPT-6.1 Terra", "GPT-5.3-Codex"],
  );

  // Short queries `c` and `g` prioritize actual model names and suppress partial-provider noise.
  const cTop = searchModels(catalog, "c", { limit: 50 }).items.map((m) => m.label);
  assert.deepEqual(cTop.slice(0, 4), ["Composer 2.5", "Claude Opus 5.6", "Claude Opus 5.5", "Claude Sonnet 4.7"]);
  assert.ok(!cTop.includes("GPT-6.1-Sol"), "Codex provider prefix must not pollute `@c`");
  assert.ok(!searchModels(catalog, "g", { limit: 50 }).items.some((m) => m.label === "Auto"));

  // File-path, extension, and separator-prefixed dot/slash queries never match models via cross-field stripping.
  for (const fileQuery of [
    "grok/",
    "grok/adapter.ts",
    "grok.ts",
    "grok-.7",
    "grok:.7",
    "grok-.",
    "codex/skills.ts",
    "codex.json",
  ]) {
    assert.deepEqual(searchModels(catalog, fileQuery, { limit: 50 }).items, [], fileQuery);
  }

  // Noisy cross-field subsequence (`Antigravity` g + `Pro` p) is eliminated.
  const gpCatalog = [model("antigravity", "Antigravity", "pro", "Pro"), model("codex", "Codex", "gpt", "GPT")];
  assert.deepEqual(
    searchModels(gpCatalog, "gp", { favorites: [{ provider: "antigravity", model: "pro" }], limit: 50 }).items.map(
      (m) => m.key,
    ),
    ["model:codex:gpt"],
  );
});

test("prefix strictly outranks wordPrefix even when wordPrefix is favorited, and matchId supports exact and contiguous IDs only", () => {
  const models = [
    model("grok", "Grok Build", "a-grok", "A Grok"),
    model("grok", "Grok Build", "grok-preview", "Grok 4.7 Preview"),
  ];
  assert.deepEqual(
    searchModels(models, "grok", { favorites: [{ provider: "grok", model: "a-grok" }], limit: 50 }).items.map(
      (m) => m.label,
    ),
    ["Grok 4.7 Preview", "A Grok"],
  );

  const idCatalog = [
    model("codex", "Codex", "gpt-6.2-sol", "Sol"),
    model("codex", "Codex", "gpt-6.2-sol-fast", "Sol Fast"),
    model("codex", "Codex", "alpha-g-beta-p-gamma-t", "Unrelated"),
  ];
  assert.deepEqual(
    searchModels(idCatalog, "gpt-6.2-sol", { limit: 12, matchId: true }).items.map((m) => m.label),
    ["Sol", "Sol Fast"],
  );
  // Scattered ID subsequences are rejected when `matchId` is enabled.
  assert.deepEqual(
    searchModels(idCatalog, "gpt", { limit: 12, matchId: true }).items.map((m) => m.label),
    ["Sol", "Sol Fast"],
  );
  // Non-positive limits return empty results and report truncation only when eligible matches exist.
  assert.deepEqual(searchModels(idCatalog, "sol", { limit: 0 }), { items: [], truncated: true });
  assert.deepEqual(searchModels(idCatalog, "sol", { limit: -1 }), { items: [], truncated: true });
  assert.deepEqual(searchModels(idCatalog, "zzz", { limit: 0 }), { items: [], truncated: false });
});
