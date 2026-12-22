import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  extractCodexAsyncTerminalUpdate,
  formatNativeAgentPath,
  isGenericNativeToolTitle,
  isTruncatedToolInput,
  mergeCodexAgentStateIntoSpawnInput,
  parseCodexCollabPayload,
} from "./subagent.ts";

describe("shared native sub-agent payload helpers", () => {
  test("formatNativeAgentPath strips /root/ prefix and rejects empty/root paths", () => {
    assert.equal(formatNativeAgentPath("/root/first"), "first");
    assert.equal(formatNativeAgentPath("/root/team/worker-1/"), "team/worker-1");
    assert.equal(formatNativeAgentPath("worker"), "worker");
    assert.equal(formatNativeAgentPath("/root"), null);
    assert.equal(formatNativeAgentPath("  /  "), null);
    assert.equal(formatNativeAgentPath(null), null);
  });

  test("isGenericNativeToolTitle detects raw tool name and Run <tool> placeholders", () => {
    assert.equal(isGenericNativeToolTitle("Run invoke_subagent", "invoke_subagent"), true);
    assert.equal(isGenericNativeToolTitle("  invoke_subagent  ", "invoke_subagent"), true);
    assert.equal(isGenericNativeToolTitle("Sunset Poet", "invoke_subagent"), false);
  });

  test("parseCodexCollabPayload returns null for truncated or non-object inputs", () => {
    assert.equal(isTruncatedToolInput({ truncated: true, preview: "{}" }), true);
    assert.equal(parseCodexCollabPayload({ truncated: true, preview: "{}" }), null);
    assert.equal(parseCodexCollabPayload("raw"), null);
    assert.equal(parseCodexCollabPayload(null), null);
  });

  test("parseCodexCollabPayload extracts typed fields and ignores invalid eventAt", () => {
    const parsed = parseCodexCollabPayload({
      prompt: "  inspect repo  ",
      model: "gpt-6.3-astra",
      reasoningEffort: "medium",
      agentPath: "/root/first",
      eventAt: 12345,
      receiverThreadIds: ["a1", "", 42, "a2"],
      agentsStates: {
        a1: { status: "running", message: null, eventAt: 12346 },
        a2: { status: "completed", message: "done", eventAt: -1 },
      },
    });
    assert.deepEqual(parsed, {
      prompt: "inspect repo",
      model: "gpt-6.3-astra",
      reasoningEffort: "medium",
      agentPath: "/root/first",
      eventAt: 12345,
      receiverThreadIds: ["a1", "a2"],
      agentsStates: {
        a1: { status: "running", message: null, eventAt: 12346 },
        a2: { status: "completed", message: "done" },
      },
    });
  });

  test("extractCodexAsyncTerminalUpdate handles collab_completed and collab_interrupted only", () => {
    assert.equal(extractCodexAsyncTerminalUpdate("collab_interacted", { receiverThreadIds: ["a1"] }), null);
    assert.deepEqual(
      extractCodexAsyncTerminalUpdate("collab_completed", {
        receiverThreadIds: ["a1"],
        eventAt: 5000,
        agentsStates: { a1: { status: "completed", message: "ok" } },
      }),
      { agentId: "a1", status: "completed", message: "ok", eventAt: 5000 },
    );
    assert.deepEqual(
      extractCodexAsyncTerminalUpdate("collab_interrupted", {
        receiverThreadIds: ["a2"],
        agentsStates: {},
      }),
      { agentId: "a2", status: "interrupted", message: null, eventAt: null },
    );
  });

  test("mergeCodexAgentStateIntoSpawnInput updates matching spawn input and preserves prior message", () => {
    const spawn = {
      prompt: "check weather",
      model: "gpt-6.3-astra",
      agentPath: "/root/first",
      receiverThreadIds: ["a1"],
      agentsStates: { a1: { status: "running", message: "earlier note" } },
    };
    const merged = mergeCodexAgentStateIntoSpawnInput(spawn, {
      agentId: "a1",
      status: "completed",
      message: null,
      eventAt: 9000,
    });
    assert.deepEqual(merged, {
      ...spawn,
      agentsStates: {
        a1: { status: "completed", message: "earlier note", eventAt: 9000 },
      },
    });
    // Non-matching agentId or truncated input returns null
    assert.equal(
      mergeCodexAgentStateIntoSpawnInput(spawn, {
        agentId: "other",
        status: "completed",
        message: null,
        eventAt: 9000,
      }),
      null,
    );
    assert.equal(
      mergeCodexAgentStateIntoSpawnInput(
        { truncated: true, receiverThreadIds: ["a1"] },
        { agentId: "a1", status: "completed", message: null, eventAt: 9000 },
      ),
      null,
    );
  });

  test("mergeCodexAgentStateIntoSpawnInput enforces timestamp monotonicity, receivedAt fallback, and idempotency", () => {
    const baseSpawn = {
      prompt: "task",
      model: "gpt-6.3-astra",
      eventAt: 100,
      receiverThreadIds: ["a1"],
      agentsStates: { a1: { status: "running", message: null } },
    };
    // 1) Timestamp-less async completion stamps receivedAt so overview never regresses to launch eventAt=100
    const completed = mergeCodexAgentStateIntoSpawnInput(
      baseSpawn,
      { agentId: "a1", status: "completed", message: "done", eventAt: null },
      400,
    );
    assert.deepEqual(completed?.agentsStates, {
      a1: { status: "completed", message: "done", eventAt: 400 },
    });
    // 2) Duplicate notification is idempotent (returns null)
    assert.equal(
      mergeCodexAgentStateIntoSpawnInput(
        completed,
        { agentId: "a1", status: "completed", message: null, eventAt: 400 },
        400,
      ),
      null,
    );
    // 3) Out-of-order older terminal notification (eventAt=200 < 400) is rejected
    assert.equal(
      mergeCodexAgentStateIntoSpawnInput(
        completed,
        { agentId: "a1", status: "interrupted", message: null, eventAt: 200 },
        450,
      ),
      null,
    );
    // 4) Newer different terminal outcome does not carry stale message from a different status
    const laterInterrupted = mergeCodexAgentStateIntoSpawnInput(
      completed,
      { agentId: "a1", status: "interrupted", message: null, eventAt: 500 },
      500,
    );
    assert.deepEqual(laterInterrupted?.agentsStates, {
      a1: { status: "interrupted", message: null, eventAt: 500 },
    });
    // 5) Special object key (__proto__) is stored safely without prototype pollution
    const protoParsed = parseCodexCollabPayload({
      receiverThreadIds: ["__proto__"],
      agentsStates: Object.fromEntries([["__proto__", { status: "completed", message: "safe" }]]),
    });
    assert.equal(protoParsed?.agentsStates["__proto__"]?.status, "completed");
  });
});
