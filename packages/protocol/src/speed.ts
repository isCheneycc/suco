import { z } from "zod";
import { PROVIDER_ID_PATTERN, type ModelSelection, type ProviderId, type SpeedTier } from "./providers.ts";

/** A stored null is an explicit choice of standard, including over a legacy default model. */
export const SpeedPreferences = z.record(
  z.string().refine((key) => {
    const slash = key.indexOf("/");
    return (
      slash > 0 &&
      slash <= 64 &&
      PROVIDER_ID_PATTERN.test(key.slice(0, slash)) &&
      key.length > slash + 1 &&
      key.length <= slash + 201
    );
  }),
  z.string().min(1).max(64).nullable(),
);
export type SpeedPreferences = z.infer<typeof SpeedPreferences>;
export const speedKey = (provider: ProviderId, model: string) => `${provider}/${model}`;

export type SpeedIntent = { kind: "inherit" } | { kind: "standard" } | { kind: "tier"; id: string };
export function speedIntent(speed: string | undefined): SpeedIntent {
  if (speed === undefined) return { kind: "inherit" };
  return speed === "standard" ? { kind: "standard" } : { kind: "tier", id: speed };
}

/** Exact provider ids take precedence over aliases. Stored ids are never remapped. */
export function requestedTier(tiers: readonly SpeedTier[], id: string) {
  return tiers.find((t) => t.id === id) ?? tiers.find((t) => t.aliases?.includes(id));
}

export function preferredSpeed(
  settings: { speedPreferences: SpeedPreferences; defaultModel: ModelSelection | null },
  provider: ProviderId,
  model: string,
) {
  const key = speedKey(provider, model);
  if (Object.hasOwn(settings.speedPreferences, key)) return settings.speedPreferences[key] ?? null;
  const legacy = settings.defaultModel;
  return legacy?.provider === provider && legacy.model === model ? legacy.speed : null;
}

/** Keep the preference intact when the account temporarily loses access. */
export function availablePreference(tiers: readonly SpeedTier[], preferred: string | null) {
  const result = resolveSpeed(tiers, { kind: "inherit" }, preferred);
  return result.ok ? result.speed : null;
}

type ResolvedSpeed =
  | { ok: true; speed: string | null; tier?: SpeedTier }
  | { ok: false; id: string; reason: "unsupported" | "unavailable"; detail?: string };

/** No catalog I/O or side effects. Callers surface an explicit failure, and may use standard
 * temporarily for an unavailable saved preference without overwriting the preference. */
export function resolveSpeed(
  tiers: readonly SpeedTier[],
  intent: SpeedIntent,
  inherited: string | null,
): ResolvedSpeed {
  if (intent.kind === "standard") return { ok: true, speed: null };
  const id = intent.kind === "inherit" ? inherited : intent.id;
  if (id === null) return { ok: true, speed: null };
  const tier = intent.kind === "tier" ? requestedTier(tiers, id) : tiers.find((t) => t.id === id);
  if (!tier) return { ok: false, id, reason: "unsupported" };
  if (tier.available === false)
    return { ok: false, id, reason: "unavailable", ...(tier.disabledReason ? { detail: tier.disabledReason } : {}) };
  return { ok: true, speed: tier.id, tier };
}
