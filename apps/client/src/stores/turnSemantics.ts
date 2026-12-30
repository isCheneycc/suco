// Per-turn-segment semantic analysis for conversation timeline projection:
// - Classifies assistant messages (`delivered` | `preserved` | `progress`) strictly by turn/steer segment so
//   multi-turn delegation wake-ups and trailing maintenance milestones (`context_compaction`) never demote or fold
//   an already delivered reply.
// - Tracks maintenance milestone lifecycle (`running` -> `superseded` -> terminal) per turn segment using normalized
//   rows plus hidden substantive activity evidence (hidden `delegate_task` calls, Dock-surface blocking requests).
// - Resolves normal `TurnEnd` attachment targets (preserving adjacent attachment, bridging trailing maintenance on
//   normal non-undone turns, and keeping abnormal post-maintenance `TurnEnd` rows explicit at the bottom).
// - Computes each active turn's continuation expectation (`continue` | `terminal` | `blocked_or_stopping`) without
//   coupling to UI layout/folding decisions.
// Pure (no NSH imports) so `node:test` covers every turn-segment invariant directly.
import type { Item, RuntimeRequestRecord, Turn } from "@suco/protocol/client";
import type { ConversationRow, ConversationState } from "./conversation.ts";
import { isPendingBlockingRequest } from "./requestSpecs.ts";

/** Non-work system lifecycle item rendered as a standalone milestone outside collapsible work chunks. */
export type MaintenanceItem = Extract<Item, { kind: "context_compaction" }>;

/** True when `item` is a non-work system maintenance milestone (currently `context_compaction`). */
export function isMaintenanceItem(item: Item): item is MaintenanceItem {
  return item.kind === "context_compaction";
}

/** True when `row` is a normalized item row carrying a maintenance milestone. */
export function isMaintenanceRow(
  row: ConversationRow,
): row is Extract<ConversationRow, { kind: "item" }> & { item: MaintenanceItem } {
  return row.kind === "item" && isMaintenanceItem(row.item);
}

/** True when a recorded `assistant_message` holds any displayable text or structured `blocks` (R2-M1). */
export function hasAssistantContent(item: Extract<Item, { kind: "assistant_message" }>): boolean {
  return item.text !== "" || (item.blocks?.length ?? 0) > 0;
}

/** True when a recorded `assistant_message` holds non-whitespace text or structured `blocks` (R2-M1). */
export function hasSubstantiveAssistantContent(item: Extract<Item, { kind: "assistant_message" }>): boolean {
  return item.text.trim() !== "" || (item.blocks?.length ?? 0) > 0;
}

export function isTurnActive(turn: Turn): boolean {
  return turn.status === "pending" || turn.status === "running";
}

export function isAbnormalTurnEnd(turn: Turn): boolean {
  return turn.status === "failed" || turn.status === "interrupted" || turn.undoneAt !== null;
}

/**
 * A Suco `delegate_task` call that worked (or is still going): its delegation block shows it. One that failed keeps
 * its row, with the error, since no block came of it. Shared by `conversation.ts` and `turnSemantics.ts`.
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

/**
 * Resolves the target index inside `preceding` rows for a `turnEnd` row when precomputed `TurnSemantics` is not
 * available (standalone `attachEnds(rows)` compat entry). Shares the exact adjacent + normal-across-maintenance rule.
 */
export function findFallbackTurnEndTargetIndex(preceding: readonly ConversationRow[], turn: Turn): number {
  const prevIdx = preceding.length - 1;
  if (prevIdx < 0) return -1;
  const prev = preceding[prevIdx]!;
  if (prev.kind === "item" && prev.item.kind === "assistant_message" && prev.item.turnId === turn.id) {
    return prevIdx;
  }
  if (isAbnormalTurnEnd(turn)) return -1;
  let cursor = prevIdx;
  let skippedMaintenance = 0;
  while (cursor >= 0) {
    const candidate = preceding[cursor]!;
    if (isMaintenanceRow(candidate) && candidate.item.turnId === turn.id) {
      skippedMaintenance++;
      cursor--;
      continue;
    }
    break;
  }
  if (skippedMaintenance === 0 || cursor < 0) return -1;
  const candidate = preceding[cursor]!;
  if (
    candidate.kind === "item" &&
    candidate.item.kind === "assistant_message" &&
    candidate.item.turnId === turn.id &&
    candidate.item.phase !== "commentary" &&
    hasSubstantiveAssistantContent(candidate.item)
  ) {
    return cursor;
  }
  return -1;
}

/**
 * Substantive turn activity suppressed from visible `ConversationRow[]` during normalization (e.g. a successful
 * `delegate_task` call rendered as a `task` row, or a pending Dock-only request), preserved as lightweight ordering
 * evidence so turn semantics never rebuilds a second timeline sorter.
 */
export interface HiddenTurnActivity {
  readonly turnId: string;
  readonly ordinal: number;
  readonly kind: "delegation_call" | "dock_request";
  readonly blocking?: boolean;
}

/**
 * Semantic disposition of an `assistant_message` item within its turn/steer segment:
 * - `"delivered"`: genuine turn-level reply (explicit `phase: "final"`, or unphased at the tail of a completed turn
 *   ignoring trailing maintenance). Never folded; eligible to own a normal `TurnEnd` across trailing maintenance.
 * - `"preserved"`: substantive unphased message kept visible outside folds (e.g. truncated/delivered right before a
 *   `steered` user message, or at the tail of an abnormal turn) without falsely granting full normal delivery.
 * - `"progress"`: mid-turn narration (`phase: "commentary"`, unphased followed by substantive work in the same
 *   segment, unphased on a still-active turn, or empty placeholder).
 */
export type AssistantDisposition = "delivered" | "preserved" | "progress";

/** Turn-level continuation intent for an active (`pending` | `running`) turn, independent of UI layout. */
export type ActiveTurnExpectation = "continue" | "terminal" | "blocked_or_stopping";

export interface ActiveTurnSemantics {
  readonly turnId: string;
  readonly segmentKey: string;
  readonly expectation: ActiveTurnExpectation;
  /** True when the active segment has a non-superseded `running` maintenance milestone representing current work. */
  readonly hasActiveMaintenance: boolean;
}

export interface TurnSemantics {
  readonly assistantDisposition: ReadonlyMap<string, AssistantDisposition>;
  /** Target `assistant_message` item id that should receive a turn's `TurnEnd`, keyed by `turnId`. */
  readonly turnEndTargetByTurn: ReadonlyMap<string, string>;
  /** Running maintenance item ids superseded by later substantive activity, a newer maintenance item, or a steer. */
  readonly supersededMaintenanceIds: ReadonlySet<string>;
  readonly activeTurns: ReadonlyMap<string, ActiveTurnSemantics>;
  readonly latestActiveTurn: ActiveTurnSemantics | null;
}

type SegmentEntry =
  | { readonly kind: "row"; readonly row: ConversationRow; readonly ordinal: number }
  | { readonly kind: "hidden"; readonly activity: HiddenTurnActivity; readonly ordinal: number };

interface TurnSegment {
  readonly key: string;
  readonly entries: SegmentEntry[];
  readonly steeredStart: boolean;
}

function rowTurnIdOf(row: ConversationRow): string | null {
  switch (row.kind) {
    case "item":
      return row.item.turnId;
    case "live":
      return row.live.turnId;
    case "request":
      return row.request.turnId;
    case "turnEnd":
    case "switch":
    case "guest":
      return row.turn.id;
    case "activity":
      return row.turnId;
    case "tools":
      return row.rows[0]?.item.turnId ?? null;
    default:
      return null;
  }
}

function rowSortOrdinal(row: ConversationRow, state: ConversationState): number {
  switch (row.kind) {
    case "item":
      return row.item.ordinal;
    case "request":
      return row.request.ordinal;
    case "activity":
      return row.ordinal;
    case "tools":
      return row.rows[0]?.item.ordinal ?? 0;
    case "live":
      return state.items.get(row.live.itemId)?.ordinal ?? Number.POSITIVE_INFINITY - 1;
    case "turnEnd":
      return Number.POSITIVE_INFINITY;
    case "switch":
    case "guest":
      return Number.NEGATIVE_INFINITY;
    default:
      return 0;
  }
}

function isSubstantiveSegmentEntry(entry: SegmentEntry): boolean {
  if (entry.kind === "hidden") return true;
  const row = entry.row;
  switch (row.kind) {
    case "item": {
      const item = row.item;
      if (isMaintenanceItem(item)) return false;
      if (item.kind === "user_message") return false;
      if (item.kind === "assistant_message") return hasSubstantiveAssistantContent(item);
      // `tool_call` and `reasoning` are always substantive work.
      return true;
    }
    case "live":
    case "activity":
    case "tools":
    case "request":
      return true;
    default:
      return false;
  }
}

function isManualCompactSegment(seg: TurnSegment, turn: Turn | undefined): boolean {
  if (seg.steeredStart || turn?.model.provider !== "codex") return false;
  let hasManualPrompt = false;
  let hasMaintenance = false;
  for (const entry of seg.entries) {
    if (entry.kind === "hidden") return false;
    const row = entry.row;
    if (row.kind === "item" && row.item.kind === "user_message") {
      if (
        row.steered !== true &&
        row.item.origin === "user" &&
        row.item.text.trim() === "/compact" &&
        row.item.resources.length === 0
      ) {
        hasManualPrompt = true;
      }
      continue;
    }
    if (isMaintenanceRow(row)) {
      hasMaintenance = true;
      continue;
    }
    if (isSubstantiveSegmentEntry(entry)) return false;
  }
  return hasManualPrompt && hasMaintenance;
}

/**
 * Fallback hidden-activity recovery for direct callers (e.g. unit tests invoking `foldEpisodes` without going through
 * `conversationRowsWithEvidence`). Normal `buildRows()` passes `hiddenActivity` collected during normalization.
 */
function inferHiddenActivity(rows: readonly ConversationRow[], state: ConversationState): HiddenTurnActivity[] {
  const presentItemIds = new Set<string>();
  const presentRequestIds = new Set<string>();
  for (const row of rows) {
    if (row.kind === "item") presentItemIds.add(row.item.id);
    else if (row.kind === "request") presentRequestIds.add(row.request.id);
    else if (row.kind === "tools") {
      for (const inner of row.rows) presentItemIds.add(inner.item.id);
    }
  }
  const hidden: HiddenTurnActivity[] = [];
  for (const item of state.items.values()) {
    if (presentItemIds.has(item.id)) continue;
    if (isDelegateCall(item)) {
      hidden.push({ turnId: item.turnId, ordinal: item.ordinal, kind: "delegation_call" });
    }
  }
  for (const req of state.requests.values()) {
    if (presentRequestIds.has(req.id) || req.turnId === null) continue;
    if (req.status === "pending") {
      hidden.push({
        turnId: req.turnId,
        ordinal: req.ordinal,
        kind: "dock_request",
        blocking: isPendingBlockingRequest(req),
      });
    }
  }
  return hidden;
}

function isNonDecreasingByOrdinal(list: readonly HiddenTurnActivity[]): boolean {
  for (let i = 1; i < list.length; i++) {
    if (list[i]!.ordinal < list[i - 1]!.ordinal) return false;
  }
  return true;
}

/**
 * Computes turn-level semantic facts in a single linear pass over normalized `rows` plus optional `hiddenActivity`:
 * - Assistant message dispositions per turn/steer segment
 * - Superseded `running` maintenance milestones
 * - Normal and adjacent `TurnEnd` attachment targets
 * - Active turn continuation expectations
 */
export function analyzeTurnSemantics(
  rows: readonly ConversationRow[],
  state: ConversationState,
  pending: readonly RuntimeRequestRecord[] = [],
  hiddenActivity?: readonly HiddenTurnActivity[],
): TurnSemantics {
  const effectiveHidden = hiddenActivity ?? inferHiddenActivity(rows, state);

  // Group normalized rows and hidden activities by turnId in chronological order.
  const rowsByTurn = new Map<string, Array<{ row: ConversationRow; ordinal: number }>>();
  for (const row of rows) {
    const tid = rowTurnIdOf(row);
    if (tid === null) continue;
    const entry = { row, ordinal: rowSortOrdinal(row, state) };
    const list = rowsByTurn.get(tid);
    if (list) list.push(entry);
    else rowsByTurn.set(tid, [entry]);
  }

  const hiddenByTurn = new Map<string, HiddenTurnActivity[]>();
  for (const activity of effectiveHidden) {
    const list = hiddenByTurn.get(activity.turnId);
    if (list) list.push(activity);
    else hiddenByTurn.set(activity.turnId, [activity]);
  }
  for (const list of hiddenByTurn.values()) {
    if (list.length > 1 && !isNonDecreasingByOrdinal(list)) list.sort((a, b) => a.ordinal - b.ordinal);
  }

  const blockingTurns = new Set<string>();
  for (const req of state.requests.values()) {
    if (req.turnId !== null && isPendingBlockingRequest(req)) blockingTurns.add(req.turnId);
  }
  for (const req of pending) {
    if (req.turnId !== null && isPendingBlockingRequest(req)) blockingTurns.add(req.turnId);
  }
  for (const activity of effectiveHidden) {
    if (activity.blocking === true) blockingTurns.add(activity.turnId);
  }

  const assistantDisposition = new Map<string, AssistantDisposition>();
  const supersededMaintenanceIds = new Set<string>();
  const activeTurns = new Map<string, ActiveTurnSemantics>();

  const allTurnIds = new Set<string>([...state.turns.keys(), ...rowsByTurn.keys(), ...hiddenByTurn.keys()]);

  for (const turnId of allTurnIds) {
    const turn = state.turns.get(turnId);
    const turnRows = rowsByTurn.get(turnId) ?? [];
    const turnHidden = hiddenByTurn.get(turnId) ?? [];

    // Linear two-pointer merge of normalized rows and hidden activity by ordinal.
    const merged: SegmentEntry[] = [];
    let ri = 0;
    let hi = 0;
    while (ri < turnRows.length && hi < turnHidden.length) {
      const r = turnRows[ri]!;
      const h = turnHidden[hi]!;
      if (r.ordinal <= h.ordinal) {
        merged.push({ kind: "row", row: r.row, ordinal: r.ordinal });
        ri++;
      } else {
        merged.push({ kind: "hidden", activity: h, ordinal: h.ordinal });
        hi++;
      }
    }
    while (ri < turnRows.length) {
      const r = turnRows[ri++]!;
      merged.push({ kind: "row", row: r.row, ordinal: r.ordinal });
    }
    while (hi < turnHidden.length) {
      const h = turnHidden[hi++]!;
      merged.push({ kind: "hidden", activity: h, ordinal: h.ordinal });
    }

    // Partition merged turn entries at `steered` user messages so pre-steer and post-steer requests never bleed.
    const segments: TurnSegment[] = [];
    let current: TurnSegment | null = null;
    for (const entry of merged) {
      const isSteerStart =
        entry.kind === "row" &&
        entry.row.kind === "item" &&
        entry.row.item.kind === "user_message" &&
        entry.row.steered === true;
      if (isSteerStart) {
        current = { key: entry.row.key, entries: [entry], steeredStart: true };
        segments.push(current);
        continue;
      }
      if (!current) {
        const key = entry.kind === "row" ? entry.row.key : turnId;
        current = { key, entries: [], steeredStart: false };
        segments.push(current);
      }
      current.entries.push(entry);
    }

    const active = turn !== undefined && isTurnActive(turn);
    const ended = turn !== undefined && !active;
    const abnormal = turn !== undefined && isAbnormalTurnEnd(turn);
    // A completed turn can continue on the next page. Only a loaded boundary
    // proves that the last unphased message is the turn's final reply.
    const partialEnd =
      state.hasNewer === true &&
      !turnRows.some(({ row }) => row.kind === "turnEnd" || (row.kind === "item" && row.end !== undefined));

    let lastSegmentActiveMaintenance = false;
    let lastSegmentTerminal = false;
    let lastSegmentKey = turnId;

    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s]!;
      const isLastSegment = s === segments.length - 1;
      if (isLastSegment) lastSegmentKey = seg.key;

      // 1) Maintenance supersession: a running maintenance milestone loses foreground eligibility if followed by
      //    any substantive activity, a newer maintenance item, or a steer boundary closing this segment.
      let openRunningMaintenanceIds: string[] = [];
      for (const entry of seg.entries) {
        if (entry.kind === "row" && isMaintenanceRow(entry.row)) {
          for (const id of openRunningMaintenanceIds) supersededMaintenanceIds.add(id);
          openRunningMaintenanceIds = entry.row.item.status === "running" ? [entry.row.item.id] : [];
          continue;
        }
        if (isSubstantiveSegmentEntry(entry)) {
          for (const id of openRunningMaintenanceIds) supersededMaintenanceIds.add(id);
          openRunningMaintenanceIds = [];
        }
      }
      if (!isLastSegment) {
        for (const id of openRunningMaintenanceIds) supersededMaintenanceIds.add(id);
        openRunningMaintenanceIds = [];
      }

      // 2) Assistant message disposition within this segment (maintenance & turnEnd are transparent).
      let lastSubstantiveIdx = -1;
      for (let i = 0; i < seg.entries.length; i++) {
        if (isSubstantiveSegmentEntry(seg.entries[i]!)) lastSubstantiveIdx = i;
      }
      for (let i = 0; i < seg.entries.length; i++) {
        const entry = seg.entries[i]!;
        if (entry.kind !== "row" || entry.row.kind !== "item" || entry.row.item.kind !== "assistant_message") continue;
        const item = entry.row.item;
        if (!hasSubstantiveAssistantContent(item) || item.phase === "commentary") {
          assistantDisposition.set(item.id, "progress");
        } else if (item.phase === "final") {
          assistantDisposition.set(item.id, "delivered");
        } else if (i < lastSubstantiveIdx) {
          assistantDisposition.set(item.id, "progress");
        } else if (!isLastSegment || partialEnd) {
          assistantDisposition.set(item.id, "preserved");
        } else if (ended) {
          assistantDisposition.set(item.id, abnormal ? "preserved" : "delivered");
        } else {
          // Unphased tail message on a still-active turn stays visible outside while live without pretending the turn ended.
          assistantDisposition.set(item.id, "progress");
        }
      }

      if (isLastSegment && active) {
        lastSegmentActiveMaintenance = openRunningMaintenanceIds.length > 0;
        const lastSubstantive = lastSubstantiveIdx >= 0 ? seg.entries[lastSubstantiveIdx]! : null;
        const endedWithExplicitFinal =
          lastSubstantive !== null &&
          lastSubstantive.kind === "row" &&
          lastSubstantive.row.kind === "item" &&
          lastSubstantive.row.item.kind === "assistant_message" &&
          lastSubstantive.row.item.phase === "final" &&
          hasSubstantiveAssistantContent(lastSubstantive.row.item);
        const manualCompactFinished = !lastSegmentActiveMaintenance && isManualCompactSegment(seg, turn);
        lastSegmentTerminal = endedWithExplicitFinal || manualCompactFinished;
      }
    }

    if (active && turn) {
      const blockedOrStopping = turn.interruptRequestedAt !== null || blockingTurns.has(turnId);
      const expectation: ActiveTurnExpectation = blockedOrStopping
        ? "blocked_or_stopping"
        : lastSegmentTerminal
          ? "terminal"
          : "continue";
      activeTurns.set(turnId, {
        turnId,
        segmentKey: lastSegmentKey,
        expectation,
        hasActiveMaintenance: lastSegmentActiveMaintenance,
      });
    }
  }

  // 3) TurnEnd attachment targets (computed directly against `rows` so attachment never crosses tasks/tools/requests):
  //    - Immediately adjacent same-turn assistant_message always attaches (preserving existing abnormal & empty-reply contracts).
  //    - Across 1+ consecutive same-turn maintenance rows: attach ONLY when the turn completed normally (not undone),
  //      the preceding same-turn assistant_message is a `delivered` reply, and no hidden substantive activity sits after it.
  const turnEndTargetByTurn = new Map<string, string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind !== "turnEnd") continue;
    const turn = row.turn;
    const prev = i > 0 ? rows[i - 1] : undefined;
    if (prev?.kind === "item" && prev.item.kind === "assistant_message" && prev.item.turnId === turn.id) {
      turnEndTargetByTurn.set(turn.id, prev.item.id);
      continue;
    }
    if (isAbnormalTurnEnd(turn)) continue;
    let cursor = i - 1;
    let skippedMaintenance = 0;
    while (cursor >= 0) {
      const candidate = rows[cursor]!;
      if (isMaintenanceRow(candidate) && candidate.item.turnId === turn.id) {
        skippedMaintenance++;
        cursor--;
        continue;
      }
      break;
    }
    if (skippedMaintenance === 0 || cursor < 0) continue;
    const candidate = rows[cursor]!;
    if (
      candidate.kind === "item" &&
      candidate.item.kind === "assistant_message" &&
      candidate.item.turnId === turn.id &&
      assistantDisposition.get(candidate.item.id) === "delivered"
    ) {
      const turnHidden = hiddenByTurn.get(turn.id) ?? [];
      const hasHiddenAfter = turnHidden.some((h) => h.ordinal > candidate.item.ordinal);
      if (!hasHiddenAfter) {
        turnEndTargetByTurn.set(turn.id, candidate.item.id);
      }
    }
  }

  let latestActiveTurn: ActiveTurnSemantics | null = null;
  let latestOrdinal = Number.NEGATIVE_INFINITY;
  for (const activeSem of activeTurns.values()) {
    const turn = state.turns.get(activeSem.turnId);
    const ord = turn?.ordinal ?? Number.NEGATIVE_INFINITY;
    if (ord > latestOrdinal) {
      latestOrdinal = ord;
      latestActiveTurn = activeSem;
    }
  }

  return {
    assistantDisposition,
    turnEndTargetByTurn,
    supersededMaintenanceIds,
    activeTurns,
    latestActiveTurn,
  };
}
