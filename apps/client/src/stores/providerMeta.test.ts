import assert from "node:assert/strict";
import { test } from "node:test";
import type { McpServer, ProviderSnapshot } from "@suco/protocol";
import { tr, trPlural, withFallbackLocale } from "./i18n.ts";
import {
  runtimeNoticeResolved,
  runtimeRetryAction,
  hasProviderUpdateAttention,
  localVersionAction,
  providerUpdateBanner,
  summarizeProviderRefresh,
  summarizeProviderUpdateCheck,
  describeComposerPermissionIssue,
  describeMcpServer,
  describePermissionRestriction,
  describeProviderRebindBlock,
  describeUnsupportedPermission,
  fullAccessStartsNextTurn,
  formatSupportedPermissionModes,
  isProviderReadyForWork,
  isProviderRebindPending,
  isProviderUpToDate,
  providerCapabilities,
  providerHasAvailableUpdate,
  providerInstalledVersion,
  providerMcpStatusCapability,
  providerPendingSwitchDetail,
  providerPermissionChoiceModes,
  providerPermissionModes,
  providerPermissionOverride,
  providerPermissionSupport,
  providerSupportedSelectableModes,
  providerSupportsSideChat,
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

  for (const locale of ["zh-CN", "en"] as const) {
    withFallbackLocale(locale, () => {
      assert.equal(formatSupportedPermissionModes(["full"]), tr("picker.permission.full"));
      assert.equal(describePermissionRestriction("codex", all), null);
      assert.equal(
        describePermissionRestriction("grok", all),
        tr("provider.permission.onlySupported", { modes: tr("picker.permission.full") }),
      );
      assert.equal(describePermissionRestriction("readonly", all), tr("provider.permission.noneSupported"));
      assert.equal(describeUnsupportedPermission({ provider: "grok", mode: "full", snapshots: all }), null);
      assert.deepEqual(describeUnsupportedPermission({ provider: "grok", mode: "ask", snapshots: all }), {
        provider: "grok",
        message: tr("provider.permission.unsupportedWithModes", {
          name: "Grok Build",
          supported: tr("picker.permission.full"),
          current: tr("picker.permission.ask"),
        }),
      });
      assert.deepEqual(describeUnsupportedPermission({ provider: "grok", mode: "plan", snapshots: all }), {
        provider: "grok",
        message: tr("provider.permission.unsupportedSideChat", { name: "Grok Build" }),
      });
    });
  }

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
    hint: SNAPSHOTS[2]!.capabilities.mcpStatusHint,
  });
  const blankHintSnapshot: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    provider: "custom",
    capabilities: { ...SNAPSHOTS[2]!.capabilities, mcpStatus: false, mcpStatusHint: "   " },
  };
  assert.deepEqual(providerMcpStatusCapability("custom", [blankHintSnapshot]), {
    state: "unsupported",
    hint: tr("provider.mcpUnsupportedDefault"),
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
test("retry after losing a rollback response must not exchange the same pointers again", () => {
  assert.equal(runtimeRetryAction("rollback", false), "refresh");
  assert.equal(runtimeRetryAction("rollback", true), "refresh");
  assert.equal(runtimeRetryAction("update", true), "refresh");
  assert.equal(runtimeRetryAction("install", false), "install");
  assert.equal(runtimeRetryAction("login", false), "login");
});
const readyStatus = (version: string): ProviderSnapshot["status"] => ({
  state: "ready",
  version,
  executable: "/usr/local/bin/cli",
  account: { label: null, plan: null, billing: "subscription" },
});

test("summarizeProviderUpdateCheck and summarizeProviderRefresh surface errors and avoid false up-to-date on unverified versions", () => {
  const confirmedCurrent: ProviderSnapshot = {
    ...SNAPSHOTS[0]!,
    status: readyStatus("2.1.80"),
    update: { latestVersion: "2.1.80", hasUpdate: false, canUpdate: false, checkedAt: 1, error: null },
  };
  const statusError: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: { state: "error", message: "spawn EACCES", at: 1 },
    update: null,
  };
  const updateError: ProviderSnapshot = {
    ...SNAPSHOTS[2]!,
    status: readyStatus("1.0.0"),
    update: { latestVersion: null, hasUpdate: false, canUpdate: false, checkedAt: 1, error: "network timeout" },
  };
  const unverifiedNoVersion: ProviderSnapshot = {
    ...SNAPSHOTS[1]!,
    status: { state: "not_installed", message: "missing" },
    update: null,
  };
  const unverifiedNoUpdate: ProviderSnapshot = { ...SNAPSHOTS[1]!, status: readyStatus("0.179.0"), update: null };

  assert.equal(summarizeProviderRefresh(statusError).tone, "error");
  assert.ok(summarizeProviderRefresh(statusError).message.includes("spawn EACCES"));
  assert.equal(summarizeProviderRefresh(confirmedCurrent).tone, undefined);

  assert.equal(summarizeProviderUpdateCheck([confirmedCurrent, statusError], []).tone, "error");
  assert.equal(summarizeProviderUpdateCheck([confirmedCurrent, updateError], []).tone, "error");

  const allUpToDate = summarizeProviderUpdateCheck([confirmedCurrent], []);
  assert.equal(allUpToDate.tone, undefined);
  for (const unverified of [unverifiedNoVersion, unverifiedNoUpdate]) {
    const res = summarizeProviderUpdateCheck([confirmedCurrent, unverified], []);
    assert.equal(res.tone, undefined);
    assert.ok(res.message.length > 0);
    assert.notEqual(res.message, allUpToDate.message);
  }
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

  for (const locale of ["zh-CN", "en"] as const) {
    withFallbackLocale(locale, () => {
      assert.equal(
        providerPendingSwitchDetail(caughtUpDisk),
        tr("settings.providers.pendingVersionDetail", { version: "1.6.5" }),
      );
      assert.deepEqual(summarizeProviderRefresh(caughtUpDisk), {
        message: tr("settings.providers.recheckPendingVersion", { name: "Antigravity", version: "1.6.5" }),
      });
      assert.deepEqual(summarizeProviderUpdateCheck([caughtUpDisk], []), {
        message: tr("settings.providers.checkResultPendingVersion"),
      });
      assert.deepEqual(summarizeProviderUpdateCheck([stillBehind], []), {
        message: trPlural(
          "settings.providers.checkResultUpdates.one",
          "settings.providers.checkResultUpdates.other",
          1,
        ),
      });
    });
  }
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

  for (const locale of ["zh-CN", "en"] as const) {
    withFallbackLocale(locale, () => {
      assert.equal(
        describeProviderRebindBlock("codex", [accountChanged]),
        tr("provider.rebindBlockedAccount", { name: "Codex" }),
      );
      assert.equal(
        describeProviderRebindBlock("antigravity", [sourceChanged]),
        tr("provider.rebindBlockedSource", { name: "Antigravity" }),
      );
      assert.deepEqual(summarizeProviderRefresh(accountChanged), {
        message: tr("settings.providers.recheckPendingAccount", { name: "Codex" }),
      });
      assert.deepEqual(summarizeProviderRefresh(sourceChanged), {
        message: tr("settings.providers.recheckPendingSource", { name: "Antigravity" }),
      });
      assert.deepEqual(summarizeProviderUpdateCheck([accountChanged], []), {
        message: tr("settings.providers.checkResultPendingRebind"),
      });
      assert.deepEqual(summarizeProviderUpdateCheck([sourceChanged], []), {
        message: tr("settings.providers.checkResultPendingRebind"),
      });
    });
  }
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
    assert.equal(enResult.authGuide?.title, tr("provider.mcpAuthGuide.antigravityAcpUnsupportedTitle"));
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

test("MCP offers sign-in only when actionable and directs manual authentication to settings or refresh", () => {
  withFallbackLocale("zh-CN", () => {
    const needsAuth: McpServer = { ...connectedMcp, state: "needs_auth" };
    const signedOut = describeMcpServer({ ...connectedMcp, auth: "not_logged_in" });
    assert.equal(signedOut.tooltip?.text, tr("overview.mcpConnectedTooltip.not_logged_in"));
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
    for (const auth of ["bearer_token", "unsupported", "unknown"] as const) {
      const manual = describeMcpServer({ ...needsAuth, auth });
      assert.equal(manual.login, null);
      assert.equal(manual.stateLabel, tr("overview.mcpNeedsAuthManual"));
      assert.equal(manual.note, tr(`overview.mcpNeedsAuthTooltip.${auth}`));
      assert.equal(manual.tooltip, null);
    }
    const stale = describeMcpServer({ ...needsAuth, auth: "not_logged_in", login: "refresh_failed" });
    assert.equal(stale.login, "refresh_failed");
    assert.equal(stale.stateLabel, tr("overview.mcpLoginRefreshFailed"));
    assert.equal(stale.note, null);
  });
});

test("MCP keeps failures and cancellations visible during sign-in and drops stale details when disabled", () => {
  withFallbackLocale("zh-CN", () => {
    for (const [status, labelKey] of [
      [{ state: "failed", error: "connection reset" }, "overview.mcpState.failed"],
      [{ state: "unknown", inactiveReason: "cancelled", error: null }, "overview.mcpInactive.cancelled"],
    ] as const) {
      const server: McpServer = { ...connectedMcp, ...status, auth: "not_logged_in" };
      const signIn = describeMcpServer(server);
      assert.equal(signIn.login, "sign_in");
      assert.equal(signIn.stateLabel, tr(labelKey));
      assert.equal(signIn.error, status.error);
      const stale = describeMcpServer({ ...server, login: "refresh_failed" });
      assert.equal(stale.stateLabel, tr(labelKey));
      assert.equal(stale.note, tr("overview.mcpLoginRefreshFailed"));
    }
    assert.equal(
      describeMcpServer({ ...connectedMcp, state: "unknown", inactiveReason: "not_started" }).stateLabel,
      tr("overview.mcpInactive.not_started"),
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
      {
        stateLabel: tr("overview.mcpState.disabled"),
        login: null,
        note: null,
        error: null,
        toolsError: null,
        tooltip: null,
      },
    );
  });
});
