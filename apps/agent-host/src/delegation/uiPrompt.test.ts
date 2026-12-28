import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { scanMarkdownFences, UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE } from "@suco/shared";
import { renderMermaid } from "../mermaid/engine.ts";
import { estimateTokens } from "../sessions/handoff.ts";
import {
  buildGenUiInstructions,
  buildGenUiReferenceToolDescription,
  buildGenUiReferenceTopicDescription,
  GENUI_REFERENCE_TOPICS,
  genUiReferenceTopics,
  getGenUiReference,
  OPENUI_REFERENCE_TOPICS,
  type GenUiReferenceTopic,
} from "./uiPrompt.ts";

function extractFences(markdown: string, language: string): string[] {
  const blocks: string[] = [];
  for (const seg of scanMarkdownFences(markdown)) {
    if (seg.kind === "fence" && seg.language?.toLowerCase() === language) {
      blocks.push(seg.body.join("\n"));
    }
  }
  return blocks;
}

describe("Generative UI prompt & reference documentation (OpenUI + standalone Mermaid)", () => {
  test("emits independent Mermaid + OpenUI guidance without legacy suco-ui and ignores SUCO_GENUI_ENGINE=v1", () => {
    const defaultText = buildGenUiInstructions();
    assert.ok(defaultText.includes("```openui"));
    assert.ok(defaultText.includes("```mermaid"));
    assert.equal(defaultText.includes("suco-ui"), false);
    assert.match(defaultText, /declining Intelligent UI omits `openui` while still allowing `mermaid`/i);
    assert.match(defaultText, /plain text or no-diagram requests omit `mermaid`/i);
    assert.ok(defaultText.includes("SubmitButton"));
    assert.ok(defaultText.includes("FileRef"));
    assert.ok(defaultText.includes("publish_artifact"));
    assert.ok(defaultText.includes(`max ${UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE}/msg`));
    assert.ok(
      estimateTokens(defaultText) <= 500,
      `default instructions exceed 500 tokens: ${estimateTokens(defaultText)}`,
    );

    assert.deepEqual(GENUI_REFERENCE_TOPICS, OPENUI_REFERENCE_TOPICS);
    assert.deepEqual(genUiReferenceTopics(), OPENUI_REFERENCE_TOPICS);
    assert.equal((genUiReferenceTopics() as readonly string[]).includes("flowchart"), false);
    assert.equal(getGenUiReference(), getGenUiReference("overview"));
    assert.ok(getGenUiReference("overview").includes("```openui"));
    assert.equal(getGenUiReference("overview").includes("suco-ui"), false);
    assert.ok(getGenUiReference("canvas").includes("Svg("));
    assert.throws(() => getGenUiReference("flowchart" as GenUiReferenceTopic), /Unsupported suco_ui_reference topic/);

    assert.ok(buildGenUiReferenceToolDescription().includes("`openui`"));
    assert.equal(buildGenUiReferenceToolDescription().includes("suco-ui"), false);
    assert.equal(/\bflowchart/i.test(buildGenUiReferenceToolDescription()), false);
    assert.equal(buildGenUiReferenceTopicDescription().includes("flowchart"), false);

    // Setting SUCO_GENUI_ENGINE=v1 must no longer re-enable legacy suco-ui prompts or references.
    const prev = process.env.SUCO_GENUI_ENGINE;
    try {
      process.env.SUCO_GENUI_ENGINE = "v1";
      assert.equal(buildGenUiInstructions(), defaultText);
      assert.deepEqual(genUiReferenceTopics(), OPENUI_REFERENCE_TOPICS);
      assert.equal(getGenUiReference("overview"), getGenUiReference());
      assert.equal(buildGenUiReferenceToolDescription().includes("suco-ui"), false);
      assert.throws(() => getGenUiReference("flowchart" as GenUiReferenceTopic), /Unsupported suco_ui_reference topic/);
    } finally {
      if (prev === undefined) delete process.env.SUCO_GENUI_ENGINE;
      else process.env.SUCO_GENUI_ENGINE = prev;
    }
  });

  test("the Mermaid example renders through the production engine independently of OpenUI", async () => {
    const instructions = buildGenUiInstructions();
    assert.match(instructions, /sequenceDiagram/);
    const examples = extractFences(instructions, "mermaid");
    assert.ok(examples.length > 0);
    for (const source of examples) {
      const result = await renderMermaid({ source, theme: "light" });
      assert.equal(result.ok, true);
      assert.match(result.svg, /^<svg/);
    }
    assert.equal(extractFences(instructions, "suco-ui").length, 0);
  });

  test("every active reference topic returns substantive OpenUI documentation without legacy suco-ui", () => {
    for (const topic of genUiReferenceTopics()) {
      const ref = getGenUiReference(topic);
      assert.ok(ref.length > 200, `topic ${topic} should have substantive reference text`);
      assert.equal(ref.includes("suco-ui"), false, `topic ${topic} must not mention legacy suco-ui`);
      assert.equal(extractFences(ref, "suco-ui").length, 0, `topic ${topic} must not contain suco-ui fences`);
    }
  });
});
