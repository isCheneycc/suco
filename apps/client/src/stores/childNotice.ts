// The line a parent conversation shows for a message from Suco about one of its child conversations with no task:
// a report its agent sent (`report_to_parent`), or a sync from before reports replaced it. Their text is for the
// parent's agent, so only the child's name shows.
import type { QueuedStatus } from "./conversation.ts";
import { isParentReport, type Task } from "@suco/protocol";

/** `childTitle`: the child's name as the list shows it; `undefined` when it is gone or not known. */
export function childNoticeText(text: string, childTitle: string | undefined): string {
  if (isParentReport(text)) return childTitle === undefined ? "已收到子会话的汇报" : `已收到「${childTitle}」的汇报`;
  return childTitle === undefined ? "已同步子会话的回复" : `已同步「${childTitle}」的回复`;
}

/** System entries carry private instructions. Only display a known event label and the queue state. */
export function queuedSystemNotice(
  status: QueuedStatus,
  task: Pick<Task, "title" | "status"> | undefined,
  childReport: string | null,
): string {
  const event =
    childReport ??
    (!task ? "委派任务已交回" : task.status === "denied" ? `已拒绝委派「${task.title}」` : `「${task.title}」已交回`);
  const state = status === "next" ? "本轮结束后处理" : status === "paused" ? "已暂停" : "排队中";
  return `${event}，${state}`;
}
