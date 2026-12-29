// Conversation titles from a small model. Once a conversation's first turn completes, an outbox
// effect asks a provider for a short title from the first message and reply; it replaces the default title (the
// start of the first message) unless the user renamed the conversation meanwhile.
import {
  automaticTitleModel,
  displayReferences,
  lowestEffort,
  resourceName,
  type Command,
  type OrchestrationEvent,
  shownText,
} from "@suco/protocol";
import { cleanGeneratedTitle, defaultThreadTitle } from "@suco/shared";
import { StructuredHostError } from "../errors.ts";
import { type CompleteOptions, type HarnessAdapter, NonRetryableCompletionError } from "../harnesses/contract.ts";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import { EffectDeferred, type EffectHandler, EffectPermanentError } from "../orchestration/effects.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { EffectDraft } from "../orchestration/types.ts";
import { isRebindRequiredError } from "./providerAdmission.ts";

export const TITLE_EFFECT = "thread.generateTitle";
/** How much of the first message and reply the model gets. */
const EXCERPT_CHARS = 2000;

/** Every completed turn asks; the handler only acts on a conversation's first (the reactor cannot read state). */
export function titleReactor(event: OrchestrationEvent): EffectDraft[] {
  if (event.type !== "turn.completed" || event.payload.status !== "completed") return [];
  return [{ kind: TITLE_EFFECT, payload: { threadId: event.payload.threadId, turnId: event.payload.turnId } }];
}

const excerpt = (text: string) => (text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}…` : text);

class TitleAbandoned extends Error {
  constructor() {
    super("title generation skipped");
    this.name = "TitleAbandoned";
  }
}

/**
 * Idempotent: a title already given (or a turn that is not the first) leaves it as it is. A Host that dies after
 * the model answered but before the title is committed asks again on restart: one more small call, accepted.
 */
export function titleHandler(orchestrator: Orchestrator, providers: ProviderRegistry): EffectHandler {
  return async (payload): Promise<Command[]> => {
    const { threadId, turnId } = payload as { threadId: string; turnId: string };
    const read = orchestrator.readModel;
    const thread = read.thread(threadId);
    const turn = read.turn(turnId);
    // A side chat shows no title (and a promoted one keeps its first question's start).
    if (!thread || !turn || turn.ordinal !== 1 || thread.origin === "side") return [];
    const message = read.turnInput(turnId);
    if (message?.kind !== "user_message") return [];
    const userText = shownText(message.text, displayReferences(message));
    const replaces = defaultThreadTitle(userText, message.resources.map(resourceName));
    if (thread.title !== replaces) return [];

    const titleSetting = read.settings().titleModel;
    const staleTurn = () => providers.identityChangedSince(turn.model.provider, turn.createdAt);
    if (titleSetting === "off" || staleTurn()) return [];

    let chosenProvider: string | undefined;
    let adapter: HarnessAdapter | undefined;
    let completeOptions: CompleteOptions | undefined;

    if (titleSetting === null) {
      // Settings uses the same catalog policy, independently of the conversation's active model.
      const able = providers
        .snapshots()
        .filter(
          (s) =>
            !providers.isDisabled(s.provider) &&
            !providers.identityChangedSince(s.provider, turn.createdAt) &&
            providers.adapter(s.provider)?.complete,
        );
      const ready = able.filter((s) => s.status.state === "ready");
      const chosen = automaticTitleModel(ready);
      if (chosen) {
        chosenProvider = chosen.provider;
        adapter = providers.adapter(chosen.provider);
        completeOptions = { model: chosen.model, effort: chosen.effort, speed: null };
      } else {
        const loading = able.some(
          (s) =>
            s.status.state === "checking" ||
            (s.status.state === "ready" && s.models === null && s.discoveryError === null),
        );
        // Right after the Host starts providers are still being checked or discovering models: defer without
        // burning failure retry attempts until discovery settles (woken via `providers.onChange`).
        if (loading) {
          throw new EffectDeferred("no provider that can write a title is ready yet");
        }
        // No eligible automatic title model in any ready catalog. Match Settings UI
        // ("没有可用模型" / "读取模型失败：…") and skip instead of silently invoking a hidden fallback model.
        return [];
      }
    } else {
      // Explicit user choice: never silently invoke a disabled provider or fall back to another provider.
      if (providers.isDisabled(titleSetting.provider)) return [];
      if (providers.identityChangedSince(titleSetting.provider, turn.createdAt)) return [];
      const candidate = providers.adapter(titleSetting.provider);
      if (!candidate?.complete) return [];
      const snapshot = providers.snapshots().find((s) => s.provider === titleSetting.provider);
      if (!snapshot) return [];
      if (snapshot.status.state === "checking") {
        throw new EffectDeferred(`title model provider "${titleSetting.provider}" is not ready yet`);
      }
      if (snapshot.status.state !== "ready") return [];
      // A null title effort means the lowest supported level, which depends on discovery.
      if (titleSetting.effort === null && snapshot.models === null && snapshot.discoveryError === null) {
        throw new EffectDeferred("waiting for title model effort levels");
      }
      const selected = snapshot.models?.find((model) => model.id === titleSetting.model);
      if (titleSetting.effort === null && !selected) return [];
      chosenProvider = titleSetting.provider;
      adapter = candidate;
      completeOptions = {
        model: titleSetting.model,
        effort: titleSetting.effort ?? lowestEffort(selected),
        speed: titleSetting.speed,
      };
    }

    if (!chosenProvider || !adapter?.complete || !completeOptions) return [];
    const expectedIdentity = providers.identityEpoch(chosenProvider);
    const reply = read
      .history(threadId, null, 50)
      .items.find((i) => i.turnId === turnId && i.kind === "assistant_message" && i.text !== "");
    const prompt = [
      "Write a short title for this conversation, in the language the user wrote in:",
      "at most 20 characters for Chinese, Japanese or Korean, otherwise at most 6 words.",
      "Answer with the title only, no quotes or punctuation at the end.",
      "",
      `User: ${excerpt(userText || message.resources.map(resourceName).join(", "))}`,
      ...(reply && reply.kind === "assistant_message" ? [`Assistant: ${excerpt(reply.text)}`] : []),
    ].join("\n");
    const authorizeNative = () => {
      if (staleTurn() || providers.identityChangedSince(chosenProvider, turn.createdAt)) {
        throw new StructuredHostError("provider_rebind_required", "Provider account or installation changed", {
          name: providers.providerName(chosenProvider),
        });
      }
      try {
        providers.assertAdmission(chosenProvider, expectedIdentity);
      } catch (error) {
        if (error instanceof StructuredHostError) throw error;
        const current = providers.snapshot(chosenProvider);
        if (current && current.status.state !== "ready" && current.status.state !== "checking") {
          throw new TitleAbandoned();
        }
        throw error;
      }
      const latest = providers.snapshot(chosenProvider);
      if (latest && latest.status.state !== "ready") {
        if (latest.status.state === "checking") {
          throw new EffectDeferred(`title model provider "${chosenProvider}" is not ready yet`);
        }
        throw new TitleAbandoned();
      }
    };
    let raw: string;
    try {
      raw = await providers.withOperation(
        chosenProvider,
        async () => {
          authorizeNative();
          return await adapter.complete!(prompt, completeOptions, authorizeNative);
        },
        expectedIdentity,
      );
    } catch (error) {
      if (error instanceof EffectDeferred) throw error;
      if (error instanceof TitleAbandoned) return [];
      if (error instanceof NonRetryableCompletionError) {
        throw new EffectPermanentError(error.message, { cause: error });
      }
      if (isRebindRequiredError(error)) return [];
      if (error instanceof StructuredHostError && error.reason === "provider_disabled") return [];
      if (error instanceof StructuredHostError && error.reason === "provider_updating") {
        throw new EffectDeferred(error.message);
      }
      throw error;
    }
    const title = cleanGeneratedTitle(raw);
    if (title === "") return [];
    return [{ type: "thread.setGeneratedTitle", threadId, turnId, title, replaces }];
  };
}
