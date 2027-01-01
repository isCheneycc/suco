import { randomUUID } from "node:crypto";
import {
  type ArtifactRole,
  cutText,
  normalizePersistedSkillMentions,
  OrchestrationEvent,
  TASK_WAVE_TITLE_MAX_LENGTH,
} from "@suco/protocol";
import { legacyWorkspaceId, localId } from "../workspaces/binding.ts";
import type { Database } from "../storage/db.ts";
import { legacyTaskWorkMsAt } from "../storage/taskWorkMs.ts";
import type { EventDraft } from "./types.ts";

/** Explicit logical replay floor persisted in `host_meta` (decoupled from physical prefix deletion). */
export const EVENTS_REPLAY_FLOOR_META_KEY = "events_replay_floor";

const NON_NEGATIVE_INT_PATTERN = /^(0|[1-9]\d*)$/;

function parseReplayFloor(raw: string | null): number | "corrupt" {
  if (raw === null) return 0;
  if (!NON_NEGATIVE_INT_PATTERN.test(raw)) return "corrupt";
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : "corrupt";
}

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
  commandId: string | null,
  numbering: TaskNumbering,
  workMsAt: (taskId: string, sequence: number) => number,
  artifactRole: (
    artifact: Record<string, unknown>,
    revision: Record<string, unknown> | undefined,
    commandId: string | null,
  ) => ArtifactRole,
): unknown {
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (type === "artifact.published" && obj.artifact && typeof obj.artifact === "object") {
      const artifact = obj.artifact as Record<string, unknown>;
      if (!("role" in artifact) || artifact.role === undefined) {
        const revision =
          obj.revision && typeof obj.revision === "object" ? (obj.revision as Record<string, unknown>) : undefined;
        return { ...obj, artifact: { ...artifact, role: artifactRole(artifact, revision, commandId) } };
      }
    }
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

  /**
   * Precomputes `artifact.role` for any pre-v54 `artifact.published` rows in a batch (`readAfter`),
   * reading migrated `artifacts.role` first and resolving any missing image artifacts in a single
   * event-log pass rather than scanning `events` once per image.
   */
  #prepareLegacyRoles(rows: readonly EventRow[], payloads: readonly unknown[]): Map<string, ArtifactRole> | undefined {
    let roles: Map<string, ArtifactRole> | undefined;
    let missingIds: Set<string> | undefined;
    let fallbackRoots:
      | Map<string, { revId: string | null; authorKind: string | null; commandId: string | null }>
      | undefined;
    let readArtifactRole: ReturnType<Database["prepare"]> | undefined;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.type !== "artifact.published") continue;
      const payload = payloads[i];
      if (!payload || typeof payload !== "object") continue;
      const obj = payload as { artifact?: unknown; revision?: unknown };
      if (!obj.artifact || typeof obj.artifact !== "object") continue;
      const artifact = obj.artifact as Record<string, unknown>;
      if ("role" in artifact && artifact.role !== undefined) continue;
      const artifactId = typeof artifact.id === "string" ? artifact.id : null;
      if (!artifactId) continue;
      if (roles?.has(artifactId) || missingIds?.has(artifactId)) continue;

      roles ??= new Map();
      readArtifactRole ??= this.#db.prepare("SELECT role FROM artifacts WHERE id = ?");
      const existing = readArtifactRole.get(artifactId) as { role: ArtifactRole } | undefined;
      if (existing) {
        roles.set(artifactId, existing.role);
        continue;
      }
      if (artifact.kind !== "image") {
        roles.set(artifactId, "deliverable");
        continue;
      }

      missingIds ??= new Set();
      fallbackRoots ??= new Map();
      missingIds.add(artifactId);
      const revision =
        obj.revision && typeof obj.revision === "object" ? (obj.revision as Record<string, unknown>) : undefined;
      fallbackRoots.set(artifactId, {
        revId: typeof revision?.id === "string" ? revision.id : null,
        authorKind: typeof revision?.authorKind === "string" ? revision.authorKind : null,
        commandId: row.command_id,
      });
    }

    if (missingIds && missingIds.size > 0 && roles && fallbackRoots) {
      for (const [id, role] of this.#resolveLegacyImageRoles(missingIds, fallbackRoots)) {
        roles.set(id, role);
      }
    }
    return roles;
  }

  /**
   * Batch-recovers `artifact.role` for pre-v54 `artifact.published` image events absent from `artifacts`.
   * Prefers the final `item.recorded` event in the append-only log over any mid-replay `items` row,
   * falling back to `items` only for rows without `item.recorded` history (e.g. forked copies or pruned logs),
   * matching migration 54's exact classification rules.
   */
  #resolveLegacyImageRoles(
    missingIds: ReadonlySet<string>,
    fallbackRoots: ReadonlyMap<string, { revId: string | null; authorKind: string | null; commandId: string | null }>,
  ): Map<string, ArtifactRole> {
    const resolved = new Map<string, ArtifactRole>();
    if (missingIds.size === 0) return resolved;

    const explicitChildIds = new Set<string>();
    const roots = new Map<string, { revId: string | null; authorKind: string | null; commandId: string | null }>();

    // 1. Single scan of `artifact.published` events for explicit non-system child revisions and root metadata.
    const publishRows = this.#db
      .prepare(
        `SELECT
           json_extract(payload, '$.artifact.id') AS artifactId,
           json_extract(payload, '$.revision.id') AS revisionId,
           json_extract(payload, '$.revision.parentRevisionId') AS parentRevisionId,
           json_extract(payload, '$.revision.authorKind') AS authorKind,
           command_id AS commandId
         FROM events
         WHERE type = 'artifact.published'
         ORDER BY sequence ASC`,
      )
      .all() as {
      artifactId: string | null;
      revisionId: string | null;
      parentRevisionId: string | null;
      authorKind: string | null;
      commandId: string | null;
    }[];

    for (const row of publishRows) {
      if (!row.artifactId || !missingIds.has(row.artifactId)) continue;
      if (row.parentRevisionId !== null && row.authorKind !== "system") {
        explicitChildIds.add(row.artifactId);
      }
      if (row.parentRevisionId === null && !roots.has(row.artifactId)) {
        roots.set(row.artifactId, {
          revId: row.revisionId,
          authorKind: row.authorKind,
          commandId: row.commandId,
        });
      }
    }

    const pending: {
      artifactId: string;
      rootRevId: string;
      rootAuthorKind: string | null;
      rootCommandId: string | null;
    }[] = [];

    for (const artifactId of missingIds) {
      if (explicitChildIds.has(artifactId)) {
        resolved.set(artifactId, "deliverable");
        continue;
      }
      const root = roots.get(artifactId) ?? fallbackRoots.get(artifactId);
      if (!root?.revId) {
        resolved.set(artifactId, "deliverable");
        continue;
      }
      pending.push({
        artifactId,
        rootRevId: root.revId,
        rootAuthorKind: root.authorKind,
        rootCommandId: root.commandId,
      });
    }

    if (pending.length === 0) return resolved;

    const neededRevs = new Set(pending.map((p) => p.rootRevId));
    const completedImageGenRevs = new Set<string>();
    const nonGenToolCaptureRevs = new Set<string>();

    // 2. Collect candidate tool items referencing any needed revision from `items` and `events`,
    //    then resolve each candidate's authoritative final `item.recorded` in `events` (avoiding both
    //    per-image full-table scans and quadratic CTE joins, and ignoring mid-replay `items` state).
    const liveCandidates = (
      this.#db
        .prepare(
          `SELECT i.id AS itemId, json_extract(j.value, '$.revisionId') AS revisionId,
             CASE WHEN json_extract(i.content, '$.status') = 'completed'
               AND json_extract(i.content, '$.tool.kind') = 'other'
               AND json_extract(i.content, '$.tool.name') = 'image_generation'
               AND json_extract(i.content, '$.tool.category') = 'image' THEN 1 ELSE 0 END AS isGen
           FROM items i,
             json_each(CASE WHEN json_type(i.content, '$.resources') = 'array' THEN json_extract(i.content, '$.resources') ELSE '[]' END) j
           WHERE i.kind = 'tool_call'
             AND instr(i.content, 'artifact_revision') > 0
             AND json_extract(j.value, '$.kind') = 'artifact_revision'`,
        )
        .all() as { itemId: string; revisionId: string | null; isGen: number }[]
    ).filter((row): row is { itemId: string; revisionId: string; isGen: number } =>
      Boolean(row.revisionId && neededRevs.has(row.revisionId)),
    );

    const eventCandidateRows = this.#db
      .prepare(
        `SELECT DISTINCT json_extract(e.payload, '$.item.id') AS itemId,
           json_extract(j.value, '$.revisionId') AS revisionId
         FROM events e,
           json_each(CASE WHEN json_type(e.payload, '$.item.resources') = 'array' THEN json_extract(e.payload, '$.item.resources') ELSE '[]' END) j
         WHERE e.type = 'item.recorded'
           AND instr(e.payload, 'artifact_revision') > 0
           AND json_extract(e.payload, '$.item.kind') = 'tool_call'
           AND json_extract(j.value, '$.kind') = 'artifact_revision'`,
      )
      .all() as { itemId: string | null; revisionId: string | null }[];

    const candidateItemIds = new Set<string>();
    for (const row of liveCandidates) candidateItemIds.add(row.itemId);
    for (const row of eventCandidateRows) {
      if (row.itemId && row.revisionId && neededRevs.has(row.revisionId)) {
        candidateItemIds.add(row.itemId);
      }
    }

    const recordedItemIds = new Set<string>();
    const idsList = [...candidateItemIds];
    const CHUNK = 400;
    for (let offset = 0; offset < idsList.length; offset += CHUNK) {
      const chunk = idsList.slice(offset, offset + CHUNK);
      const placeholders = chunk.map(() => "?").join(",");
      const latestRows = this.#db
        .prepare(
          `WITH latest AS (
             SELECT json_extract(payload, '$.item.id') AS itemId, max(sequence) AS seq
             FROM events
             WHERE type = 'item.recorded'
               AND json_extract(payload, '$.item.id') IN (${placeholders})
             GROUP BY json_extract(payload, '$.item.id')
           )
           SELECT l.itemId AS itemId, e.payload AS payload
           FROM latest l
           JOIN events e ON e.sequence = l.seq`,
        )
        .all(...chunk) as { itemId: string; payload: string }[];

      for (const row of latestRows) {
        recordedItemIds.add(row.itemId);
        const parsed = JSON.parse(row.payload) as { item?: Record<string, unknown> };
        const item = parsed.item;
        if (!item || item.kind !== "tool_call") continue;
        const refs = Array.isArray(item.resources) ? item.resources : [];
        const tool = item.tool as { kind?: unknown; name?: unknown; category?: unknown } | undefined;
        const isCompletedImageGen =
          item.status === "completed" &&
          tool?.kind === "other" &&
          tool?.name === "image_generation" &&
          tool?.category === "image";
        for (const ref of refs) {
          if (!ref || typeof ref !== "object") continue;
          const r = ref as { kind?: unknown; revisionId?: unknown };
          if (r.kind !== "artifact_revision" || typeof r.revisionId !== "string" || !neededRevs.has(r.revisionId)) {
            continue;
          }
          if (isCompletedImageGen) completedImageGenRevs.add(r.revisionId);
          else nonGenToolCaptureRevs.add(r.revisionId);
        }
      }
    }

    // Fall back to `items` only for rows with no `item.recorded` history (e.g. forked copies or pruned logs).
    for (const row of liveCandidates) {
      if (recordedItemIds.has(row.itemId)) continue;
      if (row.isGen === 1) completedImageGenRevs.add(row.revisionId);
      else nonGenToolCaptureRevs.add(row.revisionId);
    }

    for (const { artifactId, rootRevId, rootAuthorKind, rootCommandId } of pending) {
      if (completedImageGenRevs.has(rootRevId)) {
        resolved.set(artifactId, "deliverable");
      } else if (
        rootAuthorKind === "system" ||
        rootCommandId?.startsWith("suco:image:") ||
        nonGenToolCaptureRevs.has(rootRevId)
      ) {
        resolved.set(artifactId, "capture");
      } else {
        resolved.set(artifactId, "deliverable");
      }
    }

    return resolved;
  }

  #artifactRoleSingle = (
    artifact: Record<string, unknown>,
    revision: Record<string, unknown> | undefined,
    commandId: string | null,
  ): ArtifactRole => {
    const artifactId = typeof artifact.id === "string" ? artifact.id : null;
    if (!artifactId) return "deliverable";
    const existing = this.#db.prepare("SELECT role FROM artifacts WHERE id = ?").get(artifactId) as
      | { role: ArtifactRole }
      | undefined;
    if (existing) return existing.role;
    if (artifact.kind !== "image") return "deliverable";
    return (
      this.#resolveLegacyImageRoles(
        new Set([artifactId]),
        new Map([
          [
            artifactId,
            {
              revId: typeof revision?.id === "string" ? revision.id : null,
              authorKind: typeof revision?.authorKind === "string" ? revision.authorKind : null,
              commandId,
            },
          ],
        ]),
      ).get(artifactId) ?? "deliverable"
    );
  };

  #toEvent(r: EventRow, parsedPayload?: unknown, legacyRoles?: ReadonlyMap<string, ArtifactRole>): OrchestrationEvent {
    const payload = parsedPayload ?? JSON.parse(r.payload);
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
    const resolveArtifactRole = legacyRoles
      ? (
          artifact: Record<string, unknown>,
          revision: Record<string, unknown> | undefined,
          commandId: string | null,
        ): ArtifactRole => {
          const artifactId = typeof artifact.id === "string" ? artifact.id : null;
          if (artifactId && legacyRoles.has(artifactId)) return legacyRoles.get(artifactId)!;
          return this.#artifactRoleSingle(artifact, revision, commandId);
        }
      : this.#artifactRoleSingle;
    return OrchestrationEvent.parse({
      sequence: r.sequence,
      eventId: r.event_id,
      occurredAt: r.occurred_at,
      commandId: r.command_id,
      type: r.type,
      payload: upcast(r.type, payload, r.sequence, r.command_id, this.#numbering, this.#workMsAt, resolveArtifactRole),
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
    if (rows.length === 0) return [];
    const payloads = rows.map((row) => JSON.parse(row.payload));
    const legacyRoles = this.#prepareLegacyRoles(rows, payloads);
    return rows.map((row, index) => this.#toEvent(row, payloads[index], legacyRoles));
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

  /**
   * Explicit logical replay boundary persisted in `host_meta.events_replay_floor`.
   * Returns `0` when absent (new or legacy DB), a non-negative integer when valid,
   * or `"corrupt"` when malformed (never silently falling back to `0`).
   */
  replayFloor(): number | "corrupt" {
    return parseReplayFloor(this.meta(EVENTS_REPLAY_FLOOR_META_KEY));
  }

  /**
   * Monotonically advances `host_meta.events_replay_floor` to at least `nextFloor`.
   * Never regresses; if the stored value is corrupt, repairs conservatively to `max(nextFloor, headSequence())`.
   */
  advanceReplayFloor(nextFloor: number): number {
    if (!Number.isSafeInteger(nextFloor) || nextFloor < 0) {
      throw new RangeError(`replay floor must be a non-negative safe integer, got ${String(nextFloor)}`);
    }
    const current = this.replayFloor();
    if (current === "corrupt") {
      const repaired = Math.max(nextFloor, this.headSequence());
      this.setMeta(EVENTS_REPLAY_FLOOR_META_KEY, String(repaired));
      return repaired;
    }
    if (current >= nextFloor) return current;
    this.setMeta(EVENTS_REPLAY_FLOOR_META_KEY, String(nextFloor));
    return nextFloor;
  }

  /**
   * Whether a subscriber at cursor sequence `after` can safely resume incrementally within `replayLimit`.
   * Fails closed to `false` (snapshot) when `after` is invalid/ahead of head, `events_replay_floor` is corrupt
   * or ahead of head, `after` predates the physical log prefix (`oldestSequence() - 1`) or the view's effective
   * logical floor, or visible events exceed `replayLimit`.
   *
   * For restricted views (`excludedType !== null`), the logical floor is projected onto the latest non-excluded
   * event `<= replayFloor` so trailing hidden events at the floor boundary never create observable WS differences
   * between idle state and hidden-only commits.
   */
  canReplayFrom(
    after: number | null,
    replayLimit: number,
    excludedType: OrchestrationEvent["type"] | null = null,
  ): boolean {
    if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) return false;
    if (!Number.isSafeInteger(replayLimit) || replayLimit < 0) return false;
    const head = this.headSequence();
    if (after > head) return false;
    const storedFloor = this.replayFloor();
    if (storedFloor === "corrupt" || storedFloor > head) return false;
    const physicalFloor = this.oldestSequence() - 1;
    let logicalFloor = storedFloor;
    if (excludedType !== null && storedFloor > 0 && physicalFloor < storedFloor) {
      const row = this.#db
        .prepare("SELECT coalesce(max(sequence), 0) AS s FROM events WHERE sequence <= ? AND type IS NOT ?")
        .get(storedFloor, excludedType) as { s: number };
      logicalFloor = row.s;
    }
    const floor = Math.max(physicalFloor, logicalFloor);
    return after >= floor && !this.exceedsReplayLimit(after, replayLimit, excludedType);
  }

  /** Lowest sequence still in the log (0 when empty); older events may have been pruned. */
  oldestSequence(): number {
    return (this.#db.prepare("SELECT coalesce(min(sequence), 0) AS s FROM events").get() as { s: number }).s;
  }

  headSequence(): number {
    return (this.#db.prepare("SELECT coalesce(max(sequence), 0) AS s FROM events").get() as { s: number }).s;
  }
}
