import type { Task } from "@suco/protocol/client";
import type { OrchestrationState } from "./orchestrationState.ts";

export type RequestLink =
  | { kind: "side"; sourceThreadId: string; targetThreadId: string }
  | { kind: "child"; task: Task; targetThreadId: string };

/** Background prompts remain discoverable even when the target has no tab or conversation subscription. */
export function workbenchRequests(state: OrchestrationState): RequestLink[] {
  const links: RequestLink[] = [];
  if (!state.pendingRequests.size) return links;
  const tasks = new Map([...state.tasks.values()].map((t) => [t.childThreadId, t]));
  for (const [targetThreadId, requests] of state.pendingRequests) {
    const t = state.threads.get(targetThreadId);
    if (!t || t.archivedAt !== null || !requests.some((r) => r.threadId === targetThreadId && r.status === "pending"))
      continue;
    if (t.origin === "side") {
      if (t.parentThreadId && state.threads.has(t.parentThreadId)) {
        links.push({ kind: "side", sourceThreadId: t.parentThreadId, targetThreadId });
      }
    } else {
      const task = tasks.get(targetThreadId);
      if (task && state.threads.has(task.requesterThreadId)) links.push({ kind: "child", task, targetThreadId });
    }
  }
  return links;
}
