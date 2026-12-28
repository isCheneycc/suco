import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { requestTarget, RpcMethods, type Command, type RpcParams, type Workspace } from "@suco/protocol";
import { createRpcHandlers } from "../api/rpc.ts";
import { Checkpoints } from "../checkpoints/checkpoints.ts";
import { FileIndex } from "../files/fileIndex.ts";
import { SucoTools } from "../delegation/tools.ts";
import { FakeAdapter } from "../harnesses/fake/adapter.ts";
import { startHost } from "../host.ts";
import { makeTempDir } from "../temp.ts";
import { confirm, THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { newSecret, TestSocket } from "../testing/hostClient.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { assertManagedCheckout, fileKeys, overlap, resolveCheckout } from "./checkoutIdentity.ts";
import { Worktrees } from "./worktree.ts";
import { CommonRepoGate } from "./worktreeGit.ts";

const log = () => {};
async function setup(t: TestContext) {
  const dataDir = realpathSync(makeTempDir("suco-worktrees-"));
  const repo = join(dataDir, "repo");
  mkdirSync(repo);
  const secret = newSecret();
  const start = () =>
    startHost({
      databasePath: join(dataDir, "test.sqlite"),
      mode: "daemon",
      portBase: 0,
      secret,
      adapters: () => [new FakeAdapter(), new FakeAdapter({ provider: "codex" })],
      quotaIntervalMs: 0,
      log,
    });
  const host = await start();
  let current = host;
  t.after(async () => {
    await current.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const { db, orchestrator: o, processes, sessions, providers } = host;
  const git = async (cwd: string, ...args: string[]) => {
    const r = await current.processes.run({ cwd, command: "git", args, label: "worktree test", timeoutMs: 10000 });
    assert.equal(r.code, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = async (cwd: string, name: string, value: string) => {
    writeFileSync(join(cwd, name), value);
    await git(cwd, "add", "--", name);
    await git(cwd, "commit", "-qm", value);
    return git(cwd, "rev-parse", "HEAD");
  };
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "user.name", "test");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "commit.gpgsign", "false");
  const base = await commit(repo, "file", "initial");
  const run = (command: Command) => o.dispatch({ commandId: randomUUID(), command });
  const thread = (threadId: string, workspaceId?: string, projectId = "p") =>
    run({ type: "thread.create", projectId, threadId, title: "", workspaceId, ...THREAD_DEFAULTS });
  run({ type: "project.create", projectId: "p", name: "p", path: repo });
  const read = o.readModel;
  const local = read.requireWorkspace(read.project("p")!.defaultWorkspaceId);
  const checkpoints = new Checkpoints({ supervisor: processes, environmentId: o.environmentId, log });
  const worktrees = new Worktrees({
    db,
    processes,
    orchestrator: o,
    restoreGate: sessions.restoreGate,
    checkpoints,
    dataDir,
  });
  const files = new FileIndex({ supervisor: processes });
  const rpc = createRpcHandlers(o, providers, sessions, { worktrees, checkpoints, files });
  const tools = new SucoTools({ orchestrator: o, providers, worktrees, log });
  const create = (overrides: Partial<RpcParams<"worktree.create">> = {}) =>
    rpc["worktree.create"]({ commandId: randomUUID(), projectId: "p", ...overrides });
  const deliver = (w: Workspace, overrides: Partial<RpcParams<"worktree.deliver">> = {}) =>
    rpc["worktree.deliver"]({ workspaceId: w.id, commandId: randomUUID(), strategy: "fast_forward", ...overrides });
  const remove = (w: Workspace, overrides: Partial<RpcParams<"worktree.remove">> = {}) =>
    rpc["worktree.remove"]({ workspaceId: w.id, commandId: randomUUID(), ...overrides });
  const list = () => rpc["worktree.list"]({ projectId: "p" });
  const freeze = (workspace: Workspace) => {
    const { planId } = o.restorePlans.prepare(
      { workspace, threadId: "t", fromTurnId: "turn", kind: "turn_undo", scope: "x", actorId: "a", authVersion: 1 },
      { identity: resolveCheckout(workspace), path: workspace.path, head: base, fileCount: 0 },
      "[]",
      [],
    );
    db.prepare("UPDATE restore_plans SET command_id=plan_id,operation_id=plan_id,status='partial' WHERE plan_id=?").run(
      planId,
    );
    return () => o.restorePlans.resolve(planId, () => {});
  };
  const restart = async () => {
    await current.close();
    current = await start();
    return current;
  };
  const send = (threadId: string) => run({ type: "thread.sendMessage", threadId, messageId: randomUUID(), text: "go" });
  return {
    host,
    adapter: providers.adapter("claude") as FakeAdapter,
    worktrees,
    db,
    read,
    local,
    run,
    thread,
    send,
    repo,
    secret,
    base,
    git,
    commit,
    checkpoints,
    tools,
    rpc,
    create,
    deliver,
    remove,
    list,
    freeze,
    restart,
    dataDir,
  };
}

test("shared turns stay concurrent, explicit bindings isolate files, touch identities and frozen plans", async (t) => {
  const h = await setup(t);
  h.thread("one");
  h.thread("two");
  h.send("one");
  h.send("two");
  assert.deepEqual(
    h.read.activeTurns().map((turn) => turn.workspaceId),
    [h.local.id, h.local.id],
  );
  const { workspace: w, checkoutId } = await h.create({ name: "../../never-used" });
  assert.equal(w.path, join(h.dataDir, "worktrees", h.local.environmentId, w.id));
  assert.equal(resolveCheckout(w).checkoutId, checkoutId);
  assert.notEqual(checkoutId, resolveCheckout(h.local).checkoutId);
  assert.equal(overlap(resolveCheckout(w), resolveCheckout(h.local)), false);
  assert.notDeepEqual(fileKeys(resolveCheckout(w), ["file"]), fileKeys(resolveCheckout(h.local), ["file"]));
  await assert.rejects(h.deliver(w), { code: "active_turns" });
  const resolve = h.freeze(h.local);
  assert.equal((await h.list())[0]?.frozenRestore, false);
  h.thread("isolated", w.id);
  h.send("isolated");
  assert.equal(h.read.activeTurn("isolated")?.workspaceId, w.id);
  writeFileSync(join(w.path, "file"), "isolated");
  assert.equal(readFileSync(join(h.repo, "file"), "utf8"), "initial");
  assert.deepEqual((await h.list())[0]?.boundThreadIds, ["isolated"]);
  await assert.rejects(h.remove(w), { code: "workspace_in_use" });
  resolve();
});

test("named Worktree pins the chosen commit, replays its receipt and leaves uncommitted edits in the source", async (t) => {
  const h = await setup(t);
  writeFileSync(join(h.repo, "file"), "local edit");
  const args = { commandId: randomUUID(), baseRef: h.base, branch: "suco/improve-login-layout" };
  const first = await h.create(args);
  assert.equal(first.workspace.branch, args.branch);
  assert.deepEqual(await h.create(args), first);
  assert.equal(readFileSync(join(first.workspace.path, "file"), "utf8"), "initial");
  assert.equal(readFileSync(join(h.repo, "file"), "utf8"), "local edit");
  await assert.rejects(h.create({ branch: args.branch }), { code: "branch_exists" });
  assert.equal((await h.list()).length, 1);
  h.thread("bound", first.workspace.id);
  assert.equal(h.read.thread("bound")?.workspaceId, first.workspace.id);
});

test("invalid isolation never binds a default, including delegate_task and cross-project requests", async (t) => {
  const h = await setup(t);
  const plain = join(h.dataDir, "plain");
  mkdirSync(plain);
  h.run({ type: "project.create", projectId: "plain", name: "plain", path: plain });
  await assert.rejects(h.create({ projectId: "plain" }), { code: "not_git_repository" });
  await assert.rejects(h.create({ baseRef: "missing" }), { code: "invalid_base_ref" });
  await assert.rejects(h.create({ branch: "main" }), { code: "branch_exists" });
  await assert.rejects(h.create({ branch: "invalid name" }), { code: "invalid_branch" });
  assert.throws(() => h.thread("t", "missing"), { code: "invalid_workspace" });
  assert.throws(() => h.thread("t", h.local.id, "plain"), { code: "invalid_workspace" });
  h.thread("p");
  await h.host.providers.refresh("codex");
  const args = {
    task: "work",
    target: { provider: "codex", model: "gpt" },
    workspaceMode: "worktree",
    clientRequestId: "first",
  };
  await assert.rejects(h.tools.call("p", "delegate_task", { ...args, projectId: "plain" }), /not_git_repository/);
  assert.equal(h.read.tasks().length, 0);
  assert.equal(h.read.threads().length, 1);
  assert.equal(await h.git(h.repo, "status", "--porcelain"), "");
  const result = (await h.tools.call("p", "delegate_task", args)) as { childThreadId: string };
  const child = h.read.thread(result.childThreadId)!;
  assert.equal(h.read.requireWorkspace(child.workspaceId).managed, true);
  assert.deepEqual(await h.tools.call("p", "delegate_task", args), result);
  assert.equal((await h.list()).length, 1);
  await assert.rejects(h.tools.call("p", "delegate_task", { ...args, workspaceMode: "shared" }), /command_conflict/);
});

test("authenticated RPCs replay exact results and never remove a replacement directory", async (t) => {
  const h = await setup(t);
  const socket = await TestSocket.open(h.host.port, h.secret);
  t.after(() => socket.close());
  const args = { commandId: "create", projectId: "p", branch: "isolated" };
  const response = await socket.request("worktree.create", args);
  assert.equal(response.type, "response", JSON.stringify(response));
  const result = RpcMethods["worktree.create"].result.parse(response.result);
  const w = result.workspace;
  const repeated = await socket.request("worktree.create", args);
  assert.equal(repeated.type, "response");
  assert.deepEqual(repeated.result, result);
  const different = await socket.request("worktree.create", { ...args, branch: "different" });
  assert.equal(different.type, "responseError");
  assert.equal(different.error.reason, "command_conflict");
  await assert.rejects(h.create(args), { code: "command_conflict" });
  const head = await h.commit(w.path, "new", "new");
  const delivered = await h.deliver(w, { commandId: "deliver" });
  assert.equal(delivered.deliveredCommit, head);
  assert.equal(await h.git(h.repo, "rev-parse", "HEAD"), head);
  assert.deepEqual(await h.deliver(w, { commandId: "deliver" }), delivered);
  assert.equal((await h.deliver(w)).status, "nothing_to_deliver");
  assert.equal(await h.checkpoints.save(w.path, "orphan"), true);
  assert.match(await h.git(h.repo, "for-each-ref", "refs/suco/checkpoints"), /refs\/suco/);
  const params = { commandId: "remove", deleteBranch: true };
  const removed = await h.remove(w, params);
  assert.deepEqual(removed, { workspaceId: w.id, removed: true, branchDeleted: false });
  assert.equal(await h.git(h.repo, "rev-parse", "refs/heads/" + w.branch), head);
  assert.equal(await h.git(h.repo, "for-each-ref", "refs/suco/checkpoints"), "");
  assert.equal(existsSync(w.path), false);
  assert.deepEqual(
    (await h.git(h.repo, "worktree", "list", "--porcelain")).split("\n").filter((line) => line.startsWith("worktree ")),
    ["worktree " + h.repo],
  );
  assert.throws(() => h.thread("missing", w.id), { code: "invalid_workspace" });
  mkdirSync(w.path);
  writeFileSync(join(w.path, "keep"), "user");
  assert.deepEqual(await h.remove(w, params), removed);
  assert.deepEqual(await h.deliver(w, { commandId: "deliver" }), delivered);
  await assert.rejects(h.remove(w, { ...params, deleteBranch: false }), { code: "command_conflict" });
  assert.equal(readFileSync(join(w.path, "keep"), "utf8"), "user");
});

test("dirty, frozen, bound, unmanaged and unmerged worktrees stop cleanup and delivery", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  await assert.rejects(h.remove(h.local, { allowUnmerged: true }), { code: "not_managed_worktree" });
  for (const target of [w, h.local]) {
    const release = h.freeze(target);
    await assert.rejects(h.deliver(w), { code: "restore_frozen" });
    if (target === w) await assert.rejects(h.remove(w), { code: "restore_frozen" });
    release();
    writeFileSync(join(target.path, "untracked"), "user");
    await assert.rejects(h.deliver(w), { code: target === w ? "dirty_worktree" : "target_dirty" });
    if (target === w) {
      assert.equal((await h.list())[0]?.untrackedCount, 1);
      await assert.rejects(h.remove(w, { allowUnmerged: true }), { code: "dirty_worktree" });
    }
    unlinkSync(join(target.path, "untracked"));
  }
  await assert.rejects(h.deliver(w, { targetBranch: "missing" }), { code: "target_branch_unavailable" });
  writeFileSync(join(w.path, "file"), "modified");
  await assert.rejects(h.remove(w), { code: "dirty_worktree" });
  await h.git(w.path, "add", "file");
  await assert.rejects(h.remove(w), { code: "dirty_worktree" });
  await h.git(w.path, "commit", "-qm", "modified");
  await assert.rejects(h.remove(w), { code: "unmerged_commits" });
  h.thread("bound", w.id);
  const delivered = await h.deliver(w, { removeAfter: true });
  assert.equal(delivered.removed, false);
  assert.deepEqual(delivered.cleanupBlockedReasons, ["workspace_in_use"]);
  h.send("bound");
  await assert.rejects(h.deliver(w), { code: "active_turns" });
});

for (const strategy of ["merge", "cherry_pick"] as const) {
  test(strategy + " conflict aborts cleanly, persists conflict barrier and never cleans up", async (t) => {
    const h = await setup(t);
    const { workspace: w } = await h.create();
    await h.commit(w.path, "file", "worktree");
    const before = await h.commit(h.repo, "file", "main");
    const result = await h.deliver(w, { strategy, removeAfter: true, deleteBranch: true });
    assert.equal(result.status, "conflict");
    assert.deepEqual(result.conflicts, ["file"]);
    assert.equal(await h.git(h.repo, "rev-parse", "HEAD"), before);
    assert.equal(await h.git(h.repo, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(h.repo, "file"), "utf8"), "main");
    assert.equal(readFileSync(join(w.path, "file"), "utf8"), "worktree");
    await assert.rejects(h.remove(w, { allowUnmerged: true }), { code: "delivery_conflict" });
    assert.equal(h.db.prepare("SELECT status FROM worktree_operations WHERE kind='deliver'").get()?.status, "conflict");
  });
  test(strategy + " delivers diverged commits and honors retention", async (t) => {
    const h = await setup(t);
    const { workspace: w } = await h.create();
    await h.commit(w.path, "feature", "feature");
    await h.commit(h.repo, "main", "main");
    await h.rpc["worktree.retain"]({ workspaceId: w.id, commandId: "keep" });
    const result = await h.deliver(w, { strategy, removeAfter: true });
    assert.equal(result.status, "delivered");
    assert.deepEqual(result.cleanupBlockedReasons, ["worktree_retained"]);
    assert.equal(readFileSync(join(h.repo, "feature"), "utf8"), "feature");
    assert.equal((await h.deliver(w, { strategy })).status, "nothing_to_deliver");
    assert.equal(h.read.workspace(w.id)?.deliveryState, "retained");
    await h.remove(w);
  });
}

test("same repository creations and deliveries serialize, other repositories run independently", async (t) => {
  const gate = new CommonRepoGate();
  let free!: () => void;
  const wait = new Promise<void>((r) => {
    free = r;
  });
  let entered = false;
  const first = gate.run("a", () => wait);
  const second = gate.run("a", async () => {
    entered = true;
  });
  await gate.run("b", async () => {
    assert.equal(entered, false);
    free();
  });
  await Promise.all([first, second]);
  assert.equal(entered, true);
  const h = await setup(t);
  const [a, b, retry] = await Promise.all([
    h.create({ commandId: "a" }),
    h.create({ commandId: "b" }),
    h.create({ commandId: "a" }),
  ]);
  assert.deepEqual(retry, a);
  assert.notEqual(a.checkoutId, b.checkoutId);
  await h.commit(a.workspace.path, "a", "first");
  await h.commit(b.workspace.path, "b", "second");
  const results = await Promise.all(
    [a, b].map((x) => h.deliver(x.workspace, { strategy: "merge", removeAfter: true, deleteBranch: true })),
  );
  for (const r of results) assert.deepEqual([r.status, r.removed, r.branchDeleted], ["delivered", true, false]);
  for (const { branch } of [a, b]) assert.ok(await h.git(h.repo, "rev-parse", "--verify", "refs/heads/" + branch));
  assert.equal((await h.list()).length, 0);
  assert.equal(readFileSync(join(h.repo, "a"), "utf8"), "first");
  assert.equal(readFileSync(join(h.repo, "b"), "utf8"), "second");
});

test("changed paths and ignored files survive removal, including requests to delete the branch", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  await h.commit(w.path, ".gitignore", "secret");
  writeFileSync(join(w.path, "secret"), "keep");
  await assert.rejects(h.remove(w, { allowUnmerged: true }), { code: "ignored_files" });
  const moved = w.path + "-moved";
  renameSync(w.path, moved);
  symlinkSync(moved, w.path);
  await assert.rejects(h.remove(w, { allowUnmerged: true }), { code: "not_managed_worktree" });
  assert.equal(readFileSync(join(moved, "secret"), "utf8"), "keep");
});

test("startup reconciles completed Git adds, empty folders and unknown user files without retrying mutations", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create({ commandId: "complete" });
  h.db.exec(
    "DELETE FROM command_receipts WHERE command_id='complete';DELETE FROM workspaces WHERE kind='worktree';UPDATE worktree_operations SET status='pending' WHERE command_id='complete'",
  );
  const paths = ["empty", "unknown"].map((name) => {
    const id = randomUUID();
    const path = join(h.dataDir, "worktrees", w.environmentId, id);
    mkdirSync(path);
    h.db
      .prepare(
        "INSERT INTO worktree_operations(operation_id,command_id,environment_id,workspace_id,kind,target_path,status,actor_id,created_at,updated_at) VALUES(?,?,?,?,'create',?,'pending','host',1,1)",
      )
      .run(id, name, w.environmentId, id, path);
    return path;
  });
  writeFileSync(join(paths[1]!, "user"), "keep");
  const host = await h.restart();
  assert.equal(host.orchestrator.readModel.requireWorkspace(w.id).checkoutId, w.checkoutId);
  assert.equal(host.db.prepare("SELECT count(*) AS n FROM worktree_operations WHERE status='pending'").get()?.n, 0);
  assert.equal(existsSync(paths[0]!), false);
  assert.equal(readFileSync(join(paths[1]!, "user"), "utf8"), "keep");
});

test("R1-1: a parent downgrade during creation changes inherited permissions and gates explicit elevation", async (t) => {
  const h = await setup(t);
  await h.host.providers.refresh("codex");
  h.thread("p");
  h.run({ type: "settings.update", patch: { delegationPermission: "inherit" } });
  for (const requested of [undefined, "full"]) {
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "full" });
    const pending = h.tools.call("p", "delegate_task", {
      task: "work",
      target: { provider: "codex", model: "gpt" },
      workspaceMode: "worktree",
      permissionMode: requested,
    });
    h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
    const result = (await pending) as { taskId: string; childThreadId: string };
    if (requested) {
      assert.equal(h.read.task(result.taskId)?.status, "pending_approval");
      assert.equal(h.read.thread(result.childThreadId), undefined);
    } else assert.equal(h.read.thread(result.childThreadId)?.permissionMode, "ask");
  }
});

test("R1-2: completing a turn with a queued successor survives pending delivery", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  h.thread("p");
  h.send("p");
  await h.host.sessions.idle();
  const turnId = h.read.activeTurn("p")!.id;
  h.send("p");
  const pending = h.deliver(w);
  await Promise.resolve();
  assert.equal(h.db.prepare("SELECT status FROM worktree_operations WHERE kind='deliver'").get()?.status, "pending");
  const refused = assert.rejects(pending, { code: "active_turns" });
  try {
    h.run({ type: "turn.markCompleted", threadId: "p", turnId, status: "completed", usage: null, error: null });
    assert.equal(h.read.turn(turnId)?.status, "completed");
    assert.equal(h.read.activeTurn("p")?.ordinal, 2);
  } finally {
    await refused;
  }
});

test("R1-3: nested projects cannot silently expand to a full repository checkout", async (t) => {
  const h = await setup(t);
  const sub = join(h.repo, "apps", "web");
  mkdirSync(sub, { recursive: true });
  await h.commit(h.repo, "apps/web/index", "nested");
  h.run({ type: "project.create", projectId: "nested", name: "nested", path: sub });
  await assert.rejects(h.create({ projectId: "nested" }), { code: "invalid_workspace" });
  assert.equal(await h.git(h.repo, "branch", "--format=%(refname:short)"), "main");
  assert.equal(h.read.workspaces().length, 2);
});

test("R1-4: incremental cherry-pick leaves prior changes reverted on the target alone", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  await h.commit(h.repo, "main", "diverge");
  await h.commit(w.path, "a", "first");
  await h.deliver(w, { strategy: "cherry_pick" });
  await h.git(h.repo, "rm", "a");
  await h.git(h.repo, "commit", "-qm", "intentionally remove a");
  await h.commit(w.path, "b", "second");
  const delivered = await h.deliver(w, { strategy: "cherry_pick" });
  assert.equal(delivered.status, "delivered");
  assert.equal(existsSync(join(h.repo, "a")), false);
  assert.equal(readFileSync(join(h.repo, "b"), "utf8"), "second");
});

test("R1-5: unknown outcome between Git conflict and receipt remains a cleanup barrier across restart", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  await h.commit(h.repo, "file", "target");
  await h.commit(w.path, "file", "isolated");
  await h.deliver(w, { strategy: "merge", commandId: "conflict" });
  h.db.exec(`DELETE FROM command_receipts WHERE command_id='conflict';
    UPDATE worktree_operations SET status='pending',result_json=json_set(json_remove(result_json,'$.delivery','$.result'),'$.executing',json('true')) WHERE command_id='conflict'`);
  const host = await h.restart();
  const { orchestrator, processes, sessions, db } = host;
  const worktrees = new Worktrees({
    orchestrator,
    processes,
    db,
    restoreGate: sessions.restoreGate,
    dataDir: h.dataDir,
    checkpoints: new Checkpoints({ supervisor: processes, environmentId: host.environmentId, log }),
  });
  const rpc = createRpcHandlers(orchestrator, host.providers, sessions, { worktrees });
  await assert.rejects(
    rpc["worktree.remove"]({ workspaceId: w.id, commandId: "remove", allowUnmerged: true, deleteBranch: true }),
    { code: "delivery_conflict" },
  );
  assert.equal(readFileSync(join(w.path, "file"), "utf8"), "isolated");
});

test("R1-6: a branch moved during removal keeps its new tip", async (t) => {
  const h = await setup(t);
  const { workspace: w, branch } = await h.create();
  const other = await h.commit(h.repo, "file", "new tip");
  const supervisor = h.host.processes;
  const run = supervisor.run.bind(supervisor);
  let moved = false;
  supervisor.run = async (req) => {
    const result = await run(req);
    if (!moved && req.args?.includes("worktree") && req.args.includes("remove")) {
      moved = true;
      await h.git(h.repo, "update-ref", "refs/heads/" + branch, other);
    }
    return result;
  };
  const result = await h.remove(w, { deleteBranch: true, allowUnmerged: true });
  assert.equal(moved, true);
  assert.equal(result.branchDeleted, false);
  assert.equal(await h.git(h.repo, "rev-parse", "refs/heads/" + branch), other);
});

test("R1-6: a checkout that took the branch after removal protects the ref", async (t) => {
  const h = await setup(t);
  const { workspace: w, branch } = await h.create();
  const supervisor = h.host.processes;
  const run = supervisor.run.bind(supervisor);
  const other = join(h.dataDir, "other");
  supervisor.run = async (req) => {
    const result = await run(req);
    if (req.args?.includes("worktree") && req.args.includes("remove") && result.code === 0) {
      await h.git(h.repo, "worktree", "add", "-q", other, branch);
    }
    return result;
  };
  const result = await h.remove(w, { deleteBranch: true, allowUnmerged: true });
  assert.equal(result.branchDeleted, false);
  assert.equal(await h.git(other, "rev-parse", "HEAD"), h.base);
});

test("R1-4: an empty delivery cannot erase the last successful cherry-pick boundary", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  await h.commit(h.repo, "main", "diverge");
  const a = await h.commit(w.path, "a", "first");
  await h.deliver(w, { strategy: "cherry_pick" });
  await h.git(h.repo, "rm", "a");
  await h.git(h.repo, "commit", "-qm", "intentionally remove a");
  await h.git(w.path, "reset", "--hard", h.base);
  for (const strategy of ["cherry_pick", "fast_forward", "merge"] as const)
    await assert.rejects(h.deliver(w, { strategy }), { code: "worktree_failed" });
  await h.git(w.path, "reset", "--hard", a);
  await h.commit(w.path, "b", "second");
  await h.deliver(w, { strategy: "cherry_pick" });
  assert.equal(existsSync(join(h.repo, "a")), false);
  assert.equal(readFileSync(join(h.repo, "b"), "utf8"), "second");
});

test("R1-6: an external checkout switching during removal cannot lose its branch", async (t) => {
  const h = await setup(t);
  const { workspace: w, branch } = await h.create();
  const other = join(h.dataDir, "other");
  await h.git(h.repo, "worktree", "add", "-q", "-b", "other", other);
  const supervisor = h.host.processes;
  const run = supervisor.run.bind(supervisor);
  let injected = false;
  supervisor.run = async (req) => {
    const result = await run(req);
    if (!injected && req.args?.includes("worktree") && req.args.includes("remove")) {
      injected = true;
      await h.git(other, "switch", "-q", branch);
    }
    return result;
  };
  const result = await h.remove(w, { deleteBranch: true, allowUnmerged: true });
  assert.equal(injected, true);
  assert.equal(result.branchDeleted, false);
  assert.equal(await h.git(other, "rev-parse", "HEAD"), h.base);
});

test("R1-4: recovery does not advance the delivery boundary for an unvalidated operation", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  await h.commit(h.repo, "main", "diverge");
  const a = await h.commit(w.path, "a", "first");
  await h.deliver(w, { strategy: "cherry_pick" });
  await h.git(h.repo, "rm", "a");
  await h.git(h.repo, "commit", "-qm", "remove a");
  await h.git(w.path, "reset", "--hard", h.base);
  // Replay a crash after recording the two tips, before validating continuity or starting Git.
  const before = await h.git(h.repo, "rev-parse", "HEAD");
  const evidence = {
    digest: "0".repeat(64),
    head: h.base,
    before,
    targetBranch: "main",
    targetCheckoutId: resolveCheckout(h.local).checkoutId,
  };
  h.db
    .prepare(`INSERT INTO worktree_operations(operation_id,command_id,environment_id,workspace_id,source_workspace_id,common_git_dir_key,kind,branch,base_ref,target_branch,target_path,status,result_json,actor_id,created_at,updated_at)
 SELECT 'interrupted','interrupted',environment_id,workspace_id,source_workspace_id,common_git_dir_key,'deliver',branch,base_ref,target_branch,target_path,'pending',?,actor_id,created_at,updated_at FROM worktree_operations WHERE kind='deliver'`)
    .run(JSON.stringify(evidence));
  await h.commit(h.repo, "c", "unrelated");
  const host = await h.restart();
  assert.equal(
    host.db.prepare("SELECT status FROM worktree_operations WHERE command_id='interrupted'").get()?.status,
    "failed",
  );
  await h.git(w.path, "reset", "--hard", a);
  await h.commit(w.path, "b", "second");
  const socket = await TestSocket.open(host.port, h.secret);
  try {
    const delivery = await socket.request("worktree.deliver", {
      workspaceId: w.id,
      commandId: "next",
      strategy: "cherry_pick",
    });
    assert.equal(delivery.type, "response", JSON.stringify(delivery));
    assert.equal(existsSync(join(h.repo, "a")), false);
    assert.equal(readFileSync(join(h.repo, "b"), "utf8"), "second");
  } finally {
    socket.close();
  }
});

test("R1-6: allowing unmerged removal preserves the only branch pointing at the commit", async (t) => {
  const h = await setup(t);
  const { workspace: w, branch } = await h.create();
  const tip = await h.commit(w.path, "important", "only copy");
  const params = { commandId: "keep-tip", deleteBranch: true, allowUnmerged: true };
  const result = await h.remove(w, params);
  assert.deepEqual(result, { workspaceId: w.id, removed: true, branchDeleted: false });
  assert.equal(await h.git(h.repo, "rev-parse", "refs/heads/" + branch), tip);
  const other = join(h.dataDir, "late");
  await h.git(h.repo, "worktree", "add", "--no-checkout", other, branch);
  assert.deepEqual(await h.remove(w, params), result);
  assert.equal(await h.git(other, "rev-parse", "HEAD"), tip);
});

for (const kind of ["remove", "deliver"] as const) {
  test("R1-6: interrupted " + kind + " cleanup never claims an external ref deletion", async (t) => {
    const h = await setup(t);
    const { workspace: w, branch } = await h.create();
    const evidence = {
      digest: "0".repeat(64),
      removing: true,
      head: h.base,
      targetBranch: "main",
      targetCheckoutId: resolveCheckout(h.local).checkoutId,
      delivery:
        kind === "deliver"
          ? { status: "nothing_to_deliver", deliveredCommit: h.base, targetBranch: "main" }
          : undefined,
    };
    h.db
      .prepare(`INSERT INTO worktree_operations(operation_id,command_id,environment_id,workspace_id,source_workspace_id,common_git_dir_key,kind,branch,base_ref,target_branch,target_path,status,result_json,actor_id,created_at,updated_at)
 SELECT 'interrupted','interrupted',environment_id,workspace_id,source_workspace_id,common_git_dir_key,?,branch,base_ref,target_branch,target_path,'pending',?,actor_id,created_at,updated_at FROM worktree_operations WHERE kind='create'`)
      .run(kind, JSON.stringify(evidence));
    await h.git(h.repo, "worktree", "remove", "--", w.path);
    await h.git(h.repo, "branch", "-d", "--", branch);
    const host = await h.restart();
    const receipt = host.db.prepare("SELECT result_json FROM command_receipts WHERE command_id='interrupted'").get();
    const result = JSON.parse(String(receipt?.result_json));
    assert.equal(result.removed, true);
    assert.equal(result.branchDeleted, false);
    assert.equal(host.orchestrator.readModel.workspace(w.id), undefined);
  });
}

test("R1-6: continuous occupancy cannot exclude a new external HEAD", async (t) => {
  const h = await setup(t);
  const { workspace: w, branch } = await h.create();
  const ref = "refs/heads/" + branch;
  const claim = async (name: string) => {
    const path = join(h.dataDir, name);
    await h.git(h.repo, "worktree", "add", "--detach", "--no-checkout", path, h.base);
    await h.git(path, "symbolic-ref", "HEAD", ref);
    assert.equal(await h.git(path, "rev-parse", "HEAD"), h.base);
    return path;
  };
  // Establish a second owner before the original checkout releases this branch.
  const guard = await claim("guard");
  assert.equal(await h.git(w.path, "symbolic-ref", "HEAD"), ref);
  const external = await claim("other");
  assert.equal(await h.git(guard, "symbolic-ref", "HEAD"), ref);
  const result = await h.remove(w, { deleteBranch: true });
  assert.equal(result.branchDeleted, false);
  assert.equal(await h.git(external, "rev-parse", "HEAD"), h.base);
});

test("R1-6: a delayed external HEAD write still resolves after cleanup", async (t) => {
  const h = await setup(t);
  const { workspace: w, branch } = await h.create();
  const other = join(h.dataDir, "late");
  const ref = "refs/heads/" + branch;
  const before = await h.git(h.repo, "rev-parse", ref);
  const result = await h.remove(w, { deleteBranch: true });
  // Model an external process that already resolved the branch but hasn't
  // registered its own HEAD yet. No snapshot of known owners can see it.
  await h.git(h.repo, "worktree", "add", "--detach", "--no-checkout", other, before);
  await h.git(other, "symbolic-ref", "HEAD", ref);
  assert.equal(await h.git(other, "rev-parse", "--verify", "HEAD"), before);
  assert.equal(result.branchDeleted, false);
});

test("worktree.list isolates a missing directory and reports healthy peers", async (t) => {
  const h = await setup(t);
  const { workspace: missing } = await h.create();
  const { workspace: healthy } = await h.create();
  renameSync(missing.path, join(h.dataDir, "missing"));
  writeFileSync(join(healthy.path, "file"), "tracked");
  writeFileSync(join(healthy.path, "new"), "untracked");
  const rows = RpcMethods["worktree.list"].result.parse(await h.list());
  assert.equal(rows.length, 2);
  const broken = rows.find((row) => row.workspace.id === missing.id)!;
  assert.equal(broken.removable, false);
  assert.deepEqual(broken.blockedReasons, ["not_managed_worktree"]);
  assert.match(broken.error!, /ENOENT/);
  assert.equal(broken.changedCount, undefined);
  const peer = rows.find((row) => row.workspace.id === healthy.id)!;
  assert.equal(peer.changedCount, 2);
  assert.equal(peer.untrackedCount, 1);
  assert.deepEqual(peer.blockedReasons, ["dirty_worktree"]);
  await assert.rejects(h.remove(missing), { code: "not_managed_worktree" });
});

test("worktree.list counts a writer in a separate project linked into the tree until its turn ends", async (t) => {
  const h = await setup(t);
  const { workspace: tree } = await h.create();
  const writer = join(h.dataDir, "writer");
  mkdirSync(writer);
  symlinkSync(tree.path, join(writer, "link"));
  h.run({ type: "project.create", projectId: "peer", name: "peer", path: writer });
  h.thread("other", undefined, "peer");
  assert.equal((await h.list())[0]?.activeTurnCount, 0);
  h.send("other");
  await h.host.sessions.idle();
  const busy = (await h.list())[0]!;
  assert.equal(busy.activeTurnCount, 1);
  assert.equal(busy.removable, false);
  h.adapter.sessions.at(-1)!.reply("done");
  await h.host.sessions.idle();
  assert.equal((await h.list())[0]?.activeTurnCount, 0);
});

test("worktree.list keeps verified Git counters when another active checkout disappears", async (t) => {
  const h = await setup(t);
  const { workspace: missing } = await h.create();
  const { workspace: healthy } = await h.create();
  await h.commit(healthy.path, "file", "ahead");
  h.thread("busy", missing.id);
  h.send("busy");
  await h.host.sessions.idle();
  assert.equal(h.read.activeTurn("busy")?.workspaceId, missing.id);
  renameSync(missing.path, join(h.dataDir, "missing"));
  const rows = RpcMethods["worktree.list"].result.parse(await h.list());
  const peer = rows.find((item) => item.workspace.id === healthy.id)!;
  assert.equal(peer.aheadCount, 1);
  assert.equal(peer.dirty, false);
  assert.equal(peer.changedCount, 0);
  assert.equal(peer.removable, false);
  assert.ok(peer.blockedReasons.includes("worktree_failed"));
  assert.match(peer.error!, /ENOENT/);
  await assert.rejects(h.remove(healthy, { allowUnmerged: true }), /ENOENT/);
  await assert.rejects(h.deliver(healthy), /ENOENT/);
  assert.equal(existsSync(healthy.path), true);
  assert.equal(await h.git(h.repo, "rev-parse", "HEAD"), h.base);
});

const isolated = {
  task: "work",
  target: { provider: "codex", model: "gpt" },
  workspaceMode: "worktree",
  permissionMode: "full",
};

test("4A R1-7: delayed approval refuses a different branch at the same commit", async (t) => {
  const h = await setup(t);
  await h.host.providers.refresh("codex");
  h.thread("p");
  h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
  h.run({ type: "settings.update", patch: { delegationPermission: "inherit" } });
  await h.tools.call("p", "delegate_task", isolated);
  const pending = h.read.pendingRequests("p")[0]!;
  const w = (await h.list())[0]!.workspace;
  await h.git(w.path, "switch", "-qc", "other");
  const approve = () =>
    h.run({
      type: "request.respond",
      threadId: "p",
      requestId: pending.id,
      ...requestTarget(pending),
      answer: { kind: "approve", scope: "once" },
    });
  assert.throws(approve, { code: "invalid_workspace" });
  assert.equal(h.read.tasks()[0]!.status, "pending_approval");
  await h.git(w.path, "switch", "-q", w.branch!);
  approve();
  assert.equal(h.read.tasks()[0]!.status, "running");
});

test("4A R1-8: failed task dispatch rolls back the isolated checkout", async (t) => {
  const h = await setup(t);
  await h.host.providers.refresh("codex");
  h.thread("p");
  h.thread("thread-duplicate");
  const tools = new SucoTools({
    orchestrator: h.host.orchestrator,
    providers: h.host.providers,
    worktrees: h.worktrees,
    newId: () => "duplicate",
    log,
  });
  await assert.rejects(tools.call("p", "delegate_task", isolated), /thread_exists/);
  assert.equal((await h.list()).length, 0);
  assert.equal((await h.git(h.repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)?.length, 1);
});

test("4A R1-10: project deletion keeps the management entry until removal", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  const scope = { type: "project.delete", projectId: "p" } as const;
  const drop = () => h.run({ ...scope, confirmed: confirm([]) });
  assert.throws(drop, { code: "workspace_in_use" });
  assert.equal((await h.list())[0]?.workspace.id, w.id);
  await h.remove(w);
  drop();
  assert.equal(h.read.project("p"), undefined);
});

test("4A R1-8: an external write during failed delegation keeps a managed checkout", async (t) => {
  const h = await setup(t);
  await h.host.providers.refresh("codex");
  h.thread("p");
  const supervisor = h.host.processes;
  const run = supervisor.run.bind(supervisor);
  supervisor.run = async (req) => {
    const result = await run(req);
    if (req.args?.includes("worktree") && req.args.includes("add")) {
      const path = req.args.at(-2)!;
      writeFileSync(join(path, "user.txt"), "preserve");
      h.run({ type: "thread.archive", threadId: "p", includeChildren: false });
    }
    return result;
  };
  await assert.rejects(h.tools.call("p", "delegate_task", isolated), /no longer available/);
  assert.equal(h.read.tasks().length, 0);
  const [row] = await h.list();
  assert.ok(row?.dirty);
  assert.equal(readFileSync(join(row.workspace.path, "user.txt"), "utf8"), "preserve");
  await assert.rejects(h.remove(row.workspace), { code: "dirty_worktree" });
});

test("4A R1-7: branch is checked again after adapter preparation without a device grant", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  h.thread("p", w.id);
  h.adapter.options.startTurnGate = async () => {
    await h.git(w.path, "switch", "-qc", "other");
  };
  h.send("p");
  await h.host.sessions.idle();
  assert.equal(h.adapter.sessions[0]!.turns.length, 0);
  assert.equal(h.read.latestTurn("p")!.status, "failed");
});

test("4A R1-7: send now keeps a steer queued after a branch switch", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  h.thread("p", w.id);
  h.send("p");
  await h.host.sessions.idle();
  h.run({ type: "thread.sendMessage", threadId: "p", messageId: "next", text: "more" });
  await h.git(w.path, "switch", "-qc", "other");
  h.run({ type: "queue.sendNow", threadId: "p", messageId: "next" });
  await h.host.sessions.idle();
  assert.equal(h.adapter.sessions[0]!.steers.length, 0);
  assert.equal(h.read.queueEntry("next")?.steering, false);
});

test("4A R1-7: undo preview refuses a managed branch switched before preview", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  h.thread("p", w.id);
  h.send("p");
  await h.host.sessions.idle();
  const session = h.adapter.sessions[0]!;
  const turnId = h.read.activeTurn("p")!.id;
  writeFileSync(join(w.path, "file"), "changed");
  session.emit({
    type: "tool.completed",
    turnId: session.turnId!,
    itemId: "edit",
    tool: { kind: "file_change", changes: [{ path: "file", change: "modify" }] },
    status: "completed",
    output: "",
  });
  session.reply("done");
  await h.host.sessions.idle();
  await h.host.effects.idle();
  const preview = () => h.rpc["turn.undoPreview"]({ threadId: "p", turnId });
  assert.equal((await preview()).total, 1);
  await h.git(w.path, "switch", "-qc", "other");
  await assert.rejects(preview(), { reason: "restore_stale" });
  assert.equal(readFileSync(join(w.path, "file"), "utf8"), "changed");
});

test("4A R1-7: denying a task commits even when the automatic wake cannot run", async (t) => {
  const h = await setup(t);
  const { workspace: w } = await h.create();
  h.thread("p", w.id);
  await h.host.providers.refresh("codex");
  h.run({ type: "thread.setPermissionMode", threadId: "p", permissionMode: "ask" });
  h.run({ type: "settings.update", patch: { delegationPermission: "inherit" } });
  await h.tools.call("p", "delegate_task", { ...isolated, workspaceMode: "shared" });
  const pending = h.read.pendingRequests("p")[0]!;
  await h.git(w.path, "switch", "-qc", "other");
  h.run({
    type: "request.respond",
    threadId: "p",
    requestId: pending.id,
    ...requestTarget(pending),
    answer: { kind: "deny", message: null },
  });
  await h.host.sessions.idle();
  assert.equal(h.read.tasks()[0]!.status, "denied");
  assert.equal(h.read.pendingRequests("p").length, 0);
  assert.equal(h.read.latestTurn("p")!.status, "failed");
  assert.equal(h.adapter.sessions.length, 0);
});

test("workspace file reads stay in their managed worktree while detached HEAD keeps read-only access and blocks writes", async (t) => {
  const h = await setup(t);
  const { workspace } = await h.create();
  h.thread("local");
  h.thread("other", workspace.id);
  mkdirSync(join(workspace.path, "nested"), { recursive: true });
  writeFileSync(join(workspace.path, "file"), "separate");
  writeFileSync(join(workspace.path, "nested", "only.ts"), "export const a = 1;");
  const context = await h.rpc["files.context"]({ threadId: "other" });
  assert.equal(context.checkoutId, workspace.checkoutId);
  assert.equal(context.git, true);
  for (const [threadId, expected] of [
    ["other", "separate"],
    ["local", "initial"],
  ] as const) {
    const file = await h.rpc["files.read"]({ threadId, path: "file" });
    assert.ok("text" in file && file.text === expected);
  }
  await h.git(workspace.path, "switch", "--detach");
  // Read-only file access remains available on detached HEAD within the same checkout identity.
  const detachedRead = await h.rpc["files.read"]({ threadId: "other", path: "file" });
  assert.ok("text" in detachedRead && detachedRead.text === "separate");
  assert.equal((await h.rpc["files.context"]({ threadId: "other" })).checkoutId, workspace.checkoutId);
  assert.ok((await h.rpc["files.listDir"]({ threadId: "other", dir: "" })).entries.some((e) => e.name === "file"));
  const resolved = await h.rpc["files.resolve"]({ threadId: "other", path: "nested/only.ts" });
  assert.deepEqual(resolved, {
    status: "resolved",
    repoPath: "nested/only.ts",
    absolutePath: join(workspace.path, "nested", "only.ts"),
  });
  assert.deepEqual(await h.rpc["files.resolve"]({ threadId: "other", path: "only.ts" }), { status: "missing" });
  assert.deepEqual(
    (await h.rpc["files.search"]({ threadId: "other", projectId: null, query: "only.ts", limit: 10 })).paths,
    ["nested/only.ts"],
  );
  // Write/execution guards still strictly enforce managed branch binding.
  const otherThread = h.read.thread("other")!;
  await assert.rejects(h.host.sessions.workingDirectory(otherThread), /branch changed/);
  await assert.rejects(
    h.rpc["worktree.deliver"]({ commandId: randomUUID(), workspaceId: workspace.id, strategy: "merge" }),
    (error: unknown) => error instanceof CommandRejected && error.code === "not_managed_worktree",
  );
  await assert.rejects(
    h.rpc["worktree.remove"]({ commandId: randomUUID(), workspaceId: workspace.id }),
    (error: unknown) => error instanceof CommandRejected && error.code === "not_managed_worktree",
  );
});

test("managed worktree accepts relative gitdir links (worktree.useRelativePaths) and rejects tampered targets", async (t) => {
  const h = await setup(t);
  const { workspace } = await h.create();
  const identity = resolveCheckout(workspace);
  assert.equal(identity.kind, "git");
  const gitdirFile = join(identity.gitDir.realpath, "gitdir");
  const relativeGitdir = relative(identity.gitDir.realpath, join(workspace.path, ".git"));
  writeFileSync(gitdirFile, relativeGitdir + "\n");

  // Both assertManagedCheckout and worktree.list (#verifyBranch) accept relative gitdir links.
  assert.equal(assertManagedCheckout(workspace).checkoutId, workspace.checkoutId);
  const listed = await h.rpc["worktree.list"]({ projectId: "p" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.error, undefined);

  // Tampering gitdir to point elsewhere still fails closed.
  writeFileSync(gitdirFile, join(h.repo, ".git") + "\n");
  assert.throws(() => assertManagedCheckout(workspace), /branch changed/);
  const tampered = await h.rpc["worktree.list"]({ projectId: "p" });
  assert.ok(tampered[0]!.blockedReasons.includes("not_managed_worktree"));
});
