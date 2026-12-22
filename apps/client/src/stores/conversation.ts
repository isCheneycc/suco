import { resourceName } from "@suco/protocol/client";
// One thread's conversation as the session view shows it: the turns, items and requests of the history
// pages loaded so far, kept current by the orchestration events after the page's sequence, plus the rows the
// message list renders. Pure (no NSH imports) so node:test can cover it.
import {
  type ResourceRef,
  type Item,
  type LiveItem,
  MAX_CLIENT_FRAME_BYTES,
  type ModelSelection,
  type OrchestrationEvent,
  type PermissionMode,
  type QueueEntry,
  QUEUE_RESTORE_MAX,
  type QueueRestoreEntry,
  type RuntimeRequestRecord,
  shownText,
  type Task,
  type ThreadHistory,
  type ToolCall,
  type Turn,
  type TurnChecklist,
  type UnknownEvent,
} from "@suco/protocol/client";
import type { LiveEpisodeActivity } from "./liveActivity.ts";
import { displayCommand, toolLabel } from "./toolDisplay.ts";
import { isPendingBlockingRequest, requestPendingSurface, requestSearchableText } from "./requestSpecs.ts";
import type { OrchestrationState } from "./orchestrationState.ts";
import { tr, trPlural } from "./i18n.ts";

export interface ConversationState {
  readonly threadId: string;
  /** The last event applied (the first page's head to begin with): events at or before it are already in. */
  readonly sequence: number;
  readonly turns: ReadonlyMap<string, Turn>;
  readonly items: ReadonlyMap<string, Item>;
  readonly requests: ReadonlyMap<string, RuntimeRequestRecord>;
  /** Older items or requests exist before the loaded pages. */
  readonly hasMore: boolean;
  /** The lowest ordinal loaded: the next older page ends before it. `null`: nothing loaded. */
  readonly oldestOrdinal: number | null;
}

function lowest(page: ThreadHistory, current: number | null): number | null {
  let low = current;
  for (const entry of [...page.items, ...page.requests]) if (low === null || entry.ordinal < low) low = entry.ordinal;
  return low;
}

export function fromHistory(page: ThreadHistory): ConversationState {
  return {
    threadId: page.threadId,
    sequence: page.sequence,
    turns: new Map(page.turns.map((t) => [t.id, t])),
    items: new Map(page.items.map((i) => [i.id, i])),
    requests: new Map(page.requests.map((r) => [r.id, r])),
    hasMore: page.hasMore,
    oldestOrdinal: lowest(page, null),
  };
}

function keepNewer<T extends { id: string }>(current: ReadonlyMap<string, T>, older: readonly T[]): Map<string, T> {
  const next = new Map(current);
  for (const value of older) if (!next.has(value.id)) next.set(value.id, value);
  return next;
}

/** Adds an older page. What is already loaded is newer than the page (events kept it current), so it wins. */
export function prependHistory(state: ConversationState, page: ThreadHistory): ConversationState {
  return {
    ...state,
    turns: keepNewer(state.turns, page.turns),
    items: keepNewer(state.items, page.items),
    requests: keepNewer(state.requests, page.requests),
    hasMore: page.hasMore,
    oldestOrdinal: lowest(page, state.oldestOrdinal),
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
  const advanced = { ...state, sequence: event.sequence };
  const payload = event.payload as { threadId?: string };
  const threadOf = (): string | undefined => {
    switch (event.type) {
      case "turn.requested":
        return event.payload.turn.threadId;
      case "item.recorded":
        return event.payload.item.threadId;
      case "request.opened":
        return event.payload.request.threadId;
      default:
        return payload.threadId;
    }
  };
  if (threadOf() !== state.threadId) return state;
  switch (event.type) {
    case "turn.requested": {
      const { turn, message } = event.payload;
      return {
        ...advanced,
        turns: withEntry(state.turns, turn.id, turn),
        items: withEntry(state.items, message.id, message),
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
    case "turn.steered":
      return { ...advanced, items: withEntry(state.items, event.payload.message.id, event.payload.message) };
    case "turn.completed": {
      const turn = state.turns.get(event.payload.turnId);
      if (!turn) return advanced;
      const { status, error, usage, completedAt } = event.payload;
      return { ...advanced, turns: withEntry(state.turns, turn.id, { ...turn, status, error, usage, completedAt }) };
    }
    case "item.recorded": {
      const recorded = event.payload.item;
      // Maintain the contiguous-suffix invariant `[oldestOrdinal .. latest]`: when older pages remain unloaded,
      // an out-of-window update (e.g. a late subagent tool result on an earlier turn) must not create a hole.
      // Host storage already has the updated row and future `loadOlder` will read it (and in-flight `loadOlder`
      // replays buffered events once the page arrives).
      if (
        state.hasMore &&
        state.oldestOrdinal !== null &&
        recorded.ordinal < state.oldestOrdinal &&
        !state.items.has(recorded.id)
      ) {
        return advanced;
      }
      return { ...advanced, items: withEntry(state.items, recorded.id, recorded) };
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
      return { ...advanced, requests: withEntry(state.requests, opened.id, opened) };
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
  const gone = new Set([...state.turns.values()].filter((t) => t.ordinal >= fromTurnOrdinal).map((t) => t.id));
  const turns = new Map([...state.turns].filter(([id]) => !gone.has(id)));
  const items = new Map([...state.items].filter(([, i]) => !gone.has(i.turnId)));
  const requests = new Map(
    [...state.requests].filter(([, r]) => (r.turnId === null ? r.ordinal < fromOrdinal : !gone.has(r.turnId))),
  );
  return { ...state, turns, items, requests };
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
  | { kind: "request"; key: string; request: RuntimeRequestRecord }
  | { kind: "wake"; key: string; item: Extract<Item, { kind: "user_message" }> }
  | { kind: "switch"; key: string; turn: Turn; from: ModelSelection | null; otherConversation: boolean };

/** One delegation entry rendered in a chronological `delegations` timeline wave. */
export interface EpisodeDelegation {
  readonly key: string;
  readonly task: Task;
  /** Task was later followed up in another episode, so live status/workMs belong to a later generation. */
  readonly superseded?: boolean;
  /** Number of non-failed `task_followup` / `task_continue` calls targeting this task within this episode. */
  readonly followups: number;
}

/** Maximum delegations shown before collapsing the remainder behind `另有 N 个委派`. */
export const EPISODE_DELEGATION_PREVIEW_LIMIT = 3;

function episodeDelegationPriority(entry: EpisodeDelegation): number {
  if (entry.superseded) return 2;
  switch (entry.task.status) {
    case "failed":
    case "pending_approval":
    case "denied":
    case "interrupted":
      return 0;
    case "running":
      return 1;
    case "completed":
    case "cancelled":
      return 2;
  }
}

/**
 * Orders an episode's delegations when overflowing `EPISODE_DELEGATION_PREVIEW_LIMIT` so attention-needed and running
 * tasks surface first while preserving chronological order within each tier. Keeps pure chronological order when all
 * delegations already fit within the preview limit.
 */
export function orderEpisodeDelegations(delegations: readonly EpisodeDelegation[]): readonly EpisodeDelegation[] {
  if (delegations.length <= EPISODE_DELEGATION_PREVIEW_LIMIT) return delegations;
  return delegations
    .map((entry, index) => ({ entry, index, priority: episodeDelegationPriority(entry) }))
    .toSorted((a, b) => a.priority - b.priority || a.index - b.index)
    .map((item) => item.entry);
}

/** Delegations currently visible outside the episode fold, respecting the `> 3` overflow toggle. */
export function visibleEpisodeDelegations(
  delegations: readonly EpisodeDelegation[],
  expanded: boolean,
): readonly EpisodeDelegation[] {
  const ordered = orderEpisodeDelegations(delegations);
  return !expanded && ordered.length > EPISODE_DELEGATION_PREVIEW_LIMIT
    ? ordered.slice(0, EPISODE_DELEGATION_PREVIEW_LIMIT)
    : ordered;
}

/** What the message list shows, oldest first. Keys stay the same when a streaming item is recorded. */
export type ConversationRow =
  | {
      kind: "item";
      key: string;
      item: Item;
      turn: Turn | undefined;
      liveOutput: string | null;
      /** The reply a finished turn ends with carries the turn's end (`attachEnds`). */
      end?: Turn;
      /** Process narration in an in-progress episode (distinct from a final reply). */
      commentary?: boolean;
      /** A user message that joined its turn while it ran (a steer): not the one that started it. */
      steered?: boolean;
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
  /**
   * Finished tool calls in a row, with leading/interleaved reasoning, as one line (`groupTools`, toolGroups.ts):
   * what they did, and how many did not go through.
   */
  | {
      kind: "tools";
      key: string;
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
 * `steering`: going into the running turn. `preparing`: verifying selected skills before dispatching the turn.
 * `paused`: held until the user goes on. `next`: runs once the turn ends. `waiting`: after another.
 */
export type QueuedStatus = "steering" | "preparing" | "paused" | "next" | "waiting";

/** Whether a queued entry is held back (not in-flight steering or preparing) and shown in the held banner / resume scope. */
function isHeldQueueEntry(entry: QueueEntry): boolean {
  return !entry.steering && !entry.preparing && entry.pausedAt !== null;
}

/** Queued message rows: each message where it will run, then the held line. */
export function queueRows(entries: readonly QueueEntry[]): ConversationRow[] {
  const sorted = entries.toSorted((a, b) => a.position - b.position);
  let first = true;
  const rows: ConversationRow[] = [];
  for (const entry of sorted) {
    let status: QueuedStatus;
    if (entry.steering) status = "steering";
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
  entryIds: string[];
  expectedPermissionMode?: PermissionMode;
}

/**
 * Explicit resume scope (`entryIds`) and optional permission-mode confirmation derived from the exact held entries
 * shown in the banner. Resuming entries paused with `skill_unavailable` re-triggers Host-side `preparing` so they
 * pass through automatically once the user switches back or restores the skill, or pause cleanly again if still
 * unavailable.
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
  for (const e of entries.toSorted((a, b) => a.position - b.position)) {
    const restore: QueueRestoreEntry = {
      messageId: e.id,
      text: e.text,
      resources: [...e.resources],
      references: [...e.references],
      ...(e.skills !== undefined ? { skills: [...e.skills] } : {}),
      position: e.position,
      pauseReason: e.pauseReason,
      // Sent to another model for one turn: back to that model, never to the conversation's own.
      ...(e.guest?.invitedBy === "user" ? { modelOverride: e.guest.model } : {}),
      ...(e.expectedPermissionMode ? { expectedPermissionMode: e.expectedPermissionMode } : {}),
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
export function conversationRows(
  state: ConversationState,
  live: Iterable<LiveItem>,
  entries: readonly ConversationEntry[] = orderedEntries(state),
  tasks: readonly Task[] = [],
): ConversationRow[] {
  const streaming = new Map<string, LiveItem>();
  const toolOutput = new Map<string, string>();
  const unrecorded = new Map<string, LiveItem[]>();
  for (const item of live) {
    if (item.threadId !== state.threadId) continue;
    if (item.kind === "tool_output") toolOutput.set(item.itemId, item.text);
    else if (state.items.has(item.itemId)) streaming.set(item.itemId, item);
    else {
      const list = unrecorded.get(item.turnId);
      if (list) list.push(item);
      else unrecorded.set(item.turnId, [item]);
    }
  }
  const rows: ConversationRow[] = [];
  const closeTurn = (turnId: string | null) => {
    if (turnId === null) return;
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
  // Delegation blocks in thread order; those before the loaded pages wait until those pages load.
  const blocks = tasks
    .filter((t) => t.requesterThreadId === state.threadId)
    .filter((t) => !state.hasMore || state.oldestOrdinal === null || t.ordinal >= state.oldestOrdinal)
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
    // The agent's delegate_task call shows as the delegation block instead; an invite_reply call shows as its tool
    // row, so the note it left the invited model is not shown again as a message.
    if (isDelegateCall(item) || (item.kind === "user_message" && item.guest?.invitedBy === "agent")) continue;
    // Recorded empty when it started: its live text until the full text is recorded. One cut off before its text
    // came (a Host restart) has nothing to show.
    if (item.kind !== "user_message") flushHeader();
    if ((item.kind === "assistant_message" || item.kind === "reasoning") && item.text === "") {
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
  closeTurn(current);
  // Streaming text of a turn with nothing recorded in the loaded range yet.
  for (const [turnId, items] of unrecorded) {
    if (!state.turns.has(turnId) && state.items.size > 0) continue;
    for (const item of items) rows.push({ kind: "live", key: item.itemId, live: item });
  }
  return rows;
}

/**
 * The newest turn, when its model is at work and the rows end on nothing that shows it: not streaming text (it shows
 * its own "正在思考…" for reasoning), a running command or a running delegation, and while none of its requests waits
 * for the user.
 * Not once stop was pressed (the composer says it is stopping).
 */
/**
 * Whether a tool call shows as running: it runs, and its approval (`approval` on its row) was not turned down,
 * withdrawn or let lapse (the tool's own end comes a moment after: the row says so at once).
 */
export function toolRunning(item: Extract<Item, { kind: "tool_call" }>, approval?: RuntimeRequestRecord): boolean {
  if (item.status !== "running") return false;
  return approval === undefined || (approval.status === "answered" && approval.answer?.kind === "approve");
}

export function thinkingTurn(
  state: ConversationState,
  rows: readonly ConversationRow[],
  /** The thread's requests still waiting, loaded or not (a long turn's earlier ones may be on an older page). */
  pending: readonly RuntimeRequestRecord[] = [],
): Turn | null {
  let latest: Turn | null = null;
  for (const turn of state.turns.values()) if (!latest || turn.ordinal > latest.ordinal) latest = turn;
  if (!latest || (latest.status !== "pending" && latest.status !== "running") || latest.interruptRequestedAt !== null)
    return null;
  // Any blocking request of the turn still open waits on the user, wherever its row is (one answered after it may come last).
  for (const request of [...state.requests.values(), ...pending]) {
    if (request.turnId === latest.id && isPendingBlockingRequest(request)) return null;
  }
  const last = rows.at(-1);
  switch (last?.kind) {
    case "live":
      return null;
    case "item":
      if (last.item.kind === "assistant_message" && last.item.phase === "final") return null;
      return last.item.kind === "tool_call" && toolRunning(last.item, last.approval) ? null : latest;
    case "task":
      return last.task.status === "running" ? null : latest;
    default:
      return latest;
  }
}

/**
 * Each finished turn's end folded into the reply it ends with, when it ends with one: its time, usage and actions
 * show under that reply, on hovering it. A turn ending otherwise (a command, a delegation, a stop) keeps its end row.
 */
export function attachEnds(rows: readonly ConversationRow[]): ConversationRow[] {
  const out: ConversationRow[] = [];
  for (const row of rows) {
    const prev = out.at(-1);
    if (
      row.kind === "turnEnd" &&
      prev?.kind === "item" &&
      prev.item.kind === "assistant_message" &&
      prev.item.turnId === row.turn.id
    ) {
      out[out.length - 1] = { ...prev, end: row.turn };
      continue;
    }
    out.push(row);
  }
  return out;
}

/** A Suco MCP delegate_task call: the delegation block shows it. */
/**
 * A Suco `delegate_task` call that worked (or is still going): its delegation block shows it. One that failed keeps
 * its row, with the error, since no block came of it.
 */
export function isDelegateCall(item: Item): boolean {
  return (
    item.kind === "tool_call" &&
    item.tool.kind === "mcp" &&
    item.tool.server === "suco" &&
    item.tool.tool === "delegate_task" &&
    (item.status === "running" || (item.status === "completed" && !item.output?.startsWith("error:")))
  );
}

/** Which provider conversation of the thread a turn runs in: the thread's own, or a guest model's. */
function conversationOf(turn: Turn): string {
  return turn.guest ? `guest:${turn.guest.model.provider}/${turn.guest.model.model}` : "own";
}

/** Same provider and model; effort and speed changes are not a switch. */
export function sameModel(a: ModelSelection, b: ModelSelection): boolean {
  return a.provider === b.provider && a.model === b.model;
}

/** Strips leading Markdown headings/lists/quotes and inline bold/italic/code markers from a single reasoning line. */
function cleanReasoningLine(raw: string): string {
  let line = raw.trim();
  if (line === "") return "";
  // Pure code fences, thematic breaks, or punctuation-only lines carry no summary meaning.
  if (/^[\s`~*#\-_=|>]+$/.test(line)) return "";
  // Strip repeated leading heading / quote / bullet / numbered-list markers.
  let prev = "";
  while (line !== prev) {
    prev = line;
    line = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
      .trim();
  }
  // Unwrap inline bold, italic, and code spans.
  line = line
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1");
  // Strip unmatched leading/trailing emphasis or heading characters (common while streaming).
  line = line.replace(/^[*_#`~-]+\s*/, "").replace(/\s*[*_#`~]+$/, "");
  line = line.replace(/\s+/g, " ").trim();
  if (/^[\s`~*#\-_=|>]+$/.test(line)) return "";
  return line;
}

function latestReasoningLine(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = cleanReasoningLine(lines[i]!);
    if (cleaned !== "") return cleaned;
  }
  return null;
}

/**
 * Single-line summary for `Reasoning`:
 * - `streaming`: latest meaningful non-empty line (or `"正在思考…"` before any text arrives)
 * - settled: first meaningful non-empty line (or `"思考过程"` when empty)
 */
export function reasoningPreview(text: string, streaming = false): string {
  if (streaming) return latestReasoningLine(text) ?? tr("conversation.thinkingEllipsis");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const cleaned = cleanReasoningLine(lines[i]!);
    if (cleaned !== "") return cleaned;
  }
  return tr("conversation.reasoningProcess");
}

/** Single-line live activity label while reasoning streams: `思考：<latest non-empty line>` or `正在思考`. */
export function liveReasoningLabel(text: string): string {
  const line = latestReasoningLine(text);
  return line === null ? tr("conversation.thinking") : tr("conversation.thinkingWithLine", { line });
}

/** Longer code blocks show their first lines until expanded (`CodeBlock`, `Message.tsx`). */
export const CODE_FOLD_LINES = 50;

/** A short hash of a text (FNV-1a), to tell code blocks apart without keeping their text twice. */
function hashCode(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * A code block's key in a message: which message, and the block's language and code (two blocks the same in one
 * message open together; no others do). Shared by `CodeBlock` (`Message.tsx`) and `⌘F` visibility filtering.
 */
export const codeBlockKey = (owner: string, block: { language?: string; code: string }): string =>
  `code:${owner}:${block.language ?? ""}:${block.code.length}:${hashCode(block.code)}`;

/** Which collapsible regions and inner items are currently expanded (`⌘F` searches only visible text). */
export interface FindVisibility {
  isEpisodeOpen?: (episodeId: string, innerKeys: readonly string[]) => boolean;
  /** Whether a delegation wave's `> 3` overflow list is expanded (`false` when omitted). */
  isEpisodeDelegationsOpen?: (groupId: string) => boolean;
  isToolsOpen?: (rowKeys: readonly string[]) => boolean;
  isToolOpen?: (itemId: string) => boolean;
  isReasoningOpen?: (itemId: string) => boolean;
  isCodeBlockOpen?: (key: string) => boolean;
  /** Standalone `DelegationBlock` cards default to open until folded (`true` when omitted). */
  isDelegationOpen?: (taskId: string) => boolean;
  /** Standalone `checklistSnapshot` rows default to collapsed (`false` when omitted). */
  isChecklistSnapshotOpen?: (turnId: string) => boolean;
}

type ContainerFrame = { kind: "quote" } | { kind: "list"; indent: number };

interface OpenFence {
  depth: number;
  fenceChar: "`" | "~";
  fenceLen: number;
  fenceIndent: number;
  language: string | undefined;
  rawLines: string[];
  body: string[];
}

export type MarkdownSegment =
  | { kind: "text"; raw: string }
  | { kind: "fence"; rawLines: readonly string[]; language: string | undefined; body: readonly string[] };

/** Strips up to `maxCols` leading indentation columns (4-column tab stops per CommonMark §2.2). */
function stripIndentColumns(line: string, maxCols: number): { consumed: number; rest: string } {
  let col = 0;
  let idx = 0;
  while (idx < line.length && col < maxCols) {
    const ch = line[idx]!;
    if (ch === " ") {
      col += 1;
      idx += 1;
    } else if (ch === "\t") {
      const tabWidth = 4 - (col % 4);
      if (col + tabWidth > maxCols) {
        const remaining = col + tabWidth - maxCols;
        return { consumed: maxCols, rest: " ".repeat(remaining) + line.slice(idx + 1) };
      }
      col += tabWidth;
      idx += 1;
    } else {
      break;
    }
  }
  return { consumed: col, rest: line.slice(idx) };
}

/** Matches a blockquote marker (`0..3` spaces, `>`, optional 1 column of space/tab) per CommonMark §5.1. */
function matchQuoteMarker(line: string): string | null {
  const lead = stripIndentColumns(line, 3);
  if (!lead.rest.startsWith(">")) return null;
  const after = lead.rest.slice(1);
  if (after.startsWith(" ")) return after.slice(1);
  if (after.startsWith("\t")) {
    // Tab after `>` expands to the next 4-col stop; `>` consumes 1 of those columns (at col = lead.consumed + 1).
    const tabWidth = 4 - ((lead.consumed + 1) % 4);
    return " ".repeat(Math.max(0, tabWidth - 1)) + after.slice(1);
  }
  return after;
}

/** Whether `line` is a CommonMark thematic break (`---`, `***`, `___`) rather than a list item. */
function isThematicBreak(line: string): boolean {
  const lead = stripIndentColumns(line, 3);
  return /^(?:-[ \t]*){3,}$|^(?:\*[ \t]*){3,}$|^(?:_[ \t]*){3,}$/.test(lead.rest);
}

/** Matches a CommonMark list item marker (`-`, `*`, `+`, or `1.`/`1)`) and computes its content indent. */
function matchListMarker(line: string): { indent: number; rest: string } | null {
  if (isThematicBreak(line)) return null;
  const lead = stripIndentColumns(line, 3);
  if (lead.rest.startsWith(" ") || lead.rest.startsWith("\t")) return null;
  const m = /^([-*+]|\d{1,9}[.)])(.*)$/.exec(lead.rest);
  if (!m) return null;
  const marker = m[1]!;
  const afterMarker = m[2]!;
  if (afterMarker !== "" && afterMarker[0] !== " " && afterMarker[0] !== "\t") return null;
  const markerEnd = lead.consumed + marker.length;
  // Measure whitespace immediately following the marker.
  let spacesCol = 0;
  let idx = 0;
  while (idx < afterMarker.length) {
    const ch = afterMarker[idx]!;
    if (ch === " ") {
      spacesCol += 1;
      idx += 1;
    } else if (ch === "\t") {
      spacesCol += 4 - ((markerEnd + spacesCol) % 4);
      idx += 1;
    } else {
      break;
    }
  }
  const trailing = afterMarker.slice(idx);
  if (trailing === "") return { indent: markerEnd + 1, rest: "" };
  // CommonMark §5.2: >= 5 spaces after marker starts an indented code block inside the item; indent is marker + 1.
  if (spacesCol >= 5) {
    return { indent: markerEnd + 1, rest: " ".repeat(spacesCol - 1) + trailing };
  }
  return { indent: markerEnd + spacesCol, rest: trailing };
}

function matchFenceOpener(line: string): {
  fenceChar: "`" | "~";
  fenceLen: number;
  fenceIndent: number;
  language: string | undefined;
} | null {
  const lead = stripIndentColumns(line, 3);
  if (lead.rest.startsWith(" ") || lead.rest.startsWith("\t")) return null;
  const m = /^(`{3,}|~{3,})(.*)$/.exec(lead.rest);
  if (!m) return null;
  const fenceChar = m[1]![0] as "`" | "~";
  const info = m[2]!;
  if (fenceChar === "`" && info.includes("`")) return null;
  const trimmed = info.trim();
  return {
    fenceChar,
    fenceLen: m[1]!.length,
    fenceIndent: lead.consumed,
    language: trimmed === "" ? undefined : trimmed.split(/\s+/)[0],
  };
}

function isFenceCloser(line: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  const lead = stripIndentColumns(line, 3);
  if (lead.rest.startsWith(" ") || lead.rest.startsWith("\t")) return false;
  const m = /^(`{3,}|~{3,})[ \t]*$/.exec(lead.rest);
  return m !== null && m[1]![0] === fenceChar && m[1]!.length >= fenceLen;
}

/**
 * Splits Markdown into plain lines and CommonMark fenced code blocks (at top level or nested inside blockquotes /
 * list items). Shared by `visibleMarkdownText` (`⌘F`) and `linkFilePaths` (`fileLinks.ts`) so rendered code blocks
 * and find visibility always agree on fence boundaries and `codeBlockKey`.
 */
export function scanMarkdownFences(text: string): MarkdownSegment[] {
  const lines = text.split("\n");
  const out: MarkdownSegment[] = [];
  const stack: ContainerFrame[] = [];
  let openFence: OpenFence | null = null;

  const flushFence = (fence: OpenFence) => {
    out.push({ kind: "fence", rawLines: fence.rawLines, language: fence.language, body: fence.body });
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    let rest = cleanLine;
    let matched = 0;
    for (const frame of stack) {
      if (frame.kind === "quote") {
        const next = matchQuoteMarker(rest);
        if (next === null) break;
        rest = next;
        matched += 1;
      } else {
        if (/^[ \t]*$/.test(rest)) {
          rest = "";
          matched += 1;
        } else {
          const stripped = stripIndentColumns(rest, frame.indent);
          if (stripped.consumed < frame.indent) break;
          rest = stripped.rest;
          matched += 1;
        }
      }
    }

    if (openFence !== null) {
      if (matched < openFence.depth) {
        // Enclosing blockquote or list item ended: close the fence and re-evaluate this line outside it.
        flushFence(openFence);
        openFence = null;
        stack.length = matched;
      } else {
        openFence.rawLines.push(rawLine);
        if (isFenceCloser(rest, openFence.fenceChar, openFence.fenceLen)) {
          flushFence(openFence);
          openFence = null;
        } else {
          openFence.body.push(stripIndentColumns(rest, openFence.fenceIndent).rest);
        }
        continue;
      }
    } else {
      stack.length = matched;
    }

    // Open any new nested blockquote / list containers starting on this line.
    while (true) {
      const q = matchQuoteMarker(rest);
      if (q !== null) {
        stack.push({ kind: "quote" });
        rest = q;
        continue;
      }
      const l = matchListMarker(rest);
      if (l !== null) {
        stack.push({ kind: "list", indent: l.indent });
        rest = l.rest;
        continue;
      }
      break;
    }

    const opener = matchFenceOpener(rest);
    if (opener) {
      openFence = {
        depth: stack.length,
        fenceChar: opener.fenceChar,
        fenceLen: opener.fenceLen,
        fenceIndent: opener.fenceIndent,
        language: opener.language,
        rawLines: [rawLine],
        body: [],
      };
      continue;
    }

    out.push({ kind: "text", raw: rawLine });
  }

  if (openFence !== null) flushFence(openFence);
  return out;
}

/**
 * Returns the currently visible text of Markdown rendered with `CodeBlock` folding: fenced code blocks (at top level
 * or nested inside blockquotes / list items) longer than `CODE_FOLD_LINES` include only their first `CODE_FOLD_LINES`
 * lines unless expanded (`visibility.isCodeBlockOpen`).
 */
function visibleMarkdownText(text: string, owner: string, visibility: FindVisibility): string {
  if (!text.includes("```") && !text.includes("~~~")) return text;
  const out: string[] = [];
  for (const seg of scanMarkdownFences(text)) {
    if (seg.kind === "text") {
      out.push(seg.raw.endsWith("\r") ? seg.raw.slice(0, -1) : seg.raw);
      continue;
    }
    const code = seg.body.join("\n");
    const key = codeBlockKey(owner, { language: seg.language, code });
    const folded = seg.body.length > CODE_FOLD_LINES && !visibility.isCodeBlockOpen?.(key);
    if (seg.language) out.push(seg.language);
    out.push(folded ? seg.body.slice(0, CODE_FOLD_LINES).join("\n") : code);
  }
  return out.join("\n");
}

function toolItemText(item: Extract<Item, { kind: "tool_call" }>, liveOutput?: string | null): string {
  const parts = [toolLabel(item.tool)];
  if (item.tool.kind === "command") {
    const shown = displayCommand(item.tool);
    if (shown !== "") parts.push(shown);
    if (item.tool.command.trim() !== "" && item.tool.command.trim() !== shown) parts.push(item.tool.command);
  }
  if (item.tool.kind === "file_change") parts.push(...item.tool.changes.map((c) => c.path));
  const output = liveOutput ?? item.output;
  if (output) parts.push(output);
  return parts.join("\n");
}

function reasoningVisibleText(id: string, text: string, streaming: boolean, visibility: FindVisibility): string {
  const preview = reasoningPreview(text, streaming);
  return visibility.isReasoningOpen?.(id) ? [preview, text].join("\n") : preview;
}

function checklistVisibleText(checklist: TurnChecklist): string {
  return [...(checklist.explanation ? [checklist.explanation] : []), ...checklist.steps.map((s) => s.title)].join("\n");
}

function episodeStepText(step: EpisodeStep, visibility: FindVisibility): string {
  switch (step.kind) {
    case "commentary":
      return visibleMarkdownText(step.item.text, step.item.id, visibility);
    case "reasoning":
      return reasoningVisibleText(step.item.id, step.item.text, false, visibility);
    case "live_reasoning":
      return reasoningVisibleText(step.live.itemId, step.live.text, true, visibility);
    case "tool":
      return visibility.isToolOpen?.(step.item.id)
        ? toolItemText(step.item, step.liveOutput)
        : toolLabel(step.item.tool);
    case "request":
      return requestSearchableText(step.request);
    default:
      return "";
  }
}

/** The currently visible text a row shows, for find in conversation (`⌘F`). Collapsed bodies are excluded. */
export function rowText(row: ConversationRow, visibility: FindVisibility = {}): string {
  switch (row.kind) {
    case "item": {
      const item = row.item;
      if (item.kind === "tool_call") {
        return visibility.isToolOpen?.(item.id) ? toolItemText(item, row.liveOutput) : toolLabel(item.tool);
      }
      if (item.kind === "reasoning") {
        return reasoningVisibleText(item.id, item.text, false, visibility);
      }
      if (item.kind === "user_message") {
        // `@` markers (models, the conversations the user referenced) are not part of what they see.
        return [
          visibleMarkdownText(shownText(item.text, item.references), item.id, visibility),
          ...item.resources.map(resourceName),
        ].join(" ");
      }
      return visibleMarkdownText(item.text, item.id, visibility);
    }
    case "live":
      if (row.live.kind === "reasoning") {
        return reasoningVisibleText(row.live.itemId, row.live.text, true, visibility);
      }
      return row.live.kind === "assistant_message" ? row.live.text : "";
    case "request":
      return requestSearchableText(row.request);
    case "task":
      if (row.superseded) return row.task.title;
      return (visibility.isDelegationOpen?.(row.task.id) ?? true)
        ? [row.task.title, row.task.summary ?? "", row.task.error ?? ""].filter(Boolean).join("\n")
        : row.task.title;
    // Its line, plus each call's currently visible text ONLY when the fold is expanded.
    case "tools":
      return visibility.isToolsOpen?.(row.rows.map((r) => r.key))
        ? [row.summary, ...row.rows.map((inner) => rowText(inner, visibility))].join("\n")
        : row.summary;
    case "delegations":
      return visibleEpisodeDelegations(row.delegations, visibility.isEpisodeDelegationsOpen?.(row.groupId) === true)
        .map((entry) => entry.task.title)
        .join("\n");
    case "episode": {
      const checklists = row.checklists ?? [];
      const hasBody = row.steps.length > 0 || checklists.length > 0;
      const head = row.checklistFailed
        ? `${row.summary}\n${trPlural("checklist.failedSteps.one", "checklist.failedSteps.other", row.checklistFailed)}`
        : row.summary;
      if (hasBody && visibility.isEpisodeOpen?.(row.episodeId, row.innerKeys)) {
        return [
          head,
          ...checklists.map(checklistVisibleText),
          ...row.steps.map((step) => episodeStepText(step, visibility)),
        ].join("\n");
      }
      // While live and collapsed, the Scheme 2 preview tail is visible on screen and stays searchable via ⌘F.
      if (row.live && row.liveActivity && row.liveActivity.tail.length > 0) {
        return [head, ...row.liveActivity.tail.map((entry) => entry.label)].join("\n");
      }
      return head;
    }
    case "checklistSnapshot": {
      const head = row.failedLabel ? `${row.summary}\n${row.failedLabel}` : row.summary;
      return visibility.isChecklistSnapshotOpen?.(row.turnId)
        ? [head, checklistVisibleText(row.checklist)].join("\n")
        : head;
    }
    default:
      return "";
  }
}

/** Whether `row` is, or contains (inside a tools fold, delegation wave, or work episode), an entry with `key`. */
export function rowContainsKey(row: ConversationRow, key: string): boolean {
  if (row.key === key) return true;
  if (row.kind === "tools") return row.rows.some((inner) => inner.key === key);
  if (row.kind === "delegations") return row.delegations.some((entry) => entry.key === key);
  if (row.kind === "episode") return row.innerKeys.includes(key);
  return false;
}

/** Synthetic reveal key for matching checklist snapshots rendered at the top of an expanded episode. */
export const EPISODE_CHECKLIST_REVEAL_KEY = "__episode_checklist__";

/**
 * For an expanded `episode` row matching a `⌘F` query, returns the inner reveal key (`step.key`, or
 * `EPISODE_CHECKLIST_REVEAL_KEY` when a checklist matches) so the internal scroll view can bring it into view.
 * Returns `null` when collapsed, unmatched, or only the header matches.
 */
export function findEpisodeMatchKey(
  row: Extract<ConversationRow, { kind: "episode" }>,
  query: string,
  visibility: FindVisibility = {},
): string | null {
  const q = query.trim().toLowerCase();
  if (q === "") return null;
  const checklists = row.checklists ?? [];
  if (
    (row.steps.length === 0 && checklists.length === 0) ||
    !visibility.isEpisodeOpen?.(row.episodeId, row.innerKeys)
  ) {
    return null;
  }
  for (const checklist of checklists) {
    if (checklistVisibleText(checklist).toLowerCase().includes(q)) return EPISODE_CHECKLIST_REVEAL_KEY;
  }
  for (const step of row.steps) {
    if (episodeStepText(step, visibility).toLowerCase().includes(q)) return step.key;
  }
  return null;
}

/** The positions in `rows` whose currently visible text contains `query`, ignoring case; none for an empty query. */
export function findRows(rows: readonly ConversationRow[], query: string, visibility: FindVisibility = {}): number[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const found: number[] = [];
  rows.forEach((row, i) => {
    if (rowText(row, visibility).toLowerCase().includes(q)) found.push(i);
  });
  return found;
}

export interface QueueHeldPresentation {
  /** Held entries that `queue.resume` can resume right now. */
  resumable: QueueEntry[];
  /** Held entries paused because a selected skill was unavailable or ambiguous for the target model/workspace. */
  skillUnavailable: QueueEntry[];
  /** Held entries paused because skill verification failed transiently (e.g. provider checking timeout / discovery error). */
  skillCheckFailed: QueueEntry[];
  /** Whether any resumable entry requires permission-change confirmation. */
  permissionChanged: boolean;
}

/**
 * Classifies held queue entries so the banner surfaces permission-change, skill-unavailability, or transient
 * skill-check-failure guidance alongside Resume / Edit / Clear actions.
 */
export function classifyHeldQueue(
  held: readonly QueueEntry[],
  threadPermissionMode: PermissionMode | undefined,
): QueueHeldPresentation {
  const resumable = [...held];
  const skillUnavailable = held.filter((entry) => entry.pauseReason === "skill_unavailable");
  const skillCheckFailed = held.filter((entry) => entry.pauseReason === "skill_check_failed");
  const permissionChanged = resumable.some(
    (e) =>
      e.pauseReason === "permission_changed" ||
      (e.expectedPermissionMode != null &&
        threadPermissionMode != null &&
        e.expectedPermissionMode !== threadPermissionMode),
  );
  return { resumable, skillUnavailable, skillCheckFailed, permissionChanged };
}
