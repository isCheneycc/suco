// Shared ordering for rendered tool folds, local find and reveal. No data fetching here.
import type { Item, TurnChecklist } from "@suco/protocol/client";
import type { ConversationRow, EpisodeStep } from "./conversation.ts";
import type { HistoryWorkRun } from "./historyWorkRuns.ts";

export const EPISODE_CHECKLIST_REVEAL_KEY = "__episode_checklist__";
export const HISTORY_WORK_CHUNK_SIZE = 10;

export interface HistoryWorkChunkDescriptor {
  readonly kind: "chunk";
  readonly key: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly runFirstId: string;
  readonly runLastId: string;
  readonly runFirstOrdinal: number;
  readonly runLastOrdinal: number;
  readonly startOrdinal: number;
  readonly endOrdinal: number;
  readonly count: number;
}

export type HistoryWorkRow<TOuter> =
  | { readonly kind: "outer"; readonly key: string; readonly data: TOuter }
  | HistoryWorkChunkDescriptor;

export type EpisodeWorkOuterEntry =
  | {
      readonly kind: "checklists";
      readonly key: typeof EPISODE_CHECKLIST_REVEAL_KEY;
      readonly checklists: readonly TurnChecklist[];
    }
  | { readonly kind: "step"; readonly key: string; readonly step: EpisodeStep };

export type ToolGroupItemRow = Extract<ConversationRow, { kind: "item" }>;

export function estimateChunkHeight(count: number, compact = true): number {
  const safeCount = Math.max(1, Math.floor(count));
  const pitch = compact ? 32 : 34;
  return Math.max(36, safeCount * pitch - 6);
}

export function estimateWorkListHeight(
  rows: readonly HistoryWorkRow<unknown>[],
  maxHeight: number,
  compact = true,
): number {
  if (rows.length === 0) return Math.min(maxHeight, 96);
  const outerPitch = compact ? 32 : 34;
  let total = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    total += row.kind === "chunk" ? estimateChunkHeight(row.count, compact) : outerPitch;
    if (i > 0) total += 6;
    if (total >= maxHeight) return maxHeight;
  }
  return Math.min(maxHeight, Math.max(96, total));
}

function stepMatchesRun(step: Extract<EpisodeStep, { kind: "tool" }>, runs: readonly HistoryWorkRun[]): boolean {
  const { id, turnId, ordinal } = step.item;
  for (const run of runs) {
    if (id === run.firstId || id === run.lastId) return true;
    if (turnId === run.turnId && ordinal >= run.firstOrdinal && ordinal <= run.lastOrdinal) return true;
  }
  return false;
}

/**
 * Flattens only `command_group` steps that contain a `HistoryWorkRun` endpoint or overlap a run interval,
 * leaving unrelated `command_group` steps and all other steps intact in their original order.
 */
export function flattenEpisodeStepsForRuns(
  steps: readonly EpisodeStep[],
  runs: readonly HistoryWorkRun[] | undefined,
): EpisodeStep[] {
  if (!runs || runs.length === 0) return steps.slice();
  const out: EpisodeStep[] = [];
  for (const step of steps) {
    if (step.kind === "command_group" && step.items.some((item) => stepMatchesRun(item, runs))) {
      out.push(...step.items);
    } else {
      out.push(step);
    }
  }
  return out;
}

/**
 * Splits an inclusive open-interior ordinal range `[rangeStart, rangeEnd]` into chunk descriptors aligned
 * to `chunkSize` boundaries so coalescing neighbouring runs keeps chunk keys stable.
 */
export function splitOrdinalRangeToChunks(
  run: HistoryWorkRun,
  rangeStart: number,
  rangeEnd: number,
  chunkSize = HISTORY_WORK_CHUNK_SIZE,
): HistoryWorkChunkDescriptor[] {
  const size = Math.max(1, Math.floor(chunkSize));
  if (rangeStart > rangeEnd) return [];
  const out: HistoryWorkChunkDescriptor[] = [];
  let start = rangeStart;
  while (start <= rangeEnd) {
    const alignedEnd = Math.floor(start / size) * size + size - 1;
    const end = Math.min(rangeEnd, alignedEnd);
    out.push({
      kind: "chunk",
      key: `workchunk:${run.threadId}:${run.turnId}:${start}:${end}`,
      threadId: run.threadId,
      turnId: run.turnId,
      runFirstId: run.firstId,
      runLastId: run.lastId,
      runFirstOrdinal: run.firstOrdinal,
      runLastOrdinal: run.lastOrdinal,
      startOrdinal: start,
      endOrdinal: end,
      count: end - start + 1,
    });
    start = end + 1;
  }
  return out;
}

interface MatchedRun {
  readonly run: HistoryWorkRun;
  readonly firstIdx: number;
  readonly lastIdx: number;
}

function interleaveWorkRuns<TOuter>(
  entries: readonly TOuter[],
  runs: readonly HistoryWorkRun[] | undefined,
  options: {
    readonly keyOf: (entry: TOuter) => string;
    readonly itemIdOf: (entry: TOuter) => string | null;
    readonly ordinalOf: (entry: TOuter) => { readonly turnId: string; readonly ordinal: number } | null;
    readonly chunkSize: number;
  },
): HistoryWorkRow<TOuter>[] {
  const wrap = (entry: TOuter): HistoryWorkRow<TOuter> => ({
    kind: "outer",
    key: options.keyOf(entry),
    data: entry,
  });
  if (!runs || runs.length === 0 || entries.length === 0) {
    return entries.map(wrap);
  }

  const idToIndex = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const id = options.itemIdOf(entries[i]!);
    if (id !== null && !idToIndex.has(id)) idToIndex.set(id, i);
  }

  const candidates: MatchedRun[] = [];
  for (const run of runs) {
    if (run.firstOrdinal < 1 || run.lastOrdinal <= run.firstOrdinal + 1) continue;
    const firstIdx = idToIndex.get(run.firstId);
    const lastIdx = idToIndex.get(run.lastId);
    if (firstIdx === undefined || lastIdx === undefined || firstIdx >= lastIdx) continue;
    candidates.push({ run, firstIdx, lastIdx });
  }
  if (candidates.length === 0) {
    return entries.map(wrap);
  }

  candidates.sort((a, b) => a.firstIdx - b.firstIdx || a.run.firstOrdinal - b.run.firstOrdinal);
  const byFirstIdx = new Map<number, MatchedRun>();
  let lastAcceptedEnd = -1;
  for (const candidate of candidates) {
    if (candidate.firstIdx <= lastAcceptedEnd) continue;
    byFirstIdx.set(candidate.firstIdx, candidate);
    lastAcceptedEnd = candidate.lastIdx;
  }

  const out: HistoryWorkRow<TOuter>[] = [];
  for (let i = 0; i < entries.length; i++) {
    const matched = byFirstIdx.get(i);
    if (!matched) {
      out.push(wrap(entries[i]!));
      continue;
    }
    const { run, firstIdx, lastIdx } = matched;
    out.push(wrap(entries[firstIdx]!));
    let cursorOrdinal = run.firstOrdinal;
    for (let j = firstIdx + 1; j < lastIdx; j++) {
      const mid = entries[j]!;
      const ord = options.ordinalOf(mid);
      if (ord !== null && ord.turnId === run.turnId && ord.ordinal > cursorOrdinal && ord.ordinal < run.lastOrdinal) {
        if (ord.ordinal > cursorOrdinal + 1) {
          out.push(...splitOrdinalRangeToChunks(run, cursorOrdinal + 1, ord.ordinal - 1, options.chunkSize));
        }
        out.push(wrap(mid));
        cursorOrdinal = ord.ordinal;
      } else {
        out.push(wrap(mid));
      }
    }
    if (run.lastOrdinal > cursorOrdinal + 1) {
      out.push(...splitOrdinalRangeToChunks(run, cursorOrdinal + 1, run.lastOrdinal - 1, options.chunkSize));
    }
    out.push(wrap(entries[lastIdx]!));
    i = lastIdx;
  }
  return out;
}

function episodeStepOrdinal(step: EpisodeStep): { readonly turnId: string; readonly ordinal: number } | null {
  switch (step.kind) {
    case "commentary":
    case "reasoning":
    case "tool":
    case "wake":
      return { turnId: step.item.turnId, ordinal: step.item.ordinal };
    case "request":
      return step.request.turnId !== null ? { turnId: step.request.turnId, ordinal: step.request.ordinal } : null;
    default:
      return null;
  }
}

export function buildEpisodeWorkRows(
  checklists: readonly TurnChecklist[],
  steps: readonly EpisodeStep[],
  runs: readonly HistoryWorkRun[] | undefined,
  chunkSize = HISTORY_WORK_CHUNK_SIZE,
): HistoryWorkRow<EpisodeWorkOuterEntry>[] {
  const flatSteps = flattenEpisodeStepsForRuns(steps, runs);
  const outerEntries: EpisodeWorkOuterEntry[] = [];
  if (checklists.length > 0) {
    outerEntries.push({ kind: "checklists", key: EPISODE_CHECKLIST_REVEAL_KEY, checklists });
  }
  for (const step of flatSteps) {
    outerEntries.push({ kind: "step", key: step.key, step });
  }
  return interleaveWorkRuns(outerEntries, runs, {
    keyOf: (entry) => entry.key,
    itemIdOf: (entry) => (entry.kind === "step" && entry.step.kind === "tool" ? entry.step.item.id : null),
    ordinalOf: (entry) => (entry.kind === "step" ? episodeStepOrdinal(entry.step) : null),
    chunkSize,
  });
}

export function buildToolGroupWorkRows(
  rows: readonly ToolGroupItemRow[],
  runs: readonly HistoryWorkRun[] | undefined,
  chunkSize = HISTORY_WORK_CHUNK_SIZE,
): HistoryWorkRow<ToolGroupItemRow>[] {
  return interleaveWorkRuns(rows, runs, {
    keyOf: (row) => row.key,
    itemIdOf: (row) => (row.item.kind === "tool_call" ? row.item.id : null),
    ordinalOf: (row) => ({ turnId: row.item.turnId, ordinal: row.item.ordinal }),
    chunkSize,
  });
}

export function hasHistoryWorkChunks(rows: readonly HistoryWorkRow<unknown>[]): boolean {
  return rows.some((row) => row.kind === "chunk");
}

export type ReadyChunkItems = (chunkKey: string) => readonly Item[] | undefined;

export function findWorkRevealIndex(
  rows: readonly HistoryWorkRow<EpisodeWorkOuterEntry | ToolGroupItemRow>[],
  targetKey: string,
  readyItems?: ReadyChunkItems,
): number {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind === "chunk") {
      if (readyItems?.(row.key)?.some((item) => item.id === targetKey)) return i;
      continue;
    }
    if (row.key === targetKey) return i;
    if (
      row.data.kind === "step" &&
      row.data.step.kind === "command_group" &&
      row.data.step.items.some((inner) => inner.key === targetKey)
    ) {
      return i;
    }
  }
  return -1;
}
