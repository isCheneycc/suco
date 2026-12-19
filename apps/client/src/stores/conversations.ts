// The conversations the session view shows: each thread's loaded history pages, kept current by the
// orchestration events after them. A thread loads its latest page when first opened; events
// that arrive while a page loads are held and applied on top of it. A snapshot reset reloads the threads that
// were loaded and still exist. A failed load stays failed until the user retries.
import { signal, untracked } from "nsh";
import { CONVERSATION_CACHE_LIMIT, ProtectedLruOrder } from "./boundedCache.ts";
import { createHistoryLoader } from "./historyLoader.ts";
import { RequestError } from "../services/connection.ts";
import { connection } from "../services/host.ts";
import { applyConversationEvent, type ConversationState, prependHistory } from "./conversation.ts";
import { deviceCache, liveSessions, onOrchestrationEvent, onOrchestrationReset, orchestration } from "./host.ts";

const PAGE = 100;

export type ConversationLoad =
  | { status: "loading" }
  /** `forbidden`: this connection may not read it (kept apart from other failures, which can be retried). */
  | { status: "failed"; error: unknown; forbidden: boolean }
  | { status: "ready"; state: ConversationState; loadingOlder: boolean; olderError: unknown | null };

/** By thread id. */
export const conversations = signal<ReadonlyMap<string, ConversationLoad>>(new Map());

/** A snapshot may replace even a thread with the same id and creation time. */
export const conversationEpoch = signal(0);
const olderRequests = new Map<string, object>();

const cacheOrder = new ProtectedLruOrder();
const protectedSources = new Set<() => Iterable<string>>();
const warmListeners = new Set<(state: ConversationState) => void>();

/** Registers a provider of thread IDs currently visible in UI views (main view, side chat, workbench) that must never be evicted. */
export function addProtectedConversations(source: () => Iterable<string>): () => void {
  protectedSources.add(source);
  return () => protectedSources.delete(source);
}

/** Subscribes to speculative prefetch completions (used to pre-warm tail Markdown parse caches before click). */
export function onConversationWarmed(listener: (state: ConversationState) => void): () => void {
  warmListeners.add(listener);
  return () => warmListeners.delete(listener);
}

function collectProtectedIds(extraId?: string): Set<string> {
  const ids = new Set<string>();
  if (extraId) ids.add(extraId);
  for (const source of protectedSources) {
    for (const id of source()) ids.add(id);
  }
  for (const [id, session] of untracked(liveSessions)) {
    if (session.state !== "closed" || session.stop !== null || session.goal?.status === "active") ids.add(id);
  }
  const state = untracked(orchestration);
  for (const id of state.activeTurns.keys()) ids.add(id);
  for (const [id, requests] of state.pendingRequests) {
    if (requests.length > 0) ids.add(id);
  }
  for (const [id, entries] of state.queues) {
    if (entries.length > 0) ids.add(id);
  }
  return ids;
}

function isProtectedLoad(id: string, load: ConversationLoad, protectedIds: ReadonlySet<string>): boolean {
  return protectedIds.has(id) || load.status === "loading" || (load.status === "ready" && load.loadingOlder);
}

function pruneMap(
  entries: ReadonlyMap<string, ConversationLoad>,
  extraProtectedId?: string,
): ReadonlyMap<string, ConversationLoad> {
  const protectedIds = collectProtectedIds(extraProtectedId);
  return cacheOrder.prune(entries, (id, value) => isProtectedLoad(id, value, protectedIds), CONVERSATION_CACHE_LIMIT)
    .next;
}

const history = createHistoryLoader(
  (threadId) => connection.request("thread.history", { threadId, beforeOrdinal: null, limit: PAGE }),
  {
    loading: (id) => set(id, { status: "loading" }),
    ready: (id, state) => set(id, { status: "ready", state, loadingOlder: false, olderError: null }),
    failed: (id, error) =>
      set(id, { status: "failed", error, forbidden: error instanceof RequestError && error.code === "forbidden" }),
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
    conversations.set(pruneMap(next, threadId));
  } else {
    cacheOrder.delete(threadId);
    next.delete(threadId);
    conversations.set(next);
  }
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
  if (pruned !== current) conversations.set(pruned);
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

/** Loads the page before the oldest loaded entry. */
export async function loadOlder(threadId: string): Promise<void> {
  const current = conversations().get(threadId);
  if (current?.status !== "ready" || current.loadingOlder || !current.state.hasMore) return;
  const request = {};
  olderRequests.set(threadId, request);
  const before = current.state.oldestOrdinal;
  set(threadId, { ...current, loadingOlder: true, olderError: null });
  try {
    const page = await connection.request("thread.history", { threadId, beforeOrdinal: before, limit: PAGE });
    if (olderRequests.get(threadId) !== request) return;
    const now = conversations().get(threadId);
    if (now?.status !== "ready") return;
    set(threadId, { ...now, state: prependHistory(now.state, page), loadingOlder: false });
  } catch (error) {
    if (olderRequests.get(threadId) !== request) return;
    const now = conversations().get(threadId);
    if (now?.status === "ready") set(threadId, { ...now, loadingOlder: false, olderError: error });
  } finally {
    if (olderRequests.get(threadId) === request) olderRequests.delete(threadId);
  }
}

onOrchestrationEvent((event) => {
  history.event(event);
  if (event.type === "thread.deleted") {
    olderRequests.delete(event.payload.threadId);
    set(event.payload.threadId, null);
  }
  let changed: Map<string, ConversationLoad> | null = null;
  for (const [threadId, value] of conversations()) {
    if (value.status !== "ready") continue;
    const state = applyConversationEvent(value.state, event);
    if (state === value.state) continue;
    changed ??= new Map(untracked(conversations));
    changed.set(threadId, { ...value, state });
  }
  if (changed) conversations.set(pruneMap(changed));
});

// Events may have been skipped: what is loaded can no longer be trusted. Threads the snapshot still has reload;
// the others are gone.
function resetConversations() {
  olderRequests.clear();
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
