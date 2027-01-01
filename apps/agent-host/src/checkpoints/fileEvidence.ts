import {
  FileIdentity,
  type OrchestrationEvent,
  type ToolCall,
  ToolItemStatus,
  TurnCapture,
  TurnChangeSet,
  type Turn,
  type TurnFileChange,
  Workspace,
} from "@suco/protocol";
import { z } from "zod";
import { TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT } from "../git/touches.ts";
import type { Log } from "../log.ts";
import { EventStore } from "../orchestration/eventStore.ts";
import { type Database, transaction } from "../storage/db.ts";
import { legacyWorkspaceId } from "../workspaces/binding.ts";

export const FILE_EVIDENCE_BACKFILL_META_KEY = "file_evidence_backfill";

const DEFAULT_BATCH_SIZE = 500;
const INITIAL_DELAY_MS = 50;
const CHUNK_DELAY_MS = 10;
const BUSY_CHUNK_DELAY_MS = 200;
const RESTORING_RETRY_DELAY_MS = 250;
const INITIAL_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;
const ERROR_LOG_COOLDOWN_MS = 30_000;

const WORKSPACE_SELECT = `SELECT checkout_id AS checkoutId, managed, delivery_state AS deliveryState, id,
  environment_id AS environmentId, project_id AS projectId, kind, path, version,
  source_workspace_id AS sourceWorkspaceId, base_ref AS baseRef, branch,
  created_at AS createdAt, updated_at AS updatedAt FROM workspaces WHERE id = ?`;

const TURN_CHANGE_SET_COLUMNS = `s.id, s.environment_id AS environmentId, s.workspace_id AS workspaceId,
  s.workspace_version AS workspaceVersion, s.checkout_id AS checkoutId, s.turn_id AS turnId,
  s.capture_version AS captureVersion, s.before_ref AS beforeRef, s.after_ref AS afterRef,
  s.before_tree AS beforeTree, s.after_tree AS afterTree, s.scope_prefix AS scopePrefix,
  s.status, s.complete, s.failure_reason AS failureReason, s.created_at AS createdAt, s.updated_at AS updatedAt`;

/**
 * Thrown when historical backfill encounters a corrupted or schema-invalid safety/metadata event or outbox row.
 * Keeps `file_evidence_backfill` unfinished so reads stay on the legacy log and event/outbox pruning stays blocked.
 * Never embeds raw event or outbox payloads in the error message.
 */
export class FileEvidenceBackfillCorruptionError extends Error {
  readonly eventType: string;
  readonly sequence: number;

  constructor(eventType: string, sequence: number, reason: string) {
    super(`file_evidence backfill encountered corrupt ${eventType} event at sequence ${sequence}: ${reason}`);
    this.name = "FileEvidenceBackfillCorruptionError";
    this.eventType = eventType;
    this.sequence = sequence;
  }
}

const PeerCaptureFileEvidenceSchema = z.object({
  repoPath: z.string().min(1),
  oldRepoPath: z.string().min(1).nullable(),
  changeType: z.enum(["add", "modify", "delete", "rename"]),
  peerTouched: z.boolean(),
  hasToolEvidence: z.boolean(),
  afterDigest: z.string().nullable(),
  afterMode: z.enum(["100644", "100755", "120000", "160000"]).nullable(),
  physicalKey: z.string().nullable(),
  oldPhysicalKey: z.string().nullable(),
});
export type PeerCaptureFileEvidence = z.infer<typeof PeerCaptureFileEvidenceSchema>;

const PeerCaptureEvidenceSchema = z.object({
  status: TurnChangeSet.shape.status,
  beforeTree: TurnChangeSet.shape.beforeTree,
  afterTree: TurnChangeSet.shape.afterTree,
  scopePrefix: z.string(),
  captureVersion: z.number().int().positive(),
  files: z.array(PeerCaptureFileEvidenceSchema),
});
export type PeerCaptureEvidence = z.infer<typeof PeerCaptureEvidenceSchema>;

export type FileChangeTool = Extract<ToolCall, { kind: "file_change" }>;

const FileChangeToolSchema = z.object({
  kind: z.literal("file_change"),
  changes: z.array(z.object({ path: z.string(), change: z.enum(["add", "modify", "delete", "rename"]) })),
});

export type RestoreRecordSource =
  | { type: "turn.completed"; payload: { threadId: string; turnId: string } }
  | {
      type: "files.touched";
      payload: {
        threadId: string;
        turnId: string | null;
        source?: string;
        paths: string[];
        identities?: FileIdentity[];
      };
    }
  | {
      type: "item.recorded";
      payload: {
        item:
          | {
              id: string;
              threadId: string;
              turnId: string;
              kind: "tool_call";
              status: "completed";
              tool: FileChangeTool;
            }
          | {
              id: string;
              threadId: string;
              turnId: string;
              kind: "tool_call";
              status: string;
              tool: { kind: "command" };
            };
        physicalKeys?: string[];
        fileVersions?: string[];
      };
    };

export interface RestoreRecord {
  sequence: number;
  settled: boolean;
  pendingId: number | null;
  source: RestoreRecordSource;
}

export interface FileEvidenceBackfillCursor {
  cursor: number;
  target: number;
}

export interface FileEffectSettlementRow {
  id: number;
  kind: string;
  payload: string;
  source_sequence: number | null;
}

export interface FileEvidenceBackfillOptions {
  onComplete?: () => void;
  isRestoring?: () => boolean;
  isBusy?: () => boolean;
  batchSize?: number;
  initialDelayMs?: number;
  chunkDelayMs?: number;
  busyChunkDelayMs?: number;
  restoringRetryDelayMs?: number;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  errorLogCooldownMs?: number;
  now?: () => number;
}

type OutboxEvalRow = { id: number; status: string; payload: string };
type FileChangeDetail = { tool: FileChangeTool; physicalKeys?: string[]; fileVersions?: string[] };
type FilesTouchedDetail = { source?: string; paths: string[]; identities?: FileIdentity[] };
type BackfillContext = {
  loadedThrough: number;
  workspaces: Map<string, Workspace>;
  threadWorkspaces: Map<string, string>;
};
type TurnCompletionSettlement = {
  effectId: number | null;
  settled: number;
  settledCaptureVersion: number | null;
  explicitUnsettled?: boolean;
};

const backfillContexts = new WeakMap<Database, BackfillContext>();

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseTurnTouchesPayload(raw: string): { valid: true; turnId: string; capture: boolean } | { valid: false } {
  const obj = parseJsonRecord(raw);
  if (!obj || !isNonEmptyString(obj.turnId)) return { valid: false };
  return { valid: true, turnId: obj.turnId, capture: obj.capture === true };
}

function parseToolTouchesPayload(raw: string): { valid: true; itemId: string } | { valid: false } {
  const obj = parseJsonRecord(raw);
  if (!obj || !isNonEmptyString(obj.itemId)) return { valid: false };
  return { valid: true, itemId: obj.itemId };
}

/**
 * Exact SQLite expression matching the partial indexes `outbox_turn_touches_turn` and `outbox_tool_touches_item`.
 * Nested `CASE` guarantees SQLite never calls `json_type`/`json_extract` on malformed JSON.
 */
export function outboxTargetIdExpr(alias: string, key: "turnId" | "itemId"): string {
  const col = alias ? `${alias}.payload` : "payload";
  return `(CASE WHEN json_valid(${col}) THEN CASE WHEN json_type(${col}, '$.${key}') IS 'text' THEN json_extract(${col}, '$.${key}') END END)`;
}

/** Strict SQLite predicate (always 0 or 1, never NULL/throwing): valid JSON with non-empty text `$.key` equal to `expectedExpr`. */
export function validOutboxPayloadSql(alias: string, key: "turnId" | "itemId", expectedExpr: string): string {
  const idExpr = outboxTargetIdExpr(alias, key);
  return `(${idExpr} IS NOT NULL AND ${idExpr} IS NOT '' AND ${idExpr} IS ${expectedExpr})`;
}

/** Strict SQLite predicate (always 0 or 1, never NULL/throwing): valid JSON with strict boolean `$.capture === true`. */
export function validOutboxCaptureSql(alias: string): string {
  const col = alias ? `${alias}.payload` : "payload";
  return `(CASE WHEN json_valid(${col}) THEN json_type(${col}, '$.capture') IS 'true' ELSE 0 END)`;
}

function invalidOutboxPayloadSql(alias: string, key: "turnId" | "itemId", expectedExpr: string): string {
  return `(NOT ${validOutboxPayloadSql(alias, key, expectedExpr)})`;
}

function failedOutboxRowSql(
  alias: string,
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  key: "turnId" | "itemId",
  expectedExpr: string,
): string {
  return `(${alias}.kind IS NOT '${kind}' OR ${alias}.status NOT IN ('done', 'pending') OR ${invalidOutboxPayloadSql(alias, key, expectedExpr)})`;
}

function nonSettledOutboxRowSql(
  alias: string,
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  key: "turnId" | "itemId",
  expectedExpr: string,
): string {
  return `(${alias}.kind IS NOT '${kind}' OR ${alias}.status <> 'done' OR ${invalidOutboxPayloadSql(alias, key, expectedExpr)})`;
}

function outboxStatusExprs(
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  key: "turnId" | "itemId",
  seqExpr: string,
  expectedExpr: string,
  boundAlias?: string,
) {
  const targetExpr = outboxTargetIdExpr("o", key);
  const failedPred = failedOutboxRowSql("o", kind, key, expectedExpr);
  const validPred = validOutboxPayloadSql("o", key, expectedExpr);
  const hasFailedParts = [
    ...(boundAlias
      ? [`(${boundAlias}.id IS NOT NULL AND ${failedOutboxRowSql(boundAlias, kind, key, expectedExpr)})`]
      : []),
    `EXISTS (SELECT 1 FROM outbox o WHERE o.kind = '${kind}' AND o.source_sequence = ${seqExpr} AND ${failedPred})`,
    `EXISTS (SELECT 1 FROM outbox o WHERE o.kind = '${kind}' AND ${targetExpr} = ${expectedExpr} AND ${failedPred})`,
  ];
  const hasDoneParts = [
    ...(boundAlias
      ? [
          `(${boundAlias}.kind = '${kind}' AND ${boundAlias}.status = 'done' AND ${validOutboxPayloadSql(boundAlias, key, expectedExpr)})`,
        ]
      : []),
    `EXISTS (SELECT 1 FROM outbox o WHERE o.kind = '${kind}' AND o.source_sequence = ${seqExpr} AND o.status = 'done' AND ${validPred})`,
    `EXISTS (SELECT 1 FROM outbox o WHERE o.kind = '${kind}' AND ${targetExpr} = ${expectedExpr} AND o.status = 'done' AND ${validPred})`,
  ];
  return {
    hasFailed: `(${hasFailedParts.join(" OR ")})`,
    pendingSeqId: `(SELECT min(o.id) FROM outbox o WHERE o.kind = '${kind}' AND o.source_sequence = ${seqExpr} AND o.status = 'pending')`,
    pendingTargetId: `(SELECT min(o.id) FROM outbox o WHERE o.kind = '${kind}' AND ${targetExpr} = ${expectedExpr} AND o.status = 'pending')`,
    pendingBoundId: boundAlias
      ? `(CASE WHEN ${boundAlias}.kind = '${kind}' AND ${boundAlias}.status = 'pending' THEN ${boundAlias}.id ELSE NULL END)`
      : "NULL",
    hasDone: `(${hasDoneParts.join(" OR ")})`,
  };
}

function outboxStatusColumnsSql(
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  key: "turnId" | "itemId",
  seqExpr: string,
  expectedExpr: string,
  guard?: string,
): string {
  const exprs = outboxStatusExprs(kind, key, seqExpr, expectedExpr, "oe");
  const wrap = (expr: string, fallback: string) =>
    guard ? `CASE WHEN ${guard} THEN (${expr}) ELSE ${fallback} END` : `(${expr})`;
  return [
    `${wrap(exprs.hasFailed, "0")} AS has_failed`,
    `${wrap(exprs.pendingSeqId, "NULL")} AS pending_seq_id`,
    `${wrap(exprs.pendingTargetId, "NULL")} AS pending_target_id`,
    `${wrap(exprs.pendingBoundId, "NULL")} AS pending_bound_id`,
    `${wrap(exprs.hasDone, "0")} AS has_done`,
  ].join(", ");
}

/** Shared SQL status columns for legacy `ReadModel.restoreRecords()` while file evidence backfill is unfinished. */
export function legacyRestoreRecordOutboxColumnsSql(): string {
  const turnIdExpr =
    "(CASE WHEN json_valid(e.payload) THEN CASE WHEN json_type(e.payload, '$.turnId') IS 'text' THEN json_extract(e.payload, '$.turnId') END END)";
  const itemIdExpr =
    "(CASE WHEN json_valid(e.payload) THEN CASE WHEN json_type(e.payload, '$.item.id') IS 'text' THEN json_extract(e.payload, '$.item.id') END END)";
  const isFileChange =
    "(CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.item.tool.kind') IS 'file_change' AND json_extract(e.payload, '$.item.status') IS 'completed' ELSE 0 END)";
  const turn = outboxStatusExprs(TURN_TOUCHES_EFFECT, "turnId", "e.sequence", turnIdExpr);
  const tool = outboxStatusExprs(TOOL_TOUCHES_EFFECT, "itemId", "e.sequence", itemIdExpr);
  const pick = (tExpr: string, aExpr: string, fallback: string) =>
    `CASE e.type WHEN 'turn.completed' THEN ${tExpr} WHEN 'item.recorded' THEN CASE WHEN ${isFileChange} THEN ${aExpr} ELSE ${fallback} END ELSE ${fallback} END`;
  return [
    `${pick(turn.hasFailed, tool.hasFailed, "0")} AS has_failed`,
    `${pick(turn.pendingSeqId, tool.pendingSeqId, "NULL")} AS pending_seq_id`,
    `${pick(turn.pendingTargetId, tool.pendingTargetId, "NULL")} AS pending_target_id`,
    `NULL AS pending_bound_id`,
    `${pick(turn.hasDone, tool.hasDone, "0")} AS has_done`,
  ].join(", ");
}

/** Shared SQL `effectDone` predicate for legacy `ReadModel.turnCaptureSummary()` while backfill is unfinished. */
export function turnCaptureSummaryLegacyEffectDoneSql(): string {
  const turnTarget = outboxTargetIdExpr("ox", "turnId");
  const nonSettled = nonSettledOutboxRowSql("ox", TURN_TOUCHES_EFFECT, "turnId", "s.turn_id");
  return `(
    EXISTS (
      SELECT 1 FROM outbox o
      WHERE o.id = s.capture_version AND o.kind = '${TURN_TOUCHES_EFFECT}' AND o.status = 'done'
        AND ${validOutboxPayloadSql("o", "turnId", "s.turn_id")} AND ${validOutboxCaptureSql("o")}
    )
    AND NOT EXISTS (SELECT 1 FROM outbox ox WHERE ox.id = s.capture_version AND ${nonSettled})
    AND NOT EXISTS (
      SELECT 1 FROM outbox o0
      JOIN outbox ox ON ox.kind = '${TURN_TOUCHES_EFFECT}' AND ox.source_sequence = o0.source_sequence
      WHERE o0.id = s.capture_version AND o0.source_sequence IS NOT NULL AND ${nonSettled}
    )
    AND NOT EXISTS (
      SELECT 1 FROM outbox ox
      WHERE ox.kind = '${TURN_TOUCHES_EFFECT}' AND ${turnTarget} = s.turn_id AND ${nonSettled}
    )
  )`;
}

function selectSiblingFileOutboxRows(
  db: Database,
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  jsonKey: "turnId" | "itemId",
  effectIds: readonly number[],
  sourceSeqs: readonly number[],
  expectedId: string,
): OutboxEvalRow[] {
  const targetExpr = outboxTargetIdExpr("", jsonKey);
  const byId = new Map<number, OutboxEvalRow>();
  const addAll = (rows: OutboxEvalRow[]) => {
    for (const r of rows) byId.set(r.id, r);
  };
  const stmtById = db.prepare(`SELECT id, status, payload FROM outbox WHERE kind = '${kind}' AND id = ?`);
  for (const id of new Set(effectIds)) {
    const row = stmtById.get(id) as OutboxEvalRow | undefined;
    if (row) byId.set(row.id, row);
  }
  const stmtBySeq = db.prepare(`SELECT id, status, payload FROM outbox WHERE kind = '${kind}' AND source_sequence = ?`);
  for (const seq of new Set(sourceSeqs)) {
    addAll(stmtBySeq.all(seq) as OutboxEvalRow[]);
  }
  addAll(
    db
      .prepare(`SELECT id, status, payload FROM outbox WHERE kind = '${kind}' AND ${targetExpr} = ?`)
      .all(expectedId) as OutboxEvalRow[],
  );
  return [...byId.values()].toSorted((a, b) => a.id - b.id);
}

function firstBlockingOutboxRow(rows: readonly OutboxEvalRow[]): OutboxEvalRow | undefined {
  return rows.find((r) => r.status !== "done" && r.status !== "pending") ?? rows.find((r) => r.status === "pending");
}

function evaluateTurnOutboxRows(
  rows: readonly OutboxEvalRow[],
  turnId: string,
): TurnCompletionSettlement & { corrupt: boolean } {
  if (rows.length === 0) return { corrupt: false, effectId: null, settled: 0, settledCaptureVersion: null };
  let maxCaptureId: number | null = null;
  for (const r of rows) {
    const parsed = parseTurnTouchesPayload(r.payload);
    if (!parsed.valid || parsed.turnId !== turnId) {
      return { corrupt: true, effectId: r.id, settled: 0, settledCaptureVersion: null, explicitUnsettled: true };
    }
    if (parsed.capture) maxCaptureId = maxCaptureId === null ? r.id : Math.max(maxCaptureId, r.id);
  }
  const blocker = firstBlockingOutboxRow(rows);
  if (blocker) {
    return { corrupt: false, effectId: blocker.id, settled: 0, settledCaptureVersion: null, explicitUnsettled: true };
  }
  return { corrupt: false, effectId: rows.at(-1)!.id, settled: 1, settledCaptureVersion: maxCaptureId };
}

function evaluateToolOutboxRows(
  rows: readonly OutboxEvalRow[],
  itemId: string,
): { corrupt: boolean; effectId: number | null; settled: number; explicitUnsettled: boolean } {
  if (rows.length === 0) return { corrupt: false, effectId: null, settled: 0, explicitUnsettled: false };
  for (const r of rows) {
    const parsed = parseToolTouchesPayload(r.payload);
    if (!parsed.valid || parsed.itemId !== itemId) {
      return { corrupt: true, effectId: r.id, settled: 0, explicitUnsettled: true };
    }
  }
  const blocker = firstBlockingOutboxRow(rows);
  if (blocker) return { corrupt: false, effectId: blocker.id, settled: 0, explicitUnsettled: true };
  return { corrupt: false, effectId: rows.at(-1)!.id, settled: 1, explicitUnsettled: false };
}

export function toPeerCaptureEvidence(capture: TurnCapture): PeerCaptureEvidence {
  return {
    status: capture.set.status,
    beforeTree: capture.set.beforeTree,
    afterTree: capture.set.afterTree,
    scopePrefix: capture.set.scopePrefix,
    captureVersion: capture.set.captureVersion,
    files: capture.files.map((file) => ({
      repoPath: file.repoPath,
      oldRepoPath: file.oldRepoPath,
      changeType: file.changeType,
      peerTouched: file.peerTouched,
      hasToolEvidence: file.toolEvidence.length > 0,
      afterDigest: file.afterDigest,
      afterMode: file.afterMode,
      physicalKey: file.runtimeEvidence.physicalKey,
      oldPhysicalKey: file.runtimeEvidence.oldPhysicalKey,
    })),
  };
}

/** Reads the resumable `file_evidence_backfill` cursor if backfill is still pending (`null` when complete). */
export function readFileEvidenceBackfillCursor(db: Database): FileEvidenceBackfillCursor | null {
  const row = db.prepare("SELECT value FROM host_meta WHERE key = ?").get(FILE_EVIDENCE_BACKFILL_META_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  const parsed = parseJsonRecord(row.value) as Partial<FileEvidenceBackfillCursor> | null;
  if (
    parsed &&
    typeof parsed.cursor === "number" &&
    Number.isSafeInteger(parsed.cursor) &&
    parsed.cursor >= 0 &&
    typeof parsed.target === "number" &&
    Number.isSafeInteger(parsed.target) &&
    parsed.target >= 0 &&
    parsed.cursor <= parsed.target
  ) {
    return { cursor: parsed.cursor, target: parsed.target };
  }
  const maxRow = db.prepare("SELECT coalesce(max(sequence), 0) AS m FROM events").get() as { m: number };
  return { cursor: 0, target: maxRow.m };
}

/** Whether `file_turn_evidence` and `file_activity_evidence` hold complete historical facts and are ready to serve reads. */
export function isFileEvidenceReady(db: Database): boolean {
  return db.prepare("SELECT 1 FROM host_meta WHERE key = ?").get(FILE_EVIDENCE_BACKFILL_META_KEY) === undefined;
}

function readLiveWorkspace(db: Database, workspaceId: string): Workspace | null {
  if (!workspaceId) return null;
  const row = db.prepare(WORKSPACE_SELECT).get(workspaceId) as Record<string, unknown> | undefined;
  return row ? ({ ...row, managed: row.managed === 1 } as Workspace) : null;
}

function readLiveThreadWorkspace(db: Database, threadId: string): Workspace | null {
  const row = db.prepare("SELECT workspace_id FROM threads WHERE id = ?").get(threadId) as
    | { workspace_id: string }
    | undefined;
  return row ? readLiveWorkspace(db, row.workspace_id) : null;
}

function resolveActivityWorkspaceJson(
  db: Database,
  threadId: string,
  turnId: string | null,
  currentWorkspace: Workspace | null,
): string | null {
  if (!currentWorkspace) return null;
  const serialized = JSON.stringify(currentWorkspace);
  if (turnId !== null) {
    const turnRow = db
      .prepare("SELECT thread_id, start_sequence, workspace_json FROM file_turn_evidence WHERE turn_id = ?")
      .get(turnId) as { thread_id: string; start_sequence: number | null; workspace_json: string | null } | undefined;
    if (turnRow?.start_sequence !== null && turnRow?.thread_id === threadId && turnRow.workspace_json === serialized) {
      return null;
    }
  }
  return serialized;
}

function upsertTurnRequested(
  db: Database,
  sequence: number,
  turnId: string,
  threadId: string,
  workspaceId: string,
  workspaceVersion: number,
  workspaceJson: string | null,
): void {
  db.prepare(
    `INSERT INTO file_turn_evidence (turn_id, thread_id, start_sequence, workspace_id, workspace_version, workspace_json)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(turn_id) DO UPDATE SET
       thread_id = excluded.thread_id,
       start_sequence = CASE WHEN file_turn_evidence.start_sequence IS NULL THEN excluded.start_sequence
         ELSE max(file_turn_evidence.start_sequence, excluded.start_sequence) END,
       workspace_id = excluded.workspace_id,
       workspace_version = excluded.workspace_version,
       workspace_json = CASE WHEN file_turn_evidence.start_sequence IS NULL THEN excluded.workspace_json
         ELSE coalesce(excluded.workspace_json, file_turn_evidence.workspace_json) END`,
  ).run(turnId, threadId, sequence, workspaceId, workspaceVersion, workspaceJson);
}

function upsertTurnCompleted(
  db: Database,
  sequence: number | null,
  threadId: string,
  turnId: string,
  workspaceId: string,
  workspaceVersion: number,
  currentWorkspaceJson: string | null,
  settlement?: TurnCompletionSettlement,
): void {
  const existing = db
    .prepare("SELECT start_sequence, workspace_json FROM file_turn_evidence WHERE turn_id = ?")
    .get(turnId) as { start_sequence: number | null; workspace_json: string | null } | undefined;
  const endWorkspaceJson =
    currentWorkspaceJson !== null &&
    (!existing || existing.start_sequence === null || existing.workspace_json !== currentWorkspaceJson)
      ? currentWorkspaceJson
      : null;
  db.prepare(
    `INSERT INTO file_turn_evidence (
       turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version,
       workspace_json, end_workspace_json, capture_effect_id, capture_settled, settled_capture_version
     ) VALUES (?1, ?2, NULL, ?3, ?4, ?5, NULL, ?6, ?7, ?8, ?9)
     ON CONFLICT(turn_id) DO UPDATE SET
       thread_id = CASE WHEN file_turn_evidence.thread_id = '' THEN excluded.thread_id ELSE file_turn_evidence.thread_id END,
       end_sequence = coalesce(excluded.end_sequence, file_turn_evidence.end_sequence),
       end_workspace_json = coalesce(excluded.end_workspace_json, file_turn_evidence.end_workspace_json),
       capture_effect_id = CASE
         WHEN ?10 = 1 THEN excluded.capture_effect_id
         WHEN excluded.capture_effect_id IS NULL THEN file_turn_evidence.capture_effect_id
         WHEN file_turn_evidence.capture_effect_id IS NULL THEN excluded.capture_effect_id
         ELSE max(file_turn_evidence.capture_effect_id, excluded.capture_effect_id) END,
       capture_settled = CASE WHEN ?10 = 1 THEN 0 ELSE max(file_turn_evidence.capture_settled, excluded.capture_settled) END,
       settled_capture_version = CASE
         WHEN ?10 = 1 THEN NULL
         WHEN excluded.settled_capture_version IS NULL THEN file_turn_evidence.settled_capture_version
         WHEN file_turn_evidence.settled_capture_version IS NULL THEN excluded.settled_capture_version
         ELSE max(file_turn_evidence.settled_capture_version, excluded.settled_capture_version) END`,
  ).run(
    turnId,
    threadId,
    sequence,
    workspaceId,
    workspaceVersion,
    endWorkspaceJson,
    settlement?.effectId ?? null,
    settlement?.settled ?? 0,
    settlement?.settledCaptureVersion ?? null,
    settlement?.explicitUnsettled ? 1 : 0,
  );
}

function upsertActivity(
  db: Database,
  sequence: number,
  kind: "command" | "file_change" | "files_touched",
  threadId: string,
  turnId: string | null,
  itemId: string | null,
  effectId: number | null,
  settled: number,
  detailJson: string,
  workspaceJson: string | null,
  explicitUnsettled = false,
): void {
  db.prepare(
    `INSERT INTO file_activity_evidence (
       sequence, kind, thread_id, turn_id, item_id, effect_id, settled, detail_json, workspace_json
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT(sequence) DO UPDATE SET
       kind = excluded.kind, thread_id = excluded.thread_id, turn_id = excluded.turn_id, item_id = excluded.item_id,
       effect_id = CASE WHEN ?10 = 1 THEN excluded.effect_id ELSE coalesce(file_activity_evidence.effect_id, excluded.effect_id) END,
       settled = CASE WHEN ?10 = 1 THEN 0 ELSE max(file_activity_evidence.settled, excluded.settled) END,
       detail_json = excluded.detail_json,
       workspace_json = coalesce(excluded.workspace_json, file_activity_evidence.workspace_json)`,
  ).run(
    sequence,
    kind,
    threadId,
    turnId,
    itemId,
    effectId,
    settled,
    detailJson,
    workspaceJson,
    explicitUnsettled ? 1 : 0,
  );
}

function prepareUpsertRetiredCapture(db: Database, overwriteEqual: boolean) {
  const cmp = overwriteEqual ? "<=" : "<";
  return db.prepare(
    `INSERT INTO file_turn_evidence (
       turn_id, thread_id, start_sequence, end_sequence, workspace_id, workspace_version,
       workspace_json, retired_capture_version, retired_capture_json
     ) VALUES (?, ?, NULL, NULL, ?, ?, NULL, ?, ?)
     ON CONFLICT(turn_id) DO UPDATE SET
       retired_capture_version = excluded.retired_capture_version,
       retired_capture_json = excluded.retired_capture_json
     WHERE file_turn_evidence.retired_capture_version IS NULL
        OR file_turn_evidence.retired_capture_version ${cmp} excluded.retired_capture_version`,
  );
}

function parseFileChangeDetailFromObj(
  obj: Record<string, unknown>,
  tool: unknown,
): { ok: true; detail: FileChangeDetail } | { ok: false; reason: string } {
  const parsedTool = FileChangeToolSchema.safeParse(tool);
  if (!parsedTool.success) return { ok: false, reason: "invalid file_change tool" };
  if (obj.physicalKeys !== undefined && !isStringArray(obj.physicalKeys)) {
    return { ok: false, reason: "invalid physicalKeys" };
  }
  if (obj.fileVersions !== undefined && !isStringArray(obj.fileVersions)) {
    return { ok: false, reason: "invalid fileVersions" };
  }
  return {
    ok: true,
    detail: {
      tool: parsedTool.data,
      ...(obj.physicalKeys !== undefined ? { physicalKeys: obj.physicalKeys } : {}),
      ...(obj.fileVersions !== undefined ? { fileVersions: obj.fileVersions } : {}),
    },
  };
}

/** Projects `turn.requested` into `file_turn_evidence` inside the event transaction. */
export function projectTurnRequestedEvidence(db: Database, sequence: number, turn: Turn): void {
  const workspace = readLiveWorkspace(db, turn.workspaceId);
  upsertTurnRequested(
    db,
    sequence,
    turn.id,
    turn.threadId,
    turn.workspaceId,
    turn.workspaceVersion,
    workspace ? JSON.stringify(workspace) : null,
  );
}

/** Projects `turn.completed` into `file_turn_evidence` inside the event transaction. */
export function projectTurnCompletedEvidence(db: Database, sequence: number, threadId: string, turnId: string): void {
  const liveTurn = db.prepare("SELECT workspace_id, workspace_version FROM turns WHERE id = ?").get(turnId) as
    | { workspace_id: string; workspace_version: number }
    | undefined;
  const workspace = liveTurn ? readLiveWorkspace(db, liveTurn.workspace_id) : readLiveThreadWorkspace(db, threadId);
  upsertTurnCompleted(
    db,
    sequence,
    threadId,
    turnId,
    liveTurn?.workspace_id ?? workspace?.id ?? "",
    liveTurn?.workspace_version ?? workspace?.version ?? 1,
    workspace ? JSON.stringify(workspace) : null,
  );
}

/** Projects completed `file_change` and all `command` tool calls into `file_activity_evidence`. */
export function projectItemRecordedEvidence(
  db: Database,
  sequence: number,
  payload: Extract<OrchestrationEvent, { type: "item.recorded" }>["payload"],
): void {
  const { item } = payload;
  if (item.kind !== "tool_call") return;
  if (item.tool.kind === "command") {
    const workspaceJson = resolveActivityWorkspaceJson(
      db,
      item.threadId,
      item.turnId,
      readLiveThreadWorkspace(db, item.threadId),
    );
    upsertActivity(db, sequence, "command", item.threadId, item.turnId, item.id, null, 1, "{}", workspaceJson);
    return;
  }
  if (item.tool.kind !== "file_change" || item.status !== "completed") return;
  const workspaceJson = resolveActivityWorkspaceJson(
    db,
    item.threadId,
    item.turnId,
    readLiveThreadWorkspace(db, item.threadId),
  );
  const detail: FileChangeDetail = {
    tool: item.tool,
    ...(payload.physicalKeys !== undefined ? { physicalKeys: payload.physicalKeys } : {}),
    ...(payload.fileVersions !== undefined ? { fileVersions: payload.fileVersions } : {}),
  };
  upsertActivity(
    db,
    sequence,
    "file_change",
    item.threadId,
    item.turnId,
    item.id,
    null,
    0,
    JSON.stringify(detail),
    workspaceJson,
  );
}

/** Projects `files.touched` into `file_activity_evidence`. */
export function projectFilesTouchedEvidence(
  db: Database,
  sequence: number,
  payload: Extract<OrchestrationEvent, { type: "files.touched" }>["payload"],
): void {
  const workspaceJson = resolveActivityWorkspaceJson(
    db,
    payload.threadId,
    payload.turnId,
    readLiveThreadWorkspace(db, payload.threadId),
  );
  const detail: FilesTouchedDetail = {
    source: payload.source,
    paths: payload.paths,
    ...(payload.identities !== undefined ? { identities: payload.identities } : {}),
  };
  upsertActivity(
    db,
    sequence,
    "files_touched",
    payload.threadId,
    payload.turnId,
    null,
    null,
    1,
    JSON.stringify(detail),
    workspaceJson,
  );
}

/**
 * Retires live `turn_change_sets` + `turn_file_changes` into `file_turn_evidence.retired_capture_json`
 * right before `turns` rows are deleted by `thread.deleted` or `thread.rolledBack` (same transaction).
 * Provisional rows created before historical backfill reaches `turn.requested` leave `workspace_json = NULL`.
 */
export function retireTurnCaptures(db: Database, turnIds: readonly string[]): void {
  if (turnIds.length === 0) return;
  const selectTurnSet = db.prepare(
    `SELECT t.id AS turn_id, t.thread_id, t.workspace_id, t.workspace_version,
            s.id AS change_set_id, s.status, s.before_tree, s.after_tree, s.scope_prefix, s.capture_version
     FROM turns t JOIN turn_change_sets s ON s.turn_id = t.id
     WHERE t.id = ? ORDER BY s.capture_version DESC LIMIT 1`,
  );
  const selectFiles = db.prepare(
    `SELECT repo_path, old_repo_path, change_type, peer_touched, tool_evidence, runtime_evidence, after_digest, after_mode
     FROM turn_file_changes WHERE change_set_id = ? ORDER BY rowid`,
  );
  const upsertRetired = prepareUpsertRetiredCapture(db, true);

  for (const turnId of turnIds) {
    const row = selectTurnSet.get(turnId) as
      | {
          turn_id: string;
          thread_id: string;
          workspace_id: string;
          workspace_version: number;
          change_set_id: string;
          status: TurnChangeSet["status"];
          before_tree: string | null;
          after_tree: string | null;
          scope_prefix: string;
          capture_version: number;
        }
      | undefined;
    if (!row) continue;
    const fileRows = selectFiles.all(row.change_set_id) as Array<{
      repo_path: string;
      old_repo_path: string | null;
      change_type: TurnFileChange["changeType"];
      peer_touched: number;
      tool_evidence: string;
      runtime_evidence: string;
      after_digest: string | null;
      after_mode: TurnFileChange["afterMode"];
    }>;
    const evidence: PeerCaptureEvidence = {
      status: row.status,
      beforeTree: row.before_tree,
      afterTree: row.after_tree,
      scopePrefix: row.scope_prefix,
      captureVersion: row.capture_version,
      files: fileRows.map((f) => {
        const runtime = JSON.parse(f.runtime_evidence) as {
          physicalKey?: string | null;
          oldPhysicalKey?: string | null;
        };
        const tools = JSON.parse(f.tool_evidence) as unknown[];
        return {
          repoPath: f.repo_path,
          oldRepoPath: f.old_repo_path,
          changeType: f.change_type,
          peerTouched: f.peer_touched === 1,
          hasToolEvidence: Array.isArray(tools) && tools.length > 0,
          afterDigest: f.after_digest,
          afterMode: f.after_mode,
          physicalKey: runtime.physicalKey ?? null,
          oldPhysicalKey: runtime.oldPhysicalKey ?? null,
        };
      }),
    };
    upsertRetired.run(
      row.turn_id,
      row.thread_id,
      row.workspace_id,
      row.workspace_version,
      row.capture_version,
      JSON.stringify(evidence),
    );
  }
}

/** Clears both file evidence tables and any pending backfill cursor during `data.clear`. */
export function clearFileEvidence(db: Database): void {
  db.exec("DELETE FROM file_turn_evidence; DELETE FROM file_activity_evidence;");
  db.prepare("DELETE FROM host_meta WHERE key = ?").run(FILE_EVIDENCE_BACKFILL_META_KEY);
  backfillContexts.delete(db);
}

/** Links an enqueued file effect's `outbox.id` onto the corresponding evidence row in the same transaction. */
export function linkFileEffect(
  db: Database,
  effectId: number,
  kind: string,
  payload: unknown,
  sourceSequence: number,
): void {
  if (kind === TURN_TOUCHES_EFFECT) {
    const turnId = isPlainObject(payload) ? payload.turnId : undefined;
    if (!isNonEmptyString(turnId)) return;
    db.prepare(
      `UPDATE file_turn_evidence
       SET capture_settled = CASE WHEN capture_effect_id IS NULL OR capture_effect_id < ?1 THEN 0 ELSE capture_settled END,
           capture_effect_id = ?1
       WHERE turn_id = ?2 AND (capture_effect_id IS NULL OR capture_effect_id <= ?1)`,
    ).run(effectId, turnId);
    return;
  }
  if (kind === TOOL_TOUCHES_EFFECT) {
    db.prepare(
      `UPDATE file_activity_evidence
       SET settled = CASE WHEN effect_id IS NULL OR effect_id < ?1 THEN 0 ELSE settled END, effect_id = ?1
       WHERE sequence = ?2 AND kind = 'file_change' AND (effect_id IS NULL OR effect_id <= ?1)`,
    ).run(effectId, sourceSequence);
  }
}

/** Clears durable settlement if a file effect transitions to terminal `failed` in `EffectWorker`. */
export function markFileEffectFailed(db: Database, row: FileEffectSettlementRow): void {
  if (row.kind === TURN_TOUCHES_EFFECT) {
    const parsed = parseTurnTouchesPayload(row.payload);
    if (parsed.valid) {
      db.prepare(
        `UPDATE file_turn_evidence SET capture_settled = 0, settled_capture_version = NULL
         WHERE turn_id = ? AND (capture_effect_id = ? OR settled_capture_version = ? OR (? IS NOT NULL AND end_sequence = ?))`,
      ).run(parsed.turnId, row.id, row.id, row.source_sequence, row.source_sequence);
    } else if (row.source_sequence !== null) {
      db.prepare(
        "UPDATE file_turn_evidence SET capture_settled = 0, settled_capture_version = NULL WHERE end_sequence = ?",
      ).run(row.source_sequence);
    }
    return;
  }
  if (row.kind === TOOL_TOUCHES_EFFECT) {
    const parsed = parseToolTouchesPayload(row.payload);
    const itemId = parsed.valid ? parsed.itemId : null;
    db.prepare(
      `UPDATE file_activity_evidence SET settled = 0
       WHERE effect_id = ? OR (? IS NOT NULL AND sequence = ? AND kind = 'file_change')
          OR (? IS NOT NULL AND item_id = ? AND kind = 'file_change')`,
    ).run(row.id, row.source_sequence, row.source_sequence, itemId, itemId);
  }
}

/**
 * Records durable settlement of a file effect inside `EffectWorker`'s commit transaction
 * (immediately alongside `UPDATE outbox SET status = 'done'`). Evaluates all sibling outbox rows via
 * `evaluateTurnOutboxRows` / `evaluateToolOutboxRows` so invalid/mismatched/pending/failed siblings
 * block settlement and out-of-order completion preserves the highest valid `capture: true` version.
 */
export function markFileEffectSettled(db: Database, row: FileEffectSettlementRow): void {
  if (row.kind === TURN_TOUCHES_EFFECT) {
    const parsed = parseTurnTouchesPayload(row.payload);
    if (!parsed.valid) return;
    const { turnId } = parsed;
    const existing = db
      .prepare("SELECT end_sequence, capture_effect_id, capture_settled FROM file_turn_evidence WHERE turn_id = ?")
      .get(turnId) as
      | { end_sequence: number | null; capture_effect_id: number | null; capture_settled: number }
      | undefined;

    const siblings = selectSiblingFileOutboxRows(
      db,
      TURN_TOUCHES_EFFECT,
      "turnId",
      [
        row.id,
        ...(existing?.capture_effect_id !== null && existing?.capture_effect_id !== undefined
          ? [existing.capture_effect_id]
          : []),
      ],
      [
        ...(row.source_sequence !== null ? [row.source_sequence] : []),
        ...(existing?.end_sequence !== null && existing?.end_sequence !== undefined ? [existing.end_sequence] : []),
      ],
      turnId,
    );
    if (
      existing &&
      existing.capture_effect_id !== null &&
      existing.capture_settled === 0 &&
      !siblings.some((r) => r.id === existing.capture_effect_id)
    ) {
      return;
    }

    const settlement = evaluateTurnOutboxRows(siblings, turnId);
    if (settlement.settled !== 1) return;

    if (existing) {
      db.prepare(
        `UPDATE file_turn_evidence
         SET capture_effect_id = CASE WHEN capture_effect_id IS NULL THEN ?1 ELSE max(capture_effect_id, ?1) END,
             capture_settled = 1,
             settled_capture_version = CASE
               WHEN ?2 IS NOT NULL AND (settled_capture_version IS NULL OR settled_capture_version < ?2) THEN ?2
               ELSE settled_capture_version END
         WHERE turn_id = ?3`,
      ).run(settlement.effectId, settlement.settledCaptureVersion, turnId);
      return;
    }

    const liveTurn = db
      .prepare("SELECT thread_id, workspace_id, workspace_version FROM turns WHERE id = ?")
      .get(turnId) as { thread_id: string; workspace_id: string; workspace_version: number } | undefined;
    let threadId = liveTurn?.thread_id ?? null;
    let endSequence: number | null = null;
    if (row.source_sequence !== null) {
      const ev = db
        .prepare("SELECT sequence, type, payload FROM events WHERE sequence = ?")
        .get(row.source_sequence) as { sequence: number; type: string; payload: string } | undefined;
      if (ev?.type === "turn.completed") {
        endSequence = ev.sequence;
        if (!threadId) {
          const evObj = parseJsonRecord(ev.payload);
          if (isNonEmptyString(evObj?.threadId)) threadId = evObj.threadId;
        }
      }
    }
    if (!threadId) return;
    upsertTurnCompleted(
      db,
      endSequence,
      threadId,
      turnId,
      liveTurn?.workspace_id ?? "",
      liveTurn?.workspace_version ?? 1,
      null,
      settlement,
    );
    return;
  }

  if (row.kind === TOOL_TOUCHES_EFFECT) {
    const parsed = parseToolTouchesPayload(row.payload);
    if (!parsed.valid) return;
    const { itemId } = parsed;
    const existingRows = db
      .prepare(
        `SELECT sequence, item_id, effect_id, settled FROM file_activity_evidence
         WHERE kind = 'file_change' AND (
           item_id = ?1
           OR (?2 IS NOT NULL AND sequence = ?2)
           OR effect_id = ?3
         )`,
      )
      .all(itemId, row.source_sequence, row.id) as Array<{
      sequence: number;
      item_id: string | null;
      effect_id: number | null;
      settled: number;
    }>;

    if (existingRows.some((ex) => ex.sequence === row.source_sequence && ex.item_id !== itemId)) return;
    const matchedRows = existingRows.filter((ex) => ex.item_id === itemId);

    const siblings = selectSiblingFileOutboxRows(
      db,
      TOOL_TOUCHES_EFFECT,
      "itemId",
      [row.id, ...matchedRows.flatMap((ex) => (ex.effect_id !== null ? [ex.effect_id] : []))],
      [...(row.source_sequence !== null ? [row.source_sequence] : []), ...matchedRows.map((ex) => ex.sequence)],
      itemId,
    );

    const settlement = evaluateToolOutboxRows(siblings, itemId);
    if (settlement.settled !== 1) return;

    if (matchedRows.length > 0) {
      const siblingIds = new Set(siblings.map((r) => r.id));
      const updateStmt = db.prepare(
        `UPDATE file_activity_evidence
         SET effect_id = CASE WHEN effect_id IS NULL THEN ?1 ELSE max(effect_id, ?1) END, settled = 1
         WHERE sequence = ?2`,
      );
      for (const ex of matchedRows) {
        if (ex.effect_id !== null && ex.settled === 0 && !siblingIds.has(ex.effect_id)) continue;
        updateStmt.run(settlement.effectId, ex.sequence);
      }
      return;
    }

    if (row.source_sequence === null) return;
    const ev = db.prepare("SELECT sequence, type, payload FROM events WHERE sequence = ?").get(row.source_sequence) as
      | { sequence: number; type: string; payload: string }
      | undefined;
    if (ev?.type !== "item.recorded") return;
    const evObj = parseJsonRecord(ev.payload);
    const item = evObj && isPlainObject(evObj.item) ? evObj.item : null;
    if (
      !item ||
      item.id !== itemId ||
      item.kind !== "tool_call" ||
      item.status !== "completed" ||
      !isNonEmptyString(item.threadId) ||
      !isNonEmptyString(item.turnId)
    ) {
      return;
    }
    const detail = parseFileChangeDetailFromObj(evObj!, item.tool);
    if (!detail.ok) return;
    upsertActivity(
      db,
      ev.sequence,
      "file_change",
      item.threadId,
      item.turnId,
      itemId,
      settlement.effectId,
      1,
      JSON.stringify(detail.detail),
      null,
    );
  }
}

export function resolveRecordSettlement(row: {
  settled_flag: number;
  effect_id: number | null;
  bound_outbox_exists: number;
  has_failed: number;
  pending_seq_id: number | null;
  pending_target_id: number | null;
  pending_bound_id: number | null;
  has_done: number;
}): { settled: boolean; pendingId: number | null } {
  const pendingIds = [row.pending_seq_id, row.pending_target_id, row.pending_bound_id].filter(
    (id): id is number => id !== null,
  );
  const pendingId = pendingIds.length > 0 ? Math.min(...pendingIds) : null;
  const boundMissingUnsettled = row.effect_id !== null && row.bound_outbox_exists === 0 && row.settled_flag === 0;
  return {
    settled:
      row.has_failed === 0 &&
      pendingId === null &&
      !boundMissingUnsettled &&
      (row.has_done === 1 || row.settled_flag === 1),
    pendingId: row.has_failed === 0 ? pendingId : null,
  };
}

/** Reads `restoreRecords` purely from `file_turn_evidence` + `file_activity_evidence` (+ live `outbox` status). */
export function readRestoreRecords(
  db: Database,
  firstTurnId: string,
  { includeCommands = false } = {},
): RestoreRecord[] {
  const start = db.prepare("SELECT start_sequence FROM file_turn_evidence WHERE turn_id = ?").get(firstTurnId) as
    | { start_sequence: number | null }
    | undefined;
  if (typeof start?.start_sequence !== "number") throw new Error(`missing turn.requested for ${firstTurnId}`);

  const rows = db
    .prepare(
      `SELECT sequence, record_kind, thread_id, turn_id, item_id, detail_json,
              settled_flag, effect_id, bound_outbox_exists,
              has_failed, pending_seq_id, pending_target_id, pending_bound_id, has_done
       FROM (
         SELECT t.end_sequence AS sequence, 'turn_completed' AS record_kind, t.thread_id, t.turn_id,
                NULL AS item_id, NULL AS detail_json, t.capture_settled AS settled_flag, t.capture_effect_id AS effect_id,
                CASE WHEN oe.id IS NOT NULL THEN 1 ELSE 0 END AS bound_outbox_exists,
                ${outboxStatusColumnsSql(TURN_TOUCHES_EFFECT, "turnId", "t.end_sequence", "t.turn_id")}
         FROM file_turn_evidence t
         LEFT JOIN outbox oe ON oe.id = t.capture_effect_id
         WHERE t.end_sequence IS NOT NULL AND t.end_sequence >= ?1

         UNION ALL

         SELECT a.sequence, a.kind AS record_kind, a.thread_id, a.turn_id, a.item_id, a.detail_json,
                a.settled AS settled_flag, a.effect_id,
                CASE WHEN a.kind = 'file_change' AND oe.id IS NOT NULL THEN 1 ELSE 0 END AS bound_outbox_exists,
                ${outboxStatusColumnsSql(TOOL_TOUCHES_EFFECT, "itemId", "a.sequence", "a.item_id", "a.kind = 'file_change'")}
         FROM file_activity_evidence a
         LEFT JOIN outbox oe ON a.kind = 'file_change' AND oe.id = a.effect_id
         WHERE a.sequence >= ?1 AND (?2 = 1 OR a.kind <> 'command')
       )
       ORDER BY sequence ASC`,
    )
    .all(start.start_sequence, Number(includeCommands)) as Array<{
    sequence: number;
    record_kind: "turn_completed" | "command" | "file_change" | "files_touched";
    thread_id: string;
    turn_id: string | null;
    item_id: string | null;
    detail_json: string | null;
    settled_flag: number;
    effect_id: number | null;
    bound_outbox_exists: number;
    has_failed: number;
    pending_seq_id: number | null;
    pending_target_id: number | null;
    pending_bound_id: number | null;
    has_done: number;
  }>;

  return rows.map((row): RestoreRecord => {
    if (row.record_kind === "turn_completed") {
      if (row.turn_id === null) throw new Error(`corrupt file_turn_evidence row at sequence ${row.sequence}`);
      return {
        sequence: row.sequence,
        ...resolveRecordSettlement(row),
        source: { type: "turn.completed", payload: { threadId: row.thread_id, turnId: row.turn_id } },
      };
    }
    if (row.record_kind === "files_touched") {
      const detail = JSON.parse(row.detail_json ?? "{}") as FilesTouchedDetail;
      return {
        sequence: row.sequence,
        settled: true,
        pendingId: null,
        source: {
          type: "files.touched",
          payload: {
            threadId: row.thread_id,
            turnId: row.turn_id,
            ...(detail.source !== undefined ? { source: detail.source } : {}),
            paths: detail.paths,
            ...(detail.identities !== undefined ? { identities: detail.identities } : {}),
          },
        },
      };
    }
    if (row.turn_id === null || row.item_id === null) {
      throw new Error(`corrupt file_activity_evidence row at sequence ${row.sequence}`);
    }
    if (row.record_kind === "command") {
      return {
        sequence: row.sequence,
        settled: false,
        pendingId: null,
        source: {
          type: "item.recorded",
          payload: {
            item: {
              id: row.item_id,
              threadId: row.thread_id,
              turnId: row.turn_id,
              kind: "tool_call",
              status: "completed",
              tool: { kind: "command" },
            },
          },
        },
      };
    }
    const detail = JSON.parse(row.detail_json ?? "{}") as FileChangeDetail;
    return {
      sequence: row.sequence,
      ...resolveRecordSettlement(row),
      source: {
        type: "item.recorded",
        payload: {
          item: {
            id: row.item_id,
            threadId: row.thread_id,
            turnId: row.turn_id,
            kind: "tool_call",
            status: "completed",
            tool: detail.tool,
          },
          ...(detail.physicalKeys !== undefined ? { physicalKeys: detail.physicalKeys } : {}),
          ...(detail.fileVersions !== undefined ? { fileVersions: detail.fileVersions } : {}),
        },
      },
    };
  });
}

/**
 * Checks whether awaited file touch/capture effect ids are `done`, still `pending`, or `failed`.
 * Recognizes durable settlement in `file_turn_evidence` / `file_activity_evidence` for pruned `done` outbox rows.
 */
export function readRestoreTouchState(db: Database, ids: readonly number[]): "pending" | "failed" | "done" {
  if (ids.length === 0) return "done";
  const rows = db
    .prepare(
      `SELECT o.status AS outbox_status,
         CASE
           WHEN o.status IS NOT NULL THEN 0
           WHEN EXISTS (
             SELECT 1 FROM file_turn_evidence t
             WHERE t.capture_settled = 1 AND (t.capture_effect_id = ids.value OR t.settled_capture_version = ids.value)
           ) THEN 1
           WHEN EXISTS (
             SELECT 1 FROM file_activity_evidence a WHERE a.settled = 1 AND a.effect_id = ids.value
           ) THEN 1
           ELSE 0
         END AS durably_settled
       FROM json_each(?) AS ids
       LEFT JOIN outbox o ON o.id = ids.value
       WHERE o.status IS NOT 'done'`,
    )
    .all(JSON.stringify(ids)) as Array<{ outbox_status: string | null; durably_settled: number }>;

  let hasPending = false;
  for (const row of rows) {
    if (row.outbox_status === "pending") {
      hasPending = true;
      continue;
    }
    if (row.outbox_status === null && row.durably_settled === 1) continue;
    return "failed";
  }
  return hasPending ? "pending" : "done";
}

/**
 * Resolves a deleted conversation's workspace snapshot at or before `sequence` from file evidence tables.
 * Every `file_turn_evidence.start_sequence <= sequence` participates even when `workspace_json IS NULL`,
 * so a later turn with an unknown workspace never falls back to an earlier turn's stale snapshot.
 */
export function readFormerWorkspace(db: Database, threadId: string, sequence: number): Workspace | undefined {
  const row = db
    .prepare(
      `SELECT workspace_json FROM (
         SELECT start_sequence AS seq, 1 AS pri, workspace_json FROM file_turn_evidence
         WHERE thread_id = ?1 AND start_sequence IS NOT NULL AND start_sequence <= ?2
         UNION ALL
         SELECT sequence AS seq, 2 AS pri, workspace_json FROM file_activity_evidence
         WHERE thread_id = ?1 AND sequence <= ?2 AND workspace_json IS NOT NULL
         UNION ALL
         SELECT end_sequence AS seq, 3 AS pri, end_workspace_json AS workspace_json FROM file_turn_evidence
         WHERE thread_id = ?1 AND end_sequence IS NOT NULL AND end_sequence <= ?2 AND end_workspace_json IS NOT NULL
       )
       ORDER BY seq DESC, pri DESC LIMIT 1`,
    )
    .get(threadId, sequence) as { workspace_json: string | null } | undefined;
  return row?.workspace_json ? Workspace.parse(JSON.parse(row.workspace_json)) : undefined;
}

/** Reads retired `PeerCaptureEvidence` for a deleted or rolled-back turn from `file_turn_evidence`. */
export function readRetiredPeerCapture(db: Database, turnId: string): PeerCaptureEvidence | undefined {
  const row = db.prepare("SELECT retired_capture_json FROM file_turn_evidence WHERE turn_id = ?").get(turnId) as
    | { retired_capture_json: string | null }
    | undefined;
  return row?.retired_capture_json ? PeerCaptureEvidenceSchema.parse(JSON.parse(row.retired_capture_json)) : undefined;
}

/** Lightweight capture header + `hasFiles` + `effectDone` using durable `file_turn_evidence` settlement. */
export function readTurnCaptureSummaryFromEvidence(
  db: Database,
  turnId: string,
): { set: TurnChangeSet; hasFiles: boolean; effectDone: boolean } | undefined {
  const nonSettled = nonSettledOutboxRowSql("ox", TURN_TOUCHES_EFFECT, "turnId", "s.turn_id");
  const turnTarget = outboxTargetIdExpr("ox", "turnId");
  const row = db
    .prepare(
      `SELECT ${TURN_CHANGE_SET_COLUMNS},
         EXISTS (SELECT 1 FROM turn_file_changes f WHERE f.change_set_id = s.id) AS hasFiles,
         (
           (
             EXISTS (
               SELECT 1 FROM outbox o
               WHERE o.id = s.capture_version AND o.kind = '${TURN_TOUCHES_EFFECT}' AND o.status = 'done'
                 AND ${validOutboxPayloadSql("o", "turnId", "s.turn_id")} AND ${validOutboxCaptureSql("o")}
             )
             OR (e.capture_settled = 1 AND e.settled_capture_version = s.capture_version)
           )
           AND NOT EXISTS (SELECT 1 FROM outbox ox WHERE ox.id = s.capture_version AND ${nonSettled})
           AND NOT EXISTS (
             SELECT 1 FROM outbox ox
             WHERE e.capture_effect_id IS NOT NULL AND ox.id = e.capture_effect_id AND ${nonSettled}
           )
           AND NOT EXISTS (
             SELECT 1 FROM outbox ox
             WHERE e.end_sequence IS NOT NULL AND ox.kind = '${TURN_TOUCHES_EFFECT}'
               AND ox.source_sequence = e.end_sequence AND ${nonSettled}
           )
           AND NOT EXISTS (
             SELECT 1 FROM outbox ox
             WHERE ox.kind = '${TURN_TOUCHES_EFFECT}' AND ${turnTarget} = s.turn_id AND ${nonSettled}
           )
         ) AS effectDone
       FROM turn_change_sets s
       LEFT JOIN file_turn_evidence e ON e.turn_id = s.turn_id
       WHERE s.turn_id = ?
       ORDER BY s.capture_version DESC LIMIT 1`,
    )
    .get(turnId);
  if (!row) return undefined;
  const { hasFiles, effectDone, ...set } = row;
  return {
    set: TurnChangeSet.parse({ ...set, complete: !!set.complete }),
    hasFiles: !!hasFiles,
    effectDone: !!effectDone,
  };
}

function parseJsonObject(eventType: string, sequence: number, raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FileEvidenceBackfillCorruptionError(eventType, sequence, "invalid JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new FileEvidenceBackfillCorruptionError(eventType, sequence, "payload must be a JSON object");
  }
  return parsed;
}

function normalizeHistoricalWorkspace(raw: unknown): Workspace | null {
  if (!isPlainObject(raw)) return null;
  const parsed = Workspace.safeParse({ checkoutId: null, managed: false, deliveryState: "active", ...raw });
  return parsed.success ? parsed.data : null;
}

function observeMetadataEvent(
  ctx: BackfillContext,
  type: string,
  obj: Record<string, unknown>,
  sequence: number,
): void {
  if (type === "workspace.created" || type === "workspace.updated") {
    const ws = normalizeHistoricalWorkspace(obj.workspace);
    if (!ws) throw new FileEvidenceBackfillCorruptionError(type, sequence, "invalid workspace payload");
    const prev = ctx.workspaces.get(ws.id);
    if (!prev || ws.version >= prev.version) ctx.workspaces.set(ws.id, ws);
    return;
  }
  if (type === "thread.created" || type === "thread.sideOpened" || type === "thread.forked") {
    const thread = obj.thread;
    if (!isPlainObject(thread) || !isNonEmptyString(thread.id)) {
      throw new FileEvidenceBackfillCorruptionError(type, sequence, "invalid thread payload");
    }
    let workspaceId: string;
    if (typeof thread.workspaceId === "string") {
      workspaceId = thread.workspaceId;
    } else {
      try {
        workspaceId = legacyWorkspaceId(thread.projectId, thread.rootThreadId ?? thread.id);
      } catch {
        throw new FileEvidenceBackfillCorruptionError(type, sequence, "invalid legacy workspace binding");
      }
    }
    ctx.threadWorkspaces.set(thread.id, workspaceId);
  }
}

/** Resolves a historical workspace strictly from events at `sequence <= current`; never reads live tables. */
function resolveBackfillWorkspace(
  ctx: BackfillContext,
  threadId: string,
  explicitWorkspaceId?: string,
): Workspace | null {
  const workspaceId = explicitWorkspaceId || ctx.threadWorkspaces.get(threadId) || "";
  return workspaceId ? (ctx.workspaces.get(workspaceId) ?? null) : null;
}

function finishFileEvidenceBackfill(db: Database): void {
  db.prepare("DELETE FROM host_meta WHERE key = ?").run(FILE_EVIDENCE_BACKFILL_META_KEY);
  const events = new EventStore(db);
  events.advanceReplayFloor(events.headSequence());
  backfillContexts.delete(db);
}

/**
 * Backfills up to `batchSize` historical events into `file_turn_evidence` and `file_activity_evidence`
 * in a single resumable transaction. Advances `file_evidence_backfill` in `host_meta`, atomically removes
 * the marker and advances `events_replay_floor` to `head` on completion, bounds cold-cache recovery to
 * `batchSize` rows per step, and throws `FileEvidenceBackfillCorruptionError` without advancing on corruption.
 */
export function runFileEvidenceBackfillStep(db: Database, batchSize = DEFAULT_BATCH_SIZE): boolean {
  try {
    return transaction(db, () => {
      const state = readFileEvidenceBackfillCursor(db);
      if (!state) {
        backfillContexts.delete(db);
        return false;
      }
      if (state.cursor >= state.target) {
        finishFileEvidenceBackfill(db);
        return false;
      }

      const limit = Math.max(1, Math.floor(batchSize));
      let ctx = backfillContexts.get(db);
      if (!ctx || ctx.loadedThrough > state.cursor) {
        ctx = { loadedThrough: 0, workspaces: new Map(), threadWorkspaces: new Map() };
      }
      if (ctx.loadedThrough < state.cursor) {
        const metaBatch = db
          .prepare(
            `SELECT sequence, type,
               CASE WHEN type IN ('workspace.created','workspace.updated','thread.created','thread.sideOpened','thread.forked')
                 THEN payload ELSE NULL END AS payload
             FROM events WHERE sequence > ? AND sequence <= ? ORDER BY sequence ASC LIMIT ?`,
          )
          .all(ctx.loadedThrough, state.cursor, limit) as Array<{
          sequence: number;
          type: string;
          payload: string | null;
        }>;
        for (const row of metaBatch) {
          if (row.payload !== null) {
            observeMetadataEvent(ctx, row.type, parseJsonObject(row.type, row.sequence, row.payload), row.sequence);
          }
        }
        ctx.loadedThrough =
          metaBatch.length === 0 || metaBatch.length < limit ? state.cursor : metaBatch.at(-1)!.sequence;
        backfillContexts.set(db, ctx);
        return true;
      }

      const batch = db
        .prepare(
          `SELECT sequence, type,
             CASE
               WHEN type IN (
                 'workspace.created','workspace.updated','thread.created','thread.sideOpened','thread.forked',
                 'turn.requested','turn.completed','files.touched','files.turnCaptured'
               ) THEN payload
               WHEN type = 'item.recorded' THEN CASE
                 WHEN NOT json_valid(payload) THEN payload
                 WHEN json_type(payload, '$.item') IS NOT 'object' THEN payload
                 WHEN json_type(payload, '$.item.tool') IS 'object'
                      AND json_extract(payload, '$.item.tool.kind') IN ('file_change', 'command') THEN payload
                 WHEN json_extract(payload, '$.item.kind') IS 'tool_call'
                      AND json_type(payload, '$.item.tool') IS NOT 'object' THEN payload
                 ELSE NULL
               END
               ELSE NULL
             END AS payload
           FROM events WHERE sequence > ? AND sequence <= ? ORDER BY sequence ASC LIMIT ?`,
        )
        .all(state.cursor, state.target, limit) as Array<{ sequence: number; type: string; payload: string | null }>;

      if (batch.length === 0) {
        finishFileEvidenceBackfill(db);
        return false;
      }

      const stmtLiveTurnExists = db.prepare("SELECT 1 FROM turns WHERE id = ?");
      const stmtUpsertRetiredBackfill = prepareUpsertRetiredCapture(db, false);

      for (const row of batch) {
        if (row.payload === null) continue;
        const obj = parseJsonObject(row.type, row.sequence, row.payload);

        switch (row.type) {
          case "workspace.created":
          case "workspace.updated":
          case "thread.created":
          case "thread.sideOpened":
          case "thread.forked":
            observeMetadataEvent(ctx, row.type, obj, row.sequence);
            break;

          case "turn.requested": {
            const turn = obj.turn;
            if (!isPlainObject(turn) || !isNonEmptyString(turn.id) || !isNonEmptyString(turn.threadId)) {
              throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "invalid turn payload");
            }
            const workspaceId =
              typeof turn.workspaceId === "string" ? turn.workspaceId : (ctx.threadWorkspaces.get(turn.threadId) ?? "");
            const workspaceVersion =
              typeof turn.workspaceVersion === "number" &&
              Number.isSafeInteger(turn.workspaceVersion) &&
              turn.workspaceVersion >= 1
                ? turn.workspaceVersion
                : 1;
            const workspace = resolveBackfillWorkspace(ctx, turn.threadId, workspaceId);
            upsertTurnRequested(
              db,
              row.sequence,
              turn.id,
              turn.threadId,
              workspaceId,
              workspaceVersion,
              workspace ? JSON.stringify(workspace) : null,
            );
            break;
          }

          case "turn.completed": {
            if (!isNonEmptyString(obj.turnId) || !isNonEmptyString(obj.threadId)) {
              throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "missing turnId or threadId");
            }
            const workspace = resolveBackfillWorkspace(ctx, obj.threadId);
            const settlement = evaluateTurnOutboxRows(
              selectSiblingFileOutboxRows(db, TURN_TOUCHES_EFFECT, "turnId", [], [row.sequence], obj.turnId),
              obj.turnId,
            );
            if (settlement.corrupt) {
              throw new FileEvidenceBackfillCorruptionError(
                row.type,
                row.sequence,
                "invalid or mismatched files.turnTouches outbox row",
              );
            }
            upsertTurnCompleted(
              db,
              row.sequence,
              obj.threadId,
              obj.turnId,
              workspace?.id ?? ctx.threadWorkspaces.get(obj.threadId) ?? "",
              workspace?.version ?? 1,
              workspace ? JSON.stringify(workspace) : null,
              settlement,
            );
            break;
          }

          case "item.recorded": {
            const item = obj.item;
            if (!isPlainObject(item)) {
              throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "missing item object");
            }
            const tool = isPlainObject(item.tool) ? item.tool : null;
            if (!tool) {
              if (item.kind === "tool_call") {
                throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "missing tool object");
              }
              break;
            }
            const toolKind = tool.kind;
            if (toolKind !== "file_change" && toolKind !== "command") break;
            if (item.kind !== "tool_call") {
              throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "invalid tool_call item kind");
            }
            if (!isNonEmptyString(item.id) || !isNonEmptyString(item.threadId) || !isNonEmptyString(item.turnId)) {
              throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "missing item identifiers");
            }
            if (!ToolItemStatus.safeParse(item.status).success) {
              throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "invalid tool_call status");
            }
            if (toolKind === "command") {
              if (
                typeof tool.command !== "string" ||
                (tool.cwd !== undefined && tool.cwd !== null && typeof tool.cwd !== "string")
              ) {
                throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "invalid command tool");
              }
              const workspaceJson = resolveActivityWorkspaceJson(
                db,
                item.threadId,
                item.turnId,
                resolveBackfillWorkspace(ctx, item.threadId),
              );
              upsertActivity(
                db,
                row.sequence,
                "command",
                item.threadId,
                item.turnId,
                item.id,
                null,
                1,
                "{}",
                workspaceJson,
              );
              break;
            }
            const detail = parseFileChangeDetailFromObj(obj, tool);
            if (!detail.ok) {
              throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, detail.reason);
            }
            if (item.status !== "completed") break;
            const workspaceJson = resolveActivityWorkspaceJson(
              db,
              item.threadId,
              item.turnId,
              resolveBackfillWorkspace(ctx, item.threadId),
            );
            const settlement = evaluateToolOutboxRows(
              selectSiblingFileOutboxRows(db, TOOL_TOUCHES_EFFECT, "itemId", [], [row.sequence], item.id),
              item.id,
            );
            if (settlement.corrupt) {
              throw new FileEvidenceBackfillCorruptionError(
                row.type,
                row.sequence,
                "invalid or mismatched files.toolTouches outbox row",
              );
            }
            upsertActivity(
              db,
              row.sequence,
              "file_change",
              item.threadId,
              item.turnId,
              item.id,
              settlement.effectId,
              settlement.settled,
              JSON.stringify(detail.detail),
              workspaceJson,
              settlement.explicitUnsettled,
            );
            break;
          }

          case "files.touched": {
            if (!isNonEmptyString(obj.threadId) || !isStringArray(obj.paths)) {
              throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "invalid threadId or paths");
            }
            let identities: FileIdentity[] | undefined;
            if (obj.identities !== undefined) {
              const parsedIdentities = z.array(FileIdentity).safeParse(obj.identities);
              if (!parsedIdentities.success) {
                throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "invalid identities");
              }
              identities = parsedIdentities.data;
            }
            const turnId = typeof obj.turnId === "string" ? obj.turnId : null;
            const workspaceJson = resolveActivityWorkspaceJson(
              db,
              obj.threadId,
              turnId,
              resolveBackfillWorkspace(ctx, obj.threadId),
            );
            // Preserve `files.touched` even when `source` is missing or an unknown legacy string so `restoreSafety`
            // keeps consuming `paths`/`identities` while `capture.ts` (`source === "tool"`) never false-matches.
            const source = typeof obj.source === "string" ? obj.source : undefined;
            const detail: FilesTouchedDetail = {
              ...(source !== undefined ? { source } : {}),
              paths: obj.paths,
              ...(identities !== undefined ? { identities } : {}),
            };
            upsertActivity(
              db,
              row.sequence,
              "files_touched",
              obj.threadId,
              turnId,
              null,
              null,
              1,
              JSON.stringify(detail),
              workspaceJson,
            );
            break;
          }

          case "files.turnCaptured": {
            const capture = TurnCapture.safeParse(obj);
            if (!capture.success) {
              throw new FileEvidenceBackfillCorruptionError(row.type, row.sequence, "invalid TurnCapture payload");
            }
            if (stmtLiveTurnExists.get(capture.data.set.turnId) !== undefined) break;
            stmtUpsertRetiredBackfill.run(
              capture.data.set.turnId,
              "",
              capture.data.set.workspaceId,
              capture.data.set.workspaceVersion,
              capture.data.set.captureVersion,
              JSON.stringify(toPeerCaptureEvidence(capture.data)),
            );
            break;
          }
        }
      }

      const lastSeq = batch.at(-1)!.sequence;
      ctx.loadedThrough = lastSeq;
      if (lastSeq >= state.target || batch.length < limit) {
        finishFileEvidenceBackfill(db);
        return false;
      }
      backfillContexts.set(db, ctx);
      db.prepare(
        `INSERT INTO host_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(FILE_EVIDENCE_BACKFILL_META_KEY, JSON.stringify({ cursor: lastSeq, target: state.target }));
      return true;
    });
  } catch (error) {
    backfillContexts.delete(db);
    throw error;
  }
}

/**
 * Schedules resumable post-startup backfill chunks after Host startup completes.
 * Yields while restores run, throttles during active turns, retries transient DB failures with exponential
 * backoff, and halts permanently on `FileEvidenceBackfillCorruptionError`.
 */
export function startFileEvidenceBackfill(
  db: Database,
  log: Log,
  options?: FileEvidenceBackfillOptions | (() => void),
): () => void {
  if (isFileEvidenceReady(db)) return () => {};
  const opts: FileEvidenceBackfillOptions = typeof options === "function" ? { onComplete: options } : (options ?? {});
  const initialDelayMs = opts.initialDelayMs ?? INITIAL_DELAY_MS;
  const chunkDelayMs = opts.chunkDelayMs ?? CHUNK_DELAY_MS;
  const busyChunkDelayMs = opts.busyChunkDelayMs ?? BUSY_CHUNK_DELAY_MS;
  const restoringRetryDelayMs = opts.restoringRetryDelayMs ?? RESTORING_RETRY_DELAY_MS;
  const initialRetryDelayMs = opts.initialRetryDelayMs ?? INITIAL_RETRY_DELAY_MS;
  const maxRetryDelayMs = opts.maxRetryDelayMs ?? MAX_RETRY_DELAY_MS;
  const errorLogCooldownMs = opts.errorLogCooldownMs ?? ERROR_LOG_COOLDOWN_MS;
  const now = opts.now ?? Date.now;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveErrors = 0;
  let lastErrorLogAt = -Infinity;

  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      if (opts.isRestoring?.()) {
        schedule(restoringRetryDelayMs);
        return;
      }
      try {
        const more = runFileEvidenceBackfillStep(db, opts.batchSize);
        consecutiveErrors = 0;
        if (stopped) return;
        if (more) schedule(opts.isBusy?.() ? busyChunkDelayMs : chunkDelayMs);
        else opts.onComplete?.();
      } catch (error) {
        if (stopped) return;
        if (error instanceof FileEvidenceBackfillCorruptionError) {
          log(error.message);
          return;
        }
        consecutiveErrors++;
        const retryDelayMs = Math.min(initialRetryDelayMs * 2 ** (consecutiveErrors - 1), maxRetryDelayMs);
        const ts = now();
        if (ts - lastErrorLogAt >= errorLogCooldownMs) {
          lastErrorLogAt = ts;
          log("file_evidence backfill step failed; retrying", error);
        }
        schedule(retryDelayMs);
      }
    }, delayMs);
    timer.unref?.();
  };

  schedule(initialDelayMs);
  return () => {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
