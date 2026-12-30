// Pure reading-anchor and visible-ordinal helpers shared by `MessageList`, `historyPaging`, and `readingPosition`.
// Strictly uses thread entry ordinals (items, requests, tasks) — never turn ordinals — so anchors and trim bounds
// match `thread.history` (`beforeOrdinal` / `aroundOrdinal` / `afterOrdinal`) and `historyReader` windows.
import { type ConversationRow, type ConversationState, highestOrdinal } from "./conversation.ts";
import { containingWorkRun } from "./historyWorkRuns.ts";
import type { ScrollAnchor } from "./readingPosition.ts";
import { rowContainsKey } from "./rowSpecs.ts";

export interface EntryOrdinalRange {
  readonly min: number;
  readonly max: number;
}

export function stateHasNewer(state: { readonly hasNewer?: boolean } | null | undefined): boolean {
  return state?.hasNewer === true;
}

/**
 * Stable real-member key for a row, so anchors survive fold-key replacement when adjacent pages load or trim.
 * Returns `undefined` for ephemeral tail rows without a persisted identity.
 */
export function stableRowMemberKey(row: ConversationRow): string | undefined {
  switch (row.kind) {
    case "episode":
    case "activity":
      return row.innerKeys[0];
    case "tools":
      return row.rows[0]?.key;
    case "delegations":
      return row.delegations[0]?.key;
    case "item":
    case "request":
    case "task":
    case "checklistSnapshot":
      return row.key;
    default:
      return undefined;
  }
}

/**
 * Trailing real-member key for a folded row, so anchors also survive head-trimming that drops the fold's
 * earliest members while preserving its trailing visible edge.
 */
export function stableRowTailMemberKey(row: ConversationRow): string | undefined {
  switch (row.kind) {
    case "episode":
    case "activity":
      return row.innerKeys.at(-1);
    case "tools":
      return row.rows.at(-1)?.key;
    case "delegations":
      return row.delegations.at(-1)?.key;
    case "item":
    case "request":
    case "task":
    case "checklistSnapshot":
      return row.key;
    default:
      return undefined;
  }
}

function rowMemberKeys(row: ConversationRow): readonly string[] {
  switch (row.kind) {
    case "episode":
    case "activity":
      return row.innerKeys;
    case "tools":
      return row.rows.map((inner) => inner.key);
    case "delegations":
      return row.delegations.map((entry) => entry.key);
    default:
      return [];
  }
}

function compactFoldIndex(rows: readonly ConversationRow[], ordinal: number | undefined): number {
  if (ordinal === undefined) return -1;
  return rows.findIndex(
    (row) => (row.kind === "episode" || row.kind === "tools") && containingWorkRun(row, ordinal) !== undefined,
  );
}

/**
 * Finds where `beforeRow` landed in `afterRows` after a page merge or trim:
 * 1. Exact `row.key` match
 * 2. Leading member key (`stableRowMemberKey`) containment
 * 3. Trailing member key (`stableRowTailMemberKey`) containment (handles head-trimmed collapsed folds)
 * 4. Any surviving member key overlap (handles two-sided trimming of a single large fold)
 */
export function findRowAfterWindowChange(beforeRow: ConversationRow, afterRows: readonly ConversationRow[]): number {
  for (let i = 0; i < afterRows.length; i++) {
    if (afterRows[i]!.key === beforeRow.key) return i;
  }
  const head = stableRowMemberKey(beforeRow);
  if (head) {
    for (let i = 0; i < afterRows.length; i++) {
      if (rowContainsKey(afterRows[i]!, head)) return i;
    }
  }
  const tail = stableRowTailMemberKey(beforeRow);
  if (tail && tail !== head) {
    for (let i = 0; i < afterRows.length; i++) {
      if (rowContainsKey(afterRows[i]!, tail)) return i;
    }
  }
  const members = rowMemberKeys(beforeRow);
  if (members.length > 2) {
    const memberSet = new Set(members);
    for (let i = 0; i < afterRows.length; i++) {
      const candidate = afterRows[i]!;
      if (memberSet.has(candidate.key)) return i;
      for (const candidateKey of rowMemberKeys(candidate)) {
        if (memberSet.has(candidateKey)) return i;
      }
    }
  }
  // Both old endpoints can have moved inside a run after a two-sided merge.
  return compactFoldIndex(afterRows, rowEntryOrdinalRange(beforeRow)?.min);
}

/**
 * Min/max thread entry ordinal covered by `row`, or `null` for rows that carry no entry ordinal
 * (e.g. `divider`, `switch`, `guest`, `turnEnd`, `live`, `thinking`, `queued`).
 */
export function rowEntryOrdinalRange(row: ConversationRow): EntryOrdinalRange | null {
  switch (row.kind) {
    case "item":
      return { min: row.item.ordinal, max: row.item.ordinal };
    case "request":
      return { min: row.request.ordinal, max: row.request.ordinal };
    case "task":
      return { min: row.task.ordinal, max: row.task.ordinal };
    case "activity":
      return { min: row.ordinal, max: row.ordinal };
    case "tools": {
      let min: number | null = null;
      let max: number | null = null;
      for (const inner of row.rows) {
        const ord = inner.item.ordinal;
        if (min === null || ord < min) min = ord;
        if (max === null || ord > max) max = ord;
      }
      return min === null || max === null ? null : { min, max };
    }
    case "delegations": {
      let min: number | null = null;
      let max: number | null = null;
      for (const entry of row.delegations) {
        const ord = entry.sourceOrdinal;
        if (ord === null) continue;
        if (min === null || ord < min) min = ord;
        if (max === null || ord > max) max = ord;
      }
      return min === null || max === null ? null : { min, max };
    }
    case "episode": {
      let min: number | null = null;
      let max: number | null = null;
      const include = (ord: number) => {
        if (min === null || ord < min) min = ord;
        if (max === null || ord > max) max = ord;
      };
      for (const step of row.steps) {
        if (step.kind === "command_group") {
          for (const inner of step.items) include(inner.item.ordinal);
        } else if (
          step.kind === "commentary" ||
          step.kind === "reasoning" ||
          step.kind === "tool" ||
          step.kind === "wake"
        ) {
          include(step.item.ordinal);
        } else if (step.kind === "request") {
          include(step.request.ordinal);
        }
      }
      return min === null || max === null ? null : { min, max };
    }
    default:
      return null;
  }
}

function nearestEntryOrdinal(rows: readonly ConversationRow[], index: number): number | undefined {
  const direct = rowEntryOrdinalRange(rows[index]!);
  if (direct !== null) return direct.min;
  for (let i = index + 1; i < rows.length; i++) {
    const next = rowEntryOrdinalRange(rows[i]!);
    if (next !== null) return next.min;
  }
  for (let i = index - 1; i >= 0; i--) {
    const prev = rowEntryOrdinalRange(rows[i]!);
    if (prev !== null) return prev.max;
  }
  return undefined;
}

/** Captures a height- and fold-resilient `ScrollAnchor` for `rows[index]` at in-row pixel `offset`. */
export function captureRowAnchor(rows: readonly ConversationRow[], index: number, offset: number): ScrollAnchor | null {
  if (!Number.isInteger(index) || index < 0 || index >= rows.length) return null;
  const row = rows[index]!;
  const memberKey = stableRowMemberKey(row);
  const ordinal = nearestEntryOrdinal(rows, index);
  return {
    key: row.key,
    offset: Number.isFinite(offset) ? offset : 0,
    ...(memberKey !== undefined && memberKey !== "" ? { memberKey } : {}),
    ...(ordinal !== undefined && Number.isFinite(ordinal) && ordinal > 0 ? { ordinal } : {}),
  };
}

/**
 * Resolves a saved `ScrollAnchor` to its current index in `rows`:
 * 1. Exact `row.key` match
 * 2. Real `memberKey` containment match (survives fold key changes across page merges/trims)
 * 3. `anchor.key` containment match (handles a standalone item subsequently folded into an episode/tools row)
 */
export function resolveAnchorRowIndex(
  rows: readonly ConversationRow[],
  anchor: ScrollAnchor | null | undefined,
): number {
  if (!anchor || anchor.key === "") return -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.key === anchor.key) return i;
  }
  if (anchor.memberKey && anchor.memberKey !== "") {
    for (let i = 0; i < rows.length; i++) {
      if (rowContainsKey(rows[i]!, anchor.memberKey)) return i;
    }
  }
  for (let i = 0; i < rows.length; i++) {
    if (rowContainsKey(rows[i]!, anchor.key)) return i;
  }
  return compactFoldIndex(rows, anchor.ordinal);
}

/** Returns whether `ordinal` lies outside the currently loaded window in an unloaded direction. */
export function isOrdinalOutsideWindow(
  state: ConversationState | null | undefined,
  ordinal: number,
): "older" | "newer" | null {
  if (!state || !Number.isFinite(ordinal)) return null;
  if (state.hasMore && (state.oldestOrdinal === null || ordinal < state.oldestOrdinal)) {
    return "older";
  }
  if (state.hasNewer === true) {
    const newest = highestOrdinal(state);
    if (newest === null || ordinal > newest) return "newer";
  }
  return null;
}

/** True when `anchor` carries an entry ordinal that lies outside `state`'s currently loaded window. */
export function needsAnchorSeek(
  anchor: ScrollAnchor | null | undefined,
  state: ConversationState | null | undefined,
): boolean {
  if (!anchor || anchor.ordinal === undefined || !Number.isFinite(anchor.ordinal)) return false;
  return isOrdinalOutsideWindow(state, anchor.ordinal) !== null;
}

/** Finds the row whose entry ordinal range contains `targetOrdinal` or is closest to it, or `-1` if none. */
export function findNearestOrdinalRowIndex(rows: readonly ConversationRow[], targetOrdinal: number): number {
  if (!Number.isFinite(targetOrdinal) || rows.length === 0) return -1;
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < rows.length; i++) {
    const range = rowEntryOrdinalRange(rows[i]!);
    if (range === null) continue;
    if (targetOrdinal >= range.min && targetOrdinal <= range.max) return i;
    const distance = targetOrdinal < range.min ? range.min - targetOrdinal : targetOrdinal - range.max;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  return bestIndex;
}

export type MissingAnchorFallback =
  | { readonly kind: "seek"; readonly ordinal: number }
  | { readonly kind: "nearest"; readonly index: number; readonly ordinal: number }
  | { readonly kind: "offset"; readonly offsetY: number }
  | { readonly kind: "followEnd" };

/**
 * Decides how to recover when a saved `anchor` is absent from `rows`:
 * - If `anchor.ordinal` is outside the loaded window (and not yet sought), request a direct `reader.seek`.
 * - If the thread is at its live tail (`!hasNewer`) and `anchor.ordinal` is past the newest entry (e.g. rolled back),
 *   degrade cleanly to `followEnd`.
 * - Otherwise, land on the nearest remaining row by ordinal (preserving reading context after minor edits/folds),
 *   falling back to `offsetY` or `followEnd`.
 */
export function resolveMissingAnchorFallback(
  anchor: ScrollAnchor | null,
  rows: readonly ConversationRow[],
  state: ConversationState,
  offsetY: number | null,
  allowSeek = true,
): MissingAnchorFallback {
  if (anchor?.ordinal !== undefined && Number.isFinite(anchor.ordinal)) {
    if (allowSeek && isOrdinalOutsideWindow(state, anchor.ordinal) !== null) {
      return { kind: "seek", ordinal: anchor.ordinal };
    }
    const newest = highestOrdinal(state);
    if (state.hasNewer !== true && (newest === null || anchor.ordinal > newest)) {
      return { kind: "followEnd" };
    }
    const nearest = findNearestOrdinalRowIndex(rows, anchor.ordinal);
    if (nearest >= 0) {
      const range = rowEntryOrdinalRange(rows[nearest]!);
      return { kind: "nearest", index: nearest, ordinal: range ? range.min : anchor.ordinal };
    }
  }
  if (offsetY !== null && Number.isFinite(offsetY)) {
    return { kind: "offset", offsetY };
  }
  return { kind: "followEnd" };
}

/**
 * Computes the inclusive `[firstOrdinal, lastOrdinal]` entry-ordinal span covering the currently visible rows
 * (and optional measured anchor index). Always includes full ranges of visible folds.
 */
export function visibleEntryOrdinalRange(
  rows: readonly ConversationRow[],
  firstIndex: number,
  lastIndex: number,
  extraIndex?: number,
): { readonly firstOrdinal: number; readonly lastOrdinal: number } | null {
  if (rows.length === 0) return null;
  let start = Math.min(firstIndex, lastIndex);
  let end = Math.max(firstIndex, lastIndex);
  if (extraIndex !== undefined && Number.isInteger(extraIndex) && extraIndex >= 0 && extraIndex < rows.length) {
    start = Math.min(start, extraIndex);
    end = Math.max(end, extraIndex);
  }
  start = Math.max(0, start);
  end = Math.min(rows.length - 1, end);
  if (start > end) return null;

  let firstOrdinal: number | null = null;
  let lastOrdinal: number | null = null;
  for (let i = start; i <= end; i++) {
    const range = rowEntryOrdinalRange(rows[i]!);
    if (range === null) continue;
    if (firstOrdinal === null || range.min < firstOrdinal) firstOrdinal = range.min;
    if (lastOrdinal === null || range.max > lastOrdinal) lastOrdinal = range.max;
  }
  if (firstOrdinal === null || lastOrdinal === null) return null;
  return { firstOrdinal, lastOrdinal };
}

export interface FoldExpansionCheck {
  readonly isEpisodeOpen?: (episodeId: string, innerKeys: readonly string[]) => boolean;
  readonly isToolsOpen?: (rowKeys: readonly string[]) => boolean;
}

export interface VisibleProtectionOptions extends FoldExpansionCheck {
  /** Active paging direction when trimming alongside `loadOlder`/`loadNewer`, or omitted on settled trim. */
  readonly direction?: "older" | "newer";
  /** Whether the current window is detached from the live tail (`state.hasNewer === true`). */
  readonly hasNewer?: boolean;
  /** Optional measured anchor row index to ensure the anchored row stays protected. */
  readonly extraIndex?: number;
}

function isRowFoldExpanded(row: ConversationRow, check?: FoldExpansionCheck): boolean {
  if (row.kind === "episode") return check?.isEpisodeOpen?.(row.episodeId, row.innerKeys) === true;
  if (row.kind === "tools") return check?.isToolsOpen?.(row.rows.map((inner) => inner.key)) === true;
  return true;
}

function isCollapsedFoldRow(row: ConversationRow, check?: FoldExpansionCheck): boolean {
  return (row.kind === "episode" || row.kind === "tools") && !isRowFoldExpanded(row, check);
}

/**
 * Fold-aware hard-protection viewport range `[firstOrdinal, lastOrdinal]` for `reader.trim`, `reader.loadOlder`,
 * and `reader.loadNewer`:
 * - Expanded `episode` / `tools` rows protect their full `[min, max]` entry range.
 * - Collapsed `episode` / `tools` rows at the leading or trailing viewport edge only pin their visible edge
 *   ordinal (keeping the collapsed summary bar alive without locking hundreds of folded items in memory).
 */
export function visibleProtectionOrdinalRange(
  rows: readonly ConversationRow[],
  firstIndex: number,
  lastIndex: number,
  options?: VisibleProtectionOptions,
): { readonly firstOrdinal: number; readonly lastOrdinal: number } | null {
  if (rows.length === 0) return null;
  let start = Math.min(firstIndex, lastIndex);
  let end = Math.max(firstIndex, lastIndex);
  if (
    options?.extraIndex !== undefined &&
    Number.isInteger(options.extraIndex) &&
    options.extraIndex >= 0 &&
    options.extraIndex < rows.length
  ) {
    start = Math.min(start, options.extraIndex);
    end = Math.max(end, options.extraIndex);
  }
  start = Math.max(0, start);
  end = Math.min(rows.length - 1, end);
  if (start > end) return null;

  let firstOrdinalIdx = -1;
  let lastOrdinalIdx = -1;
  for (let i = start; i <= end; i++) {
    if (rowEntryOrdinalRange(rows[i]!) !== null) {
      if (firstOrdinalIdx < 0) firstOrdinalIdx = i;
      lastOrdinalIdx = i;
    }
  }
  if (firstOrdinalIdx < 0 || lastOrdinalIdx < 0) return null;

  let firstOrdinal: number | null = null;
  let lastOrdinal: number | null = null;
  const include = (low: number, high: number) => {
    if (firstOrdinal === null || low < firstOrdinal) firstOrdinal = low;
    if (lastOrdinal === null || high > lastOrdinal) lastOrdinal = high;
  };

  for (let i = firstOrdinalIdx; i <= lastOrdinalIdx; i++) {
    const row = rows[i]!;
    const range = rowEntryOrdinalRange(row);
    if (range === null) continue;
    if (isCollapsedFoldRow(row, options)) {
      if (firstOrdinalIdx === lastOrdinalIdx) {
        const edge =
          options?.direction === "older"
            ? range.min
            : options?.direction === "newer"
              ? range.max
              : options?.hasNewer === true
                ? range.min
                : range.max;
        include(edge, edge);
      } else if (i === firstOrdinalIdx) {
        include(range.max, range.max);
      } else if (i === lastOrdinalIdx) {
        include(range.min, range.min);
      } else {
        include(range.min, range.max);
      }
      continue;
    }
    include(range.min, range.max);
  }

  if (firstOrdinal === null || lastOrdinal === null) return null;
  return { firstOrdinal, lastOrdinal };
}

export interface ExpandedBoundaryRecovery {
  readonly direction: "older" | "newer";
  readonly row: Extract<ConversationRow, { kind: "episode" | "tools" }>;
  readonly boundaryKey: string;
}

/**
 * Detects an expanded `episode` or `tools` row sitting directly on a truncated window boundary (`hasMore` or
 * `hasNewer`) so expanding a previously trimmed fold triggers bounded recovery of its trimmed items.
 */
export function expandedBoundaryRecovery(
  rows: readonly ConversationRow[],
  state: ConversationState | null | undefined,
  visibility: FoldExpansionCheck,
): ExpandedBoundaryRecovery | null {
  if (!state || rows.length === 0) return null;
  let firstIdx = -1;
  let lastIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rowEntryOrdinalRange(rows[i]!) !== null) {
      if (firstIdx < 0) firstIdx = i;
      lastIdx = i;
    }
  }
  if (firstIdx < 0 || lastIdx < 0) return null;

  if (state.hasMore && state.oldestOrdinal !== null) {
    const firstRow = rows[firstIdx]!;
    if ((firstRow.kind === "episode" || firstRow.kind === "tools") && isRowFoldExpanded(firstRow, visibility)) {
      const range = rowEntryOrdinalRange(firstRow);
      if (range !== null && range.min <= state.oldestOrdinal) {
        return {
          direction: "older",
          row: firstRow,
          boundaryKey: `older:${firstRow.key}:${state.oldestOrdinal}`,
        };
      }
    }
  }

  if (state.hasNewer === true) {
    const newest = highestOrdinal(state);
    const lastRow = rows[lastIdx]!;
    if (
      newest !== null &&
      (lastRow.kind === "episode" || lastRow.kind === "tools") &&
      isRowFoldExpanded(lastRow, visibility)
    ) {
      const range = rowEntryOrdinalRange(lastRow);
      if (range !== null && range.max >= newest) {
        return {
          direction: "newer",
          row: lastRow,
          boundaryKey: `newer:${lastRow.key}:${newest}`,
        };
      }
    }
  }

  return null;
}
