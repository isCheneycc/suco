// Signals over what the Host streams: the orchestration read model, provider snapshots and live session state.
// The connection writes them through `streamHandlers`; views read them.
import { batch, type Signal, signal, untracked } from "nsh";
import type {
  LiveItem,
  SyncCursor,
  LiveSession,
  LiveUiUpdate,
  McpLoginResult,
  OrchestrationEvent,
  PrecompiledUiEntry,
  ProviderSnapshot,
  UnknownEvent,
} from "@suco/protocol/client";
import { DeviceCache } from "../services/streams.ts";
import {
  clearAllLiveUi,
  deleteLiveUiItem,
  deleteLiveUiThread,
  deleteLiveUiTurn,
  onLiveUiChange,
  resolveLiveUiForItem,
  setLiveUi,
} from "./liveUi.ts";
import { notifyClear, notifyReset, notifyThreadDeleted } from "./memoryGovernor.ts";
import { clearSentDocs } from "./sentDocs.ts";
import type { StreamHandlers } from "../services/connection.ts";
import { applyEventWithChange, EMPTY_STATE, fromSnapshot, type OrchestrationState } from "./orchestrationState.ts";
import { insertInComposer } from "./composerPort.ts";
import { createMessageQuestionStore } from "./messageQuestions.ts";
import { createPromptSessions } from "./promptDock.ts";
import { type SessionPlugins, withSessionPlugins } from "./sessionPlugins.ts";

export const orchestration = signal<OrchestrationState>(EMPTY_STATE);

/** Latest local orchestration sequence, updated even for events that leave projected state unchanged. */
let latestSequence = 0;
let latestCursor: SyncCursor | null = null;
export const orchestrationPosition = (): number => latestSequence;

/**
 * `loaded`: the read model has caught up with the Host at least once (until then lists are unknown, not empty).
 * `head`: local position at the end of replay, for notification suppression only.
 */
export const orchestrationSync = signal<{
  loaded: boolean;
  head: number | null;
  cursor: SyncCursor | null;
  headCursor: SyncCursor | null;
  /** Whether the current subscription has caught up to its `head` sequence (false during initial load & reconnect replay). */
  caughtUp: boolean;
  /** Bumped on every new subscription and full snapshot reset so listeners can rebuild their baseline. */
  generation: number;
}>({ loaded: false, head: null, cursor: null, headCursor: null, caughtUp: false, generation: 0 });

/** `null` until the Host sends them. */
export const providers = signal<readonly ProviderSnapshot[] | null>(null);

export const liveSessions = signal<ReadonlyMap<string, LiveSession>>(new Map());
/** What each thread's sessions loaded, kept after they close (`sessionPlugins.ts`). */
export const sessionPlugins = signal<SessionPlugins>(new Map());
type SessionCommands = NonNullable<LiveSession["commandNames"]>;
export const sessionCommands = signal<ReadonlyMap<string, SessionCommands>>(new Map());

/**
 * Streaming text by item id. Mutated in place on each delta; each thread's version (`watchLive`) ticks at
 * most once a frame, so a view only redraws for its own thread's text.
 */
export const liveItems = new Map<string, LiveItem>();
const EMPTY_LIVE_ITEMS: readonly LiveItem[] = [];
const liveItemsByThread = new Map<string, Map<string, LiveItem>>();

function setLiveItem(item: LiveItem) {
  liveItems.set(item.itemId, item);
  let byThread = liveItemsByThread.get(item.threadId);
  if (!byThread) {
    byThread = new Map();
    liveItemsByThread.set(item.threadId, byThread);
  }
  byThread.set(item.itemId, item);
}

function deleteLiveItem(id: string) {
  const existing = liveItems.get(id);
  if (!existing) return;
  liveItems.delete(id);
  const byThread = liveItemsByThread.get(existing.threadId);
  if (byThread) {
    byThread.delete(id);
    if (byThread.size === 0) liveItemsByThread.delete(existing.threadId);
  }
}

function clearLiveItems() {
  liveItems.clear();
  liveItemsByThread.clear();
}

export function liveItemsOf(threadId: string): readonly LiveItem[] {
  const byThread = liveItemsByThread.get(threadId);
  return byThread && byThread.size > 0 ? [...byThread.values()] : EMPTY_LIVE_ITEMS;
}

interface LiveUiItemSignalEntry {
  readonly rev: Signal<number>;
  threadId: string | null;
  turnId: string | null;
}

const liveUiResetGen = signal(0);
const liveUiItemSignals = new Map<string, LiveUiItemSignalEntry>();

function bumpLiveUiSignal(entry: LiveUiItemSignalEntry) {
  entry.rev.set(untracked(entry.rev) + 1);
}

function resetLiveUiSignals() {
  const hadSignals = liveUiItemSignals.size > 0;
  liveUiItemSignals.clear();
  if (hadSignals) {
    liveUiResetGen.set(untracked(liveUiResetGen) + 1);
  }
}

function dropLiveUiSignalItem(itemId: string) {
  const entry = liveUiItemSignals.get(itemId);
  if (!entry) return;
  liveUiItemSignals.delete(itemId);
  bumpLiveUiSignal(entry);
}

function dropLiveUiSignalsTurn(threadId: string, turnId: string) {
  const toNotify: LiveUiItemSignalEntry[] = [];
  const byThread = liveItemsByThread.get(threadId);
  for (const [itemId, entry] of Array.from(liveUiItemSignals.entries())) {
    const liveItem = byThread?.get(itemId);
    const matchesOwner = entry.threadId === threadId && entry.turnId === turnId;
    const matchesLive = liveItem !== undefined && liveItem.turnId === turnId;
    if (matchesOwner || matchesLive) {
      liveUiItemSignals.delete(itemId);
      toNotify.push(entry);
    }
  }
  if (toNotify.length > 0) {
    batch(() => {
      for (const entry of toNotify) bumpLiveUiSignal(entry);
    });
  }
}

function dropLiveUiSignalsThread(threadId: string) {
  const toNotify: LiveUiItemSignalEntry[] = [];
  const byThread = liveItemsByThread.get(threadId);
  for (const [itemId, entry] of Array.from(liveUiItemSignals.entries())) {
    if (entry.threadId === threadId || byThread?.has(itemId)) {
      liveUiItemSignals.delete(itemId);
      toNotify.push(entry);
    }
  }
  if (toNotify.length > 0) {
    batch(() => {
      for (const entry of toNotify) bumpLiveUiSignal(entry);
    });
  }
}

onLiveUiChange((affectedItemIds) => {
  if (affectedItemIds === null) {
    liveUiItemSignals.clear();
    liveUiResetGen.set(untracked(liveUiResetGen) + 1);
    return;
  }
  batch(() => {
    for (const itemId of affectedItemIds) {
      const entry = liveUiItemSignals.get(itemId);
      if (entry) bumpLiveUiSignal(entry);
    }
  });
});

function subscribeLiveUiItemSignal(itemId: string, liveItem: LiveItem | undefined): void {
  let entry = liveUiItemSignals.get(itemId);
  if (!entry) {
    entry = {
      rev: signal(0),
      threadId: liveItem?.threadId ?? null,
      turnId: liveItem?.turnId ?? null,
    };
    liveUiItemSignals.set(itemId, entry);
  } else if (liveItem) {
    if (entry.threadId === null) entry.threadId = liveItem.threadId;
    if (entry.turnId === null) entry.turnId = liveItem.turnId;
  }
  entry.rev();
}

/**
 * Fine-grained reactive lookup of transient Host-precompiled `live.ui` entries for a streaming assistant item (S6).
 * Subscribes only to bulk resets (`liveUiResetGen`) and this `itemId`'s dedicated signal; returns `undefined` for
 * 64 KiB-truncated late-subscriber snapshots where dropped prefix text could shift fence indices (M3).
 */
export function liveUiOf(itemId: string | undefined): readonly PrecompiledUiEntry[] | undefined {
  liveUiResetGen();
  if (!itemId) return undefined;
  const liveItem = liveItems.get(itemId);
  if (liveItem?.truncated === true) return undefined;
  subscribeLiveUiItemSignal(itemId, liveItem);
  return resolveLiveUiForItem(itemId, liveItem);
}
// A hidden native list keeps its rows but drops this subscription. Deltas still accumulate
// in liveItems so reactivation reads the latest text without replaying every frame.
const liveVersions = new Map<string, Set<Signal<number>>>();
export function watchLive(threadId: string, version: Signal<number>) {
  const listeners = liveVersions.get(threadId) ?? new Set<Signal<number>>();
  listeners.add(version);
  liveVersions.set(threadId, listeners);
  return () => {
    listeners.delete(version);
    if (!listeners.size && liveVersions.get(threadId) === listeners) liveVersions.delete(threadId);
  };
}

const LIVE_FLUSH_MS = 16;
let liveFlush: ReturnType<typeof setTimeout> | null = null;
const touched = new Set<string>();
/** Marks threads whose live text changed; `null`: all of them (the whole live state was replaced). */
function touchLive(threadId: string | null) {
  if (threadId === null) for (const id of liveVersions.keys()) touched.add(id);
  else if (liveVersions.has(threadId)) touched.add(threadId);
  if (!touched.size) return;
  liveFlush ??= setTimeout(() => {
    liveFlush = null;
    const ids = [...touched];
    touched.clear();
    batch(() => {
      for (const id of ids) {
        for (const version of liveVersions.get(id) ?? []) version.set(version() + 1);
      }
    });
  }, LIVE_FLUSH_MS);
}

type EventListener = (event: OrchestrationEvent | UnknownEvent) => void;
const eventListeners = new Set<EventListener>();
const resetListeners = new Set<() => void>();
/** Every orchestration event, in order, after the read model applied it (thread history follows it). */
export function onOrchestrationEvent(listener: EventListener): () => void {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}
/** The read model was replaced by a snapshot (reconnect, resync): events may have been skipped. */
export function onOrchestrationReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => resetListeners.delete(listener);
}

const mcpLoginListeners = new Set<(result: McpLoginResult) => void>();
export function onMcpLogin(listener: (result: McpLoginResult) => void): () => void {
  mcpLoginListeners.add(listener);
  return () => mcpLoginListeners.delete(listener);
}

const gitListeners = new Set<(top: string) => void>();
/** A repository's `.git` changed: an overview showing it refetches its status. */
export function onGitChanged(listener: (top: string) => void): () => void {
  gitListeners.add(listener);
  return () => gitListeners.delete(listener);
}

export const promptSessions = createPromptSessions(signal);
export const messageQuestionSessions = createMessageQuestionStore(signal, {
  onRecoverDraft: (threadId, text) => insertInComposer(threadId, text, { focus: false, deferWhileSubmitting: true }),
});

function applyLocal(event: OrchestrationEvent | UnknownEvent) {
  if (event.type === "item.recorded") {
    deleteLiveUiItem(event.payload.item.id);
    dropLiveUiSignalItem(event.payload.item.id);
  } else if (event.type === "turn.completed") {
    deleteLiveUiTurn(event.payload.threadId, event.payload.turnId);
    dropLiveUiSignalsTurn(event.payload.threadId, event.payload.turnId);
  } else if (event.type === "thread.deleted" || event.type === "thread.rolledBack") {
    deleteLiveUiThread(event.payload.threadId);
    dropLiveUiSignalsThread(event.payload.threadId);
  }
  if (event.type === "turn.completed" || event.type === "thread.deleted") {
    const byThread = liveItemsByThread.get(event.payload.threadId);
    if (byThread) {
      for (const [id, item] of byThread) {
        if (event.type === "thread.deleted" || item.turnId === event.payload.turnId) deleteLiveItem(id);
      }
    }
    touchLive(event.payload.threadId);
  }
  const prevState = untracked(orchestration);
  const { state, changed } = applyEventWithChange(prevState, event);
  latestSequence = event.sequence;
  if (
    event.type === "request.answered" ||
    event.type === "request.closed" ||
    event.type === "thread.deleted" ||
    event.type === "thread.rolledBack"
  ) {
    promptSessions.prune(state.pendingRequests);
  }
  if (event.type === "turn.steered") {
    const msg = event.payload.message;
    if (msg.kind === "user_message" && msg.questionReply) {
      messageQuestionSessions.onTurnSteered(
        event.payload.threadId,
        msg.id,
        msg.questionReply,
        untracked(liveSessions),
        state,
      );
    }
  } else if (event.type === "queue.steerRequested") {
    messageQuestionSessions.finishDispatch(event.payload.entryId, untracked(liveSessions), state);
  } else if (event.type === "queue.removed") {
    const removedEntry = prevState.queues.get(event.payload.threadId)?.find((e) => e.id === event.payload.entryId);
    messageQuestionSessions.onQueueRemoved(
      event.payload.threadId,
      event.payload.entryId,
      removedEntry,
      event.payload.reason,
      untracked(liveSessions),
      state,
    );
  } else if (event.type === "queue.paused" || event.type === "queue.steerFailed" || event.type === "thread.archived") {
    messageQuestionSessions.reconcile(untracked(liveSessions), state);
  } else if (event.type === "thread.deleted") {
    messageQuestionSessions.onThreadDeleted(event.payload.threadId);
  } else if (event.type === "thread.rolledBack") {
    messageQuestionSessions.onThreadRolledBack(event.payload.threadId, event.payload.fromOrdinal);
  }
  if (changed) orchestration.set(state);
  for (const listener of eventListeners) listener(event);
  if (event.type === "thread.deleted") notifyThreadDeleted(event.payload.threadId);
}

export const deviceCache = new DeviceCache();
deviceCache.onClear(() => {
  clearSentDocs();
  clearAllLiveUi();
  resetLiveUiSignals();
  messageQuestionSessions.clear();
  if (liveFlush) clearTimeout(liveFlush);
  liveFlush = null;
  touched.clear();
  liveVersions.clear();
  notifyClear();
});

export const streamHandlers: StreamHandlers = {
  local: deviceCache,
  orchestration: {
    cursor: () => latestCursor,
    position: () => latestSequence,
    clear() {
      batch(() => {
        latestSequence = 0;
        latestCursor = null;
        promptSessions.prune(EMPTY_STATE.pendingRequests);
        messageQuestionSessions.clear();
        orchestration.set(EMPTY_STATE);
        orchestrationSync.set({
          loaded: false,
          caughtUp: false,
          head: null,
          cursor: null,
          headCursor: null,
          generation: untracked(orchestrationSync).generation + 1,
        });
        for (const listener of resetListeners) listener();
        notifyReset();
      });
    },
    reset(snapshot, cursor) {
      const prevQueues = untracked(orchestration).queues;
      const state = fromSnapshot(snapshot);
      batch(() => {
        latestSequence = state.sequence;
        latestCursor = cursor;
        promptSessions.prune(state.pendingRequests);
        orchestration.set(state);
        messageQuestionSessions.onOrchestrationReset(untracked(liveSessions), state, prevQueues);
        const sync = untracked(orchestrationSync);
        const caughtUp = cursor === sync.headCursor;
        orchestrationSync.set({
          ...sync,
          cursor,
          loaded: sync.loaded || caughtUp,
          caughtUp,
          head: caughtUp ? state.sequence : null,
          generation: sync.generation + 1,
        });
        for (const listener of resetListeners) listener();
        notifyReset(new Set(state.threads.keys()));
      });
    },
    apply(events, cursor) {
      batch(() => {
        const sync = untracked(orchestrationSync);
        for (const event of events) applyLocal(event);
        latestCursor = cursor;
        const caughtUp = sync.caughtUp || cursor === sync.headCursor;
        const head = sync.caughtUp ? sync.head : caughtUp ? latestSequence : null;
        const loaded = sync.loaded || caughtUp;
        if (loaded !== sync.loaded || caughtUp !== sync.caughtUp || head !== sync.head) {
          orchestrationSync.set({ ...sync, cursor, head, caughtUp, loaded });
        }
      });
    },
    subscribed(headCursor) {
      const sync = untracked(orchestrationSync);
      const caughtUp = latestCursor === headCursor;
      orchestrationSync.set({
        ...sync,
        cursor: latestCursor,
        headCursor,
        caughtUp,
        head: caughtUp ? latestSequence : null,
        generation: sync.generation + 1,
      });
    },
  },
  providers(snapshots) {
    providers.set(snapshots);
  },
  live: {
    reset(state) {
      batch(() => {
        clearLiveItems();
        for (const item of state.items) setLiveItem(item);
        clearAllLiveUi();
        resetLiveUiSignals();
        const nextSessions = new Map(state.sessions.map((s) => [s.threadId, s]));
        liveSessions.set(nextSessions);
        messageQuestionSessions.onLiveReset(nextSessions, untracked(orchestration));
        sessionPlugins.set(withSessionPlugins(new Map(), state.sessions));
        sessionCommands.set(
          new Map(state.sessions.flatMap((s) => (s.commandNames ? [[s.threadId, s.commandNames] as const] : []))),
        );
      });
      touchLive(null);
    },
    session(session) {
      if (session.state === "closed") {
        deleteLiveUiThread(session.threadId);
        dropLiveUiSignalsThread(session.threadId);
      }
      const next = new Map(liveSessions());
      // A closed session is gone, unless its turn's forced stop still needs the user or it keeps a goal
      // (Codex keeps one with the conversation).
      if (session.state === "closed" && session.stop === null && session.goal === null) next.delete(session.threadId);
      else next.set(session.threadId, session);
      liveSessions.set(next);
      messageQuestionSessions.reconcile(next, untracked(orchestration));
      if (session.plugins) sessionPlugins.set(withSessionPlugins(sessionPlugins(), [session]));
      if (session.commandNames) {
        const kept = sessionCommands().get(session.threadId);
        const { provider, names } = session.commandNames;
        if (
          kept?.provider !== provider ||
          kept.names.length !== names.length ||
          names.some((n, i) => n !== kept.names[i])
        )
          sessionCommands.set(new Map(sessionCommands()).set(session.threadId, session.commandNames));
      }
    },
    delta(delta) {
      const item = liveItems.get(delta.itemId);
      if (item) {
        item.text += delta.text;
        if (delta.phase && !item.phase) item.phase = delta.phase;
      } else {
        setLiveItem({ ...delta, truncated: false });
      }
      const sigEntry = liveUiItemSignals.get(delta.itemId);
      if (sigEntry) {
        if (sigEntry.threadId === null) sigEntry.threadId = delta.threadId;
        if (sigEntry.turnId === null) sigEntry.turnId = delta.turnId;
      }
      touchLive(delta.threadId);
    },
    ui(update: LiveUiUpdate) {
      const sigEntry = liveUiItemSignals.get(update.itemId);
      if (sigEntry) {
        if (sigEntry.threadId === null) sigEntry.threadId = update.threadId;
        if (sigEntry.turnId === null) sigEntry.turnId = update.turnId;
      }
      setLiveUi(update);
    },
    mcpLogin(result) {
      for (const listener of mcpLoginListeners) listener(result);
    },
    gitChanged(top) {
      for (const listener of gitListeners) listener(top);
    },
  },
};
