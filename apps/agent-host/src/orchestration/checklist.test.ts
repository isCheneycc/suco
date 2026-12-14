import { sideVersion } from "../orchestration/sideDecider.ts";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Command, ModelSelection } from "@suco/protocol";
import { openDatabase } from "../storage/db.ts";
import { Orchestrator } from "./orchestrator.ts";
import { CommandRejected } from "./types.ts";

const CODEX: ModelSelection = { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false };
const AGY: ModelSelection = {
  provider: "antigravity",
  model: "gemini-4-neon",
  effort: "high",
  speed: null,
  ultracode: false,
};

function harness(startAt = 1_000) {
  let clock = startAt;
  let seq = 0;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, {
    now: () => clock,
    newId: () => `id-${++seq}`,
  });
  const dispatch = (command: Command) => orchestrator.dispatch({ commandId: `c-${++seq}`, command });
  return {
    db,
    orchestrator,
    read: orchestrator.readModel,
    setNow: (ms: number) => {
      clock = ms;
    },
    dispatch,
  };
}

describe("turn.setChecklist decider, projector, and readModel", () => {
  test("updates active turns, deduplicates unchanged snapshots, supports explicit clear, and guards terminal turns", () => {
    const h = harness(1000);
    h.dispatch({
      type: "thread.create",
      threadId: "t1",
      projectId: null,
      title: "T",
      model: CODEX,
      permissionMode: "ask",
    });
    h.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "go" });
    const turn = h.read.activeTurn("t1")!;
    assert.equal(turn.checklist, null);

    // Clearing while already null produces zero events.
    const noopClear = h.dispatch({
      type: "turn.setChecklist",
      threadId: "t1",
      turnId: turn.id,
      steps: [],
      explanation: null,
    });
    assert.equal(noopClear.sequence, null);
    assert.equal(h.read.turn(turn.id)?.checklist, null);

    // Setting on pending turn writes checklist.
    h.setNow(2000);
    const first = h.dispatch({
      type: "turn.setChecklist",
      threadId: "t1",
      turnId: turn.id,
      steps: [{ title: "检查代码", status: "in_progress" }],
      explanation: "  开始排查  ",
    });
    assert.notEqual(first.sequence, null);
    assert.deepEqual(h.read.turn(turn.id)?.checklist, {
      steps: [{ title: "检查代码", status: "in_progress" }],
      explanation: "开始排查",
      updatedAt: 2000,
    });

    // Identical content produces zero events (no disk churn, timestamp preserved).
    h.setNow(2500);
    const dup = h.dispatch({
      type: "turn.setChecklist",
      threadId: "t1",
      turnId: turn.id,
      steps: [{ title: "检查代码", status: "in_progress" }],
      explanation: "开始排查",
    });
    assert.equal(dup.sequence, null);
    assert.equal(h.read.turn(turn.id)?.checklist?.updatedAt, 2000);

    // Explanation change emits an update.
    h.setNow(3000);
    const expChanged = h.dispatch({
      type: "turn.setChecklist",
      threadId: "t1",
      turnId: turn.id,
      steps: [{ title: "检查代码", status: "in_progress" }],
      explanation: "   ",
    });
    assert.notEqual(expChanged.sequence, null);
    assert.equal(h.read.turn(turn.id)?.checklist?.explanation, null);
    assert.equal(h.read.turn(turn.id)?.checklist?.updatedAt, 3000);

    // Explicit clear from non-empty emits `{ steps: [], explanation: null, updatedAt }`.
    h.setNow(4000);
    const cleared = h.dispatch({
      type: "turn.setChecklist",
      threadId: "t1",
      turnId: turn.id,
      steps: [],
      explanation: "ignored when cleared",
    });
    assert.notEqual(cleared.sequence, null);
    assert.deepEqual(h.read.turn(turn.id)?.checklist, { steps: [], explanation: null, updatedAt: 4000 });

    // Second explicit clear when already empty produces zero events.
    h.setNow(4500);
    const secondClear = h.dispatch({
      type: "turn.setChecklist",
      threadId: "t1",
      turnId: turn.id,
      steps: [],
      explanation: null,
    });
    assert.equal(secondClear.sequence, null);
    assert.equal(h.read.turn(turn.id)?.checklist?.updatedAt, 4000);

    // Setting again after clear works on running turn.
    h.setNow(5000);
    h.dispatch({
      type: "turn.markStarted",
      threadId: "t1",
      turnId: turn.id,
      nativeTurnId: "nt1",
      conversation: "c1",
    });
    h.setNow(5500);
    h.dispatch({
      type: "turn.setChecklist",
      threadId: "t1",
      turnId: turn.id,
      steps: [{ title: "完成收尾", status: "completed" }],
      explanation: null,
    });
    assert.equal(h.read.turn(turn.id)?.checklist?.steps.length, 1);

    // Once completed, further checklist updates are ignored (zero events).
    h.setNow(6000);
    h.dispatch({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    h.setNow(6500);
    const late = h.dispatch({
      type: "turn.setChecklist",
      threadId: "t1",
      turnId: turn.id,
      steps: [{ title: "迟到更新", status: "failed" }],
      explanation: null,
    });
    assert.equal(late.sequence, null);
    assert.equal(h.read.turn(turn.id)?.checklist?.steps[0]?.title, "完成收尾");

    // Wrong threadId or missing turn rejects with turn_not_found.
    assert.throws(
      () =>
        h.dispatch({
          type: "turn.setChecklist",
          threadId: "other",
          turnId: turn.id,
          steps: [],
          explanation: null,
        }),
      (err: unknown) => err instanceof CommandRejected && err.code === "turn_not_found",
    );
  });

  test("fork copies settled turn checklists; side promote keeps side checklists and clears running main turn checklist", () => {
    const h = harness(1000);
    h.dispatch({
      type: "thread.create",
      threadId: "main",
      projectId: null,
      title: "Main",
      model: CODEX,
      permissionMode: "ask",
    });

    // Settled turn 1 with checklist.
    h.dispatch({ type: "thread.sendMessage", threadId: "main", messageId: "m1", text: "first" });
    const t1 = h.read.activeTurn("main")!;
    h.dispatch({
      type: "turn.setChecklist",
      threadId: "main",
      turnId: t1.id,
      steps: [{ title: "已完成主步骤", status: "completed" }],
      explanation: "说明",
    });
    h.dispatch({
      type: "turn.markCompleted",
      threadId: "main",
      turnId: t1.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // Ordinary fork through t1 preserves t1's checklist.
    h.dispatch({
      type: "thread.fork",
      threadId: "forked",
      sourceThreadId: "main",
      throughTurnId: t1.id,
      title: "Forked",
      asChild: false,
      conversations: [],
    });
    const forkedTurns = h.read.turnsFrom("forked");
    assert.equal(forkedTurns.length, 1);
    assert.deepEqual(forkedTurns[0]?.checklist, h.read.turn(t1.id)?.checklist);

    // Start running turn 2 on main, open side chat while t2 runs, then update t2's checklist AFTER side chat opened.
    h.setNow(2000);
    h.dispatch({ type: "thread.sendMessage", threadId: "main", messageId: "m2", text: "second" });
    const t2 = h.read.activeTurn("main")!;
    h.dispatch({
      type: "turn.markStarted",
      threadId: "main",
      turnId: t2.id,
      nativeTurnId: "nt2",
      conversation: "c1",
    });
    h.dispatch({
      type: "side.open",
      threadId: "side-1",
      ownerThreadId: "main",
      anchor: {
        mainProvider: "codex",
        mainNativeId: null,
        throughTurnId: t1.id,
        claudeMessageUuid: null,
        codexLastTurnId: null,
        throughOrdinal: h.read.nextItemOrdinal("main") - 1,
        mainTurnRunning: true,
        mainRunningPrompt: "second",
        runningTurnId: t2.id,
        mainRunningPartial: "partial reply",
        contextAfter: 0,
      },
    });

    // Main's running turn updates checklist AFTER side opened.
    h.setNow(2500);
    h.dispatch({
      type: "turn.setChecklist",
      threadId: "main",
      turnId: t2.id,
      steps: [{ title: "旁聊打开后才出现的步骤", status: "in_progress" }],
      explanation: null,
    });

    // Side chat runs its own turn with a checklist and finishes.
    h.setNow(3000);
    h.dispatch({ type: "thread.sendMessage", threadId: "side-1", messageId: "sm1", text: "side q" });
    const st1 = h.read.activeTurn("side-1")!;
    h.dispatch({
      type: "turn.setChecklist",
      threadId: "side-1",
      turnId: st1.id,
      steps: [{ title: "旁聊步骤", status: "completed" }],
      explanation: null,
    });
    h.dispatch({
      type: "turn.markCompleted",
      threadId: "side-1",
      turnId: st1.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // Promote side chat -> child thread:
    // ordinal 1 = copied settled t1 (keeps checklist)
    // ordinal 2 = copied running t2 (checklist MUST be null!)
    // ordinal 3 = moved side turn st1 (keeps side checklist)
    h.setNow(4000);
    h.dispatch({
      type: "side.promote",
      expectedVersion: sideVersion(h.read, h.read.thread("side-1")!),
      sideThreadId: "side-1",
      threadId: "promoted",
      title: "Promoted",
      conversations: [],
    });
    const promotedTurns = h.read.turnsFrom("promoted");
    assert.equal(promotedTurns.length, 3);
    assert.equal(promotedTurns[0]?.checklist?.steps[0]?.title, "已完成主步骤");
    assert.equal(promotedTurns[1]?.checklist, null);
    assert.equal(promotedTurns[2]?.checklist?.steps[0]?.title, "旁聊步骤");
  });

  test("turnLastActivityAt and host.recover count checklist updatedAt including explicit clears; malformed JSON reads as null", () => {
    const h = harness(10_000);
    h.dispatch({
      type: "thread.create",
      threadId: "root",
      projectId: null,
      title: "Root",
      model: AGY,
      permissionMode: "ask",
    });
    h.dispatch({
      type: "task.delegate",
      taskId: "task-1",
      threadId: "root",
      childThreadId: "child",
      title: "Worker",
      task: "Run steps",
      summary: null,
      contextMode: "task_only",
      target: AGY,
      permissionMode: "ask",
      projectId: null,
      needsApproval: false,
    });
    const childTurn = h.read.activeTurn("child")!;
    h.setNow(11_000);
    h.dispatch({
      type: "turn.markStarted",
      threadId: "child",
      turnId: childTurn.id,
      nativeTurnId: "nt-child",
      conversation: "conv-child",
    });
    h.setNow(16_000);
    h.dispatch({
      type: "turn.setChecklist",
      threadId: "child",
      turnId: childTurn.id,
      steps: [{ title: "扫描模块", status: "in_progress" }],
      explanation: null,
    });
    // Explicitly clear checklist at t=22_000 (still proves activity at 22_000).
    h.setNow(22_000);
    h.dispatch({
      type: "turn.setChecklist",
      threadId: "child",
      turnId: childTurn.id,
      steps: [],
      explanation: null,
    });
    assert.equal(h.read.turnLastActivityAt(h.read.turn(childTurn.id)!), 22_000);

    // Host crashes and recovers at t=90_000: task workMs must count up to 22_000 (not 11_000 and not 90_000).
    h.setNow(90_000);
    h.dispatch({ type: "host.recover" });
    assert.equal(h.read.task("task-1")?.workMs, 22_000 - 10_000);

    // Fault-tolerant deserialization for corrupted checklist JSON in SQLite.
    h.db.prepare("UPDATE turns SET checklist = ? WHERE id = ?").run("{not-json", childTurn.id);
    assert.equal(h.read.turn(childTurn.id)?.checklist, null);
  });

  test("handoffSource SQL excludes legacy antigravity tool_call/other/update_steps without touching other providers or MCP", () => {
    const h = harness(1000);
    h.dispatch({
      type: "thread.create",
      threadId: "t1",
      projectId: null,
      title: "Handoff",
      model: AGY,
      permissionMode: "ask",
    });

    // Turn 1: Antigravity with legacy other/update_steps + mcp/update_steps + real tool.
    h.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "hi" });
    const t1 = h.read.activeTurn("t1")!;
    h.dispatch({
      type: "item.record",
      threadId: "t1",
      turnId: t1.id,
      itemId: "agy-step",
      content: {
        kind: "tool_call",
        tool: { kind: "other", name: "update_steps", input: { steps: [] } },
        status: "completed",
        output: null,
      },
    });
    h.dispatch({
      type: "item.record",
      threadId: "t1",
      turnId: t1.id,
      itemId: "agy-mcp",
      content: {
        kind: "tool_call",
        tool: { kind: "mcp", server: "custom", tool: "update_steps", input: {} },
        status: "completed",
        output: "ok",
      },
    });
    h.dispatch({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: t1.id,
      status: "completed",
      error: null,
      usage: null,
    });

    // Switch to Codex for Turn 2: other/update_steps from Codex MUST NOT be filtered out.
    h.dispatch({ type: "thread.setModel", threadId: "t1", model: CODEX });
    h.dispatch({ type: "thread.sendMessage", threadId: "t1", messageId: "m2", text: "next" });
    const t2 = h.read.activeTurn("t1")!;
    h.dispatch({
      type: "item.record",
      threadId: "t1",
      turnId: t2.id,
      itemId: "codex-step",
      content: {
        kind: "tool_call",
        tool: { kind: "other", name: "update_steps", input: { x: 1 } },
        status: "completed",
        output: "done",
      },
    });
    h.dispatch({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: t2.id,
      status: "completed",
      error: null,
      usage: null,
    });

    const source = h.read.handoffSource("t1", null, 0, 100, 50);
    const ids = source.items.map((i) => i.id);
    assert.ok(!ids.includes("agy-step"), "antigravity legacy other/update_steps is excluded");
    assert.ok(ids.includes("agy-mcp"), "MCP update_steps is kept");
    assert.ok(ids.includes("codex-step"), "non-antigravity other/update_steps is kept");
  });
});
