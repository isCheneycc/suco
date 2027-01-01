import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Command,
  INTERNAL_COMMAND_ID_PREFIX,
  LAUNCH_MISMATCH_EXIT_CODE,
  LAUNCH_PROTOCOL_VERSION,
  MAINTENANCE_COMPACT_FLAG,
  PAIR_PATH,
  parseMaintenanceCompactResultLine,
  RpcMethods,
  SessionResponse,
} from "@suco/protocol";
import { LaunchMismatch } from "../bootstrap.ts";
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
import { readMaintenanceRequest } from "../maintenanceEntry.ts";
import { CODEX_ARCHIVE } from "../orchestration/codexArchives.ts";
import { EVENTS_REPLAY_FLOOR_META_KEY, EventStore } from "../orchestration/eventStore.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { isItemsFtsReady, readBackfillCursor, runItemsFtsBackfillStep } from "../search/ftsBackfill.ts";
import { searchMessages } from "../search/messages.ts";
import { SessionManager } from "../sessions/manager.ts";
import { makeTempDir } from "../temp.ts";
import { deferred, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { newSecret, openSession, TestSocket } from "../testing/hostClient.ts";
import { compactDatabaseExclusive, readStorageInfo } from "./compact.ts";
import { environmentId, migrate, openDatabase } from "./db.ts";
import { acquireDataDirLock } from "./lock.ts";
import {
  pruneEventsStep,
  pruneLegacyEphemeralReceiptsStep,
  pruneOutboxStep,
  runIncrementalVacuumStep,
  startStorageMaintenance,
} from "./maintenance.ts";
import { MIGRATIONS } from "./migrations.ts";

const MAIN_ENTRY = fileURLToPath(new URL("../main.ts", import.meta.url));
const MAINTENANCE_CHILD_TIMEOUT_MS = 15_000;
const MODEL_JSON = JSON.stringify({ provider: "codex", model: "gpt", effort: null, speed: null, ultracode: false });

function runMaintenanceChild(payload: string) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [MAIN_ENTRY, MAINTENANCE_COMPACT_FLAG], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, SUCO_DISABLE_PROVIDERS: "1" },
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        done(() => reject(new Error(`maintenance child timed out after ${MAINTENANCE_CHILD_TIMEOUT_MS}ms`)));
      }, MAINTENANCE_CHILD_TIMEOUT_MS);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.stdin.once("error", () => {});
      child.once("error", (error) => done(() => reject(error)));
      child.once("close", (code, signal) => done(() => resolve({ code, signal, stdout, stderr })));
      child.stdin.end(payload);
    },
  );
}

const quiet = () => {};
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const done of cleanups.splice(0).toReversed()) await done();
});

function insertDummyEvents(
  db: DatabaseSync,
  count: number,
  opts: { type?: string; payload?: string; prefix?: string } = {},
): void {
  const stmt = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, NULL)",
  );
  const prefix = opts.prefix ?? randomUUID();
  const type = opts.type ?? "project.renamed";
  const payload = opts.payload ?? '{"projectId":"p","name":"n"}';
  for (let i = 0; i < count; i++) stmt.run(`${prefix}-${i}`, type, payload, 1000 + i);
}

const createThreadCmd = (id: string): Command => ({
  type: "thread.create",
  threadId: id,
  projectId: null,
  title: id,
  ...THREAD_DEFAULTS,
});

async function startAdminHost(opts: { databasePath?: string; replayLimit?: number } = {}) {
  const secret = newSecret();
  const host = await startHost({
    secret,
    databasePath: opts.databasePath ?? ":memory:",
    mode: "daemon",
    portBase: 0,
    ...(opts.replayLimit !== undefined ? { replayLimit: opts.replayLimit } : {}),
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
  return { host, token, admin, dispatch };
}

async function pairReadOnlyDevice(port: number, admin: TestSocket, deviceId: string, deviceName = deviceId) {
  const pairRes = await admin.request("auth.createPairing", { subjectId: "viewer", scopes: ["read"], ttlMs: 60_000 });
  assert.equal(pairRes.type, "response");
  const { pairingCode } = RpcMethods["auth.createPairing"].result.parse(pairRes.result);
  const res = await fetch(`http://127.0.0.1:${port}${PAIR_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode, deviceId, deviceName }),
  });
  assert.equal(res.status, 200);
  return SessionResponse.parse(await res.json()).sessionToken;
}

test("WS resume obeys events_replay_floor (replay, snapshot, corrupt fail-closed) and data.clear RPC advances floor", async () => {
  const { host, token, admin, dispatch } = await startAdminHost({ replayLimit: 50 });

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
  const { host, admin, dispatch } = await startAdminHost({ replayLimit: 6 });
  const nonAdminToken = await pairReadOnlyDevice(host.port, admin, "phone", "Phone");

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
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());
  const events = new EventStore(db);
  insertDummyEvents(db, 5, { prefix: "legacy" });
  db.prepare("INSERT INTO host_meta(key, value) VALUES (?, ?)").run(
    FILE_EVIDENCE_BACKFILL_META_KEY,
    JSON.stringify({ cursor: 0, target: 5 }),
  );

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

test("SessionManager skips command_receipts only for item.record while keeping duplicate detection and turn receipts", async () => {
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
});

test("Orchestrator recordReceipt: false guard rejects non-session commands, non-host actors, and RPC results", () => {
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());
  const orchestrator = new Orchestrator(db);

  const digest = "a".repeat(64);
  const itemCmd: Command = {
    type: "item.record",
    threadId: "t1",
    turnId: "u1",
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
});

test("pruneLegacyEphemeralReceiptsStep deletes only legacy SessionManager item.record receipts in batches", () => {
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());

  const digest = "a".repeat(64);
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

test("pruneOutboxStep & pruneEventsStep preserve evidence consistency and protect done file effects with incomplete siblings, corrupt payloads, or misbound targets", () => {
  const db = openDatabase(":memory:");
  cleanups.push(() => db.close());
  const envId = environmentId(db);
  db.prepare(
    "INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, checkout_id, managed, delivery_state, created_at, updated_at) VALUES ('w1', ?, 'p1', 'local', '/repo', 1, 'chk', 0, 'active', 1000, 1000)",
  ).run(envId);
  db.prepare(
    "INSERT INTO projects(id, name, path, default_workspace_id, created_at, updated_at) VALUES ('p1', 'P', '/repo', 'w1', 1000, 1000)",
  ).run();
  db.prepare(
    "INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at) VALUES ('t1', 'w1', 'p1', 't1', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)",
  ).run(MODEL_JSON);
  const insTurn = db.prepare(
    "INSERT INTO turns(id, thread_id, workspace_id, workspace_version, ordinal, status, requested_by, model, created_at, started_at, completed_at) VALUES (?, 't1', 'w1', 1, ?, 'completed', 'user', ?, 1000, 1000, 2000)",
  );
  insTurn.run("u1", 1, MODEL_JSON);
  insTurn.run("u-mis", 2, MODEL_JSON);
  insTurn.run("u-xkind", 3, MODEL_JSON);
  insTurn.run("u-badver-tid", 4, MODEL_JSON);
  insTurn.run("u-badver-cap", 5, MODEL_JSON);
  insTurn.run("u-nonfile", 6, MODEL_JSON);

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
  const insTurnEv = db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_effect_id, capture_settled, settled_capture_version) VALUES (?, 't1', ?, ?, 'w1', 1, ?, ?, ?)",
  );
  const insToolEv = db.prepare(
    "INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, effect_id, settled, detail_json) VALUES (?, 'file_change', 't1', 'u1', ?, ?, ?, '{\"tool\":{\"kind\":\"file_change\",\"changes\":[]}}')",
  );
  insTurnEv.run("u1", 3, 5, settledTurnEff, 1, settledTurnEff);
  insToolEv.run(4, "it1", settledToolEff, 1);
  const insChangeSet = db.prepare(
    "INSERT INTO turn_change_sets(id, environment_id, workspace_id, workspace_version, checkout_id, turn_id, capture_version, before_ref, after_ref, before_tree, after_tree, scope_prefix, status, complete, failure_reason, created_at, updated_at) VALUES (?, ?, 'w1', 1, 'chk', ?, ?, NULL, NULL, ?, ?, '', 'captured', 1, NULL, 1000, 1000)",
  );
  insChangeSet.run("cap-u1", envId, "u1", settledTurnEff, "1".repeat(40), "1".repeat(40));

  db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version) VALUES ('u3', 't1', 8, 9, 'w1', 1)",
  ).run();

  // Divergence #2 + M1/S1 regressions: settled evidence rows bound to done outbox rows (source_sequence = NULL)
  // that target another turnId/itemId, cross file-effect kinds, carry corrupt settled_capture_version, or bind
  // non-file effects must never be pruned (pruning would flip untrusted evidence from false -> true).
  const misboundTurnEff = addOutbox(
    TURN_TOUCHES_EFFECT,
    JSON.stringify({ turnId: "other-turn", capture: true }),
    null,
    "done",
  );
  const misboundToolEff = addOutbox(TOOL_TOUCHES_EFFECT, JSON.stringify({ itemId: "other-item" }), null, "done");
  insTurnEv.run("u-mis", 10, 11, misboundTurnEff, 1, misboundTurnEff);
  insChangeSet.run("cap-u-mis", envId, "u-mis", misboundTurnEff, "1".repeat(40), "1".repeat(40));
  insToolEv.run(12, "it-mis", misboundToolEff, 1);

  // 1. Turn evidence bound to cross-kind `files.toolTouches`.
  const crossKindTurnEff = addOutbox(TOOL_TOUCHES_EFFECT, JSON.stringify({ itemId: "it-xkind-turn" }), null, "done");
  insTurnEv.run("u-xkind", 13, 14, crossKindTurnEff, 1, crossKindTurnEff);
  insChangeSet.run("cap-u-xkind", envId, "u-xkind", crossKindTurnEff, "1".repeat(40), "1".repeat(40));

  // 2. Turn evidence with valid `capture_effect_id` (prunable) but corrupt `settled_capture_version` (wrong turnId / capture: 1).
  const validTurnEffForTid = addOutbox(
    TURN_TOUCHES_EFFECT,
    JSON.stringify({ turnId: "u-badver-tid", capture: false }),
    null,
    "done",
  );
  const badVerTurnIdEff = addOutbox(
    TURN_TOUCHES_EFFECT,
    JSON.stringify({ turnId: "wrong-ver-turn", capture: true }),
    null,
    "done",
  );
  insTurnEv.run("u-badver-tid", 15, 16, validTurnEffForTid, 1, badVerTurnIdEff);
  insChangeSet.run("cap-u-badver-tid", envId, "u-badver-tid", badVerTurnIdEff, "1".repeat(40), "1".repeat(40));

  const validTurnEffForCap = addOutbox(
    TURN_TOUCHES_EFFECT,
    JSON.stringify({ turnId: "u-badver-cap", capture: false }),
    null,
    "done",
  );
  const badVerCaptureEff = addOutbox(
    TURN_TOUCHES_EFFECT,
    JSON.stringify({ turnId: "u-badver-cap", capture: 1 }),
    null,
    "done",
  );
  insTurnEv.run("u-badver-cap", 17, 18, validTurnEffForCap, 1, badVerCaptureEff);
  insChangeSet.run("cap-u-badver-cap", envId, "u-badver-cap", badVerCaptureEff, "1".repeat(40), "1".repeat(40));

  // 3. Tool evidence bound to cross-kind `files.turnTouches`.
  const crossKindToolEff = addOutbox(
    TURN_TOUCHES_EFFECT,
    JSON.stringify({ turnId: "u-xkind-tool", capture: true }),
    null,
    "done",
  );
  insToolEv.run(19, "it-xkind", crossKindToolEff, 1);

  // 4. Turn & Tool evidence bound to non-file effect (`kind = 'test.other'`).
  const nonFileTurnEff = addOutbox("test.other", "{}", null, "done");
  insTurnEv.run("u-nonfile", 20, 21, nonFileTurnEff, 1, nonFileTurnEff);
  insChangeSet.run("cap-u-nonfile", envId, "u-nonfile", nonFileTurnEff, "1".repeat(40), "1".repeat(40));
  const nonFileToolEff = addOutbox("test.other", "{}", null, "done");
  insToolEv.run(22, "it-nonfile", nonFileToolEff, 1);

  const keptIds = [
    misboundTurnEff,
    misboundToolEff,
    crossKindTurnEff,
    badVerTurnIdEff,
    badVerCaptureEff,
    crossKindToolEff,
    nonFileTurnEff,
    nonFileToolEff,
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

  const expectedRestoreMatrix: Array<[number, boolean]> = [
    [4, true],
    [5, true],
    [9, false],
    [11, false],
    [12, false],
    [14, false],
    [16, true],
    [18, true],
    [19, false],
    [21, false],
    [22, false],
  ];
  const assertUntrustedState = () => {
    for (const turnId of ["u-mis", "u-xkind", "u-badver-tid", "u-badver-cap", "u-nonfile"]) {
      assert.equal(readTurnCaptureSummaryFromEvidence(db, turnId)?.effectDone, false, turnId);
    }
    assert.deepEqual(
      readRestoreRecords(db, "u1").map((r) => [r.sequence, r.settled]),
      expectedRestoreMatrix,
    );
  };

  // Verify untrusted/misbound status BEFORE pruning.
  assertUntrustedState();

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
  assert.equal(outboxDeleted, 4);
  assert.deepEqual(
    (db.prepare("SELECT id FROM outbox ORDER BY id ASC").all() as { id: number }[]).map((r) => r.id),
    keptIds,
  );
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u1")?.effectDone, true);
  assertUntrustedState();
});

test("runIncrementalVacuumStep reclaims freelist pages without altering items.rowid/FTS and skips auto_vacuum=0 DBs", () => {
  const dir = realpathSync(makeTempDir("suco-inc-vacuum-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDatabase(join(dir, "fresh.sqlite"));
  cleanups.push(() => db.close());

  db.prepare(
    "INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at) VALUES ('t1', 'w1', NULL, 'Main', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)",
  ).run(MODEL_JSON);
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
  assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");

  const legacyDb = new DatabaseSync(":memory:");
  cleanups.push(() => legacyDb.close());
  const legacyRes = runIncrementalVacuumStep(legacyDb);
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

function seedLegacyDb(
  dbPath: string,
  opts: {
    envId?: string;
    eventCount?: number;
    eventPayload?: string;
    outboxCount?: number;
    receiptCount?: number;
    corruptFileEvidence?: boolean;
  } = {},
): string {
  const envId = opts.envId ?? randomUUID();
  const seed = new DatabaseSync(dbPath);
  try {
    migrate(seed, MIGRATIONS.slice(0, 56));
    seed.prepare("INSERT INTO host_meta(key, value) VALUES ('environment_id', ?)").run(envId);
    seed
      .prepare(
        "INSERT INTO threads (id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at) VALUES ('t1', 'w1', NULL, 'Legacy', NULL, 't1', 0, 'user', ?, 'ask', 1000, 1000)",
      )
      .run(MODEL_JSON);
    const insItem = seed.prepare(
      "INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at) VALUES (?, 't1', 'u1', ?, ?, ?, ?, ?)",
    );
    insItem.run("m1", 1, "user_message", JSON.stringify({ kind: "user_message", text: "alphaLegacyPrompt" }), 10, 10);
    insItem.run(
      "m2",
      2,
      "assistant_message",
      JSON.stringify({ kind: "assistant_message", text: "deletedGapOne" }),
      20,
      20,
    );
    insItem.run(
      "m3",
      3,
      "assistant_message",
      JSON.stringify({ kind: "assistant_message", text: '```openui\nroot = Title("OpenUiCompactedTitle", "md")\n```' }),
      30,
      30,
    );
    insItem.run("m4", 4, "user_message", JSON.stringify({ kind: "user_message", text: "deletedGapTwo" }), 40, 40);
    insItem.run(
      "m5",
      5,
      "assistant_message",
      JSON.stringify({
        kind: "assistant_message",
        text: "",
        blocks: [
          {
            type: "vendor.note",
            version: 1,
            payload: { secret: "hiddenBlockPayload" },
            fallbackText: "BlocksCompactedSummary",
          },
        ],
      }),
      50,
      50,
    );
    seed.prepare("DELETE FROM items WHERE id IN ('m2', 'm4')").run();

    seed.exec("BEGIN IMMEDIATE");
    if (opts.corruptFileEvidence) {
      seed
        .prepare(
          "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES ('corrupt-fe', 'files.touched', '{broken-json', 500, NULL)",
        )
        .run();
    }
    if ((opts.eventCount ?? 0) > 0) {
      insertDummyEvents(seed, opts.eventCount!, {
        prefix: "legacy",
        ...(opts.eventPayload ? { payload: opts.eventPayload } : {}),
      });
    }
    const insOutbox = seed.prepare(
      "INSERT INTO outbox (kind, payload, source_sequence, status, available_at, created_at, updated_at) VALUES ('test.done', '{}', NULL, 'done', 1000, 1000, 1000)",
    );
    for (let i = 0; i < (opts.outboxCount ?? 0); i++) insOutbox.run();

    const digest = "c".repeat(64);
    const insRec = seed.prepare(
      "INSERT INTO command_receipts (command_id, command_type, last_sequence, committed_at, delivery_status, actor_id, command_digest, result_json) VALUES (?, ?, 1, 1000, NULL, 'host', ?, NULL)",
    );
    for (let i = 0; i < (opts.receiptCount ?? 0); i++) insRec.run(`suco:session:legacy-${i}`, "item.record", digest);
    insRec.run("suco:mcp:mail-keep", "item.record", digest);
    seed.exec("COMMIT");
  } finally {
    seed.close();
  }
  return envId;
}

test("compactDatabaseExclusive shrinks legacy auto_vacuum=0 DB, switches to incremental, and safely rebuilds FTS", () => {
  const dir = realpathSync(makeTempDir("suco-compact-legacy-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");
  const envId = seedLegacyDb(dbPath, {
    eventCount: 600,
    eventPayload: JSON.stringify({ blob: "z".repeat(4_000) }),
    outboxCount: 80,
    receiptCount: 120,
  });

  const beforeSize = statSync(dbPath).size;
  const result = compactDatabaseExclusive(dbPath, envId, {
    now: () => 10 * 24 * 60 * 60 * 1000,
    log: quiet,
    diskMarginBytes: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(result.autoVacuum, "incremental");
  assert.equal(result.beforeBytes, beforeSize);
  assert.ok(result.afterBytes < result.beforeBytes && result.reclaimedBytes === result.beforeBytes - result.afterBytes);
  assert.equal(result.prunedEvents, 599);
  assert.equal(result.prunedOutbox, 80);
  assert.equal(result.prunedReceipts, 120);
  assert.equal(result.ftsRebuildScheduled, true);

  const db = openDatabase(dbPath);
  cleanups.push(() => db.close());
  assert.equal((db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum, 2);
  assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  assert.equal(isFileEvidenceReady(db), true);
  assert.equal(isItemsFtsReady(db), false);
  assert.equal((db.prepare("SELECT count(*) AS n FROM items_fts").get() as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT count(*) AS n FROM item_search_text").get() as { n: number }).n, 0);
  assert.ok(db.prepare("SELECT 1 FROM command_receipts WHERE command_id = 'suco:mcp:mail-keep'").get() !== undefined);

  const postMaxRowid = (
    db
      .prepare("SELECT coalesce(max(rowid), 0) AS m FROM items WHERE kind IN ('user_message', 'assistant_message')")
      .get() as { m: number }
  ).m;
  assert.deepEqual(readBackfillCursor(db), { cursor: 0, target: postMaxRowid, scope: "all" });

  while (runItemsFtsBackfillStep(db, 2)) {
    // rebuild
  }
  assert.equal(isItemsFtsReady(db), true);

  assert.deepEqual(
    searchMessages(db, "alphaLegacyPrompt").hits.map((h) => h.itemId),
    ["m1"],
  );
  assert.deepEqual(
    searchMessages(db, "OpenUiCompactedTitle").hits.map((h) => h.itemId),
    ["m3"],
  );
  assert.deepEqual(
    searchMessages(db, "BlocksCompactedSummary").hits.map((h) => h.itemId),
    ["m5"],
  );
  assert.deepEqual(searchMessages(db, "deletedGapOne").hits, []);
  assert.deepEqual(searchMessages(db, "hiddenBlockPayload").hits, []);
  const orphanFts = db
    .prepare(
      `SELECT count(*) AS n FROM items_fts
       WHERE rowid NOT IN (SELECT rowid FROM items WHERE kind IN ('user_message', 'assistant_message'))`,
    )
    .get() as { n: number };
  assert.equal(orphanFts.n, 0);
});

test("compactDatabaseExclusive refuses invalid files, held lock, mismatched environment, and low or unknown disk space", () => {
  const dir = realpathSync(makeTempDir("suco-compact-refuse-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const missingPath = join(dir, "missing.sqlite");
  const missingRes = compactDatabaseExclusive(missingPath, randomUUID(), { log: quiet });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.code, "database_invalid");
  assert.equal(existsSync(missingPath), false);
  assert.equal(existsSync(`${missingPath}.lock`), false);

  const emptyPath = join(dir, "empty.sqlite");
  writeFileSync(emptyPath, "");
  const emptyRes = compactDatabaseExclusive(emptyPath, randomUUID(), { log: quiet });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.code, "database_invalid");

  const garbagePath = join(dir, "garbage.sqlite");
  writeFileSync(garbagePath, "not a sqlite database");
  const garbageRes = compactDatabaseExclusive(garbagePath, randomUUID(), { log: quiet });
  assert.equal(garbageRes.ok, false);
  assert.equal(garbageRes.code, "database_invalid");

  const dbPath = join(dir, "state.sqlite");
  const envId = seedLegacyDb(dbPath, { eventCount: 20, outboxCount: 5, receiptCount: 5 });

  const heldLock = acquireDataDirLock(`${dbPath}.lock`);
  try {
    const lockedRes = compactDatabaseExclusive(dbPath, envId, { log: quiet });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.code, "data_dir_locked");
  } finally {
    heldLock.release();
  }

  const rawBeforeMismatch = readFileSync(dbPath);
  const mismatchRes = compactDatabaseExclusive(dbPath, randomUUID(), { log: quiet });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.code, "environment_mismatch");
  assert.deepEqual(readFileSync(dbPath), rawBeforeMismatch);

  const diskRes = compactDatabaseExclusive(dbPath, envId, { log: quiet, getFreeDiskBytes: () => 1_024 });
  assert.equal(diskRes.ok, false);
  assert.equal(diskRes.code, "insufficient_disk_space");
  assert.equal(diskRes.availableBytes, 1_024);
  assert.ok((diskRes.requiredBytes ?? 0) > 1_024);

  const unknownDiskRes = compactDatabaseExclusive(dbPath, envId, { log: quiet, getFreeDiskBytes: () => null });
  assert.equal(unknownDiskRes.ok, false);
  assert.equal(unknownDiskRes.code, "insufficient_disk_space");
  assert.equal(unknownDiskRes.availableBytes, undefined);
  assert.ok((unknownDiskRes.requiredBytes ?? 0) > 0);

  const verifyUntouched = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal((verifyUntouched.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum, 0);
    assert.equal((verifyUntouched.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 56);
    assert.equal(isItemsFtsReady(verifyUntouched), true);
    assert.ok((verifyUntouched.prepare("SELECT count(*) AS n FROM items_fts").get() as { n: number }).n >= 3);
  } finally {
    verifyUntouched.close();
  }
});

test("compactDatabaseExclusive preserves FTS and refuses VACUUM if disk space drops after logical pruning", () => {
  const dir = realpathSync(makeTempDir("suco-compact-post-prune-disk-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");
  const envId = seedLegacyDb(dbPath, { eventCount: 20, outboxCount: 5, receiptCount: 5 });

  const res = compactDatabaseExclusive(dbPath, envId, {
    now: () => 10 * 24 * 60 * 60 * 1000,
    log: quiet,
    diskMarginBytes: 0,
    getFreeDiskBytes: () => {
      const observer = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const remainingEvents = (observer.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n;
        return remainingEvents <= 1 ? 1_024 : 1024 * 1024 * 1024;
      } finally {
        observer.close();
      }
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "insufficient_disk_space");
  assert.equal(res.availableBytes, 1_024);

  const verify = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal((verify.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n, 1);
    assert.equal((verify.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum, 0);
    assert.equal(isItemsFtsReady(verify), true);
    assert.ok((verify.prepare("SELECT count(*) AS n FROM items_fts").get() as { n: number }).n >= 3);
  } finally {
    verify.close();
  }
});

test("compactDatabaseExclusive degrades safely on corrupt file_evidence, keeps events/outbox, and completes VACUUM", () => {
  const dir = realpathSync(makeTempDir("suco-compact-corrupt-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const corruptPath = join(dir, "corrupt-evidence.sqlite");
  const corruptEnvId = seedLegacyDb(corruptPath, {
    eventCount: 10,
    outboxCount: 5,
    receiptCount: 6,
    corruptFileEvidence: true,
  });

  const logs: string[] = [];
  const corruptRes = compactDatabaseExclusive(corruptPath, corruptEnvId, {
    now: () => 10 * 24 * 60 * 60 * 1000,
    log: (...parts) => logs.push(parts.map(String).join(" ")),
    diskMarginBytes: 0,
  });
  assert.equal(corruptRes.ok, true);
  assert.equal(corruptRes.prunedEvents, 0);
  assert.equal(corruptRes.prunedOutbox, 0);
  assert.equal(corruptRes.prunedReceipts, 6);
  assert.equal(corruptRes.autoVacuum, "incremental");
  assert.ok(logs.some((line) => line.includes("file_evidence")));

  const reopened = openDatabase(corruptPath);
  try {
    assert.equal(isFileEvidenceReady(reopened), false);
    assert.equal((reopened.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum, 2);
    assert.equal((reopened.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n, 11);
    assert.equal((reopened.prepare("SELECT count(*) AS n FROM outbox").get() as { n: number }).n, 5);
    assert.equal(
      (reopened.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
      "ok",
    );
  } finally {
    reopened.close();
  }

  // Verify environment_mismatch on a closed WAL DB leaves the main DB file bytes and schema user_version
  // completely untouched (distinct from `.lock` acquisition and transient `-shm`/`-wal` sidecar files that
  // SQLite's read-only WAL open may create/clean during probe).
  const readWalUserVersion = () => {
    const probe = new DatabaseSync(corruptPath, { readOnly: true });
    try {
      return (probe.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    } finally {
      probe.close();
    }
  };
  const walBytesBefore = readFileSync(corruptPath);
  const walVersionBefore = readWalUserVersion();
  const walMismatch = compactDatabaseExclusive(corruptPath, randomUUID(), { log: quiet });
  assert.equal(walMismatch.ok, false);
  assert.equal(walMismatch.code, "environment_mismatch");
  assert.deepEqual(readFileSync(corruptPath), walBytesBefore);
  assert.equal(readWalUserVersion(), walVersionBefore);
});

test("compactDatabaseExclusive reports failure when an external reader blocks final wal_checkpoint(TRUNCATE)", () => {
  const dir = realpathSync(makeTempDir("suco-compact-wal-busy-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const walBusyPath = join(dir, "wal-busy.sqlite");
  const walBusyEnvId = seedLegacyDb(walBusyPath, { eventCount: 10, outboxCount: 2, receiptCount: 2 });
  const initWal = openDatabase(walBusyPath);
  initWal.close();

  const externalReader = new DatabaseSync(walBusyPath, { readOnly: true });
  try {
    externalReader.exec("BEGIN; SELECT 1 FROM host_meta;");
    const busyRes = compactDatabaseExclusive(walBusyPath, walBusyEnvId, {
      log: quiet,
      diskMarginBytes: 0,
      checkpointBusyTimeoutMs: 50,
    });
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.code, "failed");
    assert.match(busyRes.message, /WAL truncation was blocked/);
  } finally {
    externalReader.close();
  }
});

test("startHost completes legacy file_evidence backfill and storage.info reports live metrics, restoreGate state, and admin guard", async () => {
  const dir = realpathSync(makeTempDir("suco-storage-info-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");
  const projectDir = join(dir, "project");
  mkdirSync(projectDir);

  // Seed minimal v56 file DB with one historical turn.requested so startHost wires and drains file_evidence backfill.
  const seededEnvId = randomUUID();
  const seed = new DatabaseSync(dbPath);
  try {
    migrate(seed, MIGRATIONS.slice(0, 56));
    seed.prepare("INSERT INTO host_meta(key, value) VALUES ('environment_id', ?)").run(seededEnvId);
    seed
      .prepare(
        "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES ('ev-hist', 'turn.requested', ?, 1000, NULL)",
      )
      .run(JSON.stringify({ turn: { id: "u-hist", threadId: "t-hist", workspaceId: "w-hist", workspaceVersion: 1 } }));
  } finally {
    seed.close();
  }

  const { host, admin, dispatch } = await startAdminHost({ databasePath: dbPath });
  const deadline = Date.now() + 5_000;
  while (!isFileEvidenceReady(host.db)) {
    assert.ok(Date.now() < deadline, "host startup file_evidence backfill did not complete in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(host.db.prepare("SELECT 1 FROM file_turn_evidence WHERE turn_id = 'u-hist'").get() !== undefined);

  const infoRes = await admin.request("storage.info", {});
  assert.equal(infoRes.type, "response");
  const info = RpcMethods["storage.info"].result.parse(infoRes.result);
  assert.equal(info.environmentId, seededEnvId);
  assert.equal(info.autoVacuum, "none");
  assert.ok(info.dbBytes > 0 && info.walBytes >= 0 && info.freelistBytes >= 0);
  assert.equal(info.ftsBackfillPending, false);
  assert.ok(typeof info.freeDiskBytes === "number" && info.freeDiskBytes >= 0);
  assert.ok(info.requiredCompactBytes > 0);
  assert.equal(info.activeTurns, 0);
  assert.equal(info.restoring, false);

  // Live restoreGate activity surfaces as `restoring: true` and returns to `false` once released.
  await dispatch({ type: "project.create", projectId: "p-restore", name: "Restore", path: projectDir });
  const workspace = host.orchestrator.readModel.requireWorkspace(
    host.orchestrator.readModel.project("p-restore")!.defaultWorkspaceId,
  );
  const gateEntered = deferred();
  const gateRelease = deferred();
  const holdRestore = host.sessions.restoreGate.run(workspace, async () => {
    gateEntered.resolve();
    await gateRelease.promise;
  });
  await gateEntered.promise;
  try {
    const busyInfoRes = await admin.request("storage.info", {});
    assert.equal(busyInfoRes.type, "response");
    assert.equal(RpcMethods["storage.info"].result.parse(busyInfoRes.result).restoring, true);
  } finally {
    gateRelease.resolve();
    await holdRestore;
  }
  const settledInfoRes = await admin.request("storage.info", {});
  assert.equal(settledInfoRes.type, "response");
  assert.equal(RpcMethods["storage.info"].result.parse(settledInfoRes.result).restoring, false);

  // Non-admin device is forbidden.
  const viewerToken = await pairReadOnlyDevice(host.port, admin, "reader", "Reader");
  const viewer = await TestSocket.resume(host.port, viewerToken);
  cleanups.push(() => viewer.close());
  const denied = await viewer.request("storage.info", {});
  assert.equal(denied.type, "responseError");
  assert.equal(denied.error.code, "forbidden");

  // In-memory DB omits WAL and disk free space.
  const memDb = openDatabase(":memory:");
  cleanups.push(() => memDb.close());
  const memInfo = readStorageInfo(memDb, ":memory:", {
    environmentId: environmentId(memDb),
    activeTurns: 0,
    restoring: false,
  });
  assert.ok(memInfo.dbBytes > 0);
  assert.equal(memInfo.walBytes, 0);
  assert.equal(memInfo.freeDiskBytes, null);
});

test("readMaintenanceRequest handles split UTF-8 chunks, EOF without newline, 64 KiB UTF-8 byte cap, and launch mismatch", async () => {
  const envId = randomUUID();
  const validReq = {
    launchProtocolVersion: LAUNCH_PROTOCOL_VERSION,
    action: "compact_database" as const,
    dataDir: "/tmp/测试目录",
    expectedEnvironmentId: envId,
  };

  // 1. Multi-chunk newline framing splitting across a multi-byte UTF-8 character resolves without waiting for EOF.
  const splitStream = new PassThrough();
  const splitPromise = readMaintenanceRequest(splitStream);
  const encoded = Buffer.from(`${JSON.stringify(validReq)}\ntrailing-ignored`, "utf8");
  const utf8Idx = encoded.indexOf(Buffer.from("测", "utf8"));
  splitStream.write(encoded.subarray(0, utf8Idx + 1));
  splitStream.write(encoded.subarray(utf8Idx + 1, encoded.indexOf(0x0a) + 1));
  assert.deepEqual(await splitPromise, validReq);

  // 2. Valid JSON line terminated by EOF without trailing newline.
  const eofStream = new PassThrough();
  const eofPromise = readMaintenanceRequest(eofStream);
  eofStream.end(JSON.stringify(validReq));
  assert.deepEqual(await eofPromise, validReq);

  // 3. Empty EOF fails closed.
  const emptyStream = new PassThrough();
  const emptyPromise = readMaintenanceRequest(emptyStream);
  emptyStream.end();
  await assert.rejects(emptyPromise, /stdin closed before/);

  // 4. Multi-byte UTF-8 line below 64k UTF-16 code units (25k chars) but above 64 KiB UTF-8 (~75 KiB) is rejected.
  const oversizedStream = new PassThrough();
  const oversizedPromise = readMaintenanceRequest(oversizedStream);
  oversizedStream.end(
    `${JSON.stringify({
      ...validReq,
      dataDir: `/tmp/${"中".repeat(25_000)}`,
    })}\n`,
  );
  await assert.rejects(oversizedPromise, /too long/);

  // 5. Launch protocol mismatch throws LaunchMismatch.
  const mismatchStream = new PassThrough();
  const mismatchPromise = readMaintenanceRequest(mismatchStream);
  mismatchStream.end(`${JSON.stringify({ ...validReq, launchProtocolVersion: LAUNCH_PROTOCOL_VERSION + 1 })}\n`);
  await assert.rejects(
    mismatchPromise,
    (err) => err instanceof LaunchMismatch && /launchProtocolVersion/.test(err.message),
  );
});

test("real child process executes --maintenance=compact-db for launch mismatch, invalid JSON, and lightweight legacy compaction", async () => {
  const dir = realpathSync(makeTempDir("suco-maint-proc-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");
  const envId = seedLegacyDb(dbPath, { eventCount: 15, outboxCount: 5, receiptCount: 5 });

  // 1. Launch protocol version mismatch exits with LAUNCH_MISMATCH_EXIT_CODE and writes only to stderr.
  const mismatch = await runMaintenanceChild(
    `${JSON.stringify({
      launchProtocolVersion: LAUNCH_PROTOCOL_VERSION + 1,
      action: "compact_database",
      dataDir: dir,
      expectedEnvironmentId: envId,
    })}\n`,
  );
  assert.equal(mismatch.code, LAUNCH_MISMATCH_EXIT_CODE);
  assert.equal(mismatch.stdout, "");
  assert.match(mismatch.stderr, /launchProtocolVersion/);

  // 2. Tiny malformed JSON exits with code 1 and emits a single structured stdout JSON line.
  const badJson = await runMaintenanceChild("{broken-json\n");
  assert.equal(badJson.code, 1);
  const badJsonLines = badJson.stdout.split("\n").filter((line) => line.length > 0);
  assert.equal(badJsonLines.length, 1);
  const badJsonParsed = parseMaintenanceCompactResultLine(badJsonLines[0]!);
  assert.ok(badJsonParsed !== null && badJsonParsed.ok === false);
  assert.equal(badJsonParsed.code, "failed");
  assert.match(badJsonParsed.message, /not JSON/);

  // 3. Lightweight legacy DB end-to-end compaction succeeds over stdin/stdout JSON and persists incremental auto_vacuum.
  const ok = await runMaintenanceChild(
    `${JSON.stringify({
      launchProtocolVersion: LAUNCH_PROTOCOL_VERSION,
      action: "compact_database",
      dataDir: dir,
      expectedEnvironmentId: envId,
    })}\n`,
  );
  assert.equal(ok.code, 0);
  assert.equal(ok.signal, null);
  const stdoutLines = ok.stdout.split("\n").filter((line) => line.length > 0);
  assert.equal(stdoutLines.length, 1, `stdout must carry only one JSON line, got: ${ok.stdout}`);
  const parsed = parseMaintenanceCompactResultLine(stdoutLines[0]!);
  assert.ok(parsed !== null && parsed.ok === true);
  assert.equal(parsed.autoVacuum, "incremental");
  assert.equal(parsed.prunedEvents, 14);
  assert.equal(parsed.prunedOutbox, 5);
  assert.equal(parsed.prunedReceipts, 5);
  assert.equal(parsed.reclaimedBytes, parsed.beforeBytes - parsed.afterBytes);
  assert.equal(parsed.ftsRebuildScheduled, true);
  assert.match(readFileSync(join(dir, "host.log"), "utf8"), /maintenance compact-db finished/);

  const verifyDisk = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal((verifyDisk.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum, 2);
  } finally {
    verifyDisk.close();
  }
});
