import type { Log } from "../log.ts";
import { type Database, transaction } from "../storage/db.ts";
import { assistantSearchTextFromJson } from "./projection.ts";

export const ITEMS_FTS_BACKFILL_META_KEY = "items_fts_backfill";
const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_UI_BATCH_SIZE = 50;
const INITIAL_DELAY_MS = 50;
const CHUNK_DELAY_MS = 10;

export type ItemsFtsBackfillScope = "all" | "ui";

export interface BackfillCursor {
  cursor: number;
  target: number;
  scope: ItemsFtsBackfillScope;
}

/** Reads the resumable `items_fts_backfill` cursor if backfill is still pending (`null` when complete). */
export function readBackfillCursor(db: Database): BackfillCursor | null {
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
      parsed.target >= 0 &&
      (parsed.scope === undefined || parsed.scope === "all" || parsed.scope === "ui")
    ) {
      return { cursor: parsed.cursor, target: parsed.target, scope: parsed.scope ?? "all" };
    }
  } catch {
    // Treat corrupt cursor as requiring full catch-up up to current max rowid.
  }
  const maxRow = db
    .prepare("SELECT coalesce(max(rowid), 0) AS m FROM items WHERE kind IN ('user_message', 'assistant_message')")
    .get() as { m: number };
  return { cursor: 0, target: maxRow.m, scope: "all" };
}

/** Whether `items_fts` holds every historical message and is safe to serve ⌘K searches without missing old rows. */
export function isItemsFtsReady(db: Database): boolean {
  return db.prepare("SELECT 1 FROM host_meta WHERE key = ?").get(ITEMS_FTS_BACKFILL_META_KEY) === undefined;
}

/**
 * Indexes up to `batchSize` historical messages into `item_search_text` + `items_fts` in a single resumable
 * transaction (`scope: "all"` re-indexes all user/assistant messages; `scope: "ui"` re-projects only assistant
 * `suco-ui` / `blocks` rows without wiping neighboring plain messages).
 * Deletes pre-existing entries for affected rows first (safe if an update trigger already indexed a row),
 * advances `items_fts_backfill` in `host_meta`, and deletes the meta marker once `target` is reached.
 * Returns `true` while more batches remain, `false` once backfill is complete.
 */
export function runItemsFtsBackfillStep(db: Database, batchSize?: number): boolean {
  return transaction(db, () => {
    const state = readBackfillCursor(db);
    if (!state) return false;
    if (state.cursor >= state.target) {
      db.prepare("DELETE FROM host_meta WHERE key = ?").run(ITEMS_FTS_BACKFILL_META_KEY);
      return false;
    }
    const defaultSize = state.scope === "ui" ? DEFAULT_UI_BATCH_SIZE : DEFAULT_BATCH_SIZE;
    const limit = Math.max(1, Math.floor(batchSize ?? defaultSize));

    if (state.scope === "ui") {
      const batch = db
        .prepare(
          `SELECT rowid, content
           FROM items
           WHERE rowid > ? AND rowid <= ?
             AND kind = 'assistant_message'
             AND (content LIKE '%suco-ui%' OR content LIKE '%openui%' OR instr(content, '"blocks"') > 0)
           ORDER BY rowid ASC
           LIMIT ?`,
        )
        .all(state.cursor, state.target, limit) as { rowid: number; content: string }[];
      if (batch.length === 0) {
        db.prepare("DELETE FROM host_meta WHERE key = ?").run(ITEMS_FTS_BACKFILL_META_KEY);
        return false;
      }
      const delSearch = db.prepare("DELETE FROM item_search_text WHERE item_rowid = ?");
      const delFts = db.prepare("DELETE FROM items_fts WHERE rowid = ?");
      const insSearch = db.prepare("INSERT INTO item_search_text(item_rowid, body) VALUES (?, ?)");
      const insFts = db.prepare("INSERT INTO items_fts(rowid, body) VALUES (?, ?)");
      // FTS5 segment flushes can leave sqlite3_last_insert_rowid() with a 64-bit internal segment key (>= 2^53).
      delFts.setReadBigInts(true);
      insFts.setReadBigInts(true);
      for (const row of batch) {
        const projected = assistantSearchTextFromJson(row.content);
        delSearch.run(row.rowid);
        delFts.run(row.rowid);
        insSearch.run(row.rowid, projected);
        insFts.run(row.rowid, projected);
      }
      const lastRowid = batch.at(-1)!.rowid;
      if (lastRowid >= state.target || batch.length < limit) {
        db.prepare("DELETE FROM host_meta WHERE key = ?").run(ITEMS_FTS_BACKFILL_META_KEY);
        return false;
      }
      db.prepare(
        `INSERT INTO host_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: lastRowid, target: state.target, scope: "ui" }));
      return true;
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
    // Clear any rows in this span that an UPDATE trigger may have already written.
    db.prepare("DELETE FROM item_search_text WHERE item_rowid BETWEEN ? AND ?").run(firstRowid, lastRowid);
    const delFtsSpan = db.prepare("DELETE FROM items_fts WHERE rowid BETWEEN ? AND ?");
    delFtsSpan.setReadBigInts(true);
    delFtsSpan.run(firstRowid, lastRowid);
    const uiRows = db
      .prepare(
        `SELECT rowid, content
         FROM items
         WHERE rowid >= ? AND rowid <= ?
           AND kind = 'assistant_message'
           AND (content LIKE '%suco-ui%' OR content LIKE '%openui%' OR instr(content, '"blocks"') > 0)`,
      )
      .all(firstRowid, lastRowid) as { rowid: number; content: string }[];
    if (uiRows.length > 0) {
      const insSearch = db.prepare("INSERT INTO item_search_text(item_rowid, body) VALUES (?, ?)");
      for (const row of uiRows) {
        insSearch.run(row.rowid, assistantSearchTextFromJson(row.content));
      }
    }
    // Keep plain-message body SQL aligned with migration 43 & 49 (`migrations.ts` cannot import helpers outside `MIGRATIONS` due to byte-freeze checks).
    const insFtsSpan = db.prepare(
      `INSERT INTO items_fts(rowid, body)
       SELECT i.rowid,
         coalesce(
           s.body,
           CASE WHEN json_valid(i.content) THEN coalesce(json_extract(i.content, '$.text'), '') ||
             CASE WHEN json_type(i.content, '$.resources') = 'array' THEN ' ' || coalesce((
               SELECT group_concat(coalesce(CASE WHEN j.value->>'kind' = 'artifact_revision'
                 THEN j.value->>'title' ELSE j.value->>'name' END, ''), ' ')
               FROM json_each(json_extract(i.content, '$.resources')) j), '') ELSE '' END
           ELSE '' END
         )
       FROM items i
       LEFT JOIN item_search_text s ON s.item_rowid = i.rowid
       WHERE i.rowid >= ? AND i.rowid <= ?
         AND i.kind IN ('user_message', 'assistant_message')`,
    );
    insFtsSpan.setReadBigInts(true);
    insFtsSpan.run(firstRowid, lastRowid);
    if (lastRowid >= state.target || batch.length < limit) {
      db.prepare("DELETE FROM host_meta WHERE key = ?").run(ITEMS_FTS_BACKFILL_META_KEY);
      return false;
    }
    db.prepare(
      `INSERT INTO host_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(ITEMS_FTS_BACKFILL_META_KEY, JSON.stringify({ cursor: lastRowid, target: state.target, scope: "all" }));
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
