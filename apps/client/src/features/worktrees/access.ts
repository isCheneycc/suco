import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { canStartIsolated, worktreeAccess, worktreeFailure } from "../../stores/worktrees.ts";

export function access() {
  const status = connection.status();
  if (status.failure === "session_revoked") return "forbidden";
  return worktreeAccess(status.phase === "ready" ? connection.resourceSession()?.scopes : undefined);
}

export function canCreate() {
  return (
    connection.status().phase === "ready" &&
    connection.capabilities()?.actions.dispatch === true &&
    canStartIsolated(connection.resourceSession()?.scopes)
  );
}

export function failureMessage(error: unknown) {
  return worktreeFailure(error instanceof RequestError ? error.reason : null, describeFailure(error));
}
