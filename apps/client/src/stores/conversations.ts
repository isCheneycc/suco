// The conversations the session view shows: each thread's loaded history pages, kept current by the
// orchestration events after them. A thread loads its latest page when first opened; events
// that arrive while a page loads are held and applied on top of it. A snapshot reset reloads the threads that
// were loaded and still exist. A failed load stays failed until the user retries.
import { signal, untracked } from "nsh";
import { createHistoryLoader } from "./historyLoader.ts";
import { RequestError } from "../services/connection.ts";
import { connection } from "../services/host.ts";
import { applyConversationEvent, type ConversationState, prependHistory } from "./conversation.ts";
import { onOrchestrationEvent, onOrchestrationReset, orchestration } from "./host.ts";

const PAGE = 100;

export type ConversationLoad =
  | { status: "loading" }
  /** `forbidden`: this connection may not read it (kept apart from other failures, which can be retried). */
  | { status: "failed"; error: unknown; forbidden: boolean }
  | { status: "ready"; state: ConversationState; loadingOlder: boolean; olderError: unknown | null };

/** By thread id. */
export const conversations = signal<ReadonlyMap<string, ConversationLoad>>(new Map());

const history = createHistoryLoader(
  (threadId) => connection.request("thread.history", { threadId, beforeOrdinal: null, limit: PAGE }),
  {
    loading: (id) => set(id, { status: "loading" }),
    ready: (id, state) => set(id, { status: "ready", state, loadingOlder: false, olderError: null }),
    failed: (id, error) =>
      set(id, { status: "failed", error, forbidden: error instanceof RequestError && error.code === "forbidden" }),
  },
);

function set(threadId: string, value: ConversationLoad | null) {
  const next = new Map(untracked(conversations));
  if (value) next.set(threadId, value);
  else next.delete(threadId);
  conversations.set(next);
}

/** Loads the thread's latest page the first time it is opened. A failed load waits for `retryConversation`. */
export function openConversation(threadId: string): void {
  if (!untracked(conversations).has(threadId)) void history.load(threadId);
}

export function retryConversation(threadId: string): void {
  if (conversations().get(threadId)?.status === "failed") void history.load(threadId);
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
  const before = current.state.oldestOrdinal;
  set(threadId, { ...current, loadingOlder: true, olderError: null });
  try {
    const page = await connection.request("thread.history", { threadId, beforeOrdinal: before, limit: PAGE });
    const now = conversations().get(threadId);
    if (now?.status !== "ready") return;
    set(threadId, { ...now, state: prependHistory(now.state, page), loadingOlder: false });
  } catch (error) {
    const now = conversations().get(threadId);
    if (now?.status === "ready") set(threadId, { ...now, loadingOlder: false, olderError: error });
  }
}

onOrchestrationEvent((event) => {
  history.event(event);
  if (event.type === "thread.deleted") set(event.payload.threadId, null);
  let changed: Map<string, ConversationLoad> | null = null;
  for (const [threadId, value] of conversations()) {
    if (value.status !== "ready") continue;
    const state = applyConversationEvent(value.state, event);
    if (state === value.state) continue;
    changed ??= new Map(untracked(conversations));
    changed.set(threadId, { ...value, state });
  }
  if (changed) conversations.set(changed);
});

// Events may have been skipped: what is loaded can no longer be trusted. Threads the snapshot still has reload;
// the others are gone.
onOrchestrationReset(() => {
  const loaded = [...conversations().keys()];
  conversations.set(new Map());
  history.reset();
  const threads = orchestration().threads;
  for (const threadId of loaded) if (threads.has(threadId)) void history.load(threadId);
});
