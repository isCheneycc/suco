import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * The real path of a file that may not exist yet: symlinks in the file itself and in its directory are resolved,
 * so every way of naming the same database yields the same string (and the same lock).
 */
export function canonicalFilePath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return join(realpathSync(dirname(path)), basename(path));
  }
}

export class DataDirLocked extends Error {
  constructor(path: string) {
    super(`another Host is already using ${path}`);
    this.name = "DataDirLocked";
  }
}

/**
 * Exclusive ownership of a data directory for the life of this process. Two Hosts writing one database would
 * each push only their own commits to their subscribers, so cursors would skip the other's events, and both
 * Effect Workers would take the same outbox rows.
 *
 * Holds an open EXCLUSIVE transaction on a small SQLite file: SQLite's POSIX advisory lock is released by the
 * kernel when the process dies, SIGKILL included, so a crashed Host never leaves a stale lock behind.
 */
export function acquireDataDirLock(lockFile: string): { release: () => void } {
  const db = new DatabaseSync(lockFile);
  try {
    db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5 /* SQLITE_BUSY */) throw new DataDirLocked(lockFile);
    throw error;
  }
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      db.exec("ROLLBACK");
      db.close();
    },
  };
}
