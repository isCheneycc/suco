import { fitHistoryRange, historyPosition, type HistoryPosition } from "./historyWindow.ts";
import {
  isFileEvidenceReady,
  legacyRestoreRecordOutboxColumnsSql,
  type PeerCaptureEvidence,
  readFormerWorkspace,
  readRestoreRecords,
  readRestoreTouchState,
  readRetiredPeerCapture,
  readTurnCaptureSummaryFromEvidence,
  resolveRecordSettlement,
  type RestoreRecord,
  type RestoreRecordSource,
  toPeerCaptureEvidence,
  turnCaptureSummaryLegacyEffectDoneSql,
} from "../checkpoints/fileEvidence.ts";
import { displayReferences, shownText } from "@suco/protocol";
import { legacyWorkspaceId } from "../workspaces/binding.ts";
import type {
  ArtifactRef,
  ComposerStash,
  Effort,
  EffortSource,
  FailedAssetBinding,
  InlineAssetBinding,
  ResourceRef,
  FileConflict,
  FileIdentity,
  FileToucher,
  FileTouchSource,
  GuestTurn,
  Item,
  ItemContent,
  MessageOrigin,
  ModelSelection,
  OrchestrationSnapshot,
  PauseReason,
  PermissionMode,
  ProviderId,
  Project,
  QuestionReplyRef,
  Workspace,
  QueueEntry,
  RuntimeAnswer,
  RuntimeRequest,
  RuntimeRequestRecord,
  RequestStatus,
  ScopeCheck,
  Task,
  TaskContextMode,
  TaskSource,
  TaskStatus,
  Thread,
  ThreadGroup,
  ThreadHistory,
  ThreadOrigin,
  TokenUsage,
  Turn,
  TurnChecklist,
  TurnDeliveries,
  TurnHandoff,
  TurnRequester,
  TurnStatus,
  UiSubmittedActionRef,
} from "@suco/protocol";
import {
  ArtifactRef as ArtifactRefSchema,
  isCodexWriterConflict,
  ComposerStash as ComposerStashSchema,
  ResourceRef as RefSchema,
  TurnCapture,
  TurnChangeSet,
  cutText,
  DEFAULT_KNOWN_PROVIDERS,
  FILE_CONFLICT_SHOW_MS,
  FILE_TOUCHED_BY_MAX,
  normalizePersistedSkillMentions,
  parseStoredSettings,
  type Settings,
  type StoredSettingsInspection,
  SideAnchor,
  TASK_DELIVERABLES_MAX,
  TASK_WAVE_TITLE_MAX_LENGTH,
  TurnChecklist as TurnChecklistSchema,
} from "@suco/protocol";
import { ResourceCatalog } from "../resources/model.ts";
import {
  type MessageSearchOptions,
  searchMessages,
  searchThreadMessages,
  type ThreadMessageSearchOptions,
} from "../search/messages.ts";
import type { Database } from "../storage/db.ts";

// The captured_touches view uses turn completion for display. A conflict window must
// use each matching tool's own time, including the two endpoints of a split rename.
// Query turn_file_changes once and pin the join order with CROSS JOIN so SQLite looks
// up each matching tool item by primary key (id) instead of scanning items_turn × turn_file_changes.
const capturedEdits = `SELECT h.project_id,t.thread_id,substr(ep.repo_path,length(s.scope_prefix)+1) AS path,
    t.id AS turn_id,ep.physical_key,i.updated_at AS touched_at
  FROM (
    SELECT change_set_id,repo_path,json_extract(runtime_evidence,'$.physicalKey') AS physical_key,tool_evidence
      FROM turn_file_changes WHERE attribution!='unknown'
    UNION ALL
    SELECT change_set_id,old_repo_path,json_extract(runtime_evidence,'$.oldPhysicalKey'),tool_evidence
      FROM turn_file_changes WHERE attribution!='unknown' AND old_repo_path IS NOT NULL
  ) ep
  JOIN turn_change_sets s ON s.id=ep.change_set_id
  JOIN turns t ON t.id=s.turn_id
  JOIN threads h ON h.id=t.thread_id
  CROSS JOIN json_each(ep.tool_evidence) e
  CROSS JOIN items i ON i.id=json_extract(e.value,'$.itemId') AND i.turn_id=t.id
  WHERE h.origin!='side'
    AND json_extract(e.value,'$.repoPath')=ep.repo_path
    AND json_extract(e.value,'$.physicalKey')=ep.physical_key
    AND s.capture_version=(SELECT max(capture_version) FROM turn_change_sets WHERE turn_id=t.id)`;

/** The latest change a conversation recorded of a file (`file_touches`). */
export interface FileTouch {
  threadId: string;
  path: string;
  projectId: string;
  turnId: string | null;
  source: FileTouchSource;
  touchedAt: number;
  /** The latest `tool` record's own time, independent of a later checkpoint merge. */
  toolAt: number | null;
}

interface FileTouchRow {
  thread_id: string;
  path: string;
  project_id: string;
  turn_id: string | null;
  source: FileTouchSource;
  touched_at: number;
  tool_at: number | null;
}

const toFileTouch = (r: FileTouchRow): FileTouch => ({
  threadId: r.thread_id,
  path: r.path,
  projectId: r.project_id,
  turnId: r.turn_id,
  source: r.source,
  touchedAt: r.touched_at,
  toolAt: r.tool_at,
});

interface FileConflictRow {
  thread_id: string;
  other_thread_id: string;
  path: string;
  project_id: string;
  touched_at: number;
  other_touched_at: number;
  notified_at: number | null;
}

const toFileConflict = (r: FileConflictRow): FileConflict => ({
  threadId: r.thread_id,
  otherThreadId: r.other_thread_id,
  projectId: r.project_id,
  path: r.path,
  touchedAt: r.touched_at,
  otherTouchedAt: r.other_touched_at,
  notifiedAt: r.notified_at,
});

interface ProjectRow {
  id: string;
  name: string;
  default_workspace_id: string;
  created_at: number;
  updated_at: number;
}

interface ComposerStashRow {
  id: string;
  doc_json: string;
  text: string;
  resources: string;
  source_kind: "thread" | "side" | "home";
  source_thread_id: string | null;
  source_project_id: string | null;
  source_title: string;
  source_workspace_key: string | null;
  created_at: number;
}

const toComposerStash = (r: ComposerStashRow): ComposerStash =>
  ComposerStashSchema.parse({
    id: r.id,
    doc: JSON.parse(r.doc_json),
    text: r.text,
    resources: JSON.parse(r.resources),
    source: {
      kind: r.source_kind,
      threadId: r.source_thread_id,
      projectId: r.source_project_id,
      title: r.source_title,
      ...(r.source_workspace_key !== null ? { workspaceKey: r.source_workspace_key } : {}),
    },
    createdAt: r.created_at,
  });

interface GroupRow {
  id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

const toGroup = (r: GroupRow): ThreadGroup => ({
  id: r.id,
  name: r.name,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

interface ThreadRow {
  workspace_id: string;
  id: string;
  project_id: string | null;
  title: string;
  parent_thread_id: string | null;
  root_thread_id: string;
  depth: number;
  origin: string;
  model: string;
  permission_mode: string;
  pinned_at: number | null;
  archived_at: number | null;
  archived_with: string | null;
  context_clear_pending: number;
  user_messaged_at: number | null;
  promoted_at: number | null;
  parent_summary_through: number | null;
  parent_summary_after: number | null;
  group_id: string | null;
  promoted_from_side_id: string | null;
  created_at: number;
  updated_at: number;
}

interface TurnRow {
  workspace_id: string;
  workspace_version: number;
  id: string;
  thread_id: string;
  ordinal: number;
  status: string;
  requested_by: string;
  fresh_context: number;
  undone_at: number | null;
  handoff: string | null;
  checklist: string | null;
  task_id: string | null;
  generation: number | null;
  guest: string | null;
  expected_permission_mode: string | null;
  applied_effort: string | null;
  effort_source: string | null;
  model: string;
  native_turn_id: string | null;
  interrupt_requested_at: number | null;
  error: string | null;
  usage: string | null;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
}

interface ItemRow {
  id: string;
  thread_id: string;
  turn_id: string;
  ordinal: number;
  content: string;
  created_at: number;
  updated_at: number;
}

interface QueueRow {
  id: string;
  thread_id: string;
  text: string;
  resources: string;
  inline_assets: string | null;
  failed_assets: string | null;
  asset_binding_truncated: number;
  position: number;
  steering: number;
  preparing: number;
  prepare_id: string | null;
  paused_at: number | null;
  pause_reason: string | null;
  origin: string;
  task_id: string | null;
  generation: number | null;
  message_references: string;
  session_context: string | null;
  skill_mentions: string | null;
  guest: string | null;
  expected_permission_mode: string | null;
  ui_action: string | null;
  question_reply: string | null;
  created_at: number;
}

interface RequestRow {
  runtime_instance_id: string | null;
  pending_version: number;
  id: string;
  thread_id: string;
  turn_id: string | null;
  ordinal: number;
  request: string;
  status: string;
  answer: string | null;
  delivery_status: string | null;
  created_at: number;
  closed_at: number | null;
}

const toProject = (r: ProjectRow): Project => ({
  id: r.id,
  name: r.name,
  defaultWorkspaceId: r.default_workspace_id,
  createdAt: r.created_at,
});

/** A turn's package as recorded; those from before `fromParent` was kept were all the thread's own. */
function toHandoff(json: string): TurnHandoff {
  const handoff = JSON.parse(json) as Omit<TurnHandoff, "fromParent"> & { fromParent?: boolean };
  return { ...handoff, fromParent: handoff.fromParent ?? false };
}

/** A turn's progress checklist snapshot as recorded; logs context and falls back to `null` if malformed. */
function toChecklist(json: string | null, turnId: string): TurnChecklist | null {
  if (json === null) return null;
  try {
    const parsed = TurnChecklistSchema.safeParse(JSON.parse(json));
    if (parsed.success) return parsed.data;
    console.error(`[readModel] invalid checklist on turn ${turnId}: ${parsed.error.message}`);
    return null;
  } catch (error) {
    console.error(
      `[readModel] malformed checklist JSON on turn ${turnId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

const toThread = (r: ThreadRow): Thread => ({
  id: r.id,
  workspaceId: r.workspace_id,
  projectId: r.project_id,
  title: r.title,
  parentThreadId: r.parent_thread_id,
  rootThreadId: r.root_thread_id,
  depth: r.depth,
  origin: r.origin as ThreadOrigin,
  model: JSON.parse(r.model) as ModelSelection,
  permissionMode: r.permission_mode as PermissionMode,
  pinnedAt: r.pinned_at,
  archivedAt: r.archived_at,
  archivedWith: r.archived_with,
  contextClearPending: r.context_clear_pending === 1,
  userMessagedAt: r.user_messaged_at,
  promotedAt: r.promoted_at,
  parentSummaryThrough: r.parent_summary_through,
  parentSummaryAfter: r.parent_summary_after,
  groupId: r.group_id,
  ...(r.promoted_from_side_id ? { promotedFromSideId: r.promoted_from_side_id } : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/**
 * Rows (alias `alias`) in (`:after`, `:before`) of `:thread` that the provider conversation `:conversation` has not
 * seen: it did not run their turn and was not handed their range.
 */
const unseen = (alias: string) => `
    ${alias}.thread_id = :thread AND ${alias}.ordinal > :after AND ${alias}.ordinal < :before
    AND NOT EXISTS (SELECT 1 FROM turns c WHERE c.id = ${alias}.turn_id AND c.conversation = :conversation
      AND c.started_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM turns h WHERE h.thread_id = :thread AND h.conversation = :conversation
      AND h.handoff IS NOT NULL AND ${alias}.ordinal > json_extract(h.handoff, '$.after')
      AND ${alias}.ordinal <= json_extract(h.handoff, '$.through'))`;

/** Records a handoff read left out (only the newest are read): ranges of item ordinals and of failed turns. */
export interface OlderRecords {
  count: number;
  items: { from: number; to: number } | null;
  errors: { from: number; to: number } | null;
}

/** What a handoff package is picked from (`handoffSource`). */
export interface HandoffSource {
  items: Item[];
  requests: RuntimeRequestRecord[];
  turns: Turn[];
  /** Failed turns' errors, each placed at the turn's last item. */
  errors: { turn: Turn; at: number }[];
  /** Records left out before selection: how many, the ordinals of the items and the turns of the errors. */
  older: OlderRecords | null;
}

const toTurn = (r: TurnRow): Turn => ({
  workspaceId: r.workspace_id,
  workspaceVersion: r.workspace_version,
  id: r.id,
  threadId: r.thread_id,
  ordinal: r.ordinal,
  status: r.status as TurnStatus,
  requestedBy: r.requested_by as TurnRequester,
  model: JSON.parse(r.model) as ModelSelection,
  freshContext: r.fresh_context === 1,
  undoneAt: r.undone_at,
  handoff: r.handoff === null ? null : toHandoff(r.handoff),
  checklist: toChecklist(r.checklist, r.id),
  taskId: r.task_id,
  generation: r.generation,
  guest: r.guest === null ? null : (JSON.parse(r.guest) as GuestTurn),
  ...(r.expected_permission_mode ? { expectedPermissionMode: r.expected_permission_mode as PermissionMode } : {}),
  ...(r.effort_source !== null
    ? { appliedEffort: (r.applied_effort as Effort | null) ?? null, effortSource: r.effort_source as EffortSource }
    : r.applied_effort !== null
      ? { appliedEffort: r.applied_effort as Effort }
      : {}),
  nativeTurnId: r.native_turn_id,
  interruptRequestedAt: r.interrupt_requested_at,
  error: r.error,
  usage: r.usage === null ? null : (JSON.parse(r.usage) as TokenUsage),
  createdAt: r.created_at,
  startedAt: r.started_at,
  completedAt: r.completed_at,
});

const toItem = (r: ItemRow): Item => {
  const parsed = JSON.parse(r.content) as ItemContent;
  const content: ItemContent =
    parsed.kind === "user_message" && "skills" in parsed && parsed.skills !== undefined
      ? { ...parsed, skills: normalizePersistedSkillMentions(parsed.skills) }
      : parsed;
  return {
    id: r.id,
    threadId: r.thread_id,
    turnId: r.turn_id,
    ordinal: r.ordinal,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...content,
  };
};

function addQuestionIndices(target: Set<number>, raw: unknown): void {
  if (raw === null || raw === undefined) return;
  for (const value of JSON.parse(raw as string) as number[]) target.add(value);
}

const toQueueEntry = (r: QueueRow): QueueEntry => {
  const pauseReason =
    r.pause_reason === "skill_provider_changed" ? "skill_unavailable" : (r.pause_reason as PauseReason | null);
  const skills = r.skill_mentions !== null ? normalizePersistedSkillMentions(JSON.parse(r.skill_mentions)) : undefined;
  return {
    id: r.id,
    threadId: r.thread_id,
    text: r.text,
    resources: JSON.parse(r.resources) as ResourceRef[],
    ...(r.inline_assets ? { inlineAssets: JSON.parse(r.inline_assets) as InlineAssetBinding[] } : {}),
    ...(r.failed_assets ? { failedAssets: JSON.parse(r.failed_assets) as FailedAssetBinding[] } : {}),
    ...(r.asset_binding_truncated === 1 ? { assetBindingTruncated: true as const } : {}),
    position: r.position,
    steering: r.steering === 1,
    preparing: r.preparing === 1,
    pausedAt: r.paused_at,
    pauseReason,
    origin: r.origin as MessageOrigin,
    taskId: r.task_id,
    generation: r.generation,
    references: JSON.parse(r.message_references) as string[],
    ...(r.session_context ? { session: JSON.parse(r.session_context) as QueueEntry["session"] } : {}),
    ...(skills !== undefined ? { skills } : {}),
    guest: r.guest === null ? null : (JSON.parse(r.guest) as GuestTurn),
    ...(r.expected_permission_mode ? { expectedPermissionMode: r.expected_permission_mode as PermissionMode } : {}),
    ...(r.ui_action !== null ? { uiAction: JSON.parse(r.ui_action) as UiSubmittedActionRef } : {}),
    ...(r.question_reply !== null ? { questionReply: JSON.parse(r.question_reply) as QuestionReplyRef } : {}),
    createdAt: r.created_at,
  };
};

interface TaskRow {
  resources: string | null;
  total_deliverables: number | null;
  deliverables_truncated: number;
  worktree_id: string | null;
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
  source: string;
  generation: number;
  status: string;
  summary: string | null;
  error: string | null;
  outer_task_id: string | null;
  outer_generation: number | null;
  started_at: number | null;
  work_ms: number;
  result_turn_id: string | null;
  ordinal: number;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  write_scope: string | null;
  scope_check: string | null;
  number: number;
  wave_id: string | null;
  wave_title: string | null;
  wave_started_at: number | null;
  followup_model: string | null;
  result_turn_model?: string | null;
  result_applied_effort?: string | null;
  result_effort_source?: string | null;
}

const TASK_SELECT = `SELECT tasks.*, result_turn.model AS result_turn_model, result_turn.applied_effort AS result_applied_effort, result_turn.effort_source AS result_effort_source
  FROM tasks LEFT JOIN turns result_turn ON result_turn.id = tasks.result_turn_id`;

const toTask = (r: TaskRow): Task => {
  const target = JSON.parse(r.target) as ModelSelection;
  const resultModel =
    r.result_turn_model !== undefined && r.result_turn_model !== null
      ? (JSON.parse(r.result_turn_model) as ModelSelection)
      : undefined;
  const hasResultEffort = r.result_effort_source !== undefined && r.result_effort_source !== null;
  const includeResultModel =
    resultModel !== undefined &&
    (hasResultEffort ||
      resultModel.provider !== target.provider ||
      resultModel.model !== target.model ||
      resultModel.speed !== target.speed);
  return {
    ...(r.worktree_id ? { workspaceMode: "worktree", workspaceId: r.worktree_id } : {}),
    id: r.id,
    requesterThreadId: r.requester_thread_id,
    ...(r.resources ? { resources: JSON.parse(r.resources) as ResourceRef[] } : {}),
    ...(r.total_deliverables !== null && r.total_deliverables !== undefined
      ? { totalDeliverables: r.total_deliverables }
      : {}),
    ...(r.deliverables_truncated === 1 ? { deliverablesTruncated: true as const } : {}),
    childThreadId: r.child_thread_id,
    title: r.title,
    task: r.task,
    context: r.context,
    projectId: r.project_id,
    target,
    ...(r.followup_model ? { followupModel: JSON.parse(r.followup_model) as ModelSelection } : {}),
    contextMode: r.context_mode as TaskContextMode,
    permissionMode: r.permission_mode as PermissionMode,
    writeScope: r.write_scope === null ? null : (JSON.parse(r.write_scope) as string[]),
    scopeCheck: r.scope_check === null ? null : (JSON.parse(r.scope_check) as ScopeCheck),
    source: r.source as TaskSource,
    generation: r.generation,
    status: r.status as TaskStatus,
    summary: r.summary,
    error: r.error,
    outerTaskId: r.outer_task_id,
    outerGeneration: r.outer_generation,
    startedAt: r.started_at,
    workMs: r.work_ms,
    resultTurnId: r.result_turn_id,
    ...(includeResultModel ? { resultModel } : {}),
    ...(hasResultEffort
      ? {
          resultAppliedEffort: (r.result_applied_effort ?? null) as Effort | null,
          resultEffortSource: r.result_effort_source as EffortSource,
        }
      : {}),
    ordinal: r.ordinal,
    number: r.number,
    // Written with every task since migration 15, which filled them in for the ones before.
    waveId: r.wave_id ?? r.id,
    waveTitle: r.wave_title ?? cutText(r.title, TASK_WAVE_TITLE_MAX_LENGTH, "…"),
    waveStartedAt: r.wave_started_at ?? r.created_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at,
  };
};

const toRequest = (r: RequestRow): RuntimeRequestRecord => ({
  runtimeInstanceId: r.runtime_instance_id,
  pendingVersion: r.pending_version,
  id: r.id,
  threadId: r.thread_id,
  turnId: r.turn_id,
  ordinal: r.ordinal,
  request: JSON.parse(r.request) as RuntimeRequest,
  status: r.status as RequestStatus,
  answer: r.answer === null ? null : (JSON.parse(r.answer) as RuntimeAnswer),
  ...(r.delivery_status !== null
    ? { deliveryStatus: r.delivery_status as RuntimeRequestRecord["deliveryStatus"] }
    : {}),
  createdAt: r.created_at,
  closedAt: r.closed_at,
});

const workspaceColumns = `SELECT checkout_id AS checkoutId, managed, delivery_state AS deliveryState,id, environment_id AS environmentId, project_id AS projectId, kind, path, version,
  source_workspace_id AS sourceWorkspaceId, base_ref AS baseRef, branch, created_at AS createdAt, updated_at AS updatedAt FROM workspaces`;

const TURN_CHANGE_SET_COLUMNS = `s.id, s.environment_id AS environmentId, s.workspace_id AS workspaceId,
  s.workspace_version AS workspaceVersion, s.checkout_id AS checkoutId, s.turn_id AS turnId,
  s.capture_version AS captureVersion, s.before_ref AS beforeRef, s.after_ref AS afterRef,
  s.before_tree AS beforeTree, s.after_tree AS afterTree, s.scope_prefix AS scopePrefix,
  s.status, s.complete, s.failure_reason AS failureReason, s.created_at AS createdAt, s.updated_at AS updatedAt`;

/** Reads the projections. Synchronous: inside a dispatch it sees the transaction's own writes. */
export class ReadModel {
  readonly #db: Database;
  readonly #knownProviders: readonly ProviderId[];
  #cachedCatalog: ResourceCatalog | null | undefined;

  constructor(db: Database, options: { knownProviders?: readonly ProviderId[]; environmentId?: string } = {}) {
    this.#db = db;
    this.#knownProviders = options.knownProviders ?? DEFAULT_KNOWN_PROVIDERS;
    if (options.environmentId) {
      this.#cachedCatalog = new ResourceCatalog(db, options.environmentId);
    }
  }

  #catalog(): ResourceCatalog | null {
    if (this.#cachedCatalog !== undefined) return this.#cachedCatalog;
    const row = this.#db.prepare("SELECT value FROM host_meta WHERE key = 'environment_id'").get() as
      | { value: string }
      | undefined;
    if (!row) return null;
    this.#cachedCatalog = new ResourceCatalog(this.#db, String(row.value));
    return this.#cachedCatalog;
  }

  /** Read-only short handle formatter for projections (`null` if no handle has been allocated). */
  formatShortRef(ref: ResourceRef): string | null {
    return this.#catalog()?.formatShortRef(ref) ?? null;
  }

  workspace(id: string): Workspace | undefined {
    const row = this.#db.prepare(workspaceColumns + " WHERE id=?").get(id);
    return row && ({ ...row, managed: row.managed === 1 } as Workspace);
  }

  requireWorkspace(id: string): Workspace {
    const workspace = this.workspace(id);
    if (!workspace) throw new Error(`missing workspace ${id}`);
    return workspace;
  }

  workspaces(): Workspace[] {
    return this.#db
      .prepare(workspaceColumns + " ORDER BY created_at,id")
      .all()
      .map((row) => ({ ...row, managed: row.managed === 1 }) as Workspace);
  }

  project(id: string): Project | undefined {
    const row = this.#db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
    return row && toProject(row);
  }

  projectByPath(path: string): Project | undefined {
    const row = this.#db
      .prepare("SELECT p.* FROM projects p JOIN workspaces w ON p.default_workspace_id=w.id WHERE w.path = ?")
      .get(path) as ProjectRow | undefined;
    return row && toProject(row);
  }

  projects(): Project[] {
    return (this.#db.prepare("SELECT * FROM projects ORDER BY created_at, id").all() as unknown as ProjectRow[]).map(
      toProject,
    );
  }

  group(id: string): ThreadGroup | undefined {
    const row = this.#db.prepare("SELECT * FROM groups WHERE id = ?").get(id) as GroupRow | undefined;
    return row && toGroup(row);
  }

  /** Sidebar groups, oldest first (as projects are). */
  groups(): ThreadGroup[] {
    return (this.#db.prepare("SELECT * FROM groups ORDER BY created_at, id").all() as unknown as GroupRow[]).map(
      toGroup,
    );
  }

  thread(id: string): Thread | undefined {
    const row = this.#db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as ThreadRow | undefined;
    return row && toThread(row);
  }

  threads(): Thread[] {
    return (this.#db.prepare("SELECT * FROM threads ORDER BY created_at, id").all() as unknown as ThreadRow[]).map(
      toThread,
    );
  }

  artifactHeads(threadId: string) {
    return this.#db.prepare("SELECT id,head_revision_id FROM artifacts WHERE thread_id=? ORDER BY id").all(threadId);
  }

  /** All provider-native thread IDs ever bound or recorded for `threadId` (for redacting shared diagnostics). */
  knownNativeThreadIds(threadId: string): string[] {
    const ids = new Set<string>();
    for (const row of this.#db
      .prepare(
        `SELECT native_thread_id AS id FROM provider_threads WHERE thread_id = ?1
         UNION SELECT native_thread_id AS id FROM guest_threads WHERE thread_id = ?1
         UNION SELECT DISTINCT conversation AS id FROM turns WHERE thread_id = ?1 AND conversation IS NOT NULL`,
      )
      .all(threadId) as { id: string | null }[]) {
      if (row.id) ids.add(row.id);
    }
    const anchor = this.sideAnchor(threadId);
    if (anchor?.mainNativeId) ids.add(anchor.mainNativeId);
    return [...ids];
  }

  /** Where the side chat `threadId` branched off its main conversation; `null` for any other thread. */
  sideAnchor(threadId: string): SideAnchor | null {
    const row = this.#db.prepare("SELECT side_anchor FROM threads WHERE id = ? AND origin = 'side'").get(threadId) as
      | { side_anchor: string | null }
      | undefined;
    return row?.side_anchor ? SideAnchor.parse(JSON.parse(row.side_anchor)) : null;
  }

  /** The side chat of `ownerThreadId` (one at a time), the newest should there be more. */
  sideChatOf(ownerThreadId: string): Thread | undefined {
    const row = this.#db
      .prepare(
        "SELECT * FROM threads WHERE parent_thread_id = ? AND origin = 'side' ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(ownerThreadId) as ThreadRow | undefined;
    return row && toThread(row);
  }

  threadsInProject(projectId: string): Thread[] {
    return (
      this.#db
        .prepare("SELECT * FROM threads WHERE project_id = ? ORDER BY created_at, id")
        .all(projectId) as unknown as ThreadRow[]
    ).map(toThread);
  }

  /** Every descendant of `threadId`, parents before children. */
  descendants(threadId: string): Thread[] {
    const rows = this.#db
      .prepare(
        `WITH RECURSIVE tree(id, level) AS (
           SELECT id, 1 FROM threads WHERE parent_thread_id = ?
           UNION ALL
           SELECT t.id, tree.level + 1 FROM threads t JOIN tree ON t.parent_thread_id = tree.id
         )
         SELECT threads.* FROM tree JOIN threads ON threads.id = tree.id ORDER BY tree.level, threads.created_at, threads.id`,
      )
      .all(threadId) as unknown as ThreadRow[];
    return rows.map(toThread);
  }

  turn(id: string): Turn | undefined {
    const row = this.#db.prepare("SELECT * FROM turns WHERE id = ?").get(id) as TurnRow | undefined;
    return row && toTurn(row);
  }

  /** The thread's pending or running turn; there is at most one. */
  activeTurn(threadId: string): Turn | undefined {
    const row = this.#db
      .prepare("SELECT * FROM turns WHERE thread_id = ? AND status IN ('pending', 'running')")
      .get(threadId) as TurnRow | undefined;
    return row && toTurn(row);
  }

  activeTurns(): Turn[] {
    return (
      this.#db
        .prepare("SELECT * FROM turns WHERE status IN ('pending', 'running') ORDER BY thread_id, ordinal")
        .all() as unknown as TurnRow[]
    ).map(toTurn);
  }

  /** The thread's most recent turn, finished or not. */
  latestTurn(threadId: string): Turn | undefined {
    const row = this.#db
      .prepare("SELECT * FROM turns WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1")
      .get(threadId) as TurnRow | undefined;
    return row && toTurn(row);
  }

  /** The thread's most recent turn matching `nativeTurnId`, finished or not. */
  turnByNativeId(threadId: string, nativeTurnId: string): Turn | undefined {
    const row = this.#db
      .prepare("SELECT * FROM turns WHERE thread_id = ? AND native_turn_id = ? ORDER BY ordinal DESC LIMIT 1")
      .get(threadId, nativeTurnId) as TurnRow | undefined;
    return row && toTurn(row);
  }

  /** All items recorded on `turnId`, in thread ordinal order. */
  turnItems(turnId: string): Item[] {
    return (
      this.#db.prepare("SELECT * FROM items WHERE turn_id = ? ORDER BY ordinal").all(turnId) as unknown as ItemRow[]
    ).map(toItem);
  }

  /** Only `user_message` and `assistant_message` items on `turnId` (skips tool outputs & reasoning). */
  turnMessageItems(turnId: string): Array<Extract<Item, { kind: "user_message" | "assistant_message" }>> {
    return (
      this.#db
        .prepare(
          "SELECT * FROM items WHERE turn_id = ? AND kind IN ('user_message', 'assistant_message') ORDER BY ordinal",
        )
        .all(turnId) as unknown as ItemRow[]
    )
      .map(toItem)
      .filter(
        (i): i is Extract<Item, { kind: "user_message" | "assistant_message" }> =>
          i.kind === "user_message" || i.kind === "assistant_message",
      );
  }

  /** Narrow `EXISTS` check for whether `turnId` has a formal `artifact_delivery` item carrying `revisionId`. */
  hasTurnArtifactDelivery(threadId: string, turnId: string, revisionId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 FROM items
         WHERE turn_id = ? AND thread_id = ? AND kind = 'artifact_delivery'
           AND EXISTS (
             SELECT 1 FROM json_each(content, '$.resources') j
             WHERE json_extract(j.value, '$.revisionId') = ?
           )
         LIMIT 1`,
      )
      .get(turnId, threadId, revisionId);
    return row !== undefined;
  }

  /** All `tool_call` items recorded on `turnId`, in thread ordinal order. */
  turnToolItems(turnId: string): Array<Extract<Item, { kind: "tool_call" }>> {
    return (
      this.#db
        .prepare("SELECT * FROM items WHERE turn_id = ? AND kind = 'tool_call' ORDER BY ordinal")
        .all(turnId) as unknown as ItemRow[]
    )
      .map(toItem)
      .filter((i): i is Extract<Item, { kind: "tool_call" }> => i.kind === "tool_call");
  }

  /** The thread's turns from `fromOrdinal` on (all of them for 1), in order. */
  turnsFrom(threadId: string, fromOrdinal = 1): Turn[] {
    return (
      this.#db
        .prepare("SELECT * FROM turns WHERE thread_id = ? AND ordinal >= ? ORDER BY ordinal")
        .all(threadId, fromOrdinal) as unknown as TurnRow[]
    ).map(toTurn);
  }

  /**
   * The turns that went to the provider conversation `conversation`: it ran them, or was handed their package,
   * in order, with the provider's id of the last entry each left there (`native_anchor`).
   */
  conversationTurns(threadId: string, conversation: string): { turn: Turn; anchor: string | null }[] {
    return (
      this.#db
        .prepare(
          `SELECT * FROM turns WHERE thread_id = ? AND conversation = ?
             AND (started_at IS NOT NULL OR handoff IS NOT NULL) ORDER BY ordinal`,
        )
        .all(threadId, conversation) as unknown as (TurnRow & { native_anchor: string | null })[]
    ).map((r) => ({ turn: toTurn(r), anchor: r.native_anchor }));
  }

  /** The thread's provider conversations as bound now: its main one per provider and its guests'. */
  conversations(threadId: string): { provider: ProviderId; guestModel: string | null; nativeThreadId: string }[] {
    const main = this.#db
      .prepare("SELECT provider, native_thread_id FROM provider_threads WHERE thread_id = ? ORDER BY provider")
      .all(threadId) as unknown as { provider: ProviderId; native_thread_id: string }[];
    return [
      ...main.map((r) => ({ provider: r.provider, guestModel: null, nativeThreadId: r.native_thread_id })),
      ...this.guestThreads(threadId).map((g) => ({
        provider: g.provider,
        guestModel: g.model,
        nativeThreadId: g.nativeThreadId,
      })),
    ];
  }

  /** The first thread position a turn holds: its earliest item or request. */
  turnStart(turnId: string): number | null {
    const row = this.#db
      .prepare(
        `SELECT min(o) AS o FROM (SELECT min(ordinal) AS o FROM items WHERE turn_id = ?1
           UNION ALL SELECT min(ordinal) FROM runtime_requests WHERE turn_id = ?1)`,
      )
      .get(turnId) as { o: number | null };
    return row.o;
  }

  /** How many messages (the user's and replies with text) the turns from `fromOrdinal` on hold. */
  messagesFrom(threadId: string, fromOrdinal: number): number {
    const row = this.#db
      .prepare(
        `SELECT count(*) AS n FROM items i JOIN turns t ON t.id = i.turn_id
         WHERE t.thread_id = ? AND t.ordinal >= ?
           AND (i.kind = 'user_message' OR (i.kind = 'assistant_message' AND json_extract(i.content, '$.text') != ''))`,
      )
      .get(threadId, fromOrdinal) as { n: number };
    return row.n;
  }

  nextTurnOrdinal(threadId: string): number {
    return (
      this.#db
        .prepare(
          `SELECT max(coalesce((SELECT max(ordinal) FROM turns WHERE thread_id = ?1), 0),
                      coalesce((SELECT turn_ordinal_floor FROM threads WHERE id = ?1), 0)) + 1 AS n`,
        )
        .get(threadId) as { n: number }
    ).n;
  }

  item(id: string): Item | undefined {
    const row = this.#db.prepare("SELECT * FROM items WHERE id = ?").get(id) as ItemRow | undefined;
    return row && toItem(row);
  }

  /**
   * Next position in the thread; items, requests and delegation blocks share the sequence. Positions a rollback
   * discarded stay used (`ordinal_floor`), like turn ordinals (`nextTurnOrdinal`).
   */
  nextItemOrdinal(threadId: string): number {
    return (
      this.#db
        .prepare(
          `SELECT max(coalesce((SELECT max(ordinal) FROM items WHERE thread_id = ?1), 0),
                      coalesce((SELECT max(ordinal) FROM runtime_requests WHERE thread_id = ?1), 0),
                      coalesce((SELECT max(ordinal) FROM tasks WHERE requester_thread_id = ?1), 0),
                      coalesce((SELECT ordinal_floor FROM threads WHERE id = ?1), 0)) + 1 AS n`,
        )
        .get(threadId) as { n: number }
    ).n;
  }

  /** The user message that started the turn. */
  turnInput(turnId: string): Item | undefined {
    const row = this.#db
      .prepare("SELECT * FROM items WHERE turn_id = ? AND kind = 'user_message' ORDER BY ordinal LIMIT 1")
      .get(turnId) as ItemRow | undefined;
    return row && toItem(row);
  }

  /**
   * The latest request the thread took: a message from the user or a task (or follow-up) from its requester's agent.
   * Wake-ups are not requests: they carry on the one before; nor is the thread's own agent handing another model the
   * floor (`invite_reply`): the invited turn carries on the request of the turn that invited it, even when another
   * message ran in between.
   */
  latestRequest(threadId: string): Item | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM items WHERE thread_id = ? AND kind = 'user_message'
           AND coalesce(json_extract(content, '$.origin'), 'user') <> 'system' AND ${NOT_INVITATION}
           AND ordinal <= ?
         ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(threadId, this.#requestBound(threadId)) as ItemRow | undefined;
    return row && toItem(row);
  }

  /**
   * What set the thread's latest work going, for its wave (`waves.ts`): the latest message it took, a wake-up included
   * when it names the task it reports on (that task's request goes on); otherwise `latestRequest`.
   */
  latestWaveMessage(threadId: string): Item | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM items WHERE thread_id = ? AND kind = 'user_message' AND ${NOT_INVITATION} AND ordinal <= ?
         ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(threadId, this.#requestBound(threadId)) as ItemRow | undefined;
    const latest = row && toItem(row);
    if (latest?.kind === "user_message" && (latest.origin !== "system" || latest.taskId !== null)) return latest;
    return this.latestRequest(threadId);
  }

  /** Tool calls of the turn still marked running. */
  runningToolItems(turnId: string): Item[] {
    return (
      this.#db
        .prepare(
          "SELECT * FROM items WHERE turn_id = ? AND kind = 'tool_call' AND json_extract(content, '$.status') = 'running' ORDER BY ordinal",
        )
        .all(turnId) as unknown as ItemRow[]
    ).map(toItem);
  }

  /** Context compaction items of the turn still marked running. */
  runningCompactionItems(turnId: string): Item[] {
    return (
      this.#db
        .prepare(
          "SELECT * FROM items WHERE turn_id = ? AND kind = 'context_compaction' AND json_extract(content, '$.status') = 'running' ORDER BY ordinal",
        )
        .all(turnId) as unknown as ItemRow[]
    ).map(toItem);
  }

  /**
   * Latest provable activity timestamp recorded for `turn` before a Host crash (`host.recover`):
   * if the turn never left `pending` (`startedAt === null`), returns `turn.createdAt`; otherwise the max of
   * `turn.startedAt`, `turn.interruptRequestedAt`, `turn.checklist?.updatedAt` (including explicit clears),
   * its items' `updated_at`, and its requests' timestamps.
   */
  turnLastActivityAt(turn: Turn): number {
    if (turn.startedAt === null) return turn.createdAt;
    const itemMax = (
      this.#db.prepare("SELECT max(updated_at) AS at FROM items WHERE turn_id = ?").get(turn.id) as {
        at: number | null;
      }
    ).at;
    const reqMax = (
      this.#db
        .prepare("SELECT max(coalesce(closed_at, created_at)) AS at FROM runtime_requests WHERE turn_id = ?")
        .get(turn.id) as { at: number | null }
    ).at;
    return Math.max(
      turn.startedAt,
      turn.interruptRequestedAt ?? 0,
      turn.checklist?.updatedAt ?? 0,
      itemMax ?? 0,
      reqMax ?? 0,
    );
  }

  queueEntry(id: string): QueueEntry | undefined {
    const row = this.#db.prepare("SELECT * FROM queue_entries WHERE id = ?").get(id) as QueueRow | undefined;
    return row && toQueueEntry(row);
  }

  /** Unique non-reused token for `queue.prepareRequested` / `queue.prepareResolved` staleness guards. */
  queuePrepareId(id: string): string | null {
    const row = this.#db.prepare("SELECT prepare_id FROM queue_entries WHERE id = ?").get(id) as
      | { prepare_id: string | null }
      | undefined;
    return row?.prepare_id ?? null;
  }

  /** The thread's queue in run order. */
  queue(threadId: string): QueueEntry[] {
    return (
      this.#db
        .prepare("SELECT * FROM queue_entries WHERE thread_id = ? ORDER BY position, created_at, id")
        .all(threadId) as unknown as QueueRow[]
    ).map(toQueueEntry);
  }

  /** Threads with at least one queued entry. */
  threadsWithQueue(): string[] {
    return (
      this.#db.prepare("SELECT DISTINCT thread_id FROM queue_entries ORDER BY thread_id").all() as unknown as {
        thread_id: string;
      }[]
    ).map((r) => r.thread_id);
  }

  request(id: string): RuntimeRequestRecord | undefined {
    const row = this.#db.prepare("SELECT * FROM runtime_requests WHERE id = ?").get(id) as RequestRow | undefined;
    return row && toRequest(row);
  }

  /** Only the original approval mentions future follow-ups. */
  initialBillingApproved(task: Task, model: ModelSelection): boolean {
    const { target } = task;
    if (target.provider !== model.provider || target.model !== model.model || target.speed !== model.speed)
      return false;
    return Boolean(
      this.#db
        .prepare(
          `SELECT 1 FROM runtime_requests
       WHERE thread_id = ? AND turn_id IS NULL AND status = 'answered'
         AND json_extract(request, '$.kind') = 'delegation_approval'
         AND json_extract(request, '$.taskId') = ?
         AND json_extract(request, '$.followup') IS NULL
         AND json_extract(request, '$.extraBillingSpeed') IS NOT NULL
         AND json_extract(answer, '$.kind') = 'approve' LIMIT 1`,
        )
        .get(task.requesterThreadId, task.id),
    );
  }

  /** Pending requests, of one thread or of all. */
  pendingRequests(threadId?: string): RuntimeRequestRecord[] {
    const rows = (threadId === undefined
      ? this.#db.prepare("SELECT * FROM runtime_requests WHERE status = 'pending' ORDER BY created_at, id").all()
      : this.#db
          .prepare("SELECT * FROM runtime_requests WHERE thread_id = ? AND status = 'pending' ORDER BY created_at, id")
          .all(threadId)) as unknown as RequestRow[];
    return rows.map(toRequest);
  }

  /** Answered requests whose provider delivery was still in flight (used by `host.recover` -> `uncertain`). */
  pendingDeliveryRequests(): RuntimeRequestRecord[] {
    const rows = this.#db
      .prepare(
        "SELECT * FROM runtime_requests WHERE status = 'answered' AND delivery_status = 'pending' ORDER BY created_at, id",
      )
      .all() as unknown as RequestRow[];
    return rows.map(toRequest);
  }

  /** Answered non-delegation request ids in turns `<= throughTurnOrdinal` whose delivery is still `pending`. */
  pendingDeliveryRequestIdsThrough(threadId: string, throughTurnOrdinal: number): string[] {
    const rows = this.#db
      .prepare(
        `SELECT r.id FROM runtime_requests r
         JOIN turns t ON t.id = r.turn_id
         WHERE r.thread_id = ? AND t.ordinal <= ?
           AND r.status = 'answered' AND r.delivery_status = 'pending'
           AND json_extract(r.request, '$.kind') <> 'delegation_approval'`,
      )
      .all(threadId, throughTurnOrdinal) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** Whether any answered non-delegation request in turns `<= throughTurnOrdinal` still has `delivery_status = 'pending'`. */
  hasPendingDeliveryThrough(threadId: string, throughTurnOrdinal: number): boolean {
    return this.pendingDeliveryRequestIdsThrough(threadId, throughTurnOrdinal).length > 0;
  }

  /** Answered non-delegation request ids in `threadId` whose provider delivery is still `pending`. */
  pendingDeliveryRequestIdsForThread(threadId: string): string[] {
    const rows = this.#db
      .prepare(
        `SELECT id FROM runtime_requests
         WHERE thread_id = ?
           AND status = 'answered' AND delivery_status = 'pending'
           AND json_extract(request, '$.kind') <> 'delegation_approval'`,
      )
      .all(threadId) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** Whether any answered non-delegation request in `threadId` still has `delivery_status = 'pending'`. */
  hasPendingDeliveryForThread(threadId: string): boolean {
    return this.pendingDeliveryRequestIdsForThread(threadId).length > 0;
  }

  /** Is this id already used by a queued message or an item? Message ids are global. */
  messageIdTaken(id: string): boolean {
    return (
      this.#db
        .prepare("SELECT 1 FROM queue_entries WHERE id = ? UNION ALL SELECT 1 FROM items WHERE id = ?")
        .get(id, id) !== undefined
    );
  }

  /**
   * True when the Generative UI card action `(sourceItemId, source, blockIndex, actionId)` has already been
   * submitted in `threadId` (either persisted as a `user_message` item or waiting in `queue_entries`).
   */
  hasSubmittedUiAction(threadId: string, uiAction: UiSubmittedActionRef): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM items
           WHERE thread_id = ?1 AND kind = 'user_message'
             AND json_extract(content, '$.uiAction.sourceItemId') = ?2
             AND json_extract(content, '$.uiAction.source') = ?3
             AND json_extract(content, '$.uiAction.blockIndex') = ?4
             AND json_extract(content, '$.uiAction.actionId') = ?5
           UNION ALL
           SELECT 1 FROM queue_entries
           WHERE thread_id = ?1 AND ui_action IS NOT NULL
             AND json_extract(ui_action, '$.sourceItemId') = ?2
             AND json_extract(ui_action, '$.source') = ?3
             AND json_extract(ui_action, '$.blockIndex') = ?4
             AND json_extract(ui_action, '$.actionId') = ?5
           LIMIT 1`,
        )
        .get(threadId, uiAction.sourceItemId, uiAction.source, uiAction.blockIndex, uiAction.actionId) !== undefined
    );
  }

  /**
   * Returns confirmed answered, in-flight (`steering`), and uncertain (`steer_uncertain`) 0-based
   * question indices for `sourceItemId` in `threadId`.
   */
  messageQuestionStates(
    threadId: string,
    sourceItemId: string,
  ): { answered: Set<number>; inFlight: Set<number>; uncertain: Set<number> } {
    const answered = new Set<number>();
    const inFlight = new Set<number>();
    const uncertain = new Set<number>();
    const itemRows = this.#db
      .prepare(
        `SELECT json_extract(content, '$.questionReply.questionIndices') AS indices
         FROM items
         WHERE thread_id = ?1 AND kind = 'user_message'
           AND json_extract(content, '$.questionReply.sourceItemId') = ?2`,
      )
      .all(threadId, sourceItemId) as Array<{ indices: unknown }>;
    for (const row of itemRows) addQuestionIndices(answered, row.indices);

    const queueRows = this.#db
      .prepare(
        `SELECT steering, json_extract(question_reply, '$.questionIndices') AS indices
         FROM queue_entries
         WHERE thread_id = ?1 AND question_reply IS NOT NULL
           AND json_extract(question_reply, '$.sourceItemId') = ?2`,
      )
      .all(threadId, sourceItemId) as Array<{ steering: number; indices: unknown }>;
    for (const row of queueRows) addQuestionIndices(row.steering === 1 ? inFlight : uncertain, row.indices);

    return { answered, inFlight, uncertain };
  }

  /** Where the thread's current provider context starts: the first ordinal of the last `/clear`ed turn, or 1. */
  contextStart(threadId: string, throughOrdinal?: number): number {
    const row =
      throughOrdinal === undefined
        ? (this.#db
            .prepare(
              `SELECT min(i.ordinal) AS o FROM items i WHERE i.turn_id = (
                 SELECT id FROM turns WHERE thread_id = ? AND fresh_context = 1 ORDER BY ordinal DESC LIMIT 1)`,
            )
            .get(threadId) as { o: number | null })
        : (this.#db
            .prepare(
              `SELECT min(i.ordinal) AS o FROM items i WHERE i.turn_id = (
                 SELECT t.id FROM turns t
                 WHERE t.thread_id = ? AND t.fresh_context = 1
                   AND EXISTS (SELECT 1 FROM items it WHERE it.turn_id = t.id AND it.ordinal <= ?)
                 ORDER BY t.ordinal DESC LIMIT 1)`,
            )
            .get(threadId, throughOrdinal) as { o: number | null });
    return row.o ?? 1;
  }

  /** Recorded assistant replies of `turnId`, in order (for capturing a mid-turn side-chat snapshot). */
  turnAssistantReplies(turnId: string): { id: string; text: string }[] {
    const rows = this.#db
      .prepare("SELECT id, content FROM items WHERE turn_id = ? AND kind = 'assistant_message' ORDER BY ordinal ASC")
      .all(turnId) as { id: string; content: string }[];
    return rows.map((row) => {
      const parsed = JSON.parse(row.content) as { text?: unknown };
      return { id: row.id, text: typeof parsed.text === "string" ? parsed.text : "" };
    });
  }

  /**
   * The context use the provider reported at the end of the last turn that ran in the provider conversation
   * `conversation` (its native thread), when it did: a guest's conversation and the thread's main one each have their
   * own.
   */
  lastContextUse(threadId: string, conversation: string): { tokens: number; window: number } | null {
    const rows = this.#db
      .prepare(
        `SELECT usage FROM turns WHERE thread_id = ? AND conversation = ? AND started_at IS NOT NULL
           AND usage IS NOT NULL ORDER BY ordinal DESC LIMIT 1`,
      )
      .all(threadId, conversation) as { usage: string }[];
    const usage = rows[0] ? (JSON.parse(rows[0].usage) as TokenUsage) : null;
    if (!usage || usage.contextTokens === null || usage.contextWindow === null) return null;
    return { tokens: usage.contextTokens, window: usage.contextWindow };
  }

  /** The provider conversation the turn ran in or was handed a package for. */
  turnConversation(turnId: string): string | null {
    const row = this.#db.prepare("SELECT conversation FROM turns WHERE id = ?").get(turnId) as
      | { conversation: string | null }
      | undefined;
    return row?.conversation ?? null;
  }

  /** Whether the provider conversation was handed a package it never confirmed. */
  handoffUncertain(threadId: string, conversation: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM turns WHERE thread_id = ? AND conversation = ? AND handoff IS NOT NULL
             AND json_extract(handoff, '$.uncertain') = 1 LIMIT 1`,
        )
        .get(threadId, conversation) !== undefined
    );
  }

  /** Whether the provider conversation has seen anything of the thread from ordinal `from` on. */
  conversationSeen(threadId: string, conversation: string, from: number): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM turns t WHERE t.thread_id = ?1 AND t.conversation = ?2
             AND ((t.started_at IS NOT NULL AND EXISTS (SELECT 1 FROM items i WHERE i.turn_id = t.id AND i.ordinal >= ?3))
               OR (t.handoff IS NOT NULL AND json_extract(t.handoff, '$.through') >= ?3))
           LIMIT 1`,
        )
        .get(threadId, conversation, from) !== undefined
    );
  }

  /**
   * What a handoff package is picked from: the thread's records with an ordinal in (`after`,
   * `before`) that the provider conversation `conversation` has not seen (it ran their turn, or was handed their
   * range), without reasoning and bookkeeping tool calls. The newest `limit` items, plus the first user message;
   * `older` counts what is left out beyond that and its range. The turns they belong to come along.
   */
  handoffSource(
    threadId: string,
    conversation: string | null,
    after: number,
    before: number,
    limit: number,
    purpose: "handoff" | "page" = "handoff",
  ): HandoffSource {
    const range = { thread: threadId, conversation, after, before };
    // Failed turns the conversation has not seen, their error placed after the turn's last item.
    const failures = this.#db
      .prepare(
        `SELECT t.*, (SELECT max(i.ordinal) FROM items i WHERE i.turn_id = t.id) AS at FROM turns t
         WHERE t.thread_id = :thread AND t.status = 'failed' AND t.error IS NOT NULL
           AND NOT coalesce(t.conversation = :conversation AND t.started_at IS NOT NULL, 0)
           AND at > :after AND at < :before
           AND NOT EXISTS (SELECT 1 FROM turns h WHERE h.thread_id = :thread AND h.conversation = :conversation
             AND h.handoff IS NOT NULL AND at > json_extract(h.handoff, '$.after')
             AND at <= json_extract(h.handoff, '$.through'))`,
      )
      .all(range) as unknown as (TurnRow & { at: number })[];
    // A retry replaces a refused input in subsequent handoffs, even for another provider.
    // Inspect the next message within this historical cut, before applying the record budget.
    // Don't depend on contiguous ordinals: rollback can leave gaps.
    const superseded: string[] = [];
    const failed = failures.filter((t) => {
      if (!isCodexWriterConflict(t.error) || t.started_at !== null) return true;
      const next = this.#db
        .prepare(
          `SELECT json_extract(content, '$.codexRetry.before') AS original FROM items
         WHERE thread_id = ? AND ordinal > ? AND ordinal < ? AND kind = 'user_message'
         ORDER BY ordinal LIMIT 1`,
        )
        .get(threadId, t.at, before);
      if (typeof next?.original !== "number" || next.original > t.at) return true;
      superseded.push(t.id);
      return false;
    });
    const params = { ...range, ...(superseded.length ? { superseded: JSON.stringify(superseded) } : {}) };
    const itemFilter = `${unseen("i")} AND i.kind NOT IN ('reasoning', 'context_compaction')
      ${superseded.length ? "AND i.turn_id NOT IN (SELECT value FROM json_each(:superseded))" : ""}
      AND NOT (i.kind = 'tool_call' AND json_extract(i.content, '$.tool.kind') = 'other'
        AND (json_extract(i.content, '$.tool.name') IN ('ToolSearch', 'TodoWrite')
          OR (json_extract(i.content, '$.tool.name') = 'update_steps'
            AND EXISTS (SELECT 1 FROM turns t WHERE t.id = i.turn_id
              AND json_extract(t.model, '$.provider') = 'antigravity'))))`;
    const requestFilter = `${unseen("r")} AND (
      json_extract(r.request, '$.kind') = 'plan_approval'
      OR (json_extract(r.request, '$.kind') = 'user_input'
        AND r.status = 'answered'
        AND json_extract(r.answer, '$.action') = 'submit'
        AND (r.delivery_status IS NULL OR r.delivery_status = 'delivered'))
    )`;
    const candidates = `SELECT i.ordinal AS o FROM items i WHERE ${itemFilter}
      UNION ALL SELECT r.ordinal AS o FROM runtime_requests r WHERE ${requestFilter}`;
    // One cut for every kind of record: the newest `limit` candidates are read, everything older is only counted.
    const cut = this.#db
      .prepare(`SELECT o FROM (${candidates}) ORDER BY o DESC LIMIT 1 OFFSET :skip`)
      .get({ ...params, skip: limit - 1 }) as { o: number } | undefined;
    const from = cut?.o ?? after + 1;
    const itemRows = this.#db
      .prepare(`SELECT i.* FROM items i WHERE ${itemFilter} AND i.ordinal >= :from ORDER BY i.ordinal`)
      .all({ ...params, from }) as unknown as ItemRow[];
    const requestRows = this.#db
      .prepare(`SELECT r.* FROM runtime_requests r WHERE ${requestFilter} AND r.ordinal >= :from ORDER BY r.ordinal`)
      .all({ ...range, from }) as unknown as RequestRow[];
    const errors = failed.filter((t) => t.at >= from).map((t) => ({ turn: toTurn(t), at: t.at }));
    let older: HandoffSource["older"] = null;
    if (cut) {
      const below = this.#db
        .prepare(`SELECT count(*) AS n, min(o) AS first FROM (${candidates}) WHERE o < :from`)
        .get({ ...params, from }) as { n: number; first: number | null };
      // A loop, not Math.min(...): a long thread may have more lost errors than a call can take as arguments.
      let lost = 0;
      let errorRange: { from: number; to: number } | null = null;
      for (const t of failed) {
        if (t.at >= from) continue;
        lost++;
        errorRange = errorRange
          ? { from: Math.min(errorRange.from, t.ordinal), to: Math.max(errorRange.to, t.ordinal) }
          : { from: t.ordinal, to: t.ordinal };
      }
      if (below.n + lost > 0) {
        older = {
          count: below.n + lost,
          items: below.n > 0 ? { from: below.first ?? from, to: from - 1 } : null,
          errors: errorRange,
        };
      }
      // Pin the first request only in handoffs. History pages must be disjoint.
      if (older && purpose === "handoff") {
        const firstUser = this.#db
          .prepare(`SELECT i.* FROM items i WHERE ${itemFilter} AND i.kind = 'user_message' ORDER BY i.ordinal LIMIT 1`)
          .get(params) as ItemRow | undefined;
        if (firstUser && firstUser.ordinal < from) {
          itemRows.unshift(firstUser);
          older.count--;
        }
        if (older.count === 0) older = null;
      }
    }
    const turnIds = [
      ...new Set([...itemRows.map((r) => r.turn_id), ...requestRows.flatMap((r) => (r.turn_id ? [r.turn_id] : []))]),
    ];
    const turns =
      turnIds.length === 0
        ? []
        : (
            this.#db
              .prepare(`SELECT * FROM turns WHERE id IN (${turnIds.map(() => "?").join(", ")}) ORDER BY ordinal`)
              .all(...turnIds) as unknown as TurnRow[]
          ).map(toTurn);
    return { items: itemRows.map(toItem), requests: requestRows.map(toRequest), turns, errors, older };
  }

  /**
   * Records by the ids a handoff package uses (thread_read): `r<ordinal>` an item or plan, `e<turn ordinal>` a failed
   * turn's error.
   */
  recordsByRef(threadId: string, ids: readonly string[]): HandoffSource {
    const ordinals = ids.filter((id) => id.startsWith("r")).map((id) => Number(id.slice(1)));
    const turnOrdinals = ids.filter((id) => id.startsWith("e")).map((id) => Number(id.slice(1)));
    const items = (
      this.#db
        .prepare(`SELECT * FROM items WHERE thread_id = ? AND ordinal IN (${placeholders(ordinals)}) ORDER BY ordinal`)
        .all(threadId, ...ordinals) as unknown as ItemRow[]
    ).map(toItem);
    const requests = (
      this.#db
        .prepare(
          `SELECT * FROM runtime_requests WHERE thread_id = ? AND ordinal IN (${placeholders(ordinals)})
             AND (
               json_extract(request, '$.kind') = 'plan_approval'
               OR (json_extract(request, '$.kind') = 'user_input'
                 AND status = 'answered'
                 AND json_extract(answer, '$.action') = 'submit'
                 AND (delivery_status IS NULL OR delivery_status = 'delivered'))
             ) ORDER BY ordinal`,
        )
        .all(threadId, ...ordinals) as unknown as RequestRow[]
    ).map(toRequest);
    const failed = (
      this.#db
        .prepare(
          `SELECT t.*, (SELECT max(i.ordinal) FROM items i WHERE i.turn_id = t.id) AS at FROM turns t
           WHERE t.thread_id = ? AND t.status = 'failed' AND t.ordinal IN (${placeholders(turnOrdinals)})`,
        )
        .all(threadId, ...turnOrdinals) as unknown as (TurnRow & { at: number | null })[]
    ).map((t) => ({ turn: toTurn(t), at: t.at ?? 0 }));
    const turnIds = [
      ...new Set([...items.map((i) => i.turnId), ...requests.flatMap((r) => (r.turnId ? [r.turnId] : []))]),
    ];
    const turns =
      turnIds.length === 0
        ? []
        : (
            this.#db
              .prepare(`SELECT * FROM turns WHERE id IN (${turnIds.map(() => "?").join(", ")})`)
              .all(...turnIds) as unknown as TurnRow[]
          ).map(toTurn);
    return { items, requests, turns, errors: failed, older: null };
  }

  /** The thread's main provider conversation for `provider` (`guestModel` null), or the one that model speaks in as a guest. */
  nativeThreadId(threadId: string, provider: ProviderId, guestModel: string | null = null): string | undefined {
    const row = (
      guestModel === null
        ? this.#db
            .prepare("SELECT native_thread_id FROM provider_threads WHERE thread_id = ? AND provider = ?")
            .get(threadId, provider)
        : this.#db
            .prepare("SELECT native_thread_id FROM guest_threads WHERE thread_id = ? AND provider = ? AND model = ?")
            .get(threadId, provider, guestModel)
    ) as { native_thread_id: string } | undefined;
    return row?.native_thread_id;
  }

  /** The thread's guest conversations: by provider and model (tests, `/clear`). */
  guestThreads(threadId: string): { provider: ProviderId; model: string; nativeThreadId: string }[] {
    return (
      this.#db
        .prepare(
          "SELECT provider, model, native_thread_id FROM guest_threads WHERE thread_id = ? ORDER BY provider, model",
        )
        .all(threadId) as unknown as { provider: ProviderId; model: string; native_thread_id: string }[]
    ).map((r) => ({ provider: r.provider, model: r.model, nativeThreadId: r.native_thread_id }));
  }

  /**
   * Agent invitations (`invite_reply`) answering the request `requestId` (`GuestTurn.requestId`): queued or run,
   * side by side or one after another, they all count (`MAX_GUEST_CHAIN`); another request's do not.
   */
  invitationsFor(threadId: string, requestId: string | null): number {
    const row = this.#db
      .prepare(
        `SELECT (SELECT count(*) FROM queue_entries WHERE thread_id = ?1 AND json_extract(guest, '$.invitedBy') = 'agent'
                   AND json_extract(guest, '$.requestId') IS ?2)
              + (SELECT count(*) FROM turns WHERE thread_id = ?1 AND json_extract(guest, '$.invitedBy') = 'agent'
                   AND json_extract(guest, '$.requestId') IS ?2) AS n`,
      )
      .get(threadId, requestId) as { n: number };
    return row.n;
  }

  /**
   * The latest confirmed user message steered into `turnId` (not an agent invitation). When the user steers a new
   * request into a running invited guest turn, work that turn starts afterwards belongs to that message rather than
   * the earlier request the invitation carried.
   */
  latestTurnUserMessage(turnId: string): Item | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM items WHERE turn_id = ? AND kind = 'user_message'
           AND coalesce(json_extract(content, '$.origin'), 'user') = 'user' AND ${NOT_INVITATION}
         ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(turnId) as ItemRow | undefined;
    return row && toItem(row);
  }

  /**
   * The last thread position a request may come from for work the thread does now (`latestRequest`): an invited
   * guest's turn answers its own latest confirmed user steer once one has joined it, else the request the invitation
   * recorded (as of when it was made: a message that ran since is not it); otherwise anything.
   */
  #requestBound(threadId: string): number {
    const active = this.activeTurn(threadId);
    if (!active || active.guest?.invitedBy !== "agent" || active.guest.asOf <= 0) return Number.MAX_SAFE_INTEGER;
    return this.latestTurnUserMessage(active.id)?.ordinal ?? active.guest.asOf;
  }

  // Keep candidate bodies in SQLite until the range fits. Metadata costs
  // approximate the stored payload; the gateway measures the final wire form.
  #historyPayloadRange(
    threadId: string,
    low: number,
    high: number,
    position: HistoryPosition,
    maxBytes: number,
    deferToolOutput: boolean,
  ) {
    const itemBytesSql = deferToolOutput ? `octet_length(${DEFERRED_ITEM_CONTENT_SQL})` : "octet_length(content)";
    const entries = this.#db
      .prepare(
        `SELECT ordinal, turn_id AS turnId, ${itemBytesSql} AS bytes
         FROM items WHERE thread_id = ? AND ordinal BETWEEN ? AND ?
       UNION ALL
       SELECT ordinal, turn_id AS turnId, octet_length(request) + coalesce(octet_length(answer), 0) AS bytes
         FROM runtime_requests WHERE thread_id = ? AND ordinal BETWEEN ? AND ?
       ORDER BY ordinal`,
      )
      .all(threadId, low, high, threadId, low, high) as { ordinal: number; turnId: string | null; bytes: number }[];
    if (!entries.length) return null;
    const ids = [...new Set(entries.flatMap((entry) => (entry.turnId ? [entry.turnId] : [])))];
    const turnSizes = new Map<string, number>();
    let deliveriesMap: Map<string, TurnDeliveries> | undefined;
    if (ids.length) {
      const sizes = this.#db
        .prepare(
          `SELECT id, thread_id, octet_length(model)
          + coalesce(octet_length(handoff), 0)
          + coalesce(octet_length(checklist), 0)
          + coalesce(octet_length(guest), 0)
          + coalesce(octet_length(usage), 0)
          + coalesce(octet_length(error), 0)
          + coalesce(octet_length(native_turn_id), 0) AS bytes
         FROM turns WHERE id IN (${placeholders(ids)})`,
        )
        .all(...ids) as { id: string; thread_id: string; bytes: number }[];
      for (const row of sizes) {
        if (row.thread_id === threadId) turnSizes.set(row.id, row.bytes);
      }
      deliveriesMap = this.#catalog()?.turnDeliveries(threadId, ids);
      if (deliveriesMap) {
        for (const [turnId, deliveries] of deliveriesMap) {
          const deliveryBytes = Buffer.byteLength(JSON.stringify(deliveries)) + 16;
          turnSizes.set(turnId, (turnSizes.get(turnId) ?? 0) + deliveryBytes);
        }
      }
    }
    const { first, last } = fitHistoryRange(entries, position, {
      threadId,
      maxBytes,
      entryBytes: (entry) => entry.bytes,
      turnBytes: (id) => turnSizes.get(id) ?? 0,
    });
    return { low: entries[first]!.ordinal, high: entries[last]!.ordinal, deliveriesMap };
  }

  /**
   * Up to `limit` items and requests together, oldest first, with the turns they belong to:
   * - default: before ordinal `beforeOrdinal` (`null`: from the latest), omitting `hasNewer`;
   * - `aroundOrdinal`: centered around this positive ordinal (filling both sides up to `limit`, always setting `hasNewer`);
   * - `afterOrdinal`: strictly greater than this positive ordinal (closest `limit` entries, always setting `hasNewer`).
   */
  history(
    threadId: string,
    beforeOrdinal: number | null,
    limit: number,
    options?: {
      readonly aroundOrdinal?: number;
      readonly afterOrdinal?: number;
      readonly maxBytes?: number;
      readonly toolOutput?: "full" | "defer";
    },
  ): ThreadHistory {
    const aroundOrdinal = options?.aroundOrdinal;
    const afterOrdinal = options?.afterOrdinal;
    const deferToolOutput = options?.toolOutput === "defer";
    if (aroundOrdinal !== undefined && afterOrdinal !== undefined) {
      throw new Error("aroundOrdinal and afterOrdinal are mutually exclusive");
    }
    if ((aroundOrdinal !== undefined || afterOrdinal !== undefined) && beforeOrdinal !== null) {
      throw new Error("beforeOrdinal must be null when aroundOrdinal or afterOrdinal is set");
    }

    // Requests and messages share an ordinal space. Merge the two covering indexes first,
    // so a centered read never loads both sides' discarded text or tool output.
    const pivot = aroundOrdinal ?? afterOrdinal ?? beforeOrdinal ?? Number.MAX_SAFE_INTEGER;
    const ordinals = (op: "<" | "<=" | ">", count: number) =>
      this.#db
        .prepare(
          `SELECT ordinal FROM items WHERE thread_id = ? AND ordinal ${op} ?
           UNION ALL
           SELECT ordinal FROM runtime_requests WHERE thread_id = ? AND ordinal ${op} ?
           ORDER BY ordinal ${op === ">" ? "ASC" : "DESC"} LIMIT ?`,
        )
        .all(threadId, pivot, threadId, pivot, count) as { ordinal: number }[];

    const backward = aroundOrdinal === undefined && afterOrdinal === undefined;
    const left = ordinals(backward ? "<" : "<=", afterOrdinal === undefined ? limit + 1 : 1);
    const right = backward ? [] : ordinals(">", limit + 1);
    let takeLeft = afterOrdinal === undefined ? Math.min(left.length, limit) : 0;
    if (aroundOrdinal !== undefined) {
      // A rollback may have removed the anchor. Give the odd slot to its nearest
      // surviving neighbor, then fill any shortage from the opposite side.
      const nearestLeft = left[0] && (!right[0] || pivot - left[0].ordinal <= right[0].ordinal - pivot);
      const wanted = nearestLeft ? Math.ceil(limit / 2) : Math.floor(limit / 2);
      takeLeft = Math.min(left.length, Math.max(wanted, limit - right.length));
    }
    const takeRight = Math.min(right.length, limit - takeLeft);
    let hasMore = left.length > takeLeft;
    let hasNewer = right.length > takeRight;
    const first = takeLeft ? left[takeLeft - 1] : right[0];
    const last = takeRight ? right[takeRight - 1] : left[0];
    let items: ItemRow[] = [];
    let requests: RequestRow[] = [];
    let precomputedDeliveries: Map<string, TurnDeliveries> | undefined;
    if (first && last) {
      let fetchFirst = first.ordinal;
      let fetchLast = last.ordinal;
      const maxBytes = options?.maxBytes;
      if (maxBytes !== undefined && Number.isFinite(maxBytes) && fetchFirst < fetchLast) {
        const range = this.#historyPayloadRange(
          threadId,
          fetchFirst,
          fetchLast,
          historyPosition(aroundOrdinal, afterOrdinal),
          maxBytes,
          deferToolOutput,
        );
        if (range) {
          hasMore ||= range.low > fetchFirst;
          hasNewer ||= range.high < fetchLast;
          fetchFirst = range.low;
          fetchLast = range.high;
          precomputedDeliveries = range.deliveriesMap;
        }
      }
      const bounds = [threadId, fetchFirst, fetchLast] as const;
      const itemsSql = deferToolOutput
        ? `SELECT id, thread_id, turn_id, ordinal, ${DEFERRED_ITEM_CONTENT_SQL} AS content, created_at, updated_at FROM items WHERE thread_id = ? AND ordinal BETWEEN ? AND ? ORDER BY ordinal`
        : "SELECT * FROM items WHERE thread_id = ? AND ordinal BETWEEN ? AND ? ORDER BY ordinal";
      items = this.#db.prepare(itemsSql).all(...bounds) as unknown as ItemRow[];
      requests = this.#db
        .prepare("SELECT * FROM runtime_requests WHERE thread_id = ? AND ordinal BETWEEN ? AND ? ORDER BY ordinal")
        .all(...bounds) as unknown as RequestRow[];
    }
    const turnIds = [
      ...new Set([...items.map((i) => i.turn_id), ...requests.flatMap((r) => (r.turn_id ? [r.turn_id] : []))]),
    ];
    const deliveriesMap =
      turnIds.length === 0 ? undefined : (precomputedDeliveries ?? this.#catalog()?.turnDeliveries(threadId, turnIds));
    // Restrict by primary key. Including thread_id in this query lets SQLite scan
    // every turn in the thread just to produce an ordered page.
    const turns =
      turnIds.length === 0
        ? []
        : (
            this.#db
              .prepare(`SELECT * FROM turns WHERE id IN (${placeholders(turnIds)})`)
              .all(...turnIds) as unknown as TurnRow[]
          )
            .filter((turn) => turn.thread_id === threadId)
            .toSorted((a, b) => a.ordinal - b.ordinal)
            .map((row) => {
              const turn = toTurn(row);
              const deliveries = deliveriesMap?.get(turn.id);
              return deliveries ? { ...turn, deliveries } : turn;
            });

    return {
      sequence: this.headSequence(),
      threadId,
      turns,
      items: items.map(toItem),
      requests: requests.map(toRequest),
      hasMore,
      ...(backward ? {} : { hasNewer }),
    };
  }

  /** Every conversation's messages matching `query`, as the conversations show them (`search/messages.ts`). */
  searchMessages(query: string, options: MessageSearchOptions = {}) {
    return searchMessages(this.#db, query, options);
  }

  /** One conversation's messages matching `query` (`thread.search`, ⌘F), newest ordinal first. */
  searchThreadMessages(threadId: string, query: string, options: ThreadMessageSearchOptions = {}) {
    return searchThreadMessages(this.#db, threadId, query, options);
  }

  headSequence(): number {
    return (this.#db.prepare("SELECT coalesce(max(sequence), 0) AS s FROM events").get() as { s: number }).s;
  }

  /** The newest immutable capture. Missing history must remain distinguishable from an empty diff. */
  turnCapture(turnId: string): TurnCapture | undefined {
    const set = this.#db
      .prepare(
        `SELECT ${TURN_CHANGE_SET_COLUMNS}
         FROM turn_change_sets s WHERE s.turn_id = ? ORDER BY s.capture_version DESC LIMIT 1`,
      )
      .get(turnId);
    if (!set) return;
    const files = this.#db
      .prepare(`SELECT repo_path AS repoPath,old_repo_path AS oldRepoPath,change_type AS changeType,
      before_present AS beforePresent,before_digest AS beforeDigest,before_mode AS beforeMode,
      after_present AS afterPresent,after_digest AS afterDigest,after_mode AS afterMode,
      tool_evidence AS toolEvidence,runtime_evidence AS runtimeEvidence,peer_touched AS peerTouched,
      attribution,attribution_reason AS attributionReason FROM turn_file_changes WHERE change_set_id=? ORDER BY rowid`)
      .all(set.id!)
      .map((f) => ({
        ...f,
        beforePresent: !!f.beforePresent,
        afterPresent: !!f.afterPresent,
        peerTouched: !!f.peerTouched,
        toolEvidence: JSON.parse(String(f.toolEvidence)),
        runtimeEvidence: JSON.parse(String(f.runtimeEvidence)),
      }));
    return TurnCapture.parse({ set: { ...set, complete: !!set.complete }, files });
  }

  /**
   * Lightweight capture header + whether any file changes exist + whether its originating capture
   * outbox row is `done`. Avoids loading and parsing `turn_file_changes` rows when checking for zero diff.
   */
  turnCaptureSummary(turnId: string): { set: TurnChangeSet; hasFiles: boolean; effectDone: boolean } | undefined {
    if (isFileEvidenceReady(this.#db)) {
      return readTurnCaptureSummaryFromEvidence(this.#db, turnId);
    }
    const row = this.#db
      .prepare(
        `SELECT ${TURN_CHANGE_SET_COLUMNS},
          EXISTS (SELECT 1 FROM turn_file_changes f WHERE f.change_set_id = s.id) AS hasFiles,
          ${turnCaptureSummaryLegacyEffectDoneSql()} AS effectDone
        FROM turn_change_sets s
        WHERE s.turn_id = ?
        ORDER BY s.capture_version DESC
        LIMIT 1`,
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

  /** A deleted peer's evidence still matters for restoration. It no longer keeps any refs alive. */
  peerCapture(turnId: string): PeerCaptureEvidence | undefined {
    if (this.turn(turnId)) {
      const live = this.turnCapture(turnId);
      return live ? toPeerCaptureEvidence(live) : undefined;
    }
    if (isFileEvidenceReady(this.#db)) {
      return readRetiredPeerCapture(this.#db, turnId);
    }
    const row = this.#db
      .prepare(`SELECT payload FROM events WHERE type='files.turnCaptured'
      AND json_extract(payload,'$.set.turnId')=? ORDER BY sequence DESC LIMIT 1`)
      .get(turnId);
    return row ? toPeerCaptureEvidence(TurnCapture.parse(JSON.parse(String(row.payload)))) : undefined;
  }

  capturePending(turnId: string): boolean {
    return !!this.#db
      .prepare(`SELECT 1 FROM outbox WHERE kind='files.turnTouches' AND status='pending'
        AND json_extract(payload,'$.turnId')=? AND json_extract(payload,'$.capture')=1`)
      .get(turnId);
  }

  pendingCaptureEffectIds(turnIds: readonly string[]): number[] {
    if (turnIds.length === 0) return [];
    return (
      this.#db
        .prepare(
          `SELECT id FROM outbox
           WHERE status = 'pending' AND kind = 'files.turnTouches'
             AND json_extract(payload, '$.capture') = 1
             AND json_extract(payload, '$.turnId') IN (SELECT value FROM json_each(?))
           ORDER BY id`,
        )
        .all(JSON.stringify(turnIds)) as { id: number }[]
    ).map((row) => row.id);
  }

  checkpointRoots() {
    const refs = new Set<string>();
    for (const row of this.#db.prepare("SELECT before_ref,after_ref FROM turn_change_sets").all()) {
      if (typeof row.before_ref === "string") refs.add(row.before_ref);
      if (typeof row.after_ref === "string") refs.add(row.after_ref);
    }
    return {
      refs,
      turnIds: this.#db
        .prepare("SELECT id FROM turns")
        .all()
        .map((row) => String(row.id)),
    };
  }

  /** The task's turns in `threadId` after `afterTurnId` (all of them for `null`), in order. */
  taskTurnsAfter(threadId: string, taskId: string, afterTurnId: string | null): Turn[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM turns WHERE thread_id = ? AND task_id = ?
           AND ordinal > coalesce((SELECT ordinal FROM turns WHERE id = ?), 0)
         ORDER BY ordinal`,
      )
      .all(threadId, taskId, afterTurnId) as unknown as TurnRow[];
    return rows.map(toTurn);
  }

  /**
   * Whether a message in `threadId` references `targetId` (linked by pasting its copied session ID): the user
   * linked it in a message there, or a task message there names one its requester could read. That lets the
   * thread's agent read it.
   */
  referencedThread(threadId: string, targetId: string, asOf?: number): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 FROM items, json_each(coalesce(json_extract(items.content, '$.references'), '[]')) AS r
         WHERE items.thread_id = ? AND items.kind = 'user_message' AND r.value = ? AND items.created_at <= ? LIMIT 1`,
      )
      .get(threadId, targetId, asOf ?? Number.MAX_SAFE_INTEGER);
    return row !== undefined;
  }

  /** The thread's latest non-empty reply and the turn it belongs to. */
  latestReply(threadId: string): { text: string; turnId: string; itemId: string; ordinal: number } | null {
    const row = this.#db
      .prepare(
        `SELECT json_extract(content, '$.text') AS text, turn_id, id, ordinal FROM items
         WHERE thread_id = ? AND kind = 'assistant_message' AND json_extract(content, '$.text') != ''
         ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(threadId) as { text: string; turn_id: string; id: string; ordinal: number } | undefined;
    return row ? { text: row.text, turnId: row.turn_id, itemId: row.id, ordinal: row.ordinal } : null;
  }

  /**
   * Whether a turn of the thread took its parent's summary (`Thread.parentSummaryThrough`): handed over, or being
   * handed over or never confirmed (that conversation is not resumed, and the summary is not sent twice). One the
   * provider refused (the package cleared) does not count: the next turn that can take a package takes it.
   */
  parentSummaryTaken(threadId: string): boolean {
    return (
      this.#db
        .prepare(
          `SELECT 1 FROM turns WHERE thread_id = ? AND coalesce(json_extract(handoff, '$.fromParent'), 0) = 1 LIMIT 1`,
        )
        .get(threadId) !== undefined
    );
  }

  /** Delivered inputs in display order, including steering messages. Queued messages have no item yet. */
  inputResources(turnId: string): ResourceRef[] {
    const rows = this.#db
      .prepare(`SELECT j.value ref_json FROM items i, json_each(i.content,'$.resources') j
        WHERE i.turn_id=? AND i.kind='user_message' ORDER BY i.ordinal,j.key`)
      .all(turnId);
    return rows.map((row) => RefSchema.parse(JSON.parse(String(row.ref_json))));
  }

  /** Never inherit grants from copied history. A fresh context starts a new authorization interval. */
  hasChatLink(owner: string, target: string, turnId?: string): boolean {
    return !!this.#db
      .prepare(`SELECT 1 FROM items i JOIN turns t ON i.turn_id=t.id
      WHERE i.thread_id=:owner AND i.kind='user_message'
      AND (i.content->>'origin'='user' OR (i.content->>'origin'='agent' AND i.content->>'taskId' IS NOT NULL))
      AND i.content->>'$.session.kind'='links' AND i.content->>'$.session.ownerId'=:owner
      AND (:turn IS NULL OR i.turn_id=:turn)
      AND t.ordinal >= coalesce((SELECT max(ordinal) FROM turns WHERE thread_id=:owner AND fresh_context=1),0)
      AND EXISTS (SELECT 1 FROM json_each(i.content,'$.session.ids') WHERE value=:target) LIMIT 1`)
      .get({ owner, target, turn: turnId ?? null });
  }

  recordPage(threadId: string, before: number, limit: number) {
    const source = this.handoffSource(threadId, null, 0, before, limit, "page");
    const older = source.older;
    return { ...source, nextBefore: older?.items ? older.items.to + 1 : undefined };
  }

  /** Apply visibility before pagination, id lookup and chunking. Strip resources and non-chat records. */
  chatRecords(threadId: string, ids: readonly string[] | undefined, limit: number, before: number) {
    const rows = this.#db
      .prepare(`SELECT i.* FROM items i JOIN turns t ON t.id=i.turn_id
      WHERE i.thread_id=:threadId AND i.ordinal<:before
      AND ((i.kind='user_message' AND coalesce(i.content->>'origin','user')='user' AND coalesce(i.content->>'$.guest.invitedBy','user')='user')
      OR (i.kind='assistant_message' AND t.status='completed'
        AND trim(i.content->>'text', char(9,10,11,12,13,32)) != '' AND i.ordinal=(
        SELECT max(a.ordinal) FROM items a WHERE a.turn_id=i.turn_id AND a.kind='assistant_message')))
      AND (:ids IS NULL OR ('r'||i.ordinal) IN (SELECT value FROM json_each(:ids)))
      ORDER BY i.ordinal DESC LIMIT :limit`)
      .all({
        threadId,
        before,
        ids: ids ? JSON.stringify(ids) : null,
        limit: ids?.length ?? limit + 1,
      }) as unknown as ItemRow[];
    const hasMore = !ids && rows.length > limit;
    if (hasMore) rows.pop();
    const items: Item[] = rows.toReversed().map((row) => {
      const item = toItem(row);
      if (item.kind === "user_message") {
        const { inlineAssets: _inline, failedAssets: _failed, assetBindingTruncated: _trunc, ...rest } = item;
        return { ...rest, text: shownText(item.text, displayReferences(item)), resources: [] };
      }
      if (item.kind === "assistant_message") {
        const {
          assetTargets: _targets,
          embeddedAssets: _embedded,
          presentedAssets: _presented,
          failedAssets: _failed,
          assetBindingTruncated: _trunc,
          ...rest
        } = item;
        return { ...rest, resources: [] };
      }
      return item;
    });
    const turns = [...new Set(rows.map((row) => row.turn_id))].flatMap((id) => this.turn(id) ?? []);
    return { items, turns, requests: [], nextBefore: hasMore ? items[0]?.ordinal : undefined };
  }

  /**
   * Distinct deliverable `artifact_id`s already formally delivered in `(threadId, taskId, generation)`
   * via `artifact_delivery` items or completed deliverable `tool_call` items (`role = 'deliverable'`).
   * Used by `decider.ts` for Shift-Left enforcement of `TASK_DELIVERABLES_MAX`.
   */
  taskDeliverableArtifactIds(threadId: string, taskId: string, generation: number): Set<string> {
    const catalog = this.#catalog();
    if (!catalog) return new Set();
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT r.artifact_id AS artifactId
         FROM resource_pins p
         JOIN items i ON i.id = p.owner_id AND i.thread_id = p.thread_id
         JOIN turns t ON t.id = i.turn_id
         JOIN artifact_revisions r
           ON r.id = json_extract(p.ref_json, '$.revisionId')
          AND r.environment_id = p.environment_id
          AND r.artifact_id = p.artifact_id
         JOIN artifacts a
           ON a.id = r.artifact_id
          AND a.environment_id = r.environment_id
         WHERE p.environment_id = ?
           AND p.thread_id = ?
           AND p.owner_kind = 'item'
           AND t.task_id = ?
           AND t.generation = ?
           AND a.role = 'deliverable'
           AND (
             i.kind = 'artifact_delivery'
             OR (i.kind = 'tool_call' AND json_extract(i.content, '$.status') = 'completed')
           )`,
      )
      .all(catalog.environmentId, threadId, taskId, generation) as Array<{ artifactId: string }>;
    return new Set(rows.map((r) => String(r.artifactId)));
  }

  /**
   * Formal deliverable summary for a turn or task generation:
   * - Priority 1: `artifact_delivery` items + completed deliverable `tool_call` items (`role = 'deliverable'`).
   * - Priority 2 (legacy compatibility only for turns without any `artifact_delivery` item): deliverable
   *   artifacts referenced in `assistant_message` (`role = 'deliverable'`).
   * Excludes `role = 'capture'`, `user_input`, and `workspace_file`; folds revisions per `artifact_id`
   * to the latest revision; reports true `totalDeliverables` and `deliverablesTruncated`.
   */
  deliverablesSummary(
    threadId: string,
    scope: { turnId: string } | { taskId: string; generation: number },
    limit = TASK_DELIVERABLES_MAX,
  ): { resources: ArtifactRef[]; totalDeliverables: number; deliverablesTruncated: boolean } {
    const catalog = this.#catalog();
    if (!catalog) return { resources: [], totalDeliverables: 0, deliverablesTruncated: false };
    const turn = "turnId" in scope;
    const scopeWhere = turn ? "t.id = :turnId" : "t.task_id = :taskId AND t.generation = :generation";
    const rows = this.#db
      .prepare(
        `WITH raw_deliverables AS (
           SELECT
             r.artifact_id AS artifactId,
             r.id AS revisionId,
             r.rowid AS revRowid,
             r.manifest_id AS manifestId,
             i.ordinal AS ordinal,
             1 AS priority
           FROM resource_pins p
           JOIN items i ON i.id = p.owner_id AND i.thread_id = p.thread_id
           JOIN turns t ON t.id = i.turn_id
           JOIN artifact_revisions r
             ON r.id = json_extract(p.ref_json, '$.revisionId')
            AND r.environment_id = p.environment_id
            AND r.artifact_id = p.artifact_id
           JOIN artifacts a
             ON a.id = r.artifact_id
            AND a.environment_id = r.environment_id
           WHERE p.environment_id = :envId
             AND p.thread_id = :threadId
             AND p.owner_kind = 'item'
             AND ${scopeWhere}
             AND a.role = 'deliverable'
             AND (
               i.kind = 'artifact_delivery'
               OR (i.kind = 'tool_call' AND json_extract(i.content, '$.status') = 'completed')
             )
           UNION ALL
           SELECT
             r.artifact_id AS artifactId,
             r.id AS revisionId,
             r.rowid AS revRowid,
             r.manifest_id AS manifestId,
             i.ordinal AS ordinal,
             2 AS priority
           FROM resource_pins p
           JOIN items i ON i.id = p.owner_id AND i.thread_id = p.thread_id
           JOIN turns t ON t.id = i.turn_id
           JOIN artifact_revisions r
             ON r.id = json_extract(p.ref_json, '$.revisionId')
            AND r.environment_id = p.environment_id
            AND r.artifact_id = p.artifact_id
           JOIN artifacts a
             ON a.id = r.artifact_id
            AND a.environment_id = r.environment_id
           WHERE p.environment_id = :envId
             AND p.thread_id = :threadId
             AND p.owner_kind = 'item'
             AND ${scopeWhere}
             AND a.role = 'deliverable'
             AND i.kind = 'assistant_message'
             AND NOT EXISTS (
               SELECT 1 FROM items d
               WHERE d.turn_id = i.turn_id AND d.thread_id = i.thread_id AND d.kind = 'artifact_delivery'
             )
         ),
         per_artifact AS (
           SELECT
             artifactId,
             MIN(priority) AS minPriority,
             MAX(ordinal) AS deliveryOrdinal
           FROM raw_deliverables
           GROUP BY artifactId
         ),
         ranked AS (
           SELECT
             artifactId,
             revisionId,
             revRowid,
             manifestId,
             ROW_NUMBER() OVER (
               PARTITION BY artifactId
               ORDER BY revRowid DESC, ordinal DESC
             ) AS rn
           FROM raw_deliverables
         )
         SELECT
           p.artifactId,
           r.revisionId,
           r.manifestId,
           a.environment_id AS environmentId,
           a.title,
           a.kind AS artifactKind,
           m.entry_path AS entryPath,
           e.size,
           e.mime,
           e.blob_digest AS digest
         FROM per_artifact p
         JOIN ranked r ON r.artifactId = p.artifactId AND r.rn = 1
         JOIN artifacts a ON a.id = p.artifactId AND a.environment_id = :envId
         JOIN manifests m ON m.id = r.manifestId AND m.environment_id = a.environment_id
         JOIN manifest_entries e ON e.manifest_id = m.id AND e.environment_id = m.environment_id AND e.path = m.entry_path
         ORDER BY p.minPriority ASC, p.deliveryOrdinal ASC, r.revRowid ASC, p.artifactId ASC`,
      )
      .all(
        turn
          ? { envId: catalog.environmentId, threadId, turnId: scope.turnId }
          : { envId: catalog.environmentId, threadId, taskId: scope.taskId, generation: scope.generation },
      ) as Array<Record<string, unknown>>;

    const totalDeliverables = rows.length;
    const deliverablesTruncated = totalDeliverables > limit;
    const resources = rows.slice(0, limit).map((row) => {
      const mime = String(row.mime);
      return ArtifactRefSchema.parse({
        kind: "artifact_revision",
        environmentId: row.environmentId,
        artifactId: row.artifactId,
        revisionId: row.revisionId,
        manifestId: row.manifestId,
        entryPath: row.entryPath,
        title: row.title,
        artifactKind: row.artifactKind,
        size: row.size,
        mime,
        ...(mime.startsWith("image/") ? { blobDigest: row.digest } : {}),
      });
    });
    return { resources, totalDeliverables, deliverablesTruncated };
  }

  outputResources(
    threadId: string,
    scope: { turnId: string } | { taskId: string; generation: number },
    limit = TASK_DELIVERABLES_MAX,
  ): ResourceRef[] {
    return this.deliverablesSummary(threadId, scope, limit).resources;
  }

  lastReply(threadId: string, turnId?: string): string | null {
    return this.lastReplyMessage(threadId, turnId)?.text ?? null;
  }
  lastReplyMessage(threadId: string, turnId?: string) {
    const row = this.#db
      .prepare(
        `SELECT * FROM items
         WHERE thread_id = ? AND kind = 'assistant_message' AND json_extract(content, '$.text') != ''
           AND (? IS NULL OR turn_id = ?)
         ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(threadId, turnId ?? null, turnId ?? null) as ItemRow | undefined;
    const message = row && toItem(row);
    return message?.kind === "assistant_message" ? message : null;
  }

  task(id: string): Task | undefined {
    const row = this.#db.prepare(`${TASK_SELECT} WHERE tasks.id = ?`).get(id) as TaskRow | undefined;
    return row && toTask(row);
  }

  tasks(): Task[] {
    return (this.#db.prepare(`${TASK_SELECT} ORDER BY tasks.created_at, tasks.id`).all() as unknown as TaskRow[]).map(
      toTask,
    );
  }

  /** Tasks the thread delegated. */
  tasksRequestedBy(threadId: string): Task[] {
    return (
      this.#db
        .prepare(`${TASK_SELECT} WHERE tasks.requester_thread_id = ? ORDER BY tasks.created_at, tasks.id`)
        .all(threadId) as unknown as TaskRow[]
    ).map(toTask);
  }

  /** The last `#N` the task tree under `rootThreadId` gave (0: none yet); kept when tasks are deleted. */
  lastTaskNumber(rootThreadId: string): number {
    const row = this.#db.prepare("SELECT last_number FROM task_numbers WHERE root_thread_id = ?").get(rootThreadId) as
      | { last_number: number }
      | undefined;
    return row?.last_number ?? 0;
  }

  /** The task the thread runs as a child (one per child thread). */
  taskOfChild(threadId: string): Task | undefined {
    const row = this.#db.prepare(`${TASK_SELECT} WHERE tasks.child_thread_id = ? LIMIT 1`).get(threadId) as
      | TaskRow
      | undefined;
    return row && toTask(row);
  }

  /**
   * Unbounded by the conflict UI's time window and row limits. Keep the source events: the latest-touch
   * projection loses repeated edits and drops closed side chats. Missing effects are not evidence of success.
   */
  restoreRecords(firstTurnId: string, { includeCommands = false } = {}): RestoreRecord[] {
    if (isFileEvidenceReady(this.#db)) {
      return readRestoreRecords(this.#db, firstTurnId, { includeCommands });
    }
    // Wall time can move backwards between two turns. The log position cannot.
    const start = this.#db
      .prepare(`
      SELECT sequence FROM events WHERE type = 'turn.requested' AND json_extract(payload, '$.turn.id') = ?
      ORDER BY sequence DESC LIMIT 1`)
      .get(firstTurnId);
    if (typeof start?.sequence !== "number") throw new Error(`missing turn.requested for ${firstTurnId}`);
    const rows = this.#db
      .prepare(`
      SELECT e.sequence, e.type, e.payload, ${legacyRestoreRecordOutboxColumnsSql()}
      FROM events e
      WHERE e.sequence >= ? AND (e.type IN ('turn.completed', 'files.touched') OR
        (e.type = 'item.recorded' AND CASE WHEN json_valid(e.payload) THEN (
          (json_extract(e.payload, '$.item.tool.kind') IS 'file_change' AND json_extract(e.payload, '$.item.status') IS 'completed')
          OR (? AND json_extract(e.payload, '$.item.tool.kind') IS 'command')) ELSE 0 END))
      ORDER BY e.sequence`)
      .all(start.sequence, Number(includeCommands)) as unknown as {
      sequence: number;
      type: RestoreRecordSource["type"];
      payload: string;
      has_failed: number;
      pending_seq_id: number | null;
      pending_target_id: number | null;
      pending_bound_id: number | null;
      has_done: number;
    }[];
    return rows.map((row) => {
      const source = { type: row.type, payload: JSON.parse(row.payload) } as RestoreRecordSource;
      if (row.type === "files.touched") {
        return { sequence: row.sequence, settled: true, pendingId: null, source };
      }
      if (source.type === "item.recorded" && source.payload.item.tool.kind === "command") {
        return { sequence: row.sequence, settled: false, pendingId: null, source };
      }
      const { settled, pendingId } = resolveRecordSettlement({
        settled_flag: 0,
        effect_id: null,
        bound_outbox_exists: 0,
        has_failed: row.has_failed,
        pending_seq_id: row.pending_seq_id,
        pending_target_id: row.pending_target_id,
        pending_bound_id: row.pending_bound_id,
        has_done: row.has_done,
      });
      return { sequence: row.sequence, settled, pendingId, source };
    });
  }

  /** Only poll the outstanding rows. A missing row, like a failed one, cannot prove ownership. */
  restoreTouchState(ids: readonly number[]): "pending" | "failed" | "done" {
    if (isFileEvidenceReady(this.#db)) {
      return readRestoreTouchState(this.#db, ids);
    }
    const outstanding = this.#db
      .prepare(`
        SELECT o.status FROM json_each(?) AS ids LEFT JOIN outbox o ON o.id = ids.value
        WHERE o.status IS NOT 'done'`)
      .all(JSON.stringify(ids));
    if (outstanding.some((row) => row.status !== "pending")) return "failed";
    return outstanding.length ? "pending" : "done";
  }

  /** A deleted conversation (including a dismissed side chat) may still have changed files. */
  formerWorkspace(threadId: string, sequence: number): Workspace | undefined {
    if (isFileEvidenceReady(this.#db)) {
      return readFormerWorkspace(this.#db, threadId, sequence);
    }
    const row = this.#db
      .prepare(`
      SELECT json_extract(payload, '$.thread.workspaceId') AS id,
        json_extract(payload,'$.thread.projectId') AS projectId,
        json_extract(payload,'$.thread.rootThreadId') AS root FROM events
      WHERE type IN ('thread.created', 'thread.sideOpened', 'thread.forked') AND sequence <= ?
        AND json_extract(payload, '$.thread.id') = ? ORDER BY sequence DESC LIMIT 1`)
      .get(sequence, threadId);
    if (!row) return undefined;
    const id = typeof row.id === "string" ? row.id : legacyWorkspaceId(row.projectId, row.root ?? threadId);
    const event = this.#db
      .prepare(`
      SELECT payload FROM events WHERE type IN ('workspace.created','workspace.updated') AND sequence <= ?
        AND json_extract(payload, '$.workspace.id') = ? ORDER BY sequence DESC LIMIT 1`)
      .get(sequence, id);
    return typeof event?.payload === "string"
      ? (JSON.parse(event.payload) as { workspace: Workspace }).workspace
      : undefined;
  }

  /** The latest change `threadId` recorded of `path`. */
  fileTouch(threadId: string, path: string): FileTouch | undefined {
    const row = this.#db.prepare("SELECT * FROM file_touches WHERE thread_id = ? AND path = ?").get(threadId, path) as
      | FileTouchRow
      | undefined;
    return row && toFileTouch(row);
  }

  /** Other conversations' latest changes of `path` in the project at `since` or later, latest first. */
  fileTouchesSince(
    projectId: string,
    path: string,
    since: number,
    exceptThreadId: string,
    identity?: FileIdentity,
  ): FileTouch[] {
    return this.fileTouchesWithin(projectId, path, since, Number.MAX_SAFE_INTEGER, exceptThreadId, identity);
  }

  /** Other conversations' latest changes of `path` in the project from `since` to `until`, latest first. */
  fileTouchesWithin(
    projectId: string,
    path: string,
    since: number,
    until: number,
    exceptThreadId: string,
    identity?: FileIdentity,
  ): FileTouch[] {
    // Use completed captures and immediate tool observations (including same-byte writes).
    // A reverted/deleted turn cannot keep attributing its old working-tree delta.
    const rows = this.#db
      .prepare(`
      WITH candidates AS (
        SELECT thread_id, project_id, path, turn_id, source, touched_at, tool_at FROM file_touches x
        WHERE (file_key=?1 OR physical_key=?2 OR (file_key IS NULL AND project_id=?3 AND path=?4))
          AND (turn_id IS NULL OR EXISTS(SELECT 1 FROM turns WHERE id=x.turn_id))
          AND (source='tool' OR physical_key IS NULL)
        UNION ALL
        SELECT thread_id, project_id, path, turn_id, 'tool',
          touched_at,touched_at FROM (${capturedEdits}) WHERE physical_key=?2
      )
      SELECT * FROM candidates WHERE touched_at BETWEEN ?5 AND ?6 AND thread_id<>?7
      ORDER BY touched_at DESC,thread_id`)
      .all(
        identity?.fileKey ?? null,
        identity?.physicalKey ?? null,
        projectId,
        path,
        since,
        until,
        exceptThreadId,
      ) as unknown as FileTouchRow[];
    const latest = new Map<string, FileTouch>();
    for (const row of rows) if (!latest.has(row.thread_id)) latest.set(row.thread_id, toFileTouch(row));
    return [...latest.values()];
  }

  /** Git still determines working-tree status. For completed turns, only a recorded tool
   * contribution to the captured delta confers ownership. Keep live tools visible until settlement. */
  changeOwners(threadId: string, paths: string[], keys: FileIdentity[]) {
    const mine = new Set<string>();
    const touchedBy = new Map<string, FileToucher[]>();
    const rows = this.#db
      .prepare(`
      WITH input AS (SELECT json_extract(value,'$.path') AS path,json_extract(value,'$.physicalKey') AS k FROM json_each(?)),
      owners AS (
        SELECT input.path,t.thread_id AS id,t.touched_at AS at FROM input JOIN (${capturedEdits}) t
          ON t.physical_key=input.k
        UNION ALL
        SELECT input.path,x.thread_id,x.touched_at FROM input JOIN file_touches x ON x.physical_key=input.k
        JOIN turns t ON t.id=x.turn_id
        WHERE x.source='tool' AND (t.completed_at IS NULL OR EXISTS(
          SELECT 1 FROM outbox o WHERE o.kind='files.turnTouches' AND o.status='pending'
          AND json_extract(o.payload,'$.turnId')=t.id AND json_extract(o.payload,'$.capture')=1))
      )
      SELECT path,id,max(at) AS at FROM owners GROUP BY path,id ORDER BY at DESC,id`)
      .all(JSON.stringify(paths.map((path, i) => ({ path, physicalKey: keys[i]!.physicalKey }))));
    for (const row of rows) {
      const path = String(row.path);
      if (row.id === threadId) mine.add(path);
      const list = touchedBy.get(path) ?? [];
      if (list.length < FILE_TOUCHED_BY_MAX) list.push({ threadId: String(row.id), touchedAt: Number(row.at) });
      touchedBy.set(path, list);
    }
    return { mine, touchedBy };
  }

  fileConflict(threadId: string, otherThreadId: string, path: string): FileConflict | undefined {
    const row = this.#db
      .prepare("SELECT * FROM file_conflicts WHERE thread_id = ? AND other_thread_id = ? AND path = ?")
      .get(threadId, otherThreadId, path) as FileConflictRow | undefined;
    return row && toFileConflict(row);
  }

  /**
   * Parallel edits the thread's agent has not been told of, whose other conversation is still there and not archived,
   * the latest first.
   */
  dueFileConflicts(threadId: string): FileConflict[] {
    return (
      this.#db
        .prepare(
          `SELECT c.* FROM file_conflicts c JOIN threads o ON o.id = c.other_thread_id
           WHERE c.thread_id = ? AND c.notified_at IS NULL AND o.archived_at IS NULL
           ORDER BY c.other_touched_at DESC, c.path`,
        )
        .all(threadId) as unknown as FileConflictRow[]
    ).map(toFileConflict);
  }

  /** Parallel edits whose later change is at `since` or after. */
  fileConflictsSince(since: number): FileConflict[] {
    return (
      this.#db
        .prepare(
          `SELECT * FROM file_conflicts WHERE max(touched_at, other_touched_at) >= ?
           ORDER BY thread_id, other_touched_at DESC, path`,
        )
        .all(since) as unknown as FileConflictRow[]
    ).map(toFileConflict);
  }

  stash(id: string): ComposerStash | undefined {
    const row = this.#db.prepare("SELECT * FROM composer_stashes WHERE id = ?").get(id) as ComposerStashRow | undefined;
    return row && toComposerStash(row);
  }

  composerStashes(): ComposerStash[] {
    return (
      this.#db
        .prepare("SELECT * FROM composer_stashes ORDER BY created_at DESC, id DESC")
        .all() as unknown as ComposerStashRow[]
    ).map(toComposerStash);
  }

  /** `now`: what parallel edits are still on show (`FILE_CONFLICT_SHOW_MS`). */
  snapshot(now: number = Date.now()): OrchestrationSnapshot {
    return {
      sequence: this.headSequence(),
      projects: this.projects(),
      workspaces: this.workspaces(),
      groups: this.groups(),
      threads: this.threads(),
      activeTurns: this.activeTurns(),
      queue: (
        this.#db
          .prepare("SELECT * FROM queue_entries ORDER BY thread_id, position, created_at, id")
          .all() as unknown as QueueRow[]
      ).map(toQueueEntry),
      pendingRequests: this.pendingRequests(),
      tasks: this.tasks(),
      fileConflicts: this.fileConflictsSince(now - FILE_CONFLICT_SHOW_MS),
      composerStashes: this.composerStashes(),
      settings: this.settings(),
    };
  }

  /** Inspects the persisted settings row, distinguishing missing, valid, field-partial, corrupt, and unsupported versions. */
  inspectSettings(): StoredSettingsInspection {
    const row = this.#db.prepare("SELECT value FROM settings WHERE id = 1").get() as { value: string } | undefined;
    return parseStoredSettings(row?.value ?? null, this.#knownProviders);
  }

  /**
   * Effective Host settings with field-level isolation. For `corrupt` or `unsupported_version` rows, returns
   * conservative fail-safe defaults so the Host can still boot, serve snapshots, and allow explicit `data.clear`;
   * mutation paths (`settings.update`) must use `inspectSettings()` to reject silent overwrites.
   */
  settings(): Settings {
    return this.inspectSettings().settings;
  }

  /**
   * Top-level conversations whose whole tree (the root and every child conversation not archived yet) had no
   * activity (a turn started or ended, or any change to a conversation: created, restored, renamed…) since `before`, none of it pinned, no turn running and no delegated task under
   * way: what retention archives, tree and all.
   */
  idleRootThreads(before: number): string[] {
    return (
      this.#db
        .prepare(
          `SELECT t.id FROM threads t
           WHERE t.parent_thread_id IS NULL AND t.archived_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM threads d
                             WHERE d.root_thread_id = t.id AND d.archived_at IS NULL
                               AND (d.pinned_at IS NOT NULL OR d.updated_at >= ?1
                                    OR EXISTS (SELECT 1 FROM turns u WHERE u.thread_id = d.id
                                               AND (u.created_at >= ?1 OR u.completed_at >= ?1))))
             AND NOT EXISTS (SELECT 1 FROM turns u JOIN threads d ON d.id = u.thread_id
                             WHERE d.root_thread_id = t.id AND u.status IN ('pending', 'running'))
             AND NOT EXISTS (SELECT 1 FROM tasks k JOIN threads d ON d.id = k.requester_thread_id
                             WHERE d.root_thread_id = t.id AND k.status IN ('pending_approval', 'running'))
           ORDER BY t.id`,
        )
        .all(before) as unknown as { id: string }[]
    ).map((r) => r.id);
  }
}

/** An item that is not the thread's agent handing another model the floor (`invite_reply`). */
const NOT_INVITATION = "coalesce(json_extract(content, '$.guest.invitedBy'), '') <> 'agent'";

/** All ECMAScript WhiteSpace + LineTerminator code points (`String.prototype.trim()`). */
const JS_WHITESPACE_SQL =
  "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";

/**
 * SQLite SELECT-side projection for `thread.history` with `toolOutput: "defer"`.
 * Short-circuits non-tool rows on `kind`, preserves semantic tool outputs (Suco MCP and provider-native
 * sub-agent/collab tools), non-completed statuses, null, and JS-whitespace-only outputs, and omits eligible
 * completed tool outputs in SQLite before bytes enter V8.
 */
const DEFERRED_ITEM_CONTENT_SQL = `CASE
  WHEN kind = 'tool_call'
    AND json_extract(content, '$.status') = 'completed'
    AND NOT (
      json_extract(content, '$.tool.kind') IS 'mcp'
      AND json_extract(content, '$.tool.server') IS 'suco'
    )
    AND NOT (
      json_extract(content, '$.tool.kind') IS 'other'
      AND (
        coalesce(json_extract(content, '$.tool.name'), '') IN ('spawn_agent', 'invoke_subagent', 'Task', 'Agent')
        OR json_extract(content, '$.tool.category') IS 'agent'
        OR substr(coalesce(json_extract(content, '$.tool.name'), ''), 1, 7) = 'collab_'
      )
    )
    AND json_type(content, '$.output') = 'text'
    AND ltrim(json_extract(content, '$.output'), ${JS_WHITESPACE_SQL}) <> ''
  THEN json_set(content, '$.output', NULL, '$.outputDeferred', json('true'))
  ELSE content
END`;

/** SQL placeholders for an `IN (…)` list; `NULL` matches nothing when the list is empty. */
function placeholders(values: readonly unknown[]): string {
  return values.length === 0 ? "NULL" : values.map(() => "?").join(", ");
}
