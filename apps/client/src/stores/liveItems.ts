// Bounded lifecycle store for streaming live items.
// Pure TS (no NSH imports) so `node:test` verifies truncation, completion handoff,
// authoritative `live.reset` snapshots, and per-thread snapshot isolation directly.
import {
  appendLiveText,
  type Item,
  type LiveDelta,
  type LiveItem,
  type LiveItemKind,
  type OrchestrationEvent,
  type UnknownEvent,
} from "@suco/protocol/client";
import { hasAssistantContent } from "./turnSemantics.ts";

const EMPTY_LIVE_ITEMS: readonly LiveItem[] = [];
const EMPTY_THREAD_IDS: readonly string[] = [];
const LIVE_ITEM_OVERHEAD_BYTES = 128;

function liveKindSupersededBy(item: Item): LiveItemKind | null {
  switch (item.kind) {
    case "assistant_message":
      return hasAssistantContent(item) ? "assistant_message" : null;
    case "reasoning":
      return item.text !== "" ? "reasoning" : null;
    case "tool_call":
      return item.status !== "running" ? "tool_output" : null;
    default:
      return null;
  }
}

function sameLiveItem(a: LiveItem, b: LiveItem): boolean {
  return (
    a.itemId === b.itemId &&
    a.threadId === b.threadId &&
    a.turnId === b.turnId &&
    a.kind === b.kind &&
    a.text === b.text &&
    a.phase === b.phase &&
    a.truncated === b.truncated
  );
}

/**
 * Normalizes an authoritative `live.reset` snapshot item without concatenating or guessing against
 * local text. Preserves `phase` for the same assistant item, enforces per-kind length limits via
 * `appendLiveText`, and honestly retains `truncated: true` from capped or older Host snapshots.
 */
function normalizeSnapshotItem(existing: LiveItem | undefined, incoming: LiveItem): LiveItem {
  const sameIdentity =
    existing !== undefined &&
    existing.itemId === incoming.itemId &&
    existing.threadId === incoming.threadId &&
    existing.turnId === incoming.turnId &&
    existing.kind === incoming.kind;
  const phase =
    incoming.kind === "assistant_message" ? (incoming.phase ?? (sameIdentity ? existing.phase : undefined)) : undefined;
  const bounded = appendLiveText(incoming.kind, undefined, incoming.text);
  return {
    threadId: incoming.threadId,
    turnId: incoming.turnId,
    itemId: incoming.itemId,
    kind: incoming.kind,
    text: bounded.text,
    ...(phase !== undefined ? { phase } : {}),
    truncated: incoming.truncated || bounded.truncated,
  };
}

interface ThreadBucket {
  readonly items: Map<string, LiveItem>;
  snapshot: readonly LiveItem[] | null;
}

function sameThreadBucket(prev: ReadonlyMap<string, LiveItem>, next: ReadonlyMap<string, LiveItem>): boolean {
  if (prev.size !== next.size) return false;
  const prevIter = prev.values();
  for (const nextItem of next.values()) {
    const prevItem = prevIter.next().value;
    if (!prevItem || !sameLiveItem(prevItem, nextItem)) return false;
  }
  return true;
}

export interface LiveItemStore {
  readonly items: ReadonlyMap<string, LiveItem>;
  itemsOf(threadId: string): readonly LiveItem[];
  applyDelta(delta: LiveDelta): readonly string[];
  applyOrchestrationEvent(event: OrchestrationEvent | UnknownEvent): readonly string[];
  reconcileOrchestrationReset(
    liveThreads: ReadonlyMap<string, unknown>,
    activeTurns: ReadonlyMap<string, { readonly id: string }>,
  ): readonly string[];
  applyLiveReset(incoming: readonly LiveItem[]): readonly string[];
  clear(): readonly string[];
  estimatedBytes(): number;
}

export function createLiveItemStore(): LiveItemStore {
  const items = new Map<string, LiveItem>();
  const byThread = new Map<string, ThreadBucket>();

  const setItem = (item: LiveItem): void => {
    items.set(item.itemId, item);
    let bucket = byThread.get(item.threadId);
    if (!bucket) {
      bucket = { items: new Map(), snapshot: null };
      byThread.set(item.threadId, bucket);
    }
    bucket.items.set(item.itemId, item);
    bucket.snapshot = null;
  };

  const deleteFromBucket = (threadId: string, itemId: string): void => {
    const bucket = byThread.get(threadId);
    if (!bucket) return;
    bucket.items.delete(itemId);
    if (bucket.items.size === 0) byThread.delete(threadId);
    else bucket.snapshot = null;
  };

  const clearThread = (threadId: string): readonly string[] => {
    const bucket = byThread.get(threadId);
    if (!bucket || bucket.items.size === 0) return EMPTY_THREAD_IDS;
    for (const id of bucket.items.keys()) items.delete(id);
    byThread.delete(threadId);
    return [threadId];
  };

  return {
    items,

    itemsOf(threadId) {
      const bucket = byThread.get(threadId);
      if (!bucket || bucket.items.size === 0) return EMPTY_LIVE_ITEMS;
      bucket.snapshot ??= [...bucket.items.values()];
      return bucket.snapshot;
    },

    applyDelta(delta) {
      const existing = items.get(delta.itemId);
      if (
        existing &&
        existing.threadId === delta.threadId &&
        existing.turnId === delta.turnId &&
        existing.kind === delta.kind
      ) {
        const phase = delta.kind === "assistant_message" ? (delta.phase ?? existing.phase) : undefined;
        if (delta.text.length === 0 && phase === existing.phase) return EMPTY_THREAD_IDS;
        const appended = delta.text.length === 0 ? existing : appendLiveText(delta.kind, existing, delta.text);
        const next: LiveItem = {
          threadId: existing.threadId,
          turnId: existing.turnId,
          itemId: existing.itemId,
          kind: existing.kind,
          text: appended.text,
          ...(phase !== undefined ? { phase } : {}),
          truncated: appended.truncated,
        };
        if (sameLiveItem(existing, next)) return EMPTY_THREAD_IDS;
        setItem(next);
        return [delta.threadId];
      }

      if (delta.text.length === 0 && !existing) return EMPTY_THREAD_IDS;

      const changed: string[] = [];
      if (existing) {
        items.delete(existing.itemId);
        deleteFromBucket(existing.threadId, existing.itemId);
        if (existing.threadId !== delta.threadId) changed.push(existing.threadId);
      }
      if (delta.text.length === 0) return changed;

      const bounded = appendLiveText(delta.kind, undefined, delta.text);
      setItem({
        threadId: delta.threadId,
        turnId: delta.turnId,
        itemId: delta.itemId,
        kind: delta.kind,
        text: bounded.text,
        ...(delta.kind === "assistant_message" && delta.phase !== undefined ? { phase: delta.phase } : {}),
        truncated: bounded.truncated,
      });
      changed.push(delta.threadId);
      return changed;
    },

    applyOrchestrationEvent(event) {
      switch (event.type) {
        case "item.recorded": {
          const item = event.payload.item;
          const supersededKind = liveKindSupersededBy(item);
          if (supersededKind === null) return EMPTY_THREAD_IDS;
          const existing = items.get(item.id);
          if (
            !existing ||
            existing.threadId !== item.threadId ||
            existing.turnId !== item.turnId ||
            existing.kind !== supersededKind
          ) {
            return EMPTY_THREAD_IDS;
          }
          items.delete(item.id);
          deleteFromBucket(existing.threadId, item.id);
          return [item.threadId];
        }
        case "turn.completed": {
          const { threadId, turnId } = event.payload;
          const bucket = byThread.get(threadId);
          if (!bucket) return EMPTY_THREAD_IDS;
          let removed = false;
          for (const [id, item] of bucket.items) {
            if (item.turnId !== turnId) continue;
            bucket.items.delete(id);
            items.delete(id);
            removed = true;
          }
          if (!removed) return EMPTY_THREAD_IDS;
          if (bucket.items.size === 0) byThread.delete(threadId);
          else bucket.snapshot = null;
          return [threadId];
        }
        case "thread.deleted":
        case "thread.rolledBack":
        case "thread.contextCleared":
          return clearThread(event.payload.threadId);
        default:
          return EMPTY_THREAD_IDS;
      }
    },

    reconcileOrchestrationReset(liveThreads, activeTurns) {
      const changed: string[] = [];
      for (const [threadId, bucket] of byThread) {
        if (!liveThreads.has(threadId)) {
          for (const id of bucket.items.keys()) items.delete(id);
          byThread.delete(threadId);
          changed.push(threadId);
          continue;
        }
        const activeTurnId = activeTurns.get(threadId)?.id;
        let threadChanged = false;
        for (const [id, item] of bucket.items) {
          if (item.turnId === activeTurnId) continue;
          bucket.items.delete(id);
          items.delete(id);
          threadChanged = true;
        }
        if (threadChanged) {
          if (bucket.items.size === 0) byThread.delete(threadId);
          else bucket.snapshot = null;
          changed.push(threadId);
        }
      }
      return changed;
    },

    applyLiveReset(incoming) {
      const prevByThread = new Map(byThread);
      const nextById = new Map<string, LiveItem>();
      const nextByThread = new Map<string, ThreadBucket>();

      for (const raw of incoming) {
        const normalized = normalizeSnapshotItem(items.get(raw.itemId), raw);
        const dup = nextById.get(normalized.itemId);
        if (dup && dup.threadId !== normalized.threadId) {
          const dupBucket = nextByThread.get(dup.threadId);
          if (dupBucket) {
            dupBucket.items.delete(normalized.itemId);
            if (dupBucket.items.size === 0) nextByThread.delete(dup.threadId);
          }
        }
        nextById.set(normalized.itemId, normalized);
        let bucket = nextByThread.get(normalized.threadId);
        if (!bucket) {
          bucket = { items: new Map(), snapshot: null };
          nextByThread.set(normalized.threadId, bucket);
        }
        bucket.items.set(normalized.itemId, normalized);
      }

      const changed: string[] = [];
      for (const [threadId, prevBucket] of prevByThread) {
        const nextBucket = nextByThread.get(threadId);
        if (!nextBucket) {
          changed.push(threadId);
        } else if (sameThreadBucket(prevBucket.items, nextBucket.items)) {
          nextBucket.snapshot = prevBucket.snapshot;
        } else {
          changed.push(threadId);
        }
      }
      for (const threadId of nextByThread.keys()) {
        if (!prevByThread.has(threadId)) changed.push(threadId);
      }

      items.clear();
      for (const [id, item] of nextById) items.set(id, item);
      byThread.clear();
      for (const [threadId, bucket] of nextByThread) byThread.set(threadId, bucket);
      return changed;
    },

    clear() {
      if (byThread.size === 0) return EMPTY_THREAD_IDS;
      const affected = [...byThread.keys()];
      items.clear();
      byThread.clear();
      return affected;
    },

    estimatedBytes() {
      let total = 0;
      for (const item of items.values()) total += LIVE_ITEM_OVERHEAD_BYTES + item.text.length * 2;
      return total;
    },
  };
}
