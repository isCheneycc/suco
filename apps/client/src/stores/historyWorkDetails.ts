// Fetching and bounded retention of tool details for a single conversation pane.
import type { Item, OrchestrationEvent, ThreadHistory, UnknownEvent } from "@suco/protocol/client";
import { estimateItemBytes } from "./conversationBudget.ts";
import { deferredError } from "./errors.ts";
import { STALLED_HISTORY } from "./historyLoader.ts";
import type { ThreadHistoryQuery } from "./historyWindow.ts";
import type { HistoryWorkChunkDescriptor, HistoryWorkRow } from "./historyWorkRows.ts";
import { isHistoryWorkTool } from "./historyWorkRuns.ts";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";

const KIB = 1024;
const OUTPUT_OVERHEAD_BYTES = 64;
const TOOL_OUTPUT_BATCH_MAX = 16;
const OUTPUT_COUNT_MULTIPLIER = 8;

export const HISTORY_WORK_MISMATCH = deferredError("messageList.loadHistoryFailed");

export type HistoryWorkChunkState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly items: readonly Item[]; readonly bytes: number }
  | { readonly status: "error"; readonly error: unknown; readonly forbidden: boolean };

export interface HistoryWorkBudgetLimits {
  readonly maxChunks: number;
  readonly maxBytes: number;
  readonly maxConcurrent: number;
  readonly allowOverscanPrefetch: boolean;
}

const IDLE_STATE = { status: "idle" } as const;
const LOADING_STATE = { status: "loading" } as const;

export function historyWorkLimitsForPressure(level: MemoryPressureLevel): HistoryWorkBudgetLimits {
  switch (level) {
    case "critical":
      return { maxChunks: 2, maxBytes: 128 * KIB, maxConcurrent: 1, allowOverscanPrefetch: false };
    case "high":
      return { maxChunks: 4, maxBytes: 256 * KIB, maxConcurrent: 2, allowOverscanPrefetch: true };
    default:
      return { maxChunks: 8, maxBytes: 512 * KIB, maxConcurrent: 2, allowOverscanPrefetch: true };
  }
}

function estimateOutputBytes(output: string): number {
  return OUTPUT_OVERHEAD_BYTES + output.length * 2;
}

function isValidInteriorItem(item: Item, chunk: HistoryWorkChunkDescriptor): boolean {
  if (item.threadId !== chunk.threadId || item.turnId !== chunk.turnId) return false;
  return isHistoryWorkTool(item) || item.kind === "reasoning";
}

function isValidToolOutputItem(item: Item, target: ToolOutputTarget): item is Extract<Item, { kind: "tool_call" }> {
  return (
    item.kind === "tool_call" &&
    item.threadId === target.threadId &&
    item.turnId === target.turnId &&
    item.id === target.id &&
    item.ordinal === target.ordinal &&
    item.outputDeferred !== true &&
    typeof item.output === "string" &&
    item.output.length > 0
  );
}

type OrdinalRangeNextStep = { readonly kind: "continue"; readonly startOrdinal: number } | { readonly kind: "stop" };

/**
 * Shared backward cursor reader for `[startOrdinal, endOrdinal]` on `thread.history`.
 * Steps `beforeOrdinal: cursorEnd + 1` so Host byte-budget truncation completes cleanly across batches,
 * validating thread identity, absence of interleaved requests, upper boundary, strict ordinal contiguity,
 * and caller-supplied per-item invariants. Returns `null` if aborted before completion.
 */
async function readHistoryOrdinalRange(options: {
  readonly threadId: string;
  readonly startOrdinal: number;
  readonly endOrdinal: number;
  readonly toolOutput: "defer" | "full";
  readonly fetchHistory: (query: ThreadHistoryQuery) => Promise<ThreadHistory>;
  readonly validateItem: (item: Item) => boolean;
  readonly shouldAbort?: () => boolean;
  readonly nextRange?: (currentStart: number, nextCursorEnd: number) => OrdinalRangeNextStep;
}): Promise<Item[] | null> {
  const { threadId, startOrdinal, endOrdinal, toolOutput, fetchHistory, validateItem, shouldAbort, nextRange } =
    options;
  const expectedCount = endOrdinal - startOrdinal + 1;
  if (!Number.isInteger(startOrdinal) || !Number.isInteger(endOrdinal) || startOrdinal < 1 || expectedCount <= 0) {
    throw HISTORY_WORK_MISMATCH;
  }

  const collected = new Map<number, Item>();
  let currentStart = startOrdinal;
  let cursorEnd = endOrdinal;
  const maxBatches = expectedCount + 2;

  for (let batch = 0; batch < maxBatches && cursorEnd >= currentStart; batch++) {
    if (shouldAbort?.()) return null;
    const limit = cursorEnd - currentStart + 1;
    const page = await fetchHistory({
      threadId,
      beforeOrdinal: cursorEnd + 1,
      limit,
      toolOutput,
    });
    if (shouldAbort?.()) return null;
    if (page.threadId !== threadId) throw HISTORY_WORK_MISMATCH;

    let minPageOrdinal: number | null = null;
    let maxPageOrdinal: number | null = null;
    for (const req of page.requests) {
      if (minPageOrdinal === null || req.ordinal < minPageOrdinal) minPageOrdinal = req.ordinal;
      if (maxPageOrdinal === null || req.ordinal > maxPageOrdinal) maxPageOrdinal = req.ordinal;
      if (req.ordinal >= currentStart && req.ordinal <= cursorEnd) {
        throw HISTORY_WORK_MISMATCH;
      }
    }
    for (const item of page.items) {
      if (minPageOrdinal === null || item.ordinal < minPageOrdinal) minPageOrdinal = item.ordinal;
      if (maxPageOrdinal === null || item.ordinal > maxPageOrdinal) maxPageOrdinal = item.ordinal;
      if (item.ordinal < currentStart || item.ordinal > cursorEnd) continue;
      if (!validateItem(item)) throw HISTORY_WORK_MISMATCH;
      const existing = collected.get(item.ordinal);
      if (existing && existing.id !== item.id) throw HISTORY_WORK_MISMATCH;
      collected.set(item.ordinal, item);
    }

    if (minPageOrdinal === null || maxPageOrdinal === null) {
      throw STALLED_HISTORY;
    }
    if (maxPageOrdinal !== cursorEnd) {
      throw HISTORY_WORK_MISMATCH;
    }

    const batchLowest = Math.max(currentStart, minPageOrdinal);
    for (let ord = batchLowest; ord <= cursorEnd; ord++) {
      if (!collected.has(ord)) throw HISTORY_WORK_MISMATCH;
    }

    const nextCursorEnd = batchLowest - 1;
    if (nextCursorEnd >= currentStart) {
      if (nextRange) {
        const decision = nextRange(currentStart, nextCursorEnd);
        if (decision.kind === "stop") {
          currentStart = batchLowest;
          cursorEnd = nextCursorEnd;
          break;
        }
        currentStart = decision.startOrdinal;
      }
      if (!page.hasMore) {
        throw STALLED_HISTORY;
      }
    }
    cursorEnd = nextCursorEnd;
  }

  const finalExpected = endOrdinal - currentStart + 1;
  if (cursorEnd >= currentStart || collected.size !== finalExpected) {
    throw STALLED_HISTORY;
  }

  const items: Item[] = [];
  for (let ord = currentStart; ord <= endOrdinal; ord++) {
    const item = collected.get(ord);
    if (!item) throw HISTORY_WORK_MISMATCH;
    items.push(item);
  }
  return items;
}

/**
 * Fetches `[chunk.startOrdinal, chunk.endOrdinal]` from `thread.history` with `toolOutput: "defer"` using
 * backward cursor stepping (`beforeOrdinal: cursorEnd + 1`) so Host byte-budget truncation completes cleanly
 * across multiple batches. Validates thread, turn, item kind, request absence, boundaries, and strict ordinal
 * contiguity to prevent stale reads across rollbacks. Returns `null` if aborted before completion.
 */
export async function fetchHistoryWorkChunk(
  chunk: HistoryWorkChunkDescriptor,
  fetchHistory: (query: ThreadHistoryQuery) => Promise<ThreadHistory>,
  shouldAbort?: () => boolean,
): Promise<{ readonly items: readonly Item[]; readonly bytes: number } | null> {
  if (
    chunk.endOrdinal < chunk.startOrdinal ||
    chunk.startOrdinal <= chunk.runFirstOrdinal ||
    chunk.endOrdinal >= chunk.runLastOrdinal
  ) {
    throw HISTORY_WORK_MISMATCH;
  }

  const items = await readHistoryOrdinalRange({
    threadId: chunk.threadId,
    startOrdinal: chunk.startOrdinal,
    endOrdinal: chunk.endOrdinal,
    toolOutput: "defer",
    fetchHistory,
    validateItem: (item) => isValidInteriorItem(item, chunk),
    shouldAbort,
  });
  if (items === null) return null;

  let bytes = 0;
  for (const item of items) bytes += estimateItemBytes(item);
  return { items, bytes };
}

interface FetchedToolOutput {
  readonly target: ToolOutputTarget;
  readonly output: string;
  readonly bytes: number;
}

async function fetchToolOutputBatch(
  threadId: string,
  targets: readonly ToolOutputTarget[],
  fetchHistory: (query: ThreadHistoryQuery) => Promise<ThreadHistory>,
  shouldAbort?: () => boolean,
  isTargetActive?: (target: ToolOutputTarget) => boolean,
): Promise<readonly FetchedToolOutput[] | null> {
  if (targets.length === 0) return [];
  const startOrdinal = targets[0]!.ordinal;
  if (!Number.isInteger(startOrdinal) || startOrdinal < 1) throw HISTORY_WORK_MISMATCH;
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!;
    if (t.threadId !== threadId || t.ordinal !== startOrdinal + i) {
      throw HISTORY_WORK_MISMATCH;
    }
  }
  const endOrdinal = startOrdinal + targets.length - 1;

  const items = await readHistoryOrdinalRange({
    threadId,
    startOrdinal,
    endOrdinal,
    toolOutput: "full",
    fetchHistory,
    validateItem: (item) => {
      const target = targets[item.ordinal - startOrdinal];
      return target !== undefined && isValidToolOutputItem(item, target);
    },
    shouldAbort,
    nextRange: isTargetActive
      ? (currentStart, nextCursorEnd) => {
          let firstActive: number | null = null;
          let lastActive: number | null = null;
          let activeCount = 0;
          for (let ord = currentStart; ord <= nextCursorEnd; ord++) {
            const target = targets[ord - startOrdinal];
            if (!target || !isTargetActive(target)) continue;
            if (firstActive === null) firstActive = ord;
            lastActive = ord;
            activeCount++;
          }
          if (firstActive !== null && lastActive === nextCursorEnd && activeCount === nextCursorEnd - firstActive + 1) {
            return { kind: "continue", startOrdinal: firstActive };
          }
          return { kind: "stop" };
        }
      : undefined,
  });
  if (items === null) return null;

  return items.map((item) => {
    const target = targets[item.ordinal - startOrdinal];
    if (!target || !isValidToolOutputItem(item, target)) throw HISTORY_WORK_MISMATCH;
    const output = item.output!;
    return { target, output, bytes: estimateOutputBytes(output) };
  });
}

function sameChunkDescriptor(a: HistoryWorkChunkDescriptor, b: HistoryWorkChunkDescriptor): boolean {
  return (
    a.key === b.key &&
    a.threadId === b.threadId &&
    a.turnId === b.turnId &&
    a.runFirstId === b.runFirstId &&
    a.runLastId === b.runLastId &&
    a.runFirstOrdinal === b.runFirstOrdinal &&
    a.runLastOrdinal === b.runLastOrdinal &&
    a.startOrdinal === b.startOrdinal &&
    a.endOrdinal === b.endOrdinal
  );
}

function sameOutputTarget(a: ToolOutputTarget, b: ToolOutputTarget): boolean {
  return a.id === b.id && a.threadId === b.threadId && a.turnId === b.turnId && a.ordinal === b.ordinal;
}

export interface HistoryWorkDetailStoreOptions {
  readonly threadId: string;
  readonly fetchHistory: (query: ThreadHistoryQuery) => Promise<ThreadHistory>;
  readonly getPressure: () => MemoryPressureLevel;
  readonly isForbiddenError: (error: unknown) => boolean;
  readonly onStateChange?: () => void;
  readonly schedule?: (fn: () => void) => void;
}

export type ToolOutputTarget = Pick<Item, "id" | "threadId" | "turnId" | "ordinal">;
export type ToolOutputState =
  | Exclude<HistoryWorkChunkState, { status: "ready" }>
  | { readonly status: "ready"; readonly output: string };

export interface HistoryWorkDetailStore {
  getChunkState(key: string): HistoryWorkChunkState;
  syncRows(rows: readonly HistoryWorkRow<unknown>[], foldKey: string): void;
  releaseFold(foldKey: string, dropLoaded: boolean): void;
  mountChunk(chunk: HistoryWorkChunkDescriptor): void;
  unmountChunk(key: string): void;
  setViewableChunks(keys: readonly string[], foldKey: string): void;
  retryChunk(key: string): void;
  getOutputState(itemId: string): ToolOutputState;
  mountOutputs(targets: readonly ToolOutputTarget[]): (dropLoaded: boolean) => void;
  retryOutputs(itemIds: readonly string[]): void;
  setActive(active: boolean): void;
  setGlobalForbidden(forbidden: boolean, error?: unknown): void;
  onOrchestrationEvent(event: OrchestrationEvent | UnknownEvent): void;
  onReset(): void;
  onClear(): void;
  trim(level?: MemoryPressureLevel): void;
  estimatedBytes(): number;
  loadedCount(): number;
  inFlightCount(): number;
  dispose(): void;
}

type ErrorState = Extract<HistoryWorkChunkState, { status: "error" }>;

interface FoldState {
  readonly descriptors: Map<string, HistoryWorkChunkDescriptor>;
  readonly rowOrder: Map<string, number>;
  readonly viewable: Set<string>;
}

interface MountedChunkEntry {
  descriptor: HistoryWorkChunkDescriptor;
  // A prefetched neighbour may not fit alongside visible/in-use entries.
  // Once evicted, wait for actual visibility or a fresh mount before fetching again.
  evicted: boolean;
}

interface OutputDemandEntry {
  target: ToolOutputTarget;
  readonly handles: Set<number>;
  owningChunkDropped: boolean;
}

type ResidentEntry =
  | {
      readonly kind: "chunk";
      readonly key: string;
      readonly descriptor: HistoryWorkChunkDescriptor;
      readonly state: Extract<HistoryWorkChunkState, { status: "ready" }>;
      readonly bytes: number;
    }
  | {
      readonly kind: "output";
      readonly itemId: string;
      readonly target: ToolOutputTarget;
      readonly state: Extract<ToolOutputState, { status: "ready" }>;
      readonly bytes: number;
    };

interface InFlightChunkEntry {
  readonly token: number;
  readonly generation: number;
  readonly descriptor: HistoryWorkChunkDescriptor;
}

interface InFlightOutputEntry {
  readonly token: number;
  readonly generation: number;
  readonly target: ToolOutputTarget;
}

interface ChunkErrorEntry {
  readonly descriptor: HistoryWorkChunkDescriptor;
  readonly state: ErrorState;
}

interface OutputErrorEntry {
  readonly target: ToolOutputTarget;
  readonly state: ErrorState;
}

type PumpTask =
  | { readonly kind: "chunk"; readonly descriptor: HistoryWorkChunkDescriptor }
  | { readonly kind: "outputs"; readonly targets: readonly ToolOutputTarget[] };

const chunkResidentKey = (key: string) => `c:${key}`;
const outputResidentKey = (itemId: string) => `o:${itemId}`;

/**
 * Demand-driven, pressure-aware, bounded cache & fetch coordinator for one conversation pane's
 * expanded `HistoryWorkList` folds and on-demand deferred tool outputs.
 * - Isolates fold rows and viewability by `foldKey` while sharing byte budget, concurrency, and eviction.
 * - Fetches long-fold chunks with `toolOutput: "defer"` and expanded tool outputs with `toolOutput: "full"`,
 *   auto-batching contiguous demanded ordinals up to 16 without reading unexpanded tools.
 * - Protects currently viewable chunks and actively mounted outputs from eviction thrashing.
 * - Discards late responses on scroll-out, release, hide, rollback, reset, auth loss, or dispose.
 */
export function createHistoryWorkDetailStore(options: HistoryWorkDetailStoreOptions): HistoryWorkDetailStore {
  const schedule = options.schedule ?? ((fn: () => void) => queueMicrotask(fn));
  const folds = new Map<string, FoldState>();
  const mountedChunks = new Map<string, MountedChunkEntry>();
  const outputDemands = new Map<string, OutputDemandEntry>();
  const resident = new Map<string, ResidentEntry>();
  const chunkErrors = new Map<string, ChunkErrorEntry>();
  const outputErrors = new Map<string, OutputErrorEntry>();
  const inFlightChunks = new Map<string, InFlightChunkEntry>();
  const inFlightOutputs = new Map<string, InFlightOutputEntry>();

  let generation = 0;
  let disposed = false;
  let active = true;
  let forbiddenState: ErrorState | null = null;
  let nextToken = 0;
  let nextMountHandle = 0;
  let activeRpcCount = 0;
  let chunkCount = 0;
  let outputCount = 0;
  let totalBytes = 0;
  let pumpScheduled = false;

  const notify = () => {
    if (!disposed) options.onStateChange?.();
  };

  const getLoadedChunk = (key: string) => {
    const entry = resident.get(chunkResidentKey(key));
    return entry?.kind === "chunk" ? entry : undefined;
  };

  const getLoadedOutput = (itemId: string) => {
    const entry = resident.get(outputResidentKey(itemId));
    return entry?.kind === "output" ? entry : undefined;
  };

  const touchResident = (rKey: string) => {
    const entry = resident.get(rKey);
    if (!entry) return;
    resident.delete(rKey);
    resident.set(rKey, entry);
  };

  const setResident = (rKey: string, entry: ResidentEntry) => {
    const prev = resident.get(rKey);
    if (prev) {
      totalBytes = Math.max(0, totalBytes - prev.bytes);
      if (prev.kind === "chunk") chunkCount = Math.max(0, chunkCount - 1);
      else outputCount = Math.max(0, outputCount - 1);
      resident.delete(rKey);
    }
    resident.set(rKey, entry);
    totalBytes += entry.bytes;
    if (entry.kind === "chunk") chunkCount++;
    else outputCount++;
  };

  const deleteResident = (rKey: string): boolean => {
    const entry = resident.get(rKey);
    if (!entry) return false;
    resident.delete(rKey);
    totalBytes = Math.max(0, totalBytes - entry.bytes);
    if (entry.kind === "chunk") {
      chunkCount = Math.max(0, chunkCount - 1);
      for (const item of entry.state.items) {
        const demand = outputDemands.get(item.id);
        if (demand && sameOutputTarget(demand.target, item)) {
          demand.owningChunkDropped = true;
          continue;
        }
        const outKey = outputResidentKey(item.id);
        const out = resident.get(outKey);
        if (out?.kind === "output" && sameOutputTarget(out.target, item)) {
          deleteResident(outKey);
        }
      }
    } else {
      outputCount = Math.max(0, outputCount - 1);
    }
    return true;
  };

  const findChunkOwner = (key: string): { fold: FoldState; desc: HistoryWorkChunkDescriptor } | undefined => {
    for (const fold of folds.values()) {
      const desc = fold.descriptors.get(key);
      if (desc) return { fold, desc };
    }
    return undefined;
  };

  const getChunkDescriptor = (key: string): HistoryWorkChunkDescriptor | undefined =>
    findChunkOwner(key)?.desc ?? mountedChunks.get(key)?.descriptor;

  const isChunkViewable = (key: string): boolean => {
    for (const fold of folds.values()) {
      if (fold.viewable.has(key)) return true;
    }
    return false;
  };

  const hasAnyDemand = (): boolean => {
    if (mountedChunks.size > 0 || outputDemands.size > 0) return true;
    for (const fold of folds.values()) {
      if (fold.viewable.size > 0) return true;
    }
    return false;
  };

  const foldViewableCenter = (fold: FoldState): number => {
    if (fold.viewable.size === 0) return 0;
    let sum = 0;
    let count = 0;
    for (const key of fold.viewable) {
      const idx = fold.rowOrder.get(key);
      if (idx !== undefined) {
        sum += idx;
        count++;
      }
    }
    return count > 0 ? sum / count : 0;
  };

  const chunkHasResidentOutput = (entry: Extract<ResidentEntry, { kind: "chunk" }>): boolean =>
    entry.state.items.some((item) => {
      const out = getLoadedOutput(item.id);
      return out !== undefined && sameOutputTarget(out.target, item);
    });

  const evict = (level: MemoryPressureLevel = options.getPressure()): boolean => {
    const limits = historyWorkLimitsForPressure(level);
    const maxOutputs = limits.maxChunks * OUTPUT_COUNT_MULTIPLIER;
    const withinBudget = () =>
      totalBytes <= limits.maxBytes && chunkCount <= limits.maxChunks && outputCount <= maxOutputs;
    if (withinBudget()) return false;

    let changed = false;

    const evictOverscanChunks = (withOutputs: boolean) => {
      if (totalBytes <= limits.maxBytes && chunkCount <= limits.maxChunks) return;
      const overscan: Array<{ rKey: string; key: string; distance: number }> = [];
      for (const [rKey, entry] of resident) {
        if (entry.kind !== "chunk" || isChunkViewable(entry.key)) continue;
        const owner = findChunkOwner(entry.key);
        if (!owner || owner.fold.viewable.size === 0) continue;
        if (chunkHasResidentOutput(entry) !== withOutputs) continue;
        const order = owner.fold.rowOrder.get(entry.key) ?? 0;
        overscan.push({ rKey, key: entry.key, distance: Math.abs(order - foldViewableCenter(owner.fold)) });
      }
      overscan.sort((a, b) => b.distance - a.distance);
      for (const candidate of overscan) {
        if (totalBytes <= limits.maxBytes && chunkCount <= limits.maxChunks) break;
        const mounted = mountedChunks.get(candidate.key);
        if (mounted) mounted.evicted = true;
        if (deleteResident(candidate.rKey)) changed = true;
      }
    };

    // Pass 1: evict cold unmounted chunks (no cached expanded output) oldest-first.
    if (totalBytes > limits.maxBytes || chunkCount > limits.maxChunks) {
      for (const [rKey, entry] of Array.from(resident.entries())) {
        if (totalBytes <= limits.maxBytes && chunkCount <= limits.maxChunks) break;
        if (entry.kind !== "chunk" || mountedChunks.has(entry.key) || isChunkViewable(entry.key)) continue;
        if (chunkHasResidentOutput(entry)) continue;
        if (deleteResident(rKey)) changed = true;
      }
    }

    // Pass 2: evict cold mounted overscan chunks farthest from their fold's viewport before touching warm output chunks.
    evictOverscanChunks(false);

    // Pass 3: evict unmounted outputs and output-bearing unmounted chunks oldest-first (deleteResident cascades interior outputs).
    if (!withinBudget()) {
      for (const [rKey, entry] of Array.from(resident.entries())) {
        if (withinBudget()) break;
        if (!resident.has(rKey)) continue;
        if (entry.kind === "chunk") {
          if (mountedChunks.has(entry.key) || isChunkViewable(entry.key)) continue;
          if (totalBytes <= limits.maxBytes && chunkCount <= limits.maxChunks) continue;
        } else {
          if (outputDemands.has(entry.itemId)) continue;
          if (totalBytes <= limits.maxBytes && outputCount <= maxOutputs) continue;
        }
        if (deleteResident(rKey)) changed = true;
      }
    }

    // Pass 4: if still over chunk/byte limits, evict output-bearing overscan chunks farthest-first.
    evictOverscanChunks(true);

    return changed;
  };

  const isChunkEligible = (key: string): HistoryWorkChunkDescriptor | null => {
    if (resident.has(chunkResidentKey(key)) || chunkErrors.has(key) || inFlightChunks.has(key)) return null;
    return getChunkDescriptor(key) ?? null;
  };

  const isOutputEligible = (itemId: string): ToolOutputTarget | null => {
    if (resident.has(outputResidentKey(itemId)) || outputErrors.has(itemId) || inFlightOutputs.has(itemId)) {
      return null;
    }
    return outputDemands.get(itemId)?.target ?? null;
  };

  const pickNextOutputBatch = (): ToolOutputTarget[] | null => {
    let seed: ToolOutputTarget | null = null;
    const validByOrdinal = new Map<number, ToolOutputTarget>();

    for (const itemId of outputDemands.keys()) {
      const target = isOutputEligible(itemId);
      if (!target) continue;
      if (seed === null) seed = target;
      if (target.threadId === options.threadId && Number.isInteger(target.ordinal) && target.ordinal >= 1) {
        if (!validByOrdinal.has(target.ordinal)) validByOrdinal.set(target.ordinal, target);
      }
    }
    if (seed === null) return null;
    if (
      seed.threadId !== options.threadId ||
      !Number.isInteger(seed.ordinal) ||
      seed.ordinal < 1 ||
      validByOrdinal.get(seed.ordinal)?.id !== seed.id
    ) {
      return [seed];
    }

    const batch: ToolOutputTarget[] = [seed];
    let high = seed.ordinal;
    while (batch.length < TOOL_OUTPUT_BATCH_MAX) {
      const next = validByOrdinal.get(high + 1);
      if (!next) break;
      batch.push(next);
      high++;
    }
    let low = seed.ordinal;
    while (batch.length < TOOL_OUTPUT_BATCH_MAX) {
      const prev = validByOrdinal.get(low - 1);
      if (!prev) break;
      batch.unshift(prev);
      low--;
    }
    return batch;
  };

  const pickNextTask = (limits: HistoryWorkBudgetLimits): PumpTask | null => {
    // Priority 1: currently viewable chunks in top-to-bottom order.
    let bestViewable: { desc: HistoryWorkChunkDescriptor; order: number } | null = null;
    for (const fold of folds.values()) {
      for (const key of fold.viewable) {
        const desc = isChunkEligible(key);
        if (!desc) continue;
        const order = fold.rowOrder.get(key) ?? Number.MAX_SAFE_INTEGER;
        if (!bestViewable || order < bestViewable.order) bestViewable = { desc, order };
      }
    }
    if (bestViewable) return { kind: "chunk", descriptor: bestViewable.desc };

    // Priority 2: actively mounted deferred tool outputs (contiguous auto-batch <= 16).
    const outputBatch = pickNextOutputBatch();
    if (outputBatch) return { kind: "outputs", targets: outputBatch };

    // Priority 3: initial-mount chunks whose fold has not yet reported viewability.
    let bestInitialMount: { desc: HistoryWorkChunkDescriptor; order: number } | null = null;
    for (const [key, entry] of mountedChunks) {
      if (entry.evicted) continue;
      const owner = findChunkOwner(key);
      if (owner && owner.fold.viewable.size > 0) continue;
      const desc = isChunkEligible(key);
      if (!desc) continue;
      const order = owner?.fold.rowOrder.get(key) ?? Number.MAX_SAFE_INTEGER;
      if (!bestInitialMount || order < bestInitialMount.order) bestInitialMount = { desc, order };
    }
    if (bestInitialMount) return { kind: "chunk", descriptor: bestInitialMount.desc };

    // Priority 4: overscan chunk prefetch strictly while under shared byte & chunk headroom.
    if (
      !limits.allowOverscanPrefetch ||
      totalBytes >= limits.maxBytes ||
      chunkCount + inFlightChunks.size >= limits.maxChunks
    ) {
      return null;
    }
    let bestOverscan: { desc: HistoryWorkChunkDescriptor; distance: number; order: number } | null = null;
    for (const [key, entry] of mountedChunks) {
      if (entry.evicted || isChunkViewable(key)) continue;
      const owner = findChunkOwner(key);
      if (!owner || owner.fold.viewable.size === 0) continue;
      const desc = isChunkEligible(key);
      if (!desc) continue;
      const order = owner.fold.rowOrder.get(key) ?? Number.MAX_SAFE_INTEGER;
      const distance = Math.abs(order - foldViewableCenter(owner.fold));
      if (
        !bestOverscan ||
        distance < bestOverscan.distance ||
        (distance === bestOverscan.distance && order < bestOverscan.order)
      ) {
        bestOverscan = { desc, distance, order };
      }
    }
    return bestOverscan ? { kind: "chunk", descriptor: bestOverscan.desc } : null;
  };

  const runRpcTask = <T>(
    isAborted: () => boolean,
    execute: () => Promise<T | null>,
    commit: (result: T) => boolean,
    fail: (error: unknown) => void,
    cleanupStaleInFlight: () => boolean,
  ) => {
    activeRpcCount++;
    void (async () => {
      let committed = false;
      try {
        const result = await execute();
        if (result === null || isAborted()) return;
        committed = commit(result);
      } catch (error) {
        if (isAborted()) return;
        if (options.isForbiddenError(error)) {
          setGlobalForbidden(true, error);
        } else {
          fail(error);
        }
      } finally {
        activeRpcCount = Math.max(0, activeRpcCount - 1);
        const cleaned = cleanupStaleInFlight();
        if (committed || cleaned) notify();
        if (!disposed && active && forbiddenState === null) schedulePump();
      }
    })();
  };

  const startChunkTask = (candidate: HistoryWorkChunkDescriptor) => {
    const key = candidate.key;
    const token = ++nextToken;
    const gen = generation;
    inFlightChunks.set(key, { token, generation: gen, descriptor: candidate });

    const isAborted = (): boolean => {
      if (disposed || !active || forbiddenState !== null || generation !== gen) return true;
      const entry = inFlightChunks.get(key);
      if (!entry || entry.token !== token) return true;
      return !mountedChunks.has(key) && !isChunkViewable(key);
    };

    runRpcTask(
      isAborted,
      () => fetchHistoryWorkChunk(candidate, options.fetchHistory, isAborted),
      (result) => {
        if (inFlightChunks.get(key)?.token === token) inFlightChunks.delete(key);
        setResident(chunkResidentKey(key), {
          kind: "chunk",
          key,
          descriptor: candidate,
          state: { status: "ready", items: result.items, bytes: result.bytes },
          bytes: result.bytes,
        });
        for (const item of result.items) {
          const demand = outputDemands.get(item.id);
          if (demand && sameOutputTarget(demand.target, item)) demand.owningChunkDropped = false;
        }
        chunkErrors.delete(key);
        evict();
        return true;
      },
      (error) => {
        if (inFlightChunks.get(key)?.token === token) inFlightChunks.delete(key);
        chunkErrors.set(key, { descriptor: candidate, state: { status: "error", error, forbidden: false } });
        notify();
      },
      () => {
        if (inFlightChunks.get(key)?.token !== token) return false;
        inFlightChunks.delete(key);
        return true;
      },
    );
  };

  const startOutputBatchTask = (targets: readonly ToolOutputTarget[]) => {
    const token = ++nextToken;
    const gen = generation;
    for (const target of targets) {
      inFlightOutputs.set(target.id, { token, generation: gen, target });
    }

    const isTargetActive = (target: ToolOutputTarget): boolean => {
      const entry = inFlightOutputs.get(target.id);
      if (!entry || entry.token !== token) return false;
      const demand = outputDemands.get(target.id);
      return demand !== undefined && sameOutputTarget(demand.target, target);
    };

    const isBatchAborted = (): boolean => {
      if (disposed || !active || forbiddenState !== null || generation !== gen) return true;
      return !targets.some(isTargetActive);
    };

    runRpcTask(
      isBatchAborted,
      () => fetchToolOutputBatch(options.threadId, targets, options.fetchHistory, isBatchAborted, isTargetActive),
      (results) => {
        let changed = false;
        for (const res of results) {
          if (!isTargetActive(res.target)) continue;
          inFlightOutputs.delete(res.target.id);
          setResident(outputResidentKey(res.target.id), {
            kind: "output",
            itemId: res.target.id,
            target: res.target,
            state: { status: "ready", output: res.output },
            bytes: res.bytes,
          });
          outputErrors.delete(res.target.id);
          changed = true;
        }
        if (changed) evict();
        return changed;
      },
      (error) => {
        let changed = false;
        for (const target of targets) {
          if (!isTargetActive(target)) continue;
          inFlightOutputs.delete(target.id);
          outputErrors.set(target.id, { target, state: { status: "error", error, forbidden: false } });
          changed = true;
        }
        if (changed) notify();
      },
      () => {
        let cleared = false;
        for (const target of targets) {
          if (inFlightOutputs.get(target.id)?.token === token) {
            inFlightOutputs.delete(target.id);
            cleared = true;
          }
        }
        return cleared;
      },
    );
  };

  const pump = () => {
    pumpScheduled = false;
    if (disposed || !active || forbiddenState !== null) return;
    const limits = historyWorkLimitsForPressure(options.getPressure());
    let startedAny = false;

    while (activeRpcCount < limits.maxConcurrent) {
      const task = pickNextTask(limits);
      if (!task) break;
      startedAny = true;
      if (task.kind === "chunk") startChunkTask(task.descriptor);
      else startOutputBatchTask(task.targets);
    }

    if (startedAny) notify();
  };

  const schedulePump = () => {
    if (disposed || !active || forbiddenState !== null || pumpScheduled) return;
    pumpScheduled = true;
    schedule(pump);
  };

  const clearResident = (clearDemand: boolean, extraChanged = false) => {
    generation++;
    const hadState =
      extraChanged ||
      resident.size > 0 ||
      chunkErrors.size > 0 ||
      outputErrors.size > 0 ||
      inFlightChunks.size > 0 ||
      inFlightOutputs.size > 0;
    resident.clear();
    chunkErrors.clear();
    outputErrors.clear();
    inFlightChunks.clear();
    inFlightOutputs.clear();
    chunkCount = 0;
    outputCount = 0;
    totalBytes = 0;
    if (clearDemand) {
      mountedChunks.clear();
      outputDemands.clear();
      for (const fold of folds.values()) fold.viewable.clear();
    } else {
      for (const entry of mountedChunks.values()) entry.evicted = false;
    }
    if (hadState) notify();
  };

  const setGlobalForbidden = (forbidden: boolean, error?: unknown) => {
    if (forbidden) {
      const resolvedError = error ?? deferredError("errors.code.forbidden");
      if (forbiddenState !== null && forbiddenState.error === resolvedError) return;
      forbiddenState = {
        status: "error",
        error: resolvedError,
        forbidden: true,
      };
      generation++;
      resident.clear();
      chunkErrors.clear();
      outputErrors.clear();
      inFlightChunks.clear();
      inFlightOutputs.clear();
      chunkCount = 0;
      outputCount = 0;
      totalBytes = 0;
      notify();
      return;
    }
    if (forbiddenState !== null) {
      forbiddenState = null;
      chunkErrors.clear();
      outputErrors.clear();
      notify();
      if (active && hasAnyDemand()) schedulePump();
    }
  };

  const invalidateChunkKey = (key: string): boolean => {
    let changed = false;
    if (deleteResident(chunkResidentKey(key))) changed = true;
    if (inFlightChunks.delete(key)) changed = true;
    if (chunkErrors.delete(key)) changed = true;
    return changed;
  };

  const invalidateOutputKey = (itemId: string): boolean => {
    let changed = false;
    if (deleteResident(outputResidentKey(itemId))) changed = true;
    if (inFlightOutputs.delete(itemId)) changed = true;
    if (outputErrors.delete(itemId)) changed = true;
    return changed;
  };

  return {
    getChunkState(key) {
      if (forbiddenState !== null) return forbiddenState;
      const ready = getLoadedChunk(key);
      if (ready) return ready.state;
      if (inFlightChunks.has(key)) return LOADING_STATE;
      const failed = chunkErrors.get(key);
      if (failed) return failed.state;
      return IDLE_STATE;
    },

    syncRows(rows, foldKey) {
      if (disposed) return;
      const prevFold = folds.get(foldKey);
      const nextDescriptors = new Map<string, HistoryWorkChunkDescriptor>();
      const nextOrder = new Map<string, number>();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (row.kind !== "chunk") continue;
        nextDescriptors.set(row.key, row);
        nextOrder.set(row.key, i);
      }

      const nextViewable = new Set<string>();
      if (prevFold) {
        for (const key of prevFold.viewable) {
          if (nextDescriptors.has(key)) nextViewable.add(key);
        }
      }
      folds.set(foldKey, { descriptors: nextDescriptors, rowOrder: nextOrder, viewable: nextViewable });

      let changed = false;

      // Drop chunks removed from this fold when no other fold still owns them.
      if (prevFold) {
        for (const key of prevFold.descriptors.keys()) {
          if (nextDescriptors.has(key) || findChunkOwner(key)) continue;
          mountedChunks.delete(key);
          if (invalidateChunkKey(key)) changed = true;
        }
      }

      // Invalidate any cached/in-flight/errored/mounted entry whose descriptor metadata changed.
      for (const [key, nextDesc] of nextDescriptors) {
        const loaded = getLoadedChunk(key);
        if (loaded && !sameChunkDescriptor(loaded.descriptor, nextDesc)) {
          if (deleteResident(chunkResidentKey(key))) changed = true;
        }
        const flying = inFlightChunks.get(key);
        if (flying && !sameChunkDescriptor(flying.descriptor, nextDesc)) {
          inFlightChunks.delete(key);
          changed = true;
        }
        const err = chunkErrors.get(key);
        if (err && !sameChunkDescriptor(err.descriptor, nextDesc)) {
          chunkErrors.delete(key);
          changed = true;
        }
        const mounted = mountedChunks.get(key);
        if (mounted && !sameChunkDescriptor(mounted.descriptor, nextDesc)) {
          mounted.descriptor = nextDesc;
          mounted.evicted = false;
        }
      }

      if (evict()) changed = true;
      if (changed) notify();
      if (active && forbiddenState === null && hasAnyDemand()) {
        schedulePump();
      }
    },

    releaseFold(foldKey, dropLoaded) {
      if (disposed) return;
      const fold = folds.get(foldKey);
      if (!fold) return;
      folds.delete(foldKey);

      let changed = false;
      for (const key of fold.descriptors.keys()) {
        if (findChunkOwner(key)) continue;
        mountedChunks.delete(key);
        if (inFlightChunks.delete(key)) changed = true;
        if (chunkErrors.delete(key)) changed = true;
        if (dropLoaded && deleteResident(chunkResidentKey(key))) changed = true;
      }

      if (!dropLoaded && evict()) changed = true;
      if (changed) {
        notify();
        if (active && forbiddenState === null && hasAnyDemand()) schedulePump();
      }
    },

    mountChunk(chunk) {
      if (disposed) return;
      const loaded = getLoadedChunk(chunk.key);
      let changed = false;
      if (loaded && !sameChunkDescriptor(loaded.descriptor, chunk)) {
        if (deleteResident(chunkResidentKey(chunk.key))) changed = true;
      }
      const flying = inFlightChunks.get(chunk.key);
      if (flying && !sameChunkDescriptor(flying.descriptor, chunk)) {
        inFlightChunks.delete(chunk.key);
        changed = true;
      }
      const err = chunkErrors.get(chunk.key);
      if (err && !sameChunkDescriptor(err.descriptor, chunk)) {
        chunkErrors.delete(chunk.key);
        changed = true;
      }

      mountedChunks.set(chunk.key, { descriptor: chunk, evicted: false });
      if (changed) notify();
      if (!active) return;
      if (getLoadedChunk(chunk.key)) {
        touchResident(chunkResidentKey(chunk.key));
        return;
      }
      schedulePump();
    },

    unmountChunk(key) {
      if (disposed) return;
      mountedChunks.delete(key);
      for (const fold of folds.values()) fold.viewable.delete(key);
      let changed = false;
      if (inFlightChunks.delete(key)) changed = true;
      const err = chunkErrors.get(key);
      if (err && !err.state.forbidden) {
        chunkErrors.delete(key);
        changed = true;
      }
      if (evict()) changed = true;
      if (changed) notify();
    },

    setViewableChunks(keys, foldKey) {
      if (disposed || !active) return;
      const fold = folds.get(foldKey);
      if (!fold) return;
      fold.viewable.clear();
      for (const key of keys) {
        if (!fold.descriptors.has(key)) continue;
        fold.viewable.add(key);
        const mounted = mountedChunks.get(key);
        if (mounted) mounted.evicted = false;
        if (resident.has(chunkResidentKey(key))) touchResident(chunkResidentKey(key));
      }
      if (evict()) notify();
      if (fold.viewable.size > 0) schedulePump();
    },

    retryChunk(key) {
      if (disposed || !active || forbiddenState !== null) return;
      const err = chunkErrors.get(key);
      if (err?.state.forbidden) return;
      if (chunkErrors.delete(key)) notify();
      schedulePump();
    },

    getOutputState(itemId) {
      if (forbiddenState !== null) return forbiddenState;
      const ready = getLoadedOutput(itemId);
      if (ready) return ready.state;
      if (inFlightOutputs.has(itemId)) return LOADING_STATE;
      const failed = outputErrors.get(itemId);
      if (failed) return failed.state;
      return IDLE_STATE;
    },

    mountOutputs(targets) {
      if (disposed || targets.length === 0) return () => {};
      const handleId = ++nextMountHandle;
      const uniqueTargets = new Map<string, ToolOutputTarget>();
      for (const target of targets) uniqueTargets.set(target.id, target);

      let changed = false;
      let needsFetch = false;
      for (const target of uniqueTargets.values()) {
        const existingDemand = outputDemands.get(target.id);
        if (existingDemand) {
          existingDemand.handles.add(handleId);
          if (!sameOutputTarget(existingDemand.target, target)) {
            existingDemand.target = target;
            existingDemand.owningChunkDropped = false;
            if (invalidateOutputKey(target.id)) changed = true;
          }
        } else {
          outputDemands.set(target.id, { target, handles: new Set([handleId]), owningChunkDropped: false });
        }

        const loaded = getLoadedOutput(target.id);
        if (loaded && !sameOutputTarget(loaded.target, target)) {
          if (deleteResident(outputResidentKey(target.id))) changed = true;
        }
        const flying = inFlightOutputs.get(target.id);
        if (flying && !sameOutputTarget(flying.target, target)) {
          inFlightOutputs.delete(target.id);
          changed = true;
        }
        const err = outputErrors.get(target.id);
        if (err && !sameOutputTarget(err.target, target)) {
          outputErrors.delete(target.id);
          changed = true;
        }

        if (getLoadedOutput(target.id)) {
          touchResident(outputResidentKey(target.id));
        } else if (!inFlightOutputs.has(target.id) && !outputErrors.has(target.id)) {
          needsFetch = true;
        }
      }

      if (changed) notify();
      if (active && forbiddenState === null && needsFetch) schedulePump();

      let released = false;
      const ids = Array.from(uniqueTargets.keys());
      return (dropLoaded: boolean) => {
        if (released || disposed) return;
        released = true;
        let releaseChanged = false;
        for (const itemId of ids) {
          const demand = outputDemands.get(itemId);
          if (!demand || !demand.handles.delete(handleId)) continue;
          if (demand.handles.size > 0) continue;
          outputDemands.delete(itemId);
          if (inFlightOutputs.delete(itemId)) releaseChanged = true;
          const err = outputErrors.get(itemId);
          if (err && !err.state.forbidden) {
            outputErrors.delete(itemId);
            releaseChanged = true;
          }
          if ((dropLoaded || demand.owningChunkDropped) && deleteResident(outputResidentKey(itemId))) {
            releaseChanged = true;
          }
        }
        if (!dropLoaded && evict()) releaseChanged = true;
        if (releaseChanged) {
          notify();
          if (active && forbiddenState === null && hasAnyDemand()) schedulePump();
        }
      };
    },

    retryOutputs(itemIds) {
      if (disposed || !active || forbiddenState !== null || itemIds.length === 0) return;
      let changed = false;
      for (const itemId of itemIds) {
        const err = outputErrors.get(itemId);
        if (err && !err.state.forbidden) {
          outputErrors.delete(itemId);
          changed = true;
        }
      }
      if (changed) notify();
      if (itemIds.some((itemId) => outputDemands.has(itemId))) schedulePump();
    },

    setActive(nextActive) {
      if (disposed || active === nextActive) return;
      active = nextActive;
      if (!active) {
        for (const fold of folds.values()) fold.viewable.clear();
        clearResident(false);
      } else if (forbiddenState === null && hasAnyDemand()) {
        schedulePump();
      }
    },

    setGlobalForbidden,

    onOrchestrationEvent(event) {
      if (disposed || event.type === "unknown") return;
      if (event.type === "thread.deleted") {
        if (event.payload.threadId === options.threadId) clearResident(true);
        return;
      }
      if (event.type === "thread.rolledBack") {
        if (event.payload.threadId !== options.threadId) return;
        const fromOrdinal = event.payload.fromOrdinal;
        const hitsChunk = (desc: HistoryWorkChunkDescriptor) =>
          desc.runLastOrdinal >= fromOrdinal || desc.endOrdinal >= fromOrdinal;
        let changed = false;

        for (const fold of folds.values()) {
          for (const [key, desc] of Array.from(fold.descriptors.entries())) {
            if (!hitsChunk(desc)) continue;
            fold.descriptors.delete(key);
            fold.rowOrder.delete(key);
            fold.viewable.delete(key);
            mountedChunks.delete(key);
            if (invalidateChunkKey(key)) changed = true;
          }
        }
        for (const [key, entry] of Array.from(mountedChunks.entries())) {
          if (hitsChunk(entry.descriptor)) {
            mountedChunks.delete(key);
            if (invalidateChunkKey(key)) changed = true;
          }
        }
        for (const [rKey, entry] of Array.from(resident.entries())) {
          if (entry.kind === "chunk" ? hitsChunk(entry.descriptor) : entry.target.ordinal >= fromOrdinal) {
            if (deleteResident(rKey)) changed = true;
          }
        }
        for (const [key, entry] of Array.from(inFlightChunks.entries())) {
          if (hitsChunk(entry.descriptor)) {
            inFlightChunks.delete(key);
            changed = true;
          }
        }
        for (const [key, entry] of Array.from(chunkErrors.entries())) {
          if (hitsChunk(entry.descriptor)) {
            chunkErrors.delete(key);
            changed = true;
          }
        }
        for (const [itemId, entry] of Array.from(outputDemands.entries())) {
          if (entry.target.ordinal >= fromOrdinal) {
            outputDemands.delete(itemId);
            if (invalidateOutputKey(itemId)) changed = true;
          }
        }
        for (const [itemId, entry] of Array.from(inFlightOutputs.entries())) {
          if (entry.target.ordinal >= fromOrdinal) {
            inFlightOutputs.delete(itemId);
            changed = true;
          }
        }
        for (const [itemId, entry] of Array.from(outputErrors.entries())) {
          if (entry.target.ordinal >= fromOrdinal) {
            outputErrors.delete(itemId);
            changed = true;
          }
        }
        if (changed) notify();
        return;
      }
      if (event.type === "item.recorded") {
        const item = event.payload.item;
        if (item.threadId !== options.threadId) return;
        let changed = false;

        for (const [rKey, entry] of Array.from(resident.entries())) {
          if (entry.kind === "chunk") {
            if (item.ordinal >= entry.descriptor.startOrdinal && item.ordinal <= entry.descriptor.endOrdinal) {
              if (deleteResident(rKey)) changed = true;
            }
          } else if (entry.itemId === item.id || entry.target.ordinal === item.ordinal) {
            if (deleteResident(rKey)) changed = true;
          }
        }
        for (const [key, entry] of Array.from(inFlightChunks.entries())) {
          if (item.ordinal >= entry.descriptor.startOrdinal && item.ordinal <= entry.descriptor.endOrdinal) {
            inFlightChunks.delete(key);
            changed = true;
          }
        }
        for (const [key, entry] of Array.from(chunkErrors.entries())) {
          if (item.ordinal >= entry.descriptor.startOrdinal && item.ordinal <= entry.descriptor.endOrdinal) {
            chunkErrors.delete(key);
            changed = true;
          }
        }
        for (const [itemId, entry] of Array.from(inFlightOutputs.entries())) {
          if (itemId === item.id || entry.target.ordinal === item.ordinal) {
            inFlightOutputs.delete(itemId);
            changed = true;
          }
        }
        for (const [itemId, entry] of Array.from(outputErrors.entries())) {
          if (itemId === item.id || entry.target.ordinal === item.ordinal) {
            outputErrors.delete(itemId);
            changed = true;
          }
        }
        if (changed) {
          notify();
          if (active && forbiddenState === null && hasAnyDemand()) schedulePump();
        }
      }
    },

    onReset() {
      if (disposed) return;
      clearResident(false);
      if (active && forbiddenState === null && hasAnyDemand()) {
        schedulePump();
      }
    },

    onClear() {
      if (disposed) return;
      const hadForbidden = forbiddenState !== null;
      forbiddenState = null;
      clearResident(true, hadForbidden);
    },

    trim(level) {
      if (disposed) return;
      if (evict(level)) notify();
    },

    estimatedBytes: () => totalBytes,
    loadedCount: () => resident.size,
    inFlightCount: () => activeRpcCount,

    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      folds.clear();
      mountedChunks.clear();
      outputDemands.clear();
      resident.clear();
      chunkErrors.clear();
      outputErrors.clear();
      inFlightChunks.clear();
      inFlightOutputs.clear();
      chunkCount = 0;
      outputCount = 0;
      totalBytes = 0;
    },
  };
}
