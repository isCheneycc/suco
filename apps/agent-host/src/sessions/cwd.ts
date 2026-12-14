import { assertManagedCheckout } from "../workspaces/checkoutIdentity.ts";
import type { Thread } from "@suco/protocol";
import type { ReadModel } from "../orchestration/readModel.ts";

/** The binding is fixed at creation. A missing workspace must never redirect a session. */
export function threadCwd(read: ReadModel, thread: Pick<Thread, "workspaceId">): string {
  const w = read.requireWorkspace(thread.workspaceId);
  if (w.kind === "worktree") assertManagedCheckout(w);
  return w.path;
}
