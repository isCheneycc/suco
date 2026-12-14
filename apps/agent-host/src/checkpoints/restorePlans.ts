import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CheckoutIdentity, type FrozenRestore, type Workspace } from "@suco/protocol";
import { type Database, transaction } from "../storage/db.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { processTempRoot } from "../temp.ts";
import { contains, overlap, physicalPath, resolveCheckout, writerOverlaps } from "../workspaces/checkoutIdentity.ts";
import type { FileChange } from "./checkpoints.ts";

export interface PlanOwner {
  actorId: string;
  authVersion: number;
}
export interface PlanBinding extends PlanOwner {
  kind: "turn_undo" | "thread_rollback";
  threadId: string;
  fromTurnId: string;
  scope: string;
  workspace: Workspace;
}
export interface RestoreFile extends FileChange {
  physicalKey: string;
  expectedIdentity: { parents: (string | null)[]; leaf: string | null };
  expected: FileState;
  target: FileState;
}
export type FileState = { digest: string; mode: number } | null;
export type RestorePhase = "writing" | "verified" | "beforeCommit" | "committed";
export type RestoreHook = (phase: RestorePhase, turnId: string, ordinal?: number) => Promise<void>;

interface Plan {
  plan_id: string;
  environment_id: string;
  kind: PlanBinding["kind"];
  thread_id: string;
  from_turn_id: string;
  command_id: string | null;
  scope_version: string;
  workspace_id: string;
  workspace_version: number;
  checkout_id: string;
  checkout_identity_json: string;
  change_set_refs_json: string;
  actor_id: string;
  auth_version: number;
  expires_at: number;
  status: "prepared" | "writing" | "committed" | "aborted" | "partial" | "unknown";
  outcome_detail: string | null;
  backup_ref: string | null;
  resolved_at: number | null;
}
export interface PinnedCheckout {
  identity: CheckoutIdentity;
  head: string;
  path: string;
  fileCount: number;
}
export function pinned(plan: Plan): PinnedCheckout {
  return JSON.parse(plan.checkout_identity_json);
}

const intersects = (a: string, b: string) => contains(a, b) || contains(b, a);
const blocked = () =>
  new CommandRejected("restore_frozen", "上次文件恢复未完成，该工作区已冻结写入；请核对文件并解除冻结后再试");
const frozenWhere = "status IN ('partial','unknown') AND resolved_at IS NULL";
// If SQLite cannot record the failure after a mutation, a writing row without its
// live owner is still a barrier. Only reconciliation can classify it.
const barrierWhere = `(${frozenWhere}) OR status='writing'`;
const disposable = "(status IN ('committed','aborted') OR resolved_at IS NOT NULL)";

const sameDirectory = (a: CheckoutIdentity["root"], b: CheckoutIdentity["root"]) => a.dev === b.dev && a.ino === b.ino;

// Realpaths change on rename. Follow the writer's ancestors by device and inode,
// and compare the worktree-specific gitDir (never the common object store).
function movedOverlap(current: CheckoutIdentity, frozen: CheckoutIdentity) {
  if (
    current.kind === "git" &&
    frozen.kind === "git" &&
    (sameDirectory(current.root, frozen.root) || sameDirectory(current.gitDir, frozen.gitDir)) &&
    intersects(current.subtreePrefix, frozen.subtreePrefix)
  )
    return true;
  for (let dir = current.workspaceRoot.realpath; ; dir = dirname(dir)) {
    const info = statSync(dir, { bigint: true });
    if (String(info.dev) === frozen.workspaceRoot.dev && String(info.ino) === frozen.workspaceRoot.ino) return true;
    if (dirname(dir) === dir) return false;
  }
}

/** Operational journal. No foreign key to projections: a rollback removes its own turns. */
export class RestorePlans {
  readonly #db: Database;
  readonly #environment: string;
  readonly #log: (error: unknown) => void;
  readonly #active = new Set<string>();
  constructor(db: Database, environment: string, log: (error: unknown) => void) {
    this.#db = db;
    this.#environment = environment;
    this.#log = log;
  }

  find(id: string) {
    return this.#db
      .prepare("SELECT * FROM restore_plans WHERE environment_id=? AND plan_id=?")
      .get(this.#environment, id) as unknown as Plan | undefined;
  }
  byCommand(id: string) {
    return this.#db
      .prepare("SELECT * FROM restore_plans WHERE command_id=? AND environment_id=?")
      .get(id, this.#environment) as unknown as Plan | undefined;
  }
  hasFrozen() {
    return this.#frozen().length > 0;
  }
  #frozen() {
    const rows = this.#db
      .prepare(`SELECT * FROM restore_plans WHERE environment_id=? AND (${barrierWhere}) ORDER BY created_at`)
      .all(this.#environment) as unknown as Plan[];
    return rows.filter((row) => row.status !== "writing" || !this.#active.has(row.plan_id));
  }
  conflict(w: Workspace) {
    for (const plan of this.#frozen()) {
      const { identity, path } = pinned(plan);
      if (plan.workspace_id === w.id) return plan;
      if (intersects(w.path, path) || intersects(w.path, identity.workspaceRoot.realpath)) return plan;
      try {
        const current = resolveCheckout(w);
        if (overlap(current, identity) || movedOverlap(current, identity)) return plan;
      } catch {
        try {
          if (intersects(physicalPath(w.path), identity.workspaceRoot.realpath)) return plan;
        } catch {
          return plan;
        }
      }
    }
  }
  frozen(w: Workspace, canResolve: (owner: string) => boolean): FrozenRestore | null {
    const plan = this.conflict(w);
    if (!plan || (plan.status !== "partial" && plan.status !== "unknown")) return null;
    return {
      planId: plan.plan_id,
      canResolve: canResolve(plan.actor_id),
      status: plan.status,
      detail: plan.outcome_detail ?? plan.status,
      affectedFiles: this.files(plan.plan_id).map(({ path, action }) => ({ path, action })),
    };
  }
  assertWritable(workspace: Workspace) {
    if (this.conflict(workspace)) throw blocked();
  }
  async checkWriter(workspace: Workspace) {
    this.assertWritable(workspace);
    for (const plan of this.#frozen()) {
      let writer;
      try {
        writer = resolveCheckout(workspace);
      } catch (error) {
        if (workspace.kind === "scratch" && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw blocked();
      }
      if (await writerOverlaps(writer, pinned(plan).identity)) throw blocked();
    }
  }

  prepare(binding: PlanBinding, checkout: PinnedCheckout, refs: string, files: RestoreFile[]) {
    const planId = randomUUID();
    const now = Date.now();
    const expiresAt = now + 15 * 60_000;
    const { workspace } = binding;
    this.collect();
    transaction(this.#db, () => {
      this.#db
        .prepare(`INSERT INTO restore_plans(plan_id,environment_id,kind,thread_id,from_turn_id,scope_version,
        workspace_id,workspace_version,checkout_id,checkout_identity_json,change_set_refs_json,actor_id,auth_version,
        expires_at,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?)`)
        .run(
          planId,
          this.#environment,
          binding.kind,
          binding.threadId,
          binding.fromTurnId,
          binding.scope,
          workspace.id,
          workspace.version,
          checkout.identity.checkoutId,
          JSON.stringify(checkout),
          refs,
          binding.actorId,
          binding.authVersion,
          expiresAt,
          now,
          now,
        );
      const insert = this.#db.prepare(`INSERT INTO restore_plan_files(plan_id,ordinal,repo_path,physical_key,action,
        expected_present,expected_digest,expected_mode,expected_identity_json,target_present,target_digest,target_mode,step_state,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)`);
      for (const [i, f] of files.entries()) {
        insert.run(
          planId,
          i,
          f.path,
          f.physicalKey,
          f.action,
          Number(!!f.expected),
          f.expected?.digest ?? null,
          f.expected?.mode ?? null,
          JSON.stringify(f.expectedIdentity),
          Number(!!f.target),
          f.target?.digest ?? null,
          f.target?.mode ?? null,
          now,
        );
      }
    });
    return { planId, expiresAt };
  }

  files(id: string): RestoreFile[] {
    return this.#db
      .prepare("SELECT * FROM restore_plan_files WHERE plan_id=? ORDER BY ordinal")
      .all(id)
      .map((row) => {
        const state = (key: string) =>
          row[key + "_present"] ? { digest: row[key + "_digest"] as string, mode: row[key + "_mode"] as number } : null;
        return {
          path: row.repo_path as string,
          physicalKey: row.physical_key as string,
          expectedIdentity: JSON.parse(String(row.expected_identity_json)),
          action: row.action as FileChange["action"],
          expected: state("expected"),
          target: state("target"),
        };
      });
  }

  #path(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("invalid restore backup id");
    const database = this.#db.location();
    const root = join(database ? dirname(database) : processTempRoot(), "restore-backups");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const info = lstatSync(root);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
      throw new Error("unsafe backup directory");
    return join(root, id);
  }

  reserve(id: string, root: string) {
    const db = this.#db.location();
    if (db && contains(root, physicalPath(dirname(db)))) throw new Error("backup directory inside checkout");
    const path = this.#path(id);
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("restore backup already exists");
    if (contains(root, physicalPath(path))) throw new Error("backup directory inside working tree");
    if (
      !this.#db
        .prepare(
          "UPDATE restore_plans SET backup_ref=?,updated_at=? WHERE plan_id=? AND status='prepared' AND backup_ref IS NULL",
        )
        .run(id, Date.now(), id).changes
    )
      throw new Error("plan already reserved");
    this.#active.add(id);
    mkdirSync(path, { mode: 0o700 });
    return path;
  }
  backedUp(id: string, ordinal: number, state: FileState) {
    this.#db
      .prepare(`UPDATE restore_plan_files SET backup_present=?,backup_digest=?,backup_mode=?,backup_ref=?,
      step_state='backed_up',updated_at=? WHERE plan_id=? AND ordinal=?`)
      .run(
        Number(!!state),
        state?.digest ?? null,
        state?.mode ?? null,
        state ? `${id}/${ordinal}` : null,
        Date.now(),
        id,
        ordinal,
      );
  }
  step(id: string, ordinal: number, state: "written" | "verified" | "failed") {
    this.#db
      .prepare("UPDATE restore_plan_files SET step_state=?,updated_at=? WHERE plan_id=? AND ordinal=?")
      .run(state, Date.now(), id, ordinal);
  }
  writing(id: string, operationId: string, commandId: string) {
    if (
      !this.#db
        .prepare(`UPDATE restore_plans SET status='writing',operation_id=?,command_id=?,updated_at=?
      WHERE plan_id=? AND status='prepared' AND command_id IS NULL`)
        .run(operationId, commandId, Date.now(), id).changes
    )
      throw new Error("restore already consumed");
  }
  failWriting(id: string, ordinal: number | undefined, cause: unknown) {
    const errors = [cause];
    try {
      if (ordinal !== undefined) this.step(id, ordinal, "failed");
    } catch (error) {
      errors.push(error);
    }
    try {
      this.finish(id, "partial", ordinal === undefined ? "commit_failed" : "write_failed");
    } catch (error) {
      errors.push(error);
    } finally {
      this.#active.delete(id);
    }
    return errors.length === 1 ? cause : new AggregateError(errors, "restore journal failure", { cause });
  }
  finish(id: string, status: "committed" | "aborted" | "partial" | "unknown", detail: string | null = null) {
    if (
      !this.#db
        .prepare(`UPDATE restore_plans SET status=?,outcome_detail=?,updated_at=? WHERE plan_id=?
      AND (status='writing' OR (status='prepared' AND ?='aborted'))`)
        .run(status, detail, Date.now(), id, status).changes
    )
      throw new Error("restore state changed");
  }
  resolve(id: string, receipt: () => void) {
    transaction(this.#db, () => {
      const now = Date.now();
      if (
        !this.#db
          .prepare(
            `UPDATE restore_plans SET resolved_at=?,updated_at=? WHERE plan_id=? AND environment_id=? AND ${frozenWhere}`,
          )
          .run(now, now, id, this.#environment).changes
      )
        throw new Error("restore is not frozen");
      receipt();
    });
    this.release(id);
  }

  release(id: string) {
    this.#active.delete(id);
    try {
      const row = this.#db.prepare(`SELECT backup_ref FROM restore_plans WHERE plan_id=? AND ${disposable}`).get(id);
      if (!row?.backup_ref) return;
      if (row.backup_ref !== id) throw new Error("invalid backup reference");
      rmSync(this.#path(id), { recursive: true, force: true });
      transaction(this.#db, () => {
        this.#db.prepare("UPDATE restore_plan_files SET backup_ref=NULL WHERE plan_id=?").run(id);
        this.#db.prepare("UPDATE restore_plans SET backup_ref=NULL,updated_at=? WHERE plan_id=?").run(Date.now(), id);
      });
    } catch (error) {
      this.#log(error);
    }
  }
  collect(startup = false) {
    const now = Date.now();
    for (const { plan_id } of this.#db
      .prepare(`SELECT plan_id FROM restore_plans WHERE environment_id=? AND status='prepared'
      AND (expires_at<=? OR ?)`)
      .all(this.#environment, now, Number(startup))) {
      const id = String(plan_id);
      if (!this.#active.has(id)) this.finish(id, "aborted", startup ? "not_started" : "expired");
    }
    for (const row of this.#db
      .prepare(`SELECT plan_id FROM restore_plans WHERE environment_id=? AND backup_ref IS NOT NULL AND ${disposable}`)
      .all(this.#environment))
      if (!this.#active.has(String(row.plan_id))) this.release(String(row.plan_id));
    this.#db
      .prepare(
        "DELETE FROM restore_plans WHERE environment_id=? AND status='aborted' AND command_id IS NULL AND backup_ref IS NULL AND expires_at<=?",
      )
      .run(this.#environment, now - 86400000);
  }
  interrupted() {
    return this.#db
      .prepare("SELECT * FROM restore_plans WHERE environment_id=? AND status='writing'")
      .all(this.#environment) as unknown as Plan[];
  }
}
