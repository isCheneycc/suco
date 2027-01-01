// Pure bounded thumbnail Blob URL cache, ref-counted display lease manager, authorization transition
// state machine, and bounded background work queue. Zero NSH imports so `node:test` verifies all
// eviction, in-use protection, auth revocation, rollback invalidation, and concurrency invariants directly.
import type { ResourceRef } from "@suco/protocol/client";
import { SUPPORTED_IMAGE_MIMES } from "@suco/shared";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";

export type ThumbnailTier = "compact" | "inline";

/** Maximum longest-side pixel dimensions for cached thumbnails (2x Retina for compact thumbs and 460pt inline images). */
export const THUMBNAIL_TIER_MAX_PX: Readonly<Record<ThumbnailTier, number>> = {
  compact: 560,
  inline: 960,
};

/** Maximum source image byte size eligible for thumbnail preparation (8 MiB); larger images display directly natively. */
export const THUMBNAIL_SOURCE_MAX_BYTES = 8 * 1024 * 1024;

/** Default bounded cache limits: covers 4–6 parallel sessions while capping retained Blob URL memory. */
export const THUMBNAIL_CACHE_MAX_ENTRIES = 64;
export const THUMBNAIL_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const THUMBNAIL_CACHE_MAX_ITEM_BYTES = 512 * 1024;

/** Image MIME types eligible for thumbnail caching. */
export const SUPPORTED_THUMBNAIL_MIMES: ReadonlySet<string> = SUPPORTED_IMAGE_MIMES;

export interface ThumbnailDescriptor {
  readonly envId: string;
  readonly assetKey: string;
  readonly version: string;
  readonly memberPath: string;
  readonly kind: ResourceRef["kind"];
  readonly mime: string;
  /** Exact source byte size when known for the selected member; `null` when `filePath` overrides an artifact entry. */
  readonly sourceBytes: number | null;
  readonly tier: ThumbnailTier;
  readonly maxPixelSize: number;
}

export interface ThumbnailSize {
  readonly width: number;
  readonly height: number;
}

export interface ThumbnailAuthIdentity {
  readonly environmentId: string;
  readonly hostInstanceId: string;
}

export interface ThumbnailAuthSnapshot {
  readonly phase: "starting" | "ready" | "reconnecting" | "maintenance" | "incompatible";
  readonly environmentId: string | null;
  readonly hostInstanceId: string | null;
  readonly hasReadPermission: boolean;
}

export interface ThumbnailAuthTransition {
  readonly action: "keep" | "clear";
  readonly canUseCache: boolean;
  readonly activeIdentity: ThumbnailAuthIdentity | null;
}

/**
 * Governs thumbnail cache retention across Host connection and authorization changes:
 * - Same authorized `(environmentId, hostInstanceId)` with read permission: keep cache and allow warming.
 * - Brief `starting` / `reconnecting` disconnect after an authorized session: preserve cached thumbnails
 *   for mounted leases. Wait for permission before issuing new leases or fetching more.
 * - Identity change (`environmentId` or `hostInstanceId`), permission loss, or `incompatible`: clear all
 *   cached entries and revoke every active Blob URL immediately.
 */
export function resolveThumbnailAuthTransition(
  prev: ThumbnailAuthIdentity | null,
  next: ThumbnailAuthSnapshot,
): ThumbnailAuthTransition {
  if (next.phase === "incompatible") {
    return {
      action: prev !== null ? "clear" : "keep",
      canUseCache: false,
      activeIdentity: null,
    };
  }

  if (next.phase === "ready") {
    if (!next.environmentId || !next.hostInstanceId || !next.hasReadPermission) {
      return {
        action: prev !== null ? "clear" : "keep",
        canUseCache: false,
        activeIdentity: null,
      };
    }
    const identityChanged =
      prev !== null && (prev.environmentId !== next.environmentId || prev.hostInstanceId !== next.hostInstanceId);
    return {
      action: identityChanged ? "clear" : "keep",
      canUseCache: true,
      activeIdentity: { environmentId: next.environmentId, hostInstanceId: next.hostInstanceId },
    };
  }

  // `starting`, `reconnecting`, or `maintenance`: preserve existing authorized cache during transient reconnects.
  return {
    action: "keep",
    canUseCache: false,
    activeIdentity: prev,
  };
}

/** Unambiguous composite key scoped to connection identity, resource identity/version/member, and size tier. */
export function thumbnailCacheKey(
  identity: ThumbnailAuthIdentity,
  descriptor: Pick<ThumbnailDescriptor, "envId" | "assetKey" | "version" | "memberPath" | "tier">,
): string {
  return JSON.stringify([
    identity.environmentId,
    identity.hostInstanceId,
    descriptor.envId,
    descriptor.assetKey,
    descriptor.version,
    descriptor.memberPath,
    descriptor.tier,
  ]);
}

export interface ThumbnailUrlFactory {
  create(bytes: Uint8Array, mime: string): string;
  revoke(url: string): void;
}

export interface ThumbnailLease {
  readonly key: string;
  readonly assetKey: string;
  readonly url: string;
  readonly tier: ThumbnailTier;
  readonly naturalSize: ThumbnailSize;
  readonly thumbSize: ThumbnailSize;
  readonly bytes: number;
  readonly mime: string;
  readonly scaled: boolean;
  readonly animated: boolean;
  readonly epoch: number;
  release(): void;
}

export interface ThumbnailPutInput {
  readonly identity: ThumbnailAuthIdentity;
  readonly descriptor: ThumbnailDescriptor;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly naturalSize: ThumbnailSize;
  readonly thumbSize: ThumbnailSize;
  readonly scaled: boolean;
  readonly animated: boolean;
  readonly threadId?: string;
  readonly expectedEpoch: number;
  readonly expectedWarmGeneration?: number;
}

export interface ThumbnailCacheStoreOptions {
  readonly urlFactory: ThumbnailUrlFactory;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxItemBytes?: number;
  readonly onInvalidate?: (epoch: number) => void;
}

export interface ThumbnailCacheStats {
  readonly cachedEntries: number;
  readonly cachedBytes: number;
  readonly detachedLiveUrls: number;
  readonly activeLeasedUrls: number;
  readonly totalLiveUrls: number;
}

export interface ThumbnailCacheStore {
  epoch(): number;
  warmGeneration(): number;
  has(identity: ThumbnailAuthIdentity, descriptor: ThumbnailDescriptor): boolean;
  acquire(identity: ThumbnailAuthIdentity, descriptor: ThumbnailDescriptor, threadId?: string): ThumbnailLease | null;
  put(input: ThumbnailPutInput): boolean;
  markDecodeFailed(key: string, url: string, expectedEpoch: number): void;
  invalidateAsset(assetKey: string): number;
  invalidateThread(threadId: string): number;
  invalidateMissingThreads(liveThreadIds: ReadonlySet<string>): number;
  trim(level: MemoryPressureLevel): number;
  clear(): void;
  estimatedBytes(): number;
  stats(): ThumbnailCacheStats;
}

interface CacheEntry {
  readonly key: string;
  readonly assetKey: string;
  readonly kind: ResourceRef["kind"];
  readonly tier: ThumbnailTier;
  readonly url: string;
  readonly bytes: number;
  readonly mime: string;
  readonly naturalSize: ThumbnailSize;
  readonly thumbSize: ThumbnailSize;
  readonly scaled: boolean;
  readonly animated: boolean;
  readonly epoch: number;
  readonly threads: Set<string>;
  refs: number;
  detached: boolean;
  revoked: boolean;
}

function isPositiveSize(size: ThumbnailSize): boolean {
  return Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0;
}

export function createThumbnailCacheStore(options: ThumbnailCacheStoreOptions): ThumbnailCacheStore {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? THUMBNAIL_CACHE_MAX_ENTRIES));
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? THUMBNAIL_CACHE_MAX_BYTES));
  const maxItemBytes = Math.max(
    1,
    Math.min(maxBytes, Math.floor(options.maxItemBytes ?? THUMBNAIL_CACHE_MAX_ITEM_BYTES)),
  );

  // Ordered oldest -> newest for O(1) LRU touches and eviction.
  const entries = new Map<string, CacheEntry>();
  // Entries removed from LRU (via invalidation/failure/replacement) that still have mounted consumers (`refs > 0`).
  const detachedLive = new Set<CacheEntry>();
  // Rollback, reset and deletion are uncommon. Fence pending preparations with one
  // counter instead of remembering every removed thread for the life of the app.
  let warmGeneration = 0;
  let entryBudget = maxEntries;
  let byteBudget = maxBytes;

  let currentEpoch = 0;
  let cachedBytes = 0;
  let detachedBytes = 0;

  function safeRevoke(entry: CacheEntry): void {
    if (entry.revoked) return;
    entry.revoked = true;
    try {
      options.urlFactory.revoke(entry.url);
    } catch {
      // Best-effort revocation.
    }
  }

  function detachEntry(entry: CacheEntry, revokeImmediately: boolean): void {
    if (!entry.detached) {
      entry.detached = true;
      if (entries.get(entry.key) === entry) {
        entries.delete(entry.key);
        cachedBytes = Math.max(0, cachedBytes - entry.bytes);
      }
    }
    if (revokeImmediately || entry.refs <= 0) {
      if (detachedLive.delete(entry)) {
        detachedBytes = Math.max(0, detachedBytes - entry.bytes);
      }
      entry.refs = 0;
      safeRevoke(entry);
    } else if (!detachedLive.has(entry)) {
      detachedLive.add(entry);
      detachedBytes += entry.bytes;
    }
  }

  function evictIdle(): number {
    let evicted = 0;
    for (const entry of entries.values()) {
      if (entries.size + detachedLive.size <= entryBudget && cachedBytes + detachedBytes <= byteBudget) break;
      if (entry.refs > 0) continue;
      detachEntry(entry, true);
      evicted++;
    }
    return evicted;
  }

  function touch(entry: CacheEntry): void {
    if (entry.detached || entries.get(entry.key) !== entry) return;
    entries.delete(entry.key);
    entries.set(entry.key, entry);
  }

  function findReusableEntry(identity: ThumbnailAuthIdentity, descriptor: ThumbnailDescriptor): CacheEntry | null {
    if (descriptor.envId !== identity.environmentId) return null;
    const exactKey = thumbnailCacheKey(identity, descriptor);
    const exact = entries.get(exactKey);
    if (exact && !exact.detached && !exact.revoked) return exact;

    if (descriptor.tier === "compact") {
      // A crisp `inline` (960px) thumbnail satisfies a `compact` (560px) slot without duplicating Blob memory.
      const inlineKey = thumbnailCacheKey(identity, { ...descriptor, tier: "inline" });
      const inlineEntry = entries.get(inlineKey);
      if (inlineEntry && !inlineEntry.detached && !inlineEntry.revoked) return inlineEntry;
    } else {
      // An unscaled `compact` entry (original already <= 560px) is full resolution and also satisfies `inline`.
      const compactKey = thumbnailCacheKey(identity, { ...descriptor, tier: "compact" });
      const compactEntry = entries.get(compactKey);
      if (compactEntry && !compactEntry.detached && !compactEntry.revoked && !compactEntry.scaled) {
        return compactEntry;
      }
    }
    return null;
  }

  function has(identity: ThumbnailAuthIdentity, descriptor: ThumbnailDescriptor): boolean {
    return findReusableEntry(identity, descriptor) !== null;
  }

  function acquire(
    identity: ThumbnailAuthIdentity,
    descriptor: ThumbnailDescriptor,
    threadId?: string,
  ): ThumbnailLease | null {
    const entry = findReusableEntry(identity, descriptor);
    if (!entry) return null;
    touch(entry);
    entry.refs += 1;
    if (threadId) entry.threads.add(threadId);

    let released = false;
    return {
      key: entry.key,
      assetKey: entry.assetKey,
      url: entry.url,
      tier: entry.tier,
      naturalSize: entry.naturalSize,
      thumbSize: entry.thumbSize,
      bytes: entry.bytes,
      mime: entry.mime,
      scaled: entry.scaled,
      animated: entry.animated,
      epoch: entry.epoch,
      release() {
        if (released) return;
        released = true;
        if (entry.revoked) return;
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs > 0) return;
        if (entry.detached) {
          if (detachedLive.delete(entry)) {
            detachedBytes = Math.max(0, detachedBytes - entry.bytes);
          }
          safeRevoke(entry);
          return;
        }
        // Re-check cache budget now that this entry is idle (it may have been pinned while over budget).
        evictIdle();
      },
    };
  }

  function put(input: ThumbnailPutInput): boolean {
    if (input.expectedEpoch !== currentEpoch) return false;
    if (input.descriptor.envId !== input.identity.environmentId) return false;
    if (input.expectedWarmGeneration !== undefined && input.expectedWarmGeneration !== warmGeneration) return false;
    const byteLength = input.bytes.byteLength;
    if (byteLength <= 0 || byteLength > maxItemBytes || byteLength > byteBudget) return false;
    if (!isPositiveSize(input.naturalSize) || !isPositiveSize(input.thumbSize)) return false;

    const key = thumbnailCacheKey(input.identity, input.descriptor);
    const existing = entries.get(key);
    if (existing && !existing.detached && !existing.revoked) {
      if (input.threadId) existing.threads.add(input.threadId);
      touch(existing);
      return true;
    }

    let url: string;
    try {
      url = options.urlFactory.create(input.bytes, input.mime);
    } catch {
      return false;
    }

    const entry: CacheEntry = {
      key,
      assetKey: input.descriptor.assetKey,
      kind: input.descriptor.kind,
      tier: input.descriptor.tier,
      url,
      bytes: byteLength,
      mime: input.mime,
      naturalSize: { width: input.naturalSize.width, height: input.naturalSize.height },
      thumbSize: { width: input.thumbSize.width, height: input.thumbSize.height },
      scaled: input.scaled,
      animated: input.animated,
      epoch: currentEpoch,
      threads: new Set(input.threadId ? [input.threadId] : []),
      refs: 0,
      detached: false,
      revoked: false,
    };

    if (existing) {
      detachEntry(existing, false);
    }

    entries.set(key, entry);
    cachedBytes += byteLength;
    evictIdle();

    return !entry.detached && !entry.revoked;
  }

  function markDecodeFailed(key: string, url: string, expectedEpoch: number): void {
    if (expectedEpoch !== currentEpoch) return;
    const entry = entries.get(key);
    if (entry && entry.url === url) {
      detachEntry(entry, false);
    }
  }

  function invalidateAsset(assetKey: string): number {
    warmGeneration++;
    let removed = 0;
    for (const entry of entries.values()) {
      if (entry.assetKey !== assetKey) continue;
      detachEntry(entry, false);
      removed += 1;
    }
    return removed;
  }

  function invalidateThread(threadId: string): number {
    warmGeneration++;
    let removed = 0;
    for (const entry of entries.values()) {
      const affectsEntry =
        entry.threads.has(threadId) || (entry.kind === "artifact_revision" && entry.threads.size === 0);
      if (!affectsEntry) continue;
      detachEntry(entry, false);
      removed += 1;
    }
    return removed;
  }

  function invalidateMissingThreads(liveThreadIds: ReadonlySet<string>): number {
    let removed = 0;
    for (const entry of entries.values()) {
      if (entry.threads.size === 0) continue;
      let hasLiveThread = false;
      for (const id of entry.threads) {
        if (liveThreadIds.has(id)) {
          hasLiveThread = true;
          break;
        }
      }
      if (!hasLiveThread) {
        detachEntry(entry, false);
        removed += 1;
      }
    }
    warmGeneration++;
    return removed;
  }

  function trim(level: MemoryPressureLevel): number {
    // Keep a small recent set even under sustained pressure. Clearing it on every
    // spike would make the next session switch decode full-size images again.
    const scale = level === "critical" ? 0.25 : level === "high" ? 0.5 : 1;
    entryBudget = Math.max(1, Math.floor(maxEntries * scale));
    byteBudget = Math.max(1, Math.floor(maxBytes * scale));
    return evictIdle();
  }

  function clear(): void {
    currentEpoch += 1;
    warmGeneration++;
    const allLive = [...entries.values(), ...detachedLive];
    entries.clear();
    detachedLive.clear();
    cachedBytes = 0;
    detachedBytes = 0;
    for (const entry of allLive) {
      entry.detached = true;
      entry.refs = 0;
      safeRevoke(entry);
    }
    options.onInvalidate?.(currentEpoch);
  }

  function estimatedBytes(): number {
    return cachedBytes + detachedBytes;
  }

  function stats(): ThumbnailCacheStats {
    let activeLeasedUrls = detachedLive.size;
    for (const entry of entries.values()) {
      if (entry.refs > 0) activeLeasedUrls += 1;
    }
    return {
      cachedEntries: entries.size,
      cachedBytes,
      detachedLiveUrls: detachedLive.size,
      activeLeasedUrls,
      totalLiveUrls: entries.size + detachedLive.size,
    };
  }

  return {
    epoch: () => currentEpoch,
    warmGeneration: () => warmGeneration,
    has,
    acquire,
    put,
    markDecodeFailed,
    invalidateAsset,
    invalidateThread,
    invalidateMissingThreads,
    trim,
    clear,
    estimatedBytes,
    stats,
  };
}

export interface BoundedWorkQueue {
  enqueue(key: string, task: () => Promise<void>): boolean;
  clear(): void;
  stats(): { readonly running: number; readonly queued: number };
}

/**
 * Deduplicating bounded-concurrency background queue. Drops the oldest queued item when flooded
 * (e.g. rapid scrolling past dozens of images) so the most recently viewed images warm first.
 */
export function createBoundedWorkQueue(
  options: { readonly maxConcurrent?: number; readonly maxQueued?: number } = {},
): BoundedWorkQueue {
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? 2));
  const maxQueued = Math.max(1, Math.floor(options.maxQueued ?? 16));
  const runningKeys = new Set<string>();
  const queued = new Map<string, () => Promise<void>>();

  function pump(): void {
    while (runningKeys.size < maxConcurrent && queued.size > 0) {
      // Pop newest (LIFO) or oldest? Pop newest so the currently visible viewport warms ahead of scrolled-past rows.
      const keys = [...queued.keys()];
      const nextKey = keys[keys.length - 1]!;
      const task = queued.get(nextKey)!;
      queued.delete(nextKey);
      runningKeys.add(nextKey);
      void Promise.resolve()
        .then(task)
        .catch(() => {})
        .finally(() => {
          runningKeys.delete(nextKey);
          pump();
        });
    }
  }

  return {
    enqueue(key, task) {
      if (runningKeys.has(key)) return false;
      if (queued.has(key)) {
        // Refresh recency to the newest end without duplicating.
        queued.delete(key);
        queued.set(key, task);
        return false;
      }
      queued.set(key, task);
      while (queued.size > maxQueued) {
        const oldest = queued.keys().next().value;
        if (oldest === undefined) break;
        queued.delete(oldest);
      }
      pump();
      return true;
    },
    clear() {
      queued.clear();
    },
    stats() {
      return { running: runningKeys.size, queued: queued.size };
    },
  };
}
