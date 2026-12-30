import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { AcpRpcError, type AcpTransport } from "../acp/jsonRpcClient.ts";
import {
  type HarnessEvent,
  LaunchPermissionChanged,
  NonRetryableCompletionError,
  ResumeUnavailable,
} from "../contract.ts";
import { ProviderRegistry } from "../registry.ts";
import { GrokAdapter, type GrokAdapterOptions } from "./adapter.ts";
import { GROK_PERMISSION_POLICIES } from "./permissions.ts";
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
    let toolGroupsSurvive = false;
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
          const mcpCapabilities =
            behavior.mcpCapabilities === null ? undefined : (behavior.mcpCapabilities ?? { http: true });
          reply({
            protocolVersion: 1,
            agentCapabilities: {
              ...(mcpCapabilities !== undefined ? { mcpCapabilities } : {}),
              sessionCapabilities: behavior.sessionCapabilities ?? { list: {}, resume: {}, close: {} },
            },
          });
          break;
        }
        case "_x.ai/models/list":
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
  test("exposes five-mode capabilities from GROK_PERMISSION_POLICIES, nativeModeDescriptors, setup commands, and unavailable quota before detect", async () => {
    const processes = createProcesses();
    const adapter = new GrokAdapter({
      processes,
      log: () => {},
      path: async () => "",
      clientVersion: "0.1.0",
    });

    assert.equal(adapter.provider, "grok");
    assert.equal(adapter.displayName, "Grok Build");
    assert.deepEqual(adapter.capabilities.permissionModes, Object.keys(GROK_PERMISSION_POLICIES));
    assert.equal(adapter.capabilities.nativeModes?.ask, GROK_PERMISSION_POLICIES.ask.permission);
    assert.equal(adapter.capabilities.nativeModes?.auto, GROK_PERMISSION_POLICIES.auto.permission);
    assert.equal(adapter.capabilities.nativeModes?.review, GROK_PERMISSION_POLICIES.review.permission);
    assert.equal(adapter.capabilities.nativeModes?.full, GROK_PERMISSION_POLICIES.full.permission);
    assert.equal(adapter.capabilities.nativeModes?.plan, "ask + read-only");
    assert.deepEqual(adapter.capabilities.nativeModeDescriptors?.full, {
      mode: GROK_PERMISSION_POLICIES.full.permission,
      noteCode: "session_auto_approve",
    });
    assert.equal(adapter.capabilities.steer, false);
    assert.equal(adapter.capabilities.mcpStatus, false);
    assert.equal(adapter.capabilities.permissionActivation, "next_turn");
    assert.equal(adapter.capabilities.writableScope, "provider_policy");
    assert.equal(adapter.supportsSideFork, false);
    assert.equal(adapter.setup.install, "curl -fsSL https://x.ai/cli/unified/install.sh | bash");
    assert.equal(adapter.setup.login, "grok login --oauth");
    assert.equal(adapter.setup.upgrade, "grok update");
    assert.equal(adapter.runtime.provider, "grok");
    assert.equal(adapter.runtime.distribution, null);
    assert.equal(typeof adapter.login, "function");
    assert.equal(typeof adapter.complete, "function");
    await assert.rejects(adapter.complete("test"), /not ready/);
    assert.equal("forkConversation" in adapter, false);
    assert.equal("restart" in adapter, false);

    const quota = await adapter.readQuota();
    assert.equal(quota.state, "unavailable");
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
    for (const patch of [
      { stopReason: "max_turn_requests" },
      { num_turns: 2 },
      { is_error: true },
      { text: " " },
      { text: null },
    ]) {
      write("answer", JSON.stringify({ ...success, ...patch }));
      await assert.rejects(adapter.complete("private-data"), NonRetryableCompletionError);
      assert.ok(!existsSync(read("cwd")));
    }
    write("answer", "private-data");
    await assert.rejects(adapter.complete("private-data"), NonRetryableCompletionError);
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
    const deferred = await adapter.detect({
      launch: { source: "custom", command: cliB, argsPrefix: [], env: {}, displayPath: cliB, managedVersion: null },
      probedVersion: "2.0.26",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(deferred.state, "ready");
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
    assert.equal(discovery.commands, null);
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
    let finishClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const order: string[] = [];
    const raceMock = createMockGrokFactory({
      onCloseSession: async () => {
        order.push("close:start");
        await closeGate;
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
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ["close:start"]);
    finishClose();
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

    let releaseNew!: () => void;
    const newDelay = new Promise<void>((resolve) => {
      releaseNew = resolve;
    });
    const mock = createMockGrokFactory({
      onNew: () => ({ delay: newDelay }),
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
    await new Promise((r) => setTimeout(r, 20));
    const closing = adapter.close();
    releaseNew();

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
    const session = await okAdapter.openSession({
      threadId: "t-s1-ok",
      cwd: "/repo",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: { url: "http://127.0.0.1:9000/mcp", token: secret, instructions: "inst" },
      onEvent: () => {},
    });
    okMock.instances[0]!.sendRawStdout(`debug: Authorization: Bearer ${secret}`);
    await new Promise((r) => setTimeout(r, 20));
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

  test("invalidating one session on model failure closes only that session and leaves sibling sessions unaffected", async () => {
    const processes = createProcesses();
    let failSecondModel = false;
    const mock = createMockGrokFactory({
      onSetModel(params) {
        if (failSecondModel && params.modelId === "grok-4-bad") {
          return { error: { code: GROK_ACP_ERROR_CODES.INTERNAL_ERROR, message: "bad model" } };
        }
        return { result: { _meta: {} } };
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
    cleanups.push(() => adapter.close());

    const events2: HarnessEvent[] = [];
    const s1 = await adapter.openSession({
      threadId: "t-iso-1",
      cwd: "/repo-1",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: null,
      onEvent: () => {},
    });
    const s2 = await adapter.openSession({
      threadId: "t-iso-2",
      cwd: "/repo-2",
      resume: null,
      selection: DEFAULT_SELECTION,
      permissionMode: "full",
      suco: null,
      onEvent: (e) => events2.push(e),
    });

    failSecondModel = true;
    await assert.rejects(
      () => s1.setModel({ provider: "grok", model: "grok-4-bad", effort: "low", speed: null, ultracode: false }),
      /bad model/,
    );
    // Definite RPC rejection on s1 keeps both s1 and s2 intact; sibling s2 runs turns cleanly.
    await s2.startTurn({ inputId: "in-iso", text: "Still healthy", attachments: [] });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(events2.some((e) => e.type === "turn.completed" && e.status === "completed"));
    await s1.close();
    await s2.close();
  });
});
