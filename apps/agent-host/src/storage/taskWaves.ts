import type { DatabaseSync } from "node:sqlite";
import type { Item } from "@suco/protocol";
import { type Wave, waveFor, type WaveRequest } from "../orchestration/waves.ts";

// Migration 15's backfill: numbers and waves for the tasks a database already has, as the Host gives new ones
// (`taskDecider.ts`, `orchestration/waves.ts`). Numbers go in creation order per task tree; a wave is worked out
// from what the requester's thread held when the task was created (the items before its delegation block). The task
// as it was created comes from its `task.created` event where the log still has it: the order tasks were created in
// (a timestamp can be shared) and the outer task it was created for (a follow-up rewrites `outer_task_id` since).

interface Row {
  id: string;
  requester_thread_id: string;
  child_thread_id: string;
  title: string;
  outer_task_id: string | null;
  ordinal: number;
  created_at: number;
  root_thread_id: string | null;
}

interface RequestRow {
  id: string;
  content: string;
  created_at: number;
}

export function backfillTaskNumbersAndWaves(db: DatabaseSync): void {
  const rows = db
    .prepare(
      `SELECT k.id, k.requester_thread_id, k.child_thread_id, k.title,
              CASE WHEN e.sequence IS NULL THEN k.outer_task_id ELSE e.outer_task_id END AS outer_task_id,
              k.ordinal, k.created_at, t.root_thread_id
       FROM tasks k
       LEFT JOIN threads t ON t.id = k.requester_thread_id
       LEFT JOIN (SELECT json_extract(payload, '$.task.id') AS task_id, min(sequence) AS sequence,
                         json_extract(payload, '$.task.outerTaskId') AS outer_task_id
                  FROM events WHERE type = 'task.created' GROUP BY task_id) e ON e.task_id = k.id
       ORDER BY k.created_at, coalesce(e.sequence, 9223372036854775807), k.id`,
    )
    .all() as unknown as Row[];
  // The latest message before the task's block: a wake-up counts when it names the task it reports on.
  const latestMessage = db.prepare(
    `SELECT id, content, created_at FROM items
     WHERE thread_id = ? AND kind = 'user_message' AND ordinal < ?
       AND (coalesce(json_extract(content, '$.origin'), 'user') <> 'system' OR json_extract(content, '$.taskId') IS NOT NULL)
     ORDER BY ordinal DESC LIMIT 1`,
  );
  const update = db.prepare(
    "UPDATE tasks SET number = ?, wave_id = ?, wave_title = ?, wave_started_at = ? WHERE id = ?",
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byChild = new Map(rows.map((row) => [row.child_thread_id, row.id]));
  const waves = new Map<string, Wave>();
  // Worked out on demand: a task's wave may come from another task's (its outer task, the task its requester runs),
  // which is older but may share its timestamp. `seen` stops a cycle a damaged database could hold.
  const seen = new Set<string>();
  const waveOf = (id: string | null | undefined): Wave | undefined => {
    if (!id) return undefined;
    const known = waves.get(id);
    if (known) return known;
    const row = byId.get(id);
    if (!row || seen.has(id)) return undefined;
    seen.add(id);
    const found = latestMessage.get(row.requester_thread_id, row.ordinal) as RequestRow | undefined;
    const request = found ? toRequest(found) : undefined;
    const wave = waveFor({
      taskId: row.id,
      title: row.title,
      now: row.created_at,
      outer: waveOf(row.outer_task_id),
      request,
      requestTask: waveOf(request?.taskId),
      ownTask: waveOf(byChild.get(row.requester_thread_id)),
    });
    waves.set(id, wave);
    return wave;
  };

  const counters = new Map<string, number>();
  for (const row of rows) {
    // A requester always exists (its tasks go with it); its tree's root may not (a thread archived on its own outlives
    // its root's delete), and still names the tree.
    const root = row.root_thread_id ?? row.requester_thread_id;
    const number = (counters.get(root) ?? 0) + 1;
    counters.set(root, number);
    const wave = waveOf(row.id)!;
    update.run(number, wave.waveId, wave.waveTitle, wave.waveStartedAt, row.id);
  }
  const insert = db.prepare("INSERT INTO task_numbers (root_thread_id, last_number) VALUES (?, ?)");
  for (const [root, last] of counters) insert.run(root, last);
}

function toRequest(row: RequestRow): WaveRequest {
  const content = JSON.parse(row.content) as Partial<Extract<Item, { kind: "user_message" }>>;
  return {
    id: row.id,
    origin: content.origin ?? "user",
    text: content.text ?? "",
    references: content.references ?? [],
    taskId: content.taskId ?? null,
    createdAt: row.created_at,
  };
}
