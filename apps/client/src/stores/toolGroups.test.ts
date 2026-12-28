import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, RuntimeRequestRecord, ToolCall } from "@suco/protocol";
import { type ConversationRow, findRows } from "./conversation.ts";
import { groupTools, toolsOutcome, toolsSummary } from "./toolGroups.ts";

type ItemRow = Extract<ConversationRow, { kind: "item" }>;
type ToolItem = Extract<Item, { kind: "tool_call" }>;

const base = (id: string, turnId: string) => ({
  id,
  threadId: "t1",
  turnId,
  ordinal: 1,
  createdAt: 1,
  updatedAt: 1,
});

const tool = (id: string, call: ToolCall, patch: Partial<ToolItem> = {}, turnId = "a"): ToolItem => ({
  ...base(id, turnId),
  kind: "tool_call",
  tool: call,
  status: "completed",
  output: null,
  ...patch,
});

const command = (id: string, patch: Partial<ToolItem> = {}, turnId = "a") =>
  tool(id, { kind: "command", command: `echo ${id}`, cwd: null }, patch, turnId);

const row = (item: Item, approval?: RuntimeRequestRecord): ItemRow => ({
  kind: "item",
  key: item.id,
  item,
  turn: undefined,
  liveOutput: null,
  ...(approval ? { approval } : {}),
});

const edit = (id: string, status: ToolItem["status"]) =>
  tool(id, { kind: "file_change", changes: [{ path: `${id}.ts`, change: "modify" }] }, { status });

const reasoning = (id: string, turnId = "a"): Item => ({ ...base(id, turnId), kind: "reasoning", text: "…" });
const reply = (id: string, turnId = "a"): Item => ({ ...base(id, turnId), kind: "assistant_message", text: "ok" });

/** The rows' keys, a fold as `[its rows' keys]`. */
const shape = (rows: ConversationRow[]) => rows.map((r) => (r.kind === "tools" ? r.rows.map((m) => m.key) : r.key));

describe("groupTools", () => {
  test("folds two or more finished calls in a row with interleaved reasoning, under the first call's key", () => {
    const rows = [
      row(reply("r0")),
      row(reasoning("th1")),
      row(command("c1")),
      row(reasoning("th2")),
      row(command("c2")),
      row(reasoning("th3")),
      row(reply("r1")),
    ];
    const out = groupTools(rows);
    // Leading and trailing reasoning stay outside; interleaved reasoning joins the batch.
    assert.deepEqual(shape(out), ["r0", "th1", ["c1", "th2", "c2"], "th3", "r1"]);
    // Keyed as its first call: the row keeps its place as calls fold into it.
    assert.equal(out[2]!.key, "c1");
    assert.equal(out[2]!.kind === "tools" && out[2]!.summary, "运行命令");
  });

  test("a single finished call, or reasoning alone, stays unfolded while in progress", () => {
    const rows = [row(reasoning("th1")), row(command("c1")), row(reply("r1")), row(reasoning("th2"))];
    assert.deepEqual(shape(groupTools(rows)), ["th1", "c1", "r1", "th2"]);
  });

  test("native sub-agent tools stay outside tool batches as first-class rows", () => {
    const rows = [
      row(command("c1")),
      row(command("c2")),
      row(tool("a1", { kind: "other", name: "spawn_agent", input: { prompt: "check" } })),
      row(tool("a2", { kind: "other", name: "custom_sub", input: {}, category: "agent" })),
      row(command("c3")),
    ];
    assert.deepEqual(shape(groupTools(rows)), [["c1", "c2"], "a1", "a2", "c3"]);
  });

  test("a running call stays out, after the fold of those that finished; it joins once it ends", () => {
    const running = [row(command("c1")), row(command("c2")), row(command("c3", { status: "running" }))];
    assert.deepEqual(shape(groupTools(running)), [["c1", "c2"], "c3"]);
    const ended = [row(command("c1")), row(command("c2")), row(command("c3"))];
    assert.deepEqual(shape(groupTools(ended)), [["c1", "c2", "c3"]]);
  });

  test("a call turned down counts as such at once, even before the tool says so, and never as run", () => {
    const denied: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "q1",
      threadId: "t1",
      turnId: "a",
      ordinal: 2,
      request: {
        kind: "tool_approval",
        tool: { kind: "command", command: "echo c3", cwd: null },
        reason: null,
        allowForSession: false,
      },
      status: "answered",
      answer: { kind: "deny", message: null },
      createdAt: 2,
      closedAt: 3,
    };
    const rows = [row(command("c1")), row(command("c2")), row(command("c3", { status: "running" }), denied)];
    const out = groupTools(rows);
    assert.deepEqual(shape(out), [["c1", "c2", "c3"]]);
    const fold = out[0]!;
    assert.ok(fold.kind === "tools");
    assert.equal(fold.summary, "运行命令");
    assert.deepEqual(fold.outcomes, [{ status: "declined", n: 1 }]);
    // With only one counted call and one turned down, each stays unfolded so both outcomes read clearly.
    assert.deepEqual(shape(groupTools([row(command("c1")), row(command("c3", { status: "running" }), denied)])), [
      "c1",
      "c3",
    ]);
    // A lone turned-down call with zero counted calls stays unfolded.
    assert.deepEqual(shape(groupTools([row(command("c3", { status: "running" }), denied)])), ["c3"]);
  });

  test("a call cut off while its approval waited (a Host restart) never ran: not counted, said as cut off", () => {
    const lapsed: RuntimeRequestRecord = {
      runtimeInstanceId: null,
      pendingVersion: 1,
      id: "q2",
      threadId: "t1",
      turnId: "a",
      ordinal: 4,
      request: {
        kind: "tool_approval",
        tool: { kind: "command", command: "echo c3", cwd: null },
        reason: null,
        allowForSession: false,
      },
      status: "expired",
      answer: null,
      createdAt: 4,
      closedAt: 5,
    };
    const cut = row(command("c3", { status: "interrupted" }), lapsed);
    assert.deepEqual(shape(groupTools([row(command("c1")), cut])), ["c1", "c3"]);
    const out = groupTools([row(command("c1")), row(command("c2")), cut]);
    const fold = out[0]!;
    assert.ok(fold.kind === "tools");
    assert.equal(fold.summary, "运行命令");
    assert.deepEqual(fold.outcomes, [{ status: "interrupted", n: 1 }]);
  });

  test("a failed file change changed nothing: not counted as changed, and failure is omitted from fold outcomes", () => {
    const out = groupTools([row(edit("e1", "completed")), row(edit("e2", "failed")), row(command("c1"))]);
    const fold = out[0]!;
    assert.ok(fold.kind === "tools");
    assert.equal(fold.summary, "2 步操作");
    assert.deepEqual(fold.outcomes, []);
    // Expanded fold rows still preserve the failed file change item with its status.
    const failedRow = fold.rows.find((r) => r.key === "e2");
    assert.ok(failedRow?.item.kind === "tool_call" && failedRow.item.status === "failed");
  });

  test("a call that showed an image, a request row and another turn break the run", () => {
    const image = { id: "img", name: "shot.png", mimeType: "image/png", size: 1 } as never;
    const request: ConversationRow = {
      kind: "request",
      key: "q",
      request: {
        runtimeInstanceId: null,
        pendingVersion: 1,
        id: "q",
        threadId: "t1",
        turnId: "a",
        ordinal: 3,
        request: { kind: "plan_approval", plan: "p" },
        status: "pending",
        answer: null,
        createdAt: 3,
        closedAt: null,
      },
    };
    const rows = [
      row(command("c1")),
      row(command("c2", { resources: [image] })),
      row(command("c3")),
      row(command("c4")),
      request,
      row(command("c5")),
      row(command("c6", {}, "b")),
    ];
    assert.deepEqual(shape(groupTools(rows)), ["c1", "c2", ["c3", "c4"], "q", "c5", "c6"]);
  });
});

describe("find in a fold", () => {
  test("skips hidden fold and output text until expanded, and never matches across two calls", () => {
    const out = groupTools([row(command("c1", { output: "alpha" })), row(command("c2", { output: "omega" }))]);
    // Collapsed fold: only summary line is visible.
    assert.deepEqual(findRows(out, "运行命令"), [0]);
    assert.deepEqual(findRows(out, "c2"), []);
    assert.deepEqual(findRows(out, "omega"), []);
    // Fold expanded, inner generic commands still collapsed: raw shell & outputs stay hidden behind generic label.
    const foldOpen = { isToolsOpen: () => true };
    assert.deepEqual(findRows(out, "运行命令", foldOpen), [0]);
    assert.deepEqual(findRows(out, "c2", foldOpen), []);
    assert.deepEqual(findRows(out, "omega", foldOpen), []);
    // Fold + inner tool expanded: raw command and output match, never words across two calls.
    const allOpen = { isToolsOpen: () => true, isToolOpen: () => true };
    assert.deepEqual(findRows(out, "c2", allOpen), [0]);
    assert.deepEqual(findRows(out, "omega", allOpen), [0]);
    assert.deepEqual(findRows(out, "alpha omega", allOpen), []);
  });
});

const suco = (id: string, name: string, input: unknown = {}) =>
  tool(id, { kind: "mcp", server: "suco", tool: name, input });

describe("toolsSummary", () => {
  test("produces crisp short titles for every single-category activity without leaking raw tool names", () => {
    assert.equal(toolsSummary([]), "");
    assert.equal(toolsSummary([{ kind: "web_search", query: "tsrs" }]), "搜索网页");
    assert.equal(
      toolsSummary([
        { kind: "web_search", query: "a" },
        { kind: "other", name: "WebFetch", input: { url: "https://x" } },
      ]),
      "搜索网页",
    );
    assert.equal(toolsSummary([{ kind: "other", name: "WebFetch", input: { url: "https://x" } }]), "访问网页");
    assert.equal(
      toolsSummary([
        { kind: "other", name: "Read", input: { file_path: "a.ts" } },
        {
          kind: "command",
          command: "cat b.ts",
          cwd: null,
          actions: [{ type: "read", name: "b.ts", path: "b.ts" }],
        },
      ]),
      "读取文件",
    );
    assert.equal(
      toolsSummary([
        { kind: "other", name: "Grep", input: {} },
        { kind: "other", name: "Glob", input: {} },
        { kind: "command", command: "ls src", cwd: null, actions: [{ type: "list", path: "src" }] },
      ]),
      "查找代码",
    );
    assert.equal(
      toolsSummary([
        { kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] },
        { kind: "other", name: "NotebookEdit", input: {} },
      ]),
      "修改文件",
    );
    assert.equal(toolsSummary([command("c1").tool, command("c2").tool]), "运行命令");
    assert.equal(
      toolsSummary([{ kind: "other", name: "view_image", input: { path: "/tmp/a.png" }, category: "image" }]),
      "查看图片",
    );
    assert.equal(
      toolsSummary([{ kind: "other", name: "image_generation", input: { prompt: "cat" }, category: "image" }]),
      "生成图片",
    );
    assert.equal(
      toolsSummary([{ kind: "other", name: "Skill", input: { skill: "ui" }, category: "skill" }]),
      "加载技能",
    );
    assert.equal(
      toolsSummary([
        { kind: "mcp", server: "suco-verify", tool: "verify_choice", input: {} },
        { kind: "other", name: "ToolSearch", input: {} },
        { kind: "other", name: "Mystery", input: null },
      ]),
      "调用工具",
    );
  });

  test("summarizes delegations, mixed local operations, and local + delegation combinations concisely", () => {
    assert.equal(toolsSummary([suco("d1", "delegate_task", { title: "a" }).tool]), "1 个委派");
    // Native subagents stay local steps and are never merged into Suco delegation counts.
    assert.equal(
      toolsSummary([
        suco("d1", "delegate_task", { title: "a" }).tool,
        { kind: "other", name: "spawn_agent", input: {} },
      ]),
      "1 步操作，1 个委派",
    );
    assert.equal(
      toolsSummary([{ kind: "other", name: "invoke_subagent", input: {}, category: "agent" }]),
      "启动子 Agent",
    );
    assert.equal(toolsSummary([{ kind: "other", name: "collab_wait", input: {} }]), "等待子 Agent");
    assert.equal(
      toolsSummary([
        { kind: "other", name: "collab_wait", input: {} },
        { kind: "other", name: "collab_completed", input: {} },
      ]),
      "子 Agent",
    );
    const mixedLocal = [
      command("c1"),
      tool("m1", { kind: "mcp", server: "yunxiao", tool: "list", input: {} }),
      command("c2"),
      tool("m2", { kind: "mcp", server: "yunxiao", tool: "get", input: {} }),
      tool("w1", { kind: "web_search", query: "q" }),
    ];
    assert.equal(toolsSummary(mixedLocal.map((t) => t.tool)), "5 步操作");

    const localAndDelegate = [
      command("c1").tool,
      { kind: "other", name: "Read", input: { file_path: "a.ts" } } as ToolCall,
      { kind: "other", name: "Grep", input: {} } as ToolCall,
      { kind: "mcp", server: "suco-verify", tool: "check", input: {} } as ToolCall,
      suco("d1", "delegate_task", { title: "a" }).tool,
      { kind: "other", name: "gemini_delegate", input: {}, category: "agent" } as ToolCall,
    ];
    const line = toolsSummary(localAndDelegate);
    assert.equal(line, "5 步操作，1 个委派");
    assert.ok(!line.includes("suco") && !line.includes("·"));
  });
});

describe("toolsOutcome", () => {
  test("counts declined and interrupted calls while omitting intermediate tool failures from fold summaries", () => {
    const calls = [
      command("c1", { status: "declined" }),
      command("c2", { status: "failed" }),
      command("c3"),
      command("c4", { status: "failed" }),
      command("c5", { status: "interrupted" }),
    ].map((item) => row(item) as Parameters<typeof toolsOutcome>[0][number]);
    assert.deepEqual(toolsOutcome(calls), [
      { status: "declined", n: 1 },
      { status: "interrupted", n: 1 },
    ]);
    assert.deepEqual(
      toolsOutcome([row(command("c6", { status: "failed" })) as Parameters<typeof toolsOutcome>[0][number]]),
      [],
    );
    assert.deepEqual(toolsOutcome([row(command("c7")) as Parameters<typeof toolsOutcome>[0][number]]), []);
  });
});

describe("semantic normalized tool grouping", () => {
  test("groups command actions and categorized other tools semantically", () => {
    assert.equal(
      toolsSummary([
        {
          kind: "command",
          command: "cat src/a.ts",
          cwd: null,
          actions: [{ type: "read", name: "a.ts", path: "src/a.ts" }],
        },
        {
          kind: "command",
          command: "cat src/a.ts && cat src/b.ts",
          cwd: null,
          actions: [
            { type: "read", name: "a.ts", path: "src/a.ts" },
            { type: "read", name: "b.ts", path: "src/b.ts" },
          ],
        },
        {
          kind: "command",
          command: "ls src",
          cwd: null,
          actions: [{ type: "list", path: "src" }],
        },
        {
          kind: "other",
          name: "gemini_delegate",
          input: {},
          category: "agent",
        },
      ]),
      "4 步操作",
    );
  });
});
