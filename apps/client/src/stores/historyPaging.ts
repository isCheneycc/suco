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

/**
 * True when a window mutation trimmed the top (older edge shifted forward) or mutated both head and tail
 * simultaneously (where `<List>` cannot apply a single-end `maintainVisibleContentPosition` splice and UI
 * must restore the measured anchor row & in-row offset explicitly).
 */
export function needsForcedAnchorRestore(
  before: { readonly oldest: number | null; readonly newest: number | null },
  after: { readonly oldest: number | null; readonly newest: number | null },
): boolean {
  const headTrimmed = before.oldest !== null && after.oldest !== null && after.oldest > before.oldest;
  if (headTrimmed) return true;
  const headChanged = before.oldest !== after.oldest;
  const tailChanged = before.newest !== after.newest;
  return headChanged && tailChanged;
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
      if (sample?.first.key === first.key && sample.index === index && sample.top === window.top) return;
      const entry: Boundary = {
        first,
        rows,
        index,
        top: window.top,
        short: window.content < window.viewport,
        mergedCalled: false,
        position: Promise.resolve({ position: null, beforeMerge: false }),
      };
      entry.position = measure().then(
        (position) => ({ position, beforeMerge: !entry.mergedCalled }),
        () => ({ position: null, beforeMerge: false }),
      );
      sample = entry;
    },
    async merged(rows: readonly ConversationRow[], options?: { readonly forceExact?: boolean }) {
      const captured = sample;
      if (!captured) return null;
      captured.mergedCalled = true;
      const { position, beforeMerge } = await captured.position;
      if (captured !== sample || !position || !Number.isInteger(position.index) || !Number.isFinite(position.offset)) {
        return null;
      }
      sample = null;
      // When `measure()` completed before merge, `captured.rows[position.index]` is the exact pre-merge top row
      // even if `onViewableItemsChanged` lagged by a row during fast scrolling; otherwise require strict index match.
      const targetRow =
        position.index === captured.index ? captured.first : beforeMerge ? captured.rows[position.index] : undefined;
      if (!targetRow) return null;
      if (options?.forceExact) {
        const index = findRowAfterWindowChange(targetRow, rows);
        return index < 0 ? null : { index, offset: position.offset };
      }
      const exact = captured.short ? rows.findIndex((row) => row.key === targetRow.key) : -1;
      const index = exact >= 0 ? exact : mergedHistoryIndex(targetRow, rows);
      return index === null ? null : { index, offset: position.offset };
    },
  };
}

/** A rollback retains the cursor. Trimming advances it, and must not start a backfill. */
export function needsEmptyHistoryRecovery(previous: number | null, current: number | null): boolean {
  return previous !== null && current !== null && current <= previous;
}
