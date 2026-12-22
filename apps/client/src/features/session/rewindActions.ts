import { visibleConversation } from "../../stores/workbenchState.ts";
// Rollback, "编辑并重发" and fork: the requests behind the message actions, `/fork` and ⌘K, and the
// dialogs' state. What they offer and say is `stores/rewind.ts`.
import { randomUUID } from "crypto";
import { signal } from "nsh";
import type { FrozenRestore, Item, ModelSelection, RpcResult, UiLocale } from "@suco/protocol/client";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { deviceCache, orchestration } from "../../stores/host.ts";
import { rewindOpenings, PendingRollbackEdits, REWIND_REFUSALS, rollbackSettlement } from "../../stores/rewind.ts";
import { showToast } from "../../stores/toast.ts";
import { mainView, openThread } from "../../stores/ui.ts";
import { revealChildConversation } from "../threads/actions.ts";
import { activeLocale, t } from "../../platform/i18n.ts";

/** A refusal in the app's words, else `prefix` with the Host's message. */
export function rewindFailure(error: unknown, prefix: string): string {
  const known = error instanceof RequestError && error.reason ? REWIND_REFUSALS[error.reason] : undefined;
  return known ?? t("session.actionFailed", { action: prefix, error: describeFailure(error) });
}

/** The message "编辑并重发" puts back in the composer once the conversation is rolled back to before it. */
export interface EditedMessage {
  message: Extract<Item, { kind: "user_message" }>;
  /** The model it went to for its turn alone, when it did. */
  modelOverride: ModelSelection | null;
}

const beginOpening = rewindOpenings();

/**
 * The rollback confirmation, open for one rollback with what it discards (`thread.rollbackPreview`), or closed.
 * `operationId`: this confirmation's, sent with every try of it, so a retry after a lost answer never rolls back twice.
 */
export const rollbackDialog = signal<{
  opening: number;
  threadId: string;
  fromTurnId: string;
  preview: RpcResult<"thread.rollbackPreview">;
  edit: EditedMessage | null;
  operationId: string;
} | null>(null);

/** Asks what rolling back to before `fromTurnId` discards, then opens its confirmation; a refusal says why. */
export async function openRollback(threadId: string, fromTurnId: string, edit: EditedMessage | null = null) {
  const attempt = beginOpening();
  const current = deviceCache.capture();
  let preview;
  try {
    preview = await connection.request("thread.rollbackPreview", { threadId, fromTurnId });
  } catch (error) {
    if (!current() || !attempt.current()) return;
    showToast(rewindFailure(error, edit ? t("session.cannotEditResend") : t("session.cannotRollback")), {
      tone: "error",
    });
    return;
  }
  if (!current() || !attempt.current()) return;
  rollbackDialog.set({ opening: attempt.opening, threadId, fromTurnId, preview, edit, operationId: randomUUID() });
}

/** Empty conversations have no turn to preview. A refused send can still open the same frozen file list. */
export const frozenDialog = signal<{ frozen: FrozenRestore; commandId: string } | null>(null);
export async function openFrozenRestore(threadId: string) {
  const current = deviceCache.capture();
  const active = () => {
    const view = mainView();
    return (
      current() &&
      ((view.kind === "thread" && view.threadId === threadId) || visibleConversation()?.threadId === threadId)
    );
  };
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

export async function resolveFrozen(dialog: NonNullable<ReturnType<typeof rollbackDialog>>) {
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
  | { ok: false; error: string; unknown: boolean };

/**
 * Rolls back as the dialog `dialog` confirmed it; `planId` also puts the files back. When the conversation recorded
 * more since its preview, the dialog opens again with what goes now (said so), and nothing was rolled back.
 */
export async function rollBack(
  dialog: NonNullable<ReturnType<typeof rollbackDialog>>,
  planId: string | null,
): Promise<RollbackOutcome> {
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
      showToast(REWIND_REFUSALS[error.reason]!);
      if (rollbackDialog()?.opening === dialog.opening) {
        rollbackDialog.set(null);
        void openRollback(threadId, fromTurnId, dialog.edit);
      }
    }
    const unknown = error instanceof RequestError && (error.code === "connection_lost" || error.code === "timeout");
    return { ok: false, error: rewindFailure(error, t("session.rollbackFailed")), unknown };
  }
}

const SETTLE_PAUSE_MS = 2000;
const SETTLE_TIMEOUT_TRIES = 30;

/** Shared idempotent state for all "编辑并重发" rollbacks in flight or awaiting status after closing the dialog. */
export const pendingRollbackEdits = new PendingRollbackEdits<EditedMessage>();

const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearRetryTimer(operationId: string): void {
  const timer = retryTimers.get(operationId);
  if (!timer) return;
  clearTimeout(timer);
  retryTimers.delete(operationId);
}

/**
 * Claims a committed "编辑并重发" rollback once and passes its payload to `apply`. Normal answers, retries, and
 * background status checks all go through here so the message is never inserted twice.
 */
export function applyCommittedEditOnce(
  operationId: string,
  apply: (edit: EditedMessage) => void,
  notify = false,
): boolean {
  const claimed = pendingRollbackEdits.claim(operationId);
  clearRetryTimer(operationId);
  if (!claimed) return false;
  if (orchestration().threads.has(claimed.threadId)) {
    apply(claimed.edit);
    if (notify) showToast(t("session.rolledBackToComposer"));
  }
  return true;
}

/**
 * Marks an unanswered or in-flight "编辑并重发" rollback to settle in the background after its dialog closes, and
 * immediately checks status when idle and connected.
 */
export function watchUnansweredEdit(
  operationId: string,
  threadId: string,
  edit: EditedMessage,
  apply: (edit: EditedMessage) => void,
): void {
  pendingRollbackEdits.watch(operationId, threadId, edit);
  pollPendingEdits(apply);
}

/** Checks every watched, idle "编辑并重发" rollback once the Host connection is ready (also called on reconnect). */
export function pollPendingEdits(apply: (edit: EditedMessage) => void): void {
  if (connection.status().phase !== "ready") return;
  for (const item of pendingRollbackEdits.readyToCheck()) {
    void checkOneEdit(item.operationId, item.threadId, apply, 0);
  }
}

async function checkOneEdit(
  operationId: string,
  threadId: string,
  apply: (edit: EditedMessage) => void,
  timeoutTries: number,
): Promise<void> {
  if (connection.status().phase !== "ready") return;
  if (!pendingRollbackEdits.beginCheck(operationId)) return;
  const current = deviceCache.capture();
  clearRetryTimer(operationId);
  try {
    const res = await connection.request("thread.rollbackStatus", { threadId, operationId });
    if (!current()) return;
    const settlement = rollbackSettlement(res.status);
    if (settlement.apply) {
      applyCommittedEditOnce(operationId, apply, true);
    } else {
      pendingRollbackEdits.clearIfIdle(operationId);
      if (!res.resolved && settlement.warning) showToast(settlement.warning, { tone: "error" });
    }
  } catch (error) {
    if (!current()) return;
    if (!(error instanceof RequestError)) {
      pendingRollbackEdits.clearIfIdle(operationId);
      return;
    }
    if (error.code === "connection_lost") {
      // Kept in `pendingRollbackEdits`: reconnecting calls `pollPendingEdits` again without dropping the entry.
      return;
    }
    if (error.code === "timeout" && timeoutTries + 1 < SETTLE_TIMEOUT_TRIES) {
      // A slow file restore may still be queued in `sessions.exclusive`: re-check while connected.
      const timer = setTimeout(() => {
        if (!current()) return;
        retryTimers.delete(operationId);
        void checkOneEdit(operationId, threadId, apply, timeoutTries + 1);
      }, SETTLE_PAUSE_MS);
      retryTimers.set(operationId, timer);
      return;
    }
    pendingRollbackEdits.clearIfIdle(operationId);
  } finally {
    pendingRollbackEdits.endCheck(operationId);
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

deviceCache.onClear(() => {
  beginOpening();
  frozenDialog.set(null);
  rollbackDialog.set(null);
  forkDialog.set(null);
  pendingRollbackEdits.clear();
  for (const id of retryTimers.keys()) clearRetryTimer(id);
});
