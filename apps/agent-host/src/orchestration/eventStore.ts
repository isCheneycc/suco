import { randomUUID } from "node:crypto";
import {
  cutText,
  normalizePersistedSkillMentions,
  OrchestrationEvent,
  TASK_WAVE_TITLE_MAX_LENGTH,
} from "@suco/protocol";
import { legacyWorkspaceId, localId } from "../workspaces/binding.ts";
import type { Database } from "../storage/db.ts";
import { legacyTaskWorkMsAt } from "../storage/taskWorkMs.ts";
import type { EventDraft } from "./types.ts";

interface EventRow {
  sequence: number;
  event_id: string;
  type: string;
  payload: string;
  occurred_at: number;
  command_id: string | null;
}

/** Defaults applied by migration 4 to legacy threads; their logged `thread.created` events get the same. */
const LEGACY_THREAD_DEFAULTS = {
  model: { provider: "claude", model: "default", effort: null, speed: null, ultracode: false },
  permissionMode: "ask",
} as const;

/** A task's number and wave as the projection has them (migration 15 filled them in for tasks from before). */
type TaskNumbering = (
  taskId: string,
) => { number: number; waveId: string; waveTitle: string; waveStartedAt: number } | undefined;

function upcastPauseReason(reason: unknown): unknown {
  return reason === "skill_provider_changed" ? "skill_unavailable" : reason;
}

function upcastMessageLike(record: Record<string, unknown>): Record<string, unknown> {
  if (!("skills" in record) || record.skills === undefined) return record;
  return { ...record, skills: normalizePersistedSkillMentions(record.skills) };
}

function upcastQueueEntry(entry: Record<string, unknown>): Record<string, unknown> {
  let next = upcastMessageLike(entry);
  if (!("preparing" in next)) next = { ...next, preparing: false };
  if (next.pauseReason === "skill_provider_changed") {
    next = { ...next, pauseReason: "skill_unavailable" };
  }
  return next;
}

/** Brings payloads logged by older Hosts up to the current schema (the log is append-only, never rewritten). */
function upcast(
  type: string,
  payload: unknown,
  sequence: number,
  numbering: TaskNumbering,
  workMsAt: (taskId: string, sequence: number) => number,
): unknown {
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (type === "queue.paused" && obj.reason === "skill_provider_changed") {
      return { ...obj, reason: upcastPauseReason(obj.reason) };
    }
    if (type === "queue.added" && obj.entry && typeof obj.entry === "object") {
      return { ...obj, entry: upcastQueueEntry(obj.entry as Record<string, unknown>) };
    }
    if (type === "queue.edited" && "skills" in obj && obj.skills !== undefined) {
      return { ...obj, skills: normalizePersistedSkillMentions(obj.skills) };
    }
    if ((type === "turn.requested" || type === "turn.steered") && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      if (msg.kind === "user_message" && "skills" in msg && msg.skills !== undefined) {
        return { ...obj, message: upcastMessageLike(msg) };
      }
    }
    if (type === "item.recorded" && obj.item && typeof obj.item === "object") {
      const item = obj.item as Record<string, unknown>;
      if (item.kind === "user_message" && "skills" in item && item.skills !== undefined) {
        return { ...obj, item: upcastMessageLike(item) };
      }
    }
    if (
      (type === "workspace.created" || type === "workspace.updated") &&
      "workspace" in payload &&
      typeof payload.workspace === "object" &&
      payload.workspace
    ) {
      return { workspace: { checkoutId: null, managed: false, deliveryState: "active", ...payload.workspace } };
    }
    const { thread, project } = payload as { thread?: Record<string, unknown>; project?: Record<string, unknown> };
    if (type === "project.created" && project && !("defaultWorkspaceId" in project)) {
      return { project: { ...project, defaultWorkspaceId: localId(String(project.id)) } };
    }
    if (
      thread &&
      ["thread.created", "thread.forked", "thread.sideOpened"].includes(type) &&
      !("workspaceId" in thread)
    ) {
      const workspaceId = legacyWorkspaceId(thread.projectId, thread.rootThreadId ?? thread.id);
      return { ...payload, thread: { ...LEGACY_THREAD_DEFAULTS, ...thread, workspaceId } };
    }
  }
  if (type === "request.opened" && payload && typeof payload === "object") {
    const { request } = payload as { request?: Record<string, unknown> };
    if (request) return { request: { runtimeInstanceId: null, pendingVersion: 1, ...request } };
  }
  // Tasks logged before numbers/waves (migration 15) or workMs (migration 25) were kept.
  if ((type === "task.created" || type === "task.changed") && payload && typeof payload === "object") {
    const { task } = payload as { task?: Record<string, unknown> };
    if (task && typeof task.id === "string") {
      let next = task;
      if (!("number" in next)) {
        const known = numbering(task.id) ?? {
          number: 0,
          waveId: task.id,
          waveTitle: cutText(typeof task.title === "string" ? task.title : "", TASK_WAVE_TITLE_MAX_LENGTH, "…"),
          waveStartedAt: typeof task.createdAt === "number" ? task.createdAt : 0,
        };
        next = { ...next, ...known };
      }
      if (!("workMs" in next)) {
        next = { ...next, workMs: workMsAt(task.id, sequence) };
      }
      if (next !== task) return { ...payload, task: next };
    }
  }
  return payload;
}

/** The numbered event log. `sequence` is SQLite's AUTOINCREMENT key, so it never goes backwards or repeats. */
export class EventStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  #numbering: TaskNumbering = (taskId) => {
    const row = this.#db
      .prepare("SELECT number, wave_id, wave_title, wave_started_at, title, created_at FROM tasks WHERE id = ?")
      .get(taskId) as
      | {
          number: number;
          wave_id: string | null;
          wave_title: string | null;
          wave_started_at: number | null;
          title: string;
          created_at: number;
        }
      | undefined;
    return (
      row && {
        number: row.number,
        waveId: row.wave_id ?? taskId,
        waveTitle: row.wave_title ?? cutText(row.title, TASK_WAVE_TITLE_MAX_LENGTH, "…"),
        waveStartedAt: row.wave_started_at ?? row.created_at,
      }
    );
  };

  #workMsAt = (taskId: string, sequence: number): number => legacyTaskWorkMsAt(this.#db, taskId, sequence);

  #toEvent(r: EventRow): OrchestrationEvent {
    const payload = JSON.parse(r.payload);
    if (r.type === "turn.requested" && payload.turn && !("workspaceId" in payload.turn)) {
      const row = this.#db
        .prepare(`SELECT json_extract(payload,'$.thread.projectId') AS projectId,
        json_extract(payload,'$.thread.rootThreadId') AS root FROM events WHERE sequence < ?
        AND type IN ('thread.created','thread.forked','thread.sideOpened') AND json_extract(payload,'$.thread.id')=?
        ORDER BY sequence DESC LIMIT 1`)
        .get(r.sequence, payload.turn.threadId);
      payload.turn.workspaceId = legacyWorkspaceId(row?.projectId, row?.root ?? payload.turn.threadId);
      payload.turn.workspaceVersion = 1;
    }
    return OrchestrationEvent.parse({
      sequence: r.sequence,
      eventId: r.event_id,
      occurredAt: r.occurred_at,
      commandId: r.command_id,
      type: r.type,
      payload: upcast(r.type, payload, r.sequence, this.#numbering, this.#workMsAt),
    });
  }

  append(draft: EventDraft, occurredAt: number, commandId: string | null): OrchestrationEvent {
    const row = this.#db
      .prepare(
        "INSERT INTO events (event_id, type, payload, occurred_at, command_id) VALUES (?, ?, ?, ?, ?) RETURNING *",
      )
      .get(randomUUID(), draft.type, JSON.stringify(draft.payload), occurredAt, commandId) as unknown as EventRow;
    return this.#toEvent(row);
  }

  /** Apply the view rule before pagination so page boundaries do not disclose hidden counts. */
  readAfter(position: number, limit: number, excluded: OrchestrationEvent["type"] | null = null): OrchestrationEvent[] {
    const rows = this.#db
      .prepare("SELECT * FROM events WHERE sequence > ? AND type IS NOT ? ORDER BY sequence LIMIT ?")
      .all(position, excluded, limit) as unknown as EventRow[];
    return rows.map((row) => this.#toEvent(row));
  }

  exceedsReplayLimit(position: number, limit: number, excluded: OrchestrationEvent["type"] | null): boolean {
    return !!this.#db
      .prepare("SELECT 1 FROM events WHERE sequence > ? AND type IS NOT ? ORDER BY sequence LIMIT 1 OFFSET ?")
      .get(position, excluded, limit);
  }

  /**
   * Drops the events before `sequence` ("clear local data"): what they held is gone from the projection too.
   * Clients behind it get a snapshot (`oldestSequence`). Run it inside the transaction that needs it.
   */
  pruneBefore(sequence: number): void {
    this.#db.prepare("DELETE FROM events WHERE sequence < ?").run(sequence);
  }

  /** Host bookkeeping kept with the log (`host_meta`), written in the caller's transaction; `null` removes it. */
  setMeta(key: string, value: string | null): void {
    if (value === null) {
      this.#db.prepare("DELETE FROM host_meta WHERE key = ?").run(key);
      return;
    }
    this.#db
      .prepare(
        "INSERT INTO host_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  meta(key: string): string | null {
    const row = this.#db.prepare("SELECT value FROM host_meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** Lowest sequence still in the log (0 when empty); older events may have been pruned. */
  oldestSequence(): number {
    return (this.#db.prepare("SELECT coalesce(min(sequence), 0) AS s FROM events").get() as { s: number }).s;
  }

  headSequence(): number {
    return (this.#db.prepare("SELECT coalesce(max(sequence), 0) AS s FROM events").get() as { s: number }).s;
  }
}
