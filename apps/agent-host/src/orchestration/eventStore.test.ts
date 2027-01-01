import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "../storage/db.ts";
import { EVENTS_REPLAY_FLOOR_META_KEY, EventStore } from "./eventStore.ts";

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

test("historical queue.paused reasons and provider_changed replay cleanly", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const insert = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, ?)",
  );
  const historicalReasons = [
    "stopped",
    "host_restarted",
    "steer_uncertain",
    "archived",
    "permission_changed",
    "skill_unavailable",
    "skill_check_failed",
    "awaiting_release",
    "skill_provider_changed",
    "provider_changed",
  ];
  for (let i = 0; i < historicalReasons.length; i++) {
    const reason = historicalReasons[i]!;
    insert.run(
      `e-pause-${i}`,
      "queue.paused",
      JSON.stringify({ threadId: "t1", entryIds: [`q-${i}`], pausedAt: 100 + i, reason }),
      100 + i,
      `c-pause-${i}`,
    );
  }
  insert.run(
    "e-added-pc",
    "queue.added",
    JSON.stringify({
      entry: {
        id: "q-restored",
        threadId: "t1",
        text: "restored after account switch",
        resources: [],
        position: 1,
        steering: false,
        pausedAt: 500,
        pauseReason: "provider_changed",
        createdAt: 400,
      },
    }),
    500,
    "c-added-pc",
  );

  const replayed = new EventStore(db).readAfter(0, 50);
  const reasons = replayed
    .filter((e): e is Extract<typeof e, { type: "queue.paused" }> => e.type === "queue.paused")
    .map((e) => e.payload.reason);
  assert.deepEqual(reasons, [
    "stopped",
    "host_restarted",
    "steer_uncertain",
    "archived",
    "permission_changed",
    "skill_unavailable",
    "skill_check_failed",
    "awaiting_release",
    "skill_unavailable",
    "provider_changed",
  ]);
  const added = replayed.at(-1);
  assert.ok(added?.type === "queue.added");
  assert.equal(added.payload.entry.pauseReason, "provider_changed");
  assert.equal(added.payload.entry.preparing, false);
});

test("events_replay_floor is monotonic, fails closed on corruption, and governs canReplayFrom", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const store = new EventStore(db);

  // Empty log: default floor is 0; after=0 can resume, negative or ahead-of-head cannot.
  assert.equal(store.replayFloor(), 0);
  assert.equal(store.canReplayFrom(0, 10), true);
  assert.equal(store.canReplayFrom(-1, 10), false);
  assert.equal(store.canReplayFrom(1, 10), false);
  assert.equal(store.canReplayFrom(null, 10), false);

  const insert = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)",
  );
  for (let i = 1; i <= 10; i++) {
    insert.run(`e-${i}`, i % 2 === 0 ? "settings.changed" : "project.renamed", "{}", i);
  }
  assert.equal(store.headSequence(), 10);

  // Advancing logical floor without physical deletion still forces snapshots for cursors < floor.
  assert.equal(store.advanceReplayFloor(5), 5);
  assert.equal(store.replayFloor(), 5);
  assert.equal(store.canReplayFrom(4, 10), false);
  assert.equal(store.canReplayFrom(5, 10), true);
  assert.equal(store.canReplayFrom(10, 10), true);
  assert.equal(store.canReplayFrom(11, 10), false);

  // Monotonic: attempting to move backwards keeps existing floor.
  assert.equal(store.advanceReplayFloor(2), 5);
  assert.equal(store.replayFloor(), 5);
  assert.equal(store.meta(EVENTS_REPLAY_FLOOR_META_KEY), "5");

  // Physical pruning ahead of floor still respects oldestSequence() - 1.
  store.pruneBefore(8);
  assert.equal(store.canReplayFrom(6, 10), false);
  assert.equal(store.canReplayFrom(7, 10), true);

  // Corrupt values never fall back to 0: canReplayFrom always fails closed to snapshot.
  for (const bad of ["", "-1", "5.5", "01", " 5 ", "abc", "9007199254740992"]) {
    store.setMeta(EVENTS_REPLAY_FLOOR_META_KEY, bad);
    assert.equal(store.replayFloor(), "corrupt", `expected corrupt for ${JSON.stringify(bad)}`);
    assert.equal(store.canReplayFrom(10, 10), false, `must force snapshot on corrupt floor ${JSON.stringify(bad)}`);
    assert.equal(store.canReplayFrom(7, 10), false);
  }

  // Repairing a corrupt floor via advanceReplayFloor moves conservatively to max(nextFloor, head).
  assert.equal(store.advanceReplayFloor(3), 10);
  assert.equal(store.replayFloor(), 10);
  assert.equal(store.canReplayFrom(9, 10), false);
  assert.equal(store.canReplayFrom(10, 10), true);
});

test("canReplayFrom projects logical replay floor over excludedType without leaking trailing hidden events or bypassing physical/visible bounds", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const store = new EventStore(db);

  const insert = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)",
  );
  // Sequences 1..3 are visible; sequences 4..6 are hidden `settings.changed`.
  for (let i = 1; i <= 3; i++) insert.run(`vis-${i}`, "project.renamed", "{}", i);
  for (let i = 4; i <= 6; i++) insert.run(`hid-${i}`, "settings.changed", "{}", i);

  // T3-like logical floor advances to head = 6 while sequences 1..6 are still physically present.
  store.advanceReplayFloor(6);

  // Admin view (excludedType = null): floor is strictly 6.
  assert.equal(store.canReplayFrom(3, 10, null), false);
  assert.equal(store.canReplayFrom(5, 10, null), false);
  assert.equal(store.canReplayFrom(6, 10, null), true);

  // Non-admin view (excludedType = "settings.changed"): effective visible floor is 3.
  // Cursor at 3 (only hidden events in (3, 6]) resumes identically to an idle head=floor=3 state;
  // cursor at 2 (missed visible event 3 <= floor) must snapshot.
  assert.equal(store.canReplayFrom(2, 10, "settings.changed"), false);
  assert.equal(store.canReplayFrom(3, 10, "settings.changed"), true);
  assert.equal(store.canReplayFrom(6, 10, "settings.changed"), true);

  // Appending a visible event at sequence 7 and advancing floor to 7 forces cursor 3 to snapshot.
  insert.run("vis-7", "project.renamed", "{}", 7);
  store.advanceReplayFloor(7);
  assert.equal(store.canReplayFrom(3, 10, "settings.changed"), false);
  assert.equal(store.canReplayFrom(6, 10, "settings.changed"), false);
  assert.equal(store.canReplayFrom(7, 10, "settings.changed"), true);

  // Trailing hidden event at sequence 8 with floor=8 still allows cursor 7, until physical pruning removes <= 7.
  insert.run("hid-8", "settings.changed", "{}", 8);
  store.advanceReplayFloor(8);
  assert.equal(store.canReplayFrom(7, 10, "settings.changed"), true);
  store.pruneBefore(8); // oldestSequence() = 8 -> physicalFloor = 7
  assert.equal(store.canReplayFrom(6, 10, "settings.changed"), false);
  assert.equal(store.canReplayFrom(7, 10, "settings.changed"), true);

  // A floor ahead of head fails closed for all views.
  store.setMeta(EVENTS_REPLAY_FLOOR_META_KEY, "99");
  assert.equal(store.canReplayFrom(8, 10, "settings.changed"), false);
  assert.equal(store.canReplayFrom(8, 10, null), false);
});
