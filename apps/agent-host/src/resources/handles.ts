import type { Database } from "../storage/db.ts";

const SQLITE_BATCH_CHUNK = 500;

/**
 * Transaction-safe idempotent allocation of an environment-scoped monotonic resource serial.
 * Call ONLY on write paths when an immutable resource is committed/published; never call on read paths.
 */
export function allocateResourceHandle(db: Database, environmentId: string, key: string, createdAt: number): number {
  const existing = db
    .prepare("SELECT serial FROM resource_handles WHERE environment_id = ? AND resource_key = ?")
    .get(environmentId, key) as { serial: number } | undefined;
  if (existing) return Number(existing.serial);
  db.prepare("INSERT OR IGNORE INTO resource_handles (environment_id, resource_key, created_at) VALUES (?, ?, ?)").run(
    environmentId,
    key,
    createdAt,
  );
  const row = db
    .prepare("SELECT serial FROM resource_handles WHERE environment_id = ? AND resource_key = ?")
    .get(environmentId, key) as { serial: number } | undefined;
  if (!row) {
    throw new Error(`failed to allocate resource handle for key ${key}`);
  }
  return Number(row.serial);
}

/** Read-only lookup of a resource's monotonic serial (`null` when absent). */
export function lookupHandleSerial(db: Database, environmentId: string, key: string): number | null {
  const row = db
    .prepare("SELECT serial FROM resource_handles WHERE environment_id = ? AND resource_key = ?")
    .get(environmentId, key) as { serial: number } | undefined;
  return row ? Number(row.serial) : null;
}

/** Read-only reverse lookup from monotonic serial to canonical `resourceKey` (`null` when invalid or absent). */
export function lookupHandleKey(db: Database, environmentId: string, serial: number): string | null {
  if (!Number.isSafeInteger(serial) || serial < 1) return null;
  const row = db
    .prepare("SELECT resource_key FROM resource_handles WHERE serial = ? AND environment_id = ?")
    .get(serial, environmentId) as { resource_key: string } | undefined;
  return row ? String(row.resource_key) : null;
}

export type ResourceHandleTarget =
  | { kind: "artifact_revision"; revisionId: string }
  | { kind: "user_input"; inputId: string }
  | { kind: "workspace_file"; workspaceId: string; repoPath: string; digest: string };

/**
 * Strictly parses a canonical `resourceKey` JSON string scoped to `environmentId`.
 * Returns `null` on malformed JSON, wrong tuple arity, cross-environment keys, or invalid payloads.
 */
export function parseHandleKey(environmentId: string, key: string): ResourceHandleTarget | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  const [envId, kind, payload] = parsed as [unknown, unknown, unknown];
  if (envId !== environmentId) return null;
  if (kind === "artifact_revision") {
    return typeof payload === "string" ? { kind: "artifact_revision", revisionId: payload } : null;
  }
  if (kind === "user_input") {
    return typeof payload === "string" ? { kind: "user_input", inputId: payload } : null;
  }
  if (kind === "workspace_file") {
    if (!Array.isArray(payload) || payload.length !== 3) return null;
    const [workspaceId, repoPath, digest] = payload as [unknown, unknown, unknown];
    if (typeof workspaceId !== "string" || typeof repoPath !== "string" || typeof digest !== "string") {
      return null;
    }
    return { kind: "workspace_file", workspaceId, repoPath, digest };
  }
  return null;
}

/** Read-only reverse lookup from monotonic serial to its typed, environment-verified handle target (`null` when absent or malformed). */
export function lookupHandleTarget(db: Database, environmentId: string, serial: number): ResourceHandleTarget | null {
  const key = lookupHandleKey(db, environmentId, serial);
  return key === null ? null : parseHandleKey(environmentId, key);
}

/**
 * Deletes handle mapping rows for garbage-collected resources without touching `sqlite_sequence`,
 * ensuring deleted serials fail immediately and are never reused by `AUTOINCREMENT`.
 */
export function deleteResourceHandles(db: Database, environmentId: string, keys: readonly string[]): number {
  if (keys.length === 0) return 0;
  const unique = [...new Set(keys)];
  let deleted = 0;
  for (let offset = 0; offset < unique.length; offset += SQLITE_BATCH_CHUNK) {
    const chunk = unique.slice(offset, offset + SQLITE_BATCH_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const res = db
      .prepare(`DELETE FROM resource_handles WHERE environment_id = ? AND resource_key IN (${placeholders})`)
      .run(environmentId, ...chunk);
    deleted += Number(res.changes);
  }
  return deleted;
}
