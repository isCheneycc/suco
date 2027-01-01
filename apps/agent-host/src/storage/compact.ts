import { lstatSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EnvironmentId, type MaintenanceCompactResult, type RpcResult, type StorageAutoVacuum } from "@suco/protocol";
import {
  FileEvidenceBackfillCorruptionError,
  isFileEvidenceReady,
  runFileEvidenceBackfillStep,
} from "../checkpoints/fileEvidence.ts";
import type { Log } from "../log.ts";
import { isItemsFtsReady, ITEMS_FTS_BACKFILL_META_KEY } from "../search/ftsBackfill.ts";
import { type Database, environmentId, openDatabase, transaction, validateExistingDatabaseHeader } from "./db.ts";
import { acquireDataDirLock, canonicalFilePath, DataDirLocked } from "./lock.ts";
import { pruneEventsStep, pruneLegacyEphemeralReceiptsStep, pruneOutboxStep } from "./maintenance.ts";

/** Extra disk headroom required beyond 2× database size before running exclusive full `VACUUM`. */
const COMPACT_DISK_MARGIN_BYTES = 64 * 1024 * 1024;

interface CompactDatabaseOptions {
  now?: () => number;
  log?: Log;
  getFreeDiskBytes?: (dir: string) => number | null;
  diskMarginBytes?: number;
  /** Optional override for SQLite `busy_timeout` before the final `wal_checkpoint(TRUNCATE)` (tests). */
  checkpointBusyTimeoutMs?: number;
}

type FreeDiskProbe = { ok: true; bytes: number } | { ok: false; reason: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pragmaInt(db: Database, name: "auto_vacuum" | "page_size" | "page_count" | "freelist_count"): number {
  return Number((db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[name]);
}

function mapAutoVacuum(value: number): StorageAutoVacuum {
  if (value === 2) return "incremental";
  if (value === 1) return "full";
  return "none";
}

function fileSizeOrZero(path: string): number {
  try {
    return statSync(path).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

function probeFreeDiskBytes(dir: string): FreeDiskProbe {
  try {
    const stats = statfsSync(dir);
    const free = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(free) || free < 0) {
      return { ok: false, reason: `statfs returned invalid free space (${String(free)})` };
    }
    return { ok: true, bytes: Math.floor(free) };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}

function readFreeDiskBytes(dir: string): number | null {
  const probed = probeFreeDiskBytes(dir);
  return probed.ok ? probed.bytes : null;
}

function normalizeNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * Computes minimum free disk space required to safely run exclusive full `VACUUM`:
 * `max(fileBytes, logicalBytes) * 2 + marginBytes` (default 64 MiB margin).
 */
function computeRequiredCompactBytes(
  fileBytes: number,
  logicalBytes: number,
  marginBytes: number = COMPACT_DISK_MARGIN_BYTES,
): number {
  return (
    Math.max(normalizeNonNegativeInt(fileBytes), normalizeNonNegativeInt(logicalBytes)) * 2 +
    normalizeNonNegativeInt(marginBytes)
  );
}

/** Reads live SQLite storage geometry, vacuum mode, FTS readiness, and disk headroom for `storage.info`. */
export function readStorageInfo(
  db: Database,
  databasePath: string | null,
  context: { environmentId: string; activeTurns: number; restoring: boolean },
): RpcResult<"storage.info"> {
  const pageSize = pragmaInt(db, "page_size");
  const pageCount = pragmaInt(db, "page_count");
  const freelistPages = pragmaInt(db, "freelist_count");
  const autoVacuum = mapAutoVacuum(pragmaInt(db, "auto_vacuum"));
  const logicalBytes = pageCount * pageSize;
  const isFilePath = databasePath !== null && databasePath !== ":memory:";

  const dbBytes = isFilePath ? fileSizeOrZero(databasePath) : logicalBytes;
  const walBytes = isFilePath ? fileSizeOrZero(`${databasePath}-wal`) : 0;
  const freeDiskBytes = isFilePath ? readFreeDiskBytes(dirname(databasePath)) : null;

  return {
    environmentId: context.environmentId,
    dbBytes,
    walBytes,
    freelistBytes: freelistPages * pageSize,
    autoVacuum,
    ftsBackfillPending: !isItemsFtsReady(db),
    freeDiskBytes,
    requiredCompactBytes: computeRequiredCompactBytes(dbBytes + walBytes, logicalBytes),
    activeTurns: normalizeNonNegativeInt(context.activeTurns),
    restoring: context.restoring,
  };
}

function checkExistingRegularFile(path: string): string | null {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return `database file does not exist: ${path}`;
  if (!info.isFile()) return `database path is not a regular file: ${path}`;
  if (info.size <= 0) return `database file is empty (0 bytes): ${path}`;
  return null;
}

function upsertItemsFtsBackfillTarget(db: Database): boolean {
  const maxRow = db
    .prepare("SELECT coalesce(max(rowid), 0) AS m FROM items WHERE kind IN ('user_message', 'assistant_message')")
    .get() as { m: number };
  if (maxRow.m > 0) {
    db.prepare(
      `INSERT INTO host_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: 0, target: maxRow.m, scope: "all" }));
    return true;
  }
  db.prepare("DELETE FROM host_meta WHERE key = ?").run(ITEMS_FTS_BACKFILL_META_KEY);
  return false;
}

/**
 * Executes one-shot exclusive database compaction: acquires the Host data-dir lock, verifies identity and disk
 * headroom before mutating, drains logical pruning, safely empties FTS5 + `item_search_text` with a durable
 * backfill marker (ADR-4), switches `PRAGMA auto_vacuum = INCREMENTAL`, runs `VACUUM` + `wal_checkpoint(TRUNCATE)`,
 * refreshes the post-VACUUM backfill target, optimizes planner stats, and returns exact before/after byte metrics.
 */
export function compactDatabaseExclusive(
  databasePath: string,
  expectedEnvironmentId: string,
  options: CompactDatabaseOptions = {},
): MaintenanceCompactResult {
  const now = options.now ?? Date.now;
  const log: Log = options.log ?? (() => {});
  const diskMarginBytes = options.diskMarginBytes ?? COMPACT_DISK_MARGIN_BYTES;

  const checkFreeDisk = (dir: string): FreeDiskProbe => {
    if (options.getFreeDiskBytes) {
      try {
        const raw = options.getFreeDiskBytes(dir);
        if (raw === null) return { ok: false, reason: "free disk space unavailable" };
        if (!Number.isFinite(raw) || raw < 0) {
          return { ok: false, reason: `invalid free disk space value (${String(raw)})` };
        }
        return { ok: true, bytes: Math.floor(raw) };
      } catch (error) {
        return { ok: false, reason: errorMessage(error) };
      }
    }
    return probeFreeDiskBytes(dir);
  };

  if (databasePath === ":memory:" || databasePath.trim() === "") {
    return { ok: false, code: "database_invalid", message: "database path must be a regular file" };
  }

  let canonicalPath: string;
  try {
    canonicalPath = canonicalFilePath(databasePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, code: "database_invalid", message: errorMessage(error) };
    }
    throw error;
  }

  const preLockInvalid = checkExistingRegularFile(canonicalPath);
  if (preLockInvalid !== null) {
    return { ok: false, code: "database_invalid", message: preLockInvalid };
  }

  let lock: { release: () => void };
  try {
    lock = acquireDataDirLock(`${canonicalPath}.lock`);
  } catch (error) {
    if (error instanceof DataDirLocked) {
      return { ok: false, code: "data_dir_locked", message: error.message };
    }
    throw error;
  }

  let db: Database | undefined;
  try {
    const postLockInvalid = checkExistingRegularFile(canonicalPath);
    if (postLockInvalid !== null) {
      return { ok: false, code: "database_invalid", message: postLockInvalid };
    }

    const measureOnDiskBytes = () => fileSizeOrZero(canonicalPath) + fileSizeOrZero(`${canonicalPath}-wal`);
    const beforeBytes = measureOnDiskBytes();
    const checkDiskHeadroom = (handle: Database, floorFileBytes = 0): MaintenanceCompactResult | null => {
      const fileBytes = Math.max(floorFileBytes, measureOnDiskBytes());
      const logicalBytes = pragmaInt(handle, "page_count") * pragmaInt(handle, "page_size");
      const requiredBytes = computeRequiredCompactBytes(fileBytes, logicalBytes, diskMarginBytes);
      const disk = checkFreeDisk(dirname(canonicalPath));
      if (!disk.ok) {
        return {
          ok: false,
          code: "insufficient_disk_space",
          requiredBytes,
          message: `cannot verify free disk space for VACUUM (need ${requiredBytes} bytes): ${disk.reason}`,
        };
      }
      if (disk.bytes < requiredBytes) {
        return {
          ok: false,
          code: "insufficient_disk_space",
          requiredBytes,
          availableBytes: disk.bytes,
          message: `insufficient free disk space for VACUUM: need ${requiredBytes} bytes, have ${disk.bytes} bytes`,
        };
      }
      return null;
    };

    // Read-only pre-check before `openDatabase` can alter journal mode or run schema migrations.
    let probe: Database | undefined;
    try {
      probe = new DatabaseSync(canonicalPath, { readOnly: true });
      probe.exec("PRAGMA busy_timeout = 5000;");
      validateExistingDatabaseHeader(probe, canonicalPath);
      const storedEnv = probe.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get() as
        | { value: unknown }
        | undefined;
      if (!storedEnv) {
        return {
          ok: false,
          code: "database_invalid",
          message: "environment_id is missing from host_meta",
        };
      }
      const parsedEnv = EnvironmentId.safeParse(storedEnv.value);
      if (!parsedEnv.success) {
        return {
          ok: false,
          code: "database_invalid",
          message: "environment_id in host_meta is invalid",
        };
      }
      if (parsedEnv.data !== expectedEnvironmentId) {
        return {
          ok: false,
          code: "environment_mismatch",
          message: `database environment_id ${parsedEnv.data} does not match expected ${expectedEnvironmentId}`,
        };
      }
      // Check 1: before read-write open and migrations.
      const preDiskRefusal = checkDiskHeadroom(probe, beforeBytes);
      if (preDiskRefusal) return preDiskRefusal;
    } catch (error) {
      return { ok: false, code: "database_invalid", message: errorMessage(error) };
    } finally {
      if (probe) {
        try {
          probe.close();
        } catch (closeError) {
          log("closing pre-check database handle failed", closeError);
        }
      }
    }

    let conn: Database;
    try {
      conn = openDatabase(canonicalPath);
      db = conn;
    } catch (error) {
      return { ok: false, code: "database_invalid", message: errorMessage(error) };
    }

    let actualEnvironmentId: string;
    try {
      actualEnvironmentId = environmentId(conn);
    } catch (error) {
      return { ok: false, code: "database_invalid", message: errorMessage(error) };
    }
    if (actualEnvironmentId !== expectedEnvironmentId) {
      return {
        ok: false,
        code: "environment_mismatch",
        message: `database environment_id ${actualEnvironmentId} does not match expected ${expectedEnvironmentId}`,
      };
    }

    // Check 2: after read-write open/migration, before backfill and logical pruning.
    const postOpenDiskRefusal = checkDiskHeadroom(conn, beforeBytes);
    if (postOpenDiskRefusal) return postOpenDiskRefusal;

    // Step 6: Pre-VACUUM logical pruning.
    if (!isFileEvidenceReady(conn)) {
      try {
        while (runFileEvidenceBackfillStep(conn, 2_000)) {
          // drain
        }
      } catch (error) {
        if (error instanceof FileEvidenceBackfillCorruptionError) {
          log(
            "exclusive compaction skipped remaining file_evidence backfill due to corrupt historical event:",
            error.message,
          );
        } else {
          throw error;
        }
      }
    }

    let prunedEvents = 0;
    for (;;) {
      const res = pruneEventsStep(conn, { batchSize: 5_000 });
      prunedEvents += res.deleted;
      if (!res.more || res.deleted === 0) break;
    }

    let prunedOutbox = 0;
    const nowMs = now();
    for (;;) {
      const res = pruneOutboxStep(conn, { batchSize: 2_000, now: nowMs });
      prunedOutbox += res.deleted;
      if (!res.more || res.deleted === 0) break;
    }

    let prunedReceipts = 0;
    let afterCommandId: string | undefined;
    for (;;) {
      const res = pruneLegacyEphemeralReceiptsStep(conn, { batchSize: 5_000, afterCommandId });
      prunedReceipts += res.deleted;
      afterCommandId = res.lastCommandId ?? undefined;
      if (!res.more || res.deleted === 0) break;
    }

    // Check 3: re-measure disk headroom after logical pruning (WAL/pages may have grown) before clearing FTS or VACUUMing.
    const preVacuumDiskRefusal = checkDiskHeadroom(conn);
    if (preVacuumDiskRefusal) return preVacuumDiskRefusal;

    // Step 7: Pre-VACUUM FTS5 safe clear & durable backfill marker in one atomic transaction (ADR-4).
    transaction(conn, () => {
      const deleteAllFts = conn.prepare("INSERT INTO items_fts(items_fts) VALUES('delete-all')");
      deleteAllFts.setReadBigInts(true);
      deleteAllFts.run();
      conn.prepare("DELETE FROM item_search_text").run();
      upsertItemsFtsBackfillTarget(conn);
    });

    // Step 8: Switch auto_vacuum mode and execute full VACUUM outside any transaction.
    conn.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    conn.exec("VACUUM;");
    conn.exec("PRAGMA wal_checkpoint(PASSIVE);");

    // Step 9: Refresh post-VACUUM backfill target (in case VACUUM compacted implicit rowids), optimize, and truncate WAL.
    const ftsRebuildScheduled = transaction(conn, () => upsertItemsFtsBackfillTarget(conn));
    conn.exec("PRAGMA optimize;");
    if (options.checkpointBusyTimeoutMs !== undefined) {
      conn.exec(`PRAGMA busy_timeout = ${normalizeNonNegativeInt(options.checkpointBusyTimeoutMs)};`);
    }
    const finalCheckpoint = conn.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined;
    if (!finalCheckpoint || finalCheckpoint.busy !== 0) {
      return {
        ok: false,
        code: "failed",
        message:
          "database compacted but WAL truncation was blocked by another reader; close external database tools and retry",
      };
    }
    const autoVacuum = mapAutoVacuum(pragmaInt(conn, "auto_vacuum"));

    // Step 10: Close DB while still holding the exclusive lock, then measure final on-disk size.
    conn.close();
    db = undefined;
    const afterBytes = measureOnDiskBytes();
    return {
      ok: true,
      beforeBytes,
      afterBytes,
      reclaimedBytes: beforeBytes - afterBytes,
      autoVacuum,
      prunedEvents,
      prunedOutbox,
      prunedReceipts,
      ftsRebuildScheduled,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch (closeError) {
        log("closing database after compaction failed", closeError);
      }
      db = undefined;
    }
    lock.release();
  }
}
