import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, describe, test } from "node:test";
import { type Command, type ModelSelection, requestTarget } from "@suco/protocol";
import { StructuredHostError } from "../errors.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers, InvalidRequest } from "./rpc.ts";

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

const rejectedWith = (code: string) => (error: unknown) => error instanceof CommandRejected && error.code === code;

async function setup(adapters: FakeAdapter[]) {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-rpc-perm-");
  const orchestrator = new Orchestrator(db, { scratchRoot });
  const providers = new ProviderRegistry(adapters, { log: () => {}, quotaIntervalMs: 0 });
  for (const adapter of adapters) await providers.refresh(adapter.provider);
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  const handlers = createRpcHandlers(orchestrator, providers, sessions);
  let seq = 0;
  const dispatch = (command: Command) =>
    handlers["orchestration.dispatch"]({ commandId: `rpc-${++seq}`, command: command as never });
  const run = (command: Command) => orchestrator.dispatch({ commandId: `direct-${++seq}`, command });
  cleanups.push(async () => {
    await sessions.stop();
    await providers.stop();
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  });
  return { db, orchestrator, read: orchestrator.readModel, providers, sessions, handlers, dispatch, run };
}

describe("RPC permission capability checks", () => {
  test("thread.create, thread.setModel, and thread.setPermissionMode enforce adapter capabilities while keeping offline creation", async () => {
    const grok = new FakeAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const dual = new FakeAdapter({
      provider: "dual",
      displayName: "Dual",
      capabilities: { permissionModes: ["plan", "full"] },
    });
    const stricter = new FakeAdapter({
      provider: "stricter",
      displayName: "Stricter",
      capabilities: { permissionModes: ["ask", "full"] },
    });
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    const h = await setup([grok, dual, stricter, codex]);

    // Full-only provider rejects ask/auto/review/plan on create and accepts full.
    for (const mode of ["plan", "ask", "auto", "review"] as const) {
      await assert.rejects(
        h.dispatch({
          type: "thread.create",
          threadId: `grok-${mode}`,
          projectId: null,
          title: "",
          model: modelOf("grok"),
          permissionMode: mode,
        }),
        rejectedWith("permission_mode_unsupported"),
      );
      assert.equal(h.read.thread(`grok-${mode}`), undefined);
    }
    await h.dispatch({
      type: "thread.create",
      threadId: "grok-full",
      projectId: null,
      title: "",
      model: modelOf("grok"),
      permissionMode: "full",
    });
    assert.equal(h.read.thread("grok-full")?.permissionMode, "full");

    // Writable request that would degrade to plan is rejected; stricter non-plan fallback is accepted.
    await assert.rejects(
      h.dispatch({
        type: "thread.create",
        threadId: "dual-auto",
        projectId: null,
        title: "",
        model: modelOf("dual"),
        permissionMode: "auto",
      }),
      rejectedWith("permission_mode_unsupported"),
    );
    await h.dispatch({
      type: "thread.create",
      threadId: "stricter-auto",
      projectId: null,
      title: "",
      model: modelOf("stricter"),
      permissionMode: "auto",
    });
    assert.equal(h.read.thread("stricter-auto")?.permissionMode, "auto");

    // Offline thread creation with an unregistered provider remains allowed, but sending is refused.
    await h.dispatch({
      type: "thread.create",
      threadId: "offline",
      projectId: null,
      title: "",
      model: modelOf("offline"),
      permissionMode: "ask",
    });
    await assert.rejects(
      h.dispatch({ type: "thread.sendMessage", threadId: "offline", messageId: "m-off", text: "hi" }),
      InvalidRequest,
    );

    // Explicit thread.setPermissionMode on Grok refuses unsupported modes without mutating thread state.
    await assert.rejects(
      h.dispatch({ type: "thread.setPermissionMode", threadId: "grok-full", permissionMode: "ask" }),
      rejectedWith("permission_mode_unsupported"),
    );
    assert.equal(h.read.thread("grok-full")?.permissionMode, "full");

    // Switching model to Grok while thread is in ask is refused; succeeds after switching thread to full.
    await h.dispatch({
      type: "thread.create",
      threadId: "codex-ask",
      projectId: null,
      title: "",
      model: modelOf("codex"),
      permissionMode: "ask",
    });
    await assert.rejects(
      h.dispatch({ type: "thread.setModel", threadId: "codex-ask", model: modelOf("grok") }),
      rejectedWith("permission_mode_unsupported"),
    );
    assert.equal(h.read.thread("codex-ask")?.model.provider, "codex");

    await h.dispatch({ type: "thread.setPermissionMode", threadId: "codex-ask", permissionMode: "full" });
    await h.dispatch({ type: "thread.setModel", threadId: "codex-ask", model: modelOf("grok") });
    assert.equal(h.read.thread("codex-ask")?.model.provider, "grok");
  });

  test("settings.update allows incompatible global defaultPermissionMode but rejects unsupported explicit providerPermissionModes", async () => {
    const grok = new FakeAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    const h = await setup([grok, codex]);

    await h.dispatch({ type: "settings.update", patch: { defaultPermissionMode: "ask" } });
    assert.equal(h.read.settings().defaultPermissionMode, "ask");

    await assert.rejects(
      h.dispatch({ type: "settings.update", patch: { providerPermissionModes: { grok: "ask" } } }),
      rejectedWith("permission_mode_unsupported"),
    );
    assert.equal(h.read.settings().providerPermissionModes.grok, undefined);

    await h.dispatch({ type: "settings.update", patch: { providerPermissionModes: { grok: "full", codex: "ask" } } });
    assert.deepEqual(h.read.settings().providerPermissionModes, { grok: "full", codex: "ask" });

    // Clearing a provider override back to global default is always allowed.
    await h.dispatch({ type: "settings.update", patch: { providerPermissionModes: { grok: null } } });
    assert.equal(h.read.settings().providerPermissionModes.grok, null);
  });

  test("sendMessage (main, guest, steer with turnPermission), queue.sendNow, queue.resume, and queue.restore check capability support", async () => {
    const grok = new FakeAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    const h = await setup([grok, codex]);

    await h.dispatch({
      type: "thread.create",
      threadId: "t1",
      projectId: null,
      title: "",
      model: modelOf("codex"),
      permissionMode: "ask",
    });

    // Guest send to full-only Grok in an ask thread is rejected (both idle and while busy).
    await assert.rejects(
      h.dispatch({
        type: "thread.sendMessage",
        threadId: "t1",
        messageId: "m-guest-idle",
        text: "ask grok",
        modelOverride: modelOf("grok"),
      }),
      rejectedWith("permission_mode_unsupported"),
    );

    // expectedPermissionMode mismatch still reports permission_mode_changed instead of being masked.
    await assert.rejects(
      h.dispatch({
        type: "thread.sendMessage",
        threadId: "t1",
        messageId: "m-stale-perm",
        text: "ask grok",
        modelOverride: modelOf("grok"),
        expectedPermissionMode: "full",
      }),
      rejectedWith("permission_mode_changed"),
    );

    // Queue a Grok guest while thread is in full, then tighten thread to ask -> queue.sendNow and queue.resume reject.
    await h.dispatch({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "full" });
    await h.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "first" });
    await h.dispatch({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m-grok",
      text: "guest later",
      modelOverride: modelOf("grok"),
    });
    const t1Turn = h.read.activeTurn("t1")!;
    h.run({ type: "turn.interrupt", threadId: "t1", turnId: t1Turn.id });
    h.run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: t1Turn.id,
      status: "interrupted",
      error: null,
      usage: null,
    });
    assert.equal(h.read.queueEntry("m-grok")?.pauseReason, "stopped");

    await h.dispatch({ type: "thread.setPermissionMode", threadId: "t1", permissionMode: "ask" });
    await assert.rejects(
      h.dispatch({ type: "queue.sendNow", threadId: "t1", messageId: "m-grok" }),
      rejectedWith("permission_mode_unsupported"),
    );
    await assert.rejects(
      h.dispatch({ type: "queue.resume", threadId: "t1" }),
      rejectedWith("permission_mode_unsupported"),
    );
    assert.equal(h.read.activeTurn("t1"), undefined);

    // Restore an unpaused Grok guest entry into an idle ask thread -> rejected.
    h.run({ type: "queue.remove", threadId: "t1", messageId: "m-grok" });
    await assert.rejects(
      h.dispatch({
        type: "queue.restore",
        threadId: "t1",
        entries: [
          {
            messageId: "m-grok-restored",
            text: "restored",
            resources: [],
            references: [],
            position: 1,
            pauseReason: null,
            modelOverride: modelOf("grok"),
          },
        ],
      }),
      rejectedWith("permission_mode_unsupported"),
    );

    // Delegated child running with delegationGrant="ask" under thread.permissionMode="full":
    // turnPermission caps the running turn to "ask", so steering into it on a full-only provider is rejected.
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
      childThreadId: "child-grok",
      title: "sub",
      task: "work",
      summary: null,
      contextMode: "task_only",
      target: modelOf("grok"),
      permissionMode: "ask",
      projectId: null,
    });
    h.run({ type: "thread.setPermissionMode", threadId: "child-grok", permissionMode: "full" });
    assert.equal(h.read.activeTurn("child-grok")?.taskId, "task-1");
    // Changing the next turn's model cannot redirect a steer away from the running Grok turn.
    await h.dispatch({ type: "thread.setModel", threadId: "child-grok", model: modelOf("codex") });
    assert.equal(h.read.activeTurn("child-grok")?.model.provider, "grok");
    await assert.rejects(
      h.dispatch({
        type: "thread.sendMessage",
        threadId: "child-grok",
        messageId: "m-steer-capped",
        text: "steer",
        steer: true,
      }),
      rejectedWith("permission_mode_unsupported"),
    );

    // Queued sendNow steering into the same capped turn also checks turnPermission, while slash keeps steer_unsupported.
    await h.dispatch({ type: "thread.sendMessage", threadId: "child-grok", messageId: "m-sn-normal", text: "steer" });
    await h.dispatch({ type: "thread.sendMessage", threadId: "child-grok", messageId: "m-sn-slash", text: "/status" });
    await assert.rejects(
      h.dispatch({ type: "queue.sendNow", threadId: "child-grok", messageId: "m-sn-normal" }),
      rejectedWith("permission_mode_unsupported"),
    );
    await assert.rejects(
      h.dispatch({ type: "queue.sendNow", threadId: "child-grok", messageId: "m-sn-slash" }),
      rejectedWith("steer_unsupported"),
    );
  });

  test("new side chat (plan) is rejected on providers that do not support plan, while existing side chats can still reopen", async () => {
    const grok = new FakeAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    const h = await setup([grok, codex]);

    await h.dispatch({
      type: "thread.create",
      threadId: "t-grok",
      projectId: null,
      title: "",
      model: modelOf("grok"),
      permissionMode: "full",
    });
    await assert.rejects(
      h.handlers["thread.side.open"]({ commandId: "side-grok", threadId: "t-grok" }),
      rejectedWith("permission_mode_unsupported"),
    );
    assert.equal(h.read.sideChatOf("t-grok"), undefined);

    // Existing side chat on Codex survives switching main thread to Grok (not creating a new plan side chat).
    await h.dispatch({
      type: "thread.create",
      threadId: "t-codex",
      projectId: null,
      title: "",
      model: modelOf("codex"),
      permissionMode: "full",
    });
    const { sideThreadId } = await h.handlers["thread.side.open"]({ commandId: "side-codex", threadId: "t-codex" });
    assert.ok(h.read.thread(sideThreadId));
    await h.dispatch({ type: "thread.setModel", threadId: "t-codex", model: modelOf("grok") });
    const reopened = await h.handlers["thread.side.open"]({ commandId: "side-codex-2", threadId: "t-codex" });
    assert.equal(reopened.sideThreadId, sideThreadId);

    // Granting write access in an existing side chat doesn't make a provider support temporary side sessions.
    await h.dispatch({ type: "thread.setPermissionMode", threadId: sideThreadId, permissionMode: "full" });
    await assert.rejects(
      h.dispatch({ type: "thread.setModel", threadId: sideThreadId, model: modelOf("grok") }),
      rejectedWith("permission_mode_unsupported"),
    );
    await assert.rejects(
      h.dispatch({
        type: "thread.sendMessage",
        threadId: sideThreadId,
        messageId: "side-override",
        text: "question",
        modelOverride: modelOf("grok"),
      }),
      rejectedWith("permission_mode_unsupported"),
    );
    assert.equal(h.read.thread(sideThreadId)?.model.provider, "codex");
    assert.equal(h.read.activeTurn(sideThreadId), undefined);

    // New side chat for an unregistered provider is refused.
    await h.dispatch({
      type: "thread.create",
      threadId: "t-offline",
      projectId: null,
      title: "",
      model: modelOf("unknown"),
      permissionMode: "plan",
    });
    await assert.rejects(
      h.handlers["thread.side.open"]({ commandId: "side-offline", threadId: "t-offline" }),
      InvalidRequest,
    );
  });

  test("delegation approval refuses approval if delegationPermission tightened to an unsupported mode, while still allowing deny", async () => {
    const grok = new FakeAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    const h = await setup([grok, codex]);

    await h.dispatch({
      type: "thread.create",
      threadId: "req",
      projectId: null,
      title: "",
      model: modelOf("codex"),
      permissionMode: "ask",
    });
    h.run({
      type: "task.delegate",
      taskId: "t-approve",
      threadId: "req",
      childThreadId: "child-approve",
      title: "work",
      task: "do work",
      summary: null,
      contextMode: "task_only",
      target: modelOf("grok"),
      permissionMode: "full",
      projectId: null,
    });
    const pending = h.read.pendingRequests("req").find((r) => r.request.kind === "delegation_approval")!;
    assert.ok(pending);

    // Tighten settings while approval is waiting: approving would now spawn child with "ask", which Grok cannot run.
    await h.dispatch({ type: "settings.update", patch: { delegationPermission: "ask" } });
    await assert.rejects(
      h.dispatch({
        type: "request.respond",
        threadId: "req",
        requestId: pending.id,
        ...requestTarget(pending),
        answer: { kind: "approve", scope: "once" },
      }),
      rejectedWith("permission_mode_unsupported"),
    );

    // User can still deny the pending approval cleanly even when requester's provider is disabled (wake must not roll back denial).
    await h.providers.setDisabledProviders(["codex"]);
    await h.dispatch({
      type: "request.respond",
      threadId: "req",
      requestId: pending.id,
      ...requestTarget(pending),
      answer: { kind: "deny", message: null },
    });
    assert.equal(h.read.task("t-approve")?.status, "denied");
  });

  test("thread.replyMessageQuestion rejects when active turn's effective permission is unsupported by its provider", async () => {
    const grok = new FakeAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const h = await setup([grok]);
    // Set up a running turn with a message question directly, where thread permission is unsupported by Grok.
    h.run({
      type: "thread.create",
      threadId: "q-thread",
      projectId: null,
      title: "",
      model: modelOf("grok"),
      permissionMode: "ask",
    });
    h.run({ type: "thread.sendMessage", threadId: "q-thread", messageId: "m1", text: "hi" });
    const turn = h.read.activeTurn("q-thread")!;
    h.run({ type: "turn.markStarted", threadId: "q-thread", turnId: turn.id, nativeTurnId: "n1", conversation: "c1" });
    h.run({
      type: "item.record",
      threadId: "q-thread",
      turnId: turn.id,
      itemId: "q-item",
      content: {
        kind: "assistant_message",
        text: "pick one",
        questions: [{ title: "Choice?", options: ["A", "B"] }],
      },
    });
    await assert.rejects(
      h.dispatch({
        type: "thread.replyMessageQuestion",
        threadId: "q-thread",
        sourceItemId: "q-item",
        messageId: "ans-1",
        expectedPermissionMode: "ask",
        answers: [{ questionIndex: 0, kind: "option", optionIndex: 0 }],
      }),
      rejectedWith("permission_mode_unsupported"),
    );
  });

  test("mcp.status, mcp.login, and mcp.submitCallback reject mcpStatus=false providers without opening or binding a native session, and respect active guest runtimes", async () => {
    const grok = new FakeAdapter({
      provider: "grok",
      displayName: "Grok Build",
      capabilities: { permissionModes: ["full"], mcpStatus: false },
    });
    const codex = new FakeAdapter({
      provider: "codex",
      displayName: "Codex",
      capabilities: { permissionModes: ["plan", "ask", "auto", "review", "full"], mcpStatus: true },
    });
    const h = await setup([grok, codex]);
    h.sessions.start();

    // 1. Idle full-only + mcpStatus=false Grok thread: all MCP RPCs reject with zero openSession calls and no native binding.
    await h.dispatch({
      type: "thread.create",
      threadId: "t-grok",
      projectId: null,
      title: "",
      model: modelOf("grok"),
      permissionMode: "full",
    });
    await assert.rejects(
      h.handlers["mcp.status"]({ threadId: "t-grok" }),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_status_unsupported",
    );
    await assert.rejects(
      h.handlers["mcp.login"]({ threadId: "t-grok", server: "linear" }),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_login_unsupported",
    );
    await assert.rejects(
      h.handlers["mcp.submitCallback"]({ threadId: "t-grok", server: "linear", callbackUrl: "http://localhost/cb" }),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_login_unsupported",
    );
    assert.equal(grok.sessions.length, 0, "must not open a native session for unsupported MCP RPCs");
    assert.equal(h.read.nativeThreadId("t-grok", "grok"), undefined, "must not bind a native thread");

    // 2. Main thread is Grok (mcpStatus=false), but an active Codex guest runtime (mcpStatus=true) is running:
    // MCP RPCs target the active guest runtime and succeed without opening Grok.
    await h.dispatch({
      type: "thread.sendMessage",
      threadId: "t-grok",
      messageId: "m-guest-codex",
      text: "run on codex",
      modelOverride: modelOf("codex"),
    });
    await h.sessions.idle();
    assert.equal(codex.sessions.length, 1);
    assert.equal(grok.sessions.length, 0);
    assert.deepEqual(await h.handlers["mcp.status"]({ threadId: "t-grok" }), []);
    const started = await h.handlers["mcp.login"]({ threadId: "t-grok", server: "linear" });
    assert.equal(started.authorizationUrl, "https://auth.example/linear");
    await h.handlers["mcp.submitCallback"]({
      threadId: "t-grok",
      server: "linear",
      callbackUrl: "http://localhost/cb",
    });
    assert.equal(grok.sessions.length, 0);
    codex.sessions[0]!.reply("done");
    await h.sessions.idle();

    // 3. Main thread is Codex (mcpStatus=true), but an active Grok guest runtime (mcpStatus=false) is running:
    // MCP RPCs target the active Grok guest runtime and reject without opening Codex or touching the guest.
    await h.dispatch({
      type: "thread.create",
      threadId: "t-codex",
      projectId: null,
      title: "",
      model: modelOf("codex"),
      permissionMode: "full",
    });
    await h.dispatch({
      type: "thread.sendMessage",
      threadId: "t-codex",
      messageId: "m-guest-grok",
      text: "run on grok",
      modelOverride: modelOf("grok"),
    });
    await h.sessions.idle();
    const codexOpensBefore = codex.sessions.length;
    assert.equal(grok.sessions.length, 1);
    await assert.rejects(
      h.handlers["mcp.status"]({ threadId: "t-codex" }),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_status_unsupported",
    );
    await assert.rejects(
      h.handlers["mcp.login"]({ threadId: "t-codex", server: "linear" }),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_login_unsupported",
    );
    await assert.rejects(
      h.handlers["mcp.submitCallback"]({ threadId: "t-codex", server: "linear", callbackUrl: "http://localhost/cb" }),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "mcp_login_unsupported",
    );
    assert.equal(
      codex.sessions.length,
      codexOpensBefore,
      "must not open main Codex session while Grok guest is active",
    );
    assert.equal(h.read.nativeThreadId("t-codex", "codex"), undefined);
    grok.sessions[0]!.reply("done");
    await h.sessions.idle();
  });

  test("followup delegation approval re-requests on loosened child even when target is disabled and rejects unsupported tightened mode", async () => {
    const grok = new FakeAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    const h = await setup([grok, codex]);

    h.run({
      type: "thread.create",
      threadId: "req-fu",
      projectId: null,
      title: "",
      model: modelOf("codex"),
      permissionMode: "ask",
    });
    h.run({
      type: "task.delegate",
      taskId: "task-fu",
      threadId: "req-fu",
      childThreadId: "child-fu",
      title: "fu",
      task: "work",
      summary: null,
      contextMode: "task_only",
      target: modelOf("grok"),
      permissionMode: "full",
      projectId: null,
    });
    const initAppr = h.read.pendingRequests("req-fu").find((r) => r.request.kind === "delegation_approval")!;
    h.run({
      type: "request.respond",
      threadId: "req-fu",
      requestId: initAppr.id,
      ...requestTarget(initAppr),
      answer: { kind: "approve", scope: "once" },
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "child-fu",
      turnId: h.read.activeTurn("child-fu")!.id,
      status: "completed",
      error: null,
      usage: null,
    });

    h.run({ type: "thread.setPermissionMode", threadId: "child-fu", permissionMode: "auto" });
    h.run({ type: "task.followup", taskId: "task-fu", messageId: "fu-1", message: "more work" });
    const fuAppr1 = h.read.pendingRequests("req-fu").find((r) => r.request.kind === "delegation_approval")!;

    // Loosened again while user decided -> opens re-approval cleanly even while grok is disabled.
    h.run({ type: "thread.setPermissionMode", threadId: "child-fu", permissionMode: "full" });
    await h.providers.setDisabledProviders(["grok"]);
    await h.dispatch({
      type: "request.respond",
      threadId: "req-fu",
      requestId: fuAppr1.id,
      ...requestTarget(fuAppr1),
      answer: { kind: "approve", scope: "once" },
    });
    const fuAppr2 = h.read.pendingRequests("req-fu").find((r) => r.request.kind === "delegation_approval")!;
    assert.ok(fuAppr2 && fuAppr2.id !== fuAppr1.id);
    assert.equal(h.read.task("task-fu")?.status, "pending_approval");

    // Re-enable grok, tighten child to unsupported "ask" -> approval rejects with 0 events.
    await h.providers.setDisabledProviders([]);
    h.run({ type: "thread.setPermissionMode", threadId: "child-fu", permissionMode: "ask" });
    const seqBefore = h.orchestrator.events.headSequence();
    await assert.rejects(
      h.dispatch({
        type: "request.respond",
        threadId: "req-fu",
        requestId: fuAppr2.id,
        ...requestTarget(fuAppr2),
        answer: { kind: "approve", scope: "once" },
      }),
      rejectedWith("permission_mode_unsupported"),
    );
    assert.equal(h.orchestrator.events.headSequence(), seqBefore);
  });

  test("thread.retryCodex checks codex admission after domain checks and turn.markCompleted never rolls back on disabled next entry", async () => {
    const grok = new FakeAdapter({
      provider: "grok",
      displayName: "Grok",
      capabilities: { permissionModes: ["full"] },
    });
    const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
    const h = await setup([grok, codex]);

    h.run({
      type: "thread.create",
      threadId: "t-retry",
      projectId: null,
      title: "",
      model: modelOf("codex"),
      permissionMode: "full",
    });
    h.run({ type: "thread.sendMessage", threadId: "t-retry", messageId: "r1", text: "retryable" });
    const failedTurn = h.read.activeTurn("t-retry")!;
    h.run({
      type: "turn.markCompleted",
      threadId: "t-retry",
      turnId: failedTurn.id,
      status: "failed",
      error: "thread/resume failed (-32600): thread th_1 already has an active writer",
      usage: null,
    });
    await h.providers.setDisabledProviders(["codex"]);
    await assert.rejects(
      h.dispatch({
        type: "thread.retryCodex",
        threadId: "t-retry",
        turnId: "wrong-turn",
        mode: "fresh",
        expectedPermissionMode: "full",
      }),
      rejectedWith("turn_stale"),
    );
    await assert.rejects(
      h.dispatch({
        type: "thread.retryCodex",
        threadId: "t-retry",
        turnId: failedTurn.id,
        mode: "fresh",
        expectedPermissionMode: "full",
      }),
      (err: unknown) => err instanceof InvalidRequest && err.reason === "provider_disabled",
    );

    // Completing a turn whose queued successor targets a disabled provider still commits turn.completed.
    await h.providers.setDisabledProviders(["grok"]);
    h.run({ type: "thread.sendMessage", threadId: "t-retry", messageId: "m-1", text: "first" });
    const firstTurn = h.read.activeTurn("t-retry")!;
    h.run({
      type: "thread.sendMessage",
      threadId: "t-retry",
      messageId: "m-2",
      text: "next on grok",
      modelOverride: modelOf("grok"),
    });
    h.run({
      type: "turn.markCompleted",
      threadId: "t-retry",
      turnId: firstTurn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    assert.equal(h.read.turn(firstTurn.id)?.status, "completed");
  });
});
