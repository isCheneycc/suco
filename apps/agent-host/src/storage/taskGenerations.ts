import type { DatabaseSync } from "node:sqlite";
import type { Task } from "@suco/protocol";

const INSERT_TASK_GENERATION_SQL = `INSERT INTO task_generations (task_id, generation, outer_task_id, outer_generation)
  VALUES (?, ?, ?, ?)
  ON CONFLICT (task_id, generation) DO NOTHING`;

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function parseOuter(
  taskId: string,
  rawOuterTaskId: unknown,
  rawOuterGeneration: unknown,
): [string | null, number | null] | null {
  if (
    (rawOuterTaskId === null || rawOuterTaskId === undefined) &&
    (rawOuterGeneration === null || rawOuterGeneration === undefined)
  ) {
    return [null, null];
  }
  if (
    typeof rawOuterTaskId === "string" &&
    rawOuterTaskId.length > 0 &&
    rawOuterTaskId !== taskId &&
    isPositiveInt(rawOuterGeneration)
  ) {
    return [rawOuterTaskId, rawOuterGeneration];
  }
  return null;
}

/** Projects one task generation's immutable outer-task link right after `tasks` is upserted. */
export function projectTaskGeneration(
  db: DatabaseSync,
  task: Pick<Task, "id" | "generation" | "outerTaskId" | "outerGeneration">,
): void {
  db.prepare(INSERT_TASK_GENERATION_SQL).run(task.id, task.generation, task.outerTaskId, task.outerGeneration);
}

/** Migration 58: create `task_generations` and backfill live tasks plus surviving multi-generation history. */
export function migrateTaskGenerations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE task_generations (
      task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
      generation INTEGER NOT NULL CHECK (generation >= 1),
      outer_task_id TEXT,
      outer_generation INTEGER CHECK (outer_generation IS NULL OR outer_generation >= 1),
      PRIMARY KEY (task_id, generation),
      CHECK (length(task_id) > 0),
      CHECK (outer_task_id IS NULL OR length(outer_task_id) > 0),
      CHECK ((outer_task_id IS NULL) = (outer_generation IS NULL)),
      CHECK (outer_task_id IS NULL OR outer_task_id <> task_id)
    ) STRICT;
    CREATE INDEX task_generations_outer
      ON task_generations (outer_task_id, outer_generation);

    INSERT INTO task_generations (task_id, generation, outer_task_id, outer_generation)
    SELECT id, generation, outer_task_id, outer_generation
    FROM tasks
    WHERE typeof(id) = 'text' AND length(id) > 0
      AND typeof(generation) = 'integer' AND generation >= 1
      AND (
        (outer_task_id IS NULL AND outer_generation IS NULL)
        OR (
          typeof(outer_task_id) = 'text' AND length(outer_task_id) > 0 AND outer_task_id <> id
          AND typeof(outer_generation) = 'integer' AND outer_generation >= 1
        )
      );
  `);

  if (!db.prepare("SELECT 1 FROM tasks WHERE typeof(generation) = 'integer' AND generation > 1 LIMIT 1").get()) {
    return;
  }

  const readLiveGen = db.prepare(
    "SELECT generation FROM tasks WHERE id = ? AND typeof(generation) = 'integer' AND generation > 1",
  );
  const clearPrior = db.prepare("DELETE FROM task_generations WHERE task_id = ? AND generation < ?");
  const insert = db.prepare(INSERT_TASK_GENERATION_SQL);
  const events = db.prepare(
    "SELECT type, payload FROM events WHERE type IN ('task.created', 'task.changed') ORDER BY sequence ASC",
  );

  for (const raw of events.iterate()) {
    const row = raw as { type: string; payload: unknown };
    if (typeof row.payload !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      continue;
    }
    const task = parsed && typeof parsed === "object" ? (parsed as { task?: unknown }).task : undefined;
    if (!task || typeof task !== "object" || Array.isArray(task)) continue;
    const record = task as Record<string, unknown>;
    if (typeof record.id !== "string") continue;
    const live = readLiveGen.get(record.id) as { generation: number } | undefined;
    if (!live) continue;

    if (row.type === "task.created") clearPrior.run(record.id, live.generation);
    if (!isPositiveInt(record.generation) || record.generation >= live.generation) continue;
    const outer = parseOuter(record.id, record.outerTaskId, record.outerGeneration);
    if (!outer) continue;

    insert.run(record.id, record.generation, outer[0], outer[1]);
  }
}
