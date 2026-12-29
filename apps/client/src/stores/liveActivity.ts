// Live episode activity projection, 3-row preview window, identity-based motion diff, and shared generic-command
// grouping rules:
// - Header stays calm & fixed ("正在处理") during regular execution (thinking, tool calls, inter-step gaps) and only
//   switches for delegation waiting ("等待委派回复" / "等待 N 条委派回复") or settled/paused fallback summaries.
//   System maintenance milestones (`context_compaction`) render independently outside work chunks.
// - Below the header, up to 3 structured preview rows (`LIVE_ACTIVITY_PREVIEW_LIMIT = 3`) show recent/running activity
//   with concise verb-object labels, unified consecutive generic-command grouping (single stable key + digit roll),
//   a temporary trailing reasoning slot (latest non-empty line, retained until replaced by the next substantive step),
//   and concurrent running keep-alive.
// Pure (no NSH imports) so `node:test` covers every state transition, grouping boundary, and motion diff case.
import type { Item, RuntimeRequestRecord, ToolCall } from "@suco/protocol/client";
import { unwrapShellCommand } from "@suco/shared";
import { type ActivityActionKind, type ClassifiedToolAction, classifyToolActivity } from "./activityClassifier.ts";
import { type EpisodeStep, latestReasoningLine, toolRunning } from "./conversation.ts";
import { tr, trPlural } from "./i18n.ts";
import {
  commandRunningCountDisplay,
  isGenericCommandTool,
  type LiveHeadlineDisplay,
  plainHeadlineDisplay,
  type ToolIconKind,
  type ToolLabelOptions,
} from "./toolDisplay.ts";

export type { LiveHeadlineDisplay };

/** Maximum number of dynamic activity preview rows shown beneath a live episode header. */
export const LIVE_ACTIVITY_PREVIEW_LIMIT = 3;

/** Fixed layout geometry (pt) for each live activity preview row (aligned to expanded `EPISODE_STEP`). */
export const LIVE_PREVIEW_ROW_HEIGHT = 20;
export const LIVE_PREVIEW_ROW_GAP = 2;
export const LIVE_PREVIEW_ROW_PITCH = LIVE_PREVIEW_ROW_HEIGHT + LIVE_PREVIEW_ROW_GAP;
export const LIVE_PREVIEW_GROW_OFFSET = 6;
export const LIVE_PREVIEW_LOCAL_OFFSET = 7;

/** Shared cubic-bezier easing curve (`ease-out-strong`) for live preview motion and interruption inheritance. */
export const LIVE_PREVIEW_EASING_BEZIER = [0.23, 1, 0.32, 1] as const;

function cubicBezierSample(t: number, p1: number, p2: number): number {
  const u = 1 - t;
  return 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t;
}

function cubicBezierSlope(t: number, p1: number, p2: number): number {
  const u = 1 - t;
  return 3 * u * u * p1 + 6 * u * t * (p2 - p1) + 3 * t * t * (1 - p2);
}

/**
 * Evaluates `LIVE_PREVIEW_EASING_BEZIER` at normalized time `t` (clamped to `[0, 1]`), returning eased progress
 * clamped to `[0, 1]` for computing exact mid-flight interruption positions/opacities.
 */
export function evaluateLivePreviewEasing(t: number): number {
  if (!Number.isFinite(t) || t <= 0) return 0;
  if (t >= 1) return 1;
  const [x1, y1, x2, y2] = LIVE_PREVIEW_EASING_BEZIER;
  let lo = 0;
  let hi = 1;
  let u = t;
  for (let i = 0; i < 8; i++) {
    const x = cubicBezierSample(u, x1, x2) - t;
    if (Math.abs(x) < 1e-6) break;
    if (x < 0) lo = u;
    else hi = u;
    const dx = cubicBezierSlope(u, x1, x2);
    if (Math.abs(dx) > 1e-6) {
      const next = u - x / dx;
      u = next > lo && next < hi ? next : (lo + hi) * 0.5;
    } else {
      u = (lo + hi) * 0.5;
    }
  }
  const y = cubicBezierSample(u, y1, y2);
  return Math.max(0, Math.min(1, y));
}

/** Non-previewed substantive activity marker (e.g. a completed resource-bearing tool moved to `outsideAfter`). */
export interface LiveActivityBoundary {
  readonly kind: "external_boundary";
  readonly key: string;
}

export type LiveActivityInputStep = EpisodeStep | LiveActivityBoundary;

/** Projection context retained for 16ms streaming reasoning hot-patches so slow-path rebuilds match full `buildRows`. */
export interface LivePreviewPatchContext {
  readonly timeline: readonly LiveActivityInputStep[];
  readonly blockedToolKeys: ReadonlySet<string>;
  /** `live_reasoning` step keys chronologically after the last substantive boundary (eligible for preview updates). */
  readonly eligibleReasoningKeys: ReadonlySet<string>;
}

/** Total height (pt) of the live activity preview container for `count` visible rows (`0 -> 0, 1 -> 20, 2 -> 42, 3 -> 64`). */
export function livePreviewHeight(count: number): number {
  if (count <= 0) return 0;
  return count * LIVE_PREVIEW_ROW_HEIGHT + (count - 1) * LIVE_PREVIEW_ROW_GAP;
}

/** Visual mode of the live episode header. */
export type ActivityMode = "thinking" | "working" | "waiting";

export type LiveActivityAction = ActivityActionKind | "working";

export type LiveActivityPreviewIcon = ToolIconKind | "inProgress";

export type LiveActivityPreviewStatus = "running" | "completed" | "failed" | "declined" | "interrupted";

export interface LiveActivityPreviewCountDisplay {
  readonly before: string;
  readonly count: number;
  readonly countText: string;
  readonly after: string;
  readonly text: string;
}

/** One row in the collapsed live episode activity preview (max 3). */
export interface LiveActivityPreviewEntry {
  /** Stable identity across frames (drives identity-based row motion & command digit roll). */
  readonly key: string;
  readonly kind: "tool" | "command_group" | "reasoning";
  readonly icon: LiveActivityPreviewIcon;
  /** Concise verb-object label (unchanged between running and completed). */
  readonly label: string;
  /** Structured count parts for merged consecutive generic commands (count >= 2). */
  readonly countDisplay?: LiveActivityPreviewCountDisplay;
  readonly status: LiveActivityPreviewStatus;
  /** Short restrained status note shown only for abnormal tool outcomes (`failed` / `declined` / `interrupted`). */
  readonly statusLabel: string | null;
  /** Underlying `live_reasoning` / `reasoning` step key (used by 16ms hot-patches). */
  readonly reasoningStepKey?: string;
}

/** Provider-agnostic live activity IR consumed directly by `EpisodeRow`. */
export interface LiveEpisodeActivity {
  readonly mode: ActivityMode;
  readonly action: LiveActivityAction;
  /** Explicit step identity driving a special header (e.g. running delegate tool key), or `null`. */
  readonly sourceId: string | null;
  /** Single localized structured display for the header. */
  readonly display: LiveHeadlineDisplay;
  /** Plain headline string, always equal to `display.text`. */
  readonly headline: string;
  /** Number of currently actively executing tools (excluding tools blocked on pending user approval). */
  readonly runningCount: number;
  /** Whether the active indicator should animate. */
  readonly spinning: boolean;
  /** Up to 3 visible live activity preview rows beneath the header. */
  readonly preview: readonly LiveActivityPreviewEntry[];
  /** Retained timeline & approval filter context for 16ms streaming reasoning hot-patches. */
  readonly previewContext?: LivePreviewPatchContext;
}

export interface LiveActivityProjectionContext {
  readonly hasActivelyRunningTurn: boolean;
  /**
   * Whether this episode may synthesize an idle `"正在处理"` indicator when no tool is currently running.
   * Defaults to `hasActivelyRunningTurn`; set to `false` when the active turn already reached a terminal intent
   * (e.g. recorded `phase: "final"` or finished manual `/compact`) or an independent maintenance row holds focus.
   */
  readonly allowIdleWorking?: boolean;
  /**
   * Whether this episode may synthesize an idle `"等待委派回复"` indicator when no tool is currently running.
   * Defaults to `true`; set to `false` when an independent active maintenance milestone currently owns focus.
   */
  readonly allowIdleWaiting?: boolean;
  readonly runningTaskCount: number;
  readonly pendingTaskCount: number;
  readonly hasStreamingReply: boolean;
  readonly hasStreamingCommentary: boolean;
  readonly hasPendingRequest: boolean;
  /** Tool payloads of pending `tool_approval` requests owned by this episode (still waiting in ComposerDock). */
  readonly pendingApprovalTools?: readonly ToolCall[];
  readonly fallbackSummary: () => string;
  readonly labelOptions?: ToolLabelOptions;
}

type ToolStep = Extract<EpisodeStep, { kind: "tool" }>;

function waitingDelegationsLabel(count: number): string {
  return count > 1
    ? trPlural("conversation.waitingDelegations.one", "conversation.waitingDelegations.other", count)
    : tr("conversation.waitingDelegation");
}

/** Structural identity check between a running tool step and a pending ComposerDock `tool_approval` request. */
export function matchesPendingApprovalTool(tool: ToolCall, pendingTool: ToolCall): boolean {
  if (tool.kind !== pendingTool.kind) return false;
  switch (tool.kind) {
    case "command": {
      const p = pendingTool as Extract<ToolCall, { kind: "command" }>;
      return unwrapShellCommand(tool.command) === unwrapShellCommand(p.command);
    }
    case "file_change": {
      const p = pendingTool as Extract<ToolCall, { kind: "file_change" }>;
      return (
        tool.changes.length === p.changes.length &&
        tool.changes.every((c, i) => c.path === p.changes[i]!.path && c.change === p.changes[i]!.change)
      );
    }
    case "mcp": {
      const p = pendingTool as Extract<ToolCall, { kind: "mcp" }>;
      return tool.server === p.server && tool.tool === p.tool;
    }
    case "web_search":
      return tool.query === (pendingTool as Extract<ToolCall, { kind: "web_search" }>).query;
    case "other":
      return tool.name === (pendingTool as Extract<ToolCall, { kind: "other" }>).name;
  }
}

function itemsOverlap(a: Pick<Item, "createdAt" | "updatedAt">, b: Pick<Item, "createdAt" | "updatedAt">): boolean {
  return Math.max(a.createdAt, b.createdAt) < Math.min(a.updatedAt, b.updatedAt);
}

function prevOverlapsRunning(prev: Pick<Item, "createdAt" | "updatedAt">, running: Pick<Item, "createdAt">): boolean {
  return prev.createdAt < prev.updatedAt && running.createdAt < prev.updatedAt;
}

/**
 * Flags items in a contiguous generic-command run whose execution intervals overlapped any other item in the run.
 * Uses an open-interval sweep so long sequential runs execute in O(n) with no arbitrary cap.
 */
function findConcurrentFlags(run: readonly ToolStep[]): boolean[] {
  const concurrent = Array.from({ length: run.length }, () => false);
  const open: number[] = [];
  for (let i = 0; i < run.length; i++) {
    const cur = run[i]!.item;
    let write = 0;
    for (let k = 0; k < open.length; k++) {
      const j = open[k]!;
      const prev = run[j]!.item;
      if (itemsOverlap(prev, cur)) {
        concurrent[j] = true;
        concurrent[i] = true;
      }
      if (prev.updatedAt > cur.createdAt) {
        open[write++] = j;
      }
    }
    open.length = write;
    if (cur.createdAt < cur.updatedAt) {
      open.push(i);
    }
  }
  return concurrent;
}

/**
 * Overlap sweep for live preview generic-command runs containing completed and/or actively running commands:
 * - Two completed commands: `itemsOverlap`
 * - Completed followed by running: `prevOverlapsRunning`
 * - Running followed by any later command (running or completed): always concurrent
 */
function findPreviewConcurrentFlags(run: readonly { step: ToolStep; running: boolean }[]): boolean[] {
  const concurrent = Array.from({ length: run.length }, () => false);
  const open: number[] = [];
  for (let i = 0; i < run.length; i++) {
    const cur = run[i]!;
    let write = 0;
    for (let k = 0; k < open.length; k++) {
      const j = open[k]!;
      const prev = run[j]!;
      const overlaps = prev.running
        ? true
        : cur.running
          ? prevOverlapsRunning(prev.step.item, cur.step.item)
          : itemsOverlap(prev.step.item, cur.step.item);
      if (overlaps) {
        concurrent[j] = true;
        concurrent[i] = true;
      }
      if (prev.running || prev.step.item.updatedAt > cur.step.item.createdAt) {
        open[write++] = j;
      }
    }
    open.length = write;
    if (cur.running || cur.step.item.createdAt < cur.step.item.updatedAt) {
      open.push(i);
    }
  }
  return concurrent;
}

/**
 * Shared predicate for a completed generic shell command eligible for historical merging and live sequential
 * counting: must be a completed generic command with no approval record and no attached resources/images.
 */
export function isMergeableCompletedGenericCommand(step: EpisodeStep): step is ToolStep {
  if (step.kind !== "tool") return false;
  if (step.approval !== undefined) return false;
  if (step.item.resources && step.item.resources.length > 0) return false;
  if (step.item.status !== "completed") return false;
  if (toolRunning(step.item, step.approval)) return false;
  return isGenericCommandTool(step.item.tool);
}

/**
 * Shared predicate for an actively running generic shell command eligible for live sequential grouping:
 * must be a running generic command with no approval record and no attached resources/images.
 */
export function isLiveGenericCommandStep(step: EpisodeStep): step is ToolStep {
  if (step.kind !== "tool") return false;
  if (step.approval !== undefined) return false;
  if (step.item.resources && step.item.resources.length > 0) return false;
  if (!toolRunning(step.item, step.approval)) return false;
  return isGenericCommandTool(step.item.tool);
}

/**
 * Merges consecutive completed, non-overlapping, approval-free, image-free generic commands in a flattened episode
 * step list into `command_group` steps while preserving every original tool step intact.
 */
export function mergeGenericCommandSteps(steps: readonly EpisodeStep[]): EpisodeStep[] {
  if (steps.length < 2) return steps.slice();
  const out: EpisodeStep[] = [];
  let run: ToolStep[] = [];

  const flushRun = () => {
    if (run.length === 0) return;
    if (run.length === 1) {
      out.push(run[0]!);
      run = [];
      return;
    }
    const concurrent = findConcurrentFlags(run);
    let sub: ToolStep[] = [];
    const flushSub = () => {
      if (sub.length === 0) return;
      if (sub.length === 1) {
        out.push(sub[0]!);
      } else {
        out.push({
          kind: "command_group",
          key: `cmdgroup:${sub[0]!.key}`,
          items: sub,
        });
      }
      sub = [];
    };
    for (let i = 0; i < run.length; i++) {
      if (concurrent[i]) {
        flushSub();
        out.push(run[i]!);
      } else {
        sub.push(run[i]!);
      }
    }
    flushSub();
    run = [];
  };

  for (const step of steps) {
    if (isMergeableCompletedGenericCommand(step)) {
      run.push(step);
      continue;
    }
    flushRun();
    out.push(step);
  }
  flushRun();
  return out;
}

/**
 * Computes the 1-based sequential ordinal of the single currently running generic command at `runningIndex`
 * using the exact same grouping & concurrency rules as `mergeGenericCommandSteps`.
 * Returns `null` when the step is not an eligible generic command or overlapped a preceding command.
 */
export function liveGenericCommandOrdinal(steps: readonly EpisodeStep[], runningIndex: number): number | null {
  const cur = steps[runningIndex];
  if (!cur || !isLiveGenericCommandStep(cur)) return null;

  const preceding: ToolStep[] = [];
  for (let i = runningIndex - 1; i >= 0; i--) {
    const step = steps[i]!;
    if (step.kind === "command_group") {
      for (let j = step.items.length - 1; j >= 0; j--) preceding.push(step.items[j]!);
    } else if (isMergeableCompletedGenericCommand(step)) {
      preceding.push(step);
    } else {
      break;
    }
  }
  if (preceding.length === 0) return 1;

  preceding.reverse();
  for (const prev of preceding) {
    if (prevOverlapsRunning(prev.item, cur.item)) return null;
  }

  const concurrent = findConcurrentFlags(preceding);
  let sequentialBefore = 0;
  for (let i = preceding.length - 1; i >= 0; i--) {
    if (concurrent[i]) break;
    sequentialBefore++;
  }
  return sequentialBefore + 1;
}

function stepToolStatus(
  item: Extract<Item, { kind: "tool_call" }>,
  approval?: RuntimeRequestRecord,
): LiveActivityPreviewStatus {
  if (item.status !== "running") return item.status;
  if (!approval || approval.status === "pending") return "running";
  if (approval.status !== "answered") return "interrupted";
  return approval.answer?.kind === "approve" ? "running" : "declined";
}

function abnormalToolStatusLabel(status: LiveActivityPreviewStatus): string | null {
  switch (status) {
    case "failed":
      return tr("session.toolStatus.failed");
    case "declined":
      return tr("session.toolStatus.declined");
    case "interrupted":
      return tr("session.toolStatus.interrupted");
    default:
      return null;
  }
}

/**
 * Selects up to `limit` preview entries from chronological `entries`, keeping actively running entries alive so a
 * long-running parallel tool is never pushed out by subsequent quick completed reads, then restoring chronological order.
 */
export function selectLiveActivityPreview(
  entries: readonly LiveActivityPreviewEntry[],
  limit = LIVE_ACTIVITY_PREVIEW_LIMIT,
): LiveActivityPreviewEntry[] {
  if (limit <= 0 || entries.length === 0) return [];
  if (entries.length <= limit) return entries.slice();

  const runningIndices: number[] = [];
  const settledIndices: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.status === "running") runningIndices.push(i);
    else settledIndices.push(i);
  }

  if (runningIndices.length >= limit) {
    return runningIndices.slice(-limit).map((idx) => entries[idx]!);
  }
  const chosen = [...runningIndices, ...settledIndices.slice(-(limit - runningIndices.length))];
  chosen.sort((a, b) => a - b);
  return chosen.map((idx) => entries[idx]!);
}

export interface BuildLivePreviewOptions {
  /** Keys of running tools currently blocked on a pending ComposerDock approval (not treated as running). */
  readonly blockedToolKeys?: ReadonlySet<string>;
  readonly labelOptions?: ToolLabelOptions;
}

function isSubstantiveActivityStep(step: LiveActivityInputStep): boolean {
  return step.kind === "tool" || step.kind === "command_group" || step.kind === "external_boundary";
}

/**
 * Projects raw (or pre-merged) `EpisodeStep[]` into at most 3 `LiveActivityPreviewEntry` items:
 * - Flattens any `command_group` steps and regroups contiguous non-overlapping generic commands (completed + running)
 *   under a single stable key (`first.key`) with `tools.command.runningCount` (`countDisplay` for count >= 2).
 * - Uses concise verb-object labels (`classifyToolActivity(tool).detailLabel`) that stay unchanged on completion.
 * - Includes at most 1 temporary reasoning entry (latest non-empty line, never empty) while streaming or retained
 *   immediately after reasoning finishes until the next substantive step replaces it.
 */
export function buildLiveActivityPreview(
  steps: readonly LiveActivityInputStep[],
  options: BuildLivePreviewOptions = {},
): LiveActivityPreviewEntry[] {
  if (steps.length === 0) return [];

  const flatSteps: LiveActivityInputStep[] = [];
  for (const step of steps) {
    if (step.kind === "command_group") {
      for (const inner of step.items) flatSteps.push(inner);
    } else {
      flatSteps.push(step);
    }
  }

  const blockedToolKeys = options.blockedToolKeys;
  const labelOptions = options.labelOptions;

  let lastSubstantiveIdx = -1;
  for (let i = 0; i < flatSteps.length; i++) {
    if (isSubstantiveActivityStep(flatSteps[i]!)) {
      lastSubstantiveIdx = i;
    }
  }

  // Unified temporary reasoning slot rule: only reasoning AFTER the last substantive activity
  // (`tool` / `external_boundary`) is eligible. Scan backwards from the tail down to `lastSubstantiveIdx + 1`
  // and pick the first entry with a readable latest line, so earlier unclosed `live_reasoning` steps cannot jump
  // back after tools and newly opened empty reasoning does not clear a preceding readable summary prematurely.
  let activeReasoningIdx = -1;
  let activeReasoningText: string | null = null;
  let activeReasoningRunning = false;
  for (let i = flatSteps.length - 1; i > lastSubstantiveIdx; i--) {
    const step = flatSteps[i]!;
    if (step.kind === "live_reasoning") {
      const line = latestReasoningLine(step.live.text);
      if (line !== null) {
        activeReasoningIdx = i;
        activeReasoningText = line;
        activeReasoningRunning = true;
        break;
      }
    } else if (step.kind === "reasoning") {
      const line = latestReasoningLine(step.item.text);
      if (line !== null) {
        activeReasoningIdx = i;
        activeReasoningText = line;
        activeReasoningRunning = false;
        break;
      }
    }
  }

  const candidates: LiveActivityPreviewEntry[] = [];
  let cmdRun: Array<{ step: ToolStep; running: boolean }> = [];

  const emitSingleTool = (step: ToolStep) => {
    const classified = classifyToolActivity(step.item.tool, labelOptions);
    const status = stepToolStatus(step.item, step.approval);
    candidates.push({
      key: step.key,
      kind: "tool",
      icon: classified.icon,
      label: classified.detailLabel,
      status,
      statusLabel: abnormalToolStatusLabel(status),
    });
  };

  const flushCmdRun = () => {
    if (cmdRun.length === 0) return;
    if (cmdRun.length === 1) {
      emitSingleTool(cmdRun[0]!.step);
      cmdRun = [];
      return;
    }
    const concurrent = findPreviewConcurrentFlags(cmdRun);
    let sub: Array<{ step: ToolStep; running: boolean }> = [];
    const flushSub = () => {
      if (sub.length === 0) return;
      if (sub.length === 1) {
        emitSingleTool(sub[0]!.step);
      } else {
        const count = sub.length;
        const countDisplay = commandRunningCountDisplay(count);
        const label =
          countDisplay?.text ?? trPlural("tools.command.runningCount.one", "tools.command.runningCount.other", count);
        const isRunning = sub.some((entry) => entry.running);
        candidates.push({
          // Anchor on the first command's key so 1 -> 2 -> 3 commands keep one stable identity with zero row jump.
          key: sub[0]!.step.key,
          kind: "command_group",
          icon: "terminal",
          label,
          ...(countDisplay
            ? {
                countDisplay: {
                  before: countDisplay.before,
                  count: countDisplay.count,
                  countText: countDisplay.countText,
                  after: countDisplay.after,
                  text: countDisplay.text,
                },
              }
            : {}),
          status: isRunning ? "running" : "completed",
          statusLabel: null,
        });
      }
      sub = [];
    };
    for (let i = 0; i < cmdRun.length; i++) {
      if (concurrent[i]) {
        flushSub();
        emitSingleTool(cmdRun[i]!.step);
      } else {
        sub.push(cmdRun[i]!);
      }
    }
    flushSub();
    cmdRun = [];
  };

  for (let i = 0; i < flatSteps.length; i++) {
    const step = flatSteps[i]!;
    if (step.kind === "external_boundary") {
      flushCmdRun();
      continue;
    }
    if (step.kind === "tool") {
      // Tools waiting on a pending ComposerDock approval break command runs and stay out of the live preview.
      if (blockedToolKeys?.has(step.key)) {
        flushCmdRun();
        continue;
      }
      const completedGeneric: boolean = isMergeableCompletedGenericCommand(step);
      if (completedGeneric) {
        cmdRun.push({ step, running: false });
        continue;
      }
      const liveGeneric: boolean = isLiveGenericCommandStep(step);
      if (liveGeneric) {
        cmdRun.push({ step, running: true });
        continue;
      }
      flushCmdRun();
      emitSingleTool(step);
      continue;
    }

    flushCmdRun();

    if (i === activeReasoningIdx && activeReasoningText !== null) {
      candidates.push({
        key: `live-reasoning:${step.key}`,
        kind: "reasoning",
        icon: "inProgress",
        label: activeReasoningText,
        status: activeReasoningRunning ? "running" : "completed",
        statusLabel: null,
        reasoningStepKey: step.key,
      });
    }
  }

  flushCmdRun();
  return selectLiveActivityPreview(candidates, LIVE_ACTIVITY_PREVIEW_LIMIT);
}

function makePreviewPatchContext(
  steps: readonly LiveActivityInputStep[],
  blockedToolKeys: ReadonlySet<string>,
): LivePreviewPatchContext {
  // Normalize streaming-mutable fields (`tool.liveOutput` and `live_reasoning.live.text`) so `previewContext`
  // stays structurally invariant across 16ms streaming deltas; slow-path hot-patches hydrate live reasoning from
  // the current `steps` array and incoming delta text.
  const timeline: LiveActivityInputStep[] = steps.map((step) => {
    if (step.kind === "tool") {
      return step.liveOutput === null ? step : { ...step, liveOutput: null };
    }
    if (step.kind === "command_group") {
      return {
        ...step,
        items: step.items.map((inner) => (inner.liveOutput === null ? inner : { ...inner, liveOutput: null })),
      };
    }
    if (step.kind === "live_reasoning") {
      return { ...step, live: { ...step.live, text: "" } };
    }
    return step;
  });
  let lastSubstantiveIdx = -1;
  for (let i = 0; i < steps.length; i++) {
    if (isSubstantiveActivityStep(steps[i]!)) lastSubstantiveIdx = i;
  }
  const eligibleReasoningKeys = new Set<string>();
  for (let i = lastSubstantiveIdx + 1; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.kind === "live_reasoning") eligibleReasoningKeys.add(step.key);
  }
  return { timeline, blockedToolKeys, eligibleReasoningKeys };
}

function makeActivity(
  fields: Omit<LiveEpisodeActivity, "headline"> & { display: LiveHeadlineDisplay },
): LiveEpisodeActivity {
  return { ...fields, headline: fields.display.text };
}

/**
 * Projects a live episode's flat steps and turn context into the provider-agnostic `LiveEpisodeActivity` IR:
 * - Regular active work (thinking, tools, inter-step gaps): stable header "正在处理" + up to 3 preview rows.
 * - Delegation waiting: "等待委派回复" / "等待 N 条委派回复" with empty preview.
 * - Paused / streaming reply / pending approval / commentary / inactive: fallback summary + empty preview.
 */
export function projectLiveEpisodeActivity(
  steps: readonly LiveActivityInputStep[],
  ctx: LiveActivityProjectionContext,
): LiveEpisodeActivity {
  const candidateRunningTools: Array<{
    index: number;
    step: ToolStep;
    classified: ClassifiedToolAction;
  }> = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.kind === "tool" && toolRunning(step.item, step.approval)) {
      candidateRunningTools.push({
        index: i,
        step,
        classified: classifyToolActivity(step.item.tool, ctx.labelOptions),
      });
    }
  }

  // Exclude tools waiting on a pending ComposerDock `tool_approval` so they never show as executing.
  const unmatchedPendingApprovals = [...(ctx.pendingApprovalTools ?? [])];
  const blockedToolKeys = new Set<string>();
  const activeRunningTools = candidateRunningTools.filter(({ step }) => {
    if (step.approval?.status === "answered" && step.approval.answer?.kind === "approve") return true;
    if (unmatchedPendingApprovals.length === 0) return true;
    const matchIdx = unmatchedPendingApprovals.findIndex((pendingTool) =>
      matchesPendingApprovalTool(step.item.tool, pendingTool),
    );
    if (matchIdx >= 0) {
      unmatchedPendingApprovals.splice(matchIdx, 1);
      blockedToolKeys.add(step.key);
      return false;
    }
    return true;
  });
  const runningTools =
    unmatchedPendingApprovals.length > 0 &&
    activeRunningTools.length === 1 &&
    activeRunningTools[0]!.step.approval === undefined &&
    unmatchedPendingApprovals.some((pendingTool) => pendingTool.kind === activeRunningTools[0]!.step.item.tool.kind)
      ? (blockedToolKeys.add(activeRunningTools[0]!.step.key), [])
      : activeRunningTools;

  const runningCount = runningTools.length;
  if (runningTools.length > 0) {
    const last = runningTools.at(-1)!;
    const spinning = ctx.hasActivelyRunningTurn || ctx.runningTaskCount > 0;
    if (last.classified.action === "delegate") {
      const runningDelegates =
        runningTools.filter((t) => t.classified.action === "delegate").length + ctx.runningTaskCount;
      return makeActivity({
        mode: "waiting",
        action: "delegate",
        sourceId: last.step.key,
        display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(Math.max(1, runningDelegates))),
        runningCount,
        spinning,
        preview: [],
      });
    }
    const preview = spinning
      ? buildLiveActivityPreview(steps, {
          blockedToolKeys,
          labelOptions: ctx.labelOptions,
        })
      : [];
    return makeActivity({
      mode: "working",
      action: "working",
      sourceId: null,
      display: plainHeadlineDisplay("working", tr("conversation.working")),
      runningCount,
      spinning,
      preview,
      ...(spinning ? { previewContext: makePreviewPatchContext(steps, blockedToolKeys) } : {}),
    });
  }

  const allowIdleWaiting = ctx.allowIdleWaiting ?? true;

  if (ctx.hasStreamingReply) {
    if (allowIdleWaiting && ctx.runningTaskCount > 0) {
      return makeActivity({
        mode: "waiting",
        action: "delegate",
        sourceId: null,
        display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.runningTaskCount)),
        runningCount: 0,
        spinning: true,
        preview: [],
      });
    }
    return makeActivity({
      mode: "working",
      action: "working",
      sourceId: null,
      display: plainHeadlineDisplay("summary", ctx.fallbackSummary()),
      runningCount: 0,
      spinning: false,
      preview: [],
    });
  }

  if (ctx.hasPendingRequest) {
    if (allowIdleWaiting && ctx.runningTaskCount > 0) {
      return makeActivity({
        mode: "waiting",
        action: "delegate",
        sourceId: null,
        display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.runningTaskCount)),
        runningCount: 0,
        spinning: true,
        preview: [],
      });
    }
    return makeActivity({
      mode: "working",
      action: "working",
      sourceId: null,
      display: plainHeadlineDisplay("summary", ctx.fallbackSummary()),
      runningCount: 0,
      spinning: false,
      preview: [],
    });
  }

  if (ctx.hasStreamingCommentary) {
    if (allowIdleWaiting && ctx.runningTaskCount > 0) {
      return makeActivity({
        mode: "waiting",
        action: "delegate",
        sourceId: null,
        display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.runningTaskCount)),
        runningCount: 0,
        spinning: true,
        preview: [],
      });
    }
    return makeActivity({
      mode: "working",
      action: "working",
      sourceId: null,
      display: plainHeadlineDisplay("summary", ctx.fallbackSummary()),
      runningCount: 0,
      spinning: false,
      preview: [],
    });
  }

  if (ctx.allowIdleWorking ?? ctx.hasActivelyRunningTurn) {
    return makeActivity({
      mode: "working",
      action: "working",
      sourceId: null,
      display: plainHeadlineDisplay("working", tr("conversation.working")),
      runningCount: 0,
      spinning: true,
      preview: buildLiveActivityPreview(steps, {
        blockedToolKeys,
        labelOptions: ctx.labelOptions,
      }),
      previewContext: makePreviewPatchContext(steps, blockedToolKeys),
    });
  }

  if (allowIdleWaiting && ctx.runningTaskCount > 0) {
    return makeActivity({
      mode: "waiting",
      action: "delegate",
      sourceId: null,
      display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.runningTaskCount)),
      runningCount: 0,
      spinning: true,
      preview: [],
    });
  }

  if (allowIdleWaiting && ctx.pendingTaskCount > 0) {
    return makeActivity({
      mode: "waiting",
      action: "delegate",
      sourceId: null,
      display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.pendingTaskCount)),
      runningCount: 0,
      spinning: false,
      preview: [],
    });
  }

  return makeActivity({
    mode: "working",
    action: "working",
    sourceId: null,
    display: plainHeadlineDisplay("summary", ctx.fallbackSummary()),
    runningCount: 0,
    spinning: false,
    preview: [],
  });
}

function sameCountDisplay(
  a: LiveActivityPreviewCountDisplay | undefined,
  b: LiveActivityPreviewCountDisplay | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.before === b.before && a.count === b.count && a.after === b.after && a.text === b.text;
}

function samePreviewEntry(a: LiveActivityPreviewEntry, b: LiveActivityPreviewEntry): boolean {
  return (
    a.key === b.key &&
    a.kind === b.kind &&
    a.icon === b.icon &&
    a.label === b.label &&
    a.status === b.status &&
    a.statusLabel === b.statusLabel &&
    a.reasoningStepKey === b.reasoningStepKey &&
    sameCountDisplay(a.countDisplay, b.countDisplay)
  );
}

function samePreviewList(a: readonly LiveActivityPreviewEntry[], b: readonly LiveActivityPreviewEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!samePreviewEntry(a[i]!, b[i]!)) return false;
  }
  return true;
}

function hydrateReasoningTimeline(
  baseTimeline: readonly LiveActivityInputStep[],
  steps: readonly EpisodeStep[],
  stepKey: string,
  text: string,
): LiveActivityInputStep[] {
  const latestLiveByKey = new Map<string, Extract<EpisodeStep, { kind: "live_reasoning" }>>();
  for (const step of steps) {
    if (step.kind === "live_reasoning") latestLiveByKey.set(step.key, step);
  }
  return baseTimeline.map((step) => {
    if (step.kind !== "live_reasoning") return step;
    const latest = latestLiveByKey.get(step.key);
    const sourceLive = latest?.live ?? step.live;
    const desiredText = step.key === stepKey ? text : sourceLive.text;
    const nextLive = sourceLive.text === desiredText ? sourceLive : { ...sourceLive, text: desiredText };
    return { ...step, live: nextLive };
  });
}

/**
 * Updates only the matching `live_reasoning` preview entry during 16ms streaming deltas without touching the
 * stable episode header (`summary` / `headline`). Shares `previewContext` (`timeline` + `blockedToolKeys`) so
 * slow-path rebuilds (empty <-> non-empty transitions, interleaved reasoning) stay 100% identical to `buildRows`.
 */
export function patchLiveActivityPreviewReasoning(
  activity: LiveEpisodeActivity | undefined,
  stepKey: string,
  text: string,
  steps: readonly EpisodeStep[],
  labelOptions?: ToolLabelOptions,
): LiveEpisodeActivity | undefined {
  if (!activity || !activity.spinning || activity.action === "delegate") return activity;
  const nextLine = latestReasoningLine(text);
  const existingIdx = activity.preview.findIndex((entry) => entry.reasoningStepKey === stepKey);
  if (existingIdx >= 0 && nextLine !== null) {
    const existing = activity.preview[existingIdx]!;
    if (existing.label === nextLine) return activity;
    const nextPreview = activity.preview.slice();
    nextPreview[existingIdx] = { ...existing, label: nextLine };
    return { ...activity, preview: nextPreview };
  }
  if (existingIdx < 0 && nextLine === null) return activity;
  if (existingIdx < 0 && activity.previewContext && !activity.previewContext.eligibleReasoningKeys.has(stepKey)) {
    return activity;
  }
  const effectiveTimeline = hydrateReasoningTimeline(activity.previewContext?.timeline ?? steps, steps, stepKey, text);
  const nextPreview = buildLiveActivityPreview(effectiveTimeline, {
    blockedToolKeys: activity.previewContext?.blockedToolKeys,
    labelOptions,
  });
  if (samePreviewList(activity.preview, nextPreview)) return activity;
  return { ...activity, preview: nextPreview };
}

export interface LivePreviewCountRoll {
  readonly outgoing: string;
}

export interface LivePreviewActiveMotion {
  readonly entry: LiveActivityPreviewEntry;
  readonly fromY: number;
  readonly toY: number;
  readonly fromOpacity: number;
  readonly toOpacity: 1;
  readonly countRoll: LivePreviewCountRoll | null;
}

export interface LivePreviewExitingMotion {
  readonly entry: LiveActivityPreviewEntry;
  readonly fromY: number;
  readonly toY: number;
  readonly fromOpacity: number;
  readonly toOpacity: 0;
}

export interface LivePreviewTransitionPlan {
  readonly animated: boolean;
  /** Suggested animation duration in ms (`180` for count-only roll, `200` for row movement/enter/exit). */
  readonly durationMs: number;
  readonly containerFromHeight: number;
  readonly containerToHeight: number;
  readonly active: readonly LivePreviewActiveMotion[];
  readonly exiting: readonly LivePreviewExitingMotion[];
}

export interface LivePreviewInterruptedMotion {
  readonly plan: LivePreviewTransitionPlan;
  /** Eased progress in `[0, 1]` of the interrupted plan at interruption time. */
  readonly progress: number;
}

export const LIVE_PREVIEW_ROW_TRANSITION_MS = 200;
export const LIVE_PREVIEW_COUNT_TRANSITION_MS = 180;

const LIVE_PREVIEW_CARRYOVER_OPACITY_MIN = 0.05;
const LIVE_PREVIEW_MAX_EXITING = LIVE_ACTIVITY_PREVIEW_LIMIT * 2;

function lerp(from: number, to: number, p: number): number {
  return from + (to - from) * p;
}

/**
 * Zero-allocation fast check for whether `prev -> next` needs a structural row motion or in-place command count
 * roll. Returns `false` for pure text/status updates (e.g. 16ms `live_reasoning` deltas) so hot render effects
 * skip allocating `Map`s and transition plans completely.
 */
export function hasLivePreviewTransition(
  prev: readonly LiveActivityPreviewEntry[],
  next: readonly LiveActivityPreviewEntry[],
): boolean {
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.key !== b.key) return true;
    const ac = a.countDisplay;
    const bc = b.countDisplay;
    if (ac && bc && ac.before === bc.before && ac.after === bc.after && ac.count !== bc.count) {
      return true;
    }
  }
  return false;
}

/**
 * Pure identity-based motion diff between two live activity preview windows (`prev` -> `next`), optionally
 * inheriting in-flight positions and opacities from an `interrupted` plan so rapid (<200ms) structural updates
 * stay visually continuous under a single `AnimatedValue`:
 * - Same key, same slot: stationary (`fromY === toY`), optional in-place command digit roll (`180ms`).
 * - Same key, shifted slot: smooth vertical glide `fromY -> toY` (`200ms`).
 * - Entering key:
 *   - Re-entering a key still fading out in `interrupted.plan.exiting`: smoothly reverses from its current `(y, opacity)`.
 *   - Replacing a temporary trailing reasoning entry at the same slot: local fade-in from `+7pt`.
 *   - Growing window (`0 -> 1 -> 2 -> 3`): gentle fade-in from `+6pt`.
 *   - Rolling into a full/shifted window (`4th+` step): slide-in from `+22pt` (`ROW_PITCH`).
 * - Exiting key:
 *   - Temporary trailing reasoning entry replaced/cleared: local fade-out to `-7pt`.
 *   - Top FIFO eviction (`index 0` when survivors shift up or full window rolls): slide-out to `-22pt`.
 *   - Middle eviction (concurrent keep-alive preserved slot 0 and evicted slot 1): local fade-out to `-7pt`.
 *   - Unfinished exiting rows from `interrupted.plan.exiting` with `opacity > 0.05` continue fading to their `toY`
 *     (capped at `LIVE_ACTIVITY_PREVIEW_LIMIT * 2`).
 */
export function diffLiveActivityPreview(
  prev: readonly LiveActivityPreviewEntry[],
  next: readonly LiveActivityPreviewEntry[],
  interrupted?: LivePreviewInterruptedMotion,
): LivePreviewTransitionPlan {
  const prevIndexByKey = new Map<string, number>();
  for (let i = 0; i < prev.length; i++) prevIndexByKey.set(prev[i]!.key, i);

  const nextIndexByKey = new Map<string, number>();
  for (let i = 0; i < next.length; i++) nextIndexByKey.set(next[i]!.key, i);

  const curActiveByKey = new Map<string, { y: number; opacity: number }>();
  const curExitingByKey = new Map<
    string,
    { entry: LiveActivityPreviewEntry; y: number; toY: number; opacity: number }
  >();
  if (interrupted) {
    const p = Math.max(0, Math.min(1, Number.isFinite(interrupted.progress) ? interrupted.progress : 1));
    for (const m of interrupted.plan.active) {
      curActiveByKey.set(m.entry.key, {
        y: lerp(m.fromY, m.toY, p),
        opacity: lerp(m.fromOpacity, m.toOpacity, p),
      });
    }
    for (const m of interrupted.plan.exiting) {
      curExitingByKey.set(m.entry.key, {
        entry: m.entry,
        y: lerp(m.fromY, m.toY, p),
        toY: m.toY,
        opacity: lerp(m.fromOpacity, m.toOpacity, p),
      });
    }
  }

  let anySurvivorShiftedUp = false;
  for (let i = 0; i < next.length; i++) {
    const prevIdx = prevIndexByKey.get(next[i]!.key);
    if (prevIdx !== undefined && i < prevIdx) {
      anySurvivorShiftedUp = true;
      break;
    }
  }

  const exiting: LivePreviewExitingMotion[] = [];
  const exitingKeys = new Set<string>();
  let exitedFromPrev = 0;
  for (let i = 0; i < prev.length; i++) {
    const entry = prev[i]!;
    if (nextIndexByKey.has(entry.key)) continue;
    const inherited = curActiveByKey.get(entry.key) ?? curExitingByKey.get(entry.key);
    const fromY = inherited ? inherited.y : i * LIVE_PREVIEW_ROW_PITCH;
    const fromOpacity = inherited ? inherited.opacity : 1;
    const isTrailingReasoning = entry.kind === "reasoning" && i === prev.length - 1;
    const isTopRollEviction =
      !isTrailingReasoning &&
      i === 0 &&
      (anySurvivorShiftedUp ||
        (prev.length >= LIVE_ACTIVITY_PREVIEW_LIMIT && next.length >= LIVE_ACTIVITY_PREVIEW_LIMIT));
    const toY = isTopRollEviction ? -LIVE_PREVIEW_ROW_PITCH : fromY - LIVE_PREVIEW_LOCAL_OFFSET;
    exiting.push({
      entry,
      fromY,
      toY,
      fromOpacity,
      toOpacity: 0,
    });
    exitingKeys.add(entry.key);
    exitedFromPrev++;
  }

  for (const prevExit of curExitingByKey.values()) {
    if (exiting.length >= LIVE_PREVIEW_MAX_EXITING) break;
    if (nextIndexByKey.has(prevExit.entry.key) || exitingKeys.has(prevExit.entry.key)) continue;
    if (prevExit.opacity <= LIVE_PREVIEW_CARRYOVER_OPACITY_MIN) continue;
    exiting.push({
      entry: prevExit.entry,
      fromY: prevExit.y,
      toY: prevExit.toY,
      fromOpacity: prevExit.opacity,
      toOpacity: 0,
    });
    exitingKeys.add(prevExit.entry.key);
  }

  const active: LivePreviewActiveMotion[] = [];
  for (let i = 0; i < next.length; i++) {
    const entry = next[i]!;
    const toY = i * LIVE_PREVIEW_ROW_PITCH;
    const prevIdx = prevIndexByKey.get(entry.key);
    if (prevIdx !== undefined) {
      const prevEntry = prev[prevIdx]!;
      const inherited = curActiveByKey.get(entry.key) ?? curExitingByKey.get(entry.key);
      const countRoll: LivePreviewCountRoll | null =
        prevEntry.countDisplay &&
        entry.countDisplay &&
        prevEntry.countDisplay.before === entry.countDisplay.before &&
        prevEntry.countDisplay.after === entry.countDisplay.after &&
        prevEntry.countDisplay.count !== entry.countDisplay.count
          ? { outgoing: prevEntry.countDisplay.countText }
          : null;
      active.push({
        entry,
        fromY: inherited ? inherited.y : prevIdx * LIVE_PREVIEW_ROW_PITCH,
        toY,
        fromOpacity: inherited ? inherited.opacity : 1,
        toOpacity: 1,
        countRoll,
      });
      continue;
    }

    // Re-entering an entry that was mid-exit in the interrupted plan: smoothly reverse from its current state.
    const reversed = curActiveByKey.get(entry.key) ?? curExitingByKey.get(entry.key);
    if (reversed) {
      active.push({
        entry,
        fromY: reversed.y,
        toY,
        fromOpacity: reversed.opacity,
        toOpacity: 1,
        countRoll: null,
      });
      continue;
    }

    const displacedAtSlot = prev[i];
    const replacedTrailingReasoning =
      displacedAtSlot !== undefined &&
      displacedAtSlot.kind === "reasoning" &&
      i === prev.length - 1 &&
      !nextIndexByKey.has(displacedAtSlot.key);

    let fromY: number;
    if (replacedTrailingReasoning) {
      fromY = toY + LIVE_PREVIEW_LOCAL_OFFSET;
    } else if (prev.length < LIVE_ACTIVITY_PREVIEW_LIMIT && i >= prev.length) {
      fromY = toY + LIVE_PREVIEW_GROW_OFFSET;
    } else if (exitedFromPrev > 0 && i === next.length - 1) {
      fromY = toY + LIVE_PREVIEW_ROW_PITCH;
    } else {
      fromY = toY + LIVE_PREVIEW_LOCAL_OFFSET;
    }

    active.push({
      entry,
      fromY,
      toY,
      fromOpacity: 0,
      toOpacity: 1,
      countRoll: null,
    });
  }

  const hasRowMotion = exiting.length > 0 || active.some((a) => a.fromY !== a.toY || a.fromOpacity !== a.toOpacity);
  const hasCountRoll = active.some((a) => a.countRoll !== null);
  const animated = hasRowMotion || hasCountRoll;
  const durationMs = hasRowMotion
    ? LIVE_PREVIEW_ROW_TRANSITION_MS
    : hasCountRoll
      ? LIVE_PREVIEW_COUNT_TRANSITION_MS
      : 0;

  return {
    animated,
    durationMs,
    containerFromHeight: livePreviewHeight(prev.length),
    containerToHeight: livePreviewHeight(next.length),
    active,
    exiting,
  };
}
