import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { MessageSkillMention } from "@suco/protocol";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import type { HarnessEvent } from "../contract.ts";
import { CodexAdapter, CodexSession } from "./adapter.ts";

function makeSession(
  verifyTurnSkills: (
    cwd: string,
    text: string,
    skills?: readonly MessageSkillMention[],
  ) => Promise<Array<{ type: "skill"; name: string; path: string }>>,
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
    verifyTurnSkills,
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

test("Codex startTurn and steerTurn attach verified structured skill items while keeping hand-typed $name as plain text", async () => {
  const verifiedCalls: Array<{ cwd: string; text: string; skills: readonly MessageSkillMention[] | undefined }> = [];
  const { session, requests } = makeSession(
    async (cwd, text, skills) => {
      verifiedCalls.push({ cwd, text, skills });
      if (!skills || skills.length === 0) return [];
      return skills
        .filter((s) => s.name === "deploy")
        .map((s) => ({ type: "skill" as const, name: s.name, path: "/repo/.agents/skills/deploy/SKILL.md" }));
    },
    { sidePreface: "=== Side chat ===" },
  );

  const skillMention: MessageSkillMention = {
    start: 4,
    end: 11,
    name: "deploy",
    invocation: { kind: "skill", source: "repo" },
  };

  // Explicit skill + attachment + side preface in turn/start
  await session.startTurn({
    inputId: "in-1",
    text: "run $deploy now",
    skills: [skillMention],
    attachments: [{ kind: "file", name: "spec.md", mime: "text/markdown", path: "/repo/spec.md" }],
  });
  const startReq = requests.find((r) => r.method === "turn/start");
  assert.ok(startReq);
  const startInput = startReq.params.input as Array<Record<string, unknown>>;
  assert.equal(startInput[0]?.type, "text");
  assert.match(String(startInput[0]?.text), /=== Side chat ===[\s\S]*run \$deploy now/);
  assert.match(String(startInput[0]?.text), /Attached files \(read them from these paths\):/);
  assert.deepEqual(startInput[1], {
    type: "skill",
    name: "deploy",
    path: "/repo/.agents/skills/deploy/SKILL.md",
  });
  assert.equal(verifiedCalls[0]?.text, "run $deploy now", "verifies against raw user text before preface wrapping");

  // Notify turn/started so mapper tracks the active turn before steering
  session.handle({
    method: "turn/started",
    params: { threadId: "codex-thread-1", turn: { id: "turn-1", status: "inProgress", items: [], error: null } },
  } as never);

  // Steer with verified skill attaches structured skill item
  await session.steerTurn({
    inputId: "in-2",
    text: "also $deploy",
    skills: [{ start: 5, end: 12, name: "deploy", invocation: { kind: "skill" } }],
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

test("Codex startTurn rejects pre-dispatch verification failures without calling turn/start or authorize", async () => {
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
          skills: [{ start: 0, end: 7, name: "deploy", invocation: { kind: "skill" } }],
          attachments: [],
        },
        () => {
          authorized = true;
        },
      ),
    /skills\/list failed/,
  );
  assert.equal(authorized, false, "must fail before authorization/dispatch");
  assert.equal(requests.length, 0, "must not send turn/start when verification fails");
});

test("CodexAdapter.verifyTurnSkills uses Host-verified repo/user paths, enforces enabled & source, deduplicates, and ignores untrusted paths", async (t) => {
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
  assert.equal(realAdapter.capabilities.skillPosition, "anywhere");
  t.after(async () => {
    await realAdapter.close();
    db.close();
  });

  const status = await realAdapter.detect();
  assert.equal(status.state, "ready");

  // 1. commandsForDirectory exposes opaque identity and never leaks raw path
  const listed = await realAdapter.commandsForDirectory(dir);
  assert.equal(listed.error, null);
  const deployCmd = listed.commands.find((c) => c.name === "deploy");
  assert.ok(deployCmd);
  assert.equal(deployCmd.source, "repo", "repo scope wins over user scope");
  assert.ok(deployCmd.identity && /^file:[a-f0-9]{32}$/.test(deployCmd.identity), "opaque file identity");
  assert.ok(!JSON.stringify(listed.commands).includes(dir), "raw machine path must never leak into NativeCommand");
  assert.equal(
    listed.commands.find((c) => c.name === "off"),
    undefined,
    "disabled skill filtered out",
  );

  // 2. verifyTurnSkills resolves repo path, deduplicates repeated mentions with matching identity, and rejects invalid/changed mentions (R1-1)
  const dupText = "$deploy and $deploy";
  const verified = await realAdapter.verifyTurnSkills(dir, dupText, [
    {
      start: 0,
      end: 7,
      name: "deploy",
      invocation: { kind: "skill", source: "repo", provider: "codex", identity: deployCmd.identity },
    },
    {
      start: 12,
      end: 19,
      name: "deploy",
      invocation: { kind: "skill", source: "repo", provider: "codex", identity: deployCmd.identity },
    },
  ]);
  assert.deepEqual(verified, [{ type: "skill", name: "deploy", path: repoSkill }]);

  // 3. Identity mismatch (same name + same repo scope, different file on disk) MUST reject instead of substituting (R1-1)
  await assert.rejects(
    () =>
      realAdapter.verifyTurnSkills(dir, "$deploy", [
        {
          start: 0,
          end: 7,
          name: "deploy",
          invocation: { kind: "skill", source: "repo", provider: "codex", identity: `file:${"f".repeat(32)}` },
        },
      ]),
    /changed on disk/,
  );

  // 4. V1: glued `$deploy$deploy` or `$deployabc` or `foo$deploy` MUST reject; natural CJK punctuation passes
  await assert.rejects(
    () =>
      realAdapter.verifyTurnSkills(dir, "$deploy$deploy", [
        {
          start: 0,
          end: 7,
          name: "deploy",
          invocation: { kind: "skill", provider: "codex", identity: deployCmd.identity },
        },
        {
          start: 7,
          end: 14,
          name: "deploy",
          invocation: { kind: "skill", provider: "codex", identity: deployCmd.identity },
        },
      ]),
    /cleanly separated/,
  );
  await assert.rejects(
    () =>
      realAdapter.verifyTurnSkills(dir, "$deployabc", [
        {
          start: 0,
          end: 7,
          name: "deploy",
          invocation: { kind: "skill", provider: "codex", identity: deployCmd.identity },
        },
      ]),
    /cleanly separated/,
  );
  await assert.rejects(
    () =>
      realAdapter.verifyTurnSkills(dir, "foo$deploy", [
        {
          start: 3,
          end: 10,
          name: "deploy",
          invocation: { kind: "skill", provider: "codex", identity: deployCmd.identity },
        },
      ]),
    /cleanly separated/,
  );
  const punctVerified = await realAdapter.verifyTurnSkills(dir, "$deploy。", [
    {
      start: 0,
      end: 7,
      name: "deploy",
      invocation: { kind: "skill", provider: "codex", identity: deployCmd.identity },
    },
  ]);
  assert.deepEqual(punctVerified, [{ type: "skill", name: "deploy", path: repoSkill }]);

  // 4. Disabled / missing skill MUST reject instead of silently sending raw text (R1-1)
  await assert.rejects(
    () =>
      realAdapter.verifyTurnSkills(dir, "$off", [
        { start: 0, end: 4, name: "off", invocation: { kind: "skill", provider: "codex" } },
      ]),
    /unavailable or disabled/,
  );

  // 5. Source mismatch ("user" requested when "repo" won) MUST reject (R1-1)
  await assert.rejects(
    () =>
      realAdapter.verifyTurnSkills(dir, "$deploy", [
        { start: 0, end: 7, name: "deploy", invocation: { kind: "skill", source: "user", provider: "codex" } },
      ]),
    /source changed/,
  );

  // 6. Non-codex provider or skillFile MUST reject (R1-1)
  await assert.rejects(
    () =>
      realAdapter.verifyTurnSkills(dir, "@.agents/skills/deploy/SKILL.md", [
        {
          start: 0,
          end: "@.agents/skills/deploy/SKILL.md".length,
          name: "deploy",
          invocation: { kind: "skillFile", path: ".agents/skills/deploy/SKILL.md" },
        },
      ]),
    /not a native Codex skill/,
  );
});

test("Codex steerTurn converts pre-dispatch skill verification failure into SteerRejected", async () => {
  const { SteerRejected } = await import("../contract.ts");
  const { session, requests } = makeSession(async () => {
    throw new Error('Skill "deploy" changed on disk');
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
        skills: [{ start: 0, end: 7, name: "deploy", invocation: { kind: "skill", provider: "codex" } }],
        attachments: [],
      }),
    (err: unknown) => err instanceof SteerRejected && /changed on disk/.test(err.message),
  );
  assert.equal(requests.length, 0, "turn/steer must not be sent when verification fails");
});

test("R1-1: Codex /goal with explicitly selected skills rejects pre-dispatch without calling thread/goal/set", async () => {
  let authorized = false;
  const { session, requests } = makeSession(async () => [{ type: "skill", name: "deploy", path: "/repo/SKILL.md" }]);
  await assert.rejects(
    () =>
      session.startTurn(
        {
          inputId: "goal-skill",
          text: "/goal $deploy",
          skills: [{ start: 6, end: 13, name: "deploy", invocation: { kind: "skill", provider: "codex" } }],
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
