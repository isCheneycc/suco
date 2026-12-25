import { displayReferences, resourceName } from "@suco/protocol";
// Conversation titles from a small model. Once a conversation's first turn completes, an outbox
// effect asks a provider for a short title from the first message and reply; it replaces the default title (the
// start of the first message) unless the user renamed the conversation meanwhile.
import {
  type Command,
  type ModelInfo,
  type OrchestrationEvent,
  type ProviderId,
  type ProviderSnapshot,
  shownText,
} from "@suco/protocol";
import { cleanGeneratedTitle, defaultThreadTitle } from "@suco/shared";
import { type CompleteOptions, type HarnessAdapter, isLightweightModel, lowestEffort } from "../harnesses/contract.ts";
import type { ProviderRegistry } from "../harnesses/registry.ts";
import { EffectDeferred, type EffectHandler } from "../orchestration/effects.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";
import type { EffectDraft } from "../orchestration/types.ts";

export const TITLE_EFFECT = "thread.generateTitle";
/** How much of the first message and reply the model gets. */
const EXCERPT_CHARS = 2000;

/** Every completed turn asks; the handler only acts on a conversation's first (the reactor cannot read state). */
export function titleReactor(event: OrchestrationEvent): EffectDraft[] {
  if (event.type !== "turn.completed" || event.payload.status !== "completed") return [];
  return [{ kind: TITLE_EFFECT, payload: { threadId: event.payload.threadId, turnId: event.payload.turnId } }];
}

const excerpt = (text: string) => (text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}…` : text);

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
    if (titleSetting === "off") return [];

    let adapter: HarnessAdapter | undefined;
    let completeOptions: CompleteOptions | undefined;

    if (titleSetting === null) {
      // Fixed default rule matching client's pickInitialTitleModel (never follows thread.model.provider):
      // among enabled providers that implement complete(), prefer the first lightweight model in catalog order,
      // otherwise the first ready provider with models' default model (isDefault ?? models[0]), all at lowest effort.
      const able = providers
        .snapshots()
        .filter((s) => !providers.isDisabled?.(s.provider) && providers.adapter(s.provider)?.complete);
      const ready = able.filter((s) => s.status.state === "ready");
      const readyWithModels = ready.filter((s): s is ProviderSnapshot & { models: ModelInfo[] } =>
        Boolean(s.models?.length),
      );

      let chosen: { provider: ProviderId; model: ModelInfo } | undefined;
      for (const snapshot of readyWithModels) {
        const light = snapshot.models.find(isLightweightModel);
        if (light) {
          chosen = { provider: snapshot.provider, model: light };
          break;
        }
      }
      if (!chosen && readyWithModels.length > 0) {
        const first = readyWithModels[0]!;
        chosen = {
          provider: first.provider,
          model: first.models.find((m) => m.isDefault) ?? first.models[0]!,
        };
      }

      if (chosen) {
        adapter = providers.adapter(chosen.provider);
        completeOptions = {
          model: chosen.model.id,
          effort: lowestEffort(chosen.model),
          speed: null,
        };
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
        // No enabled ready provider reported any models (empty catalog or failed discovery): match Settings UI
        // ("没有可用模型" / "读取模型失败：…") and skip instead of silently invoking a hidden fallback model.
        return [];
      }
    } else {
      // Explicit user choice: never silently invoke a disabled provider or fall back to another provider.
      if (providers.isDisabled?.(titleSetting.provider)) return [];
      const candidate = providers.adapter(titleSetting.provider);
      if (!candidate?.complete) return [];
      const snapshot = providers.snapshots().find((s) => s.provider === titleSetting.provider);
      if (!snapshot) return [];
      if (snapshot.status.state === "checking") {
        throw new EffectDeferred(`title model provider "${titleSetting.provider}" is not ready yet`);
      }
      if (snapshot.status.state !== "ready") return [];
      adapter = candidate;
      completeOptions = {
        model: titleSetting.model,
        effort: titleSetting.effort,
        speed: titleSetting.speed,
      };
    }

    if (!adapter?.complete || !completeOptions) return [];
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
    const raw = await adapter.complete(prompt, completeOptions);
    const title = cleanGeneratedTitle(raw);
    if (title === "") return [];
    return [{ type: "thread.setGeneratedTitle", threadId, turnId, title, replaces }];
  };
}
