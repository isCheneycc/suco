import { isFileEvidenceReady, outboxTargetIdExpr, validOutboxCaptureSql } from "../checkpoints/fileEvidence.ts";
import { TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT } from "../git/touches.ts";
import type { Log } from "../log.ts";
import { CODEX_ARCHIVE } from "../orchestration/codexArchives.ts";
import { EventStore } from "../orchestration/eventStore.ts";
import { type Database, transaction } from "./db.ts";

/** Default total events retained in the tail replay window (well above WS `replayLimit = 5_000`). */
export const DEFAULT_RETAIN_EVENTS = 10_000;
/**
 * Default minimum visible (non-`settings.changed`) events retained so hidden settings updates
 * can never push a restricted non-admin subscriber out of its 5,000-event replay budget.
 */
export const DEFAULT_MIN_VISIBLE_EVENTS = 5_500;
export const DEFAULT_EVENT_PRUNE_BATCH_SIZE = 1_500;
export const DEFAULT_REARCHIVE_BACKLOG_WARN_THRESHOLD = 50_000;

export const DEFAULT_OUTBOX_RETAIN_DONE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_OUTBOX_PRUNE_BATCH_SIZE = 1_000;

export const DEFAULT_LEGACY_RECEIPT_PRUNE_BATCH_SIZE = 2_000;

/** Default freelist surplus thresholds (~16 MiB absolute AND >= 10% of DB pages) before reclaiming. */
export const DEFAULT_VACUUM_MIN_FREE_PAGES = 4_096;
export const DEFAULT_VACUUM_MIN_FREE_RATIO = 0.1;
/** Pages reclaimed per incremental vacuum step (~1 MiB at 4 KiB page size). */
export const DEFAULT_VACUUM_PAGES_PER_STEP = 256;

export const DEFAULT_OPTIMIZE_INTERVAL_MS = 60 * 60 * 1000;
export const DEFAULT_MAINTENANCE_INITIAL_DELAY_MS = 10_000;
export const DEFAULT_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
export const DEFAULT_MAINTENANCE_CHUNK_DELAY_MS = 15;
export const DEFAULT_MAINTENANCE_BUSY_RETRY_DELAY_MS = 60_000;

const HIDDEN_EVENT_TYPE = "settings.changed";
const WARN_COOLDOWN_MS = 60 * 60 * 1000;

const OUTBOX_TURN_ID = outboxTargetIdExpr("outbox", "turnId");
const OUTBOX_ITEM_ID = outboxTargetIdExpr("outbox", "itemId");
const SIB_TURN_ID = outboxTargetIdExpr("sib", "turnId");
const SIB_ITEM_ID = outboxTargetIdExpr("sib", "itemId");

const PRUNABLE_OUTBOX_WHERE = `status = 'done' AND updated_at <= ?
  AND NOT (
    kind = '${TURN_TOUCHES_EFFECT}'
    AND (
      ${OUTBOX_TURN_ID} IS NULL
      OR ${OUTBOX_TURN_ID} IS ''
      OR (
        outbox.source_sequence IS NOT NULL
        AND (
          EXISTS (
            SELECT 1 FROM file_turn_evidence t
            WHERE t.end_sequence = outbox.source_sequence AND ${OUTBOX_TURN_ID} IS NOT t.turn_id
          )
          OR EXISTS (
            SELECT 1 FROM outbox sib
            WHERE sib.kind = '${TURN_TOUCHES_EFFECT}'
              AND sib.source_sequence = outbox.source_sequence
              AND sib.status <> 'done'
          )
          OR EXISTS (
            SELECT 1 FROM file_turn_evidence t
            WHERE t.end_sequence = outbox.source_sequence AND t.capture_settled = 0
          )
        )
      )
      OR EXISTS (
        SELECT 1 FROM outbox sib
        WHERE sib.kind = '${TURN_TOUCHES_EFFECT}'
          AND ${SIB_TURN_ID} = ${OUTBOX_TURN_ID}
          AND sib.status <> 'done'
      )
      OR EXISTS (
        SELECT 1 FROM file_turn_evidence t
        WHERE t.turn_id = ${OUTBOX_TURN_ID} AND t.capture_settled = 0
      )
      OR EXISTS (
        SELECT 1 FROM file_turn_evidence t
        WHERE t.capture_effect_id = outbox.id AND t.capture_settled = 0
      )
      OR (
        ${validOutboxCaptureSql("outbox")}
        AND EXISTS (
          SELECT 1 FROM turn_change_sets s
          WHERE s.turn_id = ${OUTBOX_TURN_ID}
            AND s.capture_version = outbox.id
            AND NOT EXISTS (
              SELECT 1 FROM file_turn_evidence t
              WHERE t.turn_id = s.turn_id
                AND t.capture_settled = 1
                AND t.settled_capture_version >= s.capture_version
            )
        )
      )
    )
  )
  AND NOT (
    kind = '${TOOL_TOUCHES_EFFECT}'
    AND (
      ${OUTBOX_ITEM_ID} IS NULL
      OR ${OUTBOX_ITEM_ID} IS ''
      OR (
        outbox.source_sequence IS NOT NULL
        AND (
          EXISTS (
            SELECT 1 FROM file_activity_evidence a
            WHERE a.sequence = outbox.source_sequence
              AND a.kind = 'file_change'
              AND ${OUTBOX_ITEM_ID} IS NOT a.item_id
          )
          OR EXISTS (
            SELECT 1 FROM outbox sib
            WHERE sib.kind = '${TOOL_TOUCHES_EFFECT}'
              AND sib.source_sequence = outbox.source_sequence
              AND sib.status <> 'done'
          )
          OR EXISTS (
            SELECT 1 FROM file_activity_evidence a
            WHERE a.sequence = outbox.source_sequence
              AND a.kind = 'file_change'
              AND a.settled = 0
          )
        )
      )
      OR EXISTS (
        SELECT 1 FROM outbox sib
        WHERE sib.kind = '${TOOL_TOUCHES_EFFECT}'
          AND ${SIB_ITEM_ID} = ${OUTBOX_ITEM_ID}
          AND sib.status <> 'done'
      )
      OR EXISTS (
        SELECT 1 FROM file_activity_evidence a
        WHERE a.kind = 'file_change' AND a.item_id = ${OUTBOX_ITEM_ID} AND a.settled = 0
      )
      OR EXISTS (
        SELECT 1 FROM file_activity_evidence a
        WHERE a.effect_id = outbox.id AND a.kind = 'file_change' AND a.settled = 0
      )
    )
  )`;

const LEGACY_RECEIPT_WHERE = `command_id GLOB 'suco:session:*'
  AND command_id > ?
  AND command_type = 'item.record'
  AND actor_id = 'host'
  AND delivery_status IS NULL
  AND result_json IS NULL`;

export interface PruneEventsOptions {
  retainEvents?: number;
  minVisibleEvents?: number;
  batchSize?: number;
  rearchiveBacklogWarnThreshold?: number;
}

export interface PruneEventsResult {
  deleted: number;
  more: boolean;
  replayFloor: number | "corrupt";
  deleteThrough: number | null;
  rearchiveBacklog: number;
  skipped?: "file_evidence_not_ready" | "corrupt_replay_floor" | "rearchive_blocked" | "empty";
  repairedCorruptFloor?: boolean;
}

export interface PruneOutboxOptions {
  retainDoneMs?: number;
  batchSize?: number;
  now?: number;
}

export interface PruneOutboxResult {
  deleted: number;
  more: boolean;
  skipped?: "file_evidence_not_ready";
}

export interface PruneLegacyReceiptsOptions {
  batchSize?: number;
  /** Exclusive `command_id` resume cursor for O(N) multi-batch sweeps. */
  afterCommandId?: string;
}

export interface PruneLegacyReceiptsResult {
  deleted: number;
  more: boolean;
  lastCommandId: string | null;
}

export interface IncrementalVacuumOptions {
  minFreePages?: number;
  minFreeRatio?: number;
  pagesPerStep?: number;
  force?: boolean;
}

export interface IncrementalVacuumResult {
  autoVacuum: number;
  pageSize: number;
  pageCountBefore: number;
  pageCountAfter: number;
  freelistBefore: number;
  freelistAfter: number;
  reclaimedPages: number;
  more: boolean;
  skipped?: "not_incremental" | "below_threshold";
}

export interface StorageMaintenanceOptions {
  /** Returns true when a turn or file restore is active; maintenance yields to hot paths. */
  isBusy: () => boolean;
  log: Log;
  now?: () => number;
  initialDelayMs?: number;
  intervalMs?: number;
  chunkDelayMs?: number;
  optimizeIntervalMs?: number;
  busyRetryDelayMs?: number;
  events?: PruneEventsOptions;
  outbox?: PruneOutboxOptions;
  receipts?: Omit<PruneLegacyReceiptsOptions, "afterCommandId">;
  vacuum?: IncrementalVacuumOptions;
}

export interface StorageMaintenanceHandle {
  /** Schedules a maintenance pass if idle and not stopped. */
  schedule(delayMs?: number): void;
  /** Stops all pending maintenance timers. Safe to call repeatedly. */
  stop(): void;
}

type PendingRearchiveBound = { bound: number | null | "blocked" };

/**
 * Inspects all pending `codex.archive` outbox rows in JS so malformed JSON payloads never crash SQLite
 * `json_extract` and instead conservatively block physical event pruning.
 */
function readPendingRearchiveBound(db: Database): PendingRearchiveBound {
  const rows = db
    .prepare("SELECT payload FROM outbox WHERE kind = ? AND status = 'pending'")
    .all(CODEX_ARCHIVE) as Array<{ payload: string }>;
  let minAfter: number | null = null;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      return { bound: "blocked" };
    }
    if (!parsed || typeof parsed !== "object") {
      return { bound: "blocked" };
    }
    const record = parsed as { reason?: unknown; afterSequence?: unknown };
    if (record.reason !== "rearchive") continue;
    if (
      typeof record.afterSequence !== "number" ||
      !Number.isSafeInteger(record.afterSequence) ||
      record.afterSequence < 0
    ) {
      return { bound: "blocked" };
    }
    minAfter = minAfter === null ? record.afterSequence : Math.min(minAfter, record.afterSequence);
  }
  return { bound: minAfter };
}

function countEventsInRange(db: Database, afterSequenceExclusive: number, throughSequenceInclusive: number): number {
  if (throughSequenceInclusive <= afterSequenceExclusive) return 0;
  const row = db
    .prepare("SELECT count(*) AS n FROM events WHERE sequence > ? AND sequence <= ?")
    .get(afterSequenceExclusive, throughSequenceInclusive) as { n: number };
  return Number(row.n);
}

/**
 * Advances `host_meta.events_replay_floor` when the tail window is exceeded (respecting both total and
 * restricted-view visible retention budgets) and deletes at most one bounded contiguous prefix batch from
 * `events`. Always preserves the newest event (`sequence < head`) and every event needed by pending
 * `codex.archive` `rearchive` compensation (`sequence > earliestAfterSequence`).
 */
export function pruneEventsStep(db: Database, options: PruneEventsOptions = {}): PruneEventsResult {
  const events = new EventStore(db);
  if (!isFileEvidenceReady(db)) {
    return {
      deleted: 0,
      more: false,
      replayFloor: events.replayFloor(),
      deleteThrough: null,
      rearchiveBacklog: 0,
      skipped: "file_evidence_not_ready",
    };
  }

  const head = events.headSequence();
  if (head <= 1) {
    return {
      deleted: 0,
      more: false,
      replayFloor: events.replayFloor(),
      deleteThrough: null,
      rearchiveBacklog: 0,
      skipped: "empty",
    };
  }

  const retainEvents = Math.max(1, Math.floor(options.retainEvents ?? DEFAULT_RETAIN_EVENTS));
  const defaultMinVisible =
    options.retainEvents !== undefined
      ? Math.min(DEFAULT_MIN_VISIBLE_EVENTS, retainEvents)
      : DEFAULT_MIN_VISIBLE_EVENTS;
  const minVisibleEvents = Math.max(1, Math.floor(options.minVisibleEvents ?? defaultMinVisible));
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_EVENT_PRUNE_BATCH_SIZE));

  let candidateFloor: number | null = null;
  const allWindow = db
    .prepare("SELECT sequence FROM events ORDER BY sequence DESC LIMIT 2 OFFSET ?")
    .all(retainEvents - 1) as Array<{ sequence: number }>;
  if (allWindow.length === 2) {
    const keepAllSeq = allWindow[0]!.sequence;
    const visibleWindow = db
      .prepare("SELECT sequence FROM events WHERE type IS NOT ? ORDER BY sequence DESC LIMIT 2 OFFSET ?")
      .all(HIDDEN_EVENT_TYPE, minVisibleEvents - 1) as Array<{ sequence: number }>;
    if (visibleWindow.length === 2) {
      const keepVisibleSeq = visibleWindow[0]!.sequence;
      const keepFromSeq = Math.min(keepAllSeq, keepVisibleSeq);
      if (keepFromSeq > 1) {
        candidateFloor = keepFromSeq - 1;
      }
    }
  }

  const currentFloor = events.replayFloor();
  if (currentFloor === "corrupt" && candidateFloor === null) {
    return {
      deleted: 0,
      more: false,
      replayFloor: "corrupt",
      deleteThrough: null,
      rearchiveBacklog: 0,
      skipped: "corrupt_replay_floor",
    };
  }

  const needsFloorAdvance = candidateFloor !== null && (currentFloor === "corrupt" || candidateFloor > currentFloor);
  const repairedCorruptFloor = currentFloor === "corrupt" && needsFloorAdvance;
  const projectedFloor =
    currentFloor === "corrupt" ? Math.max(candidateFloor!, head) : needsFloorAdvance ? candidateFloor! : currentFloor;

  const rearchive = readPendingRearchiveBound(db);
  const maxPhysical = head - 1;

  if (rearchive.bound === "blocked") {
    let finalFloor = projectedFloor;
    if (needsFloorAdvance) {
      finalFloor = transaction(db, () => events.advanceReplayFloor(candidateFloor!));
    }
    const rearchiveBacklog = countEventsInRange(db, 0, Math.min(finalFloor, maxPhysical));
    return {
      deleted: 0,
      more: false,
      replayFloor: finalFloor,
      deleteThrough: null,
      rearchiveBacklog,
      skipped: "rearchive_blocked",
      ...(repairedCorruptFloor ? { repairedCorruptFloor: true } : {}),
    };
  }

  const rearchiveLimit = rearchive.bound;
  const deleteThrough = Math.min(projectedFloor, rearchiveLimit ?? Number.POSITIVE_INFINITY, maxPhysical);
  const oldest = events.oldestSequence();
  const hasDeletable = deleteThrough >= 1 && oldest > 0 && oldest <= deleteThrough;
  const rearchiveBacklog =
    rearchiveLimit !== null && rearchiveLimit < Math.min(projectedFloor, maxPhysical)
      ? countEventsInRange(db, rearchiveLimit, Math.min(projectedFloor, maxPhysical))
      : 0;

  if (!needsFloorAdvance && !hasDeletable) {
    return {
      deleted: 0,
      more: false,
      replayFloor: projectedFloor,
      deleteThrough: deleteThrough >= 1 ? deleteThrough : null,
      rearchiveBacklog,
    };
  }

  return transaction(db, () => {
    const finalFloor = needsFloorAdvance ? events.advanceReplayFloor(candidateFloor!) : projectedFloor;
    const txDeleteThrough = Math.min(finalFloor, rearchiveLimit ?? Number.POSITIVE_INFINITY, maxPhysical);
    let deleted = 0;
    let more = false;
    if (txDeleteThrough >= 1) {
      const cutoffRow = db
        .prepare("SELECT sequence FROM events WHERE sequence <= ? ORDER BY sequence ASC LIMIT 1 OFFSET ?")
        .get(txDeleteThrough, batchSize - 1) as { sequence: number } | undefined;
      const batchUpper = cutoffRow ? cutoffRow.sequence : txDeleteThrough;
      deleted = Number(db.prepare("DELETE FROM events WHERE sequence <= ?").run(batchUpper).changes);
      more =
        cutoffRow !== undefined &&
        db.prepare("SELECT 1 FROM events WHERE sequence <= ? LIMIT 1").get(txDeleteThrough) !== undefined;
    }
    return {
      deleted,
      more,
      replayFloor: finalFloor,
      deleteThrough: txDeleteThrough >= 1 ? txDeleteThrough : null,
      rearchiveBacklog,
      ...(repairedCorruptFloor ? { repairedCorruptFloor: true } : {}),
    };
  });
}

/**
 * Deletes one bounded batch of settled (`status = 'done'`) `outbox` rows older than `retainDoneMs`.
 * Refuses to run before `file_evidence_backfill` completes, never touches `pending` or `failed` rows,
 * and preserves `done` file-effect rows while any non-`done` sibling shares `(source_sequence, kind)` or
 * when the `done` row's payload is invalid/mismatched.
 */
export function pruneOutboxStep(db: Database, options: PruneOutboxOptions = {}): PruneOutboxResult {
  if (!isFileEvidenceReady(db)) {
    return { deleted: 0, more: false, skipped: "file_evidence_not_ready" };
  }
  const retainDoneMs = Math.max(0, Math.floor(options.retainDoneMs ?? DEFAULT_OUTBOX_RETAIN_DONE_MS));
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_OUTBOX_PRUNE_BATCH_SIZE));
  const cutoff = (options.now ?? Date.now()) - retainDoneMs;

  if (!db.prepare(`SELECT 1 FROM outbox WHERE ${PRUNABLE_OUTBOX_WHERE} LIMIT 1`).get(cutoff)) {
    return { deleted: 0, more: false };
  }

  return transaction(db, () => {
    const rows = db
      .prepare(`SELECT id FROM outbox WHERE ${PRUNABLE_OUTBOX_WHERE} ORDER BY id ASC LIMIT ?`)
      .all(cutoff, batchSize + 1) as Array<{ id: number }>;
    if (rows.length === 0) return { deleted: 0, more: false };
    const more = rows.length > batchSize;
    const lastId = (more ? rows[batchSize - 1]! : rows.at(-1)!).id;
    const info = db.prepare(`DELETE FROM outbox WHERE ${PRUNABLE_OUTBOX_WHERE} AND id <= ?`).run(cutoff, lastId);
    return { deleted: Number(info.changes), more };
  });
}

/**
 * Precisely deletes one bounded batch of legacy ephemeral `SessionManager` `item.record` receipts
 * (`suco:session:*` + `item.record` + `actor_id = 'host'` + no delivery status or RPC result).
 * Uses case-sensitive `GLOB` on the `command_id` primary key index and never touches `suco:mcp:*`,
 * `suco:rollback:*`, other session commands, or client receipts.
 */
export function pruneLegacyEphemeralReceiptsStep(
  db: Database,
  options: PruneLegacyReceiptsOptions = {},
): PruneLegacyReceiptsResult {
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_LEGACY_RECEIPT_PRUNE_BATCH_SIZE));
  const cursor = options.afterCommandId ?? "";

  if (!db.prepare(`SELECT 1 FROM command_receipts WHERE ${LEGACY_RECEIPT_WHERE} LIMIT 1`).get(cursor)) {
    return { deleted: 0, more: false, lastCommandId: options.afterCommandId ?? null };
  }

  return transaction(db, () => {
    const rows = db
      .prepare(`SELECT command_id FROM command_receipts WHERE ${LEGACY_RECEIPT_WHERE} ORDER BY command_id ASC LIMIT ?`)
      .all(cursor, batchSize + 1) as Array<{ command_id: string }>;
    if (rows.length === 0) {
      return { deleted: 0, more: false, lastCommandId: options.afterCommandId ?? null };
    }
    const more = rows.length > batchSize;
    const lastCommandId = (more ? rows[batchSize - 1]! : rows.at(-1)!).command_id;
    const info = db
      .prepare(`DELETE FROM command_receipts WHERE ${LEGACY_RECEIPT_WHERE} AND command_id <= ?`)
      .run(cursor, lastCommandId);
    return { deleted: Number(info.changes), more, lastCommandId };
  });
}

function pragmaInt(db: Database, name: "auto_vacuum" | "page_size" | "page_count" | "freelist_count"): number {
  return Number((db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[name]);
}

/**
 * Reclaims one small batch of freelist pages when `PRAGMA auto_vacuum = INCREMENTAL` (2) is active and
 * freelist surplus exceeds both absolute and ratio thresholds (or `force: true`). Never runs full `VACUUM`
 * and never alters any table's `rowid`.
 */
export function runIncrementalVacuumStep(
  db: Database,
  options: IncrementalVacuumOptions = {},
): IncrementalVacuumResult {
  const autoVacuum = pragmaInt(db, "auto_vacuum");
  const pageSize = pragmaInt(db, "page_size");
  const pageCountBefore = pragmaInt(db, "page_count");
  const freelistBefore = pragmaInt(db, "freelist_count");

  if (autoVacuum !== 2) {
    return {
      autoVacuum,
      pageSize,
      pageCountBefore,
      pageCountAfter: pageCountBefore,
      freelistBefore,
      freelistAfter: freelistBefore,
      reclaimedPages: 0,
      more: false,
      skipped: "not_incremental",
    };
  }

  const minFreePages = Math.max(1, Math.floor(options.minFreePages ?? DEFAULT_VACUUM_MIN_FREE_PAGES));
  const minFreeRatio = Math.max(0, Math.min(1, options.minFreeRatio ?? DEFAULT_VACUUM_MIN_FREE_RATIO));
  const pagesPerStep = Math.max(1, Math.floor(options.pagesPerStep ?? DEFAULT_VACUUM_PAGES_PER_STEP));
  const force = options.force === true;

  const meetsThreshold = (pageCount: number, freelist: number): boolean => {
    if (freelist <= 0 || pageCount <= 0) return false;
    if (force) return true;
    return freelist >= minFreePages && freelist / pageCount >= minFreeRatio;
  };

  if (!meetsThreshold(pageCountBefore, freelistBefore)) {
    return {
      autoVacuum,
      pageSize,
      pageCountBefore,
      pageCountAfter: pageCountBefore,
      freelistBefore,
      freelistAfter: freelistBefore,
      reclaimedPages: 0,
      more: false,
      skipped: "below_threshold",
    };
  }

  db.exec(`PRAGMA incremental_vacuum(${pagesPerStep});`);

  const pageCountAfter = pragmaInt(db, "page_count");
  const freelistAfter = pragmaInt(db, "freelist_count");
  const reclaimedPages = Math.max(0, freelistBefore - freelistAfter);
  const more = reclaimedPages > 0 && meetsThreshold(pageCountAfter, freelistAfter);

  return {
    autoVacuum,
    pageSize,
    pageCountBefore,
    pageCountAfter,
    freelistBefore,
    freelistAfter,
    reclaimedPages,
    more,
  };
}

/** Runs SQLite's lightweight planner statistics refresh (`PRAGMA optimize`). */
export function runOptimize(db: Database): void {
  db.exec("PRAGMA optimize;");
}

type MaintenancePhase = "events" | "outbox" | "receipts" | "vacuum" | "optimize";

/**
 * Starts low-impact, interruptible background storage maintenance (event log prefix pruning, settled
 * outbox pruning, legacy ephemeral receipt cleanup, incremental freelist reclamation, and periodic
 * `PRAGMA optimize`). Yields between batches and skips whenever `isBusy()` reports active turns or restores.
 */
export function startStorageMaintenance(db: Database, options: StorageMaintenanceOptions): StorageMaintenanceHandle {
  const now = options.now ?? Date.now;
  const initialDelayMs = Math.max(0, Math.floor(options.initialDelayMs ?? DEFAULT_MAINTENANCE_INITIAL_DELAY_MS));
  const intervalMs = Math.max(0, Math.floor(options.intervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS));
  const chunkDelayMs = Math.max(0, Math.floor(options.chunkDelayMs ?? DEFAULT_MAINTENANCE_CHUNK_DELAY_MS));
  const optimizeIntervalMs = Math.max(0, Math.floor(options.optimizeIntervalMs ?? DEFAULT_OPTIMIZE_INTERVAL_MS));
  const busyRetryDelayMs = Math.max(0, Math.floor(options.busyRetryDelayMs ?? DEFAULT_MAINTENANCE_BUSY_RETRY_DELAY_MS));
  const rearchiveWarnThreshold = Math.max(
    1,
    Math.floor(options.events?.rearchiveBacklogWarnThreshold ?? DEFAULT_REARCHIVE_BACKLOG_WARN_THRESHOLD),
  );

  let stopped = false;
  let stepTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let phase: MaintenancePhase | null = null;
  let receiptCursor: string | undefined;
  let lastOptimizeAt = Number.NEGATIVE_INFINITY;
  let lastRearchiveWarnAt = Number.NEGATIVE_INFINITY;
  let lastCorruptFloorWarnAt = Number.NEGATIVE_INFINITY;

  const scheduleStep = (delayMs: number) => {
    if (stopped || stepTimer !== null) return;
    stepTimer = setTimeout(tick, delayMs);
    stepTimer.unref?.();
  };

  const tick = () => {
    stepTimer = null;
    if (stopped) return;
    try {
      if (options.isBusy()) {
        phase = null;
        receiptCursor = undefined;
        if (busyRetryDelayMs > 0) scheduleStep(busyRetryDelayMs);
        return;
      }
      if (phase === null) {
        phase = "events";
        receiptCursor = undefined;
      }
      while (phase !== null) {
        if (options.isBusy()) {
          phase = null;
          receiptCursor = undefined;
          if (busyRetryDelayMs > 0) scheduleStep(busyRetryDelayMs);
          return;
        }
        if (phase === "events") {
          const res = pruneEventsStep(db, options.events);
          const currentTime = now();
          if (
            (res.repairedCorruptFloor || res.skipped === "corrupt_replay_floor") &&
            currentTime - lastCorruptFloorWarnAt >= WARN_COOLDOWN_MS
          ) {
            lastCorruptFloorWarnAt = currentTime;
            options.log(
              res.repairedCorruptFloor
                ? `storage maintenance repaired corrupt events_replay_floor to ${String(res.replayFloor)}`
                : "storage maintenance skipped events pruning: events_replay_floor is corrupt",
            );
          }
          if (
            (res.skipped === "rearchive_blocked" || res.rearchiveBacklog > rearchiveWarnThreshold) &&
            currentTime - lastRearchiveWarnAt >= WARN_COOLDOWN_MS
          ) {
            lastRearchiveWarnAt = currentTime;
            options.log(
              res.skipped === "rearchive_blocked"
                ? `storage maintenance blocked events pruning due to malformed pending codex.archive rearchive (${res.rearchiveBacklog} event(s) retained)`
                : `storage maintenance delayed pruning ${res.rearchiveBacklog} event(s) for pending codex.archive rearchive`,
            );
          }
          if (res.more) {
            scheduleStep(chunkDelayMs);
            return;
          }
          phase = "outbox";
          if (res.deleted > 0) {
            scheduleStep(chunkDelayMs);
            return;
          }
          continue;
        }
        if (phase === "outbox") {
          const res = pruneOutboxStep(db, { ...options.outbox, now: now() });
          if (res.more) {
            scheduleStep(chunkDelayMs);
            return;
          }
          phase = "receipts";
          receiptCursor = undefined;
          if (res.deleted > 0) {
            scheduleStep(chunkDelayMs);
            return;
          }
          continue;
        }
        if (phase === "receipts") {
          const res = pruneLegacyEphemeralReceiptsStep(db, {
            ...options.receipts,
            afterCommandId: receiptCursor,
          });
          receiptCursor = res.lastCommandId ?? undefined;
          if (res.more) {
            scheduleStep(chunkDelayMs);
            return;
          }
          phase = "vacuum";
          receiptCursor = undefined;
          if (res.deleted > 0) {
            scheduleStep(chunkDelayMs);
            return;
          }
          continue;
        }
        if (phase === "vacuum") {
          const res = runIncrementalVacuumStep(db, options.vacuum);
          if (res.more) {
            scheduleStep(chunkDelayMs);
            return;
          }
          phase = "optimize";
          if (res.reclaimedPages > 0) {
            scheduleStep(chunkDelayMs);
            return;
          }
          continue;
        }
        if (phase === "optimize") {
          const currentTime = now();
          if (currentTime - lastOptimizeAt >= optimizeIntervalMs) {
            runOptimize(db);
            lastOptimizeAt = currentTime;
          }
          phase = null;
          return;
        }
      }
    } catch (error) {
      phase = null;
      receiptCursor = undefined;
      options.log("storage maintenance step failed", error);
    }
  };

  scheduleStep(initialDelayMs);
  if (intervalMs > 0) {
    intervalTimer = setInterval(() => {
      if (!stopped && phase === null && stepTimer === null) {
        scheduleStep(0);
      }
    }, intervalMs);
    intervalTimer.unref?.();
  }

  return {
    schedule(delayMs = chunkDelayMs) {
      scheduleStep(Math.max(0, Math.floor(delayMs)));
    },
    stop() {
      stopped = true;
      phase = null;
      receiptCursor = undefined;
      if (stepTimer !== null) {
        clearTimeout(stepTimer);
        stepTimer = null;
      }
      if (intervalTimer !== null) {
        clearInterval(intervalTimer);
        intervalTimer = null;
      }
    },
  };
}
