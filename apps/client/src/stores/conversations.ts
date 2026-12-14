// The conversations the session view shows: each thread's loaded history pages, kept current by the
// orchestration events after them. A thread loads its latest page when first opened; events
// that arrive while a page loads are held and applied on top of it. A snapshot reset reloads the threads that
// were loaded and still exist. A failed load stays failed until the user retries.
import { signal } from "nsh";
import type { OrchestrationEvent, UnknownEvent } from "@suco/protocol";
import { RequestError } from "../services/connection.ts";
import { connection, describeFailure } from "../services/host.ts";
import { applyConversationEvent, type ConversationState, fromHistory, prependHistory } from "./conversation.ts";
import { onOrchestrationEvent, onOrchestrationReset, orchestration } from "./host.ts";

const PAGE = 100;

export type ConversationLoad =
  | { status: "loading" }
  /** `forbidden`: this connection may not read it (kept apart from other failures, which can be retried). */
  | { status: "failed"; error: string; forbidden: boolean }
  | { status: "ready"; state: ConversationState; loadingOlder: boolean; olderError: string | null };

/** By thread id. */
export const conversations = signal<ReadonlyMap<string, ConversationLoad>>(new Map());

/** Events of any thread that arrived while a thread's page loaded; filtered by sequence and thread on apply. */
const pending = new Map<string, { held: (OrchestrationEvent | UnknownEvent)[] }>();

function set(threadId: string, value: ConversationLoad | null) {
  const next = new Map(conversations());
  if (value) next.set(threadId, value);
  else next.delete(threadId);
  conversations.set(next);
}

/** Loads the thread's latest page the first time it is opened. A failed load waits for `retryConversation`. */
export function openConversation(threadId: string): void {
  if (!conversations().has(threadId)) void loadLatest(threadId);
}

export function retryConversation(threadId: string): void {
  if (conversations().get(threadId)?.status === "failed") void loadLatest(threadId);
}

async function loadLatest(threadId: string): Promise<void> {
  const mine = { held: [] };
  pending.set(threadId, mine);
  set(threadId, { status: "loading" });
  try {
    const page = await connection.request("thread.history", { threadId, beforeOrdinal: null, limit: PAGE });
    if (pending.get(threadId) !== mine) return; // superseded: reloaded, or the thread was deleted
    pending.delete(threadId);
    let state = fromHistory(page);
    for (const event of mine.held) state = applyConversationEvent(state, event);
    set(threadId, { status: "ready", state, loadingOlder: false, olderError: null });
  } catch (error) {
    if (pending.get(threadId) !== mine) return;
    pending.delete(threadId);
    const forbidden = error instanceof RequestError && error.code === "forbidden";
    set(threadId, { status: "failed", error: describeFailure(error), forbidden });
  }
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
    if (now?.status === "ready") set(threadId, { ...now, loadingOlder: false, olderError: describeFailure(error) });
  }
}

onOrchestrationEvent((event) => {
  if (event.type === "thread.deleted") {
    // A load still under way is dropped too, so its late answer does not bring the thread back.
    pending.delete(event.payload.threadId);
    set(event.payload.threadId, null);
  }
  for (const wait of pending.values()) wait.held.push(event);
  let changed: Map<string, ConversationLoad> | null = null;
  for (const [threadId, value] of conversations()) {
    if (value.status !== "ready") continue;
    const state = applyConversationEvent(value.state, event);
    if (state === value.state) continue;
    changed ??= new Map(conversations());
    changed.set(threadId, { ...value, state });
  }
  if (changed) conversations.set(changed);
});

// Events may have been skipped: what is loaded can no longer be trusted. Threads the snapshot still has reload;
// the others are gone.
onOrchestrationReset(() => {
  const loaded = [...conversations().keys()];
  conversations.set(new Map());
  pending.clear();
  const threads = orchestration().threads;
  for (const threadId of loaded) if (threads.has(threadId)) void loadLatest(threadId);
});
