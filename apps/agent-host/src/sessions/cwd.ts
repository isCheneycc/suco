import type { Thread } from "@suco/protocol";
import type { ReadModel } from "../orchestration/readModel.ts";

/** The binding is fixed at creation. A missing workspace must never redirect a session. */
export function threadCwd(read: ReadModel, thread: Pick<Thread, "workspaceId">): string {
  return read.requireWorkspace(thread.workspaceId).path;
}
