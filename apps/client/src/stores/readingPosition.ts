// Unified, lightweight in-memory reading-position model shared across main and side/child message lists.
// Pure TS (zero NSH/DOM/Node imports) so `node:test` verifies LRU eviction, invalidation, cold-mount planning,
// and drift-reconciliation policy directly.
import type { SavedReadingPosition } from "./surfaceSpecs.ts";

export interface ScrollAnchor {
  readonly key: string;
  readonly offset: number;
}

export interface ReadingEndMark {
  readonly message: string | null;
  readonly row: string | null;
}

export type ReadingPosition =
  | { readonly mode: "followEnd" }
  | {
      readonly mode: "reading";
      readonly anchor: ScrollAnchor | null;
      readonly offsetY: number | null;
      readonly far: boolean;
      readonly fresh?: boolean;
      readonly endMark?: ReadingEndMark | null;
    };

export const FOLLOW_END_POSITION: ReadingPosition = { mode: "followEnd" };

/** Default pixel drift threshold (pt) above which anchor reconciliation issues a corrective `scrollToIndex`. */
export const ANCHOR_RECONCILE_TOLERANCE = 4;

/** Default LRU capacity for main-session in-memory reading positions. */
export const DEFAULT_READING_POSITION_MAX_ENTRIES = 64;

export interface InitialListScrollPlan {
  readonly initialScrollAtEnd: boolean;
  readonly initialScrollIndex: number | undefined;
  readonly needsRestore: boolean;
  readonly initialAway: boolean;
  readonly initialFar: boolean;
}

const FOLLOW_END_PLAN: InitialListScrollPlan = {
  initialScrollAtEnd: true,
  initialScrollIndex: undefined,
  needsRestore: false,
  initialAway: false,
  initialFar: false,
};

function normalizeAnchor(anchor: ScrollAnchor | null | undefined): ScrollAnchor | null {
  if (!anchor || anchor.key === "") return null;
  const offset = Number.isFinite(anchor.offset) ? anchor.offset : 0;
  return { key: anchor.key, offset };
}

function normalizeOffsetY(offsetY: number | null | undefined): number | null {
  return offsetY !== null && offsetY !== undefined && Number.isFinite(offsetY) ? offsetY : null;
}

function normalizeEndMark(mark: ReadingEndMark | null | undefined): ReadingEndMark | null {
  if (!mark) return null;
  return { message: mark.message ?? null, row: mark.row ?? null };
}

/**
 * Converts a legacy/workbench `SavedReadingPosition` into the unified `ReadingPosition`.
 * Returns `followEnd` when missing, bound to another thread, or carrying neither a valid anchor nor offset.
 */
export function readingPositionFromSaved(saved: SavedReadingPosition | undefined, threadId: string): ReadingPosition {
  if (!saved || saved.targetThreadId !== threadId) return FOLLOW_END_POSITION;
  const offsetY = normalizeOffsetY(saved.y);
  const anchor =
    saved.anchorKey !== undefined && saved.anchorKey !== ""
      ? {
          key: saved.anchorKey,
          offset: saved.anchorOffset !== undefined && Number.isFinite(saved.anchorOffset) ? saved.anchorOffset : 0,
        }
      : null;
  if (anchor === null && offsetY === null) return FOLLOW_END_POSITION;
  const hasEndMark = saved.endMessage !== undefined || saved.endRow !== undefined;
  return {
    mode: "reading",
    anchor,
    offsetY,
    far: saved.far === true,
    fresh: saved.fresh === true,
    ...(hasEndMark ? { endMark: { message: saved.endMessage ?? null, row: saved.endRow ?? null } } : {}),
  };
}

export interface ReadingPositionStore {
  get(threadId: string): ReadingPosition;
  set(threadId: string, position: ReadingPosition): void;
  /**
   * Clears any saved reading position for `threadId` and bumps its monotonic `followEnd` generation so
   * inactive/keep-alive lists will neither overwrite it on unmount nor stay scrolled up when reactivated.
   */
  requestFollowEnd(threadId: string): number;
  /** Current monotonic `followEnd` request generation for `threadId` (`0` if never requested). */
  followEndSeq(threadId: string): number;
  /**
   * Drops pixel `offsetY` for threads whose loaded history was evicted or trimmed while preserving `anchor`.
   * If a thread had only `offsetY` (no anchor), it cleanly degrades back to `followEnd`.
   */
  invalidateOffsets(threadIds: Iterable<string>): void;
  delete(threadId: string): void;
  clear(): void;
  size(): number;
}

export function createReadingPositionStore(maxEntries = DEFAULT_READING_POSITION_MAX_ENTRIES): ReadingPositionStore {
  const limit = Number.isFinite(maxEntries)
    ? Math.max(0, Math.floor(maxEntries))
    : DEFAULT_READING_POSITION_MAX_ENTRIES;
  const entries = new Map<string, Extract<ReadingPosition, { mode: "reading" }>>();
  const followEndSeqs = new Map<string, number>();

  return {
    get(threadId) {
      const existing = entries.get(threadId);
      if (!existing) return FOLLOW_END_POSITION;
      // Touch LRU recency so actively revisited threads stay warm.
      entries.delete(threadId);
      entries.set(threadId, existing);
      return existing;
    },

    set(threadId, position) {
      if (position.mode === "followEnd" || limit === 0) {
        entries.delete(threadId);
        return;
      }
      const anchor = normalizeAnchor(position.anchor);
      const offsetY = normalizeOffsetY(position.offsetY);
      if (anchor === null && offsetY === null) {
        entries.delete(threadId);
        return;
      }
      const normalized: Extract<ReadingPosition, { mode: "reading" }> = {
        mode: "reading",
        anchor,
        offsetY,
        far: position.far,
        ...(position.fresh !== undefined ? { fresh: position.fresh } : {}),
        ...(position.endMark !== undefined ? { endMark: normalizeEndMark(position.endMark) } : {}),
      };
      entries.delete(threadId);
      entries.set(threadId, normalized);
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },

    requestFollowEnd(threadId) {
      entries.delete(threadId);
      const next = (followEndSeqs.get(threadId) ?? 0) + 1;
      followEndSeqs.set(threadId, next);
      return next;
    },

    followEndSeq(threadId) {
      return followEndSeqs.get(threadId) ?? 0;
    },

    invalidateOffsets(threadIds) {
      for (const threadId of threadIds) {
        const existing = entries.get(threadId);
        if (!existing) continue;
        if (existing.anchor === null) {
          entries.delete(threadId);
        } else if (existing.offsetY !== null) {
          entries.set(threadId, { ...existing, offsetY: null });
        }
      }
    },

    delete(threadId) {
      entries.delete(threadId);
      followEndSeqs.delete(threadId);
    },

    clear() {
      entries.clear();
      followEndSeqs.clear();
    },

    size() {
      return entries.size;
    },
  };
}

/** Shared in-memory reading-position & follow-end generation store for main-pane sessions. */
export const mainReadingPositions = createReadingPositionStore(DEFAULT_READING_POSITION_MAX_ENTRIES);

/** Shared in-memory follow-end generation tracker for keep-alive side/child workbench slots. */
export const sideFollowEndTracker = createReadingPositionStore(DEFAULT_READING_POSITION_MAX_ENTRIES);

function findRowKeyIndex(rows: readonly (string | { readonly key: string })[], targetKey: string): number {
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i]!;
    if ((typeof entry === "string" ? entry : entry.key) === targetKey) return i;
  }
  return -1;
}

/**
 * Plans initial `<List>` mount props (`initialScrollAtEnd`, `initialScrollIndex`) and restore/away state.
 * Accepts either key strings or row objects directly to avoid full-list `.map()` allocations on mount.
 * For `reading` with a known anchor present in ready rows, mounts directly at `anchorIndex` without flashing
 * through the bottom; if the anchor disappeared and `offsetY` was invalidated, degrades cleanly to `followEnd`.
 */
export function resolveInitialListScroll(
  position: ReadingPosition,
  rows: readonly (string | { readonly key: string })[],
  hasReadyRows: boolean,
): InitialListScrollPlan {
  if (position.mode === "followEnd") return FOLLOW_END_PLAN;
  const anchor = normalizeAnchor(position.anchor);
  const offsetY = normalizeOffsetY(position.offsetY);
  if (anchor === null && offsetY === null) return FOLLOW_END_PLAN;

  if (!hasReadyRows || rows.length === 0) {
    return {
      initialScrollAtEnd: false,
      initialScrollIndex: undefined,
      needsRestore: true,
      initialAway: true,
      initialFar: position.far,
    };
  }

  const anchorIndex = anchor !== null ? findRowKeyIndex(rows, anchor.key) : -1;
  if (anchorIndex >= 0) {
    return {
      initialScrollAtEnd: false,
      initialScrollIndex: anchorIndex,
      needsRestore: true,
      initialAway: true,
      initialFar: position.far,
    };
  }
  if (offsetY !== null) {
    return {
      initialScrollAtEnd: false,
      initialScrollIndex: undefined,
      needsRestore: true,
      initialAway: true,
      initialFar: position.far,
    };
  }
  return FOLLOW_END_PLAN;
}

/**
 * Returns `true` only when the measured scroll position is missing or drifted from `(targetIndex, targetOffset)`
 * beyond `tolerance` pt, avoiding redundant programmatic `scrollToIndex` commands when already aligned.
 */
export function shouldReconcileAnchor(
  measured: { readonly index: number; readonly offset: number } | null,
  targetIndex: number,
  targetOffset: number,
  tolerance = ANCHOR_RECONCILE_TOLERANCE,
): boolean {
  if (measured === null) return true;
  if (!Number.isFinite(measured.index) || !Number.isFinite(measured.offset)) return true;
  if (measured.index !== targetIndex) return true;
  return Math.abs(measured.offset - targetOffset) > tolerance;
}
