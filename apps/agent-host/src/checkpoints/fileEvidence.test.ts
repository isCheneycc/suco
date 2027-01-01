import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, test } from "node:test";
import { RpcMethods, type Command, type TurnCapture, type Workspace } from "@suco/protocol";
import { createRpcHandlers, InvalidRequest } from "../api/rpc.ts";
import { TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT, toolTouchesHandler, touchesReactor } from "../git/touches.ts";
import { FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { EffectWorker } from "../orchestration/effects.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { ReadModel } from "../orchestration/readModel.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { SessionManager } from "../sessions/manager.ts";
import { environmentId, migrate, openDatabase } from "../storage/db.ts";
import { pruneOutboxStep } from "../storage/maintenance.ts";
import { MIGRATIONS } from "../storage/migrations.ts";
import { makeTempDir } from "../temp.ts";
import { confirmCurrent, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { captureHandler } from "./capture.ts";
import { Checkpoints } from "./checkpoints.ts";
import {
  FILE_EVIDENCE_BACKFILL_META_KEY,
  FileEvidenceBackfillCorruptionError,
  isFileEvidenceReady,
  linkFileEffect,
  markFileEffectFailed,
  markFileEffectSettled,
  readFileEvidenceBackfillCursor,
  readFormerWorkspace,
  readRestoreRecords,
  readRestoreTouchState,
  readTurnCaptureSummaryFromEvidence,
  retireTurnCaptures,
  runFileEvidenceBackfillStep,
  startFileEvidenceBackfill,
} from "./fileEvidence.ts";

const quiet = () => {};
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const done of cleanups.splice(0).toReversed()) await done();
});

const refused = (reason: string) => (error: unknown) => error instanceof InvalidRequest && error.reason === reason;
const MODEL = JSON.stringify({ provider: "codex", model: "gpt-6", effort: null, speed: null, ultracode: false });
const TREE_A = "1".repeat(40);
const TREE_B = "2".repeat(40);
const DIGEST_A = "3".repeat(40);
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

const scalar = <T>(db: DatabaseSync, sql: string, ...args: SQLInputValue[]): T =>
  Object.values(db.prepare(sql).get(...args) as Record<string, T>)[0]!;

const makeWorkspace = (envId: string, overrides: Partial<Workspace> = {}): Workspace => ({
  id: "w-1",
  environmentId: envId,
  projectId: "p-1",
  kind: "local",
  path: "/repo",
  version: 1,
  checkoutId: "chk-1",
  managed: false,
  deliveryState: "active",
  sourceWorkspaceId: null,
  baseRef: null,
  branch: null,
  createdAt: 1000,
  updatedAt: 1000,
  ...overrides,
});

const insertEvent = (db: DatabaseSync, type: string, payload: unknown): number =>
  scalar<number>(
    db,
    "INSERT INTO events(event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, 1000, NULL) RETURNING sequence",
    randomUUID(),
    type,
    typeof payload === "string" ? payload : JSON.stringify(payload),
  );

const insertOutbox = (
  db: DatabaseSync,
  kind: string,
  payload: unknown,
  sourceSeq: number | null,
  status: "pending" | "done" | "failed",
  at = 1000,
): number =>
  scalar<number>(
    db,
    "INSERT INTO outbox(kind, payload, source_sequence, status, attempts, available_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?) RETURNING id",
    kind,
    typeof payload === "string" ? payload : JSON.stringify(payload),
    sourceSeq,
    status,
    at,
    at,
    at,
  );

function openMemoryDb() {
  const db = openDatabase(":memory:");
  cleanups.push(() => {
    if (db.isOpen) db.close();
  });
  return { db, envId: environmentId(db) };
}

function setupPendingBackfillDb(seedFn: (db: DatabaseSync, envId: string) => void) {
  const { db, envId } = openMemoryDb();
  seedFn(db, envId);
  const maxSeq = scalar<number>(db, "SELECT coalesce(max(sequence), 0) AS m FROM events");
  db.prepare("INSERT OR REPLACE INTO host_meta(key, value) VALUES (?, ?)").run(
    FILE_EVIDENCE_BACKFILL_META_KEY,
    JSON.stringify({ cursor: 0, target: maxSeq }),
  );
  return { db, envId };
}

function createV56DbFile(seedFn: (db: DatabaseSync, envId: string, dir: string) => void) {
  const dir = realpathSync(makeTempDir("suco-fe-"));
  const dbPath = join(dir, "state.sqlite");
  const envId = randomUUID();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const seed = new DatabaseSync(dbPath);
  try {
    seed.exec("PRAGMA foreign_keys = ON;");
    migrate(seed, MIGRATIONS.slice(0, 56));
    seed.prepare("INSERT INTO host_meta(key, value) VALUES ('environment_id', ?)").run(envId);
    seedFn(seed, envId, dir);
  } finally {
    seed.close();
  }
  return { dbPath, envId, dir };
}

function setupLegacyV56Db(seedFn: (db: DatabaseSync, envId: string, dir: string) => void) {
  const info = createV56DbFile(seedFn);
  const db = openDatabase(info.dbPath);
  cleanups.push(() => {
    if (db.isOpen) db.close();
  });
  return { db, ...info };
}

const drainBackfill = (db: DatabaseSync, batch = 20) => {
  while (runFileEvidenceBackfillStep(db, batch)) {
    // advance
  }
};
const settleEffect = (db: DatabaseSync, id: number, kind: string, payload: unknown, source_sequence: number | null) =>
  markFileEffectSettled(db, { id, kind, payload: JSON.stringify(payload), source_sequence });

const badItem = (extra: Record<string, unknown>) => ({
  item: { id: "i1", threadId: "t1", turnId: "u1", status: "completed", ...extra },
});
const turnPayload = (id: string, threadId: string, workspaceId = "w-1", workspaceVersion = 1) => ({
  turn: { id, threadId, workspaceId, workspaceVersion },
});
const turnCompleted = (threadId: string, turnId: string) => ({ threadId, turnId, status: "completed" });
const threadPayload = (id: string, workspaceId = "w-1") => ({
  thread: { id, workspaceId, projectId: "p-1", rootThreadId: id },
});
const fileChangeItem = (
  id: string,
  threadId: string,
  turnId: string,
  path: string,
  extra?: Record<string, unknown>,
) => ({
  item: {
    id,
    threadId,
    turnId,
    kind: "tool_call",
    status: "completed",
    tool: { kind: "file_change", changes: [{ path, change: "modify" }] },
  },
  ...extra,
});

const capturePayload = (envId: string, turnId: string, captureVersion: number, repoPath = "src/a.ts"): TurnCapture => ({
  set: {
    id: `capture-${captureVersion}`,
    environmentId: envId,
    workspaceId: "w-1",
    workspaceVersion: 1,
    checkoutId: "chk-1",
    turnId,
    captureVersion,
    beforeRef: null,
    afterRef: null,
    beforeTree: TREE_A,
    afterTree: TREE_B,
    scopePrefix: "",
    status: "captured",
    complete: true,
    failureReason: null,
    createdAt: 2000,
    updatedAt: 2000,
  },
  files: [
    {
      repoPath,
      oldRepoPath: null,
      changeType: "modify",
      beforePresent: true,
      beforeDigest: DIGEST_A,
      beforeMode: "100644",
      afterPresent: true,
      afterDigest: DIGEST_A,
      afterMode: "100644",
      toolEvidence: [],
      runtimeEvidence: { physicalKey: KEY_A, oldPhysicalKey: null },
      peerTouched: false,
      attribution: "confirmed",
      attributionReason: null,
    },
  ],
});

function seedLiveProject(db: DatabaseSync, ws: Workspace, threadIds: readonly string[]) {
  db.prepare(
    "INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, source_workspace_id, base_ref, branch, checkout_id, managed, delivery_state, created_at, updated_at) VALUES (:id,:environmentId,:projectId,:kind,:path,:version,:sourceWorkspaceId,:baseRef,:branch,:checkoutId,:managed,:deliveryState,:createdAt,:updatedAt)",
  ).run({ ...ws, managed: ws.managed ? 1 : 0 });
  db.prepare(
    "INSERT INTO projects(id, name, path, default_workspace_id, created_at, updated_at) VALUES (?, 'P', ?, ?, 1000, 1000)",
  ).run(ws.projectId, ws.path, ws.id);
  const ins = db.prepare(
    "INSERT INTO threads(id, workspace_id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model, permission_mode, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, 0, 'user', ?, 'ask', 1000, 1000)",
  );
  for (const id of threadIds) ins.run(id, ws.id, ws.projectId, id, id, MODEL);
}

function seedLiveTurnCapture(
  db: DatabaseSync,
  envId: string,
  threadId: string,
  turnId: string,
  ver: number,
  repoPath?: string,
) {
  const ordinal = scalar<number>(
    db,
    "SELECT coalesce(max(ordinal), 0) + 1 AS n FROM turns WHERE thread_id = ?",
    threadId,
  );
  db.prepare(
    "INSERT INTO turns(id, thread_id, workspace_id, workspace_version, ordinal, status, requested_by, model, created_at, started_at, completed_at) VALUES (?, ?, 'w-1', 1, ?, 'completed', 'user', ?, 1000, 1000, 2000)",
  ).run(turnId, threadId, ordinal, MODEL);
  const id = `capture-${ver}`;
  db.prepare(
    "INSERT INTO turn_change_sets(id, environment_id, workspace_id, workspace_version, checkout_id, turn_id, capture_version, before_ref, after_ref, before_tree, after_tree, scope_prefix, status, complete, failure_reason, created_at, updated_at) VALUES (?, ?, 'w-1', 1, 'chk-1', ?, ?, NULL, NULL, ?, ?, '', 'captured', 1, NULL, 2000, 2000)",
  ).run(id, envId, turnId, ver, TREE_A, TREE_B);
  if (repoPath) {
    db.prepare(
      "INSERT INTO turn_file_changes(change_set_id, repo_path, old_repo_path, change_type, before_present, before_digest, before_mode, after_present, after_digest, after_mode, tool_evidence, runtime_evidence, peer_touched, attribution, attribution_reason) VALUES (?, ?, NULL, 'modify', 1, ?, '100644', 1, ?, '100644', '[]', ?, 0, 'confirmed', NULL)",
    ).run(id, repoPath, DIGEST_A, DIGEST_A, JSON.stringify({ physicalKey: KEY_B, oldPhysicalKey: null }));
  }
}

function seedBackfillCompletedTurn(
  seed: DatabaseSync,
  envId: string,
  turnId: string,
  threadId: string,
  wsVer: number,
  repoPath?: string,
  live = false,
) {
  insertEvent(seed, "turn.requested", turnPayload(turnId, threadId, "w-1", wsVer));
  const compSeq = insertEvent(seed, "turn.completed", turnCompleted(threadId, turnId));
  const effId = insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId, capture: true }, compSeq, "done");
  if (live) seedLiveTurnCapture(seed, envId, threadId, turnId, effId, repoPath);
  insertEvent(
    seed,
    "files.turnCaptured",
    repoPath ? capturePayload(envId, turnId, effId, repoPath) : { ...capturePayload(envId, turnId, effId), files: [] },
  );
}

function emitFileEdit(s: FakeSession, rel: string) {
  s.emit({
    type: "tool.completed",
    itemId: randomUUID(),
    turnId: s.turnId!,
    tool: { kind: "file_change", changes: [{ path: rel, change: "modify" }] },
    status: "completed",
    output: "verbose tool output that must not be copied",
  });
}

async function setupGitHarness() {
  const base = realpathSync(makeTempDir("suco-fe-git-"));
  const repo = join(base, "repo");
  const root = join(repo, "project");
  mkdirSync(join(root, "sub"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const write = (rel: string, data: string) => writeFileSync(join(root, rel), data);
  git("init", "-q");
  write("sub/a", "original");
  write("sub/b", "second");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", "commit", "-qm", "init");

  const db = openDatabase(":memory:");
  let now = Date.now();
  const orchestrator = new Orchestrator(db, { scratchRoot: base, reactor: touchesReactor, now: () => ++now });
  const run = (command: Command) => orchestrator.dispatch({ commandId: randomUUID(), command });
  const read = orchestrator.readModel;
  const adapter = new FakeAdapter({ fork: {} });
  const providers = new ProviderRegistry([adapter], { log: quiet, quotaIntervalMs: 0 });
  await providers.refresh("claude");
  const supervisor = new ProcessSupervisor(db, quiet);
  let gitCalls = 0;
  const rawRun = supervisor.run.bind(supervisor);
  supervisor.run = (req) => {
    if (req.command === "git") gitCalls++;
    return rawRun(req);
  };
  const checkpoints = new Checkpoints({ supervisor, log: quiet, environmentId: orchestrator.environmentId });
  const sessions = new SessionManager({ orchestrator, providers, log: quiet, checkpoints });
  const effects = new EffectWorker(db, orchestrator, {
    now: () => ++now,
    handlers: {
      [TOOL_TOUCHES_EFFECT]: toolTouchesHandler(orchestrator),
      [TURN_TOUCHES_EFFECT]: captureHandler(orchestrator, checkpoints, (id) => sessions.endSaved(id)),
    },
  });
  sessions.start();
  effects.start();
  cleanups.push(async () => {
    await sessions.stop();
    await effects.stop();
    db.close();
    rmSync(base, { recursive: true, force: true });
  });
  const rpc = createRpcHandlers(orchestrator, providers, sessions, { checkpoints, log: quiet });

  run({ type: "project.create", projectId: "p", name: "p", path: root });
  for (const id of ["a", "b"])
    run({ type: "thread.create", threadId: id, title: id, projectId: "p", ...THREAD_DEFAULTS });

  const start = async (threadId = "a") => {
    run({ type: "thread.sendMessage", threadId, messageId: randomUUID(), text: "go" });
    await sessions.idle();
    return adapter.sessions.findLast((s) => s.input.threadId === threadId && s.turnId)!;
  };
  const finish = async (s: FakeSession) => {
    const turnId = read.activeTurn(s.input.threadId)!.id;
    s.reply("done");
    await sessions.idle();
    await effects.idle();
    return turnId;
  };
  const change = async (rel: string, data: string, threadId = "a") => {
    const s = await start(threadId);
    write(rel, data);
    emitFileEdit(s, rel);
    return finish(s);
  };
  const prune = () => {
    db.prepare("DELETE FROM events WHERE sequence < ?").run(orchestrator.events.headSequence());
    db.prepare("DELETE FROM outbox WHERE status = 'done'").run();
  };
  const deleteThread = (threadId: string) => {
    const cmd = { type: "thread.delete" as const, threadId };
    run({ ...cmd, confirmed: confirmCurrent(read, cmd) });
  };
  return {
    root,
    write,
    db,
    orchestrator,
    read,
    run,
    rpc,
    start,
    finish,
    change,
    prune,
    deleteThread,
    gitCalls: () => gitCalls,
    resetGitCalls: () => (gitCalls = 0),
  };
}

test("end-to-end Git restore, zero-change fast-path, deleted/side/promoted peers, and rolledBack survive pruned events & done outbox", async () => {
  const h = await setupGitHarness();
  assert.equal(isFileEvidenceReady(h.db), true);

  const editTurn = await h.change("sub/a", "changed", "a");
  const cmdSession = await h.start("b");
  cmdSession.emit({
    type: "tool.completed",
    itemId: randomUUID(),
    turnId: cmdSession.turnId!,
    tool: { kind: "command", command: "echo sensitive-command-body", cwd: h.root },
    status: "completed",
    output: "sensitive",
  });
  const cmdTurn = await h.finish(cmdSession);
  const bZeroTurn = await h.finish(await h.start("b"));
  const settledIds = (
    h.db.prepare("SELECT id FROM outbox WHERE status = 'done' ORDER BY id").all() as { id: number }[]
  ).map((r) => r.id);

  for (const row of h.db.prepare("SELECT kind, detail_json FROM file_activity_evidence").all() as Array<{
    kind: string;
    detail_json: string;
  }>) {
    assert.equal(
      row.detail_json.includes("verbose tool output") || row.detail_json.includes("sensitive-command-body"),
      false,
    );
    if (row.kind === "command") assert.equal(row.detail_json, "{}");
  }
  assert.equal(
    scalar<number>(h.db, "SELECT count(*) AS n FROM file_turn_evidence WHERE retired_capture_json IS NOT NULL"),
    0,
  );

  h.prune();
  assert.equal(h.read.restoreTouchState(settledIds), "done");
  assert.equal(h.read.restoreTouchState([...settledIds, 999_999]), "failed");

  h.resetGitCalls();
  const deferPreview = RpcMethods["thread.rollbackPreview"].result.parse(
    await h.rpc["thread.rollbackPreview"]({ threadId: "b", fromTurnId: bZeroTurn, fileCheck: "defer" }),
  );
  assert.equal("filesPending" in deferPreview, false);
  assert.equal(h.gitCalls(), 0);

  const undoPlan = await h.rpc["turn.undoPreview"]({ threadId: "a", turnId: editTurn });
  assert.deepEqual(undoPlan.files, [{ path: "project/sub/a", action: "restore" }]);
  await h.rpc["turn.undo"]({ commandId: randomUUID(), threadId: "a", turnId: editTurn, planId: undoPlan.planId });
  assert.ok(h.read.turn(editTurn)?.undoneAt && h.read.peerCapture(cmdTurn));

  const undoRefused = (turnId: string) =>
    assert.rejects(h.rpc["turn.undoPreview"]({ threadId: "a", turnId }), refused("restore_conflict"));

  // Deleted peer (unreported shell write) -> retired_capture_json proves conflict after pruning.
  const sA = await h.start("a");
  const sB = await h.start("b");
  h.write("sub/a", "b-shell-only");
  const bConflictTurn = await h.finish(sB);
  h.deleteThread("b");
  h.prune();
  assert.ok(h.read.peerCapture(bConflictTurn));
  h.write("sub/a", "a-v1");
  emitFileEdit(sA, "sub/a");
  const aConflictTurn = await h.finish(sA);
  assert.equal(h.read.turnCapture(aConflictTurn)?.files[0]?.attribution, "conflict");
  await undoRefused(aConflictTurn);

  // Dismissed side chat blocks undo after pruning.
  const aTurn2 = await h.change("sub/b", "a-b-v1", "a");
  const { sideThreadId: side1 } = await h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: "a" });
  const sideTurn1 = await h.change("sub/b", "a-b-v1", side1);
  h.run({ type: "side.destroy", threadId: side1, ...(await h.rpc["thread.side.preview"]({ threadId: side1 })) });
  h.prune();
  assert.ok(h.read.peerCapture(sideTurn1));
  await undoRefused(aTurn2);

  // Promoted side chat: stays unretired while alive, retires only when promoted child is deleted.
  const aTurn3 = await h.change("sub/a", "a-v3", "a");
  const { sideThreadId: side2 } = await h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: "a" });
  const sideTurn2 = await h.change("sub/a", "a-v3", side2);
  const sidePreview = await h.rpc["thread.side.preview"]({ threadId: side2 });
  h.run({
    type: "side.promote",
    expectedVersion: sidePreview.expectedVersion,
    sideThreadId: side2,
    threadId: "promoted-child",
    title: "Promoted",
    conversations: [],
  });
  assert.equal(scalar(h.db, "SELECT retired_capture_json FROM file_turn_evidence WHERE turn_id = ?", sideTurn2), null);
  assert.equal(scalar(h.db, "SELECT thread_id FROM file_turn_evidence WHERE turn_id = ?", sideTurn2), side2);
  h.prune();
  assert.ok(h.read.formerWorkspace(side2, h.orchestrator.events.headSequence()));
  h.deleteThread("promoted-child");
  h.prune();
  assert.ok(h.read.peerCapture(sideTurn2));
  await undoRefused(aTurn3);

  // thread.rolledBack retires only rolled-back turns.
  h.run({ type: "thread.create", threadId: "c", title: "c", projectId: "p", ...THREAD_DEFAULTS });
  const cKeep = await h.change("sub/b", "c-keep", "c");
  const cDrop = await h.change("sub/b", "c-drop", "c");
  const rb = await h.rpc["thread.rollbackPreview"]({ threadId: "c", fromTurnId: cDrop });
  await h.rpc["thread.rollback"]({
    threadId: "c",
    fromTurnId: cDrop,
    scope: rb.scope,
    planId: null,
    operationId: randomUUID(),
  });
  assert.equal(scalar(h.db, "SELECT retired_capture_json FROM file_turn_evidence WHERE turn_id = ?", cKeep), null);
  h.prune();
  assert.equal(h.read.peerCapture(cDrop)?.files[0]?.repoPath, "project/sub/b");
});

test("v56 upgrade backfills non-blockingly across mid-backfill delete & restart, switches reads on completion, and resets on data.clear", () => {
  let wsV1!: Workspace;
  let wsV2!: Workspace;
  let uGoneEditSeq = 0;
  let uGoneTouchSeq = 0;

  const { db, dbPath, dir } = setupLegacyV56Db((seed, envId, baseDir) => {
    wsV1 = makeWorkspace(envId, {
      kind: "worktree",
      path: join(baseDir, "wt-1"),
      managed: true,
      sourceWorkspaceId: "w-src",
      baseRef: "main",
      branch: "feat/x",
    });
    wsV2 = { ...wsV1, version: 2, deliveryState: "retained", updatedAt: 2000 };
    seedLiveProject(seed, wsV2, ["t-live", "t-mid-del"]);
    insertEvent(seed, "workspace.created", { workspace: wsV1 });
    for (const id of ["t-gone", "t-live", "t-mid-del"]) insertEvent(seed, "thread.created", threadPayload(id));

    insertEvent(seed, "turn.requested", turnPayload("u-gone", "t-gone", "w-1", 1));
    uGoneEditSeq = insertEvent(
      seed,
      "item.recorded",
      fileChangeItem("it-gone-edit", "t-gone", "u-gone", "src/x.ts", { physicalKeys: [KEY_A], fileVersions: [KEY_A] }),
    );
    insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-gone-edit" }, uGoneEditSeq, "done");
    insertEvent(seed, "workspace.updated", { workspace: wsV2 });
    uGoneTouchSeq = insertEvent(seed, "files.touched", {
      threadId: "t-gone",
      turnId: null,
      source: "tool",
      paths: ["src/x.ts"],
      identities: [{ fileKey: KEY_A, physicalKey: KEY_A }],
    });
    const goneCompSeq = insertEvent(seed, "turn.completed", turnCompleted("t-gone", "u-gone"));
    const goneEffId = insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-gone", capture: true }, goneCompSeq, "done");
    insertEvent(seed, "files.turnCaptured", capturePayload(envId, "u-gone", goneEffId, "src/x.ts"));

    seedBackfillCompletedTurn(seed, envId, "u-live", "t-live", 2, undefined, true);
    seedBackfillCompletedTurn(seed, envId, "u-mid-del", "t-mid-del", 2, "src/mid.ts", true);
  });

  assert.equal(isFileEvidenceReady(db), false);
  const initialCursor = readFileEvidenceBackfillCursor(db)!;
  assert.equal(initialCursor.cursor, 0);
  const read1 = new ReadModel(db);
  assert.deepEqual(read1.formerWorkspace("t-gone", uGoneEditSeq), wsV1);
  assert.deepEqual(read1.formerWorkspace("t-gone", uGoneTouchSeq), wsV2);

  assert.equal(runFileEvidenceBackfillStep(db, 2), true);
  const orch1 = new Orchestrator(db);
  const delMid = { type: "thread.delete" as const, threadId: "t-mid-del" };
  orch1.dispatch({ commandId: "del-mid", command: { ...delMid, confirmed: confirmCurrent(orch1.readModel, delMid) } });
  db.close();

  const db2 = openDatabase(dbPath);
  cleanups.push(() => db2.close());
  assert.equal(readFileEvidenceBackfillCursor(db2)?.target, initialCursor.target);
  drainBackfill(db2, 2);
  assert.equal(isFileEvidenceReady(db2), true);
  assert.equal(scalar(db2, "SELECT retired_capture_json FROM file_turn_evidence WHERE turn_id = 'u-live'"), null);

  const head = scalar<number>(db2, "SELECT max(sequence) AS m FROM events");
  db2.prepare("DELETE FROM events WHERE sequence < ?").run(head);
  db2.prepare("DELETE FROM outbox WHERE status = 'done'").run();

  const read2 = new ReadModel(db2);
  assert.deepEqual(read2.formerWorkspace("t-gone", uGoneEditSeq), wsV1);
  assert.deepEqual(read2.formerWorkspace("t-gone", uGoneTouchSeq), wsV2);
  assert.equal(read2.peerCapture("u-gone")?.files[0]?.repoPath, "src/x.ts");
  assert.equal(read2.peerCapture("u-mid-del")?.files[0]?.repoPath, "src/mid.ts");
  assert.equal(read2.turnCaptureSummary("u-live")?.effectDone, true);

  db2
    .prepare("INSERT OR REPLACE INTO host_meta(key, value) VALUES (?, ?)")
    .run(FILE_EVIDENCE_BACKFILL_META_KEY, JSON.stringify({ cursor: 0, target: head }));
  const orch2 = new Orchestrator(db2, { scratchRoot: join(dir, "scratch") });
  orch2.dispatch({
    commandId: "clear-all",
    command: { type: "data.clear", environmentId: environmentId(db2), expectedScope: orch2.clearScope() },
  });
  assert.equal(scalar<number>(db2, "SELECT count(*) AS n FROM file_turn_evidence"), 0);
  assert.equal(scalar<number>(db2, "SELECT count(*) AS n FROM file_activity_evidence"), 0);
  assert.equal(isFileEvidenceReady(db2), true);
});

test("M1: no live workspace leak on backfill/provisional rows, and readFormerWorkspace never crosses NULL later turns", () => {
  let compSeq = 0;
  let editSeq = 0;
  let midCompSeq = 0;
  const { db, envId } = setupPendingBackfillDb((seed, env) => {
    seedLiveProject(seed, makeWorkspace(env, { path: "/different", checkoutId: "chk-diff" }), ["t-mid"]);
    seedLiveTurnCapture(seed, env, "t-mid", "u-mid", 10);
    insertEvent(seed, "turn.requested", turnPayload("u-gone", "t-gone"));
    editSeq = insertEvent(seed, "item.recorded", fileChangeItem("it-gone", "t-gone", "u-gone", "a.ts"));
    insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-gone" }, editSeq, "done");
    compSeq = insertEvent(seed, "turn.completed", turnCompleted("t-gone", "u-gone"));
    insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-gone", capture: true }, compSeq, "done");
    insertEvent(seed, "turn.requested", turnPayload("u-mid", "t-mid"));
    midCompSeq = insertEvent(seed, "turn.completed", turnCompleted("t-mid", "u-mid"));
    insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-mid", capture: true }, midCompSeq, "done");
  });

  retireTurnCaptures(db, ["u-mid"]);
  assert.equal(scalar(db, "SELECT workspace_json FROM file_turn_evidence WHERE turn_id = 'u-mid'"), null);
  db.prepare("UPDATE file_turn_evidence SET workspace_json = ? WHERE turn_id = 'u-mid'").run(
    JSON.stringify(makeWorkspace(envId, { path: "/different" })),
  );
  const toolOutboxId = scalar<number>(db, "SELECT id FROM outbox WHERE source_sequence = ?", editSeq);
  settleEffect(db, toolOutboxId, TOOL_TOUCHES_EFFECT, { itemId: "it-gone" }, editSeq);
  assert.equal(scalar(db, "SELECT workspace_json FROM file_activity_evidence WHERE sequence = ?", editSeq), null);

  drainBackfill(db, 3);
  assert.equal(readFormerWorkspace(db, "t-gone", compSeq), undefined);
  assert.equal(readFormerWorkspace(db, "t-mid", midCompSeq), undefined);

  // readFormerWorkspace: later turn with workspace_json IS NULL blocks fallback to earlier turn's /old,
  // while sparse NULL end_workspace_json/activity within a known turn still resolves to /old.
  const { db: fresh } = openMemoryDb();
  const oldWs = makeWorkspace(envId, { id: "w-old", path: "/old", version: 1 });
  const newWs = makeWorkspace(envId, { id: "w-new", path: "/new", version: 2 });
  fresh
    .prepare(
      `INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, workspace_json, end_workspace_json)
       VALUES ('u-1', 't-gap', 10, 15, 'w-old', 1, ?, NULL), ('u-2', 't-gap', 20, 28, 'w-unknown', 1, NULL, ?)`,
    )
    .run(JSON.stringify(oldWs), JSON.stringify(newWs));
  fresh
    .prepare(
      "INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, detail_json, workspace_json) VALUES (12, 'command', 't-gap', 'u-1', 'c-1', '{}', NULL)",
    )
    .run();

  assert.deepEqual(readFormerWorkspace(fresh, "t-gap", 12), oldWs);
  assert.deepEqual(readFormerWorkspace(fresh, "t-gap", 15), oldWs);
  assert.equal(readFormerWorkspace(fresh, "t-gap", 20), undefined);
  assert.equal(readFormerWorkspace(fresh, "t-gap", 25), undefined);
  assert.deepEqual(readFormerWorkspace(fresh, "t-gap", 28), newWs);
});

test("M2 & S2: tolerant files.touched source, out-of-bounds cursor reset, and fail-closed corruption matrix", () => {
  {
    const { db } = setupPendingBackfillDb((seed) => {
      insertEvent(seed, "turn.requested", turnPayload("u-1", "t-1"));
      insertEvent(seed, "files.touched", {
        threadId: "t-1",
        turnId: "u-1",
        paths: ["a.ts"],
        identities: [{ fileKey: KEY_A, physicalKey: KEY_B }],
      });
      insertEvent(seed, "files.touched", { threadId: "t-1", turnId: "u-1", source: "legacy_unknown", paths: ["b.ts"] });
    });
    drainBackfill(db, 10);
    assert.deepEqual(
      readRestoreRecords(db, "u-1").flatMap((r) =>
        r.source.type === "files.touched" ? [[r.source.payload.source, r.source.payload.paths]] : [],
      ),
      [
        [undefined, ["a.ts"]],
        ["legacy_unknown", ["b.ts"]],
      ],
    );
  }

  {
    const { db } = setupPendingBackfillDb((seed) => {
      insertEvent(seed, "turn.requested", turnPayload("u-1", "t-1"));
      insertEvent(seed, "turn.requested", turnPayload("u-2", "t-1"));
    });
    db.prepare("UPDATE host_meta SET value = ? WHERE key = ?").run(
      JSON.stringify({ cursor: 99, target: 1 }),
      FILE_EVIDENCE_BACKFILL_META_KEY,
    );
    assert.deepEqual(readFileEvidenceBackfillCursor(db), { cursor: 0, target: 2 });
    assert.equal(runFileEvidenceBackfillStep(db, 1), true);
    assert.equal(runFileEvidenceBackfillStep(db, 1), false);
    assert.equal(scalar<number>(db, "SELECT count(*) AS n FROM file_turn_evidence"), 2);
  }

  const corruptCases: Array<[string, string, string, (db: DatabaseSync, envId: string) => number]> = [
    [
      "corrupt v2 files.turnCaptured",
      "files.turnCaptured",
      "SECRET_CAP",
      (seed, envId) => {
        insertEvent(seed, "turn.requested", turnPayload("u-del", "t-del"));
        insertEvent(seed, "files.turnCaptured", capturePayload(envId, "u-del", 1));
        return insertEvent(seed, "files.turnCaptured", { set: { turnId: "u-del", status: "SECRET_CAP" }, files: "no" });
      },
    ],
    ["bad JSON", "item.recorded", "SECRET_JSON", (s) => insertEvent(s, "item.recorded", "{SECRET_JSON")],
    ["missing item", "item.recorded", "SECRET_MISS", (s) => insertEvent(s, "item.recorded", { note: "SECRET_MISS" })],
    [
      "file_change missing kind",
      "item.recorded",
      "SECRET_FC",
      (s) =>
        insertEvent(
          s,
          "item.recorded",
          badItem({ tool: { kind: "file_change", changes: [{ path: "SECRET_FC", change: "modify" }] } }),
        ),
    ],
    [
      "file_change non-string status",
      "item.recorded",
      "SECRET_FC_STATUS",
      (s) =>
        insertEvent(
          s,
          "item.recorded",
          badItem({
            kind: "tool_call",
            status: 42,
            tool: { kind: "file_change", changes: [{ path: "SECRET_FC_STATUS", change: "modify" }] },
          }),
        ),
    ],
    [
      "file_change missing status",
      "item.recorded",
      "SECRET_FC_NO_STATUS",
      (s) =>
        insertEvent(s, "item.recorded", {
          item: {
            id: "i-bad",
            threadId: "t-1",
            turnId: "u-1",
            kind: "tool_call",
            tool: { kind: "file_change", changes: [{ path: "SECRET_FC_NO_STATUS", change: "modify" }] },
          },
        }),
    ],
    [
      "command corrupt kind",
      "item.recorded",
      "SECRET_CMD",
      (s) =>
        insertEvent(s, "item.recorded", badItem({ kind: "bad", tool: { kind: "command", command: "SECRET_CMD" } })),
    ],
    [
      "command non-string command",
      "item.recorded",
      "SECRET_CMD_FIELD",
      (s) =>
        insertEvent(
          s,
          "item.recorded",
          badItem({
            kind: "tool_call",
            status: "completed",
            tool: { kind: "command", command: 42, cwd: "SECRET_CMD_FIELD" },
          }),
        ),
    ],
    [
      "tool_call missing tool.kind",
      "item.recorded",
      "SECRET_MISSING_TOOL_KIND",
      (s) => {
        insertEvent(s, "turn.requested", turnPayload("u-1", "t-1"));
        return insertEvent(
          s,
          "item.recorded",
          badItem({
            kind: "tool_call",
            status: "completed",
            tool: { changes: [{ path: "SECRET_MISSING_TOOL_KIND", change: "modify" }] },
          }),
        );
      },
    ],
    [
      "tool_call null tool.kind",
      "item.recorded",
      "SECRET_NULL_TOOL_KIND",
      (s) => {
        insertEvent(s, "turn.requested", turnPayload("u-1", "t-1"));
        return insertEvent(
          s,
          "item.recorded",
          badItem({
            kind: "tool_call",
            status: "completed",
            tool: { kind: null, command: "SECRET_NULL_TOOL_KIND" },
          }),
        );
      },
    ],
    [
      "S2 invalid legacyWorkspaceId",
      "thread.created",
      "SECRET_LEG",
      (s) =>
        insertEvent(s, "thread.created", {
          thread: { id: "t-leg", projectId: null, rootThreadId: 123, title: "SECRET_LEG" },
        }),
    ],
  ];

  for (const [name, expectedType, secret, seedFn] of corruptCases) {
    let badSeq = 0;
    const { db } = setupPendingBackfillDb((seed, envId) => {
      badSeq = seedFn(seed, envId);
    });
    assert.throws(
      () => runFileEvidenceBackfillStep(db, 10),
      (err: unknown) =>
        err instanceof FileEvidenceBackfillCorruptionError &&
        err.eventType === expectedType &&
        err.sequence === badSeq &&
        !err.message.includes(secret),
      name,
    );
    assert.equal(isFileEvidenceReady(db), false, name);
    assert.equal(db.prepare("SELECT value FROM host_meta WHERE key = 'events_replay_floor'").get(), undefined, name);
    assert.equal(scalar<number>(db, "SELECT count(*) AS n FROM file_turn_evidence"), 0, name);
    if (name === "tool_call missing tool.kind" || name === "tool_call null tool.kind") {
      assert.throws(() => new ReadModel(db).restoreRecords("u-1", { includeCommands: true }), name);
    }
  }
});

test("backfill keeps mixed failed/pending + done outbox unsettled and halts on mismatched file effect payloads", () => {
  let toolFdSeq = 0;
  let toolPdSeq = 0;
  let toolPendId = 0;
  let turnFdSeq = 0;
  let turnPdSeq = 0;
  let turnPendId = 0;
  const { db } = setupPendingBackfillDb((seed, envId) => {
    insertEvent(seed, "turn.requested", turnPayload("u-root", "t-1"));
    toolFdSeq = insertEvent(seed, "item.recorded", fileChangeItem("it-fd", "t-1", "u-root", "fd.ts"));
    for (const s of ["failed", "done"] as const)
      insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-fd" }, toolFdSeq, s);

    toolPdSeq = insertEvent(seed, "item.recorded", fileChangeItem("it-pd", "t-1", "u-root", "pd.ts"));
    toolPendId = insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-pd" }, toolPdSeq, "pending");
    insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-pd" }, toolPdSeq, "done");

    insertEvent(seed, "turn.requested", turnPayload("u-fd", "t-1"));
    turnFdSeq = insertEvent(seed, "turn.completed", turnCompleted("t-1", "u-fd"));
    insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-fd", capture: true }, turnFdSeq, "failed");
    const fdDoneId = insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-fd", capture: true }, turnFdSeq, "done");
    seedLiveProject(seed, makeWorkspace(envId), ["t-1"]);
    seedLiveTurnCapture(seed, envId, "t-1", "u-fd", fdDoneId);

    insertEvent(seed, "turn.requested", turnPayload("u-pd", "t-1"));
    turnPdSeq = insertEvent(seed, "turn.completed", turnCompleted("t-1", "u-pd"));
    turnPendId = insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-pd", capture: true }, turnPdSeq, "pending");
    insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-pd", capture: true }, turnPdSeq, "done");
  });

  drainBackfill(db);
  const bySeq = new Map(readRestoreRecords(db, "u-root").map((r) => [r.sequence, [r.settled, r.pendingId]]));
  assert.deepEqual(bySeq.get(toolFdSeq), [false, null]);
  assert.deepEqual(bySeq.get(toolPdSeq), [false, toolPendId]);
  assert.deepEqual(bySeq.get(turnFdSeq), [false, null]);
  assert.deepEqual(bySeq.get(turnPdSeq), [false, turnPendId]);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-fd")?.effectDone, false);

  db.prepare("DELETE FROM outbox WHERE status = 'done'").run();
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-fd")?.effectDone, false);
  assert.equal(readRestoreTouchState(db, [toolPendId]), "pending");
  db.prepare("DELETE FROM outbox WHERE id = ?").run(toolPendId);
  assert.equal(readRestoreTouchState(db, [toolPendId]), "failed");

  for (const kind of ["turn-bad-done+pending", "tool-wrong-itemId+pending"] as const) {
    const { db: badDb } = setupPendingBackfillDb((seed) => {
      insertEvent(seed, "turn.requested", turnPayload("u-1", "t-1"));
      if (kind === "turn-bad-done+pending") {
        const seq = insertEvent(seed, "turn.completed", turnCompleted("t-1", "u-1"));
        insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "wrong-turn", capture: true }, seq, "done");
        insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-1", capture: true }, seq, "pending");
      } else {
        const seq = insertEvent(seed, "item.recorded", fileChangeItem("it-1", "t-1", "u-1", "a.ts"));
        insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "wrong-item" }, seq, "done");
        insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-1" }, seq, "pending");
      }
    });
    assert.throws(() => runFileEvidenceBackfillStep(badDb, 10), FileEvidenceBackfillCorruptionError, kind);
    assert.equal(isFileEvidenceReady(badDb), false, kind);
  }
});

test("out-of-order file effect settlement retains highest capture version across pruning", () => {
  const { db, envId } = openMemoryDb();
  seedLiveProject(db, makeWorkspace(envId), ["t-1"]);
  const insTurnEv = db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_settled, settled_capture_version) VALUES (?, 't-1', ?, ?, 'w-1', 1, ?, ?)",
  );

  // Older pending eff21 finishing AFTER newer done eff22 (capture: true) retains settled_capture_version = eff22.
  insTurnEv.run("u-s1", 10, 11, 0, null);
  const eff21 = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: false }, 11, "pending");
  const eff22 = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: true }, 11, "pending");
  linkFileEffect(db, eff21, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: false }, 11);
  linkFileEffect(db, eff22, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: true }, 11);
  seedLiveTurnCapture(db, envId, "t-1", "u-s1", eff22);

  db.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(eff22);
  settleEffect(db, eff22, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: true }, 11);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-s1")?.effectDone, false);
  pruneOutboxStep(db, { retainDoneMs: 0, now: 10_000 });
  assert.ok(db.prepare("SELECT 1 FROM outbox WHERE id = ?").get(eff22), "eff22 protected while eff21 pending");

  db.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(eff21);
  settleEffect(db, eff21, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: false }, 11);
  assert.deepEqual(
    [
      scalar(db, "SELECT capture_settled FROM file_turn_evidence WHERE turn_id = 'u-s1'"),
      scalar(db, "SELECT settled_capture_version FROM file_turn_evidence WHERE turn_id = 'u-s1'"),
    ],
    [1, eff22],
  );

  pruneOutboxStep(db, { retainDoneMs: 0, now: 10_000 });
  assert.equal(db.prepare("SELECT 1 FROM outbox WHERE id IN (?, ?)").get(eff21, eff22), undefined);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-s1")?.effectDone, true);
  assert.equal(readRestoreRecords(db, "u-s1")[0]?.settled, true);

  // Newer capture without a matching change set preserves older change-set outbox until settled_capture_version matches.
  insTurnEv.run("u-cap-eq", 60, 61, 1, 610);
  const oldCap = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-cap-eq", capture: true }, 61, "done");
  const newerCap = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-cap-eq", capture: true }, null, "done");
  db.prepare(
    "UPDATE file_turn_evidence SET capture_effect_id = ?, settled_capture_version = ? WHERE turn_id = 'u-cap-eq'",
  ).run(newerCap, newerCap);
  seedLiveTurnCapture(db, envId, "t-1", "u-cap-eq", oldCap);
  pruneOutboxStep(db, { retainDoneMs: 0, now: 10_000 });
  assert.ok(
    db.prepare("SELECT 1 FROM outbox WHERE id = ?").get(oldCap),
    "oldCap kept while settled_capture_version != oldCap",
  );
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-cap-eq")?.effectDone, true);
});

test("missing unsettled bound effect vetoes both readRestoreRecords and readTurnCaptureSummaryFromEvidence", () => {
  const { db, envId } = openMemoryDb();
  seedLiveProject(db, makeWorkspace(envId), ["t-1"]);
  db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_settled, settled_capture_version) VALUES ('u-miss', 't-1', 20, 21, 'w-1', 1, 0, NULL)",
  ).run();
  const oldMiss = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21, "done");
  const newMiss = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21, "pending");
  linkFileEffect(db, oldMiss, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21);
  linkFileEffect(db, newMiss, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21);
  seedLiveTurnCapture(db, envId, "t-1", "u-miss", oldMiss);

  db.prepare("DELETE FROM outbox WHERE id = ?").run(newMiss);
  settleEffect(db, oldMiss, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21);
  assert.equal(readRestoreRecords(db, "u-miss")[0]?.settled, false);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-miss")?.effectDone, false);
});

test("wrong-target sibling outbox rows block readTurnCaptureSummaryFromEvidence, readRestoreRecords, and markFileEffectSettled", () => {
  const { db, envId } = openMemoryDb();
  seedLiveProject(db, makeWorkspace(envId), ["t-1"]);
  db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_settled, settled_capture_version) VALUES ('u-sum', 't-1', 1, 2, 'w-1', 1, 1, 100)",
  ).run();
  seedLiveTurnCapture(db, envId, "t-1", "u-sum", 100);
  insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-sum", capture: true }, 2, "done");
  const badTurnSib = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "other-turn", capture: true }, 2, "done");
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-sum")?.effectDone, false);
  assert.equal(readRestoreRecords(db, "u-sum")[0]?.settled, false);
  db.prepare("DELETE FROM outbox WHERE id = ?").run(badTurnSib);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-sum")?.effectDone, true);

  db.prepare(
    "INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, detail_json) VALUES (3, 'file_change', 't-1', 'u-sum', 'it-ok', '{\"tool\":{\"kind\":\"file_change\",\"changes\":[]}}')",
  ).run();
  const goodTool = insertOutbox(db, TOOL_TOUCHES_EFFECT, { itemId: "it-ok" }, 3, "done");
  const badTool = insertOutbox(db, TOOL_TOUCHES_EFFECT, { itemId: "it-wrong" }, 3, "done");
  linkFileEffect(db, goodTool, TOOL_TOUCHES_EFFECT, { itemId: "it-ok" }, 3);
  settleEffect(db, goodTool, TOOL_TOUCHES_EFFECT, { itemId: "it-ok" }, 3);
  assert.equal(scalar<number>(db, "SELECT settled FROM file_activity_evidence WHERE sequence = 3"), 0);
  const toolRec = readRestoreRecords(db, "u-sum").find((r) => r.sequence === 3);
  assert.deepEqual([toolRec?.settled, toolRec?.pendingId], [false, null]);
  db.prepare("DELETE FROM outbox WHERE id = ?").run(badTool);
});

test("cross-target and cross-type bound effect misbinding refuse settlement and veto reads symmetrically", () => {
  const { db, envId } = openMemoryDb();
  seedLiveProject(db, makeWorkspace(envId), ["t-1"]);
  const insTurnEv = db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_settled, settled_capture_version) VALUES (?, 't-1', ?, ?, 'w-1', 1, ?, ?)",
  );

  // Cross-item_id effect_id misbinding refuses settlement AND vetoes readRestoreRecords for both it-a and it-b.
  insTurnEv.run("u-root", 1, 2, 1, null);
  const crossToolEff = insertOutbox(db, TOOL_TOUCHES_EFFECT, { itemId: "it-b" }, null, "done");
  db.prepare(
    `INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, effect_id, settled, detail_json)
     VALUES (100, 'file_change', 't-1', 'u-root', 'it-a', ?, 0, '{"tool":{"kind":"file_change","changes":[]}}'),
            (101, 'file_change', 't-1', 'u-root', 'it-b', NULL, 0, '{"tool":{"kind":"file_change","changes":[]}}')`,
  ).run(crossToolEff);
  settleEffect(db, crossToolEff, TOOL_TOUCHES_EFFECT, { itemId: "it-b" }, null);
  assert.deepEqual(
    [
      scalar<number>(db, "SELECT settled FROM file_activity_evidence WHERE sequence = 100"),
      scalar<number>(db, "SELECT settled FROM file_activity_evidence WHERE sequence = 101"),
    ],
    [0, 0],
  );
  const toolRecs = new Map(readRestoreRecords(db, "u-root").map((r) => [r.sequence, r.settled]));
  assert.deepEqual([toolRecs.get(100), toolRecs.get(101)], [false, false]);

  // Cross-turn_id capture_effect_id and settled_capture_version misbinding refuse settlement AND veto both read APIs for u-b.
  const crossTurnEff = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-b", capture: true }, null, "done");
  insTurnEv.run("u-a", 110, 111, 0, null);
  insTurnEv.run("u-b", 112, 113, 0, null);
  db.prepare("UPDATE file_turn_evidence SET capture_effect_id = ? WHERE turn_id = 'u-a'").run(crossTurnEff);
  seedLiveTurnCapture(db, envId, "t-1", "u-b", crossTurnEff);
  settleEffect(db, crossTurnEff, TURN_TOUCHES_EFFECT, { turnId: "u-b", capture: true }, null);
  assert.equal(scalar<number>(db, "SELECT capture_settled FROM file_turn_evidence WHERE turn_id = 'u-b'"), 0);
  assert.equal(readRestoreRecords(db, "u-b").find((r) => r.sequence === 113)?.settled, false);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-b")?.effectDone, false);

  const crossTurnVerEff = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-b2", capture: true }, null, "done");
  insTurnEv.run("u-a2", 114, 115, 1, crossTurnVerEff);
  insTurnEv.run("u-b2", 116, 117, 0, null);
  seedLiveTurnCapture(db, envId, "t-1", "u-b2", crossTurnVerEff);
  settleEffect(db, crossTurnVerEff, TURN_TOUCHES_EFFECT, { turnId: "u-b2", capture: true }, null);
  assert.equal(scalar<number>(db, "SELECT capture_settled FROM file_turn_evidence WHERE turn_id = 'u-b2'"), 0);
  assert.equal(readRestoreRecords(db, "u-b2").find((r) => r.sequence === 117)?.settled, false);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-b2")?.effectDone, false);

  // Cross-turn_id end_sequence misbinding refuses settlement, vetoes both read APIs, and blocks later valid sibling settlement.
  insTurnEv.run("u-c", 120, 121, 0, null);
  insTurnEv.run("u-d", 122, 123, 0, null);
  const crossSeqTurnEff = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-d", capture: true }, 121, "done");
  seedLiveTurnCapture(db, envId, "t-1", "u-d", crossSeqTurnEff);
  settleEffect(db, crossSeqTurnEff, TURN_TOUCHES_EFFECT, { turnId: "u-d", capture: true }, 121);
  assert.equal(scalar<number>(db, "SELECT capture_settled FROM file_turn_evidence WHERE turn_id = 'u-d'"), 0);
  assert.equal(readRestoreRecords(db, "u-d").find((r) => r.sequence === 123)?.settled, false);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-d")?.effectDone, false);

  const validSiblingTurnEff = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-d", capture: true }, 123, "done");
  settleEffect(db, validSiblingTurnEff, TURN_TOUCHES_EFFECT, { turnId: "u-d", capture: true }, 123);
  assert.equal(scalar<number>(db, "SELECT capture_settled FROM file_turn_evidence WHERE turn_id = 'u-d'"), 0);
  assert.equal(readRestoreRecords(db, "u-d").find((r) => r.sequence === 123)?.settled, false);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-d")?.effectDone, false);

  // Cross-item_id source_sequence misbinding refuses Tool settlement, vetoes readRestoreRecords, and blocks later valid sibling settlement.
  db.prepare(
    `INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, effect_id, settled, detail_json)
     VALUES (124, 'file_change', 't-1', 'u-d', 'it-c', NULL, 0, '{"tool":{"kind":"file_change","changes":[]}}'),
            (125, 'file_change', 't-1', 'u-d', 'it-d', NULL, 0, '{"tool":{"kind":"file_change","changes":[]}}')`,
  ).run();
  const crossSeqToolEff = insertOutbox(db, TOOL_TOUCHES_EFFECT, { itemId: "it-d" }, 124, "done");
  settleEffect(db, crossSeqToolEff, TOOL_TOUCHES_EFFECT, { itemId: "it-d" }, 124);
  assert.equal(scalar<number>(db, "SELECT settled FROM file_activity_evidence WHERE sequence = 125"), 0);
  assert.equal(readRestoreRecords(db, "u-d").find((r) => r.sequence === 125)?.settled, false);

  const validSiblingToolEff = insertOutbox(db, TOOL_TOUCHES_EFFECT, { itemId: "it-d" }, 125, "done");
  settleEffect(db, validSiblingToolEff, TOOL_TOUCHES_EFFECT, { itemId: "it-d" }, 125);
  assert.equal(scalar<number>(db, "SELECT settled FROM file_activity_evidence WHERE sequence = 125"), 0);
  assert.equal(readRestoreRecords(db, "u-d").find((r) => r.sequence === 125)?.settled, false);

  // Cross-type misbinding read/write symmetry:
  // 1) Turn outbox row bound to a file_activity_evidence.effect_id refuses Turn settlement and vetoes Turn reads.
  const turnBoundByTool = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-xtype", capture: true }, null, "done");
  insTurnEv.run("u-xtype", 130, 131, 0, null);
  seedLiveTurnCapture(db, envId, "t-1", "u-xtype", turnBoundByTool);
  db.prepare(
    `INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, effect_id, settled, detail_json)
     VALUES (132, 'file_change', 't-1', 'u-xtype', 'it-holder', ?, 1, '{"tool":{"kind":"file_change","changes":[]}}')`,
  ).run(turnBoundByTool);
  settleEffect(db, turnBoundByTool, TURN_TOUCHES_EFFECT, { turnId: "u-xtype", capture: true }, null);
  assert.equal(scalar<number>(db, "SELECT capture_settled FROM file_turn_evidence WHERE turn_id = 'u-xtype'"), 0);
  assert.equal(readRestoreRecords(db, "u-xtype").find((r) => r.sequence === 131)?.settled, false);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-xtype")?.effectDone, false);

  // 2) Tool outbox row bound to file_turn_evidence.settled_capture_version refuses Tool settlement and vetoes Tool reads.
  const toolBoundByTurn = insertOutbox(db, TOOL_TOUCHES_EFFECT, { itemId: "it-xtype" }, null, "done");
  insTurnEv.run("u-holder", 140, 141, 1, toolBoundByTurn);
  db.prepare(
    `INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, effect_id, settled, detail_json)
     VALUES (142, 'file_change', 't-1', 'u-holder', 'it-xtype', NULL, 0, '{"tool":{"kind":"file_change","changes":[]}}')`,
  ).run();
  settleEffect(db, toolBoundByTurn, TOOL_TOUCHES_EFFECT, { itemId: "it-xtype" }, null);
  assert.equal(scalar<number>(db, "SELECT settled FROM file_activity_evidence WHERE sequence = 142"), 0);
  assert.equal(readRestoreRecords(db, "u-holder").find((r) => r.sequence === 142)?.settled, false);
});

test("cross-sequence and null-source same-target siblings stay consistent across settlement, reads, and pruning", () => {
  const { db, envId } = openMemoryDb();
  seedLiveProject(db, makeWorkspace(envId), ["t-1"]);
  const insTurnEv = db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_settled, settled_capture_version) VALUES (?, 't-1', ?, ?, 'w-1', 1, ?, ?)",
  );

  // Same turnId across different source_sequence / NULL source stays consistent across settlement, reads & pruning.
  for (const [turnId, pendSeq] of [
    ["u-xseq", 32],
    ["u-xnull", null],
  ] as const) {
    const startSeq = turnId === "u-xseq" ? 30 : 40;
    const endSeq = startSeq + 1;
    insTurnEv.run(turnId, startSeq, endSeq, 0, null);
    const oldPend = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId, capture: false }, pendSeq, "pending");
    const newCap = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId, capture: true }, endSeq, "done");
    linkFileEffect(db, oldPend, TURN_TOUCHES_EFFECT, { turnId, capture: false }, endSeq);
    linkFileEffect(db, newCap, TURN_TOUCHES_EFFECT, { turnId, capture: true }, endSeq);
    seedLiveTurnCapture(db, envId, "t-1", turnId, newCap);

    settleEffect(db, newCap, TURN_TOUCHES_EFFECT, { turnId, capture: true }, endSeq);
    assert.equal(readTurnCaptureSummaryFromEvidence(db, turnId)?.effectDone, false, turnId);
    assert.deepEqual(
      readRestoreRecords(db, turnId)
        .filter((r) => r.sequence === endSeq)
        .map((r) => [r.settled, r.pendingId]),
      [[false, oldPend]],
      turnId,
    );
    pruneOutboxStep(db, { retainDoneMs: 0, now: 10_000 });
    assert.ok(db.prepare("SELECT 1 FROM outbox WHERE id = ?").get(newCap), `${turnId} capture kept while old pending`);

    db.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(oldPend);
    settleEffect(db, oldPend, TURN_TOUCHES_EFFECT, { turnId, capture: false }, pendSeq);
    assert.equal(readTurnCaptureSummaryFromEvidence(db, turnId)?.effectDone, true, turnId);
    pruneOutboxStep(db, { retainDoneMs: 0, now: 10_000 });
    assert.equal(readTurnCaptureSummaryFromEvidence(db, turnId)?.effectDone, true, `${turnId} survives prune`);
  }

  // Same itemId across two item.recorded sequences (done + failed/pending) rejects both in backfill & reads.
  for (const secondStatus of ["failed", "pending"] as const) {
    let seqA = 0;
    let seqB = 0;
    const { db: dupDb } = setupPendingBackfillDb((seed) => {
      insertEvent(seed, "turn.requested", turnPayload("u-root", "t-1"));
      seqA = insertEvent(seed, "item.recorded", fileChangeItem("it-dup", "t-1", "u-root", "a.ts"));
      seqB = insertEvent(seed, "item.recorded", fileChangeItem("it-dup", "t-1", "u-root", "b.ts"));
      insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-dup" }, seqA, "done");
      insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-dup" }, seqB, secondStatus);
    });
    drainBackfill(dupDb);
    const recs = new Map(readRestoreRecords(dupDb, "u-root").map((r) => [r.sequence, r.settled]));
    assert.deepEqual([recs.get(seqA), recs.get(seqB)], [false, false], secondStatus);
    pruneOutboxStep(dupDb, { retainDoneMs: 0, now: 10_000 });
    assert.equal(scalar<number>(dupDb, "SELECT count(*) AS n FROM outbox"), 2, `${secondStatus} keeps done sibling`);
  }
});

test("strict JSON types and legacy vs ready read parity (corrupt file_change/command, NULL-source siblings, pending capture)", () => {
  // Strict SQL JSON type equality (numeric ID != string "1", capture: 1 != true) & malformed bound/pending JSON never throws.
  {
    const { db, envId } = openMemoryDb();
    seedLiveProject(db, makeWorkspace(envId), ["t-1"]);
    db.prepare(
      "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_settled, settled_capture_version) VALUES ('1', 't-1', 50, 51, 'w-1', 1, 0, NULL)",
    ).run();
    const okCap = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "1", capture: true }, 51, "done");
    const numId = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: 1, capture: true }, 51, "done");
    seedLiveTurnCapture(db, envId, "t-1", "1", okCap);
    settleEffect(db, okCap, TURN_TOUCHES_EFFECT, { turnId: "1", capture: true }, 51);
    assert.equal(readTurnCaptureSummaryFromEvidence(db, "1")?.effectDone, false);
    assert.equal(readRestoreRecords(db, "1").find((r) => r.sequence === 51)?.settled, false);
    db.prepare("DELETE FROM outbox WHERE id = ?").run(numId);

    const numCap = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "1", capture: 1 }, 51, "done");
    db.prepare("UPDATE turn_change_sets SET capture_version = ? WHERE turn_id = '1'").run(numCap);
    assert.equal(readTurnCaptureSummaryFromEvidence(db, "1")?.effectDone, false);
    db.prepare("DELETE FROM outbox WHERE id IN (?, ?)").run(okCap, numCap);

    // Persisted capture_settled = 1 + settled_capture_version = s.capture_version must still veto
    // when the originating outbox row remains present with a non-strict-boolean capture value.
    for (const [label, captureVal] of [
      ["capture: 1", 1],
      ['capture: "true"', "true"],
      ["capture: false", false],
      ["capture: null", null],
      ["capture omitted", undefined],
    ] as const) {
      const payload = captureVal === undefined ? { turnId: "1" } : { turnId: "1", capture: captureVal };
      const badCap = insertOutbox(db, TURN_TOUCHES_EFFECT, payload, null, "done");
      db.prepare("UPDATE turn_change_sets SET capture_version = ? WHERE turn_id = '1'").run(badCap);
      db.prepare(
        "UPDATE file_turn_evidence SET capture_effect_id = ?, capture_settled = 1, settled_capture_version = ? WHERE turn_id = '1'",
      ).run(badCap, badCap);
      assert.equal(readTurnCaptureSummaryFromEvidence(db, "1")?.effectDone, false, label);
      db.prepare("DELETE FROM outbox WHERE id = ?").run(badCap);
    }
    const validCap = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "1", capture: true }, null, "done");
    db.prepare("UPDATE turn_change_sets SET capture_version = ? WHERE turn_id = '1'").run(validCap);
    db.prepare(
      "UPDATE file_turn_evidence SET capture_effect_id = ?, capture_settled = 1, settled_capture_version = ? WHERE turn_id = '1'",
    ).run(validCap, validCap);
    assert.equal(readTurnCaptureSummaryFromEvidence(db, "1")?.effectDone, true);
    db.prepare("DELETE FROM outbox WHERE id = ?").run(validCap);

    const malformed = insertOutbox(db, TURN_TOUCHES_EFFECT, "{", 51, "done");
    db.prepare("UPDATE file_turn_evidence SET capture_effect_id = ?, capture_settled = 0 WHERE turn_id = '1'").run(
      malformed,
    );
    assert.equal(readRestoreRecords(db, "1").find((r) => r.sequence === 51)?.settled, false);
    db.prepare("DELETE FROM outbox WHERE id = ?").run(malformed);

    const rm = new ReadModel(db);
    insertOutbox(db, TURN_TOUCHES_EFFECT, "{", null, "pending");
    insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-pend-safe", capture: 1 }, null, "pending");
    const realPend = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-pend-real", capture: true }, null, "pending");
    assert.equal(rm.capturePending("u-pend-safe"), false);
    assert.deepEqual(rm.pendingCaptureEffectIds(["u-pend-safe"]), []);
    assert.equal(rm.capturePending("u-pend-real"), true);
    assert.deepEqual(rm.pendingCaptureEffectIds(["u-pend-safe", "u-pend-real"]), [realPend]);
  }

  // Legacy pre-backfill ReadModel rejects NULL-source valid done + wrong turnId sibling at turn.completed.
  {
    const { db } = setupPendingBackfillDb((seed, sEnvId) => {
      insertEvent(seed, "turn.requested", turnPayload("u-leg", "t-1"));
      const compSeq = insertEvent(seed, "turn.completed", turnCompleted("t-1", "u-leg"));
      const okEff = insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-leg", capture: true }, null, "done");
      insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "wrong-turn", capture: true }, compSeq, "done");
      seedLiveProject(seed, makeWorkspace(sEnvId), ["t-1"]);
      seedLiveTurnCapture(seed, sEnvId, "t-1", "u-leg", okEff);
    });
    assert.throws(() => runFileEvidenceBackfillStep(db, 10), FileEvidenceBackfillCorruptionError);
    assert.equal(isFileEvidenceReady(db), false);
    const rm = new ReadModel(db);
    assert.equal(rm.turnCaptureSummary("u-leg")?.effectDone, false);
    const recs = rm.restoreRecords("u-leg");
    assert.equal(recs.length, 1);
    assert.equal(recs[0]?.settled, false);
  }

  // Divergence #4: legacy restoreRecords fails closed identically to backfill on corrupt item.recorded variants.
  const corruptLegacyCases: Array<[string, unknown]> = [
    ["invalid JSON", "{"],
    [
      "file_change status: 42",
      badItem({
        kind: "tool_call",
        status: 42,
        tool: { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] },
      }),
    ],
    [
      "command non-string command",
      badItem({ kind: "tool_call", status: "completed", tool: { kind: "command", command: 42 } }),
    ],
    ["tool_call missing tool", badItem({ kind: "tool_call", status: "completed" })],
  ];
  for (const [name, payload] of corruptLegacyCases) {
    const { db } = setupPendingBackfillDb((seed) => {
      insertEvent(seed, "turn.requested", turnPayload("u-bad-ev", "t-1"));
      insertEvent(seed, "item.recorded", payload);
      const compSeq = insertEvent(seed, "turn.completed", turnCompleted("t-1", "u-bad-ev"));
      insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-bad-ev", capture: true }, compSeq, "done");
    });
    assert.throws(() => runFileEvidenceBackfillStep(db, 10), FileEvidenceBackfillCorruptionError, `backfill: ${name}`);
    assert.throws(() => new ReadModel(db).restoreRecords("u-bad-ev"), `legacy restoreRecords: ${name}`);
  }

  // Valid running file_change, valid command (includeCommands=false), ordinary messages, and unrelated tools return 0 records in both legacy & ready modes.
  {
    const { db } = setupPendingBackfillDb((seed) => {
      insertEvent(seed, "turn.requested", turnPayload("u-clean", "t-1"));
      insertEvent(seed, "item.recorded", {
        item: { id: "m-1", threadId: "t-1", turnId: "u-clean", kind: "assistant_message", text: "hi" },
      });
      insertEvent(seed, "item.recorded", {
        item: {
          id: "other-1",
          threadId: "t-1",
          turnId: "u-clean",
          kind: "tool_call",
          status: "completed",
          tool: { kind: "other", name: "read_file", input: {} },
        },
      });
      insertEvent(seed, "item.recorded", {
        item: {
          id: "fc-run",
          threadId: "t-1",
          turnId: "u-clean",
          kind: "tool_call",
          status: "running",
          tool: { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] },
        },
      });
      insertEvent(seed, "item.recorded", {
        item: {
          id: "cmd-1",
          threadId: "t-1",
          turnId: "u-clean",
          kind: "tool_call",
          status: "completed",
          tool: { kind: "command", command: "ls", cwd: "/repo" },
        },
      });
    });
    const rm = new ReadModel(db);
    assert.deepEqual(rm.restoreRecords("u-clean"), []);
    assert.equal(rm.restoreRecords("u-clean", { includeCommands: true }).length, 1);

    drainBackfill(db);
    assert.equal(isFileEvidenceReady(db), true);
    assert.deepEqual(rm.restoreRecords("u-clean"), []);
    assert.equal(rm.restoreRecords("u-clean", { includeCommands: true }).length, 1);
  }
});

test("markFileEffectFailed clears durable settlement for active turn and tool evidence", () => {
  const { db, envId } = openMemoryDb();
  seedLiveProject(db, makeWorkspace(envId), ["t-1"]);

  db.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_settled, settled_capture_version) VALUES ('u-fail', 't-1', 10, 12, 'w-1', 1, 0, NULL)",
  ).run();
  db.prepare(
    "INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, detail_json) VALUES (11, 'file_change', 't-1', 'u-fail', 'it-fail', '{\"tool\":{\"kind\":\"file_change\",\"changes\":[]}}')",
  ).run();

  const toolEff = insertOutbox(db, TOOL_TOUCHES_EFFECT, { itemId: "it-fail" }, 11, "done");
  const turnEff = insertOutbox(db, TURN_TOUCHES_EFFECT, { turnId: "u-fail", capture: true }, 12, "done");
  linkFileEffect(db, toolEff, TOOL_TOUCHES_EFFECT, { itemId: "it-fail" }, 11);
  linkFileEffect(db, turnEff, TURN_TOUCHES_EFFECT, { turnId: "u-fail", capture: true }, 12);
  seedLiveTurnCapture(db, envId, "t-1", "u-fail", turnEff);

  settleEffect(db, toolEff, TOOL_TOUCHES_EFFECT, { itemId: "it-fail" }, 11);
  settleEffect(db, turnEff, TURN_TOUCHES_EFFECT, { turnId: "u-fail", capture: true }, 12);
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-fail")?.effectDone, true);
  assert.deepEqual(
    readRestoreRecords(db, "u-fail").map((r) => [r.sequence, r.settled]),
    [
      [11, true],
      [12, true],
    ],
  );

  db.prepare("UPDATE outbox SET status = 'failed' WHERE id IN (?, ?)").run(toolEff, turnEff);
  markFileEffectFailed(db, {
    id: toolEff,
    kind: TOOL_TOUCHES_EFFECT,
    payload: JSON.stringify({ itemId: "it-fail" }),
    source_sequence: 11,
  });
  markFileEffectFailed(db, {
    id: turnEff,
    kind: TURN_TOUCHES_EFFECT,
    payload: JSON.stringify({ turnId: "u-fail", capture: true }),
    source_sequence: 12,
  });

  assert.equal(scalar<number>(db, "SELECT settled FROM file_activity_evidence WHERE sequence = 11"), 0);
  assert.deepEqual(
    [
      scalar(db, "SELECT capture_settled FROM file_turn_evidence WHERE turn_id = 'u-fail'"),
      scalar(db, "SELECT settled_capture_version FROM file_turn_evidence WHERE turn_id = 'u-fail'"),
    ],
    [0, null],
  );
  assert.equal(readTurnCaptureSummaryFromEvidence(db, "u-fail")?.effectDone, false);
  assert.deepEqual(
    readRestoreRecords(db, "u-fail").map((r) => [r.sequence, r.settled]),
    [
      [11, false],
      [12, false],
    ],
  );
});

test("captureHandler ignores non-boolean capture values such as capture: 1", async () => {
  const { db } = openMemoryDb();
  const orchestrator = new Orchestrator(db);
  const checkpoints = {
    capture: () => {
      throw new Error("checkpoints.capture must not be called");
    },
  } as unknown as Checkpoints;
  const waited: string[] = [];
  const handler = captureHandler(orchestrator, checkpoints, async (id) => {
    waited.push(id);
  });

  for (const payload of [
    { turnId: "u-1", capture: 1 },
    { turnId: "u-1", capture: "true" },
    { turnId: "u-1", capture: false },
    { turnId: "u-1" },
  ]) {
    const cmds = await handler(payload, { effectId: 1, attempt: 1 });
    assert.deepEqual(cmds, []);
  }
  assert.deepEqual(waited, []);

  // Control: strict boolean `true` proceeds to waitForEnd (then exits cleanly because turn does not exist).
  assert.deepEqual(await handler({ turnId: "u-1", capture: true }, { effectId: 2, attempt: 1 }), []);
  assert.deepEqual(waited, ["u-1"]);
});

test("cold-cache bounded catch-up resumes metadata scan cleanly across file reopen", () => {
  let wsV2!: Workspace;
  let finalCompSeq = 0;
  const { db, dbPath } = setupLegacyV56Db((seed, envId) => {
    const wsV1 = makeWorkspace(envId, { path: "/repo-v1", version: 1 });
    wsV2 = { ...wsV1, path: "/repo-v2", version: 2, updatedAt: 2000 };
    insertEvent(seed, "workspace.created", { workspace: wsV1 });
    insertEvent(seed, "thread.created", { thread: { id: "t-1", workspaceId: "w-1" } });
    for (let i = 0; i < 12; i++) insertEvent(seed, "project.renamed", { projectId: "p-1", name: `n${i}` });
    insertEvent(seed, "workspace.updated", { workspace: wsV2 });
    for (let i = 0; i < 5; i++) insertEvent(seed, "project.renamed", { projectId: "p-1", name: `m${i}` });
    insertEvent(seed, "turn.requested", turnPayload("u-after", "t-1"));
    finalCompSeq = insertEvent(seed, "turn.completed", turnCompleted("t-1", "u-after"));
  });
  db.prepare("UPDATE host_meta SET value = ? WHERE key = ?").run(
    JSON.stringify({ cursor: 20, target: finalCompSeq }),
    FILE_EVIDENCE_BACKFILL_META_KEY,
  );
  db.close();

  const db2 = openDatabase(dbPath);
  cleanups.push(() => db2.close());
  for (let step = 1; step <= 4; step++) {
    assert.equal(runFileEvidenceBackfillStep(db2, 5), true);
    assert.equal(readFileEvidenceBackfillCursor(db2)?.cursor, 20);
    assert.equal(scalar<number>(db2, "SELECT count(*) AS n FROM file_turn_evidence"), 0);
  }
  assert.equal(runFileEvidenceBackfillStep(db2, 5), false);
  assert.deepEqual(readFormerWorkspace(db2, "t-1", finalCompSeq), wsV2);
});

test("S3: deterministic timer scheduling (isRestoring, isBusy, backoff, corruption halt, stop)", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  {
    const { db } = setupPendingBackfillDb((seed) => {
      insertEvent(seed, "turn.requested", turnPayload("u-1", "t-1"));
      insertEvent(seed, "turn.requested", turnPayload("u-2", "t-1"));
    });
    db.exec(
      "CREATE TEMP TRIGGER fail_file_turn_once BEFORE INSERT ON file_turn_evidence BEGIN SELECT RAISE(ABORT, 'SQLITE_BUSY'); END;",
    );
    let restoring = true;
    let busy = true;
    let completed = false;
    const logs: string[] = [];
    const stop = startFileEvidenceBackfill(db, (msg) => logs.push(String(msg)), {
      batchSize: 1,
      initialDelayMs: 10,
      chunkDelayMs: 10,
      busyChunkDelayMs: 100,
      restoringRetryDelayMs: 25,
      initialRetryDelayMs: 50,
      maxRetryDelayMs: 200,
      errorLogCooldownMs: 1_000,
      isRestoring: () => restoring,
      isBusy: () => busy,
      onComplete: () => {
        completed = true;
      },
    });
    cleanups.push(() => stop());

    t.mock.timers.tick(35);
    assert.equal(isFileEvidenceReady(db), false);
    assert.equal(logs.length, 0);

    restoring = false;
    t.mock.timers.tick(25);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /retrying/);
    t.mock.timers.tick(50);
    assert.equal(logs.length, 1, "second error within cooldown suppressed");

    db.exec("DROP TRIGGER temp.fail_file_turn_once;");
    t.mock.timers.tick(99);
    assert.equal(scalar<number>(db, "SELECT count(*) AS n FROM file_turn_evidence"), 0);
    t.mock.timers.tick(1);
    assert.equal(scalar<number>(db, "SELECT count(*) AS n FROM file_turn_evidence"), 1);

    t.mock.timers.tick(50);
    assert.equal(completed, false, "isBusy throttles to busyChunkDelayMs");
    busy = false;
    t.mock.timers.tick(50);
    assert.equal(completed, true);
    assert.equal(isFileEvidenceReady(db), true);
  }

  // Corruption (S2 legacyWorkspaceId) halts permanently; stop() cancels pending timers cleanly.
  {
    const { db } = setupPendingBackfillDb((s) => {
      insertEvent(s, "thread.created", { thread: { id: "t-bad", projectId: null, rootThreadId: 99, title: "SECRET" } });
    });
    let attempts = 0;
    let completed = false;
    const logs: string[] = [];
    const stop = startFileEvidenceBackfill(db, (m) => logs.push(String(m)), {
      initialDelayMs: 10,
      initialRetryDelayMs: 20,
      maxRetryDelayMs: 50,
      isRestoring: () => (++attempts, false),
      onComplete: () => {
        completed = true;
      },
    });
    cleanups.push(() => stop());
    t.mock.timers.tick(500);
    assert.deepEqual([attempts, logs.length, completed, isFileEvidenceReady(db)], [1, 1, false, false]);
    assert.match(logs[0]!, /thread\.created.*sequence 1/);
    assert.equal(logs[0]!.includes("SECRET"), false);
  }
  {
    const { db } = setupPendingBackfillDb((s) => {
      insertEvent(s, "turn.requested", turnPayload("u-stop", "t-1"));
    });
    let attempts = 0;
    startFileEvidenceBackfill(db, quiet, { initialDelayMs: 10, isRestoring: () => (++attempts, false) })();
    t.mock.timers.tick(500);
    assert.deepEqual([attempts, isFileEvidenceReady(db)], [0, false]);
  }
});
