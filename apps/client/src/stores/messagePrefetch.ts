// Bounded lookahead target selection for `<List onPrefetch>` in MessageList: picks upcoming finalized
// assistant Markdown strings without exceeding per-callback budgets or thrashing `documentCache`.
// Pure (no NSH imports) so node:test covers every edge case.
import { DOCUMENT_CACHE_MAX_ITEM_CHARS } from "./boundedCache.ts";
import type { ConversationRow } from "./conversation.ts";

export const PREFETCH_MAX_ROWS = 12;
export const PREFETCH_MAX_CHARS = 48_000;
export const PREFETCH_MAX_ITEM_CHARS = Math.min(32_768, DOCUMENT_CACHE_MAX_ITEM_CHARS);

export interface RowSlice {
  readonly length: number;
  at(index: number): ConversationRow;
}

export interface PrefetchBudgets {
  maxRows?: number;
  maxChars?: number;
  maxItemChars?: number;
}

/**
 * Selects finalized assistant Markdown payloads from `rows[first..last]` within strict row and
 * character budgets. Deduplicates texts and skips oversized payloads that would evict warmer
 * entries from `documentCache`.
 */
export function collectPrefetchMarkdown(
  rows: RowSlice,
  first: number,
  last: number,
  budgets: PrefetchBudgets = {},
): readonly string[] {
  if (rows.length === 0 || !Number.isFinite(first) || !Number.isFinite(last)) return [];
  const maxRows = budgets.maxRows ?? PREFETCH_MAX_ROWS;
  const maxChars = budgets.maxChars ?? PREFETCH_MAX_CHARS;
  const maxItemChars = budgets.maxItemChars ?? PREFETCH_MAX_ITEM_CHARS;

  const start = Math.max(0, Math.floor(Math.min(first, last)));
  const end = Math.min(rows.length - 1, Math.floor(Math.max(first, last)));
  if (start > end) return [];

  const markdownTexts: string[] = [];
  const seenTexts = new Set<string>();
  let charTotal = 0;
  let visited = 0;

  for (let i = start; i <= end && visited < maxRows; i++) {
    visited++;
    const row = rows.at(i);
    if (row.kind !== "item" || row.item.kind !== "assistant_message") continue;
    const text = row.item.text;
    const len = text.length;
    if (len > 0 && len <= maxItemChars && charTotal + len <= maxChars && !seenTexts.has(text)) {
      seenTexts.add(text);
      markdownTexts.push(text);
      charTotal += len;
    }
  }

  return markdownTexts;
}
