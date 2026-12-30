import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { RpcMethods, type Command, type ModelSelection } from "@suco/protocol";
import { createRpcHandlers } from "../api/rpc.ts";
import { Forbidden } from "../api/view.ts";
import { TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT, toolTouchesHandler, touchesReactor } from "../git/touches.ts";
import { FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { EffectWorker } from "../orchestration/effects.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase } from "../storage/db.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS, TEST_MODEL } from "../testing/fixtures.ts";
import { resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import { captureHandler } from "./capture.ts";
import { Checkpoints } from "./checkpoints.ts";

const CODEX: ModelSelection = { ...TEST_MODEL, provider: "codex", model: "gpt" };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of cleanups.splice(0).toReversed()) await done();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

type Edit = { path: string; change: "modify" | "delete" | "add" };
function edit(session: FakeSession, changes: Edit[]) {
  session.emit({
    type: "tool.completed",
    itemId: randomUUID(),
    turnId: session.turnId!,
    tool: { kind: "file_change", changes },
    status: "completed",
    output: "",
  });
}

async function setup(
  options: {
    subfolder?: string;
    nonGit?: boolean;
    onWriting?: () => Promise<void>;
    forkGate?: () => Promise<void>;
  } = {},
) {
  const base = realpathSync(makeTempDir("suco-rb-preview-"));
  const repo = join(base, "Repo");
  const root = options.subfolder ? join(repo, options.subfolder) : repo;
  mkdirSync(root, { recursive: true });
  const write = (rel: string, data: string) => writeFileSync(join(root, rel), data);
  const text = (rel: string) => readFileSync(join(root, rel), "utf8");
  if (!options.nonGit) {
    git(repo, "init", "-q");
    write("a.txt", "original");
    git(repo, "add", ".");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", "commit", "-qm", "init");
  } else {
    write("a.txt", "original");
  }

  const db = openDatabase(":memory:");
  let now = Date.now();
  const orchestrator = new Orchestrator(db, { scratchRoot: base, reactor: touchesReactor, now: () => ++now });
  const run = (command: Command) => orchestrator.dispatch({ commandId: randomUUID(), command });
  const read = orchestrator.readModel;
  const logs: string[] = [];
  const log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
  const claude = new FakeAdapter({ fork: { gate: options.forkGate } });
  const codex = new FakeAdapter({ provider: "codex", fork: { gate: options.forkGate } });
  const providers = new ProviderRegistry([claude, codex], { log: () => {}, quotaIntervalMs: 0 });
  await providers.refresh("claude");
  await providers.refresh("codex");
  const supervisor = new ProcessSupervisor(db, log);
  let gitCalls = 0;
  const rawRun = supervisor.run.bind(supervisor);
  supervisor.run = (req) => {
    if (req.command === "git") gitCalls++;
    return rawRun(req);
  };
  const checkpoints = new Checkpoints({ supervisor, log, environmentId: orchestrator.environmentId });
  let restoreChainCalls = 0;
  const rawRestoreChain = checkpoints.restoreChain.bind(checkpoints);
  checkpoints.restoreChain = (cwd, turnIds) => {
    restoreChainCalls++;
    return rawRestoreChain(cwd, turnIds);
  };
  const sessions = new SessionManager({ orchestrator, providers, log, checkpoints });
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
  const rpc = createRpcHandlers(orchestrator, providers, sessions, {
    checkpoints,
    log,
    restoreHook: async (phase) => {
      if (phase === "writing") await options.onWriting?.();
    },
  });

  run({ type: "project.create", projectId: "p1", name: "p1", path: root });
  run({ type: "thread.create", threadId: "t1", title: "t1", projectId: "p1", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "scratch", title: "scratch", projectId: null, ...THREAD_DEFAULTS });

  const start = async (threadId = "t1", adapter: FakeAdapter = claude, prompt = "go") => {
    run({ type: "thread.sendMessage", threadId, messageId: randomUUID(), text: prompt });
    await sessions.idle();
    const session = adapter.sessions.findLast((s) => s.input.threadId === threadId && s.turnId)!;
    assert.ok(session);
    return session;
  };
  const finish = async (session: FakeSession, waitEffects = true) => {
    const turnId = read.activeTurn(session.input.threadId)!.id;
    session.reply("done");
    await sessions.idle();
    if (waitEffects) await effects.idle();
    return turnId;
  };
  const noChangeTurn = async (threadId = "t1", adapter: FakeAdapter = claude, waitEffects = true) => {
    const session = await start(threadId, adapter);
    return finish(session, waitEffects);
  };
  const editTurn = async (data: string, threadId = "t1", adapter: FakeAdapter = claude, waitEffects = true) => {
    const session = await start(threadId, adapter);
    write("a.txt", data);
    edit(session, [{ path: "a.txt", change: "modify" }]);
    return finish(session, waitEffects);
  };
  const planCount = () => Number((db.prepare("SELECT count(*) AS n FROM restore_plans").get() as { n: number }).n);
  const resetCounters = () => {
    gitCalls = 0;
    restoreChainCalls = 0;
  };

  return {
    base,
    repo,
    root,
    git,
    write,
    text,
    db,
    orchestrator,
    read,
    run,
    logs,
    claude,
    codex,
    supervisor,
    checkpoints,
    sessions,
    effects,
    rpc,
    start,
    finish,
    noChangeTurn,
    editTurn,
    planCount,
    resetCounters,
    get gitCalls() {
      return gitCalls;
    },
    get restoreChainCalls() {
      return restoreChainCalls;
    },
  };
}

const parsePreview = (raw: unknown) => RpcMethods["thread.rollbackPreview"].result.parse(raw);

test("zero-change multi-turn rollback preview skips Git and empty plans across providers and mixed-case subfolder, without changing turn.undoPreview", async () => {
  const h = await setup({ subfolder: "MyProject/SubDir" });
  const first = await h.noChangeTurn("t1", h.claude);
  h.run({ type: "thread.setModel", threadId: "t1", model: CODEX });
  const second = await h.noChangeTurn("t1", h.codex);

  // Confirm capture scopePrefix has exact mixed-case trailing slash (differs from normalized subtreePrefix).
  const capture = h.read.turnCapture(first)!;
  assert.equal(capture.set.scopePrefix, "MyProject/SubDir/");
  assert.equal(capture.set.beforeTree, capture.set.afterTree);
  assert.equal(capture.files.length, 0);

  h.resetCounters();
  const deferredResult = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: first, fileCheck: "defer" }),
  );
  assert.equal("filesPending" in deferredResult, false);
  assert.deepEqual(
    {
      turns: deferredResult.turns,
      messages: deferredResult.messages,
      files: deferredResult.files,
      filesUnavailable: deferredResult.filesUnavailable,
      frozenRestore: deferredResult.frozenRestore,
    },
    { turns: 2, messages: 4, files: null, filesUnavailable: null, frozenRestore: null },
  );
  assert.equal(h.gitCalls, 0);
  assert.equal(h.restoreChainCalls, 0);
  assert.equal(h.planCount(), 0);

  // Full preview (omitted fileCheck) and explicit expectedScope also reuse the zero-change path.
  const fullResult = parsePreview(await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: first }));
  assert.equal("filesPending" in fullResult, false);
  assert.deepEqual(fullResult, deferredResult);
  assert.equal(h.gitCalls, 0);
  assert.equal(h.planCount(), 0);

  const expectedResult = parsePreview(
    await h.rpc["thread.rollbackPreview"]({
      threadId: "t1",
      fromTurnId: first,
      fileCheck: { expectedScope: deferredResult.scope },
    }),
  );
  assert.equal("filesPending" in expectedResult, false);
  assert.deepEqual(expectedResult, deferredResult);
  assert.equal(h.gitCalls, 0);
  assert.equal(h.planCount(), 0);

  // turn.undoPreview must still run full Git safety checks and prepare a plan.
  const undo = await h.rpc["turn.undoPreview"]({ threadId: "t1", turnId: second });
  assert.ok(h.gitCalls > 0);
  assert.equal(h.restoreChainCalls, 1);
  assert.equal(undo.total, 0);
  assert.ok(undo.planId);
});

test("no-project thread defer preview returns final state immediately without filesPending or Git", async () => {
  const h = await setup();
  const turnId = await h.noChangeTurn("scratch");
  h.resetCounters();
  const preview = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "scratch", fromTurnId: turnId, fileCheck: "defer" }),
  );
  assert.equal("filesPending" in preview, false);
  assert.equal(preview.turns, 1);
  assert.equal(preview.messages, 2);
  assert.equal(preview.files, null);
  assert.equal(preview.filesUnavailable, null);
  assert.equal(preview.frozenRestore, null);
  assert.equal(h.gitCalls, 0);
  assert.equal(h.planCount(), 0);
});

test("just-stopped turn with pending endSaved/capture: defer returns filesPending immediately, follow-up settles and skips Git on zero diff", async (t) => {
  const h = await setup();
  await h.effects.stop();
  const endGate = deferred();
  const rawEndSaved = h.sessions.endSaved.bind(h.sessions);
  let endSavedCalls = 0;
  h.sessions.endSaved = async (turnId) => {
    endSavedCalls++;
    await endGate.promise;
    return rawEndSaved(turnId);
  };

  const turnId = await h.noChangeTurn("t1", h.claude, false);
  assert.equal(h.read.capturePending(turnId), true);
  assert.equal(h.read.turnCapture(turnId), undefined);

  h.resetCounters();
  const deferredPreview = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: turnId, fileCheck: "defer" }),
  );
  assert.equal(deferredPreview.filesPending, true);
  assert.equal(deferredPreview.files, null);
  assert.equal(deferredPreview.filesUnavailable, null);
  assert.equal(deferredPreview.frozenRestore, null);
  assert.equal(endSavedCalls, 0, "defer must not wait for endSaved");
  assert.equal(h.gitCalls, 0);

  let settled = false;
  const followUp = h.rpc["thread.rollbackPreview"]({
    threadId: "t1",
    fromTurnId: turnId,
    fileCheck: { expectedScope: deferredPreview.scope },
  }).then((res) => {
    settled = true;
    return parsePreview(res);
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, "follow-up waits for endSaved and capture settlement");

  endGate.resolve();
  h.effects.start();
  const finalPreview = await followUp;
  assert.equal("filesPending" in finalPreview, false);
  assert.equal(finalPreview.scope, deferredPreview.scope);
  assert.equal(finalPreview.files, null);
  assert.equal(finalPreview.filesUnavailable, null);
  assert.equal(finalPreview.frozenRestore, null);
  assert.equal(h.restoreChainCalls, 0, "settled zero-diff capture skips restoreChain/previewFiles");
  assert.equal(h.planCount(), 0, "zero-diff preview creates no empty restore_plans row");

  // Also verify a just-stopped turn WITH a real file edit: a slow endSaved (>1s) must not exhaust the
  // outbox settlement budget, while target capture and remaining touch effects still share one 1s budget.
  const realNow = performance.now.bind(performance);
  let clockOffset = 0;
  t.mock.method(performance, "now", () => realNow() + clockOffset);

  await h.effects.stop();
  const editGate = deferred();
  h.sessions.endSaved = async (id) => {
    await editGate.promise;
    return rawEndSaved(id);
  };
  const editTurnId = await h.editTurn("after-stop", "t1", h.claude, false);
  h.resetCounters();
  const editDefer = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: editTurnId, fileCheck: "defer" }),
  );
  assert.equal(editDefer.filesPending, true);
  assert.equal(h.gitCalls, 0);
  const editFollowUp = h.rpc["thread.rollbackPreview"]({
    threadId: "t1",
    fromTurnId: editTurnId,
    fileCheck: { expectedScope: editDefer.scope },
  });
  await new Promise((r) => setImmediate(r));
  // Simulate >1s spent saving the end checkpoint before outbox settlement even begins.
  clockOffset += 1100;
  editGate.resolve();
  h.effects.start();
  const editFinal = parsePreview(await editFollowUp);
  assert.equal("filesPending" in editFinal, false);
  assert.equal(editFinal.filesUnavailable, null);
  assert.ok(editFinal.files?.planId);
  assert.deepEqual(editFinal.files.files, [{ path: "a.txt", action: "restore" }]);
  assert.equal(h.restoreChainCalls, 1);

  // Target capture wait and subsequent touch-effect wait share the same 1s post-endSaved budget.
  await h.effects.stop();
  h.sessions.endSaved = rawEndSaved;
  h.db
    .prepare("UPDATE outbox SET status = 'pending' WHERE kind IN (?, ?)")
    .run(TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT);
  const rawTouchState = h.read.restoreTouchState.bind(h.read);
  let capturePolls = 0;
  h.read.restoreTouchState = (ids) => {
    capturePolls++;
    if (capturePolls === 1) {
      // Target capture settles after 600ms of the 1s budget; tool touches stay pending for another 500ms.
      clockOffset += 600;
      h.db.prepare("UPDATE outbox SET status = 'done' WHERE kind = ?").run(TURN_TOUCHES_EFFECT);
    } else {
      clockOffset += 500;
    }
    return rawTouchState(ids);
  };
  const sharedBudget = parsePreview(
    await h.rpc["thread.rollbackPreview"]({
      threadId: "t1",
      fromTurnId: editTurnId,
      fileCheck: { expectedScope: editDefer.scope },
    }),
  );
  assert.equal(sharedBudget.files, null);
  assert.equal(sharedBudget.filesUnavailableReason, "restore_unknown");
  assert.ok(capturePolls >= 2, "must have waited on both capture and remaining touch effects under one shared budget");
});

test("ordinary file change: defer returns filesPending with 0 Git/restoreRecords, follow-up reads records once and produces a usable restore plan", async () => {
  const h = await setup({ subfolder: "MyProject" });
  const turnId = await h.editTurn("edited");

  let restoreRecordsCalls = 0;
  const rawRestoreRecords = h.read.restoreRecords.bind(h.read);
  h.read.restoreRecords = (id, opts) => {
    restoreRecordsCalls++;
    return rawRestoreRecords(id, opts);
  };
  let turnCaptureCalls = 0;
  const rawTurnCapture = h.read.turnCapture.bind(h.read);
  h.read.turnCapture = (id) => {
    turnCaptureCalls++;
    return rawTurnCapture(id);
  };

  h.resetCounters();
  const deferredPreview = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: turnId, fileCheck: "defer" }),
  );
  assert.equal(deferredPreview.filesPending, true);
  assert.equal(h.gitCalls, 0);
  assert.equal(restoreRecordsCalls, 0);
  assert.equal(turnCaptureCalls, 0);
  assert.equal(h.planCount(), 0);

  const fullPreview = parsePreview(
    await h.rpc["thread.rollbackPreview"]({
      threadId: "t1",
      fromTurnId: turnId,
      fileCheck: { expectedScope: deferredPreview.scope },
    }),
  );
  assert.equal("filesPending" in fullPreview, false);
  assert.ok(fullPreview.files?.planId);
  assert.deepEqual(fullPreview.files.files, [{ path: "MyProject/a.txt", action: "restore" }]);
  assert.equal(fullPreview.filesUnavailable, null);
  assert.equal(restoreRecordsCalls, 1, "must not duplicate restoreRecords scans");
  assert.equal(turnCaptureCalls, 1, "must not duplicate full turnCapture reads");
  assert.equal(h.restoreChainCalls, 1);

  const rolled = await h.rpc["thread.rollback"]({
    threadId: "t1",
    fromTurnId: turnId,
    scope: fullPreview.scope,
    operationId: randomUUID(),
    planId: fullPreview.files.planId,
  });
  assert.deepEqual(rolled.files, { files: [{ path: "MyProject/a.txt", action: "restore" }], total: 1 });
  assert.equal(h.text("a.txt"), "original");
});

test("expectedScope rejects stale scope before Git and rejects scope change even when async check hits RestoreRefused", async () => {
  const h = await setup();
  const first = await h.editTurn("v1");
  const deferredPreview = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: first, fileCheck: "defer" }),
  );
  assert.equal(deferredPreview.filesPending, true);

  // Scope changes before second request: rejected immediately with 0 Git calls.
  await h.noChangeTurn("t1");
  h.resetCounters();
  await assert.rejects(
    h.rpc["thread.rollbackPreview"]({
      threadId: "t1",
      fromTurnId: first,
      fileCheck: { expectedScope: deferredPreview.scope },
    }),
    (err: unknown) => err instanceof CommandRejected && err.code === "rollback_scope_changed",
  );
  assert.equal(h.gitCalls, 0);

  // Scope changes DURING async preview AND causes RestoreRefused: must reject, never turn into filesUnavailable.
  const latest = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: first, fileCheck: "defer" }),
  );
  await h.effects.stop();
  h.db.prepare("UPDATE outbox SET status = 'pending' WHERE kind = ?").run(TOOL_TOUCHES_EFFECT);
  const waiting = h.rpc["thread.rollbackPreview"]({
    threadId: "t1",
    fromTurnId: first,
    fileCheck: { expectedScope: latest.scope },
  });
  // Attach rejection handler immediately so it never becomes an unhandled rejection while we advance t1.
  const waitingOutcome = waiting.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await new Promise((r) => setImmediate(r));
  // Complete another turn on t1 first, then fail the pending tool touch (triggers RestoreRefused("restore_unknown")).
  await h.noChangeTurn("t1", h.claude, false);
  h.db.prepare("UPDATE outbox SET status = 'failed' WHERE kind = ?").run(TOOL_TOUCHES_EFFECT);
  const settledWaiting = await waitingOutcome;
  assert.equal(settledWaiting.ok, false);
  assert.ok(
    settledWaiting.error instanceof CommandRejected && settledWaiting.error.code === "rollback_scope_changed",
    String(settledWaiting.error),
  );

  // Auth revocation during RestoreRefused must also reject with Forbidden instead of filesUnavailable.
  let revoked = false;
  const currentScope = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: first, fileCheck: "defer" }),
  ).scope;
  const rawEndSaved = h.sessions.endSaved.bind(h.sessions);
  h.sessions.endSaved = async (turnId) => {
    revoked = true;
    return rawEndSaved(turnId);
  };
  await assert.rejects(
    h.rpc["thread.rollbackPreview"](
      { threadId: "t1", fromTurnId: first, fileCheck: { expectedScope: currentScope } },
      {
        connectionId: "test",
        authorize: () => {
          if (revoked) throw new Forbidden("revoked");
        },
      },
    ),
    Forbidden,
  );
});

test("missing, incomplete, gap, cross-version, overlapped, cancelled multi-turn, and non-git fall back to full safety path", async () => {
  // 1. Gap between two zero-change turns
  {
    const h = await setup();
    const t1 = await h.noChangeTurn();
    h.write("a.txt", "external-between");
    await h.noChangeTurn();
    const p1 = parsePreview(
      await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
    );
    assert.equal(p1.filesPending, true);
    const p2 = parsePreview(
      await h.rpc["thread.rollbackPreview"]({
        threadId: "t1",
        fromTurnId: t1,
        fileCheck: { expectedScope: p1.scope },
      }),
    );
    assert.equal(p2.files, null);
    assert.equal(p2.filesUnavailableReason, "restore_external");
  }

  // 2. Multi-turn edit then revert (net zero diff, but non-empty per-turn trees -> must run full path)
  {
    const h = await setup();
    const t1 = await h.editTurn("temp");
    await h.editTurn("original");
    h.resetCounters();
    const p1 = parsePreview(
      await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
    );
    assert.equal(p1.filesPending, true);
    assert.equal(h.gitCalls, 0);
    const p2 = parsePreview(
      await h.rpc["thread.rollbackPreview"]({
        threadId: "t1",
        fromTurnId: t1,
        fileCheck: { expectedScope: p1.scope },
      }),
    );
    assert.equal(h.restoreChainCalls, 1, "cancelled multi-turn edits must still run full safety path");
    assert.ok(p2.files);
    assert.equal(p2.files.total, 0);
  }

  // 3. Missing capture, cross workspace version, and endOverlapped
  {
    const h = await setup();
    const t1 = await h.noChangeTurn();

    // endOverlapped
    const rawOverlap = h.sessions.endOverlapped.bind(h.sessions);
    h.sessions.endOverlapped = (id) => id === t1 || rawOverlap(id);
    const pOverlap = parsePreview(
      await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
    );
    assert.equal(pOverlap.filesPending, true);
    const fOverlap = parsePreview(
      await h.rpc["thread.rollbackPreview"]({
        threadId: "t1",
        fromTurnId: t1,
        fileCheck: { expectedScope: pOverlap.scope },
      }),
    );
    assert.equal(fOverlap.filesUnavailableReason, "restore_snapshot");
    h.sessions.endOverlapped = rawOverlap;

    // Cross workspace version
    const wsId = h.read.thread("t1")!.workspaceId;
    h.db.prepare("UPDATE workspaces SET version = version + 1 WHERE id = ?").run(wsId);
    const pVer = parsePreview(
      await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
    );
    assert.equal(pVer.filesPending, true);
    const fVer = parsePreview(
      await h.rpc["thread.rollbackPreview"]({
        threadId: "t1",
        fromTurnId: t1,
        fileCheck: { expectedScope: pVer.scope },
      }),
    );
    assert.equal(fVer.filesUnavailableReason, "restore_stale");
    h.db.prepare("UPDATE workspaces SET version = version - 1 WHERE id = ?").run(wsId);

    // Failed capture outbox row (even if capture row exists) cannot pass zero-change check.
    h.db
      .prepare("UPDATE outbox SET status = 'failed' WHERE kind = ? AND json_extract(payload, '$.turnId') = ?")
      .run(TURN_TOUCHES_EFFECT, t1);
    const pFailedOutbox = parsePreview(
      await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
    );
    assert.equal(pFailedOutbox.filesPending, true);
    const fFailedOutbox = parsePreview(
      await h.rpc["thread.rollbackPreview"]({
        threadId: "t1",
        fromTurnId: t1,
        fileCheck: { expectedScope: pFailedOutbox.scope },
      }),
    );
    assert.equal(fFailedOutbox.filesUnavailableReason, "restore_unknown");
    h.db
      .prepare("UPDATE outbox SET status = 'done' WHERE kind = ? AND json_extract(payload, '$.turnId') = ?")
      .run(TURN_TOUCHES_EFFECT, t1);

    // Missing capture
    h.db.prepare("DELETE FROM turn_change_sets WHERE turn_id = ?").run(t1);
    const pMiss = parsePreview(
      await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
    );
    assert.equal(pMiss.filesPending, true);
    const fMiss = parsePreview(
      await h.rpc["thread.rollbackPreview"]({
        threadId: "t1",
        fromTurnId: t1,
        fileCheck: { expectedScope: pMiss.scope },
      }),
    );
    assert.equal(fMiss.filesUnavailableReason, "restore_snapshot");
  }

  // 4. Incomplete capture (unowned shell edit during turn)
  {
    const h = await setup();
    const s = await h.start();
    h.write("shell.txt", "unowned");
    const t1 = await h.finish(s);
    assert.equal(h.read.turnCapture(t1)?.set.status, "incomplete");
    const p1 = parsePreview(
      await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
    );
    assert.equal(p1.filesPending, true);
    const p2 = parsePreview(
      await h.rpc["thread.rollbackPreview"]({
        threadId: "t1",
        fromTurnId: t1,
        fileCheck: { expectedScope: p1.scope },
      }),
    );
    assert.equal(p2.filesUnavailableReason, "restore_unknown");
  }

  // 5. Non-git project folder
  {
    const h = await setup({ nonGit: true });
    const t1 = await h.noChangeTurn();
    const p1 = parsePreview(
      await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
    );
    assert.equal(p1.filesPending, true);
    const p2 = parsePreview(
      await h.rpc["thread.rollbackPreview"]({
        threadId: "t1",
        fromTurnId: t1,
        fileCheck: { expectedScope: p1.scope },
      }),
    );
    assert.equal(p2.filesUnavailableReason, "restore_snapshot");
  }
});

test("managed worktree: intact zero-change skips Git, branch switch refuses with restore_stale", async () => {
  const h = await setup();
  const wsId = "wt-1";
  const wtDir = join(h.base, "worktrees", wsId);
  h.git(h.repo, "worktree", "add", "-q", "-b", "suco-wt-1", wtDir);
  const wtReal = realpathSync(wtDir);
  const wtId = resolveCheckout({ environmentId: h.orchestrator.environmentId, path: wtReal, kind: "worktree" });
  const now = Date.now();
  h.db
    .prepare(
      `INSERT INTO workspaces(id, environment_id, project_id, kind, path, version, checkout_id, managed, delivery_state, branch, created_at, updated_at)
       VALUES(?, ?, 'p1', 'worktree', ?, 1, ?, 1, 'active', 'suco-wt-1', ?, ?)`,
    )
    .run(wsId, h.orchestrator.environmentId, wtReal, wtId.checkoutId, now, now);
  // Make git worktree's internal dir name match workspace id as required by assertManagedCheckout.
  // Rename .git/worktrees/<old> -> .git/worktrees/wt-1? Actually `git worktree add .../worktrees/wt-1` already names it `wt-1`!
  h.db.prepare("UPDATE threads SET workspace_id = ? WHERE id = 't1'").run(wsId);

  const t1 = await h.noChangeTurn("t1");
  h.resetCounters();
  const intact = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
  );
  assert.equal("filesPending" in intact, false);
  assert.equal(intact.files, null);
  assert.equal(intact.filesUnavailable, null);
  assert.equal(h.gitCalls, 0);

  // Switch branch on the managed worktree: defer must NOT treat it as zero-change, follow-up refuses with restore_stale.
  h.git(wtReal, "switch", "-q", "-c", "unexpected-branch");
  h.resetCounters();
  const staleDefer = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
  );
  assert.equal(staleDefer.filesPending, true);
  assert.equal(h.gitCalls, 0);

  const staleFull = parsePreview(
    await h.rpc["thread.rollbackPreview"]({
      threadId: "t1",
      fromTurnId: t1,
      fileCheck: { expectedScope: staleDefer.scope },
    }),
  );
  assert.equal(staleFull.files, null);
  assert.equal(staleFull.filesUnavailableReason, "restore_stale");
});

test("frozen workspace (partial and orphaned writing without owner) returns immediately on defer without pending or Git", async () => {
  let breakWrite = false;
  const h = await setup({
    onWriting: async () => {
      if (breakWrite) {
        // Replace target file with directory to force write failure -> partial frozen restore.
        rmSync(join(h.root, "a.txt"));
        mkdirSync(join(h.root, "a.txt"));
      }
    },
  });
  const t1 = await h.editTurn("changed");
  const plan = await h.rpc["turn.undoPreview"]({ threadId: "t1", turnId: t1 });
  breakWrite = true;
  await assert.rejects(
    h.rpc["turn.undo"]({ commandId: randomUUID(), threadId: "t1", turnId: t1, planId: plan.planId }),
  );
  breakWrite = false;

  h.resetCounters();
  const partialDefer = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
  );
  assert.equal("filesPending" in partialDefer, false);
  assert.equal(partialDefer.files, null);
  assert.equal(partialDefer.filesUnavailableReason, "restore_frozen");
  assert.equal(partialDefer.frozenRestore?.status, "partial");
  assert.equal(h.gitCalls, 0);

  // Orphaned writing row (lost live owner): journal.conflict is true while journal.frozen is null.
  h.db.prepare("UPDATE restore_plans SET status = 'writing' WHERE plan_id = ?").run(plan.planId);
  h.resetCounters();
  const orphanDefer = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1, fileCheck: "defer" }),
  );
  assert.equal("filesPending" in orphanDefer, false);
  assert.equal(orphanDefer.files, null);
  assert.equal(orphanDefer.filesUnavailableReason, "restore_frozen");
  assert.equal(orphanDefer.frozenRestore, null);
  assert.equal(h.gitCalls, 0);

  const orphanFull = parsePreview(await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t1 }));
  assert.equal("filesPending" in orphanFull, false);
  assert.equal(orphanFull.files, null);
  assert.equal(orphanFull.filesUnavailableReason, "restore_frozen");
  assert.equal(orphanFull.frozenRestore, null);
  assert.equal(h.gitCalls, 0);
});

test("slow rollback preview and confirm log only safe phase timings (>=150ms) without paths, IDs, or user text", async (t) => {
  let fakeNow = 1000;
  let stepOnFork = false;
  const h = await setup({
    forkGate: async () => {
      if (stepOnFork) fakeNow += 220;
    },
  });
  const secretPrompt = "TOP_SECRET_USER_PROMPT_XYZ";
  const s1 = await h.start("t1", h.claude, secretPrompt);
  await h.finish(s1);
  const s2 = await h.start("t1", h.claude, "second-secret");
  const t2 = await h.finish(s2);

  t.mock.method(performance, "now", () => fakeNow);

  // Fast preview (<150ms) logs nothing.
  h.logs.length = 0;
  const fastPreview = parsePreview(
    await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t2, fileCheck: "defer" }),
  );
  assert.equal(
    h.logs.some((line) => line.includes("slow rollback")),
    false,
  );

  // Slow preview (>=150ms) logs mode/outcome/timings without sensitive data.
  const rawEndSaved = h.sessions.endSaved.bind(h.sessions);
  h.sessions.endSaved = async (turnId) => {
    fakeNow += 180;
    return rawEndSaved(turnId);
  };
  h.logs.length = 0;
  const slowPreview = parsePreview(
    await h.rpc["thread.rollbackPreview"]({
      threadId: "t1",
      fromTurnId: t2,
      fileCheck: { expectedScope: fastPreview.scope },
    }),
  );
  const previewLog = h.logs.find((line) => line.startsWith("slow rollback preview "));
  assert.ok(previewLog, `expected slow preview log, got: ${h.logs.join("\n")}`);
  assert.match(previewLog, /mode=file_check outcome=zero_files totalMs=\d+ filesMs=\d+/);
  for (const forbidden of ["t1", t2, h.root, h.repo, secretPrompt, slowPreview.scope]) {
    assert.equal(previewLog.includes(forbidden), false, `preview log must not contain ${forbidden}`);
  }

  // Slow confirm (>=150ms, without files) logs queue/native/commit phase timings without sensitive data.
  h.logs.length = 0;
  stepOnFork = true;
  const opId = randomUUID();
  await h.rpc["thread.rollback"]({
    threadId: "t1",
    fromTurnId: t2,
    scope: slowPreview.scope,
    operationId: opId,
    planId: null,
  });
  const confirmLog = h.logs.find((line) => line.startsWith("slow rollback confirm "));
  assert.ok(confirmLog, `expected slow confirm log, got: ${h.logs.join("\n")}`);
  assert.match(confirmLog, /outcome=ok withFiles=false totalMs=\d+ queueMs=\d+ nativeMs=\d+ commitMs=\d+/);
  for (const forbidden of ["t1", t2, opId, h.root, h.repo, secretPrompt, slowPreview.scope]) {
    assert.equal(confirmLog.includes(forbidden), false, `confirm log must not contain ${forbidden}`);
  }

  // Slow confirm (>=150ms, with files) logs restoreMs without sensitive data.
  stepOnFork = false;
  h.sessions.endSaved = rawEndSaved;
  const t3 = await h.editTurn("edited-for-log");
  const editPreview = parsePreview(await h.rpc["thread.rollbackPreview"]({ threadId: "t1", fromTurnId: t3 }));
  assert.ok(editPreview.files?.planId);
  h.logs.length = 0;
  stepOnFork = true;
  const opId2 = randomUUID();
  await h.rpc["thread.rollback"]({
    threadId: "t1",
    fromTurnId: t3,
    scope: editPreview.scope,
    operationId: opId2,
    planId: editPreview.files.planId,
  });
  const restoreLog = h.logs.find((line) => line.startsWith("slow rollback confirm "));
  assert.ok(restoreLog, `expected slow restore confirm log, got: ${h.logs.join("\n")}`);
  assert.match(restoreLog, /outcome=ok withFiles=true totalMs=\d+ queueMs=\d+ nativeMs=\d+ restoreMs=\d+/);
  for (const forbidden of [
    "t1",
    t3,
    opId2,
    editPreview.files.planId,
    h.root,
    h.repo,
    secretPrompt,
    editPreview.scope,
  ]) {
    assert.equal(restoreLog.includes(forbidden), false, `restore confirm log must not contain ${forbidden}`);
  }
});
