// The socket registers watches under a thread id, but sends changes by repository.
// Keep a single owner for each workspace across view changes. Each visible thread
// still fetches its own inventory (ownership and conflicts are thread-specific).
import type { RpcParams, RpcResult } from "@suco/protocol/client";

interface Watch {
  owner: string;
  session: object;
  version: number | undefined;
  members: Set<string>;
  /** undefined while registering, null when the Host found no repository. */
  top: string | null | undefined;
  failed: boolean;
}

export function createWorkspaceWatches(
  session: () => object | null,
  request: (params: RpcParams<"git.watchChanges">) => Promise<RpcResult<"git.watchChanges">>,
  report: (error: unknown) => void,
) {
  const watches = new Map<string, Watch>();

  function stop(workspaceId: string, watch: Watch) {
    watches.delete(workspaceId);
    if (watch.session !== session() || watch.top === null) return; // no live watch to disable
    void request({ threadId: watch.owner, workspaceId, enabled: false }).catch((error: unknown) => {
      if (watch.session === session()) report(error);
    });
  }

  function start(workspaceId: string, watch: Watch) {
    watches.set(workspaceId, watch);
    const current = () => watches.get(workspaceId) === watch && watch.session === session();
    void request({ threadId: watch.owner, workspaceId, enabled: true }).then(
      ({ top }) => {
        if (current()) watch.top = top;
      },
      (error: unknown) => {
        if (!current()) return;
        watch.failed = true;
        if (watch.members.size) report(error);
      },
    );
  }

  return {
    // Called once per visible thread, after the view refcount goes from zero to one.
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
        if (previous) stop(workspaceId, previous);
        const members = previous?.session === socket ? previous.members : new Set<string>();
        members.add(id);
        start(workspaceId, { owner: id, session: socket, version, members, top: undefined, failed: false });
      } else previous.members.add(id);
      return {
        top: () => watches.get(workspaceId)?.top,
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
    forget(id: string) {
      for (const [workspaceId, watch] of watches) {
        watch.members.delete(id);
        if (watch.owner !== id) continue;
        // The Host also drops a deleted owner's watch, even if another view still needs it.
        stop(workspaceId, watch);
        const owner = watch.members.values().next().value;
        if (owner !== undefined && watch.session === session())
          start(workspaceId, { ...watch, owner, top: undefined, failed: false });
      }
    },
    clear() {
      for (const [workspaceId, watch] of watches) stop(workspaceId, watch);
    },
  };
}
