import { ResolvedAssetItem } from "./assets.ts";
import { z } from "zod";
import { EnvironmentId, HostCapabilities, HostIdentity, ProtocolRange, validRange } from "./host.ts";
import { DeviceSession, PairingOptions, type Scope, Scopes } from "./auth.ts";
import { ClientCommandId, Id, Timestamp } from "./ids.ts";
import { LiveDelta, LiveItem, LiveSession, McpLoginResult, McpLoginStart, ThreadGoal } from "./live.ts";
import {
  type ClientCommand,
  Workspace,
  DispatchResult,
  SyncCursor,
  CommandEnvelope,
  DeletionDigest,
  ViewSnapshot,
  THREAD_HISTORY_MAX_ITEMS,
  ViewHistory,
} from "./orchestration.ts";
import { TaskChanges, ChangedFile, GitChanges, GitFileDiff, RelativeFilePath } from "./changes.ts";
import {
  ResourcePath,
  ResourceRef,
  ResourceActionIntent,
  LocalResourceResolution,
  Annotation,
  AnnotationInput,
  LocatedAnnotation,
  ContentTarget,
  PreviewActions,
  PreviewGrant,
  BridgeEnvelope,
  PreviewBridgeResponse,
  Artifact,
  ArtifactDraft,
  ArtifactRef,
  ArtifactRevision,
  UserInputRef,
} from "./resources.ts";
import { McpServer, NativeCommand, ProviderId, ProviderSnapshot, StructuredTextParams } from "./providers.ts";
import {
  MESSAGE_SKILLS_MAX,
  OpaqueSkillIdentity,
  SKILL_NAME_MAX_LENGTH,
  SKILL_SOURCE_MAX_LENGTH,
} from "./conversation.ts";
import { UiLocale } from "./settings.ts";
import { isWellFormedText, text } from "./text.ts";

/** Supported locales for Host-generated exports (defaults to `"zh-CN"` when omitted). */
export const ExportLocale = UiLocale;
export type ExportLocale = UiLocale;

// WebSocket messages. One connection per client carries every request and subscription;
// each frame the Host sends must stay below 8 MiB or NSH drops the whole connection.

/** An instruction file a provider reads for the thread: project and user `AGENTS.md` / `CLAUDE.md`. */
export const RuleFile = z.object({
  path: z.string(),
  scope: z.enum(["project", "user"]),
  /** The providers that read it. */
  providers: z.array(ProviderId),
});
export type RuleFile = z.infer<typeof RuleFile>;

/** A repository's state as the overview shows it. */
export const GitStatus = z.object({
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
export type GitStatus = z.infer<typeof GitStatus>;

const GitRef = z
  .string()
  .min(1)
  .max(1024)
  .refine(isWellFormedText)
  .refine((v) => !v.includes("\0") && !v.startsWith("-"));
const WorktreeCommand = z.strictObject({ commandId: ClientCommandId, workspaceId: Id });
export const WorktreeBlock = z.enum([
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
export type WorktreeBlock = z.infer<typeof WorktreeBlock>;
export const WorktreeStatus = z.object({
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
  blockedReasons: z.array(WorktreeBlock),
  /** Inspection failed. With changedCount, Git counts are verified but active writer overlap is unknown.
   * Otherwise ignore the legacy status counters. */
  error: z.string().optional(),
  /** Non-ignored Git status entries (tracked and untracked). Absent on older Hosts. */
  changedCount: z.number().int().nonnegative().optional(),
});
export type WorktreeStatus = z.infer<typeof WorktreeStatus>;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** Client → Host frames above this are refused by the Host's WebSocket server. */
export const MAX_CLIENT_FRAME_BYTES = 1024 * 1024;
export const FILE_PREVIEW_BYTES = 512 * 1024;
export const FileEntry = z.object({
  name: z.string().min(1).max(255),
  path: ResourcePath,
  directory: z.boolean(),
  symlink: z.boolean(),
  size: z.int().nonnegative(),
});
export type FileEntry = z.infer<typeof FileEntry>;
const FileRevision = z.string().regex(/^[a-f0-9]{64}$/);
const DirectoryCursor = z.int().nonnegative();
const FileAddress = z.strictObject({ threadId: Id, path: ResourcePath });
const FileMetadata = z.object({ revision: FileRevision, size: z.int().nonnegative(), mime: z.string().max(200) });
const ResolvedFilePath = text()
  .min(1)
  .max(4096)
  .refine((path) => !path.includes("\0"));
export const FileResolution = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("resolved"),
    repoPath: ResourcePath,
    absolutePath: ResolvedFilePath,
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
    absolutePath: ResolvedFilePath,
  }),
]);
export type FileResolution = z.infer<typeof FileResolution>;
export const FILE_SEARCH_MAX_RESULTS = 200;
/** The most of a task's diff one response carries, well under the frame limit. */
export const TASK_CHANGES_MAX_BYTES = 2 * 1024 * 1024;
/** Files an undo preview lists; `total` says how many there are. */
export const UNDO_PREVIEW_MAX_FILES = 1000;

/** `threads.search` (⌘K): the longest query, and how many hits one response carries at most and by default. */
export const THREAD_SEARCH_QUERY_MAX = 200;
export const THREAD_SEARCH_MAX_RESULTS = 50;
export const THREAD_SEARCH_DEFAULT_RESULTS = 20;
/** The most of a message a hit shows around its match, an ellipsis at a cut end included. */
export const THREAD_SEARCH_SNIPPET_MAX = 200;

/**
 * A message whose text, as the user sees it, holds the query: where it is (to open the conversation at it) and the
 * part around the match. `match`: where the query is in `snippet`, `null` when it cannot say (case folding changed
 * the text's length there).
 */
export const MessageSearchHit = z.object({
  threadId: Id,
  itemId: Id,
  ordinal: z.number().int().positive(),
  kind: z.enum(["user_message", "assistant_message"]),
  snippet: z.string(),
  match: z.object({ start: z.number().int().nonnegative(), length: z.number().int().positive() }).nullable(),
  createdAt: Timestamp,
});
export type MessageSearchHit = z.infer<typeof MessageSearchHit>;

/** What undoing a turn does to one file: put back its earlier content, or remove a file it added. */
export const FileUndo = z.object({ path: z.string(), action: z.enum(["restore", "remove"]) });
export type FileUndo = z.infer<typeof FileUndo>;
const UndoFiles = z.object({ files: z.array(FileUndo), total: z.number().int().nonnegative() });
const UndoPreview = UndoFiles.extend({ planId: Id, expiresAt: Timestamp });
const FrozenRestore = z.object({
  /** Computed for this reader only. Older Hosts omit it, which never grants access. */
  canResolve: z.boolean().optional(),
  planId: Id,
  status: z.enum(["partial", "unknown"]),
  detail: z.string(),
  affectedFiles: z.array(FileUndo),
});
export type FrozenRestore = z.infer<typeof FrozenRestore>;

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
  "thread.sendMessage": ["write", "exec"],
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
} as const satisfies Record<ClientCommand["type"], readonly Scope[]>;

const sessionTarget = z.object({ sessionId: z.uuid() });
export const RpcMethods = {
  "auth.createPairing": {
    scope: "admin",
    params: PairingOptions,
    result: z.object({ pairingCode: z.string(), expiresAt: z.number().int() }),
  },
  "auth.listSessions": { scope: "admin", params: z.object({}), result: z.array(DeviceSession) },
  "auth.revokeSession": { scope: "admin", params: sessionTarget, result: z.object({}) },
  "auth.updateSessionScopes": {
    scope: "admin",
    params: sessionTarget.extend({ scopes: Scopes }),
    result: DeviceSession,
  },
  "worktree.list": { scope: "read", params: z.strictObject({ projectId: Id }), result: z.array(WorktreeStatus) },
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
    result: z.object({ workspace: Workspace, checkoutId: Id, branch: z.string(), baseRef: z.string() }),
  },
  "worktree.deliver": {
    scope: "write",
    params: WorktreeCommand.extend({
      strategy: z.enum(["fast_forward", "merge", "cherry_pick"]),
      targetBranch: GitRef.optional(),
      removeAfter: z.boolean().optional(),
      deleteBranch: z.boolean().optional(),
    }),
    result: z.object({
      status: z.enum(["delivered", "nothing_to_deliver", "conflict"]),
      deliveredCommit: z.string().optional(),
      targetBranch: z.string(),
      conflicts: z.array(z.string()).optional(),
      removed: z.boolean().optional(),
      branchDeleted: z.boolean().optional(),
      cleanupBlockedReasons: z.array(WorktreeBlock).optional(),
    }),
  },
  "worktree.retain": { scope: "write", params: WorktreeCommand, result: z.object({ workspace: Workspace }) },
  "worktree.remove": {
    scope: "write",
    params: WorktreeCommand.extend({ deleteBranch: z.boolean().optional(), allowUnmerged: z.boolean().optional() }),
    result: z.object({ workspaceId: Id, removed: z.literal(true), branchDeleted: z.boolean() }),
  },
  /** Answers at once; the client's heartbeat, to tell a hung Host from a quiet one. */
  "host.ping": { scope: "read", params: z.object({}), result: z.object({}) },
  "data.clearPreview": {
    scope: "admin",
    params: z.object({}),
    result: z.object({
      environmentId: z.uuid(),
      expectedScope: DeletionDigest,
      threads: z.number().int().nonnegative(),
      projects: z.number().int().nonnegative(),
    }),
  },
  "orchestration.dispatch": { scope: "command", params: CommandEnvelope, result: DispatchResult },
  /** The whole snapshot in one response; can fail with `frame_too_large`, where the `orchestration` stream would not. */
  "orchestration.snapshot": { scope: "read", params: z.object({}), result: ViewSnapshot },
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
    result: z.object({
      threads: z.number().int().nonnegative(),
      running: z.number().int().nonnegative(),
      digest: DeletionDigest,
      restart: z.object({ provider: ProviderId, othersRunning: z.number().int().nonnegative() }).nullable(),
    }),
  },
  /**
   * Items and requests before ordinal `beforeOrdinal` (`null`: the latest), at most `limit` of them together
   * (fewer when the page would be too large), with the turns they belong to.
   */
  "thread.history": {
    scope: "read",
    params: z.object({
      threadId: Id,
      beforeOrdinal: z.number().int().positive().nullable(),
      limit: z.number().int().positive().max(THREAD_HISTORY_MAX_ITEMS),
    }),
    result: ViewHistory,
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
    result: z.discriminatedUnion("outcome", [
      /** Ended (or nothing was running). */
      z.object({ outcome: z.literal("stopped") }),
      z.object({
        outcome: z.literal("restart_required"),
        provider: ProviderId,
        othersRunning: z.number().int().nonnegative(),
      }),
      /** Not even forcing worked; the turn stays running and a later call tries again. */
      z.object({ outcome: z.literal("failed") }),
    ]),
  },
  /**
   * Ends the thread's goal where the provider can do so outside a message (Codex, which keeps going
   * on its own otherwise): opens the session if needed. Claude ends one with the `/goal clear` message instead.
   */
  /** Reads the thread's active goal; opens a persisted Codex session if one is bound. */
  "thread.goal.get": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: z.object({ goal: ThreadGoal.nullable() }),
  },
  "thread.goal.clear": { scope: "exec", params: z.object({ threadId: Id }), result: z.object({}) },
  /** Live status of the MCP servers the thread's provider session sees (opens the session if needed). */
  "mcp.status": { scope: "read", params: z.object({ threadId: Id }), result: z.array(McpServer) },
  /**
   * Starts signing in to an MCP server through the thread's provider session (opened if needed). The end arrives
   * on the `live` stream as `live.mcpLogin`.
   */
  "mcp.login": {
    scope: "admin",
    params: z.object({ threadId: Id, server: z.string().min(1).max(200) }),
    result: McpLoginStart,
  },
  /** The redirect URL the browser landed on, when the sign-in expects it (Claude). Resolves once it is accepted. */
  "mcp.submitCallback": {
    scope: "admin",
    params: z.object({ threadId: Id, server: z.string().min(1).max(200), callbackUrl: z.string().min(1).max(8192) }),
    result: z.object({}),
  },
  /**
   * Pauses the Host-side auto-resolve countdown of a non-blocking `user_input` request while the user is interacting
   * with it (idempotent; carries only ids, never drafts or answers).
   */
  "request.pauseAutoResolve": {
    scope: "approve",
    params: z.object({ threadId: Id, requestId: Id }),
    result: z.object({ paused: z.boolean() }),
  },
  "files.context": {
    scope: "read",
    params: z.strictObject({ threadId: Id }),
    result: z.object({
      workspaceId: Id,
      environmentId: EnvironmentId,
      checkoutId: Id,
      name: z.string(),
      git: z.boolean(),
    }),
  },
  "files.listDir": {
    scope: "read",
    params: z.strictObject({
      threadId: Id,
      dir: z.union([z.literal(""), ResourcePath]),
      cursor: DirectoryCursor.optional(),
      limit: z.int().min(1).max(256).optional(),
    }),
    result: z.object({ entries: z.array(FileEntry).max(256), cursor: DirectoryCursor.nullable() }),
  },
  "files.stat": {
    scope: "read",
    params: FileAddress,
    result: z.discriminatedUnion("exists", [
      z.object({ exists: z.literal(false) }),
      FileMetadata.extend({ exists: z.literal(true), kind: z.enum(["file", "directory", "symlink", "other"]) }),
    ]),
  },
  "files.read": {
    scope: "read",
    params: FileAddress.extend({ ifRevision: FileRevision.optional() }),
    result: z.union([
      z.strictObject({ notModified: z.literal(true) }),
      z.strictObject({ missing: z.literal(true) }),
      FileMetadata.extend({ binary: z.literal(true) }),
      FileMetadata.extend({
        binary: z.literal(false),
        text: z.string().max(FILE_PREVIEW_BYTES),
        truncated: z.boolean(),
      }),
    ]),
  },
  "files.resolve": {
    scope: "read",
    params: z.strictObject({ threadId: Id, path: ResolvedFilePath }),
    result: FileResolution,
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
    result: z.object({ paths: z.array(z.string()), truncated: z.boolean() }),
  },
  /**
   * What undoing the thread's latest turn would change now. Fails with the reason when there is
   * nothing to undo (not a git repository, no checkpoint, a later turn, already undone, still running).
   */
  "turn.undoPreview": { scope: "read", params: z.object({ threadId: Id, turnId: Id }), result: UndoPreview },
  /** Puts the files back as they were before the turn, if they are still as previewed; returns what changed. */
  "turn.undo": {
    scope: "write",
    params: z.object({ commandId: ClientCommandId, threadId: Id, turnId: Id, planId: Id }),
    result: UndoFiles,
  },
  /**
   * What rolling the thread back to before `fromTurnId` would discard, for its confirmation: the turns and
   * messages that go, and what putting the files back as they were before that turn would change (`files`, with the
   * plan ID `thread.rollback` takes), or why that is not offered (`filesUnavailable`: not a git repository, no
   * checkpoint; neither for a conversation without a project, which has no files of its own). Refused like the rollback itself (`thread_busy`, `turn_locked`, `tasks_running`, …). `scope`
   * names what it counted, for the rollback to check it still holds.
   */
  "thread.rollbackPreview": {
    scope: "read",
    params: z.object({ threadId: Id, fromTurnId: Id }),
    result: z.object({
      scope: z.string().max(200),
      turns: z.number().int().positive(),
      messages: z.number().int().nonnegative(),
      files: UndoPreview.nullable(),
      filesUnavailable: z.string().nullable(),
      filesUnavailableReason: z.string().nullable().optional(),
      frozenRestore: FrozenRestore.nullable(),
    }),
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
    result: z.object({ files: UndoFiles.nullable() }),
  },
  /**
   * Whether a confirmed `thread.rollback` (`operationId`) has committed. Runs in the thread's exclusive
   * queue so it waits for any accepted rollback in flight before reading its command receipt.
   */
  "thread.rollbackStatus": {
    scope: "read",
    params: z.object({ threadId: Id, operationId: Id }),
    // Resolution lifts the write barrier without changing the historical file outcome.
    result: z.object({
      status: z.enum(["committed", "not_started", "partial", "unknown"]),
      resolved: z.boolean().optional(),
    }),
  },
  /** Also works on an empty or newly mounted conversation. */
  "restore.frozen": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: z.object({ frozenRestore: FrozenRestore.nullable() }),
  },
  "restore.resolveFrozen": {
    scope: "write",
    params: z.object({ commandId: ClientCommandId, planId: Id }),
    result: z.object({}),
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
    result: z.object({ throughTurnId: Id }),
  },
  /**
   * Opens or reuses a shared side chat. Closing a panel is device-local.
   */
  "thread.side.open": {
    scope: ["write", "exec"],
    params: z.strictObject({ commandId: ClientCommandId, threadId: Id }),
    result: z.object({ sideThreadId: Id }),
  },
  "thread.side.preview": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: z.object({ expectedVersion: DeletionDigest }),
  },
  /**
   * "转为子会话": the side chat becomes a child conversation of its owner in the sidebar, with the owner's record up to
   * where the side chat branched (in provider copies where they can be made) and the side chat's own. Returns it.
   */
  "thread.side.promote": {
    scope: ["write", "exec"],
    params: z.object({ commandId: ClientCommandId, sideThreadId: Id }),
    result: z.object({ threadId: Id }),
  },
  /** Only confirmed per-turn patches. Missing or ambiguous evidence is explicit even with zero files. */
  "task.changes": {
    scope: "read",
    params: z.object({ taskId: Id }),
    result: TaskChanges,
  },
  /** Default checkout for a new session. The Host resolves the project, never a client-supplied path. */
  "git.branchInfo": {
    scope: "read",
    params: z.strictObject({ projectId: Id }),
    result: z
      .strictObject({ branch: z.string().nullable(), head: z.string().nullable(), atRoot: z.boolean() })
      .nullable(),
  },
  /** The overview's Git section, null outside a repository. This read does not subscribe. */
  "git.status": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: GitStatus.nullable(),
  },
  /** Idempotent per live socket and thread. Disable or close the stream to release the lease. */
  "git.watchChanges": {
    scope: "read",
    params: z.strictObject({ threadId: Id, workspaceId: Id, enabled: z.boolean() }),
    result: z.strictObject({ top: z.string().nullable() }),
  },
  /** Exact current path, regardless of list truncation. Null only for an unchanged file. */
  "git.fileChange": {
    scope: "read",
    params: z.strictObject({ threadId: Id, workspaceId: Id, path: RelativeFilePath }),
    result: ChangedFile.nullable(),
  },
  /**
   * The "改动" Tab: the uncommitted changes in the thread's project folder, as git reports them against
   * HEAD (untracked files that are not ignored included), at most `GIT_CHANGES_MAX_FILES` of them, each with the
   * conversations that changed it (`file_touches`). The summary covers all files before truncation. Fails with git's own error when git cannot read the folder.
   */
  "git.changes": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: GitChanges,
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
    result: GitFileDiff,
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
    result: z.object({ hits: z.array(MessageSearchHit), hasMore: z.boolean() }),
  },
  /** The instruction files in effect for the thread, the ones that exist. */
  "rules.files": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: z.object({ files: z.array(RuleFile) }),
  },
  /**
   * "Export all conversations": writes each conversation as Markdown into a new folder under
   * `directory` (absolute); the folder made and how many files it holds.
   */
  "export.markdown": {
    scope: "export",
    params: z.object({ directory: z.string().min(1).max(4096), locale: ExportLocale.optional() }),
    result: z.object({ folder: z.string(), files: z.number().int().nonnegative() }),
  },
  /** Keeps a copy of a local file (dropped or pasted from the file manager) as an attachment. */
  "resources.import": {
    scope: ["write", "admin"],
    params: z.object({ path: z.string().min(1).max(4096) }),
    result: UserInputRef,
  },
  "resources.resolveLocal": {
    scope: "read",
    params: z.strictObject({ ref: ResourceRef, intent: ResourceActionIntent }),
    result: LocalResourceResolution,
  },
  "assets.resolve": {
    scope: "read",
    params: z.strictObject({
      threadId: Id,
      turnId: Id.optional(),
      targets: z.array(z.string().min(1).max(8192)).min(1).max(32),
      includeImageTicket: z.boolean().optional(),
    }),
    result: z.array(ResolvedAssetItem).max(32),
  },
  "resources.grantRead": {
    scope: "read",
    params: ContentTarget,
    result: z.strictObject({ ticket: z.string(), expiresAt: Timestamp }),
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
    result: z.strictObject({
      items: z.array(LocatedAnnotation),
      nextCursor: z.strictObject({ createdAt: Timestamp, id: z.uuid() }).nullable(),
    }),
  },
  "annotations.create": {
    scope: "write",
    params: AnnotationInput.extend({ commandId: ClientCommandId, artifactId: z.uuid(), revisionId: z.uuid() }),
    result: Annotation,
  },
  "annotations.updateStatus": {
    scope: "write",
    params: z.strictObject({ commandId: ClientCommandId, annotationId: z.uuid(), status: Annotation.shape.status }),
    result: z.strictObject({}),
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
    result: z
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
  },
  "preview.createSession": {
    scope: "read",
    params: z.strictObject({
      artifactId: z.uuid(),
      revisionId: z.uuid(),
      allowedActions: PreviewActions.optional(),
      frameOrigin: z.string().min(1).max(2048).optional(),
      inlineScriptHashes: z
        .array(z.string().regex(/^[0-9a-f]{64}$/))
        .max(32)
        .optional(),
      inlineStyleHashes: z
        .array(z.string().regex(/^[0-9a-f]{64}$/))
        .max(32)
        .optional(),
    }),
    result: PreviewGrant,
  },
  "preview.revokeSession": {
    scope: "read",
    params: z.strictObject({ previewSessionId: z.uuid() }),
    result: z.strictObject({}),
  },
  "preview.bridgeAction": { scope: "read", params: BridgeEnvelope, result: PreviewBridgeResponse },
  "artifacts.list": {
    scope: "read",
    params: z.object({ threadId: Id }),
    result: z.array(Artifact),
  },
  "artifacts.get": {
    scope: "read",
    params: z.object({ artifactId: z.uuid() }),
    result: z.object({
      artifact: Artifact,
      headRevision: ArtifactRevision,
      revisions: z.array(ArtifactRevision),
      ref: ArtifactRef,
    }),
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
    result: ArtifactRef,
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
    result: ArtifactRef,
  },
  /** Resolve a composer catalog against an existing workspace. Never accept a client path. */
  "providers.workspaceCommands": {
    scope: "read",
    params: z.union([
      z.strictObject({ provider: ProviderId, threadId: Id }),
      z.strictObject({ provider: ProviderId, projectId: Id.nullable() }),
    ]),
    result: z.object({ commands: z.array(NativeCommand), error: z.string().nullable() }),
  },
  /** Batch-resolve draft skill selections against a target provider/workspace without leaking host paths. */
  "skills.resolveDraft": {
    scope: "read",
    params: z.union([
      z.strictObject({
        provider: ProviderId,
        threadId: Id,
        mentions: z
          .array(
            z.strictObject({
              name: text().min(1).max(SKILL_NAME_MAX_LENGTH),
              identity: OpaqueSkillIdentity.optional(),
              source: text().min(1).max(SKILL_SOURCE_MAX_LENGTH).nullable().optional(),
            }),
          )
          .max(MESSAGE_SKILLS_MAX),
      }),
      z.strictObject({
        provider: ProviderId,
        projectId: Id.nullable(),
        mentions: z
          .array(
            z.strictObject({
              name: text().min(1).max(SKILL_NAME_MAX_LENGTH),
              identity: OpaqueSkillIdentity.optional(),
              source: text().min(1).max(SKILL_SOURCE_MAX_LENGTH).nullable().optional(),
            }),
          )
          .max(MESSAGE_SKILLS_MAX),
      }),
    ]),
    result: z.object({
      results: z.array(
        z.object({
          status: z.enum(["resolved", "missing", "ambiguous"]),
          command: NativeCommand.optional(),
        }),
      ),
      error: z.string().nullable(),
    }),
  },
  "providers.list": { scope: "read", params: z.object({}), result: z.array(ProviderSnapshot) },
  /** Re-detects the provider (install, version, login), then rediscovers models and commands and re-reads quota. */
  "providers.refresh": {
    scope: ["read", "write"],
    params: z.object({ provider: ProviderId }),
    result: ProviderSnapshot,
  },
  /** Re-reads only the provider's quota without re-running model/command discovery (recovers if not ready). */
  "providers.refreshQuota": {
    scope: ["read", "write"],
    params: z.object({ provider: ProviderId }),
    result: ProviderSnapshot,
  },
  /** Re-checks provider status/models and queries upstream release channels for CLI updates. */
  "providers.checkUpdates": {
    scope: ["read", "write"],
    params: z.object({ provider: ProviderId.optional() }),
    result: z.array(ProviderSnapshot),
  },
  /** Local desktop only. No caller-provided program, URL or arguments. */
  "providers.setup": {
    scope: ["read", "admin"],
    params: z.strictObject({
      provider: z.literal("antigravity"),
      action: z.enum(["install", "login", "cancel"]),
      requestId: z.uuid(),
    }),
    result: z.object({
      outcome: z.enum(["success", "cancelled", "timeout", "failed", "busy"]),
      snapshot: ProviderSnapshot,
    }),
  },
  /** Updates a provider CLI in place when its install source supports safe updating, then refreshes its snapshot. */
  "providers.update": {
    scope: ["read", "admin"],
    params: z.object({ provider: ProviderId }),
    result: z.object({
      snapshot: ProviderSnapshot,
      previousVersion: z.string().nullable(),
      currentVersion: z.string().nullable(),
    }),
  },
} as const satisfies Record<
  string,
  { scope: Scope | readonly Scope[] | "command"; params: z.ZodType; result: z.ZodType }
>;
export type RpcMethod = keyof typeof RpcMethods;
export type RpcParams<M extends RpcMethod> = z.infer<(typeof RpcMethods)[M]["params"]>;
export type RpcResult<M extends RpcMethod> = z.infer<(typeof RpcMethods)[M]["result"]>;

/**
 * `orchestration`: authorized batches with replay. `providers`: the current provider snapshots, pushed on change.
 * `live`: streaming text and session state that is not persisted.
 */
export const Stream = z.enum(["orchestration", "providers", "live"]);
export type Stream = z.infer<typeof Stream>;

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

export const Welcome = HostIdentity.extend({
  type: z.literal("welcome"),
  protocolVersion: z.number().int().positive(),
  hostPid: z.number().int().positive(),
  capabilities: HostCapabilities,
}).refine((welcome) => welcome.mode === welcome.capabilities.mode);
export type Welcome = z.infer<typeof Welcome>;

export const HostMessage = z.discriminatedUnion("type", [
  Welcome,
  z.object({ type: z.literal("response"), id: z.string(), ok: z.literal(true), result: z.unknown() }),
  z.object({ type: z.literal("responseError"), id: z.string(), error: RpcError }),
  z.object({
    type: z.literal("subscribed"),
    stream: z.literal("orchestration"),
    cursor: SyncCursor,
    headCursor: SyncCursor,
  }),
  z.object({
    type: z.literal("eventBatch"),
    stream: z.literal("orchestration"),
    prevCursor: SyncCursor,
    nextCursor: SyncCursor,
    events: z.array(z.unknown()),
  }),
  /** Replace the view and checkpoint together, only after the final frame. */
  z.object({
    type: z.literal("snapshot"),
    stream: z.literal("orchestration"),
    cursor: SyncCursor,
    snapshot: ViewSnapshot,
    final: z.boolean(),
  }),
  /** All provider snapshots (stream `providers`). */
  z.object({ type: z.literal("providers"), snapshots: z.array(ProviderSnapshot) }),
  /** Stream `live`: replaces the subscriber's live state; split like `snapshot` when large (`final`). */
  z.object({
    type: z.literal("live"),
    sessions: z.array(LiveSession),
    items: z.array(LiveItem),
    final: z.boolean(),
  }),
  z.object({ type: z.literal("live.session"), session: LiveSession }),
  z.object({ type: z.literal("live.delta"), delta: LiveDelta }),
  z.object({ type: z.literal("live.mcpLogin"), result: McpLoginResult }),
  /** A subscribed workspace or its Git metadata changed. Refetch the inventory. */
  z.object({ type: z.literal("live.gitChanged"), top: z.string() }),
  /** Connection-level problem not tied to a request. */
  z.object({ type: z.literal("error"), error: RpcError }),
]);
export type HostMessage = z.infer<typeof HostMessage>;
