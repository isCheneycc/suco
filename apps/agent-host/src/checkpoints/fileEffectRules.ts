import { type ToolCall, ToolItemStatus } from "@suco/protocol";
import { z } from "zod";
import { TOOL_TOUCHES_EFFECT, TURN_TOUCHES_EFFECT } from "../git/touches.ts";
import type { Database } from "../storage/db.ts";

export const WORKSPACE_SELECT = `SELECT checkout_id AS checkoutId, managed, delivery_state AS deliveryState, id,
  environment_id AS environmentId, project_id AS projectId, kind, path, version,
  source_workspace_id AS sourceWorkspaceId, base_ref AS baseRef, branch,
  created_at AS createdAt, updated_at AS updatedAt FROM workspaces`;

export const TURN_CHANGE_SET_COLUMNS = `s.id, s.environment_id AS environmentId, s.workspace_id AS workspaceId,
  s.workspace_version AS workspaceVersion, s.checkout_id AS checkoutId, s.turn_id AS turnId,
  s.capture_version AS captureVersion, s.before_ref AS beforeRef, s.after_ref AS afterRef,
  s.before_tree AS beforeTree, s.after_tree AS afterTree, s.scope_prefix AS scopePrefix,
  s.status, s.complete, s.failure_reason AS failureReason, s.created_at AS createdAt, s.updated_at AS updatedAt`;

export type FileChangeTool = Extract<ToolCall, { kind: "file_change" }>;
export type FileChangeDetail = { tool: FileChangeTool; physicalKeys?: string[]; fileVersions?: string[] };
export type OutboxEvalRow = {
  id: number;
  status: string;
  payload: string;
  source_sequence: number | null;
  kind?: string;
};

export interface BaseFileOutboxEval {
  corrupt: boolean;
  effectId: number | null;
  settled: number;
  explicitUnsettled: boolean;
}

export interface TurnCompletionSettlement {
  effectId: number | null;
  settled: number;
  settledCaptureVersion: number | null;
  explicitUnsettled?: boolean;
}

export type HistoricalItemRecordedValidation =
  | { ok: false; reason: string }
  | { ok: true; kind: "skip" }
  | {
      ok: true;
      kind: "command";
      item: {
        id: string;
        threadId: string;
        turnId: string;
        kind: "tool_call";
        status: ToolItemStatus;
        tool: { kind: "command" };
      };
    }
  | {
      ok: true;
      kind: "file_change";
      completed: boolean;
      item: {
        id: string;
        threadId: string;
        turnId: string;
        kind: "tool_call";
        status: ToolItemStatus;
        tool: FileChangeTool;
      };
      detail: FileChangeDetail;
    };

const FileChangeToolSchema = z.object({
  kind: z.literal("file_change"),
  changes: z.array(z.object({ path: z.string(), change: z.enum(["add", "modify", "delete", "rename"]) })),
});

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
export const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

export function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseTurnTouchesPayload(
  raw: string,
): { valid: true; turnId: string; capture: boolean } | { valid: false } {
  const obj = parseJsonRecord(raw);
  if (!obj || !isNonEmptyString(obj.turnId)) return { valid: false };
  return { valid: true, turnId: obj.turnId, capture: obj.capture === true };
}

export function parseToolTouchesPayload(raw: string): { valid: true; itemId: string } | { valid: false } {
  const obj = parseJsonRecord(raw);
  if (!obj || !isNonEmptyString(obj.itemId)) return { valid: false };
  return { valid: true, itemId: obj.itemId };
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

/**
 * Shared fail-closed validator for historical `item.recorded` payloads across file evidence backfill,
 * legacy `ReadModel.restoreRecords()`, and fallback settlement recovery.
 */
export function validateHistoricalItemRecorded(obj: Record<string, unknown>): HistoricalItemRecordedValidation {
  const item = obj.item;
  if (!isPlainObject(item)) return { ok: false, reason: "missing item object" };
  const tool = isPlainObject(item.tool) ? item.tool : null;
  if (!tool) {
    if (item.kind === "tool_call") return { ok: false, reason: "missing tool object" };
    return { ok: true, kind: "skip" };
  }
  const toolKind = tool.kind;
  if (item.kind === "tool_call" && !isNonEmptyString(toolKind)) {
    return { ok: false, reason: "invalid tool kind" };
  }
  if (toolKind !== "file_change" && toolKind !== "command") return { ok: true, kind: "skip" };
  if (item.kind !== "tool_call") return { ok: false, reason: "invalid tool_call item kind" };
  if (!isNonEmptyString(item.id) || !isNonEmptyString(item.threadId) || !isNonEmptyString(item.turnId)) {
    return { ok: false, reason: "missing item identifiers" };
  }
  const parsedStatus = ToolItemStatus.safeParse(item.status);
  if (!parsedStatus.success) return { ok: false, reason: "invalid tool_call status" };
  if (toolKind === "command") {
    if (
      typeof tool.command !== "string" ||
      (tool.cwd !== undefined && tool.cwd !== null && typeof tool.cwd !== "string")
    ) {
      return { ok: false, reason: "invalid command tool" };
    }
    return {
      ok: true,
      kind: "command",
      item: {
        id: item.id,
        threadId: item.threadId,
        turnId: item.turnId,
        kind: "tool_call",
        status: parsedStatus.data,
        tool: { kind: "command" },
      },
    };
  }
  const detail = parseFileChangeDetailFromObj(obj, tool);
  if (!detail.ok) return detail;
  return {
    ok: true,
    kind: "file_change",
    completed: parsedStatus.data === "completed",
    item: {
      id: item.id,
      threadId: item.threadId,
      turnId: item.turnId,
      kind: "tool_call",
      status: parsedStatus.data,
      tool: detail.detail.tool,
    },
    detail: detail.detail,
  };
}

/**
 * Shared SQL coarse filter for `item.recorded` rows: skips ordinary messages and unrelated tools in SQLite
 * while forwarding malformed payloads, `tool_call` rows with non-object `tool`, and all `file_change`/`command`
 * rows to JS for unified `validateHistoricalItemRecorded()` validation.
 */
export function historicalItemRecordedSql(payloadCol: string): string {
  return `(CASE
    WHEN NOT json_valid(${payloadCol}) THEN 1
    WHEN json_type(${payloadCol}, '$.item') IS NOT 'object' THEN 1
    WHEN json_type(${payloadCol}, '$.item.tool') IS 'object'
         AND json_extract(${payloadCol}, '$.item.tool.kind') IN ('file_change', 'command') THEN 1
    WHEN json_extract(${payloadCol}, '$.item.kind') IS 'tool_call'
         AND (
           json_type(${payloadCol}, '$.item.tool') IS NOT 'object'
           OR json_type(${payloadCol}, '$.item.tool.kind') IS NOT 'text'
           OR json_extract(${payloadCol}, '$.item.tool.kind') IS ''
         ) THEN 1
    ELSE 0
  END)`;
}

/**
 * Exact SQLite expression matching Migration 57 partial expression indexes `outbox_turn_touches_turn` and
 * `outbox_tool_touches_item`. Nested `CASE` guarantees SQLite never calls `json_type`/`json_extract` on malformed JSON.
 */
export function jsonTextFieldExpr(col: string, jsonPath: "$.turnId" | "$.itemId" | "$.item.id"): string {
  return `(CASE WHEN json_valid(${col}) THEN CASE WHEN json_type(${col}, '${jsonPath}') IS 'text' THEN json_extract(${col}, '${jsonPath}') END END)`;
}

export function outboxTargetIdExpr(alias: string, key: "turnId" | "itemId"): string {
  const col = alias ? `${alias}.payload` : "payload";
  return jsonTextFieldExpr(col, `$.${key}`);
}

/** Strict SQLite predicate (always 0 or 1, never NULL/throwing): valid JSON with non-empty text `$.key` equal to `expectedExpr`. */
function validOutboxPayloadSql(alias: string, key: "turnId" | "itemId", expectedExpr: string): string {
  const idExpr = outboxTargetIdExpr(alias, key);
  return `(${idExpr} IS NOT NULL AND ${idExpr} IS NOT '' AND ${idExpr} IS ${expectedExpr})`;
}

/** Strict SQLite predicate (always 0 or 1, never NULL/throwing): valid JSON with strict boolean `$.capture === true`. */
export function validOutboxCaptureSql(alias: string): string {
  const col = alias ? `${alias}.payload` : "payload";
  return `(CASE WHEN json_valid(${col}) THEN json_type(${col}, '$.capture') IS 'true' ELSE 0 END)`;
}

/** Shared `WHERE` predicate for pending `files.turnTouches` capture rows (used by `ReadModel.capturePending` & `pendingCaptureEffectIds`). */
export function pendingCaptureOutboxWhereSql(alias: string, targetMatchSql: string): string {
  const prefix = alias ? `${alias}.` : "";
  return `${prefix}kind = '${TURN_TOUCHES_EFFECT}' AND ${prefix}status = 'pending' AND ${outboxTargetIdExpr(alias, "turnId")} ${targetMatchSql} AND ${validOutboxCaptureSql(alias)}`;
}

function invalidOutboxPayloadSql(alias: string, key: "turnId" | "itemId", expectedExpr: string): string {
  return `(NOT ${validOutboxPayloadSql(alias, key, expectedExpr)})`;
}

function crossEvidenceConflictSql(
  alias: string,
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  expectedExpr: string,
): string {
  if (kind === TURN_TOUCHES_EFFECT) {
    return `(
      EXISTS (SELECT 1 FROM file_turn_evidence te WHERE te.capture_effect_id = ${alias}.id AND te.turn_id IS NOT ${expectedExpr})
      OR EXISTS (SELECT 1 FROM file_turn_evidence te WHERE te.settled_capture_version = ${alias}.id AND te.turn_id IS NOT ${expectedExpr})
      OR EXISTS (SELECT 1 FROM file_activity_evidence ae WHERE ae.effect_id = ${alias}.id AND ae.kind = 'file_change')
      OR (${alias}.source_sequence IS NOT NULL AND EXISTS (SELECT 1 FROM file_turn_evidence te WHERE te.end_sequence = ${alias}.source_sequence AND te.turn_id IS NOT ${expectedExpr}))
    )`;
  }
  return `(
    EXISTS (SELECT 1 FROM file_activity_evidence ae WHERE ae.effect_id = ${alias}.id AND ae.kind = 'file_change' AND ae.item_id IS NOT ${expectedExpr})
    OR EXISTS (SELECT 1 FROM file_turn_evidence te WHERE te.capture_effect_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM file_turn_evidence te WHERE te.settled_capture_version = ${alias}.id)
    OR (${alias}.source_sequence IS NOT NULL AND EXISTS (SELECT 1 FROM file_activity_evidence ae WHERE ae.sequence = ${alias}.source_sequence AND ae.kind = 'file_change' AND ae.item_id IS NOT ${expectedExpr}))
  )`;
}

function failedOutboxRowSql(
  alias: string,
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  key: "turnId" | "itemId",
  expectedExpr: string,
  checkCrossEvidenceConflict = false,
): string {
  const conflict = checkCrossEvidenceConflict ? ` OR ${crossEvidenceConflictSql(alias, kind, expectedExpr)}` : "";
  return `(${alias}.kind IS NOT '${kind}' OR ${alias}.status NOT IN ('done', 'pending') OR ${invalidOutboxPayloadSql(alias, key, expectedExpr)}${conflict})`;
}

function nonSettledOutboxRowSql(
  alias: string,
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  key: "turnId" | "itemId",
  expectedExpr: string,
  checkCrossEvidenceConflict = false,
): string {
  const conflict = checkCrossEvidenceConflict ? ` OR ${crossEvidenceConflictSql(alias, kind, expectedExpr)}` : "";
  return `(${alias}.kind IS NOT '${kind}' OR ${alias}.status <> 'done' OR ${invalidOutboxPayloadSql(alias, key, expectedExpr)}${conflict})`;
}

function outboxStatusExprs(
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  key: "turnId" | "itemId",
  seqExpr: string,
  expectedExpr: string,
  boundAlias?: string,
  checkCrossEvidenceConflict = false,
) {
  const targetExpr = outboxTargetIdExpr("o", key);
  const failedPred = failedOutboxRowSql("o", kind, key, expectedExpr, checkCrossEvidenceConflict);
  const validPred = validOutboxPayloadSql("o", key, expectedExpr);
  const hasFailedParts = [
    ...(boundAlias
      ? [
          `(${boundAlias}.id IS NOT NULL AND ${failedOutboxRowSql(boundAlias, kind, key, expectedExpr, checkCrossEvidenceConflict)})`,
        ]
      : []),
    `EXISTS (SELECT 1 FROM outbox o WHERE o.kind = '${kind}' AND o.source_sequence = ${seqExpr} AND ${failedPred})`,
    `EXISTS (SELECT 1 FROM outbox o WHERE o.kind = '${kind}' AND ${targetExpr} = +${expectedExpr} AND ${failedPred})`,
  ];
  const hasDoneParts = [
    ...(boundAlias
      ? [
          `(${boundAlias}.kind = '${kind}' AND ${boundAlias}.status = 'done' AND ${validOutboxPayloadSql(boundAlias, key, expectedExpr)})`,
        ]
      : []),
    `EXISTS (SELECT 1 FROM outbox o WHERE o.kind = '${kind}' AND o.source_sequence = ${seqExpr} AND o.status = 'done' AND ${validPred})`,
    `EXISTS (SELECT 1 FROM outbox o WHERE o.kind = '${kind}' AND ${targetExpr} = +${expectedExpr} AND o.status = 'done' AND ${validPred})`,
  ];
  return {
    hasFailed: `(${hasFailedParts.join(" OR ")})`,
    pendingSeqId: `(SELECT min(o.id) FROM outbox o WHERE o.kind = '${kind}' AND o.source_sequence = ${seqExpr} AND o.status = 'pending')`,
    pendingTargetId: `(SELECT min(o.id) FROM outbox o WHERE o.kind = '${kind}' AND ${targetExpr} = +${expectedExpr} AND o.status = 'pending')`,
    pendingBoundId: boundAlias
      ? `(CASE WHEN ${boundAlias}.kind = '${kind}' AND ${boundAlias}.status = 'pending' THEN ${boundAlias}.id ELSE NULL END)`
      : "NULL",
    hasDone: `(${hasDoneParts.join(" OR ")})`,
  };
}

export function outboxStatusColumnsSql(
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT,
  key: "turnId" | "itemId",
  seqExpr: string,
  expectedExpr: string,
  guard?: string,
): string {
  const exprs = outboxStatusExprs(kind, key, seqExpr, expectedExpr, "oe", true);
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
  const turnIdExpr = jsonTextFieldExpr("e.payload", "$.turnId");
  const itemIdExpr = jsonTextFieldExpr("e.payload", "$.item.id");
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
  const evTurnId = jsonTextFieldExpr("ev.payload", "$.turnId");
  const nonSettled = nonSettledOutboxRowSql("ox", TURN_TOUCHES_EFFECT, "turnId", "s.turn_id");
  return `(
    EXISTS (
      SELECT 1 FROM outbox o
      WHERE o.id = s.capture_version AND o.kind = '${TURN_TOUCHES_EFFECT}' AND o.status = 'done'
        AND ${validOutboxPayloadSql("o", "turnId", "s.turn_id")} AND ${validOutboxCaptureSql("o")}
    )
    AND NOT EXISTS (
      SELECT 1 FROM outbox o0
      JOIN outbox ox ON ox.kind = '${TURN_TOUCHES_EFFECT}' AND ox.source_sequence = o0.source_sequence
      WHERE o0.id = s.capture_version AND o0.source_sequence IS NOT NULL AND ${nonSettled}
    )
    AND NOT EXISTS (
      SELECT 1 FROM events ev
      JOIN outbox ox ON ox.kind = '${TURN_TOUCHES_EFFECT}' AND ox.source_sequence = ev.sequence
      WHERE ev.type = 'turn.completed' AND ${evTurnId} = +s.turn_id AND ${nonSettled}
    )
    AND NOT EXISTS (
      SELECT 1 FROM outbox ox
      WHERE ox.kind = '${TURN_TOUCHES_EFFECT}' AND ${turnTarget} = +s.turn_id AND ${nonSettled}
    )
  )`;
}

/**
 * Shared SQL `effectDone` predicate for ready `readTurnCaptureSummaryFromEvidence()`.
 * Mirrors `resolveRecordSettlement()` by vetoing missing unsettled bound effects, cross-evidence misbindings,
 * and still-present capture outbox rows whose `capture` flag is not strict boolean `true`.
 */
export function turnCaptureSummaryEvidenceEffectDoneSql(): string {
  const nonSettled = nonSettledOutboxRowSql("ox", TURN_TOUCHES_EFFECT, "turnId", "s.turn_id", true);
  const nonSettledCapture = `(${nonSettled} OR NOT ${validOutboxCaptureSql("ox")})`;
  const turnTarget = outboxTargetIdExpr("ox", "turnId");
  return `(
    (
      EXISTS (
        SELECT 1 FROM outbox o
        WHERE o.id = s.capture_version AND o.kind = '${TURN_TOUCHES_EFFECT}' AND o.status = 'done'
          AND ${validOutboxPayloadSql("o", "turnId", "s.turn_id")} AND ${validOutboxCaptureSql("o")}
      )
      OR (e.capture_settled = 1 AND e.settled_capture_version = s.capture_version)
    )
    AND NOT (
      e.capture_effect_id IS NOT NULL
      AND e.capture_settled = 0
      AND NOT EXISTS (SELECT 1 FROM outbox ox WHERE ox.id = e.capture_effect_id)
    )
    AND NOT EXISTS (SELECT 1 FROM outbox ox WHERE ox.id = s.capture_version AND ${nonSettledCapture})
    AND NOT EXISTS (
      SELECT 1 FROM outbox ox
      WHERE e.settled_capture_version IS NOT NULL AND ox.id = e.settled_capture_version AND ${nonSettledCapture}
    )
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
      WHERE ox.kind = '${TURN_TOUCHES_EFFECT}' AND ${turnTarget} = +s.turn_id AND ${nonSettled}
    )
  )`;
}

function prunableFileEffectGuardSql(spec: {
  kind: typeof TURN_TOUCHES_EFFECT | typeof TOOL_TOUCHES_EFFECT;
  key: "turnId" | "itemId";
  table: string;
  alias: string;
  extraWhere?: string;
  seqCol: string;
  idCol: string;
  settledCol: string;
  extraClauses?: readonly string[];
}): string {
  const outboxTarget = outboxTargetIdExpr("outbox", spec.key);
  const sibTarget = outboxTargetIdExpr("sib", spec.key);
  const extra = spec.extraWhere ? `${spec.extraWhere} AND ` : "";
  const extraClausesSql = spec.extraClauses?.length ? `\n      OR ${spec.extraClauses.join("\n      OR ")}` : "";
  return `AND NOT (
    kind = '${spec.kind}'
    AND (
      ${outboxTarget} IS NULL
      OR ${outboxTarget} IS ''
      OR (
        outbox.source_sequence IS NOT NULL
        AND (
          EXISTS (
            SELECT 1 FROM ${spec.table} ${spec.alias}
            WHERE ${spec.alias}.${spec.seqCol} = outbox.source_sequence
              AND ${extra}(${spec.alias}.${spec.settledCol} = 0 OR ${outboxTarget} IS NOT ${spec.alias}.${spec.idCol})
          )
          OR EXISTS (
            SELECT 1 FROM outbox sib
            WHERE sib.kind = '${spec.kind}'
              AND sib.source_sequence = outbox.source_sequence
              AND sib.status <> 'done'
          )
        )
      )
      OR EXISTS (
        SELECT 1 FROM outbox sib
        WHERE sib.kind = '${spec.kind}'
          AND ${sibTarget} = ${outboxTarget}
          AND sib.status <> 'done'
      )
      OR EXISTS (
        SELECT 1 FROM ${spec.table} ${spec.alias}
        WHERE ${extra}${spec.alias}.${spec.idCol} = ${outboxTarget} AND ${spec.alias}.${spec.settledCol} = 0
      )${extraClausesSql}
    )
  )`;
}

/**
 * Shared SQL exclusion clauses appended to `PRUNABLE_OUTBOX_WHERE` in storage maintenance.
 * Invariant: pruning `done` outbox history without new settlement must never turn untrusted file evidence into trusted.
 */
export function prunableFileOutboxExclusionSql(): string {
  const outboxTurnId = outboxTargetIdExpr("outbox", "turnId");
  const outboxItemId = outboxTargetIdExpr("outbox", "itemId");
  return `AND NOT EXISTS (
    SELECT 1 FROM file_turn_evidence t
    WHERE t.capture_effect_id = outbox.id
      AND (t.capture_settled = 0 OR outbox.kind IS NOT '${TURN_TOUCHES_EFFECT}' OR ${outboxTurnId} IS NOT t.turn_id)
  )
  AND NOT EXISTS (
    SELECT 1 FROM file_turn_evidence t
    WHERE t.settled_capture_version = outbox.id
      AND (
        outbox.kind IS NOT '${TURN_TOUCHES_EFFECT}'
        OR ${outboxTurnId} IS NOT t.turn_id
        OR NOT ${validOutboxCaptureSql("outbox")}
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM file_activity_evidence a
    WHERE a.effect_id = outbox.id AND a.kind = 'file_change'
      AND (a.settled = 0 OR outbox.kind IS NOT '${TOOL_TOUCHES_EFFECT}' OR ${outboxItemId} IS NOT a.item_id)
  )
  ${prunableFileEffectGuardSql({
    kind: TURN_TOUCHES_EFFECT,
    key: "turnId",
    table: "file_turn_evidence",
    alias: "t",
    seqCol: "end_sequence",
    idCol: "turn_id",
    settledCol: "capture_settled",
    extraClauses: [
      `(
        ${validOutboxCaptureSql("outbox")}
        AND EXISTS (
          SELECT 1 FROM turn_change_sets s
          WHERE s.turn_id = ${outboxTurnId}
            AND s.capture_version = outbox.id
            AND NOT EXISTS (
              SELECT 1 FROM file_turn_evidence t
              WHERE t.turn_id = s.turn_id
                AND t.capture_settled = 1
                AND t.settled_capture_version = s.capture_version
            )
        )
      )`,
    ],
  })}
  ${prunableFileEffectGuardSql({
    kind: TOOL_TOUCHES_EFFECT,
    key: "itemId",
    table: "file_activity_evidence",
    alias: "a",
    extraWhere: "a.kind = 'file_change'",
    seqCol: "sequence",
    idCol: "item_id",
    settledCol: "settled",
  })}`;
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

export function selectSiblingFileOutboxRows(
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
  const stmtById = db.prepare("SELECT id, kind, status, payload, source_sequence FROM outbox WHERE id = ?");
  for (const id of new Set(effectIds)) {
    const row = stmtById.get(id) as OutboxEvalRow | undefined;
    if (row) byId.set(row.id, row);
  }
  const stmtBySeq = db.prepare(
    `SELECT id, status, payload, source_sequence FROM outbox WHERE kind = '${kind}' AND source_sequence = ?`,
  );
  for (const seq of new Set(sourceSeqs)) {
    addAll(stmtBySeq.all(seq) as OutboxEvalRow[]);
  }
  addAll(
    db
      .prepare(`SELECT id, status, payload, source_sequence FROM outbox WHERE kind = '${kind}' AND ${targetExpr} = ?`)
      .all(expectedId) as OutboxEvalRow[],
  );
  return [...byId.values()].toSorted((a, b) => a.id - b.id);
}

function evaluateFileOutboxRows(
  rows: readonly OutboxEvalRow[],
  inspectPayload: (row: OutboxEvalRow) => boolean,
): BaseFileOutboxEval {
  if (rows.length === 0) return { corrupt: false, effectId: null, settled: 0, explicitUnsettled: false };
  for (const r of rows) {
    if (!inspectPayload(r)) return { corrupt: true, effectId: r.id, settled: 0, explicitUnsettled: true };
  }
  const blocker =
    rows.find((r) => r.status !== "done" && r.status !== "pending") ?? rows.find((r) => r.status === "pending");
  if (blocker) return { corrupt: false, effectId: blocker.id, settled: 0, explicitUnsettled: true };
  return { corrupt: false, effectId: rows.at(-1)!.id, settled: 1, explicitUnsettled: false };
}

export function evaluateTurnOutboxRows(
  rows: readonly OutboxEvalRow[],
  turnId: string,
): TurnCompletionSettlement & { corrupt: boolean } {
  let maxCaptureId: number | null = null;
  const base = evaluateFileOutboxRows(rows, (r) => {
    if (r.kind !== undefined && r.kind !== TURN_TOUCHES_EFFECT) return false;
    const parsed = parseTurnTouchesPayload(r.payload);
    if (!parsed.valid || parsed.turnId !== turnId) return false;
    if (parsed.capture) maxCaptureId = maxCaptureId === null ? r.id : Math.max(maxCaptureId, r.id);
    return true;
  });
  return { ...base, settledCaptureVersion: base.settled === 1 ? maxCaptureId : null };
}

export function evaluateToolOutboxRows(rows: readonly OutboxEvalRow[], itemId: string): BaseFileOutboxEval {
  return evaluateFileOutboxRows(rows, (r) => {
    if (r.kind !== undefined && r.kind !== TOOL_TOUCHES_EFFECT) return false;
    const parsed = parseToolTouchesPayload(r.payload);
    return parsed.valid && parsed.itemId === itemId;
  });
}
