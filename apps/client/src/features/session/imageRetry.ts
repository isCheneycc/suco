import type { ContentTarget } from "@suco/protocol";

export interface ImageRequest {
  asset: string;
  endpoint: { port: number };
  attempt: number;
  live: ContentTarget["live"];
  filePath: string | undefined;
}

export type GrantedImage = ImageRequest & { valid: () => boolean; expiresAt: number };

export type CachedImageGrant = GrantedImage & { url: string };

/** Minimum remaining ticket lifetime (ms) required to reuse a cached grant across mounts (e.g. thumbnail -> preview). */
export const GRANT_REUSE_MARGIN_MS = 5_000;

function sameLive(a: ImageRequest["live"], b: ImageRequest["live"]) {
  if (!a || !b) return a === b;
  if (a.revision !== b.revision) return false;
  return "workspaceId" in a
    ? "workspaceId" in b && a.workspaceId === b.workspaceId
    : "threadId" in b && a.threadId === b.threadId;
}

/** Each welcome publishes a fresh endpoint object, even when the Host keeps its port. */
export function canKeepImage(previous: GrantedImage, next: ImageRequest, failure: string | null, now: number) {
  return (
    failure === null &&
    previous.valid() &&
    previous.expiresAt > now &&
    previous.endpoint === next.endpoint &&
    previous.asset === next.asset &&
    previous.attempt === next.attempt &&
    previous.filePath === next.filePath &&
    sameLive(previous.live, next.live)
  );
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
  clear(): void;
}

/** Bounded in-memory cache of recently granted image ticket URLs, invalidated on reconnect, expiry, or failure. */
export function createImageGrantCache(maxEntries = 128): ImageGrantCache {
  const entries = new Map<string, CachedImageGrant>();
  return {
    get(request, failureOf, now) {
      const entry = entries.get(request.asset);
      if (!entry) return null;
      if (!entry.valid() || entry.expiresAt <= now) {
        entries.delete(request.asset);
        return null;
      }
      if (!canReuseGrant(entry, request, failureOf(entry.url), now)) return null;
      return entry;
    },
    set(grant) {
      entries.delete(grant.asset);
      entries.set(grant.asset, grant);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    forget(asset, url) {
      const entry = entries.get(asset);
      if (entry?.url === url) entries.delete(asset);
    },
    clear() {
      entries.clear();
    },
  };
}

/** Drop just this load's error. An object URL belongs to a local draft, not to the Host ticket cache. */
export function clearImageFailure(failures: ReadonlyMap<string, string>, url: string | null) {
  if (url === null || !failures.has(url)) return failures;
  const next = new Map(failures);
  next.delete(url);
  return next;
}
