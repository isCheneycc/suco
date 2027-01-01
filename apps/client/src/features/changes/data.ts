// On-demand full change inventory (`git.changes`) shared by ChangesPanel, OverviewPanel, and open QuickOpen.
// Built directly on `workspaceContent` (single watch & event router) and `createSingleFlight` (coalesced reads).
import { batch, cleanup, computed, effect, type Signal, signal, untracked } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { contentVisible } from "../../platform/visibility.ts";
import { connection, describeFailure } from "../../services/host.ts";
import { CHANGES_CACHE_LIMIT, ProtectedLruOrder } from "../../stores/boundedCache.ts";
import {
  type ChangesLoad,
  type ChangesScope,
  createSingleFlight,
  type ReadFailure,
  type RefreshMode,
  type SingleFlight,
} from "../../stores/changes.ts";
import { forgetNotes, type NoteState } from "../../stores/diffNotes.ts";
import { changeBindings, createDiffData } from "../../stores/diffData.ts";
import { deviceCache, onOrchestrationEvent, onOrchestrationReset, orchestration } from "../../stores/host.ts";
import { registerManagedCache } from "../../stores/memoryGovernor.ts";
import { access } from "../worktrees/access.ts";
import {
  acquireWorkspaceContent,
  bumpWorkspaceContent,
  classifyReadFailure,
  contentVersionOf,
  forbiddenFailure,
  forgetWorkspaceContent,
  onWorkspaceLeaseAcquired,
  readFailure,
  threadAccessFailure,
  threadBindingKey,
} from "./workspaceContent.ts";

export { readFailure, type ChangesLoad, type ReadFailure };

const changesLoads = signal<ReadonlyMap<string, ChangesLoad>>(new Map());
const activeInventoryIds = signal<ReadonlySet<string>>(new Set());
const pendingThreads = signal<ReadonlySet<string>>(new Set());
const cacheOrder = new ProtectedLruOrder();
const flights = new Map<string, SingleFlight>();
const subscriptions = new Map<string, { count: number; stop: () => void }>();

function toggleSet(target: Signal<ReadonlySet<string>>, id: string, present: boolean): void {
  const current = untracked(target);
  if (current.has(id) === present) return;
  const next = new Set(current);
  if (present) next.add(id);
  else next.delete(id);
  target.set(next);
}

export function changesOf(threadId: string): ChangesLoad | undefined {
  const state = orchestration();
  const blocked = threadAccessFailure(state, threadId);
  if (blocked) return blocked;
  const load = changesLoads().get(threadId);
  const key = threadBindingKey(state, threadId);
  if (!load || (load.status === "ready" && key !== null && load.bindingKey !== key)) return undefined;
  cacheOrder.touch(threadId);
  return load;
}

export const hasActiveChanges = (threadId: string): boolean => activeInventoryIds().has(threadId);

export function isChangesPendingForContent(threadId: string, contentVersion: number): boolean {
  if (!pendingThreads().has(threadId)) return false;
  const flight = flights.get(threadId);
  return !!flight && flight.active && (flight.capturedVersion >= contentVersion || flight.hasTail);
}

export const diffData = createDiffData({
  change: ({ threadId, workspaceId, path }) => connection.request("git.fileChange", { threadId, workspaceId, path }),
  diff: ({ threadId, workspaceId, path, oldPath }) =>
    connection.request("git.fileDiff", { threadId, workspaceId, path, oldPath }),
});

/** Content-versioned query for single-file Git operations, decoupled from pure ownership refreshes. */
export function contentFileQuery(thread: Thread, path: string) {
  const revision = contentVersionOf(thread.id);
  return revision > 0 ? { threadId: thread.id, workspaceId: thread.workspaceId, path, revision } : null;
}

const isProtectedLoad = (threadId: string, load: ChangesLoad) =>
  subscriptions.has(threadId) ||
  Boolean(flights.get(threadId)?.active) ||
  load.status === "loading" ||
  (load.status === "ready" && load.manualRefreshing);

function pruneLoads(base: ReadonlyMap<string, ChangesLoad>, keepId?: string): void {
  const { next, evicted } = cacheOrder.prune(
    base,
    (id, entry) => id === keepId || isProtectedLoad(id, entry),
    CHANGES_CACHE_LIMIT,
  );
  for (const id of evicted) cancelFlight(id);
  changesLoads.set(next);
}

function setLoad(threadId: string, load: ChangesLoad): void {
  cacheOrder.touch(threadId);
  const base = new Map(untracked(changesLoads));
  base.set(threadId, load);
  pruneLoads(base, threadId);
}

function deleteLoad(threadId: string): void {
  cacheOrder.delete(threadId);
  const current = untracked(changesLoads);
  if (!current.has(threadId)) return;
  const next = new Map(current);
  next.delete(threadId);
  changesLoads.set(next);
}

function cancelFlight(threadId: string): void {
  const flight = flights.get(threadId);
  if (!flight) return;
  flights.delete(threadId);
  flight.cancel();
  toggleSet(pendingThreads, threadId, false);
}

function getFlight(threadId: string): SingleFlight {
  let flight = flights.get(threadId);
  if (flight) return flight;
  const validReadyOf = (bindingKey: string) => {
    const entry = untracked(changesLoads).get(threadId);
    return entry?.status === "ready" && entry.bindingKey === bindingKey ? entry : null;
  };
  flight = createSingleFlight(
    async (mode, capturedVersion, nextTail) => {
      const startedBinding = threadBindingKey(untracked(orchestration), threadId);
      if (startedBinding === null) {
        deleteLoad(threadId);
        return false;
      }
      if (untracked(access) === "forbidden") {
        setLoad(threadId, forbiddenFailure());
        return false;
      }
      const reusable = validReadyOf(startedBinding);
      if (mode === "manual")
        setLoad(threadId, reusable ? { ...reusable, manualRefreshing: true } : { status: "loading" });
      else if (!untracked(changesLoads).has(threadId)) setLoad(threadId, { status: "loading" });

      try {
        const changes = await connection.request("git.changes", { threadId });
        if (flights.get(threadId) !== flight) return false;
        if (threadBindingKey(untracked(orchestration), threadId) !== startedBinding) {
          deleteLoad(threadId);
          return false;
        }
        if (untracked(access) === "forbidden") {
          setLoad(threadId, forbiddenFailure());
          return false;
        }
        setLoad(threadId, {
          status: "ready",
          changes,
          bindingKey: startedBinding,
          manualRefreshing: nextTail() === "manual",
          backgroundError: null,
          contentVersion: capturedVersion,
        });
        return true;
      } catch (error) {
        if (flights.get(threadId) !== flight) return false;
        if (threadBindingKey(untracked(orchestration), threadId) !== startedBinding) {
          deleteLoad(threadId);
          return false;
        }
        const { failure, fatal } = classifyReadFailure(error);
        if (fatal) {
          setLoad(threadId, failure);
          return false;
        }
        const latest = validReadyOf(startedBinding);
        if (mode === "background" && (latest || nextTail() === "manual")) {
          console.warn("[changes] background refresh failed:", threadId, describeFailure(error));
          if (latest)
            setLoad(threadId, { ...latest, manualRefreshing: nextTail() === "manual", backgroundError: failure });
          return true;
        }
        setLoad(threadId, failure);
        return true;
      }
    },
    () => untracked(() => contentVersionOf(threadId)),
    {
      onManualUpgrade() {
        const key = threadBindingKey(untracked(orchestration), threadId);
        const ready = key ? validReadyOf(key) : null;
        if (ready) {
          if (!ready.manualRefreshing) setLoad(threadId, { ...ready, manualRefreshing: true });
        } else if (untracked(changesLoads).get(threadId)?.status !== "loading") {
          setLoad(threadId, { status: "loading" });
        }
      },
      onStateChange() {
        const active = Boolean(flight?.active);
        toggleSet(pendingThreads, threadId, active);
        if (!active && flights.get(threadId) === flight) flights.delete(threadId);
      },
    },
  );
  flights.set(threadId, flight);
  return flight;
}

/** Unified per-thread inventory refresh (coalesced with background reads and trailing reads). */
export function refreshChanges(
  threadId: string,
  mode: RefreshMode = "manual",
  options: { bumpContent?: boolean } = {},
): Promise<void> {
  if (threadBindingKey(untracked(orchestration), threadId) === null) {
    cancelFlight(threadId);
    deleteLoad(threadId);
    return Promise.resolve();
  }
  if (untracked(access) === "forbidden") {
    cancelFlight(threadId);
    setLoad(threadId, forbiddenFailure());
    return Promise.resolve();
  }
  let pending!: Promise<void>;
  batch(() => {
    if (mode === "manual" || options.bumpContent) bumpWorkspaceContent(threadId);
    pending = getFlight(threadId).run(mode);
  });
  return pending;
}

export const refreshActiveChanges = (threadId: string, mode: RefreshMode = "background"): Promise<void> =>
  subscriptions.has(threadId) ? refreshChanges(threadId, mode) : Promise.resolve();

function subscribe(thread: Thread, bindingKey: string) {
  let active = true;
  let frame: number | undefined;
  const trigger = () => {
    if (!active) return;
    cancelAnimationFrame(frame);
    frame = undefined;
    void refreshChanges(thread.id, "background");
  };
  const releaseContent = acquireWorkspaceContent(thread, bindingKey, { onInventoryChange: trigger });
  const existing = untracked(changesLoads).get(thread.id);
  const cv = untracked(() => contentVersionOf(thread.id));
  if (existing?.status === "ready" && existing.bindingKey === bindingKey && existing.contentVersion === cv) {
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(trigger);
    });
  } else trigger();
  return () => {
    active = false;
    cancelAnimationFrame(frame);
    releaseContent();
  };
}

/** On-demand subscription for views rendering the full change inventory (ChangesPanel, OverviewPanel, open QuickOpen). */
export function watchChanges(thread: () => Thread | null): void {
  const visible = contentVisible();
  const key = computed(() => {
    const t = thread();
    return t ? threadBindingKey(orchestration(), t.id) : null;
  });
  const grant = computed(access);
  effect(() => {
    const bindingKey = key();
    if (!visible() || bindingKey === null || connection.status().phase !== "ready") return;
    const t = untracked(thread);
    if (!t) return;
    if (grant() === "forbidden") {
      untracked(() => {
        cancelFlight(t.id);
        setLoad(t.id, forbiddenFailure());
      });
      return;
    }
    cacheOrder.touch(t.id);
    const existing = subscriptions.get(t.id);
    const lease = existing ?? { count: 0, stop: untracked(() => subscribe(t, bindingKey)) };
    lease.count++;
    subscriptions.set(t.id, lease);
    if (!existing) untracked(() => toggleSet(activeInventoryIds, t.id, true));
    cleanup(() => {
      if (--lease.count > 0) return;
      subscriptions.delete(t.id);
      untracked(() => {
        toggleSet(activeInventoryIds, t.id, false);
        lease.stop();
        pruneLoads(untracked(changesLoads));
      });
    });
  });
}

export const noteState = signal<NoteState>({ drafts: new Map(), editors: new Map() });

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

const bindings = changeBindings((id) => {
  forgetWorkspaceContent(id);
  cancelFlight(id);
  deleteLoad(id);
  const nextScopes = new Map(untracked(scopes));
  if (nextScopes.delete(id)) scopes.set(nextScopes);
  diffData.forgetThread(id);
  noteState.set(forgetNotes(untracked(noteState), id));
});

// Track thread identity on any workspace content lease (FileArea/PatchView/FileTree/Changes/Overview)
// so note undo tokens work without requiring a full `git.changes` subscription.
onWorkspaceLeaseAcquired(bindings.track);
export const captureChanges = bindings.capture;

onOrchestrationEvent((event, prevState) => {
  if (event.type === "thread.deleted") return bindings.forget(event.payload.threadId);
  if (
    event.type === "workspace.removed" ||
    (event.type === "workspace.updated" && event.payload.workspace.deliveryState === "removed")
  ) {
    const workspaceId = event.type === "workspace.removed" ? event.payload.workspaceId : event.payload.workspace.id;
    for (const thread of new Set([...untracked(orchestration).threads.values(), ...prevState.threads.values()])) {
      if (thread.workspaceId === workspaceId) bindings.forget(thread.id);
    }
  }
});

onOrchestrationReset(() => {
  const state = untracked(orchestration);
  const bound = new Map([...state.threads].filter(([id]) => threadBindingKey(state, id) !== null));
  bindings.reconcile(bound);
});

registerManagedCache({
  name: "changes.diffData",
  estimatedBytes: () => diffData.estimatedBytes(),
  onThreadDeleted: (threadId) => diffData.forgetThread(threadId),
  onReset: () => diffData.clear(),
  onClear: () => diffData.clear(),
  trim: (level) => diffData.trim(level),
});

deviceCache.onClear(() => {
  for (const lease of subscriptions.values()) lease.stop();
  subscriptions.clear();
  activeInventoryIds.set(new Set());
  for (const id of flights.keys()) cancelFlight(id);
  pendingThreads.set(new Set());
  bindings.clear();
  cacheOrder.clear();
  diffData.clear();
  changesLoads.set(new Map());
  scopes.set(new Map());
  noteState.set({ drafts: new Map(), editors: new Map() });
});
