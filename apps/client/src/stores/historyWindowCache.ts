// Two-zone history window cache (Anchor Zone + Browse Zone), remembered reading ordinals, and single-slot anchor prefetcher.
// Pure TS (zero NSH imports) so `node:test` verifies scan-resistance, byte budgets, rollback/delete invalidation,
// pressure shrinking, and hover-prefetch promotion directly.
import type { OrchestrationEvent, UnknownEvent } from "@suco/protocol/client";
import {
  HISTORY_ANCHOR_MAX_SESSIONS,
  HISTORY_ANCHOR_ZONE_MAX_BYTES,
  HISTORY_BROWSE_ZONE_MAX_BYTES,
  HISTORY_BROWSE_ZONE_MAX_ENTRIES,
  HISTORY_BROWSE_ZONE_MAX_ITEM_BYTES,
  HISTORY_REMEMBERED_ORDINAL_MAX,
  touchMapLru,
} from "./boundedCache.ts";
import { applyConversationEvent, eventThreadId, type ConversationState } from "./conversation.ts";
import { estimateConversationBytes } from "./conversationBudget.ts";
import {
  type AnchorSliceLimits,
  anchorSliceLimitsForPressure,
  type HistoryWindowCachePort,
  type HistoryWindowPane,
  isLegacyHistoryPage,
  type JoinedAnchorPrefetch,
  normalizeOrdinal,
  sliceAnchorWindow,
  stateFromAroundPage,
  type ThreadHistoryPage,
  windowContainsOrdinal,
} from "./historyWindow.ts";
import { compactHistoryWork } from "./historyWorkRuns.ts";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";

export interface HistoryWindowCacheOptions {
  readonly maxAnchorSessions?: number;
  readonly maxAnchorBytes?: number;
  readonly maxBrowseEntries?: number;
  readonly maxBrowseBytes?: number;
  readonly maxBrowseItemBytes?: number;
  readonly maxRememberedOrdinals?: number;
}

interface AnchorEntry {
  readonly pane: HistoryWindowPane;
  readonly threadId: string;
  readonly anchorOrdinal: number;
  state: ConversationState;
  bytes: number;
}

interface BrowseEntry {
  readonly threadId: string;
  state: ConversationState;
  bytes: number;
}

const paneKey = (pane: HistoryWindowPane, threadId: string): string => `${pane}:${threadId}`;
const otherPane = (pane: HistoryWindowPane): HistoryWindowPane => (pane === "main" ? "side" : "main");

function zoneLimitsForPressure(
  base: {
    maxAnchorSessions: number;
    maxAnchorBytes: number;
    maxBrowseEntries: number;
    maxBrowseBytes: number;
    maxBrowseItemBytes: number;
  },
  level: MemoryPressureLevel,
) {
  switch (level) {
    case "normal":
      return base;
    case "high":
      return {
        maxAnchorSessions: base.maxAnchorSessions,
        maxAnchorBytes: Math.floor(base.maxAnchorBytes / 2),
        maxBrowseEntries: Math.min(2, base.maxBrowseEntries),
        maxBrowseBytes: Math.floor(base.maxBrowseBytes / 4),
        maxBrowseItemBytes: Math.floor(base.maxBrowseItemBytes / 2),
      };
    case "critical":
      return {
        maxAnchorSessions: base.maxAnchorSessions,
        maxAnchorBytes: Math.floor(base.maxAnchorBytes / 4),
        maxBrowseEntries: 0,
        maxBrowseBytes: 0,
        maxBrowseItemBytes: 0,
      };
  }
}

/**
 * Scan-resistant two-zone window cache:
 * - **Anchor Zone**: protects lightweight docking windows for the ~6 most recently visited sessions so switching back
 *   restores reading context immediately without re-fetching or forcing manual "load more".
 * - **Browse Zone**: holds speculative hover prefetches and transient browse windows under an independent byte cap
 *   so deep scrolling or hover sweeps can never evict the Anchor Zone.
 * - **Remembered Ordinals**: lightweight per-`(pane, threadId)` reading-position map retained even after payload eviction
 *   so hover prefetch can warm the right historical anchor.
 */
export class HistoryWindowCache implements HistoryWindowCachePort {
  readonly #base: {
    maxAnchorSessions: number;
    maxAnchorBytes: number;
    maxBrowseEntries: number;
    maxBrowseBytes: number;
    maxBrowseItemBytes: number;
  };
  readonly #maxRemembered: number;
  readonly #anchors = new Map<string, AnchorEntry>();
  readonly #browse = new Map<string, BrowseEntry>();
  readonly #remembered = new Map<string, number>();
  #anchorBytes = 0;
  #browseBytes = 0;

  constructor(options: HistoryWindowCacheOptions = {}) {
    this.#base = {
      maxAnchorSessions: Math.max(1, Math.floor(options.maxAnchorSessions ?? HISTORY_ANCHOR_MAX_SESSIONS)),
      maxAnchorBytes: Math.max(64 * 1024, Math.floor(options.maxAnchorBytes ?? HISTORY_ANCHOR_ZONE_MAX_BYTES)),
      maxBrowseEntries: Math.max(0, Math.floor(options.maxBrowseEntries ?? HISTORY_BROWSE_ZONE_MAX_ENTRIES)),
      maxBrowseBytes: Math.max(0, Math.floor(options.maxBrowseBytes ?? HISTORY_BROWSE_ZONE_MAX_BYTES)),
      maxBrowseItemBytes: Math.max(0, Math.floor(options.maxBrowseItemBytes ?? HISTORY_BROWSE_ZONE_MAX_ITEM_BYTES)),
    };
    this.#maxRemembered = Math.max(1, Math.floor(options.maxRememberedOrdinals ?? HISTORY_REMEMBERED_ORDINAL_MAX));
  }

  get anchorCount(): number {
    return this.#anchors.size;
  }

  get browseCount(): number {
    return this.#browse.size;
  }

  get anchorBytes(): number {
    return this.#anchorBytes;
  }

  get browseBytes(): number {
    return this.#browseBytes;
  }

  estimatedBytes(): number {
    return this.#anchorBytes + this.#browseBytes;
  }

  getRememberedOrdinal(pane: HistoryWindowPane, threadId: string): number | null {
    const key = paneKey(pane, threadId);
    const value = this.#remembered.get(key);
    if (value === undefined) return null;
    this.#remembered.delete(key);
    this.#remembered.set(key, value);
    return value;
  }

  setRememberedOrdinal(pane: HistoryWindowPane, threadId: string, ordinal: number | null): void {
    const key = paneKey(pane, threadId);
    const normalized = normalizeOrdinal(ordinal);
    if (normalized === null) {
      this.#remembered.delete(key);
      this.#deleteAnchorKey(key);
      return;
    }
    touchMapLru(this.#remembered, key, normalized, this.#maxRemembered);
  }

  /** Store the neighborhood of a reading position without retaining the rest of the list. */
  putAnchor(
    pane: HistoryWindowPane,
    threadId: string,
    state: ConversationState,
    anchorOrdinal: number,
    pressure: MemoryPressureLevel = "normal",
  ): void {
    const normalized = normalizeOrdinal(anchorOrdinal);
    if (normalized === null || !windowContainsOrdinal(state, normalized)) return;

    const sliceLimits = anchorSliceLimitsForPressure(pressure);
    const sliced = sliceAnchorWindow(state, normalized, sliceLimits);
    const bytes = estimateConversationBytes(sliced);
    const zone = zoneLimitsForPressure(this.#base, pressure);
    const key = paneKey(pane, threadId);

    this.#deleteAnchorKey(key);

    // One oversized single message must not wipe out all other parked sessions' anchor windows.
    if (bytes <= Math.min(sliceLimits.maxBytes, zone.maxAnchorBytes)) {
      this.#anchors.set(key, { pane, threadId, anchorOrdinal: normalized, state: sliced, bytes });
      this.#anchorBytes += bytes;
      this.#enforceAnchorBudget(zone.maxAnchorSessions, zone.maxAnchorBytes);
    }
  }

  /** Stores a transient/prefetched window in the Browse Zone without touching or evicting the Anchor Zone. */
  putBrowse(threadId: string, state: ConversationState, pressure: MemoryPressureLevel = "normal"): boolean {
    const zone = zoneLimitsForPressure(this.#base, pressure);
    if (zone.maxBrowseEntries <= 0 || zone.maxBrowseBytes <= 0) return false;

    const bytes = estimateConversationBytes(state);
    this.#deleteBrowseKey(threadId);
    if (bytes > zone.maxBrowseItemBytes || bytes > zone.maxBrowseBytes) return false;

    this.#browse.set(threadId, { threadId, state, bytes });
    this.#browseBytes += bytes;
    this.#enforceBrowseBudget(zone.maxBrowseEntries, zone.maxBrowseBytes);
    return true;
  }

  /** A short collapsed tail can be fully visible while following the end. */
  compactTail(pane: HistoryWindowPane, threadId: string): ConversationState | null {
    const state = this.#anchors.get(paneKey(pane, threadId))?.state;
    return state?.historyWorkRuns?.length && !state.hasNewer ? state : null;
  }

  /** Finds a cached window covering `ordinal`, preferring the caller's pane anchor, then the sibling pane, then Browse Zone. */
  findCovering(pane: HistoryWindowPane, threadId: string, ordinal: number): ConversationState | null {
    const target = normalizeOrdinal(ordinal);
    if (target === null) return null;

    const primaryKey = paneKey(pane, threadId);
    const primary = this.#anchors.get(primaryKey);
    if (primary && windowContainsOrdinal(primary.state, target)) {
      this.#anchors.delete(primaryKey);
      this.#anchors.set(primaryKey, primary);
      return primary.state;
    }

    const sibling = this.#anchors.get(paneKey(otherPane(pane), threadId));
    if (sibling && windowContainsOrdinal(sibling.state, target)) {
      return sibling.state;
    }

    const browse = this.#browse.get(threadId);
    if (browse && windowContainsOrdinal(browse.state, target)) {
      this.#browse.delete(threadId);
      this.#browse.set(threadId, browse);
      return browse.state;
    }

    return null;
  }

  /** Applies live orchestration events so cached windows never serve deleted, rolled-back, or stale in-window entries. */
  applyEvent(event: OrchestrationEvent | UnknownEvent, pressure: MemoryPressureLevel = "normal"): void {
    const threadId = eventThreadId(event);
    if (!threadId) return;

    if (event.type === "thread.deleted") {
      this.deleteThread(threadId);
      return;
    }

    if (event.type === "thread.rolledBack") {
      const fromOrdinal = event.payload.fromOrdinal;
      for (const pane of ["main", "side"] as const) {
        const key = paneKey(pane, threadId);
        const rem = this.#remembered.get(key);
        if (rem !== undefined && fromOrdinal <= rem) {
          this.#remembered.delete(key);
        }
      }
    }

    const zone = zoneLimitsForPressure(this.#base, pressure);
    const anchorSliceLimits = anchorSliceLimitsForPressure(pressure);
    for (const pane of ["main", "side"] as const) {
      const key = paneKey(pane, threadId);
      const entry = this.#anchors.get(key);
      if (!entry) continue;
      let nextState = applyConversationEvent(entry.state, event);
      if (nextState === entry.state) continue;
      if (nextState.historyWorkRuns?.length && nextState.items !== entry.state.items) {
        nextState = compactHistoryWork(nextState);
      }
      if (
        event.type === "thread.rolledBack" &&
        ((nextState.items.size === 0 && nextState.requests.size === 0) ||
          event.payload.fromOrdinal <= entry.anchorOrdinal ||
          !windowContainsOrdinal(nextState, entry.anchorOrdinal))
      ) {
        this.#deleteAnchorKey(key);
        continue;
      }
      this.#updateAnchor(key, entry, nextState, anchorSliceLimits);
    }
    if (this.#anchorBytes > zone.maxAnchorBytes) {
      this.#enforceAnchorBudget(zone.maxAnchorSessions, zone.maxAnchorBytes);
    }

    const browse = this.#browse.get(threadId);
    if (browse) {
      let nextState = applyConversationEvent(browse.state, event);
      if (nextState !== browse.state) {
        if (nextState.historyWorkRuns?.length && nextState.items !== browse.state.items) {
          nextState = compactHistoryWork(nextState);
        }
        if (event.type === "thread.rolledBack" && nextState.items.size === 0 && nextState.requests.size === 0) {
          this.#deleteBrowseKey(threadId);
        } else {
          const nextBytes = estimateConversationBytes(nextState);
          if (nextBytes > zone.maxBrowseItemBytes || nextBytes > zone.maxBrowseBytes) {
            this.#deleteBrowseKey(threadId);
          } else {
            this.#browseBytes += nextBytes - browse.bytes;
            browse.state = nextState;
            browse.bytes = nextBytes;
            if (this.#browseBytes > zone.maxBrowseBytes) {
              this.#enforceBrowseBudget(zone.maxBrowseEntries, zone.maxBrowseBytes);
            }
          }
        }
      }
    }
  }

  deleteThread(threadId: string): void {
    for (const pane of ["main", "side"] as const) {
      const key = paneKey(pane, threadId);
      this.#deleteAnchorKey(key);
      this.#remembered.delete(key);
    }
    this.#deleteBrowseKey(threadId);
  }

  /**
   * Drops all cached window payloads after an orchestration snapshot reset (skipped events may have invalidated them),
   * while keeping remembered reading ordinals for threads that still exist in `liveThreadIds`.
   */
  onReset(liveThreadIds?: ReadonlySet<string>): void {
    this.#anchors.clear();
    this.#anchorBytes = 0;
    this.#browse.clear();
    this.#browseBytes = 0;
    if (!liveThreadIds) {
      this.#remembered.clear();
      return;
    }
    for (const key of this.#remembered.keys()) {
      const sep = key.indexOf(":");
      const threadId = sep >= 0 ? key.slice(sep + 1) : key;
      if (!liveThreadIds.has(threadId)) this.#remembered.delete(key);
    }
  }

  clear(): void {
    this.#anchors.clear();
    this.#anchorBytes = 0;
    this.#browse.clear();
    this.#browseBytes = 0;
    this.#remembered.clear();
  }

  trimForPressure(level: MemoryPressureLevel): void {
    if (level === "normal") return;
    const zone = zoneLimitsForPressure(this.#base, level);
    const sliceLimits = anchorSliceLimitsForPressure(level);

    // Browse Zone sheds first (completely cleared under critical pressure).
    this.#enforceBrowseBudget(zone.maxBrowseEntries, zone.maxBrowseBytes);

    for (const [key, entry] of this.#anchors) {
      this.#updateAnchor(key, entry, entry.state, sliceLimits);
    }
    this.#enforceAnchorBudget(zone.maxAnchorSessions, zone.maxAnchorBytes);
  }

  #updateAnchor(key: string, entry: AnchorEntry, state: ConversationState, limits: AnchorSliceLimits): void {
    const shrunk = sliceAnchorWindow(state, entry.anchorOrdinal, limits);
    const bytes = estimateConversationBytes(shrunk);
    if (bytes > limits.maxBytes) {
      this.#deleteAnchorKey(key);
      return;
    }
    this.#anchorBytes += bytes - entry.bytes;
    entry.state = shrunk;
    entry.bytes = bytes;
  }

  #deleteAnchorKey(key: string): void {
    const existing = this.#anchors.get(key);
    if (!existing) return;
    this.#anchors.delete(key);
    this.#anchorBytes = Math.max(0, this.#anchorBytes - existing.bytes);
  }

  #deleteBrowseKey(key: string): void {
    const existing = this.#browse.get(key);
    if (!existing) return;
    this.#browse.delete(key);
    this.#browseBytes = Math.max(0, this.#browseBytes - existing.bytes);
  }

  #enforceAnchorBudget(maxSessions: number, maxBytes: number): void {
    while (this.#anchors.size > maxSessions || this.#anchorBytes > maxBytes) {
      const oldestKey = this.#anchors.keys().next().value;
      if (oldestKey === undefined) break;
      this.#deleteAnchorKey(oldestKey);
    }
  }

  #enforceBrowseBudget(maxEntries: number, maxBytes: number): void {
    while (this.#browse.size > maxEntries || this.#browseBytes > maxBytes) {
      const oldestKey = this.#browse.keys().next().value;
      if (oldestKey === undefined) break;
      this.#deleteBrowseKey(oldestKey);
    }
  }
}

interface PendingAnchorPrefetch {
  readonly threadId: string;
  readonly ordinal: number;
  readonly held: (OrchestrationEvent | UnknownEvent)[];
  readonly promise: Promise<ThreadHistoryPage>;
  joined: boolean;
}

/**
 * Single-slot speculative anchor prefetcher (mirrors `historyLoader.ts` hover discipline):
 * - Runs at most one speculative `aroundOrdinal` request at a time; never retries or does background polling.
 * - Stores completed windows into the Browse Zone (never evicting the Anchor Zone).
 * - Allows an opening reader (`join`) to reuse an in-flight prefetch for the same `(threadId, ordinal)`.
 */
export class AnchorPrefetcher {
  readonly #read: (threadId: string, ordinal: number) => Promise<ThreadHistoryPage>;
  readonly #cache: HistoryWindowCache;
  readonly #getPressure: () => MemoryPressureLevel;
  readonly #onWarmed?: (state: ConversationState) => void;
  #pending: PendingAnchorPrefetch | null = null;

  constructor(
    read: (threadId: string, ordinal: number) => Promise<ThreadHistoryPage>,
    cache: HistoryWindowCache,
    options: {
      readonly getPressure?: () => MemoryPressureLevel;
      readonly onWarmed?: (state: ConversationState) => void;
    } = {},
  ) {
    this.#read = read;
    this.#cache = cache;
    this.#getPressure = options.getPressure ?? (() => "normal");
    this.#onWarmed = options.onWarmed;
  }

  prefetch(threadId: string, ordinal: number): Promise<void> {
    const target = normalizeOrdinal(ordinal);
    if (target === null) return Promise.resolve();
    if (this.#pending !== null) return Promise.resolve();

    const held: (OrchestrationEvent | UnknownEvent)[] = [];
    const rawPromise = this.#read(threadId, target);
    const entry: PendingAnchorPrefetch = {
      threadId,
      ordinal: target,
      held,
      promise: rawPromise,
      joined: false,
    };
    this.#pending = entry;

    return rawPromise
      .then((page) => {
        if (this.#pending !== entry) return;
        if (isLegacyHistoryPage(page)) return;
        const state = stateFromAroundPage(page, held);
        if (!entry.joined) {
          this.#cache.putBrowse(threadId, state, this.#getPressure());
          this.#onWarmed?.(state);
        }
      })
      .catch(() => {
        // Speculative hover prefetch failures stay silent unless a reader joined `entry.promise`.
      })
      .finally(() => {
        if (this.#pending === entry) this.#pending = null;
      });
  }

  /** Reuses an in-flight speculative prefetch for `(threadId, ordinal)` along with all events held since it started. */
  join(threadId: string, ordinal: number): Promise<JoinedAnchorPrefetch> | null {
    const target = normalizeOrdinal(ordinal);
    if (target === null || !this.#pending) return null;
    if (this.#pending.threadId !== threadId || this.#pending.ordinal !== target) return null;
    const entry = this.#pending;
    entry.joined = true;
    return entry.promise.then((page) => ({ page, held: [...entry.held] }));
  }

  event(event: OrchestrationEvent | UnknownEvent): void {
    const pending = this.#pending;
    if (!pending) return;
    if (eventThreadId(event) !== pending.threadId) return;
    if (event.type === "thread.deleted") {
      this.#pending = null;
      return;
    }
    pending.held.push(event);
  }

  reset(): void {
    this.#pending = null;
  }
}

export const sharedHistoryWindowCache = new HistoryWindowCache();
