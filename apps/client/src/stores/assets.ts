import {
  ResourcePath,
  workspaceAssetUri,
  type AssetLocator,
  formatAssetUri,
  parseAssetLocator,
  type ResolvedAssetItem,
  type ResourceRef,
  type RpcParams,
} from "@suco/protocol/client";

export interface AssetRequest {
  threadId: string;
  workspacePath?: string | null;
  recordedOnly?: boolean;
  assetWorkspaceId?: string;
  turnId?: string;
  raw: string;
  streaming?: boolean;
  /** Local authorization generation. Separate batches as well as cache hits across a rollback. */
  accessVersion?: number;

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
  timer: ReturnType<typeof setTimeout>;
  entries: Map<string, ((result: ResolvedAssetItem | null) => void)[]>;
};

export const DEFAULT_ASSET_RETRY_DELAYS_MS = [300, 900] as const;

const NON_RETRYABLE_RPC_CODES = new Set([
  "forbidden",
  "command_rejected",
  "invalid_params",
  "protocol_mismatch",
  "method_not_found",
  "frame_too_large",
]);

/**
 * Classifies a rejected `assets.resolve` RPC error according to Suco's wire protocol (`RequestError`):
 * - `forbidden` -> permanent `outside_scope` (never retried)
 * - deterministic protocol/domain rejections (`command_rejected`, `invalid_params`, `protocol_mismatch`,
 *   `method_not_found`, `frame_too_large`) -> permanent `resource_io_error` (never retried)
 * - transient transport/runtime failures (`connection_lost`, `timeout`, `internal`, unknown) -> retryable `resource_io_error`
 */
export function classifyAssetRpcError(error: unknown): {
  reason: "outside_scope" | "resource_io_error";
  retryable: boolean;
} {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === "forbidden") return { reason: "outside_scope", retryable: false };
  if (typeof code === "string" && NON_RETRYABLE_RPC_CODES.has(code)) {
    return { reason: "resource_io_error", retryable: false };
  }
  return { reason: "resource_io_error", retryable: true };
}

export function createClientAssets(
  request: (p: RpcParams<"assets.resolve">) => Promise<ResolvedAssetItem[]>,
  delay = 180,
  retryDelays: readonly number[] = DEFAULT_ASSET_RETRY_DELAYS_MS,
): ClientAssetPort {
  const cache = new Map<string, ResolvedAssetItem>();
  const batches = new Map<string, Batch>();
  const pendingRetries = new Map<ReturnType<typeof setTimeout>, ((result: ResolvedAssetItem | null) => void)[]>();
  const latestSeq = new Map<string, number>();
  let seqCounter = 0;
  let generation = 0;

  function dispatchTargets(
    id: string,
    threadId: string,
    turnId: string | undefined,
    entries: Map<string, { waiters: ((result: ResolvedAssetItem | null) => void)[]; seq: number }>,
    epoch: number,
    attempt: number,
  ) {
    const keys = [...entries.keys()];
    for (let i = 0; i < keys.length; i += 32) {
      const targets = keys.slice(i, i + 32);
      const finish = (results: ResolvedAssetItem[], allowRetry = true) => {
        const retryEntries = new Map<
          string,
          { waiters: ((result: ResolvedAssetItem | null) => void)[]; seq: number }
        >();
        targets.forEach((raw, index) => {
          const result = results[index] ?? ({ kind: "error", reason: "resource_io_error" } as const);
          const entry = entries.get(raw)!;
          if (epoch !== generation) {
            for (const resolve of entry.waiters) resolve(null);
            return;
          }
          if (
            allowRetry &&
            result.kind === "error" &&
            result.reason === "resource_io_error" &&
            attempt < retryDelays.length
          ) {
            retryEntries.set(raw, entry);
            return;
          }
          const cacheKey = JSON.stringify([id, raw]);
          // Guard against stale in-flight requests / slow retries overwriting a newer result for the same target.
          if (
            result.kind === "resolved" &&
            (!result.revision || result.grant) &&
            latestSeq.get(cacheKey) === entry.seq
          ) {
            cache.set(cacheKey, result);
            if (cache.size > 128) cache.delete(cache.keys().next().value!);
          }
          for (const resolve of entry.waiters) resolve(result);
        });
        if (retryEntries.size > 0 && epoch === generation) {
          const allWaiters = [...retryEntries.values()].flatMap((e) => e.waiters);
          const timer = setTimeout(() => {
            pendingRetries.delete(timer);
            if (epoch !== generation) {
              for (const resolve of allWaiters) resolve(null);
              return;
            }
            dispatchTargets(id, threadId, turnId, retryEntries, epoch, attempt + 1);
          }, retryDelays[attempt]!);
          pendingRetries.set(timer, allWaiters);
        }
      };
      void request({ threadId, turnId, targets, includeImageTicket: true }).then(
        (results) => finish(results, true),
        (error) => {
          console.warn("assets.resolve", error);
          const classified = classifyAssetRpcError(error);
          finish(
            targets.map(() => ({ kind: "error" as const, reason: classified.reason })),
            classified.retryable,
          );
        },
      );
    }
  }

  function flush(id: string, batch: Batch) {
    if (batches.get(id) !== batch) return;
    batches.delete(id);
    const seqEntries = new Map<string, { waiters: ((result: ResolvedAssetItem | null) => void)[]; seq: number }>();
    for (const [raw, waiters] of batch.entries) {
      const cacheKey = JSON.stringify([id, raw]);
      const seq = ++seqCounter;
      latestSeq.set(cacheKey, seq);
      if (latestSeq.size > 256) latestSeq.delete(latestSeq.keys().next().value!);
      seqEntries.set(raw, { waiters, seq });
    }
    dispatchTargets(id, batch.threadId, batch.turnId, seqEntries, generation, 0);
  }
  return {
    clear() {
      generation++;
      cache.clear();
      latestSeq.clear();
      for (const batch of batches.values()) {
        clearTimeout(batch.timer);
        for (const group of batch.entries.values()) for (const done of group) done(null);
      }
      batches.clear();
      for (const [timer, waiters] of pendingRetries) {
        clearTimeout(timer);
        for (const done of waiters) done(null);
      }
      pendingRetries.clear();
    },
    async resolve(input) {
      const { raw, streaming, threadId, turnId } = input;
      const loc = parseAssetLocator(raw, { streaming });
      // NSH supplies a complete link/image node, including titled and reference
      // links whose destination is not followed immediately by a closing parenthesis.
      if (loc.kind === "incomplete_stream") return null;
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
      const id = JSON.stringify([threadId, turnId, input.accessVersion]);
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
          const entries = new Map<string, ((result: ResolvedAssetItem | null) => void)[]>();
          const created: Batch = {
            threadId,
            turnId,
            entries,
            timer: setTimeout(() => flush(id, created), streaming ? delay : 0),
          };
          batch = created;
          batches.set(id, created);
        }
        const group = batch.entries.get(target) ?? [];
        group.push(resolve);
        batch.entries.set(target, group);
      });
    },
  };
}
