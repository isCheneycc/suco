// Per-view reactive history reader (NSH component lifecycle).
// Shares the global live tail in `conversations` when attached at the tail, isolates deep browsing and arbitrary
// historical windows per reader instance, protects parked reading anchors in `sharedHistoryWindowCache`, and shrinks
// synchronously on UI settle (`trim`) and on hide/cleanup.
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { RequestError } from "../services/connection.ts";
import {
  addProtectedConversations,
  type ConversationLoad,
  conversations,
  joinHistoryAnchorPrefetch,
  openConversation,
  requestThreadHistory,
  retryConversation,
  scheduleConversationPrune,
  tryTrimGlobalTail,
} from "./conversations.ts";
import {
  createHistoryReaderCore,
  visibleHistoryLoad,
  type HistoryViewportSource,
  type HistoryWindowPane,
} from "./historyWindow.ts";
import { sharedHistoryWindowCache } from "./historyWindowCache.ts";
import { deviceCache, onOrchestrationEvent, onOrchestrationReset, orchestration } from "./host.ts";
import { getMemoryPressureLevel } from "./memoryGovernor.ts";

// A pane with its own history window no longer depends on the full live tail.
// When two panes share it, a trim must fork locally rather than move the other pane.
const liveReaders = new Set<() => string | null>();
addProtectedConversations(function* () {
  for (const current of liveReaders) {
    const id = current();
    if (id !== null) yield id;
  }
}, "active");

export type HistoryReaderPane = HistoryWindowPane;
export type { HistoryViewportRange, HistoryViewportSource } from "./historyWindow.ts";

export interface HistoryReader {
  load(): ConversationLoad | undefined;
  loadOlder(viewport?: HistoryViewportSource): Promise<void>;
  loadNewer(viewport?: HistoryViewportSource): Promise<void>;
  seek(ordinal: number): Promise<void>;
  cancelSeek(): void;
  latest(): void;
  retry(): void;
  remember(ordinal: number | null): void;
  trim(firstOrdinal: number, lastOrdinal: number): boolean;
}

export function createHistoryReader(
  threadId: string,
  active: () => boolean,
  initialOrdinal: number | null,
  pane: HistoryReaderPane,
): HistoryReader {
  const localLoad = signal<ConversationLoad | null>(null);

  const attachedThread = () => {
    const local = untracked(localLoad);
    const usesTail = local === null || (local.status === "loading" && local.previous?.kind === "live");
    return usesTail && untracked(active) ? threadId : null;
  };
  liveReaders.add(attachedThread);

  const core = createHistoryReaderCore({
    threadId,
    pane,
    initialOrdinal,
    isActive: () => untracked(active),
    getLocalLoad: () => untracked(localLoad),
    setLocalLoad: (next) => {
      const attached = attachedThread() !== null;
      localLoad.set(next);
      if (attached && attachedThread() === null) scheduleConversationPrune();
    },
    getGlobalLoad: () => untracked(conversations).get(threadId),
    openGlobal: () => openConversation(threadId),
    retryGlobal: () => retryConversation(threadId),
    tryTrimGlobalTail: (minOrdinal, maxEntries, maxBytes) => {
      for (const current of liveReaders) {
        if (current !== attachedThread && current() === threadId) return false;
      }
      return tryTrimGlobalTail(threadId, minOrdinal, maxEntries, maxBytes);
    },
    scheduleGlobalPrune: scheduleConversationPrune,
    fetchHistory: requestThreadHistory,
    joinPrefetch: joinHistoryAnchorPrefetch,
    isForbiddenError: (error) => error instanceof RequestError && error.code === "forbidden",
    getPressure: getMemoryPressureLevel,
    cache: sharedHistoryWindowCache,
  });

  untracked(() => core.init());

  let wasActive = untracked(active);
  effect(() => {
    const isActive = active();
    if (isActive && !wasActive) {
      wasActive = true;
      untracked(() => core.onActivate());
    } else if (!isActive && wasActive) {
      wasActive = false;
      untracked(() => core.onHide());
    }
  });

  // Propagate global authorization loss immediately even while reading a local/cached window.
  effect(() => {
    const globalLoad = conversations().get(threadId);
    if (globalLoad?.status === "failed" && globalLoad.forbidden) {
      untracked(() => core.onGlobalForbidden());
    }
  });

  const unsubEvent = onOrchestrationEvent((event) => core.onEvent(event));
  const unsubReset = onOrchestrationReset(() => core.onReset(untracked(orchestration).threads.has(threadId)));
  const unsubClear = deviceCache.onClear(() => core.onClear());

  cleanup(() => {
    unsubEvent();
    unsubReset();
    unsubClear();
    liveReaders.delete(attachedThread);
    core.dispose();
    scheduleConversationPrune();
  });

  const load = computed(() => visibleHistoryLoad(localLoad(), () => conversations().get(threadId)));

  return {
    load,
    loadOlder: (viewport) => core.loadOlder(viewport),
    loadNewer: (viewport) => core.loadNewer(viewport),
    seek: (ordinal) => core.seek(ordinal),
    cancelSeek: () => core.cancelSeek(),
    latest: () => core.latest(),
    retry: () => core.retry(),
    remember: (ordinal) => core.remember(ordinal),
    trim: (firstOrdinal, lastOrdinal) => core.trim(firstOrdinal, lastOrdinal),
  };
}
