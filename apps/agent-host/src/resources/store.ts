import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ATTACHMENT_MAX_BYTES,
  ArtifactDraft,
  type ArtifactUpload,
  type ContentTarget,
  type LocalResourceResolution,
  type LocalResourceFile,
  Manifest,
  ResourceRef,
  UserInputRef,
  resourceKey,
  type Artifact,
  type ArtifactRevision,
  type ArtifactRef,
  type WorkspaceFileRef,
  type Item,
  type RpcParams,
} from "@suco/protocol";
import { inWorkspaceCheckout, resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import { CommandRejected } from "../orchestration/types.ts";
import type { Orchestrator, CommandIdentity } from "../orchestration/orchestrator.ts";
import { type Database, transaction } from "../storage/db.ts";
import {
  AttachmentTooLarge,
  AttachmentIsFolder,
  MissingArtifactPath,
  ResourceIntegrityError,
  inspectRegular,
  IMAGE_MAX_BYTES,
  MIME_BY_EXTENSION,
  contentType,
  digestOf,
  imageMime,
  inside,
  managed,
  publish,
  readRegular,
  verifyTree,
  safeName,
} from "./files.ts";
import { insertBlob, invalid, manifestDigest, reference, ResourceCatalog } from "./model.ts";
import { collect, pruneFiles, resetResources } from "./sweep.ts";

export const STAGE_TTL = 24 * 60 * 60 * 1000;
type Publication = RpcParams<"artifacts.create"> | RpcParams<"artifacts.revise">;
type Owner = { threadId: string; turnId: string };
const bare = ({ purpose: _purpose, ...ref }: ResourceRef) => ref;

export class ResourceStore extends ResourceCatalog {
  readonly root: string;
  readonly #host: Orchestrator;
  readonly #leases = new Set<readonly ResourceRef[]>();
  #closed = false;
  constructor(root: string, host: Orchestrator, db: Database) {
    super(db, host.environmentId);
    this.root = root;
    this.#host = host;
  }
  close() {
    this.#closed = true;
  }
  #open() {
    if (this.#closed) throw new Error("resource store closed");
  }
  #external(path: string) {
    if (existsSync(this.root) && inside(realpathSync.native(this.root), path))
      invalid("cannot import managed or cleared resources");
  }
  stagingPath(ref: UserInputRef) {
    return join(this.root, "staging", UserInputRef.parse(ref).inputId);
  }
  #blob(digest: string) {
    return managed(this.root, "blobs", this.environmentId, digest);
  }
  #bytes(digest: string, size: number) {
    if (
      !this.db
        .prepare("SELECT 1 FROM blobs WHERE environment_id=? AND digest=? AND size=?")
        .get(this.environmentId, digest, size)
    )
      invalid("missing blob");
    return readRegular(this.#blob(digest), { digest, size });
  }
  stageArtifact(bytes: Uint8Array, actor: string, authorize?: () => void): ArtifactUpload {
    this.#open();
    if (bytes.byteLength > ATTACHMENT_MAX_BYTES) throw new AttachmentTooLarge("artifact file too large");
    const upload = {
      environmentId: this.environmentId,
      uploadId: randomUUID(),
      expiresAt: Date.now() + STAGE_TTL,
      digest: digestOf(bytes),
      size: bytes.byteLength,
    };
    const path = managed(this.root, "staging", upload.uploadId);
    authorize?.();
    publish(path, bytes, upload.digest);
    try {
      authorize?.();
      this.db
        .prepare("INSERT INTO artifact_uploads VALUES(?,?,?,?,?,?)")
        .run(upload.uploadId, this.environmentId, actor, upload.expiresAt, upload.digest, upload.size);
    } catch (error) {
      rmSync(path, { force: true });
      throw error;
    }
    return upload;
  }
  #draftBytes(upload: ArtifactUpload, actor: string) {
    if (
      upload.environmentId !== this.environmentId ||
      upload.expiresAt <= Date.now() ||
      !this.db
        .prepare(
          "SELECT 1 FROM artifact_uploads WHERE id=? AND environment_id=? AND actor_id=? AND expires_at=? AND digest=? AND size=?",
        )
        .get(upload.uploadId, this.environmentId, actor, upload.expiresAt, upload.digest, upload.size)
    )
      invalid("expired or unauthorized artifact upload");
    return readRegular(managed(this.root, "staging", upload.uploadId), upload);
  }
  async save(
    name: string,
    mime: string,
    bytes: Uint8Array,
    authorize?: () => void,
    actorId = "host",
  ): Promise<UserInputRef> {
    this.#open();
    authorize?.();
    if (bytes.byteLength > ATTACHMENT_MAX_BYTES) throw new AttachmentTooLarge("file too large");
    const now = Date.now();
    const ref = UserInputRef.parse({
      kind: "user_input",
      environmentId: this.environmentId,
      inputId: randomUUID(),
      name: safeName(name),
      size: bytes.byteLength,
      blobDigest: digestOf(bytes),
      mime: contentType(bytes, mime),
      mediaKind: imageMime(bytes) && bytes.byteLength <= IMAGE_MAX_BYTES ? "image" : "file",
    });
    const path = managed(this.root, "staging", ref.inputId);
    authorize?.();
    publish(path, bytes, ref.blobDigest);
    try {
      transaction(this.db, () => {
        authorize?.();
        insertBlob(this.db, this.environmentId, ref.blobDigest, ref.size, now);
        this.db
          .prepare("INSERT INTO user_inputs VALUES(?,?,?,?,?,?,?,'staged',?,NULL,?,?)")
          .run(
            ref.inputId,
            this.environmentId,
            ref.blobDigest,
            ref.mediaKind,
            ref.name,
            ref.mime,
            ref.size,
            now,
            now + STAGE_TTL,
            actorId,
          );
      });
    } catch (error) {
      rmSync(path, { force: true });
      throw error;
    }
    return ref;
  }
  async importFile(path: string, authorize?: () => void, actorId = "host") {
    this.#open();
    authorize?.();
    return this.save(
      basename(path),
      MIME_BY_EXTENSION[extname(path).toLowerCase()] ?? "",
      readRegular(path, undefined, (real) => this.#external(real)),
      authorize,
      actorId,
    );
  }
  #input(ref: UserInputRef, actor?: string) {
    const row = this.db
      .prepare(
        `SELECT id inputId,environment_id environmentId,blob_digest blobDigest,media_kind mediaKind,name,mime,size,state,expires_at,actor_id FROM user_inputs WHERE id=? AND environment_id=?`,
      )
      .get(ref.inputId, this.environmentId);
    if (
      !row ||
      !isDeepStrictEqual(
        bare(ref),
        UserInputRef.parse({
          kind: "user_input",
          inputId: row.inputId,
          environmentId: row.environmentId,
          blobDigest: row.blobDigest,
          mediaKind: row.mediaKind,
          name: row.name,
          mime: row.mime,
          size: row.size,
        }),
      )
    )
      invalid("unknown or mismatched user input");
    if (row.state === "committed") return { bytes: this.#bytes(ref.blobDigest, ref.size), staged: false };
    if (row.state !== "staged" || actor !== row.actor_id || Number(row.expires_at) <= Date.now())
      invalid("uncommitted or expired input");
    return {
      bytes: readRegular(managed(this.root, "staging", ref.inputId), { digest: ref.blobDigest, size: ref.size }),
      staged: true,
    };
  }
  // Authenticated metadata only. A digest alone never resolves a file.
  read(resource: ResourceRef): Buffer {
    this.#open();
    const ref = ResourceRef.parse(resource);
    if (ref.environmentId !== this.environmentId) invalid("wrong resource environment");
    if (ref.kind === "user_input") return this.#input(ref).bytes;
    if (ref.kind === "workspace_file") {
      if (
        !ref.digest ||
        !this.db
          .prepare(
            `SELECT 1 FROM workspace_snapshots WHERE environment_id=? AND workspace_id=? AND repo_path=? AND digest=? AND size=? AND mime=? AND mode IS ?`,
          )
          .get(this.environmentId, ref.workspaceId, ref.repoPath, ref.digest, ref.size, ref.mime, ref.mode ?? null) ||
        ref.name !== basename(ref.repoPath)
      )
        invalid("unknown workspace snapshot");
      return this.#bytes(ref.digest, ref.size);
    }
    const a = this.artifact(ref.artifactId);
    const r = this.revision(a.id, ref.revisionId);
    const manifest = this.manifest(r.manifestId);
    if (!isDeepStrictEqual(reference(a, r, manifest), bare(ref))) invalid("artifact reference mismatch");
    let entry: Buffer | undefined;
    for (const e of manifest.entries) {
      const bytes = this.#bytes(e.blobDigest, e.size);
      if (e.path === ref.entryPath) entry = bytes;
    }
    return entry ?? invalid("missing artifact entry");
  }
  revisionManifest(artifactId: string, revisionId: string) {
    const revision = this.revision(artifactId, revisionId);
    return this.manifest(revision.manifestId);
  }
  revisionFile(artifactId: string, revisionId: string, path: string) {
    const entry = this.revisionManifest(artifactId, revisionId).entries.find((e) => e.path === path);
    if (!entry) invalid("unknown manifest entry");
    return { bytes: this.#bytes(entry.blobDigest, entry.size), mime: entry.mime, name: basename(entry.path) };
  }
  content({ ref, filePath, purpose }: ContentTarget) {
    // Validate the complete immutable reference, including ownership and all manifest members.
    const bytes = this.read(ref);
    const file =
      ref.kind === "artifact_revision" && filePath !== undefined && filePath !== ref.entryPath
        ? this.revisionFile(ref.artifactId, ref.revisionId, filePath)
        : { bytes, mime: ref.mime, name: ref.kind === "artifact_revision" ? basename(ref.entryPath) : ref.name };
    if (purpose === "image" && imageMime(file.bytes) !== file.mime) invalid("not an image");
    return file;
  }
  #workspace(ref: WorkspaceFileRef, workspaceId: string) {
    if (
      ref.workspaceId !== workspaceId ||
      ref.environmentId !== this.environmentId ||
      ref.name !== basename(ref.repoPath)
    )
      invalid("wrong workspace");
    const workspace = this.#host.readModel.requireWorkspace(workspaceId);
    const path = join(workspace.path, ref.repoPath);
    const root = realpathSync.native(workspace.path);
    return readRegular(path, undefined, (real) => {
      this.#external(real);
      if (real !== join(root, ref.repoPath)) invalid("outside workspace");
      if (!inWorkspaceCheckout(root, real)) invalid("outside checkout");
    });
  }
  // RPC validation before the command enters the write gate. Repeat the authoritative check at commit.
  staged(ref: UserInputRef) {
    return (
      this.db
        .prepare("SELECT 1 FROM user_inputs WHERE id=? AND environment_id=? AND state='staged'")
        .get(ref.inputId, this.environmentId) !== undefined
    );
  }
  async verify(ref: ResourceRef, actor = "host", workspaceId = "") {
    try {
      if (ref.kind === "user_input") this.#input(ref, actor);
      else if (ref.kind === "workspace_file" && !ref.digest) this.#workspace(ref, workspaceId);
      else this.read(ref);
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "resource_invalid") return false;
      throw error;
    }
  }
  // An independent scratch fork has a different workspace. Its inherited immutable snapshots remain
  // reusable only while the receiving thread holds precisely that reference, including during an edit.
  readPinned(ref: ResourceRef, workspaceId: string, threadId?: string) {
    if (ref.kind === "workspace_file" && ref.workspaceId !== workspaceId) {
      if (
        !threadId ||
        !ref.digest ||
        !this.db
          .prepare(`
        SELECT 1 FROM (
          SELECT r.value ref FROM items i,json_each(i.content,'$.resources') r WHERE i.thread_id=?1
          UNION ALL SELECT r.value FROM queue_entries q,json_each(q.resources) r WHERE q.thread_id=?1
          UNION ALL SELECT ref FROM resource_edit_pins WHERE thread_id=?1 AND expires_at>?2
        ) WHERE json_extract(ref,'$.kind')='workspace_file' AND json_extract(ref,'$.workspaceId')=?3
          AND json_extract(ref,'$.repoPath')=?4 AND json_extract(ref,'$.digest')=?5 LIMIT 1
      `)
          .get(threadId, Date.now(), ref.workspaceId, ref.repoPath, ref.digest)
      )
        invalid("wrong workspace");
    }
    return this.read(ref);
  }

  // Runs in the same transaction as the message/queue projection. A failed command leaves uploads staged.
  commit(ref: ResourceRef, actor: string, workspaceId: string, threadId?: string): ResourceRef {
    this.#open();
    if (ref.environmentId !== this.environmentId) invalid("wrong resource environment");
    if (ref.kind === "user_input") {
      const input = this.#input(ref, actor);
      if (input.staged) {
        publish(this.#blob(ref.blobDigest), input.bytes, ref.blobDigest);
        this.db
          .prepare("UPDATE user_inputs SET state='committed',committed_at=?,expires_at=NULL WHERE id=?")
          .run(Date.now(), ref.inputId);
      }
    } else if (ref.kind === "workspace_file") {
      if (ref.digest) {
        this.readPinned(ref, workspaceId, threadId);
        return ref;
      }
      const bytes = this.#workspace(ref, workspaceId);
      if (bytes.byteLength !== ref.size) invalid("workspace size mismatch");
      const digest = digestOf(bytes);
      const mime = contentType(bytes, ref.mime);
      publish(this.#blob(digest), bytes, digest);
      insertBlob(this.db, this.environmentId, digest, ref.size, Date.now());
      this.db
        .prepare("INSERT OR IGNORE INTO workspace_snapshots VALUES(?,?,?,?,?,?,?,?)")
        .run(this.environmentId, workspaceId, ref.repoPath, digest, ref.size, mime, ref.mode ?? null, Date.now());
      // The path and digest identify one immutable snapshot. A later sender's hints
      // cannot change the metadata already used by historical messages.
      const stored = this.db
        .prepare(
          "SELECT mime, mode FROM workspace_snapshots WHERE environment_id=? AND workspace_id=? AND repo_path=? AND digest=?",
        )
        .get(this.environmentId, workspaceId, ref.repoPath, digest);
      if (!stored) invalid("unknown workspace snapshot");
      const pinned: WorkspaceFileRef = { ...ref, digest, mime: String(stored.mime) };
      if (stored.mode === null) delete pinned.mode;
      else pinned.mode = Number(stored.mode);
      this.read(pinned);
      return pinned;
    } else this.read(ref);
    return ref;
  }
  // Providers see a checked, separate file, never the content-addressed store itself.
  materialize(ref: ResourceRef, evidence?: LocalResourceFile[]) {
    const bytes = this.read(ref);
    if (ref.kind === "artifact_revision") {
      const dir = managed(this.root, "artifacts", ref.artifactId, ref.revisionId);
      verifyTree(dir, this.manifest(ref.manifestId).entries, evidence);
      return { path: join(dir, ref.entryPath), expected: { size: bytes.length, digest: digestOf(bytes) } };
    }
    const path = managed(
      this.root,
      ref.kind === "user_input" ? "inputs" : "snapshots",
      ref.kind === "user_input" ? ref.inputId : digestOf(resourceKey(ref)),
      safeName(ref.name),
    );
    const digest = digestOf(bytes);
    publish(path, bytes, digest);
    return { path, expected: { size: bytes.length, digest } };
  }
  // The same managed copies used for provider delivery are already covered by pruneFiles and clear.
  // A historical workspace ref must still identify both a valid snapshot and the current file.
  resolveLocal(ref: ResourceRef, log: (error: unknown) => void): LocalResourceResolution {
    this.#open();
    if (ref.environmentId !== this.environmentId) return { ok: false, reason: "resource_revoked" };
    const files: LocalResourceFile[] = [];
    try {
      if (ref.kind !== "workspace_file") {
        if (ref.kind === "user_input") {
          const row = this.db
            .prepare("SELECT state FROM user_inputs WHERE id=? AND environment_id=?")
            .get(ref.inputId, this.environmentId);
          if (row?.state !== "committed") return { ok: false, reason: "resource_missing" };
        } else if (
          !this.db
            .prepare("SELECT 1 FROM artifact_revisions WHERE id=? AND artifact_id=? AND environment_id=?")
            .get(ref.revisionId, ref.artifactId, this.environmentId)
        ) {
          return { ok: false, reason: "resource_missing" };
        }
        const { path, expected } = this.materialize(ref, files);
        if (ref.kind === "user_input") readRegular(path, { ...expected, readOnly: true, evidence: files });
        const real = realpathSync.native(path);
        if (!files.some((file) => file.path === real)) invalid("target no longer in verified files");
        return { ok: true, path: real, files };
      }
      const workspace = this.#host.readModel.workspace(ref.workspaceId);
      if (!workspace || workspace.environmentId !== this.environmentId)
        return { ok: false, reason: "workspace_unavailable" };
      let checkout;
      try {
        checkout = resolveCheckout(workspace);
      } catch (error) {
        log(error);
        return { ok: false, reason: "workspace_unavailable" };
      }
      if (ref.name !== basename(ref.repoPath)) return { ok: false, reason: "resource_tampered" };
      const path = join(checkout.workspaceRoot.realpath, ref.repoPath);
      const guard = (real: string) => {
        this.#external(real);
        if (!inside(checkout.workspaceRoot.realpath, real) || real !== path) invalid("outside workspace");
        if (!inWorkspaceCheckout(checkout.workspaceRoot.realpath, real)) invalid("outside checkout");
      };
      if (ref.digest) {
        this.read(ref);
        readRegular(path, { size: ref.size, digest: ref.digest, evidence: files }, guard);
      } else
        inspectRegular(
          path,
          (_fd, info, real) =>
            files.push({ path: real, dev: String(info.dev), ino: String(info.ino), readOnly: false }),
          guard,
        );
      if (!isDeepStrictEqual(resolveCheckout(workspace), checkout))
        return { ok: false, reason: "workspace_unavailable" };
      return { ok: true, path, files };
    } catch (error) {
      log(error);
      if (
        error instanceof AttachmentIsFolder ||
        error instanceof MissingArtifactPath ||
        (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))
      )
        return { ok: false, reason: "resource_missing" };
      if (
        error instanceof ResourceIntegrityError ||
        error instanceof CommandRejected ||
        error instanceof AttachmentTooLarge ||
        (error instanceof Error && "code" in error && error.code === "ELOOP")
      )
        return { ok: false, reason: "resource_tampered" };
      return { ok: false, reason: "resource_io_error" };
    }
  }
  pathOf(ref: ResourceRef) {
    return this.materialize(ref).path;
  }
  validate(items: readonly Item[]) {
    for (const item of items)
      if (item.kind === "user_message" || item.kind === "tool_call")
        for (const ref of item.resources ?? []) this.read(ref);
  }
  // Mirror the running prefix copied by copyRunningTurn, plus everything moved from the side chat.
  validatePromotion(side: string, running: { turnId: string; throughOrdinal: number } | null) {
    const rows = this.db
      .prepare(`
      SELECT j.value ref FROM items i,json_each(i.content,'$.resources') j WHERE i.thread_id=?1
       OR (i.turn_id=?2 AND i.ordinal<=?3 AND i.kind='user_message')
      UNION ALL SELECT j.value FROM queue_entries q,json_each(q.resources) j WHERE q.thread_id=?1
      UNION ALL SELECT ref FROM resource_edit_pins WHERE thread_id=?1 AND expires_at>?4
    `)
      .all(side, running?.turnId ?? null, running?.throughOrdinal ?? 0, Date.now());
    for (const row of rows) this.read(JSON.parse(String(row.ref)));
    for (const artifact of this.list(side)) {
      for (const revision of this.get(artifact.id).revisions)
        this.read(reference(artifact, revision, this.manifest(revision.manifestId)));
    }
  }
  validateFork(threadId: string, through: number) {
    const rows = this.db
      .prepare(
        `SELECT j.value ref FROM items i JOIN turns t ON t.id=i.turn_id,json_each(i.content,'$.resources') j WHERE i.thread_id=? AND t.ordinal<=?`,
      )
      .all(threadId, through);
    for (const row of rows) this.read(JSON.parse(String(row.ref)));
  }
  lease(refs: readonly ResourceRef[]) {
    const held = [...refs];
    this.#leases.add(held);
    return () => this.#leases.delete(held);
  }
  publish(
    params: Publication,
    identity: CommandIdentity,
    kind: "user" | "agent" = "user",
    authorize?: () => void,
  ): ArtifactRef {
    this.#open();
    const now = Date.now(),
      environmentId = this.environmentId;
    const revisionId = randomUUID();
    const current = "artifactId" in params ? this.artifact(params.artifactId) : null;
    // Avoid creating a visible directory for an already stale edit. The authoritative CAS remains in the transaction.
    if (current && "expectedHeadRevisionId" in params && current.headRevisionId !== params.expectedHeadRevisionId)
      throw new CommandRejected("revision_conflict", "artifact head changed");
    const artifact: Artifact =
      "threadId" in params
        ? {
            id: randomUUID(),
            threadId: params.threadId,
            turnId: params.turnId ?? null,
            title: params.title,
            environmentId,
            kind: params.kind,
            headRevisionId: revisionId,
            createdAt: now,
            updatedAt: now,
          }
        : { ...current!, headRevisionId: revisionId, updatedAt: now };
    const sourceTurnId = "threadId" in params ? (params.turnId ?? null) : (params.sourceTurnId ?? null);
    if (
      !this.#host.readModel.thread(artifact.threadId) ||
      (artifact.turnId !== null && this.#host.readModel.turn(artifact.turnId)?.threadId !== artifact.threadId) ||
      (sourceTurnId && this.#host.readModel.turn(sourceTurnId)?.threadId !== artifact.threadId)
    )
      invalid("invalid artifact owner");
    const draft = ArtifactDraft.parse(params.draft);
    if (draft.entries.reduce((total, e) => total + e.upload.size, 0) > ATTACHMENT_MAX_BYTES)
      invalid("artifact too large");
    const tree = draft.entries
      .map((e) => {
        const bytes = this.#draftBytes(e.upload, identity.actorId);
        return {
          bytes,
          meta: { path: e.path, size: bytes.length, mime: contentType(bytes, e.mime), blobDigest: digestOf(bytes) },
        };
      })
      .toSorted((a, b) => Buffer.compare(Buffer.from(a.meta.path), Buffer.from(b.meta.path)));
    const entries = tree.map((e) => e.meta);
    const manifest = Manifest.parse({
      id: randomUUID(),
      environmentId,
      entryPath: draft.entryPath,
      entries,
      totalSize: entries.reduce((n, e) => n + e.size, 0),
      digest: manifestDigest(draft.entryPath, entries),
      createdAt: now,
    });
    const revision: ArtifactRevision = {
      id: revisionId,
      environmentId,
      artifactId: artifact.id,
      manifestId: manifest.id,
      parentRevisionId: "expectedHeadRevisionId" in params ? params.expectedHeadRevisionId : null,
      authorKind: kind,
      authorId: kind === "agent" ? "agent" : digestOf(identity.actorId),
      sourceTurnId,
      createdAt: now,
    };
    const ref = reference(artifact, revision, manifest);
    if (artifact.kind === "image" && !imageMime(tree.find((e) => e.meta.path === manifest.entryPath)!.bytes))
      invalid("invalid image entry");
    for (const { meta, bytes } of tree) {
      publish(this.#blob(meta.blobDigest), bytes, meta.blobDigest);
      publish(managed(this.root, "artifacts", artifact.id, revision.id, meta.path), bytes, meta.blobDigest);
    }
    authorize?.();
    this.#host.dispatch({
      commandId: params.commandId,
      identity,
      command: { type: "artifact.publish", publication: { artifact, manifest, revision } },
      rpcResult: ref,
    });
    return ref;
  }
  saveImageSync(owner: Owner, name: string, bytes: Uint8Array) {
    const mime = imageMime(bytes);
    if (!mime || bytes.byteLength > ATTACHMENT_MAX_BYTES) return null;
    const path = safeName(name) + "." + mime.slice(6).replace("jpeg", "jpg");
    const params = {
      ...owner,
      commandId: "suco:image:" + randomUUID(),
      title: path,
      kind: "image" as const,
      draft: { entryPath: path, entries: [{ path, mime, upload: this.stageArtifact(bytes, "agent") }] },
    };
    return this.publish(params, this.#host.identity("agent", params), "agent");
  }
  importImageSync(owner: Owner, path: string) {
    try {
      return this.saveImageSync(
        owner,
        safeName(path).replace(/\.[^.]*$/, ""),
        readRegular(path, undefined, (real) => this.#external(real)),
      );
    } catch {
      return null;
    }
  }
  ids() {
    return this.db
      .prepare(
        "SELECT id FROM user_inputs UNION SELECT id FROM artifact_uploads UNION SELECT id FROM artifact_revisions",
      )
      .all()
      .map((r) => String(r.id));
  }
  clear() {
    resetResources(this.db);
  }
  async remove() {
    pruneFiles(this.db, this.root, this.environmentId);
  }
  sweep(now = Date.now()) {
    this.#open();
    transaction(this.db, () => collect(this.db, now, [...this.#leases].flat()));
    pruneFiles(this.db, this.root, this.environmentId);
  }
}
