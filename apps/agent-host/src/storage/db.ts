import { randomUUID } from "node:crypto";
import { EnvironmentId } from "@suco/protocol";
import { DatabaseSync } from "node:sqlite";
import { type Migration, MIGRATIONS } from "./migrations.ts";

export type Database = DatabaseSync;

/**
 * Opens (or creates) the Host database and brings it to the latest schema. `:memory:` works for tests.
 * WAL + synchronous=NORMAL: every write is a transaction that survives the Host being SIGKILLed.
 */
export function openDatabase(path: string, scratchRoot?: string): Database {
  const db = new DatabaseSync(path);
  try {
    // Check before changing even the journal mode of a database owned by a newer Host.
    const current = schemaVersion(db, MIGRATIONS);
    // v28 starts with a separate environment, including for a daemon explicitly pointed at an old directory.
    // Refuse before changing journal mode, schema or environment identity, even when there is no conversation yet.
    if (current > 0 && current < 35)
      throw new Error("legacy environment requires a separate data directory for protocol 28");
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    );
    applyMigrations(db, MIGRATIONS, current, scratchRoot);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Called under the data-directory lock. Invalid persisted identities must never be silently replaced. */
export function environmentId(db: Database): string {
  return transaction(db, () => {
    const stored = db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get();
    if (stored) return EnvironmentId.parse(stored.value);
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
  applyMigrations(db, migrations, schemaVersion(db, migrations));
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
