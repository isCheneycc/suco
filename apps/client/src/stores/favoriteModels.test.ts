import assert from "node:assert/strict";
import { test } from "node:test";
import { availableFavorites, isFavorite, parseFavorites, toggleFavorite } from "./favoriteModels.ts";

test("saved favorites keep only well-formed entries, once each, in order", () => {
  assert.deepEqual(
    parseFavorites([
      { provider: "codex", model: "gpt-6.2-sol" },
      { provider: "claude", model: "opus" },
      { provider: "codex", model: "gpt-6.2-sol" },
      { provider: "gemini", model: "gemini-4-pro" },
      { provider: "Bad Provider", model: "x" },
      { provider: "claude", model: "" },
      "opus",
      null,
    ]),
    [
      { provider: "codex", model: "gpt-6.2-sol" },
      { provider: "claude", model: "opus" },
      { provider: "gemini", model: "gemini-4-pro" },
    ],
  );
  assert.deepEqual(parseFavorites({ provider: "claude", model: "opus" }), []);
  assert.deepEqual(parseFavorites(undefined), []);
});

test("toggling adds at the end and removes only that provider's model", () => {
  let list = toggleFavorite([], "claude", "opus");
  list = toggleFavorite(list, "codex", "opus");
  assert.deepEqual(list, [
    { provider: "claude", model: "opus" },
    { provider: "codex", model: "opus" },
  ]);
  assert.ok(isFavorite(list, "codex", "opus"));
  list = toggleFavorite(list, "claude", "opus");
  assert.deepEqual(list, [{ provider: "codex", model: "opus" }]);
  assert.ok(!isFavorite(list, "claude", "opus"));
});

test("only listed models are offered, numbered 1–9 in order and none after", () => {
  const claude = Array.from({ length: 11 }, (_, i) => ({ id: `m${i}` }));
  const list = [
    { provider: "codex" as const, model: "gone" },
    ...claude.map((m) => ({ provider: "claude" as const, model: m.id })),
  ];
  const offered = availableFavorites(list, (p) => (p === "claude" ? claude : null));
  assert.equal(offered.length, 11);
  assert.equal(offered[0]!.model.id, "m0");
  assert.equal(offered[0]!.key, 1);
  assert.equal(offered[8]!.key, 9);
  assert.equal(offered[9]!.key, null);
  assert.ok(offered.every((o) => o.favorite.provider === "claude"));
});
