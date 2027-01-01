import { z } from "zod";
import { EnvironmentId } from "./host.ts";
import { Id, Timestamp } from "./ids.ts";
import { isWellFormedText } from "./text.ts";

// The "改动" Tab: files each conversation changed (`file_touches`), parallel edits of one
// file by two conversations, and the working tree's uncommitted changes as git reports them. Paths here are relative
// to the project folder, with `/`.

/** Paths one `files.recordTouches` carries; a turn that changed more records the first ones. */
export const FILE_TOUCHES_MAX = 500;
export const FILE_PATH_MAX_LENGTH = 4096;
/** Two conversations changing one file closer together than this is a parallel edit. */
export const FILE_CONFLICT_WINDOW_MS = 30 * 60 * 1000;
/** A parallel edit stays on show this long after the later of its two changes. */
export const FILE_CONFLICT_SHOW_MS = 24 * 60 * 60 * 1000;
/** The other conversations one recorded change of a file is checked against (the latest ones). */
export const FILE_CONFLICT_OTHERS_MAX = 5;
/** Files `git.changes` lists; `total` counts them all. */
export const GIT_CHANGES_MAX_FILES = 500;
/** Conversations listed per changed file (the latest to change it). */
export const FILE_TOUCHED_BY_MAX = 8;
/** The most of one file's diff `git.fileDiff` returns, well under the frame limit. */
export const GIT_FILE_DIFF_MAX_BYTES = 512 * 1024;

/**
 * `raw` as a path inside the project folder, or `null`: relative, `/` between parts, no empty, `.` or `..` part, no
 * NUL. Written one way only, so a path that is refused here can never point outside the folder by its spelling.
 */
export function projectRelativePath(raw: string): string | null {
  if (raw.length === 0 || raw.length > FILE_PATH_MAX_LENGTH || raw.includes("\0") || !isWellFormedText(raw)) {
    return null;
  }
  if (raw.startsWith("/")) return null;
  const parts = raw.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return raw;
}

export const RelativeFilePath = z
  .string()
  .refine((p) => projectRelativePath(p) !== null, "must be a path inside the project folder, relative, with `/`");

/** How a conversation's change of a file became known: its own edit tool, or the files compared after its turn. */
export const FileTouchSource = z.enum(["tool", "checkpoint"]);
export type FileTouchSource = z.infer<typeof FileTouchSource>;

/**
 * Conversation `threadId` changed `path` at `touchedAt`, close to `otherThreadId` changing it at `otherTouchedAt`
 * (within `FILE_CONFLICT_WINDOW_MS`). One per conversation, other conversation and path, kept up to date; the
 * other conversation has its own, the other way round. `notifiedAt`: when the conversation's agent was told, in the
 * message of a turn; a later change by the other conversation makes it due again (`null`).
 */
export const FileConflict = z.object({
  threadId: Id,
  otherThreadId: Id,
  projectId: Id,
  path: z.string(),
  touchedAt: Timestamp,
  otherTouchedAt: Timestamp,
  notifiedAt: Timestamp.nullable(),
});
export type FileConflict = z.infer<typeof FileConflict>;

/** How a file differs from HEAD, in git's terms; `untracked`: new and not ignored; `conflicted`: unmerged. */
export const ChangedFileStatus = z.enum([
  "modified",
  "added",
  "deleted",
  "renamed",
  "copied",
  "untracked",
  "conflicted",
]);
export type ChangedFileStatus = z.infer<typeof ChangedFileStatus>;

/** A conversation that changed the file, the latest change it recorded. */
export const FileToucher = z.object({ threadId: Id, touchedAt: Timestamp });
export type FileToucher = z.infer<typeof FileToucher>;

export const ChangedFile = z.object({
  path: z.string(),
  /** Renamed or copied from. */
  oldPath: z.string().nullable(),
  status: ChangedFileStatus,
  /** Some of the change is staged; some is not. */
  staged: z.boolean(),
  unstaged: z.boolean(),
  /** Lines against HEAD; `null` when not counted (binary, too large to count). */
  added: z.number().int().nonnegative().nullable(),
  removed: z.number().int().nonnegative().nullable(),
  binary: z.boolean(),
  /** True authors: conversations that directly changed the file, latest first (`FILE_TOUCHED_BY_MAX` at most). */
  touchedBy: z.array(FileToucher).max(FILE_TOUCHED_BY_MAX),
  /**
   * Display scope for the asked conversation: `true` when it or an effective delegated contribution in the same
   * workspace changed the file (whether or not the asked conversation itself is among `touchedBy`).
   */
  mine: z.boolean(),
});
export type ChangedFile = z.infer<typeof ChangedFile>;

export const GitChangesSummary = z.strictObject({
  total: z.number().int().nonnegative(),
  mine: z.number().int().nonnegative(),
  /** Binary files contribute no lines. Unknown totals are never reported as zero. */
  added: z.number().int().nonnegative().nullable(),
  removed: z.number().int().nonnegative().nullable(),
});

/**
 * The uncommitted changes in a conversation's project folder. `noProject`: a conversation without a project (its
 * scratch folder is not the user's work); `notRepo`: the folder is in no git repository.
 */
export const GitChanges = z.discriminatedUnion("state", [
  z.object({ state: z.literal("noProject") }),
  z.object({ state: z.literal("notRepo") }),
  z
    .object({
      state: z.literal("ready"),
      /** The repository's top folder; `live.gitChanged` names it. */
      top: z.string(),
      branch: z.string().nullable(),
      head: z.string().nullable(),
      files: z.array(ChangedFile).max(GIT_CHANGES_MAX_FILES),
      summary: GitChangesSummary,
      /** Every changed file in the folder; `truncated`: more than `files` lists. */
      total: z.number().int().nonnegative(),
      truncated: z.boolean(),
    })
    .refine(
      ({ total, summary, files, truncated }) =>
        total === summary.total &&
        summary.mine <= total &&
        files.length === Math.min(total, GIT_CHANGES_MAX_FILES) &&
        truncated === total > files.length &&
        files.filter((f) => f.mine).length <= summary.mine &&
        summary.mine <= total - files.filter((f) => !f.mine).length,
    ),
]);
export type GitChanges = z.infer<typeof GitChanges>;

/**
 * One file's change against HEAD, as a unified diff (a new untracked file as an added one). `binary`: git shows
 * no lines of it. `truncated`: cut at a hunk to `GIT_FILE_DIFF_MAX_BYTES` (empty when not even its first hunk fits).
 * An empty patch that is not truncated: the file has no change.
 */
export const GitFileDiff = z.object({
  path: z.string(),
  patch: z.string(),
  binary: z.boolean(),
  truncated: z.boolean(),
});
export type GitFileDiff = z.infer<typeof GitFileDiff>;

const GitObject = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const GitMode = z.enum(["100644", "100755", "120000", "160000"]);
const ChangeKind = z.enum(["add", "modify", "delete", "rename"]);
const PhysicalKey = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * A path's baseline state in Git `HEAD` (`"absent"` when missing or unborn, or `"<mode>:<oid>"`), aligned with
 * `beforeMode`/`afterMode` and `beforeDigest`/`afterDigest`.
 */
export const GitHeadState = z
  .string()
  .regex(/^(?:absent|(?:100644|100755|120000|160000):(?:[0-9a-f]{40}|[0-9a-f]{64}))$/)
  .refine((value) => value === "absent" || !/^0+$/.test(value.slice(7)), "invalid Git object id");
export type GitHeadState = z.infer<typeof GitHeadState>;

/** Immutable snapshot identities are pinned as well as their GC roots. Never trust a movable ref alone. */
export const TurnChangeSet = z.object({
  id: Id,
  environmentId: EnvironmentId,
  workspaceId: Id,
  workspaceVersion: z.number().int().positive(),
  checkoutId: Id.nullable(),
  turnId: Id,
  captureVersion: z.number().int().positive(),
  beforeRef: z.string().nullable(),
  afterRef: z.string().nullable(),
  beforeTree: GitObject.nullable(),
  afterTree: GitObject.nullable(),
  scopePrefix: z.string(),
  status: z.enum(["pending", "captured", "incomplete", "failed", "unavailable"]),
  complete: z.boolean(),
  failureReason: z.string().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type TurnChangeSet = z.infer<typeof TurnChangeSet>;

export const TurnFileChange = z
  .object({
    repoPath: RelativeFilePath,
    oldRepoPath: RelativeFilePath.nullable(),
    changeType: ChangeKind,
    beforePresent: z.boolean(),
    beforeDigest: GitObject.nullable(),
    beforeMode: GitMode.nullable(),
    afterPresent: z.boolean(),
    afterDigest: GitObject.nullable(),
    afterMode: GitMode.nullable(),
    toolEvidence: z.array(
      z.object({
        itemId: Id,
        repoPath: RelativeFilePath,
        change: ChangeKind,
        physicalKey: PhysicalKey,
        fileVersion: PhysicalKey,
      }),
    ),
    runtimeEvidence: z.object({
      physicalKey: PhysicalKey.nullable(),
      oldPhysicalKey: PhysicalKey.nullable(),
      headState: GitHeadState.optional(),
      oldHeadState: GitHeadState.optional(),
      indexState: GitHeadState.optional(),
      oldIndexState: GitHeadState.optional(),
    }),
    peerTouched: z.boolean(),
    attribution: z.enum(["confirmed", "conflict", "unknown"]),
    attributionReason: z.string().nullable(),
  })
  .refine(
    (f) =>
      (f.changeType === "rename") === (f.oldRepoPath !== null) &&
      (f.oldRepoPath !== null ||
        (f.runtimeEvidence.oldHeadState === undefined && f.runtimeEvidence.oldIndexState === undefined)) &&
      f.beforePresent === (f.changeType !== "add") &&
      f.afterPresent === (f.changeType !== "delete") &&
      f.beforePresent === (f.beforeDigest !== null) &&
      f.beforePresent === (f.beforeMode !== null) &&
      f.afterPresent === (f.afterDigest !== null) &&
      f.afterPresent === (f.afterMode !== null),
  );
export type TurnFileChange = z.infer<typeof TurnFileChange>;

export const TurnCapture = z.object({ set: TurnChangeSet, files: z.array(TurnFileChange) });
export type TurnCapture = z.infer<typeof TurnCapture>;

export const TaskChanges = z.object({
  status: z.enum(["complete", "incomplete", "conflict", "pending", "unavailable"]),
  patch: z.string(),
  files: z.number().int().nonnegative(),
  truncated: z.boolean(),
  paths: z.array(z.object({ repoPath: RelativeFilePath, oldRepoPath: RelativeFilePath.nullable() })),
});
export type TaskChanges = z.infer<typeof TaskChanges>;
