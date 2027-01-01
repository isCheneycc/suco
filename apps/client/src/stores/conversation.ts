import {
  type Item,
  type LiveItem,
  MAX_CLIENT_FRAME_BYTES,
  type ModelSelection,
  type OrchestrationEvent,
  type PermissionMode,
  type QueueEntry,
  QUEUE_RESTORE_MAX,
  type QueueRestoreEntry,
  type ResourceRef,
  type RuntimeRequestRecord,
  type Task,
  type ThreadHistory,
  type ToolCall,
  type Turn,
  type TurnChecklist,
  type UnknownEvent,
} from "@suco/protocol/client";
import { retainedWorkRuns, type HistoryWorkRun } from "./historyWorkRuns.ts";
import { mergeTurnDeliveries, mergeTurnDelivery } from "./turnDeliveries.ts";
import type { LiveEpisodeActivity } from "./liveActivity.ts";
import { isPendingBlockingRequest, requestPendingSurface } from "./requestSpecs.ts";
import {
  analyzeTurnSemantics,
  findFallbackTurnEndTargetIndex,
  hasAssistantContent,
  hasSubstantiveAssistantContent,
  type HiddenTurnActivity,
  isDelegateCall,
  type TurnSemantics,
} from "./turnSemantics.ts";
import {
  CODE_FOLD_LINES,
  codeBlockKey,
  EPISODE_CHECKLIST_REVEAL_KEY,
  EPISODE_DELEGATION_PREVIEW_LIMIT,
  findEpisodeMatchKey,
  findRows,
  type FindVisibility,
  latestReasoningLine,
  liveReasoningDisplay,
  liveReasoningLabel,
  type MarkdownSegment,
  orderEpisodeDelegations,
  reasoningPreview,
  rowContainsKey,
  rowSearchableText,
  sameModel,
  scanMarkdownFences,
  visibleEpisodeDelegations,
} from "./rowSpecs.ts";
import type { OrchestrationState } from "./orchestrationState.ts";

export {
  CODE_FOLD_LINES,
  codeBlockKey,
  EPISODE_CHECKLIST_REVEAL_KEY,
  EPISODE_DELEGATION_PREVIEW_LIMIT,
  findEpisodeMatchKey,
  findRows,
  type FindVisibility,
  hasAssistantContent,
  hasSubstantiveAssistantContent,
  isDelegateCall,
  latestReasoningLine,
  liveReasoningDisplay,
  liveReasoningLabel,
  type MarkdownSegment,
  orderEpisodeDelegations,
  reasoningPreview,
  rowContainsKey,
  sameModel,
  scanMarkdownFences,
  visibleEpisodeDelegations,
};

export interface ConversationState {
  readonly threadId: string;
  /** The last event applied (the first page's head to begin with): events at or before it are already in. */
  readonly sequence: number;
  readonly turns: ReadonlyMap<string, Turn>;
  readonly items: ReadonlyMap<string, Item>;
  /** Local reading windows only. Interiors are hydrated from thread.history on demand. */
  readonly historyWorkRuns?: readonly HistoryWorkRun[];
  readonly requests: ReadonlyMap<string, RuntimeRequestRecord>;
  /** Older items or requests exist before the loaded pages. */
  readonly hasMore: boolean;
  /** Newer items or requests exist after this detached reading window (`true` = detached from live tail). */
  readonly hasNewer?: boolean;
  /** The lowest ordinal loaded: the next older page ends before it. `null`: nothing loaded. */
  readonly oldestOrdinal: number | null;
  /** The highest ordinal loaded in a window (derivable from items/requests when omitted). */
  readonly newestOrdinal?: number | null;
}

function lowest(page: ThreadHistory, current: number | null): number | null {
  let low = current;
  for (const entry of [...page.items, ...page.requests]) if (low === null || entry.ordinal < low) low = entry.ordinal;
  return low;
}

function highestInPage(page: ThreadHistory, current: number | null): number | null {
  let high = current;
  for (const entry of [...page.items, ...page.requests]) {
    if (high === null || entry.ordinal > high) high = entry.ordinal;
  }
  return high;
}

function highestFromMaps(
  items: ReadonlyMap<string, Item>,
  requests: ReadonlyMap<string, RuntimeRequestRecord>,
): number | null {
  let high: number | null = null;
  for (const item of items.values()) if (high === null || item.ordinal > high) high = item.ordinal;
  for (const req of requests.values()) if (high === null || req.ordinal > high) high = req.ordinal;
  return high;
}

/** Highest loaded ordinal across items and requests, using `newestOrdinal` when explicitly tracked. */
export function highestOrdinal(state: Pick<ConversationState, "items" | "requests" | "newestOrdinal">): number | null {
  if (state.newestOrdinal !== undefined) return state.newestOrdinal;
  return highestFromMaps(state.items, state.requests);
}

export function fromHistory(page: ThreadHistory): ConversationState {
  const detached = page.hasNewer === true;
  return {
    threadId: page.threadId,
    sequence: page.sequence,
    turns: new Map(page.turns.map((t) => [t.id, t])),
    items: new Map(page.items.map((i) => [i.id, i])),
    requests: new Map(page.requests.map((r) => [r.id, r])),
    hasMore: page.hasMore,
    oldestOrdinal: lowest(page, null),
    ...(detached ? { hasNewer: true, newestOrdinal: highestInPage(page, null) } : {}),
  };
}

function keepNewer<T extends { id: string }>(current: ReadonlyMap<string, T>, older: readonly T[]): Map<string, T> {
  const next = new Map(current);
  for (const value of older) if (!next.has(value.id)) next.set(value.id, value);
  return next;
}

function mergeTurns(current: ReadonlyMap<string, Turn>, older: readonly Turn[]): Map<string, Turn> {
  const next = new Map(current);
  for (const olderTurn of older) {
    const existing = next.get(olderTurn.id);
    if (!existing) {
      next.set(olderTurn.id, olderTurn);
      continue;
    }
    const mergedDeliveries = mergeTurnDeliveries(existing.deliveries, olderTurn.deliveries);
    if (mergedDeliveries !== existing.deliveries) {
      next.set(olderTurn.id, { ...existing, deliveries: mergedDeliveries });
    }
  }
  return next;
}

/** Adds an older page. What is already loaded is newer than the page (events kept it current), so it wins. */
export function prependHistory(state: ConversationState, page: ThreadHistory): ConversationState {
  const nextNewest = state.newestOrdinal !== undefined ? highestInPage(page, state.newestOrdinal) : undefined;
  return {
    ...state,
    turns: mergeTurns(state.turns, page.turns),
    items: keepNewer(state.items, page.items),
    requests: keepNewer(state.requests, page.requests),
    hasMore: page.hasMore,
    oldestOrdinal: lowest(page, state.oldestOrdinal),
    ...(nextNewest !== undefined ? { newestOrdinal: nextNewest } : {}),
  };
}

/**
 * Merges an older history page and replays any orchestration events that arrived for this thread while
 * `loadOlder` was in flight after `page.sequence`. Preserves both latest item mutations inside the newly
 * loaded page and the contiguous-suffix invariant for items still older than the new `oldestOrdinal`.
 */
export function prependHistoryWithBufferedEvents(
  state: ConversationState,
  page: ThreadHistory,
  bufferedEvents: readonly (OrchestrationEvent | UnknownEvent)[],
): ConversationState {
  const merged = prependHistory(state, page);
  if (bufferedEvents.length === 0) return merged;
  let replayed: ConversationState = { ...merged, sequence: page.sequence };
  for (const event of bufferedEvents) {
    if (event.sequence <= page.sequence) continue;
    replayed = applyConversationEvent(replayed, event);
  }
  return replayed.sequence >= state.sequence ? replayed : { ...replayed, sequence: state.sequence };
}

const withEntry = <T>(map: ReadonlyMap<string, T>, id: string, value: T) => new Map(map).set(id, value);

/** Extracts the target thread id of an orchestration event (or `undefined` for non-thread / unknown events). */
export function eventThreadId(event: OrchestrationEvent | UnknownEvent): string | undefined {
  if (event.type === "unknown") return undefined;
  switch (event.type) {
    case "turn.requested":
      return event.payload.turn.threadId;
    case "item.recorded":
      return event.payload.item.threadId;
    case "request.opened":
      return event.payload.request.threadId;
    default:
      return (event.payload as { threadId?: string }).threadId;
  }
}

/**
 * Applies an orchestration event when it is this thread's and newer than the state; returns the same state
 * otherwise (so callers can skip a re-render). Events come in sequence order: only the page's own sequence needs
 * checking (events read into the page arrive again while it loads), so other threads' events leave it as it is.
 */
export function applyConversationEvent(
  state: ConversationState,
  event: OrchestrationEvent | UnknownEvent,
): ConversationState {
  if (event.sequence <= state.sequence || event.type === "unknown") return state;
  if (eventThreadId(event) !== state.threadId) return state;
  const advanced = { ...state, sequence: event.sequence };
  const detached = state.hasNewer === true;
  const trackNewest = (ordinal: number): { newestOrdinal?: number | null } => {
    if (state.newestOrdinal === undefined) return {};
    const next = state.newestOrdinal === null || ordinal > state.newestOrdinal ? ordinal : state.newestOrdinal;
    return { newestOrdinal: next };
  };
  switch (event.type) {
    case "turn.requested": {
      if (detached) return advanced;
      const { turn, message } = event.payload;
      return {
        ...advanced,
        turns: withEntry(state.turns, turn.id, turn),
        items: withEntry(state.items, message.id, message),
        ...trackNewest(message.ordinal),
      };
    }
    case "turn.started": {
      const turn = state.turns.get(event.payload.turnId);
      if (!turn) return advanced;
      return {
        ...advanced,
        turns: withEntry(state.turns, turn.id, {
          ...turn,
          status: "running",
          nativeTurnId: event.payload.nativeTurnId,
          startedAt: event.payload.startedAt,
          ...(event.payload.appliedEffort !== undefined ? { appliedEffort: event.payload.appliedEffort } : {}),
          ...(event.payload.effortSource !== undefined ? { effortSource: event.payload.effortSource } : {}),
        }),
      };
    }
    case "turn.interruptRequested": {
      const turn = state.turns.get(event.payload.turnId);
      if (!turn) return advanced;
      return {
        ...advanced,
        turns: withEntry(state.turns, turn.id, { ...turn, interruptRequestedAt: event.payload.requestedAt }),
      };
    }
    case "turn.undone": {
      const turn = state.turns.get(event.payload.turnId);
      if (!turn) return advanced;
      return { ...advanced, turns: withEntry(state.turns, turn.id, { ...turn, undoneAt: event.payload.undoneAt }) };
    }
    case "turn.handoffDelivered": {
      const turn = state.turns.get(event.payload.turnId);
      if (!turn) return advanced;
      return { ...advanced, turns: withEntry(state.turns, turn.id, { ...turn, handoff: event.payload.handoff }) };
    }
    case "turn.checklistUpdated": {
      const turn = state.turns.get(event.payload.turnId);
      if (!turn) return advanced;
      return { ...advanced, turns: withEntry(state.turns, turn.id, { ...turn, checklist: event.payload.checklist }) };
    }
    case "turn.steered": {
      const steered = event.payload.message;
      if (detached && !state.items.has(steered.id)) {
        const newest = highestOrdinal(state);
        if (newest === null || steered.ordinal > newest) return advanced;
      }
      return { ...advanced, items: withEntry(state.items, steered.id, steered), ...trackNewest(steered.ordinal) };
    }
    case "turn.completed": {
      const turn = state.turns.get(event.payload.turnId);
      if (!turn) return advanced;
      const { status, error, usage, completedAt, turnDeliveries } = event.payload;
      return {
        ...advanced,
        turns: withEntry(state.turns, turn.id, {
          ...turn,
          status,
          error,
          usage,
          completedAt,
          ...(turnDeliveries !== undefined ? { deliveries: turnDeliveries } : {}),
        }),
      };
    }
    case "item.recorded": {
      const recorded = event.payload.item;
      let turns = state.turns;
      const turn = state.turns.get(recorded.turnId);
      // Apply authoritative Host `turnDeliveries` to an already-loaded turn even if the item itself sits outside
      // the loaded contiguous item window (e.g. an earlier tool_call completing after many newer messages, R2-S1).
      if (turn && event.payload.turnDeliveries !== undefined) {
        turns = withEntry(state.turns, turn.id, { ...turn, deliveries: event.payload.turnDeliveries });
      }
      // Maintain the contiguous-window invariant `[oldestOrdinal .. newestOrdinal]`: when older or newer pages remain
      // unloaded, an out-of-window update must not create a hole.
      if (
        state.hasMore &&
        state.oldestOrdinal !== null &&
        recorded.ordinal < state.oldestOrdinal &&
        !state.items.has(recorded.id)
      ) {
        return turns === state.turns ? advanced : { ...advanced, turns };
      }
      if (detached && !state.items.has(recorded.id)) {
        const newest = highestOrdinal(state);
        if (newest === null || recorded.ordinal > newest) {
          return turns === state.turns ? advanced : { ...advanced, turns };
        }
      }
      if (turn && event.payload.turnDeliveries === undefined && recorded.kind === "artifact_delivery") {
        const prev = state.items.get(recorded.id);
        const duplicateSameItem =
          prev?.kind === "artifact_delivery" &&
          prev.ordinal === recorded.ordinal &&
          prev.resources[0].artifactId === recorded.resources[0].artifactId &&
          prev.resources[0].revisionId === recorded.resources[0].revisionId;
        if (!duplicateSameItem) {
          const nextDeliveries = mergeTurnDelivery(turn.deliveries, recorded);
          if (nextDeliveries !== turn.deliveries) {
            turns = withEntry(state.turns, turn.id, { ...turn, deliveries: nextDeliveries });
          }
        }
      }
      return {
        ...advanced,
        turns,
        items: withEntry(state.items, recorded.id, recorded),
        ...trackNewest(recorded.ordinal),
      };
    }
    case "thread.rolledBack":
      return rolledBack(advanced, event.payload.fromTurnOrdinal, event.payload.fromOrdinal);
    case "request.opened": {
      const opened = event.payload.request;
      if (
        state.hasMore &&
        state.oldestOrdinal !== null &&
        opened.ordinal < state.oldestOrdinal &&
        !state.requests.has(opened.id)
      ) {
        return advanced;
      }
      if (detached && !state.requests.has(opened.id)) {
        const newest = highestOrdinal(state);
        if (newest === null || opened.ordinal > newest) return advanced;
      }
      return { ...advanced, requests: withEntry(state.requests, opened.id, opened), ...trackNewest(opened.ordinal) };
    }
    case "request.answered": {
      const request = state.requests.get(event.payload.requestId);
      if (!request) return advanced;
      return {
        ...advanced,
        requests: withEntry(state.requests, request.id, {
          ...request,
          status: "answered",
          answer: event.payload.answer,
          deliveryStatus: request.request.kind === "delegation_approval" ? "delivered" : "pending",
          closedAt: event.payload.answeredAt,
        }),
      };
    }
    case "request.closed": {
      const request = state.requests.get(event.payload.requestId);
      if (!request) return advanced;
      return {
        ...advanced,
        requests: withEntry(state.requests, request.id, {
          ...request,
          status: event.payload.status,
          closedAt: event.payload.closedAt,
        }),
      };
    }
    case "request.deliveryUpdated": {
      const request = state.requests.get(event.payload.requestId);
      if (!request) return advanced;
      return {
        ...advanced,
        requests: withEntry(state.requests, request.id, {
          ...request,
          deliveryStatus: event.payload.status,
        }),
      };
    }
    default:
      return state;
  }
}

/**
 * The loaded record after a rollback, as the Host has it: the turns from `fromTurnOrdinal` on go with
 * their items and requests, and requests of no turn from thread position `fromOrdinal` on.
 */
function rolledBack(state: ConversationState, fromTurnOrdinal: number, fromOrdinal: number): ConversationState {
  const prevNewest = highestOrdinal(state);
  const gone = new Set([...state.turns.values()].filter((t) => t.ordinal >= fromTurnOrdinal).map((t) => t.id));
  const turns = new Map([...state.turns].filter(([id]) => !gone.has(id)));
  const items = new Map([...state.items].filter(([, i]) => !gone.has(i.turnId) && i.ordinal < fromOrdinal));
  const requests = new Map(
    [...state.requests].filter(([, r]) =>
      r.turnId === null ? r.ordinal < fromOrdinal : !gone.has(r.turnId) && r.ordinal < fromOrdinal,
    ),
  );
  const historyWorkRuns = retainedWorkRuns(state.historyWorkRuns, items);
  const removedAny = gone.size > 0 || items.size !== state.items.size || requests.size !== state.requests.size;
  const reachedTail = state.hasNewer === true && (removedAny || (prevNewest !== null && fromOrdinal <= prevNewest + 1));
  const nextHasNewer = state.hasNewer === true && !reachedTail;
  const { hasNewer: _prevHasNewer, newestOrdinal: _prevNewest, historyWorkRuns: _prevRuns, ...base } = state;
  const trackNewest = state.newestOrdinal !== undefined || nextHasNewer;
  return {
    ...base,
    turns,
    items,
    requests,
    ...(historyWorkRuns ? { historyWorkRuns } : {}),
    ...(nextHasNewer ? { hasNewer: true } : {}),
    ...(trackNewest ? { newestOrdinal: highestFromMaps(items, requests) } : {}),
  };
}

/** One chronological step inside a flat collapsible work episode (`stores/episodes.ts`), live or settled. */
export type EpisodeStep =
  | { kind: "commentary"; key: string; item: Extract<Item, { kind: "assistant_message" }> }
  | { kind: "reasoning"; key: string; item: Extract<Item, { kind: "reasoning" }> }
  | { kind: "live_reasoning"; key: string; live: LiveItem }
  | {
      kind: "tool";
      key: string;
      item: Extract<Item, { kind: "tool_call" }>;
      liveOutput: string | null;
      approval?: RuntimeRequestRecord;
      nativeAgent?: boolean;
    }
  | {
      kind: "command_group";
      key: string;
      items: readonly {
        kind: "tool";
        key: string;
        item: Extract<Item, { kind: "tool_call" }>;
        liveOutput: string | null;
        approval?: RuntimeRequestRecord;
        nativeAgent?: boolean;
      }[];
    }
  | { kind: "request"; key: string; request: RuntimeRequestRecord }
  | { kind: "wake"; key: string; item: Extract<Item, { kind: "user_message" }> }
  | { kind: "switch"; key: string; turn: Turn; from: ModelSelection | null; otherConversation: boolean };

/** A persisted creation or follow-up, including calls combined into a single displayed entry. */
export interface DelegationSource {
  readonly key: string;
  readonly ordinal: number;
}

/** One delegation entry rendered in a chronological `delegations` timeline wave. */
export interface EpisodeDelegation {
  readonly key: string;
  readonly task: Task;
  /** Task was later followed up in another episode, so live status/workMs belong to a later generation. */
  readonly superseded?: boolean;
  /** Number of non-failed `task_followup` / `task_continue` calls targeting this task within this wave. */
  readonly followups: number;
}

/** Items that can materialize as visible timeline rows (`artifact_delivery` projects onto `Turn.deliveries`). */
export type RenderableItem = Exclude<Item, { kind: "artifact_delivery" }>;

/** What the message list shows, oldest first. Keys stay the same when a streaming item is recorded. */
export type ConversationRow =
  | {
      kind: "item";
      key: string;
      item: RenderableItem;
      turn: Turn | undefined;
      liveOutput: string | null;
      /** The reply a finished turn ends with carries the turn's end (`attachEnds`). */
      end?: Turn;
      /** Process narration in an in-progress episode (distinct from a final reply). */
      commentary?: boolean;
      /** A user message that joined its turn while it ran (a steer): not the one that started it. */
      steered?: boolean;
      /** An exceptional tool result kept visible even after the surrounding work settles. */
      standalone?: boolean;
      /** A running maintenance item (`context_compaction`) superseded by later activity or a steer boundary. */
      compactionSuperseded?: boolean;
      /** A tool call's approval, answered, recorded right after it: the tool's row says how it ended. */
      approval?: RuntimeRequestRecord;
    }
  | { kind: "request"; key: string; request: RuntimeRequestRecord }
  | { kind: "live"; key: string; live: LiveItem }
  | { kind: "turnEnd"; key: string; turn: Turn }
  /** Where `/clear` started a new provider conversation. */
  | { kind: "divider"; key: string }
  /**
   * Before a turn that runs on another model than the turn before it, or went with a handoff package.
   * `from`: the previous turn's model, when it is loaded. `otherConversation`: the two run in different provider
   * conversations although the model may be the same (the thread's own and a guest's), so a
   * whole package is no sign of a conversation that had to start over.
   */
  | { kind: "switch"; key: string; turn: Turn; from: ModelSelection | null; otherConversation: boolean }
  /**
   * A guest's turn (another model answering in this conversation, its own unchanged): who speaks, above
   * what it says (after the message that asked it). It takes the place of the switch notice for that turn.
   */
  | { kind: "guest"; key: string; turn: Turn }
  /** A delegation block, where the task was created in the requester's thread. */
  | { kind: "task"; key: string; task: Task; superseded?: boolean }
  /**
   * The model at work before anything of it shows (`thinkingTurn`), or `null`: one row at the end that is always
   * there (empty, of no height, when nothing is at work), so the list never takes a row out and puts another in at
   * the end it follows.
   */
  | { kind: "thinking"; key: string; turn: Turn | null }
  /** Main thread is idle while waiting for one or more delegated tasks to finish. */
  | { kind: "waiting"; key: string; count: number }
  /** A message waiting to run, at the end of the conversation (`queueRows`). */
  | { kind: "queued"; key: string; entry: QueueEntry; status: QueuedStatus }
  /** The queue held after a stop or a Host restart: the messages that wait until the user goes on. */
  | { kind: "queueHeld"; key: string; threadId: string; held: readonly QueueEntry[] }
  | {
      kind: "activity";
      key: string;
      turnId: string;
      ordinal: number;
      innerKeys: readonly string[];
      live: boolean;
      title: string;
      count: string;
      recent: readonly { key: string; label: string; image: boolean }[];
      images: readonly { key: string; ref: ResourceRef }[];
    }
  /**
   * Finished tool calls in a row, with leading/interleaved reasoning, as one line (`groupTools`, toolGroups.ts):
   * what they did, and how many did not go through.
   */
  | {
      kind: "tools";
      key: string;
      historyWorkRuns?: readonly HistoryWorkRun[];
      rows: readonly Extract<ConversationRow, { kind: "item" }>[];
      summary: string;
      outcomes: readonly ToolOutcome[];
    }
  /**
   * A chronological delegation wave inside a request episode (`foldEpisodes`, stores/episodes.ts):
   * renders borderless single-line `CompactAgentRow` entries where the delegation(s) occurred in time,
   * folding overflow beyond `EPISODE_DELEGATION_PREVIEW_LIMIT` with priority ordering.
   */
  | {
      kind: "delegations";
      key: string;
      /** Stable id used to persist `> 3` overflow expansion (`episodeDelegations:${groupId}`). */
      groupId: string;
      /** In timeline order, independent of display grouping and status sorting. Excludes live placeholders. */
      sources: readonly DelegationSource[];
      delegations: readonly EpisodeDelegation[];
      /** Un-embedded image deliverables produced by owned tasks in this wave once settled. */
      images?: readonly ResourceRef[];
      /** Preserved settled delegation approval cards when no post-wave work fold holds them. */
      approvals?: readonly RuntimeRequestRecord[];
    }
  /**
   * A request episode's work section (`foldEpisodes`, stores/episodes.ts):
   * - `live: true`: single-line in-place abstract activity indicator while working (expandable to flat 1-level steps)
   * - `live: false`: settled `用时 <时长>` header (falling back to a short activity summary when duration is
   *   unavailable), expandable to flat 1-level steps
   */
  | {
      kind: "episode";
      key: string;
      historyWorkRuns?: readonly HistoryWorkRun[];
      episodeId: string;
      live: boolean;
      spinning: boolean;
      summary: string;
      /** Structured provider-agnostic live activity IR (Scheme 2); omitted once settled. */
      liveActivity?: LiveEpisodeActivity;
      outcomes: readonly ToolOutcome[];
      steps: readonly EpisodeStep[];
      images: readonly ResourceRef[];
      innerKeys: readonly string[];
      /** Settled checklists owned by this work section (rendered at the top of the expanded area). */
      checklists?: readonly TurnChecklist[];
      /** Total failed checklist steps across `checklists` (shown in the right-side outcomes column). */
      checklistFailed?: number;
    }
  /** Standalone collapsible checklist snapshot row for a flat (`!settled && !active`) ended turn. */
  | {
      kind: "checklistSnapshot";
      key: string;
      turnId: string;
      summary: string;
      failedLabel: string | null;
      checklist: TurnChecklist;
    };

/** How many of a fold's calls were declined or interrupted (`groupTools`; per-step failures stay in expanded rows). */
export type ToolOutcome = { status: "declined" | "interrupted"; n: number };

/**
 * `steering`: going into the running turn. `preparing`: waiting for a pre-upgrade queue job.
 * `paused`: held until the user goes on. `next`: runs once the turn ends. `waiting`: after another.
 */
export type QueuedStatus = "steering" | "preparing" | "paused" | "next" | "waiting";

/** True when a queue entry is a targeted message-question reply (never an ordinary queued follow-up). */
export function isQuestionReplyEntry(entry: Pick<QueueEntry, "questionReply">): boolean {
  return entry.questionReply !== undefined;
}

/** True when `entries` holds at least one ordinary queued follow-up (excluding targeted message-question replies). */
export function hasOrdinaryQueuedMessages(entries: readonly QueueEntry[] | undefined): boolean {
  return entries !== undefined && entries.some((entry) => !isQuestionReplyEntry(entry));
}

/** Whether a queued entry is held back (not in-flight steering or preparing) and shown in the held banner / resume scope. */
function isHeldQueueEntry(entry: QueueEntry): boolean {
  return (
    !isQuestionReplyEntry(entry) &&
    !entry.steering &&
    !entry.preparing &&
    entry.pausedAt !== null &&
    entry.pauseReason !== "awaiting_release"
  );
}

/** Queued message rows: each message where it will run, then the held line. */
export function queueRows(entries: readonly QueueEntry[]): ConversationRow[] {
  const sorted = entries.toSorted((a, b) => a.position - b.position);
  let first = true;
  const rows: ConversationRow[] = [];
  for (const entry of sorted) {
    let status: QueuedStatus;
    if (isQuestionReplyEntry(entry)) status = entry.steering ? "steering" : "paused";
    else if (entry.steering) status = "steering";
    else if (entry.preparing) status = "preparing";
    else if (entry.pausedAt !== null) status = "paused";
    else {
      status = first ? "next" : "waiting";
      first = false;
    }
    // The agent handing another model the floor shows too (as a line, `Queued.tsx`): it runs before what follows.
    rows.push({ kind: "queued", key: `queued:${entry.id}`, entry, status });
  }
  const held = sorted.filter(isHeldQueueEntry);
  if (held.length > 0) rows.push({ kind: "queueHeld", key: "queue:held", threadId: held[0]!.threadId, held });
  return rows;
}

export interface ResumeQueuePlan {
  releaseMessageId?: string;
  entryIds: string[];
  expectedPermissionMode?: PermissionMode;
}

/**
 * Explicit resume scope (`entryIds`) and optional permission-mode confirmation derived from the exact held entries
 * shown in the banner. Explicit resume sends even legacy skill pauses through ordinary dispatch.
 */
export function resumeQueuePlan(
  state: Pick<OrchestrationState, "threads" | "queues">,
  threadId: string,
): ResumeQueuePlan {
  const thread = state.threads.get(threadId);
  const held = (state.queues.get(threadId) ?? []).filter(isHeldQueueEntry).toSorted((a, b) => a.position - b.position);
  const { resumable } = classifyHeldQueue(held, thread?.permissionMode);
  const entryIds = resumable.map((e) => e.id);
  const expectedPermissionMode = resumable.some((e) => e.expectedPermissionMode != null)
    ? thread?.permissionMode
    : undefined;
  return expectedPermissionMode !== undefined ? { entryIds, expectedPermissionMode } : { entryIds };
}

/**
 * Withdrawn or cleared queued messages as `queue.restore` takes them, in batches that fit a command and a frame
 * the client may send (UTF-8 at most three bytes a UTF-16 unit), in their order.
 */
export function queueRestoreBatches(entries: readonly QueueEntry[]): QueueRestoreEntry[][] {
  const budget = MAX_CLIENT_FRAME_BYTES - 64 * 1024;
  const batches: QueueRestoreEntry[][] = [];
  let size = 0;
  for (const e of entries.filter((entry) => !isQuestionReplyEntry(entry)).toSorted((a, b) => a.position - b.position)) {
    const restore: QueueRestoreEntry = {
      messageId: e.id,
      text: e.text,
      resources: [...e.resources],
      references: [...e.references],
      ...(e.session?.kind === "links" ? { sessionIds: e.session.ids } : {}),
      ...(e.skills !== undefined ? { skills: [...e.skills] } : {}),
      position: e.position,
      pauseReason: e.pauseReason,
      // Sent to another model for one turn: back to that model, never to the conversation's own.
      ...(e.guest?.invitedBy === "user" ? { modelOverride: e.guest.model } : {}),
      ...(e.expectedPermissionMode ? { expectedPermissionMode: e.expectedPermissionMode } : {}),
      ...(e.uiAction !== undefined ? { uiAction: { ...e.uiAction } } : {}),
    };
    const bytes = JSON.stringify(restore).length * 3;
    const last = batches.at(-1);
    if (last && last.length < QUEUE_RESTORE_MAX && size + bytes <= budget) {
      last.push(restore);
      size += bytes;
    } else {
      batches.push([restore]);
      size = bytes;
    }
  }
  return batches;
}

/** An item or request in thread order: computed once per state, while streaming text changes every frame. */
export type ConversationEntry =
  | { ordinal: number; turnId: string; item: Item }
  | { ordinal: number; turnId: string | null; request: RuntimeRequestRecord };

export function orderedEntries(state: ConversationState): ConversationEntry[] {
  const entries: ConversationEntry[] = [];
  for (const item of state.items.values()) entries.push({ ordinal: item.ordinal, turnId: item.turnId, item });
  for (const request of state.requests.values()) {
    entries.push({ ordinal: request.ordinal, turnId: request.turnId, request });
  }
  return entries.toSorted((a, b) => a.ordinal - b.ordinal);
}

/**
 * Whether two tool calls are the same one as far as both show: the same command (in the same folder, when both
 * say), files, MCP tool, query or name.
 */
export function sameTool(a: ToolCall, b: ToolCall): boolean {
  switch (a.kind) {
    case "command":
      return b.kind === "command" && a.command === b.command && (a.cwd === null || b.cwd === null || a.cwd === b.cwd);
    case "file_change":
      return (
        b.kind === "file_change" &&
        a.changes.length === b.changes.length &&
        a.changes.every((change, i) => change.path === b.changes[i]!.path)
      );
    case "mcp":
      return b.kind === "mcp" && a.server === b.server && a.tool === b.tool;
    case "web_search":
      return b.kind === "web_search" && a.query === b.query;
    case "other":
      return b.kind === "other" && a.name === b.name;
  }
}

/**
 * The rows of the loaded conversation: items and requests in thread order, a reply or reasoning that is still
 * streaming shown with its live text where it was recorded when it started (so a message steered in meanwhile comes after it), and after each finished turn its end (status, usage, time). Streaming text not
 * recorded yet goes after its turn's recorded rows. `live` is every live item (other threads' are ignored).
 */
/**
 * Normalized conversation rows together with lightweight ordering evidence for substantive turn activities hidden
 * during normalization (`delegate_task` calls and Dock-surface pending requests) so `analyzeTurnSemantics` reuses
 * this exact ordering pass instead of rebuilding a second timeline sorter.
 */
export function conversationRowsWithEvidence(
  state: ConversationState,
  live: Iterable<LiveItem>,
  entries: readonly ConversationEntry[] = orderedEntries(state),
  tasks: readonly Task[] = [],
): { rows: ConversationRow[]; hiddenActivity: HiddenTurnActivity[] } {
  const partialEnd = state.hasNewer === true;
  const upperBound = partialEnd ? highestOrdinal(state) : null;
  const streaming = new Map<string, LiveItem>();
  const toolOutput = new Map<string, string>();
  const unrecorded = new Map<string, LiveItem[]>();
  const hiddenActivity: HiddenTurnActivity[] = [];
  for (const item of live) {
    if (item.threadId !== state.threadId) continue;
    if (item.kind === "tool_output") toolOutput.set(item.itemId, item.text);
    else if (state.items.has(item.itemId)) streaming.set(item.itemId, item);
    else if (!partialEnd) {
      const list = unrecorded.get(item.turnId);
      if (list) list.push(item);
      else unrecorded.set(item.turnId, [item]);
    }
  }
  const rows: ConversationRow[] = [];
  const closeTurn = (turnId: string | null, isFinal = false) => {
    if (turnId === null) return;
    if (isFinal && partialEnd) {
      // Truncated tail of a detached window: do not synthesize a fake completion marker or flush an empty guest header.
      unrecorded.delete(turnId);
      header = null;
      return;
    }
    flushHeader();
    for (const item of unrecorded.get(turnId) ?? []) rows.push({ kind: "live", key: item.itemId, live: item });
    unrecorded.delete(turnId);
    const turn = state.turns.get(turnId);
    if (turn && turn.completedAt !== null) rows.push({ kind: "turnEnd", key: `end:${turn.id}`, turn });
  };
  const byOrdinal = new Map([...state.turns.values()].map((t) => [t.ordinal, t]));
  /** The turn before `turn` that its own model ran (guests' turns between them skipped), when loaded. */
  const ownBefore = (turn: Turn): Turn | undefined => {
    for (let o = turn.ordinal - 1; o > 0; o--) {
      const t = byOrdinal.get(o);
      if (!t || t.guest === null) return t;
    }
    return undefined;
  };
  /** The guest turn whose header waits for the first thing it says (or its end). */
  let header: Turn | null = null;
  const flushHeader = () => {
    if (header) rows.push({ kind: "guest", key: `guest:${header.id}`, turn: header });
    header = null;
  };
  // Delegation blocks in thread order; those outside the loaded window wait until those pages load.
  const blocks = tasks
    .filter((t) => t.requesterThreadId === state.threadId)
    .filter((t) => !state.hasMore || state.oldestOrdinal === null || t.ordinal >= state.oldestOrdinal)
    .filter((t) => !partialEnd || (upperBound !== null && t.ordinal <= upperBound))
    .toSorted((a, b) => a.ordinal - b.ordinal);
  let nextBlock = 0;
  const blocksBefore = (ordinal: number) => {
    while (nextBlock < blocks.length && blocks[nextBlock]!.ordinal < ordinal) {
      const task = blocks[nextBlock++]!;
      // A delegation a guest made goes under its header (a header waits only within its turn).
      flushHeader();
      rows.push({ kind: "task", key: `task:${task.id}`, task });
    }
  };
  let current: string | null = null;
  // The current turn's tool call rows no approval has joined yet (positions in `rows`), and whether they are all of
  // them: the turn's start is loaded (all is, an earlier turn is, or it opens with the message that started it).
  let unanswered: number[] = [];
  let whole = false;
  for (const entry of entries) {
    blocksBefore(entry.ordinal);
    if (entry.turnId !== null && entry.turnId !== current) {
      closeTurn(current);
      whole =
        !state.hasMore ||
        current !== null ||
        ("item" in entry && entry.item.kind === "user_message" && entry.item.steered !== true);
      current = entry.turnId;
      unanswered = [];
      const turn = state.turns.get(current);
      if (turn?.freshContext) rows.push({ kind: "divider", key: `divider:${current}` });
      const before = turn ? byOrdinal.get(turn.ordinal - 1) : undefined;
      if (turn?.guest) {
        // A guest speaks: its header says who (and what it was handed); the conversation's model did not change.
        header = turn;
      } else if (turn) {
        // The conversation's own model: switched only when it differs from its own last turn, not from a guest's.
        const from = ownBefore(turn)?.model ?? null;
        if (turn.handoff !== null || (from !== null && !sameModel(from, turn.model))) {
          const otherConversation = before !== undefined && conversationOf(before) !== conversationOf(turn);
          rows.push({ kind: "switch", key: `switch:${turn.id}`, turn, from, otherConversation });
        }
      }
    }
    if ("request" in entry) {
      // Dock-surface pending requests (e.g. `user_input`) render exclusively in ComposerDock Layer 4 (zero duplication).
      if (entry.request.status === "pending" && requestPendingSurface(entry.request) === "dock") {
        if (entry.request.turnId !== null) {
          hiddenActivity.push({
            turnId: entry.request.turnId,
            ordinal: entry.request.ordinal,
            kind: "dock_request",
            blocking: isPendingBlockingRequest(entry.request),
          });
        }
        continue;
      }
      const asked = entry.request.request;
      const above = rows.at(-1);
      // A tool's approval, answered, right under that tool's row: no row of its own, the tool's row says how it
      // ended (and nothing once allowed: the tool ran, as asked). Only when it can be no other tool's: of the turn's
      // calls no approval has joined, all loaded, that row is the only one it could be about (calls run side by side
      // are asked about in turn, after them all).
      if (whole && entry.request.status !== "pending" && asked.kind === "tool_approval" && above?.kind === "item") {
        const could = unanswered.filter((i) => {
          const row = rows[i]!;
          return row.kind === "item" && row.item.kind === "tool_call" && sameTool(row.item.tool, asked.tool);
        });
        if (could.length === 1 && could[0] === rows.length - 1 && above.item.turnId === entry.request.turnId) {
          rows[rows.length - 1] = { ...above, approval: entry.request };
          unanswered = unanswered.filter((i) => i !== rows.length - 1);
          continue;
        }
      }
      flushHeader();
      rows.push({ kind: "request", key: entry.request.id, request: entry.request });
      continue;
    }
    const item = entry.item;
    // First-class delivery facts project onto `Turn.deliveries` (rendered in `TurnEnd`), never as standalone rows.
    if (item.kind === "artifact_delivery") continue;
    // The agent's delegate_task call shows as the delegation block instead; an invite_reply call shows as its tool
    // row, so the note it left the invited model is not shown again as a message.
    if (isDelegateCall(item)) {
      hiddenActivity.push({ turnId: item.turnId, ordinal: item.ordinal, kind: "delegation_call" });
      continue;
    }
    if (item.kind === "user_message" && item.guest?.invitedBy === "agent") continue;
    // Recorded empty when it started: its live text until the full text is recorded. One cut off before its text
    // came (a Host restart) has nothing to show.
    if (item.kind !== "user_message") flushHeader();
    if (
      (item.kind === "assistant_message" && !hasAssistantContent(item)) ||
      (item.kind === "reasoning" && item.text === "")
    ) {
      const text = streaming.get(item.id);
      if (text) rows.push({ kind: "live", key: item.id, live: text });
      continue;
    }
    const steered = item.kind === "user_message" && item.steered === true;
    if (item.kind === "tool_call" && item.turnId === current) unanswered.push(rows.length);
    rows.push({
      kind: "item",
      key: item.id,
      item,
      turn: state.turns.get(item.turnId),
      liveOutput: item.kind === "tool_call" ? (toolOutput.get(item.id) ?? null) : null,
      ...(steered ? { steered } : {}),
    });
  }
  blocksBefore(Number.POSITIVE_INFINITY);
  closeTurn(current, true);
  // Streaming text of a turn with nothing recorded in the loaded range yet.
  if (!partialEnd) {
    for (const [turnId, items] of unrecorded) {
      if (!state.turns.has(turnId) && state.items.size > 0) continue;
      for (const item of items) rows.push({ kind: "live", key: item.itemId, live: item });
    }
  }
  return { rows, hiddenActivity };
}

/**
 * The rows of the loaded conversation: items and requests in thread order, a reply or reasoning that is still
 * streaming shown with its live text where it was recorded when it started (so a message steered in meanwhile comes
 * after it), and after each finished turn its end (status, usage, time). Streaming text not recorded yet goes after
 * its turn's recorded rows. `live` is every live item (other threads' are ignored).
 */
export function conversationRows(
  state: ConversationState,
  live: Iterable<LiveItem>,
  entries: readonly ConversationEntry[] = orderedEntries(state),
  tasks: readonly Task[] = [],
): ConversationRow[] {
  return conversationRowsWithEvidence(state, live, entries, tasks).rows;
}

/**
 * Whether a tool call shows as running: it runs, and its approval (`approval` on its row) was not turned down,
 * withdrawn or let lapse (the tool's own end comes a moment after: the row says so at once).
 */
export function toolRunning(item: Extract<Item, { kind: "tool_call" }>, approval?: RuntimeRequestRecord): boolean {
  if (item.status !== "running") return false;
  return approval === undefined || (approval.status === "answered" && approval.answer?.kind === "approve");
}

/**
 * Lightweight standalone fallback for callers without episode projection context: shares `analyzeTurnSemantics`
 * rules for active continuation intent, blocking requests, and active maintenance milestones.
 */
export function thinkingTurn(
  state: ConversationState,
  rows: readonly ConversationRow[],
  /** The thread's requests still waiting, loaded or not (a long turn's earlier ones may be on an older page). */
  pending: readonly RuntimeRequestRecord[] = [],
): Turn | null {
  if (state.hasNewer === true) return null;
  let latest: Turn | null = null;
  for (const turn of state.turns.values()) if (!latest || turn.ordinal > latest.ordinal) latest = turn;
  if (!latest || (latest.status !== "pending" && latest.status !== "running") || latest.interruptRequestedAt !== null) {
    return null;
  }
  const semantics = analyzeTurnSemantics(rows, state, pending);
  const active = semantics.activeTurns.get(latest.id);
  if (!active || active.expectation !== "continue" || active.hasActiveMaintenance) return null;
  const last = rows.at(-1);
  switch (last?.kind) {
    case "live":
      return null;
    case "activity":
      return last.live ? null : latest;
    case "item":
      return last.item.kind === "tool_call" && toolRunning(last.item, last.approval) ? null : latest;
    case "task":
      return last.task.status === "running" ? null : latest;
    default:
      return latest;
  }
}

/**
 * Each finished turn's end folded into the reply it ends with, when it ends with one: its time, usage and actions
 * show under that reply, on hovering it. Preserves adjacent attachment (including abnormal turns), attaches across
 * trailing maintenance milestones on normal non-undone turns, and leaves other ends as their own `turnEnd` rows.
 * Note: calling without precomputed `semantics` inspects visible `rows` only (hidden activity is unavailable).
 */
export function attachEnds(rows: readonly ConversationRow[], semantics?: TurnSemantics): ConversationRow[] {
  const out: ConversationRow[] = [];
  for (const row of rows) {
    if (row.kind === "turnEnd") {
      if (semantics) {
        const targetId = semantics.turnEndTargetByTurn.get(row.turn.id);
        if (targetId !== undefined) {
          let attached = false;
          for (let i = out.length - 1; i >= 0; i--) {
            const candidate = out[i]!;
            if (candidate.kind === "item" && candidate.item.id === targetId) {
              out[i] = { ...candidate, end: row.turn };
              attached = true;
              break;
            }
          }
          if (attached) continue;
        }
        out.push(row);
        continue;
      }
      const targetIdx = findFallbackTurnEndTargetIndex(out, row.turn);
      if (targetIdx >= 0) {
        const candidate = out[targetIdx]!;
        if (candidate.kind === "item") {
          out[targetIdx] = { ...candidate, end: row.turn };
          continue;
        }
      }
    }
    out.push(row);
  }
  return out;
}

/** Which provider conversation of the thread a turn runs in: the thread's own, or a guest model's. */
function conversationOf(turn: Turn): string {
  return turn.guest ? `guest:${turn.guest.model.provider}/${turn.guest.model.model}` : "own";
}

/** The currently visible text a row shows, for find in conversation (`⌘F`). Delegates to `ROW_SPECS`. */
export function rowText(row: ConversationRow, visibility: FindVisibility = {}): string {
  return rowSearchableText(row, visibility);
}

export const PROVIDER_CHANGED_PAUSE_REASON = "provider_changed" as const;

export function isProviderChangedPause(reason: QueueEntry["pauseReason"] | string | null | undefined): boolean {
  return reason === PROVIDER_CHANGED_PAUSE_REASON;
}

export interface QueueHeldPresentation {
  /** Held entries that `queue.resume` can resume right now. */
  resumable: QueueEntry[];
  /** Held entries paused because the target provider's account or CLI installation changed. */
  providerChanged: QueueEntry[];
  /** Held entries paused because a selected skill was unavailable or ambiguous for the target model/workspace. */
  skillUnavailable: QueueEntry[];
  /** Held entries paused because skill verification failed transiently (e.g. provider checking timeout / discovery error). */
  skillCheckFailed: QueueEntry[];
  /** Whether any resumable entry requires permission-change confirmation. */
  permissionChanged: boolean;
}

/**
 * Classifies held queue entries so the banner surfaces provider-change, permission-change, skill-unavailability,
 * or transient skill-check-failure guidance alongside Resume / Edit / Clear actions.
 */
export function classifyHeldQueue(
  held: readonly QueueEntry[],
  threadPermissionMode: PermissionMode | undefined,
): QueueHeldPresentation {
  const resumable = [...held];
  const providerChanged = held.filter((entry) => isProviderChangedPause(entry.pauseReason));
  const skillUnavailable = held.filter((entry) => entry.pauseReason === "skill_unavailable");
  const skillCheckFailed = held.filter((entry) => entry.pauseReason === "skill_check_failed");
  const permissionChanged = resumable.some(
    (e) =>
      e.pauseReason === "permission_changed" ||
      (e.expectedPermissionMode != null &&
        threadPermissionMode != null &&
        e.expectedPermissionMode !== threadPermissionMode),
  );
  return { resumable, providerChanged, skillUnavailable, skillCheckFailed, permissionChanged };
}
