import { readdirSync, rmSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { ResourceRef, resourceKey } from "@suco/protocol";
import type { Database } from "../storage/db.ts";
import { digestOf } from "./files.ts";

export function resetResources(db: Database) {
  db.exec(`DELETE FROM resource_edit_pins; DELETE FROM artifact_uploads; DELETE FROM preview_sessions; DELETE FROM annotations; DELETE FROM artifacts;
  DELETE FROM manifests; DELETE FROM workspace_snapshots; DELETE FROM user_inputs; DELETE FROM blobs;`);
}

// One database per environment. A fork can still need a revision after the source turn or thread disappeared.
export function collect(db: Database, now: number, leased: ResourceRef[]) {
  db.prepare("DELETE FROM resource_edit_pins WHERE expires_at<=?").run(now);
  const roots = db
    .prepare(`SELECT r.value ref FROM items i,json_each(i.content,'$.resources') r
   UNION ALL SELECT r.value FROM queue_entries q,json_each(q.resources) r
   UNION ALL SELECT ref FROM resource_edit_pins`)
    .all()
    .map((row) => ResourceRef.parse(JSON.parse(String(row.ref))));
  const ids = new Set([...roots, ...leased].map(resourceKey));
  const artifacts = new Set(
    [...roots, ...leased].flatMap((r) => (r.kind === "artifact_revision" ? [r.artifactId] : [])),
  );
  const cutoff = now - 86400000;
  db.prepare("DELETE FROM artifact_uploads WHERE expires_at<=?").run(now);
  db.prepare("DELETE FROM preview_sessions WHERE expires_at<=?").run(now);
  db.prepare("DELETE FROM user_inputs WHERE state='deleted' OR (state='staged' AND expires_at<=?)").run(now);
  for (const row of db
    .prepare("SELECT id,environment_id FROM user_inputs WHERE state='committed' AND committed_at<=?")
    .all(cutoff)) {
    if (!ids.has(JSON.stringify([row.environment_id, "user_input", row.id])))
      db.prepare("DELETE FROM user_inputs WHERE id=?").run(row.id!);
  }
  for (const row of db.prepare("SELECT rowid,* FROM workspace_snapshots WHERE created_at<=?").all(cutoff)) {
    if (!ids.has(snapshotKey(row))) db.prepare("DELETE FROM workspace_snapshots WHERE rowid=?").run(row.rowid!);
  }
  const orphaned = db
    .prepare(`SELECT id FROM artifacts a WHERE NOT EXISTS
  (SELECT 1 FROM threads t WHERE t.id=a.thread_id AND (a.turn_id IS NULL OR EXISTS(SELECT 1 FROM turns WHERE id=a.turn_id AND thread_id=t.id)))
  AND NOT EXISTS(SELECT 1 FROM annotations WHERE artifact_id=a.id)
  AND NOT EXISTS(SELECT 1 FROM preview_sessions WHERE artifact_id=a.id AND revoked_at IS NULL)`)
    .all();
  for (const row of orphaned)
    if (!artifacts.has(String(row.id))) {
      // Keep revocation evidence until expiry, without letting a revoked lease pin an orphan.
      db.prepare("DELETE FROM preview_sessions WHERE artifact_id=? AND revoked_at IS NOT NULL").run(row.id!);
      db.prepare("DELETE FROM artifacts WHERE id=?").run(row.id!);
    }
  db.exec(`DELETE FROM manifests WHERE NOT EXISTS(SELECT 1 FROM artifact_revisions WHERE manifest_id=manifests.id);
  DELETE FROM blobs WHERE NOT EXISTS(SELECT 1 FROM manifest_entries e WHERE e.blob_digest=blobs.digest)
    AND NOT EXISTS(SELECT 1 FROM user_inputs u WHERE u.blob_digest=blobs.digest)
    AND NOT EXISTS(SELECT 1 FROM workspace_snapshots w WHERE w.digest=blobs.digest)`);
}
function snapshotKey(row: Record<string, unknown>) {
  return JSON.stringify([row.environment_id, "workspace_file", [row.workspace_id, row.repo_path, row.digest]]);
}
function prune(dir: string, keep: Set<string>) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of readdirSync(dir)) if (!keep.has(name)) rmSync(join(dir, name), { recursive: true, force: true });
}
// Recompute from current metadata even on clear retry. A later upload can legitimately reuse a digest.
export function pruneFiles(db: Database, root: string, environmentId: string) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  const ids = (sql: string) =>
    new Set(
      db
        .prepare(sql)
        .all()
        .map((r) => String(r.id)),
    );
  prune(
    join(root, "staging"),
    ids("SELECT id FROM user_inputs WHERE state='staged' UNION SELECT id FROM artifact_uploads"),
  );
  prune(join(root, "inputs"), ids("SELECT id FROM user_inputs WHERE state='committed'"));
  prune(
    join(root, "snapshots"),
    new Set(
      db
        .prepare("SELECT * FROM workspace_snapshots")
        .all()
        .map((r) => digestOf(snapshotKey(r))),
    ),
  );
  const blobs = join(root, "blobs");
  if (lstatSync(blobs, { throwIfNoEntry: false })?.isDirectory())
    prune(join(blobs, environmentId), ids("SELECT digest id FROM blobs"));
  const artifacts = join(root, "artifacts");
  if (!lstatSync(artifacts, { throwIfNoEntry: false })?.isDirectory()) return;
  const live = ids("SELECT id FROM artifacts");
  prune(artifacts, live);
  for (const id of live) {
    const revisions = db.prepare("SELECT id FROM artifact_revisions WHERE artifact_id=?").all(id);
    prune(join(artifacts, id), new Set(revisions.map((r) => String(r.id))));
  }
}
