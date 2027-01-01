import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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
    const sessionA = await adapter.openSession({
      threadId: "suco-workspace-a",
      cwd: dir,
      resume: null,
      selection: selBlue,
      permissionMode: "ask",
      suco: null,
      onEvent: () => {},
    });
    await sessionA.startTurn({ inputId: "in-a", text: "hello blue", attachments: [] });
    const sentA = JSON.parse(readFileSync(join(dir, "last-turn.json"), "utf8")) as Record<string, unknown>;
    assert.equal(sentA.cyberAccessProgram, "daybreakBlue");
    await sessionA.close();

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
    const sent = JSON.parse(readFileSync(join(dir, "last-turn.json"), "utf8")) as Record<string, unknown>;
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

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

function withDeadline<T>(promise: Promise<T>, label: string, timeoutMs = 3_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = realSetTimeout(() => {
      reject(new Error(`timed out waiting for ${label} after ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref();
    promise.then(
      (value) => {
        realClearTimeout(timer);
        resolve(value);
      },
      (error) => {
        realClearTimeout(timer);
        reject(error);
      },
    );
  });
}

function waitForFile(filePath: string, timeoutMs = 3_000): Promise<void> {
  if (existsSync(filePath)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    let watcher: ReturnType<typeof watch> | undefined;
    let timer: ReturnType<typeof realSetTimeout> | undefined;
    const dir = dirname(filePath);
    const name = basename(filePath);
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) realClearTimeout(timer);
      try {
        watcher?.close();
      } catch {
        // Watcher may already be closed or failed during setup.
      }
      if (error) reject(error);
      else resolve();
    };
    try {
      watcher = watch(dir, () => {
        if (existsSync(filePath)) done();
      });
      watcher.on("error", (err) => done(err instanceof Error ? err : new Error(String(err))));
    } catch (err) {
      done(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    timer = realSetTimeout(() => done(new Error(`timed out waiting for ${name} after ${timeoutMs} ms`)), timeoutMs);
    timer.unref();
    if (existsSync(filePath)) done();
  });
}

test("CodexAdapter cross-epoch stale discovery recovery (R3-1), atomic snapshot across concurrent detect(), and same-epoch discover() deduplication (R3-2)", async () => {
  const dir = makeTempDir("suco-codex-refresh-race-");
  const stateFile = join(dir, "state.json");
  const logFile = join(dir, "turns.jsonl");
  const modelListHeldFile = join(dir, "model-list-held");
  const releaseModelListFile = join(dir, "release-model-list");
  const binPath = join(dir, "codex");
  const fakeScript = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.175.0\\n");
  process.exit(0);
}
const dir = ${JSON.stringify(dir)};
const modelListHeldFile = ${JSON.stringify(modelListHeldFile)};
const releaseModelListFile = ${JSON.stringify(releaseModelListFile)};
const readState = () => JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
const watchGate = (check, onReady) => {
  let done = false;
  let watcher = null;
  const fire = () => {
    if (done) return;
    done = true;
    watcher?.close();
    onReady();
  };
  if (check()) {
    fire();
    return;
  }
  watcher = fs.watch(dir, () => {
    if (check()) fire();
  });
  watcher.unref();
  if (check()) fire();
};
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
    return reply({ account: { type: "chatgpt", email: "a@example.com", planType: "pro" } });
  }
  if (msg.method === "model/list") {
    modelListCalls++;
    const callNo = modelListCalls;
    const cyber = state.cyber;
    const defaultEffort = state.defaultEffort ?? "high";
    fs.appendFileSync(${JSON.stringify(join(dir, "model-list-calls.jsonl"))}, JSON.stringify({ callNo }) + "\\n");
    const sendModels = () =>
      reply({
        data: [{
          id: "gpt-6.2-sol",
          displayName: "GPT-6.2 Sol",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          defaultReasoningEffort: defaultEffort,
          serviceTiers: [{ id: "priority", name: "Fast" }],
          isDefault: true,
          availableAccessPrograms: { cyber },
        }],
      });
    if (state.holdModelList) {
      fs.writeFileSync(modelListHeldFile, String(callNo));
      watchGate(() => fs.existsSync(releaseModelListFile), sendModels);
      return;
    }
    return sendModels();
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

  const writeState = (state: { cyber: string[]; defaultEffort?: string; holdModelList?: boolean }) => {
    const tmp = `${stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, stateFile);
  };

  let modelListReleased = false;
  const releaseModelList = () => {
    if (modelListReleased) return;
    modelListReleased = true;
    try {
      writeFileSync(releaseModelListFile, "1");
    } catch {
      // Directory may already be cleaned up.
    }
  };

  const detectGateState: {
    gate: Promise<void> | null;
    release: (() => void) | null;
    onEntered: (() => void) | null;
  } = {
    gate: null,
    release: null,
    onEntered: null,
  };
  const armDetectPathGate = () => {
    let release!: () => void;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    detectGateState.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const releaseOnce = () => {
      if (detectGateState.release === releaseOnce) detectGateState.release = null;
      detectGateState.gate = null;
      release();
    };
    detectGateState.release = releaseOnce;
    detectGateState.onEntered = markEntered;
    return { entered, release: releaseOnce };
  };

  const db = openDatabase(":memory:");
  const processes = new ProcessSupervisor(db, () => {});
  const adapter = new CodexAdapter({
    processes,
    log: () => {},
    path: async () => {
      if (detectGateState.gate) {
        const notify = detectGateState.onEntered;
        detectGateState.onEntered = null;
        notify?.();
        await detectGateState.gate;
      }
      return `${dir}:${process.env.PATH ?? ""}`;
    },
    clientVersion: "0.1.0",
  });

  const pendingBackground: Promise<unknown>[] = [];
  try {
    // Initial detect on Workspace A (has Blue, defaultEffort: "high"); open session with explicit effort so
    // `openSession` does not prime `#models`, then switch to automatic effort (`effort: null`) via `setModel`
    // so R3-1 starts with a cold catalog AND Workspace B's distinct `defaultEffort: "low"` is observable.
    writeState({ cyber: ["standard", "daybreakBlue"], defaultEffort: "high" });
    assert.equal((await withDeadline(adapter.detect(), "initial detect")).state, "ready");

    const session = await withDeadline(
      adapter.openSession({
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
      }),
      "openSession",
    );
    await session.setModel({
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: null,
      speed: null,
      ultracode: false,
      cyber: "daybreakBlue",
    });

    // R3-1: Start discovery A (Workspace A: Blue + defaultEffort "high") and hold its `model/list` reply on an explicit gate.
    // `startTurn` joins discovery A, then `detect()` invalidates epoch A and switches to Workspace B (standard-only + defaultEffort "low").
    // When discovery A completes late, its catalog is discarded; `startTurn` must wait for B and send ONCE using B (`effort: "low"`, no Blue).
    writeState({ cyber: ["standard", "daybreakBlue"], defaultEffort: "high", holdModelList: true });
    const staleDiscoverA = adapter.discover();
    pendingBackground.push(staleDiscoverA);
    await waitForFile(modelListHeldFile);

    let turnDuringRefreshSettled = false;
    const turnDuringRefresh = session
      .startTurn({ inputId: "in-r3-1", text: "during refresh", attachments: [] })
      .finally(() => {
        turnDuringRefreshSettled = true;
      });
    pendingBackground.push(turnDuringRefresh);
    // Let `startTurn()` enter `resolveSelectionFresh()` and join `staleDiscoverA`.
    await Promise.resolve();

    writeState({ cyber: ["standard"], defaultEffort: "low", holdModelList: false });
    const detectGate1 = armDetectPathGate();
    const refreshPromise = adapter.detect().then(async (status) => {
      assert.equal(status.state, "ready");
      await adapter.discover();
    });
    pendingBackground.push(refreshPromise);
    await withDeadline(detectGate1.entered, "R3-1 detectGate1.entered");

    // Release stale discovery A while re-detect is in flight: A resolves with Blue/"high", must be discarded, and no turn may dispatch yet.
    releaseModelList();
    const staleResult = await withDeadline(staleDiscoverA, "R3-1 staleDiscoverA");
    assert.deepEqual(staleResult.models[0]?.cyberPrograms, ["standard", "daybreakBlue"]);
    assert.equal(staleResult.models[0]?.defaultEffort, "high");
    await Promise.resolve();
    assert.equal(turnDuringRefreshSettled, false, "R3-1: turn must not settle using discarded Workspace A discovery");
    assert.equal(existsSync(logFile), false, "R3-1: turn/start must not dispatch before Workspace B discovery");

    // Release re-detect so Workspace B discovery runs and unblocks `turnDuringRefresh`.
    detectGate1.release();
    await withDeadline(Promise.all([refreshPromise, turnDuringRefresh]), "R3-1 Workspace B recovery");

    (session as CodexSession).handle({
      method: "turn/completed",
      params: { threadId: "th-race", turn: { id: "t-race", status: "completed", items: [], error: null } },
    } as never);

    // R3-2a: Catalog is ready (Workspace B `defaultEffort: "low"`), `startTurn()` starts and `detect()` immediately clears
    // `#models` before the next microtask while switching server state to `defaultEffort: "high"`. Because `resolveSelectionFresh()`
    // resolves from the atomic snapshot, `turn/start` still sends `effort: "low"` (neither `null` nor the upcoming `"high"`).
    await session.setModel({
      provider: "codex",
      model: "gpt-6.2-sol",
      effort: null,
      speed: "priority",
      ultracode: false,
      cyber: null,
    });
    writeState({ cyber: ["standard"], defaultEffort: "high" });
    const detectGate2 = armDetectPathGate();

    const turnBeforeDetect = session.startTurn({ inputId: "in-r3-2a", text: "snapshot effort", attachments: [] });
    let refresh2Settled = false;
    const refresh2 = adapter.detect().finally(() => {
      refresh2Settled = true;
    });
    pendingBackground.push(turnBeforeDetect, refresh2);
    // Hold re-detect in flight after it has already invalidated `#models`, and prove `startTurn` finishes with its atomic snapshot.
    await withDeadline(detectGate2.entered, "R3-2a detectGate2.entered");
    await withDeadline(turnBeforeDetect, "R3-2a turnBeforeDetect");
    assert.equal(refresh2Settled, false, "R3-2a: startTurn completed while concurrent re-detect was still in flight");
    detectGate2.release();
    await withDeadline(refresh2, "R3-2a refresh2");

    (session as CodexSession).handle({
      method: "turn/completed",
      params: { threadId: "th-race", turn: { id: "t-race", status: "completed", items: [], error: null } },
    } as never);

    // R3-1 + R3-2b: Same-epoch discover() is deduplicated between registry and startTurn(): only ONE model/list runs,
    // resolving the new epoch's `defaultEffort: "high"`.
    const callsBefore = readFileSync(join(dir, "model-list-calls.jsonl"), "utf8").trim().split("\n").length;
    const [d1, d2, turnAfterDetect] = await withDeadline(
      Promise.all([
        adapter.discover(),
        adapter.discover(),
        session.startTurn({ inputId: "in-r3-2b", text: "shared discover", attachments: [] }),
      ]),
      "R3-2b shared discover",
    );
    assert.deepEqual(d1.models, d2.models);
    const callsAfter = readFileSync(join(dir, "model-list-calls.jsonl"), "utf8").trim().split("\n").length;
    assert.equal(callsAfter - callsBefore, 1, "R3-1: concurrent same-epoch discover() calls share one model/list RPC");
    void turnAfterDetect;

    const turns = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(turns.length, 3);
    assert.equal("cyberAccessProgram" in turns[0]!, false, "R3-1: sent once using Workspace B catalog (no Blue)");
    assert.equal(turns[0]?.effort, "low", "R3-1: Workspace B catalog (not A or null) resolved automatic effort");
    assert.equal(turns[1]?.effort, "low", "R3-2a: atomic snapshot preserved Workspace B defaultEffort across detect()");
    assert.equal(turns[2]?.effort, "high", "R3-2b: shared discover resolved new epoch defaultEffort");
    assert.equal(turns[2]?.serviceTier, "priority");
    await session.close();
  } finally {
    releaseModelList();
    detectGateState.release?.();
    await withDeadline(Promise.allSettled(pendingBackground), "finally pendingBackground", 3_000).catch(() => {});
    await adapter.close();
    await processes.stopAll();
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
