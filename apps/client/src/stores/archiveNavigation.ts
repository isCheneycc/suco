// Pure navigation decisions when archiving or undoing an archive of conversations.
// Kept free of NSH imports so `node:test` can verify every edge case directly.
import type { Thread } from "@suco/protocol/client";

export type ArchiveMainView = { kind: "home" } | { kind: "thread"; threadId: string } | { kind: "archived" };

type ArchivableThread = Pick<Thread, "id" | "parentThreadId" | "archivedAt">;

/**
 * Whether receiving a live `thread.archived` event should take the main view back to Home.
 * Triggered strictly by the transition event (not by `archivedAt !== null` state) so users can still
 * open archived conversations from ArchivedView or ⌘K to read history.
 */
export function shouldLeaveOnArchived(view: ArchiveMainView, archivedThreadId: string): boolean {
  return view.kind === "thread" && view.threadId === archivedThreadId;
}

/**
 * Fallback after `thread.archive` RPC succeeds: if a reconnect caught up via full snapshot rather than
 * delivering individual `thread.archived` events, leave when the view is still sitting on the thread
 * that was active before the command and is now archived.
 */
export function archivedSessionToLeaveAfterDispatch(
  viewingBefore: string | null,
  currentView: ArchiveMainView,
  threads: ReadonlyMap<string, Pick<Thread, "archivedAt">>,
): string | null {
  if (viewingBefore === null) return null;
  if (currentView.kind !== "thread" || currentView.threadId !== viewingBefore) return null;
  const current = threads.get(viewingBefore);
  return current && current.archivedAt !== null ? viewingBefore : null;
}

/** True when `candidateId` is an unarchived descendant of `ancestorId` (cycle-safe). */
function isUnarchivedDescendant(
  candidateId: string,
  ancestorId: string,
  threads: ReadonlyMap<string, ArchivableThread>,
): boolean {
  const seen = new Set<string>();
  let current = threads.get(candidateId);
  if (!current || current.archivedAt !== null) return false;
  while (current && current.parentThreadId !== null) {
    if (current.parentThreadId === ancestorId) return true;
    if (seen.has(current.parentThreadId)) return false;
    seen.add(current.parentThreadId);
    current = threads.get(current.parentThreadId);
  }
  return false;
}

/**
 * Which thread the archive undo toast should reopen when clicked, or `null` if archiving did not displace
 * the currently viewed active thread.
 */
export function archiveUndoReturnThreadId(
  viewingBefore: string | null,
  archivedRootId: string,
  includeChildren: boolean,
  threads: ReadonlyMap<string, ArchivableThread>,
): string | null {
  if (viewingBefore === null) return null;
  const viewed = threads.get(viewingBefore);
  if (!viewed || viewed.archivedAt !== null) return null;
  if (viewingBefore === archivedRootId) return viewingBefore;
  if (includeChildren && isUnarchivedDescendant(viewingBefore, archivedRootId, threads)) return viewingBefore;
  return null;
}

/**
 * Reopen the previously viewed thread on undo only if the user is still on Home (where archiving took them)
 * and the thread is now restored (unarchived).
 */
export function shouldReopenAfterArchiveUndo(
  returnThreadId: string | null,
  currentView: ArchiveMainView,
  threads: ReadonlyMap<string, Pick<Thread, "archivedAt">>,
): boolean {
  if (returnThreadId === null || currentView.kind !== "home") return false;
  const thread = threads.get(returnThreadId);
  return thread !== undefined && thread.archivedAt === null;
}
