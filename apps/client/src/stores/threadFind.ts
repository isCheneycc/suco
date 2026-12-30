// Pure in-thread ⌘F search & navigation coordinator combining loaded visible rows (`local`) with Host
// `thread.search` paginated hits from unloaded history (`remote`). Explicitly tracks searched ordinal intervals
// (`searchedRanges`) so detached windows represent unqueried gaps on both sides of the loaded window, fill
// crossed gaps before landing in either direction, preserve nearest-hit ordering and failure retry, and bound
// per-step gap filling to prevent unbounded RPC loops. Zero NSH imports for direct `node:test` verification.
import { IN_THREAD_SEARCH_DEFAULT_RESULTS, THREAD_SEARCH_QUERY_MAX, type ThreadSearchHit } from "@suco/protocol/client";

export const THREAD_FIND_DEBOUNCE_MS = 150;
export const THREAD_FIND_REMOTE_LIMIT = IN_THREAD_SEARCH_DEFAULT_RESULTS;
/** Maximum consecutive automatic gap-fill RPCs chained from a single user navigation step (prevents unbounded loops). */
export const MAX_FIND_GAP_FILL_PAGES = 4;

/** Half-open ordinal interval `[start, end)` (`start >= 1`, `end` is integer `> start` or `Infinity`). */
export interface OrdinalRange {
  readonly start: number;
  readonly end: number;
}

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
  /** True once remote search has queried from the real newest tail (`beforeOrdinal: undefined`). */
  readonly coveredTop?: boolean;
  /** Sorted, coalesced half-open ordinal intervals `[start, end)` already searched on Host for `query`. */
  readonly searchedRanges?: readonly OrdinalRange[];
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
  coveredTop: false,
  searchedRanges: [],
  error: null,
};

function mergeOrdinalRanges(ranges: readonly OrdinalRange[]): readonly OrdinalRange[] {
  const valid = ranges.filter((r) => r.start >= 1 && r.end > r.start);
  if (valid.length <= 1) return valid;
  const sorted = valid.toSorted((a, b) => a.start - b.start || a.end - b.end);
  const out: OrdinalRange[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i]!;
    const prev = out[out.length - 1]!;
    if (next.start <= prev.end) {
      out[out.length - 1] = { start: prev.start, end: Math.max(prev.end, next.end) };
    } else {
      out.push(next);
    }
  }
  return out;
}

function addOrdinalRange(ranges: readonly OrdinalRange[], added: OrdinalRange): readonly OrdinalRange[] {
  if (added.end <= added.start) return ranges;
  return mergeOrdinalRanges([...ranges, { start: Math.max(1, added.start), end: added.end }]);
}

function subtractOrdinalRanges(
  domain: readonly OrdinalRange[],
  covered: readonly OrdinalRange[],
): readonly OrdinalRange[] {
  if (domain.length === 0) return [];
  const mergedDomain = mergeOrdinalRanges(domain);
  if (covered.length === 0) return mergedDomain;
  const mergedCovered = mergeOrdinalRanges(covered);
  const remaining: OrdinalRange[] = [];
  for (const seg of mergedDomain) {
    let cursor = seg.start;
    for (const cov of mergedCovered) {
      if (cov.end <= cursor) continue;
      if (cov.start >= seg.end) break;
      if (cov.start > cursor) {
        remaining.push({ start: cursor, end: Math.min(cov.start, seg.end) });
      }
      cursor = Math.max(cursor, cov.end);
      if (cursor >= seg.end) break;
    }
    if (cursor < seg.end) {
      remaining.push({ start: cursor, end: seg.end });
    }
  }
  return remaining;
}

function effectiveSearchedRanges(remote: RemoteFindState): readonly OrdinalRange[] {
  if (remote.searchedRanges !== undefined) return remote.searchedRanges;
  if (!remote.hasRequested) return [];
  const upper = remote.coveredTop ? Infinity : remote.lastRequestedBeforeOrdinal;
  if (upper === undefined) return [];
  if (!remote.hasMore) return [{ start: 1, end: upper }];
  if (remote.nextBeforeOrdinal !== undefined && remote.nextBeforeOrdinal < upper) {
    return [{ start: Math.max(1, remote.nextBeforeOrdinal), end: upper }];
  }
  return [];
}

/**
 * Computes unqueried remote ordinal intervals outside the currently loaded window, sorted descending by `end`
 * (newest gap first). Returns empty array when all unloaded regions have been searched.
 */
export function unqueriedRemoteRanges(params: {
  readonly remote: RemoteFindState;
  readonly query: string;
  readonly hasMoreHistory: boolean;
  readonly oldestLoadedOrdinal: number | null;
  readonly hasNewerHistory?: boolean;
  readonly newestLoadedOrdinal?: number | null;
}): readonly OrdinalRange[] {
  const trimmed = params.query.trim();
  const hasNewer = params.hasNewerHistory === true;
  if (trimmed === "" || trimmed.length > THREAD_SEARCH_QUERY_MAX) return [];
  if (!params.hasMoreHistory && !hasNewer) return [];

  const domain: OrdinalRange[] = [];
  if (hasNewer) {
    const start =
      params.newestLoadedOrdinal !== undefined && params.newestLoadedOrdinal !== null && params.newestLoadedOrdinal >= 1
        ? params.newestLoadedOrdinal + 1
        : 1;
    domain.push({ start, end: Infinity });
  }
  if (params.hasMoreHistory) {
    if (params.oldestLoadedOrdinal !== null) {
      if (params.oldestLoadedOrdinal > 1) {
        domain.push({ start: 1, end: params.oldestLoadedOrdinal });
      }
    } else {
      domain.push({ start: 1, end: Infinity });
    }
  }
  if (domain.length === 0) return [];

  const covered = params.remote.query === trimmed ? effectiveSearchedRanges(params.remote) : [];
  return subtractOrdinalRanges(domain, covered).toSorted((a, b) => b.end - a.end || b.start - a.start);
}

/** True when `query.trim()` exceeds Host's `THREAD_SEARCH_QUERY_MAX` (200 UTF-16 units) (S3). */
export function isRemoteQueryTooLong(query: string): boolean {
  return query.trim().length > THREAD_SEARCH_QUERY_MAX;
}

/** Computes initial Host `thread.search` parameters for unloaded history, or `null` when not applicable. */
export function shouldQueryRemoteHistory(params: {
  query: string;
  hasMore: boolean;
  oldestLoadedOrdinal: number | null;
  hasNewer?: boolean;
}): { query: string; beforeOrdinal: number | undefined } | null {
  const hasUnloaded = params.hasMore || params.hasNewer === true;
  if (!hasUnloaded) return null;
  const trimmed = params.query.trim();
  if (trimmed === "" || trimmed.length > THREAD_SEARCH_QUERY_MAX) return null;
  // When detached from the live tail (`hasNewer`), search from the real newest end downward so newer
  // unloaded pages (`> newestLoadedOrdinal`) are included alongside older unloaded pages.
  if (params.hasNewer === true) {
    return { query: trimmed, beforeOrdinal: undefined };
  }
  const beforeOrdinal =
    params.oldestLoadedOrdinal !== null && params.oldestLoadedOrdinal > 0 ? params.oldestLoadedOrdinal : undefined;
  return { query: trimmed, beforeOrdinal };
}

/**
 * True when a previously attached `⌘F` search (`beforeOrdinal: oldestLoadedOrdinal`) later detached from the
 * live tail (e.g. after `reader.seek`) and needs a top-down query to cover the now-unloaded newer region.
 */
export function needsRemoteTopRefresh(params: {
  remote: RemoteFindState;
  query: string;
  hasNewerHistory: boolean;
}): boolean {
  if (!params.hasNewerHistory) return false;
  const trimmed = params.query.trim();
  if (trimmed === "" || trimmed.length > THREAD_SEARCH_QUERY_MAX) return false;
  const r = params.remote;
  return (
    r.query === trimmed && r.hasRequested && r.coveredTop !== true && r.status !== "loading" && r.status !== "failed"
  );
}

/**
 * True when an active remote search needs a debounced refresh because either:
 * - a detached window's top range `[.., Infinity)` is uncovered (`needsRemoteTopRefresh`), or
 * - an overlapping in-flight request was invalidated (`status === "idle"` with `hasRequested`) while unloaded history remains.
 * Never returns `true` while `"loading"` or `"failed"` (preserves explicit error retry without auto-looping).
 */
export function needsRemoteFindRefresh(params: {
  readonly remote: RemoteFindState;
  readonly query: string;
  readonly hasMoreHistory: boolean;
  readonly hasNewerHistory?: boolean;
}): boolean {
  const hasNewer = params.hasNewerHistory === true;
  if (!params.hasMoreHistory && !hasNewer) return false;
  const trimmed = params.query.trim();
  if (trimmed === "" || trimmed.length > THREAD_SEARCH_QUERY_MAX) return false;
  const r = params.remote;
  if (r.query !== trimmed || !r.hasRequested) return false;
  if (r.status === "loading" || r.status === "failed") return false;
  if (hasNewer && r.coveredTop !== true) return true;
  return r.status === "idle";
}

/**
 * Computes the strictly-advancing `beforeOrdinal` for the next remote search page (M8 Scenario 4 / M9 / M4).
 * Uses `unqueriedRemoteRanges` so both attached and detached windows never skip unloaded newer matches above
 * `newestLoadedOrdinal` and stop once all unloaded regions are covered.
 */
export function nextRemotePageParams(params: {
  remote: RemoteFindState;
  query: string;
  hasMoreHistory: boolean;
  oldestLoadedOrdinal: number | null;
  hasNewerHistory?: boolean;
  newestLoadedOrdinal?: number | null;
  retry?: boolean;
}): { query: string; beforeOrdinal: number | undefined } | null {
  const trimmed = params.query.trim();
  const hasNewer = params.hasNewerHistory === true;
  const hasUnloaded = params.hasMoreHistory || hasNewer;
  if (!hasUnloaded || trimmed === "" || trimmed.length > THREAD_SEARCH_QUERY_MAX) return null;
  const r = params.remote;
  if (r.query !== trimmed) {
    return shouldQueryRemoteHistory({
      query: trimmed,
      hasMore: params.hasMoreHistory,
      hasNewer,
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
      hasNewer,
      oldestLoadedOrdinal: params.oldestLoadedOrdinal,
    });
  }

  const gaps = unqueriedRemoteRanges({
    remote: r,
    query: trimmed,
    hasMoreHistory: params.hasMoreHistory,
    oldestLoadedOrdinal: params.oldestLoadedOrdinal,
    hasNewerHistory: hasNewer,
    newestLoadedOrdinal: params.newestLoadedOrdinal,
  });
  if (gaps.length === 0) return null;
  const topGap = gaps[0]!;
  const beforeOrdinal = topGap.end === Infinity ? undefined : topGap.end;
  // Strict monotonicity guard against re-issuing an identical completed cursor.
  if (
    beforeOrdinal !== undefined &&
    r.lastRequestedBeforeOrdinal !== undefined &&
    beforeOrdinal === r.lastRequestedBeforeOrdinal
  ) {
    return null;
  }
  return { query: trimmed, beforeOrdinal };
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
    coveredTop: sameQuery ? Boolean(prev.coveredTop) : false,
    searchedRanges: sameQuery ? (prev.searchedRanges ?? []) : [],
    error: null,
  };
}

/**
 * Applies a successful Host `thread.search` response, discarding stale/out-of-order replies, merging
 * deduplicated hits, and recording the exact searched ordinal interval `[low, upper)` (or `[1, upper)` when
 * exhausted/stalled) in `searchedRanges` (M8/M9/M4).
 */
export function completeRemoteFind(
  current: RemoteFindState,
  seq: number,
  query: string,
  result: { hits: readonly ThreadSearchHit[]; hasMore: boolean },
): RemoteFindState {
  if (current.seq !== seq || current.query !== query.trim()) return current;

  const upper = current.lastRequestedBeforeOrdinal ?? Infinity;
  let pageLowestOrdinal: number | undefined;
  for (const h of result.hits) {
    if (pageLowestOrdinal === undefined || h.ordinal < pageLowestOrdinal) pageLowestOrdinal = h.ordinal;
  }

  const advanced = pageLowestOrdinal !== undefined && pageLowestOrdinal < upper;
  const coveredRange: OrdinalRange =
    result.hasMore && advanced && pageLowestOrdinal !== undefined && pageLowestOrdinal > 1
      ? { start: pageLowestOrdinal, end: upper }
      : { start: 1, end: upper };

  // Preserve previously fetched hits outside `coveredRange`, and replace hits inside `coveredRange`
  // with this authoritative page so rolled-back or edited items never linger as ghost matches.
  const seen = new Set<string>();
  const mergedHits: ThreadSearchHit[] = [];
  for (const h of current.hits) {
    if (h.ordinal >= coveredRange.start && h.ordinal < coveredRange.end) continue;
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

  const searchedRanges = addOrdinalRange(current.searchedRanges ?? [], coveredRange);

  const nextCoveredTop = Boolean(current.coveredTop || current.lastRequestedBeforeOrdinal === undefined);
  const highestUnsearched = subtractOrdinalRanges([{ start: 1, end: Infinity }], searchedRanges).toSorted(
    (a, b) => b.end - a.end,
  )[0];
  const hasMore =
    highestUnsearched !== undefined &&
    (highestUnsearched.end !== Infinity || !nextCoveredTop) &&
    (nextCoveredTop ? highestUnsearched.end > 1 : highestUnsearched.end < upper || result.hasMore);

  let nextBefore: number | undefined;
  if (highestUnsearched !== undefined && highestUnsearched.end !== Infinity) {
    nextBefore = highestUnsearched.end;
  } else if (pageLowestOrdinal !== undefined) {
    nextBefore =
      current.nextBeforeOrdinal === undefined
        ? pageLowestOrdinal
        : Math.min(current.nextBeforeOrdinal, pageLowestOrdinal);
  } else {
    nextBefore = current.nextBeforeOrdinal;
  }

  return {
    ...current,
    status: "ready",
    hits: mergedHits,
    hasMore: searchedRanges.some((r) => r.start === 1 && r.end === Infinity)
      ? false
      : result.hasMore
        ? advanced && (nextBefore ?? 0) > 1
        : hasMore && searchedRanges.every((r) => !(r.start === 1 && r.end >= upper)),
    nextBeforeOrdinal: nextBefore,
    coveredTop: nextCoveredTop,
    searchedRanges,
    error: null,
  };
}

/**
 * Applies a failed Host `thread.search` response, discarding stale rejections while PRESERVING
 * all already-fetched `hits`, `hasMore`, `nextBeforeOrdinal`, and `searchedRanges` so retry works cleanly (M8 #5).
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
  /** True on rollback (all items `>= fromOrdinal` deleted): drops all cached hits with `ordinal >= fromOrdinal`. */
  readonly dropHitsFrom?: boolean;
  /** Optional mutated item id whose cached hit should be dropped immediately (e.g. edited/re-recorded message). */
  readonly itemId?: string;
}

function sameOrdinalRanges(a: readonly OrdinalRange[], b: readonly OrdinalRange[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.start !== b[i]!.start || a[i]!.end !== b[i]!.end) return false;
  }
  return true;
}

/**
 * Invalidates cached remote search coverage (and affected hits) across `[fromOrdinal, Infinity)` when background
 * persisted messages, rollbacks, or reconnect snapshots mutate unloaded history while `⌘F` stays open:
 * - Preserves unaffected hits and covered intervals strictly `< fromOrdinal`.
 * - Cancels (`seq++`, `status: "idle"`) an in-flight RPC ONLY if its search upper bound overlaps `[fromOrdinal, Infinity)`,
 *   preventing stale responses from writing back outdated coverage or deleted hits.
 * - Preserves `"failed"` state so failed requests never auto-retry; clamps a rolled-back failed cursor so manual Retry
 *   re-queries cleanly from the surviving top.
 * - Returns `current` unchanged (reference-equal) when nothing in `current` overlaps `[fromOrdinal, Infinity)`.
 */
export function invalidateRemoteFind(current: RemoteFindState, options: InvalidateRemoteFindOptions): RemoteFindState {
  if (current.query === "" || !current.hasRequested) return current;
  const from = Number.isFinite(options.fromOrdinal) ? Math.max(1, Math.floor(options.fromOrdinal)) : 1;

  const prevRanges = effectiveSearchedRanges(current);
  const nextRanges = subtractOrdinalRanges(prevRanges, [{ start: from, end: Infinity }]);
  const rangesChanged = !sameOrdinalRanges(prevRanges, nextRanges) || current.coveredTop === true;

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

  const inFlightUpper = current.lastRequestedBeforeOrdinal ?? Infinity;
  const cancelsInFlight = current.status === "loading" && inFlightUpper > from;
  const clampsFailedCursor =
    current.status === "failed" &&
    options.dropHitsFrom === true &&
    current.lastRequestedBeforeOrdinal !== undefined &&
    current.lastRequestedBeforeOrdinal > from;
  const clearsCompletedCursor =
    current.status === "ready" &&
    current.lastRequestedBeforeOrdinal !== undefined &&
    current.lastRequestedBeforeOrdinal > from;

  if (!rangesChanged && !hitsChanged && !cancelsInFlight && !clampsFailedCursor && !clearsCompletedCursor) {
    return current;
  }

  const highestUnsearched = subtractOrdinalRanges([{ start: 1, end: Infinity }], nextRanges).toSorted(
    (a, b) => b.end - a.end,
  )[0];
  const nextBeforeOrdinal =
    highestUnsearched !== undefined && highestUnsearched.end !== Infinity ? highestUnsearched.end : undefined;

  return {
    ...current,
    seq: cancelsInFlight ? current.seq + 1 : current.seq,
    status: cancelsInFlight ? "idle" : current.status,
    hits: nextHits,
    hasMore: true,
    nextBeforeOrdinal,
    lastRequestedBeforeOrdinal:
      cancelsInFlight || clampsFailedCursor || clearsCompletedCursor ? undefined : current.lastRequestedBeforeOrdinal,
    coveredTop: false,
    searchedRanges: nextRanges,
    error: cancelsInFlight ? null : current.error,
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
    coveredTop: false,
    searchedRanges: [],
    error: null,
  };
}

export interface MergeThreadFindInput {
  readonly query: string;
  readonly localMatches: readonly LocalFindMatch[];
  readonly remote: RemoteFindState;
  readonly hasMoreHistory: boolean;
  readonly oldestLoadedOrdinal: number | null;
  /** True when the loaded window is detached from the live tail (unloaded newer history exists). */
  readonly hasNewerHistory?: boolean;
  /** Highest entry ordinal currently inside the loaded window. */
  readonly newestLoadedOrdinal?: number | null;
  readonly loadedItemIds: { has(id: string): boolean };
  /** Optional remote itemIds already loaded and verified invisible/collapsed so they are not re-offered. */
  readonly dismissedRemoteIds?: { has(id: string): boolean };
}

export interface MergedThreadFindResult {
  readonly entries: readonly ThreadFindEntry[];
  readonly localCount: number;
  readonly remoteCount: number;
  /** True when the total count is a lower bound (remote still loading, failed, query too long, or unqueried gaps exist). */
  readonly hasMoreMatches: boolean;
  /** True when stepping past the current remote tail or across a gap can fetch another Host page (M9/M4). */
  readonly canFetchNextRemotePage: boolean;
  /** True when `query.trim().length > THREAD_SEARCH_QUERY_MAX` while unloaded history exists (S3). */
  readonly queryTooLong: boolean;
  readonly remoteStatus: RemoteFindStatus;
  readonly remoteError: unknown | null;
  /** Unqueried remote ordinal intervals outside the loaded window, sorted descending by `end` (M4). */
  readonly unqueriedRanges?: readonly OrdinalRange[];
  /** Loaded window bounds used to anchor unknown-ordinal local rows during gap checks. */
  readonly windowBounds?: {
    readonly oldest: number | null;
    readonly newest: number | null;
    readonly hasNewer: boolean;
  };
}

/**
 * Merges loaded visible matches (`local`, newest-first) with unloaded Host `thread.search` matches (`remote`,
 * newest-ordinal-first), deduplicating any hit already inside the loaded window (`[oldestLoadedOrdinal ..]` when
 * attached, or `[oldestLoadedOrdinal .. newestLoadedOrdinal]` when detached), present in `loadedItemIds`, or
 * dismissed as collapsed/invisible after loading. Preserves strict descending chronological order across
 * newer remote hits -> local hits -> older remote hits, and exposes `unqueriedRanges` for gap-aware stepping.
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
      unqueriedRanges: [],
    };
  }

  const hasNewer = input.hasNewerHistory === true;
  const newestLoaded = input.newestLoadedOrdinal ?? null;
  const hasUnloadedHistory = input.hasMoreHistory || hasNewer;
  const queryTooLong = hasUnloadedHistory && trimmed.length > THREAD_SEARCH_QUERY_MAX;
  const localKeys = new Set<string>();
  for (const m of input.localMatches) localKeys.add(m.rowKey);

  const remoteAligned = hasUnloadedHistory && !queryTooLong && input.remote.query === trimmed;
  const newerRemoteEntries: RemoteFindMatch[] = [];
  const olderRemoteEntries: RemoteFindMatch[] = [];

  if (remoteAligned) {
    const seenRemoteIds = new Set<string>();
    for (const hit of input.remote.hits) {
      if (seenRemoteIds.has(hit.itemId)) continue;
      if (input.dismissedRemoteIds?.has(hit.itemId)) continue;
      if (input.loadedItemIds.has(hit.itemId) || localKeys.has(hit.itemId)) continue;
      if (hasNewer) {
        if (
          input.oldestLoadedOrdinal !== null &&
          newestLoaded !== null &&
          hit.ordinal >= input.oldestLoadedOrdinal &&
          hit.ordinal <= newestLoaded
        ) {
          continue;
        }
      } else if (input.oldestLoadedOrdinal !== null && hit.ordinal >= input.oldestLoadedOrdinal) {
        continue;
      }
      seenRemoteIds.add(hit.itemId);
      const entry: RemoteFindMatch = {
        kind: "remote",
        itemId: hit.itemId,
        ordinal: hit.ordinal,
        hit,
      };
      if (hasNewer && newestLoaded !== null && hit.ordinal > newestLoaded) {
        newerRemoteEntries.push(entry);
      } else {
        olderRemoteEntries.push(entry);
      }
    }
  }

  const remoteStatus: RemoteFindStatus = !hasUnloadedHistory
    ? "ready"
    : queryTooLong
      ? "query_too_long"
      : remoteAligned
        ? input.remote.status
        : "idle";

  const unqueriedRanges =
    hasUnloadedHistory && !queryTooLong
      ? unqueriedRemoteRanges({
          remote: input.remote,
          query: trimmed,
          hasMoreHistory: input.hasMoreHistory,
          oldestLoadedOrdinal: input.oldestLoadedOrdinal,
          hasNewerHistory: hasNewer,
          newestLoadedOrdinal: newestLoaded,
        })
      : [];

  const canFetchNextRemotePage =
    !queryTooLong &&
    nextRemotePageParams({
      remote: input.remote,
      query: trimmed,
      hasMoreHistory: input.hasMoreHistory,
      oldestLoadedOrdinal: input.oldestLoadedOrdinal,
      hasNewerHistory: hasNewer,
      newestLoadedOrdinal: newestLoaded,
    }) !== null;

  const hasMoreMatches =
    hasUnloadedHistory &&
    (queryTooLong ||
      remoteStatus === "idle" ||
      remoteStatus === "loading" ||
      remoteStatus === "failed" ||
      unqueriedRanges.length > 0);

  return {
    entries: [...newerRemoteEntries, ...input.localMatches, ...olderRemoteEntries],
    localCount: input.localMatches.length,
    remoteCount: newerRemoteEntries.length + olderRemoteEntries.length,
    hasMoreMatches,
    canFetchNextRemotePage,
    queryTooLong,
    remoteStatus,
    remoteError: remoteAligned && input.remote.status === "failed" ? input.remote.error : null,
    unqueriedRanges,
    windowBounds: {
      oldest: input.oldestLoadedOrdinal,
      newest: newestLoaded,
      hasNewer,
    },
  };
}

// ---------- Stable key/ordinal navigation state machine (M8 + M9 + M4) ----------

export interface FindNavState {
  /** Stable key of currently active entry (`rowKey` for local, `itemId` for remote), or `null` if unpositioned. */
  readonly activeKey: string | null;
  readonly phase: "unpositioned" | "local" | "remote";
  /** Ordinal of the last remote candidate stepped onto (preserved even if that candidate became invisible on load). */
  readonly lastRemoteOrdinal: number | null;
  /** Queued navigation direction while waiting for a remote gap/page fetch (M9 / M4). */
  readonly pendingStep: 1 | -1 | null;
  /** Number of consecutive automatic gap-fill fetches chained for the current user step (capped at `MAX_FIND_GAP_FILL_PAGES`). */
  readonly gapFillPages?: number;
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
      gapFillPages: 0,
      dismissedRemoteIds: EMPTY_DISMISSED,
    };
  }
  return {
    activeKey: null,
    phase: "unpositioned",
    lastRemoteOrdinal: null,
    pendingStep: null,
    gapFillPages: 0,
    dismissedRemoteIds: EMPTY_DISMISSED,
  };
}

export type ThreadFindStepAction =
  | { readonly kind: "none" }
  | { readonly kind: "focus_local"; readonly entry: LocalFindMatch; readonly index: number }
  | { readonly kind: "jump_remote"; readonly entry: RemoteFindMatch; readonly index: number }
  | { readonly kind: "fetch_next_remote_page"; readonly beforeOrdinal?: number };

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
        gapFillPages: 0,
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
      gapFillPages: 0,
    },
    action: { kind: "jump_remote", entry, index },
  };
}

/**
 * Effective descending ordinal of a combined `local` / `remote` entry (R2-M2 / M4):
 * - Remote hits always carry their exact DB `ordinal`.
 * - Local hits carry their row's `ordinal` when available; when omitted in a detached window, clamps to the
 *   loaded window boundary facing `step` instead of `+Infinity`; in an attached live tail, sits at `+Infinity`.
 */
function entryOrdinalForBounds(
  entry: ThreadFindEntry,
  side: "older" | "newer",
  bounds?: MergedThreadFindResult["windowBounds"],
): number {
  if (entry.kind === "remote") return entry.ordinal;
  if (entry.ordinal !== undefined) return entry.ordinal;
  if (bounds?.hasNewer) {
    if (side === "older" && bounds.oldest !== null) return bounds.oldest;
    if (side === "newer" && bounds.newest !== null) return bounds.newest;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Finds the nearest unqueried remote gap intersecting the open ordinal span `(lowExclusive, highExclusive)`:
 * - Moving older (`direction = 1`): picks the highest gap (closest to `highExclusive`).
 * - Moving newer (`direction = -1`): picks the lowest gap (closest to `lowExclusive`).
 */
function pickGapInOpenSpan(
  gaps: readonly OrdinalRange[],
  lowExclusive: number,
  highExclusive: number,
  direction: 1 | -1,
): OrdinalRange | null {
  if (gaps.length === 0 || highExclusive <= lowExclusive + 1) return null;
  let picked: OrdinalRange | null = null;
  for (const gap of gaps) {
    const overlapStart = Math.max(gap.start, lowExclusive + 1);
    const overlapEnd = Math.min(gap.end, highExclusive);
    if (overlapStart >= overlapEnd) continue;
    if (direction > 0) {
      // `gaps` is sorted descending by `end`, so the first overlapping gap is the nearest older gap.
      return gap;
    }
    // Moving newer: continue scanning to pick the lowest (nearest newer) overlapping gap.
    picked = gap;
  }
  return picked;
}

function stepThreadFindInternal(
  nav: FindNavState,
  merged: MergedThreadFindResult,
  step: 1 | -1,
  gapFillCount: number,
): ThreadFindStepOutcome {
  const entries = merged.entries;
  const gaps = merged.unqueriedRanges ?? [];
  const bounds = merged.windowBounds;
  const currentIdx = nav.activeKey !== null ? findEntryIndexByKey(entries, nav.activeKey) : -1;

  const requestGap = (gap: OrdinalRange | null): ThreadFindStepOutcome | null => {
    if (gap === null) return null;
    if (merged.remoteStatus === "failed") {
      // Never jump across an unqueried gap whose fetch failed: stay put so the user can retry explicitly
      // while confirmed contiguous hits remain freely navigable.
      return { nav: { ...nav, pendingStep: null, gapFillPages: 0 }, action: { kind: "none" } };
    }
    if (merged.remoteStatus === "loading") {
      return {
        nav: { ...nav, pendingStep: step, gapFillPages: gapFillCount },
        action: { kind: "none" },
      };
    }
    if (!merged.canFetchNextRemotePage) return null;
    if (gapFillCount >= MAX_FIND_GAP_FILL_PAGES) {
      // Hard bound: stop auto-chaining after MAX_FIND_GAP_FILL_PAGES so massive gaps never spin unboundedly.
      return {
        nav: { ...nav, pendingStep: null, gapFillPages: 0 },
        action: { kind: "none" },
      };
    }
    return {
      nav: { ...nav, pendingStep: step, gapFillPages: gapFillCount + 1 },
      action: {
        kind: "fetch_next_remote_page",
        ...(gap.end !== Infinity ? { beforeOrdinal: gap.end } : { beforeOrdinal: undefined }),
      },
    };
  };

  // Case 1: Active key is present in `entries`.
  if (currentIdx >= 0) {
    const curEntry = entries[currentIdx]!;
    const curOrd = entryOrdinalForBounds(curEntry, step > 0 ? "older" : "newer", bounds);
    const rawNext = currentIdx + step;

    if (rawNext >= 0 && rawNext < entries.length) {
      const nextEntry = entries[rawNext]!;
      const nextOrd = entryOrdinalForBounds(nextEntry, step > 0 ? "newer" : "older", bounds);
      const low = Math.min(curOrd, nextOrd);
      const high = Math.max(curOrd, nextOrd);
      const gapReq = requestGap(pickGapInOpenSpan(gaps, low, high, step));
      if (gapReq) return gapReq;
      return landOnEntry(nav, nextEntry, rawNext);
    }

    if (step > 0 && rawNext >= entries.length) {
      const olderGap = requestGap(pickGapInOpenSpan(gaps, 0, curOrd, 1));
      if (olderGap) return olderGap;
      if (merged.remoteStatus === "loading") {
        return { nav: { ...nav, pendingStep: 1, gapFillPages: gapFillCount }, action: { kind: "none" } };
      }
      // Wrapping to newest entry: check if an unqueried gap exists above `entries[0]` first.
      const firstOrd = entryOrdinalForBounds(entries[0]!, "newer", bounds);
      const topGap = requestGap(pickGapInOpenSpan(gaps, firstOrd, Infinity, 1));
      if (topGap) return topGap;
      return landOnEntry(nav, entries[0]!, 0);
    }

    // Backward (`-1`) past index 0: first check for any unqueried gap strictly newer than `curOrd`.
    const newerGap = requestGap(pickGapInOpenSpan(gaps, curOrd, Infinity, -1));
    if (newerGap) return newerGap;
    if (merged.remoteStatus === "loading") {
      return { nav: { ...nav, pendingStep: -1, gapFillPages: gapFillCount }, action: { kind: "none" } };
    }
    // Wrapping to oldest entry: check if an unqueried gap exists below the last known entry first.
    const lastEntry = entries[entries.length - 1]!;
    const lastOrd = entryOrdinalForBounds(lastEntry, "older", bounds);
    const bottomGap = requestGap(pickGapInOpenSpan(gaps, 0, lastOrd, -1));
    if (bottomGap) return bottomGap;
    return landOnEntry(nav, lastEntry, entries.length - 1);
  }

  // Case 2: Previous remote candidate loaded and disappeared (collapsed/invisible) -> resume across the full
  // ordered local + remote result list around `lastRemoteOrdinal` while respecting unqueried gaps (R2-M2 / M4).
  if (nav.phase === "remote" && nav.lastRemoteOrdinal !== null) {
    const curOrd = nav.lastRemoteOrdinal;
    if (step > 0) {
      let nextIdx = -1;
      for (let i = 0; i < entries.length; i++) {
        if (entryOrdinalForBounds(entries[i]!, "newer", bounds) < curOrd) {
          nextIdx = i;
          break;
        }
      }
      if (nextIdx >= 0) {
        const nextOrd = entryOrdinalForBounds(entries[nextIdx]!, "newer", bounds);
        const gapReq = requestGap(pickGapInOpenSpan(gaps, nextOrd, curOrd, 1));
        if (gapReq) return gapReq;
        return landOnEntry(nav, entries[nextIdx]!, nextIdx);
      }
      const olderGap = requestGap(pickGapInOpenSpan(gaps, 0, curOrd, 1));
      if (olderGap) return olderGap;
      if (merged.remoteStatus === "loading") {
        return { nav: { ...nav, pendingStep: 1, gapFillPages: gapFillCount }, action: { kind: "none" } };
      }
      if (entries.length > 0) {
        const firstOrd = entryOrdinalForBounds(entries[0]!, "newer", bounds);
        const topGap = requestGap(pickGapInOpenSpan(gaps, firstOrd, Infinity, 1));
        if (topGap) return topGap;
        return landOnEntry(nav, entries[0]!, 0);
      }
      return { nav: { ...nav, pendingStep: null, gapFillPages: 0 }, action: { kind: "none" } };
    }

    // Stepping backward (-1): find nearest newer entry (largest index with ordinal > lastRemoteOrdinal).
    let prevIdx = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entryOrdinalForBounds(entries[i]!, "older", bounds) > curOrd) {
        prevIdx = i;
        break;
      }
    }
    if (prevIdx >= 0) {
      const prevOrd = entryOrdinalForBounds(entries[prevIdx]!, "older", bounds);
      const gapReq = requestGap(pickGapInOpenSpan(gaps, curOrd, prevOrd, -1));
      if (gapReq) return gapReq;
      return landOnEntry(nav, entries[prevIdx]!, prevIdx);
    }
    const newerGap = requestGap(pickGapInOpenSpan(gaps, curOrd, Infinity, -1));
    if (newerGap) return newerGap;
    if (merged.remoteStatus === "loading") {
      return { nav: { ...nav, pendingStep: -1, gapFillPages: gapFillCount }, action: { kind: "none" } };
    }
    if (entries.length > 0) {
      const lastEntry = entries[entries.length - 1]!;
      const lastOrd = entryOrdinalForBounds(lastEntry, "older", bounds);
      const bottomGap = requestGap(pickGapInOpenSpan(gaps, 0, lastOrd, -1));
      if (bottomGap) return bottomGap;
      return landOnEntry(nav, lastEntry, entries.length - 1);
    }
    return { nav: { ...nav, pendingStep: null, gapFillPages: 0 }, action: { kind: "none" } };
  }

  // Case 3: Unpositioned (e.g. 0 local hits, waiting for or standing before remote hits).
  if (entries.length === 0) {
    const gap = gaps.length > 0 ? (step > 0 ? gaps[0]! : gaps[gaps.length - 1]!) : null;
    const gapReq = requestGap(gap);
    if (gapReq) return gapReq;
    if (merged.remoteStatus === "loading") {
      return { nav: { ...nav, pendingStep: step, gapFillPages: gapFillCount }, action: { kind: "none" } };
    }
    return { nav: { ...nav, pendingStep: null, gapFillPages: 0 }, action: { kind: "none" } };
  }
  const targetIdx = step > 0 ? 0 : entries.length - 1;
  const targetOrd = entryOrdinalForBounds(entries[targetIdx]!, step > 0 ? "newer" : "older", bounds);
  const edgeGap =
    step > 0 ? pickGapInOpenSpan(gaps, targetOrd, Infinity, 1) : pickGapInOpenSpan(gaps, 0, targetOrd, -1);
  const gapReq = requestGap(edgeGap);
  if (gapReq) return gapReq;
  return landOnEntry(nav, entries[targetIdx]!, targetIdx);
}

/**
 * Advances the stable find cursor by `step` (`+1` older / `-1` newer):
 * - When stepping across an unqueried remote ordinal gap (in either direction!), fetches that gap first and
 *   resumes stepping once hits arrive so intermediate matches are never skipped (M4).
 * - When stepping past the tail while more remote pages exist or are loading, preserves `pendingStep` and
 *   requests the next remote page instead of wrapping modulo (M9 / Scenario 3).
 * - When the previously visited remote candidate became invisible/collapsed after load (`activeKey === null`,
 *   `phase === "remote"`), resumes across the full ordered local + remote list around `lastRemoteOrdinal` (M8 #1 / R2-M2).
 */
export function stepThreadFind(nav: FindNavState, merged: MergedThreadFindResult, step: 1 | -1): ThreadFindStepOutcome {
  return stepThreadFindInternal(nav, merged, step, 0);
}

/**
 * Reconciles `nav` after an on-demand `seek` completes for a jumped remote candidate (M8 #1, #2):
 * - If the target mapped to a visible local row (`resolvedRowKey` is in `merged.entries`, including when multiple
 *   remote hits merged into the same episode row), pins `activeKey = resolvedRowKey` so Next moves directly to
 *   the following entry without revisiting the merged episode or skipping the next candidate.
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
        gapFillPages: 0,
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
      gapFillPages: 0,
      dismissedRemoteIds: nextDismissed,
    },
    landedIndex: -1,
  };
}

/**
 * Resumes a deferred `pendingStep` once a remote page request settles (M9 / M4 / Scenario 3 & 5):
 * - On `"ready"`: executes `stepThreadFindInternal` in the saved direction while enforcing `MAX_FIND_GAP_FILL_PAGES`.
 * - On `"failed"`: clears `pendingStep` without wrapping or auto-retrying so the user sees the error and may retry.
 */
export function resumePendingFindStep(nav: FindNavState, merged: MergedThreadFindResult): ThreadFindStepOutcome | null {
  if (nav.pendingStep === null) return null;
  if (merged.remoteStatus === "loading") return null;
  if (merged.remoteStatus === "failed") {
    return { nav: { ...nav, pendingStep: null, gapFillPages: 0 }, action: { kind: "none" } };
  }
  return stepThreadFindInternal({ ...nav, pendingStep: null }, merged, nav.pendingStep, nav.gapFillPages ?? 0);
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
