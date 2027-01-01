// Pure row-identity and entry-ordinal helpers shared by `MessageList` and `historyPaging`.
// Strictly uses thread entry ordinals (items, requests, tasks) — never turn ordinals — so fold tracking
// stays aligned with unidirectional contiguous-suffix `thread.history` (`beforeOrdinal`) merges.
import type { ConversationRow } from "./conversation.ts";
import { containingWorkRun } from "./historyWorkRuns.ts";
import { rowContainsKey } from "./rowSpecs.ts";

export interface EntryOrdinalRange {
  readonly min: number;
  readonly max: number;
}

/**
 * Stable real-member key for a row, so anchors survive fold-key replacement when older pages merge.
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
      return row.sources[0]?.key;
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
 * Trailing real-member key for a folded row, so anchors survive fold coalescing across page boundaries.
 */
export function stableRowTailMemberKey(row: ConversationRow): string | undefined {
  switch (row.kind) {
    case "episode":
    case "activity":
      return row.innerKeys.at(-1);
    case "tools":
      return row.rows.at(-1)?.key;
    case "delegations":
      return row.sources.at(-1)?.key;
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
      return row.sources.map((source) => source.key);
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
 * Finds where `beforeRow` landed in `afterRows` after an older-page merge:
 * 1. Exact `row.key` match
 * 2. Leading member key (`stableRowMemberKey`) containment
 * 3. Trailing member key (`stableRowTailMemberKey`) containment
 * 4. Any surviving member key overlap
 * 5. Compacted work-run ordinal containment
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
      const first = row.sources[0];
      const last = row.sources.at(-1);
      return first && last ? { min: first.ordinal, max: last.ordinal } : null;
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
