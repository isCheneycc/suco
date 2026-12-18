import type { FileResolution } from "@suco/protocol";

export const RESOLVED_FILE_CACHE_TTL_MS = 2_000;
export const RESOLVED_FILE_CACHE_MAX_ENTRIES = 64;

interface CacheEntry {
  value: FileResolution;
  expiresAt: number;
}

export interface FileResolveCache {
  resolve(key: string, fetcher: () => Promise<FileResolution>, canCache: () => boolean): Promise<FileResolution>;
  clear(): void;
}

/**
 * Short-lived cache for `files.resolve` results.
 * Never caches `missing` or `ambiguous` so newly created or disambiguated files in non-git,
 * scratch, or background child workspaces are immediately visible on the next click.
 */
export function createFileResolveCache(
  options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
): FileResolveCache {
  const ttlMs = options.ttlMs ?? RESOLVED_FILE_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? RESOLVED_FILE_CACHE_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<FileResolution>>();

  return {
    resolve(key, fetcher, canCache) {
      if (canCache()) {
        const cached = cache.get(key);
        if (cached) {
          if (now() < cached.expiresAt) {
            cache.delete(key);
            cache.set(key, cached);
            return Promise.resolve(cached.value);
          }
          cache.delete(key);
        }
        const pending = inFlight.get(key);
        if (pending) return pending;
      }
      const req = fetcher().then((result) => {
        if (canCache() && (result.status === "resolved" || result.status === "outside_workspace")) {
          cache.delete(key);
          cache.set(key, { value: result, expiresAt: now() + ttlMs });
          if (cache.size > maxEntries) cache.delete(cache.keys().next().value!);
        }
        return result;
      });
      if (canCache()) {
        inFlight.set(key, req);
        const clearPending = () => {
          if (inFlight.get(key) === req) inFlight.delete(key);
        };
        void req.then(clearPending, clearPending);
      }
      return req;
    },
    clear() {
      cache.clear();
      inFlight.clear();
    },
  };
}

export interface RequestGuardToken<Owner> {
  isCurrent(currentOwner: Owner, currentIdentity: object | undefined): boolean;
}

export interface LatestRequestGuard<Owner> {
  begin(owner: Owner, identity: object | undefined, valid: () => boolean): RequestGuardToken<Owner>;
  invalidate(): void;
}

/** Rejects stale async UI completions after a conversation switch, newer request, or session change. */
export function createLatestRequestGuard<Owner>(): LatestRequestGuard<Owner> {
  let latestSeq = 0;
  return {
    begin(owner, identity, valid) {
      const seq = ++latestSeq;
      return {
        isCurrent(currentOwner, currentIdentity) {
          return valid() && seq === latestSeq && owner === currentOwner && identity === currentIdentity;
        },
      };
    },
    invalidate() {
      latestSeq++;
    },
  };
}
