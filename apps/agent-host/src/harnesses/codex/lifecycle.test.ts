import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import { makeTempDir } from "../../temp.ts";
import { CodexAdapter } from "./adapter.ts";

interface FakeMcpListPage {
  data?: unknown[];
  nextCursor?: string | null;
  error?: string;
  push?: Record<string, unknown>;
}

interface FakeCodexConfig {
  pluginMode?: "installed" | "fallback_local" | "fallback_invalid_params" | "installed_error";
  quotaDelayMs?: number;
  cardId?: string;
  usedPercent?: number;
  primaryReset?: number;
  weeklyReset?: number;
  outcome?: string;
  exitDelayMs?: number;
  account?: Record<string, unknown> | null;
  oauthCompleteDelayMs?: number;
  oauthCompleteWithReply?: boolean;
  oauthSuccess?: boolean;
  oauthError?: string;
  mcpPages?: Record<string, FakeMcpListPage>;
  mcpHold?: boolean;
}

interface RecordedEvent {
  type: "start" | "eof" | "exit" | "rpc";
  pid: number;
  at: number;
  method?: string;
  params?: Record<string, unknown>;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function setupFakeCodex(initial: FakeCodexConfig, options: { idleServerMs?: number } = {}) {
  const dir = makeTempDir("suco-codex-lifecycle-test-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const configFile = join(dir, "config.json");
  const eventsFile = join(dir, "events.jsonl");
  const binPath = join(dir, "codex");
  writeFileSync(configFile, JSON.stringify(initial));

  const script = `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");

const configFile = ${JSON.stringify(configFile)};
const eventsFile = ${JSON.stringify(eventsFile)};

if (process.argv[2] === "--version") {
  fs.appendFileSync(eventsFile, JSON.stringify({ pid: process.pid, at: Date.now(), type: "rpc", method: "--version" }) + "\\n");
  console.log("codex-cli 0.177.1");
  process.exit(0);
}
if (process.argv[2] !== "app-server") {
  process.exit(1);
}

const readConfig = () => JSON.parse(fs.readFileSync(configFile, "utf8"));
const record = (entry) => fs.appendFileSync(eventsFile, JSON.stringify({ pid: process.pid, at: Date.now(), ...entry }) + "\\n");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");

record({ type: "start" });

let threadSeq = 0;
let heldMcpReply = null;
let exiting = false;

const beginExit = (trigger) => {
  if (exiting) return;
  exiting = true;
  record({ type: "eof", method: trigger });
  const delay = readConfig().exitDelayMs ?? 0;
  if (delay > 0) {
    setTimeout(() => {
      record({ type: "exit" });
      process.exit(0);
    }, delay);
  } else {
    record({ type: "exit" });
    process.exit(0);
  }
};

process.on("SIGTERM", () => beginExit("SIGTERM"));

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  record({ type: "rpc", method: msg.method, params: msg.params });

  const reply = (result) => send({ id: msg.id, result });
  const fail = (code, message) => send({ id: msg.id, error: { code, message } });
  const cfg = readConfig();

  switch (msg.method) {
    case "initialize":
      return reply({ userAgent: "fake-codex" });
    case "account/read":
      return reply({
        account: cfg.account !== undefined ? cfg.account : { type: "chatgpt", email: "dev@example.com", planType: "pro" },
      });
    case "skills/list":
      return reply({ data: [] });
    case "model/list":
      return reply({
        data: [
          {
            id: "gpt-6.2-sol",
            displayName: "GPT-6.2 Sol",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            defaultReasoningEffort: "high",
            serviceTiers: [{ id: "priority", name: "Fast" }],
            isDefault: true,
          },
        ],
      });
    case "experimentalFeature/list":
      return reply({ data: [{ name: "fast_mode", enabled: true }] });
    case "plugin/installed": {
      const mode = cfg.pluginMode ?? "installed";
      if (mode === "fallback_local" || mode === "fallback_invalid_params") {
        return fail(-32601, "Method not found");
      }
      if (mode === "installed_error") {
        return fail(-32000, "plugin store failed");
      }
      return reply({
        marketplaces: [
          {
            name: "openai-primary-runtime",
            plugins: [
              {
                id: "documents@openai-primary-runtime",
                name: "documents",
                version: null,
                localVersion: "1.2.3",
                installed: true,
                enabled: true,
                interface: { displayName: "Documents" },
              },
              {
                id: "disabled@openai-primary-runtime",
                name: "disabled",
                version: "1.0.0",
                installed: true,
                enabled: false,
                interface: { displayName: "Disabled" },
              },
              {
                id: "uninstalled@openai-primary-runtime",
                name: "uninstalled",
                version: "1.0.0",
                installed: false,
                enabled: true,
                interface: { displayName: "Uninstalled" },
              },
            ],
          },
        ],
      });
    }
    case "plugin/list": {
      const mode = cfg.pluginMode ?? "installed";
      if (mode === "fallback_invalid_params") {
        return fail(-32602, "unknown field marketplaceKinds");
      }
      return reply({
        marketplaces: [
          {
            name: "local-marketplace",
            plugins: [
              {
                id: "local-doc@local",
                name: "local-doc",
                version: "2.0.0",
                installed: true,
                enabled: true,
                interface: { displayName: "Local Doc" },
              },
            ],
          },
        ],
      });
    }
    case "account/rateLimitResetCredit/consume":
      return reply({ outcome: cfg.outcome ?? "reset" });
    case "account/rateLimits/read": {
      const delay = cfg.quotaDelayMs ?? 0;
      const answer = () =>
        reply({
          rateLimitResetCredits: cfg.cardId ? {availableCount:1,credits:[{id:cfg.cardId,expiresAt:null,resetType:"codexRateLimits",status:"available"}]} : null,
          rateLimits: {
            primary: { usedPercent: cfg.usedPercent ?? 12, windowDurationMins: 300, resetsAt: cfg.primaryReset ?? Math.floor(Date.now() / 1000) + 3600 },
            secondary: cfg.weeklyReset ? { usedPercent: 25, windowDurationMins: 10080, resetsAt: cfg.weeklyReset } : null,
          },
        });
      if (delay > 0) setTimeout(answer, delay);
      else answer();
      return;
    }
    case "thread/start":
      return reply({ thread: { id: "thread-" + process.pid + "-" + (++threadSeq) } });
    case "thread/unsubscribe":
      return reply({});
    case "mcpServer/oauth/login": {
      if (cfg.oauthError) return fail(-32000, cfg.oauthError);
      const name = String(msg.params?.name ?? "");
      const loginId = "login-" + name;
      const result = { authorizationUrl: "https://auth.example/" + name, loginId };
      const completed = {
        method: "mcpServer/oauthLogin/completed",
        params: {
          name, loginId, threadId: msg.params?.threadId,
          success: cfg.oauthSuccess !== false,
          ...(cfg.oauthSuccess === false ? { error: "cancelled" } : {}),
        },
      };
      if (cfg.oauthCompleteWithReply) {
        const stale = { ...completed, params: { ...completed.params, loginId: "prior", success: true } };
        process.stdout.write([{ id: msg.id, result }, stale, completed].map(x => JSON.stringify(x)).join("\\n") + "\\n");
        return;
      }
      reply(result);
      const delay = cfg.oauthCompleteDelayMs ?? 0;
      if (delay > 0) setTimeout(() => send(completed), delay);
      return;
    }
    case "mcpServerStatus/list": {
      const cursor = typeof msg.params?.cursor === "string" ? msg.params.cursor : "";
      const page = cfg.mcpPages?.[cursor] ?? { data: [], nextCursor: null };
      if (page.push) {
        send({ method: "mcpServer/startupStatus/updated", params: { threadId: msg.params?.threadId, ...page.push } });
      }
      const sendPage = () =>
        page.error
          ? fail(-32000, page.error)
          : reply({ data: page.data ?? [], nextCursor: page.nextCursor ?? null });
      if (cfg.mcpHold && !heldMcpReply) {
        heldMcpReply = sendPage;
        return;
      }
      sendPage();
      if (heldMcpReply) {
        const release = heldMcpReply;
        heldMcpReply = null;
        release();
      }
      return;
    }
    default:
      return reply({});
  }
});

rl.on("close", () => beginExit("eof"));
`;

  writeFileSync(binPath, script);
  chmodSync(binPath, 0o755);

  const logs: unknown[][] = [];
  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  const adapter = new CodexAdapter({
    processes,
    log: (...parts) => logs.push(parts),
    path: async () => dir,
    clientVersion: "0.1.0",
    ...(options.idleServerMs !== undefined ? { idleServerMs: options.idleServerMs } : {}),
  });

  cleanups.push(async () => {
    await adapter.close();
    await processes.stopAll();
    db.close();
  });

  const readEvents = (): RecordedEvent[] => {
    try {
      return readFileSync(eventsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RecordedEvent);
    } catch {
      return [];
    }
  };

  const setConfig = (next: FakeCodexConfig) => writeFileSync(configFile, JSON.stringify(next));

  return { adapter, processes, logs, readEvents, setConfig, binPath };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`condition was not met within ${timeoutMs} ms`);
}

describe("CodexAdapter plugin discovery (P0)", () => {
  test("uses plugin/installed and never calls plugin/list on supported Codex", async () => {
    const { adapter, readEvents } = setupFakeCodex({ pluginMode: "installed" }, { idleServerMs: 0 });
    assert.equal((await adapter.detect()).state, "ready");
    const discovery = await adapter.discover();

    assert.deepEqual(discovery.plugins, [
      { id: "documents@openai-primary-runtime", name: "Documents", version: "1.2.3" },
    ]);
    const rpcs = readEvents().filter((e) => e.type === "rpc");
    assert.ok(rpcs.some((e) => e.method === "plugin/installed" && Array.isArray(e.params?.cwds)));
    assert.equal(
      rpcs.some((e) => e.method === "plugin/list"),
      false,
    );
  });

  test("falls back to local-only plugin/list when plugin/installed returns -32601", async () => {
    const { adapter, readEvents } = setupFakeCodex({ pluginMode: "fallback_local" }, { idleServerMs: 0 });
    assert.equal((await adapter.detect()).state, "ready");
    const discovery = await adapter.discover();

    assert.deepEqual(discovery.plugins, [{ id: "local-doc@local", name: "Local Doc", version: "2.0.0" }]);
    const pluginLists = readEvents().filter((e) => e.type === "rpc" && e.method === "plugin/list");
    assert.equal(pluginLists.length, 1);
    assert.deepEqual(pluginLists[0]!.params, { cwds: [], marketplaceKinds: ["local"] });
  });

  test("returns empty plugins and never calls unfiltered plugin/list when local fallback returns -32602", async () => {
    const { adapter, logs, readEvents } = setupFakeCodex(
      { pluginMode: "fallback_invalid_params" },
      { idleServerMs: 0 },
    );
    assert.equal((await adapter.detect()).state, "ready");
    const discovery = await adapter.discover();

    assert.deepEqual(discovery.plugins, []);
    assert.equal(discovery.models.length, 1);
    const pluginLists = readEvents().filter((e) => e.type === "rpc" && e.method === "plugin/list");
    assert.equal(pluginLists.length, 1);
    assert.deepEqual(pluginLists[0]!.params, { cwds: [], marketplaceKinds: ["local"] });
    assert.ok(logs.some((entry) => String(entry[0]).includes("local fallback unsupported")));
  });

  test("propagates non -32601 plugin/installed errors without falling back to plugin/list", async () => {
    const { adapter, readEvents } = setupFakeCodex({ pluginMode: "installed_error" }, { idleServerMs: 0 });
    assert.equal((await adapter.detect()).state, "ready");
    await assert.rejects(adapter.discover(), /plugin store failed/);
    assert.equal(
      readEvents().some((e) => e.type === "rpc" && e.method === "plugin/list"),
      false,
    );
  });
});

describe("CodexAdapter idle app-server recycling (P2)", () => {
  test("closes idle server after timeout, logs no crash, and preserves cached model catalog on reopen", async () => {
    const { adapter, processes, logs, readEvents } = setupFakeCodex({}, { idleServerMs: 80 });
    assert.equal((await adapter.detect()).state, "ready");
    const discovery = await adapter.discover();
    assert.equal(discovery.models.length, 1);
    assert.equal(processes.runningCount, 1);

    const firstStart = readEvents().find((e) => e.type === "start");
    assert.ok(firstStart);

    await waitFor(
      () => processes.runningCount === 0 && readEvents().some((e) => e.type === "exit" && e.pid === firstStart.pid),
    );
    assert.equal(
      logs.some((entry) => String(entry[0]).includes("codex app-server exited")),
      false,
    );

    const modelListBeforeReopen = readEvents().filter((e) => e.type === "rpc" && e.method === "model/list").length;
    const session = await adapter.openSession({
      threadId: "suco-reopen",
      cwd: "/tmp",
      resume: null,
      selection: { provider: "codex", model: "gpt-6.2-sol", effort: null, speed: "priority", ultracode: false },
      permissionMode: "auto",
      suco: null,
      onEvent: () => {},
    });
    assert.equal(processes.runningCount, 1);
    const starts = readEvents().filter((e) => e.type === "start");
    assert.equal(starts.length, 2);
    assert.notEqual(starts[1]!.pid, firstStart.pid);
    // Reopening used the preserved `#models` catalog without triggering another `discover()`.
    assert.equal(
      readEvents().filter((e) => e.type === "rpc" && e.method === "model/list").length,
      modelListBeforeReopen,
    );

    await session.close();
    await waitFor(
      () => processes.runningCount === 0 && readEvents().some((e) => e.type === "exit" && e.pid === starts[1]!.pid),
    );
  });

  test("active sessions prevent idle close and closing the last session re-arms the idle timer", async () => {
    const { adapter, processes, readEvents } = setupFakeCodex({}, { idleServerMs: 80 });
    assert.equal((await adapter.detect()).state, "ready");
    await adapter.discover();

    const s1 = await adapter.openSession({
      threadId: "suco-s1",
      cwd: "/tmp",
      resume: null,
      selection: { provider: "codex", model: "gpt-6.2-sol", effort: "high", speed: null, ultracode: false },
      permissionMode: "auto",
      suco: null,
      onEvent: () => {},
    });
    const s2 = await adapter.openSession({
      threadId: "suco-s2",
      cwd: "/tmp",
      resume: null,
      selection: { provider: "codex", model: "gpt-6.2-sol", effort: "high", speed: null, ultracode: false },
      permissionMode: "auto",
      suco: null,
      onEvent: () => {},
    });

    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(processes.runningCount, 1);
    assert.equal(readEvents().filter((e) => e.type === "exit").length, 0);

    await s1.close();
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(processes.runningCount, 1);
    assert.equal(readEvents().filter((e) => e.type === "exit").length, 0);

    await s2.close();
    await waitFor(() => processes.runningCount === 0 && readEvents().filter((e) => e.type === "exit").length === 1);
  });

  test("in-flight RPC prevents idle close and recycles once RPC completes", async () => {
    const { adapter, processes, readEvents } = setupFakeCodex({ quotaDelayMs: 220 }, { idleServerMs: 70 });
    assert.equal((await adapter.detect()).state, "ready");

    const quota = await adapter.readQuota();
    assert.equal(quota.state, "ok");
    assert.equal(processes.runningCount, 1);
    assert.equal(readEvents().filter((e) => e.type === "start").length, 1);
    assert.equal(readEvents().filter((e) => e.type === "exit").length, 0);

    await waitFor(() => processes.runningCount === 0 && readEvents().filter((e) => e.type === "exit").length === 1);
  });

  test("concurrent requests arriving during idle close wait for shutdown and share one rebuilt server", async () => {
    const { adapter, processes, readEvents } = setupFakeCodex({ exitDelayMs: 150 }, { idleServerMs: 60 });
    assert.equal((await adapter.detect()).state, "ready");
    await adapter.discover();

    const firstPid = readEvents().find((e) => e.type === "start")!.pid;
    // Wait until the idle close has initiated shutdown on the old server, while it is still exiting.
    await waitFor(() => readEvents().some((e) => e.type === "eof" && e.pid === firstPid));
    assert.equal(
      readEvents().some((e) => e.type === "exit" && e.pid === firstPid),
      false,
    );

    const [quota, session] = await Promise.all([
      adapter.readQuota(),
      adapter.openSession({
        threadId: "suco-concurrent",
        cwd: "/tmp",
        resume: null,
        selection: { provider: "codex", model: "gpt-6.2-sol", effort: "high", speed: null, ultracode: false },
        permissionMode: "auto",
        suco: null,
        onEvent: () => {},
      }),
    ]);

    assert.equal(quota.state, "ok");
    assert.equal(processes.runningCount, 1);
    const events = readEvents();
    const starts = events.filter((e) => e.type === "start");
    assert.equal(starts.length, 2);
    const secondPid = starts[1]!.pid;
    assert.notEqual(secondPid, firstPid);

    const firstExitIndex = events.findIndex((e) => e.type === "exit" && e.pid === firstPid);
    const secondStartIndex = events.findIndex((e) => e.type === "start" && e.pid === secondPid);
    assert.ok(firstExitIndex >= 0 && secondStartIndex > firstExitIndex);

    // Neither concurrent request was sent to the shutting-down server after shutdown began.
    const firstEofIndex = events.findIndex((e) => e.type === "eof" && e.pid === firstPid);
    const lateOldRpcs = events.slice(firstEofIndex + 1).filter((e) => e.type === "rpc" && e.pid === firstPid);
    assert.deepEqual(lateOldRpcs, []);
    assert.ok(session.nativeThreadId.startsWith(`thread-${secondPid}-`));

    await session.close();
  });

  test("idleServerMs: 0 disables automatic idle close", async () => {
    const { adapter, processes, readEvents } = setupFakeCodex({}, { idleServerMs: 0 });
    assert.equal((await adapter.detect()).state, "ready");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(processes.runningCount, 1);
    assert.equal(readEvents().filter((e) => e.type === "exit").length, 0);
  });
});

test("manual reset requires new confirmation if one cycle rolls over while the week stays eligible", async () => {
  const now = Math.floor(Date.now() / 1000);
  const cfg = { cardId: "card-a", usedPercent: 95, primaryReset: now + 600, weeklyReset: now + 86400 };
  const { adapter, readEvents, setConfig } = setupFakeCodex(cfg);
  assert.equal((await adapter.detect()).state, "ready");
  const quota = await adapter.readQuota();
  assert.ok(quota.state === "ok" && quota.resetCredits?.next);
  setConfig({ ...cfg, usedPercent: 0, primaryReset: now + 18600 });
  assert.equal(await adapter.redeemReset(quota.resetCredits.next.key, "attempt", () => {}), "changed");
  assert.ok(!readEvents().some((e) => e.method === "account/rateLimitResetCredit/consume"));
});

test("manual reset rechecks card and eligibility, authorizes just before consume and serializes submissions", async () => {
  const cfg = { cardId: "card-a", usedPercent: 45, primaryReset: Math.floor(Date.now() / 1000) + 3600 };
  const { adapter, readEvents, setConfig } = setupFakeCodex(cfg);
  assert.equal((await adapter.detect()).state, "ready");
  const quota = await adapter.readQuota();
  assert.ok(quota.state === "ok" && quota.resetCredits?.next);
  const key = quota.resetCredits.next.key;
  const consume = () => readEvents().filter((e) => e.method === "account/rateLimitResetCredit/consume");
  const redeem = () => adapter.redeemReset(key, "attempt", () => {});
  setConfig({ ...cfg, cardId: "card-b" });
  assert.equal(await redeem(), "changed");
  setConfig({ ...cfg, usedPercent: 20 });
  assert.equal(await redeem(), "changed");
  setConfig(cfg);
  await assert.rejects(
    adapter.redeemReset(key, "attempt", () => {
      throw new Error("revoked");
    }),
    /revoked/,
  );
  assert.equal(consume().length, 0);
  assert.deepEqual(await Promise.all([redeem(), redeem()]), ["reset", "changed"]);
  assert.deepEqual(
    consume().map((e) => e.params),
    [{ creditId: "card-a", idempotencyKey: "attempt" }],
  );
  for (const outcome of ["nothingToReset", "noCredit", "alreadyRedeemed"]) {
    setConfig({ ...cfg, outcome });
    assert.equal(await redeem(), outcome);
  }
  setConfig({ ...cfg, outcome: "unexpected" });
  await assert.rejects(redeem(), /unexpected|Invalid option/);
});

describe("CodexAdapter detect() beforeCommit, probedVersion, and candidate server", () => {
  test("reuses probedVersion, preserves live cache when beforeCommit returns false, and closes/adopts candidate server cleanly", async () => {
    const { adapter, processes, readEvents, setConfig, binPath } = setupFakeCodex({}, { idleServerMs: 0 });
    const launch = {
      source: "custom" as const,
      command: binPath,
      argsPrefix: [] as const,
      displayPath: binPath,
      managedVersion: null,
    };

    // First detect with probedVersion opens candidate server, skips --version, and rejects commit -> closes candidate server cleanly.
    const seen: Array<{ state: string; accountKey: string | null }> = [];
    const rejectedFirst = await adapter.detect({
      launch,
      probedVersion: "0.177.1",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(rejectedFirst.state, "ready");
    assert.deepEqual(seen.at(-1), { state: "ready", accountKey: "chatgpt:email:dev@example.com" });
    assert.equal(adapter.executable(), null);
    assert.equal(processes.runningCount, 0, "rejected candidate server must be closed");
    assert.equal(
      readEvents().some((e) => e.method === "--version"),
      false,
      "probedVersion must skip codex --version",
    );

    // Accepted detect adopts the candidate server (discover reuses it without spawning a second server).
    const accepted = await adapter.detect({
      launch,
      probedVersion: "0.177.1",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return true;
      },
    });
    assert.equal(accepted.state, "ready");
    assert.equal(adapter.executable(), binPath);
    assert.equal(processes.runningCount, 1);
    const startsBeforeDiscover = readEvents().filter((e) => e.type === "start").length;
    await adapter.discover();
    assert.equal(readEvents().filter((e) => e.type === "start").length, startsBeforeDiscover);
    const selection = {
      provider: "codex" as const,
      model: "gpt-6.2-sol",
      effort: null,
      speed: "priority",
      ultracode: false,
    };
    assert.equal(adapter.resolveSelection(selection).effort, "high");

    // Same-install re-detect where account changed, signed out, or launch is null: returning false preserves cached catalog & live server.
    setConfig({ account: { type: "chatgpt", email: "other@example.com", planType: "pro" } });
    const deferredAccount = await adapter.detect({
      launch,
      probedVersion: "0.177.1",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(deferredAccount.state, "ready");
    assert.deepEqual(seen.at(-1), { state: "ready", accountKey: "chatgpt:email:other@example.com" });
    assert.equal(adapter.resolveSelection(selection).effort, "high", "rejected beforeCommit must keep cached catalog");
    assert.equal(processes.runningCount, 1);

    setConfig({ account: null });
    const deferredSignedOut = await adapter.detect({
      launch,
      probedVersion: "0.177.1",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(deferredSignedOut.state, "not_logged_in");
    assert.deepEqual(seen.at(-1), { state: "not_logged_in", accountKey: null });
    assert.equal(adapter.resolveSelection(selection).effort, "high");

    const deferredMissing = await adapter.detect({
      launch: null,
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        return false;
      },
    });
    assert.equal(deferredMissing.state, "not_installed");
    assert.equal(adapter.executable(), binPath);
    assert.equal(adapter.resolveSelection(selection).effort, "high");

    // API key without email/id yields null accountKey; closing adapter inside beforeCommit leaves no running server and commits new binding.
    setConfig({ account: { type: "apiKey" } });
    const committed = await adapter.detect({
      launch,
      probedVersion: "0.177.1",
      beforeCommit: async (observed, accountKey) => {
        seen.push({ state: observed.state, accountKey });
        await adapter.close();
        return true;
      },
    });
    assert.equal(committed.state, "ready");
    assert.deepEqual(seen.at(-1), { state: "ready", accountKey: null });
    assert.equal(processes.runningCount, 0);
    assert.equal(adapter.executable(), binPath);
    assert.equal(adapter.resolveSelection(selection).effort, null, "committed detect invalidates stale catalog");
  });

  test("isCurrentInstallation prevents starting unverified candidate server and aborts adoption when file changes mid-detect", async () => {
    const { adapter, processes, readEvents, binPath } = setupFakeCodex({}, { idleServerMs: 0 });
    const launch = {
      source: "custom" as const,
      command: binPath,
      argsPrefix: [] as const,
      displayPath: binPath,
      managedVersion: null,
    };

    // Case 1: installation changed before candidate server starts -> never spawns app-server.
    const preStartRejected = await adapter.detect({
      launch,
      probedVersion: "0.177.1",
      isCurrentInstallation: () => false,
      beforeCommit: async () => true,
    });
    assert.equal(preStartRejected.state, "error");
    assert.equal(readEvents().filter((e) => e.type === "start").length, 0, "must not spawn unverified candidate");
    assert.equal(processes.runningCount, 0);
    assert.equal(adapter.executable(), null);

    // Case 2: current before candidate start, flips false during beforeCommit -> closes candidate and keeps old binding.
    let current = true;
    const midDetectRejected = await adapter.detect({
      launch,
      probedVersion: "0.177.1",
      isCurrentInstallation: () => current,
      beforeCommit: async () => {
        current = false;
        return true;
      },
    });
    assert.equal(midDetectRejected.state, "ready");
    assert.equal(readEvents().filter((e) => e.type === "start").length, 1);
    assert.equal(processes.runningCount, 0, "rejected candidate server must be closed");
    assert.equal(adapter.executable(), null);

    // Case 3: live server + cached catalog; beforeCommit allows but isCurrentInstallation returns false -> preserves live catalog.
    current = true;
    assert.equal(
      (await adapter.detect({ launch, probedVersion: "0.177.1", isCurrentInstallation: () => true })).state,
      "ready",
    );
    await adapter.discover();
    const selection = {
      provider: "codex" as const,
      model: "gpt-6.2-sol",
      effort: null,
      speed: "priority",
      ultracode: false,
    };
    assert.equal(adapter.resolveSelection(selection).effort, "high");
    const liveRejected = await adapter.detect({
      launch,
      probedVersion: "0.177.1",
      beforeCommit: async () => {
        current = false;
        return true;
      },
      isCurrentInstallation: () => current,
    });
    assert.equal(liveRejected.state, "ready");
    assert.equal(adapter.resolveSelection(selection).effort, "high", "stale installation must preserve live catalog");
    assert.equal(processes.runningCount, 1);
  });
});

describe("CodexSession.busy during MCP OAuth login lifecycle (M5)", () => {
  test("stays busy while awaiting browser callback and releases on completion, cancellation/failure, or close", async () => {
    const { adapter, setConfig } = setupFakeCodex(
      { oauthCompleteDelayMs: 50, oauthSuccess: true },
      { idleServerMs: 0 },
    );
    assert.equal((await adapter.detect()).state, "ready");
    await adapter.discover();

    const busyOnCompleted: Array<{ server: string; success: boolean; busy: boolean; mcpLoginPending: boolean }> = [];
    let sessionRef: Awaited<ReturnType<typeof adapter.openSession>> | null = null;
    const session = await adapter.openSession({
      threadId: "suco-mcp-busy",
      cwd: "/tmp",
      resume: null,
      selection: { provider: "codex", model: "gpt-6.2-sol", effort: "high", speed: null, ultracode: false },
      permissionMode: "auto",
      suco: null,
      onEvent: (event) => {
        if (event.type === "mcp.loginCompleted") {
          busyOnCompleted.push({
            server: event.server,
            success: event.success,
            busy: Boolean(sessionRef?.busy),
            mcpLoginPending: Boolean(sessionRef?.mcpLoginPending),
          });
        }
      },
    });
    sessionRef = session;
    assert.equal(session.busy, false);
    assert.equal(session.mcpLoginPending, false);

    // 1. Successful browser OAuth keeps session.mcpLoginPending and session.busy true until mcpServer/oauthLogin/completed fires.
    const start = await session.mcpLogin("linear");
    assert.equal(start.authorizationUrl, "https://auth.example/linear");
    assert.equal(session.mcpLoginPending, true);
    assert.equal(session.busy, true);
    await waitFor(() => busyOnCompleted.length === 1);
    assert.deepEqual(busyOnCompleted[0], { server: "linear", success: true, busy: false, mcpLoginPending: false });
    assert.equal(session.mcpLoginPending, false);
    assert.equal(session.busy, false);

    // 2. Cancelled / failed OAuth also releases session.mcpLoginPending and session.busy before emitting mcp.loginCompleted.
    setConfig({ oauthCompleteDelayMs: 40, oauthSuccess: false });
    await session.mcpLogin("github");
    assert.equal(session.mcpLoginPending, true);
    assert.equal(session.busy, true);
    await waitFor(() => busyOnCompleted.length === 2);
    assert.deepEqual(busyOnCompleted[1], { server: "github", success: false, busy: false, mcpLoginPending: false });
    assert.equal(session.mcpLoginPending, false);
    assert.equal(session.busy, false);

    // The login response and completion can be delivered by the same read of stdout.
    setConfig({ oauthCompleteWithReply: true, oauthSuccess: false });
    await session.mcpLogin("docs");
    await waitFor(() => busyOnCompleted.length === 3);
    assert.equal(session.mcpLoginPending, false);
    assert.deepEqual(busyOnCompleted[2], { server: "docs", success: false, busy: false, mcpLoginPending: false });

    // Closing a session while login is pending releases it immediately.
    setConfig({ oauthCompleteDelayMs: 0 });
    await session.mcpLogin("notion");
    assert.equal(session.mcpLoginPending, true);
    assert.equal(session.busy, true);
    await session.close();
    assert.equal(session.mcpLoginPending, false);
    assert.equal(session.busy, false);
  });
});

describe("CodexSession MCP status pagination, startup push interleaving, and OAuth refresh", () => {
  test("paginates nextCursor, preserves state on loop/error, and prevents stale list from overwriting OAuth refresh", async () => {
    const linearUnauth = {
      name: "linear",
      runtimeStatus: "authenticationRequired",
      authStatus: "notLoggedIn",
      pluginId: "lin",
      tools: {},
    };
    const linearAuthed = {
      name: "linear",
      runtimeStatus: "connected",
      authStatus: "oAuth",
      pluginId: "lin",
      tools: { a: {}, b: {} },
    };
    const { adapter, readEvents, setConfig } = setupFakeCodex(
      {
        mcpPages: {
          "": {
            data: [
              { name: "alpha", runtimeStatus: "starting", authStatus: "oAuth", pluginId: "p", tools: { s: {} } },
              linearUnauth,
            ],
            nextCursor: "p2",
          },
          p2: {
            push: { name: "alpha", status: "ready" },
            data: [{ name: "off", runtimeStatus: "disabled", authStatus: "notLoggedIn" }],
          },
        },
      },
      { idleServerMs: 0 },
    );
    assert.equal((await adapter.detect()).state, "ready");
    await adapter.discover();

    const mcpUpdates: Array<
      Array<{ name: string; state: string; auth?: string; login?: string; toolCount: number | null }>
    > = [];
    const session = await adapter.openSession({
      threadId: "suco-mcp-flow",
      cwd: "/tmp",
      resume: null,
      selection: { provider: "codex", model: "gpt-6.2-sol", effort: "high", speed: null, ultracode: false },
      permissionMode: "auto",
      suco: null,
      onEvent: (event) => {
        if (event.type === "mcp.updated") mcpUpdates.push(event.servers);
      },
    });

    // No server rows yet -> failed/pending login never publishes an empty list.
    setConfig({ oauthError: "no url" });
    await assert.rejects(session.mcpLogin("linear"), /no url/);
    assert.equal(mcpUpdates.length, 0);

    // Multi-page list + mid-pagination ready push on alpha.
    setConfig({
      mcpPages: {
        "": {
          data: [
            { name: "alpha", runtimeStatus: "starting", authStatus: "oAuth", pluginId: "p", tools: { s: {} } },
            linearUnauth,
          ],
          nextCursor: "p2",
        },
        p2: {
          push: { name: "alpha", status: "ready" },
          data: [{ name: "off", runtimeStatus: "disabled", authStatus: "notLoggedIn" }],
        },
      },
    });
    const listed = await session.mcpServers();
    assert.deepEqual(
      listed.map((s) => [s.name, s.state, s.auth, s.toolCount]),
      [
        ["alpha", "connected", "oauth", 1],
        ["linear", "needs_auth", "not_logged_in", 0],
        ["off", "disabled", "not_logged_in", null],
      ],
    );
    assert.deepEqual(
      readEvents()
        .filter((e) => e.type === "rpc" && e.method === "mcpServerStatus/list")
        .map((e) => e.params),
      [
        { threadId: session.nativeThreadId, detail: "toolsAndAuthOnly" },
        { threadId: session.nativeThreadId, detail: "toolsAndAuthOnly", cursor: "p2" },
      ],
    );

    // Cursor self-loop and page-2 failure both reject without wiping the valid snapshot.
    setConfig({ mcpPages: { "": { data: [{ name: "partial" }], nextCursor: "loop" }, loop: { nextCursor: "loop" } } });
    await assert.rejects(session.mcpServers(), /repeated cursor/);
    setConfig({ mcpPages: { "": { data: [{ name: "partial" }], nextCursor: "bad" }, bad: { error: "down" } } });
    await assert.rejects(session.mcpServers(), /down/);
    setConfig({ mcpPages: { "": { push: { name: "alpha", status: "failed", error: "lost" }, error: "stop" } } });
    await assert.rejects(session.mcpServers(), /stop/);
    assert.deepEqual(
      mcpUpdates.at(-1)?.map((s) => [s.name, s.state]),
      [
        ["alpha", "failed"],
        ["linear", "needs_auth"],
        ["off", "disabled"],
      ],
    );

    // Concurrent duplicate mcpLogin deduplicates RPC; held pre-login list finishing late cannot overwrite OAuth refresh.
    const listCount = () => readEvents().filter((e) => e.type === "rpc" && e.method === "mcpServerStatus/list").length;
    const loginCount = () =>
      readEvents().filter((e) => e.type === "rpc" && e.method === "mcpServer/oauth/login").length;
    const beforeHold = listCount();
    setConfig({ mcpHold: true, mcpPages: { "": { data: [linearUnauth] } } });
    const staleList = session.mcpServers();
    await waitFor(() => listCount() > beforeHold);

    setConfig({ oauthCompleteDelayMs: 10, oauthSuccess: true, mcpPages: { "": { data: [linearAuthed] } } });
    const loginsBefore = loginCount();
    const [firstStart, dupStart] = await Promise.all([session.mcpLogin("linear"), session.mcpLogin("linear")]);
    assert.equal(firstStart.authorizationUrl, "https://auth.example/linear");
    assert.deepEqual(dupStart, { authorizationUrl: null, callbackExpected: false });
    assert.equal(loginCount(), loginsBefore + 1);
    assert.ok(mcpUpdates.some((rows) => rows.find((s) => s.name === "linear")?.login === "pending"));
    await waitFor(() => mcpUpdates.at(-1)?.[0]?.state === "connected" && mcpUpdates.at(-1)?.[0]?.auth === "oauth");
    assert.deepEqual(
      (await staleList).map((s) => [s.name, s.state, s.auth, s.login, s.toolCount]),
      [["linear", "connected", "oauth", undefined, 2]],
    );

    // Successful login whose auto-refresh fails keeps old list and flags login="refresh_failed"; manual refresh clears it.
    setConfig({ mcpPages: { "": { data: [linearUnauth] } } });
    await session.mcpServers();
    setConfig({ oauthCompleteDelayMs: 10, oauthSuccess: true, mcpPages: { "": { error: "refresh boom" } } });
    await session.mcpLogin("linear");
    await waitFor(() => mcpUpdates.at(-1)?.[0]?.login === "refresh_failed");
    assert.equal(mcpUpdates.at(-1)?.[0]?.auth, "not_logged_in");

    setConfig({ mcpPages: { "": { data: [linearAuthed] } } });
    assert.equal((await session.mcpServers())[0]?.login, undefined);

    // A stale failed auto-refresh settling after a newer manual refresh cannot re-flag refresh_failed.
    const beforeStaleFail = listCount();
    setConfig({
      oauthCompleteDelayMs: 10,
      oauthSuccess: true,
      mcpHold: true,
      mcpPages: { "": { error: "late fail" } },
    });
    await session.mcpLogin("linear");
    await waitFor(() => listCount() > beforeStaleFail);
    assert.equal(mcpUpdates.at(-1)?.[0]?.login, "pending");
    setConfig({ mcpPages: { "": { data: [linearAuthed] } } });
    assert.equal((await session.mcpServers())[0]?.login, undefined);
    // A subsequent notification observes the merged state after both replies, without a timing assumption.
    setConfig({ mcpPages: { "": { data: [linearAuthed], push: { name: "linear", status: "ready" } } } });
    await session.mcpServers();
    assert.equal(mcpUpdates.at(-1)?.[0]?.login, undefined);

    // Pending login survives normal list + startup push; failed start cleans up pending; close clears pending.
    setConfig({ oauthError: "oauth disabled" });
    await assert.rejects(session.mcpLogin("linear"), /oauth disabled/);
    assert.equal(mcpUpdates.at(-1)?.[0]?.login, undefined);
    setConfig({
      oauthCompleteDelayMs: 0,
      mcpPages: { "": { data: [linearUnauth], push: { name: "linear", status: "starting" } } },
    });
    await session.mcpLogin("linear");
    assert.equal((await session.mcpServers())[0]?.login, "pending");
    await session.close();
  });
});
