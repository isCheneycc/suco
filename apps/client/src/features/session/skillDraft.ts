import type { ModelInfo, ModelSelection, ProviderId, Thread } from "@suco/protocol/client";
import { parseSideCommand } from "../../stores/sideChat.ts";
import { oneTurnModel, turnOverrideFor } from "../../stores/composerText.ts";

export interface EffectiveTurnTargetInput {
  /** Conversation's own model (or resolved home model). */
  own: ModelSelection | null;
  /** Whether the composer is in a main (non-side) thread where `/side` / `/btw` routes to a side chat. */
  inMainThread: boolean;
  /** Existing active side chat's model for this main thread, when one already exists. */
  existingSideModel?: ModelSelection | null;
  /** Explicit `"本轮 → X"` override currently set on the composer. */
  explicitOverride: ModelSelection | null;
  /** Model the unchanged `↑`-recalled message originally went to (when still recalled unchanged). */
  recalledSentTo?: ModelSelection | null;
  /** Whether the composer still shows an unchanged `↑`-recalled message. */
  isRecalledUnchanged: boolean;
  /** Current message text (for `/side` detection and `@model;reply` resolution). */
  text: string;
  /** Explicit model tag texts in the current document (`modelTagTexts(doc)`). */
  modelTags: readonly string[];
  catalogEntry: (provider: ProviderId, model: string) => ModelInfo | undefined;
}

/** Resolve menus and submission against the same destination, including recall and side chat. */
export function resolveEffectiveTurnTarget(input: EffectiveTurnTargetInput): {
  model: ModelSelection | null;
  override: ModelSelection | null;
  routedToSide: boolean;
} {
  const { own } = input;
  if (!own) return { model: null, override: null, routedToSide: false };

  if (input.inMainThread && parseSideCommand(input.text) !== null) {
    return {
      model: input.existingSideModel ?? own,
      override: null,
      routedToSide: true,
    };
  }

  const set = turnOverrideFor(own, input.explicitOverride);
  const override = input.isRecalledUnchanged
    ? (set ?? input.recalledSentTo ?? null)
    : oneTurnModel(own, set, input.text, input.modelTags, input.catalogEntry).model;

  return {
    model: override ?? own,
    override,
    routedToSide: false,
  };
}

type SkillSession = Pick<Thread, "id" | "workspaceId" | "projectId">;

/** Keep the command catalog and the scope of weak/pasted selections on the same receiving session. */
export function skillSessionTarget(main: SkillSession, routedToSide: boolean, side?: SkillSession) {
  const thread = routedToSide && side ? side : main;
  return {
    threadId: thread.id,
    projectId: thread.projectId,
    workspaceKey: `thread:${thread.id}:${thread.workspaceId ?? ""}:${thread.projectId ?? ""}`,
  };
}
