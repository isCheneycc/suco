// Unsent composer drafts persisted across restarts (one ComposerDoc per conversation + "home").
// Pure (no NSH imports) so node:test covers serialization, corruption recovery, LRU eviction, byte caps,
// quota fallback, orphan pruning, and debounced/immediate persistence.
import { type DocNode, hasVisibleContent } from "../features/session/composerText.ts";
import {
  CLIENT_STORAGE,
  formatStorageBlockedReason,
  isPlainObject,
  isQuotaStorageError,
  parseStorageEnvelope,
  readStorageEnvelope,
  serializeVersionedPayload,
  type StorageBlockedReason,
  type StorageInvalidReason,
} from "./clientStorage.ts";

export const DRAFTS_STORAGE_KEY = CLIENT_STORAGE.drafts.key;
/** Storage key for the home (new conversation) composer draft. */
export const HOME_DRAFT_KEY = "home";
/** Prefix for thread draft keys so no thread ID (even `"home"`) can collide with `HOME_DRAFT_KEY`. */
export const THREAD_DRAFT_PREFIX = "thread:";
/** Maps a conversation thread ID to its namespaced draft storage key. */
export const threadDraftKey = (threadId: string): string => `${THREAD_DRAFT_PREFIX}${threadId}`;
/** Extracts the conversation thread ID from a namespaced draft storage key, or `null` for non-thread keys. */
export const threadIdFromDraftKey = (key: string): string | null =>
  key.startsWith(THREAD_DRAFT_PREFIX) ? key.slice(THREAD_DRAFT_PREFIX.length) : null;
/** Maximum number of drafts retained (most recently updated win). */
export const DRAFTS_MAX_ENTRIES = 100;
/** Maximum serialized UTF-8 byte length of a single persisted draft entry. */
export const DRAFT_MAX_BYTES = 64 * 1024;
/** Maximum serialized UTF-8 byte length of the entire persisted drafts payload (leaves headroom inside 5 MB Storage). */
export const DRAFTS_MAX_TOTAL_BYTES = 1024 * 1024;
/** Debounce delay before writing typing changes to Storage. */
export const DRAFT_DEBOUNCE_MS = 300;

export interface StoredDraftDoc {
  source: boolean;
  json: DocNode;
}

export interface StoredDraft {
  doc: StoredDraftDoc;
  text: string;
  updatedAt: number;
}

/** In-memory draft entry with a monotonic revision number so clears only match the exact submitted version. */
export interface DraftEntry extends StoredDraft {
  rev: number;
}

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;
const EMPTY_PAYLOAD_BYTES = byteLength(serializeVersionedPayload(CLIENT_STORAGE.drafts.version, { entries: {} }));

function isValidNode(value: unknown, depth = 0): value is DocNode {
  if (depth > 64 || typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const node = value as Record<string, unknown>;
  if (typeof node.type !== "string" || node.type === "") return false;
  if (node.text !== undefined && typeof node.text !== "string") return false;
  if (
    node.attrs !== undefined &&
    (typeof node.attrs !== "object" || node.attrs === null || Array.isArray(node.attrs))
  ) {
    return false;
  }
  if (node.content !== undefined) {
    if (!Array.isArray(node.content)) return false;
    for (const child of node.content) {
      if (!isValidNode(child, depth + 1)) return false;
    }
  }
  if (node.marks !== undefined) {
    if (!Array.isArray(node.marks)) return false;
    for (const mark of node.marks) {
      if (typeof mark !== "object" || mark === null || typeof (mark as { type?: unknown }).type !== "string") {
        return false;
      }
    }
  }
  return true;
}

export function isValidDraftDoc(value: unknown): value is StoredDraftDoc {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const doc = value as Record<string, unknown>;
  return typeof doc.source === "boolean" && isValidNode(doc.json) && doc.json.type === "doc";
}

export function isEmptyDraft(doc: DocNode): boolean {
  return !hasVisibleContent(doc);
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Slices `text` to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
function safeSlice(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end--;
  }
  return text.slice(0, end);
}

/** Builds a plain-text `DocNode` (one paragraph per line) from raw text. */
function plainDocFromText(text: string): DocNode {
  return {
    type: "doc",
    content: text
      .split("\n")
      .map((line) => (line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" })),
  };
}

/** Strips in-memory metadata (`rev`) so persisted JSON only holds `StoredDraft` fields. */
function toStoredDraft(entry: StoredDraft): StoredDraft {
  return { doc: entry.doc, text: entry.text, updatedAt: entry.updatedAt };
}

/**
 * Ensures `entry` fits within `maxBytes` UTF-8 bytes when JSON-serialized.
 * Oversized rich documents fall back to safely truncated plain text so the user's draft is kept without blowing up storage.
 */
export function fitDraftToLimit(entry: StoredDraft, maxBytes = DRAFT_MAX_BYTES): StoredDraft | null {
  if (maxBytes <= 0) return null;
  const stored = toStoredDraft(entry);
  if (byteLength(JSON.stringify(stored)) <= maxBytes) return stored;
  // Binary search the longest safe prefix of `entry.text` whose serialized fallback entry fits within `maxBytes`.
  const sourceText = stored.text;
  if (!sourceText.trim()) return null;
  let low = 0;
  let high = sourceText.length;
  let best: StoredDraft | null = null;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const clipped = safeSlice(sourceText, mid);
    const candidate: StoredDraft = {
      doc: { source: true, json: plainDocFromText(clipped) },
      text: clipped,
      updatedAt: stored.updatedAt,
    };
    if (byteLength(JSON.stringify(candidate)) <= maxBytes) {
      if (clipped.trim() !== "") best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** Keeps at most `maxEntries` most recently updated drafts. */
export function enforceDraftLimit<T extends StoredDraft>(
  entries: Map<string, T>,
  maxEntries = DRAFTS_MAX_ENTRIES,
): void {
  if (entries.size <= maxEntries) return;
  // Sort oldest first; delete excess oldest entries.
  const ordered = [...entries.entries()].toSorted((a, b) => a[1].updatedAt - b[1].updatedAt);
  const excess = entries.size - maxEntries;
  for (let i = 0; i < excess; i++) {
    entries.delete(ordered[i]![0]);
  }
}

export type DraftsStorageParseResult =
  | { status: "missing"; entries: Map<string, StoredDraft> }
  | { status: "ok"; entries: Map<string, StoredDraft> }
  | {
      status: "invalid_format";
      reason: StorageInvalidReason | "invalid_entries";
      message?: string;
      entries: Map<string, StoredDraft>;
    }
  | { status: "unsupported_version"; found: number; supported: number; entries: Map<string, StoredDraft> };

/** Parses persisted drafts JSON while preserving envelope status so callers can guard unsupported/corrupt payloads. */
export function parseDraftsStorage(
  raw: string | null,
  options: { maxEntries?: number; maxBytes?: number } = {},
): DraftsStorageParseResult {
  const result = new Map<string, StoredDraft>();
  const envelope = parseStorageEnvelope(raw, CLIENT_STORAGE.drafts.version);
  if (envelope.status === "missing") return { status: "missing", entries: result };
  if (envelope.status === "unsupported_version") return { ...envelope, entries: result };
  if (envelope.status === "invalid_format") return { ...envelope, entries: result };
  const rawEntries = envelope.payload.entries;
  if (!isPlainObject(rawEntries)) {
    return { status: "invalid_format", reason: "invalid_entries", entries: result };
  }
  const maxEntries = options.maxEntries ?? DRAFTS_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? DRAFT_MAX_BYTES;
  for (const [key, value] of Object.entries(rawEntries)) {
    if (!key || !isPlainObject(value)) continue;
    if (!isValidDraftDoc(value.doc)) continue;
    if (typeof value.text !== "string") continue;
    if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) continue;
    if (isEmptyDraft(value.doc.json)) continue;
    const entry: StoredDraft = {
      doc: value.doc,
      text: value.text,
      updatedAt: value.updatedAt,
    };
    if (byteLength(JSON.stringify(entry)) > maxBytes) continue;
    result.set(key, entry);
  }
  enforceDraftLimit(result, maxEntries);
  return { status: "ok", entries: result };
}

export function serializeDrafts(
  entries: ReadonlyMap<string, StoredDraft>,
  options: { maxEntries?: number; maxBytes?: number; maxTotalBytes?: number } = {},
): string {
  const maxEntries = options.maxEntries ?? DRAFTS_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? DRAFT_MAX_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DRAFTS_MAX_TOTAL_BYTES;
  // Sort newest first so LRU eviction by both count and total byte budget keeps the most recent drafts.
  const ordered = [...entries.entries()]
    .filter(([, entry]) => !isEmptyDraft(entry.doc.json))
    .toSorted((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, maxEntries);

  const kept: Record<string, StoredDraft> = {};
  let usedBytes = EMPTY_PAYLOAD_BYTES;
  let count = 0;

  for (const [key, entry] of ordered) {
    const keyBytes = byteLength(JSON.stringify(key)) + 1 + (count > 0 ? 1 : 0);
    const remaining = maxTotalBytes - usedBytes - keyBytes;
    if (remaining <= 0) break;
    // Allow refitting the newest entry into tight fallback budgets, but evict older entries rather than mangling them.
    const perEntryCap = count === 0 ? Math.min(maxBytes, remaining) : maxBytes;
    const fitted = fitDraftToLimit(entry, perEntryCap);
    if (!fitted) continue;
    const entryBytes = byteLength(JSON.stringify(fitted));
    if (usedBytes + keyBytes + entryBytes > maxTotalBytes) {
      if (count > 0) continue;
      const tighter = fitDraftToLimit(entry, Math.max(0, maxTotalBytes - EMPTY_PAYLOAD_BYTES - keyBytes));
      if (!tighter) break;
      const tighterBytes = byteLength(JSON.stringify(tighter));
      if (usedBytes + keyBytes + tighterBytes > maxTotalBytes) break;
      kept[key] = tighter;
      usedBytes += keyBytes + tighterBytes;
      count++;
      continue;
    }
    kept[key] = fitted;
    usedBytes += keyBytes + entryBytes;
    count++;
  }

  return serializeVersionedPayload(CLIENT_STORAGE.drafts.version, { entries: kept });
}

/** Removes drafts whose conversation no longer exists; always preserves `HOME_DRAFT_KEY`. */
export function pruneDraftEntries<T extends StoredDraft>(
  entries: Map<string, T>,
  validThreadIds: ReadonlySet<string>,
): boolean {
  let changed = false;
  for (const key of entries.keys()) {
    if (key === HOME_DRAFT_KEY) continue;
    if (key.startsWith(THREAD_DRAFT_PREFIX)) {
      const threadId = key.slice(THREAD_DRAFT_PREFIX.length);
      if (!validThreadIds.has(threadId)) {
        entries.delete(key);
        changed = true;
      }
      continue;
    }
    // Unprefixed legacy keys from pre-release builds cannot belong to current namespaced thread keys.
    entries.delete(key);
    changed = true;
  }
  return changed;
}

export interface DraftStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface DraftPersistenceOptions {
  storage: DraftStorage;
  key?: string;
  debounceMs?: number;
  maxEntries?: number;
  maxBytes?: number;
  maxTotalBytes?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onError?: (what: string, error: unknown) => void;
  /** Fired only when the set of stored draft keys changes (added, removed, loaded, moved, pruned, or evicted). */
  onKeysChange?: (keys: ReadonlySet<string>) => void;
}

/**
 * In-memory + debounced Storage persistence for composer drafts.
 * Keeps full rich documents in memory while enforcing per-entry and total-payload byte limits on disk,
 * retries with smaller payloads on quota errors, and preserves `dirty` on failure so later flushes retry.
 */
export function createDraftPersistence(options: DraftPersistenceOptions) {
  const storageKey = options.key ?? DRAFTS_STORAGE_KEY;
  const debounceMs = options.debounceMs ?? DRAFT_DEBOUNCE_MS;
  const maxEntries = options.maxEntries ?? DRAFTS_MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? DRAFT_MAX_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DRAFTS_MAX_TOTAL_BYTES;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const onError = options.onError ?? (() => {});

  const entries = new Map<string, DraftEntry>();
  const touchedBeforeLoad = new Set<string>();
  let lastNotifiedKeys = new Set<string>();
  let nextRev = 0;
  let stateVersion = 0;
  let persistedVersion = 0;
  let losslessUntilVersion = 0;
  let loaded = false;
  let storageBlocked = false;
  let blockedReason: StorageBlockedReason | null = null;
  let blockedNotified = false;
  let dirty = false;
  let timer: unknown = null;
  let writing: Promise<void> | null = null;
  let writeAgain = false;

  const notifyKeys = () => {
    if (!options.onKeysChange) return;
    if (entries.size === lastNotifiedKeys.size) {
      let same = true;
      for (const k of entries.keys()) {
        if (!lastNotifiedKeys.has(k)) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    lastNotifiedKeys = new Set(entries.keys());
    options.onKeysChange(lastNotifiedKeys);
  };

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  /**
   * Writes the current drafts to Storage; shrinks older entries ONLY on genuine quota errors (never transient I/O)
   * AND only if no lossless mutation or newer state version arrived while `setItem` was in flight (P1-02, P1-03).
   */
  const writeSnapshot = async (attemptVersion: number): Promise<void> => {
    if (entries.size === 0) {
      await options.storage.removeItem(storageKey);
      return;
    }
    const primaryRaw = serializeDrafts(entries, { maxEntries, maxBytes, maxTotalBytes });
    try {
      await options.storage.setItem(storageKey, primaryRaw);
      return;
    } catch (firstError) {
      if (
        persistedVersion < losslessUntilVersion ||
        stateVersion !== attemptVersion ||
        !isQuotaStorageError(firstError)
      ) {
        throw firstError;
      }
      const primaryBytes = byteLength(primaryRaw);
      // Try progressively tighter total budgets (evicting oldest drafts) in case other Storage keys consume quota.
      const fallbackBudgets = [Math.floor(primaryBytes / 2), Math.floor(primaryBytes / 4), 16 * 1024].filter(
        (b, idx, arr) => b >= 512 && b < primaryBytes && arr.indexOf(b) === idx,
      );
      let lastError: unknown = firstError;
      for (const budget of fallbackBudgets) {
        if (persistedVersion < losslessUntilVersion || stateVersion !== attemptVersion) throw firstError;
        const smaller = serializeDrafts(entries, { maxEntries, maxBytes, maxTotalBytes: budget });
        if (byteLength(smaller) >= primaryBytes) continue;
        try {
          await options.storage.setItem(storageKey, smaller);
          return;
        } catch (err) {
          lastError = err;
          if (persistedVersion < losslessUntilVersion || stateVersion !== attemptVersion || !isQuotaStorageError(err)) {
            throw err;
          }
        }
      }
      throw lastError;
    }
  };

  const persistNow = (): Promise<void> => {
    cancelTimer();
    if (storageBlocked) return writing ?? Promise.resolve();
    if (!dirty) return writing ?? Promise.resolve();
    if (writing) {
      writeAgain = true;
      return writing;
    }
    const run = (async () => {
      for (;;) {
        const attemptVersion = stateVersion;
        dirty = false;
        writeAgain = false;
        try {
          await writeSnapshot(attemptVersion);
          persistedVersion = attemptVersion;
        } catch (error) {
          // Keep dirty so a subsequent edit or quit flush retries instead of silently losing drafts.
          dirty = true;
          // Only notify and stop if no fresh edits arrived while the failed write was in flight.
          if (stateVersion === attemptVersion) {
            onError("save", error);
            break;
          }
          continue;
        }
        if (stateVersion === attemptVersion && !dirty && !writeAgain) break;
      }
    })().finally(() => {
      writing = null;
    });
    writing = run;
    return run;
  };

  const scheduleWrite = (immediate = false, userEdit = false, allowQuotaShrink = true): Promise<void> => {
    stateVersion++;
    if (!allowQuotaShrink) losslessUntilVersion = stateVersion;
    if (storageBlocked) {
      if (userEdit && !blockedNotified && blockedReason !== null) {
        blockedNotified = true;
        onError("save", new Error(formatStorageBlockedReason(blockedReason)));
      }
      return Promise.resolve();
    }
    dirty = true;
    if (immediate) return persistNow();
    cancelTimer();
    timer = setTimer(() => {
      timer = null;
      void persistNow();
    }, debounceMs);
    return Promise.resolve();
  };

  return {
    async load(): Promise<void> {
      const read = await readStorageEnvelope(options.storage, {
        key: storageKey,
        version: CLIENT_STORAGE.drafts.version,
      });
      loaded = true;
      if (read.status === "read_error") {
        storageBlocked = true;
        blockedReason = { kind: "read_error", error: read.message };
        cancelTimer();
        dirty = false;
        onError("load", read.error);
        return;
      }
      if (read.status === "unsupported_version") {
        storageBlocked = true;
        blockedReason = { kind: "unsupported_version", found: read.found, supported: read.supported };
        cancelTimer();
        dirty = false;
        onError("load", new Error(`unsupported drafts schemaVersion ${read.found} (expected ${read.supported})`));
        return;
      }
      if (read.status === "invalid_format") {
        storageBlocked = true;
        blockedReason = { kind: "invalid_format" };
        cancelTimer();
        dirty = false;
        onError("load", new Error(read.message ?? `invalid drafts format (${read.reason})`));
        return;
      }
      if (read.status === "missing") return;
      if (!isPlainObject(read.payload.entries)) {
        storageBlocked = true;
        blockedReason = { kind: "invalid_format" };
        cancelTimer();
        dirty = false;
        onError("load", new Error("invalid drafts entries"));
        return;
      }
      const disk = parseDraftsStorage(JSON.stringify(read.payload), { maxEntries, maxBytes }).entries;
      for (const [key, entry] of disk) {
        if (!touchedBeforeLoad.has(key)) entries.set(key, { ...entry, rev: ++nextRev });
      }
      enforceDraftLimit(entries, maxEntries);
      notifyKeys();
    },

    isStorageBlocked(): boolean {
      return storageBlocked;
    },

    get(key: string): DraftEntry | undefined {
      return entries.get(key);
    },

    has(key: string): boolean {
      return entries.has(key);
    },

    size(): number {
      return entries.size;
    },

    isDirty(): boolean {
      return dirty;
    },

    set(key: string, doc: StoredDraftDoc, text: string, opts: { immediate?: boolean } = {}): Promise<void> {
      if (!loaded) touchedBeforeLoad.add(key);
      if (isEmptyDraft(doc.json)) {
        if (!entries.has(key)) return Promise.resolve();
        entries.delete(key);
        notifyKeys();
        return scheduleWrite(opts.immediate, true);
      }
      // Keep the full untruncated document in memory; `serializeDrafts` applies disk byte limits on persist.
      entries.set(key, { doc, text, updatedAt: now(), rev: ++nextRev });
      enforceDraftLimit(entries, maxEntries);
      notifyKeys();
      return scheduleWrite(opts.immediate, true);
    },

    delete(key: string, opts: { immediate?: boolean; expectedRev?: number; lossless?: boolean } = {}): Promise<void> {
      if (!loaded) touchedBeforeLoad.add(key);
      const current = entries.get(key);
      if (!current) return Promise.resolve();
      if (opts.expectedRev !== undefined && current.rev !== opts.expectedRev) return Promise.resolve();
      entries.delete(key);
      notifyKeys();
      return scheduleWrite(opts.immediate, true, !opts.lossless);
    },

    move(fromKey: string, toKey: string, opts: { overwrite?: boolean } = {}): Promise<boolean> {
      const overwrite = opts.overwrite ?? true;
      if (!loaded) {
        touchedBeforeLoad.add(fromKey);
        touchedBeforeLoad.add(toKey);
      }
      const existing = entries.get(fromKey);
      if (!existing || isEmptyDraft(existing.doc.json)) return Promise.resolve(false);
      if (fromKey === toKey) return Promise.resolve(true);
      const target = entries.get(toKey);
      if (!overwrite && target && !isEmptyDraft(target.doc.json)) {
        return Promise.resolve(false);
      }
      // Preserve `rev` so an in-flight send started from `fromKey` still clears the moved draft on `toKey`.
      entries.set(toKey, { ...existing, updatedAt: now() });
      entries.delete(fromKey);
      enforceDraftLimit(entries, maxEntries);
      notifyKeys();
      return scheduleWrite(true, true).then(() => true);
    },

    prune(validThreadIds: ReadonlySet<string>): Promise<void> {
      if (!pruneDraftEntries(entries, validThreadIds)) return Promise.resolve();
      notifyKeys();
      return scheduleWrite(true, false);
    },

    flush(): Promise<void> {
      return persistNow();
    },
  };
}
