import { randomUUID } from "node:crypto";
import { CommandRejectionCode, type RpcParams, type RpcResult, type Workspace } from "@suco/protocol";
import {
  assertSameCommand,
  type CommandIdentity,
  type Envelope,
  type Orchestrator,
} from "../orchestration/orchestrator.ts";
import { CommandRejected } from "../orchestration/types.ts";
import type { Database } from "../storage/db.ts";

export type Kind = "create" | "deliver" | "retain" | "remove";
type Params = RpcParams<`worktree.${Kind}`>;
export type Delivery = RpcResult<"worktree.deliver">;
export interface Evidence {
  digest: string;
  sourceCheckoutId?: string;
  head?: string;
  before?: string;
  targetCheckoutId?: string;
  targetBranch?: string;
  delivery?: Delivery;
  /** Persisted before Git runs. A failed or interrupted write with unknown outcome blocks removal. */
  executing?: boolean;
  removing?: boolean;
  result?: unknown;
}
export interface Operation {
  command_id: string;
  actor_id: string;
  workspace_id: string;
  source_workspace_id: string;
  common_git_dir_key: string;
  branch: string;
  base_ref: string;
  target_branch: string | null;
  target_path: string;
  kind: Kind;
  created_at: number;
  result_json: string | null;
}

export class WorktreeOperations {
  readonly #db: Database;
  readonly #o: Orchestrator;
  constructor(db: Database, o: Orchestrator) {
    this.#db = db;
    this.#o = o;
  }
  previous(commandId: string, identity: CommandIdentity) {
    const result = this.#o.rpcResult(commandId, identity);
    if (result !== undefined) return result;
    const row = this.#db.prepare("SELECT * FROM worktree_operations WHERE command_id=?").get(commandId);
    if (!row) return;
    const data = JSON.parse(String(row.result_json)) as Evidence | null;
    assertSameCommand({ actorId: String(row.actor_id), digest: data?.digest ?? "" }, identity);
    throw new CommandRejected(
      CommandRejectionCode.safeParse(row.error_code).data ?? "worktree_failed",
      String(row.error_message ?? "operation already started"),
    );
  }
  begin(kind: Kind, params: Params, identity: CommandIdentity, w: Workspace, key: string, data: Evidence) {
    const now = Date.now();
    this.#db
      .prepare(`INSERT INTO worktree_operations(operation_id,command_id,environment_id,workspace_id,source_workspace_id,common_git_dir_key,kind,branch,base_ref,target_branch,target_path,status,result_json,actor_id,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`)
      .run(
        randomUUID(),
        params.commandId,
        w.environmentId,
        w.id,
        w.sourceWorkspaceId,
        key,
        kind,
        w.branch,
        w.baseRef,
        data.targetBranch ?? null,
        w.path,
        JSON.stringify(data),
        identity.actorId,
        now,
        now,
      );
  }
  record(id: string, data: Evidence) {
    this.#db
      .prepare(
        "UPDATE worktree_operations SET result_json=?,target_branch=coalesce(?,target_branch),updated_at=? WHERE command_id=? AND status='pending'",
      )
      .run(JSON.stringify(data), data.targetBranch ?? null, Date.now(), id);
  }
  fail(id: string, error: unknown) {
    this.#db
      .prepare(
        "UPDATE worktree_operations SET status='failed',error_code=?,error_message=?,updated_at=? WHERE command_id=? AND status='pending'",
      )
      .run(error instanceof CommandRejected ? error.code : "worktree_failed", String(error), Date.now(), id);
  }
  commit<T>(
    id: string,
    identity: CommandIdentity,
    kind: Kind,
    w: Workspace,
    data: Evidence,
    result: T,
    options: { remove?: boolean | undefined; conflict?: boolean; delegation?: Envelope | undefined } = {},
  ): T {
    const { remove = false, conflict = false, delegation } = options;
    this.#o.dispatchAll(
      conflict
        ? []
        : [
            {
              commandId: id,
              identity,
              command: { type: "worktree.commit", workspace: w, action: kind, remove },
              rpcResult: result,
            },
            ...(delegation ? [delegation] : []),
          ],
      () => {
        if (conflict) this.#o.recordResult(id, identity, "worktree.deliver", result);
        const row = this.#db
          .prepare(
            "UPDATE worktree_operations SET status=?,result_json=?,updated_at=? WHERE command_id=? AND status='pending'",
          )
          .run(conflict ? "conflict" : "committed", JSON.stringify({ ...data, result }), Date.now(), id);
        if (row.changes !== 1) throw new Error("missing pending worktree operation");
      },
    );
    return result;
  }
  latestDelivery(id: string) {
    const row = this.#db
      .prepare(
        "SELECT status,result_json FROM worktree_operations WHERE workspace_id=? AND kind='deliver' AND (status IN ('conflict','committed') OR (status='failed' AND json_extract(result_json,'$.executing')=1)) ORDER BY rowid DESC LIMIT 1",
      )
      .get(id);
    if (row) return { conflict: row.status !== "committed", data: JSON.parse(String(row.result_json)) as Evidence };
  }
  lastSuccess(id: string, targetBranch: string) {
    const row = this.#db
      .prepare(
        "SELECT result_json FROM worktree_operations WHERE workspace_id=? AND kind='deliver' AND status='committed' AND target_branch=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(id, targetBranch);
    return row ? (JSON.parse(String(row.result_json)) as Evidence) : undefined;
  }
  creation(id: string) {
    const row = this.#db
      .prepare("SELECT * FROM worktree_operations WHERE workspace_id=? AND kind='create' AND status='committed'")
      .get(id) as unknown as Operation | undefined;
    if (!row) throw new CommandRejected("not_managed_worktree", "no committed worktree creation");
    return { row, data: JSON.parse(String(row.result_json)) as Evidence };
  }
  pending() {
    return this.#db
      .prepare("SELECT * FROM worktree_operations WHERE environment_id=? AND status='pending' ORDER BY rowid")
      .all(this.#o.environmentId) as unknown as Operation[];
  }
}
