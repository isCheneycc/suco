// Pure helpers for Settings › 对话 › 标题 (no NSH imports so node:test covers them).
import type { Effort, ModelInfo, ModelSelection, ProviderId, ProviderSnapshot, TitleModel } from "@suco/protocol";
import { tr } from "./i18n.ts";
import { enabledProviders, isProviderDisabled } from "./providerMeta.ts";

export const TITLE_MODEL_DISABLED_HINT = "所选提供方已停用，自动生成标题暂不生效";

const LIGHTWEIGHT_TOKENS = new Set(["mini", "luna", "hydrogen", "flash", "lite", "haiku"]);
const EFFORT_LOWEST_ORDER: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function isLightweightModel(model: ModelInfo): boolean {
  const tokens = `${model.id} ${model.label}`.toLowerCase().split(/[^a-z0-9]+/);
  return tokens.some((token) => LIGHTWEIGHT_TOKENS.has(token));
}

function lowestEffort(model: ModelInfo): Effort | null {
  if (model.efforts.length === 0) return null;
  for (const effort of EFFORT_LOWEST_ORDER) {
    if (model.efforts.includes(effort as Effort)) return effort as Effort;
  }
  return model.efforts[0] ?? null;
}

/**
 * Picks the fixed default title model when `settings.titleModel` is `null` (or when re-enabling without a
 * remembered explicit choice): prefers a lightweight model (`mini` / `luna` / `hydrogen` / `flash` / `lite` /
 * `haiku`) at its lowest reasoning effort from an enabled ready provider, falling back to the first ready enabled
 * provider's default model.
 */
export function pickInitialTitleModel(
  snapshots: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
): ModelSelection | null {
  const ready = enabledProviders(snapshots, disabledProviders).filter(
    (s): s is ProviderSnapshot & { models: ModelInfo[] } => s.status.state === "ready" && Boolean(s.models?.length),
  );
  for (const snapshot of ready) {
    const light = snapshot.models.find(isLightweightModel);
    if (light) {
      return {
        provider: snapshot.provider,
        model: light.id,
        effort: lowestEffort(light),
        speed: null,
        ultracode: false,
      };
    }
  }
  const first = ready[0];
  if (!first) return null;
  const fallback = first.models.find((m) => m.isDefault) ?? first.models[0]!;
  return {
    provider: first.provider,
    model: fallback.id,
    effort: lowestEffort(fallback),
    speed: null,
    ultracode: false,
  };
}

export type TitleModelAvailability =
  | { kind: "ready"; initial: ModelSelection }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "all_disabled" }
  | { kind: "empty" };

/**
 * Distinguishes ready, still-loading, failed, all-providers-disabled, and genuinely empty catalogs so
 * Settings › 对话 › 标题 never masks loading or provider/discovery errors as "没有可用模型".
 */
export function resolveTitleModelAvailability(
  snapshots: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
): TitleModelAvailability {
  const initial = pickInitialTitleModel(snapshots, disabledProviders);
  if (initial) return { kind: "ready", initial };
  if (snapshots === null) return { kind: "loading" };
  const enabled = enabledProviders(snapshots, disabledProviders);
  if (snapshots.length > 0 && enabled.length === 0) return { kind: "all_disabled" };
  const loading = enabled.some(
    (s) =>
      s.status.state === "checking" || (s.status.state === "ready" && s.models === null && s.discoveryError === null),
  );
  if (loading) return { kind: "loading" };
  const discoveryFailed = enabled.find((s) => s.status.state === "ready" && s.discoveryError !== null);
  if (discoveryFailed)
    return { kind: "error", message: tr("provider.titleDiscoveryFailed", { error: discoveryFailed.discoveryError! }) };
  const detectFailed = enabled.find((s) => s.status.state === "error");
  if (detectFailed && detectFailed.status.state === "error") {
    return { kind: "error", message: tr("provider.titleDetectFailed", { error: detectFailed.status.message }) };
  }
  return { kind: "empty" };
}

/**
 * Strips session-only capabilities (`cyber`, `ultracode`) that one-off title completion ignores so saved settings
 * always match what title generation actually sends.
 */
export function sanitizeTitleModelSelection(selection: ModelSelection): ModelSelection {
  const { cyber: _cyber, ...rest } = selection;
  return { ...rest, ultracode: false };
}

/** Type guard for an explicit `ModelSelection` (safely excluding `null` and `"off"`). */
export function isExplicitTitleModel(titleModel: TitleModel): titleModel is ModelSelection {
  return titleModel !== null && typeof titleModel === "object";
}

/** Whether automatic title generation is enabled (`null` uses the fixed default model; `"off"` disables it). */
export function isTitleGenerationEnabled(titleModel: TitleModel): boolean {
  return titleModel !== "off";
}

/**
 * Model displayed in the "标题模型" picker: explicit user choice as-is (even if its provider is currently
 * disabled), or the fixed default lightweight model when `titleModel` is `null`; `null` when off or unavailable.
 */
export function resolveDisplayedTitleModel(
  titleModel: TitleModel,
  snapshots: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
): ModelSelection | null {
  if (titleModel === "off") return null;
  if (isExplicitTitleModel(titleModel)) return titleModel;
  return pickInitialTitleModel(snapshots, disabledProviders);
}

/** Value to persist when the user switches "自动生成标题" on: remembered explicit choice, ready initial, or `null`. */
export function resolveTitleModelOnEnable(
  remembered: ModelSelection | null,
  availability: TitleModelAvailability,
): TitleModel {
  if (remembered) return sanitizeTitleModelSelection(remembered);
  if (availability.kind === "ready") return sanitizeTitleModelSelection(availability.initial);
  return null;
}

/** Warning hint under "标题模型" when the chosen model's provider is currently disabled. */
export function titleModelDisabledHint(
  titleModel: TitleModel,
  disabledProviders?: readonly ProviderId[] | null,
): string | undefined {
  if (!isExplicitTitleModel(titleModel)) return undefined;
  return isProviderDisabled(titleModel.provider, disabledProviders) ? tr("provider.titleModelDisabledHint") : undefined;
}
