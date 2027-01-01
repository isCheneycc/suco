import { FILE_TOUCHED_BY_MAX, type FileToucher } from "@suco/protocol";
import { pendingCaptureOutboxWhereSql } from "../checkpoints/fileEffectRules.ts";
import type { ChangeOwnerEndpoint, ChangeOwnersResult } from "../git/changes.ts";
import type { Database } from "../storage/db.ts";

type CaptureOrder = { captureVersion: number; settledAt: number; changeSetRowid: number };
type ContributionRow = {
  path: string;
  threadId: string;
  workspaceId: string;
  taskId: string | null;
  generation: number | null;
  touchedAt: number;
};
type SettledRow = ContributionRow &
  CaptureOrder & {
    inputIdx: number;
    checkoutId: string | null;
    headState: string | null;
    indexState: string | null;
    afterState: string | null;
  };
type WatermarkRow = CaptureOrder & { inputIdx: number; headState: string | null; indexState: string | null };

const settledEndpointsSql = (onlyAttributed: boolean) => {
  const attr = onlyAttributed ? "attribution != 'unknown'" : "1";
  return `SELECT change_set_id, repo_path,
      json_extract(runtime_evidence, '$.physicalKey') AS physical_key,
      json_extract(runtime_evidence, '$.headState') AS head_state,
      json_extract(runtime_evidence, '$.indexState') AS index_state,
      CASE WHEN after_present = 0 THEN 'absent'
        WHEN after_mode IS NOT NULL AND after_digest IS NOT NULL THEN after_mode || ':' || after_digest END AS after_state,
      tool_evidence
    FROM turn_file_changes WHERE ${attr}
    UNION ALL
    SELECT change_set_id, old_repo_path,
      json_extract(runtime_evidence, '$.oldPhysicalKey') AS physical_key,
      json_extract(runtime_evidence, '$.oldHeadState') AS head_state,
      json_extract(runtime_evidence, '$.oldIndexState') AS index_state,
      CASE WHEN json_extract(runtime_evidence, '$.oldPhysicalKey') IS json_extract(runtime_evidence, '$.physicalKey')
        THEN NULL ELSE 'absent' END AS after_state,
      tool_evidence
    FROM turn_file_changes WHERE ${attr} AND old_repo_path IS NOT NULL`;
};

// Pin `physical_key` into `file_changes_dest` / `file_changes_source` and look up each tool item by PK (`items.id`).
const SETTLED_CONTRIBUTIONS_SQL = `WITH input AS (
  SELECT key AS idx, json_extract(value, '$.path') AS path, json_extract(value, '$.physicalKey') AS k, json_extract(value, '$.renameSource') AS source FROM json_each(?)
)
SELECT input.idx AS inputIdx, input.path AS path, t.thread_id AS threadId, t.workspace_id AS workspaceId,
  t.task_id AS taskId, t.generation AS generation, i.updated_at AS touchedAt,
  s.capture_version AS captureVersion, coalesce(t.completed_at, s.created_at) AS settledAt, s.rowid AS changeSetRowid,
  s.checkout_id AS checkoutId, ep.head_state AS headState, ep.index_state AS indexState, ep.after_state AS afterState
FROM input
JOIN (${settledEndpointsSql(true)}) ep ON ep.physical_key = input.k
JOIN turn_change_sets s ON s.id = ep.change_set_id
JOIN turns t ON t.id = s.turn_id
JOIN threads h ON h.id = t.thread_id
CROSS JOIN json_each(ep.tool_evidence) e
CROSS JOIN items i ON i.id = json_extract(e.value, '$.itemId') AND i.turn_id = t.id
WHERE h.origin != 'side' AND t.undone_at IS NULL
  AND (input.source IS NULL OR (ep.after_state = 'absent' AND json_extract(e.value, '$.change') IN ('delete','rename')))
  AND json_extract(e.value, '$.repoPath') = ep.repo_path
  AND json_extract(e.value, '$.physicalKey') = ep.physical_key
  AND s.capture_version = (SELECT max(capture_version) FROM turn_change_sets WHERE turn_id = t.id)`;

const SETTLED_WATERMARKS_SQL = `WITH input AS (
  SELECT json_extract(value, '$.idx') AS idx, json_extract(value, '$.physicalKey') AS k,
    json_extract(value, '$.headState') AS head_state, json_extract(value, '$.checkoutId') AS checkout_id
  FROM json_each(?)
)
SELECT input.idx AS inputIdx, s.capture_version AS captureVersion, coalesce(t.completed_at, s.created_at) AS settledAt,
  s.rowid AS changeSetRowid, ep.head_state AS headState, ep.index_state AS indexState
FROM input
JOIN (${settledEndpointsSql(false)}) ep ON ep.physical_key = input.k
JOIN turn_change_sets s ON s.id = ep.change_set_id
JOIN turns t ON t.id = s.turn_id
WHERE t.undone_at IS NULL AND ep.after_state = input.head_state
  AND (input.checkout_id IS NULL OR s.checkout_id = input.checkout_id)
  AND s.capture_version = (SELECT max(capture_version) FROM turn_change_sets WHERE turn_id = t.id)`;

const LIVE_TOOL_CONTRIBUTIONS_SQL = `WITH input AS (
  SELECT json_extract(value, '$.path') AS path, json_extract(value, '$.physicalKey') AS k, json_extract(value, '$.renameSource') AS source FROM json_each(?)
)
SELECT input.path AS path, t.thread_id AS threadId, t.workspace_id AS workspaceId,
  t.task_id AS taskId, t.generation AS generation, x.touched_at AS touchedAt
FROM input
JOIN file_touches x ON x.physical_key = input.k
JOIN turns t ON t.id = x.turn_id
JOIN threads h ON h.id = t.thread_id
WHERE x.source = 'tool' AND h.origin != 'side' AND t.undone_at IS NULL
  AND (t.completed_at IS NULL OR EXISTS (
    SELECT 1 FROM outbox o WHERE ${pendingCaptureOutboxWhereSql("o", "= t.id")}
  ))
  -- A touch alone cannot distinguish a staged rename's deletion from an independent
  -- recreation. Consult only the live turn's last operation on this source identity.
  AND (input.source IS NULL OR (
    SELECT json_extract(a.detail_json, '$.tool.changes[' || pk.key || '].change')
    FROM items i JOIN file_activity_evidence a ON a.item_id = i.id AND a.kind = 'file_change'
    CROSS JOIN json_each(a.detail_json, '$.physicalKeys') pk
    WHERE i.turn_id = t.id AND a.turn_id = t.id AND pk.value = input.k
    ORDER BY a.sequence DESC, pk.key DESC LIMIT 1
  ) IN ('delete','rename'))`;

// Direct tasks match all generations; nested generations walk `task_generations` verified by requester/child links.
const DELEGATED_SCOPE_SQL = `WITH RECURSIVE
  direct(task_id, child_thread_id) AS (SELECT id, child_thread_id FROM tasks WHERE requester_thread_id = ?),
  nested(task_id, generation, child_thread_id, path) AS (
    SELECT tg.task_id, tg.generation, k.child_thread_id,
      char(31) || d.task_id || char(30) || tg.outer_generation || char(31) || tg.task_id || char(30) || tg.generation || char(31)
    FROM direct d
    JOIN task_generations tg ON tg.outer_task_id = d.task_id AND tg.outer_generation IS NOT NULL
    JOIN tasks k ON k.id = tg.task_id AND k.requester_thread_id = d.child_thread_id
    UNION ALL
    SELECT tg.task_id, tg.generation, k.child_thread_id, n.path || tg.task_id || char(30) || tg.generation || char(31)
    FROM nested n
    JOIN task_generations tg ON tg.outer_task_id = n.task_id AND tg.outer_generation = n.generation
    JOIN tasks k ON k.id = tg.task_id AND k.requester_thread_id = n.child_thread_id
    WHERE instr(n.path, char(31) || tg.task_id || char(30) || tg.generation || char(31)) = 0
  )
SELECT task_id AS taskId, NULL AS generation, child_thread_id AS childThreadId FROM direct
UNION ALL
SELECT task_id AS taskId, generation, child_thread_id AS childThreadId FROM nested`;

const nonEmpty = (v: string | undefined) => (v && v.length > 0 ? v : undefined);
const compareOrder = (a: CaptureOrder, b: CaptureOrder) =>
  a.captureVersion - b.captureVersion || a.settledAt - b.settledAt || a.changeSetRowid - b.changeSetRowid;
const isSameCheckout = (currentCheckoutId: string | undefined, rowCheckoutId: string | null) =>
  currentCheckoutId === undefined || (rowCheckoutId !== null && rowCheckoutId === currentCheckoutId);

/** An unchanged non-HEAD staged version keeps an index→worktree reversal (`after == HEAD`, e.g. `AD`) active. */
const isPreservedIndexReversal = (
  row: { headState: string | null; indexState: string | null },
  nowHead: string,
  nowIndex: string | undefined,
) => nowIndex !== undefined && nowIndex !== nowHead && row.indexState === nowIndex && row.headState === nowHead;

function isSettledActive(row: SettledRow, entry: ChangeOwnerEndpoint, watermark: CaptureOrder | undefined): boolean {
  const nowHead = entry.headState;
  if (nowHead === undefined || !isSameCheckout(entry.checkoutId, row.checkoutId)) return true;
  if (watermark !== undefined && compareOrder(row, watermark) <= 0) return false;
  if (row.headState !== null && row.headState !== nowHead) return false;
  return !(row.afterState === nowHead && !isPreservedIndexReversal(row, nowHead, entry.indexState));
}

export function queryChangeOwners(
  db: Database,
  threadId: string,
  endpoints: readonly ChangeOwnerEndpoint[],
): ChangeOwnersResult {
  const mine = new Set<string>();
  const touchedBy = new Map<string, FileToucher[]>();
  if (endpoints.length === 0) return { mine, touchedBy };
  const entries: ChangeOwnerEndpoint[] = endpoints.map((endpoint) => ({
    path: endpoint.path,
    physicalKey: endpoint.physicalKey,
    renameSource: endpoint.renameSource,
    headState: nonEmpty(endpoint.headState),
    indexState: nonEmpty(endpoint.indexState),
    checkoutId: nonEmpty(endpoint.checkoutId),
  }));

  const baseInput = JSON.stringify(
    entries.map(({ path, physicalKey, renameSource }) => ({ path, physicalKey, renameSource })),
  );
  const settledRows = db.prepare(SETTLED_CONTRIBUTIONS_SQL).all(baseInput) as unknown as SettledRow[];
  const watermarkInputs = entries.flatMap((e, idx) =>
    e.headState !== undefined
      ? [{ idx, physicalKey: e.physicalKey, headState: e.headState, checkoutId: e.checkoutId ?? null }]
      : [],
  );
  const watermarks = new Map<number, CaptureOrder>();
  if (watermarkInputs.length > 0) {
    const rows = db.prepare(SETTLED_WATERMARKS_SQL).all(JSON.stringify(watermarkInputs)) as unknown as WatermarkRow[];
    for (const row of rows) {
      const entry = entries[row.inputIdx];
      if (!entry?.headState || isPreservedIndexReversal(row, entry.headState, entry.indexState)) continue;
      const prev = watermarks.get(row.inputIdx);
      if (!prev || compareOrder(row, prev) > 0) watermarks.set(row.inputIdx, row);
    }
  }
  const liveRows = db.prepare(LIVE_TOOL_CONTRIBUTIONS_SQL).all(baseInput) as unknown as ContributionRow[];
  const viewerWorkspaceId =
    (db.prepare("SELECT workspace_id AS id FROM threads WHERE id = ?").get(threadId) as { id: string } | undefined)
      ?.id ?? null;
  const directTasks = new Map<string, string>();
  const nestedGens = new Map<string, string>();
  if (viewerWorkspaceId !== null) {
    const scopeRows = db.prepare(DELEGATED_SCOPE_SQL).all(threadId) as unknown as Array<{
      taskId: string;
      generation: number | null;
      childThreadId: string;
    }>;
    for (const r of scopeRows) {
      if (r.generation === null) directTasks.set(r.taskId, r.childThreadId);
      else nestedGens.set(`${r.taskId}\0${r.generation}`, r.childThreadId);
    }
  }
  const inScope = (c: ContributionRow) =>
    viewerWorkspaceId !== null &&
    c.workspaceId === viewerWorkspaceId &&
    (c.threadId === threadId ||
      (c.taskId !== null &&
        c.generation !== null &&
        (directTasks.get(c.taskId) === c.threadId || nestedGens.get(`${c.taskId}\0${c.generation}`) === c.threadId)));

  const perPathLatest = new Map<string, Map<string, number>>();
  const recordActive = (c: ContributionRow) => {
    if (inScope(c)) mine.add(c.path);
    const byThread = perPathLatest.get(c.path) ?? new Map<string, number>();
    const prev = byThread.get(c.threadId);
    if (prev === undefined || c.touchedAt > prev) byThread.set(c.threadId, c.touchedAt);
    perPathLatest.set(c.path, byThread);
  };
  for (const row of settledRows) {
    const entry = entries[row.inputIdx];
    if (entry && isSettledActive(row, entry, watermarks.get(row.inputIdx))) recordActive(row);
  }
  for (const row of liveRows) recordActive(row);
  for (const [path, byThread] of perPathLatest) {
    const list = [...byThread.entries()]
      .map(([id, touchedAt]): FileToucher => ({ threadId: id, touchedAt }))
      .toSorted((a, b) => b.touchedAt - a.touchedAt || (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0))
      .slice(0, FILE_TOUCHED_BY_MAX);
    if (list.length > 0) touchedBy.set(path, list);
  }
  return { mine, touchedBy };
}
