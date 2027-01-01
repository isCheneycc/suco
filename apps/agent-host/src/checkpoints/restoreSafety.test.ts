import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  statSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  renameSync,
  cpSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { TASK_CHANGES_MAX_BYTES, FILE_CONFLICT_WINDOW_MS, type Command } from "@suco/protocol";
import { makeTempDir } from "../temp.ts";
import { createRpcHandlers, InvalidRequest } from "../api/rpc.ts";
import { touchesReactor, TOOL_TOUCHES_EFFECT, toolTouchesHandler, TURN_TOUCHES_EFFECT } from "../git/touches.ts";
import { FakeAdapter, type FakeSession } from "../harnesses/fake/adapter.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { EffectWorker } from "../orchestration/effects.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { project } from "../orchestration/projector.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { SessionManager } from "../sessions/manager.ts";
import { openDatabase, transaction } from "../storage/db.ts";
import { GitChangesReader } from "../git/changes.ts";
import { confirmCurrent, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { ViewAuthorizer } from "../api/view.ts";
import { captureHandler } from "./capture.ts";
import { inspect } from "./restoreFiles.ts";
import { fileKeys, resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import { Checkpoints, endCheckpoint } from "./checkpoints.ts";
import { requireCompleteList, RestoreRefused } from "./restoreSafety.ts";

const log = () => {};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const done of cleanups.splice(0)) await done();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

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

async function setup(onWriting?: () => Promise<void>) {
  const base = realpathSync(makeTempDir("suco-restore-"));
  const repo = join(base, "repo");
  const root = join(repo, "project");
  mkdirSync(join(root, "sub"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const write = (path: string, data: string) => writeFileSync(join(root, path), data);
  const text = (path: string) => readFileSync(join(root, path), "utf8");
  git("init", "-q");
  write("sub/a", "original");
  write("delete", "keep");
  write("../outside", "out");
  write(".gitignore", "*.log\n");
  git("add", ".");
  const db = openDatabase(":memory:");
  let now = Date.now();
  const orchestrator = new Orchestrator(db, { scratchRoot: base, reactor: touchesReactor, now: () => ++now });
  const run = (command: Command) => orchestrator.dispatch({ commandId: randomUUID(), command });
  const read = orchestrator.readModel;
  const adapter = new FakeAdapter({ fork: {} });
  const providers = new ProviderRegistry([adapter], { log, quotaIntervalMs: 0 });
  await providers.refresh("claude");
  const supervisor = new ProcessSupervisor(db, log);
  const checkpoints = new Checkpoints({ supervisor, log });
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
      if (phase === "writing") await onWriting?.();
    },
    changes: new GitChangesReader({ supervisor }),
  });
  for (const [id, path] of [
    ["p", root],
    ["nested", join(root, "sub")],
  ] as const) {
    run({ type: "project.create", projectId: id, name: id, path });
  }
  for (const id of ["a", "b", "nested"]) {
    run({ type: "thread.create", threadId: id, title: id, projectId: id === "nested" ? id : "p", ...THREAD_DEFAULTS });
  }
  const send = (threadId: string) => run({ type: "thread.sendMessage", threadId, messageId: randomUUID(), text: "go" });
  const start = async (id = "a") => {
    send(id);
    await sessions.idle();
    const session = adapter.sessions.findLast((s) => s.input.threadId === id && s.turnId)!;
    assert.ok(session);
    return session;
  };
  const finish = async (session: FakeSession) => {
    const turnId = read.activeTurn(session.input.threadId)!.id;
    session.reply("done");
    await sessions.idle();
    await effects.idle();
    return turnId;
  };
  const change = async (data = "changed", id = "a") => {
    const session = await start(id);
    write("sub/a", data);
    edit(session, [{ path: id === "nested" ? "a" : "sub/a", change: "modify" }]);
    return finish(session);
  };
  const preview = (fromTurnId: string) => rpc["thread.rollbackPreview"]({ threadId: "a", fromTurnId });
  const undo = (turnId: string, planId: string) =>
    rpc["turn.undo"]({ commandId: randomUUID(), threadId: "a", turnId, planId });
  const undoPreview = (turnId: string) => rpc["turn.undoPreview"]({ threadId: "a", turnId });
  const rollback = (fromTurnId: string, scope: string, planId: string | null) =>
    rpc["thread.rollback"]({ threadId: "a", fromTurnId, scope, planId, operationId: randomUUID() });
  return {
    rpc,
    root,
    write,
    text,
    git,
    db,
    orchestrator,
    run,
    read,
    adapter,
    supervisor,
    sessions,
    effects,
    checkpoints,
    send,
    start,
    finish,
    change,
    preview,
    undo,
    undoPreview,
    rollback,
    advance: (hours = 1) => {
      now += hours * 60 * 60 * 1000;
    },
  };
}

const refused = (reason: string) => (error: unknown) => error instanceof InvalidRequest && error.reason === reason;

test("undo restores all three actions in the project subtree, preserving the index, ignored and sibling files", async () => {
  const h = await setup();
  const staged = h.git("ls-files", "-s");
  const s = await h.start();
  h.write("sub/a", "new");
  h.write("add", "new");
  h.write("keep.log", "ignored");
  h.write("../outside", "other");
  rmSync(join(h.root, "delete"));
  edit(s, [
    { path: join(h.root, "sub/a"), change: "modify" },
    { path: "delete", change: "delete" },
    { path: "add", change: "add" },
  ]);
  const id = await h.finish(s);
  const plan = await h.undoPreview(id);
  assert.deepEqual(plan.files, [
    { path: "project/add", action: "remove" },
    { path: "project/delete", action: "restore" },
    { path: "project/sub/a", action: "restore" },
  ]);
  await h.undo(id, plan.planId);
  assert.equal(h.text("sub/a"), "original");
  assert.equal(h.text("delete"), "keep");
  assert.equal(existsSync(join(h.root, "add")), false);
  assert.equal(h.text("keep.log"), "ignored");
  assert.equal(h.text("../outside"), "other");
  assert.equal(h.git("ls-files", "-s"), staged);
  assert.ok(h.read.turn(id)?.undoneAt);
  await assert.rejects(h.undoPreview(id), /already undone/);
});

test("the same file may have a completed tool in each of several continuous turns", async () => {
  const h = await setup();
  const id = await h.change();
  await h.change("second");
  h.write("../outside", "outside the project");
  h.git("add", "outside");
  await assert.rejects(h.undoPreview(id), /latest turn/);
  const plan = await h.preview(id);
  assert.equal(plan.turns, 2);
  assert.equal(plan.files?.total, 1);
  await h.rollback(id, plan.scope, plan.files!.planId);
  assert.equal(h.text("sub/a"), "original");
  assert.equal(h.text("../outside"), "outside the project");
  assert.equal(h.read.turnsFrom("a").length, 0);
});

for (const id of ["b", "nested"]) {
  test(`an active ${id} prevents restoration, not conversation-only rollback`, async () => {
    const h = await setup();
    const first = await h.change();
    const plan = await h.preview(first);
    h.send(id);
    assert.equal(h.read.activeTurn(id)?.status, "pending");
    await assert.rejects(h.undoPreview(first), refused("restore_busy"));
    await h.sessions.idle();
    assert.equal(h.read.activeTurn(id)?.status, "running");
    const busy = await h.preview(first);
    assert.equal(busy.filesUnavailableReason, "restore_busy");
    assert.equal(busy.files, null);
    await assert.rejects(h.rollback(first, plan.scope, plan.files!.planId), refused("restore_busy"));
    await h.rollback(first, busy.scope, null);
    assert.equal(h.text("sub/a"), "changed");
  });
}

test("a nested turn waits through the first write and commit, then checkpoints the restored files", async () => {
  const entered = deferred();
  const release = deferred();
  const h = await setup(async () => {
    entered.resolve();
    await release.promise;
  });
  const id = await h.change();
  const plan = await h.undoPreview(id);
  const pending = h.undo(id, plan.planId);
  await entered.promise;
  h.send("nested");
  await new Promise((r) => setImmediate(r));
  assert.equal(h.adapter.sessions.length, 1);
  assert.equal(h.read.activeTurn("nested")?.status, "pending");
  release.resolve();
  await pending;
  await h.sessions.idle();
  const started = h.read.activeTurn("nested")!;
  assert.equal(started.status, "running");
  assert.ok(h.read.turn(id)?.undoneAt);
  assert.deepEqual(await h.checkpoints.changedPaths(join(h.root, "sub"), started.id), []);
});

for (const peer of ["b", "nested", "child"]) {
  test(`a ${peer} tool touching identical bytes after an hour invalidates the old plan`, async () => {
    const h = await setup();
    const id = await h.change();
    const plan = await h.preview(id);
    h.advance();
    if (peer === "child") {
      const thread = {
        ...h.read.thread("a")!,
        id: "child",
        parentThreadId: "a",
        depth: 1,
        origin: "delegation" as const,
      };
      transaction(h.db, () =>
        project(h.db, h.orchestrator.events.append({ type: "thread.created", payload: { thread } }, Date.now(), null)),
      );
    }
    await h.change("changed", peer);
    assert.equal((await h.preview(id)).filesUnavailableReason, "restore_conflict");
    await assert.rejects(h.undoPreview(id), refused("restore_conflict"));
    await assert.rejects(h.rollback(id, plan.scope, plan.files!.planId), refused("restore_conflict"));
    assert.equal(h.text("sub/a"), "changed");
    assert.equal(h.read.turn(id)?.undoneAt, null);
  });
}

test("a parallel peer touch during the target turn counts even before the target's own tool", async () => {
  const h = await setup();
  const s = await h.start();
  await h.change("first", "b");
  h.write("sub/a", "last");
  edit(s, [{ path: "sub/a", change: "modify" }]);
  const id = await h.finish(s);
  await assert.rejects(h.undoPreview(id), refused("restore_conflict"));
});

test("an unowned shell edit or addition blocks even the owned files, including a change undone by a later turn", async () => {
  const h = await setup();
  const s = await h.start();
  h.write("sub/a", "owned");
  edit(s, [{ path: "sub/a", change: "modify" }]);
  h.write("shell", "mine");
  h.write("delete", "manual");
  const id = await h.finish(s);
  await assert.rejects(h.undoPreview(id), refused("restore_unknown"));
  await assert.rejects(h.undo(id, "forged"), refused("restore_stale"));
  const s2 = await h.start();
  rmSync(join(h.root, "shell"));
  h.write("delete", "keep");
  edit(s2, [
    { path: "shell", change: "delete" },
    { path: "delete", change: "modify" },
  ]);
  await h.finish(s2);
  const preview = await h.preview(id);
  assert.equal(preview.filesUnavailableReason, "restore_unknown");
  assert.equal(preview.files, null);
  await assert.rejects(h.rollback(id, preview.scope, "forged"), refused("restore_stale"));
  assert.equal(h.text("sub/a"), "owned");
  await h.rollback(id, preview.scope, null);
  assert.equal(h.text("sub/a"), "owned");
});

test("a gap between turns, a missing end or an overlapping end blocks the full chain", async () => {
  const h = await setup();
  const first = await h.change();
  h.write("sub/a", "between");
  const second = await h.change("second");
  assert.equal((await h.preview(first)).filesUnavailableReason, "restore_external");
  h.sessions.endOverlapped = (id) => id === second;
  assert.equal((await h.preview(first)).filesUnavailableReason, "restore_snapshot");
  h.sessions.endOverlapped = () => false;
  await h.checkpoints.drop(h.root, endCheckpoint(first));
  assert.equal((await h.preview(first)).filesUnavailableReason, "restore_snapshot");
});

test("both first previews wait for queued tool and turn touches and include all eight files", async () => {
  const h = await setup();
  await h.effects.stop();
  const session = await h.start();
  const edits = Array.from({ length: 8 }, (_, i) => ({ path: `edit-${i}.txt`, change: "add" as const }));
  for (const { path } of edits) h.write(path, "new");
  edit(session, edits);
  const id = await h.finish(session);
  assert.equal(h.read.turn(id)?.status, "completed");
  assert.deepEqual(
    h.db
      .prepare("SELECT kind FROM outbox WHERE status = 'pending' ORDER BY id")
      .all()
      .map((row) => row.kind),
    [TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT],
  );

  // Let both handlers inspect pending evidence before the real worker can commit either row.
  const previews = Promise.allSettled([h.preview(id), h.undoPreview(id)]);
  await new Promise((resolve) => setImmediate(resolve));
  h.effects.start();
  const [rollback, undo] = await previews;
  assert.equal(rollback.status, "fulfilled");
  assert.equal(undo.status, "fulfilled");
  const files = edits.map(({ path }) => ({ path: `project/${path}`, action: "remove" }));
  assert.deepEqual(rollback.value.files?.files, files);
  assert.deepEqual(undo.value.files, files);
  assert.ok(rollback.value.files?.planId && undo.value.planId);
  assert.equal(rollback.value.filesUnavailable, null);
});

test("a pending turn touch with no progress times out for both previews and execution", { timeout: 5000 }, async () => {
  const h = await setup();
  const id = await h.change();
  const plan = await h.undoPreview(id);
  await h.effects.stop();
  h.db
    .prepare("UPDATE outbox SET status = 'pending', available_at = ? WHERE kind = ?")
    .run(Date.now() + 60000, TURN_TOUCHES_EFFECT);
  const [preview] = await Promise.all([
    h.preview(id),
    assert.rejects(h.undoPreview(id), refused("restore_unknown")),
    assert.rejects(h.undo(id, plan.planId), refused("restore_unknown")),
  ]);
  assert.equal(preview.files, null);
  assert.equal(preview.filesUnavailableReason, "restore_unknown");
  assert.equal(h.read.turn(id)?.undoneAt, null);
  assert.equal(h.text("sub/a"), "changed");
});

test("pending, failed and missing outbox evidence never counts as settled", async () => {
  const h = await setup();
  const id = await h.change();
  const plan = await h.preview(id);
  await h.effects.stop();
  const update = h.db.prepare("UPDATE outbox SET status = ? WHERE kind = 'files.toolTouches'");
  update.run("pending");
  const preview = h.preview(id);
  await new Promise((resolve) => setImmediate(resolve));
  update.run("failed");
  assert.equal((await preview).filesUnavailableReason, "restore_unknown");
  await assert.rejects(h.undoPreview(id), refused("restore_unknown"));
  await assert.rejects(h.rollback(id, plan.scope, plan.files!.planId), refused("restore_unknown"));
  assert.equal(h.text("sub/a"), "changed");
  assert.equal(h.read.turnsFrom("a").length, 1);
  // Under ADR-3, a settled `files.toolTouches` effect persists settlement in `file_activity_evidence.settled`,
  // allowing `done` outbox rows to be pruned; an unsettled effect with a missing outbox row must still be refused.
  h.db.prepare("DELETE FROM outbox WHERE kind = 'files.toolTouches'").run();
  h.db.prepare("UPDATE file_activity_evidence SET settled = 0 WHERE kind = 'file_change'").run();
  await assert.rejects(h.undoPreview(id), refused("restore_unknown"));
});

test("mode alone invalidates both plans, even without another reported touch", async () => {
  const h = await setup();
  const id = await h.change();
  const plan = await h.preview(id);
  const undo = await h.undoPreview(id);
  chmodSync(join(h.root, "sub/a"), 0o755);
  assert.equal((await h.preview(id)).filesUnavailableReason, "restore_external");
  await assert.rejects(h.undo(id, undo.planId), refused("restore_stale"));
  await assert.rejects(h.rollback(id, plan.scope, plan.files!.planId), refused("restore_stale"));
  assert.equal(h.text("sub/a"), "changed");
  assert.equal(h.read.turn(id)?.undoneAt, null);
});

test("a write while the Provider copies its conversation prevents restoring files", async () => {
  const h = await setup();
  await h.change("keep");
  const id = await h.change();
  const plan = await h.preview(id);
  h.adapter.options.fork!.gate = async () => {
    h.write("sub/a", "during fork");
  };
  await assert.rejects(h.rollback(id, plan.scope, plan.files!.planId), refused("restore_stale"));
  assert.equal(h.text("sub/a"), "during fork");
  assert.equal(h.read.turnsFrom("a").length, 2);
});

for (const operation of ["undo", "rollback"]) {
  test(`a concurrent write after checkout-index aborts ${operation} before the first mutation`, async () => {
    const h = await setup();
    const id = await h.change();
    const plan = await h.preview(id);
    const undo = await h.undoPreview(id);
    const run = h.supervisor.run.bind(h.supervisor);
    h.supervisor.run = async (request) => {
      const result = await run(request);
      if (request.label === "git checkout-index") h.write("sub/a", "late");
      return result;
    };
    await assert.rejects(
      operation === "undo" ? h.undo(id, undo.planId) : h.rollback(id, plan.scope, plan.files!.planId),
      refused("restore_stale"),
    );
    assert.equal(h.text("sub/a"), "late");
    assert.equal(h.read.turn(id)?.undoneAt, null);
    assert.equal(h.db.prepare("SELECT count(*) AS n FROM restore_plans WHERE status='writing'").get()?.n, 0);
  });
}

test("6 and 1000 fully attributed paths are returned uncut, 1001 cannot be confirmed", async () => {
  const h = await setup();
  for (const n of [6, 1000, 1001]) {
    const s = await h.start();
    const changes = Array.from({ length: n }, (_, i) => ({ path: `file-${n}-${i}`, change: "add" as const }));
    for (const { path } of changes) h.write(path, "new");
    for (let i = 0; i < n; i += 250) edit(s, changes.slice(i, i + 250));
    const id = await h.finish(s);
    const plan = await h.preview(id);
    if (n <= 1000) {
      assert.equal(plan.files?.files.length, n);
      assert.equal((await h.undoPreview(id)).total, n);
    } else {
      assert.equal(plan.files, null);
      assert.equal(plan.filesUnavailableReason, "restore_limit");
      await assert.rejects(h.undo(id, "fake"), refused("restore_stale"));
      await assert.rejects(h.rollback(id, plan.scope, "fake"), refused("restore_stale"));
      assert.equal(h.text("file-1001-1000"), "new");
    }
  }
});

test("the byte limit counts JSON escaping as well as the number of paths", () => {
  const changes = Array.from({ length: 1000 }, () => ({ path: "\u0001".repeat(1500), action: "restore" as const }));
  assert.throws(
    () => requireCompleteList(changes),
    (e: unknown) => e instanceof RestoreRefused && e.reason === "restore_limit",
  );
});

test("a dismissed side chat's completed tool still blocks restoration without a file_touches projection", async () => {
  const h = await setup();
  const id = await h.change();
  const { sideThreadId } = await h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: "a" });
  await h.change("changed", sideThreadId);
  assert.equal(h.read.fileTouch(sideThreadId, "sub/a"), undefined);
  h.run({
    type: "side.destroy",
    threadId: sideThreadId,
    ...(await h.rpc["thread.side.preview"]({ threadId: sideThreadId })),
  });
  assert.equal(h.read.thread(sideThreadId), undefined);
  await assert.rejects(h.undoPreview(id), refused("restore_conflict"));
});

test("an end ref lost after preview invalidates both commands without committing", async () => {
  const h = await setup();
  const id = await h.change();
  const plan = await h.preview(id);
  const undo = await h.undoPreview(id);
  await h.checkpoints.drop(h.root, endCheckpoint(id));
  await assert.rejects(h.undo(id, undo.planId), refused("restore_snapshot"));
  await assert.rejects(h.rollback(id, plan.scope, plan.files!.planId), refused("restore_snapshot"));
  assert.equal(h.text("sub/a"), "changed");
  assert.equal(h.read.turn(id)?.undoneAt, null);
});

test("a peer's failed touch effect is not a clean bill of health", async () => {
  const h = await setup();
  const id = await h.change();
  await h.finish(await h.start("b"));
  await h.effects.stop();
  h.db.prepare("UPDATE outbox SET status = 'failed' WHERE id = (SELECT max(id) FROM outbox)").run();
  await assert.rejects(h.undoPreview(id), refused("restore_unknown"));
});

test("a response larger than one frame has no preview plan and cannot execute", async () => {
  const h = await setup();
  const id = await h.change();
  const chain = h.checkpoints.restoreChain.bind(h.checkpoints);
  h.checkpoints.restoreChain = async (cwd, ids) => ({
    ...(await chain(cwd, ids)),
    changes: Array.from({ length: 1000 }, (_, i) => ({ path: "\u0001".repeat(1500) + i, action: "restore" as const })),
  });
  const preview = await h.preview(id);
  assert.equal(preview.files, null);
  assert.equal(preview.filesUnavailableReason, "restore_limit");
  await assert.rejects(h.undoPreview(id), refused("restore_limit"));
  await assert.rejects(h.undo(id, "forged"), refused("restore_stale"));
  await assert.rejects(h.rollback(id, preview.scope, "forged"), refused("restore_stale"));
  assert.equal(h.text("sub/a"), "changed");
});

for (const change of ["modify", "add"] as const) {
  test(`unignoring a pre-existing file reported as ${change} must never offer to delete it`, async () => {
    const h = await setup();
    h.write(".gitignore", "local.cfg\n");
    h.write("local.cfg", "private");
    const session = await h.start();
    h.write(".gitignore", "");
    h.write("local.cfg", "changed");
    edit(session, [
      { path: ".gitignore", change: "modify" },
      { path: "local.cfg", change },
    ]);
    const id = await h.finish(session);
    const plan = await h.preview(id);
    assert.equal(plan.files, null);
    await assert.rejects(h.undoPreview(id), InvalidRequest);
    await assert.rejects(h.rollback(id, plan.scope, "fake"), InvalidRequest);
    assert.equal(h.text("local.cfg"), "changed");
    assert.equal(h.text(".gitignore"), "");
  });
}

test("a snapshot addition reported only as modify is not proof of creation", async () => {
  const h = await setup();
  const session = await h.start();
  h.write("new.txt", "new");
  edit(session, [{ path: "new.txt", change: "modify" }]);
  const id = await h.finish(session);
  await assert.rejects(h.undoPreview(id), refused("restore_unknown"));
});

test("a dismissed side chat's same-byte edit through a directory alias blocks the original plan", async () => {
  const h = await setup();
  symlinkSync("sub", join(h.root, "alias"));
  const id = await h.change();
  const plan = await h.preview(id);
  const { sideThreadId } = await h.rpc["thread.side.open"]({ commandId: randomUUID(), threadId: "a" });
  const session = await h.start(sideThreadId);
  h.write("alias/a", "changed");
  edit(session, [{ path: "alias/a", change: "modify" }]);
  await h.finish(session);
  h.run({
    type: "side.destroy",
    threadId: sideThreadId,
    ...(await h.rpc["thread.side.preview"]({ threadId: sideThreadId })),
  });
  assert.equal(h.read.thread(sideThreadId), undefined);
  await assert.rejects(h.undoPreview(id), refused("restore_conflict"));
  await assert.rejects(h.rollback(id, plan.scope, plan.files!.planId), refused("restore_conflict"));
  assert.equal(h.text("sub/a"), "changed");
});

test("a peer write after the clock moved back predates the target only on the wall clock", async () => {
  const h = await setup();
  const id = await h.change();
  const plan = await h.undoPreview(id);
  h.advance(-1);
  const other = await h.change("changed", "b");
  assert.ok(h.read.turn(other)!.completedAt! < h.read.turn(id)!.createdAt);
  await assert.rejects(h.undoPreview(id), refused("restore_conflict"));
  await assert.rejects(h.undo(id, plan.planId), refused("restore_conflict"));
  assert.equal(h.text("sub/a"), "changed");
});

test("nested projects exchange conflicts in each thread's own relative paths", async () => {
  const h = await setup();
  await h.change();
  await h.change("again", "nested");
  assert.equal(h.read.fileConflict("a", "nested", "sub/a")?.projectId, "p");
  assert.equal(h.read.fileConflict("nested", "a", "a")?.projectId, "nested");
});

test("a linked checkout with the same relative file neither conflicts nor blocks undo", async () => {
  const h = await setup();
  h.git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", "commit", "-qm", "initial");
  const linked = join(h.root, "../../linked");
  h.git("worktree", "add", "-q", "--detach", linked);
  const path = join(linked, "project");
  h.run({ type: "project.create", projectId: "other", name: "other", path });
  h.run({ type: "thread.create", threadId: "peer", projectId: "other", title: "other", ...THREAD_DEFAULTS });
  const id = await h.change();
  const peer = await h.start("peer");
  writeFileSync(join(path, "sub/a"), "other");
  edit(peer, [{ path: "sub/a", change: "modify" }]);
  await h.finish(peer);
  assert.deepEqual(h.read.dueFileConflicts("a"), []);
  const active = await h.start("peer");
  const preview = await h.undoPreview(id);
  await h.undo(id, preview.planId);
  assert.equal(h.text("sub/a"), "original");
  assert.equal(readFileSync(join(path, "sub/a"), "utf8"), "other");
  await h.finish(active);
  // The peer's earlier tool record still proves isolation if the file is subsequently removed.
  const next = await h.change();
  const writer = await h.start("peer");
  writeFileSync(join(path, "sub/a"), "another");
  edit(writer, [{ path: "sub/a", change: "modify" }]);
  await h.finish(writer);
  rmSync(join(path, "sub/a"));
  assert.equal((await h.undoPreview(next)).total, 1);
});

test("a replacement workspace with identical bytes cannot use the previous preview", async () => {
  const h = await setup();
  const id = await h.change();
  const preview = await h.undoPreview(id);
  renameSync(h.root, h.root + "-old");
  cpSync(h.root + "-old", h.root, { recursive: true });
  await assert.rejects(h.undo(id, preview.planId), refused("restore_stale"));
  assert.equal(h.read.turn(id)!.undoneAt, null);
  assert.equal(h.text("sub/a"), "changed");
});

test("a peer's edit through a cross-root alias survives removal of the link", async () => {
  const h = await setup();
  const dir = join(h.root, "../../sibling");
  mkdirSync(dir);
  symlinkSync(join(h.root, "sub"), join(dir, "alias"));
  h.run({ type: "project.create", projectId: "peer", name: "peer", path: dir });
  h.run({ type: "thread.create", threadId: "peer", title: "peer", projectId: "peer", ...THREAD_DEFAULTS });
  const id = await h.change();
  const peer = await h.start("peer");
  writeFileSync(join(dir, "alias/a"), "changed");
  edit(peer, [{ path: "alias/a", change: "modify" }]);
  await h.finish(peer);
  rmSync(join(dir, "alias"));
  assert.ok(h.read.fileConflict("a", "peer", "sub/a"));
  await assert.rejects(h.undoPreview(id), refused("restore_conflict"));
});

test("creating a nested repository invalidates a previously restorable path", async () => {
  const h = await setup();
  const id = await h.change();
  const preview = await h.undoPreview(id);
  h.git("init", "-q", join(h.root, "sub"));
  await assert.rejects(h.undo(id, preview.planId), refused("restore_snapshot"));
  assert.equal(h.text("sub/a"), "changed");
});

async function withLinkedPeer() {
  const h = await setup();
  const dir = join(h.root, "../../sibling");
  mkdirSync(join(dir, "nested"), { recursive: true });
  symlinkSync(join(h.root, "sub"), join(dir, "nested/alias"));
  h.run({ type: "project.create", projectId: "peer", name: "peer", path: dir });
  h.run({ type: "thread.create", threadId: "peer", title: "peer", projectId: "peer", ...THREAD_DEFAULTS });
  return { h, dir };
}

test("a cross-root alias removed before tool effects run cannot authorize undo", async () => {
  const { h, dir } = await withLinkedPeer();
  const id = await h.change();
  const peer = await h.start("peer");
  await h.effects.stop();
  writeFileSync(join(dir, "nested/alias/a"), "changed");
  edit(peer, [{ path: "nested/alias/a", change: "modify" }]);
  rmSync(join(dir, "nested/alias"));
  h.effects.start();
  await h.finish(peer);
  assert.equal(h.read.fileTouch("peer", "nested/alias/a"), undefined);
  await assert.rejects(h.undoPreview(id), refused("restore_conflict"));
});

for (const timing of ["before", "after"] as const) {
  test(`a same-name directory rebuilt ${timing} the touch effect cannot erase the historical alias destination`, async () => {
    const { h, dir } = await withLinkedPeer();
    const id = await h.change();
    const preview = await h.undoPreview(id);
    const peer = await h.start("peer");
    await h.effects.stop();
    const alias = join(dir, "nested/alias");
    writeFileSync(join(alias, "a"), "changed");
    edit(peer, [{ path: "nested/alias/a", change: "modify" }]);
    assert.ok(
      h.read
        .restoreRecords(id)
        .some(({ source }) => source.type === "item.recorded" && source.payload.item.threadId === "peer"),
    );
    rmSync(alias);
    const replace = () => {
      mkdirSync(alias);
      writeFileSync(join(alias, "a"), "replacement");
    };
    if (timing === "before") replace();
    h.effects.start();
    await h.finish(peer);
    if (timing === "after") {
      assert.equal(h.read.fileTouch("peer", "nested/alias/a"), undefined);
      replace();
    }
    await assert.rejects(h.undoPreview(id), refused("restore_conflict"));
    await assert.rejects(h.undo(id, preview.planId), refused("restore_conflict"));
    assert.equal(h.text("sub/a"), "changed");
  });
}

test("an unresolvable peer tool report cannot acquire historical proof from a replacement path", async () => {
  const { h, dir } = await withLinkedPeer();
  const id = await h.change();
  const peer = await h.start("peer");
  await h.effects.stop();
  const alias = join(dir, "nested/alias");
  writeFileSync(join(alias, "a"), "changed");
  rmSync(alias);
  edit(peer, [{ path: "nested/alias/a", change: "modify" }]);
  mkdirSync(alias);
  writeFileSync(join(alias, "a"), "replacement");
  h.effects.start();
  await h.finish(peer);
  assert.ok(h.read.fileTouch("peer", "nested/alias/a"));
  await assert.rejects(h.undoPreview(id), refused("restore_unknown"));
});

test("a cross-root alias blocks restoration while its writer is active", async () => {
  const { h } = await withLinkedPeer();
  const id = await h.change();
  const peer = await h.start("peer");
  await assert.rejects(h.undoPreview(id), refused("restore_busy"));
  await h.finish(peer);
});

test("a cross-root alias makes a starting writer wait for an in-flight restore", async () => {
  const { h } = await withLinkedPeer();
  const workspace = (id: string) => h.read.requireWorkspace(h.read.thread(id)!.workspaceId);
  const gate = h.sessions.restoreGate;
  const order: string[] = [];
  let writer: Promise<void> | undefined;
  await gate.run(workspace("a"), async () => {
    writer = gate.wait(workspace("peer")).then(() => {
      order.push("writer");
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    order.push("release");
  });
  await writer;
  assert.deepEqual(order, ["release", "writer"]);
});

test("a same-commit branch switch invalidates an undo preview", async () => {
  const h = await setup();
  h.git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", "commit", "-qm", "initial");
  const id = await h.change();
  const preview = await h.undoPreview(id);
  h.git("switch", "-q", "-c", "another");
  await assert.rejects(h.undo(id, preview.planId), refused("restore_stale"));
  assert.equal(h.text("sub/a"), "changed");
  assert.equal(h.read.turn(id)!.undoneAt, null);
});

test("a new commit on the same branch invalidates an undo preview even with identical trees", async () => {
  const h = await setup();
  const commit = () =>
    h.git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "same tree",
    );
  commit();
  const id = await h.change();
  const preview = await h.undoPreview(id);
  commit();
  await assert.rejects(h.undo(id, preview.planId), refused("restore_stale"));
  assert.equal(h.text("sub/a"), "changed");
});

test("capture pins both rename ends, absent entries, blob ids, executable and symlink modes", async () => {
  const h = await setup();
  h.write("source", "move me");
  const s = await h.start();
  renameSync(join(h.root, "source"), join(h.root, "target"));
  rmSync(join(h.root, "delete"));
  h.write("sub/a", "run");
  chmodSync(join(h.root, "sub/a"), 0o755);
  h.write("new", "text");
  symlinkSync("new", join(h.root, "link"));
  edit(s, [
    { path: "source", change: "delete" },
    { path: "target", change: "add" },
    { path: "delete", change: "delete" },
    { path: "new", change: "add" },
    { path: "link", change: "add" },
    { path: "sub/a", change: "modify" },
  ]);
  const id = await h.finish(s);
  const { set, files } = h.read.turnCapture(id)!;
  assert.equal(set.scopePrefix, "project/");
  assert.equal(set.status, "captured");
  const file = (name: string) => files.find((f) => f.repoPath === "project/" + name)!;
  assert.equal(file("target").changeType, "rename");
  assert.equal(file("target").oldRepoPath, "project/source");
  assert.equal(file("target").beforeDigest, file("target").afterDigest);
  assert.equal(file("target").toolEvidence.length, 2);
  assert.equal(file("new").beforePresent, false);
  assert.equal(file("new").beforeDigest, null);
  assert.equal(file("new").afterDigest, h.git("hash-object", "project/new").trim());
  assert.equal(file("delete").afterPresent, false);
  assert.equal(file("delete").afterMode, null);
  assert.equal(file("sub/a").beforeMode, "100644");
  assert.equal(file("sub/a").afterMode, "100755");
  assert.equal(file("link").afterMode, "120000");
  assert.ok(files.every((f) => f.attribution === "confirmed"));
});

test("an incomplete tool report cannot confirm even the visible prefix", async () => {
  const h = await setup();
  const s = await h.start();
  h.write("sub/a", "changed");
  edit(s, [
    { path: "sub/a", change: "modify" },
    { path: "… 7 more", change: "modify" },
  ]);
  const id = await h.finish(s);
  assert.equal(h.read.turnCapture(id)?.set.status, "incomplete");
  assert.equal(h.read.turnCapture(id)?.files[0]?.attribution, "unknown");
  await assert.rejects(h.undoPreview(id), refused("restore_unknown"));
});

async function delegation() {
  const h = await setup();
  await h.start();
  h.run({
    type: "task.delegate",
    taskId: "task",
    threadId: "a",
    childThreadId: "child",
    title: "task",
    task: "work",
    summary: null,
    contextMode: "task_only",
    target: THREAD_DEFAULTS.model,
    permissionMode: "ask",
    projectId: "p",
    needsApproval: false,
  });
  await h.sessions.idle();
  const child = () => h.adapter.sessions.findLast((s) => s.input.threadId === "child" && s.turnId)!;
  assert.ok(child());
  return { ...h, child, changes: () => h.rpc["task.changes"]({ taskId: "task" }) };
}

test("task.changes isolates confirmed task turns from concurrent, between-turn and later workspace edits", async () => {
  const h = await delegation();
  assert.equal((await h.changes()).status, "pending");
  h.write("other.txt", "unrelated");
  h.write("task.txt", "first");
  edit(h.child(), [{ path: "task.txt", change: "add" }]);
  const id = await h.finish(h.child());
  assert.notEqual(h.read.turnCapture(id)?.set.captureVersion, h.read.turn(id)?.generation);
  h.write("between", "external");
  h.run({ type: "task.followup", taskId: "task", messageId: randomUUID(), message: "continue" });
  await h.sessions.idle();
  h.write("task.txt", "second");
  edit(h.child(), [{ path: "task.txt", change: "modify" }]);
  await h.finish(h.child());
  h.write("task.txt", "later");
  const reply = await h.changes();
  assert.equal(reply.status, "incomplete");
  assert.equal(reply.files, 1);
  assert.deepEqual(reply.paths, [{ repoPath: "project/task.txt", oldRepoPath: null }]);
  assert.match(reply.patch, /\+first/);
  assert.match(reply.patch, /\+second/);
  assert.doesNotMatch(reply.patch, /other.txt|unrelated|between|external|later/);
  const list = await h.rpc["git.changes"]({ threadId: "child" });
  assert.ok(list.state === "ready");
  assert.deepEqual(
    list.files.filter((f) => f.mine).map((f) => f.path),
    ["task.txt"],
  );
});

test("task.changes reports concurrent ownership conflicts and never emits the mixed patch", async () => {
  const h = await delegation();
  const peer = await h.start("b");
  h.write("sub/a", "peer");
  edit(peer, [{ path: "sub/a", change: "modify" }]);
  h.write("sub/a", "task");
  edit(h.child(), [{ path: "sub/a", change: "modify" }]);
  const id = await h.finish(h.child());
  assert.equal(h.read.turnCapture(id)?.files[0]?.attribution, "conflict");
  const reply = await h.changes();
  assert.equal(reply.status, "conflict");
  assert.equal(reply.files, 0);
  assert.equal(reply.patch, "");
  await h.finish(peer);
});

test("a missing historical capture cannot authorize a restore or masquerade as an empty task diff", async () => {
  const h = await delegation();
  const id = await h.finish(h.child());
  h.db.prepare("DELETE FROM turn_change_sets WHERE turn_id=?").run(id);
  assert.equal((await h.changes()).status, "unavailable");
  await assert.rejects(h.rpc["turn.undoPreview"]({ threadId: "child", turnId: id }), InvalidRequest);
});

test("git.changes keeps readable entries and omits ownership for a cyclic symlink", async () => {
  const h = await setup();
  await h.change();
  symlinkSync("cycle", join(h.root, "cycle"));
  const changes = await h.rpc["git.changes"]({ threadId: "a" });
  assert.ok(changes.state === "ready");
  assert.equal(changes.files.find((f) => f.path === "sub/a")?.mine, true);
  assert.equal(changes.files.find((f) => f.path === "cycle")?.mine, false);
});

test("checkpoint GC preserves recoverable and active turns, user refs, foreign environments and symbolic refs", async () => {
  const h = await setup();
  h.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  h.git("branch", "keep");
  h.git("tag", "tag");
  const userRefs = () => h.git("for-each-ref", "refs/heads", "refs/tags");
  const users = userRefs();
  const first = await h.change();
  const second = await h.change("discard");
  const plan = await h.preview(second);
  await h.rollback(second, plan.scope, null);
  const deleted = await h.change("deleted", "b");
  const scope = { type: "thread.delete" as const, threadId: "b" };
  h.run({ ...scope, confirmed: confirmCurrent(h.read, scope) });
  assert.equal(h.read.turnCapture(deleted), undefined);
  assert.equal(h.read.turnCapture(second), undefined);
  const active = await h.start();
  const activeId = h.read.activeTurn("a")!.id;
  await h.checkpoints.save(h.root, "orphan");
  const other = new Checkpoints({ supervisor: h.supervisor, log, environmentId: randomUUID() });
  await other.save(h.root, "foreign");
  h.git("symbolic-ref", "refs/suco/checkpoints/" + "a".repeat(40), "refs/heads/keep");
  const collect = () => h.checkpoints.gc(h.root, () => h.read.checkpointRoots());
  assert.equal(await collect(), 5);
  assert.equal(await collect(), 0);
  assert.equal(await h.checkpoints.gc(join(h.root, "missing"), () => h.read.checkpointRoots()), 0);
  assert.equal(userRefs(), users);
  assert.ok(await h.checkpoints.compare(h.root, first));
  assert.ok(await h.checkpoints.compare(h.root, activeId));
  assert.ok(await other.compare(h.root, "foreign"));
  for (const id of [second, deleted, "orphan"]) await assert.rejects(h.checkpoints.compare(h.root, id));
  await h.finish(active);
});

test("a same-path overwrite after the task tool completed invalidates attribution", async () => {
  const h = await delegation();
  h.write("sub/a", "tool");
  edit(h.child(), [{ path: "sub/a", change: "modify" }]);
  h.write("sub/a", "external overwrite");
  const id = await h.finish(h.child());
  assert.equal(h.read.turnCapture(id)?.files[0]?.attribution, "unknown");
  const result = await h.changes();
  assert.equal(result.status, "incomplete");
  assert.equal(result.patch, "");
});

test("a parallel turn observing a task's write does not become a second author", async () => {
  const h = await delegation();
  const peer = await h.start("b");
  h.write("task.txt", "owned");
  edit(h.child(), [{ path: "task.txt", change: "add" }]);
  h.write("other.txt", "parallel");
  edit(peer, [{ path: "other.txt", change: "add" }]);
  await h.finish(peer);
  await h.finish(h.child());
  const result = await h.changes();
  assert.deepEqual(result.paths, [{ repoPath: "project/task.txt", oldRepoPath: null }]);
  assert.doesNotMatch(result.patch, /other.txt|parallel/);
});

test("R1-1 an earlier peer capture cannot clear an unreported shell edit from a mixed task patch", async () => {
  const h = await delegation();
  const peer = await h.start("b");
  h.write("sub/a", "original\nshell");
  h.write("sub/a", h.text("sub/a") + "\ntask");
  edit(h.child(), [{ path: "sub/a", change: "modify" }]);
  const peerId = await h.finish(peer);
  assert.equal(h.read.turnCapture(peerId)?.files[0]?.peerTouched, true);
  await h.finish(h.child());
  const result = await h.changes();
  assert.equal(result.status, "conflict");
  assert.equal(result.files, 0);
  assert.equal(result.patch, "");
});

test("R1-1 missing end snapshot of an overlapping peer leaves task ownership unknown", async () => {
  const h = await delegation();
  const peer = await h.start("b");
  h.write("sub/a", "shell and task");
  edit(h.child(), [{ path: "sub/a", change: "modify" }]);
  const peerId = h.read.activeTurn("b")!.id;
  const capture = h.checkpoints.capture.bind(h.checkpoints);
  h.checkpoints.capture = (path, id) =>
    id === peerId ? Promise.reject(new Error("lost snapshot")) : capture(path, id);
  await h.finish(peer);
  assert.equal(h.read.turnCapture(peerId)?.set.status, "failed");
  await h.finish(h.child());
  const result = await h.changes();
  assert.equal(result.status, "incomplete");
  assert.equal(result.patch, "");
});

test("R1-2 an external deletion followed by a tool add cannot authorize restoring an old file", async () => {
  const h = await setup();
  const s = await h.start();
  rmSync(join(h.root, "sub/a"));
  h.write("sub/a", "new file");
  edit(s, [{ path: "sub/a", change: "add" }]);
  const id = await h.finish(s);
  assert.equal(h.read.turnCapture(id)?.files[0]?.attribution, "unknown");
  await assert.rejects(h.undoPreview(id), refused("restore_unknown"));
});

test("R1-3 split rename contributes only each writer's own endpoint to changes and conflict queries", async () => {
  const h = await setup();
  const a = await h.start();
  const b = await h.start("b");
  rmSync(join(h.root, "delete"));
  edit(a, [{ path: "delete", change: "delete" }]);
  h.write("new", "keep");
  edit(b, [{ path: "new", change: "add" }]);
  for (const s of [a, b]) {
    const id = await h.finish(s);
    assert.equal(h.read.turnCapture(id)?.files[0]?.changeType, "rename");
    assert.equal(h.read.turnCapture(id)?.files[0]?.attribution, "conflict");
  }
  for (const [threadId, own] of [
    ["a", "delete"],
    ["b", "new"],
  ] as const) {
    const changes = await h.rpc["git.changes"]({ threadId });
    assert.ok(changes.state === "ready");
    assert.deepEqual(
      changes.files.filter((file) => file.mine).map((file) => file.path),
      [own],
    );
    assert.deepEqual(
      h.db
        .prepare("SELECT path FROM captured_touches WHERE thread_id=?")
        .all(threadId)
        .map((row) => row.path),
      [own],
    );
  }
});

test("R1-4 settled capture invalidates provisional ownership on the read stream without leaking evidence", async () => {
  const h = await setup();
  const s = await h.start();
  h.write("sub/a", "tool");
  edit(s, [{ path: "sub/a", change: "modify" }]);
  await h.effects.idle();
  const current = async () => {
    const result = await h.rpc["git.changes"]({ threadId: "a" });
    assert.ok(result.state === "ready");
    return result.files.find((f) => f.path === "sub/a")?.mine;
  };
  assert.equal(await current(), true);
  h.write("sub/a", "external");
  const turnId = await h.finish(s);
  assert.equal(await current(), false);
  const view = new ViewAuthorizer({
    sessionId: randomUUID(),
    subjectId: "test",
    deviceName: "test",
    deviceId: "test",
    environmentId: h.orchestrator.environmentId,
    scopes: ["read"],
    authVersion: 1,
    createdAt: 1,
    expiresAt: 100,
    revokedAt: null,
    lastSeenAt: 1,
  });
  const event = h.orchestrator.events.readAfter(0, 1000).find((e) => e.type === "files.turnCaptured")!;
  const visible = view.event(event);
  assert.equal(visible?.type, "files.ownershipChanged");
  const { workspaceId, checkoutId } = event.payload.set;
  assert.deepEqual(visible?.payload, { turnId, workspaceId, checkoutId });
});

test("R1-1 a peer shell without a settled turn snapshot cannot leak into a task finishing first", async () => {
  const h = await delegation();
  const peer = await h.start("b");
  h.write("sub/a", "original\nshell");
  peer.emit({
    type: "tool.completed",
    itemId: randomUUID(),
    turnId: peer.turnId!,
    tool: { kind: "command", command: "echo shell >> sub/a", cwd: null },
    status: "completed",
    output: "",
  });
  h.write("sub/a", h.text("sub/a") + "\ntask");
  edit(h.child(), [{ path: "sub/a", change: "modify" }]);
  await h.finish(h.child());
  const result = await h.changes();
  assert.equal(result.status, "incomplete");
  assert.equal(result.patch, "");
  await h.finish(peer);
});

for (const reported of [true, false]) {
  test(`R1-1 a peer shell between task creation and editing is not an observation (reported=${reported})`, async () => {
    const h = await delegation();
    const peer = await h.start("b");
    h.write("task.txt", "initial");
    edit(h.child(), [{ path: "task.txt", change: "add" }]);
    h.write("task.txt", h.text("task.txt") + "\nshell");
    if (reported)
      peer.emit({
        type: "tool.completed",
        itemId: randomUUID(),
        turnId: peer.turnId!,
        tool: { kind: "command", command: "echo shell >> task.txt", cwd: null },
        status: "completed",
        output: "",
      });
    h.write("task.txt", h.text("task.txt") + "\ntask");
    edit(h.child(), [{ path: "task.txt", change: "modify" }]);
    const other = h.read.turnCapture(await h.finish(peer))!.files[0]!;
    assert.equal(other.changeType, "add");
    assert.equal(other.peerTouched, true);
    const own = h.read.turnCapture(await h.finish(h.child()))!.files[0]!;
    assert.equal(other.afterDigest, own.afterDigest);
    assert.deepEqual(
      own.toolEvidence.map((e) => e.change),
      ["add", "modify"],
    );
    const result = await h.changes();
    assert.equal(result.status, "conflict");
    assert.deepEqual(result.paths, []);
    assert.equal(result.files, 0);
    assert.equal(result.patch, "");
  });
}

test("R1-1 a peer command prevents treating a matching new file as a passive observation", async () => {
  const h = await delegation();
  const peer = await h.start("b");
  h.write("task.txt", "shell");
  peer.emit({
    type: "tool.completed",
    itemId: randomUUID(),
    turnId: peer.turnId!,
    tool: { kind: "command", command: "echo shell > task.txt", cwd: null },
    status: "completed",
    output: "",
  });
  h.write("task.txt", h.text("task.txt") + "\ntask");
  edit(h.child(), [{ path: "task.txt", change: "add" }]);
  await h.finish(peer);
  await h.finish(h.child());
  const result = await h.changes();
  assert.equal(result.status, "conflict");
  assert.equal(result.patch, "");
});

test("revoking permission after backup prevents the first write and clears the unused backup", async () => {
  const h = await setup();
  const turnId = await h.change();
  const { planId } = await h.undoPreview(turnId);
  const denied = new Error("permission revoked");
  const authorize = () => {
    const row = h.db.prepare("SELECT step_state FROM restore_plan_files WHERE plan_id=?").get(planId);
    if (row?.step_state === "backed_up") throw denied;
  };
  await assert.rejects(
    h.rpc["turn.undo"]({ commandId: randomUUID(), threadId: "a", turnId, planId }, { connectionId: "test", authorize }),
    denied,
  );
  assert.equal(h.text("sub/a"), "changed");
  assert.equal(h.read.turn(turnId)?.undoneAt, null);
  assert.equal(h.orchestrator.restorePlans.find(planId)?.backup_ref, null);
  assert.equal(h.orchestrator.restorePlans.find(planId)?.status, "aborted");
});

test("a symlink substituted after the writing marker fails the step, preserves backups and never follows it", async () => {
  const h = await setup(async () => {
    renameSync(join(h.root, "sub"), join(h.root, "saved"));
    symlinkSync(join(h.root, "saved"), join(h.root, "sub"));
  });
  const turnId = await h.change();
  const { planId } = await h.undoPreview(turnId);
  await assert.rejects(h.undo(turnId, planId), refused("restore_frozen"));
  assert.equal(h.text("saved/a"), "changed");
  assert.equal(h.read.turn(turnId)?.undoneAt, null);
  assert.equal(
    h.db.prepare("SELECT step_state FROM restore_plan_files WHERE plan_id=?").get(planId)?.step_state,
    "failed",
  );
  assert.ok(h.orchestrator.restorePlans.find(planId)?.backup_ref);
  assert.equal((await h.preview(turnId)).frozenRestore?.status, "partial");
});

test("removing an added file keeps a pre-existing empty folder and its permissions", async () => {
  const h = await setup();
  const dir = join(h.root, "uploads");
  mkdirSync(dir, { mode: 0o700 });
  const s = await h.start();
  h.write("uploads/new.txt", "new");
  edit(s, [{ path: "uploads/new.txt", change: "add" }]);
  const id = await h.finish(s);
  await h.undo(id, (await h.undoPreview(id)).planId);
  assert.ok(existsSync(dir));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(existsSync(join(dir, "new.txt")), false);
});

for (const target of ["sub", "sub/a"]) {
  test(`replacing ${target} with a copy after preview invalidates restore even with matching bytes`, async () => {
    const h = await setup();
    const id = await h.change();
    const { planId } = await h.undoPreview(id);
    const path = join(h.root, target);
    renameSync(path, path + "-old.log");
    cpSync(path + "-old.log", path, { recursive: true });
    await assert.rejects(h.undo(id, planId), refused("restore_stale"));
    assert.equal(h.text("sub/a"), "changed");
  });
}

test("restoring deleted siblings accepts only the shared parent the restore itself created", async () => {
  const h = await setup();
  h.write("sub/b", "second");
  const s = await h.start();
  rmSync(join(h.root, "sub/a"));
  rmSync(join(h.root, "sub/b"));
  edit(s, [
    { path: "sub/a", change: "delete" },
    { path: "sub/b", change: "delete" },
  ]);
  const id = await h.finish(s);
  rmSync(join(h.root, "sub"), { recursive: true });
  await h.undo(id, (await h.undoPreview(id)).planId);
  assert.equal(h.text("sub/a"), "original");
  assert.equal(h.text("sub/b"), "second");
});

test("2B R1-5: oversized task patch retains whole files before the cutoff", async () => {
  const h = await delegation();
  h.write("a.txt", "visible");
  h.write("z.txt", "z".repeat(TASK_CHANGES_MAX_BYTES));
  edit(h.child(), [
    { path: "a.txt", change: "add" },
    { path: "z.txt", change: "add" },
  ]);
  await h.finish(h.child());
  const result = await h.changes();
  assert.equal(result.truncated, true);
  assert.equal(result.files, 2);
  assert.match(result.patch, /\+visible/);
  assert.doesNotMatch(result.patch, /z.txt/);
});

test("2B R1-6: a long turn cannot move an early tool touch into a later conflict window", async () => {
  const h = await setup();
  const a = await h.start();
  h.write("sub/a", "early");
  edit(a, [{ path: "sub/a", change: "modify" }]);
  await h.effects.idle();
  const at = h.read.fileTouch("a", "sub/a")!.touchedAt;
  h.advance();
  const turn = await h.finish(a);
  const workspace = h.read.requireWorkspace(h.read.turn(turn)!.workspaceId);
  const keys = fileKeys(resolveCheckout(workspace), ["sub/a"])[0]!;
  // Isolate the historical capture from the latest-touch projection.
  h.db.prepare("DELETE FROM file_touches WHERE turn_id=?").run(turn);
  const within = (since: number, until: number) => h.read.fileTouchesWithin("p", "sub/a", since, until, "b", keys);
  assert.equal(within(at, at)[0]?.touchedAt, at);
  const end = h.read.turn(turn)!.completedAt!;
  assert.deepEqual(within(end - FILE_CONFLICT_WINDOW_MS, end), []);
});

test("2B R1-7: queued follow-up leaves prior task changes pending", async () => {
  const h = await delegation();
  h.write("task.txt", "first");
  edit(h.child(), [{ path: "task.txt", change: "add" }]);
  await h.finish(h.child());
  assert.equal((await h.changes()).status, "complete");
  const other = await h.start("child");
  h.run({ type: "task.followup", taskId: "task", messageId: randomUUID(), message: "more" });
  assert.equal(h.read.task("task")!.startedAt, null);
  const result = await h.changes();
  assert.equal(result.status, "pending");
  assert.match(result.patch, /\+first/);
  await h.finish(other);
  await h.finish(h.child());
  assert.equal((await h.changes()).status, "complete");
});

test("2C R1-9: large restore inspection yields and rejects a replacement during hashing", async () => {
  const h = await setup();
  const id = await h.change("a".repeat(4 * 1024 * 1024));
  const plan = await h.undoPreview(id);
  const file = h.orchestrator.restorePlans.files(plan.planId)[0]!;
  const identity = resolveCheckout(h.read.requireWorkspace(h.read.thread("a")!.workspaceId));
  const pending = inspect(identity, file);
  renameSync(join(h.root, "sub/a"), join(h.root, "old"));
  h.write("sub/a", "external");
  await assert.rejects(pending, /changed/);
});

test("git.changes lifecycle: staged reversal cancellation, committed split-rename, commit+re-edit, and undo", async () => {
  const h = await setup();
  const commit = (msg: string) =>
    h.git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", "commit", "-qm", msg);

  // 1. Unborn AD staged reversal stays valid while index matches, and clears once staged difference is cancelled.
  const sAd = await h.start("a");
  rmSync(join(h.root, "delete"));
  edit(sAd, [{ path: "delete", change: "delete" }]);
  await h.finish(sAd);
  const adBefore = await h.rpc["git.changes"]({ threadId: "a" });
  assert.ok(adBefore.state === "ready");
  assert.equal(adBefore.files.find((f) => f.path === "delete")?.mine, true);
  h.git("rm", "--cached", "-q", "project/delete");
  h.write("delete", "recreated-after-unstage");
  const adAfterCancel = await h.rpc["git.changes"]({ threadId: "a" });
  assert.ok(adAfterCancel.state === "ready");
  assert.equal(adAfterCancel.files.find((f) => f.path === "delete")?.mine, false);
  assert.deepEqual(adAfterCancel.files.find((f) => f.path === "delete")?.touchedBy, []);

  // 2. Committed baseline: split-rename owns each writer's endpoint, and committing the rename clears both endpoints.
  h.write("delete", "keep");
  h.git("add", "project/delete");
  commit("init");
  const sa = await h.start("a");
  const sb = await h.start("b");
  rmSync(join(h.root, "delete"));
  edit(sa, [{ path: "delete", change: "delete" }]);
  h.write("new", "keep");
  edit(sb, [{ path: "new", change: "add" }]);
  await h.finish(sa);
  await h.finish(sb);
  for (const [threadId, own] of [
    ["a", "delete"],
    ["b", "new"],
  ] as const) {
    const res = await h.rpc["git.changes"]({ threadId });
    assert.ok(res.state === "ready");
    assert.deepEqual(
      res.files.filter((f) => f.mine).map((f) => f.path),
      [own],
    );
  }
  h.git("add", "-A", "project");
  // Staging coalesces both endpoints into a single R100 row. Both writers still own it.
  for (const threadId of ["a", "b"]) {
    const staged = await h.rpc["git.changes"]({ threadId });
    assert.ok(staged.state === "ready");
    const rename = staged.files.find((f) => f.path === "new" && f.oldPath === "delete");
    assert.ok(rename?.mine);
    assert.deepEqual(rename.touchedBy.map((t) => t.threadId).toSorted(), ["a", "b"]);
    const workspaceId = h.read.thread(threadId)!.workspaceId;
    assert.deepEqual(await h.rpc["git.fileChange"]({ threadId, workspaceId, path: "new" }), rename);
  }
  // A later writer of a separate untracked source never contributed to the staged deletion.
  h.run({ type: "thread.create", threadId: "c", title: "recreate", projectId: "p", ...THREAD_DEFAULTS });
  const recreate = await h.start("c");
  h.write("delete", "independent");
  edit(recreate, [{ path: "delete", change: "add" }]);
  await h.effects.idle();
  for (const settled of [false, true]) {
    if (settled) {
      h.write("delete", "independent");
      edit(recreate, [{ path: "delete", change: "modify" }]);
      const id = await h.finish(recreate);
      assert.ok(
        h.read.turnCapture(id)?.files.some((f) => f.repoPath.endsWith("/delete") && f.attribution === "confirmed"),
      );
    }
    rmSync(join(h.root, "delete"));
    const list = await h.rpc["git.changes"]({ threadId: "c" });
    assert.ok(list.state === "ready");
    const file = list.files.find((f) => f.path === "new");
    assert.equal(file?.mine, false);
    assert.deepEqual(file.touchedBy.map((t) => t.threadId).toSorted(), ["a", "b"]);
    assert.deepEqual(
      await h.rpc["git.fileChange"]({ threadId: "c", workspaceId: h.read.thread("c")!.workspaceId, path: "new" }),
      file,
    );
  }
  commit("commit rename");
  h.write("new", "edited-after-commit");
  h.write("delete", "recreated-after-commit");
  const afterRenameCommit = await h.rpc["git.changes"]({ threadId: "a" });
  assert.ok(afterRenameCommit.state === "ready");
  for (const path of ["new", "delete"]) {
    assert.equal(afterRenameCommit.files.find((f) => f.path === path)?.mine, false);
    assert.deepEqual(afterRenameCommit.files.find((f) => f.path === path)?.touchedBy, []);
  }

  // 3. Unrelated commit keeps owner; commit+re-edit clears owner (with headState and legacy without headState/indexState).
  const t1 = await h.change("v1", "a");
  h.write("unrelated.txt", "u");
  h.git("add", "project/unrelated.txt");
  commit("unrelated");
  const afterUnrelated = await h.rpc["git.changes"]({ threadId: "a" });
  assert.ok(afterUnrelated.state === "ready");
  assert.equal(afterUnrelated.files.find((f) => f.path === "sub/a")?.mine, true);

  h.git("add", "project/sub/a");
  commit("commit v1");
  h.write("sub/a", "manual-after-commit");
  const afterCommit = await h.rpc["git.changes"]({ threadId: "a" });
  assert.ok(afterCommit.state === "ready");
  assert.equal(afterCommit.files.find((f) => f.path === "sub/a")?.mine, false);
  assert.deepEqual(afterCommit.files.find((f) => f.path === "sub/a")?.touchedBy, []);

  h.db
    .prepare(
      `UPDATE turn_file_changes
       SET runtime_evidence = json_remove(runtime_evidence, '$.headState', '$.indexState')
       WHERE change_set_id IN (SELECT id FROM turn_change_sets WHERE turn_id = ?)`,
    )
    .run(t1);
  const afterLegacy = await h.rpc["git.changes"]({ threadId: "a" });
  assert.ok(afterLegacy.state === "ready");
  assert.equal(afterLegacy.files.find((f) => f.path === "sub/a")?.mine, false);
  assert.deepEqual(afterLegacy.files.find((f) => f.path === "sub/a")?.touchedBy, []);

  // 4. Undo clears settled ownership so a later manual edit does not revive the undone turn.
  h.write("sub/a", "v1");
  const t2 = await h.change("v2-by-b", "b");
  const plan = await h.rpc["turn.undoPreview"]({ threadId: "b", turnId: t2 });
  await h.rpc["turn.undo"]({ commandId: randomUUID(), threadId: "b", turnId: t2, planId: plan.planId });
  h.write("sub/a", "manual-after-undo");
  const afterUndo = await h.rpc["git.changes"]({ threadId: "b" });
  assert.ok(afterUndo.state === "ready");
  assert.equal(afterUndo.files.find((f) => f.path === "sub/a")?.mine, false);
  assert.deepEqual(afterUndo.files.find((f) => f.path === "sub/a")?.touchedBy, []);
});

test("git.changes and git.fileChange scope: parent includes delegated & nested generations, excludes independent child/fork", async () => {
  const h = await delegation();
  // 1. Live running child task edit is immediately mine for parent "a" while preserving real touchedBy="child".
  h.write("task.txt", "gen1");
  edit(h.child(), [{ path: "task.txt", change: "add" }]);
  await h.effects.idle();
  const liveParent = await h.rpc["git.changes"]({ threadId: "a" });
  assert.ok(liveParent.state === "ready");
  const liveTask = liveParent.files.find((f) => f.path === "task.txt");
  assert.equal(liveTask?.mine, true);
  assert.deepEqual(
    liveTask?.touchedBy.map((t) => t.threadId),
    ["child"],
  );

  // 2. While executing (task, gen 1), child delegates nested task2 -> grandchild edits nested-g1.txt.
  h.run({
    type: "task.delegate",
    taskId: "task2",
    threadId: "child",
    childThreadId: "grandchild",
    title: "nested",
    task: "subwork",
    summary: null,
    contextMode: "task_only",
    target: THREAD_DEFAULTS.model,
    permissionMode: "ask",
    projectId: "p",
    needsApproval: false,
  });
  await h.sessions.idle();
  const grandchild = () => h.adapter.sessions.findLast((s) => s.input.threadId === "grandchild" && s.turnId)!;
  h.write("nested-g1.txt", "from-nested-gen1");
  edit(grandchild(), [{ path: "nested-g1.txt", change: "add" }]);
  await h.finish(grandchild());
  await h.finish(h.child());
  // Wake-up turn on child settles task gen 1.
  await h.finish(h.child());

  // 3. User independently chats in child: edits child-indep.txt AND follows up task2 (gen 2, outer=NULL) editing nested-g2.txt.
  const indep = await h.start("child");
  h.write("child-indep.txt", "indep");
  edit(indep, [{ path: "child-indep.txt", change: "add" }]);
  h.run({ type: "task.followup", taskId: "task2", messageId: randomUUID(), message: "independent followup" });
  await h.sessions.idle();
  h.write("nested-g2.txt", "from-nested-gen2");
  edit(grandchild(), [{ path: "nested-g2.txt", change: "add" }]);
  await h.finish(grandchild());
  await h.finish(indep);

  // 4. Regular forked child of "a" (origin="user", parentThreadId="a", no task) edits fork.txt -> NOT mine for "a".
  const fork = {
    ...h.read.thread("a")!,
    id: "fork-a",
    title: "fork",
    parentThreadId: "a",
    depth: 0,
    origin: "user" as const,
  };
  transaction(h.db, () =>
    project(
      h.db,
      h.orchestrator.events.append({ type: "thread.created", payload: { thread: fork } }, Date.now(), null),
    ),
  );
  const forkSession = await h.start("fork-a");
  h.write("fork.txt", "forked");
  edit(forkSession, [{ path: "fork.txt", change: "add" }]);
  await h.finish(forkSession);

  const parentList = await h.rpc["git.changes"]({ threadId: "a" });
  assert.ok(parentList.state === "ready");
  assert.deepEqual(
    parentList.files
      .filter((f) => f.mine)
      .map((f) => f.path)
      .toSorted(),
    ["nested-g1.txt", "task.txt"],
  );
  assert.deepEqual(
    parentList.files.find((f) => f.path === "nested-g1.txt")?.touchedBy.map((t) => t.threadId),
    ["grandchild"],
  );

  // Child owns its own task + independent turns + BOTH generations of its direct task2.
  const childList = await h.rpc["git.changes"]({ threadId: "child" });
  assert.ok(childList.state === "ready");
  assert.deepEqual(
    childList.files
      .filter((f) => f.mine)
      .map((f) => f.path)
      .toSorted(),
    ["child-indep.txt", "nested-g1.txt", "nested-g2.txt", "task.txt"],
  );

  // Single-file `git.fileChange` matches `git.changes` for every file.
  const workspaceId = h.read.thread("a")!.workspaceId;
  for (const file of parentList.files) {
    const single = await h.rpc["git.fileChange"]({ threadId: "a", workspaceId, path: file.path });
    assert.equal(single?.mine, file.mine, `git.fileChange mine mismatch for ${file.path}`);
    assert.deepEqual(single?.touchedBy, file.touchedBy, `git.fileChange touchedBy mismatch for ${file.path}`);
  }
});
