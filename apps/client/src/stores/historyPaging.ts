// Policy for browsing only. Explicit find/locate jumps stop at their target instead of a viewport budget.
import type { ConversationRow, ConversationState } from "./conversation.ts";
import { estimateConversationBytes } from "./conversationBudget.ts";
import { rowContainsKey } from "./rowSpecs.ts";

const MIB = 1024 * 1024;
export const HISTORY_IDLE_MS = 20_000;
export const HISTORY_TAIL = { maxEntries: 200, maxBytes: 2 * MIB };

export function historyIsDeep(state: ConversationState): boolean {
  return state.items.size + state.requests.size >= 1500 || estimateConversationBytes(state) >= 8 * MIB;
}

// Keep some distance between the trim threshold and the retention target to avoid churn.
export function historyNeedsTrim(state: ConversationState): boolean {
  return state.items.size + state.requests.size > 350 || estimateConversationBytes(state) > 3 * MIB;
}

export type HistoryDemand = "opening" | "up" | "explicit";
export interface HistoryWindow {
  top: number;
  viewport: number;
  /** Excludes any artificial trailing space. */
  content: number;
  empty?: boolean;
}

export function historyStep(
  demand: HistoryDemand,
  pages: number,
  window: HistoryWindow,
  pressure: "normal" | "deep" | "critical",
): "load" | "pause" | "stop" | "wait" {
  const { top, viewport, content } = window;
  if (!window.empty && (viewport <= 0 || content <= 0)) return "wait";
  if (demand === "explicit" && pages === 0) return "load";
  if (!window.empty && demand === "opening" && content > viewport + 1) return "stop";
  // A wheel event can arrive before its scroll sample. Only an active approach can wait for it.
  if (!window.empty && top > viewport) return demand === "up" && pages === 0 ? "wait" : "stop";
  if (pressure === "critical" || pages >= 3) return "pause";
  if (pressure === "deep") {
    if (pages > 0 || demand === "opening") return "pause";
    if (!window.empty && top > 1) return "wait";
  }
  return "load";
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

/** An earlier page can replace a partial fold's synthetic key. Only follow a real member of that fold. */
export function mergedHistoryIndex(first: ConversationRow, rows: readonly ConversationRow[]): number | null {
  const member =
    first.kind === "episode" || first.kind === "activity"
      ? first.innerKeys[0]
      : first.kind === "tools"
        ? first.rows[0]?.key
        : first.kind === "item"
          ? first.key
          : undefined;
  if (!member || rows.some((row) => row.key === first.key)) return null;
  const index = rows.findIndex((row) => rowContainsKey(row, member));
  return index < 0 ? null : index;
}

type Position = { index: number; offset: number } | null;
type Boundary = { first: ConversationRow; index: number; top: number; short: boolean; position: Promise<Position> };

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
      sample = { first, index, top: window.top, short: window.content < window.viewport, position: measure() };
    },
    async merged(rows: readonly ConversationRow[]) {
      const captured = sample;
      if (!captured) return null;
      const position = await captured.position;
      if (captured !== sample || position?.index !== captured.index) return null;
      sample = null;
      const exact = captured.short ? rows.findIndex((row) => row.key === captured.first.key) : -1;
      const index = exact >= 0 ? exact : mergedHistoryIndex(captured.first, rows);
      return index === null ? null : { index, offset: position.offset };
    },
  };
}

/** A rollback retains the cursor. Trimming advances it, and must not start a backfill. */
export function needsEmptyHistoryRecovery(previous: number | null, current: number | null): boolean {
  return previous !== null && current !== null && current <= previous;
}
