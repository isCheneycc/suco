import assert from "node:assert/strict";
import { test } from "node:test";
import type { McpServer, ProviderSnapshot } from "@suco/protocol";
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
  describeComposerPermissionIssue,
  describeMcpServer,
  describePermissionRestriction,
  describeProviderRebindBlock,
  describeUnsupportedPermission,
  enabledProviders,
  fallbackProviderName,
  fullAccessStartsNextTurn,
  formatProviderUpdateError,
  formatSupportedPermissionModes,
  isProviderDisabled,
  isProviderReadyForWork,
  isProviderRebindPending,
  isProviderUpToDate,
  providerAccent,
  providerCapabilities,
  providerCurrentVersion,
  providerDirectGoalClear,
  providerDisplayName,
  providerHasAvailableUpdate,
  providerInlineUpdateAction,
  providerInstalledVersion,
  providerMcpStatusCapability,
  providerNativeModeLabel,
  providerPendingSwitchDetail,
  providerPermissionChoiceModes,
  providerPermissionModes,
  providerPermissionOverride,
  providerPermissionSupport,
  providerSupportedSelectableModes,
  providerSupportsSideChat,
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
      permissionModes: ["plan", "ask", "auto", "review", "full"],
      contextBreakdown: true,
      promptSuggestions: true,
      ultracode: false,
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
      permissionModes: ["plan", "ask", "auto", "review", "full"],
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
      permissionModes: ["plan", "ask", "auto", "review", "full"],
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

test("Full Access follows the running provider's declared activation, including unfamiliar providers", () => {
  const provider = "custom";
  const model = { provider, model: "m", effort: null, speed: null, ultracode: false };
  const turn = { status: "running", model } as const;
  const applied = { state: "open", provider, appliedPermissionMode: "ask" } as const;
  const legacy = { ...SNAPSHOTS[0]!, provider };
  const withActivation = (permissionActivation: "immediate" | "next_turn") => [
    { ...legacy, capabilities: { ...legacy.capabilities, permissionActivation } },
  ];
  const deferred = withActivation("next_turn");
  assert.equal(fullAccessStartsNextTurn(turn, applied, deferred), true);
  assert.equal(fullAccessStartsNextTurn(turn, applied, withActivation("immediate")), false);
  assert.equal(fullAccessStartsNextTurn(turn, applied, [legacy]), false);
  assert.equal(fullAccessStartsNextTurn(turn, applied, null), false);
  assert.equal(fullAccessStartsNextTurn({ ...turn, status: "pending" }, applied, deferred), false);
  assert.equal(fullAccessStartsNextTurn(turn, { ...applied, appliedPermissionMode: "full" }, deferred), false);
  assert.equal(fullAccessStartsNextTurn(turn, { ...applied, appliedPermissionMode: null }, deferred), false);
  assert.equal(fullAccessStartsNextTurn(turn, { ...applied, provider: "codex" }, deferred), false);
  assert.equal(fullAccessStartsNextTurn(undefined, applied, deferred), false);
});

test("providerDisplayName reads snapshot displayName and falls back to capitalized id", () => {
  assert.equal(providerDisplayName("codex", SNAPSHOTS), "Codex");
  assert.equal(providerDisplayName("gemini", SNAPSHOTS), "Gemini CLI");
  assert.equal(providerDisplayName("opencode", SNAPSHOTS), "Opencode");
  assert.equal(providerDisplayName("acp-v1", null), "Acp-v1");
  assert.equal(providerDisplayName("grok", null), "Grok Build");
  assert.equal(fallbackProviderName("grok"), "Grok Build");
  assert.equal(fallbackProviderName("claude"), "Claude");
  assert.equal(providerOfficialGuideUrl("grok"), "https://docs.grok.com/build/cli");
});

test("permission capability helpers fail closed offline, evaluate full-only Grok, and reject incompatible modes", () => {
  // Offline / unknown provider fails closed to empty permissionModes.
  assert.deepEqual(providerCapabilities("unknown", null).permissionModes, []);
  assert.equal(providerPermissionModes("grok", null), null);
  assert.equal(providerSupportedSelectableModes("grok", null), null);
  assert.deepEqual(providerPermissionSupport("grok", "ask", null), { state: "loading" });
  assert.equal(providerSupportsSideChat("grok", null), "loading");

  const grokSnapshot: ProviderSnapshot = {
    provider: "grok",
    displayName: "Grok Build",
    setup: null,
    status: { state: "checking" },
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: {
      steer: false,
      permissionModes: ["full"],
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
      directGoalClear: false,
      accent: "foreground",
      mcpStatus: false,
    },
    updatedAt: 1,
  };
  const planOnlySnapshot: ProviderSnapshot = {
    ...grokSnapshot,
    provider: "readonly",
    displayName: "ReadOnly",
    capabilities: { ...grokSnapshot.capabilities, permissionModes: ["plan"] },
  };
  const askOnlySnapshot: ProviderSnapshot = {
    ...grokSnapshot,
    provider: "strict",
    displayName: "Strict",
    capabilities: { ...grokSnapshot.capabilities, permissionModes: ["plan", "ask"] },
  };
  const all = [...SNAPSHOTS, grokSnapshot, planOnlySnapshot, askOnlySnapshot];

  // Grok Build: exact on full, unsupported on ask/auto/review/plan, no side chat.
  assert.deepEqual(providerSupportedSelectableModes("grok", all), ["full"]);
  assert.deepEqual(providerPermissionSupport("grok", "full", all), {
    state: "exact",
    mode: "full",
    supportedModes: ["full"],
  });
  assert.deepEqual(providerPermissionSupport("grok", "ask", all), {
    state: "unsupported",
    reason: "not_supported",
    supportedModes: ["full"],
  });
  assert.deepEqual(providerPermissionSupport("grok", "plan", all), {
    state: "unsupported",
    reason: "not_supported",
    supportedModes: ["full"],
  });
  assert.equal(providerSupportsSideChat("grok", all), "unsupported");
  assert.equal(providerSupportsSideChat("codex", all), "supported");

  // Never silently degrade a write request to plan.
  assert.deepEqual(providerPermissionSupport("readonly", "ask", all), {
    state: "unsupported",
    reason: "would_degrade_to_plan",
    supportedModes: ["plan"],
  });
  // Stricter fallback stays allowed when non-plan stricter mode exists.
  assert.deepEqual(providerPermissionSupport("strict", "full", all), {
    state: "stricter",
    mode: "ask",
    supportedModes: ["plan", "ask"],
  });
  // Unknown provider after snapshots loaded -> fails closed.
  assert.deepEqual(providerPermissionSupport("removed", "full", all), {
    state: "unsupported",
    reason: "not_supported",
    supportedModes: [],
  });

  // Settings › Permissions choice list keeps supported modes and preserves an existing unsupported override.
  assert.deepEqual(providerPermissionChoiceModes("grok", null, all), [{ mode: "full", supported: true }]);
  assert.deepEqual(providerPermissionChoiceModes("grok", "ask", all), [
    { mode: "ask", supported: false },
    { mode: "full", supported: true },
  ]);

  withFallbackLocale("zh-CN", () => {
    assert.equal(formatSupportedPermissionModes(["full"]), "完全访问");
    assert.equal(describePermissionRestriction("codex", all), null);
    assert.equal(describePermissionRestriction("grok", all), "仅支持完全访问");
    assert.equal(describePermissionRestriction("readonly", all), "暂不支持执行权限");
    assert.equal(describeUnsupportedPermission({ provider: "grok", mode: "full", snapshots: all }), null);
    assert.deepEqual(describeUnsupportedPermission({ provider: "grok", mode: "ask", snapshots: all }), {
      provider: "grok",
      message: "Grok Build 仅支持完全访问，当前权限为「审批」",
    });
    assert.deepEqual(describeUnsupportedPermission({ provider: "grok", mode: "plan", snapshots: all }), {
      provider: "grok",
      message: "Grok Build 暂不支持只读旁聊（需要「只读」权限）",
    });
  });

  withFallbackLocale("en", () => {
    assert.equal(formatSupportedPermissionModes(["full"]), "Full Access");
    assert.equal(describePermissionRestriction("grok", all), "Full Access only");
    assert.deepEqual(describeUnsupportedPermission({ provider: "grok", mode: "ask", snapshots: all }), {
      provider: "grok",
      message: "Grok Build only supports Full Access (current: Ask)",
    });
    assert.deepEqual(describeUnsupportedPermission({ provider: "grok", mode: "plan", snapshots: all }), {
      provider: "grok",
      message: "Grok Build does not support read-only side chat (requires Read Only mode)",
    });
  });

  // Home checks session-creating main model first, then first-turn target; existing threads check turn target only.
  withFallbackLocale("en", () => {
    // Home: main Grok + one-turn Codex under ask -> blocked on Grok (session creation checked first).
    const homeGrokMainCodexTurn = describeComposerPermissionIssue({
      hasThread: false,
      sessionProvider: "grok",
      turnProvider: "codex",
      mode: "ask",
      snapshots: all,
    });
    assert.equal(homeGrokMainCodexTurn?.provider, "grok");

    // Home: main Codex + one-turn Grok under ask -> blocked on Grok (first-turn target also checked).
    const homeCodexMainGrokTurn = describeComposerPermissionIssue({
      hasThread: false,
      sessionProvider: "codex",
      turnProvider: "grok",
      mode: "ask",
      snapshots: all,
    });
    assert.equal(homeCodexMainGrokTurn?.provider, "grok");

    // Home: when both session creation and first turn are unsupported, session creation takes priority.
    const homeBothUnsupported = describeComposerPermissionIssue({
      hasThread: false,
      sessionProvider: "grok",
      turnProvider: "readonly",
      mode: "ask",
      snapshots: all,
    });
    assert.equal(homeBothUnsupported?.provider, "grok");

    // Home: full passes both Grok main and Codex first turn.
    assert.equal(
      describeComposerPermissionIssue({
        hasThread: false,
        sessionProvider: "grok",
        turnProvider: "codex",
        mode: "full",
        snapshots: all,
      }),
      null,
    );

    // Existing thread: Grok thread + one-turn Codex under ask -> allowed (checks actual turn target only).
    assert.equal(
      describeComposerPermissionIssue({
        hasThread: true,
        sessionProvider: "grok",
        turnProvider: "codex",
        mode: "ask",
        snapshots: all,
      }),
      null,
    );

    // Existing thread: Codex thread + one-turn Grok under ask -> blocked on Grok.
    const threadCodexMainGrokTurn = describeComposerPermissionIssue({
      hasThread: true,
      sessionProvider: "codex",
      turnProvider: "grok",
      mode: "ask",
      snapshots: all,
    });
    assert.equal(threadCodexMainGrokTurn?.provider, "grok");
  });
});

test("capability accessors return declared values and safe defaults for unknown providers", () => {
  assert.equal(providerAccent("claude", SNAPSHOTS), "primary");
  assert.equal(providerAccent("codex", SNAPSHOTS), "foreground");
  assert.equal(providerAccent("unknown", SNAPSHOTS), "foreground");

  assert.equal(providerDirectGoalClear("codex", SNAPSHOTS), true);
  assert.equal(providerDirectGoalClear("claude", SNAPSHOTS), false);
  assert.equal(providerDirectGoalClear("unknown", SNAPSHOTS), false);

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

test("MCP status uses the active guest, then falls back to the main provider after it closes", () => {
  const active = { state: "open", provider: "gemini" } as const;
  assert.equal(providerMcpStatusCapability("codex", SNAPSHOTS, active).state, "unsupported");
  assert.equal(providerMcpStatusCapability("gemini", SNAPSHOTS, { ...active, provider: "codex" }).state, "supported");
  assert.equal(providerMcpStatusCapability("codex", SNAPSHOTS, { ...active, state: "closed" }).state, "supported");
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
    status: { state: "version_too_old", version: "1.0.0", minimum: "2.0.0", executable: "/usr/local/bin/custom" },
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

  // An unrecognized provider still exposes the executable without guessing a setup URL.
  const customManual: ProviderSnapshot = {
    ...SNAPSHOTS[0]!,
    provider: "custom",
    status: {
      state: "ready",
      version: "2.1.70",
      executable: "/usr/local/bin/custom",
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
      executable: "/usr/local/bin/custom",
      customNames: ["custom"],
      progress: null,
    },
  };
  assert.deepEqual(resolveExternalUpdateInfo(customManual), {
    command: null,
    executable: "/usr/local/bin/custom",
    guideUrl: null,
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

test("pendingSwitch version keeps provider ready, prevents false up-to-date and spurious update icons, and surfaces real upstream updates", () => {
  const agyBase: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    provider: "antigravity",
    displayName: "Antigravity",
    status: readyStatus("1.6.4"),
  };

  // Disk already upgraded to 1.6.5 matching upstream 1.6.5: stays ready, no fake upgrade icon, and NOT reported up-to-date yet.
  const caughtUpDisk: ProviderSnapshot = {
    ...agyBase,
    pendingSwitch: { reason: "version", detectedVersion: "1.6.5" },
    update: { latestVersion: "1.6.5", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
  };
  assert.equal(isProviderRebindPending(caughtUpDisk), false);
  assert.equal(isProviderReadyForWork(caughtUpDisk), true);
  assert.equal(providerInstalledVersion(caughtUpDisk), "1.6.5");
  assert.equal(providerHasAvailableUpdate(caughtUpDisk), false);
  assert.equal(providerUpdateBanner(caughtUpDisk), null);
  assert.deepEqual(updatableProviders([caughtUpDisk], []), []);
  assert.equal(hasProviderUpdateAttention([caughtUpDisk], []), false);
  assert.equal(
    isProviderUpToDate("1.6.4", { ...caughtUpDisk.update!, hasUpdate: false }, caughtUpDisk.pendingSwitch),
    false,
  );
  assert.equal(describeProviderRebindBlock("antigravity", [caughtUpDisk]), null);

  // Disk ahead of upstream (1.6.6 vs 1.6.5) or upstream is a prerelease (1.6.6-beta.1): no upgrade entry.
  const aheadDisk: ProviderSnapshot = {
    ...agyBase,
    pendingSwitch: { reason: "version", detectedVersion: "1.6.6" },
    update: { latestVersion: "1.6.5", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
  };
  const prereleaseUpstream: ProviderSnapshot = {
    ...agyBase,
    pendingSwitch: { reason: "version", detectedVersion: "1.6.5" },
    update: { latestVersion: "1.6.6-beta.1", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
  };
  assert.equal(providerHasAvailableUpdate(aheadDisk), false);
  assert.equal(providerHasAvailableUpdate(prereleaseUpstream), false);

  // Disk 1.6.5 is genuinely behind upstream 1.6.6: upgrade entry IS shown.
  const stillBehind: ProviderSnapshot = {
    ...agyBase,
    pendingSwitch: { reason: "version", detectedVersion: "1.6.5" },
    update: { latestVersion: "1.6.6", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
  };
  assert.equal(providerHasAvailableUpdate(stillBehind), true);
  assert.deepEqual(providerUpdateBanner(stillBehind), { kind: "update", latestVersion: "1.6.6" });
  assert.deepEqual(updatableProviders([stillBehind], []), [
    { provider: "antigravity", displayName: "Antigravity", latestVersion: "1.6.6" },
  ]);

  withFallbackLocale("zh-CN", () => {
    assert.equal(providerPendingSwitchDetail(caughtUpDisk), "已检测到 v1.6.5，空闲后自动切换");
    assert.deepEqual(summarizeProviderRefresh(caughtUpDisk), {
      message: "Antigravity 已检测到 v1.6.5，空闲后自动切换",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([caughtUpDisk], []), {
      message: "本地 CLI 已变更，空闲后自动切换",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([stillBehind], []), {
      message: "1 个提供方有更新",
    });
  });

  withFallbackLocale("en", () => {
    assert.equal(providerPendingSwitchDetail(caughtUpDisk), "Detected v1.6.5. Suco will switch when idle.");
    assert.deepEqual(summarizeProviderRefresh(caughtUpDisk), {
      message: "Antigravity detected v1.6.5. Suco will switch when idle.",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([caughtUpDisk], []), {
      message: "Local CLI change detected. Suco will switch when idle.",
    });
  });
});

test("pendingSwitch account/source pauses new work, suppresses stale updates, and reports rebind feedback", () => {
  const accountChanged: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: readyStatus("0.179.0"),
    pendingSwitch: { reason: "account" },
    update: { latestVersion: "0.180.0", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
  };
  const sourceChanged: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    provider: "antigravity",
    displayName: "Antigravity",
    status: readyStatus("1.6.4"),
    pendingSwitch: { reason: "source" },
    update: { latestVersion: "1.6.5", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null },
  };

  for (const snap of [accountChanged, sourceChanged]) {
    assert.equal(isProviderRebindPending(snap), true);
    assert.equal(isProviderReadyForWork(snap), false);
    assert.equal(providerHasAvailableUpdate(snap), false);
    assert.equal(providerUpdateBanner(snap), null);
    assert.equal(isProviderUpToDate("1.0.0", { ...snap.update!, hasUpdate: false }, snap.pendingSwitch), false);
  }
  assert.deepEqual(updatableProviders([accountChanged, sourceChanged], []), []);

  withFallbackLocale("zh-CN", () => {
    assert.equal(
      describeProviderRebindBlock("codex", [accountChanged]),
      "Codex 账号已变化，已暂停发送新消息，空闲后自动重连",
    );
    assert.equal(
      describeProviderRebindBlock("antigravity", [sourceChanged]),
      "Antigravity CLI 来源已变化，已暂停发送新消息，空闲后自动重连",
    );
    assert.deepEqual(summarizeProviderRefresh(accountChanged), {
      message: "Codex 账号已变化，空闲后自动重连",
    });
    assert.deepEqual(summarizeProviderRefresh(sourceChanged), {
      message: "Antigravity CLI 来源已变化，空闲后自动重连",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([accountChanged], []), {
      message: "已检测到账号或 CLI 来源变化，空闲后自动重连",
    });
  });

  withFallbackLocale("en", () => {
    assert.equal(
      describeProviderRebindBlock("codex", [accountChanged]),
      "Codex account changed. New messages are paused. Suco will reconnect when idle.",
    );
    assert.equal(
      describeProviderRebindBlock("antigravity", [sourceChanged]),
      "Antigravity CLI source changed. New messages are paused. Suco will reconnect when idle.",
    );
    assert.deepEqual(summarizeProviderRefresh(accountChanged), {
      message: "Codex account changed. Suco will reconnect when idle.",
    });
    assert.deepEqual(summarizeProviderRefresh(sourceChanged), {
      message: "Antigravity CLI source changed. Suco will reconnect when idle.",
    });
    assert.deepEqual(summarizeProviderUpdateCheck([sourceChanged], []), {
      message: "Account or CLI source change detected. Suco will reconnect when idle.",
    });
  });
});

test("providerMcpStatusCapability resolves configured MCP, prioritizes live/guest rules, and gates authGuide by capability and availability", () => {
  const configured: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    provider: "custom-acp",
    displayName: "Custom ACP",
    status: readyStatus("1.7.0"),
    capabilities: { ...SNAPSHOTS[2]!.capabilities, mcpStatus: false, mcpStatusHintCode: "antigravity_acp_unsupported" },
    configuredMcp: {
      state: "ok",
      servers: [
        { name: "github", enabled: true },
        { name: "figma", enabled: false },
      ],
    },
    discoveryError: null,
  };
  const liveWithConfig: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: readyStatus("0.180.0"),
    configuredMcp: { state: "ok", servers: [{ name: "docs", enabled: true }] },
  };

  // Live capability wins even when configuredMcp is present; open guest switches views; closed guest falls back.
  assert.deepEqual(providerMcpStatusCapability("codex", [liveWithConfig]), { state: "supported" });
  assert.deepEqual(
    providerMcpStatusCapability("custom-acp", [liveWithConfig, configured], { state: "open", provider: "codex" }),
    { state: "supported" },
  );
  assert.deepEqual(
    providerMcpStatusCapability("codex", [liveWithConfig, configured], { state: "closed", provider: "custom-acp" }),
    { state: "supported" },
  );

  withFallbackLocale("zh-CN", () => {
    const active = providerMcpStatusCapability("codex", [liveWithConfig, configured], {
      state: "open",
      provider: "custom-acp",
    });
    assert.equal(active.state, "configured");
    assert.deepEqual(active.config, configured.configuredMcp);
    assert.equal(active.authGuide?.copyCommand, "/mcp");
    assert.equal(active.authGuide?.description.includes("agy /mcp"), false);
    assert.ok(active.authGuide?.description.includes("[Auth Needed]"));

    // Empty list, all-disabled servers, and unreadable config suppress authGuide.
    const emptyOrBad: NonNullable<ProviderSnapshot["configuredMcp"]>[] = [
      { state: "ok", servers: [] },
      { state: "ok", servers: [{ name: "figma", enabled: false }] },
      { state: "error" },
    ];
    for (const badConfig of emptyOrBad) {
      const res = providerMcpStatusCapability("custom-acp", [{ ...configured, configuredMcp: badConfig }]);
      assert.equal(res.state, "configured");
      assert.equal(res.authGuide, null);
    }

    const cases: Array<
      [string, Partial<ProviderSnapshot>, readonly string[], "loading" | "unread" | "unavailable" | "failed" | "ok"]
    > = [
      ["checking + null", { status: { state: "checking" }, configuredMcp: null }, [], "loading"],
      ["checking hides stale ok", { status: { state: "checking" } }, [], "loading"],
      ["ready binding retained without discovery after a probe timeout", { configuredMcp: null }, [], "unread"],
      ["disabled at boot", { status: { state: "checking" }, configuredMcp: null }, ["custom-acp"], "unavailable"],
      ["disabled hides stale ok", {}, ["custom-acp"], "unavailable"],
      ["rebind account hides stale ok", { pendingSwitch: { reason: "account" } }, [], "unavailable"],
      ["rebind source + null", { pendingSwitch: { reason: "source" }, configuredMcp: null }, [], "unavailable"],
      ["version drift keeps valid ok", { pendingSwitch: { reason: "version", detectedVersion: "1.8.0" } }, [], "ok"],
      [
        "version drift + null not loading",
        { pendingSwitch: { reason: "version", detectedVersion: "1.8.0" }, configuredMcp: null },
        [],
        "unavailable",
      ],
      ["not_installed hides stale ok", { status: { state: "not_installed", message: "missing" } }, [], "unavailable"],
      [
        "not_logged_in + null",
        { status: { state: "not_logged_in", version: "1.7.0", message: "login" }, configuredMcp: null },
        [],
        "unavailable",
      ],
      [
        "version_too_old + null",
        {
          status: { state: "version_too_old", version: "1.0.0", minimum: "1.5.0", executable: "/bin/cli" },
          configuredMcp: null,
        },
        [],
        "unavailable",
      ],
      ["status error -> failed (no stale)", { status: { state: "error", message: "boom", at: 1 } }, [], "failed"],
      ["discoveryError + null -> failed", { configuredMcp: null, discoveryError: "timed out" }, [], "failed"],
      ["discoveryError hides stale ok", { discoveryError: "timed out" }, [], "failed"],
    ];
    for (const [label, patch, disabled, expected] of cases) {
      const result = providerMcpStatusCapability("custom-acp", [{ ...configured, ...patch }], null, disabled);
      assert.equal(result.state, "configured", label);
      assert.equal(result.config.state, expected, label);
      assert.equal(result.authGuide !== null, expected === "ok", label);
    }
  });

  withFallbackLocale("en", () => {
    const enResult = providerMcpStatusCapability("custom-acp", [configured]);
    assert.equal(enResult.state, "configured");
    assert.equal(enResult.authGuide?.copyCommand, "/mcp");
    assert.equal(enResult.authGuide?.title, "Authorize MCP in Terminal");
    assert.equal(enResult.authGuide?.description.includes("agy /mcp"), false);
    // Driven by mcpStatusHintCode, never provider id (even if provider is named "antigravity").
    const noCode = {
      ...configured,
      provider: "antigravity",
      capabilities: { ...configured.capabilities, mcpStatusHintCode: undefined },
    };
    const withoutCode = providerMcpStatusCapability("antigravity", [noCode]);
    assert.equal(withoutCode.state, "configured");
    assert.equal(withoutCode.authGuide, null);
  });
});

const connectedMcp: McpServer = { name: "srv", state: "connected", error: null, source: null, toolCount: null };

test("MCP separates connection state from the authentication method and known tool count", () => {
  withFallbackLocale("zh-CN", () => {
    const oauth = describeMcpServer({ ...connectedMcp, auth: "oauth", toolCount: 5 });
    assert.equal(oauth.stateLabel, "已连接");
    assert.deepEqual(oauth.tooltip, { text: "通过 OAuth 授权", detail: "5 个工具" });
    assert.deepEqual(describeMcpServer({ ...connectedMcp, auth: "bearer_token" }).tooltip, {
      text: "使用访问令牌验证身份",
      detail: null,
    });
    assert.ok(describeMcpServer(connectedMcp).tooltip?.text.includes("刷新"));
    for (const auth of ["unsupported", "unknown"] as const) {
      const server = describeMcpServer({ ...connectedMcp, auth, toolCount: 0 });
      assert.ok(server.tooltip?.text.includes("未提供授权状态"));
      assert.equal(server.tooltip?.detail, "0 个工具");
    }
    const failed = describeMcpServer({ ...connectedMcp, auth: "oauth", toolCount: 0, toolsError: "HTTP 403" });
    assert.equal(failed.stateLabel, "已连接");
    assert.equal(failed.tooltip?.detail, null);
    assert.ok(failed.toolsError?.includes("HTTP 403"));
  });
  withFallbackLocale("en", () => {
    assert.deepEqual(describeMcpServer({ ...connectedMcp, auth: "bearer_token", toolCount: 0 }).tooltip, {
      text: "Uses an access token for authentication",
      detail: "0 tools",
    });
    assert.deepEqual(describeMcpServer({ ...connectedMcp, auth: "oauth", toolCount: 1 }).tooltip, {
      text: "Uses OAuth for authorization",
      detail: "1 tool",
    });
  });
});

test("MCP offers sign-in only when actionable and directs manual authentication to settings or refresh", () => {
  withFallbackLocale("zh-CN", () => {
    const needsAuth: McpServer = { ...connectedMcp, state: "needs_auth" };
    const signedOut = describeMcpServer({ ...connectedMcp, auth: "not_logged_in" });
    assert.ok(signedOut.tooltip?.text.includes("尚未完成授权"));
    for (const server of [
      signedOut,
      describeMcpServer(needsAuth),
      describeMcpServer({ ...needsAuth, auth: "oauth" }),
    ]) {
      assert.equal(server.login, "sign_in");
      assert.equal(server.stateLabel, null);
    }
    for (const server of [connectedMcp, needsAuth]) {
      const pending = describeMcpServer({ ...server, auth: "not_logged_in", login: "pending" });
      assert.equal(pending.login, "pending");
      assert.equal(pending.stateLabel, null);
      assert.equal(pending.tooltip, null);
    }
    for (const [auth, hint] of [
      ["bearer_token", "访问令牌"],
      ["unsupported", "认证配置"],
      ["unknown", "刷新"],
    ] as const) {
      const manual = describeMcpServer({ ...needsAuth, auth });
      assert.equal(manual.login, null);
      assert.equal(manual.stateLabel, "需认证");
      assert.ok(manual.note?.includes(hint));
      assert.equal(manual.tooltip, null);
    }
    const stale = describeMcpServer({ ...needsAuth, auth: "not_logged_in", login: "refresh_failed" });
    assert.equal(stale.login, "refresh_failed");
    assert.equal(stale.stateLabel, "已登录，请刷新状态");
    assert.equal(stale.note, null);
  });
});

test("MCP keeps failures and cancellations visible during sign-in and drops stale details when disabled", () => {
  withFallbackLocale("zh-CN", () => {
    for (const [status, label] of [
      [{ state: "failed", error: "connection reset" }, "连接失败"],
      [{ state: "unknown", inactiveReason: "cancelled", error: null }, "已取消"],
    ] as const) {
      const server: McpServer = { ...connectedMcp, ...status, auth: "not_logged_in" };
      const signIn = describeMcpServer(server);
      assert.equal(signIn.login, "sign_in");
      assert.equal(signIn.stateLabel, label);
      assert.equal(signIn.error, status.error);
      const stale = describeMcpServer({ ...server, login: "refresh_failed" });
      assert.equal(stale.stateLabel, label);
      assert.equal(stale.note, "已登录，请刷新状态");
    }
    assert.equal(
      describeMcpServer({ ...connectedMcp, state: "unknown", inactiveReason: "not_started" }).stateLabel,
      "未启动",
    );
    assert.deepEqual(
      describeMcpServer({
        ...connectedMcp,
        state: "disabled",
        auth: "not_logged_in",
        login: "pending",
        error: "old",
        toolsError: "old",
      }),
      { stateLabel: "已停用", login: null, note: null, error: null, toolsError: null, tooltip: null },
    );
  });
});
