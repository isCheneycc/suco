import { projectPublication, projectAnnotation } from "../resources/model.ts";
import {
  projectFilesTouchedEvidence,
  projectItemRecordedEvidence,
  projectTurnCompletedEvidence,
  projectTurnRequestedEvidence,
  retireTurnCaptures,
} from "../checkpoints/fileEvidence.ts";
import { createHash } from "node:crypto";
import {
  ResourceRef,
  resourceKey,
  SETTINGS_SCHEMA_VERSION,
  toWellFormedText,
  type Item,
  type NativeCut,
  type OrchestrationEvent,
  type Thread,
} from "@suco/protocol";
import { assertNever } from "@suco/shared";
import type { Database } from "../storage/db.ts";
import { projectTaskGeneration } from "../storage/taskGenerations.ts";

// The composer takes the references after the transaction has removed their old message or queue entry.
// This projection survives a restart. Dropping a local draft needs no network call: unused pins expire.
function pinForEdit(db: Database, threadId: string, rows: Record<string, unknown>[], now: number) {
  if (!rows.length) return;
  const pin = db.prepare("INSERT OR REPLACE INTO resource_edit_pins VALUES(?,?,?,?)");
  for (const row of rows) {
    const ref = ResourceRef.parse(JSON.parse(String(row.ref)));
    pin.run(threadId, resourceKey(ref), JSON.stringify(ref), now + 86_400_000);
  }
}
function pinForStashGrace(db: Database, rows: Record<string, unknown>[], now: number) {
  if (!rows.length) return;
  const pin = db.prepare("INSERT OR REPLACE INTO stash_resource_pins (resource_key, ref, expires_at) VALUES (?, ?, ?)");
  for (const row of rows) {
    const ref = ResourceRef.parse(JSON.parse(String(row.ref)));
    pin.run(resourceKey(ref), JSON.stringify(ref), now + 86_400_000);
  }
}
function releaseEditPins(db: Database, threadId: string, refs: readonly ResourceRef[]) {
  if (!refs.length) return;
  const release = db.prepare("DELETE FROM resource_edit_pins WHERE thread_id=? AND resource_key=?");
  for (const ref of refs) release.run(threadId, resourceKey(ref));
}

/** Applies one event to the projections. Runs inside the same transaction that appends the event. */
export function project(db: Database, event: OrchestrationEvent): void {
  switch (event.type) {
    case "artifact.published":
      return projectPublication(db, event.payload);
    case "annotation.recorded":
      return projectAnnotation(db, event.payload.annotation);
    case "workspace.created":
    case "workspace.updated": {
      const w = event.payload.workspace;
      db.prepare(`INSERT INTO workspaces(id,environment_id,project_id,kind,path,version,source_workspace_id,base_ref,branch,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET path=excluded.path,version=excluded.version,base_ref=excluded.base_ref,
          branch=excluded.branch,updated_at=excluded.updated_at WHERE excluded.version > workspaces.version`).run(
        w.id,
        w.environmentId,
        w.projectId,
        w.kind,
        w.path,
        w.version,
        w.sourceWorkspaceId,
        w.baseRef,
        w.branch,
        w.createdAt,
        w.updatedAt,
      );
      // Migration 32 uses the same projector before the lifecycle columns exist.
      // A lifecycle change alone must not invalidate captures pinned to the checkout version.
      if (w.managed || w.checkoutId !== null)
        db.prepare(
          "UPDATE workspaces SET checkout_id=?,managed=?,delivery_state=?,updated_at=? WHERE id=? AND version=?",
        ).run(w.checkoutId, Number(w.managed), w.deliveryState, w.updatedAt, w.id, w.version);
      return;
    }
    case "workspace.removed":
      db.prepare("DELETE FROM workspaces WHERE id=?").run(event.payload.workspaceId);
      return;
    case "project.created": {
      const p = event.payload.project;
      // v1 requires a unique non-null legacy column. A workspace id cannot collide with an absolute path.
      db.prepare(
        "INSERT INTO projects (id, name, path, created_at, updated_at, default_workspace_id) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(p.id, p.name, p.defaultWorkspaceId, p.createdAt, p.createdAt, p.defaultWorkspaceId);
      return;
    }
    case "project.renamed":
      db.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE id = ?").run(
        event.payload.name,
        event.payload.updatedAt,
        event.payload.projectId,
      );
      return;
    case "project.deleted":
      db.prepare("DELETE FROM projects WHERE id = ?").run(event.payload.projectId);
      // Its threads went first (`thread.deleted`), taking theirs; anything left of the project goes now.
      db.prepare("DELETE FROM file_touches WHERE project_id = ?").run(event.payload.projectId);
      db.prepare("DELETE FROM file_conflicts WHERE project_id = ?").run(event.payload.projectId);
      return;
    case "thread.created":
      insertThread(db, event.payload.thread);
      return;
    case "group.created": {
      const g = event.payload.group;
      db.prepare("INSERT INTO groups (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
        g.id,
        g.name,
        g.createdAt,
        g.updatedAt,
      );
      return;
    }
    case "group.renamed":
      db.prepare("UPDATE groups SET name = ?, updated_at = ? WHERE id = ?").run(
        event.payload.name,
        event.payload.updatedAt,
        event.payload.groupId,
      );
      return;
    case "group.deleted":
      // Its conversations, archived ones too, leave it and stay; only the group goes.
      db.prepare("UPDATE threads SET group_id = NULL WHERE group_id = ?").run(event.payload.groupId);
      db.prepare("DELETE FROM groups WHERE id = ?").run(event.payload.groupId);
      return;
    case "thread.groupChanged":
      db.prepare("UPDATE threads SET group_id = ? WHERE id = ?").run(event.payload.groupId, event.payload.threadId);
      return;
    case "turn.undone":
      db.prepare("UPDATE turns SET undone_at = ? WHERE id = ?").run(event.payload.undoneAt, event.payload.turnId);
      return;
    case "thread.contextCleared":
      // A parent summary not handed over yet goes too: the user asked for an empty context.
      db.prepare(
        `UPDATE threads SET context_clear_pending = 1, parent_summary_through = NULL, parent_summary_after = NULL,
           updated_at = ? WHERE id = ?`,
      ).run(event.payload.clearedAt, event.payload.threadId);
      // Forgotten: the next session starts a new provider conversation instead of resuming one; guests' too.
      db.prepare("DELETE FROM provider_threads WHERE thread_id = ?").run(event.payload.threadId);
      db.prepare("DELETE FROM guest_threads WHERE thread_id = ?").run(event.payload.threadId);
      return;
    case "thread.renamed":
      db.prepare("UPDATE threads SET title = ?, updated_at = ? WHERE id = ?").run(
        event.payload.title,
        event.payload.updatedAt,
        event.payload.threadId,
      );
      return;
    case "thread.pinSet":
      db.prepare("UPDATE threads SET pinned_at = ?, updated_at = ? WHERE id = ?").run(
        event.payload.pinnedAt,
        event.payload.updatedAt,
        event.payload.threadId,
      );
      return;
    case "thread.promotedSet":
      db.prepare("UPDATE threads SET promoted_at = ? WHERE id = ?").run(
        event.payload.promotedAt,
        event.payload.threadId,
      );
      return;
    case "thread.archived":
      db.prepare("UPDATE threads SET archived_at = ?, archived_with = ?, updated_at = ? WHERE id = ?").run(
        event.payload.archivedAt,
        event.payload.archivedWith,
        event.payload.archivedAt,
        event.payload.threadId,
      );
      return;
    case "thread.unarchived":
      db.prepare("UPDATE threads SET archived_at = NULL, archived_with = NULL, updated_at = ? WHERE id = ?").run(
        event.payload.updatedAt,
        event.payload.threadId,
      );
      return;
    case "thread.deleted": {
      const id = event.payload.threadId;
      const root = (
        db.prepare("SELECT root_thread_id FROM threads WHERE id = ?").get(id) as { root_thread_id: string } | undefined
      )?.root_thread_id;
      const goneTurns = (db.prepare("SELECT id FROM turns WHERE thread_id = ?").all(id) as { id: string }[]).map(
        (r) => r.id,
      );
      retireTurnCaptures(db, goneTurns);
      for (const table of [
        "items",
        "turns",
        "queue_entries",
        "runtime_requests",
        "provider_threads",
        "guest_threads",
        "file_touches",
      ]) {
        db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(id);
      }
      db.prepare("DELETE FROM file_conflicts WHERE thread_id = ?1 OR other_thread_id = ?1").run(id);
      db.prepare("DELETE FROM threads WHERE id = ?").run(id);
      // Its delegation blocks go with it; a task it ran as a child stays in its requester (the child is gone).
      db.prepare("DELETE FROM tasks WHERE requester_thread_id = ?").run(id);
      // The tree's numbers are kept while any of it is left (a thread archived on its own outlives its root).
      if (root !== undefined) {
        db.prepare(
          "DELETE FROM task_numbers WHERE root_thread_id = ?1 AND NOT EXISTS (SELECT 1 FROM threads WHERE root_thread_id = ?1)",
        ).run(root);
      }
      return;
    }
    case "thread.rolledBack": {
      const p = event.payload;
      // What goes stays counted: its positions and turn ordinals are not given out again, nor its delegations' numbers.
      db.prepare(
        `UPDATE threads SET
           ordinal_floor = max(ordinal_floor,
             coalesce((SELECT max(ordinal) FROM items WHERE thread_id = ?1), 0),
             coalesce((SELECT max(ordinal) FROM runtime_requests WHERE thread_id = ?1), 0),
             coalesce((SELECT max(ordinal) FROM tasks WHERE requester_thread_id = ?1), 0)),
           turn_ordinal_floor = max(turn_ordinal_floor, coalesce((SELECT max(ordinal) FROM turns WHERE thread_id = ?1), 0))
         WHERE id = ?1`,
      ).run(p.threadId);
      if (p.lastTaskNumber !== null) {
        db.prepare(
          `INSERT INTO task_numbers (root_thread_id, last_number)
           SELECT root_thread_id, ? FROM threads WHERE id = ?
           ON CONFLICT (root_thread_id) DO UPDATE SET last_number = max(last_number, excluded.last_number)`,
        ).run(p.lastTaskNumber, p.threadId);
      }
      pinForEdit(
        db,
        p.threadId,
        db
          .prepare(`SELECT r.value ref FROM turns t JOIN items i ON i.turn_id=t.id,
        json_each(i.content,'$.resources') r WHERE t.thread_id=? AND t.ordinal=? AND i.kind='user_message'
          AND json_extract(i.content,'$.session.kind') IS NOT 'incoming'`)
          .all(p.threadId, p.fromTurnOrdinal),
        event.occurredAt,
      );
      const gone = db
        .prepare("SELECT id FROM turns WHERE thread_id = ? AND ordinal >= ?")
        .all(p.threadId, p.fromTurnOrdinal) as { id: string }[];
      retireTurnCaptures(
        db,
        gone.map((row) => row.id),
      );
      for (const { id } of gone) {
        db.prepare("DELETE FROM items WHERE turn_id = ?").run(id);
        db.prepare("DELETE FROM runtime_requests WHERE turn_id = ?").run(id);
        db.prepare("DELETE FROM turns WHERE id = ?").run(id);
      }
      // What else the thread recorded from there on: requests of no turn, delegation blocks (their children stay).
      db.prepare("DELETE FROM runtime_requests WHERE thread_id = ? AND ordinal >= ?").run(p.threadId, p.fromOrdinal);
      db.prepare("DELETE FROM tasks WHERE requester_thread_id = ? AND ordinal >= ?").run(p.threadId, p.fromOrdinal);
      if (p.clearedQueueUiActionIds && p.clearedQueueUiActionIds.length > 0) {
        const clearQueueUiAction = db.prepare(
          "UPDATE queue_entries SET ui_action = NULL WHERE thread_id = ? AND id = ?",
        );
        for (const entryId of p.clearedQueueUiActionIds) {
          clearQueueUiAction.run(p.threadId, entryId);
        }
      }
      db.prepare("UPDATE threads SET context_clear_pending = ?, updated_at = ? WHERE id = ?").run(
        p.contextClearPending ? 1 : 0,
        p.rolledBackAt,
        p.threadId,
      );
      for (const id of p.promoted) {
        db.prepare("UPDATE threads SET promoted_at = coalesce(promoted_at, ?) WHERE id = ?").run(p.rolledBackAt, id);
      }
      // A child's parent summary not handed over yet never reaches into what went (positions may be used again).
      db.prepare(
        `UPDATE threads SET parent_summary_through = CASE WHEN ?2 - 1 > parent_summary_after THEN ?2 - 1 END,
           parent_summary_after = CASE WHEN ?2 - 1 > parent_summary_after THEN parent_summary_after END
         WHERE parent_thread_id = ?1 AND parent_summary_through >= ?2`,
      ).run(p.threadId, p.fromOrdinal);
      applyCuts(db, p.threadId, p.conversations, event.occurredAt);
      return;
    }
    case "thread.forked": {
      const { thread: t, sourceThreadId, throughTurnOrdinal, conversations } = event.payload;
      insertThread(db, t);
      const copyId = (id: string) => forkedId(t.id, id);
      const turns = db
        .prepare("SELECT * FROM turns WHERE thread_id = ? AND ordinal <= ? ORDER BY ordinal")
        .all(sourceThreadId, throughTurnOrdinal) as Record<string, unknown>[];
      const insertTurn = db.prepare(
        `INSERT INTO turns (workspace_id, workspace_version, id, thread_id, ordinal, status, requested_by, model, native_turn_id, interrupt_requested_at,
           error, usage, created_at, started_at, completed_at, fresh_context, undone_at, conversation, handoff,
           checklist, task_id, generation, guest, native_anchor, applied_effort, effort_source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?)`,
      );
      for (const r of turns) {
        insertTurn.run(
          r.workspace_id as string,
          r.workspace_version as number,
          copyId(r.id as string),
          t.id,
          r.ordinal as number,
          r.status as string,
          r.requested_by as string,
          r.model as string,
          r.native_turn_id as string | null,
          r.interrupt_requested_at as number | null,
          r.error as string | null,
          r.usage as string | null,
          r.created_at as number,
          r.started_at as number | null,
          r.completed_at as number | null,
          r.fresh_context as number,
          r.undone_at as number | null,
          r.conversation as string | null,
          r.handoff as string | null,
          r.checklist as string | null,
          r.guest as string | null,
          r.native_anchor as string | null,
          (r.applied_effort as string | null) ?? null,
          (r.effort_source as string | null) ?? null,
        );
      }
      const copied = turns.map((r) => r.id as string);
      const insertItem = db.prepare(
        `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertRequest = db.prepare(
        `INSERT INTO runtime_requests (id, thread_id, turn_id, ordinal, request, status, answer, delivery_status, created_at, closed_at, runtime_instance_id, pending_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const turnId of copied) {
        const items = db.prepare("SELECT * FROM items WHERE turn_id = ? ORDER BY ordinal").all(turnId) as Record<
          string,
          unknown
        >[];
        for (const i of items) {
          insertItem.run(
            copyId(i.id as string),
            t.id,
            copyId(turnId),
            i.ordinal as number,
            i.kind as string,
            rewriteForkedItemContent(i.kind as string, i.content as string, copyId),
            i.created_at as number,
            i.updated_at as number,
          );
        }
        // Answered, withdrawn or lapsed requests only; a delegation's approval goes with its delegation, not copied.
        const requests = db
          .prepare(
            `SELECT * FROM runtime_requests WHERE turn_id = ? AND status <> 'pending'
               AND json_extract(request, '$.kind') <> 'delegation_approval' ORDER BY ordinal`,
          )
          .all(turnId) as Record<string, unknown>[];
        for (const r of requests) {
          insertRequest.run(
            copyId(r.id as string),
            t.id,
            copyId(turnId),
            r.ordinal as number,
            r.request as string,
            r.status as string,
            r.answer as string | null,
            (r.delivery_status as string | null) ?? null,
            r.created_at as number,
            r.closed_at as number | null,
            r.runtime_instance_id as string | null,
            r.pending_version as number,
          );
        }
      }
      applyCuts(
        db,
        t.id,
        conversations.map((c) => ({ ...c, anchors: c.anchors.map((a) => ({ ...a, turnId: copyId(a.turnId) })) })),
        event.occurredAt,
      );
      return;
    }
    case "thread.sideOpened": {
      insertThread(db, event.payload.thread);
      db.prepare("UPDATE threads SET side_anchor = ? WHERE id = ?").run(
        JSON.stringify(event.payload.anchor),
        event.payload.thread.id,
      );
      return;
    }
    case "thread.sidePromoted": {
      // After everything the new thread holds (its copy of the owner's record): positions and turn ordinals shift
      // past its own, so both stay unique and in order.
      const { sideThreadId: from, threadId: to, running } = event.payload;
      if (running) copyRunningTurn(db, to, running);
      const { items } = db
        .prepare(
          `SELECT max(coalesce((SELECT max(ordinal) FROM items WHERE thread_id = ?1), 0),
                      coalesce((SELECT max(ordinal) FROM runtime_requests WHERE thread_id = ?1), 0),
                      coalesce((SELECT ordinal_floor FROM threads WHERE id = ?1), 0)) AS items`,
        )
        .get(to) as { items: number };
      const { turns } = db
        .prepare(
          `SELECT max(coalesce((SELECT max(ordinal) FROM turns WHERE thread_id = ?1), 0),
                      coalesce((SELECT turn_ordinal_floor FROM threads WHERE id = ?1), 0)) AS turns`,
        )
        .get(to) as { turns: number };
      db.prepare("UPDATE items SET thread_id = ?, ordinal = ordinal + ? WHERE thread_id = ?").run(to, items, from);
      db.prepare("UPDATE runtime_requests SET thread_id = ?, ordinal = ordinal + ? WHERE thread_id = ?").run(
        to,
        items,
        from,
      );
      // Run by the side chat's temporary sessions: no conversation of the new thread has seen them.
      db.prepare(
        "UPDATE turns SET thread_id = ?, ordinal = ordinal + ?, conversation = NULL, handoff = NULL WHERE thread_id = ?",
      ).run(to, turns, from);
      db.prepare("UPDATE queue_entries SET thread_id = ? WHERE thread_id = ?").run(to, from);
      db.prepare("UPDATE artifacts SET thread_id = ? WHERE thread_id = ?").run(to, from);
      db.prepare("UPDATE resource_edit_pins SET thread_id = ? WHERE thread_id = ?").run(to, from);
      db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(event.occurredAt, to);
      return;
    }
    case "settings.changed": {
      const { settings, patch } = event.payload;
      let nextStored: Record<string, unknown> = { schemaVersion: SETTINGS_SCHEMA_VERSION, ...settings };
      if (patch !== undefined) {
        const existingRow = db.prepare("SELECT value FROM settings WHERE id = 1").get() as
          | { value: string }
          | undefined;
        if (existingRow) {
          try {
            const parsed: unknown = JSON.parse(existingRow.value);
            if (
              parsed !== null &&
              typeof parsed === "object" &&
              !Array.isArray(parsed) &&
              (!Object.hasOwn(parsed, "schemaVersion") ||
                (parsed as Record<string, unknown>).schemaVersion === SETTINGS_SCHEMA_VERSION)
            ) {
              const merged: Record<string, unknown> = {
                ...(parsed as Record<string, unknown>),
                schemaVersion: SETTINGS_SCHEMA_VERSION,
              };
              for (const [key, value] of Object.entries(patch)) {
                if (value === undefined) continue;
                if (
                  (key === "providerPermissionModes" || key === "providerRuntimes" || key === "speedPreferences") &&
                  value !== null &&
                  typeof value === "object" &&
                  !Array.isArray(value)
                ) {
                  const original = merged[key];
                  const entries: Record<string, unknown> =
                    original !== null && typeof original === "object" && !Array.isArray(original)
                      ? { ...(original as Record<string, unknown>), ...value }
                      : { ...(value as Record<string, unknown>) };
                  if (key === "providerRuntimes" && Object.hasOwn(merged, "antigravityCliPath")) {
                    // Keep opaque sibling preferences intact while migrating valid legacy paths.
                    const legacy = settings.providerRuntimes.antigravity;
                    if (Object.hasOwn(value, "antigravity")) delete merged.antigravityCliPath;
                    else if (!Object.hasOwn(entries, "antigravity") && legacy?.mode === "custom") {
                      entries.antigravity = legacy;
                      delete merged.antigravityCliPath;
                    }
                  }
                  merged[key] = entries;
                } else if (
                  key === "effortOverrides" &&
                  value !== null &&
                  typeof value === "object" &&
                  !Array.isArray(value)
                ) {
                  const baseOverrides =
                    merged.effortOverrides !== null &&
                    typeof merged.effortOverrides === "object" &&
                    !Array.isArray(merged.effortOverrides)
                      ? { ...(merged.effortOverrides as Record<string, unknown>) }
                      : {};
                  for (const [overrideKey, overrideValue] of Object.entries(value as Record<string, unknown>)) {
                    if (overrideValue === null) delete baseOverrides[overrideKey];
                    else if (overrideValue !== undefined) baseOverrides[overrideKey] = overrideValue;
                  }
                  merged.effortOverrides = baseOverrides;
                } else {
                  merged[key] = value;
                }
              }
              nextStored = merged;
            }
          } catch {
            // Fall back to full payload when existing row is not parseable JSON.
          }
        }
      }
      db.prepare(
        "INSERT INTO settings (id, value) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET value = excluded.value",
      ).run(JSON.stringify(nextStored));
      return;
    }
    case "task.created":
    case "task.changed": {
      const t = event.payload.task;
      db.prepare(
        `INSERT INTO tasks (id, requester_thread_id, child_thread_id, title, task, context, project_id, target,
           context_mode, permission_mode, source, generation, status, summary, error, outer_task_id, outer_generation,
           started_at, work_ms, result_turn_id, ordinal, created_at, updated_at, completed_at, write_scope, scope_check,
           number, wave_id, wave_title, wave_started_at, worktree_id, resources, total_deliverables, deliverables_truncated, followup_model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET followup_model=excluded.followup_model,resources=excluded.resources,
           total_deliverables=excluded.total_deliverables,deliverables_truncated=excluded.deliverables_truncated,
           title = excluded.title, project_id = excluded.project_id,
           outer_task_id = excluded.outer_task_id, outer_generation = excluded.outer_generation,
           permission_mode = excluded.permission_mode, generation = excluded.generation, status = excluded.status,
           summary = excluded.summary, error = excluded.error, started_at = excluded.started_at,
           work_ms = excluded.work_ms, result_turn_id = excluded.result_turn_id, updated_at = excluded.updated_at,
           completed_at = excluded.completed_at, scope_check = excluded.scope_check`,
      ).run(
        t.id,
        t.requesterThreadId,
        t.childThreadId,
        t.title,
        t.task,
        t.context,
        t.projectId,
        JSON.stringify(t.target),
        t.contextMode,
        t.permissionMode,
        t.source,
        t.generation,
        t.status,
        t.summary,
        t.error,
        t.outerTaskId,
        t.outerGeneration,
        t.startedAt,
        t.workMs,
        t.resultTurnId,
        t.ordinal,
        t.createdAt,
        t.updatedAt,
        t.completedAt,
        t.writeScope === null ? null : JSON.stringify(t.writeScope),
        t.scopeCheck === null ? null : JSON.stringify(t.scopeCheck),
        t.number,
        t.waveId,
        t.waveTitle,
        t.waveStartedAt,
        t.workspaceId ?? null,
        t.resources ? JSON.stringify(t.resources) : null,
        t.totalDeliverables ?? null,
        t.deliverablesTruncated ? 1 : 0,
        t.followupModel ? JSON.stringify(t.followupModel) : null,
      );
      projectTaskGeneration(db, t);
      // The tree's last number moves on with each new task and never back: a deleted task's stays used.
      if (event.type === "task.created") {
        db.prepare(
          `INSERT INTO task_numbers (root_thread_id, last_number)
           SELECT root_thread_id, ? FROM threads WHERE id = ?
           ON CONFLICT (root_thread_id) DO UPDATE SET last_number = max(last_number, excluded.last_number)`,
        ).run(t.number, t.requesterThreadId);
      }
      return;
    }
    case "thread.modelSet":
      db.prepare("UPDATE threads SET model = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(event.payload.model),
        event.payload.updatedAt,
        event.payload.threadId,
      );
      return;
    case "thread.permissionModeSet":
      db.prepare("UPDATE threads SET permission_mode = ?, updated_at = ? WHERE id = ?").run(
        event.payload.permissionMode,
        event.payload.updatedAt,
        event.payload.threadId,
      );
      return;
    case "thread.nativeBound":
      if (event.payload.guestModel !== null) {
        db.prepare(
          `INSERT INTO guest_threads (thread_id, provider, model, native_thread_id, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (thread_id, provider, model) DO UPDATE SET native_thread_id = excluded.native_thread_id,
             updated_at = excluded.updated_at`,
        ).run(
          event.payload.threadId,
          event.payload.provider,
          event.payload.guestModel,
          event.payload.nativeThreadId,
          event.occurredAt,
        );
        return;
      }
      db.prepare(
        `INSERT INTO provider_threads (thread_id, provider, native_thread_id, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id, provider) DO UPDATE SET native_thread_id = excluded.native_thread_id,
           updated_at = excluded.updated_at`,
      ).run(event.payload.threadId, event.payload.provider, event.payload.nativeThreadId, event.occurredAt);
      return;
    case "queue.added": {
      const e = event.payload.entry;
      if (e.session?.kind !== "incoming") {
        releaseEditPins(db, e.threadId, [...e.resources, ...(e.inlineAssets ? e.inlineAssets.map((b) => b.ref) : [])]);
      }
      db.prepare(
        `INSERT INTO queue_entries
           (id, thread_id, text, resources, inline_assets, failed_assets, asset_binding_truncated, position, steering, preparing, prepare_id, paused_at, pause_reason, created_at, origin,
            task_id, generation, message_references, guest, expected_permission_mode, skill_mentions, ui_action, session_context, question_reply)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        e.id,
        e.threadId,
        e.text,
        JSON.stringify(e.resources),
        e.inlineAssets ? JSON.stringify(e.inlineAssets) : null,
        e.failedAssets ? JSON.stringify(e.failedAssets) : null,
        e.assetBindingTruncated ? 1 : 0,
        e.position,
        e.steering ? 1 : 0,
        e.preparing ? 1 : 0,
        e.pausedAt,
        e.pauseReason,
        e.createdAt,
        e.origin,
        e.taskId,
        e.generation,
        JSON.stringify(e.references),
        e.guest === null ? null : JSON.stringify(e.guest),
        e.expectedPermissionMode ?? null,
        e.skills === undefined ? null : JSON.stringify(e.skills),
        e.uiAction === undefined ? null : JSON.stringify(e.uiAction),
        e.session ? JSON.stringify(e.session) : null,
        e.questionReply === undefined ? null : JSON.stringify(e.questionReply),
      );
      return;
    }
    case "queue.edited":
      db.prepare("UPDATE queue_entries SET text = ?, preparing = 0, prepare_id = NULL WHERE id = ?").run(
        event.payload.text,
        event.payload.entryId,
      );
      if (event.payload.session) {
        db.prepare("UPDATE queue_entries SET session_context = ? WHERE id = ?").run(
          JSON.stringify(event.payload.session),
          event.payload.entryId,
        );
      }
      if (event.payload.references) {
        db.prepare("UPDATE queue_entries SET message_references = ? WHERE id = ?").run(
          JSON.stringify(event.payload.references),
          event.payload.entryId,
        );
      }
      if (event.payload.skills !== undefined) {
        db.prepare("UPDATE queue_entries SET skill_mentions = ? WHERE id = ?").run(
          JSON.stringify(event.payload.skills),
          event.payload.entryId,
        );
      }
      if (event.payload.inlineAssets !== undefined) {
        db.prepare("UPDATE queue_entries SET inline_assets = ? WHERE id = ?").run(
          event.payload.inlineAssets.length > 0 ? JSON.stringify(event.payload.inlineAssets) : null,
          event.payload.entryId,
        );
      }
      if (event.payload.failedAssets !== undefined) {
        db.prepare("UPDATE queue_entries SET failed_assets = ? WHERE id = ?").run(
          event.payload.failedAssets.length > 0 ? JSON.stringify(event.payload.failedAssets) : null,
          event.payload.entryId,
        );
      }
      if (event.payload.assetBindingTruncated !== undefined) {
        db.prepare("UPDATE queue_entries SET asset_binding_truncated = ? WHERE id = ?").run(
          event.payload.assetBindingTruncated ? 1 : 0,
          event.payload.entryId,
        );
      }
      return;
    case "queue.removed":
      pinForEdit(
        db,
        event.payload.threadId,
        db
          .prepare(`
            SELECT r.value ref FROM queue_entries q, json_each(q.resources) r
            WHERE q.id=?1 AND q.thread_id=?2 AND json_extract(q.session_context,'$.kind') IS NOT 'incoming'
            UNION ALL
            SELECT j.value->'$.ref' ref FROM queue_entries q,
              json_each(CASE WHEN json_type(q.inline_assets)='array' THEN q.inline_assets ELSE '[]' END) j
            WHERE q.id=?1 AND q.thread_id=?2 AND json_extract(q.session_context,'$.kind') IS NOT 'incoming'
          `)
          .all(event.payload.entryId, event.payload.threadId),
        event.occurredAt,
      );
      db.prepare("DELETE FROM queue_entries WHERE id = ?").run(event.payload.entryId);
      return;
    case "queue.steerRequested":
      db.prepare(
        "UPDATE queue_entries SET steering = 1, preparing = 0, prepare_id = NULL, paused_at = NULL, pause_reason = NULL WHERE id = ?",
      ).run(event.payload.entryId);
      return;
    case "queue.prepareRequested":
      db.prepare("UPDATE queue_entries SET preparing = 1, prepare_id = ? WHERE id = ? AND thread_id = ?").run(
        event.payload.prepareId,
        event.payload.entryId,
        event.payload.threadId,
      );
      return;
    case "queue.prepareCancelled":
      db.prepare("UPDATE queue_entries SET preparing = 0, prepare_id = NULL WHERE id = ? AND thread_id = ?").run(
        event.payload.entryId,
        event.payload.threadId,
      );
      return;
    case "queue.steerFailed":
      db.prepare("UPDATE queue_entries SET steering = 0, position = ? WHERE id = ?").run(
        event.payload.position,
        event.payload.entryId,
      );
      return;
    case "queue.paused":
      for (const id of event.payload.entryIds) {
        db.prepare(
          "UPDATE queue_entries SET paused_at = ?, pause_reason = ?, preparing = 0, prepare_id = NULL WHERE id = ?",
        ).run(event.payload.pausedAt, event.payload.reason, id);
      }
      return;
    case "queue.resumed":
      if (event.payload.confirmedPermissionMode !== undefined) {
        const stmt = db.prepare(
          "UPDATE queue_entries SET paused_at = NULL, pause_reason = NULL, expected_permission_mode = CASE WHEN expected_permission_mode IS NOT NULL THEN ? ELSE NULL END WHERE id = ?",
        );
        for (const id of event.payload.entryIds) {
          stmt.run(event.payload.confirmedPermissionMode, id);
        }
      } else {
        const stmt = db.prepare("UPDATE queue_entries SET paused_at = NULL, pause_reason = NULL WHERE id = ?");
        for (const id of event.payload.entryIds) {
          stmt.run(id);
        }
      }
      return;
    case "turn.requested": {
      const t = event.payload.turn;
      db.prepare(
        `INSERT INTO turns (workspace_id, workspace_version, id, thread_id, ordinal, status, requested_by, model, fresh_context, native_turn_id,
           interrupt_requested_at, error, usage, created_at, started_at, completed_at, checklist, task_id, generation,
           guest, expected_permission_mode, applied_effort, effort_source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        t.workspaceId,
        t.workspaceVersion,
        t.id,
        t.threadId,
        t.ordinal,
        t.status,
        t.requestedBy,
        JSON.stringify(t.model),
        t.freshContext ? 1 : 0,
        t.nativeTurnId,
        t.interruptRequestedAt,
        t.error,
        t.usage === null ? null : JSON.stringify(t.usage),
        t.createdAt,
        t.startedAt,
        t.completedAt,
        t.checklist === null ? null : JSON.stringify(t.checklist),
        t.taskId,
        t.generation,
        t.guest === null ? null : JSON.stringify(t.guest),
        t.expectedPermissionMode ?? null,
        t.appliedEffort ?? null,
        t.effortSource ?? null,
      );
      db.prepare("DELETE FROM queue_entries WHERE id = ?").run(event.payload.message.id);
      upsertItem(db, event.payload.message);
      markUserMessaged(db, event.payload.message);
      projectTurnRequestedEvidence(db, event.sequence, t);
      // The fresh start `/clear` waited for has come.
      if (t.freshContext) db.prepare("UPDATE threads SET context_clear_pending = 0 WHERE id = ?").run(t.threadId);
      return;
    }
    case "turn.started": {
      // Events from before conversations were recorded: the one bound to the turn's provider at that point.
      const hasEffortRecord = event.payload.effortSource !== undefined || event.payload.appliedEffort !== undefined;
      if (hasEffortRecord) {
        db.prepare(
          `UPDATE turns SET status = 'running', native_turn_id = ?, started_at = ?,
             conversation = coalesce(?, conversation, (SELECT p.native_thread_id FROM provider_threads p
               WHERE p.thread_id = turns.thread_id AND p.provider = json_extract(turns.model, '$.provider'))),
             applied_effort = ?, effort_source = ?
           WHERE id = ?`,
        ).run(
          event.payload.nativeTurnId,
          event.payload.startedAt,
          event.payload.conversation,
          event.payload.appliedEffort ?? null,
          event.payload.effortSource ?? null,
          event.payload.turnId,
        );
      } else {
        db.prepare(
          `UPDATE turns SET status = 'running', native_turn_id = ?, started_at = ?,
             conversation = coalesce(?, conversation, (SELECT p.native_thread_id FROM provider_threads p
               WHERE p.thread_id = turns.thread_id AND p.provider = json_extract(turns.model, '$.provider')))
           WHERE id = ?`,
        ).run(event.payload.nativeTurnId, event.payload.startedAt, event.payload.conversation, event.payload.turnId);
      }
      return;
    }
    case "turn.handoffDelivered":
      db.prepare("UPDATE turns SET handoff = ?, conversation = coalesce(conversation, ?) WHERE id = ?").run(
        event.payload.handoff === null ? null : JSON.stringify(event.payload.handoff),
        event.payload.conversation,
        event.payload.turnId,
      );
      return;
    case "turn.checklistUpdated":
      db.prepare("UPDATE turns SET checklist = ? WHERE id = ?").run(
        JSON.stringify(event.payload.checklist),
        event.payload.turnId,
      );
      return;
    case "turn.interruptRequested":
      db.prepare("UPDATE turns SET interrupt_requested_at = ? WHERE id = ?").run(
        event.payload.requestedAt,
        event.payload.turnId,
      );
      return;
    case "turn.steered":
      db.prepare("DELETE FROM queue_entries WHERE id = ?").run(event.payload.message.id);
      upsertItem(db, event.payload.message);
      markUserMessaged(db, event.payload.message);
      return;
    case "turn.completed":
      db.prepare(
        "UPDATE turns SET status = ?, error = ?, usage = ?, completed_at = ?, native_anchor = ? WHERE id = ?",
      ).run(
        event.payload.status,
        event.payload.error,
        event.payload.usage === null ? null : JSON.stringify(event.payload.usage),
        event.payload.completedAt,
        event.payload.nativeAnchor,
        event.payload.turnId,
      );
      projectTurnCompletedEvidence(db, event.sequence, event.payload.threadId, event.payload.turnId);
      return;
    case "item.recorded":
      upsertItem(db, event.payload.item);
      projectItemRecordedEvidence(db, event.sequence, event.payload);
      return;
    case "request.opened": {
      const r = event.payload.request;
      db.prepare(
        `INSERT INTO runtime_requests (id, thread_id, turn_id, ordinal, request, status, answer, created_at, closed_at, runtime_instance_id, pending_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET pending_version = excluded.pending_version`,
      ).run(
        r.id,
        r.threadId,
        r.turnId,
        r.ordinal,
        JSON.stringify(r.request),
        r.status,
        r.answer === null ? null : JSON.stringify(r.answer),
        r.createdAt,
        r.closedAt,
        r.runtimeInstanceId,
        r.pendingVersion,
      );
      return;
    }
    case "request.answered": {
      const existing = db.prepare("SELECT request FROM runtime_requests WHERE id = ?").get(event.payload.requestId) as
        | { request: string }
        | undefined;
      const isDelegation = existing
        ? (JSON.parse(existing.request) as { kind?: string }).kind === "delegation_approval"
        : false;
      db.prepare(
        "UPDATE runtime_requests SET status = 'answered', answer = ?, delivery_status = ?, closed_at = ? WHERE id = ?",
      ).run(
        JSON.stringify(event.payload.answer),
        isDelegation ? "delivered" : "pending",
        event.payload.answeredAt,
        event.payload.requestId,
      );
      return;
    }
    case "request.closed":
      db.prepare("UPDATE runtime_requests SET status = ?, closed_at = ? WHERE id = ?").run(
        event.payload.status,
        event.payload.closedAt,
        event.payload.requestId,
      );
      return;
    case "request.deliveryUpdated":
      db.prepare("UPDATE runtime_requests SET delivery_status = ? WHERE id = ?").run(
        event.payload.status,
        event.payload.requestId,
      );
      return;
    case "files.ownershipChanged":
      return;
    case "files.turnCaptured": {
      const { set: s, files } = event.payload;
      db.prepare(`INSERT INTO turn_change_sets
        (id, environment_id, workspace_id, workspace_version, checkout_id, turn_id, capture_version,
         before_ref, after_ref, before_tree, after_tree, scope_prefix, status, complete, failure_reason, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        s.id,
        s.environmentId,
        s.workspaceId,
        s.workspaceVersion,
        s.checkoutId,
        s.turnId,
        s.captureVersion,
        s.beforeRef,
        s.afterRef,
        s.beforeTree,
        s.afterTree,
        s.scopePrefix,
        s.status,
        Number(s.complete),
        s.failureReason,
        s.createdAt,
        s.updatedAt,
      );
      const insert = db.prepare(`INSERT INTO turn_file_changes
        (change_set_id,repo_path,old_repo_path,change_type,before_present,before_digest,before_mode,
         after_present,after_digest,after_mode,tool_evidence,runtime_evidence,peer_touched,attribution,attribution_reason)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const f of files)
        insert.run(
          s.id,
          f.repoPath,
          f.oldRepoPath,
          f.changeType,
          Number(f.beforePresent),
          f.beforeDigest,
          f.beforeMode,
          Number(f.afterPresent),
          f.afterDigest,
          f.afterMode,
          JSON.stringify(f.toolEvidence),
          JSON.stringify(f.runtimeEvidence),
          Number(f.peerTouched),
          f.attribution,
          f.attributionReason,
        );
      return;
    }
    case "files.touched": {
      const p = event.payload;
      // The latest change per conversation and file: an older record of another turn (an effect run late) leaves it.
      // Within one turn, its tool's record makes it `tool` whichever came first (the files compared after the turn,
      // or the tool's effect run late), so that it still tells the conversation's changes from others'.
      const touch = db.prepare(
        `INSERT INTO file_touches (thread_id, path, project_id, turn_id, source, touched_at, tool_at,file_key,physical_key)
         VALUES (?, ?, ?, ?, ?, ?, ?,?,?)
         ON CONFLICT (thread_id, path) DO UPDATE SET
           source = CASE WHEN file_touches.turn_id IS excluded.turn_id
                              AND 'tool' IN (file_touches.source, excluded.source) THEN 'tool'
                         ELSE excluded.source END,
           project_id = excluded.project_id, turn_id = excluded.turn_id, file_key=excluded.file_key, physical_key=excluded.physical_key,
           touched_at = max(file_touches.touched_at, excluded.touched_at),
           tool_at = CASE
             WHEN excluded.tool_at IS NULL THEN file_touches.tool_at
             WHEN file_touches.tool_at IS NULL THEN excluded.tool_at
             ELSE max(file_touches.tool_at, excluded.tool_at)
           END
         WHERE excluded.touched_at >= file_touches.touched_at OR excluded.turn_id IS file_touches.turn_id`,
      );
      const toolAt = p.source === "tool" ? p.touchedAt : null;
      for (const [index, path] of p.paths.entries()) {
        const identity = p.identities?.[index];
        touch.run(
          p.threadId,
          path,
          p.projectId,
          p.turnId,
          p.source,
          p.touchedAt,
          toolAt,
          identity?.fileKey ?? null,
          identity?.physicalKey ?? null,
        );
      }
      const conflict = db.prepare(
        `INSERT INTO file_conflicts (thread_id, other_thread_id, path, project_id, touched_at, other_touched_at,
           notified_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (thread_id, other_thread_id, path) DO UPDATE SET project_id = excluded.project_id,
           touched_at = excluded.touched_at, other_touched_at = excluded.other_touched_at,
           notified_at = excluded.notified_at`,
      );
      for (const c of p.conflicts) {
        conflict.run(c.threadId, c.otherThreadId, c.path, c.projectId, c.touchedAt, c.otherTouchedAt, c.notifiedAt);
      }
      projectFilesTouchedEvidence(db, event.sequence, p);
      return;
    }
    case "files.conflictsNotified": {
      const notified = db.prepare(
        "UPDATE file_conflicts SET notified_at = ? WHERE thread_id = ? AND other_thread_id = ? AND path = ?",
      );
      for (const c of event.payload.conflicts) {
        notified.run(event.payload.notifiedAt, event.payload.threadId, c.otherThreadId, c.path);
      }
      return;
    }
    case "stash.created": {
      const s = event.payload.stash;
      db.prepare(
        `INSERT OR REPLACE INTO composer_stashes
           (id, doc_json, text, resources, source_kind, source_thread_id, source_project_id, source_title,
            source_workspace_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        s.id,
        JSON.stringify(s.doc),
        s.text,
        JSON.stringify(s.resources),
        s.source.kind,
        s.source.threadId,
        s.source.projectId,
        s.source.title,
        s.source.workspaceKey ?? null,
        s.createdAt,
      );
      return;
    }
    case "stash.deleted": {
      if (event.payload.preserveResources !== false) {
        pinForStashGrace(
          db,
          db
            .prepare("SELECT r.value ref FROM composer_stashes s, json_each(s.resources) r WHERE s.id = ?")
            .all(event.payload.stashId),
          event.occurredAt,
        );
      }
      db.prepare("DELETE FROM composer_stashes WHERE id = ?").run(event.payload.stashId);
      return;
    }
    default:
      assertNever(event, "unknown event");
  }
}

/** A message the user wrote themselves (not a task, a follow-up or a wake-up): they have chatted in the thread. */
function markUserMessaged(db: Database, message: Item): void {
  if (message.kind !== "user_message" || message.origin !== "user") return;
  db.prepare("UPDATE threads SET user_messaged_at = coalesce(user_messaged_at, ?) WHERE id = ?").run(
    message.createdAt,
    message.threadId,
  );
}

function upsertItem(db: Database, item: Item): void {
  const { id, threadId, turnId, ordinal, createdAt, updatedAt, ...rawContent } = item;
  // Never persist transient wire-only `openUiSearch` payloads into SQLite `items.content`.
  const content =
    rawContent.kind === "assistant_message" && "openUiSearch" in rawContent
      ? (({ openUiSearch: _transient, ...persisted }) => persisted)(rawContent)
      : rawContent;
  if (item.kind === "user_message" && item.session?.kind !== "incoming") {
    releaseEditPins(db, threadId, [
      ...item.resources,
      ...(item.inlineAssets ? item.inlineAssets.map((b) => b.ref) : []),
    ]);
  }
  db.prepare(
    `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, content = excluded.content, updated_at = excluded.updated_at`,
  ).run(id, threadId, turnId, ordinal, content.kind, JSON.stringify(content), createdAt, updatedAt);
}

/**
 * A promoted side chat's copy of the owner's turn that ran when it opened (`thread.sidePromoted`): what the side chat
 * saw of it, as an interrupted turn no provider conversation has seen. Its messages within the side chat's anchor, and
 * the reply streamed by then as a reply of its own: the turn's recorded replies may have been filled in since, so
 * none of them is copied.
 */
function copyRunningTurn(
  db: Database,
  to: string,
  running: { turnId: string; throughOrdinal: number; openedAt: number; partial: string | null },
): void {
  const turn = db.prepare("SELECT * FROM turns WHERE id = ?").get(running.turnId) as
    | Record<string, unknown>
    | undefined;
  if (!turn) return;
  const copyId = (id: string) => forkedId(to, id);
  const turnId = copyId(running.turnId);
  // Intentionally leave `checklist` NULL: the running turn's checklist may have changed after the side chat opened.
  db.prepare(
    `INSERT INTO turns (workspace_id, workspace_version, id, thread_id, ordinal, status, requested_by, model, native_turn_id, interrupt_requested_at,
       error, usage, created_at, started_at, completed_at, fresh_context, undone_at, conversation, handoff, checklist,
       task_id, generation, guest, native_anchor, applied_effort, effort_source)
     VALUES (?, ?, ?, ?, ?, 'interrupted', ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, ?)`,
  ).run(
    turn.workspace_id as string,
    turn.workspace_version as number,
    turnId,
    to,
    turn.ordinal as number,
    turn.requested_by as string,
    turn.model as string,
    turn.created_at as number,
    turn.started_at as number | null,
    running.openedAt,
    turn.fresh_context as number,
    turn.guest as string | null,
    (turn.applied_effort as string | null) ?? null,
    (turn.effort_source as string | null) ?? null,
  );
  const insert = db.prepare(
    `INSERT INTO items (id, thread_id, turn_id, ordinal, kind, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const hasCopiedItem = db.prepare("SELECT 1 FROM items WHERE id = ? AND thread_id = ?");
  const messages = db
    .prepare(
      "SELECT * FROM items WHERE turn_id = ? AND ordinal <= ? AND kind IN ('user_message', 'artifact_delivery') ORDER BY ordinal",
    )
    .all(running.turnId, running.throughOrdinal) as Record<string, unknown>[];
  for (const i of messages) {
    insert.run(
      copyId(i.id as string),
      to,
      turnId,
      i.ordinal as number,
      i.kind as string,
      rewriteForkedItemContent(
        i.kind as string,
        i.content as string,
        copyId,
        (mappedSourceItemId) => hasCopiedItem.get(mappedSourceItemId, to) !== undefined,
      ),
      i.created_at as number,
      i.updated_at as number,
    );
  }
  const partial = running.partial ? toWellFormedText(running.partial).trim() : "";
  if (partial === "") return;
  const { last } = db
    .prepare(
      `SELECT max(coalesce((SELECT max(ordinal) FROM items WHERE thread_id = ?1), 0),
                  coalesce((SELECT max(ordinal) FROM runtime_requests WHERE thread_id = ?1), 0),
                  coalesce((SELECT ordinal_floor FROM threads WHERE id = ?1), 0)) AS last`,
    )
    .get(to) as { last: number };
  insert.run(
    copyId(`${running.turnId}:partial`),
    to,
    turnId,
    last + 1,
    "assistant_message",
    JSON.stringify({ kind: "assistant_message", text: partial, partialSnapshot: true }),
    running.openedAt,
    running.openedAt,
  );
}

/**
 * Rewrites copied `user_message` `uiAction.sourceItemId` via `copyId` so forked conversations preserve
 * submitted-action locking against their forked assistant message ids. When `sourceItemExists` is supplied
 * (e.g. `copyRunningTurn`), strips `uiAction` if the mapped source assistant item was not copied into the target
 * thread (such as a running-turn card merged into a `:partial` snapshot), preventing dangling references.
 */
function rewriteForkedItemContent(
  kind: string,
  rawContent: string,
  copyId: (id: string) => string,
  sourceItemExists?: (mappedSourceItemId: string) => boolean,
): string {
  if (kind !== "user_message") return rawContent;
  const parsed = JSON.parse(rawContent) as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  const rewriteRef = (field: "uiAction" | "questionReply") => {
    const current = (next ?? parsed)[field];
    if (
      !current ||
      typeof current !== "object" ||
      Array.isArray(current) ||
      typeof (current as { sourceItemId?: unknown }).sourceItemId !== "string"
    ) {
      return;
    }
    const ref = current as Record<string, unknown> & { sourceItemId: string };
    const mappedSourceItemId = copyId(ref.sourceItemId);
    const base = next ?? { ...parsed };
    if (sourceItemExists && !sourceItemExists(mappedSourceItemId)) {
      delete base[field];
    } else {
      base[field] = { ...ref, sourceItemId: mappedSourceItemId };
    }
    next = base;
  };
  rewriteRef("uiAction");
  rewriteRef("questionReply");
  return next === null ? rawContent : JSON.stringify(next);
}

/**
 * The id of a forked thread's copy of a source row (a turn, item or request): made from the new thread's id and the
 * original's, so replaying the event gives the same ids (`thread.forked`).
 */
export function forkedId(threadId: string, id: string): string {
  return createHash("sha256").update(`${threadId}\0${id}`).digest("hex").slice(0, 32);
}

/**
 * A thread's provider conversations after a cut (`NativeCut`): each one bound to its copy, its turns now counted as
 * seen by the copy, with the copy's anchors; or let go. Turns the thread no longer has are already gone.
 */
function applyCuts(db: Database, threadId: string, cuts: readonly NativeCut[], at: number): void {
  for (const cut of cuts) {
    if (cut.guestModel === null) {
      if (cut.to === null) {
        db.prepare("DELETE FROM provider_threads WHERE thread_id = ? AND provider = ?").run(threadId, cut.provider);
      } else {
        db.prepare(
          `INSERT INTO provider_threads (thread_id, provider, native_thread_id, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (thread_id, provider) DO UPDATE SET native_thread_id = excluded.native_thread_id,
             updated_at = excluded.updated_at`,
        ).run(threadId, cut.provider, cut.to, at);
      }
    } else if (cut.to === null) {
      db.prepare("DELETE FROM guest_threads WHERE thread_id = ? AND provider = ? AND model = ?").run(
        threadId,
        cut.provider,
        cut.guestModel,
      );
    } else {
      db.prepare(
        `INSERT INTO guest_threads (thread_id, provider, model, native_thread_id, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (thread_id, provider, model) DO UPDATE SET native_thread_id = excluded.native_thread_id,
           updated_at = excluded.updated_at`,
      ).run(threadId, cut.provider, cut.guestModel, cut.to, at);
    }
    if (cut.to === null) continue;
    db.prepare("UPDATE turns SET conversation = ? WHERE thread_id = ? AND conversation = ?").run(
      cut.to,
      threadId,
      cut.from,
    );
    for (const a of cut.anchors) {
      db.prepare("UPDATE turns SET native_anchor = ? WHERE id = ? AND thread_id = ?").run(a.anchor, a.turnId, threadId);
    }
  }
}

function insertThread(db: Database, t: Thread): void {
  db.prepare(
    `INSERT INTO threads (workspace_id, id, project_id, title, parent_thread_id, root_thread_id, depth, origin, model,
       permission_mode, pinned_at, archived_at, archived_with, user_messaged_at, promoted_at,
       parent_summary_through, parent_summary_after, group_id, promoted_from_side_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    t.workspaceId,
    t.id,
    t.projectId,
    t.title,
    t.parentThreadId,
    t.rootThreadId,
    t.depth,
    t.origin,
    JSON.stringify(t.model),
    t.permissionMode,
    t.pinnedAt,
    t.archivedAt,
    t.archivedWith,
    t.userMessagedAt,
    t.promotedAt,
    t.parentSummaryThrough,
    t.parentSummaryAfter,
    t.groupId,
    t.promotedFromSideId ?? null,
    t.createdAt,
    t.updatedAt,
  );
}
