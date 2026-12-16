// The app's single Host connection (one WebSocket for every subscription).
import { appInfo } from "nsh";
import { describeError } from "../stores/errors.ts";
import { streamHandlers } from "../stores/host.ts";
import { HostConnection } from "./connection.ts";
import { resolveHostCommand } from "./hostCommand.ts";

export const connection = new HostConnection(resolveHostCommand(), streamHandlers, {
  // Development runs from a terminal: show the Host's log there. A packaged Host writes host.log in its data dir.
  echoHostLogs: appInfo().development,
});

/** A user-facing line for a failed request: translates known stable error codes while keeping raw diagnostic context. */
export function describeFailure(error: unknown): string {
  return describeError(error);
}
