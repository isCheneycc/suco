import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ProviderSnapshot } from "@suco/protocol";
import {
  areAllCatalogModelsHidden,
  countVisibleModels,
  isModelHidden,
  parseHiddenModels,
  setModelHidden,
  shouldShowUnlistedCurrentModel,
  visibleModelsForProvider,
} from "./hiddenModels.ts";

const READY_STATUS: ProviderSnapshot["status"] = {
  state: "ready",
  version: "1.0.0",
  executable: "/usr/local/bin/cli",
  account: { label: null, plan: null, billing: "subscription" },
};

describe("hiddenModels store helpers", () => {
  test("parseHiddenModels keeps well-formed unique entries in order and ignores malformed values", () => {
    assert.deepEqual(parseHiddenModels(undefined), []);
    assert.deepEqual(parseHiddenModels("codex"), []);
    assert.deepEqual(
      parseHiddenModels([
        null,
        123,
        { provider: "codex", model: "" },
        { provider: "BAD PROVIDER", model: "gpt-5" },
        { provider: "codex", model: "gpt-5.1" },
        { provider: "codex", model: "gpt-5.1" },
        { provider: "antigravity", model: "gemini-3-flash" },
      ]),
      [
        { provider: "codex", model: "gpt-5.1" },
        { provider: "antigravity", model: "gemini-3-flash" },
      ],
    );
  });

  test("setModelHidden toggles by (provider, model) and preserves reference on no-op", () => {
    const empty: ReturnType<typeof parseHiddenModels> = [];
    assert.equal(setModelHidden(empty, "codex", "m1", false), empty);

    const hiddenOne = setModelHidden(empty, "codex", "m1", true);
    assert.deepEqual(hiddenOne, [{ provider: "codex", model: "m1" }]);
    assert.equal(isModelHidden(hiddenOne, "codex", "m1"), true);
    assert.equal(isModelHidden(hiddenOne, "claude", "m1"), false);
    assert.equal(setModelHidden(hiddenOne, "codex", "m1", true), hiddenOne);

    const hiddenTwo = setModelHidden(hiddenOne, "claude", "m1", true);
    assert.deepEqual(hiddenTwo, [
      { provider: "codex", model: "m1" },
      { provider: "claude", model: "m1" },
    ]);

    const restored = setModelHidden(hiddenTwo, "codex", "m1", false);
    assert.deepEqual(restored, [{ provider: "claude", model: "m1" }]);
  });

  test("visibleModelsForProvider and countVisibleModels filter only matching provider entries", () => {
    const models = [{ id: "m1" }, { id: "m2" }, { id: "m3" }];
    const hidden = [
      { provider: "codex", model: "m2" },
      { provider: "claude", model: "m1" },
    ];
    assert.deepEqual(
      visibleModelsForProvider(models, "codex", hidden).map((m) => m.id),
      ["m1", "m3"],
    );
    assert.equal(countVisibleModels(models, "codex", hidden), 2);
    assert.equal(countVisibleModels(models, "claude", hidden), 2);
    assert.equal(countVisibleModels(models, "antigravity", hidden), 3);
    assert.equal(countVisibleModels(null, "codex", hidden), 0);
  });

  test("areAllCatalogModelsHidden distinguishes empty catalogs from all-hidden catalogs", () => {
    const snaps = [
      {
        provider: "codex",
        status: READY_STATUS,
        models: [
          { id: "m1", label: "M1", efforts: [], defaultEffort: null, speeds: [], isDefault: true },
          { id: "m2", label: "M2", efforts: [], defaultEffort: null, speeds: [], isDefault: false },
        ],
        discoveryError: null,
      },
      {
        provider: "claude",
        status: { state: "not_installed" as const, message: "missing" },
        models: null,
        discoveryError: null,
      },
    ];

    assert.equal(areAllCatalogModelsHidden(snaps, []), false);

    const oneHidden = [{ provider: "codex", model: "m1" }];
    assert.equal(areAllCatalogModelsHidden(snaps, oneHidden), false);

    const allHidden = [
      { provider: "codex", model: "m1" },
      { provider: "codex", model: "m2" },
    ];
    assert.equal(areAllCatalogModelsHidden(snaps, allHidden), true);

    // No catalog models at all is not "all hidden".
    assert.equal(areAllCatalogModelsHidden([snaps[1]!], allHidden), false);
  });

  test("shouldShowUnlistedCurrentModel echoes only truly unlisted models, never user-hidden ones", () => {
    const catalog = [{ id: "m1" }, { id: "m2" }];
    // Active model is in catalog and visible -> already rendered in normal list (no extra row).
    assert.equal(
      shouldShowUnlistedCurrentModel({
        selection: { provider: "codex", model: "m1" },
        provider: "codex",
        catalogModels: catalog,
        hidden: [],
      }),
      false,
    );
    // Active model is in catalog and explicitly hidden -> must stay hidden from candidates (even when all are hidden).
    assert.equal(
      shouldShowUnlistedCurrentModel({
        selection: { provider: "codex", model: "m1" },
        provider: "codex",
        catalogModels: catalog,
        hidden: [
          { provider: "codex", model: "m1" },
          { provider: "codex", model: "m2" },
        ],
      }),
      false,
    );
    // Active model is genuinely absent from the provider's catalog and not hidden -> echo legacy fallback row.
    assert.equal(
      shouldShowUnlistedCurrentModel({
        selection: { provider: "codex", model: "retired-model" },
        provider: "codex",
        catalogModels: catalog,
        hidden: [{ provider: "codex", model: "m1" }],
      }),
      true,
    );
    // Explicitly hidden retired model is not echoed either.
    assert.equal(
      shouldShowUnlistedCurrentModel({
        selection: { provider: "codex", model: "retired-model" },
        provider: "codex",
        catalogModels: catalog,
        hidden: [{ provider: "codex", model: "retired-model" }],
      }),
      false,
    );
    // Different provider never echoes another provider's selection.
    assert.equal(
      shouldShowUnlistedCurrentModel({
        selection: { provider: "claude", model: "retired-model" },
        provider: "codex",
        catalogModels: catalog,
        hidden: [],
      }),
      false,
    );
  });
});
