import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Command, ModelInfo, ProviderId, ProviderSnapshot, ProviderStatus } from "@suco/protocol";
import { type CompleteOptions, type HarnessAdapter, NonRetryableCompletionError } from "../harnesses/contract.ts";
import { ProviderRegistry } from "../harnesses/registry.ts";
import { EffectDeferred, EffectWorker } from "../orchestration/effects.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { TITLE_EFFECT, titleHandler, titleReactor } from "./titles.ts";

interface FakeProviderSpec {
  provider: ProviderId;
  status: ProviderStatus;
  models?: ModelInfo[] | null;
  discoveryError?: string | null;
  disabled?: boolean;
  complete?: (prompt: string, options?: CompleteOptions) => Promise<string>;
}

const model = (
  id: string,
  label: string,
  efforts: ModelInfo["efforts"] = ["low", "medium", "high"],
  isDefault = false,
): ModelInfo => ({
  id,
  label,
  efforts,
  defaultEffort: efforts.includes("high") ? "high" : (efforts[0] ?? null),
  speeds: [],
  isDefault,
});

function makeSnapshot(spec: FakeProviderSpec): ProviderSnapshot {
  return {
    provider: spec.provider,
    displayName: spec.provider,
    status: spec.status,
    models: spec.models === undefined ? [] : spec.models,
    commands: [],
    plugins: [],
    discoveryError: spec.discoveryError ?? null,
    quota: null,
    capabilities: {
      steer: true,
      permissionModes: ["plan", "ask", "auto", "review", "full"],
      contextBreakdown: false,
      promptSuggestions: false,
      ultracode: false,
      directGoalClear: false,
      accent: "foreground",
      mcpStatus: true,
    },
    updatedAt: 1_000,
  };
}

const READY: ProviderStatus = {
  state: "ready",
  version: "1.0.0",
  executable: "/usr/bin/fake",
  account: { label: null, plan: null, billing: "subscription" },
};

const titleOperations = {
  identityEpoch: () => 0,
  identityChangedSince: () => false,
  assertAdmission: () => {},
  providerName: (id: ProviderId) => id,
  withOperation: <T>(_provider: ProviderId, run: () => Promise<T>) => run(),
};

function makeRegistry(specs: FakeProviderSpec[]): ProviderRegistry {
  const map = new Map(specs.map((s) => [s.provider, s]));
  return {
    ...titleOperations,
    snapshot: (id: ProviderId) => (map.has(id) ? makeSnapshot(map.get(id)!) : undefined),
    snapshots: () => specs.map((s) => makeSnapshot(s)),
    isDisabled: (provider: ProviderId) => Boolean(map.get(provider)?.disabled),
    adapter: (provider: ProviderId) => {
      const spec = map.get(provider);
      if (!spec) return undefined;
      return {
        provider,
        ...(spec.complete ? { complete: spec.complete } : {}),
      } as unknown as HarnessAdapter;
    },
  } as unknown as ProviderRegistry;
}

function createThreadWithFirstTurn(
  userText = "请帮我排查 Host 重启后队列暂停的问题，顺便补测试",
  linked = false,
  enableReactor = false,
) {
  let clock = 1_000;
  const db = openDatabase(":memory:");
  const orchestrator = new Orchestrator(db, {
    now: () => (clock += 10),
    ...(enableReactor ? { reactor: titleReactor } : {}),
  });
  let seq = 0;
  const run = (command: Command) => orchestrator.dispatch({ commandId: `c-${++seq}`, command });

  run({
    type: "thread.create",
    threadId: "t1",
    projectId: null,
    title: "",
    ...THREAD_DEFAULTS,
    model: { provider: "codex", model: "gpt-6.2-sol", effort: "high", speed: null, ultracode: false },
  });
  if (linked) run({ type: "thread.create", threadId: "b", projectId: null, title: "设计", ...THREAD_DEFAULTS });
  run({
    type: "thread.sendMessage",
    threadId: "t1",
    messageId: "m1",
    ...(linked ? { sessionIds: ["b"] } : {}),
    text: userText,
    resources: [],
    references: [],
  });
  const turn = orchestrator.readModel.activeTurn("t1")!;
  run({ type: "turn.markStarted", threadId: "t1", turnId: turn.id, nativeTurnId: "nt-1", conversation: null });
  run({
    type: "item.record",
    threadId: "t1",
    turnId: turn.id,
    itemId: "a1",
    content: { kind: "assistant_message", text: "好的，我先看一下队列状态和恢复逻辑。" },
  });
  run({
    type: "turn.markCompleted",
    threadId: "t1",
    turnId: turn.id,
    status: "completed",
    error: null,
    usage: null,
  });

  return { db, orchestrator, run, turnId: turn.id };
}

describe("titleHandler", () => {
  test("a changed source account skips automatic titles even with another ready provider", async () => {
    const { orchestrator, turnId } = createThreadWithFirstTurn();
    let calls = 0;
    const registry = makeRegistry([
      {
        provider: "antigravity",
        status: READY,
        models: [model("gemini-4-hydrogen", "Hydrogen", ["low"])],
        complete: async () => {
          calls++;
          return "unexpected";
        },
      },
    ]);
    registry.identityChangedSince = (provider) => provider === "codex";
    assert.deepEqual(await titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never), []);
    assert.equal(calls, 0);
  });

  test("a linked first request keeps automatic naming and sends only the visible title", async () => {
    const { orchestrator, turnId } = createThreadWithFirstTurn("读「设计」[suco-thread:b]", true);
    const registry = makeRegistry([
      {
        provider: "codex",
        status: READY,
        models: [model("gpt-6-luna", "GPT-6 Luna", ["low"])],
        complete: async (prompt) => {
          assert.match(prompt, /读「设计」/);
          assert.doesNotMatch(prompt, /suco-thread/);
          return "设计回顾";
        },
      },
    ]);
    const commands = await titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never);
    assert.deepEqual(commands, [
      { type: "thread.setGeneratedTitle", threadId: "t1", turnId, title: "设计回顾", replaces: "读「设计」" },
    ]);
  });
  test("titleModel = off skips generation without calling any adapter", async () => {
    const { orchestrator, run, turnId } = createThreadWithFirstTurn();
    run({ type: "settings.update", patch: { titleModel: "off" } });
    let calls = 0;
    const registry = makeRegistry([
      {
        provider: "codex",
        status: { state: "checking" },
        complete: async () => {
          calls++;
          return "不应生成";
        },
      },
    ]);
    const commands = await titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never);
    assert.deepEqual(commands, []);
    assert.equal(calls, 0);
  });

  test("policy refusals and uncertain title delivery are terminal on the first outbox attempt", async () => {
    for (const reason of ["isolation refused", "response missing after submission"]) {
      const { db, orchestrator } = createThreadWithFirstTurn("original", false, true);
      let calls = 0;
      const registry = makeRegistry([
        {
          provider: "grok",
          status: READY,
          models: [model("grok-4", "Grok 4")],
          complete: async () => {
            calls++;
            throw new NonRetryableCompletionError(reason);
          },
        },
      ]);
      const worker = new EffectWorker(db, orchestrator, {
        handlers: { [TITLE_EFFECT]: titleHandler(orchestrator, registry) },
        retryDelayMs: () => 0,
      });
      try {
        worker.start();
        await worker.idle();
        assert.equal(calls, 1);
        assert.equal(orchestrator.readModel.thread("t1")?.title, "original");
        const row = db.prepare("SELECT status,attempts,last_error FROM outbox WHERE kind=?").get(TITLE_EFFECT);
        assert.equal(row?.status, "failed");
        assert.equal(row?.attempts, 1);
        assert.match(String(row?.last_error), new RegExp(reason));
      } finally {
        await worker.stop();
        db.close();
      }
    }
  });

  test("explicit titles with a null effort wait for discovery then use the lowest supported effort", async () => {
    const { orchestrator, run, turnId } = createThreadWithFirstTurn();
    run({
      type: "settings.update",
      patch: { titleModel: { provider: "grok", model: "grok-4", effort: null, speed: null, ultracode: false } },
    });
    const calls: (CompleteOptions | undefined)[] = [];
    const spec: FakeProviderSpec = {
      provider: "grok",
      status: READY,
      models: null,
      complete: async (_, options) => {
        calls.push(options);
        return "title";
      },
    };
    const generate = () => titleHandler(orchestrator, makeRegistry([spec]))({ threadId: "t1", turnId }, {} as never);
    await assert.rejects(generate(), EffectDeferred);
    spec.models = [model("grok-4", "Grok 4", ["high", "low"])];
    await generate();
    spec.models = [];
    await generate();
    assert.deepEqual(calls, [{ model: "grok-4", effort: "low", speed: null }]);
  });

  test("automatic titles skip manual-only models but an explicit selection is never substituted", async () => {
    const { orchestrator, run, turnId } = createThreadWithFirstTurn();
    const calls: (CompleteOptions | undefined)[] = [];
    const registry = makeRegistry([
      {
        provider: "grok",
        status: READY,
        models: [
          { ...model("gemini-4-hydrogen", "Hydrogen", ["high"], true), automaticTitle: false },
          model("grok-4.6", "Grok 4.6"),
        ],
        complete: async (_, options) => {
          calls.push(options);
          return "自动标题";
        },
      },
    ]);
    const generate = () => titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never);
    await generate();
    run({
      type: "settings.update",
      patch: {
        titleModel: { provider: "grok", model: "gemini-4-hydrogen", effort: "high", speed: null, ultracode: false },
      },
    });
    await generate();
    assert.deepEqual(calls, [
      { model: "grok-4.6", effort: "low", speed: null },
      { model: "gemini-4-hydrogen", effort: "high", speed: null },
    ]);
  });

  test("titleModel = null picks the first lightweight model in catalog order instead of following the thread provider", async () => {
    // Thread runs on codex, but antigravity appears first with a lightweight model.
    const { orchestrator, turnId } = createThreadWithFirstTurn();
    const received: Array<{ provider: ProviderId; options: CompleteOptions | undefined }> = [];
    const registry = makeRegistry([
      {
        provider: "antigravity",
        status: READY,
        models: [
          model("gemini-4-neon", "Gemini 4 Neon", ["medium", "high"], true),
          model("gemini-4-hydrogen", "Gemini 4 Hydrogen", ["high", "low"]),
        ],
        complete: async (_prompt, options) => {
          received.push({ provider: "antigravity", options });
          return "“排查队列暂停”。";
        },
      },
      {
        provider: "codex",
        status: READY,
        models: [model("gpt-6-luna", "GPT-6 Luna", ["low", "high"])],
        complete: async (_prompt, options) => {
          received.push({ provider: "codex", options });
          return "不应跟会话切 codex";
        },
      },
    ]);
    const commands = await titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never);
    assert.deepEqual(received, [
      { provider: "antigravity", options: { model: "gemini-4-hydrogen", effort: "low", speed: null } },
    ]);
    assert.deepEqual(commands, [
      {
        type: "thread.setGeneratedTitle",
        turnId,
        threadId: "t1",
        title: "排查队列暂停",
        replaces: "请帮我排查 Host 重启后队列暂停的问",
      },
    ]);
  });

  test("titleModel = null checks later ready providers for a lightweight model, and skips disabled providers", async () => {
    const { orchestrator, turnId } = createThreadWithFirstTurn();
    const received: Array<{ provider: ProviderId; options: CompleteOptions | undefined }> = [];
    const registry = makeRegistry([
      {
        provider: "disabled",
        status: READY,
        disabled: true,
        models: [model("example-mini", "Example Mini", ["low", "high"])],
        complete: async (_prompt, options) => {
          received.push({ provider: "disabled", options });
          return "已停用";
        },
      },
      {
        provider: "codex",
        status: READY,
        models: [model("gpt-6.2-sol", "GPT-6.2 Sol", ["medium", "high"], true)],
        complete: async (_prompt, options) => {
          received.push({ provider: "codex", options });
          return "重模型";
        },
      },
      {
        provider: "antigravity",
        status: READY,
        models: [model("gemini-4-flash", "Gemini 4 Flash", ["high", "medium"])],
        complete: async (_prompt, options) => {
          received.push({ provider: "antigravity", options });
          return "轻模型标题";
        },
      },
    ]);
    await titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never);
    assert.deepEqual(received, [
      { provider: "antigravity", options: { model: "gemini-4-flash", effort: "medium", speed: null } },
    ]);
  });

  test("titleModel = null falls back to first ready provider's default model (or models[0]) at lowest effort", async () => {
    const { orchestrator, turnId } = createThreadWithFirstTurn();
    const received: Array<{ provider: ProviderId; options: CompleteOptions | undefined }> = [];
    const registry = makeRegistry([
      {
        provider: "antigravity",
        status: READY,
        models: [
          model("gemini-4-carbon", "Gemini 4 Carbon", ["medium", "high"]),
          model("gemini-4-neon", "Gemini 4 Neon", ["medium", "high"], true),
        ],
        complete: async (_prompt, options) => {
          received.push({ provider: "antigravity", options });
          return "默认模型标题";
        },
      },
      {
        provider: "codex",
        status: READY,
        models: [model("gpt-6.2-sol", "GPT-6.2 Sol", ["low", "high"], true)],
        complete: async (_prompt, options) => {
          received.push({ provider: "codex", options });
          return "不应跟会话切 codex";
        },
      },
    ]);
    await titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never);
    assert.deepEqual(received, [
      { provider: "antigravity", options: { model: "gemini-4-neon", effort: "medium", speed: null } },
    ]);
  });

  test("titleModel = null defers while checking or discovering models, and skips without calling complete when catalog is empty or failed", async () => {
    const { orchestrator, turnId } = createThreadWithFirstTurn();

    // Checking provider -> throws EffectDeferred.
    const checkingRegistry = makeRegistry([
      { provider: "codex", status: { state: "checking" }, models: null, complete: async () => "标题" },
    ]);
    await assert.rejects(
      titleHandler(orchestrator, checkingRegistry)({ threadId: "t1", turnId }, {} as never),
      (err: unknown) => err instanceof EffectDeferred && /ready yet/.test(err.message),
    );

    // Ready provider still discovering models (models === null && discoveryError === null) -> throws EffectDeferred.
    const discoveringRegistry = makeRegistry([
      { provider: "codex", status: READY, models: null, discoveryError: null, complete: async () => "标题" },
    ]);
    await assert.rejects(
      titleHandler(orchestrator, discoveringRegistry)({ threadId: "t1", turnId }, {} as never),
      (err: unknown) => err instanceof EffectDeferred && /ready yet/.test(err.message),
    );

    // Ready provider with empty catalog or failed discovery -> returns [] (matches Settings UI "没有可用模型" / error).
    let calls = 0;
    const emptyCatalogRegistry = makeRegistry([
      {
        provider: "codex",
        status: READY,
        models: [],
        discoveryError: null,
        complete: async () => {
          calls++;
          return "不应调用";
        },
      },
    ]);
    assert.deepEqual(
      await titleHandler(orchestrator, emptyCatalogRegistry)({ threadId: "t1", turnId }, {} as never),
      [],
    );

    const failedDiscoveryRegistry = makeRegistry([
      {
        provider: "codex",
        status: READY,
        models: null,
        discoveryError: "model/list timeout",
        complete: async () => {
          calls++;
          return "不应调用";
        },
      },
    ]);
    assert.deepEqual(
      await titleHandler(orchestrator, failedDiscoveryRegistry)({ threadId: "t1", turnId }, {} as never),
      [],
    );
    assert.equal(calls, 0);
  });

  test("slow model discovery past 4 seconds does not fail the outbox effect and generates title once models arrive", async () => {
    let clock = 1_000;
    const db = openDatabase(":memory:");
    const orchestrator = new Orchestrator(db, { now: () => (clock += 10), reactor: titleReactor });
    let seq = 0;
    const run = (command: Command) => orchestrator.dispatch({ commandId: `c-${++seq}`, command });

    let discoveredModels: ModelInfo[] | null = null;
    const received: Array<{ provider: ProviderId; options: CompleteOptions | undefined }> = [];
    const registry = {
      ...titleOperations,
      snapshot: () => makeSnapshot({ provider: "codex", status: READY, models: discoveredModels }),
      snapshots: () => [
        makeSnapshot({
          provider: "codex",
          status: READY,
          models: discoveredModels,
          discoveryError: null,
        }),
      ],
      isDisabled: () => false,
      adapter: (provider: ProviderId) =>
        provider === "codex"
          ? ({
              provider: "codex",
              complete: async (_prompt: string, options?: CompleteOptions) => {
                received.push({ provider: "codex", options });
                return "慢速目录后的标题";
              },
            } as unknown as HarnessAdapter)
          : undefined,
    } as unknown as ProviderRegistry;

    const worker = new EffectWorker(db, orchestrator, {
      handlers: { [TITLE_EFFECT]: titleHandler(orchestrator, registry) },
      now: () => clock,
    });
    worker.start();

    run({
      type: "thread.create",
      threadId: "t1",
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      model: { provider: "codex", model: "gpt-6.2-sol", effort: "high", speed: null, ultracode: false },
    });
    run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m1",
      text: "请帮我排查 Host 重启后队列暂停的问题，顺便补测试",
      resources: [],
      references: [],
    });
    const turn = orchestrator.readModel.activeTurn("t1")!;
    run({ type: "turn.markStarted", threadId: "t1", turnId: turn.id, nativeTurnId: "nt-1", conversation: null });
    run({
      type: "item.record",
      threadId: "t1",
      turnId: turn.id,
      itemId: "a1",
      content: { kind: "assistant_message", text: "好的，我先看一下。" },
    });
    run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    await worker.idle();

    // Advance 10 seconds across 5 deferral intervals (> 3.75s default failure backoff): effect stays pending with 0 attempts.
    for (let i = 0; i < 5; i++) {
      clock += 2_000;
      worker.wake();
      await worker.idle();
    }
    const pendingRow = db.prepare("SELECT status, attempts FROM outbox WHERE kind = ?").get(TITLE_EFFECT) as {
      status: string;
      attempts: number;
    };
    assert.deepEqual({ ...pendingRow }, { status: "pending", attempts: 0 });
    assert.equal(received.length, 0);

    // Models finally arrive and provider change wakes the deferred effect immediately.
    discoveredModels = [
      model("gpt-6.2-sol", "GPT-6.2 Sol", ["low", "high"], true),
      model("gpt-6-luna", "GPT-6 Luna", ["low", "high"]),
    ];
    worker.wakeDeferred(TITLE_EFFECT);
    await worker.idle();
    await worker.stop();

    assert.deepEqual(received, [{ provider: "codex", options: { model: "gpt-6-luna", effort: "low", speed: null } }]);
    assert.equal(orchestrator.readModel.thread("t1")?.title, "慢速目录后的标题");
  });

  test("refreshing after a prior empty catalog does not finish the title effect early before new models arrive", async () => {
    let clock = 1_000;
    const db = openDatabase(":memory:");
    const orchestrator = new Orchestrator(db, { now: () => (clock += 10), reactor: titleReactor });
    let seq = 0;
    const run = (command: Command) => orchestrator.dispatch({ commandId: `c-${++seq}`, command });

    let refreshCount = 0;
    let releaseDetect!: () => void;
    let releaseDiscover!: () => void;
    const detectGate = new Promise<void>((resolve) => {
      releaseDetect = resolve;
    });
    const discoverGate = new Promise<void>((resolve) => {
      releaseDiscover = resolve;
    });
    const received: Array<{ provider: ProviderId; options: CompleteOptions | undefined }> = [];

    const adapter = {
      provider: "codex" as const,
      displayName: "Codex",
      capabilities: {
        steer: true,
        permissionModes: ["plan", "ask", "auto", "review", "full"],
        contextBreakdown: false,
        promptSuggestions: false,
        ultracode: false,
        directGoalClear: false,
        accent: "foreground" as const,
        mcpStatus: true,
      },
      detect: async () => {
        refreshCount++;
        if (refreshCount >= 2) await detectGate;
        return READY;
      },
      discover: async () => {
        if (refreshCount === 1) return { models: [], commands: [], plugins: [] };
        await discoverGate;
        return {
          models: [
            model("gpt-6.2-sol", "GPT-6.2 Sol", ["low", "high"], true),
            model("gpt-6-luna", "GPT-6 Luna", ["low", "high"]),
          ],
          commands: [],
          plugins: [],
        };
      },
      readQuota: async () => ({ state: "unavailable" as const }),
      onQuotaChanged: () => () => {},
      openSession: async () => {
        throw new Error("unused");
      },
      complete: async (_prompt: string, options?: CompleteOptions) => {
        received.push({ provider: "codex", options });
        return "刷新后生成的标题";
      },
      close: async () => {},
    } as unknown as HarnessAdapter;

    const registry = new ProviderRegistry([adapter], { log: () => {}, quotaIntervalMs: 0 });
    await registry.refresh("codex");
    assert.deepEqual(registry.snapshot("codex")?.models, []);

    const worker = new EffectWorker(db, orchestrator, {
      handlers: { [TITLE_EFFECT]: titleHandler(orchestrator, registry) },
      now: () => clock,
    });
    const unsub = registry.onChange(() => worker.wakeDeferred(TITLE_EFFECT));
    worker.start();

    // Start a refresh while the first turn completes.
    const secondRefresh = registry.refresh("codex");
    assert.equal(registry.snapshot("codex")?.status.state, "checking");
    assert.equal(registry.snapshot("codex")?.models, null);

    run({
      type: "thread.create",
      threadId: "t1",
      projectId: null,
      title: "",
      ...THREAD_DEFAULTS,
      model: { provider: "codex", model: "gpt-6.2-sol", effort: "high", speed: null, ultracode: false },
    });
    run({
      type: "thread.sendMessage",
      threadId: "t1",
      messageId: "m1",
      text: "请帮我排查 Host 重启后队列暂停的问题，顺便补测试",
      resources: [],
      references: [],
    });
    const turn = orchestrator.readModel.activeTurn("t1")!;
    run({ type: "turn.markStarted", threadId: "t1", turnId: turn.id, nativeTurnId: "nt-1", conversation: null });
    run({
      type: "item.record",
      threadId: "t1",
      turnId: turn.id,
      itemId: "a1",
      content: { kind: "assistant_message", text: "好的，我先看一下。" },
    });
    run({
      type: "turn.markCompleted",
      threadId: "t1",
      turnId: turn.id,
      status: "completed",
      error: null,
      usage: null,
    });
    await worker.idle();

    // detect() settles to ready before discover() returns: onChange wakes the worker, but models is null (not stale []),
    // so the title effect stays pending instead of exiting early with [].
    const detectReady = new Promise<void>((resolve) => {
      const stop = registry.onChange(() => {
        if (registry.snapshot("codex")?.status.state === "ready") {
          stop();
          resolve();
        }
      });
    });
    releaseDetect();
    await detectReady;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await worker.idle();
    assert.equal(registry.snapshot("codex")?.status.state, "ready");
    assert.equal(registry.snapshot("codex")?.models, null);
    const midRow = db.prepare("SELECT status, attempts FROM outbox WHERE kind = ?").get(TITLE_EFFECT) as {
      status: string;
      attempts: number;
    };
    assert.deepEqual({ ...midRow }, { status: "pending", attempts: 0 });
    assert.equal(received.length, 0);

    // discover() now returns the new models -> onChange wakes the worker and title generation succeeds.
    releaseDiscover();
    await secondRefresh;
    await worker.idle();
    unsub();
    await worker.stop();
    await registry.stop();

    assert.deepEqual(received, [{ provider: "codex", options: { model: "gpt-6-luna", effort: "low", speed: null } }]);
    assert.equal(orchestrator.readModel.thread("t1")?.title, "刷新后生成的标题");
  });

  test("titleModel = ModelSelection invokes only the selected provider with model, effort, and speed", async () => {
    const { orchestrator, run, turnId } = createThreadWithFirstTurn();
    run({
      type: "settings.update",
      patch: {
        titleModel: {
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          effort: "low",
          speed: "fast",
          ultracode: false,
        },
      },
    });
    const calls: Array<{ provider: ProviderId; options: CompleteOptions | undefined }> = [];
    const registry = makeRegistry([
      {
        provider: "codex",
        status: READY,
        complete: async (_prompt, options) => {
          calls.push({ provider: "codex", options });
          return "不应调用 codex";
        },
      },
      {
        provider: "antigravity",
        status: READY,
        complete: async (_prompt, options) => {
          calls.push({ provider: "antigravity", options });
          return "排查队列暂停问题";
        },
      },
    ]);
    const commands = (await titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never)) ?? [];
    assert.deepEqual(calls, [
      {
        provider: "antigravity",
        options: { model: "gemini-4-hydrogen", effort: "low", speed: "fast" },
      },
    ]);
    assert.equal(commands.length, 1);
    assert.equal(commands[0]?.type, "thread.setGeneratedTitle");
    if (commands[0]?.type === "thread.setGeneratedTitle") {
      assert.equal(commands[0].title, "排查队列暂停问题");
    }
  });

  test("titleModel = ModelSelection whose provider is disabled returns [] without falling back", async () => {
    const { orchestrator, run, turnId } = createThreadWithFirstTurn();
    run({
      type: "settings.update",
      patch: {
        disabledProviders: ["antigravity"],
        titleModel: {
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          effort: "low",
          speed: null,
          ultracode: false,
        },
      },
    });
    let calls = 0;
    const registry = makeRegistry([
      {
        provider: "codex",
        status: READY,
        complete: async () => {
          calls++;
          return "不应兜底";
        },
      },
      {
        provider: "antigravity",
        status: READY,
        disabled: true,
        complete: async () => {
          calls++;
          return "不应调用已停用提供方";
        },
      },
    ]);
    const commands = await titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never);
    assert.deepEqual(commands, []);
    assert.equal(calls, 0);
  });

  test("titleModel = ModelSelection throws to retry when selected provider is checking, and skips when not_logged_in", async () => {
    const { orchestrator, run, turnId } = createThreadWithFirstTurn();
    run({
      type: "settings.update",
      patch: {
        titleModel: {
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          effort: "low",
          speed: null,
          ultracode: false,
        },
      },
    });
    const checkingRegistry = makeRegistry([
      { provider: "codex", status: READY, complete: async () => "不应该用 codex" },
      { provider: "antigravity", status: { state: "checking" }, complete: async () => "标题" },
    ]);
    await assert.rejects(
      titleHandler(orchestrator, checkingRegistry)({ threadId: "t1", turnId }, {} as never),
      /not ready yet/,
    );

    let called = false;
    const loggedOutRegistry = makeRegistry([
      { provider: "codex", status: READY, complete: async () => ((called = true), "不应该用 codex") },
      {
        provider: "antigravity",
        status: { state: "not_logged_in", version: "1.5.28", message: "login required" },
        complete: async () => ((called = true), "标题"),
      },
    ]);
    const commands = await titleHandler(orchestrator, loggedOutRegistry)({ threadId: "t1", turnId }, {} as never);
    assert.deepEqual(commands, []);
    assert.equal(called, false);
  });

  test("manual rename before generation skips calling complete", async () => {
    const { orchestrator, run, turnId } = createThreadWithFirstTurn();
    run({ type: "thread.rename", threadId: "t1", title: "手动标题" });
    let called = false;
    const registry = makeRegistry([
      {
        provider: "codex",
        status: READY,
        complete: async () => {
          called = true;
          return "自动标题";
        },
      },
    ]);
    const commands = await titleHandler(orchestrator, registry)({ threadId: "t1", turnId }, {} as never);
    assert.deepEqual(commands, []);
    assert.equal(called, false);
  });
});
