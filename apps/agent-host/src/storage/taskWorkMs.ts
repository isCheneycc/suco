import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { cutText, Task, TASK_WAVE_TITLE_MAX_LENGTH } from "@suco/protocol";

// Migration 25's backfill and legacy event upcast: reconstructs accumulated `workMs` across generations from logged
// `task.created` / `task.changed` events (events before migration 25 did not carry `workMs`). Both migration 25 and
// `EventStore` share `reduceLegacyTaskWorkMs` so a snapshot and an event-log replay always agree. For v24 running tasks
// whose active timing needs adjustment at upgrade time (queued follow-ups, nested tasks waiting on subtasks, or active
// turns started after an earlier wait), migration 25 updates `tasks` and appends a `task.changed` event so historical
// event upcasting stays a pure function of the append-only event log.

export interface LegacyTaskEventRow {
  sequence: number;
  task: Record<string, unknown>;
}

interface TaskTimingState {
  status: string | null;
  startedAt: number | null;
  generation: number | null;
  workMs: number;
}

const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * Walks one task's `task.created` / `task.changed` events in sequence order and computes the cumulative `workMs` at
 * each sequence. Events that already carry a numeric `workMs` are taken verbatim as the new baseline.
 */
export function reduceLegacyTaskWorkMs(events: readonly LegacyTaskEventRow[]): {
  bySequence: Map<number, number>;
  finalWorkMs: number;
} {
  const bySequence = new Map<number, number>();
  let state: TaskTimingState | null = null;
  for (const { sequence, task } of events) {
    const status = strOrNull(task.status);
    const startedAt = numOrNull(task.startedAt);
    const generation = numOrNull(task.generation);
    const explicit = numOrNull(task.workMs);
    if (explicit !== null) {
      const workMs = Math.max(0, Math.trunc(explicit));
      state = { status, startedAt, generation, workMs };
      bySequence.set(sequence, workMs);
      continue;
    }
    let workMs: number = state?.workMs ?? 0;
    if (
      state &&
      state.status === "running" &&
      state.startedAt !== null &&
      (status !== "running" || generation !== state.generation)
    ) {
      const endAt =
        status !== "running"
          ? (numOrNull(task.completedAt) ?? numOrNull(task.updatedAt) ?? state.startedAt)
          : (numOrNull(task.updatedAt) ?? state.startedAt);
      workMs += Math.max(0, endAt - state.startedAt);
    }
    state = { status, startedAt, generation, workMs };
    bySequence.set(sequence, workMs);
  }
  return { bySequence, finalWorkMs: state?.workMs ?? 0 };
}

/** Reads all `task.created` / `task.changed` events for `taskId` up to `upToSequence` (inclusive) and returns its `workMs`. */
export function legacyTaskWorkMsAt(db: DatabaseSync, taskId: string, upToSequence: number): number {
  const rows = db
    .prepare(
      `SELECT sequence, payload FROM events
       WHERE type IN ('task.created', 'task.changed')
         AND sequence <= ?
         AND json_extract(payload, '$.task.id') = ?
       ORDER BY sequence`,
    )
    .all(upToSequence, taskId) as { sequence: number; payload: string }[];
  const parsed: LegacyTaskEventRow[] = [];
  for (const row of rows) {
    const payload = JSON.parse(row.payload) as { task?: Record<string, unknown> };
    if (payload.task && typeof payload.task === "object") parsed.push({ sequence: row.sequence, task: payload.task });
  }
  const { bySequence, finalWorkMs } = reduceLegacyTaskWorkMs(parsed);
  return bySequence.get(upToSequence) ?? finalWorkMs;
}

interface MigratedTaskRow {
  id: string;
  requester_thread_id: string;
  child_thread_id: string;
  title: string;
  task: string;
  context: string | null;
  project_id: string | null;
  target: string;
  context_mode: string;
  permission_mode: string;
  write_scope: string | null;
  scope_check: string | null;
  source: string;
  generation: number;
  status: string;
  summary: string | null;
  error: string | null;
  outer_task_id: string | null;
  outer_generation: number | null;
  started_at: number | null;
  result_turn_id: string | null;
  ordinal: number;
  number: number;
  wave_id: string | null;
  wave_title: string | null;
  wave_started_at: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

interface GenerationTurnRow {
  status: string;
  created_at: number;
  completed_at: number | null;
}

/**
 * Migration 25 backfill: reconstructs each task's `work_ms` from its event history (multi-generation accurate),
 * falling back to `max(0, completed_at - started_at)` for settled rows whose events were pruned or absent.
 * For v24 `running` tasks, reconciles current-generation timing against `turns` and `queue_entries`:
 * - queued follow-up with no turn yet: clears legacy `started_at`;
 * - nested task paused waiting on subtasks (finished turn(s), no active turn): banks finished turn durations into
 *   `work_ms` and clears `started_at`;
 * - resumed task with finished turn(s) and an active turn (or queued follow-up whose turn started later): banks
 *   finished turns and aligns `started_at` with the active turn's start.
 * Whenever a running task with event history is adjusted, appends a `task.changed` event carrying the migrated
 * `workMs` and `startedAt` so snapshots and cold-start / incremental event replays always match without mutating how
 * earlier events upcast.
 */
export function backfillTaskWorkMs(db: DatabaseSync): void {
  const eventRows = db
    .prepare(
      `SELECT sequence, payload FROM events
       WHERE type IN ('task.created', 'task.changed')
       ORDER BY sequence`,
    )
    .all() as { sequence: number; payload: string }[];
  const byTask = new Map<string, LegacyTaskEventRow[]>();
  for (const row of eventRows) {
    const payload = JSON.parse(row.payload) as { task?: Record<string, unknown> };
    const task = payload.task;
    if (!task || typeof task !== "object" || typeof task.id !== "string") continue;
    let list = byTask.get(task.id);
    if (!list) {
      list = [];
      byTask.set(task.id, list);
    }
    list.push({ sequence: row.sequence, task });
  }
  const tasks = db
    .prepare(
      `SELECT id, requester_thread_id, child_thread_id, title, task, context, project_id, target, context_mode,
              permission_mode, write_scope, scope_check, source, generation, status, summary, error, outer_task_id,
              outer_generation, started_at, result_turn_id, ordinal, number, wave_id, wave_title, wave_started_at,
              created_at, updated_at, completed_at
       FROM tasks`,
    )
    .all() as unknown as MigratedTaskRow[];
  const genTurns = db.prepare(
    `SELECT status, created_at, completed_at FROM turns
     WHERE task_id = ? AND generation = ?
     ORDER BY ordinal`,
  );
  const queuedAgent = db.prepare(
    "SELECT 1 FROM queue_entries WHERE task_id = ? AND generation = ? AND origin = 'agent' LIMIT 1",
  );
  const updateTask = db.prepare("UPDATE tasks SET work_ms = ?, started_at = ? WHERE id = ?");
  const appendEvent = db.prepare(
    "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, 'task.changed', ?, ?, NULL)",
  );
  for (const row of tasks) {
    const events = byTask.get(row.id);
    let baseWorkMs = 0;
    if (events && events.length > 0) {
      baseWorkMs = reduceLegacyTaskWorkMs(events).finalWorkMs;
    } else if (
      row.started_at !== null &&
      row.completed_at !== null &&
      row.status !== "pending_approval" &&
      row.status !== "running"
    ) {
      baseWorkMs = Math.max(0, row.completed_at - row.started_at);
    }
    let nextWorkMs = baseWorkMs;
    let nextStartedAt = row.started_at;
    let adjusted = false;
    let occurredAt = row.updated_at;
    if (row.status === "running") {
      const turns = genTurns.all(row.id, row.generation) as unknown as GenerationTurnRow[];
      const finished = turns.filter((t) => t.status !== "pending" && t.status !== "running");
      const active = turns.filter((t) => t.status === "pending" || t.status === "running");
      if (finished.length === 0 && active.length === 0) {
        if (row.started_at !== null && queuedAgent.get(row.id, row.generation) !== undefined) {
          nextStartedAt = null;
          adjusted = true;
        }
      } else if (finished.length > 0) {
        let finishedMs = 0;
        for (const t of finished) {
          if (t.completed_at !== null) {
            finishedMs += Math.max(0, t.completed_at - t.created_at);
            if (t.completed_at > occurredAt) occurredAt = t.completed_at;
          }
        }
        nextWorkMs = baseWorkMs + finishedMs;
        if (active.length === 0) {
          nextStartedAt = null;
        } else {
          const latestActive = active[active.length - 1]!;
          nextStartedAt = latestActive.created_at;
          if (latestActive.created_at > occurredAt) occurredAt = latestActive.created_at;
        }
        adjusted = nextWorkMs !== baseWorkMs || nextStartedAt !== row.started_at;
      } else {
        const latestActive = active[active.length - 1]!;
        if (row.started_at !== null && latestActive.created_at > row.started_at) {
          nextStartedAt = latestActive.created_at;
          if (latestActive.created_at > occurredAt) occurredAt = latestActive.created_at;
          adjusted = true;
        }
      }
    }
    updateTask.run(nextWorkMs, nextStartedAt, row.id);
    if (adjusted && events && events.length > 0) {
      const migratedTask = Task.parse({
        id: row.id,
        requesterThreadId: row.requester_thread_id,
        childThreadId: row.child_thread_id,
        title: row.title,
        task: row.task,
        context: row.context,
        projectId: row.project_id,
        target: JSON.parse(row.target),
        contextMode: row.context_mode,
        permissionMode: row.permission_mode,
        writeScope: row.write_scope === null ? null : JSON.parse(row.write_scope),
        scopeCheck: row.scope_check === null ? null : JSON.parse(row.scope_check),
        source: row.source,
        generation: row.generation,
        status: row.status,
        summary: row.summary,
        error: row.error,
        outerTaskId: row.outer_task_id,
        outerGeneration: row.outer_generation,
        startedAt: nextStartedAt,
        workMs: nextWorkMs,
        resultTurnId: row.result_turn_id,
        ordinal: row.ordinal,
        number: row.number,
        waveId: row.wave_id ?? row.id,
        waveTitle: row.wave_title ?? cutText(row.title, TASK_WAVE_TITLE_MAX_LENGTH, "…"),
        waveStartedAt: row.wave_started_at ?? row.created_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        completedAt: row.completed_at,
      });
      appendEvent.run(randomUUID(), JSON.stringify({ task: migratedTask }), occurredAt);
    }
  }
}
