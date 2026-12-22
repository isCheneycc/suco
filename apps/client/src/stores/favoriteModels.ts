// Favorite models: the user's own short list at the top of the model menu,
// the first nine picked with the keys 1–9. Kept per device with the interface state (stores/ui.ts).
import { ProviderId } from "@suco/protocol/client";

export interface FavoriteModel {
  provider: ProviderId;
  model: string;
}

const same = (a: FavoriteModel, b: FavoriteModel) => a.provider === b.provider && a.model === b.model;

/** What was saved, keeping only well-formed entries, once each, in order. */
export function parseFavorites(raw: unknown): FavoriteModel[] {
  if (!Array.isArray(raw)) return [];
  const out: FavoriteModel[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const { provider, model } = entry as Record<string, unknown>;
    const parsed = ProviderId.safeParse(provider);
    if (!parsed.success || typeof model !== "string" || model === "") continue;
    const favorite = { provider: parsed.data, model };
    if (!out.some((f) => same(f, favorite))) out.push(favorite);
  }
  return out;
}

export function isFavorite(list: readonly FavoriteModel[], provider: ProviderId, model: string): boolean {
  return list.some((f) => same(f, { provider, model }));
}

/** Adds it at the end, or removes it. */
export function toggleFavorite(list: readonly FavoriteModel[], provider: ProviderId, model: string): FavoriteModel[] {
  const favorite = { provider, model };
  return isFavorite(list, provider, model) ? list.filter((f) => !same(f, favorite)) : [...list, favorite];
}

/** The favorites the menu can offer now (their provider lists the model), in order; the first nine get a key. */
export function availableFavorites<M extends { id: string }>(
  list: readonly FavoriteModel[],
  catalog: (provider: ProviderId) => readonly M[] | null,
): { favorite: FavoriteModel; model: M; key: number | null }[] {
  const out: { favorite: FavoriteModel; model: M; key: number | null }[] = [];
  for (const favorite of list) {
    const model = catalog(favorite.provider)?.find((m) => m.id === favorite.model);
    if (model) out.push({ favorite, model, key: out.length < 9 ? out.length + 1 : null });
  }
  return out;
}
