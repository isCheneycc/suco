import {
  Annotation,
  Artifact,
  ArtifactRevision,
  Manifest,
  type ArtifactPublication,
  type ArtifactRef,
  type ManifestEntry,
  type RpcParams,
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
    db.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?)").run(
      a.id,
      a.environmentId,
      a.threadId,
      a.turnId,
      a.title,
      a.kind,
      r.id,
      a.createdAt,
      a.updatedAt,
    );
  } else {
    const result = db
      .prepare(
        "UPDATE artifacts SET head_revision_id=?,updated_at=? WHERE id=? AND environment_id=? AND head_revision_id=? AND thread_id=? AND turn_id IS ?",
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
  "id,environment_id environmentId,thread_id threadId,turn_id turnId,title,kind,head_revision_id headRevisionId,created_at createdAt,updated_at updatedAt";
const revisions =
  "id,artifact_id artifactId,environment_id environmentId,manifest_id manifestId,parent_revision_id parentRevisionId,author_kind authorKind,author_id authorId,source_turn_id sourceTurnId,created_at createdAt";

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
  artifact(id: string) {
    const row = this.db
      .prepare("SELECT " + fields + " FROM artifacts WHERE id=? AND environment_id=?")
      .get(id, this.environmentId);
    return row ? Artifact.parse(row) : invalid("unknown artifact");
  }
  revision(artifactId: string, id: string) {
    const row = this.db
      .prepare("SELECT " + revisions + " FROM artifact_revisions WHERE artifact_id=? AND id=? AND environment_id=?")
      .get(artifactId, id, this.environmentId);
    return row ? ArtifactRevision.parse(row) : invalid("unknown artifact revision");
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
