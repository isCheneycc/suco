// Rollback, "编辑并重发" and fork: the requests behind the message actions, `/fork` and ⌘K, and the
// dialogs' state. What they offer and say is `stores/rewind.ts`.
import { randomUUID } from "crypto";
import { signal, untracked } from "nsh";
import type { FrozenRestore, Item, ModelSelection, RpcResult, UiLocale } from "@suco/protocol/client";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import {
  deviceCache,
  onOrchestrationEvent,
  onOrchestrationReset,
  orchestration,
  orchestrationSync,
} from "../../stores/host.ts";
import {
  classifyFileCheckError,
  formatSlowRewindTiming,
  initialRollbackFileCheck,
  matchesRollbackDialog,
  PendingRollbacks,
  resolvedRestoredFileCount,
  resolveRollbackFileCheck,
  REWIND_REFUSALS,
  rewindOpenings,
  rollbackCommittedToast,
  type RollbackFileCheckState,
  rollbackScopeChangedMessage,
  rollbackSettlement,
  type SlowRewindTiming,
} from "../../stores/rewind.ts";
import { showToast } from "../../stores/toast.ts";
import { mainView, openThread } from "../../stores/ui.ts";
import { visibleConversation } from "../../stores/workbenchState.ts";
import { revealChildConversation } from "../threads/actions.ts";
import { activeLocale, t } from "../../platform/i18n.ts";

/** A refusal in the app's words, else `prefix` with the Host's message. */
export function rewindFailure(error: unknown, prefix: string): string {
  const known = error instanceof RequestError && error.reason ? REWIND_REFUSALS[error.reason] : undefined;
  return known ?? t("session.actionFailed", { action: prefix, error: describeFailure(error) });
}

function logSlowRewind(timing: SlowRewindTiming): void {
  const line = formatSlowRewindTiming(timing);
  if (line) console.log(line);
}

function isThreadVisible(threadId: string): boolean {
  const view = mainView();
  return (view.kind === "thread" && view.threadId === threadId) || visibleConversation()?.threadId === threadId;
}

/** The message "编辑并重发" puts back in the composer once the conversation is rolled back to before it. */
export interface EditedMessage {
  message: Extract<Item, { kind: "user_message" }>;
  /** The model it went to for its turn alone, when it did. */
  modelOverride: ModelSelection | null;
}

const beginOpening = rewindOpenings();
const MAX_SCOPE_REFRESHES = 2;

export interface RollbackDialogState {
  opening: number;
  threadId: string;
  fromTurnId: string;
  preview: RpcResult<"thread.rollbackPreview">;
  fileCheck: RollbackFileCheckState;
  edit: EditedMessage | null;
  operationId: string;
}

/**
 * The rollback confirmation, open for one rollback with what it discards (`thread.rollbackPreview`), or closed.
 * `operationId`: this confirmation's, sent with every try of it, so a retry after a lost answer never rolls back twice.
 */
export const rollbackDialog = signal<RollbackDialogState | null>(null);

/** Closes the rollback dialog and invalidates any in-flight preview or file-check request for it. */
export function closeRollbackDialog(): void {
  if (rollbackDialog() !== null) {
    beginOpening();
    rollbackDialog.set(null);
  }
}

async function runRollbackFileCheck(
  dialog: RollbackDialogState,
  options: { startedAt: number; openMs: number; scopeRefreshes: number },
): Promise<void> {
  const current = deviceCache.capture();
  const { scope } = dialog.preview;
  // A retry installs a fresh checking state, even when its opening and scope are unchanged.
  const canApply = () => {
    if (!current() || rollbackDialog() !== dialog) return false;
    if (isThreadVisible(dialog.threadId)) return true;
    closeRollbackDialog();
    return false;
  };
  const failed = (error: string) => rollbackDialog.set({ ...dialog, fileCheck: { status: "failed", error } });
  const handleScopeChanged = () => {
    if (options.scopeRefreshes < MAX_SCOPE_REFRESHES) {
      showToast(REWIND_REFUSALS.rollback_scope_changed!);
      void openRollbackInternal(dialog.threadId, dialog.fromTurnId, dialog.edit, {
        replaceOpening: dialog.opening,
        scopeRefreshes: options.scopeRefreshes + 1,
      });
      return;
    }
    failed(REWIND_REFUSALS.rollback_scope_changed!);
  };

  try {
    const nextPreview = await connection.request("thread.rollbackPreview", {
      threadId: dialog.threadId,
      fromTurnId: dialog.fromTurnId,
      fileCheck: { expectedScope: scope },
    });
    if (!canApply()) return;
    const resolved = resolveRollbackFileCheck(scope, nextPreview);
    if (resolved.kind === "scope_changed") {
      handleScopeChanged();
      return;
    }
    if (resolved.kind === "incomplete") {
      failed(resolved.error);
      return;
    }
    rollbackDialog.set({ ...dialog, preview: resolved.preview, fileCheck: resolved.fileCheck });
    logSlowRewind({
      stage: "preview",
      mode: dialog.edit ? "edit" : "rollback",
      openMs: options.openMs,
      totalMs: performance.now() - options.startedAt,
      deferred: true,
    });
  } catch (error) {
    if (!canApply()) return;
    const kind = classifyFileCheckError(error instanceof RequestError ? error : null);
    if (kind === "scope_changed") {
      handleScopeChanged();
      return;
    }
    if (kind === "refused") {
      closeRollbackDialog();
      showToast(rewindFailure(error, dialog.edit ? t("session.cannotEditResend") : t("session.cannotRollback")), {
        tone: "error",
      });
      return;
    }
    failed(rewindFailure(error, t("rewindDialog.checkFilesFailed")));
  }
}

/** Retries a failed file check for the currently open rollback dialog without resetting its opening or scope. */
export function retryRollbackFileCheck(dialog: RollbackDialogState): void {
  const latest = rollbackDialog();
  const target = { opening: dialog.opening, threadId: dialog.threadId, scope: dialog.preview.scope };
  if (latest?.fileCheck.status !== "failed" || !matchesRollbackDialog(latest, target)) return;
  const next: RollbackDialogState = { ...latest, fileCheck: { status: "checking" } };
  rollbackDialog.set(next);
  void runRollbackFileCheck(next, { startedAt: performance.now(), openMs: 0, scopeRefreshes: 0 });
}

async function openRollbackInternal(
  threadId: string,
  fromTurnId: string,
  edit: EditedMessage | null,
  options: { replaceOpening?: number; scopeRefreshes?: number } = {},
) {
  const startedAt = performance.now();
  const attempt = beginOpening();
  const current = deviceCache.capture();
  let preview: RpcResult<"thread.rollbackPreview">;
  try {
    preview = await connection.request("thread.rollbackPreview", {
      threadId,
      fromTurnId,
      fileCheck: "defer",
    });
  } catch (error) {
    if (!current() || !attempt.current()) return;
    if (options.replaceOpening !== undefined && rollbackDialog()?.opening === options.replaceOpening) {
      rollbackDialog.set(null);
    }
    if (!isThreadVisible(threadId)) return;
    showToast(rewindFailure(error, edit ? t("session.cannotEditResend") : t("session.cannotRollback")), {
      tone: "error",
    });
    return;
  }
  if (!current() || !attempt.current()) return;
  if (!isThreadVisible(threadId)) {
    if (options.replaceOpening !== undefined && rollbackDialog()?.opening === options.replaceOpening) {
      rollbackDialog.set(null);
    }
    return;
  }
  const openMs = performance.now() - startedAt;
  const fileCheck = initialRollbackFileCheck(preview);
  const dialog: RollbackDialogState = {
    opening: attempt.opening,
    threadId,
    fromTurnId,
    preview,
    fileCheck,
    edit,
    operationId: randomUUID(),
  };
  rollbackDialog.set(dialog);
  if (fileCheck.status === "checking") {
    void runRollbackFileCheck(dialog, { startedAt, openMs, scopeRefreshes: options.scopeRefreshes ?? 0 });
  } else {
    logSlowRewind({
      stage: "preview",
      mode: edit ? "edit" : "rollback",
      openMs,
      totalMs: openMs,
      deferred: false,
    });
  }
}

/** Asks what rolling back to before `fromTurnId` discards, then opens its confirmation; a refusal says why. */
export async function openRollback(threadId: string, fromTurnId: string, edit: EditedMessage | null = null) {
  await openRollbackInternal(threadId, fromTurnId, edit);
}

/** Empty conversations have no turn to preview. A refused send can still open the same frozen file list. */
export const frozenDialog = signal<{ frozen: FrozenRestore; commandId: string } | null>(null);
export async function openFrozenRestore(threadId: string) {
  const current = deviceCache.capture();
  const active = () => current() && isThreadVisible(threadId);
  if (!active() || rollbackDialog() || forkDialog()) return;
  const attempt = beginOpening();
  try {
    const { frozenRestore } = await connection.request("restore.frozen", { threadId });
    if (active() && attempt.current() && frozenRestore)
      frozenDialog.set({ frozen: frozenRestore, commandId: randomUUID() });
  } catch (error) {
    if (active() && attempt.current()) showToast(rewindFailure(error, t("session.unfreezeFailed")), { tone: "error" });
  }
}
export async function releaseFrozen(planId: string, commandId: string) {
  const current = deviceCache.capture();
  await connection.request("restore.resolveFrozen", { commandId, planId });
  if (current()) showToast(t("session.unfreezeSuccess"));
}

export async function resolveFrozen(dialog: RollbackDialogState) {
  const frozen = dialog.preview.frozenRestore;
  if (!frozen) return;
  const current = deviceCache.capture();
  await releaseFrozen(frozen.planId, dialog.operationId);
  if (!current()) return;
  if (rollbackDialog()?.opening !== dialog.opening) return;
  rollbackDialog.set(null);
  await openRollback(dialog.threadId, dialog.fromTurnId, dialog.edit);
}

export type RollbackOutcome =
  | { ok: true; files: number | null }
  /** `unknown`: no answer came (it may have rolled back), so the same confirmation is to go again. */
  | { ok: false; error: string; unknown: boolean; notified: boolean };

/**
 * Rolls back as the dialog `dialog` confirmed it; `planId` also puts the files back. When the conversation recorded
 * more since its preview, the dialog opens again with what goes now (said so), and nothing was rolled back.
 */
export async function rollBack(dialog: RollbackDialogState, planId: string | null): Promise<RollbackOutcome> {
  const { threadId, fromTurnId, operationId } = dialog;
  try {
    const done = await connection.request("thread.rollback", {
      threadId,
      fromTurnId,
      scope: dialog.preview.scope,
      operationId,
      planId,
    });
    return { ok: true, files: done.files?.total ?? null };
  } catch (error) {
    if (
      error instanceof RequestError &&
      (error.reason === "rollback_scope_changed" || error.reason === "restore_frozen")
    ) {
      const visible = rollbackDialog()?.opening === dialog.opening;
      if (error.reason === "rollback_scope_changed") {
        showToast(rollbackScopeChangedMessage(visible), visible ? {} : { tone: "error" });
      } else {
        showToast(REWIND_REFUSALS[error.reason]!);
      }
      if (visible) {
        rollbackDialog.set(null);
        void openRollback(threadId, fromTurnId, dialog.edit);
      }
      return { ok: false, error: rewindFailure(error, t("session.rollbackFailed")), unknown: false, notified: true };
    }
    const unknown = error instanceof RequestError && (error.code === "connection_lost" || error.code === "timeout");
    return { ok: false, error: rewindFailure(error, t("session.rollbackFailed")), unknown, notified: false };
  }
}

const SETTLE_PAUSE_MS = 2000;
const SETTLE_TIMEOUT_TRIES = 30;

interface PendingRollbackPayload {
  edit: EditedMessage | null;
  confirmedAt: number;
  /** Total files in the confirmed restore plan (`null` when file restoration was not selected). */
  plannedFiles: number | null;
}

/** Shared idempotent state for all rollbacks ("编辑并重发" and plain rollback) in flight or settling after hiding. */
export const pendingRollbacks = new PendingRollbacks<PendingRollbackPayload>();

const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearRetryTimer(operationId: string): void {
  const timer = retryTimers.get(operationId);
  if (!timer) return;
  clearTimeout(timer);
  retryTimers.delete(operationId);
}

/**
 * Claims a committed rollback once: restores the edited message into the composer while its attachment reservation is
 * still held (releasing once in `finally`), logs slow confirm-to-refill/commit latency, and shows at most one toast.
 */
export function applyCommittedRollbackOnce(
  operationId: string,
  apply: (edit: EditedMessage) => void,
  options: { files?: number | null; hidden: boolean },
): boolean {
  let hasThread = false;
  const claimed = pendingRollbacks.claim(operationId, ({ threadId, payload }) => {
    hasThread = orchestration().threads.has(threadId);
    if (payload.edit && hasThread) apply(payload.edit);
  });
  clearRetryTimer(operationId);
  if (!claimed) return false;
  const { edit, confirmedAt, plannedFiles } = claimed.payload;
  const restoredFiles = resolvedRestoredFileCount(options.files, plannedFiles);
  logSlowRewind({
    stage: "confirm",
    mode: edit ? "edit" : "rollback",
    totalMs: performance.now() - confirmedAt,
    restoreFiles: plannedFiles !== null,
    hidden: options.hidden,
  });
  if (hasThread || !edit || restoredFiles !== null) {
    const message = rollbackCommittedToast({ edit: edit !== null, files: restoredFiles, hidden: options.hidden });
    if (message) showToast(message);
  }
  return true;
}

/**
 * Marks an unanswered or in-flight rollback to settle in the background after its dialog hides, and immediately
 * checks status when idle and connected.
 */
export function watchUnansweredRollback(operationId: string, apply: (edit: EditedMessage) => void): void {
  pendingRollbacks.watch(operationId);
  pollPendingRollbacks(apply);
}

/** Checks every watched, idle rollback once the Host connection is ready (also called on reconnect). */
export function pollPendingRollbacks(apply: (edit: EditedMessage) => void): void {
  if (connection.status().phase !== "ready") return;
  for (const item of pendingRollbacks.readyToCheck()) {
    void checkOneRollback(item.operationId, item.threadId, apply, 0);
  }
}

async function checkOneRollback(
  operationId: string,
  threadId: string,
  apply: (edit: EditedMessage) => void,
  timeoutTries: number,
): Promise<void> {
  if (connection.status().phase !== "ready") return;
  if (!pendingRollbacks.beginCheck(operationId)) return;
  const current = deviceCache.capture();
  clearRetryTimer(operationId);
  try {
    const res = await connection.request("thread.rollbackStatus", { threadId, operationId });
    if (!current()) return;
    const settlement = rollbackSettlement(res.status);
    if (settlement.apply) {
      applyCommittedRollbackOnce(operationId, apply, { hidden: true });
    } else {
      const dropped = pendingRollbacks.clearIfIdle(operationId);
      if (!res.resolved && settlement.warning) {
        showToast(settlement.warning, { tone: "error" });
      } else if (dropped && res.status === "not_started") {
        showToast(t("rewindDialog.rollbackNotCompleted"), { tone: "error" });
      }
    }
  } catch (error) {
    if (!current()) return;
    if (!(error instanceof RequestError)) {
      if (pendingRollbacks.clearIfIdle(operationId)) {
        showToast(rewindFailure(error, t("session.rollbackFailed")), { tone: "error" });
      }
      return;
    }
    if (error.code === "connection_lost") {
      // Kept in `pendingRollbacks`: reconnecting calls `pollPendingRollbacks` again without dropping the entry.
      return;
    }
    if (error.code === "timeout" && timeoutTries + 1 < SETTLE_TIMEOUT_TRIES) {
      // A slow file restore may still be queued in `sessions.exclusive`: re-check while connected.
      const timer = setTimeout(() => {
        if (!current()) return;
        retryTimers.delete(operationId);
        void checkOneRollback(operationId, threadId, apply, timeoutTries + 1);
      }, SETTLE_PAUSE_MS);
      retryTimers.set(operationId, timer);
      return;
    }
    if (pendingRollbacks.clearIfIdle(operationId)) {
      showToast(rewindFailure(error, t("session.rollbackFailed")), { tone: "error" });
    }
  } finally {
    pendingRollbacks.endCheck(operationId);
  }
}

/**
 * The fork dialog (`/fork`, ⌘K, "从此处分叉"): open for one conversation through one turn (`null`: its latest finished
 * one), or closed.
 */
export const forkDialog = signal<{ opening: number; sourceThreadId: string; throughTurnId: string | null } | null>(
  null,
);

export function openFork(sourceThreadId: string, throughTurnId: string | null = null): void {
  forkDialog.set({ opening: beginOpening().opening, sourceThreadId, throughTurnId });
}

/**
 * One "分叉" of the dialog as it was sent: when the Host's answer did not come (it may have made it), the same ids
 * and choices go again, so a retry confirms that one and never makes a second.
 */
export interface ForkAttempt {
  commandId: string;
  threadId: string;
  asChild: boolean;
  title: string;
  locale: UiLocale;
}

export const newForkAttempt = (asChild: boolean, title: string): ForkAttempt => ({
  commandId: randomUUID(),
  threadId: randomUUID(),
  asChild,
  title: title.trim(),
  locale: activeLocale(),
});

/**
 * Forks `sourceThreadId` through `throughTurnId` as `attempt` says and opens the fork. `unknown`: no answer came, so
 * the attempt's ids are to be used again.
 */
export async function forkConversation(
  sourceThreadId: string,
  throughTurnId: string | null,
  attempt: ForkAttempt,
): Promise<{ ok: true } | { ok: false; error: string; unknown: boolean }> {
  try {
    await connection.request("thread.fork", {
      commandId: attempt.commandId,
      threadId: attempt.threadId,
      sourceThreadId,
      throughTurnId,
      title: attempt.title,
      asChild: attempt.asChild,
      locale: attempt.locale,
    });
  } catch (error) {
    const unknown = error instanceof RequestError && (error.code === "connection_lost" || error.code === "timeout");
    return { ok: false, error: rewindFailure(error, t("session.forkFailed")), unknown };
  }
  if (attempt.asChild) revealChildConversation(sourceThreadId, attempt.threadId);
  else openThread(attempt.threadId);
  return { ok: true };
}

onOrchestrationEvent((event) => {
  if (event.type !== "thread.deleted") return;
  if (untracked(rollbackDialog)?.threadId === event.payload.threadId) closeRollbackDialog();
  for (const id of pendingRollbacks.clearThread(event.payload.threadId)) clearRetryTimer(id);
});

onOrchestrationReset(() => {
  if (!untracked(orchestrationSync).loaded) return;
  const { threads } = untracked(orchestration);
  const dialog = untracked(rollbackDialog);
  if (dialog && !threads.has(dialog.threadId)) closeRollbackDialog();
  for (const id of pendingRollbacks.pruneThreads(threads)) clearRetryTimer(id);
});

deviceCache.onClear(() => {
  beginOpening();
  frozenDialog.set(null);
  rollbackDialog.set(null);
  forkDialog.set(null);
  pendingRollbacks.clear();
  for (const id of retryTimers.keys()) clearRetryTimer(id);
});
