import {
  ResourcePath,
  workspaceAssetUri,
  type AssetLocator,
  formatAssetUri,
  parseAssetLocator,
  type ResolvedAssetItem,
  type ResourceRef,
  type RpcParams,
} from "@suco/protocol";

export interface AssetRequest {
  threadId: string;
  workspacePath?: string | null;
  recordedOnly?: boolean;
  assetWorkspaceId?: string;
  turnId?: string;
  raw: string;
  streaming?: boolean;
  text?: string;
  resources?: readonly ResourceRef[];
  assetTargets?: readonly string[];
}
export interface ClientAssetPort {
  resolve(input: AssetRequest): Promise<ResolvedAssetItem | null>;
  clear(): void;
}
function localPath(locator: AssetLocator, workspacePath?: string | null) {
  if (locator.kind === "workspace_rel") return locator.path;
  if (locator.kind !== "host_path_candidate") return;
  const prefix = workspacePath?.replace(/\/+$/, "");
  if (!prefix) return;
  let path: string | undefined;
  if (locator.path.startsWith(prefix + "/")) {
    path = locator.path.slice(prefix.length + 1);
  } else if (locator.path.startsWith("~/")) {
    const homeTail = /^\/(?:Users|home)\/[^/]+(\/.*)$/.exec(prefix)?.[1];
    const tildePrefix = homeTail ? `~${homeTail}` : undefined;
    if (tildePrefix && locator.path.startsWith(tildePrefix + "/")) {
      path = locator.path.slice(tildePrefix.length + 1);
    }
  }
  if (path && ResourcePath.safeParse(path).success) return path;
}
export function recordedAsset({ raw, resources, assetTargets, assetWorkspaceId, workspacePath }: AssetRequest) {
  const index = assetTargets?.indexOf(raw) ?? -1;
  const exact = resources?.[index] ?? resources?.find((ref) => formatAssetUri(ref) === raw);
  if (exact || assetTargets) return exact;
  const path = localPath(parseAssetLocator(raw), workspacePath);
  if (path)
    return resources?.find(
      (ref) =>
        ref.kind === "workspace_file" &&
        ref.digest &&
        ref.repoPath === path &&
        (!assetWorkspaceId || ref.workspaceId === assetWorkspaceId),
    );
}
type Batch = {
  threadId: string;
  turnId?: string;
  entries: Map<string, ((result: ResolvedAssetItem | null) => void)[]>;
};
export function createClientAssets(
  request: (p: RpcParams<"assets.resolve">) => Promise<ResolvedAssetItem[]>,
  delay = 180,
): ClientAssetPort {
  const cache = new Map<string, ResolvedAssetItem>();
  const batches = new Map<string, Batch>();
  let generation = 0;
  function flush(id: string, batch: Batch) {
    if (batches.get(id) !== batch) return;
    batches.delete(id);
    const epoch = generation;
    const keys = [...batch.entries.keys()];
    for (let i = 0; i < keys.length; i += 32) {
      const targets = keys.slice(i, i + 32);
      const finish = (results: ResolvedAssetItem[]) =>
        targets.forEach((raw, index) => {
          const result = results[index] ?? ({ kind: "error", reason: "resource_io_error" } as const);
          if (epoch === generation && result.kind === "resolved" && (!result.revision || result.grant)) {
            cache.set(JSON.stringify([id, raw]), result);
            if (cache.size > 128) cache.delete(cache.keys().next().value!);
          }
          for (const resolve of batch.entries.get(raw)!) resolve(epoch === generation ? result : null);
        });
      void request({ threadId: batch.threadId, turnId: batch.turnId, targets, includeImageTicket: true }).then(
        finish,
        (error) => {
          console.warn("assets.resolve", error);
          finish(
            (error as { code?: string } | null)?.code === "forbidden"
              ? targets.map(() => ({ kind: "error", reason: "outside_scope" }))
              : [],
          );
        },
      );
    }
  }
  return {
    clear() {
      generation++;
      cache.clear();
      for (const batch of batches.values())
        for (const group of batch.entries.values()) for (const done of group) done(null);
      batches.clear();
    },
    async resolve(input) {
      const { raw, streaming, text, threadId, turnId } = input;
      const loc = parseAssetLocator(raw, { streaming });
      if (loc.kind === "incomplete_stream" || (streaming && !text?.includes(raw + ")") && !text?.includes(raw + ">)")))
        return null;
      if (loc.kind === "external_url") return loc;
      const ref = recordedAsset(input);
      if (ref) return { kind: "resolved", ref, mime: ref.mime };
      if (input.recordedOnly) return { kind: "error", reason: "resource_missing" };
      const path = localPath(loc, input.workspacePath);
      const forwardTilde =
        loc.kind === "host_path_candidate" &&
        !path &&
        loc.path.startsWith("~/") &&
        !loc.path.split("/").includes("..") &&
        !input.assetWorkspaceId;
      if (loc.kind === "host_path_candidate" && !path && !forwardTilde)
        return { kind: "error", reason: "outside_scope" };
      const target =
        path && input.assetWorkspaceId
          ? workspaceAssetUri(input.assetWorkspaceId, path)
          : path && loc.kind === "host_path_candidate"
            ? path.split("/").map(encodeURIComponent).join("/")
            : raw;
      if (loc.kind === "invalid" || loc.kind === "anchor") return { kind: "error", reason: "outside_scope" };
      const id = JSON.stringify([threadId, turnId]);
      const key = JSON.stringify([id, target]);
      const cached = cache.get(key);
      if (cached?.kind === "resolved" && (!cached.grant || cached.grant.expiresAt > Date.now() + 1000)) {
        cache.delete(key);
        cache.set(key, cached);
        return cached;
      }
      return new Promise((resolve) => {
        let batch = batches.get(id);
        if (!batch) {
          const created: Batch = { threadId, turnId, entries: new Map() };
          batch = created;
          batches.set(id, created);
          setTimeout(() => flush(id, created), streaming ? delay : 0);
        }
        const group = batch.entries.get(target) ?? [];
        group.push(resolve);
        batch.entries.set(target, group);
      });
    },
  };
}
