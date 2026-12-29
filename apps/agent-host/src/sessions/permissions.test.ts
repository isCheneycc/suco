import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, test } from "node:test";
import { type Command, type ModelSelection, type PermissionMode } from "@suco/protocol";
import { StructuredHostError } from "../errors.ts";
import type { AcpTransport } from "../harnesses/acp/jsonRpcClient.ts";
import {
  type AppliedPermissionMode,
  LaunchPermissionChanged,
  type OpenSessionInput,
  type SessionRuntime,
} from "../harnesses/contract.ts";
import { FakeAdapter, type FakeAdapterOptions, type FakeSession } from "../harnesses/fake/adapter.ts";
import { GrokAdapter } from "../harnesses/grok/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { type LiveMessage, SessionManager } from "./manager.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const modelOf = (provider: string, model = `${provider}-1`): ModelSelection => ({
  provider,
  model,
  effort: null,
  speed: null,
  ultracode: false,
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

class CustomOpenAdapter extends FakeAdapter {
  appliedOnOpen: AppliedPermissionMode | undefined;
  overrideSetMode: ((session: FakeSession, mode: PermissionMode) => Promise<AppliedPermissionMode>) | undefined;
  openCalls = 0;

  constructor(options: FakeAdapterOptions = {}) {
    super(options);
  }

  override async openSession(input: OpenSessionInput): Promise<SessionRuntime> {
    this.openCalls++;
    const session = (await super.openSession(input)) as FakeSession;
    if (this.appliedOnOpen !== undefined) {
      Object.defineProperty(session, "appliedPermissionMode", { value: this.appliedOnOpen, configurable: true });
    }
    if (this.overrideSetMode) {
      const fn = this.overrideSetMode;
      session.setPermissionMode = (mode) => fn(session, mode);
    }
    return session;
  }
}

async function setup(
  adapters: FakeAdapter[],
  initial: { provider?: string; mode?: PermissionMode; model?: ModelSelection } = {},
) {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-sess-perm-");
  const orchestrator = new Orchestrator(db, { scratchRoot });
  const providers = new ProviderRegistry(adapters, { log: () => {}, quotaIntervalMs: 0 });
  for (const adapter of adapters) await providers.refresh(adapter.provider);
  const live: LiveMessage[] = [];
  const logs: string[] = [];
  const sessions = new SessionManager({
    orchestrator,
    providers,
    log: (...parts) => logs.push(parts.map(String).join(" ")),
  });
  sessions.onLive((msg) => live.push(msg));
  sessions.start();
  cleanups.push(async () => {
    await sessions.stop();
    await providers.stop();
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  });
  let seq = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++seq}`, command });
  run({
    type: "thread.create",
    threadId: "t1",
    projectId: null,
    title: "",
    model: initial.model ?? modelOf(initial.provider ?? adapters[0]!.provider),
    permissionMode: initial.mode ?? "ask",
  });
  const send = async (
    messageId: string,
    threadId = "t1",
    extra?: Partial<Extract<Command, { type: "thread.sendMessage" }>>,
  ) => {
    run({ type: "thread.sendMessage", threadId, messageId, text: messageId, ...extra });
    await sessions.idle();
  };
  const lastAppliedMode = (threadId = "t1") =>
    live
      .filter(
        (m): m is Extract<LiveMessage, { type: "live.session" }> =>
          m.type === "live.session" && m.session.threadId === threadId,
      )
      .at(-1)?.session.appliedPermissionMode ?? null;
  return {
    db,
    orchestrator,
    read: orchestrator.readModel,
    providers,
    sessions,
    live,
    logs,
    run,
    send,
    lastAppliedMode,
  };
}

describe("SessionManager permission verification", () => {
  test("refuses unsupported capabilities before openSession, including turnPermission delegationGrant caps", async () => {
    const grok = new CustomOpenAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const codex = new CustomOpenAdapter({ provider: "codex", displayName: "Codex" });
    const h = await setup([grok, codex], { provider: "grok", mode: "ask" });

    await h.send("m1");
    assert.equal(grok.openCalls, 0, "must not open provider session when mode is unsupported");
    const [first] = h.read.history("t1", null, 10).turns;
    assert.equal(first?.status, "failed");
    assert.match(first?.error ?? "", /does not support permission mode "ask"/);

    // Delegated child whose thread.permissionMode was widened to "full" but turn's delegationGrant is "ask".
    h.run({
      type: "thread.create",
      threadId: "parent",
      projectId: null,
      title: "",
      model: modelOf("codex"),
      permissionMode: "ask",
    });
    h.run({
      type: "task.delegate",
      taskId: "task-1",
      threadId: "parent",
      childThreadId: "child",
      title: "sub",
      task: "work",
      summary: null,
      contextMode: "task_only",
      target: modelOf("grok"),
      permissionMode: "ask",
      projectId: null,
    });
    h.run({ type: "thread.setPermissionMode", threadId: "child", permissionMode: "full" });
    await h.sessions.idle();
    assert.equal(grok.openCalls, 0);
    assert.equal(h.read.history("child", null, 10).turns[0]?.status, "failed");
  });

  test("stricter non-plan fallback passes supported mode to openSession and reports actual applied mode truthfully", async () => {
    const stricter = new CustomOpenAdapter({
      provider: "stricter",
      displayName: "Stricter",
      capabilities: { permissionModes: ["ask", "full"] },
    });
    const h = await setup([stricter], { provider: "stricter", mode: "auto" });

    await h.send("m1");
    const s = stricter.sessions[0]!;
    assert.equal(s.input.permissionMode, "ask");
    assert.equal(s.setModeCalls, 0);
    assert.deepEqual(s.turnModes, ["ask"]);
    assert.equal(h.lastAppliedMode(), "ask", "must report actual applied mode, never falsely 'auto'");
    s.reply("ok");
  });

  test("openSession verifies runtime.appliedPermissionMode on first turn: accepts stricter non-plan, rejects looser, plan degradation, and null", async () => {
    // 1. Runtime reports stricter non-plan mode ("ask") when opened with "auto" -> accepted with actual "ask".
    {
      const adapter = new CustomOpenAdapter({ provider: "p" });
      adapter.appliedOnOpen = { current: "ask", next: "ask" };
      const h = await setup([adapter], { provider: "p", mode: "auto" });
      await h.send("m1");
      const s = adapter.sessions[0]!;
      assert.equal(s.closed, false);
      assert.equal(s.setModeCalls, 0);
      assert.equal(s.turns.length, 1);
      assert.equal(h.lastAppliedMode(), "ask");
      s.reply("ok");
    }

    // 2. Runtime reports looser mode ("full") for "ask" -> closed immediately, never binds native thread or starts turn.
    {
      const adapter = new CustomOpenAdapter({ provider: "p" });
      adapter.appliedOnOpen = { current: "full", next: "full" };
      const h = await setup([adapter], { provider: "p", mode: "ask" });
      await h.send("m1");
      const s = adapter.sessions[0]!;
      assert.equal(s.closed, true);
      assert.equal(s.turns.length, 0);
      assert.equal(h.read.nativeThreadId("t1", "p"), undefined);
      const turn = h.read.history("t1", null, 10).turns[0];
      assert.equal(turn?.status, "failed");
      assert.match(turn?.error ?? "", /looser than requested permission mode "ask"/);
    }

    // 3. Runtime silently degrades writable "auto" to read-only "plan" -> closed and refused!
    {
      const adapter = new CustomOpenAdapter({ provider: "p" });
      adapter.appliedOnOpen = { current: "plan", next: "plan" };
      const h = await setup([adapter], { provider: "p", mode: "auto" });
      await h.send("m1");
      const s = adapter.sessions[0]!;
      assert.equal(s.closed, true);
      assert.equal(s.turns.length, 0);
      assert.match(h.read.history("t1", null, 10).turns[0]?.error ?? "", /read-only "plan"/);
    }

    // 4. Runtime reports unconfirmed null -> closed and refused!
    {
      const adapter = new CustomOpenAdapter({ provider: "p" });
      adapter.appliedOnOpen = { current: null, next: null };
      const h = await setup([adapter], { provider: "p", mode: "ask" });
      await h.send("m1");
      const s = adapter.sessions[0]!;
      assert.equal(s.closed, true);
      assert.equal(s.turns.length, 0);
      assert.match(h.read.history("t1", null, 10).turns[0]?.error ?? "", /did not confirm/);
    }
  });

  test("#applyMode never silently keeps read-only plan for writable turns or keeps an unconfirmed/looser mode", async () => {
    // 1. Session starts in plan, user loosens to full, setPermissionMode("full") fails -> next full turn MUST fail, not run in plan!
    {
      const adapter = new CustomOpenAdapter({ provider: "p", rejectModes: ["full"] });
      const h = await setup([adapter], { provider: "p", mode: "plan" });
      await h.send("m1");
      adapter.sessions[0]!.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
      await h.sessions.idle();
      await h.send("m2");
      const [, second] = h.read.history("t1", null, 10).turns;
      assert.equal(second?.status, "failed");
      assert.deepEqual(
        adapter.sessions[0]!.turns.map((t) => t.inputId),
        ["m1"],
        "must not silently run a writable full turn in read-only plan",
      );
    }

    // 2. Running writable turn tightened to ask, provider silently degrades to { current: "plan", next: "plan" } -> stops running turn and blocks next turn.
    {
      const adapter = new CustomOpenAdapter({ provider: "p" });
      adapter.overrideSetMode = async () => ({ current: "plan", next: "plan" });
      const h = await setup([adapter], { provider: "p", mode: "full" });
      await h.send("m1");
      assert.equal(h.read.activeTurn("t1")?.status, "running");

      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
      await h.sessions.idle();
      assert.equal(adapter.sessions[0]!.interrupts, 1, "running writable turn degraded to plan must be interrupted");
      assert.equal(h.read.activeTurn("t1"), undefined);

      await h.send("m2");
      const [, second] = h.read.history("t1", null, 10).turns;
      assert.equal(second?.status, "failed");
      assert.match(second?.error ?? "", /read-only "plan"/);
      assert.equal(adapter.sessions[0]!.turns.length, 1);
    }

    // 3. Running plan turn loosened to full on Codex-like provider returning { current: "plan", next: "full" }:
    // running plan turn finishes uninterrupted, then next turn runs in full.
    {
      const adapter = new CustomOpenAdapter({ provider: "p" });
      adapter.overrideSetMode = async (session, mode) => {
        const current = session.mode;
        session.mode = mode;
        return { current, next: mode };
      };
      const h = await setup([adapter], { provider: "p", mode: "plan" });
      await h.send("m1");
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
      await h.sessions.idle();
      assert.equal(adapter.sessions[0]!.interrupts, 0, "already-running plan turn should finish uninterrupted");
      assert.equal(h.lastAppliedMode(), "plan");

      adapter.sessions[0]!.reply("r1");
      await h.sessions.idle();
      assert.equal(h.lastAppliedMode(), "full");

      await h.send("m2");
      assert.deepEqual(adapter.sessions[0]!.turnModes, ["plan", "full"]);
      adapter.sessions[0]!.reply("r2");
    }
  });

  test("in-flight tightening to an unsupported mode stops the running turn without calling setPermissionMode or falsifying appliedMode", async () => {
    const grok = new CustomOpenAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const codex = new CustomOpenAdapter({ provider: "codex", displayName: "Codex" });
    const h = await setup([codex, grok], { provider: "codex", mode: "full" });

    // Start a guest turn on full-only Grok, then tighten thread permission to ask.
    await h.send("m-grok", "t1", { modelOverride: modelOf("grok") });
    const grokSession = grok.sessions[0]!;
    assert.equal(h.read.activeTurn("t1")?.status, "running");
    assert.equal(h.lastAppliedMode(), "full");

    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
    await h.sessions.idle();
    assert.equal(grokSession.setModeCalls, 0, "must not call setPermissionMode for an unsupported mode");
    assert.equal(grokSession.interrupts, 1, "running full turn must be stopped when tightened to unsupported ask");
    assert.equal(h.read.activeTurn("t1"), undefined);
    assert.equal(h.lastAppliedMode(), "full", "must not falsely claim ask was applied");
  });

  test("handoff stays clean when target provider is unsupported or permission tightens mid-start", async () => {
    // 1. Cross-provider handoff to unsupported full-only Grok fails without dropping Codex's open session or opening Grok.
    {
      const codex = new CustomOpenAdapter({ provider: "codex", displayName: "Codex" });
      const grok = new CustomOpenAdapter({
        provider: "grok",
        displayName: "Grok",
        capabilities: { permissionModes: ["full"] },
      });
      const h = await setup([codex, grok], { provider: "codex", mode: "ask" });
      await h.send("m1");
      codex.sessions[0]!.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setModel", threadId: "t1", model: modelOf("grok") });
      await h.send("m2");
      assert.equal(codex.sessions[0]!.closed, false, "healthy prior session must not be dropped on unsupported target");
      assert.equal(grok.openCalls, 0);
      assert.equal(h.read.history("t1", null, 10).turns[1]?.status, "failed");
    }

    // 2. Permission tightened to unsupported mode while openSession is in flight -> closes runtime without binding or prepareHandoff.
    {
      const openEntered = deferred();
      const gate = deferred();
      const codex = new CustomOpenAdapter({ provider: "codex", displayName: "Codex" });
      const grok = new CustomOpenAdapter({
        provider: "grok",
        displayName: "Grok",
        capabilities: { permissionModes: ["full"] },
        injectHandoff: true,
        beforeOpen: async () => {
          openEntered.resolve();
          await gate.promise;
        },
      });
      const h = await setup([codex, grok], { provider: "codex", mode: "full" });
      await h.send("m1");
      codex.sessions[0]!.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setModel", threadId: "t1", model: modelOf("grok") });
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "handoff" });
      await openEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
      gate.resolve();
      await h.sessions.idle();

      const grokSession = grok.sessions[0]!;
      assert.equal(grokSession.closed, true, "opened session must be closed when live permission became unsupported");
      assert.equal(grokSession.injected.length, 0, "prepareHandoff must never run after permission tightened");
      assert.equal(grokSession.turns.length, 0);
      assert.equal(h.read.nativeThreadId("t1", "grok"), undefined);
      assert.equal(h.read.handoffUncertain("t1", grokSession.nativeThreadId), false);
      assert.equal(h.read.history("t1", null, 10).turns[1]?.status, "failed");
    }

    // 3. Permission tightened during startTurn async gate (before checkDelivery) -> refuses delivery and clears inline handoff.
    {
      const startEntered = deferred();
      const gate = deferred();
      const codex = new CustomOpenAdapter({ provider: "codex", displayName: "Codex" });
      const grok = new CustomOpenAdapter({
        provider: "grok",
        displayName: "Grok",
        capabilities: { permissionModes: ["full"] },
        inlineHandoff: true,
        startTurnGate: async () => {
          startEntered.resolve();
          await gate.promise;
        },
      });
      const h = await setup([codex, grok], { provider: "codex", mode: "full" });
      await h.send("m1");
      codex.sessions[0]!.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setModel", threadId: "t1", model: modelOf("grok") });
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "handoff inline" });
      await startEntered.promise;
      // Tighten thread to ask before startTurn's authorize/checkDelivery callback runs!
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
      gate.resolve();
      await h.sessions.idle();

      const grokSession = grok.sessions[0]!;
      assert.equal(grokSession.turns.length, 0, "provider must never receive turn after checkDelivery fails");
      const [, second] = h.read.history("t1", null, 10).turns;
      assert.equal(second?.status, "failed");
      assert.equal(h.read.handoffUncertain("t1", grokSession.nativeThreadId), false, "inline handoff must be cleared");
    }

    // 4. Permission tightened during beforeSetModel on an existing session before prepareHandoff -> fails cleanly without handoff.
    {
      const setModelEntered = deferred();
      const gate = deferred();
      const codex = new CustomOpenAdapter({ provider: "codex", displayName: "Codex" });
      const grok = new CustomOpenAdapter({
        provider: "grok",
        displayName: "Grok",
        capabilities: { permissionModes: ["full"] },
        injectHandoff: true,
        beforeSetModel: async () => {
          setModelEntered.resolve();
          await gate.promise;
        },
      });
      const h = await setup([grok, codex], { provider: "grok", mode: "full" });
      await h.send("m1");
      grok.sessions[0]!.reply("r1");
      await h.sessions.idle();

      // Switch to a second model on the same open Grok session so setModel runs, then tighten mid-setModel.
      h.run({ type: "thread.setModel", threadId: "t1", model: modelOf("grok", "grok-2") });
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "second" });
      await setModelEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
      gate.resolve();
      await h.sessions.idle();

      assert.equal(grok.sessions[0]!.injected.length, 0);
      assert.deepEqual(
        grok.sessions[0]!.turns.map((t) => t.inputId),
        ["m1"],
      );
      assert.equal(h.read.history("t1", null, 10).turns[1]?.status, "failed");
    }
  });

  test("MCP capability guard blocks mcpStatus=false opens/bindings in-queue while preserving prewarmSide, auth/availability guards, and active guest target resolution", async () => {
    // 1. Full-only + mcpStatus=false provider: mcpStatus/mcpLogin/mcpSubmitCallback fail with zero openSession calls & zero native bindings.
    {
      const grok = new CustomOpenAdapter({
        provider: "grok",
        displayName: "Grok Build",
        capabilities: { permissionModes: ["full"], mcpStatus: false },
      });
      const h = await setup([grok], { provider: "grok", mode: "full" });

      await assert.rejects(
        h.sessions.mcpStatus("t1"),
        (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_status_unsupported",
      );
      await assert.rejects(
        h.sessions.mcpLogin("t1", "srv"),
        (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_login_unsupported",
      );
      await assert.rejects(
        h.sessions.mcpSubmitCallback("t1", "srv", "http://localhost/cb"),
        (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_login_unsupported",
      );
      assert.equal(grok.openCalls, 0);
      assert.equal(h.read.nativeThreadId("t1", "grok"), undefined);

      // Auth guard runs before capability rejection when revoked.
      await assert.rejects(
        h.sessions.mcpStatus("t1", () => {
          throw new Error("revoked");
        }),
        /revoked/,
      );
      await assert.rejects(
        h.sessions.mcpSubmitCallback("t1", "srv", "http://localhost/cb", () => {
          throw new Error("revoked");
        }),
        /revoked/,
      );
      assert.equal(grok.openCalls, 0);

      // Disabled provider guard still takes precedence over mcpStatus capability rejection.
      await h.providers.setDisabledProviders(["grok"]);
      await assert.rejects(
        h.sessions.mcpStatus("t1"),
        (err: unknown) => err instanceof StructuredHostError && err.reason === "provider_disabled",
      );
      assert.equal(grok.openCalls, 0);
    }

    // 2. prewarmSide shares #openForThread and MUST still open sessions for plan-capable providers with mcpStatus=false.
    {
      const antigravity = new CustomOpenAdapter({
        provider: "antigravity",
        displayName: "Antigravity",
        capabilities: {
          permissionModes: ["plan", "ask", "auto", "review", "full"],
          mcpStatus: false,
          mcpStatusHint: "Use /mcp in terminal",
        },
      });
      const h = await setup([antigravity], { provider: "antigravity", mode: "ask" });

      // mcpStatus is still rejected with the adapter's hint and zero opens.
      await assert.rejects(
        h.sessions.mcpStatus("t1"),
        (err: unknown) =>
          err instanceof StructuredHostError &&
          err.reason === "mcp_status_unsupported" &&
          err.message === "Use /mcp in terminal",
      );
      assert.equal(antigravity.openCalls, 0);

      // Side chat prewarm succeeds through #openForThread.
      h.run({
        type: "side.open",
        threadId: "s1",
        ownerThreadId: "t1",
        anchor: {
          mainProvider: "antigravity",
          mainNativeId: null,
          throughTurnId: null,
          claudeMessageUuid: null,
          codexLastTurnId: null,
          nativeCut: null,
          throughOrdinal: 0,
          mainTurnRunning: false,
          mainRunningPrompt: null,
          runningTurnId: null,
          mainRunningPartial: null,
          contextAfter: 0,
        },
      });
      h.sessions.prewarmSide("s1");
      await h.sessions.idle();
      assert.equal(antigravity.openCalls, 1, "prewarmSide must not be blocked by mcpStatus=false");
    }

    // 3. Queued mcpStatus behind an in-flight guest turn start evaluates the actual active runtime provider inside the queue.
    {
      const openEntered = deferred();
      const gate = deferred();
      const codex = new CustomOpenAdapter({
        provider: "codex",
        displayName: "Codex",
        capabilities: { permissionModes: ["plan", "ask", "auto", "review", "full"], mcpStatus: true },
      });
      const grok = new CustomOpenAdapter({
        provider: "grok",
        displayName: "Grok Build",
        capabilities: { permissionModes: ["full"], mcpStatus: false },
        beforeOpen: async () => {
          openEntered.resolve();
          await gate.promise;
        },
      });
      const h = await setup([codex, grok], { provider: "codex", mode: "full" });

      // Start a Grok guest turn on a Codex thread; enqueue mcpStatus while Grok openSession is in flight.
      h.run({
        type: "thread.sendMessage",
        threadId: "t1",
        messageId: "m-guest",
        text: "hello",
        modelOverride: modelOf("grok"),
      });
      await openEntered.promise;
      const statusPromise = h.sessions.mcpStatus("t1");
      gate.resolve();
      await assert.rejects(
        statusPromise,
        (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_status_unsupported",
      );
      assert.equal(codex.openCalls, 0, "must evaluate queued mcpStatus against the active Grok guest runtime");
      grok.sessions[0]!.reply("done");
      await h.sessions.idle();
    }
  });
});

class LaunchFixedAdapter extends CustomOpenAdapter {
  readonly timeline: string[] = [];
  readonly openInputs: OpenSessionInput[] = [];
  readonly reopenQueries: PermissionMode[] = [];
  activeOpenCount = 0;
  maxConcurrentOpenCount = 0;
  alwaysRequireReopen = false;
  onBeforeOpen?: (attempt: number, input: OpenSessionInput) => Promise<void> | void;

  override async openSession(input: OpenSessionInput): Promise<SessionRuntime> {
    const attempt = this.openInputs.length + 1;
    this.openInputs.push(input);
    this.timeline.push(`open-start:${attempt}:${input.permissionMode}:${input.resume ?? "new"}`);
    await this.onBeforeOpen?.(attempt, input);
    const session = (await super.openSession(input)) as FakeSession;
    const launchMode = input.permissionMode;
    this.activeOpenCount++;
    this.maxConcurrentOpenCount = Math.max(this.maxConcurrentOpenCount, this.activeOpenCount);
    this.timeline.push(`open-done:${attempt}:${launchMode}:${session.nativeThreadId}`);

    (session as SessionRuntime).requiresReopenForPermissionMode = (mode: PermissionMode) => {
      this.reopenQueries.push(mode);
      if (this.alwaysRequireReopen) return true;
      return mode !== launchMode;
    };
    const origSetMode = session.setPermissionMode.bind(session);
    session.setPermissionMode = async (mode: PermissionMode) => {
      if (mode !== launchMode) {
        throw new Error(`launch-fixed session (${launchMode}) cannot hot-switch to ${mode}`);
      }
      return origSetMode(mode);
    };
    const origClose = session.close.bind(session);
    let closedOnce = false;
    session.close = async () => {
      await origClose();
      if (!closedOnce) {
        closedOnce = true;
        this.activeOpenCount--;
        this.timeline.push(`close:${attempt}:${launchMode}:${session.nativeThreadId}`);
      }
    };
    return session;
  }
}

describe("SessionManager launch-fixed permission reopen (requiresReopenForPermissionMode)", () => {
  test("idle mode change does not launch a process, keeps truthful appliedMode without spurious errors, and reopens with resume, close-before-open, and preserved model effort", async () => {
    const fixed = new LaunchFixedAdapter({
      provider: "fixed",
      displayName: "Fixed",
      discovery: {
        models: [
          {
            id: "fixed-1",
            label: "Fixed 1",
            efforts: ["low", "high"],
            defaultEffort: "low",
            defaultEffortSource: "provider_default",
            speeds: [],
            isDefault: true,
          },
        ],
        commands: [],
        plugins: [],
      },
    });
    const model: ModelSelection = { ...modelOf("fixed", "fixed-1"), effort: "high" };
    const h = await setup([fixed], { provider: "fixed", mode: "ask", model });

    await h.send("m1");
    const s1 = fixed.sessions[0]!;
    assert.equal(s1.input.permissionMode, "ask");
    assert.equal(s1.input.selection.effort, "high");
    assert.equal(s1.input.effortSource, "explicit");
    s1.reply("r1");
    await h.sessions.idle();

    const logsBefore = h.logs.length;
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
    await h.sessions.idle();

    assert.equal(fixed.openCalls, 1, "idle permission switch must not proactively launch a process");
    assert.equal(s1.closed, false, "idle session waits for on-demand reopen");
    assert.equal(s1.setModeCalls, 0, "must never call in-place setPermissionMode on launch-fixed runtime");
    assert.equal(h.lastAppliedMode(), "ask", "must not falsely claim old launch-fixed process switched to auto");
    assert.equal(h.logs.length, logsBefore, "normal deferred switch must not log spurious errors");

    await h.send("m2");
    assert.equal(fixed.openCalls, 2);
    assert.equal(fixed.maxConcurrentOpenCount, 1, "old process must close before new process opens");
    const s2 = fixed.sessions[1]!;
    assert.equal(s1.closed, true);
    assert.equal(s2.input.resume, s1.nativeThreadId, "reopen must resume the same native conversation");
    assert.equal(s2.nativeThreadId, s1.nativeThreadId);
    assert.equal(s2.input.permissionMode, "auto");
    assert.equal(s2.input.selection.model, "fixed-1");
    assert.equal(s2.input.selection.effort, "high");
    assert.equal(s2.input.effortSource, "explicit");
    assert.equal(s2.setModeCalls, 0);
    assert.deepEqual(s2.turnModes, ["auto"]);
    assert.equal(h.lastAppliedMode(), "auto");

    const closeIdx = fixed.timeline.indexOf(`close:1:ask:${s1.nativeThreadId}`);
    const open2Idx = fixed.timeline.indexOf(`open-start:2:auto:${s1.nativeThreadId}`);
    assert.ok(
      closeIdx >= 0 && open2Idx > closeIdx,
      `expected close before second open: ${fixed.timeline.join(" -> ")}`,
    );
    s2.reply("r2");
    await h.sessions.idle();
  });

  test("reuses launch-fixed session on same mode, idle round-trip, and Host-resolved stricter fallback target without reopening", async () => {
    // 1. Idle round-trip ask -> full -> ask reuses existing runtime without restarting or calling setPermissionMode.
    {
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });

      await h.send("m1");
      const s1 = fixed.sessions[0]!;
      s1.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
      await h.sessions.idle();
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
      await h.sessions.idle();

      await h.send("m2");
      assert.equal(fixed.openCalls, 1, "round-trip back to original launch mode must reuse session");
      assert.equal(s1.closed, false);
      assert.equal(s1.setModeCalls, 0);
      assert.deepEqual(s1.turnModes, ["ask", "ask"]);
      assert.equal(h.lastAppliedMode(), "ask");
      s1.reply("r2");
      await h.sessions.idle();
    }

    // 2. Host resolves "auto" -> "ask" on a ["ask", "full"] provider and passes resolved target "ask" to requiresReopenForPermissionMode.
    {
      const stricter = new LaunchFixedAdapter({
        provider: "stricter",
        displayName: "Stricter",
        capabilities: { permissionModes: ["ask", "full"] },
      });
      const h = await setup([stricter], { provider: "stricter", mode: "ask" });

      await h.send("m1");
      const s1 = stricter.sessions[0]!;
      s1.reply("r1");
      await h.sessions.idle();

      stricter.reopenQueries.length = 0;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      await h.sessions.idle();
      await h.send("m2");

      assert.equal(stricter.openCalls, 1, "same resolved target mode must reuse existing process");
      assert.ok(stricter.reopenQueries.length > 0 && stricter.reopenQueries.every((m) => m === "ask"));
      assert.equal(s1.setModeCalls, 0);
      assert.deepEqual(s1.turnModes, ["ask", "ask"]);
      assert.equal(h.lastAppliedMode(), "ask");
      s1.reply("r2");
      await h.sessions.idle();

      // Switching to "full" resolves to "full" !== "ask" -> reopens on demand.
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
      await h.sessions.idle();
      assert.equal(stricter.openCalls, 1);
      await h.send("m3");
      assert.equal(stricter.openCalls, 2);
      assert.equal(stricter.sessions[1]!.input.permissionMode, "full");
      assert.equal(stricter.sessions[1]!.input.resume, s1.nativeThreadId);
      stricter.sessions[1]!.reply("r3");
      await h.sessions.idle();
    }
  });

  test("in-flight tightening interrupts wider running turn immediately without hot-switching and reopens on next turn", async () => {
    const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
    const h = await setup([fixed], { provider: "fixed", mode: "full" });

    await h.send("m1");
    const s1 = fixed.sessions[0]!;
    assert.equal(h.read.activeTurn("t1")?.status, "running");

    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
    await h.sessions.idle();

    assert.equal(s1.setModeCalls, 0, "must not call setPermissionMode on launch-fixed runtime");
    assert.equal(s1.interrupts, 1, "wider running turn must be interrupted immediately on tightening");
    assert.equal(h.read.activeTurn("t1"), undefined);
    assert.equal(h.read.history("t1", null, 10).turns[0]?.status, "interrupted");
    assert.equal(fixed.openCalls, 1, "must not open new process until next turn needs it");
    assert.equal(h.lastAppliedMode(), "full", "must truthfully report still-open process mode");

    await h.send("m2");
    assert.equal(fixed.openCalls, 2);
    assert.equal(fixed.maxConcurrentOpenCount, 1);
    const s2 = fixed.sessions[1]!;
    assert.equal(s1.closed, true);
    assert.equal(s2.input.resume, s1.nativeThreadId);
    assert.equal(s2.input.permissionMode, "ask");
    assert.deepEqual(s2.turnModes, ["ask"]);
    assert.equal(h.lastAppliedMode(), "ask");

    // Tightening running "ask" turn to "plan" also stops immediately and reopens in "plan".
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "plan" });
    await h.sessions.idle();
    assert.equal(s2.interrupts, 1);
    assert.equal(h.read.activeTurn("t1"), undefined);

    await h.send("m3");
    assert.equal(fixed.openCalls, 3);
    assert.equal(fixed.sessions[2]!.input.permissionMode, "plan");
    assert.equal(fixed.sessions[2]!.input.resume, s1.nativeThreadId);
    fixed.sessions[2]!.reply("r3");
    await h.sessions.idle();
  });

  test("in-flight loosening lets stricter running turn finish, keeps truthful appliedMode, and reopens for next turn (or reuses if switched back)", async () => {
    // 1. Running "plan" turn loosened to "auto" with queued m2: m1 finishes uninterrupted, m2 auto-reopens in "auto".
    {
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "plan" });

      await h.send("m1");
      await h.send("m2");
      const s1 = fixed.sessions[0]!;
      const logsBefore = h.logs.length;

      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      await h.sessions.idle();

      assert.equal(s1.interrupts, 0, "already-running plan turn must finish uninterrupted");
      assert.equal(s1.setModeCalls, 0);
      assert.equal(fixed.openCalls, 1);
      assert.equal(h.lastAppliedMode(), "plan");
      assert.equal(h.logs.length, logsBefore, "deferred loosening must not log spurious errors");

      s1.reply("r1");
      await h.sessions.idle();

      assert.equal(fixed.openCalls, 2);
      assert.equal(fixed.maxConcurrentOpenCount, 1);
      const s2 = fixed.sessions[1]!;
      assert.equal(s1.closed, true);
      assert.equal(s2.input.resume, s1.nativeThreadId);
      assert.equal(s2.input.permissionMode, "auto");
      assert.deepEqual(
        s2.turns.map((t) => t.inputId),
        ["m2"],
      );
      assert.equal(h.lastAppliedMode(), "auto");
      s2.reply("r2");
      await h.sessions.idle();
    }

    // 2. Running "ask" turn loosened to "full": finishes, idle appliedMode stays "ask", then m2 reopens in "full".
    // Also: ask -> full -> ask while running reuses without reopening.
    {
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });

      await h.send("m1");
      const s1 = fixed.sessions[0]!;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
      await h.sessions.idle();
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
      await h.sessions.idle();
      assert.equal(s1.interrupts, 0);
      s1.reply("r1");
      await h.sessions.idle();

      await h.send("m2");
      assert.equal(fixed.openCalls, 1, "switched back to launch mode before turn ended -> reuse");
      assert.deepEqual(s1.turnModes, ["ask", "ask"]);

      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
      await h.sessions.idle();
      s1.reply("r2");
      await h.sessions.idle();
      assert.equal(h.lastAppliedMode(), "ask", "after m2 completes, still-open ask process must not claim full");
      assert.equal(fixed.openCalls, 1);

      await h.send("m3");
      assert.equal(fixed.openCalls, 2);
      assert.equal(fixed.sessions[1]!.input.permissionMode, "full");
      assert.equal(fixed.sessions[1]!.input.resume, s1.nativeThreadId);
      fixed.sessions[1]!.reply("r3");
      await h.sessions.idle();
    }
  });

  test("mid-open race and prewarmSide preserve side context and reopen before dispatching", async () => {
    // 1. Mid-open permission change closes stale-mode runtime without binding and opens fresh with latest mode.
    {
      const open1Entered = deferred();
      const gate1 = deferred();
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      fixed.onBeforeOpen = async (attempt) => {
        if (attempt === 1) {
          open1Entered.resolve();
          await gate1.promise;
        }
      };
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });

      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "m1" });
      await open1Entered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      gate1.resolve();
      await h.sessions.idle();

      assert.equal(fixed.openCalls, 2);
      assert.equal(fixed.maxConcurrentOpenCount, 1);
      const [s1, s2] = fixed.sessions;
      assert.equal(s1!.closed, true);
      assert.equal(s1!.turns.length, 0);
      assert.equal(s2!.input.permissionMode, "auto");
      assert.deepEqual(
        s2!.turns.map((t) => t.inputId),
        ["m1"],
      );
      assert.equal(h.read.nativeThreadId("t1", "fixed"), s2!.nativeThreadId);
      assert.equal(h.lastAppliedMode(), "auto");
      s2!.reply("r1");
      await h.sessions.idle();
    }

    // 2. prewarmSide mid-open change and idle change preserve side fork/context and never lose side preface.
    {
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed", inlineHandoff: true });
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });

      await h.send("m-main");
      const mainSession = fixed.sessions[0]!;
      mainSession.reply("r-main");
      await h.sessions.idle();

      const anchor = {
        mainProvider: "fixed",
        mainNativeId: mainSession.nativeThreadId,
        throughTurnId: h.read.history("t1", null, 10).turns[0]!.id,
        claudeMessageUuid: null,
        codexLastTurnId: null,
        nativeCut: null,
        throughOrdinal: h.read.nextItemOrdinal("t1") - 1,
        mainTurnRunning: false,
        mainRunningPrompt: null,
        runningTurnId: null,
        mainRunningPartial: null,
        contextAfter: 0,
      };
      h.run({ type: "side.open", threadId: "s-chat", ownerThreadId: "t1", anchor });

      // Prewarm in "plan" while gated -> switch mid-open to "ask" -> closes "plan" and opens "ask" with fresh preface.
      const prewarmEntered = deferred();
      const prewarmGate = deferred();
      fixed.onBeforeOpen = async (attempt) => {
        if (attempt === 2) {
          prewarmEntered.resolve();
          await prewarmGate.promise;
        }
      };
      h.sessions.prewarmSide("s-chat");
      await prewarmEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "s-chat", permissionMode: "ask" });
      prewarmGate.resolve();
      await h.sessions.idle();
      fixed.onBeforeOpen = undefined;

      assert.equal(fixed.openCalls, 3, "mid-open mode change during prewarmSide must close stale runtime and reopen");
      const sidePrewarmStale = fixed.sessions[1]!;
      const sidePrewarmed = fixed.sessions[2]!;
      assert.equal(sidePrewarmStale.closed, true);
      assert.equal(sidePrewarmStale.input.permissionMode, "plan");
      assert.equal(sidePrewarmed.input.permissionMode, "ask");
      assert.equal(sidePrewarmed.input.side?.mainNativeId, mainSession.nativeThreadId);
      assert.doesNotMatch(sidePrewarmed.input.side?.preface ?? "", /read-only/i);

      // Now switch idle "ask" -> "plan" (must not open while idle), then send m-side-1 -> reopens in "plan".
      h.run({ type: "thread.setPermissionMode", threadId: "s-chat", permissionMode: "plan" });
      await h.sessions.idle();
      assert.equal(fixed.openCalls, 3, "idle switch on prewarmed side chat must not launch process");
      assert.equal(h.lastAppliedMode("s-chat"), "ask");

      await h.send("m-side-1", "s-chat");
      assert.equal(fixed.openCalls, 4);
      const side2 = fixed.sessions[3]!;
      assert.equal(sidePrewarmed.closed, true);
      assert.equal(side2.input.permissionMode, "plan");
      assert.equal(side2.input.side?.mainNativeId, mainSession.nativeThreadId, "side fork preserved across reopen");
      assert.match(side2.input.side?.preface ?? "", /read-only/i, "side preface updated for read-only mode");
      assert.deepEqual(
        side2.turns.map((t) => t.inputId),
        ["m-side-1"],
      );
      side2.reply("r-side-1");
      await h.sessions.idle();

      // Switch again after a side turn ran -> fallback side context + own side records delivered in handoff.
      h.run({ type: "thread.setPermissionMode", threadId: "s-chat", permissionMode: "auto" });
      await h.sessions.idle();
      await h.send("m-side-2", "s-chat");
      assert.equal(fixed.openCalls, 5);
      const side3 = fixed.sessions[4]!;
      assert.equal(side2.closed, true);
      assert.equal(side3.input.permissionMode, "auto");
      assert.equal(
        side3.input.side?.mainNativeId,
        null,
        "after own turn, side chat starts fresh with combined handoff",
      );
      assert.ok(side3.turns[0]?.handoff, "side context and own history must be preserved in handoff");
      const handoffText = side3.turns[0]!.handoff!.records.map((r) => r.text).join("\n");
      assert.match(handoffText, /m-main/);
      assert.match(handoffText, /m-side-1/);
      side3.reply("r-side-2");
      await h.sessions.idle();
    }
  });

  test("mid-prepare races during setModel, prepareHandoff, and startTurn checkDelivery", async () => {
    // 1. Permission mode changes during setModel -> reopens with new mode + updated model, sends message once.
    {
      const setModelEntered = deferred();
      const gate = deferred();
      const fixed = new LaunchFixedAdapter({
        provider: "fixed",
        displayName: "Fixed",
        beforeSetModel: async () => {
          setModelEntered.resolve();
          await gate.promise;
        },
      });
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });

      await h.send("m1");
      fixed.sessions[0]!.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setModel", threadId: "t1", model: modelOf("fixed", "fixed-2") });
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "m2" });
      await setModelEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      gate.resolve();
      await h.sessions.idle();

      assert.equal(fixed.openCalls, 2);
      assert.equal(fixed.maxConcurrentOpenCount, 1);
      const [s1, s2] = fixed.sessions;
      assert.equal(s1!.closed, true);
      assert.deepEqual(
        s1!.turns.map((t) => t.inputId),
        ["m1"],
      );
      assert.equal(s2!.input.permissionMode, "auto");
      assert.equal(s2!.input.selection.model, "fixed-2");
      assert.equal(s2!.input.resume, s1!.nativeThreadId);
      assert.deepEqual(
        s2!.turns.map((t) => t.inputId),
        ["m2"],
      );
      s2!.reply("r2");
      await h.sessions.idle();
    }

    // 2. Permission mode changes during prepareHandoff -> reopens resuming same nativeThreadId without duplicate injection.
    {
      const prepareEntered = deferred();
      const gate = deferred();
      const codex = new CustomOpenAdapter({ provider: "codex", displayName: "Codex" });
      const fixed = new LaunchFixedAdapter({
        provider: "fixed",
        displayName: "Fixed",
        injectHandoff: true,
        prepareGate: async () => {
          prepareEntered.resolve();
          await gate.promise;
        },
      });
      const h = await setup([codex, fixed], { provider: "codex", mode: "ask" });
      await h.send("m1");
      codex.sessions[0]!.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setModel", threadId: "t1", model: modelOf("fixed") });
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "m2" });
      await prepareEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      gate.resolve();
      await h.sessions.idle();

      assert.equal(fixed.openCalls, 2);
      const [s1, s2] = fixed.sessions;
      assert.equal(s1!.closed, true);
      assert.equal(s1!.injected.length, 1);
      assert.equal(s1!.turns.length, 0);
      assert.equal(s2!.input.resume, s1!.nativeThreadId);
      assert.equal(s2!.input.permissionMode, "auto");
      assert.equal(
        s2!.injected.length,
        0,
        "handoff already confirmed on resumed conversation must not be injected twice",
      );
      assert.deepEqual(
        s2!.turns.map((t) => t.inputId),
        ["m2"],
      );
      assert.equal(s2!.turns[0]!.handoff, undefined);
      assert.equal(h.read.handoffUncertain("t1", s2!.nativeThreadId), false);
      s2!.reply("r2");
      await h.sessions.idle();
    }

    // 3. Permission mode changes inside startTurn async gate before checkDelivery (both tightening and writable loosening) -> refuses delivery and clears inline handoff.
    for (const [initialMode, changedMode] of [
      ["full", "ask"],
      ["ask", "full"],
    ] as const) {
      const startEntered = deferred();
      const gate = deferred();
      const codex = new CustomOpenAdapter({ provider: "codex", displayName: "Codex" });
      const fixed = new LaunchFixedAdapter({
        provider: "fixed",
        displayName: "Fixed",
        inlineHandoff: true,
        startTurnGate: async () => {
          startEntered.resolve();
          await gate.promise;
        },
      });
      const h = await setup([codex, fixed], { provider: "codex", mode: initialMode });
      await h.send("m1");
      codex.sessions[0]!.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setModel", threadId: "t1", model: modelOf("fixed") });
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "m2" });
      await startEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: changedMode });
      gate.resolve();
      await h.sessions.idle();

      const s1 = fixed.sessions[0]!;
      assert.equal(
        s1.turns.length,
        0,
        `must not deliver turn after ${initialMode}->${changedMode} before checkDelivery`,
      );
      const [, second] = h.read.history("t1", null, 10).turns;
      assert.equal(second?.status, "failed");
      assert.equal(h.read.handoffUncertain("t1", s1.nativeThreadId), false, "inline handoff must be cleared");
    }
  });

  test("failure branches: preserves native history on reopen error, falls back on ResumeUnavailable, and bounds retries", async () => {
    // 1. Non-ResumeUnavailable error on reopen MUST fail turn without falling back to open(null) or losing nativeThreadId.
    {
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });

      await h.send("m1");
      const s1 = fixed.sessions[0]!;
      const originalNativeId = s1.nativeThreadId;
      s1.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      await h.sessions.idle();
      fixed.options.openError = new Error("spawn fixed cli failed");

      await h.send("m2");
      assert.equal(s1.closed, true);
      assert.equal(fixed.openInputs.length, 2, "must not retry with resume=null on non-ResumeUnavailable failure");
      assert.equal(fixed.openInputs[1]!.resume, originalNativeId);
      assert.equal(h.read.nativeThreadId("t1", "fixed"), originalNativeId, "native binding must be preserved");
      const [, second] = h.read.history("t1", null, 10).turns;
      assert.equal(second?.status, "failed");
      assert.match(second?.error ?? "", /spawn fixed cli failed/);

      // Once process launch recovers, next turn resumes originalNativeId in "auto".
      fixed.options.openError = undefined;
      await h.send("m3");
      const s3 = fixed.sessions[1]!;
      assert.equal(s3.input.resume, originalNativeId);
      assert.equal(s3.nativeThreadId, originalNativeId);
      assert.equal(s3.input.permissionMode, "auto");
      s3.reply("r3");
      await h.sessions.idle();
    }

    // 2. Genuine ResumeUnavailable on reopen opens a new conversation and hands off prior turns.
    {
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed", inlineHandoff: true });
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });

      await h.send("m1");
      const s1 = fixed.sessions[0]!;
      s1.reply("r1");
      await h.sessions.idle();

      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      await h.sessions.idle();
      fixed.options.unresumable = [s1.nativeThreadId];

      await h.send("m2");
      const s2 = fixed.sessions[1]!;
      assert.notEqual(s2.nativeThreadId, s1.nativeThreadId);
      assert.equal(s2.input.permissionMode, "auto");
      assert.equal(h.read.nativeThreadId("t1", "fixed"), s2.nativeThreadId);
      assert.ok(s2.turns[0]?.handoff, "fresh conversation after ResumeUnavailable must receive handoff");
      s2.reply("r2");
      await h.sessions.idle();
    }

    // 3. Bounded mid-open retries when permission keeps flipping on every open attempt.
    {
      const modes: PermissionMode[] = ["auto", "review", "full", "ask", "plan"];
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });
      fixed.onBeforeOpen = (attempt) => {
        const nextMode = modes[attempt - 1];
        if (nextMode) h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: nextMode });
      };

      await h.send("m1");
      assert.equal(fixed.openCalls, 4, "1 initial + 3 bounded mid-open reopens");
      assert.equal(fixed.activeOpenCount, 0, "all discarded runtimes must be closed");
      const [first] = h.read.history("t1", null, 10).turns;
      assert.equal(first?.status, "failed");
      assert.match(first?.error ?? "", /permission mode changed repeatedly/);
    }

    // 4. Bounded #startTurn retries if a faulty runtime always reports requiresReopenForPermissionMode = true.
    {
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      fixed.alwaysRequireReopen = true;
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });

      await h.send("m1");
      assert.equal(fixed.openCalls, 4, "1 initial + 3 bounded #startTurn reopens");
      const [first] = h.read.history("t1", null, 10).turns;
      assert.equal(first?.status, "failed");
      assert.match(first?.error ?? "", /permission mode changed repeatedly/);
    }
  });

  test("hot-switching providers without requiresReopenForPermissionMode continue switching in place", async () => {
    const hot = new CustomOpenAdapter({ provider: "hot", displayName: "Hot" });
    const h = await setup([hot], { provider: "hot", mode: "ask" });

    await h.send("m1");
    const s1 = hot.sessions[0]!;
    s1.reply("r1");
    await h.sessions.idle();

    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
    await h.sessions.idle();
    assert.equal(hot.openCalls, 1);
    assert.equal(s1.setModeCalls, 1);
    assert.equal(h.lastAppliedMode(), "full");

    await h.send("m2");
    assert.equal(hot.openCalls, 1);
    assert.deepEqual(s1.turnModes, ["ask", "full"]);
    s1.reply("r2");
    await h.sessions.idle();
  });

  test("session.failed with requiresForceStop holds the active turn through blocked/failed reclaim and fails once on Host retry, while plain session.failed stays immediate", async () => {
    // 1. requiresForceStop: true routes through #forceStop / #stops, prevents premature next turn, and supports retryFailedStops.
    {
      const forceStopEntered = deferred();
      const forceStopGate = deferred();
      let gateConsumed = false;
      const fixed = new LaunchFixedAdapter({
        provider: "fixed",
        displayName: "Fixed",
        forceStopFailures: 1,
        forceStopGate: async () => {
          if (!gateConsumed) {
            gateConsumed = true;
            forceStopEntered.resolve();
            await forceStopGate.promise;
          }
        },
      });
      const h = await setup([fixed], { provider: "fixed", mode: "plan" });

      await h.send("m1");
      await h.send("m2");
      const s1 = fixed.sessions[0]!;
      const turn1Id = h.read.activeTurn("t1")!.id;

      s1.emit({ type: "session.failed", message: "read-only drift detected", requiresForceStop: true });
      await forceStopEntered.promise;

      // While forceStop is blocked: turn1 remains active, stop phase is forcing, queued m2 has NOT started.
      assert.equal(h.read.activeTurn("t1")?.id, turn1Id);
      assert.equal(h.sessions.liveState().sessions.find((s) => s.threadId === "t1")?.stop?.phase, "forcing");
      assert.equal(fixed.openCalls, 1, "queued turn must not open a new session while forceStop is blocked");

      // Release gate -> first forceStop fails -> turn1 stays active, stopFailed=true, queued m2 still held.
      forceStopGate.resolve();
      await h.sessions.idle();
      assert.equal(h.sessions.stopFailed(["t1"]), true);
      assert.equal(h.read.activeTurn("t1")?.id, turn1Id);
      assert.equal(h.sessions.liveState().sessions.find((s) => s.threadId === "t1")?.stop?.phase, "failed");
      assert.equal(fixed.openCalls, 1, "queued turn must not start while forceStop is failed");

      // Real Host retry succeeds -> turn1 finishes once as failed with the original failure message; m2 now starts.
      const recovered = await h.sessions.retryFailedStops(["t1"]);
      assert.equal(recovered, true);
      await h.sessions.idle();

      assert.equal(h.sessions.stopFailed(["t1"]), false);
      assert.equal(s1.forceStops, 2);
      const turns = h.read.history("t1", null, 10).turns;
      assert.equal(turns[0]?.id, turn1Id);
      assert.equal(turns[0]?.status, "failed");
      assert.equal(turns[0]?.error, "read-only drift detected");
      assert.equal(fixed.openCalls, 2, "queued turn may start only after old runtime is reclaimed");
      const s2 = fixed.sessions[1]!;
      assert.deepEqual(
        s2.turns.map((t) => t.inputId),
        ["m2"],
      );
      s2.reply("r2");
      await h.sessions.idle();
    }

    // 2. Plain session.failed (without requiresForceStop) preserves existing immediate fail behavior.
    {
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "plan" });

      await h.send("m1");
      const s1 = fixed.sessions[0]!;
      s1.emit({ type: "session.failed", message: "plain crash" });
      await h.sessions.idle();

      assert.equal(s1.forceStops, 0);
      assert.equal(h.sessions.stopFailed(["t1"]), false);
      assert.equal(h.read.activeTurn("t1"), undefined);
      const [first] = h.read.history("t1", null, 10).turns;
      assert.equal(first?.status, "failed");
      assert.equal(first?.error, "plain crash");
    }
  });

  test("real SessionManager + GrokAdapter fake ACP transport: read-only drift away from ask blocks reclaim, fails first, recovers via retryFailedStops without manual session.close", async () => {
    const closeEntered = deferred();
    const closeGate = deferred();
    let closeGateConsumed = false;
    let toolGroupsSurvive = true;
    const promptEntered = deferred();
    let nextSession = 1;

    interface MockGrokTransportInstance {
      permissionMode: PermissionMode | null;
      sessionId: string | null;
      closed: boolean;
      closeCount: number;
      sendNotification: (method: string, params: Record<string, unknown>) => void;
    }

    const instances: MockGrokTransportInstance[] = [];
    const sessionInstances = () => instances.filter((i) => i.permissionMode !== null);
    const transportFactory = ({
      permissionMode,
    }: {
      cwd: string;
      permissionMode: PermissionMode | null;
    }): AcpTransport => {
      const clientToServer = new PassThrough();
      const serverToClient = new PassThrough();
      let resolveExited!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        resolveExited = resolve;
      });
      let cliExited = false;
      let pendingPrompt: (() => void) | undefined;
      const sendFrame = (frame: object) => {
        if (!cliExited) serverToClient.write(`${JSON.stringify(frame)}\n`);
      };
      const inst: MockGrokTransportInstance = {
        permissionMode,
        sessionId: null,
        closed: false,
        closeCount: 0,
        sendNotification(method, params) {
          sendFrame({ jsonrpc: "2.0", method, params });
        },
      };
      instances.push(inst);

      const rl = createInterface({ input: clientToServer });
      rl.on("error", () => {});
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
        const method = msg.method ?? "";
        const params = msg.params ?? {};
        if (method === "session/cancel") pendingPrompt?.();
        if (msg.id === undefined) return;
        const reply = (result: unknown) => sendFrame({ jsonrpc: "2.0", id: msg.id, result });
        const replyError = (code: number, message: string) =>
          sendFrame({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

        switch (method) {
          case "initialize":
            reply({
              protocolVersion: 1,
              agentCapabilities: {
                mcpCapabilities: { http: true },
                sessionCapabilities: { list: {}, resume: {}, close: {} },
              },
            });
            break;
          case "_x.ai/models/list":
            reply({
              result: {
                currentModelId: "grok-4",
                availableModels: [{ modelId: "grok-4", name: "Grok 4" }],
              },
            });
            break;
          case "session/new": {
            const sid = `grok-ro-${nextSession++}`;
            inst.sessionId = sid;
            reply({
              sessionId: sid,
              modes: { currentModeId: permissionMode === "plan" ? "ask" : "default" },
              models: { currentModelId: "grok-4" },
              configOptions: [],
            });
            break;
          }
          case "session/resume":
            inst.sessionId = String(params.sessionId ?? "");
            reply({
              modes: { currentModeId: permissionMode === "plan" ? "ask" : "default" },
              models: { currentModelId: "grok-4" },
              configOptions: [],
            });
            break;
          case "session/set_model":
            reply({ _meta: {} });
            break;
          case "session/set_mode":
            reply({});
            break;
          case "session/close":
            reply({});
            break;
          case "session/prompt":
            if (sessionInstances().length === 1) {
              promptEntered.resolve();
              pendingPrompt = () => reply({ stopReason: "cancelled" });
            } else {
              sendFrame({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: params.sessionId,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-after-reclaim" } },
                },
              });
              reply({ stopReason: "end_turn", _meta: {} });
            }
            break;
          default:
            replyError(-32601, `unknown method ${method}`);
        }
      });

      const kill = async () => {
        if (!cliExited) {
          cliExited = true;
          serverToClient.end();
          clientToServer.end();
          resolveExited({ code: 0, signal: null });
        }
        if (toolGroupsSurvive) return false;
        inst.closed = true;
        return true;
      };

      return {
        stdin: clientToServer,
        stdout: serverToClient,
        exited,
        async prepareClose() {},
        kill,
        async close() {
          inst.closeCount++;
          if (permissionMode === null) {
            if (!cliExited) {
              cliExited = true;
              serverToClient.end();
              clientToServer.end();
              resolveExited({ code: 0, signal: null });
            }
            inst.closed = true;
            return;
          }
          if (!closeGateConsumed) {
            closeGateConsumed = true;
            closeEntered.resolve();
            await closeGate.promise;
          }
          if (!(await kill())) throw new Error("Grok tool processes are still running");
        },
      };
    };

    const db = openDatabase(":memory:");
    const scratchRoot = makeTempDir("suco-grok-drift-");
    const processes = new ProcessSupervisor(db, () => {});
    const adapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => "",
      clientVersion: "test",
      executableOverride: "grok",
      transportFactory,
    });
    adapter.detect = async () => ({
      state: "ready",
      version: "2.0.25",
      executable: "grok",
      account: { label: "fixture", plan: null, billing: "unknown" },
    });
    const orchestrator = new Orchestrator(db, { scratchRoot });
    const providers = new ProviderRegistry([adapter], { log: () => {}, quotaIntervalMs: 0 });
    await providers.refresh("grok");
    const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
    sessions.start();
    cleanups.push(async () => {
      toolGroupsSurvive = false;
      closeGate.resolve();
      await sessions.stop();
      await providers.stop();
      await processes.stopAll();
      db.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    });

    let seq = 0;
    const run = (command: Command) => orchestrator.dispatch({ commandId: `g${++seq}`, command });
    run({
      type: "thread.create",
      threadId: "t1",
      projectId: null,
      title: "",
      model: modelOf("grok", "grok-4"),
      permissionMode: "plan",
    });

    // Start an in-flight read-only turn and queue a second message behind it.
    run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "inspect" });
    await promptEntered.promise;
    await sessions.idle();
    run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "follow-up" });

    const turn1Id = orchestrator.readModel.activeTurn("t1")!.id;
    assert.equal(sessionInstances().length, 1);
    const firstInst = sessionInstances()[0]!;
    assert.ok(firstInst.sessionId);

    // Drift out of native ACP "ask" during the active read-only turn.
    firstInst.sendNotification("session/update", {
      sessionId: firstInst.sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: "default" },
    });

    // 1. Reclaim is blocked: turn stays active in forcing phase and queued m2 has NOT opened a 2nd session.
    await closeEntered.promise;
    assert.equal(orchestrator.readModel.activeTurn("t1")?.id, turn1Id);
    assert.equal(sessions.liveState().sessions.find((s) => s.threadId === "t1")?.stop?.phase, "forcing");
    assert.equal(sessionInstances().length, 1);

    // 2. First reclaim fails (toolGroupsSurvive=true): turn remains active, stopFailed=true, m2 still held.
    closeGate.resolve();
    await sessions.idle();
    assert.equal(sessions.stopFailed(["t1"]), true);
    assert.equal(sessions.liveState().sessions.find((s) => s.threadId === "t1")?.stop?.phase, "failed");
    assert.equal(orchestrator.readModel.activeTurn("t1")?.id, turn1Id);
    assert.equal(firstInst.closed, false);
    assert.equal(sessionInstances().length, 1, "must not launch next turn before failed reclaim succeeds");

    // 3. Real Host retry recovers: forceStop succeeds, turn1 fails with drift diagnostic, then m2 runs cleanly.
    toolGroupsSurvive = false;
    const retried = await sessions.retryFailedStops(["t1"]);
    assert.equal(retried, true);
    await sessions.idle();

    assert.equal(sessions.stopFailed(["t1"]), false);
    assert.equal(firstInst.closed, true);
    assert.ok(firstInst.closeCount >= 2, `expected retry via Host forceStop, got closeCount=${firstInst.closeCount}`);
    const turns = orchestrator.readModel.history("t1", null, 10).turns;
    assert.equal(turns[0]?.id, turn1Id);
    assert.equal(turns[0]?.status, "failed");
    assert.match(turns[0]?.error ?? "", /drifted from "ask" to "default"/);
    assert.equal(turns[1]?.status, "completed");
    assert.equal(sessionInstances().length, 2);
  });

  test("LaunchPermissionChanged during openSession retries safely, preserves resume/side fork/state ownership, and rejects ordinary errors, revocations, conflicts, and close failures", async () => {
    // 1. Mid-open tightening rejects with LaunchPermissionChanged: retries with same resume, clears attempt-1 transient state, ignores late events from attempt 1.
    {
      const open1Entered = deferred();
      const gate1 = deferred();
      const leakedOnEvents: Array<OpenSessionInput["onEvent"]> = [];
      const leakedCurrentModes: Array<NonNullable<OpenSessionInput["currentPermissionMode"]>> = [];
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "full" });

      // Establish an existing nativeThreadId first, then close idle so next turn opens with resume.
      await h.send("m0");
      const s0 = fixed.sessions[0]!;
      const existingNativeId = s0.nativeThreadId;
      s0.reply("r0");
      await h.sessions.idle();
      await h.sessions.closeIdleProviderSessions("fixed");

      fixed.onBeforeOpen = async (attempt, input) => {
        if (attempt === 2) {
          leakedOnEvents.push(input.onEvent);
          if (input.currentPermissionMode) leakedCurrentModes.push(input.currentPermissionMode);
          // Emit transient attempt-1 metadata before expiring.
          input.onEvent({
            type: "mcp.updated",
            servers: [{ name: "stale-mcp", state: "connected", error: null, source: null, toolCount: 1 }],
          });
          input.onEvent({ type: "commands.updated", names: ["stale-cmd"] });
          open1Entered.resolve();
          await gate1.promise;
          throw new LaunchPermissionChanged();
        }
      };

      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "m1" });
      await open1Entered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
      gate1.resolve();
      await h.sessions.idle();

      assert.equal(fixed.openInputs.length, 3, "m0 open + expired full open + retried ask open");
      assert.equal(fixed.openInputs[1]!.permissionMode, "full");
      assert.equal(fixed.openInputs[1]!.resume, existingNativeId);
      assert.equal(fixed.openInputs[2]!.permissionMode, "ask");
      assert.equal(
        fixed.openInputs[2]!.resume,
        existingNativeId,
        "LaunchPermissionChanged must not degrade resume to null",
      );
      const s2 = fixed.sessions[1]!;
      assert.equal(s2.nativeThreadId, existingNativeId);
      assert.deepEqual(
        s2.turns.map((t) => t.inputId),
        ["m1"],
      );
      assert.deepEqual(s2.turnModes, ["ask"]);
      const liveSession = h.sessions.liveState().sessions.find((s) => s.threadId === "t1");
      assert.equal(liveSession?.mcpServers, null, "transient mcpServers from expired attempt must not leak");
      assert.equal(liveSession?.commandNames, undefined, "transient commandNames from expired attempt must not leak");
      // Late callbacks from expired attempt 1 are detached from attempt 2's binding.
      assert.equal(leakedCurrentModes[0]?.(), null);
      leakedOnEvents[0]?.({ type: "session.failed", message: "stale failure from expired attempt" });
      assert.equal(h.read.activeTurn("t1")?.status, "running");
      s2.reply("r1");
      await h.sessions.idle();
    }

    // 2. Side chat fork attempt throwing LaunchPermissionChanged must NOT trigger side fork fallback (sideForkFailed stays false).
    {
      const openEntered = deferred();
      const gate = deferred();
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });

      await h.send("m-main");
      const mainSession = fixed.sessions[0]!;
      mainSession.reply("r-main");
      await h.sessions.idle();

      h.run({
        type: "side.open",
        threadId: "s-fork",
        ownerThreadId: "t1",
        anchor: {
          mainProvider: "fixed",
          mainNativeId: mainSession.nativeThreadId,
          throughTurnId: h.read.history("t1", null, 10).turns[0]!.id,
          claudeMessageUuid: null,
          codexLastTurnId: null,
          nativeCut: null,
          throughOrdinal: h.read.nextItemOrdinal("t1") - 1,
          mainTurnRunning: false,
          mainRunningPrompt: null,
          runningTurnId: null,
          mainRunningPartial: null,
          contextAfter: 0,
        },
      });

      fixed.onBeforeOpen = async (attempt) => {
        if (attempt === 2) {
          openEntered.resolve();
          await gate.promise;
          throw new LaunchPermissionChanged();
        }
      };

      h.run({ type: "thread.sendMessage", threadId: "s-fork", messageId: "ms1", text: "ms1" });
      await openEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "s-fork", permissionMode: "ask" });
      gate.resolve();
      await h.sessions.idle();

      assert.equal(fixed.openInputs.length, 3);
      assert.equal(fixed.openInputs[1]!.side?.mainNativeId, mainSession.nativeThreadId);
      assert.equal(
        fixed.openInputs[2]!.side?.mainNativeId,
        mainSession.nativeThreadId,
        "LaunchPermissionChanged must preserve side fork instead of falling back to non-fork",
      );
      assert.doesNotMatch(fixed.openInputs[2]!.side?.preface ?? "", /read-only/i);
      fixed.sessions[1]!.reply("rs1");
      await h.sessions.idle();
    }

    // 3. Ordinary error (or cleanup failure) during open MUST NOT retry even if permission mode changed simultaneously.
    {
      const openEntered = deferred();
      const gate = deferred();
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "full" });
      fixed.onBeforeOpen = async () => {
        openEntered.resolve();
        await gate.promise;
        throw new Error("ordinary transport failure");
      };

      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "m1" });
      await openEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
      gate.resolve();
      await h.sessions.idle();

      assert.equal(fixed.openInputs.length, 1, "ordinary open error must never retry");
      const [first] = h.read.history("t1", null, 10).turns;
      assert.equal(first?.status, "failed");
      assert.match(first?.error ?? "", /ordinary transport failure/);
    }

    // 4. Device revocation or conflicting expectedPermissionMode or same resolved target or unsupported target MUST NOT retry LaunchPermissionChanged.
    {
      // 4a. Device authorization revoked while opening: prewarmSide passes authorize -> must not retry.
      const openEntered = deferred();
      const gate = deferred();
      let authorized = true;
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "full" });
      h.run({
        type: "side.open",
        threadId: "s-auth",
        ownerThreadId: "t1",
        anchor: {
          mainProvider: "fixed",
          mainNativeId: null,
          throughTurnId: null,
          claudeMessageUuid: null,
          codexLastTurnId: null,
          nativeCut: null,
          throughOrdinal: 0,
          mainTurnRunning: false,
          mainRunningPrompt: null,
          runningTurnId: null,
          mainRunningPartial: null,
          contextAfter: 0,
        },
      });
      fixed.onBeforeOpen = async () => {
        openEntered.resolve();
        await gate.promise;
        throw new LaunchPermissionChanged();
      };
      h.sessions.prewarmSide("s-auth", () => {
        if (!authorized) throw new Error("device revoked");
      });
      await openEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "s-auth", permissionMode: "ask" });
      authorized = false;
      gate.resolve();
      await h.sessions.idle();
      assert.equal(fixed.openInputs.length, 1, "must not retry LaunchPermissionChanged after device revocation");
    }

    {
      // 4b. expectedPermissionMode conflict: must not retry LaunchPermissionChanged.
      const openEntered = deferred();
      const gate = deferred();
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "full" });
      fixed.onBeforeOpen = async () => {
        openEntered.resolve();
        await gate.promise;
        throw new LaunchPermissionChanged();
      };
      h.run({
        type: "thread.sendMessage",
        threadId: "t1",
        messageId: "m1",
        text: "m1",
        expectedPermissionMode: "full",
      });
      await openEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
      gate.resolve();
      await h.sessions.idle();
      assert.equal(fixed.openInputs.length, 1, "must not retry when expectedPermissionMode conflicts");
      const [first] = h.read.history("t1", null, 10).turns;
      assert.equal(first?.status, "failed");
      assert.match(first?.error ?? "", /permission_mode_changed/);
    }

    {
      // 4c. Same resolved target ("ask" -> "auto" on ["ask", "full"] provider): must not retry LaunchPermissionChanged.
      const openEntered = deferred();
      const gate = deferred();
      const stricter = new LaunchFixedAdapter({
        provider: "stricter",
        displayName: "Stricter",
        capabilities: { permissionModes: ["ask", "full"] },
      });
      const h = await setup([stricter], { provider: "stricter", mode: "ask" });
      stricter.onBeforeOpen = async () => {
        openEntered.resolve();
        await gate.promise;
        throw new LaunchPermissionChanged();
      };
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "m1" });
      await openEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      gate.resolve();
      await h.sessions.idle();
      assert.equal(stricter.openInputs.length, 1, "must not retry when resolved provider target did not change");
      assert.equal(h.read.history("t1", null, 10).turns[0]?.status, "failed");
    }

    // 5. Close failure in discardOpeningRuntime (mid-open reopen) and #drop (reuse reopen) MUST NOT be swallowed to open a second process.
    {
      // 5a. Mid-open reopen where stale runtime.close() rejects.
      const openEntered = deferred();
      const gate = deferred();
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const origOpen = fixed.openSession.bind(fixed);
      fixed.openSession = async (input) => {
        const session = await origOpen(input);
        session.close = async () => {
          throw new Error("stale opening close failed");
        };
        return session;
      };
      fixed.onBeforeOpen = async () => {
        openEntered.resolve();
        await gate.promise;
      };
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });
      h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "m1" });
      await openEntered.promise;
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      gate.resolve();
      await h.sessions.idle();

      assert.equal(fixed.openInputs.length, 1, "must not open a second process when discardOpeningRuntime close fails");
      const [first] = h.read.history("t1", null, 10).turns;
      assert.equal(first?.status, "failed");
      assert.match(first?.error ?? "", /stale opening close failed/);
    }

    {
      // 5b. Reuse reopen (mustReopenForMode) where old idle runtime.close() rejects.
      const fixed = new LaunchFixedAdapter({ provider: "fixed", displayName: "Fixed" });
      const h = await setup([fixed], { provider: "fixed", mode: "ask" });
      await h.send("m1");
      const s1 = fixed.sessions[0]!;
      const nativeId = s1.nativeThreadId;
      s1.reply("r1");
      await h.sessions.idle();

      s1.close = async () => {
        throw new Error("idle reopen close failed");
      };
      h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "auto" });
      await h.sessions.idle();
      await h.send("m2");

      assert.equal(fixed.openInputs.length, 1, "must not open a replacement process when dropping old runtime fails");
      assert.equal(h.read.nativeThreadId("t1", "fixed"), nativeId, "native binding must stay intact");
      const [, second] = h.read.history("t1", null, 10).turns;
      assert.equal(second?.status, "failed");
      assert.match(second?.error ?? "", /idle reopen close failed/);
    }
  });
});
