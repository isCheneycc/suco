import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { HarnessEvent } from "../contract.ts";
import { CodexThreadMapper, collabInput } from "./mapping.ts";
import type { Notification, ServerRequest } from "./protocol.ts";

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

test("MCP startup status becomes a server list", () => {
  const mapper = new CodexThreadMapper("t");
  mapper.map({ method: "mcpServer/startupStatus/updated", params: { threadId: "t", name: "a", status: "starting" } });
  const [event] = mapper.map({
    method: "mcpServer/startupStatus/updated",
    params: { threadId: "t", name: "a", status: "failed", error: "spawn ENOENT" },
  });
  assert.ok(event?.type === "mcp.updated");
  assert.deepEqual(event.servers, [
    { name: "a", state: "failed", error: "spawn ENOENT", source: null, toolCount: null },
  ]);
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
  assert.deepEqual(made.images, [{ kind: "file", path: "/tmp/cat.png", base64: "iVBO" }], "where Codex saved it first");
  const inline = completed({
    type: "imageGeneration",
    id: "g2",
    status: "completed",
    revisedPrompt: null,
    failure: null,
    generationId: null,
    result: "iVBO",
  });
  assert.deepEqual(inline?.type === "tool.completed" && inline.images, [{ kind: "bytes", base64: "iVBO" }]);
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

test("commandExecution normalizes commandActions and omits empty or absent arrays", () => {
  const mapper = new CodexThreadMapper("t1");
  mapper.expectTurn("in-1");
  mapper.map({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn-1" } } } as never);

  const started = mapper.map({
    method: "item/started",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: {
        type: "commandExecution",
        id: "cmd-1",
        command: "/bin/zsh -lc 'rg foo src && cat src/a.ts && ls src'",
        cwd: "/repo",
        commandActions: [
          { type: "read", name: "a.ts", path: "src/a.ts" },
          { type: "listFiles", path: "src" },
          { type: "search", query: "foo", path: "src" },
          { type: "unknown", command: "echo hi" },
        ],
      },
    },
  } as never)[0];

  assert.ok(started?.type === "tool.started" && started.tool.kind === "command");
  assert.deepEqual(started.tool.actions, [
    { type: "read", name: "a.ts", path: "src/a.ts" },
    { type: "list", path: "src" },
    { type: "search", query: "foo", path: "src" },
    { type: "unknown", command: "echo hi" },
  ]);

  const empty = mapper.map({
    method: "item/started",
    params: {
      threadId: "t1",
      turnId: "turn-1",
      item: { type: "commandExecution", id: "cmd-2", command: "pwd", cwd: "/repo", commandActions: [] },
    },
  } as never)[0];
  assert.ok(empty?.type === "tool.started" && empty.tool.kind === "command");
  assert.equal("actions" in empty.tool, false);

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
