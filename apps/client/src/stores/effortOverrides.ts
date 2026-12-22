// Pure helpers for Settings › Providers › Default Reasoning Effort.
// Zero NSH imports so node:test covers effort union, override counts, stale/disabled cleanup, and dynamic inheritance labels.
import {
  effortOverrideKey,
  parseEffortOverrideKey,
  type Effort,
  type ModelInfo,
  type ProviderId,
} from "@suco/protocol/client";
import { EFFORT_ORDER } from "./providerEfforts.ts";
import { tr, trPlural } from "./i18n.ts";

export function savedEffortSummary(overrides: Readonly<Record<string, Effort>>, provider: ProviderId): string | null {
  const saved = overrides[effortOverrideKey(provider)];
  const count = modelOverridesForProvider(overrides, provider).length;
  if (!saved) {
    return count
      ? trPlural("settings.providers.modelOverrideSummary.one", "settings.providers.modelOverrideSummary.other", count)
      : null;
  }
  const effort = tr(`picker.effort.${saved}`);
  return count
    ? trPlural("settings.providers.savedEffortBoth.one", "settings.providers.savedEffortBoth.other", count, { effort })
    : tr("settings.providers.savedEffortProviderOnly", { effort });
}

export interface ModelOverrideEntry {
  key: string;
  model: string;
  effort: Effort;
}

/** Returns the sorted union of effort tiers supported by any model of a provider. */
export function providerSupportedEfforts(
  models: readonly Pick<ModelInfo, "efforts">[] | null | undefined,
  extra?: Effort | null,
): Effort[] {
  const seen = new Set<Effort>();
  for (const model of models ?? []) {
    for (const e of model.efforts) seen.add(e);
  }
  if (extra) seen.add(extra);
  return EFFORT_ORDER.filter((e) => seen.has(e));
}

/** Returns all keys in `overrides` belonging to `provider` (both provider-level and model-level). */
export function providerOverrideKeys(overrides: Readonly<Record<string, Effort>>, provider: ProviderId): string[] {
  const keys: string[] = [];
  for (const key of Object.keys(overrides)) {
    const parsed = parseEffortOverrideKey(key);
    if (parsed?.provider === provider) keys.push(key);
  }
  return keys;
}

/** Builds a `SettingsPatch.effortOverrides` object that clears every override belonging to `provider`. */
export function clearProviderOverridesPatch(
  overrides: Readonly<Record<string, Effort>>,
  provider: ProviderId,
): Record<string, null> {
  const patch: Record<string, null> = {};
  for (const key of providerOverrideKeys(overrides, provider)) {
    patch[key] = null;
  }
  return patch;
}

/** Returns all model-level overrides under `provider`, in insertion order. */
export function modelOverridesForProvider(
  overrides: Readonly<Record<string, Effort>>,
  provider: ProviderId,
): ModelOverrideEntry[] {
  const entries: ModelOverrideEntry[] = [];
  for (const [key, effort] of Object.entries(overrides)) {
    const parsed = parseEffortOverrideKey(key);
    if (parsed && parsed.provider === provider && parsed.model !== null) {
      entries.push({ key, model: parsed.model, effort });
    }
  }
  return entries;
}

/** Returns model-level overrides whose model id is absent from the provider's current effort-capable models. */
export function unlistedModelOverrides(
  overrides: Readonly<Record<string, Effort>>,
  provider: ProviderId,
  models: readonly Pick<ModelInfo, "id" | "efforts">[] | null | undefined,
): ModelOverrideEntry[] {
  const activeIds = new Set((models ?? []).filter((m) => m.efforts.length > 0).map((m) => m.id));
  return modelOverridesForProvider(overrides, provider).filter((entry) => !activeIds.has(entry.model));
}

/**
 * Describes what a model inherits when its own model-level override is unset (`null`),
 * respecting supported `efforts` (an unsupported provider override falls back to the model's inherent default).
 */
export function describeModelInheritedDefault(args: {
  provider: ProviderId;
  model: Pick<ModelInfo, "efforts" | "defaultEffort">;
  overrides: Readonly<Record<string, Effort>>;
}): { kind: "provider" | "model" | "unspecified"; effort: Effort | null } {
  const { provider, model, overrides } = args;
  const providerOverride = overrides[effortOverrideKey(provider)];
  if (providerOverride !== undefined && model.efforts.includes(providerOverride)) {
    return { kind: "provider", effort: providerOverride };
  }
  if (model.defaultEffort !== null && model.efforts.includes(model.defaultEffort)) {
    return { kind: "model", effort: model.defaultEffort };
  }
  return { kind: "unspecified", effort: null };
}

/** Collapsed summary for Settings › Models › Per-model settings (`[N custom efforts · ]Showing X / Y models`). */
export function formatModelSettingsSummary(overrideCount: number, visibleCount: number, totalCount: number): string {
  const shown = trPlural("settings.models.visibleCount.one", "settings.models.visibleCount.other", totalCount, {
    visible: visibleCount,
    total: totalCount,
  });
  if (overrideCount <= 0) return shown;
  const custom = trPlural(
    "settings.models.customEffortCount.one",
    "settings.models.customEffortCount.other",
    overrideCount,
  );
  return `${custom} · ${shown}`;
}

/** Provider ids that appear in `overrides` but are not in the current live provider list. */
export function orphanOverrideProviders(
  overrides: Readonly<Record<string, Effort>>,
  knownProviders: readonly ProviderId[],
): ProviderId[] {
  const known = new Set(knownProviders);
  const orphans: ProviderId[] = [];
  const seen = new Set<ProviderId>();
  for (const key of Object.keys(overrides)) {
    const parsed = parseEffortOverrideKey(key);
    if (!parsed || known.has(parsed.provider) || seen.has(parsed.provider)) continue;
    seen.add(parsed.provider);
    orphans.push(parsed.provider);
  }
  return orphans;
}
