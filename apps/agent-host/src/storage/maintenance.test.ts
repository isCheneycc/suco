import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { type Command, INTERNAL_COMMAND_ID_PREFIX, PAIR_PATH, RpcMethods, SessionResponse } from "@suco/protocol";
import {
  FILE_EVIDENCE_BACKFILL_META_KEY,
  isFileEvidenceReady,
  readRestoreRecords,
  readTurnCaptureSummaryFromEvidence,
  runFileEvidenceBackfillStep,
} from "../checkpoints/fileEvidence.ts";
import { TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT } from "../git/touches.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { startHost } from "../host.ts";
import { CODEX_ARCHIVE } from "../orchestration/codexArchives.ts";
import { EVENTS_REPLAY_FLOOR_META_KEY, EventStore } from "../orchestration/eventStore.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { searchMessages } from "../search/messages.ts";
import { SessionManager } from "../sessions/manager.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { newSecret, openSession, TestSocket } from "../testing/hostClient.ts";
import { environmentId, migrate, openDatabase } from "./db.ts";
import {
  pruneEventsStep,
  pruneLegacyEphemeralReceiptsStep,
  pruneOutboxStep,
  runIncrementalVacuumStep,
  runOptimize,
  startStorageMaintenance,
} from "./maintenance.ts";
import { MIGRATIONS } from "./migrations.ts";

const quiet = () => {};
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const done of cleanups.splice(0).toReversed()) await done();
});

function insertDummyEvents(
  db: DatabaseSync,
  count: number,
  opts: { type?: string; payload?: string; prefix?: string } = {},
): number[] {
  const stmt = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL) RETURNING sequence",
  );
  const prefix = opts.prefix ?? randomUUID();
  return Array.from(
    { length: count },
    (_, i) =>
      (
        stmt.get(
          `${prefix}-${i}`,
          opts.type ?? "project.renamed",
          opts.payload ?? '{"projectId":"p","name":"n"}',
          1000 + i,
        ) as { sequence: number }
      ).sequence,
  );
}

const createThreadCmd = (id: string): Command => ({
  type: "thread.create",
  threadId: id,
  projectId: null,
  title: id,
  ...THREAD_DEFAULTS,
});

test("WS resume obeys events_replay_floor (replay, snapshot, corrupt fail-closed) and data.clear RPC advances floor", async () => {
  const secret = newSecret();
  const host = await startHost({
    secret,
    databasePath: ":memory:",
    mode: "daemon",
    portBase: 0,
    replayLimit: 50,
    log: quiet,
  });
  cleanups.push(() => host.close());

  const token = await openSession(host.port, secret);
  const admin = await TestSocket.resume(host.port, token);
  cleanups.push(() => admin.close());
  const dispatch = async (command: Command) => {
    const res = await admin.request("orchestration.dispatch", { commandId: randomUUID(), command });
    assert.equal(res.type, "response");
  };

  await admin.snapshot();
  await dispatch(createThreadCmd("t1"));
  const b1 = await admin.next();
  assert.equal(b1.type, "eventBatch");
  await dispatch(createThreadCmd("t2"));
  const b2 = await admin.next();
  assert.equal(b2.type, "eventBatch");
  const seqAfterT2 = host.orchestrator.events.headSequence();
  await dispatch(createThreadCmd("t3"));
  await admin.next();

  // Floor at seqAfterT2: cursorAfterT2 replays t3; cursorAfterT1 snapshots; corrupt floor forces snapshot even at head.
  host.orchestrator.events.advanceReplayFloor(seqAfterT2);
  const okSock = await TestSocket.resume(host.port, token);
  cleanups.push(() => okSock.close());
  okSock.send({ type: "subscribe", stream: "orchestration", cursor: b2.nextCursor });
  const subOk = await okSock.next();
  assert.ok(subOk.type === "subscribed" && subOk.cursor === b2.nextCursor);
  const replayed = await okSock.next();
  assert.ok(
    replayed.type === "eventBatch" &&
      replayed.events.some((e) => (e as { payload?: { thread?: { id: string } } }).payload?.thread?.id === "t3"),
  );

  const oldSock = await TestSocket.resume(host.port, token);
  cleanups.push(() => oldSock.close());
  const snapOld = await oldSock.snapshot(b1.nextCursor);
  assert.notEqual(snapOld.cursor, b1.nextCursor);
  assert.ok(snapOld.snapshot.threads.some((t) => t.id === "t3"));

  host.orchestrator.events.setMeta(EVENTS_REPLAY_FLOOR_META_KEY, "not-a-number");
  const corruptSock = await TestSocket.resume(host.port, token);
  cleanups.push(() => corruptSock.close());
  const snapCorrupt = await corruptSock.snapshot(subOk.headCursor);
  assert.notEqual(snapCorrupt.cursor, subOk.headCursor);
  assert.equal(snapCorrupt.snapshot.threads.length, 3);

  const previewRes = await admin.request("data.clearPreview", {});
  assert.equal(previewRes.type, "response");
  await dispatch({ type: "data.clear", ...RpcMethods["data.clearPreview"].result.parse(previewRes.result) });
  const postClearHead = host.orchestrator.events.headSequence();
  assert.equal(host.orchestrator.events.replayFloor(), postClearHead);
  assert.equal(host.orchestrator.events.oldestSequence(), postClearHead);
});

test("hidden settings.changed flood preserves non-admin visible replay window and keeps floor transitions indistinguishable", async () => {
  const secret = newSecret();
  const host = await startHost({
    secret,
    databasePath: ":memory:",
    mode: "daemon",
    portBase: 0,
    replayLimit: 6,
    log: quiet,
  });
  cleanups.push(() => host.close());

  const token = await openSession(host.port, secret);
  const admin = await TestSocket.resume(host.port, token);
  cleanups.push(() => admin.close());
  const dispatch = async (command: Command) => {
    const res = await admin.request("orchestration.dispatch", { commandId: randomUUID(), command });
    assert.equal(res.type, "response");
  };

  const pairRes = await admin.request("auth.createPairing", { subjectId: "viewer", scopes: ["read"], ttlMs: 60_000 });
  assert.equal(pairRes.type, "response");
  const { pairingCode } = RpcMethods["auth.createPairing"].result.parse(pairRes.result);
  const res = await fetch(`http://127.0.0.1:${host.port}${PAIR_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode, deviceId: "phone", deviceName: "Phone" }),
  });
  assert.equal(res.status, 200);
  const nonAdminToken = SessionResponse.parse(await res.json()).sessionToken;

  const viewer = await TestSocket.resume(host.port, nonAdminToken);
  cleanups.push(() => viewer.close());
  for (let i = 0; i < 4; i++) await dispatch(createThreadCmd(`pre-${i}`));
  const { cursor: viewerCursor } = await viewer.snapshot();
  viewer.close();
  await viewer.closed;

  await dispatch(createThreadCmd("after-cut"));
  for (let i = 0; i < 40; i++)
    await dispatch({ type: "settings.update", patch: { editor: i % 2 === 0 ? "zed" : "vscode" } });
  while (pruneEventsStep(host.db, { retainEvents: 12, minVisibleEvents: 8, batchSize: 10 }).more) {
    // drain
  }

  const subscribeOnce = async (cursor: string) => {
    const s = await TestSocket.resume(host.port, nonAdminToken);
    try {
      s.send({ type: "subscribe", stream: "orchestration", cursor });
      return { subscribed: await s.next(), first: await s.next() };
    } finally {
      s.close();
      await s.closed;
    }
  };

  const resumed = await subscribeOnce(viewerCursor);
  assert.ok(resumed.subscribed.type === "subscribed" && resumed.subscribed.cursor === viewerCursor);
  assert.ok(resumed.first.type === "eventBatch");
  assert.deepEqual(
    resumed.first.events.map((e) => (e as { type: string }).type),
    ["workspace.created", "thread.created"],
  );

  // S4: Floor at S (no new events) vs S + 3 hidden events produce identical empty eventBatch; visible event forces snapshot.
  const cursorAtS = resumed.subscribed.headCursor;
  host.orchestrator.events.advanceReplayFloor(host.orchestrator.events.headSequence());
  const idleCase = await subscribeOnce(cursorAtS);
  assert.deepEqual(idleCase.first, {
    type: "eventBatch",
    stream: "orchestration",
    prevCursor: cursorAtS,
    nextCursor: idleCase.subscribed.type === "subscribed" ? idleCase.subscribed.headCursor : "",
    events: [],
  });

  for (let i = 0; i < 3; i++)
    await dispatch({ type: "settings.update", patch: { editor: i % 2 === 0 ? "cursor" : "zed" } });
  host.orchestrator.events.advanceReplayFloor(host.orchestrator.events.headSequence());
  const hiddenCase = await subscribeOnce(cursorAtS);
  assert.deepEqual(hiddenCase.first, {
    type: "eventBatch",
    stream: "orchestration",
    prevCursor: cursorAtS,
    nextCursor: hiddenCase.subscribed.type === "subscribed" ? hiddenCase.subscribed.headCursor : "",
    events: [],
  });

  await dispatch(createThreadCmd("post-t3-visible"));
  host.orchestrator.events.advanceReplayFloor(host.orchestrator.events.headSequence());
  assert.equal((await subscribeOnce(cursorAtS)).first.type, "snapshot");
});

test("file_evidence_backfill completion advances events_replay_floor atomically and unblocks pruneEventsStep", () => {
  const dir = realpathSync(makeTempDir("suco-t3-floor-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");
  const seed = new DatabaseSync(dbPath);
  try {
    migrate(seed, MIGRATIONS.slice(0, 56));
    seed.prepare("INSERT INTO host_meta(key, value) VALUES ('environment_id', ?)").run(randomUUID());
    insertDummyEvents(seed, 5, { prefix: "legacy" });
  } finally {
    seed.close();
  }
  const db = openDatabase(dbPath);
  cleanups.push(() => db.close());
  const events = new EventStore(db);

  assert.equal(isFileEvidenceReady(db), false);
  assert.equal(
    pruneEventsStep(db, { retainEvents: 2, minVisibleEvents: 2, batchSize: 2 }).skipped,
    "file_evidence_not_ready",
  );
  insertDummyEvents(db, 1, { prefix: "live" });
  const headAtFinish = events.headSequence();
  assert.equal(runFileEvidenceBackfillStep(db, 2), true);
  assert.equal(events.replayFloor(), 0);
  while (runFileEvidenceBackfillStep(db, 2)) {
    // finish
  }
  assert.equal(events.replayFloor(), headAtFinish);
  assert.equal(pruneEventsStep(db, { retainEvents: 100, minVisibleEvents: 100, batchSize: 3 }).deleted, 3);
  assert.equal(pruneEventsStep(db, { retainEvents: 100, minVisibleEvents: 100, batchSize: 3 }).deleted, 2);
  assert.equal(events.oldestSequence(), headAtFinish);
});

test("pruneEventsStep enforces pending codex.archive rearchive bounds and fails closed on malformed rearchive", () => {
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());
  const events = new EventStore(db);
  insertDummyEvents(db, 50, { prefix: "ev" });

  const insOutbox = db.prepare(
    "INSERT INTO outbox (kind, payload, source_sequence, status, available_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1000, 1000, 1000) RETURNING id",
  );
  const r20 = (
    insOutbox.get(
      CODEX_ARCHIVE,
      JSON.stringify({ nativeThreadId: "n1", reason: "rearchive", hadOwnership: true, afterSequence: 20 }),
      20,
      "pending",
    ) as { id: number }
  ).id;
  const r12 = (
    insOutbox.get(
      CODEX_ARCHIVE,
      JSON.stringify({ nativeThreadId: "n2", reason: "rearchive", hadOwnership: false, afterSequence: 12 }),
      12,
      "pending",
    ) as { id: number }
  ).id;
  insOutbox.get(
    CODEX_ARCHIVE,
    JSON.stringify({ threadId: "t1", nativeThreadId: "n3", reason: "archived" }),
    5,
    "pending",
  );

  const s1 = pruneEventsStep(db, { retainEvents: 10, minVisibleEvents: 10, batchSize: 7 });
  assert.deepEqual([s1.replayFloor, s1.deleteThrough, s1.deleted, s1.more, s1.rearchiveBacklog], [40, 12, 7, true, 28]);
  assert.equal(pruneEventsStep(db, { retainEvents: 10, minVisibleEvents: 10, batchSize: 7 }).deleted, 5);
  assert.equal(events.oldestSequence(), 13);

  db.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(r12);
  assert.equal(pruneEventsStep(db, { retainEvents: 10, minVisibleEvents: 10, batchSize: 20 }).deleted, 8);
  assert.equal(events.oldestSequence(), 21);

  const badRow = (insOutbox.get(CODEX_ARCHIVE, "{broken-json", 21, "pending") as { id: number }).id;
  db.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(r20);
  assert.equal(
    pruneEventsStep(db, { retainEvents: 10, minVisibleEvents: 10, batchSize: 50 }).skipped,
    "rearchive_blocked",
  );
  db.prepare("UPDATE outbox SET payload = ? WHERE id = ?").run(
    JSON.stringify({ nativeThreadId: "n4", reason: "rearchive", hadOwnership: true }),
    badRow,
  );
  assert.equal(
    pruneEventsStep(db, { retainEvents: 10, minVisibleEvents: 10, batchSize: 50 }).skipped,
    "rearchive_blocked",
  );

  db.prepare("UPDATE outbox SET status = 'failed' WHERE id = ?").run(badRow);
  assert.equal(pruneEventsStep(db, { retainEvents: 10, minVisibleEvents: 10, batchSize: 50 }).deleted, 20);
  assert.deepEqual([events.oldestSequence(), events.headSequence()], [41, 50]);
});

test("SessionManager skips receipts only for item.record; guards reject misuse; legacy cleanup is exact", async () => {
  const base = realpathSync(makeTempDir("suco-receipts-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());

  const orchestrator = new Orchestrator(db, { scratchRoot: base });
  const adapter = new FakeAdapter({ fork: {} });
  const providers = new ProviderRegistry([adapter], { log: quiet, quotaIntervalMs: 0 });
  await providers.refresh("claude");
  const sessions = new SessionManager({ orchestrator, providers, log: quiet });
  sessions.start();
  cleanups.push(() => sessions.stop());

  const createEnv = { commandId: "client-create-1", command: createThreadCmd("t1") };
  assert.equal(orchestrator.dispatch(createEnv).duplicate, false);
  assert.equal(orchestrator.dispatch(createEnv).duplicate, true);

  orchestrator.dispatch({
    commandId: "client-send-1",
    command: { type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "hello" },
  });
  await sessions.idle();
  const session = adapter.sessions[0]!;
  session.emit({
    type: "tool.completed",
    itemId: "tool-1",
    turnId: session.turnId!,
    tool: { kind: "command", command: "echo hi", cwd: null },
    status: "completed",
    output: "hi",
  });
  session.reply("assistant reply");
  await sessions.idle();

  const itemEvs = db.prepare("SELECT command_id FROM events WHERE type = 'item.recorded'").all() as Array<{
    command_id: string | null;
  }>;
  assert.ok(itemEvs.length >= 2 && itemEvs.every((r) => r.command_id === null));
  assert.equal(
    (db.prepare("SELECT count(*) AS n FROM command_receipts WHERE command_type = 'item.record'").get() as { n: number })
      .n,
    0,
  );
  assert.ok(
    (
      db
        .prepare(
          "SELECT count(*) AS n FROM command_receipts WHERE command_id GLOB 'suco:session:*' AND command_type = 'turn.markCompleted'",
        )
        .get() as { n: number }
    ).n >= 1,
  );

  const digest = "a".repeat(64);
  const itemCmd: Command = {
    type: "item.record",
    threadId: "t1",
    turnId: orchestrator.readModel.latestTurn("t1")!.id,
    itemId: "g1",
    content: { kind: "assistant_message", text: "blocked" },
  };
  for (const env of [
    {
      commandId: `${INTERNAL_COMMAND_ID_PREFIX}session:bad-rename`,
      command: { type: "thread.rename", threadId: "t1", title: "x" } as Command,
    },
    { commandId: "client-id", command: itemCmd },
    { commandId: "suco:mcp:mail-guard", command: itemCmd },
    { commandId: "suco:rollback:guard-1", command: itemCmd },
    { commandId: `${INTERNAL_COMMAND_ID_PREFIX}session:bad-rpc`, command: itemCmd, rpcResult: { ok: true } },
    {
      commandId: `${INTERNAL_COMMAND_ID_PREFIX}session:bad-actor`,
      command: itemCmd,
      identity: { actorId: "device:1", digest },
    },
  ]) {
    assert.throws(
      () => orchestrator.dispatch({ ...env, recordReceipt: false }),
      /recordReceipt: false is not permitted/,
    );
  }

  const insRec = db.prepare(
    "INSERT INTO command_receipts (command_id, command_type, last_sequence, committed_at, delivery_status, actor_id, command_digest, result_json) VALUES (?, ?, 1, 1000, ?, ?, ?, ?)",
  );
  for (let i = 0; i < 5; i++) insRec.run(`suco:session:legacy-${i}`, "item.record", null, "host", digest, null);
  const protectedRows: Array<[string, string, string | null, string | null, string | null]> = [
    ["suco:mcp:mail-1", "item.record", null, "host", null],
    ["suco:rollback:abc123", "item.record", null, "host", null],
    ["suco:session:keep-type", "turn.markCompleted", null, "host", null],
    ["suco:session:keep-actor", "item.record", null, "device:phone", null],
    ["suco:session:keep-null-actor", "item.record", null, null, null],
    ["suco:session:keep-delivery", "item.record", "delivered", "host", null],
    ["suco:session:keep-result", "item.record", null, "host", "{}"],
    ["SUCO:SESSION:keep-case", "item.record", null, "host", null],
    ["client-item-record-1", "item.record", null, "device:phone", null],
  ];
  for (const [id, type, delivery, actor, res] of protectedRows) insRec.run(id, type, delivery, actor, digest, res);

  const b1 = pruneLegacyEphemeralReceiptsStep(db, { batchSize: 3 });
  assert.deepEqual([b1.deleted, b1.more], [3, true]);
  const b2 = pruneLegacyEphemeralReceiptsStep(db, { batchSize: 3, afterCommandId: b1.lastCommandId! });
  assert.deepEqual([b2.deleted, b2.more], [2, false]);

  const remaining = new Set(
    (db.prepare("SELECT command_id FROM command_receipts").all() as { command_id: string }[]).map((r) => r.command_id),
  );
  for (let i = 0; i < 5; i++) assert.equal(remaining.has(`suco:session:legacy-${i}`), false);
  for (const [id] of protectedRows) assert.equal(remaining.has(id), true, `must preserve ${id}`);
});

test("pruneOutboxStep & pruneEventsStep preserve evidence consistency and protect done file effects with incomplete siblings or corrupt payloads", () => {
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());
  const envId = environmentId(db);
  const model = JSON.stringify({ provider: "codex", model: "gpt", effort: null, speed: null, ultracode: false });
  db.prepare(
    "INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, checkout_id, managed, delivery_state, created_at, updated_at) VALUES ('w1', ?, 'p1', 'local', '/repo', 1, 'chk', 0, 'active', 1000, 1000)",
  ).run(envId);
  db.prepare(
    "INSERT INTO projects(id, name, path, default_workspace_id, created_at, updated_at) VALUES ('p1', 'P', '/repo', 'w1', 1000, 1000)",
  ).run();
  db.prepare(
    "INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at) VALUES ('t1', 'w1', 'p1', 't1', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)",
  ).run(model);
  db.prepare(
    "INSERT INTO turns(id, thread_id, workspace_id, workspace_version, ordinal, status, requested_by, model, created_at, started_at, completed_at) VALUES ('u1', 't1', 'w1', 1, 1, 'completed', 'user', ?, 1000, 1000, 2000)",
  ).run(model);

  insertDummyEvents(db, 10, { prefix: "ev" });
  const addOutbox = (kind: string, payload: string, seq: number | null, status: string, at = 1000) =>
    (
      db
        .prepare(
          "INSERT INTO outbox (kind, payload, source_sequence, status, available_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
        )
        .get(kind, payload, seq, status, at, at, at) as { id: number }
    ).id;

  const settledTurnEff = addOutbox(TURN_TOUCHES_EFFECT, JSON.stringify({ turnId: "u1", capture: true }), 5, "done");
  const settledToolEff = addOutbox(TOOL_TOUCHES_EFFECT, JSON.stringify({ itemId: "it1" }), 4, "done");
  db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_effect_id, capture_settled, settled_capture_version) VALUES ('u1', 't1', 3, 5, 'w1', 1, ?, 1, ?)",
  ).run(settledTurnEff, settledTurnEff);
  db.prepare(
    "INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, effect_id, settled, detail_json) VALUES (4, 'file_change', 't1', 'u1', 'it1', ?, 1, '{\"tool\":{\"kind\":\"file_change\",\"changes\":[]}}')",
  ).run(settledToolEff);
  db.prepare(
    "INSERT INTO turn_change_sets(id, environment_id, workspace_id, workspace_version, checkout_id, turn_id, capture_version, before_ref, after_ref, before_tree, after_tree, scope_prefix, status, complete, failure_reason, created_at, updated_at) VALUES ('cap-u1', ?, 'w1', 1, 'chk', 'u1', ?, NULL, NULL, ?, ?, '', 'captured', 1, NULL, 1000, 1000)",
  ).run(envId, settledTurnEff, "1".repeat(40), "1".repeat(40));

  db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version) VALUES ('u3', 't1', 8, 9, 'w1', 1)",
  ).run();
  const keptIds = [
    addOutbox("test.pending", "{}", null, "pending"),
    addOutbox("test.failed", "{}", null, "failed"),
    addOutbox("test.fresh", "{}", null, "done", 90_000),
    addOutbox(TURN_TOUCHES_EFFECT, JSON.stringify({ turnId: "u2", capture: true }), 6, "done"),
    addOutbox(TURN_TOUCHES_EFFECT, JSON.stringify({ turnId: "u2", capture: false }), 6, "pending"),
    addOutbox(TOOL_TOUCHES_EFFECT, JSON.stringify({ itemId: "it2" }), 7, "done"),
    addOutbox(TOOL_TOUCHES_EFFECT, JSON.stringify({ itemId: "it2" }), 7, "failed"),
    addOutbox(TURN_TOUCHES_EFFECT, "{invalid-json", 8, "done"),
    addOutbox(TURN_TOUCHES_EFFECT, "{invalid-null-seq", null, "done"),
    addOutbox(TURN_TOUCHES_EFFECT, JSON.stringify({ turnId: "wrong-turn" }), 9, "done"),
  ];

  db.prepare("INSERT INTO host_meta(key, value) VALUES (?, ?)").run(
    FILE_EVIDENCE_BACKFILL_META_KEY,
    JSON.stringify({ cursor: 0, target: 1 }),
  );
  assert.equal(pruneOutboxStep(db, { retainDoneMs: 0, now: 50_000 }).skipped, "file_evidence_not_ready");
  db.prepare("DELETE FROM host_meta WHERE key = ?").run(FILE_EVIDENCE_BACKFILL_META_KEY);

  while (pruneEventsStep(db, { retainEvents: 2, minVisibleEvents: 2, batchSize: 3 }).more) {
    // drain
  }
  assert.equal((db.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n, 2);

  let outboxDeleted = 0;
  for (;;) {
    const res = pruneOutboxStep(db, { retainDoneMs: 1_000, batchSize: 1, now: 50_000 });
    outboxDeleted += res.deleted;
    if (!res.more) break;
  }
  assert.equal(outboxDeleted, 2);
  assert.deepEqual(
    (db.prepare("SELECT id FROM outbox ORDER BY id ASC").all() as { id: number }[]).map((r) => r.id),
    keptIds,
  );
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u1")?.effectDone, true);
  assert.deepEqual(
    readRestoreRecords(db, "u1").map((r) => [r.sequence, r.settled]),
    [
      [4, true],
      [5, true],
      [9, false],
    ],
  );
});

test("runIncrementalVacuumStep reclaims freelist pages without altering items.rowid/FTS and skips legacy auto_vacuum=0 DBs", () => {
  const dir = realpathSync(makeTempDir("suco-inc-vacuum-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDatabase(join(dir, "fresh.sqlite"));
  cleanups.push(() => db.close());
  assert.equal((db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum, 2);

  const model = JSON.stringify({ provider: "codex", model: "gpt", effort: null, speed: null, ultracode: false });
  db.prepare(
    "INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at) VALUES ('t1', 'w1', NULL, 'Main', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)",
  ).run(model);
  const insItem = db.prepare(
    "INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, 't1', 'u1', ?, ?, ?, ?, ?)",
  );
  insItem.run("m1", 1, "user_message", JSON.stringify({ kind: "user_message", text: "alphaSearchToken" }), 1, 1);
  insItem.run("m2", 2, "assistant_message", JSON.stringify({ kind: "assistant_message", text: "deletedMiddle" }), 2, 2);
  insItem.run(
    "m3",
    3,
    "assistant_message",
    JSON.stringify({ kind: "assistant_message", text: "gammaSearchToken" }),
    3,
    3,
  );
  insItem.run("m4", 4, "user_message", JSON.stringify({ kind: "user_message", text: "deletedFourth" }), 4, 4);
  insItem.run(
    "m5",
    5,
    "assistant_message",
    JSON.stringify({ kind: "assistant_message", text: '```openui\nroot = Title("OpenUiVacuumCheck", "md")\n```' }),
    5,
    5,
  );
  db.prepare("DELETE FROM items WHERE id IN ('m2', 'm4')").run();
  const rowidsBefore = (
    db.prepare("SELECT id, rowid FROM items ORDER BY rowid ASC").all() as Array<{ id: string; rowid: number }>
  ).map((r) => [r.id, r.rowid]);

  db.exec("BEGIN IMMEDIATE");
  insertDummyEvents(db, 400, { payload: JSON.stringify({ blob: "x".repeat(4000) }), prefix: "bulk" });
  db.exec("COMMIT");
  db.prepare("DELETE FROM events WHERE sequence < ?").run(new EventStore(db).headSequence());

  const freeBefore = (db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
  const pagesBefore = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
  assert.ok(freeBefore > 200);
  assert.equal(
    runIncrementalVacuumStep(db, { minFreePages: freeBefore + 100, minFreeRatio: 0.05 }).skipped,
    "below_threshold",
  );

  let totalReclaimed = 0;
  for (let steps = 0; steps < 50; steps++) {
    const res = runIncrementalVacuumStep(db, { minFreePages: 50, minFreeRatio: 0.1, pagesPerStep: 64 });
    totalReclaimed += res.reclaimedPages;
    if (!res.more) break;
  }
  assert.ok(
    totalReclaimed >= 150 && (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count < pagesBefore,
  );
  assert.deepEqual(
    (db.prepare("SELECT id, rowid FROM items ORDER BY rowid ASC").all() as Array<{ id: string; rowid: number }>).map(
      (r) => [r.id, r.rowid],
    ),
    rowidsBefore,
  );
  assert.deepEqual(
    searchMessages(db, "alphaSearchToken").hits.map((h) => h.itemId),
    ["m1"],
  );
  assert.deepEqual(
    searchMessages(db, "gammaSearchToken").hits.map((h) => h.itemId),
    ["m3"],
  );
  assert.deepEqual(
    searchMessages(db, "OpenUiVacuumCheck").hits.map((h) => h.itemId),
    ["m5"],
  );
  runOptimize(db);
  assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");

  const legacyPath = join(dir, "legacy.sqlite");
  const seed = new DatabaseSync(legacyPath);
  try {
    migrate(seed, MIGRATIONS.slice(0, 56));
    seed.prepare("INSERT INTO host_meta(key, value) VALUES ('environment_id', ?)").run(randomUUID());
  } finally {
    seed.close();
  }
  const legacyDb = openDatabase(legacyPath);
  cleanups.push(() => legacyDb.close());
  const legacyRes = runIncrementalVacuumStep(legacyDb, { force: true });
  assert.deepEqual([legacyRes.autoVacuum, legacyRes.skipped], [0, "not_incremental"]);
});

test("startStorageMaintenance yields when busy, drains in batches when idle, rate-limits backlog warnings, and stops cleanly", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());

  insertDummyEvents(db, 30, { prefix: "sched" });
  db.prepare(
    "INSERT INTO command_receipts (command_id, command_type, last_sequence, committed_at, delivery_status, actor_id, command_digest, result_json) VALUES ('suco:session:old-1', 'item.record', 1, 1000, NULL, 'host', ?, NULL)",
  ).run("b".repeat(64));
  db.prepare(
    "INSERT INTO outbox (kind, payload, source_sequence, status, available_at, created_at, updated_at) VALUES ('test.done', '{}', NULL, 'done', 1000, 1000, 1000)",
  ).run();
  const rearchiveId = (
    db
      .prepare(
        "INSERT INTO outbox (kind, payload, source_sequence, status, available_at, created_at, updated_at) VALUES (?, ?, 10, 'pending', 1000, 1000, 1000) RETURNING id",
      )
      .get(
        CODEX_ARCHIVE,
        JSON.stringify({ nativeThreadId: "n1", reason: "rearchive", hadOwnership: true, afterSequence: 10 }),
      ) as { id: number }
  ).id;

  let busy = true;
  let clock = 100_000;
  const logs: string[] = [];
  const handle = startStorageMaintenance(db, {
    isBusy: () => busy,
    log: (...parts) => logs.push(parts.map(String).join(" ")),
    now: () => clock,
    initialDelayMs: 10,
    intervalMs: 0,
    chunkDelayMs: 5,
    busyRetryDelayMs: 15,
    events: { retainEvents: 5, minVisibleEvents: 5, batchSize: 4, rearchiveBacklogWarnThreshold: 5 },
    outbox: { retainDoneMs: 1_000, batchSize: 10 },
    receipts: { batchSize: 10 },
  });
  cleanups.push(() => handle.stop());

  for (let i = 0; i < 4; i++) t.mock.timers.tick(15);
  assert.equal((db.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n, 30);

  busy = false;
  for (let i = 0; i < 10; i++) t.mock.timers.tick(15);
  assert.equal((db.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n, 20);
  assert.equal((db.prepare("SELECT count(*) AS n FROM command_receipts").get() as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT count(*) AS n FROM outbox WHERE status = 'done'").get() as { n: number }).n, 0);
  assert.equal(logs.filter((line) => line.includes("delayed pruning")).length, 1);

  handle.schedule(0);
  for (let i = 0; i < 5; i++) t.mock.timers.tick(10);
  assert.equal(logs.filter((line) => line.includes("delayed pruning")).length, 1);

  clock += 60 * 60 * 1000;
  handle.schedule(0);
  for (let i = 0; i < 5; i++) t.mock.timers.tick(10);
  assert.equal(logs.filter((line) => line.includes("delayed pruning")).length, 2);

  handle.stop();
  db.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(rearchiveId);
  handle.schedule(0);
  for (let i = 0; i < 5; i++) t.mock.timers.tick(10);
  assert.equal((db.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n, 20);
});
