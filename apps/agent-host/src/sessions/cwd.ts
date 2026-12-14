import { resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import type { Thread } from "@suco/protocol";
import type { ReadModel } from "../orchestration/readModel.ts";

/** The binding is fixed at creation. A missing workspace must never redirect a session. */
export function threadCwd(read: ReadModel, thread: Pick<Thread, "workspaceId">): string {
  const w = read.requireWorkspace(thread.workspaceId);
  if (
    w.kind === "worktree" &&
    (!w.managed || w.deliveryState === "removed" || resolveCheckout(w).checkoutId !== w.checkoutId)
  )
    throw new Error("managed checkout changed");
  return w.path;
}
