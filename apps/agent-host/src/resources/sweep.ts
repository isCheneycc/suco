import { lstatSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { EnvironmentId, type Manifest, ResourceRef, resourceKey } from "@suco/protocol";
import { type Database, assertEnvironmentConsistent, RESOURCE_SCOPED_TABLES } from "../storage/db.ts";
import { digestOf, inside } from "./files.ts";
import { deleteResourceHandles } from "./handles.ts";
import { verifyManifest } from "./model.ts";

export const PENDING_RESOURCE_REMOVALS_META_KEY = "pending_resource_removals";
const LEGACY_PENDING_SWEEP_PRUNE_META_KEY = "pending_sweep_prune";
const LEGACY_RESOURCE_ACTIVITY_META_KEY = "resource_activity";

const PENDING_REMOVAL_KEYS = ["staging", "blobs", "inputs", "snapshots", "artifacts", "artifactRevisions"] as const;
type PendingRemovalKey = (typeof PENDING_REMOVAL_KEYS)[number];

/**
 * Explicit, verified disk targets eligible for deletion during regular sweep/prune.
 * Stored as deduplicated JSON under `host_meta.pending_resource_removals`.
 */
export interface PendingResourceRemovals {
  staging?: string[];
  blobs?: string[];
  inputs?: string[];
  snapshots?: string[];
  artifacts?: string[];
  /** Encoded as `<artifactId>/<revisionId>` for interrupted `artifacts.revise` writes. */
  artifactRevisions?: string[];
}

/** Raised when resource metadata or disk state violates environment/reference integrity; aborts sweep without deleting. */
export class EnvironmentIntegrityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EnvironmentIntegrityError";
  }
}

export interface CollectResult {
  /** Total metadata rows deleted across staged and committed resource tables. */
  deleted: number;
  /** Committed resource rows deleted (committed/deleted `user_inputs`, `workspace_snapshots`, `artifacts`). */
  deletedCommitted: number;
  /** Explicit disk targets corresponding to metadata rows deleted by this collect pass. */
  removals: PendingResourceRemovals;
}

export interface PruneOptions {
  /** Additional explicit disk targets verified by the caller right before this prune pass. */
  removals?: PendingResourceRemovals;
  /** Reference timestamp for active preview_sessions integrity checks (defaults to `Date.now()`). */
  now?: number;
}

export interface PruneResult {
  /** Relative managed paths actually removed from disk during this prune call. */
  removed: string[];
  /**
   * Managed paths present on disk that are neither referenced by live DB metadata nor authorized for deletion.
   * Always preserved (0 `rmSync` calls) and returned for diagnostics.
   */
  preservedUnknown: string[];
}

function isSafeSegment(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0")
  );
}

function isSafeRevisionPair(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = value.split("/");
  return parts.length === 2 && isSafeSegment(parts[0]) && isSafeSegment(parts[1]);
}

function validateRemovalEntries(key: PendingRemovalKey, values: unknown): string[] {
  if (!Array.isArray(values)) {
    throw new EnvironmentIntegrityError(
      `pending_resource_removals.${key} in host_meta must be an array; refusing to prune resources`,
    );
  }
  const check = key === "artifactRevisions" ? isSafeRevisionPair : isSafeSegment;
  const out: string[] = [];
  for (const item of values) {
    if (!check(item)) {
      throw new EnvironmentIntegrityError(
        `pending_resource_removals.${key} contains invalid target ${JSON.stringify(item)}; refusing to prune resources`,
      );
    }
    out.push(item);
  }
  return out;
}

function normalizePendingRemovals(input: PendingResourceRemovals): PendingResourceRemovals {
  const out: PendingResourceRemovals = {};
  for (const key of PENDING_REMOVAL_KEYS) {
    const items = input[key];
    if (!items || items.length === 0) continue;
    const valid = validateRemovalEntries(key, items);
    const unique = [...new Set(valid)].toSorted();
    if (unique.length > 0) out[key] = unique;
  }
  return out;
}

export function isEmptyPendingRemovals(removals: PendingResourceRemovals): boolean {
  return PENDING_REMOVAL_KEYS.every((key) => !removals[key] || removals[key]!.length === 0);
}

function mergePendingRemovals(a: PendingResourceRemovals, b: PendingResourceRemovals): PendingResourceRemovals {
  const merged: PendingResourceRemovals = {};
  for (const key of PENDING_REMOVAL_KEYS) {
    const combined = [...(a[key] ?? []), ...(b[key] ?? [])];
    if (combined.length > 0) merged[key] = combined;
  }
  return normalizePendingRemovals(merged);
}

function subtractPendingRemovals(
  base: PendingResourceRemovals,
  remove: PendingResourceRemovals,
): PendingResourceRemovals {
  const next: PendingResourceRemovals = {};
  for (const key of PENDING_REMOVAL_KEYS) {
    const items = base[key];
    if (!items || items.length === 0) continue;
    const drop = new Set(remove[key] ?? []);
    const kept = items.filter((item) => !drop.has(item));
    if (kept.length > 0) next[key] = kept;
  }
  return normalizePendingRemovals(next);
}

export function readPendingResourceRemovals(db: Database): PendingResourceRemovals {
  const row = db.prepare("SELECT value FROM host_meta WHERE key = ?").get(PENDING_RESOURCE_REMOVALS_META_KEY);
  if (!row) return {};
  if (typeof row.value !== "string") {
    throw new EnvironmentIntegrityError("pending_resource_removals in host_meta is not a string; refusing to prune");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch (error) {
    throw new EnvironmentIntegrityError(
      `pending_resource_removals in host_meta is corrupt JSON: ${error instanceof Error ? error.message : String(error)}; refusing to prune`,
      { cause: error },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new EnvironmentIntegrityError(
      "pending_resource_removals in host_meta must be a JSON object; refusing to prune",
    );
  }
  const allowed = new Set<string>(PENDING_REMOVAL_KEYS);
  for (const key of Object.keys(parsed)) {
    if (!allowed.has(key)) {
      throw new EnvironmentIntegrityError(
        `pending_resource_removals in host_meta contains unknown key ${JSON.stringify(key)}; refusing to prune`,
      );
    }
  }
  const record = parsed as Record<string, unknown>;
  const result: PendingResourceRemovals = {};
  for (const key of PENDING_REMOVAL_KEYS) {
    if (record[key] !== undefined) result[key] = validateRemovalEntries(key, record[key]);
  }
  return normalizePendingRemovals(result);
}

function writePendingResourceRemovals(db: Database, removals: PendingResourceRemovals): void {
  const normalized = normalizePendingRemovals(removals);
  if (isEmptyPendingRemovals(normalized)) {
    db.prepare("DELETE FROM host_meta WHERE key = ?").run(PENDING_RESOURCE_REMOVALS_META_KEY);
    return;
  }
  db.prepare("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)").run(
    PENDING_RESOURCE_REMOVALS_META_KEY,
    JSON.stringify(normalized),
  );
}

export function recordPendingResourceRemovals(db: Database, delta: PendingResourceRemovals): void {
  const validDelta = normalizePendingRemovals(delta);
  if (isEmptyPendingRemovals(validDelta)) return;
  const merged = mergePendingRemovals(readPendingResourceRemovals(db), validDelta);
  writePendingResourceRemovals(db, merged);
}

export function clearPendingResourceRemovals(db: Database, delta: PendingResourceRemovals): void {
  const validDelta = normalizePendingRemovals(delta);
  if (isEmptyPendingRemovals(validDelta)) return;
  const current = readPendingResourceRemovals(db);
  if (isEmptyPendingRemovals(current)) return;
  writePendingResourceRemovals(db, subtractPendingRemovals(current, validDelta));
}

export function resetResources(db: Database) {
  db.exec(`DELETE FROM resource_edit_pins; DELETE FROM stash_resource_pins; DELETE FROM resource_handles; DELETE FROM artifact_uploads; DELETE FROM preview_sessions; DELETE FROM annotations; DELETE FROM artifacts;
  DELETE FROM manifests; DELETE FROM workspace_snapshots; DELETE FROM user_inputs; DELETE FROM blobs;`);
}

/**
 * Verifies that `db` still carries the exact persisted `environment_id`, has no foreign-environment rows in
 * resource metadata tables, and `root/blobs` has no foreign-environment directories.
 */
export function assertResourceEnvironment(db: Database, root: string, environmentId: string): void {
  const stored = db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get();
  if (!stored) {
    throw new EnvironmentIntegrityError(
      "environment_id is missing from host_meta; refusing to prune or collect resources",
    );
  }
  const persisted = EnvironmentId.parse(stored.value);
  if (persisted !== environmentId) {
    throw new EnvironmentIntegrityError(
      `host_meta.environment_id (${persisted}) does not match expected environmentId (${environmentId}); refusing to prune or collect resources`,
    );
  }
  assertEnvironmentConsistent(db, environmentId, RESOURCE_SCOPED_TABLES);
  const blobsDir = join(root, "blobs");
  const blobsInfo = lstatSync(blobsDir, { throwIfNoEntry: false });
  if (blobsInfo) {
    if (!blobsInfo.isDirectory()) {
      throw new EnvironmentIntegrityError(
        `resources blobs path ${blobsDir} is not a directory; refusing to prune resources`,
      );
    }
    for (const name of readdirSync(blobsDir)) {
      if (name === ".DS_Store") continue;
      if (name !== environmentId) {
        throw new EnvironmentIntegrityError(
          `environment conflict in resources/blobs: found ${name}, expected ${environmentId}; refusing to prune resources`,
        );
      }
    }
  }
}

function readActiveReferences(db: Database): ResourceRef[] {
  // A pending delegation has no child message or queue entry yet. Its selected single-file
  // snapshots stay live until the same transaction hands them off or closes the request.
  return db
    .prepare(`SELECT ref_json ref FROM resource_pins WHERE owner_kind!='turn_origin'
      UNION ALL SELECT input.value FROM runtime_requests r, json_each(r.request, '$.inputResources') input
      WHERE r.status='pending' AND r.turn_id IS NULL AND json_extract(r.request,'$.kind')='delegation_approval'`)
    .all()
    .map((row) => ResourceRef.parse(JSON.parse(String(row.ref))));
}

/**
 * Ensures every resource still referenced by items, queued entries, edit pins, or live artifact revisions has
 * intact metadata, valid manifest structure/digest/totalSize, and matching blob rows in the same environment
 * before any metadata or disk deletion can proceed.
 */
export function assertActiveReferencesIntact(
  db: Database,
  environmentId: string,
  refs: readonly ResourceRef[] = readActiveReferences(db),
  now: number = Date.now(),
): void {
  const hasBlob = db.prepare("SELECT 1 FROM blobs WHERE environment_id = ? AND digest = ? LIMIT 1");
  const hasBlobWithSize = db.prepare(
    "SELECT 1 FROM blobs WHERE environment_id = ? AND digest = ? AND size = ? LIMIT 1",
  );
  const hasUserInput = db.prepare(
    "SELECT 1 FROM user_inputs WHERE id = ? AND environment_id = ? AND blob_digest = ? LIMIT 1",
  );
  const hasSnapshot = db.prepare(
    "SELECT 1 FROM workspace_snapshots WHERE environment_id = ? AND workspace_id = ? AND repo_path = ? AND digest = ? LIMIT 1",
  );
  const hasArtifactRevision = db.prepare(
    `SELECT 1 FROM artifacts a
     JOIN artifact_revisions r ON r.artifact_id = a.id AND r.environment_id = a.environment_id
     JOIN manifests m ON m.id = r.manifest_id AND m.environment_id = a.environment_id
     WHERE a.id = ? AND r.id = ? AND r.manifest_id = ? AND a.environment_id = ? LIMIT 1`,
  );

  const checkedManifests = new Map<string, Manifest>();
  const verifyManifestAndBlobs = (manifestId: string, context: string): Manifest => {
    const cached = checkedManifests.get(manifestId);
    if (cached) return cached;
    let manifest: Manifest;
    try {
      manifest = verifyManifest(db, environmentId, manifestId);
    } catch (error) {
      throw new EnvironmentIntegrityError(
        `${context} has invalid manifest ${manifestId}: ${error instanceof Error ? error.message : String(error)}; refusing to sweep or prune`,
        { cause: error },
      );
    }
    for (const entry of manifest.entries) {
      if (!hasBlobWithSize.get(environmentId, entry.blobDigest, entry.size)) {
        throw new EnvironmentIntegrityError(
          `${context} is missing or mismatched blob metadata ${entry.blobDigest}; refusing to sweep or prune`,
        );
      }
    }
    checkedManifests.set(manifestId, manifest);
    return manifest;
  };

  for (const ref of refs) {
    if (ref.environmentId !== environmentId) {
      throw new EnvironmentIntegrityError(
        `active ${ref.kind} reference belongs to environment ${ref.environmentId}, expected ${environmentId}; refusing to sweep or prune`,
      );
    }
    if (ref.kind === "user_input") {
      if (!hasUserInput.get(ref.inputId, environmentId, ref.blobDigest)) {
        throw new EnvironmentIntegrityError(
          `active user_input reference ${ref.inputId} (blob ${ref.blobDigest}) is missing user_inputs metadata; refusing to sweep or prune`,
        );
      }
      if (!hasBlob.get(environmentId, ref.blobDigest)) {
        throw new EnvironmentIntegrityError(
          `active user_input reference ${ref.inputId} is missing blob metadata ${ref.blobDigest}; refusing to sweep or prune`,
        );
      }
    } else if (ref.kind === "workspace_file") {
      if (ref.digest) {
        if (!hasSnapshot.get(environmentId, ref.workspaceId, ref.repoPath, ref.digest)) {
          throw new EnvironmentIntegrityError(
            `active workspace_file snapshot ${ref.repoPath} (blob ${ref.digest}) is missing workspace_snapshots metadata; refusing to sweep or prune`,
          );
        }
        if (!hasBlob.get(environmentId, ref.digest)) {
          throw new EnvironmentIntegrityError(
            `active workspace_file snapshot ${ref.repoPath} is missing blob metadata ${ref.digest}; refusing to sweep or prune`,
          );
        }
      }
    } else {
      if (!hasArtifactRevision.get(ref.artifactId, ref.revisionId, ref.manifestId, environmentId)) {
        throw new EnvironmentIntegrityError(
          `active artifact_revision reference ${ref.artifactId}/${ref.revisionId} is missing artifact/manifest metadata; refusing to sweep or prune`,
        );
      }
      const manifest = verifyManifestAndBlobs(
        ref.manifestId,
        `active artifact_revision reference ${ref.artifactId}/${ref.revisionId}`,
      );
      if (
        manifest.entryPath !== ref.entryPath ||
        (ref.memberPath &&
          !manifest.entries.some((e) => e.path === ref.memberPath && e.mime === ref.mime && e.size === ref.size))
      ) {
        throw new EnvironmentIntegrityError(
          `active artifact_revision reference ${ref.artifactId}/${ref.revisionId} entryPath ${ref.entryPath} does not match manifest ${manifest.entryPath}; refusing to sweep or prune`,
        );
      }
    }
  }

  // Verify artifact head, revision parent chain, annotations, and active preview sessions do not dangle.
  const danglingHead = db
    .prepare(
      `SELECT a.id artifact_id, a.head_revision_id revision_id FROM artifacts a
       WHERE a.environment_id = ?
         AND NOT EXISTS(
           SELECT 1 FROM artifact_revisions r
           WHERE r.id = a.head_revision_id AND r.artifact_id = a.id AND r.environment_id = a.environment_id
         )
       LIMIT 1`,
    )
    .get(environmentId);
  if (danglingHead) {
    throw new EnvironmentIntegrityError(
      `artifact ${String(danglingHead.artifact_id)} head_revision_id ${String(danglingHead.revision_id)} is missing from artifact_revisions; refusing to sweep or prune`,
    );
  }
  const danglingParent = db
    .prepare(
      `SELECT r.artifact_id, r.id revision_id, r.parent_revision_id FROM artifact_revisions r
       WHERE r.environment_id = ? AND r.parent_revision_id IS NOT NULL
         AND NOT EXISTS(
           SELECT 1 FROM artifact_revisions p
           WHERE p.id = r.parent_revision_id AND p.artifact_id = r.artifact_id AND p.environment_id = r.environment_id
         )
       LIMIT 1`,
    )
    .get(environmentId);
  if (danglingParent) {
    throw new EnvironmentIntegrityError(
      `artifact_revision ${String(danglingParent.artifact_id)}/${String(danglingParent.revision_id)} parent_revision_id ${String(danglingParent.parent_revision_id)} is missing from artifact_revisions; refusing to sweep or prune`,
    );
  }
  const danglingAnnotation = db
    .prepare(
      `SELECT an.id, an.artifact_id, an.revision_id FROM annotations an
       WHERE an.environment_id = ?
         AND NOT EXISTS(
           SELECT 1 FROM artifact_revisions r
           WHERE r.id = an.revision_id AND r.artifact_id = an.artifact_id AND r.environment_id = an.environment_id
         )
       LIMIT 1`,
    )
    .get(environmentId);
  if (danglingAnnotation) {
    throw new EnvironmentIntegrityError(
      `annotation ${String(danglingAnnotation.id)} references missing artifact_revision ${String(danglingAnnotation.artifact_id)}/${String(danglingAnnotation.revision_id)}; refusing to sweep or prune`,
    );
  }
  const danglingPreview = db
    .prepare(
      `SELECT ps.id, ps.artifact_id, ps.revision_id FROM preview_sessions ps
       WHERE ps.environment_id = ? AND ps.revoked_at IS NULL AND ps.expires_at > ?
         AND NOT EXISTS(
           SELECT 1 FROM artifact_revisions r
           WHERE r.id = ps.revision_id AND r.artifact_id = ps.artifact_id AND r.environment_id = ps.environment_id
         )
       LIMIT 1`,
    )
    .get(environmentId, now);
  if (danglingPreview) {
    throw new EnvironmentIntegrityError(
      `active preview_session ${String(danglingPreview.id)} references missing artifact_revision ${String(danglingPreview.artifact_id)}/${String(danglingPreview.revision_id)}; refusing to sweep or prune`,
    );
  }

  // Also protect manifests referenced by live artifact_revisions (e.g. owned by an active thread/annotation/preview)
  // that may not currently appear in items/queue_entries/resource_edit_pins. Deduplicated via checkedManifests.
  const liveRevisionManifests = db
    .prepare("SELECT DISTINCT manifest_id FROM artifact_revisions WHERE environment_id = ?")
    .all(environmentId) as Array<{ manifest_id: string }>;
  for (const row of liveRevisionManifests) {
    const manifestId = String(row.manifest_id);
    verifyManifestAndBlobs(manifestId, `artifact_revisions manifest ${manifestId}`);
  }
}

// One database per environment. A fork can still need a revision after the source turn or thread disappeared.
export function collect(db: Database, now: number, leased: ResourceRef[], expectedEnvironmentId?: string): number {
  return collectDetails(db, now, leased, expectedEnvironmentId).deleted;
}

export function collectDetails(
  db: Database,
  now: number,
  leased: ResourceRef[],
  expectedEnvironmentId?: string,
): CollectResult {
  const envId =
    expectedEnvironmentId ??
    (() => {
      const row = db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get();
      if (!row) {
        throw new EnvironmentIntegrityError("environment_id is missing from host_meta; refusing to collect resources");
      }
      return EnvironmentId.parse(row.value);
    })();
  const initialRefs = readActiveReferences(db);
  assertActiveReferencesIntact(db, envId, initialRefs, now);

  const pending: PendingResourceRemovals = {};
  const addPending = (key: PendingRemovalKey, value: string) => {
    (pending[key] ??= []).push(value);
  };
  // Track digests of actually materialized resources deleted in this pass; staged-only drafts never materialized
  // `blobs/<env>/<digest>` on disk and must never register blob disk removals on expiry.
  const materializedDeletedBlobs = new Set<string>();
  const deletedHandleKeys: string[] = [];

  let deleted = 0;
  let deletedCommitted = 0;
  deleted += Number(db.prepare("DELETE FROM resource_edit_pins WHERE expires_at<=?").run(now).changes);
  deleted += Number(db.prepare("DELETE FROM stash_resource_pins WHERE expires_at<=?").run(now).changes);
  const roots = readActiveReferences(db);
  const ids = new Set([...roots, ...leased].map(resourceKey));
  const artifacts = new Set(
    [...roots, ...leased].flatMap((r) => (r.kind === "artifact_revision" ? [r.artifactId] : [])),
  );
  const cutoff = now - 86400000;
  for (const row of db.prepare("SELECT id FROM artifact_uploads WHERE expires_at<=?").all(now)) {
    addPending("staging", String(row.id));
  }
  deleted += Number(db.prepare("DELETE FROM artifact_uploads WHERE expires_at<=?").run(now).changes);
  deleted += Number(db.prepare("DELETE FROM preview_sessions WHERE expires_at<=?").run(now).changes);
  for (const row of db
    .prepare("SELECT id,environment_id,blob_digest,committed_at FROM user_inputs WHERE state='deleted'")
    .all()) {
    const id = String(row.id);
    addPending("inputs", id);
    addPending("staging", id);
    if (row.committed_at !== null) materializedDeletedBlobs.add(String(row.blob_digest));
    deletedHandleKeys.push(resourceKey({ environmentId: String(row.environment_id), kind: "user_input", inputId: id }));
  }
  const deletedInputs = Number(db.prepare("DELETE FROM user_inputs WHERE state='deleted'").run().changes);
  deleted += deletedInputs;
  deletedCommitted += deletedInputs;
  for (const row of db.prepare("SELECT id FROM user_inputs WHERE state='staged' AND expires_at<=?").all(now)) {
    addPending("staging", String(row.id));
  }
  deleted += Number(db.prepare("DELETE FROM user_inputs WHERE state='staged' AND expires_at<=?").run(now).changes);
  for (const row of db
    .prepare("SELECT id,environment_id,blob_digest FROM user_inputs WHERE state='committed' AND committed_at<=?")
    .all(cutoff)) {
    const key = resourceKey({
      environmentId: String(row.environment_id),
      kind: "user_input",
      inputId: String(row.id),
    });
    if (!ids.has(key)) {
      const id = String(row.id);
      const n = Number(db.prepare("DELETE FROM user_inputs WHERE id=?").run(id).changes);
      if (n > 0) {
        addPending("inputs", id);
        addPending("staging", id);
        materializedDeletedBlobs.add(String(row.blob_digest));
        deletedHandleKeys.push(key);
      }
      deleted += n;
      deletedCommitted += n;
    }
  }
  for (const row of db.prepare("SELECT rowid,* FROM workspace_snapshots WHERE created_at<=?").all(cutoff)) {
    const key = snapshotKey(row);
    if (!ids.has(key)) {
      const n = Number(db.prepare("DELETE FROM workspace_snapshots WHERE rowid=?").run(row.rowid!).changes);
      if (n > 0) {
        addPending("snapshots", digestOf(key));
        materializedDeletedBlobs.add(String(row.digest));
        deletedHandleKeys.push(key);
      }
      deleted += n;
      deletedCommitted += n;
    }
  }
  const orphaned = db
    .prepare(`SELECT id FROM artifacts a WHERE NOT EXISTS(SELECT 1 FROM resource_pins WHERE artifact_id=a.id)
  AND NOT EXISTS(SELECT 1 FROM annotations WHERE artifact_id=a.id)
  AND NOT EXISTS(SELECT 1 FROM preview_sessions WHERE artifact_id=a.id AND revoked_at IS NULL)`)
    .all();
  const artifactRevisionsStmt = db.prepare("SELECT id, environment_id FROM artifact_revisions WHERE artifact_id=?");
  for (const row of orphaned)
    if (!artifacts.has(String(row.id))) {
      const id = String(row.id);
      const revRows = artifactRevisionsStmt.all(id);
      // Keep revocation evidence until expiry, without letting a revoked lease pin an orphan.
      deleted += Number(
        db.prepare("DELETE FROM preview_sessions WHERE artifact_id=? AND revoked_at IS NOT NULL").run(id).changes,
      );
      const n = Number(db.prepare("DELETE FROM artifacts WHERE id=?").run(id).changes);
      if (n > 0) {
        for (const rev of revRows) {
          const revId = String(rev.id);
          addPending("artifactRevisions", `${id}/${revId}`);
          deletedHandleKeys.push(
            resourceKey({
              environmentId: String(rev.environment_id),
              kind: "artifact_revision",
              revisionId: revId,
            }),
          );
        }
      }
      deleted += n;
      deletedCommitted += n;
    }
  if (deletedHandleKeys.length > 0) {
    deleteResourceHandles(db, envId, deletedHandleKeys);
  }
  for (const row of db
    .prepare(
      `SELECT DISTINCT e.blob_digest FROM manifest_entries e
       JOIN manifests m ON m.id = e.manifest_id AND m.environment_id = e.environment_id
       WHERE NOT EXISTS(SELECT 1 FROM artifact_revisions r WHERE r.manifest_id = m.id)`,
    )
    .all()) {
    materializedDeletedBlobs.add(String(row.blob_digest));
  }
  deleted += Number(
    db
      .prepare(
        "DELETE FROM manifests WHERE NOT EXISTS(SELECT 1 FROM artifact_revisions WHERE manifest_id=manifests.id)",
      )
      .run().changes,
  );
  const orphanedBlobsWhere = `FROM blobs WHERE NOT EXISTS(SELECT 1 FROM manifest_entries e WHERE e.blob_digest=blobs.digest)
    AND NOT EXISTS(SELECT 1 FROM user_inputs u WHERE u.blob_digest=blobs.digest)
    AND NOT EXISTS(SELECT 1 FROM workspace_snapshots w WHERE w.digest=blobs.digest)`;
  for (const row of db.prepare(`SELECT digest ${orphanedBlobsWhere}`).all()) {
    const digest = String(row.digest);
    if (materializedDeletedBlobs.has(digest)) {
      addPending("blobs", digest);
    }
  }
  deleted += Number(db.prepare(`DELETE ${orphanedBlobsWhere}`).run().changes);

  const removals = normalizePendingRemovals(pending);
  if (!isEmptyPendingRemovals(removals)) {
    recordPendingResourceRemovals(db, removals);
  }
  return { deleted, deletedCommitted, removals };
}

function snapshotKey(row: Record<string, unknown>) {
  return JSON.stringify([row.environment_id, "workspace_file", [row.workspace_id, row.repo_path, row.digest]]);
}

function existingManagedTarget(root: string, ...parts: string[]): string | null {
  for (const part of parts) {
    if (!isSafeSegment(part)) {
      throw new EnvironmentIntegrityError(`invalid managed resource path segment ${JSON.stringify(part)}`);
    }
  }
  const target = join(root, ...parts);
  if (!inside(root, target) || target === root) {
    throw new EnvironmentIntegrityError(`managed resource target ${target} resolves outside ${root}`);
  }
  let dir = root;
  for (const part of ["", ...relative(root, dirname(target)).split(sep).filter(Boolean)]) {
    dir = join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isDirectory()) {
      throw new EnvironmentIntegrityError(`unsafe resource directory ${dir}; refusing to prune`);
    }
  }
  return lstatSync(target, { throwIfNoEntry: false }) ? target : null;
}

/**
 * Atomically removes an empty directory without recursion so concurrent external writes
 * into the directory cannot be wiped by a check-then-rm race.
 */
function removeEmptyDirectory(path: string): boolean {
  try {
    rmdirSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

function pruneDirectoryAgainstKeep(dir: string, relPrefix: string, keep: Set<string>, removed: string[]) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of readdirSync(dir)) {
    if (!keep.has(name)) {
      rmSync(join(dir, name), { recursive: true, force: true });
      removed.push(`${relPrefix}/${name}`);
    }
  }
}

interface LiveResourceSets {
  staging: Set<string>;
  blobs: Set<string>;
  inputs: Set<string>;
  snapshots: Set<string>;
  artifacts: Set<string>;
  artifactRevisions: (artifactId: string) => Set<string>;
}

function readLiveResourceSets(db: Database, environmentId: string): LiveResourceSets {
  const ids = (sql: string, ...params: string[]) =>
    new Set(
      db
        .prepare(sql)
        .all(...params)
        .map((r) => String(r.id)),
    );
  const revisionStmt = db.prepare("SELECT id FROM artifact_revisions WHERE artifact_id=?");
  const revisionCache = new Map<string, Set<string>>();
  return {
    staging: ids("SELECT id FROM user_inputs WHERE state='staged' UNION SELECT id FROM artifact_uploads"),
    blobs: ids("SELECT digest id FROM blobs WHERE environment_id = ?", environmentId),
    inputs: ids("SELECT id FROM user_inputs WHERE state='committed'"),
    snapshots: new Set(
      db
        .prepare("SELECT * FROM workspace_snapshots")
        .all()
        .map((r) => digestOf(snapshotKey(r))),
    ),
    artifacts: ids("SELECT id FROM artifacts"),
    artifactRevisions: (artifactId: string) => {
      let set = revisionCache.get(artifactId);
      if (!set) {
        set = new Set(revisionStmt.all(artifactId).map((r) => String(r.id)));
        revisionCache.set(artifactId, set);
      }
      return set;
    },
  };
}

function collectUnknownDiskEntries(root: string, environmentId: string, live: LiveResourceSets): string[] {
  const unknown: string[] = [];
  const scan = (dir: string, relPrefix: string, keep: Set<string>) => {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory()) {
      unknown.push(relPrefix);
      return;
    }
    for (const name of readdirSync(dir)) {
      if (name === ".DS_Store") continue;
      if (!keep.has(name)) unknown.push(`${relPrefix}/${name}`);
    }
  };
  scan(join(root, "staging"), "staging", live.staging);
  scan(join(root, "blobs", environmentId), `blobs/${environmentId}`, live.blobs);
  scan(join(root, "inputs"), "inputs", live.inputs);
  scan(join(root, "snapshots"), "snapshots", live.snapshots);
  const artifactsDir = join(root, "artifacts");
  const artifactsInfo = lstatSync(artifactsDir, { throwIfNoEntry: false });
  if (artifactsInfo) {
    if (!artifactsInfo.isDirectory()) {
      unknown.push("artifacts");
    } else {
      for (const id of readdirSync(artifactsDir)) {
        if (id === ".DS_Store") continue;
        const artifactPath = join(artifactsDir, id);
        if (!live.artifacts.has(id)) {
          const childInfo = lstatSync(artifactPath, { throwIfNoEntry: false });
          if (childInfo?.isDirectory()) {
            const childEntries = readdirSync(artifactPath).filter((name) => name !== ".DS_Store");
            if (childEntries.length > 0) {
              for (const rev of childEntries) unknown.push(`artifacts/${id}/${rev}`);
            } else {
              unknown.push(`artifacts/${id}`);
            }
          } else {
            unknown.push(`artifacts/${id}`);
          }
        } else {
          scan(artifactPath, `artifacts/${id}`, live.artifactRevisions(id));
        }
      }
    }
  }
  return unknown.toSorted();
}

/**
 * Recompute live keep sets from current metadata even on clear retry (a later upload can legitimately reuse a digest).
 * - Branch A (authorized `clear_resource_removals`): full clear of managed subdirectories against live DB metadata.
 * - Branch B (regular sweep): strictly deletes ONLY explicit targets in `pending_resource_removals` / `options.removals`
 *   that are not in live DB metadata; preserves all unknown/unverified disk entries and reports them for diagnostics.
 */
export function pruneFiles(db: Database, root: string, environmentId: string, options: PruneOptions = {}): PruneResult {
  assertResourceEnvironment(db, root, environmentId);
  assertActiveReferencesIntact(db, environmentId, undefined, options.now ?? Date.now());

  const clearMarker = db.prepare("SELECT value FROM host_meta WHERE key = 'clear_resource_removals'").get();
  if (clearMarker !== undefined && (typeof clearMarker.value !== "string" || clearMarker.value.trim().length === 0)) {
    throw new EnvironmentIntegrityError(
      "clear_resource_removals marker in host_meta is empty; refusing to prune resources",
    );
  }
  const isAuthorizedClear = clearMarker !== undefined;

  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    db.prepare("DELETE FROM host_meta WHERE key = ?").run(PENDING_RESOURCE_REMOVALS_META_KEY);
    if (isAuthorizedClear) {
      db.prepare("DELETE FROM host_meta WHERE key IN (?, ?)").run(
        LEGACY_PENDING_SWEEP_PRUNE_META_KEY,
        LEGACY_RESOURCE_ACTIVITY_META_KEY,
      );
    }
    return { removed: [], preservedUnknown: [] };
  }

  const live = readLiveResourceSets(db, environmentId);
  const removed: string[] = [];

  if (isAuthorizedClear) {
    pruneDirectoryAgainstKeep(join(root, "staging"), "staging", live.staging, removed);
    const blobs = join(root, "blobs");
    if (lstatSync(blobs, { throwIfNoEntry: false })?.isDirectory()) {
      pruneDirectoryAgainstKeep(join(blobs, environmentId), `blobs/${environmentId}`, live.blobs, removed);
    }
    pruneDirectoryAgainstKeep(join(root, "inputs"), "inputs", live.inputs, removed);
    pruneDirectoryAgainstKeep(join(root, "snapshots"), "snapshots", live.snapshots, removed);
    const artifacts = join(root, "artifacts");
    if (lstatSync(artifacts, { throwIfNoEntry: false })?.isDirectory()) {
      pruneDirectoryAgainstKeep(artifacts, "artifacts", live.artifacts, removed);
      for (const id of live.artifacts) {
        pruneDirectoryAgainstKeep(join(artifacts, id), `artifacts/${id}`, live.artifactRevisions(id), removed);
      }
    }
    db.prepare("DELETE FROM host_meta WHERE key IN (?, ?, ?)").run(
      PENDING_RESOURCE_REMOVALS_META_KEY,
      LEGACY_PENDING_SWEEP_PRUNE_META_KEY,
      LEGACY_RESOURCE_ACTIVITY_META_KEY,
    );
    return { removed, preservedUnknown: [] };
  }

  // Branch B: Regular sweep — delete ONLY verified explicit targets, never unknown disk files.
  const persisted = readPendingResourceRemovals(db);
  const plan = mergePendingRemovals(persisted, options.removals ?? {});
  const handled: PendingResourceRemovals = {};
  const markHandled = (key: PendingRemovalKey, value: string) => {
    (handled[key] ??= []).push(value);
  };

  try {
    for (const id of plan.staging ?? []) {
      if (!live.staging.has(id)) {
        const target = existingManagedTarget(root, "staging", id);
        if (target) {
          rmSync(target, { recursive: true, force: true });
          removed.push(`staging/${id}`);
        }
      }
      markHandled("staging", id);
    }
    for (const digest of plan.blobs ?? []) {
      if (!live.blobs.has(digest)) {
        const target = existingManagedTarget(root, "blobs", environmentId, digest);
        if (target) {
          rmSync(target, { recursive: true, force: true });
          removed.push(`blobs/${environmentId}/${digest}`);
        }
      }
      markHandled("blobs", digest);
    }
    for (const id of plan.inputs ?? []) {
      if (!live.inputs.has(id)) {
        const target = existingManagedTarget(root, "inputs", id);
        if (target) {
          rmSync(target, { recursive: true, force: true });
          removed.push(`inputs/${id}`);
        }
      }
      markHandled("inputs", id);
    }
    for (const keyDigest of plan.snapshots ?? []) {
      if (!live.snapshots.has(keyDigest)) {
        const target = existingManagedTarget(root, "snapshots", keyDigest);
        if (target) {
          rmSync(target, { recursive: true, force: true });
          removed.push(`snapshots/${keyDigest}`);
        }
      }
      markHandled("snapshots", keyDigest);
    }
    // Regular sweep never recursively deletes a whole `artifacts/<id>` directory (may contain unknown revisions).
    // If a legacy `artifacts` entry exists in `pending_resource_removals`, remove it only via atomic non-recursive rmdir.
    for (const artifactId of plan.artifacts ?? []) {
      if (!live.artifacts.has(artifactId)) {
        const target = existingManagedTarget(root, "artifacts", artifactId);
        if (target && removeEmptyDirectory(target)) {
          removed.push(`artifacts/${artifactId}`);
        }
      }
      markHandled("artifacts", artifactId);
    }
    for (const pair of plan.artifactRevisions ?? []) {
      const [artifactId, revisionId] = pair.split("/") as [string, string];
      const isLiveRevision = live.artifacts.has(artifactId) && live.artifactRevisions(artifactId).has(revisionId);
      if (!isLiveRevision) {
        const target = existingManagedTarget(root, "artifacts", artifactId, revisionId);
        if (target) {
          rmSync(target, { recursive: true, force: true });
          removed.push(`artifacts/${artifactId}/${revisionId}`);
        }
        if (!live.artifacts.has(artifactId)) {
          const parent = existingManagedTarget(root, "artifacts", artifactId);
          if (parent) {
            removeEmptyDirectory(parent);
          }
        }
      }
      markHandled("artifactRevisions", pair);
    }
  } finally {
    if (!isEmptyPendingRemovals(persisted) && !isEmptyPendingRemovals(handled)) {
      clearPendingResourceRemovals(db, handled);
    }
  }

  const preservedUnknown = collectUnknownDiskEntries(root, environmentId, live);
  return { removed, preservedUnknown };
}
