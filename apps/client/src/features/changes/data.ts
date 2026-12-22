// One live subscription per visible conversation, shared by the overview, changes tab and file viewers.
import { cleanup, computed, effect, signal, untracked } from "nsh";
import type { GitChanges, Thread } from "@suco/protocol/client";
import { contentVisible } from "../../platform/visibility.ts";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { createWorkspaceWatches } from "../../stores/workspaceWatches.ts";
import { CHANGES_CACHE_LIMIT, ProtectedLruOrder } from "../../stores/boundedCache.ts";
import { type ChangesScope, LatestRequests, touchAffectsThread } from "../../stores/changes.ts";
import { forgetNotes, type NoteState } from "../../stores/diffNotes.ts";
import { changeBindings, createDiffData } from "../../stores/diffData.ts";
import {
  deviceCache,
  onGitChanged,
  onOrchestrationEvent,
  onOrchestrationReset,
  orchestration,
} from "../../stores/host.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { showToast } from "../../stores/toast.ts";

export interface ReadFailure {
  status: "failed";
  /** Raw error or `DeferredLocaleError`, translated lazily via `describeFailure` at display time. */
  error: unknown;
  forbidden: boolean;
}

export type ChangesLoad =
  | { status: "loading" }
  | { status: "ready"; changes: GitChanges; refreshing: boolean; revision: number }
  | ReadFailure;

const changesLoads = signal<ReadonlyMap<string, ChangesLoad>>(new Map());
const latest = new LatestRequests();
const cacheOrder = new ProtectedLruOrder();
export const changesOf = (threadId: string) => {
  const load = changesLoads().get(threadId);
  if (load) cacheOrder.touch(threadId);
  return load;
};
export const diffData = createDiffData({
  change: ({ threadId, workspaceId, path }) => connection.request("git.fileChange", { threadId, workspaceId, path }),
  diff: ({ threadId, workspaceId, path, oldPath }) =>
    connection.request("git.fileDiff", { threadId, workspaceId, path, oldPath }),
});

/** Track changesOf in a view effect. The exact metadata query also covers files beyond the list cap. */
export function fileQuery(thread: Thread, path: string) {
  const load = changesOf(thread.id);
  return load?.status === "ready" && load.changes.state === "ready"
    ? { threadId: thread.id, workspaceId: thread.workspaceId, path, revision: load.revision }
    : null;
}

function isProtectedLoad(threadId: string, load: ChangesLoad): boolean {
  return subscriptions.has(threadId) || load.status === "loading" || (load.status === "ready" && load.refreshing);
}

function pruneChangesLoads(extraProtectedId?: string): void {
  const current = untracked(changesLoads);
  const { next, evicted } = cacheOrder.prune(
    current,
    (id, load) => id === extraProtectedId || isProtectedLoad(id, load),
    CHANGES_CACHE_LIMIT,
  );
  if (evicted.length === 0) return;
  for (const id of evicted) latest.forget(id);
  changesLoads.set(next);
}

function setLoad(threadId: string, load: ChangesLoad) {
  cacheOrder.touch(threadId);
  const base = new Map(untracked(changesLoads));
  base.set(threadId, load);
  const { next, evicted } = cacheOrder.prune(
    base,
    (id, entry) => id === threadId || isProtectedLoad(id, entry),
    CHANGES_CACHE_LIMIT,
  );
  for (const id of evicted) latest.forget(id);
  changesLoads.set(next);
}

export function readFailure(error: unknown): ReadFailure {
  return {
    status: "failed",
    error,
    forbidden: error instanceof RequestError && error.code === "forbidden",
  };
}

export async function loadChanges(threadId: string, quiet = false): Promise<void> {
  const ask = latest.next(threadId);
  const known = untracked(changesLoads).get(threadId);
  if (quiet && known?.status === "ready") setLoad(threadId, { ...known, refreshing: true });
  else setLoad(threadId, { status: "loading" });
  try {
    const changes = await connection.request("git.changes", { threadId });
    if (latest.isLatest(threadId, ask))
      setLoad(threadId, { status: "ready", changes, refreshing: false, revision: ask });
  } catch (error) {
    if (latest.isLatest(threadId, ask)) setLoad(threadId, readFailure(error));
  }
}

const watches = createWorkspaceWatches(
  () => {
    const status = untracked(connection.status);
    return status.phase === "ready" ? status : null;
  },
  (params) => connection.request("git.watchChanges", params),
  (error) => showToast(describeFailure(error), { tone: "error" }),
);
const subscriptions = new Map<string, { count: number; stop: () => void }>();

function subscribe(thread: Thread) {
  const { id, workspaceId, projectId } = thread;
  let active = true;
  let frame: number | undefined;
  let pending = false;
  let dirty = false;
  // Coalesce bursts without starving a slow inventory while a tool is writing many files.
  const refresh = async () => {
    cancelAnimationFrame(frame);
    frame = undefined;
    if (pending) {
      dirty = true;
      return;
    }
    pending = true;
    do {
      dirty = false;
      await loadChanges(id, true);
      if (!active) break;
    } while (dirty);
    pending = false;
  };
  const watch =
    projectId === null
      ? undefined
      : watches.acquire(id, workspaceId, orchestration().workspaces.get(workspaceId)?.version);
  if (changesOf(id)?.status === "ready") {
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => void refresh());
    });
  } else void refresh();
  const events = onOrchestrationEvent((event) => {
    if (
      (event.type === "turn.completed" && event.payload.threadId === id) ||
      event.type === "files.ownershipChanged" ||
      (event.type === "files.touched" && touchAffectsThread(id, projectId, event.payload))
    )
      void refresh();
  });
  const git = onGitChanged((changed) => {
    if (changed === watch?.top()) void refresh();
  });
  const reset = onOrchestrationReset(() => {
    if (untracked(orchestration).threads.has(id)) void refresh();
  });
  return () => {
    active = false;
    events();
    git();
    reset();
    latest.forget(id);
    cancelAnimationFrame(frame);
    watch?.release();
  };
}

export function watchChanges(thread: () => Thread | null): void {
  const visible = contentVisible();
  const binding = computed(() => {
    const t = thread();
    if (!t) return null;
    return JSON.stringify([t.id, t.createdAt, t.workspaceId, orchestration().workspaces.get(t.workspaceId)?.version]);
  });
  effect(() => {
    if (!visible() || binding() === null) return;
    if (connection.status().phase !== "ready") return;
    const t = untracked(thread);
    if (!t || !untracked(orchestration).threads.has(t.id)) return;
    bindings.track(t);
    cacheOrder.touch(t.id);
    const lease = subscriptions.get(t.id) ?? { count: 0, stop: untracked(() => subscribe(t)) };
    lease.count++;
    subscriptions.set(t.id, lease);
    cleanup(() => {
      if (--lease.count > 0) return;
      subscriptions.delete(t.id);
      untracked(lease.stop);
      untracked(() => pruneChangesLoads());
    });
  });
}

export const noteState = signal<NoteState>({ drafts: new Map(), editors: new Map() });

// Kept while the panel shows other conversations or Tabs (going there and back keeps what was open).
const scopes = signal<ReadonlyMap<string, ChangesScope>>(new Map());
export const changesScopeOf = (threadId: string): ChangesScope => scopes().get(threadId) ?? "all";
export function setChangesScope(threadId: string, scope: ChangesScope): void {
  const next = new Map(untracked(scopes));
  next.set(threadId, scope);
  scopes.set(next);
}
export function clearOverlapScope(threadId: string): void {
  if (untracked(scopes).get(threadId) === "overlap") setChangesScope(threadId, "all");
}

// The deleted thread may have no open view. Invalidate outside the per-view subscriptions,
// including when reconnect replaces the entire projection and skips the deletion event.
const bindings = changeBindings((id) => {
  watches.forget(id);
  latest.forget(id);
  cacheOrder.delete(id);
  const next = new Map(untracked(changesLoads));
  next.delete(id);
  changesLoads.set(next);
  const nextScopes = new Map(untracked(scopes));
  if (nextScopes.delete(id)) scopes.set(nextScopes);
  diffData.forgetThread(id);
  noteState.set(forgetNotes(untracked(noteState), id));
});
export const captureChanges = bindings.capture;
onOrchestrationEvent((event) => {
  if (event.type === "thread.deleted") bindings.forget(event.payload.threadId);
});
onOrchestrationReset(() => bindings.reconcile(untracked(orchestration).threads));

registerManagedCache({
  name: "changes.diffData",
  estimatedBytes: () => diffData.estimatedBytes(),
  onThreadDeleted: (threadId) => diffData.forgetThread(threadId),
  onReset: () => diffData.clear(),
  onClear: () => diffData.clear(),
  trim: (level) => diffData.trim(level),
});

deviceCache.onClear(() => {
  watches.clear();
  bindings.clear();
  latest.clear();
  cacheOrder.clear();
  diffData.clear();
  changesLoads.set(new Map());
  scopes.set(new Map());
  noteState.set({ drafts: new Map(), editors: new Map() });
});
