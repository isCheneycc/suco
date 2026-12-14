import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import type { HarnessEvent, OpenSessionInput } from "../contract.ts";
import { ClaudeAdapter } from "./adapter.ts";
import { ClaudeSessionMapper } from "./mapping.ts";

// Thinking summaries on Claude (checked 2026-12-09 with Claude Code 2.1.340 through SDK 0.3.337): left alone, the CLI
// streams thinking blocks with their text omitted (`thinking_delta` with ""), on claude-haiku-5-5 (adaptive) and on
// claude-haiku-4-5 (no adaptive thinking) alike; `showThinkingSummaries` in the flag settings brings the text on both.

function input(patch: Partial<OpenSessionInput> = {}): OpenSessionInput {
  return {
    threadId: "t-1",
    cwd: "/w",
    resume: null,
    selection: { provider: "claude", model: "claude-haiku-5-5", effort: "low", speed: "fast", ultracode: true },
    permissionMode: "ask",
    suco: null,
    onEvent: () => {},
    ...patch,
  };
}

test("every session asks for thinking summaries, without choosing the thinking mode for the model", () => {
  const claude = new ClaudeAdapter({ processes: {} as ProcessSupervisor, log: () => {}, path: async () => "" });
  const stub = { attach: () => null, canUseTool: () => null, onElicitation: () => null, nativeThreadId: "label" };
  const sessions = [
    input(),
    input({ resume: "native-1" }),
    input({
      selection: { provider: "claude", model: "claude-haiku-4-5", effort: null, speed: null, ultracode: false },
    }),
    input({ side: { mainNativeId: "main-1", preface: null, pendingMessage: null }, permissionMode: "plan" }),
  ];
  for (const session of sessions) {
    const options = claude.sessionOptions("/bin/claude", "/bin", session, stub as never);
    assert.equal(
      options.settings && typeof options.settings === "object" && options.settings.showThinkingSummaries,
      true,
    );
    // `thinking` would force a mode (`--thinking=adaptive`) and override the user's own switch for thinking.
    assert.equal(options.thinking, undefined);
    assert.equal(options.maxThinkingTokens, undefined);
  }
  const first = claude.sessionOptions("/bin/claude", "/bin", input(), stub as never);
  assert.deepEqual(first.settings, { fastMode: true, ultracode: true, showThinkingSummaries: true });
});

const stream = (event: object) => ({ type: "stream_event", parent_tool_use_id: null, event });
const assistant = (id: string, content: object[]) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { id, content },
});
const thinkingDelta = (index: number, thinking: string) =>
  stream({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } });

function run(messages: object[]): HarnessEvent[] {
  const mapper = new ClaudeSessionMapper(() => "auto");
  return [...mapper.startTurn("t1", "in-1"), ...messages.flatMap((m) => mapper.map(m))];
}
const reasoning = (events: HarnessEvent[]) =>
  events.flatMap((e) =>
    e.type === "reasoning.delta" || e.type === "reasoning.completed" ? [[e.type, e.itemId, e.text]] : [],
  );

test("a thinking block streams under the id its completed block has, and completes once", () => {
  const events = run([
    stream({ type: "message_start", message: { id: "msg_1" } }),
    thinkingDelta(0, "Converting"),
    thinkingDelta(0, " to minutes."),
    assistant("msg_1", [{ type: "thinking", thinking: "Converting to minutes.", signature: "s" }]),
    stream({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "3 h 31 min" } }),
    assistant("msg_1", [{ type: "text", text: "3 h 31 min" }]),
  ]);
  assert.deepEqual(reasoning(events), [
    ["reasoning.delta", "msg_1:0", "Converting"],
    ["reasoning.delta", "msg_1:0", " to minutes."],
    ["reasoning.completed", "msg_1:0", "Converting to minutes."],
  ]);
});

test("two thinking blocks stay two items; omitted thinking (no summary) leaves no reasoning at all", () => {
  const events = run([
    stream({ type: "message_start", message: { id: "msg_1" } }),
    thinkingDelta(0, "First."),
    assistant("msg_1", [{ type: "thinking", thinking: "First.", signature: "s" }]),
    assistant("msg_1", [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/w/a" } }]),
    stream({ type: "message_start", message: { id: "msg_2" } }),
    thinkingDelta(0, "Second."),
    assistant("msg_2", [{ type: "thinking", thinking: "Second.", signature: "s" }]),
    // What the CLI sends with the display omitted: empty deltas and an empty block, signature only.
    stream({ type: "message_start", message: { id: "msg_3" } }),
    thinkingDelta(0, ""),
    assistant("msg_3", [{ type: "thinking", thinking: "", signature: "s" }]),
  ]);
  assert.deepEqual(reasoning(events), [
    ["reasoning.delta", "msg_1:0", "First."],
    ["reasoning.completed", "msg_1:0", "First."],
    ["reasoning.delta", "msg_2:0", "Second."],
    ["reasoning.completed", "msg_2:0", "Second."],
  ]);
});
