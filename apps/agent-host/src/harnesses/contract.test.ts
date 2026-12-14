import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelInfo } from "@suco/protocol";
import {
  lowestEffort,
  numberedImages,
  pickLightweightModel,
  type TurnAttachment,
  withFileAttachments,
} from "./contract.ts";

const image = (name: string): TurnAttachment => ({ kind: "image", name, mime: "image/png", path: `/data/${name}` });
const file = (name: string): TurnAttachment => ({ kind: "file", name, mime: "text/plain", path: `/data/${name}` });

test("images are numbered in the order attached, files left out of the count", () => {
  assert.deepEqual(
    numberedImages([image("a.png"), file("notes.txt"), image("b.png"), image("c.png")]).map((n) => n.label),
    ["Image 1 (a.png):", "Image 2 (b.png):", "Image 3 (c.png):"],
  );
});

test("with the first image removed, the ones after it move up: what was image 2 is image 1", () => {
  const numbered = numberedImages([image("b.png"), image("c.png")]);
  assert.deepEqual(
    numbered.map((n) => [n.label, n.image.path]),
    [
      ["Image 1 (b.png):", "/data/b.png"],
      ["Image 2 (c.png):", "/data/c.png"],
    ],
  );
  assert.deepEqual(numberedImages([file("notes.txt")]), []);
});

test("an image too large to go as one keeps its number among the images the user sees, as a file", () => {
  const large: TurnAttachment = { kind: "file", name: "big.png", mime: "image/png", path: "/data/big.png" };
  const sent = [large, image("small.png"), file("notes.txt")];
  assert.deepEqual(
    numberedImages(sent).map((n) => n.label),
    ["Image 2 (small.png):"],
  );
  assert.equal(
    withFileAttachments("看图一", sent),
    "看图一\n\nAttached files (read them from these paths):\n" +
      "- Image 1 (big.png, too large to attach as an image): /data/big.png\n- notes.txt: /data/notes.txt",
  );
});

const model = (id: string, label: string, efforts: ModelInfo["efforts"] = ["low", "medium", "high"]): ModelInfo => ({
  id,
  label,
  efforts,
  defaultEffort: efforts[0] ?? null,
  speeds: [],
  isDefault: false,
});

test("pickLightweightModel prefers lightweight model tokens and falls back to the last model", () => {
  assert.equal(pickLightweightModel([]), null);
  assert.equal(
    pickLightweightModel([model("gpt-6.2-sol", "GPT-6.2 Sol"), model("gpt-6-luna", "GPT-6 Luna")])?.id,
    "gpt-6-luna",
  );
  assert.equal(
    pickLightweightModel([
      model("gemini-4-neon", "Gemini 4 Neon"),
      model("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
      model("gemini-4-carbon", "Gemini 4 Carbon"),
    ])?.id,
    "gemini-4-hydrogen",
  );
  assert.equal(
    pickLightweightModel([model("claude-opus-5-5", "Opus 5.5"), model("claude-haiku-4-5", "Haiku 4.5")])?.id,
    "claude-haiku-4-5",
  );
  assert.equal(
    pickLightweightModel([model("gpt-6-minimal-test", "Minimal Test"), model("gpt-5-mini", "GPT-5 Mini")])?.id,
    "gpt-5-mini",
    "does not confuse 'minimal' with 'mini'",
  );
  assert.equal(
    pickLightweightModel([model("flagship-pro", "Flagship Pro"), model("standard-base", "Standard Base")])?.id,
    "standard-base",
    "falls back to last model when no lightweight token matches",
  );
});

test("lowestEffort picks the lowest supported effort level or null when unsupported", () => {
  assert.equal(lowestEffort(undefined), null);
  assert.equal(lowestEffort(model("orch", "Orchestrator", [])), null);
  assert.equal(lowestEffort(model("m1", "M1", ["high", "medium", "low"])), "low");
  assert.equal(lowestEffort(model("m2", "M2", ["xhigh", "high", "medium"])), "medium");
  assert.equal(lowestEffort(model("m3", "M3", ["max"])), "max");
});
