// Pure in-thread ⌘F search & navigation coordinator for a unidirectional contiguous suffix `[oldestLoadedOrdinal .. latest]`.
// Combines loaded visible rows (`local`, newest-first) with Host `thread.search` paginated hits strictly older than
// `oldestLoadedOrdinal` (`remote`, newest-ordinal-first), handling deduplication, stepping, pagination, failure retry,
// rollback/reconnect invalidation, and overlong query notices. Zero NSH imports for direct `node:test` verification.
import { IN_THREAD_SEARCH_DEFAULT_RESULTS, THREAD_SEARCH_QUERY_MAX, type ThreadSearchHit } from "@suco/protocol/client";

export const THREAD_FIND_DEBOUNCE_MS = 150;
export const THREAD_FIND_REMOTE_LIMIT = IN_THREAD_SEARCH_DEFAULT_RESULTS;

export interface LocalFindMatch {
  readonly kind: "local";
  readonly rowIndex: number;
  readonly rowKey: string;
  /** Comparable history ordinal for this local row (enables exact interleaved ordering around loaded remote hits). */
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
  /** Strictly decreasing `beforeOrdinal` cursor for the next older page request, if any. */
  readonly nextBeforeOrdinal: number | undefined;
  /** Initial `beforeOrdinal` upper bound covered by this search (events >= it do not invalidate older results). */
  readonly topBeforeOrdinal: number | undefined;
  /** Cursor of the last dispatched request (prevents duplicate requests and enables exact failure retry). */
  readonly lastRequestedBeforeOrdinal: number | undefined;
  /** Whether at least one remote request has been dispatched for `query`. */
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
  topBeforeOrdinal: undefined,
  lastRequestedBeforeOrdinal: undefined,
  hasRequested: false,
  error: null,
};

/** True when `query.trim()` exceeds Host's `THREAD_SEARCH_QUERY_MAX` (200 UTF-16 units). */
export function isRemoteQueryTooLong(query: string): boolean {
  return query.trim().length > THREAD_SEARCH_QUERY_MAX;
}

/** Computes initial Host `thread.search` parameters for unloaded older history, or `null` when not applicable. */
export function shouldQueryRemoteHistory(params: {
  readonly query: string;
  readonly hasMore: boolean;
  readonly oldestLoadedOrdinal: number | null;
}): { readonly query: string; readonly beforeOrdinal: number | undefined } | null {
  if (!params.hasMore) return null;
  const trimmed = params.query.trim();
  if (trimmed === "" || trimmed.length > THREAD_SEARCH_QUERY_MAX) return null;
  const beforeOrdinal =
    params.oldestLoadedOrdinal !== null && params.oldestLoadedOrdinal > 0 ? params.oldestLoadedOrdinal : undefined;
  return { query: trimmed, beforeOrdinal };
}

/**
 * Computes the strictly-advancing `beforeOrdinal` for the next older remote search page, or `null` when
 * exhausted, already loading, or waiting on an explicit user `retry`.
 */
export function nextRemotePageParams(params: {
  readonly remote: RemoteFindState;
  readonly query: string;
  readonly hasMoreHistory: boolean;
  readonly oldestLoadedOrdinal: number | null;
  readonly retry?: boolean;
}): { readonly query: string; readonly beforeOrdinal: number | undefined } | null {
  if (!params.hasMoreHistory) return null;
  const trimmed = params.query.trim();
  if (trimmed === "" || trimmed.length > THREAD_SEARCH_QUERY_MAX) return null;

  const r = params.remote;
  if (r.query !== trimmed || !r.hasRequested) {
    return shouldQueryRemoteHistory({
      query: trimmed,
      hasMore: params.hasMoreHistory,
      oldestLoadedOrdinal: params.oldestLoadedOrdinal,
    });
  }
  if (r.status === "loading") return null;
  if (r.status === "failed") {
    if (!params.retry) return null;
    if (r.topBeforeOrdinal === undefined) {
      // Coverage was invalidated (e.g. reconnect) while failed: rebuild from the current loaded lower bound.
      return shouldQueryRemoteHistory({
        query: trimmed,
        hasMore: params.hasMoreHistory,
        oldestLoadedOrdinal: params.oldestLoadedOrdinal,
      });
    }
    // Explicit retry re-issues the exact failed cursor without advancing past it.
    return { query: trimmed, beforeOrdinal: r.lastRequestedBeforeOrdinal };
  }
  if (!r.hasMore) return null;

  let nextCursor = r.nextBeforeOrdinal;
  if (params.oldestLoadedOrdinal !== null && params.oldestLoadedOrdinal > 0) {
    nextCursor =
      nextCursor === undefined ? params.oldestLoadedOrdinal : Math.min(nextCursor, params.oldestLoadedOrdinal);
  }
  if (nextCursor === undefined || nextCursor <= 1) return null;
  if (r.lastRequestedBeforeOrdinal !== undefined && nextCursor >= r.lastRequestedBeforeOrdinal) {
    return null;
  }
  return { query: trimmed, beforeOrdinal: nextCursor };
}

/** Transitions remote search state when dispatching a Host `thread.search` request (initial or next older page). */
export function beginRemoteFind(prev: RemoteFindState, query: string, beforeOrdinal?: number): RemoteFindState {
  const trimmed = query.trim();
  const keepPrevious = prev.query === trimmed && prev.topBeforeOrdinal !== undefined;
  return {
    query: trimmed,
    seq: prev.seq + 1,
    status: "loading",
    hits: keepPrevious ? prev.hits : [],
    hasMore: keepPrevious ? prev.hasMore : false,
    nextBeforeOrdinal: keepPrevious ? prev.nextBeforeOrdinal : undefined,
    topBeforeOrdinal: keepPrevious ? prev.topBeforeOrdinal : beforeOrdinal,
    lastRequestedBeforeOrdinal: beforeOrdinal,
    hasRequested: true,
    error: null,
  };
}

/**
 * Applies a successful Host `thread.search` response, discarding stale/out-of-order replies, merging
 * deduplicated hits (replacing hits inside the fetched range so edited/deleted items never linger), and
 * advancing `nextBeforeOrdinal` strictly downward.
 */
export function completeRemoteFind(
  current: RemoteFindState,
  seq: number,
  query: string,
  result: { readonly hits: readonly ThreadSearchHit[]; readonly hasMore: boolean },
): RemoteFindState {
  if (current.seq !== seq || current.query !== query.trim()) return current;

  const upper = current.lastRequestedBeforeOrdinal ?? Infinity;
  let pageLowestOrdinal: number | undefined;
  for (const h of result.hits) {
    if (pageLowestOrdinal === undefined || h.ordinal < pageLowestOrdinal) pageLowestOrdinal = h.ordinal;
  }

  const advanced = pageLowestOrdinal !== undefined && pageLowestOrdinal < upper;
  const hasMore = result.hasMore && advanced && pageLowestOrdinal !== undefined && pageLowestOrdinal > 1;
  const coveredStart = hasMore && pageLowestOrdinal !== undefined ? pageLowestOrdinal : 1;

  const seen = new Set<string>();
  const mergedHits: ThreadSearchHit[] = [];
  for (const h of current.hits) {
    if (h.ordinal >= coveredStart && h.ordinal < upper) continue;
    if (!seen.has(h.itemId)) {
      seen.add(h.itemId);
      mergedHits.push(h);
    }
  }
  for (const h of result.hits) {
    if (!seen.has(h.itemId)) {
      seen.add(h.itemId);
      mergedHits.push(h);
    }
  }
  mergedHits.sort((a, b) => b.ordinal - a.ordinal);

  const nextBeforeOrdinal =
    pageLowestOrdinal !== undefined
      ? current.nextBeforeOrdinal === undefined
        ? pageLowestOrdinal
        : Math.min(current.nextBeforeOrdinal, pageLowestOrdinal)
      : current.nextBeforeOrdinal;

  return {
    ...current,
    status: "ready",
    hits: mergedHits,
    hasMore,
    nextBeforeOrdinal,
    error: null,
  };
}

/**
 * Applies a failed Host `thread.search` response, discarding stale rejections while preserving all
 * already-fetched `hits`, `hasMore`, and `nextBeforeOrdinal` so explicit retry works cleanly.
 */
export function failRemoteFind(current: RemoteFindState, seq: number, query: string, error: unknown): RemoteFindState {
  if (current.seq !== seq || current.query !== query.trim()) return current;
  return {
    ...current,
    status: "failed",
    error,
  };
}

export interface InvalidateRemoteFindOptions {
  /** Inclusive lower bound ordinal of the mutated range `[fromOrdinal, Infinity)` (`>= 1`). */
  readonly fromOrdinal: number;
  /** True on rollback (all items `>= fromOrdinal` deleted): drops cached hits with `ordinal >= fromOrdinal`. */
  readonly dropHitsFrom?: boolean;
  /** Optional mutated item id whose cached hit should be dropped immediately. */
  readonly itemId?: string;
}

/**
 * Invalidates cached remote search results when rollbacks, edits in unloaded history, or reconnect snapshots
 * affect ordinals `< topBeforeOrdinal` while `⌘F` stays open:
 * - Events strictly at or above `topBeforeOrdinal` (e.g. new live messages at the tail) leave older remote
 *   results completely untouched (returns exact same reference, zero RPC churn).
 * - Rollbacks (`dropHitsFrom: true`) drop hits `>= fromOrdinal` while preserving older hits and canceling only
 *   an overlapping in-flight request (`(lastRequestedBeforeOrdinal ?? Infinity) > fromOrdinal`).
 * - Reconnects / non-rollback mutations overlapping `< topBeforeOrdinal` mark remote coverage stale for refresh
 *   while preserving failed state (never auto-retrying failures).
 */
export function invalidateRemoteFind(current: RemoteFindState, options: InvalidateRemoteFindOptions): RemoteFindState {
  if (current.query === "" || !current.hasRequested) return current;
  const from = Number.isFinite(options.fromOrdinal) ? Math.max(1, Math.floor(options.fromOrdinal)) : 1;

  let nextHits = current.hits;
  let hitsChanged = false;
  if (options.dropHitsFrom === true || options.itemId !== undefined) {
    const filtered = current.hits.filter((h) => {
      if (options.dropHitsFrom === true && h.ordinal >= from) return false;
      if (options.itemId !== undefined && h.itemId === options.itemId) return false;
      return true;
    });
    if (filtered.length !== current.hits.length) {
      nextHits = filtered;
      hitsChanged = true;
    }
  }

  const searchedUpper = current.topBeforeOrdinal ?? Infinity;
  const overlapsSearched = from < searchedUpper;
  const inFlightUpper = current.lastRequestedBeforeOrdinal ?? Infinity;
  const cancelsInFlight = current.status === "loading" && inFlightUpper > from;
  const clampsFailedCursor =
    current.status === "failed" &&
    options.dropHitsFrom === true &&
    current.lastRequestedBeforeOrdinal !== undefined &&
    current.lastRequestedBeforeOrdinal > from;

  if (!overlapsSearched && !hitsChanged && !cancelsInFlight && !clampsFailedCursor) {
    return current;
  }

  if (options.dropHitsFrom === true) {
    // Preserve `undefined` when coverage was already invalidated (e.g. by an earlier reconnect) so a rollback
    // cannot resurrect a stale coverage bound and cause retry to skip re-verifying the unloaded range.
    const nextTop = current.topBeforeOrdinal !== undefined ? Math.min(current.topBeforeOrdinal, from) : undefined;
    const nextCursor =
      current.nextBeforeOrdinal !== undefined && current.nextBeforeOrdinal > from ? from : current.nextBeforeOrdinal;
    return {
      ...current,
      seq: cancelsInFlight ? current.seq + 1 : current.seq,
      status: cancelsInFlight ? "idle" : current.status,
      hits: nextHits,
      topBeforeOrdinal: nextTop,
      nextBeforeOrdinal: nextCursor,
      hasRequested: cancelsInFlight ? false : current.hasRequested,
      lastRequestedBeforeOrdinal: cancelsInFlight
        ? undefined
        : clampsFailedCursor
          ? from
          : current.lastRequestedBeforeOrdinal,
      error: cancelsInFlight ? null : current.error,
    };
  }

  // Reconnect or edit overlapping unloaded history: keep hits until refreshed, invalidate cursor for fresh query.
  const preserveFailed = current.status === "failed";
  return {
    ...current,
    seq: cancelsInFlight ? current.seq + 1 : current.seq,
    status: preserveFailed ? "failed" : "idle",
    hits: nextHits,
    hasMore: true,
    nextBeforeOrdinal: undefined,
    topBeforeOrdinal: undefined,
    hasRequested: preserveFailed,
    lastRequestedBeforeOrdinal: preserveFailed ? current.lastRequestedBeforeOrdinal : undefined,
    error: preserveFailed ? current.error : null,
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
    topBeforeOrdinal: undefined,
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
  /** True when the total count is a lower bound (remote still loading, failed, query too long, or more pages exist). */
  readonly hasMoreMatches: boolean;
  /** True when stepping past the current remote tail can fetch another older Host page. */
  readonly canFetchNextRemotePage: boolean;
  /** True when `query.trim().length > THREAD_SEARCH_QUERY_MAX` while unloaded history exists. */
  readonly queryTooLong: boolean;
  readonly remoteStatus: RemoteFindStatus;
  readonly remoteError: unknown | null;
}

/**
 * Merges loaded visible matches (`local`, newest-first) with unloaded older Host `thread.search` matches
 * (`remote`, newest-ordinal-first), deduplicating any hit already inside the loaded contiguous suffix
 * (`ordinal >= oldestLoadedOrdinal`), present in `loadedItemIds`, or dismissed as collapsed/invisible after loading.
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
  const olderRemoteEntries: RemoteFindMatch[] = [];

  if (remoteAligned) {
    const seenRemoteIds = new Set<string>();
    for (const hit of input.remote.hits) {
      if (seenRemoteIds.has(hit.itemId)) continue;
      if (input.dismissedRemoteIds?.has(hit.itemId)) continue;
      if (input.loadedItemIds.has(hit.itemId) || localKeys.has(hit.itemId)) continue;
      if (input.oldestLoadedOrdinal !== null && hit.ordinal >= input.oldestLoadedOrdinal) continue;
      seenRemoteIds.add(hit.itemId);
      olderRemoteEntries.push({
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
      canFetchNextRemotePage);

  return {
    entries: [...input.localMatches, ...olderRemoteEntries],
    localCount: input.localMatches.length,
    remoteCount: olderRemoteEntries.length,
    hasMoreMatches,
    canFetchNextRemotePage,
    queryTooLong,
    remoteStatus,
    remoteError: remoteAligned && input.remote.status === "failed" ? input.remote.error : null,
  };
}

// ---------- Stable key/ordinal navigation state machine ----------

export interface FindNavState {
  /** Stable key of currently active entry (`rowKey` for local, `itemId` for remote), or `null` if unpositioned. */
  readonly activeKey: string | null;
  readonly phase: "unpositioned" | "local" | "remote";
  /** Ordinal of the last remote candidate stepped onto (preserved even if that candidate became invisible on load). */
  readonly lastRemoteOrdinal: number | null;
  /** Queued navigation direction while waiting for a remote page fetch. */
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

function entryOrdinal(entry: ThreadFindEntry): number {
  if (entry.kind === "remote") return entry.ordinal;
  return entry.ordinal ?? Number.POSITIVE_INFINITY;
}

function requestTailPageOrWrap(
  nav: FindNavState,
  merged: MergedThreadFindResult,
  step: 1 | -1,
  wrapIndex: number | null,
): ThreadFindStepOutcome {
  if (merged.remoteStatus === "loading") {
    return { nav: { ...nav, pendingStep: step }, action: { kind: "none" } };
  }
  if (merged.canFetchNextRemotePage) {
    return { nav: { ...nav, pendingStep: step }, action: { kind: "fetch_next_remote_page" } };
  }
  if (merged.remoteStatus === "failed") {
    return { nav: { ...nav, pendingStep: null }, action: { kind: "none" } };
  }
  if (wrapIndex !== null && merged.entries[wrapIndex]) {
    return landOnEntry(nav, merged.entries[wrapIndex]!, wrapIndex);
  }
  return { nav: { ...nav, pendingStep: null }, action: { kind: "none" } };
}

/**
 * Advances the stable find cursor by `step` (`+1` older / `-1` newer):
 * - When stepping past the tail while more older remote pages exist or are loading, preserves `pendingStep`
 *   and requests the next remote page instead of wrapping modulo.
 * - When the previously visited remote candidate became invisible/collapsed after load (`activeKey === null`,
 *   `phase === "remote"`), resumes across the full ordered local + remote list around `lastRemoteOrdinal`.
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
    if (step > 0) {
      return requestTailPageOrWrap(nav, merged, 1, 0);
    }
    // Wrapping backward (-1) from the newest match lands on the oldest currently known entry.
    return landOnEntry(nav, entries[entries.length - 1]!, entries.length - 1);
  }

  // Case 2: Previous remote candidate loaded and disappeared (collapsed/invisible) -> resume around `lastRemoteOrdinal`.
  if (nav.phase === "remote" && nav.lastRemoteOrdinal !== null) {
    const curOrd = nav.lastRemoteOrdinal;
    if (step > 0) {
      for (let i = 0; i < entries.length; i++) {
        if (entryOrdinal(entries[i]!) < curOrd) {
          return landOnEntry(nav, entries[i]!, i);
        }
      }
      return requestTailPageOrWrap(nav, merged, 1, entries.length > 0 ? 0 : null);
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entryOrdinal(entries[i]!) > curOrd) {
        return landOnEntry(nav, entries[i]!, i);
      }
    }
    return entries.length > 0
      ? landOnEntry(nav, entries[entries.length - 1]!, entries.length - 1)
      : { nav: { ...nav, pendingStep: null }, action: { kind: "none" } };
  }

  // Case 3: Unpositioned (e.g. 0 local hits, waiting for or standing before remote hits).
  if (entries.length === 0) {
    return requestTailPageOrWrap(nav, merged, step, null);
  }
  const targetIdx = step > 0 ? 0 : entries.length - 1;
  return landOnEntry(nav, entries[targetIdx]!, targetIdx);
}

/**
 * Reconciles `nav` after an on-demand `loadUntil` completes for a jumped remote candidate:
 * - If the target mapped to a visible local row (`resolvedRowKey` is in `merged.entries`, including when multiple
 *   remote hits merged into the same episode row), pins `activeKey = resolvedRowKey` so Next moves directly to
 *   the following entry without revisiting or skipping.
 * - If the target is invisible/collapsed after load (`resolvedRowKey === null` or absent from `merged.entries`),
 *   records `targetItemId` in `dismissedRemoteIds`, clears `activeKey`, and retains `phase = "remote"` +
 *   `lastRemoteOrdinal = targetOrdinal` so the next navigation cleanly lands on the next candidate.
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
 * Resumes a deferred `pendingStep` once a remote page request settles:
 * - On `"ready"`: advances once in the saved direction (never auto-chaining unbounded remote fetches).
 * - On `"failed"`: clears `pendingStep` without wrapping or auto-retrying so the user sees the error and may retry.
 */
export function resumePendingFindStep(nav: FindNavState, merged: MergedThreadFindResult): ThreadFindStepOutcome | null {
  if (nav.pendingStep === null) return null;
  if (merged.remoteStatus === "loading") return null;
  if (merged.remoteStatus === "failed") {
    return { nav: { ...nav, pendingStep: null }, action: { kind: "none" } };
  }
  const outcome = stepThreadFind({ ...nav, pendingStep: null }, merged, nav.pendingStep);
  if (outcome.action.kind === "fetch_next_remote_page") {
    return { nav: { ...nav, pendingStep: null }, action: { kind: "none" } };
  }
  return outcome;
}

/** Returns the 0-based active match index in `entries` for `nav`, or `null` when unpositioned. */
export function activeFindIndex(nav: FindNavState, entries: readonly ThreadFindEntry[]): number | null {
  if (nav.activeKey === null) return null;
  const idx = findEntryIndexByKey(entries, nav.activeKey);
  return idx >= 0 ? idx : null;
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
