import { repoPaths } from "./delta.ts";
import { isDeepStrictEqual } from "node:util";
import type { PlanBinding, PlanOwner, RestoreHook } from "./restorePlans.ts";
import { previewFiles, verifyExpected, verifyTarget, verifyWritten, writeFileStep } from "./restoreFiles.ts";
import type { Envelope } from "../orchestration/orchestrator.ts";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  MAX_FRAME_BYTES,
  UNDO_PREVIEW_MAX_FILES,
  type Turn,
  type CheckoutIdentity,
  type Workspace,
} from "@suco/protocol";
import {
  assertManagedCheckout,
  contains,
  fileKeys,
  overlap,
  physicalPath,
  resolveCheckout,
  writerOverlaps,
} from "../workspaces/checkoutIdentity.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { SessionManager } from "../sessions/manager.ts";
import { isOmittedFileChangeMarker } from "../sessions/toolPolicy.ts";
import {
  CheckpointStale,
  CheckpointUnavailable,
  type Checkpoints,
  matchesCapture,
  type FileChange,
  type RestoreChain,
} from "./checkpoints.ts";

const messages = {
  restore_frozen: "上次文件恢复未完成，请先核对文件后再操作",
  restore_expired: "恢复确认已过期，请重新打开确认",
  restore_busy: "同一目录有其他会话正在运行",
  restore_conflict: "部分文件被其他会话修改过",
  restore_snapshot: "回合快照不完整或与并行改动重叠",
  restore_external: "回合结束后文件已有外部修改",
  restore_unknown: "存在无法确认归属的文件改动",
  restore_limit: "受影响文件过多，无法完整核对",
  restore_stale: "工作区文件已变化，请重新打开确认",
};

export class RestoreRefused extends CheckpointUnavailable {
  readonly reason: keyof typeof messages;

  constructor(reason: keyof typeof messages, cause?: unknown) {
    super(messages[reason], { cause });
    this.reason = reason;
  }
}

function restoreCheckout(workspace: Workspace) {
  if (workspace.kind !== "worktree") return resolveCheckout(workspace);
  try {
    return assertManagedCheckout(workspace);
  } catch (error) {
    throw new RestoreRefused("restore_stale", error);
  }
}

/**
 * Exact checkout scope prefix (`""` or `"sub/path/"`) matching `Checkpoints.capture` (`scopePrefix`).
 * Never compare against `identity.subtreePrefix`, which omits the trailing `/` and is case/NFC-normalized.
 */
function expectedScopePrefix(identity: CheckoutIdentity): string | null {
  if (identity.kind !== "git") return null;
  const own = relative(identity.root.realpath, identity.workspaceRoot.realpath);
  if (own === ".." || own.startsWith(`..${sep}`) || isAbsolute(own)) return null;
  const prefix = own === "" ? "" : `${own.split(sep).join("/")}/`;
  return resolve(identity.root.realpath, prefix) === identity.workspaceRoot.realpath ? prefix : null;
}

async function intersects(held: CheckoutIdentity, w: Workspace) {
  try {
    return writerOverlaps(resolveCheckout(w), held);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || w.kind !== "scratch") throw error;
    // A pending scratch turn may not have created its directory yet.
    const dir = physicalPath(w.path);
    return contains(dir, held.workspaceRoot.realpath) || contains(held.workspaceRoot.realpath, dir);
  }
}

/** One per SessionManager. Turns only wait for restores, never for one another. */
export class RestoreGate {
  readonly #held = new Map<CheckoutIdentity, Promise<void>>();

  get restoring(): boolean {
    return this.#held.size > 0;
  }

  async wait(workspace: Workspace): Promise<void> {
    const checked = new Set<CheckoutIdentity>();
    while (this.#held.size) {
      const next = [...this.#held].find(([dir]) => !checked.has(dir));
      if (!next) return;
      const [identity, release] = next;
      if (await intersects(identity, workspace)) {
        await release;
        checked.clear();
      } else checked.add(identity);
    }
  }

  async run<T>(workspace: Workspace, work: () => Promise<T>): Promise<T> {
    let identity: CheckoutIdentity;
    // Re-resolve after every wait. Test and acquire without an intervening await.
    for (;;) {
      try {
        identity = resolveCheckout(workspace);
      } catch (error) {
        throw new RestoreRefused("restore_snapshot", error);
      }
      const held = [...this.#held].find(([dir]) => overlap(dir, identity));
      if (!held) break;
      await held[1];
    }
    let release!: () => void;
    const promise = new Promise<void>((done) => {
      release = done;
    });
    this.#held.set(identity, promise);
    try {
      return await work();
    } finally {
      this.#held.delete(identity);
      release();
    }
  }
}

/** Reserve space for the RPC envelope, escaped request id, scope key, digest and rollback counts. */
export function requireCompleteList(changes: FileChange[]): void {
  if (changes.length > UNDO_PREVIEW_MAX_FILES || Buffer.byteLength(JSON.stringify(changes)) >= MAX_FRAME_BYTES - 4096) {
    throw new RestoreRefused("restore_limit");
  }
}

interface Target {
  kind: PlanBinding["kind"];
  workspace: Workspace;
  scope: string;
  turns: Turn[];
  /** Also checked after all asynchronous work and again just before the first file mutation. */
  confirm: () => void;
}

type GitCheckoutIdentity = Extract<CheckoutIdentity, { kind: "git" }>;
type VerifiedChain = RestoreChain & { identity: CheckoutIdentity };
const checkout = (chain: VerifiedChain, target: Target) => ({
  identity: chain.identity,
  head: chain.head,
  path: target.workspace.path,
  fileCount: chain.changes.length,
});
const refs = (chain: RestoreChain) =>
  JSON.stringify(
    chain.steps.map((step) => ({
      turnId: step.turnId,
      changeSetId: step.changeSetId,
      captureVersion: step.captureVersion,
      beforeTree: step.before,
      afterTree: step.end,
    })),
  );
/** Only the in-process test hook can simulate losing the process without running error handlers. */
export class RestoreCrash extends Error {}

/** No preview cache or client assertion confers authority. Rebuild and check the entire batch on every use. */
export class RestoreSafety {
  readonly #orchestrator: Orchestrator;
  readonly #sessions: SessionManager;
  readonly #checkpoints: Checkpoints;

  readonly #hook: RestoreHook | undefined;

  constructor(orchestrator: Orchestrator, sessions: SessionManager, checkpoints: Checkpoints, hook?: RestoreHook) {
    this.#orchestrator = orchestrator;
    this.#sessions = sessions;
    this.#checkpoints = checkpoints;
    this.#hook = hook;
  }

  #binding(target: Target, owner: PlanOwner): PlanBinding {
    const first = target.turns[0]!;
    return {
      ...owner,
      kind: target.kind,
      workspace: target.workspace,
      scope: target.scope,
      threadId: first.threadId,
      fromTurnId: first.id,
    };
  }

  #gitCheckout(workspace: Workspace): GitCheckoutIdentity {
    const identity = restoreCheckout(workspace);
    if (
      identity.kind !== "git" ||
      workspace.kind === "scratch" ||
      workspace.environmentId !== this.#orchestrator.environmentId
    )
      throw new RestoreRefused("restore_snapshot");
    return identity;
  }

  async #awaitEndSaves(workspace: Workspace, turns: Turn[]): Promise<void> {
    for (const turn of turns) {
      if (turn.workspaceId !== workspace.id || turn.workspaceVersion !== workspace.version)
        throw new RestoreRefused("restore_stale");
      await this.#sessions.endSaved(turn.id);
      if (this.#sessions.endOverlapped(turn.id)) throw new RestoreRefused("restore_snapshot");
    }
  }

  /**
   * Proves purely from authoritative complete capture records and current checkout identity
   * (zero Git calls, zero waits) that rolling back `target.turns` changes zero files.
   * Only valid for `thread_rollback` preview — never for `turn_undo` or before file writes.
   */
  #confirmedZeroRollbackChanges(target: Target, preResolvedIdentity?: CheckoutIdentity): boolean {
    if (target.kind !== "thread_rollback" || target.turns.length === 0) return false;
    const { workspace, turns } = target;
    if (this.#orchestrator.restorePlans.conflict(workspace)) return false;
    if (
      workspace.kind === "scratch" ||
      workspace.deliveryState === "removed" ||
      workspace.environmentId !== this.#orchestrator.environmentId
    )
      return false;

    let identity = preResolvedIdentity;
    if (!identity) {
      try {
        identity = restoreCheckout(workspace);
      } catch {
        return false;
      }
    }
    if (identity.kind !== "git" || identity.environmentId !== this.#orchestrator.environmentId) return false;
    const scopePrefix = expectedScopePrefix(identity);
    if (scopePrefix === null) return false;

    const read = this.#orchestrator.readModel;
    if (read.pendingCaptureEffectIds(turns.map((t) => t.id)).length > 0) return false;

    let expectedTree: string | null = null;
    for (const turn of turns) {
      if (
        turn.completedAt === null ||
        turn.workspaceId !== workspace.id ||
        turn.workspaceVersion !== workspace.version ||
        this.#sessions.endOverlapped(turn.id)
      )
        return false;
      let summary;
      try {
        summary = read.turnCaptureSummary(turn.id);
      } catch {
        return false;
      }
      if (!summary || summary.hasFiles || !summary.effectDone) return false;
      const { set } = summary;
      if (
        set.turnId !== turn.id ||
        set.status !== "captured" ||
        !set.complete ||
        set.environmentId !== identity.environmentId ||
        set.workspaceId !== workspace.id ||
        set.workspaceVersion !== workspace.version ||
        set.checkoutId !== identity.checkoutId ||
        !set.beforeTree ||
        !set.afterTree ||
        set.beforeTree !== set.afterTree ||
        !matchesCapture(set, set.beforeTree, set.afterTree, scopePrefix)
      )
        return false;
      if (expectedTree !== null && set.beforeTree !== expectedTree) return false;
      expectedTree = set.afterTree;
    }
    return expectedTree !== null;
  }

  /**
   * Synchronous check for `thread.rollbackPreview` with `fileCheck: "defer"`: returns `true` only when
   * rollback preview can immediately conclude zero files changed without waiting for Git, `endSaved`, or outbox.
   */
  canSkipRollbackPreview(target: Target): boolean {
    return this.#confirmedZeroRollbackChanges(target);
  }

  async #preparePreview(target: Target, owner: PlanOwner, chain: VerifiedChain) {
    const plans = this.#orchestrator.restorePlans;
    let files;
    try {
      files = await previewFiles(this.#checkpoints, chain);
    } catch (error) {
      throw new RestoreRefused(error instanceof CheckpointStale ? "restore_external" : "restore_snapshot", error);
    }
    target.confirm();
    if (plans.conflict(target.workspace)) throw new RestoreRefused("restore_frozen");
    const ref = plans.prepare(this.#binding(target, owner), checkout(chain, target), refs(chain), files);
    return { files: chain.changes, total: files.length, ...ref };
  }

  async preview(target: Target, owner: PlanOwner) {
    return this.#preparePreview(target, owner, await this.#validated(target));
  }

  /**
   * Complete rollback preview: waits for `endSaved` and target capture effects to settle, reuses the shared
   * zero-change check to skip Git `restoreChain` / `previewFiles` and empty plans, and otherwise runs full safety.
   */
  async previewRollback(target: Target, owner: PlanOwner) {
    if (target.kind !== "thread_rollback") return this.preview(target, owner);
    const { turns, workspace } = target;
    const plans = this.#orchestrator.restorePlans;
    if (plans.conflict(workspace)) throw new RestoreRefused("restore_frozen");
    const read = this.#orchestrator.readModel;
    let identity: GitCheckoutIdentity;
    let deadline: number;
    try {
      identity = this.#gitCheckout(workspace);
      await this.#awaitEndSaves(workspace, turns);
      // Start the shared 1s outbox settlement budget only after end checkpoints finish saving.
      deadline = performance.now() + 1000;
      const pendingCaptures = read.pendingCaptureEffectIds(turns.map((t) => t.id));
      if (pendingCaptures.length) {
        await this.#waitForTouchEffects(pendingCaptures, deadline);
      }
      if (plans.conflict(workspace)) throw new RestoreRefused("restore_frozen");
      const currentWorkspace = read.requireWorkspace(workspace.id);
      if (
        currentWorkspace.version !== workspace.version ||
        currentWorkspace.path !== workspace.path ||
        currentWorkspace.deliveryState !== workspace.deliveryState ||
        currentWorkspace.deliveryState === "removed" ||
        currentWorkspace.managed !== workspace.managed ||
        currentWorkspace.branch !== workspace.branch ||
        currentWorkspace.checkoutId !== workspace.checkoutId
      )
        throw new RestoreRefused("restore_stale");
      identity = this.#gitCheckout(currentWorkspace);
      for (const turn of turns) {
        if (this.#sessions.endOverlapped(turn.id)) throw new RestoreRefused("restore_snapshot");
      }
    } catch (error) {
      if (error instanceof RestoreRefused) throw error;
      throw new RestoreRefused(error instanceof CheckpointStale ? "restore_external" : "restore_snapshot", error);
    }
    if (this.#confirmedZeroRollbackChanges(target, identity)) {
      target.confirm();
      if (plans.conflict(workspace)) throw new RestoreRefused("restore_frozen");
      return null;
    }
    return this.#preparePreview(target, owner, await this.#validated(target, { identity, deadline }));
  }

  /** Called inside RestoreGate.run. The command, its receipt and the final state commit together. */
  async restore(
    target: Target,
    request: {
      planId: string;
      commandId: string;
      operationId: string;
      owner: PlanOwner;
      command: (files: FileChange[]) => Envelope;
    },
  ): Promise<FileChange[]> {
    const { planId: id, commandId, operationId, owner } = request;
    const plans = this.#orchestrator.restorePlans;
    const binding = this.#binding(target, owner);
    const eligible = () => {
      target.confirm();
      if (plans.conflict(target.workspace) || plans.byCommand(commandId)) throw new RestoreRefused("restore_frozen");
      const saved = plans.find(id);
      if (
        !saved ||
        saved.kind !== binding.kind ||
        saved.scope_version !== target.scope ||
        saved.thread_id !== binding.threadId ||
        saved.from_turn_id !== binding.fromTurnId ||
        saved.workspace_id !== target.workspace.id ||
        saved.workspace_version !== target.workspace.version ||
        saved.actor_id !== owner.actorId ||
        saved.auth_version !== owner.authVersion
      )
        throw new RestoreRefused("restore_stale");
      if (saved.expires_at <= Date.now()) throw new RestoreRefused("restore_expired");
      if (saved.status !== "prepared" || saved.command_id || this.#orchestrator.receipt(commandId))
        throw new RestoreRefused("restore_stale");
      return saved;
    };
    const saved = eligible();
    const files = plans.files(id);
    const verify = async () => {
      const chain = await this.#validated(target).catch((error: unknown) => {
        if (error instanceof RestoreRefused && error.reason === "restore_external") {
          throw new CheckpointStale(messages.restore_stale, { cause: error });
        }
        throw error;
      });
      if (
        saved.checkout_identity_json !== JSON.stringify(checkout(chain, target)) ||
        saved.checkout_id !== chain.identity.checkoutId ||
        saved.change_set_refs_json !== refs(chain) ||
        files.length !== chain.changes.length ||
        files.some((f, i) => f.path !== chain.changes[i]?.path || f.action !== chain.changes[i]?.action)
      )
        throw new RestoreRefused("restore_stale");
      for (const file of files) await verifyExpected(chain.identity, file);
      return chain;
    };
    const chain = await verify();
    eligible();
    let writing = false;
    let ordinal: number | undefined;
    try {
      const dir = plans.reserve(id, chain.top);
      const stage = join(dir, "target");
      await this.#checkpoints.stage(
        chain.top,
        chain.steps[0]!.before,
        files.filter((f) => f.target).map((f) => f.path),
        stage,
      );
      for (const [i, file] of files.entries()) {
        await verifyTarget(stage, file);
        await verifyExpected(chain.identity, file, join(dir, String(i)));
        plans.backedUp(id, i, file.expected);
      }
      await verify();
      for (const file of files) await verifyTarget(stage, file);
      eligible();
      plans.writing(id, operationId, commandId);
      writing = true;
      if (this.#hook) await this.#hook("writing", binding.fromTurnId);
      const created = new Map<string, string>();
      const assertHeadFile = () => {
        target.confirm();
        const identity = chain.identity;
        if (identity.kind !== "git" || !isDeepStrictEqual(restoreCheckout(target.workspace), identity))
          throw new CheckpointStale("checkout changed");
        this.#checkpoints.assertHeadFile(identity.gitDir.realpath, chain.head);
      };
      const checkHead = async () => {
        const identity = chain.identity;
        if (
          identity.kind !== "git" ||
          !isDeepStrictEqual(restoreCheckout(target.workspace), identity) ||
          (await this.#checkpoints.checkoutHead(chain.top, identity.gitDir.realpath)) !== chain.head ||
          !isDeepStrictEqual(restoreCheckout(target.workspace), identity)
        )
          throw new CheckpointStale("checkout or HEAD changed");
        target.confirm();
      };
      for (const [i, file] of files.entries()) {
        ordinal = i;
        await writeFileStep(chain.identity, file, stage, created, checkHead, assertHeadFile);
        plans.step(id, i, "written");
        await verifyWritten(chain.identity, file, created);
        plans.step(id, i, "verified");
        ordinal = undefined;
        if (this.#hook) await this.#hook("verified", binding.fromTurnId, i);
      }
      if (this.#hook) await this.#hook("beforeCommit", binding.fromTurnId);
      // Hashing later files yields. Recheck every inode and ancestor together at commit.
      const rechecks = [];
      for (const file of files) rechecks.push(await verifyWritten(chain.identity, file, created));
      await checkHead();
      for (const recheck of rechecks) recheck();
      assertHeadFile();
      this.#orchestrator.dispatchAll([request.command(chain.changes)], () => plans.finish(id, "committed"));
    } catch (error) {
      if (error instanceof RestoreCrash) throw error;
      if (writing) {
        throw new RestoreRefused("restore_frozen", plans.failWriting(id, ordinal, error));
      }
      if (plans.find(id)?.status === "prepared") plans.finish(id, "aborted", "not_started");
      plans.release(id);
      throw error;
    }
    if (this.#hook) await this.#hook("committed", binding.fromTurnId);
    plans.release(id);
    return chain.changes;
  }

  async #idle(root: CheckoutIdentity): Promise<void> {
    const read = this.#orchestrator.readModel;
    const checked = new Set<string>();
    for (;;) {
      const active = read.activeTurns().find((turn) => !checked.has(turn.workspaceId));
      if (!active) return;
      const workspace = read.requireWorkspace(active.workspaceId);
      if (await intersects(root, workspace)) throw new RestoreRefused("restore_busy");
      checked.add(workspace.id);
    }
  }

  async #waitForTouchEffects(pending: readonly number[], deadline: number): Promise<void> {
    const read = this.#orchestrator.readModel;
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new RestoreRefused("restore_unknown");
      await delay(Math.min(25, remaining));
      const state = read.restoreTouchState(pending);
      if (state === "failed" || performance.now() > deadline) throw new RestoreRefused("restore_unknown");
      if (state === "done") return;
    }
  }

  async #settledRecords(root: CheckoutIdentity, turns: Turn[], deadline = performance.now() + 1000) {
    const first = turns[0]!;
    const read = this.#orchestrator.readModel;
    const selected = new Set(turns.map((t) => t.id));
    // The worker also runs unrelated effects (including title generation). Never wait for global idle.
    for (;;) {
      const startSequence = this.#orchestrator.events.headSequence();
      const records = read.restoreRecords(first.id);
      const pending: number[] = [];
      const relevant = [];
      const physicalPeers = new Set<string>();
      const roots = new Map<string, CheckoutIdentity>();
      for (const { source, settled, pendingId, sequence } of records) {
        const threadId = source.type === "item.recorded" ? source.payload.item.threadId : source.payload.threadId;
        const mine = threadId === first.threadId;
        if (mine && source.type === "item.recorded" && !selected.has(source.payload.item.turnId)) continue;
        let peer = roots.get(threadId);
        if (!peer) {
          const thread = read.thread(threadId);
          const w = thread ? read.requireWorkspace(thread.workspaceId) : read.formerWorkspace(threadId, sequence);
          if (!w) throw new RestoreRefused("restore_unknown");
          if (
            w.kind === "scratch" &&
            source.type === "turn.completed" &&
            !contains(root.workspaceRoot.realpath, physicalPath(w.path)) &&
            !contains(physicalPath(w.path), root.workspaceRoot.realpath)
          )
            continue;
          peer = resolveCheckout(w);
          roots.set(threadId, peer);
        }
        const dir = peer.workspaceRoot.realpath;
        if (!mine && source.type === "item.recorded") {
          const { item, physicalKeys } = source.payload;
          if (
            item.kind !== "tool_call" ||
            item.tool.kind !== "file_change" ||
            physicalKeys?.length !== item.tool.changes.length
          )
            throw new RestoreRefused("restore_unknown");
          for (const key of physicalKeys) physicalPeers.add(key);
        }
        if (source.type !== "files.touched" && !overlap(root, peer)) {
          // A tool may have used an alias outside the peer's own checkout.
          if (source.type !== "item.recorded") continue;
          const item = source.payload.item;
          if (item.kind !== "tool_call" || item.tool.kind !== "file_change")
            throw new RestoreRefused("restore_unknown");
          if (!item.tool.changes.some((c) => contains(root.workspaceRoot.realpath, physicalPath(resolve(dir, c.path)))))
            continue;
        }
        if (!settled) {
          if (pendingId === null) throw new RestoreRefused("restore_unknown");
          pending.push(pendingId);
        }
        relevant.push({ source, mine, dir });
      }
      if (!pending.length) return { startSequence, records, relevant, physicalPeers };

      await this.#waitForTouchEffects(pending, deadline);
      // The worker commits files.touched and done together. Re-read the log, including any new peer activity.
      await this.#idle(root);
    }
  }

  async #validated(
    target: Target,
    settled?: { identity: GitCheckoutIdentity; deadline: number },
  ): Promise<VerifiedChain> {
    const { turns, workspace } = target;
    if (this.#orchestrator.restorePlans.conflict(workspace)) throw new RestoreRefused("restore_frozen");
    const first = turns[0]!;
    const read = this.#orchestrator.readModel;
    let plan: RestoreChain & { identity: CheckoutIdentity };
    try {
      const identity = settled?.identity ?? this.#gitCheckout(workspace);
      const root = identity.workspaceRoot.realpath;
      await this.#idle(identity);
      if (settled) {
        for (const turn of turns) {
          if (turn.workspaceId !== workspace.id || turn.workspaceVersion !== workspace.version)
            throw new RestoreRefused("restore_stale");
          if (this.#sessions.endOverlapped(turn.id)) throw new RestoreRefused("restore_snapshot");
        }
      } else {
        await this.#awaitEndSaves(workspace, turns);
      }

      const { startSequence, records, relevant, physicalPeers } = await this.#settledRecords(
        identity,
        turns,
        settled?.deadline,
      );
      const firstEdit = new Map<string, string>();
      const seen = new Set<string>();
      const others = new Set<string>();
      const peerTurns = new Map<string, string>();
      for (const { source, mine, dir } of relevant) {
        if (source.type === "turn.completed") {
          if (mine) seen.add(source.payload.turnId);
          else peerTurns.set(source.payload.turnId, dir);
        } else if (source.type === "files.touched") {
          const touch = source.payload;
          if (!mine) {
            for (const path of source.payload.paths) others.add(resolve(dir, path));
            for (const key of touch.identities ?? []) physicalPeers.add(key.physicalKey);
          }
        } else {
          const item = source.payload.item;
          if (item.kind !== "tool_call" || item.tool.kind !== "file_change" || item.status !== "completed") {
            throw new RestoreRefused("restore_unknown");
          }
          if (mine) continue;
          for (const { path } of item.tool.changes) {
            if (isOmittedFileChangeMarker(path)) throw new RestoreRefused("restore_unknown");
            const full = resolve(dir, path);
            others.add(full);
            // Side chats have no file_touches row. Resolve aliases even after their thread has gone.
            // A vanished parent could itself have been the alias. Do not infer identity from its spelling.
            try {
              realpathSync(dirname(full));
            } catch (error) {
              throw new RestoreRefused("restore_unknown", error);
            }
            others.add(physicalPath(full));
          }
        }
      }

      // A deleted peer releases its refs. Its retired capture evidence remains even after GC or event pruning.
      for (const [turnId, dir] of peerTurns) {
        const peer = read.peerCapture(turnId);
        if (!peer?.beforeTree || !peer.afterTree || peer.status === "failed")
          throw new RestoreRefused("restore_snapshot");
        for (const file of peer.files) {
          for (const path of repoPaths(file)) others.add(resolve(dir, path.slice(peer.scopePrefix.length)));
          for (const key of [file.physicalKey, file.oldPhysicalKey]) if (key) physicalPeers.add(key);
        }
      }
      const captures = turns.map((turn) => {
        const capture = read.turnCapture(turn.id);
        if (
          !capture ||
          !seen.has(turn.id) ||
          capture.set.environmentId !== identity.environmentId ||
          capture.set.checkoutId !== identity.checkoutId ||
          capture.set.workspaceId !== workspace.id ||
          capture.set.workspaceVersion !== workspace.version ||
          !capture.set.beforeTree ||
          !capture.set.afterTree
        )
          throw new RestoreRefused("restore_snapshot");
        if (capture.files.some((f) => f.peerTouched)) throw new RestoreRefused("restore_conflict");
        if (!capture.set.complete || capture.files.some((f) => f.attribution !== "confirmed"))
          throw new RestoreRefused("restore_unknown");
        return capture;
      });
      plan = {
        identity,
        ...(await this.#checkpoints.restoreChain(
          root,
          turns.map((t) => t.id),
        )),
      };
      requireCompleteList(plan.changes);
      await this.#idle(identity);
      if ((await this.#checkpoints.checkoutHead(plan.top, identity.gitDir.realpath)) !== plan.head)
        throw new RestoreRefused("restore_stale");
      if (JSON.stringify(restoreCheckout(read.requireWorkspace(workspace.id))) !== JSON.stringify(identity))
        throw new RestoreRefused("restore_stale");
      if (plan.top !== identity.root.realpath || resolve(plan.top, plan.prefix) !== root) {
        throw new RestoreRefused("restore_snapshot");
      }
      if (startSequence !== this.#orchestrator.events.headSequence()) {
        const latest = read.restoreRecords(first.id);
        if (latest.length !== records.length || latest.at(-1)?.sequence !== records.at(-1)?.sequence) {
          throw new RestoreRefused("restore_unknown");
        }
      }

      for (const key of fileKeys(identity, [...others])) physicalPeers.add(key.physicalKey);
      for (const [i, step] of plan.steps.entries()) {
        const { set, files } = captures[i]!;
        if (
          !matchesCapture(set, step.before, step.end, plan.prefix) ||
          read.turnCaptureSummary(step.turnId)?.set.id !== set.id ||
          this.#sessions.endOverlapped(step.turnId)
        )
          throw new RestoreRefused("restore_snapshot");
        step.changeSetId = set.id;
        step.captureVersion = set.captureVersion;
        const expected = new Map<string, string | null>();
        for (const file of files) {
          expected.set(file.repoPath, file.runtimeEvidence.physicalKey);
          if (file.oldRepoPath) expected.set(file.oldRepoPath, file.runtimeEvidence.oldPhysicalKey);
          for (const tool of file.toolEvidence) {
            if (!firstEdit.has(tool.repoPath)) firstEdit.set(tool.repoPath, tool.change);
          }
        }
        if (expected.size !== step.paths.length) throw new RestoreRefused("restore_unknown");
        const keys = fileKeys(identity, step.paths);
        for (const [index, path] of step.paths.entries()) {
          const full = resolve(root, path);
          const key = keys[index]!.physicalKey;
          if (others.has(full) || physicalPeers.has(key)) throw new RestoreRefused("restore_conflict");
          if (!contains(root, full) || expected.get(plan.prefix + path) !== key)
            throw new RestoreRefused("restore_unknown");
        }
      }
      for (const change of plan.changes) {
        if (change.action === "remove" && firstEdit.get(change.path) !== "add")
          throw new RestoreRefused("restore_unknown");
      }
    } catch (error) {
      if (error instanceof RestoreRefused) throw error;
      throw new RestoreRefused(error instanceof CheckpointStale ? "restore_external" : "restore_snapshot", error);
    }
    target.confirm();
    return plan;
  }
}
