import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelSelection, NativeCommand } from "@suco/protocol";
import { type DocNode, tagNode } from "./composerText.ts";
import { reconcileDraftSkills, removeSkillTags, replaceSkillTag, resolveEffectiveTurnTarget } from "./skillDraft.ts";

const doc = (content: DocNode[]): DocNode => ({
  type: "doc",
  content: [{ type: "paragraph", content }],
});

const codexSkillTag = (overrides: Record<string, unknown> = {}): DocNode =>
  tagNode({
    kind: "skill",
    text: "$deploy",
    label: "deploy",
    detail: "Deploy app",
    skillName: "deploy",
    skillKind: "skill",
    skillSource: "repo",
    skillPath: null,
    skillIdentity: "a".repeat(64),
    skillProvider: "codex",
    ...overrides,
  });

test("reconcileDraftSkills auto-converts across Codex and Antigravity only when Host identity matches", () => {
  const initial = doc([codexSkillTag(), { type: "text", text: " now" }]);
  const agyCatalog: NativeCommand[] = [
    {
      name: "deploy",
      description: "Deploy app",
      argumentHint: null,
      kind: "skill",
      source: "project",
      identity: "a".repeat(64),
    },
  ];

  // Codex -> Antigravity native skill at start of message: converts `$deploy` -> `/deploy`
  const toAgy = reconcileDraftSkills(initial, {
    provider: "antigravity",
    skillPrefix: "/",
    skillPosition: "leading",
    sameWorkspace: true,
    commands: agyCatalog,
  });
  assert.deepEqual(toAgy.issues, []);
  assert.ok(toAgy.updatedDoc);
  const agyTag = toAgy.updatedDoc.content?.[0]?.content?.[0];
  assert.equal(agyTag?.attrs?.text, "/deploy");
  assert.equal(agyTag?.attrs?.skillProvider, "antigravity");

  // Antigravity -> Codex back: converts `/deploy` -> `$deploy`
  const backToCodex = reconcileDraftSkills(toAgy.updatedDoc, {
    provider: "codex",
    skillPrefix: "$",
    skillPosition: "anywhere",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Deploy app",
        argumentHint: null,
        kind: "skill",
        source: "repo",
        identity: "a".repeat(64),
      },
    ],
  });
  assert.deepEqual(backToCodex.issues, []);
  assert.ok(backToCodex.updatedDoc);
  assert.equal(backToCodex.updatedDoc.content?.[0]?.content?.[0]?.attrs?.text, "$deploy");

  // Codex -> Antigravity external skillFile with matching identity: converts mid-sentence `$deploy` -> `@.agents/skills/deploy/SKILL.md`
  const midDoc = doc([{ type: "text", text: "please " }, codexSkillTag()]);
  const toSkillFile = reconcileDraftSkills(midDoc, {
    provider: "antigravity",
    skillPrefix: "/",
    skillPosition: "leading",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "External deploy",
        argumentHint: null,
        kind: "skillFile",
        path: ".agents/skills/deploy/SKILL.md",
        source: "project",
        identity: "a".repeat(64),
      },
    ],
  });
  assert.deepEqual(toSkillFile.issues, [], "skillFile is allowed mid-sentence");
  assert.equal(toSkillFile.updatedDoc?.content?.[0]?.content?.[1]?.attrs?.text, "@.agents/skills/deploy/SKILL.md");
});

test("reconcileDraftSkills flags missing, ambiguous_source, cross-workspace, and leading_only without corrupting draft", () => {
  // 1. Same name but different identity -> ambiguous_source (never silently rewrite)
  const initial = doc([codexSkillTag()]);
  const diffId = reconcileDraftSkills(initial, {
    provider: "antigravity",
    skillPrefix: "/",
    skillPosition: "leading",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Other deploy",
        argumentHint: null,
        kind: "skill",
        source: "user",
        identity: "b".repeat(64),
      },
    ],
  });
  assert.equal(diffId.updatedDoc, null);
  assert.deepEqual(diffId.issues, [{ index: 0, name: "deploy", kind: "ambiguous_source" }]);

  // 2. Missing / disabled skill -> missing
  const missing = reconcileDraftSkills(initial, {
    provider: "codex",
    skillPrefix: "$",
    skillPosition: "anywhere",
    sameWorkspace: true,
    commands: [],
  });
  assert.equal(missing.updatedDoc, null);
  assert.deepEqual(missing.issues, [{ index: 0, name: "deploy", kind: "missing" }]);

  // 3. Cross-workspace switch without matching identity -> ambiguous_source
  const noIdTag = doc([codexSkillTag({ skillIdentity: null })]);
  const crossWs = reconcileDraftSkills(noIdTag, {
    provider: "codex",
    skillPrefix: "$",
    skillPosition: "anywhere",
    sameWorkspace: false,
    commands: [{ name: "deploy", description: "Other repo", argumentHint: null, kind: "skill", source: "repo" }],
  });
  assert.equal(crossWs.updatedDoc, null);
  assert.deepEqual(crossWs.issues, [{ index: 0, name: "deploy", kind: "ambiguous_source" }]);

  // 4. Native slash skill mid-sentence on leading-only provider -> leading_only
  const midSentence = doc([{ type: "text", text: "please run " }, codexSkillTag()]);
  const leadingOnly = reconcileDraftSkills(midSentence, {
    provider: "antigravity",
    skillPrefix: "/",
    skillPosition: "leading",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Deploy app",
        argumentHint: null,
        kind: "skill",
        source: "project",
        identity: "a".repeat(64),
      },
    ],
  });
  assert.equal(leadingOnly.updatedDoc, null);
  assert.deepEqual(leadingOnly.issues, [{ index: 0, name: "deploy", kind: "leading_only" }]);

  // 5. R2-1: Leading space before native slash tag on leading-only provider MUST flag leading_only
  const agyTag = tagNode({
    kind: "skill",
    text: "/deploy",
    label: "deploy",
    detail: "Deploy app",
    skillName: "deploy",
    skillKind: "skill",
    skillSource: "project",
    skillPath: null,
    skillIdentity: `file:${"a".repeat(32)}`,
    skillProvider: "antigravity",
  });
  const spacedDoc = doc([{ type: "text", text: " " }, agyTag, { type: "text", text: " hi" }]);
  const spacedResult = reconcileDraftSkills(spacedDoc, {
    provider: "antigravity",
    skillPrefix: "/",
    skillPosition: "leading",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Deploy app",
        argumentHint: null,
        kind: "skill",
        source: "project",
        identity: `file:${"a".repeat(32)}`,
      },
    ],
  });
  assert.equal(spacedResult.updatedDoc, null);
  assert.deepEqual(spacedResult.issues, [{ index: 0, name: "deploy", kind: "leading_only" }]);

  // 6. R1-6: Identity-less ACP selection refreshed against cold disk scan MUST NOT mint a file identity
  const acpTag = tagNode({
    kind: "skill",
    text: "/deploy",
    label: "deploy",
    detail: "ACP deploy",
    skillName: "deploy",
    skillKind: "skill",
    skillSource: "project",
    skillPath: null,
    skillIdentity: null,
    skillProvider: "antigravity",
  });
  const coldScanRefresh = reconcileDraftSkills(doc([acpTag]), {
    provider: "antigravity",
    skillPrefix: "/",
    skillPosition: "leading",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Disk deploy",
        argumentHint: null,
        kind: "skill",
        source: "project",
        identity: `file:${"a".repeat(32)}`,
      },
    ],
  });
  const afterRefresh = coldScanRefresh.updatedDoc ?? doc([acpTag]);
  assert.equal(
    afterRefresh.content?.[0]?.content?.[0]?.attrs?.skillIdentity,
    null,
    "cold-scan refresh must never mint a file identity onto an identity-less ACP selection",
  );
  // Switching to Codex after cold-scan refresh must still flag ambiguous_source (never auto-convert!)
  const switchToCodex = reconcileDraftSkills(afterRefresh, {
    provider: "codex",
    skillPrefix: "$",
    skillPosition: "anywhere",
    sameWorkspace: true,
    commands: [
      {
        name: "deploy",
        description: "Codex deploy",
        argumentHint: null,
        kind: "skill",
        source: "repo",
        identity: `file:${"a".repeat(32)}`,
      },
    ],
  });
  assert.equal(switchToCodex.updatedDoc, null);
  assert.deepEqual(switchToCodex.issues, [{ index: 0, name: "deploy", kind: "ambiguous_source" }]);
});

test("removeSkillTags removes only the specified skill indices and preserves surrounding text", () => {
  const d = doc([
    { type: "text", text: "use " },
    codexSkillTag({ skillName: "first", label: "first", text: "$first" }),
    { type: "text", text: " and " },
    codexSkillTag({ skillName: "second", label: "second", text: "$second" }),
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

test("V2 & R1-11: replaceSkillTag replaces one tag in place without disturbing siblings, and >64 skills flag too_many", () => {
  const d = doc([
    codexSkillTag({ skillName: "quick-note", label: "quick-note", text: "/quick-note", skillProvider: "antigravity" }),
    { type: "text", text: " " },
    codexSkillTag({ skillName: "local-demo", label: "local-demo", text: "/local-demo", skillProvider: "antigravity" }),
    { type: "text", text: " 待发送" },
  ]);

  // Replacing index 0 in place preserves index 1 and surrounding body text
  const replaced = replaceSkillTag(
    d,
    0,
    {
      kind: "skill",
      text: "$emil-design-eng",
      label: "emil-design-eng",
      detail: "Design skill",
      skillName: "emil-design-eng",
      skillKind: "skill",
      skillSource: "repo",
      skillPath: null,
      skillIdentity: `file:${"c".repeat(32)}`,
      skillProvider: "codex",
    },
    "anywhere",
  );
  assert.ok(replaced);
  const children = replaced.content?.[0]?.content ?? [];
  assert.equal(children[0]?.attrs?.skillName, "emil-design-eng");
  assert.equal(children[1]?.text, " ");
  assert.equal(children[2]?.attrs?.skillName, "local-demo");
  assert.equal(children[3]?.text, " 待发送");

  // Replacing a mid-sentence tag with a leading-only native skill moves only that replaced skill to the leading zone
  const midDoc = doc([
    { type: "text", text: "please " },
    codexSkillTag({ skillName: "old", label: "old", text: "$old", skillProvider: "codex" }),
    { type: "text", text: " check" },
  ]);
  const replacedLeading = replaceSkillTag(
    midDoc,
    0,
    {
      kind: "skill",
      text: "/quick-note",
      label: "quick-note",
      detail: "",
      skillName: "quick-note",
      skillKind: "skill",
      skillSource: "project",
      skillPath: null,
      skillIdentity: null,
      skillProvider: "antigravity",
    },
    "leading",
  );
  assert.ok(replacedLeading);
  assert.equal(replacedLeading.content?.[0]?.content?.[0]?.attrs?.skillName, "quick-note");

  // Out-of-range index or mismatched expectedName returns null without mutating
  assert.equal(replaceSkillTag(d, 9, { kind: "skill", text: "$x", label: "x", detail: "" }), null);
  assert.equal(
    replaceSkillTag(d, 0, { kind: "skill", text: "$x", label: "x", detail: "" }, "anywhere", "local-demo"),
    null,
  );

  // R1-11: 65 skill tags flag index 64 as `too_many` so the composer blocks instead of silently dropping
  const id = `file:${"a".repeat(32)}`;
  const many = doc(Array.from({ length: 65 }, () => codexSkillTag({ skillIdentity: id })));
  const res = reconcileDraftSkills(many, {
    provider: "codex",
    skillPrefix: "$",
    skillPosition: "anywhere",
    sameWorkspace: true,
    commands: [
      { name: "deploy", description: "Deploy app", argumentHint: null, kind: "skill", source: "repo", identity: id },
    ],
  });
  assert.deepEqual(res.issues, [{ index: 64, name: "deploy", kind: "too_many" }]);

  // V5: an identity-less skillFile (e.g. pasted while catalog was still loading) flags ambiguous_source
  const unverifiedFile = doc([
    tagNode({
      kind: "skill",
      text: "@.agents/skills/yunxiao-publish/SKILL.md",
      label: "yunxiao-publish",
      detail: "",
      skillName: "yunxiao-publish",
      skillKind: "skillFile",
      skillSource: "project",
      skillPath: ".agents/skills/yunxiao-publish/SKILL.md",
      skillIdentity: null,
      skillProvider: "antigravity",
    }),
  ]);
  const unverifiedRes = reconcileDraftSkills(unverifiedFile, {
    provider: "antigravity",
    skillPrefix: "/",
    skillPosition: "leading",
    sameWorkspace: true,
    commands: [
      {
        name: "yunxiao-publish",
        description: "Publish helper",
        argumentHint: null,
        kind: "skillFile",
        path: ".agents/skills/yunxiao-publish/SKILL.md",
        source: "project",
        identity: `file:${"b".repeat(32)}`,
      },
    ],
  });
  assert.deepEqual(unverifiedRes.issues, [{ index: 0, name: "yunxiao-publish", kind: "ambiguous_source" }]);
});
