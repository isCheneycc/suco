import assert from "node:assert/strict";
import { test } from "node:test";
import { WorktreeBlock, type Turn, type WorktreeStatus } from "@suco/protocol";
import { DeviceCache } from "../services/streams.ts";
import { withFallbackLocale } from "./i18n.ts";
import { EMPTY_STATE } from "./orchestrationState.ts";
import { thread, workspace } from "./testFixtures.ts";
import {
  attemptDelivery,
  worktreeGitChanged,
  worktreeInputs,
  blockLabels,
  canStartIsolated,
  createWorktreeIntent,
  isolatedBinding,
  createWorktreeList,
  deliveryLabels,
  deliveryMessage,
  onlyUnmerged,
  removalReasons,
  strategies,
  worktreeAccess,
  worktreeActions,
  worktreeFailure,
  worktreeSummary,
  type WorktreeLoad,
} from "./worktrees.ts";

const row: WorktreeStatus = {
  workspace: { ...workspace, kind: "worktree", managed: true, branch: "topic", baseRef: "base" },
  branch: "topic",
  baseRef: "base",
  aheadCount: 1,
  dirty: false,
  changedCount: 0,
  untrackedCount: 0,
  activeTurnCount: 0,
  frozenRestore: false,
  boundThreadIds: [],
  blockedReasons: [],
  removable: true,
};
const unmerged: WorktreeStatus = { ...row, removable: false, blockedReasons: ["unmerged_commits"] };
const disabled = { deliver: false, retain: false, remove: false, removeAfter: false };

test("labels match every delivery state, strategy, removal code and delivery rejection", () => {
  assert.deepEqual(deliveryLabels, { active: "使用中", delivered: "已交付", retained: "已保留", removed: "已移除" });
  assert.deepEqual(strategies, { fast_forward: "快进合并", merge: "合并提交", cherry_pick: "拣选提交" });
  assert.deepEqual(blockLabels, {
    dirty_worktree: "存在未提交或未跟踪的改动",
    target_dirty: "目标工作区存在未提交改动",
    active_turns: "有会话正在运行",
    workspace_in_use: "仍有会话绑定此工作区",
    restore_frozen: "存在未解除的恢复冻结",
    delivery_conflict: "存在未解决的交付冲突",
    unmerged_commits: "存在未交付的提交",
    not_managed_worktree: "仅可移除 Suco 受管的 Worktree",
    invalid_workspace: "当前目录不支持独立 Worktree",
    worktree_retained: "已标记保留，不会自动清理",
    ignored_files: "存在被 Git 忽略的文件",
    worktree_failed: "Worktree 操作失败",
  });
  for (const reason of WorktreeBlock.options) assert.ok(removalReasons({ ...row, blockedReasons: [reason] }).length);
  assert.equal(worktreeFailure("target_dirty", "repo"), "目标工作区存在未提交改动（repo）");
  assert.equal(worktreeFailure("other", "repo"), "repo");
});

test("summary counts tracked and untracked changes, never reports fallback zeros on inspection failure", () => {
  assert.equal(worktreeSummary({ ...row, changedCount: 3, untrackedCount: 1 }), "自创建以来 1 个提交 · 3 项未提交改动");
  assert.equal(
    worktreeSummary({ ...row, changedCount: undefined, untrackedCount: 1 }),
    "自创建以来 1 个提交 · 1 个未跟踪文件",
  );
  withFallbackLocale("en", () => {
    assert.equal(
      worktreeSummary({ ...row, aheadCount: 1, changedCount: 0 }),
      "1 commit since creation · 0 uncommitted changes",
    );
    assert.equal(
      worktreeSummary({ ...row, aheadCount: 0, changedCount: 0 }),
      "0 commits since creation · 0 uncommitted changes",
    );
    assert.equal(
      worktreeSummary({ ...row, aheadCount: 2, changedCount: 1 }),
      "2 commits since creation · 1 uncommitted change",
    );
  });
  const broken: WorktreeStatus = {
    ...row,
    error: "ENOENT /tmp/w",
    changedCount: undefined,
    blockedReasons: ["not_managed_worktree"],
    removable: false,
  };
  assert.equal(worktreeSummary(broken), null);
  assert.match(removalReasons(broken), /ENOENT \/tmp\/w/);
  assert.deepEqual(worktreeActions(broken, "write", false), disabled);
});

test("explicit isolation requires first-message grants and a managed binding in the same project and environment", () => {
  assert.equal(canStartIsolated(undefined), false);
  assert.equal(canStartIsolated(["read", "write"]), false);
  assert.equal(canStartIsolated(["read", "exec"]), false);
  assert.equal(canStartIsolated(["read", "write", "exec"]), true);
  const env = workspace.environmentId;
  assert.deepEqual(isolatedBinding(row.workspace, "p", env), { workspaceId: "w" });
  for (const invalid of [
    workspace,
    { ...row.workspace, projectId: "other" },
    { ...row.workspace, environmentId: "other" },
    { ...row.workspace, managed: false },
    { ...row.workspace, deliveryState: "removed" as const },
  ]) {
    assert.throws(() => isolatedBinding(invalid, "p", env), /当前目录不支持独立 Worktree/);
  }
});

test("only a lone unmerged block authorizes the separate warning, never a combination", () => {
  assert.equal(onlyUnmerged(row), false);
  assert.equal(onlyUnmerged(unmerged), true);
  assert.equal(worktreeActions(unmerged, "write", false).remove, true);
  for (const reason of WorktreeBlock.options) {
    if (reason === "unmerged_commits") continue;
    const blocked: WorktreeStatus = { ...unmerged, blockedReasons: ["unmerged_commits", reason] };
    assert.equal(onlyUnmerged(blocked), false, reason);
    assert.equal(worktreeActions(blocked, "write", false).remove, false, reason);
  }
  for (const extra of [
    { dirty: true },
    { activeTurnCount: 1 },
    { boundThreadIds: ["t"] },
    { frozenRestore: true },
    { error: "broken" },
  ]) {
    assert.equal(onlyUnmerged({ ...unmerged, ...extra }), false);
    assert.equal(worktreeActions({ ...unmerged, ...extra }, "write", false).remove, false);
  }
});

test("delivery may retry conflicts or run in an idle bound thread, cleanup may not", () => {
  assert.deepEqual(worktreeActions(row, "write", false), {
    deliver: true,
    retain: true,
    remove: true,
    removeAfter: true,
  });
  for (const reason of ["workspace_in_use", "delivery_conflict", "ignored_files"] as const) {
    assert.deepEqual(worktreeActions({ ...row, removable: false, blockedReasons: [reason] }, "write", false), {
      deliver: true,
      retain: true,
      remove: false,
      removeAfter: false,
    });
  }
  const retained: WorktreeStatus = { ...row, workspace: { ...row.workspace, deliveryState: "retained" } };
  assert.deepEqual(worktreeActions(retained, "write", false), {
    deliver: true,
    retain: false,
    remove: true,
    removeAfter: false,
  });
  for (const extra of [{ dirty: true }, { frozenRestore: true }, { activeTurnCount: 1 }]) {
    assert.deepEqual(worktreeActions({ ...row, ...extra }, "write", false), { ...disabled, retain: true });
  }
  assert.match(removalReasons({ ...row, activeTurnCount: 1 }), /有会话正在运行/);
});

test("unknown, revoked, read-only, busy, unmanaged and removed worktrees never enable writes", () => {
  for (const scopes of [undefined, [], ["read"], ["write"]] as const) {
    assert.deepEqual(worktreeActions(row, worktreeAccess(scopes), false), disabled);
  }
  assert.equal(worktreeAccess(["read", "write"]), "write");
  assert.deepEqual(worktreeActions(row, "write", true), disabled);
  for (const w of [
    workspace,
    { ...row.workspace, managed: false },
    { ...row.workspace, deliveryState: "removed" as const },
  ]) {
    assert.deepEqual(worktreeActions({ ...row, workspace: w }, "write", false), disabled);
  }
});

test("delivery distinguishes a clean merge, failed cleanup, no-op and conflict", () => {
  const delivered = { status: "delivered", targetBranch: "main" } as const;
  assert.equal(deliveryMessage({ ...delivered, removed: true }), "已交付到 main 并移除 Worktree");
  assert.equal(deliveryMessage({ ...delivered, removed: false }), "已交付到 main");
  assert.equal(deliveryMessage({ ...delivered, status: "nothing_to_deliver" }), "当前没有待交付的新提交");
  assert.match(deliveryMessage({ ...delivered, status: "nothing_to_deliver", removed: true }), /已移除/);
  assert.equal(
    deliveryMessage({ ...delivered, status: "conflict" }),
    "合并存在冲突，目标目录已恢复原状，未清理 Worktree：",
  );
});

function setup() {
  const cache = new DeviceCache();
  const states: WorktreeLoad[] = [];
  const reads: { resolve: (rows: WorktreeStatus[]) => void; reject: (error: unknown) => void }[] = [];
  const list = createWorktreeList(
    cache,
    (state) => states.push(state),
    () => new Promise<WorktreeStatus[]>((resolve, reject) => reads.push({ resolve, reject })),
    (error) => ({ status: error === "denied" ? "forbidden" : "failed", error: String(error) }),
  );
  return { cache, states, reads, list };
}

test("a read failure stays distinct from loading, empty and denied; unknown access waits without reading", async () => {
  const { list, states, reads } = setup();
  await list.load("p", "unknown");
  await list.load("p", "forbidden");
  assert.equal(reads.length, 0);
  const first = list.load("p", "read");
  reads[0]!.reject("raw reason");
  await first;
  const retry = list.load("p", "read");
  reads[1]!.reject("denied");
  await retry;
  const last = list.load("p", "write");
  reads[2]!.resolve([]);
  await last;
  assert.deepEqual(states, [
    { status: "loading" },
    { status: "forbidden" },
    { status: "loading" },
    { status: "failed", error: "raw reason" },
    { status: "loading" },
    { status: "forbidden", error: "denied" },
    { status: "loading" },
    { status: "ready", rows: [] },
  ]);
});

test("late results cannot replace a newer project, revocation, device reset or disposed panel", async () => {
  const { list, states, reads, cache } = setup();
  const old = list.load("a", "write");
  const fresh = list.load("b", "read");
  reads[1]!.resolve([row]);
  await fresh;
  reads[0]!.reject("late error");
  await old;
  assert.deepEqual(states.at(-1), { status: "ready", rows: [row] });
  const revoked = list.load("b", "write");
  await list.load("b", "forbidden");
  reads[2]!.resolve([row]);
  await revoked;
  assert.deepEqual(states.at(-1), { status: "forbidden" });
  const reset = list.load("b", "read");
  cache.clear();
  reads[3]!.resolve([row]);
  await reset;
  assert.deepEqual(states.at(-1), { status: "loading" });
  const disposed = list.load("b", "read");
  const count = states.length;
  list.dispose();
  cache.clear();
  reads[4]!.reject("late error");
  await disposed;
  assert.equal(states.length, count);
});

test("workspace occupancy needs evidence before reporting bound threads", () => {
  const inUse: WorktreeStatus = { ...row, removable: false, blockedReasons: ["workspace_in_use"] };
  assert.equal(removalReasons(inUse), "工作区正在使用中");
  assert.equal(removalReasons({ ...inUse, activeTurnCount: 1 }), blockLabels.active_turns);
  assert.equal(removalReasons({ ...inUse, boundThreadIds: ["t"] }), blockLabels.workspace_in_use);
  assert.doesNotMatch(worktreeFailure("workspace_in_use", "busy"), /绑定/);
});

test("unknown writer overlap blocks actions but keeps verified Git information", () => {
  const peer: WorktreeStatus = { ...row, removable: false, blockedReasons: ["worktree_failed"], error: "ENOENT peer" };
  assert.equal(worktreeSummary(peer), "自创建以来 1 个提交 · 0 项未提交改动");
  assert.deepEqual(worktreeActions(peer, "write", false), disabled);
  assert.match(removalReasons(peer), /无法确认活跃回合是否影响此工作区.*ENOENT peer/);
});

test("one isolated intent replays an unknown receipt but resets after success, refusal or a fresh selection", () => {
  let seq = 0;
  const next = () => String(++seq);
  const intent = createWorktreeIntent("p");
  const first = intent.begin(next);
  assert.equal(first.projectId, "p");
  intent.finish("timeout");
  assert.deepEqual(intent.begin(next), first);
  intent.finish("connection_lost");
  assert.deepEqual(intent.begin(next), first);
  intent.finish("success");
  const second = intent.begin(next);
  assert.notEqual(second.commandId, first.commandId);
  intent.finish("command_rejected");
  const third = intent.begin(next);
  assert.notEqual(third.commandId, second.commandId);
  intent.finish("timeout");
  assert.notEqual(createWorktreeIntent("p").begin(next).commandId, third.commandId);
  assert.deepEqual(createWorktreeIntent("other").begin(next), { projectId: "other", commandId: "5" });
});

test("a failed retry drops old delivery paths immediately and keeps the original error", async () => {
  const seen: (string[] | null)[] = [];
  const publish = (paths: string[] | null) => seen.push(paths);
  await attemptDelivery(async () => ({ status: "conflict", targetBranch: "main", conflicts: ["old"] }), publish);
  const error = new Error("network");
  const retry = attemptDelivery(async () => {
    throw error;
  }, publish);
  assert.deepEqual(seen, [null, ["old"], null]);
  await assert.rejects(retry, error);
  assert.equal(seen.at(-1), null);
});

test("worktree refresh depends on local bindings, nested checkouts and relevant Git roots only", () => {
  const tree = { ...row.workspace, id: "tree", path: "/trees/one" };
  const other = { ...workspace, id: "another", projectId: "another", path: "/trees/one-other" };
  const state = {
    ...EMPTY_STATE,
    workspaces: new Map([
      [tree.id, tree],
      [workspace.id, workspace],
    ]),
  };
  const baseline = worktreeInputs(state, "p");
  const changed = {
    ...state,
    workspaces: new Map([
      [other.id, other],
      [workspace.id, workspace],
      [tree.id, tree],
    ]),
    threads: new Map([["another", thread("another", { workspaceId: other.id, projectId: other.projectId })]]),
  };
  assert.equal(worktreeInputs(changed, "p"), baseline);
  assert.equal(worktreeGitChanged(changed, "p", other.path), false);
  assert.equal(worktreeGitChanged(changed, "p", tree.path), true);
  assert.equal(worktreeGitChanged(changed, "p", workspace.path), true);
  changed.threads.set("bound", thread("bound", { workspaceId: tree.id }));
  assert.notEqual(worktreeInputs(changed, "p"), baseline);
  changed.threads.delete("bound");
  assert.equal(worktreeInputs(changed, "p"), baseline);
  changed.workspaces.set(other.id, { ...other, path: "/trees/one/nested" });
  assert.notEqual(worktreeInputs(changed, "p"), baseline);
  assert.notEqual(worktreeInputs(EMPTY_STATE, "p"), baseline);
});

test("an otherwise unrelated workspace can write through a symlink only the Host can resolve", () => {
  const tree = { ...row.workspace, id: "tree", path: "/trees/topic" };
  const other = { ...workspace, id: "writer", projectId: "other", path: "/elsewhere" };
  const state = {
    ...EMPTY_STATE,
    workspaces: new Map([
      [tree.id, tree],
      [other.id, other],
    ]),
  };
  const idle = worktreeInputs(state, "p");
  const turn = { id: "active", workspaceId: other.id } as Turn;
  const writing = { ...state, activeTurns: new Map([["t", turn]]) };
  assert.notEqual(worktreeInputs(writing, "p"), idle);
  assert.equal(worktreeInputs(writing, "unmounted"), "");
  assert.equal(worktreeInputs({ ...writing, activeTurns: new Map() }, "p"), idle);
});

test("activity bursts share one trailing refresh and keep loaded rows until a result arrives", async () => {
  const { list, states, reads } = setup();
  const first = list.load("p", "read");
  reads[0]!.resolve([row]);
  await first;
  const refresh = list.load("p", "read", true);
  for (let i = 0; i < 5; i++) void list.load("p", "read", true);
  assert.equal(reads.length, 2);
  assert.equal(states.at(-1)?.status, "ready");
  reads[1]!.resolve([{ ...row, activeTurnCount: 1 }]);
  await Promise.resolve();
  assert.equal(reads.length, 3);
  assert.equal(states.at(-1)?.status, "ready");
  reads[2]!.resolve([row]);
  await refresh;
  assert.deepEqual(states.at(-1), { status: "ready", rows: [row] });
  const pending = list.load("p", "read", true);
  await list.load("p", "read", true);
  await list.load("p", "forbidden");
  reads[3]!.resolve([row]);
  await pending;
  assert.equal(reads.length, 4);
  assert.deepEqual(states.at(-1), { status: "forbidden" });
});

test("losing the last known worktree invalidates a deferred result before the next tree appears", async () => {
  const { list, reads, states } = setup();
  const old = list.load("p", "write");
  list.reset();
  reads[0]!.resolve([row]);
  await old;
  assert.deepEqual(states.at(-1), { status: "loading" });
  const fresh = list.load("p", "read");
  reads[1]!.resolve([]);
  await fresh;
  assert.deepEqual(states.at(-1), { status: "ready", rows: [] });
});
