// One-shot live entrance & fresh-birth eligibility tracker for conversation message lists.
// Pure TS (zero `nsh` imports) so `node:test` can verify replay suppression, short TTL expiry,
// per-turn assistant deduplication, unified live-born pacing/block baselines, and cell-recycling safety.

export const LIVE_ENTRANCE_TTL_MS = 2000;

export interface SyncBoundary {
  readonly head: number | null;
  readonly generation: number;
}

/**
 * Neutral post-replay predicate matching `notifications.ts` `isReplayBaseline`:
 * returns `true` ONLY for live orchestration events strictly beyond the replay head in the same sync generation.
 */
export function isPostReplayLiveEvent(sequence: number, sync: SyncBoundary, baselineGeneration: number): boolean {
  return sync.generation === baselineGeneration && sync.head !== null && sequence > sync.head;
}

interface Grant {
  readonly expiresAt: number;
}

export interface LiveEntranceTracker {
  /** Resets all grants, baselines, and known-owner state (on thread switch, deactivate, reconnect, or `reduceMotion`). */
  reset(): void;
  /**
   * Seeds existing assistant message IDs present at cold mount, tab reactivation, or reconnect.
   * Any ID in this baseline is treated as pre-existing (never replays initial pacing, lift, or existing block entrances).
   */
  seedKnownAssistants(ids: Iterable<string>): void;
  /**
   * Atomically claims fresh-live-birth eligibility for a streaming assistant owner (at most once per owner ID).
   * Returns `true` ONLY when a baseline has been seeded AND `ownerId` was not pre-existing (nor previously claimed).
   * Used so genuinely new streaming replies pace/feather from their first readable slice while cold mounts,
   * thread switches, reconnect snapshots, and recycled list cells display existing text immediately.
   */
  claimFreshLiveAssistant(ownerId: string, streaming: boolean): boolean;
  /** Records already-existing block keys for an owner so pre-existing code/structured blocks never re-animate. */
  seedOwnerBlocks(ownerId: string, stableBlockKeys: Iterable<string>): void;
  /** Registers one-shot entrance eligibility for a newly sent or steered user message. */
  grantUser(itemId: string, nowMs: number): void;
  /**
   * Registers one-shot entrance eligibility for the first assistant reply of `turnId`.
   * Subsequent commentary/reply chunks in the same turn are ignored so a turn never bounces repeatedly.
   */
  grantAssistant(itemId: string, turnId: string | undefined, nowMs: number): void;
  /** Consumes and deletes a user message's entrance grant (returns `true` at most once within TTL). */
  consumeUser(itemId: string, nowMs: number): boolean;
  /** Consumes and deletes an assistant message's entrance grant (returns `true` at most once within TTL). */
  consumeAssistant(itemId: string, nowMs: number): boolean;
  /**
   * Tracks live-born block keys (`ownerId` + stable block occurrence) inside an actively streaming assistant reply.
   * Returns `true` ONLY once when `isLiveOwner` is true and the block has not been seen/seeded before for this owner.
   */
  consumeBlock(ownerId: string, stableBlockKey: string, isLiveOwner: boolean): boolean;
  /** Prunes expired grants. */
  prune(nowMs: number): void;
}

export function createLiveEntranceTracker(ttlMs = LIVE_ENTRANCE_TTL_MS): LiveEntranceTracker {
  const userGrants = new Map<string, Grant>();
  const assistantGrants = new Map<string, Grant>();
  const grantedAssistantTurns = new Set<string>();
  const seenBlocksByOwner = new Map<string, Set<string>>();
  let knownAssistants: Set<string> | null = null;

  const pruneMap = (map: Map<string, Grant>, nowMs: number) => {
    for (const [key, grant] of map) {
      if (nowMs > grant.expiresAt) map.delete(key);
    }
  };

  const ensureOwnerBlockSet = (ownerId: string): Set<string> => {
    let seen = seenBlocksByOwner.get(ownerId);
    if (!seen) {
      seen = new Set();
      seenBlocksByOwner.set(ownerId, seen);
      if (seenBlocksByOwner.size > 32) {
        const oldest = seenBlocksByOwner.keys().next().value;
        if (oldest !== undefined) seenBlocksByOwner.delete(oldest);
      }
    }
    return seen;
  };

  return {
    reset() {
      userGrants.clear();
      assistantGrants.clear();
      grantedAssistantTurns.clear();
      seenBlocksByOwner.clear();
      knownAssistants = null;
    },

    seedKnownAssistants(ids) {
      const next = new Set<string>();
      for (const id of ids) {
        if (id) next.add(id);
      }
      knownAssistants = next;
    },

    claimFreshLiveAssistant(ownerId, streaming) {
      if (!ownerId || !streaming || knownAssistants === null) return false;
      if (knownAssistants.has(ownerId)) return false;
      knownAssistants.add(ownerId);
      if (knownAssistants.size > 512) {
        const oldest = knownAssistants.values().next().value;
        if (oldest !== undefined) knownAssistants.delete(oldest);
      }
      return true;
    },

    seedOwnerBlocks(ownerId, stableBlockKeys) {
      if (!ownerId) return;
      const seen = ensureOwnerBlockSet(ownerId);
      for (const key of stableBlockKeys) {
        if (key) seen.add(key);
      }
    },

    grantUser(itemId, nowMs) {
      if (!itemId) return;
      pruneMap(userGrants, nowMs);
      userGrants.set(itemId, { expiresAt: nowMs + ttlMs });
    },

    grantAssistant(itemId, turnId, nowMs) {
      if (!itemId) return;
      pruneMap(assistantGrants, nowMs);
      if (turnId !== undefined) {
        if (grantedAssistantTurns.has(turnId)) return;
        grantedAssistantTurns.add(turnId);
        // Cap set size in long-lived sessions.
        if (grantedAssistantTurns.size > 64) {
          const oldest = grantedAssistantTurns.values().next().value;
          if (oldest !== undefined) grantedAssistantTurns.delete(oldest);
        }
      }
      assistantGrants.set(itemId, { expiresAt: nowMs + ttlMs });
    },

    consumeUser(itemId, nowMs) {
      const grant = userGrants.get(itemId);
      if (!grant) return false;
      userGrants.delete(itemId);
      return nowMs <= grant.expiresAt;
    },

    consumeAssistant(itemId, nowMs) {
      const grant = assistantGrants.get(itemId);
      if (!grant) return false;
      assistantGrants.delete(itemId);
      return nowMs <= grant.expiresAt;
    },

    consumeBlock(ownerId, stableBlockKey, isLiveOwner) {
      if (!ownerId || !stableBlockKey) return false;
      const seen = ensureOwnerBlockSet(ownerId);
      if (seen.has(stableBlockKey)) return false;
      seen.add(stableBlockKey);
      return isLiveOwner;
    },

    prune(nowMs) {
      pruneMap(userGrants, nowMs);
      pruneMap(assistantGrants, nowMs);
    },
  };
}
