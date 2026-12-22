import { ProviderId } from "@suco/protocol/client";

// The leading underscore keeps this value outside the protocol's provider ID namespace.
export const FAVORITES_TAB = "__favorites__";
export type ModelPickerTab = typeof FAVORITES_TAB | ProviderId;

export function parseModelPickerTab(value: unknown): ModelPickerTab | null {
  if (value === FAVORITES_TAB) return FAVORITES_TAB;
  return ProviderId.safeParse(value).data ?? null;
}

/** A visible tab remains browsable while its models load. Only a fallback needs to prefer ready models. */
export function resolveModelPickerTab<T extends { provider: ProviderId }>(
  remembered: ModelPickerTab | null,
  providers: readonly T[],
  current: ProviderId,
  available: (snapshot: T) => boolean,
): ModelPickerTab | null {
  if (remembered === FAVORITES_TAB || providers.some((p) => p.provider === remembered)) return remembered;
  if (providers.some((p) => p.provider === current && available(p))) return current;
  return providers.find(available)?.provider ?? providers[0]?.provider ?? null;
}
