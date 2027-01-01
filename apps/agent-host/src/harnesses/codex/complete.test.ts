import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { StructuredHostError } from "../../errors.ts";
import { makeTempDir } from "../../temp.ts";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import { CodexAdapter } from "./adapter.ts";

interface RecordedRpc {
  method: string;
  params: Record<string, unknown>;
}

interface FakeCodexBehavior {
  mode:
    | "delta_and_completed"
    | "delta_only"
    | "commentary_completed_then_final_delta"
    | "commentary_only"
    | "forbidden_tool_started"
    | "server_request_then_complete"
    | "turn_failed"
    | "hold_plugins"
    | "failed_skills"
    | "late_skills"
    | "empty_reply"
    | "hang"
    | "crash_mid_turn"
    | "hold_config"
    | "hold_thread_start";
}

function waitForFile(filePath: string, timeoutMs = 3000): Promise<void> {
  if (existsSync(filePath)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const dir = dirname(filePath);
    const name = basename(filePath);
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      watcher.close();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => done(new Error(`timed out waiting for ${name}`)), timeoutMs);
    const watcher = watch(dir, () => {
      if (existsSync(filePath)) done();
    });
    if (existsSync(filePath)) done();
  });
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupFakeCodex(behavior: FakeCodexBehavior, options: { completeTimeoutMs?: number } = {}) {
  const dir = makeTempDir("suco-codex-complete-");
  tempDirs.push(dir);
  const logFile = join(dir, "rpc-log.jsonl");
  const serverRespFile = join(dir, "server-resp.jsonl");
  const pidsFile = join(dir, "pids.jsonl");
  const modeFile = join(dir, "mode.json");
  const configReadSeenFile = join(dir, "config-read-seen");
  const threadStartSeenFile = join(dir, "thread-start-seen");
  writeFileSync(modeFile, JSON.stringify(behavior));

  const binPath = join(dir, "codex");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.175.0\\n");
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(pidsFile)}, String(process.pid) + "\\n");
let finishPending;
const pendingServerReplies = new Map();
let threadSeq = 0;
let turnSeq = 0;
const log = (entry) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const readMode = () => JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, "utf8")).mode;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    fs.appendFileSync(${JSON.stringify(serverRespFile)}, JSON.stringify(msg) + "\\n");
    const onReply = pendingServerReplies.get(msg.id);
    if (onReply) {
      pendingServerReplies.delete(msg.id);
      onReply(msg);
    }
    return;
  }
  if (msg.method) log({ method: msg.method, params: msg.params ?? {} });
  if (msg.id === undefined) return;
  const reply = (result) => send({ id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return reply({ userAgent: "fake-codex" });
    case "account/read":
      return reply({ account: { type: "chatgpt", email: "me@example.com", planType: "pro" } });
    case "config/read":
      if (readMode() === "hold_config") {
        finishPending = () => reply({ config: { mcp_servers: { user_mcp_a: {}, user_mcp_b: {} } } });
        fs.writeFileSync(${JSON.stringify(configReadSeenFile)}, "1");
        return;
      }
      return reply({ config: { mcp_servers: { user_mcp_a: {}, user_mcp_b: {} } } });
    case "model/list":
      return reply({
        data: [
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2 Sol",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            defaultReasoningEffort: "high",
            serviceTiers: [{ id: "priority", name: "Fast" }],
            isDefault: true,
          },
          {
            id: "gpt-6-luna",
            displayName: "GPT-6 Luna",
            supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "low" }],
            defaultReasoningEffort: "medium",
            serviceTiers: [{ id: "priority", name: "Fast" }],
            isDefault: false,
          },
        ],
      });
    case "skills/list": {
      if (readMode() === "failed_skills") return send({ id: msg.id, error: { code: -1, message: "skills unavailable" } });
      const cwd = msg.params.cwds[0] ?? "/launch";
      if (readMode() === "late_skills") {
        finishPending = () => reply({ data: [{ cwd, skills: [{ name: "stale", scope: "user", path: "/fake/user/stale/SKILL.md" }] }] });
        return;
      }
      const skills = [
        { name: "shared", scope: "user", path: "/fake/user/shared/SKILL.md" },
        { name: "disabled", scope: "repo", enabled: false, path: cwd + "/.agents/skills/disabled/SKILL.md" },
        { name: "local", scope: "repo", description: cwd, path: cwd + "/.agents/skills/local/SKILL.md" },
        { name: "local", scope: "user", path: "/fake/user/local/SKILL.md" },
      ];
      return reply({ data: [{ cwd, skills, errors: cwd === "/b" ? [{ path: "bad/SKILL.md", message: "missing name" }] : [] }] });
    }
    case "plugin/installed":
    case "plugin/list":
      if (readMode() === "late_skills") return send({ id: msg.id, error: { code: -1, message: "plugins unavailable" } });
      if (readMode() === "hold_plugins") {
        finishPending = () => reply({ marketplaces: [] });
        return;
      }
      return reply({ marketplaces: [] });
    case "account/rateLimits/read": {
      const release = finishPending;
      finishPending = null;
      release?.();
      return reply({});
    }
    case "experimentalFeature/list":
      return reply({ data: [{ name: "fast_mode", enabled: true }] });
    case "thread/start": {
      const id = "ephem-" + (++threadSeq);
      if (readMode() === "hold_thread_start") {
        finishPending = () => reply({ thread: { id } });
        fs.writeFileSync(${JSON.stringify(threadStartSeenFile)}, id);
        return;
      }
      return reply({ thread: { id } });
    }
    case "turn/start": {
      const threadId = msg.params.threadId;
      const turnId = "turn-" + (++turnSeq);
      const mode = readMode();
      reply({ turn: { id: turnId } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
      if (mode === "delta_and_completed") {
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "对话" } });
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "标题" } });
        send({
          method: "item/completed",
          params: { threadId, turnId, item: { id: "m1", type: "agentMessage", text: "对话标题" } },
        });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      } else if (mode === "delta_only") {
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "  Quick " } });
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "Title  " } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      } else if (mode === "commentary_completed_then_final_delta") {
        send({
          method: "item/started",
          params: { threadId, turnId, item: { id: "m1", type: "agentMessage", phase: "commentary" } },
        });
        send({
          method: "item/completed",
          params: { threadId, turnId, item: { id: "m1", type: "agentMessage", phase: "commentary", text: "我先总结一下" } },
        });
        send({
          method: "item/started",
          params: { threadId, turnId, item: { id: "m2", type: "agentMessage", phase: "final_answer" } },
        });
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m2", delta: "排查队列" } });
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m2", delta: "暂停" } });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      } else if (mode === "commentary_only") {
        send({
          method: "item/started",
          params: { threadId, turnId, item: { id: "m1", type: "agentMessage", phase: "commentary" } },
        });
        send({
          method: "item/completed",
          params: { threadId, turnId, item: { id: "m1", type: "agentMessage", phase: "commentary", text: "过程说明" } },
        });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      } else if (mode === "forbidden_tool_started") {
        send({
          method: "item/started",
          params: { threadId, turnId, item: { id: "cmd-1", type: "commandExecution", command: "cat ~/.ssh/id_rsa" } },
        });
      } else if (mode === "server_request_then_complete") {
        pendingServerReplies.set(9001, () => {
          send({
            method: "item/completed",
            params: { threadId, turnId, item: { id: "m1", type: "agentMessage", text: "拒绝工具后完成" } },
          });
          send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
        });
        send({
          id: 9001,
          method: "item/commandExecution/requestApproval",
          params: { threadId, turnId, itemId: "cmd-1", command: "rm -rf /" },
        });
      } else if (mode === "turn_failed") {
        send({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "failed", items: [], error: { message: "rate limited" } } },
        });
      } else if (mode === "empty_reply") {
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } } });
      } else if (mode === "crash_mid_turn") {
        process.stdout.end(() => process.exit(1));
      }
      return;
    }
    case "turn/interrupt":
      return reply({});
    case "thread/unsubscribe":
      return reply({});
    default:
      return reply({});
  }
});
`;
  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);

  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  const adapter = new CodexAdapter({
    processes,
    log: () => {},
    path: async () => `${dir}:${process.env.PATH ?? ""}`,
    clientVersion: "0.1.0",
    ...(options.completeTimeoutMs !== undefined ? { completeTimeoutMs: options.completeTimeoutMs } : {}),
  });
  cleanups.push(async () => {
    await adapter.close();
    await processes.stopAll();
    db.close();
  });

  const readLog = (): RecordedRpc[] => {
    try {
      return readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RecordedRpc);
    } catch {
      return [];
    }
  };
  const readServerResponses = (): Array<{
    id: number;
    result?: unknown;
    error?: { code: number; message: string };
  }> => {
    try {
      return readFileSync(serverRespFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const readPids = (): string[] => {
    try {
      return readFileSync(pidsFile, "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const setMode = (next: FakeCodexBehavior) => writeFileSync(modeFile, JSON.stringify(next));
  const waitForStage = (stage: "config/read" | "thread/start") =>
    waitForFile(stage === "config/read" ? configReadSeenFile : threadStartSeenFile);

  return { adapter, readLog, readServerResponses, readPids, setMode, waitForStage };
}

test("Codex publishes only global skills while plugin discovery is still pending", { timeout: 5000 }, async () => {
  const { adapter } = setupFakeCodex({ mode: "hold_plugins" });
  assert.equal((await adapter.detect()).state, "ready");
  let unsubscribe!: () => void;
  const early = new Promise<string[]>((resolve) => {
    unsubscribe = adapter.onCommandsChanged((commands) => resolve(commands.map((c) => c.source ?? "")));
  });
  const discovery = adapter.discover();
  try {
    assert.deepEqual(await early, ["user", "user"]);
    await adapter.readQuota(); // Release the pending plugin response.
    assert.deepEqual((await discovery).plugins, []);
  } finally {
    unsubscribe();
  }
});

test("cold Codex session keeps auto effort and raw text when skills/list fails", async () => {
  const { adapter, readLog } = setupFakeCodex({ mode: "failed_skills" });
  assert.equal((await adapter.detect()).state, "ready");
  const session = await adapter.openSession({
    threadId: "cold",
    cwd: process.cwd(),
    resume: null,
    permissionMode: "ask",
    suco: null,
    onEvent: () => {},
    selection: { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false },
  });
  await session.startTurn({
    inputId: "m",
    text: "use $shared",
    skills: [{ start: 4, end: 11, name: "shared" }],
    attachments: [],
  });
  const turn = readLog().find((r) => r.method === "turn/start");
  assert.equal(turn?.params.effort, "high");
  assert.deepEqual(turn?.params.input, [{ type: "text", text: "use $shared", text_elements: [] }]);
  assert.equal((await adapter.discover()).commands, null);
  await session.close();
});

test("late skills from failed discovery cannot overwrite a successful retry", async () => {
  const { adapter, setMode } = setupFakeCodex({ mode: "late_skills" });
  assert.equal((await adapter.detect()).state, "ready");
  const updates: string[][] = [];
  const unsubscribe = adapter.onCommandsChanged((commands) => updates.push(commands.map((c) => c.name)));
  try {
    await assert.rejects(adapter.discover(), /plugins unavailable/);
    setMode({ mode: "delta_and_completed" });
    await adapter.discover();
    await adapter.readQuota(); // Release the original skills response before the quota response.
    assert.deepEqual(updates, [["shared", "local"]]);
  } finally {
    unsubscribe();
  }
});

test("Codex scopes repository skills to a directory without changing global discovery", async () => {
  const { adapter } = setupFakeCodex({ mode: "delta_and_completed" });
  assert.equal((await adapter.detect()).state, "ready");
  const a = await adapter.skillDiscovery.discover({ cwd: "/a" });
  const b = await adapter.skillDiscovery.discover({ cwd: "/b" });
  assert.equal(a.error, null);
  assert.match(b.error ?? "", /bad\/SKILL.md: missing name/);
  assert.deepEqual(
    a.skills.map((c) => [c.name, c.source, c.description]),
    [
      ["local", "repo", "/a"],
      ["shared", "user", ""],
      ["local", "user", ""],
    ],
  );
  assert.equal(b.skills.find((c) => c.name === "local")?.description, "/b");
  assert.deepEqual(
    (await adapter.discover()).commands?.map((c) => c.source),
    ["user", "user"],
  );
});

describe("CodexAdapter.complete", () => {
  test("closing cancels a completion before it can allocate a working directory; reopening still works", async () => {
    const { adapter, readLog } = setupFakeCodex({ mode: "delta_and_completed" });
    assert.equal((await adapter.detect()).state, "ready");
    const pending = adapter.complete("before close");
    await Promise.all([assert.rejects(pending, /adapter closed/), adapter.close()]);
    assert.equal(
      readLog().some((call) => call.method === "thread/start"),
      false,
    );
    assert.equal(await adapter.complete("after reopening"), "对话标题");
  });

  test("auto mode isolates cwd/tools/MCP/hooks on ephemeral thread, picks lightweight model & lowest effort, and reuses app-server", async () => {
    const h = setupFakeCodex({ mode: "delta_and_completed" });
    const status = await h.adapter.detect();
    assert.equal(status.state, "ready");

    const answer = await h.adapter.complete("Write a short title");
    assert.equal(answer, "对话标题");

    const calls = h.readLog();
    const startThread = calls.find((c) => c.method === "thread/start")!;
    assert.equal(startThread.params.ephemeral, true);
    assert.notEqual(startThread.params.cwd, homedir(), "never uses user homedir as cwd");
    assert.ok(String(startThread.params.cwd).includes("suco-codex-complete-"));
    assert.equal(startThread.params.model, "gpt-6-luna");
    assert.equal(startThread.params.serviceTier, "default");
    assert.equal(startThread.params.approvalPolicy, "untrusted");
    assert.equal(startThread.params.approvalsReviewer, "user");
    assert.equal(startThread.params.sandbox, "read-only");
    assert.deepEqual(startThread.params.environments, []);
    assert.deepEqual(startThread.params.config, {
      model_reasoning_effort: "low",
      model_reasoning_summary: "none",
      web_search: "disabled",
      project_doc_max_bytes: 0,
      include_environment_context: false,
      include_apps_instructions: false,
      "features.codex_hooks": false,
      "features.shell_tool": false,
      "features.unified_exec": false,
      "features.apps": false,
      "features.multi_agent": false,
      "features.plugins": false,
      "apps._default.enabled": false,
      "mcp_servers.user_mcp_a.enabled": false,
      "mcp_servers.user_mcp_b.enabled": false,
    });
    assert.equal(startThread.params.developerInstructions, "Reply with plain text only. Do not run any tools.");

    const startTurn = calls.find((c) => c.method === "turn/start")!;
    assert.equal(startTurn.params.model, "gpt-6-luna");
    assert.equal(startTurn.params.effort, "low");
    assert.equal(startTurn.params.serviceTier, "default");
    assert.equal(startTurn.params.approvalPolicy, "untrusted");
    assert.equal(startTurn.params.approvalsReviewer, "user");
    assert.deepEqual(startTurn.params.environments, []);
    assert.deepEqual(startTurn.params.input, [{ type: "text", text: "Write a short title", text_elements: [] }]);

    assert.ok(
      calls.some((c) => c.method === "thread/unsubscribe" && c.params.threadId === "ephem-1"),
      "unsubscribes temporary thread",
    );

    // Second call with explicit model, effort, and speed reuses the same app-server process and collects delta-only text.
    h.setMode({ mode: "delta_only" });
    const custom = await h.adapter.complete("Another prompt", {
      model: "gpt-6.2-sol",
      effort: "high",
      speed: "priority",
    });
    assert.equal(custom, "Quick Title");
    assert.equal(new Set(h.readPids()).size, 1, "reuses one shared codex app-server process");
    const secondThread = h.readLog().filter((c) => c.method === "thread/start")[1]!;
    assert.equal(secondThread.params.model, "gpt-6.2-sol");
    assert.equal(secondThread.params.serviceTier, "priority");
    assert.equal((secondThread.params.config as Record<string, unknown>).model_reasoning_effort, "high");
    assert.ok(existsSync(String(startThread.params.cwd)));
    await h.adapter.close();
    assert.equal(existsSync(String(startThread.params.cwd)), false);
  });

  test("prefers final_answer deltas over an earlier completed commentary item and rejects commentary-only turns", async () => {
    const h = setupFakeCodex({ mode: "commentary_completed_then_final_delta" });
    assert.equal((await h.adapter.detect()).state, "ready");
    const answer = await h.adapter.complete("Mixed frames", { model: "gpt-6-luna", effort: "low" });
    assert.equal(answer, "排查队列暂停");

    h.setMode({ mode: "commentary_only" });
    await assert.rejects(
      h.adapter.complete("Commentary only", { model: "gpt-6-luna", effort: "low" }),
      /without an answer/,
    );
  });

  test("immediately aborts and interrupts if a forbidden tool item starts", async () => {
    const h = setupFakeCodex({ mode: "forbidden_tool_started" });
    assert.equal((await h.adapter.detect()).state, "ready");
    await assert.rejects(
      h.adapter.complete("No tools", { model: "gpt-6-luna", effort: "low" }),
      /forbidden item "commandExecution"/,
    );
    const calls = h.readLog();
    assert.ok(calls.some((c) => c.method === "turn/interrupt" && c.params.threadId === "ephem-1"));
    assert.ok(calls.some((c) => c.method === "thread/unsubscribe" && c.params.threadId === "ephem-1"));
  });

  test("immediately rejects unexpected server approval requests on the completion thread", async () => {
    const h = setupFakeCodex({ mode: "server_request_then_complete" });
    assert.equal((await h.adapter.detect()).state, "ready");
    const answer = await h.adapter.complete("Title please", { model: "gpt-6-luna", effort: "low" });
    assert.equal(answer, "拒绝工具后完成");
    const responses = h.readServerResponses();
    assert.equal(responses.length, 1);
    assert.equal(responses[0]?.id, 9001);
    assert.ok(responses[0]?.error, "server request was rejected with JSON-RPC error");
  });

  test("rejects on failed turn status or empty completion reply", async () => {
    const h = setupFakeCodex({ mode: "turn_failed" });
    assert.equal((await h.adapter.detect()).state, "ready");
    await assert.rejects(h.adapter.complete("hi", { model: "gpt-6-luna", effort: "low" }), /rate limited/);

    h.setMode({ mode: "empty_reply" });
    await assert.rejects(h.adapter.complete("hi", { model: "gpt-6-luna", effort: "low" }), /without an answer/);
  });

  test("times out cleanly, interrupts turn, and unsubscribes ephemeral thread", async () => {
    const h = setupFakeCodex({ mode: "hang" }, { completeTimeoutMs: 120 });
    assert.equal((await h.adapter.detect()).state, "ready");
    await assert.rejects(h.adapter.complete("slow", { model: "gpt-6-luna", effort: "low" }), /timed out/);
    const calls = h.readLog();
    assert.ok(calls.some((c) => c.method === "turn/interrupt" && c.params.threadId === "ephem-1"));
    assert.ok(calls.some((c) => c.method === "thread/unsubscribe" && c.params.threadId === "ephem-1"));
  });

  test("rejects and cleans up when app-server exits mid-completion", async () => {
    const h = setupFakeCodex({ mode: "crash_mid_turn" });
    assert.equal((await h.adapter.detect()).state, "ready");
    await assert.rejects(
      h.adapter.complete("crash", { model: "gpt-6-luna", effort: "low" }),
      /codex app-server exited/,
    );
  });

  test("rechecks authorizeNative after async config/read and thread/start without sending turn/start", async () => {
    const h = setupFakeCodex({ mode: "hold_config" });
    assert.equal((await h.adapter.detect()).state, "ready");
    let revoked = false;
    let calls = 0;
    const authorizeNative = () => {
      calls++;
      if (revoked) throw new StructuredHostError("provider_rebind_required", "Account changed");
    };
    const pending = h.adapter.complete("Sensitive prompt", { model: "gpt-6-luna", effort: "low" }, authorizeNative);
    // Gate on the actual config/read RPC arriving at the server, then invalidate identity before releasing its reply.
    await h.waitForStage("config/read");
    assert.ok(
      h.readLog().some((e) => e.method === "config/read"),
      "config/read must be dispatched before revoking",
    );
    revoked = true;
    await Promise.all([
      assert.rejects(
        pending,
        (error: unknown) => error instanceof StructuredHostError && error.reason === "provider_rebind_required",
      ),
      h.adapter.readQuota(),
    ]);
    assert.ok(calls >= 2);
    assert.equal(
      h.readLog().some((e) => e.method === "thread/start"),
      false,
      "revoked authorizeNative after config/read must prevent thread/start",
    );
    assert.equal(
      h.readLog().some((e) => e.method === "turn/start"),
      false,
      "revoked authorizeNative must prevent turn/start",
    );

    // Also gate on thread/start arriving, revoke before releasing its reply, and verify turn/start is forbidden while thread/unsubscribe runs.
    h.setMode({ mode: "hold_thread_start" });
    revoked = false;
    const pendingBeforeTurn = h.adapter.complete(
      "Sensitive prompt 2",
      { model: "gpt-6-luna", effort: "low" },
      authorizeNative,
    );
    await h.waitForStage("thread/start");
    assert.ok(
      h.readLog().some((e) => e.method === "thread/start"),
      "thread/start must be dispatched before revoking",
    );
    revoked = true;
    await Promise.all([
      assert.rejects(
        pendingBeforeTurn,
        (error: unknown) => error instanceof StructuredHostError && error.reason === "provider_rebind_required",
      ),
      h.adapter.readQuota(),
    ]);
    const log = h.readLog();
    assert.equal(
      log.some((e) => e.method === "turn/start"),
      false,
      "revoking right before turn/start must not send turn/start",
    );
    assert.ok(log.some((e) => e.method === "thread/unsubscribe" && e.params.threadId === "ephem-1"));
  });
});
