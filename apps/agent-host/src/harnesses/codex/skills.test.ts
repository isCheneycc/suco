import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { MessageSkillMention } from "@suco/protocol";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { SkillCatalog } from "../../skills/catalog.ts";
import type { InputPart } from "../../skills/contract.ts";
import { hashSkillRealPath } from "../../skills/identity.ts";
import { SkillResolutionError, SkillResolver, splitInputParts } from "../../skills/resolver.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import { type HarnessEvent, SteerRejected } from "../contract.ts";
import { CodexAdapter, CodexSession } from "./adapter.ts";
import { CodexInputCompiler, CodexSkillDiscovery, type CodexSkillHandle, parseCodexSkillsList } from "./skills.ts";

function makeSession(
  resolveTurnParts: (
    cwd: string,
    text: string,
    skills?: readonly MessageSkillMention[],
  ) => Promise<InputPart<CodexSkillHandle>[]>,
  options: { sidePreface?: string | null } = {},
) {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      if (method === "turn/start") return { turn: { id: "turn-1" } };
      if (method === "turn/steer") return {};
      return {};
    },
  };
  const adapter = {
    log: () => {},
    forget: () => {},
    closing: () => {},
    resolveSelection: () => ({ model: "gpt-6-luna", effort: "low", serviceTier: "default" }),
    inputCompiler: new CodexInputCompiler(),
    resolveTurnParts,
  };
  const events: HarnessEvent[] = [];
  const session = new CodexSession(
    adapter as never,
    server as never,
    "codex-thread-1",
    {
      threadId: "t1",
      cwd: "/repo",
      resume: null,
      selection: { provider: "codex", model: "gpt-6-luna", effort: "low", speed: null, ultracode: false },
      permissionMode: "ask",
      suco: null,
      onEvent: (e) => events.push(e),
    },
    null,
    options.sidePreface ?? null,
  );
  return { session, requests, events };
}

test("Codex startTurn and steerTurn compile verified structured skill items while keeping hand-typed $name as plain text", async () => {
  const resolvedCalls: Array<{ cwd: string; text: string; skills: readonly MessageSkillMention[] | undefined }> = [];
  const { session, requests } = makeSession(
    async (cwd, text, skills) => {
      resolvedCalls.push({ cwd, text, skills });
      if (!skills || skills.length === 0) return text ? [{ kind: "text", text }] : [];
      return splitInputParts<CodexSkillHandle>(
        text,
        skills.map((mention) => ({
          mention,
          descriptor: {
            name: mention.name,
            description: "Deploy",
            argumentHint: null,
            kind: "skill",
            source: "repo",
            identity: `file:${"a".repeat(32)}`,
            handle: { path: "/repo/.agents/skills/deploy/SKILL.md", scope: "repo", pluginId: null },
          },
        })),
      );
    },
    { sidePreface: "=== Side chat ===" },
  );

  const skillMention: MessageSkillMention = {
    start: 4,
    end: 11,
    name: "deploy",
    source: "repo",
  };

  // Explicit skill + attachment + side preface + conflict reminder in turn/start
  await session.startTurn({
    inputId: "in-1",
    text: "run $deploy now",
    skills: [skillMention],
    conflictReminder: "Parallel edit note",
    attachments: [{ kind: "file", name: "spec.md", mime: "text/markdown", path: "/repo/spec.md" }],
  });
  const startReq = requests.find((r) => r.method === "turn/start");
  assert.ok(startReq);
  const startInput = startReq.params.input as Array<Record<string, unknown>>;
  assert.equal(startInput[0]?.type, "text");
  assert.match(String(startInput[0]?.text), /=== Side chat ===[\s\S]*Parallel edit note[\s\S]*run \$deploy now/);
  assert.match(String(startInput[0]?.text), /Attached files \(read them from these paths\):/);
  assert.deepEqual(startInput[1], {
    type: "skill",
    name: "deploy",
    path: "/repo/.agents/skills/deploy/SKILL.md",
  });
  assert.equal(resolvedCalls[0]?.text, "run $deploy now", "resolves against raw user text before envelope wrapping");

  // Notify turn/started so mapper tracks the active turn before steering
  session.handle({
    method: "turn/started",
    params: { threadId: "codex-thread-1", turn: { id: "turn-1", status: "inProgress", items: [], error: null } },
  } as never);

  // Steer with verified skill attaches structured skill item
  await session.steerTurn({
    inputId: "in-2",
    text: "also $deploy",
    skills: [{ start: 5, end: 12, name: "deploy" }],
    attachments: [],
  });
  const steerReq = requests.find((r) => r.method === "turn/steer");
  assert.ok(steerReq);
  assert.deepEqual(steerReq.params.input, [
    { type: "text", text: "also $deploy", text_elements: [] },
    { type: "skill", name: "deploy", path: "/repo/.agents/skills/deploy/SKILL.md" },
  ]);

  // Complete turn 1 and send hand-typed `$deploy` with empty skills: []
  session.handle({
    method: "turn/completed",
    params: { threadId: "codex-thread-1", turn: { id: "turn-1", status: "completed", items: [], error: null } },
  } as never);
  await session.startTurn({
    inputId: "in-3",
    text: "hand-typed $deploy",
    skills: [],
    attachments: [],
  });
  const plainReq = requests.filter((r) => r.method === "turn/start")[1];
  assert.deepEqual(plainReq?.params.input, [{ type: "text", text: "hand-typed $deploy", text_elements: [] }]);
});

test("Codex startTurn rejects pre-dispatch resolution failures without calling turn/start or authorize", async () => {
  let authorized = false;
  const { session, requests } = makeSession(async () => {
    throw new Error("skills/list failed");
  });
  await assert.rejects(
    () =>
      session.startTurn(
        {
          inputId: "in-fail",
          text: "$deploy",
          skills: [{ start: 0, end: 7, name: "deploy" }],
          attachments: [],
        },
        () => {
          authorized = true;
        },
      ),
    /skills\/list failed/,
  );
  assert.equal(authorized, false, "must fail before authorization/dispatch");
  assert.equal(requests.length, 0, "must not send turn/start when resolution fails");
});

test("CodexSkillDiscovery preserves same-name repo & user skills via delayed dedup and CodexInputCompiler deduplicates outbound UserInput", async (t) => {
  const dir = makeTempDir("suco-codex-verify-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoSkill = join(dir, ".agents/skills/deploy/SKILL.md");
  const userSkill = join(dir, "user-skills/deploy/SKILL.md");
  const disabledSkill = join(dir, ".agents/skills/off/SKILL.md");
  mkdirSync(join(dir, ".agents/skills/deploy"), { recursive: true });
  mkdirSync(join(dir, "user-skills/deploy"), { recursive: true });
  mkdirSync(join(dir, ".agents/skills/off"), { recursive: true });
  writeFileSync(repoSkill, "---\nname: deploy\n---\n");
  writeFileSync(userSkill, "---\nname: deploy\n---\n");
  writeFileSync(disabledSkill, "---\nname: off\n---\n");

  const payload = {
    data: [
      {
        cwd: dir,
        skills: [
          { name: "deploy", description: "User deploy", path: userSkill, scope: "user", enabled: true },
          { name: "deploy", description: "Repo deploy", path: repoSkill, scope: "repo", enabled: true },
          { name: "off", description: "Disabled", path: disabledSkill, scope: "repo", enabled: false },
        ],
        errors: [],
      },
    ],
  };

  const fakeBinDir = makeTempDir("suco-codex-bin-");
  t.after(() => rmSync(fakeBinDir, { recursive: true, force: true }));
  const binPath = join(fakeBinDir, "codex");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
const readline = require("node:readline");
if (process.argv.includes("--version")) { process.stdout.write("codex-cli 0.175.0\\n"); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + "\\n");
  else if (msg.method === "account/read") process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt", email: "test@example.com" }, requiresOpenaiAuth: false } }) + "\\n");
  else if (msg.method === "skills/list") process.stdout.write(JSON.stringify({ id: msg.id, result: ${JSON.stringify(payload)} }) + "\\n");
});
`,
    { mode: 0o755 },
  );

  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  const realAdapter = new CodexAdapter({
    processes,
    log: () => {},
    path: async () => `${fakeBinDir}:${process.env.PATH ?? ""}`,
    clientVersion: "0.0.0-test",
  });
  t.after(async () => {
    await realAdapter.close();
    db.close();
  });

  const status = await realAdapter.detect();
  assert.equal(status.state, "ready");

  // 1. Delayed dedup keeps BOTH repo and user skills (repo ordered first) without leaking raw path
  const listed = await realAdapter.commandsForDirectory(dir);
  assert.equal(listed.error, null);
  const deployCmds = listed.commands.filter((c) => c.name === "deploy");
  assert.equal(deployCmds.length, 2, "delayed dedup preserves both repo and user same-name skills");
  assert.equal(deployCmds[0]?.source, "repo", "repo scope ordered ahead of user scope");
  assert.equal(deployCmds[1]?.source, "user");
  assert.ok(deployCmds[0]?.identity && /^file:[a-f0-9]{32}$/.test(deployCmds[0].identity));
  assert.notEqual(deployCmds[0]?.identity, deployCmds[1]?.identity);
  assert.ok(!JSON.stringify(listed.commands).includes(dir), "raw machine path must never leak into NativeCommand");
  assert.equal(
    listed.commands.find((c) => c.name === "off"),
    undefined,
    "disabled skill filtered out",
  );

  // 2. resolveTurnParts + CodexInputCompiler resolves exact identity (even user skill!) and deduplicates
  const dupText = "$deploy and $deploy";
  const parts = await realAdapter.resolveTurnParts(dir, dupText, [
    { start: 0, end: 7, name: "deploy", identity: deployCmds[1]!.identity },
    { start: 12, end: 19, name: "deploy", identity: deployCmds[1]!.identity },
  ]);
  const compiled = realAdapter.inputCompiler.compile({
    userText: dupText,
    parts,
    envelope: { attachments: [] },
  });
  assert.deepEqual(compiled, [
    { type: "text", text: dupText, text_elements: [] },
    { type: "skill", name: "deploy", path: userSkill },
  ]);

  // 3. Identity mismatch rejects cleanly instead of substituting
  await assert.rejects(
    () =>
      realAdapter.resolveTurnParts(dir, "$deploy", [
        { start: 0, end: 7, name: "deploy", identity: `file:${"f".repeat(32)}` },
      ]),
    /source does not match/,
  );

  // 4. Disabled / missing skill rejects cleanly
  await assert.rejects(
    () => realAdapter.resolveTurnParts(dir, "$off", [{ start: 0, end: 4, name: "off" }]),
    /unavailable or disabled/,
  );

  // R1-14: Codex entries without a file path are excluded at discovery time so catalog and compiler never diverge
  const parsedList = await parseCodexSkillsList([
    { name: "pathless", description: "No path", scope: "user", enabled: true },
    { name: "valid", description: "Has path", scope: "repo", path: repoSkill, enabled: true },
  ]);
  assert.deepEqual(
    parsedList.map((d) => d.name),
    ["valid"],
  );
});

test("Codex steerTurn distinguishes SkillResolutionError(skill_unavailable) from discovery failure (skill_check_failed)", async () => {
  const { session, requests } = makeSession(async () => {
    throw new SkillResolutionError('Skill "deploy" is unavailable', "skill_unavailable");
  });
  session.handle({
    method: "turn/started",
    params: { threadId: "codex-thread-1", turn: { id: "turn-1", status: "inProgress", items: [], error: null } },
  } as never);
  await assert.rejects(
    () =>
      session.steerTurn({
        inputId: "steer-bad",
        text: "$deploy",
        skills: [{ start: 0, end: 7, name: "deploy" }],
        attachments: [],
      }),
    (err: unknown) => err instanceof SteerRejected && err.pauseReason === "skill_unavailable",
  );
  assert.equal(requests.length, 0, "turn/steer must not be sent when resolution fails");

  const { session: errSession, requests: errRequests } = makeSession(async () => {
    throw new Error("codex skills/list transport failure");
  });
  errSession.handle({
    method: "turn/started",
    params: { threadId: "codex-thread-1", turn: { id: "turn-1", status: "inProgress", items: [], error: null } },
  } as never);
  await assert.rejects(
    () =>
      errSession.steerTurn({
        inputId: "steer-err",
        text: "$deploy",
        skills: [{ start: 0, end: 7, name: "deploy" }],
        attachments: [],
      }),
    (err: unknown) => err instanceof SteerRejected && err.pauseReason === "skill_check_failed",
  );
  assert.equal(errRequests.length, 0);
});

test("R1-16: CodexSkillDiscovery + SkillCatalog redacts backticks, file:/// URIs, and quoted paths with spaces", async () => {
  const discovery = new CodexSkillDiscovery(async (cwd) => ({
    data: [
      {
        cwd,
        skills: [],
        errors: [
          { path: "/data/shared/private/SKILL.md", message: "broken in `/data/shared/private/SKILL.md`" },
          { path: "/data/shared/private/SKILL.md", message: "cannot open file:///data/shared/private/SKILL.md" },
          { path: "/Data Warehouse/private/file.md", message: "failed to open '/Data Warehouse/private/file.md'" },
          { path: `${cwd}/.agents/skills/local/SKILL.md`, message: "bad yaml" },
          { path: "bad/SKILL.md", message: "missing description" },
        ],
      },
    ],
  }));
  const catalog = new SkillCatalog({ ttlMs: 1_000 });
  catalog.register(discovery);
  const listed = await catalog.list("codex", { cwd: "/work/repo" });
  assert.equal(
    listed.error,
    [
      "<path>: broken in `<path>`",
      "<path>: cannot open <path>",
      "<path>: failed to open '<path>'",
      ".agents/skills/local/SKILL.md: bad yaml",
      "bad/SKILL.md: missing description",
    ].join("\n"),
  );
  assert.ok(!listed.error?.includes("/data/shared"));
  assert.ok(!listed.error?.includes("/Data Warehouse"));

  // Quoted path containing another quote type (e.g. O'Brien) WITHOUT any structured e.path (both return and throw paths)
  const noPathDiscovery = new CodexSkillDiscovery(async (cwd) => {
    if (cwd === "/work/throw") {
      throw new Error(`failed to open "/Data Warehouse/O'Brien/SKILL.md"`);
    }
    return {
      data: [
        {
          cwd,
          skills: [],
          errors: [{ message: `failed to open "/Data Warehouse/O'Brien/SKILL.md"` }],
        },
      ],
    };
  });
  const catalog2 = new SkillCatalog({ ttlMs: 1_000 });
  catalog2.register(noPathDiscovery);
  const listedNoPath = await catalog2.list("codex", { cwd: "/work/repo" });
  assert.equal(listedNoPath.error, '<workspace>: failed to open "<path>"');
  await assert.rejects(
    () => catalog2.list("codex", { cwd: "/work/throw" }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'failed to open "<path>"');
      return true;
    },
  );
});

test("R1-15: pinned project file identity missing under discovery error classifies as skill_check_failed even when same-name user skill exists", async () => {
  const projId = hashSkillRealPath("/work/repo/.agents/skills/shared/SKILL.md");
  const userPath = "/fake/user/shared/SKILL.md";
  const discovery = new CodexSkillDiscovery(async (cwd) => ({
    data: [
      {
        cwd,
        skills: [{ name: "shared", description: "User shared", scope: "user", path: userPath, enabled: true }],
        errors: [{ path: `${cwd}/.agents/skills/shared/SKILL.md`, message: "permission denied" }],
      },
    ],
  }));
  const catalog = new SkillCatalog({ ttlMs: 1_000 });
  catalog.register(discovery);
  const resolver = new SkillResolver(catalog);
  const res = await resolver.resolveMentions("codex", { cwd: "/work/repo", fresh: true }, "run $shared", [
    { start: 4, end: 11, name: "shared", identity: projId, source: "repo" },
  ]);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.failureKind, "skill_check_failed");
    assert.match(res.error, /permission denied/);
  }
});

test("Codex /goal with explicitly selected skills rejects pre-dispatch without calling thread/goal/set", async () => {
  let authorized = false;
  const { session, requests } = makeSession(async () => []);
  await assert.rejects(
    () =>
      session.startTurn(
        {
          inputId: "goal-skill",
          text: "/goal $deploy",
          skills: [{ start: 6, end: 13, name: "deploy" }],
          attachments: [],
        },
        () => {
          authorized = true;
        },
      ),
    /\/goal cannot invoke explicitly selected skills/,
  );
  assert.equal(authorized, false);
  assert.equal(requests.length, 0);
});
