import { resourceKey, type Thread } from "@suco/protocol";
import type { ReadModel } from "../orchestration/readModel.ts";
import { hasFullSessionAccess } from "../orchestration/sessionAccess.ts";
import type { Database } from "../storage/db.ts";
import { readableThreadPinSql } from "./model.ts";

export { authorizeArtifactAccess, isArtifactRevisionAuthorized, type ArtifactAccessGrant } from "./artifactAccess.ts";

function isResourceKeyPinnedToAuthorizedThread(
  model: ReadModel,
  db: Database,
  environmentId: string,
  thread: Thread,
  key: string,
  now: number,
  directOnly = false,
): boolean {
  if (directOnly) {
    const row = db
      .prepare(
        `SELECT 1 FROM resource_pins
         WHERE environment_id = ?
           AND thread_id = ?
           AND owner_kind IN ('item', 'task')
           AND resource_key = ?
         LIMIT 1`,
      )
      .get(environmentId, thread.id, key);
    return row !== undefined;
  }
  const rows = db
    .prepare(
      `SELECT DISTINCT p.thread_id AS threadId
       FROM resource_pins p
       WHERE p.environment_id = ?
         AND p.resource_key = ?
         AND p.thread_id != ''
         AND ${readableThreadPinSql("?")}`,
    )
    .all(environmentId, key, now) as Array<{ threadId: string }>;
  for (const row of rows) {
    if (row.threadId === thread.id) return true;
    const owner = model.thread(row.threadId);
    if (owner && hasFullSessionAccess(model, thread, owner)) return true;
  }
  return false;
}

/**
 * Thread-level authorization for committed `user_input` resources.
 * Grants access only when the input is committed AND held by a readable pin on `thread` (or, when
 * `directOnly` is false, a thread to which `thread` holds full session access). Never grants access across
 * unrelated threads, chat-only session links, stashes, or undelivered `incoming` queue entries.
 */
export function isUserInputAuthorized(
  model: ReadModel,
  db: Database,
  environmentId: string,
  thread: Thread,
  inputId: string,
  options: { now?: number; directOnly?: boolean } = {},
): boolean {
  const committed = db
    .prepare("SELECT 1 FROM user_inputs WHERE id = ? AND environment_id = ? AND state = 'committed'")
    .get(inputId, environmentId);
  if (!committed) return false;
  const key = resourceKey({ environmentId, kind: "user_input", inputId });
  return isResourceKeyPinnedToAuthorizedThread(
    model,
    db,
    environmentId,
    thread,
    key,
    options.now ?? Date.now(),
    options.directOnly ?? false,
  );
}

/**
 * Thread-level authorization for immutable `workspace_snapshots` resources.
 * Requires the snapshot row to exist AND be held by a readable pin on `thread` (or, when `directOnly`
 * is false, a thread with full session access). Never grants access across unrelated threads
 * merely because they share an environment or project workspace.
 */
export function isWorkspaceSnapshotAuthorized(
  model: ReadModel,
  db: Database,
  environmentId: string,
  thread: Thread,
  workspaceId: string,
  repoPath: string,
  digest: string,
  options: { now?: number; directOnly?: boolean } = {},
): boolean {
  const exists = db
    .prepare(
      "SELECT 1 FROM workspace_snapshots WHERE environment_id = ? AND workspace_id = ? AND repo_path = ? AND digest = ?",
    )
    .get(environmentId, workspaceId, repoPath, digest);
  if (!exists) return false;
  const key = resourceKey({ environmentId, kind: "workspace_file", workspaceId, repoPath, digest });
  return isResourceKeyPinnedToAuthorizedThread(
    model,
    db,
    environmentId,
    thread,
    key,
    options.now ?? Date.now(),
    options.directOnly ?? false,
  );
}
