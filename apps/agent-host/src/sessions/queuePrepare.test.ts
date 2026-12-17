import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import type { ModelSelection } from "@suco/protocol";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { EffectWorker } from "../orchestration/effects.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import type { SkillDiscovery } from "../skills/contract.ts";
import { hashSkillRealPath } from "../skills/identity.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { SessionManager } from "./manager.ts";
import { QUEUE_PREPARE_EFFECT, queuePrepareHandler, queuePrepareReactor } from "./queuePrepare.ts";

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

test("queue.prepare outbox passes shared skill across Codex -> Antigravity and pauses missing skill without failing turn", async (t) => {
  const scratch = makeTempDir("suco-qprep-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");

  const sharedId = hashSkillRealPath("/repo/.agents/skills/shared/SKILL.md");
  const codexOnlyId = hashSkillRealPath("/repo/.agents/skills/codex-only/SKILL.md");

  const codexDiscovery: SkillDiscovery<string> = {
    provider: "codex",
    requiresWorkspace: false,
    async discoverWorkspace() {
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
    requiresWorkspace: false,
    async discoverWorkspace() {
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
    reactor: (event) => queuePrepareReactor(event),
  });
  const providers = new ProviderRegistry([codex, agy], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: {
      [QUEUE_PREPARE_EFFECT]: queuePrepareHandler(orchestrator, providers, sessions),
    },
    localKinds: [QUEUE_PREPARE_EFFECT],
  });
  t.after(async () => {
    await effects.stop();
    await sessions.stop();
    await providers.stop();
    db.close();
  });

  await Promise.all([providers.refresh("codex"), providers.refresh("antigravity")]);
  effects.start();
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

  // Finish turn 1 -> m-shared should auto-prepare & pass through to Antigravity without pausing!
  codex.sessions[0]!.reply("done 1");
  await waitFor(() => agy.sessions.some((s) => s.turns.length === 1));
  const agyTurn = agy.sessions[0]!.turns[0]!;
  assert.equal(agyTurn.inputId, "m-shared");
  assert.equal(
    agyTurn.parts?.some((p) => p.kind === "skill" && p.descriptor.name === "shared"),
    true,
  );

  // Finish turn 2 -> m-only should fail preparation and pause with `skill_unavailable` (NOT create a failed turn)
  agy.sessions[0]!.reply("done 2");
  await waitFor(() => orchestrator.readModel.queueEntry("m-only")?.pauseReason === "skill_unavailable");
  assert.equal(orchestrator.readModel.activeTurn("t1"), undefined);
  assert.equal(
    orchestrator.readModel.turnsFrom("t1").length,
    2,
    "unavailable skill must pause in queue, never create failed turn",
  );
});

test("R1-4: queue.prepare opens session overlay before dequeue so empty live overlay pauses cleanly without failed turn", async (t) => {
  const scratch = makeTempDir("suco-qprep-overlay-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  const sharedId = hashSkillRealPath("/repo/.agents/skills/shared/SKILL.md");

  let openNativeId: string | null = null;
  const agy = new FakeAdapter({
    provider: "antigravity",
    displayName: "Antigravity",
  });
  const origOpen = agy.openSession.bind(agy);
  agy.openSession = async (input) => {
    const s = await origOpen(input);
    openNativeId = s.nativeThreadId;
    return s;
  };
  const agyWithDiscovery = Object.assign(agy, {
    skillDiscovery: {
      provider: "antigravity" as const,
      requiresWorkspace: false,
      async discoverWorkspace() {
        return {
          skills: [
            {
              name: "shared",
              description: "Passive only",
              argumentHint: null,
              kind: "skill" as const,
              source: "project",
              identity: sharedId,
              handle: "native:shared",
            },
          ],
          error: null,
        };
      },
      readSessionOverlay(_cwd: string | null, nativeThreadId: string) {
        return nativeThreadId === openNativeId ? [] : null;
      },
    },
  });

  const orchestrator = new Orchestrator(db, {
    scratchRoot: scratch,
    reactor: (event) => queuePrepareReactor(event),
  });
  const providers = new ProviderRegistry([agyWithDiscovery], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: { [QUEUE_PREPARE_EFFECT]: queuePrepareHandler(orchestrator, providers, sessions) },
    localKinds: [QUEUE_PREPARE_EFFECT],
  });
  t.after(async () => {
    await effects.stop();
    await sessions.stop();
    await providers.stop();
    db.close();
  });

  await providers.refresh("antigravity");
  effects.start();
  sessions.start();

  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `co-${++seq}`, command });

  run({
    type: "thread.create",
    threadId: "t-ov",
    projectId: null,
    title: "Overlay",
    model: AGY,
    permissionMode: "ask",
  });
  // Queue behind a running turn, or send directly into queue via paused/restore
  run({
    type: "queue.restore",
    threadId: "t-ov",
    entries: [
      {
        messageId: "m-ov",
        text: "use $shared",
        resources: [],
        references: [],
        skills: [{ start: 4, end: 11, name: "shared", identity: sharedId }],
        position: 1,
        pauseReason: null,
      },
    ],
  });

  await waitFor(() => orchestrator.readModel.queueEntry("m-ov")?.pauseReason === "skill_unavailable");
  assert.equal(orchestrator.readModel.turnsFrom("t-ov").length, 0, "no failed turn should be created");
  assert.equal(
    agy.sessions.reduce((acc, s) => acc + s.turns.length, 0),
    0,
    "provider must receive 0 turns",
  );
});

test("R1-5: provider stuck in checking times out cleanly into skill_check_failed instead of sticking in preparing", async (t) => {
  const scratch = makeTempDir("suco-qprep-timeout-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  const sharedId = hashSkillRealPath("/repo/.agents/skills/shared/SKILL.md");

  let clock = 1_000;
  let releaseDetect!: () => void;
  const codex = Object.assign(new FakeAdapter({ provider: "codex", displayName: "Codex" }), {
    skillDiscovery: {
      provider: "codex" as const,
      requiresWorkspace: false,
      async discoverWorkspace() {
        return { skills: [], error: null };
      },
    },
  });
  codex.detectGate = new Promise<void>((resolve) => {
    releaseDetect = resolve;
  });

  const orchestrator = new Orchestrator(db, {
    scratchRoot: scratch,
    reactor: (event) => queuePrepareReactor(event),
    now: () => clock,
  });
  const providers = new ProviderRegistry([codex], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: { [QUEUE_PREPARE_EFFECT]: queuePrepareHandler(orchestrator, providers, sessions) },
    localKinds: [QUEUE_PREPARE_EFFECT],
    now: () => clock,
  });
  t.after(async () => {
    releaseDetect();
    await effects.stop();
    await sessions.stop();
    await providers.stop();
    db.close();
  });

  // Start checking without settling
  void providers.refresh("codex");
  effects.start();
  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `ct-${++seq}`, command });

  run({
    type: "thread.create",
    threadId: "t-chk",
    projectId: null,
    title: "Checking timeout",
    model: CODEX,
    permissionMode: "ask",
  });
  run({
    type: "queue.restore",
    threadId: "t-chk",
    entries: [
      {
        messageId: "m-chk",
        text: "use $shared",
        resources: [],
        references: [],
        skills: [{ start: 4, end: 11, name: "shared", identity: sharedId }],
        position: 1,
        pauseReason: null,
      },
    ],
  });
  await effects.idle();
  assert.equal(orchestrator.readModel.queueEntry("m-chk")?.preparing, true);

  // Advance clock past CHECKING_WAIT_BUDGET_MS and wake
  clock += 26_000;
  effects.wake();
  await effects.idle();
  assert.equal(orchestrator.readModel.queueEntry("m-chk")?.preparing, false);
  assert.equal(orchestrator.readModel.queueEntry("m-chk")?.pauseReason, "skill_check_failed");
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
      requiresWorkspace: false,
      async discoverWorkspace() {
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
  codex.skillDiscovery.discoverWorkspace = async () => {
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

test("R2-1: revoked device grant blocks queue.prepare from opening a native session or writing thread.bindNative", async (t) => {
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
  const agyWithDiscovery = Object.assign(agy, {
    skillDiscovery: {
      provider: "antigravity" as const,
      requiresWorkspace: false,
      async discoverWorkspace() {
        return {
          skills: [
            {
              name: "shared",
              description: "Shared",
              argumentHint: null,
              kind: "skill" as const,
              source: "project",
              identity: sharedId,
              handle: "native:shared",
            },
          ],
          error: null,
        };
      },
      readSessionOverlay() {
        return [];
      },
    },
  });

  const orchestrator = new Orchestrator(db, {
    scratchRoot: scratch,
    reactor: (event) => queuePrepareReactor(event),
  });
  const providers = new ProviderRegistry([codex, agyWithDiscovery], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: { [QUEUE_PREPARE_EFFECT]: queuePrepareHandler(orchestrator, providers, sessions) },
    localKinds: [QUEUE_PREPARE_EFFECT],
  });
  t.after(async () => {
    await effects.stop();
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await providers.refresh("codex");
  await providers.refresh("antigravity");
  effects.start();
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

  // Revoke device authorization BEFORE the first turn finishes
  revoked = true;
  codex.sessions[0]!.reply("done");
  await waitFor(() => orchestrator.readModel.queueEntry("m2")?.pauseReason === "skill_check_failed");
  await effects.idle();
  await sessions.idle();

  assert.equal(agyOpenCalls, 0, "revoked device must never open a native Antigravity session");
  assert.equal(
    orchestrator.readModel.nativeThreadId("t-auth", "antigravity", null),
    undefined,
    "revoked device must never persist thread.bindNative",
  );
});

test("R2-2: cancelled queue.prepare blocked in old session close cannot disrupt the next runnable turn", async (t) => {
  const scratch = makeTempDir("suco-qprep-r2-2-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  const sharedId = hashSkillRealPath("/repo/.agents/skills/shared/SKILL.md");

  let releaseClose!: () => void;
  let onCloseEntered!: () => void;
  const closeEntered = new Promise<void>((r) => {
    onCloseEntered = r;
  });
  const closeGate = new Promise<void>((r) => {
    releaseClose = r;
  });

  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  const origCodexOpen = codex.openSession.bind(codex);
  let blockNextCodexClose = false;
  codex.openSession = async (input) => {
    const s = await origCodexOpen(input);
    const origClose = s.close.bind(s);
    s.close = async () => {
      if (blockNextCodexClose) {
        blockNextCodexClose = false;
        onCloseEntered();
        await closeGate;
      }
      return origClose();
    };
    return s;
  };

  let agyOpenCalls = 0;
  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  const origAgyOpen = agy.openSession.bind(agy);
  agy.openSession = async (input) => {
    agyOpenCalls++;
    return origAgyOpen(input);
  };
  const agyWithDiscovery = Object.assign(agy, {
    skillDiscovery: {
      provider: "antigravity" as const,
      requiresWorkspace: false,
      async discoverWorkspace() {
        return {
          skills: [
            {
              name: "shared",
              description: "Shared",
              argumentHint: null,
              kind: "skill" as const,
              source: "project",
              identity: sharedId,
              handle: "native:shared",
            },
          ],
          error: null,
        };
      },
      readSessionOverlay() {
        return [];
      },
    },
  });

  const orchestrator = new Orchestrator(db, {
    scratchRoot: scratch,
    reactor: (event) => queuePrepareReactor(event),
  });
  const providers = new ProviderRegistry([codex, agyWithDiscovery], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: { [QUEUE_PREPARE_EFFECT]: queuePrepareHandler(orchestrator, providers, sessions) },
    localKinds: [QUEUE_PREPARE_EFFECT],
  });
  t.after(async () => {
    releaseClose();
    await effects.stop();
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await providers.refresh("codex");
  await providers.refresh("antigravity");
  effects.start();
  sessions.start();

  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `cr22-${++seq}`, command });

  run({
    type: "thread.create",
    threadId: "t-race",
    projectId: null,
    title: "Close race",
    model: CODEX,
    permissionMode: "ask",
  });
  run({ type: "thread.sendMessage", threadId: "t-race", messageId: "m1", text: "first" });
  await waitFor(() => codex.sessions.some((s) => s.turns.length === 1));

  // Switch to Antigravity and queue: (1) skill entry pinned to ask, (2) plain entry without permission pin (runnable under plan)
  run({ type: "thread.setModel", threadId: "t-race", model: AGY });
  run({
    type: "thread.sendMessage",
    threadId: "t-race",
    messageId: "m-prep",
    text: "run $shared",
    skills: [{ start: 4, end: 11, name: "shared", identity: sharedId }],
    expectedPermissionMode: "ask",
  });
  run({
    type: "thread.sendMessage",
    threadId: "t-race",
    messageId: "m-next",
    text: "plain follow-up",
  });

  // Block closing the old Codex session when queue.prepare tries to switch provider to Antigravity
  blockNextCodexClose = true;
  codex.sessions[0]!.reply("done 1");
  await closeEntered;

  // Tighten permission mode: cancels m-prep (`queue.prepareCancelled`) and immediately requests m-next!
  run({ type: "thread.setPermissionMode", threadId: "t-race", permissionMode: "plan" });
  assert.equal(orchestrator.readModel.queueEntry("m-prep")?.preparing, false);
  assert.equal(orchestrator.readModel.queueEntry("m-prep")?.pauseReason, "permission_changed");
  assert.ok(orchestrator.readModel.activeTurn("t-race"), "m-next should become active turn");

  // Unblock old close(); cancelled prepare must abort cleanly without bumping generation or breaking m-next
  releaseClose();
  await waitFor(() => agy.sessions.some((s) => s.turns.length === 1));
  assert.equal(agyOpenCalls, 1, "only m-next should open an Antigravity session (cancelled prepare must not open)");
  assert.equal(agy.sessions[0]!.turns[0]?.text, "plain follow-up");
  agy.sessions[0]!.reply("done 2");
  await waitFor(() => orchestrator.readModel.activeTurn("t-race") === undefined);
  await sessions.idle();
});

test("R1-4: delayed ACP available_commands_update (null -> []) and overlay timeout never fall back to stale disk catalog", async (t) => {
  const scratch = makeTempDir("suco-qprep-r1-4-delay-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  const sharedId = hashSkillRealPath("/repo/.agents/skills/shared/SKILL.md");

  let overlayState: Array<never> | null = null;
  let notifyOverlay!: (ready: boolean) => void;
  let waitPromise = new Promise<boolean>((r) => {
    notifyOverlay = r;
  });

  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  const agyWithDiscovery = Object.assign(agy, {
    skillDiscovery: {
      provider: "antigravity" as const,
      requiresWorkspace: false,
      async discoverWorkspace() {
        return {
          skills: [
            {
              name: "shared",
              description: "Disk only",
              argumentHint: null,
              kind: "skill" as const,
              source: "project",
              identity: sharedId,
              handle: "native:shared",
            },
          ],
          error: null,
        };
      },
      readSessionOverlay() {
        return overlayState;
      },
      async waitForSessionOverlay(_cwd: string | null, _nativeThreadId: string, timeoutMs: number) {
        if (overlayState !== null) return true;
        return Promise.race([waitPromise, new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs))]);
      },
    },
  });

  const orchestrator = new Orchestrator(db, {
    scratchRoot: scratch,
    reactor: (event) => queuePrepareReactor(event),
  });
  const providers = new ProviderRegistry([agyWithDiscovery], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: {
      [QUEUE_PREPARE_EFFECT]: queuePrepareHandler(orchestrator, providers, sessions, { overlayWaitTimeoutMs: 60 }),
    },
    localKinds: [QUEUE_PREPARE_EFFECT],
  });
  t.after(async () => {
    notifyOverlay(false);
    await effects.stop();
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await providers.refresh("antigravity");
  effects.start();
  sessions.start();

  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `cd4-${++seq}`, command });

  run({
    type: "thread.create",
    threadId: "t-delay",
    projectId: null,
    title: "Delay",
    model: AGY,
    permissionMode: "ask",
  });

  // Subcase A: delayed `null -> []` arrives after 20ms -> pauses cleanly as `skill_unavailable`, 0 failed turns
  setTimeout(() => {
    overlayState = [];
    notifyOverlay(true);
  }, 20);
  run({
    type: "queue.restore",
    threadId: "t-delay",
    entries: [
      {
        messageId: "m-delay",
        text: "use $shared",
        resources: [],
        references: [],
        skills: [{ start: 4, end: 11, name: "shared", identity: sharedId }],
        position: 1,
        pauseReason: null,
      },
    ],
  });

  await waitFor(() => orchestrator.readModel.queueEntry("m-delay")?.pauseReason === "skill_unavailable");
  assert.equal(
    orchestrator.readModel.turnsFrom("t-delay").length,
    0,
    "delayed empty overlay must not create failed turn",
  );

  // Subcase B: overlay never arrives (stays null past timeout) -> pauses as `skill_check_failed`, 0 failed turns
  overlayState = null;
  waitPromise = new Promise<boolean>((r) => {
    notifyOverlay = r;
  });
  run({ type: "queue.remove", threadId: "t-delay", messageId: "m-delay" });
  run({
    type: "queue.restore",
    threadId: "t-delay",
    entries: [
      {
        messageId: "m-timeout",
        text: "use $shared",
        resources: [],
        references: [],
        skills: [{ start: 4, end: 11, name: "shared", identity: sharedId }],
        position: 1,
        pauseReason: null,
      },
    ],
  });
  await waitFor(() => orchestrator.readModel.queueEntry("m-timeout")?.pauseReason === "skill_check_failed");
  assert.equal(orchestrator.readModel.turnsFrom("t-delay").length, 0, "overlay timeout must not create failed turn");
});

test("R1-15: incomplete discovery errors classify missing skills as skill_check_failed (queue & steer) without blocking resolved skills", async (t) => {
  const scratch = makeTempDir("suco-qprep-r1-15-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  const okId = hashSkillRealPath("/repo/.agents/skills/good/SKILL.md");
  const missingId = hashSkillRealPath("/repo/.agents/skills/broken/SKILL.md");

  let discoveryMode: "partial_error" | "throw" | "clean_missing" = "partial_error";
  const codex = Object.assign(new FakeAdapter({ provider: "codex", displayName: "Codex" }), {
    skillDiscovery: {
      provider: "codex" as const,
      requiresWorkspace: false,
      async discoverWorkspace() {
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
    reactor: (event) => queuePrepareReactor(event),
  });
  const providers = new ProviderRegistry([codex], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: { [QUEUE_PREPARE_EFFECT]: queuePrepareHandler(orchestrator, providers, sessions) },
    localKinds: [QUEUE_PREPARE_EFFECT],
  });
  t.after(async () => {
    await effects.stop();
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await providers.refresh("codex");
  effects.start();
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

  // 1. Partial discovery error + missing target skill -> queue pauses as `skill_check_failed`
  run({
    type: "queue.restore",
    threadId: "t-15",
    entries: [
      {
        messageId: "m-miss-err",
        text: "use $broken",
        resources: [],
        references: [],
        skills: [{ start: 4, end: 11, name: "broken", identity: missingId }],
        position: 1,
        pauseReason: null,
      },
    ],
  });
  await waitFor(() => orchestrator.readModel.queueEntry("m-miss-err")?.pauseReason === "skill_check_failed");

  // 2. Same partial discovery error MUST NOT block an already-resolved skill (`$good`)
  run({ type: "queue.remove", threadId: "t-15", messageId: "m-miss-err" });
  run({
    type: "queue.restore",
    threadId: "t-15",
    entries: [
      {
        messageId: "m-good",
        text: "use $good",
        resources: [],
        references: [],
        skills: [{ start: 4, end: 9, name: "good", identity: okId }],
        position: 1,
        pauseReason: null,
      },
    ],
  });
  await waitFor(() => codex.sessions.some((s) => s.turns.length === 1));

  // 3. Steer with thrown discovery error -> pauses as `skill_check_failed` (NOT `skill_unavailable`)
  discoveryMode = "throw";
  run({
    type: "thread.sendMessage",
    threadId: "t-15",
    messageId: "m-steer-err",
    text: "steer $broken",
    skills: [{ start: 6, end: 13, name: "broken", identity: missingId }],
  });
  run({ type: "queue.sendNow", threadId: "t-15", messageId: "m-steer-err" });
  await waitFor(() => orchestrator.readModel.queueEntry("m-steer-err")?.pauseReason === "skill_check_failed");

  // 4. Steer with clean catalog missing target skill -> pauses as `skill_unavailable`
  discoveryMode = "clean_missing";
  run({ type: "queue.remove", threadId: "t-15", messageId: "m-steer-err" });
  run({
    type: "thread.sendMessage",
    threadId: "t-15",
    messageId: "m-steer-unavail",
    text: "steer $broken",
    skills: [{ start: 6, end: 13, name: "broken", identity: missingId }],
  });
  run({ type: "queue.sendNow", threadId: "t-15", messageId: "m-steer-unavail" });
  await waitFor(() => orchestrator.readModel.queueEntry("m-steer-unavail")?.pauseReason === "skill_unavailable");

  codex.sessions[0]!.reply("done");
  await sessions.idle();
});

test("R1-4: live overlay disappearing mid-scan (ACP exit during discoverWorkspace) pauses as skill_check_failed without fallback to disk", async (t) => {
  const scratch = makeTempDir("suco-qprep-r1-4-midscan-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  const sharedId = hashSkillRealPath("/repo/.agents/skills/shared/SKILL.md");

  let overlayState: Array<never> | null = [];
  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  const agyWithDiscovery = Object.assign(agy, {
    skillDiscovery: {
      provider: "antigravity" as const,
      requiresWorkspace: false,
      async discoverWorkspace() {
        // Simulate ACP exiting while disk baseline scan is in flight: overlay transitions `[] -> null`.
        overlayState = null;
        return {
          skills: [
            {
              name: "shared",
              description: "Disk only",
              argumentHint: null,
              kind: "skill" as const,
              source: "project",
              identity: sharedId,
              handle: "native:shared",
            },
          ],
          error: null,
        };
      },
      readSessionOverlay() {
        return overlayState;
      },
    },
  });

  const orchestrator = new Orchestrator(db, {
    scratchRoot: scratch,
    reactor: (event) => queuePrepareReactor(event),
  });
  const providers = new ProviderRegistry([agyWithDiscovery], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: { [QUEUE_PREPARE_EFFECT]: queuePrepareHandler(orchestrator, providers, sessions) },
    localKinds: [QUEUE_PREPARE_EFFECT],
  });
  t.after(async () => {
    await effects.stop();
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await providers.refresh("antigravity");
  effects.start();
  sessions.start();

  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `cms-${++seq}`, command });

  run({
    type: "thread.create",
    threadId: "t-midscan",
    projectId: null,
    title: "Midscan",
    model: AGY,
    permissionMode: "ask",
  });
  run({
    type: "queue.restore",
    threadId: "t-midscan",
    entries: [
      {
        messageId: "m-midscan",
        text: "use $shared",
        resources: [],
        references: [],
        skills: [{ start: 4, end: 11, name: "shared", identity: sharedId }],
        position: 1,
        pauseReason: null,
      },
    ],
  });

  await waitFor(() => orchestrator.readModel.queueEntry("m-midscan")?.pauseReason === "skill_check_failed");
  assert.equal(orchestrator.readModel.turnsFrom("t-midscan").length, 0, "no failed turn may be created");
});

test("R3-1: device revocation during waitForSessionOverlay keeps message paused in queue instead of creating a failed turn", async (t) => {
  const scratch = makeTempDir("suco-qprep-r3-1-");
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  const sharedId = hashSkillRealPath("/repo/.agents/skills/shared/SKILL.md");

  let revoked = false;
  let overlayState: Array<{
    name: string;
    description: string;
    argumentHint: null;
    kind: "skill";
    source: string;
    identity: string;
    handle: string;
  }> | null = null;

  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  const agyWithDiscovery = Object.assign(agy, {
    skillDiscovery: {
      provider: "antigravity" as const,
      requiresWorkspace: false,
      async discoverWorkspace() {
        return {
          skills: [
            {
              name: "shared",
              description: "Shared",
              argumentHint: null,
              kind: "skill" as const,
              source: "project",
              identity: sharedId,
              handle: "native:shared",
            },
          ],
          error: null,
        };
      },
      readSessionOverlay() {
        return overlayState;
      },
      async waitForSessionOverlay() {
        // Revoke device authorization while waiting for live ACP commands, then deliver valid commands.
        revoked = true;
        overlayState = [
          {
            name: "shared",
            description: "Shared",
            argumentHint: null,
            kind: "skill",
            source: "project",
            identity: sharedId,
            handle: "native:shared",
          },
        ];
        return true;
      },
    },
  });

  const orchestrator = new Orchestrator(db, {
    scratchRoot: scratch,
    reactor: (event) => queuePrepareReactor(event),
  });
  const providers = new ProviderRegistry([agyWithDiscovery], { log: () => {}, quotaIntervalMs: 0 });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const effects = new EffectWorker(db, orchestrator, {
    handlers: { [QUEUE_PREPARE_EFFECT]: queuePrepareHandler(orchestrator, providers, sessions) },
    localKinds: [QUEUE_PREPARE_EFFECT],
  });
  t.after(async () => {
    await effects.stop();
    await sessions.stop();
    await providers.stop();
    db.close();
  });
  await providers.refresh("antigravity");
  effects.start();
  sessions.start();

  const deviceAuthorize = () => {
    if (revoked) throw new Error("device revoked");
  };
  let seq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"], authorize?: () => void) =>
    orchestrator.dispatch({ commandId: `cr31-${++seq}`, command }, authorize);

  run({
    type: "thread.create",
    threadId: "t-r31",
    projectId: null,
    title: "R3-1",
    model: AGY,
    permissionMode: "ask",
  });
  run({
    type: "queue.restore",
    threadId: "t-r31",
    entries: [
      {
        messageId: "m-r31",
        text: "use $shared",
        resources: [],
        references: [],
        skills: [{ start: 4, end: 11, name: "shared", identity: sharedId }],
        position: 1,
        pauseReason: "skill_unavailable",
      },
    ],
  });
  run({ type: "queue.resume", threadId: "t-r31" }, deviceAuthorize);

  await waitFor(() => orchestrator.readModel.queueEntry("m-r31")?.pauseReason === "skill_check_failed");
  assert.equal(orchestrator.readModel.queue("t-r31").length, 1, "message must stay in queue on revocation");
  assert.equal(
    orchestrator.readModel.turnsFrom("t-r31").length,
    0,
    "revocation during wait must never create a failed turn",
  );
});
