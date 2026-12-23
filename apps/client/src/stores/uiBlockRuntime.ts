// Pure TS runtime helpers, MemoryGovernor-managed compiler LRU cache, and per-block interactive state store
// for Intelligent UI L1 blocks (`suco-ui`). Zero NSH imports so `node:test` covers every invariant directly.
import {
  checkUiChartPlotable,
  type CompiledUiBlock,
  compileUiBlock,
  evaluateUiCondition,
  evaluateUiDocumentRender,
  evaluateUiDocumentScope,
  filterUiChartData,
  fingerprintUiBlockEnvelope,
  fingerprintUiFenceBody,
  interpolateUiTemplate,
  isSafeChartNumber,
  isSafeUiKey,
  isValidPrecompiledUiEntry,
  type PrecompiledUiBlockSource,
  snapSliderValue,
  UI_BLOCK_CHART_MIN_NONZERO_ABS,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  type UiBlockCompileResult,
  type UiBlockCondition,
  type UiBlockNode,
  type UiChartNode,
  type UiChartPlotability,
  type UiDocumentRenderSnapshot,
  type UiScopeRecord,
  type UiStatePrimitive,
  type UiStateRecord,
  type UiTableCell,
} from "@suco/shared";
import { ByteBudgetLruCache, touchMapLru, trimMapLru } from "./boundedCache.ts";
import { type MemoryPressureLevel, registerManagedCache } from "./memoryGovernor.ts";

export {
  checkUiChartPlotable,
  filterUiChartData as filterChartData,
  snapSliderValue,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  type PrecompiledUiBlockSource,
  type UiChartPlotability,
  type UiDocumentRenderSnapshot,
};

export const UI_BLOCK_CACHE_MAX_ENTRIES = 64;
export const UI_BLOCK_CACHE_MAX_BYTES = 1024 * 1024;
export const UI_BLOCK_CACHE_MAX_ITEM_BYTES = 256 * 1024;
export const UI_BLOCK_STATE_MAX_ENTRIES = 64;

export const UI_CHART_DEFAULT_HEIGHT = 220;
export const UI_CHART_MIN_HEIGHT = 120;
export const UI_CHART_MAX_HEIGHT = 480;

export const DEFAULT_CHART_TOKEN_KEYS = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6"] as const;

export const SEMANTIC_CHART_COLOR_KEYS = new Set([
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "chart-6",
  "primary",
  "success",
  "warning",
  "destructive",
  "link",
  "file",
  "muted-foreground",
  "foreground",
]);

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function estimateCompileResultBytes(raw: string, result: UiBlockCompileResult): number {
  const keyBytes = raw.length * 2;
  if (result.ok) {
    return keyBytes + result.estimatedBytes + result.searchText.length * 2;
  }
  return keyBytes + 256 + result.fallbackText.length * 2 + result.reason.length * 2;
}

/**
 * Looks up a Host-precompiled UI result matching `(source, index)` AND verifies exact input parity via `rawHash`
 * (`fingerprintUiFenceBody` for fences, `fingerprintUiBlockEnvelope` for structured blocks) alongside `@suco/shared`'s
 * zero-Zod `isValidPrecompiledUiEntry` guard (M6).
 * Returns the precompiled `UiBlockCompileResult` only on an exact verified match; any mismatch or validation failure
 * returns `null` so callers safely fall back to `compileUiBlockCached(input)`.
 */
export function resolvePrecompiledUiResult(
  entries: readonly unknown[] | undefined,
  source: PrecompiledUiBlockSource,
  index: number,
  input: unknown,
): UiBlockCompileResult | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (source !== "fence" && source !== "block") return null;
  if (!Number.isInteger(index) || index < 0) return null;
  if (source === "fence" && typeof input !== "string") return null;
  if (source === "block" && (typeof input !== "object" || input === null)) return null;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (!Object.hasOwn(record, "source") || !Object.hasOwn(record, "index")) continue;
    if (record.source !== source || record.index !== index) continue;
    if (!Object.hasOwn(record, "rawHash") || typeof record.rawHash !== "string") return null;
    const expectedHash =
      source === "fence" ? fingerprintUiFenceBody(input as string) : fingerprintUiBlockEnvelope(input);
    if (record.rawHash !== expectedHash) return null;
    return isValidPrecompiledUiEntry(entry) ? entry.result : null;
  }
  return null;
}

export interface UiBlockCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxItemBytes?: number;
}

export interface UiBlockCache {
  compile(input: string | unknown): UiBlockCompileResult;
  has(raw: string): boolean;
  size(): number;
  estimatedBytes(): number;
  trim(level: MemoryPressureLevel): void;
  clear(): void;
}

/** Creates an isolated bounded LRU compiler cache for `suco-ui` raw strings and structured object envelopes (R2-M4). */
export function createUiBlockCache(options: UiBlockCacheOptions = {}): UiBlockCache {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? UI_BLOCK_CACHE_MAX_ENTRIES));
  const maxBytes = Math.max(1024, Math.floor(options.maxBytes ?? UI_BLOCK_CACHE_MAX_BYTES));
  const maxItemBytes = Math.max(1024, Math.floor(options.maxItemBytes ?? UI_BLOCK_CACHE_MAX_ITEM_BYTES));
  const cache = new ByteBudgetLruCache<UiBlockCompileResult>({ maxEntries, maxBytes, maxItemBytes });
  // WeakMap maps object identity -> synthetic cache key only; compiled results stay inside the single bounded LRU.
  const objectKeys = new WeakMap<object, string>();
  let nextObjectKeyId = 1;

  return {
    compile(input) {
      if (typeof input === "string") {
        const key = `raw:${input}`;
        const cached = cache.get(key);
        if (cached !== undefined) return cached;
        const compiled = compileUiBlock(input);
        cache.set(key, compiled, estimateCompileResultBytes(input, compiled));
        return compiled;
      }
      if (typeof input === "object" && input !== null) {
        let key = objectKeys.get(input);
        if (key === undefined) {
          key = `obj:${nextObjectKeyId++}`;
          objectKeys.set(input, key);
        }
        const cached = cache.get(key);
        if (cached !== undefined) return cached;
        const compiled = compileUiBlock(input);
        cache.set(key, compiled, estimateCompileResultBytes(key, compiled));
        return compiled;
      }
      return compileUiBlock(input);
    },
    has(raw) {
      return cache.has(`raw:${raw}`);
    },
    size() {
      return cache.size;
    },
    estimatedBytes() {
      return cache.totalBytes;
    },
    trim(level) {
      if (level === "critical") {
        cache.clear();
      } else if (level === "high") {
        cache.trimTo(Math.max(1, Math.floor(maxEntries / 2)), Math.max(1024, Math.floor(maxBytes / 2)));
      }
    },
    clear() {
      cache.clear();
    },
  };
}

const defaultUiBlockCache = createUiBlockCache();

registerManagedCache({
  name: "uiBlock.compiled",
  estimatedBytes: () => defaultUiBlockCache.estimatedBytes(),
  onClear: () => defaultUiBlockCache.clear(),
  onReset: () => defaultUiBlockCache.clear(),
  trim: (level) => defaultUiBlockCache.trim(level),
});

/** Compiles a `suco-ui` block string or structured envelope through the shared MemoryGovernor-managed LRU cache. */
export function compileUiBlockCached(input: string | unknown): UiBlockCompileResult {
  return defaultUiBlockCache.compile(input);
}

// ---------- Per-block interactive state store (stable thread + item + source + blockIndex anchoring) ----------

/** Compact deterministic FNV-1a 32-bit hash of a UI block's raw content. */
export function hashUiBlockContent(content: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < content.length; i++) {
    h ^= content.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${content.length.toString(36)}:${(h >>> 0).toString(36)}`;
}

const MAX_PREVIEW_DEPTH = 32;
const inputHashMemo = new WeakMap<object, string>();

/**
 * Streaming zero-allocation FNV-1a hash for arbitrary UI block inputs (strings or structured `ContentBlockEnvelope`
 * objects) without ever calling `JSON.stringify` (R2-M4).
 */
export function hashUiBlockInput(input: unknown): string {
  if (typeof input === "string") return hashUiBlockContent(input);
  if (typeof input === "object" && input !== null) {
    const cached = inputHashMemo.get(input);
    if (cached !== undefined) return cached;
  }

  let h = 0x811c9dc5;
  let units = 0;
  const feedStr = (s: string) => {
    units += s.length;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
  };
  const feedCode = (code: number) => {
    units += 1;
    h ^= code;
    h = Math.imul(h, 0x01000193);
  };

  const active = new Set<object>();
  type Frame =
    | { kind: "val"; value: unknown; depth: number }
    | { kind: "exit"; obj: object; closeCode: number }
    | { kind: "key"; key: string };
  const stack: Frame[] = [{ kind: "val", value: input, depth: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "exit") {
      active.delete(frame.obj);
      feedCode(frame.closeCode);
      continue;
    }
    if (frame.kind === "key") {
      feedCode(0x22);
      feedStr(frame.key);
      feedCode(0x3a);
      continue;
    }
    const { value, depth } = frame;
    if (value === null) {
      feedStr("null");
    } else if (value === undefined) {
      feedStr("undef");
    } else if (typeof value === "boolean") {
      feedStr(value ? "true" : "false");
    } else if (typeof value === "number") {
      feedStr(Number.isFinite(value) ? String(value) : "null");
    } else if (typeof value === "string") {
      feedCode(0x22);
      feedStr(value);
      feedCode(0x22);
    } else if (typeof value === "object") {
      if (depth > MAX_PREVIEW_DEPTH || active.has(value)) {
        feedStr("...");
        continue;
      }
      active.add(value);
      if (Array.isArray(value)) {
        feedCode(0x5b);
        stack.push({ kind: "exit", obj: value, closeCode: 0x5d });
        for (let i = value.length - 1; i >= 0; i--) {
          stack.push({ kind: "val", value: value[i], depth: depth + 1 });
        }
      } else {
        feedCode(0x7b);
        stack.push({ kind: "exit", obj: value, closeCode: 0x7d });
        const keys = Object.keys(value);
        for (let i = keys.length - 1; i >= 0; i--) {
          const k = keys[i]!;
          const v = (value as Record<string, unknown>)[k];
          if (v === undefined) continue;
          stack.push({ kind: "val", value: v, depth: depth + 1 });
          stack.push({ kind: "key", key: k });
        }
      }
    }
  }

  const digest = `${units.toString(36)}:${(h >>> 0).toString(36)}`;
  if (typeof input === "object" && input !== null) inputHashMemo.set(input, digest);
  return digest;
}

/**
 * Incrementally serializes a compact JSON preview capped at `maxChars` (default 4,096), aborting immediately once
 * the limit is reached so large structured block payloads never allocate multi-megabyte indented strings (R2-M4).
 */
export function formatBoundedJsonPreview(value: unknown, maxChars = 4096): string {
  const limit = Math.max(1, Math.floor(maxChars));
  if (typeof value === "string") {
    return value.length > limit ? `${value.slice(0, limit)}\n…` : value;
  }

  const parts: string[] = [];
  let len = 0;
  let truncated = false;

  const emit = (chunk: string): boolean => {
    if (truncated || chunk === "") return !truncated;
    const remaining = limit - len;
    if (chunk.length <= remaining) {
      parts.push(chunk);
      len += chunk.length;
      return true;
    }
    if (remaining > 0) {
      parts.push(chunk.slice(0, remaining));
      len = limit;
    }
    truncated = true;
    return false;
  };

  const emitJsonString = (raw: string): boolean => {
    if (!emit('"')) return false;
    // Escape in short bounded runs so a huge string stops right after `limit` chars without calling JSON.stringify on it.
    for (let i = 0; i < raw.length; i++) {
      const code = raw.charCodeAt(i);
      let piece: string;
      if (code === 0x22) piece = '\\"';
      else if (code === 0x5c) piece = "\\\\";
      else if (code === 0x08) piece = "\\b";
      else if (code === 0x0c) piece = "\\f";
      else if (code === 0x0a) piece = "\\n";
      else if (code === 0x0d) piece = "\\r";
      else if (code === 0x09) piece = "\\t";
      else if (code < 0x20) piece = `\\u${code.toString(16).padStart(4, "0")}`;
      else piece = raw[i]!;
      if (!emit(piece)) return false;
    }
    return emit('"');
  };

  const active = new Set<object>();
  type Frame =
    | { kind: "val"; value: unknown; depth: number }
    | { kind: "lit"; text: string }
    | { kind: "key"; key: string }
    | { kind: "exit"; obj: object; close: string };
  const stack: Frame[] = [{ kind: "val", value, depth: 0 }];

  while (stack.length > 0) {
    if (truncated) break;
    const frame = stack.pop()!;
    if (frame.kind === "lit") {
      emit(frame.text);
      continue;
    }
    if (frame.kind === "key") {
      if (emitJsonString(frame.key)) emit(":");
      continue;
    }
    if (frame.kind === "exit") {
      active.delete(frame.obj);
      emit(frame.close);
      continue;
    }
    const { value: node, depth } = frame;
    if (node === null || node === undefined) {
      emit("null");
    } else if (typeof node === "boolean") {
      emit(node ? "true" : "false");
    } else if (typeof node === "number") {
      emit(Number.isFinite(node) ? String(node) : "null");
    } else if (typeof node === "string") {
      emitJsonString(node);
    } else if (typeof node === "object") {
      if (depth > MAX_PREVIEW_DEPTH || active.has(node)) {
        emit('"[…]"');
        continue;
      }
      active.add(node);
      if (Array.isArray(node)) {
        if (!emit("[")) break;
        stack.push({ kind: "exit", obj: node, close: "]" });
        for (let i = node.length - 1; i >= 0; i--) {
          stack.push({ kind: "val", value: node[i], depth: depth + 1 });
          if (i > 0) stack.push({ kind: "lit", text: "," });
        }
      } else {
        if (!emit("{")) break;
        stack.push({ kind: "exit", obj: node, close: "}" });
        const keys = Object.keys(node).filter((k) => (node as Record<string, unknown>)[k] !== undefined);
        for (let i = keys.length - 1; i >= 0; i--) {
          const k = keys[i]!;
          stack.push({ kind: "val", value: (node as Record<string, unknown>)[k], depth: depth + 1 });
          stack.push({ kind: "key", key: k });
          if (i > 0) stack.push({ kind: "lit", text: "," });
        }
      }
    }
  }

  return truncated ? `${parts.join("")}\n…` : parts.join("");
}

/**
 * Builds a stable, content-independent ownership key for `<NativeUiBlock>` interactive state:
 * `${threadId}\0${itemId}\0${source}\0${blockIndex}`.
 * Returns `null` when either `threadId` or `itemId` is missing/blank (anonymous render surfaces), instructing
 * callers to keep state strictly component-local and never read or pollute the shared state cache (S2).
 */
export function uiBlockStateKey(
  threadId: string | undefined,
  itemId: string | undefined,
  source: PrecompiledUiBlockSource,
  blockIndex: number,
): string | null {
  const tid = threadId?.trim();
  const oid = itemId?.trim();
  if (!tid || !oid || tid.includes("\0") || oid.includes("\0")) return null;
  const safeIndex = Number.isFinite(blockIndex) ? Math.max(0, Math.floor(blockIndex)) : 0;
  return `${tid}\0${oid}\0${source}\0${safeIndex}`;
}

function isValidStateStoreKey(key: string | null | undefined): key is string {
  if (!key) return false;
  const firstSep = key.indexOf("\0");
  if (firstSep <= 0) return false;
  const secondSep = key.indexOf("\0", firstSep + 1);
  return secondSep > firstSep + 1;
}

function isValidUiPrimitive(value: unknown): value is UiStatePrimitive {
  return (
    typeof value === "boolean" || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))
  );
}

interface SliderDomainConstraint {
  readonly min: number;
  readonly max: number;
  readonly step?: number;
}

interface UiControlConstraints {
  readonly sliders: Map<string, SliderDomainConstraint[]>;
  readonly allowedStrings: Map<string, Set<string>>;
}

function collectUiControlConstraints(root: UiBlockNode | undefined): UiControlConstraints | null {
  if (!root) return null;
  const sliders = new Map<string, SliderDomainConstraint[]>();
  const allowedStrings = new Map<string, Set<string>>();

  const intersectAllowed = (key: string, ids: readonly string[]) => {
    const incoming = new Set(ids);
    const existing = allowedStrings.get(key);
    if (!existing) {
      allowedStrings.set(key, incoming);
      return;
    }
    const merged = new Set<string>();
    for (const id of existing) {
      if (incoming.has(id)) merged.add(id);
    }
    allowedStrings.set(key, merged);
  };

  const walk = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "card":
        for (const child of node.children) walk(child);
        break;
      case "tabs":
        if (isSafeUiKey(node.stateKey)) {
          intersectAllowed(
            node.stateKey,
            node.items.map((item) => item.id),
          );
        }
        for (const item of node.items) {
          for (const child of item.children) walk(child);
        }
        break;
      case "choice":
        if (isSafeUiKey(node.stateKey)) {
          intersectAllowed(
            node.stateKey,
            node.options.map((opt) => opt.id),
          );
        }
        break;
      case "slider":
        if (isSafeUiKey(node.stateKey)) {
          let list = sliders.get(node.stateKey);
          if (!list) {
            list = [];
            sliders.set(node.stateKey, list);
          }
          list.push({
            min: node.min,
            max: node.max,
            ...(node.step !== undefined ? { step: node.step } : {}),
          });
        }
        break;
      default:
        break;
    }
  };

  walk(root);
  return sliders.size > 0 || allowedStrings.size > 0 ? { sliders, allowedStrings } : null;
}

export type ReconcileUiBlockDoc = Pick<CompiledUiBlock, "initialState"> & Partial<Pick<CompiledUiBlock, "root">>;

export interface UiBlockStateSnapshot {
  readonly state: UiStateRecord;
  readonly touched: Set<string>;
}

/**
 * Unified non-overwriting state reconciliation with control-domain normalization (S1):
 * - Preserves existing/user-touched keys whose primitive type still matches `doc.initialState`.
 * - For `slider` keys: clamps & snaps retained numbers to the new `[min, max, step]` via `snapSliderValue`
 *   so rendered slider positions and `computed` expressions observe the exact same value.
 * - For `choice` / `tabs` keys: if the retained ID is no longer in the new options/tabs set, falls back to
 *   `doc.initialState[key]` and clears that key's stale `touched` mark.
 * - When `touched` is provided, untouched keys adopt updated defaults from `doc.initialState`.
 * - Adds new `initialState` keys, drops removed keys, and resets keys whose primitive type changed.
 */
export function reconcileUiBlockStateSnapshot(
  saved: Readonly<UiStateRecord> | undefined,
  doc: ReconcileUiBlockDoc,
  touched?: ReadonlySet<string>,
): UiBlockStateSnapshot {
  const { initialState } = doc;
  const constraints = collectUiControlConstraints(doc.root);
  const next: UiStateRecord = {};
  const nextTouched = new Set<string>();

  for (const key of Object.keys(initialState)) {
    if (!isSafeUiKey(key)) continue;
    const defaultVal = initialState[key];
    if (!isValidUiPrimitive(defaultVal)) continue;

    let resolved: UiStatePrimitive = defaultVal;
    if (saved !== undefined && Object.hasOwn(saved, key)) {
      const shouldKeep = touched === undefined || touched.has(key);
      if (shouldKeep) {
        const prevVal = saved[key];
        if (isValidUiPrimitive(prevVal) && typeof prevVal === typeof defaultVal) {
          if (typeof prevVal === "number") {
            let normalized = prevVal === 0 ? 0 : prevVal;
            const sliderSpecs = constraints?.sliders.get(key);
            if (sliderSpecs) {
              for (const spec of sliderSpecs) {
                normalized = snapSliderValue(normalized, spec.min, spec.max, spec.step);
              }
            }
            resolved = normalized;
            nextTouched.add(key);
          } else if (typeof prevVal === "string") {
            const allowed = constraints?.allowedStrings.get(key);
            if (allowed === undefined || allowed.has(prevVal)) {
              resolved = prevVal;
              nextTouched.add(key);
            }
          } else {
            resolved = prevVal;
            nextTouched.add(key);
          }
        }
      }
    }
    next[key] = resolved;
  }

  return { state: next, touched: nextTouched };
}

/**
 * Pure state-only reconciliation helper returning the normalized `UiStateRecord`.
 * Pass optional `doc` (`{ root }`) to clamp/snap `slider` bounds and validate `choice`/`tabs` option IDs (S1).
 */
export function reconcileUiBlockState(
  saved: Readonly<UiStateRecord> | undefined,
  initialState: Readonly<UiStateRecord>,
  touched?: ReadonlySet<string>,
  doc?: Pick<CompiledUiBlock, "root">,
): UiStateRecord {
  return reconcileUiBlockStateSnapshot(saved, doc ? { initialState, root: doc.root } : { initialState }, touched).state;
}

/** Retains only touched keys that remain valid against `initialState` and optional control constraints (S1). */
export function filterCompatibleTouchedKeys(
  touched: ReadonlySet<string> | undefined,
  saved: Readonly<UiStateRecord> | undefined,
  initialState: Readonly<UiStateRecord>,
  doc?: Pick<CompiledUiBlock, "root">,
): Set<string> {
  return reconcileUiBlockStateSnapshot(saved, doc ? { initialState, root: doc.root } : { initialState }, touched)
    .touched;
}

interface StoredUiBlockStateEntry {
  readonly state: Readonly<UiStateRecord>;
  readonly touched?: ReadonlySet<string>;
}

function cloneSafeTouched(touched: ReadonlySet<string> | undefined): ReadonlySet<string> | undefined {
  if (touched === undefined) return undefined;
  const copy = new Set<string>();
  for (const key of touched) {
    if (isSafeUiKey(key)) copy.add(key);
  }
  return copy;
}

function sameUiStateRecord(a: Readonly<UiStateRecord>, b: Readonly<UiStateRecord>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.hasOwn(b, k) || !Object.is(a[k], b[k])) return false;
  }
  return true;
}

function sameKeySet(a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean {
  if (a === undefined) return false;
  if (a.size !== b.size) return false;
  for (const k of a) {
    if (!b.has(k)) return false;
  }
  return true;
}

function estimateStateEntryBytes(key: string, entry: StoredUiBlockStateEntry): number {
  let bytes = 64 + key.length * 2;
  for (const [k, v] of Object.entries(entry.state)) {
    bytes += 16 + k.length * 2 + (typeof v === "string" ? v.length * 2 : 8);
  }
  if (entry.touched) {
    bytes += 32;
    for (const k of entry.touched) {
      bytes += 16 + k.length * 2;
    }
  }
  return bytes;
}

export interface UiBlockStateStore {
  get(key: string | null): Readonly<UiStateRecord> | undefined;
  getTouched(key: string | null): ReadonlySet<string> | undefined;
  load(key: string | null, doc: ReconcileUiBlockDoc): Readonly<UiStateRecord>;
  loadSnapshot(key: string | null, doc: ReconcileUiBlockDoc): UiBlockStateSnapshot;
  set(key: string | null, state: Readonly<UiStateRecord>, touched?: ReadonlySet<string>): void;
  delete(key: string | null): boolean;
  deleteThread(threadId: string): number;
  reset(liveThreadIds?: ReadonlySet<string>): void;
  trim(level: MemoryPressureLevel): void;
  clear(): void;
  size(): number;
  estimatedBytes(): number;
}

/** Creates an isolated bounded LRU interactive state store for mounted `<NativeUiBlock>` instances. */
export function createUiBlockStateStore(maxEntries = UI_BLOCK_STATE_MAX_ENTRIES): UiBlockStateStore {
  const limit = Math.max(1, Math.floor(maxEntries));
  const entries = new Map<string, StoredUiBlockStateEntry>();

  const getEntry = (key: string | null): StoredUiBlockStateEntry | undefined => {
    if (!isValidStateStoreKey(key)) return undefined;
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    touchMapLru(entries, key, entry, limit);
    return entry;
  };

  const loadSnapshot = (key: string | null, doc: ReconcileUiBlockDoc): UiBlockStateSnapshot => {
    const entry = getEntry(key);
    const snap = reconcileUiBlockStateSnapshot(entry?.state, doc, entry?.touched);
    if (entry !== undefined && isValidStateStoreKey(key)) {
      const changed = !sameUiStateRecord(entry.state, snap.state) || !sameKeySet(entry.touched, snap.touched);
      if (changed) {
        if (snap.touched.size === 0) {
          entries.delete(key);
        } else {
          touchMapLru(entries, key, { state: snap.state, touched: new Set(snap.touched) }, limit);
        }
      }
    }
    return snap;
  };

  return {
    get(key) {
      return getEntry(key)?.state;
    },
    getTouched(key) {
      return getEntry(key)?.touched;
    },
    load(key, doc) {
      return loadSnapshot(key, doc).state;
    },
    loadSnapshot,
    set(key, state, touched) {
      // S2: refuse anonymous / malformed keys so unowned blocks never share or leak state across tasks.
      if (!isValidStateStoreKey(key)) return;
      const safeTouched = cloneSafeTouched(touched);
      const entry: StoredUiBlockStateEntry = safeTouched !== undefined ? { state, touched: safeTouched } : { state };
      touchMapLru(entries, key, entry, limit);
    },
    delete(key) {
      if (!isValidStateStoreKey(key)) return false;
      return entries.delete(key);
    },
    deleteThread(threadId) {
      if (!threadId) return 0;
      const prefix = `${threadId}\0`;
      let removed = 0;
      for (const key of Array.from(entries.keys())) {
        if (key.startsWith(prefix)) {
          entries.delete(key);
          removed += 1;
        }
      }
      return removed;
    },
    reset(liveThreadIds) {
      if (!liveThreadIds) {
        entries.clear();
        return;
      }
      for (const key of Array.from(entries.keys())) {
        const sep = key.indexOf("\0");
        const tid = sep > 0 ? key.slice(0, sep) : "";
        if (tid === "" || !liveThreadIds.has(tid)) entries.delete(key);
      }
    },
    trim(level) {
      if (level === "critical") entries.clear();
      else if (level === "high") trimMapLru(entries, Math.max(1, Math.floor(limit / 2)));
    },
    clear() {
      entries.clear();
    },
    size() {
      return entries.size;
    },
    estimatedBytes() {
      let total = 0;
      for (const [k, entry] of entries) total += estimateStateEntryBytes(k, entry);
      return total;
    },
  };
}

const defaultUiBlockStateStore = createUiBlockStateStore();

registerManagedCache({
  name: "uiBlock.state",
  estimatedBytes: () => defaultUiBlockStateStore.estimatedBytes(),
  onThreadDeleted: (threadId) => defaultUiBlockStateStore.deleteThread(threadId),
  onReset: (liveThreadIds) => defaultUiBlockStateStore.reset(liveThreadIds),
  onClear: () => defaultUiBlockStateStore.clear(),
  trim: (level) => defaultUiBlockStateStore.trim(level),
});

export function loadUiBlockState(key: string | null, doc: ReconcileUiBlockDoc): Readonly<UiStateRecord> {
  return defaultUiBlockStateStore.load(key, doc);
}

export function loadUiBlockStateSnapshot(key: string | null, doc: ReconcileUiBlockDoc): UiBlockStateSnapshot {
  return defaultUiBlockStateStore.loadSnapshot(key, doc);
}

export function loadUiBlockTouchedKeys(key: string | null): ReadonlySet<string> | undefined {
  return defaultUiBlockStateStore.getTouched(key);
}

export function saveUiBlockState(
  key: string | null,
  state: Readonly<UiStateRecord>,
  touched?: ReadonlySet<string>,
): void {
  defaultUiBlockStateStore.set(key, state, touched);
}

export function deleteUiBlockState(key: string | null): boolean {
  return defaultUiBlockStateStore.delete(key);
}

/**
 * Evaluates a single immutable `(doc, state)` render snapshot under one shared execution & 32,768 chars output budget
 * (`evaluateUiDocumentRender`), computing `scope`, deduplicated `conditions`, and `templates` in one pass (M2 + M3 + MF-2).
 */
export function evaluateUiRenderSnapshot(
  doc: Pick<CompiledUiBlock, "title" | "root" | "computed" | "computedOrder" | "compiledTemplates">,
  state: Readonly<UiStateRecord>,
): UiDocumentRenderSnapshot {
  return evaluateUiDocumentRender(doc, state);
}

/**
 * O(1) reader for already-evaluated template strings from a `UiDocumentRenderSnapshot` (M2 + M3).
 * Static strings (no `{{`) pass through verbatim; templates evaluated under the 32,768 chars block budget return their
 * deterministic snapshot value without per-cell re-evaluation.
 */
export function readUiRenderedText(snapshot: Pick<UiDocumentRenderSnapshot, "templates">, template: string): string {
  if (!template.includes("{{")) return template;
  return snapshot.templates.get(template) ?? template;
}

/** Evaluates a compiled document's `state` + topological `computed` expressions into a single reactive scope. */
export function evaluateUiScope(
  doc: Pick<CompiledUiBlock, "computed" | "computedOrder">,
  state: Readonly<UiStateRecord>,
): UiScopeRecord {
  return evaluateUiDocumentScope(doc, state);
}

/** Formats a UI text/label/cell template against `scope` (state + computed) using precompiled templates when available. */
export function formatUiText(
  doc: Pick<CompiledUiBlock, "compiledTemplates">,
  template: string,
  scope: Readonly<UiScopeRecord>,
  state: Readonly<UiStateRecord>,
): string {
  return interpolateUiTemplate(template, scope, {
    compiledTemplates: doc.compiledTemplates,
    state,
  });
}

/**
 * O(1) visibility reader backed by a `UiDocumentRenderSnapshot` (MF-2):
 * - Unconditional nodes return `true`.
 * - `{ expr }` conditions read their pre-evaluated boolean from `snapshot.conditions` without re-evaluating.
 * - `{ stateKey, equals }` conditions perform a lightweight own-property comparison against `snapshot.scope`.
 */
export function evaluateUiVisible(
  condition: UiBlockCondition | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "conditions">,
): boolean {
  if (!condition) return true;
  if ("expr" in condition) {
    return snapshot.conditions.get(condition.expr) ?? false;
  }
  return evaluateUiCondition(condition, snapshot.scope);
}

/** Returns a fresh, isolated mutable state object seeded from `doc.initialState`. */
export function createInitialUiState(doc: Pick<CompiledUiBlock, "initialState">): UiStateRecord {
  const next: UiStateRecord = {};
  for (const key of Object.keys(doc.initialState)) {
    if (isSafeUiKey(key)) next[key] = doc.initialState[key]!;
  }
  return next;
}

/** Immutably updates one validated state key; ignores forbidden keys or non-finite numbers. */
export function updateUiStateKey(
  state: Readonly<UiStateRecord>,
  key: string,
  value: UiStatePrimitive,
): Readonly<UiStateRecord> {
  if (!isSafeUiKey(key)) return state;
  if (typeof value === "number" && !Number.isFinite(value)) return state;
  if (Object.hasOwn(state, key) && state[key] === value) return state;
  return { ...state, [key]: value };
}

/**
 * Clamps and snaps a slider value via `@suco/shared`'s `snapSliderValue` (M12: preserves endpoint `max` reachability
 * when `(max - min)` is not an exact multiple of `step`).
 */
export function clampSliderValue(value: number, min: number, max: number, step?: number): number {
  return snapSliderValue(value, min, max, step);
}

/**
 * Range-only guard for NSH `<Slider onChange>` values: preserves values already snapped by NSH without secondary
 * re-snapping while protecting against NaN / Infinity / out-of-range emissions (M12).
 */
export function clampSliderBounds(value: number, min: number, max: number): number {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return 0;
  if (!Number.isFinite(value)) return min === 0 ? 0 : min;
  const clamped = Math.min(max, Math.max(min, value));
  return clamped === 0 ? 0 : clamped;
}

/** Formats a numeric slider value with its optional unit suffix (e.g. `42%`, `120 ms`). */
export function formatSliderValue(value: number, unit?: string): string {
  const num = Number.isFinite(value) ? String(Number(value.toPrecision(12))) : "0";
  if (!unit || unit.trim() === "") return num;
  const trimmed = unit.trim();
  return /^[%°℃℉×x/]/.test(trimmed) ? `${num}${trimmed}` : `${num} ${trimmed}`;
}

/** Clamps a chart height into comfortable inline-message bounds. */
export function resolveChartHeight(height: number | undefined): number {
  if (height === undefined || !Number.isFinite(height)) return UI_CHART_DEFAULT_HEIGHT;
  return Math.round(Math.min(UI_CHART_MAX_HEIGHT, Math.max(UI_CHART_MIN_HEIGHT, height)));
}

/**
 * Resolves a chart series color from either an explicit hex color, a known theme token name (`chart-1`..`chart-6`,
 * `primary`, `success`, …), or falls back safely to the chart palette slot for `seriesIndex`.
 */
export function resolveChartSeriesColor(
  color: string | undefined,
  seriesIndex: number,
  palette: readonly string[],
  semanticColors?: Readonly<Record<string, string>>,
): string {
  const fallback = palette.length > 0 ? palette[Math.abs(seriesIndex) % palette.length]! : "#e76b35";
  if (!color) return fallback;
  const trimmed = color.trim();
  if (HEX_COLOR_RE.test(trimmed)) return trimmed;
  if (semanticColors && SEMANTIC_CHART_COLOR_KEYS.has(trimmed) && Object.hasOwn(semanticColors, trimmed)) {
    const resolved = semanticColors[trimmed];
    if (resolved) return resolved;
  }
  return fallback;
}

/** Normalizes a pie chart row's category label consistently for both `<Pie color>` and its legend (M11). */
export function normalizePieCategory(row: Readonly<Record<string, string | number>>, xKey: string): string {
  const raw = Object.hasOwn(row, xKey) ? row[xKey] : undefined;
  if (raw === undefined) return "";
  const text = String(raw).trim();
  return text === "" ? String(raw) : text;
}

export interface PieColorScaleSpec {
  readonly domain: string[];
  readonly range: string[];
  readonly colorOf: (category: string) => string;
}

/**
 * Builds a single deterministic `OrdinalScale` shared by `<Pie>` and its legend across the chart's full unfiltered
 * dataset (M11): preserves stable category-to-color mapping even when duplicate categories appear or filters narrow
 * the active subset.
 */
export function buildPieColorScale(
  allData: readonly Readonly<Record<string, string | number>>[],
  xKey: string,
  palette: readonly string[],
): PieColorScaleSpec {
  const safePalette = palette.length > 0 ? [...palette] : ["#e76b35"];
  const domain: string[] = [];
  const colorByCategory = new Map<string, string>();
  for (const row of allData) {
    const cat = normalizePieCategory(row, xKey);
    if (colorByCategory.has(cat)) continue;
    const color = safePalette[domain.length % safePalette.length]!;
    domain.push(cat);
    colorByCategory.set(cat, color);
  }
  return {
    domain,
    range: domain.map((cat) => colorByCategory.get(cat)!),
    colorOf(category) {
      return colorByCategory.get(category) ?? safePalette[0]!;
    },
  };
}

export interface SinglePointPlotSpec {
  readonly row: Readonly<Record<string, string | number>>;
  readonly domain: [number, number];
}

/**
 * Builds a safe `<Dot>` plot specification when a `line` / `area` chart is filtered down to a single valid point (S2).
 * Guarantees a strictly non-zero, finite, magnitude-safe Y domain so `<Plot>` never receives a degenerate range.
 */
export function buildSinglePointPlotSpec(
  chart: Pick<UiChartNode, "kind" | "series">,
  rows: readonly Readonly<Record<string, string | number>>[],
): SinglePointPlotSpec | null {
  if (chart.kind !== "line" && chart.kind !== "area") return null;
  let validRow: Readonly<Record<string, string | number>> | null = null;
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    let rowHasPoint = false;
    for (const s of chart.series) {
      if (!Object.hasOwn(row, s.key)) continue;
      const val = row[s.key];
      if (typeof val !== "number" || !isSafeChartNumber(val)) return null;
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
      rowHasPoint = true;
    }
    if (rowHasPoint) {
      if (validRow !== null) return null; // More than one valid row -> not single-point.
      validRow = row;
    }
  }
  if (!validRow || !Number.isFinite(minVal) || !Number.isFinite(maxVal)) return null;
  let lo: number;
  let hi: number;
  if (minVal === maxVal) {
    if (minVal === 0) {
      lo = 0;
      hi = 1;
    } else if (minVal > 0) {
      lo = 0;
      const padded = minVal * 1.25;
      hi = isSafeChartNumber(padded) ? padded : minVal;
    } else {
      hi = 0;
      const padded = minVal * 1.25;
      lo = isSafeChartNumber(padded) ? padded : minVal;
    }
  } else {
    lo = Math.min(0, minVal);
    hi = Math.max(0, maxVal);
  }
  const span = hi - lo;
  if (
    !Number.isFinite(span) ||
    span < UI_BLOCK_CHART_MIN_NONZERO_ABS ||
    !isSafeChartNumber(lo) ||
    !isSafeChartNumber(hi)
  ) {
    return null;
  }
  return { row: validRow, domain: [lo, hi] };
}

/** Converts a 3/4/6/8-digit hex color into an 8-digit `#rrggbbaa` color with multiplied alpha (`0..1`). */
export function hexWithAlpha(color: string, alpha: number): string {
  const a = Math.min(1, Math.max(0, Number.isFinite(alpha) ? alpha : 1));
  const trimmed = color.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return trimmed;
  const raw = trimmed.slice(1);
  let r: string;
  let g: string;
  let b: string;
  let baseAlpha = 1;
  if (raw.length === 3 || raw.length === 4) {
    r = raw[0]! + raw[0]!;
    g = raw[1]! + raw[1]!;
    b = raw[2]! + raw[2]!;
    if (raw.length === 4) baseAlpha = parseInt(raw[3]! + raw[3]!, 16) / 255;
  } else {
    r = raw.slice(0, 2);
    g = raw.slice(2, 4);
    b = raw.slice(4, 6);
    if (raw.length === 8) baseAlpha = parseInt(raw.slice(6, 8), 16) / 255;
  }
  const aa = Math.round(baseAlpha * a * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${r}${g}${b}${aa}`;
}

/** Formats a compiled table cell value for display. */
export function formatUiTableCell(cell: UiTableCell): string {
  if (cell === null) return "—";
  if (typeof cell === "boolean") return cell ? "true" : "false";
  if (typeof cell === "number") return Number.isFinite(cell) ? String(cell) : "—";
  return cell;
}
