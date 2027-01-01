// What the right panel's "改动" Tab shows: the project folder's uncommitted files by scope,
// the parallel edits of the open conversation, event routing, single-flight coalescing, and diff metrics.
// Pure (no NSH imports) so node:test can cover it.
import {
  type ChangedFile,
  type ChangedFileStatus,
  FILE_CONFLICT_SHOW_MS,
  type FileToucher,
  type GitChanges,
  type OrchestrationEvent,
  type UnknownEvent,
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

export type OwnershipChangedPayload = Extract<OrchestrationEvent, { type: "files.ownershipChanged" }>["payload"];

export interface ChangesRouteTarget {
  readonly threadId: string;
  readonly projectId: string | null;
  readonly workspaceId: string;
  /** True only when `git.watchChanges` is active with a non-null `top` and has not failed. */
  readonly watchHealthy: boolean;
  /** Live checkoutId from `git.watchChanges` when available. */
  readonly watchCheckoutId?: string | null;
  /** Live repository top folder from `git.watchChanges` when available. */
  readonly watchTop?: string | null;
}

export interface ChangesEventImpact {
  /** Workspace disk/Git content may have changed (FileTree, FileArea body, PatchView, openFile, branchInfo). */
  readonly content: boolean;
  /** Uncommitted inventory or ownership may have changed (`git.changes`). */
  readonly inventory: boolean;
}

const NO_IMPACT: ChangesEventImpact = { content: false, inventory: false };

function normalizePath(raw: string): string {
  const trimmed = raw.normalize("NFC").replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed.toLowerCase();
}

function isPathPrefix(parent: string, child: string): boolean {
  return parent === "/" ? child.startsWith("/") : child.startsWith(`${parent}/`);
}

function pathsPossiblyOverlap(a: string, b: string): boolean {
  const left = normalizePath(a);
  const right = normalizePath(b);
  return left === right || isPathPrefix(left, right) || isPathPrefix(right, left);
}

function isDescendantThread(childId: string, ancestorId: string, states: readonly OrchestrationState[]): boolean {
  if (childId === ancestorId) return true;
  const visited = new Set<string>([childId]);
  const queue = [childId];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const state of states) {
      const parent = state.threads.get(current)?.parentThreadId;
      if (parent === ancestorId) return true;
      if (parent && !visited.has(parent)) {
        visited.add(parent);
        queue.push(parent);
      }
      for (const task of state.tasks.values()) {
        if (task.childThreadId !== current) continue;
        if (task.requesterThreadId === ancestorId) return true;
        if (!visited.has(task.requesterThreadId)) {
          visited.add(task.requesterThreadId);
          queue.push(task.requesterThreadId);
        }
      }
    }
  }
  return false;
}

function pathOverlapsTarget(sourcePath: string, targetPath: string, targetTop?: string | null): boolean {
  return (
    pathsPossiblyOverlap(sourcePath, targetPath) ||
    (!!targetTop && targetTop !== targetPath && pathsPossiblyOverlap(sourcePath, targetTop))
  );
}

function resolveWorkspacePair(
  target: ChangesRouteTarget,
  sourceWorkspaceId: string,
  state: OrchestrationState,
  prevState?: OrchestrationState,
) {
  if (sourceWorkspaceId === target.workspaceId) return true;
  const lookupWs = (id: string) => state.workspaces.get(id) ?? prevState?.workspaces.get(id);
  const targetWs = lookupWs(target.workspaceId);
  const sourceWs = lookupWs(sourceWorkspaceId);
  if (!targetWs || !sourceWs) return true;
  if (sourceWs.environmentId !== targetWs.environmentId) return false;
  return {
    sourceWs,
    targetWs,
    targetCheckout: target.watchCheckoutId !== undefined ? target.watchCheckoutId : targetWs.checkoutId,
    isScratch: sourceWs.kind === "scratch" || targetWs.kind === "scratch",
    pathsOverlap: () => pathOverlapsTarget(sourceWs.path, targetWs.path, target.watchTop),
  };
}

/**
 * Routes `files.ownershipChanged` (which carries live Host `workspaceId` & `checkoutId`).
 * Skips only when disjointness is provable; unknown metadata, same checkout (including symlink aliases),
 * and nested repository paths refresh conservatively.
 */
export function ownershipEventAffectsThread(
  target: ChangesRouteTarget,
  payload: OwnershipChangedPayload,
  state: OrchestrationState,
  prevState?: OrchestrationState,
): boolean {
  if (target.projectId === null) return false;
  if (!payload.workspaceId) return true;

  const pair = resolveWorkspacePair(target, payload.workspaceId, state, prevState);
  if (typeof pair === "boolean") return pair;
  if (target.watchTop === null) return pair.pathsOverlap();

  const sourceCheckout = payload.checkoutId !== undefined ? payload.checkoutId : pair.sourceWs.checkoutId;
  if (sourceCheckout && pair.targetCheckout) {
    return sourceCheckout === pair.targetCheckout || pair.pathsOverlap();
  }
  return pair.isScratch ? pair.pathsOverlap() : true;
}

/**
 * Workspace relation for thread-scoped events (`turn.completed`, `files.touched`, `turn.undone`,
 * `thread.rolledBack`, `thread.deleted`). Unlike `files.ownershipChanged`, local workspaces normally store
 * `checkoutId = null`, so two unrelated local projects must not trigger each other unless their paths nest.
 */
function threadWorkspaceMayOverlap(
  target: ChangesRouteTarget,
  sourceWorkspaceId: string,
  sourceProjectId: string | null,
  state: OrchestrationState,
  prevState?: OrchestrationState,
): boolean {
  const pair = resolveWorkspacePair(target, sourceWorkspaceId, state, prevState);
  if (typeof pair === "boolean") return pair;

  const sourceCheckout = pair.sourceWs.checkoutId;
  if (sourceCheckout && pair.targetCheckout) {
    return sourceCheckout === pair.targetCheckout || pair.pathsOverlap();
  }
  if (pair.pathsOverlap()) return true;
  return (
    !pair.isScratch &&
    target.projectId !== null &&
    sourceProjectId === target.projectId &&
    pair.sourceWs.kind !== "worktree" &&
    pair.targetWs.kind !== "worktree"
  );
}

/**
 * Classifies an orchestration event into content impact vs. change-inventory impact:
 * - Healthy Git watches rely on `live.gitChanged` for disk changes and `files.ownershipChanged` for turn settlement.
 * - Non-Git, failed, or still-pending watches retain turn/touch fallback for content (and inventory when applicable).
 * - Undo, rollback, deletion, and active `files.touched` ownership remain accurately routed without cross-project churn.
 */
export function orchestrationEventChangesImpact(
  target: ChangesRouteTarget,
  event: OrchestrationEvent | UnknownEvent,
  state: OrchestrationState,
  prevState?: OrchestrationState,
): ChangesEventImpact {
  const hasProject = target.projectId !== null;
  const lookupThread = (id: string) => state.threads.get(id) ?? prevState?.threads.get(id);

  switch (event.type) {
    case "files.ownershipChanged":
      return { content: false, inventory: ownershipEventAffectsThread(target, event.payload, state, prevState) };

    case "files.touched": {
      const p = event.payload;
      const directOrConflict =
        p.threadId === target.threadId ||
        p.conflicts.some((c) => c.threadId === target.threadId || c.otherThreadId === target.threadId);
      if (directOrConflict) {
        return { content: !target.watchHealthy, inventory: hasProject };
      }
      const source = lookupThread(p.threadId);
      if (!source) {
        const sameProject = hasProject && p.projectId === target.projectId;
        return sameProject ? { content: !target.watchHealthy, inventory: true } : NO_IMPACT;
      }
      const overlaps = threadWorkspaceMayOverlap(target, source.workspaceId, source.projectId, state, prevState);
      return { content: !target.watchHealthy && overlaps, inventory: hasProject && overlaps };
    }

    case "turn.completed":
    case "turn.undone":
    case "thread.rolledBack":
    case "thread.deleted": {
      if (event.type === "turn.completed" && target.watchHealthy) return NO_IMPACT;
      const deleting = event.type === "thread.deleted";
      const sourceId = event.payload.threadId;
      if (deleting && (sourceId === target.threadId || !hasProject)) return NO_IMPACT;
      const source = deleting ? prevState?.threads.get(sourceId) : lookupThread(sourceId);
      const overlaps =
        !source || threadWorkspaceMayOverlap(target, source.workspaceId, source.projectId, state, prevState);
      // Only structural edits can sever a delegation chain through another project.
      // A normal write there cannot contribute to this workspace's inventory.
      const structural = deleting || event.type === "thread.rolledBack";
      const inventory =
        hasProject &&
        (overlaps ||
          (structural && isDescendantThread(sourceId, target.threadId, prevState ? [state, prevState] : [state])));
      return { content: !deleting && overlaps, inventory };
    }

    default:
      return NO_IMPACT;
  }
}

export type RefreshMode = "background" | "manual";

export interface ReadFailure {
  readonly status: "failed";
  /** Raw error or `DeferredLocaleError`, translated lazily via `describeFailure` at display time. */
  readonly error: unknown;
  readonly forbidden: boolean;
}

export type ChangesLoad =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly changes: GitChanges;
      /** Binding key captured at fetch start so a switched binding never reuses stale data. */
      readonly bindingKey: string;
      /** True only during an explicit manual refresh while prior data is visible. */
      readonly manualRefreshing: boolean;
      /** Last transient background failure (usable `changes` stays visible, error is never swallowed). */
      readonly backgroundError: ReadFailure | null;
      readonly contentVersion: number;
    }
  | ReadFailure;

const TRANSIENT_INVALID_PARAMS = [
  /workspace checkout changed during Git read/i,
  /\bindex\.lock\b/i,
  /(?:^|: )git [a-z][a-z-]* timed out(?:$|:)/i,
];

/**
 * Strict fail-closed transient error check. Only connection/timeout/not_ready, read-time checkout race,
 * index.lock contention, and git subprocess timeout preserve a prior background result; permission,
 * internal, binding/path, and real git exit errors always surface explicitly.
 */
export function isTransientChangesError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: string; message?: string };
  if (code === "timeout" || code === "connection_lost" || code === "not_ready") return true;
  return (
    code === "invalid_params" && typeof message === "string" && TRANSIENT_INVALID_PARAMS.some((p) => p.test(message))
  );
}

export interface SingleFlight {
  run(mode: RefreshMode): Promise<void>;
  cancel(): void;
  readonly active: boolean;
  readonly capturedVersion: number;
  readonly hasTail: boolean;
}

/**
 * Single-flight runner with trailing-read coalescing.
 * Concurrent calls share the active Promise (no unbounded waiter list) and collapse into at most one tail read.
 */
export function createSingleFlight(
  execute: (mode: RefreshMode, capturedVersion: number, nextTail: () => RefreshMode | null) => Promise<boolean>,
  getContentVersion: () => number,
  options: { onManualUpgrade?: () => void; onStateChange?: () => void } = {},
): SingleFlight {
  let active = false;
  let promise: Promise<void> | null = null;
  let token = 0;
  let tail: RefreshMode | null = null;
  let capturedVersion = 0;

  async function loop(myToken: number, initialMode: RefreshMode): Promise<void> {
    let nextMode: RefreshMode | null = initialMode;
    try {
      while (nextMode !== null) {
        const runMode = nextMode;
        nextMode = null;
        tail = null;
        capturedVersion = getContentVersion();
        const keepGoing = await execute(runMode, capturedVersion, () => tail);
        if (token !== myToken) return;
        if (!keepGoing) {
          tail = null;
          return;
        }
        nextMode = tail;
      }
    } finally {
      if (token === myToken) {
        active = false;
        promise = null;
        tail = null;
        options.onStateChange?.();
      }
    }
  }

  return {
    get active() {
      return active;
    },
    get capturedVersion() {
      return capturedVersion;
    },
    get hasTail() {
      return tail !== null;
    },
    run(mode) {
      if (active && promise) {
        if (mode === "manual") {
          tail = "manual";
          options.onManualUpgrade?.();
        } else if (tail !== "manual") {
          tail = "background";
        }
        options.onStateChange?.();
        return promise;
      }
      const myToken = ++token;
      active = true;
      const running = loop(myToken, mode);
      promise = running;
      options.onStateChange?.();
      return running;
    },
    cancel() {
      if (!active && tail === null) return;
      token++;
      active = false;
      promise = null;
      tail = null;
      options.onStateChange?.();
    },
  };
}

export type FreshFileLookup =
  | { readonly kind: "hit"; readonly file: ChangedFile | null }
  | { readonly kind: "wait" }
  | { readonly kind: "fetch" };

/** Resolves single-file metadata from a fresh same-binding inventory to avoid double-reading `git.fileChange`. */
export function resolveFreshInventoryFile(options: {
  readonly load: ChangesLoad | undefined;
  readonly bindingKey: string;
  readonly path: string;
  readonly contentVersion: number;
  readonly activeInventory: boolean;
  readonly pendingForContent: boolean;
}): FreshFileLookup {
  const { load, bindingKey, path, contentVersion, activeInventory, pendingForContent } = options;
  if (load?.status === "ready" && load.bindingKey === bindingKey && load.contentVersion >= contentVersion) {
    if (load.changes.state !== "ready") return { kind: "hit", file: null };
    const found = load.changes.files.find((f) => f.path === path);
    if (found) return { kind: "hit", file: found };
    return load.changes.truncated ? { kind: "fetch" } : { kind: "hit", file: null };
  }
  if (activeInventory && pendingForContent) return { kind: "wait" };
  if (activeInventory && load?.status === "failed") return { kind: "hit", file: null };
  return { kind: "fetch" };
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

/** Every existing conversation recorded as modifying a file, latest first. */
export function fileTouchers(file: ChangedFile, state: OrchestrationState): FileToucher[] {
  return file.touchedBy.filter((t) => state.threads.has(t.threadId));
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

/** A content revision refreshes the same patch. Changing either end of a rename changes the target. */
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
