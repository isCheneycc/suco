// Pure bidirectional history window operations and testable reader controller.
// Zero NSH imports so `node:test` verifies every window merge, trim, rollback, and concurrency invariant directly.
import type {
  Item,
  OrchestrationEvent,
  RuntimeRequestRecord,
  RpcParams,
  ThreadHistory,
  Turn,
  UnknownEvent,
} from "@suco/protocol/client";
import { HISTORY_ANCHOR_SLICE_MAX_BYTES, HISTORY_ANCHOR_SLICE_MAX_ENTRIES } from "./boundedCache.ts";
import {
  applyConversationEvent,
  eventThreadId,
  type ConversationState,
  fromHistory,
  highestOrdinal,
  prependHistoryWithBufferedEvents,
} from "./conversation.ts";
import {
  estimateConversationBytes,
  estimateItemBytes,
  estimateRequestBytes,
  estimateTurnBytes,
  WORK_RUN_OVERHEAD_BYTES,
} from "./conversationBudget.ts";
import { deferredError } from "./errors.ts";
import { checkHistoryProgress, STALLED_HISTORY } from "./historyLoader.ts";
import { compactHistoryWork, containingWorkRun, retainedWorkRuns, type HistoryWorkRun } from "./historyWorkRuns.ts";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";

const KIB = 1024;
const MIB = 1024 * 1024;

export const HISTORY_WINDOW_PAGE_SIZE = 100;

/** Returned when an older Host ignores `aroundOrdinal` / `afterOrdinal` (detectable via missing `hasNewer` boolean). */
export const LEGACY_HISTORY_WINDOW = deferredError("messageList.loadHistoryFailed");

export type ThreadHistoryPage = ThreadHistory;
export type ThreadHistoryQuery = RpcParams<"thread.history">;

export type WindowReaderLoad =
  | { status: "loading"; previous?: SeekRestoreSnapshot }
  | { status: "failed"; error: unknown; forbidden: boolean }
  | {
      status: "ready";
      state: ConversationState;
      loadingOlder: boolean;
      olderError: unknown | null;
      loadingNewer?: boolean;
      newerError?: unknown | null;
    };

export type HistoryWindowPane = "main" | "side";

export interface HistoryViewportRange {
  readonly firstOrdinal: number;
  readonly lastOrdinal: number;
}

/** Static visible ordinal range or a lazy getter sampled only at merge time when reclamation is actually needed. */
export type HistoryViewportSource = HistoryViewportRange | (() => HistoryViewportRange | undefined);

export type PagingDirection = "older" | "newer";

export interface PagingTrimLimits extends ViewportTrimLimits {
  /** Elevated trigger (+20% headroom above settled trigger) for merge-time bounded reclamation during continuous paging. */
  readonly pagingTriggerEntries: number;
  readonly pagingTriggerBytes: number;
}

export function normalizeOrdinal(ordinal: number | null | undefined): number | null {
  if (ordinal === null || ordinal === undefined || !Number.isFinite(ordinal)) return null;
  const floored = Math.floor(ordinal);
  return floored >= 1 ? floored : null;
}

/** True when a response to `aroundOrdinal` / `afterOrdinal` lacks the required boolean `hasNewer` field (legacy Host). */
export function isLegacyHistoryPage(page: ThreadHistoryPage): boolean {
  return typeof page.hasNewer !== "boolean";
}

function pageBounds(page: ThreadHistory): { lowest: number | null; highest: number | null } {
  let low: number | null = null;
  let high: number | null = null;
  for (const item of page.items) {
    if (low === null || item.ordinal < low) low = item.ordinal;
    if (high === null || item.ordinal > high) high = item.ordinal;
  }
  for (const req of page.requests) {
    if (low === null || req.ordinal < low) low = req.ordinal;
    if (high === null || req.ordinal > high) high = req.ordinal;
  }
  return { lowest: low, highest: high };
}

export function windowBounds(state: ConversationState): {
  readonly oldest: number | null;
  readonly newest: number | null;
  readonly count: number;
} {
  const newest = highestOrdinal(state);
  return {
    oldest: state.oldestOrdinal,
    newest,
    count: state.items.size + state.requests.size,
  };
}

/**
 * True when `state` already covers `ordinal` (so `seek(ordinal)` does not need an RPC).
 * Accounts for exact bounds as well as exhausted edges (`!hasMore` on the left, `!hasNewer` on the right).
 */
export function windowContainsOrdinal(state: ConversationState, ordinal: number): boolean {
  const target = normalizeOrdinal(ordinal);
  if (target === null) return true;
  if (containingWorkRun(state, target)) return false;
  const { oldest, newest, count } = windowBounds(state);
  const detached = state.hasNewer === true;
  if (count === 0) {
    // An empty thread with neither older nor newer data has nothing left to fetch.
    return !state.hasMore && !detached;
  }
  if (oldest !== null && newest !== null) {
    if (target >= oldest && target <= newest) return true;
    if (target < oldest && !state.hasMore) return true;
    if (target > newest && !detached) return true;
    return false;
  }
  return !state.hasMore && !detached;
}

function replayBufferedEvents(
  base: ConversationState,
  pageSequence: number,
  bufferedEvents: readonly (OrchestrationEvent | UnknownEvent)[],
  minSequence: number,
): ConversationState {
  if (bufferedEvents.length === 0) {
    return base.sequence >= minSequence ? base : { ...base, sequence: minSequence };
  }
  let replayed: ConversationState = { ...base, sequence: pageSequence };
  for (const event of bufferedEvents) {
    if (event.sequence <= pageSequence) continue;
    replayed = applyConversationEvent(replayed, event);
  }
  return replayed.sequence >= minSequence ? replayed : { ...replayed, sequence: minSequence };
}

/**
 * Builds a `ConversationState` from an `aroundOrdinal` response and replays any orchestration events buffered while
 * the RPC was in flight. Throws `STALLED_HISTORY` if the Host claims unloaded pages while returning an empty boundary.
 */
export function stateFromAroundPage(
  page: ThreadHistoryPage,
  bufferedEvents: readonly (OrchestrationEvent | UnknownEvent)[] = [],
): ConversationState {
  const base = fromHistory(page);
  const bounds = windowBounds(base);
  if (base.hasMore && bounds.oldest === null) throw STALLED_HISTORY;
  if (base.hasNewer === true && bounds.newest === null) throw STALLED_HISTORY;
  return replayBufferedEvents(base, page.sequence, bufferedEvents, page.sequence);
}

/**
 * Merges a `beforeOrdinal` older page into an existing window (preserving `hasNewer` and `newestOrdinal`),
 * validates strict backward cursor progress, and replays buffered orchestration events.
 */
export function prependWindowPage(
  state: ConversationState,
  page: ThreadHistory,
  bufferedEvents: readonly (OrchestrationEvent | UnknownEvent)[],
  beforeOrdinal: number | null,
): ConversationState {
  const merged = prependHistoryWithBufferedEvents(state, page, bufferedEvents);
  checkHistoryProgress(merged, beforeOrdinal);
  return merged;
}

function mergeByFreshness<T extends { id: string }>(
  current: ReadonlyMap<string, T>,
  incoming: readonly T[],
  preferIncoming: boolean,
): Map<string, T> {
  const next = new Map(current);
  for (const entry of incoming) {
    if (preferIncoming || !next.has(entry.id)) next.set(entry.id, entry);
  }
  return next;
}

/**
 * Merges an `afterOrdinal` newer page into a detached window (`state.hasNewer === true`), preserving `hasMore` and
 * `oldestOrdinal`, detecting legacy Hosts (`hasNewer === undefined`), checking forward cursor progress, and replaying
 * buffered orchestration events so re-attaching to the live tail has zero gaps.
 */
export function appendWindowPage(
  state: ConversationState,
  page: ThreadHistoryPage,
  bufferedEvents: readonly (OrchestrationEvent | UnknownEvent)[],
  afterOrdinal: number,
): ConversationState {
  if (isLegacyHistoryPage(page)) throw LEGACY_HISTORY_WINDOW;
  const { lowest: pageLowest, highest: pageHighest } = pageBounds(page);
  const nextDetached = page.hasNewer === true;
  if (nextDetached && (pageHighest === null || pageHighest <= afterOrdinal)) {
    throw STALLED_HISTORY;
  }

  const preferPage = page.sequence >= state.sequence;
  const turns = mergeByFreshness(state.turns, page.turns, preferPage);
  const items = mergeByFreshness(state.items, page.items, preferPage);
  const requests = mergeByFreshness(state.requests, page.requests, preferPage);

  const prevNewest = highestOrdinal(state);
  const mergedNewest =
    pageHighest !== null ? (prevNewest !== null ? Math.max(prevNewest, pageHighest) : pageHighest) : prevNewest;
  const mergedOldest = state.oldestOrdinal !== null ? state.oldestOrdinal : pageLowest;

  const { hasNewer: _prevHasNewer, newestOrdinal: _prevNewest, ...rest } = state;
  const merged: ConversationState = {
    ...rest,
    turns,
    items,
    requests,
    hasMore: state.hasMore,
    oldestOrdinal: mergedOldest,
    ...(nextDetached ? { hasNewer: true, newestOrdinal: mergedNewest } : {}),
  };

  return replayBufferedEvents(merged, page.sequence, bufferedEvents, state.sequence);
}

export type LiveTailStitchResult =
  | { readonly kind: "adoptLive"; readonly state: ConversationState }
  | { readonly kind: "stitched"; readonly state: ConversationState }
  | { readonly kind: "keep"; readonly state: ConversationState };

/**
 * Reconciles a newly tail-attached window (`!windowState.hasNewer`) with the shared global live tail:
 * - If `liveTail` already covers the entire window (and is at least as fresh), adopt `liveTail` directly to avoid duplication.
 * - If `liveTail` touches or overlaps the window's tail and is newer, stitch its tail entries in so no microtask-raced event is missed.
 * - Never creates a gap when `liveTail` starts strictly after `windowNewest + 1`.
 */
export function stitchWithLiveTail(
  windowState: ConversationState,
  liveTail: ConversationState | null,
): LiveTailStitchResult {
  if (windowState.hasNewer === true || !liveTail || liveTail.hasNewer === true) {
    return { kind: "keep", state: windowState };
  }
  if (liveTail.sequence < windowState.sequence) {
    return { kind: "keep", state: windowState };
  }
  const winBounds = windowBounds(windowState);
  const liveCoversStart =
    !liveTail.hasMore ||
    (liveTail.oldestOrdinal !== null && winBounds.oldest !== null && liveTail.oldestOrdinal <= winBounds.oldest);
  const wouldDecompact =
    (windowState.historyWorkRuns?.length ?? 0) > 0 &&
    liveTail.items.size + liveTail.requests.size > windowState.items.size + windowState.requests.size;
  if (liveCoversStart && !wouldDecompact) {
    return { kind: "adoptLive", state: liveTail };
  }
  const touchesOrOverlaps =
    !liveTail.hasMore ||
    (liveTail.oldestOrdinal !== null && (winBounds.newest === null || liveTail.oldestOrdinal <= winBounds.newest + 1));
  if (!touchesOrOverlaps) {
    return { kind: "keep", state: windowState };
  }

  const turns = new Map(windowState.turns);
  for (const [id, turn] of liveTail.turns) turns.set(id, turn);
  const items = new Map(windowState.items);
  for (const [id, item] of liveTail.items) items.set(id, item);
  const requests = new Map(windowState.requests);
  for (const [id, req] of liveTail.requests) requests.set(id, req);

  const { hasNewer: _hasNewer, newestOrdinal: _newest, ...base } = windowState;
  const stitched: ConversationState = {
    ...base,
    sequence: liveTail.sequence,
    turns,
    items,
    requests,
  };
  return {
    kind: "stitched",
    state: windowState.historyWorkRuns?.length ? compactHistoryWork(stitched) : stitched,
  };
}

export interface ViewportTrimLimits {
  readonly triggerEntries: number;
  readonly triggerBytes: number;
  readonly targetEntries: number;
  readonly targetBytes: number;
  /** Minimum entries to keep around the viewport so pressure never collapses the window below a screenful. */
  readonly minWindowEntries: number;
  /** Snap to the live tail when within this many entries and budget allows, avoiding pointless detachment. */
  readonly tailSnapEntries: number;
  /** Snap to the start of history when within this many entries and budget allows. */
  readonly headSnapEntries: number;
}

export function viewportTrimLimitsForPressure(level: MemoryPressureLevel): ViewportTrimLimits {
  switch (level) {
    case "normal":
      return {
        triggerEntries: 320,
        triggerBytes: 3 * MIB,
        targetEntries: 200,
        targetBytes: 2 * MIB,
        minWindowEntries: 24,
        tailSnapEntries: 40,
        headSnapEntries: 20,
      };
    case "high":
      return {
        triggerEntries: 200,
        triggerBytes: 1.5 * MIB,
        targetEntries: 120,
        targetBytes: 1 * MIB,
        minWindowEntries: 16,
        tailSnapEntries: 24,
        headSnapEntries: 12,
      };
    case "critical":
      return {
        triggerEntries: 120,
        triggerBytes: 768 * KIB,
        targetEntries: 80,
        targetBytes: 512 * KIB,
        minWindowEntries: 12,
        tailSnapEntries: 16,
        headSnapEntries: 8,
      };
  }
}

export function pagingTrimLimitsForPressure(level: MemoryPressureLevel): PagingTrimLimits {
  const base = viewportTrimLimitsForPressure(level);
  return {
    ...base,
    pagingTriggerEntries: Math.ceil(base.triggerEntries * 1.2),
    pagingTriggerBytes: Math.ceil(base.triggerBytes * 1.2),
  };
}

export interface AnchorSliceLimits {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly tailSnapEntries: number;
}

export function anchorSliceLimitsForPressure(level: MemoryPressureLevel): AnchorSliceLimits {
  switch (level) {
    case "normal":
      return {
        maxEntries: HISTORY_ANCHOR_SLICE_MAX_ENTRIES,
        maxBytes: HISTORY_ANCHOR_SLICE_MAX_BYTES,
        tailSnapEntries: 12,
      };
    case "high":
      return {
        maxEntries: 36,
        maxBytes: 256 * KIB,
        tailSnapEntries: 8,
      };
    case "critical":
      return {
        maxEntries: 20,
        maxBytes: 128 * KIB,
        tailSnapEntries: 4,
      };
  }
}

type SortedWindowEntry =
  | {
      readonly kind: "item";
      readonly ordinal: number;
      readonly item: Item;
      readonly turnId: string;
      readonly bytes: number;
    }
  | {
      readonly kind: "request";
      readonly ordinal: number;
      readonly request: RuntimeRequestRecord;
      readonly turnId: string | null;
      readonly bytes: number;
    };

function sortedWindowEntries(state: ConversationState): SortedWindowEntry[] {
  const suffixFloor = state.hasMore && state.oldestOrdinal !== null ? state.oldestOrdinal : Number.NEGATIVE_INFINITY;
  const list: SortedWindowEntry[] = [];
  for (const item of state.items.values()) {
    if (item.ordinal < suffixFloor) continue;
    list.push({ kind: "item", ordinal: item.ordinal, item, turnId: item.turnId, bytes: estimateItemBytes(item) });
  }
  for (const request of state.requests.values()) {
    if (request.ordinal < suffixFloor) continue;
    list.push({
      kind: "request",
      ordinal: request.ordinal,
      request,
      turnId: request.turnId,
      bytes: estimateRequestBytes(request),
    });
  }
  list.sort((a, b) => a.ordinal - b.ordinal);
  return list;
}

function locateCoreIndices(
  entries: readonly SortedWindowEntry[],
  visLow: number,
  visHigh: number,
): { left: number; right: number } {
  const last = entries.length - 1;
  let left = last;
  for (let i = 0; i <= last; i++) {
    if (entries[i]!.ordinal >= visLow) {
      left = entries[i]!.ordinal > visLow && i > 0 ? i - 1 : i;
      break;
    }
  }
  let right = 0;
  for (let i = last; i >= 0; i--) {
    if (entries[i]!.ordinal <= visHigh) {
      right = entries[i]!.ordinal < visHigh && i < last ? i + 1 : i;
      break;
    }
  }
  if (left > right) left = right;
  return { left, right };
}

function buildSlicedState(
  state: ConversationState,
  entries: readonly SortedWindowEntry[],
  left: number,
  right: number,
): ConversationState {
  const n = entries.length;
  if (left === 0 && right === n - 1) return state;

  const droppedOlder = left > 0;
  const droppedNewer = right < n - 1;
  const nextHasMore = state.hasMore || droppedOlder;
  const nextHasNewer = state.hasNewer === true || droppedNewer;

  const items = new Map<string, Item>();
  const requests = new Map<string, RuntimeRequestRecord>();
  const keptTurnIds = new Set<string>();
  for (let i = left; i <= right; i++) {
    const entry = entries[i]!;
    if (entry.kind === "item") {
      items.set(entry.item.id, entry.item);
      keptTurnIds.add(entry.turnId);
    } else {
      requests.set(entry.request.id, entry.request);
      if (entry.turnId !== null) keptTurnIds.add(entry.turnId);
    }
  }

  // Keep running/pending Turn metadata when still attached to the live tail so tail semantics remain intact.
  if (!nextHasNewer) {
    for (const turn of state.turns.values()) {
      if (turn.status === "pending" || turn.status === "running") keptTurnIds.add(turn.id);
    }
  }

  const turns = new Map<string, Turn>();
  for (const [id, turn] of state.turns) {
    if (keptTurnIds.has(id)) turns.set(id, turn);
  }
  const historyWorkRuns = retainedWorkRuns(state.historyWorkRuns, items);

  let oldestOrdinal = entries[left]!.ordinal;
  if (state.oldestOrdinal !== null && oldestOrdinal < state.oldestOrdinal) {
    oldestOrdinal = state.oldestOrdinal;
  }
  const newestOrdinal = entries[right]!.ordinal;

  const { hasNewer: _prevHasNewer, newestOrdinal: _prevNewest, historyWorkRuns: _prevRuns, ...base } = state;
  return {
    ...base,
    turns,
    items,
    requests,
    ...(historyWorkRuns ? { historyWorkRuns } : {}),
    hasMore: nextHasMore,
    oldestOrdinal,
    ...(nextHasNewer ? { hasNewer: true, newestOrdinal } : {}),
  };
}

function sliceWindowAroundRange(
  state: ConversationState,
  visLow: number,
  visHigh: number,
  options: {
    readonly targetEntries: number;
    readonly targetBytes: number;
    readonly minWindowEntries: number;
    readonly tailSnapEntries: number;
    readonly headSnapEntries: number;
  },
  pagingToward?: PagingDirection,
): ConversationState {
  const entries = sortedWindowEntries(state);
  const n = entries.length;
  if (n <= 1) return state;

  if (pagingToward && (visHigh < entries[0]!.ordinal || visLow > entries[n - 1]!.ordinal)) return state;
  let { left, right } = locateCoreIndices(entries, visLow, visHigh);
  // At merge time pin the new page through the visible range. The same
  // byte-aware expansion then only has room to grow on the opposite side.
  if (pagingToward === "older") left = 0;
  if (pagingToward === "newer") right = n - 1;
  const countedTurns = new Set<string>();
  const runByEndpoint = state.historyWorkRuns?.length
    ? new Map<string, HistoryWorkRun>(
        state.historyWorkRuns.flatMap((run) => [[run.firstId, run] as const, [run.lastId, run] as const]),
      )
    : null;
  const includedItemIds = runByEndpoint ? new Set<string>() : null;
  let keptBytes = 256;

  const completedRunCost = (entry: SortedWindowEntry, seenItems: ReadonlySet<string> | null): number => {
    if (!runByEndpoint || !seenItems || entry.kind !== "item") return 0;
    const run = runByEndpoint.get(entry.item.id);
    if (!run) return 0;
    const peerId = entry.item.id === run.firstId ? run.lastId : run.firstId;
    return seenItems.has(peerId) ? WORK_RUN_OVERHEAD_BYTES : 0;
  };
  const entryCost = (entry: SortedWindowEntry): number => {
    let cost = entry.bytes + completedRunCost(entry, includedItemIds);
    if (entry.turnId !== null && !countedTurns.has(entry.turnId)) {
      const turn = state.turns.get(entry.turnId);
      if (turn) cost += estimateTurnBytes(turn);
    }
    return cost;
  };
  const includeEntry = (entry: SortedWindowEntry) => {
    keptBytes += entry.bytes + completedRunCost(entry, includedItemIds);
    if (includedItemIds && entry.kind === "item") includedItemIds.add(entry.item.id);
    if (entry.turnId !== null && !countedTurns.has(entry.turnId)) {
      countedTurns.add(entry.turnId);
      const turn = state.turns.get(entry.turnId);
      if (turn) keptBytes += estimateTurnBytes(turn);
    }
  };

  for (let i = left; i <= right; i++) includeEntry(entries[i]!);

  const minFloor = Math.min(n, Math.max(1, Math.floor(options.minWindowEntries)));
  const targetEntries = Math.max(minFloor, Math.floor(options.targetEntries));
  const targetBytes = Math.max(1, Math.floor(options.targetBytes));

  // Phase 1: Hard minimum screenful floor (ignores byte budget so pressure never traps the user with < 1 screen).
  let expandRightFirst = true;
  while (right - left + 1 < minFloor && (left > 0 || right < n - 1)) {
    if (expandRightFirst && right < n - 1) {
      includeEntry(entries[++right]!);
    } else if (left > 0) {
      includeEntry(entries[--left]!);
    } else if (right < n - 1) {
      includeEntry(entries[++right]!);
    }
    expandRightFirst = !expandRightFirst;
  }

  // Phase 2a: Prefer keeping live-tail attachment when already close to the newest entry and budget permits.
  if (state.hasNewer !== true && right < n - 1 && n - 1 - right <= options.tailSnapEntries) {
    const neededCount = n - 1 - right;
    if (right - left + 1 + neededCount <= targetEntries) {
      let extraBytes = 0;
      const tempTurns = new Set<string>(countedTurns);
      const tempItems = includedItemIds ? new Set<string>(includedItemIds) : null;
      for (let i = right + 1; i < n; i++) {
        const entry = entries[i]!;
        extraBytes += entry.bytes + completedRunCost(entry, tempItems);
        if (tempItems && entry.kind === "item") tempItems.add(entry.item.id);
        if (entry.turnId !== null && !tempTurns.has(entry.turnId)) {
          tempTurns.add(entry.turnId);
          const turn = state.turns.get(entry.turnId);
          if (turn) extraBytes += estimateTurnBytes(turn);
        }
      }
      if (keptBytes + extraBytes <= targetBytes) {
        while (right < n - 1) includeEntry(entries[++right]!);
      }
    }
  }

  // Phase 2b: Similarly snap to the head when close to ordinal start and budget permits.
  if (!state.hasMore && left > 0 && left <= options.headSnapEntries) {
    if (right - left + 1 + left <= targetEntries) {
      let extraBytes = 0;
      const tempTurns = new Set<string>(countedTurns);
      const tempItems = includedItemIds ? new Set<string>(includedItemIds) : null;
      for (let i = left - 1; i >= 0; i--) {
        const entry = entries[i]!;
        extraBytes += entry.bytes + completedRunCost(entry, tempItems);
        if (tempItems && entry.kind === "item") tempItems.add(entry.item.id);
        if (entry.turnId !== null && !tempTurns.has(entry.turnId)) {
          tempTurns.add(entry.turnId);
          const turn = state.turns.get(entry.turnId);
          if (turn) extraBytes += estimateTurnBytes(turn);
        }
      }
      if (keptBytes + extraBytes <= targetBytes) {
        while (left > 0) includeEntry(entries[--left]!);
      }
    }
  }

  // Phase 2c: Symmetrically expand remaining budget around the viewport.
  let preferRight = true;
  while (right - left + 1 < targetEntries && (left > 0 || right < n - 1)) {
    const canRight = right < n - 1 && keptBytes + entryCost(entries[right + 1]!) <= targetBytes;
    const canLeft = left > 0 && keptBytes + entryCost(entries[left - 1]!) <= targetBytes;
    if (!canLeft && !canRight) break;
    if (preferRight && canRight) {
      includeEntry(entries[++right]!);
    } else if (canLeft) {
      includeEntry(entries[--left]!);
    } else if (canRight) {
      includeEntry(entries[++right]!);
    }
    preferRight = !preferRight;
  }

  return buildSlicedState(state, entries, left, right);
}

/**
 * Directional bounded reclamation executed at merge time during continuous paging when the merged window exceeds
 * `pagingTriggerEntries` / `pagingTriggerBytes` and a trustworthy `viewport` overlapping the window is provided.
 * - For `"older"`: preserves the entire older side (including the newly prepended page) and the visible viewport,
 *   reclaiming only far newer entries.
 * - For `"newer"`: preserves the entire newer side (including the newly appended page and tail attachment) and the
 *   visible viewport, reclaiming only far older entries so UI can compensate via its first-visible anchor.
 * Returns the exact same `state` reference when `viewport` is missing/untrustworthy or within budget.
 */
export function trimWindowForPaging(
  state: ConversationState,
  direction: PagingDirection,
  viewport: HistoryViewportSource | undefined,
  limits: PagingTrimLimits = pagingTrimLimitsForPressure("normal"),
): ConversationState {
  if (!viewport) return state;

  const totalEntries = state.items.size + state.requests.size;
  if (totalEntries <= 1) return state;
  if (totalEntries <= limits.pagingTriggerEntries && estimateConversationBytes(state) <= limits.pagingTriggerBytes) {
    return state;
  }

  const resolved = typeof viewport === "function" ? viewport() : viewport;
  if (!resolved) return state;
  const first = normalizeOrdinal(resolved.firstOrdinal);
  const last = normalizeOrdinal(resolved.lastOrdinal);
  if (first === null || last === null) return state;

  return sliceWindowAroundRange(state, Math.min(first, last), Math.max(first, last), limits, direction);
}

export function exceedsWindowBudget(state: ConversationState, limits: ViewportTrimLimits): boolean {
  return (
    state.items.size + state.requests.size > limits.triggerEntries ||
    estimateConversationBytes(state) > limits.triggerBytes
  );
}

/**
 * Synchronous viewport-anchored trim invoked by UI when scrolling has settled and no navigation is active.
 * Returns the exact same `state` reference when within hysteresis thresholds or when nothing can be safely shed.
 */
export function trimWindowAroundViewport(
  state: ConversationState,
  firstOrdinal: number,
  lastOrdinal: number,
  limits: ViewportTrimLimits = viewportTrimLimitsForPressure("normal"),
): ConversationState {
  const first = normalizeOrdinal(firstOrdinal);
  const last = normalizeOrdinal(lastOrdinal);
  if (first === null || last === null) return state;

  const totalEntries = state.items.size + state.requests.size;
  if (totalEntries <= 1) return state;
  if (!exceedsWindowBudget(state, limits)) return state;

  const visLow = Math.min(first, last);
  const visHigh = Math.max(first, last);
  return sliceWindowAroundRange(state, visLow, visHigh, limits);
}

/**
 * Shrinks a window down to a lightweight anchor slice centered on `anchorOrdinal` (for hide, cleanup, and Anchor Zone).
 * Returns the exact same `state` reference when already within the anchor slice limits.
 */
export function sliceAnchorWindow(
  state: ConversationState,
  anchorOrdinal: number,
  limits: AnchorSliceLimits = anchorSliceLimitsForPressure("normal"),
): ConversationState {
  const anchor = normalizeOrdinal(anchorOrdinal);
  if (anchor === null) return state;
  const totalEntries = state.items.size + state.requests.size;
  if (totalEntries <= 1) return state;
  if (totalEntries <= limits.maxEntries && estimateConversationBytes(state) <= limits.maxBytes) {
    return state;
  }
  return sliceWindowAroundRange(state, anchor, anchor, {
    targetEntries: limits.maxEntries,
    targetBytes: limits.maxBytes,
    // Only the anchor itself must survive while hidden. The visible reader
    // keeps a full screen, but enforcing that here can evict every other pane.
    minWindowEntries: 1,
    tailSnapEntries: limits.tailSnapEntries,
    headSnapEntries: limits.tailSnapEntries,
  });
}

// ---------- Testable HistoryReader controller (pure TS, no NSH imports) ----------

export interface HistoryWindowCachePort {
  getRememberedOrdinal(pane: HistoryWindowPane, threadId: string): number | null;
  setRememberedOrdinal(pane: HistoryWindowPane, threadId: string, ordinal: number | null): void;
  putAnchor(
    pane: HistoryWindowPane,
    threadId: string,
    state: ConversationState,
    anchorOrdinal: number,
    pressure?: MemoryPressureLevel,
  ): void;
  findCovering(pane: HistoryWindowPane, threadId: string, ordinal: number): ConversationState | null;
  compactTail(pane: HistoryWindowPane, threadId: string): ConversationState | null;
  deleteThread(threadId: string): void;
}

export interface JoinedAnchorPrefetch {
  readonly page: ThreadHistoryPage;
  readonly held: readonly (OrchestrationEvent | UnknownEvent)[];
}

export interface HistoryReaderCoreDeps {
  readonly threadId: string;
  readonly pane: HistoryWindowPane;
  readonly initialOrdinal: number | null;
  readonly isActive: () => boolean;
  readonly getLocalLoad: () => WindowReaderLoad | null;
  readonly setLocalLoad: (next: WindowReaderLoad | null) => void;
  readonly getGlobalLoad: () => WindowReaderLoad | undefined;
  readonly openGlobal: () => void;
  readonly retryGlobal: () => void;
  readonly tryTrimGlobalTail: (minOrdinal: number, maxEntries: number, maxBytes: number) => boolean;
  readonly scheduleGlobalPrune: () => void;
  readonly fetchHistory: (query: ThreadHistoryQuery) => Promise<ThreadHistoryPage>;
  readonly joinPrefetch: (threadId: string, ordinal: number) => Promise<JoinedAnchorPrefetch> | null;
  readonly isForbiddenError: (error: unknown) => boolean;
  readonly getPressure: () => MemoryPressureLevel;
  readonly cache: HistoryWindowCachePort;
  readonly pageSize?: number;
}

export interface HistoryReaderCore {
  init(): void;
  loadOlder(viewport?: HistoryViewportSource): Promise<void>;
  loadNewer(viewport?: HistoryViewportSource): Promise<void>;
  seek(ordinal: number): Promise<void>;
  cancelSeek(): void;
  latest(): void;
  retry(): void;
  remember(ordinal: number | null): void;
  trim(firstOrdinal: number, lastOrdinal: number): boolean;
  onActivate(): void;
  onHide(): void;
  onEvent(event: OrchestrationEvent | UnknownEvent): void;
  onReset(threadStillExists: boolean): void;
  onClear(): void;
  onGlobalForbidden(): void;
  dispose(): void;
}

type SeekKind = "explicit" | "restore";

type SeekRestoreSnapshot =
  | { readonly kind: "live"; readonly state: null }
  | { readonly kind: "local"; readonly state: ConversationState };

// Keep the list and its find field mounted during an explicit jump. Paging still
// sees the pending request, and a cold restore never flashes the live tail.
export function visibleHistoryLoad(
  local: WindowReaderLoad | null,
  global: () => WindowReaderLoad | undefined,
): WindowReaderLoad | undefined {
  if (local === null) return global();
  if (local.status !== "loading" || !local.previous) return local;
  if (local.previous.kind === "live") return global() ?? local;
  return { status: "ready", state: local.previous.state, loadingOlder: false, olderError: null };
}

export function createHistoryReaderCore(deps: HistoryReaderCoreDeps): HistoryReaderCore {
  const { threadId, pane, cache } = deps;
  const pageSize = deps.pageSize ?? HISTORY_WINDOW_PAGE_SIZE;

  let epoch = 0;
  let disposed = false;
  let olderReq: object | null = null;
  let olderBuffer: (OrchestrationEvent | UnknownEvent)[] | null = null;
  let newerReq: object | null = null;
  let newerBuffer: (OrchestrationEvent | UnknownEvent)[] | null = null;
  let seekBuffer: (OrchestrationEvent | UnknownEvent)[] | null = null;
  let inFlightSeek: { target: number; kind: SeekKind; promise: Promise<void> } | null = null;
  let lastSeekTarget: number | null = null;
  let lastSeekKind: SeekKind | null = null;
  let seekRestore: SeekRestoreSnapshot | null = null;
  let rememberedOrdinal: number | null = normalizeOrdinal(deps.initialOrdinal);

  const currentLoad = (): WindowReaderLoad | undefined => deps.getLocalLoad() ?? deps.getGlobalLoad();

  const cancelInFlight = () => {
    epoch++;
    olderReq = null;
    olderBuffer = null;
    newerReq = null;
    newerBuffer = null;
    seekBuffer = null;
    inFlightSeek = null;
  };

  const clearSeekTracking = () => {
    lastSeekTarget = null;
    lastSeekKind = null;
    seekRestore = null;
  };

  const applyReadyState = (state: ConversationState) => {
    if (state.hasNewer !== true) {
      const globalLoad = deps.getGlobalLoad();
      const globalState = globalLoad?.status === "ready" ? globalLoad.state : null;
      const stitched = stitchWithLiveTail(state, globalState);
      if (stitched.kind === "adoptLive" && olderReq === null) {
        deps.setLocalLoad(null);
        return;
      }
      deps.setLocalLoad({
        status: "ready",
        state: stitched.state,
        loadingOlder: false,
        olderError: null,
        loadingNewer: false,
        newerError: null,
      });
      return;
    }
    deps.setLocalLoad({
      status: "ready",
      state,
      loadingOlder: false,
      olderError: null,
      loadingNewer: false,
      newerError: null,
    });
  };

  const tryAdoptFast = (target: number): boolean => {
    const globalLoad = deps.getGlobalLoad();
    if (globalLoad?.status === "ready" && windowContainsOrdinal(globalLoad.state, target)) {
      cancelInFlight();
      clearSeekTracking();
      deps.setLocalLoad(null);
      return true;
    }
    const cached = cache.findCovering(pane, threadId, target);
    if (cached) {
      cancelInFlight();
      clearSeekTracking();
      applyReadyState(cached);
      return true;
    }
    return false;
  };

  const runSeek = (target: number, kind: SeekKind): Promise<void> => {
    if (disposed) return Promise.resolve();
    const isInitialAnchor = kind === "restore";
    const current = currentLoad();
    if (current?.status === "ready" && windowContainsOrdinal(current.state, target)) {
      return Promise.resolve();
    }
    if (kind === "explicit" && seekRestore?.kind === "local" && windowContainsOrdinal(seekRestore.state, target)) {
      const restored = seekRestore.state;
      cancelInFlight();
      clearSeekTracking();
      applyReadyState(restored);
      return Promise.resolve();
    }
    if (tryAdoptFast(target)) {
      return Promise.resolve();
    }
    if (inFlightSeek && inFlightSeek.target === target && deps.getLocalLoad()?.status === "loading") {
      return inFlightSeek.promise;
    }

    // Preserve the pre-seek window across explicit seeks (including chained seeks or explicit retries)
    // so `cancelSeek()` restores the prior visible window updated with all in-flight events.
    if (kind === "explicit") {
      if (seekRestore === null) {
        const prevLocal = deps.getLocalLoad();
        if (prevLocal?.status === "ready") {
          seekRestore = { kind: "local", state: prevLocal.state };
        } else if (current?.status === "ready") {
          seekRestore = { kind: "live", state: null };
        }
      }
    } else {
      seekRestore = null;
    }

    cancelInFlight();
    const myEpoch = epoch;
    lastSeekTarget = target;
    lastSeekKind = kind;
    const buffered: (OrchestrationEvent | UnknownEvent)[] = [];
    seekBuffer = buffered;
    deps.setLocalLoad(seekRestore ? { status: "loading", previous: seekRestore } : { status: "loading" });

    const promise = (async () => {
      try {
        const joined = deps.joinPrefetch(threadId, target);
        let page: ThreadHistoryPage;
        let combinedEvents: readonly (OrchestrationEvent | UnknownEvent)[];
        if (joined !== null) {
          const result = await joined;
          page = result.page;
          combinedEvents = result.held.length > 0 ? [...result.held, ...buffered] : buffered;
        } else {
          page = await deps.fetchHistory({ threadId, beforeOrdinal: null, limit: pageSize, aroundOrdinal: target });
          combinedEvents = buffered;
        }
        if (disposed || myEpoch !== epoch) return;
        if (isLegacyHistoryPage(page)) {
          const tailState = stateFromAroundPage({ ...page, hasNewer: false }, combinedEvents);
          if (windowContainsOrdinal(tailState, target)) {
            clearSeekTracking();
            applyReadyState(tailState);
            return;
          }
          if (isInitialAnchor) {
            clearSeekTracking();
            deps.setLocalLoad(null);
            return;
          }
          deps.setLocalLoad({ status: "failed", error: LEGACY_HISTORY_WINDOW, forbidden: false });
          return;
        }
        const nextState = stateFromAroundPage(page, combinedEvents);
        clearSeekTracking();
        applyReadyState(nextState);
      } catch (error) {
        if (disposed || myEpoch !== epoch) return;
        const forbidden = deps.isForbiddenError(error);
        if (forbidden) {
          cache.deleteThread(threadId);
          clearSeekTracking();
        }
        deps.setLocalLoad({ status: "failed", error, forbidden });
      } finally {
        if (myEpoch === epoch) {
          seekBuffer = null;
          inFlightSeek = null;
        }
      }
    })();

    inFlightSeek = { target, kind, promise };
    return promise;
  };

  // The cache alone receives events while a list is hidden. A second local
  // copy attached at the tail would grow for the lifetime of a busy slot.
  const park = () => {
    const current = currentLoad();
    const candidate =
      current?.status === "ready" ? current.state : seekRestore?.kind === "local" ? seekRestore.state : null;
    if (!candidate) return;
    // Following the end has no scroll anchor. Keep an already coalesced tail
    // in the same bounded zone, without turning it into a fixed reading position.
    const ordinal =
      rememberedOrdinal ??
      (candidate.historyWorkRuns?.length && !candidate.hasNewer ? highestOrdinal(candidate) : null);
    if (ordinal !== null && windowContainsOrdinal(candidate, ordinal)) {
      cache.putAnchor(pane, threadId, candidate, ordinal, deps.getPressure());
    }
  };

  const resume = () => {
    deps.openGlobal();
    const current = currentLoad();
    if (current?.status === "failed" && current.forbidden) return;
    const tail = cache.compactTail(pane, threadId);
    if (tail && (rememberedOrdinal === null || windowContainsOrdinal(tail, rememberedOrdinal))) {
      applyReadyState(tail);
    } else if (rememberedOrdinal !== null) {
      void runSeek(rememberedOrdinal, "restore");
    }
  };

  return {
    init() {
      if (rememberedOrdinal !== null) {
        cache.setRememberedOrdinal(pane, threadId, rememberedOrdinal);
      }
      resume();
    },

    async loadOlder(viewport?: HistoryViewportSource) {
      if (disposed) return;
      const current = currentLoad();
      if (current?.status !== "ready" || current.loadingOlder || olderReq !== null || !current.state.hasMore) return;
      const before = current.state.oldestOrdinal;
      if (before === null && current.state.hasNewer === true) {
        deps.setLocalLoad({
          ...current,
          loadingOlder: false,
          olderError: STALLED_HISTORY,
          loadingNewer: current.loadingNewer ?? false,
          newerError: current.newerError ?? null,
        });
        return;
      }

      const req = {};
      const myEpoch = epoch;
      const buffered: (OrchestrationEvent | UnknownEvent)[] = [];
      olderReq = req;
      olderBuffer = buffered;

      deps.setLocalLoad({
        status: "ready",
        state: current.state,
        loadingOlder: true,
        olderError: null,
        loadingNewer: current.loadingNewer ?? false,
        newerError: current.newerError ?? null,
      });

      try {
        const page = await deps.fetchHistory({ threadId, beforeOrdinal: before, limit: pageSize });
        if (disposed || myEpoch !== epoch || olderReq !== req) return;
        const now = deps.getLocalLoad();
        if (now?.status !== "ready") return;
        // Compact settled tool runs before trimming so opening / continuous paging never loses progress to long folds.
        let nextState = compactHistoryWork(prependWindowPage(now.state, page, buffered, before));
        // Only trim the far newer end when no `loadNewer` is in flight (avoids creating a hole with an in-flight afterOrdinal).
        if (newerReq === null) {
          nextState = trimWindowForPaging(
            nextState,
            "older",
            viewport,
            pagingTrimLimitsForPressure(deps.getPressure()),
          );
        }
        deps.setLocalLoad({
          ...now,
          state: nextState,
          loadingOlder: false,
          olderError: null,
        });
      } catch (error) {
        if (disposed || myEpoch !== epoch || olderReq !== req) return;
        if (deps.isForbiddenError(error)) {
          cache.deleteThread(threadId);
          clearSeekTracking();
          deps.setLocalLoad({ status: "failed", error, forbidden: true });
          return;
        }
        const now = deps.getLocalLoad();
        if (now?.status === "ready") {
          deps.setLocalLoad({ ...now, loadingOlder: false, olderError: error });
        }
      } finally {
        if (olderReq === req) {
          olderReq = null;
          olderBuffer = null;
        }
      }
    },

    async loadNewer(viewport?: HistoryViewportSource) {
      if (disposed) return;
      const current = currentLoad();
      if (
        current?.status !== "ready" ||
        current.loadingNewer === true ||
        newerReq !== null ||
        current.state.hasNewer !== true
      ) {
        return;
      }
      const after = windowBounds(current.state).newest;
      if (after === null || after < 1) {
        deps.setLocalLoad({
          ...current,
          loadingNewer: false,
          newerError: STALLED_HISTORY,
        });
        return;
      }

      const req = {};
      const myEpoch = epoch;
      const buffered: (OrchestrationEvent | UnknownEvent)[] = [];
      newerReq = req;
      newerBuffer = buffered;

      deps.setLocalLoad({
        status: "ready",
        state: current.state,
        loadingOlder: current.loadingOlder,
        olderError: current.olderError,
        loadingNewer: true,
        newerError: null,
      });

      try {
        const page = await deps.fetchHistory({ threadId, beforeOrdinal: null, limit: pageSize, afterOrdinal: after });
        if (disposed || myEpoch !== epoch || newerReq !== req) return;
        const now = deps.getLocalLoad();
        if (now?.status !== "ready") return;
        if (now.state.hasNewer !== true) {
          deps.setLocalLoad({ ...now, loadingNewer: false, newerError: null });
          return;
        }
        let nextState = compactHistoryWork(appendWindowPage(now.state, page, buffered, after));
        if (nextState.hasNewer !== true) {
          const globalLoad = deps.getGlobalLoad();
          const globalState = globalLoad?.status === "ready" ? globalLoad.state : null;
          const stitched = stitchWithLiveTail(nextState, globalState);
          if (stitched.kind === "adoptLive" && olderReq === null) {
            deps.setLocalLoad(null);
            return;
          }
          nextState = compactHistoryWork(stitched.state);
          if (olderReq === null) {
            const bounded = trimWindowForPaging(
              nextState,
              "newer",
              viewport,
              pagingTrimLimitsForPressure(deps.getPressure()),
            );
            if (bounded !== nextState) {
              nextState = bounded;
              const recheck = stitchWithLiveTail(nextState, globalState);
              if (recheck.kind === "adoptLive") {
                deps.setLocalLoad(null);
                return;
              }
            }
          }
          deps.setLocalLoad({
            ...now,
            state: nextState,
            loadingNewer: false,
            newerError: null,
          });
          return;
        }
        if (olderReq === null) {
          nextState = trimWindowForPaging(
            nextState,
            "newer",
            viewport,
            pagingTrimLimitsForPressure(deps.getPressure()),
          );
        }
        deps.setLocalLoad({
          ...now,
          state: nextState,
          loadingNewer: false,
          newerError: null,
        });
      } catch (error) {
        if (disposed || myEpoch !== epoch || newerReq !== req) return;
        if (deps.isForbiddenError(error)) {
          cache.deleteThread(threadId);
          clearSeekTracking();
          deps.setLocalLoad({ status: "failed", error, forbidden: true });
          return;
        }
        const now = deps.getLocalLoad();
        if (now?.status === "ready") {
          deps.setLocalLoad({ ...now, loadingNewer: false, newerError: error });
        }
      } finally {
        if (newerReq === req) {
          newerReq = null;
          newerBuffer = null;
        }
      }
    },

    seek(ordinal: number) {
      const target = normalizeOrdinal(ordinal);
      if (target === null) return Promise.resolve();
      return runSeek(target, "explicit");
    },

    cancelSeek() {
      if (disposed) return;
      const local = deps.getLocalLoad();
      if (local?.status === "failed" && local.forbidden) return;

      const hasExplicitInFlight = inFlightSeek !== null && inFlightSeek.kind === "explicit";
      const hasExplicitFailure = local?.status === "failed" && lastSeekKind === "explicit";
      if (!hasExplicitInFlight && !hasExplicitFailure) return;

      cancelInFlight();
      const restore = seekRestore;
      clearSeekTracking();

      const globalLoad = deps.getGlobalLoad();
      if (globalLoad?.status === "failed" && globalLoad.forbidden) {
        deps.setLocalLoad(null);
        return;
      }

      if (restore?.kind === "local") {
        applyReadyState(restore.state);
        return;
      }
      deps.setLocalLoad(null);
    },

    latest() {
      if (disposed) return;
      cancelInFlight();
      clearSeekTracking();
      // Follow-end can run before or after onActivate. Take the compact
      // window before clearing its anchor so both orders keep the same tail.
      const local = deps.getLocalLoad();
      const tail = local === null ? cache.compactTail(pane, threadId) : local.status === "ready" ? local.state : null;
      rememberedOrdinal = null;
      cache.setRememberedOrdinal(pane, threadId, null);
      if (tail?.historyWorkRuns?.length && !tail.hasNewer && deps.getGlobalLoad()?.status !== "failed") {
        applyReadyState(tail);
      } else {
        deps.setLocalLoad(null);
      }
      deps.openGlobal();
      deps.scheduleGlobalPrune();
    },

    retry() {
      if (disposed) return;
      const local = deps.getLocalLoad();
      if (local?.status === "failed") {
        if (local.forbidden) return;
        if (lastSeekTarget !== null) {
          void runSeek(lastSeekTarget, lastSeekKind ?? "explicit");
          return;
        }
        deps.setLocalLoad(null);
        deps.retryGlobal();
        return;
      }
      if (local === null) {
        const globalLoad = deps.getGlobalLoad();
        if (globalLoad?.status === "failed" && !globalLoad.forbidden) {
          deps.retryGlobal();
        }
      }
    },

    remember(ordinal: number | null) {
      if (disposed) return;
      const normalized = normalizeOrdinal(ordinal);
      if (rememberedOrdinal === normalized) return;
      rememberedOrdinal = normalized;
      cache.setRememberedOrdinal(pane, threadId, normalized);
      if (!deps.isActive()) {
        park();
      }
    },

    trim(firstOrdinal: number, lastOrdinal: number): boolean {
      if (disposed) return false;
      if (olderReq !== null || newerReq !== null || inFlightSeek !== null) return false;
      const current = currentLoad();
      if (current?.status !== "ready" || current.loadingOlder || current.loadingNewer === true) return false;

      const limits = viewportTrimLimitsForPressure(deps.getPressure());
      if (!exceedsWindowBudget(current.state, limits)) return false;

      const isUsingGlobal = deps.getLocalLoad() === null;
      // Compact settled long tool runs inside the local reader before trimming; never mutate shared global state.
      const compacted = compactHistoryWork(current.state);
      const trimmed = trimWindowAroundViewport(compacted, firstOrdinal, lastOrdinal, limits);
      if (trimmed === current.state) return false;

      if (isUsingGlobal && compacted === current.state && trimmed.hasNewer !== true && trimmed.oldestOrdinal !== null) {
        // Still attached to live tail without local compaction: try shrinking global tail directly.
        if (deps.tryTrimGlobalTail(trimmed.oldestOrdinal, limits.targetEntries, limits.targetBytes)) {
          return true;
        }
      }

      deps.setLocalLoad({
        status: "ready",
        state: trimmed,
        loadingOlder: false,
        olderError: null,
        loadingNewer: false,
        newerError: null,
      });
      if (isUsingGlobal) deps.scheduleGlobalPrune();
      return true;
    },

    onActivate() {
      if (disposed) return;
      resume();
    },

    onHide() {
      if (disposed) return;
      cancelInFlight();
      park();
      clearSeekTracking();
      if (deps.getLocalLoad()?.status !== "failed") deps.setLocalLoad(null);
      deps.scheduleGlobalPrune();
    },

    onEvent(event: OrchestrationEvent | UnknownEvent) {
      if (disposed) return;
      if (eventThreadId(event) !== threadId) return;

      if (olderBuffer !== null) olderBuffer.push(event);
      if (newerBuffer !== null) newerBuffer.push(event);
      if (seekBuffer !== null) seekBuffer.push(event);

      if (event.type === "thread.deleted") {
        cancelInFlight();
        clearSeekTracking();
        rememberedOrdinal = null;
        deps.setLocalLoad(null);
        return;
      }

      if (event.type === "thread.rolledBack") {
        if (rememberedOrdinal !== null && event.payload.fromOrdinal <= rememberedOrdinal) {
          rememberedOrdinal = null;
          cache.setRememberedOrdinal(pane, threadId, null);
        }
        if (lastSeekTarget !== null && event.payload.fromOrdinal <= lastSeekTarget) {
          lastSeekTarget = null;
        }
      }

      // Keep any pre-seek return snapshot current so `cancelSeek()` never resurrects pre-rollback or stale items.
      if (seekRestore?.kind === "local") {
        let updatedRestore = applyConversationEvent(seekRestore.state, event);
        if (updatedRestore !== seekRestore.state) {
          if (updatedRestore.historyWorkRuns?.length && updatedRestore.items !== seekRestore.state.items) {
            updatedRestore = compactHistoryWork(updatedRestore);
          }
          if (
            event.type === "thread.rolledBack" &&
            updatedRestore.items.size === 0 &&
            updatedRestore.requests.size === 0 &&
            updatedRestore.hasNewer !== true
          ) {
            const globalLoad = deps.getGlobalLoad();
            if (
              globalLoad?.status === "ready" &&
              (globalLoad.state.items.size > 0 || globalLoad.state.requests.size > 0 || !globalLoad.state.hasMore)
            ) {
              seekRestore = { kind: "live", state: null };
            }
          }
          if (seekRestore.kind === "local") seekRestore = { kind: "local", state: updatedRestore };
          if (deps.getLocalLoad()?.status === "loading") {
            deps.setLocalLoad({ status: "loading", previous: seekRestore });
          }
        }
      }

      const local = deps.getLocalLoad();
      if (local?.status !== "ready") return;
      let nextState = applyConversationEvent(local.state, event);
      if (nextState === local.state) return;

      // Re-compact local windows when an item updates an existing run or a long running turn grows past trigger,
      // without touching freshly sought `aroundOrdinal` pages on unrelated background events.
      const itemsChanged = nextState.items !== local.state.items;
      const turnCompleted = event.type === "turn.completed" && local.state.turns.has(event.payload.turnId);
      if (itemsChanged || turnCompleted) {
        const hasRuns = (nextState.historyWorkRuns?.length ?? 0) > 0;
        if (hasRuns || exceedsWindowBudget(nextState, viewportTrimLimitsForPressure(deps.getPressure()))) {
          nextState = compactHistoryWork(nextState);
        }
      }

      const reattachedByRollback = local.state.hasNewer === true && nextState.hasNewer !== true;
      if (reattachedByRollback && newerReq !== null) {
        newerReq = null;
        newerBuffer = null;
      }

      if (
        event.type === "thread.rolledBack" &&
        nextState.items.size === 0 &&
        nextState.requests.size === 0 &&
        nextState.hasNewer !== true &&
        olderReq === null &&
        newerReq === null
      ) {
        const globalLoad = deps.getGlobalLoad();
        if (
          globalLoad?.status === "ready" &&
          (globalLoad.state.items.size > 0 || globalLoad.state.requests.size > 0 || !globalLoad.state.hasMore)
        ) {
          deps.setLocalLoad(null);
          return;
        }
      }

      deps.setLocalLoad({
        ...local,
        state: nextState,
        ...(reattachedByRollback ? { loadingNewer: false, newerError: null } : {}),
      });
    },

    onReset(threadStillExists: boolean) {
      if (disposed) return;
      cancelInFlight();
      const pendingTarget = lastSeekTarget;
      clearSeekTracking();
      if (!threadStillExists) {
        rememberedOrdinal = null;
        deps.setLocalLoad(null);
        return;
      }
      const local = deps.getLocalLoad();
      if (local === null && rememberedOrdinal === null) return;

      const target =
        rememberedOrdinal ??
        pendingTarget ??
        (local?.status === "ready" && local.state.hasNewer === true ? windowBounds(local.state).oldest : null);

      if (target !== null) {
        if (deps.isActive()) {
          deps.setLocalLoad(null);
          void runSeek(target, "restore");
        } else {
          deps.setLocalLoad(null);
        }
      } else {
        deps.setLocalLoad(null);
      }
    },

    onClear() {
      if (disposed) return;
      cancelInFlight();
      clearSeekTracking();
      rememberedOrdinal = null;
      deps.setLocalLoad(null);
    },

    onGlobalForbidden() {
      if (disposed) return;
      cancelInFlight();
      clearSeekTracking();
      cache.deleteThread(threadId);
      if (deps.getLocalLoad() !== null) {
        deps.setLocalLoad(null);
      }
    },

    dispose() {
      if (disposed) return;
      if (deps.isActive() || deps.getLocalLoad() !== null) park();
      disposed = true;
      cancelInFlight();
      clearSeekTracking();
    },
  };
}
