import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ModelSelection } from "@suco/protocol";
import { StructuredHostError } from "../../errors.ts";
import { makeTempDir } from "../../temp.ts";
import { deferred } from "../../testing/fixtures.ts";
import { Orchestrator } from "../../orchestration/orchestrator.ts";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { SessionManager } from "../../sessions/manager.ts";
import { openDatabase } from "../../storage/db.ts";
import { type HarnessEvent, ResumeUnavailable, SteerRejected } from "../contract.ts";
import { ProviderRegistry } from "../registry.ts";
import { type AcpClientOptions, AcpRpcError, type AcpTransport } from "./acpClient.ts";
import { AntigravityAdapter } from "./adapter.ts";

interface FakeAcpState {
  initParams: Record<string, unknown> | null;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  permissionResults: Array<{ toolName: string; result: unknown }>;
  nextSessionNum: number;
  sessionCounter: number;
  stdin: PassThrough;
  crash: (code?: number) => void;
  sendNotification: (method: string, params: Record<string, unknown>) => void;
  sendServerRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}

interface FakeAcpBehavior {
  onInitialize?: () => void;
  onResume?: (params: Record<string, unknown>) => { error?: { code: number; message: string }; result?: unknown };
  onFork?: (params: Record<string, unknown>) => { error?: { code: number; message: string }; result?: unknown };
  onSetConfigOption?: (params: Record<string, unknown>) => {
    error?: { code: number; message: string };
    result?: unknown;
  };
  onSetMode?: (
    params: Record<string, unknown>,
    ctx: { reply: (result: unknown) => void; replyError: (code: number, message: string) => void },
  ) => void;
  onPrompt?: (
    params: Record<string, unknown>,
    ctx: {
      id: number | string;
      reply: (result: unknown) => void;
      replyError: (code: number, message: string) => void;
      notify: (sessionId: string, update: Record<string, unknown>) => void;
      askPermission: (sessionId: string, toolCall: Record<string, unknown>, options?: unknown[]) => Promise<unknown>;
    },
  ) => void;
  onCancel?: (sessionId: string) => void;
  onCloseSession?: (sessionId: string) => Promise<void> | void;
}

function createFakeAcp(behavior: FakeAcpBehavior = {}): {
  factory: (options: AcpClientOptions) => AcpTransport;
  instances: FakeAcpState[];
} {
  const instances: FakeAcpState[] = [];
  const factory = (_options: AcpClientOptions): AcpTransport => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    let resolveExited!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      resolveExited = resolve;
    });
    let closed = false;
    let serverReqId = 10_000;
    const pendingServerReqs = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

    const sendFrame = (frame: object) => {
      if (closed) return;
      serverToClient.write(`${JSON.stringify(frame)}\n`);
    };

    const state: FakeAcpState = {
      initParams: null,
      calls: [],
      permissionResults: [],
      nextSessionNum: 1,
      sessionCounter: 0,
      stdin: clientToServer,
      crash: (code = 1) => {
        if (closed) return;
        closed = true;
        serverToClient.end();
        clientToServer.end();
        resolveExited({ code, signal: null });
      },
      sendNotification: (method, params) => sendFrame({ jsonrpc: "2.0", method, params }),
      sendServerRequest: (method, params) => {
        const id = serverReqId++;
        return new Promise((resolve, reject) => {
          pendingServerReqs.set(id, { resolve, reject });
          sendFrame({ jsonrpc: "2.0", id, method, params });
        });
      },
    };
    instances.push(state);

    const notify = (sessionId: string, update: Record<string, unknown>) => {
      state.sendNotification("session/update", { sessionId, update });
    };

    const askPermission = async (
      sessionId: string,
      toolCall: Record<string, unknown>,
      options: unknown[] = [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    ) => {
      const result = await state.sendServerRequest("session/request_permission", { sessionId, toolCall, options });
      state.permissionResults.push({ toolName: String(toolCall.name ?? ""), result });
      return result;
    };

    const rl = createInterface({ input: clientToServer });
    rl.on("error", () => {});
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as {
        id?: number | string;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { code: number; message: string };
      };
      if (msg.id !== undefined && msg.method === undefined) {
        const p = pendingServerReqs.get(Number(msg.id));
        if (p) {
          pendingServerReqs.delete(Number(msg.id));
          if (msg.error) p.reject(new Error(msg.error.message));
          else p.resolve(msg.result);
        }
        return;
      }
      const params = msg.params ?? {};
      const method = msg.method ?? "";
      state.calls.push({ method, params });

      if (msg.id === undefined) {
        if (method === "session/cancel") {
          behavior.onCancel?.(String(params.sessionId ?? ""));
        }
        return;
      }

      const id = msg.id;
      const reply = (result: unknown) => sendFrame({ jsonrpc: "2.0", id, result });
      const replyError = (code: number, message: string) => sendFrame({ jsonrpc: "2.0", id, error: { code, message } });

      switch (method) {
        case "initialize":
          state.initParams = params;
          behavior.onInitialize?.();
          reply({
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.28" },
            agentCapabilities: {
              sessionCapabilities: { resume: {}, fork: {}, close: {} },
              mcpCapabilities: { http: true },
            },
          });
          break;
        case "session/new": {
          const sessionId = `sess-${state.nextSessionNum++}`;
          reply({
            sessionId,
            configOptions: [
              { id: "model", category: "model", currentValue: "gemini-4-hydrogen" },
              {
                id: "thought_level",
                category: "thought_level",
                currentValue: "low",
                options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
              },
            ],
          });
          queueMicrotask(() => {
            notify(sessionId, {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "plan", description: "Plan carefully" }],
            });
            notify(sessionId, { sessionUpdate: "usage_update", used: 0, size: 1_048_576 });
          });
          break;
        }
        case "session/resume": {
          const custom = behavior.onResume?.(params);
          if (custom?.error) {
            replyError(custom.error.code, custom.error.message);
          } else {
            reply(custom?.result ?? { sessionId: String(params.sessionId) });
          }
          break;
        }
        case "session/fork": {
          const custom = behavior.onFork?.(params);
          if (custom?.error) {
            replyError(custom.error.code, custom.error.message);
          } else {
            reply(custom?.result ?? { sessionId: `fork-${state.nextSessionNum++}` });
          }
          break;
        }
        case "session/set_config_option": {
          const custom = behavior.onSetConfigOption?.(params);
          if (custom?.error) {
            replyError(custom.error.code, custom.error.message);
          } else {
            const modelVal = params.configId === "model" ? String(params.value) : "";
            const isOrch = modelVal.startsWith("gemini-pro-orchestrator");
            reply(
              custom?.result ?? {
                configOptions: isOrch
                  ? [{ id: "model", category: "model", currentValue: modelVal }]
                  : [
                      { id: "model", category: "model", currentValue: modelVal || "gemini-4-hydrogen" },
                      {
                        id: "thought_level",
                        category: "thought_level",
                        options: [{ value: "low" }, { value: "high" }],
                      },
                    ],
              },
            );
          }
          break;
        }
        case "session/set_mode":
          if (behavior.onSetMode) {
            behavior.onSetMode(params, { reply, replyError });
          } else {
            reply({});
          }
          break;
        case "session/close":
          Promise.resolve(behavior.onCloseSession?.(String(params.sessionId ?? ""))).then(
            () => reply({}),
            (err) => replyError(-32603, String(err)),
          );
          break;
        case "session/prompt":
          if (behavior.onPrompt) {
            behavior.onPrompt(params, { id, reply, replyError, notify, askPermission });
          } else {
            const sid = String(params.sessionId);
            notify(sid, {
              sessionUpdate: "agent_message_chunk",
              messageId: "m1",
              content: { type: "text", text: "OK" },
            });
            notify(sid, { sessionUpdate: "usage_update", used: 1200, size: 1_048_576 });
            reply({ stopReason: "end_turn", usage: { inputTokens: 800, cachedReadTokens: 400, outputTokens: 10 } });
          }
          break;
        default:
          replyError(-32601, `Unknown method ${method}`);
      }
    });

    return {
      stdin: clientToServer,
      stdout: serverToClient,
      stderr: null,
      exited,
      async close() {
        state.crash(0);
      },
      async kill() {
        state.crash(0);
        return true;
      },
    };
  };
  return { factory, instances };
}

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createAdapter(behavior: FakeAcpBehavior = {}, options: { completeTimeoutMs?: number; home?: string } = {}) {
  const dir = makeTempDir("suco-agy-test-");
  dirs.push(dir);
  const db = openDatabase(join(dir, "state.sqlite"));
  const processes = new ProcessSupervisor(db, () => {});
  const fake = createFakeAcp(behavior);
  const adapter = new AntigravityAdapter({
    processes,
    log: () => {},
    path: async () => process.env.PATH ?? "",
    clientVersion: "0.2.0-test",
    transportFactory: fake.factory,
    executableOverride: "/usr/local/bin/agy",
    home: options.home ?? dir,
    ...(options.completeTimeoutMs !== undefined ? { completeTimeoutMs: options.completeTimeoutMs } : {}),
  });
  cleanups.push(async () => {
    await adapter.close();
    db.close();
  });
  return { adapter, fake, dir, db, processes };
}

function modelSelection(model: string, effort: ModelSelection["effort"] = null): ModelSelection {
  return { provider: "antigravity", model, effort, speed: null, ultracode: false };
}

function modelConfigResult(model: string, thoughtLevel?: { currentValue?: string; options?: string[] } | null) {
  return {
    result: {
      configOptions: [
        { id: "model", category: "model", currentValue: model },
        ...(thoughtLevel
          ? [
              {
                id: "thought_level",
                category: "thought_level",
                ...(thoughtLevel.currentValue !== undefined ? { currentValue: thoughtLevel.currentValue } : {}),
                ...(thoughtLevel.options !== undefined ? { options: thoughtLevel.options } : {}),
              },
            ]
          : []),
      ],
    },
  };
}

function configOptionPairs(acp: FakeAcpState, tail?: number): Array<[unknown, unknown]> {
  const calls = acp.calls.filter((c) => c.method === "session/set_config_option");
  return (tail !== undefined ? calls.slice(-tail) : calls).map((c) => [c.params.configId, c.params.value]);
}

async function startSessionManager(
  adapter: AntigravityAdapter,
  db: ReturnType<typeof openDatabase>,
  dir: string,
  commandPrefix: string,
) {
  const readyAdapter = Object.assign(Object.create(Object.getPrototypeOf(adapter)), adapter, {
    detect: async () => ({
      state: "ready" as const,
      version: "1.5.28",
      executable: "/usr/local/bin/agy",
      account: { label: "test", plan: null, billing: "subscription" as const },
    }),
    discover: async () => ({ models: [], commands: [], plugins: [] }),
    readQuota: async () => ({ state: "unavailable" as const, message: "test", updatedAt: 0 }),
    openSession: adapter.openSession.bind(adapter),
    close: adapter.close.bind(adapter),
    onQuotaChanged: adapter.onQuotaChanged.bind(adapter),
  });
  const orchestrator = new Orchestrator(db, { scratchRoot: join(dir, "scratch") });
  const providers = new ProviderRegistry([readyAdapter], { log: () => {}, quotaIntervalMs: 0 });
  await providers.refresh("antigravity");
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  sessions.start();
  cleanups.push(async () => {
    await sessions.stop();
  });
  let cmdSeq = 0;
  const run = (command: Parameters<Orchestrator["dispatch"]>[0]["command"]) =>
    orchestrator.dispatch({ commandId: `${commandPrefix}-${++cmdSeq}`, command });
  return { orchestrator, providers, sessions, run };
}

const HYDROGEN_LOW = modelSelection("gemini-4-hydrogen", "low");
const ORCH_NEON = modelSelection("gemini-pro-orchestrator-neon", null);

async function flushAcp(): Promise<void> {
  await setImmediate();
  await setImmediate();
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = fn();
    if (val) return val;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await setImmediate();
  }
}

describe("AntigravityAdapter integration with mock ACP", () => {
  test("initializes with honest Suco clientInfo, injects suco MCP & systemPrompt, and skips thought_level for Orchestrator", async () => {
    const { adapter, fake } = createAdapter();
    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t1",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "ask",
      suco: { url: "http://127.0.0.1:8790/mcp", token: "tok-123", instructions: "Use suco tools." },
      onEvent: (e) => events.push(e),
    });

    const acp = fake.instances[0]!;
    assert.deepEqual(acp.initParams?.clientInfo, { name: "Suco", version: "0.2.0-test" });

    const newCall = acp.calls.find((c) => c.method === "session/new");
    assert.deepEqual(newCall?.params.mcpServers, [
      {
        type: "http",
        name: "suco",
        url: "http://127.0.0.1:8790/mcp",
        headers: [{ name: "Authorization", value: "Bearer tok-123" }],
      },
    ]);
    assert.deepEqual(newCall?.params._meta, {
      antigravity: {
        eagerMcpServers: ["suco"],
        systemPrompt: { append: "Use suco tools." },
      },
    });

    const beforeSwitch = acp.calls.length;
    await session.setModel(ORCH_NEON);
    const switchCalls = acp.calls.slice(beforeSwitch);
    assert.deepEqual(
      switchCalls.map((c) => ({ method: c.method, configId: c.params.configId, value: c.params.value })),
      [{ method: "session/set_config_option", configId: "model", value: "gemini-pro-orchestrator-neon" }],
    );

    assert.equal(adapter.acceptsHandoff("/plan do x"), true);
    assert.equal(adapter.acceptsHandoff("hello"), true);
    await assert.rejects(
      () => session.mcpServers(),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "antigravity_mcp_status_unsupported",
    );
    await assert.rejects(
      () => session.mcpLogin("figma"),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "antigravity_mcp_login_unsupported",
    );
    await assert.rejects(
      () => session.mcpSubmitCallback("figma", "http://x"),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "antigravity_mcp_login_unsupported",
    );
  });

  test("auto-approves both eager and lazy Suco MCP tool calls even in plan/ask modes, and enforces 5-tier permissions", async () => {
    const { adapter, fake } = createAdapter({
      onPrompt(params, ctx) {
        const sid = String(params.sessionId);
        const promptText = JSON.stringify(params.prompt);
        void (async () => {
          if (promptText.includes("suco-both")) {
            await ctx.askPermission(sid, {
              toolCallId: "m1",
              name: "mcp_suco_delegate_task",
              kind: "other",
              args: { title: "sub" },
            });
            await ctx.askPermission(sid, {
              toolCallId: "m2",
              name: "call_mcp_tool",
              kind: "execute",
              args: { ServerName: "suco", ToolName: "task_status", Arguments: {} },
            });
          } else if (promptText.includes("plan-write")) {
            await ctx.askPermission(sid, {
              toolCallId: "w1",
              name: "write_file",
              kind: "edit",
              args: { Path: "/tmp/x" },
            });
          } else if (promptText.includes("ask-cmd")) {
            ctx.notify(sid, {
              sessionUpdate: "tool_call",
              toolCallId: "c1",
              name: "run_command",
              kind: "execute",
              status: "in_progress",
              args: { CommandLine: "echo hi" },
            });
            const res = (await ctx.askPermission(
              sid,
              { toolCallId: "c1", name: "run_command", kind: "execute", args: { CommandLine: "echo hi" } },
              [
                { optionId: "yes_once", kind: "allow_once" },
                { optionId: "no_once", kind: "reject_once" },
              ],
            )) as { outcome: { optionId?: string } };
            ctx.notify(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "c1",
              name: "run_command",
              kind: "execute",
              status: res.outcome.optionId === "yes_once" ? "completed" : "failed",
              rawOutput: {
                output: res.outcome.optionId === "yes_once" ? "hi" : "denied",
                exit_code: res.outcome.optionId === "yes_once" ? 0 : 1,
              },
            });
          }
          ctx.reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } });
        })();
      },
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-perm",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "plan",
      suco: { url: "http://127.0.0.1:8790/mcp", token: "tok", instructions: "" },
      onEvent: (e) => events.push(e),
    });

    // In plan mode: Suco MCP (both eager & lazy) auto-approved; write_file auto-denied in callback layer.
    await session.startTurn({ inputId: "i1", text: "suco-both", attachments: [] });
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.deepEqual(
      fake.instances[0]!.permissionResults.map((p) => [p.toolName, p.result]),
      [
        ["mcp_suco_delegate_task", { outcome: { outcome: "selected", optionId: "allow" } }],
        ["call_mcp_tool", { outcome: { outcome: "selected", optionId: "allow" } }],
      ],
    );
    assert.equal(events.filter((e) => e.type === "request.opened").length, 0);

    events.length = 0;
    fake.instances[0]!.permissionResults.length = 0;
    await session.startTurn({ inputId: "i2", text: "plan-write", attachments: [] });
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.deepEqual(fake.instances[0]!.permissionResults[0]?.result, {
      outcome: { outcome: "selected", optionId: "deny" },
    });
    assert.equal(events.filter((e) => e.type === "request.opened").length, 0);

    // Switch to ask: user gets request.opened and denies -> tool completes with status "declined"
    events.length = 0;
    fake.instances[0]!.permissionResults.length = 0;
    const askApplied = await session.setPermissionMode("ask");
    assert.deepEqual(askApplied, { current: "ask", next: "ask" });
    await session.startTurn({ inputId: "i3", text: "ask-cmd", attachments: [] });
    const opened = await waitFor(() => events.find((e) => e.type === "request.opened"));
    await session.respondToRequest(opened.requestId, { kind: "deny", message: null });
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.deepEqual(fake.instances[0]!.permissionResults[0]?.result, {
      outcome: { outcome: "selected", optionId: "no_once" },
    });
    const declinedTool = events.find((e) => e.type === "tool.completed");
    assert.equal(declinedTool?.type === "tool.completed" && declinedTool.status, "declined");

    // Switch to full: uses ACP "default" (no Seatbelt sandbox) and auto-approves without prompting user, picking "yes_once"
    assert.deepEqual(adapter.capabilities.nativeModeDescriptors?.full, {
      mode: "default",
      noteCode: "session_auto_approve",
    });
    assert.ok(adapter.capabilities.nativeModes?.full?.startsWith("default"));
    assert.ok((adapter.capabilities.nativeModes?.full?.trim().length ?? 0) > "default".length);
    events.length = 0;
    fake.instances[0]!.permissionResults.length = 0;
    const callsBeforeFull = fake.instances[0]!.calls.length;
    const fullApplied = await session.setPermissionMode("full");
    assert.deepEqual(fullApplied, { current: "full", next: "full" });
    assert.deepEqual(
      fake.instances[0]!.calls.slice(callsBeforeFull)
        .filter((c) => c.method === "session/set_mode")
        .map((c) => c.params.modeId),
      ["default"],
    );
    await session.startTurn({ inputId: "i4", text: "ask-cmd", attachments: [] });
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.equal(events.filter((e) => e.type === "request.opened").length, 0);
    assert.deepEqual(fake.instances[0]!.permissionResults[0]?.result, {
      outcome: { outcome: "selected", optionId: "yes_once" },
    });

    // Switch back from full to ask (both map to ACP "default"): must immediately resume prompting user
    events.length = 0;
    fake.instances[0]!.permissionResults.length = 0;
    const callsBeforeAskAgain = fake.instances[0]!.calls.length;
    const askAgainApplied = await session.setPermissionMode("ask");
    assert.deepEqual(askAgainApplied, { current: "ask", next: "ask" });
    assert.deepEqual(
      fake.instances[0]!.calls.slice(callsBeforeAskAgain)
        .filter((c) => c.method === "session/set_mode")
        .map((c) => c.params.modeId),
      ["default"],
    );
    await session.startTurn({ inputId: "i5", text: "ask-cmd", attachments: [] });
    const reopened = await waitFor(() => events.find((e) => e.type === "request.opened"));
    await session.respondToRequest(reopened.requestId, { kind: "approve", scope: "once" });
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.deepEqual(fake.instances[0]!.permissionResults[0]?.result, {
      outcome: { outcome: "selected", optionId: "yes_once" },
    });

    // Switch from review (ACP "auto") to full (ACP "default"): must send session/set_mode("default") to exit sandbox
    events.length = 0;
    fake.instances[0]!.permissionResults.length = 0;
    const callsBeforeReviewToFull = fake.instances[0]!.calls.length;
    const reviewApplied = await session.setPermissionMode("review");
    assert.deepEqual(reviewApplied, { current: "review", next: "review" });
    const fullFromReview = await session.setPermissionMode("full");
    assert.deepEqual(fullFromReview, { current: "full", next: "full" });
    assert.deepEqual(
      fake.instances[0]!.calls.slice(callsBeforeReviewToFull)
        .filter((c) => c.method === "session/set_mode")
        .map((c) => c.params.modeId),
      ["auto", "default"],
    );
    await session.startTurn({ inputId: "i6", text: "ask-cmd", attachments: [] });
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.equal(events.filter((e) => e.type === "request.opened").length, 0);
    assert.deepEqual(fake.instances[0]!.permissionResults[0]?.result, {
      outcome: { outcome: "selected", optionId: "yes_once" },
    });
  });

  test("concurrent steer swallows prompt #1 early resolve and merges usage into single turn.completed", async () => {
    let promptCount = 0;
    let firstReply!: (r: unknown) => void;
    let secondReply!: (r: unknown) => void;
    let secondNotify!: (sid: string, u: Record<string, unknown>) => void;
    let sidSaved = "";
    const prompt2Arrived = deferred();

    const { adapter } = createAdapter({
      onPrompt(params, ctx) {
        promptCount++;
        sidSaved = String(params.sessionId);
        if (promptCount === 1) {
          firstReply = ctx.reply;
          ctx.notify(sidSaved, {
            sessionUpdate: "tool_call",
            toolCallId: "t1",
            name: "run_command",
            kind: "execute",
            status: "in_progress",
            args: { CommandLine: "sleep 4" },
          });
        } else {
          secondReply = ctx.reply;
          secondNotify = ctx.notify;
          prompt2Arrived.resolve();
        }
      },
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-steer",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: (e) => events.push(e),
    });

    // Steering with no active turn throws SteerRejected.
    await assert.rejects(() => session.steerTurn!({ inputId: "nope", text: "hi", attachments: [] }), SteerRejected);

    await session.startTurn({ inputId: "m1", text: "run slow command", attachments: [] });
    await waitFor(() => events.find((e) => e.type === "tool.started"));

    await session.steerTurn!({ inputId: "m2", text: "Stop and say STEERED_OK", attachments: [] });
    await prompt2Arrived.promise;
    // Prompt #1 resolves early after prompt #2 arrives during concurrent steer:
    // must NOT emit turn.completed or premature input.steered yet!
    firstReply({
      stopReason: "end_turn",
      usage: { inputTokens: 15_929, cachedReadTokens: 0, outputTokens: 105, totalTokens: 16_034 },
    });
    await flushAcp();
    assert.equal(events.filter((e) => e.type === "turn.completed").length, 0);
    assert.equal(events.filter((e) => e.type === "input.steered").length, 0);

    // Pre-steer tool `t1` completing belongs to #1 and must NOT prematurely confirm #2!
    secondNotify(sidSaved, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      name: "run_command",
      kind: "execute",
      status: "completed",
      rawOutput: { output: "done", exit_code: 0 },
    });
    await waitFor(() => events.find((e) => e.type === "tool.completed"));
    assert.equal(events.filter((e) => e.type === "input.steered").length, 0);

    // First post-steer assistant text confirms #2 synchronously BEFORE message.delta!
    secondNotify(sidSaved, {
      sessionUpdate: "agent_message_chunk",
      messageId: "step-4",
      content: { type: "text", text: "STEERED_OK" },
    });
    const steeredIdx = events.findIndex((e) => e.type === "input.steered" && e.inputId === "m2");
    const deltaIdx = events.findIndex((e) => e.type === "message.delta" && e.text === "STEERED_OK");
    assert.ok(
      steeredIdx >= 0 && deltaIdx > steeredIdx,
      "input.steered must be emitted synchronously before message.delta",
    );

    secondNotify(sidSaved, { sessionUpdate: "usage_update", used: 16_150, size: 1_048_576 });
    secondReply({
      stopReason: "end_turn",
      usage: { inputTokens: 2_270, cachedReadTokens: 13_880, outputTokens: 39, totalTokens: 16_189 },
    });

    const completed = await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.equal(events.filter((e) => e.type === "turn.completed").length, 1);
    assert.equal(completed.status, "completed");
    assert.deepEqual(completed.usage, {
      inputTokens: 15_929 + 2_270 + 13_880,
      cachedInputTokens: 13_880,
      outputTokens: 105 + 39,
      contextTokens: 16_150,
      contextWindow: 1_048_576,
    });
  });

  test("rejected concurrent steer emits input.steerRejected, preserves queue + prompt #1, and never records delivery", async () => {
    let promptCount = 0;
    let firstReply!: (r: unknown) => void;

    const { adapter, db, dir } = createAdapter({
      onPrompt(_params, ctx) {
        promptCount++;
        if (promptCount === 1) {
          firstReply = ctx.reply;
        } else {
          ctx.replyError(-32600, "concurrent prompt rejected");
        }
      },
    });

    // Direct session check
    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-steer-fail",
      cwd: dir,
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: (e) => events.push(e),
    });

    await session.startTurn({ inputId: "m1", text: "first", attachments: [] });
    await session.steerTurn!({ inputId: "m2", text: "bad steer", attachments: [] });
    await waitFor(() => events.find((e) => e.type === "input.steerRejected" && e.inputId === "m2"));
    assert.equal(events.filter((e) => e.type === "input.steered").length, 0);
    assert.equal(events.filter((e) => e.type === "turn.completed").length, 0);

    firstReply({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } });
    const done = await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.equal(done.status, "completed");
    await session.close();

    // End-to-end check with SessionManager: rejected steer stays in queue (not recorded as delivered).
    promptCount = 0;
    const { orchestrator, run } = await startSessionManager(adapter, db, dir, "c");
    run({ type: "project.create", projectId: "p1", name: "p", path: dir });
    run({
      type: "thread.create",
      threadId: "th-steer",
      projectId: "p1",
      title: "",
      model: HYDROGEN_LOW,
      permissionMode: "auto",
    });
    run({ type: "thread.sendMessage", threadId: "th-steer", messageId: "u1", text: "first" });
    await waitFor(() => promptCount === 1 && orchestrator.readModel.activeTurn("th-steer")?.status === "running");

    run({ type: "thread.sendMessage", threadId: "th-steer", messageId: "u2", text: "second" });
    run({ type: "queue.sendNow", threadId: "th-steer", messageId: "u2" });
    await waitFor(() => {
      const entry = orchestrator.readModel.queue("th-steer").find((q) => q.id === "u2");
      return entry && entry.steering === false;
    });
    const historyDuringTurn1 = orchestrator.readModel.history("th-steer", null, 50);
    assert.ok(!historyDuringTurn1.items.some((i) => i.id === "u2"), "rejected steer must not be recorded as delivered");
    firstReply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } });
    await waitFor(() => {
      const turns = orchestrator.readModel.history("th-steer", null, 50).turns;
      return turns.length >= 1 && turns[0]!.status === "completed";
    });
  });

  test("cancel interrupts running turn and closes open tools", async () => {
    let replyPrompt!: (r: unknown) => void;
    let cancelledSid: string | null = null;
    const { adapter } = createAdapter({
      onPrompt(params, ctx) {
        replyPrompt = ctx.reply;
        ctx.notify(String(params.sessionId), {
          sessionUpdate: "tool_call",
          toolCallId: "slow-1",
          name: "run_command",
          kind: "execute",
          status: "in_progress",
          args: { CommandLine: "sleep 20" },
        });
      },
      onCancel(sid) {
        cancelledSid = sid;
        replyPrompt({ stopReason: "cancelled", usage: { inputTokens: 50, outputTokens: 10 } });
      },
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-cancel",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: (e) => events.push(e),
    });

    await session.startTurn({ inputId: "m1", text: "slow", attachments: [] });
    await waitFor(() => events.find((e) => e.type === "tool.started"));
    await session.interruptTurn();
    const done = await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.equal(cancelledSid, session.nativeThreadId);
    assert.equal(done.status, "interrupted");
    const closedTool = events.find((e) => e.type === "tool.completed");
    assert.equal(closedTool?.type === "tool.completed" && closedTool.status, "interrupted");
  });

  test("resume and side fork only translate unavailable conversations to ResumeUnavailable", async () => {
    const behavior: FakeAcpBehavior = {};
    const { adapter } = createAdapter(behavior);
    for (const [code, message, expected] of [
      [-32603, "Failed to read session gone; retry, or load it with session/load", ResumeUnavailable],
      [-32002, "Session not found: gone", ResumeUnavailable],
      [-32603, "Backend temporarily unavailable", AcpRpcError],
      [-32000, "Authentication required", AcpRpcError],
      [-32602, "Invalid cwd", AcpRpcError],
      [-32601, "Method not found", AcpRpcError],
    ] as const) {
      behavior.onResume = () => ({ error: { code, message } });
      behavior.onFork = behavior.onResume;
      for (const source of [{ resume: "gone" }, { resume: null, side: { mainNativeId: "gone", preface: null } }]) {
        await assert.rejects(
          adapter.openSession({
            threadId: "t-res",
            cwd: "/tmp",
            ...source,
            selection: HYDROGEN_LOW,
            permissionMode: "plan",
            suco: null,
            onEvent: () => {},
          }),
          expected,
          message,
        );
      }
    }
  });

  test("side chat uses live session/fork and passes its preface", async () => {
    const { adapter, fake } = createAdapter({ onFork: () => ({ result: { sessionId: "forked-99" } }) });
    assert.equal(adapter.supportsSideFork, true);
    assert.equal("forkConversation" in adapter, false);
    assert.equal(adapter.capabilities.permissionActivation, "immediate");
    assert.equal(adapter.capabilities.writableScope, "workspace");

    const events: HarnessEvent[] = [];
    const sideSession = await adapter.openSession({
      threadId: "side-1",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "plan",
      suco: null,
      side: { mainNativeId: "main-1", preface: "Side chat preface." },
      onEvent: (e) => events.push(e),
    });
    assert.equal(sideSession.nativeThreadId, "forked-99");
    await sideSession.startTurn({ inputId: "s1", text: "What happened?", attachments: [] });
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    const prompt1 = fake.instances[0]!.calls.find((c) => c.method === "session/prompt");
    assert.match(JSON.stringify(prompt1?.params.prompt), /Side chat preface\./);
  });

  test("encodes image attachments as base64 image blocks and recovers after process crash", async () => {
    const { adapter, fake, dir } = createAdapter();
    const imgPath = join(dir, "pixel.png");
    const pngBytes = Buffer.from("iVBORw0KGgo=", "base64");
    writeFileSync(imgPath, pngBytes);

    const events: HarnessEvent[] = [];
    const session1 = await adapter.openSession({
      threadId: "t-img",
      cwd: dir,
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "ask",
      suco: null,
      onEvent: (e) => events.push(e),
    });

    await session1.startTurn({
      inputId: "img-1",
      text: "What color?",
      attachments: [{ kind: "image", name: "pixel.png", mime: "image/png", path: imgPath }],
    });
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    const promptCall = fake.instances[0]!.calls.find((c) => c.method === "session/prompt");
    assert.deepEqual(promptCall?.params.prompt, [
      { type: "text", text: "What color?" },
      { type: "text", text: "Image 1 (pixel.png):" },
      { type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" },
    ]);

    // Crash the shared process -> emits session.failed, and next openSession spawns a fresh ACP client.
    fake.instances[0]!.crash(137);
    const failed = await waitFor(() => events.find((e) => e.type === "session.failed"));
    assert.match(failed.message, /agy acp exited/);

    const session2 = await adapter.openSession({
      threadId: "t-img",
      cwd: dir,
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "ask",
      suco: null,
      onEvent: () => {},
    });
    assert.equal(fake.instances.length, 2);
    assert.ok(session2.nativeThreadId);
  });

  test("steer rejected after #1 ends AND #1 tool finishes emits no input.steered; tightening full->plan is not blocked by pending steer", async () => {
    // Case A: #1 starts tool `pre-tool`, #1 resolves end_turn, `pre-tool` completes, then #2 is rejected by RPC error.
    let count = 0;
    let sidA = "";
    let firstReply!: (r: unknown) => void;
    let rejectSecondA!: (code: number, message: string) => void;
    let notifyA!: (sid: string, u: Record<string, unknown>) => void;
    const prompt2ArrivedA = deferred();
    const { adapter: adapterA } = createAdapter({
      onPrompt(params, ctx) {
        count++;
        sidA = String(params.sessionId);
        notifyA = ctx.notify;
        if (count === 1) {
          firstReply = ctx.reply;
          ctx.notify(sidA, {
            sessionUpdate: "tool_call",
            toolCallId: "pre-tool",
            name: "run_command",
            kind: "execute",
            status: "in_progress",
            args: { CommandLine: "sleep 4" },
          });
        } else {
          rejectSecondA = ctx.replyError;
          prompt2ArrivedA.resolve();
        }
      },
    });
    const eventsA: HarnessEvent[] = [];
    const sessionA = await adapterA.openSession({
      threadId: "t-r1-2a",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: (e) => eventsA.push(e),
    });
    await sessionA.startTurn({ inputId: "a1", text: "first", attachments: [] });
    await waitFor(() => eventsA.find((e) => e.type === "tool.started"));
    await sessionA.steerTurn!({ inputId: "a2", text: "second", attachments: [] });
    await prompt2ArrivedA.promise;
    firstReply({ stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 5 } });
    await flushAcp();
    notifyA(sidA, {
      sessionUpdate: "tool_call_update",
      toolCallId: "pre-tool",
      name: "run_command",
      kind: "execute",
      status: "completed",
      rawOutput: { output: "ok", exit_code: 0 },
    });
    await waitFor(() => eventsA.find((e) => e.type === "tool.completed"));
    rejectSecondA(-32600, "steer rejected after pre-tool");
    const doneA = await waitFor(() => eventsA.find((e) => e.type === "turn.completed"));
    assert.equal(doneA.status, "completed");
    assert.equal(eventsA.filter((e) => e.type === "input.steered").length, 0);
    assert.ok(eventsA.some((e) => e.type === "input.steerRejected" && e.inputId === "a2"));

    // Case B: End-to-end SessionManager check:
    // 1) In `full`, steer is dispatched and pending; user tightens to `plan` immediately -> NOT blocked by steer,
    //    and subsequent write permission request is denied under `plan` (never approved under stale `full`).
    // 2) Post-steer reply chunk is persisted AFTER the steered user message in history.
    let countB = 0;
    let sidB = "";
    let firstReplyB!: (r: unknown) => void;
    let secondReplyB!: (r: unknown) => void;
    let secondNotifyB!: (sid: string, u: Record<string, unknown>) => void;
    let askPermB!: (sid: string, toolCall: Record<string, unknown>) => Promise<unknown>;
    const prompt2ArrivedB = deferred();
    const {
      adapter: adapterB,
      fake: fakeB,
      db: dbB,
      dir: dirB,
    } = createAdapter({
      onPrompt(params, ctx) {
        countB++;
        sidB = String(params.sessionId);
        if (countB === 1) {
          firstReplyB = ctx.reply;
        } else {
          secondReplyB = ctx.reply;
          secondNotifyB = ctx.notify;
          askPermB = ctx.askPermission;
          prompt2ArrivedB.resolve();
        }
      },
    });
    const { orchestrator: orchB, run: runB } = await startSessionManager(adapterB, dbB, dirB, "b");
    runB({ type: "project.create", projectId: "pb", name: "pb", path: dirB });
    runB({
      type: "thread.create",
      threadId: "th-order-plan",
      projectId: "pb",
      title: "",
      model: HYDROGEN_LOW,
      permissionMode: "full",
    });
    runB({ type: "thread.sendMessage", threadId: "th-order-plan", messageId: "b1", text: "start" });
    await waitFor(() => countB === 1 && orchB.readModel.activeTurn("th-order-plan")?.status === "running");

    runB({ type: "thread.sendMessage", threadId: "th-order-plan", messageId: "b2", text: "steer msg" });
    runB({ type: "queue.sendNow", threadId: "th-order-plan", messageId: "b2" });
    await prompt2ArrivedB.promise;
    firstReplyB({ stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 4 } });
    await flushAcp();

    // Immediately tighten to plan while #2 is still unconfirmed: must apply without waiting for #2!
    runB({ type: "thread.setPermissionMode", threadId: "th-order-plan", permissionMode: "plan" });
    await waitFor(() =>
      fakeB.instances[0]!.calls.some((c) => c.method === "session/set_mode" && c.params.modeId === "plan"),
    );

    // ACP asks for a write tool permission -> must be denied under `plan`!
    const permOutcome = await askPermB(sidB, {
      toolCallId: "post-write",
      name: "write_file",
      kind: "edit",
      args: { Path: "/tmp/blocked.txt" },
    });
    assert.deepEqual(permOutcome, { outcome: { outcome: "selected", optionId: "deny" } });

    // Now ACP streams post-steer reply and finishes #2 -> history order must place steered user message BEFORE reply!
    secondNotifyB(sidB, {
      sessionUpdate: "agent_message_chunk",
      messageId: "post-msg",
      content: { type: "text", text: "AFTER_STEER_REPLY" },
    });
    secondReplyB({ stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 6 } });
    await waitFor(() => {
      const t = orchB.readModel.history("th-order-plan", null, 50).turns[0];
      return t?.status === "completed";
    });
    const histB = orchB.readModel.history("th-order-plan", null, 50).items;
    const steeredItem = histB.find((i) => i.id === "b2");
    const replyItem = histB.find((i) => i.kind === "assistant_message" && i.text.includes("AFTER_STEER_REPLY"));
    assert.ok(steeredItem && replyItem, "both steered message and post-steer reply must be persisted");
    assert.ok(
      steeredItem.ordinal < replyItem.ordinal,
      `steered message ordinal (${steeredItem.ordinal}) must precede reply ordinal (${replyItem.ordinal})`,
    );
  });

  test("pre-steer tool starting after #2 dispatch does not false-confirm; rejected #2 relinks #3 ordering; steerRejected does not confirm handoff", async () => {
    // 1) #2 dispatched BEFORE #1's tool_call arrives -> late-pre-tool completion must NOT confirm #2 before #2 is rejected.
    let c1 = 0;
    let sid1 = "";
    let reply1!: (r: unknown) => void;
    let rejectLate!: (code: number, message: string) => void;
    let notify1!: (sid: string, u: Record<string, unknown>) => void;
    const prompt2Arrived1 = deferred();
    const { adapter: a1 } = createAdapter({
      onPrompt(params, ctx) {
        c1++;
        sid1 = String(params.sessionId);
        notify1 = ctx.notify;
        if (c1 === 1) {
          reply1 = ctx.reply;
        } else {
          // Tool starts AFTER #2 was dispatched, while #1 has NOT resolved yet.
          notify1(sid1, {
            sessionUpdate: "tool_call",
            toolCallId: "late-pre-tool",
            name: "run_command",
            kind: "execute",
            status: "in_progress",
            args: { CommandLine: "echo late" },
          });
          rejectLate = ctx.replyError;
          prompt2Arrived1.resolve();
        }
      },
    });
    const ev1: HarnessEvent[] = [];
    const s1 = await a1.openSession({
      threadId: "t-late-tool",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: (e) => ev1.push(e),
    });
    await s1.startTurn({ inputId: "lt1", text: "first", attachments: [] });
    await s1.steerTurn!({ inputId: "lt2", text: "second", attachments: [] });
    await prompt2Arrived1.promise;
    await waitFor(() => ev1.find((e) => e.type === "tool.started"));
    reply1({ stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 2 } });
    await flushAcp();
    notify1(sid1, {
      sessionUpdate: "tool_call_update",
      toolCallId: "late-pre-tool",
      name: "run_command",
      kind: "execute",
      status: "completed",
      rawOutput: { output: "late", exit_code: 0 },
    });
    await waitFor(() => ev1.find((e) => e.type === "tool.completed"));
    rejectLate(-32600, "rejected after late-pre-tool");
    const done1 = await waitFor(() => ev1.find((e) => e.type === "turn.completed"));
    assert.equal(done1.status, "completed");
    assert.equal(ev1.filter((e) => e.type === "input.steered").length, 0);
    assert.ok(ev1.some((e) => e.type === "input.steerRejected" && e.inputId === "lt2"));

    // 2) Back-to-back #2 and #3: #1 resolves, #2 is rejected, then #3 emits its first reply -> input.steered(#3) precedes message.delta!
    const prompts2: Array<{
      sid: string;
      reply: (r: unknown) => void;
      replyError: (code: number, msg: string) => void;
      notify: (sid: string, u: Record<string, unknown>) => void;
    }> = [];
    const { adapter: a2 } = createAdapter({
      onPrompt(params, ctx) {
        prompts2.push({
          sid: String(params.sessionId),
          reply: ctx.reply,
          replyError: ctx.replyError,
          notify: ctx.notify,
        });
      },
    });
    const ev2: HarnessEvent[] = [];
    const s2 = await a2.openSession({
      threadId: "t-relink",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: (e) => ev2.push(e),
    });
    await s2.startTurn({ inputId: "r1", text: "one", attachments: [] });
    await waitFor(() => prompts2.length === 1);
    await s2.steerTurn!({ inputId: "r2", text: "two", attachments: [] });
    await s2.steerTurn!({ inputId: "r3", text: "three", attachments: [] });
    await waitFor(() => prompts2.length === 3);

    prompts2[0]!.reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } });
    prompts2[1]!.replyError(-32600, "steer 2 rejected");
    prompts2[2]!.notify(prompts2[2]!.sid, {
      sessionUpdate: "agent_message_chunk",
      messageId: "r3-msg",
      content: { type: "text", text: "STEER3_REPLY" },
    });
    prompts2[2]!.reply({ stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 2 } });

    await waitFor(() => ev2.find((e) => e.type === "turn.completed"));
    const steered3Idx = ev2.findIndex((e) => e.type === "input.steered" && e.inputId === "r3");
    const delta3Idx = ev2.findIndex((e) => e.type === "message.delta" && e.text === "STEER3_REPLY");
    assert.ok(steered3Idx >= 0 && delta3Idx > steered3Idx, "input.steered(#3) must precede #3 message.delta");
    assert.ok(ev2.some((e) => e.type === "input.steerRejected" && e.inputId === "r2"));

    // 3) SessionManager: input.steerRejected must NOT mark an inline handoff package as confirmed.
    let c3 = 0;
    let failFirst!: (code: number, msg: string) => void;
    const {
      adapter: a3,
      db: db3,
      dir: dir3,
    } = createAdapter({
      onPrompt(_params, ctx) {
        c3++;
        if (c3 === 1) {
          failFirst = ctx.replyError;
        } else {
          ctx.replyError(-32600, "steer rejected before output");
        }
      },
    });
    const { orchestrator: orch3, run: run3 } = await startSessionManager(a3, db3, dir3, "h");
    run3({ type: "project.create", projectId: "p3", name: "p3", path: dir3 });
    // Seed an earlier turn from another provider so antigravity's first turn carries an inline handoff package.
    run3({
      type: "thread.create",
      threadId: "th-ho",
      projectId: "p3",
      title: "",
      model: { provider: "codex", model: "gpt-6-luna", effort: "low", speed: null, ultracode: false },
      permissionMode: "auto",
    });
    run3({ type: "thread.sendMessage", threadId: "th-ho", messageId: "prev-u", text: "prior context" });
    const prevTurnId = orch3.readModel.activeTurn("th-ho")!.id;
    run3({
      type: "turn.markStarted",
      threadId: "th-ho",
      turnId: prevTurnId,
      nativeTurnId: "n0",
      conversation: "codex-1",
    });
    run3({
      type: "item.record",
      threadId: "th-ho",
      turnId: prevTurnId,
      itemId: "prev-a",
      content: { kind: "assistant_message", text: "prior answer" },
    });
    run3({
      type: "turn.markCompleted",
      threadId: "th-ho",
      turnId: prevTurnId,
      status: "completed",
      error: null,
      usage: null,
    });

    // Switch to antigravity: turn 2 gets an inline handoff package.
    run3({ type: "thread.setModel", threadId: "th-ho", model: HYDROGEN_LOW });
    run3({ type: "thread.sendMessage", threadId: "th-ho", messageId: "ho-1", text: "continue" });
    await waitFor(() => c3 === 1 && orch3.readModel.activeTurn("th-ho")?.status === "running");

    run3({ type: "thread.sendMessage", threadId: "th-ho", messageId: "ho-2", text: "rejected steer" });
    run3({ type: "queue.sendNow", threadId: "th-ho", messageId: "ho-2" });
    await waitFor(() => {
      const q = orch3.readModel.queue("th-ho").find((e) => e.id === "ho-2");
      return q && q.steering === false;
    });

    // Fail turn 2 before any assistant output: handoff must remain uncertain (not confirmed by steerRejected).
    failFirst(-32603, "turn failed before output");
    await waitFor(() => {
      const t2 = orch3.readModel.history("th-ho", null, 50).turns.find((t) => t.ordinal === 2);
      return t2?.status === "failed";
    });
    const t2 = orch3.readModel.history("th-ho", null, 50).turns.find((t) => t.ordinal === 2);
    assert.equal(t2?.handoff?.uncertain, true, "input.steerRejected must not confirm an inline handoff package");
  });

  test("switching to plan mode denies pending write approvals and closes their cards", async () => {
    const { adapter, fake } = createAdapter({
      onPrompt(params, ctx) {
        const sid = String(params.sessionId);
        void (async () => {
          await ctx.askPermission(sid, {
            toolCallId: "w-old",
            name: "write_file",
            kind: "edit",
            args: { Path: "/tmp/a.txt" },
          });
          ctx.reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } });
        })();
      },
    });
    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-plan-tighten",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "ask",
      suco: null,
      onEvent: (e) => events.push(e),
    });

    await session.startTurn({ inputId: "p1", text: "write", attachments: [] });
    const opened = await waitFor(() => events.find((e) => e.type === "request.opened"));

    // Tighten to plan while write approval is still pending: must deny immediately and close the card.
    await session.setPermissionMode("plan");
    await waitFor(() => events.find((e) => e.type === "request.resolved" && e.requestId === opened.requestId));
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    assert.deepEqual(fake.instances[0]!.permissionResults[0]?.result, {
      outcome: { outcome: "selected", optionId: "deny" },
    });
    await assert.rejects(
      () => session.respondToRequest(opened.requestId, { kind: "approve", scope: "once" }),
      /no open request/,
    );
  });

  test("partial setModel failure rolls back model or invalidates session if rollback fails", async () => {
    let failRollback = false;
    const { adapter, fake } = createAdapter({
      onSetConfigOption(params) {
        if (params.configId === "thought_level" && params.value === "xhigh") {
          return { error: { code: -32602, message: "unsupported thought_level xhigh" } };
        }
        if (failRollback && params.configId === "model" && params.value === "gemini-4-hydrogen") {
          return { error: { code: -32603, message: "rollback failed" } };
        }
        return {};
      },
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-model-fail",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "ask",
      suco: null,
      onEvent: (e) => events.push(e),
    });

    // Case 1: thought_level fails, rollback to gemini-4-hydrogen succeeds -> session stays alive and ACP restored.
    await assert.rejects(() => session.setModel(modelSelection("gemini-4-neon", "xhigh")), /unsupported thought_level/);
    const acp = fake.instances[0]!;
    assert.deepEqual(configOptionPairs(acp, 2), [
      ["model", "gemini-4-hydrogen"],
      ["thought_level", "low"],
    ]);
    assert.equal(events.filter((e) => e.type === "session.failed").length, 0);

    // Case 2: rollback also fails -> session emits session.failed so SessionManager drops it.
    failRollback = true;
    await assert.rejects(() => session.setModel(modelSelection("gemini-4-neon", "xhigh")), /unsupported thought_level/);
    assert.equal(events.filter((e) => e.type === "session.failed").length, 1);
  });

  test("broken stdin pipe with pending permission does not hang turn or emit unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { adapter, fake } = createAdapter({
        onPrompt(params, ctx) {
          void ctx
            .askPermission(String(params.sessionId), {
              toolCallId: "perm-pipe",
              name: "run_command",
              kind: "execute",
              args: { CommandLine: "echo hi" },
            })
            .catch(() => {});
        },
      });
      const events: HarnessEvent[] = [];
      const session = await adapter.openSession({
        threadId: "t-pipe",
        cwd: "/tmp",
        resume: null,
        selection: HYDROGEN_LOW,
        permissionMode: "ask",
        suco: null,
        onEvent: (e) => events.push(e),
      });

      await session.startTurn({ inputId: "b1", text: "hello", attachments: [] });
      await waitFor(() => events.find((e) => e.type === "request.opened"));
      // Simulate async EPIPE on stdin while a permission request is pending and child process has not exited yet.
      fake.instances[0]!.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      const failed = await waitFor(() => events.find((e) => e.type === "session.failed"));
      assert.match(failed.message, /EPIPE/);
      await flushAcp();
      assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${String(unhandled[0])}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("detect() reuses probedVersion, gates mutations behind beforeCommit (including non-ready), and injects AGY_CLI_DISABLE_AUTO_UPDATE for ACP", async () => {
    const { mkdirSync } = await import("node:fs");
    const dir = makeTempDir("suco-agy-before-commit-");
    dirs.push(dir);
    const optionHome = join(dir, "option-home");
    const launchHome = join(dir, "launch-home");
    mkdirSync(join(optionHome, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(optionHome, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: { docs: { command: "node", env: { KEY: "opt-secret" } }, off: { disabled: true } },
      }),
    );
    const callsLog = join(dir, "calls.log");
    const loginFile = join(dir, "login.txt");
    writeFileSync(loginFile, "Signed in as alice@example.com (Google OAuth).");
    const fakeBin = join(dir, "agy");
    writeFileSync(
      fakeBin,
      `#!/bin/sh
echo "$*|DISABLE=\${AGY_CLI_DISABLE_AUTO_UPDATE-__UNSET__}" >> "${callsLog}"
case "$*" in
  --version) echo "1.6.5";;
  "acp --help") echo "Usage: agy acp [flags]";;
  "login --status") /bin/cat "${loginFile}";;
  models) printf "gemini-4-hydrogen-low  Gemini Hydrogen Low\\n";;
  "plugin list --json") echo "[]";;
  *) exit 2;;
esac
`,
    );
    chmodSync(fakeBin, 0o755);
    const db = openDatabase(join(dir, "state.sqlite"));
    const processes = new ProcessSupervisor(db, () => {});
    const acpEnvs: NodeJS.ProcessEnv[] = [];
    const logs: unknown[][] = [];
    const fakeAcp = createFakeAcp();
    const adapter = new AntigravityAdapter({
      processes,
      log: (...args) => logs.push(args),
      path: async () => dir,
      clientVersion: "0.2.0-test",
      home: optionHome,
      transportFactory: (opts) => {
        acpEnvs.push(opts.env);
        return fakeAcp.factory(opts);
      },
    });
    cleanups.push(async () => {
      await adapter.close();
      db.close();
    });

    const launch = {
      source: "custom" as const,
      command: fakeBin,
      argsPrefix: [] as const,
      displayPath: fakeBin,
      managedVersion: null,
    };
    const seen: Array<{ state: string; accountKey: string | null }> = [];
    const first = await adapter.detect({
      launch,
      probedVersion: "1.6.5",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return true;
      },
    });
    assert.equal(first.state, "ready");
    assert.deepEqual(seen.at(-1), { state: "ready", accountKey: "email:alice@example.com" });
    const discovered = await adapter.discover();
    assert.ok(adapter.modelInfo("gemini-4-hydrogen"));
    assert.equal(adapter.listsConfiguredMcp, true);
    assert.equal(adapter.capabilities.mcpStatus, false);
    assert.deepEqual(discovered.configuredMcp, {
      state: "ok",
      servers: [
        { name: "docs", enabled: true },
        { name: "off", enabled: false },
      ],
    });
    assert.doesNotMatch(JSON.stringify(discovered), /opt-secret/);

    // Verify ACP process env receives AGY_CLI_DISABLE_AUTO_UPDATE=true.
    const session = await adapter.openSession({
      threadId: "t-env",
      cwd: dir,
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: () => {},
    });
    assert.equal(acpEnvs[0]?.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    await session.close();

    // Returning false on non-ready or account change leaves previous binding, setup, and models intact.
    writeFileSync(loginFile, "Not signed in.");
    const signedOut = await adapter.detect({
      launch,
      probedVersion: "1.6.5",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(signedOut.state, "not_logged_in");
    assert.deepEqual(seen.at(-1), { state: "not_logged_in", accountKey: null });
    assert.equal(adapter.executable(), fakeBin);
    assert.ok(adapter.modelInfo("gemini-4-hydrogen"));

    const missing = await adapter.detect({
      launch: null,
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(missing.state, "not_installed");
    assert.equal(adapter.executable(), fakeBin);
    assert.ok(adapter.modelInfo("gemini-4-hydrogen"));

    // Account switch where beforeCommit allows commit, then isCurrentInstallation flips false -> refuses adoption.
    writeFileSync(loginFile, "Signed in as carol@example.com (Google OAuth).");
    const staleInstall = await adapter.detect({
      launch,
      probedVersion: "1.6.5",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return true;
      },
      isCurrentInstallation: () => false,
    });
    assert.equal(staleInstall.state, "ready");
    assert.deepEqual(seen.at(-1), { state: "ready", accountKey: "email:carol@example.com" });
    assert.equal(adapter.executable(), fakeBin);
    assert.ok(adapter.modelInfo("gemini-4-hydrogen"), "stale installation must keep previous binding and catalog");

    // Account switch where beforeCommit closes the adapter and allows commit.
    mkdirSync(join(launchHome, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(launchHome, ".gemini", "config", "mcp_config.json"),
      '{"mcpServers":{"bad":{"command":"launch-secret","disabled":"yes"}}}',
    );
    writeFileSync(loginFile, "Signed in as bob@example.com (Google OAuth).");
    const switched = await adapter.detect({
      launch: { ...launch, env: { HOME: launchHome } },
      probedVersion: "1.6.5",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        await adapter.close();
        return true;
      },
    });
    assert.equal(switched.state, "ready");
    assert.deepEqual(seen.at(-1), { state: "ready", accountKey: "email:bob@example.com" });
    assert.equal(adapter.executable(), fakeBin);
    assert.equal(adapter.modelInfo("gemini-4-hydrogen"), undefined);

    logs.length = 0;
    const afterSwitch = await adapter.discover();
    assert.deepEqual(afterSwitch.configuredMcp, { state: "error" });
    assert.equal(afterSwitch.models.length, 1);
    assert.doesNotMatch(JSON.stringify({ afterSwitch, logs }), /launch-secret|mcp_config\.json/);

    const logged = readFileSync(callsLog, "utf8").trim().split("\n");
    assert.ok(
      !logged.some((line) => line.startsWith("--version|") || line.startsWith("acp --help|") || line.startsWith("mcp")),
    );
    assert.ok(logged.every((line) => line.endsWith("|DISABLE=true")));
  });

  test("forceStop returns restart when session/close fails and restart() recovers cleanly", async () => {
    const { adapter, fake } = createAdapter({
      onPrompt() {
        // intentionally never replies
      },
      async onCloseSession() {
        throw new Error("hung session");
      },
    });
    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-force",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: (e) => events.push(e),
    });
    await session.startTurn({ inputId: "f1", text: "hang forever", attachments: [] });
    const forceResult = await session.forceStop();
    assert.equal(forceResult, "restart");
    await adapter.restart();
    const reopened = await adapter.openSession({
      threadId: "t-force",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: () => {},
    });
    assert.equal(fake.instances.length, 2);
    assert.ok(reopened.nativeThreadId);
  });

  test("ACP commands belong to the native session, including early updates, replacements and clears", async () => {
    const { adapter, fake } = createAdapter({});
    const cwd = makeTempDir("suco-agy-cmd-");
    dirs.push(cwd);
    const reports: [string, string[]][] = [];
    for (const threadId of ["one", "two"]) {
      await adapter.openSession({
        threadId,
        cwd,
        resume: null,
        selection: HYDROGEN_LOW,
        permissionMode: "ask",
        suco: null,
        onEvent: (event) => {
          if (event.type === "commands.updated") reports.push([threadId, event.names]);
        },
      });
    }
    const names = async (id: string) =>
      (await adapter.skillDiscovery.discover({ cwd: cwd, nativeThreadId: id })).skills.map((c) => c.name);
    const update = (id: string, availableCommands: unknown) =>
      fake.instances[0]!.sendNotification("session/update", {
        sessionId: id,
        update: { sessionUpdate: "available_commands_update", availableCommands },
      });
    assert.deepEqual(await names("sess-1"), ["plan"]);
    update("sess-1", [{ name: "/review", description: "Review", input: { hint: "<branch>" } }]);
    update("sess-2", [{ name: "other" }]);
    update("unknown", [{ name: "unbound" }]);
    await setImmediate();
    const first = await adapter.skillDiscovery.discover({ cwd: cwd, nativeThreadId: "sess-1" });
    assert.deepEqual(
      first.skills.map((c) => [c.name, c.argumentHint]),
      [["review", "<branch>"]],
    );
    first.skills.length = 0;
    for (const invalid of [null, undefined, [{}], [{ name: "/" }]]) update("sess-1", invalid);
    await setImmediate();
    assert.deepEqual(await names("sess-1"), ["review"]);
    assert.deepEqual(await names("sess-2"), ["other"]);
    update("sess-1", []);
    await setImmediate();
    assert.deepEqual(
      reports.filter(([thread]) => thread === "one"),
      [
        ["one", ["plan"]],
        ["one", ["review"]],
        ["one", []],
      ],
    );
    assert.deepEqual(await names("sess-1"), []);
    assert.deepEqual(await names("sess-2"), ["other"]);
  });

  test("tightening from full stops auto-approving before set_mode resolves (and on failure), while loosening waits for ACP", async () => {
    let holdSetMode = false;
    let releaseSetMode: (() => void) | null = null;
    let rejectSetMode: ((code: number, message: string) => void) | null = null;
    let askWrite!: () => Promise<unknown>;

    const { adapter, fake } = createAdapter({
      onSetMode(_params, ctx) {
        if (!holdSetMode) {
          ctx.reply({});
          return;
        }
        releaseSetMode = () => ctx.reply({});
        rejectSetMode = (code, message) => ctx.replyError(code, message);
      },
      onPrompt(params, ctx) {
        const sid = String(params.sessionId);
        askWrite = () =>
          ctx.askPermission(sid, {
            toolCallId: `w-${Date.now()}`,
            name: "write_file",
            kind: "edit",
            args: { Path: "/tmp/protected.txt" },
          });
      },
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-r1-1",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "full",
      suco: null,
      onEvent: (e) => events.push(e),
    });

    await session.startTurn({ inputId: "i1", text: "edit", attachments: [] });
    await waitFor(() => Boolean(askWrite));

    // 1. Tightening full -> ask while session/set_mode is still in flight: must ask the user instead of auto-approving.
    holdSetMode = true;
    const toAsk = session.setPermissionMode("ask");
    await waitFor(() => Boolean(releaseSetMode));

    const writeDuringAskTighten = askWrite();
    const askReq = await waitFor(() => events.find((e) => e.type === "request.opened"));
    assert.equal(fake.instances[0]!.permissionResults.length, 0, "must not auto-approve during full -> ask");
    assert.equal(askReq.request.kind === "tool_approval" && askReq.request.effectivePermissionMode, "ask");
    await session.respondToRequest(askReq.requestId, { kind: "deny", message: null });
    await writeDuringAskTighten;
    assert.deepEqual(fake.instances[0]!.permissionResults.at(-1)?.result, {
      outcome: { outcome: "selected", optionId: "deny" },
    });
    releaseSetMode!();
    releaseSetMode = null;
    rejectSetMode = null;
    assert.deepEqual(await toAsk, { current: "ask", next: "ask" });

    // 2. Loosening ask -> full while session/set_mode is still in flight: must keep asking until ACP confirms.
    events.length = 0;
    fake.instances[0]!.permissionResults.length = 0;
    const toFull = session.setPermissionMode("full");
    await waitFor(() => Boolean(releaseSetMode));

    const writeDuringLoosen = askWrite();
    const loosenReq = await waitFor(() => events.find((e) => e.type === "request.opened"));
    assert.equal(fake.instances[0]!.permissionResults.length, 0, "must not auto-approve before ACP confirms full");
    await session.respondToRequest(loosenReq.requestId, { kind: "approve", scope: "once" });
    await writeDuringLoosen;
    releaseSetMode!();
    releaseSetMode = null;
    rejectSetMode = null;
    assert.deepEqual(await toFull, { current: "full", next: "full" });

    // 3. Tightening full -> plan while session/set_mode is still in flight: must hard-deny immediately.
    events.length = 0;
    fake.instances[0]!.permissionResults.length = 0;
    const toPlan = session.setPermissionMode("plan");
    await waitFor(() => Boolean(releaseSetMode));

    await askWrite();
    assert.equal(events.filter((e) => e.type === "request.opened").length, 0);
    assert.deepEqual(fake.instances[0]!.permissionResults.at(-1)?.result, {
      outcome: { outcome: "selected", optionId: "deny" },
    });
    releaseSetMode!();
    releaseSetMode = null;
    rejectSetMode = null;
    assert.deepEqual(await toPlan, { current: "plan", next: "plan" });

    // 4. Failed tightening full -> ask still keeps local ask guard rather than reverting to full auto-approval.
    holdSetMode = false;
    await session.setPermissionMode("full");
    events.length = 0;
    fake.instances[0]!.permissionResults.length = 0;
    holdSetMode = true;
    const failingTighten = session.setPermissionMode("ask");
    await waitFor(() => Boolean(rejectSetMode));
    rejectSetMode!(-32603, "set_mode failed");
    await assert.rejects(() => failingTighten, /set_mode failed/);

    const writeAfterFailedTighten = askWrite();
    const guardReq = await waitFor(() => events.find((e) => e.type === "request.opened"));
    assert.equal(fake.instances[0]!.permissionResults.length, 0, "failed tighten must preserve stricter guard");
    await session.respondToRequest(guardReq.requestId, { kind: "deny", message: null });
    await writeAfterFailedTighten;
  });
});

describe("AntigravityAdapter.complete", () => {
  test("closing cancels a completion still waiting for the client", async () => {
    const { adapter, fake } = createAdapter();
    const pending = adapter.complete("before close");
    await Promise.all([assert.rejects(pending, /adapter closed/), adapter.close()]);
    assert.equal(fake.instances.length, 0);
  });

  test("auto mode picks lightweight default, sets plan mode, concatenates chunks, closes session, and reuses ACP process", async () => {
    const { adapter, fake } = createAdapter({
      onPrompt: (params, ctx) => {
        const sid = String(params.sessionId);
        ctx.notify(sid, {
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "  排查 " },
        });
        ctx.notify(sid, {
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "连接重试  " },
        });
        ctx.reply({ stopReason: "end_turn" });
      },
    });

    const first = await adapter.complete("Summarize title");
    assert.equal(first, "排查 连接重试");

    const acp = fake.instances[0]!;
    const newCall = acp.calls.find((c) => c.method === "session/new")!;
    assert.notEqual(newCall.params.cwd, homedir(), "never uses user homedir as cwd");
    assert.ok(String(newCall.params.cwd).includes("suco-agy-complete-"));
    assert.deepEqual(newCall.params.mcpServers, []);
    assert.deepEqual(newCall.params._meta, {
      antigravity: { systemPrompt: { append: "Reply with plain text only. Do not call any tools." } },
    });

    const configCalls = acp.calls.filter((c) => c.method === "session/set_config_option");
    assert.deepEqual(
      configCalls.map((c) => [c.params.configId, c.params.value]),
      [
        ["model", "gemini-4-hydrogen"],
        ["thought_level", "low"],
      ],
    );
    assert.ok(acp.calls.some((c) => c.method === "session/set_mode" && c.params.modeId === "plan"));
    assert.ok(acp.calls.some((c) => c.method === "session/close" && c.params.sessionId === "sess-1"));

    // Second call with explicit orchestrator model (no thought_level) reuses the same ACP client.
    const second = await adapter.complete("Custom title", { model: "gemini-pro-orchestrator-neon", effort: null });
    assert.equal(second, "排查 连接重试");
    assert.equal(fake.instances.length, 1, "reuses single shared agy acp process");
    const secondConfigs = acp.calls
      .filter((c) => c.method === "session/set_config_option" && c.params.sessionId === "sess-2")
      .map((c) => [c.params.configId, c.params.value]);
    assert.deepEqual(secondConfigs, [["model", "gemini-pro-orchestrator-neon"]]);
    assert.ok(existsSync(String(newCall.params.cwd)));
    await adapter.close();
    assert.equal(existsSync(String(newCall.params.cwd)), false);
  });

  test("hard-denies any session/request_permission on the completion session", async () => {
    const { adapter, fake } = createAdapter({
      onPrompt: (params, ctx) => {
        const sid = String(params.sessionId);
        void ctx.askPermission(sid, { toolCallId: "tc-1", name: "Bash", kind: "execute" }).then(() => {
          ctx.notify(sid, {
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "安全标题" },
          });
          ctx.reply({ stopReason: "end_turn" });
        });
      },
    });
    const text = await adapter.complete("No tools please");
    assert.equal(text, "安全标题");
    assert.equal(fake.instances[0]!.permissionResults.length, 1);
    assert.deepEqual(fake.instances[0]!.permissionResults[0]!.result, {
      outcome: { outcome: "selected", optionId: "deny" },
    });
  });

  test("cancels and rejects immediately if an exempt tool_call notification arrives", async () => {
    const cancelled: string[] = [];
    const { adapter, fake } = createAdapter({
      onPrompt: (params, ctx) => {
        const sid = String(params.sessionId);
        ctx.notify(sid, {
          sessionUpdate: "tool_call",
          toolCallId: "tc-read",
          name: "read_file",
          status: "in_progress",
        });
      },
      onCancel: (sid) => cancelled.push(sid),
    });
    await assert.rejects(adapter.complete("No tools"), /forbidden tool "read_file"/);
    assert.deepEqual(cancelled, ["sess-1"]);
    assert.ok(fake.instances[0]!.calls.some((c) => c.method === "session/close" && c.params.sessionId === "sess-1"));
  });

  test("times out cleanly, sends session/cancel, and closes session", async () => {
    const cancelled: string[] = [];
    const { adapter, fake } = createAdapter(
      {
        onPrompt: () => {
          // Intentionally never reply to trigger timeout.
        },
        onCancel: (sid) => cancelled.push(sid),
      },
      { completeTimeoutMs: 100 },
    );
    await assert.rejects(adapter.complete("Slow title"), /timed out/);
    assert.deepEqual(cancelled, ["sess-1"]);
    assert.ok(fake.instances[0]!.calls.some((c) => c.method === "session/close" && c.params.sessionId === "sess-1"));
  });

  test("rejects immediately when agy acp exits mid-completion", async () => {
    const promptArrived = deferred();
    const { adapter, fake } = createAdapter({
      onPrompt: () => {
        promptArrived.resolve();
      },
    });
    const pending = adapter.complete("Crash mid turn");
    await promptArrived.promise;
    fake.instances[0]!.crash(1);
    await assert.rejects(pending, /exited|closed/i);
  });

  test("complete() rechecks authorizeNative after async setup and skips session/prompt while closing ephemeral session", async () => {
    let releaseMode!: () => void;
    let modeReached!: () => void;
    const modeReady = new Promise<void>((resolve) => {
      modeReached = resolve;
    });
    const { adapter, fake } = createAdapter({
      onSetMode: (_params, ctx) => {
        modeReached();
        releaseMode = () => ctx.reply({});
      },
    });
    let revoked = false;
    const authorizeNative = () => {
      if (revoked) throw new StructuredHostError("provider_rebind_required", "Account changed");
    };
    const pending = adapter.complete("Sensitive conversation excerpt", undefined, authorizeNative);
    await modeReady;
    revoked = true;
    releaseMode();
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof StructuredHostError && error.reason === "provider_rebind_required",
    );
    const calls = fake.instances[0]!.calls;
    assert.equal(
      calls.some((c) => c.method === "session/prompt"),
      false,
      "revoked authorizeNative must prevent session/prompt",
    );
    assert.ok(calls.some((c) => c.method === "session/close" && c.params.sessionId === "sess-1"));
  });
});

describe("AntigravitySession update_steps permissions and steer tracking", () => {
  test("auto-allows update_steps with allow_once across all modes and read-only side chat, never falls back to allow_always, and exempts pending from plan tightening", async () => {
    const modes: Array<{ mode: "plan" | "ask" | "auto" | "review" | "full"; side?: boolean }> = [
      { mode: "plan" },
      { mode: "ask" },
      { mode: "auto" },
      { mode: "review" },
      { mode: "full" },
      { mode: "plan", side: true },
    ];

    for (const { mode, side } of modes) {
      const { adapter, fake } = createAdapter({
        onPrompt(params, ctx) {
          const sid = String(params.sessionId);
          void (async () => {
            await ctx.askPermission(
              sid,
              {
                toolCallId: `step-${mode}`,
                name: "update_steps",
                args: { steps: [{ title: "执行中", status: "in_progress" }] },
              },
              [
                { optionId: "always-opt", name: "Always", kind: "allow_always" },
                { optionId: "once-opt", name: "Once", kind: "allow_once" },
                { optionId: "deny-opt", name: "Deny", kind: "reject_once" },
              ],
            );
            // Partial update omitting name/args still commits using args cached from permission request.
            ctx.notify(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: `step-${mode}`,
              status: "completed",
            });
            ctx.reply({ stopReason: "end_turn" });
          })();
        },
      });
      const events: HarnessEvent[] = [];
      const session = await adapter.openSession({
        threadId: `t-step-${mode}-${side ? "side" : "main"}`,
        cwd: "/tmp",
        resume: null,
        selection: HYDROGEN_LOW,
        permissionMode: mode,
        suco: null,
        ...(side ? { side: { mainNativeId: null, preface: null } } : {}),
        onEvent: (e) => events.push(e),
      });
      await session.startTurn({ inputId: "in-1", text: "go", attachments: [] });
      await waitFor(() => events.find((e) => e.type === "turn.completed"));
      assert.equal(events.filter((e) => e.type === "request.opened").length, 0, `${mode}/${side}: auto-allowed`);
      assert.deepEqual(fake.instances[0]!.permissionResults[0]?.result, {
        outcome: { outcome: "selected", optionId: "once-opt" },
      });
      assert.ok(events.some((e) => e.type === "checklist.updated"));
      assert.equal(events.filter((e) => e.type === "tool.started" || e.type === "tool.completed").length, 0);
    }

    // Without `allow_once`, NEVER auto-approves `allow_always` (even in `full` mode); falls back to asking user,
    // refuses to escalate `"once"` approval to `allow_always`, and allows explicit `"session"` approval even after tightening to `plan`.
    for (const initialMode of ["ask", "full"] as const) {
      let attempt = 0;
      const { adapter, fake } = createAdapter({
        onPrompt(params, ctx) {
          const sid = String(params.sessionId);
          attempt += 1;
          void (async () => {
            await ctx.askPermission(
              sid,
              {
                toolCallId: `step-no-once-${initialMode}-${attempt}`,
                name: "update_steps",
                args: { steps: [{ title: "需确认", status: "done" }] },
              },
              [
                { optionId: "always-opt", name: "Always", kind: "allow_always" },
                { optionId: "deny-opt", name: "Deny", kind: "reject_once" },
              ],
            );
            ctx.notify(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: `step-no-once-${initialMode}-${attempt}`,
              status: "completed",
            });
            ctx.reply({ stopReason: "end_turn" });
          })();
        },
      });
      const events: HarnessEvent[] = [];
      const session = await adapter.openSession({
        threadId: `t-step-no-once-${initialMode}`,
        cwd: "/tmp",
        resume: null,
        selection: HYDROGEN_LOW,
        permissionMode: initialMode,
        suco: null,
        onEvent: (e) => events.push(e),
      });

      // Turn 1: user picks `scope: "once"` when ACP only offers `allow_always` -> MUST deny instead of escalating to `allow_always`!
      await session.startTurn({ inputId: "in-1", text: "go", attachments: [] });
      const req1 = await waitFor(() => events.find((e) => e.type === "request.opened"));
      assert.equal(fake.instances[0]!.permissionResults.length, 0, `${initialMode}: must not auto-select allow_always`);
      await session.setPermissionMode("plan");
      assert.equal(events.filter((e) => e.type === "request.resolved").length, 0);
      await session.respondToRequest(req1.requestId, { kind: "approve", scope: "once" });
      await waitFor(() => events.find((e) => e.type === "turn.completed"));
      assert.deepEqual(fake.instances[0]!.permissionResults[0]?.result, {
        outcome: { outcome: "selected", optionId: "deny-opt" },
      });

      // Turn 2 (still in `plan` mode): explicit `scope: "session"` approval DOES select `allow_always`.
      events.length = 0;
      await session.startTurn({ inputId: "in-2", text: "go again", attachments: [] });
      const req2 = await waitFor(() => events.find((e) => e.type === "request.opened"));
      await session.respondToRequest(req2.requestId, { kind: "approve", scope: "session" });
      await waitFor(() => events.find((e) => e.type === "turn.completed"));
      assert.deepEqual(fake.instances[0]!.permissionResults[1]?.result, {
        outcome: { outcome: "selected", optionId: "always-opt" },
      });
      assert.ok(events.some((e) => e.type === "checklist.updated"));
    }

    // When ACP offers only `allow_always` and `reject_always` (neither `allow_once` nor `reject_once`),
    // a user's `"once"` approval MUST resolve as `cancelled` rather than `reject_always` or `allow_always`.
    const { adapter: cancelAdapter, fake: cancelFake } = createAdapter({
      onPrompt(params, ctx) {
        const sid = String(params.sessionId);
        void (async () => {
          await ctx.askPermission(
            sid,
            {
              toolCallId: "step-only-always",
              name: "update_steps",
              args: { steps: [{ title: "仅持久选项", status: "done" }] },
            },
            [
              { optionId: "always-opt", name: "Always", kind: "allow_always" },
              { optionId: "allow", name: "Never", kind: "reject_always" },
            ],
          );
          ctx.reply({ stopReason: "end_turn" });
        })();
      },
    });
    const cancelEvents: HarnessEvent[] = [];
    const cancelSession = await cancelAdapter.openSession({
      threadId: "t-step-only-always",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "ask",
      suco: null,
      onEvent: (e) => cancelEvents.push(e),
    });
    await cancelSession.startTurn({ inputId: "in-1", text: "go", attachments: [] });
    const cancelReq = await waitFor(() => cancelEvents.find((e) => e.type === "request.opened"));
    await cancelSession.respondToRequest(cancelReq.requestId, { kind: "approve", scope: "once" });
    await waitFor(() => cancelEvents.find((e) => e.type === "turn.completed"));
    assert.deepEqual(cancelFake.instances[0]!.permissionResults[0]?.result, {
      outcome: { outcome: "cancelled" },
    });
  });

  test("pre-steer update_steps completion does not falsely confirm a concurrent steer", async () => {
    let promptCount = 0;
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    let notifyRef!: (sid: string, update: Record<string, unknown>) => void;
    let sidRef = "";

    const { adapter } = createAdapter({
      onPrompt(params, ctx) {
        promptCount += 1;
        sidRef = String(params.sessionId);
        notifyRef = ctx.notify;
        if (promptCount === 1) {
          ctx.notify(sidRef, {
            sessionUpdate: "tool_call",
            toolCallId: "pre-step",
            name: "update_steps",
            status: "in_progress",
            args: { steps: [{ title: "旧步骤", status: "in_progress" }] },
          });
          resolveFirst = () => ctx.reply({ stopReason: "end_turn" });
        } else {
          resolveSecond = () => ctx.reply({ stopReason: "end_turn" });
        }
      },
    });

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-step-steer",
      cwd: "/tmp",
      resume: null,
      selection: HYDROGEN_LOW,
      permissionMode: "auto",
      suco: null,
      onEvent: (e) => events.push(e),
    });

    await session.startTurn({ inputId: "m1", text: "first", attachments: [] });
    await waitFor(() => promptCount === 1);
    await session.steerTurn!({ inputId: "m2", text: "steer", attachments: [] });
    await waitFor(() => promptCount === 2);

    // Prompt #1 resolves early; then pre-step completes -> must NOT confirm steer m2 yet!
    resolveFirst();
    await flushAcp();
    notifyRef(sidRef, {
      sessionUpdate: "tool_call_update",
      toolCallId: "pre-step",
      status: "completed",
    });
    await waitFor(() => events.find((e) => e.type === "checklist.updated"));
    await flushAcp();
    assert.equal(events.filter((e) => e.type === "input.steered").length, 0);

    // Brand-new message chunk from prompt #2 confirms steer m2.
    notifyRef(sidRef, {
      sessionUpdate: "agent_message_chunk",
      messageId: "post-m",
      content: { type: "text", text: "收到" },
    });
    await waitFor(() => events.find((e) => e.type === "input.steered" && e.inputId === "m2"));
    resolveSecond();
    await waitFor(() => events.find((e) => e.type === "turn.completed"));
  });
});

test("the device grant is checked after asynchronous ACP prompt preparation for starts and steers", async () => {
  const { adapter, fake } = createAdapter({ onPrompt() {} });
  const events: HarnessEvent[] = [];
  const session = await adapter.openSession({
    threadId: "t-auth",
    cwd: "/tmp",
    resume: null,
    selection: HYDROGEN_LOW,
    permissionMode: "ask",
    suco: null,
    onEvent: (e) => events.push(e),
  });
  const input = { inputId: "m", text: "hello", attachments: [] };
  let active = true;
  const check = () => {
    if (!active) throw new Error("device revoked");
  };
  const pending = session.startTurn(input, check);
  active = false;
  await assert.rejects(pending, /device revoked/);
  assert.ok(!events.some((event) => event.type === "turn.started"));
  await session.startTurn({ ...input, inputId: "allowed" });
  active = true;
  const steering = session.steerTurn!({ ...input, inputId: "steer" }, check);
  active = false;
  await assert.rejects(steering, /device revoked/);
  assert.equal(fake.instances[0]!.calls.filter((c) => c.method === "session/prompt").length, 1);
});

test("Antigravity sends text only after an external skill symlink is retargeted", async (t) => {
  const { mkdirSync, symlinkSync, unlinkSync } = await import("node:fs");
  const root = makeTempDir("suco-agy-outbound-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  const linkDir = join(workspace, ".agents/skills");
  mkdirSync(linkDir, { recursive: true });
  mkdirSync(join(root, "hub-a"), { recursive: true });
  mkdirSync(join(root, "hub-b"), { recursive: true });
  writeFileSync(join(root, "hub-a/SKILL.md"), "---\nname: ext\ndescription: A\n---\n");
  writeFileSync(join(root, "hub-b/SKILL.md"), "---\nname: ext\ndescription: B\n---\n");
  symlinkSync(join(root, "hub-a"), join(linkDir, "ext"));

  const seenPrompts: Array<Record<string, unknown>> = [];
  const { adapter } = createAdapter(
    {
      onPrompt(params, ctx) {
        seenPrompts.push(params);
        ctx.reply({ stopReason: "end_turn" });
      },
    },
    { home: root },
  );

  const initial = await adapter.skillDiscovery.discover({ cwd: workspace });
  const extCmd = initial.skills.find((c) => c.kind === "skill" && c.name === "ext");
  assert.ok(extCmd && extCmd.identity);

  const session = await adapter.openSession({
    threadId: "t-agy-verify",
    cwd: workspace,
    resume: null,
    selection: HYDROGEN_LOW,
    permissionMode: "ask",
    suco: null,
    onEvent: () => {},
  });

  // Retarget symlink while message was queued
  unlinkSync(join(linkDir, "ext"));
  symlinkSync(join(root, "hub-b"), join(linkDir, "ext"));

  const text = "$ext run this";
  await session.startTurn({
    inputId: "m-retarget",
    text,
    skills: [
      {
        start: 0,
        end: 4,
        name: "ext",
        identity: extCmd.identity,
      },
    ],
    attachments: [],
  });
  await waitFor(() => seenPrompts.length === 1);
  assert.deepEqual(seenPrompts[0]!.prompt, [{ type: "text", text }]);
  await session.close();
});

test("setModel skips thought_level when effort is null, ignores INVALID_PARAMS only for auto sources, and keeps rollback state clean", async () => {
  const { adapter, fake } = createAdapter({
    onSetConfigOption(params) {
      if (params.configId === "model" && params.value === "gemini-4-neon") {
        return modelConfigResult("gemini-4-neon", { currentValue: "medium", options: ["low", "medium", "high"] });
      }
      if (params.configId === "model" && params.value === "gemini-4-stale") {
        // Mismatched model in configOptions must NOT leak previous model's thought_level.
        return modelConfigResult("gemini-4-neon", { currentValue: "high", options: ["low", "medium", "high"] });
      }
      if (params.configId === "thought_level" && params.value === "xhigh") {
        return { error: { code: -32602, message: "unsupported thought_level xhigh" } };
      }
      return { result: {} };
    },
  });

  const events: HarnessEvent[] = [];
  const session = await adapter.openSession({
    threadId: "t-effort-modes",
    cwd: "/tmp",
    resume: null,
    selection: modelSelection("gemini-4-neon"),
    effortSource: "unspecified",
    permissionMode: "ask",
    suco: null,
    onEvent: (e) => events.push(e),
  });

  const acp = fake.instances[0]!;
  // effort === null skips sending thought_level, and records matching confirmed effort from modelRes.configOptions.
  assert.deepEqual(configOptionPairs(acp), [["model", "gemini-4-neon"]]);
  assert.deepEqual(session.resolvedEffort?.(), { effort: "medium", source: "provider_default" });

  // Automatic source (`override_provider`) ignores INVALID_PARAMS and falls back to confirmed effort.
  await session.setModel(modelSelection("gemini-4-neon", "xhigh"), { effortSource: "override_provider" });
  assert.deepEqual(session.resolvedEffort?.(), { effort: "medium", source: "provider_default" });

  // Mismatched model in configOptions never leaks another model's thought_level.
  await session.setModel(modelSelection("gemini-4-stale"), { effortSource: "unspecified" });
  assert.deepEqual(session.resolvedEffort?.(), { effort: null, source: "unspecified" });

  // Explicit source NEVER ignores INVALID_PARAMS, rolls back to previous model cleanly, and emits zero intermediate events.
  await session.setModel(modelSelection("gemini-4-neon", "high"), { effortSource: "explicit" });
  const eventsBeforeRollback = events.length;
  await assert.rejects(
    () => session.setModel(modelSelection("gemini-4-carbon", "xhigh"), { effortSource: "explicit" }),
    /unsupported thought_level xhigh/,
  );
  assert.equal(events.length, eventsBeforeRollback, "rollback emits no intermediate HarnessEvents");
  assert.deepEqual(session.resolvedEffort?.(), { effort: "high", source: "explicit" });
  assert.deepEqual(configOptionPairs(acp, 2), [
    ["model", "gemini-4-neon"],
    ["thought_level", "high"],
  ]);
});

test("R1-3: setModel rejects explicit effort and rolls back when ACP lacks thought_level or model has empty efforts, while auto skips cleanly", async () => {
  const { adapter, fake } = createAdapter({
    onSetConfigOption(params) {
      if (params.configId === "model" && params.value === "gemini-4-neon") {
        return modelConfigResult("gemini-4-neon", { currentValue: "medium", options: ["low", "medium", "high"] });
      }
      if (params.configId === "model" && params.value === "gemini-no-thought") {
        // ACP advertises no thought_level option at all -> #supportsThoughtLevel becomes false.
        return modelConfigResult("gemini-no-thought");
      }
      if (params.configId === "model" && params.value === "gemini-empty-thought") {
        // ACP advertises thought_level with empty options -> #supportsThoughtLevel becomes false.
        return modelConfigResult("gemini-empty-thought", { options: [] });
      }
      if (params.configId === "model" && params.value === "gemini-pro-orchestrator") {
        return modelConfigResult("gemini-pro-orchestrator");
      }
      return { result: {} };
    },
  });

  const session = await adapter.openSession({
    threadId: "t-r1-3",
    cwd: "/tmp",
    resume: null,
    selection: modelSelection("gemini-4-neon", "high"),
    effortSource: "explicit",
    permissionMode: "ask",
    suco: null,
    onEvent: () => {},
  });
  const acp = fake.instances[0]!;
  assert.deepEqual(session.resolvedEffort?.(), { effort: "high", source: "explicit" });

  // 1. Explicit effort rejected and rolled back when ACP configOptions omits thought_level (even if catalog unknown).
  await assert.rejects(
    () => session.setModel(modelSelection("gemini-no-thought", "high"), { effortSource: "explicit" }),
    /gemini-no-thought has no effort high/,
  );
  assert.deepEqual(session.resolvedEffort?.(), { effort: "high", source: "explicit" });
  assert.deepEqual(configOptionPairs(acp, 2), [
    ["model", "gemini-4-neon"],
    ["thought_level", "high"],
  ]);

  // 2. Explicit effort rejected and rolled back when ACP configOptions reports empty thought_level options.
  await assert.rejects(
    () => session.setModel(modelSelection("gemini-empty-thought", "low"), { effortSource: "explicit" }),
    /gemini-empty-thought has no effort low/,
  );
  assert.deepEqual(session.resolvedEffort?.(), { effort: "high", source: "explicit" });

  // 3. Explicit effort rejected and rolled back on orchestrator model.
  await assert.rejects(
    () => session.setModel(modelSelection("gemini-pro-orchestrator", "medium"), { effortSource: "explicit" }),
    /gemini-pro-orchestrator has no effort medium/,
  );
  assert.deepEqual(session.resolvedEffort?.(), { effort: "high", source: "explicit" });

  // 4. Automatic source (`override_provider`) skips cleanly without sending thought_level or throwing.
  const callsBeforeAuto = acp.calls.length;
  await session.setModel(modelSelection("gemini-no-thought", "high"), { effortSource: "override_provider" });
  assert.deepEqual(
    acp.calls.slice(callsBeforeAuto).map((c) => [c.params.configId, c.params.value]),
    [["model", "gemini-no-thought"]],
  );
  assert.deepEqual(session.resolvedEffort?.(), { effort: null, source: "unspecified" });
});

test("R2-1: AntigravityAdapter.openSession checks authorizeNative before session/new and initializeSettings", async () => {
  let revoked = false;
  let authChecks = 0;
  const { adapter, fake } = createAdapter({
    onInitialize() {
      revoked = true;
    },
  });
  await assert.rejects(
    () =>
      adapter.openSession({
        threadId: "t-auth",
        cwd: "/tmp",
        resume: null,
        selection: modelSelection("gemini-4-hydrogen"),
        permissionMode: "ask",
        suco: null,
        authorizeNative: () => {
          authChecks++;
          if (revoked) throw new Error("device revoked during initialize");
        },
        onEvent: () => {},
      }),
    /device revoked during initialize/,
  );
  assert.ok(authChecks >= 2, "authorizeNative must be checked before and after ACP initialize");
  const methods = fake.instances[0]!.calls.map((c) => c.method);
  assert.deepEqual(
    methods.filter((m) => m !== "initialize"),
    [],
    "no session/new, session/set_config_option, or session/set_mode may be sent after revocation",
  );

  // Also cover revocation during `session/set_config_option("model")`: must NOT send `thought_level` or `session/set_mode`.
  let revokedOnModel = false;
  const { adapter: adapter2, fake: fake2 } = createAdapter({
    onSetConfigOption(params) {
      if (params.configId === "model") revokedOnModel = true;
      return modelConfigResult(String(params.value ?? ""), {
        currentValue: "medium",
        options: ["low", "medium", "high"],
      });
    },
  });
  await assert.rejects(
    () =>
      adapter2.openSession({
        threadId: "t-auth-model",
        cwd: "/tmp",
        resume: null,
        selection: modelSelection("gemini-4-hydrogen", "high"),
        permissionMode: "ask",
        suco: null,
        authorizeNative: () => {
          if (revokedOnModel) throw new Error("device revoked during model set");
        },
        onEvent: () => {},
      }),
    /device revoked during model set/,
  );
  const calls2 = fake2.instances[0]!.calls;
  assert.deepEqual(
    calls2.map((c) => (c.method === "session/set_config_option" ? `config:${String(c.params.configId)}` : c.method)),
    ["initialize", "session/new", "config:model", "session/close"],
    "revocation during model set must block thought_level and session/set_mode and clean up via session/close",
  );
});
