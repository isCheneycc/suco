import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import type { ModelSelection } from "@suco/protocol";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import type { SkillDiscovery } from "../skills/contract.ts";
import { hashSkillRealPath } from "../skills/identity.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { SessionManager } from "./manager.ts";
import { queuePrepareHandler } from "./queuePrepare.ts";

const CODEX: ModelSelection = { provider: "codex", model: "gpt-6-luna", effort: null, speed: null, ultracode: false };
const AGY: ModelSelection = {
  provider: "antigravity",
  model: "gemini-4-hydrogen",
  effort: null,
  speed: null,
  ultracode: false,
};

async function waitFor(fn: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

test("queued Codex selections reach Antigravity as confirmed skills or intact plain text", async (t) => {
  const scratch = makeTempDir("suco-qprep-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");

  const sharedId = hashSkillRealPath("/repo/.agents/skills/shared/SKILL.md");
  const codexOnlyId = hashSkillRealPath("/repo/.agents/skills/codex-only/SKILL.md");

  const codexDiscovery: SkillDiscovery<string> = {
    provider: "codex",
    async discover() {
      return {
        skills: [
          {
            name: "shared",
            description: "Shared",
            argumentHint: null,
            kind: "skill",
            source: "repo",
            identity: sharedId,
            handle: "/repo/.agents/skills/shared/SKILL.md",
          },
          {
            name: "codex-only",
            description: "Only Codex",
            argumentHint: null,
            kind: "skill",
            source: "repo",
            identity: codexOnlyId,
            handle: "/repo/.agents/skills/codex-only/SKILL.md",
          },
        ],
        error: null,
      };
    },
  };
  const agyDiscovery: SkillDiscovery<string> = {
    provider: "antigravity",
    async discover() {
      return {
        skills: [
          {
            name: "shared",
            description: "Shared",
            argumentHint: null,
            kind: "skill",
            source: "project",
            identity: sharedId,
            handle: "native:shared",
          },
        ],
        pendingSession: true,
        error: null,
      };
    },
  };

  const codex = Object.assign(new FakeAdapter({ provider: "codex", displayName: "Codex" }), {
    skillDiscovery: codexDiscovery,
  });
  const agy = Object.assign(new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" }), {
    skillDiscovery: agyDiscovery,
  });

  const orchestrator = new Orchestrator(db, {
    scratchRoot: scratch,
  });
  const providers = new ProviderRegistry([codex, agy], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  t.after(async () => {
    await sessions.stop();
    await providers.stop();
    db.close();
  });

  await Promise.all([providers.refresh("codex"), providers.refresh("antigravity")]);
  sessions.start();

  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `c-${++seq}`, command });

  run({
    type: "thread.create",
    threadId: "t1",
    projectId: null,
    title: "Cross-model queue",
    model: CODEX,
    permissionMode: "ask",
  });
  // Turn 1 running on Codex
  run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "first", skills: [] });
  await waitFor(() => codex.sessions.some((s) => s.turnId !== null));

  // Queue 1: shared skill; Queue 2: codex-only skill
  run({
    type: "thread.sendMessage",
    threadId: "t1",
    messageId: "m-shared",
    text: "use $shared",
    skills: [{ start: 4, end: 11, name: "shared", identity: sharedId }],
  });
  run({
    type: "thread.sendMessage",
    threadId: "t1",
    messageId: "m-only",
    text: "use $codex-only",
    skills: [{ start: 4, end: 15, name: "codex-only", identity: codexOnlyId }],
  });

  // Switch thread model to Antigravity while turn 1 is still running
  run({ type: "thread.setModel", threadId: "t1", model: AGY });

  // Finish turn 1 -> m-shared should pass through to Antigravity without pausing!
  codex.sessions[0]!.reply("done 1");
  await waitFor(() => agy.sessions.some((s) => s.turns.length === 1));
  const agyTurn = agy.sessions[0]!.turns[0]!;
  assert.equal(agyTurn.inputId, "m-shared");
  assert.equal(
    agyTurn.parts?.some((p) => p.kind === "skill" && p.descriptor.name === "shared"),
    true,
  );

  agy.sessions[0]!.reply("done 2");
  await waitFor(() => agy.sessions[0]!.turns.length === 2);
  assert.deepEqual(agy.sessions[0]!.turns[1]?.parts, [{ kind: "text", text: "use $codex-only" }]);
  assert.equal(orchestrator.readModel.queue("t1").length, 0);
});

test("R1-3: stop and permissionMode change during async resolveMentions are re-checked before startTurn delivery", async (t) => {
  const scratch = makeTempDir("suco-qprep-r1-3-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  const demoId = hashSkillRealPath("/repo/.agents/skills/demo/SKILL.md");

  let gateResolve!: () => void;
  let onLookupStarted!: () => void;
  const lookupStarted = new Promise<void>((r) => {
    onLookupStarted = r;
  });
  const lookupGate = new Promise<void>((r) => {
    gateResolve = r;
  });

  const codex = Object.assign(new FakeAdapter({ provider: "codex", displayName: "Codex" }), {
    skillDiscovery: {
      provider: "codex" as const,
      async discover() {
        onLookupStarted();
        await lookupGate;
        return {
          skills: [
            {
              name: "demo",
              description: "Demo",
              argumentHint: null,
              kind: "skill" as const,
              source: "repo",
              identity: demoId,
              handle: "/repo/.agents/skills/demo/SKILL.md",
            },
          ],
          error: null,
        };
      },
    },
  });

  const orchestrator = new Orchestrator(db, { scratchRoot: scratch });
  const providers = new ProviderRegistry([codex], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  t.after(async () => {
    gateResolve();
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await providers.refresh("codex");
  sessions.start();

  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `cr3-${++seq}`, command });

  run({
    type: "thread.create",
    threadId: "t-perm",
    projectId: null,
    title: "Perm race",
    model: CODEX,
    permissionMode: "ask",
  });
  run({
    type: "thread.sendMessage",
    threadId: "t-perm",
    messageId: "m-perm",
    text: "run $demo",
    skills: [{ start: 4, end: 9, name: "demo", identity: demoId }],
  });

  await lookupStarted;
  // Tighten permission mode while resolveMentions is awaiting
  run({ type: "thread.setPermissionMode", threadId: "t-perm", permissionMode: "plan" });
  gateResolve();

  await waitFor(() => codex.sessions.some((s) => s.turns.length === 1));
  assert.equal(
    codex.sessions[0]!.turnModes[0],
    "plan",
    "turn must run under the tightened permission mode applied during async skill resolution",
  );
  codex.sessions[0]!.reply("ok");
  await sessions.idle();

  // Second half of R1-3: stopping a turn while async resolveMentions is awaiting must abort without calling startTurn
  let gate2Resolve!: () => void;
  let onLookup2!: () => void;
  const lookup2Started = new Promise<void>((r) => {
    onLookup2 = r;
  });
  const lookup2Gate = new Promise<void>((r) => {
    gate2Resolve = r;
  });
  codex.skillDiscovery.discover = async () => {
    onLookup2();
    await lookup2Gate;
    return {
      skills: [
        {
          name: "demo",
          description: "Demo",
          argumentHint: null,
          kind: "skill",
          source: "repo",
          identity: demoId,
          handle: "/repo/.agents/skills/demo/SKILL.md",
        },
      ],
      error: null,
    };
  };
  run({
    type: "thread.sendMessage",
    threadId: "t-perm",
    messageId: "m-stop",
    text: "run $demo",
    skills: [{ start: 4, end: 9, name: "demo", identity: demoId }],
  });
  await lookup2Started;
  const pendingTurn = orchestrator.readModel.activeTurn("t-perm")!;
  run({ type: "turn.interrupt", threadId: "t-perm", turnId: pendingTurn.id });
  gate2Resolve();
  await waitFor(() => orchestrator.readModel.activeTurn("t-perm") === undefined);
  await sessions.idle();
  assert.equal(codex.sessions[0]!.turns.length, 1, "stopped turn must never reach startTurn after async skill lookup");
});

for (const revokedBeforeDelivery of [true, false]) {
  test(
    "legacy queue.prepare drains exactly once and respects device grants: revoked=" + revokedBeforeDelivery,
    async (t) => {
      const scratch = makeTempDir("suco-qprep-r2-1-");
      t.after(() => rmSync(scratch, { recursive: true, force: true }));
      const db = openDatabase(":memory:");
      const sharedId = hashSkillRealPath("/repo/.agents/skills/shared/SKILL.md");

      let agyOpenCalls = 0;
      const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
      const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
      const origOpen = agy.openSession.bind(agy);
      agy.openSession = async (input) => {
        agyOpenCalls++;
        return origOpen(input);
      };
      const orchestrator = new Orchestrator(db, {
        scratchRoot: scratch,
      });
      const providers = new ProviderRegistry([codex, agy], { log: () => {}, quotaIntervalMs: 0 });
      const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
      t.after(async () => {
        await sessions.stop();
        await providers.stop();
        db.close();
      });
      await providers.refresh("codex");
      await providers.refresh("antigravity");
      sessions.start();

      let revoked = false;
      const deviceAuthorize = () => {
        if (revoked) throw new Error("device authorization revoked");
      };
      let seq = 0;
      const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"], authorize?: () => void) =>
        orchestrator.dispatch({ commandId: `cr21-${++seq}`, command }, authorize);

      run({
        type: "thread.create",
        threadId: "t-auth",
        projectId: null,
        title: "Auth",
        model: CODEX,
        permissionMode: "ask",
      });
      // Start a Codex turn first
      run({ type: "thread.sendMessage", threadId: "t-auth", messageId: "m1", text: "first" }, deviceAuthorize);
      await waitFor(() => codex.sessions.some((s) => s.turns.length === 1));

      // Switch model to Antigravity and queue a skill message while authorized
      run({ type: "thread.setModel", threadId: "t-auth", model: AGY }, deviceAuthorize);
      run(
        {
          type: "thread.sendMessage",
          threadId: "t-auth",
          messageId: "m2",
          text: "run $shared",
          skills: [{ start: 4, end: 11, name: "shared", identity: sharedId }],
        },
        deviceAuthorize,
      );

      db.prepare("UPDATE queue_entries SET preparing=1, prepare_id='legacy' WHERE id='m2'").run();
      revoked = revokedBeforeDelivery;
      codex.sessions[0]!.reply("done");
      const read = orchestrator.readModel;
      await waitFor(() => !read.activeTurn("t-auth"));
      const ws = read.requireWorkspace(read.thread("t-auth")!.workspaceId);
      const handler = queuePrepareHandler(orchestrator, providers, sessions);
      const payload = {
        threadId: "t-auth",
        entryId: "m2",
        prepareId: "legacy",
        targetProvider: "antigravity",
        workspaceId: ws.id,
        workspaceVersion: ws.version,
      };
      const context = { effectId: 1, attempt: 1 };
      const commands = await handler(payload, context);
      assert.ok(commands?.length === 1);
      assert.equal(agyOpenCalls, 0);
      for (const command of commands) run(command);
      assert.deepEqual(await handler(payload, context), []);
      if (!revoked) {
        await waitFor(() => agy.sessions.some((s) => s.turns.length === 1));
        assert.equal(agy.sessions[0]!.turns[0]?.inputId, "m2");
        return;
      }
      await sessions.idle();
      assert.equal(read.queueEntry("m2")?.pauseReason, "skill_check_failed");
      assert.equal(agyOpenCalls, 0, "revoked device must never open a native Antigravity session");
      assert.equal(
        orchestrator.readModel.nativeThreadId("t-auth", "antigravity", null),
        undefined,
        "revoked device must never persist thread.bindNative",
      );
    },
  );
}

test("partial results preserve mixed queue input and failed discovery does not block steering", async (t) => {
  const scratch = makeTempDir("suco-qprep-r1-15-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  const okId = hashSkillRealPath("/repo/.agents/skills/good/SKILL.md");
  const missingId = hashSkillRealPath("/repo/.agents/skills/broken/SKILL.md");

  let discoveryMode: "partial_error" | "throw" | "clean_missing" = "partial_error";
  const codex = Object.assign(new FakeAdapter({ provider: "codex", displayName: "Codex" }), {
    skillDiscovery: {
      provider: "codex" as const,
      async discover() {
        if (discoveryMode === "throw") throw new Error("codex app-server crashed");
        return {
          skills: [
            {
              name: "good",
              description: "Good",
              argumentHint: null,
              kind: "skill" as const,
              source: "repo",
              identity: okId,
              handle: "/repo/.agents/skills/good/SKILL.md",
            },
          ],
          error: discoveryMode === "partial_error" ? "broken/SKILL.md: unreadable" : null,
        };
      },
    },
  });

  const orchestrator = new Orchestrator(db, {
    scratchRoot: scratch,
  });
  const providers = new ProviderRegistry([codex], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  t.after(async () => {
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await providers.refresh("codex");
  sessions.start();

  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `c15-${++seq}`, command });

  run({
    type: "thread.create",
    threadId: "t-15",
    projectId: null,
    title: "R1-15",
    model: CODEX,
    permissionMode: "ask",
  });

  run({
    type: "queue.restore",
    threadId: "t-15",
    entries: [
      {
        messageId: "m-mixed",
        text: "use $broken and $good",
        resources: [],
        references: [],
        skills: [
          { start: 4, end: 11, name: "broken", identity: missingId },
          { start: 16, end: 21, name: "good", identity: okId },
        ],
        position: 1,
        pauseReason: null,
      },
    ],
  });
  await waitFor(() => codex.sessions.some((s) => s.turns.length === 1));
  const session = codex.sessions[0]!;
  assert.deepEqual(
    session.turns[0]?.parts?.map((p) => (p.kind === "text" ? p.text : p.descriptor.name)),
    ["use $broken and ", "good"],
  );
  discoveryMode = "throw";
  run({
    type: "thread.sendMessage",
    threadId: "t-15",
    messageId: "m-steer-err",
    text: "steer $broken",
    skills: [{ start: 6, end: 13, name: "broken", identity: missingId }],
  });
  run({ type: "queue.sendNow", threadId: "t-15", messageId: "m-steer-err" });
  await waitFor(() => session.steers.length === 1);
  assert.deepEqual(session.steers[0]?.parts, [{ kind: "text", text: "steer $broken" }]);
  discoveryMode = "clean_missing";
  run({
    type: "thread.sendMessage",
    threadId: "t-15",
    messageId: "m-steer-unavail",
    text: "steer $broken",
    skills: [{ start: 6, end: 13, name: "broken", identity: missingId }],
  });
  run({ type: "queue.sendNow", threadId: "t-15", messageId: "m-steer-unavail" });
  await waitFor(() => session.steers.length === 2);
  assert.deepEqual(session.steers[1]?.parts, [{ kind: "text", text: "steer $broken" }]);
  session.reply("done");
  await sessions.idle();
});
