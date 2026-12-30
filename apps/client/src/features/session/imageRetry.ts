import type { ContentTarget } from "@suco/protocol/client";
import { classifyAssetRpcError } from "../../stores/assets.ts";
import { touchMapLru } from "../../stores/boundedCache.ts";

export interface ImageRequest {
  asset: string;
  /** Immutable content version. Absent for an unpinned workspace path. */
  version?: string;
  endpoint: { port: number };
  attempt: number;
  live: ContentTarget["live"];
  filePath: string | undefined;
}

export type GrantedImage = ImageRequest & { valid: () => boolean; expiresAt: number };

export type CachedImageGrant = GrantedImage & { url: string };

/** Minimum remaining ticket lifetime (ms) required to reuse a cached grant across mounts (e.g. thumbnail -> preview). */
export const GRANT_REUSE_MARGIN_MS = 5_000;

/** Silent automatic retry backoff delays (ms) for transient inline image grant/load failures. */
export const IMAGE_AUTO_RETRY_DELAYS_MS = [300, 900] as const;

/** Returns the delay (ms) before the next silent retry attempt, or `null` when retries are exhausted or non-retryable. */
export function nextImageAutoRetryDelay(
  autoRetryAttempt: number,
  retryable: boolean,
  delays: readonly number[] = IMAGE_AUTO_RETRY_DELAYS_MS,
): number | null {
  if (!retryable || autoRetryAttempt < 0 || autoRetryAttempt >= delays.length) return null;
  return delays[autoRetryAttempt] ?? null;
}

/** Whether a failed `resources.grantRead` RPC error is transient and eligible for bounded silent retry. */
export function isRetryableImageGrantError(error: unknown): boolean {
  return classifyAssetRpcError(error).retryable;
}

/** Whether two image requests refer to the exact same asset, endpoint, retry attempt, member path, and live revision. */
export function sameImageRequestIdentity(a: ImageRequest, b: ImageRequest): boolean {
  return (
    a.endpoint === b.endpoint &&
    a.asset === b.asset &&
    a.version === b.version &&
    a.attempt === b.attempt &&
    a.filePath === b.filePath &&
    sameLive(a.live, b.live)
  );
}

function sameLive(a: ImageRequest["live"], b: ImageRequest["live"]) {
  if (!a || !b) return a === b;
  if (a.revision !== b.revision) return false;
  return "workspaceId" in a
    ? "workspaceId" in b && a.workspaceId === b.workspaceId
    : "threadId" in b && a.threadId === b.threadId;
}

/** Each welcome publishes a fresh endpoint object, even when the Host keeps its port. */
export function canKeepImage(
  previous: GrantedImage,
  next: ImageRequest,
  failure: string | null,
  now: number,
  displayed?: GrantedImage,
) {
  if (failure !== null || !previous.valid() || !sameImageRequestIdentity(previous, next)) return false;
  // An expired ticket cannot authorize a read. Only the native view that finished
  // decoding this exact grant can keep showing an immutable snapshot.
  return previous.expiresAt > now || (previous === displayed && !!next.version && !next.live);
}

/**
 * Whether an unexpired grant (e.g. acquired by a thumbnail) may be reused by another mount (e.g. preview) so it avoids
 * an extra `resources.grantRead` RPC and hits NSH's in-memory L3 encoded-byte cache. Requires `minTtlMs` remaining
 * lifetime so a ticket about to expire is refreshed instead of risking a 401.
 */
export function canReuseGrant(
  previous: GrantedImage,
  next: ImageRequest,
  failure: string | null,
  now: number,
  minTtlMs: number = GRANT_REUSE_MARGIN_MS,
) {
  return canKeepImage(previous, next, failure, now + minTtlMs);
}

export interface ImageGrantCache {
  get(request: ImageRequest, failureOf: (url: string) => string | null, now: number): CachedImageGrant | null;
  set(grant: CachedImageGrant): void;
  forget(asset: string, url: string): void;
  /** Removes only device-invalidated or already-expired grants without evicting valid unexpired entries. */
  prune(now: number): number;
  size(): number;
  clear(): void;
}

function grantCacheKey(request: Pick<ImageRequest, "asset" | "filePath">): string {
  return request.filePath ? JSON.stringify([request.asset, request.filePath]) : request.asset;
}

/** Bounded in-memory cache of recently granted image ticket URLs, invalidated on reconnect, expiry, or failure. */
export function createImageGrantCache(maxEntries = 128): ImageGrantCache {
  const entries = new Map<string, CachedImageGrant>();
  return {
    get(request, failureOf, now) {
      const key = grantCacheKey(request);
      const entry = entries.get(key);
      if (!entry) return null;
      if (!entry.valid() || entry.expiresAt <= now) {
        entries.delete(key);
        return null;
      }
      if (!canReuseGrant(entry, request, failureOf(entry.url), now)) return null;
      touchMapLru(entries, key, entry, maxEntries);
      return entry;
    },
    set(grant) {
      touchMapLru(entries, grantCacheKey(grant), grant, maxEntries);
    },
    forget(asset, url) {
      for (const [key, entry] of entries) {
        if (entry.asset === asset && entry.url === url) entries.delete(key);
      }
    },
    prune(now) {
      let removed = 0;
      for (const [key, entry] of entries) {
        if (!entry.valid() || entry.expiresAt <= now) {
          entries.delete(key);
          removed++;
        }
      }
      return removed;
    },
    size() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
  };
}

/** A failed managed read is terminal for this instance and attempt. The shared
 * URL cache may evict its entry at any time; only a different request retries. */
export function imageFailureForRequest(
  failure: { request: ImageRequest; reason: string } | undefined,
  next: ImageRequest,
) {
  return failure && sameImageRequestIdentity(failure.request, next) ? failure.reason : null;
}

/** Drop just this load's error. An object URL belongs to a local draft, not to the Host ticket cache. */
export function clearImageFailure(failures: ReadonlyMap<string, string>, url: string | null) {
  if (url === null || !failures.has(url)) return failures;
  const next = new Map(failures);
  next.delete(url);
  return next;
}
