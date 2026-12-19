import assert from "node:assert/strict";
import { test } from "node:test";
import { TOOL_IMAGES_MAX } from "@suco/protocol";
import type { HarnessEvent } from "../contract.ts";
import { claudeTool, ClaudeSessionMapper, readsAttachedFile } from "./mapping.ts";

// Observed SDK message shapes (only the fields the mapper reads).
const stream = (event: object) => ({ type: "stream_event", parent_tool_use_id: null, event });
const assistant = (id: string, content: object[]) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { id, content },
});
const toolResult = (toolUseId: string, content: string, isError = false) => ({
  type: "user",
  parent_tool_use_id: null,
  message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }] },
});
const result = (subtype: string, extra: object = {}) => ({
  type: "result",
  subtype,
  is_error: subtype !== "success",
  usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 7 },
  modelUsage: { "claude-haiku-5-5": { contextWindow: 600000 } },
  ...extra,
});

let turns = 0;
const newMapper = () => new ClaudeSessionMapper(() => `auto-${++turns}`);
const run = (mapper: ClaudeSessionMapper, messages: object[]) => messages.flatMap((m) => mapper.map(m));

test("a turn: streamed text matches the completed block id; a tool call opens and closes", () => {
  const mapper = newMapper();
  const events: HarnessEvent[] = [
    ...mapper.startTurn("t1", "in-1"),
    ...run(mapper, [
      stream({ type: "message_start", message: { id: "msg_1" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Run" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ning" } }),
      // The SDK may deliver each block as its own assistant message with the same id.
      assistant("msg_1", [{ type: "text", text: "Running" }]),
      assistant("msg_1", [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }]),
      toolResult("toolu_1", "a.txt"),
      result("success"),
    ]),
  ];
  assert.deepEqual(
    events.map((e) => e.type),
    [
      "turn.started",
      "message.delta",
      "message.delta",
      "message.completed",
      "tool.started",
      "tool.completed",
      "turn.completed",
    ],
  );
  const delta = events[1]!;
  const completed = events[3]!;
  assert.ok(delta.type === "message.delta" && completed.type === "message.completed");
  assert.equal(delta.itemId, completed.itemId);
  const tool = events[5]!;
  assert.ok(tool.type === "tool.completed");
  assert.deepEqual(tool.tool, {
    kind: "command",
    command: "ls",
    cwd: null,
    actions: [{ type: "list", path: null }],
  });
  assert.equal(tool.status, "completed");
  assert.equal(tool.output, "a.txt");
  const done = events[6]!;
  assert.ok(done.type === "turn.completed");
  assert.equal(done.status, "completed");
  assert.deepEqual(done.usage, {
    inputTokens: 15,
    cachedInputTokens: 100,
    outputTokens: 7,
    contextTokens: null,
    contextWindow: 600000,
  });
  assert.equal(mapper.turnId, null);
});

test("a declined tool is declined, not failed; an interrupted turn closes what is still open", () => {
  const mapper = newMapper();
  mapper.startTurn("t1", "in-1");
  mapper.markDeclined("toolu_d");
  const declined = run(mapper, [
    assistant("m", [{ type: "tool_use", id: "toolu_d", name: "Write", input: { file_path: "/x/f.txt" } }]),
    toolResult("toolu_d", "The user declined this action in Suco.", true),
  ]).at(-1)!;
  assert.ok(declined.type === "tool.completed" && declined.status === "declined");
  assert.deepEqual(declined.tool, { kind: "file_change", changes: [{ path: "/x/f.txt", change: "modify" }] });

  run(mapper, [assistant("m2", [{ type: "tool_use", id: "toolu_s", name: "Bash", input: { command: "sleep 30" } }])]);
  mapper.markInterrupting();
  const end = run(mapper, [result("error_during_execution", { terminal_reason: "aborted_tools" })]);
  assert.deepEqual(
    end.map((e) =>
      e.type === "tool.completed" ? `tool ${e.status}` : e.type === "turn.completed" ? `turn ${e.status}` : e.type,
    ),
    ["tool interrupted", "turn interrupted"],
  );
  const turn = end.at(-1)!;
  assert.ok(turn.type === "turn.completed" && turn.error === null);
});

test("an error result without an interrupt is a failure with the error text", () => {
  const mapper = newMapper();
  mapper.startTurn("t1", "in-1");
  const [done] = run(mapper, [result("error_max_turns", { errors: ["max turns reached"] })]);
  assert.ok(done?.type === "turn.completed");
  assert.equal(done.status, "failed");
  assert.equal(done.error, "max turns reached");
});

test("steering: reported when the input joins; a steer that missed the turn starts the next one", () => {
  const mapper = newMapper();
  mapper.startTurn("t1", "in-1");
  mapper.expectSteer("steer-1");
  const joined = run(mapper, [{ type: "command_lifecycle", command_uuid: "steer-1", state: "started" }]);
  assert.deepEqual(joined, [{ type: "input.steered", turnId: "t1", inputId: "steer-1" }]);

  mapper.expectSteer("steer-late");
  const end = run(mapper, [result("success")]);
  assert.deepEqual(
    end.map((e) => e.type),
    ["turn.completed", "turn.started"],
  );
  const next = end[1]!;
  assert.ok(next.type === "turn.started");
  assert.deepEqual(next.inputIds, ["steer-late"]);
  assert.equal(mapper.turnId, next.turnId);
});

test("subagent messages are skipped; init reports MCP servers and the plugins loaded; suggestions pass through", () => {
  const mapper = newMapper();
  mapper.startTurn("t1", "in-1");
  assert.deepEqual(
    mapper.map({ ...assistant("sub", [{ type: "text", text: "inner" }]), parent_tool_use_id: "toolu_task" }),
    [],
  );
  const [mcp, plugins] = mapper.map({
    type: "system",
    subtype: "init",
    mcp_servers: [
      { name: "pencil", status: "connected", source: "user" },
      { name: "linear", status: "needs-auth" },
    ],
    plugins: [{ name: "review-kit", path: "/p/review-kit", version: "1.2.0" }],
  });
  assert.deepEqual(plugins, {
    type: "plugins.updated",
    plugins: [{ id: "review-kit", name: "review-kit", version: "1.2.0" }],
  });
  assert.ok(mcp?.type === "mcp.updated");
  assert.deepEqual(
    mcp.servers.map((s) => [s.name, s.state, s.source]),
    [
      ["pencil", "connected", "user"],
      ["linear", "needs_auth", null],
    ],
  );
  assert.deepEqual(mapper.map({ type: "prompt_suggestion", suggestion: "Run the tests" }), [
    { type: "prompt.suggested", text: "Run the tests" },
  ]);
});

test("tool names map to Suco tool kinds", () => {
  assert.deepEqual(claudeTool("mcp__suco__delegate_task", { task: "x" }), {
    kind: "mcp",
    server: "suco",
    tool: "delegate_task",
    input: { task: "x" },
  });
  assert.deepEqual(claudeTool("WebSearch", { query: "nsh" }), { kind: "web_search", query: "nsh" });
  assert.deepEqual(claudeTool("Grep", { pattern: "x" }), { kind: "other", name: "Grep", input: { pattern: "x" } });
  assert.deepEqual(claudeTool("Bash", { command: "rg -n foo apps/client", description: "Search foo in client" }), {
    kind: "command",
    command: "rg -n foo apps/client",
    cwd: null,
    title: "Search foo in client",
    actions: [{ type: "search", query: "foo", path: "apps/client" }],
  });
  assert.deepEqual(claudeTool("Bash", { command: "pnpm test", description: "Run unit tests" }), {
    kind: "command",
    command: "pnpm test",
    cwd: null,
    title: "Run unit tests",
  });
});

/** A path that leads where it says (no link in the way). */
const same = (path: string): string | null => path;

test("only a Read of a file the user attached, asked for its place alone, goes without asking", () => {
  const file = "/data/attachments/a1/content/sample.csv";
  const attached = new Set([file]);
  const outside = { decisionReasonType: "workingDir", decisionReason: "Path is outside allowed working directories" };
  const reads = (input: object, ask: object = outside, real = same, tool = "Read") =>
    readsAttachedFile(tool, input, ask, attached, real);
  assert.equal(reads({ file_path: file }), true);
  // Another file, another tool, or a path other than the one the Host gave.
  assert.equal(reads({ file_path: "/data/attachments/a1/content/other.csv" }), false);
  assert.equal(reads({ file_path: file }, outside, same, "Write"), false);
  assert.equal(reads({ file_path: "/data/attachments/a1/content/../content/sample.csv" }), false);
  assert.equal(reads({}), false);
  // One of the user's ask rules asked, or the ask had another reason: the user decides.
  assert.equal(
    reads({ file_path: file }, { ...outside, matchedAskRule: { source: "userSettings", toolName: "Read" } }),
    false,
  );
  assert.equal(reads({ file_path: file }, { decisionReasonType: "rule" }), false);
  // The path now leads elsewhere (a link put in its place), or the file is gone.
  assert.equal(
    reads({ file_path: file }, outside, () => "/Users/me/.ssh/id_ed25519"),
    false,
  );
  assert.equal(
    reads({ file_path: file }, outside, () => null),
    false,
  );
});

test("images in a tool result go with the tool, at most TOOL_IMAGES_MAX", () => {
  const mapper = newMapper();
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0K" } };
  const events = [
    ...mapper.startTurn("t1", "in-1"),
    ...run(mapper, [
      assistant("msg_1", [{ type: "tool_use", id: "tu_1", name: "mcp__browser__screenshot", input: {} }]),
      {
        type: "user",
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_1",
              content: [{ type: "text", text: "taken" }, ...Array.from({ length: TOOL_IMAGES_MAX + 2 }, () => image)],
            },
          ],
        },
      },
    ]),
  ];
  const done = events.find((e) => e.type === "tool.completed");
  assert.ok(done?.type === "tool.completed");
  assert.equal(done.output, "taken");
  assert.equal(done.images?.length, TOOL_IMAGES_MAX);
  assert.deepEqual(done.images?.[0], { kind: "bytes", base64: "iVBORw0K" });
  const plain = run(mapper, [
    assistant("msg_2", [{ type: "tool_use", id: "tu_2", name: "Bash", input: { command: "ls" } }]),
    toolResult("tu_2", "a.txt"),
  ]).find((e) => e.type === "tool.completed");
  assert.ok(plain?.type === "tool.completed" && plain.images === undefined);
});

const withUuid = (message: object, uuid: string) => ({ ...message, uuid });

test("a turn's end carries its last assistant message's uuid, where a copy of the session keeps the turn (S11)", () => {
  const mapper = newMapper();
  const events = [
    ...mapper.startTurn("t-anchor", "in-1"),
    ...run(mapper, [
      withUuid(
        assistant("msg_1", [{ type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "ls" } }]),
        "u-1",
      ),
      withUuid(toolResult("toolu_9", "a.txt"), "u-2"),
      withUuid(assistant("msg_2", [{ type: "text", text: "done" }]), "u-3"),
      // A native subagent's message is not the session's own chain.
      { ...withUuid(assistant("msg_sub", [{ type: "text", text: "sub" }]), "u-sub"), parent_tool_use_id: "toolu_9" },
      result("success"),
    ]),
  ];
  const done = events.find((e) => e.type === "turn.completed");
  assert.ok(done?.type === "turn.completed");
  assert.equal(done.anchor, "u-3");
  // The next turn starts without one until its own message comes.
  const next = [...mapper.startTurn("t-next", "in-2"), ...run(mapper, [result("error_during_execution")])];
  const failed = next.find((e) => e.type === "turn.completed");
  assert.ok(failed?.type === "turn.completed");
  assert.equal(failed.anchor, null);
});

// `/goal`: Claude Code answers the command, then works on in the same turn; each check that finds the
// goal not met comes back as the Stop hook's feedback (observed with claude-agent-sdk 0.3.337, no `active_goal`).
const userText = (text: string) => ({
  type: "user",
  parent_tool_use_id: null,
  message: { role: "user", content: [{ type: "text", text }] },
});
const goals = (events: HarnessEvent[]) =>
  events.flatMap((e) =>
    e.type === "goal.updated" ? [e.goal ? `${e.goal.iterations}:${e.goal.lastReason}` : null] : [],
  );

test("a /goal run: set by Claude Code's answer, a round per failed check, gone once the turn ends", () => {
  const mapper = new ClaudeSessionMapper(
    () => "auto",
    () => 1_000,
  );
  const condition = "all tests pass";
  const events = [
    ...mapper.startTurn("t1", "in-1", `/goal ${condition}`),
    ...run(mapper, [
      assistant("m0", [{ type: "text", text: `Goal set: ${condition}` }]),
      assistant("m1", [{ type: "text", text: "Working on it" }]),
      userText(`Stop hook feedback:\n[${condition}]: two tests still fail`),
      // Another hook's feedback names its own command: not a round of the goal.
      userText("Stop hook feedback:\n[npm run lint]: 3 problems"),
      userText(`Stop hook feedback:\n[${condition}]: one test still fails`),
    ]),
  ];
  assert.deepEqual(goals(events), ["0:null", "1:two tests still fail", "2:one test still fails"]);
  const set = events.find((e) => e.type === "goal.updated" && e.goal);
  assert.deepEqual(set && set.type === "goal.updated" ? set.goal : null, {
    condition,
    status: "active",
    iterations: 0,
    lastReason: null,
    setAt: 1_000,
  });
  // Claude stops only once the check lets it: the goal is met.
  const end = run(mapper, [result("success")]);
  assert.deepEqual(
    end.map((e) => e.type),
    ["goal.updated", "turn.completed"],
  );
  assert.equal(mapper.goal, null);
});

test("an interrupted goal turn keeps the goal; /goal clear and an unknown answer", () => {
  const mapper = newMapper();
  mapper.startTurn("t1", "in-1", "/goal ship it");
  run(mapper, [assistant("m0", [{ type: "text", text: "Goal set: ship it" }])]);
  mapper.markInterrupting();
  const stopped = run(mapper, [result("error_during_execution")]);
  assert.equal(
    stopped.some((e) => e.type === "goal.updated"),
    false,
  );
  assert.equal(mapper.goal?.condition, "ship it");
  mapper.startTurn("t2", "in-2", "/goal clear");
  const cleared = run(mapper, [assistant("m1", [{ type: "text", text: "Goal cleared: ship it" }])]);
  assert.deepEqual(goals(cleared), [null]);
  // A message that only looks like the answer, in a turn that is no /goal command, changes nothing.
  mapper.startTurn("t3", "in-3", "say Goal set: x");
  assert.deepEqual(goals(run(mapper, [assistant("m2", [{ type: "text", text: "Goal set: x" }])])), []);
  // An answer that is not "Goal set" (the condition too long) sets nothing.
  run(mapper, [result("success")]);
  mapper.startTurn("t4", "in-4", "/goal y");
  assert.deepEqual(
    goals(run(mapper, [assistant("m3", [{ type: "text", text: "Goal condition is limited to 4000 characters" }])])),
    [],
  );
});

test("a goal Claude sets itself (ProposeGoal) and Claude Code's own active_goal report", () => {
  const mapper = new ClaudeSessionMapper(
    () => "auto",
    () => 5,
  );
  mapper.startTurn("t1", "in-1", "keep going until the build is green");
  const proposed = run(mapper, [
    assistant("m0", [{ type: "tool_use", id: "tu1", name: "ProposeGoal", input: { condition: "build is green" } }]),
    toolResult("tu1", "Goal set"),
  ]);
  assert.deepEqual(goals(proposed), ["0:null"]);
  const reported = run(mapper, [
    {
      type: "active_goal",
      value: { condition: "build is green", iterations: 3, set_at: 7, tokens_at_start: 0, last_reason: "red" },
    },
    { type: "active_goal", value: null },
  ]);
  assert.deepEqual(goals(reported), ["3:red", null]);
});
