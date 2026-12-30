import assert from "node:assert/strict";
import { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ProviderSnapshot } from "@suco/protocol";
import { deferred } from "../testing/fixtures.ts";
import { ProviderRuntimeManager } from "../runtimes/manager.ts";
import { makeTempDir } from "../temp.ts";
import type { ProcessSupervisor } from "../processes/supervisor.ts";
import { detectAntigravity, probeAntigravityVersion } from "./antigravity/cli.ts";
import { CodexAdapter } from "./codex/adapter.ts";
import { FAKE_READY, FakeAdapter } from "./fake/adapter.ts";
import { DEFAULT_UPDATE_CHECK_INTERVAL_MS, ProviderRegistry } from "./registry.ts";

const quiet = () => {};

function fakeProcessSupervisor(result: {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}): ProcessSupervisor {
  return { run: async () => result } as unknown as ProcessSupervisor;
}

test("refresh: checking → ready with discovery and quota; listeners see each step", async () => {
  const adapter = new FakeAdapter({
    discovery: {
      models: [{ id: "m", label: "M", efforts: ["low"], defaultEffort: "low", speeds: [], isDefault: true }],
      commands: [],
      plugins: null,
    },
  });
  const registry = new ProviderRegistry([Object.assign(adapter, { complete: async () => "Title" })], {
    log: quiet,
    quotaIntervalMs: 0,
  });
  assert.equal(registry.snapshot("claude")?.capabilities.titleGeneration, true);
  const seen: ProviderSnapshot["status"]["state"][] = [];
  registry.onChange((s) => seen.push(s.status.state));

  const snapshot = await registry.refresh("claude");

  assert.equal(snapshot.status.state, "ready");
  assert.equal(snapshot.models?.[0]?.id, "m");
  assert.equal(snapshot.plugins, null, "unknown stays unknown");
  assert.equal(snapshot.quota?.state, "ok");
  assert.deepEqual(seen, ["checking", "ready", "ready", "ready"]);
});

test("a provider that is not ready clears what it knew; discovery failure keeps the raw error", async () => {
  const missing = new FakeAdapter({
    status: { state: "not_installed", message: "codex was not found" },
    provider: "codex",
  });
  const broken = new FakeAdapter();
  broken.discover = async () => {
    throw new Error("initialize timed out");
  };
  const registry = new ProviderRegistry([missing, broken], { log: quiet, quotaIntervalMs: 0 });

  const codex = await registry.refresh("codex");
  assert.equal(codex.status.state, "not_installed");
  assert.equal(codex.models, null);
  assert.equal(codex.quota, null);

  const claude = await registry.refresh("claude");
  assert.equal(claude.status.state, "ready");
  assert.equal(claude.models, null);
  assert.equal(claude.discoveryError, "initialize timed out");

  // Trying again: the old failure is gone while it runs, back only if this run fails too.
  const errors: (string | null | undefined)[] = [];
  registry.onChange((s) => s.provider === "claude" && errors.push(s.discoveryError));
  await registry.refresh("claude");
  assert.deepEqual(errors, [null, null, "initialize timed out", "initialize timed out"]);
});

test("concurrent refreshes share one detection; quota pushes update the snapshot", async () => {
  const adapter = new FakeAdapter();
  const registry = new ProviderRegistry([adapter], { log: quiet, quotaIntervalMs: 0 });
  await Promise.all([registry.refresh("claude"), registry.refresh("claude")]);
  assert.equal(adapter.detectCalls, 1);

  adapter.pushQuota({ state: "unavailable", message: "rate limited", updatedAt: 5 });
  assert.deepEqual(registry.snapshot("claude")?.quota, { state: "unavailable", message: "rate limited", updatedAt: 5 });
  await registry.stop();
});

test("pluggable third-party adapter exposes displayName, setup, capabilities, registeredProviders, and merged ruleFiles", async () => {
  const gemini = new FakeAdapter({
    provider: "gemini",
    displayName: "Gemini CLI",
    setup: {
      install: "npm i -g @google/gemini-cli",
      login: "gemini auth",
      upgrade: "npm i -g @google/gemini-cli@latest",
    },
    capabilities: {
      directGoalClear: true,
      accent: "foreground",
      nativeModes: { plan: "readonly", ask: "confirm", auto: "edit", review: "review", full: "yolo" },
    },
    ruleFiles: async ({ cwd }) =>
      cwd
        ? [
            { path: `${cwd}/AGENTS.md`, scope: "project", providers: ["gemini"] },
            { path: `${cwd}/GEMINI.md`, scope: "project", providers: ["gemini"] },
          ]
        : [],
  });
  const opencode = new FakeAdapter({
    provider: "opencode",
    displayName: "OpenCode",
    ruleFiles: async ({ cwd }) =>
      cwd ? [{ path: `${cwd}/AGENTS.md`, scope: "project", providers: ["opencode"] }] : [],
  });
  const failingRules = new FakeAdapter({
    provider: "broken_rules",
    ruleFiles: async () => {
      throw new Error("permission denied");
    },
  });
  const registry = new ProviderRegistry([gemini, opencode, failingRules], { log: quiet, quotaIntervalMs: 0 });

  assert.deepEqual(registry.registeredProviders(), ["gemini", "opencode", "broken_rules"]);
  const snap = registry.snapshot("gemini");
  assert.equal(snap?.displayName, "Gemini CLI");
  assert.equal(snap?.setup?.login, "gemini auth");
  assert.equal(snap?.capabilities.directGoalClear, true);
  assert.equal(snap?.capabilities.titleGeneration, false);
  assert.equal(snap?.capabilities.nativeModes?.full, "yolo");

  const rules = await registry.ruleFiles("/repo", "/home");
  assert.deepEqual(rules, [
    { path: "/repo/AGENTS.md", scope: "project", providers: ["gemini", "opencode"] },
    { path: "/repo/GEMINI.md", scope: "project", providers: ["gemini"] },
  ]);
  await registry.stop();
});

test("onCommandsChanged updates ready snapshot, ignores non-ready, deduplicates identical lists, and unsubscribes on stop", async () => {
  const adapter = new FakeAdapter({
    provider: "antigravity",
    discovery: { models: [], commands: [], plugins: null },
  });
  const registry = new ProviderRegistry([adapter], { log: quiet, quotaIntervalMs: 0 });
  const events: ProviderSnapshot[] = [];
  registry.onChange((snapshot) => events.push(snapshot));

  const planCmd = {
    name: "plan",
    description: "Plan carefully",
    argumentHint: null,
    kind: "command" as const,
    source: "antigravity",
  };
  const reviewCmd = {
    name: "review",
    description: "Review changes",
    argumentHint: "<scope>",
    kind: "command" as const,
    source: "antigravity",
  };

  // Before ready (status is "checking"): ignored and emits nothing.
  adapter.pushCommands([planCmd]);
  assert.equal(registry.snapshot("antigravity")?.commands, null);
  assert.equal(events.length, 0);

  await registry.refresh("antigravity");
  events.length = 0;

  // Ready state: new commands update snapshot and notify listeners.
  adapter.pushCommands([planCmd]);
  assert.deepEqual(registry.snapshot("antigravity")?.commands, [planCmd]);
  assert.equal(events.length, 1);

  // Pushing an identical list is deduplicated and emits no redundant update.
  adapter.pushCommands([{ ...planCmd }]);
  assert.equal(events.length, 1);

  // Pushing a changed list updates snapshot and notifies listeners.
  adapter.pushCommands([planCmd, reviewCmd]);
  assert.deepEqual(registry.snapshot("antigravity")?.commands, [planCmd, reviewCmd]);
  assert.equal(events.length, 2);

  // After stop(): adapter pushes are unsubscribed and ignored.
  await registry.stop();
  adapter.pushCommands([reviewCmd]);
  assert.deepEqual(registry.snapshot("antigravity")?.commands, [planCmd, reviewCmd]);
  assert.equal(events.length, 2);
});

test("refresh preserves commands pushed between discover() resolving and readQuota() settling", async () => {
  const adapter = new FakeAdapter({
    provider: "antigravity",
    discovery: { models: [], commands: [], plugins: null },
  });
  let resolveQuota!: () => void;
  let discoverDone!: () => void;
  const discoverFinished = new Promise<void>((r) => {
    discoverDone = r;
  });
  adapter.discover = async () => {
    const res = { models: [], commands: [], plugins: null };
    queueMicrotask(discoverDone);
    return res;
  };
  adapter.readQuota = async () => {
    await new Promise<void>((r) => {
      resolveQuota = r;
    });
    return { state: "ok", plan: "test", windows: [], credits: null, updatedAt: 1 };
  };

  const registry = new ProviderRegistry([adapter], { log: quiet, quotaIntervalMs: 0 });
  const planCmd = {
    name: "plan",
    description: "Plan carefully",
    argumentHint: null,
    kind: "command" as const,
    source: "antigravity",
  };

  // Case 1: discover() finishes with [] first, then ACP pushes [plan], then readQuota() settles.
  const refreshPromise = registry.refresh("antigravity");
  await discoverFinished;
  adapter.pushCommands([planCmd]);
  assert.deepEqual(registry.snapshot("antigravity")?.commands, [planCmd]);
  resolveQuota();
  const snap1 = await refreshPromise;
  assert.deepEqual(snap1.commands, [planCmd]);

  // Case 2: subsequent refresh where snapshot already has [plan], discover() returns stale [],
  // and ACP pushes [plan] (identical to pre-refresh snapshot) before readQuota() settles.
  let resolveQuota2!: () => void;
  let discoverDone2!: () => void;
  const discoverFinished2 = new Promise<void>((r) => {
    discoverDone2 = r;
  });
  adapter.discover = async () => {
    const res = { models: [], commands: [], plugins: null };
    queueMicrotask(discoverDone2);
    return res;
  };
  adapter.readQuota = async () => {
    await new Promise<void>((r) => {
      resolveQuota2 = r;
    });
    return { state: "ok", plan: "test", windows: [], credits: null, updatedAt: 2 };
  };

  const refreshPromise2 = registry.refresh("antigravity");
  await discoverFinished2;
  adapter.pushCommands([planCmd]);
  resolveQuota2();
  const snap2 = await refreshPromise2;
  assert.deepEqual(snap2.commands, [planCmd]);
  await registry.stop();
});

test("disabled providers skip start detection and quota polling, close idle adapter, and refresh when re-enabled", async () => {
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  let agyClosed = 0;
  const origClose = agy.close.bind(agy);
  agy.close = async () => {
    agyClosed++;
    await origClose();
  };
  const registry = new ProviderRegistry([codex, agy], {
    log: quiet,
    quotaIntervalMs: 0,
    disabledProviders: ["codex"],
  });
  registry.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(codex.detectCalls, 0, "disabled provider is not detected at start");
  assert.equal(agy.detectCalls, 1, "enabled provider is detected at start");
  assert.equal(registry.isDisabled("codex"), true);
  assert.match(registry.disabledError("codex"), /Codex 已在设置中停用/);

  // Refreshing a disabled provider does not invoke detect().
  await registry.refresh("codex");
  assert.equal(codex.detectCalls, 0);

  // Disabling antigravity closes its adapter; re-enabling codex triggers refresh.
  await registry.setDisabledProviders(["antigravity"]);
  assert.equal(agyClosed, 1);
  assert.equal(registry.isDisabled("antigravity"), true);
  assert.equal(registry.isDisabled("codex"), false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(codex.detectCalls, 1, "re-enabled provider refreshes immediately");

  await registry.stop();
});

test("checkUpdates and updateProvider guard active turns, concurrency, and refresh version after update", async () => {
  let version = "0.175.0";
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => ({
    state: "ready",
    version,
    executable: "/Users/me/.local/bin/codex",
    account: { label: null, plan: null, billing: "subscription" },
  });
  let closedSessions = 0;
  let closedAdapter = 0;
  const origClose = codex.close.bind(codex);
  codex.close = async () => {
    closedAdapter++;
    await origClose();
  };
  const updater = {
    check: async (_p: string, currentVersion: string | null) => ({
      latestVersion: "0.177.0",
      hasUpdate: currentVersion !== "0.177.0",
      canUpdate: true,
      installKind: "npm-prefix" as const,
      reason: null,
      checkedAt: 100,
      error: null,
    }),
    runUpdate: async (_provider: string, tx: import("../runtimes/contract.ts").RuntimeTransaction) => {
      await tx.drain();
      version = "0.177.0";
    },
  };
  const registry = new ProviderRegistry([codex], { log: quiet, quotaIntervalMs: 0, updater });
  const checked = await registry.checkUpdates("codex");
  assert.equal(checked[0]?.update?.hasUpdate, true);
  assert.equal(checked[0]?.update?.latestVersion, "0.177.0");

  // Refuses when active turns exist on this provider.
  await assert.rejects(
    registry.updateProvider("codex", { activeTurns: () => 2, closeIdleSessions: async () => {} }),
    /当前有 2 个使用 Codex 的会话正在运行/,
  );

  // Succeeds when idle, closes idle sessions + adapter, runs update, refreshes version, and clears hasUpdate.
  const result = await registry.updateProvider("codex", {
    activeTurns: () => 0,
    closeIdleSessions: async () => {
      closedSessions++;
    },
  });
  assert.equal(closedSessions, 1);
  assert.equal(closedAdapter, 1);
  assert.equal(result.previousVersion, "0.175.0");
  assert.equal(result.currentVersion, "0.177.0");
  assert.equal(result.snapshot.update?.hasUpdate, false);

  await registry.stop();
});

test("refresh pushes models as soon as discover() settles without waiting for a slow readQuota()", async () => {
  const adapter = new FakeAdapter({
    provider: "antigravity",
    displayName: "Antigravity",
    discovery: {
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          efforts: ["high"],
          defaultEffort: "high",
          speeds: [],
          isDefault: true,
        },
      ],
      commands: [],
      plugins: null,
    },
  });
  let resolveQuota!: () => void;
  adapter.readQuota = async () => {
    await new Promise<void>((r) => {
      resolveQuota = r;
    });
    return { state: "ok", plan: "pro", windows: [], credits: null, updatedAt: 42 };
  };

  const registry = new ProviderRegistry([adapter], { log: quiet, quotaIntervalMs: 0 });
  const pushed: ProviderSnapshot[] = [];
  registry.onChange((s) => pushed.push(s));

  const pending = registry.refresh("antigravity");
  // Wait a microtask turn for detect() and discover() to settle while readQuota() stays pending.
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(
    registry.snapshot("antigravity")?.models?.[0]?.id,
    "gemini-4-neon",
    "models pushed before quota settles",
  );
  assert.equal(registry.snapshot("antigravity")?.quota, null, "quota still pending");
  assert.ok(pushed.some((s) => s.models?.[0]?.id === "gemini-4-neon" && s.quota === null));

  resolveQuota();
  const final = await pending;
  assert.equal(final.quota?.state, "ok");
  await registry.stop();
});

test("stale checkUpdates never overwrites a newer updateProvider result, and updateProvider holds updating lock (R1-2, R1-9)", async () => {
  let version = "0.175.0";
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => ({
    state: "ready",
    version,
    executable: "/Users/me/.local/bin/codex",
    account: { label: null, plan: null, billing: "subscription" },
  });

  let releaseOldCheck!: () => void;
  let checkCount = 0;
  let updatingDuringDrain = false;
  const updater = {
    check: async (_p: string, currentVersion: string | null) => {
      const idx = ++checkCount;
      if (idx === 1) {
        await new Promise<void>((r) => {
          releaseOldCheck = r;
        });
      }
      return {
        latestVersion: "0.177.0",
        hasUpdate: currentVersion !== "0.177.0",
        canUpdate: true,
        installKind: "npm-prefix" as const,
        reason: null,
        checkedAt: idx * 100,
        error: null,
      };
    },
    runUpdate: async (_provider: string, tx: import("../runtimes/contract.ts").RuntimeTransaction) => {
      await tx.drain();
      version = "0.177.0";
    },
  };
  const registry = new ProviderRegistry([codex], { log: quiet, quotaIntervalMs: 0, updater });
  await registry.refresh("codex");

  // Start a slow checkUpdates (idx=1, sees 0.175.0), then run updateProvider while it is in flight.
  const oldCheck = registry.checkUpdates("codex");
  await new Promise((r) => setTimeout(r, 15));

  const updated = await registry.updateProvider("codex", {
    activeTurns: () => 0,
    closeIdleSessions: async () => {
      updatingDuringDrain = registry.isUpdating("codex");
    },
  });
  assert.equal(updatingDuringDrain, true, "updating lock held synchronously during drain");
  assert.equal(registry.isUpdating("codex"), false, "lock released after update");
  assert.equal(updated.snapshot.update?.hasUpdate, false);

  // Now let the stale first checkUpdates resolve: it must NOT overwrite hasUpdate back to true!
  releaseOldCheck();
  await oldCheck;
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, false, "stale checkUpdates discarded");
  await registry.stop();
});

test("disabling while detect() is in flight waits for detect() to exit and closes the adapter (R1-3)", async () => {
  let releaseDetect!: () => void;
  let closed = 0;
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => {
    await new Promise<void>((r) => {
      releaseDetect = r;
    });
    return {
      state: "ready",
      version: "0.175.0",
      executable: "/Users/me/.local/bin/codex",
      account: { label: null, plan: null, billing: "subscription" },
    };
  };
  const origClose = codex.close.bind(codex);
  codex.close = async () => {
    closed++;
    await origClose();
  };

  const registry = new ProviderRegistry([codex], { log: quiet, quotaIntervalMs: 0 });
  const refreshing = registry.refresh("codex");
  await new Promise((r) => setTimeout(r, 10));
  const disabling = registry.setDisabledProviders(["codex"]);
  assert.equal(closed, 0, "waits for in-flight detect() to exit before closing");
  releaseDetect();
  await Promise.all([refreshing, disabling]);
  assert.equal(closed, 1, "closed after detect() exited");
  await registry.stop();
});

test("rejected updateProvider during in-flight refresh never leaves snapshot stuck in checking (R2-1)", async () => {
  let releaseDetect!: () => void;
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => {
    await new Promise<void>((r) => {
      releaseDetect = r;
    });
    return {
      state: "ready",
      version: "0.175.0",
      executable: "/Users/me/.local/bin/codex",
      account: { label: null, plan: null, billing: "subscription" },
    };
  };
  const updater = {
    check: async () => ({ latestVersion: "0.177.0", hasUpdate: true, canUpdate: true, checkedAt: 1, error: null }),
    runUpdate: async () => {},
  };
  const registry = new ProviderRegistry([codex], { log: quiet, quotaIntervalMs: 0, updater });
  const refreshing = registry.refresh("codex");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(registry.snapshot("codex")?.status.state, "checking");

  await assert.rejects(
    registry.updateProvider("codex", { activeTurns: () => 1, closeIdleSessions: async () => {} }),
    /正在运行/,
  );

  releaseDetect();
  const final = await refreshing;
  assert.equal(final.status.state, "ready", "in-flight refresh still completes cleanly");
  assert.equal(registry.snapshot("codex")?.status.state, "ready");
  await registry.stop();
});

test("ordinary refresh clears stale update info when local version or executable changes (R2-4)", async () => {
  let version = "0.175.0";
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => ({
    state: "ready",
    version,
    executable: "/Users/me/.local/bin/codex",
    account: { label: null, plan: null, billing: "subscription" },
  });
  const updater = {
    check: async () => ({
      latestVersion: "0.177.0",
      hasUpdate: version !== "0.177.0",
      canUpdate: true,
      checkedAt: 1,
      error: null,
    }),
    runUpdate: async () => {},
  };
  const registry = new ProviderRegistry([codex], { log: quiet, quotaIntervalMs: 0, updater });
  await registry.checkUpdates("codex");
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, true);

  // User upgrades externally in terminal, then refreshes provider.
  version = "0.177.0";
  await registry.refresh("codex");
  assert.equal(registry.snapshot("codex")?.update, null, "stale update cleared after version changed");
  await registry.stop();
});

test("autoCheckUpdates runs quiet check after detect without blocking discover/quota, covers installed states only, and re-checks on install change", async () => {
  assert.equal(DEFAULT_UPDATE_CHECK_INTERVAL_MS, 3 * 60 * 60 * 1000);

  let version = "0.175.0";
  let resolveQuota!: () => void;
  let resolveDiscover!: () => void;
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => ({
    state: "ready",
    version,
    executable: "/usr/local/bin/codex",
    account: { label: null, plan: null, billing: "subscription" },
  });
  codex.discover = async () => {
    await new Promise<void>((r) => {
      resolveDiscover = r;
    });
    return { models: [], commands: [], plugins: null };
  };
  codex.readQuota = async () => {
    await new Promise<void>((r) => {
      resolveQuota = r;
    });
    return { state: "ok", plan: "pro", windows: [], credits: null, updatedAt: 1 };
  };

  const notLoggedIn = new FakeAdapter({
    provider: "antigravity",
    displayName: "Antigravity",
    status: { state: "not_logged_in", version: "1.8.0", message: "run agy login" },
  });
  const tooOld = new FakeAdapter({
    provider: "oldcli",
    displayName: "OldCLI",
    status: { state: "version_too_old", version: "0.1.0", minimum: "1.0.0", executable: "/usr/local/bin/oldcli" },
  });
  const missing = new FakeAdapter({
    provider: "missing",
    displayName: "Missing",
    status: { state: "not_installed", message: "not found" },
  });
  const broken = new FakeAdapter({
    provider: "broken",
    displayName: "Broken",
    status: { state: "error", message: "boom", at: 1 },
  });

  const checkedCalls: Array<{ provider: string; version: string | null }> = [];
  const updater = {
    check: async (provider: string, currentVersion: string | null) => {
      checkedCalls.push({ provider, version: currentVersion });
      return {
        latestVersion: "9.9.9",
        hasUpdate: currentVersion !== "9.9.9",
        canUpdate: true,
        checkedAt: 100,
        error: null,
      };
    },
    runUpdate: async () => {},
  };

  const registry = new ProviderRegistry([codex, notLoggedIn, tooOld, missing, broken], {
    log: quiet,
    quotaIntervalMs: 0,
    autoCheckUpdates: true,
    updateCheckIntervalMs: 0,
    updater,
  });

  // Start refresh on codex: quiet update check settles right after detect() even while discover() & readQuota() stay pending.
  const codexRefresh = registry.refresh("codex");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, true, "quiet check settled before discover/quota");
  assert.equal(registry.snapshot("codex")?.quota, null, "quota still pending");
  resolveDiscover();
  resolveQuota();
  await codexRefresh;

  // Installed non-ready states (not_logged_in, version_too_old) auto-check; not_installed & error do not.
  await Promise.all([
    registry.refresh("antigravity"),
    registry.refresh("oldcli"),
    registry.refresh("missing"),
    registry.refresh("broken"),
  ]);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(registry.snapshot("antigravity")?.update?.hasUpdate, true);
  assert.equal(registry.snapshot("oldcli")?.update?.hasUpdate, true);
  assert.equal(registry.snapshot("missing")?.update, null);
  assert.equal(registry.snapshot("broken")?.update, null);
  assert.deepEqual(checkedCalls.map((c) => c.provider).toSorted(), ["antigravity", "codex", "oldcli"]);

  // Repeated refresh with unchanged version/executable does NOT re-trigger auto-check.
  codex.discover = async () => ({ models: [], commands: [], plugins: null });
  codex.readQuota = async () => ({ state: "ok", plan: "pro", windows: [], credits: null, updatedAt: 2 });
  await registry.refresh("codex");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(checkedCalls.filter((c) => c.provider === "codex").length, 1);

  // Version changes -> refresh clears stale update and triggers a fresh quiet auto-check.
  version = "9.9.9";
  await registry.refresh("codex");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(checkedCalls.filter((c) => c.provider === "codex").length, 2);
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, false);

  await registry.stop();
});

test("quiet update check deduplicates concurrent calls, upgrades error reporting for manual checkUpdates, and preserves valid hasUpdate on background errors", async () => {
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => ({
    state: "ready",
    version: "0.175.0",
    executable: "/usr/local/bin/codex",
    account: { label: null, plan: null, billing: "subscription" },
  });

  let nextResult: { hasUpdate: boolean; latestVersion: string | null; error: string | null } = {
    hasUpdate: false,
    latestVersion: null,
    error: "offline",
  };
  let calls = 0;
  const updater = {
    check: async () => {
      calls++;
      return {
        latestVersion: nextResult.latestVersion,
        hasUpdate: nextResult.hasUpdate,
        canUpdate: true,
        checkedAt: calls,
        error: nextResult.error,
      };
    },
    runUpdate: async () => {},
  };

  const registry = new ProviderRegistry([codex], {
    log: quiet,
    quotaIntervalMs: 0,
    autoCheckUpdates: false,
    updater,
  });
  await registry.refresh("codex");

  // 1. Quiet error when snapshot.update is null: leaves update null (no error banner on main UI).
  await registry.checkUpdateQuiet("codex");
  assert.equal(registry.snapshot("codex")?.update, null);

  // 2. Quiet check finds update -> snapshot records hasUpdate: true.
  nextResult = { hasUpdate: true, latestVersion: "0.178.0", error: null };
  await registry.checkUpdateQuiet("codex");
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, true);
  assert.equal(registry.snapshot("codex")?.update?.latestVersion, "0.178.0");

  // 3. Subsequent quiet check fails -> preserves previously confirmed hasUpdate: true!
  nextResult = { hasUpdate: false, latestVersion: null, error: "ETIMEDOUT" };
  await registry.checkUpdateQuiet("codex");
  assert.equal(
    registry.snapshot("codex")?.update?.hasUpdate,
    true,
    "transient quiet error never wipes valid hasUpdate",
  );
  assert.equal(registry.snapshot("codex")?.update?.error, null);

  // 4. Concurrent quiet calls share one updater.check().
  let releasePending!: () => void;
  let pendingCount = 0;
  updater.check = async () => {
    pendingCount++;
    await new Promise<void>((r) => {
      releasePending = r;
    });
    return { latestVersion: "0.179.0", hasUpdate: true, canUpdate: true, checkedAt: 99, error: null };
  };
  const q1 = registry.checkUpdateQuiet("codex");
  const q2 = registry.checkUpdateQuiet("codex");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pendingCount, 1, "concurrent quiet checks deduplicated");
  releasePending();
  await Promise.all([q1, q2]);
  assert.equal(registry.snapshot("codex")?.update?.latestVersion, "0.179.0");

  // 5. Manual checkUpdates writes error to snapshot when upstream fails.
  updater.check = async () => ({
    latestVersion: null,
    hasUpdate: false,
    canUpdate: false,
    checkedAt: 200,
    error: "HTTP 503",
  });
  await registry.checkUpdates("codex");
  assert.equal(registry.snapshot("codex")?.update?.error, "HTTP 503");

  await registry.stop();

  // 6. Manual checkUpdates joining an in-flight quiet check shares one updater call and upgrades error reporting.
  let releaseJoinedCheck!: () => void;
  let releaseJoinedQuota!: () => void;
  let joinedCalls = 0;
  const codex2 = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex2.detect = async () => ({
    state: "ready",
    version: "0.175.0",
    executable: "/usr/local/bin/codex",
    account: { label: null, plan: null, billing: "subscription" },
  });
  codex2.readQuota = async () => {
    await new Promise<void>((r) => {
      releaseJoinedQuota = r;
    });
    return { state: "ok", plan: "pro", windows: [], credits: null, updatedAt: 1 };
  };
  const joinedUpdater = {
    check: async () => {
      joinedCalls++;
      await new Promise<void>((r) => {
        releaseJoinedCheck = r;
      });
      return { latestVersion: null, hasUpdate: false, canUpdate: false, checkedAt: 300, error: "HTTP 502" };
    },
    runUpdate: async () => {},
  };
  const joinedRegistry = new ProviderRegistry([codex2], {
    log: quiet,
    quotaIntervalMs: 0,
    autoCheckUpdates: true,
    updateCheckIntervalMs: 0,
    updater: joinedUpdater,
  });
  const bootRefresh = joinedRegistry.refresh("codex");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(joinedCalls, 1, "boot refresh triggered quiet check while quota stays pending");
  const manual = joinedRegistry.checkUpdates("codex");
  releaseJoinedQuota();
  await bootRefresh;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(joinedCalls, 1, "manual checkUpdates reused in-flight quiet check without duplicate HTTP call");
  releaseJoinedCheck();
  await manual;
  assert.equal(
    joinedRegistry.snapshot("codex")?.update?.error,
    "HTTP 502",
    "upgraded reportErrors wrote manual failure to snapshot",
  );
  await joinedRegistry.stop();
});

test("periodic update timer runs quietly, skips disabled providers, discards in-flight results on disable/stop, and checks on re-enable", async () => {
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => ({
    state: "ready",
    version: "0.175.0",
    executable: "/usr/local/bin/codex",
    account: { label: null, plan: null, billing: "subscription" },
  });
  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  agy.detect = async () => ({
    state: "ready",
    version: "1.8.0",
    executable: "/usr/local/bin/agy",
    account: { label: null, plan: null, billing: "subscription" },
  });

  const checkCounts: Record<string, number> = { codex: 0, antigravity: 0 };
  let blockAgy = false;
  let releaseAgy!: () => void;
  const updater = {
    check: async (provider: string) => {
      checkCounts[provider] = (checkCounts[provider] ?? 0) + 1;
      if (provider === "antigravity" && blockAgy) {
        await new Promise<void>((r) => {
          releaseAgy = r;
        });
      }
      return {
        latestVersion: provider === "codex" ? "0.178.0" : "1.9.0",
        hasUpdate: true,
        canUpdate: true,
        checkedAt: checkCounts[provider]!,
        error: null,
      };
    },
    runUpdate: async () => {},
  };

  const registry = new ProviderRegistry([codex, agy], {
    log: quiet,
    quotaIntervalMs: 0,
    autoCheckUpdates: true,
    updateCheckIntervalMs: 30,
    disabledProviders: ["antigravity"],
    updater,
  });

  registry.start();
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(checkCounts.codex! >= 2, `periodic timer re-checked codex (${checkCounts.codex})`);
  assert.equal(checkCounts.antigravity, 0, "disabled provider is never checked at boot or by timer");
  assert.equal(registry.snapshot("codex")?.update?.latestVersion, "0.178.0");

  // Re-enable antigravity while blocking its quiet check, then disable before it settles -> result must be discarded.
  blockAgy = true;
  await registry.setDisabledProviders([]);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(checkCounts.antigravity! >= 1, "re-enabling triggered quiet check via refresh");
  await registry.setDisabledProviders(["antigravity"]);
  releaseAgy();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(registry.snapshot("antigravity")?.update, null, "in-flight result discarded after disable");

  // Re-enable again cleanly -> settles with update info.
  blockAgy = false;
  await registry.setDisabledProviders([]);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(registry.snapshot("antigravity")?.update?.latestVersion, "1.9.0");

  // Stop clears timer so no further checks occur.
  await registry.stop();
  const afterStopCodex = checkCounts.codex!;
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(checkCounts.codex, afterStopCodex, "timer stopped cleanly");
});

test("R1-1 & R2-4: quiet periodic check skips full refresh when unchanged, clears hasUpdate after full terminal upgrade, and preserves still-valid updates on offline partial upgrade", async () => {
  let localVersion = "0.175.0";
  let upstreamVersion = "0.178.0";
  let upstreamError: string | null = null;
  let probeCalls = 0;
  let detectCalls = 0;
  let discoverCalls = 0;
  let quotaCalls = 0;

  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => {
    detectCalls++;
    return {
      state: "ready",
      version: localVersion,
      executable: "/opt/homebrew/bin/codex",
      account: { label: null, plan: null, billing: "subscription" },
    };
  };
  codex.discover = async () => {
    discoverCalls++;
    return { models: [], commands: [], plugins: null };
  };
  codex.readQuota = async () => {
    quotaCalls++;
    return { state: "ok", plan: "pro", windows: [], credits: null, updatedAt: 1 };
  };
  codex.probeVersion = async () => {
    probeCalls++;
    return { state: "ok", version: localVersion, executable: "/opt/homebrew/bin/codex" };
  };

  const updater = {
    check: async (_p: string, currentVersion: string | null) => ({
      latestVersion: upstreamError ? null : upstreamVersion,
      hasUpdate: !upstreamError && currentVersion !== upstreamVersion,
      canUpdate: false,
      checkedAt: 100,
      error: upstreamError,
    }),
    runUpdate: async () => {},
  };

  const registry = new ProviderRegistry([codex], {
    log: quiet,
    quotaIntervalMs: 0,
    autoCheckUpdates: true,
    updateCheckIntervalMs: 0,
    updater,
  });

  await registry.refresh("codex");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, true);
  assert.equal(probeCalls, 0, "post-detect boot check does not re-probe --version");
  const detectAfterBoot = detectCalls;
  const discoverAfterBoot = discoverCalls;
  const quotaAfterBoot = quotaCalls;

  // Unchanged periodic check: probes --version only, zero detect/discover/quota overhead.
  await registry.checkUpdateQuiet("codex");
  assert.equal(probeCalls, 1);
  assert.equal(detectCalls, detectAfterBoot, "unchanged check does not re-run detect()");
  assert.equal(discoverCalls, discoverAfterBoot, "unchanged check does not re-run discover()");
  assert.equal(quotaCalls, quotaAfterBoot, "unchanged check does not re-run readQuota()");

  // User upgrades Codex in terminal (e.g. `brew upgrade codex`) while Suco stays running.
  localVersion = "0.178.0";
  await registry.checkUpdateQuiet("codex");
  assert.equal(probeCalls, 2, "periodic quiet check probed local CLI version");
  assert.equal(detectCalls, detectAfterBoot + 1, "changed binary triggers full refresh to keep adapter in sync");
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, false, "terminal upgrade cleared hasUpdate");
  const snapAfterUpgrade = registry.snapshot("codex");
  assert.equal(
    snapAfterUpgrade && "version" in snapAfterUpgrade.status ? snapAfterUpgrade.status.version : null,
    "0.178.0",
    "snapshot version reflects upgraded binary",
  );

  // R2-4: confirmed upstream 0.180.0; user partially upgrades 0.178.0 -> 0.179.0 on the same path, then upstream is offline.
  upstreamVersion = "0.180.0";
  await registry.checkUpdateQuiet("codex");
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, true);
  assert.equal(registry.snapshot("codex")?.update?.latestVersion, "0.180.0");

  localVersion = "0.179.0";
  upstreamError = "offline";
  await registry.checkUpdateQuiet("codex");
  assert.equal(
    registry.snapshot("codex")?.update?.hasUpdate,
    true,
    "R2-4: partial upgrade still older than 0.180.0 preserves valid update prompt offline",
  );
  assert.equal(registry.snapshot("codex")?.update?.latestVersion, "0.180.0");
  const snapPartial = registry.snapshot("codex");
  assert.equal(snapPartial && "version" in snapPartial.status ? snapPartial.status.version : null, "0.179.0");

  // Once caught up to 0.180.0 offline, stale update prompt IS cleared.
  localVersion = "0.180.0";
  await registry.checkUpdateQuiet("codex");
  assert.equal(registry.snapshot("codex")?.update, null, "caught-up upgrade clears stale hasUpdate even offline");
  const snapOffline = registry.snapshot("codex");
  assert.equal(snapOffline && "version" in snapOffline.status ? snapOffline.status.version : null, "0.180.0");

  await registry.stop();
});

test("R2-1 & R2-2: switching CLI path or downgrading below minimum runs full refresh so adapter executable and version_too_old stay accurate", async () => {
  let localVersion = "0.175.0";
  let localExec = "/usr/local/bin/codex";
  let adapterCachedExec = localExec;
  let lastCheckedExec: string | null = null;

  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => {
    adapterCachedExec = localExec;
    if (localVersion === "0.171.0") {
      return { state: "version_too_old", version: localVersion, minimum: "0.172.0", executable: localExec };
    }
    return {
      state: "ready",
      version: localVersion,
      executable: localExec,
      account: { label: null, plan: null, billing: "subscription" },
    };
  };
  codex.probeVersion = async () => ({ state: "ok", version: localVersion, executable: localExec });

  const updater = {
    check: async (_p: string, currentVersion: string | null, exec: string | null) => {
      lastCheckedExec = exec;
      return {
        latestVersion: "0.180.0",
        hasUpdate: currentVersion !== "0.180.0",
        canUpdate: exec !== "/opt/homebrew/bin/codex",
        checkedAt: 100,
        error: null,
      };
    },
    runUpdate: async () => {},
  };

  const registry = new ProviderRegistry([codex], {
    log: quiet,
    quotaIntervalMs: 0,
    autoCheckUpdates: true,
    updateCheckIntervalMs: 0,
    updater,
  });

  await registry.refresh("codex");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(adapterCachedExec, "/usr/local/bin/codex");
  assert.equal(registry.snapshot("codex")?.executable, "/usr/local/bin/codex");

  // R2-1: user switches CLI path on PATH (same version, different executable).
  localExec = "/opt/homebrew/bin/codex";
  await registry.checkUpdateQuiet("codex");
  assert.equal(adapterCachedExec, "/opt/homebrew/bin/codex", "R2-1: adapter executable updated via full detect()");
  assert.equal(registry.snapshot("codex")?.executable, "/opt/homebrew/bin/codex");
  assert.equal(lastCheckedExec, "/opt/homebrew/bin/codex");
  assert.equal(registry.snapshot("codex")?.update?.canUpdate, false, "update plan recomputed for new path");

  // R2-2: user downgrades local binary below minimum required version (0.171.0 < 0.172.0).
  localVersion = "0.171.0";
  await registry.checkUpdateQuiet("codex");
  assert.equal(
    registry.snapshot("codex")?.status.state,
    "version_too_old",
    "R2-2: downgrade transitions to version_too_old instead of leaving stale ready status",
  );
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, true);

  await registry.stop();
});

test("R2-3: probeVersion rejects non-zero exit or timeout even when stderr/stdout contains a version number", async () => {
  const binDir = makeTempDir("suco-probe-r23-");
  try {
    for (const name of ["codex", "agy"]) {
      const bin = join(binDir, name);
      writeFileSync(bin, "#!/bin/sh\nexit 0\n");
      chmodSync(bin, 0o755);
    }

    // Non-zero exit with Node.js stack trace containing v24.11.0 must NOT be parsed as CLI version.
    const crashingProcesses = fakeProcessSupervisor({
      code: 1,
      stdout: "",
      stderr: "TypeError: boom\nNode.js v24.11.0\n",
      timedOut: false,
    });
    const codexCrash = new CodexAdapter({
      processes: crashingProcesses,
      log: quiet,
      path: async () => binDir,
      clientVersion: "0.0.0-test",
    });
    const codexCrashProbe = await codexCrash.probeVersion();
    assert.equal(codexCrashProbe.state, "error");
    assert.match(codexCrashProbe.message, /Node\.js v24\.11\.0/);

    const agyCrashProbe = await probeAntigravityVersion({
      processes: crashingProcesses,
      log: quiet,
      path: async () => binDir,
      now: () => 1,
    });
    assert.equal(agyCrashProbe.state, "error");
    assert.match(agyCrashProbe.message, /Node\.js v24\.11\.0/);

    // R3-1: full detect() also rejects non-zero exit with embedded version string instead of returning ready / 24.11.0.
    const codexDetectCrash = await codexCrash.detect();
    assert.equal(codexDetectCrash.state, "error");
    assert.match(codexDetectCrash.message, /Node\.js v24\.11\.0/);
    const agyDetectCrash = await detectAntigravity({
      processes: crashingProcesses,
      log: quiet,
      path: async () => binDir,
      now: () => 1,
    });
    assert.equal(agyDetectCrash.status.state, "error");
    assert.match(agyDetectCrash.status.message, /Node\.js v24\.11\.0/);

    // Timed-out probe with partial stdout version must also return error.
    const timedOutProcesses = fakeProcessSupervisor({
      code: null,
      stdout: "codex-cli 0.175.0\n",
      stderr: "",
      timedOut: true,
    });
    const codexTimeout = new CodexAdapter({
      processes: timedOutProcesses,
      log: quiet,
      path: async () => binDir,
      clientVersion: "0.0.0-test",
    });
    assert.equal((await codexTimeout.probeVersion()).state, "error");
    assert.equal(
      (
        await probeAntigravityVersion({
          processes: timedOutProcesses,
          log: quiet,
          path: async () => binDir,
          now: () => 1,
        })
      ).state,
      "error",
    );
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
});

test("R1-2: unchanged refresh (quota refresh) during an in-flight quiet update check never drops newly found updates", async () => {
  let upstreamVersion = "0.175.0";
  let blockCheck = false;
  let releaseCheck!: () => void;
  let blockDetect = false;
  let releaseDetect!: () => void;

  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.detect = async () => {
    if (blockDetect) {
      await new Promise<void>((r) => {
        releaseDetect = r;
      });
    }
    return {
      state: "ready",
      version: "0.175.0",
      executable: "/usr/local/bin/codex",
      account: { label: null, plan: null, billing: "subscription" },
    };
  };
  const updater = {
    check: async (_p: string, currentVersion: string | null) => {
      if (blockCheck) {
        await new Promise<void>((r) => {
          releaseCheck = r;
        });
      }
      return {
        latestVersion: upstreamVersion,
        hasUpdate: currentVersion !== upstreamVersion,
        canUpdate: true,
        checkedAt: 100,
        error: null,
      };
    },
    runUpdate: async () => {},
  };

  const registry = new ProviderRegistry([codex], {
    log: quiet,
    quotaIntervalMs: 0,
    autoCheckUpdates: true,
    updateCheckIntervalMs: 0,
    updater,
  });

  // Boot check confirms up to date (`#autoChecked` is populated).
  await registry.refresh("codex");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, false);

  // Subcase A: periodic check starts and is pending; unchanged refresh (quota refresh) completes before check returns.
  upstreamVersion = "0.178.0";
  blockCheck = true;
  const periodicA = registry.checkUpdateQuiet("codex");
  await new Promise((r) => setTimeout(r, 10));
  await registry.refresh("codex");
  releaseCheck();
  await periodicA;
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, true, "Subcase A: update kept after unchanged refresh");
  assert.equal(registry.snapshot("codex")?.update?.latestVersion, "0.178.0");

  // Subcase B: periodic check resolves WHILE an unchanged refresh is momentarily in `checking` (`detect()` pending).
  upstreamVersion = "0.179.0";
  blockCheck = true;
  const periodicB = registry.checkUpdateQuiet("codex");
  await new Promise((r) => setTimeout(r, 10));
  blockDetect = true;
  const refreshB = registry.refresh("codex");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(registry.snapshot("codex")?.status.state, "checking");
  releaseCheck();
  await new Promise((r) => setTimeout(r, 10));
  releaseDetect();
  await Promise.all([periodicB, refreshB]);
  assert.equal(
    registry.snapshot("codex")?.update?.latestVersion,
    "0.179.0",
    "Subcase B: check waited out checking refresh and committed new version",
  );
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, true);

  await registry.stop();
});

test("R3-2: transient error during probe-triggered full refresh recovers via backoff and checks upstream", async (t) => {
  let localVersion = "1.8.0";
  let loginTimedOut = false;
  let upstreamChecks = 0;

  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  agy.detect = async () => {
    if (loginTimedOut) {
      return { state: "error", message: "agy login --status timed out", at: 2, transient: true };
    }
    return {
      state: "ready",
      version: localVersion,
      executable: "/usr/local/bin/agy",
      account: { label: null, plan: null, billing: "subscription" },
    };
  };
  agy.probeVersion = async () => ({ state: "ok", version: localVersion, executable: "/usr/local/bin/agy" });

  const updater = {
    check: async (_p: string, currentVersion: string | null) => {
      upstreamChecks++;
      return {
        latestVersion: "1.10.0",
        hasUpdate: currentVersion !== "1.10.0",
        canUpdate: true,
        checkedAt: upstreamChecks,
        error: null,
      };
    },
    runUpdate: async () => {},
  };

  const registry = new ProviderRegistry([agy], {
    log: quiet,
    quotaIntervalMs: 0,
    autoCheckUpdates: true,
    updateCheckIntervalMs: 0,
    updater,
  });

  await registry.refresh("antigravity");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(registry.snapshot("antigravity")?.update?.hasUpdate, true);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  // User upgrades to 1.9.0, probe succeeds, but login probe times out during full refresh -> transient error state.
  localVersion = "1.9.0";
  loginTimedOut = true;
  const checksBeforeError = upstreamChecks;
  await registry.checkUpdateQuiet("antigravity");
  assert.equal(registry.snapshot("antigravity")?.status.state, "error");
  assert.equal(registry.snapshot("antigravity")?.update, null);
  assert.equal(upstreamChecks, checksBeforeError, "does not call upstream with null version while in error state");

  // Periodic checks cannot race the recovery timer or trigger another login probe.
  loginTimedOut = false;
  await registry.checkUpdateQuiet("antigravity");
  assert.equal(registry.snapshot("antigravity")?.status.state, "error");
  t.mock.timers.tick(3_000);
  await setImmediate();
  assert.equal(registry.snapshot("antigravity")?.status.state, "ready");
  assert.equal(registry.snapshot("antigravity")?.update?.hasUpdate, true);
  assert.equal(registry.snapshot("antigravity")?.update?.latestVersion, "1.10.0");

  await registry.stop();
});

test("refreshQuota on ready provider runs only readQuota (no checking/detect/discover), deduplicates, and converts throws to unavailable", async () => {
  let detectCalls = 0;
  let discoverCalls = 0;
  let quotaCalls = 0;
  let releaseQuota: (() => void) | null = null;
  let shouldThrow = false;

  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  agy.detect = async () => {
    detectCalls++;
    return {
      state: "ready",
      version: "1.9.0",
      executable: "/usr/local/bin/agy",
      account: { label: null, plan: null, billing: "subscription" },
    };
  };
  agy.discover = async () => {
    discoverCalls++;
    return { models: [], commands: [], plugins: null };
  };
  agy.readQuota = async () => {
    quotaCalls++;
    const call = quotaCalls;
    if (releaseQuota !== null) {
      await new Promise<void>((resolve) => {
        releaseQuota = resolve;
      });
    }
    if (shouldThrow) throw new Error("quota boom");
    return {
      state: "ok",
      plan: "pro",
      windows: [{ id: "5h", durationMins: 300, usedPercent: call * 10, resetsAt: null, scope: null }],
      credits: null,
      updatedAt: call * 1_000,
    };
  };

  let clock = 5_000;
  const registry = new ProviderRegistry([agy], { log: quiet, quotaIntervalMs: 0, now: () => clock });
  await registry.refresh("antigravity");
  assert.equal(detectCalls, 1);
  assert.equal(discoverCalls, 1);
  assert.equal(quotaCalls, 1);

  const statesSeen: string[] = [];
  const unsub = registry.onChange((s) => statesSeen.push(s.status.state));

  // Concurrent refreshQuota calls deduplicate into one readQuota() and never emit checking/detect/discover.
  releaseQuota = () => {};
  const p1 = registry.refreshQuota("antigravity", { reconnectIfNotReady: true });
  const p2 = registry.refreshQuota("antigravity", { reconnectIfNotReady: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(quotaCalls, 2);
  const release = releaseQuota;
  releaseQuota = null;
  release();
  const [s1, s2] = await Promise.all([p1, p2]);
  assert.equal(detectCalls, 1, "ready refreshQuota never calls detect()");
  assert.equal(discoverCalls, 1, "ready refreshQuota never calls discover()");
  assert.equal(statesSeen.includes("checking"), false, "ready refreshQuota never switches status to checking");
  assert.equal(s1?.quota?.state, "ok");
  assert.equal(s2?.quota?.state, "ok");
  if (s1?.quota?.state === "ok") assert.equal(s1.quota.windows[0]?.usedPercent, 20);

  // Unexpected throw from readQuota() is caught and stored as unavailable.
  shouldThrow = true;
  clock = 9_000;
  const failed = await registry.refreshQuota("antigravity", { reconnectIfNotReady: true });
  assert.deepEqual(failed?.quota, { state: "unavailable", message: "quota boom", updatedAt: 9_000 });
  assert.equal(detectCalls, 1);
  assert.equal(discoverCalls, 1);

  unsub();
  await registry.stop();
});

test("refreshQuota waits only for quota stage during checking or not_logged_in recovery, not slow discover()", async () => {
  let loggedIn = true;
  let discoverSettled = false;
  let releaseDiscover!: () => void;
  let discoverGate = new Promise<void>((resolve) => {
    releaseDiscover = resolve;
  });
  let quotaSeq = 0;

  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  agy.detect = async () =>
    loggedIn
      ? {
          state: "ready",
          version: "1.9.0",
          executable: "/usr/local/bin/agy",
          account: { label: null, plan: null, billing: "subscription" },
        }
      : { state: "not_logged_in", version: "1.9.0", message: "sign in" };
  agy.discover = async () => {
    await discoverGate;
    discoverSettled = true;
    return { models: [], commands: [], plugins: null };
  };
  agy.readQuota = async () => {
    quotaSeq++;
    return { state: "ok", plan: "pro", windows: [], credits: null, updatedAt: quotaSeq * 100 };
  };

  const registry = new ProviderRegistry([agy], { log: quiet, quotaIntervalMs: 0 });

  // Case 1: Full refresh is in progress (status = checking) with a slow discover().
  const fullRefresh = registry.refresh("antigravity");
  assert.equal(registry.snapshot("antigravity")?.status.state, "checking");
  const quotaOnly = await registry.refreshQuota("antigravity", { reconnectIfNotReady: true });
  assert.equal(discoverSettled, false, "refreshQuota resolves as soon as quotaTask finishes, before slow discover()");
  assert.equal(quotaOnly?.status.state, "ready");
  assert.equal(quotaOnly?.quota?.state, "ok");
  releaseDiscover();
  await fullRefresh;
  assert.equal(discoverSettled, true);

  // Case 2: Provider becomes not_logged_in. Default refreshQuota() does not reconnect; reconnectIfNotReady does,
  // and still resolves as soon as quotaTask finishes without waiting on slow discover().
  loggedIn = false;
  await registry.refresh("antigravity");
  assert.equal(registry.snapshot("antigravity")?.status.state, "not_logged_in");

  loggedIn = true;
  const noReconnect = await registry.refreshQuota("antigravity");
  assert.equal(noReconnect?.status.state, "not_logged_in", "default refreshQuota does not reconnect");

  discoverSettled = false;
  discoverGate = new Promise<void>((resolve) => {
    releaseDiscover = resolve;
  });
  const recovered = await registry.refreshQuota("antigravity", { reconnectIfNotReady: true });
  assert.equal(discoverSettled, false, "reconnect recovery returns after quotaTask without waiting on discover()");
  assert.equal(recovered?.status.state, "ready");
  assert.equal(recovered?.quota?.state, "ok");
  releaseDiscover();
  await registry.stop();
});

test("refreshQuota skips disabled and updating providers without calling readQuota", async () => {
  let quotaCalls = 0;
  let releaseUpdate!: () => void;
  const updateGate = new Promise<void>((resolve) => {
    releaseUpdate = resolve;
  });
  const codex = new FakeAdapter({ provider: "codex", displayName: "Codex" });
  codex.readQuota = async () => {
    quotaCalls++;
    return { state: "ok", plan: "pro", windows: [], credits: null, updatedAt: quotaCalls };
  };
  const updater = {
    check: async () => ({
      latestVersion: "2.0.0",
      hasUpdate: true,
      canUpdate: true,
      checkedAt: 1,
      error: null,
    }),
    runUpdate: async (_provider: string, tx: import("../runtimes/contract.ts").RuntimeTransaction) => {
      await tx.drain();
      await updateGate;
    },
  };

  const registry = new ProviderRegistry([codex], { log: quiet, quotaIntervalMs: 0, updater });
  await registry.refresh("codex");
  const afterBoot = quotaCalls;

  await registry.setDisabledProviders(["codex"]);
  await registry.refreshQuota("codex", { reconnectIfNotReady: true });
  assert.equal(quotaCalls, afterBoot, "disabled provider skips readQuota");

  await registry.setDisabledProviders([]);
  await registry.refresh("codex");
  const beforeUpdate = quotaCalls;

  const updating = registry.updateProvider("codex", {
    activeTurns: () => 0,
    closeIdleSessions: async () => {},
  });
  await new Promise((r) => setTimeout(r, 10));
  await registry.refreshQuota("codex", { reconnectIfNotReady: true });
  assert.equal(quotaCalls, beforeUpdate, "updating provider skips readQuota");

  releaseUpdate();
  await updating;
  await registry.stop();
});

test("R1-1: full refresh superseding a hung standalone refreshQuota settles existing waiters on fresh quota and starts a new read for later clicks", async () => {
  let quotaCall = 0;
  let releaseHung!: () => void;
  const hungGate = new Promise<void>((resolve) => {
    releaseHung = resolve;
  });

  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  agy.readQuota = async () => {
    const n = ++quotaCall;
    if (n === 2) await hungGate;
    return {
      state: "ok",
      plan: "pro",
      windows: [{ id: "5h", durationMins: 300, usedPercent: n * 10, resetsAt: null, scope: null }],
      credits: null,
      updatedAt: n * 1_000,
    };
  };

  const registry = new ProviderRegistry([agy], { log: quiet, quotaIntervalMs: 0 });
  await registry.refresh("antigravity");
  assert.equal(quotaCall, 1);

  // Start standalone refreshQuota (#2) which hangs.
  const firstStandalone = registry.refreshQuota("antigravity", { reconnectIfNotReady: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(quotaCall, 2);

  // A later full refresh runs (#3) and finishes while #2 is still hanging.
  await registry.refresh("antigravity");
  assert.equal(quotaCall, 3);

  // The earlier standalone waiter settles immediately with #3's fresh quota instead of waiting on hung #2.
  const settledFirst = await firstStandalone;
  assert.equal(settledFirst?.quota?.state, "ok");
  if (settledFirst?.quota?.state === "ok") {
    assert.equal(settledFirst.quota.windows[0]?.usedPercent, 30);
  }

  // A subsequent standalone click starts a brand-new read (#4) instead of joining the stale hung #2.
  const laterStandalone = await registry.refreshQuota("antigravity", { reconnectIfNotReady: true });
  assert.equal(quotaCall, 4);
  assert.equal(laterStandalone?.quota?.state, "ok");
  if (laterStandalone?.quota?.state === "ok") {
    assert.equal(laterStandalone.quota.windows[0]?.usedPercent, 40);
  }

  // When hung #2 eventually finishes, its stale quota does not overwrite #4.
  releaseHung();
  await new Promise((r) => setTimeout(r, 10));
  const finalQuota = registry.snapshot("antigravity")?.quota;
  assert.equal(finalQuota?.state, "ok");
  if (finalQuota?.state === "ok") {
    assert.equal(finalQuota.windows[0]?.usedPercent, 40);
  }

  // Disabling a provider also immediately releases a hung standalone quota waiter.
  let releaseDisableHung!: () => void;
  const disableGate = new Promise<void>((resolve) => {
    releaseDisableHung = resolve;
  });
  agy.readQuota = async () => {
    await disableGate;
    return { state: "ok", plan: "pro", windows: [], credits: null, updatedAt: 99_000 };
  };
  const pendingDisable = registry.refreshQuota("antigravity", { reconnectIfNotReady: true });
  await registry.setDisabledProviders(["antigravity"]);
  const afterDisable = await pendingDisable;
  assert.equal(afterDisable?.provider, "antigravity");
  releaseDisableHung();
  await registry.stop();
});

test("R1-2: when a superseded standalone read finishes before the replacing full refresh's quota, the waiter stays pending until fresh quota arrives", async () => {
  let quotaCall = 0;
  let releaseOld!: () => void;
  let releaseReplacement!: () => void;
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });
  const replacementGate = new Promise<void>((resolve) => {
    releaseReplacement = resolve;
  });

  const agy = new FakeAdapter({ provider: "antigravity", displayName: "Antigravity" });
  agy.readQuota = async () => {
    const n = ++quotaCall;
    if (n === 2) await oldGate;
    if (n === 3) await replacementGate;
    return {
      state: "ok",
      plan: "pro",
      windows: [{ id: "5h", durationMins: 300, usedPercent: n * 10, resetsAt: null, scope: null }],
      credits: null,
      updatedAt: n * 1_000,
    };
  };

  const registry = new ProviderRegistry([agy], { log: quiet, quotaIntervalMs: 0 });
  await registry.refresh("antigravity");
  assert.equal(quotaCall, 1);

  // Start standalone read (#2), then supersede it with a full refresh (#3) whose quota read is still pending.
  let standaloneSettled = false;
  const standalone = registry.refreshQuota("antigravity", { reconnectIfNotReady: true }).then((snap) => {
    standaloneSettled = true;
    return snap;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(quotaCall, 2);

  const fullRefresh = registry.refresh("antigravity");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(quotaCall, 3);

  // Release the old standalone read (#2) FIRST while replacement (#3) is still pending:
  // standalone waiter must NOT resolve early with stale updatedAt=1000.
  releaseOld();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(standaloneSettled, false, "superseded read finishing first must not resolve waiter before fresh quota");

  // Release replacement (#3): waiter now settles with fresh updatedAt=3000.
  releaseReplacement();
  const [settled] = await Promise.all([standalone, fullRefresh]);
  assert.equal(standaloneSettled, true);
  assert.equal(settled?.quota?.state, "ok");
  if (settled?.quota?.state === "ok") {
    assert.equal(settled.quota.updatedAt, 3_000);
    assert.equal(settled.quota.windows[0]?.usedPercent, 30);
  }
  await registry.stop();
});

test("ProviderRegistry enriches discovered models via injected knownModelDefaults without adapter coupling", async () => {
  const antigravity = new FakeAdapter({
    provider: "antigravity",
    discovery: {
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          efforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: null,
          speeds: [],
          isDefault: true,
        },
        {
          id: "gemini-4-carbon",
          label: "Gemini 4 Carbon",
          efforts: ["low", "medium", "high"],
          defaultEffort: null,
          speeds: [],
          isDefault: false,
        },
        {
          id: "gemini-4-hydrogen",
          label: "Gemini 4 Hydrogen",
          efforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: null,
          speeds: [],
          isDefault: false,
        },
        {
          id: "gemini-pro-orchestrator",
          label: "Orchestrator",
          efforts: [],
          defaultEffort: null,
          speeds: [],
          isDefault: false,
        },
      ],
      commands: [],
      plugins: null,
    },
  });
  const codex = new FakeAdapter({
    provider: "codex",
    discovery: {
      models: [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3 Astra",
          efforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: "medium",
          speeds: [],
          isDefault: true,
        },
      ],
      commands: [],
      plugins: null,
    },
  });
  const claude = new FakeAdapter({
    provider: "claude",
    discovery: {
      models: [
        {
          id: "default",
          label: "Opus 5.5",
          efforts: ["low", "medium", "high", "max"],
          defaultEffort: null,
          speeds: [],
          isDefault: true,
          resolvedModel: "claude-opus-5-5",
        },
      ],
      commands: [],
      plugins: null,
    },
  });

  const registry = new ProviderRegistry([antigravity, codex, claude], { log: quiet, quotaIntervalMs: 0 });
  const [agSnap, codexSnap, claudeSnap] = await Promise.all([
    registry.refresh("antigravity"),
    registry.refresh("codex"),
    registry.refresh("claude"),
  ]);

  assert.deepEqual(
    agSnap.models?.map((m) => [m.id, m.defaultEffort, m.defaultEffortSource]),
    [
      ["gemini-4-neon", "medium", "known_default"],
      ["gemini-4-carbon", "medium", "known_default"],
      ["gemini-4-hydrogen", "medium", "known_default"],
      ["gemini-pro-orchestrator", null, null],
    ],
  );
  assert.deepEqual(
    codexSnap.models?.map((m) => [m.id, m.defaultEffort, m.defaultEffortSource]),
    [["gpt-6.3-astra", "medium", "provider_default"]],
  );
  assert.deepEqual(
    claudeSnap.models?.map((m) => [m.id, m.defaultEffort, m.defaultEffortSource]),
    [["default", null, null]],
  );
  await registry.stop();

  // Custom empty table injection proves defaults come solely from DI, not hardcoded inside adapters.
  const isolated = new ProviderRegistry([antigravity], { log: quiet, quotaIntervalMs: 0, knownModelDefaults: {} });
  const snapEmpty = await isolated.refresh("antigravity");
  assert.deepEqual(
    snapEmpty.models?.map((m) => [m.id, m.defaultEffort, m.defaultEffortSource]),
    [
      ["gemini-4-neon", null, null],
      ["gemini-4-carbon", null, null],
      ["gemini-4-hydrogen", null, null],
      ["gemini-pro-orchestrator", null, null],
    ],
  );
  await isolated.stop();
});

const transient = { state: "error", at: 42, message: "login failed", transient: true } as const;

test("detection recovery is serial and silent, then publishes ready, discovery and quota", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const adapter = new FakeAdapter({ status: transient });
  const registry = new ProviderRegistry([adapter], { log: quiet, quotaIntervalMs: 0 });
  const seen: string[] = [];
  registry.onChange((s) => seen.push(s.status.state));
  registry.start();
  await setImmediate();
  const first = registry.snapshot("claude")!;
  assert.deepEqual(first.status, { state: "error", at: 42, message: "login failed" });
  const gate = deferred();
  adapter.detectGate = gate.promise;
  t.mock.timers.tick(3_000);
  t.mock.timers.tick(300_000);
  assert.equal(adapter.detectCalls, 2);
  assert.equal(registry.snapshot("claude"), first);
  adapter.options.status = { ...transient, at: 50 };
  gate.resolve();
  await setImmediate();
  assert.equal(registry.snapshot("claude"), first);
  t.mock.timers.tick(4_999);
  assert.equal(adapter.detectCalls, 2);
  adapter.options.status = FAKE_READY;
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(seen, ["checking", "error", "ready", "ready", "ready"]);
  assert.deepEqual(registry.snapshot("claude")?.models, []);
  assert.equal(registry.snapshot("claude")?.quota?.state, "ok");
  t.mock.timers.tick(600_000);
  assert.equal(adapter.detectCalls, 3);
  await registry.stop();
});

test("ordinary errors (even with timeout text) and signed-out results terminate recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const adapter = new FakeAdapter({ status: transient });
  const registry = new ProviderRegistry([adapter], { log: quiet });
  for (const status of [
    { state: "error", message: "agy --version timed out", at: 50 },
    { state: "not_logged_in", message: "sign in", version: "1" },
    { state: "not_installed", message: "missing" },
    { state: "version_too_old", version: "1", minimum: "2", executable: "/cli" },
  ] as const) {
    adapter.options.status = transient;
    await registry.refresh("claude");
    const count = adapter.detectCalls;
    adapter.options.status = status;
    t.mock.timers.tick(3_000);
    await setImmediate();
    assert.deepEqual(registry.snapshot("claude")?.status, status);
    t.mock.timers.tick(600_000);
    assert.equal(adapter.detectCalls, count + 1);
  }
  await registry.stop();
});

test("manual refresh and checkUpdates replace pending timers and restart the sequence", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const adapter = new FakeAdapter({ status: transient });
  const registry = new ProviderRegistry([adapter], { log: quiet });
  await registry.refresh("claude");
  t.mock.timers.tick(3_000);
  await setImmediate();
  for (const check of [() => registry.refresh("claude"), () => registry.checkUpdates()]) {
    t.mock.timers.tick(4_000);
    const count = adapter.detectCalls;
    await check();
    t.mock.timers.tick(2_999);
    assert.equal(adapter.detectCalls, count + 1);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(adapter.detectCalls, count + 2);
  }
  await registry.stop();
});

test("manual refresh joins an active retry, and disabling during the next retry drops its result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const adapter = new FakeAdapter({ status: transient });
  const registry = new ProviderRegistry([adapter], { log: quiet });
  await registry.refresh("claude");
  const gate = deferred();
  adapter.detectGate = gate.promise;
  t.mock.timers.tick(3_000);
  const manual = registry.refresh("claude");
  assert.equal(adapter.detectCalls, 2);
  gate.resolve();
  await manual;
  t.mock.timers.tick(3_000);
  assert.equal(adapter.detectCalls, 3);
  await registry.setDisabledProviders(["claude"]);
  t.mock.timers.tick(600_000);
  assert.equal(adapter.detectCalls, 3);
  await registry.stop();
});

test("disable, CLI switch, upgrade and stop cancel pending timers and reject stale callbacks", async () => {
  for (const action of ["disable", "switch", "upgrade", "stop"]) {
    const adapter = new FakeAdapter({ provider: "antigravity", status: transient });
    let fire!: () => void;
    let cancelled = 0;
    const registry = new ProviderRegistry([adapter], {
      log: quiet,
      detectionRecovery: {
        schedule: (_, callback) => {
          fire = callback;
          return () => cancelled++;
        },
      },
      updater: {
        check: async () => assert.fail("no upstream check"),
        runUpdate: async () => {
          throw new Error("尚未安装");
        },
      },
    });
    await registry.refresh("antigravity");
    const stale = fire;
    adapter.options.status = { state: "not_installed", message: "missing" };
    if (action === "disable") await registry.setDisabledProviders(["antigravity"]);
    if (action === "switch")
      await registry.setDisabledProviders([], {
        providerRuntimes: { antigravity: { mode: "custom", path: "/new/agy" } },
      });
    if (action === "stop") await registry.stop();
    if (action === "upgrade") {
      const update = registry.updateProvider("antigravity", {
        activeTurns: () => 0,
        closeIdleSessions: async () => {},
      });
      assert.equal(cancelled, 1);
      await assert.rejects(update, /尚未安装/);
    }
    assert.equal(cancelled, 1, action);
    const count = adapter.detectCalls;
    stale();
    await setImmediate();
    assert.equal(adapter.detectCalls, count, action);
    if (action !== "stop") await registry.stop();
  }
});

test("an older version probe cannot retry a concurrent failed manual detection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const adapter = new FakeAdapter();
  adapter.probeVersion = async () => ({ state: "ok", version: "10.0.0", executable: "/new/cli" });
  const registry = new ProviderRegistry([adapter], {
    log: quiet,
    updater: {
      check: async () => assert.fail("no upstream check"),
      runUpdate: async () => assert.fail("no upgrade"),
    },
  });
  for (const failure of [{ state: "error", at: 1, message: "invalid credentials" }, transient] as const) {
    adapter.options.status = FAKE_READY;
    await registry.refresh("claude");
    const count = adapter.detectCalls;
    adapter.options.status = failure;
    const probe = registry.checkUpdateQuiet("claude");
    await Promise.all([probe, registry.refresh("claude")]);
    assert.equal(adapter.detectCalls, count + 1);
    t.mock.timers.tick(3_000);
    await setImmediate();
    assert.equal(adapter.detectCalls, count + (failure === transient ? 2 : 1));
  }
  await registry.stop();
});

test("staging permits turns but cancellation is owner-bound and disconnect aborts before drain", async () => {
  const adapter = new FakeAdapter();
  const provider = adapter.provider;
  const registry = new ProviderRegistry([adapter], {
    log: quiet,
    updater: {
      check: async () => assert.fail("no update"),
      runUpdate: async (_, tx) => {
        await new Promise<void>((resolve) => tx.signal.addEventListener("abort", () => resolve(), { once: true }));
        tx.signal.throwIfAborted();
      },
    },
  });
  const guard = { activeTurns: () => 0, closeIdleSessions: async () => assert.fail("no drain") };
  for (const disconnect of [false, true]) {
    const pending = registry.updateProvider(provider, guard, "install", "first", "operation");
    await setImmediate();
    assert.equal(registry.isUpdating(provider), false);
    assert.equal((await registry.updateProvider(provider, guard, "cancel", "second", "operation")).outcome, "failed");
    assert.equal((await registry.updateProvider(provider, guard, "cancel", "first", "stale")).outcome, "failed");
    if (disconnect) registry.disconnectSetup("first");
    else await registry.updateProvider(provider, guard, "cancel", "first", "operation");
    assert.equal((await pending).outcome, "cancelled");
  }
  await registry.stop();
});

test("an external Codex binary must never suggest updating an unrelated global npm installation", async () => {
  const adapter = new CodexAdapter({
    processes: fakeProcessSupervisor({ code: 0, stdout: "0.177.0", stderr: "", timedOut: false }),
    clientVersion: "test",
    log: quiet,
    path: async () => "",
  });
  adapter.detect = async () => ({
    state: "version_too_old",
    version: "0.100.0",
    minimum: "0.172.0",
    executable: "/custom/codex",
  });
  const registry = new ProviderRegistry([adapter], {
    log: quiet,
    updater: {
      check: async () => ({ canUpdate: false, latestVersion: "0.179.0", hasUpdate: true, checkedAt: 1, error: null }),
      runUpdate: async () => assert.fail("no install"),
    },
  });
  const [snapshot] = await registry.checkUpdates("codex");
  assert.ok(!snapshot?.runtime?.updateCommand);
  assert.ok(!snapshot?.setup?.upgrade);
  await registry.stop();
});

test("same-version Codex symlink retargeting replaces the local command even during a remote check", async (t) => {
  const root = realpathSync(makeTempDir("suco-cli-retarget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const link = join(root, "codex");
  function select(name: string) {
    const prefix = join(root, name);
    const bin = join(prefix, "bin");
    const modules = join(prefix, "lib/node_modules");
    const cli = join(modules, "@openai/codex/bin/codex.js");
    mkdirSync(join(modules, "@openai/codex/bin"), { recursive: true });
    mkdirSync(join(modules, "npm/bin"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(cli, "", { mode: 0o755 });
    writeFileSync(join(bin, "node"), "", { mode: 0o755 });
    writeFileSync(join(modules, "npm/bin/npm-cli.js"), "");
    symlinkSync(cli, join(bin, "codex"));
    rmSync(link, { force: true });
    symlinkSync(join(bin, "codex"), link);
  }
  select("node-a");
  const adapter = new CodexAdapter({
    processes: fakeProcessSupervisor({ code: 0, stdout: "0.178.0", stderr: "", timedOut: false }),
    clientVersion: "test",
    log: quiet,
    path: async () => root,
  });
  adapter.detect = async () => ({ state: "not_logged_in", version: "0.178.0", message: "sign in" });
  const started = deferred(),
    finish = deferred();
  let checks = 0;
  const manager = new ProviderRuntimeManager(
    [
      {
        ...adapter.runtime,
        distribution: {
          async checkLatest() {
            if (++checks === 2) {
              started.resolve();
              await finish.promise;
            }
            return { version: "0.179.0", url: "", sha512: "", entry: { path: "codex", kind: "native" } };
          },
          async stage() {
            throw new Error("no install");
          },
        },
      },
    ],
    root,
    async () => root,
    quiet,
  );
  const registry = new ProviderRegistry([adapter], { log: quiet, updater: manager, resolver: manager });
  t.after(() => registry.stop());
  const command = () => registry.snapshot("codex")?.runtime?.updateCommand;
  await registry.checkUpdates("codex");
  assert.match(command() ?? "", /node-a\/bin\/node/);
  const pending = registry.checkUpdates("codex");
  await started.promise;
  select("node-b");
  await registry.refresh("codex", { reloadPath: true });
  const refreshed = command();
  finish.resolve();
  await pending;
  assert.match(refreshed ?? "", /node-b\/bin\/node/);
  assert.equal(command(), refreshed);
  rmSync(join(root, "node-b/bin/node"));
  await registry.refresh("codex");
  assert.equal(command(), null);
  assert.equal(checks, 2);
  assert.equal(registry.snapshot("codex")?.update?.hasUpdate, true);
});

test("Codex sparse quota updates preserve cards, post-redemption read supersedes pending data", async () => {
  const base = { state: "ok" as const, credits: null, plan: "pro", windows: [], updatedAt: 1 };
  const before = { ...base, resetCredits: { availableCount: 1, next: null } };
  const adapter = new FakeAdapter({ provider: "codex", quota: before });
  const registry = new ProviderRegistry([adapter], { log: quiet, quotaIntervalMs: 0 });
  try {
    await registry.refresh("codex");
    adapter.pushQuota({ ...base, updatedAt: 2 });
    assert.deepEqual(registry.snapshot("codex")?.quota, { ...before, updatedAt: 2 });
    const slow = deferred();
    adapter.readQuota = async () => {
      await slow.promise;
      return before;
    };
    const poll = registry.refreshQuota("codex");
    const refresh = registry.refreshAfterReset();
    adapter.readQuota = async () => base;
    slow.resolve();
    await poll;
    assert.equal(await refresh, true);
    assert.deepEqual(registry.snapshot("codex")?.quota, base);
    adapter.readQuota = async () => {
      throw new Error("offline");
    };
    assert.equal(await registry.refreshAfterReset(), false);
    assert.equal(registry.snapshot("codex")?.quota?.state, "unavailable");
  } finally {
    await registry.stop();
  }
});

class CliProbeAdapter extends FakeAdapter {
  readonly staggerBackgroundProbes = true;
}

test("background quota polls stagger standalone CLIs, release after failure and let a manual read join immediately", async () => {
  const first = new CliProbeAdapter({ provider: "grok" });
  const second = new CliProbeAdapter({ provider: "antigravity" });
  const registry = new ProviderRegistry([first, second], { log: quiet, quotaIntervalMs: 0 });
  const slow = deferred();
  const retry = deferred();
  try {
    await Promise.all([registry.refresh(first.provider), registry.refresh(second.provider)]);
    let gate = slow;
    first.readQuota = async () => {
      await gate.promise;
      throw new Error("quota failed");
    };
    let calls = 0;
    second.readQuota = async () => ({ state: "ok", plan: null, windows: [], credits: null, updatedAt: ++calls });
    const active = registry.refreshQuota(first.provider);
    const queued = registry.refreshQuota(second.provider);
    await setImmediate();
    assert.equal(calls, 0);
    slow.resolve();
    assert.equal((await active)?.quota?.state, "unavailable");
    assert.equal((await queued)?.quota?.updatedAt, 1);

    gate = retry;
    const again = registry.refreshQuota(first.provider);
    const pending = registry.refreshQuota(second.provider);
    await setImmediate();
    assert.equal(calls, 1);
    await registry.awaitAdmission(second.provider);
    await registry.withOperation(second.provider, async () => {});
    await setImmediate();
    assert.equal(calls, 1, "ordinary session use must not expedite an unrelated quota poll");
    const manual = registry.refreshQuota(second.provider, { reconnectIfNotReady: true });
    assert.equal(manual, pending);
    assert.equal((await manual)?.quota?.updatedAt, 2);

    const stale = registry.refreshQuota(second.provider);
    await registry.setDisabledProviders([second.provider]);
    await stale;
    retry.resolve();
    await again;
    await setImmediate();
    assert.equal(calls, 2, "a queued read cancelled by disable must not run");
  } finally {
    slow.resolve();
    retry.resolve();
    await registry.stop();
  }
});

test("startup detects concurrently but staggers standalone CLI probes until both discovery and quota settle", async () => {
  const agy = new CliProbeAdapter({ provider: "antigravity" });
  const grok = new CliProbeAdapter({ provider: "grok" });
  const codex = new FakeAdapter({ provider: "codex" });
  const detect = deferred();
  const quota = deferred();
  const calls: string[] = [];
  agy.detectGate = detect.promise;
  agy.discover = async () => {
    calls.push("models");
    return { models: [], commands: [], plugins: null };
  };
  agy.readQuota = async () => {
    calls.push("quota");
    throw new Error("quota unavailable");
  };
  grok.readQuota = async () => {
    await quota.promise;
    return { state: "ok", plan: null, windows: [], credits: null, updatedAt: 1 };
  };
  grok.discover = async () => {
    throw new Error("discovery failed");
  };
  const registry = new ProviderRegistry([agy, grok, codex], { log: quiet, quotaIntervalMs: 0 });
  try {
    registry.start();
    await setImmediate();
    assert.equal(agy.detectCalls, 1);
    assert.equal(registry.snapshot("grok")?.discoveryError, "discovery failed");
    assert.equal(registry.snapshot("codex")?.quota?.state, "ok");
    assert.deepEqual(registry.snapshot("codex")?.models, []);
    detect.resolve();
    await setImmediate();
    assert.equal(registry.snapshot("antigravity")?.status.state, "ready");
    assert.deepEqual(calls, [], "Grok usage is still running even though discovery failed");
    const periodic = registry.refreshQuota("antigravity");
    await setImmediate();
    assert.deepEqual(calls, [], "passive quota polling does not skip the queue");
    quota.resolve();
    assert.equal((await periodic)?.quota?.state, "unavailable");
    assert.deepEqual(calls, ["models", "quota"]);
    assert.deepEqual(registry.snapshot("antigravity")?.models, []);
  } finally {
    detect.resolve();
    quota.resolve();
    await registry.stop();
  }
});

test("manual quota request bypasses startup backlog without waiting for its own model list", async () => {
  const slow = new CliProbeAdapter({ provider: "slow" });
  const queued = new CliProbeAdapter({ provider: "queued" });
  const discovery = deferred();
  slow.discover = queued.discover = async () => {
    await discovery.promise;
    return { models: [], commands: [], plugins: [] };
  };
  const registry = new ProviderRegistry([slow, queued], { log: quiet, quotaIntervalMs: 0 });
  try {
    registry.start();
    await setImmediate();
    assert.equal(registry.snapshot("slow")?.quota?.state, "ok");
    assert.equal(registry.snapshot("queued")?.quota, null);
    const prior = registry.refreshQuota("queued");
    const requested = registry.refreshQuota("queued", { reconnectIfNotReady: true });
    assert.equal(prior, requested);
    assert.equal((await requested)?.quota?.state, "ok");
    assert.equal(registry.snapshot("queued")?.models, null);
    assert.equal(queued.detectCalls, 1);
  } finally {
    discovery.resolve();
    await registry.stop();
  }
});

test("explicit refresh, recheck, and live admission expedite queued or detecting startup providers past a slow provider", async () => {
  const slowDiscover = deferred();
  const detectingGate = deferred();
  const discoverCalls = { slow: 0, queued: 0, admitted: 0, detecting: 0, manual: 0 };

  const makeAdapter = (id: keyof typeof discoverCalls) => {
    const adapter = new CliProbeAdapter({ provider: id, displayName: id });
    if (id === "detecting") adapter.detectGate = detectingGate.promise;
    adapter.discover = async () => {
      discoverCalls[id]++;
      if (id === "slow") await slowDiscover.promise;
      return {
        models: [{ id: `${id}-model`, label: id, efforts: ["low"], defaultEffort: "low", speeds: [], isDefault: true }],
        commands: [],
        plugins: null,
      };
    };
    return adapter;
  };

  let pathReloads = 0;
  const slow = makeAdapter("slow");
  const queued = makeAdapter("queued");
  const admitted = makeAdapter("admitted");
  const detecting = makeAdapter("detecting");
  const manual = makeAdapter("manual");
  const registry = new ProviderRegistry([slow, queued, admitted, detecting, manual], {
    log: quiet,
    quotaIntervalMs: 0,
    invalidateShellPath: () => {
      pathReloads++;
    },
  });

  try {
    registry.start();
    await setImmediate();
    assert.equal(discoverCalls.slow, 1);
    assert.equal(discoverCalls.queued, 0);
    assert.equal(discoverCalls.admitted, 0);
    assert.equal(discoverCalls.detecting, 0);
    assert.equal(discoverCalls.manual, 0);

    // 1. Live use via withOperation() immediately expedites `queued` without waiting for `slow`.
    const opResult = await registry.withOperation("queued", async () => "ran");
    assert.equal(opResult, "ran");
    await setImmediate();
    assert.equal(discoverCalls.queued, 1);
    assert.equal(registry.snapshot("queued")?.models?.[0]?.id, "queued-model");
    assert.equal(discoverCalls.manual, 0, "unrelated queued provider stays staggered behind slow");

    // 2. awaitAdmission() also expedites `admitted` without waiting for `slow`.
    await registry.awaitAdmission("admitted");
    await setImmediate();
    assert.equal(discoverCalls.admitted, 1);
    assert.equal(registry.snapshot("admitted")?.models?.[0]?.id, "admitted-model");
    assert.equal(discoverCalls.manual, 0, "unrelated queued provider still stays staggered behind slow");

    // 3. Explicit refresh() while `detecting` is still in detect() deduplicates detect and skips the discovery queue.
    const expeditedDetect = registry.refresh("detecting");
    detectingGate.resolve();
    const detectedSnap = await expeditedDetect;
    assert.equal(detecting.detectCalls, 1);
    assert.equal(discoverCalls.detecting, 1);
    assert.equal(detectedSnap.models?.[0]?.id, "detecting-model");
    assert.equal(discoverCalls.manual, 0, "slow still holds the background startup slot");

    // 4. Manual recheck() (reloadPath + invalidateShellPath) expedites `manual` and completes without waiting for `slow`.
    const rechecked = await registry.recheck("manual");
    assert.equal(pathReloads, 1);
    assert.equal(rechecked.models?.[0]?.id, "manual-model");
    assert.ok(discoverCalls.manual >= 1);

    slowDiscover.resolve();
    await setImmediate();
    assert.equal(registry.snapshot("slow")?.models?.[0]?.id, "slow-model");
  } finally {
    detectingGate.resolve();
    slowDiscover.resolve();
    await registry.stop();
  }
});

test("disabling, updating (drain), cancellation before slot handoff, and stop never hang on another provider's slow startup discovery or leak the slot", async () => {
  const slowDiscover = deferred();
  const discoverCalls = { slow: 0, disabled: 0, updating: 0, handoffDisabled: 0, survivor: 0 };
  let disabledClosed = 0;

  const makeAdapter = (id: keyof typeof discoverCalls) => {
    const adapter = new CliProbeAdapter({ provider: id, displayName: id });
    adapter.discover = async () => {
      discoverCalls[id]++;
      if (id === "slow") await slowDiscover.promise;
      return {
        models: [{ id: `${id}-model`, label: id, efforts: ["low"], defaultEffort: "low", speeds: [], isDefault: true }],
        commands: [],
        plugins: null,
      };
    };
    if (id === "disabled") {
      const origClose = adapter.close.bind(adapter);
      adapter.close = async () => {
        disabledClosed++;
        await origClose();
      };
    }
    return adapter;
  };

  const slow = makeAdapter("slow");
  const disabled = makeAdapter("disabled");
  const updating = makeAdapter("updating");
  updating.options.status = {
    state: "ready",
    version: "1.0.0",
    executable: "/usr/local/bin/upd",
    account: { label: null, plan: null, billing: "subscription" },
  };
  const handoffDisabled = makeAdapter("handoffDisabled");
  const survivor = makeAdapter("survivor");

  const updater = {
    check: async (_p: string, currentVersion: string | null) => ({
      latestVersion: "2.0.0",
      hasUpdate: currentVersion !== "2.0.0",
      canUpdate: true,
      checkedAt: 1,
      error: null,
    }),
    runUpdate: async (_p: string, tx: import("../runtimes/contract.ts").RuntimeTransaction) => {
      await tx.drain();
      updating.options.status = {
        state: "ready",
        version: "2.0.0",
        executable: "/usr/local/bin/upd",
        account: { label: null, plan: null, billing: "subscription" },
      };
    },
  };

  const registry = new ProviderRegistry([slow, disabled, updating, handoffDisabled, survivor], {
    log: quiet,
    quotaIntervalMs: 0,
    updater,
  });

  try {
    registry.start();
    await setImmediate();
    assert.equal(discoverCalls.slow, 1);
    assert.equal(discoverCalls.disabled, 0);
    assert.equal(discoverCalls.updating, 0);
    assert.equal(discoverCalls.handoffDisabled, 0);
    assert.equal(discoverCalls.survivor, 0);

    // 1. Disabling a queued provider exits immediately without waiting for `slow` and never invokes discover().
    await registry.setDisabledProviders(["disabled"]);
    assert.equal(disabledClosed, 1);
    assert.equal(discoverCalls.disabled, 0);

    // 2. updateProvider() drain on a queued provider exits immediately without waiting for `slow` and runs only post-update discover().
    const updated = await registry.updateProvider("updating", {
      activeTurns: () => 0,
      closeIdleSessions: async () => {},
    });
    assert.equal(updated.outcome, "success");
    assert.equal(updated.currentVersion, "2.0.0");
    assert.equal(discoverCalls.updating, 1);

    // 3. Disable during model publication, before the slot is handed off. The next queued provider still runs.
    let disabledDuringHandoff = false;
    const unsub = registry.onChange((snap) => {
      if (snap.provider === "slow" && snap.models && !disabledDuringHandoff) {
        disabledDuringHandoff = true;
        void registry.setDisabledProviders(["disabled", "handoffDisabled"]);
      }
    });
    slowDiscover.resolve();
    await setImmediate();
    await setImmediate();
    unsub();
    assert.equal(disabledDuringHandoff, true);
    assert.equal(discoverCalls.handoffDisabled, 0);
    assert.equal(discoverCalls.survivor, 1);
    assert.equal(registry.snapshot("survivor")?.models?.[0]?.id, "survivor-model");
  } finally {
    slowDiscover.resolve();
    await registry.stop();
  }

  // 4. stop() wakes queued startup discoveries without running them and completes cleanly once the active holder finishes.
  const holdActive = deferred();
  const stopCalls = { active: 0, waiting: 0 };
  const active = new CliProbeAdapter({ provider: "active", displayName: "Active" });
  active.discover = async () => {
    stopCalls.active++;
    await holdActive.promise;
    return { models: [], commands: [], plugins: null };
  };
  const waiting = new CliProbeAdapter({ provider: "waiting", displayName: "Waiting" });
  waiting.discover = async () => {
    stopCalls.waiting++;
    return { models: [], commands: [], plugins: null };
  };
  const reg2 = new ProviderRegistry([active, waiting], { log: quiet, quotaIntervalMs: 0 });
  reg2.start();
  await setImmediate();
  assert.equal(stopCalls.active, 1);
  assert.equal(stopCalls.waiting, 0);
  const stopping = reg2.stop();
  holdActive.resolve();
  await stopping;
  assert.equal(stopCalls.waiting, 0, "queued provider never ran discover() after stop()");
});

class ConfiguredMcpAdapter extends FakeAdapter {
  readonly listsConfiguredMcp = true;
}

const discoveryWithMcp = (configuredMcp: NonNullable<ProviderSnapshot["configuredMcp"]>) => ({
  models: [],
  commands: [],
  plugins: [],
  configuredMcp,
});

test("configuredMcp is omitted for non-listing providers, forwarded on recheck, cleared on failure/disable/switch, and never flashes stale data on keepReady re-enable", async () => {
  const agy = new ConfiguredMcpAdapter({
    provider: "antigravity",
    discovery: discoveryWithMcp({ state: "ok", servers: [{ name: "a", enabled: true }] }),
  });
  Object.defineProperty(agy, "runtime", {
    value: { provider: "antigravity", systemBinaryNames: ["agy"], minimumVersion: "1.5.28", distribution: null },
  });
  const codex = new FakeAdapter({ provider: "codex" });
  const registry = new ProviderRegistry([agy, codex], { log: quiet, quotaIntervalMs: 0 });
  try {
    assert.equal(registry.snapshot("antigravity")?.configuredMcp, null);
    assert.equal("configuredMcp" in registry.snapshot("codex")!, false);

    await Promise.all([registry.refresh("antigravity"), registry.refresh("codex")]);
    assert.deepEqual(registry.snapshot("antigravity")?.configuredMcp, {
      state: "ok",
      servers: [{ name: "a", enabled: true }],
    });
    assert.equal("configuredMcp" in registry.snapshot("codex")!, false);

    agy.options.discovery = discoveryWithMcp({ state: "error" });
    assert.deepEqual((await registry.recheck("antigravity")).configuredMcp, { state: "error" });

    agy.discover = async () => {
      throw new Error("models failed");
    };
    await registry.refresh("antigravity");
    assert.equal(registry.snapshot("antigravity")?.configuredMcp, null);

    agy.discover = async () => discoveryWithMcp({ state: "ok", servers: [{ name: "before", enabled: true }] });
    await registry.refresh("antigravity");

    const staleDiscover = deferred();
    agy.discover = async () => {
      await staleDiscover.promise;
      return discoveryWithMcp({ state: "ok", servers: [{ name: "stale", enabled: true }] });
    };
    const inFlight = registry.refresh("antigravity");
    await setImmediate();
    const disabling = registry.setDisabledProviders(["antigravity"]);
    assert.equal(registry.snapshot("antigravity")?.configuredMcp, null);
    staleDiscover.resolve();
    await Promise.all([inFlight, disabling]);
    assert.equal(registry.snapshot("antigravity")?.configuredMcp, null, "lagging discover must not write back");

    registry.start();
    const freshDiscover = deferred();
    agy.discover = async () => {
      await freshDiscover.promise;
      return discoveryWithMcp({ state: "ok", servers: [{ name: "after", enabled: false }] });
    };
    const seen: Array<ProviderSnapshot["configuredMcp"]> = [];
    const unsub = registry.onChange((s) => s.provider === "antigravity" && seen.push(s.configuredMcp));
    await registry.setDisabledProviders([]);
    await setImmediate();
    assert.equal(registry.snapshot("antigravity")?.status.state, "ready");
    assert.equal(registry.snapshot("antigravity")?.configuredMcp, null);
    assert.ok(
      seen.every((v) => v === null),
      "keepReady re-enable must not flash stale configuredMcp",
    );
    freshDiscover.resolve();
    await setImmediate();
    await setImmediate();
    unsub();
    assert.deepEqual(registry.snapshot("antigravity")?.configuredMcp, {
      state: "ok",
      servers: [{ name: "after", enabled: false }],
    });

    await registry.setDisabledProviders([], {
      providerRuntimes: { antigravity: { mode: "custom", path: "/custom/agy" } },
      refreshEnabled: false,
    });
    assert.equal(registry.snapshot("antigravity")?.configuredMcp, null);
    assert.equal("configuredMcp" in registry.snapshot("codex")!, false);
  } finally {
    await registry.stop();
  }
});
