// Device-local SWR persistence of provider model catalogs over NSH `Storage` (key `"suco.providerCache"`, `schemaVersion: 2`).
// Speeds up initial Home model picker rendering; live snapshots always take precedence and Settings/Quota/Onboarding
// read live `providers()` directly so real status is never obscured.
import { effect, signal, Storage, untracked } from "nsh";
import { deviceCache, orchestration, providers } from "../stores/host.ts";
import {
  classifyProviderCacheLoad,
  EMPTY_PROVIDER_CACHE,
  mergeLiveIntoProviderCache,
  parseProviderCacheStorage,
  PROVIDER_CACHE_STORAGE_KEY,
  type ProviderCacheData,
  serializeProviderCache,
} from "../stores/providerCache.ts";

export const providerCache = signal<ProviderCacheData>(EMPTY_PROVIDER_CACHE);

let lastSerialized = "";
let storageBlocked = false;
let awaitingRebuild = false;

/** Loads cached provider catalogs before mount and keeps them synced with settled live snapshots. */
export async function loadProviderCache(): Promise<void> {
  storageBlocked = false;
  awaitingRebuild = false;
  try {
    const valid = deviceCache.capture();
    const raw = await Storage.getItem(PROVIDER_CACHE_STORAGE_KEY);
    if (!valid()) return;
    const parsed = parseProviderCacheStorage(raw);
    const decision = classifyProviderCacheLoad(parsed);
    storageBlocked = decision.storageBlocked;
    awaitingRebuild = decision.awaitingRebuild;
    if (parsed.status === "unsupported_version") {
      if (parsed.found < parsed.supported) {
        console.warn(
          `[client] rebuilding stale provider cache from schemaVersion ${parsed.found} to ${parsed.supported}`,
        );
      } else {
        console.warn(
          `[client] ignoring provider cache with unsupported schemaVersion ${parsed.found} (expected ${parsed.supported})`,
        );
      }
    } else if (parsed.status === "invalid_format") {
      console.warn(`[client] ignoring invalid provider cache (${parsed.reason})`);
    } else if (parsed.status === "ok") {
      providerCache.set(decision.data);
      lastSerialized = decision.loadedSerialized;
    }
  } catch (error) {
    storageBlocked = true;
    console.warn("[client] provider cache unreadable:", error);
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
    if (storageBlocked) return;
    const isEmpty = next.providers.length === 0 && next.defaultModel === null;
    if (isEmpty) {
      if (awaitingRebuild) return;
      Storage.removeItem(PROVIDER_CACHE_STORAGE_KEY).catch(() => {});
    } else {
      awaitingRebuild = false;
      Storage.setItem(PROVIDER_CACHE_STORAGE_KEY, serialized).catch(() => {});
    }
  });
}

export async function clearProviderCache(): Promise<void> {
  lastSerialized = "";
  providerCache.set(EMPTY_PROVIDER_CACHE);
  if (storageBlocked) return;
  awaitingRebuild = false;
  await Storage.removeItem(PROVIDER_CACHE_STORAGE_KEY);
}

deviceCache.onClear(() => {
  void clearProviderCache().catch((error) => console.warn("clearing provider cache failed", error));
});
