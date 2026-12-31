// Policy for browsing only. Explicit find/locate jumps stop at their target instead of a viewport budget.
import type { ConversationRow, ConversationState } from "./conversation.ts";
import { estimateConversationBytes } from "./conversationBudget.ts";
import { findRowAfterWindowChange } from "./historyAnchor.ts";
import { viewportTrimLimitsForPressure, exceedsWindowBudget } from "./historyWindow.ts";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";

const MIB = 1024 * 1024;
export const HISTORY_IDLE_MS = 20_000;
export const HISTORY_TRIM_SETTLE_MS = 1_500;
const defaults = viewportTrimLimitsForPressure("normal");
export const HISTORY_TAIL = { maxEntries: defaults.targetEntries, maxBytes: defaults.targetBytes };

export function historyIsDeep(state: ConversationState): boolean {
  return state.items.size + state.requests.size >= 1500 || estimateConversationBytes(state) >= 8 * MIB;
}

// Keep some distance between the trim threshold and the retention target to avoid churn.
export function historyNeedsTrim(state: ConversationState, level: MemoryPressureLevel = "normal"): boolean {
  return exceedsWindowBudget(state, viewportTrimLimitsForPressure(level));
}

export type HistoryDirection = "older" | "newer";
export type HistoryDemand = "opening" | "up" | "down" | "explicit";
export type HistoryPressure = "normal" | "high" | "deep" | "critical";

export interface HistoryWindow {
  top: number;
  /** Distance from the bottom of real content (excluding artificial footer/spacer). Derived when omitted. */
  bottom?: number;
  viewport: number;
  /** Excludes any artificial trailing space. */
  content: number;
  empty?: boolean;
}

/**
 * Prefetch trigger distance (pt) from the target edge.
 * Memory pressure only tightens speculative prefetch distance — it never dead-ends scrolling or requires a manual button.
 */
export function historyPrefetchThreshold(viewport: number, pressure: HistoryPressure): number {
  if (!Number.isFinite(viewport) || viewport <= 0) return 1;
  switch (pressure) {
    case "normal":
      return viewport;
    case "high":
    case "deep":
      return Math.max(1, Math.round(viewport * 0.4));
    case "critical":
      return 1;
  }
}

/**
 * Maximum consecutive pages fetched in a single burst without content moving past the prefetch threshold.
 * - `opening`: fills the first screen across ALL pressure tiers (up to 3 collapsed pages per open).
 * - `explicit`: single-page retry after a fetch failure.
 * - `up` / `down`: bounded per continuous gesture so collapsed short pages cannot cause an unbounded loop;
 *   a fresh user gesture starts a new burst.
 */
export function historyBurstLimit(demand: HistoryDemand, pressure: HistoryPressure): number {
  if (demand === "opening") return 3;
  if (demand === "explicit") return 1;
  switch (pressure) {
    case "normal":
      return 3;
    case "high":
    case "deep":
      return 2;
    case "critical":
      return 1;
  }
}

export function historyStep(
  demand: HistoryDemand,
  pages: number,
  window: HistoryWindow,
  pressure: HistoryPressure,
): "load" | "pause" | "stop" | "wait" {
  const { top, viewport, content } = window;
  if (!window.empty && (viewport <= 0 || content <= 0)) return "wait";
  if (demand === "explicit" && pages === 0) return "load";
  if (!window.empty && demand === "opening" && content > viewport + 1) return "stop";
  if (demand === "opening") {
    return pages >= historyBurstLimit("opening", pressure) ? "pause" : "load";
  }
  const edgeDistance = demand === "down" ? (window.bottom ?? Math.max(0, content - top - viewport)) : top;
  const threshold = historyPrefetchThreshold(viewport, pressure);
  // A wheel/key event can arrive before its scroll sample. Only the start of an active approach can wait for it.
  if (!window.empty && edgeDistance > threshold) {
    return (demand === "up" || demand === "down") && pages === 0 ? "wait" : "stop";
  }
  if (pages >= historyBurstLimit(demand, pressure)) return "pause";
  return "load";
}

/** Verifies that a completed page fetch made strict cursor progress (or reached the terminal boundary). */
export function didHistoryAdvance(
  direction: HistoryDirection,
  beforeCursor: number | null,
  afterCursor: number | null,
  stillHasMore: boolean,
): boolean {
  if (!stillHasMore) return true;
  if (afterCursor === null) return false;
  if (beforeCursor === null) return true;
  return direction === "older" ? afterCursor < beforeCursor : afterCursor > beforeCursor;
}

/** Keep the whole visible exchange, including any work folded into its first visible row. */
export function visibleHistoryFloor(rows: readonly ConversationRow[], firstKey: string): number | null {
  const index = rows.findIndex((row) => row.key === firstKey);
  for (let i = index; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === "item" && row.item.kind === "user_message" && !row.steered) return row.item.ordinal;
  }
  return null;
}

/** Must match NSH 0.11.1 `nsh-js/src/list.rs` `FULL_KEY_DIFF_LIMIT`. */
export const NATIVE_LIST_KEY_DIFF_LIMIT = 4096;

/**
 * Whether NSH's array + `keyExtractor` diff (`ListDiff::splice` or `ListDiff::new_partial` -> `reorder_sparse`)
 * natively preserves `anchorKey`'s measurement and scroll anchor across `beforeRows -> afterRows`:
 * - Unchanged prefix, shifted suffix, and single-end mutations preserve every surviving row natively.
 * - Two-sided sliding-window mutations preserve every surviving in-order row when both sides of the changed
 *   middle stay within `NATIVE_LIST_KEY_DIFF_LIMIT` (4096).
 * - Returns `false` when `anchorKey` disappeared/changed (e.g. a merged fold), moved past its surviving neighbors,
 *   or fell inside a changed middle larger than `NATIVE_LIST_KEY_DIFF_LIMIT`.
 */
export function canNativeListPreserveRow(
  beforeRows: readonly ConversationRow[],
  afterRows: readonly ConversationRow[],
  anchorKey: string,
  beforeIndex?: number,
): boolean {
  if (beforeRows.length === 0 || afterRows.length === 0 || anchorKey === "") return false;
  const oldIdx =
    beforeIndex !== undefined &&
    Number.isInteger(beforeIndex) &&
    beforeIndex >= 0 &&
    beforeIndex < beforeRows.length &&
    beforeRows[beforeIndex]!.key === anchorKey
      ? beforeIndex
      : beforeRows.findIndex((row) => row.key === anchorKey);
  if (oldIdx < 0) return false;
  const newIdx = afterRows.findIndex((row) => row.key === anchorKey);
  if (newIdx < 0) return false;

  const max = Math.min(beforeRows.length, afterRows.length);
  let start = 0;
  while (start < max && beforeRows[start]!.key === afterRows[start]!.key) {
    start++;
  }
  let end = 0;
  while (
    end < max - start &&
    beforeRows[beforeRows.length - 1 - end]!.key === afterRows[afterRows.length - 1 - end]!.key
  ) {
    end++;
  }
  if (oldIdx < start || oldIdx >= beforeRows.length - end) {
    return true;
  }

  const removed = beforeRows.length - start - end;
  const inserted = afterRows.length - start - end;
  if (removed === 0 || inserted === 0) {
    return true;
  }
  if (removed > NATIVE_LIST_KEY_DIFF_LIMIT || inserted > NATIVE_LIST_KEY_DIFF_LIMIT) {
    return false;
  }

  // Mirror `nsh-core` `ListDiff::stayed`: an interior matched row keeps its anchor when at least one
  // surviving immediate neighbor remains adjacent, or when neither immediate neighbor survived.
  const prevKey = oldIdx > 0 ? beforeRows[oldIdx - 1]!.key : null;
  const nextKey = oldIdx + 1 < beforeRows.length ? beforeRows[oldIdx + 1]!.key : null;
  if (prevKey !== null && newIdx > 0 && afterRows[newIdx - 1]!.key === prevKey) return true;
  if (nextKey !== null && newIdx + 1 < afterRows.length && afterRows[newIdx + 1]!.key === nextKey) return true;
  const prevSurvived = prevKey !== null && afterRows.some((row) => row.key === prevKey);
  const nextSurvived = nextKey !== null && afterRows.some((row) => row.key === nextKey);
  return !prevSurvived && !nextSurvived;
}

/** An adjacent page or trim can replace a partial fold's synthetic key. Follow any surviving member of that fold. */
export function mergedHistoryIndex(first: ConversationRow, rows: readonly ConversationRow[]): number | null {
  if (rows.some((row) => row.key === first.key)) return null;
  const index = findRowAfterWindowChange(first, rows);
  return index < 0 ? null : index;
}

type Position = { index: number; offset: number } | null;
type MeasuredPosition = { position: Position; beforeMerge: boolean };
type Boundary = {
  first: ConversationRow;
  rows: readonly ConversationRow[];
  index: number;
  top: number;
  short: boolean;
  resolved: boolean;
  mergedCalled: boolean;
  position: Promise<MeasuredPosition>;
};

/** A reading anchor belongs to the view at merge time, independently of who requested the page. */
export function createHistoryBoundary() {
  let sample: Boundary | null = null;
  return {
    clear() {
      sample = null;
    },
    observe(
      rows: readonly ConversationRow[],
      window: HistoryWindow,
      visible: { index: number; key: string } | undefined,
      measure: () => Promise<Position>,
    ) {
      // A context separator can precede the partial fold. Validate the token against the
      // current snapshot, then the native measurement against that same row.
      const index = window.top <= 1 ? 0 : visible?.index;
      const first = index === undefined ? undefined : rows[index];
      if (index === undefined || !first || (window.top > 1 && first.key !== visible?.key)) {
        sample = null;
        return;
      }
      if (
        sample &&
        !sample.mergedCalled &&
        sample.first.key === first.key &&
        sample.index === index &&
        sample.top === window.top
      ) {
        return;
      }
      const entry: Boundary = {
        first,
        rows,
        index,
        top: window.top,
        short: window.content < window.viewport,
        resolved: false,
        mergedCalled: false,
        position: Promise.resolve({ position: null, beforeMerge: false }),
      };
      entry.position = measure().then(
        (position) => {
          entry.resolved = true;
          return { position, beforeMerge: !entry.mergedCalled };
        },
        () => {
          entry.resolved = true;
          return { position: null, beforeMerge: false };
        },
      );
      sample = entry;
    },
    async merged(rows: readonly ConversationRow[]) {
      const captured = sample;
      if (!captured) return null;
      captured.mergedCalled = true;
      // When measurement has not completed before merge, only `captured.first` could ever match.
      // If NSH already preserves it natively (and no short-page spacer disabled anchoring), skip awaiting.
      if (
        !captured.resolved &&
        !captured.short &&
        canNativeListPreserveRow(captured.rows, rows, captured.first.key, captured.index)
      ) {
        sample = null;
        return null;
      }
      const { position, beforeMerge } = await captured.position;
      if (captured !== sample || !position || !Number.isInteger(position.index) || !Number.isFinite(position.offset)) {
        return null;
      }
      sample = null;
      // When `measure()` completed before merge, `captured.rows[position.index]` is the exact pre-merge top row
      // even if `onViewableItemsChanged` lagged by a row during fast scrolling; otherwise require strict index match.
      const targetIndex = position.index === captured.index ? captured.index : beforeMerge ? position.index : -1;
      const targetRow = targetIndex >= 0 ? captured.rows[targetIndex] : undefined;
      if (!targetRow) return null;
      if (!captured.short && canNativeListPreserveRow(captured.rows, rows, targetRow.key, targetIndex)) {
        return null;
      }
      const index = findRowAfterWindowChange(targetRow, rows);
      return index < 0 ? null : { index, offset: position.offset };
    },
  };
}

/** A rollback retains the cursor. Trimming advances it, and must not start a backfill. */
export function needsEmptyHistoryRecovery(previous: number | null, current: number | null): boolean {
  return previous !== null && current !== null && current <= previous;
}

export interface VisibleRow {
  readonly key: string;
  readonly index: number;
}

export interface VisibleKeyRebindCandidate {
  readonly first: VisibleRow;
  readonly last: VisibleRow;
  readonly firstRowKey: string;
  readonly lastRowKey: string;
}

/**
 * Detects a stale `(first, last)` visible range whose indices still exist in `rows` while at least one
 * bound row key no longer matches (the NSH index-only `onViewableItemsChange` deduplication case).
 * Returns `null` when aligned (fast path for normal/streaming frames) or when indices are out of bounds.
 */
export function captureVisibleKeyRebind(
  rows: readonly ConversationRow[],
  first: VisibleRow | undefined,
  last: VisibleRow | undefined,
): VisibleKeyRebindCandidate | null {
  if (!first || !last) return null;
  if (!Number.isInteger(first.index) || !Number.isInteger(last.index)) return null;
  if (first.index < 0 || last.index < first.index || last.index >= rows.length) return null;
  const firstRow = rows[first.index]!;
  const lastRow = rows[last.index]!;
  if (firstRow.key === first.key && lastRow.key === last.key) return null;
  return {
    first,
    last,
    firstRowKey: firstRow.key,
    lastRowKey: lastRow.key,
  };
}

/**
 * Validates that a deferred `list.measureScrollPosition()` confirms a captured stale visible range before
 * rebinding its row keys:
 * - Native `first` / `last` did not change while waiting (native did not already re-report).
 * - The rows at `first.index` / `last.index` kept the exact keys captured when measurement started.
 * - The native measurement is valid and its top row index equals `captured.first.index`.
 */
export function resolveVisibleKeyRebind(
  captured: VisibleKeyRebindCandidate,
  current: {
    readonly rows: readonly ConversationRow[];
    readonly first: VisibleRow | undefined;
    readonly last: VisibleRow | undefined;
  },
  measured: Position,
): { readonly first: VisibleRow; readonly last: VisibleRow } | null {
  if (!measured || !Number.isInteger(measured.index) || !Number.isFinite(measured.offset)) return null;
  if (measured.index !== captured.first.index) return null;
  if (
    !current.first ||
    !current.last ||
    current.first.index !== captured.first.index ||
    current.first.key !== captured.first.key ||
    current.last.index !== captured.last.index ||
    current.last.key !== captured.last.key
  ) {
    return null;
  }
  const curFirstRow = current.rows[captured.first.index];
  const curLastRow = current.rows[captured.last.index];
  if (!curFirstRow || !curLastRow) return null;
  if (curFirstRow.key !== captured.firstRowKey || curLastRow.key !== captured.lastRowKey) return null;
  return {
    first: { index: captured.first.index, key: curFirstRow.key },
    last: { index: captured.last.index, key: curLastRow.key },
  };
}
