import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  parseHostTurnError,
  requestTarget,
  type Command,
  type ModelInfo,
  type ProviderId,
  type ProviderSnapshot,
  type ProviderStatus,
} from "@suco/protocol";
import { StructuredHostError } from "../errors.ts";
import { CodexAdapter } from "../harnesses/codex/adapter.ts";
import { CodexAppServer } from "../harnesses/codex/appServer.ts";
import { NonRetryableCompletionError, SteerRejected, type SessionRuntime } from "../harnesses/contract.ts";
import { FakeAdapter, type FakeAdapterOptions, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderLifecycle } from "../harnesses/providerLifecycle.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { CODEX_ARCHIVE } from "../orchestration/codexArchives.ts";
import { EffectDeferred, EffectPermanentError } from "../orchestration/effects.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { deferred, TEST_MODEL, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { codexArchiveHandler } from "./codexArchives.ts";
import { SessionManager } from "./manager.ts";
import { cutConversations } from "./nativeCuts.ts";
import { queuePrepareHandler } from "./queuePrepare.ts";
import { titleHandler } from "./titles.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

interface LifecycleHarness {
  lifecycle: ProviderLifecycle;
  wakes: number;
  withOpCalls: number;
  awaitAdmissionCalls: number;
  refreshCalls: number;
  statusOverride: ProviderStatus | null;
  notifyCount: number;
  invalidateIdentity(reason: "account" | "source", now: number): void;
  confirmIdentity(): void;
  beginVerification(): () => void;
  defer(): void;
}

async function setupLifecycle(options: FakeAdapterOptions & { idleCloseMs?: number; steerSettleMs?: number } = {}) {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-lifecycle-");
  let clock = 1_000;
  const orchestrator = new Orchestrator(db, { scratchRoot, now: () => (clock += 10) });
  const adapter = new FakeAdapter(options);
  const baseProviders = new ProviderRegistry([adapter], { log: () => {}, quotaIntervalMs: 0 });
  await baseProviders.refresh("claude");

  const ctl: LifecycleHarness = {
    lifecycle: null as unknown as ProviderLifecycle,
    wakes: 0,
    withOpCalls: 0,
    awaitAdmissionCalls: 0,
    refreshCalls: 0,
    statusOverride: null,
    notifyCount: 0,
    invalidateIdentity(reason, now) {
      ctl.lifecycle.invalidateIdentity(reason, now, () => {});
    },
    confirmIdentity() {
      ctl.lifecycle.accept(undefined, "account-b", true);
    },
    beginVerification() {
      ctl.lifecycle.beginVerification();
      return () => ctl.lifecycle.endVerification();
    },
    defer() {
      ctl.lifecycle.defer();
    },
  };
  ctl.lifecycle = new ProviderLifecycle(() => {
    ctl.wakes++;
  });

  // Exercise the real registry's admission check against the simulated detection status.
  const originalSnapshot = baseProviders.snapshot.bind(baseProviders);
  baseProviders.snapshot = (provider) => {
    const snap = originalSnapshot(provider);
    if (!snap || provider !== "claude" || !ctl.statusOverride) return snap;
    return { ...snap, status: ctl.statusOverride };
  };

  const assertAdmission = (provider: ProviderId, expectedIdentity?: number) => {
    baseProviders.assertAdmission(provider);
    if (provider !== "claude") return;
    if (ctl.lifecycle.blocked || (expectedIdentity !== undefined && expectedIdentity !== ctl.lifecycle.identityEpoch)) {
      throw new StructuredHostError("provider_rebind_required", "Provider account or installation changed", {
        name: baseProviders.providerName(provider),
      });
    }
  };

  const providers = new Proxy(baseProviders, {
    get(target, prop) {
      if (prop === "identityEpoch") {
        return (provider: ProviderId) =>
          provider === "claude" ? ctl.lifecycle.identityEpoch : target.identityEpoch(provider);
      }
      if (prop === "identityChangedSince") {
        return (provider: ProviderId, createdAt: number) =>
          provider === "claude"
            ? ctl.lifecycle.changedAt != null && createdAt <= ctl.lifecycle.changedAt
            : target.identityChangedSince(provider, createdAt);
      }
      if (prop === "assertAdmission") {
        return assertAdmission;
      }
      if (prop === "awaitAdmission") {
        return async (provider: ProviderId, expectedIdentity = providers.identityEpoch(provider)) => {
          if (provider === "claude") {
            ctl.awaitAdmissionCalls++;
            while (ctl.lifecycle.verification) await ctl.lifecycle.verification;
            assertAdmission(provider, expectedIdentity);
            return;
          }
          await target.awaitAdmission(provider, expectedIdentity);
        };
      }
      if (prop === "withOperation") {
        return <T>(
          provider: ProviderId,
          run: () => Promise<T>,
          expectedIdentity = providers.identityEpoch(provider),
        ): Promise<T> => {
          if (provider === "claude") {
            ctl.withOpCalls++;
            return ctl.lifecycle.withOperation(() => assertAdmission(provider, expectedIdentity), run);
          }
          return target.withOperation(provider, run, expectedIdentity);
        };
      }
      if (prop === "notifyIdle") {
        return (provider: ProviderId) => {
          if (provider === "claude") {
            ctl.notifyCount++;
            ctl.lifecycle.notifyIdle();
            return;
          }
          target.notifyIdle(provider);
        };
      }
      if (prop === "snapshots") {
        return (): ProviderSnapshot[] =>
          target
            .snapshots()
            .map((snap) =>
              snap.provider === "claude" && ctl.statusOverride ? { ...snap, status: ctl.statusOverride } : snap,
            );
      }
      if (prop === "refresh") {
        return (provider: ProviderId, opts?: Parameters<ProviderRegistry["refresh"]>[1]) => {
          if (provider === "claude") ctl.refreshCalls++;
          return target.refresh(provider, opts);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const logs: string[] = [];
  const sessions = new SessionManager({
    orchestrator,
    providers,
    log: (...parts) => logs.push(parts.map(String).join(" ")),
    idleCloseMs: options.idleCloseMs,
    steerSettleMs: options.steerSettleMs,
  });
  sessions.start();

  cleanups.push(async () => {
    await sessions.stop();
    await baseProviders.stop();
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  });

  let seq = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c-${++seq}`, command });
  run({ type: "thread.create", threadId: "t1", projectId: null, title: "", ...THREAD_DEFAULTS });
  const send = async (messageId: string, text = messageId, threadId = "t1") => {
    run({ type: "thread.sendMessage", threadId, messageId, text });
    await sessions.idle();
  };
  const session = (i = 0): FakeSession => {
    const s = adapter.sessions[i];
    assert.ok(s, `session ${i} exists`);
    return s;
  };
  return {
    db,
    orchestrator,
    read: orchestrator.readModel,
    adapter,
    providers,
    baseProviders,
    sessions,
    ctl,
    logs,
    run,
    send,
    session,
    now: () => clock,
  };
}

describe("session manager provider lifecycle coordination", () => {
  test("hasProviderBindings tracks opening, active turns, open bindings, requests, closing, and clears once released", async () => {
    const openGate = deferred();
    const openEntered = deferred();
    const h = await setupLifecycle();
    assert.equal(h.sessions.hasProviderBindings("claude"), false);

    const origOpen = h.adapter.openSession.bind(h.adapter);
    h.adapter.openSession = async (input) => {
      openEntered.resolve();
      await openGate.promise;
      return origOpen(input);
    };

    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "hi" });
    await openEntered.promise;
    assert.equal(h.sessions.hasProviderBindings("claude"), true, "opening session counts as bound");
    openGate.resolve();
    await h.sessions.idle();
    assert.equal(h.sessions.hasProviderBindings("claude"), true, "active turn counts as bound");

    const s = h.session();
    const replyPromise = s.ask("req-1", {
      kind: "tool_approval",
      tool: { kind: "command", command: "ls", cwd: null },
      reason: "check",
      allowForSession: false,
    });
    const [req] = h.read.pendingRequests("t1");
    assert.ok(req);

    // Block respondToRequest to verify in-flight delivery keeps hasProviderBindings true and blocks idle close.
    const respondEntered = deferred();
    const respondGate = deferred();
    const origRespond = s.respondToRequest.bind(s);
    s.respondToRequest = async (id, answer) => {
      respondEntered.resolve();
      await respondGate.promise;
      return origRespond(id, answer);
    };

    // Answer the request (which pauses in respondToRequest), then complete the turn while delivery is still in flight.
    h.run({
      type: "request.respond",
      threadId: "t1",
      requestId: req.id,
      ...requestTarget(req),
      answer: { kind: "approve", scope: "once" },
    });
    await respondEntered.promise;
    s.reply("done");
    await new Promise((r) => setImmediate(r));
    assert.equal(h.read.activeTurn("t1"), undefined);
    await h.sessions.closeIdleProviderSessions("claude");
    assert.equal(s.closed, false, "in-flight request delivery prevents idle close");
    assert.equal(h.sessions.hasProviderBindings("claude"), true, "in-flight request delivery keeps binding active");

    const notifyBefore = h.ctl.notifyCount;
    respondGate.resolve();
    await replyPromise;
    await h.sessions.idle();
    assert.ok(h.ctl.notifyCount > notifyBefore, "completing request delivery notifies idle");

    // Gate runtime.close to confirm closing runtime still reports hasProviderBindings = true until settled.
    const closeEntered = deferred();
    const closeGate = deferred();
    const origClose = s.close.bind(s);
    s.close = async () => {
      closeEntered.resolve();
      await closeGate.promise;
      return origClose();
    };
    const closing = h.sessions.closeIdleProviderSessions("claude");
    await closeEntered.promise;
    assert.equal(h.sessions.hasProviderBindings("claude"), true, "runtime still closing counts as bound");
    closeGate.resolve();
    await closing;
    assert.equal(s.closed, true);
    assert.equal(h.sessions.hasProviderBindings("claude"), false, "no bindings remain once idle close settles");
  });

  test("closeIdleProviderSessions preserves sessions with localServices (non-empty or failing read) and re-checks before drop", async () => {
    const h = await setupLifecycle();
    await h.send("m1");
    const s = h.session();
    s.reply("ok");
    await h.sessions.idle();

    let mode: "running" | "starting" | "error" | "empty_race" | "empty" = "running";
    const listEntered = deferred();
    const listGate = deferred();
    Object.assign(s, {
      localServices: {
        async list() {
          if (mode === "running") {
            return {
              services: [
                {
                  id: "svc-1",
                  command: "vite",
                  cwd: "/tmp",
                  pid: 123,
                  startedAt: 100,
                  status: "running",
                  ports: [5173],
                  urls: ["http://localhost:5173"],
                },
              ],
              truncated: false,
            };
          }
          if (mode === "starting") return { supported: true, watch: true, services: [] };
          if (mode === "error") throw new Error("probe failed");
          if (mode === "empty_race") {
            listEntered.resolve();
            await listGate.promise;
          }
          return { services: [], truncated: false };
        },
        async stop() {},
        async logs() {
          return { text: "", truncated: false };
        },
      },
    });
    const runtime = s as unknown as SessionRuntime;

    // 1. Running local service keeps session open; does not spin notifyIdle.
    h.ctl.defer();
    const wakesBefore = h.ctl.wakes;
    await h.sessions.closeIdleProviderSessions("claude");
    await Promise.resolve();
    assert.equal(s.closed, false);
    assert.equal(h.sessions.hasProviderBindings("claude"), true);
    assert.equal(h.ctl.wakes, wakesBefore, "retaining a busy session must not spin wakeups");

    assert.equal(h.sessions.localServices("t1")?.provider, "claude");
    mode = "starting";
    await h.sessions.closeIdleProviderSessions("claude");
    assert.equal(s.closed, false, "a background terminal with no port yet must not be closed");

    // 2. Reading localServices failing also keeps session open.
    mode = "error";
    await h.sessions.closeIdleProviderSessions("claude");
    assert.equal(s.closed, false);
    assert.equal(h.sessions.hasProviderBindings("claude"), true);

    // 3. Re-check right before final drop: a goal read starting during localServices.list() aborts the drop.
    mode = "empty_race";
    const goalEntered = deferred();
    const goalGate = deferred();
    runtime.readGoal = async () => {
      goalEntered.resolve();
      await goalGate.promise;
      return null;
    };
    const closingRace = h.sessions.closeIdleProviderSessions("claude");
    await listEntered.promise;
    const goalPromise = h.sessions.getGoal("t1");
    await goalEntered.promise;
    listGate.resolve();
    await closingRace;
    assert.equal(s.closed, false, "final re-check must abort drop when getGoal started mid-check");
    assert.equal(h.ctl.lifecycle.occupied, true, "getGoal holds withOperation");
    goalGate.resolve();
    await goalPromise;
    assert.equal(h.ctl.lifecycle.occupied, false);

    // 4. Truly empty and idle now closes cleanly.
    mode = "empty";
    await h.sessions.closeIdleProviderSessions("claude");
    assert.equal(s.closed, true);
    assert.equal(h.sessions.hasProviderBindings("claude"), false);
  });

  test("mcpStatus outside chain, getGoal, clearGoal, and predictPrompt protect open session from idle close and use withOperation", async () => {
    const h = await setupLifecycle();
    await h.send("m1");
    const s = h.session();
    const runtime = s as unknown as SessionRuntime;

    // Offer a prediction when m1 finishes.
    const predictEntered = deferred();
    const predictGate = deferred();
    runtime.predictPrompt = async () => {
      predictEntered.resolve();
      await predictGate.promise;
      return "next step";
    };
    s.reply("ok");
    await h.sessions.idle();

    // 1. mcpStatus runs runtime.mcpServers() outside state.chain: must stay protected by withOperation + runtimeUsers.
    const mcpEntered = deferred();
    const mcpGate = deferred();
    s.mcpServers = async () => {
      mcpEntered.resolve();
      await mcpGate.promise;
      return [];
    };
    const mcpPromise = h.sessions.mcpStatus("t1");
    await mcpEntered.promise;
    assert.equal(h.ctl.lifecycle.occupied, true, "mcpStatus holds withOperation while mcpServers() is in flight");
    await h.sessions.closeIdleProviderSessions("claude");
    assert.equal(s.closed, false, "closeIdleProviderSessions must not drop session during out-of-chain mcpStatus");
    assert.equal(h.sessions.hasProviderBindings("claude"), true);
    mcpGate.resolve();
    await mcpPromise;
    assert.equal(h.ctl.lifecycle.occupied, false);

    // 2. predictPrompt holds withOperation and protects open session until completion.
    const turnId = h.read.latestTurn("t1")!.id;
    h.ctl.defer();
    const wakesBeforePredict = h.ctl.wakes;
    h.sessions.predictPrompt("t1", turnId);
    await predictEntered.promise;
    assert.equal(h.ctl.lifecycle.occupied, true, "predictPrompt holds withOperation");
    await h.sessions.closeIdleProviderSessions("claude");
    assert.equal(s.closed, false, "closeIdleProviderSessions must not drop session during active predictPrompt");
    predictGate.resolve();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(h.ctl.lifecycle.occupied, false);
    assert.ok(h.ctl.wakes > wakesBeforePredict, "predictPrompt completion wakes deferred lifecycle");

    // 3. clearGoal holds withOperation and protects open session.
    const clearEntered = deferred();
    const clearGate = deferred();
    runtime.clearGoal = async () => {
      clearEntered.resolve();
      await clearGate.promise;
    };
    const clearPromise = h.sessions.clearGoal("t1");
    await clearEntered.promise;
    assert.equal(h.ctl.lifecycle.occupied, true, "clearGoal holds withOperation");
    await h.sessions.closeIdleProviderSessions("claude");
    assert.equal(s.closed, false, "closeIdleProviderSessions must not drop session during clearGoal");
    clearGate.resolve();
    await clearPromise;
    assert.equal(h.ctl.lifecycle.occupied, false);

    // 4. Now that all operations finished, idle close releases the session.
    await h.sessions.closeIdleProviderSessions("claude");
    assert.equal(s.closed, true);
    assert.equal(h.sessions.hasProviderBindings("claude"), false);
  });

  test("awaitAdmission waits on chain-free verification barrier without deadlocking session chain and honors interrupt", async () => {
    const h = await setupLifecycle();
    const releaseVerify = h.ctl.beginVerification();

    // Send a turn while verification barrier is held.
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "after verify" });
    await new Promise((r) => setImmediate(r));
    assert.equal(h.adapter.sessions.length, 0, "must not open session while verification is in progress");
    assert.equal(h.ctl.refreshCalls, 0, "must not call providers.refresh inside session chain");

    releaseVerify();
    await h.sessions.idle();
    assert.equal(h.adapter.sessions.length, 1);
    assert.equal(h.session().turns[0]?.text, "after verify");
    h.session().reply("ok");
    await h.sessions.idle();

    // Second check: interrupt while waiting on verification cancels the turn cleanly without opening/sending.
    await h.sessions.closeIdleProviderSessions("claude");
    const releaseVerify2 = h.ctl.beginVerification();
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "cancelled" });
    await new Promise((r) => setImmediate(r));
    const turn2 = h.read.activeTurn("t1")!;
    assert.equal(turn2.status, "pending");
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: turn2.id });
    assert.equal(h.read.turn(turn2.id)?.status, "interrupted");
    releaseVerify2();
    await h.sessions.idle();
    assert.equal(h.adapter.sessions.length, 1, "interrupted turn never opens a new session");
  });

  test("identity change rejects pending/preparing turns before handoff or delivery and never replays on new account", async () => {
    const h = await setupLifecycle();
    await h.send("m1");
    h.session().reply("r1");
    await h.sessions.idle();

    // Block openSession (or restoreGate) to simulate identity change mid-preparation.
    const workspace = h.read.requireWorkspace(h.read.thread("t1")!.workspaceId);
    const gateEntered = deferred();
    const gateRelease = deferred();
    const holdRestore = h.sessions.restoreGate.run(workspace, async () => {
      gateEntered.resolve();
      await gateRelease.promise;
    });
    await gateEntered.promise;

    // m2 requested under identityEpoch 0.
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "old account secret" });
    const turn2 = h.read.activeTurn("t1")!;
    assert.equal(turn2.status, "pending");

    // Account switches to B AND even finishes confirming identity (epoch = 2, blocked = null) before m2 resumes!
    h.ctl.invalidateIdentity("account", h.now());
    h.ctl.confirmIdentity();
    assert.ok(h.ctl.lifecycle.identityEpoch >= 1);
    assert.equal(h.ctl.lifecycle.blocked, null);

    gateRelease.resolve();
    await holdRestore;
    await h.sessions.idle();

    assert.equal(
      h.read.turn(turn2.id)?.status,
      "failed",
      "old-epoch pending turn must fail instead of crossing accounts",
    );
    assert.match(h.read.turn(turn2.id)?.error ?? "", /account or installation changed/i);
    assert.equal(h.session().turns.length, 1, "old message must never be delivered to provider");

    // A brand-new message created after confirmIdentity succeeds on the new account.
    await h.sessions.closeIdleProviderSessions("claude");
    await h.send("m3", "new account message");
    assert.equal(h.session(1).turns[0]?.text, "new account message");
    h.session(1).reply("r3");
    await h.sessions.idle();
  });

  test("turn.requested while identity is already blocked stays rejected even if confirmIdentity runs before chain executes", async () => {
    const h = await setupLifecycle();
    // Hold t1's chain so turn.requested queues behind exclusive work.
    const chainEntered = deferred();
    const chainRelease = deferred();
    const exclusive = h.sessions.exclusive("t1", async () => {
      chainEntered.resolve();
      await chainRelease.promise;
    });
    await chainEntered.promise;

    // Identity boundary is currently blocked (epoch = 1, blocked = "account").
    h.ctl.invalidateIdentity("account", h.now());
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-blocked", text: "must not cross" });
    const blockedTurn = h.read.activeTurn("t1")!;

    // Confirm identity BEFORE t1's chain runs #startTurn!
    h.ctl.confirmIdentity();
    chainRelease.resolve();
    await exclusive;
    await h.sessions.idle();

    assert.equal(h.read.turn(blockedTurn.id)?.status, "failed");
    assert.equal(h.adapter.sessions.length, 0, "turn requested while blocked must never execute after rebind");
  });

  test("confirmed unavailable prevents reusing an already-open idle binding for turns, MCP, goal, prediction, and steer", async () => {
    const h = await setupLifecycle();
    await h.send("m1");
    const s = h.session();
    const runtime = s as unknown as SessionRuntime;
    runtime.readGoal = async () => ({ condition: "g", status: "active", iterations: 1, lastReason: null, setAt: 100 });
    runtime.clearGoal = async () => {};
    runtime.predictPrompt = async () => "pred";
    s.reply("r1");
    await h.sessions.idle();

    // Mark provider confirmed not_logged_in while session `s` is still open.
    h.ctl.statusOverride = { state: "not_logged_in", version: "1.0.0", message: "logged out" };

    await assert.rejects(h.sessions.mcpStatus("t1"), /not_logged_in/);
    await assert.rejects(h.sessions.getGoal("t1"), /not_logged_in/);
    await assert.rejects(h.sessions.clearGoal("t1"), /not_logged_in/);
    assert.throws(() => h.sessions.predictPrompt("t1", h.read.latestTurn("t1")!.id), /not_logged_in/);

    // New turn must fail rather than reusing `s`.
    await h.send("m2", "should fail");
    const turn2 = h.read.latestTurn("t1")!;
    assert.equal(turn2.status, "failed");
    assert.match(turn2.error ?? "", /not_logged_in/);
    assert.equal(s.turns.length, 1, "must not reuse open binding when confirmed unavailable");

    // Restore ready, start a running turn, then become not_logged_in and attempt steer + controls.
    h.ctl.statusOverride = null;
    await h.send("m3", "running");
    assert.equal(h.read.activeTurn("t1")?.status, "running");

    // Open a pending approval request on the running turn.
    const approvalPromise = s.ask("req-2", {
      kind: "tool_approval",
      tool: { kind: "command", command: "echo hi", cwd: null },
      reason: "need permission",
      allowForSession: false,
    });
    const [req] = h.read.pendingRequests("t1");
    assert.ok(req);

    // Queue a steer message, then block identity & mark not_logged_in.
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m4-steer", text: "new content" });
    h.ctl.invalidateIdentity("account", h.now());
    h.ctl.statusOverride = { state: "not_logged_in", version: "1.0.0", message: "logged out" };

    // Steer is new content -> rejected without calling runtime.steerTurn.
    h.run({ type: "queue.sendNow", threadId: "t1", messageId: "m4-steer" });
    await h.sessions.idle();
    assert.equal(s.steers.length, 0, "steer must be rejected after identity change / confirmed unavailable");

    // Control 1: answering existing pending approval continues on original binding!
    h.run({
      type: "request.respond",
      threadId: "t1",
      requestId: req.id,
      ...requestTarget(req),
      answer: { kind: "approve", scope: "once" },
    });
    const deliveredAnswer = await approvalPromise;
    assert.deepEqual(deliveredAnswer, { kind: "approve", scope: "once" });

    // Control 2: stopping existing turn continues on original binding!
    const runningTurn = h.read.activeTurn("t1")!;
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: runningTurn.id });
    await h.sessions.idle();
    assert.equal(s.interrupts, 1, "interrupt must reach original binding even when blocked/logged out");
    assert.equal(h.read.turn(runningTurn.id)?.status, "interrupted");
  });

  test("identity change right before startTurn delivery boundary rejects turn without delivering, and prewarmSide uses withOperation", async () => {
    const h = await setupLifecycle();
    await h.send("m1");
    const s = h.session();
    s.reply("r1");
    await h.sessions.idle();

    // Flip identity inside startTurn before calling the delivery check callback.
    let delivered = 0;
    const origStart = s.startTurn.bind(s);
    s.startTurn = async (input, authorize) => {
      h.ctl.invalidateIdentity("source", h.now());
      authorize?.();
      delivered++;
      return origStart(input, authorize);
    };

    await h.send("m2", "blocked at wire boundary");
    assert.equal(delivered, 0, "startTurn checkDelivery must reject after identity change");
    const turn2 = h.read.latestTurn("t1")!;
    assert.equal(turn2.status, "failed");
    assert.match(turn2.error ?? "", /account or installation changed/i);

    // Restore identity, verify prewarmSide holds withOperation while opening.
    h.ctl.confirmIdentity();
    await h.sessions.closeIdleProviderSessions("claude");
    const openEntered = deferred();
    const openGate = deferred();
    const origOpen = h.adapter.openSession.bind(h.adapter);
    h.adapter.openSession = async (input) => {
      openEntered.resolve();
      await openGate.promise;
      return origOpen(input);
    };
    h.run({
      type: "side.open",
      threadId: "side-1",
      ownerThreadId: "t1",
      anchor: {
        mainProvider: "claude",
        mainNativeId: null,
        throughTurnId: null,
        claudeMessageUuid: null,
        codexLastTurnId: null,
        throughOrdinal: 0,
        mainTurnRunning: false,
        mainRunningPrompt: null,
        runningTurnId: null,
        mainRunningPartial: null,
        contextAfter: 0,
      },
    });
    h.sessions.prewarmSide("side-1");
    await openEntered.promise;
    assert.equal(h.ctl.lifecycle.occupied, true, "prewarmSide holds withOperation while opening");
    assert.equal(h.sessions.hasProviderBindings("claude"), true);
    openGate.resolve();
    await h.sessions.idle();
    assert.equal(h.ctl.lifecycle.occupied, false);
  });
});

describe("non-turn native work lifecycle guards (titles, nativeCuts, codexArchives, queuePrepare)", () => {
  test("titleHandler skips old turns via identityChangedSince without deferring, and wraps complete in withOperation", async () => {
    const h = await setupLifecycle();
    await h.send("m1", "排查多 Provider 生命周期切换问题");
    const turn1 = h.read.activeTurn("t1")!;
    h.session().reply("我来看看。");
    await h.sessions.idle();

    const completeEntered = deferred();
    const completeGate = deferred();
    let completeCalls = 0;
    Object.assign(h.adapter, {
      complete: async () => {
        completeCalls++;
        completeEntered.resolve();
        await completeGate.promise;
        return "生命周期切换";
      },
    });
    // Populate model catalog so automaticTitleModel selects claude.
    const model: ModelInfo = {
      id: TEST_MODEL.model,
      label: "Claude",
      efforts: ["low"],
      defaultEffort: "low",
      speeds: [],
      isDefault: true,
    };
    const origSnapshots = h.providers.snapshots.bind(h.providers);
    const providersWithModels = new Proxy(h.providers, {
      get(target, prop) {
        if (prop === "snapshots") {
          return () => origSnapshots().map((s) => ({ ...s, models: [model] }));
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    // 1. Normal call runs inside withOperation.
    const generate = titleHandler(h.orchestrator, providersWithModels);
    const running = generate({ threadId: "t1", turnId: turn1.id }, {} as never);
    await completeEntered.promise;
    assert.equal(h.ctl.lifecycle.occupied, true, "titleHandler holds withOperation while complete runs");
    completeGate.resolve();
    const cmds = await running;
    assert.equal(h.ctl.lifecycle.occupied, false);
    assert.equal(cmds?.length, 1);
    assert.equal(completeCalls, 1);

    // 2. Identity changed after turn1.createdAt + provider checking: skip immediately (do not defer to new account!).
    h.ctl.invalidateIdentity("account", h.now());
    h.ctl.statusOverride = { state: "checking" };
    // Both automatic and explicit titleModel must skip directly without throwing EffectDeferred.
    assert.deepEqual(await generate({ threadId: "t1", turnId: turn1.id }, {} as never), []);
    h.run({
      type: "settings.update",
      patch: {
        titleModel: { provider: "claude", model: TEST_MODEL.model, effort: "low", speed: null, ultracode: false },
      },
    });
    assert.deepEqual(await generate({ threadId: "t1", turnId: turn1.id }, {} as never), []);
    assert.equal(completeCalls, 1, "complete must never run after identityChangedSince");

    // Even after confirmIdentity() brings provider back to ready on account B, old turn1 still skips.
    h.ctl.confirmIdentity();
    h.ctl.statusOverride = null;
    assert.deepEqual(await generate({ threadId: "t1", turnId: turn1.id }, {} as never), []);
    assert.equal(completeCalls, 1, "old turn title must never be sent to new account B");
  });

  test("cutConversations wraps forkConversation in withOperation and respects admission", async () => {
    const forkEntered = deferred();
    const forkGate = deferred();
    const h = await setupLifecycle({
      fork: {
        gate: async () => {
          forkEntered.resolve();
          await forkGate.promise;
        },
      },
    });
    await h.send("m1");
    const turn1 = h.read.activeTurn("t1")!;
    h.session().reply("r1");
    await h.sessions.idle();

    const plan = {
      provider: "claude" as const,
      guestModel: null,
      conversation: h.session().nativeThreadId,
      kept: [{ turn: { ...h.read.turn(turn1.id)!, nativeTurnId: "nt-1" }, anchor: null }],
      later: true,
      uncertain: false,
    };

    const cutting = cutConversations(h.providers, [plan], "/tmp", "fork", () => {});
    await forkEntered.promise;
    assert.equal(h.ctl.lifecycle.occupied, true, "cutConversations holds withOperation during forkConversation");
    forkGate.resolve();
    const cuts = await cutting;
    assert.equal(h.ctl.lifecycle.occupied, false);
    assert.equal(cuts.length, 1);
    assert.ok(cuts[0]?.to);

    // When identity is blocked, cutConversations rejects without invoking forkConversation.
    const forksBefore = h.adapter.forks.length;
    h.ctl.invalidateIdentity("account", h.now());
    await assert.rejects(
      cutConversations(h.providers, [plan], "/tmp", "fork", () => {}),
      /account/i,
    );
    assert.equal(h.adapter.forks.length, forksBefore);
  });

  test("queuePrepareHandler rejects legacy entries when identity changed or admission is blocked", async () => {
    const h = await setupLifecycle();
    const thread = h.read.thread("t1")!;
    const workspace = h.read.requireWorkspace(thread.workspaceId);

    // Start a running turn so a second message queues up.
    await h.send("m1");
    h.run({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "queued" });
    const entry = h.read.queueEntry("m2")!;
    // Mark preparing via internal helper-equivalent test: simulate blocked admission check via readModel spy.
    const fakeOrchestrator = {
      readModel: {
        thread: () => thread,
        queueEntry: () => ({ ...entry, preparing: true, pausedAt: null, steering: false }),
        queuePrepareId: () => "prep-1",
        workspace: () => workspace,
      },
    } as unknown as Orchestrator;

    const handler = queuePrepareHandler(fakeOrchestrator, h.providers, h.sessions);
    const payload = {
      threadId: "t1",
      entryId: "m2",
      prepareId: "prep-1",
      targetProvider: "claude",
      workspaceId: workspace.id,
      workspaceVersion: workspace.version,
    };

    // Identity changed after entry.createdAt -> check_failed.
    h.ctl.invalidateIdentity("account", h.now());
    const cmds = await handler(payload, { effectId: 1, attempt: 1 });
    assert.equal(cmds?.[0]?.type, "queue.prepareResolved");
    assert.equal((cmds?.[0] as { outcome?: string } | undefined)?.outcome, "check_failed");

    // Even after confirmIdentity() (new account), old entry created before change still gets check_failed.
    h.ctl.confirmIdentity();
    const cmdsAfterConfirm = await handler(payload, { effectId: 1, attempt: 1 });
    assert.equal((cmdsAfterConfirm?.[0] as { outcome?: string } | undefined)?.outcome, "check_failed");
  });

  test("codexArchiveHandler runs syncArchive inside withOperation and defers when identity is blocked", async (t) => {
    const dir = makeTempDir("suco-archive-life-");
    writeFileSync(join(dir, "codex"), "#!/bin/sh\necho codex-cli 0.177.3\n", { mode: 0o700 });
    const db = openDatabase(":memory:");
    let now = 1_000;
    const o = new Orchestrator(db, { now: () => now, scratchRoot: dir });
    const processes = new ProcessSupervisor(db, () => {});
    const adapter = new CodexAdapter({ processes, path: async () => dir, log: () => {}, clientVersion: "test" });
    const baseProviders = new ProviderRegistry([adapter], { log: () => {} });

    const life = new ProviderLifecycle(() => {});
    const archiveEntered = deferred();
    const archiveGate = deferred();
    let archiveCalls = 0;

    const archived = new Set<string>();
    const server = {
      onNotification() {},
      onExit() {},
      setServerRequestHandler() {},
      async close() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === "account/read") return { account: { type: "chatgpt" } };
        if (method === "thread/list") {
          const ids = (params.includedThreadIds ?? []) as string[];
          return {
            data: ids
              .filter((i) => archived.has(i) === params.archived)
              .map((value) => ({ id: value, updatedAt: "2026-12-29T00:00:00Z" })),
            nextCursor: null,
          };
        }
        if (method === "thread/read") {
          return {
            thread: { id: String(params.threadId), status: { type: "idle" }, updatedAt: "2026-12-29T00:00:00Z" },
          };
        }
        if (method === "thread/goal/get") return { goal: null };
        if (method === "thread/queue/list" || method === "thread/backgroundTerminals/list") {
          return { data: [], nextCursor: null };
        }
        if (method === "thread/archive") {
          archiveCalls++;
          archiveEntered.resolve();
          await archiveGate.promise;
          archived.add(String(params.threadId));
          return {};
        }
        return {};
      },
    };
    t.mock.method(CodexAppServer, "start", async () => server);
    assert.equal((await baseProviders.refresh("codex")).status.state, "ready");

    const assertAdmission = (provider: ProviderId, expectedIdentity?: number) => {
      baseProviders.assertAdmission(provider);
      if (life.blocked || (expectedIdentity !== undefined && expectedIdentity !== life.identityEpoch)) {
        throw new StructuredHostError("provider_rebind_required", "Provider account or installation changed", {
          name: "Codex",
        });
      }
    };
    const providers = new Proxy(baseProviders, {
      get(target, prop) {
        if (prop === "identityEpoch") return () => life.identityEpoch;
        if (prop === "assertAdmission") return assertAdmission;
        if (prop === "withOperation") {
          return <T>(_provider: ProviderId, run: () => Promise<T>, expectedIdentity = life.identityEpoch) =>
            life.withOperation(() => assertAdmission("codex", expectedIdentity), run);
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    cleanups.push(async () => {
      await baseProviders.stop();
      await processes.stopAll();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const handler = codexArchiveHandler(
      o.codexArchives,
      providers,
      async () => {},
      () => now,
    );
    // Stub archives.check so we can invoke the handler directly.
    t.mock.method(o.codexArchives, "check", () => "ready" as const);
    const intent = {
      kind: CODEX_ARCHIVE,
      threadId: "t1",
      nativeThreadId: "codex-native-1",
      reason: "archive" as const,
      enqueuedAt: now,
    };

    // 1. Blocked identity defers without touching Codex app-server.
    life.invalidateIdentity("account", now, () => {});
    await assert.rejects(handler(intent, { effectId: 1, attempt: 1 }), EffectDeferred);
    assert.equal(archiveCalls, 0);

    // 2. Confirmed identity runs syncArchive inside withOperation.
    life.accept(undefined, "account-b", true);
    const running = handler(intent, { effectId: 1, attempt: 1 });
    await archiveEntered.promise;
    assert.equal(life.occupied, true, "codexArchiveHandler holds withOperation during syncArchive");
    archiveGate.resolve();
    await running;
    assert.equal(life.occupied, false);
    assert.equal(archiveCalls, 1);
  });

  test("M2: titleHandler re-verifies identity via complete authorizeNative before sending and preserves terminal/defer semantics", async () => {
    const h = await setupLifecycle();
    await h.send("m1", "检查标题生成异步准备期间换号");
    const turn1 = h.read.activeTurn("t1")!;
    h.session().reply("收到。");
    await h.sessions.idle();

    const model: ModelInfo = {
      id: TEST_MODEL.model,
      label: "Claude",
      efforts: ["low"],
      defaultEffort: "low",
      speeds: [],
      isDefault: true,
    };
    const origSnapshots = h.providers.snapshots.bind(h.providers);
    let forceUpdating = false;
    const providersWithModels = new Proxy(h.providers, {
      get(target, prop) {
        if (prop === "snapshots") {
          return () => origSnapshots().map((s) => ({ ...s, models: [model] }));
        }
        if (prop === "assertAdmission") {
          return (provider: ProviderId, expectedIdentity?: number) => {
            if (forceUpdating) {
              throw new StructuredHostError("provider_updating", "updating", { name: provider });
            }
            target.assertAdmission(provider, expectedIdentity);
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    // 1. Identity changes while complete() is paused in async prep -> authorizeNative aborts before prompt send, silently skipping.
    const prepEntered = deferred();
    const prepGate = deferred();
    let sentToProvider = 0;
    Object.assign(h.adapter, {
      complete: async (_prompt: string, _options?: unknown, authorizeNative?: () => void) => {
        prepEntered.resolve();
        await prepGate.promise;
        authorizeNative?.();
        sentToProvider++;
        return "不应送出";
      },
    });
    const generate = titleHandler(h.orchestrator, providersWithModels);
    const pendingTitle = generate({ threadId: "t1", turnId: turn1.id }, {} as never);
    await prepEntered.promise;
    h.ctl.invalidateIdentity("account", h.now());
    prepGate.resolve();
    assert.deepEqual(await pendingTitle, [], "identity change during prep must silently abandon title");
    assert.equal(sentToProvider, 0, "prompt must never be sent after identity change in prep");

    // 2. Originating turn provider changes identity while a DIFFERENT title provider is in async prep -> aborts before send.
    const prep2Entered = deferred();
    const prep2Gate = deferred();
    let sentOnOther = 0;
    const otherTitleProvider = {
      ...h.providers,
      identityEpoch: (p: ProviderId) => (p === "grok" ? 0 : h.providers.identityEpoch(p)),
      identityChangedSince: (p: ProviderId, ts: number) =>
        p === "grok" ? false : h.providers.identityChangedSince(p, ts),
      isDisabled: () => false,
      providerName: (p: ProviderId) => p,
      assertAdmission: (p: ProviderId, ep?: number) => {
        if (p !== "grok") h.providers.assertAdmission(p, ep);
      },
      withOperation: <T>(_p: ProviderId, run: () => Promise<T>) => run(),
      snapshot: (p: ProviderId) =>
        p === "grok"
          ? {
              ...origSnapshots()[0]!,
              provider: "grok",
              models: [model],
            }
          : h.providers.snapshot(p),
      snapshots: () => [
        {
          ...origSnapshots()[0]!,
          provider: "grok",
          models: [model],
        },
      ],
      adapter: (p: ProviderId) =>
        p === "grok"
          ? ({
              provider: "grok",
              complete: async (_prompt: string, _options?: unknown, authorizeNative?: () => void) => {
                prep2Entered.resolve();
                await prep2Gate.promise;
                authorizeNative?.();
                sentOnOther++;
                return "跨提供方旧标题";
              },
            } as never)
          : h.adapter,
    } as unknown as ProviderRegistry;
    // Start a fresh turn whose provider hasn't changed yet.
    h.ctl.confirmIdentity();
    h.run({ type: "thread.create", threadId: "t2", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m2", "原回合换号测试", "t2");
    const turn2 = h.read.activeTurn("t2")!;
    h.session(1).reply("好。");
    await h.sessions.idle();
    const otherTitleRun = titleHandler(h.orchestrator, otherTitleProvider)(
      { threadId: "t2", turnId: turn2.id },
      {} as never,
    );
    await prep2Entered.promise;
    // Invalidate the originating turn's provider (`claude`) while `grok` is preparing the title!
    h.ctl.invalidateIdentity("account", h.now());
    prep2Gate.resolve();
    assert.deepEqual(await otherTitleRun, [], "stale originating turn during prep must silently abandon title");
    assert.equal(sentOnOther, 0, "title must not be sent on grok after originating turn provider changed identity");

    // 3. Updating during prep -> EffectDeferred; post-send NonRetryableCompletionError -> EffectPermanentError.
    h.ctl.confirmIdentity();
    h.run({ type: "thread.create", threadId: "t3", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m3", "延期与终止语义测试", "t3");
    const turn3 = h.read.activeTurn("t3")!;
    h.session(2).reply("好。");
    await h.sessions.idle();

    const prep3Entered = deferred();
    const prep3Gate = deferred();
    Object.assign(h.adapter, {
      complete: async (_prompt: string, _options?: unknown, authorizeNative?: () => void) => {
        prep3Entered.resolve();
        await prep3Gate.promise;
        authorizeNative?.();
        return "ok";
      },
    });
    const deferRun = titleHandler(h.orchestrator, providersWithModels)(
      { threadId: "t3", turnId: turn3.id },
      {} as never,
    );
    await prep3Entered.promise;
    forceUpdating = true;
    prep3Gate.resolve();
    await assert.rejects(deferRun, EffectDeferred);
    forceUpdating = false;

    Object.assign(h.adapter, {
      complete: async (_prompt: string, _options?: unknown, authorizeNative?: () => void) => {
        authorizeNative?.();
        throw new NonRetryableCompletionError("response missing after submission");
      },
    });
    await assert.rejects(
      titleHandler(h.orchestrator, providersWithModels)({ threadId: "t3", turnId: turn3.id }, {} as never),
      EffectPermanentError,
    );
  });

  test("M3: Host-owned delegation_approval does not block parent binding release or idle timer on rebind", async () => {
    const h = await setupLifecycle({ idleCloseMs: 40 });
    await h.send("m1");
    const s = h.session();
    // Delegate to the same provider (`claude`) with escalated permission (`auto` > `ask`) -> creates Host-owned delegation_approval.
    h.run({
      type: "task.delegate",
      taskId: "task-1",
      threadId: "t1",
      childThreadId: "child-1",
      title: "Subtask",
      task: "Do delegated work",
      summary: null,
      contextMode: "task_only",
      target: TEST_MODEL,
      permissionMode: "auto",
      projectId: null,
    });
    s.reply("parent turn done");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("t1"), undefined);
    const [delReq] = h.read.pendingRequests("t1");
    assert.ok(delReq && delReq.request.kind === "delegation_approval");
    assert.equal(delReq.runtimeInstanceId, null);

    // Identity changes on claude -> closeIdleProviderSessions must release parent binding despite pending delegation_approval!
    h.ctl.invalidateIdentity("account", h.now());
    await h.sessions.closeIdleProviderSessions("claude");
    assert.equal(s.closed, true, "delegation_approval must not block closing idle parent binding for rebind");
    assert.equal(h.sessions.hasProviderBindings("claude"), false, "no native bindings remain after release");

    // Rebind succeeds; user can explicitly deny (or approve) the pending delegation_approval cleanly.
    h.ctl.confirmIdentity();
    h.run({
      type: "request.respond",
      threadId: "t1",
      requestId: delReq.id,
      ...requestTarget(delReq),
      answer: { kind: "deny", message: "cancelled after rebind" },
    });
    assert.equal(h.read.request(delReq.id)?.status, "answered");

    // Cross-provider delegation_approval also must not prevent idle timer from releasing parent session.
    h.run({ type: "thread.create", threadId: "t-cross", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("m2", "m2", "t-cross");
    const s2 = h.adapter.sessions.find((sess) => sess.input.threadId === "t-cross")!;
    assert.ok(s2);
    h.run({
      type: "task.delegate",
      taskId: "task-2",
      threadId: "t-cross",
      childThreadId: "child-2",
      title: "Cross-provider",
      task: "Run on codex",
      summary: null,
      contextMode: "task_only",
      target: { ...TEST_MODEL, provider: "codex", model: "gpt" },
      permissionMode: "auto",
      projectId: null,
    });
    s2.reply("done 2");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("t-cross"), undefined);
    assert.equal(
      h.read.pendingRequests("t-cross").some((r) => r.request.kind === "delegation_approval"),
      true,
    );
    await new Promise((r) => setTimeout(r, 80));
    await h.sessions.idle();
    assert.equal(
      s2.closed,
      true,
      "idle timer must still close parent session when only delegation_approval is pending",
    );
  });

  test("M4: steer clear-not-delivered branches pause with provider_changed, keep permission_changed & steer_uncertain precedence, and keep question replies targeted", async () => {
    const h = await setupLifecycle({ steerSettleMs: 30 });
    await h.send("m1");
    const s = h.session();

    // 1. Pre-delivery rejection during steer (blocked in state.chain while identity changes).
    const chainEntered = deferred();
    const chainGate = deferred();
    const holdChain = h.sessions.exclusive("t1", async () => {
      chainEntered.resolve();
      await chainGate.promise;
    });
    await chainEntered.promise;
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-pre-reject",
      text: "pre-reject steer",
      steer: true,
      expectedPermissionMode: "ask",
    });
    h.ctl.invalidateIdentity("account", h.now());
    chainGate.resolve();
    await holdChain;
    await h.sessions.idle();
    assert.equal(s.steers.length, 0, "pre-delivery rejected steer must not reach provider");
    assert.equal(h.read.queueEntry("m-pre-reject")?.pauseReason, "provider_changed");

    // 2. permission_changed takes precedence over provider_changed on clear steer rejection.
    h.ctl.confirmIdentity();
    const chain2Entered = deferred();
    const chain2Gate = deferred();
    const holdChain2 = h.sessions.exclusive("t1", async () => {
      chain2Entered.resolve();
      await chain2Gate.promise;
    });
    await chain2Entered.promise;
    h.run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-perm-wins",
      text: "perm wins",
      steer: true,
      expectedPermissionMode: "ask",
    });
    h.run({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
    h.ctl.invalidateIdentity("account", h.now());
    chain2Gate.resolve();
    await holdChain2;
    await h.sessions.idle();
    assert.equal(h.read.queueEntry("m-perm-wins")?.pauseReason, "permission_changed");

    // Reset mode & identity on a fresh thread t-async to test native input.steerRejected & steer_uncertain timeout.
    h.ctl.confirmIdentity();
    h.run({ type: "thread.create", threadId: "t-async", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("a1", "start", "t-async");
    const sa = h.session(1);
    // Accept steerTurn RPC without immediately confirming so it stays in flight.
    sa.steerTurn = async (input, authorize) => {
      authorize?.();
      sa.steers.push(input);
    };

    // 3. Async native input.steerRejected after identity change (even after confirmIdentity!) -> provider_changed, no extra turn!
    h.run({
      type: "thread.sendMessage",
      threadId: "t-async",
      messageId: "m-native-reject",
      text: "native reject",
      steer: true,
      expectedPermissionMode: "ask",
    });
    await h.sessions.idle();
    assert.equal(sa.steers.length, 1);
    h.ctl.invalidateIdentity("account", h.now());
    h.ctl.confirmIdentity();
    sa.emit({ type: "input.steerRejected", turnId: sa.turnId!, inputId: "m-native-reject" });
    assert.equal(h.read.queueEntry("m-native-reject")?.pauseReason, "provider_changed");
    sa.reply("done a1");
    await h.sessions.idle();
    assert.equal(h.read.turnsFrom("t-async").length, 1, "provider_changed steer must not auto-start an extra turn");

    // 4. In-flight steer that never confirms settles as steer_uncertain when turn ends (never downgraded).
    h.run({ type: "thread.create", threadId: "t-uncertain", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("u1", "start", "t-uncertain");
    const su = h.session(2);
    su.steerTurn = async (input, authorize) => {
      authorize?.();
      su.steers.push(input);
    };
    h.run({
      type: "thread.sendMessage",
      threadId: "t-uncertain",
      messageId: "m-uncertain",
      text: "uncertain steer",
      steer: true,
      expectedPermissionMode: "ask",
    });
    await h.sessions.idle();
    assert.equal(su.steers.length, 1);
    h.ctl.invalidateIdentity("account", h.now());
    su.reply("done u1");
    await new Promise((r) => setTimeout(r, 60));
    await h.sessions.idle();
    assert.equal(h.read.queueEntry("m-uncertain")?.pauseReason, "steer_uncertain");
    assert.equal(h.read.turnsFrom("t-uncertain").length, 1, "uncertain steer must not auto-start an extra turn");

    // 5. thread.replyMessageQuestion is targeted new content: rejected on identity change without falling back to ordinary queue,
    //    while native request.respond on the same turn still succeeds.
    h.ctl.confirmIdentity();
    h.run({ type: "thread.create", threadId: "t-q", projectId: null, title: "", ...THREAD_DEFAULTS });
    await h.send("q1", "ask me", "t-q");
    const sq = h.session(3);
    sq.emit({
      type: "message.completed",
      turnId: sq.turnId!,
      itemId: "msg-q",
      text: "Choose one",
      questions: [{ title: "Pick?", options: ["A", "B"] }],
    });
    const qItem = h.read
      .history("t-q", null, 20)
      .items.find((i) => i.kind === "assistant_message" && i.questions?.length);
    assert.ok(qItem);
    const nativeApproval = sq.ask("req-q", {
      kind: "tool_approval",
      tool: { kind: "command", command: "ls", cwd: null },
      reason: "check",
      allowForSession: false,
    });
    const [pendingNative] = h.read.pendingRequests("t-q");
    assert.ok(pendingNative);

    // Block identity, then submit targeted message question reply -> rejected cleanly & removed (never queued as ordinary message).
    h.ctl.invalidateIdentity("account", h.now());
    h.orchestrator.dispatch({
      commandId: "cmd-q-reply",
      command: {
        type: "thread.replyMessageQuestion",
        threadId: "t-q",
        messageId: "m-q-reply",
        sourceItemId: qItem.id,
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      },
    });
    await h.sessions.idle();
    assert.equal(sq.steers.length, 0, "question reply must not bypass identity admission");
    assert.equal(
      h.read.queueEntry("m-q-reply"),
      undefined,
      "rejected question reply must be removed, never kept as ordinary message",
    );

    // Existing native request.respond still delivers on the original binding.
    h.run({
      type: "request.respond",
      threadId: "t-q",
      requestId: pendingNative.id,
      ...requestTarget(pendingNative),
      answer: { kind: "approve", scope: "once" },
    });
    assert.deepEqual(await nativeApproval, { kind: "approve", scope: "once" });
  });

  test("M5: Codex MCP OAuth login keeps session protected via runtime.busy across idle timer and switch until loginCompleted wakes", async (t) => {
    const dir = makeTempDir("suco-codex-mcp-life-");
    writeFileSync(join(dir, "codex"), "#!/bin/sh\necho codex-cli 0.177.3\n", { mode: 0o700 });
    const db = openDatabase(":memory:");
    const o = new Orchestrator(db, { scratchRoot: dir });
    const processes = new ProcessSupervisor(db, () => {});
    const adapter = new CodexAdapter({ processes, path: async () => dir, log: () => {}, clientVersion: "test" });
    const baseProviders = new ProviderRegistry([adapter], { log: () => {}, quotaIntervalMs: 0 });

    let notifyFn: ((notification: { method: string; params: Record<string, unknown> }) => void) | null = null;
    let serverClosed = false;
    let unsubscribed = 0;
    const server = {
      onNotification(fn: (notification: { method: string; params: Record<string, unknown> }) => void) {
        notifyFn = fn;
      },
      onExit() {},
      setServerRequestHandler() {},
      async close() {
        serverClosed = true;
      },
      async request(method: string) {
        if (method === "account/read") return { account: { type: "chatgpt" } };
        if (method === "thread/start") return { thread: { id: "codex-mcp-1" } };
        if (method === "mcpServer/oauth/login") {
          return { authorizationUrl: "https://example.test/oauth", loginId: "login-1" };
        }
        if (method === "mcpServerStatus/list") return { data: [], nextCursor: null };
        if (method === "thread/backgroundTerminals/list") return { data: [], nextCursor: null };
        if (method === "thread/unsubscribe") {
          unsubscribed++;
          return {};
        }
        return {};
      },
    };
    t.mock.method(CodexAppServer, "start", async () => server);
    assert.equal((await baseProviders.refresh("codex")).status.state, "ready");
    serverClosed = false;

    let wakes = 0;
    const life = new ProviderLifecycle(() => {
      wakes++;
    });
    const providers = new Proxy(baseProviders, {
      get(target, prop) {
        if (prop === "notifyIdle") {
          return () => life.notifyIdle();
        }
        if (prop === "withOperation") {
          return <T>(_p: ProviderId, run: () => Promise<T>, expectedIdentity = life.identityEpoch) =>
            life.withOperation(() => target.assertAdmission("codex", expectedIdentity), run);
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const sessions = new SessionManager({ orchestrator: o, providers, log: () => {}, idleCloseMs: 25 });
    sessions.start();
    cleanups.push(async () => {
      await sessions.stop();
      await baseProviders.stop();
      await processes.stopAll();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    o.dispatch({
      commandId: "c-create",
      command: {
        type: "thread.create",
        threadId: "t-codex",
        projectId: null,
        title: "",
        ...THREAD_DEFAULTS,
        model: { ...TEST_MODEL, provider: "codex", model: "gpt" },
      },
    });

    const started = await sessions.mcpLogin("t-codex", "linear");
    assert.equal(started.authorizationUrl, "https://example.test/oauth");
    assert.equal(life.occupied, false, "mcpLogin RPC returns URL promptly without pinning withOperation");

    // Defer a passive upgrade and run both idle timer, closeIdleProviderSessions, and a guest modelOverride turn while OAuth callback is pending.
    life.defer();
    const wakesBefore = wakes;
    await new Promise((r) => setTimeout(r, 60));
    await sessions.closeIdleProviderSessions("codex");
    assert.equal(serverClosed, false, "Codex app-server must stay alive during pending MCP OAuth login");
    assert.equal(unsubscribed, 0, "Codex session must not be closed during pending MCP OAuth login");
    assert.equal(sessions.hasProviderBindings("codex"), true, "runtime.busy keeps Codex session bound");
    assert.equal(wakes, wakesBefore, "must not spin wakeups while login is pending");

    // A guest modelOverride turn that would replace the open binding must fail with mcp_login_pending without unsubscribing the login session.
    o.dispatch({
      commandId: "c-guest-during-login",
      command: {
        type: "thread.sendMessage",
        threadId: "t-codex",
        messageId: "m-guest-login",
        text: "guest during oauth",
        modelOverride: { ...TEST_MODEL, provider: "codex", model: "gpt-other" },
      },
    });
    await sessions.idle();
    assert.equal(unsubscribed, 0, "guest preemption must not unsubscribe Codex session during pending MCP OAuth login");
    assert.equal(
      serverClosed,
      false,
      "guest preemption must not close Codex app-server during pending MCP OAuth login",
    );
    const guestTurn = o.readModel.latestTurn("t-codex");
    assert.equal(guestTurn?.status, "failed", "guest turn must fail with retryable reason while MCP login is pending");
    assert.match(guestTurn?.error ?? "", /MCP sign-in/i);

    // Complete browser OAuth -> loginCompleted still arrives on original binding, clears runtime.busy, and wakes deferred lifecycle.
    const loginEvents: Array<{ server: string; success: boolean }> = [];
    const unsubLive = sessions.onLive((msg) => {
      if (msg.type === "live.mcpLogin") loginEvents.push({ server: msg.result.server, success: msg.result.success });
    });
    notifyFn!({
      method: "mcpServer/oauthLogin/completed",
      params: {
        name: "linear",
        loginId: "login-1",
        threadId: "codex-mcp-1",
        success: true,
      },
    });
    unsubLive();
    assert.deepEqual(loginEvents, [{ server: "linear", success: true }]);
    await new Promise((r) => setImmediate(r));
    assert.ok(wakes > wakesBefore, "mcp.loginCompleted must wake deferred lifecycle once runtime.busy clears");

    // Now closeIdleProviderSessions releases the Codex session cleanly.
    await sessions.closeIdleProviderSessions("codex");
    assert.equal(unsubscribed, 1, "Codex session closes cleanly after OAuth completes");
    assert.equal(sessions.hasProviderBindings("codex"), false, "session releases cleanly after OAuth completes");
  });

  test("mcpLoginPending protects open binding from guest/cross-provider replacement without blocking same-binding reuse", async () => {
    const db = openDatabase(":memory:");
    const scratchRoot = makeTempDir("suco-mcp-pending-");
    const orchestrator = new Orchestrator(db, { scratchRoot });
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
    const providers = new ProviderRegistry([codex, agy], { log: () => {}, quotaIntervalMs: 0 });
    await Promise.all([providers.refresh("codex"), providers.refresh("antigravity")]);
    const loggedErrors: unknown[] = [];
    const sessions = new SessionManager({
      orchestrator,
      providers,
      log: (...parts) => {
        for (const part of parts) if (part instanceof Error) loggedErrors.push(part);
      },
    });
    sessions.start();
    cleanups.push(async () => {
      await sessions.stop();
      await providers.stop();
      db.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    });

    let seq = 0;
    const run = (command: Command) => orchestrator.dispatch({ commandId: `mp-${++seq}`, command });
    const CODEX = { ...TEST_MODEL, provider: "codex", model: "gpt" };
    const AGY = { ...TEST_MODEL, provider: "antigravity", model: "gemini" };
    run({ type: "thread.create", threadId: "t1", projectId: null, title: "", ...THREAD_DEFAULTS, model: CODEX });
    run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "open codex" });
    await sessions.idle();
    const s = codex.sessions[0]!;
    let loginPending = false;
    Object.defineProperty(s, "mcpLoginPending", {
      get: () => loginPending,
      configurable: true,
    });
    s.reply("opened");
    await sessions.idle();

    // Mark browser MCP login pending on the open Codex binding.
    loginPending = true;

    // 1. Same-binding reuse continues working normally without dropping the session.
    run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-same", text: "same binding ok" });
    await sessions.idle();
    assert.equal(s.closed, false);
    assert.equal(s.turns.length, 2, "same-binding turn must still reuse open session while MCP login is pending");
    s.reply("reused ok");
    await sessions.idle();

    // 2. Guest modelOverride would replace the binding -> rejected with visible retryable error, original binding intact.
    run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-guest",
      text: "guest attempt",
      modelOverride: { ...CODEX, model: "gpt-other" },
    });
    await sessions.idle();
    assert.equal(s.closed, false, "guest preemption must not close session with pending MCP login");
    assert.equal(codex.sessions.length, 1, "must not open a replacement session");
    const guestTurn = orchestrator.readModel.latestTurn("t1")!;
    assert.equal(guestTurn.status, "failed");
    assert.match(guestTurn.error ?? "", /Codex.*MCP sign-in/i);
    const structuredGuestErr = loggedErrors.find(
      (e): e is StructuredHostError => e instanceof StructuredHostError && e.reason === "mcp_login_pending",
    );
    assert.ok(structuredGuestErr, "must throw StructuredHostError('mcp_login_pending', ..., { name })");
    assert.deepEqual(structuredGuestErr.reasonParams, { name: "Codex" });

    // 3. Cross-provider switch would replace the binding -> rejected cleanly, original binding intact.
    run({ type: "thread.setModel", threadId: "t1", model: AGY });
    run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-agy", text: "cross provider attempt" });
    await sessions.idle();
    assert.equal(s.closed, false, "cross-provider turn must not close session with pending MCP login");
    assert.equal(agy.sessions.length, 0, "must not open cross-provider session while MCP login is pending");
    const agyTurn = orchestrator.readModel.latestTurn("t1")!;
    assert.equal(agyTurn.status, "failed");
    assert.deepEqual(parseHostTurnError(agyTurn.error), { code: "mcp_login_pending", detail: "Codex" });

    // 4. Idle close also keeps the runtime while mcpLoginPending is true.
    await sessions.closeIdleProviderSessions("codex");
    assert.equal(s.closed, false, "closeIdleProviderSessions must keep runtime while mcpLoginPending is true");

    // 5. Login completes -> callback still reaches original binding, and subsequent release & cross-provider switch succeed.
    const liveLogins: string[] = [];
    const unsub = sessions.onLive((msg) => {
      if (msg.type === "live.mcpLogin") liveLogins.push(`${msg.result.server}:${msg.result.success}`);
    });
    loginPending = false;
    s.emit({ type: "mcp.loginCompleted", server: "linear", success: true, error: null });
    unsub();
    assert.deepEqual(liveLogins, ["linear:true"]);

    await sessions.closeIdleProviderSessions("codex");
    assert.equal(s.closed, true, "session closes cleanly once mcpLoginPending clears");
    assert.equal(sessions.hasProviderBindings("codex"), false);

    // Retry cross-provider message now succeeds.
    run({ type: "thread.sendMessage", threadId: "t1", messageId: "m-agy-retry", text: "now switch works" });
    await sessions.idle();
    assert.equal(agy.sessions.length, 1);
    agy.sessions[0]!.reply("switched");
    await sessions.idle();
  });

  test("cross-provider steer rejection pauses with provider_changed when fallback default provider changed identity", async () => {
    const db = openDatabase(":memory:");
    const scratchRoot = makeTempDir("suco-steer-fallback-");
    let clock = 1_000;
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
    const baseProviders = new ProviderRegistry([codex, agy], { log: () => {}, quotaIntervalMs: 0 });
    await Promise.all([baseProviders.refresh("codex"), baseProviders.refresh("antigravity")]);

    const agyLife = new ProviderLifecycle(() => {});
    const agyChangedSince = (provider: string, since: number) =>
      provider === "antigravity"
        ? agyLife.blocked !== null || (agyLife.changedAt != null && since <= agyLife.changedAt)
        : baseProviders.identityChangedSince(provider, since);

    const providers = new Proxy(baseProviders, {
      get(target, prop) {
        if (prop === "identityEpoch") {
          return (p: ProviderId) => (p === "antigravity" ? agyLife.identityEpoch : target.identityEpoch(p));
        }
        if (prop === "identityChangedSince") return agyChangedSince;
        if (prop === "assertAdmission") {
          return (p: ProviderId, expectedIdentity?: number) => {
            target.assertAdmission(p);
            if (p === "antigravity") {
              if (agyLife.blocked || (expectedIdentity !== undefined && expectedIdentity !== agyLife.identityEpoch)) {
                throw new StructuredHostError("provider_rebind_required", "Provider account or installation changed", {
                  name: target.providerName(p),
                });
              }
            }
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

    const orchestrator = new Orchestrator(db, {
      scratchRoot,
      now: () => (clock += 10),
      providerIdentityChangedSince: (provider, since) => providers.identityChangedSince(provider, since),
    });
    const loggedErrors: unknown[] = [];
    const sessions = new SessionManager({
      orchestrator,
      providers,
      log: (...parts) => {
        for (const part of parts) if (part instanceof Error) loggedErrors.push(part);
      },
    });
    sessions.start();
    cleanups.push(async () => {
      await sessions.stop();
      await baseProviders.stop();
      db.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    });

    let seq = 0;
    const run = (command: Command) => orchestrator.dispatch({ commandId: `sf-${++seq}`, command });
    const CODEX = { ...TEST_MODEL, provider: "codex", model: "gpt" };
    const AGY = { ...TEST_MODEL, provider: "antigravity", model: "gemini" };

    // 1. Sync SteerRejected path: steering on Codex, default model switched to agy, agy changes account & rebinds, Codex synchronously rejects steer.
    run({ type: "thread.create", threadId: "t-sync", projectId: null, title: "", ...THREAD_DEFAULTS, model: CODEX });
    run({ type: "thread.sendMessage", threadId: "t-sync", messageId: "m1", text: "codex turn 1" });
    await sessions.idle();
    const sSync = codex.sessions[0]!;
    const steerEntered = deferred();
    const steerGate = deferred();
    sSync.steerTurn = async (_input, authorize) => {
      authorize?.();
      steerEntered.resolve();
      await steerGate.promise;
      throw new SteerRejected("codex turn ended");
    };

    run({
      type: "thread.sendMessage",
      threadId: "t-sync",
      messageId: "m-steer-sync",
      text: "old prompt steering into codex",
      steer: true,
      expectedPermissionMode: "ask",
    });
    await steerEntered.promise;
    // Switch default model to agy, then agy switches account and finishes rebinding to new account B.
    run({ type: "thread.setModel", threadId: "t-sync", model: AGY });
    agyLife.invalidateIdentity("account", (clock += 10), () => {});
    agyLife.accept(undefined, "agy-account-b", true);

    // Finish Codex turn and release sync SteerRejected.
    sSync.reply("codex done");
    steerGate.resolve();
    await sessions.idle();
    assert.equal(
      orchestrator.readModel.queueEntry("m-steer-sync")?.pauseReason,
      "provider_changed",
      "sync SteerRejected must pause with provider_changed for the fallback antigravity target",
    );
    assert.equal(orchestrator.readModel.activeTurn("t-sync"), undefined, "must not auto-start a new antigravity turn");
    assert.equal(agy.sessions.length, 0, "must never open antigravity session for pre-rebind prompt");

    // 2. Async input.steerRejected path: Codex accepts steer into flight, default model switches to agy, agy rebinds, Codex emits input.steerRejected.
    run({
      type: "thread.create",
      threadId: "t-async",
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      model: CODEX,
    });
    run({ type: "thread.sendMessage", threadId: "t-async", messageId: "a1", text: "codex turn 1" });
    await sessions.idle();
    const sAsync = codex.sessions.find((sess) => sess.input.threadId === "t-async")!;
    sAsync.steerTurn = async (input, authorize) => {
      authorize?.();
      sAsync.steers.push(input);
    };

    run({
      type: "thread.sendMessage",
      threadId: "t-async",
      messageId: "m-steer-async",
      text: "async rejected steer",
      steer: true,
      expectedPermissionMode: "ask",
    });
    await sessions.idle();
    assert.equal(sAsync.steers.length, 1);

    run({ type: "thread.setModel", threadId: "t-async", model: AGY });
    agyLife.invalidateIdentity("account", (clock += 10), () => {});
    agyLife.accept(undefined, "agy-account-c", true);

    const nativeTurnId = sAsync.turnId!;
    sAsync.reply("codex done async");
    sAsync.emit({ type: "input.steerRejected", turnId: nativeTurnId, inputId: "m-steer-async" });
    await sessions.idle();
    assert.equal(
      orchestrator.readModel.queueEntry("m-steer-async")?.pauseReason,
      "provider_changed",
      "async input.steerRejected must pause with provider_changed for the fallback antigravity target",
    );
    assert.equal(
      orchestrator.readModel.activeTurn("t-async"),
      undefined,
      "must not auto-start a new antigravity turn after async input.steerRejected",
    );
    assert.equal(agy.sessions.length, 0, "must never open antigravity session after async input.steerRejected");

    // 3. Targeted question reply rejected on Codex still removes itself cleanly without falling back to antigravity.
    run({ type: "thread.create", threadId: "t-q-cross", projectId: null, title: "", ...THREAD_DEFAULTS, model: CODEX });
    run({ type: "thread.sendMessage", threadId: "t-q-cross", messageId: "q1", text: "ask" });
    await sessions.idle();
    const sQ = codex.sessions.find((sess) => sess.input.threadId === "t-q-cross")!;
    sQ.emit({
      type: "message.completed",
      turnId: sQ.turnId!,
      itemId: "q-item",
      text: "Pick",
      questions: [{ title: "Pick?", options: ["A", "B"] }],
    });
    const qItem = orchestrator.readModel
      .history("t-q-cross", null, 20)
      .items.find((i) => i.kind === "assistant_message" && i.questions?.length);
    assert.ok(qItem);
    sQ.steerTurn = async () => {
      throw new SteerRejected("rejected");
    };
    run({ type: "thread.setModel", threadId: "t-q-cross", model: AGY });
    run({
      type: "thread.replyMessageQuestion",
      threadId: "t-q-cross",
      messageId: "m-q-cross",
      sourceItemId: qItem.id,
      expectedPermissionMode: "ask",
      answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
    });
    await sessions.idle();
    assert.equal(
      orchestrator.readModel.queueEntry("m-q-cross"),
      undefined,
      "rejected question reply must be removed, never turned into an ordinary queued turn on antigravity",
    );
    assert.equal(agy.sessions.length, 0);
  });

  test("S4: closeIdleProviderSessions never hangs before, during, or after SessionManager.stop()", async () => {
    const h = await setupLifecycle();
    await h.send("m1");
    const s = h.session();
    s.reply("ok");
    await h.sessions.idle();

    // 1. Drain started while thread chain is hung on a blocked localServices.list(), then stop() runs -> drain resolves promptly.
    const listEntered = deferred();
    const neverResolves = new Promise<never>(() => {});
    Object.assign(s, {
      localServices: {
        list: () => {
          listEntered.resolve();
          return neverResolves;
        },
        stop: async () => {},
        logs: async () => ({ text: "", truncated: false }),
      },
    });
    const drainDuringHungChain = h.sessions.closeIdleProviderSessions("claude");
    await listEntered.promise;

    // 2. Also call closeIdleProviderSessions during stop() (while stop() is in flight) and after stop().
    const stopping = h.sessions.stop();
    const drainDuringStop = h.sessions.closeIdleProviderSessions("claude");

    await Promise.race([
      Promise.all([drainDuringHungChain, drainDuringStop, stopping]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("drain hung during stop")), 1_000)),
    ]);

    // 3. Drain called after stop() resolves immediately.
    await Promise.race([
      h.sessions.closeIdleProviderSessions("claude"),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("drain hung after stop")), 1_000)),
    ]);
  });
});
