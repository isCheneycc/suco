// Pure TS runtime helpers, MemoryGovernor-managed compiler LRU cache, and per-block interactive state store
// for Intelligent UI blocks (`suco-ui`). Zero NSH imports so `node:test` covers every invariant directly.
import {
  checkUiChartPlotable,
  type CompiledUiBlock,
  compileUiBlock,
  computeUiPercent,
  evaluateUiButtonUpdates,
  evaluateUiDocumentRender,
  evaluateUiDocumentScope,
  evaluateUiSnapshotCondition,
  filterUiChartData,
  fingerprintUiBlockEnvelope,
  fingerprintUiFenceBody,
  formatUiButtonSubmitMessage,
  formatUiButtonSubmitMessageStrict,
  formatUiDefaultPercent,
  interpolateUiTemplate,
  isSafeChartNumber,
  isSafeUiKey,
  isUiColorToken,
  isValidPrecompiledUiEntry,
  normalizeUiBackgroundValue,
  normalizeUiColorValue,
  type PrecompiledUiBlockSource,
  resolveUiColorSpec,
  resolveUiNumericValue,
  snapSliderValue,
  UI_BLOCK_CHART_MIN_NONZERO_ABS,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_CANVAS_MAX_COORD,
  UI_CANVAS_MAX_HEIGHT,
  UI_CANVAS_MAX_WIDTH,
  UI_CANVAS_MIN_HEIGHT,
  UI_CANVAS_MIN_WIDTH,
  UI_FLOWCHART_MAX_CANVAS_HEIGHT,
  UI_FLOWCHART_MAX_CANVAS_WIDTH,
  UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY,
  UI_STYLE_MAX_GRADIENT_STOPS,
  UI_STYLE_MAX_HEIGHT,
  UI_STYLE_MAX_MIN_HEIGHT,
  UI_STYLE_MAX_WIDTH,
  type UiBlockCompileResult,
  type UiBlockCondition,
  type UiBlockNode,
  type UiButtonAction,
  type UiButtonSubmitAction,
  type UiCanvasNode,
  type UiCanvasPrimitive,
  type UiChartNode,
  type UiChartPlotability,
  type UiColorSpec,
  type UiDocumentRenderSnapshot,
  type UiFlowArrowDirection,
  type UiFlowEdge,
  type UiFlowEdgeLayout,
  type UiFlowNodeLayout,
  type UiFlowPoint,
  type UiNumericSpec,
  type UiSankeyChartNode,
  type UiScopeRecord,
  type UiStatePrimitive,
  type UiStateRecord,
  type UiStyleOverride,
  type UiTableCell,
  type UiTabularChartNode,
  type UiTreemapChartNode,
} from "@suco/shared";
import { ByteBudgetLruCache, touchMapLru, trimMapLru } from "./boundedCache.ts";
import { isVerifiedLiveUiEntry } from "./liveUi.ts";
import { type MemoryPressureLevel, registerManagedCache } from "./memoryGovernor.ts";

export {
  checkUiChartPlotable,
  computeUiPercent,
  evaluateUiButtonUpdates,
  evaluateUiSnapshotCondition,
  filterUiChartData as filterChartData,
  formatUiButtonSubmitMessage,
  formatUiButtonSubmitMessageStrict,
  formatUiDefaultPercent,
  isUiColorToken,
  normalizeUiBackgroundValue,
  normalizeUiColorValue,
  resolveUiColorSpec,
  resolveUiNumericValue,
  snapSliderValue,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_CANVAS_MAX_COORD,
  UI_CANVAS_MAX_HEIGHT,
  UI_CANVAS_MAX_WIDTH,
  UI_CANVAS_MIN_HEIGHT,
  UI_CANVAS_MIN_WIDTH,
  UI_FLOWCHART_MAX_CANVAS_HEIGHT,
  UI_FLOWCHART_MAX_CANVAS_WIDTH,
  UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY,
  type PrecompiledUiBlockSource,
  type UiButtonSubmitAction,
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
    if (Object.hasOwn(record, "partial") && record.partial === true) return null;
    if (!Object.hasOwn(record, "rawHash") || typeof record.rawHash !== "string") return null;
    const expectedHash =
      source === "fence" ? fingerprintUiFenceBody(input as string) : fingerprintUiBlockEnvelope(input);
    if (record.rawHash !== expectedHash) return null;
    if (isVerifiedLiveUiEntry(entry)) return entry.result;
    return isValidPrecompiledUiEntry(entry) ? entry.result : null;
  }
  return null;
}

/**
 * Looks up a Host-precompiled streaming partial UI result (`source: "fence"`, `partial: true`, `result.ok: true`)
 * matching `index`, strictly verified via `isVerifiedLiveUiEntry` fast-path (for `liveUi`-ingested entries) or
 * `@suco/shared`'s zero-Zod `isValidPrecompiledUiEntry` guard (for unverified external inputs).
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
    if (isVerifiedLiveUiEntry(entry)) return entry.result.ok ? entry.result : null;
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

export interface ReconcileUiBlockStateOptions {
  /**
   * When `true` (partial streaming preview, M4), preserves previously `touched` keys and their values even if
   * temporarily omitted from the partial document (e.g. a control pruned while its `visibleWhen` is still streaming),
   * deferring destructive removal, retype reset, and domain normalization until the authoritative closed document arrives.
   */
  readonly preserveUnknownTouched?: boolean;
}

/**
 * Unified non-overwriting state reconciliation with control-domain normalization (S1 + M4):
 * - Preserves existing/user-touched keys whose primitive type still matches `doc.initialState`.
 * - For `slider` keys: clamps & snaps retained numbers to the new `[min, max, step]` via `snapSliderValue`
 *   so rendered slider positions and `computed` expressions observe the exact same value.
 * - For `choice` / `tabs` keys: if the retained ID is no longer in the new options/tabs set, falls back to
 *   `doc.initialState[key]` and clears that key's stale `touched` mark.
 * - When `touched` is provided, untouched keys adopt updated defaults from `doc.initialState`.
 * - When `options.preserveUnknownTouched === true`, retains previously touched keys missing from a partial document
 *   and avoids destructive domain dropping until the authoritative document arrives.
 */
export function reconcileUiBlockStateSnapshot(
  saved: Readonly<UiStateRecord> | undefined,
  doc: ReconcileUiBlockDoc,
  touched?: ReadonlySet<string>,
  options?: ReconcileUiBlockStateOptions,
): UiBlockStateSnapshot {
  const { initialState } = doc;
  const preserveUnknownTouched = options?.preserveUnknownTouched === true;
  const constraints = preserveUnknownTouched ? null : collectUiControlConstraints(doc.root);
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

  if (preserveUnknownTouched && saved !== undefined) {
    for (const key of Object.keys(saved)) {
      if (!isSafeUiKey(key) || Object.hasOwn(next, key)) continue;
      if (touched !== undefined && !touched.has(key)) continue;
      const prevVal = saved[key];
      if (!isValidUiPrimitive(prevVal)) continue;
      next[key] = typeof prevVal === "number" && prevVal === 0 ? 0 : prevVal;
      nextTouched.add(key);
    }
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
  load(key: string | null, doc: ReconcileUiBlockDoc, options?: ReconcileUiBlockStateOptions): Readonly<UiStateRecord>;
  loadSnapshot(
    key: string | null,
    doc: ReconcileUiBlockDoc,
    options?: ReconcileUiBlockStateOptions,
  ): UiBlockStateSnapshot;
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

  const loadSnapshot = (
    key: string | null,
    doc: ReconcileUiBlockDoc,
    options?: ReconcileUiBlockStateOptions,
  ): UiBlockStateSnapshot => {
    const entry = getEntry(key);
    const snap = reconcileUiBlockStateSnapshot(entry?.state, doc, entry?.touched, options);
    // M4: never prune or mutate shared state cache when reconciling against a partial preview document.
    if (!options?.preserveUnknownTouched && entry !== undefined && isValidStateStoreKey(key)) {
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
    load(key, doc, options) {
      return loadSnapshot(key, doc, options).state;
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

export function loadUiBlockState(
  key: string | null,
  doc: ReconcileUiBlockDoc,
  options?: ReconcileUiBlockStateOptions,
): Readonly<UiStateRecord> {
  return defaultUiBlockStateStore.load(key, doc, options);
}

export function loadUiBlockStateSnapshot(
  key: string | null,
  doc: ReconcileUiBlockDoc,
  options?: ReconcileUiBlockStateOptions,
): UiBlockStateSnapshot {
  return defaultUiBlockStateStore.loadSnapshot(key, doc, options);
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
 * O(1) visibility reader backed by `@suco/shared` `evaluateUiSnapshotCondition(..., "visible")` (M1 + MF-2):
 * - Unconditional nodes return `true`.
 * - `{ expr }` conditions returning `null` (eval error / failed computed dep / budget exhaustion) or missing,
 *   and `{ stateKey, equals }` conditions targeting a failed computed key, fail closed to `false`.
 */
export function evaluateUiVisible(
  condition: UiBlockCondition | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "conditions"> &
    Partial<Pick<UiDocumentRenderSnapshot, "failedComputed">>,
): boolean {
  return evaluateUiSnapshotCondition(condition, snapshot, "visible");
}

/**
 * O(1) button `disabledWhen` reader backed by `@suco/shared` `evaluateUiSnapshotCondition(..., "disabled")` (M1):
 * - Unconditional buttons return `false` (enabled).
 * - `{ expr }` conditions returning `null` (eval error / failed computed dep / budget exhaustion) or missing,
 *   and `{ stateKey, equals }` conditions targeting a failed computed key, fail closed to `true` (disabled).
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

/** Clamps a chart height into comfortable inline-message bounds. */
export function resolveChartHeight(height: number | undefined): number {
  if (height === undefined || !Number.isFinite(height)) return UI_CHART_DEFAULT_HEIGHT;
  return Math.round(Math.min(UI_CHART_MAX_HEIGHT, Math.max(UI_CHART_MIN_HEIGHT, height)));
}

/**
 * Resolves a chart series color from an explicit CSS color (`#hex`, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `transparent`),
 * a known theme token name (`chart-1`..`chart-6`, `primary`, `success`, …), or falls back safely to the chart palette slot.
 * Normalizes concrete CSS colors to `#rrggbb` / `#rrggbbaa` via `cssColorToHex` while preserving alpha (S5).
 */
export function resolveChartSeriesColor(
  color: string | undefined,
  seriesIndex: number,
  palette: readonly string[],
  semanticColors?: Readonly<Record<string, string>>,
  resolveToken?: UiTokenColorResolver,
): string {
  const fallback = palette.length > 0 ? palette[Math.abs(seriesIndex) % palette.length]! : "#e76b35";
  if (!color) return fallback;
  const trimmed = color.trim();
  if (semanticColors && SEMANTIC_CHART_COLOR_KEYS.has(trimmed) && Object.hasOwn(semanticColors, trimmed)) {
    const resolved = semanticColors[trimmed];
    if (resolved) return cssColorToHex(resolved) ?? resolved;
  }
  if (isUiColorToken(trimmed) && resolveToken) {
    const resolved = sanitizeResolvedTokenColor(resolveToken(trimmed));
    if (resolved) return cssColorToHex(resolved) ?? resolved;
  }
  const hex = cssColorToHex(trimmed);
  if (hex !== null) return hex;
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
  chart: Pick<UiTabularChartNode, "kind" | "series"> | UiChartNode,
  rows: readonly Readonly<Record<string, string | number>>[],
): SinglePointPlotSpec | null {
  if ((chart.kind !== "line" && chart.kind !== "area") || !("series" in chart)) return null;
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

function byteToHex(value: number): string {
  return Math.round(Math.min(255, Math.max(0, value)))
    .toString(16)
    .padStart(2, "0");
}

function parseRgbChannelByte(token: string): number | null {
  if (token.endsWith("%")) {
    const n = Number(token.slice(0, -1));
    return Number.isFinite(n) ? Math.min(255, Math.max(0, (n / 100) * 255)) : null;
  }
  const n = Number(token);
  return Number.isFinite(n) ? Math.min(255, Math.max(0, n)) : null;
}

function parseCssAlphaUnit(token: string): number | null {
  if (token.endsWith("%")) {
    const n = Number(token.slice(0, -1));
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n / 100)) : null;
  }
  const n = Number(token);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
}

function parseCssHueDegrees(token: string): number | null {
  const lower = token.toLowerCase();
  let deg: number;
  if (lower.endsWith("turn")) {
    deg = Number(lower.slice(0, -4)) * 360;
  } else if (lower.endsWith("grad")) {
    deg = Number(lower.slice(0, -4)) * 0.9;
  } else if (lower.endsWith("rad")) {
    deg = (Number(lower.slice(0, -3)) * 180) / Math.PI;
  } else if (lower.endsWith("deg")) {
    deg = Number(lower.slice(0, -3));
  } else {
    deg = Number(lower);
  }
  if (!Number.isFinite(deg)) return null;
  return ((deg % 360) + 360) % 360;
}

function parseCssColorArgs(body: string): { readonly parts: readonly string[]; readonly alpha?: string } | null {
  if (body.includes(",")) {
    if (body.includes("/")) return null;
    const rawParts = body.split(",").map((p) => p.trim());
    if (rawParts.length === 3) return { parts: rawParts };
    if (rawParts.length === 4) return { parts: rawParts.slice(0, 3), alpha: rawParts[3]! };
    return null;
  }
  const slashParts = body.split("/");
  if (slashParts.length > 2) return null;
  const parts = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 3) return null;
  if (slashParts.length === 2) {
    const alpha = slashParts[1]!.trim();
    return alpha !== "" ? { parts, alpha } : null;
  }
  return { parts };
}

/**
 * Converts any validated concrete CSS color (`#hex`, `transparent`, `rgb()`, `rgba()`, `hsl()`, `hsla()`)
 * into canonical lowercase `#rrggbb` (when opaque / no alpha) or `#rrggbbaa` (preserving original alpha, S5).
 * Returns `null` for design token keys, gradients, or invalid strings.
 */
export function cssColorToHex(raw: string): string | null {
  const normalized = normalizeUiColorValue(raw);
  if (normalized === null || isUiColorToken(normalized)) return null;
  if (normalized === "transparent") return "#00000000";

  if (HEX_COLOR_RE.test(normalized)) {
    const digits = normalized.slice(1).toLowerCase();
    if (digits.length === 3) {
      return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
    }
    if (digits.length === 4) {
      return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}${digits[3]}${digits[3]}`;
    }
    return `#${digits}`;
  }

  const fnMatch = /^(rgba?|hsla?)\(([^()]+)\)$/.exec(normalized);
  if (!fnMatch) return null;
  const fn = fnMatch[1]!;
  const parsed = parseCssColorArgs(fnMatch[2]!.trim());
  if (!parsed) return null;

  let alpha: number | undefined;
  if (parsed.alpha !== undefined) {
    const a = parseCssAlphaUnit(parsed.alpha);
    if (a === null) return null;
    alpha = a;
  }

  let r: number;
  let g: number;
  let b: number;

  if (fn === "rgb" || fn === "rgba") {
    const c0 = parseRgbChannelByte(parsed.parts[0]!);
    const c1 = parseRgbChannelByte(parsed.parts[1]!);
    const c2 = parseRgbChannelByte(parsed.parts[2]!);
    if (c0 === null || c1 === null || c2 === null) return null;
    r = c0;
    g = c1;
    b = c2;
  } else {
    const h = parseCssHueDegrees(parsed.parts[0]!);
    const sRaw = parsed.parts[1]!;
    const lRaw = parsed.parts[2]!;
    if (h === null || !sRaw.endsWith("%") || !lRaw.endsWith("%")) return null;
    const s = Math.min(1, Math.max(0, Number(sRaw.slice(0, -1)) / 100));
    const l = Math.min(1, Math.max(0, Number(lRaw.slice(0, -1)) / 100));
    if (!Number.isFinite(s) || !Number.isFinite(l)) return null;

    const c = (1 - Math.abs(2 * l - 1)) * s;
    const hp = h / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (hp < 1) {
      r1 = c;
      g1 = x;
    } else if (hp < 2) {
      r1 = x;
      g1 = c;
    } else if (hp < 3) {
      g1 = c;
      b1 = x;
    } else if (hp < 4) {
      g1 = x;
      b1 = c;
    } else if (hp < 5) {
      r1 = x;
      b1 = c;
    } else {
      r1 = c;
      b1 = x;
    }
    const m = l - c / 2;
    r = (r1 + m) * 255;
    g = (g1 + m) * 255;
    b = (b1 + m) * 255;
  }

  const rgbHex = `#${byteToHex(r)}${byteToHex(g)}${byteToHex(b)}`;
  if (alpha !== undefined) {
    const aa = Math.round(alpha * 255);
    if (aa < 255) return `${rgbHex}${aa.toString(16).padStart(2, "0")}`;
  }
  return rgbHex;
}

/**
 * Converts a CSS color (`#hex`, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `transparent`) into an 8-digit `#rrggbbaa`
 * color whose alpha is the product of the color's existing alpha and `alpha` (`0..1`) (S5: multiplicative semantics).
 */
export function hexWithAlpha(color: string, alpha: number): string {
  const factor = Math.min(1, Math.max(0, Number.isFinite(alpha) ? alpha : 1));
  const trimmed = color.trim();
  const hex = cssColorToHex(trimmed);
  if (hex === null) return trimmed;
  const raw = hex.slice(1);
  const rgb = raw.slice(0, 6);
  const baseAlpha = raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1;
  const aa = Math.round(baseAlpha * factor * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${rgb}${aa}`;
}

/** Formats a compiled table cell value for display. */
export function formatUiTableCell(cell: UiTableCell): string {
  if (cell === null) return "—";
  if (typeof cell === "boolean") return cell ? "true" : "false";
  if (typeof cell === "number") return Number.isFinite(cell) ? String(cell) : "—";
  return cell;
}

// ---------- Stage 2.2: L2 controlled style resolution (zero NSH dependency) ----------

export type UiTokenColorResolver = (tokenKey: string) => string | undefined;

export interface ResolvedUiViewStyle {
  backgroundColor?: string;
  backgroundImage?: string;
  borderColor?: string;
  borderWidth?: number;
  borderRadius?: number;
  padding?: number;
  opacity?: number;
  width?: number;
  height?: number;
  minHeight?: number;
  alignItems?: "flex-start" | "center" | "flex-end" | "stretch";
  justifyContent?: "flex-start" | "center" | "flex-end" | "space-between";
}

export interface ResolvedUiTextStyle {
  color?: string;
}

export interface ResolvedUiStyleProps {
  readonly view: ResolvedUiViewStyle;
  readonly text: ResolvedUiTextStyle;
  readonly hasViewStyle: boolean;
  readonly hasTextStyle: boolean;
}

const STYLE_RADIUS_PX: Record<NonNullable<UiStyleOverride["radius"]>, number> = {
  none: 0,
  sm: 4,
  md: 6,
  lg: 8,
  xl: 12,
  full: 9999,
};

const STYLE_PADDING_PX: Record<NonNullable<UiStyleOverride["padding"]>, number> = {
  none: 0,
  sm: 8,
  md: 12,
  lg: 16,
};

const STYLE_ALIGN_MAP: Record<NonNullable<UiStyleOverride["align"]>, NonNullable<ResolvedUiViewStyle["alignItems"]>> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  stretch: "stretch",
};

const STYLE_JUSTIFY_MAP: Record<
  NonNullable<UiStyleOverride["justify"]>,
  NonNullable<ResolvedUiViewStyle["justifyContent"]>
> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  between: "space-between",
};

const GRADIENT_DIR_OR_ANGLE_RE =
  /^(?:0|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|turn|rad|grad)|to\s+(?:top|bottom|left|right|(?:top|bottom)\s+(?:left|right)|(?:left|right)\s+(?:top|bottom)))$/i;
const GRADIENT_STOP_PCT_SUFFIX_RE = /^(.*?)\s+((?:\d+(?:\.\d+)?|\.\d+)%)$/;
const UNSAFE_CSS_VALUE_RE = /[;"'{}<>]|\burl\s*\(/i;

function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizeResolvedTokenColor(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 96 || hasAsciiControl(trimmed) || UNSAFE_CSS_VALUE_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function splitTopLevelGradientArgs(body: string): string[] | null {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    if (ch === 0x28 /* ( */) {
      depth += 1;
      if (depth > 1) return null;
    } else if (ch === 0x29 /* ) */) {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === 0x2c /* , */ && depth === 0) {
      out.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) return null;
  out.push(body.slice(start).trim());
  return out;
}

/** True when a resolved color string is a CSS `linear-gradient(...)` expression. */
export function isLinearGradientColor(value: string | undefined): value is string {
  return typeof value === "string" && /^linear-gradient\(/i.test(value.trim());
}

/** True when `color` is a 3/4/6/8-digit CSS hex string. */
export function isHexColor(color: string | undefined): color is string {
  return typeof color === "string" && HEX_COLOR_RE.test(color.trim());
}

/**
 * Resolves a compiled `UiColorSpec` (static string, `{{...}}` template, or `{ expr, ast }`) into a concrete CSS color
 * or `linear-gradient(...)` string for the client, substituting whitelisted Suco theme token keys (including tokens
 * inside `linear-gradient(...)` stops) through `resolveToken`. Returns `undefined` for any invalid or unresolvable value.
 */
export function resolveUiColorForClient(
  spec: UiColorSpec | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "templates" | "exprValues">,
  resolveToken: UiTokenColorResolver,
  allowGradient = false,
): string | undefined {
  const resolved = resolveUiColorSpec(spec, snapshot, { allowGradient });
  if (resolved === undefined) return undefined;

  if (isUiColorToken(resolved)) {
    return sanitizeResolvedTokenColor(resolveToken(resolved));
  }

  if (allowGradient && isLinearGradientColor(resolved)) {
    const match = /^linear-gradient\((.*)\)$/i.exec(resolved);
    if (!match) return undefined;
    const rawArgs = splitTopLevelGradientArgs(match[1]!.trim());
    if (!rawArgs || rawArgs.length < 2) return undefined;

    const hasDir = GRADIENT_DIR_OR_ANGLE_RE.test(rawArgs[0]!);
    const dirPart = hasDir ? rawArgs[0]! : null;
    const rawStops = hasDir ? rawArgs.slice(1) : rawArgs;
    if (rawStops.length < 2 || rawStops.length > UI_STYLE_MAX_GRADIENT_STOPS) return undefined;

    const resolvedStops: string[] = [];
    for (const stop of rawStops) {
      const pctMatch = GRADIENT_STOP_PCT_SUFFIX_RE.exec(stop);
      const colorPart = (pctMatch ? pctMatch[1]! : stop).trim();
      const pctPart = pctMatch ? pctMatch[2]! : null;

      let finalColor = colorPart;
      if (isUiColorToken(colorPart)) {
        const mapped = sanitizeResolvedTokenColor(resolveToken(colorPart));
        if (!mapped) return undefined;
        finalColor = mapped;
      }
      resolvedStops.push(pctPart ? `${finalColor} ${pctPart}` : finalColor);
    }

    const args = dirPart ? [dirPart, ...resolvedStops] : resolvedStops;
    return `linear-gradient(${args.join(", ")})`;
  }

  return resolved;
}

const EMPTY_STYLE_PROPS: ResolvedUiStyleProps = {
  view: {},
  text: {},
  hasViewStyle: false,
  hasTextStyle: false,
};

/**
 * Pure L2 style resolver mapping a compiled `UiStyleOverride` into strictly whitelisted NSH-compatible view/text
 * style props. Gradients map exclusively to `backgroundImage`; solid colors map to `backgroundColor`/`color`/`borderColor`;
 * any invalid, out-of-range, or unrecognized property is silently ignored and never passed through.
 */
export function resolveUiStyleProps(
  style: UiStyleOverride | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "templates" | "exprValues">,
  resolveToken: UiTokenColorResolver,
): ResolvedUiStyleProps {
  if (!style || typeof style !== "object") return EMPTY_STYLE_PROPS;

  const view: ResolvedUiViewStyle = {};
  const text: ResolvedUiTextStyle = {};
  let hasViewStyle = false;
  let hasTextStyle = false;

  if (style.background !== undefined) {
    const bg = resolveUiColorForClient(style.background, snapshot, resolveToken, true);
    if (bg !== undefined) {
      if (isLinearGradientColor(bg)) {
        view.backgroundImage = bg;
      } else {
        view.backgroundColor = bg;
      }
      hasViewStyle = true;
    }
  }

  if (style.color !== undefined) {
    const fg = resolveUiColorForClient(style.color, snapshot, resolveToken, false);
    if (fg !== undefined) {
      text.color = fg;
      hasTextStyle = true;
    }
  }

  if (style.borderColor !== undefined) {
    const bc = resolveUiColorForClient(style.borderColor, snapshot, resolveToken, false);
    if (bc !== undefined) {
      view.borderColor = bc;
      hasViewStyle = true;
    }
  }

  if (style.borderWidth === 0 || style.borderWidth === 1 || style.borderWidth === 2) {
    view.borderWidth = style.borderWidth;
    hasViewStyle = true;
  }

  if (typeof style.radius === "string" && Object.hasOwn(STYLE_RADIUS_PX, style.radius)) {
    view.borderRadius = STYLE_RADIUS_PX[style.radius];
    hasViewStyle = true;
  }

  if (typeof style.padding === "string" && Object.hasOwn(STYLE_PADDING_PX, style.padding)) {
    view.padding = STYLE_PADDING_PX[style.padding];
    hasViewStyle = true;
  }

  if (typeof style.opacity === "number" && Number.isFinite(style.opacity) && style.opacity >= 0 && style.opacity <= 1) {
    view.opacity = style.opacity === 0 ? 0 : style.opacity;
    hasViewStyle = true;
  }

  if (
    typeof style.width === "number" &&
    Number.isFinite(style.width) &&
    style.width >= 1 &&
    style.width <= UI_STYLE_MAX_WIDTH
  ) {
    view.width = style.width;
    hasViewStyle = true;
  }

  if (
    typeof style.height === "number" &&
    Number.isFinite(style.height) &&
    style.height >= 1 &&
    style.height <= UI_STYLE_MAX_HEIGHT
  ) {
    view.height = style.height;
    hasViewStyle = true;
  }

  if (
    typeof style.minHeight === "number" &&
    Number.isFinite(style.minHeight) &&
    style.minHeight >= 1 &&
    style.minHeight <= UI_STYLE_MAX_MIN_HEIGHT
  ) {
    view.minHeight = style.minHeight;
    hasViewStyle = true;
  }

  if (typeof style.align === "string" && Object.hasOwn(STYLE_ALIGN_MAP, style.align)) {
    view.alignItems = STYLE_ALIGN_MAP[style.align];
    hasViewStyle = true;
  }

  if (typeof style.justify === "string" && Object.hasOwn(STYLE_JUSTIFY_MAP, style.justify)) {
    view.justifyContent = STYLE_JUSTIFY_MAP[style.justify];
    hasViewStyle = true;
  }

  return hasViewStyle || hasTextStyle ? { view, text, hasViewStyle, hasTextStyle } : EMPTY_STYLE_PROPS;
}

// ---------- Stage 2.2: Progress, fileRef, and extended chart helpers (pure, zero Intl) ----------

/** Resolves a `progress` node's dynamic `value / max` into an overflow-safe clamped `0..100` percentage (M5/S6). */
export function resolveProgressPercent(
  valueSpec: UiNumericSpec,
  max: number,
  snapshot: Pick<UiDocumentRenderSnapshot, "exprValues">,
): number {
  const val = resolveUiNumericValue(valueSpec, snapshot);
  if (val === undefined) return 0;
  return computeUiPercent(val, max);
}

export interface ArcGaugeMetrics {
  readonly ratio: number;
  readonly endAngle: number;
  readonly percent: number;
  readonly defaultLabel: string;
}

/** Computes overflow-safe clamped `[0, 1]` ratio, radians end angle (`[0, 2π]`), and default percent label (M5/S6). */
export function resolveArcGaugeMetrics(value: number, max: number): ArcGaugeMetrics {
  const pct = computeUiPercent(value, max);
  const ratio = pct / 100;
  const safeRatio = ratio === 0 ? 0 : ratio;
  return {
    ratio: safeRatio,
    endAngle: safeRatio * Math.PI * 2,
    percent: Math.round(pct),
    defaultLabel: formatUiDefaultPercent(value, max),
  };
}

function trimFixed1(n: number): string {
  return String(Number(n.toFixed(1)));
}

/** Zero-`Intl` compact numeric formatter for Treemap / Sankey value labels (QuickJS-safe). */
export function formatCompactChartNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const v = value === 0 ? 0 : value;
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${trimFixed1(v / 1e9)}B`;
  if (abs >= 1e6) return `${trimFixed1(v / 1e6)}M`;
  if (abs >= 1e4) return `${trimFixed1(v / 1e3)}k`;
  return String(Number(v.toPrecision(10)));
}

export interface SankeyPlotNodeDatum {
  readonly id: string;
  readonly displayLabel: string;
  readonly color?: string;
  readonly inflow: number;
  readonly outflow: number;
  readonly throughput: number;
}

export interface SankeyPlotLinkDatum {
  readonly source: number;
  readonly target: number;
  readonly value: number;
}

export interface SankeyPlotData {
  readonly nodes: SankeyPlotNodeDatum[];
  readonly links: SankeyPlotLinkDatum[];
}

export interface SankeyLayoutParams {
  readonly plotable: boolean;
  readonly maxColNodes: number;
  readonly height: number;
  readonly nodePadding: number;
  /** Minimum remaining vertical space for nodes/flows in any column (`height - (colNodes - 1) * nodePadding`). */
  readonly availableNodeHeight: number;
  /** Worst-case vertical flow scale (`availableNodeHeight / colTotalValue`), strictly `> 0` when `plotable`. */
  readonly ky: number;
}

const SANKEY_PALETTE_FILL_CLASS = [
  "fill-chart-1",
  "fill-chart-2",
  "fill-chart-3",
  "fill-chart-4",
  "fill-chart-5",
  "fill-chart-6",
] as const;

const SANKEY_TOKEN_FILL_CLASS: Readonly<Record<string, string>> = {
  "chart-1": "fill-chart-1",
  "chart-2": "fill-chart-2",
  "chart-3": "fill-chart-3",
  "chart-4": "fill-chart-4",
  "chart-5": "fill-chart-5",
  "chart-6": "fill-chart-6",
  primary: "fill-primary",
  secondary: "fill-secondary-foreground",
  accent: "fill-accent-foreground",
  action: "fill-action",
  success: "fill-success",
  warning: "fill-warning",
  destructive: "fill-destructive",
  caution: "fill-caution",
  link: "fill-link",
  file: "fill-file",
  "muted-foreground": "fill-muted-foreground",
  foreground: "fill-foreground",
};

/**
 * Resolves a Sankey node's Tailwind `fill-*` class from a theme token key or any valid CSS color
 * (`#hex`, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `transparent` -> normalized `fill-[#rrggbb(aa)]`, S5).
 */
export function resolveSankeyNodeFillClass(color: string | undefined, index: number): string {
  const fallback = SANKEY_PALETTE_FILL_CLASS[Math.abs(index) % SANKEY_PALETTE_FILL_CLASS.length]!;
  if (!color) return fallback;
  const trimmed = color.trim();
  if (Object.hasOwn(SANKEY_TOKEN_FILL_CLASS, trimmed)) return SANKEY_TOKEN_FILL_CLASS[trimmed]!;
  if (isUiColorToken(trimmed)) return `fill-${trimmed}`;
  const hex = cssColorToHex(trimmed);
  if (hex !== null) return `fill-[${hex}]`;
  return fallback;
}

function computeSankeyColumnStats(
  layers: readonly number[],
  throughputs: Float64Array,
): { readonly maxColNodes: number; readonly columns: { count: number; totalValue: number }[] } {
  const byCol = new Map<number, { count: number; totalValue: number }>();
  let maxColNodes = 0;
  for (let i = 0; i < layers.length; i++) {
    const col = layers[i]!;
    let entry = byCol.get(col);
    if (!entry) {
      entry = { count: 0, totalValue: 0 };
      byCol.set(col, entry);
    }
    entry.count += 1;
    entry.totalValue += throughputs[i] ?? 0;
    if (entry.count > maxColNodes) maxColNodes = entry.count;
  }
  return { maxColNodes, columns: [...byCol.values()] };
}

function evaluateSankeyScale(
  height: number,
  nodePadding: number,
  columnSets: readonly (readonly { count: number; totalValue: number }[])[],
): { readonly minAvailable: number; readonly minKy: number } {
  let minAvailable = Number.POSITIVE_INFINITY;
  let minKy = Number.POSITIVE_INFINITY;
  for (const cols of columnSets) {
    for (const col of cols) {
      const avail = height - Math.max(0, col.count - 1) * nodePadding;
      if (avail < minAvailable) minAvailable = avail;
      if (col.totalValue > 0) {
        const colKy = avail / col.totalValue;
        if (colKy < minKy) minKy = colKy;
      }
    }
  }
  return {
    minAvailable: Number.isFinite(minAvailable) ? minAvailable : 0,
    minKy: Number.isFinite(minKy) ? minKy : 0,
  };
}

/**
 * Computes DAG column counts (under both longest-path and `nodeAlign: "justify"` layering) and dynamically
 * chooses `height` (`<= 480pt`) and `nodePadding` (`1..10pt`) so NSH `<Sankey>` always keeps `ky > 0` (M4).
 * Returns `{ plotable: false }` if even `480pt` height with `nodePadding = 1` cannot keep `ky > 0`.
 */
export function resolveSankeyLayoutParams(
  chart: Pick<UiSankeyChartNode, "nodes" | "links" | "height">,
): SankeyLayoutParams {
  const baseHeight = resolveChartHeight(chart.height);
  const n = chart.nodes.length;
  if (n < 2 || chart.links.length === 0) {
    return { plotable: false, maxColNodes: n, height: baseHeight, nodePadding: 10, availableNodeHeight: 0, ky: 0 };
  }

  const indexById = new Map<string, number>();
  for (let i = 0; i < n; i++) indexById.set(chart.nodes[i]!.id, i);

  const adj: number[][] = Array.from({ length: n }, () => []);
  const inDegree = new Int32Array(n);
  const inflows = new Float64Array(n);
  const outflows = new Float64Array(n);
  let validLinkCount = 0;

  for (const link of chart.links) {
    const src = indexById.get(link.source);
    const tgt = indexById.get(link.target);
    if (src === undefined || tgt === undefined || src === tgt) continue;
    if (!Number.isFinite(link.value) || link.value <= 0) continue;
    adj[src]!.push(tgt);
    inDegree[tgt] = (inDegree[tgt] ?? 0) + 1;
    outflows[src] = (outflows[src] ?? 0) + link.value;
    inflows[tgt] = (inflows[tgt] ?? 0) + link.value;
    validLinkCount += 1;
  }

  if (validLinkCount === 0) {
    return { plotable: false, maxColNodes: n, height: baseHeight, nodePadding: 10, availableNodeHeight: 0, ky: 0 };
  }

  const queue: number[] = [];
  for (let i = 0; i < n; i++) {
    if (inDegree[i] === 0) queue.push(i);
  }
  const layer = Array.from<number>({ length: n }).fill(0);
  let visited = 0;
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    visited += 1;
    const nextLayer = layer[u]! + 1;
    for (const v of adj[u]!) {
      if (nextLayer > layer[v]!) layer[v] = nextLayer;
      inDegree[v] = (inDegree[v] ?? 1) - 1;
      if (inDegree[v] === 0) queue.push(v);
    }
  }

  if (visited !== n) {
    return { plotable: false, maxColNodes: n, height: baseHeight, nodePadding: 10, availableNodeHeight: 0, ky: 0 };
  }

  let maxLayer = 0;
  for (let i = 0; i < n; i++) {
    if (layer[i]! > maxLayer) maxLayer = layer[i]!;
  }
  const justifiedLayer = layer.map((l, i) => (adj[i]!.length === 0 ? maxLayer : l));

  const throughputs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    throughputs[i] = Math.max(inflows[i] ?? 0, outflows[i] ?? 0);
  }

  const naturalStats = computeSankeyColumnStats(layer, throughputs);
  const justifiedStats = computeSankeyColumnStats(justifiedLayer, throughputs);
  const maxColNodes = Math.max(naturalStats.maxColNodes, justifiedStats.maxColNodes);
  const columnSets = [naturalStats.columns, justifiedStats.columns] as const;

  const hasExplicitHeight = chart.height !== undefined && Number.isFinite(chart.height);
  let height = baseHeight;
  if (!hasExplicitHeight && maxColNodes > 1) {
    // Auto-raise default height within `UI_CHART_MAX_HEIGHT` when a column is dense so nodes stay legible.
    const comfortableHeight = Math.ceil((maxColNodes * 8) / 0.6);
    height = Math.min(UI_CHART_MAX_HEIGHT, Math.max(height, comfortableHeight));
  }

  let nodePadding =
    maxColNodes <= 1 ? 10 : Math.max(1, Math.min(10, Math.floor((height * 0.4) / Math.max(1, maxColNodes - 1))));

  let scale = evaluateSankeyScale(height, nodePadding, columnSets);
  if (scale.minAvailable <= 0 || scale.minKy <= 0) {
    height = UI_CHART_MAX_HEIGHT;
    nodePadding = 1;
    scale = evaluateSankeyScale(height, nodePadding, columnSets);
    if (scale.minAvailable <= 0 || scale.minKy <= 0) {
      return {
        plotable: false,
        maxColNodes,
        height: UI_CHART_MAX_HEIGHT,
        nodePadding: 1,
        availableNodeHeight: Math.max(0, scale.minAvailable),
        ky: 0,
      };
    }
  }

  return {
    plotable: true,
    maxColNodes,
    height,
    nodePadding,
    availableNodeHeight: scale.minAvailable,
    ky: scale.minKy,
  };
}

/** Converts string-ID `UiSankeyChartNode` nodes & links into 0-based numeric indices for NSH `<Sankey>`. */
export function buildSankeyPlotData(
  chart: Pick<UiSankeyChartNode, "nodes" | "links">,
  formatLabel: (raw: string) => string,
): SankeyPlotData {
  const indexById = new Map<string, number>();
  const inflows = new Float64Array(chart.nodes.length);
  const outflows = new Float64Array(chart.nodes.length);

  for (let i = 0; i < chart.nodes.length; i++) {
    indexById.set(chart.nodes[i]!.id, i);
  }

  const links: SankeyPlotLinkDatum[] = [];
  for (const link of chart.links) {
    const source = indexById.get(link.source);
    const target = indexById.get(link.target);
    if (source === undefined || target === undefined || source === target) continue;
    if (!Number.isFinite(link.value) || link.value <= 0) continue;
    links.push({ source, target, value: link.value });
    outflows[source] = (outflows[source] ?? 0) + link.value;
    inflows[target] = (inflows[target] ?? 0) + link.value;
  }

  const nodes: SankeyPlotNodeDatum[] = chart.nodes.map((node, i) => {
    const inflow = inflows[i] ?? 0;
    const outflow = outflows[i] ?? 0;
    const normalizedColor = node.color !== undefined ? (normalizeUiColorValue(node.color) ?? undefined) : undefined;
    return {
      id: node.id,
      displayLabel: formatLabel(node.label),
      ...(normalizedColor !== undefined ? { color: normalizedColor } : {}),
      inflow,
      outflow,
      throughput: Math.max(inflow, outflow),
    };
  });

  return { nodes, links };
}

export interface TreemapPlotDatum {
  readonly id: string;
  readonly displayLabel: string;
  readonly parent: string;
  readonly parentLabel?: string;
  readonly value: number;
  readonly isGroup: boolean;
}

export interface TreemapPlotSpec {
  readonly data: TreemapPlotDatum[];
  readonly domain: string[];
  readonly range: string[];
  readonly hasGroups: boolean;
}

/**
 * Prepares hierarchical `UiTreemapChartNode` data and a deterministic ordinal `colorScale` for NSH `<Treemap>`:
 * explicit `item.color` wins (normalized to hex via `cssColorToHex`, S5); otherwise leaves inherit their top-level
 * group's palette color (or slot index when flat).
 */
export function buildTreemapPlotSpec(
  items: UiTreemapChartNode["items"],
  formatLabel: (raw: string) => string,
  palette: readonly string[],
  resolveToken: UiTokenColorResolver,
): TreemapPlotSpec {
  const safePalette = palette.length > 0 ? palette : ["#e76b35"];
  const byId = new Map<string, UiTreemapChartNode["items"][number]>();
  const labelById = new Map<string, string>();
  const groupIds = new Set<string>();

  for (const item of items) {
    byId.set(item.id, item);
    labelById.set(item.id, formatLabel(item.label));
    if (item.parent !== undefined) groupIds.add(item.parent);
  }

  const rootGroupIndex = new Map<string, number>();
  const findRootId = (id: string): string => {
    let cur = id;
    const seen = new Set<string>();
    while (!seen.has(cur)) {
      seen.add(cur);
      const p = byId.get(cur)?.parent;
      if (p === undefined || !byId.has(p)) return cur;
      cur = p;
    }
    return cur;
  };

  const resolveItemColor = (rawColor: string | undefined): string | undefined => {
    if (!rawColor) return undefined;
    const trimmed = rawColor.trim();
    if (isUiColorToken(trimmed)) {
      const tokenColor = sanitizeResolvedTokenColor(resolveToken(trimmed));
      return tokenColor ? (cssColorToHex(tokenColor) ?? tokenColor) : undefined;
    }
    return cssColorToHex(trimmed) ?? undefined;
  };

  const domain: string[] = [];
  const range: string[] = [];
  const data: TreemapPlotDatum[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const rootId = findRootId(item.id);
    let slot = rootGroupIndex.get(rootId);
    if (slot === undefined) {
      slot = rootGroupIndex.size;
      rootGroupIndex.set(rootId, slot);
    }
    const rootItem = byId.get(rootId);
    const color =
      resolveItemColor(item.color) ?? resolveItemColor(rootItem?.color) ?? safePalette[slot % safePalette.length]!;
    domain.push(item.id);
    range.push(color);
    data.push({
      id: item.id,
      displayLabel: labelById.get(item.id) ?? item.label,
      parent: item.parent ?? "",
      ...(item.parent !== undefined ? { parentLabel: labelById.get(item.parent) } : {}),
      value: item.value ?? 0,
      isGroup: groupIds.has(item.id),
    });
  }

  return { data, domain, range, hasGroups: groupIds.size > 0 };
}

export interface RadarSpokeLabel {
  readonly index: number;
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly align: "left" | "center" | "right";
}

export interface RadarMetrics {
  readonly domainMax: number;
  readonly rings: readonly number[];
}

/** Computes a safe `[0, domainMax]` scale and 4 evenly spaced concentric polygon rings for NSH `<RadialGrid>`. */
export function computeRadarMetrics(
  series: UiTabularChartNode["series"],
  rows: readonly Readonly<Record<string, string | number>>[],
): RadarMetrics {
  let maxVal = 0;
  for (const row of rows) {
    for (const s of series) {
      if (!Object.hasOwn(row, s.key)) continue;
      const val = row[s.key];
      if (typeof val === "number" && Number.isFinite(val) && val > maxVal) {
        maxVal = val;
      }
    }
  }
  const safeMax = maxVal > 0 && Number.isFinite(maxVal) ? maxVal : 1;
  return {
    domainMax: safeMax,
    rings: [safeMax * 0.25, safeMax * 0.5, safeMax * 0.75, safeMax],
  };
}

/** Computes perimeter label coordinates matching NSH `<RadialLine>` angles (radians clockwise from 12 o'clock). */
export function computeRadarSpokeLabels(
  labels: readonly string[],
  centerX: number,
  centerY: number,
  radius: number,
): RadarSpokeLabel[] {
  const n = labels.length;
  if (n === 0 || !Number.isFinite(radius) || radius <= 0) return [];
  const out: RadarSpokeLabel[] = [];
  for (let i = 0; i < n; i++) {
    const angle = (i / n) * Math.PI * 2;
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    const x = centerX + radius * sin;
    const y = centerY - radius * cos;
    const align: RadarSpokeLabel["align"] = Math.abs(sin) < 0.2 ? "center" : sin > 0 ? "left" : "right";
    out.push({
      index: i,
      text: labels[i]!,
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      align,
    });
  }
  return out;
}

export interface FormattedFileRefDisplay {
  readonly title: string;
  readonly lineSuffix: string;
  readonly subPath?: string;
}

/** Formats display text and optional `:line` / `:line-endLine` location suffix for a `fileRef` chip. */
export function formatFileRefDisplay(
  path: string,
  formattedLabel?: string,
  line?: number,
  endLine?: number,
): FormattedFileRefDisplay {
  const cleanPath = path.trim();
  const hasLine = typeof line === "number" && Number.isInteger(line) && line >= 1;
  const hasEnd = hasLine && typeof endLine === "number" && Number.isInteger(endLine) && endLine > line;
  const lineSuffix = hasLine ? (hasEnd ? `:${line}-${endLine}` : `:${line}`) : "";

  const label = formattedLabel?.trim();
  if (label && label !== "") {
    const alreadyHasSuffix = lineSuffix !== "" && label.endsWith(lineSuffix);
    return {
      title: label,
      lineSuffix: alreadyHasSuffix ? "" : lineSuffix,
      ...(label !== cleanPath ? { subPath: cleanPath } : {}),
    };
  }
  return {
    title: cleanPath,
    lineSuffix,
  };
}

// ---------- Stage 2.2: Flowchart canvas geometry & safety clamping (pure functions) ----------

export const FLOWCHART_DEFAULT_ARROW_SIZE = 8;
export const FLOWCHART_CHEVRON_SIZE = 6;

function clampFinite(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  const clamped = Math.min(hi, Math.max(lo, value));
  return clamped === 0 ? 0 : clamped;
}

/** Clamps flowchart canvas dimensions strictly inside `[1, 1120] × [1, 760]`. */
export function clampFlowchartCanvasSize(
  width: number,
  height: number,
): { readonly width: number; readonly height: number } {
  const w = Number.isFinite(width) && width > 0 ? Math.ceil(width) : 120;
  const h = Number.isFinite(height) && height > 0 ? Math.ceil(height) : 80;
  return {
    width: Math.min(UI_FLOWCHART_MAX_CANVAS_WIDTH, Math.max(1, w)),
    height: Math.min(UI_FLOWCHART_MAX_CANVAS_HEIGHT, Math.max(1, h)),
  };
}

/** Clamps a 2D point into `[0, canvasWidth] × [0, canvasHeight]`. */
export function clampFlowchartPoint(point: UiFlowPoint, canvasWidth: number, canvasHeight: number): UiFlowPoint {
  const maxW = Math.max(0, Number.isFinite(canvasWidth) ? canvasWidth : 0);
  const maxH = Math.max(0, Number.isFinite(canvasHeight) ? canvasHeight : 0);
  return {
    x: clampFinite(point.x, 0, maxW),
    y: clampFinite(point.y, 0, maxH),
  };
}

/** Clamps a positioned flowchart node card rectangle strictly within `[0, canvasWidth] × [0, canvasHeight]`. */
export function clampFlowchartNodeRect(
  rect: Pick<UiFlowNodeLayout, "x" | "y" | "width" | "height">,
  canvasWidth: number,
  canvasHeight: number,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  const maxW = Math.max(1, Number.isFinite(canvasWidth) ? canvasWidth : 1);
  const maxH = Math.max(1, Number.isFinite(canvasHeight) ? canvasHeight : 1);
  const x = clampFinite(rect.x, 0, Math.max(0, maxW - 1));
  const y = clampFinite(rect.y, 0, Math.max(0, maxH - 1));
  const width = clampFinite(rect.width, 1, Math.max(1, maxW - x));
  const height = clampFinite(rect.height, 1, Math.max(1, maxH - y));
  return { x, y, width, height };
}

/**
 * Computes the 3 triangle vertices `[tip, baseLeft/Top, baseRight/Bottom]` for a flowchart edge arrowhead
 * pointing along `direction` (`"up" | "down" | "left" | "right"`), optionally clamped within canvas `bounds`.
 */
export function computeFlowchartArrowTriangle(
  tip: UiFlowPoint,
  direction: UiFlowArrowDirection,
  size = FLOWCHART_DEFAULT_ARROW_SIZE,
  bounds?: { readonly width: number; readonly height: number },
): readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint] {
  const len = clampFinite(size, 2, 24);
  const halfW = Math.round(len * 0.52 * 10) / 10;
  const tx = Number.isFinite(tip.x) ? tip.x : 0;
  const ty = Number.isFinite(tip.y) ? tip.y : 0;

  let raw: readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint];
  switch (direction) {
    case "down":
      raw = [
        { x: tx, y: ty },
        { x: tx - halfW, y: ty - len },
        { x: tx + halfW, y: ty - len },
      ];
      break;
    case "up":
      raw = [
        { x: tx, y: ty },
        { x: tx - halfW, y: ty + len },
        { x: tx + halfW, y: ty + len },
      ];
      break;
    case "right":
      raw = [
        { x: tx, y: ty },
        { x: tx - len, y: ty - halfW },
        { x: tx - len, y: ty + halfW },
      ];
      break;
    case "left":
      raw = [
        { x: tx, y: ty },
        { x: tx + len, y: ty - halfW },
        { x: tx + len, y: ty + halfW },
      ];
      break;
  }

  if (!bounds) return raw;
  return [
    clampFlowchartPoint(raw[0], bounds.width, bounds.height),
    clampFlowchartPoint(raw[1], bounds.width, bounds.height),
    clampFlowchartPoint(raw[2], bounds.width, bounds.height),
  ];
}

/**
 * Computes the 3 polyline vertices `[wingA, tip, wingB]` for a sleek open V chevron pointing along
 * `direction` (`"up" | "down" | "left" | "right"`), optionally clamped within canvas `bounds`.
 */
export function computeFlowchartOpenChevron(
  tip: UiFlowPoint,
  direction: UiFlowArrowDirection,
  size = FLOWCHART_CHEVRON_SIZE,
  bounds?: { readonly width: number; readonly height: number },
): readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint] {
  const len = clampFinite(size, 2, 16);
  const halfW = Math.round(len * 0.68 * 10) / 10;
  const tx = Number.isFinite(tip.x) ? tip.x : 0;
  const ty = Number.isFinite(tip.y) ? tip.y : 0;
  const apex: UiFlowPoint = { x: tx, y: ty };

  let raw: readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint];
  switch (direction) {
    case "down":
      raw = [{ x: tx - halfW, y: ty - len }, apex, { x: tx + halfW, y: ty - len }];
      break;
    case "up":
      raw = [{ x: tx - halfW, y: ty + len }, apex, { x: tx + halfW, y: ty + len }];
      break;
    case "right":
      raw = [{ x: tx - len, y: ty - halfW }, apex, { x: tx - len, y: ty + halfW }];
      break;
    case "left":
      raw = [{ x: tx + len, y: ty - halfW }, apex, { x: tx + len, y: ty + halfW }];
      break;
  }

  if (!bounds) return raw;
  return [
    clampFlowchartPoint(raw[0], bounds.width, bounds.height),
    clampFlowchartPoint(raw[1], bounds.width, bounds.height),
    clampFlowchartPoint(raw[2], bounds.width, bounds.height),
  ];
}

/**
 * Pulls back the final point of a polyline slightly along its terminal segment so the stroked path ends cleanly
 * inside the arrowhead base rather than blunting the triangle's sharp tip.
 */
export function trimPolylineForArrowhead(
  points: readonly UiFlowPoint[],
  arrowSize = FLOWCHART_DEFAULT_ARROW_SIZE,
): readonly UiFlowPoint[] {
  if (points.length < 2) return points;
  const prev = points[points.length - 2]!;
  const end = points[points.length - 1]!;
  const dx = end.x - prev.x;
  const dy = end.y - prev.y;
  const segLen = Math.hypot(dx, dy);
  if (!Number.isFinite(segLen) || segLen < 1) return points;
  const pullBack = Math.min(clampFinite(arrowSize, 2, 24) * 0.65, segLen * 0.5);
  const trimmedEnd: UiFlowPoint = {
    x: end.x - (dx / segLen) * pullBack,
    y: end.y - (dy / segLen) * pullBack,
  };
  return [...points.slice(0, -1), trimmedEnd];
}

/**
 * Slightly retracts only the terminal endpoint of a polyline (`min(lineWidth * 0.6, segLen * 0.25)`)
 * so a round-capped line ends cleanly inside an open V chevron apex without protruding past the tip.
 */
export function trimPolylineForOpenChevron(points: readonly UiFlowPoint[], lineWidth = 1.25): readonly UiFlowPoint[] {
  if (points.length < 2) return points;
  const prev = points[points.length - 2]!;
  const end = points[points.length - 1]!;
  const dx = end.x - prev.x;
  const dy = end.y - prev.y;
  const segLen = Math.hypot(dx, dy);
  if (!Number.isFinite(segLen) || segLen < 1) return points;
  const safeLineWidth = Number.isFinite(lineWidth) && lineWidth > 0 ? Math.min(lineWidth, 16) : 0;
  const pullBack = Math.min(safeLineWidth * 0.6, segLen * 0.25);
  if (pullBack <= 0) return points;
  const trimmedEnd: UiFlowPoint = {
    x: end.x - (dx / segLen) * pullBack,
    y: end.y - (dy / segLen) * pullBack,
  };
  return [...points.slice(0, -1), trimmedEnd];
}

export const FLOWCHART_ARROW_TIP_GAP = 4;
const FLOWCHART_CHEVRON_HALF_WIDTH_RATIO = 0.683;

/**
 * Computes the visual breathing pullback for an open V chevron tip entering `targetNode`:
 * - Standard rectangular / rounded / pill nodes use `FLOWCHART_ARROW_TIP_GAP` (4px).
 * - Wide or tall `diamond` nodes automatically widen the pullback along shallow sloped edges so neither chevron
 *   wing pokes inside the rhombus (`|x - cx|/hw + |y - cy|/hh >= 1`).
 */
export function computeFlowchartArrowTipGap(
  end: UiFlowPoint,
  arrowDirection: UiFlowArrowDirection,
  targetNode?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly shape: "rect" | "rounded" | "diamond" | "pill";
  },
  baseGap = FLOWCHART_ARROW_TIP_GAP,
  chevronSize = FLOWCHART_CHEVRON_SIZE,
): number {
  const safeBase = Number.isFinite(baseGap) && baseGap > 0 ? baseGap : FLOWCHART_ARROW_TIP_GAP;
  if (!targetNode || targetNode.shape !== "diamond" || targetNode.width <= 0 || targetNode.height <= 0) {
    return safeBase;
  }
  const hw = targetNode.width / 2;
  const hh = targetNode.height / 2;
  const cx = targetNode.x + hw;
  const cy = targetNode.y + hh;
  const halfW = chevronSize * FLOWCHART_CHEVRON_HALF_WIDTH_RATIO;

  if (arrowDirection === "right" || arrowDirection === "left") {
    const deltaCross = Math.min(Math.abs(end.y - cy), halfW);
    if (deltaCross <= 0.01) return safeBase;
    const needed = deltaCross * (hw / hh) - chevronSize + 2;
    return Math.max(safeBase, Math.ceil(needed));
  }
  const deltaCross = Math.min(Math.abs(end.x - cx), halfW);
  if (deltaCross <= 0.01) return safeBase;
  const needed = deltaCross * (hh / hw) - chevronSize + 2;
  return Math.max(safeBase, Math.ceil(needed));
}

/**
 * Pulls the terminal arrowhead endpoint back from the destination node border by `gap` px so open V chevrons
 * have clean breathing room instead of poking directly into card or diamond borders.
 * Never inverts or shrinks short terminal segments below the chevron size.
 */
export function insetFlowchartArrowTip(
  points: readonly UiFlowPoint[],
  gap = FLOWCHART_ARROW_TIP_GAP,
): readonly UiFlowPoint[] {
  if (points.length < 2) return points;
  const prev = points[points.length - 2]!;
  const end = points[points.length - 1]!;
  const dx = end.x - prev.x;
  const dy = end.y - prev.y;
  const segLen = Math.hypot(dx, dy);
  if (!Number.isFinite(segLen) || segLen <= FLOWCHART_CHEVRON_SIZE) return points;
  const safeGap = Number.isFinite(gap) && gap > 0 ? gap : 0;
  const pullBack = Math.min(safeGap, segLen - FLOWCHART_CHEVRON_SIZE);
  if (pullBack <= 0) return points;
  const insetEnd: UiFlowPoint = {
    x: end.x - (dx / segLen) * pullBack,
    y: end.y - (dy / segLen) * pullBack,
  };
  return [...points.slice(0, -1), insetEnd];
}

export const FLOWCHART_EDGE_LABEL_MAX_WIDTH = 160;

export interface ClampedFlowchartLabelBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly textMaxWidth: number;
}

/**
 * Clamps an edge-label pill box centered at `center` so both its width (`<= Math.min(160, Math.max(0, canvasWidth - 4))`)
 * and position stay strictly inside the flowchart canvas even on narrow canvases (S2).
 */
export function clampFlowchartLabelBox(
  center: UiFlowPoint,
  desiredWidth: number,
  desiredHeight: number,
  canvasWidth: number,
  canvasHeight: number,
  margin = 2,
  padX = 6,
): ClampedFlowchartLabelBox {
  const safeMargin = Number.isFinite(margin) && margin >= 0 ? margin : 2;
  const safePadX = Number.isFinite(padX) && padX >= 0 ? padX : 6;
  const safeCanvasW = Number.isFinite(canvasWidth) && canvasWidth > 0 ? canvasWidth : 0;
  const safeCanvasH = Number.isFinite(canvasHeight) && canvasHeight > 0 ? canvasHeight : 0;

  const maxBoxW = Math.min(FLOWCHART_EDGE_LABEL_MAX_WIDTH, Math.max(0, safeCanvasW - safeMargin * 2));
  const maxBoxH = Math.max(0, safeCanvasH - safeMargin * 2);
  const width = Math.min(maxBoxW, Math.max(0, Number.isFinite(desiredWidth) ? desiredWidth : 0));
  const height = Math.min(maxBoxH, Math.max(0, Number.isFinite(desiredHeight) ? desiredHeight : 0));

  const maxX = Math.max(safeMargin, safeCanvasW - width - safeMargin);
  const maxY = Math.max(safeMargin, safeCanvasH - height - safeMargin);
  const x = width > 0 ? clampFinite(center.x - width / 2, safeMargin, maxX) : safeMargin;
  const y = height > 0 ? clampFinite(center.y - height / 2, safeMargin, maxY) : safeMargin;
  const textMaxWidth = Math.max(0, width - safePadX * 2);

  return {
    x,
    y,
    width,
    height,
    centerX: x + width / 2,
    centerY: y + height / 2,
    textMaxWidth,
  };
}

/**
 * Truncates a canvas label string to fit `maxWidth` using `measureWidth`, appending `"…"` at code-point
 * boundaries so narrow flowchart canvases never overflow edge-label pills or split surrogate pairs (S2).
 */
export function truncateCanvasLabelText(
  text: string,
  maxWidth: number,
  measureWidth: (candidate: string) => number,
): string {
  if (text === "" || !Number.isFinite(maxWidth) || maxWidth <= 0) return "";
  if (measureWidth(text) <= maxWidth) return text;
  const ellipsis = "…";
  if (measureWidth(ellipsis) > maxWidth) return "";

  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = `${chars.slice(0, mid).join("")}${ellipsis}`;
    if (measureWidth(candidate) <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo > 0 ? `${chars.slice(0, lo).join("")}${ellipsis}` : ellipsis;
}

export type FlowchartEdgeLabelMode = "above_line" | "inline_halo";

export interface FlowchartEdgeLabelPlacement {
  readonly mode: FlowchartEdgeLabelMode;
  readonly box: ClampedFlowchartLabelBox;
}

function distanceSqPointToSegment(p: UiFlowPoint, a: UiFlowPoint, b: UiFlowPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) {
    const ex = p.x - a.x;
    const ey = p.y - a.y;
    return ex * ex + ey * ey;
  }
  const ratio = clampFinite(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1);
  const projX = a.x + ratio * dx;
  const projY = a.y + ratio * dy;
  const ex = p.x - projX;
  const ey = p.y - projY;
  return ex * ex + ey * ey;
}

interface ClosestPolylineSegment {
  readonly index: number;
  readonly p0: UiFlowPoint;
  readonly p1: UiFlowPoint;
}

function findClosestPolylineSegment(
  points: readonly UiFlowPoint[],
  target: UiFlowPoint,
): ClosestPolylineSegment | null {
  if (points.length < 2) return null;
  let best: ClosestPolylineSegment | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  let bestLenSq = -1;

  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const distSq = distanceSqPointToSegment(target, p0, p1);
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const lenSq = dx * dx + dy * dy;
    if (distSq < bestDistSq - 1e-9 || (Math.abs(distSq - bestDistSq) <= 1e-9 && lenSq > bestLenSq)) {
      bestDistSq = distSq;
      bestLenSq = lenSq;
      best = { index: i, p0, p1 };
    }
  }
  return best;
}

function rectsOverlapWithMargin(
  a: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  b: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  margin: number,
): boolean {
  return (
    a.x < b.x + b.width + margin &&
    a.x + a.width > b.x - margin &&
    a.y < b.y + b.height + margin &&
    a.y + a.height > b.y - margin
  );
}

/** Liang-Barsky segment vs expanded axis-aligned rectangle intersection test. */
function segmentIntersectsRect(
  a: UiFlowPoint,
  b: UiFlowPoint,
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  margin: number,
): boolean {
  const minX = rect.x - margin;
  const maxX = rect.x + rect.width + margin;
  const minY = rect.y - margin;
  const maxY = rect.y + rect.height + margin;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) <= 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, a.x - minX) && clip(dx, maxX - a.x) && clip(-dy, a.y - minY) && clip(dy, maxY - a.y) && t0 <= t1;
}

const FLOWCHART_MIN_INLINE_LABEL_WIDTH = 14;
const FLOWCHART_TERMINAL_ARROW_CLEARANCE = FLOWCHART_CHEVRON_SIZE + 2;
const FLOWCHART_TERMINAL_SOURCE_CLEARANCE = 4;
const FLOWCHART_PEER_LABEL_GAP = 6;
const FLOWCHART_ARROW_HALO_MARGIN = 1.5;

function computePolylineArrowBounds(
  points: readonly UiFlowPoint[],
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null {
  if (points.length < 2) return null;
  const prev = points[points.length - 2]!;
  const end = points[points.length - 1]!;
  const dx = end.x - prev.x;
  const dy = end.y - prev.y;
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len <= 1e-6) return null;
  const ux = dx / len;
  const uy = dy / len;
  const bx = end.x - ux * FLOWCHART_CHEVRON_SIZE;
  const by = end.y - uy * FLOWCHART_CHEVRON_SIZE;
  const halfW = FLOWCHART_CHEVRON_SIZE * FLOWCHART_CHEVRON_HALF_WIDTH_RATIO;
  const px = -uy * halfW;
  const py = ux * halfW;
  const w1x = bx + px;
  const w1y = by + py;
  const w2x = bx - px;
  const w2y = by - py;
  const minX = Math.min(end.x, w1x, w2x);
  const maxX = Math.max(end.x, w1x, w2x);
  const minY = Math.min(end.y, w1y, w2y);
  const maxY = Math.max(end.y, w1y, w2y);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

const EMPTY_LABEL_BOX = (anchor: UiFlowPoint): ClampedFlowchartLabelBox => ({
  x: anchor.x,
  y: anchor.y,
  width: 0,
  height: 0,
  centerX: anchor.x,
  centerY: anchor.y,
  textMaxWidth: 0,
});

/**
 * Resolves borderless edge-label placement on a flowchart `<Canvas>`:
 * - Forward horizontal segments (`|p0.y - p1.y| < 1 && |p1.x - p0.x| >= 12`, `!isBackEdge`) float above the
 *   line (`offsetY = -(boxH / 2 + 5)`) when strictly inside the canvas (`y >= 2`), clear of all node cards
 *   (+2px margin), clear of other edge segments (+2px margin), and clear of previously placed labels.
 * - Vertical, elbow, back-edge, top-clipped, or colliding placements fall back to centered `inline_halo`.
 * - Terminal horizontal and vertical `inline_halo` boxes reserve chevron clearance (`FLOWCHART_CHEVRON_SIZE + 2`
 *   on the arrow end and `4px` on the source end), shifting vertically when room permits or returning `width: 0`
 *   on ultra-compact segments so labels never obscure the open V chevron.
 * - Same-band sibling labels (`peerLabelPoints`) symmetrically cap horizontal width so paired fork labels
 *   never paint over each other, with `occupiedLabelBoxes` as a final non-overlap guard.
 */
export function resolveFlowchartEdgeLabelPlacement(
  edgeLayout: Pick<UiFlowEdgeLayout, "points" | "labelPoint" | "isBackEdge">,
  nodes: readonly Pick<UiFlowNodeLayout, "x" | "y" | "width" | "height">[],
  boxW: number,
  boxH: number,
  bounds: { readonly width: number; readonly height: number },
  padX = 4,
  otherEdgePolylines?: readonly (readonly UiFlowPoint[])[],
  peerLabelPoints?: readonly UiFlowPoint[],
  occupiedLabelBoxes?: readonly {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }[],
): FlowchartEdgeLabelPlacement {
  const clampedPoints = edgeLayout.points.map((pt) => clampFlowchartPoint(pt, bounds.width, bounds.height));
  const rawAnchor = edgeLayout.labelPoint ?? clampedPoints[Math.floor(clampedPoints.length / 2)] ?? { x: 0, y: 0 };
  const anchor = clampFlowchartPoint(rawAnchor, bounds.width, bounds.height);
  const closest = findClosestPolylineSegment(clampedPoints, anchor);
  const closestHorizontal = closest !== null && Math.abs(closest.p0.y - closest.p1.y) < 1;
  const closestVertical = closest !== null && Math.abs(closest.p0.x - closest.p1.x) < 1;
  const closestIsTerminal = closest !== null && closest.index === clampedPoints.length - 2;

  // Symmetric width cap against peer labels lying on the same horizontal band (prevents fork labels overlapping).
  // Only caps symmetrically when peers are far enough apart (`dx >= MIN_W + GAP`) to both remain readable;
  // near-coincident peers fall through to `occupiedLabelBoxes` so the first label still renders cleanly.
  const capWidthForPeers = (requestedW: number, centerY: number): number => {
    let capped = requestedW;
    if (peerLabelPoints && peerLabelPoints.length > 0) {
      for (const peer of peerLabelPoints) {
        if (Math.abs(peer.y - anchor.y) < boxH + 2) {
          const dx = Math.abs(peer.x - anchor.x);
          const maxForPeer = Math.floor(dx - FLOWCHART_PEER_LABEL_GAP);
          if (maxForPeer >= FLOWCHART_MIN_INLINE_LABEL_WIDTH && maxForPeer < capped) {
            capped = maxForPeer;
          }
        }
      }
    }
    if (occupiedLabelBoxes && occupiedLabelBoxes.length > 0) {
      const halfH = boxH / 2;
      for (const occ of occupiedLabelBoxes) {
        if (centerY + halfH > occ.y - 2 && centerY - halfH < occ.y + occ.height + 2) {
          if (anchor.x >= occ.x - 2 && anchor.x <= occ.x + occ.width + 2) {
            return 0;
          }
          const distEdge = anchor.x < occ.x ? occ.x - anchor.x - 4 : anchor.x - (occ.x + occ.width) - 4;
          const maxForOcc = Math.floor(distEdge * 2);
          if (maxForOcc < capped) capped = maxForOcc;
        }
      }
    }
    return capped;
  };

  const arrowBounds = computePolylineArrowBounds(clampedPoints);

  const buildInlineBox = (): ClampedFlowchartLabelBox => {
    let effectiveW = boxW;
    let centerY = anchor.y;

    if (closestVertical && closestIsTerminal && closest !== null) {
      const goingDown = closest.p1.y >= closest.p0.y;
      const clearMinY = goingDown
        ? closest.p0.y + FLOWCHART_TERMINAL_SOURCE_CLEARANCE
        : closest.p1.y + FLOWCHART_TERMINAL_ARROW_CLEARANCE;
      const clearMaxY = goingDown
        ? closest.p1.y - FLOWCHART_TERMINAL_ARROW_CLEARANCE
        : closest.p0.y - FLOWCHART_TERMINAL_SOURCE_CLEARANCE;
      if (clearMaxY - clearMinY < boxH) {
        return EMPTY_LABEL_BOX(anchor);
      }
      centerY = clampFinite(anchor.y, clearMinY + boxH / 2, clearMaxY - boxH / 2);
    }

    if (closestHorizontal && closestIsTerminal && closest !== null) {
      const distToArrow = Math.abs(closest.p1.x - anchor.x) - FLOWCHART_TERMINAL_ARROW_CLEARANCE;
      const distToStart = Math.abs(anchor.x - closest.p0.x) - FLOWCHART_TERMINAL_SOURCE_CLEARANCE;
      const maxInlineW = Math.floor(2 * Math.min(distToArrow, distToStart));
      if (maxInlineW < FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
        return EMPTY_LABEL_BOX(anchor);
      }
      effectiveW = Math.min(effectiveW, maxInlineW);
    }

    effectiveW = capWidthForPeers(effectiveW, centerY);
    if (effectiveW < FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
      return EMPTY_LABEL_BOX(anchor);
    }

    let box = clampFlowchartLabelBox(
      { x: anchor.x, y: centerY },
      effectiveW,
      boxH,
      bounds.width,
      bounds.height,
      2,
      padX,
    );
    if (arrowBounds && rectsOverlapWithMargin(box, arrowBounds, FLOWCHART_ARROW_HALO_MARGIN)) {
      // Non-terminal elbow halos in compact layouts can reach across onto their own terminal chevron;
      // shrink horizontally around `anchor.x` if room permits, otherwise omit the halo to protect the arrowhead.
      const arrowLeft = arrowBounds.x - FLOWCHART_ARROW_HALO_MARGIN;
      const arrowRight = arrowBounds.x + arrowBounds.width + FLOWCHART_ARROW_HALO_MARGIN;
      const clearHalfW =
        anchor.x < arrowLeft ? arrowLeft - anchor.x : anchor.x > arrowRight ? anchor.x - arrowRight : 0;
      const narrowedW = Math.min(effectiveW, Math.floor(clearHalfW * 2));
      if (narrowedW < FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
        return EMPTY_LABEL_BOX(anchor);
      }
      box = clampFlowchartLabelBox({ x: anchor.x, y: centerY }, narrowedW, boxH, bounds.width, bounds.height, 2, padX);
      if (rectsOverlapWithMargin(box, arrowBounds, FLOWCHART_ARROW_HALO_MARGIN)) {
        return EMPTY_LABEL_BOX(anchor);
      }
    }
    if (occupiedLabelBoxes && occupiedLabelBoxes.some((occ) => rectsOverlapWithMargin(box, occ, 1))) {
      return EMPTY_LABEL_BOX(anchor);
    }
    return box;
  };

  const inlineBox = buildInlineBox();
  if (edgeLayout.isBackEdge || boxW <= 0 || boxH <= 0) {
    return { mode: "inline_halo", box: inlineBox };
  }

  if (closest !== null && closestHorizontal && Math.abs(closest.p1.x - closest.p0.x) >= 12) {
    const clampedH = Math.min(Math.max(0, bounds.height - 4), Math.max(0, Number.isFinite(boxH) ? boxH : 0));
    const offsetY = -(clampedH / 2 + 5);
    const candidateCenterY = anchor.y + offsetY;
    const rawTop = candidateCenterY - clampedH / 2;
    const fitsCanvasY = clampedH > 0 && rawTop >= 2 && rawTop + clampedH <= bounds.height - 2;
    const peerCappedW = capWidthForPeers(boxW, candidateCenterY);
    // When flanking left/right cards at the same vertical band leave ample readable room (>= 44px, e.g. 68px across a
    // 72px LR gap), trim `above_line` width cleanly to fit between them instead of falling back to a tighter `inline_halo`.
    let aboveW = peerCappedW;
    if (fitsCanvasY && aboveW >= FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
      for (const node of nodes) {
        if (rawTop + clampedH > node.y - 2 && rawTop < node.y + node.height + 2) {
          if (anchor.x >= node.x - 2 && anchor.x <= node.x + node.width + 2) {
            aboveW = 0;
            break;
          }
          const dist = anchor.x < node.x ? node.x - anchor.x - 2 : anchor.x - (node.x + node.width) - 2;
          aboveW = Math.min(aboveW, Math.floor(dist * 2));
        }
      }
      if (aboveW < peerCappedW && (aboveW < 44 || (!closestIsTerminal && aboveW < inlineBox.width))) {
        aboveW = 0;
      }
    }
    if (fitsCanvasY && aboveW >= FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
      const candidateBox = clampFlowchartLabelBox(
        { x: anchor.x, y: candidateCenterY },
        aboveW,
        boxH,
        bounds.width,
        bounds.height,
        2,
        padX,
      );
      if (candidateBox.width > 0 && candidateBox.height > 0) {
        const collidesNode = nodes.some((node) => rectsOverlapWithMargin(candidateBox, node, 2));
        const collidesOccupied =
          !collidesNode &&
          Boolean(occupiedLabelBoxes && occupiedLabelBoxes.some((occ) => rectsOverlapWithMargin(candidateBox, occ, 2)));
        let collidesEdge = false;
        if (!collidesNode && !collidesOccupied) {
          for (let i = 0; i < clampedPoints.length - 1; i++) {
            if (i === closest.index) continue;
            if (segmentIntersectsRect(clampedPoints[i]!, clampedPoints[i + 1]!, candidateBox, 2)) {
              collidesEdge = true;
              break;
            }
          }
        }
        if (!collidesNode && !collidesOccupied && !collidesEdge && otherEdgePolylines) {
          outer: for (const poly of otherEdgePolylines) {
            for (let i = 0; i < poly.length - 1; i++) {
              if (segmentIntersectsRect(poly[i]!, poly[i + 1]!, candidateBox, 2)) {
                collidesEdge = true;
                break outer;
              }
            }
          }
        }
        if (!collidesNode && !collidesOccupied && !collidesEdge) {
          return { mode: "above_line", box: candidateBox };
        }
      }
    }
  }

  return { mode: "inline_halo", box: inlineBox };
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

/** True when any flowchart edge label contains a `{{...}}` template requiring reactive snapshot reads on `<Canvas>` (S4). */
export function hasDynamicFlowchartEdgeLabels(edges: readonly Pick<UiFlowEdge, "label">[]): boolean {
  for (const edge of edges) {
    const label = edge.label;
    if (label === undefined) continue;
    const open = label.indexOf("{{");
    if (open !== -1 && label.indexOf("}}", open + 2) !== -1) return true;
  }
  return false;
}

// ---------- Stage 5.2: L3 vector canvas pure helpers (zero NSH dependency) ----------

export const UI_CANVAS_DEFAULT_STROKE_WIDTH = 1.5;
export const UI_CANVAS_MIN_STROKE_WIDTH = 0.5;
export const UI_CANVAS_MAX_STROKE_WIDTH = 16;
export const UI_CANVAS_DEFAULT_TEXT_SIZE = 12;

function hasTemplatePlaceholder(value: string | undefined): boolean {
  if (value === undefined) return false;
  const open = value.indexOf("{{");
  return open !== -1 && value.indexOf("}}", open + 2) !== -1;
}

function isDynamicColorSpec(spec: UiColorSpec | undefined): boolean {
  if (spec === undefined) return false;
  if (typeof spec !== "string") return true;
  return hasTemplatePlaceholder(spec);
}

function isDynamicNumericSpec(spec: UiNumericSpec | undefined): boolean {
  return spec !== undefined && typeof spec !== "number";
}

function isDynamicCanvasPrimitive(prim: UiCanvasPrimitive): boolean {
  if (prim.visibleWhen !== undefined) return true;
  switch (prim.kind) {
    case "rect":
      return (
        isDynamicNumericSpec(prim.x) ||
        isDynamicNumericSpec(prim.y) ||
        isDynamicNumericSpec(prim.width) ||
        isDynamicNumericSpec(prim.height) ||
        isDynamicNumericSpec(prim.radius) ||
        isDynamicColorSpec(prim.fill) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "circle":
      return (
        isDynamicNumericSpec(prim.cx) ||
        isDynamicNumericSpec(prim.cy) ||
        isDynamicNumericSpec(prim.r) ||
        isDynamicColorSpec(prim.fill) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "ellipse":
      return (
        isDynamicNumericSpec(prim.cx) ||
        isDynamicNumericSpec(prim.cy) ||
        isDynamicNumericSpec(prim.rx) ||
        isDynamicNumericSpec(prim.ry) ||
        isDynamicNumericSpec(prim.rotation) ||
        isDynamicColorSpec(prim.fill) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "line":
      return (
        isDynamicNumericSpec(prim.x1) ||
        isDynamicNumericSpec(prim.y1) ||
        isDynamicNumericSpec(prim.x2) ||
        isDynamicNumericSpec(prim.y2) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "polyline":
    case "polygon":
      if (isDynamicColorSpec(prim.fill) || isDynamicColorSpec(prim.stroke)) return true;
      for (const pt of prim.points) {
        if (isDynamicNumericSpec(pt.x) || isDynamicNumericSpec(pt.y)) return true;
      }
      return false;
    case "path":
      return isDynamicColorSpec(prim.fill) || isDynamicColorSpec(prim.stroke);
    case "arc":
      return (
        isDynamicNumericSpec(prim.cx) ||
        isDynamicNumericSpec(prim.cy) ||
        isDynamicNumericSpec(prim.r) ||
        isDynamicNumericSpec(prim.startAngle) ||
        isDynamicNumericSpec(prim.endAngle) ||
        isDynamicColorSpec(prim.fill) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "text":
      return (
        isDynamicNumericSpec(prim.x) ||
        isDynamicNumericSpec(prim.y) ||
        hasTemplatePlaceholder(prim.content) ||
        isDynamicColorSpec(prim.color)
      );
    default: {
      const exhaustive: never = prim;
      return exhaustive;
    }
  }
}

/**
 * True when a `canvas` node contains any dynamic `{{...}}` template, `{ expr, ast }` numeric/color spec,
 * or primitive `visibleWhen` condition requiring `<Canvas draw>` to subscribe to `ctx.snapshot()`.
 */
export function hasDynamicCanvasSpecs(node: UiCanvasNode): boolean {
  if (hasTemplatePlaceholder(node.title)) return true;
  if (isDynamicColorSpec(node.background)) return true;
  for (const prim of node.primitives) {
    if (isDynamicCanvasPrimitive(prim)) return true;
  }
  return false;
}

/** Clamps L3 canvas stage dimensions into `[UI_CANVAS_MIN_WIDTH, UI_CANVAS_MAX_WIDTH] × [UI_CANVAS_MIN_HEIGHT, UI_CANVAS_MAX_HEIGHT]`. */
export function clampCanvasDimensions(
  width: number,
  height: number,
): { readonly width: number; readonly height: number } {
  const w = Number.isFinite(width) ? Math.round(width) : UI_CANVAS_MIN_WIDTH;
  const h = Number.isFinite(height) ? Math.round(height) : UI_CANVAS_MIN_HEIGHT;
  return {
    width: Math.min(UI_CANVAS_MAX_WIDTH, Math.max(UI_CANVAS_MIN_WIDTH, w)),
    height: Math.min(UI_CANVAS_MAX_HEIGHT, Math.max(UI_CANVAS_MIN_HEIGHT, h)),
  };
}

/** Clamps primitive opacity into `[0, 1]` (defaults to `1` when omitted or non-finite). */
export function clampCanvasOpacity(opacity: number | undefined): number {
  if (opacity === undefined || !Number.isFinite(opacity)) return 1;
  const clamped = Math.min(1, Math.max(0, opacity));
  return clamped === 0 ? 0 : clamped;
}

/** Clamps primitive stroke width into `[0.5, 16]` (defaults to `1.5` when omitted or non-finite). */
export function clampCanvasStrokeWidth(width: number | undefined): number {
  if (width === undefined || !Number.isFinite(width)) return UI_CANVAS_DEFAULT_STROKE_WIDTH;
  return Math.min(UI_CANVAS_MAX_STROKE_WIDTH, Math.max(UI_CANVAS_MIN_STROKE_WIDTH, width));
}

export interface ResolveCanvasNumericOptions {
  readonly nonNegative?: boolean;
}

/**
 * Evaluates a `UiNumericSpec` against the active render snapshot and validates that it is finite,
 * within `|v| <= UI_CANVAS_MAX_COORD`, and optionally `>= 0` (for widths, heights, and radii).
 * Returns `null` on any missing, invalid, or out-of-range value so the primitive fails closed safely.
 */
export function resolveCanvasNumeric(
  spec: UiNumericSpec | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "exprValues">,
  options?: ResolveCanvasNumericOptions,
): number | null {
  if (spec === undefined) return null;
  const val = resolveUiNumericValue(spec, snapshot);
  if (val === undefined || !Number.isFinite(val) || Math.abs(val) > UI_CANVAS_MAX_COORD) {
    return null;
  }
  if (options?.nonNegative && val < 0) return null;
  return val === 0 ? 0 : val;
}

/** Converts degrees to radians safely (non-finite inputs map to `0`). */
export function degToRad(degrees: number): number {
  if (!Number.isFinite(degrees)) return 0;
  const rad = (degrees * Math.PI) / 180;
  return rad === 0 ? 0 : rad;
}

/**
 * Computes an arbitrary-angle sleek open V chevron `[wingA, apex, wingB]` pointing from `from` toward `to`,
 * matching the refined open-V aesthetic used in `flowchart`. Returns `null` for degenerate segments.
 */
export function computeCanvasOpenChevron(
  from: UiFlowPoint,
  to: UiFlowPoint,
  strokeWidth = UI_CANVAS_DEFAULT_STROKE_WIDTH,
): readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint] | null {
  if (!Number.isFinite(from.x) || !Number.isFinite(from.y) || !Number.isFinite(to.x) || !Number.isFinite(to.y)) {
    return null;
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len < 2) return null;

  const safeW = clampCanvasStrokeWidth(strokeWidth);
  const desiredSize = Math.max(6, Math.min(16, 4 + safeW * 2));
  const size = len < desiredSize * 2 ? Math.min(desiredSize, len * 0.45) : desiredSize;
  const halfW = size * 0.68;

  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  const baseX = to.x - ux * size;
  const baseY = to.y - uy * size;

  return [
    { x: baseX + px * halfW, y: baseY + py * halfW },
    { x: to.x, y: to.y },
    { x: baseX - px * halfW, y: baseY - py * halfW },
  ];
}

export interface TrimCanvasSegmentOptions {
  readonly arrowStart?: boolean;
  readonly arrowEnd?: boolean;
  readonly strokeWidth?: number;
}

/**
 * Slightly retracts arrowed endpoints of a segment so round-capped strokes end cleanly inside the open V apex
 * without protruding past the tip or inverting short double-headed arrows.
 */
export function trimCanvasSegmentForArrows(
  start: UiFlowPoint,
  end: UiFlowPoint,
  options: TrimCanvasSegmentOptions = {},
): { readonly start: UiFlowPoint; readonly end: UiFlowPoint } {
  const arrowStart = options.arrowStart === true;
  const arrowEnd = options.arrowEnd === true;
  if (!arrowStart && !arrowEnd) return { start, end };
  if (!Number.isFinite(start.x) || !Number.isFinite(start.y) || !Number.isFinite(end.x) || !Number.isFinite(end.y)) {
    return { start, end };
  }
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len <= 1e-6) return { start, end };

  const safeW = clampCanvasStrokeWidth(options.strokeWidth);
  const maxRatio = arrowStart && arrowEnd ? 0.2 : 0.25;
  const pullBack = Math.min(safeW * 0.6, len * maxRatio);
  if (pullBack <= 0) return { start, end };

  const ux = dx / len;
  const uy = dy / len;
  return {
    start: arrowStart ? { x: start.x + ux * pullBack, y: start.y + uy * pullBack } : start,
    end: arrowEnd ? { x: end.x - ux * pullBack, y: end.y - uy * pullBack } : end,
  };
}

/**
 * Retracts the terminal point of a polyline along its last non-degenerate segment and computes the corresponding
 * open V chevron for `polyline.arrowEnd`.
 */
export function trimCanvasPolylineForArrowEnd(
  points: readonly UiFlowPoint[],
  strokeWidth = UI_CANVAS_DEFAULT_STROKE_WIDTH,
): {
  readonly points: readonly UiFlowPoint[];
  readonly chevron: readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint] | null;
} {
  if (points.length < 2) return { points, chevron: null };
  const last = points[points.length - 1]!;
  let prevIdx = points.length - 2;
  while (prevIdx >= 0) {
    const candidate = points[prevIdx]!;
    if (Math.hypot(last.x - candidate.x, last.y - candidate.y) > 1e-6) break;
    prevIdx -= 1;
  }
  if (prevIdx < 0) return { points, chevron: null };

  const prev = points[prevIdx]!;
  const chevron = computeCanvasOpenChevron(prev, last, strokeWidth);
  if (!chevron) return { points, chevron: null };

  const trimmed = trimCanvasSegmentForArrows(prev, last, { arrowEnd: true, strokeWidth });
  const nextPoints = points.slice(0, prevIdx + 1);
  nextPoints.push(trimmed.end);
  return { points: nextPoints, chevron };
}
