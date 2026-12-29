// Stale-while-revalidate (SWR) cache of ready provider model catalogs and last resolved default model.
// Pure (no NSH imports) so node:test covers corruption recovery, live override, disabled filtering,
// and immediate withdrawal when live detection reports any failure or sign-out.
import {
  ModelInfo,
  ModelSelection,
  ProviderCapabilities,
  ProviderId,
  type ProviderSnapshot,
} from "@suco/protocol/client";
import { z } from "zod";
import {
  CLIENT_STORAGE,
  parseStorageEnvelope,
  serializeVersionedPayload,
  type StorageInvalidReason,
} from "./clientStorage.ts";
import { type HiddenModel, visibleModelsForProvider } from "./hiddenModels.ts";
import { isProviderDisabled, isProviderReadyForWork, isProviderRebindPending } from "./providerMeta.ts";

export const PROVIDER_CACHE_STORAGE_KEY = CLIENT_STORAGE.providerCache.key;

export const CachedProvider = z.object({
  provider: ProviderId,
  displayName: z.string(),
  capabilities: ProviderCapabilities,
  models: z.array(ModelInfo).min(1),
});
export type CachedProvider = z.infer<typeof CachedProvider>;

export const ProviderCacheData = z.object({
  schemaVersion: z.literal(CLIENT_STORAGE.providerCache.version),
  providers: z.array(CachedProvider),
  defaultModel: ModelSelection.nullable(),
});
export type ProviderCacheData = z.infer<typeof ProviderCacheData>;

export const EMPTY_PROVIDER_CACHE: ProviderCacheData = {
  schemaVersion: CLIENT_STORAGE.providerCache.version,
  providers: [],
  defaultModel: null,
};

export type ProviderCacheStorageResult =
  | { status: "missing"; data: ProviderCacheData }
  | { status: "ok"; data: ProviderCacheData }
  | { status: "invalid_format"; reason: StorageInvalidReason | "invalid_providers"; data: ProviderCacheData }
  | { status: "unsupported_version"; found: number; supported: number; data: ProviderCacheData };

/** Parses persisted provider cache JSON while preserving envelope status for overwrite protection. */
export function parseProviderCacheStorage(raw: string | null): ProviderCacheStorageResult {
  const envelope = parseStorageEnvelope(raw, CLIENT_STORAGE.providerCache.version);
  if (envelope.status === "missing") return { status: "missing", data: EMPTY_PROVIDER_CACHE };
  if (envelope.status === "unsupported_version") return { ...envelope, data: EMPTY_PROVIDER_CACHE };
  if (envelope.status === "invalid_format") {
    return { status: "invalid_format", reason: envelope.reason, data: EMPTY_PROVIDER_CACHE };
  }
  const obj = envelope.payload;
  if (!Array.isArray(obj.providers)) {
    return { status: "invalid_format", reason: "invalid_providers", data: EMPTY_PROVIDER_CACHE };
  }

  const providers: CachedProvider[] = [];
  const seen = new Set<string>();
  for (const item of obj.providers) {
    const res = CachedProvider.safeParse(item);
    if (!res.success || seen.has(res.data.provider)) continue;
    seen.add(res.data.provider);
    providers.push(res.data);
  }

  let defaultModel: ModelSelection | null = null;
  if (obj.defaultModel !== null && obj.defaultModel !== undefined) {
    const res = ModelSelection.safeParse(obj.defaultModel);
    if (res.success) defaultModel = res.data;
  }

  return {
    status: "ok",
    data: { schemaVersion: CLIENT_STORAGE.providerCache.version, providers, defaultModel },
  };
}

export interface ProviderCacheLoadDecision {
  data: ProviderCacheData;
  storageBlocked: boolean;
  awaitingRebuild: boolean;
  loadedSerialized: string;
}

/**
 * Classifies a parsed provider cache envelope on startup:
 * - Older schema (`found < supported`): drop stale entries and rebuild to the current schema once live snapshots arrive (`storageBlocked = false`).
 * - Newer schema (`found > supported`): block writes to avoid clobbering future client data (`storageBlocked = true`).
 * - Invalid format: drop entries and wait for live rebuild (`storageBlocked = false`, `awaitingRebuild = true`).
 */
export function classifyProviderCacheLoad(parsed: ProviderCacheStorageResult): ProviderCacheLoadDecision {
  if (parsed.status === "ok") {
    return {
      data: parsed.data,
      storageBlocked: false,
      awaitingRebuild: false,
      loadedSerialized: serializeProviderCache(parsed.data),
    };
  }
  if (parsed.status === "unsupported_version") {
    if (parsed.found < parsed.supported) {
      return {
        data: EMPTY_PROVIDER_CACHE,
        storageBlocked: false,
        awaitingRebuild: true,
        loadedSerialized: "",
      };
    }
    return {
      data: EMPTY_PROVIDER_CACHE,
      storageBlocked: true,
      awaitingRebuild: false,
      loadedSerialized: "",
    };
  }
  if (parsed.status === "invalid_format") {
    return {
      data: EMPTY_PROVIDER_CACHE,
      storageBlocked: false,
      awaitingRebuild: true,
      loadedSerialized: "",
    };
  }
  return {
    data: EMPTY_PROVIDER_CACHE,
    storageBlocked: false,
    awaitingRebuild: false,
    loadedSerialized: "",
  };
}

export function serializeProviderCache(data: ProviderCacheData): string {
  return serializeVersionedPayload(CLIENT_STORAGE.providerCache.version, {
    providers: data.providers,
    defaultModel: data.defaultModel,
  });
}

/**
 * Picks the automatic default model from ready enabled providers: prefers a visible (non-hidden) model
 * (`isDefault` first, else first visible), falling back to the full catalog when every ready model is hidden
 * so pickers remain mounted and recoverable.
 */
export function selectAutoDefaultModel(
  snapshots: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
  hiddenModels?: readonly HiddenModel[] | null,
): ModelSelection | null {
  if (!snapshots) return null;
  const hidden = hiddenModels ?? [];
  if (hidden.length > 0) {
    for (const snapshot of snapshots) {
      if (isProviderDisabled(snapshot.provider, disabledProviders)) continue;
      if (!isProviderReadyForWork(snapshot) || !snapshot.models?.length) continue;
      const visible = visibleModelsForProvider(snapshot.models, snapshot.provider, hidden);
      if (visible.length === 0) continue;
      const model = visible.find((m) => m.isDefault) ?? visible[0]!;
      return { provider: snapshot.provider, model: model.id, effort: null, speed: null, ultracode: false };
    }
  }
  for (const snapshot of snapshots) {
    if (isProviderDisabled(snapshot.provider, disabledProviders)) continue;
    if (!isProviderReadyForWork(snapshot) || !snapshot.models?.length) continue;
    const model = snapshot.models.find((m) => m.isDefault) ?? snapshot.models[0]!;
    return { provider: snapshot.provider, model: model.id, effort: null, speed: null, ultracode: false };
  }
  return null;
}

/**
 * Merges live Host snapshots into the persisted SWR cache:
 * - Ready providers with models update/populate their cached catalog.
 * - Providers that report uninstalled/signed-out/outdated/error/discoveryError are evicted immediately.
 * - Providers absent from the live registry (e.g. removed providers) are dropped.
 * - Providers still `checking` or discovering keep their previous cached entry until settled.
 */
export function mergeLiveIntoProviderCache(
  prev: ProviderCacheData,
  live: readonly ProviderSnapshot[],
  disabledProviders?: readonly ProviderId[] | null,
): ProviderCacheData {
  const prevById = new Map(prev.providers.map((p) => [p.provider, p]));
  const nextProviders: CachedProvider[] = [];

  for (const s of live) {
    if (isProviderDisabled(s.provider, disabledProviders)) {
      const kept = prevById.get(s.provider);
      if (kept) nextProviders.push(kept);
      continue;
    }
    if (isProviderReadyForWork(s) && s.models !== null && s.models.length > 0 && s.discoveryError === null) {
      nextProviders.push({
        provider: s.provider,
        displayName: s.displayName,
        capabilities: s.capabilities,
        models: s.models,
      });
      continue;
    }
    if (isProviderRebindPending(s)) continue;
    const pending =
      s.status.state === "checking" || (s.status.state === "ready" && s.models === null && s.discoveryError === null);
    if (pending) {
      const kept = prevById.get(s.provider);
      if (kept) nextProviders.push(kept);
    }
    // Any settled failure (`not_installed`, `not_logged_in`, `version_too_old`, `error`, `discoveryError`, empty models)
    // omits the provider so stale catalogs are evicted immediately.
  }

  const liveDefault = selectAutoDefaultModel(live, disabledProviders);
  let nextDefault: ModelSelection | null = liveDefault;
  if (!nextDefault) {
    // Keep previous default while its provider is still cached and not disabled; else pick first enabled cached default.
    const cachedEnabled = nextProviders.filter((p) => !isProviderDisabled(p.provider, disabledProviders));
    if (
      prev.defaultModel &&
      cachedEnabled.some(
        (p) => p.provider === prev.defaultModel!.provider && p.models.some((m) => m.id === prev.defaultModel!.model),
      )
    ) {
      nextDefault = prev.defaultModel;
    } else if (cachedEnabled.length > 0) {
      const first = cachedEnabled[0]!;
      const model = first.models.find((m) => m.isDefault) ?? first.models[0]!;
      nextDefault = { provider: first.provider, model: model.id, effort: null, speed: null, ultracode: false };
    }
  }

  return { schemaVersion: CLIENT_STORAGE.providerCache.version, providers: nextProviders, defaultModel: nextDefault };
}

function cachedToSnapshot(cached: CachedProvider): ProviderSnapshot {
  return {
    provider: cached.provider,
    displayName: cached.displayName,
    setup: null,
    status: {
      state: "ready",
      version: "",
      executable: "",
      account: { label: null, plan: null, billing: "unknown" },
    },
    models: cached.models,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: cached.capabilities,
    updatedAt: 0,
  };
}

/**
 * Returns enabled provider snapshots for model pickers and `@` mentions, using cached catalogs ONLY while
 * live snapshots are not yet connected (`live === null`) or a provider is still `checking` / discovering.
 * Any live failure, sign-out, discovery error, or disabled setting takes precedence immediately.
 */
export function effectiveModelProviders(
  live: readonly ProviderSnapshot[] | null,
  cache: ProviderCacheData,
  disabledProviders?: readonly ProviderId[] | null,
): ProviderSnapshot[] {
  const cachedById = new Map(cache.providers.map((p) => [p.provider, p]));
  if (live === null) {
    return cache.providers.filter((p) => !isProviderDisabled(p.provider, disabledProviders)).map(cachedToSnapshot);
  }
  const result: ProviderSnapshot[] = [];
  for (const s of live) {
    if (isProviderDisabled(s.provider, disabledProviders)) continue;
    if (isProviderRebindPending(s)) {
      result.push(s);
      continue;
    }
    const pending =
      s.status.state === "checking" || (s.status.state === "ready" && s.models === null && s.discoveryError === null);
    if (pending) {
      const cached = cachedById.get(s.provider);
      if (cached && cached.models.length > 0) {
        result.push({
          ...s,
          displayName: s.displayName || cached.displayName,
          status:
            s.status.state === "ready"
              ? s.status
              : {
                  state: "ready",
                  version: "",
                  executable: "",
                  account: { label: null, plan: null, billing: "unknown" },
                },
          models: cached.models,
        });
        continue;
      }
    }
    result.push(s);
  }
  return result;
}

export function isProviderRejectedByLive(
  provider: ProviderId,
  live: readonly ProviderSnapshot[] | null,
  disabledProviders?: readonly ProviderId[] | null,
): boolean {
  if (isProviderDisabled(provider, disabledProviders)) return true;
  if (live === null) return false;
  const snapshot = live.find((p) => p.provider === provider);
  if (!snapshot) return true;
  if (isProviderRebindPending(snapshot)) return true;
  if (snapshot.status.state === "checking") return false;
  if (snapshot.status.state !== "ready") return true;
  if (snapshot.discoveryError !== null) return true;
  if (snapshot.models !== null && snapshot.models.length === 0) return true;
  return false;
}

/**
 * Resolves the Home composer's initial model immediately at launch (SWR) without waiting for Host detection,
 * while immediately withdrawing any cached choice if live snapshots reject or disable that provider.
 */
export function resolveHomeDefaultModel(args: {
  settingsDefault: ModelSelection | null;
  live: readonly ProviderSnapshot[] | null;
  cache: ProviderCacheData;
  disabledProviders?: readonly ProviderId[] | null;
  hiddenModels?: readonly HiddenModel[] | null;
}): ModelSelection | null {
  const { settingsDefault, live, cache, disabledProviders, hiddenModels } = args;
  if (settingsDefault && !isProviderRejectedByLive(settingsDefault.provider, live, disabledProviders)) {
    return settingsDefault;
  }
  const effective = effectiveModelProviders(live, cache, disabledProviders);
  const fromEffective = selectAutoDefaultModel(effective, disabledProviders, hiddenModels);
  if (fromEffective) return fromEffective;
  if (cache.defaultModel && !isProviderRejectedByLive(cache.defaultModel.provider, live, disabledProviders)) {
    return cache.defaultModel;
  }
  return null;
}

/**
 * Resolves the Home composer's active selection: honors a user's manual `homeChoice` only while its provider
 * is not disabled or rejected by live snapshots; otherwise falls back to `resolveHomeDefaultModel` (R2-2).
 */
export function resolveHomeModel(args: {
  homeChoice: ModelSelection | null;
  settingsDefault: ModelSelection | null;
  live: readonly ProviderSnapshot[] | null;
  cache: ProviderCacheData;
  disabledProviders?: readonly ProviderId[] | null;
  hiddenModels?: readonly HiddenModel[] | null;
}): ModelSelection | null {
  const { homeChoice, settingsDefault, live, cache, disabledProviders, hiddenModels } = args;
  if (homeChoice && !isProviderRejectedByLive(homeChoice.provider, live, disabledProviders)) {
    return homeChoice;
  }
  return resolveHomeDefaultModel({ settingsDefault, live, cache, disabledProviders, hiddenModels });
}
