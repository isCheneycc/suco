// One detail cache per message pane. Rendering and find observe the same entries.
import { cleanup, computed, context, effect, signal, untracked } from "nsh";
import { RequestError } from "../../services/connection.ts";
import { type ConversationLoad, requestThreadHistory } from "../../stores/conversations.ts";
import { createHistoryWorkDetailStore } from "../../stores/historyWorkDetails.ts";
import { onOrchestrationEvent } from "../../stores/host.ts";
import { getMemoryPressureLevel, registerManagedCache } from "../../stores/memoryGovernor.ts";

export const HistoryDetails = context<ReturnType<typeof createHistoryDetails> | null>(null);

export function useHistoryDetails() {
  const details = HistoryDetails();
  if (!details) throw new Error("Missing message pane for tool details");
  return details;
}

export function createHistoryDetails(
  threadId: string,
  active: () => boolean,
  load: () => ConversationLoad | undefined,
) {
  const version = signal(0);
  const store = createHistoryWorkDetailStore({
    threadId,
    fetchHistory: requestThreadHistory,
    getPressure: getMemoryPressureLevel,
    isForbiddenError: (error) => error instanceof RequestError && error.code === "forbidden",
    onStateChange: () => version.set(untracked(version) + 1),
  });
  effect(() => store.setActive(active()));
  // Follow this reader (including detached windows). Updates in other sessions must
  // not release a forbidden response latched by a detail request.
  const access = computed(() => {
    const current = load();
    if (current?.status === "failed" && current.forbidden) return current;
    return current?.status === "ready" ? "ready" : null;
  });
  effect(() => {
    const status = access();
    if (status === "ready") store.setGlobalForbidden(false);
    else if (status) store.setGlobalForbidden(true, status.error);
  });
  cleanup(onOrchestrationEvent((event) => store.onOrchestrationEvent(event)));
  cleanup(
    registerManagedCache({
      name: `session.historyDetails:${threadId}`,
      estimatedBytes: () => store.estimatedBytes(),
      onThreadDeleted: (id) => {
        if (id === threadId) store.onClear();
      },
      onReset: (ids) => (ids && !ids.has(threadId) ? store.onClear() : store.onReset()),
      onClear: () => store.onClear(),
      trim: (level) => store.trim(level),
    }),
  );
  cleanup(() => store.dispose());
  return {
    store,
    version,
    getWorkChunkItems(key: string) {
      version();
      const state = store.getChunkState(key);
      return state.status === "ready" ? state.items : undefined;
    },
    getToolOutput(id: string) {
      version();
      const state = store.getOutputState(id);
      return state.status === "ready" ? state.output : undefined;
    },
  };
}
