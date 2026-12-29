import type { Effort, ModelInfo, ModelSelection, ProviderSnapshot } from "./providers.ts";

const LIGHTWEIGHT_MODEL_TOKENS = new Set(["mini", "luna", "hydrogen", "flash", "lite"]);
const EFFORT_LOWEST_ORDER: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export function isLightweightModel(model: ModelInfo): boolean {
  const tokens = `${model.id} ${model.label}`.toLowerCase().split(/[^a-z0-9]+/);
  return tokens.some((token) => LIGHTWEIGHT_MODEL_TOKENS.has(token));
}

/** Picks the lowest reasoning effort supported by `model`, or `null` when the model has no effort levels. */
export function lowestEffort(model: ModelInfo | undefined): Effort | null {
  if (!model || model.efforts.length === 0) return null;
  for (const effort of EFFORT_LOWEST_ORDER) {
    if (model.efforts.includes(effort as Effort)) return effort as Effort;
  }
  return model.efforts[0] ?? null;
}

/** Ready, enabled title providers in catalog order. Never guess eligibility from a model's price or name. */
export function automaticTitleModel(
  catalogs: readonly Pick<ProviderSnapshot, "provider" | "models">[],
): ModelSelection | null {
  let fallback: ModelSelection | null = null;
  for (const { provider, models } of catalogs) {
    const eligible = models?.filter((model) => model.automaticTitle !== false);
    if (!eligible?.length) continue;
    const light = eligible.find(isLightweightModel);
    const picked = light ?? eligible.find((model) => model.isDefault) ?? eligible[0]!;
    const selection = { provider, model: picked.id, effort: lowestEffort(picked), speed: null, ultracode: false };
    if (light) return selection;
    fallback ??= selection;
  }
  return fallback;
}
