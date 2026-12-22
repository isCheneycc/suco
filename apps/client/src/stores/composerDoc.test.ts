import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { NativeCommand } from "@suco/protocol";
import { appendComposerDoc, inView, prepareDocForPop, prepareDocForStash } from "./composerDoc.ts";
import { type DocNode, type MarkdownCodec, messageText, tagNode } from "./composerText.ts";
import { reconcileDraftSkills } from "../features/session/skillDraft.ts";

/** Minimal round-trip codec for unit testing view conversions without NSH runtime. */
const fakeCodec: MarkdownCodec = {
  serialize: (doc) =>
    (doc.content ?? [])
      .map((p) => (p.content ?? []).map((n) => (n.type === "text" ? (n.text ?? "") : "")).join(""))
      .join("\n"),
  parse: (md) => ({
    type: "doc",
    content: md
      .split("\n")
      .map((line) => (line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" })),
  }),
};

const paragraph = (text: string): DocNode => ({
  type: "paragraph",
  content: text ? [{ type: "text", text }] : [],
});

describe("composerDoc", () => {
  test("appendComposerDoc appends incoming blocks after existing target content and handles empty targets or pure-attachment stashes", () => {
    const existing: DocNode = { type: "doc", content: [paragraph("Line A")] };
    const incoming = { source: true, json: { type: "doc", content: [paragraph("Line B")] } };

    const merged = appendComposerDoc(existing, incoming, true, fakeCodec);
    assert.equal(messageText(merged), "Line A\nLine B");

    // Empty target receives incoming directly with no blank leading line.
    const intoEmpty = appendComposerDoc({ type: "doc", content: [paragraph("")] }, incoming, true, fakeCodec);
    assert.equal(messageText(intoEmpty), "Line B");

    // Empty/pure-attachment incoming leaves target untouched.
    const pureAttachment = { source: true, json: { type: "doc", content: [paragraph("")] } };
    const untouched = appendComposerDoc(existing, pureAttachment, true, fakeCodec);
    assert.deepEqual(untouched, existing);
  });

  test("inView and appendComposerDoc convert between formatted and source modes while preserving inline tags", () => {
    const skill = tagNode({
      kind: "skill",
      text: "$review",
      label: "review",
      detail: "Code review",
      skillName: "review",
      skillSource: "repo",
      skillIdentity: "file:0123456789abcdef",
    });
    const formatted = {
      source: false,
      json: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Run " }, skill] }],
      },
    };
    const asSource = inView(formatted, true, fakeCodec);
    assert.equal(messageText(asSource), "Run $review");
    assert.equal(
      asSource.content?.[0]?.content?.some((n) => n.type === "tag" && n.attrs?.kind === "skill"),
      true,
    );

    const appended = appendComposerDoc({ type: "doc", content: [paragraph("Existing")] }, formatted, true, fakeCodec);
    assert.equal(messageText(appended), "Existing\nRun $review");
  });

  test("prepareDocForStash & prepareDocForPop preserve skill workspace provenance, strip clipboardRef, and mark model tags restored", () => {
    const weakSkill: DocNode = {
      type: "tag",
      attrs: {
        kind: "skill",
        text: "$deploy",
        label: "deploy",
        detail: "Deploy app",
        skillName: "deploy",
        skillSource: "user",
        skillIdentity: "native:abcdef0123456789",
        clipboardRef: "ephemeral-ref-1",
      },
    };
    const modelTag: DocNode = {
      type: "tag",
      attrs: {
        kind: "model",
        text: "@Claude{suco-model-reply:claude/sonnet}",
        label: "Sonnet",
        detail: "Claude",
        clipboardRef: "ephemeral-ref-2",
      },
    };
    const doc: DocNode = {
      type: "doc",
      content: [{ type: "paragraph", content: [weakSkill, { type: "text", text: " " }, modelTag] }],
    };

    const stashed = prepareDocForStash(doc, "thread:a:ws-a:p-a");
    const stashedSkill = stashed.content?.[0]?.content?.[0];
    assert.equal(stashedSkill?.attrs?.clipboardRef, undefined);
    assert.equal(stashedSkill?.attrs?.skillWorkspace, "thread:a:ws-a:p-a");

    const popped = prepareDocForPop(stashed, "thread:a:ws-a:p-a");
    const poppedSkill = popped.content?.[0]?.content?.[0];
    const poppedModel = popped.content?.[0]?.content?.[2];
    assert.equal(poppedSkill?.attrs?.skillWorkspace, "thread:a:ws-a:p-a");
    assert.equal(poppedModel?.attrs?.restored, true);

    // Cross-workspace reconciliation: weak skill from ws-a must flag ambiguous_source in ws-b,
    // while resolving cleanly when popped back into ws-a.
    const commands: NativeCommand[] = [
      {
        kind: "skill",
        name: "deploy",
        description: "Deploy app",
        argumentHint: "",
        source: "user",
        identity: "native:abcdef0123456789",
      },
    ];
    const resolutions = [{ status: "resolved" as const, command: commands[0]! }];
    const sameWs = reconcileDraftSkills(popped, {
      provider: "claude",
      sameWorkspace: true,
      workspaceKey: "thread:a:ws-a:p-a",
      resolutions,
      commands,
    });
    assert.equal(sameWs.issues.length, 0);

    const otherWs = reconcileDraftSkills(popped, {
      provider: "claude",
      sameWorkspace: true,
      workspaceKey: "thread:b:ws-b:p-b",
      resolutions,
      commands,
    });
    assert.deepEqual(otherWs.issues, [{ index: 0, name: "deploy", kind: "ambiguous_source" }]);
  });
});
