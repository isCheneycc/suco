// Single workspace subscription and invalidation source per active thread.
// Owns binding/permission checks, `workspaceWatches` lease, content version, and live watch state.
import { batch, cleanup, computed, effect, type Signal, signal, untracked } from "nsh";
import type { Thread } from "@suco/protocol/client";
import { contentVisible } from "../../platform/visibility.ts";
import { RequestError } from "../../services/connection.ts";
import { connection, describeFailure } from "../../services/host.ts";
import {
  type ChangesEventImpact,
  type ChangesRouteTarget,
  isTransientChangesError,
  orchestrationEventChangesImpact,
  type ReadFailure,
} from "../../stores/changes.ts";
import { deferredError } from "../../stores/errors.ts";
import {
  deviceCache,
  onGitChanged,
  onOrchestrationEvent,
  onOrchestrationReset,
  orchestration,
} from "../../stores/host.ts";
import type { OrchestrationState } from "../../stores/orchestrationState.ts";
import { createWorkspaceWatches, type WorkspaceWatchSnapshot } from "../../stores/workspaceWatches.ts";
import { access } from "../worktrees/access.ts";

export const forbiddenFailure = (): ReadFailure => ({
  status: "failed",
  error: deferredError("errors.code.forbidden"),
  forbidden: true,
});

export const unavailableFailure = (): ReadFailure => ({
  status: "failed",
  error: deferredError("changes.workspaceUnavailable"),
  forbidden: false,
});

export const readFailure = (error: unknown): ReadFailure => ({
  status: "failed",
  error,
  forbidden: error instanceof RequestError && error.code === "forbidden",
});

export function classifyReadFailure(error: unknown): { readonly failure: ReadFailure; readonly fatal: boolean } {
  const failure = readFailure(error);
  return {
    failure,
    fatal: failure.forbidden || untracked(access) === "forbidden" || !isTransientChangesError(error),
  };
}

/** Single source of truth for whether a thread's workspace binding is valid and its stable identity key. */
export function threadBindingKey(state: OrchestrationState, threadId: string): string | null {
  const thread = state.threads.get(threadId);
  if (!thread) return null;
  const ws = state.workspaces.get(thread.workspaceId);
  if (!ws || ws.projectId !== thread.projectId || ws.deliveryState === "removed") return null;
  return JSON.stringify([thread.id, thread.createdAt, thread.projectId, thread.workspaceId, ws.version]);
}

/** Returns a blocking access/binding failure when the thread cannot be read right now, else `null`. */
export function threadAccessFailure(state: OrchestrationState, threadId: string): ReadFailure | null {
  if (access() === "forbidden") return forbiddenFailure();
  if (state.threads.has(threadId) && threadBindingKey(state, threadId) === null) return unavailableFailure();
  return null;
}

function patchMap<K, V>(target: Signal<ReadonlyMap<K, V>>, key: K, value: V | undefined): void {
  const current = untracked(target);
  if (value === undefined && !current.has(key)) return;
  const next = new Map(current);
  if (value === undefined) next.delete(key);
  else next.set(key, value);
  target.set(next);
}

// Monotonic across lease lifecycles so remounting never collides with an earlier diffData cache key.
let nextContentVersion = 0;

const watchSnapshots = signal<ReadonlyMap<string, WorkspaceWatchSnapshot>>(new Map());
const contentVersions = signal<ReadonlyMap<string, number>>(new Map());

interface ContentLease {
  readonly threadId: string;
  readonly bindingKey: string;
  readonly workspaceId: string;
  readonly projectId: string | null;
  readonly watch: ReturnType<typeof watches.acquire>;
  /** `live.gitChanged` tops received while `watch.top` was still pending registration. */
  readonly pendingTops: Set<string>;
  readonly contentListeners: Set<() => void>;
  readonly inventoryListeners: Set<() => void>;
  count: number;
}

const leases = new Map<string, ContentLease>();
const leaseAcquiredListeners = new Set<(thread: Thread) => void>();

/** Hooks thread-identity tracking onto every content lease without triggering full inventory reads. */
export function onWorkspaceLeaseAcquired(listener: (thread: Thread) => void): () => void {
  leaseAcquiredListeners.add(listener);
  return () => leaseAcquiredListeners.delete(listener);
}

const watches = createWorkspaceWatches(
  () => {
    const status = untracked(connection.status);
    return status.phase === "ready" ? status : null;
  },
  (params) => connection.request("git.watchChanges", params),
  (error) => console.warn("[changes] git watch failed:", describeFailure(error)),
  (workspaceId, snapshot) => {
    patchMap(watchSnapshots, workspaceId, snapshot ?? undefined);
    // Conservatively flush any `live.gitChanged` that raced ahead of `git.watchChanges` returning `top`.
    if (snapshot && !snapshot.lost && (snapshot.top !== undefined || snapshot.failed)) {
      for (const lease of leases.values()) {
        if (lease.workspaceId !== workspaceId || lease.pendingTops.size === 0) continue;
        const matched = snapshot.failed || (typeof snapshot.top === "string" && lease.pendingTops.has(snapshot.top));
        lease.pendingTops.clear();
        if (matched) notifyLease(lease, { content: true, inventory: lease.projectId !== null });
      }
    }
  },
);

function routeTargetFor(lease: ContentLease): ChangesRouteTarget {
  const top = lease.watch?.top();
  const failed = lease.watch?.failed() ?? false;
  return {
    threadId: lease.threadId,
    projectId: lease.projectId,
    workspaceId: lease.workspaceId,
    watchHealthy: lease.projectId !== null && typeof top === "string" && !failed,
    watchCheckoutId: lease.watch?.checkoutId(),
    watchTop: top,
  };
}

function notifyLease(lease: ContentLease, impact: ChangesEventImpact): void {
  batch(() => {
    if (impact.content) {
      patchMap(contentVersions, lease.threadId, ++nextContentVersion);
      for (const listener of lease.contentListeners) listener();
    }
    if (impact.inventory) {
      for (const listener of lease.inventoryListeners) listener();
    }
  });
}

function releaseLease(lease: ContentLease): void {
  leases.delete(lease.threadId);
  lease.pendingTops.clear();
  lease.contentListeners.clear();
  lease.inventoryListeners.clear();
  lease.watch?.release();
  patchMap(contentVersions, lease.threadId, undefined);
}

onOrchestrationEvent((event, prevState) => {
  if (leases.size === 0) return;
  const state = untracked(orchestration);
  for (const lease of leases.values()) {
    const impact = orchestrationEventChangesImpact(routeTargetFor(lease), event, state, prevState);
    if (!impact.content && !impact.inventory) continue;
    if (
      lease.projectId !== null &&
      lease.watch?.top() === null &&
      (event.type === "turn.completed" ||
        (event.type === "files.ownershipChanged" && Boolean(event.payload.checkoutId)))
    ) {
      watches.reprobe(lease.workspaceId);
    }
    notifyLease(lease, impact);
  }
});

onGitChanged((changedTop, lostWatchId) => {
  if (lostWatchId !== undefined) {
    const lostWorkspaceId = watches.markLost(lostWatchId, changedTop, new Error(`git watch lost for ${changedTop}`));
    if (!lostWorkspaceId) return;
    batch(() => {
      for (const lease of leases.values()) {
        if (lease.workspaceId !== lostWorkspaceId) continue;
        lease.pendingTops.clear();
        notifyLease(lease, { content: true, inventory: lease.projectId !== null });
      }
    });
    return;
  }
  for (const lease of leases.values()) {
    if (!lease.watch) continue;
    const top = lease.watch.top();
    if (top === undefined && !lease.watch.failed()) {
      lease.pendingTops.add(changedTop);
      continue;
    }
    if (top === changedTop) notifyLease(lease, { content: true, inventory: lease.projectId !== null });
  }
});

onOrchestrationReset(() => {
  const state = untracked(orchestration);
  for (const lease of leases.values()) {
    if (threadBindingKey(state, lease.threadId) !== lease.bindingKey) continue;
    if (lease.projectId !== null && (lease.watch?.top() === null || lease.watch?.failed())) {
      watches.reprobe(lease.workspaceId);
    }
    notifyLease(lease, { content: true, inventory: lease.projectId !== null });
  }
});

/** Acquires the single per-thread workspace lease. Releases watchers and versions when count reaches zero. */
export function acquireWorkspaceContent(
  thread: Thread,
  bindingKey: string,
  callbacks: { onContentChange?: () => void; onInventoryChange?: () => void } = {},
): () => void {
  for (const listener of leaseAcquiredListeners) listener(thread);
  let lease = leases.get(thread.id);
  if (lease && lease.bindingKey !== bindingKey) {
    releaseLease(lease);
    lease = undefined;
  }
  if (!lease) {
    const watch =
      thread.projectId === null
        ? undefined
        : watches.acquire(
            thread.id,
            thread.workspaceId,
            untracked(orchestration).workspaces.get(thread.workspaceId)?.version,
          );
    lease = {
      threadId: thread.id,
      bindingKey,
      workspaceId: thread.workspaceId,
      projectId: thread.projectId,
      watch,
      pendingTops: new Set(),
      contentListeners: new Set(),
      inventoryListeners: new Set(),
      count: 0,
    };
    leases.set(thread.id, lease);
    patchMap(contentVersions, thread.id, ++nextContentVersion);
  } else if (lease.projectId !== null && lease.watch?.failed()) {
    watches.reprobe(lease.workspaceId);
  }
  lease.count++;
  if (callbacks.onContentChange) lease.contentListeners.add(callbacks.onContentChange);
  if (callbacks.onInventoryChange) lease.inventoryListeners.add(callbacks.onInventoryChange);
  const owned = lease;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (callbacks.onContentChange) owned.contentListeners.delete(callbacks.onContentChange);
    if (callbacks.onInventoryChange) owned.inventoryListeners.delete(callbacks.onInventoryChange);
    if (--owned.count === 0 && leases.get(owned.threadId) === owned) releaseLease(owned);
  };
}

/** Reactive subscription for views that only need workspace content updates (FileTree, FileArea, Folder, PatchView). */
export function watchWorkspaceContent(thread: () => Thread | null): void {
  const visible = contentVisible();
  const key = computed(() => {
    const t = thread();
    return t ? threadBindingKey(orchestration(), t.id) : null;
  });
  const grant = computed(access);
  effect(() => {
    const bindingKey = key();
    if (!visible() || bindingKey === null || grant() === "forbidden" || connection.status().phase !== "ready") return;
    const t = untracked(thread);
    if (!t) return;
    const release = untracked(() => acquireWorkspaceContent(t, bindingKey));
    cleanup(() => untracked(release));
  });
}

export const contentVersionOf = (threadId: string): number => contentVersions().get(threadId) ?? 0;

export const workspaceWatchOf = (workspaceId: string): WorkspaceWatchSnapshot | undefined =>
  watchSnapshots().get(workspaceId);

export function bumpWorkspaceContent(threadId: string): number {
  const lease = leases.get(threadId);
  if (!lease) return 0;
  if (lease.projectId !== null && (lease.watch?.top() === null || lease.watch?.failed())) {
    watches.reprobe(lease.workspaceId);
  }
  const version = ++nextContentVersion;
  patchMap(contentVersions, threadId, version);
  return version;
}

export function forgetWorkspaceContent(threadId: string): void {
  watches.forget(threadId);
  const lease = leases.get(threadId);
  if (lease) releaseLease(lease);
}

deviceCache.onClear(() => {
  for (const lease of leases.values()) releaseLease(lease);
  watches.clear();
  watchSnapshots.set(new Map());
  contentVersions.set(new Map());
});
