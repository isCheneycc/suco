import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { ModelSelection, PermissionMode } from "@suco/protocol";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { Orchestrator } from "../../orchestration/orchestrator.ts";
import { SessionManager } from "../../sessions/manager.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import type { HarnessEvent, OpenSessionInput } from "../contract.ts";
import { ProviderRegistry } from "../registry.ts";
import { CodexAdapter, CodexSession } from "./adapter.ts";
import { CodexThreadMapper } from "./mapping.ts";
import type { ServerRequest } from "./protocol.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const TEST_SELECTION: ModelSelection = {
  provider: "codex",
  model: "gpt-6.2-sol",
  effort: "high",
  speed: null,
  ultracode: false,
};

function mcpToolCallRequest(id: number | string, turnId?: string): ServerRequest {
  return {
    id,
    method: "mcpServer/elicitation/request",
    params: {
      threadId: "codex-thread-1",
      ...(turnId !== undefined ? { turnId } : {}),
      serverName: "cua_repl",
      message: 'Allow Computer Use to use "Finder"?',
      mode: "form",
      requestedSchema: { type: "object", properties: {} },
      _meta: {
        codex_approval_kind: "mcp_tool_call",
        tool_name: "get_app_state",
        tool_params: { app: "Finder" },
      },
    },
  };
}

function formElicitationRequest(id: number | string, turnId?: string): ServerRequest {
  return {
    id,
    method: "mcpServer/elicitation/request",
    params: {
      threadId: "codex-thread-1",
      ...(turnId !== undefined ? { turnId } : {}),
      serverName: "jira",
      message: "Select a project",
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { project: { type: "string" } },
        required: ["project"],
      },
    },
  };
}

function urlElicitationRequest(id: number | string, turnId?: string): ServerRequest {
  return {
    id,
    method: "mcpServer/elicitation/request",
    params: {
      threadId: "codex-thread-1",
      ...(turnId !== undefined ? { turnId } : {}),
      serverName: "github",
      message: "Sign in to GitHub",
      mode: "url",
      url: "https://example.com/oauth/authorize",
    },
  };
}

function makeDirectSession(
  permissionMode: PermissionMode,
  patch: Partial<OpenSessionInput> = {},
): {
  session: CodexSession;
  events: HarnessEvent[];
  requests: Array<{ method: string; params: Record<string, unknown> }>;
} {
  const events: HarnessEvent[] = [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let turnSeq = 0;
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      if (method === "turn/start") return { turn: { id: `turn-${++turnSeq}` } };
      return {};
    },
  };
  const adapter = {
    log: () => {},
    forget: () => {},
    closing: () => {},
    resolveSelection: () => ({ model: "gpt-6.2-sol", effort: "high", serviceTier: "default" }),
  };
  const session = new CodexSession(adapter as never, server as never, "codex-thread-1", {
    threadId: "suco-thread-1",
    cwd: "/workspace",
    resume: null,
    selection: TEST_SELECTION,
    permissionMode,
    suco: null,
    onEvent: (e) => events.push(e),
    ...patch,
  });
  return { session, events, requests };
}

function commandApprovalRequest(
  id: number | string,
  turnId?: string | null,
  extra: Record<string, unknown> = {},
): ServerRequest {
  return {
    id,
    method: "item/commandExecution/requestApproval",
    params: {
      kind: "command",
      threadId: "codex-thread-1",
      ...(turnId !== undefined ? { turnId } : {}),
      itemId: `exec-${id}`,
      command: "/bin/zsh -lc \"rm -rf -- '/tmp/suco-task-demo'\"",
      cwd: "/workspace",
      availableDecisions: ["accept", "decline", "cancel"],
      ...extra,
    },
  };
}

function setupFakeCodexForMcp(
  scenario:
    | "auto_accept_mcp"
    | "auto_accept_command"
    | "mixed_full"
    | "side_fork"
    | "steer_tighten_race"
    | "steer_tighten_race_command",
) {
  const dir = makeTempDir("suco-codex-mcp-approval-");
  tempDirs.push(dir);
  const respFile = join(dir, "server-resp.jsonl");
  const controlFile = join(dir, "control.txt");
  const binPath = join(dir, "codex");

  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.177.1\\n");
  process.exit(0);
}
const scenario = ${JSON.stringify(scenario)};
const controlFile = ${JSON.stringify(controlFile)};
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
let threadSeq = 0;
let turnSeq = 0;
let pendingSteer = null;
let raceSent = false;
if (scenario === "steer_tighten_race" || scenario === "steer_tighten_race_command") {
  const timer = setInterval(() => {
    try {
      const cmd = fs.readFileSync(controlFile, "utf8").trim();
      if (cmd === "send_mcp" && !raceSent && pendingSteer) {
        raceSent = true;
        if (scenario === "steer_tighten_race_command") {
          send({
            id: 9402,
            method: "item/commandExecution/requestApproval",
            params: {
              kind: "command",
              threadId: pendingSteer.threadId,
              turnId: pendingSteer.turnId,
              itemId: "exec-9402",
              command: "/bin/zsh -lc 'rm -rf -- /tmp/suco-task-race'",
              cwd: "/workspace",
              availableDecisions: ["accept", "decline", "cancel"],
            },
          });
        } else {
          send({
            id: 9401,
            method: "mcpServer/elicitation/request",
            params: {
              threadId: pendingSteer.threadId,
              turnId: pendingSteer.turnId,
              serverName: "cua_repl",
              message: 'Allow Computer Use to use "Finder"?',
              mode: "form",
              requestedSchema: { type: "object", properties: {} },
              _meta: {
                codex_approval_kind: "mcp_tool_call",
                tool_name: "get_app_state",
                tool_params: { app: "Finder" },
              },
            },
          });
        }
      } else if (cmd === "release_steer" && pendingSteer) {
        const s = pendingSteer;
        pendingSteer = null;
        send({ id: s.id, result: {} });
      }
    } catch {}
  }, 15);
  timer.unref();
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    fs.appendFileSync(${JSON.stringify(respFile)}, JSON.stringify(msg) + "\\n");
    if (msg.id === 9101 && scenario === "auto_accept_mcp") {
      send({ method: "serverRequest/resolved", params: { threadId: "codex-thread-1", requestId: 9101 } });
      send({
        method: "turn/completed",
        params: { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed", error: null } },
      });
    } else if (msg.id === 9102 && scenario === "auto_accept_command") {
      send({ method: "serverRequest/resolved", params: { threadId: "codex-thread-1", requestId: 9102 } });
      send({
        method: "turn/completed",
        params: { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed", error: null } },
      });
    }
    return;
  }
  if (msg.id === undefined) return;
  const reply = (result) => send({ id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return reply({ userAgent: "fake-codex-0.177.1" });
    case "account/read":
      return reply({ account: { type: "chatgpt", email: "dev@example.com", planType: "pro" } });
    case "model/list":
      return reply({
        data: [
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2 Sol",
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            defaultReasoningEffort: "high",
            serviceTiers: [],
            isDefault: true,
          },
        ],
      });
    case "skills/list":
      return reply({ data: [] });
    case "plugin/installed":
    case "plugin/list":
      return reply({ marketplaces: [] });
    case "experimentalFeature/list":
      return reply({ data: [] });
    case "thread/start":
      return reply({ thread: { id: "codex-thread-" + (++threadSeq) } });
    case "thread/fork":
      return reply({ thread: { id: "codex-side-thread-" + (++threadSeq) } });
    case "turn/start": {
      const threadId = msg.params.threadId;
      const turnId = "codex-turn-" + (++turnSeq);
      reply({ turn: { id: turnId } });
      send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
      if (scenario === "auto_accept_mcp") {
        send({
          id: 9101,
          method: "mcpServer/elicitation/request",
          params: {
            threadId,
            turnId,
            serverName: "cua_repl",
            message: 'Allow Computer Use to use "Finder"?',
            mode: "form",
            requestedSchema: { type: "object", properties: {} },
            _meta: {
              codex_approval_kind: "mcp_tool_call",
              tool_name: "get_app_state",
              tool_params: { app: "Finder" },
            },
          },
        });
      } else if (scenario === "auto_accept_command") {
        send({
          id: 9102,
          method: "item/commandExecution/requestApproval",
          params: {
            kind: "command",
            threadId,
            turnId,
            itemId: "exec-9102",
            command: "/bin/zsh -lc 'rm -rf -- /tmp/suco-task-verify'",
            cwd: "/workspace",
            availableDecisions: ["accept", "decline", "cancel"],
          },
        });
      } else if (scenario === "mixed_full") {
        send({
          id: 9201,
          method: "mcpServer/elicitation/request",
          params: {
            threadId,
            turnId,
            serverName: "cua_repl",
            message: 'Allow Computer Use to use "Finder"?',
            mode: "form",
            requestedSchema: { type: "object", properties: {} },
            _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "get_app_state", tool_params: {} },
          },
        });
        send({
          id: 9202,
          method: "mcpServer/elicitation/request",
          params: {
            threadId,
            turnId,
            serverName: "jira",
            message: "Pick a project",
            mode: "form",
            requestedSchema: { type: "object", properties: { key: { type: "string" } } },
          },
        });
      } else if (scenario === "side_fork") {
        send({
          id: threadId.includes("side") ? 9302 : 9301,
          method: "mcpServer/elicitation/request",
          params: {
            threadId,
            turnId,
            serverName: "cua_repl",
            message: 'Allow Computer Use to use "Finder"?',
            mode: "form",
            requestedSchema: { type: "object", properties: {} },
            _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "get_app_state", tool_params: {} },
          },
        });
      }
      return;
    }
    case "turn/steer": {
      if (scenario === "steer_tighten_race" || scenario === "steer_tighten_race_command") {
        pendingSteer = { id: msg.id, threadId: msg.params.threadId, turnId: msg.params.expectedTurnId };
        fs.writeFileSync(controlFile + ".steer-started", "1");
        return;
      }
      return reply({});
    }
    case "turn/interrupt": {
      const threadId = msg.params.threadId;
      const turnId = msg.params.turnId;
      reply({});
      if (scenario === "steer_tighten_race" || scenario === "steer_tighten_race_command") {
        send({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "interrupted", error: null } },
        });
      }
      return;
    }
    case "thread/backgroundTerminals/clean":
      return reply({});
    case "thread/backgroundTerminals/list":
      return reply({ data: [] });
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
  });

  cleanups.push(async () => {
    await adapter.close();
    await processes.stopAll();
    db.close();
  });

  const readResponses = (): Array<{ id: number | string; result?: unknown; error?: unknown }> => {
    try {
      return readFileSync(respFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };

  return { adapter, dir, controlFile, readResponses };
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("waitFor timed out");
}

describe("Codex MCP tool_call auto-approval in full mode", () => {
  test("full mode auto-accepts mcp_tool_call elicitation over stdio without emitting request.opened", async () => {
    const h = setupFakeCodexForMcp("auto_accept_mcp");
    assert.equal((await h.adapter.detect()).state, "ready");
    await h.adapter.discover();

    const events: HarnessEvent[] = [];
    const session = await h.adapter.openSession({
      threadId: "t-full-1",
      cwd: h.dir,
      selection: TEST_SELECTION,
      permissionMode: "full",
      resume: null,
      suco: null,
      onEvent: (e) => events.push(e),
    });
    await session.startTurn({ inputId: "in-1", text: "check Finder", attachments: [] });

    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    const replies = await waitFor(() => {
      const all = h.readResponses();
      return all.length > 0 ? all : undefined;
    });
    assert.deepEqual(replies, [{ id: 9101, result: { action: "accept", content: {}, _meta: null } }]);
    assert.equal(
      events.some((e) => e.type === "request.opened"),
      false,
      "must not emit request.opened for auto-accepted mcp_tool_call",
    );
  });

  test("full mode auto-accepts mcp_tool_call while still opening plain form/URL elicitations and user_input", async () => {
    const h = setupFakeCodexForMcp("mixed_full");
    assert.equal((await h.adapter.detect()).state, "ready");
    await h.adapter.discover();

    const events: HarnessEvent[] = [];
    const session = await h.adapter.openSession({
      threadId: "t-full-mixed",
      cwd: h.dir,
      selection: TEST_SELECTION,
      permissionMode: "full",
      resume: null,
      suco: null,
      onEvent: (e) => events.push(e),
    });
    await session.startTurn({ inputId: "in-mixed", text: "go", attachments: [] });

    const opened = await waitFor(() =>
      events.find((e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened"),
    );
    assert.equal(opened.request.kind, "elicitation");
    assert.equal(opened.request.server, "jira");

    const repliesBeforeAnswer = await waitFor(() => {
      const all = h.readResponses();
      return all.length > 0 ? all : undefined;
    });
    assert.deepEqual(repliesBeforeAnswer, [{ id: 9201, result: { action: "accept", content: {}, _meta: null } }]);

    await session.respondToRequest(opened.requestId, {
      kind: "elicitation",
      action: "accept",
      content: { key: "SUCO" },
    });
    const allReplies = await waitFor(() => {
      const all = h.readResponses();
      return all.length >= 2 ? all : undefined;
    });
    assert.deepEqual(allReplies[1], { id: 9202, result: { action: "accept", content: { key: "SUCO" }, _meta: null } });
  });

  test("full mode never auto-accepts URL elicitation, user_input, or fileChange approvals", async () => {
    const { session, events } = makeDirectSession("full");
    await session.startTurn({ inputId: "in-1", text: "go", attachments: [] });
    session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });

    // Form elicitation stays interactive.
    const formPending = session.handleRequest(formElicitationRequest(10, "turn-1"));
    // URL OAuth elicitation stays interactive.
    const urlPending = session.handleRequest(urlElicitationRequest(11, "turn-1"));
    // user_input stays interactive.
    const userInputPending = session.handleRequest({
      id: 12,
      method: "item/tool/requestUserInput",
      params: {
        threadId: "codex-thread-1",
        turnId: "turn-1",
        questions: [{ id: "q1", question: "Continue?", options: [{ label: "Yes", description: "" }] }],
      },
    });
    // fileChange approvals remain interactive.
    const fileChangePending = session.handleRequest({
      id: 13,
      method: "item/fileChange/requestApproval",
      params: { threadId: "codex-thread-1", turnId: "turn-1", itemId: "fc-1" },
    });

    const opened = events.filter(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
    );
    assert.deepEqual(
      opened.map((e) => e.request.kind),
      ["elicitation", "elicitation", "user_input", "tool_approval"],
    );
    assert.equal(
      opened[1]!.request.kind === "elicitation" ? opened[1]!.request.url : null,
      "https://example.com/oauth/authorize",
    );

    // Settle all pending requests cleanly via user responses.
    await session.respondToRequest(opened[0]!.requestId, {
      kind: "elicitation",
      action: "accept",
      content: { project: "A" },
    });
    await session.respondToRequest(opened[1]!.requestId, { kind: "elicitation", action: "decline", content: null });
    await session.respondToRequest(opened[2]!.requestId, {
      kind: "user_input",
      action: "submit",
      answers: { q1: { optionIds: ["Yes"], text: null } },
    });
    await session.respondToRequest(opened[3]!.requestId, { kind: "deny", message: null });

    assert.deepEqual(await formPending, { action: "accept", content: { project: "A" }, _meta: null });
    assert.deepEqual(await urlPending, { action: "decline", content: null, _meta: null });
    assert.deepEqual(await userInputPending, { answers: { q1: { answers: ["Yes"] } } });
    assert.deepEqual(await fileChangePending, { decision: "decline" });
  });

  test("plan, ask, auto, and review modes always open request.opened for mcp_tool_call", async () => {
    const nonFullModes: PermissionMode[] = ["plan", "ask", "auto", "review"];
    for (const mode of nonFullModes) {
      const { session, events } = makeDirectSession(mode);
      await session.startTurn({ inputId: `in-${mode}`, text: "go", attachments: [] });
      session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });

      let settled = false;
      const pending = session.handleRequest(mcpToolCallRequest(20, "turn-1")).then((res) => {
        settled = true;
        return res;
      });
      await Promise.resolve();
      assert.equal(settled, false, `${mode} mode must not auto-accept mcp_tool_call`);
      const opened = events.find(
        (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
      );
      assert.ok(opened, `${mode} mode must emit request.opened`);
      assert.equal(opened.request.kind, "tool_approval");

      await session.respondToRequest(opened.requestId, { kind: "deny", message: null });
      assert.deepEqual(await pending, { action: "decline", content: null, _meta: null });
    }
  });

  test("switching full -> ask (both idle and mid-turn) immediately stops auto-approving mcp_tool_call", async () => {
    // 1. Mid-turn tightening: turn started in full, switched to ask before turn finishes.
    const mid = makeDirectSession("full");
    await mid.session.startTurn({ inputId: "in-1", text: "go", attachments: [] });
    mid.session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });

    // Before switching: auto-approves.
    assert.deepEqual(await mid.session.handleRequest(mcpToolCallRequest(30, "turn-1")), {
      action: "accept",
      content: {},
      _meta: null,
    });
    assert.equal(
      mid.events.some((e) => e.type === "request.opened"),
      false,
    );

    // Tightening mid-turn: immediately stops auto-approving even before turn/interrupt finishes.
    const applied = await mid.session.setPermissionMode("ask");
    assert.deepEqual(applied, { current: "full", next: "ask" });

    let settledAfterTighten = false;
    const blocked = mid.session.handleRequest(mcpToolCallRequest(31, "turn-1")).then((res) => {
      settledAfterTighten = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(settledAfterTighten, false);
    const opened = mid.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
    );
    assert.ok(opened);
    assert.equal(opened.request.kind, "tool_approval");
    await mid.session.respondToRequest(opened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await blocked, { action: "decline", content: null, _meta: null });

    // 2. Idle switch full -> ask: stays interactive on the next turn.
    const idle = makeDirectSession("full");
    assert.deepEqual(await idle.session.setPermissionMode("ask"), { current: "ask", next: "ask" });
    await idle.session.startTurn({ inputId: "in-2", text: "go", attachments: [] });
    idle.session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });
    const idlePending = idle.session.handleRequest(mcpToolCallRequest(32, "turn-1"));
    const idleOpened = idle.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
    );
    assert.ok(idleOpened);
    await idle.session.respondToRequest(idleOpened.requestId, { kind: "approve", scope: "once" });
    assert.deepEqual(await idlePending, { action: "accept", content: {}, _meta: null });
  });

  test("switching ask -> full mid-turn keeps running ask turn interactive, then auto-approves on the next full turn", async () => {
    const { session, events } = makeDirectSession("ask");
    await session.startTurn({ inputId: "in-1", text: "turn 1 in ask", attachments: [] });
    session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });

    // Switch to full while ask turn is still running: current turn stays ask, next turn is full.
    const applied = await session.setPermissionMode("full");
    assert.deepEqual(applied, { current: "ask", next: "full" });

    let settledInAskTurn = false;
    const askTurnReq = session.handleRequest(mcpToolCallRequest(40, "turn-1")).then((res) => {
      settledInAskTurn = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(settledInAskTurn, false, "running ask turn must not auto-approve after mid-turn switch to full");
    const opened = events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
    );
    assert.ok(opened);
    await session.respondToRequest(opened.requestId, { kind: "approve", scope: "once" });
    assert.deepEqual(await askTurnReq, { action: "accept", content: {}, _meta: null });

    // Complete turn 1 and start turn 2: first check the idle gap between turns (R1-2).
    session.handle({
      method: "turn/completed",
      params: { threadId: "codex-thread-1", turn: { id: "turn-1", status: "completed", error: null } },
    });
    let settledInGap = false;
    const gapLateReq = session.handleRequest(mcpToolCallRequest(401, "turn-1")).then((res) => {
      settledInGap = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(
      settledInGap,
      false,
      "R1-2: late turn-1 request in idle gap after switch to full must not auto-accept",
    );
    const gapOpened = events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:401",
    );
    assert.ok(gapOpened);
    await session.respondToRequest(gapOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await gapLateReq, { action: "decline", content: null, _meta: null });

    // Also verify a turnId-less request in the idle gap is not auto-accepted.
    let settledGapNoTurnId = false;
    const gapNoTurnIdReq = session.handleRequest(mcpToolCallRequest(402)).then((res) => {
      settledGapNoTurnId = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(settledGapNoTurnId, false);
    const gapNoTurnIdOpened = events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:402",
    );
    assert.ok(gapNoTurnIdOpened);
    await session.respondToRequest(gapNoTurnIdOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await gapNoTurnIdReq, { action: "decline", content: null, _meta: null });

    const openedCountBeforeTurn2 = events.filter((e) => e.type === "request.opened").length;

    await session.startTurn({ inputId: "in-2", text: "turn 2 in full", attachments: [] });
    session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-2" } } });
    assert.deepEqual(await session.handleRequest(mcpToolCallRequest(41, "turn-2")), {
      action: "accept",
      content: {},
      _meta: null,
    });
    assert.equal(events.filter((e) => e.type === "request.opened").length, openedCountBeforeTurn2);
  });

  test("R1-1: queued permission tightening (full -> ask behind in-flight steerTurn) blocks MCP auto-approval immediately", async () => {
    const h = setupFakeCodexForMcp("steer_tighten_race");
    const scratchRoot = makeTempDir("suco-codex-mcp-race-scratch-");
    tempDirs.push(scratchRoot);
    const db = openDatabase(":memory:");
    const orchestrator = new Orchestrator(db, { scratchRoot });
    const providers = new ProviderRegistry([h.adapter], { log: () => {}, quotaIntervalMs: 0 });
    await providers.refresh("codex");

    const sessions = new SessionManager({
      orchestrator,
      providers,
      log: () => {},
      keepToolImage: () => null,
      steerSettleMs: 0,
    });
    sessions.start();
    cleanups.push(async () => {
      await sessions.stop();
      db.close();
    });

    let cmdSeq = 0;
    const dispatch = (command: Parameters<typeof orchestrator.dispatch>[0]["command"]) =>
      orchestrator.dispatch({ commandId: `cmd-${++cmdSeq}`, command });

    dispatch({
      type: "thread.create",
      threadId: "t-race",
      projectId: null,
      title: "",
      model: TEST_SELECTION,
      permissionMode: "full",
    });
    dispatch({ type: "thread.sendMessage", threadId: "t-race", messageId: "m-1", text: "first turn" });

    // Wait until turn 1 is actively running on Codex.
    await waitFor(() => {
      const active = orchestrator.readModel.activeTurn("t-race");
      return active?.status === "running" ? active : undefined;
    });

    // Send a steer message: fake codex intentionally holds `turn/steer` open, occupying SessionManager's serial queue.
    dispatch({ type: "thread.sendMessage", threadId: "t-race", messageId: "m-steer", text: "steer msg", steer: true });
    await waitFor(() => {
      try {
        return readFileSync(`${h.controlFile}.steer-started`, "utf8").trim() === "1" ? true : undefined;
      } catch {
        return undefined;
      }
    });

    // Tighten permission from full -> ask while steerTurn is still in-flight (`setPermissionMode` is queued behind it!).
    dispatch({ type: "thread.setPermissionMode", threadId: "t-race", permissionMode: "ask" });
    assert.equal(orchestrator.readModel.thread("t-race")?.permissionMode, "ask");

    // Trigger Codex to send an mcp_tool_call elicitation right now, BEFORE steerTurn returns.
    writeFileSync(h.controlFile, "send_mcp");

    const pending = await waitFor(() => {
      const list = orchestrator.readModel.pendingRequests("t-race");
      return list.length > 0 ? list[0] : undefined;
    });
    assert.equal(pending.request.kind, "tool_approval");
    assert.equal(
      h.readResponses().some((r) => r.id === 9401),
      false,
      "R1-1: must not auto-accept MCP approval after permission tightening was committed",
    );

    // Release the held steer RPC so teardown completes cleanly.
    writeFileSync(h.controlFile, "release_steer");
    await waitFor(() => (orchestrator.readModel.activeTurn("t-race") === undefined ? true : undefined));
  });

  test("R1-3: conflicting mcp_tool_call metadata on URL or non-empty form schemas maps to interactive elicitation and never auto-accepts", async () => {
    const mapper = new CodexThreadMapper("codex-thread-1");
    const conflictingFrames: Array<{ label: string; req: ServerRequest; expectedUrl: string | null }> = [
      {
        label: "mode=url with mcp_tool_call meta",
        req: {
          id: 70,
          method: "mcpServer/elicitation/request",
          params: {
            threadId: "codex-thread-1",
            turnId: "turn-1",
            serverName: "github",
            message: "Sign in to GitHub",
            mode: "url",
            url: "https://example.com/oauth",
            _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "auth", tool_params: {} },
          },
        },
        expectedUrl: "https://example.com/oauth",
      },
      {
        label: "non-empty properties with mcp_tool_call meta",
        req: {
          id: 71,
          method: "mcpServer/elicitation/request",
          params: {
            threadId: "codex-thread-1",
            turnId: "turn-1",
            serverName: "jira",
            message: "Enter token",
            mode: "form",
            requestedSchema: {
              type: "object",
              properties: { token: { type: "string" } },
              required: ["token"],
            },
            _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "create_issue", tool_params: {} },
          },
        },
        expectedUrl: null,
      },
      {
        label: "combinator schema (oneOf) with mcp_tool_call meta",
        req: {
          id: 72,
          method: "mcpServer/elicitation/request",
          params: {
            threadId: "codex-thread-1",
            turnId: "turn-1",
            serverName: "custom",
            message: "Choose",
            mode: "form",
            requestedSchema: { oneOf: [{ type: "object", properties: { a: { type: "string" } } }] },
            _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "choose", tool_params: {} },
          },
        },
        expectedUrl: null,
      },
      {
        label: "additionalProperties=true with mcp_tool_call meta",
        req: {
          id: 73,
          method: "mcpServer/elicitation/request",
          params: {
            threadId: "codex-thread-1",
            turnId: "turn-1",
            serverName: "custom",
            message: "Extra fields",
            mode: "form",
            requestedSchema: { type: "object", properties: {}, additionalProperties: true },
            _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "extra", tool_params: {} },
          },
        },
        expectedUrl: null,
      },
      {
        label: "explicit url in form mode with mcp_tool_call meta",
        req: {
          id: 74,
          method: "mcpServer/elicitation/request",
          params: {
            threadId: "codex-thread-1",
            turnId: "turn-1",
            serverName: "oauth",
            message: "Open link",
            mode: "form",
            url: "https://example.com/consent",
            requestedSchema: { type: "object", properties: {} },
            _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "consent", tool_params: {} },
          },
        },
        expectedUrl: null,
      },
    ];

    const { session, events } = makeDirectSession("full");
    await session.startTurn({ inputId: "in-r1-3", text: "go", attachments: [] });
    session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });

    for (const { label, req, expectedUrl } of conflictingFrames) {
      const mapped = mapper.request(req);
      assert.ok(mapped && mapped.kind === "elicitation", `${label}: mapper must classify as elicitation`);
      assert.equal(mapped.url, expectedUrl, `${label}: url mismatch`);

      let settled = false;
      const pending = session.handleRequest(req).then((res) => {
        settled = true;
        return res;
      });
      await Promise.resolve();
      assert.equal(settled, false, `${label}: full mode must NOT auto-accept`);
      const opened = events.find(
        (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
          e.type === "request.opened" && e.requestId === `codex-thread-1:${req.id}`,
      );
      assert.ok(opened, `${label}: must emit request.opened`);
      assert.equal(opened.request.kind, "elicitation");
      await session.respondToRequest(opened.requestId, { kind: "elicitation", action: "decline", content: null });
      assert.deepEqual(await pending, { action: "decline", content: null, _meta: null });
    }

    // Genuine empty-object approval schemas (with empty required / additionalProperties: false / omitted) still auto-approve.
    for (const [idx, requestedSchema] of [
      undefined,
      null,
      { type: "object", properties: {} },
      { type: "object", properties: {}, required: [], additionalProperties: false },
    ].entries()) {
      const req: ServerRequest = {
        id: 80 + idx,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "codex-thread-1",
          turnId: "turn-1",
          serverName: "cua_repl",
          message: 'Allow Computer Use to use "Finder"?',
          mode: "form",
          ...(requestedSchema !== undefined ? { requestedSchema } : {}),
          _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "get_app_state", tool_params: {} },
        },
      };
      assert.equal(mapper.request(req)?.kind, "tool_approval");
      assert.deepEqual(await session.handleRequest(req), { action: "accept", content: {}, _meta: null });
    }
  });

  test("read-only side chat forked from a full-mode main thread does not auto-approve mcp_tool_call", async () => {
    const h = setupFakeCodexForMcp("side_fork");
    assert.equal(h.adapter.supportsSideFork, true);
    assert.equal(h.adapter.capabilities.permissionActivation, "next_turn");
    assert.equal(h.adapter.capabilities.writableScope, "workspace");
    assert.equal((await h.adapter.detect()).state, "ready");
    await h.adapter.discover();

    const mainEvents: HarnessEvent[] = [];
    const mainSession = await h.adapter.openSession({
      threadId: "t-main",
      cwd: h.dir,
      selection: TEST_SELECTION,
      permissionMode: "full",
      resume: null,
      suco: null,
      onEvent: (e) => mainEvents.push(e),
    });

    const sideEvents: HarnessEvent[] = [];
    const sideSession = await h.adapter.openSession({
      threadId: "t-side",
      cwd: h.dir,
      selection: TEST_SELECTION,
      permissionMode: "plan",
      resume: null,
      suco: null,
      side: { mainNativeId: mainSession.nativeThreadId, preface: "=== Suco side chat ===" },
      onEvent: (e) => sideEvents.push(e),
    });

    await mainSession.startTurn({ inputId: "in-main", text: "main", attachments: [] });
    await sideSession.startTurn({ inputId: "in-side", text: "side", attachments: [] });

    // Main session (full) auto-accepts 9301 without opening a request card.
    const mainReply = await waitFor(() => h.readResponses().find((r) => r.id === 9301));
    assert.deepEqual(mainReply, { id: 9301, result: { action: "accept", content: {}, _meta: null } });
    assert.equal(
      mainEvents.some((e) => e.type === "request.opened"),
      false,
    );

    // Read-only side chat (plan) MUST open a request card for 9302 and NOT auto-accept.
    const sideOpened = await waitFor(() =>
      sideEvents.find((e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened"),
    );
    assert.equal(sideOpened.request.kind, "tool_approval");
    assert.equal(
      h.readResponses().some((r) => r.id === 9302),
      false,
      "read-only side chat must not auto-accept mcp_tool_call",
    );

    await sideSession.respondToRequest(sideOpened.requestId, { kind: "deny", message: null });
    const sideReply = await waitFor(() => h.readResponses().find((r) => r.id === 9302));
    assert.deepEqual(sideReply, { id: 9302, result: { action: "decline", content: null, _meta: null } });
  });

  test("guards against readOnly inspection sessions, stopping turns, and stale turnId requests", async () => {
    // 1. readOnly: true open (e.g. MCP status inspection) does not auto-approve until a real turn starts.
    const ro = makeDirectSession("full", { readOnly: true });
    let roSettled = false;
    const roPending = ro.session.handleRequest(mcpToolCallRequest(50)).then((res) => {
      roSettled = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(roSettled, false);
    const roOpened = ro.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
    );
    assert.ok(roOpened);
    await ro.session.respondToRequest(roOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await roPending, { action: "decline", content: null, _meta: null });

    // Once a real turn starts on that reused session, full mode auto-approves.
    await ro.session.startTurn({ inputId: "in-ro", text: "go", attachments: [] });
    ro.session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });
    assert.deepEqual(await ro.session.handleRequest(mcpToolCallRequest(51, "turn-1")), {
      action: "accept",
      content: {},
      _meta: null,
    });

    // 2. Stale turnId mismatch during active full turn must not auto-approve.
    let staleSettled = false;
    const stalePending = ro.session.handleRequest(mcpToolCallRequest(52, "turn-old")).then((res) => {
      staleSettled = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(staleSettled, false);
    const staleOpened = ro.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:52",
    );
    assert.ok(staleOpened);
    await ro.session.respondToRequest(staleOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await stalePending, { action: "decline", content: null, _meta: null });

    // 3. Interrupting a full turn stops auto-approval while stop is in flight.
    await ro.session.interruptTurn();
    let stoppingSettled = false;
    const stoppingPending = ro.session.handleRequest(mcpToolCallRequest(53, "turn-1")).then((res) => {
      stoppingSettled = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(stoppingSettled, false);
    const stoppingOpened = ro.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:53",
    );
    assert.ok(stoppingOpened);
    await ro.session.respondToRequest(stoppingOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await stoppingPending, { action: "decline", content: null, _meta: null });
  });
});

describe("Codex command execution auto-approval in full mode", () => {
  test("full mode auto-accepts command approval over stdio with one-time accept without emitting request.opened", async () => {
    const h = setupFakeCodexForMcp("auto_accept_command");
    assert.equal((await h.adapter.detect()).state, "ready");
    await h.adapter.discover();

    const events: HarnessEvent[] = [];
    const session = await h.adapter.openSession({
      threadId: "t-full-cmd-1",
      cwd: h.dir,
      selection: TEST_SELECTION,
      permissionMode: "full",
      resume: null,
      suco: null,
      onEvent: (e) => events.push(e),
    });
    await session.startTurn({ inputId: "in-cmd-1", text: "clean temp dir", attachments: [] });

    await waitFor(() => events.find((e) => e.type === "turn.completed"));
    const replies = await waitFor(() => {
      const all = h.readResponses();
      return all.length > 0 ? all : undefined;
    });
    // Must send one-time `accept` (not `acceptForSession`) so later tightening is not bypassed by cached approvals.
    assert.deepEqual(replies, [{ id: 9102, result: { decision: "accept" } }]);
    assert.equal(
      events.some((e) => e.type === "request.opened"),
      false,
      "must not emit request.opened for auto-accepted command approval",
    );
  });

  test("full mode auto-accepts command, writeStdin, and legacy omitted kind, but fails closed on managed/restricted prompts", async () => {
    const { session, events } = makeDirectSession("full");
    await session.startTurn({ inputId: "in-cmd-kinds", text: "go", attachments: [] });
    session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });

    // Allowed kinds during an active full turn with matching turnId (including approvalId and writeStdin).
    assert.deepEqual(await session.handleRequest(commandApprovalRequest(100, "turn-1", { kind: "command" })), {
      decision: "accept",
    });
    assert.deepEqual(
      await session.handleRequest(
        commandApprovalRequest(101, "turn-1", { kind: "writeStdin", approvalId: "stdin-cb-1" }),
      ),
      { decision: "accept" },
    );
    assert.deepEqual(
      await session.handleRequest(
        commandApprovalRequest(102, "turn-1", { kind: undefined, availableDecisions: undefined }),
      ),
      { decision: "accept" },
    );
    // Multiple distinct approvalId callbacks sharing the same itemId each receive an independent one-time accept.
    assert.deepEqual(
      await session.handleRequest(
        commandApprovalRequest(103, "turn-1", { itemId: "exec-shared", approvalId: "subcmd-a" }),
      ),
      { decision: "accept" },
    );
    assert.deepEqual(
      await session.handleRequest(
        commandApprovalRequest(104, "turn-1", { itemId: "exec-shared", approvalId: "subcmd-b" }),
      ),
      { decision: "accept" },
    );
    assert.equal(
      events.some((e) => e.type === "request.opened"),
      false,
    );

    // Prompts that must remain interactive (fail closed).
    const interactiveCases: Array<{ label: string; req: ServerRequest }> = [
      {
        label: "explicit null kind (non-nullable enum in Codex v2)",
        req: commandApprovalRequest(109, "turn-1", { kind: null }),
      },
      {
        label: "managed humanCommand checkpoint",
        req: commandApprovalRequest(110, "turn-1", { kind: "humanCommand" }),
      },
      {
        label: "unknown future command approval kind",
        req: commandApprovalRequest(111, "turn-1", { kind: "futureManagedKind" }),
      },
      {
        label: "managed networkApprovalContext prompt",
        req: commandApprovalRequest(112, "turn-1", {
          networkApprovalContext: { host: "example.com", protocol: "https" },
        }),
      },
      {
        label: "empty availableDecisions",
        req: commandApprovalRequest(1121, "turn-1", { availableDecisions: [] }),
      },
      {
        label: "availableDecisions without accept",
        req: commandApprovalRequest(113, "turn-1", { availableDecisions: ["decline", "cancel"] }),
      },
      {
        label: "non-array availableDecisions",
        req: commandApprovalRequest(114, "turn-1", { availableDecisions: "accept" }),
      },
      {
        label: "missing turnId",
        req: commandApprovalRequest(115, undefined),
      },
      {
        label: "stale mismatched turnId",
        req: commandApprovalRequest(116, "turn-old"),
      },
    ];

    for (const { label, req } of interactiveCases) {
      let settled = false;
      const pending = session.handleRequest(req).then((res) => {
        settled = true;
        return res;
      });
      await Promise.resolve();
      assert.equal(settled, false, `${label}: full mode must NOT auto-accept`);
      const opened = events.find(
        (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
          e.type === "request.opened" && e.requestId === `codex-thread-1:${req.id}`,
      );
      assert.ok(opened, `${label}: must emit request.opened`);
      assert.equal(opened.request.kind, "tool_approval");
      await session.respondToRequest(opened.requestId, { kind: "deny", message: null });
      assert.deepEqual(await pending, { decision: "decline" });
    }
  });

  test("plan, ask, auto, and review modes always open request.opened for command approvals", async () => {
    const nonFullModes: PermissionMode[] = ["plan", "ask", "auto", "review"];
    for (const mode of nonFullModes) {
      const { session, events } = makeDirectSession(mode);
      await session.startTurn({ inputId: `in-cmd-${mode}`, text: "go", attachments: [] });
      session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });

      let settled = false;
      const pending = session.handleRequest(commandApprovalRequest(120, "turn-1")).then((res) => {
        settled = true;
        return res;
      });
      await Promise.resolve();
      assert.equal(settled, false, `${mode} mode must not auto-accept command approval`);
      const opened = events.find(
        (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
      );
      assert.ok(opened, `${mode} mode must emit request.opened`);
      assert.equal(opened.request.kind, "tool_approval");
      await session.respondToRequest(opened.requestId, { kind: "deny", message: null });
      assert.deepEqual(await pending, { decision: "decline" });
    }
  });

  test("mode transitions, idle gaps, readOnly sessions, and stopping turns guard command auto-approval", async () => {
    // 1. Mid-turn tightening (full -> ask) stops auto-approval immediately.
    const mid = makeDirectSession("full");
    await mid.session.startTurn({ inputId: "in-mid", text: "go", attachments: [] });
    mid.session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });
    assert.deepEqual(await mid.session.handleRequest(commandApprovalRequest(130, "turn-1")), { decision: "accept" });

    assert.deepEqual(await mid.session.setPermissionMode("ask"), { current: "full", next: "ask" });
    let settledAfterTighten = false;
    const blocked = mid.session.handleRequest(commandApprovalRequest(131, "turn-1")).then((res) => {
      settledAfterTighten = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(settledAfterTighten, false);
    const tightenOpened = mid.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
    );
    assert.ok(tightenOpened);
    await mid.session.respondToRequest(tightenOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await blocked, { decision: "decline" });

    // 2. Mid-turn loosening (ask -> full) keeps running ask turn interactive, blocks idle gap, then auto-accepts turn 2.
    const loose = makeDirectSession("ask");
    await loose.session.startTurn({ inputId: "in-loose-1", text: "go", attachments: [] });
    loose.session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });
    assert.deepEqual(await loose.session.setPermissionMode("full"), { current: "ask", next: "full" });

    let settledInAsk = false;
    const askPending = loose.session.handleRequest(commandApprovalRequest(140, "turn-1")).then((res) => {
      settledInAsk = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(settledInAsk, false);
    const askOpened = loose.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:140",
    );
    assert.ok(askOpened);
    await loose.session.respondToRequest(askOpened.requestId, { kind: "approve", scope: "once" });
    assert.deepEqual(await askPending, { decision: "accept" });

    loose.session.handle({
      method: "turn/completed",
      params: { threadId: "codex-thread-1", turn: { id: "turn-1", status: "completed", error: null } },
    });
    let settledInGap = false;
    const gapPending = loose.session.handleRequest(commandApprovalRequest(141, "turn-1")).then((res) => {
      settledInGap = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(settledInGap, false);
    const gapOpened = loose.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:141",
    );
    assert.ok(gapOpened);
    await loose.session.respondToRequest(gapOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await gapPending, { decision: "decline" });

    const openedBeforeTurn2 = loose.events.filter((e) => e.type === "request.opened").length;
    await loose.session.startTurn({ inputId: "in-loose-2", text: "turn 2", attachments: [] });
    loose.session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-2" } } });
    assert.deepEqual(await loose.session.handleRequest(commandApprovalRequest(142, "turn-2")), { decision: "accept" });
    assert.equal(loose.events.filter((e) => e.type === "request.opened").length, openedBeforeTurn2);

    // 3. readOnly open and stopping turn never auto-approve command approvals.
    const ro = makeDirectSession("full", { readOnly: true });
    let roSettled = false;
    const roPending = ro.session.handleRequest(commandApprovalRequest(150, "turn-1")).then((res) => {
      roSettled = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(roSettled, false);
    const roOpened = ro.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> => e.type === "request.opened",
    );
    assert.ok(roOpened);
    await ro.session.respondToRequest(roOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await roPending, { decision: "decline" });

    await ro.session.startTurn({ inputId: "in-ro-cmd", text: "go", attachments: [] });
    ro.session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });
    await ro.session.interruptTurn();
    let stoppingSettled = false;
    const stoppingPending = ro.session.handleRequest(commandApprovalRequest(151, "turn-1")).then((res) => {
      stoppingSettled = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(stoppingSettled, false);
    const stoppingOpened = ro.events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:151",
    );
    assert.ok(stoppingOpened);
    await ro.session.respondToRequest(stoppingOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await stoppingPending, { decision: "decline" });
  });

  test("queued permission tightening (full -> ask behind in-flight steerTurn) blocks command auto-approval immediately", async () => {
    const h = setupFakeCodexForMcp("steer_tighten_race_command");
    const scratchRoot = makeTempDir("suco-codex-cmd-race-scratch-");
    tempDirs.push(scratchRoot);
    const db = openDatabase(":memory:");
    const orchestrator = new Orchestrator(db, { scratchRoot });
    const providers = new ProviderRegistry([h.adapter], { log: () => {}, quotaIntervalMs: 0 });
    await providers.refresh("codex");

    const sessions = new SessionManager({
      orchestrator,
      providers,
      log: () => {},
      keepToolImage: () => null,
      steerSettleMs: 0,
    });
    sessions.start();
    cleanups.push(async () => {
      await sessions.stop();
      db.close();
    });

    let cmdSeq = 0;
    const dispatch = (command: Parameters<typeof orchestrator.dispatch>[0]["command"]) =>
      orchestrator.dispatch({ commandId: `cmd-${++cmdSeq}`, command });

    dispatch({
      type: "thread.create",
      threadId: "t-cmd-race",
      projectId: null,
      title: "",
      model: TEST_SELECTION,
      permissionMode: "full",
    });
    dispatch({ type: "thread.sendMessage", threadId: "t-cmd-race", messageId: "m-1", text: "first turn" });

    await waitFor(() => {
      const active = orchestrator.readModel.activeTurn("t-cmd-race");
      return active?.status === "running" ? active : undefined;
    });

    dispatch({
      type: "thread.sendMessage",
      threadId: "t-cmd-race",
      messageId: "m-steer",
      text: "steer msg",
      steer: true,
    });
    await waitFor(() => {
      try {
        return readFileSync(`${h.controlFile}.steer-started`, "utf8").trim() === "1" ? true : undefined;
      } catch {
        return undefined;
      }
    });

    dispatch({ type: "thread.setPermissionMode", threadId: "t-cmd-race", permissionMode: "ask" });
    assert.equal(orchestrator.readModel.thread("t-cmd-race")?.permissionMode, "ask");

    writeFileSync(h.controlFile, "send_mcp");

    const pending = await waitFor(() => {
      const list = orchestrator.readModel.pendingRequests("t-cmd-race");
      return list.length > 0 ? list[0] : undefined;
    });
    assert.equal(pending.request.kind, "tool_approval");
    assert.equal(
      h.readResponses().some((r) => r.id === 9402),
      false,
      "must not auto-accept command approval after permission tightening was committed",
    );

    writeFileSync(h.controlFile, "release_steer");
    await waitFor(() => (orchestrator.readModel.activeTurn("t-cmd-race") === undefined ? true : undefined));
  });

  test("interruptTurn before turn/start returns native turnId blocks both command and MCP auto-approval", async () => {
    const events: HarnessEvent[] = [];
    let releaseTurnStart!: (value: { turn: { id: string } }) => void;
    let session!: CodexSession;
    const turnStartCalled = new Promise<void>((resolveCalled) => {
      const server = {
        request: (method: string) => {
          if (method === "turn/start") {
            resolveCalled();
            return new Promise<{ turn: { id: string } }>((resolve) => {
              releaseTurnStart = resolve;
            });
          }
          return Promise.resolve({});
        },
      };
      const adapter = {
        log: () => {},
        forget: () => {},
        closing: () => {},
        resolveSelection: () => ({ model: "gpt-6.2-sol", effort: "high", serviceTier: "default" }),
      };
      session = new CodexSession(adapter as never, server as never, "codex-thread-1", {
        threadId: "suco-thread-early-stop",
        cwd: "/workspace",
        resume: null,
        selection: TEST_SELECTION,
        permissionMode: "full",
        suco: null,
        onEvent: (e) => events.push(e),
      });
    });

    const startPromise = session.startTurn({ inputId: "in-early-stop", text: "go", attachments: [] });
    await turnStartCalled;

    // User clicks Stop before `turn/start` even answers with a native turnId.
    await session.interruptTurn();

    // `turn/start` now returns the native turnId, populating `#handedOver.turnId`.
    releaseTurnStart({ turn: { id: "turn-early" } });
    await startPromise;

    // Neither command approval nor MCP approval for that turn may auto-accept after early stop.
    let cmdSettled = false;
    const cmdPending = session.handleRequest(commandApprovalRequest(160, "turn-early")).then((res) => {
      cmdSettled = true;
      return res;
    });
    let mcpSettled = false;
    const mcpPending = session.handleRequest(mcpToolCallRequest(161, "turn-early")).then((res) => {
      mcpSettled = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(cmdSettled, false, "command approval must not auto-accept after early interruptTurn");
    assert.equal(mcpSettled, false, "MCP approval must not auto-accept after early interruptTurn");

    const cmdOpened = events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:160",
    );
    const mcpOpened = events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:161",
    );
    assert.ok(cmdOpened);
    assert.ok(mcpOpened);
    await session.respondToRequest(cmdOpened.requestId, { kind: "deny", message: null });
    await session.respondToRequest(mcpOpened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await cmdPending, { decision: "decline" });
    assert.deepEqual(await mcpPending, { action: "decline", content: null, _meta: null });
  });

  test("null live currentPermissionMode fails closed for command approval", async () => {
    const { session, events } = makeDirectSession("full", { currentPermissionMode: () => null });
    await session.startTurn({ inputId: "in-null-live", text: "go", attachments: [] });
    session.handle({ method: "turn/started", params: { threadId: "codex-thread-1", turn: { id: "turn-1" } } });

    let settled = false;
    const pending = session.handleRequest(commandApprovalRequest(170, "turn-1")).then((res) => {
      settled = true;
      return res;
    });
    await Promise.resolve();
    assert.equal(settled, false, "unknown live permission mode must fail closed");
    const opened = events.find(
      (e): e is Extract<HarnessEvent, { type: "request.opened" }> =>
        e.type === "request.opened" && e.requestId === "codex-thread-1:170",
    );
    assert.ok(opened);
    await session.respondToRequest(opened.requestId, { kind: "deny", message: null });
    assert.deepEqual(await pending, { decision: "decline" });
  });
});
