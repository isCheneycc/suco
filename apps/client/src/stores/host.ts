// Signals over what the Host streams: the orchestration read model, provider snapshots and live session state.
// The connection writes them through `streamHandlers`; views read them.
import { batch, type Signal, signal } from "nsh";
import type {
  LiveItem,
  SyncCursor,
  LiveSession,
  McpLoginResult,
  OrchestrationEvent,
  ProviderSnapshot,
  UnknownEvent,
} from "@suco/protocol";
import { DeviceCache } from "../services/streams.ts";
import { clearSentDocs } from "./sentDocs.ts";
import type { StreamHandlers } from "../services/connection.ts";
import { applyEvent, EMPTY_STATE, fromSnapshot, type OrchestrationState } from "./orchestrationState.ts";
import { createPromptSessions } from "./promptDock.ts";
import { type SessionPlugins, withSessionPlugins } from "./sessionPlugins.ts";

export const orchestration = signal<OrchestrationState>(EMPTY_STATE);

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

function applyLocal(event: OrchestrationEvent | UnknownEvent) {
  if (event.type === "turn.completed" || event.type === "thread.deleted") {
    for (const [id, item] of liveItems) {
      if (
        event.type === "turn.completed"
          ? item.turnId === event.payload.turnId
          : item.threadId === event.payload.threadId
      )
        liveItems.delete(id);
    }
    touchLive(event.payload.threadId);
  }
  const state = applyEvent(orchestration(), event);
  if (
    event.type === "request.answered" ||
    event.type === "request.closed" ||
    event.type === "thread.deleted" ||
    event.type === "thread.rolledBack"
  ) {
    promptSessions.prune(state.pendingRequests);
  }
  orchestration.set(state);
  for (const listener of eventListeners) listener(event);
}

export const deviceCache = new DeviceCache();
deviceCache.onClear(() => {
  clearSentDocs();
  if (liveFlush) clearTimeout(liveFlush);
  liveFlush = null;
  touched.clear();
  liveVersions.clear();
});

export const streamHandlers: StreamHandlers = {
  local: deviceCache,
  orchestration: {
    cursor: () => orchestrationSync().cursor,
    position: () => orchestration().sequence,
    clear() {
      batch(() => {
        promptSessions.prune(EMPTY_STATE.pendingRequests);
        orchestration.set(EMPTY_STATE);
        orchestrationSync.set({
          loaded: false,
          caughtUp: false,
          head: null,
          cursor: null,
          headCursor: null,
          generation: orchestrationSync().generation + 1,
        });
        for (const listener of resetListeners) listener();
      });
    },
    reset(snapshot, cursor) {
      const state = fromSnapshot(snapshot);
      batch(() => {
        promptSessions.prune(state.pendingRequests);
        orchestration.set(state);
        const sync = orchestrationSync();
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
      });
    },
    apply(events, cursor) {
      batch(() => {
        const sync = orchestrationSync();
        for (const event of events) applyLocal(event);
        const caughtUp = sync.caughtUp || cursor === sync.headCursor;
        const head = sync.caughtUp ? sync.head : caughtUp ? orchestration().sequence : null;
        orchestrationSync.set({ ...sync, cursor, head, caughtUp, loaded: sync.loaded || caughtUp });
      });
    },
    subscribed(headCursor) {
      const sync = orchestrationSync();
      const caughtUp = sync.cursor === headCursor;
      orchestrationSync.set({
        ...sync,
        headCursor,
        caughtUp,
        head: caughtUp ? orchestration().sequence : null,
        generation: sync.generation + 1,
      });
    },
  },
  providers(snapshots) {
    providers.set(snapshots);
  },
  live: {
    reset(state) {
      liveItems.clear();
      for (const item of state.items) liveItems.set(item.itemId, item);
      liveSessions.set(new Map(state.sessions.map((s) => [s.threadId, s])));
      sessionPlugins.set(withSessionPlugins(new Map(), state.sessions));
      sessionCommands.set(
        new Map(state.sessions.flatMap((s) => (s.commandNames ? [[s.threadId, s.commandNames] as const] : []))),
      );
      touchLive(null);
    },
    session(session) {
      const next = new Map(liveSessions());
      // A closed session is gone, unless its turn's forced stop still needs the user or it keeps a goal
      // (Codex keeps one with the conversation).
      if (session.state === "closed" && session.stop === null && session.goal === null) next.delete(session.threadId);
      else next.set(session.threadId, session);
      liveSessions.set(next);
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
        liveItems.set(delta.itemId, { ...delta, truncated: false });
      }
      touchLive(delta.threadId);
    },
    mcpLogin(result) {
      for (const listener of mcpLoginListeners) listener(result);
    },
    gitChanged(top) {
      for (const listener of gitListeners) listener(top);
    },
  },
};
