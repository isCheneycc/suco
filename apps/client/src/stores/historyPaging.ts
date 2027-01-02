// Unidirectional older-history paging policy for browsing. Explicit find/locate jumps use `loadUntil` instead.
import type { ConversationRow, ConversationState } from "./conversation.ts";
import { estimateConversationBytes } from "./conversationBudget.ts";
import { findRowAfterWindowChange } from "./historyAnchor.ts";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";
import { isMinimapUserRow } from "./turnMinimap.ts";

const MIB = 1024 * 1024;

const OPENING_FILL_LIMIT = 3;
const OPENING_PREFETCH_STALL_LIMIT = 2;

export function historyIsDeep(state: ConversationState): boolean {
  return state.items.size + state.requests.size >= 1500 || estimateConversationBytes(state) >= 8 * MIB;
}

export type HistoryDemand = "opening" | "up" | "explicit";
export type HistoryPressure = "normal" | "high" | "deep" | "critical";

export interface HistoryWindow {
  top: number;
  viewport: number;
  /** Excludes any artificial trailing space. */
  content: number;
  empty?: boolean;
}

// Byte limits apply to the retained suffix before requesting another page.
const OPENING_TARGETS = {
  normal: { screens: 3.5, questions: 4, maxPages: 4, maxBytes: 6 * MIB },
  high: { screens: 2, questions: 2, maxPages: 2, maxBytes: 3 * MIB },
  critical: { screens: 1.5, questions: 2, maxPages: 1, maxBytes: 2 * MIB },
};

function countMinimapUserRows(rows: readonly ConversationRow[], limit: number): number {
  let count = 0;
  for (const row of rows) {
    if (isMinimapUserRow(row) && ++count >= limit) break;
  }
  return count;
}

/** One budget per retained suffix. Hiding a warm list does not replenish it. */
export function createOpeningBudget() {
  let fillPages = 0;
  let prefetchPages = 0;
  let lastQuestions = -1;
  let questionOnlyPages = 0;

  return {
    recoverEmpty() {
      fillPages = 0;
    },
    // Consume a page only when the caller is ready to issue the serial request.
    take(
      window: HistoryWindow,
      state: ConversationState,
      level: MemoryPressureLevel,
      canPrefetch: boolean,
      mainRows: readonly ConversationRow[] | null,
    ): "wait" | "stop" | "fill" | "prefetch" {
      const { viewport, content } = window;
      if (!window.empty && (viewport <= 0 || content <= 0)) return "wait";
      if (window.empty || content < viewport) {
        if (fillPages >= OPENING_FILL_LIMIT) return "stop";
        fillPages++;
        return "fill";
      }

      const target = OPENING_TARGETS[level];
      if (
        !canPrefetch ||
        prefetchPages >= target.maxPages ||
        historyIsDeep(state) ||
        estimateConversationBytes(state) >= target.maxBytes
      ) {
        return "stop";
      }

      if (content >= target.screens * viewport) {
        if (!mainRows) return "stop";
        // Check progress here, not on response. Hidden warm lists freeze their rows until reactivated.
        const questions = countMinimapUserRows(mainRows, target.questions);
        if (questions >= target.questions) return "stop";
        if (questions !== lastQuestions) {
          lastQuestions = questions;
          questionOnlyPages = 0;
        }
        if (questionOnlyPages >= OPENING_PREFETCH_STALL_LIMIT) return "stop";
        questionOnlyPages++;
      } else {
        questionOnlyPages = 0;
      }
      prefetchPages++;
      return "prefetch";
    },
  };
}

/**
 * Prefetch trigger distance (pt) from the top edge when browsing older history.
 * Even under pressure, leave room for a scroll sample, the request and a list layout.
 * Opening a session has a separate, smaller budget until the user actually scrolls up.
 */
export function historyPrefetchThreshold(viewport: number, pressure: HistoryPressure): number {
  if (!Number.isFinite(viewport) || viewport <= 0) return 1;
  switch (pressure) {
    case "normal":
      return 4 * viewport;
    case "deep":
      return 3 * viewport;
    case "high":
      return 2 * viewport;
    case "critical":
      return 1.5 * viewport;
  }
}

/**
 * Maximum consecutive older pages fetched in a single burst without content moving past the prefetch threshold.
 * - `explicit`: single-page retry after a fetch failure.
 * - `up`: bounded per continuous gesture so collapsed short pages cannot cause an unbounded loop.
 */
function historyBurstLimit(demand: Exclude<HistoryDemand, "opening">, pressure: HistoryPressure): number {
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
  demand: Exclude<HistoryDemand, "opening">,
  pages: number,
  window: HistoryWindow,
  pressure: HistoryPressure,
): "load" | "pause" | "stop" | "wait" {
  const { top, viewport, content } = window;
  if (!window.empty && (viewport <= 0 || content <= 0)) return "wait";
  if (demand === "explicit" && pages === 0) return "load";
  const threshold = historyPrefetchThreshold(viewport, pressure);
  // A wheel/key event can arrive before its scroll sample. Only the start of an active approach can wait for it.
  if (!window.empty && top > threshold) {
    return demand === "up" && pages === 0 ? "wait" : "stop";
  }
  if (pages >= historyBurstLimit(demand, pressure)) return "pause";
  return "load";
}

/** Verifies that a completed older-page fetch made strict backward cursor progress (or reached the start). */
export function didHistoryAdvance(
  beforeCursor: number | null,
  afterCursor: number | null,
  stillHasMore: boolean,
): boolean {
  if (!stillHasMore) return true;
  if (afterCursor === null) return false;
  if (beforeCursor === null) return true;
  return afterCursor < beforeCursor;
}

/** Must match NSH 0.11.1 `nsh-js/src/list.rs` `FULL_KEY_DIFF_LIMIT`. */
export const NATIVE_LIST_KEY_DIFF_LIMIT = 4096;

/**
 * Whether NSH's array + `keyExtractor` diff (`ListDiff::splice` or `ListDiff::new_partial` -> `reorder_sparse`)
 * natively preserves `anchorKey`'s measurement and scroll anchor across `beforeRows -> afterRows`:
 * - Unchanged prefix, shifted suffix, and single-end mutations preserve every surviving row natively.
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
