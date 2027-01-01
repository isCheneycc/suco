import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { EnvironmentId } from "@suco/protocol";
import { DatabaseSync } from "node:sqlite";
import { registerSearchFunctions } from "../search/projection.ts";
import { type Migration, MIGRATIONS } from "./migrations.ts";

export type Database = DatabaseSync;

/** All 18 tables that persist an `environment_id` column (v56 schema). */
export const ENVIRONMENT_SCOPED_TABLES = [
  "workspaces",
  "device_sessions",
  "pairing_codes",
  "turn_change_sets",
  "restore_plans",
  "blobs",
  "manifests",
  "manifest_entries",
  "artifacts",
  "artifact_revisions",
  "user_inputs",
  "artifact_uploads",
  "workspace_snapshots",
  "resource_pins",
  "resource_handles",
  "annotations",
  "preview_sessions",
  "worktree_operations",
] as const;

/** Resource metadata tables carrying `environment_id`. */
export const RESOURCE_SCOPED_TABLES = [
  "blobs",
  "manifests",
  "manifest_entries",
  "artifacts",
  "artifact_revisions",
  "user_inputs",
  "artifact_uploads",
  "workspace_snapshots",
  "resource_pins",
  "resource_handles",
  "annotations",
  "preview_sessions",
] as const;

/** Business and metadata tables checked before allowing generation of a new `environment_id`. */
const PERSISTED_DATA_TABLES = [
  "host_meta",
  "events",
  "command_receipts",
  "outbox",
  "settings",
  "projects",
  "workspaces",
  "groups",
  "threads",
  "turns",
  "items",
  "item_search_text",
  "queue_entries",
  "runtime_requests",
  "tasks",
  "task_generations",
  "task_numbers",
  "provider_threads",
  "guest_threads",
  "codex_archives",
  "file_touches",
  "file_conflicts",
  "device_sessions",
  "pairing_codes",
  "turn_change_sets",
  "turn_file_changes",
  "file_turn_evidence",
  "file_activity_evidence",
  "restore_plans",
  "restore_plan_files",
  "worktree_operations",
  "blobs",
  "manifests",
  "manifest_entries",
  "artifacts",
  "artifact_revisions",
  "user_inputs",
  "artifact_uploads",
  "workspace_snapshots",
  "resource_pins",
  "resource_handles",
  "resource_edit_pins",
  "composer_stashes",
  "stash_resource_pins",
  "annotations",
  "preview_sessions",
] as const;

/** O(1) check per table ensuring no persisted row belongs to a different environment. */
export function assertEnvironmentConsistent(
  db: Database,
  expectedEnvironmentId: string,
  tables: readonly string[] = ENVIRONMENT_SCOPED_TABLES,
): void {
  for (const table of tables) {
    const mismatch = db
      .prepare(`SELECT environment_id FROM ${table} WHERE environment_id <> ? LIMIT 1`)
      .get(expectedEnvironmentId) as { environment_id: unknown } | undefined;
    if (mismatch) {
      throw new Error(
        `environment identity mismatch in table ${table}: expected ${expectedEnvironmentId}, found ${String(mismatch.environment_id)}`,
      );
    }
  }
}

function firstNonEmptyTable(db: Database): string | null {
  for (const table of PERSISTED_DATA_TABLES) {
    if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined) return table;
  }
  return null;
}

/**
 * Opens (or creates) the Host database and brings it to the latest schema. `:memory:` works for tests.
 * WAL + synchronous=NORMAL: every write is a transaction that survives the Host being SIGKILLed.
 */
export function openDatabase(path: string, scratchRoot?: string): Database {
  return openDatabaseWithInfo(path, scratchRoot).db;
}

/**
 * Read-only header validation for an existing Host database: rejects newer schemas, uninitialized
 * (`user_version = 0`) files, legacy environments below v35, and databases missing core tables.
 */
export function validateExistingDatabaseHeader(db: Database, path: string): number {
  const current = schemaVersion(db, MIGRATIONS);
  if (current === 0) {
    throw new Error(`existing database file ${path} has user_version = 0; refusing to migrate or overwrite`);
  }
  if (current < 35) {
    // v28 starts with a separate environment, including for a daemon explicitly pointed at an old directory.
    // Refuse before changing journal mode, schema or environment identity, even when there is no conversation yet.
    throw new Error("legacy environment requires a separate data directory for protocol 28");
  }
  const coreTables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('host_meta', 'events')")
    .all() as { name: string }[];
  if (coreTables.length !== 2) {
    throw new Error(`database at schema v${current} is missing core tables (host_meta/events)`);
  }
  return current;
}

/** Only the checked, pre-migration version distinguishes a new environment from an upgrade. */
export function openDatabaseWithInfo(path: string, scratchRoot?: string): { db: Database; created: boolean } {
  let existedBefore = false;
  if (path !== ":memory:") {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) {
      if (
        lstatSync(`${path}-wal`, { throwIfNoEntry: false }) !== undefined ||
        lstatSync(`${path}-shm`, { throwIfNoEntry: false }) !== undefined
      ) {
        throw new Error(
          `database file ${path} is missing while WAL/SHM sidecar files exist; refusing to initialize a new database`,
        );
      }
    } else {
      if (!info.isFile() || info.size === 0) {
        throw new Error(
          `database path ${path} is ${!info.isFile() ? "not a regular file" : "empty (0 bytes)"}; refusing to initialize`,
        );
      }
      existedBefore = true;
    }
  }
  const db = new DatabaseSync(path);
  try {
    // Check before changing even the journal mode of a database owned by a newer Host.
    const current = existedBefore ? validateExistingDatabaseHeader(db, path) : schemaVersion(db, MIGRATIONS);
    if (!existedBefore) {
      if (current > 0) {
        validateExistingDatabaseHeader(db, path);
      } else {
        const unexpectedTable = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
          .get() as { name: string } | undefined;
        if (unexpectedTable) {
          throw new Error(
            `database has existing table ${unexpectedTable.name} while user_version = 0; refusing to migrate`,
          );
        }
      }
    }
    if (current === 0) {
      db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    }
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;",
    );
    registerSearchFunctions(db);
    applyMigrations(db, MIGRATIONS, current, scratchRoot);
    if (current === 0) {
      environmentId(db);
    }
    return { db, created: current === 0 };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Called under the data-directory lock. Invalid or missing identities on non-empty databases must never be replaced. */
export function environmentId(db: Database): string {
  return transaction(db, () => {
    const stored = db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get();
    if (stored) {
      const id = EnvironmentId.parse(stored.value);
      assertEnvironmentConsistent(db, id);
      return id;
    }
    const populated = firstNonEmptyTable(db);
    if (populated !== null) {
      throw new Error(
        `environment_id is missing from host_meta while table ${populated} already contains data; refusing to generate a new identity`,
      );
    }
    const id = randomUUID();
    db.prepare("INSERT INTO host_meta (key,value) VALUES ('environment_id',?)").run(id);
    return id;
  });
}

function schemaVersion(db: Database, migrations: readonly Migration[]): number {
  const current = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (current > migrations.length) {
    throw new Error(`database schema v${current} is newer than this Host (v${migrations.length})`);
  }
  return current;
}

export function migrate(db: Database, migrations: readonly Migration[]): void {
  const current = schemaVersion(db, migrations);
  registerSearchFunctions(db);
  applyMigrations(db, migrations, current);
}

function applyMigrations(db: Database, migrations: readonly Migration[], current: number, scratchRoot?: string): void {
  for (let version = current; version < migrations.length; version++) {
    transaction(db, () => {
      const migration: string | ((db: Database, scratchRoot?: string) => void) = migrations[version]!;
      if (typeof migration === "string") db.exec(migration);
      else migration(db, scratchRoot);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    });
  }
}

/** Runs `fn` in one write transaction (BEGIN IMMEDIATE); rolls back and rethrows on error. */
export function transaction<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
