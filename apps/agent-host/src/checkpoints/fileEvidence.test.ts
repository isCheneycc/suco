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
import { startHost } from "../host.ts";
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
import { newSecret } from "../testing/hostClient.ts";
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

test("startHost completes background file_evidence backfill after upgrading a v56 database", async () => {
  const { dbPath } = createV56DbFile((seed) => {
    insertEvent(seed, "project.renamed", {});
  });
  const host = await startHost({ secret: newSecret(), databasePath: dbPath, portBase: 47860, log: quiet });
  cleanups.push(() => host.close());
  const deadline = Date.now() + 3000;
  while (!isFileEvidenceReady(host.db) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  assert.equal(isFileEvidenceReady(host.db), true);
});

test("M1: no live workspace leak on backfill/provisional rows, and readFormerWorkspace never crosses NULL later turns", () => {
  let compSeq = 0;
  let editSeq = 0;
  let midCompSeq = 0;
  const { db, envId } = setupLegacyV56Db((seed, env) => {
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
  const fresh = openDatabase(":memory:");
  cleanups.push(() => fresh.close());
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
    const { db } = setupLegacyV56Db((seed) => {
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
    const { db } = setupLegacyV56Db((seed) => {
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
      "null item",
      "item.recorded",
      "SECRET_NULL",
      (s) => insertEvent(s, "item.recorded", { item: null, note: "SECRET_NULL" }),
    ],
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
      "file_change missing status & wrong kind",
      "item.recorded",
      "SECRET_FC_NO_STATUS",
      (s) =>
        insertEvent(s, "item.recorded", {
          item: {
            id: "i-bad",
            threadId: "t-1",
            turnId: "u-1",
            kind: "wrong",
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
      "command non-string status & command",
      "item.recorded",
      "SECRET_CMD_STATUS",
      (s) =>
        insertEvent(
          s,
          "item.recorded",
          badItem({ kind: "tool_call", status: 42, tool: { kind: "command", command: 42, cwd: "SECRET_CMD_STATUS" } }),
        ),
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
    const { db } = setupLegacyV56Db((seed, envId) => {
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
  }
});

test("M3 & S1: unified multi-effect validation across backfill, reads, real-time settlement, and out-of-order capture version retention", () => {
  // M3 backfill: failed+done & pending+done (tool and turn) remain unsettled even after deleting outbox rows.
  {
    let toolFdSeq = 0;
    let toolPdSeq = 0;
    let toolPendId = 0;
    let turnFdSeq = 0;
    let turnPdSeq = 0;
    let turnPendId = 0;
    const { db } = setupLegacyV56Db((seed, envId) => {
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
  }

  for (const kind of ["turn-bad-done+pending", "tool-wrong-itemId+pending"] as const) {
    const { db } = setupLegacyV56Db((seed) => {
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
    assert.throws(() => runFileEvidenceBackfillStep(db, 10), FileEvidenceBackfillCorruptionError, kind);
    assert.equal(isFileEvidenceReady(db), false, kind);
  }

  const fresh = openDatabase(":memory:");
  cleanups.push(() => fresh.close());
  const envId = environmentId(fresh);
  seedLiveProject(fresh, makeWorkspace(envId), ["t-1"]);
  const insTurnEv = fresh.prepare(
    "INSERT INTO file_turn_evidence(turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version, capture_settled, settled_capture_version) VALUES (?, 't-1', ?, ?, 'w-1', 1, ?, ?)",
  );

  // M3 read parity: wrong turnId sibling blocks readTurnCaptureSummaryFromEvidence & readRestoreRecords.
  insTurnEv.run("u-sum", 1, 2, 1, 100);
  seedLiveTurnCapture(fresh, envId, "t-1", "u-sum", 100);
  insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId: "u-sum", capture: true }, 2, "done");
  const badTurnSib = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId: "other-turn", capture: true }, 2, "done");
  assert.equal(readTurnCaptureSummaryFromEvidence(fresh, "u-sum")?.effectDone, false);
  assert.equal(readRestoreRecords(fresh, "u-sum")[0]?.settled, false);
  fresh.prepare("DELETE FROM outbox WHERE id = ?").run(badTurnSib);
  assert.equal(readTurnCaptureSummaryFromEvidence(fresh, "u-sum")?.effectDone, true);

  // M3 toolTouches wrong itemId blocks readRestoreRecords & real-time markFileEffectSettled.
  fresh
    .prepare(
      "INSERT INTO file_activity_evidence(sequence, kind, thread_id, turn_id, item_id, detail_json) VALUES (3, 'file_change', 't-1', 'u-sum', 'it-ok', '{\"tool\":{\"kind\":\"file_change\",\"changes\":[]}}')",
    )
    .run();
  const goodTool = insertOutbox(fresh, TOOL_TOUCHES_EFFECT, { itemId: "it-ok" }, 3, "done");
  const badTool = insertOutbox(fresh, TOOL_TOUCHES_EFFECT, { itemId: "it-wrong" }, 3, "done");
  linkFileEffect(fresh, goodTool, TOOL_TOUCHES_EFFECT, { itemId: "it-ok" }, 3);
  settleEffect(fresh, goodTool, TOOL_TOUCHES_EFFECT, { itemId: "it-ok" }, 3);
  assert.equal(scalar<number>(fresh, "SELECT settled FROM file_activity_evidence WHERE sequence = 3"), 0);
  const toolRec = readRestoreRecords(fresh, "u-sum").find((r) => r.sequence === 3);
  assert.deepEqual([toolRec?.settled, toolRec?.pendingId], [false, null]);
  fresh.prepare("DELETE FROM outbox WHERE id = ?").run(badTool);

  // S1: older pending eff21 finishing AFTER newer done eff22 (capture: true) retains settled_capture_version = eff22 after pruning.
  insTurnEv.run("u-s1", 10, 11, 0, null);
  const eff21 = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: false }, 11, "pending");
  const eff22 = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: true }, 11, "pending");
  linkFileEffect(fresh, eff21, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: false }, 11);
  linkFileEffect(fresh, eff22, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: true }, 11);
  seedLiveTurnCapture(fresh, envId, "t-1", "u-s1", eff22);

  fresh.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(eff22);
  settleEffect(fresh, eff22, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: true }, 11);
  assert.equal(readTurnCaptureSummaryFromEvidence(fresh, "u-s1")?.effectDone, false);
  pruneOutboxStep(fresh, { retainDoneMs: 0, now: 10_000 });
  assert.ok(fresh.prepare("SELECT 1 FROM outbox WHERE id = ?").get(eff22), "eff22 protected while eff21 pending");

  fresh.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(eff21);
  settleEffect(fresh, eff21, TURN_TOUCHES_EFFECT, { turnId: "u-s1", capture: false }, 11);
  assert.deepEqual(
    [
      scalar(fresh, "SELECT capture_settled FROM file_turn_evidence WHERE turn_id = 'u-s1'"),
      scalar(fresh, "SELECT settled_capture_version FROM file_turn_evidence WHERE turn_id = 'u-s1'"),
    ],
    [1, eff22],
  );

  pruneOutboxStep(fresh, { retainDoneMs: 0, now: 10_000 });
  assert.equal(fresh.prepare("SELECT 1 FROM outbox WHERE id IN (?, ?)").get(eff21, eff22), undefined);
  assert.equal(readTurnCaptureSummaryFromEvidence(fresh, "u-s1")?.effectDone, true);
  assert.equal(readRestoreRecords(fresh, "u-s1")[0]?.settled, true);

  // Missing unsettled bound effect never settles; markFileEffectFailed clears settlement.
  insTurnEv.run("u-miss", 20, 21, 0, null);
  const oldMiss = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21, "done");
  const newMiss = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21, "pending");
  linkFileEffect(fresh, oldMiss, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21);
  linkFileEffect(fresh, newMiss, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21);
  fresh.prepare("DELETE FROM outbox WHERE id = ?").run(newMiss);
  settleEffect(fresh, oldMiss, TURN_TOUCHES_EFFECT, { turnId: "u-miss", capture: true }, 21);
  assert.equal(readRestoreRecords(fresh, "u-miss")[0]?.settled, false);

  markFileEffectFailed(fresh, {
    id: eff22,
    kind: TURN_TOUCHES_EFFECT,
    payload: JSON.stringify({ turnId: "u-s1", capture: true }),
    source_sequence: 11,
  });
  assert.equal(readTurnCaptureSummaryFromEvidence(fresh, "u-s1")?.effectDone, false);

  // M2 Counterexample A: same turnId across different source_sequence / NULL source stays consistent across settlement, reads & pruning.
  for (const [turnId, pendSeq] of [
    ["u-xseq", 32],
    ["u-xnull", null],
  ] as const) {
    const startSeq = turnId === "u-xseq" ? 30 : 40;
    const endSeq = startSeq + 1;
    insTurnEv.run(turnId, startSeq, endSeq, 0, null);
    const oldPend = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId, capture: false }, pendSeq, "pending");
    const newCap = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId, capture: true }, endSeq, "done");
    linkFileEffect(fresh, oldPend, TURN_TOUCHES_EFFECT, { turnId, capture: false }, endSeq);
    linkFileEffect(fresh, newCap, TURN_TOUCHES_EFFECT, { turnId, capture: true }, endSeq);
    seedLiveTurnCapture(fresh, envId, "t-1", turnId, newCap);

    settleEffect(fresh, newCap, TURN_TOUCHES_EFFECT, { turnId, capture: true }, endSeq);
    assert.equal(readTurnCaptureSummaryFromEvidence(fresh, turnId)?.effectDone, false, turnId);
    assert.deepEqual(
      readRestoreRecords(fresh, turnId)
        .filter((r) => r.sequence === endSeq)
        .map((r) => [r.settled, r.pendingId]),
      [[false, oldPend]],
      turnId,
    );
    pruneOutboxStep(fresh, { retainDoneMs: 0, now: 10_000 });
    assert.ok(
      fresh.prepare("SELECT 1 FROM outbox WHERE id = ?").get(newCap),
      `${turnId} capture kept while old pending`,
    );

    fresh.prepare("UPDATE outbox SET status = 'done' WHERE id = ?").run(oldPend);
    settleEffect(fresh, oldPend, TURN_TOUCHES_EFFECT, { turnId, capture: false }, pendSeq);
    assert.equal(readTurnCaptureSummaryFromEvidence(fresh, turnId)?.effectDone, true, turnId);
    pruneOutboxStep(fresh, { retainDoneMs: 0, now: 10_000 });
    assert.equal(readTurnCaptureSummaryFromEvidence(fresh, turnId)?.effectDone, true, `${turnId} survives prune`);
  }

  // M2 Counterexample B: same itemId across two item.recorded sequences (done + failed/pending) rejects both in backfill & reads.
  for (const secondStatus of ["failed", "pending"] as const) {
    let seqA = 0;
    let seqB = 0;
    const { db } = setupLegacyV56Db((seed) => {
      insertEvent(seed, "turn.requested", turnPayload("u-root", "t-1"));
      seqA = insertEvent(seed, "item.recorded", fileChangeItem("it-dup", "t-1", "u-root", "a.ts"));
      seqB = insertEvent(seed, "item.recorded", fileChangeItem("it-dup", "t-1", "u-root", "b.ts"));
      insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-dup" }, seqA, "done");
      insertOutbox(seed, TOOL_TOUCHES_EFFECT, { itemId: "it-dup" }, seqB, secondStatus);
    });
    drainBackfill(db);
    const recs = new Map(readRestoreRecords(db, "u-root").map((r) => [r.sequence, r.settled]));
    assert.deepEqual([recs.get(seqA), recs.get(seqB)], [false, false], secondStatus);
    pruneOutboxStep(db, { retainDoneMs: 0, now: 10_000 });
    assert.equal(scalar<number>(db, "SELECT count(*) AS n FROM outbox"), 2, `${secondStatus} keeps done sibling`);
  }

  // M3: strict SQL JSON type equality (numeric/boolean ID != string "1", capture: 1 != true) & malformed bound JSON never throws.
  {
    insTurnEv.run("1", 50, 51, 0, null);
    const okCap = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId: "1", capture: true }, 51, "done");
    const numId = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId: 1, capture: true }, 51, "done");
    seedLiveTurnCapture(fresh, envId, "t-1", "1", okCap);
    settleEffect(fresh, okCap, TURN_TOUCHES_EFFECT, { turnId: "1", capture: true }, 51);
    assert.equal(readTurnCaptureSummaryFromEvidence(fresh, "1")?.effectDone, false);
    assert.equal(readRestoreRecords(fresh, "1").find((r) => r.sequence === 51)?.settled, false);
    fresh.prepare("DELETE FROM outbox WHERE id = ?").run(numId);

    const numCap = insertOutbox(fresh, TURN_TOUCHES_EFFECT, { turnId: "1", capture: 1 }, 51, "done");
    fresh.prepare("UPDATE turn_change_sets SET capture_version = ? WHERE turn_id = '1'").run(numCap);
    assert.equal(readTurnCaptureSummaryFromEvidence(fresh, "1")?.effectDone, false);
    fresh.prepare("DELETE FROM outbox WHERE id IN (?, ?)").run(okCap, numCap);

    const malformed = (
      fresh
        .prepare(
          "INSERT INTO outbox(kind, payload, source_sequence, status, attempts, available_at, created_at, updated_at) VALUES (?, '{', 51, 'done', 1, 1000, 1000, 1000) RETURNING id",
        )
        .get(TURN_TOUCHES_EFFECT) as { id: number }
    ).id;
    fresh
      .prepare("UPDATE file_turn_evidence SET capture_effect_id = ?, capture_settled = 0 WHERE turn_id = '1'")
      .run(malformed);
    assert.equal(readRestoreRecords(fresh, "1").find((r) => r.sequence === 51)?.settled, false);
    fresh.prepare("DELETE FROM outbox WHERE id = ?").run(malformed);
  }

  // S1: legacy pre-backfill ReadModel rejects multi-effect corruption (done + wrong turnId / done + failed) identically.
  {
    const { db } = setupLegacyV56Db((seed, sEnvId) => {
      insertEvent(seed, "turn.requested", turnPayload("u-leg", "t-1"));
      const compSeq = insertEvent(seed, "turn.completed", turnCompleted("t-1", "u-leg"));
      const okEff = insertOutbox(seed, TURN_TOUCHES_EFFECT, { turnId: "u-leg", capture: true }, compSeq, "done");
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
});

test("cold-cache bounded catch-up and S3 deterministic timer scheduling (isRestoring, isBusy, backoff, corruption halt, stop)", (t) => {
  {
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
  }

  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });

  {
    const { db } = setupLegacyV56Db((seed) => {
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
    const { db } = setupLegacyV56Db((s) => {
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
    const { db } = setupLegacyV56Db((s) => {
      insertEvent(s, "turn.requested", turnPayload("u-stop", "t-1"));
    });
    let attempts = 0;
    startFileEvidenceBackfill(db, quiet, { initialDelayMs: 10, isRestoring: () => (++attempts, false) })();
    t.mock.timers.tick(500);
    assert.deepEqual([attempts, isFileEvidenceReady(db)], [0, false]);
  }
});
