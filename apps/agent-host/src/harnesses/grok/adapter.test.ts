import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, test } from "node:test";
import type { ModelSelection, PermissionMode } from "@suco/protocol";
import { StructuredHostError } from "../../errors.ts";
import { Orchestrator } from "../../orchestration/orchestrator.ts";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { SessionManager } from "../../sessions/manager.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import { deferred } from "../../testing/fixtures.ts";
import { AcpRpcError, type AcpTransport } from "../acp/jsonRpcClient.ts";
import {
  type HarnessEvent,
  LaunchPermissionChanged,
  NonRetryableCompletionError,
  ResumeUnavailable,
} from "../contract.ts";
import { DiscoveryError, isTransientDiscoveryError } from "../detection.ts";
import { ProviderRegistry } from "../registry.ts";
import { GrokAdapter, type GrokAdapterOptions } from "./adapter.ts";
import { GROK_ACP_ERROR_CODES } from "./protocol.ts";

interface MockGrokInstance {
  cwd: string;
  permissionMode: PermissionMode | null;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  closed: boolean;
  cliExited: boolean;
  closeCount: number;
  prepareCloseCount: number;
  setToolGroupsSurvive: (survive: boolean) => void;
  sendRawStdout: (line: string) => void;
}

interface MockGrokBehavior {
  holdPrompt?: boolean;
  holdModels?: boolean;
  initializeMeta?: Record<string, unknown>;
  initializeError?: { code: number; message: string };
  initialToolGroupsSurvive?: boolean;
  modelsResult?: unknown;
  modelsError?: { code: number; message: string };
  onResume?: (params: Record<string, unknown>) => {
    error?: { code: number; message: string; data?: unknown };
    result?: unknown;
  };
  onNew?: (params: Record<string, unknown>) => {
    delay?: Promise<void>;
    error?: { code: number; message: string; data?: unknown };
    result?: unknown;
  };
  onSetModel?: (params: Record<string, unknown>) => {
    error?: { code: number; message: string; data?: unknown };
    result?: unknown;
  };
  onCloseSession?: (sessionId: string) => Promise<void> | void;
  sessionCapabilities?: Record<string, unknown>;
  mcpCapabilities?: Record<string, unknown> | null;
}

function createMockGrokFactory(behavior: MockGrokBehavior = {}) {
  const instances: MockGrokInstance[] = [];
  let nextSession = 1;

  const factory = ({ cwd, permissionMode }: { cwd: string; permissionMode: PermissionMode | null }): AcpTransport => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    let resolveExited!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      resolveExited = resolve;
    });
    let toolGroupsSurvive = behavior.initialToolGroupsSurvive === true;
    let pendingPrompt: (() => void) | undefined;
    const inst: MockGrokInstance = {
      cwd,
      permissionMode,
      calls: [],
      closed: false,
      cliExited: false,
      closeCount: 0,
      prepareCloseCount: 0,
      setToolGroupsSurvive(survive: boolean) {
        toolGroupsSurvive = survive;
      },
      sendRawStdout(line: string) {
        if (!inst.cliExited) serverToClient.write(`${line}\n`);
      },
    };
    instances.push(inst);

    const sendFrame = (frame: object) => {
      if (inst.cliExited) return;
      serverToClient.write(`${JSON.stringify(frame)}\n`);
    };

    const rl = createInterface({ input: clientToServer });
    rl.on("error", () => {});
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
      const method = msg.method ?? "";
      const params = msg.params ?? {};
      inst.calls.push({ method, params });
      if (method === "session/cancel") pendingPrompt?.();
      if (msg.id === undefined) return;
      const id = msg.id;
      const reply = (result: unknown) => sendFrame({ jsonrpc: "2.0", id, result });
      const replyError = (code: number, message: string, data?: unknown) =>
        sendFrame({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

      switch (method) {
        case "initialize": {
          if (behavior.initializeError) {
            replyError(behavior.initializeError.code, behavior.initializeError.message);
            break;
          }
          const mcpCapabilities =
            behavior.mcpCapabilities === null ? undefined : (behavior.mcpCapabilities ?? { http: true });
          reply({
            protocolVersion: 1,
            agentCapabilities: {
              ...(mcpCapabilities !== undefined ? { mcpCapabilities } : {}),
              sessionCapabilities: behavior.sessionCapabilities ?? { list: {}, resume: {}, close: {} },
            },
            ...(behavior.initializeMeta ? { _meta: behavior.initializeMeta } : {}),
          });
          break;
        }
        case "_x.ai/models/list":
          if (behavior.holdModels) break;
          if (behavior.modelsError) {
            replyError(behavior.modelsError.code, behavior.modelsError.message);
          } else {
            reply({
              result: behavior.modelsResult ?? {
                currentModelId: "grok-4",
                availableModels: [
                  { modelId: "default", name: "Auto" },
                  {
                    modelId: "grok-4",
                    name: "Grok 4",
                    _meta: { reasoningEfforts: [{ id: "low" }, { id: "high", default: true }] },
                  },
                ],
              },
            });
          }
          break;
        case "session/new": {
          const custom = behavior.onNew?.(params);
          const finish = () => {
            if (custom?.error) replyError(custom.error.code, custom.error.message, custom.error.data);
            else {
              reply(
                custom?.result !== undefined
                  ? custom.result
                  : {
                      sessionId: `grok-${nextSession++}`,
                      modes: { currentModeId: "default" },
                      models: { currentModelId: "default" },
                      configOptions: [],
                    },
              );
            }
          };
          if (custom?.delay) void custom.delay.then(finish);
          else finish();
          break;
        }
        case "session/resume": {
          const custom = behavior.onResume?.(params);
          if (custom?.error) {
            replyError(custom.error.code, custom.error.message, custom.error.data);
          } else {
            // Real Grok 2.0.25 returns modes/models/configOptions WITHOUT `sessionId`.
            reply(
              custom?.result !== undefined
                ? custom.result
                : {
                    modes: { currentModeId: "default" },
                    models: { currentModelId: "default" },
                    configOptions: [],
                  },
            );
          }
          break;
        }
        case "session/set_model": {
          const custom = behavior.onSetModel?.(params);
          if (custom?.error) replyError(custom.error.code, custom.error.message, custom.error.data);
          else reply(custom?.result ?? { _meta: {} });
          break;
        }
        case "session/set_config_option":
          reply({ configOptions: [{ id: String(params.configId), currentValue: String(params.value) }] });
          break;
        case "session/set_mode":
          reply({});
          break;
        case "session/close":
          Promise.resolve(behavior.onCloseSession?.(String(params.sessionId ?? ""))).then(
            () => reply({}),
            (err: unknown) => replyError(-32603, String(err)),
          );
          break;
        case "session/prompt":
          if (behavior.holdPrompt) {
            pendingPrompt = () => reply({ stopReason: "cancelled" });
            break;
          }
          sendFrame({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "READY" } },
            },
          });
          reply({ stopReason: "end_turn", _meta: {} });
          break;
        default:
          replyError(-32601, `unknown method ${method}`);
      }
    });

    const kill = async () => {
      if (!inst.cliExited) {
        inst.cliExited = true;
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
      async prepareClose() {
        inst.prepareCloseCount++;
        inst.calls.push({ method: "prepareClose", params: {} });
      },
      kill,
      async close() {
        inst.closeCount++;
        if (!(await kill())) throw new Error("Grok tool processes are still running");
      },
    };
  };

  return { factory, instances };
}

function writeFakeGrokCli(
  dir: string,
  name: string,
  spec: { version: string; whoamiJson: string; whoamiCode?: number; loginLogFile?: string },
): string {
  const scriptPath = join(dir, name);
  const logPart = spec.loginLogFile
    ? `if [ "$1" = "login" ]; then printf "%s\\n" "$@" > "${spec.loginLogFile}"; exit 0; fi`
    : "";
  const script = `#!/bin/sh
if [ "$1" = "--no-auto-update" ]; then shift; fi
if [ "$1" = "--version" ]; then echo "grok ${spec.version}"; exit 0; fi
if [ "$1" = "whoami" ]; then printf '%s\\n' '${spec.whoamiJson}'; exit ${spec.whoamiCode ?? 0}; fi
${logPart}
exit 1
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const DEFAULT_SELECTION: ModelSelection = {
  provider: "grok",
  model: "grok-4",
  effort: "low",
  speed: null,
  ultracode: false,
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function createProcesses(): ProcessSupervisor {
  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  cleanups.push(async () => {
    await processes.stopAll();
    db.close();
  });
  return processes;
}

function titleFixture() {
  const dir = makeTempDir("suco-grok-complete-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, "grok");
  const processes = createProcesses();
  const adapter = new GrokAdapter({
    processes,
    log: () => {},
    path: async () => dir,
    clientVersion: "0.1.0",
    transportFactory: createMockGrokFactory().factory,
    executableOverride: cli,
  });
  cleanups.push(() => adapter.close());
  const config = { projectRoot: null, hooks: [], plugins: [], mcpServers: [] };
  const success = {
    type: "result",
    subtype: "success",
    is_error: false,
    stopReason: "end_turn",
    text: "  测试标题  ",
    thought: "private-data",
    num_turns: 1,
  };
  const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  write("config", JSON.stringify(config));
  write("answer", JSON.stringify(success));
  writeFileSync(
    cli,
    `#!/bin/sh
dir="${dir}"
if [ "$*" = "--no-auto-update inspect --json" ]; then /bin/cat "$dir/config"; exit 0; fi
printf '%s' "$PWD" > "$dir/cwd"
printf '%s\\n' "$@" > "$dir/args"
/bin/cat > "$dir/input"
if [ -e "$dir/block" ]; then
  exec 1>&-
  exec /bin/sleep 25
fi
/bin/cat "$dir/answer"
`,
    { mode: 0o755 },
  );
  return { adapter, processes, config, success, dir, write, read };
}

async function managedGrok(mock: ReturnType<typeof createMockGrokFactory>) {
  const dir = makeTempDir("suco-grok-manager-");
  const db = openDatabase(":memory:");
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFakeGrokCli(dir, "grok", {
    version: "2.0.25",
    whoamiJson: '{"isAuthenticated":true,"userInfo":{"userId":"fixture"}}',
  });
  const adapter = new GrokAdapter({
    processes: createProcesses(),
    log: () => {},
    path: async () => dir,
    clientVersion: "0.1.0",
    transportFactory: mock.factory,
  });
  const providers = new ProviderRegistry([adapter], { log: () => {}, quotaIntervalMs: 0 });
  cleanups.push(() => providers.stop());
  assert.equal((await providers.refresh("grok")).status.state, "ready");
  const orchestrator = new Orchestrator(db, { scratchRoot: dir });
  const sessions = new SessionManager({ orchestrator, providers, log: () => {} });
  sessions.start();
  cleanups.push(() => sessions.stop());
  orchestrator.dispatch({
    commandId: "create",
    command: {
      type: "thread.create",
      threadId: "thread",
      projectId: null,
      title: "",
      model: DEFAULT_SELECTION,
      permissionMode: "full",
    },
  });
  return { adapter, sessions, orchestrator };
}

function createDiscoveryHarness(firstBehavior: MockGrokBehavior, nextBehavior?: MockGrokBehavior) {
  const processes = createProcesses();
  const first = createMockGrokFactory(firstBehavior);
  const next = nextBehavior ? createMockGrokFactory(nextBehavior) : null;
  let useNext = false;
  const adapter = new GrokAdapter({
    processes,
    log: () => {},
    path: async () => "",
    clientVersion: "0.1.0",
    executableOverride: "/fake/grok",
    transportFactory: (opts) => (useNext && next ? next.factory(opts) : first.factory(opts)),
  });
  cleanups.push(async () => {
    for (const inst of first.instances) inst.setToolGroupsSurvive(false);
    if (next) for (const inst of next.instances) inst.setToolGroupsSurvive(false);
    await adapter.close();
  });
  return {
    adapter,
    first,
    next,
    switchToNext() {
      useNext = true;
    },
  };
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected promise to reject");
}

describe("GrokAdapter", () => {
  test("Host rechecks device authorization during reuse and observes live Grok mode changes", async () => {
    let valid = true;
    let revokeOnModelWrite = false;
    const mock = createMockGrokFactory({
      onSetModel() {
        if (revokeOnModelWrite) valid = false;
        return {};
      },
    });
    const { sessions, orchestrator } = await managedGrok(mock);
    const send = (id: string) =>
      orchestrator.dispatch(
        {
          commandId: id,
          command: { type: "thread.sendMessage", threadId: "thread", messageId: id, text: id },
        },
        () => {
          if (!valid) throw new Error("device revoked");
        },
      );
    send("first");
    await sessions.idle();
    const instance = mock.instances.at(-1)!;
    assert.equal(orchestrator.readModel.history("thread", null, 10).turns[0]?.status, "completed");
    const update = (currentModeId: string) =>
      instance.sendRawStdout(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "grok-1", update: { sessionUpdate: "current_mode_update", currentModeId } },
        }),
      );
    update("plan");
    assert.equal(sessions.liveState().sessions[0]?.appliedPermissionMode, null);
    update("default");
    assert.equal(sessions.liveState().sessions[0]?.appliedPermissionMode, "full");

    orchestrator.dispatch({
      commandId: "switch",
      command: {
        type: "thread.setModel",
        threadId: "thread",
        model: { ...DEFAULT_SELECTION, effort: "high" },
      },
    });
    const before = instance.calls.length;
    revokeOnModelWrite = true;
    send("second");
    await sessions.idle();
    const calls = instance.calls.slice(before).map((c) => c.method);
    assert.ok(calls.includes("session/set_model"));
    assert.ok(!calls.includes("session/set_config_option"));
    assert.ok(!calls.includes("session/prompt"));
    assert.equal(instance.closed, true);
    assert.equal(orchestrator.readModel.history("thread", null, 10).turns[1]?.status, "failed");
  });

  test("Host interrupt snapshots Grok tool groups before the first cancel", async () => {
    const mock = createMockGrokFactory({ holdPrompt: true });
    const { sessions, orchestrator } = await managedGrok(mock);
    orchestrator.dispatch({
      commandId: "send",
      command: { type: "thread.sendMessage", threadId: "thread", messageId: "run", text: "run" },
    });
    await sessions.idle();
    const instance = mock.instances.at(-1)!;
    const turnId = orchestrator.readModel.activeTurn("thread")!.id;
    orchestrator.dispatch({ commandId: "stop", command: { type: "turn.interrupt", threadId: "thread", turnId } });
    await sessions.idle();
    const calls = instance.calls.map((c) => c.method);
    assert.ok(calls.indexOf("prepareClose") > calls.indexOf("session/prompt"));
    assert.ok(calls.indexOf("session/cancel") > calls.indexOf("prepareClose"));
  });

  test("registry discovers Grok titles and reads plan usage with the configured executable", async () => {
    const dir = makeTempDir("suco-grok-usage-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const cli = writeFakeGrokCli(dir, "grok", {
      version: "2.0.25",
      whoamiJson: '{"isAuthenticated":true,"userInfo":{"userId":"u1"}}',
    });
    writeFileSync(
      cli,
      readFileSync(cli, "utf8").replace(
        "exit 1",
        `
if [ "$*" = "usage --json" ] && [ "$PWD" = "/" ]; then
  echo '{"status":"ok","plan":"Example","period":"weekly","usedPercent":33.5,"resetsAt":null}'
  exit 0
fi
exit 1`,
      ),
    );
    const adapter = new GrokAdapter({
      processes: createProcesses(),
      log: () => {},
      path: async () => dir,
      clientVersion: "0.1.0",
      transportFactory: createMockGrokFactory().factory,
    });
    const providers = new ProviderRegistry([adapter], { log: () => {}, quotaIntervalMs: 0 });
    cleanups.push(() => providers.stop());
    const snapshot = await providers.refresh("grok");
    assert.equal(snapshot.capabilities.titleGeneration, true);
    assert.equal(snapshot.quota?.state, "ok");
    assert.equal(snapshot.quota.windows[0]?.usedPercent, 33.5);
    rmSync(cli);
    assert.equal((await adapter.readQuota()).state, "unavailable");
  });

  test("one-shot title uses an isolated directory and stdin, returns only the answer and cleans up", async () => {
    const { adapter, read, processes } = titleFixture();
    const prompt = "private first line\nsecond line";
    assert.equal(await adapter.complete(prompt, { model: "grok-4.6", effort: "low" }), "测试标题");
    assert.equal(read("input"), prompt);
    const args = read("args").trim().split("\n");
    assert.ok(!args.join(" ").includes("private first line"));
    assert.ok(!args.includes("--always-approve"));
    assert.ok(args.includes("--no-leader") && args.includes("--no-memory") && args.includes("--no-subagents"));
    const arg = (key: string) => args.at(args.indexOf(key) + 1);
    assert.equal(arg("--model"), "grok-4.6");
    assert.equal(arg("--reasoning-effort"), "low");
    assert.equal(arg("--max-turns"), "1");
    assert.equal(arg("--sandbox"), "read-only");
    assert.equal(arg("--permission-mode"), "dontAsk");
    assert.equal(arg("--tools"), "ask_user_question");
    for (const tool of [
      "ask_user_question",
      "search_tool",
      "use_tool",
      "FetchMcpResource",
      "ListMcpResources",
      "CallMcpTool",
    ]) {
      assert.ok(arg("--disallowed-tools")?.split(",").includes(tool));
    }
    assert.ok(!existsSync(read("cwd")));
    assert.equal(processes.runningCount, 0);
  });

  test("one-shot titles use the lowest supported effort for null, retain explicit choices and omit absent levels", async () => {
    const { adapter, read } = titleFixture();
    await adapter.discover();
    for (const [model, effort, expected] of [
      ["grok-4", null, "low"],
      ["grok-4", "high", "high"],
      ["default", null, null],
    ] as const) {
      await adapter.complete("title", { model, effort });
      const args = read("args").trim().split("\n");
      assert.equal(args[args.indexOf("--model") + 1], model);
      const at = args.indexOf("--reasoning-effort");
      assert.equal(at < 0 ? null : args[at + 1], expected);
    }
  });

  test("unsafe or unknown title configuration never receives the excerpt", async () => {
    const { adapter, dir, config, write } = titleFixture();
    for (const patch of [
      { projectRoot: "/repo" },
      { hooks: [{}] },
      { mcpServers: [{}] },
      { plugins: [{}] },
      { hooks: undefined },
    ]) {
      write("config", JSON.stringify({ ...config, ...patch }));
      await assert.rejects(adapter.complete("private-data"), {
        name: "NonRetryableCompletionError",
        message: /isolation/,
      });
      assert.ok(!existsSync(join(dir, "input")));
    }
  });

  test("a partial, failed or malformed Grok result never becomes a title or diagnostic", async () => {
    const { adapter, success, write, read } = titleFixture();
    // 1. Valid JSON violating completion invariants rejects and cleans up the temp cwd.
    write("answer", JSON.stringify({ ...success, stopReason: "max_turn_requests", is_error: true, num_turns: 2 }));
    await assert.rejects(adapter.complete("private-data"), NonRetryableCompletionError);
    assert.ok(!existsSync(read("cwd")));

    // 2. Malformed non-JSON stdout rejects without leaking CLI output into diagnostics and cleans up the temp cwd.
    write("answer", "private-data");
    await assert.rejects(
      adapter.complete("private-data"),
      (err: unknown) => err instanceof NonRetryableCompletionError && !err.message.includes("private-data"),
    );
    assert.ok(!existsSync(read("cwd")));
  });

  test("failed title process shutdown is reported and retained for the next close", async () => {
    const { adapter, processes, dir, write } = titleFixture();
    write("block", "");
    const stop = processes.stopGroups.bind(processes);
    let attempts = 0;
    processes.stopGroups = async (groups, ms) => {
      attempts++;
      if (attempts === 1) return [...groups];
      return stop(groups, ms);
    };
    const result = assert.rejects(adapter.complete("private-data"), /cleanup failed/);
    for (let i = 0; i < 200 && !existsSync(join(dir, "input")); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(existsSync(join(dir, "input")));
    await assert.rejects(adapter.close(), /cleanup failed/);
    await result;
    await assert.rejects(adapter.complete("blocked"), /cleanup is pending/);
    await adapter.close();
    assert.equal(attempts, 2);
    assert.equal(processes.runningCount, 0);
  });

  test("closing the adapter stops an unfinished Grok title even after stdout EOF", async () => {
    const { adapter, processes, dir, write, read } = titleFixture();
    write("block", "");
    const result = assert.rejects(adapter.complete("private-data"), /closed/);
    for (let i = 0; i < 200 && !existsSync(join(dir, "input")); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(existsSync(join(dir, "input")));
    await adapter.close();
    await result;
    assert.equal(processes.runningCount, 0);
    assert.ok(!existsSync(read("cwd")));
    rmSync(join(dir, "block"));
    assert.equal(await adapter.complete("after close"), "测试标题");
  });

  test("complete() rechecks authorizeNative after grok inspect without starting the title process or wrapping as non-retryable", async () => {
    const { adapter, dir, write } = titleFixture();
    const cli = join(dir, "grok");
    writeFileSync(
      cli,
      `#!/bin/sh
dir="${dir}"
if [ "$*" = "--no-auto-update inspect --json" ]; then
  echo started > "$dir/inspect-started"
  while [ -e "$dir/hold-inspect" ]; do /bin/sleep 0.01; done
  /bin/cat "$dir/config"
  exit 0
fi
printf '%s' "$PWD" > "$dir/cwd"
/bin/cat > "$dir/input"
/bin/cat "$dir/answer"
`,
      { mode: 0o755 },
    );
    write("hold-inspect", "");
    let revoked = false;
    const pending = adapter.complete("private-data", undefined, () => {
      if (revoked) throw new StructuredHostError("provider_rebind_required", "Account changed");
    });
    for (let i = 0; i < 200 && !existsSync(join(dir, "inspect-started")); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(existsSync(join(dir, "inspect-started")));
    revoked = true;
    rmSync(join(dir, "hold-inspect"));
    await assert.rejects(
      pending,
      (error: unknown) =>
        error instanceof StructuredHostError &&
        error.reason === "provider_rebind_required" &&
        !(error instanceof NonRetryableCompletionError),
    );
    assert.equal(existsSync(join(dir, "input")), false, "title process must never start or receive stdin");
  });

  test("detect handles launch: null, probedVersion reuse, beforeCommit gating (including non-ready & close), and login args", async () => {
    const dir = makeTempDir("suco-grok-adapter-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const processes = createProcesses();

    const loginLog = join(dir, "login-args.txt");
    const versionCalls = join(dir, "version-calls.txt");
    const cliA = writeFakeGrokCli(dir, "grok", {
      version: "2.0.25",
      whoamiJson: '{"isAuthenticated":true,"userInfo":{"userId":"u1","email":"a@example.org"}}',
      loginLogFile: loginLog,
    });
    const cliB = join(dir, "grok-b");
    writeFileSync(
      cliB,
      `#!/bin/sh
if [ "$1" = "--no-auto-update" ]; then shift; fi
if [ "$1" = "--version" ]; then echo "called" >> "${versionCalls}"; echo "grok 2.0.26"; exit 0; fi
if [ "$1" = "whoami" ]; then printf '%s\\n' '{"isAuthenticated":true,"userInfo":{"userId":"u2","email":"b@example.org"}}'; exit 0; fi
exit 1
`,
      { mode: 0o755 },
    );
    const cliSignedOut = writeFakeGrokCli(dir, "grok-out", {
      version: "2.0.26",
      whoamiJson: '{"isAuthenticated":false}',
      whoamiCode: 1,
    });

    const mock = createMockGrokFactory();
    const adapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => dir,
      clientVersion: "0.1.0",
      transportFactory: mock.factory,
    });

    const seen: Array<{ state: string; accountKey: string | null }> = [];
    const missing = await adapter.detect({
      launch: null,
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return true;
      },
    });
    assert.equal(missing.state, "not_installed");
    assert.equal(adapter.executable(), null);
    assert.deepEqual(seen.at(-1), { state: "not_installed", accountKey: null });

    const first = await adapter.detect({
      launch: { source: "custom", command: cliA, argsPrefix: [], env: {}, displayPath: cliA, managedVersion: null },
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return true;
      },
    });
    assert.equal(first.state, "ready");
    assert.equal(adapter.executable(), cliA);
    assert.deepEqual(seen.at(-1), { state: "ready", accountKey: "id:u1" });
    await adapter.discover();
    assert.ok(adapter.modelInfo("grok-4"));

    // Returning false from beforeCommit leaves previous binding and cached model catalog intact (ready, not_logged_in, not_installed).
    const deferredReady = await adapter.detect({
      launch: { source: "custom", command: cliB, argsPrefix: [], env: {}, displayPath: cliB, managedVersion: null },
      probedVersion: "2.0.26",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(deferredReady.state, "ready");
    assert.deepEqual(seen.at(-1), { state: "ready", accountKey: "id:u2" });
    assert.equal(existsSync(versionCalls), false, "probedVersion must skip --version");
    assert.equal(adapter.executable(), cliA);
    assert.ok(adapter.modelInfo("grok-4"), "rejected commit must preserve cached models");

    const deferredSignedOut = await adapter.detect({
      launch: {
        source: "custom",
        command: cliSignedOut,
        argsPrefix: [],
        env: {},
        displayPath: cliSignedOut,
        managedVersion: null,
      },
      probedVersion: "2.0.26",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(deferredSignedOut.state, "not_logged_in");
    assert.deepEqual(seen.at(-1), { state: "not_logged_in", accountKey: null });
    assert.equal(adapter.executable(), cliA);
    assert.ok(adapter.modelInfo("grok-4"));

    const deferredMissing = await adapter.detect({
      launch: null,
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(deferredMissing.state, "not_installed");
    assert.equal(adapter.executable(), cliA);
    assert.ok(adapter.modelInfo("grok-4"));

    // Returning false from isCurrentInstallation after beforeCommit returned true rejects adoption cleanly.
    const staleInstall = await adapter.detect({
      launch: { source: "custom", command: cliB, argsPrefix: [], env: {}, displayPath: cliB, managedVersion: null },
      probedVersion: "2.0.26",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return true;
      },
      isCurrentInstallation: () => false,
    });
    assert.equal(staleInstall.state, "ready");
    assert.equal(adapter.executable(), cliA);
    assert.ok(adapter.modelInfo("grok-4"), "stale installation must keep previous binding and catalog");

    // Closing the adapter inside beforeCommit (e.g. account change) still commits the new binding cleanly.
    const switched = await adapter.detect({
      launch: { source: "custom", command: cliB, argsPrefix: [], env: {}, displayPath: cliB, managedVersion: null },
      probedVersion: "2.0.26",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        await adapter.close();
        return true;
      },
    });
    assert.equal(switched.state, "ready");
    assert.equal(adapter.executable(), cliB);
    assert.equal(adapter.modelInfo("grok-4"), undefined, "committed detect invalidates stale catalog");
    assert.equal(existsSync(versionCalls), false, "probedVersion must skip --version");

    await adapter.login({ executable: cliA, signal: new AbortController().signal, authorize: () => {} });
    const loggedArgs = readFileSync(loginLog, "utf8").trim().split("\n");
    assert.deepEqual(loggedArgs, ["login", "--oauth"]);

    const probe = await adapter.probeVersion();
    assert.equal(probe.state, "ok");
    if (probe.state === "ok") assert.equal(probe.version, "2.0.26");
  });

  test("discover runs only when ready, queries _x.ai/models/list in cwd '/', and always closes transport", async () => {
    const dir = makeTempDir("suco-grok-discover-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const processes = createProcesses();

    const cli = writeFakeGrokCli(dir, "grok", {
      version: "2.0.25",
      whoamiJson: '{"isAuthenticated":true,"userInfo":{"userId":"u1","email":"a@example.org"}}',
    });

    const okMock = createMockGrokFactory();
    const adapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => dir,
      clientVersion: "0.1.0",
      transportFactory: okMock.factory,
    });

    await assert.rejects(() => adapter.discover(), /not ready/i);
    assert.equal(okMock.instances.length, 0);

    const status = await adapter.detect();
    assert.equal(status.state, "ready");

    const discovery = await adapter.discover();
    assert.equal(discovery.models.length, 2);
    assert.deepEqual(discovery.commands, []);
    assert.equal(discovery.plugins, null);
    assert.equal(okMock.instances.length, 1);
    assert.equal(okMock.instances[0]?.cwd, "/");
    assert.equal(okMock.instances[0]?.closed, true);

    const failMock = createMockGrokFactory({ modelsError: { code: -32003, message: "Rate limited" } });
    const failAdapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => dir,
      clientVersion: "0.1.0",
      executableOverride: cli,
      transportFactory: failMock.factory,
    });
    await assert.rejects(() => failAdapter.discover(), /Rate limited/);
    assert.equal(failMock.instances.length, 1);
    assert.equal(failMock.instances[0]?.cwd, "/");
    assert.equal(failMock.instances[0]?.closed, true);
  });

  test("discover classifies transient _x.ai/models/list transport and timeout failures separately from structured ACP and permanent errors", async (t) => {
    const processes = createProcesses();
    const runDiscoverError = async (behavior: MockGrokBehavior, options?: { tickTimeoutMs?: number }) => {
      const mock = createMockGrokFactory(behavior);
      const adapter = new GrokAdapter({
        processes,
        log: () => {},
        path: async () => "",
        clientVersion: "0.1.0",
        executableOverride: "/fake/grok",
        transportFactory: mock.factory,
      });
      cleanups.push(() => adapter.close());
      const promise = adapter.discover();
      if (options?.tickTimeoutMs !== undefined) {
        await new Promise((r) => setImmediate(r));
        t.mock.timers.tick(options.tickTimeoutMs);
      }
      let rejected = false;
      let caught: unknown;
      try {
        await promise;
      } catch (error) {
        rejected = true;
        caught = error;
      }
      assert.equal(rejected, true, "expected discover() to reject");
      assert.equal(mock.instances[0]?.closed, true);
      return caught;
    };

    // Transport failure on _x.ai/models/list with INTERNAL_ERROR -> transient
    const transportErr = await runDiscoverError({
      modelsError: { code: GROK_ACP_ERROR_CODES.INTERNAL_ERROR, message: "dial tcp: connect: connection refused" },
    });
    assert.ok(transportErr instanceof DiscoveryError);
    assert.match(transportErr.message, /connection refused/);
    assert.equal(isTransientDiscoveryError(transportErr), true);

    // Structured non-transient ACP error codes veto retries even with transport-like message text,
    // across both `_x.ai/models/list` and `initialize` handshake.
    for (const code of [
      GROK_ACP_ERROR_CODES.AUTH_REQUIRED,
      GROK_ACP_ERROR_CODES.RATE_LIMITED,
      GROK_ACP_ERROR_CODES.INVALID_REQUEST,
      GROK_ACP_ERROR_CODES.METHOD_NOT_FOUND,
      GROK_ACP_ERROR_CODES.INVALID_PARAMS,
    ]) {
      const modelsErr = await runDiscoverError({
        modelsError: { code, message: "dial tcp: connect: connection refused" },
      });
      assert.ok(modelsErr instanceof DiscoveryError, `models code ${code}`);
      assert.match(modelsErr.message, /connection refused/, `models code ${code}`);
      assert.equal(isTransientDiscoveryError(modelsErr), false, `models code ${code}`);

      const initErr = await runDiscoverError({
        initializeError: { code, message: "dial tcp: connect: connection refused" },
      });
      assert.ok(initErr instanceof DiscoveryError, `initialize code ${code}`);
      assert.match(initErr.message, /connection refused/, `initialize code ${code}`);
      assert.equal(isTransientDiscoveryError(initErr), false, `initialize code ${code}`);
    }

    // Rate limited -> non-transient
    const rateLimited = await runDiscoverError({
      modelsError: { code: GROK_ACP_ERROR_CODES.RATE_LIMITED, message: "Rate limited" },
    });
    assert.ok(rateLimited instanceof DiscoveryError);
    assert.match(rateLimited.message, /Rate limited/);
    assert.equal(isTransientDiscoveryError(rateLimited), false);

    // Auto-only placeholder -> non-transient
    const autoOnly = await runDiscoverError({
      modelsResult: {
        currentModelId: "default",
        availableModels: [{ modelId: "default", name: "Auto" }],
      },
    });
    assert.ok(autoOnly instanceof DiscoveryError);
    assert.match(autoOnly.message, /Auto placeholder/);
    assert.equal(isTransientDiscoveryError(autoOnly), false);

    // Auth / rate-limit rpcMessage vetoes transient even under INTERNAL_ERROR
    for (const message of [
      "unauthorized: connection refused",
      "unauthenticated: connection refused",
      "authentication required: connection refused",
      "rate limit exceeded: connection refused",
    ]) {
      const vetoed = await runDiscoverError({
        modelsError: { code: GROK_ACP_ERROR_CODES.INTERNAL_ERROR, message },
      });
      assert.ok(vetoed instanceof DiscoveryError, message);
      assert.ok(vetoed.message.includes(message), message);
      assert.equal(isTransientDiscoveryError(vetoed), false, message);
    }

    // Real _x.ai/models/list RPC timeout -> transient
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const timeoutErr = await runDiscoverError({ holdModels: true }, { tickTimeoutMs: 30_000 });
    assert.ok(timeoutErr instanceof DiscoveryError);
    assert.match(timeoutErr.message, /_x\.ai\/models\/list timed out/);
    assert.equal(isTransientDiscoveryError(timeoutErr), true);
  });

  describe("discover close cleanup and reclamation", () => {
    test("discovery transient failure with clean close remains transient", async () => {
      const { adapter, first } = createDiscoveryHarness({
        modelsError: { code: GROK_ACP_ERROR_CODES.INTERNAL_ERROR, message: "dial tcp: connect: connection refused" },
      });
      const caught = await captureRejection(adapter.discover());
      assert.ok(caught instanceof DiscoveryError);
      assert.match(caught.message, /connection refused/);
      assert.equal(isTransientDiscoveryError(caught), true);
      assert.equal(first.instances[0]?.closed, true);
    });

    test("discovery transient failure with lingering close vetoes retry, blocks new spawns, and reclaims on later discover", async () => {
      const { adapter, first, next, switchToNext } = createDiscoveryHarness(
        {
          initialToolGroupsSurvive: true,
          modelsError: { code: GROK_ACP_ERROR_CODES.INTERNAL_ERROR, message: "dial tcp: connect: connection refused" },
        },
        {},
      );

      const caught = await captureRejection(adapter.discover());
      assert.ok(caught instanceof DiscoveryError);
      assert.match(caught.message, /connection refused/);
      assert.equal(isTransientDiscoveryError(caught), false, "close failure must veto transient retry");
      assert.equal(first.instances.length, 1);
      assert.equal(first.instances[0]?.closed, false);

      // Next discover() tries cleanup first and refuses to spawn a 2nd process while tool groups still live.
      switchToNext();
      const pendingErr = await captureRejection(adapter.discover());
      assert.ok(pendingErr instanceof DiscoveryError);
      assert.match(pendingErr.message, /discovery cleanup is pending/);
      assert.equal(isTransientDiscoveryError(pendingErr), false);
      assert.equal(first.instances.length, 1);
      assert.equal(next!.instances.length, 0);

      // Once lingering tool groups stop, discover() reclaims the stale client and succeeds with a new process.
      first.instances[0]!.setToolGroupsSurvive(false);
      const discovered = await adapter.discover();
      assert.equal(first.instances[0]?.closed, true);
      assert.equal(next!.instances.length, 1);
      assert.equal(discovered.models.length, 2);
      assert.equal(adapter.modelInfo("grok-4")?.id, "grok-4");
    });

    test("discovery success with lingering close suppresses catalog publication until adapter.close() reclaims", async () => {
      const { adapter, first } = createDiscoveryHarness({ initialToolGroupsSurvive: true });

      const caught = await captureRejection(adapter.discover());
      assert.ok(caught instanceof Error);
      assert.match(caught.message, /still running/);
      assert.equal(isTransientDiscoveryError(caught), false);
      assert.equal(adapter.modelInfo("grok-4"), undefined, "must not publish catalog when close failed");

      // adapter.close() fails while tool groups still live, then succeeds once reclaimed.
      await assert.rejects(() => adapter.close(), /still running/);
      first.instances[0]!.setToolGroupsSurvive(false);
      await adapter.close();
      assert.equal(first.instances[0]?.closed, true);
    });

    test("discovery permanent failure with lingering close preserves permanent error and reclaims via adapter.close()", async () => {
      const { adapter, first } = createDiscoveryHarness({
        initialToolGroupsSurvive: true,
        modelsError: { code: GROK_ACP_ERROR_CODES.RATE_LIMITED, message: "Rate limited" },
      });

      const caught = await captureRejection(adapter.discover());
      assert.ok(caught instanceof DiscoveryError);
      assert.match(caught.message, /Rate limited/);
      assert.equal(isTransientDiscoveryError(caught), false);
      assert.equal(first.instances[0]?.closed, false);

      first.instances[0]!.setToolGroupsSurvive(false);
      await adapter.close();
      assert.equal(first.instances[0]?.closed, true);
    });

    test("handshake transient failure with lingering close vetoes retry, blocks new spawns, and reclaims on later discover", async () => {
      const { adapter, first, next, switchToNext } = createDiscoveryHarness(
        {
          initialToolGroupsSurvive: true,
          initializeError: {
            code: GROK_ACP_ERROR_CODES.INTERNAL_ERROR,
            message: "dial tcp: connect: connection refused",
          },
        },
        {},
      );

      const caught = await captureRejection(adapter.discover());
      assert.ok(caught instanceof DiscoveryError);
      assert.match(caught.message, /initialize failed.*connection refused/);
      assert.equal(isTransientDiscoveryError(caught), false, "handshake close failure must veto transient retry");
      assert.equal(first.instances.length, 1);
      assert.equal(first.instances[0]?.closed, false);

      // While lingering, next discover() rejects without spawning a second transport.
      switchToNext();
      const pendingErr = await captureRejection(adapter.discover());
      assert.ok(pendingErr instanceof DiscoveryError);
      assert.match(pendingErr.message, /discovery cleanup is pending/);
      assert.equal(isTransientDiscoveryError(pendingErr), false);
      assert.equal(first.instances.length, 1);
      assert.equal(next!.instances.length, 0);

      // Once lingering tool groups stop, discover() reclaims the stale handshake client and succeeds.
      first.instances[0]!.setToolGroupsSurvive(false);
      const discovered = await adapter.discover();
      assert.equal(first.instances[0]?.closed, true);
      assert.equal(next!.instances.length, 1);
      assert.equal(discovered.models.length, 2);
    });

    test("handshake auth failure with lingering close preserves auth error and reclaims via adapter.close()", async () => {
      const { adapter, first } = createDiscoveryHarness({
        initialToolGroupsSurvive: true,
        initializeError: { code: GROK_ACP_ERROR_CODES.AUTH_REQUIRED, message: "authentication required" },
      });

      const caught = await captureRejection(adapter.discover());
      assert.ok(caught instanceof DiscoveryError);
      assert.match(caught.message, /authentication required/);
      assert.equal(isTransientDiscoveryError(caught), false);
      assert.equal(first.instances[0]?.closed, false);

      await assert.rejects(() => adapter.close(), /still running/);
      first.instances[0]!.setToolGroupsSurvive(false);
      await adapter.close();
      assert.equal(first.instances[0]?.closed, true);
    });
  });

  test("openSession supports all five modes, omits Suco on plan/side, rejects side fork/resume, and enforces HTTP MCP for writable sessions", async () => {
    const processes = createProcesses();
    const mock = createMockGrokFactory();
    const adapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: mock.factory,
    });
    cleanups.push(() => adapter.close());

    // Side chat with mainNativeId MUST fail fast without spawning (contract guard, not ResumeUnavailable).
    await assert.rejects(
      () =>
        adapter.openSession({
          threadId: "t-side-fork",
          cwd: "/repo",
          resume: null,
          selection: DEFAULT_SELECTION,
          permissionMode: "plan",
          suco: null,
          side: { mainNativeId: "main-grok-id", preface: "side" },
          onEvent: () => {},
        }),
      (err) =>
        err instanceof Error && !(err instanceof ResumeUnavailable) && /does not support forking/i.test(err.message),
    );
    // Side chat with resume !== null MUST fail fast without spawning!
    await assert.rejects(
      () =>
        adapter.openSession({
          threadId: "t-side-resume",
          cwd: "/repo",
          resume: "old-side-id",
          selection: DEFAULT_SELECTION,
          permissionMode: "plan",
          suco: null,
          side: { mainNativeId: null, preface: "side" },
          onEvent: () => {},
        }),
      /cannot resume/i,
    );
    // Live grant different from launch mode MUST fail fast with LaunchPermissionChanged without spawning!
    await assert.rejects(
      () =>
        adapter.openSession({
          threadId: "t-tight-open",
          cwd: "/repo",
          resume: null,
          selection: DEFAULT_SELECTION,
          permissionMode: "auto",
          currentPermissionMode: () => "ask",
          suco: null,
          onEvent: () => {},
        }),
      LaunchPermissionChanged,
    );
    // Live grant null (revoked) MUST throw a plain revocation error, NOT LaunchPermissionChanged!
    {
      let caught: unknown;
      try {
        await adapter.openSession({
          threadId: "t-revoked-open",
          cwd: "/repo",
          resume: null,
          selection: DEFAULT_SELECTION,
          permissionMode: "auto",
          currentPermissionMode: () => null,
          suco: null,
          onEvent: () => {},
        });
      } catch (e) {
        caught = e;
      }
      assert.equal(caught instanceof LaunchPermissionChanged, false);
      assert.match(caught instanceof Error ? caught.message : String(caught), /revoked/i);
    }
    assert.equal(mock.instances.length, 0);

    // All 5 modes open with their exact launch permissionMode and expected ACP mode.
    for (const mode of ["plan", "ask", "auto", "review", "full"] as const) {
      const s = await adapter.openSession({
        threadId: `t-mode-${mode}`,
        cwd: "/repo",
        resume: null,
        selection: DEFAULT_SELECTION,
        permissionMode: mode,
        suco: { url: "http://127.0.0.1:9000/mcp", token: `tok-${mode}`, instructions: "inst" },
        onEvent: () => {},
      });
      const inst = mock.instances.at(-1)!;
      assert.equal(inst.permissionMode, mode);
      assert.deepEqual(s.appliedPermissionMode, { current: mode, next: mode });
      assert.equal(s.requiresReopenForPermissionMode?.(mode), false);
      const newCall = inst.calls.find((c) => c.method === "session/new")!;
      if (mode === "plan") {
        assert.deepEqual(newCall.params.mcpServers, []);
        assert.ok(inst.calls.some((c) => c.method === "session/set_mode" && c.params.modeId === "ask"));
      } else {
        assert.equal((newCall.params.mcpServers as unknown[]).length, 1);
      }
      await s.close();
    }

    // Plan and side chats succeed WITHOUT mcpCapabilities.http even if input.suco is passed (no Suco injection).
    const noHttpPlanMock = createMockGrokFactory({ mcpCapabilities: null });
    const noHttpPlanAdapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: noHttpPlanMock.factory,
    });
    const planSession = await noHttpPlanAdapter.openSession({
      threadId: "t-plan-no-http",
      cwd: "/repo",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "plan",
      suco: { url: "http://127.0.0.1:9000/mcp", token: "tok", instructions: "inst" },
      onEvent: () => {},
    });
    assert.deepEqual(noHttpPlanMock.instances[0]!.calls.find((c) => c.method === "session/new")?.params.mcpServers, []);
    await planSession.close();

    // Historical writable side chat runs at its granted mode (e.g. ask) with NO Suco MCP injection!
    const writableSide = await noHttpPlanAdapter.openSession({
      threadId: "t-side-writable",
      cwd: "/repo",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "ask",
      suco: { url: "http://127.0.0.1:9000/mcp", token: "tok", instructions: "inst" },
      side: { mainNativeId: null, preface: "Historical writable side chat." },
      onEvent: () => {},
    });
    assert.equal(noHttpPlanMock.instances[1]!.permissionMode, "ask");
    assert.deepEqual(noHttpPlanMock.instances[1]!.calls.find((c) => c.method === "session/new")?.params.mcpServers, []);
    assert.deepEqual(writableSide.appliedPermissionMode, { current: "ask", next: "ask" });
    await writableSide.close();

    // Undeclared or false mcpCapabilities.http MUST fail when Suco MCP is requested on writable non-side sessions.
    for (const mcpCapabilities of [null, {}, { http: false }] as const) {
      const noHttpMock = createMockGrokFactory({ mcpCapabilities });
      const noHttpAdapter = new GrokAdapter({
        processes,
        log: () => {},
        path: async () => "",
        clientVersion: "0.1.0",
        executableOverride: "/fake/grok",
        transportFactory: noHttpMock.factory,
      });
      await assert.rejects(
        () =>
          noHttpAdapter.openSession({
            threadId: "t-no-http",
            cwd: "/repo",
            resume: null,
            selection: DEFAULT_SELECTION,
            permissionMode: "ask",
            suco: { url: "http://127.0.0.1:9000/mcp", token: "tok", instructions: "inst" },
            onEvent: () => {},
          }),
        /HTTP MCP/,
      );
      assert.equal(noHttpMock.instances[0]?.closed, true);
    }

    // Two concurrent sessions -> two distinct processes & distinct random Suco MCP server names.
    const beforeCount = mock.instances.length;
    const events1: HarnessEvent[] = [];
    const events2: HarnessEvent[] = [];
    const s1 = await adapter.openSession({
      threadId: "t1",
      cwd: "/repo-a",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: { url: "http://127.0.0.1:9000/mcp", token: "tok-1", instructions: "inst" },
      onEvent: (e) => events1.push(e),
    });
    const s2 = await adapter.openSession({
      threadId: "t2",
      cwd: "/repo-b",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: { url: "http://127.0.0.1:9000/mcp", token: "tok-2", instructions: "inst" },
      onEvent: (e) => events2.push(e),
    });

    assert.equal(mock.instances.length, beforeCount + 2);
    assert.equal(mock.instances[beforeCount]?.cwd, "/repo-a");
    assert.equal(mock.instances[beforeCount + 1]?.cwd, "/repo-b");

    const new1 = mock.instances[beforeCount]!.calls.find((c) => c.method === "session/new")!;
    const new2 = mock.instances[beforeCount + 1]!.calls.find((c) => c.method === "session/new")!;
    const mcp1 = (
      new1.params.mcpServers as Array<{ name: string; headers: Array<{ name: string; value: string }> }>
    )[0]!;
    const mcp2 = (
      new2.params.mcpServers as Array<{ name: string; headers: Array<{ name: string; value: string }> }>
    )[0]!;
    assert.match(mcp1.name, /^suco_[0-9a-f]{12}$/);
    assert.match(mcp2.name, /^suco_[0-9a-f]{12}$/);
    assert.notEqual(mcp1.name, mcp2.name);
    assert.deepEqual(mcp1.headers, [{ name: "Authorization", value: "Bearer tok-1" }]);
    assert.deepEqual(mcp2.headers, [{ name: "Authorization", value: "Bearer tok-2" }]);

    await s1.close();
    assert.equal(mock.instances[beforeCount]?.closed, true);
    assert.equal(mock.instances[beforeCount + 1]?.closed, false);

    await s2.close();
    assert.equal(mock.instances[beforeCount + 1]?.closed, true);
  });

  test("Host side chat opens a fresh read-only plan session directly without attempting native fork", async () => {
    const mock = createMockGrokFactory();
    const { adapter, sessions, orchestrator } = await managedGrok(mock);
    const openSideMainIds: Array<string | null> = [];
    const origOpen = adapter.openSession.bind(adapter);
    adapter.openSession = async (input) => {
      if (input.side) openSideMainIds.push(input.side.mainNativeId);
      return origOpen(input);
    };

    // 1. Run one turn in the main Grok thread so it has a bound nativeThreadId.
    orchestrator.dispatch({
      commandId: "main-msg-1",
      command: { type: "thread.sendMessage", threadId: "thread", messageId: "m1", text: "Main question" },
    });
    await sessions.idle();
    const mainNativeId = orchestrator.readModel.nativeThreadId("thread", "grok");
    assert.equal(mainNativeId, "grok-1");

    // 2. Open a read-only side chat anchored to the main thread, prewarm it, and send two turns.
    orchestrator.dispatch({
      commandId: "create-side",
      command: {
        type: "side.open",
        threadId: "side-1",
        ownerThreadId: "thread",
        anchor: {
          mainProvider: "grok",
          mainNativeId: mainNativeId ?? null,
          throughTurnId: orchestrator.readModel.history("thread", null, 10).turns[0]?.id ?? null,
          claudeMessageUuid: null,
          codexLastTurnId: null,
          throughOrdinal: orchestrator.readModel.nextItemOrdinal("thread") - 1,
          contextAfter: 0,
          runningTurnId: null,
          mainTurnRunning: false,
          mainRunningPrompt: null,
          mainRunningPartial: null,
        },
      },
    });
    sessions.prewarmSide("side-1");
    await sessions.idle();
    orchestrator.dispatch({
      commandId: "side-msg-1",
      command: { type: "thread.sendMessage", threadId: "side-1", messageId: "sm1", text: "Side question 1" },
    });
    await sessions.idle();
    orchestrator.dispatch({
      commandId: "side-msg-2",
      command: { type: "thread.sendMessage", threadId: "side-1", messageId: "sm2", text: "Side question 2" },
    });
    await sessions.idle();

    // Grok declares supportsSideFork=false: SessionManager opens a fresh side session directly (never passes mainNativeId).
    assert.deepEqual(openSideMainIds, [null]);
    const sideInst = mock.instances.at(-1)!;
    assert.equal(mock.instances.length, 3); // discovery + main + prewarmed side
    assert.equal(sideInst.permissionMode, "plan");
    assert.equal(
      sideInst.calls.some((c) => c.method === "session/resume"),
      false,
    );
    assert.ok(sideInst.calls.some((c) => c.method === "session/set_mode" && c.params.modeId === "ask"));
    assert.deepEqual(sideInst.calls.find((c) => c.method === "session/new")?.params.mcpServers, []);

    const sidePrompts = sideInst.calls.filter((c) => c.method === "session/prompt");
    assert.equal(sidePrompts.length, 2);
    const firstText = JSON.stringify(sidePrompts[0]!.params.prompt);
    const secondText = JSON.stringify(sidePrompts[1]!.params.prompt);
    assert.ok(firstText.includes("Main question"), "first side turn includes anchored main context");
    assert.ok(firstText.includes("=== The user's side question ==="), "first side turn uses withSidePreface");
    assert.ok(firstText.includes("Side question 1"));
    assert.equal(secondText.includes("=== The user's side question ==="), false, "preface only added once");
    assert.ok(secondText.includes("Side question 2"));

    // Side chat must NEVER bind a nativeThreadId.
    assert.equal(orchestrator.readModel.nativeThreadId("side-1", "grok"), undefined);
  });

  test("resume validates response/id, guards Path not found with cwd existence, and keeps binding on capability/read/auth/rate errors", async () => {
    const dir = makeTempDir("suco-grok-resume-");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const missingCwd = join(dir, "does-not-exist");
    const processes = createProcesses();

    // 1. Resume waits for in-flight close of the same native session id.
    const closeEntered = deferred();
    const closeGate = deferred();
    const order: string[] = [];
    const raceMock = createMockGrokFactory({
      onCloseSession: async () => {
        order.push("close:start");
        closeEntered.resolve();
        await closeGate.promise;
        order.push("close:end");
      },
      onResume: () => {
        order.push("resume:call");
        return {};
      },
    });
    const adapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: raceMock.factory,
    });
    cleanups.push(() => adapter.close());

    const s1 = await adapter.openSession({
      threadId: "t1",
      cwd: dir,
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: null,
      onEvent: () => {},
    });
    const nativeId = s1.nativeThreadId;

    await assert.rejects(
      () =>
        adapter.openSession({
          threadId: "t1",
          cwd: dir,
          resume: nativeId,
          selection: DEFAULT_SELECTION,
          permissionMode: "full",
          suco: null,
          onEvent: () => {},
        }),
      /already open/,
    );

    const closing = s1.close();
    const resuming = adapter.openSession({
      threadId: "t1",
      cwd: dir,
      resume: nativeId,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: null,
      onEvent: () => {},
    });
    await closeEntered.promise;
    assert.deepEqual(order, ["close:start"]);
    assert.equal(raceMock.instances.length, 1);
    closeGate.resolve();
    const [, resumed] = await Promise.all([closing, resuming]);
    assert.equal(resumed.nativeThreadId, nativeId);
    assert.deepEqual(order, ["close:start", "close:end", "resume:call"]);
    await resumed.close();

    // 2. Resume returning mismatched sessionId or non-object response MUST reject and close transport.
    for (const badResult of [{ sessionId: "wrong-id" }, { sessionId: "" }, null, "bad"] as const) {
      const badMock = createMockGrokFactory({ onResume: () => ({ result: badResult }) });
      const badAdapter = new GrokAdapter({
        processes,
        log: () => {},
        path: async () => "",
        clientVersion: "0.1.0",
        executableOverride: "/fake/grok",
        transportFactory: badMock.factory,
      });
      let caught: unknown;
      try {
        await badAdapter.openSession({
          threadId: "t-bad-res",
          cwd: dir,
          resume: "expected-id",
          selection: DEFAULT_SELECTION,
          permissionMode: "full",
          suco: null,
          onEvent: () => {},
        });
      } catch (e) {
        caught = e;
      }
      assert.ok(caught instanceof Error);
      assert.equal(caught instanceof ResumeUnavailable, false);
      assert.equal(badMock.instances[0]?.closed, true);
    }

    // 3. Handshake missing sessionCapabilities.resume MUST NOT throw ResumeUnavailable.
    const noResumeCapMock = createMockGrokFactory({ sessionCapabilities: { list: {}, close: {} } });
    const noResumeCapAdapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: noResumeCapMock.factory,
    });
    let capErr: unknown;
    try {
      await noResumeCapAdapter.openSession({
        threadId: "t-no-cap",
        cwd: dir,
        resume: "existing-id",
        selection: DEFAULT_SELECTION,
        permissionMode: "full",
        suco: null,
        onEvent: () => {},
      });
    } catch (e) {
      capErr = e;
    }
    assert.ok(capErr instanceof Error);
    assert.equal(capErr instanceof ResumeUnavailable, false);
    assert.equal(noResumeCapMock.instances[0]?.closed, true);

    // 4. Resume RPC errors:
    // -32002 -> ResumeUnavailable;
    // -32603 "Path not found." with existing cwd -> ResumeUnavailable;
    // -32603 "Path not found." with MISSING cwd -> NOT ResumeUnavailable;
    // -32601 / -32603 read/corrupt / -32000 / -32003 -> NOT ResumeUnavailable.
    const cases: Array<[number, string, string, boolean]> = [
      [GROK_ACP_ERROR_CODES.SESSION_NOT_FOUND, "Session not found", dir, true],
      [GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Path not found.", dir, true],
      [GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Path not found.", missingCwd, false],
      [GROK_ACP_ERROR_CODES.METHOD_NOT_FOUND, "Method not found", dir, false],
      [GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Failed to read session", dir, false],
      [GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Session corrupt", dir, false],
      [GROK_ACP_ERROR_CODES.AUTH_REQUIRED, "Auth expired", dir, false],
      [GROK_ACP_ERROR_CODES.RATE_LIMITED, "Rate limited", dir, false],
    ];
    for (const [code, msg, cwd, expectUnavailable] of cases) {
      const errMock = createMockGrokFactory({ onResume: () => ({ error: { code, message: msg } }) });
      const errAdapter = new GrokAdapter({
        processes,
        log: () => {},
        path: async () => "",
        clientVersion: "0.1.0",
        executableOverride: "/fake/grok",
        transportFactory: errMock.factory,
      });
      let caught: unknown;
      try {
        await errAdapter.openSession({
          threadId: "t-err",
          cwd,
          resume: "missing-id",
          selection: DEFAULT_SELECTION,
          permissionMode: "full",
          suco: null,
          onEvent: () => {},
        });
      } catch (e) {
        caught = e;
      }
      assert.equal(
        caught instanceof ResumeUnavailable,
        expectUnavailable,
        `expected ResumeUnavailable=${expectUnavailable} for (${code}, ${msg}, cwd=${cwd})`,
      );
      assert.equal(errMock.instances[0]?.closed, true);
    }
  });

  test("adapter.close() racing with an in-flight openSession closes the spawned transport cleanly", async () => {
    const processes = createProcesses();

    const newEntered = deferred();
    const newDelay = deferred();
    const mock = createMockGrokFactory({
      onNew: () => {
        newEntered.resolve();
        return { delay: newDelay.promise };
      },
    });
    const adapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: mock.factory,
    });

    const opening = adapter.openSession({
      threadId: "t-race",
      cwd: "/repo",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: null,
      onEvent: () => {},
    });
    await newEntered.promise;
    const closing = adapter.close();
    newDelay.resolve();

    await assert.rejects(() => opening, /closed while opening/i);
    await closing;
    assert.equal(mock.instances.length, 1);
    assert.equal(mock.instances[0]?.closed, true);
  });

  test("S1: connectGrok passes sucoToken so session/new, session/resume, set_model, close errors and logs never leak token or error.data", async () => {
    const processes = createProcesses();
    const secret = "suco-ephemeral-token-998877";
    const logs: string[] = [];
    const log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));

    // 1. session/new error echoing token in message & data
    const newErrMock = createMockGrokFactory({
      onNew: () => ({
        error: { code: -32603, message: `MCP init failed for Bearer ${secret}`, data: { auth: `Bearer ${secret}` } },
      }),
    });
    const newErrAdapter = new GrokAdapter({
      processes,
      log,
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: newErrMock.factory,
    });
    let caughtNew: unknown;
    try {
      await newErrAdapter.openSession({
        threadId: "t-s1-new",
        cwd: "/repo",
        resume: null,
        selection: DEFAULT_SELECTION,
        permissionMode: "full",
        suco: { url: "http://127.0.0.1:9000/mcp", token: secret, instructions: "inst" },
        onEvent: () => {},
      });
    } catch (e) {
      caughtNew = e;
    }
    assert.ok(caughtNew instanceof AcpRpcError);
    assert.equal(caughtNew.data, undefined);
    assert.ok(!caughtNew.message.includes(secret));
    assert.match(caughtNew.message, /\[REDACTED\]/);

    // 2. session/resume -32002 (ResumeUnavailable) echoing token
    const resumeErrMock = createMockGrokFactory({
      onResume: () => ({
        error: {
          code: GROK_ACP_ERROR_CODES.SESSION_NOT_FOUND,
          message: `Session not found for ${secret}`,
          data: { secret },
        },
      }),
    });
    const resumeErrAdapter = new GrokAdapter({
      processes,
      log,
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: resumeErrMock.factory,
    });
    let caughtResume: unknown;
    try {
      await resumeErrAdapter.openSession({
        threadId: "t-s1-res",
        cwd: "/repo",
        resume: "old-id",
        selection: DEFAULT_SELECTION,
        permissionMode: "full",
        suco: { url: "http://127.0.0.1:9000/mcp", token: secret, instructions: "inst" },
        onEvent: () => {},
      });
    } catch (e) {
      caughtResume = e;
    }
    assert.ok(caughtResume instanceof ResumeUnavailable);
    assert.ok(!caughtResume.message.includes(secret));
    assert.match(caughtResume.message, /\[REDACTED\]/);

    // 3. session/set_model error + non-JSON stdout line echoing token
    const modelErrMock = createMockGrokFactory({
      onSetModel: () => ({
        error: { code: -32603, message: `set_model leaked ${secret}`, data: { token: secret } },
      }),
    });
    const modelErrAdapter = new GrokAdapter({
      processes,
      log,
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: modelErrMock.factory,
    });
    let caughtModel: unknown;
    try {
      await modelErrAdapter.openSession({
        threadId: "t-s1-model",
        cwd: "/repo",
        resume: null,
        selection: DEFAULT_SELECTION,
        permissionMode: "full",
        suco: { url: "http://127.0.0.1:9000/mcp", token: secret, instructions: "inst" },
        onEvent: () => {},
      });
    } catch (e) {
      caughtModel = e;
    }
    assert.ok(caughtModel instanceof AcpRpcError);
    assert.equal(caughtModel.data, undefined);
    assert.ok(!caughtModel.message.includes(secret));
    assert.match(caughtModel.message, /\[REDACTED\]/);

    // 4. Live session receiving non-JSON stdout containing secret must never log secret.
    const okMock = createMockGrokFactory();
    const okAdapter = new GrokAdapter({
      processes,
      log,
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: okMock.factory,
    });
    const stdoutConsumed = deferred();
    const session = await okAdapter.openSession({
      threadId: "t-s1-ok",
      cwd: "/repo",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: { url: "http://127.0.0.1:9000/mcp", token: secret, instructions: "inst" },
      onEvent: (event) => {
        if (event.type === "session.permissionsChanged") stdoutConsumed.resolve();
      },
    });
    // Send a trailing notification on the exact same stdout stream so we prove the preceding
    // non-JSON line was consumed and processed before asserting `logs` has no leaked secret.
    okMock.instances[0]!.sendRawStdout(`debug: Authorization: Bearer ${secret}`);
    okMock.instances[0]!.sendRawStdout(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: session.nativeThreadId,
          update: { sessionUpdate: "current_mode_update", currentModeId: "ask" },
        },
      }),
    );
    await stdoutConsumed.promise;
    await session.close();

    for (const line of logs) {
      assert.ok(!line.includes(secret), `log leaked secret: ${line}`);
    }
  });

  test("openSession throws LaunchPermissionChanged only after confirming old process cleanup, and distinguishes revocation/auth/CLI errors", async () => {
    const processes = createProcesses();

    // 1. Permission changes mid-open (during session/set_model) & cleanup succeeds -> throws LaunchPermissionChanged!
    {
      let liveGrant: PermissionMode | null = "auto";
      const mock = createMockGrokFactory({
        onSetModel() {
          liveGrant = "ask";
          return {};
        },
      });
      const adapter = new GrokAdapter({
        processes,
        log: () => {},
        path: async () => "",
        clientVersion: "0.1.0",
        executableOverride: "/fake/grok",
        transportFactory: mock.factory,
      });
      await assert.rejects(
        () =>
          adapter.openSession({
            threadId: "t-lpc-ok",
            cwd: "/repo",
            resume: null,
            selection: DEFAULT_SELECTION,
            permissionMode: "auto",
            currentPermissionMode: () => liveGrant,
            suco: null,
            onEvent: () => {},
          }),
        LaunchPermissionChanged,
      );
      assert.equal(mock.instances.length, 1);
      assert.equal(mock.instances[0]?.closed, true);
    }

    // 2. Permission changes mid-open, but old process cleanup FAILS -> propagates cleanup error (NOT LaunchPermissionChanged)!
    {
      let liveGrant: PermissionMode | null = "auto";
      const mock = createMockGrokFactory({
        onSetModel() {
          liveGrant = "ask";
          mock.instances[0]!.setToolGroupsSurvive(true);
          return {};
        },
      });
      const adapter = new GrokAdapter({
        processes,
        log: () => {},
        path: async () => "",
        clientVersion: "0.1.0",
        executableOverride: "/fake/grok",
        transportFactory: mock.factory,
      });
      let caught: unknown;
      try {
        await adapter.openSession({
          threadId: "t-lpc-dirty",
          cwd: "/repo",
          resume: null,
          selection: DEFAULT_SELECTION,
          permissionMode: "auto",
          currentPermissionMode: () => liveGrant,
          suco: null,
          onEvent: () => {},
        });
      } catch (e) {
        caught = e;
      }
      assert.equal(caught instanceof LaunchPermissionChanged, false);
      assert.match(caught instanceof Error ? caught.message : String(caught), /still running/);
      assert.equal(mock.instances[0]?.closed, false);
      // Allow cleanup in teardown
      mock.instances[0]!.setToolGroupsSurvive(false);
      await adapter.close();
    }

    // 3. authorizeNative error takes precedence over LaunchPermissionChanged even if liveGrant also changed.
    {
      let liveGrant: PermissionMode | null = "auto";
      let revoked = false;
      const mock = createMockGrokFactory({
        onSetModel() {
          liveGrant = "ask";
          revoked = true;
          return {};
        },
      });
      const adapter = new GrokAdapter({
        processes,
        log: () => {},
        path: async () => "",
        clientVersion: "0.1.0",
        executableOverride: "/fake/grok",
        transportFactory: mock.factory,
      });
      let caught: unknown;
      try {
        await adapter.openSession({
          threadId: "t-lpc-auth",
          cwd: "/repo",
          resume: null,
          selection: DEFAULT_SELECTION,
          permissionMode: "auto",
          currentPermissionMode: () => liveGrant,
          authorizeNative() {
            if (revoked) throw new Error("device revoked");
          },
          suco: null,
          onEvent: () => {},
        });
      } catch (e) {
        caught = e;
      }
      assert.equal(caught instanceof LaunchPermissionChanged, false);
      assert.match(caught instanceof Error ? caught.message : String(caught), /device revoked/);
      assert.equal(mock.instances[0]?.closed, true);
    }

    // 4. ResumeUnavailable + failed client.close() MUST propagate sanitized cleanup error (NOT ResumeUnavailable)
    //    so Host does not immediately fall back to open(null) while the failed process is unreclaimed.
    {
      const secret = "suco-resume-cleanup-secret-777";
      const mock = createMockGrokFactory({
        onResume() {
          mock.instances[0]!.setToolGroupsSurvive(true);
          return { error: { code: GROK_ACP_ERROR_CODES.SESSION_NOT_FOUND, message: "Session not found" } };
        },
      });
      const wrappedFactory: NonNullable<GrokAdapterOptions["transportFactory"]> = (opts) => {
        const base = mock.factory(opts);
        return {
          ...base,
          async close() {
            try {
              await base.close();
            } catch (err) {
              throw new Error(`${err instanceof Error ? err.message : String(err)} (Bearer ${secret})`, { cause: err });
            }
          },
        };
      };
      const adapter = new GrokAdapter({
        processes,
        log: () => {},
        path: async () => "",
        clientVersion: "0.1.0",
        executableOverride: "/fake/grok",
        transportFactory: wrappedFactory,
      });
      let caught: unknown;
      try {
        await adapter.openSession({
          threadId: "t-resume-dirty",
          cwd: "/repo",
          resume: "missing-id",
          selection: DEFAULT_SELECTION,
          permissionMode: "full",
          suco: { url: "http://127.0.0.1:9000/mcp", token: secret, instructions: "inst" },
          onEvent: () => {},
        });
      } catch (e) {
        caught = e;
      }
      assert.equal(caught instanceof ResumeUnavailable, false);
      assert.ok(caught instanceof Error);
      assert.match(caught.message, /still running/);
      assert.equal(caught.message.includes(secret), false);
      assert.match(caught.message, /\[REDACTED\]/);
      mock.instances[0]!.setToolGroupsSurvive(false);
      await adapter.close();
    }
  });

  test("M2 + resume: failed close retries reclamation serially on resume, never spawns until reclaimed, and preserves active/concurrent locks", async () => {
    const processes = createProcesses();
    const mock = createMockGrokFactory();
    const adapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: mock.factory,
    });
    cleanups.push(() => adapter.close());

    const s1 = await adapter.openSession({
      threadId: "t-m2",
      cwd: "/repo",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: null,
      onEvent: () => {},
    });
    const nativeId = s1.nativeThreadId;

    // Active (unclosed) session still rejects duplicate resume with "already open".
    await assert.rejects(
      () =>
        adapter.openSession({
          threadId: "t-m2",
          cwd: "/repo",
          resume: nativeId,
          selection: DEFAULT_SELECTION,
          permissionMode: "full",
          suco: null,
          onEvent: () => {},
        }),
      /already open/,
    );

    // First close kills CLI (`cliExited=true`) but tool group survives -> must reject & keep session registered.
    mock.instances[0]!.setToolGroupsSurvive(true);
    await assert.rejects(() => s1.close(), /still running/);
    assert.equal(mock.instances[0]!.cliExited, true);
    assert.equal(mock.instances[0]!.closed, false);

    // Resume retries reclamation on demand: while tool groups still live, MUST fail with cleanup error and NOT spawn!
    await assert.rejects(
      () =>
        adapter.openSession({
          threadId: "t-m2",
          cwd: "/repo",
          resume: nativeId,
          selection: DEFAULT_SELECTION,
          permissionMode: "full",
          suco: null,
          onEvent: () => {},
        }),
      /still running/,
    );
    assert.equal(mock.instances.length, 1, "must not spawn replacement while old process is unreclaimed");

    // Once lingering tool groups can stop, resume retries cleanup on demand WITHOUT needing an extra manual s1.close()!
    mock.instances[0]!.setToolGroupsSurvive(false);
    const resuming = adapter.openSession({
      threadId: "t-m2",
      cwd: "/repo",
      resume: nativeId,
      selection: { provider: "grok", model: "grok-4", effort: "high", speed: null, ultracode: false },
      effortSource: "explicit",
      permissionMode: "full",
      suco: null,
      onEvent: () => {},
    });
    // Concurrent resume attempt for the same nativeId while retry cleanup/open is in flight MUST be rejected!
    await assert.rejects(
      () =>
        adapter.openSession({
          threadId: "t-m2",
          cwd: "/repo",
          resume: nativeId,
          selection: DEFAULT_SELECTION,
          permissionMode: "full",
          suco: null,
          onEvent: () => {},
        }),
      /already open/,
    );
    const resumed = await resuming;
    assert.equal(mock.instances[0]!.closed, true);
    const resumeCalls = mock.instances[1]!.calls;
    assert.ok(resumeCalls.some((c) => c.method === "session/resume" && c.params.sessionId === nativeId));
    assert.ok(resumeCalls.some((c) => c.method === "session/set_model" && c.params.modelId === "grok-4"));
    assert.ok(
      resumeCalls.some(
        (c) =>
          c.method === "session/set_config_option" &&
          c.params.configId === "reasoning_effort" &&
          c.params.value === "high",
      ),
    );
    await resumed.close();
  });

  test("discover merges passive inspect skills with handshake._meta.availableCommands and emits onCommandsChanged", async () => {
    const tmp = makeTempDir("suco-grok-discover-skills-");
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const skillPath = join(tmp, "bundled-imagine", "SKILL.md");
    mkdirSync(join(skillPath, ".."), { recursive: true });
    writeFileSync(skillPath, "# imagine\n");

    const mock = createMockGrokFactory({
      initializeMeta: {
        availableCommands: [{ name: "compact", description: "Compact", input: null }],
      },
    });
    const adapter = new GrokAdapter({
      processes: createProcesses(),
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: mock.factory,
      inspect: async (cwd) => ({
        cwd,
        projectRoot: null,
        projectTrusted: true,
        projectInstructions: [],
        skills: [
          {
            name: "imagine",
            description: "Generate image",
            source: { type: "bundled", path: skillPath },
            userInvocable: true,
            collidesWith: "imagine",
            invocableAs: "bundled:imagine",
          },
        ],
      }),
    });
    cleanups.push(() => adapter.close());

    assert.equal(adapter.skills.supported, true);
    const pushedCommands: string[][] = [];
    adapter.onCommandsChanged((cmds) => pushedCommands.push(cmds.map((c) => c.name)));
    const discovered = await adapter.discover();
    assert.deepEqual(
      discovered.commands?.map((c) => `${c.kind}:${c.name}`),
      ["skill:imagine", "command:compact"],
    );
    assert.equal(pushedCommands.length, 1);
  });

  test("live session available_commands_update clears pendingSession and startTurn compiles alias skills", async () => {
    const tmp = makeTempDir("suco-grok-session-skills-");
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const repo = join(tmp, "repo");
    const skillPath = join(tmp, "bundled-imagine", "SKILL.md");
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(skillPath, ".."), { recursive: true });
    writeFileSync(skillPath, "# imagine\n");
    const canonicalRepo = realpathSync(repo);

    const mock = createMockGrokFactory({
      initializeMeta: { availableCommands: [{ name: "compact", description: "Compact", input: null }] },
    });
    const adapter = new GrokAdapter({
      processes: createProcesses(),
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
      executableOverride: "/fake/grok",
      transportFactory: mock.factory,
      inspect: async (cwd) => ({
        cwd,
        projectRoot: canonicalRepo,
        projectTrusted: true,
        projectInstructions: [],
        skills: [
          {
            name: "imagine",
            description: "Generate image",
            source: { type: "bundled", path: skillPath },
            userInvocable: true,
            collidesWith: "imagine",
            invocableAs: "bundled:imagine",
          },
          {
            name: "repo-skill",
            description: "Project skill",
            source: { type: "project", path: null },
            userInvocable: true,
          },
        ],
      }),
    });
    cleanups.push(() => adapter.close());

    const events: HarnessEvent[] = [];
    const session = await adapter.openSession({
      threadId: "t-skills",
      cwd: repo,
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: null,
      onEvent: (event) => events.push(event),
    });
    const inst = mock.instances.at(-1)!;
    const beforeUpdate = await adapter.skillDiscovery.discover({ cwd: repo, nativeThreadId: session.nativeThreadId });
    assert.equal(beforeUpdate.pendingSession, true);

    inst.sendRawStdout(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: session.nativeThreadId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "compact", description: "Compact", input: null },
              { name: "deep-research", description: "Deep research", input: { hint: "<query>" } },
              { name: "builtin:imagine", description: "Generate image", input: { hint: "<prompt>" } },
            ],
          },
        },
      }),
    );
    await new Promise((r) => setImmediate(r));
    assert.ok(
      events.some(
        (e) =>
          e.type === "commands.updated" && e.names.includes("deep-research") && e.names.includes("builtin:imagine"),
      ),
    );
    const afterUpdate = await adapter.skillDiscovery.discover({ cwd: repo, nativeThreadId: session.nativeThreadId });
    assert.equal(afterUpdate.pendingSession, undefined);
    const imagineDesc = afterUpdate.skills.find((s) => s.name === "imagine")!;
    assert.equal(imagineDesc.kind, "skill");
    assert.equal(imagineDesc.argumentHint, "<prompt>");
    assert.ok(afterUpdate.skills.some((s) => s.kind === "command" && s.name === "deep-research"));
    assert.ok(afterUpdate.skills.some((s) => s.kind === "skill" && s.name === "repo-skill"));

    await session.startTurn({
      inputId: "m-skill",
      text: "$imagine a blue whale",
      skills: [{ start: 0, end: 8, name: "imagine", identity: imagineDesc.identity }],
      attachments: [],
    });
    await new Promise((r) => setImmediate(r));
    const promptCall = inst.calls.find((c) => c.method === "session/prompt");
    assert.deepEqual(promptCall?.params.prompt, [{ type: "text", text: "/bundled:imagine a blue whale" }]);
    await session.close();
  });

  test("ruleFiles and workspaceTrust validate projectRoot boundaries, enforce beforeWrite, and verify post-grant inspect", async () => {
    const tmp = makeTempDir("suco-grok-trust-e2e-");
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
    const home = join(tmp, "home");
    const repo = join(tmp, "app2");
    const decoyPrefix = join(tmp, "app");
    const userAgents = join(home, ".grok", "AGENTS.md");
    const projAgents = join(repo, "AGENTS.md");
    mkdirSync(join(home, ".grok"), { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(decoyPrefix, { recursive: true });
    writeFileSync(userAgents, "# user rules\n");
    writeFileSync(projAgents, "# project rules\n");
    const canonicalRepo = realpathSync(repo);
    const canonicalDecoy = realpathSync(decoyPrefix);
    const canonicalUserAgents = realpathSync(userAgents);
    const canonicalProjAgents = realpathSync(projAgents);

    let inspectTrustedOverride: boolean | null = null;
    let reportedRoot: string | null = canonicalRepo;
    const adapter = new GrokAdapter({
      processes: createProcesses(),
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
      home,
      executableOverride: "/fake/grok",
      transportFactory: createMockGrokFactory().factory,
      inspect: async (cwd, { env }) => {
        const trustFile = join(env.HOME ?? home, ".grok", "trusted_folders.toml");
        const trustedOnDisk =
          existsSync(trustFile) && readFileSync(trustFile, "utf8").includes(JSON.stringify(canonicalRepo));
        const projectTrusted = inspectTrustedOverride ?? (cwd === "/" ? true : trustedOnDisk);
        return {
          cwd,
          projectRoot: cwd === "/" ? null : reportedRoot,
          projectTrusted,
          projectInstructions: [
            { path: canonicalUserAgents, scope: "global", fileType: "agents_md" },
            ...(cwd !== "/" && projectTrusted
              ? [{ path: canonicalProjAgents, scope: "project", fileType: "agents_md" }]
              : []),
          ],
          skills: [],
        };
      },
    });
    cleanups.push(() => adapter.close());

    const trust = adapter.workspaceTrust;
    assert.equal(trust.supported, true);
    if (!trust.supported) assert.fail("expected workspaceTrust.supported");

    // Prefix sibling `/tmp/.../app` is NOT an ancestor of `/tmp/.../app2` -> rejected!
    reportedRoot = canonicalDecoy;
    await assert.rejects(() => trust.check(repo), /projectRoot outside/);
    await assert.rejects(() => trust.grant(repo), /projectRoot outside/);
    reportedRoot = canonicalRepo;

    assert.deepEqual(await adapter.ruleFiles({ cwd: repo, home }), [
      { path: canonicalUserAgents, scope: "user", providers: ["grok"] },
    ]);
    assert.deepEqual(await trust.check(repo), {
      state: "untrusted",
      targetPath: canonicalRepo,
      canGrant: true,
    });

    // Aborting inside beforeWrite leaves trusted_folders.toml unwritten.
    await assert.rejects(
      () =>
        trust.grant(repo, {
          beforeWrite(resolvedTargetPath) {
            assert.equal(resolvedTargetPath, canonicalRepo);
            throw new Error("aborted in beforeWrite");
          },
        }),
      /aborted in beforeWrite/,
    );
    assert.equal(existsSync(join(home, ".grok", "trusted_folders.toml")), false);

    // Grant succeeds, invalidates caches, returns { targetPath }, and unlocks project rules.
    let invalidatedCount = 0;
    adapter.skillDiscovery.onInvalidate(() => {
      invalidatedCount++;
    });
    const granted = await trust.grant(repo);
    assert.deepEqual(granted, { targetPath: canonicalRepo });
    assert.ok(invalidatedCount >= 1);
    assert.deepEqual(await trust.check(repo), {
      state: "trusted",
      targetPath: canonicalRepo,
      canGrant: true,
    });
    assert.deepEqual(await adapter.ruleFiles({ cwd: repo, home }), [
      { path: canonicalUserAgents, scope: "user", providers: ["grok"] },
      { path: canonicalProjAgents, scope: "project", providers: ["grok"] },
    ]);

    // If post-grant inspect still reports untrusted, grant() throws.
    inspectTrustedOverride = false;
    await assert.rejects(() => trust.grant(repo), /still reports .* as untrusted/);
  });
});
