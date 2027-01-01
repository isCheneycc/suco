import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { NativeCommand } from "@suco/protocol";
import { hashNativeSkillIdentity, hashSkillRealPath, skillFileIdentity } from "../../skills/identity.ts";
import { makeTempDir } from "../../temp.ts";
import { buildGrokPromptBlocks } from "./mapping.ts";
import {
  GrokInputCompiler,
  GrokSkillDiscovery,
  grokRuleFilesFromInspect,
  mergeGrokOverlay,
  parseGrokInspectJson,
  type GrokInspectResult,
  type GrokSkillHandle,
} from "./skills.ts";
import type { InputPart, SkillDescriptor } from "../../skills/contract.ts";

describe("parseGrokInspectJson & grokRuleFilesFromInspect", () => {
  test("parses real-shaped inspect output, normalizes trailing slashes, and rejects malformed JSON", async (t) => {
    const tmp = makeTempDir("suco-grok-inspect-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const agentsPath = join(tmp, "AGENTS.md");
    writeFileSync(agentsPath, "# rules\n");
    const canonicalAgents = realpathSync(agentsPath);

    const parsed = parseGrokInspectJson(
      JSON.stringify({
        cwd: `${tmp}/`,
        projectRoot: `${tmp}/`,
        projectTrusted: false,
        projectInstructions: [
          { path: "/Users/me/.grok/AGENTS.md", scope: "global", fileType: "agents_md" },
          { path: agentsPath, scope: "project", fileType: "agents_md" },
        ],
        skills: [
          {
            name: "imagine",
            description: "Generate images",
            source: { type: "bundled", path: "/Users/me/.grok/bundled/skills/imagine/SKILL.md" },
            userInvocable: true,
            collidesWith: "imagine",
            invocableAs: "bundled:imagine",
          },
          {
            name: "docx",
            description: "Hidden internal skill",
            source: { type: "bundled", path: "/Users/me/.grok/bundled/skills/docx/SKILL.md" },
            userInvocable: false,
          },
        ],
      }),
    );

    assert.equal(parsed.cwd, tmp);
    assert.equal(parsed.projectRoot, tmp);
    assert.equal(parsed.projectTrusted, false);
    assert.equal(parsed.skills.length, 2);
    assert.equal(parsed.skills[0]?.invocableAs, "bundled:imagine");
    assert.equal(parsed.skills[1]?.userInvocable, false);

    assert.deepEqual(await grokRuleFilesFromInspect(parsed, tmp), [
      { path: "/Users/me/.grok/AGENTS.md", scope: "user", providers: ["grok"] },
      { path: canonicalAgents, scope: "project", providers: ["grok"] },
    ]);
    assert.deepEqual(await grokRuleFilesFromInspect(parsed, null), [
      { path: "/Users/me/.grok/AGENTS.md", scope: "user", providers: ["grok"] },
    ]);

    assert.throws(() => parseGrokInspectJson("not json"));
    assert.throws(() => parseGrokInspectJson(JSON.stringify({ skills: [], projectInstructions: [] })));
    assert.throws(() => parseGrokInspectJson(JSON.stringify({ projectTrusted: true, projectInstructions: [] })));

    // Legal trailing spaces in directory/file paths must never be stripped.
    const spaced = parseGrokInspectJson(
      JSON.stringify({
        cwd: "/work/repo /",
        projectRoot: "/work/repo /",
        projectTrusted: false,
        projectInstructions: [{ path: "/work/repo /AGENTS.md", scope: "project" }],
        skills: [
          {
            name: "s",
            description: "d",
            source: { type: "project", path: "/work/repo /SKILL.md" },
            userInvocable: true,
          },
        ],
      }),
    );
    assert.equal(spaced.cwd, "/work/repo ");
    assert.equal(spaced.projectRoot, "/work/repo ");
    assert.equal(spaced.projectInstructions[0]?.path, "/work/repo /AGENTS.md");
    assert.equal(spaced.skills[0]?.source.path, "/work/repo /SKILL.md");
  });
});

describe("GrokSkillDiscovery & overlay merge", () => {
  test("filters non-invocable skills, isolates scratch/global mode, preserves file: identity and invocableAs aliases", async (t) => {
    const tmp = makeTempDir("suco-grok-skills-");
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const projectSkill = join(tmp, "proj-skill", "SKILL.md");
    const userSkill = join(tmp, "user-skill", "SKILL.md");
    const bundledSkill = join(tmp, "bundled-imagine", "SKILL.md");
    for (const p of [projectSkill, userSkill, bundledSkill]) {
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, "# skill\n");
    }

    const inspectCalls: Array<string | null> = [];
    const inspectFixture: GrokInspectResult = {
      cwd: tmp,
      projectRoot: tmp,
      projectTrusted: true,
      projectInstructions: [],
      skills: [
        {
          name: "proj-only",
          description: "Project skill",
          source: { type: "project", path: projectSkill },
          userInvocable: true,
        },
        {
          name: "local-only",
          description: "Local skill",
          source: { type: "local", path: null },
          userInvocable: true,
        },
        {
          name: "my-user",
          description: "User skill",
          source: { type: "user", path: userSkill },
          userInvocable: true,
        },
        {
          name: "imagine",
          description: "Generate image",
          source: { type: "bundled", path: bundledSkill },
          userInvocable: true,
          collidesWith: "imagine",
          invocableAs: "bundled:imagine",
        },
        {
          name: "internal-only",
          description: "Model only",
          source: { type: "bundled", path: null },
          userInvocable: false,
        },
      ],
    };

    const initCommands: NativeCommand[] = [
      { name: "compact", description: "Compact", argumentHint: null, kind: "command", source: "grok" },
      { name: "memory", description: "Memory", argumentHint: null, kind: "command", source: "grok" },
    ];
    const sessionCommands: NativeCommand[] = [
      ...initCommands,
      { name: "deep-research", description: "Research", argumentHint: "[args]", kind: "command", source: "grok" },
      {
        name: "builtin:imagine",
        description: "Generate image",
        argumentHint: "<prompt>",
        kind: "command",
        source: "grok",
      },
      { name: "my-user", description: "Duplicate user skill", argumentHint: null, kind: "command", source: "grok" },
      // Project skill echoed by a session's ACP overlay must NEVER leak into scratch mode.
      { name: "proj-only", description: "Leaked project command", argumentHint: null, kind: "command", source: "grok" },
    ];
    const scratchSessionCommands: NativeCommand[] = [
      ...sessionCommands,
      // Colliding project skill (`imagine` alongside global `bundled:imagine`) must also stay isolated out of scratch.
      { name: "imagine", description: "Leaked project imagine", argumentHint: null, kind: "command", source: "grok" },
    ];

    let sessionConfirmed = false;
    let currentInitCommands: NativeCommand[] | null = initCommands;
    const discovery = new GrokSkillDiscovery({
      runInspect: async (cwd) => {
        inspectCalls.push(cwd);
        // Simulate real `grok inspect --json`: global `/` scan does NOT contain project skills from `tmp`.
        if (cwd === null) {
          return {
            ...inspectFixture,
            projectRoot: null,
            skills: inspectFixture.skills.filter((s) => s.source.type !== "project" && s.source.type !== "local"),
          };
        }
        return inspectFixture;
      },
      readSessionCommands: (cwd, id) => {
        if (id !== "s1") return null;
        if (cwd === "/tmp/scratch") return { commands: scratchSessionCommands, confirmed: true };
        return { commands: sessionConfirmed ? sessionCommands : initCommands, confirmed: sessionConfirmed };
      },
      readInitCommands: () => currentInitCommands,
    });

    // Global / scratch mode runs inspect with cwd=null and merges ONLY global initCommands (never session ACP overlay),
    // preventing both unseen project skills (`proj-only`) and alias-colliding project skills (`imagine`) from leaking.
    sessionConfirmed = true;
    const scratchRes = await discovery.discover({ cwd: "/tmp/scratch", scratch: true, nativeThreadId: "s1" });
    assert.deepEqual(inspectCalls, [null]);
    assert.equal(scratchRes.pendingSession, undefined);
    assert.deepEqual(
      scratchRes.skills.filter((s) => s.kind === "skill").map((s) => s.name),
      ["my-user", "imagine"],
    );
    assert.deepEqual(
      scratchRes.skills.filter((s) => s.kind === "command").map((s) => s.name),
      ["compact", "memory"],
      "scratch mode must never merge session ACP overlay commands or leaked project skills",
    );
    sessionConfirmed = false;

    currentInitCommands = null;
    const scratchPending = await discovery.discover({ cwd: "/tmp/scratch", scratch: true });
    assert.equal(scratchPending.pendingSession, true);
    currentInitCommands = initCommands;

    // Project workspace before session confirmation still sets pendingSession: true.
    const beforeSession = await discovery.discover({ cwd: tmp, nativeThreadId: "s1" });
    assert.equal(beforeSession.pendingSession, true);
    assert.equal(inspectCalls.at(-1), tmp);
    const imagineSkill = beforeSession.skills.find((s) => s.name === "imagine")!;
    assert.equal(imagineSkill.kind, "skill");
    assert.equal(imagineSkill.identity, await skillFileIdentity(bundledSkill));
    assert.deepEqual(imagineSkill.handle, {
      kind: "skill",
      slashCommand: "bundled:imagine",
      path: bundledSkill,
    });
    const localSkill = beforeSession.skills.find((s) => s.name === "local-only")!;
    assert.equal(localSkill.identity, hashNativeSkillIdentity("grok", "project", "local-only"));

    // After session available_commands_update arrives: pendingSession clears, builtin:imagine and my-user
    // merge into existing skills without duplicating as commands, and deep-research appears as command.
    sessionConfirmed = true;
    const afterSession = await discovery.discover({ cwd: tmp, nativeThreadId: "s1" });
    assert.equal(afterSession.pendingSession, undefined);
    const mergedImagine = afterSession.skills.find((s) => s.name === "imagine")!;
    assert.equal(mergedImagine.kind, "skill");
    assert.equal(mergedImagine.argumentHint, "<prompt>");
    assert.equal(mergedImagine.identity, await skillFileIdentity(bundledSkill));
    assert.equal(mergedImagine.handle.slashCommand, "bundled:imagine");
    assert.equal(
      afterSession.skills.filter((s) => s.name === "builtin:imagine" || s.name === "imagine").length,
      1,
      "builtin:imagine must merge with bundled:imagine without duplication",
    );
    assert.equal(
      afterSession.skills.filter((s) => s.name === "my-user").length,
      1,
      "same-name command must merge with inspect skill without duplication",
    );
    assert.deepEqual(
      afterSession.skills.filter((s) => s.kind === "command").map((s) => s.name),
      ["compact", "memory", "deep-research"],
    );
  });

  test("mergeGrokOverlay matches bundled: prefix directly without swallowing an independent native command of the collided name", () => {
    const baseline: SkillDescriptor<GrokSkillHandle>[] = [
      {
        name: "imagine",
        description: "Image skill",
        argumentHint: null,
        kind: "skill",
        source: "bundled",
        identity: hashSkillRealPath("/bundled/imagine/SKILL.md"),
        handle: { kind: "skill", slashCommand: "bundled:imagine", path: "/bundled/imagine/SKILL.md" },
      },
    ];
    const overlay: NativeCommand[] = [
      { name: "bundled:imagine", description: "", argumentHint: "<subject>", kind: "command", source: "grok" },
      {
        name: "imagine",
        description: "Native imagine command",
        argumentHint: "<raw>",
        kind: "command",
        source: "grok",
      },
      { name: "workflow", description: "Run workflow", argumentHint: "<name>", kind: "command", source: "grok" },
    ];
    const merged = mergeGrokOverlay(baseline, overlay);
    assert.equal(merged.length, 3);
    assert.equal(merged[0]?.kind, "skill");
    assert.equal(merged[0]?.argumentHint, "<subject>");
    assert.equal(merged[1]?.kind, "command");
    assert.equal(merged[1]?.name, "imagine");
    assert.equal(merged[2]?.kind, "command");
    assert.equal(merged[2]?.name, "workflow");
  });
});

function makeTestSkill(name: string, slashCommand = name): SkillDescriptor<GrokSkillHandle> {
  return {
    name,
    description: "",
    argumentHint: null,
    kind: "skill",
    source: slashCommand.includes(":") ? "bundled" : "user",
    identity: hashSkillRealPath(`/skills/${name}/SKILL.md`),
    handle: { kind: "skill", slashCommand, path: `/skills/${name}/SKILL.md` },
  };
}

describe("GrokInputCompiler", () => {
  const compiler = new GrokInputCompiler();

  test("matches buildGrokPromptBlocks verbatim when no skill parts are present", () => {
    const turnInput = {
      inputId: "m1",
      text: "hello world",
      attachments: [],
      conflictReminder: "[Suco: file a.ts changed]",
      handoff: { header: "=== H ===", records: [{ role: "user" as const, text: "prev" }], footer: "=== F ===" },
    };
    const opts = { sucoInstructions: "Use Suco tools", sucoServerName: "suco_abc123", sidePreface: "Side note" };
    assert.deepEqual(
      compiler.compile(
        {
          userText: turnInput.text,
          parts: [{ kind: "text", text: turnInput.text }],
          envelope: {
            handoff: turnInput.handoff,
            sidePreface: [opts.sidePreface],
            conflictReminder: turnInput.conflictReminder,
            attachments: [],
          },
        },
        { sucoInstructions: opts.sucoInstructions, sucoServerName: opts.sucoServerName },
      ),
      buildGrokPromptBlocks(turnInput, opts),
    );

    const slashInput = { ...turnInput, text: "/compact now" };
    assert.deepEqual(
      compiler.compile(
        {
          userText: slashInput.text,
          parts: [{ kind: "text", text: slashInput.text }],
          envelope: {
            handoff: slashInput.handoff,
            sidePreface: [opts.sidePreface],
            conflictReminder: slashInput.conflictReminder,
            attachments: [],
          },
        },
        { sucoInstructions: opts.sucoInstructions, sucoServerName: opts.sucoServerName },
      ),
      buildGrokPromptBlocks(slashInput, opts),
    );
  });

  test("compiles all-leading skills with alias slashCommand in block 0 and trails Suco context", () => {
    const imagine = makeTestSkill("imagine", "bundled:imagine");
    const review = makeTestSkill("review");
    const parts: InputPart<GrokSkillHandle>[] = [
      { kind: "skill", mention: { start: 0, end: 8, name: "imagine" }, descriptor: imagine },
      { kind: "text", text: " " },
      { kind: "skill", mention: { start: 9, end: 16, name: "review" }, descriptor: review },
      { kind: "text", text: " draw a sunset" },
    ];
    const blocks = compiler.compile(
      {
        userText: "$imagine $review draw a sunset",
        parts,
        envelope: { attachments: [], conflictReminder: "[Suco: conflict]" },
      },
      { sucoInstructions: "Use Suco", sucoServerName: "suco_123456" },
    );
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0], { type: "text", text: "/bundled:imagine /review draw a sunset" });
    assert.equal(blocks[1]?.type, "text");
    if (blocks[1]?.type === "text") {
      assert.ok(blocks[1].text.startsWith("=== Suco context (applies to the request above) ==="));
      assert.ok(blocks[1].text.includes('registered in this session as "suco_123456"'));
      assert.ok(blocks[1].text.includes("[Suco: conflict]"));
    }
  });

  test("compiles mid-sentence skills and non-whitespace suffixes with deduplicated slash chain in block 0", () => {
    const imagine = makeTestSkill("imagine", "bundled:imagine");
    const review = makeTestSkill("review");
    const blocks = compiler.compile({
      userText: "please use $imagine then $review and $imagine again",
      parts: [
        { kind: "text", text: "please use " },
        { kind: "skill", mention: { start: 11, end: 19, name: "imagine" }, descriptor: imagine },
        { kind: "text", text: " then " },
        { kind: "skill", mention: { start: 25, end: 32, name: "review" }, descriptor: review },
        { kind: "text", text: " and " },
        { kind: "skill", mention: { start: 37, end: 45, name: "imagine" }, descriptor: imagine },
        { kind: "text", text: " again" },
      ],
      envelope: { attachments: [] },
    });
    assert.deepEqual(blocks, [
      { type: "text", text: "/bundled:imagine /review" },
      { type: "text", text: "please use $imagine then $review and $imagine again" },
    ]);

    // Non-whitespace right after leading skill falls back to multi-block strategy so command name isn't corrupted.
    const glued = compiler.compile({
      userText: "$review，帮我看看",
      parts: [
        { kind: "skill", mention: { start: 0, end: 7, name: "review" }, descriptor: review },
        { kind: "text", text: "，帮我看看" },
      ],
      envelope: { attachments: [] },
    });
    assert.deepEqual(glued, [
      { type: "text", text: "/review" },
      { type: "text", text: "$review，帮我看看" },
    ]);
  });

  test("preserves user hand-typed leading slash command even when mid-sentence skill exists", () => {
    const review = makeTestSkill("review");
    const blocks = compiler.compile({
      userText: "/compact keep $review notes",
      parts: [
        { kind: "text", text: "/compact keep " },
        { kind: "skill", mention: { start: 14, end: 21, name: "review" }, descriptor: review },
        { kind: "text", text: " notes" },
      ],
      envelope: { attachments: [], conflictReminder: "[Suco: conflict]" },
    });
    assert.equal(blocks.length, 2);
    assert.deepEqual(blocks[0], { type: "text", text: "/compact keep $review notes" });
    assert.equal(blocks[1]?.type, "text");
    if (blocks[1]?.type === "text") {
      assert.ok(blocks[1].text.includes("[Suco: conflict]"));
    }
  });
});
