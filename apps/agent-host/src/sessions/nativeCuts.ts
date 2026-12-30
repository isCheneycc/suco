import type { NativeCut } from "@suco/protocol";
import { ResumeUnavailable } from "../harnesses/contract.ts";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import type { Log } from "../log.ts";
import type { ConversationPlan } from "../orchestration/rewindDecider.ts";
import { describeProviderStatus } from "../harnesses/detection.ts";

// What becomes of a thread's provider conversations when its history is cut: each is copied by
// its provider, cut after the last turn kept, and the thread takes the copy; the original stays as it was, so a
// command refused afterwards leaves nothing out of step. One that cannot be copied is let go instead: the next turn
// starts a new conversation and is handed what it has not seen (`handoff.ts`), so no model keeps a turn that went.

export type CutMode =
  /** Every conversation that saw a turn that goes is copied up to the cut, or let go. */
  | "rollback"
  /** Every conversation with a turn kept is copied up to the cut for the new thread; one that cannot is left out. */
  | "fork";

/**
 * The cuts of `plans` (`conversationPlans`) for `mode`: copies made through each provider's `forkConversation`, at
 * the cut point of the conversation's last kept turn. A conversation is let go
 * (`to: null`, rollback) or left out (fork) when nothing of it is kept, it took a package it never confirmed, its
 * provider cannot copy, or the adapter explicitly reports `ResumeUnavailable` (e.g. missing cut point or gone
 * conversation, logged). Transport, auth, admission, and unknown errors propagate.
 */
export async function cutConversations(
  providers: ProviderRegistry,
  plans: readonly ConversationPlan[],
  cwd: string,
  mode: CutMode,
  log: Log,
  authorize?: () => void,
): Promise<NativeCut[]> {
  const cuts: NativeCut[] = [];
  for (const plan of plans) {
    // Untouched by a rollback: it saw nothing that goes.
    if (mode === "rollback" && !plan.later) continue;
    const base = { provider: plan.provider, guestModel: plan.guestModel, from: plan.conversation };
    const letGo = () => {
      if (mode === "rollback") cuts.push({ ...base, to: null, anchors: [] });
    };
    const last = plan.kept.at(-1);
    const adapter = providers.adapter(plan.provider);
    if (
      !last ||
      plan.uncertain ||
      !adapter?.forkConversation ||
      providers.isDisabled(plan.provider) ||
      providers.isUpdating(plan.provider)
    ) {
      letGo();
      continue;
    }
    authorize?.();
    try {
      const copy = await providers.withOperation(plan.provider, async () => {
        const expectedIdentity = providers.identityEpoch(plan.provider);
        authorize?.();
        providers.assertAdmission(plan.provider, expectedIdentity);
        const snapshot = providers.snapshot(plan.provider);
        if (snapshot && snapshot.status.state !== "ready") {
          throw new Error(`${plan.provider} is not ready: ${describeProviderStatus(snapshot.status)}`);
        }
        return await adapter.forkConversation!({
          nativeThreadId: plan.conversation,
          authorizeNative: () => {
            authorize?.();
            providers.assertAdmission(plan.provider, expectedIdentity);
          },
          cwd,
          // Cut there even when nothing later went to it: the conversation may go on while it is copied.
          upTo: { nativeTurnId: last.turn.nativeTurnId, anchor: last.anchor },
        });
      });
      const { anchors } = copy;
      cuts.push({
        ...base,
        to: copy.nativeThreadId,
        // Renumbered by the copy: each kept turn's cut point as the copy has it (unknown when it was not matched).
        anchors:
          anchors === null
            ? []
            : plan.kept.map((k) => ({
                turnId: k.turn.id,
                anchor: k.anchor === null ? null : (anchors.get(k.anchor) ?? null),
              })),
      });
    } catch (error) {
      if (!(error instanceof ResumeUnavailable)) throw error;
      log(
        `${plan.provider} conversation ${plan.conversation}: could not copy it up to turn ${last.turn.id}; ${
          mode === "rollback" ? "letting it go" : "the fork starts it anew"
        }`,
        error,
      );
      letGo();
    }
  }
  return cuts;
}
