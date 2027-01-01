// Session-list actions: each one is a command to the Host; failures show the Host's message. A view
// whose thread disappears goes home by itself (App.tsx).
import { randomUUID } from "crypto";
import { signal, untracked } from "nsh";
import { AlertDialog } from "nsh/base";
import type { ClientCommand, Project, Thread, ThreadGroup } from "@suco/protocol/client";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { activeLocale, t, tp } from "../../platform/i18n.ts";
import {
  archivedSessionToLeaveAfterDispatch,
  archiveUndoReturnThreadId,
  shouldReopenAfterArchiveUndo,
} from "../../stores/archiveNavigation.ts";
import { shortName, threadsInGroup } from "../../stores/groups.ts";
import { orchestration, providers } from "../../stores/host.ts";
import { providerDisplayName } from "../../stores/providerMeta.ts";
import { descendantsOf, topRowOf } from "../../stores/sidebarModel.ts";
import { dismissToast, showToast } from "../../stores/toast.ts";
import { expandThreadChildren, hideProject, mainView, openHome, openThread, unhideProject } from "../../stores/ui.ts";

/** Why `run` failed: the rejection code for a refused command, else `null`. */
type Outcome = { ok: true } | { ok: false; reason: string | null };

/** Sends a command; on failure says so in a toast (unless `quiet` covers the rejection) and reports it. */
async function run(command: ClientCommand, failure: string, quiet: readonly string[] = []): Promise<Outcome> {
  try {
    await connection.dispatch(command);
    return { ok: true };
  } catch (error) {
    const reason = error instanceof RequestError ? error.reason : null;
    if (reason === null || !quiet.includes(reason)) {
      const sep = activeLocale() === "en" ? ": " : "：";
      showToast(`${failure}${sep}${describeFailure(error)}`, { tone: "error" });
    }
    return { ok: false, reason };
  }
}

/** Running turns are stopped before a delete commits, which can take the provider a moment. */
function stoppingNotice(running: number): number | null {
  return running > 0 ? showToast(tp("threads.stoppingRunning.one", "threads.stoppingRunning.other", running)) : null;
}

export function renameThread(thread: Thread, title: string) {
  const trimmed = title.trim();
  if (trimmed === thread.title) return;
  void run({ type: "thread.rename", threadId: thread.id, title: trimmed }, t("threads.renameFailed"));
}

export function setPinned(thread: Thread, pinned: boolean) {
  void run(
    { type: "thread.setPinned", threadId: thread.id, pinned },
    pinned ? t("threads.pinFailed") : t("threads.unpinFailed"),
  );
}

/**
 * "提到侧边栏" / "移出侧边栏": a delegation listed in the sidebar under its conversation, or no longer.
 * Brought in, the row it shows under opens so it is seen there.
 */
export async function setPromoted(thread: Thread, promoted: boolean): Promise<void> {
  const outcome = await run(
    { type: "thread.setPromoted", threadId: thread.id, promoted },
    promoted ? t("threads.promoteFailed") : t("threads.demoteFailed"),
  );
  if (!outcome.ok || !promoted || thread.parentThreadId === null) return;
  const top = topRowOf(orchestration(), thread.parentThreadId);
  if (top !== null) expandThreadChildren(top);
}

/** Expands the top-level row showing `parentId`'s children and opens `childThreadId`. */
export function revealChildConversation(parentId: string, childThreadId: string): void {
  const top = topRowOf(orchestration(), parentId);
  if (top !== null) expandThreadChildren(top);
  openThread(childThreadId);
}

/** Archives with an undo toast; asks first whether children go too. */
export async function archiveThread(thread: Thread) {
  const children = descendantsOf(orchestration(), thread.id).filter((item) => item.archivedAt === null);
  let includeChildren = false;
  if (children.length > 0) {
    const { action } = await AlertDialog.show({
      title: t("threads.archiveTitle"),
      description: tp("threads.archiveWithChildrenDesc.one", "threads.archiveWithChildrenDesc.other", children.length),
      actions: [
        { id: "all", label: t("threads.archiveAll") },
        { id: "one", label: t("threads.archiveOnlyThis") },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
      closeOnEscape: true,
    });
    if (action !== "all" && action !== "one") return;
    includeChildren = action === "all";
  }
  const beforeView = untracked(mainView);
  const viewingBefore = beforeView.kind === "thread" ? beforeView.threadId : null;
  const returnThreadId = archiveUndoReturnThreadId(
    viewingBefore,
    thread.id,
    includeChildren,
    untracked(orchestration).threads,
  );
  if (!(await run({ type: "thread.archive", threadId: thread.id, includeChildren }, t("threads.archiveFailed"))).ok)
    return;
  if (
    archivedSessionToLeaveAfterDispatch(viewingBefore, untracked(mainView), untracked(orchestration).threads) !== null
  ) {
    openHome();
  }
  showToast(
    includeChildren
      ? tp("threads.archivedWithChildrenDone.one", "threads.archivedWithChildrenDone.other", children.length)
      : t("threads.archivedDone"),
    {
      action: {
        label: t("threads.undo"),
        run: () => {
          void run(
            { type: "thread.unarchive", threadId: thread.id, withArchivedWith: true },
            t("threads.undoArchiveFailed"),
          ).then((outcome) => {
            if (!outcome.ok) return;
            if (shouldReopenAfterArchiveUndo(returnThreadId, untracked(mainView), untracked(orchestration).threads)) {
              openThread(returnThreadId!);
            }
          });
        },
      },
    },
  );
}

/** Restores an archived conversation with the threads archived along with it, in one command. */
export async function unarchiveThread(thread: Thread): Promise<void> {
  const along = descendantsOf(orchestration(), thread.id).filter((item) => item.archivedWith === thread.id);
  if (
    !(await run({ type: "thread.unarchive", threadId: thread.id, withArchivedWith: true }, t("threads.restoreFailed")))
      .ok
  )
    return;
  showToast(
    along.length > 0
      ? tp("threads.restoredWithChildrenDone.one", "threads.restoredWithChildrenDone.other", along.length)
      : t("threads.restoredDone"),
  );
}

type DeletionTarget = { kind: "thread"; thread: Thread } | { kind: "project"; project: Project };

/** Refusals after which the confirmation comes again, from a fresh preview that shows what changed. */
const ASK_AGAIN = ["deletion_scope_changed", "restart_required"];

/**
 * Deletes a thread with its descendants, or removes a project with its threads (files on disk stay), after a
 * confirmation that says what goes. The Host works out the set; the command carries the digest of the
 * one confirmed, so a set that changed meanwhile is refused and confirmed again. Running threads are stopped
 * first, by force if need be; when that needs Codex's shared process restarted while other sessions
 * run on it, the delete is refused and confirmed again with how many the restart interrupts.
 */
async function confirmDeletion(target: DeletionTarget): Promise<void> {
  const failure = target.kind === "thread" ? t("threads.deleteFailed") : t("projects.removeFailed");
  let preview;
  try {
    preview = await connection.request(
      "threads.deletionPreview",
      target.kind === "thread"
        ? { kind: "thread", threadId: target.thread.id }
        : { kind: "project", projectId: target.project.id },
    );
  } catch (error) {
    const sep = activeLocale() === "en" ? ": " : "：";
    showToast(`${failure}${sep}${describeFailure(error)}`, { tone: "error" });
    return;
  }
  const lines =
    target.kind === "thread"
      ? [
          t("threads.deleteDesc"),
          ...(preview.threads > 1
            ? [tp("threads.deleteChildrenDesc.one", "threads.deleteChildrenDesc.other", preview.threads - 1)]
            : []),
        ]
      : [
          preview.threads > 0
            ? tp("projects.removeWithThreads.one", "projects.removeWithThreads.other", preview.threads)
            : t("projects.removeKeepFiles"),
        ];
  if (preview.running > 0)
    lines.push(tp("threads.deleteStopRunningDesc.one", "threads.deleteStopRunningDesc.other", preview.running));
  if (preview.restart && preview.restart.othersRunning > 0) {
    const name = providerDisplayName(preview.restart.provider, providers());
    lines.push(
      tp(
        "threads.deleteRestartProviderDesc.one",
        "threads.deleteRestartProviderDesc.other",
        preview.restart.othersRunning,
        {
          name,
        },
      ),
    );
  }
  const { action } = await AlertDialog.show({
    title:
      target.kind === "thread" ? t("threads.deleteTitle") : t("projects.removeTitle", { name: target.project.name }),
    description: lines.join(activeLocale() === "en" ? " " : ""),
    actions: [
      {
        id: "delete",
        label: target.kind === "thread" ? t("threads.delete") : t("projects.removeAction"),
        role: "destructive",
      },
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
    ],
    closeOnEscape: true,
  });
  if (action !== "delete") return;
  const notice = stoppingNotice(preview.running);
  const confirmed = { digest: preview.digest, restartInterrupting: preview.restart?.othersRunning ?? null };
  const outcome = await run(
    target.kind === "thread"
      ? { type: "thread.delete", threadId: target.thread.id, confirmed }
      : { type: "project.delete", projectId: target.project.id, confirmed },
    failure,
    ASK_AGAIN,
  );
  if (notice !== null) dismissToast(notice);
  if (outcome.ok || !ASK_AGAIN.includes(outcome.reason ?? "")) return;
  const state = orchestration();
  if (target.kind === "thread") {
    const thread = state.threads.get(target.thread.id);
    if (thread) await confirmDeletion({ kind: "thread", thread });
  } else {
    const project = state.projects.get(target.project.id);
    if (project) await confirmDeletion({ kind: "project", project });
  }
}

export function deleteThread(thread: Thread): Promise<void> {
  return confirmDeletion({ kind: "thread", thread });
}

export async function renameProject(project: Project) {
  const { action, value } = await AlertDialog.show({
    title: t("projects.renameTitle"),
    actions: [
      { id: "cancel", label: t("common.cancel"), role: "cancel" },
      { id: "save", label: t("threads.save") },
    ],
    input: { defaultValue: project.name, selectTextOnFocus: true, required: true },
    closeOnEscape: true,
  });
  const name = value?.trim() ?? "";
  if (action !== "save" || name === "" || name === project.name) return;
  void run({ type: "project.rename", projectId: project.id, name }, t("projects.renameFailed"));
}

export function removeProject(project: Project): Promise<void> {
  return confirmDeletion({ kind: "project", project });
}

/** Hides an empty project from the sidebar with an undo toast (project and archived sessions stay intact). */
export function hideEmptyProject(project: Project): void {
  if (!hideProject(project.id)) return;
  showToast(t("projects.hiddenDone", { name: project.name }), {
    action: {
      label: t("threads.undo"),
      run: () => {
        if (untracked(orchestration).projects.has(project.id)) unhideProject(project.id);
      },
    },
  });
}

// ---------- sidebar groups ----------

let nextGroupDialogOpening = 0;

/**
 * The group name dialog: "新建分组" (with `moveThreadId`, the conversation goes into it once made) or "重命名分组",
 * with a unique opening id; closed when `null`.
 */
export type GroupDialogState =
  | { opening: number; kind: "create"; moveThreadId: string | null }
  | { opening: number; kind: "rename"; groupId: string };
export const groupDialog = signal<GroupDialogState | null>(null);

export function openNewGroup(moveThreadId: string | null = null): void {
  groupDialog.set({ opening: ++nextGroupDialogOpening, kind: "create", moveThreadId });
}

export function openRenameGroup(groupId: string): void {
  groupDialog.set({ opening: ++nextGroupDialogOpening, kind: "rename", groupId });
}

/** One "创建" of the dialog as sent: when its answer did not come, the same ids go again, so a retry never makes two. */
export interface GroupAttempt {
  groupId: string;
  commandId: string;
  name: string;
}

export const newGroupAttempt = (name: string): GroupAttempt => ({
  groupId: randomUUID(),
  commandId: randomUUID(),
  name: name.trim(),
});

type DialogOutcome = { ok: true } | { ok: false; error: string; unknown: boolean };

async function dispatchForDialog(command: ClientCommand, commandId?: string): Promise<DialogOutcome> {
  try {
    await connection.dispatch(command, commandId);
    return { ok: true };
  } catch (error) {
    const unknown = error instanceof RequestError && (error.code === "connection_lost" || error.code === "timeout");
    return { ok: false, error: describeFailure(error), unknown };
  }
}

/**
 * Makes the group of `attempt`. What follows (showing it, moving a conversation in) is the dialog's, once it knows the
 * answer is still its own.
 */
export function createGroup(attempt: GroupAttempt): Promise<DialogOutcome> {
  return dispatchForDialog({ type: "group.create", groupId: attempt.groupId, name: attempt.name }, attempt.commandId);
}

export function renameGroup(group: ThreadGroup, name: string): Promise<DialogOutcome> {
  const trimmed = name.trim();
  if (trimmed === group.name) return Promise.resolve({ ok: true });
  return dispatchForDialog({ type: "group.rename", groupId: group.id, name: trimmed });
}

/** Moves a conversation into `group`, or out of the one it is in (`null`), saying so in a toast. */
export async function moveToGroup(thread: Thread, group: Pick<ThreadGroup, "id" | "name"> | null): Promise<void> {
  const outcome = await run(
    { type: "thread.setGroup", threadId: thread.id, groupId: group?.id ?? null },
    t("threads.groupMoveFailed"),
  );
  if (outcome.ok) showToast(group ? t("threads.groupMovedIn", { name: group.name }) : t("threads.groupMovedOut"));
}

/**
 * Deletes a group; its conversations go back under their projects, none is deleted. A group with conversations in it
 * (archived ones too) asks first.
 */
export async function deleteGroup(group: ThreadGroup): Promise<void> {
  if (threadsInGroup(orchestration(), group.id) > 0) {
    const { action } = await AlertDialog.show({
      // A native alert wraps its title: a long name is cut so it stays one line.
      title: t("threads.groupDeleteTitle", { name: shortName(group.name) }),
      description: t("threads.groupDeleteDesc"),
      actions: [
        { id: "delete", label: t("sidebar.deleteGroup"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
      closeOnEscape: true,
    });
    if (action !== "delete") return;
  }
  void run({ type: "group.delete", groupId: group.id }, t("threads.groupDeleteFailed"));
}
