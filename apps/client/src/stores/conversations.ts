// Single source of truth for loaded conversation history: each thread holds a unidirectional contiguous
// suffix `[oldestOrdinal .. latest]`, kept current by orchestration events after it.
// Initial open loads the latest page; `loadOlderConversation` extends older history serially with in-flight
// event buffering, thumb-drag merge holding, and settled tool-run compaction; snapshot resets reload existing
// threads; failed loads stay failed until retried.
import { signal, untracked } from "nsh";
import {
  CONVERSATION_BUDGET_BYTES,
  CONVERSATION_CACHE_LIMIT,
  CONVERSATION_TAIL_MAX_BYTES,
  CONVERSATION_TAIL_MAX_ENTRIES,
  ProtectedLruOrder,
} from "./boundedCache.ts";
import { RequestError } from "../services/connection.ts";
import { connection } from "../services/host.ts";
import { applyConversationEvent, eventThreadId, type ConversationState } from "./conversation.ts";
import {
  type ConversationProtectionTier,
  estimateConversationBytes,
  pruneConversationsWithBudget,
  strongerProtectionTier,
} from "./conversationBudget.ts";
import { createHistoryLoader } from "./historyLoader.ts";
import {
  createHistoryController,
  HISTORY_WINDOW_PAGE_SIZE,
  type LoadOlderResult,
  type LoadUntilOrdinalOptions,
  type LoadUntilOrdinalResult,
  type ThreadHistoryPage,
  type ThreadHistoryQuery,
  type WindowReaderLoad,
} from "./historyWindow.ts";
import { compactHistoryWork } from "./historyWorkRuns.ts";
import { deviceCache, liveSessions, onOrchestrationEvent, onOrchestrationReset, orchestration } from "./host.ts";
import {
  conversationBudgetScaleForPressure,
  getMemoryPressureLevel,
  type MemoryPressureLevel,
  registerManagedCache,
} from "./memoryGovernor.ts";

const PAGE = HISTORY_WINDOW_PAGE_SIZE;

export type ConversationLoad = WindowReaderLoad;
export type { LoadOlderResult, LoadUntilOrdinalOptions, LoadUntilOrdinalResult };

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
const initialWaiters = new Map<string, Set<() => void>>();

function notifyInitialSettled(threadId: string): void {
  const waiters = initialWaiters.get(threadId);
  if (!waiters) return;
  initialWaiters.delete(threadId);
  for (const resolve of waiters) resolve();
}

function notifyAllInitialSettled(): void {
  for (const waiters of initialWaiters.values()) {
    for (const resolve of waiters) resolve();
  }
  initialWaiters.clear();
}

function waitForInitialLoad(threadId: string): Promise<void> {
  if (untracked(conversations).get(threadId)?.status !== "loading") return Promise.resolve();
  return new Promise<void>((resolve) => {
    let waiters = initialWaiters.get(threadId);
    if (!waiters) {
      waiters = new Set();
      initialWaiters.set(threadId, waiters);
    }
    waiters.add(resolve);
  });
}

/**
 * Registers a provider of thread IDs held by UI views or active features (DIP: avoids importing view modules).
 * - `active`: currently visible/interactive (never evicted or trimmed).
 * - `hot`: mounted in a hidden warm slot (never evicted while mounted, retained across switches).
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
  if (load.status === "loading" || (load.status === "ready" && load.loadingOlder)) return "active";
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

/** All history pages defer tool output by default; expanded tools fetch stored output on demand. */
export function requestThreadHistory(query: ThreadHistoryQuery): Promise<ThreadHistoryPage> {
  return connection.request("thread.history", { ...query, toolOutput: query.toolOutput ?? "defer" });
}

const history = createHistoryLoader(
  (threadId) => requestThreadHistory({ threadId, beforeOrdinal: null, limit: PAGE }),
  {
    loading: (id) => set(id, { status: "loading" }),
    ready: (id, state) => {
      set(id, { status: "ready", state: compactHistoryWork(state), loadingOlder: false, olderError: null });
      notifyInitialSettled(id);
      // Re-evaluate without temporary `extraActiveId` in case the caller unmounted while initial load was in flight.
      scheduleConversationPrune();
    },
    failed: (id, error) => {
      set(id, { status: "failed", error, forbidden: error instanceof RequestError && error.code === "forbidden" });
      notifyInitialSettled(id);
      scheduleConversationPrune();
    },
    warmed: (_id, state) => {
      for (const listener of warmListeners) listener(state);
    },
  },
);

const olderController = createHistoryController({
  getLoad: (threadId) => untracked(conversations).get(threadId),
  setLoad: (threadId, next) => {
    set(threadId, next);
    if (next.status === "failed" || (next.status === "ready" && !next.loadingOlder)) {
      scheduleConversationPrune();
    }
  },
  open: (threadId) => openConversation(threadId),
  waitForInitialLoad,
  fetchHistory: requestThreadHistory,
  isForbiddenError: (error) => error instanceof RequestError && error.code === "forbidden",
  pageSize: PAGE,
});

function set(threadId: string, value: ConversationLoad | null, touch = true) {
  const next = new Map(untracked(conversations));
  if (value) {
    if (touch) cacheOrder.touch(threadId);
    next.set(threadId, value);
    const pruned = pruneMap(next, threadId);
    conversations.set(pruned.next);
    notifyInvalidated(pruned.evicted, pruned.trimmed);
  } else {
    olderController.cancelThread(threadId);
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

/** Speculatively warms the thread's latest tail page without publishing failures. */
export function prefetchConversation(threadId: string): void {
  if (connection.status().phase !== "ready" || !orchestration().threads.has(threadId)) return;
  if (untracked(conversations).has(threadId)) return;
  void history.load(threadId, true);
}

/**
 * Serially loads the next older page (`beforeOrdinal: oldestOrdinal`) into `conversations`.
 * Buffers orchestration events while in flight or held during a scrollbar thumb drag, validates cursor progress,
 * compacts settled tool runs, and keeps existing loaded state on non-forbidden errors.
 */
export function loadOlderConversation(threadId: string): Promise<LoadOlderResult> {
  return olderController.loadOlder(threadId);
}

/**
 * Registers or releases a thread-level page-merge hold (e.g. while a native scrollbar thumb drag is active).
 * Applies to all in-flight older-page fetches for `threadId` (`loadOlder`, `retry`, `loadUntilOrdinal`),
 * committing any held page + buffered events immediately once the last hold releases.
 */
export function setConversationPageMergeHold(threadId: string, token: symbol, held: boolean): void {
  olderController.setHold(threadId, token, held);
}

/**
 * Repeatedly calls `loadOlderConversation` until `targetOrdinal >= oldestOrdinal` or `!hasMore`, bounded by
 * safety entry/byte limits (after settled tool-run compaction). Preserves `olderError` on failure and stops
 * cleanly without dropping loaded pages on cancellation.
 */
export function loadConversationUntilOrdinal(
  threadId: string,
  targetOrdinal: number,
  options?: LoadUntilOrdinalOptions,
): Promise<LoadUntilOrdinalResult> {
  return olderController.loadUntilOrdinal(threadId, targetOrdinal, options);
}

onOrchestrationEvent((event) => {
  history.event(event);
  olderController.onEvent(event);
  if (event.type === "thread.deleted") {
    set(event.payload.threadId, null);
    notifyInitialSettled(event.payload.threadId);
    return;
  }
  const threadId = eventThreadId(event);
  if (!threadId) return;
  const current = untracked(conversations);
  const value = current.get(threadId);
  if (value?.status !== "ready") return;
  let state = applyConversationEvent(value.state, event);
  if (state !== value.state) {
    if (
      event.type === "turn.completed" ||
      ((state.historyWorkRuns?.length ?? 0) > 0 && state.items !== value.state.items)
    ) {
      state = compactHistoryWork(state);
    }
    const changed = new Map(current);
    changed.set(threadId, { ...value, state });
    const pruned = pruneMap(changed);
    conversations.set(pruned.next);
    notifyInvalidated(pruned.evicted, pruned.trimmed);
  }
});

// Events may have been skipped: what is loaded can no longer be trusted. Threads the snapshot still has reload;
// the others are gone.
function resetConversations() {
  olderController.reset();
  notifyAllInitialSettled();
  conversationEpoch.set(untracked(conversationEpoch) + 1);
  cacheOrder.clear();
  conversations.set(new Map());
  history.reset();
}

onOrchestrationReset(() => {
  const loaded = [...untracked(conversations).keys()];
  resetConversations();
  const threads = untracked(orchestration).threads;
  for (const threadId of loaded) if (threads.has(threadId)) void history.load(threadId);
});

deviceCache.onClear(() => resetConversations());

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
