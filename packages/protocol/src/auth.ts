import { z } from "zod";
import { EnvironmentId, type HostIdentity, LAUNCH_PROTOCOL_VERSION } from "./host.ts";

// Local auth handshake:
// readiness proof → bootstrap token → session token → one-shot WebSocket ticket.

/** GET `${READINESS_PATH}?challenge=…` → `{ proof: HMAC-SHA256(secret, readinessMessage(...)) }`. */
export const READINESS_PATH = "/.well-known/suco/readiness";
/** The launcher generates a fresh random challenge for each proof and consumes the response once. */
export function readinessMessage(challenge: string, host: HostIdentity): string {
  return `suco-readiness:${LAUNCH_PROTOCOL_VERSION}:${host.mode}:${host.environmentId}:${host.hostInstanceId}:${challenge}`;
}
export const READINESS_CHALLENGE_MAX_LENGTH = 128;

/** Bootstrap token = HMAC-SHA256(secret, BOOTSTRAP_TOKEN_PREFIX + floor(now / BOOTSTRAP_WINDOW_MS)), hex. */
export const BOOTSTRAP_TOKEN_PREFIX = "suco-bootstrap:";
export const BOOTSTRAP_WINDOW_MS = 5 * 60 * 1000;

export const PAIR_PATH = "/auth/pair";
export const SESSION_PATH = "/auth/session";
export const WS_TICKET_PATH = "/auth/ws-ticket";
export const WS_PATH = "/ws";
/**
 * POST `${RESOURCES_PATH}?name=<file name>&mime=<type>` with the session's bearer token and the bytes as an
 * `application/octet-stream` body → the `ResourceRef` the Host keeps. Too large for a WebSocket frame.
 */
export const RESOURCES_PATH = "/resources";
/** Only short-lived single-resource capabilities belong in native Image URLs. */
export function resourceContentPath(ticket: string): string {
  return `${RESOURCES_PATH}/content?ticket=${encodeURIComponent(ticket)}`;
}
export const WS_TICKET_TTL_MS = 30 * 1000;

/** What a session may do; every RPC method declares the scope it needs. */
export const Scope = z.enum(["read", "write", "approve", "exec", "mount", "export", "admin"]);
export type Scope = z.infer<typeof Scope>;

export const ReadinessResponse = z.object({ proof: z.string().regex(/^[0-9a-f]{64}$/) });
export type ReadinessResponse = z.infer<typeof ReadinessResponse>;

export const SessionRequest = z.object({ bootstrapToken: z.string().regex(/^[0-9a-f]{64}$/) });
export type SessionRequest = z.infer<typeof SessionRequest>;

export const Scopes = z
  .array(Scope)
  .max(Scope.options.length)
  .refine((items) => new Set(items).size === items.length);
const Name = z.string().trim().min(1).max(128);
export const PairRequest = z.object({
  pairingCode: z.string().min(1).max(256),
  deviceId: Name,
  deviceName: Name,
});
export type PairRequest = z.infer<typeof PairRequest>;
export const PairingOptions = z.object({
  subjectId: Name,
  scopes: Scopes,
  ttlMs: z
    .number()
    .int()
    .positive()
    .max(60 * 60 * 1000),
});
export type PairingOptions = z.infer<typeof PairingOptions>;
export const DeviceSession = z.object({
  sessionId: z.uuid(),
  subjectId: Name,
  deviceId: Name,
  deviceName: Name,
  environmentId: EnvironmentId,
  scopes: Scopes,
  authVersion: z.number().int().positive(),
  createdAt: z.number().int(),
  expiresAt: z.number().int(),
  revokedAt: z.number().int().nullable(),
  lastSeenAt: z.number().int(),
});
export type DeviceSession = z.infer<typeof DeviceSession>;

export const SessionResponse = DeviceSession.pick({
  sessionId: true,
  environmentId: true,
  scopes: true,
  authVersion: true,
  expiresAt: true,
}).extend({
  sessionToken: z.string().min(32),
});
export type SessionResponse = z.infer<typeof SessionResponse>;

export const TicketResponse = z.object({
  ticket: z.string().min(32),
  authVersion: z.number().int().positive(),
  expiresAt: z.number().int(),
});
export type TicketResponse = z.infer<typeof TicketResponse>;

/** Body of every non-2xx HTTP response from the Host. */
export const HttpError = z.object({ code: z.string(), message: z.string() });
export type HttpError = z.infer<typeof HttpError>;
