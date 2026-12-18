import { basename, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import {
  parseAssetLocator,
  ResourceRef,
  ResourcePath,
  resourceKey,
  type AssetLocator,
  type ResolvedAssetItem,
  type ContentTarget,
} from "@suco/protocol";
import {
  disambiguateBareFilename,
  extractWorkspaceRelativePath,
  hasSensitiveSegment,
  normalizeDarwinPath,
  tryRealpath,
} from "../files/resolveFile.ts";
import type { ReadModel } from "../orchestration/readModel.ts";
import type { Database } from "../storage/db.ts";
import type { ResourceStore } from "./store.ts";
import { digestOf, inside, imageMime, ResourceIntegrityError } from "./files.ts";
import { invalid, reference } from "./model.ts";

type Resolved = Extract<ResolvedAssetItem, { kind: "resolved" }>;
const authorized = Symbol("authorized");
export type AuthorizedAsset = Resolved & { readonly [authorized]: true };
type Context = { threadId: string; turnId?: string; record?: boolean; homeDir?: string };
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
  constructor(store: ResourceStore, model: ReadModel, db: Database) {
    this.#store = store;
    this.#model = model;
    this.#db = db;
  }
  authorize(ref: ResourceRef): AuthorizedAsset {
    this.#store.read(ref);
    return { [authorized]: true, kind: "resolved", ref, mime: ref.mime };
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
  #managed(loc: AssetLocator) {
    const store = this.#store;
    if (loc.kind === "suco_artifact") {
      const a = store.artifact(loc.artifactId),
        r = store.revision(a.id, loc.revisionId);
      return this.authorize(reference(a, r, store.manifest(r.manifestId), loc.path));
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
  #materialized(path: string) {
    const store = this.#store;
    const storeRoot = normalizeDarwinPath(tryRealpath(store.root));
    const [area, id, revision, ...parts] = relative(storeRoot, path).split("/");
    if (!id || !revision) return refused;
    if (area === "artifacts") {
      const entry = ResourcePath.parse(parts.join("/"));
      const asset = this.#managed({ kind: "suco_artifact", artifactId: id, revisionId: revision, path: entry });
      if (asset?.kind !== "resolved") return refused;
      store.materialize(asset.ref);
      return asset;
    }
    if (area === "inputs") {
      const asset = this.#managed({ kind: "suco_input", inputId: id });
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
  resolve(raw: string, ctx: Context): AuthorizedAsset | Exclude<ResolvedAssetItem, Resolved> {
    const store = this.#store;
    const thread = this.#model.thread(ctx.threadId);
    const turn = ctx.turnId ? this.#model.turn(ctx.turnId) : undefined;
    if (!thread || (ctx.turnId && turn?.threadId !== thread.id)) return refused;
    let loc = parseAssetLocator(raw);
    try {
      if (loc.kind === "host_path_candidate" && loc.path.split("/").includes("..")) return refused;
      const managed = this.#managed(loc);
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
          return ctx.record ? this.#materialized(normalized) : refused;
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
        ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
      )
        return refused;
      return {
        kind: "error",
        reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "resource_missing" : "resource_io_error",
      };
    }
  }
}
