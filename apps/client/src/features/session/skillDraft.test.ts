import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelSelection, NativeCommand } from "@suco/protocol";
import { type DocNode, tagNode } from "../../stores/composerText.ts";
import {
  extractDraftSkillQueries,
  reconcileDraftSkills,
  removeSkillTags,
  replaceSkillTag,
  resolveEffectiveTurnTarget,
} from "./skillDraft.ts";

const doc = (content: DocNode[]): DocNode => ({
  type: "doc",
  content: [{ type: "paragraph", content }],
});

const FILE_A = `file:${"a".repeat(32)}`;
const FILE_B = `file:${"b".repeat(32)}`;
const FILE_C = `file:${"c".repeat(32)}`;

const skillTag = (overrides: Record<string, unknown> = {}): DocNode =>
  tagNode({
    kind: "skill",
    text: "$deploy",
    label: "deploy",
    detail: "Deploy app",
    skillName: "deploy",
    skillSource: "repo",
    skillIdentity: FILE_A,
    ...overrides,
  });

test("reconcileDraftSkills preserves canonical $name across Codex and Antigravity without moving tags", () => {
  const midDoc = doc([{ type: "text", text: "please " }, skillTag(), { type: "text", text: " now" }]);
  const agyCatalog: NativeCommand[] = [
    {
      name: "deploy",
      description: "Deploy app",
      argumentHint: null,
      kind: "skill",
      source: "project",
      identity: FILE_A,
    },
  ];

  // Codex -> Antigravity mid-sentence with matching file identity: stays canonical `$deploy`, zero issues
  const toAgy = reconcileDraftSkills(midDoc, {
    provider: "antigravity",
    sameWorkspace: true,
    commands: agyCatalog,
  });
  assert.deepEqual(toAgy.issues, []);
  assert.ok(toAgy.updatedDoc);
  const agyTag = toAgy.updatedDoc.content?.[0]?.content?.[1];
  assert.equal(agyTag?.attrs?.text, "$deploy");
  assert.equal(agyTag?.attrs?.skillSource, "project");
  assert.equal(agyTag?.attrs?.skillIdentity, FILE_A);

  // Batch resolution from Host `skills.resolveDraft` also works identically
  const viaHost = reconcileDraftSkills(midDoc, {
    provider: "antigravity",
    sameWorkspace: true,
    resolutions: [{ status: "resolved", command: agyCatalog[0]! }],
    commands: [],
  });
  assert.deepEqual(viaHost.issues, []);
  assert.equal(viaHost.updatedDoc?.content?.[0]?.content?.[1]?.attrs?.text, "$deploy");
  assert.deepEqual(extractDraftSkillQueries(midDoc), [{ name: "deploy", identity: FILE_A, source: "repo" }]);

  // Antigravity -> Codex back: stays canonical `$deploy`
  const backToCodex = reconcileDraftSkills(toAgy.updatedDoc, {
    provider: "codex",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Deploy app",
        argumentHint: null,
        kind: "skill",
        source: "repo",
        identity: FILE_A,
      },
    ],
  });
  assert.deepEqual(backToCodex.issues, []);
  assert.ok(backToCodex.updatedDoc);
  assert.equal(backToCodex.updatedDoc.content?.[0]?.content?.[1]?.attrs?.text, "$deploy");
});

test("reconcileDraftSkills flags missing, ambiguous_source, and cross-workspace without corrupting draft", () => {
  // 1. Same name but different file identity -> ambiguous_source (never silently rewrite)
  const initial = doc([skillTag()]);
  const diffId = reconcileDraftSkills(initial, {
    provider: "antigravity",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Other deploy",
        argumentHint: null,
        kind: "skill",
        source: "user",
        identity: FILE_B,
      },
    ],
  });
  assert.equal(diffId.updatedDoc, null);
  assert.deepEqual(diffId.issues, [{ index: 0, name: "deploy", kind: "ambiguous_source" }]);

  // 2. Missing / disabled skill -> missing
  const missing = reconcileDraftSkills(initial, {
    provider: "codex",
    sameWorkspace: true,
    commands: [],
  });
  assert.equal(missing.updatedDoc, null);
  assert.deepEqual(missing.issues, [{ index: 0, name: "deploy", kind: "missing" }]);

  // 3. Cross-workspace switch without matching identity -> ambiguous_source
  const noIdTag = doc([skillTag({ skillIdentity: null })]);
  const crossWs = reconcileDraftSkills(noIdTag, {
    provider: "codex",
    sameWorkspace: false,
    commands: [{ name: "deploy", description: "Other repo", argumentHint: null, kind: "skill", source: "repo" }],
  });
  assert.equal(crossWs.updatedDoc, null);
  assert.deepEqual(crossWs.issues, [{ index: 0, name: "deploy", kind: "ambiguous_source" }]);

  // 4. R1-6: Identity-less selection refreshed against disk scan MUST NOT mint a file identity
  const acpTag = tagNode({
    kind: "skill",
    text: "$deploy",
    label: "deploy",
    detail: "ACP deploy",
    skillName: "deploy",
    skillSource: "project",
    skillIdentity: null,
  });
  const coldScanRefresh = reconcileDraftSkills(doc([acpTag]), {
    provider: "antigravity",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Disk deploy",
        argumentHint: null,
        kind: "skill",
        source: "project",
        identity: FILE_A,
      },
    ],
  });
  const afterRefresh = coldScanRefresh.updatedDoc ?? doc([acpTag]);
  assert.equal(
    afterRefresh.content?.[0]?.content?.[0]?.attrs?.skillIdentity,
    null,
    "cold-scan refresh must never mint a file identity onto an identity-less selection",
  );
  // Switching to Codex with Host returning ambiguous -> flagged as ambiguous_source
  const switchToCodex = reconcileDraftSkills(afterRefresh, {
    provider: "codex",
    sameWorkspace: false,
    resolutions: [{ status: "ambiguous" }],
    commands: [
      {
        name: "deploy",
        description: "Codex deploy",
        argumentHint: null,
        kind: "skill",
        source: "repo",
        identity: FILE_A,
      },
    ],
  });
  assert.equal(switchToCodex.updatedDoc, null);
  assert.deepEqual(switchToCodex.issues, [{ index: 0, name: "deploy", kind: "ambiguous_source" }]);

  // R1-9: Even if Host batch resolution returns `resolved` for an identity-less legacy tag after switching workspaces,
  // weak-identity cross-workspace protection MUST still flag `ambiguous_source` (matching local fallback).
  const crossWsHost = reconcileDraftSkills(noIdTag, {
    provider: "codex",
    sameWorkspace: false,
    resolutions: [
      {
        status: "resolved",
        command: {
          name: "deploy",
          description: "Other repo",
          argumentHint: null,
          kind: "skill",
          source: "repo",
          identity: FILE_B,
        },
      },
    ],
    commands: [],
  });
  assert.equal(crossWsHost.updatedDoc, null);
  assert.deepEqual(crossWsHost.issues, [{ index: 0, name: "deploy", kind: "ambiguous_source" }]);
});

test("removeSkillTags removes only the specified skill indices and preserves surrounding text", () => {
  const d = doc([
    { type: "text", text: "use " },
    skillTag({ skillName: "first", label: "first", text: "$first" }),
    { type: "text", text: " and " },
    skillTag({ skillName: "second", label: "second", text: "$second" }),
  ]);
  const removed = removeSkillTags(d, new Set([0]));
  const children = removed.content?.[0]?.content ?? [];
  assert.equal(children.length, 3);
  assert.equal(children[0]?.text, "use ");
  assert.equal(children[1]?.text, " and ");
  assert.equal(children[2]?.attrs?.skillName, "second");
});

test("R1-3 & R1-7: resolveEffectiveTurnTarget aligns ↑ recall sentTo and /side active side-chat model across menu, reconciliation, and submit", () => {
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
    supportsUltracode: () => false,
  });
  assert.deepEqual(recalled, { model: codex, override: codex, routedToSide: false });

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
    supportsUltracode: () => false,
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
    supportsUltracode: () => false,
  });
  assert.deepEqual(sideRouted, { model: codex, override: null, routedToSide: true });
});

test("V2 & R1-11: replaceSkillTag replaces one tag in place without moving it, and >64 skills flag too_many", () => {
  const d = doc([
    { type: "text", text: "please " },
    skillTag({ skillName: "quick-note", label: "quick-note", text: "$quick-note" }),
    { type: "text", text: " " },
    skillTag({ skillName: "local-demo", label: "local-demo", text: "$local-demo" }),
    { type: "text", text: " 待发送" },
  ]);

  // Replacing index 0 in place preserves index 1 and surrounding body text without relocating to start
  const replaced = replaceSkillTag(d, 0, {
    kind: "skill",
    text: "$emil-design-eng",
    label: "emil-design-eng",
    detail: "Design skill",
    skillName: "emil-design-eng",
    skillSource: "repo",
    skillIdentity: FILE_C,
  });
  assert.ok(replaced);
  const children = replaced.content?.[0]?.content ?? [];
  assert.equal(children[0]?.text, "please ");
  assert.equal(children[1]?.attrs?.skillName, "emil-design-eng");
  assert.equal(children[2]?.text, " ");
  assert.equal(children[3]?.attrs?.skillName, "local-demo");
  assert.equal(children[4]?.text, " 待发送");

  // Out-of-range index or mismatched expectedName returns null without mutating
  assert.equal(replaceSkillTag(d, 9, { kind: "skill", text: "$x", label: "x", detail: "" }), null);
  assert.equal(replaceSkillTag(d, 0, { kind: "skill", text: "$x", label: "x", detail: "" }, "local-demo"), null);

  // R1-11: 65 skill tags flag index 64 as `too_many` so the composer blocks instead of silently dropping
  const many = doc(Array.from({ length: 65 }, () => skillTag({ skillIdentity: FILE_A })));
  const res = reconcileDraftSkills(many, {
    provider: "codex",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Deploy app",
        argumentHint: null,
        kind: "skill",
        source: "repo",
        identity: FILE_A,
      },
    ],
  });
  assert.deepEqual(res.issues, [{ index: 64, name: "deploy", kind: "too_many" }]);
});
