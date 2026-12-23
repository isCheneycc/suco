// Host-side bounded LRU precompilation pipeline for Suco Generative UI blocks.
// Transiently attaches `precompiledUi` to `assistant_message` items at transport boundaries (`thread.history`
// and real-time `item.recorded` WebSocket pushes) without ever mutating source objects or persisting to SQLite.

import { createHash } from "node:crypto";
import {
  type ContentBlockEnvelope,
  type Item,
  type PrecompiledUiEntry,
  UI_BLOCK_TYPE,
  UI_BLOCK_VERSION,
} from "@suco/protocol";
import { precompileAssistantUiBlocks, type PrecompiledUiBlockEntry } from "@suco/shared";
import { HISTORY_PAGE_BYTES, type HistoryPagePayload } from "../api/historyPage.ts";

export const HOST_UI_CACHE_MAX_ENTRIES = 256;
export const HOST_UI_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const HOST_UI_CACHE_MAX_ENTRY_BYTES = 512 * 1024;
/** Safety cap for one item's transient `precompiledUi` wire overhead (well below 1 MiB page / 8 MiB WS frame). */
export const HOST_UI_SINGLE_ITEM_MAX_BYTES = 512 * 1024;
/** Minimum remaining byte budget needed for any valid `precompiledUi` entry; smaller budgets skip compilation (M5). */
export const HOST_UI_MIN_USEFUL_BUDGET_BYTES = 128;

/** Exact byte overhead of appending `,"precompiledUi":` to a JSON-serialized assistant item object. */
const WIRE_FIELD_OVERHEAD_BYTES = Buffer.byteLength(',"precompiledUi":');

/** Allocates an independent flat V8 string copy so cached entries never retain parent Markdown `SlicedString`s (M4). */
function detachString(value: string): string {
  return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}

/** Detaches string slices from parent Markdown buffers so cached/streamed entries never retain V8 `SlicedString`s (M4). */
export function detachPrecompiledUiEntry(entry: PrecompiledUiBlockEntry): PrecompiledUiBlockEntry {
  const rawHash = detachString(entry.rawHash);
  const partialProp = entry.partial !== undefined ? { partial: entry.partial } : {};
  if (!entry.result.ok) {
    return {
      source: entry.source,
      index: entry.index,
      rawHash,
      ...partialProp,
      result: {
        ok: false,
        reason: detachString(entry.result.reason),
        fallbackText: detachString(entry.result.fallbackText),
      },
    };
  }
  const { doc } = entry.result;
  return {
    source: entry.source,
    index: entry.index,
    rawHash,
    ...partialProp,
    result: {
      ok: true,
      searchText: detachString(entry.result.searchText),
      estimatedBytes: entry.result.estimatedBytes,
      doc: {
        ...doc,
        ...(doc.title !== undefined ? { title: detachString(doc.title) } : {}),
        fallbackText: detachString(doc.fallbackText),
      },
    },
  };
}

export interface HostPrecompiledUiBatch {
  readonly entries: readonly PrecompiledUiEntry[];
  /** Exact UTF-8 JSON overhead added to an assistant item when attaching `precompiledUi`. */
  readonly wireBytes: number;
  /** Approximate JS heap footprint for LRU byte budgeting. */
  readonly memBytes: number;
}

export interface HostUiPrecompileCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxEntryBytes?: number;
}

export interface HostUiPrecompileCache {
  getOrCompile(text: string, blocks?: readonly ContentBlockEnvelope[]): HostPrecompiledUiBatch;
  size(): number;
  estimatedBytes(): number;
  clear(): void;
}

/** Fast O(1)-ish check: skips plain text, regular code fences, and non-`suco.ui` v1 structured blocks. */
export function mayContainNativeUiBlocks(text: string, blocks?: readonly ContentBlockEnvelope[]): boolean {
  if (blocks && blocks.length > 0) {
    for (const block of blocks) {
      if (block.type === UI_BLOCK_TYPE && block.version === UI_BLOCK_VERSION) return true;
    }
  }
  if (text.length === 0) return false;
  if (!text.includes("```") && !text.includes("~~~")) return false;
  return /suco-ui/i.test(text);
}

function contentSignature(text: string, blocks?: readonly ContentBlockEnvelope[]): string {
  const hash = createHash("sha256");
  hash.update(text);
  if (blocks && blocks.length > 0) {
    hash.update("\0");
    hash.update(JSON.stringify(blocks));
  }
  return hash.digest("hex");
}

function estimateBatchMemBytes(entries: readonly PrecompiledUiBlockEntry[]): number {
  let bytes = 128;
  for (const entry of entries) {
    if (entry.result.ok) {
      bytes += 128 + entry.result.estimatedBytes + entry.result.searchText.length * 2;
    } else {
      bytes += 256 + entry.result.reason.length * 2 + entry.result.fallbackText.length * 2;
    }
  }
  return bytes;
}

/** Creates an isolated bounded LRU cache for Host-side UI block precompilation. */
export function createHostUiPrecompileCache(options: HostUiPrecompileCacheOptions = {}): HostUiPrecompileCache {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? HOST_UI_CACHE_MAX_ENTRIES));
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? HOST_UI_CACHE_MAX_BYTES));
  const maxEntryBytes = Math.max(1024, Math.floor(options.maxEntryBytes ?? HOST_UI_CACHE_MAX_ENTRY_BYTES));

  const cache = new Map<string, HostPrecompiledUiBatch>();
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
    getOrCompile(text, blocks) {
      const key = contentSignature(text, blocks);
      const cached = cache.get(key);
      if (cached !== undefined) {
        cache.delete(key);
        cache.set(key, cached);
        return cached;
      }

      const compiled = precompileAssistantUiBlocks(text, blocks);
      // Detach cached strings from large parent Markdown buffers before LRU storage (M4).
      const detached = compiled.map(detachPrecompiledUiEntry);
      const wireBytes =
        detached.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(detached)) + WIRE_FIELD_OVERHEAD_BYTES;
      const memBytes = estimateBatchMemBytes(detached);
      const batch: HostPrecompiledUiBatch = {
        entries: detached,
        wireBytes,
        memBytes,
      };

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

const defaultHostUiCache = createHostUiPrecompileCache();

export interface EnrichUiOptions {
  readonly cache?: HostUiPrecompileCache;
}

/**
 * Transiently enriches one `assistant_message` item with `precompiledUi` if it contains native UI blocks
 * and its serialized overhead fits within `remainingByteBudget` (and `HOST_UI_SINGLE_ITEM_MAX_BYTES`).
 * Returns the original reference untouched when skipped or over budget; never mutates `item`.
 */
export function enrichAssistantItemWithPrecompiledUi<T extends Item>(
  item: T,
  remainingByteBudget?: number,
  options?: EnrichUiOptions,
): T {
  if (item.kind !== "assistant_message" || item.precompiledUi !== undefined) return item;
  const maxBudget =
    remainingByteBudget !== undefined && Number.isFinite(remainingByteBudget)
      ? Math.min(Math.floor(remainingByteBudget), HOST_UI_SINGLE_ITEM_MAX_BYTES)
      : HOST_UI_SINGLE_ITEM_MAX_BYTES;
  // Early return before scanning/compiling when remaining budget cannot fit any precompiled entry (M5).
  if (maxBudget < HOST_UI_MIN_USEFUL_BUDGET_BYTES) return item;
  if (!mayContainNativeUiBlocks(item.text, item.blocks)) return item;

  const cache = options?.cache ?? defaultHostUiCache;
  const batch = cache.getOrCompile(item.text, item.blocks);
  if (batch.entries.length === 0) return item;
  if (batch.wireBytes > maxBudget) return item;

  return {
    ...item,
    precompiledUi: [...batch.entries],
  };
}

/**
 * Transiently enriches assistant messages in a `thread.history` page from newest to oldest while strictly
 * respecting `pageByteBudget` (default `HISTORY_PAGE_BYTES = 1 MiB`).
 * Plain-text pages return immediately without serializing; never mutates `history` or its items.
 */
export function enrichThreadHistoryWithPrecompiledUi<T extends HistoryPagePayload>(
  history: T,
  pageByteBudget: number = HISTORY_PAGE_BYTES,
  options?: EnrichUiOptions,
): T {
  let hasCandidate = false;
  for (const item of history.items) {
    if (
      item.kind === "assistant_message" &&
      item.precompiledUi === undefined &&
      mayContainNativeUiBlocks(item.text, item.blocks)
    ) {
      hasCandidate = true;
      break;
    }
  }
  if (!hasCandidate) return history;

  const baseBytes = Buffer.byteLength(JSON.stringify(history));
  let remaining = Math.floor(pageByteBudget) - baseBytes;
  if (remaining < HOST_UI_MIN_USEFUL_BUDGET_BYTES) return history;

  const cache = options?.cache ?? defaultHostUiCache;
  const nextItems = [...history.items];
  let changed = false;

  // Prioritize newest messages (visible first in the viewport) when page budget is tight.
  for (let i = nextItems.length - 1; i >= 0; i--) {
    if (remaining < HOST_UI_MIN_USEFUL_BUDGET_BYTES) break;
    const item = nextItems[i]!;
    if (item.kind !== "assistant_message" || item.precompiledUi !== undefined) continue;
    if (!mayContainNativeUiBlocks(item.text, item.blocks)) continue;

    const batch = cache.getOrCompile(item.text, item.blocks);
    if (batch.entries.length === 0) continue;
    if (batch.wireBytes > HOST_UI_SINGLE_ITEM_MAX_BYTES || batch.wireBytes > remaining) continue;

    nextItems[i] = {
      ...item,
      precompiledUi: [...batch.entries],
    };
    remaining -= batch.wireBytes;
    changed = true;
  }

  return changed ? { ...history, items: nextItems } : history;
}
