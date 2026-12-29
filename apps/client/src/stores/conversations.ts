// The conversations the session view shows: each thread's loaded history pages, kept current by the
// orchestration events after them. A thread loads its latest page when first opened; events
// that arrive while a page loads are held and applied on top of it. A snapshot reset reloads the threads that
// were loaded and still exist. A failed load stays failed until the user retries.
import type { OrchestrationEvent, UnknownEvent } from "@suco/protocol/client";
import { signal, untracked } from "nsh";
import {
  CONVERSATION_BUDGET_BYTES,
  CONVERSATION_CACHE_LIMIT,
  CONVERSATION_TAIL_MAX_BYTES,
  CONVERSATION_TAIL_MAX_ENTRIES,
  ProtectedLruOrder,
} from "./boundedCache.ts";
import { checkHistoryProgress, createHistoryLoader, STALLED_HISTORY } from "./historyLoader.ts";
import { RequestError } from "../services/connection.ts";
import { connection } from "../services/host.ts";
import { applyConversationEvent, type ConversationState, prependHistoryWithBufferedEvents } from "./conversation.ts";
import {
  type ConversationProtectionTier,
  estimateConversationBytes,
  planHistoryTrim,
  pruneConversationsWithBudget,
  strongerProtectionTier,
  TrimBaselineTracker,
  trimConversationToTail,
  type TrimHistoryOptions,
} from "./conversationBudget.ts";
import { deviceCache, liveSessions, onOrchestrationEvent, onOrchestrationReset, orchestration } from "./host.ts";
import {
  conversationBudgetScaleForPressure,
  getMemoryPressureLevel,
  type MemoryPressureLevel,
  registerManagedCache,
} from "./memoryGovernor.ts";

const PAGE = 100;

export type ConversationLoad =
  | { status: "loading" }
  /** `forbidden`: this connection may not read it (kept apart from other failures, which can be retried). */
  | { status: "failed"; error: unknown; forbidden: boolean }
  | { status: "ready"; state: ConversationState; loadingOlder: boolean; olderError: unknown | null };

export interface ConversationInvalidationEvent {
  readonly evicted: readonly string[];
  readonly trimmed: readonly string[];
}

/** By thread id. */
export const conversations = signal<ReadonlyMap<string, ConversationLoad>>(new Map());

/** A snapshot may replace even a thread with the same id and creation time. */
export const conversationEpoch = signal(0);
const olderRequests = new Map<string, object>();
const olderBuffers = new Map<string, (OrchestrationEvent | UnknownEvent)[]>();
/** Separates persisted pre-search/locate baselines from armed deferred trims waiting on `loadOlder`. */
const trimBaselines = new TrimBaselineTracker();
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
  // Drop stored search/locate baselines for evicted threads while keeping paused baselines for trimmed ones (R3-S2).
  for (const id of evicted) trimBaselines.delete(id);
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
  return pruneConversationsWithBudget(entries, cacheOrder, {
    classify: (id, value) => classifyLoad(id, value, tiers),
    replaceState: (value, nextState) =>
      value.status === "ready" ? { ...value, state: nextState, olderError: null } : value,
    maxUnprotected: Math.max(1, Math.floor(CONVERSATION_CACHE_LIMIT * scale)),
    maxTotalBytes: Math.max(CONVERSATION_TAIL_MAX_BYTES, Math.floor(CONVERSATION_BUDGET_BYTES * scale)),
    tailMaxEntries: Math.max(25, Math.floor(CONVERSATION_TAIL_MAX_ENTRIES * scale)),
    tailMaxBytes: Math.max(256 * 1024, Math.floor(CONVERSATION_TAIL_MAX_BYTES * scale)),
  });
}

const history = createHistoryLoader(
  (threadId) => connection.request("thread.history", { threadId, beforeOrdinal: null, limit: PAGE }),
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

// A visible reader can veto a trim while navigating or before its visible range is known.
// Hidden slots remain governed by the normal hot-cache budget.
interface HistoryReader {
  threadId: string;
  atRest(): boolean;
  floor(): number | null;
}
const readers = signal<readonly HistoryReader[]>([]);

export function protectVisibleHistory(threadId: string, atRest: () => boolean, floor: () => number | null): () => void {
  const reader = { threadId, atRest, floor };
  readers.set([...untracked(readers), reader]);
  return () => readers.set(untracked(readers).filter((entry) => entry !== reader));
}

/** React to another pane finishing a read or going away, without a retry loop. */
export function readersAtEnd(threadId: string): boolean {
  return readers().every((reader) => reader.threadId !== threadId || reader.atRest());
}

export type TrimConversationOutcome = "trimmed" | "noop" | "deferred";

/**
 * Records (or strengthens via `max`) the pre-search / pre-locate baseline ordinal for `threadId`
 * and disarms any in-flight deferred trim so active search or locate is never truncated mid-operation.
 */
export function recordConversationTrimBaseline(threadId: string, minOrdinal: number | null): void {
  if (minOrdinal !== null && minOrdinal > 0) {
    trimBaselines.record(threadId, minOrdinal);
  } else {
    trimBaselines.pause(threadId);
  }
}

/**
 * Pauses (disarms) any armed deferred trim for `threadId` WITHOUT forgetting its stored baseline floor
 * (e.g. when the user starts a `locate()`, scrolls up to read older messages, or re-opens `⌘F`).
 */
export function pauseConversationTrim(threadId: string): void {
  trimBaselines.pause(threadId);
}

/** Returns whether `threadId` currently has a stored pre-search/locate baseline waiting to be restored. */
export function hasConversationTrimBaseline(threadId: string): boolean {
  return trimBaselines.baselineOf(threadId) !== null;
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
 * Explicitly trims older pages from a loaded conversation (e.g. after closing `⌘F` or leaving a search-expanded thread).
 * If `loadOlder` is currently in flight, merges with any stored baseline via `max` and arms deferred execution
 * until `loadOlder` settles (unless paused by a newer `locate()`, `⌘F`, or scroll-up).
 */
export function trimConversation(threadId: string, options: TrimHistoryOptions = {}): TrimConversationOutcome {
  const current = untracked(conversations);
  const load = current.get(threadId);
  if (load?.status !== "ready") return "noop";
  const floors = untracked(readers)
    .filter((reader) => reader.threadId === threadId)
    .map((reader) => untracked(reader.floor));
  const plan = planHistoryTrim(trimBaselines, threadId, options, load.loadingOlder, floors);
  if (!plan) return "deferred";
  const trimmedState = trimConversationToTail(load.state, plan);
  if (trimmedState === load.state) return "noop";
  const next = new Map(current);
  next.set(threadId, { ...load, state: trimmedState, olderError: null });
  conversations.set(next);
  notifyInvalidated([], [threadId]);
  return "trimmed";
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

export function prefetchConversation(threadId: string): void {
  if (connection.status().phase !== "ready" || !orchestration().threads.has(threadId) || conversations().has(threadId))
    return;
  void history.load(threadId, true);
}

/** A new target may retry a transport error. A stalled cursor requires an explicit retry. */
export function beginHistoryNavigation(threadId: string, ordinal: number, retry = false): void {
  pauseConversationTrim(threadId);
  const load = untracked(conversations).get(threadId);
  if (
    load?.status === "ready" &&
    load.olderError !== null &&
    (retry || load.olderError !== STALLED_HISTORY) &&
    load.state.hasMore &&
    load.state.oldestOrdinal !== null &&
    ordinal < load.state.oldestOrdinal
  ) {
    set(threadId, { ...load, olderError: null });
  }
}

/** Loads the page before the oldest loaded entry. */
export async function loadOlder(threadId: string): Promise<void> {
  const current = conversations().get(threadId);
  if (current?.status !== "ready" || current.loadingOlder || !current.state.hasMore) return;
  const request = {};
  const buffered: (OrchestrationEvent | UnknownEvent)[] = [];
  olderRequests.set(threadId, request);
  olderBuffers.set(threadId, buffered);
  const before = current.state.oldestOrdinal;
  set(threadId, { ...current, loadingOlder: true, olderError: null });
  try {
    const page = await connection.request("thread.history", { threadId, beforeOrdinal: before, limit: PAGE });
    if (olderRequests.get(threadId) !== request) return;
    const now = conversations().get(threadId);
    if (now?.status !== "ready") return;
    const state = prependHistoryWithBufferedEvents(now.state, page, buffered);
    checkHistoryProgress(state, before);
    set(threadId, {
      ...now,
      state,
      loadingOlder: false,
    });
  } catch (error) {
    if (olderRequests.get(threadId) !== request) return;
    const now = conversations().get(threadId);
    if (now?.status === "ready") set(threadId, { ...now, loadingOlder: false, olderError: error });
  } finally {
    if (olderRequests.get(threadId) === request) {
      olderRequests.delete(threadId);
      olderBuffers.delete(threadId);
      const armedFloor = trimBaselines.takeArmed(threadId);
      if (armedFloor !== null) {
        // Keep the baseline if a reader vetoes this flush. Its next stable end retries it.
        if (armedFloor > 0) trimBaselines.record(threadId, armedFloor);
        trimConversation(threadId);
      }
      // Re-evaluate global budget without temporary `loadingOlder` / `extraActiveId` protection (R2-S1).
      scheduleConversationPrune();
    }
  }
}

onOrchestrationEvent((event) => {
  history.event(event);
  if (event.type === "thread.deleted") {
    olderRequests.delete(event.payload.threadId);
    olderBuffers.delete(event.payload.threadId);
    trimBaselines.delete(event.payload.threadId);
    set(event.payload.threadId, null);
  }
  for (const [threadId, buffer] of olderBuffers) {
    const payload = event.type === "unknown" ? null : (event.payload as { threadId?: string });
    const target =
      event.type === "turn.requested"
        ? event.payload.turn.threadId
        : event.type === "item.recorded"
          ? event.payload.item.threadId
          : event.type === "request.opened"
            ? event.payload.request.threadId
            : payload?.threadId;
    if (target === threadId) buffer.push(event);
  }
  let changed: Map<string, ConversationLoad> | null = null;
  for (const [threadId, value] of conversations()) {
    if (value.status !== "ready") continue;
    const state = applyConversationEvent(value.state, event);
    if (state === value.state) continue;
    changed ??= new Map(untracked(conversations));
    changed.set(threadId, { ...value, state });
  }
  if (changed) {
    const pruned = pruneMap(changed);
    conversations.set(pruned.next);
    notifyInvalidated(pruned.evicted, pruned.trimmed);
  }
});

// Events may have been skipped: what is loaded can no longer be trusted. Threads the snapshot still has reload;
// the others are gone.
function resetConversations() {
  olderRequests.clear();
  olderBuffers.clear();
  trimBaselines.clear();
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

deviceCache.onClear(resetConversations);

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
