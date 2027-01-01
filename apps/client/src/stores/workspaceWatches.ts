// The socket registers watches under a thread id, but sends changes by repository.
// Keep a single owner for each workspace across view changes. Each visible thread
// still fetches its own inventory or lightweight branch info as needed.
import type { RpcParams, RpcResult } from "@suco/protocol/client";

export interface WorkspaceWatchSnapshot {
  /** undefined while registering, null when the Host confirmed no repository. */
  readonly top: string | null | undefined;
  /** undefined while registering or omitted by an older Host; null when not a git repository. */
  readonly checkoutId: string | null | undefined;
  readonly failed: boolean;
  /** True when the Host asynchronously dropped this watch due to native watcher failure. */
  readonly lost?: boolean;
  readonly error?: unknown;
}

interface Watch {
  id: string;
  owner: string;
  session: object;
  version: number | undefined;
  members: Set<string>;
  /** undefined while registering, null when the Host found no repository. */
  top: string | null | undefined;
  checkoutId: string | null | undefined;
  failed: boolean;
  lost: boolean;
  error?: unknown;
}

const snapshotOf = (watch: Watch): WorkspaceWatchSnapshot => ({
  top: watch.top,
  checkoutId: watch.checkoutId,
  failed: watch.failed,
  ...(watch.lost ? { lost: true } : {}),
  ...(watch.failed ? { error: watch.error } : {}),
});

// The same owner can register again before a previous loss notification arrives.
let nextWatchId = 0;
const createWatch = (owner: string, session: object, version: number | undefined, members: Set<string>): Watch => ({
  id: String(++nextWatchId),
  owner,
  session,
  version,
  members,
  top: undefined,
  checkoutId: undefined,
  failed: false,
  lost: false,
});

export function createWorkspaceWatches(
  session: () => object | null,
  request: (params: RpcParams<"git.watchChanges">) => Promise<RpcResult<"git.watchChanges">>,
  report: (error: unknown) => void,
  onUpdate?: (workspaceId: string, snapshot: WorkspaceWatchSnapshot | null) => void,
) {
  const watches = new Map<string, Watch>();

  function stop(workspaceId: string, watch: Watch, notify = true) {
    watches.delete(workspaceId);
    if (notify) onUpdate?.(workspaceId, null);
    if (watch.session !== session() || watch.top === null) return; // no live watch to disable
    void request({ threadId: watch.owner, workspaceId, enabled: false }).catch((error: unknown) => {
      if (watch.session === session()) report(error);
    });
  }

  function start(workspaceId: string, watch: Watch) {
    watches.set(workspaceId, watch);
    onUpdate?.(workspaceId, snapshotOf(watch));
    const current = () => watches.get(workspaceId) === watch && watch.session === session();
    void request({ threadId: watch.owner, workspaceId, enabled: true, watchId: watch.id }).then(
      ({ top, checkoutId }) => {
        if (!current() || watch.lost) return;
        watch.top = top;
        watch.checkoutId = checkoutId !== undefined ? checkoutId : top === null ? null : undefined;
        watch.failed = false;
        watch.error = undefined;
        onUpdate?.(workspaceId, snapshotOf(watch));
      },
      (error: unknown) => {
        if (!current() || watch.lost) return;
        watch.failed = true;
        watch.error = error;
        onUpdate?.(workspaceId, snapshotOf(watch));
        if (watch.members.size) report(error);
      },
    );
  }

  return {
    // Called once per visible thread, after its content refcount goes from zero to one.
    acquire(id: string, workspaceId: string, version: number | undefined) {
      const socket = session();
      if (!socket) return;
      const previous = watches.get(workspaceId);
      if (
        !previous ||
        previous.session !== socket ||
        previous.version !== version ||
        previous.top === null ||
        previous.failed
      ) {
        if (previous) stop(workspaceId, previous, false);
        const members = previous?.session === socket ? previous.members : new Set<string>();
        members.add(id);
        start(workspaceId, createWatch(id, socket, version, members));
      } else previous.members.add(id);
      return {
        top: () => watches.get(workspaceId)?.top,
        checkoutId: () => watches.get(workspaceId)?.checkoutId,
        failed: () => watches.get(workspaceId)?.failed ?? false,
        release() {
          const watch = watches.get(workspaceId);
          if (!watch || watch.session !== socket || !watch.members.delete(id) || watch.members.size) return;
          // Cleanup can run before the replacement view mounts in the same signal batch.
          queueMicrotask(() => {
            if (watches.get(workspaceId) === watch && !watch.members.size) stop(workspaceId, watch);
          });
        },
      };
    },
    markLost(watchId: string, top: string, error?: unknown): string | null {
      const socket = session();
      if (!socket) return null;
      for (const [workspaceId, watch] of watches) {
        if (
          watch.id !== watchId ||
          watch.session !== socket ||
          watch.lost ||
          (watch.top !== undefined && watch.top !== top)
        ) {
          continue;
        }
        watch.lost = true;
        watch.failed = true;
        watch.top = undefined;
        watch.checkoutId = undefined;
        watch.error = error;
        onUpdate?.(workspaceId, snapshotOf(watch));
        if (watch.members.size && error !== undefined) report(error);
        return workspaceId;
      }
      return null;
    },
    reprobe(workspaceId: string) {
      const socket = session();
      const watch = watches.get(workspaceId);
      if (!socket || !watch || watch.session !== socket || !watch.members.size || (watch.top !== null && !watch.failed))
        return;
      const owner = watch.members.values().next().value;
      if (owner === undefined) return;
      stop(workspaceId, watch, false);
      start(workspaceId, createWatch(owner, socket, watch.version, watch.members));
    },
    forget(id: string) {
      for (const [workspaceId, watch] of watches) {
        watch.members.delete(id);
        if (watch.owner !== id) continue;
        // The Host also drops a deleted owner's watch, even if another view still needs it.
        const owner = watch.members.values().next().value;
        const canRebind = owner !== undefined && watch.session === session();
        stop(workspaceId, watch, !canRebind);
        if (canRebind) start(workspaceId, createWatch(owner, watch.session, watch.version, watch.members));
      }
    },
    clear() {
      for (const [workspaceId, watch] of watches) stop(workspaceId, watch);
    },
  };
}
