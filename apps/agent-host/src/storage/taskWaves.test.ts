import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { modelMention } from "@suco/protocol";
import { EventStore } from "../orchestration/eventStore.ts";
import { ReadModel } from "../orchestration/readModel.ts";
import { migrate } from "./db.ts";
import { MIGRATIONS } from "./migrations.ts";

// Migration 15 on a database from v0.1: numbers, waves and "chatted in" for what it already holds.

const MODEL = JSON.stringify({ provider: "claude", model: "m", effort: null, speed: null, ultracode: false });

function v01Database() {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 14));
  const thread = (id: string, parent: string | null, root: string, depth: number, origin: string, at: number) =>
    db
      .prepare(
        `INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, created_at, updated_at)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, id, parent, root, depth, origin, at, at);
  const message = (
    id: string,
    threadId: string,
    ordinal: number,
    at: number,
    content: { text: string; origin?: string; taskId?: string | null; references?: string[] },
  ) =>
    db
      .prepare(
        `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
         VALUES (?, ?, 'turn', ?, 'user_message', ?, ?, ?)`,
      )
      .run(id, threadId, ordinal, JSON.stringify({ kind: "user_message", resources: [], ...content }), at, at);
  const task = (id: string, requester: string, child: string, ordinal: number, at: number, outer: string | null) =>
    db
      .prepare(
        `INSERT INTO tasks (id, requester_thread_id, child_thread_id, title, task, project_id, target, context_mode,
           permission_mode, source, generation, status, outer_task_id, ordinal, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'do it', NULL, ?, 'task_only', 'auto', 'agent', 1, 'completed', ?, ?, ?, ?)`,
      )
      .run(id, requester, child, `title ${id}`, MODEL, outer, ordinal, at, at);

  // Root "r": the user asks twice; the first request delegates a (which delegates a1 in its child) and b, the
  // second c. The user also chatted in a's child, which then delegated a2.
  thread("r", null, "r", 0, "user", 1);
  message("m1", "r", 1, 10, { text: `first   request ${modelMention("codex", "gpt")}\nplease`, origin: "user" });
  task("a", "r", "ca", 2, 11, null);
  thread("ca", "r", "r", 1, "delegation", 11);
  message("ma", "ca", 1, 11, { text: "do it", origin: "agent", taskId: "a" });
  // Same timestamp as its outer task: still worked out from it.
  task("a1", "ca", "ca1", 2, 11, "a");
  thread("ca1", "ca", "r", 2, "delegation", 11);
  task("b", "r", "cb", 3, 12, null);
  thread("cb", "r", "r", 1, "delegation", 12);
  message("w", "r", 4, 13, { text: "wake up", origin: "system", taskId: "a" });
  task("b2", "r", "cb2", 5, 14, null);
  thread("cb2", "r", "r", 1, "delegation", 14);
  message("m2", "r", 6, 20, { text: "second", origin: "user" });
  task("c", "r", "cc", 7, 21, null);
  thread("cc", "r", "r", 1, "delegation", 21);
  message("mine", "ca", 3, 30, { text: "my own words", origin: "user" });
  task("a2", "ca", "ca2", 4, 31, null);
  thread("ca2", "ca", "r", 2, "delegation", 31);
  // Another tree, with a task from before any message of the user's.
  thread("s", null, "s", 0, "user", 40);
  task("s1", "s", "cs1", 1, 41, null);
  thread("cs1", "s", "s", 1, "delegation", 41);
  return db;
}

test("migration 15 numbers each tree's tasks in creation order and finds their waves", () => {
  const db = v01Database();
  migrate(db, MIGRATIONS);
  const read = new ReadModel(db);
  const got = Object.fromEntries(
    read.tasks().map((t) => [t.id, [t.number, t.waveId, t.waveTitle, t.waveStartedAt]] as const),
  );
  assert.deepEqual(got, {
    a: [1, "m1", "first request please", 10],
    a1: [2, "m1", "first request please", 10],
    b: [3, "m1", "first request please", 10],
    // The wake-up is no request: it carries on the first.
    b2: [4, "m1", "first request please", 10],
    c: [5, "m2", "second", 20],
    a2: [6, "mine", "my own words", 30],
    s1: [1, "s1", "title s1", 41],
  });
  assert.equal(read.lastTaskNumber("r"), 6);
  assert.equal(read.lastTaskNumber("s"), 1);
  // Chatted in: the roots, and the child the user wrote in; not the children that only had tasks.
  const chatted = Object.fromEntries(read.threads().map((t) => [t.id, t.userMessagedAt]));
  assert.deepEqual(chatted, { r: 10, ca: 30, ca1: null, cb: null, cb2: null, cc: null, ca2: null, s: null, cs1: null });
});

test("task events logged before migration 15 replay with the numbers and waves it gave", () => {
  const db = v01Database();
  migrate(db, MIGRATIONS);
  const events = new EventStore(db);
  const migrated = events.headSequence();
  const legacyTask = {
    id: "b",
    requesterThreadId: "r",
    childThreadId: "cb",
    title: "title b",
    task: "do it",
    context: null,
    projectId: null,
    target: JSON.parse(MODEL),
    contextMode: "task_only",
    permissionMode: "auto",
    source: "agent",
    generation: 1,
    status: "running",
    summary: null,
    error: null,
    outerTaskId: null,
    outerGeneration: null,
    startedAt: 12,
    resultTurnId: null,
    ordinal: 3,
    createdAt: 12,
    updatedAt: 12,
    completedAt: null,
  };
  const insert = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)",
  );
  insert.run("e1", "task.created", JSON.stringify({ task: legacyTask }), 12);
  // A task deleted since: nothing left to read its number from.
  insert.run("e2", "task.changed", JSON.stringify({ task: { ...legacyTask, id: "gone", title: "gone" } }), 13);
  const [created, gone] = events.readAfter(migrated, 10);
  assert.ok(created?.type === "task.created" && gone?.type === "task.changed");
  const pick = ({ number, waveId, waveTitle, waveStartedAt }: typeof created.payload.task) => ({
    number,
    waveId,
    waveTitle,
    waveStartedAt,
  });
  assert.deepEqual(pick(created.payload.task), {
    number: 3,
    waveId: "m1",
    waveTitle: "first request please",
    waveStartedAt: 10,
  });
  assert.deepEqual(pick(gone.payload.task), { number: 0, waveId: "gone", waveTitle: "gone", waveStartedAt: 12 });
});

test("migration 15 takes creation order and the outer task from the log, and a wake-up's task for the wave", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS.slice(0, 14));
  const exec = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const thread = (id: string, parent: string | null, depth: number, origin: string) =>
    exec(
      `INSERT INTO threads (id, project_id, title, parent_thread_id, root_thread_id, depth, origin, created_at, updated_at)
       VALUES (?, NULL, ?, ?, 'r', ?, ?, 1, 1)`,
      id,
      id,
      parent,
      depth,
      origin,
    );
  const message = (id: string, threadId: string, ordinal: number, content: object) =>
    exec(
      `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
       VALUES (?, ?, 'turn', ?, 'user_message', ?, ?, ?)`,
      id,
      threadId,
      ordinal,
      JSON.stringify({ kind: "user_message", resources: [], references: [], taskId: null, ...content }),
      ordinal,
      ordinal,
    );
  const task = (id: string, requester: string, child: string, ordinal: number, outerNow: string | null) =>
    exec(
      `INSERT INTO tasks (id, requester_thread_id, child_thread_id, title, task, project_id, target, context_mode,
         permission_mode, source, generation, status, outer_task_id, ordinal, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'do it', NULL, ?, 'task_only', 'auto', 'agent', 1, 'completed', ?, ?, 50, 50)`,
      id,
      requester,
      child,
      `title ${id}`,
      MODEL,
      outerNow,
      ordinal,
    );
  const created = (taskId: string, outerTaskId: string | null) =>
    exec(
      "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, 'task.created', ?, 50, NULL)",
      `e-${taskId}`,
      JSON.stringify({ task: { id: taskId, outerTaskId } }),
    );

  thread("r", null, 0, "user");
  // Request A delegates "z" (slow); request B delegates "y"; A's result wakes r, which then delegates "x".
  message("mA", "r", 1, { text: "request A", origin: "user" });
  task("z", "r", "cz", 2, null);
  thread("cz", "r", 1, "delegation");
  message("mB", "r", 3, { text: "request B", origin: "user" });
  task("y", "r", "cy", 4, null);
  thread("cy", "r", 1, "delegation");
  message("wake", "r", 5, { text: "z finished", origin: "system", taskId: "z" });
  task("x", "r", "cx", 6, null);
  thread("cx", "r", 1, "delegation");
  // In z's child the user wrote and the child delegated "w"; later a follow-up of w from z's work rewrote its outer task.
  message("zTask", "cz", 1, { text: "slow", origin: "agent", taskId: "z" });
  message("mine", "cz", 2, { text: "my own words", origin: "user" });
  task("w", "cz", "cw", 3, "z");
  thread("cw", "cz", 2, "delegation");
  // All created in the same millisecond: the log says in which order (ids would say otherwise).
  created("z", null);
  created("y", null);
  created("x", null);
  created("w", null);

  migrate(db, MIGRATIONS);
  const got = Object.fromEntries(new ReadModel(db).tasks().map((t) => [t.id, [t.number, t.waveId]] as const));
  assert.deepEqual(got, { z: [1, "mA"], y: [2, "mB"], x: [3, "mA"], w: [4, "mine"] });
});

test("an old event of a task deleted since replays with its long title cut to a wave title's length", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db, MIGRATIONS);
  const title = "长".repeat(200);
  db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES ('e1', 'task.changed', ?, 1, NULL)",
  ).run(
    JSON.stringify({
      task: {
        id: "gone",
        requesterThreadId: "r",
        childThreadId: "c",
        title,
        task: "do it",
        context: null,
        projectId: null,
        target: JSON.parse(MODEL),
        contextMode: "task_only",
        permissionMode: "auto",
        source: "agent",
        generation: 1,
        status: "completed",
        summary: null,
        error: null,
        outerTaskId: null,
        outerGeneration: null,
        startedAt: 1,
        resultTurnId: null,
        ordinal: 1,
        createdAt: 1,
        updatedAt: 1,
        completedAt: null,
      },
    }),
  );
  const [event] = new EventStore(db).readAfter(0, 10);
  assert.ok(event?.type === "task.changed");
  assert.equal(event.payload.task.waveTitle.length, 120);
  assert.ok(event.payload.task.waveTitle.endsWith("…"));
});
