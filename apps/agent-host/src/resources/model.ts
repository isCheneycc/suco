import {
  Annotation,
  Artifact,
  ArtifactRevision,
  Manifest,
  type ArtifactPublication,
  ArtifactRef,
  type ArtifactRole,
  type ManifestEntry,
  type RpcParams,
  type RpcResult,
} from "@suco/protocol";
import type { Database } from "../storage/db.ts";
import { CommandRejected } from "../orchestration/types.ts";
import { digestOf } from "./files.ts";

export function invalid(message: string): never {
  throw new CommandRejected("resource_invalid", message);
}
export function insertBlob(db: Database, environment: string, digest: string, size: number, now: number) {
  db.prepare("INSERT INTO blobs VALUES(?,?,?,?) ON CONFLICT(environment_id,digest) DO NOTHING").run(
    environment,
    digest,
    size,
    now,
  );
}
export function manifestDigest(entry: string, entries: ManifestEntry[]) {
  return digestOf(JSON.stringify([entry, entries.map((e) => [e.path, e.blobDigest, e.size, e.mime])]));
}

/**
 * Loads and verifies a manifest's structure, entry-path membership, digest, and total size in SQLite.
 * Shared by read paths (`ResourceCatalog.manifest`) and sweep integrity guards (`assertActiveReferencesIntact`).
 */
export function verifyManifest(db: Database, environmentId: string, manifestId: string): Manifest {
  const row = db
    .prepare(
      "SELECT id,environment_id environmentId,entry_path entryPath,digest,total_size totalSize,created_at createdAt FROM manifests WHERE id=? AND environment_id=?",
    )
    .get(manifestId, environmentId);
  if (!row) invalid("unknown manifest");
  const entries = db
    .prepare(
      "SELECT path,blob_digest blobDigest,size,mime FROM manifest_entries WHERE manifest_id=? AND environment_id=? ORDER BY path COLLATE BINARY",
    )
    .all(manifestId, environmentId);
  const m = Manifest.parse({ ...row, entries });
  if (
    !m.entries.some((e) => e.path === m.entryPath) ||
    m.digest !== manifestDigest(m.entryPath, m.entries) ||
    m.entries.reduce((n, e) => n + e.size, 0) !== m.totalSize
  )
    invalid("manifest digest or size mismatch");
  return m;
}

export function projectPublication(db: Database, { artifact: a, manifest: m, revision: r }: ArtifactPublication) {
  if (
    r.environmentId !== a.environmentId ||
    m.environmentId !== a.environmentId ||
    r.artifactId !== a.id ||
    r.manifestId !== m.id ||
    r.id !== a.headRevisionId
  )
    invalid("inconsistent artifact publication");
  if (r.parentRevisionId === null) {
    db.prepare(
      "INSERT INTO artifacts(id,environment_id,thread_id,turn_id,title,kind,role,head_revision_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    ).run(
      a.id,
      a.environmentId,
      a.threadId,
      a.turnId,
      a.title,
      a.kind,
      a.role ?? "deliverable",
      r.id,
      a.createdAt,
      a.updatedAt,
    );
  } else {
    if (a.role === "capture") invalid("cannot revise a tool capture artifact");
    const result = db
      .prepare(
        "UPDATE artifacts SET head_revision_id=?,updated_at=? WHERE id=? AND environment_id=? AND head_revision_id=? AND thread_id=? AND turn_id IS ? AND role='deliverable'",
      )
      .run(r.id, a.updatedAt, a.id, a.environmentId, r.parentRevisionId, a.threadId, a.turnId);
    if (!result.changes) throw new CommandRejected("revision_conflict", "artifact head changed");
  }
  db.prepare("INSERT INTO manifests VALUES(?,?,?,?,?,?)").run(
    m.id,
    m.environmentId,
    m.entryPath,
    m.digest,
    m.totalSize,
    m.createdAt,
  );
  const add = db.prepare("INSERT INTO manifest_entries VALUES(?,?,?,?,?,?)");
  for (const e of m.entries) {
    insertBlob(db, m.environmentId, e.blobDigest, e.size, m.createdAt);
    add.run(m.id, m.environmentId, e.path, e.blobDigest, e.size, e.mime);
  }
  db.prepare("INSERT INTO artifact_revisions VALUES(?,?,?,?,?,?,?,?,?)").run(
    r.id,
    r.artifactId,
    r.environmentId,
    r.manifestId,
    r.parentRevisionId,
    r.authorKind,
    r.authorId,
    r.sourceTurnId,
    r.createdAt,
  );
}
export function projectAnnotation(db: Database, a: Annotation) {
  const result = db
    .prepare(`INSERT INTO annotations SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (
   SELECT 1 FROM artifact_revisions r JOIN manifest_entries e ON e.manifest_id=r.manifest_id
   WHERE r.id=? AND e.path=? AND r.artifact_id=? AND r.environment_id=?)
   ON CONFLICT(id) DO UPDATE SET status=excluded.status,body=excluded.body,updated_at=excluded.updated_at
   WHERE annotations.author_id=excluded.author_id AND annotations.revision_id=excluded.revision_id
     AND annotations.file_path=excluded.file_path AND annotations.artifact_id=excluded.artifact_id`)
    .run(
      a.id,
      a.environmentId,
      a.artifactId,
      a.revisionId,
      a.filePath,
      JSON.stringify(a.anchor),
      a.body,
      a.authorId,
      a.status,
      a.createdAt,
      a.updatedAt,
      a.revisionId,
      a.filePath,
      a.artifactId,
      a.environmentId,
    );
  if (!result.changes) invalid("invalid annotation target");
}
const fields =
  "id,environment_id environmentId,thread_id threadId,turn_id turnId,title,kind,role,head_revision_id headRevisionId,created_at createdAt,updated_at updatedAt";
const revisions =
  "id,artifact_id artifactId,environment_id environmentId,manifest_id manifestId,parent_revision_id parentRevisionId,author_kind authorKind,author_id authorId,source_turn_id sourceTurnId,created_at createdAt";

// A queued incoming message keeps its bytes alive for delivery, but only the
// resulting item grants read access. Ordinary queued attachments stay readable.
const readableArtifactPin = `p.owner_kind != 'turn_origin' AND (
  p.owner_kind != 'queue' OR EXISTS (
    SELECT 1 FROM queue_entries q WHERE q.id=p.owner_id AND q.thread_id=p.thread_id
      AND json_extract(q.session_context,'$.kind') IS NOT 'incoming'
  )
)`;

export class ResourceCatalog {
  protected readonly db: Database;
  readonly environmentId: string;
  constructor(db: Database, environmentId: string) {
    this.db = db;
    this.environmentId = environmentId;
  }
  list(thread: string) {
    return this.db
      .prepare(
        "SELECT " + fields + " FROM artifacts WHERE thread_id=? AND environment_id=? ORDER BY updated_at DESC,id",
      )
      .all(thread, this.environmentId)
      .map((r) => Artifact.parse(r));
  }
  /** Only deliverable artifacts (`role = 'deliverable'`) delivered via an assistant message or a
   * completed tool call count. Tool captures (`role = 'capture'`) stay visible inline and in tool
   * cards without entering session outputs, and cross-thread outputs remain independent of whether
   * the originating thread survives. Ownership, tool captures and task results keep resources alive
   * independently. A member link delivers the same revision as its entry. */
  outputs(threadId: string): RpcResult<"artifacts.outputs"> {
    // Revision insertion order follows the single revision chain. Re-sharing an older
    // revision moves the artifact up the list without changing which version opens.
    const rows = this.db
      .prepare(`
      WITH delivered AS (
        SELECT r.artifact_id, r.id, r.rowid AS revision_order,
          max(i.updated_at) AS delivered_at, max(i.ordinal) AS ordinal
        FROM resource_pins p
        JOIN items i ON i.id=p.owner_id AND i.thread_id=p.thread_id
        JOIN artifact_revisions r ON r.id=json_extract(p.ref_json,'$.revisionId')
          AND r.environment_id=p.environment_id AND r.artifact_id=p.artifact_id
        JOIN artifacts a ON a.id=r.artifact_id AND a.environment_id=r.environment_id
        WHERE p.environment_id=? AND p.thread_id=? AND p.owner_kind='item'
          AND a.role='deliverable'
          AND (
            i.kind='assistant_message'
            OR (i.kind='tool_call' AND json_extract(i.content,'$.status')='completed')
          )
        GROUP BY r.rowid
      ), outputs AS (
        SELECT artifact_id, max(revision_order) AS latest,
          json_group_array(id ORDER BY revision_order) AS history,
          max(delivered_at) AS updatedAt, max(ordinal) AS ordinal
        FROM delivered GROUP BY artifact_id
      )
      SELECT o.history, o.updatedAt, a.id artifactId, a.environment_id environmentId,
        a.title, a.kind artifactKind, r.id revisionId, m.id manifestId,
        m.entry_path entryPath, e.size, e.mime, e.blob_digest digest
      FROM outputs o
      JOIN artifact_revisions r ON r.rowid=o.latest
      JOIN artifacts a ON a.id=o.artifact_id
      JOIN manifests m ON m.id=r.manifest_id
      JOIN manifest_entries e ON e.manifest_id=m.id AND e.path=m.entry_path
      ORDER BY o.updatedAt DESC, o.ordinal DESC, o.latest DESC
    `)
      .all(this.environmentId, threadId);
    return rows.map(({ history, updatedAt, digest, ...entry }) => ({
      ref: ArtifactRef.parse({
        ...entry,
        kind: "artifact_revision",
        ...(String(entry.mime).startsWith("image/") ? { blobDigest: digest } : {}),
      }),
      updatedAt: Number(updatedAt),
      revisionIds: JSON.parse(String(history)),
    }));
  }
  pinnedRevisionIds(threadId: string, artifactId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT r.id revisionId, r.created_at, r.rowid
         FROM resource_pins p
         JOIN artifact_revisions r
           ON r.id = json_extract(p.ref_json, '$.revisionId')
          AND r.artifact_id = p.artifact_id
          AND r.environment_id = p.environment_id
         WHERE p.environment_id = ?1 AND p.thread_id = ?2 AND p.artifact_id = ?3
           AND ${readableArtifactPin}
         ORDER BY r.created_at DESC, r.rowid DESC`,
      )
      .all(this.environmentId, threadId, artifactId) as { revisionId: string }[];
    return rows.map((r) => String(r.revisionId));
  }
  listAccessiblePage(
    threadId: string,
    limit: number,
    offset: number,
    options?: { role?: ArtifactRole },
  ): {
    items: Array<{
      artifact: Artifact;
      owned: boolean;
      visibleRevisionId: string;
      visibleUpdatedAt: number;
    }>;
    hasMore: boolean;
  } {
    const roleFilter = options?.role ?? null;
    const rows = this.db
      .prepare(
        `SELECT ${fields},
                CASE WHEN a.thread_id = ?2 THEN 1 ELSE 0 END AS owned,
                CASE WHEN a.thread_id = ?2 THEN a.head_revision_id ELSE (
                  SELECT r.id
                  FROM resource_pins p
                  JOIN artifact_revisions r
                    ON r.id = json_extract(p.ref_json, '$.revisionId')
                   AND r.artifact_id = a.id
                   AND r.environment_id = a.environment_id
                  WHERE p.environment_id = ?1 AND p.thread_id = ?2 AND p.artifact_id = a.id
                    AND ${readableArtifactPin}
                  ORDER BY r.created_at DESC, r.rowid DESC
                  LIMIT 1
                ) END AS visibleRevisionId,
                CASE WHEN a.thread_id = ?2 THEN a.updated_at ELSE (
                  SELECT r.created_at
                  FROM resource_pins p
                  JOIN artifact_revisions r
                    ON r.id = json_extract(p.ref_json, '$.revisionId')
                   AND r.artifact_id = a.id
                   AND r.environment_id = a.environment_id
                  WHERE p.environment_id = ?1 AND p.thread_id = ?2 AND p.artifact_id = a.id
                    AND ${readableArtifactPin}
                  ORDER BY r.created_at DESC, r.rowid DESC
                  LIMIT 1
                ) END AS visibleUpdatedAt
         FROM artifacts a
         WHERE a.environment_id = ?1
           AND (?5 IS NULL OR a.role = ?5)
           AND (
             a.thread_id = ?2
             OR EXISTS(
               SELECT 1 FROM resource_pins p
               JOIN artifact_revisions r
                 ON r.id = json_extract(p.ref_json, '$.revisionId')
                AND r.artifact_id = a.id
                AND r.environment_id = a.environment_id
               WHERE p.environment_id = ?1 AND p.thread_id = ?2 AND p.artifact_id = a.id
                 AND ${readableArtifactPin}
             )
           )
         ORDER BY visibleUpdatedAt DESC, a.id ASC
         LIMIT ?3 OFFSET ?4`,
      )
      .all(this.environmentId, threadId, limit + 1, offset, roleFilter) as Array<
      Record<string, unknown> & { owned: number; visibleRevisionId: string; visibleUpdatedAt: number }
    >;
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      items: page.map((row) => {
        const { owned, visibleRevisionId, visibleUpdatedAt, ...artifactFields } = row;
        return {
          artifact: Artifact.parse(artifactFields),
          owned: owned === 1,
          visibleRevisionId: String(visibleRevisionId),
          visibleUpdatedAt: Number(visibleUpdatedAt),
        };
      }),
      hasMore,
    };
  }
  turnArtifactRefs(threadId: string, turnId: string, limit = 32): ArtifactRef[] {
    const rows = this.db
      .prepare(
        `SELECT a.id artifactId, r.id revisionId
         FROM artifact_revisions r
         JOIN artifacts a ON a.id=r.artifact_id AND a.environment_id=r.environment_id
         WHERE a.environment_id=?1 AND a.thread_id=?2
           AND (r.source_turn_id=?3 OR (r.parent_revision_id IS NULL AND a.turn_id=?3))
         ORDER BY r.created_at DESC, r.rowid DESC`,
      )
      .all(this.environmentId, threadId, turnId) as { artifactId: string; revisionId: string }[];
    const seen = new Set<string>();
    const refs: ArtifactRef[] = [];
    for (const row of rows) {
      if (seen.has(row.artifactId)) continue;
      seen.add(row.artifactId);
      const artifact = this.artifact(row.artifactId);
      const revision = this.revision(artifact.id, row.revisionId);
      refs.push(reference(artifact, revision, this.manifest(revision.manifestId)));
      if (refs.length >= limit) break;
    }
    return refs;
  }
  findArtifact(id: string): Artifact | null {
    const row = this.db
      .prepare("SELECT " + fields + " FROM artifacts WHERE id=? AND environment_id=?")
      .get(id, this.environmentId);
    return row ? Artifact.parse(row) : null;
  }
  artifact(id: string) {
    return this.findArtifact(id) ?? invalid("unknown artifact");
  }
  findRevision(artifactId: string, id: string): ArtifactRevision | null {
    const row = this.db
      .prepare("SELECT " + revisions + " FROM artifact_revisions WHERE artifact_id=? AND id=? AND environment_id=?")
      .get(artifactId, id, this.environmentId);
    return row ? ArtifactRevision.parse(row) : null;
  }
  findRevisionById(id: string): ArtifactRevision | null {
    const row = this.db
      .prepare("SELECT " + revisions + " FROM artifact_revisions WHERE id=? AND environment_id=?")
      .get(id, this.environmentId);
    return row ? ArtifactRevision.parse(row) : null;
  }
  /**
   * Whether `threadId` owns `artifactId` or holds a readable pin to `revisionId` of `artifactId`.
   * Mirrors `listAccessiblePage`'s ownership/pin authorization boundary.
   */
  isRevisionAccessible(threadId: string, artifactId: string, revisionId: string): boolean {
    const artifact = this.findArtifact(artifactId);
    if (!artifact) return false;
    if (artifact.threadId === threadId) return true;
    return this.pinnedRevisionIds(threadId, artifactId).includes(revisionId);
  }
  /** Revisions of `artifactId` accessible to `threadId` (all revisions if owned, otherwise only pinned revisions). */
  accessibleRevisionsOf(threadId: string, artifactId: string): ArtifactRevision[] {
    const artifact = this.findArtifact(artifactId);
    if (!artifact) return [];
    const all = this.db
      .prepare(
        "SELECT " + revisions + " FROM artifact_revisions WHERE artifact_id=? AND environment_id=? ORDER BY rowid DESC",
      )
      .all(artifactId, this.environmentId)
      .map((r) => ArtifactRevision.parse(r));
    if (artifact.threadId === threadId) return all;
    const pinned = new Set(this.pinnedRevisionIds(threadId, artifactId));
    return all.filter((rev) => pinned.has(rev.id));
  }
  revision(artifactId: string, id: string) {
    return this.findRevision(artifactId, id) ?? invalid("unknown artifact revision");
  }
  get(id: string) {
    const artifact = this.artifact(id);
    const headRevision = this.revision(id, artifact.headRevisionId);
    const history = this.db
      .prepare(
        "SELECT " + revisions + " FROM artifact_revisions WHERE artifact_id=? AND environment_id=? ORDER BY rowid DESC",
      )
      .all(id, this.environmentId)
      .map((r) => ArtifactRevision.parse(r));
    return {
      artifact,
      headRevision,
      revisions: history,
      ref: reference(artifact, headRevision, this.manifest(headRevision.manifestId)),
    };
  }
  manifest(id: string) {
    return verifyManifest(this.db, this.environmentId, id);
  }
  /** Validate metadata in the delivery transaction. Content checks remain on the normal read path. */
  deliveryManifest(id: string) {
    const manifest = this.manifest(id);
    const blob = this.db.prepare("SELECT 1 FROM blobs WHERE environment_id=? AND digest=? AND size=?");
    for (const entry of manifest.entries) {
      if (!blob.get(this.environmentId, entry.blobDigest, entry.size)) invalid("Missing or mismatched artifact data");
    }
    return manifest;
  }
  annotation(id: string) {
    const row = this.db.prepare(annotationSelect + " WHERE environment_id=? AND id=?").get(this.environmentId, id);
    return row ? decodeAnnotation(row) : invalid("unknown annotation");
  }
  annotations(revisionId: string) {
    return this.db
      .prepare(annotationSelect + " WHERE environment_id=? AND revision_id=? ORDER BY created_at,id")
      .all(this.environmentId, revisionId)
      .map(decodeAnnotation);
  }
  *annotationPage({ artifactId, revisionId, cursor, limit = 256 }: RpcParams<"annotations.list">) {
    if (revisionId) this.revision(artifactId, revisionId);
    else this.artifact(artifactId);
    const rows = this.db
      .prepare(
        annotationSelect +
          `
      WHERE environment_id=? AND artifact_id=? AND (? IS NULL OR revision_id=?)
       AND (created_at,id)>(?,?) ORDER BY created_at,id LIMIT ?`,
      )
      .iterate(
        this.environmentId,
        artifactId,
        revisionId ?? null,
        revisionId ?? null,
        cursor?.createdAt ?? -1,
        cursor?.id ?? "",
        limit + 1,
      );
    for (const row of rows) yield decodeAnnotation(row);
  }
}
const annotationSelect = `SELECT id,environment_id environmentId,artifact_id artifactId,revision_id revisionId,file_path filePath,anchor_json,body,author_id authorId,status,created_at createdAt,updated_at updatedAt FROM annotations`;
function decodeAnnotation(row: Record<string, unknown>) {
  return Annotation.parse({ ...row, anchor: JSON.parse(String(row.anchor_json)) });
}
export function reference(a: Artifact, r: ArtifactRevision, m: Manifest, path = m.entryPath): ArtifactRef {
  const entry = m.entries.find((e) => e.path === path);
  if (!entry) invalid("unknown manifest entry");
  return {
    kind: "artifact_revision",
    environmentId: a.environmentId,
    artifactId: a.id,
    revisionId: r.id,
    manifestId: m.id,
    entryPath: m.entryPath,
    ...(path !== m.entryPath ? { memberPath: path } : {}),
    title: path === m.entryPath ? a.title : path.slice(path.lastIndexOf("/") + 1),
    artifactKind: a.kind,
    ...(entry.mime.startsWith("image/") ? { blobDigest: entry.blobDigest } : {}),
    mime: entry.mime,
    size: entry.size,
  };
}
