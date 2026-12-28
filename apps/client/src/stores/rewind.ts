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

const SETTLED_ROLLBACK_EDITS_MAX = 128;

interface PendingRollbackEdit<T> {
  operationId: string;
  threadId: string;
  edit: T;
  inFlight: number;
  watching: boolean;
  checking: boolean;
}

/**
 * Tracks "编辑并重发" rollbacks by `operationId` so a normal answer, a retry answer, and a post-close status check
 * all share one idempotent claim path: each committed operation puts the message back into the composer at most once,
 * and an unanswered rollback stays watched across reconnects until the Host reports a terminal outcome.
 */
export class PendingRollbackEdits<T> {
  readonly #pending = new Map<string, PendingRollbackEdit<T>>();
  readonly #settled = new Set<string>();

  clear() {
    this.#pending.clear();
    this.#settled.clear();
  }

  startAttempt(operationId: string, threadId: string, edit: T): boolean {
    if (this.#settled.has(operationId)) return false;
    const existing = this.#pending.get(operationId);
    if (existing) {
      existing.inFlight++;
      return true;
    }
    this.#pending.set(operationId, { operationId, threadId, edit, inFlight: 1, watching: false, checking: false });
    return true;
  }

  finishAttempt(operationId: string): void {
    const entry = this.#pending.get(operationId);
    if (entry && entry.inFlight > 0) entry.inFlight--;
  }

  /** Marks an operation to be settled in the background (dialog closed while unanswered or in flight). */
  watch(operationId: string, threadId: string, edit: T): void {
    if (this.#settled.has(operationId)) return;
    const existing = this.#pending.get(operationId);
    if (existing) {
      existing.watching = true;
      return;
    }
    this.#pending.set(operationId, { operationId, threadId, edit, inFlight: 0, watching: true, checking: false });
  }

  isWatching(operationId: string): boolean {
    return this.#pending.get(operationId)?.watching ?? false;
  }

  /** Claims the edit payload once when the rollback committed; subsequent calls for the same id return `null`. */
  claim(operationId: string): { threadId: string; edit: T } | null {
    if (this.#settled.has(operationId)) return null;
    const entry = this.#pending.get(operationId);
    this.#pending.delete(operationId);
    this.#rememberSettled(operationId);
    return entry ? { threadId: entry.threadId, edit: entry.edit } : null;
  }

  /** Drops an uncommitted entry when no rollback request for it is still in flight. */
  clearIfIdle(operationId: string): boolean {
    const entry = this.#pending.get(operationId);
    if (!entry || entry.inFlight > 0) return false;
    this.#pending.delete(operationId);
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

  #rememberSettled(operationId: string): void {
    this.#settled.add(operationId);
    if (this.#settled.size > SETTLED_ROLLBACK_EDITS_MAX) {
      this.#settled.delete(this.#settled.values().next().value!);
    }
  }
}
