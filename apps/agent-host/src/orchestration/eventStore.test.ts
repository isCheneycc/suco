import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../storage/db.ts";
import { EventStore } from "./eventStore.ts";

test("legacy runtime preferences replay as system in both settings and the event patch", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const patch = { providerRuntimes: { codex: { mode: "auto" } } };
  db.prepare("INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, ?)").run(
    "e1",
    "settings.changed",
    JSON.stringify({ settings: patch, patch }),
    1,
    "c1",
  );
  const [event] = new EventStore(db).readAfter(0, 10);
  assert.ok(event?.type === "settings.changed");
  assert.deepEqual(event.payload.settings.providerRuntimes, { codex: { mode: "system" } });
  assert.deepEqual(event.payload.patch, { providerRuntimes: { codex: { mode: "system" } } });
});

test("thread.created events logged before M2b replay with the defaults migration 4 gave their threads", () => {
  const db = openDatabase(":memory:");
  const legacy = {
    thread: {
      id: "old",
      projectId: null,
      title: "",
      parentThreadId: null,
      rootThreadId: "old",
      depth: 0,
      origin: "user",
      pinnedAt: null,
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
    },
  };
  db.prepare("INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, ?)").run(
    "e1",
    "thread.created",
    JSON.stringify(legacy),
    1,
    "c1",
  );
  const [event] = new EventStore(db).readAfter(0, 10);
  assert.ok(event?.type === "thread.created");
  assert.equal(event.payload.thread.permissionMode, "ask");
  assert.deepEqual(event.payload.thread.model, {
    provider: "claude",
    model: "default",
    effort: null,
    speed: null,
    ultracode: false,
  });
  db.close();
});

test("events logged before guests replay with none: turns, queued messages and native bindings", () => {
  const db = openDatabase(":memory:");
  const model = { provider: "claude", model: "opus", effort: null, speed: null, ultracode: false };
  const turn = {
    id: "u1",
    threadId: "t1",
    ordinal: 1,
    status: "pending",
    requestedBy: "user",
    model,
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    createdAt: 1,
    startedAt: null,
    completedAt: null,
  };
  const message = {
    id: "m1",
    threadId: "t1",
    turnId: "u1",
    ordinal: 1,
    createdAt: 1,
    updatedAt: 1,
    kind: "user_message",
    resources: [],
    text: "hi",
  };
  const entry = {
    id: "q1",
    threadId: "t1",
    text: "later",
    resources: [],
    position: 1,
    steering: false,
    pausedAt: null,
    pauseReason: null,
    createdAt: 2,
  };
  const insert = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run("e1", "turn.requested", JSON.stringify({ turn, message }), 1, "c1");
  insert.run("e2", "queue.added", JSON.stringify({ entry }), 2, "c2");
  insert.run(
    "e3",
    "thread.nativeBound",
    JSON.stringify({ threadId: "t1", provider: "claude", nativeThreadId: "n1" }),
    3,
    null,
  );
  const [requested, added, bound] = new EventStore(db).readAfter(0, 10);
  assert.ok(
    requested?.type === "turn.requested" && added?.type === "queue.added" && bound?.type === "thread.nativeBound",
  );
  assert.equal(requested.payload.turn.guest, null);
  assert.ok(requested.payload.message.kind === "user_message" && requested.payload.message.guest === undefined);
  assert.equal(added.payload.entry.guest, null);
  assert.equal(bound.payload.guestModel, null, "the thread's main conversation");
  db.close();
});

test("events logged before sidebar children replay with none brought in and no parent summary", () => {
  const db = openDatabase(":memory:");
  const model = { provider: "claude", model: "opus", effort: null, speed: null, ultracode: false };
  const thread = {
    id: "old",
    projectId: null,
    title: "",
    parentThreadId: null,
    rootThreadId: "old",
    depth: 0,
    origin: "user",
    model,
    permissionMode: "auto",
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
  const handoff = {
    threadId: "old",
    turnId: "u1",
    conversation: "n1",
    handoff: { mode: "full", records: 1, omitted: 0, tokens: 9, after: 0, through: 1 },
  };
  const insert = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run("e1", "thread.created", JSON.stringify({ thread }), 1, "c1");
  insert.run("e2", "turn.handoffDelivered", JSON.stringify(handoff), 2, null);
  const [created, delivered] = new EventStore(db).readAfter(0, 10);
  assert.ok(created?.type === "thread.created");
  assert.deepEqual([created.payload.thread.promotedAt, created.payload.thread.parentSummaryThrough], [null, null]);
  assert.ok(delivered?.type === "turn.handoffDelivered");
  assert.equal(delivered.payload.handoff?.fromParent, false);
  db.close();
});
