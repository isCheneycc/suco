import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Command, OrchestrationSnapshot } from "@suco/protocol";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { makeTempDir } from "../temp.ts";
import { environmentId, migrate, openDatabase } from "./db.ts";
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
  const { ReadModel } = await import("../orchestration/readModel.ts");
  const { EventStore } = await import("../orchestration/eventStore.ts");
  const read = new ReadModel(db);
  const events = new EventStore(db);
  // Snapshot reads exact multi-generation total (7000 ms), plus fallback for pruned settled row (3500 ms) and 0 for running.
  assert.equal(read.task("two-gen")?.workMs, 7000);
  assert.equal(read.task("pruned-done")?.workMs, 3500);
  assert.equal(read.task("run")?.workMs, 0);
  // Event replay upcasts the exact same cumulative workMs at every step and ends at 7000 ms.
  const replayed = events.readAfter(0, 100);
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

test("migration 38 upgrades v37 cleanly, adds expected_permission_mode columns, and passes quick_check", () => {
  for (const startVersion of [0, 37]) {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, startVersion));
      migrate(db, MIGRATIONS);
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, MIGRATIONS.length);
      assert.ok(columns(db, "queue_entries").includes("expected_permission_mode"));
      assert.ok(columns(db, "turns").includes("expected_permission_mode"));
      assert.ok(columns(db, "threads").includes("promoted_from_side_id"));
      const check = db.prepare("PRAGMA quick_check").get() as { quick_check: string };
      assert.equal(check.quick_check, "ok");
    } finally {
      db.close();
    }
  }
});

test("A-01 (db): openDatabase rejects missing DB with WAL/SHM, empty or non-regular files, user_version=0 files, and missing core tables", (t) => {
  const root = makeTempDir("suco-a01-db-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Missing DB with leftover -wal or -shm
  for (const suffix of ["-wal", "-shm"]) {
    const dir = join(root, `sidecar${suffix}`);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state.sqlite");
    writeFileSync(`${dbPath}${suffix}`, "sidecar-bytes");
    assert.throws(() => openDatabase(dbPath), /WAL\/SHM/);
    assert.equal(existsSync(dbPath), false, "must not create state.sqlite");
    assert.equal(readFileSync(`${dbPath}${suffix}`, "utf8"), "sidecar-bytes");
  }

  // 2. 0-byte database file
  {
    const dbPath = join(root, "zero.sqlite");
    writeFileSync(dbPath, "");
    assert.throws(() => openDatabase(dbPath), /empty/);
    assert.equal(readFileSync(dbPath).byteLength, 0);
  }

  // 3. Non-regular path (directory)
  {
    const dbPath = join(root, "dir.sqlite");
    mkdirSync(dbPath);
    assert.throws(() => openDatabase(dbPath), /not a regular file/);
  }

  // 4. Existing SQLite file with user_version = 0
  {
    const dbPath = join(root, "v0.sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec("CREATE TABLE foreign_table (id INTEGER PRIMARY KEY);");
    raw.close();
    assert.throws(() => openDatabase(dbPath), /user_version = 0/);
  }

  // 5. v38 DB missing core table (host_meta)
  {
    const dbPath = join(root, "corrupt-v38.sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`PRAGMA user_version = ${MIGRATIONS.length}; CREATE TABLE events (sequence INTEGER PRIMARY KEY);`);
    raw.close();
    assert.throws(() => openDatabase(dbPath), /missing core tables/);
  }
});

test("A-01 (db): environmentId refuses generating a new identity when business data exists and rejects cross-environment rows", () => {
  // 1. Missing host_meta.environment_id while workspaces already has data -> throws with zero writes
  {
    const db = openDatabase(":memory:");
    try {
      const env = environmentId(db);
      db.prepare(
        "INSERT INTO workspaces(id,environment_id,project_id,kind,path,version,created_at,updated_at) VALUES('w1',?,NULL,'scratch','/tmp/s',1,1,1)",
      ).run(env);
      db.prepare("DELETE FROM host_meta WHERE key = 'environment_id'").run();
      assert.throws(() => environmentId(db), /environment_id is missing.*workspaces/);
      assert.equal(
        db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get(),
        undefined,
        "must not write a new environment_id",
      );
    } finally {
      db.close();
    }
  }

  // 2. Stored environment_id mismatches a row in workspaces or blobs -> throws
  {
    const db = openDatabase(":memory:");
    try {
      const env = environmentId(db);
      const otherEnv = "11111111-1111-4111-8111-111111111111";
      assert.notEqual(env, otherEnv);
      db.prepare(
        "INSERT INTO workspaces(id,environment_id,project_id,kind,path,version,created_at,updated_at) VALUES('w-other',?,NULL,'scratch','/tmp/o',1,1,1)",
      ).run(otherEnv);
      assert.throws(() => environmentId(db), /environment identity mismatch.*workspaces/);
    } finally {
      db.close();
    }
  }
});

function schemaShape(db: DatabaseSync) {
  const tables = (
    db
      .prepare("SELECT name, type, strict FROM pragma_table_list WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string; type: string; strict: number }>
  ).map((t) => ({ name: t.name, type: t.type, strict: t.strict }));
  const columnsByTable = Object.fromEntries(
    tables
      .filter((t) => t.type === "table")
      .map((t) => [
        t.name,
        (
          db.prepare(`PRAGMA table_info(${t.name})`).all() as Array<{
            name: string;
            type: string;
            notnull: number;
            dflt_value: string | null;
            pk: number;
          }>
        ).map((c) => ({
          name: c.name,
          type: c.type,
          notnull: c.notnull,
          dflt_value: c.dflt_value,
          pk: c.pk,
        })),
      ]),
  );
  const indexes = (
    db
      .prepare(
        "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string; tbl_name: string; sql: string }>
  ).map((r) => ({ name: r.name, tbl_name: r.tbl_name, sql: r.sql }));
  const views = (
    db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'view' ORDER BY name").all() as Array<{
      name: string;
      sql: string;
    }>
  ).map((r) => ({ name: r.name, sql: r.sql }));
  return { tables, columnsByTable, indexes, views };
}

test("A-05: real file databases with historical data upgrade cleanly from v35, v36, and v37 to latest with schema parity, integrity, idempotency, rollback safety, and downgrade refusal", async () => {
  const { ReadModel } = await import("../orchestration/readModel.ts");
  const { EventStore } = await import("../orchestration/eventStore.ts");

  const freshRef = openDatabase(":memory:");
  const expectedShape = schemaShape(freshRef);
  freshRef.close();
  assert.ok(
    expectedShape.views.some((v) => v.name === "captured_touches"),
    "reference schema includes captured_touches view",
  );

  const dir = makeTempDir("suco-a05-upgrade-");
  try {
    const envId = "44444444-4444-4444-8444-444444444444";
    const hmacKey = "a".repeat(64);
    const blobDigest = "b".repeat(64);
    const modelJson = JSON.stringify({
      provider: "codex",
      model: "gpt-6",
      effort: null,
      speed: null,
      ultracode: false,
    });
    const targetJson = modelJson;
    const inputRef = {
      kind: "user_input",
      environmentId: envId,
      inputId: "in-1",
      name: "note.txt",
      size: 5,
      blobDigest,
      mime: "text/plain",
      mediaKind: "file",
    };

    for (const startVersion of [35, 36, 37] as const) {
      const dbFile = join(dir, `history-v${startVersion}.sqlite`);
      const seed = new DatabaseSync(dbFile);
      try {
        seed.exec("PRAGMA foreign_keys = ON;");
        migrate(seed, MIGRATIONS.slice(0, startVersion));

        // 1. Identity & legacy unversioned settings (with titleModel="auto")
        seed.prepare("INSERT INTO host_meta(key, value) VALUES ('environment_id', ?)").run(envId);
        seed.prepare("INSERT INTO host_meta(key, value) VALUES ('cursor_hmac_key', ?)").run(hmacKey);
        seed.prepare("INSERT INTO settings(id, value) VALUES (1, ?)").run(
          JSON.stringify({
            defaultPermissionMode: "plan",
            retention: "90",
            disabledProviders: ["codex"],
            onboarded: true,
            titleModel: "auto",
          }),
        );

        // 2. Workspaces, projects, groups
        seed
          .prepare(
            "INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run("w-local", envId, "p1", "local", "/repo/demo", 1, 1000, 1000);
        seed
          .prepare(
            "INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run("w-scratch", envId, null, "scratch", "/tmp/scratch/t-arch", 1, 1000, 1000);
        if (startVersion >= 36) {
          seed
            .prepare(
              `INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, source_workspace_id, base_ref, branch, checkout_id, managed, delivery_state, created_at, updated_at)
               VALUES (?, ?, ?, 'worktree', ?, 1, 'w-local', 'main', 'feat/demo', 'chk-1', 1, 'active', 1000, 1000)`,
            )
            .run("w-wt", envId, "p1", "/data/worktrees/w-wt");
          seed
            .prepare(
              `INSERT INTO worktree_operations(operation_id, command_id, environment_id, workspace_id, source_workspace_id, common_git_dir_key, kind, branch, base_ref, target_path, status, actor_id, created_at, updated_at)
               VALUES ('op-1', 'cmd-wt-1', ?, 'w-wt', 'w-local', 'git-key-1', 'create', 'feat/demo', 'main', '/data/worktrees/w-wt', 'committed', 'host', 1000, 1000)`,
            )
            .run(envId);
        }
        seed
          .prepare(
            "INSERT INTO projects(id, name, path, default_workspace_id, created_at, updated_at) VALUES ('p1', 'Demo', '/repo/demo', 'w-local', 1000, 1000)",
          )
          .run();
        seed.prepare("INSERT INTO groups(id, name, created_at, updated_at) VALUES ('g1', '工作组', 1000, 1000)").run();

        // 3. Threads (main, archived, delegated child, side chat)
        seed
          .prepare(
            `INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, group_id, created_at, updated_at)
             VALUES ('t-main', 'w-local', 'p1', 'Main Thread', NULL, 't-main', 0, 'user', ?, 'ask', 'g1', 1000, 2000)`,
          )
          .run(modelJson);
        seed
          .prepare(
            `INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, archived_at, created_at, updated_at)
             VALUES ('t-arch', 'w-scratch', NULL, 'Archived Thread', NULL, 't-arch', 0, 'user', ?, 'ask', 5000, 1000, 5000)`,
          )
          .run(modelJson);
        seed
          .prepare(
            `INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
             VALUES ('t-child', 'w-local', 'p1', 'Delegated Child', 't-main', 't-main', 1, 'delegation', ?, 'ask', 1500, 1800)`,
          )
          .run(modelJson);
        seed
          .prepare(
            `INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, side_anchor, created_at, updated_at)
             VALUES ('t-side', 'w-local', 'p1', '', 't-main', 't-main', 0, 'side', ?, 'plan', ?, 1600, 1600)`,
          )
          .run(
            modelJson,
            JSON.stringify({
              openedAt: 1600,
              throughTurnId: "u1",
              throughTurnOrdinal: 1,
              throughOrdinal: 2,
              runningTurnId: null,
              mainRunningPartial: null,
              mainNativeId: null,
              claudeMessageUuid: null,
              codexLastTurnId: null,
              nativeCut: null,
              contextAfter: 0,
            }),
          );

        // 4. Turns, items, queue, native bindings, tasks, resources, events
        seed
          .prepare(
            `INSERT INTO turns(id, workspace_id, workspace_version, thread_id, ordinal, status, requested_by, model, created_at, started_at, completed_at, conversation)
             VALUES ('u1', 'w-local', 1, 't-main', 1, 'completed', 'user', ?, 1100, 1110, 1200, 'codex-native-main')`,
          )
          .run(modelJson);
        seed
          .prepare("INSERT INTO blobs(environment_id, digest, size, created_at) VALUES (?, ?, 5, 1000)")
          .run(envId, blobDigest);
        seed
          .prepare(
            `INSERT INTO user_inputs(id, environment_id, blob_digest, media_kind, name, mime, size, state, created_at, committed_at, expires_at, actor_id)
             VALUES ('in-1', ?, ?, 'file', 'note.txt', 'text/plain', 5, 'committed', 1000, 1100, NULL, 'host')`,
          )
          .run(envId, blobDigest);
        seed
          .prepare(
            `INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
             VALUES ('i1', 't-main', 'u1', 1, 'user_message', ?, 1100, 1100)`,
          )
          .run(
            JSON.stringify({
              text: "hello from history",
              resources: [inputRef],
              origin: "user",
              taskId: null,
              references: [],
            }),
          );
        seed
          .prepare(
            `INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
             VALUES ('i2', 't-main', 'u1', 2, 'assistant_message', ?, 1200, 1200)`,
          )
          .run(JSON.stringify({ text: "historical reply" }));
        seed
          .prepare(
            `INSERT INTO queue_entries(id, thread_id, text, resources, position, steering, paused_at, pause_reason, created_at, origin, task_id, generation, message_references, guest)
             VALUES ('q1', 't-main', 'queued follow-up', '[]', 1, 0, NULL, NULL, 1300, 'user', NULL, NULL, '[]', NULL)`,
          )
          .run();
        seed
          .prepare(
            "INSERT INTO provider_threads(thread_id, provider, native_thread_id, updated_at) VALUES ('t-main', 'codex', 'codex-native-main', 1000), ('t-arch', 'codex', 'codex-native-arch', 1000)",
          )
          .run();
        seed
          .prepare(
            "INSERT INTO guest_threads(thread_id, provider, model, native_thread_id, updated_at) VALUES ('t-main', 'codex', 'gpt-guest', 'codex-native-guest', 1000)",
          )
          .run();
        seed
          .prepare(
            `INSERT INTO tasks(id, requester_thread_id, child_thread_id, title, task, context, project_id, target, context_mode, permission_mode, source, generation, status, summary, error, outer_task_id, outer_generation, started_at, result_turn_id, ordinal, created_at, updated_at, completed_at, number, wave_id, wave_title, wave_started_at, work_ms)
             VALUES ('task-1', 't-main', 't-child', 'Subtask', 'do work', NULL, 'p1', ?, 'task_only', 'ask', 'agent', 1, 'completed', 'done', NULL, NULL, NULL, 1500, NULL, 3, 1500, 1800, 1800, 1, 'wave-1', 'Subtask', 1500, 300)`,
          )
          .run(targetJson);

        // Historical v35 workspace.created event without v36 checkoutId/managed/deliveryState fields
        seed
          .prepare("INSERT INTO events(event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)")
          .run(
            "ev-w-local",
            "workspace.created",
            JSON.stringify({
              workspace: {
                id: "w-local",
                environmentId: envId,
                projectId: "p1",
                kind: "local",
                path: "/repo/demo",
                version: 1,
                sourceWorkspaceId: null,
                baseRef: null,
                branch: null,
                createdAt: 1000,
                updatedAt: 1000,
              },
            }),
            1000,
          );
        seed
          .prepare("INSERT INTO events(event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)")
          .run(
            "ev-p1",
            "project.created",
            JSON.stringify({
              project: {
                id: "p1",
                name: "Demo",
                path: "/repo/demo",
                defaultWorkspaceId: "w-local",
                createdAt: 1000,
                updatedAt: 1000,
              },
            }),
            1000,
          );

        if (startVersion >= 37) {
          seed.prepare("INSERT INTO codex_archives(native_thread_id) VALUES ('codex-native-arch')").run();
        }
      } finally {
        seed.close();
      }

      // Upgrade real file DB via openDatabase()
      const db = openDatabase(dbFile);
      try {
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, MIGRATIONS.length);
        assert.equal(environmentId(db), envId);
        assert.equal(db.prepare("SELECT value FROM host_meta WHERE key = 'cursor_hmac_key'").get()?.value, hmacKey);

        // ReadModel, EventStore, and OrchestrationSnapshot parse cleanly
        const read = new ReadModel(db);
        const eventStore = new EventStore(db);
        const snap = OrchestrationSnapshot.parse(read.snapshot());
        assert.equal(snap.projects.length, 1);
        assert.equal(snap.groups.length, 1);
        assert.equal(snap.threads.length, 4);
        assert.equal(snap.queue.length, 1);
        assert.equal(snap.tasks.length, 1);

        // Settings & legacy titleModel="auto" preserved
        assert.equal(snap.settings.titleModel, null);
        assert.equal(snap.settings.retention, "90");
        assert.equal(snap.settings.defaultPermissionMode, "plan");
        assert.deepEqual(snap.settings.disabledProviders, ["codex"]);
        assert.equal(snap.settings.onboarded, true);

        // History, bindings, and historical events readable
        const history = read.history("t-main", null, 50);
        assert.equal(history.turns.length, 1);
        assert.equal(history.items.length, 2);
        assert.equal(read.nativeThreadId("t-main", "codex"), "codex-native-main");
        assert.equal(read.nativeThreadId("t-main", "codex", "gpt-guest"), "codex-native-guest");
        const replayedEvents = eventStore.readAfter(0, 100);
        assert.equal(replayedEvents.length, 2);
        assert.equal(replayedEvents[0]?.type, "workspace.created");
        if (replayedEvents[0]?.type === "workspace.created") {
          assert.equal(replayedEvents[0].payload.workspace.managed, false);
          assert.equal(replayedEvents[0].payload.workspace.deliveryState, "active");
        }

        // New column defaults & ownership invariants
        const wLocal = read.workspace("w-local")!;
        assert.equal(wLocal.checkoutId, null);
        assert.equal(wLocal.managed, false);
        assert.equal(wLocal.deliveryState, "active");
        if (startVersion >= 36) {
          const wWt = read.workspace("w-wt")!;
          assert.equal(wWt.managed, true);
          assert.equal(wWt.checkoutId, "chk-1");
          assert.equal(wWt.deliveryState, "active");
          assert.equal(db.prepare("SELECT count(*) n FROM worktree_operations").get()?.n, 1);
        }
        const archivedOwned = (
          db.prepare("SELECT native_thread_id FROM codex_archives ORDER BY native_thread_id").all() as Array<{
            native_thread_id: string;
          }>
        ).map((r) => r.native_thread_id);
        assert.deepEqual(
          archivedOwned,
          startVersion >= 37 ? ["codex-native-arch"] : [],
          `v${startVersion}: existing bindings must never gain unowned archive ownership`,
        );
        assert.equal(read.queueEntry("q1")?.expectedPermissionMode, undefined);
        assert.equal(read.turn("u1")?.expectedPermissionMode, undefined);
        assert.equal(read.thread("t-child")?.promotedFromSideId, undefined);

        // Exact schema parity with fresh DB
        assert.deepEqual(schemaShape(db), expectedShape, `v${startVersion} schema must match fresh v38 DB exactly`);

        // SQLite integrity checks
        assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
        assert.equal((db.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check, "ok");
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

        // Idempotency: repeated migrate() is a no-op
        migrate(db, MIGRATIONS);
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, MIGRATIONS.length);

        // Old Host refuses newer schema (migrate with v37 slice)
        assert.throws(() => migrate(db, MIGRATIONS.slice(0, 37)), /newer than this Host/);

        // Failed migration transaction rollback leaves user_version, data, and integrity intact
        assert.throws(
          () =>
            migrate(db, [
              ...MIGRATIONS,
              (d) => {
                d.exec("UPDATE threads SET title = 'CORRUPTED' WHERE id = 't-main'");
                throw new Error("simulated migration crash");
              },
            ]),
          /simulated migration crash/,
        );
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, MIGRATIONS.length);
        assert.equal(read.thread("t-main")?.title, "Main Thread");
        assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
      } finally {
        db.close();
      }

      // Reopening upgraded file DB is idempotent
      const reopened = openDatabase(dbFile);
      try {
        assert.equal(environmentId(reopened), envId);
        assert.equal(new ReadModel(reopened).thread("t-main")?.title, "Main Thread");
      } finally {
        reopened.close();
      }

      // Future schema file DB is refused by openDatabase without modifying the file
      const futureFile = join(dir, `future-from-v${startVersion}.sqlite`);
      copyFileSync(dbFile, futureFile);
      const bump = new DatabaseSync(futureFile);
      bump.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
      bump.close();
      const digestBefore = createHash("sha256").update(readFileSync(futureFile)).digest("hex");
      assert.throws(() => openDatabase(futureFile), /newer than this Host/);
      assert.equal(createHash("sha256").update(readFileSync(futureFile)).digest("hex"), digestBefore);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration 42 indexes existing queue and item resources and follows removal", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, MIGRATIONS.slice(0, 41));
    const ref = { kind: "user_input", environmentId: "env", inputId: "file" };
    db.prepare(
      "INSERT INTO queue_entries (id,thread_id,text,position,created_at,resources) VALUES ('q','t','message',0,1,?)",
    ).run(JSON.stringify([ref]));
    db.prepare(
      "INSERT INTO items(id,thread_id,turn_id,ordinal,kind,content,created_at,updated_at) VALUES ('i','t','u',1,'user_message',?,1,1)",
    ).run(JSON.stringify({ resources: [ref] }));
    migrate(db, MIGRATIONS);
    assert.deepEqual(
      db
        .prepare("SELECT owner_kind FROM resource_pins ORDER BY owner_kind")
        .all()
        .map((r) => r.owner_kind),
      ["item", "queue"],
    );
    db.exec("DELETE FROM queue_entries; UPDATE items SET thread_id='promoted';");
    assert.equal(db.prepare("SELECT thread_id FROM resource_pins").get()?.thread_id, "promoted");
    db.exec("DELETE FROM items");
    assert.equal(db.prepare("SELECT count(*) n FROM resource_pins").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("migration 43 backfills items_fts for existing v42 messages and keeps triggers synced", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, MIGRATIONS.slice(0, 42));
    db.prepare(
      "INSERT INTO items(id,thread_id,turn_id,ordinal,kind,content,created_at,updated_at) VALUES ('i1','t','u',1,'assistant_message',?,1,1)",
    ).run(JSON.stringify({ kind: "assistant_message", text: "历史回填全文索引验证" }));
    db.prepare(
      "INSERT INTO items(id,thread_id,turn_id,ordinal,kind,content,created_at,updated_at) VALUES ('i2','t','u',2,'tool_call',?,2,2)",
    ).run(JSON.stringify({ kind: "tool_call", text: "历史回填全文索引验证" }));
    migrate(db, MIGRATIONS);
    assert.equal(db.prepare("SELECT count(*) n FROM items_fts WHERE items_fts MATCH '\"回填全\"'").get()?.n, 1);
    db.prepare("DELETE FROM items WHERE id = 'i1'").run();
    assert.equal(db.prepare("SELECT count(*) n FROM items_fts WHERE items_fts MATCH '\"回填全\"'").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("migration 44 adds composer_stashes and stash_resource_pins while preserving existing resource_pins triggers", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, MIGRATIONS.slice(0, 43));
    const itemRef = { kind: "user_input", environmentId: "env", inputId: "item-file" };
    const stashRef = { kind: "user_input", environmentId: "env", inputId: "stash-file" };
    db.prepare(
      "INSERT INTO items(id,thread_id,turn_id,ordinal,kind,content,created_at,updated_at) VALUES ('i1','t','u',1,'user_message',?,1,1)",
    ).run(JSON.stringify({ resources: [itemRef] }));
    assert.equal(db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind='item'").get()?.n, 1);

    migrate(db, MIGRATIONS);

    // Existing row survived rebuild, and existing triggers on `items` still target `resource_pins`.
    assert.equal(db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind='item'").get()?.n, 1);
    db.prepare("DELETE FROM items WHERE id = 'i1'").run();
    assert.equal(db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind='item'").get()?.n, 0);

    // Stash and grace pin triggers maintain `resource_pins` with owner_kind 'stash' / 'stash_grace'.
    db.prepare(
      `INSERT INTO composer_stashes (id, doc_json, text, resources, source_kind, source_thread_id, source_project_id,
        source_title, source_workspace_key, created_at)
       VALUES ('s1', '{"source":false,"json":{"type":"doc"}}', 'hello', ?, 'thread', 't', NULL, 'T', NULL, 10)`,
    ).run(JSON.stringify([stashRef]));
    assert.equal(
      db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind='stash' AND owner_id='s1'").get()?.n,
      1,
    );
    db.prepare("DELETE FROM composer_stashes WHERE id = 's1'").run();
    assert.equal(db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind='stash'").get()?.n, 0);

    db.prepare("INSERT INTO stash_resource_pins (resource_key, ref, expires_at) VALUES ('k1', ?, 100)").run(
      JSON.stringify(stashRef),
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind='stash_grace' AND owner_id='k1'").get()?.n,
      1,
    );
    db.prepare("DELETE FROM stash_resource_pins WHERE resource_key = 'k1'").run();
    assert.equal(db.prepare("SELECT count(*) n FROM resource_pins WHERE owner_kind='stash_grace'").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("migration 46 adds nullable queue_entries.ui_action while preserving existing queued rows", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, MIGRATIONS.slice(0, 45));
    db.prepare(
      `INSERT INTO queue_entries (id, thread_id, text, resources, position, steering, created_at)
       VALUES ('q-legacy', 't1', 'legacy queued text', '[]', 1, 0, 1000)`,
    ).run();

    migrate(db, MIGRATIONS);

    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const cols = db.prepare("PRAGMA table_info(queue_entries)").all() as { name: string }[];
    assert.ok(cols.some((c) => c.name === "ui_action"));
    const legacy = db.prepare("SELECT id, text, ui_action FROM queue_entries WHERE id = 'q-legacy'").get() as {
      id: string;
      text: string;
      ui_action: string | null;
    };
    assert.deepEqual({ ...legacy }, { id: "q-legacy", text: "legacy queued text", ui_action: null });
  } finally {
    db.close();
  }
});

test("migration 48 adds nullable queue_entries.question_reply while preserving existing queued rows", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, MIGRATIONS.slice(0, 47));
    db.prepare(
      `INSERT INTO queue_entries (id, thread_id, text, resources, position, steering, created_at)
       VALUES ('q-pre48', 't1', 'queued before 48', '[]', 1, 0, 2000)`,
    ).run();

    migrate(db, MIGRATIONS);

    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    const cols = db.prepare("PRAGMA table_info(queue_entries)").all() as { name: string }[];
    assert.ok(cols.some((c) => c.name === "question_reply"));
    const legacy = db.prepare("SELECT id, text, question_reply FROM queue_entries WHERE id = 'q-pre48'").get() as {
      id: string;
      text: string;
      question_reply: string | null;
    };
    assert.deepEqual({ ...legacy }, { id: "q-pre48", text: "queued before 48", question_reply: null });
    // Re-running migrate is idempotent.
    migrate(db, MIGRATIONS);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  } finally {
    db.close();
  }
});

test("migration 49 backfills <= 200 historical UI/blocks messages synchronously while preserving plain and user code messages", async () => {
  const { isItemsFtsReady } = await import("../search/ftsBackfill.ts");
  const { searchMessages } = await import("../search/messages.ts");
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, MIGRATIONS.slice(0, 48));
    const model = JSON.stringify({ provider: "codex", model: "gpt", effort: null, speed: null, ultracode: false });
    db.prepare(
      `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
       VALUES ('t1', 'w1', NULL, 'Main', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
    ).run(model);
    const ins = db.prepare(
      "INSERT INTO items(id,thread_id,turn_id,ordinal,kind,content,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
    );
    ins.run(
      "plain-1",
      "t1",
      "u1",
      1,
      "assistant_message",
      JSON.stringify({ kind: "assistant_message", text: "普通历史回复 plainKeep" }),
      1001,
      1001,
    );
    ins.run(
      "ui-1",
      "t1",
      "u1",
      2,
      "assistant_message",
      JSON.stringify({
        kind: "assistant_message",
        text: '```suco-ui\n{"initialState":{"mode":"fast"},"fallbackText":"LegacyCard Summary","title":"LegacyCard ({{mode}})","root":{"type":"metric","label":"Mem","value":"42 MB"}}\n```',
      }),
      1002,
      1002,
    );
    ins.run(
      "blk-1",
      "t1",
      "u1",
      3,
      "assistant_message",
      JSON.stringify({
        kind: "assistant_message",
        text: "",
        blocks: [{ type: "vendor.map", version: 1, payload: { secretHash: "zz99" }, fallbackText: "LegacyBlockText" }],
      }),
      1003,
      1003,
    );
    ins.run(
      "user-code",
      "t1",
      "u1",
      4,
      "user_message",
      JSON.stringify({
        kind: "user_message",
        text: '```suco-ui\n{"initialState":{"userOnly":"KeepRawCode"}}\n```',
        resources: [],
        origin: "user",
        taskId: null,
        references: [],
      }),
      1004,
      1004,
    );

    // Before migration 49, v48 items_fts held raw JSON for ui-1 and missed pure blocks.
    assert.equal(db.prepare("SELECT count(*) n FROM items_fts WHERE items_fts MATCH '\"initialState\"'").get()?.n, 2);
    assert.equal(
      db.prepare("SELECT count(*) n FROM items_fts WHERE items_fts MATCH '\"LegacyBlockText\"'").get()?.n,
      0,
    );

    migrate(db, MIGRATIONS);

    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.equal(isItemsFtsReady(db), true);
    assert.equal((db.prepare("SELECT count(*) n FROM item_search_text").get() as { n: number }).n, 2);
    // Assistant UI raw JSON key is gone from FTS; only the user code message retains it.
    assert.equal(db.prepare("SELECT count(*) n FROM items_fts WHERE items_fts MATCH '\"initialState\"'").get()?.n, 1);
    assert.deepEqual(
      searchMessages(db, "LegacyCard Summary").hits.map((h) => h.itemId),
      ["ui-1"],
    );
    assert.deepEqual(
      searchMessages(db, "LegacyBlockText").hits.map((h) => h.itemId),
      ["blk-1"],
    );
    assert.deepEqual(searchMessages(db, "zz99").hits, []);
    assert.deepEqual(
      searchMessages(db, "plainKeep").hits.map((h) => h.itemId),
      ["plain-1"],
    );
    assert.deepEqual(
      searchMessages(db, "KeepRawCode").hits.map((h) => h.itemId),
      ["user-code"],
    );

    // Triggers keep item_search_text and items_fts synced on subsequent deletes & updates.
    db.prepare("DELETE FROM items WHERE id = 'ui-1'").run();
    assert.equal((db.prepare("SELECT count(*) n FROM item_search_text").get() as { n: number }).n, 1);
    assert.deepEqual(searchMessages(db, "LegacyCard Summary").hits, []);
    assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  } finally {
    db.close();
  }
});

test("migration 49 defers > 200 historical UI messages via scope:'ui' backfill and resets pending v48 backfill to scope:'all'", async () => {
  const { isItemsFtsReady, ITEMS_FTS_BACKFILL_META_KEY, runItemsFtsBackfillStep } =
    await import("../search/ftsBackfill.ts");
  const { searchMessages } = await import("../search/messages.ts");
  const model = JSON.stringify({ provider: "codex", model: "gpt", effort: null, speed: null, ultracode: false });

  // Case 1: > 200 historical UI rows -> deferred scope:"ui" backfill (does not block migration).
  {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, 48));
      db.prepare(
        `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('t1', 'w1', NULL, 'Main', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
      ).run(model);
      const ins = db.prepare(
        "INSERT INTO items(id,thread_id,turn_id,ordinal,kind,content,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      );
      db.exec("BEGIN IMMEDIATE");
      ins.run(
        "plain-before",
        "t1",
        "u1",
        1,
        "assistant_message",
        JSON.stringify({ kind: "assistant_message", text: "PlainNeighborBefore" }),
        1000,
        1000,
      );
      for (let i = 0; i < 205; i++) {
        ins.run(
          `ui-${i}`,
          "t1",
          "u1",
          i + 2,
          "assistant_message",
          JSON.stringify({
            kind: "assistant_message",
            text: `\`\`\`suco-ui\n{"initialState":{"n":${i}},"fallbackText":"MetricVal${i}","root":{"type":"metric","label":"Item","value":"MetricVal${i}"}}\n\`\`\``,
          }),
          1001 + i,
          1001 + i,
        );
      }
      ins.run(
        "plain-mid",
        "t1",
        "u1",
        300,
        "assistant_message",
        JSON.stringify({ kind: "assistant_message", text: "PlainNeighborAfter" }),
        2000,
        2000,
      );
      db.exec("COMMIT");

      migrate(db, MIGRATIONS);

      assert.equal(isItemsFtsReady(db), false);
      assert.equal((db.prepare("SELECT count(*) n FROM item_search_text").get() as { n: number }).n, 0);
      const cursorRow = db.prepare("SELECT value FROM host_meta WHERE key = ?").get(ITEMS_FTS_BACKFILL_META_KEY) as {
        value: string;
      };
      assert.equal(JSON.parse(cursorRow.value).scope, "ui");

      // Search stays accurate even before backfill completes.
      assert.deepEqual(
        searchMessages(db, "MetricVal204").hits.map((h) => h.itemId),
        ["ui-204"],
      );
      assert.deepEqual(searchMessages(db, "initialState").hits, []);

      // New UI insert during pending backfill is indexed immediately by trigger.
      ins.run(
        "ui-new",
        "t1",
        "u1",
        301,
        "assistant_message",
        JSON.stringify({
          kind: "assistant_message",
          text: '```suco-ui\n{"fallbackText":"FreshDuringBackfill","root":{"type":"text","content":"FreshDuringBackfill"}}\n```',
        }),
        2001,
        2001,
      );
      assert.deepEqual(
        searchMessages(db, "FreshDuringBackfill").hits.map((h) => h.itemId),
        ["ui-new"],
      );

      // Drain UI backfill chunks.
      let chunks = 0;
      while (runItemsFtsBackfillStep(db)) chunks++;
      assert.ok(chunks >= 4);
      assert.equal(isItemsFtsReady(db), true);
      assert.equal((db.prepare("SELECT count(*) n FROM item_search_text").get() as { n: number }).n, 206);
      assert.deepEqual(
        searchMessages(db, "MetricVal0").hits.map((h) => h.itemId),
        ["ui-0"],
      );
      assert.deepEqual(
        searchMessages(db, "PlainNeighborBefore").hits.map((h) => h.itemId),
        ["plain-before"],
      );
      assert.deepEqual(
        searchMessages(db, "PlainNeighborAfter").hits.map((h) => h.itemId),
        ["plain-mid"],
      );
      assert.deepEqual(searchMessages(db, "initialState").hits, []);
    } finally {
      db.close();
    }
  }

  // Case 2: v48 mid-backfill -> migration 49 resets cursor to 0 with scope:"all" so earlier v43 chunks re-project cleanly.
  {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, 48));
      db.prepare(
        `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('t1', 'w1', NULL, 'Main', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
      ).run(model);
      db.prepare(
        "INSERT INTO items(id,thread_id,turn_id,ordinal,kind,content,created_at,updated_at) VALUES ('ui-early','t1','u1',1,'assistant_message',?,1000,1000)",
      ).run(
        JSON.stringify({
          kind: "assistant_message",
          text: '```suco-ui\n{"initialState":{"k":"v"},"fallbackText":"EarlyMidBackfillUi","root":{"type":"text","content":"EarlyMidBackfillUi"}}\n```',
        }),
      );
      db.prepare(
        "INSERT INTO items(id,thread_id,turn_id,ordinal,kind,content,created_at,updated_at) VALUES ('plain-late','t1','u1',2,'assistant_message',?,1001,1001)",
      ).run(JSON.stringify({ kind: "assistant_message", text: "LateMidBackfillPlain" }));
      db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)").run(
        ITEMS_FTS_BACKFILL_META_KEY,
        JSON.stringify({ cursor: 1, target: 2 }),
      );

      migrate(db, MIGRATIONS);

      const cursorRow = db.prepare("SELECT value FROM host_meta WHERE key = ?").get(ITEMS_FTS_BACKFILL_META_KEY) as {
        value: string;
      };
      assert.deepEqual(JSON.parse(cursorRow.value), { cursor: 0, target: 2, scope: "all" });

      while (runItemsFtsBackfillStep(db, 1)) {
        // drain
      }
      assert.equal(isItemsFtsReady(db), true);
      assert.deepEqual(
        searchMessages(db, "EarlyMidBackfillUi").hits.map((h) => h.itemId),
        ["ui-early"],
      );
      assert.deepEqual(
        searchMessages(db, "LateMidBackfillPlain").hits.map((h) => h.itemId),
        ["plain-late"],
      );
      assert.deepEqual(searchMessages(db, "initialState").hits, []);
    } finally {
      db.close();
    }
  }
});

test("migration 50 & 51: advances user_version to 51, projects assistant openui fences into items_fts, and rejects older 50-migration Hosts", async () => {
  const { searchMessages } = await import("../search/messages.ts");
  const model = JSON.stringify({ provider: "codex", model: "gpt-6.3-astra" });
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, MIGRATIONS.slice(0, 50));
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 50);
    db.prepare(
      `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
       VALUES ('t1', 'w1', NULL, 'OpenUI', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
    ).run(model);
    const openUiMsg = JSON.stringify({
      kind: "assistant_message",
      text: '说明：\n```openui\nroot = Col([Title("周末市集排班"), $rain ? Text("隐藏雨天文本") : Text("晴天可见文本")])\n$rain = false\n```',
    });
    db.prepare(
      "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES ('i-openui-1', 't1', 'u1', 1, 'assistant_message', ?, 1000, 1000)",
    ).run(openUiMsg);

    migrate(db, MIGRATIONS.slice(0, 51));
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 51);
    assert.throws(() => migrate(db, MIGRATIONS.slice(0, 50)), /newer/i);

    assert.deepEqual(
      searchMessages(db, "晴天可见文本").hits.map((h) => h.itemId),
      ["i-openui-1"],
    );
    assert.deepEqual(searchMessages(db, "隐藏雨天文本").hits, []);
  } finally {
    db.close();
  }
});

test("migration 52: re-projects stale OpenUI search entries, preserves existing 'all' backfill scope, and advances user_version to 52", async () => {
  const { searchMessages } = await import("../search/messages.ts");
  const { ITEMS_FTS_BACKFILL_META_KEY, isItemsFtsReady, runItemsFtsBackfillStep } =
    await import("../search/ftsBackfill.ts");
  const model = JSON.stringify({ provider: "codex", model: "gpt-6.3-astra" });

  // 1. Existing `scope: "all"` backfill cursor is NOT narrowed to `"ui"`, cursor resets to 0, target = max(existingTarget, maxRowId).
  {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, 51));
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 51);
      db.prepare(
        `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('t1', 'w1', NULL, 'Backfill', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
      ).run(model);
      db.prepare(
        "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES ('i-1', 't1', 'u1', 1, 'assistant_message', ?, 1000, 1000)",
      ).run(JSON.stringify({ kind: "assistant_message", text: '```openui\nroot = Col([Text("OpenUiKeep")])\n```' }));
      db.prepare(
        `INSERT INTO host_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: 10, target: 50, scope: "all" }));

      migrate(db, MIGRATIONS.slice(0, 52));
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 52);
      assert.throws(() => migrate(db, MIGRATIONS.slice(0, 51)), /newer/i);

      const meta = db.prepare("SELECT value FROM host_meta WHERE key = ?").get(ITEMS_FTS_BACKFILL_META_KEY) as {
        value: string;
      };
      assert.deepEqual(JSON.parse(meta.value), { cursor: 0, target: 50, scope: "all" });
    } finally {
      db.close();
    }
  }

  // 2. Existing indexed OpenUI rows (simulating pre-P1 stale projections) are synchronously re-projected on upgrade 51 -> 52.
  {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, 51));
      db.prepare(
        `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('t1', 'w1', NULL, 'Reproject', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
      ).run(model);

      const rangeAndSplitMsg = JSON.stringify({
        kind: "assistant_message",
        text: [
          "```openui",
          "root = Col([",
          '  Text(@Count(@Range(0, 200)) == 200 ? "完整" : "STALE_WRONG_BRANCH"),',
          '  Text(@Join(@Split(" a , , b ", ","), "|")),',
          '  Text("KEEP_AFTER_REPROJECT")',
          "])",
          "```",
        ].join("\n"),
      });
      const dynamicRootMsg = JSON.stringify({
        kind: "assistant_message",
        text: [
          "```openui",
          "$flag = false",
          'root = $flag ? Col([Text("Hidden")]) : Col([Text("STALE_DYNAMIC_ROOT")])',
          "```",
        ].join("\n"),
      });
      const commentedSucoUiMsg = JSON.stringify({
        kind: "assistant_message",
        text: [
          "正常正文 KEEP_SUCO_OUTSIDE",
          "<!--",
          "```suco-ui",
          '{"version":1,"fallbackText":"STALE_HTML_COMMENT_SUCO_UI","root":{"type":"text","content":"STALE_HTML_COMMENT_SUCO_UI"}}',
          "```",
          "-->",
        ].join("\n"),
      });
      // SF-4: Historical assistant message with structured `blocks` + HTML comment prose (no `openui`/`suco-ui` token).
      const blocksWithCommentMsg = JSON.stringify({
        kind: "assistant_message",
        text: "正文块 KEEP_BLOCKS_OUTSIDE\n<!-- STALE_BLOCKS_HTML_COMMENT -->",
        blocks: [{ type: "vendor.note", version: 1, payload: {}, fallbackText: "KEEP_BLOCKS_FALLBACK" }],
      });

      const ins = db.prepare(
        "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, 't1', 'u1', ?, 'assistant_message', ?, 1000, 1000)",
      );
      const r1 = Number(ins.run("i-reproj-1", 1, rangeAndSplitMsg).lastInsertRowid);
      const r2 = Number(ins.run("i-reproj-2", 2, dynamicRootMsg).lastInsertRowid);
      const r3 = Number(ins.run("i-reproj-3", 3, commentedSucoUiMsg).lastInsertRowid);
      const r4 = Number(ins.run("i-reproj-4", 4, blocksWithCommentMsg).lastInsertRowid);

      // Overwrite item_search_text + items_fts to simulate stale pre-P1 projector output persisted before upgrade.
      const delFts = db.prepare("DELETE FROM items_fts WHERE rowid = ?");
      const insFts = db.prepare("INSERT INTO items_fts(rowid, body) VALUES (?, ?)");
      delFts.setReadBigInts(true);
      insFts.setReadBigInts(true);
      for (const [rowid, staleBody] of [
        [r1, "STALE_WRONG_BRANCH a| |b KEEP_AFTER_REPROJECT"],
        [r2, "STALE_DYNAMIC_ROOT"],
        [r3, "正常正文 KEEP_SUCO_OUTSIDE STALE_HTML_COMMENT_SUCO_UI"],
        [r4, "正文块 KEEP_BLOCKS_OUTSIDE STALE_BLOCKS_HTML_COMMENT KEEP_BLOCKS_FALLBACK"],
      ] as const) {
        db.prepare("INSERT OR REPLACE INTO item_search_text(item_rowid, body) VALUES (?, ?)").run(rowid, staleBody);
        delFts.run(rowid);
        insFts.run(rowid, staleBody);
      }

      // Confirm stale tokens were indexed before migration 52.
      assert.deepEqual(
        searchMessages(db, "STALE_WRONG_BRANCH").hits.map((h) => h.itemId),
        ["i-reproj-1"],
      );
      assert.deepEqual(
        searchMessages(db, "STALE_DYNAMIC_ROOT").hits.map((h) => h.itemId),
        ["i-reproj-2"],
      );
      assert.deepEqual(
        searchMessages(db, "STALE_HTML_COMMENT_SUCO_UI").hits.map((h) => h.itemId),
        ["i-reproj-3"],
      );
      assert.deepEqual(
        searchMessages(db, "STALE_BLOCKS_HTML_COMMENT").hits.map((h) => h.itemId),
        ["i-reproj-4"],
      );

      migrate(db, MIGRATIONS);
      assert.equal(isItemsFtsReady(db), true);

      // After migration 52, stale wrong-branch, dynamic-root, HTML-commented suco-ui, & blocks-comment tokens are gone.
      assert.deepEqual(searchMessages(db, "STALE_WRONG_BRANCH").hits, []);
      assert.deepEqual(searchMessages(db, "STALE_DYNAMIC_ROOT").hits, []);
      assert.deepEqual(searchMessages(db, "STALE_HTML_COMMENT_SUCO_UI").hits, []);
      assert.deepEqual(searchMessages(db, "STALE_BLOCKS_HTML_COMMENT").hits, []);
      assert.deepEqual(
        searchMessages(db, "KEEP_AFTER_REPROJECT").hits.map((h) => h.itemId),
        ["i-reproj-1"],
      );
      assert.deepEqual(
        searchMessages(db, "KEEP_SUCO_OUTSIDE").hits.map((h) => h.itemId),
        ["i-reproj-3"],
      );
      assert.deepEqual(
        searchMessages(db, "KEEP_BLOCKS_OUTSIDE").hits.map((h) => h.itemId),
        ["i-reproj-4"],
      );
      assert.deepEqual(
        searchMessages(db, "KEEP_BLOCKS_FALLBACK").hits.map((h) => h.itemId),
        ["i-reproj-4"],
      );
      const refreshedBody = db.prepare("SELECT body FROM item_search_text WHERE item_rowid = ?").get(r1) as {
        body: string;
      };
      assert.ok(refreshedBody.body.includes("a|b"), `expected refreshed @Split text "a|b", got: ${refreshedBody.body}`);
    } finally {
      db.close();
    }
  }

  // 3. Large DB (> 200 OpenUI rows) defers re-projection into resumable `items_fts_backfill` with `scope: "ui"`.
  {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, 51));
      db.prepare(
        `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('t1', 'w1', NULL, 'ManyOpenUi', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
      ).run(model);
      const ins = db.prepare(
        "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, 't1', 'u1', ?, 'assistant_message', ?, 1000, 1000)",
      );
      const payload = JSON.stringify({
        kind: "assistant_message",
        text: '```openui\nroot = Col([Text("BatchOpenUiRow")])\n```',
      });
      for (let i = 1; i <= 205; i++) {
        ins.run(`i-bulk-${i}`, i, payload);
      }

      migrate(db, MIGRATIONS.slice(0, 52));
      assert.equal(isItemsFtsReady(db), false);
      const meta = db.prepare("SELECT value FROM host_meta WHERE key = ?").get(ITEMS_FTS_BACKFILL_META_KEY) as {
        value: string;
      };
      const parsed = JSON.parse(meta.value) as { cursor: number; target: number; scope: string };
      assert.equal(parsed.cursor, 0);
      assert.equal(parsed.scope, "ui");
      assert.ok(parsed.target >= 205);

      while (runItemsFtsBackfillStep(db, 100)) {
        // drain
      }
      assert.equal(isItemsFtsReady(db), true);
    } finally {
      db.close();
    }
  }
});

test("migration 53: re-projects legacy suco-ui/blocks to read-only summaries & static flowcharts, preserves 'all' backfill scope/target, survives restart, and keeps raw content intact", async () => {
  const { searchMessages, searchThreadMessages } = await import("../search/messages.ts");
  const { ITEMS_FTS_BACKFILL_META_KEY, isItemsFtsReady, runItemsFtsBackfillStep } =
    await import("../search/ftsBackfill.ts");
  const model = JSON.stringify({ provider: "codex", model: "gpt-6.3-astra" });

  // 1. Fresh DB reaches user_version 53 with ready FTS and rejects older 52-migration Hosts.
  {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, 53));
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 53);
      assert.equal(isItemsFtsReady(db), true);
      assert.throws(() => migrate(db, MIGRATIONS.slice(0, 52)), /newer/i);
    } finally {
      db.close();
    }
  }

  // 2. Existing unfinished `scope: "all"` backfill preserves `"all"` and `max(existingTarget, maxRowId)`, resetting cursor to 0.
  {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, 52));
      db.prepare(
        `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('t1', 'w1', NULL, 'BackfillAll', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
      ).run(model);
      const row1 = Number(
        db
          .prepare(
            "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES ('i-1', 't1', 'u1', 1, 'assistant_message', ?, 1000, 1000)",
          )
          .run(
            JSON.stringify({
              kind: "assistant_message",
              text: '```suco-ui\n{"version":1,"fallbackText":"保留摘要_新","root":{"type":"text","content":"旧动态正文_旧"}}\n```',
            }),
          ).lastInsertRowid,
      );
      // Seed stale pre-v53 sparse projection so we verify `scope: "all"` pending range ignores stale s.body.
      db.prepare("INSERT OR REPLACE INTO item_search_text(item_rowid, body) VALUES (?, ?)").run(row1, "旧动态正文_旧");
      db.prepare(
        `INSERT INTO host_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: 12, target: 88, scope: "all" }));

      migrate(db, MIGRATIONS);
      const meta = db.prepare("SELECT value FROM host_meta WHERE key = ?").get(ITEMS_FTS_BACKFILL_META_KEY) as {
        value: string;
      };
      assert.deepEqual(JSON.parse(meta.value), { cursor: 0, target: 88, scope: "all" });

      // Before `scope: "all"` backfill runs, both global ⌘K (long & short queries) and thread.search use live projection.
      assert.deepEqual(searchMessages(db, "旧动态正文_旧").hits, []);
      assert.deepEqual(searchMessages(db, "_旧").hits, []);
      assert.deepEqual(
        searchMessages(db, "保留摘要_新").hits.map((h) => h.itemId),
        ["i-1"],
      );
      assert.deepEqual(
        searchMessages(db, "_新").hits.map((h) => h.itemId),
        ["i-1"],
      );
      assert.deepEqual(searchThreadMessages(db, "t1", "旧动态正文_旧").hits, []);
      assert.deepEqual(
        searchThreadMessages(db, "t1", "保留摘要_新").hits.map((h) => h.itemId),
        ["i-1"],
      );

      while (runItemsFtsBackfillStep(db, 10)) {
        // finish scope: "all" backfill
      }
      assert.equal(isItemsFtsReady(db), true);
      assert.deepEqual(searchMessages(db, "旧动态正文_旧").hits, []);
      assert.deepEqual(
        searchMessages(db, "保留摘要_新").hits.map((h) => h.itemId),
        ["i-1"],
      );
      assert.deepEqual(
        searchMessages(db, "_新").hits.map((h) => h.itemId),
        ["i-1"],
      );
    } finally {
      db.close();
    }
  }

  // 3. Upgrade 52 -> 53 synchronously re-projects <= 200 legacy rows, preserves raw content byte-for-byte,
  // and live INSERT/UPDATE/DELETE triggers stay aligned with Stage 4 read-only semantics.
  {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS.slice(0, 52));
      db.prepare(
        `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES ('t1', 'w1', NULL, 'LegacyUpgrade', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
      ).run(model);

      const legacyDynamicContent = JSON.stringify({
        kind: "assistant_message",
        text: [
          "前言 KEEP_PROSE",
          "```suco-ui",
          JSON.stringify({
            version: 1,
            fallbackText: "KEEP_LEGACY_SUMMARY",
            initialState: { v: 11 },
            computed: { d: "v * 3" },
            root: { type: "metric", label: "STALE_LEGACY_METRIC", value: "{{d}} ops" },
          }),
          "```",
        ].join("\n"),
      });
      const legacyStaticFlowContent = JSON.stringify({
        kind: "assistant_message",
        text: [
          "```suco-ui",
          JSON.stringify({
            version: 1,
            fallbackText: "FLOW_FALLBACK",
            root: {
              type: "flowchart",
              title: "KEEP_STATIC_FLOW",
              nodes: [{ id: "a", label: "KEEP_NODE_ALPHA" }],
            },
          }),
          "```",
        ].join("\n"),
      });
      const legacyBlockContent = JSON.stringify({
        kind: "assistant_message",
        text: "",
        blocks: [
          {
            type: "suco.ui",
            version: 1,
            payload: { root: { type: "text", content: "STALE_BLOCK_BODY" } },
            fallbackText: "KEEP_BLOCK_SUMMARY",
          },
          {
            type: "vendor.future",
            version: 7,
            payload: { secret: "OPAQUE_FUTURE" },
            fallbackText: "KEEP_FUTURE_SUMMARY",
          },
        ],
      });
      const openUiContent = JSON.stringify({
        kind: "assistant_message",
        text: '```openui\nroot = Col([Text("KEEP_OPENUI_VISIBLE")])\n```',
      });

      const ins = db.prepare(
        "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, 't1', 'u1', ?, 'assistant_message', ?, 1000, 1000)",
      );
      const r1 = Number(ins.run("i-dyn", 1, legacyDynamicContent).lastInsertRowid);
      const r2 = Number(ins.run("i-flow", 2, legacyStaticFlowContent).lastInsertRowid);
      const r3 = Number(ins.run("i-blk", 3, legacyBlockContent).lastInsertRowid);
      ins.run("i-openui", 4, openUiContent);

      // Simulate pre-Stage-4 FTS entries containing compiled legacy body tokens.
      const delFts = db.prepare("DELETE FROM items_fts WHERE rowid = ?");
      const insFts = db.prepare("INSERT INTO items_fts(rowid, body) VALUES (?, ?)");
      delFts.setReadBigInts(true);
      insFts.setReadBigInts(true);
      for (const [rowid, staleBody] of [
        [r1, "前言 KEEP_PROSE STALE_LEGACY_METRIC 33 ops"],
        [r2, "KEEP_STATIC_FLOW KEEP_NODE_ALPHA"],
        [r3, "STALE_BLOCK_BODY KEEP_FUTURE_SUMMARY"],
      ] as const) {
        db.prepare("INSERT OR REPLACE INTO item_search_text(item_rowid, body) VALUES (?, ?)").run(rowid, staleBody);
        delFts.run(rowid);
        insFts.run(rowid, staleBody);
      }

      assert.deepEqual(
        searchMessages(db, "STALE_LEGACY_METRIC").hits.map((h) => h.itemId),
        ["i-dyn"],
      );
      assert.deepEqual(
        searchMessages(db, "STALE_BLOCK_BODY").hits.map((h) => h.itemId),
        ["i-blk"],
      );

      migrate(db, MIGRATIONS);
      assert.equal(isItemsFtsReady(db), true);

      // Stale dynamic legacy tokens removed; read-only summaries, static flowchart, unknown block, and OpenUI kept.
      assert.deepEqual(searchMessages(db, "STALE_LEGACY_METRIC").hits, []);
      assert.deepEqual(searchMessages(db, "STALE_BLOCK_BODY").hits, []);
      assert.deepEqual(searchMessages(db, "OPAQUE_FUTURE").hits, []);
      assert.deepEqual(
        searchMessages(db, "KEEP_LEGACY_SUMMARY").hits.map((h) => h.itemId),
        ["i-dyn"],
      );
      assert.deepEqual(
        searchMessages(db, "KEEP_NODE_ALPHA").hits.map((h) => h.itemId),
        ["i-flow"],
      );
      assert.deepEqual(
        searchMessages(db, "KEEP_BLOCK_SUMMARY").hits.map((h) => h.itemId),
        ["i-blk"],
      );
      assert.deepEqual(
        searchMessages(db, "KEEP_FUTURE_SUMMARY").hits.map((h) => h.itemId),
        ["i-blk"],
      );
      assert.deepEqual(
        searchMessages(db, "KEEP_OPENUI_VISIBLE").hits.map((h) => h.itemId),
        ["i-openui"],
      );

      // Historical raw items.content must never be modified by migration 53.
      assert.equal(
        (db.prepare("SELECT content FROM items WHERE id = 'i-dyn'").get() as { content: string }).content,
        legacyDynamicContent,
      );
      assert.equal(
        (db.prepare("SELECT content FROM items WHERE id = 'i-blk'").get() as { content: string }).content,
        legacyBlockContent,
      );

      // Live INSERT, UPDATE, and DELETE after migration 53 keep index synchronized with zero stale hits.
      ins.run(
        "i-live",
        5,
        JSON.stringify({
          kind: "assistant_message",
          text: '```suco-ui\n{"version":1,"fallbackText":"LIVE_SUMMARY_V1","root":{"type":"text","content":"LIVE_HIDDEN_BODY"}}\n```',
        }),
      );
      assert.deepEqual(
        searchMessages(db, "LIVE_SUMMARY_V1").hits.map((h) => h.itemId),
        ["i-live"],
      );
      assert.deepEqual(searchMessages(db, "LIVE_HIDDEN_BODY").hits, []);

      db.prepare("UPDATE items SET content = ? WHERE id = 'i-live'").run(
        JSON.stringify({
          kind: "assistant_message",
          text: '```suco-ui\n{"version":1,"fallbackText":"LIVE_SUMMARY_V2","root":{"type":"text","content":"LIVE_HIDDEN_BODY_2"}}\n```',
        }),
      );
      assert.deepEqual(searchMessages(db, "LIVE_SUMMARY_V1").hits, []);
      assert.deepEqual(
        searchMessages(db, "LIVE_SUMMARY_V2").hits.map((h) => h.itemId),
        ["i-live"],
      );

      db.prepare("DELETE FROM items WHERE id = 'i-live'").run();
      assert.deepEqual(searchMessages(db, "LIVE_SUMMARY_V2").hits, []);
    } finally {
      db.close();
    }
  }

  // 4. Large DB (> 200 legacy rows) defers to resumable `items_fts_backfill` (`scope: "ui"`) and resumes cleanly across simulated Host restart.
  {
    const dir = makeTempDir("suco-mig53-restart-");
    const dbPath = join(dir, "state.sqlite");
    try {
      const db1 = new DatabaseSync(dbPath);
      try {
        migrate(db1, MIGRATIONS.slice(0, 52));
        db1
          .prepare(
            `INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
             VALUES ('t1', 'w1', NULL, 'ManyLegacy', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)`,
          )
          .run(model);
        const ins = db1.prepare(
          "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, 't1', 'u1', ?, 'assistant_message', ?, 1000, 1000)",
        );
        const delFts = db1.prepare("DELETE FROM items_fts WHERE rowid = ?");
        const insFts = db1.prepare("INSERT INTO items_fts(rowid, body) VALUES (?, ?)");
        delFts.setReadBigInts(true);
        insFts.setReadBigInts(true);
        for (let i = 1; i <= 205; i++) {
          const pad = String(i).padStart(3, "0");
          const shortNew = i === 205 ? " 乙5" : "";
          const shortOld = i === 205 ? " 甲5" : "";
          const content = JSON.stringify({
            kind: "assistant_message",
            text: `\`\`\`suco-ui\n{"version":1,"fallbackText":"BulkSummary_${pad}${shortNew}","root":{"type":"text","content":"BulkStaleBody_${pad}${shortOld}"}}\n\`\`\``,
          });
          const rowid = Number(ins.run(`i-bulk-${i}`, i, content).lastInsertRowid);
          db1
            .prepare("INSERT OR REPLACE INTO item_search_text(item_rowid, body) VALUES (?, ?)")
            .run(rowid, `BulkStaleBody_${pad}${shortOld}`);
          delFts.run(rowid);
          insFts.run(rowid, `BulkStaleBody_${pad}${shortOld}`);
        }

        migrate(db1, MIGRATIONS);
        assert.equal(isItemsFtsReady(db1), false);

        // M2-a: Immediately after v52 -> v53 upgrade (cursor = 0, target = 205), row 205 hits new summary and rejects stale body (long & <3-char short queries), matching thread.search.
        assert.deepEqual(searchMessages(db1, "BulkStaleBody_205").hits, []);
        assert.deepEqual(searchMessages(db1, "甲5").hits, []);
        assert.deepEqual(
          searchMessages(db1, "BulkSummary_205").hits.map((h) => h.itemId),
          ["i-bulk-205"],
        );
        assert.deepEqual(
          searchMessages(db1, "乙5").hits.map((h) => h.itemId),
          ["i-bulk-205"],
        );
        assert.deepEqual(searchThreadMessages(db1, "t1", "BulkStaleBody_205").hits, []);
        assert.deepEqual(
          searchThreadMessages(db1, "t1", "BulkSummary_205").hits.map((h) => h.itemId),
          ["i-bulk-205"],
        );

        // Process only 1 partial batch (80 rows) and insert a post-upgrade row (> target) before simulating Host restart.
        assert.equal(runItemsFtsBackfillStep(db1, 80), true);
        assert.equal(isItemsFtsReady(db1), false);
        ins.run(
          "i-bulk-206",
          206,
          JSON.stringify({
            kind: "assistant_message",
            text: '```suco-ui\n{"version":1,"fallbackText":"PostUpgrade_206 丙6","root":{"type":"text","content":"PostHidden_206"}}\n```',
          }),
        );

        // M2-b: After first batch of 80: processed row 1 (<= cursor), pending row 205 (cursor < rowid <= target), and post-upgrade row 206 (> target) all agree.
        assert.deepEqual(searchMessages(db1, "BulkStaleBody_001").hits, []);
        assert.deepEqual(
          searchMessages(db1, "BulkSummary_001").hits.map((h) => h.itemId),
          ["i-bulk-1"],
        );
        assert.deepEqual(searchMessages(db1, "BulkStaleBody_205").hits, []);
        assert.deepEqual(searchMessages(db1, "甲5").hits, []);
        assert.deepEqual(
          searchMessages(db1, "BulkSummary_205").hits.map((h) => h.itemId),
          ["i-bulk-205"],
        );
        assert.deepEqual(
          searchMessages(db1, "乙5").hits.map((h) => h.itemId),
          ["i-bulk-205"],
        );
        assert.deepEqual(searchMessages(db1, "PostHidden_206").hits, []);
        assert.deepEqual(
          searchMessages(db1, "PostUpgrade_206").hits.map((h) => h.itemId),
          ["i-bulk-206"],
        );
        assert.deepEqual(
          searchMessages(db1, "丙6").hits.map((h) => h.itemId),
          ["i-bulk-206"],
        );
      } finally {
        db1.close();
      }

      // Reopen database (simulated restart): migration is a no-op; BEFORE resuming, row 205 still hits new summary and rejects stale body.
      const db2 = openDatabase(dbPath);
      try {
        assert.equal(
          (db2.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
          MIGRATIONS.length,
        );
        assert.equal(isItemsFtsReady(db2), false);

        // M2-c: Restarted with unfinished backfill (not yet resumed): row 205 remains accurate for long & <3-char short queries.
        assert.deepEqual(searchMessages(db2, "BulkStaleBody_205").hits, []);
        assert.deepEqual(searchMessages(db2, "甲5").hits, []);
        assert.deepEqual(
          searchMessages(db2, "BulkSummary_205").hits.map((h) => h.itemId),
          ["i-bulk-205"],
        );
        assert.deepEqual(
          searchMessages(db2, "乙5").hits.map((h) => h.itemId),
          ["i-bulk-205"],
        );

        while (runItemsFtsBackfillStep(db2, 80)) {
          // resume remaining chunks
        }
        assert.equal(isItemsFtsReady(db2), true);

        // M2-d: After completion: FTS + <3-char short-query paths hit new summary and reject stale body.
        assert.deepEqual(searchMessages(db2, "BulkStaleBody_205").hits, []);
        assert.deepEqual(searchMessages(db2, "甲5").hits, []);
        assert.deepEqual(
          searchMessages(db2, "BulkSummary_205").hits.map((h) => h.itemId),
          ["i-bulk-205"],
        );
        assert.deepEqual(
          searchMessages(db2, "乙5").hits.map((h) => h.itemId),
          ["i-bulk-205"],
        );
        assert.deepEqual(
          searchMessages(db2, "PostUpgrade_206").hits.map((h) => h.itemId),
          ["i-bulk-206"],
        );
      } finally {
        db2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("migration 54: adds artifacts.role and backfills historical image captures across live and deleted threads without mutating author_kind", async () => {
  const { ResourceCatalog, manifestDigest } = await import("../resources/model.ts");
  const { EventStore } = await import("../orchestration/eventStore.ts");
  const { project } = await import("../orchestration/projector.ts");
  const { ReadModel } = await import("../orchestration/readModel.ts");
  const { authorizeArtifactAccess } = await import("../resources/artifactAccess.ts");
  const model = JSON.stringify({ provider: "codex", model: "gpt-6.3-astra" });
  const envId = "11111111-1111-4111-8111-111111111111";
  const digest = "a".repeat(64);

  // 1. Fresh DB reaches user_version 54 with `artifacts.role` column and rejects older 53-migration Hosts.
  {
    const db = new DatabaseSync(":memory:");
    try {
      migrate(db, MIGRATIONS);
      assert.equal(MIGRATIONS.length, 54);
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 54);
      const cols = db.prepare("PRAGMA table_info(artifacts)").all() as { name: string }[];
      assert.ok(cols.some((c) => c.name === "role"));
      assert.throws(() => migrate(db, MIGRATIONS.slice(0, 53)), /newer/i);
    } finally {
      db.close();
    }
  }

  // 2. Upgrade v53 -> v54 classifies historical tool captures as `capture` while keeping completed native
  // image_generation, explicitly revised artifacts, and explicit published/user images as `deliverable`,
  // without mutating `artifact_revisions.author_kind`.
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, MIGRATIONS.slice(0, 53));
    db.prepare("INSERT INTO host_meta(key, value) VALUES ('environment_id', ?)").run(envId);
    db.prepare(
      "INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, created_at, updated_at) VALUES ('w1', ?, NULL, 'scratch', '/tmp/suco-m54', 1, 1000, 1000)",
    ).run(envId);
    db.prepare("INSERT INTO blobs(environment_id, digest, size, created_at) VALUES (?, ?, 8, 1000)").run(envId, digest);

    const addThread = (id: string) => {
      db.prepare(
        `INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
         VALUES (?, 'w1', NULL, ?, NULL, ?, 0, 'user', ?, 'ask', 1000, 1000)`,
      ).run(id, id, id, model);
      db.prepare(
        "INSERT INTO turns(id, thread_id, workspace_id, ordinal, status, requested_by, model, created_at, started_at, completed_at) VALUES (?, ?, 'w1', 1, 'completed', 'user', ?, 1000, 1000, 1000)",
      ).run(`u-${id}`, id, model);
    };
    addThread("t-live");
    addThread("t-recv");

    let seq = 0;
    const addEvent = (type: string, payload: unknown, commandId: string | null = null) => {
      seq++;
      db.prepare("INSERT INTO events(event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, ?)").run(
        `ev-${seq}`,
        type,
        JSON.stringify(payload),
        1000 + seq,
        commandId,
      );
    };

    let uuidSeq = 0;
    const nextUuid = () => `22222222-2222-4222-8222-${String(++uuidSeq).padStart(12, "0")}`;

    const seedImage = (
      label: string,
      ownerThread: string,
      authorKind: "user" | "agent" | "system",
      commandId: string | null,
      parent: { artifactId: string; revisionId: string } | null = null,
    ) => {
      const artId = parent ? parent.artifactId : nextUuid();
      const revId = nextUuid();
      const manId = nextUuid();
      const path = `${label}.png`;
      const entry = { path, blobDigest: digest, size: 8, mime: "image/png" };
      const manDigest = manifestDigest(path, [entry]);
      db.exec("BEGIN;");
      try {
        db.prepare(
          "INSERT INTO manifests(id, environment_id, entry_path, digest, total_size, created_at) VALUES (?, ?, ?, ?, 8, 1000)",
        ).run(manId, envId, path, manDigest);
        db.prepare(
          "INSERT INTO manifest_entries(manifest_id, environment_id, path, blob_digest, size, mime) VALUES (?, ?, ?, ?, 8, 'image/png')",
        ).run(manId, envId, path, digest);
        if (parent === null) {
          db.prepare(
            "INSERT INTO artifacts(id, environment_id, thread_id, turn_id, title, kind, head_revision_id, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, 'image', ?, 1000, 1000)",
          ).run(artId, envId, ownerThread, path, revId);
        } else {
          db.prepare("UPDATE artifacts SET head_revision_id = ?, updated_at = 2000 WHERE id = ?").run(revId, artId);
        }
        db.prepare(
          "INSERT INTO artifact_revisions(id, artifact_id, environment_id, manifest_id, parent_revision_id, author_kind, author_id, source_turn_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1000)",
        ).run(revId, artId, envId, manId, parent?.revisionId ?? null, authorKind, authorKind);
        db.exec("COMMIT;");
      } catch (error) {
        db.exec("ROLLBACK;");
        throw error;
      }
      const ref = {
        kind: "artifact_revision" as const,
        environmentId: envId,
        artifactId: artId,
        revisionId: revId,
        manifestId: manId,
        entryPath: path,
        title: path,
        artifactKind: "image" as const,
        blobDigest: digest,
        mime: "image/png",
        size: 8,
      };
      if (commandId) {
        // Log pre-v54 `artifact.published` payload (intentionally omits `artifact.role`).
        addEvent(
          "artifact.published",
          {
            artifact: {
              id: artId,
              environmentId: envId,
              threadId: ownerThread,
              turnId: null,
              title: parent ? `${parent.artifactId}.png` : path,
              kind: "image",
              headRevisionId: revId,
              createdAt: 1000,
              updatedAt: parent ? 2000 : 1000,
            },
            manifest: {
              id: manId,
              environmentId: envId,
              entryPath: path,
              digest: manDigest,
              totalSize: 8,
              createdAt: 1000,
              entries: [entry],
            },
            revision: {
              id: revId,
              artifactId: artId,
              environmentId: envId,
              manifestId: manId,
              parentRevisionId: parent?.revisionId ?? null,
              authorKind,
              authorId: authorKind,
              sourceTurnId: null,
              createdAt: 1000,
            },
          },
          commandId,
        );
      }
      return ref;
    };

    let ord = 0;
    const addLiveItem = (
      threadId: string,
      itemId: string,
      kind: "tool_call" | "assistant_message",
      content: unknown,
    ) => {
      ord++;
      const now = 1000 + ord;
      db.prepare(
        "INSERT INTO items(id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(itemId, threadId, `u-${threadId}`, ord, kind, JSON.stringify(content), now, now);
      addEvent("item.recorded", {
        item: {
          id: itemId,
          threadId,
          turnId: `u-${threadId}`,
          ordinal: ord,
          createdAt: now,
          updatedAt: now,
          ...(content as object),
        },
      });
    };

    // Live cases on `t-live`: emit the realistic `tool.started (running)` before `artifact.published`
    // so paginated in-DB replay encounters a partially projected `items` row before `tool.completed`.
    addEvent("item.recorded", {
      item: {
        id: "it-live-gen",
        threadId: "t-live",
        turnId: "u-t-live",
        ordinal: 1,
        createdAt: 1000,
        updatedAt: 1000,
        kind: "tool_call",
        tool: { kind: "other", name: "image_generation", category: "image", input: {} },
        status: "running",
        output: null,
      },
    });
    const liveGen = seedImage("live-gen", "t-live", "system", "suco:image:1");
    const liveFailedGen = seedImage("live-fail", "t-live", "agent", "suco:image:2");
    const liveLegacyShot = seedImage("live-shot", "t-live", "agent", "suco:image:3");
    const liveRevisedShotRoot = seedImage("live-rev-root", "t-live", "system", "suco:image:3b");
    const liveAnnotated = seedImage(
      "live-annotated",
      "t-live",
      "agent",
      "suco:mcp:artifact:revise:1",
      liveRevisedShotRoot,
    );
    const liveThirdPartyGen = seedImage("live-3p", "t-live", "system", "suco:image:4");
    const livePublished = seedImage("live-pub", "t-live", "agent", "suco:mcp:artifact:publish:1");
    const liveUserImg = seedImage("live-user", "t-live", "user", "client-cmd-1");
    // Legal mixed-case client command ID (`SUCO:image:*`) must NOT match reserved lowercase `suco:image:*`.
    const liveMixedCaseUserImg = seedImage("live-mixed-case", "t-live", "user", "SUCO:image:user-1");
    const overwrittenGen = seedImage("overwritten", "t-live", "system", "suco:image:5");

    addLiveItem("t-live", "it-live-gen", "tool_call", {
      kind: "tool_call",
      tool: { kind: "other", name: "image_generation", category: "image", input: {} },
      status: "completed",
      output: null,
      resources: [liveGen],
    });
    addLiveItem("t-live", "it-live-fail", "tool_call", {
      kind: "tool_call",
      tool: { kind: "other", name: "image_generation", category: "image", input: {} },
      status: "failed",
      output: null,
      resources: [liveFailedGen],
    });
    addLiveItem("t-live", "it-live-shot", "tool_call", {
      kind: "tool_call",
      tool: { kind: "mcp", server: "cua_mcp", tool: "screenshot", input: {} },
      status: "completed",
      output: null,
      resources: [liveLegacyShot],
    });
    addLiveItem("t-live", "it-live-rev-shot", "tool_call", {
      kind: "tool_call",
      tool: { kind: "mcp", server: "cua_mcp", tool: "screenshot", input: {} },
      status: "completed",
      output: null,
      resources: [liveRevisedShotRoot],
    });
    addLiveItem("t-live", "it-live-3p", "tool_call", {
      kind: "tool_call",
      tool: { kind: "other", name: "image_generation", input: {} },
      status: "completed",
      output: null,
      resources: [liveThirdPartyGen],
    });
    // Recorded as completed first, then overwritten in live items to failed
    addEvent("item.recorded", {
      item: {
        id: "it-overwritten",
        threadId: "t-live",
        turnId: "u-t-live",
        ordinal: 99,
        createdAt: 1099,
        updatedAt: 1099,
        kind: "tool_call",
        tool: { kind: "other", name: "image_generation", category: "image", input: {} },
        status: "completed",
        output: null,
        resources: [overwrittenGen],
      },
    });
    addLiveItem("t-live", "it-overwritten", "tool_call", {
      kind: "tool_call",
      tool: { kind: "other", name: "image_generation", category: "image", input: {} },
      status: "failed",
      output: null,
      resources: [overwrittenGen],
    });

    // Source thread ALREADY deleted/rolled back before upgrade (no live item in `items`, only `events` + pin on `t-recv`)
    const delGen = seedImage("del-gen", "t-gone", "system", "suco:image:6");
    const delLegacyShot = seedImage("del-shot", "t-gone", "agent", "suco:image:7");
    // Legacy `agent`-authored revision whose final failed event cleared `resources`, plus a publish-only
    // `suco:image:*` capture with no `item.recorded` event: both independently verify the command-prefix fallback.
    const delOverwritten = seedImage("del-over", "t-gone", "agent", "suco:image:8");
    const delPublishOnlyShot = seedImage("del-pub-only", "t-gone", "agent", "suco:image:9");
    // Deleted item whose ID changed kind from `tool_call` (`image_generation` completed) to `assistant_message`
    const delKindChanged = seedImage("del-kind-changed", "t-gone", "system", "suco:image:10");

    addEvent("item.recorded", {
      item: {
        id: "it-del-gen",
        threadId: "t-gone",
        turnId: "u-t-gone",
        ordinal: 1,
        createdAt: 1001,
        updatedAt: 1001,
        kind: "tool_call",
        tool: { kind: "other", name: "image_generation", category: "image", input: {} },
        status: "completed",
        output: null,
        resources: [delGen],
      },
    });
    addEvent("item.recorded", {
      item: {
        id: "it-del-shot",
        threadId: "t-gone",
        turnId: "u-t-gone",
        ordinal: 2,
        createdAt: 1002,
        updatedAt: 1002,
        kind: "tool_call",
        tool: { kind: "mcp", server: "cua_mcp", tool: "screenshot", input: {} },
        status: "completed",
        output: null,
        resources: [delLegacyShot],
      },
    });
    addEvent("item.recorded", {
      item: {
        id: "it-del-over",
        threadId: "t-gone",
        turnId: "u-t-gone",
        ordinal: 3,
        createdAt: 1003,
        updatedAt: 1003,
        kind: "tool_call",
        tool: { kind: "other", name: "image_generation", category: "image", input: {} },
        status: "completed",
        output: null,
        resources: [delOverwritten],
      },
    });
    addEvent("item.recorded", {
      item: {
        id: "it-del-over",
        threadId: "t-gone",
        turnId: "u-t-gone",
        ordinal: 3,
        createdAt: 1003,
        updatedAt: 1004,
        kind: "tool_call",
        tool: { kind: "other", name: "image_generation", category: "image", input: {} },
        status: "failed",
        output: null,
        resources: [],
      },
    });
    addEvent("item.recorded", {
      item: {
        id: "it-del-kind",
        threadId: "t-gone",
        turnId: "u-t-gone",
        ordinal: 4,
        createdAt: 1005,
        updatedAt: 1005,
        kind: "tool_call",
        tool: { kind: "other", name: "image_generation", category: "image", input: {} },
        status: "completed",
        output: null,
        resources: [delKindChanged],
      },
    });
    addEvent("item.recorded", {
      item: {
        id: "it-del-kind",
        threadId: "t-gone",
        turnId: "u-t-gone",
        ordinal: 4,
        createdAt: 1005,
        updatedAt: 1006,
        kind: "assistant_message",
        text: "replaced item kind",
        resources: [],
      },
    });

    // Receiving thread holds references to all revisions in its assistant message
    addLiveItem("t-recv", "it-recv-msg", "assistant_message", {
      kind: "assistant_message",
      text: "summary",
      resources: [
        liveGen,
        liveFailedGen,
        liveLegacyShot,
        liveAnnotated,
        liveThirdPartyGen,
        livePublished,
        liveUserImg,
        liveMixedCaseUserImg,
        overwrittenGen,
        delGen,
        delLegacyShot,
        delOverwritten,
        delPublishOnlyShot,
        delKindChanged,
      ],
    });

    migrate(db, MIGRATIONS);

    const checkDatabase = (targetDb: DatabaseSync, label: string) => {
      const roleOf = (artId: string) =>
        (targetDb.prepare("SELECT role FROM artifacts WHERE id = ?").get(artId) as { role: string }).role;
      const authorOf = (revId: string) =>
        (
          targetDb.prepare("SELECT author_kind FROM artifact_revisions WHERE id = ?").get(revId) as {
            author_kind: string;
          }
        ).author_kind;

      assert.equal(roleOf(liveGen.artifactId), "deliverable", `${label}: liveGen`);
      assert.equal(roleOf(liveFailedGen.artifactId), "capture", `${label}: liveFailedGen`);
      assert.equal(roleOf(liveLegacyShot.artifactId), "capture", `${label}: liveLegacyShot`);
      assert.equal(roleOf(liveAnnotated.artifactId), "deliverable", `${label}: liveAnnotated`);
      assert.equal(roleOf(liveThirdPartyGen.artifactId), "capture", `${label}: liveThirdPartyGen`);
      assert.equal(roleOf(livePublished.artifactId), "deliverable", `${label}: livePublished`);
      assert.equal(roleOf(liveUserImg.artifactId), "deliverable", `${label}: liveUserImg`);
      assert.equal(roleOf(liveMixedCaseUserImg.artifactId), "deliverable", `${label}: liveMixedCaseUserImg`);
      assert.equal(roleOf(overwrittenGen.artifactId), "capture", `${label}: overwrittenGen`);
      assert.equal(roleOf(delGen.artifactId), "deliverable", `${label}: delGen`);
      assert.equal(roleOf(delLegacyShot.artifactId), "capture", `${label}: delLegacyShot`);
      assert.equal(roleOf(delOverwritten.artifactId), "capture", `${label}: delOverwritten`);
      assert.equal(roleOf(delPublishOnlyShot.artifactId), "capture", `${label}: delPublishOnlyShot`);
      assert.equal(roleOf(delKindChanged.artifactId), "capture", `${label}: delKindChanged`);

      // Original revision authorship is preserved without mutation
      assert.equal(authorOf(liveGen.revisionId), "system", `${label}: author liveGen`);
      assert.equal(authorOf(delGen.revisionId), "system", `${label}: author delGen`);
      assert.equal(authorOf(liveLegacyShot.revisionId), "agent", `${label}: author liveLegacyShot`);
      assert.equal(authorOf(delPublishOnlyShot.revisionId), "agent", `${label}: author delPublishOnlyShot`);

      const catalog = new ResourceCatalog(targetDb, envId);
      const recvOutputRevs = catalog
        .outputs("t-recv")
        .map((row) => row.ref.revisionId)
        .toSorted();
      assert.deepEqual(
        recvOutputRevs,
        [
          delGen.revisionId,
          liveAnnotated.revisionId,
          liveGen.revisionId,
          liveMixedCaseUserImg.revisionId,
          livePublished.revisionId,
          liveUserImg.revisionId,
        ].toSorted(),
        `${label}: recv outputs`,
      );
      // On source thread `t-live`, completed tool outputs include `liveGen` and the legacy explicitly-revised
      // artifact (kept `deliverable` by migration 54 so its explicit child revision stays accessible).
      assert.deepEqual(
        catalog
          .outputs("t-live")
          .map((row) => row.ref.artifactId)
          .toSorted(),
        [liveGen.artifactId, liveAnnotated.artifactId].toSorted(),
        `${label}: source outputs`,
      );
      const deliverableIds = catalog
        .listAccessiblePage("t-live", 50, 0, { role: "deliverable" })
        .items.map((row) => row.artifact.id)
        .toSorted();
      assert.deepEqual(
        deliverableIds,
        [
          liveAnnotated.artifactId,
          liveGen.artifactId,
          liveMixedCaseUserImg.artifactId,
          livePublished.artifactId,
          liveUserImg.artifactId,
        ].toSorted(),
        `${label}: deliverable list`,
      );
      const rm = new ReadModel(targetDb);
      const liveThread = rm.thread("t-live")!;
      assert.equal(
        authorizeArtifactAccess(rm, catalog, liveThread, catalog.artifact(liveLegacyShot.artifactId))?.canRevise,
        false,
        `${label}: capture canRevise`,
      );
      assert.equal(
        authorizeArtifactAccess(rm, catalog, liveThread, catalog.artifact(liveGen.artifactId))?.canRevise,
        true,
        `${label}: liveGen canRevise`,
      );
      assert.equal(
        authorizeArtifactAccess(rm, catalog, liveThread, catalog.artifact(liveMixedCaseUserImg.artifactId))?.canRevise,
        true,
        `${label}: mixed-case user canRevise`,
      );
    };

    checkDatabase(db, "direct upgrade");

    // 3. Replaying pre-v54 `artifact.published` events via EventStore into a fresh v54 DB reproduces identical roles
    // and outputs (both when migrated `artifacts` exist on source DB and when replaying from raw events alone).
    const replayFrom = (sourceDb: DatabaseSync, label: string) => {
      const rebuilt = new DatabaseSync(":memory:");
      try {
        migrate(rebuilt, MIGRATIONS);
        rebuilt.prepare("INSERT INTO host_meta(key, value) VALUES ('environment_id', ?)").run(envId);
        rebuilt
          .prepare(
            "INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, created_at, updated_at) VALUES ('w1', ?, NULL, 'scratch', '/tmp/suco-m54', 1, 1000, 1000)",
          )
          .run(envId);
        for (const id of ["t-live", "t-recv"]) {
          rebuilt
            .prepare(
              `INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at)
               VALUES (?, 'w1', NULL, ?, NULL, ?, 0, 'user', ?, 'ask', 1000, 1000)`,
            )
            .run(id, id, id, model);
          rebuilt
            .prepare(
              "INSERT INTO turns(id, thread_id, workspace_id, ordinal, status, requested_by, model, created_at, started_at, completed_at) VALUES (?, ?, 'w1', 1, 'completed', 'user', ?, 1000, 1000, 1000)",
            )
            .run(`u-${id}`, id, model);
        }
        const events = new EventStore(sourceDb).readAfter(0, 1000);
        rebuilt.exec("BEGIN;");
        try {
          for (const event of events) {
            if (event.type === "item.recorded" && event.payload.item.threadId === "t-gone") continue;
            project(rebuilt, event);
          }
          rebuilt.exec("COMMIT;");
        } catch (error) {
          rebuilt.exec("ROLLBACK;");
          throw error;
        }
        checkDatabase(rebuilt, label);
      } finally {
        rebuilt.close();
      }
    };

    replayFrom(db, "event replay (with migrated projection)");
    // Clear `artifacts` on source DB to exercise EventStore's raw-events-only fallback (swept/deleted artifacts).
    db.exec("DELETE FROM artifacts;");
    replayFrom(db, "event replay (raw events fallback)");

    // Same-DB sequential paginated replay from empty resource & item projections across multiple page sizes
    // must match direct upgrade (no poisoning from partially-replayed `running` `items` rows).
    for (const pageSize of [1, 2, 3]) {
      db.exec(`
        BEGIN;
        PRAGMA defer_foreign_keys = ON;
        DELETE FROM resource_pins;
        DELETE FROM artifacts;
        DELETE FROM artifact_revisions;
        DELETE FROM manifest_entries;
        DELETE FROM manifests;
        DELETE FROM items;
        COMMIT;
      `);
      const store = new EventStore(db);
      let cursor = 0;
      for (;;) {
        const batch = store.readAfter(cursor, pageSize);
        if (batch.length === 0) break;
        db.exec("BEGIN;");
        try {
          for (const event of batch) {
            cursor = event.sequence;
            if (event.type === "item.recorded" && event.payload.item.threadId === "t-gone") continue;
            project(db, event);
          }
          db.exec("COMMIT;");
        } catch (error) {
          db.exec("ROLLBACK;");
          throw error;
        }
      }
      checkDatabase(db, `in-db sequential replay (pageSize=${pageSize})`);
    }
  } finally {
    db.close();
  }
});
