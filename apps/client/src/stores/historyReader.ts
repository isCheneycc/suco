// Per-view reactive unidirectional history reader shell (NSH component lifecycle).
// Reads directly from the single source of truth in `conversations` without duplicating or trimming loaded pages.
import { cleanup, computed, effect, untracked } from "nsh";
import {
  addProtectedConversations,
  type ConversationLoad,
  conversations,
  loadConversationUntilOrdinal,
  loadOlderConversation,
  type LoadUntilOrdinalResult,
  openConversation,
  retryConversation,
  scheduleConversationPrune,
  setConversationPageMergeHold,
} from "./conversations.ts";

const liveReaders = new Set<() => string | null>();
addProtectedConversations(function* () {
  for (const current of liveReaders) {
    const id = current();
    if (id !== null) yield id;
  }
}, "active");

export interface HistoryReader {
  load(): ConversationLoad | undefined;
  holdPageMerges(held: boolean): void;
  loadOlder(): Promise<void>;
  loadUntil(ordinal: number): Promise<LoadUntilOrdinalResult>;
  cancelLoadUntil(): void;
  retry(): void;
}

export function createHistoryReader(threadId: string, active: () => boolean): HistoryReader {
  const holdToken = Symbol("historyReaderHold");
  let disposed = false;
  let pageMergeHeld = false;
  let loadUntilGen = 0;
  let cancelActiveLoadUntil: (() => void) | null = null;

  const activeThread = () => (!disposed && untracked(active) ? threadId : null);
  liveReaders.add(activeThread);

  const holdPageMerges = (held: boolean): void => {
    const next = held && !disposed;
    if (pageMergeHeld === next) return;
    pageMergeHeld = next;
    setConversationPageMergeHold(threadId, holdToken, next);
  };

  const cancelLoadUntil = (): void => {
    loadUntilGen++;
    const cancel = cancelActiveLoadUntil;
    cancelActiveLoadUntil = null;
    cancel?.();
  };

  untracked(() => openConversation(threadId));

  let wasActive = untracked(active);
  effect(() => {
    const isActive = active();
    if (isActive && !wasActive) {
      wasActive = true;
      untracked(() => openConversation(threadId));
    } else if (!isActive && wasActive) {
      wasActive = false;
      // Hiding a warm slot only cancels explicit jump loops and releases thumb holds — never drops or trims pages.
      untracked(() => {
        cancelLoadUntil();
        holdPageMerges(false);
        scheduleConversationPrune();
      });
    }
  });

  cleanup(() => {
    disposed = true;
    cancelLoadUntil();
    holdPageMerges(false);
    liveReaders.delete(activeThread);
    scheduleConversationPrune();
  });

  const load = computed(() => conversations().get(threadId));

  return {
    load,
    holdPageMerges,
    async loadOlder() {
      if (disposed) return;
      await loadOlderConversation(threadId);
    },
    loadUntil(ordinal: number) {
      if (disposed) return Promise.resolve("cancelled");
      cancelLoadUntil();
      const gen = loadUntilGen;
      const cancelPromise = new Promise<LoadUntilOrdinalResult>((resolve) => {
        cancelActiveLoadUntil = () => resolve("cancelled");
      });
      const work = loadConversationUntilOrdinal(threadId, ordinal, {
        isCancelled: () => disposed || gen !== loadUntilGen,
      });
      return Promise.race([work, cancelPromise]).finally(() => {
        if (gen === loadUntilGen) cancelActiveLoadUntil = null;
      });
    },
    cancelLoadUntil,
    retry() {
      if (disposed) return;
      const current = untracked(conversations).get(threadId);
      if (current?.status === "failed") {
        if (!current.forbidden) retryConversation(threadId);
        return;
      }
      if (current?.status === "ready" && current.olderError !== null && current.state.hasMore) {
        void loadOlderConversation(threadId);
      }
    },
  };
}
