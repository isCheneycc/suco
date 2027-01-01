import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Command } from "@suco/protocol";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { project } from "../orchestration/projector.ts";
import { confirmCurrent, TEST_MODEL, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { type Database, openDatabase, transaction } from "./db.ts";

function allGenerations(db: Database) {
  return (
    db
      .prepare(
        "SELECT task_id, generation, outer_task_id, outer_generation FROM task_generations ORDER BY task_id, generation",
      )
      .all() as Array<Record<string, unknown>>
  ).map((r) => ({ ...r }));
}

function setup() {
  let clock = 1_000;
  let seq = 0;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, { now: () => (clock += 10), newId: () => `id-${++seq}` });
  const read = orchestrator.readModel;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `cmd-${++seq}`, command });
  const delegate = (threadId: string, taskId: string, childThreadId: string) =>
    run({
      type: "task.delegate",
      threadId,
      taskId,
      childThreadId,
      title: taskId,
      task: `work ${taskId}`,
      summary: null,
      contextMode: "task_only",
      target: TEST_MODEL,
      permissionMode: "ask",
      projectId: null,
    });
  const drain = (threadIds: readonly string[]) => {
    for (let i = 0; i < 20; i++) {
      const id = threadIds.find((tid) => read.activeTurn(tid) !== undefined);
      if (!id) return;
      const turn = read.activeTurn(id)!;
      run({
        type: "turn.markStarted",
        threadId: id,
        turnId: turn.id,
        nativeTurnId: `n-${turn.id}`,
        conversation: null,
      });
      run({ type: "turn.markCompleted", threadId: id, turnId: turn.id, status: "completed", error: null, usage: null });
    }
    throw new Error("turns did not settle");
  };
  return { db, orchestrator, read, run, delegate, drain };
}

describe("task_generations projection", () => {
  test("preserves per-generation outer links across follow-up rewrites, cancel bumps, and event replay", (t) => {
    const o = setup();
    t.after(() => o.db.close());

    o.run({ type: "thread.create", threadId: "root", projectId: null, title: "root", ...THREAD_DEFAULTS });
    o.run({ type: "thread.sendMessage", threadId: "root", messageId: "m-r1", text: "start" });
    o.delegate("root", "task-a", "child-a");
    o.delegate("child-a", "task-b", "child-b");
    o.drain(["child-b", "child-a", "root"]);

    // Follow-up from a direct user turn in child-a rewrites tasks.outer_task_id to null, keeping gen 1 intact.
    o.run({ type: "thread.sendMessage", threadId: "child-a", messageId: "m-u1", text: "direct" });
    o.run({ type: "task.followup", taskId: "task-b", messageId: "m-b2", message: "work B2" });
    o.drain(["child-b", "child-a"]);
    assert.equal(o.read.task("task-b")?.outerTaskId, null);

    // Follow-up under task-a gen 2 sets gen 3 -> task-a/2; cancel bumps to gen 4 keeping task-a/2.
    o.run({ type: "thread.sendMessage", threadId: "root", messageId: "m-r2", text: "round 2" });
    o.run({ type: "task.followup", taskId: "task-a", messageId: "m-a2", message: "work A2" });
    o.run({ type: "task.followup", taskId: "task-b", messageId: "m-b3", message: "work B3" });
    o.run({ type: "task.cancel", taskId: "task-b", generation: 3 });

    const expected = [
      { task_id: "task-a", generation: 1, outer_task_id: null, outer_generation: null },
      { task_id: "task-a", generation: 2, outer_task_id: null, outer_generation: null },
      { task_id: "task-b", generation: 1, outer_task_id: "task-a", outer_generation: 1 },
      { task_id: "task-b", generation: 2, outer_task_id: null, outer_generation: null },
      { task_id: "task-b", generation: 3, outer_task_id: "task-a", outer_generation: 2 },
      { task_id: "task-b", generation: 4, outer_task_id: "task-a", outer_generation: 2 },
    ];
    assert.deepEqual(allGenerations(o.db), expected);

    const replay = openDatabase(":memory:");
    t.after(() => replay.close());
    transaction(replay, () => {
      for (const event of o.orchestrator.events.readAfter(0, 1000)) project(replay, event);
    });
    assert.deepEqual(allGenerations(replay), expected);
  });

  test("cascades on rollback and thread deletion while keeping surviving inner history when outer is rolled back", (t) => {
    const o = setup();
    t.after(() => o.db.close());

    o.run({ type: "thread.create", threadId: "root", projectId: null, title: "root", ...THREAD_DEFAULTS });
    o.run({ type: "thread.sendMessage", threadId: "root", messageId: "m-1", text: "turn 1" });
    o.delegate("root", "task-keep", "child-keep");
    o.drain(["child-keep", "root"]);

    o.run({ type: "thread.sendMessage", threadId: "root", messageId: "m-2", text: "turn 2" });
    const turn2 = o.read.activeTurn("root")!;
    o.delegate("root", "task-a", "child-a");
    o.delegate("child-a", "task-b", "child-b");
    o.drain(["child-b", "child-a", "root"]);

    o.run({ type: "thread.sendMessage", threadId: "child-a", messageId: "m-u", text: "followup" });
    o.run({ type: "task.followup", taskId: "task-b", messageId: "m-b2", message: "work B2" });
    o.drain(["child-b", "child-a"]);

    // Roll back root to turn 2: task-a cascades away, task-keep stays, promoted child-a's task-b keeps both gens.
    o.run({ type: "thread.rollBack", threadId: "root", fromTurnId: turn2.id, scope: null, conversations: [] });
    assert.deepEqual(allGenerations(o.db), [
      { task_id: "task-b", generation: 1, outer_task_id: "task-a", outer_generation: 1 },
      { task_id: "task-b", generation: 2, outer_task_id: null, outer_generation: null },
      { task_id: "task-keep", generation: 1, outer_task_id: null, outer_generation: null },
    ]);

    // Deleting requester child-a cascades task-b's generations away without touching task-keep.
    o.run({
      type: "thread.delete",
      threadId: "child-a",
      confirmed: confirmCurrent(o.read, { type: "thread.delete", threadId: "child-a" }),
    });
    assert.deepEqual(allGenerations(o.db), [
      { task_id: "task-keep", generation: 1, outer_task_id: null, outer_generation: null },
    ]);
    assert.deepEqual(o.db.prepare("PRAGMA foreign_key_check").all(), []);
  });
});
