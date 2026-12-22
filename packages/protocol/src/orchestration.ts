import { ArtifactPublication, Annotation } from "./resources.ts";
import { z } from "zod";
import {
  CHECKLIST_EXPLANATION_MAX_LENGTH,
  CHECKLIST_STEPS_MAX,
  ChecklistStep,
  Item,
  MessageResources,
  MessageReferences,
  MessageSkillMentions,
  MessageBody,
  PauseReason,
  ProviderItemContent,
  QueueEntry,
  RuntimeRequestRecord,
  Turn,
  TurnChecklist,
  TurnHandoff,
} from "./conversation.ts";
import { TurnCapture, FILE_TOUCHES_MAX, FileConflict, FileTouchSource, RelativeFilePath } from "./changes.ts";
import { RequestTarget, RuntimeInstanceId } from "./runtime.ts";
import { EnvironmentId } from "./host.ts";
import { ClientCommandId, Id, Timestamp } from "./ids.ts";
import { Effort, EffortSource, ModelSelection, PermissionMode, ProviderId } from "./providers.ts";
import { RuntimeAnswer, RuntimeRequest, TokenUsage } from "./runtime.ts";
import { DEFAULT_SETTINGS, Settings, SettingsChangedPayload, SettingsPatch, UiLocale } from "./settings.ts";
import { ComposerStash, StashDoc, StashSource } from "./stash.ts";
import {
  PARENT_REPORT_SUMMARY_MAX_LENGTH,
  SCOPE_PATHS_MAX,
  Task,
  TASK_MAX_LENGTH,
  TaskContextMode,
  WorkspaceMode,
  WriteScope,
} from "./tasks.ts";
import { isWellFormedText, text } from "./text.ts";

// Orchestration contract: clients send commands (intent), the Host turns them into events,
// projections are the source of truth, and subscribers resume from an authorized cursor.

export const FileIdentity = z.object({ fileKey: z.string().length(64), physicalKey: z.string().length(64) });
export type FileIdentity = z.infer<typeof FileIdentity>;
// Captured by the Host when a file tool completes, before an outbox effect can observe a replaced alias.
const ToolPhysicalKeys = z.array(FileIdentity.shape.physicalKey).max(FILE_TOUCHES_MAX).optional();

export const Workspace = z.object({
  id: Id,
  environmentId: EnvironmentId,
  projectId: Id.nullable(),
  kind: z.enum(["local", "scratch", "worktree"]),
  path: z.string().min(1),
  version: z.number().int().positive(),
  checkoutId: Id.nullable(),
  managed: z.boolean(),
  deliveryState: z.enum(["active", "delivered", "retained", "removed"]),
  sourceWorkspaceId: Id.nullable(),
  baseRef: z.string().nullable(),
  branch: z.string().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Workspace = z.infer<typeof Workspace>;

const PhysicalDirectory = z.object({ realpath: z.string().min(1), dev: z.string(), ino: z.string() });
const CheckoutBase = z.object({
  environmentId: EnvironmentId,
  checkoutId: Id,
  root: PhysicalDirectory,
  workspaceRoot: PhysicalDirectory,
  subtreePrefix: z.string(),
});
export const CheckoutIdentity = z.discriminatedUnion("kind", [
  CheckoutBase.extend({ kind: z.literal("directory") }),
  CheckoutBase.extend({ kind: z.literal("git"), gitDir: PhysicalDirectory, gitCommonDir: PhysicalDirectory }),
]);
export type CheckoutIdentity = z.infer<typeof CheckoutIdentity>;

export const Project = z.object({
  id: Id,
  name: z.string(),
  defaultWorkspaceId: Id,
  createdAt: Timestamp,
});
export type Project = z.infer<typeof Project>;

/**
 * A sidebar group: a named fold the user puts conversations from any project into. Only how the
 * sidebar lists them: no rules, memory or model of its own, and each conversation still runs in its own project.
 */
export const ThreadGroup = z.object({
  id: Id,
  name: z.string(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ThreadGroup = z.infer<typeof ThreadGroup>;

/**
 * Who created a thread. Child threads stay independent sessions; the parent link is for display only. `side`: a side
 * chat ("旁聊", `/side`) the user opened from its parent: shown only in that conversation's side panel, never
 * in the sidebar, the delegations Tab, search or the archive, and deleted with its parent.
 */
export const ThreadOrigin = z.enum(["user", "delegation", "discussion", "side"]);
export type ThreadOrigin = z.infer<typeof ThreadOrigin>;

/**
 * Where a side chat branched off its main conversation, as the Host found it when the side chat opened:
 * what a side chat whose provider fork is gone is handed again, and where "转为子会话" cuts the copy of the main
 * conversation it makes (nothing the main conversation said after this goes into it).
 */
export const SideAnchor = z.object({
  /** The main conversation's provider then, and its provider conversation (`null`: none yet). */
  mainProvider: ProviderId,
  mainNativeId: z.string().max(200).nullable(),
  /** Its last finished turn then (`null`: none): a promoted side chat copies the main conversation through it. */
  throughTurnId: Id.nullable(),
  /** Legacy provider-specific cut anchors kept for existing records; new providers use `nativeCut`. */
  claudeMessageUuid: z.string().max(200).nullable(),
  codexLastTurnId: z.string().max(200).nullable(),
  /** Provider-agnostic cut point for the last finished turn in `mainNativeId`. */
  nativeCut: z
    .object({
      nativeTurnId: z.string().max(200).nullable(),
      anchor: z.string().max(200).nullable(),
    })
    .nullable()
    .optional(),
  /** The main conversation's last position then. */
  throughOrdinal: z.number().int().nonnegative(),
  /** A turn of the main conversation was running then, and what the user asked in it (cut). */
  mainTurnRunning: z.boolean(),
  mainRunningPrompt: z.string().max(4000).nullable(),
  /** That turn (a promoted side chat keeps what it held then), and what it had replied by then (cut, the end kept). */
  runningTurnId: Id.nullable().default(null),
  mainRunningPartial: z.string().max(4000).nullable().default(null),
  /**
   * Where the main conversation's context started then (after this position; a `/clear` waiting for its next turn:
   * `throughOrdinal`). `null` (anchors from before it was kept): where it starts now.
   */
  contextAfter: z.number().int().nonnegative().nullable().default(null),
});
export type SideAnchor = z.infer<typeof SideAnchor>;

export const Thread = z.object({
  workspaceId: Id,
  id: Id,
  /** `null`: the "no project" group, run in a Suco-managed scratch directory. */
  projectId: Id.nullable(),
  /** May be empty until the first message gives it one; the client shows a placeholder. */
  title: z.string(),
  parentThreadId: Id.nullable(),
  rootThreadId: Id,
  depth: z.number().int().nonnegative(),
  origin: ThreadOrigin,
  /** The model the next turn runs with. */
  model: ModelSelection,
  /** Applies to this thread only. */
  permissionMode: PermissionMode,
  pinnedAt: Timestamp.nullable(),
  archivedAt: Timestamp.nullable(),
  /**
   * Set when the thread was archived together with an ancestor (`includeChildren`): that ancestor's id. `null`
   * when it is not archived or was archived on its own, which keeps it when an ancestor is deleted.
   */
  archivedWith: Id.nullable().default(null),
  /** `/clear` was used: the next turn starts a new provider conversation, after a divider. */
  contextClearPending: z.boolean().default(false),
  /**
   * When the user first sent a message in it themselves (a turn or a steer of theirs, not a task or a wake-up): for a
   * delegated child, the user chatted there ("我聊过"). `null` until then.
   */
  userMessagedAt: Timestamp.nullable().default(null),
  /**
   * When the user brought a delegated thread into the sidebar ("提到侧边栏"): it is listed under its
   * conversation like the user's own child conversations, still a delegation (`origin` and its task stay as they
   * were). `null`: not brought in, and always for the user's own threads.
   */
  promotedAt: Timestamp.nullable().default(null),
  /**
   * A child conversation the user started "带父会话摘要": its parent's records in (`parentSummaryAfter`,
   * `parentSummaryThrough`], the parent's context as it was then (after its last `/clear`), go with the first turn that
   * can take a package, as one picked without a model, and never again. `null`: started blank, the
   * parent had nothing to pass on, or the child cleared its context before the summary went.
   */
  parentSummaryThrough: z.number().int().positive().nullable().default(null),
  parentSummaryAfter: z.number().int().nonnegative().nullable().default(null),
  /**
   * The sidebar group the user put it in (`thread.setGroup`): a top row of the sidebar is listed there
   * instead of under its project. `null`: in none, and for every thread made (a fork or a child too) until moved.
   */
  groupId: Id.nullable().default(null),
  /** Original side-chat id when this child conversation was created via `side.promote` (R1-5). */
  promotedFromSideId: Id.nullable().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Thread = z.infer<typeof Thread>;

/** What a child conversation the user starts takes from its parent: nothing, or a summary of it. */
export const ChildContextMode = z.enum(["empty", "with_summary"]);
export type ChildContextMode = z.infer<typeof ChildContextMode>;

export const PROJECT_NAME_MAX_LENGTH = 200;
export const PROJECT_PATH_MAX_LENGTH = 4096;
export const THREAD_TITLE_MAX_LENGTH = 200;
export const GROUP_NAME_MAX_LENGTH = 60;

const wellFormed = [isWellFormedText, "must be well-formed Unicode (no lone surrogates)"] as const;
const ProjectName = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_NAME_MAX_LENGTH)
  .refine(...wellFormed);
const ThreadTitle = z
  .string()
  .trim()
  .max(THREAD_TITLE_MAX_LENGTH)
  .refine(...wellFormed);
const GroupName = z
  .string()
  .trim()
  .min(1)
  .max(GROUP_NAME_MAX_LENGTH)
  .refine(...wellFormed);
const ProjectPath = z
  .string()
  .min(1)
  .max(PROJECT_PATH_MAX_LENGTH)
  .refine(...wellFormed);

// ---------- commands ----------

/** sha256 (hex) of a set of ids, sorted: identifies the set at a fixed size (`threads.deletionPreview`). */
export const DeletionDigest = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * What the user confirmed deleting, from `threads.deletionPreview`: `digest` names the threads. A thread being
 * deleted may wait for its provider's restart to make sure its stop took effect; when that restart
 * would interrupt other running sessions, the confirmation says how many and `restartInterrupting` carries that
 * number (`null`: nothing of the kind was confirmed). The Host refuses with `deletion_scope_changed` if the
 * delete would now remove another set, and with `restart_required` if the restart would interrupt more
 * sessions than were confirmed, so the user confirms again with what changed.
 */
const DeletionConfirmation = z.object({
  digest: DeletionDigest,
  restartInterrupting: z.number().int().nonnegative().nullable(),
});

/** At most this many queued messages come back in one `queue.restore` (a larger undo sends several). */
export const QUEUE_RESTORE_MAX = 50;

/** A queued message the user withdrew or cleared, as it was in the queue (`queue.restore`). */
export const QueueRestoreEntry = z.object({
  messageId: Id,
  text: MessageBody,
  resources: MessageResources,
  references: MessageReferences,
  skills: MessageSkillMentions.optional(),
  position: z.number().int(),
  /** Why it was held, when it was. */
  pauseReason: PauseReason.nullable(),
  /** The model it was sent to for one turn (`thread.sendMessage` `modelOverride`), when it was. */
  modelOverride: ModelSelection.nullable().optional(),
  /** Permission mode constraint carried when originally queued (R1-4). */
  expectedPermissionMode: PermissionMode.nullable().optional(),
});
export type QueueRestoreEntry = z.infer<typeof QueueRestoreEntry>;

/**
 * What happens to one provider conversation of a thread when its history is cut (`thread.rollBack`) or copied
 * (`thread.fork`), decided by the Host before the command: the thread's main conversation for
 * `provider` (`guestModel` null) or a guest's. `from` is the conversation as bound before; `to` the one the thread
 * takes instead, a copy of `from` cut after the last turn kept (the provider's own fork, which leaves `from` as it
 * was), or `null`: none, the next turn starts a new conversation and is handed the records it has not seen.
 * `anchors`: the copy's ids of the kept turns' last entries (Claude renumbers a copy's messages), by Suco turn id.
 */
export const NativeCut = z.object({
  provider: ProviderId,
  guestModel: z.string().min(1).max(200).nullable(),
  from: text().min(1).max(200),
  to: text().min(1).max(200).nullable(),
  anchors: z
    .array(z.object({ turnId: Id, anchor: text().min(1).max(200).nullable() }))
    .max(100_000)
    .default([]),
});
export type NativeCut = z.infer<typeof NativeCut>;
/** At most this many provider conversations change in one cut (a thread's main ones and its guests'). */
export const NATIVE_CUTS_MAX = 64;

/** Commands a client may send. */
const clientCommandSchemas = [
  /** `path` must be an existing directory; the Host stores its resolved real path. */
  z.object({
    type: z.literal("project.create"),
    projectId: Id,
    name: ProjectName,
    path: ProjectPath,
  }),
  z.object({ type: z.literal("project.rename"), projectId: Id, name: ProjectName }),
  /**
   * Removes the project from Suco with every thread in it (archived ones too) and their descendants as
   * `thread.delete` takes them; running turns are stopped first. Its files on disk are untouched.
   */
  z.object({ type: z.literal("project.delete"), projectId: Id, confirmed: DeletionConfirmation }),
  /**
   * A new conversation; with `parentThreadId`, a child conversation of the user's own under that one: in
   * its task tree, at its delegation depth (`depth` counts delegations only), its own session otherwise. The parent
   * must be there and not archived. `contextMode` (default `empty`): `with_summary` passes the parent's records so
   * far on with the first turn (`Thread.parentSummaryThrough`).
   */
  z.object({
    type: z.literal("thread.create"),
    workspaceId: Id.optional(),
    threadId: Id,
    projectId: Id.nullable(),
    title: ThreadTitle,
    model: ModelSelection,
    permissionMode: PermissionMode,
    parentThreadId: Id.nullable().optional(),
    contextMode: ChildContextMode.optional(),
  }),
  z.object({ type: z.literal("thread.rename"), threadId: Id, title: ThreadTitle }),
  /** A new sidebar group, empty until conversations are moved into it. */
  z.object({ type: z.literal("group.create"), groupId: Id, name: GroupName }),
  z.object({ type: z.literal("group.rename"), groupId: Id, name: GroupName }),
  /** Removes the group only: every conversation in it (archived ones too) goes back under its project. */
  z.object({ type: z.literal("group.delete"), groupId: Id }),
  /**
   * Moves a conversation into a sidebar group, or out of any (`null`). Only `groupId` changes: like pinning, it is
   * independent of the project the conversation runs in.
   */
  z.object({ type: z.literal("thread.setGroup"), threadId: Id, groupId: Id.nullable() }),
  z.object({ type: z.literal("thread.setPinned"), threadId: Id, pinned: z.boolean() }),
  /**
   * "提到侧边栏" / "移出侧边栏": lists a delegated thread in the sidebar, or no longer. Only `promotedAt`
   * changes: the thread stays a delegation and its task reports to whoever delegated it, as before. Refused for the
   * user's own threads (`thread_not_delegated`) and, to bring one in, while archived.
   */
  z.object({ type: z.literal("thread.setPromoted"), threadId: Id, promoted: z.boolean() }),
  /** `includeChildren`: also archive every descendant thread that is not archived yet. */
  z.object({ type: z.literal("thread.archive"), threadId: Id, includeChildren: z.boolean() }),
  /** `withArchivedWith`: the threads archived along with it (`archivedWith` = it) come back too, in one commit. */
  z.object({ type: z.literal("thread.unarchive"), threadId: Id, withArchivedWith: z.boolean().optional() }),
  /**
   * Deletes the thread and its descendant threads with their turns, messages, queues and requests; running turns
   * are stopped first. A descendant archived on its own (`archivedWith` null) is kept, with everything under it.
   * */
  z.object({ type: z.literal("thread.delete"), threadId: Id, confirmed: DeletionConfirmation }),
  /** Takes effect from the next turn. */
  z.object({ type: z.literal("thread.setModel"), threadId: Id, model: ModelSelection }),
  /** Applied to the open provider session right away when it supports that (Claude), else from the next turn. */
  z.object({ type: z.literal("thread.setPermissionMode"), threadId: Id, permissionMode: PermissionMode }),
  /**
   * Starts a turn when the thread is idle, otherwise queues the message behind the running turn.
   * `messageId` becomes the queue entry's and then the user message item's id.
   */
  z.strictObject({
    type: z.literal("thread.sendMessage"),
    threadId: Id,
    messageId: Id,
    /** May be empty when there are resources. */
    text: MessageBody,
    /** Saved on the Host first (`resources.upload` / `resources.import`); the Host checks they are its own. */
    resources: MessageResources.optional(),
    /** Conversations picked with `@`: the agent may read them. */
    references: MessageReferences.optional(),
    /** Explicitly selected skill mentions in `text` (UTF-16 offsets). */
    skills: MessageSkillMentions.optional(),
    /**
     * Steer: while a turn runs, the message goes into it as `queue.sendNow` would take it; idle, it starts
     * a turn as any message. Slash commands still wait for the turn to end.
     */
    steer: z.boolean().optional(),
    /**
     * Another model answers this one message: the turn runs on it, in a provider conversation of its
     * own, and `thread.model` stays. Never steered into a turn of another model or of the thread's own (it waits
     * instead). The thread's own model given here is a plain message.
     */
    modelOverride: ModelSelection.optional(),
    /**
     * Optional atomic precondition: when set, the Host rejects with `permission_mode_changed` unless the
     * thread's current `permissionMode` matches.
     */
    expectedPermissionMode: PermissionMode.optional(),
  }),
  z.object({
    type: z.literal("queue.edit"),
    threadId: Id,
    messageId: Id,
    text: MessageBody,
    skills: MessageSkillMentions.optional(),
  }),
  /**
   * `/clear`: the next turn starts a new provider conversation; what came before stays visible,
   * divided from it. Refused while a turn runs.
   */
  z.object({ type: z.literal("thread.clearContext"), threadId: Id }),
  z.object({ type: z.literal("queue.remove"), threadId: Id, messageId: Id }),
  /**
   * "Send now": steers the running turn with this queued message (falls back to the front of the queue when the
   * provider cannot steer or the turn just ended); starts it right away when the thread is idle. Slash
   * commands are never steered.
   */
  z.object({ type: z.literal("queue.sendNow"), threadId: Id, messageId: Id }),
  /** Un-pauses entries paused by stop, permission change, archive or a Host restart and starts the first when idle. */
  z.object({
    type: z.literal("queue.resume"),
    threadId: Id,
    /**
     * Optional explicit scope of held entry IDs confirmed by the user. When omitted, the Host refuses cross-mode
     * rebinding of protected entries (`permission_mode_changed`) so late-arriving paused entries cannot piggyback.
     */
    entryIds: z.array(Id).optional(),
    /**
     * Optional permission mode confirmed by the user when resuming protected entries: must match
     * `thread.permissionMode`, and protected entries remain constrained to this mode until run.
     */
    expectedPermissionMode: PermissionMode.optional(),
  }),
  /**
   * Undoes withdrawing or clearing the user's queued messages: each comes back where it was, a held one
   * held again; an idle thread starts the first that may run. One already back is left as it is. A place taken
   * meanwhile, or `atEnd` (an undo too large for one command, whose commands must not decide apart): all after the
   * others, in their order instead.
   */
  z.object({
    type: z.literal("queue.restore"),
    threadId: Id,
    entries: z.array(QueueRestoreEntry).min(1).max(QUEUE_RESTORE_MAX),
    atEnd: z.boolean().optional(),
  }),
  /** Stops the running turn and pauses the queue. */
  /**
   * Stops the running turn. `withTasks` (default): also cancels every task the thread delegated, with the child
   * threads below (stopping a conversation stops its task tree).
   */
  z.object({ type: z.literal("turn.interrupt"), threadId: Id, turnId: Id, withTasks: z.boolean().optional() }),
  /**
   * Stops a task and everything below it, or withdraws the wake-up of one that finished but has not reported yet.
   * The requester is not woken, unless it is itself a child waiting on this task for its own task.
   */
  z.object({ type: z.literal("task.cancel"), taskId: Id, generation: z.number().int().positive() }),
  RequestTarget.extend({ type: z.literal("request.respond"), threadId: Id, requestId: Id, answer: RuntimeAnswer }),
  /**
   * Clear this execution environment: deletes every project and conversation (with their messages, tasks and
   * resources) and resets settings; the Host then drops the event log before it. Refused while a turn runs.
   */
  z.object({ type: z.literal("data.clear"), environmentId: EnvironmentId, expectedScope: DeletionDigest }),
  z.object({ type: z.literal("side.destroy"), threadId: Id, expectedVersion: DeletionDigest }),
  z.object({
    type: z.literal("tasks.interrupt"),
    threadId: Id,
    tasks: z.array(z.object({ taskId: Id, generation: z.number().int().positive() })).min(1),
  }),
  /** Changes settings; fields left out stay. */
  z.object({ type: z.literal("settings.update"), patch: SettingsPatch }),
  /** Saves a composer snapshot (document + text + attachments) to the shared stash list. */
  z.strictObject({
    type: z.literal("stash.create"),
    stashId: Id,
    doc: StashDoc,
    text: MessageBody,
    resources: MessageResources.optional(),
    source: StashSource,
  }),
  /** Removes a stash entry (popped into a composer or deleted by the user). */
  z.strictObject({
    type: z.literal("stash.delete"),
    stashId: Id,
  }),
  /** Restores a previously deleted stash entry with its original id and timestamp (Undo). */
  z.strictObject({
    type: z.literal("stash.restore"),
    stash: ComposerStash,
  }),
] as const;

/** Commands only the Host dispatches: what the provider sessions report, and recovery after a restart. */
const internalCommandSchemas = [
  z.object({
    type: z.literal("worktree.commit"),
    action: z.enum(["create", "retain", "deliver", "remove"]),
    workspace: Workspace,
    remove: z.boolean(),
  }),
  z.object({ type: z.literal("artifact.publish"), publication: ArtifactPublication }),
  z.object({ type: z.literal("annotation.record"), annotation: Annotation }),
  /**
   * A small model's title for the conversation; applied only while the title is still `replaces`
   * (the default one), so a name the user gave stays.
   */
  z.object({
    type: z.literal("thread.setGeneratedTitle"),
    threadId: Id,
    turnId: Id,
    title: ThreadTitle,
    replaces: z.string(),
  }),
  /**
   * The write-scope check of one of a task's turns, made once it ended: the files it changed outside the
   * scope, or why it could not be told. Gathered into the task's `scopeCheck`; a turn checked already is ignored.
   */
  z.object({
    type: z.literal("task.recordScopeCheck"),
    taskId: Id,
    turnId: Id,
    paths: z.array(z.string()).max(SCOPE_PATHS_MAX),
    more: z.boolean(),
    error: text().max(2000).nullable(),
  }),
  /** The turn's file changes were undone from its checkpoint (`turn.undo`). */
  z.object({ type: z.literal("turn.markUndone"), threadId: Id, turnId: Id }),
  /**
   * Archives top-level conversations idle longer than the retention setting allows; the Host sends it
   * now and then. Pinned conversations and ones with work running stay.
   */
  z.object({ type: z.literal("threads.archiveIdle") }),
  /** Startup: turns left running by a dead Host end as interrupted, open requests expire, queues pause. */
  z.object({ type: z.literal("host.recover") }),
  /**
   * The provider's id for this thread's conversation, used to resume it: the thread's main one for the provider, or
   * (`guestModel`) the one that model speaks in as a guest.
   */
  z.object({
    type: z.literal("thread.bindNative"),
    threadId: Id,
    provider: ProviderId,
    nativeThreadId: text(),
    guestModel: z.string().min(1).max(200).nullable().optional(),
  }),
  /**
   * The thread's agent handed another model the floor for one turn (Suco MCP `invite_reply`, checked there) from
   * its running turn `fromTurnId`: queued behind it, locked like a task's message, withdrawn when the user stops.
   */
  z.object({
    type: z.literal("thread.invite"),
    threadId: Id,
    messageId: Id,
    fromTurnId: Id,
    text: text().min(1).max(TASK_MAX_LENGTH),
    target: ModelSelection,
  }),
  /** `conversation`: the provider conversation (native thread) it runs in, which thereby sees the turn. */
  z.object({
    type: z.literal("turn.markStarted"),
    threadId: Id,
    turnId: Id,
    nativeTurnId: text(),
    conversation: text().nullable().default(null),
    appliedEffort: Effort.nullable().optional(),
    effortSource: EffortSource.optional(),
  }),
  /**
   * The package for this turn and the provider conversation `conversation`. Recorded `uncertain`
   * before it is handed over, then confirmed (it has now seen the package's range), or cleared (`null`) when the
   * provider refused it. One left uncertain keeps that conversation from being resumed.
   */
  /**
   * The thread's agent delegated (Suco MCP `delegate_task`, checked there). `needsApproval`: the user decides first;
   * otherwise the child starts right away.
   */
  z.object({
    type: z.literal("task.delegate"),
    workspaceMode: WorkspaceMode.optional(),
    workspaceId: Id.optional(),
    taskId: Id,
    threadId: Id,
    childThreadId: Id,
    title: ThreadTitle,
    task: text().min(1).max(TASK_MAX_LENGTH),
    summary: text().max(TASK_MAX_LENGTH).nullable(),
    contextMode: TaskContextMode,
    target: ModelSelection,
    permissionMode: PermissionMode,
    projectId: Id.nullable(),
    /** Normalized by the tool (`delegation/writeScope.ts`). */
    writeScope: WriteScope.nullable().optional(),
    needsApproval: z.boolean(),
    /** Only the Host resolves billing from the target provider's speed catalog. */
    extraBillingSpeed: z.string().min(1).optional(),
  }),
  /**
   * A child conversation's agent reports to its parent (Suco MCP `report_to_parent`), from turn `turnId`,
   * running, that the user started there: not a delegated task's turn (that one reports back by itself when it ends),
   * nor a side chat's. Queues one message from Suco on the parent (the task's requester for a delegated child), never
   * steered in; a delegated child's task takes `summary` (or the report, cut) as its summary. At most one per turn
   * (`already_reported_in_turn`); refused with the parent gone or archived (`parent_not_found`, `parent_archived`).
   */
  z.object({
    type: z.literal("thread.reportToParent"),
    threadId: Id,
    turnId: Id,
    message: text().min(1).max(TASK_MAX_LENGTH),
    summary: text().min(1).max(PARENT_REPORT_SUMMARY_MAX_LENGTH).optional(),
    /** The tool's own retry key: a retried call is the same command (its id follows it), decided once. */
    clientRequestId: z.string().min(1).max(200).optional(),
  }),
  /** More work on a task in the same child thread (Suco MCP `task_followup`). */
  z.object({
    type: z.literal("task.followup"),
    speed: ModelSelection.shape.speed.optional(),
    extraBillingSpeed: z.string().min(1).optional(),
    taskId: Id,
    messageId: Id,
    message: text().min(1).max(TASK_MAX_LENGTH),
  }),
  z.object({
    type: z.literal("turn.markHandoff"),
    threadId: Id,
    turnId: Id,
    conversation: text(),
    handoff: TurnHandoff.nullable(),
  }),
  /** Updates the active turn's provider-agnostic step checklist snapshot (empty `steps` clears it). */
  z.object({
    type: z.literal("turn.setChecklist"),
    threadId: Id,
    turnId: Id,
    steps: z.array(ChecklistStep).max(CHECKLIST_STEPS_MAX),
    explanation: text().max(CHECKLIST_EXPLANATION_MAX_LENGTH).nullable().default(null),
  }),
  /**
   * The provider started a turn the Host did not request (a steer that arrived just after the turn ended
   * becomes its own turn). `messageIds` are the queued messages it consumed.
   */
  z.object({
    type: z.literal("turn.adopt"),
    threadId: Id,
    turnId: Id,
    nativeTurnId: text(),
    messageIds: z.array(Id).min(1),
    /** The model the provider session that runs it has (the thread may already point the next turn elsewhere). */
    model: ModelSelection,
    conversation: text().nullable().default(null),
    appliedEffort: Effort.nullable().optional(),
    effortSource: EffortSource.optional(),
  }),
  z.object({ type: z.literal("turn.markSteered"), threadId: Id, turnId: Id, messageId: Id }),
  z.object({
    type: z.literal("turn.markCompleted"),
    threadId: Id,
    turnId: Id,
    status: z.enum(["completed", "interrupted", "failed"]),
    error: text().nullable(),
    usage: TokenUsage.nullable(),
    /** The provider's id of the last entry the turn left in its conversation, to cut it there (Claude). */
    nativeAnchor: text().min(1).max(200).nullable().optional(),
  }),
  /** The steer was refused: the message goes back to the front of the queue (optionally paused on skill failure). */
  z.object({
    type: z.literal("queue.markSteerFailed"),
    threadId: Id,
    messageId: Id,
    pauseReason: PauseReason.optional(),
  }),
  /** Outcome of asynchronous front-of-queue skill preparation (`queue.prepareRequested`). */
  z.object({
    type: z.literal("queue.prepareResolved"),
    threadId: Id,
    entryId: Id,
    prepareId: Id,
    targetProvider: ProviderId,
    workspaceId: Id,
    workspaceVersion: z.number().int().positive(),
    outcome: z.enum(["ready", "unavailable", "check_failed"]),
  }),
  /** Whether the steer reached the provider is unknown (its session failed first): the message waits, paused. */
  z.object({ type: z.literal("queue.markSteerUncertain"), threadId: Id, messageId: Id }),
  /** Creates or replaces an item the provider reported. */
  z.object({
    type: z.literal("item.record"),
    threadId: Id,
    turnId: Id,
    itemId: Id,
    content: ProviderItemContent,
    physicalKeys: ToolPhysicalKeys,
    fileVersions: ToolPhysicalKeys,
  }),
  z.object({
    type: z.literal("request.record"),
    runtimeInstanceId: RuntimeInstanceId,
    threadId: Id,
    turnId: Id.nullable(),
    requestId: Id,
    request: RuntimeRequest,
  }),
  /** The provider withdrew a request nobody answered. */
  z.object({
    type: z.literal("request.markCancelled"),
    threadId: Id,
    requestId: Id,
    status: z.enum(["cancelled", "expired"]).optional(),
  }),
  /** Records the provider delivery outcome for an answered request without storing any answer plaintext. */
  z.object({
    type: z.literal("request.markDelivery"),
    threadId: Id,
    requestId: Id,
    status: z.enum(["delivered", "failed", "uncertain"]),
  }),
  /**
   * "回滚" / "编辑并重发" (RPC `thread.rollback`): the thread's turns from `fromTurnId` on go, with what
   * they recorded (messages, requests, delegation blocks), and its provider conversations as `conversations` says
   * (any one that ran a turn that goes is cut or let go). Only while the thread is idle: no turn, no "send now", no
   * request and no message from an agent or Suco waiting; refused when a turn that goes worked on a delegated task
   * (`turn_locked`) or a task it delegated is still running or waits for approval (`tasks_running`). The children of
   * delegations that go stay, brought into the sidebar. `scope`: what the user confirmed (`thread.rollbackPreview`),
   * refused (`rollback_scope_changed`) when the thread no longer holds just that; `null`: not checked.
   */
  z.object({
    type: z.literal("thread.rollBack"),
    threadId: Id,
    fromTurnId: Id,
    scope: z.string().max(200).nullable(),
    conversations: z.array(NativeCut).max(NATIVE_CUTS_MAX),
  }),
  /**
   * "分叉" (`/fork`, RPC `thread.fork`): a new conversation of the user's own, `threadId`, holding a copy of
   * `sourceThreadId`'s turns through `throughTurnId` (finished, else `turn_not_finished`) with their messages and
   * answered requests: not its queue, running turn or delegations. `asChild`: under the source in the sidebar (at its
   * delegation depth); otherwise a conversation of its own. `conversations`: the provider conversations it takes over,
   * copies of the source's cut after that turn (`to`); the rest start anew with what they have not seen.
   */
  z.object({
    type: z.literal("thread.fork"),
    threadId: Id,
    sourceThreadId: Id,
    throughTurnId: Id,
    title: ThreadTitle,
    asChild: z.boolean(),
    locale: UiLocale.optional(),
    conversations: z.array(NativeCut).max(NATIVE_CUTS_MAX),
  }),
  /**
   * A side chat (`thread.side.open`) of `ownerThreadId` as `threadId`: read-only (`plan`) with the owner's
   * project and model, branched at `anchor`. A second open cannot replace a shared chat.
   * The owner must be there, not archived and not a side chat itself.
   */
  z.object({
    type: z.literal("side.open"),
    threadId: Id,
    ownerThreadId: Id,
    anchor: SideAnchor,
  }),
  /**
   * "转为子会话" (`thread.side.promote`): the side chat becomes `threadId`, a child conversation of the user's own under
   * its owner holding a copy of the owner's turns through the side chat's anchor (as `thread.fork` copies them, in the
   * provider conversations' copies `conversations`), then the side chat's own turns; the side chat goes. Not while it
   * runs (`thread_busy`).
   */
  z.object({
    type: z.literal("side.promote"),
    expectedVersion: DeletionDigest,
    sideThreadId: Id,
    threadId: Id,
    title: ThreadTitle,
    conversations: z.array(NativeCut).max(NATIVE_CUTS_MAX),
  }),
  z.object({ type: z.literal("files.captureTurn"), capture: TurnCapture }),
  /**
   * Files the thread changed in its project, relative to the project folder: what its edit tool reported
   * (`tool`), or the files that differ between the checkpoint before a turn and its end (`checkpoint`; files another
   * conversation's tool changed meanwhile are not the thread's). Ignored for a thread that is gone or has no project.
   * Changes of the same files by other conversations within `FILE_CONFLICT_WINDOW_MS` are parallel edits.
   */
  z.object({
    type: z.literal("files.recordTouches"),
    threadId: Id,
    turnId: Id.nullable(),
    source: FileTouchSource,
    paths: z.array(RelativeFilePath).min(1).max(FILE_TOUCHES_MAX),
    identities: z.array(FileIdentity).max(FILE_TOUCHES_MAX).optional(),
    /**
     * When the change happened (the tool call recorded, the turn ended); the window is measured from it, and a record
     * older than the one kept for a file does not replace it. Left out: when the command is decided.
     */
    touchedAt: Timestamp.optional(),
  }),
  /**
   * The thread's agent was told of these parallel edits in the message of `turnId`. One whose other conversation
   * changed the file again since (`otherTouchedAt` no longer matches), or told already, is left.
   */
  z.object({
    type: z.literal("files.markConflictsNotified"),
    threadId: Id,
    turnId: Id,
    conflicts: z
      .array(z.object({ otherThreadId: Id, path: RelativeFilePath, otherTouchedAt: Timestamp }))
      .min(1)
      .max(FILE_TOUCHES_MAX),
  }),
] as const;

export const ClientCommand = z.discriminatedUnion("type", clientCommandSchemas);
export type ClientCommand = z.infer<typeof ClientCommand>;
export const InternalCommand = z.discriminatedUnion("type", internalCommandSchemas);
export type InternalCommand = z.infer<typeof InternalCommand>;
/** Everything the Orchestrator accepts. */
export const Command = z.discriminatedUnion("type", [...clientCommandSchemas, ...internalCommandSchemas]);
export type Command = z.infer<typeof Command>;
export type CommandType = Command["type"];

/** A command as a client sends it. */
export const CommandEnvelope = z.object({ commandId: ClientCommandId, command: ClientCommand });
export type CommandEnvelope = z.infer<typeof CommandEnvelope>;

/** Why the Host refused a command. The command wrote nothing. */
export const CommandRejectionCode = z.enum([
  "command_conflict",
  "stale_runtime",
  "request_stale",
  "turn_stale",
  "environment_mismatch",
  "project_not_found",
  "project_exists",
  "project_path_taken",
  "project_path_invalid",
  "thread_not_found",
  "thread_exists",
  "group_not_found",
  "group_exists",
  "stash_not_found",
  "stash_exists",
  "thread_archived",
  /** The parent conversation named (a child's, or a new child's) is not there, or the thread has none. */
  "parent_not_found",
  "parent_archived",
  /** "提到侧边栏" is for delegated threads: the user's own child conversations are listed anyway. */
  "thread_not_delegated",
  "message_exists",
  "message_not_found",
  /** Neither text nor an attachment. */
  "empty_message",
  /** Not while a turn runs (`/clear`). */
  "thread_busy",
  /** An attachment the Host does not keep, or whose details do not match what it keeps. */
  "resource_invalid",
  /** Skill mentions are out of bounds, overlapping, or inconsistent with the message text. */
  "invalid_skill_mentions",
  "revision_conflict",
  "turn_not_found",
  "task_not_found",
  "task_exists",
  /** Waiting for the user's approval, or declined: there is no child thread to follow up. */
  "task_not_started",
  /** A follow-up from other work to a task whose outer task still waits on it (it would wait forever). */
  "task_bound",
  /** The thread is at the nesting limit (`MAX_DELEGATION_DEPTH`) and cannot delegate. */
  "depth_exceeded",
  /** A task or follow-up names more conversations to pass on than one message holds (`MESSAGE_REFERENCES_MAX`). */
  "too_many_references",
  /** A queued message from an agent or from Suco (a task, a wake-up): it is not edited, removed or sent early. */
  "message_locked",
  /**
   * `thread.invite` refused: not from a running turn, from a delegated task's turn, to the inviting model itself,
   * from a turn being stopped, or past `MAX_GUEST_CHAIN`. The message says which.
   */
  "invite_refused",
  "request_not_found",
  "request_not_pending",
  "answer_invalid",
  "steer_unsupported",
  "message_steering",
  /** The threads a delete would remove changed since the user confirmed it (`confirmed.digest`). */
  "deletion_scope_changed",
  /**
   * Stopping a thread being deleted needs its provider restarted, which would interrupt more running sessions
   * than the confirmation named (`confirmed.restartInterrupting`); nothing was deleted.
   */
  "restart_required",
  /** A thread being deleted could not be stopped, not even by force; nothing was deleted (see the Host log). */
  "stop_failed",
  /** A thread being deleted started a turn again after it was stopped; nothing was deleted. */
  "threads_running",
  "restore_frozen",
  "invalid_workspace",
  "not_managed_worktree",
  "workspace_in_use",
  "active_turns",
  "dirty_worktree",
  "target_dirty",
  "delivery_conflict",
  "unmerged_commits",
  "invalid_base_ref",
  "invalid_branch",
  "branch_exists",
  "target_branch_unavailable",
  "worktree_failed",
  "not_git_repository",
  "worktree_retained",
  "ignored_files",
  /** A rollback would discard a turn that worked on a delegated task: its task depends on it. */
  "turn_locked",
  /** A rollback would discard a delegation that is still running or waiting for the user's approval. */
  "tasks_running",
  /** A fork from a turn that has not finished, or a conversation with no finished turn yet. */
  "turn_not_finished",
  /** The thread recorded more after the rollback's preview (`scope`): nothing was rolled back. */
  "rollback_scope_changed",
  /** A side chat opened from a side chat, or a side-chat action on a thread that is not one. */
  "side_invalid",
  /**
   * `report_to_parent` from where it does not belong: a side chat, no running turn, a turn the user stopped, one that
   * works on a delegated task (it reports back by itself), or one the user did not start.
   */
  "report_refused",
  /** The turn reported to the parent already: one report per turn. */
  "already_reported_in_turn",
  /** `thread.sendMessage` / `queue.resume` refused because `thread.permissionMode` no longer matches `expectedPermissionMode`. */
  "permission_mode_changed",
  /** Persisted Host settings row is unreadable or structurally invalid; refusing silent overwrite. */
  "settings_corrupt",
  /** Persisted Host settings row uses a newer `schemaVersion` than this Host supports; refusing silent overwrite. */
  "settings_unsupported_version",
]);
export type CommandRejectionCode = z.infer<typeof CommandRejectionCode>;

/** Result of an accepted command: the intent is committed (side effects may still be running). */
export const CommandAck = z.object({
  /** Sequence of the last event the command produced; `null` when it produced none (already in that state). */
  sequence: z.number().int().positive().nullable(),
  /** `true` when this commandId had already been committed and the stored result is returned. */
  duplicate: z.boolean(),
});
export type CommandAck = z.infer<typeof CommandAck>;

// ---------- events ----------

const event = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.object({
    sequence: z.number().int().positive(),
    eventId: Id,
    occurredAt: Timestamp,
    /** The command that produced the event; `null` for events the Host raised itself. */
    commandId: Id.nullable(),
    type: z.literal(type),
    payload,
  });

const eventSchemas = [
  event("workspace.created", z.object({ workspace: Workspace })),
  event("workspace.updated", z.object({ workspace: Workspace })),
  event("workspace.removed", z.object({ workspaceId: Id })),
  event("project.created", z.object({ project: Project })),
  event("project.renamed", z.object({ projectId: Id, name: z.string(), updatedAt: Timestamp })),
  event("project.deleted", z.object({ projectId: Id })),
  event("thread.created", z.object({ thread: Thread })),
  event("group.created", z.object({ group: ThreadGroup })),
  event("group.renamed", z.object({ groupId: Id, name: z.string(), updatedAt: Timestamp })),
  /** Every conversation in it (archived ones too) leaves it (`groupId` null); none is deleted. */
  event("group.deleted", z.object({ groupId: Id })),
  /** Only `groupId` changes: not `updatedAt` either, which idle archiving goes by. */
  event("thread.groupChanged", z.object({ threadId: Id, groupId: Id.nullable() })),
  event("thread.renamed", z.object({ threadId: Id, title: z.string(), updatedAt: Timestamp })),
  event("turn.undone", z.object({ threadId: Id, turnId: Id, undoneAt: Timestamp })),
  /** `/clear`: the thread's provider conversations (main and guest) are forgotten; the next turn starts fresh. */
  event("thread.contextCleared", z.object({ threadId: Id, clearedAt: Timestamp })),
  event("thread.pinSet", z.object({ threadId: Id, pinnedAt: Timestamp.nullable(), updatedAt: Timestamp })),
  /** Only `promotedAt` changes: not `updatedAt` either, which idle archiving goes by. */
  event("thread.promotedSet", z.object({ threadId: Id, promotedAt: Timestamp.nullable() })),
  event(
    "thread.archived",
    z.object({ threadId: Id, archivedAt: Timestamp, archivedWith: Id.nullable().default(null) }),
  ),
  event("thread.unarchived", z.object({ threadId: Id, updatedAt: Timestamp })),
  /** Also removes the thread's turns, items, queue entries and requests. */
  event("thread.deleted", z.object({ threadId: Id })),
  /**
   * `thread.rollBack`: the turns from `fromTurnOrdinal` on go, with their items and requests, and the requests and
   * delegation blocks from thread position `fromOrdinal` on. `contextClearPending`: the thread's state after it (a
   * `/clear` whose first turn went is pending again). `promoted`: children of delegations that went, now listed in
   * the sidebar. Positions and turn ordinals that went are never used again (`threads.ordinal_floor`), so a reference
   * to a record that went finds nothing.
   */
  event(
    "thread.rolledBack",
    z.object({
      threadId: Id,
      fromTurnOrdinal: z.number().int().positive(),
      fromOrdinal: z.number().int().positive(),
      conversations: z.array(NativeCut),
      contextClearPending: z.boolean(),
      promoted: z.array(Id),
      /** The tree's last delegation number then: kept, as a task that went may hold it (a replay cannot tell). */
      lastTaskNumber: z.number().int().nonnegative().nullable().default(null),
      rolledBackAt: Timestamp,
    }),
  ),
  /**
   * `thread.fork`: `thread` is created with a copy of `sourceThreadId`'s turns through `throughTurnOrdinal`, their
   * items and closed requests (ids made from the new thread's and the originals', ordinals kept), and the provider
   * conversations `conversations` names.
   */
  event(
    "thread.forked",
    z.object({
      thread: Thread,
      sourceThreadId: Id,
      throughTurnOrdinal: z.number().int().nonnegative(),
      conversations: z.array(NativeCut),
    }),
  ),
  /** `side.open`: the side chat `thread` (`origin: "side"`), branched at `anchor`. */
  event("thread.sideOpened", z.object({ thread: Thread, anchor: SideAnchor })),
  /**
   * `side.promote`: the side chat's turns, items and requests move to `threadId` (made by the `thread.forked` or
   * `thread.created` before it), after what it holds: positions and turn ordinals shift past its own. Their provider
   * conversation and handoff go (the side chat's temporary sessions), so the child's conversations have seen none of
   * them. The side chat itself goes with the `thread.deleted` after it.
   */
  event(
    "thread.sidePromoted",
    z.object({
      sideThreadId: Id,
      threadId: Id,
      /**
       * The owner's turn that was running when the side chat opened (`SideAnchor.runningTurnId`), copied into `threadId`
       * ahead of the side chat's turns with what the side chat saw of it: its messages at positions through
       * `throughOrdinal`, and the reply it had streamed by `openedAt` (`partial`, as a reply of its own). Copied as
       * interrupted, seen by no provider conversation.
       */
      running: z
        .object({
          turnId: Id,
          throughOrdinal: z.number().int().nonnegative(),
          openedAt: Timestamp,
          partial: z.string().max(4000).nullable().default(null),
        })
        .nullable()
        .default(null),
    }),
  ),
  event("thread.modelSet", z.object({ threadId: Id, model: ModelSelection, updatedAt: Timestamp })),
  event("thread.permissionModeSet", z.object({ threadId: Id, permissionMode: PermissionMode, updatedAt: Timestamp })),
  /** `guestModel`: the conversation that model speaks in as a guest; `null`: the thread's main one for the provider. */
  event(
    "thread.nativeBound",
    z.object({
      threadId: Id,
      provider: ProviderId,
      nativeThreadId: z.string(),
      guestModel: z.string().nullable().default(null),
    }),
  ),
  event("task.created", z.object({ task: Task })),
  /** The task as it now is (status, generation, summary). */
  event("task.changed", z.object({ task: Task })),
  event("settings.changed", SettingsChangedPayload),
  event("queue.added", z.object({ entry: QueueEntry })),
  /** `references` / `skills`: updated mentions after an edit (invalidated ones dropped). */
  event(
    "queue.edited",
    z.object({
      threadId: Id,
      entryId: Id,
      text: z.string(),
      references: MessageReferences.optional(),
      skills: MessageSkillMentions.optional(),
    }),
  ),
  event("queue.removed", z.object({ threadId: Id, entryId: Id })),
  event("queue.steerRequested", z.object({ threadId: Id, entryId: Id })),
  /** Front-of-queue entry entered async skill verification before starting a turn. */
  event(
    "queue.prepareRequested",
    z.object({
      threadId: Id,
      entryId: Id,
      prepareId: Id,
      targetProvider: ProviderId,
      workspaceId: Id,
      workspaceVersion: z.number().int().positive(),
    }),
  ),
  /** In-flight queue skill preparation was cancelled before creating a turn (edited, paused, superseded). */
  event("queue.prepareCancelled", z.object({ threadId: Id, entryId: Id })),
  /** Back to the front of the queue, no longer steering (a pause set meanwhile stays). */
  event("queue.steerFailed", z.object({ threadId: Id, entryId: Id, position: z.number().int() })),
  event("queue.paused", z.object({ threadId: Id, entryIds: z.array(Id), pausedAt: Timestamp, reason: PauseReason })),
  event(
    "queue.resumed",
    z.object({
      threadId: Id,
      entryIds: z.array(Id),
      /** Permission mode confirmed for protected entries resumed by this event (preserved across subsequent switches). */
      confirmedPermissionMode: PermissionMode.optional(),
    }),
  ),
  /**
   * A turn was committed with its user message. When the message came from the queue, the entry with the
   * message's id is gone.
   */
  event("turn.requested", z.object({ turn: Turn, message: Item })),
  event(
    "turn.started",
    z.object({
      threadId: Id,
      turnId: Id,
      nativeTurnId: z.string(),
      startedAt: Timestamp,
      /** The provider conversation it runs in (`null` in events from before handoffs were tracked). */
      conversation: z.string().nullable().default(null),
      appliedEffort: Effort.nullable().optional(),
      effortSource: EffortSource.optional(),
    }),
  ),
  /** This turn's package for the provider conversation `conversation`: pending, confirmed, or cleared (`null`). */
  event(
    "turn.handoffDelivered",
    z.object({ threadId: Id, turnId: Id, conversation: z.string(), handoff: TurnHandoff.nullable() }),
  ),
  /** This turn's step checklist snapshot changed (empty `steps` records an explicit clear with its timestamp). */
  event("turn.checklistUpdated", z.object({ threadId: Id, turnId: Id, checklist: TurnChecklist })),
  event("turn.interruptRequested", z.object({ threadId: Id, turnId: Id, requestedAt: Timestamp })),
  /** A queued message joined the running turn; its queue entry is gone. */
  event("turn.steered", z.object({ threadId: Id, turnId: Id, message: Item })),
  event(
    "turn.completed",
    z.object({
      threadId: Id,
      turnId: Id,
      status: z.enum(["completed", "interrupted", "failed"]),
      error: z.string().nullable(),
      usage: TokenUsage.nullable(),
      completedAt: Timestamp,
      /** `turn.markCompleted`'s; `null` when the provider gave none (and in events from before it was kept). */
      nativeAnchor: z.string().nullable().default(null),
    }),
  ),
  event("files.turnCaptured", TurnCapture),
  /** Read projection only. Neither paths nor internal capture evidence leave the Host. */
  event("files.ownershipChanged", z.object({ turnId: Id })),
  /** Creates or replaces the item with this id. */
  event("artifact.published", ArtifactPublication),
  event("annotation.recorded", z.object({ annotation: Annotation })),
  event("item.recorded", z.object({ item: Item, physicalKeys: ToolPhysicalKeys, fileVersions: ToolPhysicalKeys })),
  event("request.opened", z.object({ request: RuntimeRequestRecord })),
  event("request.answered", z.object({ threadId: Id, requestId: Id, answer: RuntimeAnswer, answeredAt: Timestamp })),
  event(
    "request.closed",
    z.object({ threadId: Id, requestId: Id, status: z.enum(["cancelled", "expired"]), closedAt: Timestamp }),
  ),
  event(
    "request.deliveryUpdated",
    z.object({
      threadId: Id,
      requestId: Id,
      status: z.enum(["delivered", "failed", "uncertain"]),
    }),
  ),
  /**
   * The thread changed `paths` (`files.recordTouches`); `conflicts`: the parallel edits this made or brought up to
   * date, for either conversation. One command may give several, each well within a frame.
   */
  event(
    "files.touched",
    z.object({
      threadId: Id,
      projectId: Id,
      turnId: Id.nullable(),
      source: FileTouchSource,
      paths: z.array(z.string()),
      identities: z.array(FileIdentity).optional(),
      touchedAt: Timestamp,
      conflicts: z.array(FileConflict),
    }),
  ),
  event(
    "files.conflictsNotified",
    z.object({
      threadId: Id,
      turnId: Id,
      conflicts: z.array(z.object({ otherThreadId: Id, path: z.string() })),
      notifiedAt: Timestamp,
    }),
  ),
  event("stash.created", z.object({ stash: ComposerStash })),
  event("stash.deleted", z.object({ stashId: Id, preserveResources: z.boolean().default(true) })),
] as const;

export const OrchestrationEvent = z.discriminatedUnion("type", eventSchemas);
export type OrchestrationEvent = z.infer<typeof OrchestrationEvent>;
export type OrchestrationEventType = OrchestrationEvent["type"];

/** An event this client does not know (newer Host). The enclosing batch still advances the cursor. */
export interface UnknownEvent {
  sequence: number;
  type: "unknown";
  rawType: string;
}

const EventHeader = z.object({ sequence: z.number().int().positive(), type: z.string() });

const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set(eventSchemas.map((schema) => schema.shape.type.value));

/**
 * Decodes one event for a subscriber: known types are validated, unknown types become `UnknownEvent`
 * (older clients keep working against newer Hosts). Returns `null` when the value is not an
 * event at all or a known type is malformed; the caller treats that as a protocol error.
 */
export function decodeOrchestrationEvent(raw: unknown): OrchestrationEvent | UnknownEvent | null {
  const header = EventHeader.safeParse(raw);
  if (!header.success) return null;
  if (!KNOWN_EVENT_TYPES.has(header.data.type)) {
    return { sequence: header.data.sequence, type: "unknown", rawType: header.data.type };
  }
  const known = OrchestrationEvent.safeParse(raw);
  return known.success ? known.data : null;
}

/** Full read model at `sequence`, sent when a subscriber is too far behind to replay events. */
export const OrchestrationSnapshot = z.object({
  sequence: z.number().int().nonnegative(),
  projects: z.array(Project),
  workspaces: z.array(Workspace),
  /** Sidebar groups, oldest first. */
  groups: z.array(ThreadGroup).default([]),
  threads: z.array(Thread),
  /** Pending and running turns of every thread (history is paged per thread: `thread.history`). */
  activeTurns: z.array(Turn),
  /** Every queued message, ordered by thread then position. */
  queue: z.array(QueueEntry),
  pendingRequests: z.array(RuntimeRequestRecord),
  /** Every task of a thread that still exists. */
  tasks: z.array(Task).default([]),
  /** Parallel edits still on show (`FILE_CONFLICT_SHOW_MS`) of conversations that exist. */
  fileConflicts: z.array(FileConflict).default([]),
  /** Shared composer stash entries, newest first. */
  composerStashes: z.array(ComposerStash).default([]),
  settings: Settings.default(DEFAULT_SETTINGS),
});
export type OrchestrationSnapshot = z.infer<typeof OrchestrationSnapshot>;

export const THREAD_HISTORY_MAX_ITEMS = 500;

/**
 * One page of a thread's history, paged back from the latest by ordinal over items and requests together (a long
 * turn spans several pages), oldest first within the page.
 */
export const ThreadHistory = z.object({
  /** Head sequence when read: apply this thread's events after it on top. */
  sequence: z.number().int().nonnegative(),
  threadId: Id,
  /** The turns the returned items belong to. */
  turns: z.array(Turn),
  items: z.array(Item),
  /** Requests in this page: they share the items' ordinal space, so a page holds both, in thread order. */
  requests: z.array(RuntimeRequestRecord),
  /** Older items or requests exist before this page. */
  hasMore: z.boolean(),
});
export type ThreadHistory = z.infer<typeof ThreadHistory>;

// The numbered forms above are internal to the Host or the client's own projection.
// On the wire, even acknowledgements and paged history must not disclose the log position.
export const SyncCursor = z.string().min(1).max(512);
export type SyncCursor = z.infer<typeof SyncCursor>;
export const ViewSnapshot = OrchestrationSnapshot.omit({ sequence: true, settings: true }).extend({
  settings: Settings.optional(),
});
export type ViewSnapshot = z.infer<typeof ViewSnapshot>;
export const ViewHistory = ThreadHistory.omit({ sequence: true });
export const DispatchResult = CommandAck.omit({ sequence: true });
