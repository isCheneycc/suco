// Hidden models: per-(provider, model) visibility preferences for model pickers and `@`/`/model` candidate lists.
// Default is all models shown (empty list). Hiding a model only affects selection lists — existing sessions,
// capabilities, effort overrides, and CLIs remain intact. Kept per device with `suco.ui` (stores/ui.ts).
import { ProviderId, type ProviderSnapshot } from "@suco/protocol/client";
import { isProviderReadyForWork } from "./providerMeta.ts";

export interface HiddenModel {
  provider: ProviderId;
  model: string;
}

const same = (a: HiddenModel, b: HiddenModel) => a.provider === b.provider && a.model === b.model;

/** Parses persisted hidden-model preferences, keeping only well-formed unique entries in order. */
export function parseHiddenModels(raw: unknown): HiddenModel[] {
  if (!Array.isArray(raw)) return [];
  const out: HiddenModel[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const { provider, model } = entry as Record<string, unknown>;
    const parsed = ProviderId.safeParse(provider);
    if (!parsed.success || typeof model !== "string" || model === "") continue;
    const item = { provider: parsed.data, model };
    if (!out.some((existing) => same(existing, item))) out.push(item);
  }
  return out;
}

export function isModelHidden(list: readonly HiddenModel[], provider: ProviderId, model: string): boolean {
  return list.some((entry) => entry.provider === provider && entry.model === model);
}

/** Immutable update: adds or removes `(provider, model)` from the hidden list. Returns `list` unchanged on no-op. */
export function setModelHidden(
  list: readonly HiddenModel[],
  provider: ProviderId,
  model: string,
  hidden: boolean,
): HiddenModel[] {
  const currentlyHidden = isModelHidden(list, provider, model);
  if (currentlyHidden === hidden) return list as HiddenModel[];
  if (hidden) return [...list, { provider, model }];
  return list.filter((entry) => !(entry.provider === provider && entry.model === model));
}

/** Filters `models` of `provider` down to those not marked hidden in `hidden`. */
export function visibleModelsForProvider<M extends { id: string }>(
  models: readonly M[] | null | undefined,
  provider: ProviderId,
  hidden: readonly HiddenModel[],
): M[] {
  if (!models || models.length === 0) return [];
  if (hidden.length === 0) return [...models];
  const hiddenIds = new Set<string>();
  for (const entry of hidden) {
    if (entry.provider === provider) hiddenIds.add(entry.model);
  }
  if (hiddenIds.size === 0) return [...models];
  return models.filter((model) => !hiddenIds.has(model.id));
}

/** Number of models in `models` currently shown in pickers for `provider`. */
export function countVisibleModels(
  models: readonly { id: string }[] | null | undefined,
  provider: ProviderId,
  hidden: readonly HiddenModel[],
): number {
  return visibleModelsForProvider(models, provider, hidden).length;
}

/**
 * True when the conversation's active model should be echoed as a fallback row in `provider`'s picker list:
 * only when it belongs to `provider`, is genuinely absent from the provider's full `catalogModels`
 * (retired/unlisted), and was NOT explicitly hidden by the user.
 */
export function shouldShowUnlistedCurrentModel(args: {
  selection: { provider: ProviderId; model: string };
  provider: ProviderId;
  catalogModels: readonly { id: string }[] | null | undefined;
  hidden: readonly HiddenModel[];
}): boolean {
  const { selection, provider, catalogModels, hidden } = args;
  if (selection.provider !== provider) return false;
  if (isModelHidden(hidden, provider, selection.model)) return false;
  return !(catalogModels ?? []).some((m) => m.id === selection.model);
}

/** True when at least one ready snapshot has models in its catalog, yet every one of them is hidden. */
export function areAllCatalogModelsHidden(
  snapshots: readonly Pick<ProviderSnapshot, "provider" | "status" | "pendingSwitch" | "models" | "discoveryError">[],
  hidden: readonly HiddenModel[],
): boolean {
  let hasCatalogModel = false;
  for (const snapshot of snapshots) {
    if (!isProviderReadyForWork(snapshot) || snapshot.discoveryError !== null || !snapshot.models?.length) continue;
    hasCatalogModel = true;
    if (visibleModelsForProvider(snapshot.models, snapshot.provider, hidden).length > 0) return false;
  }
  return hasCatalogModel;
}
