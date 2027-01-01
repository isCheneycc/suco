import {
  Annotation,
  ArtifactPublication,
  ArtifactRef,
  DelegationInputs,
  MESSAGE_MAX_ATTACHMENTS,
  PublicationIntent,
} from "./resources.ts";
import { z } from "zod";
import { UiSubmittedActionRef } from "./contentBlocks.ts";
import {
  CHECKLIST_EXPLANATION_MAX_LENGTH,
  CHECKLIST_STEPS_MAX,
  ChecklistStep,
  MESSAGE_QUESTIONS_MAX,
  MessageBody,
  MessageQuestionAnswerItem,
  MessageReferences,
  MessageResources,
  MessageSkillMentions,
  PauseReason,
  ProviderItemContent,
  TurnHandoff,
} from "./conversation.ts";
import { TurnCapture, FILE_TOUCHES_MAX, FileTouchSource, RelativeFilePath } from "./changes.ts";
import { RequestTarget, RuntimeInstanceId } from "./runtime.ts";
import { EnvironmentId } from "./host.ts";
import { ClientCommandId, Id, Timestamp } from "./ids.ts";
import { Effort, EffortSource, ModelSelection, PermissionMode, ProviderId } from "./providers.ts";
import { RuntimeAnswer, RuntimeRequest, TokenUsage } from "./runtime.ts";
import { SettingsPatch, UiLocale } from "./settings.ts";
import { ComposerStash, StashDoc, StashSource } from "./stash.ts";
import {
  PARENT_REPORT_SUMMARY_MAX_LENGTH,
  SCOPE_PATHS_MAX,
  TASK_MAX_LENGTH,
  TaskContextMode,
  WorkspaceMode,
  WriteScope,
} from "./tasks.ts";
import { isWellFormedText, text } from "./text.ts";
import {
  ChildContextMode,
  DeletionDigest,
  eventSchemaFactories,
  FileIdentity,
  getCommandAckSchema,
  getDispatchResultSchema,
  getNativeCutSchema,
  getOrchestrationEventSchema,
  getOrchestrationSnapshotSchema,
  getSideAnchorSchema,
  getThreadHistorySchema,
  getViewHistorySchema,
  getViewSnapshotSchema,
  GROUP_NAME_MAX_LENGTH,
  NATIVE_CUTS_MAX,
  PROJECT_NAME_MAX_LENGTH,
  PROJECT_PATH_MAX_LENGTH,
  QUEUE_RESTORE_MAX,
  THREAD_TITLE_MAX_LENGTH,
  ToolPhysicalKeys,
  Workspace,
  type OrchestrationEvent as CoreOrchestrationEvent,
  type OrchestrationEventType,
} from "./orchestrationCore.ts";

// Host orchestration contract: commands, eager schema constants, and full discriminated unions.
// Client code imports `@suco/protocol/client` (`orchestrationCore.ts`) so none of the command schemas
// are bundled or instantiated in QuickJS.

export {
  ChildContextMode,
  decodeOrchestrationEvent,
  DeletionDigest,
  eventSchemaFactories,
  FileIdentity,
  getCommandAckSchema,
  getDispatchResultSchema,
  getNativeCutSchema,
  getOrchestrationEventSchema,
  getOrchestrationSnapshotSchema,
  getSideAnchorSchema,
  getThreadHistorySchema,
  getViewHistorySchema,
  getViewSnapshotSchema,
  GROUP_NAME_MAX_LENGTH,
  NATIVE_CUTS_MAX,
  Project,
  PROJECT_NAME_MAX_LENGTH,
  PROJECT_PATH_MAX_LENGTH,
  QUEUE_RESTORE_MAX,
  SyncCursor,
  Thread,
  THREAD_HISTORY_MAX_ITEMS,
  THREAD_TITLE_MAX_LENGTH,
  ThreadGroup,
  ThreadOrigin,
  Workspace,
  type OrchestrationEventType,
  type UnknownEvent,
} from "./orchestrationCore.ts";

export const SideAnchor = getSideAnchorSchema();
export type SideAnchor = z.infer<typeof SideAnchor>;

export const NativeCut = getNativeCutSchema();
export type NativeCut = z.infer<typeof NativeCut>;

export const CommandAck = getCommandAckSchema();
export type CommandAck = z.infer<typeof CommandAck>;

export const DispatchResult = getDispatchResultSchema();
export type DispatchResult = z.infer<typeof DispatchResult>;

export const OrchestrationSnapshot = getOrchestrationSnapshotSchema();
export type OrchestrationSnapshot = z.infer<typeof OrchestrationSnapshot>;

export const ViewSnapshot = getViewSnapshotSchema();
export type ViewSnapshot = z.infer<typeof ViewSnapshot>;

export const ThreadHistory = getThreadHistorySchema();
export type ThreadHistory = z.infer<typeof ThreadHistory>;

export const ViewHistory = getViewHistorySchema();
export type ViewHistory = z.infer<typeof ViewHistory>;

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

/** A queued message the user withdrew or cleared, as it was in the queue (`queue.restore`). */
export const QueueRestoreEntry = z.object({
  messageId: Id,
  text: MessageBody,
  resources: MessageResources,
  references: MessageReferences,
  sessionIds: MessageReferences.optional(),
  skills: MessageSkillMentions.optional(),
  position: z.number().int(),
  /** Why it was held, when it was. */
  pauseReason: PauseReason.nullable(),
  /** The model it was sent to for one turn (`thread.sendMessage` `modelOverride`), when it was. */
  modelOverride: ModelSelection.nullable().optional(),
  /** Permission mode constraint carried when originally queued (R1-4). */
  expectedPermissionMode: PermissionMode.nullable().optional(),
  /** Generative UI card action that originated this queued message, when applicable. */
  uiAction: UiSubmittedActionRef.optional(),
});
export type QueueRestoreEntry = z.infer<typeof QueueRestoreEntry>;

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
  /** Applied to the open provider session right away when it supports that, else from the next turn. */
  z.object({ type: z.literal("thread.setPermissionMode"), threadId: Id, permissionMode: PermissionMode }),
  /**
   * Starts a turn when the thread is idle, otherwise queues the message behind the running turn.
   * `messageId` becomes the queue entry's and then the user message item's id.
   */
  /** Resubmit the latest user turn refused before Codex acquired its writer lock. */
  z.strictObject({
    type: z.literal("thread.retryCodex"),
    threadId: Id,
    turnId: Id,
    mode: z.enum(["resume", "fresh"]),
    expectedPermissionMode: PermissionMode,
  }),
  z.strictObject({
    type: z.literal("thread.sendMessage"),
    threadId: Id,
    messageId: Id,
    /** May be empty when there are resources. */
    text: MessageBody,
    /** Saved on the Host first (`resources.upload` / `resources.import`); the Host checks they are its own. */
    resources: MessageResources.optional(),
    /** Conversations linked by pasting a copied session ID: the agent may read them. */
    references: MessageReferences.optional(),
    sessionIds: MessageReferences.optional(),
    /** Explicitly selected skill mentions in `text` (UTF-16 offsets). */
    skills: MessageSkillMentions.optional(),
    /**
     * Steer: while a turn runs, the message goes into it as `queue.sendNow` would take it; idle, it starts
     * a turn as any message. Slash commands still wait for the turn to end.
     */
    steer: z.boolean().optional(),
    /**
     * Pins this message's selection through queueing. A different speaker gets its own provider
     * conversation. A one-turn effort on the current speaker reuses the main conversation.
     */
    modelOverride: ModelSelection.optional(),
    /**
     * Optional atomic precondition: when set, the Host rejects with `permission_mode_changed` unless the
     * thread's current `permissionMode` matches.
     */
    expectedPermissionMode: PermissionMode.optional(),
    /** Optional Generative UI card action reference; requires visible non-empty text and is deduplicated per thread. */
    uiAction: UiSubmittedActionRef.optional(),
  }),
  /**
   * Replies to one or more structured questions attached to an active assistant message (`sourceItemId`).
   * Strictly steered into the originating live native turn; never queued as a normal follow-up or new turn.
   */
  z.strictObject({
    type: z.literal("thread.replyMessageQuestion"),
    threadId: Id,
    sourceItemId: Id,
    messageId: Id,
    expectedPermissionMode: PermissionMode,
    answers: z
      .array(MessageQuestionAnswerItem)
      .min(1)
      .max(MESSAGE_QUESTIONS_MAX)
      .superRefine((answers, ctx) => {
        const seen = new Set<number>();
        for (let i = 0; i < answers.length; i++) {
          const idx = answers[i]!.questionIndex;
          if (seen.has(idx)) {
            ctx.addIssue({
              code: "custom",
              path: [i, "questionIndex"],
              message: `duplicate questionIndex ${idx}`,
            });
          }
          seen.add(idx);
        }
      }),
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
    releaseMessageId: Id.optional(),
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
  z.strictObject({
    type: z.literal("thread.deliver"),
    threadId: Id,
    turnId: Id,
    targetId: Id,
    messageId: Id,
    replyTo: Id.optional(),
    text: MessageBody,
    hold: z.boolean(),
    /** Explicit sender-owned artifact revisions attached via `thread_send({ attachments })`. */
    attachments: z.array(ArtifactRef).max(MESSAGE_MAX_ATTACHMENTS).optional(),
  }),
  z.object({
    type: z.literal("worktree.commit"),
    action: z.enum(["create", "retain", "deliver", "remove"]),
    workspace: Workspace,
    remove: z.boolean(),
  }),
  z.object({
    type: z.literal("artifact.publish"),
    publication: ArtifactPublication,
    /** Whether publishing also emits a first-class `artifact_delivery` item in the same transaction (decider defaults to `"store_only"`). */
    intent: PublicationIntent.optional(),
    /** Deterministic item ID for the `artifact_delivery` item emitted when `intent === "deliver"`. */
    deliveryItemId: Id.optional(),
  }),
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
   * The thread's agent delegated (Suco MCP `delegate_task`). The Host decides whether to request approval.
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
    /** Omission inherits at the time the command is decided, including after an async checkout. */
    permissionMode: PermissionMode.optional(),
    inputResources: DelegationInputs.optional(),
    /** Structured read-only session links explicitly passed from requester (`P4b`). */
    referencedThreads: MessageReferences.optional(),
    projectId: Id.nullable(),
    /** Normalized by the tool (`delegation/writeScope.ts`). */
    writeScope: WriteScope.nullable().optional(),
    /** Old producers supplied this hint. Only the decider computes authorization. */
    needsApproval: z.boolean().optional(),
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
    inputResources: DelegationInputs.optional(),
    /** Structured read-only session links explicitly passed from requester (`P4b`). */
    referencedThreads: MessageReferences.optional(),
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
    /** The provider's id of the last entry the turn left in its conversation, to cut it there. */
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
  /**
   * Provider account or runtime source changed: pauses unpaused, non-steering queued messages targeting
   * `provider` (including guest overrides and delegated follow-ups) with `provider_changed` until explicitly resumed.
   */
  z.strictObject({ type: z.literal("queue.pauseForProviderChange"), provider: ProviderId }),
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
  /** A delegated task generation exceeded `TASK_DELIVERABLES_MAX` distinct deliverable artifacts. */
  "deliverables_limit_exceeded",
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
  "session_unavailable",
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
  /** The target cannot execute this request within the grant. */
  "permission_mode_unsupported",
  /** Persisted Host settings row is unreadable or structurally invalid; refusing silent overwrite. */
  "settings_corrupt",
  /** Persisted Host settings row uses a newer `schemaVersion` than this Host supports; refusing silent overwrite. */
  "settings_unsupported_version",
  /** Generative UI card action `(sourceItemId, source, blockIndex, actionId)` was already submitted or queued in this thread. */
  "ui_action_already_submitted",
  /** Generative UI card action references a missing, non-assistant, or cross-thread source item. */
  "ui_action_invalid",
  /** Message-question reply references a missing, cross-thread, non-assistant, or questionless source item. */
  "question_not_found",
  /** Source message-question turn or native turn is no longer active or deliverable. */
  "question_expired",
  /** One or more targeted question indices on `sourceItemId` were already confirmed answered. */
  "question_already_answered",
  /** One or more targeted question indices on `sourceItemId` already have a reply in flight. */
  "question_in_flight",
  /** One or more targeted question indices on `sourceItemId` have an uncertain reply awaiting user dismissal. */
  "question_reply_uncertain",
]);
export type CommandRejectionCode = z.infer<typeof CommandRejectionCode>;

type EventSchemaTuple = [
  ReturnType<(typeof eventSchemaFactories)[OrchestrationEventType]>,
  ...ReturnType<(typeof eventSchemaFactories)[OrchestrationEventType]>[],
];
const allEventSchemas = (Object.keys(eventSchemaFactories) as OrchestrationEventType[]).map((type) =>
  getOrchestrationEventSchema(type),
) as EventSchemaTuple;

/** Eager Host union built directly from `eventSchemaFactories` (single source of truth). */
export const OrchestrationEvent = z.discriminatedUnion("type", allEventSchemas);
export type OrchestrationEvent = CoreOrchestrationEvent;
