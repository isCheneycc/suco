import assert from "node:assert/strict";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelSelection } from "@suco/protocol";
import { makeTempDir } from "../../temp.ts";
import { ProcessSupervisor } from "../../processes/supervisor.ts";
import { openDatabase } from "../../storage/db.ts";
import {
  CodexAdapter,
  CodexSession,
  extractCyberPrograms,
  parseCodexModels,
  resolveCodexSelection,
} from "./adapter.ts";

test("extractCyberPrograms deduplicates, trims, and ignores invalid entries", () => {
  assert.equal(extractCyberPrograms(undefined), undefined);
  assert.equal(extractCyberPrograms({}), undefined);
  assert.equal(extractCyberPrograms({ cyber: [] }), undefined);
  assert.equal(extractCyberPrograms({ cyber: ["", "  ", 42, null, "x".repeat(65)] }), undefined);
  assert.deepEqual(
    extractCyberPrograms({
      cyber: ["standard", " daybreakBlue ", "daybreakBlue", "daybreakRed", "", 123],
    }),
    ["standard", "daybreakBlue", "daybreakRed"],
  );
});

test("parseCodexModels populates cyberPrograms only when advertised and non-empty", () => {
  const models = parseCodexModels(
    {
      data: [
        {
          id: "gpt-6.2-sol",
          displayName: "GPT-6.2 Sol",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          defaultReasoningEffort: "high",
          serviceTiers: [{ id: "priority", name: "Fast" }],
          isDefault: true,
          availableAccessPrograms: { cyber: ["standard", "daybreakBlue", "daybreakRed"] },
        },
        {
          id: "gpt-6-luna",
          displayName: "GPT-6 Luna",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
          defaultReasoningEffort: "medium",
          serviceTiers: [],
          isDefault: false,
          availableAccessPrograms: { cyber: ["standard"] },
        },
        {
          id: "gpt-plain",
          displayName: "GPT Plain",
          supportedReasoningEfforts: [],
          defaultReasoningEffort: null,
          serviceTiers: [],
          isDefault: false,
        },
      ],
    },
    new Map([["fast_mode", true]]),
  );

  assert.deepEqual(models[0]?.cyberPrograms, ["standard", "daybreakBlue", "daybreakRed"]);
  assert.deepEqual(models[1]?.cyberPrograms, ["standard"]);
  assert.equal(models[2]?.cyberPrograms, undefined);
  assert.equal("cyberPrograms" in models[2]!, false);
});

test("resolveCodexSelection preserves automatic omission for null/undefined and forwards explicit advertised programs including standard", () => {
  const models = parseCodexModels(
    {
      data: [
        {
          id: "gpt-6.2-sol",
          displayName: "GPT-6.2 Sol",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          defaultReasoningEffort: "high",
          serviceTiers: [],
          isDefault: true,
          availableAccessPrograms: { cyber: ["standard", "daybreakBlue", "daybreakRed"] },
        },
        {
          id: "gpt-6-luna",
          displayName: "GPT-6 Luna",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          defaultReasoningEffort: "high",
          serviceTiers: [],
          isDefault: false,
          availableAccessPrograms: { cyber: ["standard"] },
        },
      ],
    },
    new Map(),
  );

  const base: ModelSelection = {
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    speed: null,
    ultracode: false,
  };

  assert.equal(resolveCodexSelection(base, models).cyberAccessProgram, null);
  assert.equal(resolveCodexSelection({ ...base, cyber: null }, models).cyberAccessProgram, null);
  assert.equal(resolveCodexSelection({ ...base, cyber: "standard" }, models).cyberAccessProgram, "standard");
  assert.equal(resolveCodexSelection({ ...base, cyber: "daybreakBlue" }, models).cyberAccessProgram, "daybreakBlue");
  assert.equal(resolveCodexSelection({ ...base, cyber: "daybreakRed" }, models).cyberAccessProgram, "daybreakRed");
  // Unsupported program or model without access silently resolves to null (never sends invalid param).
  assert.equal(resolveCodexSelection({ ...base, cyber: "unknownProgram" }, models).cyberAccessProgram, null);
  assert.equal(
    resolveCodexSelection({ ...base, model: "gpt-6-luna", cyber: "daybreakBlue" }, models).cyberAccessProgram,
    null,
  );
  // Before discovery (`models === null`), never forwards unverified cyberAccessProgram.
  assert.equal(resolveCodexSelection({ ...base, cyber: "daybreakBlue" }, null).cyberAccessProgram, null);
});

test("CodexSession.startTurn forwards explicit standard/blue and omits cyberAccessProgram when null", async () => {
  const models = parseCodexModels(
    {
      data: [
        {
          id: "gpt-6.2-sol",
          displayName: "GPT-6.2 Sol",
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          defaultReasoningEffort: "high",
          serviceTiers: [],
          isDefault: true,
          availableAccessPrograms: { cyber: ["standard", "daybreakBlue", "daybreakRed"] },
        },
      ],
    },
    new Map(),
  );

  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      if (method === "turn/start") return { turn: { id: `turn-${requests.length}` } };
      return {};
    },
  };
  let resolvedCount = 0;
  const adapter = {
    log: () => {},
    forget: () => {},
    closing: () => {},
    resolveSelectionFresh: async (s: ModelSelection) => {
      resolvedCount++;
      return resolveCodexSelection(s, models);
    },
    resolveSelection: (s: ModelSelection) => resolveCodexSelection(s, models),
  };

  const session = new CodexSession(adapter as never, server as never, "th-cyber", {
    threadId: "suco-cyber",
    cwd: "/w",
    resume: null,
    selection: {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      speed: null,
      ultracode: false,
      cyber: "daybreakBlue",
    },
    permissionMode: "ask",
    suco: null,
    onEvent: () => {},
  });

  await session.startTurn({ inputId: "in-1", text: "blue turn", attachments: [] });
  assert.equal(requests[0]?.method, "turn/start");
  assert.equal(requests[0]?.params.cyberAccessProgram, "daybreakBlue");

  // Explicit "standard" sends cyberAccessProgram: "standard" (distinct from automatic omission).
  session.handle({
    method: "turn/completed",
    params: { threadId: "th-cyber", turn: { id: "turn-1", status: "completed", items: [], error: null } },
  } as never);
  await session.setModel({
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    speed: null,
    ultracode: false,
    cyber: "standard",
  });
  await session.startTurn({ inputId: "in-2", text: "explicit standard turn", attachments: [] });
  assert.equal(requests[1]?.params.cyberAccessProgram, "standard");

  // Unspecified (`null`) omits cyberAccessProgram so Codex keeps automatic behavior.
  session.handle({
    method: "turn/completed",
    params: { threadId: "th-cyber", turn: { id: "turn-2", status: "completed", items: [], error: null } },
  } as never);
  await session.setModel({
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    speed: null,
    ultracode: false,
    cyber: null,
  });
  await session.startTurn({ inputId: "in-3", text: "auto turn", attachments: [] });
  assert.equal("cyberAccessProgram" in requests[2]!.params, false);
  assert.equal(resolvedCount, 3);
});

test("CodexAdapter invalidates cached cyber catalog on account switch and awaits fresh discovery before sending Cyber", async () => {
  const dir = makeTempDir("suco-codex-cyber-");
  const stateFile = join(dir, "state.json");
  const binPath = join(dir, "codex");
  const fakeScript = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.175.0\\n");
  process.exit(0);
}
const readState = () => JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const state = readState();
  const reply = (result) => process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");
  const fail = (message) => process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message } }) + "\\n");
  if (msg.method === "initialize") return reply({ userAgent: "fake-codex" });
  if (msg.method === "account/read") return reply({ account: state.account });
  if (msg.method === "model/list") {
    if (state.failDiscover) return fail("model/list failed");
    return reply({
      data: [{
        id: "gpt-6.2-sol",
        displayName: "GPT-6.2 Sol",
        supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        defaultReasoningEffort: "high",
        serviceTiers: [],
        isDefault: true,
        availableAccessPrograms: { cyber: state.cyber },
      }],
    });
  }
  if (msg.method === "skills/list") return reply({ data: [] });
  if (msg.method === "plugin/installed" || msg.method === "plugin/list") return reply({ marketplaces: [] });
  if (msg.method === "experimentalFeature/list") return reply({ data: [] });
  if (msg.method === "thread/start") return reply({ thread: { id: "th-account-switch" } });
  if (msg.method === "turn/start") {
    fs.writeFileSync(${JSON.stringify(join(dir, "last-turn.json"))}, JSON.stringify(msg.params));
    return reply({ turn: { id: "t-1" } });
  }
  if (msg.method === "thread/unsubscribe") return reply({});
  return reply({});
});
`;
  writeFileSync(binPath, fakeScript);
  chmodSync(binPath, 0o755);

  const writeState = (state: {
    account: { type: string; email: string; planType: string };
    cyber: string[];
    failDiscover?: boolean;
  }) => {
    const tmp = `${stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, stateFile);
  };

  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  const adapter = new CodexAdapter({
    processes,
    log: () => {},
    path: async () => `${dir}:${process.env.PATH ?? ""}`,
    clientVersion: "0.1.0",
  });

  try {
    // Account A has daybreakBlue.
    writeState({
      account: { type: "chatgpt", email: "a@example.com", planType: "pro" },
      cyber: ["standard", "daybreakBlue"],
    });
    assert.equal((await adapter.detect()).state, "ready");
    await adapter.discover();
    const selBlue: ModelSelection = {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      speed: null,
      ultracode: false,
      cyber: "daybreakBlue",
    };
    assert.equal(adapter.resolveSelection(selBlue).cyberAccessProgram, "daybreakBlue");

    // Switch to Workspace B under the SAME email and planType (no daybreakBlue): detect() must still invalidate A's catalog.
    writeState({
      account: { type: "chatgpt", email: "a@example.com", planType: "pro" },
      cyber: ["standard"],
      failDiscover: true,
    });
    assert.equal((await adapter.detect()).state, "ready");
    // Stale Workspace A catalog must not be used even though type/email/planType are unchanged.
    assert.equal(adapter.resolveSelection(selBlue).cyberAccessProgram, null);
    // If discovery fails for Workspace B, an explicit Cyber turn fails cleanly rather than guessing or sending A's program.
    await assert.rejects(() => adapter.resolveSelectionFresh(selBlue), /model\/list failed/);

    // Once Workspace B discovery succeeds, ensureModelsForSelection loads B's catalog and omits unsupported Blue.
    writeState({
      account: { type: "chatgpt", email: "a@example.com", planType: "pro" },
      cyber: ["standard"],
      failDiscover: false,
    });
    const session = await adapter.openSession({
      threadId: "suco-switch",
      cwd: dir,
      resume: null,
      selection: selBlue,
      permissionMode: "ask",
      suco: null,
      onEvent: () => {},
    });
    await session.startTurn({ inputId: "in-b", text: "hello", attachments: [] });
    const sent = JSON.parse(
      await import("node:fs").then((fs) => fs.readFileSync(join(dir, "last-turn.json"), "utf8")),
    ) as Record<string, unknown>;
    assert.equal("cyberAccessProgram" in sent, false);
    await session.close();
  } finally {
    await adapter.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CodexSession.startTurn aborts cleanly if interrupted while awaiting Cyber catalog discovery (R2-1)", async () => {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      return { turn: { id: "turn-should-not-happen" } };
    },
  };
  let releaseDiscover!: () => void;
  const adapter = {
    log: () => {},
    forget: () => {},
    closing: () => {},
    resolveSelectionFresh: () =>
      new Promise((resolve) => {
        releaseDiscover = () =>
          resolve({
            model: "gpt-6.2-sol",
            effort: "high",
            serviceTier: "default",
            cyberAccessProgram: "daybreakBlue",
          });
      }),
    resolveSelection: () => ({
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "default",
      cyberAccessProgram: "daybreakBlue",
    }),
  };

  const session = new CodexSession(adapter as never, server as never, "th-stop-wait", {
    threadId: "suco-stop-wait",
    cwd: "/w",
    resume: null,
    selection: {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      speed: null,
      ultracode: false,
      cyber: "daybreakBlue",
    },
    permissionMode: "ask",
    suco: null,
    onEvent: () => {},
  });

  const turnPromise = session.startTurn({ inputId: "in-stop", text: "cancelled message", attachments: [] });
  await session.interruptTurn();
  releaseDiscover();
  await assert.rejects(() => turnPromise, /turn stopped before dispatch/);
  assert.equal(requests.length, 0, "turn/start must never be sent after interrupt during discovery wait");
});

test("CodexSession.startTurn allows /compact even when Cyber model discovery fails (R2-2)", async () => {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      return {};
    },
  };
  const adapter = {
    log: () => {},
    forget: () => {},
    closing: () => {},
    resolveSelectionFresh: async () => {
      throw new Error("model/list failed");
    },
    resolveSelection: () => ({
      model: "gpt-6.2-sol",
      effort: "high",
      serviceTier: "default",
      cyberAccessProgram: null,
    }),
  };

  const session = new CodexSession(adapter as never, server as never, "th-compact", {
    threadId: "suco-compact",
    cwd: "/w",
    resume: null,
    selection: {
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      speed: null,
      ultracode: false,
      cyber: "daybreakBlue",
    },
    permissionMode: "ask",
    suco: null,
    onEvent: () => {},
  });

  await session.startTurn({ inputId: "in-compact", text: "/compact", attachments: [] });
  assert.deepEqual(requests, [{ method: "thread/compact/start", params: { threadId: "th-compact" } }]);
});

test("CodexAdapter waits for current-epoch discovery across concurrent refresh invalidation and resolves defaultEffort/speed during refresh (R3-1, R3-2)", async () => {
  const dir = makeTempDir("suco-codex-refresh-race-");
  const stateFile = join(dir, "state.json");
  const logFile = join(dir, "turns.jsonl");
  const binPath = join(dir, "codex");
  const fakeScript = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.175.0\\n");
  process.exit(0);
}
const readState = () => JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const rl = readline.createInterface({ input: process.stdin });
let modelListCalls = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const state = readState();
  const reply = (result) => process.stdout.write(JSON.stringify({ id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") return reply({ userAgent: "fake-codex" });
  if (msg.method === "account/read") {
    const delay = state.accountDelayMs || 0;
    setTimeout(() => reply({ account: { type: "chatgpt", email: "a@example.com", planType: "pro" } }), delay);
    return;
  }
  if (msg.method === "model/list") {
    modelListCalls++;
    const callNo = modelListCalls;
    fs.appendFileSync(${JSON.stringify(join(dir, "model-list-calls.jsonl"))}, JSON.stringify({ callNo }) + "\\n");
    const delay = callNo === 2 ? (state.secondModelListDelayMs || 0) : 0;
    setTimeout(() => {
      const current = readState();
      reply({
        data: [{
          id: "gpt-6.2-sol",
          displayName: "GPT-6.2 Sol",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          defaultReasoningEffort: "high",
          serviceTiers: [{ id: "priority", name: "Fast" }],
          isDefault: true,
          availableAccessPrograms: { cyber: current.cyber },
        }],
      });
    }, delay);
    return;
  }
  if (msg.method === "skills/list") return reply({ data: [] });
  if (msg.method === "plugin/installed" || msg.method === "plugin/list") return reply({ marketplaces: [] });
  if (msg.method === "experimentalFeature/list") return reply({ data: [{ name: "fast_mode", enabled: true }] });
  if (msg.method === "thread/start") return reply({ thread: { id: "th-race" } });
  if (msg.method === "turn/start") {
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(msg.params) + "\\n");
    return reply({ turn: { id: "t-race" } });
  }
  if (msg.method === "thread/unsubscribe") return reply({});
  return reply({});
});
`;
  writeFileSync(binPath, fakeScript);
  chmodSync(binPath, 0o755);

  const writeState = (state: { cyber: string[]; accountDelayMs?: number; secondModelListDelayMs?: number }) => {
    const tmp = `${stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, stateFile);
  };

  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  const adapter = new CodexAdapter({
    processes,
    log: () => {},
    path: async () => `${dir}:${process.env.PATH ?? ""}`,
    clientVersion: "0.1.0",
  });

  try {
    // Initial ready + discover on Workspace A (has Blue).
    writeState({ cyber: ["standard", "daybreakBlue"] });
    assert.equal((await adapter.detect()).state, "ready");
    await adapter.discover();

    const session = await adapter.openSession({
      threadId: "suco-race",
      cwd: dir,
      resume: null,
      selection: {
        provider: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        speed: null,
        ultracode: false,
        cyber: "daybreakBlue",
      },
      permissionMode: "ask",
      suco: null,
      onEvent: () => {},
    });

    // R3-1: Start discovery A, then detect() invalidates A and starts discovery B (slower than A).
    // A turn awaiting ensureModelsForSelection must survive A's discarded completion, wait for B, and send ONCE using B.
    writeState({ cyber: ["standard", "daybreakBlue"], accountDelayMs: 25, secondModelListDelayMs: 15 });
    const staleDiscoverA = adapter.discover();
    writeState({ cyber: ["standard"], accountDelayMs: 25, secondModelListDelayMs: 70 });
    const refreshPromise = adapter.detect().then(async (status) => {
      assert.equal(status.state, "ready");
      await adapter.discover();
    });
    const turnDuringRefresh = session.startTurn({ inputId: "in-r3-1", text: "during refresh", attachments: [] });
    await Promise.all([staleDiscoverA, refreshPromise, turnDuringRefresh]);

    (session as CodexSession).handle({
      method: "turn/completed",
      params: { threadId: "th-race", turn: { id: "t-race", status: "completed", items: [], error: null } },
    } as never);

    // R3-2a: Catalog is ready (`defaultEffort: "high"`), `startTurn()` starts and `detect()` immediately clears
    // `#models` before the next microtask. Because `resolveSelectionFresh()` resolves from the atomic snapshot,
    // `turn/start` still sends `effort: "high"` (never `effort: null`).
    await session.setModel({
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: null,
      speed: "priority",
      ultracode: false,
      cyber: null,
    });
    writeState({ cyber: ["standard"], accountDelayMs: 40 });
    const turnBeforeDetect = session.startTurn({ inputId: "in-r3-2a", text: "snapshot effort", attachments: [] });
    const refresh2 = adapter.detect();
    await Promise.all([refresh2, turnBeforeDetect]);

    (session as CodexSession).handle({
      method: "turn/completed",
      params: { threadId: "th-race", turn: { id: "t-race", status: "completed", items: [], error: null } },
    } as never);

    // R3-1 + R3-2b: Same-epoch discover() is deduplicated between registry and startTurn(): only ONE model/list runs.
    const fs = await import("node:fs");
    const callsBefore = fs.readFileSync(join(dir, "model-list-calls.jsonl"), "utf8").trim().split("\n").length;
    const [d1, d2, turnAfterDetect] = await Promise.all([
      adapter.discover(),
      adapter.discover(),
      session.startTurn({ inputId: "in-r3-2b", text: "shared discover", attachments: [] }),
    ]);
    assert.deepEqual(d1.models, d2.models);
    const callsAfter = fs.readFileSync(join(dir, "model-list-calls.jsonl"), "utf8").trim().split("\n").length;
    assert.equal(callsAfter - callsBefore, 1, "R3-1: concurrent same-epoch discover() calls share one model/list RPC");
    void turnAfterDetect;

    const turns = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(turns.length, 3);
    assert.equal("cyberAccessProgram" in turns[0]!, false, "R3-1: sent once using Workspace B catalog (no Blue)");
    assert.equal(turns[1]?.effort, "high", "R3-2a: atomic snapshot preserved defaultEffort across concurrent detect()");
    assert.equal(turns[2]?.effort, "high", "R3-2b: shared discover resolved defaultEffort");
    assert.equal(turns[2]?.serviceTier, "priority");
    await session.close();
  } finally {
    await adapter.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveCodexSelection applies effortOverrides priority, skips unsupported overrides, and preserves explicit error contract", () => {
  const models = parseCodexModels(
    {
      data: [
        {
          id: "gpt-6.3-astra",
          displayName: "GPT-6.3 Astra",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
            { reasoningEffort: "high" },
          ],
          defaultReasoningEffort: "medium",
          serviceTiers: [],
          isDefault: true,
        },
      ],
    },
    new Map(),
  );
  const autoSelection: ModelSelection = {
    provider: "codex",
    model: "gpt-6.3-astra",
    effort: null,
    speed: null,
    ultracode: false,
  };

  assert.deepEqual(
    {
      effort: resolveCodexSelection(autoSelection, models, {
        overrides: { codex: "low", "codex/gpt-6.3-astra": "high" },
      }).effort,
      source: resolveCodexSelection(autoSelection, models, {
        overrides: { codex: "low", "codex/gpt-6.3-astra": "high" },
      }).effortSource,
    },
    { effort: "high", source: "override_model" },
  );

  // Unsupported model override falls through to provider override, then provider default.
  const fallback = resolveCodexSelection(autoSelection, models, {
    overrides: { "codex/gpt-6.3-astra": "ultra", codex: "xhigh" },
  });
  assert.equal(fallback.effort, "medium");
  assert.equal(fallback.effortSource, "provider_default");

  // Explicit unsupported effort throws instead of silently downgrading.
  assert.throws(
    () => resolveCodexSelection({ ...autoSelection, effort: "ultra" }, models, { overrides: { codex: "high" } }),
    /gpt-6\.3-astra has no effort ultra/,
  );
});
