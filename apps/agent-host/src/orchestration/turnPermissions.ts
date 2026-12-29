import type { PermissionMode, Thread, Turn } from "@suco/protocol";
import { atLeastAsStrict } from "../harnesses/permissions.ts";
import type { ReadModel } from "./readModel.ts";

/** A request inherits both its owner and its authority from the same work. A user's
 * own turn takes precedence even if a delegated task is waiting in this thread. */
export function delegationSource(read: ReadModel, thread: Thread) {
  const turn = read.activeTurn(thread.id);
  if (turn) {
    return {
      authority: turnPermission(read, thread.permissionMode, turn),
      outerTaskId: turn.taskId,
      outerGeneration: turn.generation,
    };
  }
  const own = read.taskOfChild(thread.id);
  return own?.status === "running"
    ? {
        authority: capPermission(thread.permissionMode, own.permissionMode),
        outerTaskId: own.id,
        outerGeneration: own.generation,
      }
    : { authority: thread.permissionMode, outerTaskId: null, outerGeneration: null };
}

/** Each generation owns its grant. A later follow-up or an idle parent cannot widen a running turn. */
export function turnPermission(read: ReadModel, selected: PermissionMode, turn: Turn | undefined): PermissionMode {
  if (!turn?.taskId) return selected;
  const input = read.turnInput(turn.id);
  const grant = input?.kind === "user_message" ? input.delegationGrant : undefined;
  return capPermission(selected, grant ?? "plan");
}

export function capPermission(selected: PermissionMode, grant: PermissionMode): PermissionMode {
  return atLeastAsStrict(selected, grant) ? selected : grant;
}
