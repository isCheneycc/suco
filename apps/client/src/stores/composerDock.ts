// Pure state derivation for the 4-layer ComposerDock above the composer input box and checklist summaries.
// Pure (no NSH imports) so node:test can cover every slot, transition, and count rule.
import type {
  ChecklistStep,
  ChecklistStepStatus,
  LiveSession,
  Thread,
  ThreadGoal,
  Turn,
  TurnChecklist,
} from "@suco/protocol";
import { tr, trPlural } from "./i18n.ts";

/** How long after "stop" the dock offers "force stop" without waiting out the Host's own deadline. */
export const OFFER_FORCE_AFTER_MS = 5000;

export interface ChecklistCounts {
  total: number;
  done: number;
  inProgress: number;
  pending: number;
  skipped: number;
  failed: number;
  allCompleted: boolean;
}

export interface ChecklistSummary extends ChecklistCounts {
  /** Primary status driving the collapsed dock bar's leading indicator. */
  leadStatus: ChecklistStepStatus;
  /** Primary single-line label for the collapsed dock bar. */
  label: string;
  /** Optional parallel suffix when more than one step is `in_progress`, e.g. `"等 2 步"`. */
  parallelSuffix: string | null;
  /** Compact ratio text (`"${done}/${total}"`). */
  ratioText: string;
  /** Full count text including optional skipped / failed annotations. */
  countText: string;
  /** Screen-reader label for the collapsed dock bar. */
  collapsedAccessibilityLabel: string;
  /** Progress fill ratio in [0, 1] (`done / total`). */
  progressRatio: number;
  /** True when the mini progress bar should turn green (`allCompleted && failed === 0`). */
  progressComplete: boolean;
}

/** Localized status label for screen readers and step metadata. */
export function stepStatusLabel(status: ChecklistStepStatus): string {
  return tr(`checklist.status.${status}`);
}

/** Screen-reader label for one step row (`<title>，<status>`). */
export function stepAccessibilityLabel(step: ChecklistStep): string {
  return tr("checklist.stepA11y", { title: step.title, status: stepStatusLabel(step.status) });
}

/** Counts checklist steps strictly by status (`done` counts `completed` only). */
export function countChecklistSteps(steps: readonly ChecklistStep[]): ChecklistCounts {
  let done = 0;
  let inProgress = 0;
  let pending = 0;
  let skipped = 0;
  let failed = 0;
  for (const step of steps) {
    switch (step.status) {
      case "completed":
        done += 1;
        break;
      case "in_progress":
        inProgress += 1;
        break;
      case "pending":
        pending += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
      case "failed":
        failed += 1;
        break;
    }
  }
  const total = steps.length;
  return { total, done, inProgress, pending, skipped, failed, allCompleted: total > 0 && done === total };
}

/** Derives collapsed bar copy, indicator status, counts, and accessibility labels for a non-empty checklist. */
export function summarizeChecklist(checklist: TurnChecklist): ChecklistSummary {
  const counts = countChecklistSteps(checklist.steps);
  const { total, done, inProgress, skipped, failed, allCompleted } = counts;

  const firstInProgress = checklist.steps.find((s) => s.status === "in_progress");
  const firstFailed = checklist.steps.find((s) => s.status === "failed");
  const firstPending = checklist.steps.find((s) => s.status === "pending");

  let leadStatus: ChecklistStepStatus;
  let label: string;
  let parallelSuffix: string | null = null;

  if (firstInProgress) {
    leadStatus = "in_progress";
    label = firstInProgress.title;
    if (inProgress > 1) parallelSuffix = tr("checklist.parallelSuffix", { count: inProgress });
  } else if (firstFailed) {
    leadStatus = "failed";
    label = firstFailed.title;
  } else if (firstPending) {
    leadStatus = "pending";
    label = firstPending.title;
  } else if (allCompleted) {
    leadStatus = "completed";
    label = trPlural("checklist.allCompleted.one", "checklist.allCompleted.other", total);
  } else {
    leadStatus = done > 0 ? "completed" : "skipped";
    label = trPlural("checklist.completedRatio.one", "checklist.completedRatio.other", total, { done });
  }

  const joiner = tr("checklist.listJoiner");
  const ratioText = `${done}/${total}`;
  const countParts = [ratioText];
  if (skipped > 0) countParts.push(tr("checklist.skippedShort", { count: skipped }));
  if (failed > 0) countParts.push(tr("checklist.failedShort", { count: failed }));
  const countText = countParts.join(joiner);

  const a11yParts = [
    tr("checklist.a11yTitle"),
    trPlural("checklist.completedRatio.one", "checklist.completedRatio.other", total, { done }),
  ];
  if (skipped > 0) a11yParts.push(tr("checklist.a11ySkipped", { count: skipped }));
  if (failed > 0) a11yParts.push(tr("checklist.a11yFailed", { count: failed }));

  return {
    ...counts,
    leadStatus,
    label,
    parallelSuffix,
    ratioText,
    countText,
    collapsedAccessibilityLabel: a11yParts.join(joiner),
    progressRatio: total > 0 ? done / total : 0,
    progressComplete: allCompleted && failed === 0,
  };
}

/** Suffix and independent right-side failure count for a settled `EpisodeRow` carrying one or more checklists. */
export function episodeChecklistAnnotation(checklists: readonly TurnChecklist[]): {
  suffix: string;
  failedCount: number;
  failedLabel: string | null;
} {
  const allSteps = checklists.flatMap((c) => c.steps);
  const { total, done, skipped, failed, allCompleted } = countChecklistSteps(allSteps);
  const suffix = allCompleted
    ? trPlural("checklist.summaryDone.one", "checklist.summaryDone.other", total)
    : skipped > 0
      ? tr("checklist.summaryRatioSkipped", { done, total, skipped })
      : tr("checklist.summaryRatio", { done, total });
  return {
    suffix,
    failedCount: failed,
    failedLabel: failed > 0 ? trPlural("checklist.failedSteps.one", "checklist.failedSteps.other", failed) : null,
  };
}

/** Header copy for a standalone historical checklist snapshot row on a flat (`!settled && !active`) turn. */
export function flatChecklistHeader(
  checklist: TurnChecklist,
  turnStatus: Turn["status"],
): { summary: string; failedLabel: string | null } {
  const { total, done, skipped, failed, allCompleted } = countChecklistSteps(checklist.steps);
  const failedLabel = failed > 0 ? trPlural("checklist.failedSteps.one", "checklist.failedSteps.other", failed) : null;
  if (turnStatus === "completed") {
    const summary = allCompleted
      ? trPlural("checklist.summaryDone.one", "checklist.summaryDone.other", total)
      : skipped > 0
        ? tr("checklist.summaryRatioSkipped", { done, total, skipped })
        : tr("checklist.summaryRatio", { done, total });
    return { summary, failedLabel };
  }
  const stateLabel = turnStatus === "interrupted" ? tr("checklist.stateInterrupted") : tr("checklist.stateIncomplete");
  return {
    summary: tr("checklist.summaryRatioState", { done, total, state: stateLabel }),
    failedLabel,
  };
}

export interface ComposerDockInput {
  thread: Thread | null;
  activeTurn: Turn | undefined;
  liveSession: LiveSession | undefined;
  now: number;
  /** Reserved for Track 2: pending interactive prompt / question card in the `prompt` slot. */
  hasPrompt?: boolean;
  /** True when the active prompt in Layer 4 is blocking (auto-collapses `ChecklistDock`); defaults to `hasPrompt`. */
  hasBlockingPrompt?: boolean;
}

export interface ComposerDockAlert {
  turn: Turn;
  stop: NonNullable<LiveSession["stop"]> | null;
  waiting: boolean;
  canForce: boolean;
}

export interface ComposerDockProgress {
  turnId: string;
  checklist: TurnChecklist;
  summary: ChecklistSummary;
}

export interface ComposerDockSlots {
  /** Layer 1 (`ambient`): active goal matching the thread's current provider. */
  ambient: ThreadGoal | null;
  /** Layer 2 (`progress`): live checklist of the currently active (`pending`/`running`) turn when non-empty. */
  progress: ComposerDockProgress | null;
  /** Layer 3 (`alert`): unconfirmed stop / forced-stop escalation notice. */
  alert: ComposerDockAlert | null;
  /** Layer 4 (`prompt`): reserved for Track 2 agent question card. */
  prompt: boolean;
  /** True when `alert` or `prompt` is active; instructs `ChecklistDock` to auto-collapse on activation. */
  hasBlockingOverlay: boolean;
  /** True when any dock slot is visible. */
  hasAny: boolean;
}

/** Resolves all four `ComposerDock` layers (`ambient` -> `progress` -> `alert` -> `prompt`) for one composer. */
export function resolveComposerDock(input: ComposerDockInput): ComposerDockSlots {
  if (!input.thread) {
    return {
      ambient: null,
      progress: null,
      alert: null,
      prompt: false,
      hasBlockingOverlay: false,
      hasAny: false,
    };
  }

  const rawGoal = input.liveSession?.goal ?? null;
  const ambient = rawGoal && rawGoal.provider === input.thread.model.provider ? rawGoal : null;

  const rawTurn = input.activeTurn;
  const activeTurn =
    rawTurn !== undefined && (rawTurn.status === "pending" || rawTurn.status === "running") ? rawTurn : undefined;

  const checklist =
    activeTurn !== undefined && activeTurn.checklist !== null && activeTurn.checklist.steps.length > 0
      ? activeTurn.checklist
      : null;
  const progress: ComposerDockProgress | null =
    activeTurn && checklist ? { turnId: activeTurn.id, checklist, summary: summarizeChecklist(checklist) } : null;

  const stop = input.liveSession?.stop ?? null;
  const requested = activeTurn?.interruptRequestedAt;
  const waiting = requested != null && input.now - requested >= OFFER_FORCE_AFTER_MS;
  const alertVisible = activeTurn !== undefined && (stop !== null || waiting);
  const canForce = stop ? stop.phase === "restart" || stop.phase === "failed" || stop.restartFailed : waiting;
  const alert: ComposerDockAlert | null =
    alertVisible && activeTurn ? { turn: activeTurn, stop, waiting, canForce } : null;

  const prompt = input.hasPrompt === true;
  const blockingPrompt = input.hasBlockingPrompt ?? prompt;
  const hasBlockingOverlay = alert !== null || blockingPrompt;
  const hasAny = ambient !== null || progress !== null || alert !== null || prompt;

  return { ambient, progress, alert, prompt, hasBlockingOverlay, hasAny };
}

/** Expansion state key isolated per `(pane, turnId)`. */
export function checklistDockKey(pane: string, turnId: string): string {
  return `${pane}:${turnId}`;
}

/**
 * Why a `(pane, turnId)` checklist drawer is collapsed (default is expanded across both `main` and `side` panes):
 * - `"manual"`: explicitly collapsed by the user; stays collapsed until the user re-expands it.
 * - `"auto"`: collapsed automatically when a blocking overlay (`alert` / blocking `prompt`) activated;
 *   restores to expanded once the blocking overlay clears, unless the user toggled it manually meanwhile.
 */
export type ChecklistCollapseReason = "manual" | "auto";

/** Whether the `(pane, turnId)` checklist drawer is currently expanded (default `true`). */
export function isChecklistDockOpen(
  collapsed: ReadonlyMap<string, ChecklistCollapseReason>,
  pane: string,
  turnId: string,
): boolean {
  return !collapsed.has(checklistDockKey(pane, turnId));
}

/** Toggles manual collapse state for `(pane, turnId)` without affecting other panes or turns. */
export function toggleChecklistDockCollapsed(
  collapsed: ReadonlyMap<string, ChecklistCollapseReason>,
  pane: string,
  turnId: string,
): ReadonlyMap<string, ChecklistCollapseReason> {
  const key = checklistDockKey(pane, turnId);
  const next = new Map(collapsed);
  if (!next.delete(key)) next.set(key, "manual");
  return next;
}

/**
 * Applies blocking-overlay edge transitions for `(pane, turnId)`:
 * - Rising edge (`false -> true`): auto-collapses if currently expanded (never downgrades `"manual"` to `"auto"`).
 * - Falling edge (`true -> false`): restores to expanded only if it was `"auto"`-collapsed (preserves `"manual"`).
 * - Steady state (`wasBlocking === isBlocking`): unchanged, so manual re-expansion stays open while overlay lasts.
 */
export function applyBlockingOverlayTransition(
  collapsed: ReadonlyMap<string, ChecklistCollapseReason>,
  key: string | null,
  wasBlocking: boolean,
  isBlocking: boolean,
): ReadonlyMap<string, ChecklistCollapseReason> {
  if (!key || wasBlocking === isBlocking) return collapsed;
  if (isBlocking) {
    if (collapsed.has(key)) return collapsed;
    const next = new Map(collapsed);
    next.set(key, "auto");
    return next;
  }
  if (collapsed.get(key) !== "auto") return collapsed;
  const next = new Map(collapsed);
  next.delete(key);
  return next;
}
