// One live subscription per visible conversation, shared by the overview, changes tab and file viewers.
import { cleanup, computed, effect, signal, untracked } from "nsh";
import type { GitChanges, Thread } from "@suco/protocol";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { LatestRequests, touchAffectsThread } from "../../stores/changes.ts";
import { forgetNotes, type NoteState } from "../../stores/diffNotes.ts";
import { changeBindings, createDiffData } from "../../stores/diffData.ts";
import {
  deviceCache,
  onGitChanged,
  onOrchestrationEvent,
  onOrchestrationReset,
  orchestration,
} from "../../stores/host.ts";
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
export const changesOf = (threadId: string) => changesLoads().get(threadId);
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

function setLoad(threadId: string, load: ChangesLoad) {
  changesLoads.set(new Map(untracked(changesLoads)).set(threadId, load));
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

const subscriptions = new Map<string, { count: number; stop: () => void }>();

function subscribe(thread: Thread) {
  const { id, workspaceId, projectId } = thread;
  let active = true;
  let top: string | null = null;
  let pending = false;
  let dirty = false;
  // Coalesce bursts without starving a slow inventory while a tool is writing many files.
  const refresh = async () => {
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
  if (projectId !== null) {
    void connection.request("git.watchChanges", { threadId: id, workspaceId, enabled: true }).then(
      (result) => {
        top = result.top;
      },
      (error: unknown) => {
        if (active) showToast(describeFailure(error), { tone: "error" });
      },
    );
  }
  void refresh();
  const events = onOrchestrationEvent((event) => {
    if (
      (event.type === "turn.completed" && event.payload.threadId === id) ||
      event.type === "files.ownershipChanged" ||
      (event.type === "files.touched" && touchAffectsThread(id, projectId, event.payload))
    )
      void refresh();
  });
  const git = onGitChanged((changed) => {
    if (changed === top) void refresh();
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
    if (projectId !== null && connection.status().phase === "ready")
      void connection
        .request("git.watchChanges", { threadId: id, workspaceId, enabled: false })
        .catch((error: unknown) => {
          if (connection.status().phase === "ready") showToast(describeFailure(error), { tone: "error" });
        });
  };
}

export function watchChanges(thread: () => Thread): void {
  const binding = computed(() => {
    const t = thread();
    return JSON.stringify([t.id, t.createdAt, t.workspaceId, orchestration().workspaces.get(t.workspaceId)?.version]);
  });
  effect(() => {
    binding();
    if (connection.status().phase !== "ready") return;
    const t = untracked(thread);
    if (!untracked(orchestration).threads.has(t.id)) return;
    bindings.track(t);
    const lease = subscriptions.get(t.id) ?? { count: 0, stop: untracked(() => subscribe(t)) };
    lease.count++;
    subscriptions.set(t.id, lease);
    cleanup(() => {
      if (--lease.count > 0) return;
      subscriptions.delete(t.id);
      untracked(lease.stop);
    });
  });
}

export const noteState = signal<NoteState>({ drafts: new Map(), editors: new Map() });

// The deleted thread may have no open view. Invalidate outside the per-view subscriptions,
// including when reconnect replaces the entire projection and skips the deletion event.
const bindings = changeBindings((id) => {
  latest.forget(id);
  const next = new Map(untracked(changesLoads));
  next.delete(id);
  changesLoads.set(next);
  diffData.clear();
  noteState.set(forgetNotes(untracked(noteState), id));
});
export const captureChanges = bindings.capture;
onOrchestrationEvent((event) => {
  if (event.type === "thread.deleted") bindings.forget(event.payload.threadId);
});
onOrchestrationReset(() => bindings.reconcile(untracked(orchestration).threads));

deviceCache.onClear(() => {
  bindings.clear();
  latest.clear();
  diffData.clear();
  changesLoads.set(new Map());
  noteState.set({ drafts: new Map(), editors: new Map() });
});
