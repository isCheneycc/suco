// Per-provider remembered reasoning effort and cross-provider effort resolution.
// Kept pure (no NSH imports) so node:test covers persistence parsing, clamping, same-provider retention,
// first-time cross-provider inheritance, returning-provider restoration, and settings effortOverrides priority.
import {
  Effort,
  type InherentEffortSource,
  type ModelInfo,
  ProviderId,
  resolveEffectiveDefaultEffort,
} from "@suco/protocol";

export type ProviderEfforts = Readonly<Record<ProviderId, Effort>>;

/** Canonical ascending intensity order used for nearest-supported clamping when models differ in tier sets. */
export const EFFORT_ORDER: readonly Effort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];

const effortRank = (effort: Effort): number => EFFORT_ORDER.indexOf(effort);

/** Parses persisted per-provider effort memory; ignores malformed keys or unknown effort levels. */
export function parseProviderEfforts(raw: unknown): ProviderEfforts {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Record<ProviderId, Effort> = {};
  for (const [key, value] of Object.entries(raw)) {
    const provider = ProviderId.safeParse(key);
    const effort = Effort.safeParse(value);
    if (provider.success && effort.success) out[provider.data] = effort.data;
  }
  return out;
}

/** Immutable update recording the user's latest chosen effort for `provider`. */
export function setProviderEffort(map: ProviderEfforts, provider: ProviderId, effort: Effort): ProviderEfforts {
  if (map[provider] === effort) return map;
  return { ...map, [provider]: effort };
}

export type SwitchTargetModel = Pick<ModelInfo, "efforts" | "defaultEffort"> & {
  id?: string;
  resolvedModel?: string | null;
  defaultEffortSource?: InherentEffortSource | null;
};

/**
 * Computes the next `effort`, atomic `effortInherited` flag (persisted with the `ModelSelection` itself so
 * Settings, individual threads, and app restarts never interfere), and optional legacy backfill when leaving
 * `fromProvider` to `targetProvider` (R4-1, R5-1, R7-1, R7-2).
 *
 * Priority rules:
 * - A matching model-level setting override (`override_model`) always resets `effort: null` so the setting takes effect.
 * - Cross-provider switch hitting a provider-level setting override (`override_provider`) resets `effort: null`
 *   instead of letting old device memory or cross-provider inheritance shadow the user's configured default.
 * - If the user has not touched the effort slider in this session (`fromExplicitEffort === null`), switching models
 *   never promotes the previous model's default effort into an explicit effort on the target model.
 */
export function resolveModelSwitchEffort(args: {
  fromProvider: ProviderId;
  fromModel?: string;
  fromExplicitEffort: Effort | null;
  fromEffectiveEffort: Effort | null;
  fromEffortInherited: boolean;
  targetProvider: ProviderId;
  targetModel: SwitchTargetModel | undefined;
  remembered: ProviderEfforts;
  overrides?: Readonly<Record<string, Effort>> | null;
}): {
  effort: Effort | null;
  effortInherited: boolean;
  backfill: { provider: ProviderId; effort: Effort } | null;
} {
  const {
    fromProvider,
    fromModel,
    fromExplicitEffort,
    fromEffortInherited,
    targetProvider,
    targetModel,
    remembered,
    overrides,
  } = args;

  const backfill =
    targetProvider !== fromProvider &&
    !fromEffortInherited &&
    fromExplicitEffort !== null &&
    remembered[fromProvider] === undefined
      ? { provider: fromProvider, effort: fromExplicitEffort }
      : null;

  if (!targetModel || targetModel.efforts.length === 0) {
    return { effort: null, effortInherited: false, backfill };
  }

  const effectiveDefault = resolveEffectiveDefaultEffort({
    provider: targetProvider,
    model: targetModel.id ?? "",
    resolvedModel: targetModel.resolvedModel,
    efforts: targetModel.efforts,
    defaultEffort: targetModel.defaultEffort,
    defaultEffortSource: targetModel.defaultEffortSource ?? null,
    overrides: overrides ?? undefined,
  });

  // Re-selecting the same (provider, model) is not a model switch: keep the current explicit effort intact.
  if (
    targetProvider === fromProvider &&
    fromModel !== undefined &&
    targetModel.id !== undefined &&
    fromModel === targetModel.id
  ) {
    if (fromExplicitEffort === null) {
      return { effort: null, effortInherited: false, backfill: null };
    }
    const effort = nearestSupportedEffort(fromExplicitEffort, targetModel.efforts, effectiveDefault.effort);
    return {
      effort,
      effortInherited: fromEffortInherited && effort !== null,
      backfill: null,
    };
  }

  // Model-level override in Settings always takes precedence on switch so the target runs with `effort: null`.
  if (effectiveDefault.source === "override_model") {
    return { effort: null, effortInherited: false, backfill };
  }

  if (targetProvider === fromProvider) {
    // Untouched slider (`fromExplicitEffort === null`): never turn the old model's default into an explicit choice.
    if (fromExplicitEffort === null) {
      return { effort: null, effortInherited: false, backfill: null };
    }
    const effort = nearestSupportedEffort(fromExplicitEffort, targetModel.efforts, effectiveDefault.effort);
    return {
      effort,
      effortInherited: fromEffortInherited && effort !== null,
      backfill: null,
    };
  }

  // Cross-provider switch: provider-level override wins over old device memory and inheritance.
  if (effectiveDefault.source === "override_provider") {
    return { effort: null, effortInherited: false, backfill };
  }

  const rememberedEffort = remembered[targetProvider];
  if (rememberedEffort !== undefined) {
    const effort = nearestSupportedEffort(rememberedEffort, targetModel.efforts, effectiveDefault.effort);
    return { effort, effortInherited: false, backfill };
  }

  // No override and no remembered effort for target provider: only inherit if the user explicitly chose an effort.
  if (fromExplicitEffort === null) {
    return { effort: null, effortInherited: false, backfill };
  }
  const effort = nearestSupportedEffort(fromExplicitEffort, targetModel.efforts, effectiveDefault.effort);
  return {
    effort,
    effortInherited: effort !== null,
    backfill,
  };
}

/**
 * Picks `desired` when supported by the target model, otherwise the nearest supported effort by intensity rank
 * (preferring `defaultEffort` on an exact tie, else the more conservative lower tier).
 */
export function nearestSupportedEffort(
  desired: Effort,
  supported: readonly Effort[],
  defaultEffort: Effort | null = null,
): Effort | null {
  if (supported.length === 0) return null;
  if (supported.includes(desired)) return desired;
  const targetRank = effortRank(desired);
  let best = supported[0]!;
  let bestDist = Math.abs(effortRank(best) - targetRank);
  for (let i = 1; i < supported.length; i++) {
    const candidate = supported[i]!;
    const dist = Math.abs(effortRank(candidate) - targetRank);
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    } else if (dist === bestDist) {
      if (defaultEffort !== null && candidate === defaultEffort && best !== defaultEffort) {
        best = candidate;
      } else if ((defaultEffort === null || best !== defaultEffort) && effortRank(candidate) < effortRank(best)) {
        best = candidate;
      }
    }
  }
  return best;
}

/**
 * Resolves the reasoning effort to display or apply when moving to `targetModel` under `targetProvider`:
 * - Model-level override (or cross-provider provider-level override): returns `null` so the Settings override applies.
 * - Same provider: keeps `fromEffort` unchanged (clamped to the nearest supported tier if needed).
 * - Different provider: restores `remembered[targetProvider]` when previously chosen, else inherits `fromEffort`
 *   (clamped to the nearest supported tier).
 */
export function resolveEffortForModel(args: {
  fromProvider: ProviderId;
  fromEffort: Effort | null;
  targetProvider: ProviderId;
  targetModel: SwitchTargetModel | undefined;
  remembered: ProviderEfforts;
  overrides?: Readonly<Record<string, Effort>> | null;
}): Effort | null {
  const { fromProvider, fromEffort, targetProvider, targetModel, remembered, overrides } = args;
  if (!targetModel || targetModel.efforts.length === 0) return null;
  const effectiveDefault = resolveEffectiveDefaultEffort({
    provider: targetProvider,
    model: targetModel.id ?? "",
    resolvedModel: targetModel.resolvedModel,
    efforts: targetModel.efforts,
    defaultEffort: targetModel.defaultEffort,
    defaultEffortSource: targetModel.defaultEffortSource ?? null,
    overrides: overrides ?? undefined,
  });
  if (effectiveDefault.source === "override_model") return null;
  if (targetProvider !== fromProvider && effectiveDefault.source === "override_provider") return null;
  const desired = targetProvider === fromProvider ? fromEffort : (remembered[targetProvider] ?? fromEffort);
  if (desired === null) return null;
  return nearestSupportedEffort(desired, targetModel.efforts, effectiveDefault.effort);
}

/** Picks a representative model for previewing another provider's effort slider and capabilities before selection. */
export function referenceModelForProvider(models: readonly ModelInfo[] | null): ModelInfo | null {
  if (!models || models.length === 0) return null;
  return (
    models.find((m) => m.isDefault && m.efforts.length > 0) ??
    models.find((m) => m.efforts.length > 0) ??
    models.find((m) => m.isDefault) ??
    models[0] ??
    null
  );
}

/**
 * Resolves a user's explicit preview-slider selection when committing a model on that provider tab:
 * honors the chosen tier (or nearest supported tier on the chosen model) ahead of any Settings override.
 */
export function commitPreviewEffort(
  previewEffort: Effort | undefined,
  targetModel: Pick<ModelInfo, "efforts"> | undefined,
  fallbackDefault: Effort | null = null,
): Effort | undefined {
  if (previewEffort === undefined || !targetModel || targetModel.efforts.length === 0) return undefined;
  return nearestSupportedEffort(previewEffort, targetModel.efforts, fallbackDefault) ?? undefined;
}

/**
 * Default reasoning effort used by one-off title generation (`titles.ts` -> `adapter.complete()`) when
 * `titleModel.effort === null`, isolated from session `effortOverrides`:
 * - Antigravity & Codex prefer the lowest supported tier (`lowestEffort`).
 * - Claude omits `effort` (unspecified).
 */
export function titleDefaultEffort(
  provider: ProviderId,
  model: Pick<ModelInfo, "efforts" | "defaultEffort"> | undefined,
): Effort | null {
  if (!model || model.efforts.length === 0) return null;
  if (provider === "claude") return null;
  const lowest = EFFORT_ORDER.find((e) => model.efforts.includes(e)) ?? model.efforts[0] ?? null;
  if (lowest !== null) return lowest;
  return provider === "codex" ? model.defaultEffort : null;
}
