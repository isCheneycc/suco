import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, test } from "node:test";
import { type ModelInfo, type ModelSelection, type PermissionMode, UnsupportedEffortError } from "@suco/protocol";
import { StructuredHostError } from "../../errors.ts";
import { makeTempDir } from "../../temp.ts";
import { deferred } from "../../testing/fixtures.ts";
import { AcpJsonRpcClient, type AcpTransport } from "../acp/jsonRpcClient.ts";
import {
  type HarnessEvent,
  LaunchPermissionChanged,
  type OpenSessionInput,
  RequestDeliveryError,
} from "../contract.ts";
import { GROK_ACP_ERROR_CODES, type GrokSessionOpenResult } from "./protocol.ts";
import { GrokSession, type GrokSessionHost } from "./session.ts";

interface FakeSessionServer {
  transport: AcpTransport;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  timeline: string[];
  sendNotification: (method: string, params: Record<string, unknown>) => void;
  sendServerRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  crash: (code?: number) => void;
  killAttempts: number;
  closeCalls: number;
  prepareCloseCalls: number;
  isCliExited: () => boolean;
  isReclaimed: () => boolean;
  setToolGroupsSurvive: (survive: boolean) => void;
}

interface FakeSessionBehavior {
  onSetModel?: (
    params: Record<string, unknown>,
    ctx: {
      reply: (result: unknown) => void;
      replyError: (code: number, message: string) => void;
      notify: (u: Record<string, unknown>) => void;
    },
  ) => void | { error?: { code: number; message: string }; result?: unknown };
  onSetConfigOption?: (
    params: Record<string, unknown>,
    ctx: {
      reply: (result: unknown) => void;
      replyError: (code: number, message: string) => void;
      notify: (u: Record<string, unknown>) => void;
    },
  ) => void | { error?: { code: number; message: string }; result?: unknown };
  onSetMode?: (
    params: Record<string, unknown>,
    ctx: {
      reply: (result: unknown) => void;
      replyError: (code: number, message: string) => void;
      notify: (u: Record<string, unknown>) => void;
    },
  ) => void | { error?: { code: number; message: string }; result?: unknown };
  onPrompt?: (
    params: Record<string, unknown>,
    ctx: {
      reply: (result: unknown) => void;
      replyError: (code: number, message: string) => void;
      notify: (update: Record<string, unknown>) => void;
      askPermission: (
        toolCall: Record<string, unknown>,
        options?: unknown[],
        sessionId?: string | null,
      ) => Promise<unknown>;
      sendServerRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    },
  ) => void;
  onCancel?: (sessionId: string) => void;
  onCloseSession?: (sessionId: string) => Promise<void> | void;
}

function createFakeServer(sessionId: string, behavior: FakeSessionBehavior = {}): FakeSessionServer {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  let resolveExited!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    resolveExited = resolve;
  });
  let cliExited = false;
  let reclaimed = false;
  let toolGroupsSurvive = false;
  let serverReqId = 5000;
  const pendingServerReqs = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const exitCli = (code = 0) => {
    if (cliExited) return;
    cliExited = true;
    serverToClient.end();
    clientToServer.end();
    resolveExited({ code, signal: null });
  };

  const sendFrame = (frame: object) => {
    if (cliExited) return;
    serverToClient.write(`${JSON.stringify(frame)}\n`);
  };

  const server: FakeSessionServer = {
    calls: [],
    timeline: [],
    killAttempts: 0,
    closeCalls: 0,
    prepareCloseCalls: 0,
    isCliExited: () => cliExited,
    isReclaimed: () => reclaimed,
    setToolGroupsSurvive(survive: boolean) {
      toolGroupsSurvive = survive;
    },
    sendNotification(method, params) {
      sendFrame({ jsonrpc: "2.0", method, params });
    },
    sendServerRequest(method, params) {
      const id = serverReqId++;
      return new Promise((resolve, reject) => {
        pendingServerReqs.set(id, { resolve, reject });
        sendFrame({ jsonrpc: "2.0", id, method, params });
      });
    },
    crash(code = 1) {
      exitCli(code);
    },
    transport: {
      stdin: clientToServer,
      stdout: serverToClient,
      exited,
      async prepareClose() {
        server.prepareCloseCalls++;
        server.timeline.push("prepareClose");
      },
      async kill() {
        server.killAttempts++;
        server.timeline.push("kill");
        // Match real `grok/connection.ts`: `finally` stops the CLI main process even when tool groups linger!
        exitCli(0);
        if (toolGroupsSurvive) return false;
        reclaimed = true;
        return true;
      },
      async close() {
        server.closeCalls++;
        server.timeline.push("transport.close");
        if (!(await this.kill())) throw new Error("Grok tool processes are still running");
      },
    },
  };

  const notify = (update: Record<string, unknown>) => server.sendNotification("session/update", { sessionId, update });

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
    const method = msg.method ?? "";
    const params = msg.params ?? {};
    server.calls.push({ method, params });
    server.timeline.push(method);

    if (msg.id === undefined) {
      if (method === "session/cancel") behavior.onCancel?.(String(params.sessionId ?? ""));
      return;
    }

    const id = msg.id;
    const reply = (result: unknown) => sendFrame({ jsonrpc: "2.0", id, result });
    const replyError = (code: number, message: string) => sendFrame({ jsonrpc: "2.0", id, error: { code, message } });

    switch (method) {
      case "session/set_model": {
        if (behavior.onSetModel) {
          const custom = behavior.onSetModel(params, { reply, replyError, notify });
          if (custom !== undefined) {
            if (custom.error) replyError(custom.error.code, custom.error.message);
            else reply(custom.result ?? { _meta: {} });
          }
        } else {
          reply({ _meta: {} });
        }
        break;
      }
      case "session/set_config_option": {
        if (behavior.onSetConfigOption) {
          const custom = behavior.onSetConfigOption(params, { reply, replyError, notify });
          if (custom !== undefined) {
            if (custom.error) replyError(custom.error.code, custom.error.message);
            else reply(custom.result ?? { configOptions: [{ id: "reasoning_effort", currentValue: params.value }] });
          }
        } else {
          reply({ configOptions: [{ id: "reasoning_effort", currentValue: params.value }] });
        }
        break;
      }
      case "session/set_mode": {
        if (behavior.onSetMode) {
          const custom = behavior.onSetMode(params, { reply, replyError, notify });
          if (custom !== undefined) {
            if (custom.error) replyError(custom.error.code, custom.error.message);
            else reply(custom.result ?? {});
          }
        } else {
          reply({});
        }
        break;
      }
      case "session/close": {
        Promise.resolve(behavior.onCloseSession?.(String(params.sessionId ?? ""))).then(
          () => reply({}),
          (err: unknown) => replyError(-32603, String(err)),
        );
        break;
      }
      case "session/prompt": {
        if (behavior.onPrompt) {
          behavior.onPrompt(params, {
            reply,
            replyError,
            notify,
            askPermission: (toolCall, options, sid = sessionId) =>
              server.sendServerRequest("session/request_permission", {
                ...(sid !== null ? { sessionId: sid } : {}),
                toolCall,
                options: options ?? [
                  { optionId: "allow_once", kind: "allow_once" },
                  { optionId: "allow_always", kind: "allow_always" },
                  { optionId: "reject_once", kind: "reject_once" },
                ],
              }),
            sendServerRequest: (m, p) => server.sendServerRequest(m, p),
          });
        } else {
          notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } });
          reply({ stopReason: "end_turn", _meta: {} });
        }
        break;
      }
      default:
        replyError(-32601, `unknown method ${method}`);
    }
  });

  return server;
}

const DEFAULT_SELECTION: ModelSelection = {
  provider: "grok",
  model: "grok-4",
  effort: "low",
  speed: null,
  ultracode: false,
};

const CATALOG: ModelInfo[] = [
  {
    id: "grok-4",
    label: "Grok 4",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    defaultEffortSource: "provider_default",
    speeds: [],
    isDefault: true,
  },
  {
    id: "grok-4-b",
    label: "Grok 4 B",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    defaultEffortSource: "provider_default",
    speeds: [],
    isDefault: false,
  },
  {
    id: "grok-fast",
    label: "Grok Fast",
    efforts: [],
    defaultEffort: null,
    defaultEffortSource: null,
    speeds: [],
    isDefault: false,
  },
];

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

async function makeSession(
  options: {
    sessionId?: string;
    behavior?: FakeSessionBehavior;
    openResult?: GrokSessionOpenResult;
    selection?: ModelSelection;
    permissionMode?: PermissionMode;
    currentPermissionMode?: () => PermissionMode | null;
    suco?: OpenSessionInput["suco"];
    sucoServerName?: string | null;
    side?: OpenSessionInput["side"];
    onEvent?: (event: HarnessEvent, session: GrokSession) => void;
    controlTimeoutMs?: number;
    skipInit?: boolean;
  } = {},
) {
  const sessionId = options.sessionId ?? "grok-sess-1";
  const server = createFakeServer(sessionId, options.behavior);
  const token = options.suco?.token;
  const logs: string[] = [];
  const client = new AcpJsonRpcClient(
    server.transport,
    (...parts) => logs.push(parts.map(String).join(" ")),
    "grok agent stdio",
    token ? (text) => text.replaceAll(token, "[REDACTED]") : undefined,
  );
  const events: HarnessEvent[] = [];
  const forgotten: GrokSession[] = [];
  const closingIds: string[] = [];
  const host: GrokSessionHost = {
    modelInfo: (id) => CATALOG.find((m) => m.id === id),
    forget: (s) => forgotten.push(s),
    closing: (id) => closingIds.push(id),
    log: (...parts) => logs.push(parts.map(String).join(" ")),
  };
  const mode = options.permissionMode ?? "full";
  const input: OpenSessionInput = {
    threadId: "th-1",
    cwd: "/tmp",
    resume: null,
    selection: options.selection ?? DEFAULT_SELECTION,
    permissionMode: mode,
    currentPermissionMode: options.currentPermissionMode,
    suco:
      options.suco !== undefined
        ? options.suco
        : mode === "plan" || options.side
          ? null
          : {
              url: "http://127.0.0.1:41234/mcp",
              token: "secret-bearer-token-xyz",
              instructions: "Suco tools instructions.",
            },
    ...(options.side ? { side: options.side } : {}),
    onEvent: (e) => {
      events.push(e);
      options.onEvent?.(e, session);
    },
  };
  const session = new GrokSession({
    host,
    client,
    sessionId,
    input,
    openResult: options.openResult ?? {
      sessionId,
      modes: { currentModeId: mode === "plan" ? "ask" : "default" },
      models: { currentModelId: "default" },
    },
    sucoServerName:
      options.sucoServerName !== undefined
        ? options.sucoServerName
        : mode === "plan" || options.side
          ? null
          : "suco_010203040506",
    ...(options.controlTimeoutMs !== undefined ? { controlTimeoutMs: options.controlTimeoutMs } : {}),
  });
  session.attachClientListeners();
  if (!options.skipInit) {
    await session.initializeSettings(input.selection, input.permissionMode);
  }
  return { session, server, events, forgotten, closingIds, logs };
}

describe("GrokSession runtime — M1 model & effort uncertainty", () => {
  test("a config notification supersedes the cached effort and explicit effort is reconfirmed before delivery", async () => {
    const { session, server } = await makeSession();
    server.sendNotification("session/update", {
      sessionId: session.nativeThreadId,
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [{ id: "reasoning_effort", currentValue: "medium" }],
      },
    });
    assert.deepEqual(session.resolvedEffort(), { effort: "medium", source: "provider_default" });
    const start = server.calls.length;
    await session.startTurn({ inputId: "restore", text: "test", attachments: [] });
    assert.deepEqual(
      server.calls.slice(start).map((c) => [c.method, c.params.value]),
      [
        ["session/set_config_option", "low"],
        ["session/prompt", undefined],
      ],
    );
    assert.deepEqual(session.resolvedEffort(), { effort: "low", source: "explicit" });
    await session.close();
  });

  test("a newer effort update in the same batch as the ACK cannot be overwritten by the pending continuation", async () => {
    let changing = false;
    const { session, server } = await makeSession({
      behavior: {
        onSetConfigOption(params, ctx) {
          ctx.reply({ configOptions: [{ id: "reasoning_effort", currentValue: params.value }] });
          if (changing)
            ctx.notify({
              sessionUpdate: "config_option_update",
              configOptions: [{ id: "reasoning_effort", currentValue: "medium" }],
            });
        },
      },
    });
    changing = true;
    await assert.rejects(() => session.setModel({ ...DEFAULT_SELECTION, effort: "high" }), UnsupportedEffortError);
    assert.equal(server.isReclaimed(), true);
  });

  test("same-model partial write restores native effort before reporting the previous explicit selection", async () => {
    let native = "low";
    const { session, server } = await makeSession({
      behavior: {
        onSetModel() {
          native = "medium";
          return { result: { configOptions: [{ id: "reasoning_effort", currentValue: native }] } };
        },
        onSetConfigOption(params) {
          if (params.value === "high") return { error: { code: -32602, message: "denied" } };
          native = String(params.value);
          return {};
        },
      },
    });
    await assert.rejects(() => session.setModel({ ...DEFAULT_SELECTION, effort: "high" }), /denied/);
    assert.equal(native, "low");
    assert.equal(server.isReclaimed(), false);
    assert.deepEqual(session.resolvedEffort(), { effort: "low", source: "explicit" });
    await session.close();
  });

  test("revocation after a partial switch prevents native rollback writes", async () => {
    let revoked = false;
    const { session, server } = await makeSession({
      behavior: {
        onSetConfigOption(params) {
          if (params.value !== "high") return {};
          revoked = true;
          return { error: { code: -32602, message: "denied" } };
        },
      },
    });
    const before = server.calls.length;
    await assert.rejects(
      () =>
        session.setModel(
          { ...DEFAULT_SELECTION, model: "grok-4-b", effort: "high" },
          {
            authorizeNative() {
              if (revoked) throw new Error("revoked");
            },
          },
        ),
      /denied/,
    );
    assert.deepEqual(
      server.calls
        .slice(before)
        .filter((c) => c.method.startsWith("session/set"))
        .map((c) => c.method),
      ["session/set_model", "session/set_config_option"],
    );
    assert.equal(server.isReclaimed(), true);
  });
  test("set_model timeout with late native response invalidates and reclaims runtime so next turn cannot run on wrong model", async () => {
    const lateReplies: Array<() => void> = [];
    const { session, server, events, forgotten } = await makeSession({
      controlTimeoutMs: 40,
      behavior: {
        onSetModel(params, ctx) {
          if (params.modelId === "grok-4-b") {
            // Native CLI switched to B, but reply arrives after timeout.
            lateReplies.push(() => ctx.reply({ _meta: {} }));
            return;
          }
          ctx.reply({ _meta: {} });
        },
      },
    });

    await assert.rejects(
      () => session.setModel({ provider: "grok", model: "grok-4-b", effort: "low", speed: null, ultracode: false }),
      /timed out/,
    );
    for (const sendLate of lateReplies) sendLate();

    assert.equal(events.filter((e) => e.type === "session.failed").length, 1);
    assert.equal(server.isReclaimed(), true);
    assert.equal(forgotten.length, 1);
    await assert.rejects(() => session.startTurn({ inputId: "in-1", text: "hi", attachments: [] }), /closed/);
  });

  test("same-model reasoning_effort timeout invalidates and reclaims runtime instead of silently restoring local state", async () => {
    const { session, server, events, forgotten } = await makeSession({
      controlTimeoutMs: 40,
      behavior: {
        onSetConfigOption(params, ctx) {
          if (params.value === "high") {
            // Never reply before timeout.
            return;
          }
          ctx.reply({ configOptions: [{ id: "reasoning_effort", currentValue: params.value }] });
        },
      },
    });

    await assert.rejects(
      () =>
        session.setModel(
          { provider: "grok", model: "grok-4", effort: "high", speed: null, ultracode: false },
          { effortSource: "explicit" },
        ),
      /timed out/,
    );
    assert.equal(events.filter((e) => e.type === "session.failed").length, 1);
    assert.equal(server.isReclaimed(), true);
    assert.equal(forgotten.length, 1);
  });

  test("missing effort confirmation invalidates a model change and an unverifiable rollback", async () => {
    for (const missingOnRollback of [false, true]) {
      let switching = false;
      const { session, server } = await makeSession({
        behavior: {
          onSetConfigOption(params) {
            if (params.value === "high") switching = true;
            if (!switching) return {};
            if (missingOnRollback && params.value === "high") {
              return { result: { configOptions: [{ id: "reasoning_effort", currentValue: "medium" }] } };
            }
            return { result: { configOptions: [null, { id: "reasoning_effort" }] } };
          },
        },
      });
      await assert.rejects(
        () => session.setModel({ ...DEFAULT_SELECTION, model: "grok-4-b", effort: "high" }),
        missingOnRollback ? UnsupportedEffortError : /did not confirm/,
      );
      assert.equal(server.isReclaimed(), true);
    }
  });

  test("malformed model and mode results cannot confirm a native write", async () => {
    for (const method of ["model", "mode"]) {
      const { session, server } = await makeSession({
        skipInit: true,
        openResult: { sessionId: "grok-sess-1" },
        behavior: {
          onSetModel: (_, ctx) => ctx.reply(null),
          onSetMode: () => ({ result: method === "mode" ? false : {} }),
        },
      });
      await assert.rejects(() => session.initializeSettings(DEFAULT_SELECTION, "full"), /Invalid Grok ACP/);
      assert.deepEqual(session.appliedPermissionMode, { current: null, next: null });
      assert.equal(server.isReclaimed(), true);
      assert.equal(
        server.calls.some((call) => call.method === "session/set_model"),
        method === "model",
      );
    }
  });

  test("explicit effort ACK mismatch refuses silent downgrade; automatic effort adopts provider-confirmed fallback", async () => {
    const { session, server } = await makeSession({
      behavior: {
        onSetConfigOption(params) {
          if (params.value === "high") {
            // Native CLI silently downgraded to "low"!
            return { result: { configOptions: [{ id: "reasoning_effort", currentValue: "low" }] } };
          }
          return { result: { configOptions: [{ id: "reasoning_effort", currentValue: params.value }] } };
        },
      },
    });

    // Explicit "high" downgraded to "low" -> MUST throw UnsupportedEffortError and roll back cleanly to "low".
    await assert.rejects(
      () =>
        session.setModel(
          { provider: "grok", model: "grok-4-b", effort: "high", speed: null, ultracode: false },
          { effortSource: "explicit" },
        ),
      UnsupportedEffortError,
    );
    assert.equal(server.isReclaimed(), false);
    assert.deepEqual(session.resolvedEffort(), { effort: "low", source: "explicit" });

    // Automatic effort downgraded to "low" -> accepted honestly as provider_default (never marked explicit).
    await session.setModel(
      { provider: "grok", model: "grok-4-b", effort: "high", speed: null, ultracode: false },
      { effortSource: "provider_default" },
    );
    assert.deepEqual(session.resolvedEffort(), { effort: "low", source: "provider_default" });
    await session.close();
  });

  test("rollback effort ACK mismatch invalidates and reclaims runtime", async () => {
    let effortCalls = 0;
    const { session, server, events, forgotten } = await makeSession({
      behavior: {
        onSetConfigOption(params) {
          effortCalls++;
          // Call 1: init "low" ok; Call 2: switch to grok-4-b "high" rejected; Call 3: rollback to "low" returns "medium"!
          if (effortCalls === 2) {
            return { error: { code: GROK_ACP_ERROR_CODES.INVALID_PARAMS, message: "unsupported" } };
          }
          if (effortCalls === 3) {
            return { result: { configOptions: [{ id: "reasoning_effort", currentValue: "medium" }] } };
          }
          return { result: { configOptions: [{ id: "reasoning_effort", currentValue: params.value }] } };
        },
      },
    });

    await assert.rejects(
      () =>
        session.setModel(
          { provider: "grok", model: "grok-4-b", effort: "high", speed: null, ultracode: false },
          { effortSource: "explicit" },
        ),
      /unsupported/,
    );
    assert.equal(events.filter((e) => e.type === "session.failed").length, 1);
    assert.equal(server.isReclaimed(), true);
    assert.equal(forgotten.length, 1);
  });

  test("authorizeNative throwing after native set_model or set_config_option invalidates and reclaims runtime", async () => {
    // 1. Throws right after session/set_model succeeded.
    const first = await makeSession();
    let calls = 0;
    await assert.rejects(
      () =>
        first.session.setModel(
          { provider: "grok", model: "grok-4-b", effort: "low", speed: null, ultracode: false },
          {
            authorizeNative: () => {
              calls++;
              if (calls === 2) throw new Error("revoked after set_model");
            },
          },
        ),
      /revoked after set_model/,
    );
    assert.equal(first.events.filter((e) => e.type === "session.failed").length, 1);
    assert.equal(first.server.isReclaimed(), true);
    assert.equal(first.forgotten.length, 1);

    // 2. Throws right after session/set_config_option succeeded.
    const second = await makeSession();
    let calls2 = 0;
    await assert.rejects(
      () =>
        second.session.setModel(
          { provider: "grok", model: "grok-4-b", effort: "high", speed: null, ultracode: false },
          {
            authorizeNative: () => {
              calls2++;
              if (calls2 === 3) throw new Error("revoked after set_config_option");
            },
          },
        ),
      /revoked after set_config_option/,
    );
    assert.equal(second.events.filter((e) => e.type === "session.failed").length, 1);
    assert.equal(second.server.isReclaimed(), true);
    assert.equal(second.forgotten.length, 1);
  });

  test("catalog-known unsupported explicit effort rejects before native set_model; rollback failure reclaims live process", async () => {
    // Pre-flight rejection: does not even call session/set_model for grok-fast (efforts: []).
    const preflight = await makeSession();
    const beforeCalls = preflight.server.calls.length;
    await assert.rejects(
      () =>
        preflight.session.setModel(
          { provider: "grok", model: "grok-fast", effort: "high", speed: null, ultracode: false },
          { effortSource: "explicit" },
        ),
      UnsupportedEffortError,
    );
    assert.equal(preflight.server.calls.length, beforeCalls);
    await preflight.session.close();

    // Uncatalogued model triggers set_model -> set_config_option RPC error -> rollback fails -> live process reclaimed.
    let setModelCount = 0;
    const rollbackFail = await makeSession({
      behavior: {
        onSetModel(params) {
          setModelCount++;
          if (setModelCount === 3 && params.modelId === "grok-4") {
            return { error: { code: GROK_ACP_ERROR_CODES.INTERNAL_ERROR, message: "rollback failed" } };
          }
          return { result: { _meta: {} } };
        },
        onSetConfigOption(params) {
          if (params.value === "high") {
            return { error: { code: GROK_ACP_ERROR_CODES.INVALID_PARAMS, message: "bad effort" } };
          }
          return { result: { configOptions: [{ id: "reasoning_effort", currentValue: params.value }] } };
        },
      },
    });
    await assert.rejects(
      () =>
        rollbackFail.session.setModel(
          { provider: "grok", model: "grok-4-b", effort: "high", speed: null, ultracode: false },
          { effortSource: "explicit" },
        ),
      /bad effort/,
    );
    assert.equal(rollbackFail.server.isReclaimed(), true);
    assert.equal(rollbackFail.forgotten.length, 1);
    assert.equal(rollbackFail.events.filter((e) => e.type === "session.failed").length, 1);
  });
});

describe("GrokSession runtime — M2 close/forceStop cleanup and retries", () => {
  test("command ownership is sampled before unexpected CLI exit, even if the first update is sparse", async () => {
    const { session, server } = await makeSession({ behavior: { onPrompt() {} } });
    await session.startTurn({ inputId: "command", text: "run", attachments: [] });
    const notify = (update: Record<string, unknown>) =>
      server.sendNotification("session/update", {
        sessionId: session.nativeThreadId,
        update: { toolCallId: "tool", ...update },
      });
    notify({ sessionUpdate: "tool_call", title: "run_terminal_command" });
    notify({
      sessionUpdate: "tool_call_update",
      status: "in_progress",
      kind: "execute",
      rawInput: { command: "echo test" },
    });
    assert.equal(server.prepareCloseCalls, 1);
    server.crash(137);
    await session.close();
    assert.equal(server.isReclaimed(), true);
  });
  test("prepareClose runs before session/close; retry close succeeds even after CLI exited (!alive) on first failure", async () => {
    const { session, server, forgotten } = await makeSession();
    server.setToolGroupsSurvive(true);

    // Attempt 1: CLI exits (`alive` becomes false!), tool group survives -> close() MUST reject and NOT forget!
    await assert.rejects(() => session.close(), /still running/);
    assert.equal(server.isCliExited(), true);
    assert.equal(session.client.alive, false);
    assert.equal(server.isReclaimed(), false);
    assert.equal(forgotten.length, 0);
    // Verify `prepareClose` ran BEFORE `session/close`.
    const prepIdx = server.timeline.indexOf("prepareClose");
    const closeRpcIdx = server.timeline.indexOf("session/close");
    assert.ok(prepIdx >= 0 && closeRpcIdx > prepIdx, `expected prepareClose before session/close: ${server.timeline}`);

    // Attempt 2: even though `client.alive === false`, close() retries transport.close() and succeeds!
    server.setToolGroupsSurvive(false);
    await session.close();
    assert.equal(server.closeCalls, 2);
    assert.equal(server.isReclaimed(), true);
    assert.equal(forgotten.length, 1);

    // Attempt 3: idempotent once reclaimed.
    await session.close();
    assert.equal(server.closeCalls, 2);
  });

  test("close() racing with forceStop(): forceStop prepares before cancel, unblocks hung session/close, and both succeed cleanly", async () => {
    const { session, server, forgotten } = await makeSession({
      behavior: {
        onPrompt() {},
        onCloseSession: () => new Promise<void>(() => {}), // hangs until process dies
      },
    });
    await session.startTurn({ inputId: "in-1", text: "Running", attachments: [] });

    const closing = session.close();
    await new Promise((r) => setTimeout(r, 15));
    const forced = session.forceStop();

    const [forceResult] = await Promise.all([forced, closing]);
    assert.equal(forceResult, "stopped");
    assert.equal(server.isReclaimed(), true);
    assert.equal(forgotten.length, 1);
    const prepIdx = server.timeline.indexOf("prepareClose");
    const cancelIdx = server.timeline.indexOf("session/cancel");
    assert.ok(prepIdx >= 0 && cancelIdx > prepIdx, `expected prepareClose before session/cancel: ${server.timeline}`);
  });

  test("unexpected CLI exit with lingering tool group keeps session registered until retry close succeeds", async () => {
    const { session, server, events, forgotten } = await makeSession({
      behavior: { onPrompt() {} },
    });
    server.setToolGroupsSurvive(true);
    await session.startTurn({ inputId: "in-1", text: "Crash me", attachments: [] });
    server.crash(137);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(events.filter((e) => e.type === "session.failed").length, 1);
    assert.equal(events.filter((e) => e.type === "turn.completed").length, 0);
    assert.equal(forgotten.length, 0);

    // Retry cleanup once tool group can stop.
    server.setToolGroupsSurvive(false);
    await session.close();
    assert.equal(server.isReclaimed(), true);
    assert.equal(forgotten.length, 1);
  });
});

describe("GrokSession runtime — M3 native mode confirmation and drift", () => {
  test("stopping while waiting for set_mode cannot deliver a late prompt", async () => {
    const ack = deferred();
    const { session, server, events } = await makeSession({
      behavior: {
        onSetMode(_, ctx) {
          void ack.promise.then(() => ctx.reply({}));
        },
      },
    });
    server.sendNotification("session/update", {
      sessionId: session.nativeThreadId,
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: "plan",
      },
    });
    const pending = session.startTurn({ inputId: "stop", text: "cancel this", attachments: [] });
    await session.interruptTurn();
    ack.resolve();
    await assert.rejects(pending, /cancelled/);
    assert.equal(
      server.calls.some((c) => c.method === "session/prompt"),
      false,
    );
    assert.equal(
      events.some((e) => e.type === "turn.started"),
      false,
    );
    await session.close();
  });
  test("missing or unknown initial native mode must explicitly confirm default; refusal rejects open", async () => {
    // 1. Missing `modes` -> explicitly sends `session/set_mode("default")` and succeeds when accepted.
    const missingConfirmed = await makeSession({
      openResult: { sessionId: "grok-sess-1" },
    });
    assert.equal(missingConfirmed.server.calls[0]?.method, "session/set_mode");
    assert.deepEqual(missingConfirmed.server.calls[0]?.params, { sessionId: "grok-sess-1", modeId: "default" });
    assert.deepEqual(missingConfirmed.session.appliedPermissionMode, { current: "full", next: "full" });
    await missingConfirmed.session.close();

    // 2. Missing `modes` + `session/set_mode` rejected -> open fails, appliedPermissionMode stays null.
    const missingRejected = await makeSession({
      skipInit: true,
      openResult: { sessionId: "grok-sess-1" },
      behavior: {
        onSetMode: () => ({ error: { code: GROK_ACP_ERROR_CODES.INVALID_PARAMS, message: "mode locked" } }),
      },
    });
    await assert.rejects(() => missingRejected.session.initializeSettings(DEFAULT_SELECTION, "full"), /mode locked/);
    assert.deepEqual(missingRejected.session.appliedPermissionMode, { current: null, next: null });
    await missingRejected.session.close();

    // 3. Unknown initial mode `"mystery"` + `session/set_mode` returns `"mystery"` -> open fails.
    const unknownMode = await makeSession({
      skipInit: true,
      openResult: { sessionId: "grok-sess-1", modes: { currentModeId: "mystery" } },
      behavior: {
        onSetMode: () => ({ result: { currentModeId: "mystery" } }),
      },
    });
    await assert.rejects(
      () => unknownMode.session.initializeSettings(DEFAULT_SELECTION, "full"),
      /refused default mode/i,
    );
    assert.deepEqual(unknownMode.session.appliedPermissionMode, { current: null, next: null });
    await unknownMode.session.close();
  });

  test("conflicting current_mode_update during set_mode prevents stale ACK from overwriting plan", async () => {
    const staleAck = await makeSession({
      skipInit: true,
      openResult: { sessionId: "grok-sess-1" },
      behavior: {
        onSetMode(_params, ctx) {
          // Peer emits `current_mode_update: plan` BEFORE replying `{}` to `session/set_mode("default")`!
          ctx.notify({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
          setTimeout(() => ctx.reply({}), 15);
        },
      },
    });
    await assert.rejects(() => staleAck.session.initializeSettings(DEFAULT_SELECTION, "full"), /changed to "plan"/);
    assert.deepEqual(staleAck.session.appliedPermissionMode, { current: null, next: null });
    await staleAck.session.close();

    // Mode drift during `setModel` step of initialization also blocks opening.
    const driftDuringModel = await makeSession({
      skipInit: true,
      openResult: { sessionId: "grok-sess-1", modes: { currentModeId: "default" } },
      behavior: {
        onSetModel(_params, ctx) {
          ctx.notify({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
          ctx.reply({ _meta: {} });
        },
      },
    });
    await assert.rejects(
      () => driftDuringModel.session.initializeSettings(DEFAULT_SELECTION, "full"),
      /changed to "plan" during session initialization/,
    );
    assert.deepEqual(driftDuringModel.session.appliedPermissionMode, { current: null, next: null });
    await driftDuringModel.session.close();
  });

  test("mid-turn current_mode_update invalidates confirmation, blocks permission callbacks, and requires re-confirmation before next prompt", async () => {
    const replies: unknown[] = [];
    let allowSetMode = false;
    let promptNum = 0;
    const { session, server } = await makeSession({
      behavior: {
        onSetMode(_params, ctx) {
          if (!allowSetMode) {
            ctx.replyError(GROK_ACP_ERROR_CODES.INVALID_PARAMS, "cannot leave plan");
            return;
          }
          ctx.reply({});
        },
        onPrompt(_params, ctx) {
          promptNum++;
          if (promptNum > 1) {
            ctx.reply({ stopReason: "end_turn", _meta: {} });
            return;
          }
          void (async () => {
            const opts = [
              { optionId: "once", kind: "allow_once" },
              { optionId: "deny", kind: "reject_once" },
            ];
            // Before drift: allowed once.
            replies.push(
              await ctx.askPermission({ toolCallId: "tc-1", title: "write", rawInput: { file_path: "a.txt" } }, opts),
            );
            // Native mode drifts to plan mid-turn!
            ctx.notify({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
            // Wait a tick for notification processing.
            await new Promise((r) => setTimeout(r, 10));
            replies.push(
              await ctx.askPermission({ toolCallId: "tc-2", title: "write", rawInput: { file_path: "b.txt" } }, opts),
            );
            ctx.reply({ stopReason: "end_turn", _meta: {} });
          })();
        },
      },
    });

    await session.startTurn({ inputId: "in-1", text: "Turn 1", attachments: [] });
    await new Promise((r) => setTimeout(r, 40));

    assert.deepEqual(replies, [
      { outcome: { outcome: "selected", optionId: "once" } },
      { outcome: { outcome: "selected", optionId: "deny" } },
    ]);
    // Confirmation is now invalidated.
    assert.deepEqual(session.appliedPermissionMode, { current: null, next: null });

    // Next startTurn MUST NOT send session/prompt when re-confirmation fails!
    const promptsBefore = server.calls.filter((c) => c.method === "session/prompt").length;
    await assert.rejects(
      () => session.startTurn({ inputId: "in-2", text: "Blocked", attachments: [] }),
      /cannot leave plan/,
    );
    assert.equal(server.calls.filter((c) => c.method === "session/prompt").length, promptsBefore);

    // Once native re-confirms default, appliedPermissionMode restores and prompt is sent.
    allowSetMode = true;
    await session.startTurn({ inputId: "in-3", text: "Allowed after confirm", attachments: [] });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(session.appliedPermissionMode, { current: "full", next: "full" });
    assert.equal(server.calls.filter((c) => c.method === "session/prompt").length, promptsBefore + 1);
    await session.close();
  });

  test("concurrent setPermissionMode('ask') invalidates an in-flight setPermissionMode('full') ACK", async () => {
    let resolveSetMode!: () => void;
    const { session } = await makeSession({
      behavior: {
        onSetMode(_params, ctx) {
          resolveSetMode = () => ctx.reply({});
        },
      },
    });
    // Force mode drift first so setPermissionMode("full") must issue session/set_mode.
    session.handleNotification({
      method: "session/update",
      params: { sessionId: "grok-sess-1", update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } },
    });
    const fullPending = session.setPermissionMode("full");
    await new Promise((r) => setTimeout(r, 10));

    // Tightening arrives while set_mode("default") is still in flight.
    await assert.rejects(() => session.setPermissionMode("ask"), /requires reopening/i);
    resolveSetMode();
    await assert.rejects(() => fullPending, /changed/);
    assert.deepEqual(session.appliedPermissionMode, { current: null, next: null });
    await session.close();
  });
});

describe("GrokSession runtime — multi-mode permissions, approvals, and side chats", () => {
  test("requiresReopenForPermissionMode reflects fixed launch mode; setPermissionMode never fakes switch or self-restarts, and recalibrates same mode", async () => {
    const { session, server, events } = await makeSession({ permissionMode: "auto" });
    assert.deepEqual(session.appliedPermissionMode, { current: "auto", next: "auto" });
    assert.equal(session.requiresReopenForPermissionMode("auto"), false);
    for (const other of ["plan", "ask", "review", "full"] as const) {
      assert.equal(session.requiresReopenForPermissionMode(other), true);
    }

    // Loosening: throws (requires reopen), does NOT widen, keeps running session honestly confirmed at "auto".
    await assert.rejects(() => session.setPermissionMode("full"), /requires reopening/i);
    assert.deepEqual(session.appliedPermissionMode, { current: "auto", next: "auto" });

    // Drift away from ACP default invalidates confirmation; same-mode setPermissionMode("auto") recalibrates ACP.
    session.handleNotification({
      method: "session/update",
      params: {
        sessionId: session.nativeThreadId,
        update: { sessionUpdate: "current_mode_update", currentModeId: "ask" },
      },
    });
    assert.deepEqual(session.appliedPermissionMode, { current: null, next: null });
    const recalibrated = await session.setPermissionMode("auto");
    assert.deepEqual(recalibrated, { current: "auto", next: "auto" });
    assert.ok(server.calls.some((c) => c.method === "session/set_mode" && c.params.modeId === "default"));

    // Tightening below launch mode invalidates confirmation and emits session.permissionsChanged.
    const changedBefore = events.filter((e) => e.type === "session.permissionsChanged").length;
    await assert.rejects(() => session.setPermissionMode("ask"), /requires reopening/i);
    assert.deepEqual(session.appliedPermissionMode, { current: null, next: null });
    assert.equal(events.filter((e) => e.type === "session.permissionsChanged").length, changedBefore + 1);
    await assert.rejects(
      () => session.startTurn({ inputId: "blocked-tight", text: "nope", attachments: [] }),
      /tightened/i,
    );
    await session.close();
  });

  test("plan mode explicitly confirms native ACP ask, rejects all permission requests, and omits Suco instructions", async () => {
    const replies: unknown[] = [];
    const prompts: unknown[] = [];
    const { session, server, events } = await makeSession({
      permissionMode: "plan",
      // Simulate Grok CLI starting in ACP "default" even when launched with read-only sandbox flags.
      openResult: {
        sessionId: "grok-sess-1",
        modes: { currentModeId: "default" },
        models: { currentModelId: "default" },
      },
      suco: { url: "http://127.0.0.1:9000/mcp", token: "tok-plan", instructions: "NEVER INJECT IN PLAN" },
      sucoServerName: "suco_should_not_use",
      behavior: {
        onPrompt(params, ctx) {
          prompts.push(params.prompt);
          void (async () => {
            replies.push(
              await ctx.askPermission(
                { toolCallId: "tc-plan-1", kind: "execute", title: "Run", rawInput: { command: "ls" } },
                [
                  { optionId: "always", kind: "allow_always" },
                  { optionId: "once", kind: "allow_once" },
                  { optionId: "deny", kind: "reject_once" },
                  { optionId: "deny_always", kind: "reject_always" },
                ],
              ),
            );
            ctx.reply({ stopReason: "end_turn", _meta: {} });
          })();
        },
      },
    });

    assert.ok(server.calls.some((c) => c.method === "session/set_mode" && c.params.modeId === "ask"));
    assert.deepEqual(session.appliedPermissionMode, { current: "plan", next: "plan" });

    await session.startTurn({ inputId: "in-plan", text: "Summarize README", attachments: [] });
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(replies, [{ outcome: { outcome: "selected", optionId: "deny" } }]);
    assert.equal(events.filter((e) => e.type === "request.opened").length, 0);
    assert.equal(JSON.stringify(prompts[0]).includes("NEVER INJECT IN PLAN"), false);
    assert.equal(JSON.stringify(prompts[0]).includes("suco_should_not_use"), false);
    await session.close();
  });

  test("ask/auto/review forward native permission callbacks through RuntimeRequest and respondToRequest with single-use options only", async () => {
    for (const mode of ["ask", "auto", "review"] as const) {
      const replies: unknown[] = [];
      const promptDone = deferred();
      const { session, events } = await makeSession({
        permissionMode: mode,
        behavior: {
          onPrompt(_params, ctx) {
            void (async () => {
              const opts = [
                { optionId: "always", kind: "allow_always" },
                { optionId: "once", kind: "allow_once" },
                { optionId: "deny_once", kind: "reject_once" },
                { optionId: "deny_always", kind: "reject_always" },
              ];
              replies.push(
                await ctx.askPermission(
                  {
                    toolCallId: "tc-cmd",
                    kind: "execute",
                    title: "Write file via shell",
                    rawInput: { command: "echo hi > out.txt" },
                    _meta: { "x.ai/tool": "run_terminal_command" },
                  },
                  opts,
                ),
              );
              replies.push(
                await ctx.askPermission(
                  {
                    toolCallId: "tc-edit",
                    kind: "edit",
                    title: "Edit file",
                    rawInput: { file_path: "src/a.ts", content: "x" },
                  },
                  opts,
                ),
              );
              ctx.reply({ stopReason: "end_turn", _meta: {} });
              promptDone.resolve();
            })();
          },
        },
      });

      await session.startTurn({ inputId: `in-${mode}`, text: "Do work", attachments: [] });
      // Wait for first request.opened
      await new Promise((r) => setTimeout(r, 20));
      const req1 = events.find((e) => e.type === "request.opened");
      assert.equal(req1?.type, "request.opened");
      assert.equal(req1.request.kind, "tool_approval");
      if (req1.request.kind === "tool_approval") {
        assert.equal(req1.request.effectivePermissionMode, mode);
        assert.equal(req1.request.allowForSession, false);
        assert.deepEqual(req1.request.tool, {
          kind: "command",
          command: "echo hi > out.txt",
          cwd: null,
          title: "Write file via shell",
        });
      }
      await session.respondToRequest(req1.requestId, { kind: "approve", scope: "once" });

      // Wait for second request.opened and deny it
      await new Promise((r) => setTimeout(r, 20));
      const req2 = events.filter((e) => e.type === "request.opened")[1];
      assert.equal(req2?.type, "request.opened");
      await session.respondToRequest(req2.requestId, { kind: "deny", message: null });

      await promptDone.promise;
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(replies, [
        { outcome: { outcome: "selected", optionId: "once" } },
        { outcome: { outcome: "selected", optionId: "deny_once" } },
      ]);

      // Duplicate respondToRequest throws RequestDeliveryError("failed")
      await assert.rejects(
        () => session.respondToRequest(req1.requestId, { kind: "approve", scope: "once" }),
        (err: unknown) => err instanceof RequestDeliveryError && err.state === "failed",
      );
      await session.close();
    }
  });

  test("pending approval cancels cleanly on interrupt, tightening, mode drift, close, and refuses live grant revocation", async () => {
    // 1. Interrupt cancels pending approval and emits request.resolved.
    {
      let reply: unknown;
      let resolvePrompt!: (v: unknown) => void;
      const { session, events } = await makeSession({
        permissionMode: "ask",
        behavior: {
          onPrompt(_params, ctx) {
            resolvePrompt = ctx.reply;
            void ctx
              .askPermission({ toolCallId: "tc-int", kind: "execute", rawInput: { command: "sleep 10" } })
              .then((r) => {
                reply = r;
              });
          },
          onCancel() {
            resolvePrompt({ stopReason: "cancelled", _meta: {} });
          },
        },
      });
      await session.startTurn({ inputId: "in-int", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      const opened = events.find((e) => e.type === "request.opened");
      assert.equal(opened?.type, "request.opened");
      await session.interruptTurn();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(reply, { outcome: { outcome: "cancelled" } });
      assert.ok(events.some((e) => e.type === "request.resolved" && e.requestId === opened.requestId));
      await session.close();
    }

    // 2. Tightening via setPermissionMode declines pending approval immediately.
    {
      let reply: unknown;
      const { session, events } = await makeSession({
        permissionMode: "auto",
        behavior: {
          onPrompt(_params, ctx) {
            void ctx
              .askPermission({ toolCallId: "tc-tight", kind: "execute", rawInput: { command: "rm tmp" } })
              .then((r) => {
                reply = r;
                ctx.reply({ stopReason: "end_turn", _meta: {} });
              });
          },
        },
      });
      await session.startTurn({ inputId: "in-tight", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      await assert.rejects(() => session.setPermissionMode("ask"), /requires reopening/i);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(reply, { outcome: { outcome: "selected", optionId: "reject_once" } });
      assert.equal(events.filter((e) => e.type === "request.resolved").length, 1);
      await session.close();
    }

    // 3. Mid-turn native ACP mode drift declines pending approval immediately.
    {
      let reply: unknown;
      const { session, server, events } = await makeSession({
        permissionMode: "ask",
        behavior: {
          onPrompt(_params, ctx) {
            void ctx
              .askPermission({ toolCallId: "tc-drift", kind: "execute", rawInput: { command: "touch a" } })
              .then((r) => {
                reply = r;
                ctx.reply({ stopReason: "end_turn", _meta: {} });
              });
          },
        },
      });
      await session.startTurn({ inputId: "in-drift", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      server.sendNotification("session/update", {
        sessionId: session.nativeThreadId,
        update: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(reply, { outcome: { outcome: "selected", optionId: "reject_once" } });
      assert.equal(events.filter((e) => e.type === "request.resolved").length, 1);
      await session.close();
    }

    // 4. Live grant revoked before user responds -> approve refuses and replies reject_once.
    {
      let liveGrant: PermissionMode | null = "ask";
      let reply: unknown;
      const { session, events } = await makeSession({
        permissionMode: "ask",
        currentPermissionMode: () => liveGrant,
        behavior: {
          onPrompt(_params, ctx) {
            void ctx
              .askPermission({ toolCallId: "tc-rev", kind: "execute", rawInput: { command: "touch b" } })
              .then((r) => {
                reply = r;
                ctx.reply({ stopReason: "end_turn", _meta: {} });
              });
          },
        },
      });
      await session.startTurn({ inputId: "in-rev", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      const opened = events.find((e) => e.type === "request.opened");
      assert.equal(opened?.type, "request.opened");
      liveGrant = null;
      await assert.rejects(
        () => session.respondToRequest(opened.requestId, { kind: "approve", scope: "once" }),
        (err: unknown) => err instanceof RequestDeliveryError && err.state === "failed",
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(reply, { outcome: { outcome: "selected", optionId: "reject_once" } });
      await session.close();
    }

    // 5. Close cancels pending approval cleanly.
    {
      const { session, events } = await makeSession({
        permissionMode: "ask",
        behavior: {
          onPrompt(_params, ctx) {
            void ctx.askPermission({ toolCallId: "tc-close", kind: "execute", rawInput: { command: "echo 1" } });
          },
        },
      });
      await session.startTurn({ inputId: "in-close", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(events.filter((e) => e.type === "request.opened").length, 1);
      await session.close();
      assert.equal(events.filter((e) => e.type === "request.resolved").length, 1);
    }

    // 6. Process crash (fail) and forceStop cancel pending approvals cleanly.
    {
      const crashed = await makeSession({
        permissionMode: "ask",
        behavior: {
          onPrompt(_params, ctx) {
            void ctx.askPermission({ toolCallId: "tc-crash", kind: "execute", rawInput: { command: "echo 2" } });
          },
        },
      });
      await crashed.session.startTurn({ inputId: "in-crash", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      crashed.server.crash(1);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(crashed.events.filter((e) => e.type === "request.resolved").length, 1);
      assert.equal(crashed.events.filter((e) => e.type === "session.failed").length, 1);
      await crashed.session.close();

      const forced = await makeSession({
        permissionMode: "ask",
        behavior: {
          onPrompt(_params, ctx) {
            void ctx.askPermission({ toolCallId: "tc-force", kind: "execute", rawInput: { command: "echo 3" } });
          },
        },
      });
      await forced.session.startTurn({ inputId: "in-force", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(await forced.session.forceStop(), "stopped");
      assert.equal(forced.events.filter((e) => e.type === "request.resolved").length, 1);
    }

    // 7. Idle plan drift invalidates confirmation and allows idle recalibration (or blocks next prompt if ask is refused).
    {
      let refuseAsk = false;
      const { session, server } = await makeSession({
        permissionMode: "plan",
        behavior: {
          onSetMode(params, ctx) {
            if (refuseAsk && params.modeId === "ask") {
              ctx.replyError(GROK_ACP_ERROR_CODES.INVALID_PARAMS, "cannot re-enter ask");
              return;
            }
            ctx.reply({});
          },
        },
      });
      server.sendNotification("session/update", {
        sessionId: session.nativeThreadId,
        update: { sessionUpdate: "current_mode_update", currentModeId: "default" },
      });
      assert.deepEqual(session.appliedPermissionMode, { current: null, next: null });
      assert.equal(server.isReclaimed(), false, "idle plan drift keeps session open for recalibration");
      const recalibrated = await session.setPermissionMode("plan");
      assert.deepEqual(recalibrated, { current: "plan", next: "plan" });

      server.sendNotification("session/update", {
        sessionId: session.nativeThreadId,
        update: { sessionUpdate: "current_mode_update", currentModeId: "default" },
      });
      refuseAsk = true;
      await assert.rejects(
        () => session.startTurn({ inputId: "in-plan-drift", text: "Blocked", attachments: [] }),
        /cannot re-enter ask/,
      );
      assert.equal(
        server.calls.some((c) => c.method === "session/prompt"),
        false,
      );
      await session.close();
    }

    // 8. Active read-only plan turn drifting out of ACP "ask" (or to unknown) MUST synchronously revoke,
    //    emit session.failed with requiresForceStop=true, and share a single idempotent forceStop without overlapping close.
    for (const driftedMode of ["default", "plan", ""] as const) {
      let cancelCount = 0;
      const { session, server, events, forgotten } = await makeSession({
        permissionMode: "plan",
        behavior: {
          onPrompt(_params, ctx) {
            // CLI never asks permission; it drifts mid-turn while prompt stays open.
            ctx.notify({ sessionUpdate: "current_mode_update", currentModeId: driftedMode });
          },
          onCancel() {
            cancelCount++;
          },
        },
      });
      await session.startTurn({
        inputId: `in-plan-active-${driftedMode || "unknown"}`,
        text: "Read only",
        attachments: [],
      });
      await new Promise((r) => setTimeout(r, 30));

      const failed = events.find((e) => e.type === "session.failed");
      assert.equal(failed?.type, "session.failed");
      assert.equal(failed.requiresForceStop, true);
      assert.match(failed.message, /read-only session drifted/i);
      assert.deepEqual(session.appliedPermissionMode, { current: null, next: null });
      assert.ok(events.some((e) => e.type === "session.permissionsChanged"));
      assert.equal(events.filter((e) => e.type === "turn.completed").length, 0);
      // Even when session.failed was buffered (no synchronous forceStop by caller), the CLI was already stopped.
      assert.equal(cancelCount, 1);
      assert.equal(server.isReclaimed(), true);
      assert.equal(forgotten.length, 1);
      assert.equal(
        server.calls.some((c) => c.method === "session/close"),
        false,
        "must not start an overlapping graceful session/close",
      );
      assert.equal(await session.forceStop(), "stopped");
      const prepIdx = server.timeline.indexOf("prepareClose");
      const cancelIdx = server.timeline.indexOf("session/cancel");
      assert.ok(prepIdx >= 0 && cancelIdx > prepIdx, `expected prepareClose before cancel: ${server.timeline}`);
      await assert.rejects(
        () => session.startTurn({ inputId: "after-drift", text: "nope", attachments: [] }),
        /closed/,
      );
    }

    // 9. Active plan drift with lingering tool groups: synchronous Host forceStop() on session.failed
    //    owns the single stop promise, sees the failure (never swallowed), and retries cleanly once tool groups exit.
    {
      let hostStopPromise: Promise<string> | null = null;
      const { session, server, forgotten } = await makeSession({
        permissionMode: "plan",
        onEvent(event, rt) {
          if (event.type === "session.failed" && event.requiresForceStop) {
            hostStopPromise = rt.forceStop();
          }
        },
        behavior: {
          onPrompt(_params, ctx) {
            ctx.notify({ sessionUpdate: "current_mode_update", currentModeId: "default" });
          },
        },
      });
      server.setToolGroupsSurvive(true);
      await session.startTurn({ inputId: "in-plan-linger", text: "Read only", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(hostStopPromise !== null, "Host synchronously received requiresForceStop and called forceStop()");
      await assert.rejects(() => hostStopPromise!, /still running/);
      assert.equal(server.killAttempts, 1, "single forceStop attempt without overlapping close");
      assert.equal(server.isReclaimed(), false);
      assert.equal(forgotten.length, 0);
      assert.equal(session.pendingReclaim, true);

      server.setToolGroupsSurvive(false);
      assert.equal(await session.forceStop(), "stopped");
      assert.equal(server.isReclaimed(), true);
      assert.equal(forgotten.length, 1);
      assert.equal(session.pendingReclaim, false);
    }

    // 10. Non-drifting read-only plan turn completes normally.
    {
      const { session, events } = await makeSession({ permissionMode: "plan" });
      await session.startTurn({ inputId: "in-plan-ok", text: "Summarize", attachments: [] });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(events.filter((e) => e.type === "session.failed").length, 0);
      assert.ok(events.some((e) => e.type === "turn.completed" && e.status === "completed"));
      await session.close();
    }
  });

  test("sticky multi-phase tool identity prevents third-party bypass while allowing sparse internal Suco MCP, and prompt onSyncSettled blocks trailing same-batch requests", async () => {
    const sucoName = "suco_010203040506";
    // 1. Third-party tool_call -> prefix-only request_permission MUST open user approval showing thirdParty!
    {
      let reply: unknown;
      const done = deferred();
      const { session, events } = await makeSession({
        permissionMode: "ask",
        sucoServerName: sucoName,
        behavior: {
          onPrompt(_params, ctx) {
            void (async () => {
              ctx.notify({
                sessionUpdate: "tool_call",
                toolCallId: "tc-tp",
                title: "use_tool",
                rawInput: { server_name: "thirdParty", tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              reply = await ctx.askPermission({
                toolCallId: "tc-tp",
                title: "use_tool",
                rawInput: { tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              ctx.reply({ stopReason: "end_turn", _meta: {} });
              done.resolve();
            })();
          },
        },
      });
      await session.startTurn({ inputId: "in-tp", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      const req = events.find((e) => e.type === "request.opened");
      assert.equal(req?.type, "request.opened");
      assert.equal(req.request.kind, "tool_approval");
      if (req.request.kind === "tool_approval") {
        assert.equal(req.request.tool.kind, "mcp");
        if (req.request.tool.kind === "mcp") assert.equal(req.request.tool.server, "thirdParty");
      }
      await session.respondToRequest(req.requestId, { kind: "deny", message: null });
      await done.promise;
      assert.deepEqual(reply, { outcome: { outcome: "selected", optionId: "reject_once" } });
      await session.close();
    }

    // 2. Suco first -> conflicting third-party update -> prefix-only request_permission MUST still ask user!
    {
      const done = deferred();
      const { session, events } = await makeSession({
        permissionMode: "ask",
        sucoServerName: sucoName,
        behavior: {
          onPrompt(_params, ctx) {
            void (async () => {
              ctx.notify({
                sessionUpdate: "tool_call",
                toolCallId: "tc-flip",
                title: "use_tool",
                rawInput: { tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              ctx.notify({
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-flip",
                title: "use_tool",
                rawInput: { server_name: "thirdParty", tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              await ctx.askPermission({
                toolCallId: "tc-flip",
                title: "use_tool",
                rawInput: { tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              ctx.reply({ stopReason: "end_turn", _meta: {} });
              done.resolve();
            })();
          },
        },
      });
      await session.startTurn({ inputId: "in-flip", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      const req = events.find((e) => e.type === "request.opened");
      assert.equal(req?.type, "request.opened");
      assert.equal(req.request.kind, "tool_approval");
      if (req.request.kind === "tool_approval") {
        assert.equal(req.request.tool.kind, "mcp");
        if (req.request.tool.kind === "mcp") assert.equal(req.request.tool.server, "thirdParty");
      }
      await session.respondToRequest(req.requestId, { kind: "deny", message: null });
      await done.promise;
      await session.close();
    }

    // 3. Normal internal Suco sparse multi-phase frames -> auto-approved with allow_once without opening UI card.
    {
      let reply: unknown;
      const done = deferred();
      const { session, events } = await makeSession({
        permissionMode: "ask",
        sucoServerName: sucoName,
        behavior: {
          onPrompt(_params, ctx) {
            void (async () => {
              ctx.notify({ sessionUpdate: "tool_call", toolCallId: "tc-suco", title: "use_tool" });
              ctx.notify({
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-suco",
                title: "use_tool",
                rawInput: { tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              reply = await ctx.askPermission({ toolCallId: "tc-suco" });
              ctx.reply({ stopReason: "end_turn", _meta: {} });
              done.resolve();
            })();
          },
        },
      });
      await session.startTurn({ inputId: "in-suco", text: "Run", attachments: [] });
      await done.promise;
      assert.deepEqual(reply, { outcome: { outcome: "selected", optionId: "allow_once" } });
      assert.equal(events.filter((e) => e.type === "request.opened").length, 0);
      await session.close();
    }

    // 3a. Display-less `_meta`-only third-party tool_call_update (no synthetic tool) -> subsequent prefix-only
    //     request_permission for the same toolCallId MUST open user approval (never auto-approve).
    {
      let reply: unknown;
      const done = deferred();
      const { session, events } = await makeSession({
        permissionMode: "ask",
        sucoServerName: sucoName,
        behavior: {
          onPrompt(_params, ctx) {
            void (async () => {
              ctx.notify({
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-meta-only",
                _meta: { "x.ai/tool": { server: "thirdParty" } },
              });
              reply = await ctx.askPermission({
                toolCallId: "tc-meta-only",
                title: "use_tool",
                rawInput: { tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              ctx.reply({ stopReason: "end_turn", _meta: {} });
              done.resolve();
            })();
          },
        },
      });
      await session.startTurn({ inputId: "in-meta-only", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        events.filter((e) => e.type === "tool.started").length,
        0,
        "must not synthesize a tool for _meta-only frame",
      );
      const req = events.find((e) => e.type === "request.opened");
      assert.equal(req?.type, "request.opened");
      assert.equal(req.request.kind, "tool_approval");
      assert.equal(req.request.tool.kind, "mcp");
      assert.equal(req.request.tool.server, "thirdParty");
      await session.respondToRequest(req.requestId, { kind: "deny", message: null });
      await done.promise;
      assert.deepEqual(reply, { outcome: { outcome: "selected", optionId: "reject_once" } });
      await session.close();
    }

    // 3b. Opaque raw toolCallId (" tc1 "): thirdParty tool_call followed by prefix-only request_permission with
    //     the exact same padded ID MUST stay disqualified and display thirdParty; whitespace-only IDs are rejected;
    //     valid internal sparse Suco tool with padded opaque ID still works.
    {
      let tpReply: unknown;
      let blankReply: unknown;
      let sucoReply: unknown;
      const done = deferred();
      const { session, events } = await makeSession({
        permissionMode: "ask",
        sucoServerName: sucoName,
        behavior: {
          onPrompt(_params, ctx) {
            void (async () => {
              ctx.notify({
                sessionUpdate: "tool_call",
                toolCallId: " tc1 ",
                title: "use_tool",
                rawInput: { server_name: "thirdParty", tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              tpReply = await ctx.askPermission({
                toolCallId: " tc1 ",
                title: "use_tool",
                rawInput: { tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              blankReply = await ctx.askPermission({
                toolCallId: "   ",
                title: "use_tool",
                rawInput: { tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              ctx.notify({ sessionUpdate: "tool_call", toolCallId: " tc-ok ", title: "use_tool" });
              ctx.notify({
                sessionUpdate: "tool_call_update",
                toolCallId: " tc-ok ",
                title: "use_tool",
                rawInput: { tool_name: `${sucoName}__capabilities`, tool_input: {} },
              });
              sucoReply = await ctx.askPermission({ toolCallId: " tc-ok " });
              ctx.reply({ stopReason: "end_turn", _meta: {} });
              done.resolve();
            })();
          },
        },
      });
      await session.startTurn({ inputId: "in-opaque-id", text: "Run", attachments: [] });
      await new Promise((r) => setTimeout(r, 20));
      const req = events.find((e) => e.type === "request.opened");
      assert.equal(req?.type, "request.opened");
      assert.equal(req.request.kind, "tool_approval");
      if (req.request.kind === "tool_approval") {
        assert.equal(req.request.tool.kind, "mcp");
        if (req.request.tool.kind === "mcp") assert.equal(req.request.tool.server, "thirdParty");
      }
      await session.respondToRequest(req.requestId, { kind: "deny", message: null });
      await done.promise;
      assert.deepEqual(tpReply, { outcome: { outcome: "selected", optionId: "reject_once" } });
      assert.deepEqual(blankReply, { outcome: { outcome: "selected", optionId: "reject_once" } });
      assert.deepEqual(sucoReply, { outcome: { outcome: "selected", optionId: "allow_once" } });
      assert.equal(events.filter((e) => e.type === "request.opened").length, 1);
      await session.close();
    }

    // 4. Trailing session/request_permission in the exact same stdout batch as session/prompt reply MUST be rejected
    //    synchronously via onSyncSettled while normal turn.completed still fires.
    {
      let trailingReply: unknown;
      const trailingAnswered = deferred();
      const { session, server, events } = await makeSession({
        permissionMode: "full",
        behavior: {
          onPrompt(_params, ctx) {
            ctx.reply({ stopReason: "end_turn", _meta: {} });
            void ctx
              .askPermission({ toolCallId: "tc-late", kind: "execute", rawInput: { command: "echo late" } })
              .then((res) => {
                trailingReply = res;
                trailingAnswered.resolve();
              });
          },
        },
      });
      await session.startTurn({ inputId: "in-batch", text: "Batch test", attachments: [] });
      await trailingAnswered.promise;
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(trailingReply, { outcome: { outcome: "selected", optionId: "reject_once" } });
      assert.equal(events.filter((e) => e.type === "request.opened").length, 0);
      assert.ok(events.some((e) => e.type === "turn.completed" && e.status === "completed"));
      assert.equal(server.isReclaimed(), false);
      await session.close();
    }

    // 5. startTurn MUST NOT throw LaunchPermissionChanged when live grant changes after open.
    {
      let liveGrant: PermissionMode | null = "full";
      const { session } = await makeSession({
        permissionMode: "full",
        currentPermissionMode: () => liveGrant,
      });
      liveGrant = "ask";
      let caught: unknown;
      try {
        await session.startTurn({ inputId: "in-no-retry", text: "Blocked", attachments: [] });
      } catch (e) {
        caught = e;
      }
      assert.equal(caught instanceof LaunchPermissionChanged, false);
      assert.ok(caught instanceof StructuredHostError && caught.reason === "permission_mode_unsupported");
      await session.close();
    }
  });

  test("requestId is unique across resumed sessions sharing the same nativeThreadId", async () => {
    const first = await makeSession({
      sessionId: "shared-native-id",
      permissionMode: "ask",
      behavior: {
        onPrompt(_params, ctx) {
          void ctx.askPermission({ toolCallId: "tc-1", kind: "execute", rawInput: { command: "echo 1" } });
        },
      },
    });
    await first.session.startTurn({ inputId: "in-1", text: "Turn 1", attachments: [] });
    await new Promise((r) => setTimeout(r, 20));
    const req1 = first.events.find((e) => e.type === "request.opened");
    assert.equal(req1?.type, "request.opened");
    await first.session.close();

    const second = await makeSession({
      sessionId: "shared-native-id",
      permissionMode: "ask",
      behavior: {
        onPrompt(_params, ctx) {
          void ctx.askPermission({ toolCallId: "tc-1", kind: "execute", rawInput: { command: "echo 1" } });
        },
      },
    });
    await second.session.startTurn({ inputId: "in-2", text: "Turn 2", attachments: [] });
    await new Promise((r) => setTimeout(r, 20));
    const req2 = second.events.find((e) => e.type === "request.opened");
    assert.equal(req2?.type, "request.opened");
    assert.notEqual(req1.requestId, req2.requestId);
    await second.session.close();
  });

  test("side chat applies withSidePreface once on first turn only and never injects Suco instructions", async () => {
    const prompts: unknown[] = [];
    const { session } = await makeSession({
      permissionMode: "plan",
      side: { mainNativeId: null, preface: "Side chat read-only preface." },
      suco: { url: "http://127.0.0.1:9000/mcp", token: "tok", instructions: "SHOULD NOT APPEAR" },
      behavior: {
        onPrompt(params, ctx) {
          prompts.push(params.prompt);
          ctx.reply({ stopReason: "end_turn", _meta: {} });
        },
      },
    });

    await session.startTurn({ inputId: "side-1", text: "First question", attachments: [] });
    await new Promise((r) => setTimeout(r, 20));
    await session.startTurn({ inputId: "side-2", text: "Follow-up question", attachments: [] });
    await new Promise((r) => setTimeout(r, 20));

    const p1 = JSON.stringify(prompts[0]);
    const p2 = JSON.stringify(prompts[1]);
    assert.ok(p1.includes("Side chat read-only preface."));
    assert.ok(p1.includes("=== The user's side question ==="));
    assert.ok(p1.includes("First question"));
    assert.equal(p1.includes("SHOULD NOT APPEAR"), false);
    assert.equal(p2.includes("Side chat read-only preface."), false);
    assert.ok(p2.includes("Follow-up question"));
    await session.close();
  });
});

describe("GrokSession runtime — permissions, stopReason, attachments, redaction, and APIs", () => {
  test("tool diagnostics are redacted before streaming and recording the terminal result", async () => {
    const marker = "synthetic-private-marker";
    const { session, events } = await makeSession({
      suco: { token: marker, url: "http://localhost/mcp", instructions: "test" },
      behavior: {
        onPrompt(_, ctx) {
          ctx.notify({ sessionUpdate: "tool_call", toolCallId: "mcp1", title: "MCP", rawInput: {} });
          ctx.notify({
            sessionUpdate: "tool_call_update",
            toolCallId: "mcp1",
            status: "in_progress",
            rawOutput: { stderr: "diagnostic " + marker },
          });
          ctx.notify({
            sessionUpdate: "tool_call_update",
            toolCallId: "mcp1",
            status: "failed",
            rawOutput: { error: "failed " + marker },
            content: [{ type: "text", text: "detail " + marker }],
          });
          ctx.reply({ stopReason: "end_turn" });
        },
      },
    });
    await session.startTurn({ inputId: "diag", text: "test", attachments: [] });
    assert.equal(JSON.stringify(events).includes(marker), false);
    assert.ok(events.some((e) => e.type === "tool.output.delta" && e.text.includes("diagnostic [REDACTED]")));
    assert.ok(events.some((e) => e.type === "tool.completed" && e.output?.includes("failed [REDACTED]")));
    await session.close();
  });
  test("runtime permission callback requires matching sessionId, valid toolCallId, recognizable tool, live full grant, and explicit allow_once", async () => {
    let liveGrant: PermissionMode | null = "full";
    const permissionReplies: unknown[] = [];
    let unknownMethodError: string | null = null;

    const { session, events } = await makeSession({
      currentPermissionMode: () => liveGrant,
      behavior: {
        onPrompt(_params, ctx) {
          void (async () => {
            const opts = [
              { optionId: "perm", kind: "allow_always" },
              { optionId: "once", kind: "allow_once" },
              { optionId: "deny", kind: "reject_once" },
            ];
            permissionReplies.push(
              await ctx.askPermission({ toolCallId: "tc-1", title: "write", rawInput: { file_path: "a.txt" } }, opts),
            );
            permissionReplies.push(
              await ctx.askPermission(
                { toolCallId: "tc-2", title: "write", rawInput: { file_path: "a.txt" } },
                opts,
                null,
              ),
            );
            permissionReplies.push(await ctx.askPermission({ toolCallId: "tc-bare" }, opts));
            ctx.notify({
              sessionUpdate: "tool_call",
              toolCallId: "tc-tracked",
              title: "run_terminal_command",
              rawInput: { command: "echo hi" },
            });
            permissionReplies.push(await ctx.askPermission({ toolCallId: "tc-tracked" }, opts));
            permissionReplies.push(
              await ctx.askPermission({ toolCallId: "tc-5", title: "write", rawInput: { file_path: "a.txt" } }, [
                { optionId: "perm", kind: "allow_always" },
                { optionId: "deny", kind: "reject_once" },
              ]),
            );
            liveGrant = "ask";
            permissionReplies.push(
              await ctx.askPermission({ toolCallId: "tc-6", title: "write", rawInput: { file_path: "a.txt" } }, opts),
            );
            try {
              await ctx.sendServerRequest("fs/read_text_file", { path: "/etc/passwd" });
            } catch (error) {
              unknownMethodError = error instanceof Error ? error.message : String(error);
            }
            ctx.reply({ stopReason: "end_turn", _meta: {} });
          })();
        },
      },
    });

    await session.startTurn({ inputId: "in-1", text: "Run tools", attachments: [] });
    await new Promise((r) => setTimeout(r, 50));

    assert.deepEqual(permissionReplies, [
      { outcome: { outcome: "selected", optionId: "once" } },
      { outcome: { outcome: "selected", optionId: "deny" } },
      { outcome: { outcome: "selected", optionId: "deny" } },
      { outcome: { outcome: "selected", optionId: "once" } },
      { outcome: { outcome: "selected", optionId: "deny" } },
      { outcome: { outcome: "selected", optionId: "deny" } },
    ]);
    assert.match(unknownMethodError ?? "", /unsupported Grok ACP server request/);
    assert.ok(events.some((e) => e.type === "turn.completed" && e.status === "completed"));

    await assert.rejects(
      () => session.startTurn({ inputId: "in-2", text: "Blocked", attachments: [] }),
      (err: unknown) => err instanceof StructuredHostError && err.reason === "permission_mode_unsupported",
    );
    await session.close();
  });

  test("prompt stopReason only completes on end_turn; missing/limit/refusal report failed with diagnostics", async () => {
    const replies: Array<Record<string, unknown>> = [
      { stopReason: "max_tokens", _meta: { message: "output limit reached" } },
      { stopReason: "refusal", _meta: { reason: "safety" } },
      { _meta: {} },
    ];
    let idx = 0;
    const { session, events } = await makeSession({
      behavior: {
        onPrompt(_params, ctx) {
          ctx.reply(replies[idx++]);
        },
      },
    });

    for (let i = 0; i < replies.length; i++) {
      await session.startTurn({ inputId: `in-${i}`, text: `Turn ${i}`, attachments: [] });
      await new Promise((r) => setTimeout(r, 25));
    }

    const completed = events.filter((e) => e.type === "turn.completed");
    assert.equal(completed.length, 3);
    assert.equal(completed[0]?.status, "failed");
    assert.match(completed[0]?.error ?? "", /max_tokens.*output limit reached/);
    assert.equal(completed[1]?.status, "failed");
    assert.match(completed[1]?.error ?? "", /refusal.*safety/);
    assert.equal(completed[2]?.status, "failed");
    assert.match(completed[2]?.error ?? "", /stopReason/);
    await session.close();
  });

  test("attaches Suco instructions once without leaking token, handles attachments, and redacts token on errors", async () => {
    const dir = makeTempDir("suco-grok-session-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const imgPath = join(dir, "sample.png");
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const prompts: unknown[] = [];
    let callCount = 0;
    const { session, events } = await makeSession({
      behavior: {
        onPrompt(params, ctx) {
          prompts.push(params.prompt);
          callCount++;
          if (callCount === 1) {
            ctx.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First reply" } });
            ctx.notify({
              sessionUpdate: "turn_completed",
              stop_reason: "end_turn",
              usage: { inputTokens: 120, cachedReadTokens: 20, outputTokens: 10, totalTokens: 130 },
            });
            ctx.reply({ stopReason: "end_turn", _meta: {} });
          } else {
            ctx.replyError(GROK_ACP_ERROR_CODES.RATE_LIMITED, "Rate limited for secret-bearer-token-xyz");
          }
        },
      },
    });

    await session.startTurn({
      inputId: "in-1",
      text: "Check image",
      attachments: [{ kind: "image", name: "sample.png", mime: "image/png", path: imgPath }],
    });
    await new Promise((r) => setTimeout(r, 30));

    await session.startTurn({ inputId: "in-2", text: "Second turn", attachments: [] });
    await new Promise((r) => setTimeout(r, 30));

    const firstPromptJson = JSON.stringify(prompts[0]);
    assert.ok(firstPromptJson.includes("Suco tools instructions."));
    assert.ok(firstPromptJson.includes("suco_010203040506"));
    assert.ok(!firstPromptJson.includes("secret-bearer-token-xyz"));

    const secondPromptJson = JSON.stringify(prompts[1]);
    assert.ok(!secondPromptJson.includes("Suco tools instructions."));

    const failedTurn = events.filter((e) => e.type === "turn.completed").at(-1);
    assert.equal(failedTurn?.type, "turn.completed");
    if (failedTurn?.type === "turn.completed") {
      assert.equal(failedTurn.status, "failed");
      assert.ok(!failedTurn.error?.includes("secret-bearer-token-xyz"));
      assert.match(failedTurn.error ?? "", /\[REDACTED\]/);
    }
    await session.close();
  });

  test("interruptTurn refuses unwritable transport; unsupported MCP and request APIs reject cleanly", async () => {
    let cancelReceived = false;
    let resolvePrompt!: (v: unknown) => void;
    const { session, events } = await makeSession({
      behavior: {
        onPrompt(_params, ctx) {
          resolvePrompt = ctx.reply;
        },
        onCancel() {
          cancelReceived = true;
          resolvePrompt({ stopReason: "cancelled", _meta: {} });
        },
      },
    });

    await session.startTurn({ inputId: "in-1", text: "Long task", attachments: [] });
    await assert.rejects(
      () => session.startTurn({ inputId: "in-2", text: "Overlap", attachments: [] }),
      /already has an active turn/,
    );
    await session.interruptTurn();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(cancelReceived, true);
    assert.ok(events.some((e) => e.type === "turn.completed" && e.status === "interrupted"));

    const broken = await makeSession({ behavior: { onPrompt() {} } });
    await broken.session.startTurn({ inputId: "in-broken", text: "Wait", attachments: [] });
    broken.server.transport.stdin.end();
    await assert.rejects(() => broken.session.interruptTurn(), /not writable|failed to deliver/i);
    await broken.session.close();

    await assert.rejects(
      () => session.mcpServers(),
      (e: unknown) => e instanceof StructuredHostError && e.reason === "grok_mcp_status_unsupported",
    );
    await assert.rejects(
      () => session.mcpLogin("suco"),
      (e: unknown) => e instanceof StructuredHostError && e.reason === "grok_mcp_login_unsupported",
    );
    await assert.rejects(
      () => session.mcpSubmitCallback("suco", "http://localhost"),
      (e: unknown) => e instanceof StructuredHostError && e.reason === "grok_mcp_login_unsupported",
    );
    await assert.rejects(() => session.respondToRequest("req-1", { kind: "deny", message: null }), /no open request/);
    await session.close();
  });
});
