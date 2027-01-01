import {
  ASSET_BINDINGS_MAX,
  Annotation,
  ArtifactPublication,
  FailedAssetBinding,
  InlineAssetBinding,
  TurnDeliveries,
} from "./resources.ts";
import { z } from "zod";
import {
  Item,
  MessageReferences,
  SessionContext,
  MessageSkillMentions,
  PauseReason,
  QueueEntry,
  RuntimeRequestRecord,
  Turn,
  TurnChecklist,
  TurnHandoff,
} from "./conversation.ts";
import { TurnCapture, FILE_TOUCHES_MAX, FileConflict, FileTouchSource } from "./changes.ts";
import { EnvironmentId } from "./host.ts";
import { Id, Timestamp } from "./ids.ts";
import { Effort, EffortSource, ModelSelection, PermissionMode, ProviderId } from "./providers.ts";
import { RuntimeAnswer, TokenUsage } from "./runtime.ts";
import { DEFAULT_SETTINGS, Settings, SettingsChangedPayload } from "./settings.ts";
import { ComposerStash } from "./stash.ts";
import { Task } from "./tasks.ts";
import { text } from "./text.ts";

// Client-safe orchestration contracts: entities, wire constants, and lazy event/snapshot/history schemas.
// Host-only command schemas and eager unions live in `orchestration.ts` so the client bundle never builds them.

function lazy<T>(create: () => T): () => T {
  let cached: T | undefined;
  return () => {
    if (cached === undefined) cached = create();
    return cached;
  };
}

export const FileIdentity = z.object({ fileKey: z.string().length(64), physicalKey: z.string().length(64) });
export type FileIdentity = z.infer<typeof FileIdentity>;
// Captured by the Host when a file tool completes, before an outbox effect can observe a replaced alias.
export const ToolPhysicalKeys = z.array(FileIdentity.shape.physicalKey).max(FILE_TOUCHES_MAX).optional();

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

const buildSideAnchorSchema = () =>
  z.object({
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

/**
 * Where a side chat branched off its main conversation, as the Host found it when the side chat opened:
 * what a side chat whose provider fork is gone is handed again, and where "转为子会话" cuts the copy of the main
 * conversation it makes (nothing the main conversation said after this goes into it).
 */
export const getSideAnchorSchema = lazy(buildSideAnchorSchema);
export type SideAnchor = z.infer<ReturnType<typeof buildSideAnchorSchema>>;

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

/** sha256 (hex) of a set of ids, sorted: identifies the set at a fixed size (`threads.deletionPreview`). */
export const DeletionDigest = z.string().regex(/^[0-9a-f]{64}$/);

/** At most this many queued messages come back in one `queue.restore` (a larger undo sends several). */
export const QUEUE_RESTORE_MAX = 50;

const buildNativeCutSchema = () =>
  z.object({
    provider: ProviderId,
    guestModel: z.string().min(1).max(200).nullable(),
    from: text().min(1).max(200),
    to: text().min(1).max(200).nullable(),
    anchors: z
      .array(z.object({ turnId: Id, anchor: text().min(1).max(200).nullable() }))
      .max(100_000)
      .default([]),
  });

/**
 * What happens to one provider conversation of a thread when its history is cut (`thread.rollBack`) or copied
 * (`thread.fork`), decided by the Host before the command: the thread's main conversation for
 * `provider` (`guestModel` null) or a guest's. `from` is the conversation as bound before; `to` the one the thread
 * takes instead, a copy of `from` cut after the last turn kept (the provider's own fork, which leaves `from` as it
 * was), or `null`: none, the next turn starts a new conversation and is handed the records it has not seen.
 * `anchors`: the copy's ids of the kept turns' last entries, by Suco turn id.
 */
export const getNativeCutSchema = lazy(buildNativeCutSchema);
export type NativeCut = z.infer<ReturnType<typeof buildNativeCutSchema>>;
/** At most this many provider conversations change in one cut (a thread's main ones and its guests'). */
export const NATIVE_CUTS_MAX = 64;

const buildCommandAckSchema = () =>
  z.object({
    /** Sequence of the last event the command produced; `null` when it produced none (already in that state). */
    sequence: z.number().int().positive().nullable(),
    /** `true` when this commandId had already been committed and the stored result is returned. */
    duplicate: z.boolean(),
  });

/** Result of an accepted command: the intent is committed (side effects may still be running). */
export const getCommandAckSchema = lazy(buildCommandAckSchema);
export type CommandAck = z.infer<ReturnType<typeof buildCommandAckSchema>>;

const buildDispatchResultSchema = () => getCommandAckSchema().omit({ sequence: true });

export const getDispatchResultSchema = lazy(buildDispatchResultSchema);
export type DispatchResult = z.infer<ReturnType<typeof buildDispatchResultSchema>>;

// ---------- events (lazy per event type so startup builds zero event schemas) ----------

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

export const eventSchemaFactories = {
  "workspace.created": () => event("workspace.created", z.object({ workspace: Workspace })),
  "workspace.updated": () => event("workspace.updated", z.object({ workspace: Workspace })),
  "workspace.removed": () => event("workspace.removed", z.object({ workspaceId: Id })),
  "project.created": () => event("project.created", z.object({ project: Project })),
  "project.renamed": () =>
    event("project.renamed", z.object({ projectId: Id, name: z.string(), updatedAt: Timestamp })),
  "project.deleted": () => event("project.deleted", z.object({ projectId: Id })),
  "thread.created": () => event("thread.created", z.object({ thread: Thread })),
  "group.created": () => event("group.created", z.object({ group: ThreadGroup })),
  "group.renamed": () => event("group.renamed", z.object({ groupId: Id, name: z.string(), updatedAt: Timestamp })),
  /** Every conversation in it (archived ones too) leaves it (`groupId` null); none is deleted. */
  "group.deleted": () => event("group.deleted", z.object({ groupId: Id })),
  /** Only `groupId` changes: not `updatedAt` either, which idle archiving goes by. */
  "thread.groupChanged": () => event("thread.groupChanged", z.object({ threadId: Id, groupId: Id.nullable() })),
  "thread.renamed": () => event("thread.renamed", z.object({ threadId: Id, title: z.string(), updatedAt: Timestamp })),
  "turn.undone": () => event("turn.undone", z.object({ threadId: Id, turnId: Id, undoneAt: Timestamp })),
  /** `/clear`: the thread's provider conversations (main and guest) are forgotten; the next turn starts fresh. */
  "thread.contextCleared": () => event("thread.contextCleared", z.object({ threadId: Id, clearedAt: Timestamp })),
  "thread.pinSet": () =>
    event("thread.pinSet", z.object({ threadId: Id, pinnedAt: Timestamp.nullable(), updatedAt: Timestamp })),
  /** Only `promotedAt` changes: not `updatedAt` either, which idle archiving goes by. */
  "thread.promotedSet": () => event("thread.promotedSet", z.object({ threadId: Id, promotedAt: Timestamp.nullable() })),
  "thread.archived": () =>
    event(
      "thread.archived",
      z.object({ threadId: Id, archivedAt: Timestamp, archivedWith: Id.nullable().default(null) }),
    ),
  "thread.unarchived": () => event("thread.unarchived", z.object({ threadId: Id, updatedAt: Timestamp })),
  /** Also removes the thread's turns, items, queue entries and requests. */
  "thread.deleted": () => event("thread.deleted", z.object({ threadId: Id })),
  /**
   * `thread.rollBack`: the turns from `fromTurnOrdinal` on go, with their items and requests, and the requests and
   * delegation blocks from thread position `fromOrdinal` on. `contextClearPending`: the thread's state after it (a
   * `/clear` whose first turn went is pending again). `promoted`: children of delegations that went, now listed in
   * the sidebar. Positions and turn ordinals that went are never used again (`threads.ordinal_floor`), so a reference
   * to a record that went finds nothing.
   */
  "thread.rolledBack": () =>
    event(
      "thread.rolledBack",
      z.object({
        threadId: Id,
        fromTurnOrdinal: z.number().int().positive(),
        fromOrdinal: z.number().int().positive(),
        conversations: z.array(getNativeCutSchema()),
        contextClearPending: z.boolean(),
        promoted: z.array(Id),
        /** The tree's last delegation number then: kept, as a task that went may hold it (a replay cannot tell). */
        lastTaskNumber: z.number().int().nonnegative().nullable().default(null),
        /** Paused queue entry ids whose `uiAction` pointed to an assistant item removed by this rollback. */
        clearedQueueUiActionIds: z.array(Id).optional(),
        rolledBackAt: Timestamp,
      }),
    ),
  /**
   * `thread.fork`: `thread` is created with a copy of `sourceThreadId`'s turns through `throughTurnOrdinal`, their
   * items and closed requests (ids made from the new thread's and the originals', ordinals kept), and the provider
   * conversations `conversations` names.
   */
  "thread.forked": () =>
    event(
      "thread.forked",
      z.object({
        thread: Thread,
        sourceThreadId: Id,
        throughTurnOrdinal: z.number().int().nonnegative(),
        conversations: z.array(getNativeCutSchema()),
      }),
    ),
  /** `side.open`: the side chat `thread` (`origin: "side"`), branched at `anchor`. */
  "thread.sideOpened": () => event("thread.sideOpened", z.object({ thread: Thread, anchor: getSideAnchorSchema() })),
  /**
   * `side.promote`: the side chat's turns, items and requests move to `threadId` (made by the `thread.forked` or
   * `thread.created` before it), after what it holds: positions and turn ordinals shift past its own. Their provider
   * conversation and handoff go (the side chat's temporary sessions), so the child's conversations have seen none of
   * them. The side chat itself goes with the `thread.deleted` after it.
   */
  "thread.sidePromoted": () =>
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
  "thread.modelSet": () =>
    event("thread.modelSet", z.object({ threadId: Id, model: ModelSelection, updatedAt: Timestamp })),
  "thread.permissionModeSet": () =>
    event("thread.permissionModeSet", z.object({ threadId: Id, permissionMode: PermissionMode, updatedAt: Timestamp })),
  /** `guestModel`: the conversation that model speaks in as a guest; `null`: the thread's main one for the provider. */
  "thread.nativeBound": () =>
    event(
      "thread.nativeBound",
      z.object({
        threadId: Id,
        provider: ProviderId,
        nativeThreadId: z.string(),
        guestModel: z.string().nullable().default(null),
      }),
    ),
  "task.created": () => event("task.created", z.object({ task: Task })),
  /** The task as it now is (status, generation, summary). */
  "task.changed": () => event("task.changed", z.object({ task: Task })),
  "settings.changed": () => event("settings.changed", SettingsChangedPayload),
  "queue.added": () => event("queue.added", z.object({ entry: QueueEntry })),
  /** `references` / `skills` / inline asset bindings: updated after an edit (invalidated ones dropped; `[]`/`false` clears prior values). */
  "queue.edited": () =>
    event(
      "queue.edited",
      z.object({
        threadId: Id,
        entryId: Id,
        text: z.string(),
        references: MessageReferences.optional(),
        session: SessionContext.optional(),
        skills: MessageSkillMentions.optional(),
        inlineAssets: z.array(InlineAssetBinding).max(ASSET_BINDINGS_MAX).optional(),
        failedAssets: z.array(FailedAssetBinding).max(ASSET_BINDINGS_MAX).optional(),
        assetBindingTruncated: z.boolean().optional(),
      }),
    ),
  "queue.removed": () =>
    event(
      "queue.removed",
      z.object({
        threadId: Id,
        entryId: Id,
        /** Set when the Host removed a targeted message-question reply after definite provider/pre-delivery refusal. */
        reason: z.enum(["steer_rejected"]).optional(),
      }),
    ),
  "queue.steerRequested": () => event("queue.steerRequested", z.object({ threadId: Id, entryId: Id })),
  /** Front-of-queue entry entered async skill verification before starting a turn. */
  "queue.prepareRequested": () =>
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
  "queue.prepareCancelled": () => event("queue.prepareCancelled", z.object({ threadId: Id, entryId: Id })),
  /** Back to the front of the queue, no longer steering (a pause set meanwhile stays). */
  "queue.steerFailed": () =>
    event("queue.steerFailed", z.object({ threadId: Id, entryId: Id, position: z.number().int() })),
  "queue.paused": () =>
    event("queue.paused", z.object({ threadId: Id, entryIds: z.array(Id), pausedAt: Timestamp, reason: PauseReason })),
  "queue.resumed": () =>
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
  "turn.requested": () => event("turn.requested", z.object({ turn: Turn, message: Item })),
  "turn.started": () =>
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
  "turn.handoffDelivered": () =>
    event(
      "turn.handoffDelivered",
      z.object({ threadId: Id, turnId: Id, conversation: z.string(), handoff: TurnHandoff.nullable() }),
    ),
  /** This turn's step checklist snapshot changed (empty `steps` records an explicit clear with its timestamp). */
  "turn.checklistUpdated": () =>
    event("turn.checklistUpdated", z.object({ threadId: Id, turnId: Id, checklist: TurnChecklist })),
  "turn.interruptRequested": () =>
    event("turn.interruptRequested", z.object({ threadId: Id, turnId: Id, requestedAt: Timestamp })),
  /** A queued message joined the running turn; its queue entry is gone. */
  "turn.steered": () => event("turn.steered", z.object({ threadId: Id, turnId: Id, message: Item })),
  "turn.completed": () =>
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
        /** Optional transient wire-only authoritative turn deliverable summary attached by Host WS push. */
        turnDeliveries: TurnDeliveries.optional(),
      }),
    ),
  "files.turnCaptured": () => event("files.turnCaptured", TurnCapture),
  /** Read projection only. Neither paths nor internal capture evidence leave the Host. */
  "files.ownershipChanged": () =>
    event(
      "files.ownershipChanged",
      z.object({
        turnId: Id,
        workspaceId: Id.optional(),
        checkoutId: Id.nullable().optional(),
      }),
    ),
  /** Creates or replaces the item with this id. */
  "artifact.published": () => event("artifact.published", ArtifactPublication),
  "annotation.recorded": () => event("annotation.recorded", z.object({ annotation: Annotation })),
  "item.recorded": () =>
    event(
      "item.recorded",
      z.object({
        item: Item,
        physicalKeys: ToolPhysicalKeys,
        fileVersions: ToolPhysicalKeys,
        /** Optional transient wire-only authoritative turn deliverable summary attached by Host WS push. */
        turnDeliveries: TurnDeliveries.optional(),
      }),
    ),
  "request.opened": () => event("request.opened", z.object({ request: RuntimeRequestRecord })),
  "request.answered": () =>
    event("request.answered", z.object({ threadId: Id, requestId: Id, answer: RuntimeAnswer, answeredAt: Timestamp })),
  "request.closed": () =>
    event(
      "request.closed",
      z.object({ threadId: Id, requestId: Id, status: z.enum(["cancelled", "expired"]), closedAt: Timestamp }),
    ),
  "request.deliveryUpdated": () =>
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
  "files.touched": () =>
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
  "files.conflictsNotified": () =>
    event(
      "files.conflictsNotified",
      z.object({
        threadId: Id,
        turnId: Id,
        conflicts: z.array(z.object({ otherThreadId: Id, path: z.string() })),
        notifiedAt: Timestamp,
      }),
    ),
  "stash.created": () => event("stash.created", z.object({ stash: ComposerStash })),
  "stash.deleted": () =>
    event("stash.deleted", z.object({ stashId: Id, preserveResources: z.boolean().default(true) })),
} as const;

type EventSchemaFactories = typeof eventSchemaFactories;
type InferFactory<F> = F extends () => infer S ? (S extends z.ZodType ? z.infer<S> : never) : never;

export type OrchestrationEventType = keyof EventSchemaFactories;
export type OrchestrationEvent = InferFactory<EventSchemaFactories[OrchestrationEventType]>;

const eventSchemaCache = new Map<OrchestrationEventType, z.ZodType>();

export function getOrchestrationEventSchema<T extends OrchestrationEventType>(
  type: T,
): ReturnType<EventSchemaFactories[T]> {
  let cached = eventSchemaCache.get(type);
  if (!cached) {
    cached = eventSchemaFactories[type]();
    eventSchemaCache.set(type, cached);
  }
  return cached as ReturnType<EventSchemaFactories[T]>;
}

/** An event this client does not know (newer Host). The enclosing batch still advances the cursor. */
export interface UnknownEvent {
  sequence: number;
  type: "unknown";
  rawType: string;
}

const getEventHeaderSchema = lazy(() => z.object({ sequence: z.number().int().positive(), type: z.string() }));

/**
 * Decodes one event for a subscriber: known types are validated lazily per event type, unknown types become
 * `UnknownEvent` (older clients keep working against newer Hosts). Returns `null` when the value is not an
 * event at all or a known type is malformed; the caller treats that as a protocol error.
 */
export function decodeOrchestrationEvent(raw: unknown): OrchestrationEvent | UnknownEvent | null {
  const header = getEventHeaderSchema().safeParse(raw);
  if (!header.success) return null;
  if (!Object.hasOwn(eventSchemaFactories, header.data.type)) {
    return { sequence: header.data.sequence, type: "unknown", rawType: header.data.type };
  }
  const known = getOrchestrationEventSchema(header.data.type as OrchestrationEventType).safeParse(raw);
  return known.success ? (known.data as OrchestrationEvent) : null;
}

const snapshotBaseFields = () => ({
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
});

const buildOrchestrationSnapshotSchema = () =>
  z.object({
    sequence: z.number().int().nonnegative(),
    ...snapshotBaseFields(),
    settings: Settings.default(DEFAULT_SETTINGS),
  });

/** Full read model at `sequence`, sent when a subscriber is too far behind to replay events. */
export const getOrchestrationSnapshotSchema = lazy(buildOrchestrationSnapshotSchema);
export type OrchestrationSnapshot = z.infer<ReturnType<typeof buildOrchestrationSnapshotSchema>>;

export const THREAD_HISTORY_MAX_ITEMS = 500;

const historyBaseFields = () => ({
  threadId: Id,
  /** The turns the returned items belong to. */
  turns: z.array(Turn),
  items: z.array(Item),
  /** Requests in this page: they share the items' ordinal space, so a page holds both, in thread order. */
  requests: z.array(RuntimeRequestRecord),
  /** Older items or requests exist before this page. */
  hasMore: z.boolean(),
  /** Newer items or requests exist after this page (always present for `aroundOrdinal` / `afterOrdinal` queries). */
  hasNewer: z.boolean().optional(),
});

const buildThreadHistorySchema = () =>
  z.object({
    /** Head sequence when read: apply this thread's events after it on top. */
    sequence: z.number().int().nonnegative(),
    ...historyBaseFields(),
  });

/**
 * One page of a thread's history, paged back from the latest by ordinal over items and requests together (a long
 * turn spans several pages), oldest first within the page.
 */
export const getThreadHistorySchema = lazy(buildThreadHistorySchema);
export type ThreadHistory = z.infer<ReturnType<typeof buildThreadHistorySchema>>;

// The numbered forms above are internal to the Host or the client's own projection.
// On the wire, even acknowledgements and paged history must not disclose the log position.
export const SyncCursor = z.string().min(1).max(512);
export type SyncCursor = z.infer<typeof SyncCursor>;

const buildViewSnapshotSchema = () =>
  z.object({
    ...snapshotBaseFields(),
    settings: Settings.optional(),
  });

export const getViewSnapshotSchema = lazy(buildViewSnapshotSchema);
export type ViewSnapshot = z.infer<ReturnType<typeof buildViewSnapshotSchema>>;

const buildViewHistorySchema = () => z.object(historyBaseFields());

export const getViewHistorySchema = lazy(buildViewHistorySchema);
export type ViewHistory = z.infer<ReturnType<typeof buildViewHistorySchema>>;
