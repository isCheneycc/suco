// Standalone Host-side OpenUI search projection transport pipeline and bounded LRU cache.
// Transiently attaches bounded `openUiSearch` to `assistant_message` items at transport boundaries
// (`thread.history` and real-time `item.recorded` WebSocket pushes) without mutating source objects,
// persisting to SQLite, or depending on the legacy `suco-ui` precompiler.

import { createHash } from "node:crypto";
import type { Item, OpenUiSearchEntry } from "@suco/protocol";
import {
  fitHistoryPageToBudget,
  HISTORY_PAGE_BYTES,
  HISTORY_PAGE_MAX_FRAME_BYTES,
  type HistoryPageFitOptions,
  type HistoryPagePayload,
} from "../api/historyPage.ts";
import { projectAssistantOpenUiSearchEntries } from "./openuiProjector.ts";

export const OPENUI_SEARCH_CACHE_MAX_ENTRIES = 128;
export const OPENUI_SEARCH_CACHE_MAX_BYTES = 1 * 1024 * 1024;
export const OPENUI_SEARCH_CACHE_MAX_ENTRY_BYTES = 128 * 1024;
/**
 * Hard serialized UTF-8 wire budget across ALL `openUiSearch` blocks in a single assistant message (MF-5).
 * Ensures multi-block or heavily escaped OpenUI projections are deterministically bounded rather than
 * silently dropped at transport boundaries.
 */
export const OPENUI_SEARCH_MAX_MESSAGE_WIRE_BYTES = 32 * 1024;
/** Minimum remaining byte budget needed for any valid transient `openUiSearch` payload; smaller budgets skip projection. */
export const OPENUI_SEARCH_MIN_USEFUL_BUDGET_BYTES = 128;

/** Exact byte overhead of appending `,"openUiSearch":` to a JSON-serialized assistant item object. */
const OPENUI_SEARCH_FIELD_OVERHEAD_BYTES = Buffer.byteLength(',"openUiSearch":');

/** Allocates an independent flat V8 string copy so cached entries never retain parent Markdown `SlicedString`s (M4). */
function detachString(value: string): string {
  return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}

/** Truncates a string so `JSON.stringify(text)` fits strictly within `maxJsonBytes` UTF-8 bytes without splitting surrogate pairs. */
function truncateTextToJsonByteBudget(text: string, maxJsonBytes: number): string {
  if (maxJsonBytes <= 2 || text.length === 0) return "";
  if (Buffer.byteLength(JSON.stringify(text)) <= maxJsonBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    let mid = (lo + hi + 1) >> 1;
    // Avoid splitting a UTF-16 surrogate pair at the slice boundary.
    if (mid > 0 && mid < text.length) {
      const code = text.charCodeAt(mid - 1);
      if (code >= 0xd800 && code <= 0xdbff) mid -= 1;
    }
    if (mid <= lo) break;
    const candidate = text.slice(0, mid);
    if (Buffer.byteLength(JSON.stringify(candidate)) <= maxJsonBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, lo);
}

/** Exact UTF-8 JSON overhead of attaching `,"openUiSearch":entries` to a serialized assistant item. */
export function measureOpenUiSearchWireBytes(entries: readonly OpenUiSearchEntry[]): number {
  return entries.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(entries)) + OPENUI_SEARCH_FIELD_OVERHEAD_BYTES;
}

/** Bounds all `openUiSearch` entries for one message so their total serialized wire overhead never exceeds `maxTotalWireBytes`. */
export function boundOpenUiSearchWireBudget(
  entries: readonly OpenUiSearchEntry[],
  maxTotalWireBytes: number = OPENUI_SEARCH_MAX_MESSAGE_WIRE_BYTES,
): readonly OpenUiSearchEntry[] {
  if (entries.length === 0) return entries;
  const totalBytes = measureOpenUiSearchWireBytes(entries);
  if (totalBytes <= maxTotalWireBytes) return entries;

  const perEntryOverhead = 64;
  const availableForTexts = Math.max(
    0,
    maxTotalWireBytes - OPENUI_SEARCH_FIELD_OVERHEAD_BYTES - 2 - entries.length * perEntryOverhead,
  );
  const perEntryTextBudget = Math.max(32, Math.floor(availableForTexts / entries.length));
  const bounded = entries.map((entry) => ({
    index: entry.index,
    rawHash: entry.rawHash,
    text: truncateTextToJsonByteBudget(entry.text, perEntryTextBudget),
  }));
  // Exact final trim in case `rawHash` lengths or array commas exceed the conservative per-entry overhead.
  let currentBytes = measureOpenUiSearchWireBytes(bounded);
  for (let i = bounded.length - 1; i >= 0 && currentBytes > maxTotalWireBytes; i--) {
    const excess = currentBytes - maxTotalWireBytes;
    const curTextBytes = Buffer.byteLength(JSON.stringify(bounded[i]!.text));
    const targetBytes = Math.max(2, curTextBytes - excess - 4);
    bounded[i] = { ...bounded[i]!, text: truncateTextToJsonByteBudget(bounded[i]!.text, targetBytes) };
    currentBytes = measureOpenUiSearchWireBytes(bounded);
  }
  return bounded;
}

/** Fast O(1)-ish gate: skips plain text and regular code fences without scanning Markdown or hashing. */
export function mayContainOpenUiFences(text: string): boolean {
  if (text.length === 0) return false;
  if (!text.includes("```") && !text.includes("~~~")) return false;
  return /openui/i.test(text);
}

export interface OpenUiSearchBatch {
  readonly entries: readonly OpenUiSearchEntry[];
  /** Exact UTF-8 JSON overhead added when attaching `,"openUiSearch":...`. */
  readonly wireBytes: number;
  /** Approximate JS heap footprint for LRU byte budgeting. */
  readonly memBytes: number;
}

export interface OpenUiSearchCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxEntryBytes?: number;
}

export interface OpenUiSearchCache {
  getOrProject(text: string): OpenUiSearchBatch;
  size(): number;
  estimatedBytes(): number;
  clear(): void;
}

const EMPTY_OPENUI_SEARCH_BATCH: OpenUiSearchBatch = Object.freeze({
  entries: Object.freeze([]),
  wireBytes: 0,
  memBytes: 0,
});

function textSignature(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function estimateOpenUiSearchMemBytes(entries: readonly OpenUiSearchEntry[]): number {
  let bytes = 128;
  for (const entry of entries) {
    bytes += 96 + entry.rawHash.length * 2 + entry.text.length * 2;
  }
  return bytes;
}

/** Creates an isolated bounded LRU cache for Host-side OpenUI search projection. */
export function createOpenUiSearchCache(options: OpenUiSearchCacheOptions = {}): OpenUiSearchCache {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? OPENUI_SEARCH_CACHE_MAX_ENTRIES));
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? OPENUI_SEARCH_CACHE_MAX_BYTES));
  const maxEntryBytes = Math.max(1024, Math.floor(options.maxEntryBytes ?? OPENUI_SEARCH_CACHE_MAX_ENTRY_BYTES));

  const cache = new Map<string, OpenUiSearchBatch>();
  let totalBytes = 0;

  const evict = () => {
    while (cache.size > maxEntries || totalBytes > maxBytes) {
      const oldest = cache.entries().next();
      if (oldest.done) break;
      const [key, entry] = oldest.value;
      cache.delete(key);
      totalBytes = Math.max(0, totalBytes - entry.memBytes);
    }
  };

  return {
    getOrProject(text) {
      if (!mayContainOpenUiFences(text)) return EMPTY_OPENUI_SEARCH_BATCH;

      const key = textSignature(text);
      const cached = cache.get(key);
      if (cached !== undefined) {
        cache.delete(key);
        cache.set(key, cached);
        return cached;
      }

      // Detach strings from large parent Markdown buffers before bounding and LRU storage (M4).
      const entries = boundOpenUiSearchWireBudget(
        projectAssistantOpenUiSearchEntries(text).map((entry) => ({
          index: entry.index,
          rawHash: detachString(entry.rawHash),
          text: detachString(entry.text),
        })),
      );
      const wireBytes = measureOpenUiSearchWireBytes(entries);
      const memBytes = estimateOpenUiSearchMemBytes(entries);
      const batch: OpenUiSearchBatch = { entries, wireBytes, memBytes };

      if (memBytes <= maxEntryBytes && memBytes <= maxBytes) {
        cache.set(key, batch);
        totalBytes += memBytes;
        evict();
      }
      return batch;
    },
    size() {
      return cache.size;
    },
    estimatedBytes() {
      return totalBytes;
    },
    clear() {
      cache.clear();
      totalBytes = 0;
    },
  };
}

export const defaultOpenUiSearchCache: OpenUiSearchCache = createOpenUiSearchCache();

export interface OpenUiSearchOptions {
  readonly cache?: OpenUiSearchCache;
}

/**
 * Transiently enriches one `assistant_message` item with bounded `openUiSearch` entries if it contains
 * eligible OpenUI fences and its serialized overhead fits within `remainingByteBudget` (and the 32 KiB
 * per-message cap). Returns the original reference untouched when skipped or over budget; never mutates `item`.
 */
export function enrichAssistantItemWithOpenUiSearch<T extends Item>(
  item: T,
  remainingByteBudget?: number,
  options?: OpenUiSearchOptions,
): T {
  if (item.kind !== "assistant_message" || item.openUiSearch !== undefined) {
    return item;
  }
  const maxBudget =
    remainingByteBudget !== undefined && Number.isFinite(remainingByteBudget)
      ? Math.min(Math.floor(remainingByteBudget), OPENUI_SEARCH_MAX_MESSAGE_WIRE_BYTES)
      : OPENUI_SEARCH_MAX_MESSAGE_WIRE_BYTES;
  // Early return before scanning/projecting when remaining budget cannot fit any OpenUI search payload.
  if (maxBudget < OPENUI_SEARCH_MIN_USEFUL_BUDGET_BYTES) return item;
  if (!mayContainOpenUiFences(item.text)) return item;

  const cache = options?.cache ?? defaultOpenUiSearchCache;
  const batch = cache.getOrProject(item.text);
  if (batch.entries.length === 0 || batch.wireBytes > maxBudget) return item;

  return {
    ...item,
    openUiSearch: [...batch.entries],
  };
}

/**
 * Attaches transient `openUiSearch` entries to eligible OpenUI assistant items BEFORE history page budget
 * slicing (`fitHistoryPageToBudget`), so every loaded OpenUI message on the returned page is guaranteed to
 * carry its deterministic ⌘F projection while total page size strictly respects `HISTORY_PAGE_BYTES` (M6).
 */
export function attachHistoryOpenUiSearch<T extends HistoryPagePayload>(history: T, options?: OpenUiSearchOptions): T {
  let hasOpenUiCandidate = false;
  for (const item of history.items) {
    if (item.kind === "assistant_message" && item.openUiSearch === undefined && mayContainOpenUiFences(item.text)) {
      hasOpenUiCandidate = true;
      break;
    }
  }
  if (!hasOpenUiCandidate) return history;

  const cache = options?.cache ?? defaultOpenUiSearchCache;
  let changed = false;
  const nextItems = history.items.map((item) => {
    if (item.kind !== "assistant_message" || item.openUiSearch !== undefined || !mayContainOpenUiFences(item.text)) {
      return item;
    }
    const batch = cache.getOrProject(item.text);
    if (batch.entries.length === 0 || batch.wireBytes > OPENUI_SEARCH_MAX_MESSAGE_WIRE_BYTES) {
      return item;
    }
    changed = true;
    return { ...item, openUiSearch: [...batch.entries] };
  });

  return changed ? { ...history, items: nextItems } : history;
}

/**
 * Fits a raw history page to `pageByteBudget` in a single pass while preserving `openUiSearch` on every
 * loaded OpenUI message (MF-5):
 * - Multi-item pages slice strictly inside `pageByteBudget` AFTER attaching bounded `openUiSearch`.
 * - Single-item pages never deadlock pagination (`fitHistoryPageToBudget` keeps >= 1 item), AND if attaching
 *   `openUiSearch` pushed a single item over `pageByteBudget`, strips `openUiSearch` on that single oversized
 *   item so the returned page respects `pageByteBudget` whenever the raw item itself fits.
 */
export function fitHistoryPageWithOpenUiSearch<T extends HistoryPagePayload>(
  rawPage: T,
  pageByteBudget: number = HISTORY_PAGE_BYTES,
  options?: OpenUiSearchOptions & { readonly fit?: HistoryPageFitOptions },
): T {
  const effectiveBudget = Math.min(pageByteBudget, HISTORY_PAGE_MAX_FRAME_BYTES);
  const cache = options?.cache ?? defaultOpenUiSearchCache;
  const prepareItem = (item: Item): Item => {
    if (item.kind !== "assistant_message" || item.openUiSearch !== undefined || !mayContainOpenUiFences(item.text)) {
      return item;
    }
    const batch = cache.getOrProject(item.text);
    if (batch.entries.length === 0 || batch.wireBytes > OPENUI_SEARCH_MAX_MESSAGE_WIRE_BYTES) {
      return item;
    }
    return { ...item, openUiSearch: [...batch.entries] };
  };
  const fit: HistoryPageFitOptions = options?.fit ? { ...options.fit, prepareItem } : { mode: "before", prepareItem };
  const fitted = fitHistoryPageToBudget(rawPage, effectiveBudget, fit) as T;
  if (
    fitted.items.length === 1 &&
    fitted.requests.length === 0 &&
    fitted.items[0]!.kind === "assistant_message" &&
    fitted.items[0]!.openUiSearch !== undefined &&
    Buffer.byteLength(JSON.stringify(fitted)) > effectiveBudget
  ) {
    const { openUiSearch: _dropped, ...withoutSearch } = fitted.items[0]!;
    return { ...fitted, items: [withoutSearch] };
  }
  return fitted;
}
