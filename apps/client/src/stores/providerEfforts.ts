// Per-provider remembered reasoning effort and cross-provider effort resolution.
// Kept pure (no NSH imports) so node:test covers persistence parsing, clamping, same-provider retention,
// first-time cross-provider inheritance, and returning-provider restoration.
import { Effort, type ModelInfo, ProviderId } from "@suco/protocol";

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

/**
 * Computes the next `effort`, atomic `effortInherited` flag (persisted with the `ModelSelection` itself so
 * Settings, individual threads, and app restarts never interfere), and optional legacy backfill when leaving
 * `fromProvider` to `targetProvider` (R4-1, R5-1, R7-1, R7-2).
 */
export function resolveModelSwitchEffort(args: {
  fromProvider: ProviderId;
  fromExplicitEffort: Effort | null;
  fromEffectiveEffort: Effort | null;
  fromEffortInherited: boolean;
  targetProvider: ProviderId;
  targetModel: Pick<ModelInfo, "efforts" | "defaultEffort"> | undefined;
  remembered: ProviderEfforts;
}): {
  effort: Effort | null;
  effortInherited: boolean;
  backfill: { provider: ProviderId; effort: Effort } | null;
} {
  const {
    fromProvider,
    fromExplicitEffort,
    fromEffectiveEffort,
    fromEffortInherited,
    targetProvider,
    targetModel,
    remembered,
  } = args;
  const effort = resolveEffortForModel({
    fromProvider,
    fromEffort: fromEffectiveEffort,
    targetProvider,
    targetModel,
    remembered,
  });
  if (targetProvider === fromProvider) {
    return {
      effort,
      effortInherited: fromEffortInherited && effort !== null,
      backfill: null,
    };
  }
  const backfill =
    !fromEffortInherited && fromExplicitEffort !== null && remembered[fromProvider] === undefined
      ? { provider: fromProvider, effort: fromExplicitEffort }
      : null;
  const targetHadMemory = remembered[targetProvider] !== undefined;
  return {
    effort,
    effortInherited: !targetHadMemory && effort !== null,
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
 * - Same provider: keeps `fromEffort` unchanged (clamped to the nearest supported tier if needed).
 * - Different provider: restores `remembered[targetProvider]` when previously chosen, else inherits `fromEffort`
 *   (clamped to the nearest supported tier).
 */
export function resolveEffortForModel(args: {
  fromProvider: ProviderId;
  fromEffort: Effort | null;
  targetProvider: ProviderId;
  targetModel: Pick<ModelInfo, "efforts" | "defaultEffort"> | undefined;
  remembered: ProviderEfforts;
}): Effort | null {
  const { fromProvider, fromEffort, targetProvider, targetModel, remembered } = args;
  if (!targetModel || targetModel.efforts.length === 0) return null;
  const desired = targetProvider === fromProvider ? fromEffort : (remembered[targetProvider] ?? fromEffort);
  if (desired === null) return null;
  return nearestSupportedEffort(desired, targetModel.efforts, targetModel.defaultEffort);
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
