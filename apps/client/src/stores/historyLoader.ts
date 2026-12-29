// One speculative page outside the reactive conversation map. Never replay hover-only
// requests on reconnect or publish speculative failures as opened conversations.
import type { OrchestrationEvent, ThreadHistory, UnknownEvent } from "@suco/protocol/client";
import { applyConversationEvent, type ConversationState, fromHistory } from "./conversation.ts";
import { deferredError } from "./errors.ts";

export const STALLED_HISTORY = deferredError("messageList.stalledHistory");

/** hasMore promises a usable, strictly earlier boundary for the next request. */
export function checkHistoryProgress(
  state: Pick<ConversationState, "oldestOrdinal" | "hasMore">,
  before: number | null,
) {
  if (state.hasMore && (state.oldestOrdinal === null || (before !== null && state.oldestOrdinal >= before))) {
    throw STALLED_HISTORY;
  }
}

type Event = OrchestrationEvent | UnknownEvent;

export function createHistoryLoader(
  read: (id: string) => Promise<ThreadHistory>,
  publish: {
    loading(id: string): void;
    ready(id: string, state: ConversationState): void;
    failed(id: string, error: unknown): void;
    warmed?(id: string, state: ConversationState): void;
  },
) {
  const pending = new Map<string, { held: Event[]; speculative: boolean }>();
  let warm: ConversationState | undefined;
  let speculativeId: string | undefined;

  async function load(id: string, speculative = false) {
    if (warm?.threadId === id) {
      if (!speculative) {
        const page = warm;
        warm = undefined;
        publish.ready(id, page);
      }
      return;
    }
    const existing = pending.get(id);
    if (existing) {
      if (!speculative && existing.speculative) {
        existing.speculative = false;
        speculativeId = undefined;
        publish.loading(id);
      }
      return;
    }
    if (speculative && speculativeId !== undefined) return;
    const mine = { held: [] as Event[], speculative };
    pending.set(id, mine);
    if (speculative) speculativeId = id;
    else publish.loading(id);
    try {
      const page = await read(id);
      if (pending.get(id) !== mine) return;
      let state = fromHistory(page);
      checkHistoryProgress(state, null);
      for (const event of mine.held) state = applyConversationEvent(state, event);
      if (mine.speculative) {
        warm = state;
        publish.warmed?.(id, state);
      } else {
        publish.ready(id, state);
      }
    } catch (error) {
      if (pending.get(id) === mine && !mine.speculative) publish.failed(id, error);
    } finally {
      if (pending.get(id) === mine) {
        pending.delete(id);
        if (mine.speculative) speculativeId = undefined;
      }
    }
  }

  return {
    load,
    event(event: Event) {
      if (event.type === "thread.deleted") {
        const id = event.payload.threadId;
        pending.delete(id);
        if (speculativeId === id) speculativeId = undefined;
        if (warm?.threadId === id) warm = undefined;
      }
      for (const wait of pending.values()) wait.held.push(event);
      if (warm) warm = applyConversationEvent(warm, event);
    },
    reset() {
      pending.clear();
      warm = undefined;
      speculativeId = undefined;
    },
  };
}
