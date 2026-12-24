// What the right panel's "改动" Tab shows: the project folder's uncommitted files by scope,
// the parallel edits of the open conversation, and how tall a file's diff is. Pure (no NSH imports) so node:test can
// cover it.
import {
  type ChangedFile,
  type ChangedFileStatus,
  FILE_CONFLICT_SHOW_MS,
  type FileToucher,
  type FileConflict,
} from "@suco/protocol/client";
import type { OrchestrationState } from "./orchestrationState.ts";
import type { DiffQuery } from "./diffData.ts";
import { tr } from "./i18n.ts";

/** `all`: every uncommitted file of the folder; `thread`: those the open conversation changed; `overlap`: files
 * modified in parallel with another active conversation. */
export type ChangesScope = "all" | "thread" | "overlap";

/** Falls back to `all` when `overlap` is selected after all parallel edits have cleared or expired. */
export function effectiveChangesScope(scope: ChangesScope, hasOverlaps: boolean): ChangesScope {
  return scope === "overlap" && !hasOverlaps ? "all" : scope;
}

export function touchAffectsThread(
  threadId: string,
  projectId: string | null | undefined,
  touch: { projectId: string; conflicts: FileConflict[] },
): boolean {
  return (
    touch.projectId === projectId ||
    touch.conflicts.some((c) => c.threadId === threadId || c.otherThreadId === threadId)
  );
}

export type StatusTone = "neutral" | "success" | "danger" | "warning";

export const CHANGE_STATUS: Record<ChangedFileStatus, { readonly label: string; tone: StatusTone }> = {
  modified: {
    get label() {
      return tr("changes.status.modified");
    },
    tone: "neutral",
  },
  added: {
    get label() {
      return tr("changes.status.added");
    },
    tone: "success",
  },
  untracked: {
    get label() {
      return tr("changes.status.untracked");
    },
    tone: "success",
  },
  deleted: {
    get label() {
      return tr("changes.status.deleted");
    },
    tone: "danger",
  },
  renamed: {
    get label() {
      return tr("changes.status.renamed");
    },
    tone: "neutral",
  },
  copied: {
    get label() {
      return tr("changes.status.copied");
    },
    tone: "neutral",
  },
  conflicted: {
    get label() {
      return tr("changes.status.conflicted");
    },
    tone: "warning",
  },
};

/** `thread`: the files the conversation the changes were read for changed (`mine`, kept by the Host). */
export function scopeFiles(files: readonly ChangedFile[], scope: ChangesScope): ChangedFile[] {
  return scope === "thread" ? files.filter((f) => f.mine) : [...files];
}

/** An overlapping file from `threadConflicts`, paired with its live Git entry when present in the changes list. */
export interface OverlapEntry {
  readonly group: ConflictGroup;
  readonly file: ChangedFile | null;
}

/** Joins parallel-edit groups (preserving latest-first order) with matching uncommitted Git files when available. */
export function overlapEntries(groups: readonly ConflictGroup[], files: readonly ChangedFile[]): OverlapEntry[] {
  const byPath = new Map(files.map((f) => [f.path, f]));
  return groups.map((group) => ({ group, file: byPath.get(group.path) ?? null }));
}

/** The other conversations that changed a file and are still there, latest first. */
export function otherTouchers(file: ChangedFile, threadId: string, state: OrchestrationState): FileToucher[] {
  return file.touchedBy.filter((t) => t.threadId !== threadId && state.threads.has(t.threadId));
}

/** A file the open conversation and others changed close together: the others, latest first. */
export interface ConflictGroup {
  path: string;
  others: { threadId: string; touchedAt: number }[];
  /** The later change of any of them: the order groups show in. */
  latest: number;
}

/**
 * The open conversation's parallel edits still on show (`FILE_CONFLICT_SHOW_MS`) by file, latest first: only those
 * whose other conversation is still there and not archived.
 */
export function threadConflicts(state: OrchestrationState, threadId: string, now: number): ConflictGroup[] {
  const groups = new Map<string, ConflictGroup>();
  for (const c of state.fileConflicts.values()) {
    if (c.threadId !== threadId) continue;
    const latest = Math.max(c.touchedAt, c.otherTouchedAt);
    if (latest < now - FILE_CONFLICT_SHOW_MS) continue;
    const other = state.threads.get(c.otherThreadId);
    if (!other || other.archivedAt !== null) continue;
    const group = groups.get(c.path) ?? { path: c.path, others: [], latest: 0 };
    group.others.push({ threadId: c.otherThreadId, touchedAt: c.otherTouchedAt });
    group.latest = Math.max(group.latest, latest);
    groups.set(c.path, group);
  }
  for (const group of groups.values()) group.others.sort((a, b) => b.touchedAt - a.touchedAt);
  return [...groups.values()].toSorted((a, b) => b.latest - a.latest || a.path.localeCompare(b.path));
}

/**
 * Numbers requests so that only the answer to the latest one per key is taken (a refresh while one is under way, a
 * file folded and opened again): `next` before asking, `isLatest` with the answer.
 */
export class LatestRequests {
  readonly #asked = new Map<string, number>();
  #count = 0;

  clear() {
    this.#asked.clear();
  }

  next(key: string): number {
    const n = ++this.#count;
    this.#asked.set(key, n);
    return n;
  }

  isLatest(key: string, n: number): boolean {
    return this.#asked.get(key) === n;
  }

  /** Answers to anything asked for `key` so far are dropped (the view was closed). */
  forget(key: string): void {
    this.#asked.delete(key);
  }
}

/** An inventory revision refreshes the same patch. Changing either end of a rename changes the target. */
export function sameDiffTarget(a: DiffQuery, b: DiffQuery): boolean {
  return a.threadId === b.threadId && a.workspaceId === b.workspaceId && a.path === b.path && a.oldPath === b.oldPath;
}

/** The rows a single file's patch shows in a `DiffView`: each hunk's separator and its lines. */
export function diffRows(patch: string): number {
  let rows = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      rows++;
    } else if (inHunk && (line.startsWith(" ") || line.startsWith("+") || line.startsWith("-"))) {
      rows++;
    } else if (line.startsWith("diff --git ")) {
      inHunk = false;
    }
  }
  return rows;
}

/** The lines of each side of a single file's patch, by line number from 1 (what a note quotes). */
export interface PatchLines {
  old: ReadonlyMap<number, string>;
  new: ReadonlyMap<number, string>;
  /** Native gutter selections and annotations index the concatenated hunks of each side. */
  numbers: { old: number[]; new: number[] };
  /** Unified display order. Context lines are drawn once, on the new side. */
  rows: { side: "old" | "new"; number: number; text: string }[];
}

export function patchLines(patch: string): PatchLines {
  const old = new Map<number, string>();
  const added = new Map<number, string>();
  const rows: PatchLines["rows"] = [];
  let o = 0;
  let n = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      o = Number(header[1]);
      n = Number(header[2]);
      // A side with no lines (`-0,0`) starts at 0: its first line would be 1.
      if (o === 0) o = 1;
      if (n === 0) n = 1;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    const text = line.slice(1);
    if (line.startsWith("-")) {
      rows.push({ side: "old", number: o, text });
      old.set(o++, text);
    } else if (line.startsWith("+") || line.startsWith(" ")) {
      if (line.startsWith(" ")) old.set(o++, text);
      rows.push({ side: "new", number: n, text });
      added.set(n++, text);
    }
  }
  return { old, new: added, numbers: { old: [...old.keys()], new: [...added.keys()] }, rows };
}

/** Lines `start` to `end` (from 1) of a side, as far as the patch shows them; `null` when it shows none. */
export function quoteLines(lines: PatchLines, side: "old" | "new", start: number, end: number): string | null {
  const map = side === "old" ? lines.old : lines.new;
  const out: string[] = [];
  for (const [number, text] of map) {
    if (number > end) break;
    if (number >= start) out.push(text);
  }
  return out.length === 0 ? null : out.join("\n");
}
