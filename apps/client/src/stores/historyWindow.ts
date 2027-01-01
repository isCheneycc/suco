// Pure unidirectional contiguous-suffix history core (`[oldestOrdinal .. latest]`).
// Zero NSH imports so `node:test` verifies page merging, event buffering, thumb-drag merge holding,
// stall detection, bounded `loadUntilOrdinal`, and cancellation/reset safety directly.
import type { OrchestrationEvent, RpcParams, ThreadHistory, UnknownEvent } from "@suco/protocol/client";
import { eventThreadId, type ConversationState, prependHistoryWithBufferedEvents } from "./conversation.ts";
import { estimateConversationBytes } from "./conversationBudget.ts";
import { checkHistoryProgress } from "./historyLoader.ts";
import { compactHistoryWork } from "./historyWorkRuns.ts";

// Sized for `toolOutput: "defer"` (protocol max 500; Host enforces a 1 MiB soft byte budget per page while
// preserving oversized single anchors): collapsed coding-agent turns typically span many underlying items,
// so 250 items give a meaningfully deeper cold-open tail in a single round trip.
export const HISTORY_WINDOW_PAGE_SIZE = 250;
export const DEFAULT_LOAD_UNTIL_MAX_ENTRIES = 4000;
export const DEFAULT_LOAD_UNTIL_MAX_BYTES = 24 * 1024 * 1024;

export type ThreadHistoryPage = ThreadHistory;
export type ThreadHistoryQuery = RpcParams<"thread.history">;

export type WindowReaderLoad =
  | { status: "loading" }
  | { status: "failed"; error: unknown; forbidden: boolean }
  | {
      status: "ready";
      state: ConversationState;
      loadingOlder: boolean;
      olderError: unknown | null;
    };

export type LoadOlderResult = "loaded" | "noop" | "cancelled" | "failed";

export type LoadUntilOrdinalResult = "reached" | "not_found" | "cancelled" | "failed" | "limit";

export interface LoadUntilOrdinalOptions {
  readonly isCancelled?: () => boolean;
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}

export function normalizeOrdinal(ordinal: number | null | undefined): number | null {
  if (ordinal === null || ordinal === undefined || !Number.isFinite(ordinal)) return null;
  const floored = Math.floor(ordinal);
  return floored >= 1 ? floored : null;
}

/**
 * Merges a `beforeOrdinal` older page into a contiguous-suffix `ConversationState`, replays any orchestration
 * events buffered while the RPC was in flight (`sequence > page.sequence`), enforces strict backward cursor
 * progress (`checkHistoryProgress` / `STALLED_HISTORY`), and compacts settled long tool runs (`compactHistoryWork`).
 */
export function prependOlderPage(
  state: ConversationState,
  page: ThreadHistoryPage,
  bufferedEvents: readonly (OrchestrationEvent | UnknownEvent)[],
  beforeOrdinal: number | null,
): ConversationState {
  const merged = prependHistoryWithBufferedEvents(state, page, bufferedEvents);
  checkHistoryProgress(merged, beforeOrdinal);
  return compactHistoryWork(merged);
}

export interface HistoryControllerDeps {
  readonly getLoad: (threadId: string) => WindowReaderLoad | undefined;
  readonly setLoad: (threadId: string, next: WindowReaderLoad) => void;
  readonly open?: (threadId: string) => void;
  readonly waitForInitialLoad?: (threadId: string) => Promise<void>;
  readonly fetchHistory: (query: ThreadHistoryQuery) => Promise<ThreadHistoryPage>;
  readonly isForbiddenError: (error: unknown) => boolean;
  readonly pageSize?: number;
}

export interface HistoryController {
  loadOlder(threadId: string): Promise<LoadOlderResult>;
  setHold(threadId: string, token: symbol, held: boolean): void;
  loadUntilOrdinal(
    threadId: string,
    targetOrdinal: number,
    options?: LoadUntilOrdinalOptions,
  ): Promise<LoadUntilOrdinalResult>;
  onEvent(event: OrchestrationEvent | UnknownEvent): void;
  cancelThread(threadId: string): void;
  reset(): void;
}

interface InFlightOlder {
  readonly beforeOrdinal: number | null;
  readonly buffered: (OrchestrationEvent | UnknownEvent)[];
  readonly promise: Promise<LoadOlderResult>;
  resolve: (result: LoadOlderResult) => void;
  heldPage: ThreadHistoryPage | null;
  settled: boolean;
}

/**
 * Serialized unidirectional older-page loader and bounded `loadUntilOrdinal` controller operating on a
 * single source of truth (`conversations`).
 * - Deduplicates concurrent `loadOlder` calls per `threadId`.
 * - Buffers orchestration events while an older page is in flight or held during a scrollbar thumb drag.
 * - Keeps existing loaded state intact when `loadOlder` fails (`olderError`), except on `forbidden` auth loss.
 * - Safely discards stale responses on thread deletion, reset, or cancellation.
 */
export function createHistoryController(deps: HistoryControllerDeps): HistoryController {
  const pageSize = deps.pageSize ?? HISTORY_WINDOW_PAGE_SIZE;
  const inFlight = new Map<string, InFlightOlder>();
  const heldThreads = new Map<string, Set<symbol>>();

  const finish = (entry: InFlightOlder, result: LoadOlderResult): void => {
    if (entry.settled) return;
    entry.settled = true;
    entry.heldPage = null;
    entry.resolve(result);
  };

  const isHeld = (threadId: string): boolean => (heldThreads.get(threadId)?.size ?? 0) > 0;

  const commitPage = (threadId: string, entry: InFlightOlder, page: ThreadHistoryPage): void => {
    if (inFlight.get(threadId) !== entry) {
      finish(entry, "cancelled");
      return;
    }
    inFlight.delete(threadId);
    const now = deps.getLoad(threadId);
    if (now?.status !== "ready") {
      finish(entry, "cancelled");
      return;
    }
    try {
      const nextState = prependOlderPage(now.state, page, entry.buffered, entry.beforeOrdinal);
      deps.setLoad(threadId, {
        ...now,
        state: nextState,
        loadingOlder: false,
        olderError: null,
      });
      finish(entry, "loaded");
    } catch (error) {
      deps.setLoad(threadId, {
        ...now,
        loadingOlder: false,
        olderError: error,
      });
      finish(entry, "failed");
    }
  };

  const loadOlder = (threadId: string): Promise<LoadOlderResult> => {
    const existing = inFlight.get(threadId);
    if (existing) {
      return existing.promise;
    }

    const current = deps.getLoad(threadId);
    if (current?.status !== "ready" || !current.state.hasMore) {
      return Promise.resolve("noop");
    }

    let resolvePromise!: (result: LoadOlderResult) => void;
    const promise = new Promise<LoadOlderResult>((resolve) => {
      resolvePromise = resolve;
    });

    const entry: InFlightOlder = {
      beforeOrdinal: current.state.oldestOrdinal,
      buffered: [],
      promise,
      resolve: resolvePromise,
      heldPage: null,
      settled: false,
    };
    inFlight.set(threadId, entry);

    deps.setLoad(threadId, {
      ...current,
      loadingOlder: true,
      olderError: null,
    });

    void deps
      .fetchHistory({ threadId, beforeOrdinal: entry.beforeOrdinal, limit: pageSize })
      .then((page) => {
        if (inFlight.get(threadId) !== entry) {
          finish(entry, "cancelled");
          return;
        }
        if (isHeld(threadId)) {
          // Keep buffering orchestration events while the scrollbar thumb is held; release commits immediately.
          entry.heldPage = page;
          return;
        }
        commitPage(threadId, entry, page);
      })
      .catch((error) => {
        if (inFlight.get(threadId) !== entry) {
          finish(entry, "cancelled");
          return;
        }
        inFlight.delete(threadId);
        if (deps.isForbiddenError(error)) {
          deps.setLoad(threadId, { status: "failed", error, forbidden: true });
          finish(entry, "failed");
          return;
        }
        const now = deps.getLoad(threadId);
        if (now?.status === "ready") {
          deps.setLoad(threadId, { ...now, loadingOlder: false, olderError: error });
        }
        finish(entry, "failed");
      });

    return promise;
  };

  const tryReleaseHeldMerge = (threadId: string): void => {
    const entry = inFlight.get(threadId);
    if (!entry || entry.heldPage === null) return;
    if (isHeld(threadId)) return;
    const page = entry.heldPage;
    entry.heldPage = null;
    commitPage(threadId, entry, page);
  };

  const setHold = (threadId: string, token: symbol, held: boolean): void => {
    if (held) {
      let tokens = heldThreads.get(threadId);
      if (!tokens) {
        tokens = new Set();
        heldThreads.set(threadId, tokens);
      }
      tokens.add(token);
      return;
    }
    const tokens = heldThreads.get(threadId);
    if (!tokens || !tokens.delete(token)) return;
    if (tokens.size === 0) {
      heldThreads.delete(threadId);
      tryReleaseHeldMerge(threadId);
    }
  };

  const loadUntilOrdinal = async (
    threadId: string,
    targetOrdinal: number,
    options?: LoadUntilOrdinalOptions,
  ): Promise<LoadUntilOrdinalResult> => {
    const target = normalizeOrdinal(targetOrdinal);
    if (target === null) return "not_found";

    const isCancelled = options?.isCancelled ?? (() => false);
    const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_LOAD_UNTIL_MAX_ENTRIES));
    const maxBytes = Math.max(1, Math.floor(options?.maxBytes ?? DEFAULT_LOAD_UNTIL_MAX_BYTES));

    let waitedInitial = false;

    while (true) {
      if (isCancelled()) return "cancelled";

      let current = deps.getLoad(threadId);
      if (current === undefined && deps.open) {
        deps.open(threadId);
        current = deps.getLoad(threadId);
      }
      if (current === undefined) return "failed";

      if (current.status === "loading") {
        if (waitedInitial || !deps.waitForInitialLoad) return "failed";
        waitedInitial = true;
        await deps.waitForInitialLoad(threadId);
        if (isCancelled()) return "cancelled";
        continue;
      }

      if (current.status === "failed") return "failed";

      const { state } = current;
      if (state.oldestOrdinal !== null && target >= state.oldestOrdinal) {
        return "reached";
      }
      if (!state.hasMore) {
        return "not_found";
      }

      const entries = state.items.size + state.requests.size;
      if (entries >= maxEntries || estimateConversationBytes(state) >= maxBytes) {
        return "limit";
      }

      const beforeOldest = state.oldestOrdinal;
      const result = await loadOlder(threadId);
      if (isCancelled()) return "cancelled";
      if (result === "failed") return "failed";
      if (result === "cancelled") return "cancelled";

      const after = deps.getLoad(threadId);
      if (after === undefined || after.status === "failed") return "failed";
      if (after.status === "loading") continue;
      if (after.state.oldestOrdinal !== null && target >= after.state.oldestOrdinal) {
        return "reached";
      }
      if (!after.state.hasMore) {
        return "not_found";
      }
      if (result === "noop") {
        if (beforeOldest !== null && after.state.oldestOrdinal !== null && after.state.oldestOrdinal >= beforeOldest) {
          return "failed";
        }
      }
    }
  };

  const cancelThread = (threadId: string): void => {
    const entry = inFlight.get(threadId);
    if (!entry) return;
    inFlight.delete(threadId);
    finish(entry, "cancelled");
  };

  const onEvent = (event: OrchestrationEvent | UnknownEvent): void => {
    const threadId = eventThreadId(event);
    if (!threadId) return;
    if (event.type === "thread.deleted") {
      cancelThread(threadId);
      return;
    }
    const entry = inFlight.get(threadId);
    if (entry) entry.buffered.push(event);
  };

  const reset = (): void => {
    const entries = [...inFlight.values()];
    inFlight.clear();
    for (const entry of entries) finish(entry, "cancelled");
  };

  return {
    loadOlder,
    setHold,
    loadUntilOrdinal,
    onEvent,
    cancelThread,
    reset,
  };
}
