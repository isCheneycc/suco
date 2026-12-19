// Scheme 2 live activity projection layer (intermediate representation between provider episodes and UI):
// - Consumes normalized `EpisodeStep[]` + `classifyToolActivity`, keeping `EpisodeRow.tsx`
//   completely agnostic of provider identities, tool schemas, and classification heuristics.
// - Separates visual `mode` (`"thinking"` -> ThinkingOrb, `"working"` -> semantic tool icon, `"waiting"` -> ThinkingOrb)
//   from the coarse header `headline` and compact non-interactive 1-3 line live `tail`.
// Pure (no NSH imports) so `node:test` covers every state transition.
import type { Task, ToolCall } from "@suco/protocol";
import { unwrapShellCommand } from "@suco/shared";
import {
  type ActivityActionKind,
  type ClassifiedToolAction,
  classifyToolActivity,
  type ToolActionKind,
} from "./activityClassifier.ts";
import { type EpisodeStep, liveReasoningLabel, toolRunning } from "./conversation.ts";
import { tr, trPlural } from "./i18n.ts";
import type { ToolIconKind, ToolLabelOptions } from "./toolDisplay.ts";
import { callStatus } from "./toolGroups.ts";

/** Visual mode of the live episode header. */
export type ActivityMode = "thinking" | "working" | "waiting";

export type LiveActivityEntryStatus = "running" | "completed" | "failed" | "declined" | "interrupted";

/** Single compact action entry shown in the Scheme 2 live preview tail (at most 3 items). */
export interface LiveActivityEntry {
  readonly key: string;
  readonly action: ToolActionKind;
  readonly icon: ToolIconKind;
  readonly label: string;
  readonly status: LiveActivityEntryStatus;
}

/** Provider-agnostic live activity IR consumed directly by `EpisodeRow`. */
export interface LiveEpisodeActivity {
  readonly mode: ActivityMode;
  readonly action: ActivityActionKind;
  /** Semantic icon rendered when `mode === "working"`; `null` when `ThinkingOrb` should render. */
  readonly icon: ToolIconKind | null;
  /** High-level live status headline (coarse action verb, live reasoning summary, or waiting label). */
  readonly headline: string;
  /** Number of currently actively executing tools (excluding tools blocked on pending user approval). */
  readonly runningCount: number;
  /** Whether the active indicator should animate. */
  readonly spinning: boolean;
  /** Compact recent 1-3 substantive action entries shown below the header while active and collapsed. */
  readonly tail: readonly LiveActivityEntry[];
}

export const LIVE_ACTIVITY_TAIL_LIMIT = 3;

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

function waitingDelegationsLabel(count: number): string {
  return count > 1
    ? trPlural("conversation.waitingDelegations.one", "conversation.waitingDelegations.other", count)
    : tr("conversation.waitingDelegation");
}

function taskEntryStatus(status: Task["status"]): LiveActivityEntryStatus {
  switch (status) {
    case "running":
    case "pending_approval":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "denied":
      return "declined";
    case "interrupted":
    case "cancelled":
      return "interrupted";
  }
}

/** Structural identity check between a running tool step and a pending ComposerDock `tool_approval` request. */
function matchesPendingApprovalTool(tool: ToolCall, pendingTool: ToolCall): boolean {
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

/**
 * Selects up to `maxItems` entries for the Scheme 2 live tail while preserving chronological order:
 * running entries are prioritized so parallel calls stay visible; remaining slots are filled with the most recent
 * completed entries so switching back to thinking keeps recent context visible.
 */
export function selectLiveActivityTail(
  entries: readonly LiveActivityEntry[],
  maxItems = LIVE_ACTIVITY_TAIL_LIMIT,
): LiveActivityEntry[] {
  if (entries.length === 0 || maxItems <= 0) return [];
  const runningIdx: number[] = [];
  const settledIdx: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.status === "running") runningIdx.push(i);
    else settledIdx.push(i);
  }
  const keptRunning = runningIdx.slice(-maxItems);
  const remaining = maxItems - keptRunning.length;
  const keptSettled = remaining > 0 ? settledIdx.slice(-remaining) : [];
  return [...keptRunning, ...keptSettled].toSorted((a, b) => a - b).map((idx) => entries[idx]!);
}

/**
 * Projects a live episode's flat steps and turn context into the provider-agnostic `LiveEpisodeActivity` IR.
 */
export function projectLiveEpisodeActivity(
  steps: readonly EpisodeStep[],
  ctx: LiveActivityProjectionContext,
): LiveEpisodeActivity {
  const entries: LiveActivityEntry[] = [];
  const candidateRunningTools: Array<{
    step: Extract<EpisodeStep, { kind: "tool" }>;
    classified: ClassifiedToolAction;
  }> = [];

  for (const step of steps) {
    if (step.kind === "tool") {
      const classified = classifyToolActivity(step.item.tool, ctx.labelOptions);
      const running = toolRunning(step.item, step.approval);
      const status: LiveActivityEntryStatus = running
        ? "running"
        : callStatus({
            kind: "item",
            key: step.key,
            item: step.item,
            turn: undefined,
            liveOutput: step.liveOutput,
            approval: step.approval,
          });
      entries.push({
        key: step.key,
        action: classified.action,
        icon: classified.icon,
        label: classified.detailLabel,
        status,
      });
      if (running) candidateRunningTools.push({ step, classified });
    } else if (step.kind === "task") {
      entries.push({
        key: step.key,
        action: "delegate",
        icon: "delegate",
        label: step.task.title,
        status: taskEntryStatus(step.task.status),
      });
    }
  }

  // Exclude tools that are waiting on a pending ComposerDock `tool_approval` so they never show as executing.
  const unmatchedPendingApprovals = [...(ctx.pendingApprovalTools ?? [])];
  const activeRunningTools = candidateRunningTools.filter(({ step }) => {
    // Already explicitly approved -> genuinely running in parallel with any other pending prompt.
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
  // Fallback: if a pending tool approval exists and only a single unapproved running tool of the SAME kind exists
  // (e.g. slight command formatting differences between approval payload and started item), avoid misreporting it as
  // executing, while never suppressing an unrelated tool of another kind running in parallel (e.g. Read vs Bash).
  const runningTools =
    unmatchedPendingApprovals.length > 0 &&
    activeRunningTools.length === 1 &&
    activeRunningTools[0]!.step.approval === undefined &&
    unmatchedPendingApprovals.some((pendingTool) => pendingTool.kind === activeRunningTools[0]!.step.item.tool.kind)
      ? []
      : activeRunningTools;

  const runningCount = runningTools.length;
  const showTail =
    !ctx.hasStreamingReply &&
    !ctx.hasPendingRequest &&
    !ctx.hasStreamingCommentary &&
    (runningCount > 0 || ctx.hasActivelyRunningTurn || ctx.runningTaskCount > 0);
  const tail = showTail ? selectLiveActivityTail(entries) : [];

  if (runningTools.length > 0) {
    const last = runningTools.at(-1)!;
    const spinning = ctx.hasActivelyRunningTurn || ctx.runningTaskCount > 0;
    if (last.classified.action === "delegate") {
      const runningDelegates =
        runningTools.filter((t) => t.classified.action === "delegate").length + ctx.runningTaskCount;
      return {
        mode: "waiting",
        action: "delegate",
        icon: null,
        headline: waitingDelegationsLabel(Math.max(1, runningDelegates)),
        runningCount,
        spinning,
        tail,
      };
    }
    return {
      mode: "working",
      action: last.classified.action,
      icon: last.classified.icon,
      headline: last.classified.categoryLabel,
      runningCount,
      spinning,
      tail,
    };
  }

  if (ctx.hasStreamingReply) {
    if (ctx.runningTaskCount > 0) {
      return {
        mode: "waiting",
        action: "delegate",
        icon: null,
        headline: waitingDelegationsLabel(ctx.runningTaskCount),
        runningCount: 0,
        spinning: true,
        tail: [],
      };
    }
    return {
      mode: "thinking",
      action: "thinking",
      icon: null,
      headline: ctx.fallbackSummary(),
      runningCount: 0,
      spinning: false,
      tail: [],
    };
  }

  if (ctx.hasPendingRequest) {
    if (ctx.runningTaskCount > 0) {
      return {
        mode: "waiting",
        action: "delegate",
        icon: null,
        headline: waitingDelegationsLabel(ctx.runningTaskCount),
        runningCount: 0,
        spinning: true,
        tail: [],
      };
    }
    return {
      mode: "thinking",
      action: "thinking",
      icon: null,
      headline: ctx.fallbackSummary(),
      runningCount: 0,
      spinning: false,
      tail: [],
    };
  }

  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!;
    if (step.kind === "live_reasoning") {
      const spinning = ctx.hasActivelyRunningTurn;
      return {
        mode: "thinking",
        action: "thinking",
        icon: null,
        headline: liveReasoningLabel(step.live.text),
        runningCount: 0,
        spinning,
        tail: spinning ? tail : [],
      };
    }
  }

  if (ctx.hasStreamingCommentary) {
    if (ctx.runningTaskCount > 0) {
      return {
        mode: "waiting",
        action: "delegate",
        icon: null,
        headline: waitingDelegationsLabel(ctx.runningTaskCount),
        runningCount: 0,
        spinning: true,
        tail: [],
      };
    }
    return {
      mode: "thinking",
      action: "thinking",
      icon: null,
      headline: ctx.fallbackSummary(),
      runningCount: 0,
      spinning: false,
      tail: [],
    };
  }

  if (ctx.hasActivelyRunningTurn) {
    return {
      mode: "thinking",
      action: "thinking",
      icon: null,
      headline: tr("conversation.thinking"),
      runningCount: 0,
      spinning: true,
      tail,
    };
  }

  if (ctx.runningTaskCount > 0) {
    return {
      mode: "waiting",
      action: "delegate",
      icon: null,
      headline: waitingDelegationsLabel(ctx.runningTaskCount),
      runningCount: 0,
      spinning: true,
      tail,
    };
  }

  if (ctx.pendingTaskCount > 0) {
    return {
      mode: "waiting",
      action: "delegate",
      icon: null,
      headline: waitingDelegationsLabel(ctx.pendingTaskCount),
      runningCount: 0,
      spinning: false,
      tail: [],
    };
  }

  return {
    mode: "thinking",
    action: "thinking",
    icon: null,
    headline: ctx.fallbackSummary(),
    runningCount: 0,
    spinning: false,
    tail: [],
  };
}

/** Keeps the structured `liveActivity.headline` in sync during 16ms streaming `live_reasoning` patches. */
export function patchLiveActivityHeadline(
  activity: LiveEpisodeActivity | undefined,
  headline: string,
): LiveEpisodeActivity | undefined {
  if (!activity || activity.headline === headline) return activity;
  return { ...activity, headline };
}
