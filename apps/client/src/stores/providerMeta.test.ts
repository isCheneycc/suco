import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderSnapshot } from "@suco/protocol";
import { withFallbackLocale } from "./i18n.ts";
import {
  runtimeNoticeResolved,
  runtimeRetryAction,
  canShowExternalUpdateGuide,
  firstUpdateTargetProvider,
  hasProviderUpdateAttention,
  localVersionAction,
  providerNeedsUpdate,
  providerOfficialGuideUrl,
  providerUpdateBanner,
  resolveExternalUpdateInfo,
  runtimeSuccessMessage,
  summarizeProviderRefresh,
  summarizeProviderUpdateCheck,
  applyDisabledProviderOverrides,
  enabledProviders,
  fallbackProviderName,
  formatProviderUpdateError,
  isProviderDisabled,
  isProviderUpToDate,
  providerAccent,
  providerCapabilities,
  providerCurrentVersion,
  providerDirectGoalClear,
  providerDisplayName,
  providerInlineUpdateAction,
  providerMcpStatusCapability,
  providerNativeModeLabel,
  providerPermissionOverride,
  providerUpdateButtonLabel,
  updatableProviders,
} from "./providerMeta.ts";

const SNAPSHOTS: ProviderSnapshot[] = [
  {
    provider: "claude",
    displayName: "Claude",
    setup: null,
    status: { state: "checking" },
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: true,
      planMode: true,
      contextBreakdown: true,
      promptSuggestions: true,
      ultracode: true,
      directGoalClear: false,
      accent: "primary",
      mcpStatus: true,
      nativeModes: { plan: "plan", ask: "default", auto: "acceptEdits", review: "auto", full: "bypassPermissions" },
    },
    updatedAt: 1,
  },
  {
    provider: "codex",
    displayName: "Codex",
    setup: null,
    status: { state: "checking" },
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: true,
      planMode: true,
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
      directGoalClear: true,
      accent: "foreground",
      mcpStatus: true,
      nativeModes: {
        plan: "read-only + on-request",
        ask: "untrusted + read-only",
        auto: "workspace-write + on-request",
        review: "workspace-write + auto_review",
        full: "danger-full-access + never",
      },
    },
    updatedAt: 1,
  },
  {
    provider: "gemini",
    displayName: "Gemini CLI",
    setup: null,
    status: { state: "checking" },
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: false,
      planMode: true,
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
      directGoalClear: false,
      accent: "foreground",
      mcpStatus: false,
      mcpStatusHint: "暂不支持实时查询，可在终端运行 agy 后使用 /mcp 查看",
    },
    updatedAt: 1,
  },
];

test("providerDisplayName reads snapshot displayName and falls back to capitalized id", () => {
  assert.equal(providerDisplayName("codex", SNAPSHOTS), "Codex");
  assert.equal(providerDisplayName("gemini", SNAPSHOTS), "Gemini CLI");
  assert.equal(providerDisplayName("opencode", SNAPSHOTS), "Opencode");
  assert.equal(providerDisplayName("acp-v1", null), "Acp-v1");
  assert.equal(fallbackProviderName("claude"), "Claude");
});

test("capability accessors return declared values and safe defaults for unknown providers", () => {
  assert.equal(providerAccent("claude", SNAPSHOTS), "primary");
  assert.equal(providerAccent("codex", SNAPSHOTS), "foreground");
  assert.equal(providerAccent("unknown", SNAPSHOTS), "foreground");

  assert.equal(providerDirectGoalClear("codex", SNAPSHOTS), true);
  assert.equal(providerDirectGoalClear("claude", SNAPSHOTS), false);
  assert.equal(providerDirectGoalClear("unknown", SNAPSHOTS), false);

  assert.equal(providerCapabilities("claude", SNAPSHOTS).ultracode, true);
  assert.equal(providerCapabilities("gemini", SNAPSHOTS).ultracode, false);
  assert.equal(providerCapabilities("unknown", null).ultracode, false);

  assert.equal(providerCapabilities("claude", SNAPSHOTS).mcpStatus, true);
  assert.equal(providerCapabilities("codex", SNAPSHOTS).mcpStatus, true);
  assert.equal(providerCapabilities("unknown", null).mcpStatus, true);
  assert.equal(providerCapabilities("gemini", SNAPSHOTS).mcpStatus, false);
  assert.equal(
    providerCapabilities("gemini", SNAPSHOTS).mcpStatusHint,
    "暂不支持实时查询，可在终端运行 agy 后使用 /mcp 查看",
  );

  assert.equal(providerNativeModeLabel("codex", "full", SNAPSHOTS), "danger-full-access + never");
  assert.equal(providerNativeModeLabel("gemini", "full", SNAPSHOTS), null);
  assert.equal(providerNativeModeLabel("unknown", "ask", SNAPSHOTS), null);
});

test("providerPermissionOverride ignores Object.prototype keys like constructor and toString", () => {
  assert.equal(providerPermissionOverride({}, "constructor"), null);
  assert.equal(providerPermissionOverride({}, "toString"), null);
  const withCtor = Object.fromEntries([["constructor", "plan" as const]]);
  assert.equal(providerPermissionOverride(withCtor, "constructor"), "plan");
  assert.equal(providerPermissionOverride({ codex: "auto" }, "codex"), "auto");
  assert.equal(providerPermissionOverride({ codex: null }, "codex"), null);
});

test("providerMcpStatusCapability distinguishes loading snapshots, unsupported hints, and legacy defaults", () => {
  // Snapshots not loaded yet -> loading (never flashes an invalid check button).
  assert.deepEqual(providerMcpStatusCapability("antigravity", null), { state: "loading" });
  assert.deepEqual(providerMcpStatusCapability("codex", undefined), { state: "loading" });

  // Explicit mcpStatus: false -> unsupported with declared hint or trimmed fallback.
  assert.deepEqual(providerMcpStatusCapability("gemini", SNAPSHOTS), {
    state: "unsupported",
    hint: "暂不支持实时查询，可在终端运行 agy 后使用 /mcp 查看",
  });
  const blankHintSnapshot: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    provider: "custom",
    capabilities: { ...SNAPSHOTS[2]!.capabilities, mcpStatus: false, mcpStatusHint: "   " },
  };
  assert.deepEqual(providerMcpStatusCapability("custom", [blankHintSnapshot]), {
    state: "unsupported",
    hint: "当前 Provider 暂不支持实时查询 MCP 状态",
  });

  // Explicit mcpStatus: true, missing mcpStatus on legacy snapshots, or unknown provider after load -> supported.
  assert.deepEqual(providerMcpStatusCapability("claude", SNAPSHOTS), { state: "supported" });
  assert.deepEqual(providerMcpStatusCapability("codex", SNAPSHOTS), { state: "supported" });
  assert.deepEqual(providerMcpStatusCapability("unknown", SNAPSHOTS), { state: "supported" });
  const legacyCaps = { ...SNAPSHOTS[0]!.capabilities } as Partial<ProviderSnapshot["capabilities"]>;
  delete legacyCaps.mcpStatus;
  const legacySnapshot: ProviderSnapshot = {
    ...SNAPSHOTS[0]!,
    provider: "legacy",
    capabilities: legacyCaps as ProviderSnapshot["capabilities"],
  };
  assert.deepEqual(providerMcpStatusCapability("legacy", [legacySnapshot]), { state: "supported" });
});

test("isProviderDisabled, enabledProviders, and providerCurrentVersion filter and extract cleanly", () => {
  assert.equal(isProviderDisabled("codex", ["codex"]), true);
  assert.equal(isProviderDisabled("antigravity", ["codex"]), false);
  assert.equal(isProviderDisabled("codex", []), false);
  assert.equal(isProviderDisabled(null, ["codex"]), false);

  assert.deepEqual(
    enabledProviders(SNAPSHOTS, ["codex"]).map((s) => s.provider),
    ["claude", "gemini"],
  );
  assert.deepEqual(enabledProviders(null, ["codex"]), []);

  const withVer: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: {
      state: "ready",
      version: "0.175.0",
      executable: "/usr/local/bin/codex",
      account: { label: null, plan: null, billing: "subscription" },
    },
  };
  assert.equal(providerCurrentVersion(withVer), "0.175.0");
  assert.equal(providerCurrentVersion(SNAPSHOTS[0]), null);
});

test("applyDisabledProviderOverrides merges concurrent toggles without overwriting earlier ones", () => {
  const afterFirst = applyDisabledProviderOverrides([], new Map([["codex", false]]));
  assert.deepEqual(afterFirst, ["codex"]);
  const afterSecond = applyDisabledProviderOverrides(afterFirst, new Map([["antigravity", false]]));
  assert.deepEqual(afterSecond.toSorted(), ["antigravity", "codex"]);
  const reenable = applyDisabledProviderOverrides(
    afterSecond,
    new Map([
      ["codex", true],
      ["antigravity", false],
    ]),
  );
  assert.deepEqual(reenable, ["antigravity"]);
});

test("isProviderUpToDate and providerInlineUpdateAction guard unknown versions and format tooltips", () => {
  const upToDate = {
    latestVersion: "0.177.0",
    hasUpdate: false,
    canUpdate: false,
    checkedAt: 1,
    error: null,
  };
  assert.equal(isProviderUpToDate(null, upToDate), false, "uninstalled provider is never reported as up to date");
  assert.equal(isProviderUpToDate("0.177.0", upToDate), true);
  assert.equal(isProviderUpToDate("0.177.0", { ...upToDate, error: "timeout" }), false);
  assert.equal(isProviderUpToDate("0.177.0", { ...upToDate, latestVersion: null }), false);

  const inPlace = providerInlineUpdateAction(
    { latestVersion: "0.177.0", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
    "Codex",
  );
  assert.deepEqual(inPlace, {
    kind: "update",
    label: "更新 Codex 至 0.177.0",
    tooltip: "有新版本 0.177.0，点击更新",
  });

  const external = providerInlineUpdateAction(
    {
      latestVersion: "0.177.0",
      hasUpdate: true,
      canUpdate: false,
      checkedAt: 1,
      error: null,
    },
    "Codex",
  );
  assert.equal(external?.kind, "options");
  assert.ok(external?.tooltip.includes("0.177.0"));
});

function withUpdate(
  base: ProviderSnapshot,
  update: ProviderSnapshot["update"],
  overrides: Partial<ProviderSnapshot> = {},
): ProviderSnapshot {
  return { ...base, ...overrides, update };
}

test("updatableProviders and providerUpdateButtonLabel filter disabled/errored/current entries and format copy without middle dot", () => {
  const snapshots: ProviderSnapshot[] = [
    withUpdate(SNAPSHOTS[1]!, {
      latestVersion: "0.178.0",
      hasUpdate: true,
      canUpdate: true,
      checkedAt: 1,
      error: null,
    }),
    withUpdate(
      SNAPSHOTS[2]!,
      { latestVersion: "1.9.0", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
      { provider: "antigravity", displayName: "Antigravity" },
    ),
    // Errored, up-to-date, or missing latestVersion entries must all be excluded.
    withUpdate(
      SNAPSHOTS[0]!,
      { latestVersion: "2.0.0", hasUpdate: true, canUpdate: true, checkedAt: 1, error: "timeout" },
      { provider: "errored", displayName: "Errored" },
    ),
    withUpdate(
      SNAPSHOTS[0]!,
      { latestVersion: "1.0.0", hasUpdate: false, canUpdate: true, checkedAt: 1, error: null },
      { provider: "current", displayName: "Current" },
    ),
    withUpdate(
      SNAPSHOTS[0]!,
      { latestVersion: "   ", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
      { provider: "blank", displayName: "Blank" },
    ),
    withUpdate(SNAPSHOTS[0]!, null, { provider: "unchecked", displayName: "Unchecked" }),
  ];

  assert.equal(providerUpdateButtonLabel(updatableProviders(null, [])), null);
  assert.equal(providerUpdateButtonLabel([]), null);

  const both = updatableProviders(snapshots, []);
  assert.deepEqual(both, [
    { provider: "codex", displayName: "Codex", latestVersion: "0.178.0" },
    { provider: "antigravity", displayName: "Antigravity", latestVersion: "1.9.0" },
  ]);
  const multiLabel = providerUpdateButtonLabel(both);
  assert.equal(multiLabel, "发现 Codex 0.178.0、Antigravity 1.9.0，点击前往更新");
  assert.equal(multiLabel?.includes("·"), false);

  // Disabling one provider removes it from the prompt; disabling all hides the icon.
  const onlyCodex = updatableProviders(snapshots, ["antigravity"]);
  assert.deepEqual(onlyCodex, [{ provider: "codex", displayName: "Codex", latestVersion: "0.178.0" }]);
  const singleLabel = providerUpdateButtonLabel(onlyCodex);
  assert.equal(singleLabel, "发现 Codex 0.178.0，点击前往更新");
  assert.equal(singleLabel?.includes("·"), false);

  assert.deepEqual(updatableProviders(snapshots, ["codex", "antigravity"]), []);
  assert.equal(providerUpdateButtonLabel(updatableProviders(snapshots, ["codex", "antigravity"])), null);
});

test("structured mcpStatusHintCode and nativeModeDescriptors localize reactively on locale switch", () => {
  const agy: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    provider: "antigravity",
    displayName: "Antigravity",
    capabilities: {
      ...SNAPSHOTS[2]!.capabilities,
      mcpStatus: false,
      mcpStatusHint: "暂不支持实时查询，可在终端运行 agy 后使用 /mcp 查看",
      mcpStatusHintCode: "antigravity_acp_unsupported",
      nativeModes: { full: "default (会话内自动批准)", ask: "default" },
      nativeModeDescriptors: { full: { mode: "default", noteCode: "session_auto_approve" } },
    },
  };

  withFallbackLocale("en", () => {
    assert.deepEqual(providerMcpStatusCapability("antigravity", [agy]), {
      state: "unsupported",
      hint: "Live status unavailable. Run agy in your terminal and use /mcp to check.",
    });
    assert.equal(providerNativeModeLabel("antigravity", "full", [agy]), "default (auto-approved in session)");
    assert.equal(providerNativeModeLabel("antigravity", "ask", [agy]), "default");
  });

  withFallbackLocale("zh-CN", () => {
    assert.deepEqual(providerMcpStatusCapability("antigravity", [agy]), {
      state: "unsupported",
      hint: "暂不支持实时查询，可在终端运行 agy 后使用 /mcp 查看",
    });
    assert.equal(providerNativeModeLabel("antigravity", "full", [agy]), "default (会话内自动批准)");
  });
});

test("update errors localize in zh-CN and en and preserve raw diagnostics", () => {
  // Upstream update errors: structured codes localize, raw HTTP/network errors pass through verbatim.
  assert.equal(
    withFallbackLocale("en", () =>
      formatProviderUpdateError(
        {
          error: "暂不支持当前平台（win32/x64）的 Antigravity 版本检查",
          errorCode: "unsupported_platform",
          errorParams: { target: "win32/x64" },
        },
        "Antigravity",
      ),
    ),
    "Antigravity version checks are not supported on this platform (win32/x64)",
  );
  assert.equal(
    withFallbackLocale("en", () =>
      formatProviderUpdateError(
        {
          error: "上游返回的版本格式无法解析（https://example.invalid/m.json）",
          errorCode: "invalid_version_format",
          errorParams: { url: "https://example.invalid/m.json" },
        },
        "Codex",
      ),
    ),
    "Could not parse upstream version response (https://example.invalid/m.json)",
  );
  assert.equal(
    withFallbackLocale("en", () =>
      formatProviderUpdateError({ error: "HTTP 503 (https://registry.npmjs.org)" }, "Codex"),
    ),
    "HTTP 503 (https://registry.npmjs.org)",
  );
});

test("a recovered CLI clears only the failure that its current status resolves", () => {
  assert.equal(runtimeNoticeResolved("login", "ready", "system"), true);
  assert.equal(runtimeNoticeResolved("login", "not_logged_in", "managed"), false);
  assert.equal(runtimeNoticeResolved("install", "ready", "system"), false);
  assert.equal(runtimeNoticeResolved("install", "not_logged_in", "managed"), true);
  assert.equal(runtimeNoticeResolved("install", "error", "managed"), false);
  assert.equal(runtimeNoticeResolved("update", "ready", "managed"), false);
  assert.equal(runtimeNoticeResolved("rollback", "ready", "managed"), false);
});

test("local releases compare numerically in either direction regardless of upstream", () => {
  assert.equal(localVersionAction("0.9.12", "0.10.0"), "restore");
  assert.equal(localVersionAction("1.2.12", "1.2.9"), "rollback");
  assert.equal(localVersionAction("2.0.0", "1.99.9"), "rollback");
  assert.equal(localVersionAction("1.0.0", "1.0.0"), null);
  assert.equal(localVersionAction(null, "1.0.0"), null);
  assert.equal(localVersionAction("unknown", "1.0.0"), null);
});
test("runtime confirmations distinguish installation, switching, updates and both local directions", () => {
  withFallbackLocale("en", () => {
    assert.equal(runtimeSuccessMessage("install", "Codex", null), "Codex installed");
    assert.equal(runtimeSuccessMessage("install", "Codex", "1.0.0"), "Codex installed (1.0.0)");
    assert.equal(runtimeSuccessMessage("switch", "Codex", null), "Switched Codex to Suco-managed");
    assert.equal(runtimeSuccessMessage("switch", "Codex", "1.0.0"), "Switched Codex to Suco-managed (1.0.0)");
    assert.equal(runtimeSuccessMessage("update", "Codex", "1.1.0"), "Codex updated to 1.1.0");
    assert.equal(runtimeSuccessMessage("rollback", "Codex", "1.1.0", "1.0.0"), "Restored Codex to 1.1.0");
    assert.equal(runtimeSuccessMessage("rollback", "Codex", "1.0.0", "1.1.0"), "Rolled Codex back to 1.0.0");
  });
});

test("retry after losing a rollback response must not exchange the same pointers again", () => {
  assert.equal(runtimeRetryAction("rollback", false), "refresh");
  assert.equal(runtimeRetryAction("rollback", true), "refresh");
  assert.equal(runtimeRetryAction("update", true), "refresh");
  assert.equal(runtimeRetryAction("install", false), "install");
  assert.equal(runtimeRetryAction("login", false), "login");
});
test("canShowExternalUpdateGuide keeps external update guidance reachable while idle and excludes managed or busy providers", () => {
  const baseRuntime = {
    mode: "system" as const,
    source: "system" as const,
    managedSupported: true,
    updateCommand: null,
    loginSupported: false,
    managedVersion: null,
    previousVersion: null,
    executable: "/usr/local/bin/codex",
    customNames: ["codex"],
    progress: null,
  };
  const update = { latestVersion: "0.180.0", hasUpdate: true, canUpdate: false, checkedAt: 1, error: null };
  for (const source of ["system", "custom"] as const) {
    const snap: ProviderSnapshot = { ...SNAPSHOTS[1]!, runtime: { ...baseRuntime, mode: source, source }, update };
    assert.equal(canShowExternalUpdateGuide(snap, false), true);
    assert.equal(canShowExternalUpdateGuide(snap, true), false);
    assert.equal(canShowExternalUpdateGuide({ ...snap, update: { ...update, hasUpdate: false } }, false), false);
  }
  const managedSnap: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    runtime: { ...baseRuntime, mode: "managed", source: "managed" },
    update,
  };
  assert.equal(canShowExternalUpdateGuide(managedSnap, false), false);
  // Missing runtime metadata with version_too_old still gets external manual guidance.
  const noRuntimeTooOld: ProviderSnapshot = {
    ...SNAPSHOTS[0]!,
    status: { state: "version_too_old", version: "1.0.0", minimum: "2.0.0", executable: "/usr/local/bin/claude" },
  };
  assert.equal(canShowExternalUpdateGuide(noRuntimeTooOld, false), true);
});

test("providerUpdateBanner, attention dot, and firstUpdateTargetProvider distinguish minimum version from normal update and external vs managed", () => {
  const baseRuntime = {
    mode: "system" as const,
    source: "system" as const,
    managedSupported: true,
    updateCommand: null,
    loginSupported: false,
    managedVersion: null,
    previousVersion: null,
    executable: "/usr/local/bin/codex",
    customNames: ["codex"],
    progress: null,
  };
  const tooOld: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: { state: "version_too_old", version: "0.161.0", minimum: "0.175.0", executable: "/usr/local/bin/codex" },
    runtime: baseRuntime,
    update: { latestVersion: "0.180.0", hasUpdate: true, canUpdate: false, checkedAt: 1, error: null },
  };
  const managedUpdate: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    provider: "antigravity",
    displayName: "Antigravity",
    runtime: { ...baseRuntime, mode: "managed", source: "managed", executable: "/Users/me/.suco/runtimes/agy" },
    update: { latestVersion: "1.6.2", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
  };
  const upToDate: ProviderSnapshot = {
    ...SNAPSHOTS[0]!,
    update: { latestVersion: "2.1.80", hasUpdate: false, canUpdate: false, checkedAt: 1, error: null },
  };

  assert.deepEqual(providerUpdateBanner(tooOld), { kind: "minimum", minimum: "0.175.0", latestVersion: "0.180.0" });
  assert.deepEqual(providerUpdateBanner(managedUpdate), { kind: "update", latestVersion: "1.6.2" });
  assert.equal(providerUpdateBanner(upToDate), null);
  assert.equal(providerNeedsUpdate(tooOld), true);
  assert.equal(providerNeedsUpdate(upToDate), false);

  assert.equal(hasProviderUpdateAttention([upToDate, tooOld, managedUpdate], []), true);
  assert.equal(hasProviderUpdateAttention([upToDate, tooOld, managedUpdate], ["codex", "antigravity"]), false);

  // First enabled updatable provider is external -> expandGuide: true
  assert.deepEqual(firstUpdateTargetProvider([upToDate, tooOld, managedUpdate], []), {
    provider: "codex",
    expandGuide: true,
  });
  // Disabling codex moves target to managed antigravity -> expandGuide: false
  assert.deepEqual(firstUpdateTargetProvider([upToDate, tooOld, managedUpdate], ["codex"]), {
    provider: "antigravity",
    expandGuide: false,
  });
  assert.equal(firstUpdateTargetProvider([upToDate], []), null);
});

test("resolveExternalUpdateInfo provides trusted command, executable fallback, official guide URL, and managed support without guessing", () => {
  const codexWithCmd: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    runtime: {
      mode: "system",
      source: "system",
      managedSupported: true,
      updateCommand: "/opt/node/bin/node /opt/node/npm install --global @openai/codex@latest",
      loginSupported: false,
      managedVersion: null,
      previousVersion: null,
      executable: "/opt/node/bin/codex",
      customNames: ["codex"],
      progress: null,
    },
  };
  assert.deepEqual(resolveExternalUpdateInfo(codexWithCmd), {
    command: "/opt/node/bin/node /opt/node/npm install --global @openai/codex@latest",
    executable: "/opt/node/bin/codex",
    guideUrl: "https://developers.openai.com/codex/cli/",
    managedSupported: true,
  });

  // No updateCommand and no managedSupported (e.g. Claude or custom third-party): still exposes path + guide URL (when known).
  const claudeManual: ProviderSnapshot = {
    ...SNAPSHOTS[0]!,
    status: {
      state: "ready",
      version: "2.1.70",
      executable: "/usr/local/bin/claude",
      account: { label: null, plan: null, billing: "subscription" },
    },
    runtime: {
      mode: "custom",
      source: "custom",
      managedSupported: false,
      updateCommand: null,
      loginSupported: false,
      managedVersion: null,
      previousVersion: null,
      executable: "/usr/local/bin/claude",
      customNames: ["claude"],
      progress: null,
    },
  };
  assert.deepEqual(resolveExternalUpdateInfo(claudeManual), {
    command: null,
    executable: "/usr/local/bin/claude",
    guideUrl: "https://code.claude.com/docs/en/setup",
    managedSupported: false,
  });

  assert.equal(providerOfficialGuideUrl("antigravity"), "https://antigravity.google/cli");
  assert.equal(providerOfficialGuideUrl("unknown-cli"), null);
});

const readyStatus = (version: string): ProviderSnapshot["status"] => ({
  state: "ready",
  version,
  executable: "/usr/local/bin/cli",
  account: { label: null, plan: null, billing: "subscription" },
});

test("summarizeProviderUpdateCheck distinguishes confirmed up-to-date, unknown/unverified versions, updates, errors, and no-enabled", () => {
  const updated: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: readyStatus("0.179.0"),
    update: { latestVersion: "0.180.0", hasUpdate: true, canUpdate: false, checkedAt: 1, error: null },
  };
  const confirmedCurrent: ProviderSnapshot = {
    ...SNAPSHOTS[0]!,
    status: readyStatus("2.1.80"),
    update: { latestVersion: "2.1.80", hasUpdate: false, canUpdate: false, checkedAt: 1, error: null },
  };
  const noUpstreamDriver: ProviderSnapshot = {
    ...SNAPSHOTS[0]!,
    status: readyStatus("2.1.80"),
    update: { latestVersion: null, hasUpdate: false, canUpdate: false, checkedAt: 1, error: null },
  };
  const unchecked: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: readyStatus("0.179.0"),
    update: null,
  };
  const uninstalled: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: { state: "not_installed", message: "missing" },
    update: { latestVersion: "0.180.0", hasUpdate: false, canUpdate: false, checkedAt: 1, error: null },
  };
  const failed: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    update: { latestVersion: null, hasUpdate: false, canUpdate: false, checkedAt: 1, error: "network timeout" },
  };
  const statusError: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    status: { state: "error", message: "spawn EACCES", at: 1 },
    update: null,
  };

  withFallbackLocale("zh-CN", () => {
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent], ["claude"]), { message: "没有已启用的提供方" });
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent], []), {
      message: "所有已启用的提供方均为最新版本",
    });
    // Uninstalled, missing upstream latestVersion (no driver), or update=null must NOT claim "all up to date".
    assert.deepEqual(summarizeProviderUpdateCheck([uninstalled], []), { message: "检查完成，未发现可用更新" });
    assert.deepEqual(summarizeProviderUpdateCheck([noUpstreamDriver], []), { message: "检查完成，未发现可用更新" });
    assert.deepEqual(summarizeProviderUpdateCheck([unchecked], []), { message: "检查完成，未发现可用更新" });
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent, noUpstreamDriver], []), {
      message: "检查完成，未发现可用更新",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent, updated], []), { message: "1 个提供方有更新" });
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent, failed], []), {
      message: "部分提供方检查更新失败",
      tone: "error",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent, statusError], []), {
      message: "部分提供方检查更新失败",
      tone: "error",
    });
  });

  withFallbackLocale("en", () => {
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent], ["claude"]), { message: "No enabled providers" });
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent], []), {
      message: "All enabled providers are up to date",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([noUpstreamDriver], []), {
      message: "Check complete. No updates found.",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([uninstalled], []), {
      message: "Check complete. No updates found.",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([unchecked], []), {
      message: "Check complete. No updates found.",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent, updated], []), {
      message: "1 provider update available",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([updated, { ...updated, provider: "antigravity" }], []), {
      message: "2 provider updates available",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([confirmedCurrent, failed], []), {
      message: "Some provider update checks failed",
      tone: "error",
    });
  });
});

test("summarizeProviderRefresh reports status.error as error rather than a false success", () => {
  const readySnap: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: {
      state: "ready",
      version: "0.180.0",
      executable: "/usr/local/bin/codex",
      account: { label: null, plan: null, billing: "subscription" },
    },
  };
  const errSnap: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: { state: "error", message: "exit code 1", at: 1 },
  };
  const missingSnap: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: { state: "not_installed", message: "codex not found" },
  };

  withFallbackLocale("zh-CN", () => {
    assert.deepEqual(summarizeProviderRefresh(readySnap), { message: "Codex 检测完成 · v0.180.0" });
    assert.deepEqual(summarizeProviderRefresh(missingSnap), { message: "Codex 检测完成" });
    assert.deepEqual(summarizeProviderRefresh(errSnap), {
      message: "检测 Codex 失败：exit code 1",
      tone: "error",
    });
  });
  withFallbackLocale("en", () => {
    assert.deepEqual(summarizeProviderRefresh(readySnap), { message: "Codex checked · v0.180.0" });
    assert.deepEqual(summarizeProviderRefresh(missingSnap), { message: "Codex checked" });
    assert.deepEqual(summarizeProviderRefresh(errSnap), {
      message: "Failed to check Codex: exit code 1",
      tone: "error",
    });
  });
});
