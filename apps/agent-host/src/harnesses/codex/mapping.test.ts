import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HOST_TURN_ERROR_CODES, McpServer, parseHostTurnError } from "@suco/protocol";
import type { HarnessEvent } from "../contract.ts";
import { CODEX_TOOL_CODECS, CodexThreadMapper, collabInput } from "./mapping.ts";
import type { CodexToolItem, CodexToolItemType, Notification, ServerRequest } from "./protocol.ts";

// Frames recorded from codex-cli 0.172.0 (paths sanitized).
type Frame = { id?: number; method: string; params: Record<string, unknown> };
const load = (name: string): Frame[] =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

function replay(frames: Frame[], mapper: CodexThreadMapper) {
  const events: HarnessEvent[] = [];
  const requests: ReturnType<CodexThreadMapper["request"]>[] = [];
  for (const frame of frames) {
    if (frame.id !== undefined) requests.push(mapper.request(frame as ServerRequest));
    else events.push(...mapper.map(frame as Notification));
  }
  return { events, requests };
}

const brief = (events: HarnessEvent[]) =>
  events
    .filter((e) => e.type !== "message.delta" && e.type !== "reasoning.delta" && e.type !== "mcp.updated")
    .map((e) => {
      if (e.type === "tool.started") return `tool.started ${e.tool.kind}`;
      if (e.type === "tool.completed") return `tool.completed ${e.tool.kind} ${e.status}`;
      if (e.type === "turn.completed") return `turn.completed ${e.status}`;
      return e.type;
    });

test("approval turn: file change approved, command declined, usage on completion", () => {
  const frames = load("approval-turn.jsonl");
  const threadId = frames[0]!.params.threadId as string;
  const mapper = new CodexThreadMapper(threadId);
  mapper.expectTurn("input-1");
  const { events, requests } = replay(frames, mapper);

  assert.deepEqual(brief(events), [
    "turn.started",
    "message.completed",
    "tool.started file_change",
    "request.resolved",
    "tool.completed file_change completed",
    "tool.started command",
    "request.resolved",
    "tool.completed command declined",
    "message.completed",
    "turn.completed completed",
  ]);
  const started = events[0]!;
  assert.ok(started.type === "turn.started");
  assert.deepEqual(started.inputIds, ["input-1"]);

  // The file change approval only names the item; the mapper fills in the changes from item/started.
  assert.equal(requests.length, 2);
  const [fileApproval, commandApproval] = requests;
  assert.ok(fileApproval?.kind === "tool_approval" && fileApproval.tool.kind === "file_change");
  assert.deepEqual(fileApproval.tool.changes, [{ path: "/work/sandbox/ask.txt", change: "add" }]);
  assert.ok(commandApproval?.kind === "tool_approval" && commandApproval.tool.kind === "command");
  assert.match(commandApproval.tool.command, /touch ask-cmd\.txt/);
  assert.equal(commandApproval.allowForSession, true);

  const done = events.at(-1)!;
  assert.ok(done.type === "turn.completed" && done.usage);
  assert.ok(done.usage.inputTokens > 0);
  assert.equal(done.usage.contextWindow, 258400);
  assert.equal(mapper.turnId, null);
});

test("steered input is reported; an interrupted command is closed by the mapper", () => {
  const frames = load("steer-and-interrupt.jsonl");
  const threadId = frames[0]!.params.threadId as string;
  const mapper = new CodexThreadMapper(threadId);
  mapper.expectTurn("first");
  const turnTwoStart = frames.findIndex((f, i) => i > 0 && f.method === "turn/started");
  const firstTurn = frames.slice(0, turnTwoStart);
  // The steer was sent while the first command ran, before its userMessage item appeared.
  const steerAt = firstTurn.findIndex(
    (f, i) => i > 20 && f.method === "item/started" && (f.params.item as { type: string }).type === "userMessage",
  );
  const before = replay(firstTurn.slice(0, steerAt), mapper);
  mapper.expectSteer("steer-1");
  const after = replay(firstTurn.slice(steerAt), mapper);
  const steered = after.events.find((e) => e.type === "input.steered");
  assert.ok(steered?.type === "input.steered" && steered.inputId === "steer-1");
  assert.equal([...before.events, ...after.events].at(-1)!.type, "turn.completed");

  mapper.expectTurn("second");
  const second = replay(frames.slice(turnTwoStart), mapper).events;
  const completed = second.filter((e) => e.type === "tool.completed");
  assert.ok(
    completed.some((e) => e.type === "tool.completed" && e.status === "interrupted"),
    "sleep 30 closed as interrupted",
  );
  const end = second.at(-1)!;
  assert.ok(end.type === "turn.completed");
  assert.equal(end.status, "interrupted");
});

test("MCP tool approvals and other elicitations are told apart", () => {
  const mapper = new CodexThreadMapper("t");
  const tool = mapper.request({
    id: 0,
    method: "mcpServer/elicitation/request",
    params: {
      serverName: "suco",
      message: 'Allow the suco MCP server to run tool "suco_ping"?',
      _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "suco_ping", tool_params: { message: "hello" } },
      requestedSchema: { type: "object", properties: {} },
    },
  });
  assert.deepEqual(tool, {
    kind: "tool_approval",
    tool: { kind: "mcp", server: "suco", tool: "suco_ping", input: { message: "hello" } },
    reason: 'Allow the suco MCP server to run tool "suco_ping"?',
    allowForSession: false,
  });
  const form = mapper.request({
    id: 1,
    method: "mcpServer/elicitation/request",
    params: { serverName: "jira", message: "Pick a project", requestedSchema: { type: "object" } },
  });
  assert.deepEqual(form, {
    kind: "elicitation",
    server: "jira",
    message: "Pick a project",
    schema: { type: "object" },
    schemaTruncated: false,
    url: null,
  });
  assert.equal(mapper.request({ id: 2, method: "item/tool/requestUserInput", params: {} }), null);
  assert.equal(mapper.requestId(3), "t:3");
});

test("MCP status mapping and startupStatus/updated keep connection, auth, and toolsError independent", () => {
  const mapper = new CodexThreadMapper("t");
  const push = (params: Record<string, unknown>) =>
    mapper.map({ method: "mcpServer/startupStatus/updated", params: { threadId: "t", ...params } });
  const row = (name: string) => mapper.mcpServers().find((s) => s.name === name);

  // Table-driven coverage: connection state is not rewritten by auth or toolsError; missing/unknown auth -> unknown.
  const listed = mapper.replaceMcpServers(
    [
      {
        name: "off",
        runtimeStatus: "disabled",
        authStatus: "notLoggedIn",
        toolsError: "ignored",
        pluginId: "p",
        url: "https://secret",
        httpHeaders: { Authorization: "Bearer x" },
      },
      { name: "unauth", runtimeStatus: "connected", authStatus: "notLoggedIn", tools: {} },
      { name: "cancelUnauth", runtimeStatus: "cancelled", authStatus: "notLoggedIn" },
      { name: "bearer", runtimeStatus: "authenticationRequired", authStatus: "bearerToken", pluginId: "corp" },
      {
        name: "toolsErr",
        runtimeStatus: "connected",
        authStatus: "oAuth",
        toolsError: "list_tools timed out",
        tools: { a: {} },
      },
      { name: "failed", runtimeStatus: "failed", authStatus: "unknown" },
      { name: "boot", runtimeStatus: "starting", authStatus: "oAuth", pluginId: "p", tools: { a: {}, b: {} } },
      { name: "idle", runtimeStatus: "notStarted", authStatus: "unsupported" },
      { name: "noAuth", runtimeStatus: "connected", tools: { ping: {} } },
      { name: "proto", runtimeStatus: "constructor", authStatus: "toString" },
      { name: "", runtimeStatus: "connected" },
    ],
    0,
  );
  for (const s of listed) McpServer.parse(s);
  const expected: Record<string, Partial<McpServer>> = {
    off: { state: "disabled", auth: "not_logged_in", toolsError: "ignored", error: null, source: "p", toolCount: null },
    unauth: { state: "connected", auth: "not_logged_in", error: null, toolCount: 0 },
    cancelUnauth: { state: "unknown", inactiveReason: "cancelled", auth: "not_logged_in", error: null },
    bearer: { state: "needs_auth", auth: "bearer_token", source: "corp", error: null },
    toolsErr: { state: "connected", auth: "oauth", toolsError: "list_tools timed out", error: null, toolCount: null },
    failed: { state: "failed", auth: "unknown", error: null },
    boot: { state: "starting", auth: "oauth", source: "p", toolCount: 2 },
    idle: { state: "unknown", auth: "unsupported", inactiveReason: "not_started" },
    noAuth: { state: "connected", auth: "unknown", toolCount: 1 },
    proto: { state: "unknown", auth: "unknown", inactiveReason: undefined },
  };
  assert.deepEqual(
    listed.map((s) => s.name),
    Object.keys(expected),
  );
  for (const [name, patch] of Object.entries(expected)) {
    for (const [k, v] of Object.entries(patch)) {
      assert.equal((row(name) as Record<string, unknown>)[k], v, `${name}.${k}`);
    }
  }
  assert.equal("url" in row("off")!, false);
  assert.equal("httpHeaders" in row("off")!, false);

  // Disabled stays disabled on startup push; bare ready keeps toolsError; starting -> ready clears toolsError.
  assert.deepEqual(push({ name: "off", status: "ready" }), []);
  push({ name: "toolsErr", status: "ready" });
  assert.equal(row("toolsErr")?.toolsError, "list_tools timed out");
  push({ name: "toolsErr", status: "starting" });
  assert.equal(row("toolsErr")?.toolsError, undefined);
  push({ name: "toolsErr", status: "ready" });
  assert.equal(row("toolsErr")?.state, "connected");
  assert.equal(row("toolsErr")?.toolsError, undefined);

  // reauthenticationRequired works even when old auth=oauth; cancelled clears error; fresh ready omits auth.
  push({ name: "boot", status: "failed", failureReason: "reauthenticationRequired", error: "token expired" });
  assert.deepEqual(row("boot"), {
    name: "boot",
    state: "needs_auth",
    auth: "oauth",
    error: "token expired",
    source: "p",
    toolCount: 2,
  });
  push({ name: "boot", status: "cancelled", error: null });
  assert.equal(row("boot")?.state, "unknown");
  assert.equal(row("boot")?.inactiveReason, "cancelled");
  assert.equal(row("boot")?.error, null);
  push({ name: "fresh", status: "ready" });
  assert.equal(row("fresh")?.state, "connected");
  assert.equal("auth" in row("fresh")!, false);

  // In-flight pushes during list:
  // - old authenticationRequired+notLoggedIn -> starting -> ready -> list(starting+oAuth) resolves to connected+oauth
  // - bare ready does not clear toolsError, but starting -> ready prevents stale list from resurrecting toolsError
  // - startup failure while OAuth refreshes keeps new auth=oauth and failed state
  mapper.replaceMcpServers(
    [
      { name: "relogin", runtimeStatus: "authenticationRequired", authStatus: "notLoggedIn" },
      { name: "bareTools", runtimeStatus: "connected", authStatus: "oAuth", toolsError: "old" },
      { name: "restartedTools", runtimeStatus: "connected", authStatus: "oAuth", toolsError: "old" },
      { name: "unauth", runtimeStatus: "connected", authStatus: "notLoggedIn" },
    ],
    mapper.mcpPushSeq,
  );
  const before = mapper.mcpPushSeq;
  push({ name: "relogin", status: "starting" });
  push({ name: "relogin", status: "ready" });
  push({ name: "bareTools", status: "ready" });
  push({ name: "restartedTools", status: "starting" });
  push({ name: "restartedTools", status: "ready" });
  push({ name: "unauth", status: "failed", error: "connection lost" });
  mapper.replaceMcpServers(
    [
      { name: "relogin", runtimeStatus: "starting", authStatus: "oAuth" },
      { name: "bareTools", runtimeStatus: "connected", authStatus: "oAuth", toolsError: "still broken" },
      { name: "restartedTools", runtimeStatus: "connected", authStatus: "oAuth", toolsError: "stale err" },
      { name: "unauth", runtimeStatus: "connected", authStatus: "oAuth" },
    ],
    before,
  );
  assert.equal(row("relogin")?.state, "connected");
  assert.equal(row("relogin")?.auth, "oauth");
  assert.equal(row("bareTools")?.toolsError, "still broken");
  assert.equal(row("restartedTools")?.state, "connected");
  assert.equal(row("restartedTools")?.toolsError, undefined);
  assert.equal(row("unauth")?.auth, "oauth");
  assert.equal(row("unauth")?.state, "failed");
  assert.equal(row("unauth")?.error, "connection lost");
});

test("a late notification for another turn (abandoned, then the thread resumed) leaves the running turn alone", () => {
  const mapper = new CodexThreadMapper("th");
  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "th", turn: { id: "new" } } });
  const stale = [
    {
      method: "item/started",
      params: { threadId: "th", turnId: "old", item: { type: "commandExecution", id: "x", command: "ls" } },
    },
    { method: "turn/completed", params: { threadId: "th", turn: { id: "old", status: "interrupted" } } },
  ];
  for (const n of stale) assert.deepEqual(mapper.map(n), []);
  assert.equal(mapper.turnId, "new");
});

test("while a turn/start is in flight, a late completion of an older turn is ignored too", () => {
  const mapper = new CodexThreadMapper("th");
  mapper.expectTurn("in-2");
  assert.deepEqual(
    mapper.map({ method: "turn/completed", params: { threadId: "th", turn: { id: "old", status: "interrupted" } } }),
    [],
  );
  const started = mapper.map({ method: "turn/started", params: { threadId: "th", turn: { id: "new" } } });
  assert.deepEqual(started, [{ type: "turn.started", turnId: "new", inputIds: ["in-2"] }]);
});

test("Codex's own sub-agents come through as spawn_agent tool calls", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("input-1");
  const item = {
    type: "collabAgentToolCall",
    id: "c1",
    tool: "spawnAgent",
    status: "inProgress",
    senderThreadId: "t1",
    receiverThreadIds: ["t2"],
    prompt: "Check the tests",
    model: "gpt-6-luna",
    reasoningEffort: "low",
    agentsStates: {},
  };
  const events = [
    ...mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never),
    ...mapper.map({ method: "item/started", params: { threadId: "t1", turnId: "turn-1", item } } as never),
    ...mapper.map({
      method: "item/completed",
      params: { threadId: "t1", turnId: "turn-1", item: { ...item, status: "completed" } },
    } as never),
  ];
  const tools = events.filter((e) => e.type === "tool.started" || e.type === "tool.completed");
  assert.equal(tools.length, 2);
  for (const e of tools) {
    assert.deepEqual("tool" in e && e.tool, {
      kind: "other",
      name: "spawn_agent",
      input: {
        prompt: "Check the tests",
        model: "gpt-6-luna",
        reasoningEffort: "low",
        receiverThreadIds: ["t2"],
        agentsStates: {},
      },
    });
  }
  assert.equal(tools[1]!.type === "tool.completed" && tools[1]!.status, "completed");
});

test("Codex 0.179+ subAgentActivity events map started, interacted, completed, and interrupted lifecycles", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("input-1");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);

  const started = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "call_start_1",
        kind: "started",
        agentThreadId: "sub-1",
        agentPath: "/root/first",
        model: "gpt-6.1-terra",
        reasoningEffort: "medium",
      },
    },
  } as never);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0], {
    type: "tool.completed",
    turnId: "turn-1",
    itemId: "call_start_1",
    status: "completed",
    output: null,
    tool: {
      kind: "other",
      name: "spawn_agent",
      input: {
        prompt: null,
        model: "gpt-6.1-terra",
        reasoningEffort: "medium",
        agentPath: "/root/first",
        receiverThreadIds: ["sub-1"],
        agentsStates: { "sub-1": { status: "running", message: null } },
      },
    },
  });

  const interacted = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "call_follow_1",
        kind: "interacted",
        agentThreadId: "sub-1",
        agentPath: "/root/first",
        model: null,
        reasoningEffort: null,
        completedAtMs: 123456,
      },
    },
  } as never);
  // M1: `interacted` is shared by queued `send_message` and `followup_task`, so it must not fabricate `running`.
  assert.deepEqual(interacted[0], {
    type: "tool.completed",
    turnId: "turn-1",
    itemId: "call_follow_1",
    status: "completed",
    output: null,
    tool: {
      kind: "other",
      name: "collab_interacted",
      input: {
        prompt: null,
        model: null,
        agentPath: "/root/first",
        eventAt: 123456,
        receiverThreadIds: ["sub-1"],
        agentsStates: {},
      },
    },
  });

  // Paired item/started + item/completed on `started` produces matching tool.started & tool.completed events.
  const startedPairBegin = mapper.map({
    method: "item/started",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "call_start_2",
        kind: "started",
        agentThreadId: "sub-2",
        agentPath: "/root/second",
        model: "gpt-6.1-terra",
        reasoningEffort: "low",
      },
    },
  } as never);
  assert.equal(startedPairBegin[0]?.type, "tool.started");
  const startedPairEnd = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "call_start_2",
        kind: "started",
        agentThreadId: "sub-2",
        agentPath: "/root/second",
        model: "gpt-6.1-terra",
        reasoningEffort: "low",
      },
    },
  } as never);
  assert.equal(startedPairEnd[0]?.type === "tool.completed" && startedPairEnd[0].status, "completed");

  const completed = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "subagent-completed-1",
        kind: "completed",
        agentThreadId: "sub-1",
        agentPath: "/root/first",
        model: null,
        reasoningEffort: null,
      },
    },
  } as never);
  assert.deepEqual(completed[0], {
    type: "tool.completed",
    turnId: "turn-1",
    itemId: "subagent-completed-1",
    status: "completed",
    output: null,
    tool: {
      kind: "other",
      name: "collab_completed",
      input: {
        prompt: null,
        model: null,
        agentPath: "/root/first",
        receiverThreadIds: ["sub-1"],
        agentsStates: { "sub-1": { status: "completed", message: null } },
      },
    },
  });

  // M2: After turn-1 completes and turn-2 starts, an async subAgentActivity(completed|interrupted) tagged with turn-1
  // passes through on `item/completed` with its original turnId (while cross-turn `item/started` and normal tools stay blocked).
  mapper.map({
    method: "turn/completed",
    params: { threadId: "t1", turn: { id: "turn-1", status: "completed" } },
  } as never);
  mapper.expectTurn("input-2");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-2" } } } as never);

  const crossTurnStart = mapper.map({
    method: "item/started",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "subagent-int-1",
        kind: "interrupted",
        agentThreadId: "sub-2",
        agentPath: "/root/second",
        model: null,
        reasoningEffort: null,
      },
    },
  } as never);
  assert.deepEqual(crossTurnStart, []);

  const crossTurnCmd = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: { type: "commandExecution", id: "old-cmd", command: "ls", status: "completed", exitCode: 0 },
    },
  } as never);
  assert.deepEqual(crossTurnCmd, []);

  const interrupted = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "subagent-int-1",
        kind: "interrupted",
        agentThreadId: "sub-2",
        agentPath: "/root/second",
        model: null,
        reasoningEffort: null,
        completedAtMs: 999999,
      },
    },
  } as never);
  assert.equal(interrupted[0]?.type === "tool.completed" && interrupted[0].turnId, "turn-1");
  assert.equal(interrupted[0]?.type === "tool.completed" && interrupted[0].status, "interrupted");
  assert.deepEqual(interrupted[0]?.type === "tool.completed" && interrupted[0].tool, {
    kind: "other",
    name: "collab_interrupted",
    input: {
      prompt: null,
      model: null,
      agentPath: "/root/second",
      eventAt: 999999,
      receiverThreadIds: ["sub-2"],
      agentsStates: { "sub-2": { status: "interrupted", message: null } },
    },
  });
});

test("a long Codex agent report keeps its state within the stored input's size", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("input-1");
  const item = {
    type: "collabAgentToolCall",
    id: "w1",
    tool: "wait",
    status: "completed",
    senderThreadId: "t1",
    receiverThreadIds: ["t2"],
    prompt: null,
    model: null,
    reasoningEffort: null,
    agentsStates: { t2: { status: "completed", message: "x".repeat(20_000) } },
  };
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);
  const events = mapper.map({ method: "item/completed", params: { threadId: "t1", turnId: "turn-1", item } } as never);
  const done = events.find((e) => e.type === "tool.completed");
  assert.ok(done && done.type === "tool.completed" && done.tool.kind === "other");
  const input = done.tool.input as { agentsStates: Record<string, { status: string; message: string }> };
  assert.equal(input.agentsStates.t2!.status, "completed");
  assert.ok(JSON.stringify(input).length < 8 * 1024);
});

test("many agents and escaped text: every agent's status is kept and the input stays under the limit", () => {
  const agentsStates = Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [`agent-${i}`, { status: "completed", message: '\\"'.repeat(2000) }]),
  );
  const input = collabInput({ prompt: "\\".repeat(5000), receiverThreadIds: [], agentsStates }) as {
    agentsStates: Record<string, { status: string }>;
  };
  assert.equal(Object.keys(input.agentsStates).length, 9);
  assert.ok(Object.values(input.agentsStates).every((s) => s.status === "completed"));
  assert.ok(JSON.stringify(input).length <= 7 * 1024);
});

test("images: an MCP tool's result images and the file view_image looked at go with the tool", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("input-1");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);
  const completed = (item: object) =>
    mapper
      .map({ method: "item/completed", params: { threadId: "t1", turnId: "turn-1", item } } as never)
      .find((e) => e.type === "tool.completed");
  const shot = completed({
    type: "mcpToolCall",
    id: "m1",
    server: "browser",
    tool: "screenshot",
    status: "completed",
    arguments: {},
    result: {
      content: [
        { type: "text", text: "done" },
        { type: "image", data: "iVBORw0K", mimeType: "image/png" },
      ],
    },
  });
  assert.ok(shot?.type === "tool.completed");
  assert.deepEqual(shot.images, [{ kind: "bytes", base64: "iVBORw0K" }]);
  assert.equal(shot.output, "done");
  const viewed = completed({ type: "imageView", id: "v1", path: "/tmp/shot.png" });
  assert.ok(viewed?.type === "tool.completed");
  assert.deepEqual(viewed.tool, {
    kind: "other",
    name: "view_image",
    input: { path: "/tmp/shot.png" },
    category: "image",
  });
  assert.equal(viewed.status, "completed");
  assert.deepEqual(viewed.images, [{ kind: "file", path: "/tmp/shot.png" }]);
  const made = completed({
    type: "imageGeneration",
    id: "g1",
    status: "completed",
    revisedPrompt: "a cat",
    failure: null,
    savedPath: "/tmp/cat.png",
    generationId: null,
    result: "iVBO",
  });
  assert.ok(made?.type === "tool.completed");
  assert.deepEqual(made.tool, {
    kind: "other",
    name: "image_generation",
    input: { prompt: "a cat" },
    category: "image",
  });
  assert.equal(made.status, "completed");
  assert.deepEqual(
    made.images,
    [{ kind: "file", path: "/tmp/cat.png", base64: "iVBO", role: "deliverable" }],
    "where Codex saved it first",
  );
  const inline = completed({
    type: "imageGeneration",
    id: "g2",
    status: "completed",
    revisedPrompt: null,
    failure: null,
    generationId: null,
    result: "iVBO",
  });
  assert.deepEqual(inline?.type === "tool.completed" && inline.images, [
    { kind: "bytes", base64: "iVBO", role: "deliverable" },
  ]);
  const partial = completed({
    type: "imageGeneration",
    id: "g2-partial",
    status: "incomplete",
    revisedPrompt: null,
    failure: null,
    generationId: null,
    result: "iVBO",
  });
  assert.ok(partial?.type === "tool.completed" && partial.status === "interrupted");
  assert.deepEqual(partial.images, [{ kind: "bytes", base64: "iVBO", role: "capture" }]);
  const failed = completed({
    type: "imageGeneration",
    id: "g3",
    status: "failed",
    revisedPrompt: null,
    failure: { message: "no" },
    generationId: null,
    result: "",
  });
  assert.ok(failed?.type === "tool.completed" && failed.status === "failed" && failed.images === undefined);
});

test("agentMessage preserves commentary and final_answer phases and omits unknown phase", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);
  const done = (id: string, text: string, phase?: unknown) =>
    mapper.map({
      method: "item/completed",
      params: { threadId: "t1", turnId: "turn-1", item: { type: "agentMessage", id, text, phase } },
    } as never)[0];

  const commentary = done("m1", "Checking files…", "commentary");
  assert.deepEqual(commentary, {
    type: "message.completed",
    turnId: "turn-1",
    itemId: "m1",
    text: "Checking files…",
    phase: "commentary",
  });

  const final = done("m2", "All set.", "final_answer");
  assert.deepEqual(final, {
    type: "message.completed",
    turnId: "turn-1",
    itemId: "m2",
    text: "All set.",
    phase: "final",
  });

  const legacy = done("m3", "No phase");
  assert.deepEqual(legacy, { type: "message.completed", turnId: "turn-1", itemId: "m3", text: "No phase" });
  assert.equal("phase" in legacy!, false);
});

test("commandExecution normalizes pure read-only commandActions, degrades mixed/unknown, and promotes lone unknown fallback", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);

  const startCmd = (id: string, item: Record<string, unknown>) => {
    const ev = mapper.map({
      method: "item/started",
      params: { threadId: "t1", turnId: "turn-1", item: { type: "commandExecution", id, cwd: "/repo", ...item } },
    } as never)[0];
    assert.ok(ev?.type === "tool.started" && ev.tool.kind === "command");
    return ev.tool;
  };

  // Pure read-only combo is preserved.
  const readOnly = startCmd("cmd-ro", {
    command: "/bin/zsh -lc 'rg foo src && cat src/a.ts && ls src'",
    commandActions: [
      { type: "read", name: "a.ts", path: "src/a.ts" },
      { type: "listFiles", path: "src" },
      { type: "search", query: "foo", path: "src" },
    ],
  });
  assert.deepEqual(readOnly.actions, [
    { type: "read", name: "a.ts", path: "src/a.ts" },
    { type: "list", path: "src" },
    { type: "search", query: "foo", path: "src" },
  ]);

  // Empty, absent, mixed, pure unknown, unrecognized type, or non-object entries omit the entire actions array
  // and keep a non-empty primary command unchanged.
  for (const [id, commandActions] of [
    ["cmd-empty", []],
    ["cmd-absent", undefined],
    [
      "cmd-mixed",
      [
        { type: "read", path: "src/a.ts" },
        { type: "unknown", command: "echo hi" },
      ],
    ],
    ["cmd-unknown", [{ type: "unknown", command: "echo different" }]],
    [
      "cmd-unrecognized",
      [
        { type: "read", path: "src/a.ts" },
        { type: "write", path: "src/b.ts" },
      ],
    ],
    ["cmd-null-entry", [{ type: "read", path: "src/a.ts" }, null]],
  ] as const) {
    const tool = startCmd(id, {
      command: "pwd",
      ...(commandActions !== undefined ? { commandActions } : {}),
    });
    assert.equal(tool.command, "pwd", id);
    assert.equal("actions" in tool, false, id);
  }

  // Missing/blank/wrapped-empty primary command with a lone unknown action promotes unknown.command and omits actions.
  const promotedItem = startCmd("cmd-promote", {
    command: "   ",
    commandActions: [{ type: "unknown", command: "git status" }],
  });
  assert.equal(promotedItem.command, "git status");
  assert.equal("actions" in promotedItem, false);

  const promotedWrapped = startCmd("cmd-promote-wrapped", {
    command: "/bin/zsh -lc ''",
    commandActions: [{ type: "unknown", command: "git status" }],
  });
  assert.equal(promotedWrapped.command, "git status");
  assert.equal("actions" in promotedWrapped, false);

  const promotedApproval = mapper.request({
    id: 8,
    method: "item/commandExecution/requestApproval",
    params: {
      command: "",
      cwd: "/repo",
      reason: null,
      commandActions: [{ type: "unknown", command: "rm -rf dist" }],
    },
  });
  assert.ok(promotedApproval?.kind === "tool_approval" && promotedApproval.tool.kind === "command");
  assert.equal(promotedApproval.tool.command, "rm -rf dist");
  assert.equal("actions" in promotedApproval.tool, false);

  // Blank/wrapped-empty primary command with empty fallback, mixed [read, unknown], or multiple unknowns does NOT promote.
  for (const [id, command, commandActions] of [
    ["cmd-wrapped-empty-fallback", "sh -c '  '", [{ type: "unknown", command: "/bin/zsh -lc '  '" }]],
    ["cmd-blank-empty-unknown", "", [{ type: "unknown", command: "   " }]],
    [
      "cmd-blank-mixed",
      "",
      [
        { type: "read", path: "src/a.ts" },
        { type: "unknown", command: "rm src/a.ts" },
      ],
    ],
    [
      "cmd-blank-multi",
      "",
      [
        { type: "unknown", command: "echo a" },
        { type: "unknown", command: "echo b" },
      ],
    ],
  ] as const) {
    const tool = startCmd(id, { command, commandActions });
    assert.equal(tool.command, command, id);
    assert.equal("actions" in tool, false, id);
  }

  const approval = mapper.request({
    id: 9,
    method: "item/commandExecution/requestApproval",
    params: {
      command: "cat README.md",
      cwd: "/repo",
      reason: null,
      commandActions: [{ type: "read", path: "README.md" }],
    },
  });
  assert.ok(approval?.kind === "tool_approval" && approval.tool.kind === "command");
  assert.deepEqual(approval.tool.actions, [{ type: "read", name: "README.md", path: "README.md" }]);

  const mixedApproval = mapper.request({
    id: 10,
    method: "item/commandExecution/requestApproval",
    params: {
      command: "cat README.md && rm tmp",
      cwd: "/repo",
      reason: null,
      commandActions: [
        { type: "read", path: "README.md" },
        { type: "unknown", command: "rm tmp" },
      ],
    },
  });
  assert.ok(mixedApproval?.kind === "tool_approval" && mixedApproval.tool.kind === "command");
  assert.equal("actions" in mixedApproval.tool, false);
});

test("agentMessage propagates phase from item/started to message.delta and clears it on completion", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);

  // item/started carries commentary phase -> deltas inherit commentary phase before item/completed arrives.
  assert.deepEqual(
    mapper.map({
      method: "item/started",
      params: {
        threadId: "t1",
        turnId: "turn-1",
        item: { type: "agentMessage", id: "m1", text: "", phase: "commentary" },
      },
    } as never),
    [],
  );
  const delta1 = mapper.map({
    method: "item/agentMessage/delta",
    params: { threadId: "t1", turnId: "turn-1", itemId: "m1", delta: "先查看配置。" },
  } as never)[0];
  assert.deepEqual(delta1, {
    type: "message.delta",
    turnId: "turn-1",
    itemId: "m1",
    text: "先查看配置。",
    phase: "commentary",
  });
  // Even if item/completed omits phase, the remembered phase from item/started is preserved.
  const done1 = mapper.map({
    method: "item/completed",
    params: { threadId: "t1", turnId: "turn-1", item: { type: "agentMessage", id: "m1", text: "先查看配置。" } },
  } as never)[0];
  assert.deepEqual(done1, {
    type: "message.completed",
    turnId: "turn-1",
    itemId: "m1",
    text: "先查看配置。",
    phase: "commentary",
  });

  // item/started with final_answer maps to phase: "final" on deltas.
  mapper.map({
    method: "item/started",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "m2", text: "", phase: "final_answer" },
    },
  } as never);
  const delta2 = mapper.map({
    method: "item/agentMessage/delta",
    params: { threadId: "t1", turnId: "turn-1", itemId: "m2", delta: "已完成。" },
  } as never)[0];
  assert.deepEqual(delta2, {
    type: "message.delta",
    turnId: "turn-1",
    itemId: "m2",
    text: "已完成。",
    phase: "final",
  });
});

test("webSearch maps openPage and findInPage actions to category=web page visits while keeping search as web_search", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);

  const openStarted = mapper.map({
    method: "item/started",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "webSearch",
        id: "ws-open",
        query: "",
        action: { type: "openPage", url: "https://docs.example.com/guide" },
      },
    },
  } as never)[0];
  assert.deepEqual(openStarted, {
    type: "tool.started",
    turnId: "turn-1",
    itemId: "ws-open",
    tool: { kind: "other", name: "open_page", input: { url: "https://docs.example.com/guide" }, category: "web" },
  });

  const findStarted = mapper.map({
    method: "item/started",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "webSearch",
        id: "ws-find",
        query: "",
        action: { type: "findInPage", url: "https://docs.example.com/guide", pattern: "hook" },
      },
    },
  } as never)[0];
  assert.deepEqual(findStarted, {
    type: "tool.started",
    turnId: "turn-1",
    itemId: "ws-find",
    tool: {
      kind: "other",
      name: "find_in_page",
      input: { url: "https://docs.example.com/guide", pattern: "hook" },
      category: "web",
    },
  });

  const searchStarted = mapper.map({
    method: "item/started",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "webSearch",
        id: "ws-search",
        query: "nsh list",
        action: { type: "search", query: "nsh list", queries: ["nsh list"] },
      },
    },
  } as never)[0];
  assert.deepEqual(searchStarted, {
    type: "tool.started",
    turnId: "turn-1",
    itemId: "ws-search",
    tool: { kind: "web_search", query: "nsh list" },
  });

  // Codex `WebSearchItem` carries no wire `status` field: item/completed must map to "completed", never "failed".
  const openCompleted = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "webSearch",
        id: "ws-open",
        query: "",
        action: { type: "openPage", url: "https://docs.example.com/guide" },
        results: null,
      },
    },
  } as never)[0];
  assert.deepEqual(openCompleted, {
    type: "tool.completed",
    turnId: "turn-1",
    itemId: "ws-open",
    tool: { kind: "other", name: "open_page", input: { url: "https://docs.example.com/guide" }, category: "web" },
    status: "completed",
    output: null,
  });

  const findCompleted = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "webSearch",
        id: "ws-find",
        query: "",
        action: { type: "findInPage", url: "https://docs.example.com/guide", pattern: "hook" },
        results: null,
      },
    },
  } as never)[0];
  assert.deepEqual(findCompleted, {
    type: "tool.completed",
    turnId: "turn-1",
    itemId: "ws-find",
    tool: {
      kind: "other",
      name: "find_in_page",
      input: { url: "https://docs.example.com/guide", pattern: "hook" },
      category: "web",
    },
    status: "completed",
    output: null,
  });

  const searchCompleted = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "webSearch",
        id: "ws-search",
        query: "nsh list",
        action: { type: "search", query: "nsh list", queries: ["nsh list"] },
        results: null,
      },
    },
  } as never)[0];
  assert.deepEqual(searchCompleted, {
    type: "tool.completed",
    turnId: "turn-1",
    itemId: "ws-search",
    tool: { kind: "web_search", query: "nsh list" },
    status: "completed",
    output: null,
  });
});

test("turn/plan/updated maps checklist steps, supports explicit clear, drops malformed/stale frames, and ignores plan items", () => {
  const logs: unknown[][] = [];
  const mapper = new CodexThreadMapper("t1", null, (...parts) => logs.push(parts));

  // No active turn -> ignored.
  assert.deepEqual(
    mapper.map({
      method: "turn/plan/updated",
      params: { threadId: "t1", turnId: "turn-1", explanation: null, plan: [{ step: "A", status: "pending" }] },
    } as never),
    [],
  );

  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);

  // Valid update with explanation and all 3 Codex statuses.
  assert.deepEqual(
    mapper.map({
      method: "turn/plan/updated",
      params: {
        threadId: "t1",
        turnId: "turn-1",
        explanation: "  调整顺序  ",
        plan: [
          { step: " 读代码 ", status: "completed" },
          { step: "改逻辑", status: "inProgress" },
          { step: "跑测试", status: "pending" },
        ],
      },
    } as never),
    [
      {
        type: "checklist.updated",
        turnId: "turn-1",
        explanation: "调整顺序",
        steps: [
          { title: "读代码", status: "completed" },
          { title: "改逻辑", status: "in_progress" },
          { title: "跑测试", status: "pending" },
        ],
      },
    ],
  );

  // Explicit empty array clears checklist and normalizes explanation to null.
  assert.deepEqual(
    mapper.map({
      method: "turn/plan/updated",
      params: { threadId: "t1", turnId: "turn-1", explanation: "   ", plan: [] },
    } as never),
    [{ type: "checklist.updated", turnId: "turn-1", explanation: null, steps: [] }],
  );

  // Mismatched or missing turnId -> ignored.
  assert.deepEqual(
    mapper.map({
      method: "turn/plan/updated",
      params: { threadId: "t1", turnId: "turn-old", explanation: null, plan: [{ step: "X", status: "pending" }] },
    } as never),
    [],
  );
  assert.deepEqual(
    mapper.map({
      method: "turn/plan/updated",
      params: { threadId: "t1", explanation: null, plan: [{ step: "X", status: "pending" }] },
    } as never),
    [],
  );

  // Malformed frames (non-array, blank step, unknown status, >64 steps, >512 title, >2048 explanation) drop and log.
  const badFrames = [
    { plan: "not-array", explanation: null },
    { plan: [{ step: "   ", status: "pending" }], explanation: null },
    { plan: [{ step: "ok", status: "done" }], explanation: null },
    { plan: Array.from({ length: 65 }, (_, i) => ({ step: `s${i}`, status: "pending" })), explanation: null },
    { plan: [{ step: "a".repeat(513), status: "pending" }], explanation: null },
    { plan: [{ step: "ok", status: "pending" }], explanation: "e".repeat(2049) },
  ];
  for (const bad of badFrames) {
    const before = logs.length;
    assert.deepEqual(
      mapper.map({ method: "turn/plan/updated", params: { threadId: "t1", turnId: "turn-1", ...bad } } as never),
      [],
    );
    assert.equal(logs.length, before + 1);
  }

  // `item/plan/delta` and `ThreadItem { type: "plan" }` remain decoupled and emit nothing.
  assert.deepEqual(
    mapper.map({
      method: "item/plan/delta",
      params: { threadId: "t1", turnId: "turn-1", itemId: "p1", delta: "# Plan" },
    } as never),
    [],
  );
  assert.deepEqual(
    mapper.map({
      method: "item/completed",
      params: { threadId: "t1", turnId: "turn-1", item: { type: "plan", id: "p1", text: "# Plan" } },
    } as never),
    [],
  );
});

test("out-of-turn async subAgentActivity completion bypasses active turn #openTools state even on colliding itemId", () => {
  const mapper = new CodexThreadMapper("t1", null);
  mapper.expectTurn("in-2");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-2" } } } as never);
  // Active turn opens a tool with id "shared-id"
  mapper.map({
    method: "item/started",
    params: {
      threadId: "t1",
      turnId: "turn-2",
      item: { type: "commandExecution", id: "shared-id", command: "sleep 10", cwd: "/repo" },
    },
  } as never);
  // Old turn-1 emits an async subAgentActivity terminal with the same itemId
  const late = mapper.map({
    method: "item/completed",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "shared-id",
        kind: "completed",
        agentThreadId: "sub-1",
        agentPath: "/root/first",
        status: "completed",
        completedAtMs: 5000,
      },
    },
  } as never);
  assert.equal(late.length, 1);
  assert.equal(late[0]?.type, "tool.completed");
  if (late[0]?.type === "tool.completed") assert.equal(late[0].turnId, "turn-1");

  // Interrupting turn-2 must STILL flush tool.completed(interrupted) for turn-2's open command
  const ended = mapper.map({
    method: "turn/completed",
    params: { threadId: "t1", turn: { id: "turn-2", status: "interrupted" } },
  } as never);
  assert.ok(
    ended.some((e) => e.type === "tool.completed" && e.itemId === "shared-id" && e.status === "interrupted"),
    "active turn open tool must not be evicted by out-of-turn subAgentActivity completion",
  );
});

test("a unified exec launch that outlives a completed turn is not an interruption", () => {
  const mapper = new CodexThreadMapper("thread");
  const { events } = replay(
    [
      { method: "turn/started", params: { turn: { id: "turn" } } },
      {
        method: "item/started",
        params: {
          turnId: "turn",
          item: {
            type: "commandExecution",
            id: "cmd",
            source: "unifiedExecStartup",
            processId: "123",
            command: "node server.js",
          },
        },
      },
      { method: "turn/completed", params: { turn: { id: "turn", status: "completed" } } },
    ],
    mapper,
  );
  assert.ok(events.some((e) => e.type === "tool.completed" && e.itemId === "cmd" && e.status === "completed"));
});

test("Codex contextCompaction maps started/completed, never synthesizes completion on turn/completed, and drops late out-of-turn frames", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);

  assert.deepEqual(
    mapper.map({
      method: "item/started",
      params: { threadId: "t1", turnId: "turn-1", item: { type: "contextCompaction", id: "cmp-1" } },
    } as never),
    [{ type: "compaction.started", turnId: "turn-1", itemId: "cmp-1" }],
  );
  assert.deepEqual(
    mapper.map({
      method: "item/completed",
      params: { threadId: "t1", turnId: "turn-1", item: { type: "contextCompaction", id: "cmp-1" } },
    } as never),
    [{ type: "compaction.completed", turnId: "turn-1", itemId: "cmp-1" }],
  );

  // Unfinished second compaction when turn ends: mapper MUST NOT fabricate compaction.completed; closeTurn owns finalization.
  assert.deepEqual(
    mapper.map({
      method: "item/started",
      params: { threadId: "t1", turnId: "turn-1", item: { type: "contextCompaction", id: "cmp-2" } },
    } as never),
    [{ type: "compaction.started", turnId: "turn-1", itemId: "cmp-2" }],
  );
  const turnEnd = mapper.map({
    method: "turn/completed",
    params: { threadId: "t1", turn: { id: "turn-1", status: "failed", error: { message: "boom" } } },
  } as never);
  assert.deepEqual(turnEnd, [
    { type: "turn.completed", turnId: "turn-1", status: "failed", error: "boom", usage: null },
  ]);

  // Late contextCompaction notification from an older turn while a newer turn runs is ignored.
  mapper.expectTurn("in-2");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-2" } } } as never);
  assert.deepEqual(
    mapper.map({
      method: "item/completed",
      params: { threadId: "t1", turnId: "turn-1", item: { type: "contextCompaction", id: "cmp-2" } },
    } as never),
    [],
  );
});

test("CODEX_TOOL_CODECS contract: every registered Codex tool variant covers item/started and item/completed", () => {
  type VariantSample<K extends CodexToolItemType> = {
    started: Extract<CodexToolItem, { type: K }>;
    completed: Extract<CodexToolItem, { type: K }>;
    expectedToolKind: "command" | "file_change" | "mcp" | "web_search" | "other";
    assertCompleted?: (event: Extract<HarnessEvent, { type: "tool.completed" }>) => void;
    abnormal?: Array<{
      label: string;
      item: Extract<CodexToolItem, { type: K }>;
      expectedStatus: "failed" | "declined" | "interrupted";
    }>;
  };

  // Exhaustive by type AND verified at runtime against Object.keys(CODEX_TOOL_CODECS).
  const samples: { [K in CodexToolItemType]: VariantSample<K> } = {
    commandExecution: {
      started: { type: "commandExecution", id: "c-1", command: "echo ok", cwd: "/repo", status: "inProgress" },
      completed: {
        type: "commandExecution",
        id: "c-1",
        command: "echo ok",
        cwd: "/repo",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "ok\n",
      },
      expectedToolKind: "command",
      assertCompleted(event) {
        assert.equal(event.output, "ok\n");
      },
      abnormal: [
        {
          label: "non-zero exitCode on completed",
          item: {
            type: "commandExecution",
            id: "c-2",
            command: "false",
            cwd: "/repo",
            status: "completed",
            exitCode: 1,
          },
          expectedStatus: "failed",
        },
        {
          label: "explicit failed",
          item: { type: "commandExecution", id: "c-3", command: "bad", cwd: "/repo", status: "failed" },
          expectedStatus: "failed",
        },
        {
          label: "declined",
          item: { type: "commandExecution", id: "c-4", command: "rm", cwd: "/repo", status: "declined" },
          expectedStatus: "declined",
        },
        {
          label: "inProgress on completion stays interrupted even with non-zero exitCode",
          item: {
            type: "commandExecution",
            id: "c-5",
            command: "sleep 30",
            cwd: "/repo",
            status: "inProgress",
            exitCode: 130,
          },
          expectedStatus: "interrupted",
        },
      ],
    },
    fileChange: {
      started: {
        type: "fileChange",
        id: "f-1",
        changes: [{ path: "a.ts", kind: { type: "update" } }],
        status: "inProgress",
      },
      completed: {
        type: "fileChange",
        id: "f-1",
        changes: [{ path: "a.ts", kind: { type: "update" } }],
        status: "completed",
      },
      expectedToolKind: "file_change",
      assertCompleted(event) {
        assert.deepEqual(event.tool, { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] });
      },
      abnormal: [
        {
          label: "failed patch",
          item: {
            type: "fileChange",
            id: "f-2",
            changes: [{ path: "a.ts", kind: { type: "update" } }],
            status: "failed",
          },
          expectedStatus: "failed",
        },
        {
          label: "declined patch",
          item: {
            type: "fileChange",
            id: "f-3",
            changes: [{ path: "a.ts", kind: { type: "update" } }],
            status: "declined",
          },
          expectedStatus: "declined",
        },
      ],
    },
    mcpToolCall: {
      started: { type: "mcpToolCall", id: "m-1", server: "suco", tool: "ping", status: "inProgress", arguments: {} },
      completed: {
        type: "mcpToolCall",
        id: "m-1",
        server: "suco",
        tool: "ping",
        status: "completed",
        arguments: {},
        result: { content: [{ type: "text", text: "pong" }] },
      },
      expectedToolKind: "mcp",
      assertCompleted(event) {
        assert.equal(event.output, "pong");
      },
      abnormal: [
        {
          label: "failed MCP call with error",
          item: {
            type: "mcpToolCall",
            id: "m-2",
            server: "suco",
            tool: "ping",
            status: "failed",
            arguments: {},
            error: { message: "boom" },
          },
          expectedStatus: "failed",
        },
        {
          label: "failed MCP call with tool-level result and null error",
          item: {
            type: "mcpToolCall",
            id: "m-3",
            server: "suco",
            tool: "ping",
            status: "failed",
            arguments: {},
            error: null,
            result: { content: [{ type: "text", text: "tool rejected" }] },
          },
          expectedStatus: "failed",
        },
      ],
    },
    webSearch: {
      // Standalone web search starts with empty query/action and enriches them on item/completed.
      started: {
        type: "webSearch",
        id: "w-1",
        query: "",
        action: null,
        results: null,
      },
      completed: {
        type: "webSearch",
        id: "w-1",
        query: "openui",
        action: { type: "openPage", url: "https://www.openui.com" },
        results: null,
      },
      expectedToolKind: "web_search",
      assertCompleted(event) {
        assert.deepEqual(event.tool, {
          kind: "other",
          name: "open_page",
          input: { url: "https://www.openui.com" },
          category: "web",
        });
        assert.equal(event.output, null);
      },
    },
    imageView: {
      started: { type: "imageView", id: "iv-1", path: "/tmp/a.png" },
      completed: { type: "imageView", id: "iv-1", path: "/tmp/a.png" },
      expectedToolKind: "other",
      assertCompleted(event) {
        assert.deepEqual(event.images, [{ kind: "file", path: "/tmp/a.png" }]);
      },
    },
    imageGeneration: {
      started: {
        type: "imageGeneration",
        id: "ig-1",
        status: "in_progress",
        revisedPrompt: "cat",
        failure: null,
        result: "",
      },
      completed: {
        type: "imageGeneration",
        id: "ig-1",
        status: "completed",
        revisedPrompt: "cat",
        failure: null,
        result: "iVBO",
      },
      expectedToolKind: "other",
      assertCompleted(event) {
        assert.deepEqual(event.images, [{ kind: "bytes", base64: "iVBO", role: "deliverable" }]);
      },
      abnormal: [
        {
          label: "failure payload",
          item: {
            type: "imageGeneration",
            id: "ig-2",
            status: "completed",
            revisedPrompt: null,
            failure: { type: "usageLimitExceeded", retryAfterSeconds: 60 },
            result: "",
          },
          expectedStatus: "failed",
        },
        {
          label: "failed status without failure object",
          item: {
            type: "imageGeneration",
            id: "ig-3",
            status: "failed",
            revisedPrompt: null,
            failure: null,
            result: "",
          },
          expectedStatus: "failed",
        },
        {
          label: "incomplete status",
          item: {
            type: "imageGeneration",
            id: "ig-4",
            status: "incomplete",
            revisedPrompt: null,
            failure: null,
            result: "",
          },
          expectedStatus: "interrupted",
        },
      ],
    },
    collabAgentToolCall: {
      started: {
        type: "collabAgentToolCall",
        id: "ca-1",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["sub-1"],
        prompt: "hi",
        agentsStates: {},
      },
      completed: {
        type: "collabAgentToolCall",
        id: "ca-1",
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: ["sub-1"],
        prompt: "hi",
        agentsStates: {},
      },
      expectedToolKind: "other",
      abnormal: [
        {
          label: "failed collab",
          item: {
            type: "collabAgentToolCall",
            id: "ca-2",
            tool: "spawnAgent",
            status: "failed",
            receiverThreadIds: [],
            agentsStates: {},
          },
          expectedStatus: "failed",
        },
        {
          label: "interrupted collab",
          item: {
            type: "collabAgentToolCall",
            id: "ca-3",
            tool: "wait",
            status: "interrupted",
            receiverThreadIds: ["sub-1"],
            agentsStates: {},
          },
          expectedStatus: "interrupted",
        },
      ],
    },
    subAgentActivity: {
      started: {
        type: "subAgentActivity",
        id: "sa-1",
        kind: "started",
        agentThreadId: "sub-1",
        agentPath: "/root/a",
        model: "gpt-6.3-astra",
        reasoningEffort: "high",
      },
      completed: {
        type: "subAgentActivity",
        id: "sa-1",
        kind: "completed",
        agentThreadId: "sub-1",
        agentPath: "/root/a",
        model: null,
        reasoningEffort: null,
      },
      expectedToolKind: "other",
      abnormal: [
        {
          label: "interrupted subAgentActivity",
          item: {
            type: "subAgentActivity",
            id: "sa-2",
            kind: "interrupted",
            agentThreadId: "sub-1",
            agentPath: "/root/a",
          },
          expectedStatus: "interrupted",
        },
      ],
    },
  };

  assert.deepEqual(Object.keys(samples).toSorted(), Object.keys(CODEX_TOOL_CODECS).toSorted());

  const logs: unknown[][] = [];
  const mapper = new CodexThreadMapper("t-contract", null, (...parts) => logs.push(parts));
  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "t-contract", turn: { id: "turn-1" } } } as never);

  for (const type of Object.keys(CODEX_TOOL_CODECS) as CodexToolItemType[]) {
    const sample = samples[type];
    const startEvents = mapper.map({
      method: "item/started",
      params: { threadId: "t-contract", turnId: "turn-1", item: sample.started },
    } as never);
    assert.equal(startEvents.length, 1, `${type} item/started should emit 1 event`);
    assert.equal(startEvents[0]?.type, "tool.started", `${type} item/started should emit tool.started`);
    if (startEvents[0]?.type === "tool.started") {
      assert.equal(startEvents[0].tool.kind, sample.expectedToolKind, `${type} started tool kind`);
    }

    const doneEvents = mapper.map({
      method: "item/completed",
      params: { threadId: "t-contract", turnId: "turn-1", item: sample.completed },
    } as never);
    assert.equal(doneEvents.length, 1, `${type} item/completed should emit 1 event`);
    assert.equal(doneEvents[0]?.type, "tool.completed", `${type} item/completed should emit tool.completed`);
    if (doneEvents[0]?.type === "tool.completed") {
      assert.equal(doneEvents[0].status, "completed", `${type} normal completion must map to completed`);
      sample.assertCompleted?.(doneEvents[0]);
    }

    for (const ab of sample.abnormal ?? []) {
      const abEvents = mapper.map({
        method: "item/completed",
        params: { threadId: "t-contract", turnId: "turn-1", item: ab.item },
      } as never);
      assert.equal(abEvents.length, 1, `${type} (${ab.label}) should emit 1 event`);
      assert.equal(
        abEvents[0]?.type === "tool.completed" && abEvents[0].status,
        ab.expectedStatus,
        `${type} (${ab.label}) status`,
      );
    }
  }
  assert.equal(logs.length, 0, "valid Codex tool completions should not log unexpected-status warnings");

  // Completing the turn after all tools settled must not synthesize duplicate tool.completed events.
  const turnEnd = mapper.map({
    method: "turn/completed",
    params: { threadId: "t-contract", turn: { id: "turn-1", status: "completed" } },
  } as never);
  assert.deepEqual(
    turnEnd.filter((e) => e.type === "tool.completed"),
    [],
  );
});

test("unexpected wire status logs a diagnostic warning without turning unknown status into success or fabricated failure", () => {
  const logs: string[] = [];
  const mapper = new CodexThreadMapper("t-drift", null, (...parts) => logs.push(parts.map(String).join(" ")));
  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "t-drift", turn: { id: "turn-1" } } } as never);

  const complete = (item: Record<string, unknown>) =>
    mapper.map({ method: "item/completed", params: { threadId: "t-drift", turnId: "turn-1", item } } as never)[0];

  // Legacy/extended commandExecution interrupted status with SIGINT exitCode stays interrupted.
  const interruptedCmd = complete({
    type: "commandExecution",
    id: "c-int",
    command: "sleep 30",
    cwd: "/repo",
    status: "interrupted",
    exitCode: 130,
  });
  assert.equal(interruptedCmd?.type === "tool.completed" && interruptedCmd.status, "interrupted");

  // Unknown future status without explicit failure signal -> interrupted + logged warning (never silent completed).
  const driftedFile = complete({
    type: "fileChange",
    id: "f-drift",
    changes: [{ path: "a.ts", kind: { type: "update" } }],
    status: "futureUnknownStatus",
  });
  assert.equal(driftedFile?.type === "tool.completed" && driftedFile.status, "interrupted");

  // Unknown command status WITH non-zero exitCode preserves failure.
  const driftedCmdFail = complete({
    type: "commandExecution",
    id: "c-drift-fail",
    command: "exit 2",
    cwd: "/repo",
    status: "futureUnknownStatus",
    exitCode: 2,
  });
  assert.equal(driftedCmdFail?.type === "tool.completed" && driftedCmdFail.status, "failed");

  // Unknown MCP status WITH error payload preserves failure; without error payload -> interrupted.
  const driftedMcpErr = complete({
    type: "mcpToolCall",
    id: "m-drift-err",
    server: "suco",
    tool: "x",
    status: "futureUnknownStatus",
    error: { message: "bad" },
  });
  assert.equal(driftedMcpErr?.type === "tool.completed" && driftedMcpErr.status, "failed");

  const driftedMcpNoErr = complete({
    type: "mcpToolCall",
    id: "m-drift-ok",
    server: "suco",
    tool: "x",
    status: "futureUnknownStatus",
  });
  assert.equal(driftedMcpNoErr?.type === "tool.completed" && driftedMcpNoErr.status, "interrupted");

  // Unknown or missing imageGeneration status without failure -> interrupted + warning (never silent completed).
  const driftedImgCancelled = complete({
    type: "imageGeneration",
    id: "ig-drift-1",
    status: "cancelled",
    revisedPrompt: null,
    failure: null,
    result: "",
  });
  assert.equal(driftedImgCancelled?.type === "tool.completed" && driftedImgCancelled.status, "interrupted");

  const driftedImgMissing = complete({
    type: "imageGeneration",
    id: "ig-drift-2",
    revisedPrompt: null,
    failure: null,
    result: "",
  });
  assert.equal(driftedImgMissing?.type === "tool.completed" && driftedImgMissing.status, "interrupted");

  // Unknown subAgentActivity kind -> interrupted + warning.
  const driftedSub = complete({
    type: "subAgentActivity",
    id: "sa-drift",
    kind: "futureKind",
    agentThreadId: "sub-1",
    agentPath: "/root/x",
  });
  assert.equal(driftedSub?.type === "tool.completed" && driftedSub.status, "interrupted");

  assert.equal(logs.length, 7);
  assert.ok(logs.every((line) => line.includes("codex thread t-drift: unexpected")));

  // Partial item/completed missing `type` reuses the open tool's codec and streamed output.
  mapper.map({
    method: "item/started",
    params: {
      threadId: "t-drift",
      turnId: "turn-1",
      item: { type: "commandExecution", id: "c-open", command: "echo hi", cwd: "/repo" },
    },
  } as never);
  mapper.map({
    method: "item/commandExecution/outputDelta",
    params: { threadId: "t-drift", turnId: "turn-1", itemId: "c-open", delta: "hi\n" },
  } as never);
  const partialDone = complete({ id: "c-open", status: "completed", exitCode: 0 });
  assert.deepEqual(partialDone, {
    type: "tool.completed",
    turnId: "turn-1",
    itemId: "c-open",
    tool: { kind: "command", command: "echo hi", cwd: "/repo" },
    status: "completed",
    output: "hi\n",
  });

  // Explicit unrecognized `type` colliding with an open webSearch ID must NOT borrow webSearch's completed codec.
  mapper.map({
    method: "item/started",
    params: {
      threadId: "t-drift",
      turnId: "turn-1",
      item: { type: "webSearch", id: "w-collide", query: "", action: null, results: null },
    },
  } as never);
  const collided = complete({ type: "futureTool", id: "w-collide", status: "failed" });
  assert.equal(collided, undefined);
  assert.equal(logs.length, 8);
  assert.match(logs.at(-1)!, /unrecognized type "futureTool" for open webSearch item/);

  // Because the unrecognized completion was ignored, ending the turn closes the still-open webSearch as interrupted.
  const turnEnd = mapper.map({
    method: "turn/completed",
    params: { threadId: "t-drift", turn: { id: "turn-1", status: "completed" } },
  } as never);
  assert.ok(
    turnEnd.some((e) => e.type === "tool.completed" && e.itemId === "w-collide" && e.status === "interrupted"),
    "unrecognized item/completed must not falsely complete or evict the open webSearch item",
  );
});

test("Codex turn/completed classifies direct network variants and matched retry->other SSE drops", () => {
  const mapper = new CodexThreadMapper("t-net");
  const start = (id: string) => mapper.map({ method: "turn/started", params: { threadId: "t-net", turn: { id } } });
  const err = (turnId: string, willRetry: boolean, error: Record<string, unknown>) =>
    mapper.map({ method: "error", params: { threadId: "t-net", turnId, willRetry, error } });
  const finish = (id: string, status: string, error: Record<string, unknown> | null) => {
    const ev = mapper
      .map({ method: "turn/completed", params: { threadId: "t-net", turn: { id, status, error } } })
      .find((e) => e.type === "turn.completed");
    assert.ok(ev?.type === "turn.completed");
    return ev;
  };
  const sseDetail = "stream disconnected before completion: stream closed before response.completed";
  const netRetry = {
    message: "Reconnecting... 1/1",
    codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
    additionalDetails: sseDetail,
  };

  // Direct schema network object variant with null httpStatusCode.
  start("t1");
  const direct = finish("t1", "failed", {
    message: "error sending request",
    codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } },
  });
  assert.deepEqual(parseHostTurnError(direct.error), {
    code: HOST_TURN_ERROR_CODES.network,
    detail: "error sending request",
  });

  // Real codex 0.180.0 loopback SSE drop: willRetry network -> willRetry:false "other" -> turn/completed "other".
  start("t2");
  assert.deepEqual(err("t2", true, netRetry), []);
  assert.deepEqual(err("t2", false, { message: sseDetail, codexErrorInfo: "other", additionalDetails: null }), []);
  const sse = finish("t2", "failed", { message: sseDetail, codexErrorInfo: "other", additionalDetails: null });
  assert.deepEqual(parseHostTurnError(sse.error), { code: HOST_TURN_ERROR_CODES.network, detail: sseDetail });

  // Non-network retry (502) overwrites prior network retry; mismatched "other" / 502 / 429 stay raw.
  start("t3");
  err("t3", true, netRetry);
  err("t3", true, {
    codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 502 } },
    additionalDetails: "502",
  });
  assert.equal(finish("t3", "failed", { message: sseDetail, codexErrorInfo: "other" }).error, sseDetail);
  start("t3b");
  err("t3b", true, netRetry);
  assert.equal(
    finish("t3b", "failed", { message: "unrelated failure", codexErrorInfo: "other" }).error,
    "unrelated failure",
  );
  const http502 = { message: "502", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } };
  start("t4");
  assert.equal(finish("t4", "failed", http502).error, "502");
  const http429 = { message: "429", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } };
  start("t5");
  assert.equal(finish("t5", "failed", http429).error, "429");

  // Completed/interrupted never classify and clear state; wrong-turn error cannot attach to active turn.
  start("t6");
  err("t6", true, netRetry);
  assert.equal(finish("t6", "completed", null).error, null);
  start("t7");
  err("t6", true, netRetry);
  assert.equal(finish("t7", "failed", { message: sseDetail, codexErrorInfo: "other" }).error, sseDetail);
  start("t8");
  err("t8", true, netRetry);
  const stopped = { message: "stopped", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } } };
  assert.equal(finish("t8", "interrupted", stopped).error, "stopped");
});
