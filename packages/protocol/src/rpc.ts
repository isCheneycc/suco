import { z } from "zod";
import { EnvironmentId, ProtocolRange, validRange } from "./host.ts";
import { PairingOptions, type Scope, Scopes } from "./auth.ts";
import { ClientCommandId, Id, Timestamp } from "./ids.ts";
import { type ClientCommand, CommandEnvelope, SyncCursor, THREAD_HISTORY_MAX_ITEMS } from "./orchestration.ts";
import { RelativeFilePath } from "./changes.ts";
import {
  ResourcePath,
  ResourceRef,
  ResourceActionIntent,
  Annotation,
  AnnotationInput,
  ContentTarget,
  PreviewActions,
  BridgeEnvelope,
  Artifact,
  ArtifactDraft,
} from "./resources.ts";
import { ProviderId, ResetCard } from "./providers.ts";
import { UiLocale } from "./settings.ts";
import { isWellFormedText, text } from "./text.ts";
import {
  CloseCode,
  ExportLocale,
  FILE_PREVIEW_BYTES,
  FILE_SEARCH_MAX_RESULTS,
  getDirectoryCursorSchema,
  getFileEntrySchema,
  getFileResolutionSchema,
  getFileRevisionSchema,
  getFileUndoSchema,
  getFrozenRestoreSchema,
  getGitStatusSchema,
  getHostMessageUnionSchema,
  getHostMessageVariantSchema,
  getMessageSearchHitSchema,
  getResolvedFilePathSchema,
  getRpcResultSchema,
  getRuleFileSchema,
  getThreadSearchHitSchema,
  getWorktreeBlockSchema,
  getWorktreeStatusSchema,
  IN_THREAD_SEARCH_DEFAULT_RESULTS,
  IN_THREAD_SEARCH_MAX_RESULTS,
  MAX_CLIENT_FRAME_BYTES,
  MAX_FRAME_BYTES,
  MERMAID_MAX_SOURCE_LENGTH,
  MERMAID_MAX_SVG_BYTES,
  parseHostMessage,
  parseRpcResult,
  RpcError,
  RpcErrorCode,
  Stream,
  TASK_CHANGES_MAX_BYTES,
  THREAD_SEARCH_DEFAULT_RESULTS,
  THREAD_SEARCH_MAX_RESULTS,
  THREAD_SEARCH_QUERY_MAX,
  THREAD_SEARCH_SNIPPET_MAX,
  UNDO_PREVIEW_MAX_FILES,
  Welcome,
  type HostMessage as ClientHostMessage,
  type RpcMethod,
  type RpcResult,
} from "./rpcClient.ts";

// Host RPC contract: command scopes, parameter validation schemas, ClientMessage, and eager HostMessage union.
// Every result schema and HostMessage variant is sourced from `rpcClient.ts` (single source of truth).

export {
  CloseCode,
  ExportLocale,
  FILE_PREVIEW_BYTES,
  FILE_SEARCH_MAX_RESULTS,
  getHostMessageVariantSchema,
  getRpcResultSchema,
  IN_THREAD_SEARCH_DEFAULT_RESULTS,
  IN_THREAD_SEARCH_MAX_RESULTS,
  MAX_CLIENT_FRAME_BYTES,
  MAX_FRAME_BYTES,
  MERMAID_MAX_SOURCE_LENGTH,
  MERMAID_MAX_SVG_BYTES,
  parseHostMessage,
  parseRpcResult,
  RpcError,
  RpcErrorCode,
  Stream,
  TASK_CHANGES_MAX_BYTES,
  THREAD_SEARCH_DEFAULT_RESULTS,
  THREAD_SEARCH_MAX_RESULTS,
  THREAD_SEARCH_QUERY_MAX,
  THREAD_SEARCH_SNIPPET_MAX,
  UNDO_PREVIEW_MAX_FILES,
  Welcome,
  type RpcMethod,
  type RpcResult,
};

export const RuleFile = getRuleFileSchema();
export type RuleFile = z.infer<typeof RuleFile>;

export const GitStatus = getGitStatusSchema();
export type GitStatus = z.infer<typeof GitStatus>;

export const WorktreeBlock = getWorktreeBlockSchema();
export type WorktreeBlock = z.infer<typeof WorktreeBlock>;

export const WorktreeStatus = getWorktreeStatusSchema();
export type WorktreeStatus = z.infer<typeof WorktreeStatus>;

export const FileEntry = getFileEntrySchema();
export type FileEntry = z.infer<typeof FileEntry>;

export const FileResolution = getFileResolutionSchema();
export type FileResolution = z.infer<typeof FileResolution>;

export const MessageSearchHit = getMessageSearchHitSchema();
export type MessageSearchHit = z.infer<typeof MessageSearchHit>;

export const ThreadSearchHit = getThreadSearchHitSchema();
export type ThreadSearchHit = z.infer<typeof ThreadSearchHit>;

export const FileUndo = getFileUndoSchema();
export type FileUndo = z.infer<typeof FileUndo>;

const FrozenRestore = getFrozenRestoreSchema();
export type FrozenRestore = z.infer<typeof FrozenRestore>;

const GitRef = z
  .string()
  .min(1)
  .max(1024)
  .refine(isWellFormedText)
  .refine((v) => !v.includes("\0") && !v.startsWith("-"));
const WorktreeCommand = z.strictObject({ commandId: ClientCommandId, workspaceId: Id });
const FileRevision = getFileRevisionSchema();
const DirectoryCursor = getDirectoryCursorSchema();
const FileAddress = z.strictObject({ threadId: Id, path: ResourcePath });
const ResolvedFilePath = getResolvedFilePathSchema();

/** Request methods: params and result schemas plus the session scope each one needs. */
export const CommandScopes = {
  "project.create": ["mount"],
  "project.rename": ["mount"],
  "project.delete": ["mount"],
  "thread.create": ["write"],
  "thread.rename": ["write"],
  "thread.delete": ["write"],
  "group.create": ["write"],
  "group.rename": ["write"],
  "group.delete": ["write"],
  "thread.setGroup": ["write"],
  "thread.setPinned": ["write"],
  "thread.setPromoted": ["write"],
  "thread.archive": ["write"],
  "thread.unarchive": ["write"],
  "thread.clearContext": ["write"],
  "thread.setModel": ["write"],
  "thread.setPermissionMode": ["write", "exec"],
  // Sending, steering and restoring a queue may start a turn in the same commit.
  "thread.retryCodex": ["read", "write", "exec"],
  "thread.sendMessage": ["write", "exec"],
  "thread.replyMessageQuestion": ["write", "exec"],
  "queue.edit": ["write"],
  "queue.remove": ["write"],
  "queue.sendNow": ["write", "exec"],
  "queue.resume": ["write", "exec"],
  "queue.restore": ["write", "exec"],
  "turn.interrupt": ["exec"],
  "tasks.interrupt": ["exec"],
  "side.destroy": ["write"],
  "task.cancel": ["exec"],
  "request.respond": ["approve"],
  "data.clear": ["admin"],
  "settings.update": ["admin"],
  "stash.create": ["write"],
  "stash.delete": ["write"],
  "stash.restore": ["write"],
} as const satisfies Record<ClientCommand["type"], readonly Scope[]>;

const sessionTarget = z.object({ sessionId: z.uuid() });
const runtimeOperationParams = z.strictObject({ provider: ProviderId, requestId: z.uuid() });
const runtimeOperation = <
  M extends
    | "providers.installRuntime"
    | "providers.updateRuntime"
    | "providers.rollbackRuntime"
    | "providers.cancelRuntime"
    | "providers.login",
>(
  method: M,
) =>
  ({
    scope: ["read", "admin"],
    params: runtimeOperationParams,
    result: getRpcResultSchema(method),
  }) as const;

export const RpcMethods = {
  "auth.createPairing": {
    scope: "admin",
    params: PairingOptions,
    result: getRpcResultSchema("auth.createPairing"),
  },
  "auth.listSessions": { scope: "admin", params: z.object({}), result: getRpcResultSchema("auth.listSessions") },
  "auth.revokeSession": { scope: "admin", params: sessionTarget, result: getRpcResultSchema("auth.revokeSession") },
  "auth.updateSessionScopes": {
    scope: "admin",
    params: sessionTarget.extend({ scopes: Scopes }),
    result: getRpcResultSchema("auth.updateSessionScopes"),
  },
  "worktree.list": {
    scope: "read",
    params: z.strictObject({ projectId: Id }),
    result: getRpcResultSchema("worktree.list"),
  },
  "worktree.create": {
    scope: "write",
    params: z.strictObject({
      commandId: ClientCommandId,
      projectId: Id,
      sourceWorkspaceId: Id.optional(),
      baseRef: GitRef.optional(),
      branch: GitRef.optional(),
      name: z.string().min(1).max(200).optional(),
    }),
    result: getRpcResultSchema("worktree.create"),
  },
  "worktree.deliver": {
    scope: "write",
    params: WorktreeCommand.extend({
      strategy: z.enum(["fast_forward", "merge", "cherry_pick"]),
      targetBranch: GitRef.optional(),
      removeAfter: z.boolean().optional(),
      deleteBranch: z.boolean().optional(),
    }),
    result: getRpcResultSchema("worktree.deliver"),
  },
  "worktree.retain": { scope: "write", params: WorktreeCommand, result: getRpcResultSchema("worktree.retain") },
  "worktree.remove": {
    scope: "write",
    params: WorktreeCommand.extend({ deleteBranch: z.boolean().optional(), allowUnmerged: z.boolean().optional() }),
    result: getRpcResultSchema("worktree.remove"),
  },
  "mermaid.render": {
    scope: "read",
    params: z.strictObject({
      source: text().min(1).max(MERMAID_MAX_SOURCE_LENGTH),
      theme: z.enum(["light", "dark"]),
    }),
    result: getRpcResultSchema("mermaid.render"),
  },
  /** Answers at once; the client's heartbeat, to tell a hung Host from a quiet one. */
  "host.ping": { scope: "read", params: z.object({}), result: getRpcResultSchema("host.ping") },
  "data.clearPreview": {
    scope: "admin",
    params: z.object({}),
    result: getRpcResultSchema("data.clearPreview"),
  },
  "storage.info": {
    scope: "admin",
    params: z.object({}),
    result: getRpcResultSchema("storage.info"),
  },
  "orchestration.dispatch": {
    scope: "command",
    params: CommandEnvelope,
    result: getRpcResultSchema("orchestration.dispatch"),
  },
  /** The whole snapshot in one response; can fail with `frame_too_large`, where the `orchestration` stream would not. */
  "orchestration.snapshot": {
    scope: "read",
    params: z.object({}),
    result: getRpcResultSchema("orchestration.snapshot"),
  },
  /**
   * What deleting a thread or removing a project would take, for its confirmation. `digest` goes back
   * in the delete command's `confirmed`. `restart`: a thread among them waits for its provider's restart to make
   * sure its stop took effect, which would interrupt `othersRunning` turns of other threads.
   */
  "threads.deletionPreview": {
    scope: "read",
    params: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("thread"), threadId: Id }),
      z.object({ kind: z.literal("project"), projectId: Id }),
    ]),
    result: getRpcResultSchema("threads.deletionPreview"),
  },
  /**
   * Items and requests of a thread, oldest first within the page, with the turns they belong to:
   * - default: before ordinal `beforeOrdinal` (`null`: the latest);
   * - `aroundOrdinal`: centered around this positive ordinal (requires `beforeOrdinal: null`);
   * - `afterOrdinal`: strictly after this positive ordinal (requires `beforeOrdinal: null`).
   * At most `limit` items and requests together (fewer when the page would exceed the byte budget).
   */
  "thread.history": {
    scope: "read",
    params: z
      .object({
        threadId: Id,
        beforeOrdinal: z.number().int().positive().nullable(),
        aroundOrdinal: z.number().int().positive().optional(),
        afterOrdinal: z.number().int().positive().optional(),
        /** Omit eligible completed tool output only on explicit request. Older clients receive full items. */
        toolOutput: z.enum(["full", "defer"]).optional(),
        limit: z.number().int().positive().max(THREAD_HISTORY_MAX_ITEMS),
      })
      .refine((p) => !(p.aroundOrdinal !== undefined && p.afterOrdinal !== undefined), {
        message: "aroundOrdinal and afterOrdinal are mutually exclusive",
      })
      .refine((p) => (p.aroundOrdinal === undefined && p.afterOrdinal === undefined) || p.beforeOrdinal === null, {
        message: "beforeOrdinal must be null when aroundOrdinal or afterOrdinal is set",
      }),
    result: getRpcResultSchema("thread.history"),
  },
  /**
   * One conversation's messages searched for `query` (in-thread ⌘F), newest ordinal first: the user's own messages
   * and the replies (including side chats and child threads), as the conversation shows them. Optional `beforeOrdinal`
   * restricts hits to `ordinal < beforeOrdinal` for paginating older matches without loading full history.
   */
  "thread.search": {
    scope: "read",
    params: z.strictObject({
      threadId: Id,
      query: z
        .string()
        .trim()
        .min(1)
        .max(THREAD_SEARCH_QUERY_MAX)
        .refine(isWellFormedText, "must be well-formed Unicode (no lone surrogates)"),
      beforeOrdinal: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(IN_THREAD_SEARCH_MAX_RESULTS).optional(),
    }),
    result: getRpcResultSchema("thread.search"),
  },
  /**
   * "Force stop": stops the thread's running turn without waiting for the provider to confirm. When only
   * restarting the provider makes sure and that interrupts more running sessions than `restartInterrupting`
   * (what the user confirmed; `null`: none), nothing restarts and the result says how many it would interrupt.
   */
  "turn.forceStop": {
    scope: "exec",
    /** `turnId`: the turn the user chose to stop; once it ended nothing else is stopped (not a later turn). */
    params: z.object({
      commandId: ClientCommandId,
      threadId: Id,
      turnId: Id,
      restartInterrupting: z.number().int().nonnegative().nullable(),
    }),
    result: getRpcResultSchema("turn.forceStop"),
  },
  /** Request a prediction for an eligible live turn. The suggestion arrives on the live stream. */
  "thread.predictPrompt": {
    scope: ["read", "exec"],
    params: z.object({ threadId: Id, turnId: Id }),
    result: getRpcResultSchema("thread.predictPrompt"),
  },
  /** Reads the thread's active goal; opens a persisted Codex session if one is bound. */
  "thread.goal.get": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: getRpcResultSchema("thread.goal.get"),
  },
  "thread.goal.clear": {
    scope: "exec",
    params: z.object({ threadId: Id }),
    result: getRpcResultSchema("thread.goal.clear"),
  },
  /** Live status of the MCP servers the thread's provider session sees (opens the session if needed). */
  "mcp.status": { scope: "read", params: z.object({ threadId: Id }), result: getRpcResultSchema("mcp.status") },
  /**
   * Starts signing in to an MCP server through the thread's provider session (opened if needed). The end arrives
   * on the `live` stream as `live.mcpLogin`.
   */
  "mcp.login": {
    scope: "admin",
    params: z.object({ threadId: Id, server: z.string().min(1).max(200) }),
    result: getRpcResultSchema("mcp.login"),
  },
  /** The redirect URL the browser landed on, when the sign-in expects it. Resolves once it is accepted. */
  "mcp.submitCallback": {
    scope: "admin",
    params: z.object({ threadId: Id, server: z.string().min(1).max(200), callbackUrl: z.string().min(1).max(8192) }),
    result: getRpcResultSchema("mcp.submitCallback"),
  },
  /**
   * Pauses the Host-side auto-resolve countdown of a non-blocking `user_input` request while the user is interacting
   * with it (idempotent; carries only ids, never drafts or answers).
   */
  "request.pauseAutoResolve": {
    scope: "approve",
    params: z.object({ threadId: Id, requestId: Id }),
    result: getRpcResultSchema("request.pauseAutoResolve"),
  },
  "files.context": {
    scope: "read",
    params: z.strictObject({ threadId: Id }),
    result: getRpcResultSchema("files.context"),
  },
  "files.listDir": {
    scope: "read",
    params: z.strictObject({
      threadId: Id,
      dir: z.union([z.literal(""), ResourcePath]),
      cursor: DirectoryCursor.optional(),
      limit: z.int().min(1).max(256).optional(),
    }),
    result: getRpcResultSchema("files.listDir"),
  },
  "files.stat": {
    scope: "read",
    params: FileAddress,
    result: getRpcResultSchema("files.stat"),
  },
  "files.read": {
    scope: "read",
    params: FileAddress.extend({ ifRevision: FileRevision.optional() }),
    result: getRpcResultSchema("files.read"),
  },
  "files.resolve": {
    scope: "read",
    params: z.strictObject({ threadId: Id, path: ResolvedFilePath }),
    result: getRpcResultSchema("files.resolve"),
  },
  /**
   * Files of the thread's working directory (its project, or its scratch directory) matching `query`, best first
   * (`@` files). Paths are relative, with `/`. `truncated`: the directory has more files than the index
   * takes, so some may be missing.
   */
  "files.search": {
    scope: "read",
    params: z.object({
      threadId: Id.nullable(),
      /** For a conversation not created yet (the home page): the project it will run in, `null` for none. */
      projectId: Id.nullable(),
      query: z.string().max(500),
      limit: z.number().int().min(1).max(FILE_SEARCH_MAX_RESULTS),
      /** Bypass the short-lived listing cache (e.g. on focus/workspace change/retry refresh). */
      fresh: z.boolean().optional(),
    }),
    result: getRpcResultSchema("files.search"),
  },
  /**
   * What undoing the thread's latest turn would change now. Fails with the reason when there is
   * nothing to undo (not a git repository, no checkpoint, a later turn, already undone, still running).
   */
  "turn.undoPreview": {
    scope: "read",
    params: z.object({ threadId: Id, turnId: Id }),
    result: getRpcResultSchema("turn.undoPreview"),
  },
  /** Puts the files back as they were before the turn, if they are still as previewed; returns what changed. */
  "turn.undo": {
    scope: "write",
    params: z.object({ commandId: ClientCommandId, threadId: Id, turnId: Id, planId: Id }),
    result: getRpcResultSchema("turn.undo"),
  },
  /**
   * What rolling the thread back to before `fromTurnId` would discard, for its confirmation: the turns and
   * messages that go, and what putting the files back as they were before that turn would change (`files`, with the
   * plan ID `thread.rollback` takes), or why that is not offered (`filesUnavailable`: not a git repository, no
   * checkpoint). Both are null when there is nothing to restore. Refused like the rollback itself.
   * Omit `fileCheck` for a complete preview. With "defer", the Host can return the scope immediately:
   * only `filesPending: true` requires a second preview with that exact `expectedScope` before confirmation.
   */
  "thread.rollbackPreview": {
    scope: "read",
    params: z.object({
      threadId: Id,
      fromTurnId: Id,
      fileCheck: z.union([z.literal("defer"), z.object({ expectedScope: z.string().min(1).max(200) })]).optional(),
    }),
    result: getRpcResultSchema("thread.rollbackPreview"),
  },
  /**
   * Rolls the thread back to before `fromTurnId` ("回滚"; "编辑并重发" then puts the message back in the composer): that turn and every later one go, from Suco's record and from the provider conversations that saw
   * them. `planId`: also put the files back as they were before that turn, if they are still as previewed (refused
   * otherwise, nothing rolled back). `scope`: the preview's, refused (`rollback_scope_changed`) when the thread has
   * recorded more since. `operationId`: one per confirmation, so a retry after a lost answer finds the rollback made
   * and returns its original result. Returns the files put back, when asked.
   */
  "thread.rollback": {
    scope: "write",
    params: z.object({
      threadId: Id,
      fromTurnId: Id,
      scope: z.string().max(200),
      operationId: Id,
      planId: Id.nullable(),
    }),
    result: getRpcResultSchema("thread.rollback"),
  },
  /**
   * Whether a confirmed `thread.rollback` (`operationId`) has committed. Runs in the thread's exclusive
   * queue so it waits for any accepted rollback in flight before reading its command receipt.
   */
  "thread.rollbackStatus": {
    scope: "read",
    params: z.object({ threadId: Id, operationId: Id }),
    result: getRpcResultSchema("thread.rollbackStatus"),
  },
  /** Also works on an empty or newly mounted conversation. */
  "restore.frozen": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: getRpcResultSchema("restore.frozen"),
  },
  "restore.resolveFrozen": {
    scope: "write",
    params: z.object({ commandId: ClientCommandId, planId: Id }),
    result: getRpcResultSchema("restore.resolveFrozen"),
  },
  /**
   * "分叉" (`/fork`): a new conversation `threadId` with `sourceThreadId`'s record through `throughTurnId`
   * (`null`: its latest finished turn), in the provider conversations' own copies where they can make one.
   * `asChild`: under the source in the sidebar. Returns the turn it went through.
   */
  "thread.fork": {
    scope: "write",
    params: z.object({
      commandId: ClientCommandId,
      threadId: Id,
      sourceThreadId: Id,
      throughTurnId: Id.nullable(),
      title: z.string().max(200),
      asChild: z.boolean(),
      locale: UiLocale.optional(),
    }),
    result: getRpcResultSchema("thread.fork"),
  },
  /** Opens or reuses a shared side chat. Closing a panel is device-local. */
  "thread.side.open": {
    scope: ["write", "exec"],
    params: z.strictObject({ commandId: ClientCommandId, threadId: Id }),
    result: getRpcResultSchema("thread.side.open"),
  },
  "thread.side.preview": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: getRpcResultSchema("thread.side.preview"),
  },
  /**
   * "转为子会话": the side chat becomes a child conversation of its owner in the sidebar, with the owner's record up to
   * where the side chat branched (in provider copies where they can be made) and the side chat's own. Returns it.
   */
  "thread.side.promote": {
    scope: ["write", "exec"],
    params: z.object({ commandId: ClientCommandId, sideThreadId: Id }),
    result: getRpcResultSchema("thread.side.promote"),
  },
  /** Only confirmed per-turn patches. Missing or ambiguous evidence is explicit even with zero files. */
  "task.changes": {
    scope: "read",
    params: z.object({ taskId: Id }),
    result: getRpcResultSchema("task.changes"),
  },
  /** Lightweight branch/head info for a project's default checkout or a bound conversation workspace. The Host resolves the target, never a client-supplied path. */
  "git.branchInfo": {
    scope: "read",
    params: z.union([z.strictObject({ projectId: Id }), z.strictObject({ threadId: Id })]),
    result: getRpcResultSchema("git.branchInfo"),
  },
  /** The overview's Git section, null outside a repository. This read does not subscribe. */
  "localServices.list": {
    scope: "read",
    params: z.strictObject({ threadId: Id }),
    result: getRpcResultSchema("localServices.list"),
  },
  "localServices.stop": {
    scope: ["read", "exec"],
    params: z.strictObject({ threadId: Id, serviceId: Id }),
    result: getRpcResultSchema("localServices.stop"),
  },
  "git.status": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: getRpcResultSchema("git.status"),
  },
  /** Idempotent per live socket and thread. Disable or close the stream to release the lease. */
  "git.watchChanges": {
    scope: "read",
    params: z.strictObject({ threadId: Id, workspaceId: Id, enabled: z.boolean(), watchId: Id.optional() }),
    result: getRpcResultSchema("git.watchChanges"),
  },
  /** Exact current path, regardless of list truncation. Null only for an unchanged file. */
  "git.fileChange": {
    scope: "read",
    params: z.strictObject({ threadId: Id, workspaceId: Id, path: RelativeFilePath }),
    result: getRpcResultSchema("git.fileChange"),
  },
  /**
   * The "改动" Tab: the uncommitted changes in the thread's project folder, as git reports them against
   * HEAD (untracked files that are not ignored included), at most `GIT_CHANGES_MAX_FILES` of them, each with the
   * conversations that changed it (`file_touches`). The summary covers all files before truncation. Fails with git's own error when git cannot read the folder.
   */
  "git.changes": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: getRpcResultSchema("git.changes"),
  },
  /**
   * One file's change in the thread's project folder against HEAD (`path` and, for a rename, `oldPath`, relative to
   * the folder). Refused for a path that leads out of the folder, a thread without a project, or a folder in no
   * repository.
   */
  "git.fileDiff": {
    scope: "read",
    params: z.strictObject({
      threadId: Id,
      workspaceId: Id,
      path: RelativeFilePath,
      oldPath: RelativeFilePath.nullable().optional(),
    }),
    result: getRpcResultSchema("git.fileDiff"),
  },
  /**
   * Every conversation's messages searched for `query` (⌘K), newest first: the user's own messages and
   * the replies, as the conversation shows them (hidden markers and Suco's notes left out), ignoring ASCII case.
   * `includeArchived` (default true): archived conversations too. `limit` (default `THREAD_SEARCH_DEFAULT_RESULTS`);
   * `hasMore`: more messages match than it returned.
   */
  "threads.search": {
    scope: "read",
    params: z.object({
      query: z
        .string()
        .trim()
        .min(1)
        .max(THREAD_SEARCH_QUERY_MAX)
        .refine(isWellFormedText, "must be well-formed Unicode (no lone surrogates)"),
      includeArchived: z.boolean().optional(),
      limit: z.number().int().min(1).max(THREAD_SEARCH_MAX_RESULTS).optional(),
    }),
    result: getRpcResultSchema("threads.search"),
  },
  /** The instruction files in effect for the thread, the ones that exist. */
  "rules.files": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: getRpcResultSchema("rules.files"),
  },
  /**
   * "Export all conversations": writes each conversation as Markdown into a new folder under
   * `directory` (absolute); the folder made and how many files it holds.
   */
  "export.markdown": {
    scope: "export",
    params: z.object({ directory: z.string().min(1).max(4096), locale: ExportLocale.optional() }),
    result: getRpcResultSchema("export.markdown"),
  },
  /** Keeps a copy of a local file (dropped or pasted from the file manager) as an attachment. */
  "resources.import": {
    scope: ["write", "admin"],
    params: z.object({ path: z.string().min(1).max(4096) }),
    result: getRpcResultSchema("resources.import"),
  },
  "resources.resolveLocal": {
    scope: "read",
    params: z.strictObject({ ref: ResourceRef, intent: ResourceActionIntent }),
    result: getRpcResultSchema("resources.resolveLocal"),
  },
  "assets.resolve": {
    scope: "read",
    params: z.strictObject({
      threadId: Id,
      turnId: Id.optional(),
      targets: z.array(z.string().min(1).max(8192)).min(1).max(32),
      includeImageTicket: z.boolean().optional(),
    }),
    result: getRpcResultSchema("assets.resolve"),
  },
  "resources.grantRead": {
    scope: "read",
    params: ContentTarget,
    result: getRpcResultSchema("resources.grantRead"),
  },
  "annotations.list": {
    scope: "read",
    params: z.strictObject({
      artifactId: z.uuid(),
      revisionId: z.uuid().optional(),
      targetRevisionId: z.uuid().optional(),
      cursor: z.strictObject({ createdAt: Timestamp, id: z.uuid() }).optional(),
      limit: z.int().positive().max(256).optional(),
    }),
    result: getRpcResultSchema("annotations.list"),
  },
  "annotations.create": {
    scope: "write",
    params: AnnotationInput.extend({ commandId: ClientCommandId, artifactId: z.uuid(), revisionId: z.uuid() }),
    result: getRpcResultSchema("annotations.create"),
  },
  "annotations.updateStatus": {
    scope: "write",
    params: z.strictObject({ commandId: ClientCommandId, annotationId: z.uuid(), status: Annotation.shape.status }),
    result: getRpcResultSchema("annotations.updateStatus"),
  },
  // No external path is accepted over RPC. Only the local system picker may introduce a file.
  "preview.openFile": {
    scope: "read",
    params: z.strictObject({
      threadId: Id,
      source: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("workspace"), workspaceId: Id, path: ResourcePath, revision: FileRevision }),
        z.strictObject({ kind: z.literal("resource"), resource: ResourceRef }),
        z.strictObject({ kind: z.literal("pick"), title: text().min(1).max(200).optional() }),
        z.strictObject({ kind: z.literal("external"), previewSessionId: z.uuid() }),
      ]),
    }),
    result: getRpcResultSchema("preview.openFile"),
  },
  "preview.createSession": {
    scope: "read",
    params: z.strictObject({
      artifactId: z.uuid(),
      revisionId: z.uuid(),
      allowedActions: PreviewActions.optional(),
      frameOrigin: z.string().min(1).max(2048).optional(),
    }),
    result: getRpcResultSchema("preview.createSession"),
  },
  "preview.revokeSession": {
    scope: "read",
    params: z.strictObject({ previewSessionId: z.uuid() }),
    result: getRpcResultSchema("preview.revokeSession"),
  },
  "preview.bridgeAction": {
    scope: "read",
    params: BridgeEnvelope,
    result: getRpcResultSchema("preview.bridgeAction"),
  },
  "artifacts.outputs": {
    scope: "read",
    params: z.strictObject({ threadId: Id }),
    result: getRpcResultSchema("artifacts.outputs"),
  },
  "artifacts.list": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: getRpcResultSchema("artifacts.list"),
  },
  "artifacts.get": {
    scope: "read",
    params: z.object({ artifactId: z.uuid() }),
    result: getRpcResultSchema("artifacts.get"),
  },
  "artifacts.create": {
    scope: ["read", "write"],
    params: z.strictObject({
      commandId: ClientCommandId,
      threadId: Id,
      turnId: Id.optional(),
      title: Artifact.shape.title,
      kind: Artifact.shape.kind,
      draft: ArtifactDraft,
    }),
    result: getRpcResultSchema("artifacts.create"),
  },
  "artifacts.revise": {
    scope: ["read", "write"],
    params: z.strictObject({
      commandId: ClientCommandId,
      artifactId: z.uuid(),
      expectedHeadRevisionId: z.uuid(),
      sourceTurnId: Id.optional(),
      draft: ArtifactDraft,
    }),
    result: getRpcResultSchema("artifacts.revise"),
  },
  /** Resolve a composer catalog against an existing workspace. Never accept a client path. */
  "providers.workspaceCommands": {
    scope: "read",
    params: z.union([
      z.strictObject({
        provider: ProviderId,
        fresh: z.boolean().optional(),
        unbound: z.boolean().optional(),
        threadId: Id,
      }),
      z.strictObject({ provider: ProviderId, fresh: z.boolean().optional(), projectId: Id.nullable() }),
    ]),
    result: getRpcResultSchema("providers.workspaceCommands"),
  },
  /** Read whether the provider trusts an existing bound workspace directory. Never accept a client path. */
  "providers.workspaceTrust": {
    scope: "read",
    params: z.union([
      z.strictObject({ provider: ProviderId, fresh: z.boolean().optional(), threadId: Id }),
      z.strictObject({ provider: ProviderId, fresh: z.boolean().optional(), projectId: Id }),
    ]),
    result: getRpcResultSchema("providers.workspaceTrust"),
  },
  /** Local desktop only: explicitly grant folder trust for a bound workspace in the target provider. */
  "providers.trustWorkspace": {
    scope: ["read", "write"],
    params: z.union([
      z.strictObject({
        provider: ProviderId,
        threadId: Id,
        confirmationToken: z.string().regex(/^[a-f0-9]{64}$/),
      }),
      z.strictObject({
        provider: ProviderId,
        projectId: Id,
        confirmationToken: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    ]),
    result: getRpcResultSchema("providers.trustWorkspace"),
  },
  "providers.list": { scope: "read", params: z.object({}), result: getRpcResultSchema("providers.list") },
  /** Re-detects the provider (install, version, login), then rediscovers models and commands and re-reads quota. */
  "providers.refresh": {
    scope: ["read", "write"],
    params: z.object({ provider: ProviderId }),
    result: getRpcResultSchema("providers.refresh"),
  },
  /** Re-reads only the provider's quota without re-running model/command discovery (recovers if not ready). */
  "providers.refreshQuota": {
    scope: ["read", "write"],
    params: z.object({ provider: ProviderId }),
    result: getRpcResultSchema("providers.refreshQuota"),
  },
  "providers.redeemCodexReset": {
    scope: ["read", "admin"],
    params: z.strictObject({ key: ResetCard.shape.key, requestId: z.uuid() }),
    result: getRpcResultSchema("providers.redeemCodexReset"),
  },
  /** Re-checks provider status/models and queries upstream release channels for CLI updates. */
  "providers.checkUpdates": {
    scope: ["read", "write"],
    params: z.object({ provider: ProviderId.optional() }),
    result: getRpcResultSchema("providers.checkUpdates"),
  },
  /** Local desktop only. No caller-provided program, URL or arguments. */
  "providers.installRuntime": runtimeOperation("providers.installRuntime"),
  "providers.updateRuntime": {
    ...runtimeOperation("providers.updateRuntime"),
    params: runtimeOperationParams.extend({ targetId: z.string().length(64).optional() }),
  },
  "providers.rollbackRuntime": runtimeOperation("providers.rollbackRuntime"),
  "providers.cancelRuntime": runtimeOperation("providers.cancelRuntime"),
  "providers.login": runtimeOperation("providers.login"),
} as const satisfies Record<
  RpcMethod,
  { scope: Scope | readonly Scope[] | "command"; params: z.ZodType; result: z.ZodType }
>;

type AssertRpcMethodParity = [
  Exclude<keyof typeof RpcMethods, RpcMethod>,
  Exclude<RpcMethod, keyof typeof RpcMethods>,
] extends [never, never]
  ? true
  : never;
const rpcMethodParity: AssertRpcMethodParity = true;
void rpcMethodParity;

export type RpcParams<M extends RpcMethod> = z.infer<(typeof RpcMethods)[M]["params"]>;

export const ClientMessage = z.discriminatedUnion("type", [
  /** Must be the first frame; the Host answers `welcome` or closes on a version mismatch. */
  ProtocolRange.extend({
    type: z.literal("hello"),
    expectedEnvironmentId: EnvironmentId.optional(),
    clientPlatform: z.enum(["desktop", "web", "mobile"]).optional(),
  }).refine(validRange),
  z.object({ type: z.literal("request"), id: z.string().min(1).max(128), method: z.string(), params: z.unknown() }),
  /**
   * `orchestration`: a missing or null cursor requests a snapshot. Otherwise resume if valid,
   * then stream live batches. `providers`: sends all provider snapshots now and again whenever one changes.
   * `live`: sends the current live state (`live`), then `live.session`, `live.delta` and `live.mcpLogin` as they
   * happen.
   */
  z.strictObject({ type: z.literal("subscribe"), stream: Stream, cursor: SyncCursor.nullish() }),
  z.object({ type: z.literal("unsubscribe"), stream: Stream }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const HostMessage = getHostMessageUnionSchema();
export type HostMessage = ClientHostMessage;
