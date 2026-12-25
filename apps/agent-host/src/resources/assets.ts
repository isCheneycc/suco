import { basename, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { ZodError } from "zod";
import {
  parseAssetLocator,
  ResourceRef,
  ResourcePath,
  resourceKey,
  type AssetLocator,
  type ResolvedAssetItem,
  type ContentTarget,
  type Thread,
} from "@suco/protocol";
import { CommandRejected } from "../orchestration/types.ts";
import {
  disambiguateBareFilename,
  extractWorkspaceRelativePath,
  hasSensitiveSegment,
  normalizeDarwinPath,
  tryRealpath,
} from "../files/resolveFile.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { ReadModel } from "../orchestration/readModel.ts";
import type { Database } from "../storage/db.ts";
import { isArtifactRevisionAuthorized } from "./artifactAccess.ts";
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
type Context = {
  threadId: string;
  turnId?: string;
  record?: boolean;
  homeDir?: string;
  onError?: (error: unknown) => void;
};
const MAX_UUID_TYPO_DISTANCE = 2;

function uuidHammingDistance(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left.length !== right.length) return Number.POSITIVE_INFINITY;
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) diff++;
  }
  return diff;
}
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
  /** Forward only an exact, immutable selection. A path/URI in generated prose grants no access. */
  transferSource(uri: string, thread: Thread): ResourceRef {
    const loc = parseAssetLocator(uri);
    if (loc.kind === "suco_artifact") {
      const asset = this.#resolveArtifact(loc, thread);
      if (asset.kind === "resolved") return asset.ref;
    } else if (loc.kind === "suco_input" || (loc.kind === "suco_workspace" && loc.digest)) {
      const environmentId = this.#store.environmentId;
      const key =
        loc.kind === "suco_input"
          ? resourceKey({ environmentId, kind: "user_input", inputId: loc.inputId })
          : resourceKey({
              environmentId,
              kind: "workspace_file",
              workspaceId: loc.workspaceId,
              repoPath: loc.path,
              digest: loc.digest,
            });
      const row = this.#db
        .prepare(
          "SELECT ref_json FROM resource_pins WHERE thread_id=? AND owner_kind IN ('item','task') AND resource_key=? LIMIT 1",
        )
        .get(thread.id, key);
      if (row) return ResourceRef.parse(JSON.parse(String(row.ref_json)));
    }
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
  #resolveArtifact(
    loc: Extract<AssetLocator, { kind: "suco_artifact" }>,
    thread: Thread,
    allowTypoRecovery = false,
  ): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const store = this.#store;
    let artifact = store.findArtifact(loc.artifactId);
    let revision = artifact ? store.findRevision(artifact.id, loc.revisionId) : null;

    // Models transcribing 72-character `<artifactId>/<revisionId>` URIs can occasionally flip 1–2 hex characters.
    // Supported conservative scope: exactly one UUID is exact while the other differs by Hamming distance <= 2
    // (collision probability < 10^-33 on UUIDv4), strictly within the current thread's owned or pinned revisions.
    // Typos across both UUIDs or malformed UUID syntax are intentionally left unrecovered.
    if ((!artifact || !revision) && allowTypoRecovery) {
      const revById = store.findRevisionById(loc.revisionId);
      if (
        revById &&
        uuidHammingDistance(loc.artifactId, revById.artifactId) <= MAX_UUID_TYPO_DISTANCE &&
        store.isRevisionAccessible(thread.id, revById.artifactId, revById.id)
      ) {
        artifact = store.findArtifact(revById.artifactId);
        revision = revById;
      } else if (artifact && !revision) {
        const matches = store
          .accessibleRevisionsOf(thread.id, artifact.id)
          .filter((cand) => uuidHammingDistance(loc.revisionId, cand.id) <= MAX_UUID_TYPO_DISTANCE);
        if (matches.length === 1) revision = matches[0]!;
      }
    }

    if (!artifact || !revision) return { kind: "error", reason: "resource_missing" };
    // Enforce thread-level artifact/revision authorization uniformly on exact hits, typo recoveries, and materialized paths.
    if (!isArtifactRevisionAuthorized(this.#model, store, thread, artifact, revision.id)) {
      return refused;
    }
    const manifest = store.manifest(revision.manifestId);
    const targetPath = loc.path ?? manifest.entryPath;
    if (!manifest.entries.some((entry) => entry.path === targetPath)) {
      return { kind: "error", reason: "resource_missing" };
    }
    return this.authorize(reference(artifact, revision, manifest, loc.path));
  }
  #managed(loc: AssetLocator, thread: Thread, allowTypoRecovery = false) {
    const store = this.#store;
    if (loc.kind === "suco_artifact") {
      return this.#resolveArtifact(loc, thread, allowTypoRecovery);
    }
    if (loc.kind === "suco_input") {
      const row = this.#db
        .prepare(
          "SELECT id inputId,environment_id environmentId,blob_digest blobDigest,media_kind mediaKind,name,mime,size FROM user_inputs WHERE id=? AND environment_id=? AND state='committed'",
        )
        .get(loc.inputId, store.environmentId);
      if (!row) return refused;
      return this.authorize(ResourceRef.parse({ ...row, kind: "user_input" }));
    }
    if (loc.kind === "suco_workspace" && loc.digest) {
      const row = this.#db
        .prepare(
          "SELECT * FROM workspace_snapshots WHERE environment_id=? AND workspace_id=? AND repo_path=? AND digest=?",
        )
        .get(store.environmentId, loc.workspaceId, loc.path, loc.digest);
      return row ? this.authorize(this.#snapshot(row)) : refused;
    }
    return null;
  }
  #materialized(path: string, thread: Thread) {
    const store = this.#store;
    const storeRoot = normalizeDarwinPath(tryRealpath(store.root));
    const [area, id, revision, ...parts] = relative(storeRoot, path).split("/");
    if (!id || !revision) return refused;
    if (area === "artifacts") {
      const entry = ResourcePath.parse(parts.join("/"));
      const asset = this.#managed({ kind: "suco_artifact", artifactId: id, revisionId: revision, path: entry }, thread);
      if (asset?.kind !== "resolved") return refused;
      store.materialize(asset.ref);
      return asset;
    }
    if (area === "inputs") {
      const asset = this.#managed({ kind: "suco_input", inputId: id }, thread);
      if (asset?.kind === "resolved" && normalizeDarwinPath(tryRealpath(store.pathOf(asset.ref))) === path)
        return asset;
    }
    if (area === "snapshots") {
      for (const row of this.#db
        .prepare("SELECT * FROM workspace_snapshots WHERE environment_id=? AND repo_path LIKE ?")
        .iterate(store.environmentId, "%" + basename(path))) {
        const ref = this.#snapshot(row);
        if (digestOf(resourceKey(ref)) === id && normalizeDarwinPath(tryRealpath(store.pathOf(ref))) === path)
          return this.authorize(ref);
      }
    }
    return refused;
  }
  #ingestDraft(normalized: string, ctx: Context): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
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
  resolve(raw: string, ctx: Context): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const store = this.#store;
    const thread = this.#model.thread(ctx.threadId);
    const turn = ctx.turnId ? this.#model.turn(ctx.turnId) : undefined;
    if (!thread || (ctx.turnId && turn?.threadId !== thread.id)) return refused;
    let loc = parseAssetLocator(raw);
    try {
      if (loc.kind === "host_path_candidate" && loc.path.split("/").includes("..")) return refused;
      const managed = this.#managed(loc, thread, true);
      if (managed) return managed;
      if (loc.kind === "external_url") return loc;
      const workspaceId = loc.kind === "suco_workspace" ? loc.workspaceId : (turn?.workspaceId ?? thread.workspaceId);
      const workspace = this.#model.requireWorkspace(workspaceId);
      if (workspace.environmentId !== store.environmentId) return refused;
      let files: ReturnType<ResourceStore["workspaceFiles"]["bind"]>;
      let rootReal: string;
      if (loc.kind === "host_path_candidate") {
        const expanded = loc.path.startsWith("~/")
          ? join(normalizeDarwinPath(tryRealpath(ctx.homeDir ?? homedir())), loc.path.slice(2))
          : loc.path;
        const normalized = normalizeDarwinPath(resolve(expanded));
        const storeRoot = normalizeDarwinPath(tryRealpath(store.root));
        if (inside(storeRoot, normalized)) {
          return ctx.record ? this.#materialized(normalized, thread) : refused;
        }
        if (this.#host?.drafts.containsPath(normalized, ctx.homeDir)) {
          return ctx.record ? this.#ingestDraft(normalized, ctx) : refused;
        }
        if (!ctx.record && !loc.path.startsWith("~/")) return refused;
        files = store.workspaceFiles.bind(workspace);
        rootReal = files.checkout.workspaceRoot.realpath;
        const extracted = extractWorkspaceRelativePath(rootReal, normalized);
        if (!extracted.inWorkspace || !extracted.rel) return refused;
        loc = { kind: "workspace_rel", path: extracted.rel };
      } else {
        if (loc.kind !== "workspace_rel" && loc.kind !== "suco_workspace") return refused;
        files = store.workspaceFiles.bind(workspace);
        rootReal = files.checkout.workspaceRoot.realpath;
      }
      const candidatePath = loc.path.normalize("NFC");
      if (hasSensitiveSegment(candidatePath)) return refused;
      let resolved = files.resolveRegular(candidatePath);
      if (!resolved && !candidatePath.includes("/")) {
        const hits = disambiguateBareFilename(
          files,
          candidatePath,
          this.#model.threadFilePaths(ctx.threadId),
          rootReal,
        );
        if (hits.length === 1) resolved = hits[0]!;
      }
      if (!resolved) {
        const parsed = ResourcePath.safeParse(candidatePath);
        if (parsed.success) {
          const stat = files.stat(parsed.data);
          if (stat.exists && stat.kind !== "file") return refused;
        }
        return { kind: "error", reason: "resource_missing" };
      }
      const path = resolved.repoPath;
      if (hasSensitiveSegment(path)) return refused;
      const stat = files.stat(path);
      if (!stat.exists) return { kind: "error", reason: "resource_missing" };
      if (stat.kind !== "file") return refused;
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
      if (
        error instanceof ResourceIntegrityError ||
        error instanceof AttachmentTooLarge ||
        error instanceof AttachmentIsFolder ||
        ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
      )
        return refused;
      // Corrupt manifest/schema or resource metadata integrity mismatch is deterministic (non-retryable), not transient I/O.
      if ((error instanceof CommandRejected && error.code === "resource_invalid") || error instanceof ZodError) {
        ctx.onError?.(error);
        return refused;
      }
      const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "resource_missing" : "resource_io_error";
      if (reason === "resource_io_error") ctx.onError?.(error);
      return { kind: "error", reason };
    }
  }
}
