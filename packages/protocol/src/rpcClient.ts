import { ResolvedAssetItem } from "./assets.ts";
import { z } from "zod";
import { EnvironmentId, HostCapabilities, HostIdentity, StorageAutoVacuum } from "./host.ts";
import { DeviceSession } from "./auth.ts";
import { Id, Timestamp } from "./ids.ts";
import { LiveDelta, LiveItem, LiveSession, McpLoginResult, McpLoginStart, ThreadGoal } from "./live.ts";
import {
  DeletionDigest,
  getDispatchResultSchema,
  getViewHistorySchema,
  getViewSnapshotSchema,
  SyncCursor,
  Workspace,
} from "./orchestrationCore.ts";
import { TaskChanges, ChangedFile, GitChanges, GitFileDiff } from "./changes.ts";
import {
  ResourcePath,
  LocalResourceResolution,
  Annotation,
  LocatedAnnotation,
  PreviewGrant,
  PreviewBridgeResponse,
  Artifact,
  ArtifactRef,
  ArtifactRevision,
  UserInputRef,
} from "./resources.ts";
import {
  McpServer,
  NativeCommand,
  ProviderId,
  ProviderSnapshot,
  ResetOutcome,
  StructuredTextParams,
  WorkspaceTrustState,
  WorkspaceTrustStatus,
} from "./providers.ts";
import { UiLocale } from "./settings.ts";
import { utf8ByteLength } from "./runtime.ts";
import { text } from "./text.ts";

// Client-safe RPC wire constants, result decoders, and HostMessage decoders.
// Every result schema and HostMessage variant is constructed lazily on first use (and reused by `rpc.ts`
// as the single source of truth) so the NSH client never builds 50+ cold RPC schemas at startup.

function lazy<T>(create: () => T): () => T {
  let cached: T | undefined;
  return () => {
    if (cached === undefined) cached = create();
    return cached;
  };
}

/** Supported locales for Host-generated exports (defaults to `"zh-CN"` when omitted). */
export const ExportLocale = UiLocale;
export type ExportLocale = UiLocale;

// WebSocket messages. One connection per client carries every request and subscription;
// each frame the Host sends must stay below 8 MiB or NSH drops the whole connection.

export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** Client → Host frames above this are refused by the Host's WebSocket server. */
export const MAX_CLIENT_FRAME_BYTES = 1024 * 1024;
/** Preserve the original diagram source budget in UTF-16 units. Host also checks encoded output bytes. */
export const MERMAID_MAX_SOURCE_LENGTH = 16_384;
export const MERMAID_MAX_SVG_BYTES = 512 * 1024;
export const FILE_PREVIEW_BYTES = 512 * 1024;
export const FILE_SEARCH_MAX_RESULTS = 200;
/** The most of a task's diff one response carries, well under the frame limit. */
export const TASK_CHANGES_MAX_BYTES = 2 * 1024 * 1024;
/** Files an undo preview lists; `total` says how many there are. */
export const UNDO_PREVIEW_MAX_FILES = 1000;

/** `threads.search` (⌘K): the longest query, and how many hits one response carries at most and by default. */
export const THREAD_SEARCH_QUERY_MAX = 200;
export const THREAD_SEARCH_MAX_RESULTS = 50;
export const THREAD_SEARCH_DEFAULT_RESULTS = 20;
/** `thread.search` (in-thread ⌘F): how many hits one response carries at most and by default. */
export const IN_THREAD_SEARCH_MAX_RESULTS = 200;
export const IN_THREAD_SEARCH_DEFAULT_RESULTS = 50;
/** The most of a message a hit shows around its match, an ellipsis at a cut end included. */
export const THREAD_SEARCH_SNIPPET_MAX = 200;

/** WebSocket close codes the Host uses (4000–4999 is the application range). */
export const CloseCode = {
  protocolMismatch: 4001,
  sessionExpired: 4003,
  environmentMismatch: 4004,
  sessionRevoked: 4005,
  frameTooLarge: 4009,
  shuttingDown: 4010,
  /** Replaying a stream failed on the Host; reconnecting starts over. */
  streamFailed: 4011,
} as const;

// ---------- lazy auxiliary result schemas ----------

const buildRuleFileSchema = () =>
  z.object({
    path: z.string(),
    scope: z.enum(["project", "user"]),
    /** The providers that read it. */
    providers: z.array(ProviderId),
  });
/** An instruction file a provider reads for the thread: project and user `AGENTS.md` / `GEMINI.md`. */
export const getRuleFileSchema = lazy(buildRuleFileSchema);
export type RuleFile = z.infer<ReturnType<typeof buildRuleFileSchema>>;

const buildGitStatusSchema = () =>
  z.object({
    /** The repository's top folder. */
    top: z.string(),
    /** `null`: detached HEAD (see `head`). */
    branch: z.string().nullable(),
    /** Short commit id; `null` before the first commit. */
    head: z.string().nullable(),
    /** Lines added and removed against HEAD in tracked files (untracked files count in `files` only). */
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    /** Files with uncommitted changes, untracked ones included. */
    files: z.number().int().nonnegative(),
  });
/** A repository's state as the overview shows it. */
export const getGitStatusSchema = lazy(buildGitStatusSchema);
export type GitStatus = z.infer<ReturnType<typeof buildGitStatusSchema>>;

const buildWorktreeBlockSchema = () =>
  z.enum([
    "not_managed_worktree",
    "workspace_in_use",
    "restore_frozen",
    "dirty_worktree",
    "delivery_conflict",
    "unmerged_commits",
    "worktree_retained",
    "ignored_files",
    "worktree_failed",
  ]);
export const getWorktreeBlockSchema = lazy(buildWorktreeBlockSchema);
export type WorktreeBlock = z.infer<ReturnType<typeof buildWorktreeBlockSchema>>;

const buildWorktreeStatusSchema = () =>
  z.object({
    workspace: Workspace,
    branch: z.string(),
    baseRef: z.string(),
    aheadCount: z.number().int().nonnegative(),
    dirty: z.boolean(),
    untrackedCount: z.number().int().nonnegative(),
    boundThreadIds: z.array(Id),
    activeTurnCount: z.number().int().nonnegative(),
    frozenRestore: z.boolean(),
    removable: z.boolean(),
    blockedReasons: z.array(getWorktreeBlockSchema()),
    /** Inspection failed. With changedCount, Git counts are verified but active writer overlap is unknown.
     * Otherwise ignore the legacy status counters. */
    error: z.string().optional(),
    /** Non-ignored Git status entries (tracked and untracked). Absent on older Hosts. */
    changedCount: z.number().int().nonnegative().optional(),
  });
export const getWorktreeStatusSchema = lazy(buildWorktreeStatusSchema);
export type WorktreeStatus = z.infer<ReturnType<typeof buildWorktreeStatusSchema>>;

const buildFileEntrySchema = () =>
  z.object({
    name: z.string().min(1).max(255),
    path: ResourcePath,
    directory: z.boolean(),
    symlink: z.boolean(),
    size: z.int().nonnegative(),
  });
export const getFileEntrySchema = lazy(buildFileEntrySchema);
export type FileEntry = z.infer<ReturnType<typeof buildFileEntrySchema>>;

export const getFileRevisionSchema = lazy(() => z.string().regex(/^[a-f0-9]{64}$/));
export const getDirectoryCursorSchema = lazy(() => z.int().nonnegative());
export const getFileMetadataSchema = lazy(() =>
  z.object({ revision: getFileRevisionSchema(), size: z.int().nonnegative(), mime: z.string().max(200) }),
);
export const getResolvedFilePathSchema = lazy(() =>
  text()
    .min(1)
    .max(4096)
    .refine((path) => !path.includes("\0")),
);

const buildFileResolutionSchema = () =>
  z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("resolved"),
      repoPath: ResourcePath,
      absolutePath: getResolvedFilePathSchema(),
    }),
    z.strictObject({
      status: z.literal("ambiguous"),
      query: z.string().min(1).max(255),
      count: z.int().min(2),
      candidates: z.array(ResourcePath).min(2).max(20),
    }),
    z.strictObject({
      status: z.literal("missing"),
    }),
    z.strictObject({
      status: z.literal("outside_workspace"),
      absolutePath: getResolvedFilePathSchema(),
    }),
  ]);
export const getFileResolutionSchema = lazy(buildFileResolutionSchema);
export type FileResolution = z.infer<ReturnType<typeof buildFileResolutionSchema>>;

const buildMessageSearchHitSchema = () =>
  z.object({
    threadId: Id,
    itemId: Id,
    ordinal: z.number().int().positive(),
    kind: z.enum(["user_message", "assistant_message"]),
    snippet: z.string(),
    match: z.object({ start: z.number().int().nonnegative(), length: z.number().int().positive() }).nullable(),
    createdAt: Timestamp,
  });
/**
 * A message whose text, as the user sees it, holds the query: where it is (to open the conversation at it) and the
 * part around the match. `match`: where the query is in `snippet`, `null` when it cannot say (case folding changed
 * the text's length there).
 */
export const getMessageSearchHitSchema = lazy(buildMessageSearchHitSchema);
export type MessageSearchHit = z.infer<ReturnType<typeof buildMessageSearchHitSchema>>;

const buildThreadSearchHitSchema = () =>
  z.object({
    itemId: Id,
    ordinal: z.number().int().positive(),
    kind: z.enum(["user_message", "assistant_message"]),
    snippet: z.string(),
    match: z.object({ start: z.number().int().nonnegative(), length: z.number().int().positive() }).nullable(),
    createdAt: Timestamp,
  });
/** One matching message inside a single conversation (`thread.search`, ⌘F), newest ordinal first. */
export const getThreadSearchHitSchema = lazy(buildThreadSearchHitSchema);
export type ThreadSearchHit = z.infer<ReturnType<typeof buildThreadSearchHitSchema>>;

const buildFileUndoSchema = () => z.object({ path: z.string(), action: z.enum(["restore", "remove"]) });
/** What undoing a turn does to one file: put back its earlier content, or remove a file it added. */
export const getFileUndoSchema = lazy(buildFileUndoSchema);
export type FileUndo = z.infer<ReturnType<typeof buildFileUndoSchema>>;

export const getUndoFilesSchema = lazy(() =>
  z.object({ files: z.array(getFileUndoSchema()), total: z.number().int().nonnegative() }),
);
export const getUndoPreviewSchema = lazy(() => getUndoFilesSchema().extend({ planId: Id, expiresAt: Timestamp }));

const buildFrozenRestoreSchema = () =>
  z.object({
    /** Computed for this reader only. Older Hosts omit it, which never grants access. */
    canResolve: z.boolean().optional(),
    planId: Id,
    status: z.enum(["partial", "unknown"]),
    detail: z.string(),
    affectedFiles: z.array(getFileUndoSchema()),
  });
export const getFrozenRestoreSchema = lazy(buildFrozenRestoreSchema);
export type FrozenRestore = z.infer<ReturnType<typeof buildFrozenRestoreSchema>>;

const buildRuntimeOperationResultSchema = () =>
  z.object({
    outcome: z.enum(["success", "cancelled", "timeout", "failed", "busy"]),
    snapshot: ProviderSnapshot,
    previousVersion: z.string().nullable(),
    currentVersion: z.string().nullable(),
  });
export const getRuntimeOperationResultSchema = lazy(buildRuntimeOperationResultSchema);

// ---------- lazy RPC result factories (single source of truth for client + Host) ----------

export const rpcResultFactories = {
  "auth.createPairing": () => z.object({ pairingCode: z.string(), expiresAt: z.number().int() }),
  "auth.listSessions": () => z.array(DeviceSession),
  "auth.revokeSession": () => z.object({}),
  "auth.updateSessionScopes": () => DeviceSession,
  "worktree.list": () => z.array(getWorktreeStatusSchema()),
  "worktree.create": () => z.object({ workspace: Workspace, checkoutId: Id, branch: z.string(), baseRef: z.string() }),
  "worktree.deliver": () =>
    z.object({
      status: z.enum(["delivered", "nothing_to_deliver", "conflict"]),
      deliveredCommit: z.string().optional(),
      targetBranch: z.string(),
      conflicts: z.array(z.string()).optional(),
      removed: z.boolean().optional(),
      branchDeleted: z.boolean().optional(),
      cleanupBlockedReasons: z.array(getWorktreeBlockSchema()).optional(),
    }),
  "worktree.retain": () => z.object({ workspace: Workspace }),
  "worktree.remove": () => z.object({ workspaceId: Id, removed: z.literal(true), branchDeleted: z.boolean() }),
  "host.ping": () => z.object({}),
  "mermaid.render": () =>
    z.discriminatedUnion("ok", [
      z.strictObject({
        ok: z.literal(true),
        svg: text()
          .startsWith("<svg")
          .refine((svg) => svg.length <= MERMAID_MAX_SVG_BYTES && utf8ByteLength(svg) <= MERMAID_MAX_SVG_BYTES),
        width: z.number().positive(),
        height: z.number().positive(),
      }),
      z.strictObject({
        ok: z.literal(false),
        reason: z.enum(["invalid", "limit", "busy", "timeout", "failed"]),
      }),
    ]),
  "data.clearPreview": () =>
    z.object({
      environmentId: z.uuid(),
      expectedScope: DeletionDigest,
      threads: z.number().int().nonnegative(),
      projects: z.number().int().nonnegative(),
    }),
  "storage.info": () =>
    z.object({
      environmentId: EnvironmentId,
      dbBytes: z.number().int().nonnegative(),
      walBytes: z.number().int().nonnegative(),
      freelistBytes: z.number().int().nonnegative(),
      autoVacuum: StorageAutoVacuum,
      ftsBackfillPending: z.boolean(),
      freeDiskBytes: z.number().int().nonnegative().nullable(),
      requiredCompactBytes: z.number().int().nonnegative(),
      activeTurns: z.number().int().nonnegative(),
      restoring: z.boolean(),
    }),
  "orchestration.dispatch": () => getDispatchResultSchema(),
  "orchestration.snapshot": () => getViewSnapshotSchema(),
  "threads.deletionPreview": () =>
    z.object({
      threads: z.number().int().nonnegative(),
      running: z.number().int().nonnegative(),
      digest: DeletionDigest,
      restart: z.object({ provider: ProviderId, othersRunning: z.number().int().nonnegative() }).nullable(),
    }),
  "thread.history": () => getViewHistorySchema(),
  "thread.search": () => z.object({ hits: z.array(getThreadSearchHitSchema()), hasMore: z.boolean() }),
  "turn.forceStop": () =>
    z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("stopped") }),
      z.object({
        outcome: z.literal("restart_required"),
        provider: ProviderId,
        othersRunning: z.number().int().nonnegative(),
      }),
      z.object({ outcome: z.literal("failed") }),
    ]),
  "thread.predictPrompt": () => z.object({}),
  "thread.goal.get": () => z.object({ goal: ThreadGoal.nullable() }),
  "thread.goal.clear": () => z.object({}),
  "mcp.status": () => z.array(McpServer),
  "mcp.login": () => McpLoginStart,
  "mcp.submitCallback": () => z.object({}),
  "request.pauseAutoResolve": () => z.object({ paused: z.boolean() }),
  "files.context": () =>
    z.object({
      workspaceId: Id,
      environmentId: EnvironmentId,
      checkoutId: Id,
      name: z.string(),
      git: z.boolean(),
    }),
  "files.listDir": () =>
    z.object({ entries: z.array(getFileEntrySchema()).max(256), cursor: getDirectoryCursorSchema().nullable() }),
  "files.stat": () =>
    z.discriminatedUnion("exists", [
      z.object({ exists: z.literal(false) }),
      getFileMetadataSchema().extend({
        exists: z.literal(true),
        kind: z.enum(["file", "directory", "symlink", "other"]),
      }),
    ]),
  "files.read": () =>
    z.union([
      z.strictObject({ notModified: z.literal(true) }),
      z.strictObject({ missing: z.literal(true) }),
      getFileMetadataSchema().extend({ binary: z.literal(true) }),
      getFileMetadataSchema().extend({
        binary: z.literal(false),
        text: z.string().max(FILE_PREVIEW_BYTES),
        truncated: z.boolean(),
      }),
    ]),
  "files.resolve": () => getFileResolutionSchema(),
  "files.search": () => z.object({ paths: z.array(z.string()), truncated: z.boolean() }),
  "turn.undoPreview": () => getUndoPreviewSchema(),
  "turn.undo": () => getUndoFilesSchema(),
  "thread.rollbackPreview": () =>
    z
      .object({
        scope: z.string().max(200),
        turns: z.number().int().positive(),
        messages: z.number().int().nonnegative(),
        filesPending: z.literal(true).optional(),
        files: getUndoPreviewSchema().nullable(),
        filesUnavailable: z.string().nullable(),
        filesUnavailableReason: z.string().nullable().optional(),
        frozenRestore: getFrozenRestoreSchema().nullable(),
      })
      .refine(
        (p) =>
          !p.filesPending ||
          (p.files === null &&
            p.filesUnavailable === null &&
            p.filesUnavailableReason == null &&
            p.frozenRestore === null),
      ),
  "thread.rollback": () => z.object({ files: getUndoFilesSchema().nullable() }),
  "thread.rollbackStatus": () =>
    z.object({
      status: z.enum(["committed", "not_started", "partial", "unknown"]),
      resolved: z.boolean().optional(),
    }),
  "restore.frozen": () => z.object({ frozenRestore: getFrozenRestoreSchema().nullable() }),
  "restore.resolveFrozen": () => z.object({}),
  "thread.fork": () => z.object({ throughTurnId: Id }),
  "thread.side.open": () => z.object({ sideThreadId: Id }),
  "thread.side.preview": () => z.object({ expectedVersion: DeletionDigest }),
  "thread.side.promote": () => z.object({ threadId: Id }),
  "task.changes": () => TaskChanges,
  "git.branchInfo": () =>
    z.strictObject({ branch: z.string().nullable(), head: z.string().nullable(), atRoot: z.boolean() }).nullable(),
  "localServices.list": () =>
    z.strictObject({
      supported: z.boolean(),
      watch: z.boolean(),
      services: z.array(
        z.strictObject({
          id: Id,
          name: z.string().min(1).max(128),
          ports: z.array(z.int().min(1).max(65535)).min(1),
        }),
      ),
    }),
  "localServices.stop": () => z.strictObject({}),
  "git.status": () => getGitStatusSchema().nullable(),
  "git.watchChanges": () => z.strictObject({ top: z.string().nullable(), checkoutId: Id.nullable().optional() }),
  "git.fileChange": () => ChangedFile.nullable(),
  "git.changes": () => GitChanges,
  "git.fileDiff": () => GitFileDiff,
  "threads.search": () => z.object({ hits: z.array(getMessageSearchHitSchema()), hasMore: z.boolean() }),
  "rules.files": () => z.object({ files: z.array(getRuleFileSchema()) }),
  "export.markdown": () => z.object({ folder: z.string(), files: z.number().int().nonnegative() }),
  "resources.import": () => UserInputRef,
  "resources.resolveLocal": () => LocalResourceResolution,
  "assets.resolve": () => z.array(ResolvedAssetItem).max(32),
  "resources.grantRead": () => z.strictObject({ ticket: z.string(), expiresAt: Timestamp }),
  "annotations.list": () =>
    z.strictObject({
      items: z.array(LocatedAnnotation),
      nextCursor: z.strictObject({ createdAt: Timestamp, id: z.uuid() }).nullable(),
    }),
  "annotations.create": () => Annotation,
  "annotations.updateStatus": () => z.strictObject({}),
  "preview.openFile": () =>
    z
      .strictObject({
        id: z.uuid(),
        origin: z.string().regex(/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/),
        nonce: PreviewGrant.shape.nonce,
        expiresAt: Timestamp,
        name: z.string().min(1).max(4096),
        size: z.int().nonnegative(),
        kind: z.enum(["pdf", "image", "text", "binary"]),
        text: z.string().max(FILE_PREVIEW_BYTES).optional(),
      })
      .nullable(),
  "preview.createSession": () => PreviewGrant,
  "preview.revokeSession": () => z.strictObject({}),
  "preview.bridgeAction": () => PreviewBridgeResponse,
  "artifacts.outputs": () =>
    z.array(
      z.strictObject({
        /** The newest delivered revision. */
        ref: ArtifactRef,
        updatedAt: Timestamp,
        /** Every delivered revision in revision-chain order, oldest first. The last one is `ref`. */
        revisions: z.array(z.strictObject({ ref: ArtifactRef, createdAt: Timestamp })),
      }),
    ),
  "artifacts.list": () => z.array(Artifact),
  "artifacts.get": () =>
    z.object({
      artifact: Artifact,
      headRevision: ArtifactRevision,
      revisions: z.array(ArtifactRevision),
      ref: ArtifactRef,
    }),
  "artifacts.create": () => ArtifactRef,
  "artifacts.revise": () => ArtifactRef,
  "providers.workspaceCommands": () =>
    z.object({
      pendingSession: z.boolean().optional(),
      commands: z.array(NativeCommand),
      error: z.string().nullable(),
      unsupportedReason: z.string().nullable().optional(),
      workspaceTrust: WorkspaceTrustState.optional(),
    }),
  "providers.workspaceTrust": () => WorkspaceTrustStatus,
  "providers.trustWorkspace": () =>
    z.object({
      trusted: z.boolean(),
      reopenedSessions: z.number().int().nonnegative(),
      activeSessionPendingReload: z.boolean(),
    }),
  "providers.list": () => z.array(ProviderSnapshot),
  "providers.refresh": () => ProviderSnapshot,
  "providers.refreshQuota": () => ProviderSnapshot,
  "providers.redeemCodexReset": () =>
    z.object({ outcome: z.union([ResetOutcome, z.literal("changed")]), refreshed: z.boolean() }),
  "providers.checkUpdates": () => z.array(ProviderSnapshot),
  "providers.installRuntime": () => getRuntimeOperationResultSchema(),
  "providers.updateRuntime": () => getRuntimeOperationResultSchema(),
  "providers.rollbackRuntime": () => getRuntimeOperationResultSchema(),
  "providers.cancelRuntime": () => getRuntimeOperationResultSchema(),
  "providers.login": () => getRuntimeOperationResultSchema(),
} as const satisfies Record<string, () => z.ZodType>;

type RpcResultFactories = typeof rpcResultFactories;
export type RpcMethod = keyof RpcResultFactories;
export type RpcResult<M extends RpcMethod> = z.infer<ReturnType<RpcResultFactories[M]>>;

const rpcResultSchemaCache = new Map<RpcMethod, z.ZodType>();

export function getRpcResultSchema<M extends RpcMethod>(method: M): ReturnType<RpcResultFactories[M]> {
  let cached = rpcResultSchemaCache.get(method);
  if (!cached) {
    cached = rpcResultFactories[method]();
    rpcResultSchemaCache.set(method, cached);
  }
  return cached as ReturnType<RpcResultFactories[M]>;
}

/** Validates an RPC result lazily, constructing only the schema for `method`. */
export function parseRpcResult<M extends RpcMethod>(method: M, raw: unknown): RpcResult<M> {
  return getRpcResultSchema(method).parse(raw) as RpcResult<M>;
}

// ---------- Host -> client WebSocket messages ----------

/**
 * `orchestration`: authorized batches with replay. `providers`: the current provider snapshots, pushed on change.
 * `live`: streaming text and session state that is not persisted.
 */
export const Stream = z.enum(["orchestration", "providers", "live"]);
export type Stream = z.infer<typeof Stream>;

export const RpcErrorCode = z.enum([
  "bad_message",
  "client_too_old",
  "host_too_old",
  "environment_mismatch",
  "not_ready",
  "unknown_method",
  "invalid_params",
  "forbidden",
  "command_rejected",
  "frame_too_large",
  "internal",
]);
export type RpcErrorCode = z.infer<typeof RpcErrorCode>;

export const RpcError = z.object({
  code: RpcErrorCode,
  message: z.string(),
  /**
   * For `command_rejected`: the `CommandRejectionCode`. For `invalid_params` or structured Host errors, when the
   * client acts on or localizes why: e.g. `ATTACHMENT_FOLDER_REASON`, `restore_stale`, `provider_disabled`.
   */
  reason: z.string().optional(),
  /** Optional interpolation parameters paired with `reason` for client-side localization. */
  reasonParams: StructuredTextParams.optional(),
});
export type RpcError = z.infer<typeof RpcError>;

export const Welcome = HostIdentity.extend({
  type: z.literal("welcome"),
  protocolVersion: z.number().int().positive(),
  hostPid: z.number().int().positive(),
  capabilities: HostCapabilities,
}).refine((welcome) => welcome.mode === welcome.capabilities.mode);
export type Welcome = z.infer<typeof Welcome>;

export const hostMessageVariantFactories = {
  welcome: () => Welcome,
  response: () => z.object({ type: z.literal("response"), id: z.string(), ok: z.literal(true), result: z.unknown() }),
  responseError: () => z.object({ type: z.literal("responseError"), id: z.string(), error: RpcError }),
  subscribed: () =>
    z.object({
      type: z.literal("subscribed"),
      stream: z.literal("orchestration"),
      cursor: SyncCursor,
      headCursor: SyncCursor,
    }),
  eventBatch: () =>
    z.object({
      type: z.literal("eventBatch"),
      stream: z.literal("orchestration"),
      prevCursor: SyncCursor,
      nextCursor: SyncCursor,
      events: z.array(z.unknown()),
    }),
  /** Replace the view and checkpoint together, only after the final frame. */
  snapshot: () =>
    z.object({
      type: z.literal("snapshot"),
      stream: z.literal("orchestration"),
      cursor: SyncCursor,
      snapshot: getViewSnapshotSchema(),
      final: z.boolean(),
    }),
  /** All provider snapshots (stream `providers`). */
  providers: () => z.object({ type: z.literal("providers"), snapshots: z.array(ProviderSnapshot) }),
  /** Stream `live`: replaces the subscriber's live state; split like `snapshot` when large (`final`). */
  live: () =>
    z.object({
      type: z.literal("live"),
      sessions: z.array(LiveSession),
      items: z.array(LiveItem),
      final: z.boolean(),
    }),
  "live.session": () => z.object({ type: z.literal("live.session"), session: LiveSession }),
  "live.delta": () => z.object({ type: z.literal("live.delta"), delta: LiveDelta }),
  "live.mcpLogin": () => z.object({ type: z.literal("live.mcpLogin"), result: McpLoginResult }),
  /** A subscribed workspace or its Git metadata changed. Refetch the inventory. */
  "live.gitChanged": () =>
    z.object({ type: z.literal("live.gitChanged"), top: z.string(), lostWatchId: Id.optional() }),
  /** Connection-level problem not tied to a request. */
  error: () => z.object({ type: z.literal("error"), error: RpcError }),
} as const;

type HostMessageVariantFactories = typeof hostMessageVariantFactories;
type InferFactory<F> = F extends () => infer S ? (S extends z.ZodType ? z.infer<S> : never) : never;

export type HostMessageType = keyof HostMessageVariantFactories;
export type HostMessage = InferFactory<HostMessageVariantFactories[HostMessageType]>;

const hostMessageSchemaCache = new Map<HostMessageType, z.ZodType>();

export function getHostMessageVariantSchema<T extends HostMessageType>(
  type: T,
): ReturnType<HostMessageVariantFactories[T]> {
  let cached = hostMessageSchemaCache.get(type);
  if (!cached) {
    cached = hostMessageVariantFactories[type]();
    hostMessageSchemaCache.set(type, cached);
  }
  return cached as ReturnType<HostMessageVariantFactories[T]>;
}

type HostMessageSchemaTuple = [
  ReturnType<HostMessageVariantFactories[HostMessageType]>,
  ...ReturnType<HostMessageVariantFactories[HostMessageType]>[],
];

/** Lazily builds the full `HostMessage` discriminated union from `hostMessageVariantFactories` (single source of truth). */
export const getHostMessageUnionSchema = lazy(() => {
  const variants = (Object.keys(hostMessageVariantFactories) as HostMessageType[]).map((type) =>
    getHostMessageVariantSchema(type),
  ) as HostMessageSchemaTuple;
  return z.discriminatedUnion("type", variants);
});

/**
 * Validates one Host -> client WebSocket frame with identical semantics to `HostMessage.parse`,
 * dispatching directly to the matching lazy variant schema on the happy path and falling back
 * to the lazy discriminated union only on unknown/missing discriminators for exact `ZodError.issues` parity.
 */
export function parseHostMessage(raw: unknown): HostMessage {
  const rawType = typeof raw === "object" && raw !== null ? (raw as { type?: unknown }).type : undefined;
  if (typeof rawType === "string" && Object.hasOwn(hostMessageVariantFactories, rawType)) {
    return getHostMessageVariantSchema(rawType as HostMessageType).parse(raw) as HostMessage;
  }
  return getHostMessageUnionSchema().parse(raw) as HostMessage;
}
