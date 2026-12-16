import { ACTIVE_TASK_STATUSES, type OrchestrationEvent, type Task, type Thread } from "@suco/protocol";
import { type Database, transaction } from "../storage/db.ts";
import type { ReadModel } from "./readModel.ts";
import type { EffectDraft } from "./types.ts";

export const CODEX_ARCHIVE = "codex.archive";
const DELEGATION_DELAY_MS = 30_000;
const REARCHIVE_INITIAL_DELAY_MS = 30_000;
export type ArchiveIntent =
  | { threadId: string; nativeThreadId: string; reason: "detached" | "archived" | "restore" }
  | { threadId: string; nativeThreadId: string; reason: "delegation"; taskId: string; generation: number }
  | {
      nativeThreadId: string;
      reason: "rearchive";
      hadOwnership: boolean;
      afterSequence: number;
      fingerprint?: string | null;
    };

export interface RearchiveHandle {
  effectId: number;
  hadOwnership: boolean;
  afterSequence: number;
  fingerprint: string | null;
}
interface Snapshot {
  bindings: Map<string, string[]>;
  previousTask?: Task;
  thread?: Thread;
}

const automatic = (thread?: Thread) =>
  thread?.origin === "delegation" &&
  thread.promotedAt === null &&
  thread.userMessagedAt === null &&
  thread.archivedAt === null;

/** Read before projection. This context is private to the Host, never part of the event. */
export function archiveSnapshot(read: ReadModel, event: OrchestrationEvent): Snapshot | undefined {
  const bindings = new Map<string, string[]>();
  const collect = (id: string) =>
    bindings.set(id, [
      ...new Set(
        read
          .conversations(id)
          .filter((c) => c.provider === "codex")
          .map((c) => c.nativeThreadId),
      ),
    ]);
  switch (event.type) {
    case "thread.archived":
    case "thread.unarchived":
    case "thread.contextCleared":
    case "thread.deleted":
    case "thread.promotedSet":
      collect(event.payload.threadId);
      return { bindings };
    case "thread.nativeBound": {
      const { threadId, guestModel, provider } = event.payload;
      if (provider !== "codex") return;
      const old = read.nativeThreadId(threadId, provider, guestModel);
      bindings.set(threadId, old ? [old] : []);
      return { bindings, thread: read.thread(threadId) };
    }
    case "thread.rolledBack":
      const { threadId, conversations, promoted } = event.payload;
      bindings.set(
        threadId,
        conversations
          .filter(
            (c) =>
              c.provider === "codex" &&
              c.from !== c.to &&
              read.nativeThreadId(threadId, "codex", c.guestModel) === c.from,
          )
          .map((c) => c.from),
      );
      for (const id of promoted) collect(id);
      return { bindings };
    case "task.changed": {
      const task = event.payload.task;
      const thread = read.thread(task.childThreadId);
      if (!automatic(thread)) return;
      collect(task.childThreadId);
      return { bindings, thread, previousTask: read.task(task.id) };
    }
    case "turn.requested": {
      const { turn, message } = event.payload;
      if (message.kind !== "user_message" || message.origin !== "user" || !automatic(read.thread(turn.threadId)))
        return;
      collect(turn.threadId);
      return { bindings };
    }
    default:
      return;
  }
}

export function archiveReactor(
  event: OrchestrationEvent,
  snapshot?: Snapshot,
): (EffectDraft & { payload: ArchiveIntent })[] {
  if (!snapshot) return [];
  const intents: ArchiveIntent[] = [];
  const all = (threadId: string, reason: "archived" | "restore" | "detached") => {
    for (const nativeThreadId of snapshot.bindings.get(threadId) ?? [])
      intents.push({ threadId, nativeThreadId, reason });
  };
  switch (event.type) {
    case "thread.deleted":
    case "thread.contextCleared":
      all(event.payload.threadId, "detached");
      break;
    case "thread.archived":
      all(event.payload.threadId, "archived");
      break;
    case "thread.unarchived":
      all(event.payload.threadId, "restore");
      break;
    case "thread.promotedSet":
      if (event.payload.promotedAt !== null) all(event.payload.threadId, "restore");
      break;
    case "turn.requested":
      all(event.payload.turn.threadId, "restore");
      break;
    case "thread.nativeBound": {
      const { threadId, nativeThreadId } = event.payload;
      if (snapshot.bindings.get(threadId)?.includes(nativeThreadId)) break;
      all(threadId, "detached");
      // A turn can finish opening after its owner was archived.
      if (snapshot.thread?.archivedAt != null) intents.push({ threadId, nativeThreadId, reason: "archived" });
      break;
    }
    case "thread.rolledBack":
      all(event.payload.threadId, "detached");
      for (const id of event.payload.promoted) all(id, "restore");
      break;
    case "task.changed": {
      const { id: taskId, childThreadId: threadId, generation, status } = event.payload.task;
      const previous = snapshot.previousTask;
      if (!previous || (previous.generation === generation && !ACTIVE_TASK_STATUSES.includes(previous.status))) break;
      if (ACTIVE_TASK_STATUSES.includes(status)) {
        if (previous.generation !== generation) all(threadId, "restore");
      } else {
        for (const nativeThreadId of snapshot.bindings.get(threadId) ?? [])
          intents.push({ threadId, nativeThreadId, reason: "delegation", taskId, generation });
      }
      break;
    }
  }
  return intents.map((payload) => ({
    kind: CODEX_ARCHIVE,
    payload,
    availableAt: event.occurredAt + (payload.reason === "delegation" ? DELEGATION_DELAY_MS : 0),
  }));
}

/** Durable ownership of native archives, separate from Suco thread visibility. */
export class CodexArchives {
  readonly #db: Database;
  readonly #read: ReadModel;
  readonly #now: () => number;
  #onWake?: () => void;

  constructor(db: Database, read: ReadModel, now: () => number = Date.now) {
    this.#db = db;
    this.#read = read;
    this.#now = now;
  }

  setOnWake(listener: () => void): void {
    this.#onWake = listener;
  }

  owns(id: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM codex_archives WHERE native_thread_id=?").get(id);
  }
  release(id: string): void {
    this.#db.prepare("DELETE FROM codex_archives WHERE native_thread_id=?").run(id);
  }
  /** Write ahead of the RPC. If killed, reconciliation first checks Codex's actual state. */
  claim(id: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO codex_archives(native_thread_id) VALUES (?)").run(id);
  }

  /**
   * Persists a durable rearchive compensation intent in SQLite BEFORE temporarily unarchiving a Codex thread
   * for `thread/fork`, capturing its original ownership and event sequence watermark.
   * Initial `available_at` is delayed so the background EffectWorker does not race inline compensation while
   * `forkPreservingArchive` is still running (`host.recover` resets `available_at` immediately after a crash,
   * and `recordRearchiveError` reschedules and wakes the worker if inline compensation fails transiently).
   */
  beginRearchive(nativeThreadId: string, fingerprint: string | null = null): RearchiveHandle {
    return transaction(this.#db, () => {
      const hadOwnership = this.owns(nativeThreadId);
      const seqRow = this.#db.prepare("SELECT COALESCE(MAX(sequence), 0) AS seq FROM events").get() as {
        seq: number;
      };
      const afterSequence = Number(seqRow.seq);
      const now = this.#now();
      const payload: Extract<ArchiveIntent, { reason: "rearchive" }> = {
        nativeThreadId,
        reason: "rearchive",
        hadOwnership,
        afterSequence,
        ...(fingerprint !== null ? { fingerprint } : {}),
      };
      const info = this.#db
        .prepare(
          `INSERT INTO outbox (kind, payload, source_sequence, status, available_at, created_at, updated_at)
           VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(CODEX_ARCHIVE, JSON.stringify(payload), afterSequence, now + REARCHIVE_INITIAL_DELAY_MS, now, now);
      return { effectId: Number(info.lastInsertRowid), hadOwnership, afterSequence, fingerprint };
    });
  }

  updateRearchiveFingerprint(effectId: number, fingerprint: string): void {
    const now = this.#now();
    this.#db
      .prepare(
        `UPDATE outbox SET payload = json_set(payload, '$.fingerprint', ?), updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(fingerprint, now, effectId);
  }

  completeRearchive(effectId: number): void {
    const now = this.#now();
    this.#db
      .prepare(
        "UPDATE outbox SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(now, effectId);
  }

  recordRearchiveError(effectId: number, error: string, delayMs = 0): void {
    const now = this.#now();
    this.#db
      .prepare(
        `UPDATE outbox SET last_error = ?, available_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(error, now + delayMs, now, effectId);
    this.#onWake?.();
  }

  failRearchive(effectId: number, error: string): void {
    const now = this.#now();
    this.#db
      .prepare(
        `UPDATE outbox SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(error, now, effectId);
  }

  /** Called in the projection transaction. A newer intent permanently supersedes an old timer. */
  supersede(intent: ArchiveIntent): void {
    if (intent.reason === "rearchive") return;
    this.#db
      .prepare(`DELETE FROM outbox WHERE kind=? AND status='pending'
       AND COALESCE(json_extract(payload,'$.reason'),'') != 'rearchive'
       AND json_extract(payload,'$.nativeThreadId')=? AND json_extract(payload,'$.threadId')=?`)
      .run(CODEX_ARCHIVE, intent.nativeThreadId, intent.threadId);
  }

  owners(id: string): string[] {
    return this.#db
      .prepare(`SELECT thread_id FROM provider_threads WHERE provider='codex' AND native_thread_id=?1
      UNION SELECT thread_id FROM guest_threads WHERE provider='codex' AND native_thread_id=?1`)
      .all(id)
      .map((r) => String(r.thread_id));
  }

  checkRearchive(
    handle: Pick<RearchiveHandle, "effectId" | "hadOwnership" | "afterSequence">,
    nativeThreadId: string,
    hasActiveSession?: (nativeThreadId: string) => boolean,
  ): "ready" | "busy" | "obsolete" {
    if (!this.#db.prepare("SELECT 1 FROM outbox WHERE id=? AND status='pending'").get(handle.effectId))
      return "obsolete";
    const read = this.#read;
    const owners = this.owners(nativeThreadId);
    const ownerSet = new Set(owners);
    const rows = this.#db
      .prepare(
        `SELECT type, payload FROM events
         WHERE sequence > ? AND type IN ('thread.unarchived', 'thread.archived', 'thread.promotedSet', 'turn.requested', 'turn.started', 'turn.handoffDelivered', 'task.changed')
         ORDER BY sequence ASC`,
      )
      .all(handle.afterSequence) as { type: string; payload: string }[];

    if (handle.hadOwnership) {
      // Never call `this.release(nativeThreadId)` here: ownership must stay claimed until `restoreOwned`
      // confirms Codex actually unarchived the thread (R1-1).
      for (const owner of owners) {
        const t = read.thread(owner);
        if (t && t.archivedAt === null && !automatic(t)) return "obsolete";
      }
      for (const row of rows) {
        const p = JSON.parse(row.payload) as Record<string, unknown>;
        if (row.type === "thread.unarchived" && typeof p.threadId === "string" && ownerSet.has(p.threadId)) {
          return "obsolete";
        }
        if (
          row.type === "thread.promotedSet" &&
          typeof p.threadId === "string" &&
          ownerSet.has(p.threadId) &&
          p.promotedAt != null
        ) {
          return "obsolete";
        }
        if (row.type === "turn.requested") {
          const turn = p.turn as { threadId?: string } | undefined;
          if (turn?.threadId && ownerSet.has(turn.threadId)) return "obsolete";
        }
        if (row.type === "task.changed") {
          const task = p.task as { childThreadId?: string; status?: string } | undefined;
          if (
            task?.childThreadId &&
            ownerSet.has(task.childThreadId) &&
            ACTIVE_TASK_STATUSES.includes(task.status as Task["status"])
          ) {
            return "obsolete";
          }
        }
      }
    } else {
      // Manual Codex archive (hadOwnership === false): never cancel on Suco `thread.unarchived` or on turns
      // belonging to another provider / different Codex binding (R1-2).
      if (hasActiveSession?.(nativeThreadId)) return "obsolete";
      let pendingForNative = false;
      for (const row of rows) {
        const p = JSON.parse(row.payload) as Record<string, unknown>;
        if (row.type === "turn.started" && p.conversation === nativeThreadId) return "obsolete";
        if (row.type === "turn.handoffDelivered" && p.conversation === nativeThreadId) return "obsolete";
        if (row.type === "turn.requested") {
          const turn = p.turn as
            | {
                id?: string;
                threadId?: string;
                model?: { provider?: string; model?: string };
                guest?: { model?: { provider?: string; model?: string } } | null;
              }
            | undefined;
          if (turn?.id && turn.threadId && ownerSet.has(turn.threadId)) {
            const conv = read.turnConversation(turn.id);
            if (conv === nativeThreadId) return "obsolete";
            if (conv === null) {
              const current = read.turn(turn.id);
              if (current && (current.status === "pending" || current.status === "running")) {
                if (current.model.provider === "codex") {
                  const bound = read.nativeThreadId(current.threadId, "codex", current.guest?.model.model ?? null);
                  if (bound === nativeThreadId || bound === undefined) pendingForNative = true;
                }
              }
            }
          }
        }
      }
      if (pendingForNative) return "busy";
    }

    for (const id of owners) {
      if (this.#isThreadBusy(id)) return "busy";
    }
    return "ready";
  }

  #isThreadBusy(id: string): boolean {
    const read = this.#read;
    const task = read.taskOfChild(id);
    return Boolean(
      read.activeTurn(id) ||
      read.pendingRequests(id).length ||
      read.hasPendingDeliveryForThread(id) ||
      read.queue(id).some((e) => e.pausedAt === null) ||
      (task && ACTIVE_TASK_STATUSES.includes(task.status)) ||
      read.tasksRequestedBy(id).some((t) => ACTIVE_TASK_STATUSES.includes(t.status)),
    );
  }

  check(
    effectId: number,
    intent: ArchiveIntent,
    options?: { hasActiveSession?: (nativeThreadId: string) => boolean },
  ): "ready" | "busy" | "obsolete" {
    if (intent.reason === "rearchive") {
      return this.checkRearchive(
        { effectId, hadOwnership: intent.hadOwnership, afterSequence: intent.afterSequence },
        intent.nativeThreadId,
        options?.hasActiveSession,
      );
    }
    if (!this.#db.prepare("SELECT 1 FROM outbox WHERE id=? AND status='pending'").get(effectId)) return "obsolete";
    const { nativeThreadId, threadId, reason } = intent;
    const read = this.#read;
    const owners = this.owners(nativeThreadId);
    const thread = read.thread(threadId);
    if (reason === "restore")
      return owners.includes(threadId) && thread?.archivedAt === null && this.owns(nativeThreadId)
        ? "ready"
        : "obsolete";
    if (reason === "archived" && (!owners.includes(threadId) || thread?.archivedAt == null)) return "obsolete";
    if (reason === "delegation") {
      const task = read.task(intent.taskId);
      if (
        !owners.includes(threadId) ||
        !automatic(thread) ||
        !task ||
        task.childThreadId !== threadId ||
        task.generation !== intent.generation ||
        ACTIVE_TASK_STATUSES.includes(task.status)
      )
        return "obsolete";
    }
    for (const owner of owners) {
      if (owner === threadId && reason === "delegation") continue;
      if (read.thread(owner)?.archivedAt == null) return "obsolete";
    }
    for (const id of new Set([threadId, ...owners])) {
      if (this.#isThreadBusy(id)) return "busy";
    }
    return "ready";
  }

  forgetDetached(id: string): void {
    if (!this.owners(id).length) this.release(id);
  }
}
