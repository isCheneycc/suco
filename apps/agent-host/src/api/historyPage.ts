import type { Item, RuntimeRequestRecord, ThreadHistory, Turn } from "@suco/protocol";

/** Soft byte limit per `thread.history` page (well under the 8 MiB WebSocket frame limit to avoid memory spikes). */
export const HISTORY_PAGE_BYTES = 1024 * 1024;

/** Conservative envelope overhead for `{ threadId, turns, items, requests, hasMore }` JSON scaffolding. */
const PAGE_ENVELOPE_OVERHEAD_BYTES = 160;

export type HistoryPagePayload = Omit<ThreadHistory, "sequence">;

type CombinedEntry =
  | { kind: "item"; ordinal: number; item: Item; turnId: string }
  | { kind: "request"; ordinal: number; request: RuntimeRequestRecord; turnId: string | null };

function assemblePage(
  source: HistoryPagePayload,
  keptEntries: readonly CombinedEntry[],
  hasMore: boolean,
): HistoryPagePayload {
  const items: Item[] = [];
  const requests: RuntimeRequestRecord[] = [];
  const keptTurnIds = new Set<string>();
  // `keptEntries` is newest-first; emit oldest-first to match the history contract.
  for (let i = keptEntries.length - 1; i >= 0; i--) {
    const entry = keptEntries[i]!;
    if (entry.kind === "item") {
      items.push(entry.item);
      keptTurnIds.add(entry.turnId);
    } else {
      requests.push(entry.request);
      if (entry.turnId) keptTurnIds.add(entry.turnId);
    }
  }
  const turns: Turn[] = [];
  for (const turn of source.turns) {
    if (keptTurnIds.has(turn.id)) turns.push(turn);
  }
  return {
    threadId: source.threadId,
    turns,
    items,
    requests,
    hasMore,
  };
}

/**
 * Slices a history page from the newest entry backwards to fit within `maxBytes` serialized UTF-8 JSON.
 * Always keeps at least one entry when non-empty so an oversized item never deadlocks backward pagination.
 */
export function fitHistoryPageToBudget(
  page: HistoryPagePayload,
  maxBytes: number = HISTORY_PAGE_BYTES,
): HistoryPagePayload {
  const combined: CombinedEntry[] = [
    ...page.items.map((item) => ({ kind: "item" as const, ordinal: item.ordinal, item, turnId: item.turnId })),
    ...page.requests.map((request) => ({
      kind: "request" as const,
      ordinal: request.ordinal,
      request,
      turnId: request.turnId,
    })),
  ].toSorted((a, b) => b.ordinal - a.ordinal);

  if (combined.length === 0) return page;

  const turnById = new Map(page.turns.map((t) => [t.id, t]));
  const turnBytes = new Map<string, number>();
  const includedTurns = new Set<string>();
  const kept: CombinedEntry[] = [];
  let runningBytes = PAGE_ENVELOPE_OVERHEAD_BYTES + Buffer.byteLength(page.threadId);

  for (const entry of combined) {
    const entryJsonBytes = Buffer.byteLength(JSON.stringify(entry.kind === "item" ? entry.item : entry.request)) + 1;
    let extraTurnBytes = 0;
    if (entry.turnId && !includedTurns.has(entry.turnId)) {
      const turn = turnById.get(entry.turnId);
      if (turn) {
        let size = turnBytes.get(entry.turnId);
        if (size === undefined) {
          size = Buffer.byteLength(JSON.stringify(turn)) + 1;
          turnBytes.set(entry.turnId, size);
        }
        extraTurnBytes = size;
      }
    }

    const nextBytes = runningBytes + entryJsonBytes + extraTurnBytes;
    if (kept.length > 0 && nextBytes > maxBytes) break;

    kept.push(entry);
    runningBytes = nextBytes;
    if (entry.turnId && turnById.has(entry.turnId)) includedTurns.add(entry.turnId);
  }

  let hasMore = page.hasMore || kept.length < combined.length;
  let result = assemblePage(page, kept, hasMore);

  // Verify against exact JSON length in case envelope fields exceeded the estimate.
  while (kept.length > 1 && Buffer.byteLength(JSON.stringify(result)) > maxBytes) {
    kept.pop();
    hasMore = true;
    result = assemblePage(page, kept, hasMore);
  }

  return result;
}
