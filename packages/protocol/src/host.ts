import { z } from "zod";

/** Local process startup and the WebSocket contract evolve independently. */
export const LAUNCH_PROTOCOL_VERSION = 1;
/** The launcher must not repeatedly restart an incompatible binary. */
export const LAUNCH_MISMATCH_EXIT_CODE = 78;
export const MIN_PROTOCOL_VERSION = 60;
export const MAX_PROTOCOL_VERSION = 60;
export const PROTOCOL_VERSION = MAX_PROTOCOL_VERSION;

/** CLI flag passed to the Host entrypoint to execute one-shot exclusive database compaction. */
export const MAINTENANCE_COMPACT_FLAG = "--maintenance=compact-db";

export const StorageAutoVacuum = z.enum(["none", "full", "incremental"]);
export type StorageAutoVacuum = z.infer<typeof StorageAutoVacuum>;

export const HostMode = z.enum(["hosted", "daemon"]);
export type HostMode = z.infer<typeof HostMode>;
export const EnvironmentId = z.uuid();
export const HostIdentity = z.object({
  environmentId: EnvironmentId,
  hostInstanceId: z.uuid(),
  mode: HostMode,
});
export type HostIdentity = z.infer<typeof HostIdentity>;

export const ProtocolRange = z.object({
  minProtocolVersion: z.number().int().positive(),
  maxProtocolVersion: z.number().int().positive(),
});
export type ProtocolRange = z.infer<typeof ProtocolRange>;
export const SUPPORTED_PROTOCOLS: ProtocolRange = {
  minProtocolVersion: MIN_PROTOCOL_VERSION,
  maxProtocolVersion: MAX_PROTOCOL_VERSION,
};
export function validRange(range: ProtocolRange): boolean {
  return range.minProtocolVersion <= range.maxProtocolVersion;
}

/** Both ranges must have passed validation. Never downgrade the authentication handshake. */
export function negotiateProtocol(client: ProtocolRange, host: ProtocolRange = SUPPORTED_PROTOCOLS) {
  if (client.maxProtocolVersion < host.minProtocolVersion) return "client_too_old";
  if (host.maxProtocolVersion < client.minProtocolVersion) return "host_too_old";
  return Math.min(client.maxProtocolVersion, host.maxProtocolVersion);
}

/** Absent flags mean unsupported. Unknown keys are stripped. Capabilities confer no permissions. */
const flag = z.boolean().default(false);
export const HostCapabilities = z.object({
  mode: HostMode,
  streams: z.object({ orchestration: flag, providers: flag, live: flag }),
  actions: z.object({ dispatch: flag, uploadAttachment: flag, readImages: flag, resolveLocal: flag }),
  limits: z.object({
    hostFrameBytes: z.number().int().positive(),
    clientFrameBytes: z.number().int().positive(),
    attachmentBytes: z.number().int().positive(),
  }),
});
export type HostCapabilities = z.infer<typeof HostCapabilities>;

/**
 * What the client writes to the Host's stdin as one JSON line right after spawning it.
 * The secret never goes into argv, the environment or logs. stdin then stays open: EOF means the client is gone.
 */
export const HostBootstrap = z.object({
  launchProtocolVersion: z.literal(LAUNCH_PROTOCOL_VERSION),
  /** 32 random bytes, hex. */
  secret: z.string().regex(/^[0-9a-f]{64}$/),
  /** Absolute directory for state.sqlite and host.log. */
  dataDir: z.string().min(1),
  /** First port tried; defaults to 47100. */
  portBase: z.number().int().min(1024).max(65535).optional(),
});
export type HostBootstrap = z.infer<typeof HostBootstrap>;

/**
 * The single line the Host prints to stdout once it is listening (all logs go to stderr).
 * The client reads it to learn the port, then proves the Host's identity.
 */
export const HostReady = HostIdentity.extend({
  type: z.literal("ready"),
  launchProtocolVersion: z.literal(LAUNCH_PROTOCOL_VERSION),
  ...ProtocolRange.shape,
  port: z.number().int().min(1).max(65535),
  pid: z.number().int().positive(),
  node: z.string().min(1),
}).refine(validRange);
export type HostReady = z.infer<typeof HostReady>;

function parseJsonLine<T>(line: string, schema: z.ZodType<T>): T | null {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return null;
  }
  const result = schema.safeParse(json);
  return result.success ? result.data : null;
}

/** Parses one stdout line from the Host; anything that is not a valid ready message yields `null`. */
export function parseHostReadyLine(line: string): HostReady | null {
  return parseJsonLine(line, HostReady);
}

/**
 * Stdin JSON line sent by the desktop launcher to the Host entrypoint invoked with `MAINTENANCE_COMPACT_FLAG`.
 * Carries `dataDir` and `expectedEnvironmentId` over stdin rather than CLI arguments.
 */
export const MaintenanceCompactRequest = z.object({
  launchProtocolVersion: z.literal(LAUNCH_PROTOCOL_VERSION),
  action: z.literal("compact_database"),
  dataDir: z.string().min(1),
  expectedEnvironmentId: EnvironmentId,
});
export type MaintenanceCompactRequest = z.infer<typeof MaintenanceCompactRequest>;

export const MaintenanceCompactErrorCode = z.enum([
  "data_dir_locked",
  "environment_mismatch",
  "insufficient_disk_space",
  "database_invalid",
  "failed",
]);
export type MaintenanceCompactErrorCode = z.infer<typeof MaintenanceCompactErrorCode>;

/** Single stdout JSON line written by the exclusive maintenance process upon completion or structured refusal. */
export const MaintenanceCompactResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    beforeBytes: z.number().int().nonnegative(),
    afterBytes: z.number().int().nonnegative(),
    reclaimedBytes: z.number().int(),
    autoVacuum: StorageAutoVacuum,
    prunedEvents: z.number().int().nonnegative(),
    prunedOutbox: z.number().int().nonnegative(),
    prunedReceipts: z.number().int().nonnegative(),
    ftsRebuildScheduled: z.boolean(),
  }),
  z.object({
    ok: z.literal(false),
    code: MaintenanceCompactErrorCode,
    message: z.string(),
    requiredBytes: z.number().int().nonnegative().optional(),
    availableBytes: z.number().int().nonnegative().optional(),
  }),
]);
export type MaintenanceCompactResult = z.infer<typeof MaintenanceCompactResult>;

/** Parses one stdout line from the maintenance process; non-matching or invalid lines yield `null`. */
export function parseMaintenanceCompactResultLine(line: string): MaintenanceCompactResult | null {
  return parseJsonLine(line, MaintenanceCompactResult);
}
