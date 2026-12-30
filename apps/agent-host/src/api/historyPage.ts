import { fitHistoryRange, type HistoryPosition } from "../orchestration/historyWindow.ts";
import { MAX_FRAME_BYTES, type Item, type ThreadHistory } from "@suco/protocol";

/** Soft byte limit per `thread.history` page (well under the 8 MiB WebSocket frame limit to avoid memory spikes). */
export const HISTORY_PAGE_BYTES = 1024 * 1024;

/**
 * Hard serialized JSON ceiling for a `thread.history` page payload so the enclosing WebSocket response frame
 * always stays under the 8 MiB frame budget (`MAX_FRAME_BYTES - 64 KiB` in `ws.ts`).
 */
export const HISTORY_PAGE_MAX_FRAME_BYTES = MAX_FRAME_BYTES - 64 * 1024 - 512;

export type HistoryPagePayload = Omit<ThreadHistory, "sequence">;

export type HistoryPageFitOptions = HistoryPosition & {
  /** Optional lazy per-item enrichment run only after an item passes the raw byte budget check. */
  readonly prepareItem?: (item: Item) => Item;
};

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Keep the nearest entry even when oversized, so every nonempty page advances the cursor.
 *  Walk outwards from it, stopping each direction at the first entry that would exceed the budget. */
export function fitHistoryPageToBudget(
  page: HistoryPagePayload,
  maxBytes: number = HISTORY_PAGE_BYTES,
  options: HistoryPageFitOptions = { mode: "before" },
): HistoryPagePayload {
  const entries = [...page.items, ...page.requests].toSorted((a, b) => a.ordinal - b.ordinal);
  if (!entries.length) {
    return options.mode !== "before" && page.hasNewer === undefined ? { ...page, hasNewer: false } : page;
  }

  const turns = new Map(page.turns.map((turn) => [turn.id, turn]));
  const preparedItems = new Map<string, Item>();
  const { first, last, turnIds } = fitHistoryRange(entries, options, {
    threadId: page.threadId,
    maxBytes: Math.min(maxBytes, HISTORY_PAGE_MAX_FRAME_BYTES),
    turnBytes(id) {
      const turn = turns.get(id);
      return turn ? bytes(turn) : 0;
    },
    entryBytes(entry, available) {
      const raw = bytes(entry);
      if (!options.prepareItem || "request" in entry || raw > available) return raw;
      const prepared = options.prepareItem(entry);
      if (prepared === entry) return raw;
      preparedItems.set(entry.id, prepared);
      return bytes(prepared);
    },
  });
  const low = entries[first]!.ordinal;
  const high = entries[last]!.ordinal;
  const inRange = ({ ordinal }: { ordinal: number }) => low <= ordinal && ordinal <= high;
  const hasNewer = options.mode === "before" ? page.hasNewer : !!page.hasNewer || last < entries.length - 1;
  const keptItems = page.items.filter(inRange);
  return {
    threadId: page.threadId,
    items: preparedItems.size > 0 ? keptItems.map((item) => preparedItems.get(item.id) ?? item) : keptItems,
    requests: page.requests.filter(inRange),
    turns: page.turns.filter((turn) => turnIds.has(turn.id)),
    hasMore: page.hasMore || first > 0,
    ...(hasNewer !== undefined ? { hasNewer } : {}),
  };
}
