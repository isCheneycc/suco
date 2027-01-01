// Pure display-time localization for Host connection status errors (no NSH imports, usable in node:test).
import { tr } from "../stores/i18n.ts";
import type { HandshakeFailure } from "./connectionTarget.ts";

export type ConnectionErrorDescriptor =
  | { kind: "spawn_failed"; code: string; error: string }
  | { kind: "ready_timeout"; seconds: number }
  | { kind: "host_exited"; how: string }
  | { kind: "bootstrap_write_failed"; error: string }
  | { kind: "incompatible"; failure: HandshakeFailure }
  | { kind: "auth_failed"; error: string }
  | { kind: "handshake_timeout"; seconds: number }
  | { kind: "ticket_failed"; error: string }
  | { kind: "connect_failed"; error: string }
  | { kind: "socket_closed"; code: number; reason?: string }
  | { kind: "heartbeat_timeout"; seconds: number }
  | { kind: "closed" }
  | { kind: "not_connected" }
  | { kind: "replaced" }
  | { kind: "maintenance" }
  | { kind: "version_mismatch" }
  | { kind: "request_timeout"; method: string; seconds: number }
  | { kind: "pending_failed"; method: string; cause: ConnectionErrorDescriptor }
  | { kind: "raw"; message: string };

const INCOMPATIBLE_KEYS: Readonly<Record<HandshakeFailure, string>> = {
  session_revoked: "connection.incompatibleSessionRevoked",
  launch: "connection.incompatibleLaunch",
  environment_mismatch: "connection.incompatibleEnvMismatch",
  client_too_old: "connection.incompatibleClientTooOld",
  host_too_old: "connection.incompatibleHostTooOld",
  protocol: "connection.incompatibleProtocol",
};

const HANDSHAKE_FAILURES: ReadonlySet<string> = new Set(Object.keys(INCOMPATIBLE_KEYS));

/** Runtime type guard so third-party errors with unrelated `detail` properties are not misclassified. */
export function isConnectionErrorDescriptor(value: unknown): value is ConnectionErrorDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const d = value as Record<string, unknown>;
  switch (d.kind) {
    case "spawn_failed":
      return typeof d.code === "string" && typeof d.error === "string";
    case "ready_timeout":
    case "handshake_timeout":
    case "heartbeat_timeout":
      return typeof d.seconds === "number";
    case "host_exited":
      return typeof d.how === "string";
    case "bootstrap_write_failed":
    case "auth_failed":
    case "ticket_failed":
    case "connect_failed":
      return typeof d.error === "string";
    case "incompatible":
      return typeof d.failure === "string" && HANDSHAKE_FAILURES.has(d.failure);
    case "socket_closed":
      return typeof d.code === "number" && (d.reason === undefined || typeof d.reason === "string");
    case "closed":
    case "not_connected":
    case "replaced":
    case "maintenance":
    case "version_mismatch":
      return true;
    case "request_timeout":
      return typeof d.method === "string" && typeof d.seconds === "number";
    case "pending_failed":
      return typeof d.method === "string" && isConnectionErrorDescriptor(d.cause);
    case "raw":
      return typeof d.message === "string";
    default:
      return false;
  }
}

/** Translates a structured connection failure into the currently active UI language at render time. */
export function formatConnectionError(detail: ConnectionErrorDescriptor): string {
  switch (detail.kind) {
    case "spawn_failed":
      return tr("connection.spawnFailed", { code: detail.code, error: detail.error });
    case "ready_timeout":
      return tr("connection.readyTimeout", { seconds: detail.seconds });
    case "host_exited":
      return tr("connection.hostExited", { how: detail.how });
    case "bootstrap_write_failed":
      return tr("connection.bootstrapWriteFailed", { error: detail.error });
    case "incompatible":
      return tr(INCOMPATIBLE_KEYS[detail.failure]);
    case "auth_failed":
      return tr("connection.authFailed", { error: detail.error });
    case "handshake_timeout":
      return tr("connection.handshakeTimeout", { seconds: detail.seconds });
    case "ticket_failed":
      return tr("connection.ticketFailed", { error: detail.error });
    case "connect_failed":
      return tr("connection.connectFailed", { error: detail.error });
    case "socket_closed":
      return detail.reason
        ? tr("connection.socketClosedWithReason", { code: detail.code, reason: detail.reason })
        : tr("connection.socketClosed", { code: detail.code });
    case "heartbeat_timeout":
      return tr("connection.heartbeatTimeout", { seconds: detail.seconds });
    case "closed":
      return tr("connection.closed");
    case "not_connected":
      return tr("connection.notConnected");
    case "replaced":
      return tr("connection.replaced");
    case "maintenance":
      return tr("connection.maintenanceInProgress");
    case "version_mismatch":
      return tr("connection.versionMismatchTitle");
    case "request_timeout":
      return tr("connection.requestTimeout", { method: detail.method, seconds: detail.seconds });
    case "pending_failed":
      return `${detail.method}: ${formatConnectionError(detail.cause)}`;
    case "raw":
      return detail.message;
  }
}

/** Resolves the display string for `ConnectionStatus`, preferring the structured descriptor when present. */
export function describeConnectionError(
  error: string | null,
  detail?: ConnectionErrorDescriptor | null,
): string | null {
  if (detail) return formatConnectionError(detail);
  return error;
}
