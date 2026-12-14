// Rollback, "编辑并重发" and fork: what the actions offer and say, apart from the dialogs that ask.
// Pure (no NSH imports) so node:test can cover it.
import type { Scope, FrozenRestore, FileUndo, ModelSelection, Thread, Turn, RpcResult } from "@suco/protocol";
import { ACTIVE_TURN_STATUSES } from "@suco/protocol";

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
  thread_busy: "会话还有进行中的回合或待处理的请求，处理完再回滚",
  tasks_running: "要丢弃的回合里有委派还在运行或待审批，请先停止或处理",
  turn_locked: "要丢弃的回合属于委派任务，不能回滚",
  turn_not_finished: "还没有已完成的回合可以分叉",
  turn_not_found: "这条消息已经不在对话里了",
  thread_archived: "会话已归档，恢复后再操作",
  parent_archived: "当前会话已归档，只能分叉为独立会话",
  restore_frozen: "上次文件恢复未完成，请先核对文件后再操作",
  restore_expired: "恢复确认已过期，请重新打开确认",
  restore_busy: "同一目录有其他会话正在运行",
  restore_conflict: "部分文件被其他会话修改过",
  restore_snapshot: "回合快照不完整或与并行改动重叠",
  restore_external: "回合结束后文件已有外部修改",
  restore_unknown: "存在无法确认归属的文件改动",
  restore_limit: "受影响文件过多，无法完整核对",
  restore_stale: "工作区文件已变化，请重新打开确认",
  rollback_scope_changed: "对话有了新内容，已更新回滚范围，请再确认一次",
};

/** Every confirmed action has its own line, even when a file name itself contains a line break. */
export function rollbackFileLines(files: readonly FileUndo[]): string[] {
  return files.map(({ action, path }) => {
    const name = /[\\\r\n\t]/.test(path) ? JSON.stringify(path) : path;
    return `${action === "remove" ? "删除" : "恢复"} ${name}`;
  });
}

/** The line a rollback's confirmation leads with: how many turns go, for good. */
export function rollbackSummary(turns: number): string {
  return `将丢弃 ${turns} 轮对话，无法恢复。`;
}

export function rollbackDescription(options: {
  turns: number;
  edit: boolean;
  hasAttachments: boolean;
  filesUnavailable: string | null;
  restoringFiles?: readonly FileUndo[];
}): string {
  const { turns, edit, hasAttachments, filesUnavailable, restoringFiles = [] } = options;
  let description = rollbackSummary(turns);
  const removed = restoringFiles.filter((file) => file.action === "remove").length;
  if (removed > 0) {
    description +=
      removed === restoringFiles.length
        ? `这 ${removed} 个新建文件也将被删除。`
        : `其中 ${removed} 个新建文件也将被删除。`;
  }
  if (edit) {
    description += hasAttachments
      ? "原消息及附件会放回输入框，改好后可直接发送。"
      : "原消息会放回输入框，改好后可直接发送。";
  }
  if (filesUnavailable) description += `本次无法恢复文件：${filesUnavailable.replace(/。$/, "")}。`;
  return description;
}

/** Whether a turn has ended, so what it holds can be rolled back to or forked from. */
export function turnFinished(turn: Turn | undefined): turn is Turn {
  return turn !== undefined && !ACTIVE_TURN_STATUSES.includes(turn.status);
}

/** The turn after `turn` among `turns` (a conversation's loaded ones): where "回滚到此处" cuts. `undefined`: none. */
export function nextTurn(turns: Iterable<Turn>, turn: Turn): Turn | undefined {
  let next: Turn | undefined;
  for (const t of turns) if (t.ordinal > turn.ordinal && (!next || t.ordinal < next.ordinal)) next = t;
  return next;
}

/** The model an edited message goes to again: the one it was sent to for its turn alone, when it was. */
export function resendModel(turn: Turn | undefined): ModelSelection | null {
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
        warning: "上次文件恢复未完成，目录已暂停写入。请先核对文件，确认无误后再解除冻结。",
      } as const;
    case "unknown":
      return {
        apply: false,
        warning: "无法确认上次文件恢复结果，目录已暂停写入。请先核对文件，确认无误后再解除冻结。",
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
