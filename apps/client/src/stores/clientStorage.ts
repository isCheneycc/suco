// Centralized registry and schema-versioned JSON envelope helpers for all 11 device-local client Storage keys.
// Pure (zero NSH / Node / DOM imports) so stores, services, platform wrappers, and node:test share one source of truth.
import { tr } from "./i18n.ts";

export interface StorageSpec {
  readonly key: string;
  readonly version: number;
}

/** Fixed device-local Storage keys and their independent positive integer `schemaVersion`. */
export const CLIENT_STORAGE = {
  ui: { key: "suco.ui", version: 1 },
  lastThread: { key: "suco.lastThread", version: 1 },
  drafts: { key: "suco.drafts", version: 1 },
  homeDrafts: { key: "suco.homeDrafts", version: 1 },
  hostedEnvironment: { key: "suco.hostedEnvironment", version: 1 },
  providerCache: { key: "suco.providerCache", version: 2 },
  shortcuts: { key: "suco.shortcuts", version: 1 },
  notifications: { key: "suco.notifications", version: 1 },
  updates: { key: "suco.updates", version: 1 },
  modelNames: { key: "suco.modelNames", version: 1 },
  claudeFastConfirmed: { key: "suco.claudeFastConfirmed", version: 1 },
} as const satisfies Record<string, StorageSpec>;

export interface ReadableStorage {
  getItem(key: string): Promise<string | null>;
}

export interface WritableStorage extends ReadableStorage {
  setItem(key: string, value: string): Promise<void>;
}

export type StorageInvalidReason = "json_parse" | "not_object" | "invalid_version";

export type StorageParseResult =
  | { status: "missing" }
  | { status: "ok"; version: number; payload: Record<string, unknown> }
  | { status: "invalid_format"; reason: StorageInvalidReason; message?: string }
  | { status: "unsupported_version"; found: number; supported: number };

export type StorageReadResult = StorageParseResult | { status: "read_error"; error: unknown; message: string };

export type StorageBlockedReason =
  | { kind: "unsupported_version"; found: number; supported: number }
  | { kind: "invalid_format" }
  | { kind: "read_error"; error: string };

/** Formats a write-protection reason into the active UI locale for user-facing save notices. */
export function formatStorageBlockedReason(reason: StorageBlockedReason): string {
  switch (reason.kind) {
    case "unsupported_version":
      return tr("storage.blockedUnsupportedVersion", { found: reason.found, supported: reason.supported });
    case "invalid_format":
      return tr("storage.blockedInvalidFormat");
    case "read_error":
      return tr("storage.blockedReadError", { error: reason.error });
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Identifies genuine storage-quota / disk-full errors eligible for lossy size-shrinking fallback.
 * Never matches generic transient errors such as `Error("deadline exceeded")` or `EIO`.
 */
export function isQuotaStorageError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object") {
    const obj = error as { name?: unknown; code?: unknown };
    if (obj.name === "QuotaExceededError" || obj.name === "NS_ERROR_DOM_QUOTA_REACHED") return true;
    if (obj.code === "ENOSPC" || obj.code === "EDQUOT" || obj.code === 22 || obj.code === 1014) return true;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /quota\s*exceeded|quotaexceedederror|storage\s*(is\s*)?full|no\s+space\s+left|enospc|edquot/i.test(message);
}

/**
 * Parses a versioned client Storage envelope, distinguishing absent data (`null`), invalid JSON/object/version,
 * and an unsupported positive integer `schemaVersion` so callers never silently overwrite newer-version data.
 */
export function parseStorageEnvelope(raw: string | null, expectedVersion: number): StorageParseResult {
  if (raw === null) return { status: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      status: "invalid_format",
      reason: "json_parse",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (!isPlainObject(parsed)) return { status: "invalid_format", reason: "not_object" };
  const version = parsed.schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return { status: "invalid_format", reason: "invalid_version" };
  }
  if (version !== expectedVersion) {
    return { status: "unsupported_version", found: version, supported: expectedVersion };
  }
  return { status: "ok", version, payload: parsed };
}

/** Reads and parses a versioned Storage entry, capturing I/O errors as `read_error`. */
export async function readStorageEnvelope(storage: ReadableStorage, spec: StorageSpec): Promise<StorageReadResult> {
  try {
    const raw = await storage.getItem(spec.key);
    return parseStorageEnvelope(raw, spec.version);
  } catch (error) {
    return {
      status: "read_error",
      error,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Serializes a versioned Storage entry with `schemaVersion` placed first. */
export function serializeVersionedPayload(version: number, fields: Record<string, unknown>): string {
  return JSON.stringify({ schemaVersion: version, ...fields });
}

// ---------- suco.lastThread ----------

export type LastThreadParseResult =
  | { status: "missing" }
  | { status: "ok"; threadId: string }
  | { status: "invalid_format"; reason: StorageInvalidReason | "invalid_thread_id"; message?: string }
  | { status: "unsupported_version"; found: number; supported: number };

export function parseLastThreadStorage(raw: string | null): LastThreadParseResult {
  const envelope = parseStorageEnvelope(raw, CLIENT_STORAGE.lastThread.version);
  if (envelope.status !== "ok") return envelope;
  const threadId = envelope.payload.threadId;
  if (typeof threadId !== "string" || threadId.trim() === "") {
    return { status: "invalid_format", reason: "invalid_thread_id" };
  }
  return { status: "ok", threadId };
}

export function serializeLastThread(threadId: string): string {
  return serializeVersionedPayload(CLIENT_STORAGE.lastThread.version, { threadId });
}

export async function readLastThreadStorage(
  storage: ReadableStorage,
): Promise<{ threadId: string | null; blocked: boolean }> {
  let raw: string | null;
  try {
    raw = await storage.getItem(CLIENT_STORAGE.lastThread.key);
  } catch {
    return { threadId: null, blocked: true };
  }
  const parsed = parseLastThreadStorage(raw);
  if (parsed.status === "ok") return { threadId: parsed.threadId, blocked: false };
  if (parsed.status === "unsupported_version") return { threadId: null, blocked: true };
  return { threadId: null, blocked: false };
}

/**
 * Serializes `suco.lastThread` writes behind an eager initial storage probe so opening a thread
 * under `launchView === "home"` (or before probe completes) can never overwrite unsupported or
 * unreadable data (R1-7).
 */
export function createLastThreadStorageController(storage: WritableStorage) {
  let probe: Promise<{ threadId: string | null; blocked: boolean }> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const init = (): Promise<{ threadId: string | null; blocked: boolean }> => {
    probe ??= readLastThreadStorage(storage);
    return probe;
  };

  return {
    init,
    async read(): Promise<string | null> {
      return (await init()).threadId;
    },
    write(threadId: string): Promise<void> {
      const next = writeChain.then(async () => {
        const state = await init();
        if (state.blocked) return;
        await storage.setItem(CLIENT_STORAGE.lastThread.key, serializeLastThread(threadId)).catch(() => {});
      });
      writeChain = next;
      return next;
    },
  };
}

// ---------- suco.modelNames ----------

export type ModelNamesParseResult =
  | { status: "missing" }
  | { status: "ok"; names: Record<string, string> }
  | { status: "invalid_format"; reason: StorageInvalidReason | "invalid_names"; message?: string }
  | { status: "unsupported_version"; found: number; supported: number };

export function parseModelNamesStorage(raw: string | null): ModelNamesParseResult {
  const envelope = parseStorageEnvelope(raw, CLIENT_STORAGE.modelNames.version);
  if (envelope.status !== "ok") return envelope;
  const rawNames = envelope.payload.names;
  if (!isPlainObject(rawNames)) return { status: "invalid_format", reason: "invalid_names" };
  const names: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawNames)) {
    if (key && typeof value === "string") names[key] = value;
  }
  return { status: "ok", names };
}

export function serializeModelNames(names: Readonly<Record<string, string>>): string {
  return serializeVersionedPayload(CLIENT_STORAGE.modelNames.version, { names });
}

export async function readModelNamesStorage(
  storage: ReadableStorage,
): Promise<{ names: Record<string, string>; blocked: boolean }> {
  let raw: string | null;
  try {
    raw = await storage.getItem(CLIENT_STORAGE.modelNames.key);
  } catch {
    return { names: {}, blocked: true };
  }
  const parsed = parseModelNamesStorage(raw);
  if (parsed.status === "ok") return { names: parsed.names, blocked: false };
  if (parsed.status === "unsupported_version") return { names: {}, blocked: true };
  return { names: {}, blocked: false };
}

// ---------- suco.claudeFastConfirmed ----------

export function serializeClaudeFastConfirmed(): string {
  return serializeVersionedPayload(CLIENT_STORAGE.claudeFastConfirmed.version, { confirmed: true });
}

/**
 * Checks whether extra-billing confirmation can be skipped (`status === "ok" && confirmed === true`).
 * Any legacy value (such as `"1"`), missing/unsupported version, invalid format, or read error prompts again.
 * Cancelling never persists; confirming persists unless an unsupported newer schema version was detected.
 */
export async function confirmExtraBillingWithStorage(
  storage: WritableStorage,
  prompt: () => Promise<boolean>,
): Promise<boolean> {
  const read = await readStorageEnvelope(storage, CLIENT_STORAGE.claudeFastConfirmed);
  if (read.status === "ok" && read.payload.confirmed === true) return true;
  const agreed = await prompt();
  if (!agreed) return false;
  if (read.status !== "unsupported_version" && read.status !== "read_error") {
    await storage.setItem(CLIENT_STORAGE.claudeFastConfirmed.key, serializeClaudeFastConfirmed()).catch(() => {});
  }
  return true;
}
