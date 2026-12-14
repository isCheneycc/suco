// The app's single Host connection (one WebSocket for every subscription).
import { appInfo } from "nsh";
import { streamHandlers } from "../stores/host.ts";
import { HostConnection, RequestError } from "./connection.ts";
import { resolveHostCommand } from "./hostCommand.ts";

export const connection = new HostConnection(resolveHostCommand(), streamHandlers, {
  // Development runs from a terminal: show the Host's log there. A packaged Host writes host.log in its data dir.
  echoHostLogs: appInfo().development,
});

/** A user-facing line for a failed request: the Host's own message, kept raw. */
export function describeFailure(error: unknown): string {
  if (error instanceof RequestError) return error.reason ? `${error.reason}: ${error.message}` : error.message;
  return error instanceof Error ? error.message : String(error);
}
