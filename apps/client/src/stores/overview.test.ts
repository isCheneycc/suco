import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, ModelSelection, Task, TokenUsage, Turn } from "@suco/protocol";
import type { ConversationState } from "./conversation.ts";
import {
  catalogNameOf,
  contextParts,
  contextUsage,
  formatParticipatingEffort,
  mergeSameModels,
  sameModelKey,
  nativeAgents,
  participatingModels,
  withDelegatedModels,
  writableScope,
} from "./overview.ts";
import { thread } from "./testFixtures.ts";

const CLAUDE: ModelSelection = { provider: "claude", model: "m", effort: null, speed: null, ultracode: false };
const CODEX: ModelSelection = { provider: "codex", model: "gpt", effort: "low", speed: null, ultracode: false };

const usage = (input: number, output: number, context: number | null = null): TokenUsage => ({
  inputTokens: input,
  cachedInputTokens: 0,
  outputTokens: output,
  contextTokens: context,
  contextWindow: context === null ? null : 200_000,
});

const turn = (id: string, ordinal: number, patch: Partial<Turn> = {}): Turn => ({
  id,
  threadId: "t1",
  ordinal,
  status: "completed",
  workspaceId: "w",
  workspaceVersion: 1,
  requestedBy: "user",
  model: CLAUDE,
  freshContext: false,
  undoneAt: null,
  handoff: null,
  checklist: null,
  taskId: null,
  generation: null,
  guest: null,
  nativeTurnId: null,
  interruptRequestedAt: null,
  error: null,
  usage: null,
  createdAt: ordinal,
  startedAt: ordinal,
  completedAt: ordinal,
  ...patch,
});

const tool = (
  id: string,
  ordinal: number,
  name: string,
  input: unknown,
  status: "running" | "completed" = "completed",
): Item => ({
  id,
  threadId: "t1",
  turnId: "a",
  ordinal,
  createdAt: ordinal * 10,
  updatedAt: ordinal * 10 + 5,
  kind: "tool_call",
  tool: { kind: "other", name, input },
  status,
  output: null,
});

function state(turns: Turn[], items: Item[] = []): ConversationState {
  return {
    threadId: "t1",
    sequence: 0,
    turns: new Map(turns.map((t) => [t.id, t])),
    items: new Map(items.map((i) => [i.id, i])),
    requests: new Map(),
    hasMore: false,
    oldestOrdinal: null,
  };
}

describe("participating models", () => {
  test("in order of first use, tokens summed, latest effort kept, the current one marked", () => {
    const s = state([
      turn("a", 1, { usage: usage(100, 20) }),
      turn("b", 2, { model: CODEX, usage: usage(50, 5) }),
      turn("c", 3, { model: { ...CLAUDE, effort: "high" }, usage: usage(10, 1), status: "running" }),
    ]);
    const models = participatingModels(s, thread("t1", { model: { ...CLAUDE, effort: "high" } }));
    assert.deepEqual(
      models.map((m) => [m.selection.model, m.selection.effort, m.turns, m.tokens, m.running, m.current]),
      [
        ["m", "high", 2, 131, true, true],
        ["gpt", "low", 1, 55, false, false],
      ],
    );
  });

  test("a thread with no turns returns an empty list", () => {
    assert.deepEqual(participatingModels(null, thread("t1", { model: CODEX })), []);
    assert.deepEqual(participatingModels(state([]), thread("t1", { model: CODEX })), []);
  });

  test("switching to an unused model after 1 participating model does not add it and clears current", () => {
    const s = state([turn("a", 1, { model: CLAUDE, usage: usage(100, 20) })]);
    const models = participatingModels(s, thread("t1", { model: CODEX }));
    assert.deepEqual(models, [{ selection: CLAUDE, turns: 1, tokens: 120, running: false, current: false }]);
  });

  test("switching to a 3rd unused model after 2 participating models does not add the 3rd", () => {
    const TERRA: ModelSelection = {
      provider: "codex",
      model: "gpt-6.1-terra",
      effort: "high",
      speed: null,
      ultracode: false,
    };
    const s = state([
      turn("a", 1, { model: CLAUDE, usage: usage(10, 5) }),
      turn("b", 2, { model: CODEX, usage: usage(20, 10) }),
    ]);
    const models = participatingModels(s, thread("t1", { model: TERRA }));
    assert.deepEqual(
      models.map((m) => [m.selection.model, m.turns, m.current]),
      [
        ["m", 1, false],
        ["gpt", 1, false],
      ],
    );
  });

  test("switching back to a participating model (exact id or alias) restores current without adding unused models", () => {
    const s = state([
      turn("a", 1, { model: HAIKU_ID, usage: usage(30, 10) }),
      turn("b", 2, { model: CODEX, usage: usage(20, 5) }),
    ]);
    const aliasSelection: ModelSelection = { ...HAIKU, effort: "high" };
    const mergedAlias = mergeSameModels(
      participatingModels(s, thread("t1", { model: aliasSelection })),
      name,
      aliasSelection,
    );
    assert.deepEqual(
      mergedAlias.map((m) => [m.selection.model, m.selection.effort, m.turns, m.current]),
      [
        ["haiku", "high", 1, true],
        ["gpt", "low", 1, false],
      ],
    );

    const unused: ModelSelection = {
      provider: "codex",
      model: "gpt-6.1-terra",
      effort: null,
      speed: null,
      ultracode: false,
    };
    const mergedUnused = mergeSameModels(participatingModels(s, thread("t1", { model: unused })), name, unused);
    assert.deepEqual(
      mergedUnused.map((m) => [m.selection.model, m.turns, m.current]),
      [
        ["claude-haiku-5-5", 1, false],
        ["gpt", 1, false],
      ],
    );

    const delegatedCurrent = mergeSameModels(
      [
        { selection: CODEX, turns: 1, tokens: 10, running: false, current: false },
        { selection: HAIKU_ID, turns: 0, tokens: 0, running: false, current: false, delegated: true },
      ],
      name,
      HAIKU,
    );
    assert.deepEqual(
      delegatedCurrent.map((m) => [m.selection.model, m.current, m.delegated ?? false]),
      [
        ["gpt", false, false],
        ["haiku", true, true],
      ],
    );
  });
});

const HAIKU = { provider: "claude", model: "haiku", effort: null, speed: null, ultracode: false } as const;
const HAIKU_ID = { ...HAIKU, model: "claude-haiku-5-5" };
/** Names as the catalog shows them: the alias and its id are one model. */
const name = (s: { model: string }) => (s.model === "haiku" || s.model === "claude-haiku-5-5" ? "Haiku 5.5" : s.model);

// As Claude's catalog lists it: aliases with their display names, not the ids they resolve to.
const CATALOG = [
  { id: "haiku", label: "Haiku 5.5" },
  { id: "opus", label: "Opus 5.5" },
  { id: "gpt-6-luna", label: "GPT-6-Luna" },
];
const catalogName = (s: { model: string }) => catalogNameOf(s.model, CATALOG) ?? s.model;

describe("catalog name of an id", () => {
  test("its own entry, or the one whose name the id spells", () => {
    assert.equal(catalogNameOf("haiku", CATALOG), "Haiku 5.5");
    assert.equal(catalogNameOf("claude-haiku-5-5", CATALOG), "Haiku 5.5");
    assert.equal(catalogNameOf("claude-opus-5-5", CATALOG), "Opus 5.5");
    assert.equal(catalogNameOf("gpt-6-luna", CATALOG), "GPT-6-Luna");
  });
  test("none for an id the catalog does not name, nor another version", () => {
    assert.equal(catalogNameOf("claude-haiku-4-5", CATALOG), null);
    assert.equal(catalogNameOf("sonnet", CATALOG), null);
    assert.equal(catalogNameOf("x", []), null);
  });
  test("with it, an alias and its full id count once", () => {
    const merged = mergeSameModels(
      [
        { selection: HAIKU, turns: 1, tokens: 3, running: false, current: true },
        { selection: HAIKU_ID, turns: 0, tokens: 0, running: false, current: false, delegated: true },
      ],
      catalogName,
    );
    assert.equal(merged.length, 1);
  });
});

describe("same model under two ids", () => {
  test("an alias and the id it stands for count once, adding up their turns", () => {
    const merged = mergeSameModels(
      [
        { selection: HAIKU, turns: 2, tokens: 10, running: false, current: true },
        { selection: HAIKU_ID, turns: 0, tokens: 0, running: true, current: false, delegated: true },
        { selection: CODEX, turns: 1, tokens: 5, running: false, current: false },
      ],
      name,
    );
    assert.deepEqual(merged, [
      { selection: HAIKU, turns: 2, tokens: 10, running: true, current: true },
      { selection: CODEX, turns: 1, tokens: 5, running: false, current: false },
    ]);
  });

  test("delegated only when every id of it was; the current one's selection stays", () => {
    const merged = mergeSameModels(
      [
        { selection: HAIKU_ID, turns: 0, tokens: 0, running: false, current: false, delegated: true },
        { selection: HAIKU, turns: 0, tokens: 0, running: false, current: false, delegated: true },
      ],
      name,
    );
    assert.deepEqual(merged, [
      { selection: HAIKU_ID, turns: 0, tokens: 0, running: false, current: false, delegated: true },
    ]);
    const current = mergeSameModels(
      [
        { selection: HAIKU_ID, turns: 0, tokens: 0, running: false, current: false, delegated: true },
        { selection: HAIKU, turns: 1, tokens: 0, running: false, current: true },
      ],
      name,
    );
    assert.equal(current[0]!.selection, HAIKU);
    assert.equal(current[0]!.delegated, undefined);
  });
});

describe("context usage", () => {
  test("the current model's latest report", () => {
    const s = state([turn("a", 1, { usage: usage(1, 1, 5000) }), turn("b", 2, { usage: usage(1, 1, 9000) })]);
    assert.deepEqual(contextUsage(s, thread("t1")), { used: 9000, window: 200_000, parts: [] });
  });

  test("skips turns without a report, but not past a switch or /clear", () => {
    const report = turn("a", 1, { usage: usage(1, 1, 5000) });
    assert.deepEqual(contextUsage(state([report, turn("b", 2)]), thread("t1")), {
      used: 5000,
      window: 200_000,
      parts: [],
    });
    assert.equal(contextUsage(state([report, turn("b", 2, { model: CODEX })]), thread("t1", { model: CODEX })), null);
    assert.equal(contextUsage(state([report, turn("b", 2, { freshContext: true })]), thread("t1")), null);
    assert.equal(contextUsage(state([report]), thread("t1", { contextClearPending: true })), null);
  });

  test("a guest's turn is passed over: neither hides the thread's own use nor stands in for it", () => {
    const own = turn("a", 1, { usage: usage(1, 1, 100) });
    const guest = (model: ModelSelection) =>
      turn("b", 2, {
        model,
        usage: usage(1, 1, 900),
        guest: { model, invitedBy: "user", inviter: null, fromTurnId: null, chain: 0, requestId: null, asOf: 0 },
      });
    const expected = { used: 100, window: 200_000, parts: [] };
    assert.deepEqual(contextUsage(state([own, guest(CODEX)]), thread("t1")), expected, "another model as the guest");
    assert.deepEqual(
      contextUsage(state([own, guest({ ...CLAUDE, effort: "high" })]), thread("t1")),
      expected,
      "the same model",
    );
    const freshGuest = { ...guest(CODEX), freshContext: true };
    assert.equal(contextUsage(state([own, freshGuest]), thread("t1")), null, "after /clear, not the old use");
  });

  test("Claude's rows go into the four kinds, in their fixed order; unknown rows are other", () => {
    const categories = [
      { id: "messages", name: "Messages", tokens: 40_000 },
      { id: "system_prompt", name: "System prompt", tokens: 3000 },
      { id: "memory_files", name: "Memory files", tokens: 900 },
      { id: "mcp_tools", name: "MCP tools", tokens: 5000 },
      { id: "skills", name: "Skills", tokens: 1000 },
      { id: "plugins_v2", name: "A later row", tokens: 70 },
      { id: null, name: "Old CLI row", tokens: 30 },
    ];
    assert.deepEqual(contextParts(categories), [
      { group: "conversation", tokens: 40_000 },
      { group: "tools", tokens: 6000 },
      { group: "system", tokens: 3900 },
      { group: "other", tokens: 100 },
    ]);
    assert.deepEqual(contextParts([{ id: "messages", name: "Messages", tokens: 10 }]), [
      { group: "conversation", tokens: 10 },
    ]);
    assert.deepEqual(contextParts(undefined), [], "Codex and older turns say nothing");
    const s = state([turn("a", 1, { usage: { ...usage(1, 1, 9000), contextCategories: categories } })]);
    assert.equal(contextUsage(s, thread("t1"))?.parts.length, 4);
  });
});

describe("native sub-agents", () => {
  test("Claude's Task and Codex's spawn_agent, oldest first; other tools left out", () => {
    const s = state(
      [],
      [
        tool("x", 3, "spawn_agent", { prompt: "Check the tests\nthen report", model: "gpt-6-luna" }, "running"),
        tool("y", 1, "Task", { description: "Find callers", subagent_type: "Explore", prompt: "…" }),
        tool("z", 2, "Read", { file_path: "a.ts" }),
      ],
    );
    assert.deepEqual(nativeAgents(s), [
      {
        itemId: "y",
        name: "Find callers",
        type: "Explore",
        status: "completed",
        startedAt: 10,
        endedAt: 15,
        output: null,
      },
      {
        itemId: "x",
        name: "Check the tests",
        type: "gpt-6-luna",
        status: "running",
        startedAt: 30,
        endedAt: null,
        output: null,
      },
    ]);
  });
});

const spawn = (id: string, ordinal: number, receiver: string) =>
  tool(id, ordinal, "spawn_agent", { prompt: "go", model: "luna", receiverThreadIds: [receiver], agentsStates: {} });
const wait = (id: string, ordinal: number, states: object) =>
  tool(id, ordinal, "collab_wait", { prompt: null, model: null, receiverThreadIds: [], agentsStates: states });

test("Codex: the agent's state comes from the latest call that reported on it; none yet is unknown", () => {
  const s = state(
    [],
    [
      spawn("a", 1, "r1"),
      spawn("b", 2, "r2"),
      wait("w1", 3, { r1: { status: "running", message: null } }),
      wait("w2", 4, { r1: { status: "completed", message: "all green" } }),
    ],
  );
  assert.deepEqual(
    nativeAgents(s).map((a) => [a.itemId, a.status, a.endedAt, a.output]),
    [
      ["a", "completed", 45, "all green"],
      ["b", "unknown", null, null],
    ],
  );
});

test("writable scope by permission mode", () => {
  assert.equal(writableScope("full"), "computer");
  assert.equal(writableScope("plan"), "none");
  assert.equal(writableScope("ask"), "folder");
});

const OPUS = (model: string) => ({ provider: "claude", model, effort: null, speed: null, ultracode: false }) as const;

describe("the same model under several ids (R2-1)", () => {
  // As Claude's init lists them (SDK 0.3.337): `default` and `opus` both resolve to `claude-opus-5-5`.
  const RESOLVED = [
    { id: "default", label: "Default (recommended)", resolvedModel: "claude-opus-5-5" },
    { id: "opus", label: "Opus 5.5", resolvedModel: "claude-opus-5-5" },
    { id: "haiku", label: "Haiku 5.5", resolvedModel: "claude-haiku-5-5" },
  ];
  const key = (s: { model: string }) => sameModelKey(s.model, RESOLVED);

  test("default, opus and claude-opus-5-5 are one model; haiku another", () => {
    assert.equal(key(OPUS("default")), key(OPUS("opus")));
    assert.equal(key(OPUS("opus")), key(OPUS("claude-opus-5-5")));
    assert.notEqual(key(OPUS("haiku")), key(OPUS("opus")));
    assert.equal(key(OPUS("haiku")), key(OPUS("claude-haiku-5-5")));
  });

  test("only they took part: one entry, so the overview hides its models section", () => {
    const merged = mergeSameModels(
      [
        { selection: OPUS("default"), turns: 2, tokens: 10, running: false, current: true },
        { selection: OPUS("opus"), turns: 1, tokens: 5, running: true, current: false },
        { selection: OPUS("claude-opus-5-5"), turns: 0, tokens: 0, running: false, current: false, delegated: true },
      ],
      key,
    );
    assert.equal(merged.length, 1);
    assert.deepEqual(merged[0], { selection: OPUS("default"), turns: 3, tokens: 15, running: true, current: true });
  });

  test("a catalog that does not say what an alias resolves to falls back to its names", () => {
    assert.equal(sameModelKey("haiku", CATALOG), sameModelKey("claude-haiku-5-5", CATALOG));
    assert.notEqual(sameModelKey("default", CATALOG), sameModelKey("opus", CATALOG));
    assert.equal(sameModelKey("x", []), "id:x");
  });
});

const overviewTaskStub = (id: string, childThreadId: string, target: ModelSelection): Task =>
  ({
    id,
    requesterThreadId: "t1",
    childThreadId,
    target,
    status: "completed",
  }) as Task;

describe("applied effort aggregation across turns and delegations", () => {
  const HYDROGEN: ModelSelection = {
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    effort: null,
    speed: null,
    ultracode: false,
  };

  test("participatingModels aggregates appliedEffort & unspecified turns and merges across aliases", () => {
    const s = state([
      turn("t-a", 1, { model: HAIKU, appliedEffort: "medium", effortSource: "override_provider" }),
      turn("t-b", 2, { model: HAIKU_ID, appliedEffort: "high", effortSource: "explicit" }),
      turn("t-c", 3, { model: CODEX, appliedEffort: null, effortSource: "unspecified" }),
    ]);
    const raw = participatingModels(s, thread("t1", { model: HAIKU }));
    assert.deepEqual(raw[0]?.efforts, ["medium"]);
    assert.deepEqual(raw[1]?.efforts, ["high"]);
    assert.equal(raw[2]?.hasUnspecifiedEffort, true);

    const merged = mergeSameModels(raw, name, HAIKU);
    assert.deepEqual(merged[0]?.efforts, ["medium", "high"]);
    assert.equal(merged[1]?.hasUnspecifiedEffort, true);
  });

  test("withDelegatedModels gathers applied efforts from child turns and falls back when child turns are unloaded", () => {
    const base = participatingModels(
      state([turn("m1", 1, { model: HYDROGEN, appliedEffort: "medium", effortSource: "known_default" })]),
      thread("t1", { model: HYDROGEN }),
    );
    const t1 = overviewTaskStub("k1", "c1", HYDROGEN);
    const t2: Task = {
      ...overviewTaskStub("k2", "c2", { ...HYDROGEN, model: "gemini-4-neon" }),
      status: "running",
    };
    const withDel = withDelegatedModels({
      models: base,
      threadId: "t1",
      tasks: [t1, t2],
      hasThread: () => true,
      childTurns: (cid) =>
        cid === "c1"
          ? [
              turn("ct1", 1, {
                threadId: "c1",
                taskId: "k1",
                model: HYDROGEN,
                appliedEffort: "high",
                effortSource: "override_model",
              }),
            ]
          : [],
      resolveFallback: (sel) => (sel.model === "gemini-4-neon" ? "medium" : null),
    });

    assert.deepEqual(withDel[0]?.efforts, ["medium", "high"]);
    assert.deepEqual(withDel[1]?.efforts, ["medium"]);
    assert.equal(withDel[1]?.delegated, true);
  });

  test("formatParticipatingEffort covers single, multiple, mixed unspecified, unknown default, and effort-less models", () => {
    const labels: Record<string, string> = { low: "低", medium: "中", high: "高" };
    const fmt = (
      model: Parameters<typeof formatParticipatingEffort>[0]["model"],
      supportsEfforts = true,
      fallbackEffort: Parameters<typeof formatParticipatingEffort>[0]["fallbackEffort"] = null,
    ) =>
      formatParticipatingEffort({
        model,
        supportsEfforts,
        fallbackEffort,
        effortLabel: (e) => labels[e] ?? e,
        formatSingle: (label) => `推理强度 ${label}`,
        multipleLabel: "多个强度",
        defaultLabel: "默认",
      });

    assert.equal(fmt({ selection: HYDROGEN, turns: 1, tokens: 0, running: false, current: false }, false), null);
    assert.equal(
      fmt({ selection: HYDROGEN, turns: 1, tokens: 0, running: false, current: false, efforts: ["medium"] }),
      "推理强度 中",
    );
    assert.equal(
      fmt({ selection: HYDROGEN, turns: 2, tokens: 0, running: false, current: false, efforts: ["medium", "high"] }),
      "多个强度",
    );
    assert.equal(
      fmt({
        selection: HYDROGEN,
        turns: 2,
        tokens: 0,
        running: false,
        current: false,
        efforts: ["high"],
        hasUnspecifiedEffort: true,
      }),
      "多个强度",
    );
    assert.equal(
      fmt({ selection: HYDROGEN, turns: 0, tokens: 0, running: false, current: false, delegated: true }, true, "high"),
      "推理强度 高",
    );
    assert.equal(
      fmt(
        { selection: HYDROGEN, turns: 1, tokens: 0, running: false, current: false, hasUnspecifiedEffort: true },
        true,
        null,
      ),
      "推理强度 默认",
    );
  });

  test("R1-6: historical unspecified turns and unloaded completed delegations never retroactively rewrite with current settings", () => {
    const labels: Record<string, string> = { low: "低", medium: "中", high: "高" };
    const fmt = (
      model: Parameters<typeof formatParticipatingEffort>[0]["model"],
      fallbackEffort: Parameters<typeof formatParticipatingEffort>[0]["fallbackEffort"],
    ) =>
      formatParticipatingEffort({
        model,
        supportsEfforts: true,
        fallbackEffort,
        effortLabel: (e) => labels[e] ?? e,
        formatSingle: (label) => `推理强度 ${label}`,
        multipleLabel: "多个强度",
        defaultLabel: "默认",
      });

    // 1. Historical Claude turn recorded as unspecified stays "默认" even if fallbackEffort or current selection is now "high".
    const unspecifiedModel = participatingModels(
      state([turn("c-hist", 1, { model: CLAUDE, appliedEffort: null, effortSource: "unspecified" })]),
      thread("t1", { model: { ...CLAUDE, effort: "high" } }),
    )[0]!;
    assert.equal(fmt(unspecifiedModel, "high"), "推理强度 默认");

    // 2. Legacy historical turn with no effortSource and model.effort=null also stays "默认" (not rewritten to "high").
    const legacyModel = participatingModels(
      state([turn("c-legacy", 1, { model: CLAUDE })]),
      thread("t1", { model: { ...CLAUDE, effort: "high" } }),
    )[0]!;
    assert.equal(fmt(legacyModel, "high"), "推理强度 默认");

    // 3. Unloaded completed delegation carries persisted resultAppliedEffort ("high"), immune to current fallback ("medium").
    const completedWithRecorded: Task = {
      ...overviewTaskStub("k-done", "c-done", HYDROGEN),
      resultAppliedEffort: "high",
      resultEffortSource: "override_model",
    };
    const completedLegacy: Task = {
      ...overviewTaskStub("k-leg", "c-leg", { ...HYDROGEN, model: "gemini-4-neon" }),
    };
    const pendingTask: Task = {
      ...overviewTaskStub("k-pend", "c-pend", { ...HYDROGEN, model: "gemini-4-carbon" }),
      status: "pending_approval",
    };
    const withDel = withDelegatedModels({
      models: [],
      threadId: "t1",
      tasks: [completedWithRecorded, completedLegacy, pendingTask],
      hasThread: () => true,
      childTurns: () => [],
      resolveFallback: () => "medium",
    });
    assert.deepEqual(withDel[0]?.efforts, ["high"], "completed task preserves recorded resultAppliedEffort");
    assert.equal(
      withDel[1]?.efforts,
      undefined,
      "legacy completed task without record never consults current settings",
    );
    assert.equal(withDel[1]?.hasUnspecifiedEffort, true);
    assert.deepEqual(withDel[2]?.efforts, ["medium"], "pending_approval task still shows expected fallback");
  });

  test("R1-7: delegated child switching models across follow-ups attributes each turn's effort to its own model", () => {
    const NEON: ModelSelection = { ...HYDROGEN, model: "gemini-4-neon" };
    const t1 = overviewTaskStub("k-multi", "c-multi", HYDROGEN);
    const withDel = withDelegatedModels({
      models: [],
      threadId: "t1",
      tasks: [t1],
      hasThread: () => true,
      childTurns: () => [
        turn("ct1", 1, {
          threadId: "c-multi",
          taskId: "k-multi",
          model: HYDROGEN,
          appliedEffort: "high",
          effortSource: "override_provider",
        }),
        turn("ct2", 2, {
          threadId: "c-multi",
          taskId: "k-multi",
          model: NEON,
          appliedEffort: "low",
          effortSource: "explicit",
        }),
      ],
    });
    assert.deepEqual(
      withDel.map((m) => ({ model: m.selection.model, efforts: m.efforts, delegated: m.delegated })),
      [
        { model: "gemini-4-hydrogen", efforts: ["high"], delegated: true },
        { model: "gemini-4-neon", efforts: ["low"], delegated: true },
      ],
    );

    // Unloaded child session after restart: resultModel ("gemini-4-neon") owns resultAppliedEffort ("low"), NOT original target Hydrogen.
    const unloadedFollowup: Task = {
      ...overviewTaskStub("k-unloaded-switch", "c-unloaded-switch", HYDROGEN),
      resultModel: { ...NEON, effort: "low" },
      resultAppliedEffort: "low",
      resultEffortSource: "explicit",
    };
    const unloadedDel = withDelegatedModels({
      models: [],
      threadId: "t1",
      tasks: [unloadedFollowup],
      hasThread: () => true,
      childTurns: () => [],
    });
    assert.deepEqual(
      unloadedDel.map((m) => ({ model: m.selection.model, efforts: m.efforts, delegated: m.delegated })),
      [{ model: "gemini-4-neon", efforts: ["low"], delegated: true }],
    );
  });
});
