// Going to a place in a conversation: "定位到主对话" for a delegation's block, and a
// message ⌘K found. Opens the conversation, loads older pages until the target is in (`locateStep`),
// then scrolls to it and highlights it a moment. The conversation's message list does the loading and scrolling (it
// owns the list); this holds where it stands, for the delegations Tab or the conversation to show.
import { batch, signal } from "nsh";
import type { Task } from "@suco/protocol/client";
import { describeFailure } from "../../services/host.ts";
import { loadOlder, pauseConversationTrim, retryConversation } from "../../stores/conversations.ts";
import { panel, revealMain } from "../../layouts/panels.ts";
import { drawers, mainView, openThread } from "../../stores/ui.ts";
import { t } from "../../platform/i18n.ts";

/** What is located: a delegation's block (by its task), or a recorded message. */
export type LocateTarget = { kind: "task"; taskId: string; number: number } | { kind: "item"; itemId: string };

export type Locating = {
  target: LocateTarget;
  /** The conversation it is in. */
  threadId: string;
  ordinal: number;
} & (
  | { phase: "loading" }
  /** `retry`: what trying again does (load the history again, or the older page that failed); `null`: it cannot help. */
  | { phase: "failed"; error: unknown; retry: "history" | "older" | null }
  /** Loaded back to the first page, and it is not there. */
  | { phase: "notFound" }
);

/** The locate under way or the last one that did not get there; `null` once it got there. */
export const locating = signal<Locating | null>(null);

/** The message list's row key of what is located. */
export const rowKeyOf = (target: LocateTarget) => (target.kind === "task" ? `task:${target.taskId}` : target.itemId);

function locate(target: LocateTarget, threadId: string, ordinal: number): void {
  // Pause any armed post-search trim immediately (before an in-flight RPC can truncate the located target)
  // while preserving the stored baseline floor for later recovery once the user returns to the bottom.
  pauseConversationTrim(threadId);
  // A retained list must see the target on activation, before it decides whether to scroll to the end.
  batch(() => {
    const view = mainView();
    if (view.kind !== "thread" || view.threadId !== threadId) openThread(threadId);
    // As a drawer the sidebar (where ⌘K may have been opened from) covers the conversation: out of the way.
    else if (drawers().sidebar) drawers.set({ ...drawers(), sidebar: false });
    // Only explicit navigation may uncover main. Late history pages must never take the keys from a newer tab.
    if (panel().coversMain) revealMain();
    locating.set({ target, threadId, ordinal, phase: "loading" });
  });
}

export function locateTask(task: Task): void {
  locate({ kind: "task", taskId: task.id, number: task.number }, task.requesterThreadId, task.ordinal);
}

export function locateMessage(threadId: string, itemId: string, ordinal: number): void {
  locate({ kind: "item", itemId }, threadId, ordinal);
}

/** After a failure: loads what failed again, and goes on from there. */
export function retryLocate(): void {
  const current = locating();
  if (current?.phase !== "failed" || current.retry === null) return;
  const { target, threadId, ordinal, retry } = current;
  // The load starts first (it clears the failure it retries), then the locate goes on: the other way round, the
  // message list would see the old failure still there and stop again at once.
  if (retry === "history") retryConversation(threadId);
  else void loadOlder(threadId);
  locate(target, threadId, ordinal);
}

/**
 * A locate in `threadId` that stopped on a failure trying again can mend: retrying the conversation's history from
 * its own error goes through it, so the locate goes on too.
 */
export function retryableLocateIn(threadId: string): boolean {
  const current = locating();
  return current !== null && current.threadId === threadId && current.phase === "failed" && current.retry !== null;
}

export function dismissLocate(): void {
  locating.set(null);
}

/**
 * The locate of `kind` for the conversation open now (one left for another conversation is not shown): the
 * delegations Tab shows a delegation's, the conversation a message's.
 */
export function locatingHere<K extends LocateTarget["kind"]>(
  kind: K,
): (Locating & { target: Extract<LocateTarget, { kind: K }> }) | null {
  const current = locating();
  const view = mainView();
  if (!current || current.target.kind !== kind || view.kind !== "thread" || view.threadId !== current.threadId) {
    return null;
  }
  return current as Locating & { target: Extract<LocateTarget, { kind: K }> };
}

export function locateLabel(current: Locating): string {
  const number = current.target.kind === "task" ? current.target.number : null;
  switch (current.phase) {
    case "loading":
      return number === null ? t("delegations.locateMessageLoading") : t("delegations.locateTaskLoading", { number });
    case "failed": {
      const error = describeFailure(current.error);
      return number === null
        ? t("delegations.locateMessageFailed", { error })
        : t("delegations.locateTaskFailed", { number, error });
    }
    case "notFound":
      return number === null ? t("delegations.locateMessageNotFound") : t("delegations.locateTaskNotFound", { number });
  }
}
