// Single-line live activity projection & shared generic-command grouping rules:
// - Consumes normalized `EpisodeStep[]` + `classifyToolActivity`, keeping `EpisodeRow.tsx` completely agnostic of
//   provider identities, tool schemas, and classification heuristics.
// - Emits a single localized structured display (`LiveHeadlineDisplay`) that drives both live transition segments
//   (same-action target swap, action swap, command count digit roll) and plain/search text (`headline === display.text`).
// - Shares the exact generic-command eligibility & concurrency rules between live sequential ordinals
//   ("正在运行第 3 条命令") and historical command merging ("已运行 3 条命令").
// Pure (no NSH imports) so `node:test` covers every state transition and merge boundary.
import type { Item, ToolCall } from "@suco/protocol/client";
import { unwrapShellCommand } from "@suco/shared";
import { type ActivityActionKind, type ClassifiedToolAction, classifyToolActivity } from "./activityClassifier.ts";
import { type EpisodeStep, liveReasoningDisplay, toolRunning } from "./conversation.ts";
import { tr, trPlural } from "./i18n.ts";
import {
  compactionLabel,
  countHeadlineDisplay,
  isGenericCommandTool,
  LIVE_SLOT_MARKER,
  type LiveHeadlineDisplay,
  plainHeadlineDisplay,
  type ToolIconKind,
  type ToolLabelOptions,
} from "./toolDisplay.ts";

export type { LiveHeadlineDisplay };

/** Visual mode of the live episode header. */
export type ActivityMode = "thinking" | "working" | "waiting";

export type LiveActivityAction = ActivityActionKind | "compaction" | "working";

export type LiveActivityIcon = ToolIconKind | "contextCompact";

/** Provider-agnostic single-line live activity IR consumed directly by `EpisodeRow`. */
export interface LiveEpisodeActivity {
  readonly mode: ActivityMode;
  readonly action: LiveActivityAction;
  /** Semantic icon rendered when `mode === "working"` for a concrete activity; `null` when `ThinkingOrb` renders. */
  readonly icon: LiveActivityIcon | null;
  /** Explicit step identity driving this live headline (running tool/compaction/live_reasoning key), or `null`. */
  readonly sourceId: string | null;
  /** Single localized structured display generating both live transition segments and search/a11y text. */
  readonly display: LiveHeadlineDisplay;
  /** Plain headline string, always equal to `display.text`. */
  readonly headline: string;
  /** Number of currently actively executing tools (excluding tools blocked on pending user approval). */
  readonly runningCount: number;
  /** Whether the active indicator should animate. */
  readonly spinning: boolean;
}

export interface LiveActivityProjectionContext {
  readonly hasActivelyRunningTurn: boolean;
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
type CompactionStep = Extract<EpisodeStep, { kind: "compaction" }>;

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
 * Shared predicate for an actively running generic shell command eligible for live sequential ordinal display:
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

function makeActivity(
  fields: Omit<LiveEpisodeActivity, "headline"> & { display: LiveHeadlineDisplay },
): LiveEpisodeActivity {
  return { ...fields, headline: fields.display.text };
}

/**
 * Projects a live episode's flat steps and turn context into the provider-agnostic single-line `LiveEpisodeActivity` IR.
 */
export function projectLiveEpisodeActivity(
  steps: readonly EpisodeStep[],
  ctx: LiveActivityProjectionContext,
): LiveEpisodeActivity {
  const candidateRunningTools: Array<{
    index: number;
    step: ToolStep;
    classified: ClassifiedToolAction;
  }> = [];
  const runningCompactions: Array<{
    index: number;
    step: CompactionStep;
  }> = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.kind === "tool") {
      if (toolRunning(step.item, step.approval)) {
        candidateRunningTools.push({
          index: i,
          step,
          classified: classifyToolActivity(step.item.tool, ctx.labelOptions),
        });
      }
    } else if (step.kind === "compaction" && step.item.status === "running") {
      runningCompactions.push({ index: i, step });
    }
  }

  // Exclude tools waiting on a pending ComposerDock `tool_approval` so they never show as executing.
  const unmatchedPendingApprovals = [...(ctx.pendingApprovalTools ?? [])];
  const activeRunningTools = candidateRunningTools.filter(({ step }) => {
    if (step.approval?.status === "answered" && step.approval.answer?.kind === "approve") return true;
    if (unmatchedPendingApprovals.length === 0) return true;
    const matchIdx = unmatchedPendingApprovals.findIndex((pendingTool) =>
      matchesPendingApprovalTool(step.item.tool, pendingTool),
    );
    if (matchIdx >= 0) {
      unmatchedPendingApprovals.splice(matchIdx, 1);
      return false;
    }
    return true;
  });
  const runningTools =
    unmatchedPendingApprovals.length > 0 &&
    activeRunningTools.length === 1 &&
    activeRunningTools[0]!.step.approval === undefined &&
    unmatchedPendingApprovals.some((pendingTool) => pendingTool.kind === activeRunningTools[0]!.step.item.tool.kind)
      ? []
      : activeRunningTools;

  const runningCount = runningTools.length;
  const activeRunning: Array<
    | { kind: "tool"; index: number; step: ToolStep; classified: ClassifiedToolAction }
    | { kind: "compaction"; index: number; step: CompactionStep }
  > = [
    ...runningTools.map((t) => ({ kind: "tool" as const, ...t })),
    ...runningCompactions.map((c) => ({ kind: "compaction" as const, ...c })),
  ].toSorted((a, b) => a.index - b.index);

  if (activeRunning.length > 0) {
    const last = activeRunning.at(-1)!;
    const spinning = ctx.hasActivelyRunningTurn || ctx.runningTaskCount > 0;
    if (last.kind === "compaction") {
      return makeActivity({
        mode: "working",
        action: "compaction",
        icon: "contextCompact",
        sourceId: last.step.key,
        display: plainHeadlineDisplay("compaction", compactionLabel("running")),
        runningCount,
        spinning,
      });
    }
    if (last.classified.action === "delegate") {
      const runningDelegates =
        runningTools.filter((t) => t.classified.action === "delegate").length + ctx.runningTaskCount;
      return makeActivity({
        mode: "waiting",
        action: "delegate",
        icon: null,
        sourceId: last.step.key,
        display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(Math.max(1, runningDelegates))),
        runningCount,
        spinning,
      });
    }
    let display = last.classified.liveDisplay;
    // Count sequential generic commands only when a single command runs (never count concurrent running commands).
    if (runningTools.length === 1 && last.classified.isGenericCommand) {
      const ordinal = liveGenericCommandOrdinal(steps, last.index);
      if (ordinal !== null && ordinal >= 2) {
        display = countHeadlineDisplay(tr("tools.live.runningCommandNth", { count: LIVE_SLOT_MARKER }), ordinal);
      }
    }
    return makeActivity({
      mode: "working",
      action: last.classified.action,
      icon: last.classified.icon,
      sourceId: last.step.key,
      display,
      runningCount,
      spinning,
    });
  }

  if (ctx.hasStreamingReply) {
    if (ctx.runningTaskCount > 0) {
      return makeActivity({
        mode: "waiting",
        action: "delegate",
        icon: null,
        sourceId: null,
        display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.runningTaskCount)),
        runningCount: 0,
        spinning: true,
      });
    }
    return makeActivity({
      mode: "working",
      action: "working",
      icon: null,
      sourceId: null,
      display: plainHeadlineDisplay("summary", ctx.fallbackSummary()),
      runningCount: 0,
      spinning: false,
    });
  }

  if (ctx.hasPendingRequest) {
    if (ctx.runningTaskCount > 0) {
      return makeActivity({
        mode: "waiting",
        action: "delegate",
        icon: null,
        sourceId: null,
        display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.runningTaskCount)),
        runningCount: 0,
        spinning: true,
      });
    }
    return makeActivity({
      mode: "working",
      action: "working",
      icon: null,
      sourceId: null,
      display: plainHeadlineDisplay("summary", ctx.fallbackSummary()),
      runningCount: 0,
      spinning: false,
    });
  }

  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!;
    if (step.kind === "live_reasoning") {
      return makeActivity({
        mode: "thinking",
        action: "thinking",
        icon: null,
        sourceId: step.key,
        display: liveReasoningDisplay(step.live.text),
        runningCount: 0,
        spinning: ctx.hasActivelyRunningTurn,
      });
    }
  }

  if (ctx.hasStreamingCommentary) {
    if (ctx.runningTaskCount > 0) {
      return makeActivity({
        mode: "waiting",
        action: "delegate",
        icon: null,
        sourceId: null,
        display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.runningTaskCount)),
        runningCount: 0,
        spinning: true,
      });
    }
    return makeActivity({
      mode: "working",
      action: "working",
      icon: null,
      sourceId: null,
      display: plainHeadlineDisplay("summary", ctx.fallbackSummary()),
      runningCount: 0,
      spinning: false,
    });
  }

  if (ctx.hasActivelyRunningTurn) {
    return makeActivity({
      mode: "working",
      action: "working",
      icon: null,
      sourceId: null,
      display: plainHeadlineDisplay("working", tr("conversation.working")),
      runningCount: 0,
      spinning: true,
    });
  }

  if (ctx.runningTaskCount > 0) {
    return makeActivity({
      mode: "waiting",
      action: "delegate",
      icon: null,
      sourceId: null,
      display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.runningTaskCount)),
      runningCount: 0,
      spinning: true,
    });
  }

  if (ctx.pendingTaskCount > 0) {
    return makeActivity({
      mode: "waiting",
      action: "delegate",
      icon: null,
      sourceId: null,
      display: plainHeadlineDisplay("delegate", waitingDelegationsLabel(ctx.pendingTaskCount)),
      runningCount: 0,
      spinning: false,
    });
  }

  return makeActivity({
    mode: "working",
    action: "working",
    icon: null,
    sourceId: null,
    display: plainHeadlineDisplay("summary", ctx.fallbackSummary()),
    runningCount: 0,
    spinning: false,
  });
}

function sameDisplay(a: LiveHeadlineDisplay, b: LiveHeadlineDisplay): boolean {
  if (a.kind !== b.kind || a.actionKey !== b.actionKey || a.text !== b.text) return false;
  if (a.kind === "target" && b.kind === "target") {
    return a.before === b.before && a.target === b.target && a.after === b.after;
  }
  if (a.kind === "count" && b.kind === "count") {
    return a.before === b.before && a.count === b.count && a.after === b.after;
  }
  return true;
}

/** Keeps structured `liveActivity.display` and `headline` in sync during 16ms streaming `live_reasoning` patches. */
export function patchLiveActivityDisplay(
  activity: LiveEpisodeActivity | undefined,
  display: LiveHeadlineDisplay,
): LiveEpisodeActivity | undefined {
  if (!activity || sameDisplay(activity.display, display)) return activity;
  return { ...activity, display, headline: display.text };
}

export type LiveHeadlineTransition = "none" | "action" | "target" | "count";

export interface LiveHeadlineSnapshot {
  readonly episodeId: string;
  readonly live: boolean;
  readonly sourceId: string | null;
  readonly icon: LiveActivityIcon | null;
  readonly display: LiveHeadlineDisplay;
}

/**
 * Classifies how the single-line live activity header should animate from `prev` to `next`:
 * - Resets immediately (`"none"`) across virtual-list `episodeId` recycling or live/settled boundaries.
 * - Never replays swap animations per token for in-place updates on the same `sourceId` & `actionKey`.
 * - `"count"` (~180ms): only the sequential command digit rolls.
 * - `"target"` (~220ms): same action prefix/suffix stay fixed while only the target swaps.
 * - `"action"` (~220ms): full line rolls upward and icon fades in when changed.
 */
export function classifyLiveHeadlineTransition(
  prev: LiveHeadlineSnapshot | null,
  next: LiveHeadlineSnapshot,
): { kind: LiveHeadlineTransition; iconChanged: boolean } {
  if (!prev || prev.episodeId !== next.episodeId || !prev.live || !next.live) {
    return { kind: "none", iconChanged: false };
  }
  if (sameDisplay(prev.display, next.display) && prev.icon === next.icon) {
    return { kind: "none", iconChanged: false };
  }
  const iconChanged = prev.icon !== next.icon;
  if (
    prev.sourceId !== null &&
    prev.sourceId === next.sourceId &&
    prev.display.actionKey === next.display.actionKey &&
    !iconChanged
  ) {
    return { kind: "none", iconChanged: false };
  }
  if (
    prev.display.kind === "count" &&
    next.display.kind === "count" &&
    prev.display.actionKey === next.display.actionKey &&
    prev.display.before === next.display.before &&
    prev.display.after === next.display.after &&
    prev.display.count !== next.display.count
  ) {
    return { kind: "count", iconChanged };
  }
  if (
    prev.display.kind === "target" &&
    next.display.kind === "target" &&
    prev.display.actionKey === next.display.actionKey &&
    prev.display.before === next.display.before &&
    prev.display.after === next.display.after &&
    prev.display.target !== next.display.target
  ) {
    return { kind: "target", iconChanged };
  }
  return { kind: "action", iconChanged };
}
