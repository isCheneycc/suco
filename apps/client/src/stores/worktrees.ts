// No NSH dependency. The Host's blockedReasons describe removal, not delivery.
import type { RpcParams, RpcResult, Scope, Workspace, WorktreeBlock, WorktreeStatus } from "@suco/protocol";
import type { OrchestrationState } from "./orchestrationState.ts";
import type { DeviceCache } from "../services/streams.ts";

export const deliveryLabels: Record<Workspace["deliveryState"], string> = {
  active: "使用中",
  delivered: "已交付",
  retained: "已保留",
  removed: "已移除",
};

export const blockLabels = {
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
} satisfies Record<WorktreeBlock | "target_dirty" | "active_turns" | "invalid_workspace", string>;

// The same code also covers pending tasks, dependent worktrees and overlapping writers.
export function blockMessage(reason: WorktreeBlock) {
  return reason === "workspace_in_use" ? "工作区正在使用中" : blockLabels[reason];
}

export function worktreeFailure(reason: string | null, detail: string) {
  if (reason === "workspace_in_use") return `${blockMessage(reason)}（${detail}）`;
  return reason && Object.hasOwn(blockLabels, reason)
    ? `${blockLabels[reason as keyof typeof blockLabels]}（${detail}）`
    : detail;
}

export type Strategy = RpcParams<"worktree.deliver">["strategy"];
export const strategies: Record<Strategy, string> = {
  fast_forward: "快进合并",
  merge: "合并提交",
  cherry_pick: "拣选提交",
};

export const conflictMessage = "合并存在冲突，目标目录已恢复原状，未清理 Worktree：";

/** Paths belong to a single delivery attempt, including when its successor rejects. */
export async function attemptDelivery(
  request: () => Promise<RpcResult<"worktree.deliver">>,
  publish: (paths: string[] | null) => void,
) {
  publish(null);
  const result = await request();
  if (result.status === "conflict") publish(result.conflicts ?? []);
  return result;
}

export function deliveryMessage(result: RpcResult<"worktree.deliver">) {
  switch (result.status) {
    case "conflict":
      return conflictMessage;
    case "nothing_to_deliver":
      return "当前没有待交付的新提交" + (result.removed ? "，已移除 Worktree（分支已保留）" : "");
    case "delivered":
      return `已交付到 ${result.targetBranch}` + (result.removed ? " 并移除 Worktree" : "");
  }
}

export function worktreeSummary(row: WorktreeStatus) {
  if (row.error !== undefined && row.changedCount === undefined) return null;
  const changes =
    row.changedCount === undefined ? `${row.untrackedCount} 个未跟踪文件` : `${row.changedCount} 项未提交改动`;
  return `领先 ${row.aheadCount} 个提交 · ${changes}`;
}

export function removalReasons(row: WorktreeStatus) {
  const reasons = row.blockedReasons.flatMap((reason) => {
    if (reason === "workspace_in_use" && !row.boundThreadIds.length)
      return row.activeTurnCount ? [] : [blockMessage(reason)];
    if (reason === "worktree_failed" && row.error !== undefined && row.changedCount !== undefined)
      return ["无法确认活跃回合是否影响此工作区"];
    return [blockLabels[reason]];
  });
  if (row.activeTurnCount > 0) reasons.unshift(blockLabels.active_turns);
  if (row.error) reasons.push(row.error);
  return reasons.join(" · ");
}

export type WorktreeAccess = "unknown" | "forbidden" | "read" | "write";
export function worktreeAccess(scopes: readonly Scope[] | undefined): WorktreeAccess {
  if (!scopes) return "unknown";
  if (!scopes.includes("read")) return "forbidden";
  return scopes.includes("write") ? "write" : "read";
}

/** The first message needs exec in addition to the Worktree and thread writes. */
export function canStartIsolated(scopes: readonly Scope[] | undefined) {
  return worktreeAccess(scopes) === "write" && scopes?.includes("exec") === true;
}

/** One explicit selection owns its receipt. A timeout or disconnect may follow a committed create. */
export function createWorktreeIntent(projectId: string) {
  let commandId: string | undefined;
  return {
    projectId,
    begin(newId: () => string) {
      commandId ??= newId();
      return { commandId, projectId };
    },
    finish(outcome: string) {
      if (outcome !== "connection_lost" && outcome !== "timeout") commandId = undefined;
    },
  };
}

export function isolatedBinding(workspace: Workspace, projectId: string, environmentId: string | undefined) {
  if (
    workspace.kind !== "worktree" ||
    !workspace.managed ||
    workspace.projectId !== projectId ||
    workspace.environmentId !== environmentId ||
    workspace.deliveryState === "removed"
  )
    throw new Error(blockLabels.invalid_workspace);
  return { workspaceId: workspace.id };
}

export function onlyUnmerged(row: WorktreeStatus) {
  return (
    !row.removable &&
    row.blockedReasons.length === 1 &&
    row.blockedReasons[0] === "unmerged_commits" &&
    !row.dirty &&
    !row.frozenRestore &&
    !row.activeTurnCount &&
    !row.boundThreadIds.length &&
    row.error === undefined
  );
}

export function worktreeActions(row: WorktreeStatus, access: WorktreeAccess, busy: boolean) {
  const { workspace, blockedReasons } = row;
  const writable =
    access === "write" &&
    !busy &&
    row.error === undefined &&
    workspace.kind === "worktree" &&
    workspace.managed &&
    workspace.deliveryState !== "removed" &&
    !blockedReasons.includes("not_managed_worktree") &&
    !blockedReasons.includes("worktree_failed");
  const idle =
    writable &&
    !row.activeTurnCount &&
    !row.frozenRestore &&
    !row.dirty &&
    !blockedReasons.includes("dirty_worktree") &&
    !blockedReasons.includes("restore_frozen");
  // An idle bound thread may deliver. A conflict blocks cleanup until a subsequent delivery succeeds.
  const remove = idle && !row.boundThreadIds.length && ((row.removable && !blockedReasons.length) || onlyUnmerged(row));
  return {
    deliver: idle,
    retain: writable && workspace.deliveryState !== "retained",
    remove,
    removeAfter: remove && workspace.deliveryState !== "retained",
  };
}

function containsPath(root: string, path: string) {
  return root === path || path.startsWith(root.replace(/\/+$/, "") + "/");
}

export function worktreeGitChanged(state: OrchestrationState, projectId: string, top: string) {
  return [...state.workspaces.values()].some((w) => w.projectId === projectId && containsPath(top, w.path));
}

// Compare only inputs to worktree.list, including bindings removed by the event and
// overlapping projects mounted inside a managed tree. Snapshot ordering is immaterial.
export function worktreeInputs(state: OrchestrationState, projectId: string) {
  const workspaces = [...state.workspaces.values()];
  const trees = workspaces.filter((w) => w.projectId === projectId && w.kind === "worktree" && w.managed);
  if (!trees.length) return "";
  const relevant = workspaces.filter(
    (w) =>
      w.projectId === projectId ||
      trees.some(
        (tree) =>
          containsPath(tree.path, w.path) ||
          containsPath(w.path, tree.path) ||
          (tree.checkoutId && w.checkoutId === tree.checkoutId),
      ),
  );
  const ids = new Set(relevant.map((w) => w.id));
  return JSON.stringify([
    relevant.map((w) => JSON.stringify([w.id, w.version, w.path, w.deliveryState, w.updatedAt])).toSorted(),
    [...state.threads.values()]
      .filter((t) => ids.has(t.workspaceId))
      .map((t) => JSON.stringify([t.id, t.workspaceId]))
      .toSorted(),
    // A writer in a disjoint checkout may reach this tree through a link. Only
    // the Host can rule that out. Ignore turn progress and unchanged snapshots.
    [...state.activeTurns.values()].map((t) => t.id).toSorted(),
    [...state.tasks.values()]
      .filter((t) => t.workspaceId && ids.has(t.workspaceId) && t.status === "pending_approval")
      .map((t) => t.id)
      .toSorted(),
  ]);
}

export type WorktreeLoad =
  | { status: "loading" }
  | { status: "forbidden"; error?: string }
  | { status: "failed"; error: string }
  | { status: "ready"; rows: WorktreeStatus[] };

export function createWorktreeList(
  cache: DeviceCache,
  publish: (state: WorktreeLoad) => void,
  read: (projectId: string) => Promise<WorktreeStatus[]>,
  failure: (error: unknown) => Extract<WorktreeLoad, { status: "failed" | "forbidden" }>,
) {
  let pending: { projectId: string; access: WorktreeAccess; again: boolean } | undefined;
  const reset = () => {
    pending = undefined;
    publish({ status: "loading" });
  };
  const unsubscribe = cache.onClear(reset);
  return {
    async load(projectId: string, access: WorktreeAccess, background = false) {
      // A stream of activity must neither replace an in-flight read nor keep the
      // panel in "loading". Collapse all changes during a read into one follow-up.
      if (background && pending?.projectId === projectId && pending.access === access) {
        pending.again = true;
        return;
      }
      pending = undefined;
      if (access === "forbidden") return publish({ status: "forbidden" });
      if (!background || access === "unknown") publish({ status: "loading" });
      if (access === "unknown") return;
      const request = { projectId, access, again: false };
      pending = request;
      do {
        request.again = false;
        try {
          const rows = await read(projectId);
          if (pending === request) publish({ status: "ready", rows });
        } catch (error) {
          if (pending !== request) return;
          const state = failure(error);
          publish(state);
          if (state.status === "forbidden") break;
        }
        if (pending !== request) return;
      } while (request.again);
      if (pending === request) pending = undefined;
    },
    dispose() {
      pending = undefined;
      unsubscribe();
    },
  };
}
