import type { Log } from "../log.ts";
import { type Database, transaction } from "../storage/db.ts";

export const ITEMS_FTS_BACKFILL_META_KEY = "items_fts_backfill";
const DEFAULT_BATCH_SIZE = 500;
const INITIAL_DELAY_MS = 50;
const CHUNK_DELAY_MS = 10;

interface BackfillCursor {
  cursor: number;
  target: number;
}

function readBackfillCursor(db: Database): BackfillCursor | null {
  const row = db.prepare("SELECT value FROM host_meta WHERE key = ?").get(ITEMS_FTS_BACKFILL_META_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<BackfillCursor>;
    if (
      typeof parsed.cursor === "number" &&
      Number.isInteger(parsed.cursor) &&
      parsed.cursor >= 0 &&
      typeof parsed.target === "number" &&
      Number.isInteger(parsed.target) &&
      parsed.target >= 0
    ) {
      return { cursor: parsed.cursor, target: parsed.target };
    }
  } catch {
    // Treat corrupt cursor as requiring full catch-up up to current max rowid.
  }
  const maxRow = db
    .prepare("SELECT coalesce(max(rowid), 0) AS m FROM items WHERE kind IN ('user_message', 'assistant_message')")
    .get() as { m: number };
  return { cursor: 0, target: maxRow.m };
}

/** Whether `items_fts` holds every historical message and is safe to serve ⌘K searches without missing old rows. */
export function isItemsFtsReady(db: Database): boolean {
  return db.prepare("SELECT 1 FROM host_meta WHERE key = ?").get(ITEMS_FTS_BACKFILL_META_KEY) === undefined;
}

/**
 * Indexes up to `batchSize` historical messages into `items_fts` in a single resumable transaction.
 * Deletes any pre-existing FTS entry for the batch first (safe if an update trigger already indexed a row),
 * advances `items_fts_backfill` in `host_meta`, and deletes the meta marker once `target` is reached.
 * Returns `true` while more batches remain, `false` once backfill is complete.
 */
export function runItemsFtsBackfillStep(db: Database, batchSize = DEFAULT_BATCH_SIZE): boolean {
  const limit = Math.max(1, Math.floor(batchSize));
  return transaction(db, () => {
    const state = readBackfillCursor(db);
    if (!state) return false;
    if (state.cursor >= state.target) {
      db.prepare("DELETE FROM host_meta WHERE key = ?").run(ITEMS_FTS_BACKFILL_META_KEY);
      return false;
    }
    const batch = db
      .prepare(
        `SELECT rowid
         FROM items
         WHERE rowid > ? AND rowid <= ?
           AND kind IN ('user_message', 'assistant_message')
         ORDER BY rowid ASC
         LIMIT ?`,
      )
      .all(state.cursor, state.target, limit) as { rowid: number }[];
    if (batch.length === 0) {
      db.prepare("DELETE FROM host_meta WHERE key = ?").run(ITEMS_FTS_BACKFILL_META_KEY);
      return false;
    }
    const firstRowid = batch[0]!.rowid;
    const lastRowid = batch.at(-1)!.rowid;
    // Clear any rows in this span that an UPDATE trigger may have already written to `items_fts`.
    db.prepare("DELETE FROM items_fts WHERE rowid BETWEEN ? AND ?").run(firstRowid, lastRowid);
    // Keep body SQL aligned with migration 43 (`migrations.ts` cannot import helpers outside `MIGRATIONS` due to byte-freeze checks).
    db.prepare(
      `INSERT INTO items_fts(rowid, body)
       SELECT rowid,
         CASE WHEN json_valid(content) THEN coalesce(json_extract(content, '$.text'), '') ||
           CASE WHEN json_type(content, '$.resources') = 'array' THEN ' ' || coalesce((
             SELECT group_concat(coalesce(CASE WHEN j.value->>'kind' = 'artifact_revision'
               THEN j.value->>'title' ELSE j.value->>'name' END, ''), ' ')
             FROM json_each(json_extract(content, '$.resources')) j), '') ELSE '' END
         ELSE '' END
       FROM items
       WHERE rowid >= ? AND rowid <= ?
         AND kind IN ('user_message', 'assistant_message')`,
    ).run(firstRowid, lastRowid);
    if (lastRowid >= state.target || batch.length < limit) {
      db.prepare("DELETE FROM host_meta WHERE key = ?").run(ITEMS_FTS_BACKFILL_META_KEY);
      return false;
    }
    db.prepare(
      `INSERT INTO host_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: lastRowid, target: state.target }));
    return true;
  });
}

/**
 * Schedules resumable post-startup backfill chunks after Host startup completes (so large DB upgrades
 * never block `HostReady` past the client launch timeout). Returns a stop callback for Host shutdown.
 */
export function startItemsFtsBackfill(db: Database, log: Log): () => void {
  if (isItemsFtsReady(db)) return () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      try {
        if (runItemsFtsBackfillStep(db)) schedule(CHUNK_DELAY_MS);
      } catch (error) {
        log("items_fts backfill step failed", error);
      }
    }, delayMs);
    timer.unref?.();
  };
  schedule(INITIAL_DELAY_MS);
  return () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
