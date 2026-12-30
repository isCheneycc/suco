// Both the SQLite preflight and the final wire projection must grow the same
// contiguous range from the same anchor. Only their byte measurements differ.
export type HistoryPosition =
  | { readonly mode: "before" }
  | { readonly mode: "after" }
  | { readonly mode: "around"; readonly aroundOrdinal: number };

export function historyPosition(aroundOrdinal?: number, afterOrdinal?: number): HistoryPosition {
  if (aroundOrdinal !== undefined) return { mode: "around", aroundOrdinal };
  return { mode: afterOrdinal === undefined ? "before" : "after" };
}

function anchorIndex(entries: readonly { ordinal: number }[], position: HistoryPosition): number {
  if (position.mode === "before") return entries.length - 1;
  if (position.mode === "after") return 0;
  // A rollback can remove the anchor. Resolve ties towards the older entry.
  const distance = (i: number) => Math.abs(entries[i]!.ordinal - position.aroundOrdinal);
  let closest = 0;
  for (let i = 1; i < entries.length; i++) {
    if (distance(i) < distance(closest)) closest = i;
  }
  return closest;
}

/** Input is a nonempty, ordinal-sorted page. Charge turns once, stop each side
 * at the first entry that does not fit, and always keep the anchor for progress. */
export function fitHistoryRange<T extends { ordinal: number; turnId: string | null }>(
  entries: readonly T[],
  position: HistoryPosition,
  budget: {
    threadId: string;
    maxBytes: number;
    entryBytes: (entry: T, available: number) => number;
    turnBytes: (id: string) => number;
  },
) {
  const envelope = { threadId: budget.threadId, turns: [], items: [], requests: [], hasMore: false, hasNewer: false };
  let remaining = budget.maxBytes - Buffer.byteLength(JSON.stringify(envelope));
  const turnIds = new Set<string>();
  const anchor = anchorIndex(entries, position);
  const include = (index: number) => {
    const entry = entries[index];
    if (!entry || (remaining <= 0 && index !== anchor)) return false;
    const id = entry.turnId;
    const turnCost = id && !turnIds.has(id) ? budget.turnBytes(id) + 1 : 0;
    // One extra byte per array element covers its comma.
    const available = remaining - turnCost - 1;
    const cost = budget.entryBytes(entry, available);
    if (cost > available && index !== anchor) return false;
    remaining = available - cost;
    if (id) turnIds.add(id);
    return true;
  };
  let first = anchor;
  let last = anchor;
  include(anchor);
  let older = first > 0;
  let newer = last < entries.length - 1;
  while (older || newer) {
    if (older) {
      older = include(first - 1);
      if (older) first--;
    }
    if (newer) {
      newer = include(last + 1);
      if (newer) last++;
    }
  }
  return { first, last, turnIds };
}
