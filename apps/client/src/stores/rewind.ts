// Rollback, "编辑并重发" and fork: what the actions offer and say, apart from the dialogs that ask.
// Pure (no NSH imports) so node:test can cover it.
import type {
  Item,
  Scope,
  FrozenRestore,
  FileUndo,
  ModelSelection,
  Thread,
  Turn,
  RpcResult,
} from "@suco/protocol/client";
import { ACTIVE_TURN_STATUSES } from "@suco/protocol/client";
import { describeError } from "./errors.ts";
import { tr, trPlural } from "./i18n.ts";

export function canReleaseFrozen(frozen: FrozenRestore | null, scopes: readonly Scope[] | undefined) {
  return frozen?.canResolve === true && scopes?.includes("write") === true;
}

/** Threshold (ms) above which local rewind timings are logged for diagnostics (without content, IDs, or paths). */
export const SLOW_REWIND_MS = 150;

export type RollbackFileCheckState =
  | { readonly status: "ready" }
  | { readonly status: "checking" }
  | { readonly status: "failed"; readonly error: string };

/** Derives the initial file-check state explicitly from `filesPending` (never from `files === null`). */
export function initialRollbackFileCheck(
  preview: Pick<RpcResult<"thread.rollbackPreview">, "filesPending">,
): RollbackFileCheckState {
  return preview.filesPending === true ? { status: "checking" } : { status: "ready" };
}

/** Confirmation is allowed only once file checking finished cleanly and `filesPending` is no longer set. */
export function canConfirmRollback(state: {
  preview: Pick<RpcResult<"thread.rollbackPreview">, "filesPending">;
  fileCheck: RollbackFileCheckState;
}): boolean {
  return state.fileCheck.status === "ready" && state.preview.filesPending !== true;
}

export type RollbackFileCheckResolution =
  | {
      readonly kind: "applied";
      readonly preview: RpcResult<"thread.rollbackPreview">;
      readonly fileCheck: { readonly status: "ready" };
    }
  | { readonly kind: "scope_changed" }
  | { readonly kind: "incomplete"; readonly error: string };

/** Validates a follow-up `fileCheck: { expectedScope }` response without treating pending or changed scope as ready. */
export function resolveRollbackFileCheck(
  expectedScope: string,
  nextPreview: RpcResult<"thread.rollbackPreview">,
): RollbackFileCheckResolution {
  if (nextPreview.scope !== expectedScope) return { kind: "scope_changed" };
  if (nextPreview.filesPending === true) {
    return { kind: "incomplete", error: tr("rewindDialog.checkFilesIncomplete") };
  }
  return { kind: "applied", preview: nextPreview, fileCheck: { status: "ready" } };
}

export type FileCheckFailureKind = "scope_changed" | "refused" | "retryable";

/** Distinguishes scope change (re-fetch), business refusal (close + refusal toast), and retryable RPC/unknown failures. */
export function classifyFileCheckError(
  error: { readonly code?: string; readonly reason?: string | null } | null | undefined,
): FileCheckFailureKind {
  if (error?.reason === "rollback_scope_changed") return "scope_changed";
  if (error?.code === "command_rejected" || error?.code === "forbidden") return "refused";
  return "retryable";
}

/** Guards late file-check results so they only apply to the exact same dialog opening, thread, and scope. */
export function matchesRollbackDialog(
  current: {
    readonly opening: number;
    readonly threadId: string;
    readonly preview: { readonly scope: string };
  } | null,
  target: { readonly opening: number; readonly threadId: string; readonly scope: string },
): boolean {
  return (
    current !== null &&
    current.opening === target.opening &&
    current.threadId === target.threadId &&
    current.preview.scope === target.scope
  );
}

/**
 * Resolves the restored file count for user feedback: prefers the direct `thread.rollback` result
 * (`number | null`), falling back to the confirmed plan's file count when settled via `thread.rollbackStatus`.
 */
export function resolvedRestoredFileCount(
  directFiles: number | null | undefined,
  plannedFiles: number | null,
): number | null {
  return directFiles !== undefined ? directFiles : plannedFiles;
}

/** User-facing message when `thread.rollback` is rejected due to `rollback_scope_changed`. */
export function rollbackScopeChangedMessage(visible: boolean): string {
  return visible ? REWIND_REFUSALS.rollback_scope_changed! : tr("rewindDialog.rollbackScopeChangedHidden");
}

/** User-facing toast after a committed rollback, or `null` when the refilled composer already shows it in-place. */
export function rollbackCommittedToast(options: {
  edit: boolean;
  files: number | null;
  hidden: boolean;
}): string | null {
  if (options.files !== null) {
    return trPlural("rewindDialog.rolledBackWithFiles.one", "rewindDialog.rolledBackWithFiles.other", options.files);
  }
  if (options.edit) return options.hidden ? tr("session.rolledBackToComposer") : null;
  return tr("rewindDialog.rolledBack");
}

export type SlowRewindTiming =
  | {
      readonly stage: "preview";
      readonly mode: "edit" | "rollback";
      readonly openMs: number;
      readonly totalMs: number;
      readonly deferred: boolean;
    }
  | {
      readonly stage: "confirm";
      readonly mode: "edit" | "rollback";
      readonly totalMs: number;
      readonly restoreFiles: boolean;
      readonly hidden: boolean;
    };

/** Formats a local slow-operation diagnostic line (>= 150ms only), strictly free of user content, IDs, or paths. */
export function formatSlowRewindTiming(timing: SlowRewindTiming): string | null {
  if (!Number.isFinite(timing.totalMs) || timing.totalMs < SLOW_REWIND_MS) return null;
  const total = Math.round(timing.totalMs);
  if (timing.stage === "preview") {
    const open = Math.round(Math.max(0, Number.isFinite(timing.openMs) ? timing.openMs : 0));
    return `[client] slow rewind preview: mode=${timing.mode} openMs=${open} totalMs=${total} deferred=${timing.deferred}`;
  }
  return `[client] slow rewind confirm: mode=${timing.mode} totalMs=${total} restoreFiles=${timing.restoreFiles} hidden=${timing.hidden}`;
}

/** Rollback, fork and frozen previews all open in the same dialog slot. */
export function rewindOpenings() {
  let latest = 0;
  return () => {
    const opening = ++latest;
    return { opening, current: () => latest === opening };
  };
}

/** What a refused rollback or fork says, by the Host's rejection code; others keep the Host's message. */
export const REWIND_REFUSALS: Record<string, string> = {
  get thread_busy() {
    return tr("rewind.refusal.thread_busy");
  },
  get tasks_running() {
    return tr("rewind.refusal.tasks_running");
  },
  get turn_locked() {
    return tr("rewind.refusal.turn_locked");
  },
  get turn_not_finished() {
    return tr("rewind.refusal.turn_not_finished");
  },
  get turn_not_found() {
    return tr("rewind.refusal.turn_not_found");
  },
  get thread_archived() {
    return tr("rewind.refusal.thread_archived");
  },
  get parent_archived() {
    return tr("rewind.refusal.parent_archived");
  },
  get restore_frozen() {
    return tr("rewind.refusal.restore_frozen");
  },
  get restore_expired() {
    return tr("rewind.refusal.restore_expired");
  },
  get restore_busy() {
    return tr("rewind.refusal.restore_busy");
  },
  get restore_conflict() {
    return tr("rewind.refusal.restore_conflict");
  },
  get restore_snapshot() {
    return tr("rewind.refusal.restore_snapshot");
  },
  get restore_external() {
    return tr("rewind.refusal.restore_external");
  },
  get restore_unknown() {
    return tr("rewind.refusal.restore_unknown");
  },
  get restore_limit() {
    return tr("rewind.refusal.restore_limit");
  },
  get restore_stale() {
    return tr("rewind.refusal.restore_stale");
  },
  get rollback_scope_changed() {
    return tr("rewind.refusal.rollback_scope_changed");
  },
};

/** Every confirmed action has its own line, even when a file name itself contains a line break. */
export function rollbackFileLines(files: readonly FileUndo[]): string[] {
  return files.map(({ action, path }) => {
    const name = /[\\\r\n\t]/.test(path) ? JSON.stringify(path) : path;
    return action === "remove" ? tr("rewind.fileRemove", { name }) : tr("rewind.fileRestore", { name });
  });
}

/** The line a rollback's confirmation leads with: how many turns go, for good. */
export function rollbackSummary(turns: number): string {
  return trPlural("rewind.discardTurns.one", "rewind.discardTurns.other", turns);
}

export function rollbackDescription(options: {
  turns: number;
  edit: boolean;
  hasAttachments: boolean;
  filesUnavailable: string | null;
  filesUnavailableReason?: string | null;
  restoringFiles?: readonly FileUndo[];
}): string {
  const { turns, edit, hasAttachments, filesUnavailable, filesUnavailableReason, restoringFiles = [] } = options;
  const parts = [rollbackSummary(turns)];
  const removed = restoringFiles.filter((file) => file.action === "remove").length;
  if (removed > 0) {
    parts.push(
      removed === restoringFiles.length
        ? trPlural("rewind.deleteAllNewFiles.one", "rewind.deleteAllNewFiles.other", removed)
        : trPlural("rewind.deleteSomeNewFiles.one", "rewind.deleteSomeNewFiles.other", removed),
    );
  }
  if (edit) {
    parts.push(hasAttachments ? tr("rewind.editWithAttachments") : tr("rewind.editTextOnly"));
  }
  const unavailableReason = filesUnavailableReason
    ? describeError({ reason: filesUnavailableReason, message: filesUnavailable ?? undefined })
    : filesUnavailable;
  if (unavailableReason) {
    parts.push(tr("rewind.filesUnavailable", { reason: unavailableReason.replace(/[。.]$/, "") }));
  }
  return parts.join(parts[0]!.endsWith("。") ? "" : " ");
}

/** Whether a turn has ended, so what it holds can be rolled back to or forked from. */
export function turnFinished(turn: Turn | undefined): turn is Turn {
  return turn !== undefined && !ACTIVE_TURN_STATUSES.includes(turn.status);
}

// History prepends and live updates replace the map. Its iteration order need not be chronological.
const successors = new WeakMap<ReadonlyMap<string, Turn>, Map<number, Turn>>();

/** Where "回滚到此处" cuts: the next loaded turn, skipping gaps and the current ordinal. */
export function nextTurn(turns: ReadonlyMap<string, Turn>, turn: Turn): Turn | undefined {
  let index = successors.get(turns);
  if (!index) {
    index = new Map();
    const ordered = [...turns.values()].toSorted((a, b) => a.ordinal - b.ordinal);
    let previous: Turn | undefined;
    for (const current of ordered) {
      if (previous && previous.ordinal !== current.ordinal) index.set(previous.ordinal, current);
      previous = current;
    }
    successors.set(turns, index);
  }
  return index.get(turn.ordinal);
}

/** The model an edited message goes to again: the one it was sent to for its turn alone, when it was. */
export function resendModel(
  turn: Turn | undefined,
  message?: Extract<Item, { kind: "user_message" }>,
): ModelSelection | null {
  if (message?.oneTurnBase && turn) return turn.model;
  return turn?.guest?.invitedBy === "user" ? turn.guest.model : null;
}

/**
 * Whether a fork may go under `source` as its child, as the Host allows: not when it is archived. The child is the
 * user's own, so it has a row, under the source's nearest listed ancestor (`topRowOf`).
 */
export function forkUnderAllowed(source: Thread): boolean {
  return source.archivedAt === null;
}

export function rollbackSettlement(status: RpcResult<"thread.rollbackStatus">["status"]) {
  switch (status) {
    case "committed":
      return { apply: true, warning: null } as const;
    case "not_started":
      return { apply: false, warning: null } as const;
    case "partial":
      return {
        apply: false,
        warning: tr("rewind.settlementPartial"),
      } as const;
    case "unknown":
      return {
        apply: false,
        warning: tr("rewind.settlementUnknown"),
      } as const;
  }
}

const MAX_SETTLED_ROLLBACKS = 128;

export type ReleaseRollbackReservation = () => void;

interface PendingRollback<T> {
  operationId: string;
  threadId: string;
  payload: T;
  release: ReleaseRollbackReservation | null;
  inFlight: number;
  watching: boolean;
  checking: boolean;
}

/**
 * Tracks both plain rollbacks and edits by `operationId` so a normal answer, a retry answer, and a post-close status check
 * all share one idempotent claim path: each committed operation puts the message back into the composer at most once,
 * holds any attachment reservation across retries and post-hide reconciliation until settled/dropped, and stays watched
 * across reconnects until the Host reports a terminal outcome.
 */
export class PendingRollbacks<T> {
  readonly #pending = new Map<string, PendingRollback<T>>();
  readonly #settled = new Set<string>();

  clear(): void {
    const entries = [...this.#pending.values()];
    this.#pending.clear();
    this.#settled.clear();
    for (const entry of entries) this.#release(entry);
  }

  /** Drops all entries for a removed thread and releases any held reservations once. */
  clearThread(threadId: string): string[] {
    const removed: string[] = [];
    for (const [operationId, entry] of this.#pending) {
      if (entry.threadId !== threadId) continue;
      this.#pending.delete(operationId);
      this.#rememberSettled(operationId);
      this.#release(entry);
      removed.push(operationId);
    }
    return removed;
  }

  /** Drops entries whose thread no longer exists in `existing` and releases any held reservations once. */
  pruneThreads(existing: ReadonlyMap<string, unknown> | ReadonlySet<string>): string[] {
    const removed: string[] = [];
    for (const [operationId, entry] of this.#pending) {
      if (existing.has(entry.threadId)) continue;
      this.#pending.delete(operationId);
      this.#rememberSettled(operationId);
      this.#release(entry);
      removed.push(operationId);
    }
    return removed;
  }

  startAttempt(
    operationId: string,
    threadId: string,
    payload: T,
    reserve?: () => ReleaseRollbackReservation | null,
  ): boolean {
    if (this.#settled.has(operationId)) return false;
    const existing = this.#pending.get(operationId);
    if (existing) {
      existing.inFlight++;
      return true;
    }
    const release = reserve ? reserve() : null;
    if (reserve && release === null) return false;
    this.#pending.set(operationId, {
      operationId,
      threadId,
      payload,
      release,
      inFlight: 1,
      watching: false,
      checking: false,
    });
    return true;
  }

  finishAttempt(operationId: string): void {
    const entry = this.#pending.get(operationId);
    if (entry && entry.inFlight > 0) entry.inFlight--;
  }

  /** Marks an operation to be settled in the background (dialog closed while unanswered or in flight). */
  watch(operationId: string): void {
    const entry = this.#pending.get(operationId);
    if (entry) entry.watching = true;
  }

  /**
   * Claims the payload once when the rollback committed; subsequent calls for the same id return `null`.
   * When `consume` is provided, any held reservation stays active until `consume` finishes and is always released once.
   */
  claim(
    operationId: string,
    consume?: (claimed: { threadId: string; payload: T }) => void,
  ): { threadId: string; payload: T } | null {
    if (this.#settled.has(operationId)) return null;
    const entry = this.#pending.get(operationId);
    this.#pending.delete(operationId);
    this.#rememberSettled(operationId);
    if (!entry) return null;
    const claimed = { threadId: entry.threadId, payload: entry.payload };
    try {
      consume?.(claimed);
    } finally {
      this.#release(entry);
    }
    return claimed;
  }

  /** Drops an uncommitted entry when no rollback request for it is still in flight, releasing any held reservation. */
  clearIfIdle(operationId: string): boolean {
    const entry = this.#pending.get(operationId);
    if (!entry || entry.inFlight > 0) return false;
    this.#pending.delete(operationId);
    this.#release(entry);
    return true;
  }

  /** Watched operations that have no rollback request or status poll currently in flight. */
  readyToCheck(): { operationId: string; threadId: string }[] {
    const out: { operationId: string; threadId: string }[] = [];
    for (const entry of this.#pending.values()) {
      if (entry.watching && entry.inFlight === 0 && !entry.checking) {
        out.push({ operationId: entry.operationId, threadId: entry.threadId });
      }
    }
    return out;
  }

  beginCheck(operationId: string): boolean {
    const entry = this.#pending.get(operationId);
    if (!entry || !entry.watching || entry.inFlight > 0 || entry.checking) return false;
    entry.checking = true;
    return true;
  }

  endCheck(operationId: string): void {
    const entry = this.#pending.get(operationId);
    if (entry) entry.checking = false;
  }

  #release(entry: PendingRollback<T>): void {
    const release = entry.release;
    if (!release) return;
    entry.release = null;
    release();
  }

  #rememberSettled(operationId: string): void {
    this.#settled.add(operationId);
    if (this.#settled.size > MAX_SETTLED_ROLLBACKS) {
      this.#settled.delete(this.#settled.values().next().value!);
    }
  }
}
