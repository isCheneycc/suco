import { z } from "zod";
import { Effort, EffortSource, InherentEffortSource, PROVIDER_ID_PATTERN, type ProviderId } from "./providers.ts";

// Pure reasoning-effort resolution middle layer shared by Host and client.
// Zero Node/DOM/eval dependencies (QuickJS release builds disable eval / new Function).

export { EffortSource, InherentEffortSource };

export type EffectiveDefaultEffortSource = Exclude<EffortSource, "explicit">;

/**
 * Parses a key in `Settings.effortOverrides`: either `"<provider>"` (provider-level default)
 * or `"<provider>/<model>"` (split on the first `/`, so model ids containing `/` stay intact).
 */
export function parseEffortOverrideKey(key: string): { provider: ProviderId; model: string | null } | null {
  if (key.length === 0) return null;
  const slash = key.indexOf("/");
  if (slash === -1) {
    if (key.length > 64 || !PROVIDER_ID_PATTERN.test(key)) return null;
    return { provider: key, model: null };
  }
  const provider = key.slice(0, slash);
  const model = key.slice(slash + 1);
  if (provider.length === 0 || provider.length > 64 || !PROVIDER_ID_PATTERN.test(provider)) return null;
  if (model.length === 0 || model.length > 200) return null;
  return { provider, model };
}

/** Formats a key for `Settings.effortOverrides` (`provider` or `provider/model`). */
export function effortOverrideKey(provider: ProviderId, model?: string | null): string {
  return model ? `${provider}/${model}` : provider;
}

export const EffortOverrideKey = z
  .string()
  .min(1)
  .max(265)
  .refine((key) => parseEffortOverrideKey(key) !== null, { message: "invalid effort override key" });
export type EffortOverrideKey = z.infer<typeof EffortOverrideKey>;

export const EffortOverrides = z.record(EffortOverrideKey, Effort);
export type EffortOverrides = z.infer<typeof EffortOverrides>;

export const EffortOverridesPatch = z.record(EffortOverrideKey, Effort.nullable());
export type EffortOverridesPatch = z.infer<typeof EffortOverridesPatch>;

/**
 * Thrown by `resolveExecutionEffort` when an explicit effort is not supported by a known model.
 * Explicit selections never silently downgrade.
 */
export class UnsupportedEffortError extends Error {
  readonly model: string;
  readonly effort: Effort;
  readonly supportedEfforts: readonly Effort[];

  constructor(model: string, effort: Effort, supportedEfforts: readonly Effort[]) {
    super(`${model} has no effort ${effort}; efforts: ${supportedEfforts.join(", ") || "none"}`);
    this.name = "UnsupportedEffortError";
    this.model = model;
    this.effort = effort;
    this.supportedEfforts = [...supportedEfforts];
  }
}

/**
 * Resolves a model's inherent default effort (before user overrides):
 * provider-reported default > static known model default > null.
 * Only values present in `efforts` are accepted (`efforts: []` always yields `null`).
 */
export function resolveInherentDefaultEffort(
  efforts: readonly Effort[],
  providerDefault: Effort | null | undefined,
  knownDefault: Effort | null | undefined,
): { effort: Effort | null; source: InherentEffortSource | null } {
  if (efforts.length === 0) return { effort: null, source: null };
  if (providerDefault != null && efforts.includes(providerDefault)) {
    return { effort: providerDefault, source: "provider_default" };
  }
  if (knownDefault != null && efforts.includes(knownDefault)) {
    return { effort: knownDefault, source: "known_default" };
  }
  return { effort: null, source: null };
}

export interface EffectiveDefaultEffortInput {
  provider: ProviderId;
  model: string;
  resolvedModel?: string | null;
  /** When `false`, the model is not in the catalog so candidate efforts cannot be filtered against `efforts`. Defaults to `true`. */
  modelKnown?: boolean;
  efforts: readonly Effort[];
  defaultEffort: Effort | null | undefined;
  defaultEffortSource?: InherentEffortSource | null;
  /** Optional un-enriched known default fallback when `defaultEffort` is null. */
  knownDefault?: Effort | null;
  overrides?: Readonly<Record<string, Effort>> | null;
}

/**
 * Resolves the effective default reasoning effort when no explicit effort was chosen:
 * model-level override (exact id, then `resolvedModel` alias) > provider-level override >
 * provider native default > known model official default > null (`unspecified`).
 * Automatic candidates unsupported by a known model's `efforts` are skipped in order.
 */
export function resolveEffectiveDefaultEffort(input: EffectiveDefaultEffortInput): {
  effort: Effort | null;
  source: EffectiveDefaultEffortSource;
} {
  const known = input.modelKnown !== false;
  const supports = (effort: Effort): boolean => !known || input.efforts.includes(effort);
  if (known && input.efforts.length === 0) {
    return { effort: null, source: "unspecified" };
  }

  const overrides = input.overrides ?? undefined;
  if (overrides) {
    const exactOverride = overrides[effortOverrideKey(input.provider, input.model)];
    if (exactOverride !== undefined && supports(exactOverride)) {
      return { effort: exactOverride, source: "override_model" };
    }
    if (input.resolvedModel && input.resolvedModel !== input.model) {
      const aliasOverride = overrides[effortOverrideKey(input.provider, input.resolvedModel)];
      if (aliasOverride !== undefined && supports(aliasOverride)) {
        return { effort: aliasOverride, source: "override_model" };
      }
    }
    const providerOverride = overrides[effortOverrideKey(input.provider)];
    if (providerOverride !== undefined && supports(providerOverride)) {
      return { effort: providerOverride, source: "override_provider" };
    }
  }

  if (input.defaultEffort != null && supports(input.defaultEffort)) {
    return { effort: input.defaultEffort, source: input.defaultEffortSource ?? "provider_default" };
  }
  if (input.knownDefault != null && supports(input.knownDefault)) {
    return { effort: input.knownDefault, source: "known_default" };
  }
  return { effort: null, source: "unspecified" };
}

export interface ExecutionEffortInput extends EffectiveDefaultEffortInput {
  explicit: Effort | null | undefined;
  modelKnown: boolean;
}

/**
 * Resolves the execution reasoning effort for a turn or delegation:
 * - Explicit effort (`explicit != null`): validated strictly against `efforts` when `modelKnown` is `true`
 *   (throws `UnsupportedEffortError`, never silently downgrades); passed through when `modelKnown` is `false`.
 * - Automatic effort (`explicit == null`): delegates to `resolveEffectiveDefaultEffort`.
 */
export function resolveExecutionEffort(input: ExecutionEffortInput): {
  effort: Effort | null;
  source: EffortSource;
} {
  if (input.explicit != null) {
    if (input.modelKnown && !input.efforts.includes(input.explicit)) {
      throw new UnsupportedEffortError(input.model, input.explicit, input.efforts);
    }
    return { effort: input.explicit, source: "explicit" };
  }
  return resolveEffectiveDefaultEffort(input);
}
