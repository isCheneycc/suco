// Reactive session bridge implementing the `UiBlockActionPort` DIP contract for a live conversation thread.
import { conversations } from "../../stores/conversations.ts";
import { orchestration } from "../../stores/host.ts";
import {
  isThreadWritableForUiAction,
  isUiActionSubmittedInProjection,
  type UiBlockActionPort,
} from "../../stores/uiActions.ts";
import { isUiActionPending, submitUiBlockAction } from "./actions.ts";

/**
 * Returns a reactive accessor yielding a stable `UiBlockActionPort` while `threadId()` points to an existing,
 * non-archived thread, and `undefined` whenever the surface is streaming, missing, or archived.
 */
export function createThreadUiActionPort(threadId: () => string | undefined): () => UiBlockActionPort | undefined {
  let cachedThreadId: string | undefined;
  let cachedPort: UiBlockActionPort | undefined;

  return () => {
    const tid = threadId()?.trim();
    if (!tid) return undefined;
    const thread = orchestration().threads.get(tid);
    if (!isThreadWritableForUiAction(thread)) return undefined;
    if (cachedThreadId === tid && cachedPort !== undefined) return cachedPort;
    cachedThreadId = tid;
    cachedPort = {
      submit(ref, formattedMessage) {
        void submitUiBlockAction(tid, ref, formattedMessage);
      },
      isSubmitted(ref) {
        const load = conversations().get(tid);
        const items = load?.status === "ready" ? load.state.items : undefined;
        const queue = orchestration().queues.get(tid);
        return isUiActionSubmittedInProjection(items, queue, ref);
      },
      isPending(ref) {
        return isUiActionPending(tid, ref);
      },
    };
    return cachedPort;
  };
}
