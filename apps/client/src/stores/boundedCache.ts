// Pure bounded-cache primitives shared by client stores (conversations, git changes, parsed Markdown documents).
// No NSH imports so `node:test` covers every eviction and protection invariant directly.

export const CONVERSATION_CACHE_LIMIT = 12;
export const CONVERSATION_BUDGET_BYTES = 16 * 1024 * 1024;
export const CONVERSATION_TAIL_MAX_ENTRIES = 100;
export const CONVERSATION_TAIL_MAX_BYTES = 1024 * 1024;
export const HISTORY_ANCHOR_MAX_SESSIONS = 6;
export const HISTORY_ANCHOR_ZONE_MAX_BYTES = 3 * 1024 * 1024;
export const HISTORY_ANCHOR_SLICE_MAX_ENTRIES = 60;
export const HISTORY_ANCHOR_SLICE_MAX_BYTES = 512 * 1024;
export const HISTORY_BROWSE_ZONE_MAX_ENTRIES = 6;
export const HISTORY_BROWSE_ZONE_MAX_BYTES = 2 * 1024 * 1024;
export const HISTORY_BROWSE_ZONE_MAX_ITEM_BYTES = 1024 * 1024;
export const HISTORY_REMEMBERED_ORDINAL_MAX = 64;
export const CHANGES_CACHE_LIMIT = 16;
export const FILE_CACHE_MAX_ENTRIES = 8;
export const FILE_CACHE_MAX_BYTES = 2 * 1024 * 1024;
export const FILE_CACHE_MAX_ITEM_BYTES = 256 * 1024;
export const DIFF_CACHE_MAX_ENTRIES = 16;
export const DIFF_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const DIFF_CACHE_MAX_ITEM_BYTES = 512 * 1024;
export const DOCUMENT_CACHE_MAX_ENTRIES = 128;
export const DOCUMENT_CACHE_MAX_CHARS = 256_000;
export const DOCUMENT_CACHE_MAX_ITEM_CHARS = 128_000;

export interface PruneResult<T> {
  next: ReadonlyMap<string, T>;
  evicted: string[];
}

/**
 * Tracks LRU recency outside reactive signal maps so touching a warm entry refreshes recency in O(1)
 * without emitting spurious signal updates. Protected entries are never evicted regardless of count;
 * unprotected entries are evicted oldest-first down to `maxUnprotected`.
 */
export class ProtectedLruOrder {
  readonly #order = new Set<string>();

  touch(id: string): void {
    this.#order.delete(id);
    this.#order.add(id);
  }

  delete(id: string): void {
    this.#order.delete(id);
  }

  clear(): void {
    this.#order.clear();
  }

  keys(): readonly string[] {
    return [...this.#order];
  }

  prune<T>(
    entries: ReadonlyMap<string, T>,
    isProtected: (id: string, value: T) => boolean,
    maxUnprotected: number,
  ): PruneResult<T> {
    const limit = Math.max(0, Math.floor(maxUnprotected));
    for (const id of this.#order) {
      if (!entries.has(id)) this.#order.delete(id);
    }
    // Any entry present in `entries` without a recorded touch is treated as older than tracked entries.
    const untrackedIds: string[] = [];
    for (const id of entries.keys()) {
      if (!this.#order.has(id)) untrackedIds.push(id);
    }
    if (untrackedIds.length > 0) {
      const existing = [...this.#order];
      this.#order.clear();
      for (const id of untrackedIds) this.#order.add(id);
      for (const id of existing) this.#order.add(id);
    }

    const unprotected: string[] = [];
    for (const id of this.#order) {
      const value = entries.get(id);
      if (value === undefined) continue;
      if (!isProtected(id, value)) unprotected.push(id);
    }

    const excess = unprotected.length - limit;
    if (excess <= 0) return { next: entries, evicted: [] };

    const evicted = unprotected.slice(0, excess);
    const next = new Map(entries);
    for (const id of evicted) {
      next.delete(id);
      this.#order.delete(id);
    }
    return { next, evicted };
  }
}

export interface CharBudgetLruOptions {
  maxEntries?: number;
  maxChars?: number;
  /** Single entries larger than this are computed on demand without evicting the rest of the hot cache. */
  maxItemChars?: number;
}

/**
 * Bounded LRU cache constrained by both entry count and cumulative character budget.
 * Oversized documents (> `maxItemChars`) bypass caching so one giant message cannot wipe out warm entries.
 */
export class CharBudgetLruCache<V> {
  readonly #entries = new Map<string, { value: V; chars: number }>();
  readonly #maxEntries: number;
  readonly #maxChars: number;
  readonly #maxItemChars: number;
  #totalChars = 0;

  constructor(options: CharBudgetLruOptions = {}) {
    this.#maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DOCUMENT_CACHE_MAX_ENTRIES));
    this.#maxChars = Math.max(1, Math.floor(options.maxChars ?? DOCUMENT_CACHE_MAX_CHARS));
    const itemLimit = Math.floor(options.maxItemChars ?? DOCUMENT_CACHE_MAX_ITEM_CHARS);
    this.#maxItemChars = Math.max(0, Math.min(this.#maxChars, itemLimit));
  }

  get size(): number {
    return this.#entries.size;
  }

  get totalChars(): number {
    return this.#totalChars;
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  get(key: string): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, chars: number): boolean {
    const cost = Math.max(1, Math.floor(chars));
    const previous = this.#entries.get(key);
    if (previous) {
      this.#entries.delete(key);
      this.#totalChars -= previous.chars;
    }
    if (cost > this.#maxItemChars) return false;

    this.#entries.set(key, { value, chars: cost });
    this.#totalChars += cost;

    while (this.#entries.size > this.#maxEntries || this.#totalChars > this.#maxChars) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#entries.get(oldestKey)!;
      this.#entries.delete(oldestKey);
      this.#totalChars -= oldest.chars;
    }
    return true;
  }

  getOrCreate(key: string, chars: number, create: () => V): V {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const value = create();
    this.set(key, value, chars);
    return value;
  }

  delete(key: string): boolean {
    const existing = this.#entries.get(key);
    if (!existing) return false;
    this.#entries.delete(key);
    this.#totalChars -= existing.chars;
    return true;
  }

  deleteWhere(predicate: (key: string) => boolean): number {
    let removed = 0;
    for (const [key, entry] of this.#entries) {
      if (!predicate(key)) continue;
      this.#entries.delete(key);
      this.#totalChars -= entry.chars;
      removed++;
    }
    return removed;
  }

  trimTo(maxEntries: number, maxChars: number): number {
    const entryLimit = Math.max(0, Math.floor(maxEntries));
    const charLimit = Math.max(0, Math.floor(maxChars));
    let evicted = 0;
    while (this.#entries.size > entryLimit || this.#totalChars > charLimit) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#entries.get(oldestKey)!;
      this.#entries.delete(oldestKey);
      this.#totalChars -= oldest.chars;
      evicted++;
    }
    return evicted;
  }

  clear(): void {
    this.#entries.clear();
    this.#totalChars = 0;
  }
}

export interface ByteBudgetLruOptions {
  maxEntries: number;
  maxBytes: number;
  /** Single entries larger than this bypass caching so one giant payload cannot wipe warm entries. */
  maxItemBytes?: number;
}

/**
 * Bounded LRU cache constrained by both entry count and cumulative byte budget.
 * Reuses the same eviction invariants as `CharBudgetLruCache` with explicit byte semantics.
 */
export class ByteBudgetLruCache<V> {
  readonly #inner: CharBudgetLruCache<V>;

  constructor(options: ByteBudgetLruOptions) {
    this.#inner = new CharBudgetLruCache<V>({
      maxEntries: options.maxEntries,
      maxChars: options.maxBytes,
      maxItemChars: options.maxItemBytes ?? options.maxBytes,
    });
  }

  get size(): number {
    return this.#inner.size;
  }

  get totalBytes(): number {
    return this.#inner.totalChars;
  }

  has(key: string): boolean {
    return this.#inner.has(key);
  }

  get(key: string): V | undefined {
    return this.#inner.get(key);
  }

  set(key: string, value: V, bytes: number): boolean {
    return this.#inner.set(key, value, bytes);
  }

  delete(key: string): boolean {
    return this.#inner.delete(key);
  }

  deleteWhere(predicate: (key: string) => boolean): number {
    return this.#inner.deleteWhere(predicate);
  }

  trimTo(maxEntries: number, maxBytes: number): number {
    return this.#inner.trimTo(maxEntries, maxBytes);
  }

  clear(): void {
    this.#inner.clear();
  }
}

/** Inserts/refreshes `key` at MRU position in `map` and evicts oldest entries above `maxEntries`. Returns evicted keys. */
export function touchMapLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): K[] {
  const limit = Math.max(0, Math.floor(maxEntries));
  map.delete(key);
  if (limit === 0) return [];
  map.set(key, value);
  return trimMapLru(map, limit);
}

/** Evicts oldest entries from `map` until `map.size <= maxEntries`. Returns evicted keys. */
export function trimMapLru<K, V>(map: Map<K, V>, maxEntries: number): K[] {
  const limit = Math.max(0, Math.floor(maxEntries));
  const evicted: K[] = [];
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}

/** Inserts/refreshes `key` at MRU position in `set` and evicts oldest entries above `maxEntries`. Returns evicted keys. */
export function touchSetLru<K>(set: Set<K>, key: K, maxEntries: number): K[] {
  const limit = Math.max(0, Math.floor(maxEntries));
  set.delete(key);
  if (limit === 0) return [];
  set.add(key);
  return trimSetLru(set, limit);
}

/** Evicts oldest entries from `set` until `set.size <= maxEntries`. Returns evicted keys. */
export function trimSetLru<K>(set: Set<K>, maxEntries: number): K[] {
  const limit = Math.max(0, Math.floor(maxEntries));
  const evicted: K[] = [];
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}
