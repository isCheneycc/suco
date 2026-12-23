// Pure TS compiler LRU cache, precompiled IR resolvers, interactive state store, render snapshot &
// condition helpers, button/slider helpers, and fallback display resolver for Intelligent UI blocks.
// Zero NSH imports so `node:test` covers every invariant directly.
import {
  type CompiledUiBlock,
  compileUiBlock,
  evaluateUiButtonUpdates,
  evaluateUiDocumentRender,
  evaluateUiSnapshotCondition,
  fingerprintUiBlockEnvelope,
  fingerprintUiFenceBody,
  formatUiButtonSubmitMessage,
  formatUiButtonSubmitMessageStrict,
  isSafeUiKey,
  isValidPrecompiledUiEntry,
  type PrecompiledUiBlockSource,
  snapSliderValue,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY,
  type UiBlockCompileResult,
  type UiBlockCondition,
  type UiBlockNode,
  type UiButtonAction,
  type UiButtonSubmitAction,
  type UiDocumentRenderSnapshot,
  type UiStatePrimitive,
  type UiStateRecord,
} from "@suco/shared";
import { ByteBudgetLruCache, touchMapLru, trimMapLru } from "./boundedCache.ts";
import { type MemoryPressureLevel, registerManagedCache } from "./memoryGovernor.ts";

export {
  evaluateUiButtonUpdates,
  evaluateUiSnapshotCondition,
  formatUiButtonSubmitMessage,
  formatUiButtonSubmitMessageStrict,
  snapSliderValue,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY,
  type PrecompiledUiBlockSource,
  type UiButtonSubmitAction,
  type UiDocumentRenderSnapshot,
};

export const UI_BLOCK_CACHE_MAX_ENTRIES = 64;
export const UI_BLOCK_CACHE_MAX_BYTES = 1024 * 1024;
export const UI_BLOCK_CACHE_MAX_ITEM_BYTES = 256 * 1024;
export const UI_BLOCK_STATE_MAX_ENTRIES = 64;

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
 * O(1) `isValidPrecompiledUiEntry` guard (M6). Rejects `partial === true` entries.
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
    if (Object.hasOwn(record, "partial") && record.partial === true) return null;
    if (!Object.hasOwn(record, "rawHash") || typeof record.rawHash !== "string") return null;
    const expectedHash =
      source === "fence" ? fingerprintUiFenceBody(input as string) : fingerprintUiBlockEnvelope(input);
    if (record.rawHash !== expectedHash) return null;
    return isValidPrecompiledUiEntry(entry) ? entry.result : null;
  }
  return null;
}

/**
 * Looks up a Host-precompiled streaming partial UI result (`source: "fence"`, `partial: true`, `result.ok: true`)
 * matching `index`, verified via `@suco/shared`'s O(1) `isValidPrecompiledUiEntry` guard.
 * Intentionally does not require `rawHash` parity against rapidly growing 16ms `block.code` because Host `live.ui`
 * updates are throttled at 100ms; never runs `compilePartialUiBlock` on the client thread.
 */
export function resolveStreamingPartialUiResult(
  entries: readonly unknown[] | undefined,
  index: number,
): UiBlockCompileResult | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (!Number.isInteger(index) || index < 0 || index >= UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE) return null;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (!Object.hasOwn(record, "source") || !Object.hasOwn(record, "index") || !Object.hasOwn(record, "partial")) {
      continue;
    }
    if (record.source !== "fence" || record.index !== index || record.partial !== true) continue;
    if (!isValidPrecompiledUiEntry(entry)) return null;
    return entry.result.ok ? entry.result : null;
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

export interface UiFenceRenderMode {
  /** True only for unclosed streaming fences sourcing Host `partial` IR (`streamingUnclosed`). */
  readonly usePartialIR: boolean;
  /** True when controls, state writes, file links, and submit actions must stay read-only (`isUnclosed || liveTruncated`). */
  readonly readOnly: boolean;
  /** Effective `owner` passed to `<NativeUiBlock>`: forced `undefined` (anonymous `stateKey = null`) when `liveTruncated` (M3-R2). */
  readonly owner: string | undefined;
}

/**
 * Independently separates compilation source (`usePartialIR`) from interactive read-only permissions (`readOnly`)
 * and state ownership (`owner`) for fenced `suco-ui` blocks across all 4 streaming/truncation/finalized states (M3-R2).
 */
export function resolveUiFenceRenderMode(params: {
  readonly isUnclosed: boolean;
  readonly liveTruncated: boolean;
  readonly owner: string | undefined;
}): UiFenceRenderMode {
  return {
    usePartialIR: params.isUnclosed,
    readOnly: params.isUnclosed || params.liveTruncated,
    owner: params.liveTruncated ? undefined : params.owner,
  };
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
      case "grid":
      case "box":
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
      case "radioGroup":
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
      case "divider":
      case "metric":
      case "callout":
      case "text":
      case "progress":
      case "badge":
      case "taskList":
      case "table":
      case "toggle":
      case "button":
      case "fileRef":
      case "chart":
      case "flowchart":
      case "canvas":
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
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
 * - For `choice` / `tabs` / `radioGroup` keys: if the retained ID is no longer in the new options/tabs set,
 *   falls back to `doc.initialState[key]` and clears that key's stale `touched` mark.
 * - When `touched` is provided, untouched keys adopt updated defaults from `doc.initialState`.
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

export function loadUiBlockStateSnapshot(key: string | null, doc: ReconcileUiBlockDoc): UiBlockStateSnapshot {
  return defaultUiBlockStateStore.loadSnapshot(key, doc);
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

/**
 * O(1) visibility reader backed by `@suco/shared` `evaluateUiSnapshotCondition(..., "visible")` (M1 + MF-2).
 */
export function evaluateUiVisible(
  condition: UiBlockCondition | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "conditions"> &
    Partial<Pick<UiDocumentRenderSnapshot, "failedComputed">>,
): boolean {
  return evaluateUiSnapshotCondition(condition, snapshot, "visible");
}

/**
 * O(1) button `disabledWhen` reader backed by `@suco/shared` `evaluateUiSnapshotCondition(..., "disabled")` (M1).
 */
export function evaluateUiDisabled(
  condition: UiBlockCondition | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "conditions"> &
    Partial<Pick<UiDocumentRenderSnapshot, "failedComputed">>,
): boolean {
  return evaluateUiSnapshotCondition(condition, snapshot, "disabled");
}

/** The 7 interactive node types subject to cumulative effective-opacity clickjacking protection (M3). */
export const UI_INTERACTIVE_NODE_TYPES: ReadonlySet<UiBlockNode["type"]> = new Set([
  "tabs",
  "toggle",
  "slider",
  "choice",
  "radioGroup",
  "button",
  "fileRef",
]);

const UI_OPACITY_EPSILON = 1e-12;

/** Multiplies an ancestor container's effective opacity with the current node's optional `style.opacity`. */
export function computeChildEffectiveOpacity(parentOpacity: number, ownOpacity: number | undefined): number {
  const safeParent = Number.isFinite(parentOpacity) ? Math.min(1, Math.max(0, parentOpacity)) : 1;
  if (ownOpacity === undefined) return safeParent;
  const safeOwn = Number.isFinite(ownOpacity) ? Math.min(1, Math.max(0, ownOpacity)) : 1;
  const product = safeParent * safeOwn;
  return product === 0 ? 0 : product;
}

/** Client defense-in-depth check (M3): interactive targets must remain visibly perceptible (`>= 0.05`). */
export function isInteractiveOpacityAllowed(effectiveOpacity: number): boolean {
  return (
    Number.isFinite(effectiveOpacity) && effectiveOpacity >= UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY - UI_OPACITY_EPSILON
  );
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

export type ButtonUpdateDoc = Pick<CompiledUiBlock, "initialState" | "computed" | "computedOrder"> &
  Partial<Pick<CompiledUiBlock, "root">>;

export interface ApplyUiButtonStateUpdatesResult {
  readonly state: Readonly<UiStateRecord>;
  readonly touched: Set<string>;
  readonly changedKeys: readonly string[];
}

/**
 * Applies a `button` `set_state` action to `(currentState, currentTouched)` through `@suco/shared`
 * `evaluateUiButtonUpdates`: clamps sliders via `snapSliderValue`, rejects invalid `choice`/`tabs`/`radioGroup`
 * options or computed-key collisions, and updates `touched` strictly for keys whose value actually changed.
 */
export function applyUiButtonStateUpdates(
  doc: ButtonUpdateDoc,
  currentState: Readonly<UiStateRecord>,
  currentTouched: ReadonlySet<string>,
  action: UiButtonAction,
): ApplyUiButtonStateUpdatesResult {
  const nextTouched = new Set<string>(currentTouched);
  if (action.kind !== "set_state") {
    return { state: currentState, touched: nextTouched, changedKeys: [] };
  }
  const evaluated = evaluateUiButtonUpdates(action, doc, currentState);
  let nextState: UiStateRecord | null = null;
  const changedKeys: string[] = [];

  for (const key of Object.keys(evaluated)) {
    if (!isSafeUiKey(key)) continue;
    const raw = evaluated[key];
    if (!isValidUiPrimitive(raw)) continue;
    const val: UiStatePrimitive = typeof raw === "number" && raw === 0 ? 0 : raw;
    if (Object.hasOwn(currentState, key) && Object.is(currentState[key], val)) {
      continue;
    }
    nextState ??= { ...currentState };
    nextState[key] = val;
    nextTouched.add(key);
    changedKeys.push(key);
  }

  return {
    state: nextState ?? currentState,
    touched: nextTouched,
    changedKeys,
  };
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

const MAX_RAW_FALLBACK_SNIPPET = 4096;
const LONE_SURROGATE_GLOBAL_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeRawFallbackSnippet(raw: string): string {
  const trimmed = raw.trim();
  let cut = trimmed;
  if (trimmed.length > MAX_RAW_FALLBACK_SNIPPET) {
    let end = MAX_RAW_FALLBACK_SNIPPET;
    const last = trimmed.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    cut = trimmed.slice(0, end);
  }
  return cut.replace(LONE_SURROGATE_GLOBAL_RE, "\uFFFD").trim();
}

/**
 * Distinguishes explicit human-provided `fallbackText` from compiler-generated raw source snippets:
 * when `raw` is provided and `fallbackText` matches the sanitized 4096-char raw snippet produced by
 * `compileUiBlock` on missing fallback/malformed input, returns `""` so raw JSON never leaks into chat prose.
 * Explicit fallback prose (including bracketed text like `[1] ...` or `[2026-12-23] ...`) is always preserved.
 */
export function resolveUiFallbackDisplayText(fallbackText: string, raw?: string): string {
  const trimmed = fallbackText.trim();
  if (trimmed === "") return "";
  if (raw !== undefined && trimmed === sanitizeRawFallbackSnippet(raw)) {
    return "";
  }
  return trimmed;
}
