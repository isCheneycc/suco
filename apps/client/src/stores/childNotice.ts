// The line a parent conversation shows for a message from Suco about one of its child conversations with no task:
// a report its agent sent (`report_to_parent`), or a sync from before reports replaced it. Their text is for the
// parent's agent, so only the child's name shows.
import type { QueuedStatus } from "./conversation.ts";
import { isParentReport, type Task } from "@suco/protocol/client";
import { tr } from "./i18n.ts";

/** `childTitle`: the child's name as the list shows it; `undefined` when it is gone or not known. */
export function childNoticeText(text: string, childTitle: string | undefined): string {
  if (isParentReport(text)) {
    return childTitle === undefined
      ? tr("childNotice.reportGeneric")
      : tr("childNotice.reportNamed", { title: childTitle });
  }
  return childTitle === undefined ? tr("childNotice.syncGeneric") : tr("childNotice.syncNamed", { title: childTitle });
}

/** System entries carry private instructions. Only display a known event label and the queue state. */
export function queuedSystemNotice(
  status: QueuedStatus,
  task: Pick<Task, "title" | "status"> | undefined,
  childReport: string | null,
): string {
  const event =
    childReport ??
    (!task
      ? tr("childNotice.taskReturnedGeneric")
      : task.status === "denied"
        ? tr("childNotice.taskDeniedNamed", { title: task.title })
        : tr("childNotice.taskReturnedNamed", { title: task.title }));
  const state =
    status === "next"
      ? tr("childNotice.stateNext")
      : status === "paused"
        ? tr("childNotice.statePaused")
        : tr("childNotice.stateWaiting");
  return tr("childNotice.queuedNotice", { event, state });
}
