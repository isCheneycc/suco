import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "../../temp.ts";
import {
  antigravityCommands,
  AntigravityInputCompiler,
  discoverAntigravityWorkspaceSkills,
  type AntigravitySkillHandle,
} from "./skills.ts";
import type { SkillDescriptor } from "../../skills/contract.ts";

function add(folder: string, header: string) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), "---\n" + header + "\n---\nbody");
}

test("passive discovery keeps project/skills.json/user/plugin precedence and hides external link handles from NativeCommand", async (t) => {
  const root = makeTempDir("suco-skills-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "repo");
  const dir = join(workspace, ".agents", "skills");
  add(join(home, ".gemini/config/skills/shared"), "name: shared");
  add(join(home, ".gemini/config/skills/user"), "name: personal");
  add(join(home, ".gemini/skills/gemini-home"), "name: gemini-home\ndescription: From .gemini/skills");
  add(join(dir, "alias"), 'name: "shared"\ndescription: >-\n  Project\n  description');
  add(join(dir, "bad"), "name: [");
  add(join(home, "hub"), "name: external\ndescription: outside");
  symlinkSync(join(home, "hub"), join(dir, "linked-skill"));
  add(join(home, ".gemini/config/skills/linked-skill"), "name: linked-skill");

  // Workspace skills.json entry
  add(join(workspace, "shared-json/json-skill"), "name: json-skill\ndescription: From skills.json");
  writeFileSync(join(workspace, ".agents/skills.json"), JSON.stringify({ entries: [{ path: "shared-json" }] }));

  const cold = await antigravityCommands(workspace, () => null, home);
  assert.equal(cold.error, null, "single malformed SKILL.md must be silently skipped without catalog-level error");
  assert.deepEqual(cold.commands.map((c) => c.name).toSorted(), [
    "gemini-home",
    "json-skill",
    "linked-skill",
    "personal",
    "shared",
  ]);
  assert.equal(cold.commands.find((c) => c.name === "shared")?.description, "Project description");
  assert.equal(cold.commands.find((c) => c.name === "linked-skill")?.kind, "skill");
  assert.equal(cold.commands.find((c) => c.name === "linked-skill")?.description, "outside");
  assert.ok(!JSON.stringify(cold.commands).includes("body"));
  assert.ok(!JSON.stringify(cold.commands).includes(root));

  // Global symlink pointing outside $HOME (simulating /Applications/ego lite.app/.../ego-browser)
  const appBundleSkill = join(root, "Applications/ego lite.app/Resources/ego-browser");
  add(appBundleSkill, "name: ego-browser\ndescription: Browser automation");
  symlinkSync(appBundleSkill, join(home, ".gemini/config/skills/ego-browser"));
  const globalWithAppLink = await antigravityCommands(null, () => null, home);
  assert.equal(globalWithAppLink.error, null);
  const egoCmd = globalWithAppLink.commands.find((c) => c.name === "ego-browser");
  assert.equal(egoCmd?.description, "Browser automation");
  assert.ok(/^file:[a-f0-9]{32}$/.test(egoCmd?.identity ?? ""));
  assert.ok(!JSON.stringify(egoCmd).includes("Applications"));

  // Project external symlink pointing outside both $HOME and cwd
  const outsideHub = join(root, "opt-hub/vue-best-practices");
  add(outsideHub, "name: vue-best-practices\ndescription: Vue best practices");
  symlinkSync(outsideHub, join(dir, "vue-best-practices"));

  const internal = await discoverAntigravityWorkspaceSkills(workspace, home);
  assert.equal(internal.error, null);
  const linkedDesc = internal.skills.find((s) => s.name === "linked-skill");
  assert.equal(linkedDesc?.handle.kind, "external_link");
  const vueDesc = internal.skills.find((s) => s.name === "vue-best-practices");
  assert.equal(vueDesc?.handle.kind, "external_link");
  assert.equal(vueDesc?.description, "Vue best practices");
  assert.ok(/^file:[a-f0-9]{32}$/.test(vueDesc?.identity ?? ""));

  const global = await antigravityCommands(null, () => null, home);
  assert.deepEqual(global.commands.map((c) => c.name).toSorted(), [
    "ego-browser",
    "gemini-home",
    "linked-skill",
    "personal",
    "shared",
  ]);
  assert.equal(global.error, null);

  // Empty ACP overlay [] hides native slash commands while keeping unshadowed external project symlinks
  const empty = await antigravityCommands(workspace, () => [], home);
  assert.deepEqual(empty.commands.map((c) => c.name).toSorted(), ["linked-skill", "vue-best-practices"]);

  const advertised = {
    name: "linked-skill",
    kind: "command" as const,
    description: "ACP",
    source: "antigravity",
    argumentHint: null,
  };
  const active = await antigravityCommands(workspace, () => [advertised, advertised], home);
  assert.deepEqual(
    active.commands.map((c) => [c.name, c.kind, c.description]),
    [
      ["linked-skill", "skill", "ACP"],
      ["vue-best-practices", "skill", "Vue best practices"],
    ],
  );
});

test("a link into a nested checkout keeps an internal external_link handle without leaking nested path", async (t) => {
  const root = makeTempDir("suco-skills-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, ".agent/skills");
  const nested = join(root, "subrepo");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(nested, ".git"), { recursive: true });
  add(join(nested, "demo"), "name: private-name\ndescription: private");
  symlinkSync(join(nested, "demo"), join(dir, "demo"));

  const result = await discoverAntigravityWorkspaceSkills(root, join(root, "empty"));
  assert.equal(result.error, null);
  const link = result.skills[0];
  assert.ok(link && link.handle.kind === "external_link");
  assert.equal(link.handle.relativePath, ".agent/skills/demo/SKILL.md");
  assert.equal(link.description, "");
  assert.ok(/^file:[a-f0-9]{32}$/.test(link.identity));

  const wire = await antigravityCommands(root, () => null, join(root, "empty"));
  assert.equal(wire.commands[0]?.kind, "skill");
  assert.ok(!JSON.stringify(wire.commands).includes("subrepo"), "wire command must not leak nested checkout path");
});

test("AntigravityInputCompiler compiles leading native, mid-sentence native multi-block, and external links natively", () => {
  const compiler = new AntigravityInputCompiler();
  const nativeA: SkillDescriptor<AntigravitySkillHandle> = {
    name: "alpha",
    description: "Alpha",
    argumentHint: null,
    kind: "skill",
    source: "project",
    identity: `file:${"a".repeat(32)}`,
    handle: { kind: "native", disableModelInvocation: false },
  };
  const nativeManual: SkillDescriptor<AntigravitySkillHandle> = {
    name: "manual",
    description: "Manual",
    argumentHint: null,
    kind: "skill",
    source: "project",
    identity: `file:${"b".repeat(32)}`,
    handle: { kind: "native", disableModelInvocation: true },
  };
  const extLink: SkillDescriptor<AntigravitySkillHandle> = {
    name: "ext",
    description: "Ext",
    argumentHint: null,
    kind: "skill",
    source: "project",
    identity: `file:${"c".repeat(32)}`,
    handle: { kind: "external_link", relativePath: ".agents/skills/ext/SKILL.md", realPath: "/hub/ext/SKILL.md" },
  };

  // 1. Leading native skills -> single block 0 `/alpha /manual rest`, context trailing
  const leading = compiler.compile({
    userText: "$alpha $manual do this",
    parts: [
      { kind: "skill", mention: { start: 0, end: 6, name: "alpha" }, descriptor: nativeA },
      { kind: "text", text: " " },
      { kind: "skill", mention: { start: 7, end: 14, name: "manual" }, descriptor: nativeManual },
      { kind: "text", text: " do this" },
    ],
    envelope: { sidePreface: ["=== Side ==="], conflictReminder: "Conflict note", attachments: [] },
  });
  assert.equal(leading.length, 2);
  assert.equal(leading[0]?.type === "text" ? leading[0].text : "", "/alpha /manual do this");
  assert.match(leading[1]?.type === "text" ? leading[1].text : "", /=== Side ===[\s\S]*Conflict note/);

  // 2. Mid-sentence native + external link -> block 0 deduplicated slash chain, block 1 user sentence with @relPath
  const mid = compiler.compile({
    userText: "请用 $manual 和 $ext 检查 $manual",
    parts: [
      { kind: "text", text: "请用 " },
      { kind: "skill", mention: { start: 3, end: 10, name: "manual" }, descriptor: nativeManual },
      { kind: "text", text: " 和 " },
      { kind: "skill", mention: { start: 13, end: 17, name: "ext" }, descriptor: extLink },
      { kind: "text", text: " 检查 " },
      { kind: "skill", mention: { start: 21, end: 28, name: "manual" }, descriptor: nativeManual },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(mid, [
    { type: "text", text: "/manual" },
    { type: "text", text: "请用 $manual 和 @.agents/skills/ext/SKILL.md 检查 $manual" },
  ]);

  // 3. External link only -> inline @relPath without leading slash block
  const extOnly = compiler.compile({
    userText: "check $ext now",
    parts: [
      { kind: "text", text: "check " },
      { kind: "skill", mention: { start: 6, end: 10, name: "ext" }, descriptor: extLink },
      { kind: "text", text: " now" },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(extOnly, [{ type: "text", text: "check @.agents/skills/ext/SKILL.md now" }]);
});

test("AntigravityInputCompiler preserves command and external-link boundaries across punctuation, mixed mentions, hand-typed text, and trailing context", () => {
  const compiler = new AntigravityInputCompiler();
  const nativeCheck: SkillDescriptor<AntigravitySkillHandle> = {
    name: "check",
    description: "Check",
    argumentHint: null,
    kind: "skill",
    source: "project",
    identity: `file:${"1".repeat(32)}`,
    handle: { kind: "native", disableModelInvocation: false },
  };
  const nativeReview: SkillDescriptor<AntigravitySkillHandle> = {
    name: "review",
    description: "Review",
    argumentHint: null,
    kind: "skill",
    source: "project",
    identity: `file:${"2".repeat(32)}`,
    handle: { kind: "native", disableModelInvocation: false },
  };
  const externalReview: SkillDescriptor<AntigravitySkillHandle> = {
    name: "review",
    description: "External Review",
    argumentHint: null,
    kind: "skill",
    source: "project",
    identity: `file:${"3".repeat(32)}`,
    handle: { kind: "external_link", relativePath: ".agents/skills/review/SKILL.md", realPath: "/hub/review/SKILL.md" },
  };
  const externalExt: SkillDescriptor<AntigravitySkillHandle> = {
    name: "ext",
    description: "External Ext",
    argumentHint: null,
    kind: "skill",
    source: "project",
    identity: `file:${"4".repeat(32)}`,
    handle: { kind: "external_link", relativePath: ".agents/skills/ext/SKILL.md", realPath: "/hub/ext/SKILL.md" },
  };
  const handoff = {
    header: "=== Handoff ===",
    records: [{ role: "user" as const, text: "prior context" }],
    footer: "=== End Handoff ===",
  };

  // Table row 1: `$check` followed immediately by `.all run` -> isolated `/check` trigger block, body intact
  const dotSuffix = compiler.compile({
    userText: "$check.all run",
    parts: [
      { kind: "skill", mention: { start: 0, end: 6, name: "check" }, descriptor: nativeCheck },
      { kind: "text", text: ".all run" },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(dotSuffix, [
    { type: "text", text: "/check" },
    { type: "text", text: "$check.all run" },
  ]);

  // Table row 2: `$review` followed immediately by Chinese comma `，先检查` -> isolated `/review` trigger block
  const cjkComma = compiler.compile({
    userText: "$review，先检查",
    parts: [
      { kind: "skill", mention: { start: 0, end: 7, name: "review" }, descriptor: nativeReview },
      { kind: "text", text: "，先检查" },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(cjkComma, [
    { type: "text", text: "/review" },
    { type: "text", text: "$review，先检查" },
  ]);

  // Table row 3: `Use ` + external link `review` + `.` -> period separated outside relative path
  const extPeriod = compiler.compile({
    userText: "Use $review.",
    parts: [
      { kind: "text", text: "Use " },
      { kind: "skill", mention: { start: 4, end: 11, name: "review" }, descriptor: externalReview },
      { kind: "text", text: "." },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(extPeriod, [{ type: "text", text: "Use @.agents/skills/review/SKILL.md ." }]);

  // Two explicit native skills: without trailing punctuation stays single block, with trailing punctuation or no gap splits cleanly
  const twoClean = compiler.compile({
    userText: "$check $review run",
    parts: [
      { kind: "skill", mention: { start: 0, end: 6, name: "check" }, descriptor: nativeCheck },
      { kind: "text", text: " " },
      { kind: "skill", mention: { start: 7, end: 14, name: "review" }, descriptor: nativeReview },
      { kind: "text", text: " run" },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(twoClean, [{ type: "text", text: "/check /review run" }]);

  const twoWithPunct = compiler.compile({
    userText: "$check $review，先检查",
    parts: [
      { kind: "skill", mention: { start: 0, end: 6, name: "check" }, descriptor: nativeCheck },
      { kind: "text", text: " " },
      { kind: "skill", mention: { start: 7, end: 14, name: "review" }, descriptor: nativeReview },
      { kind: "text", text: "，先检查" },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(twoWithPunct, [
    { type: "text", text: "/check /review" },
    { type: "text", text: "$check $review，先检查" },
  ]);

  const twoAdjacentNoSpace = compiler.compile({
    userText: "$check$review run",
    parts: [
      { kind: "skill", mention: { start: 0, end: 6, name: "check" }, descriptor: nativeCheck },
      { kind: "skill", mention: { start: 6, end: 13, name: "review" }, descriptor: nativeReview },
      { kind: "text", text: " run" },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(twoAdjacentNoSpace, [
    { type: "text", text: "/check /review" },
    { type: "text", text: "$check$review run" },
  ]);

  const leadingWithNewline = compiler.compile({
    userText: "$check\nrun",
    parts: [
      { kind: "skill", mention: { start: 0, end: 6, name: "check" }, descriptor: nativeCheck },
      { kind: "text", text: "\nrun" },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(leadingWithNewline, [{ type: "text", text: "/check\nrun" }]);

  // Native + external link mixed (adjacent in both orders) and consecutive external links / Chinese punctuation
  const nativeThenExt = compiler.compile({
    userText: "$check$review.",
    parts: [
      { kind: "skill", mention: { start: 0, end: 6, name: "check" }, descriptor: nativeCheck },
      { kind: "skill", mention: { start: 6, end: 13, name: "review" }, descriptor: externalReview },
      { kind: "text", text: "." },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(nativeThenExt, [
    { type: "text", text: "/check" },
    { type: "text", text: "$check @.agents/skills/review/SKILL.md ." },
  ]);

  const extThenNative = compiler.compile({
    userText: "$review$check",
    parts: [
      { kind: "skill", mention: { start: 0, end: 7, name: "review" }, descriptor: externalReview },
      { kind: "skill", mention: { start: 7, end: 13, name: "check" }, descriptor: nativeCheck },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(extThenNative, [
    { type: "text", text: "/check" },
    { type: "text", text: "@.agents/skills/review/SKILL.md $check" },
  ]);

  const cjkMultiExt = compiler.compile({
    userText: "请结合$review、再看$ext。",
    parts: [
      { kind: "text", text: "请结合" },
      { kind: "skill", mention: { start: 3, end: 10, name: "review" }, descriptor: externalReview },
      { kind: "text", text: "、再看" },
      { kind: "skill", mention: { start: 13, end: 17, name: "ext" }, descriptor: externalExt },
      { kind: "text", text: "。" },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(cjkMultiExt, [
    { type: "text", text: "请结合 @.agents/skills/review/SKILL.md 、再看 @.agents/skills/ext/SKILL.md 。" },
  ]);

  const adjacentExts = compiler.compile({
    userText: "$ext$review",
    parts: [
      { kind: "skill", mention: { start: 0, end: 4, name: "ext" }, descriptor: externalExt },
      { kind: "skill", mention: { start: 4, end: 11, name: "review" }, descriptor: externalReview },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(adjacentExts, [
    { type: "text", text: "@.agents/skills/ext/SKILL.md @.agents/skills/review/SKILL.md" },
  ]);

  // Existing whitespace, indentation, and newlines around external links are preserved without duplicating spaces
  const preservedWhitespace = compiler.compile({
    userText: "  \t$review\n\tmore",
    parts: [
      { kind: "text", text: "  \t" },
      { kind: "skill", mention: { start: 3, end: 10, name: "review" }, descriptor: externalReview },
      { kind: "text", text: "\n\tmore" },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(preservedWhitespace, [{ type: "text", text: "  \t@.agents/skills/review/SKILL.md\n\tmore" }]);

  const alreadySpacedPeriod = compiler.compile({
    userText: "Use $review .",
    parts: [
      { kind: "text", text: "Use " },
      { kind: "skill", mention: { start: 4, end: 11, name: "review" }, descriptor: externalReview },
      { kind: "text", text: " ." },
    ],
    envelope: { attachments: [] },
  });
  assert.deepEqual(alreadySpacedPeriod, [{ type: "text", text: "Use @.agents/skills/review/SKILL.md ." }]);

  // Hand-typed `$check.all` and `/check.all` (no explicit skill parts) produce no extra trigger chain
  const handDollar = compiler.compile({
    userText: "$check.all",
    parts: [{ kind: "text", text: "$check.all" }],
    envelope: { attachments: [] },
  });
  assert.deepEqual(handDollar, [{ type: "text", text: "$check.all" }]);

  const handSlashWithContext = compiler.compile({
    userText: "/check.all",
    parts: [{ kind: "text", text: "/check.all" }],
    envelope: { sidePreface: ["=== Side ==="], handoff, attachments: [] },
  });
  assert.deepEqual(handSlashWithContext, [
    { type: "text", text: "/check.all" },
    {
      type: "text",
      text: "=== Suco context (applies to the request above) ===\n=== Side ===\n\n=== Handoff ===\n\nprior context\n\n=== End Handoff ===",
    },
  ]);

  // Hand-typed leading slash command retains priority even when explicit mentions appear later in the sentence
  const handSlashPriority = compiler.compile({
    userText: "/custom $check $review.",
    parts: [
      { kind: "text", text: "/custom " },
      { kind: "skill", mention: { start: 8, end: 14, name: "check" }, descriptor: nativeCheck },
      { kind: "text", text: " " },
      { kind: "skill", mention: { start: 15, end: 22, name: "review" }, descriptor: externalReview },
      { kind: "text", text: "." },
    ],
    envelope: { sidePreface: ["=== Side ==="], handoff, attachments: [] },
  });
  assert.deepEqual(handSlashPriority, [
    { type: "text", text: "/custom $check @.agents/skills/review/SKILL.md ." },
    {
      type: "text",
      text: "=== Suco context (applies to the request above) ===\n=== Side ===\n\n=== Handoff ===\n\nprior context\n\n=== End Handoff ===",
    },
  ]);

  // Side chat and handoff context always trail after trigger + body blocks when punctuation forces multi-block split
  const trailingContext = compiler.compile({
    userText: "$review，先检查",
    parts: [
      { kind: "skill", mention: { start: 0, end: 7, name: "review" }, descriptor: nativeReview },
      { kind: "text", text: "，先检查" },
    ],
    envelope: { sidePreface: ["=== Side ==="], handoff, attachments: [] },
  });
  assert.deepEqual(trailingContext, [
    { type: "text", text: "/review" },
    { type: "text", text: "$review，先检查" },
    {
      type: "text",
      text: "=== Suco context (applies to the request above) ===\n=== Side ===\n\n=== Handoff ===\n\nprior context\n\n=== End Handoff ===",
    },
  ]);
});
