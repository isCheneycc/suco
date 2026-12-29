import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ProviderSnapshot } from "@suco/protocol";
import { buildOnboardingHtml } from "../features/onboarding/onboardingHtml.ts";
import {
  buildOnboardingStrings,
  canStartOnboarding,
  decideFocusRecheck,
  deriveOnboardingProviders,
  escapeScriptJson,
  needsHomeProviderConnect,
  ONBOARDING_MESSAGE_MAX_BYTES,
  onboardingDismissEffect,
  parseOnboardingWebMessage,
  resolveSetupCommand,
  type OnboardingWebState,
} from "./onboarding.ts";

const DEFAULT_CAPABILITIES: ProviderSnapshot["capabilities"] = {
  steer: false,
  permissionModes: [],
  contextBreakdown: false,
  promptSuggestions: false,
  ultracode: false,
  directGoalClear: false,
  accent: "foreground",
  mcpStatus: true,
};

function snapshot(
  provider: string,
  displayName: string,
  status: ProviderSnapshot["status"],
  setup: ProviderSnapshot["setup"] = {
    install: `install ${provider}`,
    login: `login ${provider}`,
    upgrade: `upgrade ${provider}`,
  },
): ProviderSnapshot {
  return {
    provider,
    displayName,
    setup,
    status,
    models: null,
    commands: null,
    plugins: null,
    discoveryError: null,
    quota: null,
    capabilities: DEFAULT_CAPABILITIES,
    updatedAt: 1,
  };
}

describe("parseOnboardingWebMessage", () => {
  const nonce = "a".repeat(48);

  test("accepts strictly typed enum actions with matching nonce", () => {
    for (const msg of [
      { nonce, type: "ready" },
      { nonce, type: "step", step: 2 },
      { nonce, type: "complete" },
      { nonce, type: "later" },
      { nonce, type: "close" },
      { nonce, type: "recheck" },
      { nonce, type: "recheckProvider", provider: "codex" },
      { nonce, type: "providerSetup", provider: "grok", action: "login" },
      { nonce, type: "copySetup", provider: "codex", requestId: "c1" },
      { nonce, type: "copySetup", provider: "antigravity", requestId: "c2" },
      { nonce, type: "copySetup", provider: "grok", requestId: "c3" },
      { nonce, type: "pageError", message: "boom" },
    ]) {
      assert.deepEqual(parseOnboardingWebMessage(JSON.stringify(msg), nonce), msg);
    }
  });

  test("rejects wrong nonce, unknown actions, extra keys, invalid provider ids, and oversized payloads", () => {
    const cases = [
      JSON.stringify({ nonce: "b".repeat(48), type: "ready" }),
      JSON.stringify({ nonce, type: "unknownAction" }),
      JSON.stringify({ nonce, type: "step", step: 3 }),
      JSON.stringify({ nonce, type: "complete", extra: true }),
      JSON.stringify({ nonce, type: "copySetup", provider: "codex" }),
      JSON.stringify({ nonce, type: "copySetup", provider: "codex", requestId: "" }),
      JSON.stringify({ nonce, type: "copySetup", provider: "INVALID SPACE", requestId: "c1" }),
      JSON.stringify({ nonce, type: "copySetup", text: "rm -rf /" }),
      JSON.stringify({ nonce, type: "pageError", message: "x".repeat(513) }),
      "not-json",
      "x".repeat(ONBOARDING_MESSAGE_MAX_BYTES + 1),
    ];
    for (const raw of cases) {
      assert.equal(parseOnboardingWebMessage(raw, nonce), null, `should reject: ${raw.slice(0, 60)}`);
    }
    assert.equal(parseOnboardingWebMessage(JSON.stringify({ nonce, type: "ready" }), ""), null);
  });
});

describe("deriveOnboardingProviders & canStartOnboarding", () => {
  test("distinguishes loading (null) from empty ([]) and blocks start until at least one enabled provider is ready", () => {
    const loading = deriveOnboardingProviders(null);
    assert.equal(loading.loaded, false);
    assert.equal(loading.hasReady, false);
    assert.equal(loading.checkingAny, true);
    assert.equal(canStartOnboarding(null), false);

    const empty = deriveOnboardingProviders([]);
    assert.equal(empty.loaded, true);
    assert.equal(empty.items.length, 0);
    assert.equal(empty.hasReady, false);
    assert.equal(empty.checkingAny, false);
    assert.equal(canStartOnboarding([]), false);
  });

  test("scopes onboarding strictly to Codex and Antigravity, preserves raw errors/auth messages, and handles disabled providers", () => {
    const list: ProviderSnapshot[] = [
      snapshot("claude", "Claude", {
        state: "ready",
        version: "2.1.0",
        executable: "/usr/local/bin/claude",
        account: { label: "dev@example.com", plan: "max", billing: "subscription" },
      }),
      snapshot("codex", "Codex", {
        state: "not_logged_in",
        version: "0.99.0",
        message: "Unauthorized: run codex login",
      }),
      snapshot("antigravity", "Antigravity", {
        state: "error",
        message: "EACCES: permission denied",
        at: 100,
      }),
    ];

    // Ready Claude must not appear or unlock Start in onboarding.
    const summary = deriveOnboardingProviders(list, []);
    assert.equal(summary.loaded, true);
    assert.equal(summary.hasReady, false);
    assert.equal(canStartOnboarding(list, []), false);
    assert.equal(needsHomeProviderConnect(list, []), true);
    assert.deepEqual(summary.refreshableIds, ["codex", "antigravity"]);
    assert.deepEqual(summary.nonReadyRefreshableIds, ["codex", "antigravity"]);
    // Priority order places error ahead of not_logged_in, and excludes claude.
    assert.deepEqual(
      summary.items.map((item) => item.id),
      ["antigravity", "codex"],
    );
    assert.equal(summary.summaryKind, "login");

    const byId = new Map(summary.items.map((item) => [item.id, item]));
    assert.equal(byId.get("claude"), undefined);
    assert.equal(byId.get("codex")?.state, "not_logged_in");
    assert.equal(byId.get("codex")?.detail, "Unauthorized: run codex login");
    assert.equal(byId.get("codex")?.setupCommand, "login codex");
    assert.equal(byId.get("antigravity")?.state, "error");
    assert.equal(byId.get("antigravity")?.detail, "EACCES: permission denied");
    assert.equal(byId.get("antigravity")?.setupCommand, null);

    const disabledSummary = deriveOnboardingProviders(list, ["codex", "antigravity"]);
    assert.equal(disabledSummary.summaryKind, "disabled");
    assert.deepEqual(disabledSummary.refreshableIds, []);
  });

  test("sorts ready providers first, detects install/upgrade summaries, and gates Home connect banner", () => {
    const allInstall: ProviderSnapshot[] = [
      snapshot("codex", "Codex", { state: "not_installed", message: "missing" }),
      snapshot("antigravity", "Antigravity", { state: "not_installed", message: "missing" }),
    ];
    const installSummary = deriveOnboardingProviders(allInstall);
    assert.equal(installSummary.summaryKind, "install");
    assert.equal(needsHomeProviderConnect(allInstall), true);

    const checkingOnly: ProviderSnapshot[] = [
      snapshot("codex", "Codex", { state: "checking" }),
      snapshot("antigravity", "Antigravity", { state: "checking" }),
    ];
    assert.equal(needsHomeProviderConnect(checkingOnly), false);

    const oneReady: ProviderSnapshot[] = [
      snapshot("codex", "Codex", { state: "not_installed", message: "missing" }),
      snapshot("antigravity", "Antigravity", {
        state: "ready",
        version: "1.0.0",
        executable: "/usr/local/bin/agy",
        account: { label: "dev@example.com", plan: null, billing: "subscription" },
      }),
    ];
    const readySummary = deriveOnboardingProviders(oneReady);
    assert.equal(readySummary.summaryKind, "ready");
    assert.equal(readySummary.hasReady, true);
    assert.deepEqual(
      readySummary.items.map((item) => item.id),
      ["antigravity", "codex"],
    );
    assert.deepEqual(readySummary.nonReadyRefreshableIds, ["codex"]);
    assert.equal(canStartOnboarding(oneReady), true);
    assert.equal(needsHomeProviderConnect(oneReady), false);

    const tooOld: ProviderSnapshot[] = [
      snapshot("codex", "Codex", {
        state: "version_too_old",
        version: "0.1.0",
        minimum: "1.0.0",
        executable: "/usr/local/bin/codex",
      }),
    ];
    const oldSummary = deriveOnboardingProviders(tooOld);
    assert.equal(oldSummary.summaryKind, "upgrade");
    assert.equal(oldSummary.items[0]?.setupCommand, "upgrade codex");
  });

  test("includes Grok Build in onboarding providers, unlocks Start when Grok is ready, and resolves icon and setup commands", () => {
    const grokReady: ProviderSnapshot[] = [
      snapshot("codex", "Codex", { state: "not_installed", message: "missing" }),
      snapshot("antigravity", "Antigravity", { state: "not_installed", message: "missing" }),
      snapshot("grok", "Grok Build", {
        state: "ready",
        version: "2.0.25",
        executable: "/usr/local/bin/grok",
        account: { label: "dev@x.ai", plan: null, billing: "unknown" },
      }),
    ];
    const summary = deriveOnboardingProviders(grokReady, []);
    assert.equal(summary.hasReady, true);
    assert.equal(canStartOnboarding(grokReady, []), true);
    assert.equal(needsHomeProviderConnect(grokReady, []), false);
    assert.equal(summary.items[0]?.id, "grok");
    assert.equal(summary.items[0]?.name, "Grok Build");
    assert.equal(summary.items[0]?.icon, "grok");

    const grokLogin = [
      snapshot("grok", "Grok Build", { state: "not_logged_in", version: "2.0.25", message: "Grok login required" }),
    ];
    assert.equal(resolveSetupCommand(grokLogin, "grok"), "login grok");
    assert.equal(resolveSetupCommand(grokLogin, "grok", ["grok"]), null);
  });

  test("overlays active recheck state and preserves RPC refresh failures", () => {
    const readyCodex = snapshot("codex", "Codex", {
      state: "ready",
      version: "1.2.3",
      executable: "/usr/local/bin/codex",
      account: { label: null, plan: null, billing: "unknown" },
    });

    const checking = deriveOnboardingProviders([readyCodex], [], new Set(["codex"]));
    assert.equal(checking.checkingAny, true);
    assert.equal(checking.hasReady, false);
    assert.equal(checking.items[0]?.state, "checking");

    const failed = deriveOnboardingProviders(
      [readyCodex],
      [],
      new Set(),
      new Map([["codex", { message: "Host RPC timeout", snapshotUpdatedAt: readyCodex.updatedAt }]]),
    );
    assert.equal(failed.hasReady, false);
    assert.equal(failed.items[0]?.state, "error");
    assert.equal(failed.items[0]?.detail, "Host RPC timeout");
  });

  test("R1-1: clears stale refresh error once a newer ready snapshot arrives after reconnect", () => {
    const olderCodex = snapshot("codex", "Codex", {
      state: "not_logged_in",
      version: "1.2.3",
      message: "sign in",
    });
    const newerReadyCodex: ProviderSnapshot = {
      ...snapshot("codex", "Codex", {
        state: "ready",
        version: "1.2.3",
        executable: "/usr/local/bin/codex",
        account: { label: "dev@example.com", plan: "pro", billing: "subscription" },
      }),
      updatedAt: olderCodex.updatedAt + 100,
    };

    const recovered = deriveOnboardingProviders(
      [newerReadyCodex],
      [],
      new Set(),
      new Map([
        ["codex", { message: "Host disconnected", snapshotUpdatedAt: olderCodex.updatedAt, connectionGeneration: 1 }],
      ]),
      1,
    );
    assert.equal(recovered.hasReady, true);
    assert.equal(recovered.items[0]?.state, "ready");
    assert.equal(recovered.items[0]?.detail, null);

    // Reconnect bumps connectionGeneration even if updatedAt happens to match: stale disconnect error must clear.
    const sameTsReadyCodex: ProviderSnapshot = {
      ...newerReadyCodex,
      updatedAt: olderCodex.updatedAt,
    };
    const reconnected = deriveOnboardingProviders(
      [sameTsReadyCodex],
      [],
      new Set(),
      new Map([
        ["codex", { message: "Host disconnected", snapshotUpdatedAt: olderCodex.updatedAt, connectionGeneration: 1 }],
      ]),
      2,
    );
    assert.equal(reconnected.hasReady, true);
    assert.equal(reconnected.items[0]?.state, "ready");

    // Same connection generation & unchanged snapshot keeps the real refresh failure visible.
    const stillFailed = deriveOnboardingProviders(
      [sameTsReadyCodex],
      [],
      new Set(),
      new Map([
        ["codex", { message: "CLI timed out", snapshotUpdatedAt: olderCodex.updatedAt, connectionGeneration: 2 }],
      ]),
      2,
    );
    assert.equal(stillFailed.hasReady, false);
    assert.equal(stillFailed.items[0]?.state, "error");
    assert.equal(stillFailed.items[0]?.detail, "CLI timed out");
  });

  test("resolveSetupCommand only returns trusted setup commands for actionable enabled onboarding providers", () => {
    const list: ProviderSnapshot[] = [
      snapshot("claude", "Claude", { state: "not_installed", message: "missing" }),
      snapshot("codex", "Codex", { state: "not_logged_in", version: "1.0.0", message: "sign in" }),
      snapshot("antigravity", "Antigravity", { state: "not_installed", message: "missing" }),
    ];
    assert.equal(resolveSetupCommand(list, "claude"), null);
    assert.equal(resolveSetupCommand(list, "codex"), "login codex");
    assert.equal(resolveSetupCommand(list, "antigravity"), "install antigravity");
    assert.equal(resolveSetupCommand(list, "codex", ["codex"]), null);
    assert.equal(resolveSetupCommand(list, "unknown"), null);
  });

  test("R2-2: offline Host overrides stale ready snapshots, blocks Start, and recovers on reconnect", () => {
    const readyList: ProviderSnapshot[] = [
      snapshot("codex", "Codex", {
        state: "ready",
        version: "1.2.3",
        executable: "/usr/local/bin/codex",
        account: { label: "dev@example.com", plan: "pro", billing: "subscription" },
      }),
      snapshot("antigravity", "Antigravity", { state: "not_installed", message: "missing" }),
    ];

    const offline = deriveOnboardingProviders(readyList, [], new Set(), new Map(), 1, "Host disconnected");
    assert.equal(offline.summaryKind, "error");
    assert.equal(offline.hasReady, false);
    assert.equal(canStartOnboarding(readyList, [], false), false);

    // Offline before snapshots finish loading also surfaces error summary instead of checking.
    const offlineUnloaded = deriveOnboardingProviders(null, [], new Set(), new Map(), 1, "Host disconnected");
    assert.equal(offlineUnloaded.summaryKind, "error");
    assert.equal(offlineUnloaded.hasReady, false);

    // Reconnect clears offlineError and restores real ready status.
    const reconnected = deriveOnboardingProviders(readyList, [], new Set(), new Map(), 2, null);
    assert.equal(reconnected.summaryKind, "ready");
    assert.equal(reconnected.hasReady, true);
    assert.equal(canStartOnboarding(readyList, [], true), true);

    // pendingSwitch account/source blocks ready start without falsely flagging uninstalled/connect banner.
    const rebindList: ProviderSnapshot[] = [{ ...readyList[0]!, pendingSwitch: { reason: "account" } }, readyList[1]!];
    assert.equal(canStartOnboarding(rebindList, [], true), false);
    assert.equal(needsHomeProviderConnect(rebindList, []), false);
    const derivedRebind = deriveOnboardingProviders(rebindList, [], new Set(), new Map(), 2, null);
    assert.equal(derivedRebind.hasReady, false);
    assert.equal(derivedRebind.items.find((i) => i.id === "codex")?.tone, "warning");
  });
});

describe("decideFocusRecheck (R2-3)", () => {
  test("coalesces focus returns during active rechecks, enforces cooldown, and skips outside Step 3", () => {
    // Outside Step 3 or offline → skip
    assert.deepEqual(
      decideFocusRecheck({
        onConfigView: false,
        hostReady: true,
        rechecking: false,
        hasNonReadyTargets: true,
        now: 5000,
        lastAutoRecheckAt: 0,
        cooldownMs: 1500,
      }),
      { action: "skip", delayMs: 0 },
    );
    assert.deepEqual(
      decideFocusRecheck({
        onConfigView: true,
        hostReady: false,
        rechecking: true,
        hasNonReadyTargets: true,
        now: 5000,
        lastAutoRecheckAt: 0,
        cooldownMs: 1500,
      }),
      { action: "skip", delayMs: 0 },
    );

    // Focus returned while a batch is still running → defer until idle (even if currently checking)
    assert.deepEqual(
      decideFocusRecheck({
        onConfigView: true,
        hostReady: true,
        rechecking: true,
        hasNonReadyTargets: true,
        now: 5000,
        lastAutoRecheckAt: 4000,
        cooldownMs: 1500,
      }),
      { action: "defer_until_idle", delayMs: 0 },
    );

    // Batch finished inside cooldown window → schedule remaining delay
    assert.deepEqual(
      decideFocusRecheck({
        onConfigView: true,
        hostReady: true,
        rechecking: false,
        hasNonReadyTargets: true,
        now: 4600,
        lastAutoRecheckAt: 4000,
        cooldownMs: 1500,
      }),
      { action: "schedule_cooldown", delayMs: 900 },
    );

    // Batch finished after cooldown with non-ready targets → run immediately
    assert.deepEqual(
      decideFocusRecheck({
        onConfigView: true,
        hostReady: true,
        rechecking: false,
        hasNonReadyTargets: true,
        now: 5600,
        lastAutoRecheckAt: 4000,
        cooldownMs: 1500,
      }),
      { action: "run_now", delayMs: 0 },
    );

    // All providers already ready → skip
    assert.deepEqual(
      decideFocusRecheck({
        onConfigView: true,
        hostReady: true,
        rechecking: false,
        hasNonReadyTargets: false,
        now: 5600,
        lastAutoRecheckAt: 4000,
        cooldownMs: 1500,
      }),
      { action: "skip", delayMs: 0 },
    );
  });
});

describe("onboardingDismissEffect", () => {
  test("first_launch persists onboarded; replay and connect never touch onboarded", () => {
    for (const action of ["complete", "later", "close"] as const) {
      assert.deepEqual(onboardingDismissEffect("first_launch", action), {
        persistOnboarded: true,
        closeReplay: false,
      });
      assert.deepEqual(onboardingDismissEffect("replay", action), {
        persistOnboarded: false,
        closeReplay: true,
      });
      assert.deepEqual(onboardingDismissEffect("connect", action), {
        persistOnboarded: false,
        closeReplay: true,
      });
    }
  });
});

describe("buildOnboardingHtml", () => {
  test("produces self-contained local HTML with strict CSP, no T3 injections, no prototype bar, and safe JSON escaping", () => {
    const state: OnboardingWebState = {
      locale: "zh-CN",
      version: "0.1.0</script><img onerror=alert(1)>",
      mode: "first_launch",
      initialStep: 0,
      reduceMotion: false,
      safeLeft: 78,
      providersLoaded: true,
      providers: [],
      hasReady: false,
      checkingAny: false,
      canRecheck: false,
      providersError: null,
      recheckNotice: null,
      summaryKind: "install",
      summaryTitle: "连接你的第一个 Provider",
      summarySubtitle: "任选一个，安装并登录后就能开始使用。",
      strings: buildOnboardingStrings(),
    };
    const html = buildOnboardingHtml("nonce-1234567890abcdef", state);
    assert.ok(html.includes("Content-Security-Policy"));
    assert.ok(html.includes("default-src 'none'"));
    assert.ok(html.includes("--safe-left"));
    assert.equal(html.includes("t3-theme"), false);
    assert.equal(html.includes("仅作演示"), false);
    assert.equal(html.includes("模拟场景"), false);
    assert.equal(html.includes("http://"), false);
    assert.equal(html.includes("https://"), false);
    // Embedded JSON must escape `</script>` so inline script cannot break out
    assert.equal(html.includes("0.1.0</script>"), false);
    assert.ok(escapeScriptJson("</script>&").includes("\\u003c/script\\u003e\\u0026"));
    // Step 1 continuous ambient loop (live rays + animated orbital arcs) & icon-only replay button
    assert.ok(html.includes("function drawAmbient("));
    assert.ok(html.includes("function paintOrbitArcs("));
    assert.ok(html.includes("function stopEclipseLoop("));
    assert.ok(html.includes('btn("replay", ico("restart", 15), "icon-btn"'));
    // Step 2 simulated composer aligns with real Suco Composer toolbar, right-aligned ModelPicker popup, and eclipse-themed swatch artboards
    assert.equal(state.strings.demoPlaceholder, "直接说想做什么");
    assert.equal(state.strings.demoPermission, "自动");
    assert.ok(html.includes('id="i-attach"'));
    assert.ok(html.includes('id="i-at"'));
    assert.ok(html.includes('id="i-lock"'));
    assert.ok(html.includes('<symbol id="x"'));
    assert.ok(html.includes(".popup.pop-right{"));
    assert.ok(html.includes("function swatchBackdrop("));
    assert.ok(html.includes('class="sw-pri"'));
    assert.ok(html.includes('class="sw-sec"'));
  });
});
