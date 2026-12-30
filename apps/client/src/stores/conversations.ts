// The conversations the session view shows: each thread's loaded history pages, kept current by the
// orchestration events after them. A thread loads its latest page when first opened; events
// that arrive while a page loads are held and applied on top of it. A snapshot reset reloads the threads that
// were loaded and still exist. A failed load stays failed until the user retries.
import { signal, untracked } from "nsh";
import {
  CONVERSATION_BUDGET_BYTES,
  CONVERSATION_CACHE_LIMIT,
  CONVERSATION_TAIL_MAX_BYTES,
  CONVERSATION_TAIL_MAX_ENTRIES,
  ProtectedLruOrder,
} from "./boundedCache.ts";
import { createHistoryLoader } from "./historyLoader.ts";
import { RequestError } from "../services/connection.ts";
import { connection } from "../services/host.ts";
import { applyConversationEvent, eventThreadId, type ConversationState } from "./conversation.ts";
import {
  type ConversationProtectionTier,
  estimateConversationBytes,
  pruneConversationsWithBudget,
  strongerProtectionTier,
  trimConversationToTail,
} from "./conversationBudget.ts";
import {
  HISTORY_WINDOW_PAGE_SIZE,
  type HistoryWindowPane,
  type JoinedAnchorPrefetch,
  type ThreadHistoryPage,
  type ThreadHistoryQuery,
  type WindowReaderLoad,
  windowContainsOrdinal,
} from "./historyWindow.ts";
import { AnchorPrefetcher, sharedHistoryWindowCache } from "./historyWindowCache.ts";
import { deviceCache, liveSessions, onOrchestrationEvent, onOrchestrationReset, orchestration } from "./host.ts";
import {
  conversationBudgetScaleForPressure,
  getMemoryPressureLevel,
  type MemoryPressureLevel,
  registerManagedCache,
} from "./memoryGovernor.ts";

const PAGE = HISTORY_WINDOW_PAGE_SIZE;

export type ConversationLoad = WindowReaderLoad;

export interface ConversationInvalidationEvent {
  readonly evicted: readonly string[];
  readonly trimmed: readonly string[];
}

/** By thread id. */
export const conversations = signal<ReadonlyMap<string, ConversationLoad>>(new Map());

/** A snapshot may replace even a thread with the same id and creation time. */
export const conversationEpoch = signal(0);
let pruneScheduled = false;

const cacheOrder = new ProtectedLruOrder();
const protectedSources = new Set<{
  source: () => Iterable<string>;
  tier: Exclude<ConversationProtectionTier, "cold">;
}>();
const warmListeners = new Set<(state: ConversationState) => void>();
const invalidationListeners = new Set<(event: ConversationInvalidationEvent) => void>();

/**
 * Registers a provider of thread IDs held by UI views or active features (DIP: avoids importing view modules).
 * - `active`: currently visible/interactive (never evicted or trimmed).
 * - `hot`: mounted in a hidden warm slot (never evicted while mounted, may trim old pages under byte pressure).
 * - `background`: non-visible live activity (never evicted, may trim old pages under byte pressure).
 */
export function addProtectedConversations(
  source: () => Iterable<string>,
  tier: Exclude<ConversationProtectionTier, "cold"> = "hot",
): () => void {
  const entry = { source, tier };
  protectedSources.add(entry);
  return () => protectedSources.delete(entry);
}

/** Subscribes to speculative prefetch completions (used to pre-warm tail Markdown parse caches before click). */
export function onConversationWarmed(listener: (state: ConversationState) => void): () => void {
  warmListeners.add(listener);
  return () => warmListeners.delete(listener);
}

/**
 * Subscribes to conversation cache evictions and history trims (DIP: lets derived caches like `messageRows`
 * and hidden retained slots drop stale references without introducing circular imports).
 */
export function onConversationInvalidated(listener: (event: ConversationInvalidationEvent) => void): () => void {
  invalidationListeners.add(listener);
  return () => invalidationListeners.delete(listener);
}

function notifyInvalidated(evicted: readonly string[], trimmed: readonly string[]): void {
  if (evicted.length === 0 && trimmed.length === 0) return;
  const event: ConversationInvalidationEvent = { evicted, trimmed };
  for (const listener of invalidationListeners) listener(event);
}

function collectProtectionTiers(extraActiveId?: string): Map<string, ConversationProtectionTier> {
  const tiers = new Map<string, ConversationProtectionTier>();
  const raise = (id: string, tier: ConversationProtectionTier) => {
    const prev = tiers.get(id);
    tiers.set(id, prev ? strongerProtectionTier(prev, tier) : tier);
  };
  if (extraActiveId) raise(extraActiveId, "active");
  for (const { source, tier } of protectedSources) {
    for (const id of source()) raise(id, tier);
  }
  for (const [id, session] of untracked(liveSessions)) {
    if (session.state !== "closed" || session.stop !== null || session.goal?.status === "active") {
      raise(id, "background");
    }
  }
  const state = untracked(orchestration);
  for (const id of state.activeTurns.keys()) raise(id, "background");
  for (const [id, requests] of state.pendingRequests) {
    if (requests.length > 0) raise(id, "background");
  }
  for (const [id, entries] of state.queues) {
    if (entries.length > 0) raise(id, "background");
  }
  return tiers;
}

function classifyLoad(
  id: string,
  load: ConversationLoad,
  tiers: ReadonlyMap<string, ConversationProtectionTier>,
): ConversationProtectionTier {
  if (load.status === "loading") return "active";
  return tiers.get(id) ?? "cold";
}

function pruneMap(
  entries: ReadonlyMap<string, ConversationLoad>,
  extraActiveId?: string,
  pressure: MemoryPressureLevel = getMemoryPressureLevel(),
): { next: ReadonlyMap<string, ConversationLoad>; evicted: string[]; trimmed: string[] } {
  const tiers = collectProtectionTiers(extraActiveId);
  const scale = conversationBudgetScaleForPressure(pressure);
  const tailMaxEntries = Math.max(25, Math.floor(CONVERSATION_TAIL_MAX_ENTRIES * scale));
  const tailMaxBytes = Math.max(256 * 1024, Math.floor(CONVERSATION_TAIL_MAX_BYTES * scale));
  return pruneConversationsWithBudget(entries, cacheOrder, {
    classify: (id, value) => classifyLoad(id, value, tiers),
    replaceState: (value, nextState) =>
      value.status === "ready" ? { ...value, state: nextState, olderError: null } : value,
    maxUnprotected: Math.max(1, Math.floor(CONVERSATION_CACHE_LIMIT * scale)),
    maxTotalBytes: Math.max(CONVERSATION_TAIL_MAX_BYTES, Math.floor(CONVERSATION_BUDGET_BYTES * scale)),
    tailMaxEntries,
    tailMaxBytes,
    allowTrimRunningTurn: true,
    perEntryTailTriggerEntries: tailMaxEntries * 2,
    perEntryTailTriggerBytes: tailMaxBytes * 2,
  });
}

/** All reader windows use summaries. Only expanded tools request their stored output. */
export function requestThreadHistory(query: ThreadHistoryQuery): Promise<ThreadHistoryPage> {
  return connection.request("thread.history", { ...query, toolOutput: query.toolOutput ?? "defer" });
}

const anchorPrefetcher = new AnchorPrefetcher(
  (threadId, aroundOrdinal) => requestThreadHistory({ threadId, beforeOrdinal: null, limit: PAGE, aroundOrdinal }),
  sharedHistoryWindowCache,
  {
    getPressure: getMemoryPressureLevel,
    onWarmed: (state) => {
      for (const listener of warmListeners) listener(state);
    },
  },
);

/** Joins an in-flight hover anchor prefetch for `(threadId, ordinal)` if one matches, avoiding a duplicate RPC. */
export function joinHistoryAnchorPrefetch(threadId: string, ordinal: number): Promise<JoinedAnchorPrefetch> | null {
  return anchorPrefetcher.join(threadId, ordinal);
}

const history = createHistoryLoader(
  (threadId) => requestThreadHistory({ threadId, beforeOrdinal: null, limit: PAGE }),
  {
    loading: (id) => set(id, { status: "loading" }),
    ready: (id, state) => {
      set(id, { status: "ready", state, loadingOlder: false, olderError: null });
      // Re-evaluate without temporary `extraActiveId` in case the caller unmounted while initial load was in flight.
      scheduleConversationPrune();
    },
    failed: (id, error) => {
      set(id, { status: "failed", error, forbidden: error instanceof RequestError && error.code === "forbidden" });
      scheduleConversationPrune();
    },
    warmed: (_id, state) => {
      for (const listener of warmListeners) listener(state);
    },
  },
);

function set(threadId: string, value: ConversationLoad | null, touch = true) {
  const next = new Map(untracked(conversations));
  if (value) {
    if (touch) cacheOrder.touch(threadId);
    next.set(threadId, value);
    const pruned = pruneMap(next, threadId);
    conversations.set(pruned.next);
    notifyInvalidated(pruned.evicted, pruned.trimmed);
  } else {
    cacheOrder.delete(threadId);
    const existed = next.delete(threadId);
    conversations.set(next);
    if (existed) notifyInvalidated([threadId], []);
  }
}

/**
 * Schedules a coalesced budget re-evaluation (e.g. after a retained slot unmounts or a protection tier drops)
 * so downgraded sessions actively shed history memory without waiting for an unrelated write.
 */
export function scheduleConversationPrune(): void {
  if (pruneScheduled) return;
  pruneScheduled = true;
  queueMicrotask(() => {
    pruneScheduled = false;
    const current = untracked(conversations);
    if (current.size === 0) return;
    const pruned = pruneMap(current);
    if (pruned.next !== current) {
      conversations.set(pruned.next);
      notifyInvalidated(pruned.evicted, pruned.trimmed);
    }
  });
}

/**
 * Trims a live-tail entry in global `conversations` on behalf of a settled live-mode `HistoryReader`
 * when no other visible pane is using that live tail.
 */
export function tryTrimGlobalTail(threadId: string, minOrdinal: number, maxEntries: number, maxBytes: number): boolean {
  const current = untracked(conversations);
  const load = current.get(threadId);
  if (load?.status !== "ready") return false;
  const trimmedState = trimConversationToTail(load.state, {
    minOrdinal,
    maxEntries,
    maxBytes,
    allowTrimRunningTurn: true,
  });
  if (trimmedState === load.state) return false;
  const next = new Map(current);
  next.set(threadId, { ...load, state: trimmedState, olderError: null });
  conversations.set(next);
  notifyInvalidated([], [threadId]);
  return true;
}

/** Loads the thread's latest page the first time it is opened. A failed load waits for `retryConversation`. */
export function openConversation(threadId: string): void {
  cacheOrder.touch(threadId);
  const current = untracked(conversations);
  if (!current.has(threadId)) {
    void history.load(threadId);
    return;
  }
  const pruned = pruneMap(current, threadId);
  if (pruned.next !== current) {
    conversations.set(pruned.next);
    notifyInvalidated(pruned.evicted, pruned.trimmed);
  }
}

export function retryConversation(threadId: string): void {
  if (conversations().get(threadId)?.status === "failed") {
    cacheOrder.touch(threadId);
    void history.load(threadId);
  }
}

export function prefetchConversation(threadId: string, pane: HistoryWindowPane = "main"): void {
  if (connection.status().phase !== "ready" || !orchestration().threads.has(threadId)) return;
  const anchorOrdinal = sharedHistoryWindowCache.getRememberedOrdinal(pane, threadId);
  const current = untracked(conversations).get(threadId);
  if (anchorOrdinal !== null) {
    if (current?.status === "ready" && windowContainsOrdinal(current.state, anchorOrdinal)) return;
    if (sharedHistoryWindowCache.findCovering(pane, threadId, anchorOrdinal) !== null) {
      if (!current) void history.load(threadId, true);
      return;
    }
    void anchorPrefetcher.prefetch(threadId, anchorOrdinal);
    return;
  }
  if (current) return;
  void history.load(threadId, true);
}

onOrchestrationEvent((event) => {
  history.event(event);
  anchorPrefetcher.event(event);
  sharedHistoryWindowCache.applyEvent(event, getMemoryPressureLevel());
  if (event.type === "thread.deleted") {
    set(event.payload.threadId, null);
    return;
  }
  const threadId = eventThreadId(event);
  if (!threadId) return;
  const current = untracked(conversations);
  const value = current.get(threadId);
  if (value?.status !== "ready") return;
  const state = applyConversationEvent(value.state, event);
  if (state !== value.state) {
    const changed = new Map(current);
    changed.set(threadId, { ...value, state });
    const pruned = pruneMap(changed);
    conversations.set(pruned.next);
    notifyInvalidated(pruned.evicted, pruned.trimmed);
  }
});

// Events may have been skipped: what is loaded can no longer be trusted. Threads the snapshot still has reload;
// the others are gone.
function resetConversations(clearWindowMemory: boolean) {
  anchorPrefetcher.reset();
  if (clearWindowMemory) {
    sharedHistoryWindowCache.clear();
  } else {
    sharedHistoryWindowCache.onReset(new Set(untracked(orchestration).threads.keys()));
  }
  conversationEpoch.set(untracked(conversationEpoch) + 1);
  cacheOrder.clear();
  conversations.set(new Map());
  history.reset();
}

onOrchestrationReset(() => {
  const loaded = [...untracked(conversations).keys()];
  resetConversations(false);
  const threads = untracked(orchestration).threads;
  for (const threadId of loaded) if (threads.has(threadId)) void history.load(threadId);
});

deviceCache.onClear(() => resetConversations(true));

registerManagedCache({
  name: "stores.historyWindows",
  estimatedBytes: () => sharedHistoryWindowCache.estimatedBytes(),
  onThreadDeleted: (threadId) => sharedHistoryWindowCache.deleteThread(threadId),
  onReset: (liveThreadIds) => {
    anchorPrefetcher.reset();
    sharedHistoryWindowCache.onReset(liveThreadIds);
  },
  onClear: () => {
    anchorPrefetcher.reset();
    sharedHistoryWindowCache.clear();
  },
  trim: (level) => sharedHistoryWindowCache.trimForPressure(level),
});

registerManagedCache({
  name: "stores.conversations",
  estimatedBytes() {
    let total = 0;
    for (const load of untracked(conversations).values()) {
      if (load.status === "ready") total += estimateConversationBytes(load.state);
    }
    return total;
  },
  trim(level) {
    if (level === "normal") return;
    const current = untracked(conversations);
    if (current.size === 0) return;
    const pruned = pruneMap(current, undefined, level);
    if (pruned.next !== current) {
      conversations.set(pruned.next);
      notifyInvalidated(pruned.evicted, pruned.trimmed);
    }
  },
});
