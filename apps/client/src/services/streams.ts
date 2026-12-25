// Turning the Host's stream frames into state changes: snapshots and live state that come in
// several frames are assembled until the `final` one, and orchestration events are checked against the cursor.
// Pure (no NSH imports), for node:test.
import {
  decodeOrchestrationEvent,
  DEFAULT_SETTINGS,
  type ViewSnapshot,
  type SyncCursor,
  type HostMessage,
  type HostCapabilities,
  type ProviderSnapshot,
  CloseCode,
  type LiveItem,
  type LiveSession,
  type OrchestrationEvent,
  type OrchestrationSnapshot,
  type UnknownEvent,
} from "@suco/protocol/client";

type Event = OrchestrationEvent | UnknownEvent;
type Batch = Extract<HostMessage, { type: "eventBatch" }>;
export interface OrchestrationSink {
  cursor(): SyncCursor | null;
  /** Device-local order for history and notifications. Never sent to the Host. */
  position(): number;
  reset(snapshot: OrchestrationSnapshot, cursor: SyncCursor): void;
  apply(events: readonly Event[], cursor: SyncCursor): void;
  subscribed(head: SyncCursor): void;
  clear(): void;
}

export type EventOutcome = "applied" | "duplicate" | "buffered" | "gap" | "malformed";

export class OrchestrationFeed {
  readonly #sink: OrchestrationSink;
  #partial: { snapshot: OrchestrationSnapshot; cursor: SyncCursor } | null = null;
  #held: Batch[] = [];
  readonly #seen = new Set<SyncCursor>();

  constructor(sink: OrchestrationSink) {
    this.#sink = sink;
  }

  snapshot(frame: ViewSnapshot, cursor: SyncCursor, final: boolean): EventOutcome {
    if (this.#partial === null) {
      this.#partial = {
        cursor,
        snapshot: {
          ...frame,
          sequence: this.#sink.position() + 1,
          settings: frame.settings ?? DEFAULT_SETTINGS,
          projects: [...frame.projects],
          workspaces: [...frame.workspaces],
          groups: [...frame.groups],
          threads: [...frame.threads],
          activeTurns: [...frame.activeTurns],
          queue: [...frame.queue],
          pendingRequests: [...frame.pendingRequests],
          tasks: [...frame.tasks],
          fileConflicts: [...frame.fileConflicts],
          composerStashes: [...frame.composerStashes],
        },
      };
    } else {
      if (this.#partial.cursor !== cursor) return "gap";
      const part = this.#partial.snapshot;
      part.projects.push(...frame.projects);
      part.workspaces.push(...frame.workspaces);
      part.groups.push(...frame.groups);
      part.threads.push(...frame.threads);
      part.activeTurns.push(...frame.activeTurns);
      part.queue.push(...frame.queue);
      part.pendingRequests.push(...frame.pendingRequests);
      part.tasks.push(...frame.tasks);
      part.fileConflicts.push(...frame.fileConflicts);
      part.composerStashes.push(...frame.composerStashes);
    }
    if (!final) return "buffered";
    const complete = this.#partial;
    this.#partial = null;
    this.#seen.clear();
    this.#sink.reset(complete.snapshot, cursor);
    const held = this.#held;
    this.#held = [];
    for (const batch of held) {
      const outcome = this.batch(batch);
      if (outcome === "gap" || outcome === "malformed") return outcome;
    }
    return "applied";
  }

  batch(frame: Batch): EventOutcome {
    if (this.#partial) {
      this.#held.push(frame);
      return "buffered";
    }
    const { prevCursor, nextCursor, events } = frame;
    const current = this.#sink.cursor();
    if (nextCursor === current || this.#seen.has(nextCursor)) return "duplicate";
    if (prevCursor !== current) return "gap";
    const decoded: Event[] = [];
    let position = this.#sink.position();
    for (const raw of events) {
      if (!raw || typeof raw !== "object") return "malformed";
      const event = decodeOrchestrationEvent({ ...raw, sequence: ++position });
      if (!event) return "malformed";
      decoded.push(event);
    }
    this.#sink.apply(decoded, nextCursor);
    this.#seen.add(nextCursor);
    if (this.#seen.size > 512) this.#seen.delete(this.#seen.values().next().value!);
    return "applied";
  }
}

/** Invalidates device-local data and fences callbacks that could repopulate it after revocation. */
export class DeviceCache {
  #generation = 0;
  readonly #resets = new Set<() => void>();

  onClear(reset: () => void) {
    this.#resets.add(reset);
    return () => this.#resets.delete(reset);
  }

  capture() {
    const generation = this.#generation;
    return () => generation === this.#generation;
  }

  clear() {
    this.#generation++;
    for (const reset of this.#resets) {
      try {
        reset();
      } catch (error) {
        console.error("clearing device cache failed", error);
      }
    }
  }
}

interface StreamCaches {
  local: DeviceCache;
  orchestration: Pick<OrchestrationSink, "clear">;
  providers(snapshots: ProviderSnapshot[] | null): void;
  live: { reset(state: LiveState): void };
}

/** A missing capability invalidates the corresponding previous subscription, including after reconnect. */
export function clearUnavailable(caches: StreamCaches, streams?: HostCapabilities["streams"]) {
  if (!streams?.providers) caches.providers(null);
  if (!streams?.orchestration) {
    caches.local.clear();
    caches.orchestration.clear();
  }
  if (!streams?.live) caches.live.reset({ sessions: [], items: [] });
}

export function invalidateSession(code: number, caches: StreamCaches): boolean {
  if (code !== CloseCode.sessionRevoked) return false;
  clearUnavailable(caches);
  return true;
}

/** Check after consuming the response body too. A reconnect can finish while JSON is being read. */
export async function currentUpload<T>(read: () => Promise<T>, current: () => boolean, stale: () => Error): Promise<T> {
  const result = await read();
  if (!current()) throw stale();
  return result;
}

export interface LiveState {
  sessions: LiveSession[];
  items: LiveItem[];
}

/** Assembles the `live` stream's state frames; returns the whole state once the `final` frame is in. */
export class LiveAssembler {
  #partial: LiveState | null = null;

  frame(sessions: readonly LiveSession[], items: readonly LiveItem[], final: boolean): LiveState | null {
    const partial = this.#partial ?? { sessions: [], items: [] };
    partial.sessions.push(...sessions);
    partial.items.push(...items);
    if (!final) {
      this.#partial = partial;
      return null;
    }
    this.#partial = null;
    return partial;
  }
}

const BACKOFF_BASE_MS = 250;
const BACKOFF_MAX_MS = 5000;
/** A connection that stayed up this long resets the backoff. */
export const STABLE_AFTER_MS = 10_000;

/** Delay before the next Host restart: 250 ms × 2ⁿ, at most 5 s. */
export function backoffDelay(attempt: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
}
