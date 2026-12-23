// Pure TS MemoryGovernor-managed bounded LRU cache for transient streaming `live.ui` entries.
// Zero NSH imports so `node:test` verifies LRU eviction, byte budgets, canonical S5 projection,
// S6 verified-entry fast path, M3 truncated-item guard, lifecycle cleanup, and pressure trimming directly.
import type { LiveItem, LiveUiUpdate, PrecompiledUiEntry } from "@suco/protocol/client";
import {
  estimateCompiledUiBlockBytes,
  isValidPrecompiledUiEntry,
  type PrecompiledUiBlockEntry,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
} from "@suco/shared";
import { type MemoryPressureLevel, registerManagedCache } from "./memoryGovernor.ts";

export const LIVE_UI_MAX_ENTRIES = 16;
/** Maximum in-memory JS footprint for one streaming item's transient `live.ui` batch (up to 4 compiled blocks). */
export const LIVE_UI_MAX_ITEM_BYTES = 1024 * 1024;
/** Cumulative in-memory JS byte budget across all active streaming `live.ui` items. */
export const LIVE_UI_MAX_BYTES = 4 * 1024 * 1024;

const RECORD_OVERHEAD_BYTES = 128;
const ENTRY_OVERHEAD_BYTES = 128;
const MAX_UNKNOWN_DEPTH = 32;
const DEPTH_TRUNCATION_PENALTY_BYTES = 1024;

const ENTRY_CANONICAL_KEYS = new Set(["source", "index", "rawHash", "result", "partial"]);
const RESULT_OK_CANONICAL_KEYS = new Set(["ok", "doc", "searchText", "estimatedBytes"]);
const RESULT_ERR_CANONICAL_KEYS = new Set(["ok", "reason", "fallbackText"]);

const verifiedLiveUiEntries = new WeakSet<object>();

/**
 * True iff `entry` was deeply validated by `isValidPrecompiledUiEntry` and canonically projected by `liveUi`
 * on ingest (S5/S6), allowing downstream resolvers to skip redundant deep AST validation on every render tick.
 */
export function isVerifiedLiveUiEntry(entry: unknown): entry is PrecompiledUiBlockEntry {
  return typeof entry === "object" && entry !== null && verifiedLiveUiEntries.has(entry);
}

function stringBytes(value: string | null | undefined): number {
  return value ? value.length * 2 : 0;
}

function unknownPayloadBytes(root: unknown): number {
  if (root === null || root === undefined) return 0;
  if (typeof root === "string") return root.length * 2;
  if (typeof root === "number" || typeof root === "boolean") return 8;
  if (typeof root !== "object") return 0;

  let total = 0;
  const active = new Set<object>();
  const stack: ({ kind: "enter"; value: object; depth: number } | { kind: "exit"; obj: object })[] = [
    { kind: "enter", value: root, depth: 0 },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "exit") {
      active.delete(frame.obj);
      continue;
    }
    const { value, depth } = frame;
    if (active.has(value)) continue;
    if (depth > MAX_UNKNOWN_DEPTH) {
      total += DEPTH_TRUNCATION_PENALTY_BYTES;
      continue;
    }
    active.add(value);
    stack.push({ kind: "exit", obj: value });
    if (Array.isArray(value)) {
      total += 32;
      for (let i = value.length - 1; i >= 0; i--) {
        const item = value[i];
        if (item === null || item === undefined) continue;
        if (typeof item === "string") total += item.length * 2;
        else if (typeof item === "number" || typeof item === "boolean") total += 8;
        else if (typeof item === "object") {
          if (depth < MAX_UNKNOWN_DEPTH) stack.push({ kind: "enter", value: item, depth: depth + 1 });
          else total += DEPTH_TRUNCATION_PENALTY_BYTES;
        }
      }
    } else {
      total += 48;
      const keys = Object.keys(value);
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i]!;
        total += k.length * 2;
        const v = (value as Record<string, unknown>)[k];
        if (v === null || v === undefined) continue;
        if (typeof v === "string") total += v.length * 2;
        else if (typeof v === "number" || typeof v === "boolean") total += 8;
        else if (typeof v === "object") {
          if (depth < MAX_UNKNOWN_DEPTH) stack.push({ kind: "enter", value: v, depth: depth + 1 });
          else total += DEPTH_TRUNCATION_PENALTY_BYTES;
        }
      }
    }
  }
  return total;
}

function extraFieldsBytes(obj: Record<string, unknown>, allowedKeys: ReadonlySet<string>): number {
  let extra = 0;
  for (const key of Object.keys(obj)) {
    if (allowedKeys.has(key)) continue;
    extra += key.length * 2 + unknownPayloadBytes(obj[key]);
  }
  return extra;
}

function estimateCanonicalEntryBytes(entry: PrecompiledUiBlockEntry): number {
  const base = ENTRY_OVERHEAD_BYTES + stringBytes(entry.rawHash);
  if (entry.result.ok) {
    return base + estimateCompiledUiBlockBytes(entry.result.doc) + stringBytes(entry.result.searchText);
  }
  return base + 128 + stringBytes(entry.result.reason) + stringBytes(entry.result.fallbackText);
}

function estimatePrecompiledUiEntryBytes(entry: unknown): number {
  if (isVerifiedLiveUiEntry(entry)) {
    return estimateCanonicalEntryBytes(entry);
  }
  if (isValidPrecompiledUiEntry(entry)) {
    const rawEntry = entry as unknown as Record<string, unknown>;
    const rawResult = entry.result as unknown as Record<string, unknown>;
    const extra =
      extraFieldsBytes(rawEntry, ENTRY_CANONICAL_KEYS) +
      extraFieldsBytes(rawResult, entry.result.ok ? RESULT_OK_CANONICAL_KEYS : RESULT_ERR_CANONICAL_KEYS);
    return estimateCanonicalEntryBytes(entry) + extra;
  }
  return ENTRY_OVERHEAD_BYTES + unknownPayloadBytes(entry);
}

/**
 * Validates streaming batch invariants (`source === "fence"`, strictly increasing `index < 4`, at most trailing
 * `partial: true`, and deep `isValidPrecompiledUiEntry`), projecting every accepted entry & `result` onto a minimal
 * frozen whitelist object so unknown wire fields (e.g. oversized padding) are never retained (S5/S6).
 */
function sanitizeAndProjectLiveUiEntries(entries: readonly unknown[]): readonly PrecompiledUiBlockEntry[] {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const out: PrecompiledUiBlockEntry[] = [];
  let lastIndex = -1;

  for (let i = 0; i < entries.length; i++) {
    const raw = entries[i];
    if (!isValidPrecompiledUiEntry(raw)) continue;
    if (raw.source !== "fence") continue;
    if (raw.index >= UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE || raw.index <= lastIndex) continue;
    // Batch invariant: only the final entry in a streaming batch may carry `partial: true`.
    if (raw.partial === true && i !== entries.length - 1) continue;

    const projectedResult = raw.result.ok
      ? Object.freeze({
          ok: true as const,
          doc: raw.result.doc,
          searchText: raw.result.searchText,
          estimatedBytes: raw.result.estimatedBytes,
        })
      : Object.freeze({
          ok: false as const,
          reason: raw.result.reason,
          fallbackText: raw.result.fallbackText,
        });

    const projected: PrecompiledUiBlockEntry = Object.freeze(
      raw.partial === true
        ? {
            source: "fence" as const,
            index: raw.index,
            rawHash: raw.rawHash,
            result: projectedResult,
            partial: true as const,
          }
        : {
            source: "fence" as const,
            index: raw.index,
            rawHash: raw.rawHash,
            result: projectedResult,
          },
    );

    verifiedLiveUiEntries.add(projected);
    out.push(projected);
    lastIndex = raw.index;
  }

  return out.length > 0 ? Object.freeze(out) : [];
}

/** Estimates in-memory JS footprint of one `LiveUiUpdate` batch. */
export function estimateLiveUiUpdateBytes(update: LiveUiUpdate): number {
  let total =
    RECORD_OVERHEAD_BYTES + stringBytes(update.threadId) + stringBytes(update.turnId) + stringBytes(update.itemId);
  for (let i = 0; i < update.entries.length; i++) {
    total += estimatePrecompiledUiEntryBytes(update.entries[i]);
  }
  return total;
}

interface StoredLiveUiRecord {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly entries: readonly PrecompiledUiEntry[];
  readonly bytes: number;
}

/**
 * Callback notified on actual store mutations: receives the exact affected `itemId`s,
 * or `null` when a bulk clear/reset invalidated all items (S6).
 */
export type LiveUiChangeListener = (affectedItemIds: readonly string[] | null) => void;

export interface LiveUiStoreOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxItemBytes?: number;
}

export interface LiveUiStore {
  /**
   * Validates, canonically projects, and stores a streaming item's precompiled UI batch.
   * Empty or all-invalid `entries` deletes the item. Returns true iff the store mutated.
   */
  set(update: LiveUiUpdate): boolean;
  /** Reads the cached canonical entries for `itemId` and refreshes LRU recency. */
  get(itemId: string): readonly PrecompiledUiEntry[] | undefined;
  deleteItem(itemId: string): boolean;
  deleteTurn(threadId: string, turnId: string): number;
  deleteThread(threadId: string): number;
  reset(liveThreadIds?: ReadonlySet<string>): number;
  clear(): number;
  trim(level: MemoryPressureLevel): number;
  size(): number;
  estimatedBytes(): number;
  /** Monotonic counter incremented strictly on actual add/update/delete/evict/trim/clear mutations. */
  version(): number;
  /** Subscribes to actual store mutations with affected `itemId` granularity (zero NSH dependency). */
  onChange(listener: LiveUiChangeListener): () => void;
}

/** Creates an isolated bounded LRU cache for transient streaming `live.ui` entries. */
export function createLiveUiStore(options: LiveUiStoreOptions = {}): LiveUiStore {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? LIVE_UI_MAX_ENTRIES));
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? LIVE_UI_MAX_BYTES));
  const rawItemLimit = Math.floor(options.maxItemBytes ?? LIVE_UI_MAX_ITEM_BYTES);
  const maxItemBytes = Math.max(1, Math.min(maxBytes, rawItemLimit));

  const records = new Map<string, StoredLiveUiRecord>();
  const listeners = new Set<LiveUiChangeListener>();
  let totalBytes = 0;
  let version = 0;

  const notifyMutated = (affectedItemIds: readonly string[] | null) => {
    version += 1;
    for (const listener of Array.from(listeners)) {
      listener(affectedItemIds);
    }
  };

  const removeRecord = (itemId: string): boolean => {
    const existing = records.get(itemId);
    if (!existing) return false;
    records.delete(itemId);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
    return true;
  };

  const evictTo = (entryLimit: number, byteLimit: number): string[] => {
    const maxCount = Math.max(0, Math.floor(entryLimit));
    const maxTotal = Math.max(0, Math.floor(byteLimit));
    const evicted: string[] = [];
    while (records.size > maxCount || totalBytes > maxTotal) {
      const oldestKey = records.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = records.get(oldestKey)!;
      records.delete(oldestKey);
      totalBytes = Math.max(0, totalBytes - oldest.bytes);
      evicted.push(oldestKey);
    }
    return evicted;
  };

  return {
    set(update) {
      if (!update.itemId) return false;
      const projected = sanitizeAndProjectLiveUiEntries(update.entries);
      // Empty or all-invalid `entries` explicitly clears stale `partial` state for this item.
      if (projected.length === 0) {
        if (!removeRecord(update.itemId)) return false;
        notifyMutated([update.itemId]);
        return true;
      }

      let bytes =
        RECORD_OVERHEAD_BYTES + stringBytes(update.threadId) + stringBytes(update.turnId) + stringBytes(update.itemId);
      for (let i = 0; i < projected.length; i++) {
        bytes += estimateCanonicalEntryBytes(projected[i]!);
      }
      bytes = Math.max(1, Math.floor(bytes));

      const hadExisting = removeRecord(update.itemId);
      if (bytes > maxItemBytes) {
        // Oversized payload bypasses caching; still notify if an earlier entry for this item was dropped.
        if (hadExisting) notifyMutated([update.itemId]);
        return hadExisting;
      }

      records.set(update.itemId, {
        threadId: update.threadId,
        turnId: update.turnId,
        itemId: update.itemId,
        entries: projected,
        bytes,
      });
      totalBytes += bytes;
      const evicted = evictTo(maxEntries, maxBytes);
      notifyMutated(evicted.length > 0 ? [update.itemId, ...evicted] : [update.itemId]);
      return true;
    },

    get(itemId) {
      if (!itemId) return undefined;
      const record = records.get(itemId);
      if (!record) return undefined;
      records.delete(itemId);
      records.set(itemId, record);
      return record.entries;
    },

    deleteItem(itemId) {
      if (!itemId || !removeRecord(itemId)) return false;
      notifyMutated([itemId]);
      return true;
    },

    deleteTurn(threadId, turnId) {
      if (!threadId || !turnId) return 0;
      const removed: string[] = [];
      for (const [itemId, record] of Array.from(records.entries())) {
        if (record.threadId === threadId && record.turnId === turnId) {
          removeRecord(itemId);
          removed.push(itemId);
        }
      }
      if (removed.length > 0) notifyMutated(removed);
      return removed.length;
    },

    deleteThread(threadId) {
      if (!threadId) return 0;
      const removed: string[] = [];
      for (const [itemId, record] of Array.from(records.entries())) {
        if (record.threadId === threadId) {
          removeRecord(itemId);
          removed.push(itemId);
        }
      }
      if (removed.length > 0) notifyMutated(removed);
      return removed.length;
    },

    reset(liveThreadIds) {
      if (!liveThreadIds) {
        const removed = records.size;
        if (removed === 0) return 0;
        records.clear();
        totalBytes = 0;
        notifyMutated(null);
        return removed;
      }
      const removed: string[] = [];
      for (const [itemId, record] of Array.from(records.entries())) {
        if (!liveThreadIds.has(record.threadId)) {
          removeRecord(itemId);
          removed.push(itemId);
        }
      }
      if (removed.length > 0) notifyMutated(removed);
      return removed.length;
    },

    clear() {
      const removed = records.size;
      if (removed === 0) return 0;
      records.clear();
      totalBytes = 0;
      notifyMutated(null);
      return removed;
    },

    trim(level) {
      if (level === "critical") {
        const removed = records.size;
        if (removed === 0) return 0;
        records.clear();
        totalBytes = 0;
        notifyMutated(null);
        return removed;
      }
      if (level === "high") {
        const evicted = evictTo(Math.max(1, Math.floor(maxEntries / 2)), Math.max(1024, Math.floor(maxBytes / 2)));
        if (evicted.length > 0) notifyMutated(evicted);
        return evicted.length;
      }
      return 0;
    },

    size() {
      return records.size;
    },

    estimatedBytes() {
      return totalBytes;
    },

    version() {
      return version;
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const defaultLiveUiStore = createLiveUiStore();

registerManagedCache({
  name: "uiBlock.live",
  estimatedBytes: () => defaultLiveUiStore.estimatedBytes(),
  onThreadDeleted: (threadId) => defaultLiveUiStore.deleteThread(threadId),
  onReset: (liveThreadIds) => defaultLiveUiStore.reset(liveThreadIds),
  onClear: () => defaultLiveUiStore.clear(),
  trim: (level) => defaultLiveUiStore.trim(level),
});

export function setLiveUi(update: LiveUiUpdate): boolean {
  return defaultLiveUiStore.set(update);
}

export function getLiveUi(itemId: string): readonly PrecompiledUiEntry[] | undefined {
  return defaultLiveUiStore.get(itemId);
}

/**
 * Resolves transient `live.ui` entries for a streaming item while guarding against 64 KiB late-subscriber
 * snapshot truncation (`liveItem.truncated === true`), where dropped prefix text could shift fence indices (M3).
 */
export function resolveLiveUiForItem(
  itemId: string | undefined,
  liveItem: Pick<LiveItem, "truncated"> | undefined,
  lookup: (id: string) => readonly PrecompiledUiEntry[] | undefined = getLiveUi,
): readonly PrecompiledUiEntry[] | undefined {
  if (!itemId) return undefined;
  if (liveItem?.truncated === true) return undefined;
  return lookup(itemId);
}

export function deleteLiveUiItem(itemId: string): boolean {
  return defaultLiveUiStore.deleteItem(itemId);
}

export function deleteLiveUiTurn(threadId: string, turnId: string): number {
  return defaultLiveUiStore.deleteTurn(threadId, turnId);
}

export function deleteLiveUiThread(threadId: string): number {
  return defaultLiveUiStore.deleteThread(threadId);
}

export function clearAllLiveUi(): number {
  return defaultLiveUiStore.clear();
}

export function estimatedLiveUiBytes(): number {
  return defaultLiveUiStore.estimatedBytes();
}

export function getLiveUiVersion(): number {
  return defaultLiveUiStore.version();
}

export function onLiveUiChange(listener: LiveUiChangeListener): () => void {
  return defaultLiveUiStore.onChange(listener);
}
