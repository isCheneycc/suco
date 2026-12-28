import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelSelection } from "@suco/protocol";
import { resolveEffectiveTurnTarget } from "./skillDraft.ts";

test("R1-3 & R1-7: resolveEffectiveTurnTarget aligns ↑ recall sentTo and /side active side-chat model across menu and submit", () => {
  const agy: ModelSelection = {
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    effort: null,
    speed: null,
    ultracode: false,
  };
  const codex: ModelSelection = {
    provider: "codex",
    model: "gpt-6-luna",
    effort: null,
    speed: null,
    ultracode: false,
  };

  // Unchanged ↑ recall of a one-turn Codex message inside an Antigravity thread validates & sends against Codex
  const recalled = resolveEffectiveTurnTarget({
    own: agy,
    inMainThread: true,
    existingSideModel: null,
    explicitOverride: null,
    recalledSentTo: codex,
    isRecalledUnchanged: true,
    text: "$deploy now",
    modelTags: [],
    catalogEntry: () => undefined,
  });
  assert.deepEqual(recalled, { model: codex, override: codex, routedToSide: false });

  const explicit = { ...codex, effort: "low" as const };
  assert.deepEqual(
    resolveEffectiveTurnTarget({
      own: { ...codex, effort: "high" },
      inMainThread: true,
      explicitOverride: null,
      recalledSentTo: explicit,
      isRecalledUnchanged: true,
      text: "question",
      modelTags: [],
      catalogEntry: () => undefined,
    }).override,
    explicit,
  );
  // Once edited (no longer unchanged recall), recalledSentTo no longer applies
  const edited = resolveEffectiveTurnTarget({
    own: agy,
    inMainThread: true,
    existingSideModel: null,
    explicitOverride: null,
    recalledSentTo: codex,
    isRecalledUnchanged: false,
    text: "$deploy edited",
    modelTags: [],
    catalogEntry: () => undefined,
  });
  assert.deepEqual(edited, { model: agy, override: null, routedToSide: false });

  // `/side ...` in a main thread resolves to the existing active side chat's model when it differs from main
  const sideRouted = resolveEffectiveTurnTarget({
    own: agy,
    inMainThread: true,
    existingSideModel: codex,
    explicitOverride: null,
    recalledSentTo: null,
    isRecalledUnchanged: false,
    text: "/side $deploy check this",
    modelTags: [],
    catalogEntry: () => undefined,
  });
  assert.deepEqual(sideRouted, { model: codex, override: null, routedToSide: true });
});
