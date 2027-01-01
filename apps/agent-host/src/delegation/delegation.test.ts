import { requestTarget } from "@suco/protocol";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  type Command,
  isWellFormedText,
  modelMention,
  type OrchestrationEvent,
  type PermissionMode,
  MESSAGE_REFERENCES_MAX,
  MESSAGE_MAX_ATTACHMENTS,
  formatAssetUri,
  PARENT_REPORT_PREFIX,
  threadReference,
} from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { LocalAuth } from "../api/auth.ts";
import { createHostServer } from "../api/http.ts";
import { registerSucoMcp, SUCO_MCP_PATH } from "../api/sucoMcp.ts";
import { FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { deletionDigest, deletionTargets } from "../orchestration/decider.ts";
import { reportMessageId } from "../orchestration/taskDecider.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { project } from "../orchestration/projector.ts";
import { ResourceCatalog } from "../resources/model.ts";
import { threadCwd } from "../sessions/cwd.ts";
import { SessionManager } from "../sessions/manager.ts";
import { PRODUCT_VERSION } from "../version.ts";
import { openDatabase, transaction } from "../storage/db.ts";
import { deferred, TEST_MODEL } from "../testing/fixtures.ts";
import { SucoTools, ToolError } from "./tools.ts";
import { renderHandoff } from "../harnesses/contract.ts";
import { estimateTokens } from "../sessions/handoff.ts";
import { endCheckpoint } from "../checkpoints/checkpoints.ts";
import { scopeCheckHandler, scopeCheckReactor, type TurnChanges } from "./writeScope.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const CODEX = { provider: "codex", model: "gpt" } as const;

async function setup(
  mode: PermissionMode = "auto",
  turnChanges?: TurnChanges,
  checkpoints?: { save(cwd: string, turnId: string): Promise<boolean> },
) {
  const db = openDatabase(":memory:");
  const scratchRoot = makeTempDir("suco-delegation-");
  const claude = new FakeAdapter();
  const codex = new FakeAdapter({ provider: "codex" });
  const providers = new ProviderRegistry([claude, codex], { log: () => {}, quotaIntervalMs: 0 });
  const orchestrator = new Orchestrator(db, {
    scratchRoot,
    providerIdentityChangedSince: (id, since) => providers.identityChangedSince(id, since),
  });
  await providers.refresh("claude");
  await providers.refresh("codex");
  let n = 0;
  const tools = new SucoTools({
    orchestrator,
    providers,
    log: () => {},
    newId: () => `id${++n}`,
    turnChanges,
    cwdOf: (thread) => threadCwd(orchestrator.readModel, thread),
  });
  const sessions = new SessionManager({
    orchestrator,
    providers,
    log: () => {},
    checkpoints,
    keepToolImage: (image, index, owner) =>
      image.kind === "bytes"
        ? orchestrator.resources.saveImageSync(
            owner,
            "shot-" + index,
            Buffer.from(image.base64, "base64"),
            image.role ?? "capture",
          )
        : null,
    sucoServer: (thread, guest) => ({
      url: "http://suco",
      token: tools.tokenFor(thread.id),
      instructions: tools.instructions(thread, guest),
    }),
  });
  sessions.start();
  cleanups.push(async () => {
    await sessions.stop();
    db.close();
    rmSync(scratchRoot, { recursive: true, force: true });
  });
  let c = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++c}`, command });
  run({ type: "thread.create", threadId: "p", projectId: null, title: "", model: TEST_MODEL, permissionMode: mode });
  const read = orchestrator.readModel;
  const send = async (text: string, threadId = "p") => {
    run({ type: "thread.sendMessage", threadId, messageId: `m${++c}`, text });
    await sessions.idle();
  };
  /** The session that runs `threadId`, found by its Suco token. */
  const sessionOf = (threadId: string): FakeSession => {
    const all = [...claude.sessions, ...codex.sessions].filter((s) => s.input.threadId === threadId && !s.closed);
    const s = all.at(-1);
    assert.ok(s, `a session for ${threadId}`);
    return s;
  };
  const delegate = async (threadId: string, args: object) => {
    const result = (await tools.call(threadId, "delegate_task", args)) as { taskId: string; childThreadId: string };
    await sessions.idle();
    return result;
  };
  return {
    db,
    orchestrator,
    read,
    run,
    send,
    sessions,
    tools,
    providers,
    claude,
    codex,
    sessionOf,
    delegate,
    scratchRoot,
  };
}

async function speedSetup() {
  const h = await setup("full");
  const priority = {
    id: "priority",
    aliases: ["fast"],
    label: "Fast",
    available: true,
    disabledReason: null,
    extraBilling: false,
  };
  const model = { id: "gpt", label: "GPT", efforts: [], defaultEffort: null, isDefault: true };
  h.codex.options.discovery = {
    models: [
      {
        ...model,
        speeds: [
          priority,
          { ...priority, id: "ultrafast", available: false, disabledReason: "ultrafast_mode_disabled" },
        ],
      },
      {
        ...model,
        id: "other",
        isDefault: false,
        speeds: [priority, { ...priority, id: "ultrafast", label: "Ultra Fast", aliases: [] }],
      },
    ],
    commands: [],
    plugins: null,
  };
  h.claude.options.discovery = {
    models: [{ ...model, id: TEST_MODEL.model, speeds: [{ ...priority, id: "fast", extraBilling: true }] }],
    commands: [],
    plugins: null,
  };
  await h.providers.refresh("codex");
  await h.providers.refresh("claude");
  return h;
}

describe("delegation speed", () => {
  test("cross-model preferences survive partial settings edits and an explicit standard override", async () => {
    const h = await speedSetup();
    h.run({ type: "settings.update", patch: { speedPreferences: { "codex/other": "ultrafast" } } });
    h.run({ type: "settings.update", patch: { speedPreferences: { "codex/gpt": null } } });
    await h.send("start");
    const target = { provider: "codex", model: "other" };
    const fast = await h.delegate("p", { task: "inspect", target });
    const standard = await h.delegate("p", { task: "inspect", target: { ...target, speed: "standard" } });
    assert.equal(h.sessionOf(fast.childThreadId).selection.speed, "ultrafast");
    assert.equal(h.sessionOf(standard.childThreadId).selection.speed, null);
    assert.deepEqual(h.read.settings().speedPreferences, { "codex/other": "ultrafast", "codex/gpt": null });
  });

  test("explicit follow-up speed is scoped to its generation even when queued", async () => {
    const h = await speedSetup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", {
      task: "inspect",
      target: { provider: "codex", model: "other", speed: "fast" },
    });
    const follow = async (speed?: string) =>
      h.tools.call("p", "task_followup", { taskId, message: "again", speed }) as Promise<{ speed: string | null }>;
    await assert.rejects(follow("missing"), /no known speed tier/);
    assert.equal((await follow("ultrafast")).speed, "ultrafast");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn(childThreadId)?.model.speed, "priority");
    h.sessionOf(childThreadId).reply("first");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn(childThreadId)?.model.speed, "ultrafast");
    assert.equal(h.sessionOf(childThreadId).selection.speed, "ultrafast");
    assert.equal(h.read.thread(childThreadId)?.model.speed, "priority");
    h.sessionOf(childThreadId).reply("second");
    await h.sessions.idle();
    assert.equal(h.read.task(taskId)?.resultModel?.speed, "ultrafast");
    await follow("standard");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn(childThreadId)?.model.speed, null);
    h.sessionOf(childThreadId).reply("third");
    await h.sessions.idle();
    await follow();
    await h.sessions.idle();
    assert.equal(h.read.activeTurn(childThreadId)?.model.speed, "priority");
  });

  test("implicit follow-ups check the child's paid tier and keep the approved selection", async () => {
    const h = await speedSetup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf(childThreadId).reply("done");
    await h.sessions.idle();
    const paid = { ...TEST_MODEL, speed: "fast" };
    h.run({ type: "thread.setModel", threadId: childThreadId, model: paid });
    const follow = () => h.tools.call("p", "task_followup", { taskId, message: "again" });
    await follow();
    const req = h.read.pendingRequests("p")[0]!;
    assert.ok(req.request.kind === "delegation_approval" && req.request.extraBillingSpeed === "Fast");
    assert.equal(h.read.activeTurn(childThreadId), undefined);
    h.run({ type: "thread.setModel", threadId: childThreadId, model: TEST_MODEL });
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: req.id,
      ...requestTarget(req),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    assert.deepEqual(h.read.activeTurn(childThreadId)?.model, paid);
    assert.equal(h.read.thread(childThreadId)?.model.speed, null);
    h.sessionOf(childThreadId).reply("done");
    await h.sessions.idle();
    h.run({ type: "thread.setModel", threadId: childThreadId, model: paid });
    await follow();
    assert.equal(h.read.task(taskId)?.status, "pending_approval");
  });

  test("implicit continuation on the originally approved paid model needs no second prompt", async () => {
    const h = await speedSetup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", {
      task: "work",
      target: { provider: "claude", speed: "fast" },
    });
    const req = h.read.pendingRequests("p")[0]!;
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: req.id,
      ...requestTarget(req),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    h.sessionOf(childThreadId).reply("done");
    await h.sessions.idle();
    await h.tools.call("p", "task_followup", { taskId, message: "again" });
    await h.sessions.idle();
    assert.equal(h.read.pendingRequests("p").length, 0);
    assert.equal(h.read.activeTurn(childThreadId)?.model.speed, "fast");
  });

  test("paid follow-up waits for one approval, runs once and leaves the child unchanged", async () => {
    const h = await speedSetup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "inspect", target: { provider: "claude" } });
    h.sessionOf(childThreadId).reply("first");
    await h.sessions.idle();
    await h.tools.call("p", "task_followup", { taskId, message: "again", speed: "fast" });
    const requests = h.read.pendingRequests("p");
    assert.equal(requests.length, 1);
    const req = requests[0]!;
    assert.ok(
      req.request.kind === "delegation_approval" && req.request.followup && req.request.extraBillingSpeed === "Fast",
    );
    assert.equal(req.request.target.speed, "fast");
    assert.equal(h.read.activeTurn(childThreadId), undefined);
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: req.id,
      ...requestTarget(req),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    assert.equal(h.read.activeTurn(childThreadId)?.model.speed, "fast");
    assert.equal(h.read.thread(childThreadId)?.model.speed, null);
  });
  test("a retry preserves the original speed and rejects conflicting explicit tiers", async () => {
    const h = await speedSetup();
    h.run({ type: "thread.setModel", threadId: "p", model: { ...TEST_MODEL, ...CODEX, speed: "priority" } });
    await h.send("start");
    const retry = (speed?: string) =>
      h.delegate("p", { task: "work", target: { ...CODEX, speed }, clientRequestId: "speed-retry" });
    const first = await retry();
    h.run({ type: "thread.setModel", threadId: "p", model: { ...TEST_MODEL, ...CODEX } });
    for (const speed of [undefined, "fast", "priority"]) assert.equal((await retry(speed)).taskId, first.taskId);
    for (const speed of ["standard", "unknown"]) await assert.rejects(retry(speed), /command_conflict/);
    assert.equal(h.read.task(first.taskId)?.target.speed, "priority");
  });

  test("a denied follow-up reports the speed shown for approval even after the child changes again", async () => {
    const h = await speedSetup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: { ...CODEX, speed: "fast" } });
    h.sessionOf("p").reply("waiting");
    h.sessionOf(childThreadId).reply("done");
    await h.sessions.idle();
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    h.run({ type: "thread.setModel", threadId: childThreadId, model: { ...TEST_MODEL, ...CODEX } });
    await h.tools.call("p", "task_followup", { taskId, message: "again" });
    const request = h.read.pendingRequests("p")[0]!;
    assert.ok(request.request.kind === "delegation_approval" && request.request.followup);
    assert.equal(request.request.target.speed, null);
    h.run({ type: "thread.setModel", threadId: childThreadId, model: { ...TEST_MODEL, ...CODEX, speed: "priority" } });
    const status = async () =>
      (await h.tools.call("p", "task_status", { taskId })) as { status: string; speed: string | null };
    assert.equal((await status()).speed, null);
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "deny", message: null },
    });
    await h.sessions.idle();
    const denied = await status();
    assert.equal(denied.status, "denied");
    assert.equal(denied.speed, null);
    assert.deepEqual(h.read.task(taskId)?.followupModel, request.request.target);
  });

  test("the same model inherits speed, other targets default to standard, explicit choices win", async () => {
    const h = await speedSetup();
    h.run({ type: "thread.setModel", threadId: "p", model: { ...TEST_MODEL, ...CODEX, speed: "priority" } });
    await h.send("start");
    for (const [target, expected] of [
      [{ provider: "codex" }, "priority"],
      [CODEX, "priority"],
      [{ ...CODEX, speed: "standard" }, null],
      [{ ...CODEX, model: "other" }, null],
      [{ provider: "claude" }, null],
      [{ ...CODEX, model: "other", speed: "fast" }, "priority"],
    ] as const) {
      const created = await h.delegate("p", { task: "work", target });
      assert.equal(h.read.task(created.taskId)?.target.speed, expected);
      assert.equal(h.sessionOf(created.childThreadId).selection.speed, expected);
      const status = (await h.tools.call("p", "task_status", { taskId: created.taskId })) as { speed: string | null };
      assert.equal(status.speed, expected);
    }
    assert.equal(h.read.thread("p")?.model.speed, "priority");
  });

  test("reports tiers and rejects unavailable or unknown speed without creating a task or changing invite_reply", async () => {
    const h = await speedSetup();
    await h.send("start");
    const caps = (await h.tools.call("p", "capabilities", {})) as {
      providers: Array<{ provider: string; models: Array<{ speeds: unknown }> }>;
    };
    assert.deepEqual(
      caps.providers.find((p) => p.provider === "codex")?.models[0]?.speeds,
      h.codex.options.discovery?.models[0]?.speeds,
    );
    await assert.rejects(
      h.delegate("p", { task: "test", target: { ...CODEX, speed: "ultrafast" } }),
      /ultrafast_mode_disabled/,
    );
    await assert.rejects(
      h.delegate("p", { task: "test", target: { ...CODEX, model: "unlisted", speed: "fast" } }),
      /no known speed tier/,
    );
    await assert.rejects(
      h.tools.call("p", "invite_reply", { message: "test", target: { ...CODEX, speed: "fast" } }),
      ToolError,
    );
    assert.equal(h.read.tasksRequestedBy("p").length, 0);
  });

  test("inherited extra billing waits even with full access, a retry reuses the request and denial never spawns", async () => {
    const h = await speedSetup();
    h.run({ type: "thread.setModel", threadId: "p", model: { ...TEST_MODEL, speed: "fast" } });
    await h.send("start");
    const args = { task: "work", target: { provider: "claude" }, clientRequestId: "retry" };
    const created = await h.delegate("p", args);
    assert.equal(h.read.task(created.taskId)?.status, "pending_approval");
    assert.equal(h.read.thread(created.childThreadId), undefined);
    assert.equal((await h.delegate("p", args)).taskId, created.taskId);
    const pending = h.read.pendingRequests("p");
    assert.equal(pending.length, 1);
    const req = pending[0]!;
    assert.ok(req.request.kind === "delegation_approval");
    assert.equal(req.request.extraBillingSpeed, "Fast");
    assert.equal(req.request.target.speed, "fast");
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: req.id,
      ...requestTarget(req),
      answer: { kind: "deny", message: null },
    });
    await h.sessions.idle();
    assert.equal(h.read.task(created.taskId)?.status, "denied");
    assert.equal(h.read.thread(created.childThreadId), undefined);
  });

  test("one approval covers explicit extra billing and elevated permissions, follow-ups use the child speed", async () => {
    const h = await speedSetup();
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    await h.send("start");
    const created = await h.delegate("p", {
      task: "work",
      target: { provider: "claude", speed: "fast" },
      permissionMode: "full",
    });
    const pending = h.read.pendingRequests("p");
    assert.equal(pending.length, 1);
    const req = pending[0]!;
    assert.ok(
      req.request.kind === "delegation_approval" &&
        req.request.permissionMode === "full" &&
        req.request.extraBillingSpeed === "Fast",
    );
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: req.id,
      ...requestTarget(req),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    const child = h.sessionOf(created.childThreadId);
    assert.equal(child.selection.speed, "fast");
    child.reply("done");
    await h.sessions.idle();
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "full" });
    h.run({ type: "thread.setModel", threadId: created.childThreadId, model: TEST_MODEL });
    const follow = (await h.tools.call("p", "task_followup", { taskId: created.taskId, message: "again" })) as {
      speed: string | null;
    };
    await h.sessions.idle();
    assert.equal(follow.speed, null);
    assert.equal(h.sessionOf(created.childThreadId).selection.speed, null);
  });
});

describe("delegation", () => {
  test("delegated MCP screenshots reach wake and image blocks once per native context, while formal deliverables reach task_status", async () => {
    const h = await setup();
    await h.send("screenshot");
    const { taskId, childThreadId } = await h.delegate("p", { task: "capture", target: CODEX });
    const parent = h.sessionOf("p");
    parent.reply("Delegated.");
    await h.sessions.idle();
    const child = h.sessionOf(childThreadId);
    const base64 = "iVBORw0KGgo=";
    const emit = (session: FakeSession, server: string, role?: "deliverable" | "capture") =>
      session.emit({
        type: "tool.completed",
        turnId: session.turnId!,
        itemId: role === "deliverable" ? "generated" : "capture",
        status: "completed",
        tool: { kind: "mcp", server, tool: server === "suco" ? "view_resource" : "screenshot", input: {} },
        output: null,
        images: [{ kind: "bytes", base64, ...(role ? { role } : {}) }],
      });
    emit(child, "browser");
    await h.sessions.idle();
    const listed = (await h.tools.call(childThreadId, "turn_assets", {})) as {
      deliverables: { ref?: string; uri: string }[];
    };
    const handle = listed.deliverables[0]!.uri;
    assert.match(handle, /^suco:\/\/ref\/\d+-\d$/);
    assert.equal(listed.deliverables[0]!.ref, handle);
    const shotRef = h.orchestrator.resources.turnArtifactRefs(childThreadId, h.read.activeTurn(childThreadId)!.id)[0]!;
    const path = h.orchestrator.resources.pathOf(shotRef);
    // Also emit a formal deliverable image so we verify capture is excluded from task_status.deliverables while formal deliverables appear.
    emit(child, "image_gen", "deliverable");
    await h.sessions.idle();
    const formalRef = h.read.outputResources(childThreadId, { turnId: h.read.activeTurn(childThreadId)!.id })[0]!;
    const formalHandle = h.orchestrator.resources.formatShortRef(formalRef)!;
    child.reply("![shot](" + path + ")\n\n`![code](" + path + ")`");
    await h.sessions.idle();
    assert.equal(h.read.task(taskId)?.summary, "![shot](" + handle + ")\n\n`![code](" + path + ")`");
    assert.ok(h.sessionOf("p").turns.at(-1)!.text.includes(handle));
    const status = (await h.tools.call("p", "task_status", { taskId })) as typeof listed;
    assert.deepEqual(
      status.deliverables.map((d) => d.uri),
      [formalHandle],
    );
    const app = createHostServer(new LocalAuth("secret"), () => 80);
    registerSucoMcp(app, h.tools);
    cleanups.push(() => app.close());
    const response = await app.inject({
      method: "POST",
      url: SUCO_MCP_PATH,
      headers: { host: "127.0.0.1:80", authorization: "Bearer " + h.tools.tokenFor("p") },
      payload: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "view_resource", arguments: { uri: handle } },
      },
    });
    assert.deepEqual(response.json().result.content, [{ type: "image", data: base64, mimeType: "image/png" }]);
    assert.deepEqual(await h.tools.call("p", "view_resource", { uri: handle }), {
      ref: handle,
      uri: handle,
      status: "already_in_context",
    });
    emit(h.sessionOf("p"), "suco");
    h.sessionOf("p").reply("![desktop](" + handle + ")");
    await h.sessions.idle();
    assert.equal(h.orchestrator.resources.list("p").length, 0);
    assert.equal(
      h.db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind='item' AND thread_id='p'").get()?.n,
      1,
    );
  });
  test("a delegated task runs in a child thread, and its end wakes the requester with the result", async () => {
    const h = await setup();
    await h.send("please get codex to do it");
    const parent = h.sessionOf("p");
    const instructions = parent.input.suco?.instructions ?? "";
    assert.ok(instructions.includes("delegate_task"));
    assert.ok(instructions.includes("suco-model-reply: invite_reply only"), "locked reply @ is explained");
    assert.ok(instructions.includes("suco-model-delegate: delegate_task only"), "locked delegate @ is explained");
    const discussLine = instructions
      .split("\n")
      .find((line) => line.includes("discuss something with or get opinions from another model"));
    assert.ok(discussLine, "discussion routing rule is present");
    assert.match(discussLine, /delegate_task/, "discussions default to delegate_task");
    assert.match(discussLine, /task_followup/, "discussions continue with task_followup");
    assert.match(discussLine, /disagreement/, "discussions report converged outcome and remaining disagreement");
    const listedTools = h.tools.list("p");
    const delegateTool = listedTools.find((t) => t.name === "delegate_task");
    const schema = delegateTool?.inputSchema as {
      properties: { permissionMode: { enum: string[] }; attachments: { maxItems: number } };
    };
    assert.deepEqual(schema.properties.permissionMode.enum, ["ask", "auto", "review", "full"]);
    assert.equal(schema.properties.attachments.maxItems, 10);
    assert.match(
      delegateTool?.description ?? "",
      /multiple times in one turn.*parallel/i,
      "delegate_task description allows parallel batch dispatch",
    );
    const modelProp = (
      delegateTool?.inputSchema as { properties?: { target?: { properties?: { model?: { description?: string } } } } }
    )?.properties?.target?.properties?.model?.description;
    assert.match(
      modelProp ?? "",
      /current conversation's model on the same provider/i,
      "delegate_task target.model description matches same-provider fallback behavior",
    );
    assert.match(
      instructions,
      /split\/parallelize code changes[\s\S]*same-model child conversations/i,
      "instructions route same-model parallel implementation to delegate_task",
    );
    assert.match(
      instructions,
      /read-only searches, file reads, and codebase research[\s\S]*native subagents/i,
      "instructions keep internal read-only research on native subagents",
    );
    assert.match(
      instructions,
      /dispatch all ready delegate_task calls in the same turn/i,
      "instructions support dispatching all ready parallel tasks before ending the turn",
    );
    const inviteTool = listedTools.find((t) => t.name === "invite_reply");
    assert.match(
      inviteTool?.description ?? "",
      /locked suco-model-reply always takes precedence/i,
      "invite_reply description preserves locked suco-model-reply precedence",
    );
    assert.match(
      inviteTool?.description ?? "",
      /otherwise use only when the user explicitly asks[\s\S]*delegate_task \(and task_followup\) when available/i,
      "invite_reply description routes ordinary consultation/discussion to delegate_task when available",
    );
    const { taskId, childThreadId } = await h.delegate("p", { task: "Do the thing", target: CODEX });
    parent.reply("Delegated.");
    await h.sessions.idle();

    const child = h.read.thread(childThreadId)!;
    assert.deepEqual(
      { parent: child.parentThreadId, depth: child.depth, origin: child.origin, provider: child.model.provider },
      { parent: "p", depth: 1, origin: "delegation", provider: "codex" },
    );
    const childSession = h.sessionOf(childThreadId);
    assert.equal(childSession.turns[0]?.text, "Do the thing");
    const childTurn = h.read.activeTurn(childThreadId)!;
    assert.equal(child.workspaceId, h.read.thread("p")!.workspaceId);
    assert.equal(childTurn.workspaceId, child.workspaceId);
    assert.equal(childTurn.workspaceVersion, h.read.requireWorkspace(child.workspaceId).version);
    assert.deepEqual([childTurn.requestedBy, childTurn.taskId, childTurn.generation], ["agent", taskId, 1]);

    childSession.reply("All done: 3 files changed");
    await h.sessions.idle();
    const task = h.read.task(taskId)!;
    assert.deepEqual([task.status, task.summary], ["completed", "All done: 3 files changed"]);
    const wake = h.read.activeTurn("p")!;
    assert.equal(wake.requestedBy, "system");
    const wakeText = h.sessionOf("p").turns.at(-1)!.text;
    assert.match(wakeText, new RegExp(`task_status with taskId "${taskId}"`));
    assert.match(wakeText, /All done: 3 files changed/);

    const status = (await h.tools.call("p", "task_status", { taskId })) as { result: string; status: string };
    assert.deepEqual([status.status, status.result], ["completed", "All done: 3 files changed"]);
  });

  test("a wake-up waits behind the requester's running turn, ahead of its queued messages", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    await h.send("queued by the user");
    h.sessionOf(childThreadId).reply("done");
    await h.sessions.idle();
    const queue = h.read.queue("p");
    assert.deepEqual(
      queue.map((e) => [e.origin, e.taskId]),
      [
        ["system", taskId],
        ["user", null],
      ],
    );
  });

  test("a follow-up makes the earlier wake-up stale: only the newest result wakes the requester", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "v1", target: CODEX });
    h.sessionOf(childThreadId).reply("first result");
    await h.sessions.idle();
    assert.equal(h.read.queue("p")[0]?.generation, 1, "wake-up for generation 1 queued");
    await h.tools.call("p", "task_followup", { taskId, message: "and more" });
    await h.sessions.idle();
    h.sessionOf("p").reply("parent done");
    await h.sessions.idle();
    assert.equal(h.read.queue("p").length, 0, "the stale wake-up was dropped, not delivered");
    assert.throws(() => h.run({ type: "task.cancel", taskId, generation: 1 }), { code: "turn_stale" });
    assert.equal(h.read.activeTurn(childThreadId)?.generation, 2);
    assert.equal(h.read.activeTurn("p"), undefined);
    h.sessionOf(childThreadId).reply("second result");
    await h.sessions.idle();
    assert.match(h.sessionOf("p").turns.at(-1)!.text, /second result/);
    assert.equal(h.read.task(taskId)?.generation, 2);
  });

  test("cancel stops the child's task turn and everything it delegated; nobody is woken", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf("p").reply("waiting");
    await h.sessions.idle();
    const grand = await h.delegate(childThreadId, {
      task: "deeper",
      target: { provider: "claude", model: "fake-model" },
    });
    await h.tools.call("p", "task_cancel", { taskId });
    await h.sessions.idle();
    assert.equal(h.read.task(taskId)?.status, "cancelled");
    assert.equal(h.read.task(grand.taskId)?.status, "cancelled");
    assert.equal(h.read.activeTurn(childThreadId), undefined);
    assert.equal(h.read.activeTurn(grand.childThreadId), undefined);
    assert.equal(h.read.activeTurn("p"), undefined, "no wake-up");
    assert.equal(h.read.queue("p").length, 0);
  });

  test("stopping a conversation stops its task tree", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.run({ type: "turn.interrupt", threadId: "p", turnId: h.read.activeTurn("p")!.id });
    await h.sessions.idle();
    assert.equal(h.read.task(taskId)?.status, "cancelled");
    assert.equal(h.read.activeTurn(childThreadId), undefined);
  });

  test("a child that waits for its own delegation wakes its requester only once that one is done", async () => {
    const h = await setup();
    await h.send("start");
    const outer = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const inner = await h.delegate(outer.childThreadId, {
      task: "inner",
      target: { provider: "claude", model: "fake-model" },
    });
    h.sessionOf(outer.childThreadId).reply("delegated inner, waiting");
    await h.sessions.idle();
    assert.equal(h.read.task(outer.taskId)?.status, "running", "still waiting for inner");
    assert.equal(h.read.activeTurn("p"), undefined, "p not woken yet");

    h.sessionOf(inner.childThreadId).reply("inner result");
    await h.sessions.idle();
    const wakeOnChild = h.read.activeTurn(outer.childThreadId)!;
    assert.deepEqual([wakeOnChild.requestedBy, wakeOnChild.taskId], ["system", outer.taskId]);
    h.sessionOf(outer.childThreadId).reply("outer result, built on inner");
    await h.sessions.idle();
    assert.equal(h.read.task(outer.taskId)?.status, "completed");
    assert.match(h.sessionOf("p").turns.at(-1)!.text, /outer result, built on inner/);
  });

  test("the user chatting in a child thread wakes no one", async () => {
    const h = await setup();
    await h.send("start");
    const { childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("result");
    await h.sessions.idle();
    h.sessionOf("p").reply("reported");
    await h.sessions.idle();
    await h.send("a question of my own", childThreadId);
    const turn = h.read.activeTurn(childThreadId)!;
    assert.deepEqual([turn.requestedBy, turn.taskId], ["user", null]);
    h.sessionOf(childThreadId).reply("answer");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p"), undefined);
  });

  test("a looser permission mode than an ask-mode requester's waits for the user", async () => {
    const h = await setup("ask");
    await h.send("start");
    const created = (await h.tools.call("p", "delegate_task", {
      task: "work",
      target: CODEX,
      permissionMode: "full",
    })) as { taskId: string; status: string; childThreadId: string };
    await h.sessions.idle();
    assert.equal(created.status, "pending_approval");
    assert.equal(h.read.thread(created.childThreadId), undefined, "no child yet");
    const request = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    assert.equal(request.turnId, null);
    h.sessionOf("p").reply("waiting for approval");
    await h.sessions.idle();
    assert.equal(h.read.pendingRequests("p").length, 1, "outlives the turn");

    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    assert.equal(h.read.task(created.taskId)?.status, "running");
    assert.equal(h.read.thread(created.childThreadId)?.permissionMode, "full");
  });

  test("a declined delegation wakes the requester saying so", async () => {
    const h = await setup("plan");
    await h.send("start");
    const created = (await h.tools.call("p", "delegate_task", { task: "work", target: CODEX })) as { taskId: string };
    // plan → the default is plan itself: no approval needed.
    assert.equal(h.read.task(created.taskId)?.status, "running");
    const looser = (await h.tools.call("p", "delegate_task", {
      task: "write it",
      target: CODEX,
      permissionMode: "auto",
    })) as { taskId: string };
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const request = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "deny", message: null },
    });
    await h.sessions.idle();
    assert.equal(h.read.task(looser.taskId)?.status, "denied");
    assert.match(h.sessionOf("p").turns.at(-1)!.text, /declined/);
  });

  test("with delegated models set to always ask, a mode the agent names is capped at ask; plan stays", async () => {
    const h = await setup("full");
    await h.send("start");
    h.run({ type: "settings.update", patch: { delegationPermission: "ask" } });
    const full = await h.delegate("p", { task: "work", target: CODEX, permissionMode: "full" });
    assert.equal(h.read.task(full.taskId)?.permissionMode, "ask");
    assert.equal(h.read.thread(full.childThreadId)?.permissionMode, "ask");
    await assert.rejects(h.delegate("p", { task: "look", target: CODEX, permissionMode: "plan" }), /permissionMode/);
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "plan" });
    const plan = await h.delegate("p", { task: "look", target: CODEX });
    assert.equal(h.read.task(plan.taskId)?.permissionMode, "plan");
  });

  test("a pending follow-up cannot widen a running turn or the permissions it delegates", async () => {
    const h = await setup("ask");
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "first", target: CODEX });
    h.run({ type: "thread.setPermissionMode", threadId: childThreadId, permissionMode: "full" });
    await h.sessions.idle();
    const child = h.sessionOf(childThreadId);
    assert.equal(child.mode, "ask");
    const follow = (await h.tools.call("p", "task_followup", { taskId, message: "next" })) as { status: string };
    assert.equal(follow.status, "pending_approval");
    assert.equal(child.input.currentPermissionMode?.(), "ask");
    const nested = await h.delegate(childThreadId, { task: "nested", target: CODEX });
    assert.equal(h.read.thread(nested.childThreadId)?.permissionMode, "ask");
    const elevated = await h.delegate(childThreadId, { task: "more", target: CODEX, permissionMode: "full" });
    assert.equal(h.read.task(elevated.taskId)?.status, "pending_approval");
  });

  test("turn_assets includes delivered steering inputs, never files still in the queue", async () => {
    const h = await setup();
    const send = async (name: string, steer: boolean) => {
      const ref = await h.orchestrator.resources.save(name, "text/plain", Buffer.from(name));
      h.run({ type: "thread.sendMessage", threadId: "p", messageId: name, text: "see file", resources: [ref], steer });
      await h.sessions.idle();
    };
    await send("first.txt", false);
    await send("next.txt", true);
    await send("queued.txt", false);
    const assets = (await h.tools.call("p", "turn_assets", {})) as { inputs: { name: string }[] };
    assert.deepEqual(
      assets.inputs.map((file) => file.name),
      ["first.txt", "next.txt"],
    );
  });

  test("waiting for a nested task does not expand the authority of its running turn", async () => {
    const h = await setup("ask");
    await h.send("start");
    const a = await h.delegate("p", { task: "first", target: CODEX });
    const b = await h.delegate(a.childThreadId, { task: "second", target: CODEX });
    h.run({ type: "thread.setPermissionMode", threadId: a.childThreadId, permissionMode: "full" });
    await h.sessions.idle();
    h.sessionOf(a.childThreadId).reply("waiting");
    await h.sessions.idle();
    assert.ok(!h.read.activeTurn(a.childThreadId));
    assert.equal(h.read.task(a.taskId)?.status, "running");
    h.run({ type: "thread.setPermissionMode", threadId: b.childThreadId, permissionMode: "full" });
    await h.sessions.idle();
    assert.equal(h.sessionOf(b.childThreadId).mode, "ask");
    const c = await h.delegate(a.childThreadId, { task: "still waiting", target: CODEX });
    const waiting = h.read.task(c.taskId)!;
    assert.deepEqual([waiting.outerTaskId, waiting.outerGeneration, waiting.permissionMode], [a.taskId, 1, "ask"]);
    await h.send("my own question", a.childThreadId);
    const direct = await h.delegate(a.childThreadId, { task: "user request", target: CODEX });
    assert.equal(h.read.task(direct.taskId)?.outerTaskId, null);
    assert.equal(h.sessionOf(direct.childThreadId).mode, "full");
  });

  test("an obsolete nested result stays available without waking a superseded task as a user turn", async () => {
    const h = await setup("ask");
    await h.send("start");
    const a = await h.delegate("p", { task: "outer", target: CODEX });
    const b = await h.delegate(a.childThreadId, { task: "inner", target: CODEX });
    h.sessionOf(a.childThreadId).reply("waiting");
    await h.sessions.idle();
    h.run({ type: "thread.setPermissionMode", threadId: a.childThreadId, permissionMode: "full" });
    await h.tools.call("p", "task_followup", { taskId: a.taskId, message: "new generation" });
    assert.equal(h.read.task(a.taskId)?.status, "pending_approval");
    h.sessionOf(b.childThreadId).reply("old result");
    await h.sessions.idle();
    assert.equal(h.read.task(b.taskId)?.summary, "old result");
    assert.equal(h.read.activeTurn(a.childThreadId)?.requestedBy, undefined);
    assert.equal(h.read.queue(a.childThreadId).length, 0);
    assert.equal(h.read.task(a.taskId)?.status, "pending_approval");
  });

  for (const directChat of [false, true]) {
    test(`a nested follow-up stays within its requesting generation during ${directChat ? "a separate user turn" : "an idle wait"}`, async () => {
      const h = await setup("ask");
      await h.send("start");
      const a = await h.delegate("p", { task: "outer", target: CODEX });
      const b = await h.delegate(a.childThreadId, { task: "inner", target: CODEX });
      await h.tools.call(a.childThreadId, "task_followup", { taskId: b.taskId, message: "more" });
      h.sessionOf(a.childThreadId).reply("waiting");
      await h.sessions.idle();
      for (const threadId of [a.childThreadId, b.childThreadId])
        h.run({ type: "thread.setPermissionMode", threadId, permissionMode: "full" });
      await h.sessions.idle();
      if (directChat) await h.send("my own question", a.childThreadId);
      h.sessionOf(b.childThreadId).reply("first result");
      await h.sessions.idle();
      const request = h.read.pendingRequests(a.childThreadId)[0]?.request;
      assert.ok(request?.kind === "delegation_approval");
      assert.deepEqual([request.requesterMode, request.permissionMode], ["ask", "full"]);
    });
  }

  test("a user change within the requester's authority applies to the queued follow-up only", async () => {
    const h = await setup("full");
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "first", target: CODEX, permissionMode: "ask" });
    await h.tools.call("p", "task_followup", { taskId, message: "next" });
    h.run({ type: "thread.setPermissionMode", threadId: childThreadId, permissionMode: "full" });
    await h.sessions.idle();
    const child = h.sessionOf(childThreadId);
    assert.equal(child.mode, "ask");
    child.reply("first complete");
    await h.sessions.idle();
    assert.equal(h.read.pendingRequests("p").length, 0);
    assert.deepEqual(child.turnModes, ["ask", "full"]);
    assert.equal(h.read.task(taskId)?.permissionMode, "full");
    const nested = await h.delegate(childThreadId, { task: "check", target: CODEX });
    assert.equal(h.sessionOf(nested.childThreadId).mode, "full");
    child.reply("waiting");
    await h.sessions.idle();
    h.sessionOf(nested.childThreadId).reply("checked");
    await h.sessions.idle();
    assert.equal(child.turnModes.at(-1), "full");
    assert.equal(h.read.activeTurn(childThreadId)?.generation, 2);
  });

  test("a queued follow-up keeps its inputs and asks if the requester has since tightened permissions", async () => {
    const h = await setup("full");
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "first", target: CODEX, permissionMode: "ask" });
    const file = join(h.orchestrator.drafts.ensureDir("p"), "original.txt");
    writeFileSync(file, "selected version");
    await h.tools.call("p", "task_followup", { taskId, message: "next", attachments: [file] });
    assert.equal(h.read.queue(childThreadId).length, 1);
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    h.run({ type: "thread.setPermissionMode", threadId: childThreadId, permissionMode: "full" });
    await h.sessions.idle();
    h.sessionOf(childThreadId).reply("first complete");
    await h.sessions.idle();
    const pending = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    assert.ok(pending.request.kind === "delegation_approval" && pending.request.followup);
    assert.deepEqual([pending.request.requesterMode, pending.request.permissionMode], ["ask", "full"]);
    assert.equal(pending.request.inputResources?.[0]?.name, "original.txt");
    assert.equal(h.read.queue(childThreadId).length, 0);
    writeFileSync(file, "new version");
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: pending.id,
      ...requestTarget(pending),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    const child = h.sessionOf(childThreadId);
    assert.equal(child.turnModes.at(-1), "full");
    assert.equal(readFileSync(child.turns.at(-1)!.attachments[0]!.path, "utf8"), "selected version");
  });

  test("a cancelled requester cannot finish delegating from an earlier turn", async () => {
    const h = await setup();
    await h.send("start");
    const draft = join(h.orchestrator.drafts.ensureDir("p"), "test.txt");
    writeFileSync(draft, "selected version");
    const pending = h.delegate("p", { task: "read", target: CODEX, attachments: [draft] });
    h.run({ type: "turn.interrupt", threadId: "p", turnId: h.read.activeTurn("p")!.id });
    await assert.rejects(pending, /requesting turn changed/);
    assert.equal(h.read.tasksRequestedBy("p").length, 0);
  });

  test("selected inputs and drafts survive approval and reach only the selected turn, in order", async () => {
    const h = await setup("ask");
    const host = h.orchestrator;
    const png = Buffer.from("iVBORw0KGgo=", "base64");
    const image = await host.resources.save("image.png", "image/png", png);
    h.run({ type: "thread.sendMessage", threadId: "p", messageId: "source", text: "compare", resources: [image] });
    await h.sessions.idle();
    const listed = (await h.tools.call("p", "turn_assets", {})) as {
      inputs: { uri: string }[];
      deliverables: unknown[];
    };
    assert.equal(listed.inputs.length, 1);
    assert.deepEqual(listed.deliverables, []);
    const uri = listed.inputs[0]!.uri;
    const draft = join(host.drafts.ensureDir("p"), "center.png");
    const crop = Buffer.concat([png, Buffer.from("original")]);
    writeFileSync(draft, crop);
    const { taskId, childThreadId } = await h.delegate("p", {
      task: "compare",
      target: CODEX,
      permissionMode: "full",
      attachments: [uri, draft],
    });
    function approve() {
      const request = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
      h.run({
        type: "request.respond",
        threadId: "p",
        requestId: request.id,
        ...requestTarget(request),
        answer: { kind: "approve", scope: "once" },
      });
    }
    const pending = h.read.pendingRequests("p")[0]!.request;
    assert.ok(pending.kind === "delegation_approval");
    assert.deepEqual(
      pending.inputResources?.map((r) => r.name),
      ["image.png", "center.png"],
    );
    writeFileSync(draft, png);
    host.resources.sweep(Date.now() + 86_400_000);
    approve();
    await h.sessions.idle();
    const child = h.sessionOf(childThreadId);
    const images = child.turns[0]!.attachments;
    assert.deepEqual(
      images.map((a) => [a.kind, a.name]),
      [
        ["image", "image.png"],
        ["image", "center.png"],
      ],
    );
    assert.deepEqual(readFileSync(images[1]!.path), crop);
    child.reply("done");
    await h.sessions.idle();
    assert.deepEqual(
      ((await h.tools.call("p", "task_status", { taskId })) as { deliverables: unknown[] }).deliverables,
      [],
    );
    await h.tools.call("p", "task_followup", { taskId, message: "again", attachments: [draft] });
    approve();
    await h.sessions.idle();
    const next = h.sessionOf(childThreadId).turns.at(-1)!.attachments;
    assert.equal(next.length, 1);
    assert.deepEqual(readFileSync(next[0]!.path), png);
  });

  test("the requester can forward a child's published workspace image without sharing its live file", async () => {
    const h = await setup();
    await h.send("start");
    const source = await h.delegate("p", { task: "create", target: CODEX });
    const path = join(threadCwd(h.read, h.read.thread(source.childThreadId)!), "shot.png");
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    writeFileSync(path, png);
    await h.tools.call(source.childThreadId, "publish_artifact", { path: "shot.png" });
    h.sessionOf(source.childThreadId).reply("published shot");
    await h.sessions.idle();
    const status = (await h.tools.call("p", "task_status", { taskId: source.taskId })) as {
      deliverables: { ref?: string; uri: string }[];
    };
    const handle = status.deliverables[0]!.uri;
    assert.match(handle, /^suco:\/\/ref\/\d+-\d$/);
    writeFileSync(path, "changed");
    const reviewer = await h.delegate("p", { task: "review", target: CODEX, attachments: [handle] });
    const [file] = h.sessionOf(reviewer.childThreadId).turns[0]!.attachments;
    assert.equal(file?.name, "shot.png");
    assert.deepEqual(readFileSync(file.path), png);

    // Also verify workspace_file snapshots pinned on p cannot be forwarded by a child without a direct pin.
    const wsPath = join(threadCwd(h.read, h.read.thread("p")!), "snap.png");
    writeFileSync(wsPath, png);
    h.sessionOf("p").reply("![snap](snap.png)");
    await h.sessions.idle();
    const pMsg = h.read
      .history("p", null, 10)
      .items.filter((i) => i.kind === "assistant_message")
      .at(-1);
    assert.ok(pMsg?.kind === "assistant_message" && pMsg.resources?.[0]?.kind === "workspace_file");
    const snapHandle = h.orchestrator.resources.formatShortRef(pMsg.resources[0])!;
    assert.match(snapHandle, /^suco:\/\/ref\/\d+-\d$/);
    writeFileSync(wsPath, "changed-again");
    await h.send("forward snap");
    const reviewer2 = await h.delegate("p", { task: "review-snap", target: CODEX, attachments: [snapHandle] });
    assert.deepEqual(readFileSync(h.sessionOf(reviewer2.childThreadId).turns[0]!.attachments[0]!.path), png);
    await assert.rejects(
      h.delegate(reviewer2.childThreadId, { task: "again", target: CODEX, attachments: [snapHandle] }),
      /unavailable/,
    );
  });

  test("forwarding an artifact entry preserves its file name instead of the display title", async () => {
    const h = await setup();
    await h.send("start");
    const { ref } = (await h.tools.call("p", "publish_artifact", {
      title: "My report",
      files: [{ path: "report.html", content: "<p>ready</p>" }],
    })) as { ref: string };
    const { childThreadId } = await h.delegate("p", { task: "review", target: CODEX, attachments: [ref] });
    assert.equal(h.sessionOf(childThreadId).turns[0]!.attachments[0]?.name, "report.html");
  });

  test("only the selected artifact member is attached, including after recovery and a revision change", async () => {
    const h = await setup("ask");
    await h.send("pick one");
    const published = (await h.tools.call("p", "publish_artifact", {
      title: "Examples",
      files: [
        { path: "index.html", content: "<p>unselected</p>" },
        { path: "example.txt", content: "original" },
      ],
    })) as { ref: string; files: { path: string; ref: string }[] };
    const member = published.files.find((f) => f.path === "example.txt")!;
    const { childThreadId } = await h.delegate("p", {
      task: "look",
      target: CODEX,
      permissionMode: "auto",
      attachments: [member.ref],
    });
    await h.tools.call("p", "revise_artifact", {
      base: published.ref,
      files: [
        { path: "index.html", content: "<p>changed</p>" },
        { path: "example.txt", content: "new" },
      ],
    });
    h.run({ type: "host.recover" });
    const pending = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: pending.id,
      ...requestTarget(pending),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    const received = h.sessionOf(childThreadId).turns[0]!.attachments;
    assert.deepEqual(
      received.map((a) => a.name),
      ["example.txt"],
    );
    assert.equal(readFileSync(received[0]!.path, "utf8"), "original");
  });

  test("delegation has no implicit files and refuses unrelated inputs, draft paths and live files", async () => {
    const h = await setup("full");
    const host = h.orchestrator;
    const ref = await host.resources.save("notes.txt", "text/plain", Buffer.from("notes"));
    h.run({ type: "thread.sendMessage", threadId: "p", messageId: "m", text: "read", resources: [ref] });
    await h.sessions.idle();
    const draft = join(host.drafts.ensureDir("p"), "notes.txt");
    writeFileSync(draft, "notes");
    const { childThreadId } = await h.delegate("p", { task: draft, target: CODEX });
    assert.deepEqual(h.sessionOf(childThreadId).turns[0]!.attachments, []);
    for (const source of [
      "suco://input/" + ref.inputId,
      draft,
      import.meta.filename,
      "suco://workspace/project/file",
    ]) {
      await assert.rejects(
        h.delegate(childThreadId, { task: "read", target: CODEX, attachments: [source] }),
        /attachments/,
      );
    }
  });

  test("settings tightened while a delegation waits: the approved child gets what they allow now", async () => {
    const h = await setup("ask");
    await h.send("start");
    const created = await h.delegate("p", { task: "work", target: CODEX, permissionMode: "full" });
    assert.equal(h.read.task(created.taskId)?.status, "pending_approval");
    h.run({ type: "settings.update", patch: { delegationPermission: "ask" } });
    const request = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    assert.equal(h.read.task(created.taskId)?.permissionMode, "ask");
    assert.equal(h.read.thread(created.childThreadId)?.permissionMode, "ask");
  });

  test("a delegation waiting for approval survives a Host restart", async () => {
    const h = await setup("ask");
    await h.send("start");
    await h.tools.call("p", "delegate_task", { task: "work", target: CODEX, permissionMode: "auto" });
    const original = h.read.pendingRequests("p")[0]!;
    h.run({ type: "host.recover" });
    const recovered = h.read.pendingRequests("p").filter((r) => r.request.kind === "delegation_approval");
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]!.id, original.id);
    assert.equal(recovered[0]!.pendingVersion, original.pendingVersion + 1);
    assert.throws(
      () =>
        h.run({
          type: "request.respond",
          threadId: "p",
          requestId: original.id,
          ...requestTarget(original),
          answer: { kind: "approve", scope: "once" },
        }),
      { code: "request_stale" },
    );
    assert.equal(h.read.activeTurns().length, 0);
    assert.throws(
      () =>
        h.run({
          type: "data.clear",
          environmentId: h.orchestrator.environmentId,
          expectedScope: h.orchestrator.clearScope(),
        }),
      { code: "threads_running" },
    );
  });

  test("below the depth limit no delegating tools are offered, and they refuse if called anyway", async () => {
    const h = await setup();
    await h.send("start");
    const first = await h.delegate("p", { task: "a", target: CODEX });
    const second = await h.delegate(first.childThreadId, { task: "b", target: CODEX });
    assert.equal(h.read.thread(second.childThreadId)?.depth, 2);
    const names = h.tools.list(second.childThreadId).map((t) => t.name);
    assert.deepEqual(names.toSorted(), [
      "capabilities",
      "invite_reply",
      "publish_artifact",
      "read_artifact",
      "report_to_parent",
      "revise_artifact",
      "suco_ui_reference",
      "thread_info",
      "thread_read",
      "thread_send",
      "turn_assets",
      "view_resource",
    ]);
    await assert.rejects(
      h.tools.call(second.childThreadId, "delegate_task", { task: "c", target: CODEX }),
      (error: unknown) => error instanceof ToolError && /cannot delegate/.test(error.message),
    );
    assert.match(h.sessionOf(second.childThreadId).input.suco!.instructions, /cannot delegate further/);
  });

  test("guessed arguments are refused with an example; tasks belong to their requester", async () => {
    const h = await setup();
    await h.send("start");
    await assert.rejects(
      h.tools.call("p", "delegate_task", { prompt: "x", provider: "codex" }),
      (error: unknown) => error instanceof ToolError && /Expected arguments like \{"task"/.test(error.message),
    );
    assert.equal(h.read.tasks().length, 0, "nothing was created");
    const { taskId } = await h.delegate("p", { task: "work", target: CODEX });
    h.run({
      type: "thread.create",
      threadId: "other",
      projectId: null,
      title: "",
      model: TEST_MODEL,
      permissionMode: "auto",
    });
    await assert.rejects(h.tools.call("other", "task_status", { taskId }), /no task/);
  });

  test("the same clientRequestId creates the task once", async () => {
    const h = await setup();
    await h.send("start");
    const a = await h.delegate("p", { task: "work", target: CODEX, clientRequestId: "x" });
    const b = await h.delegate("p", { task: "work", target: CODEX, clientRequestId: "x" });
    assert.equal(a.taskId, b.taskId);
    assert.equal(h.read.tasks().length, 1);
  });

  test("a delegation to the model the user mentioned with @ is the user's; another one is the agent's", async () => {
    const h = await setup();
    await h.send(`ask @Codex GPT${modelMention("codex", "gpt")} which model it is`);
    const asked = await h.delegate("p", { task: "Which model are you?", target: CODEX });
    const other = await h.delegate("p", {
      task: "Something else",
      target: { provider: "claude", model: "fake-model" },
    });
    assert.equal(h.read.task(asked.taskId)?.source, "user");
    assert.equal(h.read.task(other.taskId)?.source, "agent");
    assert.equal(h.read.thread("p")!.title, "ask @Codex GPT which", "the default title is the text the user sees");
    // A later turn of the same request (woken by a result) still delegates to the mentioned model as the user's.
    h.sessionOf("p").reply(`delegating to @Codex GPT${modelMention("codex", "gpt")}`);
    h.sessionOf(asked.childThreadId).reply("GPT");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p")?.requestedBy, "system", "woken by the result");
    const next = await h.delegate("p", { task: "Review it", target: CODEX });
    assert.equal(h.read.task(next.taskId)?.source, "user");
    // The agent's own wording does not count: only the user's latest message does.
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    await h.send("go on");
    const later = await h.delegate("p", { task: "more", target: CODEX });
    assert.equal(h.read.task(later.taskId)?.source, "agent");
  });

  test("an @ effort applies to the exact delegated model for that request", async () => {
    const h = await setup();
    await h.send("@Codex GPT" + modelMention("codex", "gpt", "delegate", "high") + " review");
    const task = await h.delegate("p", { task: "review", target: CODEX });
    assert.equal(h.read.task(task.taskId)?.target.effort, "high");
    const other = await h.delegate("p", { task: "other", target: { ...CODEX, model: "different" } });
    assert.equal(h.read.task(other.taskId)?.target.effort, null);
  });

  test("a model the user locked to a mode with @ is still theirs to delegate to", async () => {
    const h = await setup();
    await h.send(`@Codex GPT${modelMention("codex", "gpt", "delegate")} 去实现`);
    const asked = await h.delegate("p", { task: "Implement", target: CODEX });
    assert.equal(h.read.task(asked.taskId)?.source, "user");
    assert.equal(h.read.thread("p")!.title, "@Codex GPT 去实现");
  });

  test("thread_read returns records by id within the task tree only", async () => {
    const h = await setup();
    await h.send("remember PELICAN");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    const result = (await h.tools.call("p", "thread_read", { ids: ["r1", "r2"] })) as { records: string[] };
    assert.deepEqual(result.records, ["[r1] user: remember PELICAN", "[r2] reply (claude/fake-model): noted"]);
    h.run({
      type: "thread.create",
      threadId: "other",
      projectId: null,
      title: "",
      model: TEST_MODEL,
      permissionMode: "auto",
    });
    await assert.rejects(h.tools.call("other", "thread_read", { threadId: "p" }), /task tree/);
    // A marker in plain text grants nothing; the user picking it with `@` (references) does.
    await h.send(`look at ${threadReference("p")}`, "other");
    await assert.rejects(h.tools.call("other", "thread_read", { threadId: "p" }), /task tree/);
    h.sessionOf("other").reply("ok");
    await h.sessions.idle();
    h.run({
      type: "thread.sendMessage",
      threadId: "other",
      messageId: "m-ref",
      text: `look at @「p」${threadReference("p")}`,
      references: ["p"],
    });
    await h.sessions.idle();
    const referenced = (await h.tools.call("other", "thread_read", { threadId: "p" })) as { records: string[] };
    assert.match(referenced.records.join("\n"), /PELICAN/);
  });

  test("a Host restart with two tasks of an idle requester running: both end, their wake-ups wait paused", async () => {
    const h = await setup();
    await h.send("start");
    const a = await h.delegate("p", { task: "a", target: CODEX });
    const b = await h.delegate("p", { task: "b", target: CODEX });
    h.sessionOf("p").reply("waiting for both");
    await h.sessions.idle();
    h.run({ type: "host.recover" });
    assert.deepEqual([h.read.task(a.taskId)?.status, h.read.task(b.taskId)?.status], ["interrupted", "interrupted"]);
    assert.equal(h.read.activeTurn("p"), undefined, "nothing starts before the user resumes");
    const queue = h.read.queue("p");
    assert.deepEqual(
      queue.map((e) => [e.origin, e.pauseReason]),
      [
        ["system", "host_restarted"],
        ["system", "host_restarted"],
      ],
    );
    assert.equal(new Set(queue.map((e) => e.position)).size, 2, "distinct positions");
    h.run({ type: "queue.resume", threadId: "p" });
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p")?.requestedBy, "system");
  });

  test("a nested result that arrives before the child's turn ends is read before the child hands back", async () => {
    const h = await setup();
    await h.send("start");
    const outer = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const inner = await h.delegate(outer.childThreadId, {
      task: "inner",
      target: { provider: "claude", model: "fake-model" },
    });
    h.sessionOf(inner.childThreadId).reply("inner result");
    await h.sessions.idle();
    assert.equal(h.read.task(inner.taskId)?.status, "completed");
    h.sessionOf(outer.childThreadId).reply("delegated, waiting");
    await h.sessions.idle();
    // The wake-up with the inner result was still queued: it runs as the outer task's turn, and only it settles it.
    const wakeOnChild = h.read.activeTurn(outer.childThreadId)!;
    assert.deepEqual([wakeOnChild.requestedBy, wakeOnChild.taskId], ["system", outer.taskId]);
    assert.equal(h.read.task(outer.taskId)?.status, "running");
    assert.equal(h.read.activeTurn("p"), undefined, "p not woken yet");
    h.sessionOf(outer.childThreadId).reply("outer result");
    await h.sessions.idle();
    assert.equal(h.read.task(outer.taskId)?.status, "completed");
    assert.match(h.sessionOf("p").turns.at(-1)!.text, /outer result/);
  });

  test("cancelling the last task an idle child waits on tells the child, whose answer settles its own task", async () => {
    const h = await setup();
    await h.send("start");
    const outer = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const inner = await h.delegate(outer.childThreadId, {
      task: "inner",
      target: { provider: "claude", model: "fake-model" },
    });
    h.sessionOf(outer.childThreadId).reply("waiting for inner");
    await h.sessions.idle();
    h.run({ type: "task.cancel", taskId: inner.taskId, generation: h.read.task(inner.taskId)!.generation });
    await h.sessions.idle();
    const turn = h.read.activeTurn(outer.childThreadId)!;
    assert.deepEqual([turn.requestedBy, turn.taskId], ["system", outer.taskId]);
    assert.match(h.sessionOf(outer.childThreadId).turns.at(-1)!.text, /was cancelled/);
    h.sessionOf(outer.childThreadId).reply("done without inner");
    await h.sessions.idle();
    assert.equal(h.read.task(outer.taskId)?.status, "completed");
  });

  test("stopping an idle child that waits on its own tasks ends its task too", async () => {
    const h = await setup();
    await h.send("start");
    const outer = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const inner = await h.delegate(outer.childThreadId, {
      task: "inner",
      target: { provider: "claude", model: "fake-model" },
    });
    h.sessionOf(outer.childThreadId).reply("waiting for inner");
    await h.sessions.idle();
    h.run({
      type: "tasks.interrupt",
      threadId: outer.childThreadId,
      tasks: [{ taskId: inner.taskId, generation: h.read.task(inner.taskId)!.generation }],
    });
    await h.sessions.idle();
    assert.equal(h.read.task(inner.taskId)?.status, "cancelled");
    assert.equal(h.read.task(outer.taskId)?.status, "interrupted");
    assert.equal(h.read.activeTurn(outer.childThreadId), undefined, "the stopped child is not woken");
  });

  test("deleting a child that waits on its own tasks ends its task in the requester", async () => {
    const h = await setup();
    await h.send("start");
    const outer = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    // Waiting for approval: nothing runs below the child.
    const inner = await h.delegate(outer.childThreadId, { task: "inner", target: CODEX, permissionMode: "full" });
    assert.equal(h.read.task(inner.taskId)?.status, "pending_approval");
    h.sessionOf(outer.childThreadId).reply("waiting");
    await h.sessions.idle();
    assert.equal(h.read.task(outer.taskId)?.status, "running");
    const scope = { type: "thread.delete", threadId: outer.childThreadId } as const;
    const digest = deletionDigest(deletionTargets(h.read, scope));
    h.run({ ...scope, confirmed: { digest, restartInterrupting: null } });
    await h.sessions.idle();
    assert.equal(h.read.thread(outer.childThreadId), undefined);
    assert.equal(h.read.task(outer.taskId)?.status, "cancelled");
  });

  test("a follow-up to a child that now runs looser than its requester waits for the user", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "v1", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("first result");
    await h.sessions.idle();
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    await h.sessions.idle();
    const asked = (await h.tools.call("p", "task_followup", { taskId, message: "and more" })) as { status: string };
    await h.sessions.idle();
    assert.equal(asked.status, "pending_approval");
    assert.equal(h.read.queue(childThreadId).length, 0, "nothing queued for the child yet");
    const request = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    assert.equal(request.request.kind === "delegation_approval" && request.request.followup?.message, "and more");
    h.sessionOf("p").reply("waiting");
    await h.sessions.idle();
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    const task = h.read.task(taskId)!;
    assert.deepEqual([task.status, task.generation], ["running", 2]);
    assert.equal(h.sessionOf(childThreadId).turns.at(-1)?.text, "and more");
  });

  test("a follow-up waiting for the user passes on the conversations counted when it was asked, not later ones", async () => {
    const h = await setup();
    for (const id of ["r1", "r2"]) {
      h.run({
        type: "thread.create",
        threadId: id,
        projectId: null,
        title: "",
        model: TEST_MODEL,
        permissionMode: "auto",
      });
    }
    const refer = (messageId: string, id: string) =>
      h.run({
        type: "thread.sendMessage",
        threadId: "p",
        messageId,
        text: `see @「${id}」${threadReference(id)}`,
        references: [id],
      });
    refer("m-1", "r1");
    await h.sessions.idle();
    const { taskId, childThreadId } = await h.delegate("p", { task: "v1", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("first result");
    await h.sessions.idle();
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    await h.sessions.idle();
    const message = `again ${threadReference("r1")} ${threadReference("r2")}`;
    const asked = (await h.tools.call("p", "task_followup", { taskId, message })) as { status: string };
    assert.equal(asked.status, "pending_approval");
    h.sessionOf("p").reply("waiting");
    await h.sessions.idle();
    // While the user decides, the requester comes to read r2 too.
    refer("m-2", "r2");
    await h.sessions.idle();
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const request = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    const last = h.read
      .history(childThreadId, null, 100)
      .items.filter((i) => i.kind === "user_message")
      .at(-1);
    assert.deepEqual(last?.kind === "user_message" ? last.references : null, ["r1"]);
  });

  test("a delegation approved after its project was removed does not run anywhere else", async () => {
    const h = await setup("ask");
    const dir = makeTempDir("suco-project-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    h.run({ type: "project.create", projectId: "proj", name: "Proj", path: dir });
    await h.send("start");
    const created = (await h.tools.call("p", "delegate_task", {
      task: "work there",
      target: CODEX,
      projectId: "proj",
      permissionMode: "full",
    })) as { taskId: string; childThreadId: string };
    const request = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    assert.equal(request.request.kind === "delegation_approval" && request.request.projectId, "proj");
    const scope = { type: "project.delete", projectId: "proj" } as const;
    h.run({
      ...scope,
      confirmed: { digest: deletionDigest(deletionTargets(h.read, scope)), restartInterrupting: null },
    });
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    assert.equal(h.read.thread(created.childThreadId), undefined, "no child");
    assert.equal(h.read.task(created.taskId)?.status, "failed");
  });

  test("a follow-up from the requester is a new request: an older @ in the child does not make its delegations the user's", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "first", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("done");
    await h.sessions.idle();
    h.sessionOf("p").reply("reported");
    await h.sessions.idle();
    // The user chats in the child and names a model there.
    await h.send(`ask @Claude Fake${modelMention("claude", "fake-model")}`, childThreadId);
    h.sessionOf(childThreadId).reply("answered myself");
    await h.sessions.idle();
    // Then p follows the task up; working on it, the child delegates to that model on its own.
    await h.tools.call("p", "task_followup", { taskId, message: "now the next part" });
    await h.sessions.idle();
    const inner = await h.delegate(childThreadId, {
      task: "part",
      target: { provider: "claude", model: "fake-model" },
    });
    assert.equal(h.read.task(inner.taskId)?.source, "agent");
  });

  test("a write scope is asked of the child and each of its turns is checked once it ended", async () => {
    const dir = makeTempDir("suco-scope-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    // What each turn changed, by its position among the task's turns.
    const byTurn: (string[] | Error)[] = [];
    const h = await setup("auto", async (task, turn) => {
      const index = h.read.taskTurnsAfter(task.childThreadId, task.id, null).findIndex((t) => t.id === turn.id);
      const changed = byTurn[index] ?? [];
      if (changed instanceof Error) throw changed;
      return changed;
    });
    h.run({ type: "project.create", projectId: "proj", name: "Proj", path: dir });
    await h.send("start");
    await assert.rejects(
      h.tools.call("p", "delegate_task", { task: "x", target: CODEX, writeScope: ["src"] }),
      /needs a project/,
    );
    await assert.rejects(
      h.tools.call("p", "delegate_task", { task: "x", target: CODEX, projectId: "proj", writeScope: ["../up"] }),
      /inside the project/,
    );
    const { taskId, childThreadId } = await h.delegate("p", {
      task: "export as CSV",
      target: CODEX,
      projectId: "proj",
      writeScope: ["./src/export/", "src/export"],
    });
    assert.deepEqual(h.read.task(taskId)?.writeScope, ["src/export"], "normalized and stored");
    assert.match(h.sessionOf(childThreadId).turns[0]!.text, /export as CSV\n\nWrite scope:.*\n- src\/export\n/s);
    byTurn[0] = ["src/export/csv.ts", "src/exporter.ts", "README.md"];
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("done");
    await h.sessions.idle();
    type Status = { writeScope?: unknown; outsideWriteScope?: unknown };
    // Before the turn's check is in, task_status checks it itself.
    const early = (await h.tools.call("p", "task_status", { taskId })) as Status;
    assert.deepEqual(early.outsideWriteScope, { paths: ["src/exporter.ts", "README.md"], count: 2 });
    assert.deepEqual(early.writeScope, ["src/export"]);
    const check = async () => {
      for (const turn of h.read.taskTurnsAfter(childThreadId, taskId, null)) {
        const event = { type: "files.turnCaptured", payload: { set: { turnId: turn.id } } } as OrchestrationEvent;
        for (const effect of scopeCheckReactor(event)) {
          const commands = await scopeCheckHandler(h.orchestrator, async (task, t) => {
            const index = h.read.taskTurnsAfter(task.childThreadId, task.id, null).findIndex((x) => x.id === t.id);
            const changed = byTurn[index] ?? [];
            if (changed instanceof Error) throw changed;
            return changed;
          })(effect.payload, { attempt: 1 } as never);
          for (const command of commands ?? []) h.run(command);
        }
      }
    };
    await check();
    assert.deepEqual(h.read.task(taskId)?.scopeCheck?.paths, ["src/exporter.ts", "README.md"]);
    // Recorded: a turn checked once is not checked again, so what changes after it does not count.
    byTurn[0] = ["LATER.md"];
    await check();
    assert.deepEqual(h.read.task(taskId)?.scopeCheck?.paths, ["src/exporter.ts", "README.md"]);
    // A follow-up says the scope again; followed up again while that turn runs, each turn is checked on its own
    // (one that could not be checked does not keep the next from it), and what they find is gathered.
    h.sessionOf("p").reply("reported");
    await h.sessions.idle();
    await h.tools.call("p", "task_followup", { taskId, message: "also TSV" });
    await h.sessions.idle();
    assert.match(h.sessionOf(childThreadId).turns.at(-1)!.text, /^also TSV\n\nWrite scope:/);
    await h.tools.call("p", "task_followup", { taskId, message: "and JSON" });
    byTurn[1] = new Error("the files at the end of the turn were not saved");
    byTurn[2] = ["src/export/json.ts", "package.json"];
    h.sessionOf(childThreadId).reply("done 2");
    await h.sessions.idle();
    h.sessionOf(childThreadId).reply("done 3");
    await h.sessions.idle();
    await check();
    const gathered = h.read.task(taskId)?.scopeCheck;
    assert.deepEqual(gathered?.paths, ["src/exporter.ts", "README.md", "package.json"]);
    assert.equal(gathered?.error, "the files at the end of the turn were not saved");
    const status = (await h.tools.call("p", "task_status", { taskId })) as Status;
    assert.deepEqual(status.outsideWriteScope, {
      paths: ["src/exporter.ts", "README.md", "package.json"],
      count: 3,
      someTurnsUnchecked: "the files at the end of the turn were not saved",
    });
  });

  test("a scoped task's turn ends once its files are saved; what the provider says meanwhile waits", async () => {
    const dir = makeTempDir("suco-scope-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const saves: string[] = [];
    const gate: { open?: () => void } = {};
    const opened = new Promise<void>((resolve) => (gate.open = resolve));
    const h = await setup("auto", undefined, {
      save: async (_cwd, id) => {
        saves.push(id);
        if (id.endsWith(":end")) await opened;
        return true;
      },
    });
    h.run({ type: "project.create", projectId: "proj", name: "Proj", path: dir });
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", {
      task: "x",
      target: CODEX,
      projectId: "proj",
      writeScope: ["docs"],
    });
    const [first] = h.read.taskTurnsAfter(childThreadId, taskId, null);
    assert.ok(first);
    const child = h.sessionOf(childThreadId);
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    // A follow-up queued behind the running turn: its turn is the task's too, and also saves its files at its end.
    await h.tools.call("p", "task_followup", { taskId, message: "more" });
    const queued = h.read.queue(childThreadId)[0];
    assert.ok(queued);
    child.reply("done");
    // The provider starts the next turn right after, and ends it, before the first turn's files are saved: neither
    // may be taken for the first, and the second must end too once its own files are saved.
    child.emit({ type: "turn.started", turnId: "native-next", inputIds: [queued.id] });
    child.emit({ type: "message.completed", turnId: "native-next", itemId: "native-next:reply", text: "more done" });
    child.emit({ type: "turn.completed", turnId: "native-next", status: "completed", error: null, usage: null });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(saves.includes(endCheckpoint(first.id)));
    assert.equal(h.read.turn(first.id)?.status, "running", "not completed before its files are saved");
    gate.open?.();
    await h.sessions.idle();
    assert.equal(h.read.turn(first.id)?.status, "completed");
    const turns = h.read.taskTurnsAfter(childThreadId, taskId, null);
    assert.equal(turns.length, 2, "the provider's next turn is a turn of its own");
    assert.ok(saves.includes(endCheckpoint(turns[1]!.id)));
    assert.equal(turns[1]!.status, "completed", "the second turn ended too");
  });

  test("a stopped scoped task whose turn has not ended yet is reported as pending, not as clean", async () => {
    const dir = makeTempDir("suco-scope-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const h = await setup("auto", async () => ["README.md"]);
    h.run({ type: "project.create", projectId: "proj", name: "Proj", path: dir });
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", {
      task: "x",
      target: CODEX,
      projectId: "proj",
      writeScope: ["docs"],
    });
    h.sessionOf(childThreadId).interruptEndsTurn = false;
    await h.tools.call("p", "task_cancel", { taskId });
    await h.sessions.idle();
    assert.equal(h.read.task(taskId)?.status, "cancelled");
    const status = (await h.tools.call("p", "task_status", { taskId })) as { outsideWriteScope?: unknown };
    assert.match(String(status.outsideWriteScope), /^pending:/);
    h.sessionOf(childThreadId).end("interrupted");
    await h.sessions.idle();
    const later = (await h.tools.call("p", "task_status", { taskId })) as { outsideWriteScope?: unknown };
    assert.deepEqual(later.outsideWriteScope, { paths: ["README.md"], count: 1 });
  });

  test("a write scope that cannot be checked says so, with the scope", async () => {
    const dir = makeTempDir("suco-scope-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const h = await setup("auto", () => Promise.reject(new Error("not a git repository")));
    h.run({ type: "project.create", projectId: "proj", name: "Proj", path: dir });
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", {
      task: "x",
      target: CODEX,
      projectId: "proj",
      writeScope: ["docs"],
    });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("done");
    await h.sessions.idle();
    const status = (await h.tools.call("p", "task_status", { taskId })) as {
      writeScope?: unknown;
      outsideWriteScope?: unknown;
    };
    assert.deepEqual(status.writeScope, ["docs"]);
    assert.equal(status.outsideWriteScope, "unknown: not a git repository");
  });

  test("a delegation from a conversation at the depth limit is refused by the decider too", async () => {
    const h = await setup();
    await h.send("start");
    const first = await h.delegate("p", { task: "a", target: CODEX });
    const second = await h.delegate(first.childThreadId, { task: "b", target: CODEX });
    assert.throws(
      () =>
        h.run({
          type: "task.delegate",
          taskId: "t-deep",
          threadId: second.childThreadId,
          childThreadId: "kid-deep",
          title: "Deeper",
          task: "go deeper",
          summary: null,
          contextMode: "task_only",
          target: { ...TEST_MODEL, provider: "codex", model: "gpt" },
          permissionMode: "auto",
          projectId: null,
          needsApproval: false,
        }),
      /depth/,
    );
  });

  test("task_status returns the reply that settled the task, not a later one the user got in the child", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("THE RESULT");
    await h.sessions.idle();
    h.sessionOf("p").reply("reported");
    await h.sessions.idle();
    await h.send("unrelated question", childThreadId);
    h.sessionOf(childThreadId).reply("UNRELATED ANSWER");
    await h.sessions.idle();
    const status = (await h.tools.call("p", "task_status", { taskId })) as { result: string };
    assert.equal(status.result, "THE RESULT");
  });

  test("queued task messages and wake-ups cannot be edited, removed or sent early", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf(childThreadId).reply("result");
    await h.sessions.idle();
    const wake = h.read.queue("p")[0]!;
    assert.equal(wake.origin, "system");
    for (const command of [
      { type: "queue.remove", threadId: "p", messageId: wake.id },
      { type: "queue.edit", threadId: "p", messageId: wake.id, text: "x" },
      { type: "queue.sendNow", threadId: "p", messageId: wake.id },
    ] as const) {
      assert.throws(() => h.run(command), /queued by system/);
    }
    // A follow-up queued behind the user's own chat in the child is locked the same way.
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    await h.send("chatting", childThreadId);
    await h.tools.call("p", "task_followup", { taskId, message: "more" });
    const followup = h.read.queue(childThreadId)[0]!;
    assert.equal(followup.origin, "agent");
    assert.throws(
      () => h.run({ type: "queue.remove", threadId: childThreadId, messageId: followup.id }),
      /queued by agent/,
    );
  });

  test("cancelling a finished task withdraws its wake-up; a report after the cancel still goes", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf(childThreadId).reply("result");
    await h.sessions.idle();
    assert.equal(h.read.queue("p").length, 1, "wake-up queued behind p's turn");
    await h.tools.call("p", "task_cancel", { taskId });
    assert.deepEqual([h.read.task(taskId)?.status, h.read.queue("p").length], ["cancelled", 0]);
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p"), undefined, "no wake-up delivered");

    await h.send("try again here, then tell the parent", childThreadId);
    await h.tools.call(childThreadId, "report_to_parent", { message: "NEW ANSWER" });
    await h.sessions.idle();
    assert.match(h.sessionOf("p").turns.at(-1)!.text, /NEW ANSWER/);
  });

  test("a result cut for the wake-up never splits a character", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply(`${"a".repeat(498)}😀 and more`);
    await h.sessions.idle();
    assert.equal(h.read.task(taskId)?.status, "completed");
    assert.equal(h.read.activeTurn("p")?.requestedBy, "system");
  });

  test("delegation blocks take their own positions in the requester; a generation records when it started", async () => {
    const h = await setup();
    await h.send("start");
    const a = await h.delegate("p", { task: "a", target: CODEX });
    const b = await h.delegate("p", { task: "b", target: CODEX });
    const [ta, tb] = [h.read.task(a.taskId)!, h.read.task(b.taskId)!];
    assert.ok(ta.ordinal < tb.ordinal);
    assert.equal(h.read.nextItemOrdinal("p"), tb.ordinal + 1);
    assert.equal(ta.startedAt, ta.createdAt);
  });

  test("a follow-up ties the tasks the child delegates for it to that generation", async () => {
    const h = await setup();
    await h.send("start");
    const outer = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const inner = await h.delegate(outer.childThreadId, {
      task: "inner",
      target: { provider: "claude", model: "fake-model" },
    });
    h.sessionOf(outer.childThreadId).reply("waiting");
    h.sessionOf(inner.childThreadId).reply("inner v1");
    await h.sessions.idle();
    h.sessionOf(outer.childThreadId).reply("outer v1");
    await h.sessions.idle();
    assert.equal(h.read.task(outer.taskId)?.status, "completed");
    h.sessionOf("p").reply("reported v1");
    await h.sessions.idle();
    // Generation 2: the child follows up its old inner task for it.
    await h.tools.call("p", "task_followup", { taskId: outer.taskId, message: "again" });
    await h.sessions.idle();
    await h.tools.call(outer.childThreadId, "task_followup", { taskId: inner.taskId, message: "inner again" });
    assert.deepEqual(
      [h.read.task(inner.taskId)?.outerTaskId, h.read.task(inner.taskId)?.outerGeneration],
      [outer.taskId, 2],
    );
    h.sessionOf(outer.childThreadId).reply("waiting again");
    await h.sessions.idle();
    assert.equal(h.read.task(outer.taskId)?.status, "running", "waits for the inner follow-up");
    h.sessionOf(inner.childThreadId).reply("inner v2");
    await h.sessions.idle();
    h.sessionOf(outer.childThreadId).reply("outer v2");
    await h.sessions.idle();
    assert.equal(h.read.task(outer.taskId)?.status, "completed");
  });

  test("stopping a child while the user chats there ends the task it waits on its own tasks for", async () => {
    const h = await setup();
    await h.send("start");
    const outer = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const inner = await h.delegate(outer.childThreadId, {
      task: "inner",
      target: { provider: "claude", model: "fake-model" },
    });
    h.sessionOf(outer.childThreadId).reply("waiting");
    await h.sessions.idle();
    await h.send("a question of mine", outer.childThreadId);
    h.run({
      type: "turn.interrupt",
      threadId: outer.childThreadId,
      turnId: h.read.activeTurn(outer.childThreadId)!.id,
    });
    await h.sessions.idle();
    assert.equal(h.read.task(inner.taskId)?.status, "cancelled");
    assert.equal(h.read.task(outer.taskId)?.status, "interrupted");
  });

  test("a follow-up approved once asks again if the child was loosened while the user decided", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "v1", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("first");
    await h.sessions.idle();
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    await h.tools.call("p", "task_followup", { taskId, message: "more" });
    const first = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    h.run({ type: "thread.setPermissionMode", threadId: childThreadId, permissionMode: "full" });
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: first.id,
      ...requestTarget(first),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    const again = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval");
    assert.ok(again && again.id !== first.id, "asked again");
    assert.equal(again.request.kind === "delegation_approval" && again.request.requesterMode, "auto");
    assert.equal(again.request.kind === "delegation_approval" && again.request.permissionMode, "full");
    assert.equal(h.read.queue(childThreadId).length, 0);
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: again.id,
      ...requestTarget(again),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    assert.equal(h.sessionOf(childThreadId).turns.at(-1)?.text, "more");
  });

  test("deleting a child stops only what is deleted: a grandchild archived on its own runs on", async () => {
    const h = await setup();
    await h.send("start");
    const outer = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const inner = await h.delegate(outer.childThreadId, {
      task: "inner",
      target: { provider: "claude", model: "fake-model" },
    });
    h.sessionOf(outer.childThreadId).reply("waiting");
    await h.sessions.idle();
    h.run({ type: "thread.archive", threadId: inner.childThreadId, includeChildren: false });
    const scope = { type: "thread.delete", threadId: outer.childThreadId } as const;
    const targets = deletionTargets(h.read, scope);
    assert.deepEqual(
      targets.map((t) => t.id),
      [outer.childThreadId],
    );
    h.run({ ...scope, confirmed: { digest: deletionDigest(targets), restartInterrupting: null } });
    assert.equal(h.read.activeTurn(inner.childThreadId)?.interruptRequestedAt, null, "not stopped");
    assert.equal(h.read.task(outer.taskId)?.status, "cancelled");
  });

  test("a declined follow-up makes the earlier result's wake-up stale: one wake-up, saying it was declined", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "v1", target: CODEX });
    h.sessionOf(childThreadId).reply("first");
    await h.sessions.idle();
    assert.equal(h.read.queue("p").length, 1, "result's wake-up queued behind p's turn");
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    await h.tools.call("p", "task_followup", { taskId, message: "more" });
    const request = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "deny", message: null },
    });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const wakes = h.sessionOf("p").turns.filter((t) => t.text.startsWith("[Suco]"));
    assert.equal(wakes.length, 1);
    assert.match(wakes[0]!.text, /declined your follow-up/);
  });

  test("a task naming a conversation its requester may read lets the child read it; other markers grant nothing", async () => {
    const h = await setup();
    await h.send("remember PELICAN");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    for (const id of ["q", "secret"]) {
      h.run({
        type: "thread.create",
        threadId: id,
        projectId: null,
        title: "",
        model: TEST_MODEL,
        permissionMode: "auto",
      });
    }
    h.run({
      type: "thread.sendMessage",
      threadId: "q",
      messageId: "m-ref",
      text: `have Codex summarize @「p」${threadReference("p")}; @「s」${threadReference("secret")} is mine`,
      references: ["p", "secret"],
    });
    await h.sessions.idle();
    await h.tools.call("q", "thread_read", { threadId: "secret" });
    const task = `summarize ${threadReference("p")}`;
    // `secret` is readable here too, but the child is pointed at it only in the summary: that grants nothing.
    const summary = `the user also mentioned ${threadReference("secret")}`;
    const { taskId, childThreadId } = await h.delegate("q", { task, summary, target: CODEX });
    const result = (await h.tools.call(childThreadId, "thread_read", { threadId: "p" })) as { records: string[] };
    assert.match(result.records.join("\n"), /PELICAN/);
    await assert.rejects(h.tools.call(childThreadId, "thread_read", { threadId: "secret" }), /task tree/);
    // A follow-up passes them on the same way.
    h.sessionOf(childThreadId).reply("done");
    await h.sessions.idle();
    h.sessionOf("q").reply("ok");
    await h.sessions.idle();
    await h.tools.call("q", "task_followup", { taskId, message: `again ${threadReference("p")}` });
    await h.sessions.idle();
    const last = h.read
      .history(childThreadId, null, 100)
      .items.filter((i) => i.kind === "user_message")
      .at(-1);
    assert.deepEqual(last?.kind === "user_message" ? last.references : null, ["p"]);
  });

  test("a task or follow-up passing on more conversations than one message holds is refused with the limit", async () => {
    const h = await setup();
    const ids = Array.from({ length: MESSAGE_REFERENCES_MAX + 1 }, (_, i) => `r${i}`);
    for (const id of ["q", ...ids]) {
      h.run({
        type: "thread.create",
        threadId: id,
        projectId: null,
        title: "",
        model: TEST_MODEL,
        permissionMode: "auto",
      });
    }
    // Two messages, each within the limit, let the requester read one more than a task can pass on.
    const refer = (messageId: string, picked: string[]) =>
      h.run({
        type: "thread.sendMessage",
        threadId: "q",
        messageId,
        text: picked.map((id) => `@「${id}」${threadReference(id)}`).join(" "),
        references: picked,
      });
    refer("m-a", ids.slice(0, MESSAGE_REFERENCES_MAX));
    await h.sessions.idle();
    h.sessionOf("q").reply("ok");
    await h.sessions.idle();
    refer("m-b", ids.slice(MESSAGE_REFERENCES_MAX));
    await h.sessions.idle();
    const all = ids.map((id) => threadReference(id)).join(" ");
    await assert.rejects(
      h.tools.call("q", "delegate_task", { task: `read ${all}`, target: CODEX }),
      new RegExp(`too_many_references: .*names ${ids.length} .*at most ${MESSAGE_REFERENCES_MAX}`),
    );
    assert.equal(h.read.tasks().length, 0, "nothing created");
    const { taskId } = await h.delegate("q", { task: `read ${threadReference("r0")}`, target: CODEX });
    await assert.rejects(h.tools.call("q", "task_followup", { taskId, message: `now ${all}` }), /too_many_references/);
  });

  test("a conversation the requester came to read while the user decided is not passed on when approved", async () => {
    const h = await setup();
    const ids = Array.from({ length: MESSAGE_REFERENCES_MAX + 1 }, (_, i) => `r${i}`);
    for (const id of ["q", ...ids]) {
      h.run({
        type: "thread.create",
        threadId: id,
        projectId: null,
        title: "",
        model: TEST_MODEL,
        permissionMode: "auto",
      });
    }
    const refer = (messageId: string, picked: string[]) =>
      h.run({
        type: "thread.sendMessage",
        threadId: "q",
        messageId,
        text: picked.map((id) => `@「${id}」${threadReference(id)}`).join(" "),
        references: picked,
      });
    refer("m-a", ids.slice(0, MESSAGE_REFERENCES_MAX));
    await h.sessions.idle();
    // Names all 21; the requester may read 20 of them now: within the limit, so the user is asked.
    const all = ids.map((id) => threadReference(id)).join(" ");
    const created = (await h.tools.call("q", "delegate_task", {
      task: `read ${all}`,
      target: CODEX,
      permissionMode: "full",
    })) as { taskId: string; status: string; childThreadId: string };
    assert.equal(created.status, "pending_approval");
    h.sessionOf("q").reply("waiting");
    await h.sessions.idle();
    // No wait: settled in the request, not by time (a later message may share the request's millisecond).
    refer("m-b", ids.slice(MESSAGE_REFERENCES_MAX));
    await h.sessions.idle();
    const request = h.read.pendingRequests("q").find((r) => r.request.kind === "delegation_approval")!;
    h.run({
      type: "request.respond",
      threadId: "q",
      requestId: request.id,
      ...requestTarget(request),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    assert.equal(h.read.task(created.taskId)?.status, "running");
    const first = h.read.history(created.childThreadId, null, 100).items.find((i) => i.kind === "user_message");
    assert.deepEqual(first?.kind === "user_message" ? first.references : null, ids.slice(0, MESSAGE_REFERENCES_MAX));
  });

  test("a task its outer task still waits on cannot be followed up from other work", async () => {
    const h = await setup();
    await h.send("start");
    const outer = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const inner = await h.delegate(outer.childThreadId, {
      task: "inner",
      target: { provider: "claude", model: "fake-model" },
    });
    h.sessionOf(outer.childThreadId).reply("waiting");
    await h.sessions.idle();
    await h.send("my own question", outer.childThreadId);
    await assert.rejects(
      h.tools.call(outer.childThreadId, "task_followup", { taskId: inner.taskId, message: "more" }),
      /task_bound/,
    );
  });

  test("editing a queued message out of its conversation reference drops the reference", async () => {
    const h = await setup();
    await h.send("start");
    h.run({
      type: "thread.create",
      threadId: "q",
      projectId: null,
      title: "",
      model: TEST_MODEL,
      permissionMode: "auto",
    });
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "m-q",
      text: `see @「q」${threadReference("q")}`,
      references: ["q"],
    });
    assert.deepEqual(h.read.queueEntry("m-q")?.references, ["q"]);
    h.run({ type: "queue.edit", threadId: "p", messageId: "m-q", text: "never mind" });
    assert.deepEqual(h.read.queueEntry("m-q")?.references, []);
  });

  test("tokens name their thread and cannot be forged", async () => {
    const h = await setup();
    const token = h.tools.tokenFor("p");
    assert.equal(h.tools.threadOf(token), "p");
    assert.equal(h.tools.threadOf(`${Buffer.from("p").toString("base64url")}.forged`), null);
    assert.equal(h.tools.threadOf("garbage"), null);
  });
});

describe("Suco MCP endpoint", () => {
  test("a bad token is refused; initialize, tools/list and a failing call answer as MCP does", async () => {
    const h = await setup();
    const app = createHostServer(new LocalAuth("secret"), () => 80);
    registerSucoMcp(app, h.tools);
    cleanups.push(() => app.close());
    const post = (token: string, body: object) =>
      app.inject({
        method: "POST",
        url: SUCO_MCP_PATH,
        headers: { host: "127.0.0.1:80", authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: body,
      });
    assert.equal((await post("forged.token", { jsonrpc: "2.0", id: 1, method: "ping" })).statusCode, 401);
    const token = h.tools.tokenFor("p");
    const init = await post(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    assert.equal(init.json().result.serverInfo.name, "suco");
    assert.equal(init.json().result.serverInfo.version, PRODUCT_VERSION);
    assert.equal((await post(token, { jsonrpc: "2.0", method: "notifications/initialized" })).statusCode, 202);
    const list = await post(token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.ok(list.json().result.tools.some((t: { name: string }) => t.name === "delegate_task"));
    const bad = await post(token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "delegate_task", arguments: { prompt: "x" } },
    });
    assert.equal(bad.json().result.isError, true);
    assert.match(bad.json().result.content[0].text, /Expected arguments like/);
  });
});

/** Replies to whatever turn runs in `threads` until none does (wake-ups included). */
const settle = async (h: Awaited<ReturnType<typeof setup>>, threads: string[]) => {
  for (let i = 0; i < 20; i++) {
    const busy = threads.filter((id) => h.read.activeTurn(id)?.status === "running");
    if (busy.length === 0) return;
    for (const id of busy) h.sessionOf(id).reply(`reply ${i}`);
    await h.sessions.idle();
  }
  assert.fail("turns kept running");
};

describe("numbers and waves (the delegations Tab)", () => {
  test("tasks are numbered in their tree and grouped by the user's request, nested ones with their outer task", async () => {
    const h = await setup();
    await h.send("first request");
    const firstMessage = h.read.latestRequest("p")!;
    const a = await h.delegate("p", { task: "implement", target: CODEX });
    const b = await h.delegate("p", { task: "research", target: CODEX });
    h.sessionOf("p").reply("delegated two");
    await h.sessions.idle();
    // A child delegates while on its task: the chain stays in the wave the user's request began.
    const c = await h.delegate(a.childThreadId, {
      task: "review",
      target: { provider: "claude", model: "fake-model" },
    });
    const task = (id: string) => h.read.task(id)!;
    assert.deepEqual(
      [a, b, c].map(({ taskId }) => [task(taskId).number, task(taskId).waveId]),
      [
        [1, firstMessage.id],
        [2, firstMessage.id],
        [3, firstMessage.id],
      ],
    );
    assert.equal(task(a.taskId).waveTitle, "first request");
    assert.equal(task(a.taskId).waveStartedAt, firstMessage.createdAt);

    // A wake-up carries on the same request: what it delegates joins the wave.
    await settle(h, [c.childThreadId, a.childThreadId]);
    assert.equal(h.read.activeTurn("p")?.requestedBy, "system");
    const d = await h.delegate("p", { task: "verify", target: CODEX });
    assert.deepEqual([task(d.taskId).number, task(d.taskId).waveId], [4, firstMessage.id]);
    await settle(h, ["p", b.childThreadId, d.childThreadId]);

    // The next request of the user's is a new wave, titled by its words (markers left out).
    await h.send(`second  request\nfor ${modelMention("codex", "gpt")}@Codex`);
    const second = h.read.latestRequest("p")!;
    const e = await h.delegate("p", { task: "again", target: CODEX });
    assert.deepEqual(
      [task(e.taskId).number, task(e.taskId).waveId, task(e.taskId).waveTitle],
      [5, second.id, "second request for @Codex"],
    );
  });

  test("the user's own message in a child starts a wave there, and marks the child as chatted in", async () => {
    const h = await setup();
    await h.send("start");
    const a = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(a.childThreadId).reply("done");
    await h.sessions.idle();
    assert.ok(h.read.thread("p")!.userMessagedAt !== null);
    assert.equal(h.read.thread(a.childThreadId)!.userMessagedAt, null, "a task's message is not the user's");

    await h.send("look into this too", a.childThreadId);
    const chatted = h.read.thread(a.childThreadId)!.userMessagedAt;
    assert.ok(chatted !== null);
    const mine = h.read.latestRequest(a.childThreadId)!;
    const inner = await h.delegate(a.childThreadId, { task: "inner", target: CODEX });
    const task = h.read.task(inner.taskId)!;
    assert.deepEqual([task.number, task.waveId, task.waveTitle], [2, mine.id, "look into this too"]);
    // Only the first time counts.
    h.sessionOf(a.childThreadId).reply("ok");
    await h.sessions.idle();
    await h.send("and more", a.childThreadId);
    assert.equal(h.read.thread(a.childThreadId)!.userMessagedAt, chatted);
  });

  test("deleting tasks keeps the others' numbers, and a new task never gets a number used before", async () => {
    const h = await setup();
    await h.send("start");
    const a = await h.delegate("p", { task: "outer", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const inner = await h.delegate(a.childThreadId, { task: "inner", target: CODEX });
    assert.equal(h.read.task(inner.taskId)?.number, 2);
    await settle(h, [inner.childThreadId, a.childThreadId, "p"]);

    // The child goes, and #2 (which it delegated) with it.
    const scope = { type: "thread.delete", threadId: a.childThreadId } as const;
    const targets = deletionTargets(h.read, scope);
    h.run({ ...scope, confirmed: { digest: deletionDigest(targets), restartInterrupting: null } });
    await h.sessions.idle();
    assert.equal(h.read.task(inner.taskId), undefined);
    assert.equal(h.read.task(a.taskId)?.number, 1);

    await h.send("next");
    const next = await h.delegate("p", { task: "next", target: CODEX });
    assert.equal(h.read.task(next.taskId)?.number, 3);
    assert.equal(h.read.lastTaskNumber("p"), 3);
  });

  test("a wake-up with a task's result goes on in that task's wave, though the user asked for more since", async () => {
    const h = await setup();
    await h.send("request A");
    const a = await h.delegate("p", { task: "slow", target: CODEX });
    const waveA = h.read.task(a.taskId)!.waveId;
    h.sessionOf("p").reply("waiting on it");
    await h.sessions.idle();
    // Request B comes before A's result, and runs.
    await h.send("request B");
    const b = await h.delegate("p", { task: "other", target: CODEX });
    assert.notEqual(h.read.task(b.taskId)!.waveId, waveA);
    h.sessionOf("p").reply("B under way");
    await h.sessions.idle();
    // A's result wakes p: what it delegates now carries on request A.
    h.sessionOf(a.childThreadId).reply("A done");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p")?.requestedBy, "system");
    const next = await h.delegate("p", { task: "after A", target: CODEX });
    assert.equal(h.read.task(next.taskId)!.waveId, waveA);
  });

  test("each tree counts on its own, and a tree's count goes once nothing of it is left", async () => {
    const h = await setup();
    h.run({
      type: "thread.create",
      threadId: "q",
      projectId: null,
      title: "",
      model: TEST_MODEL,
      permissionMode: "auto",
    });
    await h.send("in p");
    await h.delegate("p", { task: "one", target: CODEX });
    await h.send("in q", "q");
    const q1 = await h.delegate("q", { task: "first of q", target: CODEX });
    assert.equal(h.read.task(q1.taskId)?.number, 1);
    assert.equal(h.read.lastTaskNumber("p"), 1);

    await settle(h, ["q", q1.childThreadId]);
    const scope = { type: "thread.delete", threadId: "q" } as const;
    const targets = deletionTargets(h.read, scope);
    h.run({ ...scope, confirmed: { digest: deletionDigest(targets), restartInterrupting: null } });
    await h.sessions.idle();
    assert.equal(h.read.lastTaskNumber("q"), 0);
    assert.equal(h.read.lastTaskNumber("p"), 1);
  });
});

const ASTRA = { provider: "codex", model: "gpt-6.2-astra" } as const;
const FABLE = { provider: "claude", model: "claude-fable-5-2" } as const;
type Invited = { messageId: string; model: string; status: string; inARow: number };
const invite = (h: Awaited<ReturnType<typeof setup>>, threadId: string, args: object) =>
  h.tools.call(threadId, "invite_reply", args) as Promise<Invited>;

describe("invite_reply (DESIGN §5.1)", () => {
  test("a held invitation reports the provider change and requires user release", async (t) => {
    const h = await setup();
    await h.send("invite someone");
    t.mock.method(h.providers, "identityChangedSince", (id: string) => id === "codex");
    const result = await h.tools.call("p", "invite_reply", { target: ASTRA, message: "your view?" });
    assert.ok(result && typeof result === "object" && "status" in result && "reason" in result && "next" in result);
    assert.equal(result.status, "held");
    assert.equal(result.reason, "provider_changed");
    assert.match(String(result.next), /user resumes/i);
    assert.doesNotMatch(String(result.next), /once your turn ends/i);
  });

  test("queues a turn for the invited model in this conversation, locked; the thread's model stays", async () => {
    const h = await setup();
    await h.send("what does everyone think?");
    const result = await invite(h, "p", { target: ASTRA, message: "Your view on the plan?" });
    assert.deepEqual([result.model, result.status, result.inARow], ["codex/gpt-6.2-astra", "queued", 1]);
    assert.match(String((result as unknown as { next: string }).next), /End your turn/);
    const entry = h.read.queueEntry(result.messageId)!;
    assert.deepEqual(
      [entry.origin, entry.guest?.invitedBy, entry.guest?.inviter?.model],
      ["agent", "agent", "fake-model"],
    );
    for (const command of [
      { type: "queue.edit", threadId: "p", messageId: result.messageId, text: "x" },
      { type: "queue.remove", threadId: "p", messageId: result.messageId },
      { type: "queue.sendNow", threadId: "p", messageId: result.messageId },
    ] as const) {
      assert.throws(() => h.run(command), /message_locked|queued by agent/);
    }
    h.sessionOf("p").reply("Let me ask Astra.");
    await h.sessions.idle();
    const guestTurn = h.read.activeTurn("p")!;
    assert.deepEqual(
      [guestTurn.model.provider, guestTurn.model.model, guestTurn.requestedBy],
      ["codex", "gpt-6.2-astra", "agent"],
    );
    assert.deepEqual(h.read.thread("p")?.model, TEST_MODEL);
    const guest = h.sessionOf("p");
    assert.equal(guest.input.selection.provider, "codex");
    assert.match(
      guest.turns[0]!.text,
      /^\[Suco: claude\/fake-model handed you the floor .* You are codex\/gpt-6.2-astra/,
    );
    assert.ok(guest.turns[0]!.text.endsWith("Your view on the plan?"));
    assert.ok(guest.input.suco?.instructions.includes("You are codex/gpt-6.2-astra, a guest in this conversation"));
    assert.ok(
      guest.input.suco?.instructions.includes(
        "{suco-model:codex/gpt-6.2-astra}, or suco-model-reply in place of suco-model",
      ),
    );
    const handoff = guest.turns[0]!.handoff;
    assert.ok(handoff, "the guest gets what was said so far");
    assert.ok(
      handoff.records.some((r) => r.text === "[r1] user: what does everyone think?"),
      "the user's words are the user's",
    );
    // The guest's own turn may hand the floor on: one more in a row.
    const next = await invite(h, "p", { target: FABLE, message: "and you?" });
    assert.deepEqual([next.status, next.inARow], ["queued", 2]);
    assert.equal(h.read.queueEntry(next.messageId)?.guest?.inviter?.model, "gpt-6.2-astra");
  });

  test("same turn: delegate_task and invite_reply both go, the reply after the turn while the task runs", async () => {
    const h = await setup();
    await h.send("@Opus build it, and Astra, what do you think?");
    const task = await h.delegate("p", { task: "Build it", target: CODEX });
    const invited = await invite(h, "p", { target: ASTRA, message: "What do you think?" });
    h.sessionOf("p").reply("On it.");
    await h.sessions.idle();
    assert.equal(h.read.task(task.taskId)?.status, "running", "the task runs in the background");
    assert.equal(h.read.activeTurn("p")?.model.model, "gpt-6.2-astra", "the invited model speaks right after");
    assert.equal(h.read.turnInput(h.read.activeTurn("p")!.id)?.id, invited.messageId);
    h.sessionOf(task.childThreadId).reply("built");
    await h.sessions.idle();
    // The task's wake-up waits behind the guest's turn, then the thread's own model takes it.
    assert.equal(h.read.queue("p")[0]?.origin, "system");
    h.sessionOf("p").reply("Looks reasonable.");
    await h.sessions.idle();
    const wake = h.read.activeTurn("p")!;
    assert.deepEqual([wake.requestedBy, wake.model.model, wake.guest], ["system", "fake-model", null]);
  });

  test("several invitations reply in the order they were made; a retried call queues once", async () => {
    const h = await setup();
    await h.send("round table");
    const first = await invite(h, "p", { target: ASTRA, message: "first", clientRequestId: "a" });
    const again = await invite(h, "p", { target: ASTRA, message: "first", clientRequestId: "a" });
    assert.equal(again.messageId, first.messageId);
    await invite(h, "p", { target: FABLE, message: "second" });
    assert.equal(h.read.queue("p").length, 2);
    h.sessionOf("p").reply("asking both");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p")?.model.model, "gpt-6.2-astra");
    h.sessionOf("p").reply("astra here");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p")?.model.model, "claude-fable-5-2");
    const fable = h.sessionOf("p");
    assert.ok(
      fable.turns[0]!.handoff?.records.some((r) => r.text === "[r4] reply (codex/gpt-6.2-astra): astra here"),
      "the next guest sees who said what",
    );
    const retried = await invite(h, "p", { target: ASTRA, message: "first", clientRequestId: "a" });
    assert.equal(retried.status, "started");
  });

  test("never the inviting model itself; at most MAX_GUEST_CHAIN from one turn", async () => {
    const h = await setup();
    await h.send("go");
    await assert.rejects(
      invite(h, "p", { target: { provider: "claude", model: "fake-model" }, message: "me?" }),
      (e: unknown) => e instanceof ToolError && /invite_refused: .*answer yourself/.test(e.message),
    );
    for (let i = 0; i < 5; i++) await invite(h, "p", { target: ASTRA, message: `q${i}` });
    await assert.rejects(invite(h, "p", { target: ASTRA, message: "q5" }), /5 invited replies for this request/);
  });

  test("invited replies in a row stop at MAX_GUEST_CHAIN; the user's next message starts a new count", async () => {
    const h = await setup();
    await h.send("discuss");
    const models = [ASTRA, FABLE];
    let chain = 0;
    for (let i = 0; i < 5; i++) {
      const result = await invite(h, "p", { target: models[i % 2]!, message: `round ${i}` });
      chain = result.inARow;
      h.sessionOf("p").reply(`turn ${i}`);
      await h.sessions.idle();
    }
    assert.equal(chain, 5);
    // The fifth invited model (Astra) is speaking; inviting itself is refused, and so is a sixth in a row.
    assert.equal(h.read.activeTurn("p")?.guest?.chain, 5);
    await assert.rejects(invite(h, "p", { target: ASTRA, message: "me again" }), /answer yourself/);
    await assert.rejects(invite(h, "p", { target: FABLE, message: "round 5" }), /5 invited replies for this request/);
    h.sessionOf("p").reply("done");
    await h.sessions.idle();
    await h.send("next question");
    const fresh = await invite(h, "p", { target: ASTRA, message: "again" });
    assert.equal(fresh.inARow, 1);
  });

  test("stopping withdraws the invitations; the user's own queued messages wait, paused", async () => {
    const h = await setup();
    await h.send("go");
    const invited = await invite(h, "p", { target: ASTRA, message: "view?" });
    await h.send("mine");
    h.run({ type: "turn.interrupt", threadId: "p", turnId: h.read.activeTurn("p")!.id });
    await h.sessions.idle();
    assert.equal(h.read.queueEntry(invited.messageId), undefined);
    assert.deepEqual(
      h.read.queue("p").map((e) => [e.origin, e.pauseReason]),
      [["user", "stopped"]],
    );
  });

  test("not from a delegated task's turn: the task settles as usual; nor outside a turn", async () => {
    const h = await setup();
    await h.send("start");
    const task = await h.delegate("p", { task: "work", target: CODEX });
    await assert.rejects(
      invite(h, task.childThreadId, { target: ASTRA, message: "help?" }),
      /delegated task: report back/,
    );
    h.sessionOf(task.childThreadId).reply("done");
    await h.sessions.idle();
    assert.equal(h.read.task(task.taskId)?.status, "completed", "settled, not held by an invitation");
    await assert.rejects(
      invite(h, task.childThreadId, { target: ASTRA, message: "now?" }),
      /only while your turn runs/,
    );
    // The user chatting in the child: their own turn there may invite.
    await h.send("my own question", task.childThreadId);
    const own = await invite(h, task.childThreadId, { target: ASTRA, message: "view?" });
    assert.equal(own.status, "queued");
  });

  test("an invited reply is no request of its own: a task delegated from it joins the user's wave", async () => {
    const h = await setup();
    await h.send("plan the release");
    const userMessage = h.read.latestRequest("p")!;
    await invite(h, "p", { target: ASTRA, message: "take the checklist" });
    h.sessionOf("p").reply("asking Astra");
    await h.sessions.idle();
    assert.equal(h.read.latestRequest("p")?.id, userMessage.id);
    const task = await h.delegate("p", { task: "Write the checklist", target: CODEX });
    assert.equal(h.read.task(task.taskId)?.waveId, userMessage.id);
  });

  test("bad arguments come back with an example", async () => {
    const h = await setup();
    await h.send("go");
    await assert.rejects(invite(h, "p", { target: ASTRA }), /Expected arguments like .*"message"/);
    await assert.rejects(invite(h, "p", { target: ASTRA, message: "x", extra: 1 }), /invalid arguments/);
  });
});

describe("thread_read chunks (S10)", () => {
  const LONG = `${"a".repeat(6_920)}The staging port is 8473.${"b".repeat(16_036 - 6_920 - 25)}`;

  test("a long reply is cut in a listing with the call to use; its chunks read the middle back", async () => {
    const h = await setup();
    await h.send("write the long report");
    h.sessionOf("p").reply(LONG);
    await h.sessions.idle();
    const listed = (await h.tools.call("p", "thread_read", { ids: ["r2"] })) as { records: string[] };
    assert.ok(
      listed.records[0]!.includes(
        '…[r2: UTF-16 [6000,14036) omitted. First missing block: thread_read {"ids":["r2"],"chunk":3}.]…',
      ),
    );
    const chunk = (await h.tools.call("p", "thread_read", { ids: ["r2"], chunk: 3 })) as Record<string, unknown>;
    assert.deepEqual(
      { ...chunk, text: undefined },
      {
        threadId: "p",
        id: "r2",
        kind: "reply",
        authorRole: "assistant",
        provider: "claude",
        model: "fake-model",
        content: "message",
        unit: "utf16",
        start: 6_000,
        endExclusive: 8_000,
        totalLength: 16_036,
        nextChunk: 4,
        text: undefined,
      },
    );
    assert.ok(String(chunk.text).includes("The staging port is 8473."));
    const last = (await h.tools.call("p", "thread_read", { ids: ["r2"], chunk: 8 })) as { nextChunk: number | null };
    assert.equal(last.nextChunk, null);
  });

  test("the user's message carries no model; emoji across chunk edges join back whole", async () => {
    const h = await setup();
    const text = `${"x".repeat(1_999)}😀${"y".repeat(1_999)}🎉tail`;
    await h.send(text);
    const read = async (chunk: number) =>
      (await h.tools.call("p", "thread_read", { ids: ["r1"], chunk })) as Record<string, unknown> & {
        text: string;
        nextChunk: number | null;
      };
    const first = await read(0);
    assert.deepEqual([first.authorRole, "model" in first, "provider" in first], ["user", false, false]);
    let joined = "";
    for (let i = 0, next: number | null = 0; next !== null; i++) {
      const c = await read(i);
      assert.ok(isWellFormedText(c.text));
      joined += c.text;
      next = c.nextChunk;
    }
    assert.equal(joined, text);
  });

  test("refusals say the limit and give an example", async () => {
    const h = await setup();
    await h.send("short");
    const call = (args: object, threadId = "p") => h.tools.call(threadId, "thread_read", args);
    await assert.rejects(
      call({ ids: ["r1"], chunk: 1 }),
      /1 chunk\(s\) .* chunk 1 is past its end. Example: \{"ids": \["r1"\], "chunk": 0\}/,
    );
    await assert.rejects(call({ ids: ["r1", "r2"], chunk: 0 }), /exactly one id .*Example/);
    await assert.rejects(call({ chunk: 0 }), /exactly one id/);
    await assert.rejects(call({ ids: ["r1"], chunk: 0, limit: 5 }), /leave out limit/);
    await assert.rejects(call({ ids: ["r99"], chunk: 0 }), /no record r99/);
    await assert.rejects(call({ ids: ["r1"], chunk: -1 }), /invalid arguments/);
    const many = Array.from({ length: 101 }, (_, i) => `r${i + 1}`);
    await assert.rejects(call({ ids: many }), /invalid arguments/);
    h.run({
      type: "thread.create",
      threadId: "other",
      projectId: null,
      title: "",
      model: TEST_MODEL,
      permissionMode: "auto",
    });
    await assert.rejects(call({ threadId: "p", ids: ["r1"], chunk: 0 }, "other"), /task tree/);
    const listed = (await call({ ids: ["r1", "r50"] })) as { missing: { id: string }[] };
    assert.deepEqual(
      listed.missing.map((m) => m.id),
      ["r50"],
    );
  });
});

describe("invite_reply limits and windows (R1)", () => {
  test("invitations side by side count with the ones passed on: no sixth for one request", async () => {
    const h = await setup();
    await h.send("everyone, please");
    for (let i = 0; i < 5; i++) await invite(h, "p", { target: i % 2 ? FABLE : ASTRA, message: `q${i}` });
    h.sessionOf("p").reply("asked five");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p")?.guest?.chain, 1, "the first guest speaks");
    await assert.rejects(invite(h, "p", { target: FABLE, message: "one more" }), /5 invited replies for this request/);
  });

  test("a turn being stopped invites no one: the stop has withdrawn the others", async () => {
    const h = await setup();
    h.claude.options.interruptEndsTurn = false;
    await h.send("go");
    // The stop is asked for; the provider has not confirmed it yet when the agent's call comes in.
    h.run({ type: "turn.interrupt", threadId: "p", turnId: h.read.activeTurn("p")!.id });
    await assert.rejects(invite(h, "p", { target: ASTRA, message: "late" }), /stopped this turn/);
    assert.deepEqual(h.read.queue("p"), []);
  });

  test("a retry of a withdrawn invitation is not queued again", async () => {
    const h = await setup();
    await h.send("go");
    const first = await invite(h, "p", { target: ASTRA, message: "view?", clientRequestId: "once" });
    h.run({ type: "turn.interrupt", threadId: "p", turnId: h.read.activeTurn("p")!.id });
    await h.sessions.idle();
    assert.equal(h.read.queueEntry(first.messageId), undefined);
    await h.send("next");
    await assert.rejects(
      invite(h, "p", { target: ASTRA, message: "view?", clientRequestId: "once" }),
      /was withdrawn; not queued again/,
    );
    assert.deepEqual(h.read.queue("p"), []);
  });

  test("an invited guest's task joins the wave of the request it answers, though another message ran in between", async () => {
    const h = await setup();
    await h.send("request A");
    const a = h.read.latestRequest("p")!;
    await h.send("request B");
    await invite(h, "p", { target: ASTRA, message: "your part of A" });
    h.sessionOf("p").reply("A done, asking Astra");
    await h.sessions.idle();
    const input = h.read.turnInput(h.read.activeTurn("p")!.id);
    assert.equal(input?.kind === "user_message" ? input.text : null, "request B");
    h.sessionOf("p").reply("B done");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p")?.guest?.invitedBy, "agent");
    assert.equal(h.read.latestRequest("p")?.id, a.id);
    const task = await h.delegate("p", { task: "the checklist for A", target: CODEX });
    assert.equal(h.read.task(task.taskId)?.waveId, a.id);
  });

  test("a long command's cut and its chunks name the same text, paths shortened alike", async () => {
    const h = await setup();
    await h.send("run it");
    const s = h.sessionOf("p");
    const cwd = threadCwd(h.read, h.read.thread("p")!);
    const command = `cat ${cwd}/a.txt ${cwd}/b.txt ${"z".repeat(9_000)} ${cwd}/c.txt`;
    const tool = { kind: "command", command, cwd } as const;
    s.emit({ type: "tool.started", turnId: s.turnId!, itemId: "cmd", tool });
    s.emit({ type: "tool.completed", turnId: s.turnId!, itemId: "cmd", tool, status: "completed", output: "OUT" });
    s.reply("done");
    await h.sessions.idle();
    h.run({ type: "thread.setModel", threadId: "p", model: { ...TEST_MODEL, provider: "codex", model: "gpt" } });
    await h.send("go on");
    const handed = h
      .sessionOf("p")
      .turns.at(-1)!
      .handoff!.records.find((r) => r.text.startsWith("[r2]"))!.text;
    const cut =
      /^\[r2\] command \(claude\/fake-model\): ([\s\S]*)…\[r2: UTF-16 \[(\d+),(\d+)\) omitted\. First missing block: thread_read [^\n]*?\.\]…([\s\S]*)$/.exec(
        handed,
      );
    assert.ok(cut, handed.slice(0, 200));
    let whole = "";
    for (let i = 0, next: number | null = 0; next !== null; i++) {
      const c = (await h.tools.call("p", "thread_read", { ids: ["r2"], chunk: i })) as {
        text: string;
        nextChunk: number | null;
      };
      whole += c.text;
      next = c.nextChunk;
    }
    assert.ok(whole.startsWith("$ cat a.txt b.txt"), "relative, as in the package");
    assert.equal(cut[1], whole.slice(0, Number(cut[2])));
    assert.equal(cut[4], whole.slice(Number(cut[3])));
  });
});

describe("invite_reply per request (R2)", () => {
  test("each request has its own count: invitations left from one do not use up the next one's", async () => {
    const h = await setup();
    await h.send("request A");
    await h.send("request B");
    for (let i = 0; i < 5; i++) await invite(h, "p", { target: ASTRA, message: `for A ${i}` });
    h.sessionOf("p").reply("A asked five");
    await h.sessions.idle();
    const b = h.read.activeTurn("p")!;
    assert.equal(b.guest, null, "B runs first: it was queued before the invitations");
    const first = await invite(h, "p", { target: FABLE, message: "for B" });
    assert.equal(first.inARow, 1);
    assert.equal(h.read.queueEntry(first.messageId)?.guest?.requestId, h.read.turnInput(b.id)?.id);
  });

  test("a message the user steered into the turn is the request its invitation answers: wave and source follow it", async () => {
    const h = await setup();
    await h.send("request A");
    const mention = modelMention("codex", "gpt");
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "steer-b",
      text: `also ${mention} build it`,
      steer: true,
    });
    await h.sessions.idle();
    assert.equal(h.read.item("steer-b")?.kind, "user_message", "joined the running turn");
    await invite(h, "p", { target: ASTRA, message: "hand the build to codex" });
    h.sessionOf("p").reply("asking Astra");
    await h.sessions.idle();
    assert.equal(h.read.latestRequest("p")?.id, "steer-b");
    const task = await h.delegate("p", { task: "build it", target: CODEX });
    const created = h.read.task(task.taskId)!;
    assert.deepEqual([created.waveId, created.source], ["steer-b", "user"]);
  });

  test("a turn its provider has not started made no call: an invitation then is refused", async () => {
    const h = await setup();
    const start = deferred();
    await h.send("first");
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    h.claude.options.startTurnGate = () => start.promise;
    h.run({ type: "thread.sendMessage", threadId: "p", messageId: "next", text: "next" });
    assert.equal(h.read.activeTurn("p")?.status, "pending");
    await assert.rejects(invite(h, "p", { target: ASTRA, message: "late call" }), /only from a turn that is running/);
    start.resolve();
    await h.sessions.idle();
  });
});

describe("invite_reply steered into a guest turn (R3-1)", () => {
  test("a user message steered into an invited guest starts a new invitation count, wave, and source", async () => {
    const h = await setup();
    await h.send("request A");
    const reqA = h.read.latestRequest("p")!.id;
    // Queue request C before A's invitations so C runs in between A and Astra's guest turn.
    await h.send("request C");
    for (let i = 0; i < 5; i++) await invite(h, "p", { target: ASTRA, message: `for A ${i}` });
    h.sessionOf("p").reply("A invited five");
    await h.sessions.idle();
    // Request C runs first.
    h.sessionOf("p").reply("C done");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p")?.guest?.invitedBy, "agent");
    // Before any steer into G, G still belongs to A (not C) and hits A's 5-invitation limit.
    assert.equal(h.read.latestRequest("p")?.id, reqA);
    await assert.rejects(invite(h, "p", { target: FABLE, message: "still A" }), /5 invited replies for this request/);

    const guestModel = h.read.activeTurn("p")!.model;
    // User steers request B directly into the running Astra guest turn.
    const mention = modelMention("codex", "gpt");
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "steer-guest-b",
      text: `pivot: ${mention} ship it`,
      modelOverride: guestModel,
      steer: true,
    });
    await h.sessions.idle();
    assert.equal(h.read.item("steer-guest-b")?.kind, "user_message", "steer joined the running guest turn");
    assert.equal(h.read.latestRequest("p")?.id, "steer-guest-b");

    // Subsequent invitation counts against B (not A), and relayed guest inherits B.
    const next = await invite(h, "p", { target: FABLE, message: "review B" });
    assert.equal(next.inARow, 1);
    assert.equal(h.read.queueEntry(next.messageId)?.guest?.requestId, "steer-guest-b");

    // Subsequent delegation joins B's wave and picks up B's @model source.
    const task = await h.delegate("p", { task: "ship it", target: CODEX });
    const created = h.read.task(task.taskId)!;
    assert.deepEqual([created.waveId, created.source], ["steer-guest-b", "user"]);

    // Steering a second message B2 into the same guest turn supersedes B1.
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "steer-guest-b2",
      text: "follow-up B2 without mention",
      modelOverride: guestModel,
      steer: true,
    });
    await h.sessions.idle();
    const next2 = await invite(h, "p", { target: FABLE, message: "review B2" });
    assert.equal(next2.inARow, 1);
    assert.equal(h.read.queueEntry(next2.messageId)?.guest?.requestId, "steer-guest-b2");
    const task2 = await h.delegate("p", { task: "second task", target: CODEX });
    const created2 = h.read.task(task2.taskId)!;
    assert.deepEqual([created2.waveId, created2.source], ["steer-guest-b2", "agent"]);
  });
});

const refused = (code: string) => (error: unknown) =>
  error instanceof Error && "code" in error && (error as { code: string }).code === code;

describe("child conversations of the user's (v0.2 M3)", () => {
  type Harness = Awaited<ReturnType<typeof setup>>;
  const createChild = (h: Harness, threadId: string, parentThreadId: string, contextMode?: "empty" | "with_summary") =>
    h.run({
      type: "thread.create",
      threadId,
      projectId: null,
      title: "",
      model: TEST_MODEL,
      permissionMode: "auto",
      parentThreadId,
      ...(contextMode ? { contextMode } : {}),
    });

  test("a child conversation keeps its parent's depth: it still delegates two levels, and no third", async () => {
    const h = await setup();
    await h.send("start");
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    createChild(h, "s", "p");
    const s = h.read.thread("s")!;
    assert.deepEqual(
      [s.parentThreadId, s.rootThreadId, s.depth, s.origin, s.parentSummaryThrough],
      ["p", "p", 0, "user", null],
    );
    await h.send("go", "s");
    assert.ok(h.tools.list("s").some((t) => t.name === "delegate_task"));
    const first = await h.delegate("s", { task: "a", target: CODEX });
    const second = await h.delegate(first.childThreadId, { task: "b", target: CODEX });
    assert.deepEqual([h.read.thread(first.childThreadId)?.depth, h.read.thread(second.childThreadId)?.depth], [1, 2]);
    await assert.rejects(
      h.tools.call(second.childThreadId, "delegate_task", { task: "c", target: CODEX }),
      (error: unknown) => error instanceof ToolError && /cannot delegate/.test(error.message),
    );
    assert.throws(
      () =>
        h.run({
          type: "task.delegate",
          taskId: "t3",
          threadId: second.childThreadId,
          childThreadId: "c3",
          title: "c",
          task: "c",
          summary: null,
          contextMode: "task_only",
          target: { ...TEST_MODEL, ...CODEX },
          permissionMode: "auto",
          projectId: null,
          needsApproval: false,
        }),
      refused("depth_exceeded"),
    );
  });

  test("under a parent that is gone or archived, no child conversation is made", async () => {
    const h = await setup();
    assert.throws(() => createChild(h, "s", "missing"), refused("parent_not_found"));
    h.run({ type: "thread.archive", threadId: "p", includeChildren: false });
    assert.throws(() => createChild(h, "s", "p"), refused("parent_archived"));
    assert.equal(h.read.thread("s"), undefined);
  });

  test("with its parent's summary, the first turn takes the parent's records so far, once", async () => {
    const h = await setup();
    await h.send("remember PELICAN");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    createChild(h, "s", "p", "with_summary");
    assert.deepEqual([h.read.thread("s")?.parentSummaryAfter, h.read.thread("s")?.parentSummaryThrough], [0, 2]);
    // Said in the parent after the child was made: not in its summary.
    await h.send("and LATER");
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();

    await h.send("what did they say?", "s");
    const session = h.sessionOf("s");
    const first = session.turns[0]!;
    assert.equal(first.text, "what did they say?");
    const records = first.handoff?.records.map((r) => r.text) ?? [];
    assert.deepEqual(records, ["[r1] user: remember PELICAN", "[r2] reply (claude/fake-model): noted"]);
    assert.match(first.handoff!.header, /parent conversation/);
    assert.match(first.handoff!.header, /threadId "p"/);
    const turn = h.read.activeTurn("s")!;
    assert.deepEqual(
      { fromParent: turn.handoff?.fromParent, after: turn.handoff?.after, through: turn.handoff?.through },
      { fromParent: true, after: 0, through: 0 },
    );
    session.reply("they said PELICAN");
    await h.sessions.idle();
    await h.send("thanks", "s");
    assert.equal(session.turns[1]?.handoff, undefined, "never packed again");
  });

  test("the summary is the parent's context as it was: nothing from before its /clear", async () => {
    const h = await setup();
    await h.send("OLD secret");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    h.run({ type: "thread.clearContext", threadId: "p" });
    createChild(h, "cleared-pending", "p", "with_summary");
    assert.equal(h.read.thread("cleared-pending")?.parentSummaryThrough, null, "a /clear still pending leaves none");
    await h.send("NEW secret");
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    createChild(h, "s", "p", "with_summary");
    await h.send("go", "s");
    const records = h.sessionOf("s").turns[0]!.handoff!.records.map((r) => r.text);
    assert.deepEqual(records, ["[r3] user: NEW secret", "[r4] reply (claude/fake-model): ok"]);
  });

  test("a child that clears its context before the summary went never gets it", async () => {
    const h = await setup();
    await h.send("remember PELICAN");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    createChild(h, "s", "p", "with_summary");
    h.run({ type: "thread.clearContext", threadId: "s" });
    assert.deepEqual([h.read.thread("s")?.parentSummaryAfter, h.read.thread("s")?.parentSummaryThrough], [null, null]);
    await h.send("hi", "s");
    h.sessionOf("s").reply("hello");
    await h.sessions.idle();
    await h.send("again", "s");
    assert.ok(h.sessionOf("s").turns.every((t) => t.handoff === undefined));
  });

  test("a first turn that cannot carry a package (a slash command) leaves the summary for the next one", async () => {
    const h = await setup();
    h.claude.options.inlineHandoff = true;
    await h.send("remember PELICAN");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    createChild(h, "s", "p", "with_summary");
    await h.send("/compact", "s");
    const session = h.sessionOf("s");
    assert.equal(session.turns[0]?.handoff, undefined);
    session.reply("compacted");
    await h.sessions.idle();
    await h.send("what did they say?", "s");
    assert.match(session.turns[1]!.handoff!.records.map((r) => r.text).join("\n"), /PELICAN/);
  });

  test("after a first turn that failed to start, the summary goes with what the conversation missed of its own", async () => {
    const h = await setup();
    await h.send("remember PELICAN");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    createChild(h, "s", "p", "with_summary");
    h.claude.options.openError = new Error("provider down");
    await h.send("first try", "s");
    assert.equal(h.read.activeTurn("s"), undefined, "the turn failed");
    delete h.claude.options.openError;
    await h.send("again", "s");
    const handoff = h.sessionOf("s").turns[0]!.handoff!;
    const text = handoff.records.map((r) => r.text).join("\n");
    assert.match(handoff.header, /parent conversation/);
    assert.match(text, /PELICAN/);
    assert.match(text, /earlier in this conversation/);
    assert.match(text, /first try/);
    assert.ok(text.indexOf("PELICAN") < text.indexOf("first try"), "the parent's records come first");
    const turn = h.read.activeTurn("s")!;
    assert.equal(turn.handoff?.fromParent, true);
    assert.ok((turn.handoff?.through ?? 0) > 0, "it covers the thread's own records too");
    h.sessionOf("s").reply("PELICAN");
    await h.sessions.idle();
    await h.send("thanks", "s");
    assert.equal(h.sessionOf("s").turns[1]?.handoff, undefined, "taken once");
  });

  test("put together with what the conversation missed of its own, the package stays within the turn's budget", async () => {
    const h = await setup();
    await h.send("记".repeat(1100));
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    createChild(h, "s", "p", "with_summary");
    h.claude.options.openError = new Error("provider down");
    await h.send("子".repeat(1100), "s");
    delete h.claude.options.openError;
    // A long message leaves the package its smallest budget, 2000 tokens.
    await h.send("长".repeat(14_500), "s");
    const handoff = h.sessionOf("s").turns[0]!.handoff!;
    const tokens = estimateTokens(renderHandoff(handoff));
    assert.ok(tokens <= 2_000, `${tokens} tokens`);
    assert.equal(h.read.activeTurn("s")?.handoff?.tokens, tokens, "the turn records what went");
    assert.equal(h.read.activeTurn("s")?.handoff?.fromParent, true, "with the summary");
    assert.match(handoff.records.map((r) => r.text).join("\n"), /earlier in this conversation/);
  });

  test("a summary whose start is not known (a child from before migration 18) is never sent", async () => {
    const h = await setup();
    await h.send("remember PELICAN");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    createChild(h, "s", "p", "with_summary");
    h.db.prepare("UPDATE threads SET parent_summary_after = NULL WHERE id = 's'").run();
    await h.send("hi", "s");
    assert.equal(h.sessionOf("s").turns[0]?.handoff, undefined);
  });

  test("blank, or from a parent with nothing said yet, a child starts with no package", async () => {
    const h = await setup();
    createChild(h, "empty-parent", "p", "with_summary");
    assert.equal(h.read.thread("empty-parent")?.parentSummaryThrough, null);
    await h.send("remember PELICAN");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    createChild(h, "blank", "p");
    await h.send("hi", "blank");
    assert.equal(h.sessionOf("blank").turns[0]?.handoff, undefined);
  });

  test("bringing a running delegation into the sidebar changes only promotedAt: it reports back as before", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    const before = h.read.task(taskId)!;
    const threadBefore = h.read.thread(childThreadId)!;
    t.mock.timers.tick(5);
    const ack = h.run({ type: "thread.setPromoted", threadId: childThreadId, promoted: true });
    assert.notEqual(ack.sequence, null);
    const promoted = h.read.thread(childThreadId)!;
    assert.ok(promoted.promotedAt !== null);
    // Nothing else of it changes: not `updatedAt` either, which idle archiving goes by.
    assert.deepEqual({ ...promoted, promotedAt: null }, threadBefore);
    assert.deepEqual(h.read.task(taskId), before);
    assert.equal(h.run({ type: "thread.setPromoted", threadId: childThreadId, promoted: true }).sequence, null);

    h.sessionOf(childThreadId).reply("RESULT");
    await h.sessions.idle();
    const task = h.read.task(taskId)!;
    assert.deepEqual(
      [task.status, task.requesterThreadId, task.generation, task.outerTaskId],
      ["completed", "p", 1, null],
    );
    assert.match(h.sessionOf("p").turns.at(-1)!.text, /RESULT/);

    h.run({ type: "thread.setPromoted", threadId: childThreadId, promoted: false });
    assert.equal(h.read.thread(childThreadId)?.promotedAt, null);
    assert.equal(h.run({ type: "thread.setPromoted", threadId: childThreadId, promoted: false }).sequence, null);
  });

  test("only delegated threads are brought in, and not while archived; taking one out always goes", async () => {
    const h = await setup();
    await h.send("start");
    const { childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    createChild(h, "s", "p");
    for (const threadId of ["p", "s"]) {
      assert.throws(
        () => h.run({ type: "thread.setPromoted", threadId, promoted: true }),
        refused("thread_not_delegated"),
      );
    }
    h.run({ type: "thread.setPromoted", threadId: childThreadId, promoted: true });
    h.run({ type: "thread.archive", threadId: childThreadId, includeChildren: false });
    h.run({ type: "thread.setPromoted", threadId: childThreadId, promoted: false });
    assert.throws(
      () => h.run({ type: "thread.setPromoted", threadId: childThreadId, promoted: true }),
      refused("thread_archived"),
    );
    assert.throws(
      () => h.run({ type: "thread.setPromoted", threadId: "missing", promoted: true }),
      refused("thread_not_found"),
    );
  });
});

/** A tool error starting with `code` (a refused command's code and message). */
const toolRefused = (code: string) => (error: unknown) => error instanceof ToolError && error.message.startsWith(code);

describe("report_to_parent (DESIGN §3)", () => {
  type Harness = Awaited<ReturnType<typeof setup>>;
  const createChild = (h: Harness, threadId: string, parentThreadId = "p") =>
    h.run({
      type: "thread.create",
      threadId,
      projectId: null,
      title: "Child",
      model: TEST_MODEL,
      permissionMode: "auto",
      parentThreadId,
    });
  const report = (h: Harness, threadId: string, args: object) =>
    h.tools.call(threadId, "report_to_parent", args) as Promise<{ status: string; parentThreadId: string | null }>;
  /** `p` idle after a first exchange, with the user's child conversation `s`. */
  const withChild = async () => {
    const h = await setup();
    await h.send("start");
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    createChild(h, "s");
    return h;
  };

  test("offered to child conversations only, never to a top-level one or a side chat, and when to call it", async () => {
    const h = await withChild();
    const names = (id: string) => h.tools.list(id).map((t) => t.name);
    assert.ok(!names("p").includes("report_to_parent"));
    assert.ok(names("s").includes("report_to_parent"));
    assert.ok(!h.tools.instructions(h.read.thread("p")!).includes("report_to_parent"));
    assert.match(h.tools.instructions(h.read.thread("s")!), /report_to_parent.*Never call it unless the user asks/);
    const anchor = {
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
      contextAfter: null,
    } as const;
    h.run({ type: "side.open", threadId: "side", ownerThreadId: "p", anchor });
    assert.ok(!names("side").includes("report_to_parent"));
    assert.throws(
      () => h.run({ type: "thread.reportToParent", threadId: "side", turnId: "t", message: "m" }),
      refused("report_refused"),
    );
    await assert.rejects(report(h, "p", { message: "m" }), /unknown tool report_to_parent/);
    const { childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    assert.ok(names(childThreadId).includes("report_to_parent"));
  });

  test("without a report, the user's turns in their child conversation wake no one (only a task's turns report back)", async () => {
    const h = await withChild();
    await h.send("a side question", "s");
    assert.deepEqual([h.read.activeTurn("s")?.requestedBy, h.read.activeTurn("s")?.taskId], ["user", null]);
    h.sessionOf("s").reply("an answer");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p"), undefined);
    assert.equal(h.read.queue("p").length, 0);
  });

  test("a held report names the identity change without attributing it to a user stop", async (t) => {
    const h = await withChild();
    await h.send("report progress", "s");
    t.mock.method(h.providers, "identityChangedSince", () => true);
    const result = await h.tools.call("s", "report_to_parent", { message: "done" });
    assert.ok(result && typeof result === "object" && "status" in result && "reason" in result && "next" in result);
    assert.equal(result.status, "held");
    assert.equal(result.reason, "provider_changed");
    assert.match(String(result.next), /user resumes/i);
    assert.doesNotMatch(String(result.next), /they stopped/i);
    assert.equal(h.read.activeTurn("p"), undefined);
  });

  test("a report from the user's child starts the idle parent, naming the child for thread_read", async () => {
    const h = await withChild();
    await h.send("look into it, then send the parent what you found", "s");
    const result = await report(h, "s", { message: "FOUND: the cache key misses the locale", summary: "Cache bug" });
    await h.sessions.idle();
    assert.deepEqual([result.status, result.parentThreadId], ["started", "p"]);
    const turn = h.read.activeTurn("p")!;
    assert.deepEqual([turn.requestedBy, turn.taskId], ["system", null]);
    const text = h.sessionOf("p").turns.at(-1)!.text;
    assert.ok(text.startsWith(`${PARENT_REPORT_PREFIX}s ("`), text);
    assert.match(text, /claude\/fake-model/);
    assert.match(text, /Summary: Cache bug\nReport:\nFOUND: the cache key misses the locale\n/);
    assert.match(text, /thread_read with threadId "s"/);
    const message = h.read.item(reportMessageId(h.read.activeTurn("s")!.id));
    assert.deepEqual(message?.kind === "user_message" ? [message.threadId, message.origin, message.references] : null, [
      "p",
      "system",
      ["s"],
    ]);
    // The child's own turn goes on: the user sees its answer there.
    assert.equal(h.read.activeTurn("s")?.requestedBy, "user");
  });

  test("a report waits behind the parent's running turn, never steered in, ahead of the user's queued messages", async () => {
    const h = await withChild();
    await h.send("busy");
    h.run({ type: "thread.sendMessage", threadId: "p", messageId: "later", text: "after that" });
    const running = h.read.activeTurn("p")!.id;
    await h.send("report it", "s");
    assert.equal((await report(h, "s", { message: "REPORT" })).status, "queued");
    assert.equal(h.read.activeTurn("p")?.id, running, "not interrupted");
    assert.deepEqual(
      h.read.queue("p").map((e) => [e.origin, e.steering, e.pausedAt]),
      [
        ["system", false, null],
        ["user", false, null],
      ],
    );
    h.sessionOf("p").reply("done");
    await h.sessions.idle();
    assert.match(h.sessionOf("p").turns.at(-1)!.text, /REPORT/);
  });

  test("a parent queue the user's stop holds keeps the report held with it until they resume", async () => {
    const h = await withChild();
    await h.send("busy");
    h.run({ type: "thread.sendMessage", threadId: "p", messageId: "later", text: "after that" });
    h.run({ type: "turn.interrupt", threadId: "p", turnId: h.read.activeTurn("p")!.id });
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p"), undefined);
    await h.send("report it", "s");
    const result = await report(h, "s", { message: "REPORT" });
    await h.sessions.idle();
    assert.equal(result.status, "held");
    assert.equal(h.read.activeTurn("p"), undefined, "the stopped parent is not started");
    assert.deepEqual(
      h.read.queue("p").map((e) => [e.origin, e.pauseReason]),
      [
        ["system", "stopped"],
        ["user", "stopped"],
      ],
    );
    h.run({ type: "queue.resume", threadId: "p" });
    await h.sessions.idle();
    assert.match(h.sessionOf("p").turns.at(-1)!.text, /REPORT/);
  });

  test("a delegated child reports to its requester: the task takes the summary, and that is the one message", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("first result");
    await h.sessions.idle();
    h.sessionOf("p").reply("reported");
    await h.sessions.idle();
    const before = h.sessionOf("p").turns.length;
    await h.send("change it, then tell the parent", childThreadId);
    await report(h, childThreadId, { message: "CHANGED: now uses the new API", summary: "Switched to the new API" });
    await h.sessions.idle();
    const task = h.read.task(taskId)!;
    assert.deepEqual([task.status, task.summary], ["completed", "Switched to the new API"]);
    const turns = h.sessionOf("p").turns.slice(before);
    assert.equal(turns.length, 1, "one message, no wake-up besides");
    assert.match(turns[0]!.text, new RegExp(`task ${taskId} \\("work"\\) that you delegated`));
    assert.match(turns[0]!.text, /CHANGED: now uses the new API/);
    h.sessionOf(childThreadId).reply("sent");
    h.sessionOf("p").reply("noted");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("p"), undefined, "the child's own turn ending wakes no one");
    assert.equal(h.read.queue("p").length, 0);

    // No summary: the report, cut, is the task's.
    await h.send("again", childThreadId);
    await report(h, childThreadId, { message: "x".repeat(3000) });
    assert.equal(h.read.task(taskId)!.summary, `${"x".repeat(1999)}…`);
  });

  test("refused from a delegated task's turn, which reports back by itself, and from a wake-up", async () => {
    const h = await setup();
    await h.send("start");
    const { childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    await assert.rejects(report(h, childThreadId, { message: "m" }), toolRefused("report_refused: this turn works on"));
    assert.equal(h.read.queue("p").length, 0);

    // The user's child woken by its own delegation: Suco started that turn, not the user.
    createChild(h, "s");
    await h.send("delegate it", "s");
    const inner = await h.delegate("s", { task: "inner", target: CODEX });
    h.sessionOf("s").reply("delegated");
    h.sessionOf(inner.childThreadId).reply("inner result");
    await h.sessions.idle();
    assert.equal(h.read.activeTurn("s")?.requestedBy, "system");
    await assert.rejects(report(h, "s", { message: "m" }), toolRefused("report_refused: only a turn the user started"));
  });

  test("one report per turn: a retry with the same clientRequestId is that report, any other call is refused", async () => {
    const h = await withChild();
    await h.send("busy");
    await h.send("report it", "s");
    await report(h, "s", { message: "ONE", clientRequestId: "r1" });
    assert.equal((await report(h, "s", { message: "ONE", clientRequestId: "r1" })).status, "queued");
    await assert.rejects(
      report(h, "s", { message: "TWO", clientRequestId: "r2" }),
      toolRefused("already_reported_in_turn"),
    );
    await assert.rejects(report(h, "s", { message: "TWO" }), toolRefused("already_reported_in_turn"));
    assert.equal(h.read.queue("p").filter((e) => e.origin === "system").length, 1);

    // The next turn of the user's may report again.
    h.sessionOf("s").reply("sent");
    await h.sessions.idle();
    await h.send("and this too", "s");
    await report(h, "s", { message: "THREE", clientRequestId: "r1" });
    assert.equal(h.read.queue("p").filter((e) => e.origin === "system").length, 2);
  });

  test("refused before the turn's provider started it: a call then is another turn's, come in late", async () => {
    const h = await withChild();
    h.run({ type: "thread.sendMessage", threadId: "s", messageId: "q", text: "go" });
    const pending = h.read.activeTurn("s")!;
    assert.equal(pending.status, "pending");
    assert.throws(
      () => h.run({ type: "thread.reportToParent", threadId: "s", turnId: pending.id, message: "late" }),
      refused("report_refused"),
    );
    await h.sessions.idle();
    assert.equal(h.read.queue("p").length, 0);
  });

  test("a retry once the idle parent took the report names that parent and says it started", async () => {
    const h = await withChild();
    await h.send("report it", "s");
    const first = await report(h, "s", { message: "ONE", clientRequestId: "r1" });
    await h.sessions.idle();
    const again = await report(h, "s", { message: "ONE", clientRequestId: "r1" });
    assert.deepEqual(
      [first, again].map((r) => [r.status, r.parentThreadId]),
      [
        ["started", "p"],
        ["started", "p"],
      ],
    );
  });

  test("task_status still reads the reply a sync from before reports named (queued when Suco was updated)", async () => {
    const h = await setup();
    await h.send("start");
    const { taskId, childThreadId } = await h.delegate("p", { task: "work", target: CODEX });
    h.sessionOf("p").reply("ok");
    h.sessionOf(childThreadId).reply("first");
    await h.sessions.idle();
    h.sessionOf("p").reply("reported");
    await h.sessions.idle();
    await h.send("change it", childThreadId);
    h.sessionOf(childThreadId).reply("SYNCED REPLY");
    await h.sessions.idle();
    const replyId = h.read.latestReply(childThreadId)!.itemId;
    const status = (await h.tools.call("p", "task_status", { taskId, replyId })) as { result: string };
    assert.equal(status.result, "SYNCED REPLY");
    const own = h.read.latestReply("p")!.itemId;
    await assert.rejects(h.tools.call("p", "task_status", { taskId, replyId: own }), /is not one of task/);
  });

  test("refused when the parent was archived or deleted since, saying which", async () => {
    const h = await withChild();
    h.run({ type: "thread.archive", threadId: "p", includeChildren: false });
    await h.send("report it", "s");
    await assert.rejects(report(h, "s", { message: "m" }), toolRefused("parent_archived"));
    h.sessionOf("s").reply("cannot");
    await h.sessions.idle();
    // Archived on its own, the child stays when its parent goes.
    h.run({ type: "thread.archive", threadId: "s", includeChildren: false });
    const scope = { type: "thread.delete", threadId: "p" } as const;
    h.run({
      ...scope,
      confirmed: { digest: deletionDigest(deletionTargets(h.read, scope)), restartInterrupting: null },
    });
    h.run({ type: "thread.unarchive", threadId: "s" });
    await h.send("report it", "s");
    await assert.rejects(report(h, "s", { message: "m" }), toolRefused("parent_not_found"));
  });

  test("tool examples reflect registered providers without hardcoding codex models", async () => {
    const db = openDatabase(":memory:");
    const orchestrator = new Orchestrator(db);
    const gemini = new FakeAdapter({
      provider: "gemini",
      displayName: "Gemini",
      discovery: {
        models: [
          {
            id: "gemini-4-flash",
            label: "Gemini 4 Flash",
            efforts: ["low", "high"],
            defaultEffort: "low",
            speeds: [],
            isDefault: true,
          },
        ],
        commands: [],
        plugins: [],
      },
    });
    const providers = new ProviderRegistry([gemini], { log: () => {}, quotaIntervalMs: 0 });
    await providers.refresh("gemini");
    const tools = new SucoTools({ orchestrator, providers, log: () => {} });
    orchestrator.dispatch({
      commandId: "c1",
      command: {
        type: "thread.create",
        threadId: "t-gem",
        projectId: null,
        title: "",
        model: { provider: "gemini", model: "gemini-4-flash", effort: null, speed: null, ultracode: false },
        permissionMode: "auto",
      },
    });
    const listed = tools.list("t-gem");
    const delegateTool = listed.find((t) => t.name === "delegate_task")!;
    const inviteTool = listed.find((t) => t.name === "invite_reply")!;
    assert.ok(delegateTool.description.includes('"provider":"gemini"'));
    assert.ok(delegateTool.description.includes('"model":"gemini-4-flash"'));
    assert.ok(!delegateTool.description.includes("codex") && !delegateTool.description.includes("gpt-"));
    assert.ok(inviteTool.description.includes('"provider":"gemini"'));
    assert.ok(!inviteTool.description.includes("codex") && !inviteTool.description.includes("gpt-"));
    await assert.rejects(
      tools.call("t-gem", "delegate_task", { bad: true }),
      (error: unknown) =>
        error instanceof ToolError && error.message.includes('"provider":"gemini"') && !error.message.includes("codex"),
    );
    db.close();
  });

  test("capabilities, delegate_task, invite_reply, task_followup, and task_status report accurate effort and effortSource without mutating ModelSelection.effort", async () => {
    const db = openDatabase(":memory:");
    const scratchRoot = makeTempDir("suco-delegation-effort-");
    const orchestrator = new Orchestrator(db, { scratchRoot });
    const claude = new FakeAdapter({
      provider: "claude",
      discovery: {
        models: [
          {
            id: "default",
            label: "Opus 5.5",
            efforts: ["low", "medium", "high", "max"],
            defaultEffort: null,
            speeds: [],
            isDefault: true,
            resolvedModel: "claude-opus-5-5",
          },
        ],
        commands: [],
        plugins: null,
      },
    });
    const antigravity = new FakeAdapter({
      provider: "antigravity",
      discovery: {
        models: [
          {
            id: "gemini-4-hydrogen",
            label: "Gemini 4 Hydrogen",
            efforts: ["low", "medium", "high", "xhigh"],
            defaultEffort: null,
            speeds: [],
            isDefault: true,
          },
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            efforts: ["low", "medium", "high", "xhigh"],
            defaultEffort: null,
            speeds: [],
            isDefault: false,
          },
        ],
        commands: [],
        plugins: null,
      },
    });
    const providers = new ProviderRegistry([claude, antigravity], { log: () => {}, quotaIntervalMs: 0 });
    await providers.refresh("claude");
    await providers.refresh("antigravity");
    let n = 0;
    const tools = new SucoTools({
      orchestrator,
      providers,
      log: () => {},
      newId: () => `ef${++n}`,
      cwdOf: (thread) => threadCwd(orchestrator.readModel, thread),
    });
    const sessions = new SessionManager({
      orchestrator,
      providers,
      log: () => {},
      sucoServer: (thread, guest) => ({
        url: "http://suco",
        token: tools.tokenFor(thread.id),
        instructions: tools.instructions(thread, guest),
      }),
    });
    sessions.start();
    cleanups.push(async () => {
      await sessions.stop();
      db.close();
      rmSync(scratchRoot, { recursive: true, force: true });
    });
    let c = 0;
    const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++c}`, command });
    run({
      type: "thread.create",
      threadId: "p",
      projectId: null,
      title: "",
      model: { provider: "claude", model: "default", effort: null, speed: null, ultracode: false },
      permissionMode: "auto",
    });

    // 1. capabilities reflects known_default before overrides and override_provider after override.
    const caps1 = (await tools.call("p", "capabilities", {})) as {
      providers: Array<{
        provider: string;
        models: Array<{
          id: string;
          defaultEffort: string | null;
          defaultEffortSource: string | null;
          effectiveEffort: string | null;
          effectiveEffortSource: string;
        }>;
      }>;
    };
    const agCaps1 = caps1.providers.find((p) => p.provider === "antigravity")!.models[0]!;
    assert.deepEqual(
      {
        defaultEffort: agCaps1.defaultEffort,
        defaultEffortSource: agCaps1.defaultEffortSource,
        effectiveEffort: agCaps1.effectiveEffort,
        effectiveEffortSource: agCaps1.effectiveEffortSource,
      },
      {
        defaultEffort: "medium",
        defaultEffortSource: "known_default",
        effectiveEffort: "medium",
        effectiveEffortSource: "known_default",
      },
    );

    run({ type: "settings.update", patch: { effortOverrides: { antigravity: "high" } } });
    const caps2 = (await tools.call("p", "capabilities", {})) as typeof caps1;
    const agCaps2 = caps2.providers.find((p) => p.provider === "antigravity")!.models[0]!;
    assert.equal(agCaps2.defaultEffort, "medium");
    assert.equal(agCaps2.defaultEffortSource, "known_default");
    assert.equal(agCaps2.effectiveEffort, "high");
    assert.equal(agCaps2.effectiveEffortSource, "override_provider");

    // 2. delegate_task omits effort -> ModelSelection.effort stays null, while runtime applies override_provider "high".
    run({ type: "thread.sendMessage", threadId: "p", messageId: "m1", text: "delegate it" });
    await sessions.idle();
    const created = (await tools.call("p", "delegate_task", {
      task: "Inspect files",
      target: { provider: "antigravity", model: "gemini-4-hydrogen" },
    })) as { taskId: string; childThreadId: string; effort: string | null; effortSource: string };
    await sessions.idle();
    assert.equal(created.effort, "high");
    assert.equal(created.effortSource, "override_provider");
    assert.equal(orchestrator.readModel.task(created.taskId)?.target.effort, null, "keeps request semantics");
    assert.equal(orchestrator.readModel.thread(created.childThreadId)?.model.effort, null);

    // Running status reads matching active turn's model and appliedEffort.
    const runningStatus = (await tools.call("p", "task_status", { taskId: created.taskId })) as {
      model: string;
      effort: string | null;
      effortSource: string;
    };
    assert.equal(runningStatus.model, "antigravity/gemini-4-hydrogen");
    assert.equal(runningStatus.effort, "high");
    assert.equal(runningStatus.effortSource, "override_provider");

    // Complete generation 1, grab its reply item id, then change child model to explicit "low" and follow up.
    const childSession = antigravity.sessions.find((s) => s.input.threadId === created.childThreadId)!;
    assert.equal(childSession.selection.effort, "high");
    childSession.reply("gen1 findings");
    await sessions.idle();
    const settledTask = orchestrator.readModel.task(created.taskId)!;
    const gen1TurnId = settledTask.resultTurnId!;
    assert.equal(settledTask.resultAppliedEffort, "high", "R1-6: settled task projects resultAppliedEffort");
    assert.equal(settledTask.resultEffortSource, "override_provider", "R1-6: settled task projects resultEffortSource");
    const gen1ReplyId = orchestrator.readModel.turnAssistantReplies(gen1TurnId).at(-1)!.id;

    // Even after settings change, finished gen 1 status still reports what actually ran ("high", "override_provider").
    run({ type: "settings.update", patch: { effortOverrides: { antigravity: null } } });
    const doneStatus = (await tools.call("p", "task_status", { taskId: created.taskId })) as {
      model: string;
      effort: string | null;
      effortSource: string;
    };
    assert.equal(doneStatus.model, "antigravity/gemini-4-hydrogen");
    assert.equal(doneStatus.effort, "high");
    assert.equal(doneStatus.effortSource, "override_provider");

    // R1-6: A legacy completed turn without effortSource is NEVER rewritten retroactively by later effortOverrides.
    db.prepare("UPDATE turns SET applied_effort = NULL, effort_source = NULL WHERE id = ?").run(gen1TurnId);
    run({ type: "settings.update", patch: { effortOverrides: { antigravity: "low" } } });
    const legacyDoneStatus = (await tools.call("p", "task_status", { taskId: created.taskId })) as {
      model: string;
      effort: string | null;
      effortSource: string;
    };
    assert.equal(legacyDoneStatus.model, "antigravity/gemini-4-hydrogen");
    assert.equal(legacyDoneStatus.effort, null);
    assert.equal(legacyDoneStatus.effortSource, "unspecified");
    // Restore recorded columns so subsequent historical replyId check verifies gen1's recorded effort.
    db.prepare("UPDATE turns SET applied_effort = 'high', effort_source = 'override_provider' WHERE id = ?").run(
      gen1TurnId,
    );
    run({ type: "settings.update", patch: { effortOverrides: { antigravity: null } } });

    // Child switches to Neon with explicit low: settled gen1 status keeps Hydrogen before follow-up, follow-up reports
    // Neon + explicit low while running and after completion, and historical replyId still reports gen1's Hydrogen + high.
    run({
      type: "thread.setModel",
      threadId: created.childThreadId,
      model: { provider: "antigravity", model: "gemini-4-neon", effort: "low", speed: null, ultracode: false },
    });
    const preFollowupStatus = (await tools.call("p", "task_status", { taskId: created.taskId })) as {
      model: string;
      effort: string | null;
      effortSource: string;
    };
    assert.equal(preFollowupStatus.model, "antigravity/gemini-4-hydrogen");
    assert.equal(preFollowupStatus.effort, "high");
    assert.equal(preFollowupStatus.effortSource, "override_provider");

    const followup = (await tools.call("p", "task_followup", {
      taskId: created.taskId,
      message: "Double check",
    })) as { effort: string | null; effortSource: string };
    await sessions.idle();
    assert.equal(followup.effort, "low");
    assert.equal(followup.effortSource, "explicit");

    const runningGen2Status = (await tools.call("p", "task_status", { taskId: created.taskId })) as {
      model: string;
      effort: string | null;
      effortSource: string;
    };
    assert.equal(runningGen2Status.model, "antigravity/gemini-4-neon");
    assert.equal(runningGen2Status.effort, "low");
    assert.equal(runningGen2Status.effortSource, "explicit");

    // Complete generation 2 on Neon ("low"): task projects resultModel="gemini-4-neon" alongside resultAppliedEffort="low" (R1-7).
    const gen2Session = antigravity.sessions.findLast((s) => s.input.threadId === created.childThreadId)!;
    gen2Session.reply("gen2 neon findings");
    await sessions.idle();
    const settledGen2 = orchestrator.readModel.task(created.taskId)!;
    assert.equal(settledGen2.target.model, "gemini-4-hydrogen");
    assert.equal(settledGen2.target.effort, null);
    assert.equal(settledGen2.resultModel?.model, "gemini-4-neon");
    assert.equal(settledGen2.resultAppliedEffort, "low");
    assert.equal(settledGen2.resultEffortSource, "explicit");

    const doneGen2Status = (await tools.call("p", "task_status", { taskId: created.taskId })) as {
      model: string;
      effort: string | null;
      effortSource: string;
      result: string;
    };
    assert.equal(doneGen2Status.result, "gen2 neon findings");
    assert.equal(doneGen2Status.model, "antigravity/gemini-4-neon");
    assert.equal(doneGen2Status.effort, "low");
    assert.equal(doneGen2Status.effortSource, "explicit");

    const historicalStatus = (await tools.call("p", "task_status", {
      taskId: created.taskId,
      replyId: gen1ReplyId,
    })) as { model: string; effort: string | null; effortSource: string; result: string };
    assert.equal(historicalStatus.result, "gen1 findings");
    assert.equal(historicalStatus.model, "antigravity/gemini-4-hydrogen");
    assert.equal(historicalStatus.effort, "high");
    assert.equal(historicalStatus.effortSource, "override_provider");

    // 3. invite_reply echoes expected effort for queued guest turn.
    const invited = (await tools.call("p", "invite_reply", {
      target: { provider: "antigravity", model: "gemini-4-neon" },
      message: "Quick opinion?",
    })) as { effort: string | null; effortSource: string; status: string };
    assert.equal(invited.status, "queued");
    assert.equal(invited.effort, "medium");
    assert.equal(invited.effortSource, "known_default");
  });
});

async function pair(mode: PermissionMode = "auto") {
  const h = await setup();
  h.run({
    type: "thread.create",
    threadId: "b",
    projectId: null,
    title: "Design",
    model: TEST_MODEL,
    permissionMode: mode,
  });
  const select = async () => {
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "select",
      text: "Read 「Design」" + threadReference("b"),
      sessionIds: ["b"],
    });
    await h.sessions.idle();
  };
  const send = (hold = false) =>
    h.tools.call("p", "thread_send", {
      threadId: "b",
      message: "question",
      mode: hold ? "hold" : "auto",
    }) as Promise<{ messageId: string; status: string }>;
  return { ...h, select, post: send };
}

describe("communication between independent sessions", () => {
  test("thread_send delivers one exact revision on release; reply images are readable on demand only", async () => {
    const h = await pair();
    await h.select();
    const resources = h.orchestrator.resources;
    const first = (await h.tools.call("p", "publish_artifact", { title: "Plan", content: "version one" })) as {
      ref: string;
    };
    const firstResolved = resources.assets.resolve(first.ref, { threadId: "p" });
    assert.equal(firstResolved.kind, "resolved");
    assert.equal(firstResolved.ref.kind, "artifact_revision");
    const firstArtifactId = firstResolved.ref.artifactId;
    const firstRevisionId = firstResolved.ref.revisionId;
    const original = {
      threadId: "b",
      message: `[plan](${first.ref}) and [same][ref]\n\n[ref]: ${first.ref}`,
      mode: "hold",
    };
    const { messageId } = (await h.tools.call("p", "thread_send", original)) as { messageId: string };
    const next = (await h.tools.call("p", "revise_artifact", {
      base: first.ref,
      content: "not shared",
    })) as {
      ref: string;
      previousRef: string;
    };
    assert.equal(next.previousRef, first.ref);
    await h.tools.call("p", "thread_send", original);
    assert.equal(h.read.queueEntry(messageId)?.resources.length, 1);
    assert.deepEqual(resources.pinnedRevisionIds("b", firstArtifactId), []);
    assert.deepEqual(resources.listAccessiblePage("b", 10, 0).items, []);
    assert.deepEqual(resources.assets.resolve(first.ref, { threadId: "b" }), {
      kind: "error",
      reason: "outside_scope",
    });
    h.run({
      type: "queue.resume",
      threadId: "b",
      entryIds: [messageId],
      releaseMessageId: messageId,
      expectedPermissionMode: "auto",
    });
    await h.sessions.idle();
    assert.deepEqual(h.sessionOf("b").turns[0]!.attachments, []);
    const listed = (await h.tools.call("b", "read_artifact", {})) as { artifacts: { ref: string; headRef: string }[] };
    assert.deepEqual(
      listed.artifacts.map((a) => a.ref),
      [first.ref],
    );
    const plan = (await h.tools.call("b", "read_artifact", { ref: first.ref })) as {
      content: string;
      canRevise: boolean;
      headRef: string;
    };
    assert.equal(plan.content, "version one");
    assert.equal(plan.canRevise, false);
    assert.equal(plan.headRef, first.ref);
    await assert.rejects(h.tools.call("b", "revise_artifact", { base: first.ref, content: "changed" }), ToolError);
    await assert.rejects(h.tools.call("b", "read_artifact", { ref: next.ref }), /not accessible/);
    assert.deepEqual(resources.assets.resolve(next.ref, { threadId: "b" }), { kind: "error", reason: "outside_scope" });

    const owner = { threadId: "b", turnId: h.read.activeTurn("b")!.id };
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
      "hex",
    );
    const image = resources.saveImageSync(owner, "proof", png);
    const other = resources.saveImageSync(owner, "unshared", png);
    assert.ok(image && other);
    const imageRef = resources.formatShortRef(image)!;
    const otherRef = resources.formatShortRef(other)!;
    const message = `![proof](${imageRef})\n\n> ![private](${otherRef})\n\n[original](${first.ref})`;
    const reply = (await h.tools.call("b", "thread_send", { replyTo: messageId, message })) as { messageId: string };
    assert.deepEqual(h.read.queueEntry(reply.messageId)?.resources, [image]);
    await assert.rejects(h.tools.call("p", "view_resource", { uri: imageRef }), /Image unavailable/);
    h.sessionOf("p").reply("waiting");
    await h.sessions.idle();
    assert.deepEqual(h.sessionOf("p").turns.at(-1)!.attachments, []);
    const inputs = (await h.tools.call("p", "turn_assets", {})) as { inputs: { ref?: string; uri: string }[] };
    assert.deepEqual(
      inputs.inputs.map((a) => a.uri),
      [imageRef],
    );
    const viewed = (await h.tools.call("p", "view_resource", { uri: imageRef })) as { content: { type: string }[] };
    assert.equal(viewed.content[0]?.type, "image");
    await assert.rejects(h.tools.call("p", "view_resource", { uri: otherRef }), /Image unavailable/);
    const answerTurn = h.read.activeTurn("p")!.id;
    h.sessionOf("p").reply(`![proof](${imageRef})`);
    await h.sessions.idle();
    const answer = h.read
      .history("p", null, 10)
      .items.find((i) => i.kind === "assistant_message" && i.turnId === answerTurn);
    assert.ok(answer?.kind === "assistant_message");
    assert.deepEqual(answer.resources, [image]);
    assert.deepEqual(
      resources
        .listAccessiblePage("p", 10, 0)
        .items.map((x) => x.artifact.id)
        .toSorted(),
      [firstArtifactId, image.artifactId].toSorted(),
    );
    // Default `read_artifact` list omits tool captures while explicit read inspects them as non-revisable,
    // and referencing a delivered capture in the receiving assistant message never promotes it to `outputs`.
    const recvList = (await h.tools.call("p", "read_artifact", {})) as { artifacts: { ref: string }[] };
    assert.deepEqual(
      recvList.artifacts.map((a) => a.ref),
      [next.ref],
    );
    const recvCaptureDetail = (await h.tools.call("p", "read_artifact", { ref: imageRef })) as {
      role: string;
      canRevise: boolean;
    };
    assert.equal(recvCaptureDetail.role, "capture");
    assert.equal(recvCaptureDetail.canRevise, false);
    assert.equal(
      resources.outputs("p").some((row) => row.ref.artifactId === image.artifactId),
      false,
    );
    const replay = openDatabase(":memory:");
    try {
      const catalog = new ResourceCatalog(replay, resources.environmentId);
      transaction(replay, () => {
        for (const event of h.orchestrator.events.readAfter(0, 1000)) {
          project(replay, event);
          if (event.type === "queue.added" && event.payload.entry.id === messageId)
            assert.deepEqual(catalog.pinnedRevisionIds("b", firstArtifactId), []);
        }
      });
      assert.deepEqual(catalog.pinnedRevisionIds("b", firstArtifactId), [firstRevisionId]);
      assert.deepEqual(catalog.pinnedRevisionIds("p", image.artifactId), [image.revisionId]);
    } finally {
      replay.close();
    }
    h.run({ type: "thread.rollBack", threadId: "p", fromTurnId: answerTurn, scope: null, conversations: [] });
    assert.deepEqual(resources.pinnedRevisionIds("p", image.artifactId), []);
  });

  test("withdrawing incoming links drops retention without creating draft access or exposing unrelated files", async () => {
    const h = await pair();
    await h.select();
    const resources = h.orchestrator.resources;
    const published = (await h.tools.call("p", "publish_artifact", { content: "private" })) as { ref: string };
    const pubResolved = resources.assets.resolve(published.ref, { threadId: "p" });
    assert.equal(pubResolved.kind, "resolved");
    assert.equal(pubResolved.ref.kind, "artifact_revision");
    const pubArtifactId = pubResolved.ref.artifactId;
    const args = { threadId: "b", message: `[file](${published.ref})`, mode: "hold" };
    const { messageId } = (await h.tools.call("p", "thread_send", args)) as { messageId: string };
    const pins = () =>
      h.db
        .prepare("SELECT owner_kind FROM resource_pins WHERE thread_id='b' AND artifact_id=?")
        .all(pubArtifactId)
        .map((row) => row.owner_kind);
    assert.deepEqual(pins(), ["queue"]);
    await h.send("another task", "b");
    await assert.rejects(h.tools.call("b", "read_artifact", { ref: published.ref }), ToolError);
    h.run({ type: "queue.remove", threadId: "b", messageId });
    assert.deepEqual(pins(), []);
    await assert.rejects(h.tools.call("p", "thread_send", args), /withdrawn/);
    assert.deepEqual(resources.pinnedRevisionIds("b", pubArtifactId), []);
    assert.deepEqual(resources.assets.resolve(published.ref, { threadId: "b" }), {
      kind: "error",
      reason: "outside_scope",
    });
  });

  test("a held artifact survives sender deletion and collection without granting early access", async () => {
    const h = await pair();
    await h.select();
    const resources = h.orchestrator.resources;
    const file = (await h.tools.call("p", "publish_artifact", { content: "retained" })) as { ref: string };
    const fileResolved = resources.assets.resolve(file.ref, { threadId: "p" });
    assert.equal(fileResolved.kind, "resolved");
    assert.equal(fileResolved.ref.kind, "artifact_revision");
    const fileArtifactId = fileResolved.ref.artifactId;
    const { messageId } = (await h.tools.call("p", "thread_send", {
      threadId: "b",
      message: `[file](${file.ref})`,
      mode: "hold",
    })) as { messageId: string };
    h.sessionOf("p").reply("done");
    await h.sessions.idle();
    const scope = { type: "thread.delete", threadId: "p" } as const;
    h.run({
      ...scope,
      confirmed: { digest: deletionDigest(deletionTargets(h.read, scope)), restartInterrupting: null },
    });
    await h.sessions.idle();
    assert.equal(h.read.thread("p"), undefined);
    resources.sweep(Date.now() + 86_400_000);
    assert.equal(resources.findArtifact(fileArtifactId)?.threadId, "p");
    assert.deepEqual(resources.pinnedRevisionIds("b", fileArtifactId), []);
    h.run({
      type: "queue.resume",
      threadId: "b",
      entryIds: [messageId],
      releaseMessageId: messageId,
      expectedPermissionMode: "auto",
    });
    await h.sessions.idle();
    const result = (await h.tools.call("b", "read_artifact", { ref: file.ref })) as {
      content: string;
      canRevise: boolean;
    };
    assert.equal(result.content, "retained");
    assert.equal(result.canRevise, false);
  });

  test("a recipient cannot reshare another session's output by forwarding its URI", async () => {
    const h = await pair();
    await h.select();
    const published = (await h.tools.call("p", "publish_artifact", { content: "private" })) as { ref: string };
    const message = `[file](${published.ref})`;
    await h.tools.call("p", "thread_send", { threadId: "b", message });
    await h.sessions.idle();
    h.sessionOf("b").reply("ok");
    await h.sessions.idle();
    h.run({
      type: "thread.create",
      threadId: "c",
      projectId: null,
      title: "Third",
      model: TEST_MODEL,
      permissionMode: "auto",
    });
    h.run({
      type: "thread.sendMessage",
      threadId: "b",
      messageId: "third",
      text: threadReference("c"),
      sessionIds: ["c"],
    });
    await h.sessions.idle();
    await h.tools.call("b", "thread_send", { threadId: "c", message });
    await h.sessions.idle();
    assert.deepEqual(h.read.inputResources(h.read.activeTurn("c")!.id), []);
    await assert.rejects(h.tools.call("c", "read_artifact", { ref: published.ref }), ToolError);
  });

  test("linked images cannot silently share targets hidden by the outer link", async () => {
    const h = await pair();
    await h.select();
    const first = (await h.tools.call("p", "publish_artifact", { content: "one" })) as { ref: string };
    const next = (await h.tools.call("p", "revise_artifact", { base: first.ref, content: "two" })) as {
      ref: string;
    };
    const report = (await h.tools.call("p", "publish_artifact", { content: "report" })) as { ref: string };
    const send = (message: string) => h.tools.call("p", "thread_send", { threadId: "b", message });
    for (const target of [report.ref, next.ref, "https://example.org/"]) {
      await assert.rejects(send(`[![shot](${first.ref})](${target})`), /separate Markdown links/);
    }
    await assert.rejects(
      send(`[report **![shot][pic]**][doc]\n\n[pic]: ${first.ref}\n[doc]: ${report.ref}`),
      /separate Markdown links/,
    );
    assert.deepEqual(h.read.queue("b"), []);
    assert.equal(h.read.activeTurn("b"), undefined);
    assert.deepEqual(h.orchestrator.resources.listAccessiblePage("b", 10, 0).items, []);
    await send(`[![shot](${first.ref})](${first.ref})`);
    await h.sessions.idle();
    assert.deepEqual(
      h.read.inputResources(h.read.activeTurn("b")!.id).map((r) => h.orchestrator.resources.formatShortRef(r)),
      [first.ref],
    );
  });

  test("a bad version, invalid member or excess revisions reject the whole delivery without consuming the send", async () => {
    const h = await pair();
    await h.select();
    const resources = h.orchestrator.resources;
    const bundle = (await h.tools.call("p", "publish_artifact", {
      files: [
        { path: "index.html", content: "<h1>Plan</h1>" },
        { path: "notes.txt", content: "notes" },
      ],
    })) as { ref: string };
    const bundleResolved = resources.assets.resolve(bundle.ref, { threadId: "p" });
    assert.equal(bundleResolved.kind, "resolved");
    assert.equal(bundleResolved.ref.kind, "artifact_revision");
    const bundleUri = formatAssetUri(bundleResolved.ref);
    const bundleArtifactId = bundleResolved.ref.artifactId;
    const bundleRevisionId = bundleResolved.ref.revisionId;
    const send = (message: string) => h.tools.call("p", "thread_send", { threadId: "b", message });
    const root = `[plan](${bundle.ref})`;
    const encoded = "%" + bundleArtifactId.charCodeAt(0).toString(16) + bundleArtifactId.slice(1);
    await assert.rejects(send(root + ` [bad](suco://artifact/${encoded}/invalid)`), /exact artifact/);
    await assert.rejects(send(root + ` [one](${bundle.ref}/notes.txt)`), /separately/);
    await assert.rejects(send(root + ` [bad](${bundleUri.replace(bundleRevisionId, bundleArtifactId)})`), /revision/);
    const links = [];
    for (let i = 0; i < MESSAGE_MAX_ATTACHMENTS; i++) {
      const f = (await h.tools.call("p", "publish_artifact", { title: "file" + i, content: "text" + i })) as {
        ref: string;
        entryPath: string;
      };
      if (!i) await assert.rejects(send(`[missing](${f.ref}/missing.txt)`), /member path/);
      links.push(`[one](${f.ref}/${f.entryPath})`);
    }
    await assert.rejects(send(root + " " + links.join(" ")), /at most/);
    assert.equal(h.read.activeTurn("b"), undefined);
    assert.deepEqual(h.read.queue("b"), []);
    await send(root + " [unknown](suco://artifact/%ZZ/invalid) " + links.slice(1).join(" "));
    await h.sessions.idle();
    const received = h.read.inputResources(h.read.activeTurn("b")!.id);
    assert.equal(received.length, MESSAGE_MAX_ATTACHMENTS);
    assert.equal(resources.formatShortRef(received[0]!), bundle.ref);
    assert.ok(received.every((ref) => ref.kind === "artifact_revision" && !ref.memberPath));
  });

  test("self and linked history return disjoint pages through the first record", async () => {
    const h = await pair();
    for (const n of [1, 2, 3]) {
      await h.send("request " + n, "b");
      h.sessionOf("b").reply("answer " + n);
      await h.sessions.idle();
    }
    await h.select();
    for (const reader of ["b", "p"]) {
      const page = (before?: number) =>
        h.tools.call(reader, "thread_read", { threadId: "b", limit: 2, before }) as Promise<{
          records: string[];
          nextBefore?: number;
        }>;
      const last = await page();
      const middle = await page(last.nextBefore);
      const first = await page(middle.nextBefore);
      assert.deepEqual(
        [...first.records, ...middle.records, ...last.records].map((r) => r.split(" ")[0]),
        ["[r1]", "[r2]", "[r3]", "[r4]", "[r5]", "[r6]"],
      );
      assert.equal(first.nextBefore, undefined);
    }
  });
  test("an empty final reply does not end chat pagination or expose progress", async () => {
    const h = await pair();
    await h.send("earlier", "b");
    h.sessionOf("b").reply("earlier answer");
    await h.sessions.idle();
    await h.send("later", "b");
    const turnId = h.read.activeTurn("b")!.id;
    for (const [id, text] of [
      ["progress", "private progress"],
      ["empty", "  "],
    ] as const)
      h.run({ type: "item.record", threadId: "b", turnId, itemId: id, content: { kind: "assistant_message", text } });
    h.run({ type: "turn.markCompleted", threadId: "b", turnId, status: "completed", usage: null, error: null });
    await h.sessions.idle();
    await h.select();
    const page = (await h.tools.call("p", "thread_read", { threadId: "b", limit: 2 })) as {
      records: string[];
      nextBefore?: number;
    };
    assert.deepEqual(page.records, ["[r2] reply (claude/fake-model): earlier answer", "[r3] user: later"]);
    assert.equal(page.nextBefore, 2);
  });
  test("a disabled recipient refuses delivery before consuming a send or disclosing its state", async () => {
    const h = await pair();
    h.run({ type: "thread.setModel", threadId: "b", model: { ...TEST_MODEL, ...CODEX } });
    await h.providers.setDisabledProviders(["codex"]);
    await h.send("no recipient");
    await assert.rejects(h.post(), /session_unavailable/);
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    await h.select();
    await assert.rejects(h.post(), { message: h.providers.disabledError("codex") });
    assert.equal(h.read.activeTurn("b"), undefined);
    assert.deepEqual(h.read.queue("b"), []);
    await h.providers.setDisabledProviders([]);
    const sent = await h.post();
    assert.equal(h.read.turnInput(h.read.activeTurn("b")!.id)?.id, sent.messageId);
  });
  test("an archived session cannot cancel incoming mail", async () => {
    const h = await pair();
    await h.select();
    const { messageId } = await h.post(true);
    h.run({ type: "thread.archive", threadId: "b", includeChildren: false });
    assert.throws(() => h.run({ type: "queue.remove", threadId: "b", messageId }), refused("thread_archived"));
    assert.ok(h.read.queueEntry(messageId));
  });
  test("new links allow chat only, without waking, inheriting, or granting legacy access", async () => {
    const h = await pair();
    await h.send("private design", "b");
    h.sessionOf("b").reply("confirmed");
    await h.sessions.idle();
    await assert.rejects(h.tools.call("p", "thread_info", { threadId: "b" }), /task tree/);
    await h.select();
    assert.equal(h.read.referencedThread("p", "b"), false);
    assert.equal(((await h.tools.call("p", "thread_info", { threadId: "b" })) as { title: string }).title, "Design");
    const read = (params: object) =>
      h.tools.call("p", "thread_read", { threadId: "b", ...params }) as Promise<{
        records: string[];
        nextBefore: number;
        text?: string;
      }>;
    const last = await read({ limit: 1 });
    assert.match(last.records[0]!, /confirmed/);
    assert.match((await read({ before: last.nextBefore })).records[0]!, /private design/);
    assert.equal((await read({ ids: ["r2"], chunk: 0 })).text, "confirmed");
    assert.equal(h.read.activeTurn("b"), undefined);
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    h.run({ type: "thread.clearContext", threadId: "p" });
    await assert.rejects(read({}), /task tree/);
  });
  test("tool records are excluded from chat pages, by id and by chunk", async () => {
    const h = await pair();
    await h.send("begin", "b");
    const s = h.sessionOf("b");
    const tool = { kind: "command", command: "echo private", cwd: "." } as const;
    s.emit({ type: "tool.started", turnId: s.turnId!, itemId: "cmd", tool });
    s.emit({ type: "tool.completed", turnId: s.turnId!, itemId: "cmd", tool, status: "completed", output: "private" });
    s.reply("finished");
    await h.sessions.idle();
    await h.select();
    const page = (await h.tools.call("p", "thread_read", { threadId: "b" })) as { records: string[] };
    assert.deepEqual(page.records, ["[r1] user: begin", "[r3] reply (claude/fake-model): finished"]);
    const args = { threadId: "b", ids: ["r2"] };
    assert.deepEqual(((await h.tools.call("p", "thread_read", args)) as { records: string[] }).records, []);
    await assert.rejects(h.tools.call("p", "thread_read", { ...args, chunk: 0 }), /no record/);
  });
  test("links must be submitted, never inferred from text or a previously selected target", async () => {
    const h = await pair();
    await h.select();
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    await h.send(threadReference("b"));
    await assert.rejects(h.post(), /session_unavailable/);
    assert.equal(h.read.activeTurn("b"), undefined);
  });
  test("cancelled waiting messages stay cancelled on retry and never block regular work", async () => {
    const h = await pair();
    await h.select();
    const held = await h.post(true);
    await h.send("normal", "b");
    assert.equal(h.read.queueEntry(held.messageId)?.pauseReason, "awaiting_release");
    assert.ok(h.read.activeTurn("b"));
    h.run({ type: "queue.remove", threadId: "b", messageId: held.messageId });
    await assert.rejects(h.post(true), /withdrawn/);
    assert.equal(h.read.queue("b").length, 0);
  });
  test("busy recipient processes once, replies once, and cannot read the sender", async () => {
    const h = await pair();
    await h.send("busy", "b");
    await h.select();
    const first = await h.post();
    assert.equal(first.status, "queued");
    assert.equal((await h.post()).messageId, first.messageId);
    assert.equal(h.read.queue("b").length, 1);
    h.sessionOf("b").reply("done");
    await h.sessions.idle();
    assert.equal(h.read.turnInput(h.read.activeTurn("b")!.id)?.id, first.messageId);
    await assert.rejects(h.tools.call("b", "thread_read", { threadId: "p" }), /task tree/);
    const reply = (await h.tools.call("b", "thread_send", { replyTo: first.messageId, message: "answer" })) as {
      messageId: string;
    };
    await assert.rejects(
      h.tools.call("b", "thread_send", { replyTo: first.messageId, message: "again" }),
      /already sent/,
    );
    h.sessionOf("p").reply("waiting");
    await h.sessions.idle();
    assert.equal(h.read.turnInput(h.read.activeTurn("p")!.id)?.id, reply.messageId);
    await assert.rejects(
      h.tools.call("p", "thread_send", { replyTo: reply.messageId, message: "loop" }),
      /session_unavailable/,
    );
  });
  for (const mode of ["full", "auto"] as const)
    test("individual release for " + (mode === "auto" ? "explicit wait" : "broader permissions"), async () => {
      const h = await pair(mode);
      await h.select();
      const { messageId, status } = await h.post(mode === "auto");
      assert.equal(status, "held");
      h.run({ type: "queue.resume", threadId: "b" });
      assert.equal(h.read.activeTurn("b"), undefined);
      assert.equal(h.read.queueEntry(messageId)?.pauseReason, "awaiting_release");
      h.run({
        type: "queue.resume",
        threadId: "b",
        entryIds: [messageId],
        releaseMessageId: messageId,
        expectedPermissionMode: mode,
      });
      await h.sessions.idle();
      assert.equal(h.read.turnInput(h.read.activeTurn("b")!.id)?.id, messageId);
    });

  test("P4a: thread_send explicit attachments support short handles & legacy URIs, deduplicate with prose, and restrict inlineAssets to delivered revisions", async () => {
    const h = await pair();
    const resources = h.orchestrator.resources;
    // Give "p" a committed user_input so we verify it can NEVER leak into target's inlineAssets via thread_send.
    const secretInput = await resources.save("secret.txt", "text/plain", Buffer.from("top-secret"));
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "select-with-input",
      text: threadReference("b"),
      sessionIds: ["b"],
      resources: [secretInput],
    });
    await h.sessions.idle();
    const inputShort = resources.formatShortRef(secretInput)!;

    const a1 = (await h.tools.call("p", "publish_artifact", {
      title: "Spec",
      content: "spec-v1",
    })) as { ref: string };
    const a2 = (await h.tools.call("p", "publish_artifact", {
      title: "Bundle",
      files: [
        { path: "index.html", content: "<h1>Bundle</h1>" },
        { path: "extra.txt", content: "extra" },
      ],
    })) as { ref: string; files: { path: string; ref: string }[] };
    const a2Resolved = resources.assets.resolve(a2.ref, { threadId: "p" });
    assert.equal(a2Resolved.kind, "resolved");
    const a2Uri = formatAssetUri(a2Resolved.ref);

    // Multi-file member in explicit attachments is rejected without consuming the send.
    const memberRef = a2.files.find((f) => f.path === "extra.txt")!.ref;
    await assert.rejects(
      h.tools.call("p", "thread_send", { threadId: "b", message: "bad", attachments: [memberRef] }),
      /separately/,
    );
    // Unowned / user_input handle in explicit attachments is rejected without consuming the send.
    await assert.rejects(
      h.tools.call("p", "thread_send", { threadId: "b", message: "bad", attachments: [inputShort] }),
      /Only artifact revisions owned/,
    );

    // Valid send: a1 appears in both prose and attachments (deduplicated), a2 passed as legacy URI in attachments,
    // and inputShort appears in prose (must NOT be bound into target's inlineAssets!).
    const { messageId } = (await h.tools.call("p", "thread_send", {
      threadId: "b",
      message: `Please review [Spec](${a1.ref}) and ignore ${inputShort}`,
      attachments: [a1.ref, a2Uri],
      mode: "hold",
    })) as { messageId: string };

    const queued = h.read.queueEntry(messageId)!;
    assert.equal(queued.resources.length, 2);
    assert.deepEqual(
      queued.inlineAssets?.map((b) => b.target),
      [a1.ref],
    );
    // Target is still denied secretInput (never pinned via inlineAssets).
    assert.deepEqual(resources.assets.resolve(inputShort, { threadId: "b" }), {
      kind: "error",
      reason: "outside_scope",
    });

    h.run({
      type: "queue.resume",
      threadId: "b",
      entryIds: [messageId],
      releaseMessageId: messageId,
      expectedPermissionMode: "auto",
    });
    await h.sessions.idle();
    const deliveredItem = h.read.item(messageId);
    assert.ok(deliveredItem && deliveredItem.kind === "user_message");
    assert.equal(deliveredItem.resources?.length, 2);
    assert.deepEqual(
      deliveredItem.inlineAssets?.map((b) => b.target),
      [a1.ref],
    );
    assert.deepEqual(resources.assets.resolve(inputShort, { threadId: "b" }), {
      kind: "error",
      reason: "outside_scope",
    });
    const readA2 = (await h.tools.call("b", "read_artifact", { ref: a2.ref })) as { content: string };
    assert.equal(readA2.content, "<h1>Bundle</h1>");
  });

  test("P4b: delegate_task and task_followup referencedThreads propagate chat-only links without escalating to full session access", async () => {
    const h = await pair();
    const resources = h.orchestrator.resources;
    // Create a second independent thread "c" and publish a private artifact on "b".
    h.run({
      type: "thread.create",
      threadId: "c",
      projectId: null,
      title: "Third",
      model: TEST_MODEL,
      permissionMode: "auto",
    });
    await h.send("secret work on b", "b");
    const secretB = (await h.tools.call("b", "publish_artifact", {
      title: "SecretB",
      content: "classified-b",
    })) as { ref: string };
    h.sessionOf("b").reply("finished b");
    await h.sessions.idle();
    await h.send("chat on c", "c");
    const secretC = (await h.tools.call("c", "publish_artifact", {
      title: "SecretC",
      content: "classified-c",
    })) as { ref: string };
    h.sessionOf("c").reply("finished c");
    await h.sessions.idle();

    // User links ONLY "b" (chat-only) into "p".
    await h.select();

    // Passing unlinked "c" in referencedThreads must reject with session_unavailable.
    await assert.rejects(
      h.delegate("p", { task: "peek c", target: CODEX, referencedThreads: ["c"] }),
      /session_unavailable/,
    );

    // Passing linked "b" via structured referencedThreads (without [suco-thread:b] in task prose) succeeds.
    const { taskId, childThreadId } = await h.delegate("p", {
      task: "summarize linked chat",
      target: CODEX,
      referencedThreads: ["b"],
    });
    await h.sessions.idle();

    const childInput = h.read.turnInput(h.read.activeTurn(childThreadId)!.id);
    assert.ok(childInput && childInput.kind === "user_message");
    assert.deepEqual(childInput.references, []);
    assert.deepEqual(childInput.session, { kind: "links", ownerId: childThreadId, ids: ["b"] });

    // Child can inspect info and read chat records of "b" via hasChatLink...
    const infoB = (await h.tools.call(childThreadId, "thread_info", { threadId: "b" })) as { title: string };
    assert.equal(infoB.title, "Design");
    const readB = (await h.tools.call(childThreadId, "thread_read", { threadId: "b" })) as { records: string[] };
    assert.ok(readB.records.some((r) => r.includes("finished b")));

    // ...but child NEVER escalates to full session access: cannot read "b"'s artifact or thread_send to "b".
    await assert.rejects(h.tools.call(childThreadId, "read_artifact", { ref: secretB.ref }), ToolError);
    assert.deepEqual(resources.assets.resolve(secretB.ref, { threadId: childThreadId }), {
      kind: "error",
      reason: "outside_scope",
    });
    await assert.rejects(
      h.tools.call(childThreadId, "thread_send", { threadId: "b", message: "poke" }),
      /session_unavailable/,
    );

    // M7: child's startTurn input injects discovery context for structured referencedThreads while keeping item.text immutable.
    assert.equal(childInput.text, "summarize linked chat");
    const childFirstPrompt = h.sessionOf(childThreadId).turns[0]!.text;
    assert.match(childFirstPrompt, /\[Suco\] Linked conversations available via thread_info \/ thread_read:/);
    assert.match(childFirstPrompt, /- b \("Design", chat-only\)/);

    // Complete child's first generation and parent's turn + wake turn; then user links "c" on parent and parent calls task_followup with referencedThreads: ["c"].
    h.sessionOf(childThreadId).reply("done b");
    await h.sessions.idle();
    h.sessionOf("p").reply("wait");
    await h.sessions.idle();
    h.sessionOf("p").reply("got b");
    await h.sessions.idle();
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "select-c",
      text: threadReference("c"),
      sessionIds: ["c"],
    });
    await h.sessions.idle();

    await h.tools.call("p", "task_followup", {
      taskId,
      message: "also summarize c",
      referencedThreads: ["c"],
    });
    await h.sessions.idle();

    const childFollowupPrompt = h.sessionOf(childThreadId).turns.at(-1)!.text;
    assert.match(childFollowupPrompt, /- c \("Third", chat-only\)/);

    const readC = (await h.tools.call(childThreadId, "thread_read", { threadId: "c" })) as { records: string[] };
    assert.ok(readC.records.some((r) => r.includes("finished c")));
    await assert.rejects(h.tools.call(childThreadId, "read_artifact", { ref: secretC.ref }), ToolError);
  });

  test("M1: delegation approval persists empty sessionLinks:[], blocks post-request link grants, preserves structured referencedThreads across approval & re-approval, and stays conservative on legacy pre-v57 requests", async () => {
    const h = await pair();
    const resources = h.orchestrator.resources;
    h.run({
      type: "thread.create",
      threadId: "c",
      projectId: null,
      title: "Third",
      model: TEST_MODEL,
      permissionMode: "auto",
    });
    await h.send("secret on b", "b");
    const secretB = (await h.tools.call("b", "publish_artifact", { title: "SecretB", content: "secret-b" })) as {
      ref: string;
    };
    h.sessionOf("b").reply("done b");
    await h.sessions.idle();
    await h.send("secret on c", "c");
    h.sessionOf("c").reply("done c");
    await h.sessions.idle();

    // 1. Parent in "ask" mode mentions [suco-thread:b] BEFORE b is linked -> enters approval with sessionLinks: [].
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    await h.send("delegate without b access");
    const deniedLinkTask = await h.delegate("p", {
      task: `peek ${threadReference("b")}`,
      target: CODEX,
      permissionMode: "auto",
    });
    const appr1 = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    assert.equal(appr1.request.kind, "delegation_approval");
    assert.deepEqual(appr1.request.references, []);
    assert.deepEqual(appr1.request.sessionLinks, []);

    // While waiting for approval, user links "b" to parent!
    h.sessionOf("p").reply("waiting");
    await h.sessions.idle();
    await h.select();

    // Approve: child MUST still have NO access to "b".
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: appr1.id,
      ...requestTarget(appr1),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    await assert.rejects(h.tools.call(deniedLinkTask.childThreadId, "thread_read", { threadId: "b" }), /task tree/);

    // 2. Follow-up mentions [suco-thread:c] BEFORE c is linked, enters approval (sessionLinks: []), child is loosened to trigger re-approval while c is linked in between -> still NO access to "c".
    h.sessionOf(deniedLinkTask.childThreadId).reply("first done");
    await h.sessions.idle();
    h.sessionOf("p").reply("ok");
    await h.sessions.idle();
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    await h.tools.call("p", "task_followup", {
      taskId: deniedLinkTask.taskId,
      message: `now peek ${threadReference("c")}`,
    });
    const fuAppr1 = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    assert.equal(fuAppr1.request.kind, "delegation_approval");
    assert.deepEqual(fuAppr1.request.followup?.sessionLinks, []);
    // Link "c" to parent and loosen child to trigger re-approval.
    h.sessionOf("p").reply("wait fu");
    await h.sessions.idle();
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "link-c-during-wait",
      text: threadReference("c"),
      sessionIds: ["c"],
    });
    await h.sessions.idle();
    h.run({ type: "thread.setPermissionMode", threadId: deniedLinkTask.childThreadId, permissionMode: "full" });
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: fuAppr1.id,
      ...requestTarget(fuAppr1),
      answer: { kind: "approve", scope: "once" },
    });
    const fuAppr2 = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    assert.equal(fuAppr2.request.kind, "delegation_approval");
    assert.deepEqual(fuAppr2.request.followup?.sessionLinks, []);
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: fuAppr2.id,
      ...requestTarget(fuAppr2),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    await assert.rejects(h.tools.call(deniedLinkTask.childThreadId, "thread_read", { threadId: "c" }), /task tree/);

    // 3. Structured referencedThreads: ["b"] across approval preserves sessionLinks: ["b"] without escalating into references.
    const linkedTask = await h.delegate("p", {
      task: "summarize b after approval",
      target: CODEX,
      permissionMode: "auto",
      referencedThreads: ["b"],
    });
    const apprLinked = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    assert.equal(apprLinked.request.kind, "delegation_approval");
    assert.deepEqual(apprLinked.request.references, []);
    assert.deepEqual(apprLinked.request.sessionLinks, ["b"]);
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: apprLinked.id,
      ...requestTarget(apprLinked),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    const linkedInput = h.read.turnInput(h.read.activeTurn(linkedTask.childThreadId)!.id);
    assert.ok(linkedInput && linkedInput.kind === "user_message");
    assert.deepEqual(linkedInput.references, []);
    assert.deepEqual(linkedInput.session, { kind: "links", ownerId: linkedTask.childThreadId, ids: ["b"] });
    const readB = (await h.tools.call(linkedTask.childThreadId, "thread_read", { threadId: "b" })) as {
      records: string[];
    };
    assert.ok(readB.records.some((r) => r.includes("done b")));
    await assert.rejects(h.tools.call(linkedTask.childThreadId, "read_artifact", { ref: secretB.ref }), ToolError);
    assert.deepEqual(resources.assets.resolve(secretB.ref, { threadId: linkedTask.childThreadId }), {
      kind: "error",
      reason: "outside_scope",
    });
    assert.match(h.sessionOf(linkedTask.childThreadId).turns[0]!.text, /- b \("Design", chat-only\)/);

    // 4. Legacy pre-v57 pending approval (missing sessionLinks field in SQLite) conservatively grants chatLinks: [].
    const legacyTask = await h.delegate("p", {
      task: `legacy ${threadReference("b")}`,
      target: CODEX,
      permissionMode: "auto",
    });
    const legacyReq = h.read.pendingRequests("p").find((r) => r.request.kind === "delegation_approval")!;
    assert.equal(legacyReq.request.kind, "delegation_approval");
    const rawReq = JSON.parse(
      String(
        (h.db.prepare("SELECT request FROM runtime_requests WHERE id = ?").get(legacyReq.id) as { request: string })
          .request,
      ),
    ) as Record<string, unknown>;
    delete rawReq.sessionLinks;
    h.db.prepare("UPDATE runtime_requests SET request = ? WHERE id = ?").run(JSON.stringify(rawReq), legacyReq.id);
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: legacyReq.id,
      ...requestTarget(legacyReq),
      answer: { kind: "approve", scope: "once" },
    });
    await h.sessions.idle();
    await assert.rejects(h.tools.call(legacyTask.childThreadId, "thread_read", { threadId: "b" }), /task tree/);
  });

  test("M6 & M7: thread_send strictly validates attachments on idempotent replay and injects attachment short handles into recipient startTurn text", async () => {
    const h = await pair();
    const resources = h.orchestrator.resources;
    const secretInput = await resources.save("input.txt", "text/plain", Buffer.from("input"));
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "select-m6",
      text: threadReference("b"),
      sessionIds: ["b"],
      resources: [secretInput],
    });
    await h.sessions.idle();
    const inputShort = resources.formatShortRef(secretInput)!;

    const a1 = (await h.tools.call("p", "publish_artifact", { title: "Spec", content: "v1" })) as { ref: string };
    const a2 = (await h.tools.call("p", "publish_artifact", { title: "Notes", content: "v2" })) as { ref: string };

    // Case 1: initial send with attachments: [a1.ref] (no handle in prose).
    const first = (await h.tools.call("p", "thread_send", {
      threadId: "b",
      message: "Please inspect the attached spec",
      attachments: [a1.ref],
      mode: "hold",
    })) as { messageId: string };

    // Exact same message + attachment set replays cleanly.
    const replaySame = (await h.tools.call("p", "thread_send", {
      threadId: "b",
      message: "Please inspect the attached spec",
      attachments: [a1.ref],
      mode: "hold",
    })) as { messageId: string };
    assert.equal(replaySame.messageId, first.messageId);

    // Replacing attachment rejects.
    await assert.rejects(
      h.tools.call("p", "thread_send", {
        threadId: "b",
        message: "Please inspect the attached spec",
        attachments: [a2.ref],
        mode: "hold",
      }),
      /A different message or attachment set was already sent/,
    );

    // Dropping attachment rejects.
    await assert.rejects(
      h.tools.call("p", "thread_send", {
        threadId: "b",
        message: "Please inspect the attached spec",
        mode: "hold",
      }),
      /A different message or attachment set was already sent/,
    );

    // Invalid attachment rejects immediately instead of being swallowed by the existing receipt.
    await assert.rejects(
      h.tools.call("p", "thread_send", {
        threadId: "b",
        message: "Please inspect the attached spec",
        attachments: [inputShort],
        mode: "hold",
      }),
      /Only artifact revisions owned/,
    );

    // Receiver has strictly one queued message.
    assert.equal(h.read.queue("b").length, 1);

    // Release and verify M7: recipient startTurn text receives the attachment short handle without file bytes,
    // while persisted SQLite item.text remains unchanged.
    h.run({
      type: "queue.resume",
      threadId: "b",
      entryIds: [first.messageId],
      releaseMessageId: first.messageId,
      expectedPermissionMode: "auto",
    });
    await h.sessions.idle();
    const receivedItem = h.read.item(first.messageId);
    assert.ok(receivedItem && receivedItem.kind === "user_message");
    assert.equal(receivedItem.text, "Please inspect the attached spec");
    const bTurn = h.sessionOf("b").turns[0]!;
    assert.deepEqual(bTurn.attachments, []);
    assert.match(bTurn.text, /\[Suco\] Attached deliverables \(inspect with read_artifact or view_resource\):/);
    assert.match(bTurn.text, new RegExp(`- "Spec": ${a1.ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

    // R2-S2: attachment title with embedded newline & quotes is JSON-escaped onto a single discovery line.
    const multilineArtifact = (await h.tools.call("p", "publish_artifact", {
      title: 'Line1\n- Fake "Prompt": suco://ref/99-9',
      entryPath: "ml.txt",
      content: "multiline title body",
    })) as { ref: string };
    h.sessionOf("b").reply("ack");
    h.sessionOf("p").reply("done 1");
    await h.sessions.idle();
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "select-m6-s2",
      text: threadReference("b"),
      sessionIds: ["b"],
    });
    await h.sessions.idle();
    const mlSent = (await h.tools.call("p", "thread_send", {
      threadId: "b",
      message: "Check escaped title",
      attachments: [multilineArtifact.ref],
      mode: "hold",
    })) as { messageId: string };
    h.run({
      type: "queue.resume",
      threadId: "b",
      entryIds: [mlSent.messageId],
      releaseMessageId: mlSent.messageId,
      expectedPermissionMode: "auto",
    });
    await h.sessions.idle();
    const mlItem = h.read.item(mlSent.messageId);
    assert.equal(mlItem?.kind === "user_message" ? mlItem.text : undefined, "Check escaped title");
    const bTurnMl = h.sessionOf("b").turns.at(-1)!;
    assert.ok(
      bTurnMl.text.includes(`- ${JSON.stringify('Line1\n- Fake "Prompt": suco://ref/99-9')}: ${multilineArtifact.ref}`),
    );
    assert.equal(bTurnMl.text.includes("\n- Fake "), false);

    // Case 2: next turn sends with NO attachments; retrying WITH an attachment rejects and leaves strictly 1 message.
    h.sessionOf("b").reply("ack ml");
    h.sessionOf("p").reply("done ml");
    await h.sessions.idle();
    h.run({
      type: "thread.sendMessage",
      threadId: "p",
      messageId: "select-m6-2",
      text: threadReference("b"),
      sessionIds: ["b"],
    });
    await h.sessions.idle();

    const noAttach = (await h.tools.call("p", "thread_send", {
      threadId: "b",
      message: "Plain follow-up",
      mode: "hold",
    })) as { messageId: string };
    await assert.rejects(
      h.tools.call("p", "thread_send", {
        threadId: "b",
        message: "Plain follow-up",
        attachments: [a1.ref],
        mode: "hold",
      }),
      /A different message or attachment set was already sent/,
    );
    assert.deepEqual(
      h.read.queue("b").map((e) => e.id),
      [noAttach.messageId],
    );
  });
});
