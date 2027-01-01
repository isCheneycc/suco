// Lightweight in-memory follow-end generation trackers shared across main and side/child message lists.
// Pure TS (zero NSH/DOM/Node imports) so `node:test` verifies bounded capacity and cleanup directly.

/** Default `<List estimatedItemSize>` (pt) used for message streams. */
export const DEFAULT_LIST_ESTIMATED_ITEM_SIZE = 200;

/** Default LRU capacity for tracked `followEnd` generations. */
export const DEFAULT_FOLLOW_END_MAX_ENTRIES = 64;

export interface FollowEndStore {
  /**
   * Bumps the monotonic `followEnd` generation for `threadId` so mounted/keep-alive lists jump to the end
   * when active or reactivated.
   */
  requestFollowEnd(threadId: string): number;
  /** Current monotonic `followEnd` request generation for `threadId` (`0` if never requested). */
  followEndSeq(threadId: string): number;
  /** Retains generations for surviving threads across a snapshot reset, dropping gone threads. */
  reset(liveThreadIds?: ReadonlySet<string>): void;
  delete(threadId: string): void;
  clear(): void;
  size(): number;
}

export function createFollowEndStore(maxEntries = DEFAULT_FOLLOW_END_MAX_ENTRIES): FollowEndStore {
  const limit = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : DEFAULT_FOLLOW_END_MAX_ENTRIES;
  const followEndSeqs = new Map<string, number>();

  return {
    requestFollowEnd(threadId) {
      const next = (followEndSeqs.get(threadId) ?? 0) + 1;
      followEndSeqs.delete(threadId);
      if (limit > 0) {
        followEndSeqs.set(threadId, next);
        while (followEndSeqs.size > limit) {
          const oldest = followEndSeqs.keys().next().value;
          if (oldest === undefined) break;
          followEndSeqs.delete(oldest);
        }
      }
      return next;
    },

    followEndSeq(threadId) {
      return followEndSeqs.get(threadId) ?? 0;
    },

    reset(liveThreadIds) {
      if (!liveThreadIds) {
        followEndSeqs.clear();
        return;
      }
      for (const id of followEndSeqs.keys()) {
        if (!liveThreadIds.has(id)) followEndSeqs.delete(id);
      }
    },

    delete(threadId) {
      followEndSeqs.delete(threadId);
    },

    clear() {
      followEndSeqs.clear();
    },

    size() {
      return followEndSeqs.size;
    },
  };
}

/** Shared in-memory follow-end generation tracker for main-pane sessions. */
export const mainReadingPositions = createFollowEndStore(DEFAULT_FOLLOW_END_MAX_ENTRIES);

/** Shared in-memory follow-end generation tracker for keep-alive side/child workbench slots. */
export const sideFollowEndTracker = createFollowEndStore(DEFAULT_FOLLOW_END_MAX_ENTRIES);
