import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  PAIR_PATH,
  SessionResponse,
  RpcMethods,
  type Command,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from "@suco/protocol";
import { startHost, type RunningHost } from "../host.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { makeTempDir } from "../temp.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { TestSocket, newSecret } from "../testing/hostClient.ts";
import { RestoreCrash } from "./restoreSafety.ts";
import type { RestoreHook } from "./restorePlans.ts";

async function setup(t: TestContext, hook?: RestoreHook) {
  const base = realpathSync(makeTempDir("suco-recovery-"));
  const repo = join(base, "repo");
  const other = join(base, "linked");
  const names = ["one", "sub/two"];
  mkdirSync(join(repo, "sub"), { recursive: true });
  const write = (path: string, data: string) => writeFileSync(join(repo, path), data);
  const contents = () => names.map((path) => readFileSync(join(repo, path), "utf8"));
  const times = () => names.map((path) => statSync(join(repo, path), { bigint: true }).ctimeNs);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", ...args], {
      cwd: repo,
    });
  git("init", "-q");
  for (const name of names) write(name, "before");
  git("add", ".");
  git("commit", "-qm", "initial");
  git("worktree", "add", "-q", "--detach", other);
  let host: RunningHost;
  let socket: TestSocket;
  let adapter: FakeAdapter;
  const start = async (restoreHook?: RestoreHook) => {
    const secret = newSecret();
    adapter = new FakeAdapter({ fork: {} });
    host = await startHost({
      databasePath: join(base, "db.sqlite"),
      mode: "daemon",
      portBase: 0,
      secret,
      restoreHook,
      adapters: () => [adapter],
      quotaIntervalMs: 0,
      log: () => {},
    });
    await host.providers.refresh("claude");
    socket = await TestSocket.open(host.port, secret);
  };
  const close = async () => {
    socket?.close();
    await host?.close();
  };
  t.after(async () => {
    await close();
    rmSync(base, { recursive: true, force: true });
  });
  await start(hook);
  const rpc = async <M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
    const response = await socket.request(method, params);
    if (response.type === "responseError") throw Object.assign(new Error(response.error.message), response.error);
    assert.ok(response.type === "response");
    return RpcMethods[method].result.parse(response.result) as RpcResult<M>;
  };
  const run = (command: Command) => host.orchestrator.dispatch({ commandId: randomUUID(), command });
  for (const [threadId, path] of [
    ["main", repo],
    ["nested", join(repo, "sub")],
    ["other", other],
  ] as const) {
    run({ type: "project.create", projectId: threadId, name: threadId, path });
    run({ type: "thread.create", projectId: threadId, threadId, title: "", ...THREAD_DEFAULTS });
  }
  const send = (threadId: string) => run({ type: "thread.sendMessage", threadId, messageId: randomUUID(), text: "go" });
  const change = async () => {
    send("main");
    await host.sessions.idle();
    const session = adapter.sessions.at(-1)!;
    const id = host.orchestrator.readModel.activeTurn("main")!.id;
    for (const name of names) write(name, id);
    session.emit({
      type: "tool.completed",
      turnId: session.turnId!,
      itemId: randomUUID(),
      status: "completed",
      output: "",
      tool: { kind: "file_change", changes: names.map((path) => ({ path, change: "modify" })) },
    });
    session.reply("done");
    await host.sessions.idle();
    await host.effects.idle();
    return id;
  };
  const fromTurnId = await change();
  const threadId = "main";
  const preview = () => rpc("thread.rollbackPreview", { threadId, fromTurnId });
  const plan = await preview();
  assert.ok(plan.files, plan.filesUnavailable ?? "missing plan");
  const { planId } = plan.files;
  const operationId = randomUUID();
  const rollback = () => rpc("thread.rollback", { threadId, operationId, planId, scope: plan.scope, fromTurnId });
  const status = async () => (await rpc("thread.rollbackStatus", { threadId, operationId })).status;
  return {
    get host() {
      return host;
    },
    get adapter() {
      return adapter;
    },
    repo,
    planId,
    fromTurnId,
    preview,
    rollback,
    status,
    settlement: () => rpc("thread.rollbackStatus", { threadId, operationId }),
    send,
    change,
    rpc,
    async restart() {
      await close();
      await start();
    },
    write,
    contents,
    times,
    row: () => host.orchestrator.restorePlans.find(planId)!,
    backup: join(base, "restore-backups", planId),
  };
}

for (const [point, expected] of [
  ["writing", "not_started"],
  ["verified", "partial"],
  ["beforeCommit", "partial"],
  ["committed", "committed"],
  ["external", "unknown"],
] as const) {
  test(`restore crash at ${point}: a fresh Host reports ${expected} without touching files`, async (t) => {
    const h = await setup(t, async (phase, _turn, i) => {
      if (phase === (point === "external" ? "verified" : point) && (i === undefined || i === 0))
        throw new RestoreCrash();
    });
    const before = h.times();
    await assert.rejects(h.rollback());
    assert.equal(h.row().status, point === "committed" ? "committed" : "writing");
    assert.equal(readFileSync(join(h.backup, "0"), "utf8"), h.fromTurnId);
    assert.equal(readFileSync(join(h.backup, "1"), "utf8"), h.fromTurnId);
    if (point === "writing") assert.deepEqual(h.times(), before);
    if (point === "external") h.write("sub/two", "external");
    const snapshot = h.times();
    await h.restart();
    assert.equal(await h.status(), expected);
    assert.deepEqual(h.times(), snapshot);
    assert.equal(!!h.host.orchestrator.readModel.turn(h.fromTurnId), point !== "committed");
    assert.deepEqual(h.contents(), [
      point === "writing" ? h.fromTurnId : "before",
      point === "external" ? "external" : point === "writing" || point === "verified" ? h.fromTurnId : "before",
    ]);
    if (expected === "partial" || expected === "unknown") {
      const preview = await h.preview();
      assert.equal(preview.files, null);
      assert.equal(preview.frozenRestore?.planId, h.planId);
      assert.equal(preview.frozenRestore?.status, expected);
      assert.equal(preview.frozenRestore?.affectedFiles.length, 2);
      assert.equal(h.row().backup_ref, h.planId);
      assert.ok(existsSync(h.backup));
      await assert.rejects(h.rollback(), { reason: "restore_frozen" });
      await assert.rejects(h.rpc("turn.undoPreview", { threadId: "main", turnId: h.fromTurnId }), {
        reason: "restore_frozen",
      });
      for (const id of ["nested", "main"]) assert.throws(() => h.send(id), { code: "restore_frozen" });
      assert.deepEqual(h.times(), snapshot);
      h.send("other");
      await h.host.sessions.idle();
      assert.equal(h.host.orchestrator.readModel.activeTurn("other")?.status, "running");
      h.adapter.sessions.at(-1)!.reply("done");
      await h.host.sessions.idle();
      await h.host.effects.idle();
      const resolve = { commandId: randomUUID(), planId: h.planId };
      await h.rpc("restore.resolveFrozen", resolve);
      await h.rpc("restore.resolveFrozen", resolve);
      assert.ok(h.row().resolved_at);
      assert.deepEqual(await h.settlement(), { status: expected, resolved: true });
      assert.equal((await h.preview()).frozenRestore, null);
      assert.equal(await h.status(), expected);
      assert.deepEqual(h.times(), snapshot);
      const turnId = await h.change();
      const undo = await h.rpc("turn.undoPreview", { threadId: "main", turnId });
      const request = { threadId: "main", turnId, planId: undo.planId, commandId: randomUUID() };
      const restored = await h.rpc("turn.undo", request);
      const after = h.times();
      assert.deepEqual(await h.rpc("turn.undo", request), restored);
      assert.deepEqual(h.times(), after);
    } else if (expected === "committed") {
      assert.equal((await h.rollback()).files?.total, 2);
      assert.deepEqual(h.times(), snapshot);
      h.send("main");
    } else {
      assert.equal(h.row().status, "aborted");
      assert.equal(h.row().outcome_detail, "not_started");
      assert.ok((await h.preview()).files);
    }
    assert.equal(h.row().backup_ref, null);
    assert.equal(existsSync(h.backup), false);
  });
}

test("restore binds the preview to actor, grant version and expiry and discards old previews on restart", async (t) => {
  const h = await setup(t);
  const before = h.times();
  const db = h.host.db;
  const row = h.row();
  db.prepare("UPDATE restore_plans SET actor_id='other' WHERE plan_id=?").run(h.planId);
  await assert.rejects(h.rollback(), { reason: "restore_stale" });
  db.prepare("UPDATE restore_plans SET actor_id=?, auth_version=auth_version+1 WHERE plan_id=?").run(
    row.actor_id,
    h.planId,
  );
  await assert.rejects(h.rollback(), { reason: "restore_stale" });
  db.prepare("UPDATE restore_plans SET auth_version=?,expires_at=? WHERE plan_id=?").run(
    row.auth_version,
    Date.now() - 1,
    h.planId,
  );
  await assert.rejects(h.rollback(), { reason: "restore_expired" });
  const fresh = (await h.preview()).files!;
  await h.restart();
  assert.equal(h.host.orchestrator.restorePlans.find(fresh.planId)?.status, "aborted");
  assert.deepEqual(h.times(), before);
});

test("missing checkout on restart freezes the original workspace and its subfolders", async (t) => {
  const h = await setup(t, async (phase) => {
    if (phase === "verified") throw new RestoreCrash();
  });
  await assert.rejects(h.rollback());
  renameSync(h.repo, h.repo + "-away");
  await h.restart();
  assert.equal(await h.status(), "unknown");
  assert.equal((await h.preview()).frozenRestore?.status, "unknown");
  assert.ok(existsSync(h.backup));
  assert.throws(() => h.send("nested"), { code: "restore_frozen" });
  assert.equal(existsSync(h.repo), false);
});

test("a receipt takes priority over a writing marker without replaying the operation", async (t) => {
  const h = await setup(t, async (phase) => {
    if (phase === "committed") throw new RestoreCrash();
  });
  await assert.rejects(h.rollback());
  h.host.db.prepare("UPDATE restore_plans SET status='writing' WHERE plan_id=?").run(h.planId);
  h.write("one", "external");
  const snapshot = h.times();
  await h.restart();
  assert.equal(h.row().status, "committed");
  assert.equal(existsSync(h.backup), false);
  assert.equal((await h.rollback()).files?.total, 2);
  assert.deepEqual(h.times(), snapshot);
});

test("both frozen previews reflect device ownership, write access and admin override", async (t) => {
  const h = await setup(t, async (phase) => {
    if (phase === "verified") throw new RestoreCrash();
  });
  await assert.rejects(h.rollback());
  await h.restart();
  assert.equal((await h.preview()).frozenRestore?.canResolve, true);
  for (const scopes of [["read"], ["read", "write"], ["read", "admin"], ["read", "write", "admin"]] as const) {
    const { pairingCode } = await h.rpc("auth.createPairing", {
      subjectId: "viewer",
      scopes: [...scopes],
      ttlMs: 60000,
    });
    const response = await fetch(`http://127.0.0.1:${h.host.port}${PAIR_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pairingCode, deviceId: "viewer", deviceName: "Viewer" }),
    });
    const grant = SessionResponse.parse(await response.json());
    const peer = await TestSocket.resume(h.host.port, grant.sessionToken);
    try {
      for (const method of ["restore.frozen", "thread.rollbackPreview"] as const) {
        const result = await peer.request(method, { threadId: "main", fromTurnId: h.fromTurnId });
        assert.equal(result.type, "response");
        assert.equal(RpcMethods[method].result.parse(result.result).frozenRestore?.canResolve, scopes.length === 3);
      }
    } finally {
      peer.close();
    }
  }
});

test("a failed SQLite commit keeps the conversation and backups, stopping without reverse writes", async (t) => {
  const h = await setup(t);
  h.host.db.exec(`CREATE TRIGGER fail_restore BEFORE UPDATE OF status ON restore_plans WHEN NEW.status='committed'
    BEGIN SELECT RAISE(ABORT,'test transaction failure'); END`);
  await assert.rejects(h.rollback(), { reason: "restore_frozen" });
  assert.equal(await h.status(), "partial");
  assert.ok(h.host.orchestrator.readModel.turn(h.fromTurnId));
  assert.deepEqual(h.contents(), ["before", "before"]);
  assert.ok(existsSync(h.backup));
  assert.equal(h.host.orchestrator.receipt(h.row().command_id!), undefined);
});

test("a frozen workspace remains discoverable after a conversation-only rollback removes the last turn", async (t) => {
  const h = await setup(t, async (phase) => {
    if (phase === "verified") throw new RestoreCrash();
  });
  await assert.rejects(h.rollback());
  await h.restart();
  const threadId = "main";
  await h.rpc("thread.rollback", {
    threadId,
    fromTurnId: h.fromTurnId,
    planId: null,
    operationId: randomUUID(),
    scope: (await h.preview()).scope,
  });
  assert.equal(h.host.orchestrator.readModel.latestTurn(threadId), undefined);
  assert.throws(() => h.send(threadId), { code: "restore_frozen" });
  const { frozenRestore } = await h.rpc("restore.frozen", { threadId });
  assert.equal(frozenRestore?.planId, h.planId);
  assert.equal(frozenRestore.affectedFiles.length, 2);
  await h.rpc("restore.resolveFrozen", { planId: frozenRestore.planId, commandId: randomUUID() });
  assert.equal((await h.rpc("restore.frozen", { threadId })).frozenRestore, null);
  h.send(threadId);
});

for (const point of ["writing", "verified", "beforeCommit"] as const) {
  test(`a same-commit branch switch at ${point} stops further restore writes and commit`, async (t) => {
    const h = await setup(t, async (phase) => {
      if (phase === point) execFileSync("git", ["switch", "-q", "-c", "switched"], { cwd: h.repo });
    });
    await assert.rejects(h.rollback(), { reason: "restore_frozen" });
    assert.ok(h.host.orchestrator.readModel.turn(h.fromTurnId));
    assert.deepEqual(h.contents(), [
      point === "writing" ? h.fromTurnId : "before",
      point === "beforeCommit" ? "before" : h.fromTurnId,
    ]);
    assert.ok(existsSync(h.backup));
  });
}

test("persistent SQLite errors after writing keep the checkout blocked until reconciliation", async (t) => {
  const h = await setup(t);
  h.host.db
    .exec(`CREATE TRIGGER fail_step BEFORE UPDATE OF step_state ON restore_plan_files WHEN NEW.step_state IN ('written','failed')
   BEGIN SELECT RAISE(ABORT,'test progress failure'); END;
   CREATE TRIGGER fail_final BEFORE UPDATE OF status ON restore_plans WHEN NEW.status='partial'
   BEGIN SELECT RAISE(ABORT,'test journal failure'); END;`);
  await assert.rejects(h.rollback());
  assert.deepEqual(h.contents(), ["before", h.fromTurnId]);
  h.host.db.exec("DROP TRIGGER fail_step;DROP TRIGGER fail_final");
  assert.throws(() => h.send("nested"), { code: "restore_frozen" });
  assert.equal((await h.preview()).files, null);
  assert.ok(existsSync(h.backup));
  await h.restart();
  assert.equal(await h.status(), "partial");
});

test("moving a frozen checkout does not permit writes through a newly mounted nested project", async (t) => {
  const h = await setup(t, async (phase) => {
    if (phase === "verified") throw new RestoreCrash();
  });
  await assert.rejects(h.rollback());
  await h.restart();
  const moved = h.repo + "-moved";
  renameSync(h.repo, moved);
  const dispatch = (command: Command) => h.host.orchestrator.dispatch({ commandId: randomUUID(), command });
  dispatch({ type: "project.create", projectId: "moved", name: "moved", path: join(moved, "sub") });
  dispatch({ type: "thread.create", threadId: "moved", projectId: "moved", title: "", ...THREAD_DEFAULTS });
  assert.throws(() => h.send("moved"), { code: "restore_frozen" });
});
