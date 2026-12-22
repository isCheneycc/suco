// No NSH dependency. The Host's blockedReasons describe removal, not delivery.
import type {
  Thread,
  ClientCommand,
  RpcParams,
  RpcResult,
  Scope,
  Workspace,
  WorktreeBlock,
  WorktreeStatus,
} from "@suco/protocol/client";
import type { OrchestrationState } from "./orchestrationState.ts";
import type { DeviceCache } from "../services/streams.ts";
import { suggestedSlug, validSlug } from "./worktreeNaming.ts";
import { tr, trPlural } from "./i18n.ts";

export const deliveryLabels: Record<Workspace["deliveryState"], string> = {
  get active() {
    return tr("worktrees.delivery.active");
  },
  get delivered() {
    return tr("worktrees.delivery.delivered");
  },
  get retained() {
    return tr("worktrees.delivery.retained");
  },
  get removed() {
    return tr("worktrees.delivery.removed");
  },
};

export const blockLabels = {
  get dirty_worktree() {
    return tr("worktrees.block.dirty_worktree");
  },
  get target_dirty() {
    return tr("worktrees.block.target_dirty");
  },
  get active_turns() {
    return tr("worktrees.block.active_turns");
  },
  get workspace_in_use() {
    return tr("worktrees.block.workspace_in_use");
  },
  get restore_frozen() {
    return tr("worktrees.block.restore_frozen");
  },
  get delivery_conflict() {
    return tr("worktrees.block.delivery_conflict");
  },
  get unmerged_commits() {
    return tr("worktrees.block.unmerged_commits");
  },
  get not_managed_worktree() {
    return tr("worktrees.block.not_managed_worktree");
  },
  get invalid_workspace() {
    return tr("worktrees.block.invalid_workspace");
  },
  get worktree_retained() {
    return tr("worktrees.block.worktree_retained");
  },
  get ignored_files() {
    return tr("worktrees.block.ignored_files");
  },
  get worktree_failed() {
    return tr("worktrees.block.worktree_failed");
  },
} satisfies Record<WorktreeBlock | "target_dirty" | "active_turns" | "invalid_workspace", string>;

// The same code also covers pending tasks, dependent worktrees and overlapping writers.
export function blockMessage(reason: WorktreeBlock) {
  return reason === "workspace_in_use" ? tr("worktrees.block.workspace_in_use_short") : blockLabels[reason];
}

export function worktreeFailure(reason: string | null, detail: string) {
  if (reason === "workspace_in_use") {
    return tr("worktrees.failureWithDetail", { label: blockMessage(reason), detail });
  }
  return reason && Object.hasOwn(blockLabels, reason)
    ? tr("worktrees.failureWithDetail", { label: blockLabels[reason as keyof typeof blockLabels], detail })
    : detail;
}

export type Strategy = RpcParams<"worktree.deliver">["strategy"];
export const strategies: Record<Strategy, string> = {
  get fast_forward() {
    return tr("worktrees.strategy.fast_forward");
  },
  get merge() {
    return tr("worktrees.strategy.merge");
  },
  get cherry_pick() {
    return tr("worktrees.strategy.cherry_pick");
  },
};

export const conflictMessage = "合并存在冲突，目标目录已恢复原状，未清理 Worktree：";
export function conflictNoticeMessage(): string {
  return tr("worktrees.conflictMessage");
}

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
      return conflictNoticeMessage();
    case "nothing_to_deliver":
      return result.removed ? tr("worktrees.nothingToDeliverRemoved") : tr("worktrees.nothingToDeliver");
    case "delivered":
      return result.removed
        ? tr("worktrees.deliveredToRemoved", { branch: result.targetBranch })
        : tr("worktrees.deliveredTo", { branch: result.targetBranch });
  }
}

export function worktreeSummary(row: WorktreeStatus) {
  if (row.error !== undefined && row.changedCount === undefined) return null;
  const changes =
    row.changedCount === undefined
      ? trPlural("worktrees.untrackedFiles.one", "worktrees.untrackedFiles.other", row.untrackedCount)
      : trPlural("worktrees.uncommittedChanges.one", "worktrees.uncommittedChanges.other", row.changedCount);
  return trPlural("worktrees.summaryAhead.one", "worktrees.summaryAhead.other", row.aheadCount, {
    ahead: row.aheadCount,
    changes,
  });
}

export function removalReasons(row: WorktreeStatus) {
  const reasons = row.blockedReasons.flatMap((reason) => {
    if (reason === "workspace_in_use" && !row.boundThreadIds.length)
      return row.activeTurnCount ? [] : [blockMessage(reason)];
    if (reason === "worktree_failed" && row.error !== undefined && row.changedCount !== undefined)
      return [tr("worktrees.block.active_turns_uncertain")];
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
export type BranchChoice = { seed: string; custom: string | null; head: string; source: string | null };
type CreateSession = Extract<ClientCommand, { type: "thread.create" }>;
export function acceptsFirstDraft(thread: Thread | undefined, command: CreateSession) {
  return (
    !!thread &&
    thread.id === command.threadId &&
    thread.projectId === command.projectId &&
    thread.workspaceId === command.workspaceId &&
    thread.archivedAt === null &&
    thread.userMessagedAt === null
  );
}

export type WorktreeIntent = ReturnType<typeof createWorktreeIntent>;
export function createWorktreeIntent(projectId: string, choice?: BranchChoice) {
  if (choice && (!validSlug(choice.seed) || (choice.custom !== null && !validSlug(choice.custom))))
    throw new Error(tr("branchPicker.invalid"));
  let request: RpcParams<"worktree.create"> | undefined;
  let collided = false;
  let session: { command: CreateSession; commandId: string } | undefined;
  const preview = (draft: string) =>
    request?.branch ?? (choice ? "suco/" + (choice.custom ?? suggestedSlug(draft, choice.seed)) : undefined);
  return {
    projectId,
    choice,
    preview,
    locked: () => !!request,
    begin(newId: () => string, draft = "") {
      if (!request) {
        const branch = preview(draft);
        request = { commandId: newId(), projectId, ...(choice && branch ? { branch, baseRef: choice.head } : {}) };
      }
      return request;
    },
    retryCollision(newId: () => string) {
      if (!choice || choice.custom !== null || !request?.branch || collided) return false;
      collided = true;
      const commandId = newId();
      request = { ...request, commandId, branch: request.branch + "-" + commandId.slice(0, 6) };
      return true;
    },
    // Keep both the workspace receipt and thread identity until the session has actually opened.
    thread(newId: () => string, params: Pick<CreateSession, "model" | "permissionMode" | "workspaceId">) {
      return (session ??= {
        commandId: newId(),
        command: { type: "thread.create", threadId: newId(), projectId, title: "", ...params },
      });
    },
    onThreadRefused(reason: string | null) {
      if (reason === "provider_disabled" || reason === "provider_updating") session = undefined;
    },
    finish(outcome: string) {
      if (outcome === "connection_lost" || outcome === "timeout") return;
      request = undefined;
      collided = false;
      session = undefined;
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
  | { status: "forbidden"; error?: unknown }
  | { status: "failed"; error: unknown }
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
    reset,
    dispose() {
      pending = undefined;
      unsubscribe();
    },
  };
}
