// Request episodes (Batch 2, Scheme A + Batch 2b/2c): aggregates a user request and its follow-up delegation wake-up
// turns into one logical work section. While working (`!settled`), the agent's process commentary and active
// delegations stay directly visible above the single in-place abstract activity line at the work frontier (keeping
// pending requests and image-bearing tools visible below). Once the full answer settles (`settled`), everything before
// the final reply folds chronologically into a `用时 <时长>` header (falling back to a short summary when duration is
// unavailable).
// Pure (no NSH imports) so node:test can cover every path.
import { imageIdentityOf } from "@suco/protocol";
import type { ResourceRef, Item, RuntimeRequestRecord, Task, ToolCall, Turn } from "@suco/protocol";
import { episodeChecklistAnnotation, flatChecklistHeader } from "./composerDock.ts";
import { isPendingBlockingRequest, requestActiveSettledPlacement, requestLinkedTaskId } from "./requestSpecs.ts";
import {
  type ConversationRow,
  type ConversationState,
  type EpisodeDelegation,
  type EpisodeStep,
  liveReasoningLabel,
  reasoningPreview,
  type ToolOutcome,
  toolRunning,
} from "./conversation.ts";
import { projectLiveEpisodeActivity } from "./liveActivity.ts";
import { isNativeAgentTool, type ToolLabelOptions } from "./toolDisplay.ts";
import { callStatus, toolCallCounts, toolsOutcome, toolsSummary } from "./toolGroups.ts";
import { tr, trPlural } from "./i18n.ts";

export { liveReasoningLabel, reasoningPreview };

type ItemRow = Extract<ConversationRow, { kind: "item" }>;
type ToolRow = ItemRow & { item: Extract<Item, { kind: "tool_call" }> };

const ACTIVE_TASK_SET = new Set<Task["status"]>(["running", "pending_approval"]);
const SILENT_DELEGATION_TOOLS = new Set(["task_status", "capabilities"]);
const FOLLOWUP_TOOLS = new Set(["task_followup", "task_continue"]);
const SYNTHETIC_DELEGATE_TOOL: ToolCall = { kind: "mcp", server: "suco", tool: "delegate_task", input: {} };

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
  /** Optional display label formatter hooks (e.g. model display names). */
  labelOptions?: ToolLabelOptions;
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
    case "tools":
      return row.rows[0]?.item.turnId ?? null;
    case "switch":
    case "guest":
      return row.turn.id;
    default:
      return null;
  }
}

/** Extracts task ids targeted by non-failed `suco.task_followup` / `task_continue` calls in `row`. */
function followupTaskIdsOf(row: ConversationRow, tasksById?: ReadonlyMap<string, Task>): string[] {
  const out: string[] = [];
  const inspect = (item: Item) => {
    if (item.kind !== "tool_call") return;
    if (item.tool.kind !== "mcp" || item.tool.server !== "suco" || !FOLLOWUP_TOOLS.has(item.tool.tool)) return;
    const ok = item.status === "running" || (item.status === "completed" && !item.output?.startsWith("error:"));
    if (!ok) return;
    const input = item.tool.input;
    if (input !== null && typeof input === "object" && !Array.isArray(input)) {
      const rec = input as { taskId?: unknown; truncated?: unknown; preview?: unknown };
      if (typeof rec.taskId === "string" && rec.taskId.trim() !== "") {
        out.push(rec.taskId.trim());
        return;
      }
      // When Host `capInput` truncated a long follow-up message (>8 KiB), recover `taskId` from the authoritative
      // completed JSON output first, falling back to a known-task match in the truncated input preview while running.
      if (item.status === "completed" && item.output) {
        try {
          const parsed: unknown = JSON.parse(item.output);
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            const outputTaskId = (parsed as { taskId?: unknown }).taskId;
            if (typeof outputTaskId === "string" && outputTaskId.trim() !== "") {
              out.push(outputTaskId.trim());
              return;
            }
          }
        } catch {
          // Ignore non-JSON output and fall back to preview inspection below.
        }
      }
      if (rec.truncated === true && typeof rec.preview === "string") {
        const match = /"taskId"\s*:\s*"([^"\\]+)"/.exec(rec.preview);
        const candidate = match?.[1]?.trim() ?? "";
        if (candidate !== "" && (!tasksById || tasksById.has(candidate))) out.push(candidate);
      }
    }
  };
  if (row.kind === "item") inspect(row.item);
  else if (row.kind === "tools") {
    for (const inner of row.rows) inspect(inner.item);
  }
  return out;
}

function wakeBelongsToEpisode(ep: RawEpisode | null, taskId: string, tasksById: ReadonlyMap<string, Task>): boolean {
  if (!ep) return false;
  if (ep.taskIds.has(taskId)) return true;
  const task = tasksById.get(taskId);
  if (!task) return false;
  if (ep.waveId !== null) return task.waveId === ep.waveId;
  return ep.seenWaveIds.has(task.waveId);
}

function isTurnActive(turn: Turn): boolean {
  return turn.status === "pending" || turn.status === "running";
}

function isSubstantiveWorkRow(row: ConversationRow): boolean {
  return row.kind !== "turnEnd";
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

function computeEpisodeDurationMs(
  ep: RawEpisode,
  turns: readonly Turn[],
  epTasks: readonly Task[],
  ctx: EpisodeContext,
): number | undefined {
  if (ep.partialStart) return undefined;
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

  // Include both tasks created in this episode and existing tasks followed up in this episode.
  const timingTasks: Task[] = [];
  const seenTaskIds = new Set<string>();
  for (const task of epTasks) {
    if (seenTaskIds.has(task.id)) continue;
    seenTaskIds.add(task.id);
    timingTasks.push(task);
  }
  for (const fid of ep.followupTaskIds) {
    if (seenTaskIds.has(fid)) continue;
    const task = ctx.tasksById.get(fid);
    if (!task) continue;
    seenTaskIds.add(task.id);
    timingTasks.push(task);
  }

  for (const task of timingTasks) {
    // Only let a task's latest owning episode extend `endAt` with `task.completedAt` so an old request's wall-clock
    // boundary stays frozen when a later request follows up the same task.
    const isLastOwner = ctx.lastOwner.get(task.id) === ctx.epIndex;
    const outsideFollowup =
      (ctx.taskTouchCount.get(task.id) ?? 0) > 1 ||
      (task.generation > 1 && task.status !== "cancelled" && !ep.followupTaskIds.has(task.id));
    const canExtendEnd = isLastOwner && (!outsideFollowup || ep.followupTaskIds.has(task.id));
    if (canExtendEnd && task.completedAt !== null) {
      const candidateEnd = ep.endOverride ? Math.min(task.completedAt, ep.endOverride.at) : task.completedAt;
      if (candidateEnd >= startAt && candidateEnd > endAt) endAt = candidateEnd;
    }
  }

  return Math.max(0, endAt - startAt);
}

function aggregateOutcomes(calls: readonly ToolRow[], tasks: readonly Task[]): ToolOutcome[] {
  const counts: Record<ToolOutcome["status"], number> = { declined: 0, interrupted: 0 };
  for (const o of toolsOutcome(calls)) counts[o.status] += o.n;
  for (const t of tasks) {
    if (t.status === "denied") counts.declined += 1;
    else if (t.status === "interrupted") counts.interrupted += 1;
  }
  const order: ToolOutcome["status"][] = ["declined", "interrupted"];
  return order.filter((s) => counts[s] > 0).map((status) => ({ status, n: counts[status] }));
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

function summarizeEpisode(steps: readonly EpisodeStep[]): string {
  const tools: ToolCall[] = [];
  let hasAnyTool = false;
  for (const step of steps) {
    if (step.kind === "tool") {
      hasAnyTool = true;
      const row: ToolRow = {
        kind: "item",
        key: step.key,
        item: step.item,
        turn: undefined,
        liveOutput: step.liveOutput,
        approval: step.approval,
      };
      if (toolCallCounts(row)) tools.push(step.item.tool);
    } else if (step.kind === "task") {
      tools.push(SYNTHETIC_DELEGATE_TOOL);
    }
  }
  const summary = toolsSummary(tools);
  if (summary !== "") return summary;
  return hasAnyTool ? tr("tools.activity.tool") : tr("conversation.reasoningProcess");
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

function isAbnormalTurnEnd(turn: Turn): boolean {
  return turn.status === "failed" || turn.status === "interrupted" || turn.undoneAt !== null;
}

function hasRowAbnormalEnd(row: ConversationRow): boolean {
  return (
    (row.kind === "turnEnd" && isAbnormalTurnEnd(row.turn)) ||
    (row.kind === "item" && row.end !== undefined && isAbnormalTurnEnd(row.end))
  );
}

function flushEpisode(ep: RawEpisode, ctx: EpisodeContext, out: ConversationRow[]): void {
  const { state, tasks, pending, epIndex, lastOwner, lastTurnEpisode } = ctx;
  const epTurns = collectEpisodeTurns(ep, state);
  const ownedTurns = epTurns.filter((t) => lastTurnEpisode.get(t.id) === epIndex);
  const endedChecklistTurns = ownedTurns.filter(
    (t) => !isTurnActive(t) && t.checklist !== null && t.checklist.steps.length > 0,
  );
  const epTasks: Task[] = [];
  for (const row of ep.body) if (row.kind === "task") epTasks.push(row.task);

  // Check full thread task state: handles active created/followed-up tasks AND paginated history where an active
  // delegation row sits on an unloaded older page (`ep.partialStart`).
  const activeEpisodeTasks = tasks.filter((t) => {
    if (t.requesterThreadId !== state.threadId || !ACTIVE_TASK_SET.has(t.status)) return false;
    const owner = lastOwner.get(t.id);
    if (owner !== undefined && owner !== epIndex) return false;
    if (ep.taskIds.has(t.id)) return true;
    if (ep.waveId !== null && t.waveId === ep.waveId) return true;
    if (ep.seenWaveIds.has(t.waveId)) return true;
    if (ep.partialStart && state.hasMore && state.oldestOrdinal !== null && t.ordinal < state.oldestOrdinal) {
      return true;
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
  // Never fold away an episode if ANY turn inside it failed or was interrupted (preserves original turn errors).
  const hasAbnormalTurn = epTurns.some((t) => t.status === "failed" || t.status === "interrupted");

  if (ep.body.length === 0) {
    if (!hasAbnormalTurn && !hasPending && (hasActivelyRunningTurn || runningTaskCount > 0)) {
      const liveActivity = projectLiveEpisodeActivity([], {
        hasActivelyRunningTurn,
        runningTaskCount,
        pendingTaskCount,
        hasStreamingReply: false,
        hasStreamingCommentary: false,
        hasPendingRequest: false,
        fallbackSummary: () => tr("conversation.thinking"),
        labelOptions: ctx.labelOptions,
      });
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
        ...(activeEpisodeTasks.length > 0
          ? { delegations: activeEpisodeTasks.map((task) => ({ key: `active:${task.id}`, task, followups: 0 })) }
          : {}),
        images: [],
        innerKeys: [],
      });
    } else {
      for (const turn of endedChecklistTurns) out.push(makeChecklistSnapshotRow(turn));
    }
    return;
  }

  // Locate the final assistant reply at the tail (ignoring trailing turnEnd rows).
  let tailIdx = ep.body.length - 1;
  while (tailIdx >= 0 && ep.body[tailIdx]!.kind === "turnEnd") tailIdx--;
  const tail = tailIdx >= 0 ? ep.body[tailIdx]! : null;
  const finalReplyIdx =
    tail &&
    tail.kind === "item" &&
    tail.item.kind === "assistant_message" &&
    tail.item.phase !== "commentary" &&
    tail.item.text.trim() !== ""
      ? tailIdx
      : -1;

  const hasLive = ep.body.some((r) => r.kind === "live");
  const hasRunningTool = ep.body.some(
    (r) => r.kind === "item" && r.item.kind === "tool_call" && toolRunning(r.item, r.approval),
  );

  const tailAssistantIdx =
    tail &&
    tail.kind === "item" &&
    tail.item.kind === "assistant_message" &&
    (tail.item.text.trim() !== "" || (tail.end !== undefined && isAbnormalTurnEnd(tail.end)))
      ? tailIdx
      : -1;

  const settled =
    finalReplyIdx >= 0 &&
    !hasLive &&
    !hasRunningTool &&
    !hasActiveTask &&
    !hasPending &&
    !hasActiveTurn &&
    !hasAbnormalTurn;

  const active = (hasOwnedActiveTurn || hasActiveTask || hasLive || hasRunningTool) && !hasAbnormalTurn;

  const endedIdle = !hasActiveTurn && !hasLive && !hasRunningTool && !hasPending;
  const endedSplitIdx = tailAssistantIdx >= 0 ? tailAssistantIdx : tailIdx + 1;
  // Fold work steps of an ended abnormal (`interrupted`/`failed`) episode or a silent tool-only completed episode
  // into a bounded single-level `EpisodeRow` (instead of falling back to legacy `ToolGroup` + loose reasoning),
  // while keeping terminal replies, commentary (when no trailing reply exists), checklists, and `TurnEnd` visible
  // outside the fold. Multi-turn episodes with an earlier failed/interrupted/undone turn inside `workRows` stay flat
  // so earlier errors are never hidden (`R1-1`).
  const hasAssistantInBody = ep.body.some(
    (r) => r.kind === "item" && r.item.kind === "assistant_message" && r.item.text.trim() !== "",
  );
  const foldedEnded =
    !settled &&
    !active &&
    endedIdle &&
    !ep.body.slice(0, endedSplitIdx).some(hasRowAbnormalEnd) &&
    (hasAbnormalTurn || (!hasActiveTask && tailAssistantIdx < 0 && !hasAssistantInBody));

  const isTaskSuperseded = (task: Task): boolean =>
    lastOwner.get(task.id) !== epIndex ||
    (task.generation > 1 && task.status !== "cancelled" && !ep.followupTaskIds.has(task.id));

  const emitFlatFallback = () => {
    // Fallback-protected (earlier abnormal turn / commentary-only / pending on ended turn / delegation-only): keep flat!
    const snapshotByTurn = new Map(endedChecklistTurns.map((t) => [t.id, t]));
    const emittedSnapshots = new Set<string>();
    const lastNonEndIndexByTurn = new Map<string, number>();
    for (let i = 0; i < ep.body.length; i++) {
      const row = ep.body[i]!;
      if (row.kind === "turnEnd") continue;
      const tid = rowTurnId(row);
      if (tid && snapshotByTurn.has(tid)) lastNonEndIndexByTurn.set(tid, i);
    }
    const hasTurnEndRow = new Set(
      ep.body
        .filter((r): r is Extract<ConversationRow, { kind: "turnEnd" }> => r.kind === "turnEnd")
        .map((r) => r.turn.id),
    );
    const emitSnapshot = (turnId: string) => {
      if (emittedSnapshots.has(turnId)) return;
      const turn = snapshotByTurn.get(turnId);
      if (!turn) return;
      emittedSnapshots.add(turnId);
      out.push(makeChecklistSnapshotRow(turn));
    };

    for (let i = 0; i < ep.body.length; i++) {
      const row = ep.body[i]!;
      const hasLaterWork = ep.body.slice(i + 1).some(isSubstantiveWorkRow);
      if (row.kind === "item" && row.item.kind === "assistant_message") {
        const isCommentary =
          row.item.phase === "commentary" || (i !== finalReplyIdx && (finalReplyIdx >= 0 || hasLaterWork));
        if (isCommentary) {
          const keepEnd = row.end !== undefined && isAbnormalTurnEnd(row.end);
          out.push({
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
        const abnormal = isAbnormalTurnEnd(row.turn);
        // Suppress benign intermediate turnEnd rows while delegations or subsequent turns are still active.
        if (!abnormal && (hasActiveTask || hasLaterWork || hasActiveTurn)) continue;
      }
      if (row.kind === "task") {
        const superseded = isTaskSuperseded(row.task);
        out.push(superseded ? { ...row, superseded: true } : row);
        continue;
      }
      out.push(row);
      const tid = rowTurnId(row);
      if (tid && row.kind !== "turnEnd" && !hasTurnEndRow.has(tid) && lastNonEndIndexByTurn.get(tid) === i) {
        emitSnapshot(tid);
      }
    }
    for (const turn of endedChecklistTurns) emitSnapshot(turn.id);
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
  const steps: EpisodeStep[] = [];
  const allCalls: ToolRow[] = [];
  const images: ResourceRef[] = [];
  const innerKeys: string[] = [];
  const outsideBefore: ConversationRow[] = [];
  let hasStreamingCommentary = false;
  const outsideAfter: ConversationRow[] = [];

  // Count per-task follow-ups inside this episode's work rows so same-episode follow-ups collapse into one row
  // with an accurate `续接 N 次` count, and follow-up-only episodes still surface the delegated task persistently.
  const followupCounts = new Map<string, number>();
  for (const row of workRows) {
    for (const fid of followupTaskIdsOf(row, ctx.tasksById)) {
      followupCounts.set(fid, (followupCounts.get(fid) ?? 0) + 1);
    }
  }
  const delegations: EpisodeDelegation[] = [];
  const seenDelegationIds = new Set<string>();
  const recordDelegation = (task: Task, key: string, superseded: boolean) => {
    if (seenDelegationIds.has(task.id)) return;
    seenDelegationIds.add(task.id);
    delegations.push({
      key,
      task,
      ...(superseded ? { superseded: true } : {}),
      followups: followupCounts.get(task.id) ?? 0,
    });
  };
  const recordFollowupDelegations = (row: ConversationRow) => {
    for (const fid of followupTaskIdsOf(row, ctx.tasksById)) {
      if (seenDelegationIds.has(fid)) continue;
      const task = ctx.tasksById.get(fid);
      if (!task) continue;
      const superseded = lastOwner.get(task.id) !== epIndex;
      recordDelegation(task, `followup:${task.id}`, superseded);
    }
  };

  const appendToolRow = (toolRow: ToolRow) => {
    if (isSilentDelegationNoise(toolRow, hasDelegationContext, ep, ctx)) return;
    // While live, completed tools with screenshots stay directly visible outside the single-line activity bar.
    if (!collapsed && !toolRunning(toolRow.item, toolRow.approval) && toolRow.item.resources?.length) {
      outsideAfter.push(toolRow);
      return;
    }
    allCalls.push(toolRow);
    if (collapsed && toolRow.item.resources?.length) images.push(...toolRow.item.resources);
    steps.push({
      kind: "tool",
      key: toolRow.key,
      item: toolRow.item,
      liveOutput: toolRow.liveOutput,
      approval: toolRow.approval,
      ...(isNativeAgentTool(toolRow.item.tool) ? { nativeAgent: true } : {}),
    });
    innerKeys.push(toolRow.key);
  };

  for (const row of workRows) {
    switch (row.kind) {
      case "turnEnd":
        // Benign intermediate turnEnds are superseded by the episode's live indicator or final reply TurnEnd.
        continue;
      case "live": {
        if (row.live.kind === "reasoning") {
          steps.push({ kind: "live_reasoning", key: row.key, live: row.live });
          innerKeys.push(row.key);
        } else if (row.live.kind === "assistant_message") {
          // While working, process commentary streams visibly above the live activity line; folds once settled.
          outsideBefore.push(row);
          hasStreamingCommentary = true;
        }
        continue;
      }
      case "item": {
        const item = row.item;
        if (item.kind === "user_message" && item.origin === "system" && item.taskId !== null) {
          // Wake-up for a task already displayed or followed up inside this episode is superseded by that step.
          if (ep.taskIds.has(item.taskId)) continue;
          steps.push({ kind: "wake", key: row.key, item });
          innerKeys.push(row.key);
          continue;
        }
        if (item.kind === "assistant_message") {
          if (settled || (foldedEnded && tailAssistantIdx >= 0)) {
            steps.push({ kind: "commentary", key: row.key, item });
            innerKeys.push(row.key);
          } else {
            // While working, or when an abnormal turn stopped without a trailing reply, keep recorded commentary
            // visible above the EpisodeRow so text the user may have stopped on never disappears into the fold.
            outsideBefore.push({ ...row, commentary: true, end: undefined });
          }
          continue;
        }
        if (item.kind === "reasoning") {
          steps.push({ kind: "reasoning", key: row.key, item });
          innerKeys.push(row.key);
          continue;
        }
        if (item.kind === "tool_call") {
          recordFollowupDelegations(row);
          appendToolRow(row as ToolRow);
          continue;
        }
        continue;
      }
      case "tools": {
        recordFollowupDelegations(row);
        // Flatten any tool batch into direct single-level steps (zero nested ToolGroups in both live and settled).
        for (const inner of row.rows) {
          if (inner.item.kind === "reasoning") {
            steps.push({ kind: "reasoning", key: inner.key, item: inner.item });
            innerKeys.push(inner.key);
          } else if (inner.item.kind === "tool_call") {
            appendToolRow(inner as ToolRow);
          }
        }
        continue;
      }
      case "task": {
        // When a later episode followed up this task, live status/workMs belong to that later generation.
        const superseded = isTaskSuperseded(row.task);
        // Keep the delegation persistently visible between the work fold and the answer across live -> settled
        // (Scheme A), while retaining a calm chronological launch record inside `steps` for expanded timelines.
        recordDelegation(row.task, row.key, superseded);
        steps.push({ kind: "task", key: row.key, task: row.task, ...(superseded ? { superseded: true } : {}) });
        innerKeys.push(row.key);
        continue;
      }
      case "request": {
        // Pending user requests (approvals, plan confirmation, elicitation, non-blocking input) ALWAYS stay outside below EpisodeRow.
        if (!settled && row.request.status === "pending") {
          outsideAfter.push(row);
          continue;
        }
        // Settled `user_input` stays visible ABOVE the active EpisodeRow for immediate confirmation, then folds once ended.
        if (!collapsed && requestActiveSettledPlacement(row.request) === "visible_outside") {
          outsideBefore.push(row);
          continue;
        }
        steps.push({ kind: "request", key: row.key, request: row.request });
        innerKeys.push(row.key);
        continue;
      }
      case "switch": {
        steps.push({
          kind: "switch",
          key: row.key,
          turn: row.turn,
          from: row.from,
          otherConversation: row.otherConversation,
        });
        innerKeys.push(row.key);
        continue;
      }
      default:
        continue;
    }
  }

  // For paginated partial episodes whose running/pending delegations were created on an unloaded older page,
  // still surface those active tasks persistently (without adding to `innerKeys` so locateTask still loads older pages).
  if (!settled) {
    for (const task of activeEpisodeTasks) {
      if (seenDelegationIds.has(task.id)) continue;
      recordDelegation(task, `active:${task.id}`, false);
    }
  }

  // Only attribute terminal task denials/interruptions to the task's latest owning episode (created or followed up).
  const ownedTaskMap = new Map<string, Task>();
  for (const t of epTasks) if (lastOwner.get(t.id) === epIndex) ownedTaskMap.set(t.id, t);
  for (const fid of ep.followupTaskIds) {
    if (lastOwner.get(fid) !== epIndex || ownedTaskMap.has(fid)) continue;
    const t = ctx.tasksById.get(fid);
    if (t) ownedTaskMap.set(t.id, t);
  }
  const outcomes = aggregateOutcomes(allCalls, [...ownedTaskMap.values()]);

  if (collapsed) {
    // Ended abnormal / silent episodes without non-task work (e.g. delegation-only, checklist-only, or pure-text
    // interrupted turns) keep flat output so we never wrap a lone delegation or empty work section in a fold bar.
    if (foldedEnded && !steps.some((s) => s.kind !== "task")) {
      emitFlatFallback();
      return;
    }

    for (const task of ownedTaskMap.values())
      for (const ref of task.resources ?? []) if (ref.mime.startsWith("image/")) images.push(ref);
    const embedded = new Set<string>();
    for (const row of trailingRows) {
      if (row.kind !== "item" || row.item.kind !== "assistant_message") continue;
      const item = row.item;
      for (const [index, ref] of (item.resources ?? []).entries()) {
        if (item.embeddedAssets?.includes(index)) embedded.add(imageIdentityOf(ref));
      }
    }
    const remaining = images.filter((ref) => {
      const key = imageIdentityOf(ref);
      if (embedded.has(key)) return false;
      embedded.add(key);
      return true;
    });

    if (foldedEnded) {
      for (const row of outsideBefore) out.push(row);
      const durationMs = computeEpisodeDurationMs(ep, epTurns, epTasks, ctx);
      const summary =
        durationMs !== undefined ? formatWorkedLabel(durationMs) : steps.length > 0 ? summarizeEpisode(steps) : "";
      out.push({
        kind: "episode",
        key: `episode:${ep.episodeId}`,
        episodeId: ep.episodeId,
        live: false,
        spinning: false,
        summary,
        outcomes,
        steps,
        ...(delegations.length > 0 ? { delegations } : {}),
        images: remaining,
        innerKeys,
      });
      for (const row of outsideAfter) out.push(row);
      for (const turn of endedChecklistTurns) out.push(makeChecklistSnapshotRow(turn));
      for (const row of trailingRows) {
        if (row.kind === "turnEnd" && !isAbnormalTurnEnd(row.turn) && hasActiveTask) continue;
        if (row.kind === "item" && row.item.kind === "assistant_message" && row.item.phase === "commentary") {
          out.push({ ...row, commentary: true });
          continue;
        }
        out.push(row);
      }
      return;
    }

    const settledChecklists = endedChecklistTurns.map((t) => t.checklist!);
    // Pure text reply with no work, no delegations, and no checklist (or wake-up episode with only silent status poll): emit zero fold bar!
    if (steps.length === 0 && settledChecklists.length === 0 && delegations.length === 0) {
      for (const row of trailingRows) out.push(row);
      return;
    }
    const durationMs = computeEpisodeDurationMs(ep, epTurns, epTasks, ctx);
    const baseSummary =
      durationMs !== undefined ? formatWorkedLabel(durationMs) : steps.length > 0 ? summarizeEpisode(steps) : "";
    const annotation = settledChecklists.length > 0 ? episodeChecklistAnnotation(settledChecklists) : null;
    // Keep the collapsed work header concise (`用时 xx 秒`) without appending `，步骤 X/Y` counts;
    // only fall back to the checklist label when neither duration nor work steps exist.
    const summary = baseSummary || (annotation?.suffix ?? "");
    out.push({
      kind: "episode",
      key: `episode:${ep.episodeId}`,
      episodeId: ep.episodeId,
      live: false,
      spinning: false,
      summary,
      outcomes,
      steps,
      ...(delegations.length > 0 ? { delegations } : {}),
      images: remaining,
      innerKeys,
      ...(settledChecklists.length > 0
        ? {
            checklists: settledChecklists,
            ...(annotation && annotation.failedCount > 0 ? { checklistFailed: annotation.failedCount } : {}),
          }
        : {}),
    });
    for (const row of trailingRows) out.push(row);
    return;
  }

  // Active (in-progress) episode: show process commentary and settled visible requests chronologically above the
  // structured live activity indicator (Scheme 2: ThinkingOrb vs semantic tool icon + compact 1-3 line action tail
  // when collapsed), with episode delegations anchored persistently right beneath the work section (Scheme A),
  // followed by pending requests / image-bearing tools and any streaming/final reply.
  const liveActivity = projectLiveEpisodeActivity(steps, {
    hasActivelyRunningTurn,
    runningTaskCount,
    pendingTaskCount,
    hasStreamingReply: trailingRows.length > 0,
    hasStreamingCommentary,
    hasPendingRequest: hasPending,
    pendingApprovalTools,
    fallbackSummary: () => summarizeEpisode(steps),
    labelOptions: ctx.labelOptions,
  });

  for (const row of outsideBefore) out.push(row);

  if (steps.length > 0 || liveActivity.spinning || delegations.length > 0) {
    out.push({
      kind: "episode",
      key: `episode:${ep.episodeId}`,
      episodeId: ep.episodeId,
      live: true,
      spinning: liveActivity.spinning,
      summary: liveActivity.headline,
      liveActivity,
      outcomes,
      steps,
      ...(delegations.length > 0 ? { delegations } : {}),
      images: [],
      innerKeys,
    });
  }

  for (const row of outsideAfter) out.push(row);
  for (const row of trailingRows) {
    if (row.kind === "turnEnd") continue;
    out.push(row);
  }
}

function startEpisode(
  episodeId: string,
  waveId: string | null,
  turnId: string | null,
  opts: {
    partialStart?: boolean;
    startedByWake?: boolean;
    wakeTaskId?: string | null;
    startOverride?: TurnTimeBound | null;
  } = {},
): RawEpisode {
  return {
    episodeId,
    waveId,
    partialStart: opts.partialStart === true,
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
}

export function foldEpisodes(
  rows: readonly ConversationRow[],
  state: ConversationState,
  tasks: readonly Task[],
  pending: readonly RuntimeRequestRecord[],
  options: FoldEpisodesOptions = {},
): ConversationRow[] {
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const segments: Segment[] = [];
  let ep: RawEpisode | null = null;
  /** Whether a clear request boundary (user/agent/guest/divider/report) has appeared in the loaded page so far. */
  let seenRequestStart = false;

  const commitEp = () => {
    if (!ep) return;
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
      if (row.kind === "divider") seenRequestStart = true;
      commitEp();
      pass(row);
      continue;
    }

    if (row.kind === "guest") {
      seenRequestStart = true;
      commitEp();
      pass(row);
      ep = startEpisode(row.key, null, row.turn.id);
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
  commitEp();

  // Pass 2: index each task's latest owning episode, touch count across episodes, and latest episode per turnId.
  const lastOwner = new Map<string, number>();
  const taskTouchCount = new Map<string, number>();
  const lastTurnEpisode = new Map<string, number>();
  let episodeCounter = 0;
  for (const seg of segments) {
    if (seg.kind !== "episode") continue;
    const idx = episodeCounter++;
    for (const taskId of seg.ep.taskIds) {
      lastOwner.set(taskId, idx);
      taskTouchCount.set(taskId, (taskTouchCount.get(taskId) ?? 0) + 1);
    }
    for (const turnId of seg.ep.turnIds) {
      lastTurnEpisode.set(turnId, idx);
    }
  }

  const labelOptions = options.labelOptions;
  const out: ConversationRow[] = [];
  episodeCounter = 0;
  for (const seg of segments) {
    if (seg.kind === "passthrough") {
      out.push(seg.row);
      continue;
    }
    const epIndex = episodeCounter++;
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
        labelOptions,
      },
      out,
    );
  }

  // Fallback tail indicator when main session is idle while waiting for running delegated tasks AND no live episode
  // row is already showing the waiting state (e.g. parent turn failed or page has no owning episode).
  const parentActive = [...state.turns.values()].some(isTurnActive);
  const hasPending = pending.some((r) => r.status === "pending");
  const hasLiveEpisode = out.some((r) => r.kind === "episode" && r.live);
  if (!parentActive && !hasPending && !hasLiveEpisode) {
    const runningTasks = tasks.filter((t) => t.requesterThreadId === state.threadId && t.status === "running").length;
    if (runningTasks > 0) out.push({ kind: "waiting", key: "waiting", count: runningTasks });
  }

  return out;
}

/** Tool status helper re-exported for UI components rendering episode steps. */
export { callStatus };
