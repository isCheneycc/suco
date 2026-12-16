import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderSnapshot, ProviderUpdateReasonCode } from "@suco/protocol";
import { withFallbackLocale } from "./i18n.ts";
import {
  applyDisabledProviderOverrides,
  enabledProviders,
  fallbackProviderName,
  formatProviderUpdateError,
  formatProviderUpdateReason,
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
  providerSkillPrefix,
  providerSupportsSkillFileReferences,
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
      skillPrefix: "/",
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
      skillPrefix: "$",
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
      skillPrefix: "/",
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
  assert.equal(providerSkillPrefix("codex", SNAPSHOTS), "$");
  assert.equal(providerSkillPrefix("claude", SNAPSHOTS), "/");
  assert.equal(providerSkillPrefix("unknown", SNAPSHOTS), "/");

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
      updateCommand: "brew upgrade codex",
      reason: "当前运行的 Codex 位于 Homebrew 目录（/opt/homebrew/bin/codex），请使用 Homebrew 更新。",
      checkedAt: 1,
      error: null,
    },
    "Codex",
  );
  assert.equal(external?.kind, "copy");
  assert.equal(external?.command, "brew upgrade codex");
  assert.ok(external?.tooltip.includes("/opt/homebrew/bin/codex"));
  assert.ok(external?.tooltip.includes("brew upgrade codex"));
  assert.equal(external?.tooltip.includes("·"), false);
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

test("formatProviderUpdateReason and formatProviderUpdateError translate all structured codes in zh-CN and en while preserving diagnostics", () => {
  const allReasonCodes: ProviderUpdateReasonCode[] = [
    "homebrew",
    "external_or_readonly",
    "not_standalone_binary",
    "not_writable_manual",
    "managed_global",
    "managed_project",
    "managed_env",
    "managed_by",
    "npm_not_found",
    "dir_not_writable_manual",
    "npm_unconfirmed",
    "npm_global_not_writable",
    "external_tool",
    "project_launcher_script",
    "not_writable_tool",
    "unsupported_path",
  ];
  for (const code of allReasonCodes) {
    const params = { path: "/opt/cli/bin/codex", manager: "pnpm" };
    const en = withFallbackLocale("en", () => formatProviderUpdateReason(code, params, "Codex", "fallback"));
    const zh = withFallbackLocale("zh-CN", () => formatProviderUpdateReason(code, params, "Codex", "fallback"));
    assert.ok(en && !en.includes("%{") && en.includes("/opt/cli/bin/codex"), `en ${code}: ${en}`);
    assert.ok(zh && !zh.includes("%{") && zh.includes("/opt/cli/bin/codex"), `zh ${code}: ${zh}`);
    assert.notEqual(en, "fallback");
    assert.notEqual(zh, "fallback");
    assert.equal(/[\u4e00-\u9fff]/.test(en), false, `en ${code} leaked Chinese: ${en}`);
  }

  // Missing required params safely falls back instead of rendering raw placeholders.
  assert.equal(
    withFallbackLocale("en", () =>
      formatProviderUpdateReason("managed_by", { path: "/p" }, "Codex", "legacy fallback"),
    ),
    "legacy fallback",
  );

  // providerInlineUpdateAction uses localized reason in both tooltip and action.reason.
  const action = withFallbackLocale("en", () =>
    providerInlineUpdateAction(
      {
        latestVersion: "0.200.0",
        hasUpdate: true,
        canUpdate: false,
        updateCommand: "brew upgrade codex",
        reason: "当前运行的 Codex 位于 Homebrew 目录（/opt/homebrew/bin/codex），请使用 Homebrew 更新。",
        reasonCode: "homebrew",
        reasonParams: { path: "/opt/homebrew/bin/codex" },
        checkedAt: 1,
        error: null,
      },
      "Codex",
    ),
  );
  assert.equal(action?.kind, "copy");
  assert.ok(action?.kind === "copy" && action.reason?.includes("Homebrew directory (/opt/homebrew/bin/codex)"));
  assert.equal(/[\u4e00-\u9fff]/.test(action?.tooltip ?? ""), false);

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

test("V4: providerSupportsSkillFileReferences returns true only when declared by adapter capability (excludes Claude Code)", () => {
  const withAgy: ProviderSnapshot[] = [
    ...SNAPSHOTS,
    {
      ...SNAPSHOTS[2]!,
      provider: "antigravity",
      displayName: "Antigravity",
      capabilities: {
        ...SNAPSHOTS[2]!.capabilities,
        skillPrefix: "/",
        skillPosition: "leading",
        skillFileReferences: true,
      },
    },
  ];
  assert.equal(providerSupportsSkillFileReferences("antigravity", withAgy), true);
  assert.equal(providerSupportsSkillFileReferences("claude", withAgy), false);
  assert.equal(providerSupportsSkillFileReferences("codex", withAgy), false);
  assert.equal(providerSupportsSkillFileReferences("unknown", withAgy), false);
  assert.equal(providerSupportsSkillFileReferences("antigravity", null), false);
});
