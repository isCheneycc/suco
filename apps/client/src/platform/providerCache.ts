// Device-local SWR persistence of provider model catalogs over NSH `Storage` (key `"suco.providerCache.v1"`).
// Speeds up initial Home model picker rendering; live snapshots always take precedence and Settings/Quota/Onboarding
// read live `providers()` directly so real status is never obscured.
import { effect, signal, Storage, untracked } from "nsh";
import { deviceCache, orchestration, providers } from "../stores/host.ts";
import {
  EMPTY_PROVIDER_CACHE,
  mergeLiveIntoProviderCache,
  parseProviderCache,
  PROVIDER_CACHE_STORAGE_KEY,
  type ProviderCacheData,
  serializeProviderCache,
} from "../stores/providerCache.ts";

export const providerCache = signal<ProviderCacheData>(EMPTY_PROVIDER_CACHE);

let lastSerialized = "";

/** Loads cached provider catalogs before mount and keeps them synced with settled live snapshots. */
export async function loadProviderCache(): Promise<void> {
  try {
    const valid = deviceCache.capture();
    const raw = await Storage.getItem(PROVIDER_CACHE_STORAGE_KEY);
    if (raw && valid()) {
      const parsed = parseProviderCache(raw);
      providerCache.set(parsed);
      lastSerialized = serializeProviderCache(parsed);
    }
  } catch {
    // Unreadable cache: fall back to live discovery.
  }

  effect(() => {
    const live = providers();
    if (!live) return;
    const disabled = orchestration().settings.disabledProviders;
    const next = mergeLiveIntoProviderCache(untracked(providerCache), live, disabled);
    const serialized = serializeProviderCache(next);
    if (serialized === lastSerialized) return;
    lastSerialized = serialized;
    providerCache.set(next);
    if (next.providers.length === 0 && next.defaultModel === null) {
      Storage.removeItem(PROVIDER_CACHE_STORAGE_KEY).catch(() => {});
    } else {
      Storage.setItem(PROVIDER_CACHE_STORAGE_KEY, serialized).catch(() => {});
    }
  });
}

export async function clearProviderCache(): Promise<void> {
  lastSerialized = "";
  providerCache.set(EMPTY_PROVIDER_CACHE);
  await Storage.removeItem(PROVIDER_CACHE_STORAGE_KEY);
}

deviceCache.onClear(() => {
  void clearProviderCache().catch((error) => console.warn("clearing provider cache failed", error));
});
