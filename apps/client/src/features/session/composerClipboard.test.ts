import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createTagClipboard, inlineSkillPaste, plainTagFallback } from "./composerClipboard.ts";
import { countSkillTags, type DocNode, serializeMessage, TAG_NODE, tagNode } from "../../stores/composerText.ts";
import { resolveEffectiveTurnTarget, skillSessionTarget } from "./skillDraft.ts";

const fileA = `file:${"a".repeat(32)}`;
const fileB = `file:${"b".repeat(32)}`;
const html = '<span data-suco-tag="1"></span>';
const deploy = tagNode({
  kind: "skill",
  label: "deploy",
  text: "$deploy",
  detail: "Demo A",
  skillName: "deploy",
  skillSource: "repo",
  skillIdentity: fileA,
});
const link = tagNode({
  kind: "skill",
  label: "deploy",
  text: "$deploy",
  detail: "Link A",
  skillName: "deploy",
  skillSource: "project",
  skillIdentity: fileA,
});
const acp = tagNode({
  kind: "skill",
  label: "quick-note",
  text: "$quick-note",
  detail: "Quick note",
  skillName: "quick-note",
  skillSource: "project",
  skillIdentity: null,
});
const paragraph = (...content: DocNode[]) => ({ type: "paragraph", content });
const textNode = (text: string) => ({ type: "text", text });
const parsed = (node: DocNode, extra: Record<string, unknown> = {}) => {
  const { clipboardRef, kind, text, label } = node.attrs!;
  return { type: TAG_NODE, attrs: { clipboardRef, kind, text, label, ...extra } };
};
test("a cold paste retains the source file and workspace until a catalog can confirm it", () => {
  const clipboard = createTagClipboard(randomUUID);
  const copied = clipboard.bind(deploy, "A");
  const pasted = clipboard.restore({
    openStart: 1,
    openEnd: 1,
    content: [
      paragraph(
        textNode("请用 "),
        parsed(copied, {
          detail: "Demo B",
          skillIdentity: fileB,
          skillWorkspace: "B",
          skillName: "other",
          skillSource: "project",
        }),
        textNode(" Review the layout."),
      ),
    ],
  });
  const doc = { type: "doc", content: pasted.content };
  const message = serializeMessage(doc);
  assert.equal(message.text, "请用 $deploy Review the layout.");
  assert.equal(message.skills[0]?.identity, fileA);
  assert.equal(message.skills[0]?.description, "Demo A");
  assert.equal(pasted.content?.[0]?.content?.[1]?.attrs?.skillWorkspace, "A");
  assert.equal(plainTagFallback(pasted, { html, text: message.text }), null);
  assert.deepEqual(serializeMessage(doc, undefined, "B"), message);
});

test("identity-less ACP selections stay local through repeated copies and never adopt a disk identity", () => {
  const clipboard = createTagClipboard(randomUUID);
  const original = clipboard.bind(acp, "A");
  const pasted = clipboard.restore({
    content: [
      paragraph(parsed(original, { skillIdentity: fileB }), parsed(clipboard.bind(link, "A")), textNode(" 检查")),
    ],
  });
  const message = serializeMessage({ type: "doc", content: pasted.content });
  assert.equal(message.text, "$quick-note $deploy 检查");
  assert.equal(message.skills[0]?.identity, undefined);
  assert.equal(message.skills[1]?.identity, fileA);

  const first = pasted.content![0]!.content![0]!;
  const second = clipboard.restore({ content: [parsed(clipboard.bind(first, "B"))] }).content![0]!;
  for (const node of [first, second]) {
    const doc = { type: "doc", content: [paragraph(node)] };
    for (const key of ["A", "B"]) {
      const sent = serializeMessage(doc, undefined, key);
      assert.equal(sent.text, "$quick-note");
      assert.deepEqual(sent.skills, []);
    }
  }
});

test("reject altered fields, expired references and conflicting HTML using the entire plain text flavor", () => {
  const clipboard = createTagClipboard(randomUUID);
  const original = clipboard.bind(deploy, "A");
  assert.notEqual(original.attrs?.clipboardRef, clipboard.bind(deploy, "A").attrs?.clipboardRef);
  for (const change of [
    { kind: "model" },
    { text: "$other" },
    { label: "other" },
    { clipboardRef: "forged" },
    { clipboardRef: null },
  ]) {
    const altered = clipboard.restore({ content: [paragraph(parsed(original, change), textNode(" Old text"))] });
    assert.equal(countSkillTags({ type: "doc", content: altered.content }), 0);
    assert.equal(plainTagFallback(altered, { html, text: "Edited plain text\n中文" }), "Edited plain text\n中文");
  }
  const valid = clipboard.restore({ content: [parsed(original)] });
  assert.equal(plainTagFallback(valid, { html, text: "Edited" }), "Edited");
  assert.equal(plainTagFallback(valid, { html: html + html, text: "$deploy and edits" }), "$deploy and edits");
  clipboard.clear();
  const expired = clipboard.restore({ content: [parsed(original)] });
  assert.equal(plainTagFallback(expired, { html, text: "$deploy Edited" }), "$deploy Edited");
  assert.equal(expired.content?.[0]?.type, "text");
  const ordinary = { content: [paragraph(textNode("$deploy"))] };
  assert.deepEqual(clipboard.restore(ordinary), ordinary);
  assert.equal(plainTagFallback(ordinary, { html: "<b>$deploy</b>", text: "**$deploy**" }), null);
});

test("model paste restores the lock without auto-routing, and 64+1 stays detectable", () => {
  const clipboard = createTagClipboard(randomUUID);
  const model = clipboard.bind(
    tagNode({ kind: "model", text: "@Codex GPT[suco-model:codex:gpt;reply]", label: "GPT", detail: "Codex" }),
  );
  assert.equal(clipboard.restore({ content: [parsed(model)] }).content?.[0]?.attrs?.restored, true);
  const selected = clipboard.bind(deploy, "A");
  const copied = clipboard.restore({ content: [parsed(selected)] }).content![0]!;
  const doc = { type: "doc", content: [paragraph(...Array.from({ length: 64 }, () => selected), copied)] };
  assert.equal(countSkillTags(doc), 65);
  assert.equal(serializeMessage(doc).skillTagCount, 65);
  assert.equal(serializeMessage(doc).skills.length, 64);
});

test("the clipboard's original text must agree in full, including suffixes, body and line breaks", () => {
  const clipboard = createTagClipboard(randomUUID);
  const original = clipboard.bind(deploy, "A");
  const single = clipboard.restore({ content: [paragraph(parsed(original), textNode(" Review the layout."))] });
  for (const text of [
    "$deploy-test Edited text",
    "$deploy Edited text",
    "Please $deploy Review the layout.",
    "$deploy Review the layout. ",
  ]) {
    assert.equal(plainTagFallback(single, { html, text }), text);
  }
  const withQuotedAngle = '<span title="a > b" data-suco-tag="1"></span>';
  const rejected = clipboard.restore({
    content: [paragraph(parsed(original, { clipboardRef: "unknown" }), textNode(" Review the layout."))],
  });
  assert.equal(plainTagFallback(rejected, { html: withQuotedAngle, text: "Edited" }), "Edited");
  const mixed = clipboard.restore({
    content: [paragraph(parsed(original), parsed(original, { clipboardRef: "unknown" }))],
  });
  assert.equal(plainTagFallback(mixed, { html: html + withQuotedAngle, text: "$deploy$deploy" }), "$deploy$deploy");
  const rich = clipboard.restore({
    content: [
      paragraph(parsed(original), { ...textNode("  Review"), marks: [{ type: "bold" }] }),
      paragraph(),
      {
        type: "bulletList",
        content: [
          { type: "listItem", content: [paragraph(textNode("检查"), { type: "hardBreak" }, textNode("中文"))] },
        ],
      },
    ],
  });
  const lines = "$deploy  Review\n\n检查\n中文";
  assert.equal(plainTagFallback(rich, { html: withQuotedAngle, text: lines }), null);
  assert.equal(plainTagFallback(rich, { html, text: lines.replaceAll("\n", "\r\n") }), null);
  const edited = lines.replace("\n\n", "\n");
  assert.equal(plainTagFallback(rich, { html, text: edited }), edited);
});

test("/side and /btw keep same-name identity-less skills scoped to the actual recipient", () => {
  const clipboard = createTagClipboard(randomUUID);
  const main = { id: "main", projectId: "p", workspaceId: "w" };
  const side = { ...main, id: "side" };
  const parent = skillSessionTarget(main, false, side);
  const recipient = skillSessionTarget(side, false);
  assert.notEqual(parent.workspaceKey, recipient.workspaceKey);
  const model = { provider: "antigravity", model: "gemini", effort: null, speed: null, ultracode: false } as const;

  for (const prefix of ["/side ", "/btw "]) {
    const { routedToSide } = resolveEffectiveTurnTarget({
      own: model,
      inMainThread: true,
      existingSideModel: model,
      explicitOverride: null,
      isRecalledUnchanged: false,
      text: prefix + "$quick-note",
      modelTags: [],
      catalogEntry: () => undefined,
    });
    const routed = skillSessionTarget(main, routedToSide, side);
    assert.deepEqual(routed, recipient);
    for (const source of [parent, routed]) {
      const picked = clipboard.bind(acp, source.workspaceKey);
      const pasted = clipboard.restore({ content: [parsed(picked)] }).content![0]!;
      for (const node of [picked, pasted]) {
        const inMain = { type: "doc", content: [paragraph(node)] };
        const inSide = { type: "doc", content: [paragraph(textNode(prefix), node)] };
        const mainMessage = serializeMessage(inMain, undefined, parent.workspaceKey);
        const sideMessage = serializeMessage(inSide, undefined, routed.workspaceKey);
        assert.equal(mainMessage.skills.length, source === parent && node === picked ? 1 : 0);
        assert.equal(sideMessage.skills.length, source === routed && node === picked ? 1 : 0);
        assert.equal(sideMessage.text, prefix + "$quick-note");
      }
    }
  }
});

test("a closed single-paragraph skill copy joins a side-routing prefix cleanly", () => {
  const clipboard = createTagClipboard(randomUUID);
  const picked = clipboard.bind(acp, "A");
  const body = { ...textNode(" Check"), marks: [{ type: "bold" }] };
  const slice = clipboard.restore({ openStart: 0, openEnd: 0, content: [paragraph(parsed(picked), body)] });
  assert.equal(plainTagFallback(slice, { html, text: "$quick-note Check" }), null);
  const inline = inlineSkillPaste(slice);
  assert.ok(inline);
  assert.deepEqual(inline[1], body);
  for (const prefix of ["/btw ", "/side "]) {
    const joined: DocNode = { type: "doc", content: [paragraph(textNode(prefix), ...inline)] };
    assert.equal(serializeMessage(joined).text, prefix + "$quick-note Check");
    assert.deepEqual(serializeMessage(joined, undefined, "A").skills, []);
  }
  assert.equal(inlineSkillPaste({ ...slice, openStart: 1, openEnd: 1 }), null);
  assert.equal(inlineSkillPaste({ content: [paragraph(...inline), paragraph(textNode("More"))] }), null);
  assert.equal(inlineSkillPaste({ content: [paragraph(...inline, { type: "hardBreak" })] }), null);
  assert.equal(inlineSkillPaste({ content: [{ type: "heading", content: inline }] }), null);
  assert.equal(inlineSkillPaste({ content: [paragraph(body)] }), null);
  const rejected = clipboard.restore({ content: [paragraph(parsed(picked, { clipboardRef: "unknown" }), body)] });
  assert.equal(inlineSkillPaste(rejected), null);
});
