import type { RpcResult } from "@suco/protocol/client";
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { connection, describeFailure } from "../../services/host.ts";
import { liveSessions, orchestration } from "../../stores/host.ts";

type Snapshot = RpcResult<"localServices.list">;
export type Service = Snapshot["services"][number];
const watches = signal<ReadonlyMap<string, ReturnType<typeof watchThread>>>(new Map());

export function localServices(threadId: string | undefined): Service[] | null {
  const state = threadId && watches().get(threadId)?.state();
  return Array.isArray(state) ? state : null;
}

export function refreshServices(threadId: string) {
  untracked(watches).get(threadId)?.refresh();
}

// One loop per distinct visible session, shared by links and the overview.
export function watchLocalServices(visible: () => (string | null | undefined)[]) {
  const selected = computed<string[]>((previous) => {
    const ids =
      connection.status().phase === "ready" && connection.resourceSession()?.sameMachine
        ? [...new Set(visible().filter((id): id is string => !!id && liveSessions().get(id)?.state === "open"))]
        : [];
    return previous?.length === ids.length && ids.every((id, i) => id === previous[i]) ? previous : ids;
  });
  effect(() => {
    watches.set(new Map(selected().map((id) => [id, watchThread(id)])));
  });
}

function watchThread(threadId: string) {
  const state = signal<Service[] | "failed" | null>(null);
  const revision = signal(0);
  const runtime = computed(() => liveSessions().get(threadId)?.runtimeInstanceId);
  const turn = computed(() => orchestration().activeTurns.get(threadId)?.id);
  effect(() => {
    runtime();
    state.set(null);
    let failures = 0;
    effect(() => {
      revision();
      const running = !!turn();
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        try {
          const snapshot = await connection.request("localServices.list", { threadId });
          if (cancelled) return;
          failures = 0;
          state.set(snapshot.services);
          // A command may bind a socket well after the turn returns.
          if (!snapshot.supported || !(running || snapshot.watch)) return;
        } catch (error) {
          if (cancelled) return;
          // Keep the last snapshot for one missed poll. Invalidate and log once per outage.
          if (++failures === 2) {
            state.set("failed");
            console.warn("[localServices] port discovery failed", describeFailure(error));
          }
        }
        if (!cancelled) timer = setTimeout(() => void read(), 4000);
      };
      untracked(() => void read());
      cleanup(() => {
        cancelled = true;
        clearTimeout(timer);
      });
    });
  });
  return { state, refresh: () => revision.set(untracked(revision) + 1) };
}
