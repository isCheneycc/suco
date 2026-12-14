// Files each conversation changed and parallel edits of one file: `files.recordTouches` and
// `files.markConflictsNotified`. Pure apart from reading projections, like every decider.
import { isDeepStrictEqual } from "node:util";
import {
  type Command,
  FILE_CONFLICT_OTHERS_MAX,
  FILE_CONFLICT_WINDOW_MS,
  type FileConflict,
  type Thread,
} from "@suco/protocol";
import type { DecideContext } from "./decider.ts";
import type { ReadModel } from "./readModel.ts";
import type { EventDraft } from "./types.ts";

type RecordTouches = Extract<Command, { type: "files.recordTouches" }>;
type MarkNotified = Extract<Command, { type: "files.markConflictsNotified" }>;

/** The conversations above `thread` (its parent, theirs, …). */
function ancestors(read: ReadModel, thread: Thread): Set<string> {
  const out = new Set<string>();
  let id = thread.parentThreadId;
  while (id !== null && !out.has(id)) {
    out.add(id);
    id = read.thread(id)?.parentThreadId ?? null;
  }
  return out;
}

/**
 * Whether two conversations' changes of one file count as a parallel edit: both there and not archived, and neither
 * above the other (a conversation and the child it delegated to, or started, work on one thing in turn).
 */
function parallel(read: ReadModel, thread: Thread, mine: Set<string>, other: Thread | undefined): other is Thread {
  if (!other || other.archivedAt !== null || other.id === thread.id) return false;
  return !mine.has(other.id) && !ancestors(read, other).has(thread.id);
}

/**
 * The parallel edit `fresh` stands for, as it is to be stored, or `null` when the stored one already says it. Due
 * again (`notifiedAt` cleared) only when the other conversation changed the file after the stored change.
 */
function updated(existing: FileConflict | undefined, fresh: Omit<FileConflict, "notifiedAt">): FileConflict | null {
  if (!existing) return { ...fresh, notifiedAt: null };
  const renewed = fresh.otherTouchedAt > existing.otherTouchedAt;
  const next: FileConflict = {
    ...fresh,
    touchedAt: Math.max(existing.touchedAt, fresh.touchedAt),
    otherTouchedAt: Math.max(existing.otherTouchedAt, fresh.otherTouchedAt),
    notifiedAt: renewed ? null : existing.notifiedAt,
  };
  return isDeepStrictEqual(next, existing) ? null : next;
}

/** What one `files.touched` carries at most, well within a frame (8 MiB) even as JSON with its header. */
const EVENT_BUDGET_BYTES = 1024 * 1024;

export function recordTouches(command: RecordTouches, { readModel: read, now }: DecideContext): EventDraft[] {
  // When it happened, never later than now: an effect run late (a Host restarted) keeps its time.
  const at = Math.min(command.touchedAt ?? now, now);
  const thread = read.thread(command.threadId);
  // Gone, or without a project (a scratch folder is not the user's work): nothing to keep. Nor for a side chat, kept out
  // of parallel edits: read-only by default, and gone once its panel is done with.
  if (!thread || thread.projectId === null || thread.origin === "side") return [];
  const projectId = thread.projectId;
  const keys = new Map(command.paths.map((path, index) => [path, command.identities?.[index]]));
  let paths = [...keys.keys()];
  if (command.source === "checkpoint" && command.turnId !== null) {
    const turnId = command.turnId;
    const since = read.turn(turnId)?.createdAt ?? now;
    paths = paths.filter((path) => {
      // Known from the turn's own tool already: that record stays as it is.
      if (read.fileTouch(thread.id, path)?.turnId === turnId) return false;
      // Another conversation's edit tool changed it while the turn ran: theirs, not this thread's.
      // Check `toolAt` (not `touchedAt`), which stays at the tool's own time even after merging with a later checkpoint.
      return !read
        .fileTouchesSince(projectId, path, since, thread.id, keys.get(path))
        .some((t) => t.toolAt !== null && t.toolAt >= since);
    });
  }
  if (paths.length === 0) return [];
  const mine = ancestors(read, thread);
  const events: EventDraft[] = [];
  let batch: { paths: string[]; conflicts: FileConflict[]; bytes: number } = { paths: [], conflicts: [], bytes: 0 };
  const flush = () => {
    if (batch.paths.length === 0) return;
    events.push({
      type: "files.touched",
      payload: {
        threadId: thread.id,
        projectId,
        turnId: command.turnId,
        source: command.source,
        paths: batch.paths,
        ...(command.identities ? { identities: batch.paths.map((path) => keys.get(path)!) } : {}),
        touchedAt: at,
        conflicts: batch.conflicts,
      },
    });
    batch = { paths: [], conflicts: [], bytes: 0 };
  };
  for (const path of paths) {
    const conflicts: FileConflict[] = [];
    const others = read
      .fileTouchesWithin(
        projectId,
        path,
        at - FILE_CONFLICT_WINDOW_MS,
        at + FILE_CONFLICT_WINDOW_MS,
        thread.id,
        keys.get(path),
      )
      .filter((t) => parallel(read, thread, mine, read.thread(t.threadId)))
      .slice(0, FILE_CONFLICT_OTHERS_MAX);
    for (const other of others) {
      const ours = updated(read.fileConflict(thread.id, other.threadId, path), {
        projectId,
        path,
        threadId: thread.id,
        otherThreadId: other.threadId,
        touchedAt: at,
        otherTouchedAt: other.touchedAt,
      });
      const theirs = updated(read.fileConflict(other.threadId, thread.id, other.path), {
        projectId: other.projectId,
        path: other.path,
        threadId: other.threadId,
        otherThreadId: thread.id,
        touchedAt: other.touchedAt,
        otherTouchedAt: at,
      });
      if (ours) conflicts.push(ours);
      if (theirs) conflicts.push(theirs);
    }
    // A file with what it brings goes in the current event while that stays within its budget.
    const bytes = Buffer.byteLength(JSON.stringify([path, keys.get(path), conflicts])) + 1;
    if (batch.bytes + bytes > EVENT_BUDGET_BYTES) flush();
    batch.paths.push(path);
    batch.conflicts.push(...conflicts);
    batch.bytes += bytes;
  }
  flush();
  return events;
}

export function markConflictsNotified(command: MarkNotified, { readModel: read, now }: DecideContext): EventDraft[] {
  const conflicts = command.conflicts.filter((c) => {
    const stored = read.fileConflict(command.threadId, c.otherThreadId, c.path);
    return stored !== undefined && stored.notifiedAt === null && stored.otherTouchedAt === c.otherTouchedAt;
  });
  if (conflicts.length === 0) return [];
  return [
    {
      type: "files.conflictsNotified",
      payload: {
        threadId: command.threadId,
        turnId: command.turnId,
        conflicts: conflicts.map(({ otherThreadId, path }) => ({ otherThreadId, path })),
        notifiedAt: now,
      },
    },
  ];
}
