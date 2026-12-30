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
  modelChildTasks,
  sameModelKey,
  nativeAgents,
  orderOverviewAgents,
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
        ["haiku-5-5", 1, false],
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
const HAIKU_ID = { ...HAIKU, model: "haiku-5-5" };
/** Names as the catalog shows them: the alias and its id are one model. */
const name = (s: { model: string }) => (s.model === "haiku" || s.model === "haiku-5-5" ? "Haiku 5.5" : s.model);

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
    assert.equal(catalogNameOf("haiku-5-5", CATALOG), "Haiku 5.5");
    assert.equal(catalogNameOf("opus-5-5", CATALOG), "Opus 5.5");
    assert.equal(catalogNameOf("gpt-6-luna", CATALOG), "GPT-6-Luna");
  });
  test("none for an id the catalog does not name, nor another version", () => {
    assert.equal(catalogNameOf("haiku-4-5", CATALOG), null);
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
  test("Codex spawn_agent, Antigravity invoke_subagent, and legacy Task are projected; run_workflow and other tools are left out", () => {
    const agyTurn = turn("a", 1, {
      model: { provider: "antigravity", model: "gemini-4-neon", effort: "high", speed: null, ultracode: false },
      appliedEffort: "high",
      effortSource: "explicit",
    });
    const s = state(
      [agyTurn],
      [
        tool(
          "x",
          3,
          "spawn_agent",
          { prompt: "Check the tests\nthen report", model: "gpt-6-luna", reasoningEffort: "low" },
          "running",
        ),
        tool("y", 1, "Task", { description: "Find callers", subagent_type: "Explore", prompt: "…" }),
        tool("z", 2, "Read", { file_path: "a.ts" }),
        tool("w", 4, "run_workflow", { Description: "Audit pipeline" }),
        tool("ag1", 5, "invoke_subagent", {
          TypeName: "self",
          Role: "Journal Engineer",
          Prompt: "Implement M2-A",
          Model: "inherit",
        }),
        tool("ag2", 6, "invoke_subagent", {
          TypeName: "self",
          Role: "Snapshot Engineer",
          Prompt: "Implement M2-B",
          Model: "Gemini Neon (XHigh)",
        }),
        tool("ag3", 7, "invoke_subagent", {
          TypeName: "research",
          Role: "Chapter Researcher",
          Prompt: "Find chapters",
          Model: "flash",
        }),
      ],
    );
    assert.deepEqual(nativeAgents(s), [
      {
        itemId: "y",
        name: "Find callers",
        provider: "antigravity",
        model: null,
        effort: null,
        type: "Explore",
        prompt: "…",
        status: "completed",
        startedAt: 10,
        lastActivityAt: 15,
        endedAt: 15,
        output: null,
      },
      {
        itemId: "x",
        name: "Check the tests",
        provider: "codex",
        model: "gpt-6-luna",
        effort: "low",
        type: "gpt-6-luna",
        prompt: "Check the tests\nthen report",
        status: "running",
        startedAt: 30,
        lastActivityAt: 35,
        endedAt: null,
        output: null,
      },
      {
        itemId: "ag1",
        name: "Journal Engineer",
        provider: "antigravity",
        model: "gemini-4-neon",
        effort: "high",
        type: "self",
        prompt: "Implement M2-A",
        status: "launched",
        noFollowUpStatus: true,
        startedAt: 50,
        lastActivityAt: 55,
        endedAt: null,
        output: null,
      },
      {
        itemId: "ag2",
        name: "Snapshot Engineer",
        provider: "antigravity",
        model: "Gemini Neon",
        effort: "xhigh",
        type: "self",
        prompt: "Implement M2-B",
        status: "launched",
        noFollowUpStatus: true,
        startedAt: 60,
        lastActivityAt: 65,
        endedAt: null,
        output: null,
      },
      {
        itemId: "ag3",
        name: "Chapter Researcher",
        provider: "antigravity",
        model: "Flash",
        effort: null,
        type: "research",
        prompt: "Find chapters",
        status: "launched",
        noFollowUpStatus: true,
        startedAt: 70,
        lastActivityAt: 75,
        endedAt: null,
        output: null,
      },
    ]);
  });

  test("Antigravity invoke_subagent supports failed launches and legacy Subagents batch arrays", () => {
    const failedItem: Item = {
      id: "ag-fail",
      threadId: "t1",
      turnId: "a",
      ordinal: 1,
      createdAt: 10,
      updatedAt: 15,
      kind: "tool_call",
      tool: {
        kind: "other",
        name: "invoke_subagent",
        input: { Role: "Broken Worker", Prompt: "Run", Model: "Gemini Carbon (Medium)" },
        category: "agent",
      },
      status: "failed",
      output: "quota exceeded",
    };
    const batchItem = tool("ag-batch", 2, "invoke_subagent", {
      Subagents: [
        { Role: "Worker A", Prompt: "Do A", Model: "Gemini Neon (High)" },
        { Role: "Worker B", Prompt: "Do B", Model: "flash_lite" },
      ],
    });
    const list = nativeAgents(state([], [failedItem, batchItem]));
    assert.deepEqual(
      list.map((a) => [a.itemId, a.name, a.model, a.effort, a.status, a.endedAt, a.output]),
      [
        ["ag-fail", "Broken Worker", "Gemini Carbon", "medium", "failed", 15, "quota exceeded"],
        ["ag-batch:0", "Worker A", "Gemini Neon", "high", "launched", null, null],
        ["ag-batch:1", "Worker B", "Flash Lite", null, "launched", null, null],
      ],
    );
  });

  test("orderOverviewAgents pins confirmed running first, then orders remaining by lastActivityAt descending without pinning launched/unknown", () => {
    const ordered = orderOverviewAgents([
      {
        itemId: "old-launched",
        name: "Old launched",
        provider: "antigravity",
        model: "Gemini Neon",
        effort: "high",
        type: "self",
        prompt: null,
        status: "launched",
        startedAt: 10,
        lastActivityAt: 15,
        endedAt: null,
        output: null,
      },
      {
        itemId: "done-recent",
        name: "Recent done",
        provider: "codex",
        model: "gpt-6.3-astra",
        effort: "high",
        type: "gpt-6.3-astra",
        prompt: null,
        status: "completed",
        startedAt: 20,
        lastActivityAt: 80,
        endedAt: 80,
        output: "ok",
      },
      {
        itemId: "running-1",
        name: "Running",
        provider: "codex",
        model: "gpt-6.3-astra",
        effort: "medium",
        type: "gpt-6.3-astra",
        prompt: null,
        status: "running",
        startedAt: 30,
        lastActivityAt: 35,
        endedAt: null,
        output: null,
      },
      {
        itemId: "unknown-latest",
        name: "Unknown latest",
        provider: "codex",
        model: "gpt-6.2-sol",
        effort: null,
        type: "gpt-6.2-sol",
        prompt: null,
        status: "unknown",
        startedAt: 25,
        lastActivityAt: 95,
        endedAt: null,
        output: null,
      },
    ]);
    assert.deepEqual(
      ordered.map((a) => a.itemId),
      ["running-1", "unknown-latest", "done-recent", "old-launched"],
    );
  });

  test("Antigravity inherit respects unspecified parent turn effort and never fabricates model/effort on Host-truncated input", () => {
    const unspecifiedTurn = turn("a", 1, {
      model: { provider: "antigravity", model: "gemini-4-neon", effort: "high", speed: null, ultracode: false },
      appliedEffort: null,
      effortSource: "unspecified",
    });
    const truncatedItem: Item = {
      id: "ag-trunc",
      threadId: "t1",
      turnId: "a",
      ordinal: 2,
      createdAt: 20,
      updatedAt: 25,
      kind: "tool_call",
      tool: {
        kind: "other",
        name: "invoke_subagent",
        title: "Huge Prompt Worker",
        input: { truncated: true, preview: '{"TypeName":"self","Model":"flash","Prompt":"..."}' },
        category: "agent",
      },
      status: "completed",
      output: null,
    };
    const list = nativeAgents(
      state(
        [unspecifiedTurn],
        [
          tool("ag-inh", 1, "invoke_subagent", {
            TypeName: "self",
            Role: "Inherited Worker",
            Prompt: "Check",
            Model: "inherit",
          }),
          truncatedItem,
        ],
      ),
    );
    assert.deepEqual(
      list.map((a) => [a.itemId, a.name, a.model, a.effort, a.prompt, a.status]),
      [
        ["ag-inh", "Inherited Worker", "gemini-4-neon", null, "Check", "launched"],
        ["ag-trunc", "Huge Prompt Worker", null, null, null, "launched"],
      ],
    );
  });
});

const spawn = (id: string, ordinal: number, receiver: string, effort?: string, states: object = {}) =>
  tool(id, ordinal, "spawn_agent", {
    prompt: "go",
    model: "luna",
    ...(effort ? { reasoningEffort: effort } : {}),
    receiverThreadIds: [receiver],
    agentsStates: states,
  });
const wait = (id: string, ordinal: number, states: object, updatedAt?: number): Item => ({
  ...tool(id, ordinal, "collab_wait", { prompt: null, model: null, receiverThreadIds: [], agentsStates: states }),
  ...(updatedAt !== undefined ? { updatedAt } : {}),
});

test("Codex: pendingInit maps to launched, spawn errors are preserved, blank status is ignored, and reports resolve by updatedAt then ordinal", () => {
  const s = state(
    [],
    [
      spawn("a", 1, "r1", "high", { r1: { status: "pendingInit", message: null } }),
      spawn("b", 2, "r2", "low", { r2: { status: "errored", message: "init failed" } }),
      spawn("c", 3, "r3"),
      // `w1` started earlier (ordinal 4) but completed LATER (updatedAt: 200) than `send` (ordinal 5, updatedAt: 100).
      wait(
        "w1",
        4,
        { r1: { status: "completed", message: "all green" }, r3: { status: "notFound", message: null } },
        200,
      ),
      {
        ...tool("send", 5, "collab_sendInput", {
          prompt: "follow up",
          model: null,
          receiverThreadIds: ["r1"],
          agentsStates: { r1: { status: "running", message: null } },
        }),
        updatedAt: 100,
      },
      // Blank/null status must not overwrite an existing valid report.
      wait("w-blank", 6, { r1: { status: "", message: null }, r2: { status: null, message: null } }, 300),
      // Equal updatedAt breaks ties by higher ordinal.
      wait("w-tie-1", 7, { r3: { status: "pendingInit", message: null } }, 250),
      wait("w-tie-2", 8, { r3: { status: "running", message: null } }, 250),
    ],
  );
  assert.deepEqual(
    nativeAgents(s).map((a) => [a.itemId, a.effort, a.status, a.lastActivityAt, a.endedAt, a.output]),
    [
      ["a", "high", "completed", 200, 200, "all green"],
      ["b", "low", "failed", 25, 25, "init failed"],
      ["c", null, "running", 250, null, null],
    ],
  );

  // Pure pendingInit with no later report stays `launched` and keeps lastActivityAt while endedAt is null.
  const onlyPending = nativeAgents(
    state([], [spawn("p", 1, "rp", "medium", { rp: { status: "pendingInit", message: null } })]),
  );
  assert.deepEqual(
    onlyPending.map((a) => [a.itemId, a.status, a.lastActivityAt, a.endedAt]),
    [["p", "launched", 15, null]],
  );
});

test("Codex 0.179+ subAgentActivity lifecycle: agentPath naming, completion, follow-up interacted, deduplication, and model switching", () => {
  const codexTurn = turn("turn-codex", 1, {
    model: { provider: "codex", model: "gpt-6.1-terra", effort: "medium", speed: null, ultracode: false },
    appliedEffort: "medium",
    effortSource: "explicit",
  });
  const agyTurn = turn("turn-agy", 2, {
    model: { provider: "antigravity", model: "gemini-4-neon", effort: "high", speed: null, ultracode: false },
    appliedEffort: "high",
    effortSource: "explicit",
  });
  const s = state(
    [codexTurn, agyTurn],
    [
      // subAgentActivity(started) for /root/first & /root/second
      {
        ...tool("sa-1", 1, "spawn_agent", {
          prompt: null,
          model: "gpt-6.1-terra",
          reasoningEffort: "medium",
          agentPath: "/root/first",
          receiverThreadIds: ["sub-1"],
          agentsStates: { "sub-1": { status: "running", message: null } },
        }),
        turnId: "turn-codex",
        createdAt: 100,
        updatedAt: 100,
      },
      // Duplicate spawn_agent for same receiverThreadId (e.g. legacy + subAgentActivity both present) merges cleanly.
      {
        ...tool("sa-1-dup", 2, "spawn_agent", {
          prompt: "Say one sentence",
          model: "gpt-6.1-terra",
          reasoningEffort: "medium",
          receiverThreadIds: ["sub-1"],
          agentsStates: {},
        }),
        turnId: "turn-codex",
        createdAt: 101,
        updatedAt: 101,
      },
      {
        ...tool("sa-2", 3, "spawn_agent", {
          prompt: null,
          model: "gpt-6.1-terra",
          reasoningEffort: "medium",
          agentPath: "/root/second",
          receiverThreadIds: ["sub-2"],
          agentsStates: { "sub-2": { status: "running", message: null } },
        }),
        turnId: "turn-codex",
        createdAt: 110,
        updatedAt: 110,
      },
      // sub-1 completes with output, then receives ambiguous `interacted` (shared by queued send_message):
      // M1: must preserve `completed` status and output while bumping `lastActivityAt`.
      {
        ...tool("c-1", 4, "collab_completed", {
          prompt: null,
          model: null,
          agentPath: "/root/first",
          receiverThreadIds: ["sub-1"],
          agentsStates: { "sub-1": { status: "completed", message: "Sheep in the clouds" } },
        }),
        turnId: "turn-codex",
        updatedAt: 140,
      },
      {
        ...tool("f-1", 5, "collab_interacted", {
          prompt: null,
          model: null,
          agentPath: "/root/first",
          receiverThreadIds: ["sub-1"],
          agentsStates: {},
        }),
        turnId: "turn-codex",
        updatedAt: 200,
      },
      // sub-2 finishes with a message on collab_wait, followed by message-less collab_completed: message is preserved.
      {
        ...tool("w-2", 6, "collab_wait", {
          prompt: null,
          model: null,
          receiverThreadIds: ["sub-2"],
          agentsStates: { "sub-2": { status: "completed", message: "Cloud like a cat" } },
        }),
        turnId: "turn-codex",
        updatedAt: 150,
      },
      {
        ...tool("c-2", 7, "collab_completed", {
          prompt: null,
          model: null,
          agentPath: "/root/second",
          receiverThreadIds: ["sub-2"],
          agentsStates: { "sub-2": { status: "completed", message: null } },
        }),
        turnId: "turn-codex",
        updatedAt: 160,
      },
      // Historical Antigravity subagent with generic title "Run invoke_subagent" and truncated input falls back cleanly.
      {
        id: "ag-generic",
        threadId: "t1",
        turnId: "turn-agy",
        ordinal: 8,
        createdAt: 250,
        updatedAt: 255,
        kind: "tool_call",
        tool: {
          kind: "other",
          name: "invoke_subagent",
          title: "Run invoke_subagent",
          input: { truncated: true, preview: "{...}" },
          category: "agent",
        },
        status: "completed",
        output: null,
      },
    ],
  );

  // Even after the thread switches active model to Antigravity (or another Codex model), all historical native
  // sub-agents from previous turns stay visible with their original provider/model/effort.
  const switchedThread = thread("t1", {
    model: { provider: "antigravity", model: "gemini-4-neon", effort: "high", speed: null, ultracode: false },
  });
  const agents = nativeAgents(s, switchedThread);
  assert.deepEqual(
    agents.map((a) => [
      a.itemId,
      a.name,
      a.provider,
      a.model,
      a.effort,
      a.status,
      a.lastActivityAt,
      a.endedAt,
      a.prompt,
      a.output,
    ]),
    [
      [
        "sa-1",
        "first",
        "codex",
        "gpt-6.1-terra",
        "medium",
        "completed",
        200,
        140,
        "Say one sentence",
        "Sheep in the clouds",
      ],
      ["sa-2", "second", "codex", "gpt-6.1-terra", "medium", "completed", 160, 160, null, "Cloud like a cat"],
      ["ag-generic", "子 Agent", "antigravity", null, null, "launched", 255, null, null, null],
    ],
  );
  // None are falsely pinned as `running`; ordered by `lastActivityAt` descending.
  assert.deepEqual(
    orderOverviewAgents(agents).map((a) => a.itemId),
    ["ag-generic", "sa-1", "sa-2"],
  );
});

test("M3 & S3: Codex startup snapshots never regress terminal states, message retention and legacy/new dedup are order-independent", () => {
  // 1. Late `pendingInit` or duplicate `started` after `completed` must never regress status or clear output.
  const lateStartup = nativeAgents(
    state(
      [],
      [
        {
          ...tool("s1", 1, "spawn_agent", {
            prompt: null,
            model: "gpt-6.1-terra",
            reasoningEffort: "medium",
            agentPath: "/root/a",
            receiverThreadIds: ["r1"],
            agentsStates: { r1: { status: "running", message: null } },
          }),
          updatedAt: 10,
        },
        {
          ...tool("done", 2, "collab_wait", {
            prompt: null,
            model: null,
            receiverThreadIds: ["r1"],
            agentsStates: { r1: { status: "completed", message: "RESULT" } },
          }),
          updatedAt: 20,
        },
        {
          ...tool("late-legacy", 3, "spawn_agent", {
            prompt: "Do task",
            model: "gpt-6-requested",
            reasoningEffort: "low",
            receiverThreadIds: ["r1"],
            agentsStates: { r1: { status: "pendingInit", message: null } },
          }),
          updatedAt: 50,
        },
        {
          ...tool("late-dup-started", 4, "spawn_agent", {
            prompt: null,
            model: "gpt-6.1-terra",
            reasoningEffort: "medium",
            agentPath: "/root/a",
            receiverThreadIds: ["r1"],
            agentsStates: { r1: { status: "running", message: null } },
          }),
          updatedAt: 60,
        },
      ],
    ),
  );
  assert.equal(lateStartup.length, 1);
  assert.equal(lateStartup[0]!.status, "completed");
  assert.equal(lateStartup[0]!.output, "RESULT");

  // 2. Message-less `completed` (t=40) and message-carrying `completed` (t=30) give identical output in BOTH ordinal orders.
  const makeMsgCase = (msgFirst: boolean) =>
    nativeAgents(
      state(
        [],
        [
          {
            ...tool("s", 1, "spawn_agent", {
              prompt: null,
              model: "gpt-6.1-terra",
              agentPath: "/root/m",
              receiverThreadIds: ["rm"],
              agentsStates: { rm: { status: "running", message: null } },
            }),
            updatedAt: 10,
          },
          {
            ...tool("c-a", msgFirst ? 2 : 3, "collab_wait", {
              prompt: null,
              model: null,
              receiverThreadIds: ["rm"],
              agentsStates: { rm: { status: "completed", message: "RESULT" } },
            }),
            updatedAt: 30,
          },
          {
            ...tool("c-b", msgFirst ? 3 : 2, "collab_completed", {
              prompt: null,
              model: null,
              agentPath: "/root/m",
              receiverThreadIds: ["rm"],
              agentsStates: { rm: { status: "completed", message: null } },
            }),
            updatedAt: 40,
          },
        ],
      ),
    );
  assert.equal(makeMsgCase(true)[0]!.output, "RESULT");
  assert.equal(makeMsgCase(false)[0]!.output, "RESULT");

  // 3. A newer confirmed `running` round does NOT leak an earlier round's completed output into the new round's message-less completion.
  const multiRound = nativeAgents(
    state(
      [],
      [
        {
          ...tool("s", 1, "spawn_agent", {
            prompt: null,
            model: "gpt-6.1-terra",
            agentPath: "/root/r",
            receiverThreadIds: ["rr"],
            agentsStates: { rr: { status: "running", message: null } },
          }),
          updatedAt: 10,
        },
        {
          ...tool("done-1", 2, "collab_wait", {
            prompt: null,
            model: null,
            receiverThreadIds: ["rr"],
            agentsStates: { rr: { status: "completed", message: "ROUND 1" } },
          }),
          updatedAt: 20,
        },
        {
          ...tool("run-2", 3, "collab_sendInput", {
            prompt: "Round 2",
            model: null,
            receiverThreadIds: ["rr"],
            agentsStates: { rr: { status: "running", message: null } },
          }),
          updatedAt: 50,
        },
        {
          ...tool("done-2", 4, "collab_completed", {
            prompt: null,
            model: null,
            agentPath: "/root/r",
            receiverThreadIds: ["rr"],
            agentsStates: { rr: { status: "completed", message: null } },
          }),
          updatedAt: 80,
        },
      ],
    ),
  );
  assert.equal(multiRound[0]!.status, "completed");
  assert.equal(multiRound[0]!.output, null);

  // 4. S3: Legacy `collabAgentToolCall(spawnAgent)` and new `subAgentActivity(started)` merge identically regardless of arrival order:
  // resolved model/effort & agentPath name from subAgentActivity + prompt from legacy spawnAgent.
  const legacySpawn = (ordinal: number) => ({
    ...tool("leg", ordinal, "spawn_agent", {
      prompt: "Inspect storage layer",
      model: "gpt-6-requested",
      reasoningEffort: "low",
      receiverThreadIds: ["rz"],
      agentsStates: {},
    }),
    createdAt: 100,
    updatedAt: 100,
  });
  const activitySpawn = (ordinal: number) => ({
    ...tool("act", ordinal, "spawn_agent", {
      prompt: null,
      model: "gpt-6.1-terra",
      reasoningEffort: "high",
      agentPath: "/root/storage_auditor",
      receiverThreadIds: ["rz"],
      agentsStates: { rz: { status: "running", message: null } },
    }),
    createdAt: 102,
    updatedAt: 102,
  });
  const proj = (items: Item[]) => {
    const [a] = nativeAgents(state([], items));
    return [a!.name, a!.model, a!.effort, a!.prompt, a!.status, a!.startedAt];
  };
  const orderA = proj([legacySpawn(1), activitySpawn(2)]);
  const orderB = proj([activitySpawn(1), legacySpawn(2)]);
  assert.deepEqual(orderA, ["storage_auditor", "gpt-6.1-terra", "high", "Inspect storage layer", "running", 100]);
  assert.deepEqual(orderB, orderA);
});

const SCOPE_SNAPSHOTS = [
  { provider: "codex", capabilities: { writableScope: "workspace" as const } },
  { provider: "custom-policy", capabilities: { writableScope: "provider_policy" as const } },
  { provider: "legacy-unknown", capabilities: {} },
];

test("idle scope reflects the selected policy and declared writableScope capability", () => {
  const policyModel = { ...CODEX, provider: "custom-policy" };
  const session = { state: "open", provider: "custom-policy", appliedPermissionMode: "full" } as const;
  assert.equal(
    writableScope({ model: CODEX, permissionMode: "full" }, undefined, undefined, SCOPE_SNAPSHOTS),
    "computer",
  );
  assert.equal(writableScope({ model: CODEX, permissionMode: "plan" }, undefined, undefined, SCOPE_SNAPSHOTS), "none");
  assert.equal(writableScope({ model: CODEX, permissionMode: "ask" }, undefined, undefined, SCOPE_SNAPSHOTS), "folder");
  for (const permissionMode of ["ask", "auto", "review"] as const) {
    assert.equal(
      writableScope({ model: policyModel, permissionMode }, session, undefined, SCOPE_SNAPSHOTS),
      "provider_policy",
    );
  }
  assert.equal(
    writableScope(
      { model: { ...CODEX, provider: "legacy-unknown" }, permissionMode: "ask" },
      undefined,
      undefined,
      SCOPE_SNAPSHOTS,
    ),
    "unconfirmed",
  );
  assert.equal(writableScope({ model: CODEX, permissionMode: "ask" }, undefined, undefined, null), "unconfirmed");
  assert.equal(writableScope({ model: CODEX, permissionMode: "full" }, undefined, undefined, null), "computer");
  assert.equal(writableScope({ model: CODEX, permissionMode: "plan" }, undefined, undefined, null), "none");
});

test("live scope follows the guest's actual grant and capability, including unknown and read-only modes", () => {
  const main = { model: CODEX, permissionMode: "full" } as const;
  const guest = { model: { ...CODEX, provider: "custom-policy" }, status: "running" } as const;
  const live = { state: "open", provider: "custom-policy", appliedPermissionMode: "review" } as const;
  assert.equal(writableScope(main, live, guest, SCOPE_SNAPSHOTS), "provider_policy");
  assert.equal(writableScope(main, { ...live, appliedPermissionMode: "plan" }, guest, SCOPE_SNAPSHOTS), "none");
  assert.equal(writableScope(main, { ...live, appliedPermissionMode: null }, guest, SCOPE_SNAPSHOTS), "unconfirmed");
  assert.equal(writableScope(main, { ...live, state: "opening" }, guest, SCOPE_SNAPSHOTS), "unconfirmed");
  assert.equal(writableScope(main, { ...live, provider: "codex" }, guest, SCOPE_SNAPSHOTS), "unconfirmed");
  assert.equal(writableScope(main, undefined, guest, SCOPE_SNAPSHOTS), "unconfirmed");
  assert.equal(
    writableScope(main, { ...live, state: "closed", appliedPermissionMode: null }, undefined, SCOPE_SNAPSHOTS),
    "computer",
  );
  assert.equal(
    writableScope(
      { model: { ...CODEX, provider: "custom-policy" }, permissionMode: "ask" },
      { state: "open", provider: "codex", appliedPermissionMode: "ask" },
      { model: CODEX, status: "running" },
      SCOPE_SNAPSHOTS,
    ),
    "folder",
  );
});

const OPUS = (model: string) => ({ provider: "claude", model, effort: null, speed: null, ultracode: false }) as const;

describe("the same model under several ids (R2-1)", () => {
  // As Claude's init lists them (SDK 0.3.337): `default` and `opus` both resolve to `opus-5-5`.
  const RESOLVED = [
    { id: "default", label: "Default (recommended)", resolvedModel: "opus-5-5" },
    { id: "opus", label: "Opus 5.5", resolvedModel: "opus-5-5" },
    { id: "haiku", label: "Haiku 5.5", resolvedModel: "haiku-5-5" },
  ];
  const key = (s: { model: string }) => sameModelKey(s.model, RESOLVED);

  test("default, opus and opus-5-5 are one model; haiku another", () => {
    assert.equal(key(OPUS("default")), key(OPUS("opus")));
    assert.equal(key(OPUS("opus")), key(OPUS("opus-5-5")));
    assert.notEqual(key(OPUS("haiku")), key(OPUS("opus")));
    assert.equal(key(OPUS("haiku")), key(OPUS("haiku-5-5")));
  });

  test("only they took part: one entry, so the overview hides its models section", () => {
    const merged = mergeSameModels(
      [
        { selection: OPUS("default"), turns: 2, tokens: 10, running: false, current: true },
        { selection: OPUS("opus"), turns: 1, tokens: 5, running: true, current: false },
        { selection: OPUS("opus-5-5"), turns: 0, tokens: 0, running: false, current: false, delegated: true },
      ],
      key,
    );
    assert.equal(merged.length, 1);
    assert.deepEqual(merged[0], { selection: OPUS("default"), turns: 3, tokens: 15, running: true, current: true });
  });

  test("a catalog that does not say what an alias resolves to falls back to its names", () => {
    assert.equal(sameModelKey("haiku", CATALOG), sameModelKey("haiku-5-5", CATALOG));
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

test("model shortcuts include direct, available children once across aliases, even on the main model", () => {
  const main = participatingModels(state([turn("main", 1, { model: HAIKU })]), thread("t1", { model: HAIKU }));
  const running: Task = { ...overviewTaskStub("a", "one", HAIKU), number: 1, status: "running" };
  const done = { ...overviewTaskStub("b", "two", HAIKU_ID), number: 2 };
  const models = withDelegatedModels({
    models: main,
    threadId: "t1",
    tasks: [
      done,
      running,
      { ...overviewTaskStub("nested", "three", HAIKU), requesterThreadId: "one" },
      overviewTaskStub("deleted", "gone", HAIKU),
    ],
    hasThread: (id) => id !== "gone",
    childTurns: (id) =>
      id === "one"
        ? [
            turn("first", 1, { taskId: "a", model: HAIKU }),
            turn("again", 2, { taskId: "a", model: HAIKU_ID, status: "running" }),
          ]
        : [],
  });
  const merged = mergeSameModels(models, () => "haiku", HAIKU);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.current, true);
  assert.deepEqual(modelChildTasks(merged[0]!), [running, done]);
  assert.deepEqual(modelChildTasks(main[0]!), []);
});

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

    assert.deepEqual(withDel.map(modelChildTasks), [[t1], [t1]]);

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
