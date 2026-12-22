// Pure key helper for delegation failure read tracking (`sidebarModel.ts`, `side.ts`).
import type { Task } from "@suco/protocol/client";

/** One failure of a task: run again and failing again, it is a new one, unread again. */
export const failureKey = (task: Task): string => `${task.id}:${task.generation}:${task.completedAt ?? task.updatedAt}`;
