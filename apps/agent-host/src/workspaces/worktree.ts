import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  RpcMethods,
  type RpcParams,
  type RpcResult,
  type Workspace,
  WorktreeBlock,
  type WorktreeStatus,
} from "@suco/protocol";
import type { Checkpoints } from "../checkpoints/checkpoints.ts";
import type { RestoreGate } from "../checkpoints/restoreSafety.ts";
import type { CommandIdentity, Envelope, Orchestrator } from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import type { ProcessSupervisor } from "../processes/supervisor.ts";
import type { Database } from "../storage/db.ts";
import { inspectRegular } from "../resources/files.ts";
import { assertManagedCheckout, contains, overlap, resolveCheckout, writerOverlaps } from "./checkoutIdentity.ts";
import { checkout, CommonRepoGate, ManagedPaths, repoKey, unmanaged, WorktreeGit } from "./worktreeGit.ts";
import { WorktreeOperations, type Delivery, type Evidence, type Operation } from "./worktreeOperations.ts";

interface Options {
  orchestrator: Orchestrator;
  db: Database;
  processes: ProcessSupervisor;
  restoreGate: RestoreGate;
  checkpoints: Checkpoints;
  dataDir: string;
}
type Create = RpcParams<"worktree.create">;
type Deliver = RpcParams<"worktree.deliver">;
type Remove = RpcParams<"worktree.remove">;
type Authorize = () => void;
const invalidTarget = () =>
  new CommandRejected("target_branch_unavailable", "target branch must be checked out in the source workspace");
const diagnostic = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1024);
const fail = (message: string) => new CommandRejected("worktree_failed", message);

export class Worktrees {
  readonly #repos = new CommonRepoGate();
  readonly #paths: ManagedPaths;
  readonly #git: WorktreeGit;
  readonly #ops: WorktreeOperations;
  readonly #o: Orchestrator;
  readonly #restore: RestoreGate;
  readonly #checkpoints: Checkpoints;
  constructor(options: Options) {
    this.#o = options.orchestrator;
    this.#restore = options.restoreGate;
    this.#checkpoints = options.checkpoints;
    this.#ops = new WorktreeOperations(options.db, this.#o);
    this.#git = new WorktreeGit(options.processes);
    this.#paths = new ManagedPaths(options.dataDir, this.#o.environmentId);
  }
  get #read() {
    return this.#o.readModel;
  }
  #source(projectId: string, id?: string) {
    const project = this.#read.project(projectId);
    if (!project) throw new CommandRejected("project_not_found", "missing worktree project");
    const source = this.#read.workspace(id ?? project.defaultWorkspaceId);
    if (
      !source ||
      source.environmentId !== this.#o.environmentId ||
      source.kind === "scratch" ||
      source.projectId !== projectId ||
      source.deliveryState === "removed"
    )
      throw new CommandRejected("invalid_workspace", "invalid source workspace");
    if (source.kind === "worktree") {
      this.#paths.verify(source);
      try {
        assertManagedCheckout(source);
      } catch (error) {
        unmanaged(error);
      }
    }
    return source;
  }
  #managed(id: string) {
    const w = this.#read.workspace(id);
    if (!w || !w.projectId || !w.sourceWorkspaceId) unmanaged();
    const key = repoKey(this.#paths.verify(w));
    const { row, data } = this.#ops.creation(id);
    if (
      key !== row.common_git_dir_key ||
      row.branch !== w.branch ||
      row.target_path !== w.path ||
      row.base_ref !== w.baseRef ||
      row.source_workspace_id !== w.sourceWorkspaceId
    )
      unmanaged();
    const source = this.#source(w.projectId, w.sourceWorkspaceId);
    const sourceIdentity = checkout(source);
    if (repoKey(sourceIdentity) !== key || sourceIdentity.checkoutId !== data.sourceCheckoutId) unmanaged();
    return { w, key, source, originalBranch: row.target_branch };
  }
  async #verifyBranch(w: Workspace) {
    const identity = this.#paths.verify(w);
    if (
      (await this.#git.branch(w.path)) !== w.branch ||
      !inspectRegular(join(identity.gitDir.realpath, "gitdir"), (fd, info) => {
        if (info.size > 65536n) return false;
        const raw = readFileSync(fd, "utf8").trimEnd();
        return raw !== "" && resolve(identity.gitDir.realpath, raw) === join(w.path, ".git");
      })
    )
      unmanaged();
  }
  async #checkBranchName(path: string, name: string) {
    const check = await this.#git.run(path, "check-ref-format", "--branch", name);
    if (check.code !== 0 || check.stdout.trim() !== name)
      throw new CommandRejected("invalid_branch", "invalid branch name");
    const exists = await this.#git.run(path, "show-ref", "--verify", "--quiet", "refs/heads/" + name);
    if (exists.code === 0) throw new CommandRejected("branch_exists", "branch already exists");
    if (exists.code !== 1) this.#git.fail(exists);
  }
  async create(
    params: Create,
    identity: CommandIdentity,
    authorize?: Authorize,
    delegate?: (workspaceId: string) => Envelope,
  ): Promise<RpcResult<"worktree.create">> {
    const { commandId, projectId } = params;
    const previous = this.#ops.previous(commandId, identity);
    if (previous !== undefined) return RpcMethods["worktree.create"].result.parse(previous);
    const initial = this.#source(projectId, params.sourceWorkspaceId);
    const origin = checkout(initial);
    if (origin.subtreePrefix)
      throw new CommandRejected(
        "invalid_workspace",
        "isolated worktrees require a project mounted at the repository root",
      );
    const key = repoKey(origin);
    return this.#repos.run(key, async () => {
      const replay = this.#ops.previous(commandId, identity);
      if (replay !== undefined) return RpcMethods["worktree.create"].result.parse(replay);
      authorize?.();
      const source = this.#source(projectId, initial.id);
      if (checkout(source).checkoutId !== origin.checkoutId) throw fail("source checkout changed");
      const id = randomUUID();
      if (contains(origin.root.realpath, this.#paths.root))
        throw fail("managed checkout would be inside the source checkout");
      const path = this.#paths.path(id, true);
      const branch = params.branch ?? "suco/wt-" + id.slice(0, 12);
      const baseRef = await this.#git.head(source.path, params.baseRef ?? "HEAD");
      await this.#checkBranchName(source.path, branch);
      const data: Evidence = {
        digest: identity.digest,
        sourceCheckoutId: origin.checkoutId,
        targetBranch: (await this.#git.branch(source.path)) ?? undefined,
      };
      const now = Date.now();
      const w: Workspace = {
        id,
        environmentId: this.#o.environmentId,
        projectId,
        kind: "worktree",
        path,
        version: 1,
        managed: true,
        deliveryState: "active",
        sourceWorkspaceId: source.id,
        branch,
        baseRef,
        checkoutId: null,
        createdAt: now,
        updatedAt: now,
      };
      authorize?.();
      this.#source(projectId, source.id);
      if (this.#paths.path(id) !== path || checkout(source).checkoutId !== origin.checkoutId)
        throw fail("creation path changed");
      this.#ops.begin("create", params, identity, w, key, data);
      let created = false;
      let verified: RpcResult<"worktree.create"> | undefined;
      try {
        mkdirSync(path, { mode: 0o700 });
        created = true;
        await this.#git.read(source.path, "worktree", "add", "-b", branch, "--", path, baseRef);
        const actual = checkout(w);
        w.checkoutId = actual.checkoutId;
        if (actual.checkoutId === origin.checkoutId || repoKey(actual) !== key) unmanaged();
        await this.#verifyBranch(w);
        if ((await this.#git.head(path)) !== baseRef) throw fail("new worktree HEAD changed");
        verified = { workspace: w, checkoutId: w.checkoutId, branch, baseRef };
        return this.#ops.commit(commandId, identity, "create", w, data, verified, { delegation: delegate?.(w.id) });
      } catch (error) {
        if (created) {
          try {
            if (w.checkoutId && repoKey(this.#paths.verify(w)) === key && (await this.#git.head(path)) === baseRef) {
              const state = await this.#git.status(path);
              if (!state.dirty && !state.ignored && (await this.#git.branch(path)) === branch) {
                this.#paths.verify(w);
                await this.#git.read(source.path, "worktree", "remove", "--", path);
              }
            }
            this.#paths.discardEmpty(id, path);
          } catch (cleanup) {
            // A user may already have edited the new checkout. If guarded cleanup
            // refuses it, keep the verified binding so it can still be inspected and removed.
            if (delegate && verified && lstatSync(path, { throwIfNoEntry: false })) {
              try {
                this.#paths.verify(w);
                this.#ops.commit(commandId, identity, "create", w, data, verified);
              } catch (preserve) {
                this.#ops.fail(commandId, error);
                throw fail(String(error) + "; cannot register preserved checkout: " + String(preserve));
              }
            } else this.#ops.fail(commandId, error);
            throw fail(String(error) + "; incomplete checkout preserved: " + String(cleanup));
          }
        }
        this.#ops.fail(commandId, error);
        throw error;
      }
    });
  }

  async #change<K extends "retain" | "remove" | "deliver">(
    kind: K,
    params: RpcParams<`worktree.${K}`>,
    identity: CommandIdentity,
    authorize: Authorize | undefined,
    run: (w: Workspace, source: Workspace, data: Evidence) => Promise<RpcResult<`worktree.${K}`>>,
  ): Promise<RpcResult<`worktree.${K}`>> {
    const { commandId, workspaceId } = params;
    const previous = this.#ops.previous(commandId, identity);
    if (previous !== undefined) return previous as RpcResult<`worktree.${K}`>;
    const { key } = this.#managed(workspaceId);
    return this.#repos.run(key, async () => {
      const replay = this.#ops.previous(commandId, identity);
      if (replay !== undefined) return replay as RpcResult<`worktree.${K}`>;
      const current = this.#managed(workspaceId);
      const { w, source, originalBranch } = current;
      if (current.key !== key) unmanaged();
      authorize?.();
      const data: Evidence = { digest: identity.digest, targetBranch: originalBranch ?? undefined };
      this.#ops.begin(kind, params, identity, w, key, data);
      try {
        return await this.#restore.run(w, async () => {
          await this.#verifyBranch(w);
          authorize?.();
          return run(w, source, data);
        });
      } catch (error) {
        this.#ops.fail(commandId, error);
        throw error;
      }
    });
  }
  retain(params: RpcParams<"worktree.retain">, identity: CommandIdentity, authorize?: Authorize) {
    return this.#change("retain", params, identity, authorize, async (w, _source, data) => {
      const workspace: Workspace = { ...w, deliveryState: "retained", updatedAt: Date.now() };
      return this.#ops.commit(params.commandId, identity, "retain", workspace, data, { workspace });
    });
  }
  async #active(w: Workspace) {
    const target = checkout(w);
    let count = 0;
    for (const active of this.#read.activeTurns()) {
      const other = this.#read.requireWorkspace(active.workspaceId);
      if (other.id === w.id) {
        count++;
        continue;
      }
      try {
        if (await writerOverlaps(resolveCheckout(other), target)) count++;
      } catch (error) {
        if (other.kind !== "scratch" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return count;
  }
  #inUse(w: Workspace) {
    return (
      this.#read.threads().some((t) => t.workspaceId === w.id) ||
      this.#read.tasks().some((t) => t.workspaceId === w.id && t.status === "pending_approval") ||
      this.#read
        .workspaces()
        .some((other) => other.id !== w.id && (other.sourceWorkspaceId === w.id || contains(w.path, other.path)))
    );
  }
  async #status(
    w: Workspace,
    source: Workspace,
    options: { allowUnmerged?: boolean; delivering?: Evidence; listing?: boolean } = {},
  ): Promise<WorktreeStatus> {
    const { dirty, untrackedCount, ignored, changedCount } = await this.#git.status(w.path);
    const head = await this.#git.head(w.path);
    const baseRef = w.baseRef!;
    const aheadCount = Number(await this.#git.read(w.path, "rev-list", "--count", baseRef + ".." + head));
    let activeTurnCount: number;
    let overlapError: string | undefined;
    try {
      activeTurnCount = await this.#active(w);
    } catch (error) {
      // An unresolvable peer cannot invalidate this checkout's verified Git data.
      // Only the list may report partial status. Mutations still fail at the guard.
      if (!options.listing) throw error;
      overlapError = diagnostic(error);
      activeTurnCount = this.#read.activeTurns().filter((turn) => turn.workspaceId === w.id).length;
    }
    const frozenRestore = !!this.#o.restorePlans.conflict(w);
    const boundThreadIds = this.#read
      .threads()
      .filter((t) => t.workspaceId === w.id)
      .map((t) => t.id);
    const last = this.#ops.latestDelivery(w.id);
    const blockedReasons: WorktreeBlock[] = [];
    if (overlapError !== undefined) blockedReasons.push("worktree_failed");
    if (this.#inUse(w) || activeTurnCount) blockedReasons.push("workspace_in_use");
    if (frozenRestore) blockedReasons.push("restore_frozen");
    if (dirty || this.#operationInProgress(w)) blockedReasons.push("dirty_worktree");
    if (ignored) blockedReasons.push("ignored_files");
    if (!options.delivering && last?.conflict) blockedReasons.push("delivery_conflict");
    const delivered = options.delivering ?? last?.data;
    if (aheadCount && !options.allowUnmerged) {
      const target = await this.#git.head(source.path);
      const commit = delivered?.delivery?.deliveredCommit;
      if (
        !(await this.#git.ancestor(w.path, head, target)) &&
        !(commit && head === delivered?.head && (await this.#git.ancestor(w.path, commit, target)))
      )
        blockedReasons.push("unmerged_commits");
    }
    if (options.delivering && w.deliveryState === "retained") blockedReasons.push("worktree_retained");
    return {
      workspace: w,
      branch: w.branch!,
      baseRef,
      aheadCount,
      dirty,
      untrackedCount,
      changedCount,
      ...(overlapError !== undefined ? { error: overlapError } : {}),
      boundThreadIds,
      activeTurnCount,
      frozenRestore,
      removable: !blockedReasons.length,
      blockedReasons,
    };
  }
  async list({ projectId }: RpcParams<"worktree.list">) {
    this.#source(projectId);
    const result: WorktreeStatus[] = [];
    for (const workspace of this.#read.workspaces()) {
      if (workspace.projectId !== projectId || workspace.kind !== "worktree" || !workspace.managed) continue;
      try {
        const { key } = this.#managed(workspace.id);
        await this.#repos.run(key, async () => {
          if (!this.#read.workspace(workspace.id)) return;
          const { w, source } = this.#managed(workspace.id);
          await this.#verifyBranch(w);
          result.push(await this.#status(w, source, { listing: true }));
        });
      } catch (error) {
        if (!this.#read.workspace(workspace.id)) continue;
        // v31 requires counters even when Git cannot inspect the checkout. Fail closed
        // for older clients and bound diagnostics so a long stderr cannot fill the frame.
        result.push({
          workspace,
          branch: workspace.branch ?? "",
          baseRef: workspace.baseRef ?? "",
          error: diagnostic(error),
          removable: false,
          blockedReasons: [
            error instanceof CommandRejected && error.code === "not_managed_worktree"
              ? "not_managed_worktree"
              : "worktree_failed",
          ],
          dirty: true,
          aheadCount: 0,
          untrackedCount: 0,
          boundThreadIds: this.#read
            .threads()
            .filter((t) => t.workspaceId === workspace.id)
            .map((t) => t.id),
          activeTurnCount: 0,
          frozenRestore: false,
        });
      }
    }
    return result;
  }
  async #remove(w: Workspace, source: Workspace, params: Remove, data: Evidence, authorize?: Authorize) {
    const { commandId, allowUnmerged } = params;
    const delivering = data.delivery ? data : undefined;
    const head = await this.#git.head(w.path);
    const target = await this.#git.head(source.path);
    if (data.head && data.head !== head)
      throw new CommandRejected("unmerged_commits", "worktree advanced during delivery");
    const { blockedReasons } = await this.#status(w, source, { allowUnmerged, delivering });
    if (blockedReasons.length) throw new CommandRejected(blockedReasons[0]!, blockedReasons.join(", "));
    authorize?.();
    await this.#checkpoints.gc(w.path, () => this.#read.checkpointRoots());
    await this.#verifyBranch(w);
    if ((await this.#git.head(w.path)) !== head || (await this.#git.head(source.path)) !== target)
      throw fail("branch changed during removal");
    const state = await this.#git.status(w.path);
    if (state.dirty || state.ignored)
      throw new CommandRejected(state.dirty ? "dirty_worktree" : "ignored_files", "files changed during removal");
    if (this.#inUse(w)) throw new CommandRejected("workspace_in_use", "worktree became busy");
    if (this.#o.restorePlans.conflict(w)) throw new CommandRejected("restore_frozen", "restore pending");
    this.#managed(w.id);
    authorize?.();
    data.removing = true;
    data.head = head;
    this.#ops.record(commandId, data);
    await this.#git.read(source.path, "worktree", "remove", "--", w.path);
    // deleteBranch is best effort. Git cannot atomically exclude a new checkout
    // registering HEAD alongside an expected-OID deletion. Even uninterrupted
    // occupancy is advisory, so preserve the ref for external Git users.
    return { workspaceId: w.id, removed: true as const, branchDeleted: false };
  }
  remove(params: Remove, identity: CommandIdentity, authorize?: Authorize) {
    return this.#change("remove", params, identity, authorize, async (w, source, data) => {
      const result = await this.#remove(w, source, params, data, authorize);
      return this.#ops.commit(params.commandId, identity, "remove", w, data, result, { remove: true });
    });
  }

  async #ready(w: Workspace, target: boolean) {
    if (await this.#active(w)) throw new CommandRejected("active_turns", "active turns in " + w.id);
    if (this.#o.restorePlans.conflict(w)) throw new CommandRejected("restore_frozen", "unfinished restore in " + w.id);
    const state = await this.#git.status(w.path);
    if (state.dirty || this.#operationInProgress(w))
      throw new CommandRejected(target ? "target_dirty" : "dirty_worktree", "checkout not clean: " + w.id);
    return state;
  }
  #operationInProgress(w: Workspace) {
    const dir = checkout(w).gitDir.realpath;
    return [
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-apply",
      "rebase-merge",
      "sequencer",
      "index.lock",
      "BISECT_START",
    ].some((name) => lstatSync(join(dir, name), { throwIfNoEntry: false }));
  }
  async #apply(
    w: Workspace,
    target: Workspace,
    params: Deliver,
    data: Evidence,
    authorize?: Authorize,
  ): Promise<Delivery> {
    const path = target.path;
    const git = this.#git;
    const targetBranch = params.targetBranch ?? data.targetBranch;
    if (!targetBranch || (await git.branch(path)) !== targetBranch || targetBranch === w.branch) throw invalidTarget();
    const before = await git.head(path);
    const head = await git.head(w.path);
    Object.assign(data, { head, before, targetBranch, targetCheckoutId: checkout(target).checkoutId });
    const pick = params.strategy === "cherry_pick";
    const nothing = head === w.baseRef || (await git.ancestor(path, head, before));
    // Cherry-picking makes new OIDs. Excluding target history alone would reapply
    // older patches that the target intentionally reverted after a delivery.
    const previous = this.#ops.lastSuccess(w.id, targetBranch);
    const prior = previous?.delivery?.deliveredCommit;
    const reachable = prior && (await git.ancestor(path, prior, before));
    const alreadyPicked = reachable && previous?.head === head;
    let start = w.baseRef!;
    // Even a no-op is journaled. It must not move the next range backwards
    // after a reset, regardless of the strategy used for the intervening call.
    if (previous) {
      if (!reachable || !previous.head || !(await git.ancestor(path, previous.head, head)))
        throw fail("cannot verify the last cherry-pick range after a history change");
      start = previous.head;
    }
    const args = pick
      ? ["cherry-pick", "--empty=drop", start + ".." + head, "^" + before]
      : [
          "merge",
          "--no-edit",
          "--no-overwrite-ignore",
          params.strategy === "fast_forward" ? "--ff-only" : "--no-ff",
          head,
        ];
    await this.#ready(w, false);
    const state = await this.#ready(target, true);
    if (pick && state.ignored)
      throw new CommandRejected("target_dirty", "cherry-pick would risk overwriting ignored files");
    await this.#verifyBranch(w);
    if (
      (await git.branch(path)) !== targetBranch ||
      (await git.head(path)) !== before ||
      (await git.head(w.path)) !== head
    )
      throw invalidTarget();
    this.#managed(w.id);
    authorize?.();
    if (nothing || alreadyPicked) return { status: "nothing_to_deliver", targetBranch, deliveredCommit: before };
    data.executing = true;
    this.#ops.record(params.commandId, data);
    const result = await git.run(path, ...args);
    if (result.code !== 0) {
      let conflicts: string[] = [];
      if (this.#operationInProgress(target)) {
        try {
          conflicts = (await git.read(path, "diff", "--name-only", "--diff-filter=U", "-z"))
            .split("\0")
            .filter(Boolean);
        } finally {
          await git.read(path, pick ? "cherry-pick" : "merge", "--abort");
        }
      }
      if ((await git.head(path)) !== before || (await git.status(path)).dirty || this.#operationInProgress(target))
        throw fail("could not confirm clean rollback: " + result.stderr);
      if (conflicts.length) return { status: "conflict", conflicts, targetBranch };
      data.executing = false;
      this.#ops.record(params.commandId, data);
      git.fail(result);
    }
    const deliveredCommit = await git.head(path);
    if (
      (await git.branch(path)) !== targetBranch ||
      (await git.status(path)).dirty ||
      this.#operationInProgress(target)
    )
      throw fail("delivery did not finish cleanly");
    return { status: deliveredCommit === before ? "nothing_to_deliver" : "delivered", deliveredCommit, targetBranch };
  }
  deliver(params: Deliver, identity: CommandIdentity, authorize?: Authorize) {
    return this.#change("deliver", params, identity, authorize, async (w, source, data) => {
      const target = { ...source, path: checkout(source).root.realpath };
      if (overlap(checkout(w), checkout(target))) throw invalidTarget();
      return this.#restore.run(target, async () => {
        const result = await this.#apply(w, target, params, data, authorize);
        data.executing = result.status === "conflict";
        data.delivery = result;
        this.#ops.record(params.commandId, data);
        if (result.status === "conflict")
          return this.#ops.commit(params.commandId, identity, "deliver", w, data, result, { conflict: true });
        if (params.removeAfter) {
          try {
            const removed = await this.#remove(w, source, params, data, authorize);
            result.removed = true;
            result.branchDeleted = removed.branchDeleted;
          } catch (error) {
            result.removed = false;
            result.cleanupBlockedReasons =
              error instanceof CommandRejected && WorktreeBlock.safeParse(error.code).success
                ? [error.code as WorktreeBlock]
                : ["worktree_failed"];
          }
        }
        return this.#ops.commit(params.commandId, identity, "deliver", this.#delivered(w), data, result, {
          remove: result.removed,
        });
      });
    });
  }
  #delivered(w: Workspace): Workspace {
    return { ...w, deliveryState: w.deliveryState === "retained" ? "retained" : "delivered", updatedAt: Date.now() };
  }

  /** Reconcile evidence, never repeat Git mutations or delete a nonempty directory. */
  async reconcileWorktreeOperations() {
    for (const row of this.#ops.pending()) {
      try {
        await this.#recover(row);
      } catch (error) {
        this.#ops.fail(row.command_id, error);
      }
    }
  }
  async #recover(row: Operation) {
    const { command_id: id, workspace_id: workspaceId, target_path: path } = row;
    if (!workspaceId || !path || this.#paths.path(workspaceId) !== path) unmanaged();
    const exists = !!lstatSync(path, { throwIfNoEntry: false });
    if (row.kind === "create" && exists && !lstatSync(join(path, ".git"), { throwIfNoEntry: false })) {
      this.#paths.discardEmpty(workspaceId, path);
      throw fail("empty interrupted checkout");
    }
    const data = JSON.parse(row.result_json ?? "null") as Evidence | null;
    if (!data?.digest) throw fail("incomplete operation evidence");
    const identity = { actorId: row.actor_id, digest: data.digest };
    if (row.kind === "create") {
      const source = this.#read.requireWorkspace(row.source_workspace_id);
      const origin = checkout(source);
      if (
        origin.subtreePrefix ||
        !exists ||
        origin.checkoutId !== data.sourceCheckoutId ||
        repoKey(origin) !== row.common_git_dir_key
      )
        unmanaged();
      const w: Workspace = {
        ...source,
        id: workspaceId,
        kind: "worktree",
        path,
        checkoutId: null,
        version: 1,
        managed: true,
        deliveryState: "active",
        sourceWorkspaceId: source.id,
        baseRef: row.base_ref,
        branch: row.branch,
        createdAt: row.created_at,
        updatedAt: Date.now(),
      };
      const actual = checkout(w);
      w.checkoutId = actual.checkoutId;
      if (actual.checkoutId === origin.checkoutId || repoKey(actual) !== row.common_git_dir_key) unmanaged();
      await this.#verifyBranch(w);
      const state = await this.#git.status(path);
      if (state.dirty || state.ignored || (await this.#git.head(path)) !== row.base_ref)
        throw fail("changed checkout preserved");
      this.#ops.commit(id, identity, "create", w, data, {
        workspace: w,
        checkoutId: w.checkoutId,
        branch: w.branch,
        baseRef: w.baseRef,
      });
      return;
    }
    const w = this.#read.requireWorkspace(workspaceId);
    const source = this.#read.requireWorkspace(row.source_workspace_id);
    if (!w.managed || w.kind !== "worktree" || w.path !== path || repoKey(checkout(source)) !== row.common_git_dir_key)
      unmanaged();
    const removed =
      !exists &&
      data.removing === true &&
      !lstatSync(join(checkout(source).gitCommonDir.realpath, "worktrees", workspaceId), { throwIfNoEntry: false });
    if (!removed) this.#managed(workspaceId);
    if (row.kind === "remove" && removed) {
      // A missing ref is not evidence that this operation deleted it.
      this.#ops.commit(
        id,
        identity,
        "remove",
        w,
        data,
        { workspaceId, removed: true, branchDeleted: false },
        { remove: true },
      );
      return;
    }
    if (row.kind === "deliver" && data.targetBranch && data.targetCheckoutId === checkout(source).checkoutId) {
      const head = await this.#git.head(source.path);
      if ((await this.#git.branch(source.path)) !== data.targetBranch) throw invalidTarget();
      if (data.delivery?.status === "conflict") {
        this.#ops.commit(id, identity, "deliver", w, data, data.delivery, { conflict: true });
        return;
      }
      if (
        !data.delivery &&
        data.executing === true &&
        data.head &&
        data.before &&
        head !== data.before &&
        (await this.#git.ancestor(source.path, data.before, head)) &&
        !this.#operationInProgress(source) &&
        (await this.#git.ancestor(source.path, data.head, head)) &&
        !(await this.#git.status(source.path)).dirty
      ) {
        data.delivery = { status: "delivered", deliveredCommit: head, targetBranch: data.targetBranch };
      }
      if (data.delivery?.deliveredCommit === head) {
        const result = { ...data.delivery, removed, ...(removed && { branchDeleted: false }) };
        this.#ops.commit(id, identity, "deliver", this.#delivered(w), data, result, { remove: removed });
        return;
      }
    }
    throw fail("interrupted operation, files preserved");
  }
}
