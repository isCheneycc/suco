// Request episodes (Batch 2 + chronological delegation segmentation): aggregates a user request and its follow-up
// delegation wake-up turns into one logical timeline.
// - While working, progress messages separate adjacent work segments. Once settled, those segments and messages
//   fold back into one `EpisodeRow` per uninterrupted span between delegations.
// - Episodes with delegations segment strictly chronologically around delegation waves (`delegations` rows), so work
//   always appends downward without inserting above earlier steps and each work segment tracks only its own wall time
//   (never double-counting delegation duration).
// Pure (no NSH imports) so node:test can cover every path.
import { imageIdentityOf } from "@suco/protocol/client";
import type {
  ResourceRef,
  Item,
  RuntimeRequestRecord,
  Task,
  ToolCall,
  Turn,
  TurnChecklist,
} from "@suco/protocol/client";
import { isKnownBoundImage } from "./assets.ts";
import { episodeChecklistAnnotation, flatChecklistHeader } from "./composerDock.ts";
import { isPendingBlockingRequest, requestActiveSettledPlacement, requestLinkedTaskId } from "./requestSpecs.ts";
import {
  type ConversationRow,
  type ConversationState,
  type DelegationSource,
  type EpisodeDelegation,
  type EpisodeStep,
  hasSubstantiveAssistantContent,
  liveReasoningLabel,
  reasoningPreview,
  type ToolOutcome,
  toolRunning,
} from "./conversation.ts";
import {
  type LiveActivityInputStep,
  matchesPendingApprovalTool,
  mergeGenericCommandSteps,
  projectLiveEpisodeActivity,
} from "./liveActivity.ts";
import { isNativeAgentTool, type ToolLabelOptions } from "./toolDisplay.ts";
import { callStatus, groupTools, toolCallCounts, toolsOutcome, toolsSummary } from "./toolGroups.ts";
import {
  analyzeTurnSemantics,
  isAbnormalTurnEnd,
  isMaintenanceRow,
  isTurnActive,
  type TurnSemantics,
} from "./turnSemantics.ts";
import { tr, trPlural } from "./i18n.ts";

export { liveReasoningLabel, reasoningPreview };

type ItemRow = Extract<ConversationRow, { kind: "item" }>;
type ToolRow = ItemRow & { item: Extract<Item, { kind: "tool_call" }> };
export type AssistantMessageItem = Extract<Item, { kind: "assistant_message" }>;

/**
 * Optional UI-side callback returning image resources actually rendered as grouped images in a finalized
 * assistant message (e.g. via `deriveMarkdownImageGroups`). Called lazily only when a collapsed fold or
 * delegation wave still has candidate images overlapping the reply's bound image resources.
 */
export type DerivedEmbeddedImagesLookup = (item: AssistantMessageItem) => readonly ResourceRef[];

const ACTIVE_TASK_SET = new Set<Task["status"]>(["running", "pending_approval"]);
const SILENT_DELEGATION_TOOLS = new Set(["task_status", "capabilities"]);
const FOLLOWUP_TOOLS = new Set(["task_followup", "task_continue"]);

const EPISODE_BODY_MIN_HEIGHT = 180;
const EPISODE_BODY_MAX_HEIGHT = 400;
const EPISODE_BODY_WINDOW_RATIO = 0.4;
const EPISODE_BODY_FALLBACK_WINDOW_HEIGHT = 850;
export const EPISODE_LIVE_FOLLOW_WITHIN = 24;

/** Dynamic max height (pt) for an expanded episode work timeline (never CSS `min()`, which NSH does not support). */
export function episodeBodyMaxHeight(winHeight: number): number {
  const h = Number.isFinite(winHeight) && winHeight > 0 ? winHeight : EPISODE_BODY_FALLBACK_WINDOW_HEIGHT;
  return Math.max(
    EPISODE_BODY_MIN_HEIGHT,
    Math.min(EPISODE_BODY_MAX_HEIGHT, Math.round(h * EPISODE_BODY_WINDOW_RATIO)),
  );
}

export interface EpisodeFollowState {
  pinned: boolean;
  lastOffsetY: number;
}

/**
 * Updates live episode bottom-follow state from a scroll event.
 * Content growth alone (stationary or downward `offsetY`) never unpins; scrolling upward away from the bottom unpins,
 * and returning within `threshold` of the bottom re-pins.
 */
export function nextEpisodeFollowState(
  prev: EpisodeFollowState,
  offsetY: number,
  contentHeight: number,
  viewportHeight: number,
  threshold = EPISODE_LIVE_FOLLOW_WITHIN,
): EpisodeFollowState {
  const distance = contentHeight - viewportHeight - offsetY;
  if (distance <= threshold) return { pinned: true, lastOffsetY: offsetY };
  return { pinned: prev.pinned && offsetY >= prev.lastOffsetY, lastOffsetY: offsetY };
}

/** Formats a duration in ms cleanly without ever producing "60 秒" or "1 分 60 秒". */
export function formatDuration(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 10_000) return tr("conversation.durationSeconds", { seconds: (safe / 1000).toFixed(1) });
  return formatElapsed(safe);
}

/** Agent timers tick in whole seconds. Keep the seconds column stable across minute boundaries. */
export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return tr("conversation.durationSeconds", { seconds: totalSec });
  const m = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return tr("conversation.durationMinutesSeconds", { minutes: m, seconds: String(rem).padStart(2, "0") });
}

/** Formats settled episode duration as `用时 <时长>` without ever producing `60 秒` or `1 分 60 秒`. */
export function formatWorkedLabel(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 1_000) return tr("conversation.workedUnderSecond");
  const totalSec = Math.round(safe / 1_000);
  if (totalSec < 60) return trPlural("conversation.workedSeconds.one", "conversation.workedSeconds.other", totalSec);
  if (totalSec < 3_600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s === 0
      ? trPlural("conversation.workedMinutes.one", "conversation.workedMinutes.other", m)
      : tr("conversation.workedMinutesSeconds", { minutes: m, seconds: s });
  }
  const h = Math.floor(totalSec / 3_600);
  const m = Math.floor((totalSec % 3_600) / 60);
  return m === 0
    ? trPlural("conversation.workedHours.one", "conversation.workedHours.other", h)
    : tr("conversation.workedHoursMinutes", { hours: h, minutes: m });
}

interface TurnTimeBound {
  turnId: string;
  at: number;
}

interface RawEpisode {
  episodeId: string;
  waveId: string | null;
  partialStart: boolean;
  partialEnd: boolean;
  /** Whether this paginated partial episode may adopt active delegations whose launch row sits on an unloaded page. */
  canAdoptUnloadedTasks: boolean;
  startedByWake: boolean;
  wakeTaskId: string | null;
  /** For steered episodes sharing a turn: start wall-clock timing at the steered message's timestamp. */
  startOverride: TurnTimeBound | null;
  /** For episodes interrupted by a steer in the same turn: cap that turn's timing at the steer's timestamp. */
  endOverride: TurnTimeBound | null;
  turnIds: Set<string>;
  taskIds: Set<string>;
  followupTaskIds: Set<string>;
  seenWaveIds: Set<string>;
  body: ConversationRow[];
}

type Segment = { kind: "passthrough"; row: ConversationRow } | { kind: "episode"; ep: RawEpisode };

interface EpisodeContext {
  epIndex: number;
  state: ConversationState;
  tasks: readonly Task[];
  tasksById: ReadonlyMap<string, Task>;
  pending: readonly RuntimeRequestRecord[];
  lastOwner: ReadonlyMap<string, number>;
  taskTouchCount: ReadonlyMap<string, number>;
  /** Latest episode index containing each turnId (prevents pre-steer segments of a running turn from spinning). */
  lastTurnEpisode: ReadonlyMap<string, number>;
  /** Single assigned episode index for each unloaded `partialStart` active task (prevents duplicate `active:` rows). */
  partialTaskOwner: ReadonlyMap<string, number>;
  /** Shared per-turn semantic analysis (reply dispositions, maintenance supersession, active expectations). */
  semantics: TurnSemantics;
  /** Optional display label formatter hooks (e.g. model display names). */
  labelOptions?: ToolLabelOptions;
  /** Optional UI-side lookup of images promoted to inline image groups in a finalized assistant message. */
  derivedEmbeddedImages?: DerivedEmbeddedImagesLookup;
}

function rowTurnId(row: ConversationRow): string | null {
  switch (row.kind) {
    case "item":
      return row.item.turnId;
    case "live":
      return row.live.turnId;
    case "request":
      return row.request.turnId;
    case "turnEnd":
      return row.turn.id;
    case "activity":
      return row.turnId;
    case "tools":
      return row.rows[0]?.item.turnId ?? null;
    case "switch":
    case "guest":
      return row.turn.id;
    default:
      return null;
  }
}

interface FollowupCallMeta {
  taskId: string;
  generation: number | null;
  running: boolean;
}

/** Extracts target task id and optional completed generation from a non-failed `suco.task_followup` / `task_continue` item. */
function inspectFollowupItem(item: Item, tasksById?: ReadonlyMap<string, Task>): FollowupCallMeta | null {
  if (item.kind !== "tool_call") return null;
  if (item.tool.kind !== "mcp" || item.tool.server !== "suco" || !FOLLOWUP_TOOLS.has(item.tool.tool)) return null;
  const ok = item.status === "running" || (item.status === "completed" && !item.output?.startsWith("error:"));
  if (!ok) return null;

  let outputTaskId: string | null = null;
  let outputGeneration: number | null = null;
  if (item.status === "completed" && item.output) {
    try {
      const parsed: unknown = JSON.parse(item.output);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as { taskId?: unknown; generation?: unknown };
        if (typeof rec.taskId === "string" && rec.taskId.trim() !== "") outputTaskId = rec.taskId.trim();
        if (typeof rec.generation === "number" && Number.isInteger(rec.generation) && rec.generation > 0) {
          outputGeneration = rec.generation;
        }
      }
    } catch {
      // Ignore non-JSON output and fall back to input/preview inspection below.
    }
  }

  const input = item.tool.input;
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as { taskId?: unknown; truncated?: unknown; preview?: unknown };
    if (typeof rec.taskId === "string" && rec.taskId.trim() !== "") {
      return {
        taskId: rec.taskId.trim(),
        generation: outputGeneration,
        running: item.status === "running",
      };
    }
    // When Host `capInput` truncated a long follow-up message (>8 KiB), recover `taskId` from the authoritative
    // completed JSON output first, falling back to a known-task match in the truncated input preview while running.
    if (outputTaskId !== null) {
      return { taskId: outputTaskId, generation: outputGeneration, running: false };
    }
    if (rec.truncated === true && typeof rec.preview === "string") {
      const match = /"taskId"\s*:\s*"([^"\\]+)"/.exec(rec.preview);
      const candidate = match?.[1]?.trim() ?? "";
      if (candidate !== "" && (!tasksById || tasksById.has(candidate))) {
        return { taskId: candidate, generation: outputGeneration, running: item.status === "running" };
      }
    }
  } else if (outputTaskId !== null) {
    return { taskId: outputTaskId, generation: outputGeneration, running: false };
  }
  return null;
}

/** Extracts task ids targeted by non-failed `suco.task_followup` / `task_continue` calls in `row`. */
function followupTaskIdsOf(row: ConversationRow, tasksById?: ReadonlyMap<string, Task>): string[] {
  const out: string[] = [];
  const inspect = (item: Item) => {
    const meta = inspectFollowupItem(item, tasksById);
    if (meta) out.push(meta.taskId);
  };
  if (row.kind === "item") inspect(row.item);
  else if (row.kind === "tools") {
    for (const inner of row.rows) inspect(inner.item);
  }
  return out;
}

/** A call with attachments stays a tool row, but still supersedes earlier delegation rows. */
function collectFollowupGenerations(ep: RawEpisode, tasksById: ReadonlyMap<string, Task>) {
  const byTask = new Map<string, { maxCompletedGen: number; running: boolean; latestAsTool: boolean }>();
  const record = (item: Item) => {
    if (item.kind !== "tool_call") return;
    const meta = inspectFollowupItem(item, tasksById);
    if (!meta) return;
    const prev = byTask.get(meta.taskId);
    byTask.set(meta.taskId, {
      maxCompletedGen: Math.max(prev?.maxCompletedGen ?? 0, meta.generation ?? 0),
      running: meta.running || prev?.running === true,
      latestAsTool: !!item.resources?.length,
    });
  };
  for (const row of ep.body) {
    if (row.kind === "item") record(row.item);
    else if (row.kind === "tools") {
      for (const inner of row.rows) record(inner.item);
    }
  }
  return byTask;
}

function wakeBelongsToEpisode(ep: RawEpisode | null, taskId: string, tasksById: ReadonlyMap<string, Task>): boolean {
  if (!ep) return false;
  if (ep.taskIds.has(taskId)) return true;
  const task = tasksById.get(taskId);
  if (!task) return false;
  if (ep.waveId !== null) return task.waveId === ep.waveId;
  return ep.seenWaveIds.has(task.waveId);
}

function isSubstantiveWorkRow(row: ConversationRow): boolean {
  return row.kind !== "turnEnd" && !isMaintenanceRow(row);
}

function decorateMaintenanceRow(row: ConversationRow, semantics: TurnSemantics): ConversationRow {
  if (isMaintenanceRow(row) && row.item.status === "running" && semantics.supersededMaintenanceIds.has(row.item.id)) {
    return { ...row, compactionSuperseded: true };
  }
  return row;
}

type TailIndicator = { kind: "none" } | { kind: "working" } | { kind: "waiting"; count: number };

function resolveEpisodeTailIndicator(params: {
  ownedActiveExpectsContinue: boolean;
  frontierHeldByVisible: boolean;
  hasPending: boolean;
  runningTaskCount: number;
  pendingTaskCount: number;
  hasTrailingLive: boolean;
}): TailIndicator {
  // Active maintenance milestone or live Computer Use surface holds the frontier until it finishes.
  if (params.frontierHeldByVisible) {
    return { kind: "none" };
  }
  if (params.hasTrailingLive || params.hasPending) {
    return params.runningTaskCount > 0 ? { kind: "waiting", count: params.runningTaskCount } : { kind: "none" };
  }
  if (params.ownedActiveExpectsContinue) return { kind: "working" };
  if (params.runningTaskCount > 0) return { kind: "waiting", count: params.runningTaskCount };
  if (params.pendingTaskCount > 0) return { kind: "waiting", count: params.pendingTaskCount };
  return { kind: "none" };
}

function collectEpisodeTurns(ep: RawEpisode, state: ConversationState): Turn[] {
  const map = new Map<string, Turn>();
  const add = (turn: Turn | undefined) => {
    if (turn) map.set(turn.id, turn);
  };
  for (const id of ep.turnIds) add(state.turns.get(id));
  for (const row of ep.body) {
    if (row.kind === "item") {
      add(row.turn);
      add(row.end);
    } else if (row.kind === "turnEnd" || row.kind === "switch" || row.kind === "guest") {
      add(row.turn);
    } else if (row.kind === "tools") {
      for (const inner of row.rows) add(inner.turn);
    }
  }
  return [...map.values()].toSorted((a, b) => a.ordinal - b.ordinal);
}

function computeEpisodeDurationMs(ep: RawEpisode, turns: readonly Turn[]): number | undefined {
  if (ep.partialStart || ep.partialEnd) return undefined;
  if (turns.length === 0 || turns.some((t) => t.completedAt === null)) return undefined;
  let startAt = Number.POSITIVE_INFINITY;
  let endAt = Number.NEGATIVE_INFINITY;
  for (const t of turns) {
    const rawStart = t.startedAt ?? t.createdAt;
    const rawEnd = t.completedAt!;
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return undefined;
    const start =
      ep.startOverride !== null && ep.startOverride.turnId === t.id
        ? Math.max(rawStart, ep.startOverride.at)
        : rawStart;
    const end =
      ep.endOverride !== null && ep.endOverride.turnId === t.id ? Math.min(rawEnd, ep.endOverride.at) : rawEnd;
    if (start < startAt) startAt = start;
    if (end > endAt) endAt = end;
  }
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt)) return undefined;
  return Math.max(0, endAt - startAt);
}

interface WorkChunk {
  kind: "work";
  /** Opening work uses the episode id. Later segments are anchored to a delegation wave or progress message. */
  precedingAnchor: string | null;
  steps: EpisodeStep[];
  /** Chronological live-preview input mirroring `steps` plus `external_boundary` markers for `outsideAfter` resource tools. */
  activityTimeline: LiveActivityInputStep[];
  allCalls: ToolRow[];
  images: ResourceRef[];
  innerKeys: string[];
  outsideBefore: ConversationRow[];
  outsideAfter: ConversationRow[];
  hasStreamingCommentary: boolean;
  turnIds: Set<string>;
}

interface DelegationWaveEntry {
  key: string;
  task: Task;
  followups: number;
  sourceKind: "task" | "followup" | "active";
}

interface DelegationWave {
  kind: "wave";
  /** Thread-unique stable identity (independent of temporary `partialStart` `episodeId` for loaded waves). */
  stableId: string;
  sources: DelegationSource[];
  entries: DelegationWaveEntry[];
  /** Turns in which delegations/follow-ups in this wave were launched. */
  turnIds: Set<string>;
  /** Earliest launch timestamp in this wave (right boundary for preceding work chunk). */
  startBoundaryAt: number | null;
  /** Latest launch timestamp in this wave (left boundary for following work chunk). */
  endBoundaryAt: number | null;
  /** Settled `delegation_approval` records linked to tasks in this wave (never split the wave). */
  settledApprovals: RuntimeRequestRecord[];
}

// A standalone row owns its resources and keeps its position across live and collapsed episodes.
type TimelinePiece =
  | WorkChunk
  | DelegationWave
  | {
      kind: "visible";
      row: ConversationRow;
      stableId: string;
      turnIds: Set<string>;
      /** Delivered or preserved reply kept outside work folds (never splits mid-turn duration unless work follows). */
      isReply?: boolean;
    };

/**
 * Computes wall-clock duration for a single work segment in a delegation-segmented episode by summing each
 * contributing turn's active interval clipped at adjacent delegation wave boundaries. Never includes idle wait
 * gaps or delegation execution time, and returns `undefined` (falling back to `summarizeEpisode`) whenever a
 * required boundary cannot be cleanly determined or when an unclipped turn ends with PostTurn maintenance.
 */
function computeChunkDurationMs(
  ep: RawEpisode,
  pieces: readonly TimelinePiece[],
  chunkIdx: number,
  state: ConversationState,
  trailingMaintenanceTurnIds?: ReadonlySet<string>,
): number | undefined {
  const chunk = pieces[chunkIdx];
  if (ep.partialEnd || !chunk || chunk.kind !== "work" || chunk.turnIds.size === 0) return undefined;

  const prevPiece = chunkIdx > 0 ? pieces[chunkIdx - 1] : undefined;
  const nextPiece = chunkIdx + 1 < pieces.length ? pieces[chunkIdx + 1] : undefined;
  const prevWave = prevPiece?.kind === "wave" ? prevPiece : null;
  const nextWave = nextPiece?.kind === "wave" ? nextPiece : null;

  const turnsBefore = new Set<string>();
  for (let i = 0; i < chunkIdx; i++) {
    for (const tid of pieces[i]!.turnIds) turnsBefore.add(tid);
  }

  let earliestEpTurnId: string | null = null;
  if (ep.partialStart) {
    let minOrd = Number.POSITIVE_INFINITY;
    for (const tid of ep.turnIds) {
      const t = state.turns.get(tid);
      if (t && t.ordinal < minOrd) {
        minOrd = t.ordinal;
        earliestEpTurnId = t.id;
      }
    }
  }

  const intervals: Array<[number, number]> = [];
  for (const tid of chunk.turnIds) {
    const t = state.turns.get(tid);
    if (!t) return undefined;
    const rawStart = t.startedAt ?? t.createdAt;
    const rawEnd = t.completedAt;
    if (!Number.isFinite(rawStart) || (rawEnd !== null && !Number.isFinite(rawEnd))) return undefined;

    const tStart =
      ep.startOverride !== null && ep.startOverride.turnId === t.id
        ? Math.max(rawStart, ep.startOverride.at)
        : rawStart;
    const tEnd =
      rawEnd === null
        ? ep.endOverride !== null && ep.endOverride.turnId === t.id
          ? ep.endOverride.at
          : null
        : ep.endOverride !== null && ep.endOverride.turnId === t.id
          ? Math.min(rawEnd, ep.endOverride.at)
          : rawEnd;

    let start: number;
    if (turnsBefore.has(t.id)) {
      const bound = prevWave?.endBoundaryAt ?? null;
      if (bound === null || !Number.isFinite(bound) || bound < tStart || (tEnd !== null && bound > tEnd)) {
        return undefined;
      }
      start = bound;
    } else {
      if (ep.partialStart && (chunkIdx === 0 || t.id === earliestEpTurnId)) return undefined;
      start = tStart;
    }

    let hasWorkAfter = false;
    for (let i = chunkIdx + 1; i < pieces.length; i++) {
      const p = pieces[i]!;
      if (p.kind !== "wave" && !(p.kind === "visible" && p.isReply) && p.turnIds.has(t.id)) {
        hasWorkAfter = true;
        break;
      }
    }
    const launchedNextWave = nextWave !== null && nextWave.turnIds.has(t.id);

    let end: number;
    if (hasWorkAfter) {
      const bound = nextWave?.startBoundaryAt ?? null;
      if (bound === null || !Number.isFinite(bound) || bound < start || (tEnd !== null && bound > tEnd)) {
        return undefined;
      }
      end = bound;
    } else if (launchedNextWave) {
      const bound = nextWave.startBoundaryAt;
      if (bound !== null && Number.isFinite(bound) && bound >= start && (tEnd === null || bound <= tEnd)) {
        end = bound;
      } else if (!trailingMaintenanceTurnIds?.has(t.id) && tEnd !== null && tEnd >= start) {
        end = tEnd;
      } else {
        return undefined;
      }
    } else {
      if (trailingMaintenanceTurnIds?.has(t.id)) return undefined;
      if (tEnd === null || tEnd < start) return undefined;
      end = tEnd;
    }

    intervals.push([start, end]);
  }

  if (intervals.length === 0) return undefined;
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let totalMs = 0;
  let [curStart, curEnd] = intervals[0]!;
  for (let i = 1; i < intervals.length; i++) {
    const [s, e] = intervals[i]!;
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      totalMs += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  totalMs += curEnd - curStart;
  return Math.max(0, totalMs);
}

function makeDelegationEntryKey(
  taskId: string,
  sourceKind: DelegationWaveEntry["sourceKind"],
  itemKey: string,
): string {
  if (sourceKind === "task") return `task:${taskId}`;
  if (sourceKind === "active") return `active:${taskId}`;
  // Item ids are thread-unique, so follow-up entry keys never collide across waves or episodes (`M3`/`S1`).
  return `followup:${itemKey}`;
}

function pushWaveEntryImages(entry: DelegationWaveEntry, superseded: boolean, target: ResourceRef[]): void {
  if (superseded) return;
  for (const ref of entry.task.resources ?? []) {
    if (ref.mime.startsWith("image/")) target.push(ref);
  }
}

function makeWorkChunk(precedingAnchor: string | null): WorkChunk {
  return {
    kind: "work",
    precedingAnchor,
    steps: [],
    activityTimeline: [],
    allCalls: [],
    images: [],
    innerKeys: [],
    outsideBefore: [],
    outsideAfter: [],
    hasStreamingCommentary: false,
    turnIds: new Set(),
  };
}

function pushWorkStep(chunk: WorkChunk, step: EpisodeStep): void {
  chunk.steps.push(step);
  chunk.activityTimeline.push(step);
}

function isCleanDelegationApproval(record: RuntimeRequestRecord): boolean {
  return (
    record.status === "answered" &&
    record.answer?.kind === "approve" &&
    record.deliveryStatus !== "failed" &&
    record.deliveryStatus !== "uncertain"
  );
}

/**
 * Matches episode-level pending `tool_approval` requests ONCE across all live work chunks so a pending approval
 * for a pre-wave tool can never be reused to suppress an unrelated running tool in a post-wave chunk.
 */
function assignPendingApprovalsToChunks(
  pieces: readonly TimelinePiece[],
  liveChunkIndices: readonly number[],
  pendingApprovalTools: readonly ToolCall[],
): Map<number, ToolCall[]> {
  const assigned = new Map<number, ToolCall[]>();
  if (pendingApprovalTools.length === 0 || liveChunkIndices.length === 0) return assigned;

  const candidates: Array<{ chunkIdx: number; step: Extract<EpisodeStep, { kind: "tool" }> }> = [];
  for (const chunkIdx of liveChunkIndices) {
    const piece = pieces[chunkIdx];
    if (!piece || piece.kind !== "work") continue;
    for (const step of piece.steps) {
      if (step.kind !== "tool" || !toolRunning(step.item, step.approval)) continue;
      // Already explicitly approved -> genuinely executing, never consume a pending approval.
      if (step.approval?.status === "answered" && step.approval.answer?.kind === "approve") continue;
      candidates.push({ chunkIdx, step });
    }
  }
  if (candidates.length === 0) return assigned;

  const pushApproval = (chunkIdx: number, tool: ToolCall) => {
    const list = assigned.get(chunkIdx);
    if (list) list.push(tool);
    else assigned.set(chunkIdx, [tool]);
  };

  const matchedCandidateIdx = new Set<number>();
  const unmatchedApprovals: ToolCall[] = [];
  // Pass 1: exact structural match (mirrors `liveActivity.ts` exact pass, consuming each tool & approval once).
  for (const pendingTool of pendingApprovalTools) {
    const matchIdx = candidates.findIndex(
      (cand, idx) => !matchedCandidateIdx.has(idx) && matchesPendingApprovalTool(cand.step.item.tool, pendingTool),
    );
    if (matchIdx >= 0) {
      matchedCandidateIdx.add(matchIdx);
      pushApproval(candidates[matchIdx]!.chunkIdx, pendingTool);
    } else {
      unmatchedApprovals.push(pendingTool);
    }
  }

  // Pass 2: conservative same-kind fallback only when a single unapproved candidate tool exists across the episode.
  if (unmatchedApprovals.length > 0) {
    const remaining = candidates.filter(
      (cand, idx) => !matchedCandidateIdx.has(idx) && cand.step.approval === undefined,
    );
    if (remaining.length === 1) {
      const only = remaining[0]!;
      const fallback = unmatchedApprovals.find((pendingTool) => pendingTool.kind === only.step.item.tool.kind);
      if (fallback) pushApproval(only.chunkIdx, fallback);
    }
  }

  return assigned;
}

function aggregateOutcomes(calls: readonly ToolRow[]): ToolOutcome[] {
  return toolsOutcome(calls);
}

/**
 * Whether a completed `suco.task_status` call reported an abnormal (or truncated/unverifiable) task outcome, which
 * must stay visible in the expanded timeline instead of being silently merged.
 */
function taskStatusHasAbnormalResult(
  item: Extract<Item, { kind: "tool_call" }>,
  ep: RawEpisode,
  ctx: EpisodeContext,
): boolean {
  const output = item.output?.trim() ?? "";
  if (output !== "") {
    try {
      const parsed: unknown = JSON.parse(output);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as { status?: unknown; error?: unknown };
        if (typeof rec.error === "string" && rec.error.trim() !== "") return true;
        if (rec.error !== null && rec.error !== undefined && rec.error !== "") return true;
        if (typeof rec.status === "string" && rec.status !== "completed" && rec.status !== "running") return true;
        return false;
      }
    } catch {
      // Truncated (>2000 char) output keeps only the tail/head with `…`: cannot confirm clean status, preserve it.
      if (output.startsWith("…") || output.endsWith("…")) return true;
    }
  }
  const input = item.tool.kind === "mcp" ? item.tool.input : null;
  const taskId =
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as { taskId?: unknown }).taskId
      : null;
  if (typeof taskId === "string" && (ctx.lastOwner.get(taskId) === ctx.epIndex || ep.wakeTaskId === taskId)) {
    const task = ctx.tasksById.get(taskId);
    if (task && (task.error !== null || (task.status !== "completed" && task.status !== "running"))) return true;
  }
  return false;
}

/**
 * Cleanly completed `suco.task_status` / `suco.capabilities` calls are internal orchestration housekeeping when the
 * episode already has delegation context (`Task`, `task_followup`, or a wake-up header); hide them from both the flat
 * timeline and summary, while preserving any failed, declined, interrupted, error-output, abnormal/truncated
 * task_status output, or standalone calls.
 */
function isSilentDelegationNoise(
  row: ToolRow,
  hasDelegationContext: boolean,
  ep: RawEpisode,
  ctx: EpisodeContext,
): boolean {
  if (!hasDelegationContext) return false;
  const { item } = row;
  if (item.tool.kind !== "mcp" || item.tool.server !== "suco" || !SILENT_DELEGATION_TOOLS.has(item.tool.tool)) {
    return false;
  }
  if (item.resources?.length) return false;
  if (item.output?.startsWith("error:")) return false;
  if (callStatus(row) !== "completed" || !toolCallCounts(row)) return false;
  if (item.tool.tool === "task_status" && taskStatusHasAbnormalResult(item, ep, ctx)) return false;
  return true;
}

function summarizeEpisode(steps: readonly EpisodeStep[], runs: ConversationState["historyWorkRuns"]): string {
  const tools: ToolCall[] = [];
  let hasAnyTool = false;
  let omitted = 0;
  const collectTool = (step: Extract<EpisodeStep, { kind: "tool" }>) => {
    hasAnyTool = true;
    const run = runs?.find((entry) => entry.firstId === step.item.id);
    if (run) omitted += run.toolCount - 2;
    const row: ToolRow = {
      kind: "item",
      key: step.key,
      item: step.item,
      turn: undefined,
      liveOutput: step.liveOutput,
      approval: step.approval,
    };
    if (toolCallCounts(row)) tools.push(step.item.tool);
  };
  for (const step of steps) {
    if (step.kind === "tool") {
      collectTool(step);
    } else if (step.kind === "command_group") {
      for (const inner of step.items) collectTool(inner);
    }
  }
  const summary = toolsSummary(tools, omitted);
  if (summary !== "") return summary;
  if (hasAnyTool) return tr("tools.activity.tool");
  return tr("conversation.reasoningProcess");
}

function makeChecklistSnapshotRow(turn: Turn): Extract<ConversationRow, { kind: "checklistSnapshot" }> {
  const checklist = turn.checklist!;
  const header = flatChecklistHeader(checklist, turn.status);
  return {
    kind: "checklistSnapshot",
    key: `checklist:${turn.id}`,
    turnId: turn.id,
    summary: header.summary,
    failedLabel: header.failedLabel,
    checklist,
  };
}

function hasRowAbnormalEnd(row: ConversationRow): boolean {
  return (
    (row.kind === "turnEnd" && isAbnormalTurnEnd(row.turn)) ||
    (row.kind === "item" && row.end !== undefined && isAbnormalTurnEnd(row.end))
  );
}

function flushEpisode(ep: RawEpisode, ctx: EpisodeContext, out: ConversationRow[]): void {
  const { state, tasks, pending, epIndex, lastOwner, lastTurnEpisode, semantics } = ctx;
  const epTurns = collectEpisodeTurns(ep, state);
  // Checklists and live indicators belong to the actual end of a turn.
  const ownedTurns = ep.partialEnd ? [] : epTurns.filter((t) => lastTurnEpisode.get(t.id) === epIndex);
  const endedChecklistTurns = ownedTurns.filter(
    (t) => !isTurnActive(t) && t.checklist !== null && t.checklist.steps.length > 0,
  );
  const epTasks: Task[] = [];
  for (const [index, row] of ep.body.entries()) {
    if (row.kind === "task") epTasks.push(row.task);
    // A steer starts a new episode in the same turn. Only the latest owner can animate its activity.
    if (row.kind === "activity" && row.live && lastTurnEpisode.get(row.turnId) !== epIndex) {
      ep.body[index] = { ...row, live: false };
    }
  }

  const followups = collectFollowupGenerations(ep, ctx.tasksById);

  // Check full thread task state: handles active created/followed-up tasks AND paginated history where an active
  // delegation row sits on an unloaded older page (`ep.partialStart`, assigned to at most one partial episode).
  const activeEpisodeTasks = tasks.filter((t) => {
    if (t.requesterThreadId !== state.threadId || !ACTIVE_TASK_SET.has(t.status)) return false;
    const owner = lastOwner.get(t.id);
    if (owner !== undefined && owner !== epIndex) return false;
    // Active tasks with `generation > 1` always come from `task.followup`; an earlier non-partial episode that
    // never followed up this task (or only confirmed an older generation with no in-flight follow-up) must not
    // re-enter a live waiting state while a newer truncated follow-up call is briefly running (`M8`).
    if (!ep.partialStart && t.generation > 1) {
      const call = followups.get(t.id);
      if (!call || (!call.running && call.maxCompletedGen > 0 && call.maxCompletedGen < t.generation)) return false;
    }
    if (ep.taskIds.has(t.id)) return true;
    if (ep.waveId !== null && t.waveId === ep.waveId) return true;
    if (ep.seenWaveIds.has(t.waveId)) return true;
    if (ep.canAdoptUnloadedTasks && state.hasMore && state.oldestOrdinal !== null && t.ordinal < state.oldestOrdinal) {
      return ctx.partialTaskOwner.get(t.id) === epIndex;
    }
    return false;
  });
  const hasActiveTask = activeEpisodeTasks.length > 0;
  const runningTaskCount = activeEpisodeTasks.filter((t) => t.status === "running").length;
  const pendingTaskCount = activeEpisodeTasks.filter((t) => t.status === "pending_approval").length;

  const pendingInBody = ep.body
    .filter(
      (r): r is Extract<ConversationRow, { kind: "request" }> =>
        r.kind === "request" && isPendingBlockingRequest(r.request),
    )
    .map((r) => r.request);
  const pendingInThread = pending.filter((r) => {
    if (!isPendingBlockingRequest(r)) return false;
    if (r.turnId !== null && ep.turnIds.has(r.turnId) && lastTurnEpisode.get(r.turnId) === epIndex) return true;
    const linkedTaskId = requestLinkedTaskId(r.request);
    if (linkedTaskId !== null && ep.taskIds.has(linkedTaskId)) {
      return lastOwner.get(linkedTaskId) === epIndex;
    }
    return false;
  });
  const pendingApprovalTools: ToolCall[] = [];
  const seenPendingRequestIds = new Set<string>();
  for (const record of [...pendingInBody, ...pendingInThread]) {
    if (seenPendingRequestIds.has(record.id)) continue;
    seenPendingRequestIds.add(record.id);
    if (record.request.kind === "tool_approval") pendingApprovalTools.push(record.request.tool);
  }
  const hasPending = pendingInBody.length > 0 || pendingInThread.length > 0;
  const hasActiveTurn = epTurns.some(isTurnActive);
  const hasOwnedActiveTurn = ownedTurns.some(isTurnActive);
  const hasActivelyRunningTurn = ownedTurns.some((t) => isTurnActive(t) && t.interruptRequestedAt === null);
  const ownedActiveSemantics = ownedTurns
    .filter(isTurnActive)
    .map((t) => semantics.activeTurns.get(t.id))
    .filter((s): s is NonNullable<typeof s> => s !== undefined);
  const ownedActiveExpectsContinue = ownedActiveSemantics.some(
    (s) => s.expectation === "continue" && !s.hasActiveMaintenance,
  );
  const ownedHasActiveMaintenance = ownedActiveSemantics.some((s) => s.hasActiveMaintenance);
  // Never fold away an episode if ANY turn inside it failed or was interrupted (preserves original turn errors).
  const hasAbnormalTurn = epTurns.some((t) => t.status === "failed" || t.status === "interrupted");

  if (ep.body.length === 0) {
    if (!hasAbnormalTurn && !hasPending && (ownedActiveExpectsContinue || runningTaskCount > 0)) {
      const liveActivity = projectLiveEpisodeActivity([], {
        hasActivelyRunningTurn,
        allowIdleWorking: ownedActiveExpectsContinue,
        runningTaskCount,
        pendingTaskCount,
        hasStreamingReply: false,
        hasStreamingCommentary: false,
        hasPendingRequest: false,
        fallbackSummary: () => tr("conversation.working"),
        labelOptions: ctx.labelOptions,
      });
      if (activeEpisodeTasks.length > 0) {
        const stableId = `${ep.episodeId}:active:${activeEpisodeTasks[0]!.id}`;
        out.push({
          kind: "delegations",
          key: `delegations:${stableId}`,
          groupId: stableId,
          sources: [],
          delegations: activeEpisodeTasks.map((task) => ({
            key: `active:${task.id}`,
            task,
            followups: 0,
          })),
        });
        const segId = `after:${stableId}`;
        out.push({
          kind: "episode",
          key: `episode:${segId}`,
          episodeId: segId,
          live: true,
          spinning: liveActivity.spinning,
          summary: liveActivity.headline,
          liveActivity,
          outcomes: [],
          steps: [],
          images: [],
          innerKeys: [],
        });
      } else {
        out.push({
          kind: "episode",
          key: `episode:${ep.episodeId}`,
          episodeId: ep.episodeId,
          live: true,
          spinning: liveActivity.spinning,
          summary: liveActivity.headline,
          liveActivity,
          outcomes: [],
          steps: [],
          images: [],
          innerKeys: [],
        });
      }
    } else {
      for (const turn of endedChecklistTurns) out.push(makeChecklistSnapshotRow(turn));
    }
    return;
  }

  // Locate the final assistant reply at the tail, treating trailing `turnEnd` and maintenance rows as transparent.
  let tailIdx = ep.body.length - 1;
  while (tailIdx >= 0 && (ep.body[tailIdx]!.kind === "turnEnd" || isMaintenanceRow(ep.body[tailIdx]!))) tailIdx--;
  const tail = tailIdx >= 0 ? ep.body[tailIdx]! : null;
  const tailDisposition =
    tail && tail.kind === "item" && tail.item.kind === "assistant_message"
      ? semantics.assistantDisposition.get(tail.item.id)
      : undefined;
  const finalReplyIdx =
    tail &&
    tail.kind === "item" &&
    tail.item.kind === "assistant_message" &&
    (tailDisposition === "delivered" || ((ep.partialEnd || ep.endOverride !== null) && tailDisposition === "preserved"))
      ? tailIdx
      : -1;

  const hasLive = ep.body.some((r) => r.kind === "live");
  const hasRunningTool = ep.body.some(
    (r) => r.kind === "item" && r.item.kind === "tool_call" && toolRunning(r.item, r.approval),
  );
  const hasRunningCompaction = ep.body.some(
    (r) => isMaintenanceRow(r) && r.item.status === "running" && !semantics.supersededMaintenanceIds.has(r.item.id),
  );
  const isCompactionOnlyBody =
    ep.body.some(isMaintenanceRow) && ep.body.every((r) => r.kind === "turnEnd" || isMaintenanceRow(r));

  const tailAssistantIdx =
    tail &&
    tail.kind === "item" &&
    tail.item.kind === "assistant_message" &&
    (hasSubstantiveAssistantContent(tail.item) || (tail.end !== undefined && isAbnormalTurnEnd(tail.end)))
      ? tailIdx
      : -1;

  // A steered-out episode that contains delegations already had its turn cut off at `endOverride.at`; once its
  // own delegations/tools/live items finish, keep it cleanly segmented instead of transiently exploding into flat
  // legacy cards while the shared turn finishes the newer steered request (`M7`). Non-delegated steers stay unchanged.
  const hasDelegationsInEp = epTasks.length > 0 || ep.followupTaskIds.size > 0;
  const steeredDelegatedEnded =
    ep.endOverride !== null &&
    hasDelegationsInEp &&
    !hasOwnedActiveTurn &&
    !hasLive &&
    !hasRunningTool &&
    !hasRunningCompaction &&
    !hasPending &&
    !hasActiveTask &&
    !hasAbnormalTurn;

  const settled =
    finalReplyIdx >= 0 &&
    !hasLive &&
    !hasRunningTool &&
    !hasRunningCompaction &&
    !hasActiveTask &&
    !hasPending &&
    (!hasActiveTurn || steeredDelegatedEnded) &&
    !hasAbnormalTurn;

  const active =
    (hasOwnedActiveTurn || hasActiveTask || hasLive || hasRunningTool || hasRunningCompaction) && !hasAbnormalTurn;

  const endedIdle =
    (!hasActiveTurn || steeredDelegatedEnded) && !hasLive && !hasRunningTool && !hasRunningCompaction && !hasPending;
  const endedSplitIdx = tailAssistantIdx >= 0 ? tailAssistantIdx : tailIdx >= 0 ? tailIdx + 1 : 0;
  // Fold work steps of an ended abnormal (`interrupted`/`failed`) episode or a silent tool-only completed episode
  // into a bounded single-level `EpisodeRow` (instead of falling back to legacy `ToolGroup` + loose reasoning),
  // while keeping terminal replies, standalone compaction-only turns, commentary (when no trailing reply exists),
  // checklists, and `TurnEnd` visible outside the fold. Multi-turn episodes with an earlier failed/interrupted/undone
  // turn inside `workRows` stay flat so earlier errors are never hidden (`R1-1`).
  const hasAssistantInBody = ep.body.some(
    (r) => r.kind === "item" && r.item.kind === "assistant_message" && hasSubstantiveAssistantContent(r.item),
  );
  const foldedEnded =
    !settled &&
    !active &&
    endedIdle &&
    !isCompactionOnlyBody &&
    !ep.body.slice(0, endedSplitIdx).some(hasRowAbnormalEnd) &&
    (hasAbnormalTurn || steeredDelegatedEnded || (!hasActiveTask && tailAssistantIdx < 0 && !hasAssistantInBody));

  const isTaskSuperseded = (task: Task): boolean => {
    if (lastOwner.get(task.id) !== epIndex) return true;
    // Cancel advances the generation to invalidate a pending return, without launching another call.
    const generation = task.status === "cancelled" ? task.generation - 1 : task.generation;
    if (generation <= 1) return false;
    const call = followups.get(task.id);
    if (!call || call.latestAsTool) return true;
    // Legacy calls may lack a generation. A detached page cannot establish whether a newer call exists.
    if (call.maxCompletedGen === 0) return state.hasNewer === true;
    return !call.running && call.maxCompletedGen < generation;
  };

  // A delegation keeps its identity, follow-up count and outcome ownership whether or not the
  // surrounding work can fold. Use the actual wave (never a row index from a different timeline).
  const lastWaveForTask = new Map<string, DelegationWave>();
  const addDelegation = (
    previous: DelegationWave | undefined,
    task: Task,
    sourceKind: DelegationWaveEntry["sourceKind"],
    itemKey: string,
    sourceOrdinal: number | null,
  ): DelegationWave => {
    const key = makeDelegationEntryKey(task.id, sourceKind, itemKey);
    const wave: DelegationWave = previous ?? {
      kind: "wave",
      stableId: sourceKind === "active" ? `${ep.episodeId}:${key}` : key,
      sources: [],
      entries: [],
      turnIds: new Set(),
      startBoundaryAt: null,
      endBoundaryAt: null,
      settledApprovals: [],
    };
    if (sourceOrdinal !== null) wave.sources.push({ key, ordinal: sourceOrdinal });
    const existing = wave.entries.find((e) => e.task.id === task.id);
    if (!existing) {
      wave.entries.push({ key, task, followups: sourceKind === "followup" ? 1 : 0, sourceKind });
    } else if (sourceKind === "followup") {
      existing.followups += 1;
    } else if (sourceKind === "task" && existing.sourceKind === "active") {
      existing.key = key;
      existing.sourceKind = sourceKind;
    }
    lastWaveForTask.set(task.id, wave);
    return wave;
  };

  const isWaveEntrySuperseded = (wave: DelegationWave, entry: DelegationWaveEntry): boolean => {
    const owner = lastOwner.get(entry.task.id);
    return (
      lastWaveForTask.get(entry.task.id) !== wave ||
      (entry.sourceKind === "active" ? owner !== undefined && owner !== epIndex : isTaskSuperseded(entry.task))
    );
  };

  const pushWaveCandidateImages = (wave: DelegationWave, target: ResourceRef[]) => {
    for (const entry of wave.entries) {
      pushWaveEntryImages(entry, isWaveEntrySuperseded(wave, entry), target);
    }
  };

  const embedded = new Set<string>();
  const recordEmbedded = (row: ConversationRow) => {
    if (row.kind !== "item" || row.item.kind !== "assistant_message") return;
    const item = row.item;
    for (const [index, ref] of (item.resources ?? []).entries()) {
      if (item.embeddedAssets?.includes(index)) embedded.add(imageIdentityOf(ref));
    }
  };
  const recordDerivedEmbedded = (replyRows: readonly ConversationRow[], candidates: readonly ResourceRef[]) => {
    const lookup = ctx.derivedEmbeddedImages;
    if (!lookup || candidates.length === 0) return;
    const unresolved = new Set<string>();
    for (const ref of candidates) {
      const key = imageIdentityOf(ref);
      if (!embedded.has(key)) unresolved.add(key);
    }
    if (unresolved.size === 0) return;
    for (const row of replyRows) {
      if (unresolved.size === 0) break;
      if (row.kind !== "item" || row.item.kind !== "assistant_message") continue;
      const item = row.item;
      if (item.text === "" || !item.resources?.length) continue;
      let overlaps = false;
      for (const ref of item.resources) {
        if (isKnownBoundImage(ref) && unresolved.has(imageIdentityOf(ref))) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) continue;
      for (const ref of lookup(item)) {
        const key = imageIdentityOf(ref);
        embedded.add(key);
        unresolved.delete(key);
      }
    }
  };
  // Collapsed-surface deduplication: prevents repeating identical thumbnails across collapsed work folds,
  // delegation waves, and embedded final-reply images while leaving expanded `ToolCallRow` attachments intact.
  const dedupImages = (refs: readonly ResourceRef[]): ResourceRef[] =>
    refs.filter((ref) => {
      const key = imageIdentityOf(ref);
      if (embedded.has(key)) return false;
      embedded.add(key);
      return true;
    });

  const emitWave = (wave: DelegationWave, includeImages: boolean, approvals: readonly RuntimeRequestRecord[] = []) => {
    const waveImagesRaw: ResourceRef[] = [];
    const delegations: EpisodeDelegation[] = wave.entries.map((entry) => {
      const superseded = isWaveEntrySuperseded(wave, entry);
      if (includeImages) pushWaveEntryImages(entry, superseded, waveImagesRaw);
      return {
        key: entry.key,
        task: entry.task,
        ...(superseded ? { superseded: true } : {}),
        followups: entry.followups,
      };
    });
    const waveImages = dedupImages(waveImagesRaw);
    out.push({
      kind: "delegations",
      key: `delegations:${wave.stableId}`,
      groupId: wave.stableId,
      sources: wave.sources,
      delegations,
      ...(waveImages.length > 0 ? { images: waveImages } : {}),
      ...(approvals.length > 0 ? { approvals } : {}),
    });
  };

  const resolveFollowupTask = (row: ItemRow): Task | null => {
    if (row.item.kind !== "tool_call" || row.item.resources?.length) return null;
    const meta = inspectFollowupItem(row.item, ctx.tasksById);
    if (!meta) return null;
    return ctx.tasksById.get(meta.taskId) ?? null;
  };

  const emitFlatFallback = () => {
    // Fallback-protected (earlier abnormal turn / commentary-only / pending on ended turn / delegation-only /
    // pagination-truncated tail): keep work rows flat while projecting every raw `task` and resolved `task_followup`
    // (including those batched inside `tools` rows) into chronological `delegations` waves and marking earlier
    // occurrences of the same task `superseded` (`M6`).
    const flat: (ConversationRow | DelegationWave)[] = [];
    const includeImages = endedIdle && !hasActiveTask && hasDelegationsInEp;
    const snapshotByTurn = new Map(endedChecklistTurns.map((t) => [t.id, t]));
    const emittedSnapshots = new Set<string>();
    const lastNonEndIndexByTurn = new Map<string, number>();
    const hasTurnEndRow = new Set<string>();
    for (const [i, row] of ep.body.entries()) {
      if (row.kind === "turnEnd") {
        hasTurnEndRow.add(row.turn.id);
        continue;
      }
      const tid = rowTurnId(row);
      if (tid && snapshotByTurn.has(tid)) lastNonEndIndexByTurn.set(tid, i);
      if (!includeImages) continue;
      recordEmbedded(row);
      // Tools with attachments remain separate in flat history.
      if (row.kind === "item" && row.item.kind === "tool_call") {
        for (const ref of row.item.resources ?? []) {
          if (ref.mime.startsWith("image/")) embedded.add(imageIdentityOf(ref));
        }
      }
    }
    const emitSnapshot = (turnId: string) => {
      if (emittedSnapshots.has(turnId)) return;
      const turn = snapshotByTurn.get(turnId);
      if (!turn) return;
      emittedSnapshots.add(turnId);
      flat.push(makeChecklistSnapshotRow(turn));
    };

    let turnStart = 0;
    const appendFlatDelegation = (task: Task, sourceKind: "task" | "followup", key: string, ordinal: number) => {
      const last = flat.length > turnStart ? flat.at(-1) : undefined;
      const wave = addDelegation(last?.kind === "wave" ? last : undefined, task, sourceKind, key, ordinal);
      if (wave !== last) flat.push(wave);
    };

    for (let i = 0; i < ep.body.length; i++) {
      const row = ep.body[i]!;
      if (isMaintenanceRow(row)) {
        flat.push(decorateMaintenanceRow(row, semantics));
        const tid = row.item.turnId;
        if (!hasTurnEndRow.has(tid) && lastNonEndIndexByTurn.get(tid) === i) emitSnapshot(tid);
        continue;
      }
      if (row.kind === "item" && row.item.kind === "assistant_message") {
        const disp = semantics.assistantDisposition.get(row.item.id) ?? "progress";
        const isCommentary = disp === "progress";
        if (isCommentary) {
          const keepEnd = row.end !== undefined && isAbnormalTurnEnd(row.end);
          flat.push({
            ...row,
            commentary: true,
            ...(keepEnd ? {} : { end: undefined }),
          });
          const tid = row.item.turnId;
          if (!hasTurnEndRow.has(tid) && lastNonEndIndexByTurn.get(tid) === i) emitSnapshot(tid);
          continue;
        }
      }
      if (row.kind === "turnEnd") {
        emitSnapshot(row.turn.id);
        // A suppressed turn end still separates delegations from different turns.
        turnStart = flat.length;
        const abnormal = isAbnormalTurnEnd(row.turn);
        // Suppress benign intermediate turnEnd rows while delegations or subsequent turns are still active.
        if (!abnormal && (hasActiveTask || hasActiveTurn || ep.body.slice(i + 1).some(isSubstantiveWorkRow))) continue;
      }
      if (row.kind === "task") {
        appendFlatDelegation(row.task, "task", row.key, row.task.ordinal);
        continue;
      }
      if (row.kind === "item") {
        const task = resolveFollowupTask(row);
        if (task) {
          appendFlatDelegation(task, "followup", row.key, row.item.ordinal);
          const tid = rowTurnId(row);
          if (tid && !hasTurnEndRow.has(tid) && lastNonEndIndexByTurn.get(tid) === i) emitSnapshot(tid);
          continue;
        }
      }
      if (row.kind === "tools") {
        const hasFollowupInTools = row.rows.some((inner) => resolveFollowupTask(inner) !== null);
        if (hasFollowupInTools) {
          let pendingSlice: ItemRow[] = [];
          const flushSlice = () => {
            if (pendingSlice.length === 0) return;
            flat.push(...groupTools(pendingSlice));
            pendingSlice = [];
          };
          for (const inner of row.rows) {
            const task = resolveFollowupTask(inner);
            if (task) {
              flushSlice();
              appendFlatDelegation(task, "followup", inner.key, inner.item.ordinal);
            } else {
              pendingSlice.push(inner);
            }
          }
          flushSlice();
          const tid = rowTurnId(row);
          if (tid && !hasTurnEndRow.has(tid) && lastNonEndIndexByTurn.get(tid) === i) emitSnapshot(tid);
          continue;
        }
      }
      flat.push(row);
      const tid = rowTurnId(row);
      if (tid && row.kind !== "turnEnd" && !hasTurnEndRow.has(tid) && lastNonEndIndexByTurn.get(tid) === i) {
        emitSnapshot(tid);
      }
    }
    for (const turn of endedChecklistTurns) emitSnapshot(turn.id);

    if (includeImages && ctx.derivedEmbeddedImages) {
      const waveCandidates: ResourceRef[] = [];
      for (const row of flat) {
        if (row.kind === "wave") pushWaveCandidateImages(row, waveCandidates);
      }
      recordDerivedEmbedded(ep.body, waveCandidates);
    }

    for (const row of flat) {
      if (row.kind === "wave") emitWave(row, includeImages);
      else out.push(row);
    }
  };

  if (!settled && !active && !foldedEnded) {
    emitFlatFallback();
    return;
  }

  // Determine the trailing visible reply / terminal turnEnd (outside the episode fold):
  // - Settled: the recorded final reply (finalReplyIdx) + trailing rows.
  // - Folded ended (interrupted/failed/silent tool-only): trailing reply (if any) + trailing turnEnd rows.
  // - Active: a streaming non-commentary assistant_message at the tail, a recorded `phase: "final"` reply at the tail,
  //   or a recorded non-commentary reply at the tail when no tools/tasks/live items are still running.
  let splitIdx = -1;
  if (settled) {
    splitIdx = finalReplyIdx;
  } else if (foldedEnded) {
    splitIdx = endedSplitIdx;
  } else if (tail) {
    if (tail.kind === "live" && tail.live.kind === "assistant_message" && tail.live.phase !== "commentary") {
      splitIdx = tailIdx;
    } else if (
      tailIdx === finalReplyIdx &&
      tail.kind === "item" &&
      tail.item.kind === "assistant_message" &&
      (tail.item.phase === "final" || (!hasActiveTask && !hasRunningTool && !hasLive))
    ) {
      splitIdx = tailIdx;
    }
  }

  const collapsed = settled || foldedEnded;
  const workRows = splitIdx >= 0 ? ep.body.slice(0, splitIdx) : ep.body;
  const trailingRows = splitIdx >= 0 ? ep.body.slice(splitIdx) : [];

  const hasDelegationContext = epTasks.length > 0 || ep.startedByWake || ep.followupTaskIds.size > 0 || hasActiveTask;

  // Work chunks can be separated by a delegation wave or start with a visible progress message.
  const pieces: TimelinePiece[] = [];
  // Track silent/skipped turns (`wake`, clean `task_status`/`capabilities`) so existing work chunks account for
  // their duration and checklists stay anchored to their chronological wave slot without creating empty fold bars (`M4`).
  const pendingSilentTurns = new Set<string>();
  const turnLastPieceIdx = new Map<string, number>();

  const noteTurnPiece = (turnId: string | null) => {
    if (turnId !== null) turnLastPieceIdx.set(turnId, pieces.length - 1);
  };

  const turnHasPiece = (turnId: string): boolean => pieces.some((p) => p.turnIds.has(turnId));

  const recordSilentTurn = (turnId: string | null) => {
    if (turnId === null) return;
    noteTurnPiece(turnId);
    const last = pieces.at(-1);
    // A turn that already owns an earlier piece (work, wave, visible reply/activity) must not re-enter
    // `pendingSilentTurns` or attach onto a later turn's work chunk after a boundary (`M1`).
    if (last?.kind === "work") {
      if (last.turnIds.has(turnId) || !turnHasPiece(turnId)) last.turnIds.add(turnId);
    } else if (!turnHasPiece(turnId)) {
      pendingSilentTurns.add(turnId);
    }
  };

  const ensureWorkChunk = (progressKey?: string): WorkChunk => {
    const last = pieces.at(-1);
    // Only split visible progress after actual work. Consecutive messages need no empty activity rows,
    // and rebuilding a settled episode must restore the original single chronological fold.
    let anchor = last && last.kind !== "work" ? last.stableId : null;
    if (last?.kind === "work") {
      if (collapsed || progressKey === undefined || (!last.steps.length && !last.outsideAfter.length)) return last;
      anchor = `message:${progressKey}`;
    }
    const chunk = makeWorkChunk(anchor);
    for (const tid of pendingSilentTurns) chunk.turnIds.add(tid);
    pendingSilentTurns.clear();
    pieces.push(chunk);
    return chunk;
  };

  const recordWaveEntry = (
    task: Task,
    sourceKind: DelegationWaveEntry["sourceKind"],
    itemKey: string,
    sourceOrdinal: number | null,
    launchTurnId: string | null,
    boundaryAt: number | null,
  ) => {
    pendingSilentTurns.clear();
    const last = pieces.at(-1);
    const wave = addDelegation(last?.kind === "wave" ? last : undefined, task, sourceKind, itemKey, sourceOrdinal);
    if (wave !== last) pieces.push(wave);
    if (launchTurnId !== null) wave.turnIds.add(launchTurnId);
    if (boundaryAt !== null && Number.isFinite(boundaryAt)) {
      wave.startBoundaryAt = wave.startBoundaryAt === null ? boundaryAt : Math.min(wave.startBoundaryAt, boundaryAt);
      wave.endBoundaryAt = wave.endBoundaryAt === null ? boundaryAt : Math.max(wave.endBoundaryAt, boundaryAt);
    }
    noteTurnPiece(launchTurnId);
  };

  // For paginated partial episodes whose active delegations live on an unloaded older page, place those
  // fallback active rows chronologically BEFORE the loaded work rows (without adding `task:` keys so
  // `locateTask` still loads older pages).
  if (!settled && activeEpisodeTasks.length > 0) {
    const seenInWorkRows = new Set<string>();
    for (const row of workRows) {
      if (row.kind === "task") seenInWorkRows.add(row.task.id);
      else {
        for (const fid of followupTaskIdsOf(row, ctx.tasksById)) seenInWorkRows.add(fid);
      }
    }
    for (const task of activeEpisodeTasks) {
      if (seenInWorkRows.has(task.id)) continue;
      recordWaveEntry(task, "active", task.id, null, null, null);
    }
  }

  let currentTurnId: string | null = epTurns[0]?.id ?? null;
  const noteTurn = (turnId: string | null) => {
    if (turnId !== null) currentTurnId = turnId;
  };

  const handleToolRow = (toolRow: ToolRow) => {
    noteTurn(toolRow.item.turnId);
    // Non-failed `task_followup` / `task_continue` targeting a known task acts as a chronological delegation wave
    // milestone rather than a redundant nested tool step (failed/unknown/resource-bearing calls stay visible as tools).
    const task = resolveFollowupTask(toolRow);
    if (task) {
      recordWaveEntry(task, "followup", toolRow.key, toolRow.item.ordinal, toolRow.item.turnId, toolRow.item.createdAt);
      return;
    }
    if (isSilentDelegationNoise(toolRow, hasDelegationContext, ep, ctx)) {
      recordSilentTurn(toolRow.item.turnId);
      return;
    }
    const chunk = ensureWorkChunk();
    chunk.turnIds.add(toolRow.item.turnId);
    noteTurnPiece(toolRow.item.turnId);
    // While live, completed tools with screenshots stay directly visible outside the single-line activity bar.
    if (!collapsed && !toolRunning(toolRow.item, toolRow.approval) && toolRow.item.resources?.length) {
      chunk.outsideAfter.push(toolRow);
      chunk.activityTimeline.push({ kind: "external_boundary", key: toolRow.key });
      return;
    }
    chunk.allCalls.push(toolRow);
    if (collapsed && toolRow.item.resources?.length) chunk.images.push(...toolRow.item.resources);
    pushWorkStep(chunk, {
      kind: "tool",
      key: toolRow.key,
      item: toolRow.item,
      liveOutput: toolRow.liveOutput,
      approval: toolRow.approval,
      ...(isNativeAgentTool(toolRow.item.tool) ? { nativeAgent: true } : {}),
    });
    chunk.innerKeys.push(toolRow.key);
  };

  for (const row of workRows) {
    if (row.kind === "activity" || (row.kind === "item" && row.standalone)) {
      const tid = row.kind === "activity" ? row.turnId : row.item.turnId;
      noteTurn(tid);
      pendingSilentTurns.clear();
      pieces.push({ kind: "visible", row, stableId: "visible:" + row.key, turnIds: new Set([tid]) });
      noteTurnPiece(tid);
      continue;
    }
    switch (row.kind) {
      case "turnEnd":
        noteTurn(row.turn.id);
        pendingSilentTurns.delete(row.turn.id);
        if (isAbnormalTurnEnd(row.turn)) {
          pendingSilentTurns.clear();
          pieces.push({
            kind: "visible",
            row,
            stableId: "visible:" + row.key,
            turnIds: new Set([row.turn.id]),
          });
        }
        noteTurnPiece(row.turn.id);
        // Benign intermediate turnEnds are superseded by the episode's live indicator or final reply TurnEnd.
        continue;
      case "live": {
        noteTurn(row.live.turnId);
        const chunk = ensureWorkChunk(row.live.kind === "assistant_message" ? row.key : undefined);
        chunk.turnIds.add(row.live.turnId);
        noteTurnPiece(row.live.turnId);
        if (row.live.kind === "reasoning") {
          pushWorkStep(chunk, { kind: "live_reasoning", key: row.key, live: row.live });
          chunk.innerKeys.push(row.key);
        } else if (row.live.kind === "assistant_message") {
          // While working, process commentary streams visibly above the live activity line; folds once settled.
          chunk.outsideBefore.push(row);
          chunk.hasStreamingCommentary = true;
        }
        continue;
      }
      case "item": {
        const item = row.item;
        noteTurn(item.turnId);
        if (item.kind === "user_message" && item.origin === "system" && item.taskId !== null) {
          // Wake-up for a task already displayed or followed up inside this episode is superseded by that wave.
          if (ep.taskIds.has(item.taskId)) {
            recordSilentTurn(item.turnId);
            continue;
          }
          const chunk = ensureWorkChunk();
          chunk.turnIds.add(item.turnId);
          noteTurnPiece(item.turnId);
          pushWorkStep(chunk, { kind: "wake", key: row.key, item });
          chunk.innerKeys.push(row.key);
          continue;
        }
        if (item.kind === "assistant_message") {
          const disp = semantics.assistantDisposition.get(item.id) ?? "progress";
          if (disp === "delivered" || disp === "preserved") {
            pendingSilentTurns.clear();
            pieces.push({
              kind: "visible",
              row,
              stableId: "visible:" + row.key,
              turnIds: new Set([item.turnId]),
              isReply: true,
            });
            noteTurnPiece(item.turnId);
            continue;
          }
          const chunk = ensureWorkChunk(row.key);
          chunk.turnIds.add(item.turnId);
          noteTurnPiece(item.turnId);
          if (settled || (foldedEnded && tailAssistantIdx >= 0)) {
            pushWorkStep(chunk, { kind: "commentary", key: row.key, item });
            chunk.innerKeys.push(row.key);
            if (row.end && isAbnormalTurnEnd(row.end)) {
              pendingSilentTurns.clear();
              pieces.push({
                kind: "visible",
                row: { kind: "turnEnd", key: `end:${row.end.id}`, turn: row.end },
                stableId: `visible:end:${row.end.id}`,
                turnIds: new Set([row.end.id]),
              });
              noteTurnPiece(row.end.id);
            }
          } else {
            // While working, or when an abnormal turn stopped without a trailing reply, keep recorded commentary
            // visible above its work section so text the user may have stopped on never disappears into the fold,
            // preserving any inline abnormal/undone TurnEnd notice.
            chunk.outsideBefore.push({
              ...row,
              commentary: true,
              end: row.end && isAbnormalTurnEnd(row.end) ? row.end : undefined,
            });
          }
          continue;
        }
        if (item.kind === "reasoning") {
          const chunk = ensureWorkChunk();
          chunk.turnIds.add(item.turnId);
          noteTurnPiece(item.turnId);
          pushWorkStep(chunk, { kind: "reasoning", key: row.key, item });
          chunk.innerKeys.push(row.key);
          continue;
        }
        if (item.kind === "tool_call") {
          handleToolRow(row as ToolRow);
          continue;
        }
        if (isMaintenanceRow(row)) {
          pendingSilentTurns.clear();
          pieces.push({
            kind: "visible",
            row: decorateMaintenanceRow(row, semantics),
            stableId: "visible:" + row.key,
            turnIds: new Set([item.turnId]),
          });
          noteTurnPiece(item.turnId);
          continue;
        }
        continue;
      }
      case "tools": {
        // Flatten any tool batch into direct single-level steps (splitting at follow-up waves if interleaved).
        for (const inner of row.rows) {
          if (inner.item.kind === "reasoning") {
            noteTurn(inner.item.turnId);
            const chunk = ensureWorkChunk();
            chunk.turnIds.add(inner.item.turnId);
            noteTurnPiece(inner.item.turnId);
            pushWorkStep(chunk, { kind: "reasoning", key: inner.key, item: inner.item });
            chunk.innerKeys.push(inner.key);
          } else if (inner.item.kind === "tool_call") {
            handleToolRow(inner as ToolRow);
          }
        }
        continue;
      }
      case "task": {
        recordWaveEntry(row.task, "task", row.key, row.task.ordinal, currentTurnId, row.task.createdAt);
        continue;
      }
      case "request": {
        noteTurn(row.request.turnId);
        // Settled `delegation_approval` linked to a task in this episode's delegation waves attaches to its wave
        // instead of creating a new WorkChunk, so approving one task in a parallel wave never splits the wave or
        // shifts subsequent work segment keys (`M1`).
        const linkedTaskId = row.request.status !== "pending" ? requestLinkedTaskId(row.request.request) : null;
        if (linkedTaskId !== null) {
          let targetWave: DelegationWave | null = null;
          for (let w = pieces.length - 1; w >= 0; w--) {
            const p = pieces[w]!;
            if (p.kind === "wave" && p.entries.some((e) => e.task.id === linkedTaskId)) {
              targetWave = p;
              break;
            }
          }
          if (targetWave) {
            targetWave.settledApprovals.push(row.request);
            continue;
          }
        }
        const chunk = ensureWorkChunk();
        if (row.request.turnId !== null) chunk.turnIds.add(row.request.turnId);
        noteTurnPiece(row.request.turnId);
        // Pending user requests (approvals, plan confirmation, elicitation, non-blocking input) stay outside below.
        if (!settled && row.request.status === "pending") {
          chunk.outsideAfter.push(row);
          continue;
        }
        // Settled `user_input` stays visible ABOVE the active work section for immediate confirmation, then folds.
        if (!collapsed && requestActiveSettledPlacement(row.request) === "visible_outside") {
          chunk.outsideBefore.push(row);
          continue;
        }
        pushWorkStep(chunk, { kind: "request", key: row.key, request: row.request });
        chunk.innerKeys.push(row.key);
        continue;
      }
      case "switch": {
        noteTurn(row.turn.id);
        const chunk = ensureWorkChunk();
        chunk.turnIds.add(row.turn.id);
        noteTurnPiece(row.turn.id);
        pushWorkStep(chunk, {
          kind: "switch",
          key: row.key,
          turn: row.turn,
          from: row.from,
          otherConversation: row.otherConversation,
        });
        chunk.innerKeys.push(row.key);
        continue;
      }
      default:
        continue;
    }
  }

  const trailingMaintenanceTurnIds = new Set<string>();
  const seenReplyTurnIds = new Set<string>();
  for (const piece of pieces) {
    if (piece.kind !== "visible") continue;
    if (piece.isReply) {
      for (const tid of piece.turnIds) seenReplyTurnIds.add(tid);
    } else if (isMaintenanceRow(piece.row) && seenReplyTurnIds.has(piece.row.item.turnId)) {
      trailingMaintenanceTurnIds.add(piece.row.item.turnId);
    }
  }
  for (const row of trailingRows) {
    if (isMaintenanceRow(row)) trailingMaintenanceTurnIds.add(row.item.turnId);
  }

  // Record trailing turn positions (e.g. final reply in a silent wake turn) so existing trailing work chunks
  // include that turn's active time and checklists stay in their chronological post-wave slot (`M4`).
  for (const row of trailingRows) {
    const tid = rowTurnId(row);
    if (tid === null) continue;
    noteTurnPiece(tid);
    const lastPiece = pieces.at(-1);
    if (lastPiece?.kind === "work" && ep.turnIds.has(tid)) {
      lastPiece.turnIds.add(tid);
    }
  }

  const hasTrailingReply = trailingRows.some(
    (r) => r.kind === "live" || (r.kind === "item" && r.item.kind === "assistant_message"),
  );
  const hasTrailingLive = trailingRows.some((r) => r.kind === "live");
  const hasTrailingActiveMaintenance = trailingRows.some(
    (r) => isMaintenanceRow(r) && r.item.status === "running" && !semantics.supersededMaintenanceIds.has(r.item.id),
  );
  const lastPieceBeforeTail = pieces.at(-1);
  const lastPieceHoldsLiveFrontier =
    lastPieceBeforeTail?.kind === "visible" &&
    ((lastPieceBeforeTail.row.kind === "activity" && lastPieceBeforeTail.row.live) ||
      (isMaintenanceRow(lastPieceBeforeTail.row) &&
        lastPieceBeforeTail.row.item.status === "running" &&
        lastPieceBeforeTail.row.compactionSuperseded !== true));
  const frontierHeldByVisible = ownedHasActiveMaintenance || hasTrailingActiveMaintenance || lastPieceHoldsLiveFrontier;
  const tailIndicator = resolveEpisodeTailIndicator({
    ownedActiveExpectsContinue,
    frontierHeldByVisible,
    hasPending,
    runningTaskCount,
    pendingTaskCount,
    hasTrailingLive,
  });

  // Fast path for one work span, including settled episodes without delegations or mid-episode visible milestones.
  if (pieces.length === 0 || (pieces.length === 1 && pieces[0]?.kind === "work")) {
    const single = pieces[0]?.kind === "work" ? pieces[0] : makeWorkChunk(null);
    const outcomes = aggregateOutcomes(single.allCalls);
    const hasTrailingMaintenance = trailingMaintenanceTurnIds.size > 0;

    if (collapsed) {
      if (foldedEnded && single.steps.length === 0) {
        emitFlatFallback();
        return;
      }

      // An interrupted turn can leave its last commentary visible above the fold.
      const replyRows = single.outsideBefore.length ? single.outsideBefore.concat(trailingRows) : trailingRows;
      for (const row of replyRows) recordEmbedded(row);
      recordDerivedEmbedded(replyRows, single.images);
      const remaining = dedupImages(single.images);

      if (foldedEnded) {
        for (const row of single.outsideBefore) out.push(row);
        const mergedSteps = mergeGenericCommandSteps(single.steps);
        const durationMs = hasTrailingMaintenance ? undefined : computeEpisodeDurationMs(ep, epTurns);
        const summary =
          durationMs !== undefined
            ? formatWorkedLabel(durationMs)
            : mergedSteps.length > 0
              ? summarizeEpisode(mergedSteps, state.historyWorkRuns)
              : "";
        out.push({
          kind: "episode",
          key: `episode:${ep.episodeId}`,
          episodeId: ep.episodeId,
          live: false,
          spinning: false,
          summary,
          outcomes,
          steps: mergedSteps,
          images: remaining,
          innerKeys: single.innerKeys,
        });
        for (const row of single.outsideAfter) out.push(row);
        for (const turn of endedChecklistTurns) out.push(makeChecklistSnapshotRow(turn));
        for (const row of trailingRows) {
          if (row.kind === "turnEnd" && !isAbnormalTurnEnd(row.turn) && hasActiveTask) continue;
          if (row.kind === "item" && row.item.kind === "assistant_message" && row.item.phase === "commentary") {
            out.push({ ...row, commentary: true });
            continue;
          }
          out.push(decorateMaintenanceRow(row, semantics));
        }
        return;
      }

      const settledChecklists = endedChecklistTurns.map((t) => t.checklist!);
      if (single.steps.length === 0 && settledChecklists.length === 0) {
        for (const row of trailingRows) out.push(decorateMaintenanceRow(row, semantics));
        return;
      }
      const mergedSteps = mergeGenericCommandSteps(single.steps);
      const durationMs = hasTrailingMaintenance ? undefined : computeEpisodeDurationMs(ep, epTurns);
      const baseSummary =
        durationMs !== undefined
          ? formatWorkedLabel(durationMs)
          : mergedSteps.length > 0
            ? summarizeEpisode(mergedSteps, state.historyWorkRuns)
            : "";
      const annotation = settledChecklists.length > 0 ? episodeChecklistAnnotation(settledChecklists) : null;
      const summary = baseSummary || (annotation?.suffix ?? "");
      out.push({
        kind: "episode",
        key: `episode:${ep.episodeId}`,
        episodeId: ep.episodeId,
        live: false,
        spinning: false,
        summary,
        outcomes,
        steps: mergedSteps,
        images: remaining,
        innerKeys: single.innerKeys,
        ...(settledChecklists.length > 0
          ? {
              checklists: settledChecklists,
              ...(annotation && annotation.failedCount > 0 ? { checklistFailed: annotation.failedCount } : {}),
            }
          : {}),
      });
      for (const row of trailingRows) out.push(decorateMaintenanceRow(row, semantics));
      return;
    }

    const liveActivity = projectLiveEpisodeActivity(single.activityTimeline, {
      hasActivelyRunningTurn,
      allowIdleWorking: tailIndicator.kind === "working",
      allowIdleWaiting: !frontierHeldByVisible,
      runningTaskCount,
      pendingTaskCount,
      hasStreamingReply: hasTrailingReply,
      hasStreamingCommentary: single.hasStreamingCommentary,
      hasPendingRequest: hasPending,
      pendingApprovalTools,
      fallbackSummary: () => summarizeEpisode(single.steps, state.historyWorkRuns),
      labelOptions: ctx.labelOptions,
    });
    const mergedSteps = mergeGenericCommandSteps(single.steps);

    for (const row of single.outsideBefore) out.push(row);
    if (mergedSteps.length > 0 || liveActivity.spinning) {
      out.push({
        kind: "episode",
        key: `episode:${ep.episodeId}`,
        episodeId: ep.episodeId,
        live: true,
        spinning: liveActivity.spinning,
        summary: liveActivity.headline,
        liveActivity,
        outcomes,
        steps: mergedSteps,
        images: [],
        innerKeys: single.innerKeys,
      });
    }
    for (const row of single.outsideAfter) out.push(row);
    for (const row of trailingRows) {
      if (row.kind === "turnEnd" && !isAbnormalTurnEnd(row.turn)) continue;
      out.push(decorateMaintenanceRow(row, semantics));
    }
    return;
  }

  // Segmented episode: emit work and delegation waves in source order.
  // Delegation-only abnormal turns (not steered-ended) stay flat (`M2`), while cross-episode follow-up failures
  // still preserve their delegation wave inside `emitFlatFallback()` (`M6`).
  if (foldedEnded && !steeredDelegatedEnded && !pieces.some((p) => p.kind === "work" && p.steps.length > 0)) {
    emitFlatFallback();
    return;
  }

  // Attach settled `delegation_approval` records cleanly without splitting parallel waves (`M1`):
  // - If a post-wave work fold with visible steps immediately follows, prepend the records inside its expanded
  //   steps (preserving full decision/permission/task history without cluttering collapsed rows).
  // - Otherwise keep non-clean (denied/cancelled/expired/delivery-error) or repeated approval cards directly on the
  //   delegation wave so historical approval decisions are never lost.
  const waveInlineApprovals = new Map<number, RuntimeRequestRecord[]>();
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    if (piece.kind !== "wave" || piece.settledApprovals.length === 0) continue;
    const next = pieces[i + 1];
    if (next?.kind === "work" && next.steps.length > 0) {
      const prependedSteps: EpisodeStep[] = piece.settledApprovals.map((request) => ({
        kind: "request",
        key: request.id,
        request,
      }));
      next.steps.unshift(...prependedSteps);
      next.activityTimeline.unshift(...prependedSteps);
      next.innerKeys.unshift(...piece.settledApprovals.map((request) => request.id));
    } else {
      const countByTask = new Map<string, number>();
      for (const rec of piece.settledApprovals) {
        const tid = requestLinkedTaskId(rec.request);
        if (tid !== null) countByTask.set(tid, (countByTask.get(tid) ?? 0) + 1);
      }
      const retained = piece.settledApprovals.filter((rec) => {
        const tid = requestLinkedTaskId(rec.request);
        return !isCleanDelegationApproval(rec) || (tid !== null && (countByTask.get(tid) ?? 0) > 1);
      });
      if (retained.length > 0) waveInlineApprovals.set(i, retained);
    }
  }

  const workSegmentId = (chunk: WorkChunk): string =>
    chunk.precedingAnchor === null ? ep.episodeId : `after:${chunk.precedingAnchor}`;

  if (collapsed) {
    const replyRows: ConversationRow[] = [];
    const candidateImages: ResourceRef[] = [];
    for (const piece of pieces) {
      if (piece.kind === "visible" && piece.isReply) {
        replyRows.push(piece.row);
      } else if (piece.kind === "work") {
        replyRows.push(...piece.outsideBefore);
        if (ctx.derivedEmbeddedImages) candidateImages.push(...piece.images);
      } else if (piece.kind === "wave" && ctx.derivedEmbeddedImages) {
        pushWaveCandidateImages(piece, candidateImages);
      }
    }
    replyRows.push(...trailingRows);
    for (const row of replyRows) recordEmbedded(row);
    recordDerivedEmbedded(replyRows, candidateImages);
  }

  if (collapsed) {
    // Assign each settled checklist strictly within its own chronological wave slot (never crossing backwards
    // across a delegation wave into an earlier work chunk, `M4`).
    const checklistsByPiece = new Map<number, TurnChecklist[]>();
    const slotChecklistTurns = new Map<number, Turn[]>();
    if (settled && endedChecklistTurns.length > 0) {
      for (const turn of endedChecklistTurns) {
        let targetIdx = -1;
        for (let i = pieces.length - 1; i >= 0; i--) {
          const p = pieces[i]!;
          if (p.kind === "work" && p.steps.length > 0 && p.turnIds.has(turn.id)) {
            targetIdx = i;
            break;
          }
        }
        if (targetIdx < 0) {
          // Anchor right before this turn's own terminal boundary (last visible reply, or visible abnormal turnEnd
          // when no reply piece exists) so a subsequent delegation wave, PostTurn compaction, or abnormal turnEnd
          // never pushes the turn's checklist past its own reply (`M1`).
          let scanStart = Math.min(turnLastPieceIdx.get(turn.id) ?? pieces.length - 1, pieces.length - 1);
          let replyIdx = -1;
          let endIdx = -1;
          for (let i = pieces.length - 1; i >= 0; i--) {
            const p = pieces[i]!;
            if (p.kind !== "visible" || !p.turnIds.has(turn.id)) continue;
            if (p.isReply) {
              replyIdx = i;
              break;
            }
            if (endIdx < 0 && p.row.kind === "turnEnd") endIdx = i;
          }
          if (replyIdx >= 0) scanStart = replyIdx - 1;
          else if (endIdx >= 0) scanStart = endIdx - 1;
          let waveBefore = -1;
          for (let i = scanStart; i >= 0; i--) {
            const p = pieces[i]!;
            if (p.kind !== "work") {
              waveBefore = i;
              break;
            }
            if (p.kind === "work" && p.steps.length > 0) {
              targetIdx = i;
              break;
            }
          }
          if (targetIdx < 0) {
            const list = slotChecklistTurns.get(waveBefore);
            if (list) list.push(turn);
            else slotChecklistTurns.set(waveBefore, [turn]);
            continue;
          }
        }
        const list = checklistsByPiece.get(targetIdx);
        if (list) list.push(turn.checklist!);
        else checklistsByPiece.set(targetIdx, [turn.checklist!]);
      }
    }

    const emitSlotChecklistRow = (waveIdx: number) => {
      const slotTurns = slotChecklistTurns.get(waveIdx);
      if (!slotTurns || slotTurns.length === 0) return;
      const checklists = slotTurns.map((t) => t.checklist!);
      const annotation = episodeChecklistAnnotation(checklists);
      const hasSlotTrailingMaintenance = slotTurns.some((t) => trailingMaintenanceTurnIds.has(t.id));
      const durationMs = hasSlotTrailingMaintenance ? undefined : computeEpisodeDurationMs(ep, slotTurns);
      const summary = durationMs !== undefined ? formatWorkedLabel(durationMs) : (annotation?.suffix ?? "");
      // A silent wake can put a work chunk at this same anchor. Keep the checklist's expansion independent.
      const segId = `checklist-slot:${slotTurns[0]!.id}`;
      out.push({
        kind: "episode",
        key: `episode:${segId}`,
        episodeId: segId,
        live: false,
        spinning: false,
        summary,
        outcomes: [],
        steps: [],
        images: [],
        innerKeys: [],
        checklists,
        ...(annotation && annotation.failedCount > 0 ? { checklistFailed: annotation.failedCount } : {}),
      });
    };

    emitSlotChecklistRow(-1);
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (piece.kind !== "work") {
        if (piece.kind === "wave") emitWave(piece, collapsed, waveInlineApprovals.get(i));
        else out.push(piece.row);
        emitSlotChecklistRow(i);
        continue;
      }
      for (const row of piece.outsideBefore) out.push(row);
      const chunkChecklists = checklistsByPiece.get(i) ?? [];
      if (piece.steps.length > 0 || chunkChecklists.length > 0) {
        const mergedSteps = mergeGenericCommandSteps(piece.steps);
        const durationMs = computeChunkDurationMs(ep, pieces, i, state, trailingMaintenanceTurnIds);
        const baseSummary =
          durationMs !== undefined
            ? formatWorkedLabel(durationMs)
            : mergedSteps.length > 0
              ? summarizeEpisode(mergedSteps, state.historyWorkRuns)
              : "";
        const annotation = chunkChecklists.length > 0 ? episodeChecklistAnnotation(chunkChecklists) : null;
        const summary = baseSummary || (annotation?.suffix ?? "");
        const segId = workSegmentId(piece);
        out.push({
          kind: "episode",
          key: `episode:${segId}`,
          episodeId: segId,
          live: false,
          spinning: false,
          summary,
          outcomes: aggregateOutcomes(piece.allCalls),
          steps: mergedSteps,
          images: dedupImages(piece.images),
          innerKeys: piece.innerKeys,
          ...(chunkChecklists.length > 0
            ? {
                checklists: chunkChecklists,
                ...(annotation && annotation.failedCount > 0 ? { checklistFailed: annotation.failedCount } : {}),
              }
            : {}),
        });
      }
      for (const row of piece.outsideAfter) out.push(row);
    }

    if (foldedEnded) {
      for (const turn of endedChecklistTurns) out.push(makeChecklistSnapshotRow(turn));
      for (const row of trailingRows) {
        if (row.kind === "turnEnd" && !isAbnormalTurnEnd(row.turn) && hasActiveTask) continue;
        if (row.kind === "item" && row.item.kind === "assistant_message" && row.item.phase === "commentary") {
          out.push({ ...row, commentary: true });
          continue;
        }
        out.push(decorateMaintenanceRow(row, semantics));
      }
    } else {
      for (const row of trailingRows) out.push(decorateMaintenanceRow(row, semantics));
    }
    return;
  }

  // Active (in-progress) segmented episode: apply the unified `tailIndicator` both when synthesizing a trailing
  // empty chunk and when projecting an existing trailing work chunk, so active maintenance vs delegation waiting
  // priority never depends on whether completed historical tools happen to sit before the reply (`M3`).
  if (lastPieceBeforeTail && lastPieceBeforeTail.kind !== "work" && tailIndicator.kind !== "none") {
    pieces.push(makeWorkChunk(lastPieceBeforeTail.stableId));
  }
  const lastIdx = pieces.length - 1;

  const liveChunkIndices: number[] = [];
  const earlierLive = new Set<number>();
  for (let i = 0; i < lastIdx; i++) {
    const piece = pieces[i]!;
    if (piece.kind !== "work") continue;
    const isLocalLive =
      piece.hasStreamingCommentary ||
      piece.steps.some((s) => s.kind === "live_reasoning" || (s.kind === "tool" && toolRunning(s.item, s.approval)));
    if (isLocalLive) {
      earlierLive.add(i);
      liveChunkIndices.push(i);
    }
  }
  if (lastIdx >= 0 && pieces[lastIdx]?.kind === "work") liveChunkIndices.push(lastIdx);

  // Match pending tool approvals ONCE globally across all live work chunks (`M5`).
  const assignedApprovals = assignPendingApprovalsToChunks(pieces, liveChunkIndices, pendingApprovalTools);

  // Project non-trailing live chunks up front so `anyEarlierChunkSpinning` reflects actual post-approval activity (`M5`).
  const earlierActivity = new Map<number, ReturnType<typeof projectLiveEpisodeActivity>>();
  let anyEarlierChunkSpinning = false;
  for (const idx of earlierLive) {
    const piece = pieces[idx] as WorkChunk;
    const chunkApprovals = assignedApprovals.get(idx) ?? [];
    const chunkHasPending =
      chunkApprovals.length > 0 ||
      piece.outsideAfter.some((r) => r.kind === "request" && isPendingBlockingRequest(r.request));
    const liveActivity = projectLiveEpisodeActivity(piece.activityTimeline, {
      hasActivelyRunningTurn,
      allowIdleWorking: ownedActiveExpectsContinue,
      runningTaskCount: 0,
      pendingTaskCount: 0,
      hasStreamingReply: false,
      hasStreamingCommentary: piece.hasStreamingCommentary,
      hasPendingRequest: chunkHasPending,
      pendingApprovalTools: chunkApprovals,
      fallbackSummary: () => summarizeEpisode(piece.steps, state.historyWorkRuns),
      labelOptions: ctx.labelOptions,
    });
    earlierActivity.set(idx, liveActivity);
    if (liveActivity.spinning) anyEarlierChunkSpinning = true;
  }

  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    if (piece.kind === "visible") {
      out.push(piece.row);
      continue;
    }
    if (piece.kind === "wave") {
      emitWave(piece, collapsed, waveInlineApprovals.get(i));
      continue;
    }

    for (const row of piece.outsideBefore) out.push(row);
    const segId = workSegmentId(piece);
    const outcomes = aggregateOutcomes(piece.allCalls);

    if (i < lastIdx) {
      const liveActivity = earlierActivity.get(i);
      const mergedSteps = mergeGenericCommandSteps(piece.steps);
      if (liveActivity) {
        if (mergedSteps.length > 0 || liveActivity.spinning) {
          out.push({
            kind: "episode",
            key: `episode:${segId}`,
            episodeId: segId,
            live: true,
            spinning: liveActivity.spinning,
            summary: liveActivity.headline,
            liveActivity,
            outcomes,
            steps: mergedSteps,
            images: [],
            innerKeys: piece.innerKeys,
          });
        }
      } else if (mergedSteps.length > 0) {
        // Progress messages are not timing boundaries. Use the action summary for adjacent work spans.
        const durationMs =
          pieces[i - 1]?.kind === "work" || pieces[i + 1]?.kind === "work"
            ? undefined
            : computeChunkDurationMs(ep, pieces, i, state, trailingMaintenanceTurnIds);
        const summary =
          durationMs !== undefined
            ? formatWorkedLabel(durationMs)
            : summarizeEpisode(mergedSteps, state.historyWorkRuns);
        out.push({
          kind: "episode",
          key: `episode:${segId}`,
          episodeId: segId,
          live: false,
          spinning: false,
          summary,
          outcomes,
          steps: mergedSteps,
          images: [],
          innerKeys: piece.innerKeys,
        });
      }
    } else {
      const suppressEmptyTrailing =
        anyEarlierChunkSpinning &&
        piece.steps.length === 0 &&
        (piece.outsideBefore.length === 0 || runningTaskCount === 0) &&
        piece.outsideAfter.length === 0 &&
        trailingRows.length === 0;
      if (!suppressEmptyTrailing) {
        const trailingApprovals = assignedApprovals.get(i) ?? [];
        const liveActivity = projectLiveEpisodeActivity(piece.activityTimeline, {
          hasActivelyRunningTurn,
          allowIdleWorking: tailIndicator.kind === "working",
          allowIdleWaiting: !frontierHeldByVisible,
          runningTaskCount,
          pendingTaskCount,
          hasStreamingReply: hasTrailingReply,
          hasStreamingCommentary: piece.hasStreamingCommentary,
          hasPendingRequest: hasPending,
          pendingApprovalTools: trailingApprovals,
          fallbackSummary: () => summarizeEpisode(piece.steps, state.historyWorkRuns),
          labelOptions: ctx.labelOptions,
        });
        const mergedSteps = mergeGenericCommandSteps(piece.steps);
        if (mergedSteps.length > 0 || liveActivity.spinning) {
          out.push({
            kind: "episode",
            key: `episode:${segId}`,
            episodeId: segId,
            live: true,
            spinning: liveActivity.spinning,
            summary: liveActivity.headline,
            liveActivity,
            outcomes,
            steps: mergedSteps,
            images: [],
            innerKeys: piece.innerKeys,
          });
        }
      }
    }

    for (const row of piece.outsideAfter) out.push(row);
  }

  for (const row of trailingRows) {
    if (row.kind === "turnEnd" && !isAbnormalTurnEnd(row.turn)) continue;
    out.push(decorateMaintenanceRow(row, semantics));
  }
}

function startEpisode(
  episodeId: string,
  waveId: string | null,
  turnId: string | null,
  opts: {
    partialStart?: boolean;
    canAdoptUnloadedTasks?: boolean;
    startedByWake?: boolean;
    wakeTaskId?: string | null;
    startOverride?: TurnTimeBound | null;
  } = {},
): RawEpisode {
  const partialStart = opts.partialStart === true;
  return {
    episodeId,
    waveId,
    partialStart,
    partialEnd: false,
    canAdoptUnloadedTasks: opts.canAdoptUnloadedTasks ?? partialStart,
    startedByWake: opts.startedByWake === true,
    wakeTaskId: opts.wakeTaskId ?? null,
    startOverride: opts.startOverride ?? null,
    endOverride: null,
    turnIds: turnId ? new Set([turnId]) : new Set(),
    taskIds: new Set(),
    followupTaskIds: new Set(),
    seenWaveIds: waveId ? new Set([waveId]) : new Set(),
    body: [],
  };
}

/**
 * Groups `rows` (already passed through `attachEnds` and `groupTools`) into request episodes:
 * - Settled episodes with work collapse into one flat single-level `episode` row right above their final reply.
 * - Ended interrupted/failed episodes (without an earlier abnormal turn mid-episode) and silent tool-only turns
 *   also collapse their work steps into one bounded single-level `episode` row while keeping terminal replies,
 *   commentary (when no trailing reply exists), standalone checklists, and `TurnEnd` errors/stop notices outside.
 * - Pure text replies emit no fold bar.
 * - Episodes with earlier mid-episode errors (`R1-1`), commentary-only completed turns, pending requests on ended
 *   turns, or delegation-only abnormal turns stay flat.
 * - Appends a subtle `waiting` tail row when the parent thread is idle while waiting on running delegations.
 */
export interface FoldEpisodesOptions {
  /** Optional label options forwarded to tool display formatters (e.g. model display names). */
  labelOptions?: ToolLabelOptions;
  /** Precomputed per-turn semantic analysis (`buildRows`); computed automatically for direct callers when omitted. */
  semantics?: TurnSemantics;
  /** Optional UI-side lookup of images promoted to inline image groups in a finalized assistant message. */
  derivedEmbeddedImages?: DerivedEmbeddedImagesLookup;
}

export interface FoldEpisodesResult {
  readonly rows: ConversationRow[];
  /**
   * Active turn that still needs the fallback `thinking` tail row because neither its owning episode nor any
   * emitted live activity / maintenance milestone already expresses its active frontier.
   */
  readonly needsThinkingTurn: Turn | null;
}

export function foldEpisodes(
  rows: readonly ConversationRow[],
  state: ConversationState,
  tasks: readonly Task[],
  pending: readonly RuntimeRequestRecord[],
  options: FoldEpisodesOptions = {},
): ConversationRow[] {
  return foldEpisodesWithMeta(rows, state, tasks, pending, options).rows;
}

export function foldEpisodesWithMeta(
  rows: readonly ConversationRow[],
  state: ConversationState,
  tasks: readonly Task[],
  pending: readonly RuntimeRequestRecord[],
  options: FoldEpisodesOptions = {},
): FoldEpisodesResult {
  const semantics = options.semantics ?? analyzeTurnSemantics(rows, state, pending);
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const segments: Segment[] = [];
  let ep: RawEpisode | null = null;
  /** Whether a clear request boundary (user/agent/guest/divider/report) has appeared in the loaded page so far. */
  let seenRequestStart = false;

  const commitEp = (partialEnd = false) => {
    if (!ep) return;
    ep.partialEnd = partialEnd;
    segments.push({ kind: "episode", ep });
    ep = null;
  };
  const pass = (row: ConversationRow) => {
    segments.push({ kind: "passthrough", row });
  };

  // Pass 1: segment rows into request episodes and collect created / followed-up task ownership per episode.
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;

    if (row.kind === "divider" || row.kind === "queued" || row.kind === "queueHeld" || row.kind === "thinking") {
      if (row.kind === "divider" && (ep !== null || !state.hasMore)) seenRequestStart = true;
      commitEp();
      pass(row);
      continue;
    }

    if (row.kind === "guest") {
      // A guest header at the top of a paginated history slice does not prove the guest turn's opening request
      // was loaded; mark `partialStart` for duration protection without adopting unrelated unloaded delegations.
      const partialGuestStart = state.hasMore && !seenRequestStart && ep === null;
      if (!partialGuestStart) seenRequestStart = true;
      commitEp();
      pass(row);
      ep = startEpisode(row.key, null, row.turn.id, {
        partialStart: partialGuestStart,
        canAdoptUnloadedTasks: false,
      });
      continue;
    }

    if (row.kind === "switch") {
      const next = rows[i + 1];
      const nextIsSameWaveWake =
        next?.kind === "item" &&
        next.item.kind === "user_message" &&
        next.item.origin === "system" &&
        next.item.taskId !== null &&
        wakeBelongsToEpisode(ep, next.item.taskId, tasksById);
      if (ep && nextIsSameWaveWake) {
        ep.turnIds.add(row.turn.id);
        ep.body.push(row);
      } else {
        commitEp();
        pass(row);
      }
      continue;
    }

    if (row.kind === "item" && row.item.kind === "user_message") {
      const msg = row.item;
      if (row.steered === true) {
        // Keep the steered message visible with its OWN request identity and partition the shared turn's duration
        // at `msg.createdAt` so neither side double-counts the other's wall time.
        if (ep && ep.turnIds.has(msg.turnId)) ep.endOverride = { turnId: msg.turnId, at: msg.createdAt };
        seenRequestStart = true;
        commitEp();
        pass(row);
        ep = startEpisode(msg.id, msg.id, msg.turnId, {
          startOverride: { turnId: msg.turnId, at: msg.createdAt },
        });
        continue;
      }
      if (msg.origin === "user" || msg.origin === "agent") {
        seenRequestStart = true;
        commitEp();
        pass(row);
        ep = startEpisode(msg.id, msg.id, msg.turnId);
        continue;
      }
      if (msg.origin === "system" && msg.taskId === null) {
        // Independent child `report_to_parent` notice stays visible as the header of its episode.
        seenRequestStart = true;
        commitEp();
        pass(row);
        ep = startEpisode(msg.id, null, msg.turnId);
        continue;
      }
      if (msg.origin === "system" && msg.taskId !== null) {
        if (wakeBelongsToEpisode(ep, msg.taskId, tasksById)) {
          ep!.turnIds.add(msg.turnId);
          ep!.body.push(row);
        } else {
          // Late wake-up from a different wave (or partial history): independent episode with WakeNotice visible.
          // When older pages remain unloaded and no request boundary has been seen yet, the owning request may sit
          // on an unloaded page, so mark `partialStart` to avoid showing only the wake turn's partial duration.
          commitEp();
          pass(row);
          const task = tasksById.get(msg.taskId);
          ep = startEpisode(msg.id, task?.waveId ?? null, msg.turnId, {
            partialStart: state.hasMore && !seenRequestStart,
            startedByWake: true,
            wakeTaskId: msg.taskId,
          });
        }
        continue;
      }
    }

    // Any body row: ensure we have an episode (handles partial history pages starting mid-episode).
    if (!ep) {
      const waveId = row.kind === "task" ? row.task.waveId : null;
      ep = startEpisode(row.key, waveId, rowTurnId(row), { partialStart: state.hasMore });
    }
    const tid = rowTurnId(row);
    if (tid) ep.turnIds.add(tid);
    if (row.kind === "task") {
      ep.taskIds.add(row.task.id);
      ep.seenWaveIds.add(row.task.waveId);
      if (ep.waveId === null) ep.waveId = row.task.waveId;
    }
    for (const fid of followupTaskIdsOf(row, tasksById)) {
      ep.followupTaskIds.add(fid);
      ep.taskIds.add(fid);
    }
    ep.body.push(row);
  }
  commitEp(state.hasNewer === true);

  // Pass 2: index each task's latest owning episode, touch count across episodes, latest episode per turnId,
  // and unique partial-episode ownership for active tasks on unloaded older pages (`M3`).
  const lastOwner = new Map<string, number>();
  const taskTouchCount = new Map<string, number>();
  const lastTurnEpisode = new Map<string, number>();
  const partialEpisodes: Array<{ idx: number; ep: RawEpisode }> = [];
  let episodeCounter = 0;
  for (const seg of segments) {
    if (seg.kind !== "episode") continue;
    const idx = episodeCounter++;
    if (seg.ep.canAdoptUnloadedTasks) partialEpisodes.push({ idx, ep: seg.ep });
    for (const taskId of seg.ep.taskIds) {
      lastOwner.set(taskId, idx);
      taskTouchCount.set(taskId, (taskTouchCount.get(taskId) ?? 0) + 1);
    }
    for (const turnId of seg.ep.turnIds) {
      lastTurnEpisode.set(turnId, idx);
    }
  }

  const partialTaskOwner = new Map<string, number>();
  if (state.hasMore && state.oldestOrdinal !== null && partialEpisodes.length > 0) {
    for (const t of tasks) {
      if (t.requesterThreadId !== state.threadId || !ACTIVE_TASK_SET.has(t.status)) continue;
      if (lastOwner.has(t.id) || t.ordinal >= state.oldestOrdinal) continue;
      const byWave = partialEpisodes.find(
        ({ ep: candidate }) => candidate.waveId === t.waveId || candidate.seenWaveIds.has(t.waveId),
      );
      if (byWave) {
        partialTaskOwner.set(t.id, byWave.idx);
        continue;
      }
      const neutral = partialEpisodes.find(({ ep: candidate }) => candidate.waveId === null) ?? partialEpisodes[0]!;
      partialTaskOwner.set(t.id, neutral.idx);
    }
  }

  const labelOptions = options.labelOptions;
  const derivedEmbeddedImages = options.derivedEmbeddedImages;
  const latestActive = semantics.latestActiveTurn;
  let latestActiveHandled = false;
  const out: ConversationRow[] = [];
  episodeCounter = 0;
  for (const seg of segments) {
    if (seg.kind === "passthrough") {
      out.push(decorateMaintenanceRow(seg.row, semantics));
      continue;
    }
    const epIndex = episodeCounter++;
    const outStart = out.length;
    flushEpisode(
      seg.ep,
      {
        epIndex,
        state,
        tasks,
        tasksById,
        pending,
        lastOwner,
        taskTouchCount,
        lastTurnEpisode,
        partialTaskOwner,
        semantics,
        labelOptions,
        derivedEmbeddedImages,
      },
      out,
    );
    if (latestActive !== null && lastTurnEpisode.get(latestActive.turnId) === epIndex) {
      const emitted = out.slice(outStart);
      const lastEmitted = emitted.at(-1);
      const handled =
        emitted.some(
          (r) =>
            (r.kind === "episode" && r.spinning) ||
            (r.kind === "activity" && r.live) ||
            r.kind === "live" ||
            (r.kind === "item" && r.item.kind === "tool_call" && toolRunning(r.item, r.approval)) ||
            (isMaintenanceRow(r) && r.item.status === "running" && r.compactionSuperseded !== true),
        ) ||
        (lastEmitted?.kind === "delegations" &&
          lastEmitted.delegations.some((d) => !d.superseded && d.task.status === "running"));
      if (handled) latestActiveHandled = true;
    }
  }

  // Fallback tail indicator when main session is idle while waiting for running delegated tasks AND no live episode
  // row is already showing the waiting state (e.g. parent turn failed or page has no owning episode).
  const parentActive = [...state.turns.values()].some(isTurnActive);
  const hasPending = pending.some((r) => r.status === "pending");
  const hasSpinningEpisode = out.some((r) => r.kind === "episode" && r.live && r.spinning);
  if (!parentActive && !hasPending && !hasSpinningEpisode) {
    const runningTasks = tasks.filter((t) => t.requesterThreadId === state.threadId && t.status === "running").length;
    if (runningTasks > 0) out.push({ kind: "waiting", key: "waiting", count: runningTasks });
  }

  let newestTurn: Turn | null = null;
  for (const t of state.turns.values()) {
    if (!newestTurn || t.ordinal > newestTurn.ordinal) newestTurn = t;
  }
  const needsThinkingTurn =
    latestActive !== null &&
    newestTurn !== null &&
    newestTurn.id === latestActive.turnId &&
    latestActive.expectation === "continue" &&
    !latestActive.hasActiveMaintenance &&
    !latestActiveHandled
      ? newestTurn
      : null;

  return { rows: out, needsThinkingTurn };
}

/** Tool status helper re-exported for UI components rendering episode steps. */
export { callStatus };
