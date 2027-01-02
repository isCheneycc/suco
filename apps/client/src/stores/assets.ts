import {
  isImmutableAssetLocator,
  ResourcePath,
  resourceVersion,
  workspaceAssetUri,
  type AssetLocator,
  type FailedAssetBinding,
  formatAssetUri,
  type InlineAssetBinding,
  parseAssetLocator,
  type ResolvedAssetItem,
  type ResourceRef,
  type RpcParams,
} from "@suco/protocol/client";
import { isSupportedImageMime } from "@suco/shared";

/** Whether a bound resource is an immutable, supported image that can be rendered or grouped without dynamic lookup. */
export function isKnownBoundImage(ref: ResourceRef): boolean {
  return isSupportedImageMime(ref.mime) && Boolean(resourceVersion(ref));
}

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
  inlineAssets?: readonly InlineAssetBinding[];
  failedAssets?: readonly FailedAssetBinding[];
  assetBindingTruncated?: boolean;
}
export interface ClientAssetPort {
  resolve(input: AssetRequest): Promise<ResolvedAssetItem | null>;
  /** Synchronously reads a previously cached resolution without issuing any RPC (used for streaming gallery peeks). */
  peek(input: AssetRequest): ResolvedAssetItem | null;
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
export function recordedAsset({
  raw,
  resources,
  assetTargets,
  inlineAssets,
  assetWorkspaceId,
  workspacePath,
}: AssetRequest) {
  const inline = inlineAssets?.find((binding) => binding.target === raw)?.ref;
  if (inline) return inline;
  const index = assetTargets?.indexOf(raw) ?? -1;
  const exact = (index >= 0 ? resources?.[index] : undefined) ?? resources?.find((ref) => formatAssetUri(ref) === raw);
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

export function findFailedAssetReason(
  failedAssets: readonly FailedAssetBinding[] | undefined,
  raw: string,
): FailedAssetBinding["reason"] | null {
  return failedAssets?.find((entry) => entry.target === raw)?.reason ?? null;
}

/**
 * Synchronous prefix of asset resolution shared by `createClientAssets().resolve()` and `MarkdownAsset`:
 * handles incomplete streaming targets, external URLs, recorded snapshot bindings, persisted binding errors,
 * invalid locators, and closed binding rejection for unbound immutable locators on persisted messages (R2-M4).
 * Returns `null` when dynamic lookup (or streaming wait) is required.
 */
export function resolveAssetSync(
  input: AssetRequest,
  locator: AssetLocator = parseAssetLocator(input.raw, { streaming: input.streaming }),
): ResolvedAssetItem | null {
  const { raw, streaming } = input;
  // NSH supplies a complete link/image node, including titled and reference
  // links whose destination is not followed immediately by a closing parenthesis.
  if (locator.kind === "incomplete_stream") return null;
  if (locator.kind === "external_url") return locator;
  const ref = recordedAsset(input);
  if (ref) return { kind: "resolved", ref, mime: ref.mime };
  if (!streaming && (locator.kind === "suco_ref" || raw.startsWith("suco://"))) {
    const failedReason = findFailedAssetReason(input.failedAssets, raw);
    if (failedReason) return { kind: "error", reason: failedReason };
  }
  if (locator.kind === "invalid") {
    return { kind: "error", reason: raw.startsWith("suco://") ? "invalid_reference" : "outside_scope" };
  }
  // Persisted messages enforce closed binding for ALL immutable resource locators (`suco_ref`, `suco_artifact`,
  // `suco_input`, and `suco_workspace` with `digest`): never issue dynamic RPC lookups when unbound after
  // persistence, preventing post-hoc authorization resurrection even past binding truncation (R2-M4).
  // Live workspace paths without `digest` retain dynamic resolution.
  if (!streaming && isImmutableAssetLocator(locator)) {
    return { kind: "error", reason: input.assetBindingTruncated ? "binding_truncated" : "invalid_reference" };
  }
  return null;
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

function assetLookupKey(input: AssetRequest, loc: AssetLocator): { id: string; target: string; key: string } | null {
  const path = localPath(loc, input.workspacePath);
  const forwardTilde =
    loc.kind === "host_path_candidate" &&
    !path &&
    loc.path.startsWith("~/") &&
    !loc.path.split("/").includes("..") &&
    !input.assetWorkspaceId;
  if (loc.kind === "host_path_candidate" && !path && !forwardTilde) return null;
  const target =
    path && input.assetWorkspaceId
      ? workspaceAssetUri(input.assetWorkspaceId, path)
      : path && loc.kind === "host_path_candidate"
        ? path.split("/").map(encodeURIComponent).join("/")
        : input.raw;
  const id = JSON.stringify([input.threadId, input.turnId, input.accessVersion]);
  return { id, target, key: JSON.stringify([id, target]) };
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
    peek(input) {
      const loc = parseAssetLocator(input.raw, { streaming: input.streaming });
      if (loc.kind === "incomplete_stream") return null;
      const sync = resolveAssetSync(input, loc);
      if (sync) return sync;
      if (input.recordedOnly || loc.kind === "anchor") return null;
      const lookup = assetLookupKey(input, loc);
      if (!lookup) return null;
      const cached = cache.get(lookup.key);
      if (cached?.kind !== "resolved") return null;
      if (!cached.grant || cached.grant.expiresAt > Date.now() + 1000) return cached;
      // Preserve immutable ref/mime identity for streaming gallery peeks even if a short-lived ticket expired.
      if (!cached.revision) {
        return {
          kind: "resolved",
          ref: cached.ref,
          mime: cached.mime,
          ...(cached.filePath ? { filePath: cached.filePath } : {}),
        };
      }
      return null;
    },
    async resolve(input) {
      const { raw, streaming, threadId, turnId } = input;
      const loc = parseAssetLocator(raw, { streaming });
      if (loc.kind === "incomplete_stream") return null;
      const sync = resolveAssetSync(input, loc);
      if (sync) return sync;
      if (input.recordedOnly) {
        if (raw.startsWith("suco://")) {
          return { kind: "error", reason: input.assetBindingTruncated ? "binding_truncated" : "invalid_reference" };
        }
        return { kind: "error", reason: "resource_missing" };
      }
      if (loc.kind === "anchor") return { kind: "error", reason: "outside_scope" };
      const lookup = assetLookupKey(input, loc);
      if (!lookup) return { kind: "error", reason: "outside_scope" };
      const { id, target, key } = lookup;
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
