// Pure in-thread ⌘F search & navigation coordinator combining loaded visible rows (`local`) with Host
// `thread.search` paginated hits from unloaded older history (`remote`, `ordinal < oldestLoadedOrdinal`).
// Supports stable key/ordinal cursors (M8), multi-page pagination without premature wrap (M9), and >200-char
// non-blocking query truncation notice (S3). Zero NSH imports for direct `node:test` verification.
import { IN_THREAD_SEARCH_DEFAULT_RESULTS, THREAD_SEARCH_QUERY_MAX, type ThreadSearchHit } from "@suco/protocol/client";

export const THREAD_FIND_DEBOUNCE_MS = 150;
export const THREAD_FIND_REMOTE_LIMIT = IN_THREAD_SEARCH_DEFAULT_RESULTS;

export interface LocalFindMatch {
  readonly kind: "local";
  readonly rowIndex: number;
  readonly rowKey: string;
  /** Comparable history ordinal for this local row (enables exact interleaved ordering with remote hits, R2-M2). */
  readonly ordinal?: number;
}

export interface RemoteFindMatch {
  readonly kind: "remote";
  readonly itemId: string;
  readonly ordinal: number;
  readonly hit: ThreadSearchHit;
}

export type ThreadFindEntry = LocalFindMatch | RemoteFindMatch;

export type RemoteFindStatus = "idle" | "loading" | "ready" | "failed" | "query_too_long";

export interface RemoteFindState {
  readonly query: string;
  readonly seq: number;
  readonly status: RemoteFindStatus;
  /** Accumulated deduplicated remote hits across fetched pages (newest ordinal first). */
  readonly hits: readonly ThreadSearchHit[];
  /** True when Host reported more matches strictly older than the last fetched hit. */
  readonly hasMore: boolean;
  /** Strictly decreasing `beforeOrdinal` cursor for the next page request, if any. */
  readonly nextBeforeOrdinal: number | undefined;
  /** Cursor of the last dispatched request (prevents duplicate requests for the same cursor). */
  readonly lastRequestedBeforeOrdinal: number | undefined;
  /** Whether the last page request has been dispatched (`true` even if `lastRequestedBeforeOrdinal` was `undefined`). */
  readonly hasRequested: boolean;
  readonly error: unknown | null;
}

export const EMPTY_REMOTE_FIND_STATE: RemoteFindState = {
  query: "",
  seq: 0,
  status: "idle",
  hits: [],
  hasMore: false,
  nextBeforeOrdinal: undefined,
  lastRequestedBeforeOrdinal: undefined,
  hasRequested: false,
  error: null,
};

/** True when `query.trim()` exceeds Host's `THREAD_SEARCH_QUERY_MAX` (200 UTF-16 units) (S3). */
export function isRemoteQueryTooLong(query: string): boolean {
  return query.trim().length > THREAD_SEARCH_QUERY_MAX;
}

/** Computes initial Host `thread.search` parameters for unloaded history, or `null` when not applicable. */
export function shouldQueryRemoteHistory(params: {
  query: string;
  hasMore: boolean;
  oldestLoadedOrdinal: number | null;
}): { query: string; beforeOrdinal: number | undefined } | null {
  if (!params.hasMore) return null;
  const trimmed = params.query.trim();
  if (trimmed === "" || trimmed.length > THREAD_SEARCH_QUERY_MAX) return null;
  const beforeOrdinal =
    params.oldestLoadedOrdinal !== null && params.oldestLoadedOrdinal > 0 ? params.oldestLoadedOrdinal : undefined;
  return { query: trimmed, beforeOrdinal };
}

/**
 * Computes the strictly-advancing `beforeOrdinal` for the next remote search page (M8 Scenario 4 / M9).
 * Returns `{ query, beforeOrdinal }` when a strictly older cursor is available (or when `retry` is true after
 * a failed request), or `null` when no next page can be fetched.
 */
export function nextRemotePageParams(params: {
  remote: RemoteFindState;
  query: string;
  hasMoreHistory: boolean;
  oldestLoadedOrdinal: number | null;
  retry?: boolean;
}): { query: string; beforeOrdinal: number | undefined } | null {
  const trimmed = params.query.trim();
  if (!params.hasMoreHistory || trimmed === "" || trimmed.length > THREAD_SEARCH_QUERY_MAX) return null;
  const r = params.remote;
  if (r.query !== trimmed) {
    return shouldQueryRemoteHistory({
      query: trimmed,
      hasMore: params.hasMoreHistory,
      oldestLoadedOrdinal: params.oldestLoadedOrdinal,
    });
  }
  if (r.status === "loading") return null;
  if (r.status === "failed") {
    if (!params.retry) return null;
    // Explicit retry re-issues the exact failed cursor without advancing past it.
    return { query: trimmed, beforeOrdinal: r.lastRequestedBeforeOrdinal };
  }
  if (!r.hasRequested) {
    return shouldQueryRemoteHistory({
      query: trimmed,
      hasMore: params.hasMoreHistory,
      oldestLoadedOrdinal: params.oldestLoadedOrdinal,
    });
  }
  if (!r.hasMore) return null;
  const candidates: number[] = [];
  if (r.nextBeforeOrdinal !== undefined && r.nextBeforeOrdinal > 0) candidates.push(r.nextBeforeOrdinal);
  if (params.oldestLoadedOrdinal !== null && params.oldestLoadedOrdinal > 0) {
    candidates.push(params.oldestLoadedOrdinal);
  }
  if (candidates.length === 0) return null;
  const nextCursor = Math.min(...candidates);
  // Strict monotonicity guard: never re-query the same or newer cursor after a completed page (M8 Scenario 4).
  if (r.lastRequestedBeforeOrdinal !== undefined && nextCursor >= r.lastRequestedBeforeOrdinal) {
    return null;
  }
  return { query: trimmed, beforeOrdinal: nextCursor };
}

/** Transitions remote search state when dispatching a Host `thread.search` request (initial or next page). */
export function beginRemoteFind(prev: RemoteFindState, query: string, beforeOrdinal?: number): RemoteFindState {
  const trimmed = query.trim();
  const sameQuery = prev.query === trimmed;
  return {
    query: trimmed,
    seq: prev.seq + 1,
    status: "loading",
    hits: sameQuery ? prev.hits : [],
    hasMore: sameQuery ? prev.hasMore : false,
    nextBeforeOrdinal: sameQuery ? prev.nextBeforeOrdinal : undefined,
    lastRequestedBeforeOrdinal: beforeOrdinal,
    hasRequested: true,
    error: null,
  };
}

/**
 * Applies a successful Host `thread.search` response, discarding stale/out-of-order replies, appending
 * deduplicated older hits while strictly advancing `nextBeforeOrdinal` (M8/M9).
 */
export function completeRemoteFind(
  current: RemoteFindState,
  seq: number,
  query: string,
  result: { hits: readonly ThreadSearchHit[]; hasMore: boolean },
): RemoteFindState {
  if (current.seq !== seq || current.query !== query.trim()) return current;

  const seen = new Set<string>();
  const mergedHits: ThreadSearchHit[] = [];
  for (const h of current.hits) {
    if (!seen.has(h.itemId)) {
      seen.add(h.itemId);
      mergedHits.push(h);
    }
  }
  let pageLowestOrdinal: number | undefined;
  for (const h of result.hits) {
    if (pageLowestOrdinal === undefined || h.ordinal < pageLowestOrdinal) pageLowestOrdinal = h.ordinal;
    if (!seen.has(h.itemId)) {
      seen.add(h.itemId);
      mergedHits.push(h);
    }
  }
  mergedHits.sort((a, b) => b.ordinal - a.ordinal);

  let nextBefore = current.nextBeforeOrdinal;
  if (pageLowestOrdinal !== undefined) {
    nextBefore = nextBefore === undefined ? pageLowestOrdinal : Math.min(nextBefore, pageLowestOrdinal);
  }
  // If Host returned 0 hits or failed to lower the cursor despite `hasMore`, stop to avoid infinite same-cursor loops.
  const advanced =
    pageLowestOrdinal !== undefined &&
    (current.lastRequestedBeforeOrdinal === undefined || pageLowestOrdinal < current.lastRequestedBeforeOrdinal);
  const hasMore = result.hasMore && advanced && (nextBefore ?? 0) > 1;

  return {
    ...current,
    status: "ready",
    hits: mergedHits,
    hasMore,
    nextBeforeOrdinal: nextBefore,
    error: null,
  };
}

/**
 * Applies a failed Host `thread.search` response, discarding stale rejections while PRESERVING
 * all already-fetched `hits`, `hasMore`, and `nextBeforeOrdinal` so retry works cleanly without losing state (M8 #5).
 */
export function failRemoteFind(current: RemoteFindState, seq: number, query: string, error: unknown): RemoteFindState {
  if (current.seq !== seq || current.query !== query.trim()) return current;
  return {
    ...current,
    status: "failed",
    error,
  };
}

/** Resets remote search state while advancing `seq` so any in-flight RPC is discarded upon arrival. */
export function resetRemoteFind(prev: RemoteFindState): RemoteFindState {
  return {
    query: "",
    seq: prev.seq + 1,
    status: "idle",
    hits: [],
    hasMore: false,
    nextBeforeOrdinal: undefined,
    lastRequestedBeforeOrdinal: undefined,
    hasRequested: false,
    error: null,
  };
}

export interface MergeThreadFindInput {
  readonly query: string;
  readonly localMatches: readonly LocalFindMatch[];
  readonly remote: RemoteFindState;
  readonly hasMoreHistory: boolean;
  readonly oldestLoadedOrdinal: number | null;
  readonly loadedItemIds: { has(id: string): boolean };
  /** Optional remote itemIds already loaded and verified invisible/collapsed so they are not re-offered. */
  readonly dismissedRemoteIds?: { has(id: string): boolean };
}

export interface MergedThreadFindResult {
  readonly entries: readonly ThreadFindEntry[];
  readonly localCount: number;
  readonly remoteCount: number;
  /** True when the total count is a lower bound (remote still loading, failed, query too long, or Host reported `hasMore`). */
  readonly hasMoreMatches: boolean;
  /** True when stepping past the current remote tail should fetch the next Host page rather than wrap immediately (M9). */
  readonly canFetchNextRemotePage: boolean;
  /** True when `query.trim().length > THREAD_SEARCH_QUERY_MAX` while older unloaded history exists (S3). */
  readonly queryTooLong: boolean;
  readonly remoteStatus: RemoteFindStatus;
  readonly remoteError: unknown | null;
}

/**
 * Merges loaded visible matches (`local`, newest-first) with unloaded Host `thread.search` matches (`remote`,
 * newest-ordinal-first), deduplicating any hit already inside the contiguous loaded suffix `[oldestLoadedOrdinal ..]`,
 * present in `loadedItemIds`, or dismissed as collapsed/invisible after loading.
 */
export function mergeThreadFindMatches(input: MergeThreadFindInput): MergedThreadFindResult {
  const trimmed = input.query.trim();
  if (trimmed === "") {
    return {
      entries: [],
      localCount: 0,
      remoteCount: 0,
      hasMoreMatches: false,
      canFetchNextRemotePage: false,
      queryTooLong: false,
      remoteStatus: "idle",
      remoteError: null,
    };
  }

  const queryTooLong = input.hasMoreHistory && trimmed.length > THREAD_SEARCH_QUERY_MAX;
  const localKeys = new Set<string>();
  for (const m of input.localMatches) localKeys.add(m.rowKey);

  const remoteAligned = input.hasMoreHistory && !queryTooLong && input.remote.query === trimmed;
  const remoteEntries: RemoteFindMatch[] = [];

  if (remoteAligned) {
    const seenRemoteIds = new Set<string>();
    for (const hit of input.remote.hits) {
      if (seenRemoteIds.has(hit.itemId)) continue;
      if (input.dismissedRemoteIds?.has(hit.itemId)) continue;
      if (input.loadedItemIds.has(hit.itemId) || localKeys.has(hit.itemId)) continue;
      if (input.oldestLoadedOrdinal !== null && hit.ordinal >= input.oldestLoadedOrdinal) continue;
      seenRemoteIds.add(hit.itemId);
      remoteEntries.push({
        kind: "remote",
        itemId: hit.itemId,
        ordinal: hit.ordinal,
        hit,
      });
    }
  }

  const remoteStatus: RemoteFindStatus = !input.hasMoreHistory
    ? "ready"
    : queryTooLong
      ? "query_too_long"
      : remoteAligned
        ? input.remote.status
        : "idle";

  const canFetchNextRemotePage =
    !queryTooLong &&
    nextRemotePageParams({
      remote: input.remote,
      query: trimmed,
      hasMoreHistory: input.hasMoreHistory,
      oldestLoadedOrdinal: input.oldestLoadedOrdinal,
    }) !== null;

  const hasMoreMatches =
    input.hasMoreHistory &&
    (queryTooLong ||
      remoteStatus === "idle" ||
      remoteStatus === "loading" ||
      remoteStatus === "failed" ||
      (remoteStatus === "ready" && input.remote.hasMore));

  return {
    entries: [...input.localMatches, ...remoteEntries],
    localCount: input.localMatches.length,
    remoteCount: remoteEntries.length,
    hasMoreMatches,
    canFetchNextRemotePage,
    queryTooLong,
    remoteStatus,
    remoteError: remoteAligned && input.remote.status === "failed" ? input.remote.error : null,
  };
}

// ---------- Stable key/ordinal navigation state machine (M8 + M9) ----------

export interface FindNavState {
  /** Stable key of currently active entry (`rowKey` for local, `itemId` for remote), or `null` if unpositioned. */
  readonly activeKey: string | null;
  readonly phase: "unpositioned" | "local" | "remote";
  /** Ordinal of the last remote candidate stepped onto (preserved even if that candidate became invisible on load). */
  readonly lastRemoteOrdinal: number | null;
  /** Queued navigation direction while waiting for the next remote page (M9 / Scenario 3). */
  readonly pendingStep: 1 | -1 | null;
  /** Remote itemIds that were loaded and confirmed invisible/collapsed. */
  readonly dismissedRemoteIds: ReadonlySet<string>;
}

const EMPTY_DISMISSED: ReadonlySet<string> = new Set();

export function createFindNavState(initialLocalMatch?: LocalFindMatch): FindNavState {
  if (initialLocalMatch) {
    return {
      activeKey: initialLocalMatch.rowKey,
      phase: "local",
      lastRemoteOrdinal: null,
      pendingStep: null,
      dismissedRemoteIds: EMPTY_DISMISSED,
    };
  }
  return {
    activeKey: null,
    phase: "unpositioned",
    lastRemoteOrdinal: null,
    pendingStep: null,
    dismissedRemoteIds: EMPTY_DISMISSED,
  };
}

export type ThreadFindStepAction =
  | { readonly kind: "none" }
  | { readonly kind: "focus_local"; readonly entry: LocalFindMatch; readonly index: number }
  | { readonly kind: "jump_remote"; readonly entry: RemoteFindMatch; readonly index: number }
  | { readonly kind: "fetch_next_remote_page" };

export interface ThreadFindStepOutcome {
  readonly nav: FindNavState;
  readonly action: ThreadFindStepAction;
}

function landOnEntry(nav: FindNavState, entry: ThreadFindEntry, index: number): ThreadFindStepOutcome {
  if (entry.kind === "local") {
    return {
      nav: {
        ...nav,
        activeKey: entry.rowKey,
        phase: "local",
        pendingStep: null,
      },
      action: { kind: "focus_local", entry, index },
    };
  }
  return {
    nav: {
      ...nav,
      activeKey: entry.itemId,
      phase: "remote",
      lastRemoteOrdinal: entry.ordinal,
      pendingStep: null,
    },
    action: { kind: "jump_remote", entry, index },
  };
}

/**
 * Effective descending ordinal of a combined `local` / `remote` entry (R2-M2):
 * - Remote hits always carry their exact DB `ordinal`.
 * - Local hits carry their row's `ordinal` when available; synthetic/live rows without an ordinal sit at the
 *   newest end (`+Infinity`), strictly newer than any unloaded remote ordinal.
 */
function entryOrdinal(entry: ThreadFindEntry): number {
  if (entry.kind === "remote") return entry.ordinal;
  return entry.ordinal ?? Number.POSITIVE_INFINITY;
}

/**
 * Advances the stable find cursor by `step` (`+1` older / `-1` newer):
 * - When stepping past the tail while more remote pages exist or are loading, preserves `pendingStep` and
 *   requests the next remote page instead of wrapping modulo (M9 / Scenario 3).
 * - When the previously visited remote candidate became invisible/collapsed after load (`activeKey === null`,
 *   `phase === "remote"`), resumes across the full ordered local + remote list around `lastRemoteOrdinal` in both
 *   directions so same-page loaded local hits are never skipped (M8 #1 / R2-M2).
 */
export function stepThreadFind(nav: FindNavState, merged: MergedThreadFindResult, step: 1 | -1): ThreadFindStepOutcome {
  const entries = merged.entries;
  const currentIdx = nav.activeKey !== null ? findEntryIndexByKey(entries, nav.activeKey) : -1;

  // Case 1: Active key is present in `entries`.
  if (currentIdx >= 0) {
    const rawNext = currentIdx + step;
    if (rawNext >= 0 && rawNext < entries.length) {
      return landOnEntry(nav, entries[rawNext]!, rawNext);
    }
    if (step > 0 && rawNext >= entries.length) {
      if (merged.canFetchNextRemotePage) {
        return {
          nav: { ...nav, pendingStep: 1 },
          action: { kind: "fetch_next_remote_page" },
        };
      }
      if (merged.remoteStatus === "loading") {
        return {
          nav: { ...nav, pendingStep: 1 },
          action: { kind: "none" },
        };
      }
      // Exhausted (or remote failed) -> wrap modulo to index 0.
      return landOnEntry(nav, entries[0]!, 0);
    }
    // Backward from index 0 wraps to last known entry.
    return landOnEntry(nav, entries[entries.length - 1]!, entries.length - 1);
  }

  // Case 2: Previous remote candidate loaded and disappeared (collapsed/invisible) -> resume across the full
  // ordered local + remote result list around `lastRemoteOrdinal` (R2-M2 / M8 #1, #4).
  if (nav.phase === "remote" && nav.lastRemoteOrdinal !== null) {
    if (step > 0) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        if (entryOrdinal(entry) < nav.lastRemoteOrdinal) {
          return landOnEntry(nav, entry, i);
        }
      }
      if (merged.canFetchNextRemotePage) {
        return {
          nav: { ...nav, pendingStep: 1 },
          action: { kind: "fetch_next_remote_page" },
        };
      }
      if (merged.remoteStatus === "loading") {
        return {
          nav: { ...nav, pendingStep: 1 },
          action: { kind: "none" },
        };
      }
      if (entries.length > 0) return landOnEntry(nav, entries[0]!, 0);
      return { nav: { ...nav, pendingStep: null }, action: { kind: "none" } };
    }
    // Stepping backward (-1): find nearest newer entry (largest index with ordinal > lastRemoteOrdinal).
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!;
      if (entryOrdinal(entry) > nav.lastRemoteOrdinal) {
        return landOnEntry(nav, entry, i);
      }
    }
    if (entries.length > 0) return landOnEntry(nav, entries[entries.length - 1]!, entries.length - 1);
    return { nav: { ...nav, pendingStep: null }, action: { kind: "none" } };
  }

  // Case 3: Unpositioned (e.g. 0 local hits, waiting for or standing before remote hits).
  if (entries.length === 0) {
    if (merged.canFetchNextRemotePage) {
      return {
        nav: { ...nav, pendingStep: step },
        action: { kind: "fetch_next_remote_page" },
      };
    }
    if (merged.remoteStatus === "loading") {
      return {
        nav: { ...nav, pendingStep: step },
        action: { kind: "none" },
      };
    }
    return { nav: { ...nav, pendingStep: null }, action: { kind: "none" } };
  }
  const targetIdx = step > 0 ? 0 : entries.length - 1;
  return landOnEntry(nav, entries[targetIdx]!, targetIdx);
}

/**
 * Reconciles `nav` after an on-demand `loadOlder` completes for a jumped remote candidate (M8 #1, #2):
 * - If the target mapped to a visible local row (`resolvedRowKey` is in `merged.entries`, including when multiple
 *   remote hits merged into the same episode row), pins `activeKey = resolvedRowKey` so Next moves directly to
 *   the following entry without revisiting the merged episode or skipping the next candidate.
 * - If the target is invisible/collapsed after load (`resolvedRowKey === null` or absent from `merged.entries`),
 *   records `targetItemId` in `dismissedRemoteIds`, clears `activeKey`, and retains `phase = "remote"` +
 *   `lastRemoteOrdinal = targetOrdinal` so the next navigation cleanly lands on the next older candidate.
 */
export function reconcileFindAfterRemoteLoad(
  nav: FindNavState,
  merged: MergedThreadFindResult,
  loaded: {
    readonly targetItemId: string;
    readonly targetOrdinal: number;
    readonly resolvedRowKey: string | null;
  },
): { readonly nav: FindNavState; readonly landedIndex: number } {
  const landedIndex = loaded.resolvedRowKey !== null ? findEntryIndexByKey(merged.entries, loaded.resolvedRowKey) : -1;
  if (landedIndex >= 0 && loaded.resolvedRowKey !== null) {
    return {
      nav: {
        ...nav,
        activeKey: loaded.resolvedRowKey,
        phase: "local",
        lastRemoteOrdinal: loaded.targetOrdinal,
        pendingStep: null,
      },
      landedIndex,
    };
  }
  const nextDismissed = new Set(nav.dismissedRemoteIds);
  nextDismissed.add(loaded.targetItemId);
  return {
    nav: {
      ...nav,
      activeKey: null,
      phase: "remote",
      lastRemoteOrdinal: loaded.targetOrdinal,
      pendingStep: null,
      dismissedRemoteIds: nextDismissed,
    },
    landedIndex: -1,
  };
}

/**
 * Resumes a deferred `pendingStep` once a remote page request settles (M9 / Scenario 3 & 5):
 * - On `"ready"`: executes `stepThreadFind` in the saved direction (advancing into newly arrived hits, or wrapping
 *   only when confirmed exhausted).
 * - On `"failed"`: clears `pendingStep` without wrapping or auto-retrying so the user sees the error and may retry.
 */
export function resumePendingFindStep(nav: FindNavState, merged: MergedThreadFindResult): ThreadFindStepOutcome | null {
  if (nav.pendingStep === null) return null;
  if (merged.remoteStatus === "loading") return null;
  if (merged.remoteStatus === "failed") {
    return { nav: { ...nav, pendingStep: null }, action: { kind: "none" } };
  }
  return stepThreadFind({ ...nav, pendingStep: null }, merged, nav.pendingStep);
}

/** Returns the 0-based active match index in `entries` for `nav`, or `null` when unpositioned. */
export function activeFindIndex(nav: FindNavState, entries: readonly ThreadFindEntry[]): number | null {
  if (nav.activeKey === null) return null;
  const idx = findEntryIndexByKey(entries, nav.activeKey);
  return idx >= 0 ? idx : null;
}

/** Clamps a numeric match index to `[0, total - 1]`, or `null` when there are no matches or unpositioned (`< 0`). */
export function clampFindIndex(current: number, total: number): number | null {
  if (total <= 0) return null;
  if (!Number.isFinite(current) || current < 0) return null;
  return Math.min(Math.floor(current), total - 1);
}

/** Computes the wrapped next index when stepping forward (`+1`) or backward (`-1`). */
export function stepFindIndex(current: number, total: number, step: number): number | null {
  if (total <= 0) return null;
  if (!Number.isFinite(current) || current < 0) {
    return step >= 0 ? 0 : total - 1;
  }
  const clamped = Math.min(Math.floor(current), total - 1);
  return (((clamped + step) % total) + total) % total;
}

/** Finds the position of a newly loaded item/row key inside the merged entries list. */
export function findEntryIndexByKey(entries: readonly ThreadFindEntry[], key: string): number {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.kind === "local" && entry.rowKey === key) return i;
    if (entry.kind === "remote" && entry.itemId === key) return i;
  }
  return -1;
}
