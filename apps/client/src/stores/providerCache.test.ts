import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ModelInfo, ProviderSnapshot } from "@suco/protocol";
import {
  classifyProviderCacheLoad,
  effectiveModelProviders,
  EMPTY_PROVIDER_CACHE,
  isProviderRejectedByLive,
  mergeLiveIntoProviderCache,
  parseProviderCacheStorage,
  PROVIDER_CACHE_STORAGE_KEY,
  resolveHomeDefaultModel,
  resolveHomeModel,
  selectAutoDefaultModel,
  serializeProviderCache,
} from "./providerCache.ts";

const CAPS: ProviderSnapshot["capabilities"] = {
  steer: true,
  permissionModes: ["plan", "ask", "auto", "review", "full"],
  contextBreakdown: false,
  promptSuggestions: false,
  ultracode: false,
  directGoalClear: true,
  accent: "foreground",
  mcpStatus: true,
};

const GROK_CAPS: ProviderSnapshot["capabilities"] = {
  steer: false,
  permissionModes: ["full"],
  contextBreakdown: false,
  promptSuggestions: false,
  ultracode: false,
  directGoalClear: false,
  accent: "foreground",
  mcpStatus: false,
};

const CODEX_MODELS: ModelInfo[] = [
  {
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    efforts: ["medium", "high"],
    defaultEffort: "high",
    speeds: [],
    isDefault: true,
  },
  {
    id: "gpt-6.2-astra",
    label: "GPT-6.2 Astra",
    efforts: ["high"],
    defaultEffort: "high",
    speeds: [],
    isDefault: false,
  },
];

const AG_MODELS: ModelInfo[] = [
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    efforts: ["high"],
    defaultEffort: "high",
    speeds: [],
    isDefault: true,
  },
];

function snapshot(
  provider: string,
  displayName: string,
  status: ProviderSnapshot["status"],
  models: ModelInfo[] | null,
  discoveryError: string | null = null,
): ProviderSnapshot {
  return {
    provider,
    displayName,
    setup: null,
    status,
    models,
    commands: null,
    plugins: null,
    discoveryError,
    quota: null,
    capabilities: CAPS,
    updatedAt: 1,
  };
}

const READY_STATUS: ProviderSnapshot["status"] = {
  state: "ready",
  version: "0.175.0",
  executable: "/usr/local/bin/codex",
  account: { label: null, plan: null, billing: "subscription" },
};

describe("providerCache SWR store", () => {
  test("round-trips valid cache and tolerates corrupted or partially invalid JSON", () => {
    assert.equal(PROVIDER_CACHE_STORAGE_KEY, "suco.providerCache");
    assert.deepEqual(parseProviderCacheStorage(null).data, EMPTY_PROVIDER_CACHE);
    assert.deepEqual(parseProviderCacheStorage("{bad").data, EMPTY_PROVIDER_CACHE);
    assert.deepEqual(
      parseProviderCacheStorage(JSON.stringify({ schemaVersion: 4, providers: [] })).data,
      EMPTY_PROVIDER_CACHE,
    );

    const live = [
      snapshot("codex", "Codex", READY_STATUS, CODEX_MODELS),
      snapshot("antigravity", "Antigravity", READY_STATUS, AG_MODELS),
      {
        ...snapshot("grok", "Grok Build", READY_STATUS, [
          {
            id: "grok-4",
            label: "Grok 4",
            efforts: ["low", "high"],
            defaultEffort: "high",
            speeds: [],
            isDefault: true,
          },
        ]),
        capabilities: GROK_CAPS,
      },
    ];
    const merged = mergeLiveIntoProviderCache(EMPTY_PROVIDER_CACHE, live, []);
    const raw = serializeProviderCache(merged);
    const decoded = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(decoded.schemaVersion, 3);
    assert.equal("version" in decoded, false);
    const parsed = parseProviderCacheStorage(raw).data;
    assert.deepEqual(parsed, merged);
    assert.equal(parsed.defaultModel?.provider, "codex");
    assert.equal(parsed.defaultModel?.model, "gpt-6.2-sol");
    assert.deepEqual(parsed.providers.find((p) => p.provider === "grok")?.capabilities.permissionModes, ["full"]);

    // Partial corruption: invalid entry skipped, valid entry preserved.
    const corrupted = JSON.stringify({
      schemaVersion: 3,
      providers: [
        { provider: "codex", displayName: "Codex", capabilities: CAPS, models: CODEX_MODELS },
        { provider: "broken", displayName: 123, models: [] },
      ],
      defaultModel: { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false },
    });
    const recovered = parseProviderCacheStorage(corrupted).data;
    assert.deepEqual(
      recovered.providers.map((p) => p.provider),
      ["codex"],
    );
    assert.equal(recovered.defaultModel?.model, "gpt-6.2-sol");
  });

  test("S-01: parseProviderCacheStorage reports missing, ok, invalid_format (incl. legacy version:1), and unsupported_version", () => {
    assert.equal(parseProviderCacheStorage(null).status, "missing");

    const legacy = parseProviderCacheStorage(JSON.stringify({ version: 1, providers: [], defaultModel: null }));
    assert.equal(legacy.status, "invalid_format");
    assert.deepEqual(legacy.data, EMPTY_PROVIDER_CACHE);

    const badJson = parseProviderCacheStorage("{bad");
    assert.equal(badJson.status, "invalid_format");

    const badProviders = parseProviderCacheStorage(JSON.stringify({ schemaVersion: 3, providers: "none" }));
    assert.equal(badProviders.status, "invalid_format");

    const olderV1 = parseProviderCacheStorage(JSON.stringify({ schemaVersion: 1, providers: [], defaultModel: null }));
    assert.deepEqual(olderV1, {
      status: "unsupported_version",
      found: 1,
      supported: 3,
      data: EMPTY_PROVIDER_CACHE,
    });

    const olderV2 = parseProviderCacheStorage(JSON.stringify({ schemaVersion: 2, providers: [], defaultModel: null }));
    assert.deepEqual(olderV2, {
      status: "unsupported_version",
      found: 2,
      supported: 3,
      data: EMPTY_PROVIDER_CACHE,
    });

    const newer = parseProviderCacheStorage(JSON.stringify({ schemaVersion: 4, providers: [], defaultModel: null }));
    assert.deepEqual(newer, {
      status: "unsupported_version",
      found: 4,
      supported: 3,
      data: EMPTY_PROVIDER_CACHE,
    });
  });

  test("classifyProviderCacheLoad rebuilds stale v1/v2 caches without blocking writes, and blocks writes on newer v4 cache", () => {
    const staleV1 = classifyProviderCacheLoad(
      parseProviderCacheStorage(
        JSON.stringify({
          schemaVersion: 1,
          providers: [{ provider: "antigravity", displayName: "Antigravity", capabilities: CAPS, models: AG_MODELS }],
          defaultModel: null,
        }),
      ),
    );
    assert.deepEqual(staleV1, {
      data: EMPTY_PROVIDER_CACHE,
      storageBlocked: false,
      awaitingRebuild: true,
      loadedSerialized: "",
    });

    const staleV2LegacyPlanMode = classifyProviderCacheLoad(
      parseProviderCacheStorage(
        JSON.stringify({
          schemaVersion: 2,
          providers: [
            {
              provider: "codex",
              displayName: "Codex",
              capabilities: {
                steer: true,
                planMode: true,
                contextBreakdown: false,
                promptSuggestions: false,
                ultracode: false,
              },
              models: CODEX_MODELS,
            },
          ],
          defaultModel: null,
        }),
      ),
    );
    assert.deepEqual(staleV2LegacyPlanMode, {
      data: EMPTY_PROVIDER_CACHE,
      storageBlocked: false,
      awaitingRebuild: true,
      loadedSerialized: "",
    });

    const futureV4 = classifyProviderCacheLoad(
      parseProviderCacheStorage(JSON.stringify({ schemaVersion: 4, providers: [], defaultModel: null })),
    );
    assert.deepEqual(futureV4, {
      data: EMPTY_PROVIDER_CACHE,
      storageBlocked: true,
      awaitingRebuild: false,
      loadedSerialized: "",
    });

    const invalid = classifyProviderCacheLoad(parseProviderCacheStorage("{bad"));
    assert.deepEqual(invalid, {
      data: EMPTY_PROVIDER_CACHE,
      storageBlocked: false,
      awaitingRebuild: true,
      loadedSerialized: "",
    });

    const missing = classifyProviderCacheLoad(parseProviderCacheStorage(null));
    assert.deepEqual(missing, {
      data: EMPTY_PROVIDER_CACHE,
      storageBlocked: false,
      awaitingRebuild: false,
      loadedSerialized: "",
    });
  });

  test("resolveHomeDefaultModel preserves explicit effort on settings.defaultModel", () => {
    const settingsDefault = {
      provider: "antigravity",
      model: "gemini-4-neon",
      effort: "high" as const,
      speed: null,
      ultracode: false,
    };
    const checking = [snapshot("antigravity", "Antigravity", { state: "checking" }, null)];
    assert.deepEqual(
      resolveHomeDefaultModel({
        settingsDefault,
        live: checking,
        cache: EMPTY_PROVIDER_CACHE,
        disabledProviders: [],
      }),
      settingsDefault,
    );
  });

  test("serves cached models while connecting or checking, and immediately withdraws on live failure or disable", () => {
    const cache = mergeLiveIntoProviderCache(
      EMPTY_PROVIDER_CACHE,
      [
        snapshot("codex", "Codex", READY_STATUS, CODEX_MODELS),
        snapshot("antigravity", "Antigravity", READY_STATUS, AG_MODELS),
      ],
      [],
    );

    // 1. Before WS connects (`live === null`): both providers and default model appear immediately.
    const beforeConnect = effectiveModelProviders(null, cache, []);
    assert.deepEqual(
      beforeConnect.map((p) => p.provider),
      ["codex", "antigravity"],
    );
    assert.equal(beforeConnect[0]!.models?.length, 2);
    assert.equal(
      resolveHomeDefaultModel({ settingsDefault: null, live: null, cache, disabledProviders: [] })?.model,
      "gpt-6.2-sol",
    );

    // 2. While Host is checking both: cached catalogs remain usable, disabled provider is hidden.
    const checking = [
      snapshot("codex", "Codex", { state: "checking" }, null),
      snapshot("antigravity", "Antigravity", { state: "checking" }, null),
    ];
    const whileChecking = effectiveModelProviders(checking, cache, ["codex"]);
    assert.deepEqual(
      whileChecking.map((p) => p.provider),
      ["antigravity"],
    );
    assert.equal(
      resolveHomeDefaultModel({ settingsDefault: null, live: checking, cache, disabledProviders: ["codex"] })?.provider,
      "antigravity",
    );

    // 3. When live reports codex logged out: cache for codex is immediately withdrawn and default falls back to antigravity.
    const liveFailed = [
      snapshot("codex", "Codex", { state: "not_logged_in", version: "0.175.0", message: "未登录" }, null),
      snapshot("antigravity", "Antigravity", { state: "checking" }, null),
    ];
    const afterFailure = effectiveModelProviders(liveFailed, cache, []);
    assert.equal(afterFailure.find((p) => p.provider === "codex")?.status.state, "not_logged_in");
    assert.equal(afterFailure.find((p) => p.provider === "codex")?.models, null);
    assert.equal(
      resolveHomeDefaultModel({ settingsDefault: null, live: liveFailed, cache, disabledProviders: [] })?.provider,
      "antigravity",
    );

    // 4. Merging live failure evicts codex from persisted cache too.
    const prunedCache = mergeLiveIntoProviderCache(cache, liveFailed, []);
    assert.deepEqual(
      prunedCache.providers.map((p) => p.provider),
      ["antigravity"],
    );
    assert.equal(prunedCache.defaultModel?.provider, "antigravity");
  });

  test("honors settings.defaultModel immediately while checking, but falls back when rejected by live", () => {
    const settingsDefault = {
      provider: "antigravity",
      model: "gemini-4-neon",
      effort: null,
      speed: null,
      ultracode: false,
    };
    const checking = [
      snapshot("codex", "Codex", { state: "checking" }, null),
      snapshot("antigravity", "Antigravity", { state: "checking" }, null),
    ];
    // Even with an empty cache on cold start, settings.defaultModel appears immediately while checking.
    assert.deepEqual(
      resolveHomeDefaultModel({ settingsDefault, live: checking, cache: EMPTY_PROVIDER_CACHE, disabledProviders: [] }),
      settingsDefault,
    );
    // Once live reports antigravity not installed, falls back to ready codex.
    const live = [
      snapshot("codex", "Codex", READY_STATUS, CODEX_MODELS),
      snapshot("antigravity", "Antigravity", { state: "not_installed", message: "not installed" }, null),
    ];
    assert.equal(
      resolveHomeDefaultModel({ settingsDefault, live, cache: EMPTY_PROVIDER_CACHE, disabledProviders: [] })?.provider,
      "codex",
    );
  });

  test("withdraws a manually selected homeModel immediately if its provider fails live detection or is disabled (R2-2)", () => {
    const cache = mergeLiveIntoProviderCache(
      EMPTY_PROVIDER_CACHE,
      [
        snapshot("codex", "Codex", READY_STATUS, CODEX_MODELS),
        snapshot("antigravity", "Antigravity", READY_STATUS, AG_MODELS),
      ],
      [],
    );
    const chosen = { provider: "codex", model: "gpt-6.2-astra", effort: null, speed: null, ultracode: false };
    const checking = [
      snapshot("codex", "Codex", { state: "checking" }, null),
      snapshot("antigravity", "Antigravity", READY_STATUS, AG_MODELS),
    ];
    // While codex is checking, manual choice stands.
    assert.deepEqual(
      resolveHomeModel({ homeChoice: chosen, settingsDefault: null, live: checking, cache, disabledProviders: [] }),
      chosen,
    );

    // Live reports codex not_logged_in: manual choice is rejected and falls back to ready antigravity.
    const liveFailed = [
      snapshot("codex", "Codex", { state: "not_logged_in", version: "0.175.0", message: "未登录" }, null),
      snapshot("antigravity", "Antigravity", READY_STATUS, AG_MODELS),
    ];
    assert.equal(isProviderRejectedByLive("codex", liveFailed, []), true);
    assert.equal(
      resolveHomeModel({ homeChoice: chosen, settingsDefault: null, live: liveFailed, cache, disabledProviders: [] })
        ?.provider,
      "antigravity",
    );

    // User disables codex in Settings: manual choice is rejected and falls back to antigravity.
    assert.equal(isProviderRejectedByLive("codex", checking, ["codex"]), true);
    assert.equal(
      resolveHomeModel({
        homeChoice: chosen,
        settingsDefault: null,
        live: checking,
        cache,
        disabledProviders: ["codex"],
      })?.provider,
      "antigravity",
    );
  });

  test("preserves model cyberPrograms and defaultModel.cyber across cache round-trips and SWR fallback", () => {
    const modelsWithCyber: ModelInfo[] = [
      {
        ...CODEX_MODELS[0]!,
        cyberPrograms: ["standard", "daybreakBlue", "daybreakRed"],
      },
      CODEX_MODELS[1]!,
    ];
    const merged = mergeLiveIntoProviderCache(
      EMPTY_PROVIDER_CACHE,
      [snapshot("codex", "Codex", READY_STATUS, modelsWithCyber)],
      [],
    );
    const withDefaultCyber = {
      ...merged,
      defaultModel: { ...merged.defaultModel!, cyber: "daybreakBlue" },
    };
    const parsed = parseProviderCacheStorage(serializeProviderCache(withDefaultCyber)).data;
    assert.deepEqual(parsed.providers[0]?.models[0]?.cyberPrograms, ["standard", "daybreakBlue", "daybreakRed"]);
    assert.equal(parsed.providers[0]?.models[1]?.cyberPrograms, undefined);
    assert.equal(parsed.defaultModel?.cyber, "daybreakBlue");

    const effective = effectiveModelProviders(null, parsed, []);
    assert.deepEqual(effective[0]?.models?.[0]?.cyberPrograms, ["standard", "daybreakBlue", "daybreakRed"]);
  });

  test("selectAutoDefaultModel and resolveHomeDefaultModel agree when default is hidden, fall back when all are hidden, and honor explicit settingsDefault", () => {
    const live = [snapshot("codex", "Codex", READY_STATUS, CODEX_MODELS)];
    const hideFirst = [{ provider: "codex" as const, model: CODEX_MODELS[0]!.id }];
    // Hide the provider's default model -> both Settings › Conversation auto-default and Home pick the remaining visible model.
    const autoVisible = selectAutoDefaultModel(live, [], hideFirst);
    const homeVisible = resolveHomeDefaultModel({
      settingsDefault: null,
      live,
      cache: EMPTY_PROVIDER_CACHE,
      disabledProviders: [],
      hiddenModels: hideFirst,
    });
    assert.equal(autoVisible?.model, CODEX_MODELS[1]!.id);
    assert.deepEqual(homeVisible, autoVisible);

    // Hide all models -> both fall back to catalog default so pickers remain mounted and recoverable.
    const hideAll = CODEX_MODELS.map((m) => ({ provider: "codex" as const, model: m.id }));
    const autoAllHidden = selectAutoDefaultModel(live, [], hideAll);
    const homeAllHidden = resolveHomeDefaultModel({
      settingsDefault: null,
      live,
      cache: EMPTY_PROVIDER_CACHE,
      disabledProviders: [],
      hiddenModels: hideAll,
    });
    assert.equal(autoAllHidden?.model, CODEX_MODELS[0]!.id);
    assert.deepEqual(homeAllHidden, autoAllHidden);
    assert.equal(selectAutoDefaultModel(null, [], hideFirst), null);
    assert.equal(selectAutoDefaultModel(live, ["codex"], hideFirst), null);

    // Explicit settingsDefault is honored even if hidden (hiding does not disable active/saved models).
    const explicit = {
      provider: "codex" as const,
      model: CODEX_MODELS[0]!.id,
      effort: "high" as const,
      speed: null,
      ultracode: false,
    };
    assert.deepEqual(
      resolveHomeDefaultModel({
        settingsDefault: explicit,
        live,
        cache: EMPTY_PROVIDER_CACHE,
        disabledProviders: [],
        hiddenModels: hideFirst,
      }),
      explicit,
    );
  });

  test("pendingSwitch version keeps cached/live models usable while account/source evicts stale models and falls back", () => {
    const cache = mergeLiveIntoProviderCache(
      EMPTY_PROVIDER_CACHE,
      [
        snapshot("codex", "Codex", READY_STATUS, CODEX_MODELS),
        snapshot("antigravity", "Antigravity", READY_STATUS, AG_MODELS),
      ],
      [],
    );

    const versionPending: ProviderSnapshot[] = [
      {
        ...snapshot("codex", "Codex", READY_STATUS, CODEX_MODELS),
        pendingSwitch: { reason: "version", detectedVersion: "0.180.0" },
      },
      snapshot("antigravity", "Antigravity", READY_STATUS, AG_MODELS),
    ];
    assert.equal(isProviderRejectedByLive("codex", versionPending, []), false);
    assert.equal(selectAutoDefaultModel(versionPending, [])?.provider, "codex");
    assert.deepEqual(
      mergeLiveIntoProviderCache(cache, versionPending, []).providers.map((p) => p.provider),
      ["codex", "antigravity"],
    );

    for (const reason of ["account", "source"] as const) {
      const rebindPending: ProviderSnapshot[] = [
        { ...snapshot("codex", "Codex", READY_STATUS, CODEX_MODELS), pendingSwitch: { reason } },
        snapshot("antigravity", "Antigravity", READY_STATUS, AG_MODELS),
      ];
      assert.equal(isProviderRejectedByLive("codex", rebindPending, []), true);
      assert.equal(selectAutoDefaultModel(rebindPending, [])?.provider, "antigravity");
      assert.equal(
        resolveHomeModel({
          homeChoice: { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false },
          settingsDefault: null,
          live: rebindPending,
          cache,
          disabledProviders: [],
        })?.provider,
        "antigravity",
      );
      const pruned = mergeLiveIntoProviderCache(cache, rebindPending, []);
      assert.deepEqual(
        pruned.providers.map((p) => p.provider),
        ["antigravity"],
      );
    }
  });
});
