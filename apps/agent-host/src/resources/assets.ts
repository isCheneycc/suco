import { basename, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { ZodError } from "zod";
import {
  ATTACHMENT_MAX_BYTES,
  parseAssetLocator,
  ResourceRef,
  ResourcePath,
  resourceKey,
  type Artifact,
  type ArtifactRevision,
  type AssetLocator,
  type FailedAssetReason,
  type ResolvedAssetItem,
  type ContentTarget,
  type Thread,
} from "@suco/protocol";
import { CommandRejected } from "../orchestration/types.ts";
import {
  extractWorkspaceRelativePath,
  hasSensitiveSegment,
  normalizeDarwinPath,
  tryRealpath,
} from "../files/resolveFile.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { ReadModel } from "../orchestration/readModel.ts";
import type { Database } from "../storage/db.ts";
import { isArtifactRevisionAuthorized, isUserInputAuthorized, isWorkspaceSnapshotAuthorized } from "./access.ts";
import { inferArtifactKind, inferArtifactMime, payloadFingerprint, publishPreparedArtifact } from "./artifactImport.ts";
import { matchesDirectoryIdentity } from "./sessionDrafts.ts";
import type { ResourceStore } from "./store.ts";
import {
  AttachmentIsFolder,
  AttachmentTooLarge,
  digestOf,
  inside,
  imageMime,
  readRegular,
  ResourceIntegrityError,
  safeName,
} from "./files.ts";
import { invalid, reference } from "./model.ts";

type Resolved = Extract<ResolvedAssetItem, { kind: "resolved" }>;
const authorized = Symbol("authorized");
export type AuthorizedAsset = Resolved & { readonly [authorized]: true };
export type AssetResolvePurpose = "render" | "inspect" | "revise" | "delegate" | "deliver";
export type AssetResolveContext = {
  threadId: string;
  turnId?: string;
  record?: boolean;
  purpose?: AssetResolvePurpose;
  homeDir?: string;
  onError?: (error: unknown) => void;
};

export function imageTarget(asset: AuthorizedAsset): ContentTarget {
  const { ref, revision, filePath } = asset;
  return {
    ref,
    purpose: "image",
    ...(filePath ? { filePath } : {}),
    ...(revision && ref.kind === "workspace_file" ? { live: { workspaceId: ref.workspaceId, revision } } : {}),
  };
}

const refused = { kind: "error", reason: "outside_scope" } as const;
const invalidRef = { kind: "error", reason: "invalid_reference" } as const;
const missingResource = { kind: "error", reason: "resource_missing" } as const;

export function classifyAssetResolveError(
  error: unknown,
  onError?: (error: unknown) => void,
): { readonly kind: "error"; readonly reason: FailedAssetReason } {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  if (
    error instanceof ResourceIntegrityError ||
    error instanceof AttachmentTooLarge ||
    error instanceof AttachmentIsFolder ||
    code === "EACCES" ||
    code === "EPERM"
  ) {
    return refused;
  }
  // Corrupt manifest/schema or resource metadata integrity mismatch is deterministic (non-retryable), not transient I/O.
  if ((error instanceof CommandRejected && error.code === "resource_invalid") || error instanceof ZodError) {
    onError?.(error);
    return refused;
  }
  const reason = code === "ENOENT" ? "resource_missing" : "resource_io_error";
  if (reason === "resource_io_error") onError?.(error);
  return { kind: "error", reason };
}

export class AssetResolutionPipeline {
  readonly #store: ResourceStore;
  readonly #model: ReadModel;
  readonly #db: Database;
  readonly #host?: Orchestrator;

  constructor(store: ResourceStore, model: ReadModel, db: Database, host?: Orchestrator) {
    this.#store = store;
    this.#model = model;
    this.#db = db;
    this.#host = host;
  }

  authorize(ref: ResourceRef): AuthorizedAsset {
    this.#store.read(ref);
    return { [authorized]: true, kind: "resolved", ref, mime: ref.mime };
  }

  /** Resolves a previously persisted closed-turn binding without touching `resource_handles`. */
  resolveBound(
    ref: ResourceRef,
    onError?: (error: unknown) => void,
  ): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    try {
      return this.authorize(ref);
    } catch (error) {
      return classifyAssetResolveError(error, onError);
    }
  }

  #authorizeBoundIdentity(ref: ResourceRef): AuthorizedAsset {
    return { [authorized]: true, kind: "resolved", ref, mime: ref.mime };
  }

  /** Forward only an exact, immutable selection. A path/URI in generated prose grants no access. */
  transferSource(uri: string, thread: Thread): ResourceRef {
    const asset = this.resolve(uri, { threadId: thread.id, purpose: "delegate" });
    if (asset.kind === "resolved" && !asset.revision) return asset.ref;
    return invalid("attachment is unavailable in this conversation or does not select an immutable file");
  }

  #snapshot(row: Record<string, unknown>) {
    return ResourceRef.parse({
      kind: "workspace_file",
      workspaceId: row.workspace_id,
      environmentId: row.environment_id,
      name: basename(String(row.repo_path)),
      repoPath: row.repo_path,
      digest: row.digest,
      size: row.size,
      mime: row.mime,
      ...(row.mode == null ? {} : { mode: row.mode }),
    });
  }

  #resolveArtifactEntity(
    artifact: Artifact,
    revision: ArtifactRevision,
    memberPath: string | undefined,
    thread: Thread,
    ctx: AssetResolveContext,
  ): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const store = this.#store;
    const purpose = ctx.purpose ?? "render";
    if (purpose === "revise") {
      if (artifact.threadId !== thread.id || artifact.role !== "deliverable" || memberPath !== undefined) {
        return refused;
      }
    } else if (purpose === "deliver") {
      if (artifact.threadId !== thread.id) return refused;
    } else if (!isArtifactRevisionAuthorized(this.#model, store, thread, artifact, revision.id)) {
      return refused;
    }
    const manifest = store.manifest(revision.manifestId);
    const targetPath = memberPath ?? manifest.entryPath;
    if (!manifest.entries.some((entry) => entry.path === targetPath)) {
      return missingResource;
    }
    const ref = reference(artifact, revision, manifest, memberPath);
    if (ctx.record) {
      store.deliveryManifest(revision.manifestId);
      return this.#authorizeBoundIdentity(ref);
    }
    return this.authorize(ref);
  }

  #resolveArtifact(
    loc: Extract<AssetLocator, { kind: "suco_artifact" }>,
    thread: Thread,
    ctx: AssetResolveContext,
  ): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const store = this.#store;
    const artifact = store.findArtifact(loc.artifactId);
    const revision = artifact ? store.findRevision(artifact.id, loc.revisionId) : null;
    if (!artifact || !revision) return invalidRef;
    return this.#resolveArtifactEntity(artifact, revision, loc.path, thread, ctx);
  }

  #resolveUserInput(
    inputId: string,
    thread: Thread,
    ctx: AssetResolveContext,
  ): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const store = this.#store;
    const row = this.#db
      .prepare(
        "SELECT id inputId,environment_id environmentId,blob_digest blobDigest,media_kind mediaKind,name,mime,size,state FROM user_inputs WHERE id=? AND environment_id=?",
      )
      .get(inputId, store.environmentId) as Record<string, unknown> | undefined;
    if (!row) return invalidRef;
    if (row.state !== "committed") return refused;
    const purpose = ctx.purpose ?? "render";
    if (purpose === "revise" || purpose === "deliver") return refused;
    if (
      !isUserInputAuthorized(this.#model, this.#db, store.environmentId, thread, inputId, {
        directOnly: purpose === "delegate",
      })
    ) {
      return refused;
    }
    const { state: _state, ...fields } = row;
    const ref = ResourceRef.parse({ ...fields, kind: "user_input" });
    if (ctx.record) return this.#authorizeBoundIdentity(ref);
    return this.authorize(ref);
  }

  #resolveWorkspaceSnapshot(
    workspaceId: string,
    repoPath: string,
    digest: string,
    thread: Thread,
    ctx: AssetResolveContext,
  ): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const store = this.#store;
    const row = this.#db
      .prepare(
        "SELECT * FROM workspace_snapshots WHERE environment_id=? AND workspace_id=? AND repo_path=? AND digest=?",
      )
      .get(store.environmentId, workspaceId, repoPath, digest) as Record<string, unknown> | undefined;
    if (!row) return invalidRef;
    const purpose = ctx.purpose ?? "render";
    if (purpose === "revise" || purpose === "deliver") return refused;
    if (
      !isWorkspaceSnapshotAuthorized(
        this.#model,
        this.#db,
        store.environmentId,
        thread,
        workspaceId,
        repoPath,
        digest,
        {
          directOnly: purpose === "delegate",
        },
      )
    ) {
      return refused;
    }
    const ref = this.#snapshot(row);
    if (ctx.record) return this.#authorizeBoundIdentity(ref);
    return this.authorize(ref);
  }

  #resolveShortRef(
    loc: Extract<AssetLocator, { kind: "suco_ref" }>,
    thread: Thread,
    ctx: AssetResolveContext,
  ): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const target = this.#store.lookupHandleTarget(loc.serial);
    if (!target) return invalidRef;
    switch (target.kind) {
      case "artifact_revision": {
        const revision = this.#store.findRevisionById(target.revisionId);
        const artifact = revision ? this.#store.findArtifact(revision.artifactId) : null;
        if (!artifact || !revision) return invalidRef;
        return this.#resolveArtifactEntity(artifact, revision, loc.path, thread, ctx);
      }
      case "user_input":
        return loc.path === undefined ? this.#resolveUserInput(target.inputId, thread, ctx) : invalidRef;
      case "workspace_file":
        return loc.path === undefined
          ? this.#resolveWorkspaceSnapshot(target.workspaceId, target.repoPath, target.digest, thread, ctx)
          : invalidRef;
    }
  }

  #managed(loc: AssetLocator, thread: Thread, ctx: AssetResolveContext) {
    if (loc.kind === "suco_ref") {
      return this.#resolveShortRef(loc, thread, ctx);
    }
    if (loc.kind === "suco_artifact") {
      return this.#resolveArtifact(loc, thread, ctx);
    }
    if (loc.kind === "suco_input") {
      return this.#resolveUserInput(loc.inputId, thread, ctx);
    }
    if (loc.kind === "suco_workspace" && loc.digest) {
      return this.#resolveWorkspaceSnapshot(loc.workspaceId, loc.path, loc.digest, thread, ctx);
    }
    return null;
  }

  #materialized(path: string, thread: Thread, ctx: AssetResolveContext) {
    const store = this.#store;
    const storeRoot = normalizeDarwinPath(tryRealpath(store.root));
    const [area, id, revision, ...parts] = relative(storeRoot, path).split("/");
    if (!id || !revision) return refused;
    if (area === "artifacts") {
      const entry = ResourcePath.parse(parts.join("/"));
      const asset = this.#resolveArtifact(
        { kind: "suco_artifact", artifactId: id, revisionId: revision, path: entry },
        thread,
        ctx,
      );
      if (asset.kind !== "resolved") return refused;
      const expectedPath = normalizeDarwinPath(tryRealpath(join(storeRoot, "artifacts", id, revision, entry)));
      if (expectedPath !== path) return refused;
      if (!ctx.record) store.materialize(asset.ref);
      return asset;
    }
    if (area === "inputs") {
      if (parts.length > 0) return refused;
      const asset = this.#resolveUserInput(id, thread, ctx);
      if (asset.kind !== "resolved" || asset.ref.kind !== "user_input") return refused;
      if (revision !== safeName(asset.ref.name)) return refused;
      const expectedPath = normalizeDarwinPath(tryRealpath(join(storeRoot, "inputs", id, safeName(asset.ref.name))));
      if (expectedPath !== path) return refused;
      return asset;
    }
    if (area === "snapshots") {
      if (parts.length > 0) return refused;
      for (const row of this.#db
        .prepare("SELECT * FROM workspace_snapshots WHERE environment_id=? AND repo_path LIKE ?")
        .iterate(store.environmentId, "%" + basename(path))) {
        const candidate = this.#snapshot(row as Record<string, unknown>);
        if (candidate.kind !== "workspace_file" || !candidate.digest) continue;
        if (digestOf(resourceKey(candidate)) !== id || revision !== safeName(candidate.name)) continue;
        const asset = this.#resolveWorkspaceSnapshot(
          candidate.workspaceId,
          candidate.repoPath,
          candidate.digest,
          thread,
          ctx,
        );
        if (asset.kind !== "resolved") return refused;
        const expectedPath = normalizeDarwinPath(
          tryRealpath(join(storeRoot, "snapshots", id, safeName(candidate.name))),
        );
        if (expectedPath === path) return asset;
      }
    }
    return refused;
  }

  #ingestDraft(normalized: string, ctx: AssetResolveContext): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const host = this.#host;
    if (!host) return refused;
    const thread = this.#model.thread(ctx.threadId);
    if (!thread || thread.archivedAt !== null) return refused;
    const hit = host.drafts.resolvePath(ctx.threadId, normalized, { homeDir: ctx.homeDir });
    if (!hit || hit.kind !== "file") return refused;
    const pinnedDraftDir = hit.threadDir;
    const storeRoot = normalizeDarwinPath(tryRealpath(this.#store.root));
    const bytes = readRegular(hit.absolutePath, undefined, (real) => {
      if (!matchesDirectoryIdentity(pinnedDraftDir)) {
        throw new ResourceIntegrityError("session draft directory changed while reading");
      }
      const normReal = normalizeDarwinPath(real);
      if (!inside(pinnedDraftDir.realpath, normReal) || inside(storeRoot, normReal)) {
        throw new ResourceIntegrityError("draft file escaped allowed boundary");
      }
    });
    const entryName = safeName(basename(hit.relativePath)).normalize("NFC");
    const entryPath = ResourcePath.parse(entryName);
    const mime = inferArtifactMime(bytes, entryPath);
    const entry = { path: entryPath, mime, bytes };
    const payload = {
      title: entryPath,
      kind: inferArtifactKind(entry, 1),
      entryPath,
      entries: [entry],
    };
    const digest = digestOf(bytes);
    const actorId = `agent:${ctx.threadId}`;
    const commandId = `suco:draft:ingest:${digestOf([ctx.threadId, ctx.turnId ?? "", hit.relativePath, digest].join("\0")).slice(0, 32)}`;
    const identity = host.identity(actorId, {
      source: "draft_ingest",
      threadId: ctx.threadId,
      turnId: ctx.turnId ?? null,
      relativePath: hit.relativePath,
      ...payloadFingerprint(payload),
    });
    const ref = publishPreparedArtifact(host, {
      mode: "create",
      threadId: ctx.threadId,
      turnId: ctx.turnId ?? null,
      commandId,
      actorId,
      identity,
      payload,
      checkExisting: true,
    });
    return this.authorize(ref);
  }

  resolve(raw: string, ctx: AssetResolveContext): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const store = this.#store;
    const purpose = ctx.purpose ?? "render";
    const thread = this.#model.thread(ctx.threadId);
    const turn = ctx.turnId ? this.#model.turn(ctx.turnId) : undefined;
    if (!thread || (ctx.turnId && turn?.threadId !== thread.id)) return refused;
    let loc = parseAssetLocator(raw);
    try {
      if (loc.kind === "invalid") {
        return raw.startsWith("suco://") ? invalidRef : refused;
      }
      if (loc.kind === "host_path_candidate" && loc.path.split("/").includes("..")) return refused;
      const managed = this.#managed(loc, thread, { ...ctx, purpose });
      if (managed) return managed;
      if (purpose !== "render") {
        return raw.startsWith("suco://") ? invalidRef : refused;
      }
      if (loc.kind === "external_url") return loc;
      const allowedWorkspaceId = turn?.workspaceId ?? thread.workspaceId;
      if (
        loc.kind === "suco_workspace" &&
        loc.workspaceId !== allowedWorkspaceId &&
        loc.workspaceId !== thread.workspaceId
      ) {
        return refused;
      }
      const workspaceId = loc.kind === "suco_workspace" ? loc.workspaceId : allowedWorkspaceId;
      const workspace = this.#model.requireWorkspace(workspaceId);
      if (workspace.environmentId !== store.environmentId) return refused;
      let files: ReturnType<ResourceStore["workspaceFiles"]["bind"]>;
      if (loc.kind === "host_path_candidate") {
        const expanded = loc.path.startsWith("~/")
          ? join(normalizeDarwinPath(tryRealpath(ctx.homeDir ?? homedir())), loc.path.slice(2))
          : loc.path;
        const normalized = normalizeDarwinPath(resolve(expanded));
        const storeRoot = normalizeDarwinPath(tryRealpath(store.root));
        if (inside(storeRoot, normalized)) {
          return ctx.record ? this.#materialized(normalized, thread, { ...ctx, purpose }) : refused;
        }
        if (this.#host?.drafts.containsPath(normalized, ctx.homeDir)) {
          return ctx.record ? this.#ingestDraft(normalized, ctx) : refused;
        }
        if (!ctx.record && !loc.path.startsWith("~/")) return refused;
        files = store.workspaceFiles.bind(workspace);
        const rootReal = files.checkout.workspaceRoot.realpath;
        const extracted = extractWorkspaceRelativePath(rootReal, normalized);
        if (!extracted.inWorkspace || !extracted.rel) return refused;
        loc = { kind: "workspace_rel", path: extracted.rel };
      } else {
        if (loc.kind !== "workspace_rel" && loc.kind !== "suco_workspace") return refused;
        files = store.workspaceFiles.bind(workspace);
      }
      const candidatePath = loc.path.normalize("NFC");
      if (hasSensitiveSegment(candidatePath)) return refused;
      const resolved = files.resolveRegular(candidatePath);
      if (!resolved) {
        const parsed = ResourcePath.safeParse(candidatePath);
        if (parsed.success) {
          const stat = files.stat(parsed.data);
          if (stat.exists && stat.kind !== "file") return refused;
        }
        return missingResource;
      }
      const path = resolved.repoPath;
      if (hasSensitiveSegment(path)) return refused;
      const stat = files.stat(path);
      if (!stat.exists) return missingResource;
      if (stat.kind !== "file") return refused;
      if (stat.size > ATTACHMENT_MAX_BYTES) return refused;
      const ref = ResourceRef.parse({
        kind: "workspace_file",
        workspaceId,
        environmentId: store.environmentId,
        repoPath: path,
        name: basename(path),
        size: stat.size,
        mime: stat.mime,
      });
      if (ref.kind !== "workspace_file") invalid("invalid workspace file");
      const header = files.preview(path, stat.revision).read(0, Math.min(stat.size, 12));
      const mime = imageMime(header);
      ref.mime = mime ?? (stat.mime.startsWith("image/") ? "application/octet-stream" : stat.mime);
      if (ctx.record && mime) return this.authorize(store.pinImage(ref, files.download(path, stat.revision)));
      return { [authorized]: true, kind: "resolved", ref, mime: ref.mime, revision: stat.revision };
    } catch (error) {
      return classifyAssetResolveError(error, ctx.onError);
    }
  }
}
