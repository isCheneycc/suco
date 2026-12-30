// Unified, lightweight in-memory reading-position model shared across main and side/child message lists.
// Pure TS (zero NSH/DOM/Node imports) so `node:test` verifies LRU eviction, invalidation, cold-mount planning,
// and drift-reconciliation policy directly.
import type { SavedReadingPosition } from "./surfaceSpecs.ts";

export interface ScrollAnchor {
  readonly key: string;
  readonly offset: number;
  /** Real member key inside a folded row so restore survives fold-key changes across page merges/trims. */
  readonly memberKey?: string;
  /** Entry ordinal of the anchored row so `historyReader` can seek directly when outside the current window. */
  readonly ordinal?: number;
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
  const memberKey = anchor.memberKey !== undefined && anchor.memberKey !== "" ? anchor.memberKey : undefined;
  const ordinal =
    anchor.ordinal !== undefined && Number.isFinite(anchor.ordinal) && anchor.ordinal > 0
      ? Math.floor(anchor.ordinal)
      : undefined;
  return {
    key: anchor.key,
    offset,
    ...(memberKey !== undefined ? { memberKey } : {}),
    ...(ordinal !== undefined ? { ordinal } : {}),
  };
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
      ? normalizeAnchor({
          key: saved.anchorKey,
          offset: saved.anchorOffset !== undefined && Number.isFinite(saved.anchorOffset) ? saved.anchorOffset : 0,
          ...(saved.anchorMemberKey !== undefined ? { memberKey: saved.anchorMemberKey } : {}),
          ...(saved.anchorOrdinal !== undefined ? { ordinal: saved.anchorOrdinal } : {}),
        })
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
  /** Keep anchors for surviving sessions across a same-device snapshot, dropping absolute offsets. */
  reset(liveThreadIds?: ReadonlySet<string>): void;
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

    reset(liveThreadIds) {
      for (const [id, position] of entries) {
        if (!liveThreadIds?.has(id) || !position.anchor) entries.delete(id);
        else entries.set(id, { ...position, offsetY: null });
      }
      for (const id of followEndSeqs.keys()) {
        if (!liveThreadIds?.has(id)) followEndSeqs.delete(id);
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

export interface ResolveInitialListScrollOptions {
  /** Custom row resolver (e.g. matching folded `memberKey` via `resolveAnchorRowIndex`). */
  readonly findIndex?: (anchor: ScrollAnchor) => number;
  /** True when `anchor` lies outside the currently loaded window and `reader.seek` should fetch it first. */
  readonly needsSeek?: (anchor: ScrollAnchor) => boolean;
}

/**
 * Plans initial `<List>` mount props (`initialScrollAtEnd`, `initialScrollIndex`) and restore/away state.
 * Accepts either key strings or row objects directly to avoid full-list `.map()` allocations on mount.
 * For `reading` with a known anchor present in ready rows, mounts directly at `anchorIndex` without flashing
 * through the bottom; if the anchor lies outside the loaded window (`needsSeek`), holds `initialScrollAtEnd: false`
 * so `reader.seek` lands directly without flashing the bottom; if the anchor disappeared and `offsetY` was
 * invalidated, degrades cleanly to `followEnd`.
 */
export function resolveInitialListScroll(
  position: ReadingPosition,
  rows: readonly (string | { readonly key: string })[],
  hasReadyRows: boolean,
  options?: ResolveInitialListScrollOptions,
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

  const anchorIndex =
    anchor !== null ? (options?.findIndex ? options.findIndex(anchor) : findRowKeyIndex(rows, anchor.key)) : -1;
  if (anchorIndex >= 0) {
    return {
      initialScrollAtEnd: false,
      initialScrollIndex: anchorIndex,
      needsRestore: true,
      initialAway: true,
      initialFar: position.far,
    };
  }
  if (anchor !== null && options?.needsSeek?.(anchor)) {
    return {
      initialScrollAtEnd: false,
      initialScrollIndex: undefined,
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

export type LocateEndReason =
  | "dismiss"
  | "scroll"
  | "find"
  | "end"
  | "send"
  | "superseded"
  | "succeeded"
  | "hidden"
  | "retry";

export type DeferredReadingRestoreDecision =
  | { readonly kind: "resume"; readonly position: Extract<ReadingPosition, { mode: "reading" }> }
  | { readonly kind: "keep" }
  | { readonly kind: "clear" };

export interface DeferredReadingRestoreInput {
  /** Saved reading position deferred when an initial cold-mount locate preempted restoration (`null` once cleared). */
  readonly deferredPosition: ReadingPosition | null;
  /** Why the explicit locate ended or was cancelled. */
  readonly reason: LocateEndReason;
  /** True only when an explicit locate seek was actually cancelled (in-flight or explicit seek failure). */
  readonly cancelledExplicitSeek: boolean;
  /** True while this message list is currently active/visible. */
  readonly active: boolean;
  /** True if a newer `requestFollowEnd` generation arrived (e.g. send or jump-to-end). */
  readonly followEndRequested: boolean;
  /** True when the conversation lost read permission (`forbidden`). */
  readonly forbidden: boolean;
  /** Optional rollback boundary ordinal (`fromOrdinal`) observed for this thread. */
  readonly rolledBackFromOrdinal?: number | null;
}

/**
 * Decides whether ending or cancelling a cold-mount explicit locate should resume restoring the thread's
 * previously saved reading position (`A037`):
 * - Resumes ONLY on explicit user `"dismiss"` after cancelling an in-flight or failed explicit seek while active,
 *   still authorized, not superseded by `followEnd`, and not invalidated by rollback.
 * - Keeps the deferred position across an explicit `"retry"` of the same initial locate.
 * - Clears in all other cases (manual scroll, find, jump-to-end, send, another locate, success, hidden, forbidden, rollback).
 */
export function decideDeferredReadingRestore(input: DeferredReadingRestoreInput): DeferredReadingRestoreDecision {
  const pos = input.deferredPosition;
  if (!pos || pos.mode !== "reading") return { kind: "clear" };
  if (input.forbidden || input.followEndRequested) return { kind: "clear" };
  if (
    input.rolledBackFromOrdinal !== undefined &&
    input.rolledBackFromOrdinal !== null &&
    (pos.anchor?.ordinal === undefined || pos.anchor.ordinal >= input.rolledBackFromOrdinal)
  ) {
    return { kind: "clear" };
  }
  if (input.reason === "retry") return { kind: "keep" };
  if (input.reason !== "dismiss" || !input.cancelledExplicitSeek || !input.active) {
    return { kind: "clear" };
  }
  return { kind: "resume", position: pos };
}
