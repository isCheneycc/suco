import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Command } from "@suco/protocol";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { makeTempDir } from "../temp.ts";
import { migrate, openDatabase } from "./db.ts";
import { MIGRATIONS } from "./migrations.ts";

const columns = (db: DatabaseSync, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

test("a database that ran migration 9 before message_references was added to it gets the column", () => {
  const db = new DatabaseSync(":memory:");
  // As the development databases did: 9 without its last line, then 10 and 11.
  const early9 = (MIGRATIONS[8] as string).replace(
    "ALTER TABLE queue_entries ADD COLUMN message_references TEXT NOT NULL DEFAULT '[]';",
    "",
  );
  assert.notEqual(early9, MIGRATIONS[8]);
  migrate(db, [...MIGRATIONS.slice(0, 8), early9, ...MIGRATIONS.slice(9, 11)]);
  assert.ok(!columns(db, "queue_entries").includes("message_references"));
  db.prepare(
    "INSERT INTO queue_entries (id, thread_id, text, position, created_at) VALUES ('q1', 't1', 'queued before', 0, 1)",
  ).run();

  migrate(db, MIGRATIONS);
  assert.ok(columns(db, "queue_entries").includes("message_references"));
  // The message queued before the upgrade keeps its text and reads as having no references.
  const row = db.prepare("SELECT text, message_references FROM queue_entries WHERE id = 'q1'").get() as {
    text: string;
    message_references: string;
  };
  assert.equal(row.text, "queued before");
  assert.deepEqual(JSON.parse(row.message_references), []);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
});

test("a new database runs every migration once and ends with the same columns", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS);
  assert.equal(columns(db, "queue_entries").filter((c) => c === "message_references").length, 1);
  migrate(db, MIGRATIONS);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
});

test("migration 16: a v0.2 M1 database keeps its conversations, with no guests, and can bind guests after", async () => {
  const { ReadModel } = await import("../orchestration/readModel.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 15));
  const model = JSON.stringify({ provider: "claude", model: "opus", effort: null, speed: null, ultracode: false });
  const usage = JSON.stringify({
    inputTokens: 1,
    cachedInputTokens: 0,
    outputTokens: 1,
    contextTokens: 500,
    contextWindow: 1000,
  });
  db.exec(`
    INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, created_at, updated_at)
      VALUES ('t1', NULL, 'old', NULL, 't1', 0, 'user', 1, 1);
    INSERT INTO provider_threads (thread_id, provider, native_thread_id, updated_at) VALUES ('t1', 'claude', 'n1', 1);
    INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, started_at, completed_at,
        conversation, usage)
      VALUES ('u1', 't1', 1, 'completed', 'user', '${model}', 1, 1, 2, 'n1', '${usage}');
    INSERT INTO queue_entries (id, thread_id, text, position, created_at) VALUES ('q1', 't1', 'later', 1, 3);
  `);
  migrate(db, MIGRATIONS);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  const read = new ReadModel(db);
  assert.equal(read.turn("u1")?.guest, null);
  assert.equal(read.queueEntry("q1")?.guest, null);
  assert.equal(read.nativeThreadId("t1", "claude"), "n1", "the main conversation is kept");
  assert.deepEqual(read.guestThreads("t1"), []);
  assert.deepEqual(read.lastContextUse("t1", "n1"), { tokens: 500, window: 1000 });
  assert.equal(read.lastContextUse("t1", "another"), null, "use is per conversation");
  db.prepare(
    "INSERT INTO guest_threads (thread_id, provider, model, native_thread_id, updated_at) VALUES ('t1', 'claude', 'fable', 'g1', 4)",
  ).run();
  assert.equal(read.nativeThreadId("t1", "claude", "fable"), "g1");
  assert.equal(read.nativeThreadId("t1", "claude"), "n1", "apart from the main one of the same provider");
});

test("migrations 17 and 18: a v0.2 M4 database keeps its threads, none brought into the sidebar or started with a summary", async () => {
  const { ReadModel } = await import("../orchestration/readModel.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 16));
  const handoff = JSON.stringify({ mode: "full", records: 2, omitted: 0, tokens: 40, after: 0, through: 2 });
  const model = JSON.stringify({ provider: "claude", model: "opus", effort: null, speed: null, ultracode: false });
  db.exec(`
    INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, created_at, updated_at)
      VALUES ('t1', NULL, 'old', NULL, 't1', 0, 'user', 1, 1),
             ('c1', NULL, 'child', 't1', 't1', 1, 'delegation', 2, 2);
    INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, handoff)
      VALUES ('u1', 't1', 1, 'completed', 'user', '${model}', 1, '${handoff}');
  `);
  migrate(db, MIGRATIONS);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  const read = new ReadModel(db);
  for (const id of ["t1", "c1"]) {
    const thread = read.thread(id)!;
    assert.deepEqual([thread.promotedAt, thread.parentSummaryThrough, thread.parentSummaryAfter], [null, null, null]);
  }
  assert.equal(read.thread("c1")?.origin, "delegation");
  assert.equal(read.turn("u1")?.handoff?.fromParent, false, "a package from before was the thread's own");
});

test("migration 19: a v0.2 M5 database gets empty file touches and parallel edits, deleted with their threads", async () => {
  const { Orchestrator } = await import("../orchestration/orchestrator.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 18));
  db.exec(`
    INSERT INTO projects (id, name, path, created_at, updated_at) VALUES ('p1', 'app', '/work/app', 1, 1);
    INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model,
        permission_mode, created_at, updated_at)
      VALUES ('t1', 'p1', 'one', NULL, 't1', 0, 'user', '{"provider":"claude","model":"m"}', 'ask', 1, 1),
             ('t2', 'p1', 'two', NULL, 't2', 0, 'user', '{"provider":"claude","model":"m"}', 'ask', 1, 1);
  `);
  migrate(db, MIGRATIONS);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  const orchestrator = new Orchestrator(db, { now: () => 1_000 });
  const read = orchestrator.readModel;
  assert.deepEqual(read.snapshot(1_000).fileConflicts, [], "nothing from before is known");
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  run({ type: "files.recordTouches", threadId: "t1", turnId: null, source: "tool", paths: ["a.ts"] });
  run({ type: "files.recordTouches", threadId: "t2", turnId: null, source: "tool", paths: ["a.ts"] });
  assert.equal(read.snapshot(1_000).fileConflicts.length, 2);
  const { confirmCurrent } = await import("../testing/fixtures.ts");
  run({
    type: "thread.delete",
    threadId: "t1",
    confirmed: confirmCurrent(read, { type: "thread.delete", threadId: "t1" }),
  });
  assert.deepEqual(read.snapshot(1_000).fileConflicts, []);
  assert.equal(read.fileTouch("t1", "a.ts"), undefined);
  assert.equal(read.fileTouch("t2", "a.ts")?.path, "a.ts");
});

test("migration 20: backfills tool_at for tool rows and leaves checkpoint rows null", async () => {
  const { ReadModel } = await import("../orchestration/readModel.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 19));
  db.exec(`
    INSERT INTO file_touches (thread_id, path, project_id, turn_id, source, touched_at)
      VALUES ('t1', 'a.ts', 'p1', 'u1', 'tool', 100),
             ('t1', 'b.ts', 'p1', 'u1', 'checkpoint', 200);
  `);
  migrate(db, MIGRATIONS);
  const read = new ReadModel(db);
  assert.equal(read.fileTouch("t1", "a.ts")?.toolAt, 100);
  assert.equal(read.fileTouch("t1", "b.ts")?.toolAt, null);
});

test("migration 21: a v0.2 M6b database keeps its turns, with no cut points, and old turn ends replay without one", async () => {
  const { ReadModel } = await import("../orchestration/readModel.ts");
  const { EventStore } = await import("../orchestration/eventStore.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 20));
  assert.ok(!columns(db, "turns").includes("native_anchor"));
  const model = JSON.stringify({ provider: "claude", model: "opus", effort: null, speed: null, ultracode: false });
  db.exec(`
    INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, created_at, updated_at)
      VALUES ('t1', NULL, 'old', NULL, 't1', 0, 'user', 1, 1);
    INSERT INTO provider_threads (thread_id, provider, native_thread_id, updated_at) VALUES ('t1', 'claude', 'n1', 1);
    INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, started_at, completed_at,
        conversation)
      VALUES ('u1', 't1', 1, 'completed', 'user', '${model}', 1, 1, 2, 'n1');
    INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES ('e1', 'turn.completed',
      '{"threadId":"t1","turnId":"u1","status":"completed","error":null,"usage":null,"completedAt":2}', 2, 'c1');
  `);
  migrate(db, MIGRATIONS);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  const read = new ReadModel(db);
  assert.deepEqual(
    read.conversationTurns("t1", "n1").map((t) => [t.turn.id, t.anchor]),
    [["u1", null]],
    "kept, with no cut point: a cut after it lets the conversation go",
  );
  const [event] = new EventStore(db).readAfter(0, 10);
  assert.ok(event?.type === "turn.completed");
  assert.equal(event.payload.nativeAnchor, null);
});

test("migration 22: a database from before keeps its threads, numbering on from their rows", async () => {
  const { ReadModel } = await import("../orchestration/readModel.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 21));
  assert.ok(!columns(db, "threads").includes("ordinal_floor"));
  const model = JSON.stringify({ provider: "claude", model: "opus", effort: null, speed: null, ultracode: false });
  db.exec(`
    INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, created_at, updated_at)
      VALUES ('t1', NULL, 'old', NULL, 't1', 0, 'user', 1, 1);
    INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, started_at, completed_at)
      VALUES ('u1', 't1', 1, 'completed', 'user', '${model}', 1, 1, 2);
    INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
      VALUES ('i1', 't1', 'u1', 3, 'user_message', '{}', 1, 1);
  `);
  migrate(db, MIGRATIONS);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  const read = new ReadModel(db);
  assert.equal(read.nextItemOrdinal("t1"), 4);
  assert.equal(read.nextTurnOrdinal("t1"), 2);
});

test("migration 23: a v0.2 M6d database keeps its threads, in no group, and groups come and go without losing any", async () => {
  const { Orchestrator } = await import("../orchestration/orchestrator.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 22));
  assert.ok(!columns(db, "threads").includes("group_id"));
  db.exec(`
    INSERT INTO projects (id, name, path, created_at, updated_at) VALUES ('p1', 'app', '/work/app', 1, 1);
    INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model,
        permission_mode, archived_at, created_at, updated_at)
      VALUES ('t1', 'p1', 'one', NULL, 't1', 0, 'user', '{"provider":"claude","model":"m"}', 'ask', NULL, 1, 1),
             ('t2', NULL, 'two', NULL, 't2', 0, 'user', '{"provider":"claude","model":"m"}', 'ask', 5, 1, 1);
  `);
  migrate(db, MIGRATIONS);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  const orchestrator = new Orchestrator(db, { now: () => 1_000 });
  const read = orchestrator.readModel;
  assert.deepEqual(
    read.threads().map((t) => t.groupId),
    [null, null],
  );
  assert.deepEqual(read.snapshot(1_000).groups, []);
  let n = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c${++n}`, command });
  run({ type: "group.create", groupId: "g1", name: "支付改版" });
  run({ type: "thread.setGroup", threadId: "t1", groupId: "g1" });
  run({ type: "thread.setGroup", threadId: "t2", groupId: "g1" });
  assert.deepEqual(
    read.threads().map((t) => t.groupId),
    ["g1", "g1"],
  );
  run({ type: "group.delete", groupId: "g1" });
  assert.deepEqual(
    read.threads().map((t) => [t.id, t.groupId, t.archivedAt]),
    [
      ["t1", null, null],
      ["t2", null, 5],
    ],
    "both stay, the archived one too, in no group",
  );
  assert.deepEqual(read.groups(), []);
});

test("migration 24: a v0.2 M7 database keeps its threads, none a side chat; side chats keep where they branched", async () => {
  const { Orchestrator } = await import("../orchestration/orchestrator.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 23));
  assert.ok(!columns(db, "threads").includes("side_anchor"));
  db.exec(`
    INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model,
        permission_mode, archived_at, created_at, updated_at)
      VALUES ('t1', NULL, 'one', NULL, 't1', 0, 'user', '{"provider":"claude","model":"m","effort":null,"speed":null,"ultracode":false}', 'ask', NULL, 1, 1);
  `);
  migrate(db, MIGRATIONS);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  const orchestrator = new Orchestrator(db, { now: () => 1_000 });
  const read = orchestrator.readModel;
  assert.equal(read.sideAnchor("t1"), null);
  assert.equal(read.sideChatOf("t1"), undefined);
  const anchor = {
    mainProvider: "claude" as const,
    mainNativeId: null,
    throughTurnId: null,
    claudeMessageUuid: null,
    codexLastTurnId: null,
    throughOrdinal: 0,
    mainTurnRunning: false,
    mainRunningPrompt: null,
    runningTurnId: null,
    mainRunningPartial: null,
    contextAfter: null,
  };
  orchestrator.dispatch({
    commandId: "c1",
    command: { type: "side.open", threadId: "s1", ownerThreadId: "t1", anchor },
  });
  assert.deepEqual(read.sideAnchor("s1"), anchor);
  assert.equal(read.sideChatOf("t1")?.id, "s1");
  assert.deepEqual(
    read.threads().map((t) => [t.id, t.origin, t.parentThreadId, t.permissionMode]),
    [
      ["t1", "user", null, "ask"],
      ["s1", "side", "t1", "plan"],
    ],
  );
});

test("migration 25 reconstructs multi-generation tasks.work_ms identically for snapshot and event replay", async () => {
  const { Orchestrator } = await import("../orchestration/orchestrator.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 24));
  assert.ok(!columns(db, "tasks").includes("work_ms"));
  const target = { provider: "codex", model: "gpt", effort: null, speed: null, ultracode: false };
  const targetJson = JSON.stringify(target);
  const baseTask = {
    id: "two-gen",
    requesterThreadId: "r1",
    childThreadId: "c1",
    title: "Two gen",
    task: "work",
    context: null,
    projectId: null,
    target,
    contextMode: "task_only",
    permissionMode: "ask",
    writeScope: null,
    scopeCheck: null,
    source: "agent",
    summary: null,
    error: null,
    outerTaskId: null,
    outerGeneration: null,
    resultTurnId: null,
    ordinal: 1,
    number: 1,
    waveId: "w1",
    waveTitle: "Two gen",
    waveStartedAt: 1000,
    createdAt: 1000,
  };
  const insertEvent = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)",
  );
  // Gen 1: 1000 → 5000 (4000 ms); Gen 2: 20000 → 23000 (3000 ms); total = 7000 ms (all pre-migration-25 events lack workMs).
  insertEvent.run(
    "e1",
    "task.created",
    JSON.stringify({
      task: { ...baseTask, generation: 1, status: "running", startedAt: 1000, updatedAt: 1000, completedAt: null },
    }),
    1000,
  );
  insertEvent.run(
    "e2",
    "task.changed",
    JSON.stringify({
      task: { ...baseTask, generation: 1, status: "completed", startedAt: 1000, updatedAt: 5000, completedAt: 5000 },
    }),
    5000,
  );
  insertEvent.run(
    "e3",
    "task.changed",
    JSON.stringify({
      task: { ...baseTask, generation: 2, status: "running", startedAt: 20000, updatedAt: 20000, completedAt: null },
    }),
    20000,
  );
  insertEvent.run(
    "e4",
    "task.changed",
    JSON.stringify({
      task: { ...baseTask, generation: 2, status: "completed", startedAt: 20000, updatedAt: 23000, completedAt: 23000 },
    }),
    23000,
  );
  db.exec(`
    INSERT INTO tasks (id, requester_thread_id, child_thread_id, title, task, context, project_id, target,
        context_mode, permission_mode, source, generation, status, summary, error, outer_task_id, outer_generation,
        started_at, result_turn_id, ordinal, created_at, updated_at, completed_at, number, wave_id, wave_title, wave_started_at)
      VALUES
        ('two-gen', 'r1', 'c1', 'Two gen', 'work', NULL, NULL, '${targetJson}', 'task_only', 'ask', 'agent', 2, 'completed',
          NULL, NULL, NULL, NULL, 20000, NULL, 1, 1000, 23000, 23000, 1, 'w1', 'Two gen', 1000),
        ('pruned-done', 'r1', 'c2', 'Done', 'work', NULL, NULL, '${targetJson}', 'task_only', 'ask', 'agent', 1, 'completed',
          NULL, NULL, NULL, NULL, 1000, NULL, 2, 1000, 4500, 4500, 2, 'w1', 'Done', 1000),
        ('run', 'r1', 'c3', 'Run', 'work', NULL, NULL, '${targetJson}', 'task_only', 'ask', 'agent', 1, 'running',
          NULL, NULL, NULL, NULL, 2000, NULL, 3, 2000, 2000, NULL, 3, 'w1', 'Run', 2000);
  `);
  migrate(db, MIGRATIONS);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  const orchestrator = new Orchestrator(db);
  // Snapshot reads exact multi-generation total (7000 ms), plus fallback for pruned settled row (3500 ms) and 0 for running.
  assert.equal(orchestrator.readModel.task("two-gen")?.workMs, 7000);
  assert.equal(orchestrator.readModel.task("pruned-done")?.workMs, 3500);
  assert.equal(orchestrator.readModel.task("run")?.workMs, 0);
  // Event replay upcasts the exact same cumulative workMs at every step and ends at 7000 ms.
  const replayed = orchestrator.events.readAfter(0, 100);
  assert.deepEqual(
    replayed.map((e) => (e.type === "task.created" || e.type === "task.changed" ? e.payload.task.workMs : -1)),
    [0, 4000, 4000, 7000],
  );
});

test("migration 25 clears legacy started_at on a v24 follow-up still queued behind a busy child turn", async () => {
  const { Orchestrator } = await import("../orchestration/orchestrator.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 24));
  const target = { provider: "codex", model: "gpt", effort: null, speed: null, ultracode: false };
  const targetJson = JSON.stringify(target);
  const baseTask = {
    id: "q-task",
    requesterThreadId: "r1",
    childThreadId: "c1",
    title: "Queued",
    task: "work",
    context: null,
    projectId: null,
    target,
    contextMode: "task_only",
    permissionMode: "ask",
    writeScope: null,
    scopeCheck: null,
    source: "agent",
    summary: null,
    error: null,
    outerTaskId: null,
    outerGeneration: null,
    resultTurnId: null,
    ordinal: 1,
    number: 1,
    waveId: "w1",
    waveTitle: "Queued",
    waveStartedAt: 1000,
    createdAt: 1000,
  };
  const insertEvent = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)",
  );
  // Gen 1 completed (4000 ms); gen 2 follow-up queued at 10_000 while child is running a user turn (no gen-2 turn yet).
  insertEvent.run(
    "e1",
    "task.created",
    JSON.stringify({
      task: { ...baseTask, generation: 1, status: "running", startedAt: 1000, updatedAt: 1000, completedAt: null },
    }),
    1000,
  );
  insertEvent.run(
    "e2",
    "task.changed",
    JSON.stringify({
      task: { ...baseTask, generation: 1, status: "completed", startedAt: 1000, updatedAt: 5000, completedAt: 5000 },
    }),
    5000,
  );
  insertEvent.run(
    "e3",
    "task.changed",
    JSON.stringify({
      task: { ...baseTask, generation: 2, status: "running", startedAt: 10000, updatedAt: 10000, completedAt: null },
    }),
    10000,
  );
  db.exec(`
    INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model,
        permission_mode, archived_at, created_at, updated_at)
      VALUES
        ('r1', NULL, 'root', NULL, 'r1', 0, 'user', '${targetJson}', 'ask', NULL, 1000, 1000),
        ('c1', NULL, 'child', 'r1', 'r1', 1, 'delegation', '${targetJson}', 'ask', NULL, 1000, 1000);
    INSERT INTO tasks (id, requester_thread_id, child_thread_id, title, task, context, project_id, target,
        context_mode, permission_mode, source, generation, status, summary, error, outer_task_id, outer_generation,
        started_at, result_turn_id, ordinal, created_at, updated_at, completed_at, number, wave_id, wave_title, wave_started_at)
      VALUES
        ('q-task', 'r1', 'c1', 'Queued', 'work', NULL, NULL, '${targetJson}', 'task_only', 'ask', 'agent', 2, 'running',
          NULL, NULL, NULL, NULL, 10000, NULL, 1, 1000, 10000, NULL, 1, 'w1', 'Queued', 1000);
    INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, created_at, started_at)
      VALUES ('user-turn', 'c1', 2, 'running', 'user', '${targetJson}', 9000, 9000);
    INSERT INTO queue_entries (id, thread_id, text, position, steering, origin, task_id, generation, created_at)
      VALUES ('fu-entry', 'c1', 'follow up', 1, 0, 'agent', 'q-task', 2, 10000);
  `);
  migrate(db, MIGRATIONS);

  let clock = 30_000;
  const orchestrator = new Orchestrator(db, { now: () => clock });
  // Both snapshot and event replay agree that gen 2 is queued (startedAt: null, workMs: 4000).
  assert.equal(orchestrator.readModel.task("q-task")?.workMs, 4000);
  assert.equal(orchestrator.readModel.task("q-task")?.startedAt, null);
  const replayedBefore = orchestrator.events.readAfter(0, 100);
  const seq3Before = replayedBefore.find((e) => e.sequence === 3);
  assert.ok(seq3Before?.type === "task.changed");
  // Migration 32 appends a workspace baseline without changing any earlier event positions.
  assert.equal(replayedBefore.at(-1)?.type, "workspace.created");
  const lastBefore = replayedBefore.at(-2)!;
  assert.ok(lastBefore.type === "task.changed");
  assert.equal(lastBefore.payload.task.workMs, 4000);
  assert.equal(lastBefore.payload.task.startedAt, null);

  // User turn finishes at 30_000 → follow-up dequeues & starts at 30_000, finishes at 33_000 → total = 4000 + 3000 = 7000.
  orchestrator.dispatch({
    commandId: "finish-user",
    command: {
      type: "turn.markCompleted",
      threadId: "c1",
      turnId: "user-turn",
      status: "completed",
      error: null,
      usage: null,
    },
  });
  assert.equal(orchestrator.readModel.task("q-task")?.startedAt, 30_000);
  // Historical event seq=3 must upcast identically before and after dequeue (pure function of event history).
  const seq3After = orchestrator.events.readAfter(0, 100).find((e) => e.sequence === 3);
  assert.ok(seq3After?.type === "task.changed");
  assert.deepEqual(seq3After.payload.task, seq3Before.payload.task);

  const fuTurn = orchestrator.readModel.activeTurn("c1")!;
  clock = 33_000;
  orchestrator.dispatch({
    commandId: "finish-fu",
    command: {
      type: "turn.markCompleted",
      threadId: "c1",
      turnId: fuTurn.id,
      status: "completed",
      error: null,
      usage: null,
    },
  });
  assert.equal(orchestrator.readModel.task("q-task")?.workMs, 7000);
});

test("migration 25 settles finished turns and clears started_at on a v24 nested task waiting on a subtask", async () => {
  const { Orchestrator } = await import("../orchestration/orchestrator.ts");
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 24));
  const target = { provider: "codex", model: "gpt", effort: null, speed: null, ultracode: false };
  const targetJson = JSON.stringify(target);
  const outerTask = {
    id: "outer-task",
    requesterThreadId: "r1",
    childThreadId: "c-outer",
    title: "Outer",
    task: "delegate inner",
    context: null,
    projectId: null,
    target,
    contextMode: "task_only",
    permissionMode: "ask",
    writeScope: null,
    scopeCheck: null,
    source: "agent",
    generation: 1,
    status: "running",
    summary: null,
    error: null,
    outerTaskId: null,
    outerGeneration: null,
    startedAt: 10_000,
    resultTurnId: null,
    ordinal: 1,
    number: 1,
    waveId: "w1",
    waveTitle: "Outer",
    waveStartedAt: 10_000,
    createdAt: 10_000,
    updatedAt: 10_000,
    completedAt: null,
  };
  const innerTask = {
    ...outerTask,
    id: "inner-task",
    requesterThreadId: "c-outer",
    childThreadId: "c-inner",
    title: "Inner",
    task: "subwork",
    outerTaskId: "outer-task",
    outerGeneration: 1,
    startedAt: 11_000,
    ordinal: 2,
    number: 2,
    createdAt: 11_000,
    updatedAt: 11_000,
  };
  const insertEvent = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)",
  );
  // v24: outer ran turn 1 (10_000 → 12_000, 2000 ms), delegated inner at 11_000, and finished turn 1 while waiting on inner.
  insertEvent.run("e-outer", "task.created", JSON.stringify({ task: outerTask }), 10_000);
  insertEvent.run("e-inner", "task.created", JSON.stringify({ task: innerTask }), 11_000);
  db.exec(`
    INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model,
        permission_mode, archived_at, created_at, updated_at)
      VALUES
        ('r1', NULL, 'root', NULL, 'r1', 0, 'user', '${targetJson}', 'ask', NULL, 10000, 10000),
        ('c-outer', NULL, 'outer', 'r1', 'r1', 1, 'delegation', '${targetJson}', 'ask', NULL, 10000, 10000),
        ('c-inner', NULL, 'inner', 'c-outer', 'r1', 2, 'delegation', '${targetJson}', 'ask', NULL, 11000, 11000);
    INSERT INTO tasks (id, requester_thread_id, child_thread_id, title, task, context, project_id, target,
        context_mode, permission_mode, source, generation, status, summary, error, outer_task_id, outer_generation,
        started_at, result_turn_id, ordinal, created_at, updated_at, completed_at, number, wave_id, wave_title, wave_started_at)
      VALUES
        ('outer-task', 'r1', 'c-outer', 'Outer', 'delegate inner', NULL, NULL, '${targetJson}', 'task_only', 'ask', 'agent', 1, 'running',
          NULL, NULL, NULL, NULL, 10000, NULL, 1, 10000, 10000, NULL, 1, 'w1', 'Outer', 10000),
        ('inner-task', 'c-outer', 'c-inner', 'Inner', 'subwork', NULL, NULL, '${targetJson}', 'task_only', 'ask', 'agent', 1, 'running',
          NULL, NULL, 'outer-task', 1, 11000, NULL, 2, 11000, 11000, NULL, 2, 'w1', 'Outer', 10000);
    INSERT INTO turns (id, thread_id, ordinal, status, requested_by, model, task_id, generation, created_at, started_at, completed_at)
      VALUES
        ('outer-t1', 'c-outer', 1, 'completed', 'agent', '${targetJson}', 'outer-task', 1, 10000, 10000, 12000),
        ('inner-t1', 'c-inner', 1, 'running', 'agent', '${targetJson}', 'inner-task', 1, 11000, 11000, NULL);
  `);
  migrate(db, MIGRATIONS);

  // Offline 1 hour before recovery + wake-up.
  let clock = 3_612_000;
  const orchestrator = new Orchestrator(db, { now: () => clock });
  // Snapshot and event replay agree: outer banked 2000 ms and paused (startedAt: null).
  assert.equal(orchestrator.readModel.task("outer-task")?.workMs, 2000);
  assert.equal(orchestrator.readModel.task("outer-task")?.startedAt, null);
  const outerReplay = orchestrator.events
    .readAfter(0, 100)
    .filter((e) => (e.type === "task.created" || e.type === "task.changed") && e.payload.task.id === "outer-task");
  const lastOuter = outerReplay.at(-1)!;
  assert.ok(lastOuter.type === "task.changed");
  assert.equal(lastOuter.payload.task.workMs, 2000);
  assert.equal(lastOuter.payload.task.startedAt, null);

  // Host recovers after 1h downtime → inner interrupts & queues wake-up on outer; user resumes outer's queue at 3_612_000.
  orchestrator.dispatch({ commandId: "recover", command: { type: "host.recover" } });
  orchestrator.dispatch({ commandId: "resume-outer", command: { type: "queue.resume", threadId: "c-outer" } });
  assert.equal(orchestrator.readModel.task("outer-task")?.startedAt, 3_612_000);
  const wakeTurn = orchestrator.readModel.activeTurn("c-outer")!;
  clock = 3_613_000;
  orchestrator.dispatch({
    commandId: "finish-outer",
    command: {
      type: "turn.markCompleted",
      threadId: "c-outer",
      turnId: wakeTurn.id,
      status: "completed",
      error: null,
      usage: null,
    },
  });
  // Total outer work = 2000 ms (v24 turn 1) + 1000 ms (post-upgrade wake turn) = 3000 ms (NOT 3_603_000 ms).
  assert.equal(orchestrator.readModel.task("outer-task")?.workMs, 3000);
  const finalOuter = orchestrator.events
    .readAfter(0, 100)
    .filter((e) => (e.type === "task.created" || e.type === "task.changed") && e.payload.task.id === "outer-task")
    .at(-1)!;
  assert.ok(finalOuter.type === "task.changed");
  assert.equal(finalOuter.payload.task.workMs, 3000);
});

test("openDatabase refuses a future schema before changing its contents or journal mode", (t) => {
  const dir = makeTempDir("suco-future-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state.sqlite");
  const future = MIGRATIONS.length + 1;
  const db = new DatabaseSync(file);
  db.exec(
    `CREATE TABLE future_data (value TEXT); INSERT INTO future_data VALUES ('keep'); PRAGMA user_version=${future};`,
  );
  const journal = db.prepare("PRAGMA journal_mode").get();
  db.close();
  assert.throws(() => openDatabase(file), /newer than this Host/);
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(check.prepare("PRAGMA user_version").get()?.user_version, future);
    assert.deepEqual(check.prepare("PRAGMA journal_mode").get(), journal);
    assert.equal(check.prepare("SELECT value FROM future_data").get()?.value, "keep");
  } finally {
    check.close();
  }
});

test("migration 30 adds isolated device grants to a fresh or v29 database without rewriting existing metadata", () => {
  for (const version of [0, 29]) {
    const db = new DatabaseSync(":memory:");
    try {
      if (version) {
        migrate(db, MIGRATIONS.slice(0, version));
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 29);
        db.exec("INSERT INTO host_meta VALUES('environment_id','preserve')");
        assert.deepEqual(columns(db, "device_sessions"), []);
      }
      migrate(db, MIGRATIONS.slice(0, 30));
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 30);
      if (version)
        assert.equal(db.prepare("SELECT value FROM host_meta WHERE key='environment_id'").get()?.value, "preserve");
      assert.deepEqual(columns(db, "device_sessions"), [
        "session_id",
        "subject_id",
        "device_id",
        "device_name",
        "environment_id",
        "scopes",
        "auth_version",
        "token_hash",
        "attachment_token_hash",
        "created_at",
        "expires_at",
        "revoked_at",
        "last_seen_at",
      ]);
      assert.deepEqual(columns(db, "pairing_codes"), [
        "pairing_id",
        "code_hash",
        "subject_id",
        "scopes",
        "environment_id",
        "created_at",
        "expires_at",
        "consumed_at",
        "revoked_at",
        "attempts",
      ]);
    } finally {
      db.close();
    }
  }
});

test("migration 31 preserves v30 bytes, unowned legacy receipts and pending history on upgrade", async () => {
  const source = readFileSync(new URL("./migrations.ts", import.meta.url), "utf8");
  const v30 = source.slice(0, source.indexOf("  // 31:")) + "];\n";
  assert.equal(
    createHash("sha256").update(v30).digest("hex"),
    "4d662fc5a9939e6b2a64e10c1d7831914ba26806527ce81da9bfba0a50704631",
  );
  for (const upgrading of [false, true]) {
    const db = new DatabaseSync(":memory:");
    try {
      if (upgrading) {
        migrate(db, MIGRATIONS.slice(0, 30));
        db.exec(`INSERT INTO command_receipts(command_id,command_type,committed_at) VALUES('legacy','thread.create',1);
          INSERT INTO runtime_requests(id,thread_id,ordinal,request,status,created_at) VALUES ('r','t',1,'{}','pending',1)`);
      }
      migrate(db, MIGRATIONS.slice(0, 31));
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 31);
      for (const column of ["actor_id", "command_digest"]) assert.ok(columns(db, "command_receipts").includes(column));
      for (const column of ["runtime_instance_id", "pending_version"])
        assert.ok(columns(db, "runtime_requests").includes(column));
      if (!upgrading) continue;
      const receipt = db.prepare("SELECT * FROM command_receipts").get()!;
      assert.equal(receipt.actor_id, null);
      assert.equal(receipt.command_digest, null);
      const request = db.prepare("SELECT * FROM runtime_requests").get()!;
      assert.equal(request.runtime_instance_id, null);
      assert.equal(request.pending_version, 1);
      assert.throws(() => db.exec("UPDATE runtime_requests SET pending_version=0"), /CHECK/);
    } finally {
      db.close();
    }
  }
});

test("migration 33 adds strict capture tables without changing migrations 1–32 or inventing history", () => {
  const previous = readFileSync(new URL("./migrations.ts", import.meta.url), "utf8").replace(
    /  \/\/ 33:[\s\S]*?(?=^\];)/m,
    "",
  );
  assert.equal(
    createHash("sha256").update(previous).digest("hex"),
    "5f57b5d5f7c060bd40862bdec2cf05eb93b348c01f7f074567847c6a7139a74e",
  );
  for (const version of [0, 32]) {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, version));
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, version);
      migrate(db, MIGRATIONS.slice(0, 33));
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 33);
      for (const table of ["turn_change_sets", "turn_file_changes"]) {
        assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name=?").get(table)?.strict, 1);
        assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
      }
    } finally {
      db.close();
    }
  }
});

test("migration 34 preserves v33 bytes and creates strict restore evidence on fresh and upgraded databases", () => {
  const previous = readFileSync(new URL("./migrations.ts", import.meta.url), "utf8").replace(
    /  \/\/ 34:[\s\S]*?(?=^\];)/m,
    "",
  );
  assert.equal(
    createHash("sha256").update(previous).digest("hex"),
    "5777828efcc62d7019dbe8f317fb5939e43548dd1ad3d375ffee2368cc3748ab",
  );
  for (const version of [0, 33]) {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, version));
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, version);
      migrate(db, MIGRATIONS.slice(0, 34));
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 34);
      for (const table of ["restore_plans", "restore_plan_files"]) {
        assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name=?").get(table)?.strict, 1);
        assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0);
      }
    } finally {
      db.close();
    }
  }
});

test("migration 35 freezes 1–34 byte for byte and builds strict resource tables on empty and v34 databases", () => {
  const previous = readFileSync(new URL("./migrations.ts", import.meta.url), "utf8").replace(
    /  \/\/ 35:[\s\S]*?(?=^\];)/m,
    "",
  );
  assert.equal(
    createHash("sha256").update(previous).digest("hex"),
    "d6f0d21263d71d6296dc445a29d4d7c67cc92cb8ca9043b20ccfe3f47295d872",
  );
  for (const version of [0, 34]) {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, version));
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, version);
      migrate(db, MIGRATIONS.slice(0, 35));
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 35);
      for (const name of [
        "blobs",
        "manifests",
        "manifest_entries",
        "artifacts",
        "artifact_revisions",
        "user_inputs",
        "resource_edit_pins",
        "workspace_snapshots",
        "artifact_uploads",
        "annotations",
        "preview_sessions",
      ])
        assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name=?").get(name)?.strict, 1);
      assert.ok(columns(db, "queue_entries").includes("resources"));
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.throws(() => db.exec("INSERT INTO blobs VALUES('e',lower(hex(randomblob(31))),0,1)"), /CHECK/);
    } finally {
      db.close();
    }
  }
});

test("the runtime never upgrades a v34 environment, even before its first message", (t) => {
  const dir = makeTempDir("suco-preserve-v34-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state.sqlite");
  const db = new DatabaseSync(file);
  migrate(db, MIGRATIONS.slice(0, 34));
  const id = db.prepare("SELECT value FROM host_meta WHERE key='environment_id'").get()?.value;
  db.close();
  assert.throws(() => openDatabase(file), /separate data directory/);
  const previous = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(previous.prepare("PRAGMA user_version").get()?.user_version, 34);
    assert.equal(previous.prepare("SELECT value FROM host_meta WHERE key='environment_id'").get()?.value, id);
  } finally {
    previous.close();
  }
});

test("migration 36 preserves 1–35 byte for byte and adds strict worktree operations on fresh and upgraded databases", () => {
  const previous = readFileSync(new URL("./migrations.ts", import.meta.url), "utf8").replace(
    /  \/\/ 36:[\s\S]*?(?=^\];)/m,
    "",
  );
  assert.equal(
    createHash("sha256").update(previous).digest("hex"),
    "a393ea9c2e1533719cd6e49bfabbfebc6f848e94f5046892ff72d11230d90b21",
  );
  for (const version of [0, 35]) {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, version));
      if (version)
        db.exec(
          "INSERT INTO workspaces(id,environment_id,project_id,kind,path,version,created_at,updated_at) VALUES('w','e','p','local','/repo',1,0,0)",
        );
      migrate(db, MIGRATIONS.slice(0, 36));
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 36);
      for (const name of ["workspaces", "worktree_operations"]) {
        assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name=?").get(name)?.strict, 1);
      }
      if (version) {
        assert.deepEqual(
          { ...db.prepare("SELECT checkout_id,managed,delivery_state FROM workspaces").get() },
          { checkout_id: null, managed: 0, delivery_state: "active" },
        );
        assert.throws(() => db.exec("UPDATE workspaces SET managed=1"), /CHECK/);
      }
    } finally {
      db.close();
    }
  }
});
