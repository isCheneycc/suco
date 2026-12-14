import type { ModelSelection, PermissionMode, Thread } from "@suco/protocol";
import { type DeletionScope, deletionDigest, deletionTargets } from "../orchestration/decider.ts";
import type { ReadModel } from "../orchestration/readModel.ts";

/** A model selection for tests; only the fake adapter ever sees it. */
export const TEST_MODEL: ModelSelection = {
  provider: "claude",
  model: "fake-model",
  effort: null,
  speed: null,
  ultracode: false,
};

/** The fields `thread.create` needs besides ids and title. */
export const THREAD_DEFAULTS = { model: TEST_MODEL, permissionMode: "ask" as PermissionMode };

/** A delete's `confirmed` for exactly these threads, as the client sends it from `threads.deletionPreview`. */
export const confirm = (threadIds: readonly string[], restartInterrupting: number | null = null) => ({
  digest: deletionDigest(threadIds.map((id) => ({ id }) as Thread)),
  restartInterrupting,
});

/** `confirmed` for whatever the delete takes now (tests about what happens after the confirmation). */
export function confirmCurrent(readModel: ReadModel, scope: DeletionScope) {
  return { digest: deletionDigest(deletionTargets(readModel, scope)), restartInterrupting: null };
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
