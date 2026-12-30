import type { Item } from "@suco/protocol/client";
import type { ConversationState } from "./conversation.ts";
import { isComputerUse, isNativeAgentTool } from "./toolDisplay.ts";

// A local reader retains both actual endpoint tools so normal episode keys,
// timeline ordering, and RPC cursors still refer to real entries. The open
// interval is backed by thread.history, never by a second copy of the items.
export interface HistoryWorkRun {
  readonly threadId: string;
  readonly turnId: string;
  readonly firstId: string;
  readonly lastId: string;
  readonly firstOrdinal: number;
  readonly lastOrdinal: number;
  readonly toolCount: number;
}

export const HISTORY_WORK_RUN_MIN = 32;

export function isHistoryWorkTool(item: Item): item is Extract<Item, { kind: "tool_call" }> {
  if (item.kind !== "tool_call" || item.status !== "completed" || item.resources?.length) return false;
  const tool = item.tool;
  return !(tool.kind === "mcp" && tool.server === "suco") && !isNativeAgentTool(tool) && !isComputerUse(tool);
}

export function containingWorkRun(
  state: Pick<ConversationState, "historyWorkRuns">,
  ordinal: number,
): HistoryWorkRun | undefined {
  return state.historyWorkRuns?.find((run) => run.firstOrdinal < ordinal && ordinal < run.lastOrdinal);
}

/** Only retain summaries whose two real endpoints survived a slice or rollback. */
export function retainedWorkRuns(
  runs: readonly HistoryWorkRun[] | undefined,
  items: ReadonlyMap<string, Item>,
): readonly HistoryWorkRun[] | undefined {
  if (!runs) return undefined;
  const kept = runs.filter((run) => items.has(run.firstId) && items.has(run.lastId));
  return kept.length === runs.length ? runs : kept.length ? kept : undefined;
}

/**
 * Coalesce neighbouring settled tool runs across page boundaries. A request,
 * task, or any unobserved entry breaks ordinal adjacency. Ordinary reasoning
 * may sit between two calls in a settled turn, never at a retained edge.
 */
export function compactHistoryWork(state: ConversationState): ConversationState {
  const old = retainedWorkRuns(state.historyWorkRuns, state.items);
  if (!old && state.items.size < HISTORY_WORK_RUN_MIN) {
    if (!state.historyWorkRuns) return state;
    const { historyWorkRuns: _, ...rest } = state;
    return rest;
  }
  const ordered = Array.from(state.items.values()).toSorted((a, b) => a.ordinal - b.ordinal);
  const byFirst = new Map(old?.map((run) => [run.firstId, run]));
  const runs: HistoryWorkRun[] = [];
  let kept: Map<string, Item> | undefined;
  let start = -1;
  let end = -1;
  let toolCount = 0;
  const flush = () => {
    if (start < 0) return;
    const first = ordered[start]!;
    const last = ordered[end]!;
    if (last.ordinal - first.ordinal + 1 >= HISTORY_WORK_RUN_MIN) {
      const existing = byFirst.get(first.id);
      runs.push(
        existing?.lastId === last.id
          ? existing
          : {
              threadId: state.threadId,
              turnId: first.turnId,
              firstId: first.id,
              lastId: last.id,
              firstOrdinal: first.ordinal,
              lastOrdinal: last.ordinal,
              toolCount,
            },
      );
      if (end > start + 1) {
        kept ??= new Map(state.items);
        for (let j = start + 1; j < end; ++j) kept.delete(ordered[j]!.id);
      }
    }
    start = end = -1;
    toolCount = 0;
  };
  for (let i = 0; i < ordered.length; ++i) {
    const item = ordered[i]!;
    const prev = ordered[i - 1];
    if (prev && (prev.turnId !== item.turnId || prev.ordinal + 1 !== item.ordinal)) flush();
    if (item.kind === "reasoning" && state.turns.get(item.turnId)?.status === "completed") continue;
    if (!isHistoryWorkTool(item)) {
      flush();
      continue;
    }
    if (start < 0) start = i;
    const run = byFirst.get(item.id);
    if (run) {
      // A live-tail stitch can have reintroduced some of these same bodies.
      while (i + 1 < ordered.length && ordered[i + 1]!.ordinal <= run.lastOrdinal) ++i;
      toolCount += run.toolCount;
    } else {
      toolCount++;
    }
    end = i;
  }
  flush();
  if (!kept && old === state.historyWorkRuns && runs.length === (old?.length ?? 0)) return state;
  const { historyWorkRuns: _, ...base } = state;
  return { ...base, items: kept ?? state.items, ...(runs.length ? { historyWorkRuns: runs } : {}) };
}
