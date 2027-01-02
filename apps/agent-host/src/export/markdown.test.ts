import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  formatHostTurnError,
  HOST_TURN_ERROR_CODES,
  Project,
  Task,
  Thread,
  type Command,
  type TaskStatus,
  type ToolItemStatus,
} from "@suco/protocol";
import { scanMarkdownFences } from "@suco/shared";
import { fromMarkdown } from "mdast-util-from-markdown";
import { makeTempDir } from "../temp.ts";
import { Orchestrator } from "../orchestration/orchestrator.ts";
import { openDatabase } from "../storage/db.ts";
import { THREAD_DEFAULTS } from "../testing/fixtures.ts";
import { exportConversations, fileName, renderConversation } from "./markdown.ts";

test("every conversation becomes a Markdown file with its messages", async () => {
  const db = openDatabase(":memory:");
  const o = new Orchestrator(db, { now: () => Date.UTC(2026, 11, 7, 8, 30) });
  let n = 0;
  const run = (command: Command) => o.dispatch({ commandId: `c${++n}`, command });
  run({ type: "thread.create", threadId: "t1", projectId: null, title: "计划/草稿", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: "t1", messageId: "m1", text: "hello there" });
  const dir = makeTempDir("suco-export-");
  try {
    const { folder, files } = await exportConversations(o.readModel, dir, new Date(Date.UTC(2026, 11, 7, 8, 30)));
    assert.equal(files, 1);
    assert.equal(folder, join(dir, "Suco-export-202612070830"));
    const [name] = readdirSync(folder);
    assert.equal(name, "计划_草稿-t1.md");
    const text = readFileSync(join(folder, name!), "utf8");
    assert.match(text, /^# 计划\/草稿\n/);
    assert.match(text, /## 你（2026-12-07 08:30）\n\nhello there/);
    assert.match(text, /- 项目：无项目/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});

test("file names drop characters file systems refuse", () => {
  const thread = { id: "abcdef123456", title: 'a:b*c?"d<e>|\u0001' } as never;
  assert.equal(fileName(thread), "a_b_c__d_e___-abcdef123456.md");
});

test("file names never split surrogate pairs at the 60 UTF-16 code unit boundary", () => {
  const cases = [
    { prefix: 58, expected: `${"文".repeat(58)}🚀-t1.md` },
    { prefix: 59, expected: `${"文".repeat(59)}-t1.md` },
    { prefix: 60, expected: `${"文".repeat(60)}-t1.md` },
  ];
  for (const { prefix, expected } of cases) {
    const name = fileName({ id: "t1", title: `${"文".repeat(prefix)}🚀总结` } as never);
    assert.equal(name, expected);
  }
});

test("same titles and id prefixes get files of their own; a second export the same minute gets a new folder", async () => {
  const db = openDatabase(":memory:");
  const o = new Orchestrator(db);
  let n = 0;
  const run = (command: Command) => o.dispatch({ commandId: `c${++n}`, command });
  run({ type: "thread.create", threadId: "thread-aaa1", projectId: null, title: "同名", ...THREAD_DEFAULTS });
  // Ids that read the same once made safe for file names.
  run({ type: "thread.create", threadId: "a:b", projectId: null, title: "同名", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "a_b", projectId: null, title: "同名", ...THREAD_DEFAULTS });
  run({ type: "thread.create", threadId: "thread-aaa2", projectId: null, title: "同名", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: "thread-aaa1", messageId: "m1", text: "first" });
  run({ type: "thread.sendMessage", threadId: "thread-aaa2", messageId: "m2", text: "second" });
  const dir = makeTempDir("suco-export-");
  try {
    const at = new Date(Date.UTC(2026, 11, 7, 8, 30));
    const one = await exportConversations(o.readModel, dir, at);
    const texts = readdirSync(one.folder).map((f) => readFileSync(join(one.folder, f), "utf8"));
    assert.equal(texts.length, 4);
    assert.ok(texts.some((t) => t.includes("first")) && texts.some((t) => t.includes("second")));
    const two = await exportConversations(o.readModel, dir, at);
    assert.equal(two.folder, join(dir, "Suco-export-202612070830-2"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});

test("markdown export supports zh-CN, en, and default fallback while preserving user titles, messages, and tool outputs verbatim", async () => {
  const at = Date.UTC(2026, 11, 7, 8, 30);
  const baseThread = Thread.parse({
    id: "t-untitled",
    rootThreadId: "t-parent",
    workspaceId: "w1",
    workspaceVersion: 1,
    projectId: "p1",
    parentThreadId: "t-parent",
    origin: "user",
    depth: 1,
    title: "",
    model: { provider: "codex", model: "gpt-6.3-astra", effort: null, speed: null, ultracode: false },
    permissionMode: "ask",
    groupId: null,
    pinnedAt: null,
    promotedAt: null,
    archivedAt: null,
    contextClearPending: false,
    parentSummaryAfter: null,
    parentSummaryThrough: null,
    createdAt: at,
    updatedAt: at,
  });
  const customNamedChineseThread = Thread.parse({
    ...baseThread,
    id: "t-named",
    rootThreadId: "t-named",
    title: "新对话",
    parentThreadId: null,
  });
  const parentThread = Thread.parse({
    ...baseThread,
    id: "t-parent",
    rootThreadId: "t-parent",
    title: "",
    parentThreadId: null,
  });
  const project = Project.parse({
    id: "p1",
    name: "核心项目-Alpha",
    path: "/tmp/p1",
    defaultWorkspaceId: "w1",
    createdAt: at,
    updatedAt: at,
  });
  const turn = {
    id: "turn-1",
    threadId: "t-untitled",
    workspaceId: "w1",
    workspaceVersion: 1,
    ordinal: 1,
    status: "completed" as const,
    requestedBy: "user" as const,
    model: baseThread.model,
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
    createdAt: at,
    startedAt: at,
    completedAt: at,
  };
  const items = [
    {
      id: "i1",
      threadId: "t-untitled",
      turnId: "turn-1",
      ordinal: 1,
      createdAt: at,
      updatedAt: at,
      kind: "user_message" as const,
      text: "请保留原文：检查 README.md",
      resources: [],
      origin: "user" as const,
      taskId: null,
      references: [],
    },
    {
      id: "i2",
      threadId: "t-untitled",
      turnId: "turn-1",
      ordinal: 2,
      createdAt: at,
      updatedAt: at,
      kind: "tool_call" as const,
      tool: { kind: "command" as const, command: "rg '中文测试' README.md", cwd: null },
      status: "completed" as const,
      output: "raw output",
    },
    {
      id: "i3",
      threadId: "t-untitled",
      turnId: "turn-1",
      ordinal: 3,
      createdAt: at,
      updatedAt: at,
      kind: "assistant_message" as const,
      text: "AI 回复原文保持不变",
    },
  ];
  const requests = [
    {
      id: "r1",
      threadId: "t-untitled",
      turnId: "turn-1",
      ordinal: 4,
      runtimeInstanceId: null,
      pendingVersion: 1,
      status: "answered" as const,
      deliveryStatus: "failed" as const,
      createdAt: at,
      closedAt: at,
      request: {
        kind: "user_input" as const,
        blocking: true,
        questions: [
          {
            id: "q1",
            header: null,
            question: "问题 1",
            questionFallback: { kind: "question_number" as const, number: 1 },
            mode: "single" as const,
            options: [{ id: "a", label: "选项 A" }],
            allowOther: true,
            isSecret: false,
            required: true,
          },
          {
            id: "q2",
            header: "API Key",
            question: "请输入回复",
            questionFallback: { kind: "reply_prompt" as const },
            mode: "text" as const,
            options: [],
            allowOther: false,
            isSecret: true,
            required: true,
          },
        ],
      },
      answer: {
        kind: "user_input" as const,
        action: "submit" as const,
        answers: {
          q1: { optionIds: ["a"], text: "补充说明" },
          q2: { optionIds: [], text: null, redacted: true },
        },
      },
    },
  ];
  const tasks = [
    Task.parse({
      id: "task-1",
      requesterThreadId: "t-untitled",
      requesterTurnId: "turn-1",
      childThreadId: "t-child",
      ordinal: 5,
      title: "审查代码",
      task: "review",
      context: "",
      projectId: "p1",
      contextMode: "task_only",
      source: "agent",
      outerTaskId: null,
      outerGeneration: null,
      target: baseThread.model,
      permissionMode: "ask",
      status: "failed",
      summary: "子任务摘要原文",
      error: "raw tool stderr",
      generation: 1,
      createdAt: at,
      startedAt: at,
      updatedAt: at,
      completedAt: at,
      resultTurnId: null,
      number: 1,
      waveId: "w-1",
      waveTitle: "wave",
      waveStartedAt: at,
      workMs: 1000,
    }),
  ];

  const incoming = renderConversation({
    thread: baseThread,
    project,
    parent: parentThread,
    turns: [turn],
    tasks: [],
    requests: [],
    locale: "en",
    items: [
      {
        id: "incoming",
        turnId: turn.id,
        threadId: baseThread.id,
        ordinal: 1,
        createdAt: at,
        updatedAt: at,
        kind: "user_message",
        origin: "agent",
        text: "Review this",
        references: [],
        resources: [],
        taskId: null,
        session: { kind: "incoming", fromId: "b", fromTurnId: "turn-b", fromTitle: "Design" },
      },
    ],
  });
  assert.match(incoming, /Agent from Session “Design”/);
  assert.doesNotMatch(incoming, /Parent Session Agent/);
  // English export translates structural headings/labels and Host fallback questions, never user content.
  assert.equal(fileName(baseThread, "en"), "New Session-t-untitled.md");
  assert.equal(fileName(customNamedChineseThread, "en"), "新对话-t-named.md");
  assert.equal(fileName(baseThread), "新对话-t-untitled.md");
  assert.equal(fileName(baseThread, "zh-CN"), "新对话-t-untitled.md");

  const enMd = renderConversation({
    thread: baseThread,
    project,
    parent: parentThread,
    turns: [turn],
    items,
    requests,
    tasks,
    locale: "en",
  });
  assert.match(enMd, /^# New Session\n/);
  assert.match(enMd, /- Project: 核心项目-Alpha/);
  assert.match(enMd, /- Created: 2026-12-07 08:30/);
  assert.match(enMd, /- Parent session: New Session/);
  assert.match(enMd, /## You \(2026-12-07 08:30\)\n\n请保留原文：检查 README\.md/);
  assert.match(enMd, /- Tool \(Completed\): `rg '中文测试' README\.md`/);
  assert.match(enMd, /AI 回复原文保持不变/);
  assert.match(enMd, /## Interactive Prompt \(2026-12-07 08:30\)/);
  assert.match(enMd, /> Status: Delivery failed/);
  assert.match(enMd, /- \*\*Question 1\*\*: 选项 A · Other: 补充说明/);
  assert.match(enMd, /- \*\*API Key: Please enter your reply\*\*: Submitted \(hidden\)/);
  assert.match(enMd, /> Delegated "审查代码" to Codex gpt-6\.3-astra: Failed/);
  assert.match(enMd, /> 子任务摘要原文/);
  assert.match(enMd, /> Error: raw tool stderr/);

  // A user-customized title literally named "新对话" stays verbatim even in English export.
  const namedEnMd = renderConversation({
    thread: customNamedChineseThread,
    project: undefined,
    parent: undefined,
    turns: [],
    items: [],
    tasks: [],
    locale: "en",
  });
  assert.match(namedEnMd, /^# 新对话\n/);
  assert.match(namedEnMd, /- Project: No project/);

  // Omitted locale falls back to zh-CN.
  const defaultMd = renderConversation({
    thread: baseThread,
    project,
    parent: parentThread,
    turns: [turn],
    items,
    requests,
    tasks,
  });
  assert.match(defaultMd, /^# 新对话\n/);
  assert.match(defaultMd, /- 项目：核心项目-Alpha/);
  assert.match(defaultMd, /- 工具（已完成）：`rg '中文测试' README\.md`/);
  assert.match(defaultMd, /> 委派「审查代码」给 Codex gpt-6\.3-astra：失败/);
  assert.match(defaultMd, /- \*\*问题 1\*\*：选项 A · 其他：补充说明/);
  assert.match(defaultMd, /- \*\*API Key：请输入回复\*\*：已提交（已隐藏）/);

  // End-to-end writer forwards locale to filenames and file bodies.
  const db = openDatabase(":memory:");
  const o = new Orchestrator(db, { now: () => at });
  o.dispatch({
    commandId: "c1",
    command: { type: "thread.create", threadId: "u1", projectId: null, title: "", ...THREAD_DEFAULTS },
  });
  o.dispatch({
    commandId: "c2",
    command: { type: "thread.create", threadId: "u2", projectId: null, title: "新对话", ...THREAD_DEFAULTS },
  });
  const dir = makeTempDir("suco-export-en-");
  try {
    const out = await exportConversations(o.readModel, dir, new Date(at), undefined, undefined, undefined, "en");
    const files = readdirSync(out.folder).toSorted();
    assert.deepEqual(files, ["New Session-u1.md", "新对话-u2.md"]);
    assert.match(
      readFileSync(join(out.folder, "New Session-u1.md"), "utf8"),
      /^# New Session\n\n- Project: No project/,
    );
    assert.match(readFileSync(join(out.folder, "新对话-u2.md"), "utf8"), /^# 新对话\n\n- Project: No project/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});

test("renderConversation translates tool/task statuses and scopes Antigravity auth error translation by provider", () => {
  const at = Date.UTC(2026, 11, 7, 8, 30);
  const thread = Thread.parse({
    id: "t-status",
    rootThreadId: "t-status",
    workspaceId: "w1",
    workspaceVersion: 1,
    projectId: null,
    parentThreadId: null,
    origin: "user",
    depth: 0,
    title: "Status test",
    model: { provider: "codex", model: "gpt-6.3-astra", effort: null, speed: null, ultracode: false },
    permissionMode: "ask",
    groupId: null,
    pinnedAt: null,
    promotedAt: null,
    archivedAt: null,
    contextClearPending: false,
    parentSummaryAfter: null,
    parentSummaryThrough: null,
    createdAt: at,
    updatedAt: at,
  });
  const turn = {
    id: "turn-1",
    threadId: thread.id,
    workspaceId: "w1",
    workspaceVersion: 1,
    ordinal: 1,
    status: "completed" as const,
    requestedBy: "user" as const,
    model: thread.model,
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
    createdAt: at,
    startedAt: at,
    completedAt: at,
  };
  const toolStatuses: ToolItemStatus[] = ["running", "completed", "failed", "declined", "interrupted"];
  const items = toolStatuses.map((status, idx) => ({
    id: `tool-${status}`,
    threadId: thread.id,
    turnId: turn.id,
    ordinal: idx + 1,
    createdAt: at,
    updatedAt: at,
    kind: "tool_call" as const,
    tool: { kind: "command" as const, command: `cmd-${status}`, cwd: "/repo" },
    status,
    output: `raw output ${status}`,
  }));

  const canonicalAuth = formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, "401 expired");
  const legacyAuth = "Antigravity 登录状态已失效，请在终端运行 agy login 重新登录（401 legacy）";
  const taskStatuses: TaskStatus[] = [
    "pending_approval",
    "running",
    "completed",
    "failed",
    "interrupted",
    "cancelled",
    "denied",
  ];
  const makeTask = (
    id: string,
    ordinal: number,
    status: TaskStatus,
    provider: "antigravity" | "codex",
    error: string | null,
  ) =>
    Task.parse({
      id,
      requesterThreadId: thread.id,
      requesterTurnId: turn.id,
      childThreadId: `child-${id}`,
      ordinal,
      title: `Task ${id}`,
      task: "work",
      context: "",
      projectId: null,
      contextMode: "task_only",
      source: "agent",
      outerTaskId: null,
      outerGeneration: null,
      target: {
        provider,
        model: provider === "antigravity" ? "gemini-4-neon" : "gpt-6.3-astra",
        effort: null,
        speed: null,
      },
      permissionMode: "ask",
      status,
      summary: null,
      error,
      generation: 1,
      createdAt: at,
      startedAt: at,
      updatedAt: at,
      completedAt: at,
      resultTurnId: null,
      number: ordinal,
      waveId: "w-1",
      waveTitle: "wave",
      waveStartedAt: at,
      workMs: 100,
    });

  const tasks = [
    ...taskStatuses.map((status, idx) => makeTask(`st-${status}`, 10 + idx, status, "codex", null)),
    makeTask("agy-canonical", 20, "failed", "antigravity", canonicalAuth),
    makeTask("agy-legacy", 21, "failed", "antigravity", legacyAuth),
    makeTask("codex-verbatim", 22, "failed", "codex", canonicalAuth),
    makeTask("codex-legacy-verbatim", 23, "failed", "codex", legacyAuth),
  ];

  const zhMd = renderConversation({
    thread,
    project: undefined,
    parent: undefined,
    turns: [turn],
    items,
    tasks,
    locale: "zh-CN",
  });
  for (const [status, label] of [
    ["running", "运行中"],
    ["completed", "已完成"],
    ["failed", "失败"],
    ["declined", "已拒绝"],
    ["interrupted", "已中断"],
  ]) {
    assert.ok(zhMd.includes(`- 工具（${label}）：\`cmd-${status}\``), `zh tool ${status}`);
  }
  for (const [status, label] of [
    ["pending_approval", "待审批"],
    ["running", "运行中"],
    ["completed", "已完成"],
    ["failed", "失败"],
    ["interrupted", "已中断"],
    ["cancelled", "已取消"],
    ["denied", "已拒绝"],
  ]) {
    assert.ok(zhMd.includes(`> 委派「Task st-${status}」给 Codex gpt-6.3-astra：${label}`), `zh task ${status}`);
  }
  // Antigravity delegation errors translate in zh-CN; Codex errors stay verbatim even when matching template.
  assert.ok(zhMd.includes("> 错误：Antigravity 登录状态已失效，请在终端运行 agy login 重新登录（401 expired）"));
  assert.ok(zhMd.includes(`> 错误：${canonicalAuth}`));

  const enMd = renderConversation({
    thread,
    project: undefined,
    parent: undefined,
    turns: [turn],
    items,
    tasks,
    locale: "en",
  });
  for (const [status, label] of [
    ["running", "Running"],
    ["completed", "Completed"],
    ["failed", "Failed"],
    ["declined", "Declined"],
    ["interrupted", "Interrupted"],
  ]) {
    assert.ok(enMd.includes(`- Tool (${label}): \`cmd-${status}\``), `en tool ${status}`);
  }
  for (const [status, label] of [
    ["pending_approval", "Pending approval"],
    ["running", "Running"],
    ["completed", "Completed"],
    ["failed", "Failed"],
    ["interrupted", "Interrupted"],
    ["cancelled", "Cancelled"],
    ["denied", "Denied"],
  ]) {
    assert.ok(enMd.includes(`> Delegated "Task st-${status}" to Codex gpt-6.3-astra: ${label}`), `en task ${status}`);
  }
  // Antigravity delegation errors translate in en (both canonical & legacy); Codex legacy Chinese stays verbatim.
  assert.ok(
    enMd.includes(
      "> Error: Antigravity sign-in expired. Run agy login in your terminal to sign in again (401 expired).",
    ),
  );
  assert.ok(
    enMd.includes(
      "> Error: Antigravity sign-in expired. Run agy login in your terminal to sign in again (401 legacy).",
    ),
  );
  assert.ok(enMd.includes(`> Error: ${legacyAuth}`));

  // R1-2 + R1-5: switched follow-up execution provider overrides initial target, and multiline errors stay quoted.
  const multilineAuth = formatHostTurnError(
    HOST_TURN_ERROR_CODES.antigravityAuthExpired,
    "401 expired\n\n# Not a heading",
  );
  const switchedTask = makeTask("switched-follow-up", 24, "failed", "codex", multilineAuth);
  const switchedEn = renderConversation({
    thread,
    project: undefined,
    parent: undefined,
    turns: [turn],
    items: [],
    tasks: [switchedTask],
    taskErrorProviders: new Map([["switched-follow-up", "antigravity"]]),
    locale: "en",
  });
  assert.ok(
    switchedEn.includes(
      "> Error: Antigravity sign-in expired. Run agy login in your terminal to sign in again (401 expired\n> \n> # Not a heading).",
    ),
  );
  // Reverse switch (initial target antigravity, actual failed follow-up turn ran on codex) stays verbatim.
  const reverseSwitched = makeTask("reverse-switch", 25, "failed", "antigravity", legacyAuth);
  const reverseEn = renderConversation({
    thread,
    project: undefined,
    parent: undefined,
    turns: [turn],
    items: [],
    tasks: [reverseSwitched],
    taskErrorProviders: new Map([["reverse-switch", "codex"]]),
    locale: "en",
  });
  assert.ok(reverseEn.includes(`> Error: ${legacyAuth}`));
});

test("exportConversations resolves failed delegation error provider from the actual failed child turn", async () => {
  const at = Date.UTC(2026, 11, 7, 8, 30);
  const db = openDatabase(":memory:");
  const o = new Orchestrator(db, { now: () => at });
  let n = 0;
  const run = (command: Command) => o.dispatch({ commandId: `c${++n}`, command });
  run({ type: "thread.create", threadId: "parent", projectId: null, title: "Parent", ...THREAD_DEFAULTS });
  run({ type: "thread.sendMessage", threadId: "parent", messageId: "pm1", text: "delegate" });
  const parentTurn = o.readModel.activeTurn("parent")!;
  run({
    type: "turn.markStarted",
    threadId: "parent",
    turnId: parentTurn.id,
    nativeTurnId: "np1",
    conversation: "cp1",
  });
  run({
    type: "task.delegate",
    taskId: "tk1",
    threadId: "parent",
    childThreadId: "child",
    title: "Follow-up task",
    task: "do work",
    summary: null,
    contextMode: "task_only",
    target: { provider: "codex", model: "gpt-6.3-astra", effort: null, speed: null, ultracode: false },
    permissionMode: "ask",
    projectId: null,
    needsApproval: false,
  });
  const childTurn1 = o.readModel.activeTurn("child")!;
  run({ type: "turn.markStarted", threadId: "child", turnId: childTurn1.id, nativeTurnId: "nc1", conversation: "cc1" });
  run({
    type: "turn.markCompleted",
    threadId: "child",
    turnId: childTurn1.id,
    status: "completed",
    error: null,
    usage: null,
  });
  run({
    type: "turn.markCompleted",
    threadId: "parent",
    turnId: parentTurn.id,
    status: "completed",
    error: null,
    usage: null,
  });
  // Switch child to Antigravity and follow up; the follow-up turn fails with Antigravity auth error.
  run({
    type: "thread.setModel",
    threadId: "child",
    model: { provider: "antigravity", model: "gemini-4-neon", effort: null, speed: null, ultracode: false },
  });
  run({ type: "task.followup", taskId: "tk1", messageId: "fu1", message: "try again" });
  const childTurn2 = o.readModel.activeTurn("child")!;
  run({ type: "turn.markStarted", threadId: "child", turnId: childTurn2.id, nativeTurnId: "nc2", conversation: "cc2" });
  const canonicalAuth = formatHostTurnError(HOST_TURN_ERROR_CODES.antigravityAuthExpired, "401 expired");
  run({
    type: "turn.markCompleted",
    threadId: "child",
    turnId: childTurn2.id,
    status: "failed",
    error: canonicalAuth,
    usage: null,
  });
  // Even if child switches back to Codex afterward, resultTurnId still resolves to Antigravity.
  run({
    type: "thread.setModel",
    threadId: "child",
    model: { provider: "codex", model: "gpt-6.3-astra", effort: null, speed: null, ultracode: false },
  });
  const dir = makeTempDir("suco-export-r1-2-");
  try {
    const out = await exportConversations(o.readModel, dir, new Date(at), undefined, undefined, undefined, "zh-CN");
    const parentMd = readFileSync(join(out.folder, "Parent-parent.md"), "utf8");
    assert.ok(parentMd.includes("> 错误：Antigravity 登录状态已失效，请在终端运行 agy login 重新登录（401 expired）"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});

test("M13: markdown export appends fallbackText for assistant_message.blocks including blocks-only messages", () => {
  const at = Date.UTC(2026, 11, 23, 1, 0);
  const thread = Thread.parse({
    id: "t-blocks",
    rootThreadId: "t-blocks",
    workspaceId: "w1",
    workspaceVersion: 1,
    projectId: null,
    parentThreadId: null,
    origin: "user",
    depth: 0,
    title: "Blocks Export",
    model: { provider: "codex", model: "gpt-6.3-astra", effort: null, speed: null, ultracode: false },
    permissionMode: "ask",
    groupId: null,
    pinnedAt: null,
    promotedAt: null,
    archivedAt: null,
    contextClearPending: false,
    parentSummaryAfter: null,
    parentSummaryThrough: null,
    createdAt: at,
    updatedAt: at,
  });
  const turn = {
    id: "turn-b",
    threadId: "t-blocks",
    workspaceId: "w1",
    workspaceVersion: 1,
    ordinal: 1,
    status: "completed" as const,
    requestedBy: "user" as const,
    model: thread.model,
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
    createdAt: at,
    startedAt: at,
    completedAt: at,
  };
  const md = renderConversation({
    thread,
    project: undefined,
    parent: undefined,
    turns: [turn],
    items: [
      {
        id: "i-1",
        threadId: "t-blocks",
        turnId: "turn-b",
        ordinal: 1,
        createdAt: at,
        updatedAt: at,
        kind: "assistant_message",
        text: "正文摘要",
        blocks: [
          {
            type: "suco.ui",
            version: 1,
            payload: { root: { type: "text", content: "hi" } },
            fallbackText: "内存基线：59 MB",
          },
          {
            type: "vendor.future",
            version: 3,
            payload: { opaque: true },
            fallbackText: "未知块降级文本",
          },
        ],
      },
      {
        id: "i-2",
        threadId: "t-blocks",
        turnId: "turn-b",
        ordinal: 2,
        createdAt: at,
        updatedAt: at,
        kind: "assistant_message",
        text: "",
        blocks: [
          {
            type: "vendor.chart",
            version: 1,
            payload: {},
            fallbackText: "纯结构化块摘要",
          },
        ],
      },
    ],
    tasks: [],
  });
  assert.ok(md.includes("## Codex gpt-6.3-astra\n\n正文摘要\n\n内存基线：59 MB\n\n未知块降级文本"));
  assert.ok(md.includes("## Codex gpt-6.3-astra\n\n纯结构化块摘要"));
});

test("Stage 4: markdown export preserves suco-ui fences, projects static root flowchart suco.ui blocks without layout, and preserves raw source when summary is absent", () => {
  const at = Date.UTC(2026, 11, 23, 2, 0);
  const thread = Thread.parse({
    id: "t-stage2-md",
    rootThreadId: "t-stage2-md",
    workspaceId: "w1",
    workspaceVersion: 1,
    projectId: null,
    parentThreadId: null,
    origin: "user",
    depth: 0,
    title: "Stage 2 Export",
    model: { provider: "codex", model: "gpt-6.3-astra", effort: null, speed: null, ultracode: false },
    permissionMode: "ask",
    groupId: null,
    pinnedAt: null,
    promotedAt: null,
    archivedAt: null,
    contextClearPending: false,
    parentSummaryAfter: null,
    parentSummaryThrough: null,
    createdAt: at,
    updatedAt: at,
  });
  const turn = {
    id: "turn-s2",
    threadId: "t-stage2-md",
    workspaceId: "w1",
    workspaceVersion: 1,
    ordinal: 1,
    status: "completed" as const,
    requestedBy: "user" as const,
    model: thread.model,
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
    createdAt: at,
    startedAt: at,
    completedAt: at,
  };
  const md = renderConversation({
    thread,
    project: undefined,
    parent: undefined,
    turns: [turn],
    items: [
      {
        id: "i-flow-block",
        threadId: "t-stage2-md",
        turnId: "turn-s2",
        ordinal: 1,
        createdAt: at,
        updatedAt: at,
        kind: "assistant_message",
        text: "",
        blocks: [
          {
            type: "suco.ui",
            version: 1,
            payload: {
              root: {
                type: "flowchart",
                title: "导出流程图",
                direction: "TB",
                nodes: [
                  { id: "a", label: "请求接入" },
                  { id: "b", label: "状态投影" },
                ],
                edges: [{ from: "a", to: "b", label: "事件流" }],
              },
            },
            fallbackText: "",
          },
        ],
      },
    ],
    tasks: [],
  });
  assert.ok(md.includes("导出流程图"));
  assert.ok(md.includes("请求接入"));
  assert.ok(md.includes("事件流"));

  // Stage 4: empty-fallbackText non-flowchart suco.ui blocks never compile legacy defaults or drop raw source:
  // they emit `[suco.ui v1]` + collapsible raw JSON details, while static-title blocks export their title,
  // over-budget static flowcharts degrade to fallback/title/raw source, and resources-only messages stay intact.
  const md2 = renderConversation({
    thread,
    project: undefined,
    parent: undefined,
    turns: [turn],
    items: [
      {
        id: "i-progress-only",
        threadId: "t-stage2-md",
        turnId: "turn-s2",
        ordinal: 1,
        createdAt: at,
        updatedAt: at,
        kind: "assistant_message",
        text: "",
        blocks: [
          {
            type: "suco.ui",
            version: 1,
            payload: { title: "静态标题导出", root: { type: "progress", value: 65, max: 100 } },
            fallbackText: "",
          },
          {
            type: "suco.ui",
            version: 1,
            payload: { root: { type: "chart", kind: "arc", value: 72, max: 100 } },
            fallbackText: "",
          },
        ],
      },
      {
        id: "i-box-only",
        threadId: "t-stage2-md",
        turnId: "turn-s2",
        ordinal: 2,
        createdAt: at,
        updatedAt: at,
        kind: "assistant_message",
        text: "",
        blocks: [
          {
            type: "suco.ui",
            version: 1,
            payload: { root: { type: "box", style: { background: "#e76b35", height: 40 }, children: [] } },
            fallbackText: "",
          },
        ],
      },
      {
        id: "i-resource-only",
        threadId: "t-stage2-md",
        turnId: "turn-s2",
        ordinal: 3,
        createdAt: at,
        updatedAt: at,
        kind: "assistant_message",
        text: "",
        resources: [
          {
            kind: "artifact_revision",
            environmentId: "local",
            mime: "image/png",
            size: 128,
            artifactId: "11111111-1111-4111-8111-111111111111",
            revisionId: "22222222-2222-4222-8222-222222222222",
            manifestId: "33333333-3333-4333-8333-333333333333",
            entryPath: "chart.png",
            title: "chart.png",
            artifactKind: "image",
          },
        ],
      },
      {
        id: "i-fenced-legacy-and-openui",
        threadId: "t-stage2-md",
        turnId: "turn-s2",
        ordinal: 4,
        createdAt: at,
        updatedAt: at,
        kind: "assistant_message",
        text: [
          "前言",
          '```suco-ui\n{"version":1,"fallbackText":"旧围栏摘要","root":{"type":"text","content":"旧围栏原文"}}\n```',
          '```openui\nroot = Col([Text("新OpenUI导出正文")])\n```',
        ].join("\n\n"),
      },
    ],
    tasks: [],
  });
  assert.ok(md2.includes("静态标题导出"));
  assert.equal(md2.includes("65%"), false);
  assert.equal(md2.includes("72%"), false);
  assert.ok(md2.includes("[suco.ui v1]"));
  assert.ok(md2.includes("<summary>旧版交互源文</summary>"));
  assert.ok(md2.includes('"value": 72'));
  assert.ok(md2.includes('"#e76b35"'));
  assert.ok(md2.includes("suco://"));
  assert.ok(md2.includes("```suco-ui"));
  assert.ok(md2.includes("旧围栏原文"));
  assert.ok(md2.includes("新OpenUI导出正文"));
  assert.ok(md2.includes("<summary>OpenUI 源文</summary>"));
});

function openUiExportFixture() {
  const at = Date.UTC(2026, 11, 27, 10, 0);
  const thread = {
    id: "t-openui-md",
    workspaceId: "w-1",
    workspaceVersion: 1,
    projectId: null,
    title: "OpenUI Export",
    parentThreadId: null,
    rootThreadId: "t-openui-md",
    depth: 0,
    origin: "user" as const,
    model: { provider: "codex" as const, model: "gpt-6.2-sol", effort: null, speed: null, ultracode: false },
    permissionMode: "ask" as const,
    pinnedAt: null,
    archivedAt: null,
    archivedWith: null,
    promotedAt: null,
    parentSummaryThrough: null,
    parentSummaryAfter: null,
    contextClearPending: false,
    userMessagedAt: at,
    groupId: null,
    createdAt: at,
    updatedAt: at,
  };
  const openUiMsg = [
    "排班说明：",
    "```openui",
    "$rain = false",
    "root = Card([hdr, body, btn])",
    'hdr = Title("市集排班卡", "md")',
    'body = Text($rain ? "HIDDEN_RAIN_TEXT" : "晴天外摆")',
    'btn = SubmitButton("确认排班", "confirm_shift", "HIDDEN_MSG", "primary")',
    "```",
  ].join("\n");
  const base = {
    thread,
    project: undefined,
    parent: undefined,
    turns: [],
    items: [
      {
        id: "i-openui-1",
        threadId: thread.id,
        turnId: "turn-1",
        ordinal: 1,
        createdAt: at,
        updatedAt: at,
        kind: "assistant_message" as const,
        text: openUiMsg,
      },
    ],
    tasks: [],
  };

  return { base, openUiMsg };
}

test("markdown export renders OpenUI deterministic visible projection with collapsible original source in zh-CN and en", () => {
  const { base, openUiMsg } = openUiExportFixture();
  const zh = renderConversation({ ...base, locale: "zh-CN" });
  assert.ok(zh.includes("排班说明："));
  assert.ok(zh.includes("市集排班卡"));
  assert.ok(zh.includes("晴天外摆"));
  assert.ok(zh.includes("<details>\n<summary>OpenUI 源文</summary>"));
  assert.ok(zh.includes("```openui"));
  // The visible projection outside <details> must not include hidden branch text.
  const zhBeforeDetails = zh.split("<details>")[0]!;
  assert.equal(zhBeforeDetails.includes("HIDDEN_RAIN_TEXT"), false);
  assert.equal(zhBeforeDetails.includes("HIDDEN_MSG"), false);

  const en = renderConversation({ ...base, locale: "en" });
  assert.ok(en.includes("市集排班卡"));
  assert.ok(en.includes("<details>\n<summary>OpenUI Source</summary>"));

  const legacy = '~~~suco-ui\n{"version":2,"fallbackText":"旧"}\n~~~\n\n';
  const diagram = "~~~mermaid\nflowchart LR\nA --> B\n~~~\n\n";
  const mixed = (prefix: string) =>
    renderConversation({
      ...base,
      locale: "en",
      items: [{ ...base.items[0]!, text: prefix + openUiMsg }],
    });
  const overBudget = mixed(legacy.repeat(4));
  assert.ok(overBudget.includes(legacy.repeat(4) + openUiMsg));
  assert.ok(!overBudget.includes("<summary>OpenUI Source</summary>"));
  const withinBudget = mixed(legacy.repeat(3) + diagram);
  assert.ok(withinBudget.includes(diagram));
  assert.ok(withinBudget.includes("<summary>OpenUI Source</summary>"));
});

test("unfinished assistant fences end before appended blocks and the following message", () => {
  const { base } = openUiExportFixture();
  const first = base.items[0]!;
  for (const text of [
    '~~~~openui\nroot = Text("Hello")',
    '```suco-ui\n{"version":1}',
    "  ~~~~openui v9\n  unfinished",
    "> ```suco-ui\n> {}",
    "```mermaid\nflowchart LR",
    '~~~openui\nroot = Text("Hello")\n~~~\n\n````ts\nexample',
  ]) {
    const md = renderConversation({
      ...base,
      items: [
        { ...first, text, blocks: [{ type: "suco.ui", version: 1, payload: {}, fallbackText: "NextSummary" }] },
        { ...first, id: "next", ordinal: 2, text: "NextMessage" },
      ],
    });
    const segments = scanMarkdownFences(md);
    const outside = segments.flatMap((seg) => (seg.kind === "text" ? [seg.raw] : [])).join("\n");
    assert.ok(outside.includes("NextSummary"), text);
    assert.ok(outside.includes("NextMessage"), text);
    assert.equal(
      segments.some((seg) => seg.kind === "fence" && !seg.closed),
      false,
      text,
    );
    if (md.includes("<details>")) assert.ok(outside.includes("</details>"), text);
  }
});

test("export closes interrupted code only when CommonMark treats it as a fence outside HTML", () => {
  const { base } = openUiExportFixture();
  const first = base.items[0]!;
  for (const html of ["<hr>", "<div>abc</div>"]) {
    for (const opener of ["~~~suco-ui", "```openui v9", "~~~openui"]) {
      for (const gap of ["\n", "\n\n"]) {
        const text = html + gap + opener + '\nroot = Text("hi")\n';
        const md = renderConversation({
          ...base,
          items: [
            {
              ...first,
              text,
              blocks: [
                {
                  type: "suco.ui",
                  version: 1,
                  payload: { type: "stack", children: [], fallbackText: "NextSummary" },
                  fallbackText: "",
                },
              ],
            },
            { ...first, id: "next", ordinal: 2, text: "NextMessage" },
          ],
        });
        const nodes = fromMarkdown(md).children;
        const paragraphs = nodes.flatMap((node) =>
          node.type === "paragraph"
            ? node.children.flatMap((child) => (child.type === "text" ? [child.value] : []))
            : [],
        );
        assert.ok(paragraphs.includes("NextSummary"), md);
        assert.ok(paragraphs.includes("NextMessage"), md);
        if (gap === "\n") assert.ok(md.includes(text + "\n\nNextSummary"), md);
        else assert.ok(md.includes(opener.slice(0, 3) + "\n\n"), md);
      }
    }
  }
});

test("fence-like UI text stays visible without capturing source disclosures or later replies", () => {
  const { base } = openUiExportFixture();
  const first = base.items[0]!;
  const text = '~~~openui\nroot = Text("```")\n~~~';
  const md = renderConversation({
    ...base,
    items: [
      { ...first, text, blocks: [{ type: "suco.ui", version: 1, payload: {}, fallbackText: "~~~~" }] },
      { ...first, id: "next", ordinal: 2, text: "NextMessage" },
    ],
  });
  assert.ok(md.includes(text));
  const nodes = fromMarkdown(md).children;
  assert.deepEqual(
    nodes.flatMap((n) => (n.type === "code" ? [n.lang] : [])),
    ["openui"],
  );
  assert.equal(nodes.at(-1)?.type, "paragraph");
});

test("M1: markdown export never promotes conditional bare-root title outside details while preserving raw source and unconditional bare-root card titles", () => {
  const { base } = openUiExportFixture();
  const first = base.items[0]!;
  const conditionalBareFlow = {
    type: "flowchart",
    title: "已获批准",
    visibleWhen: { expr: "false" },
    nodes: [{ id: "A", label: "已付款" }],
  };
  const unconditionalBareCard = {
    type: "card",
    title: "无条件裸根导出卡片",
    children: [],
  };

  const md = renderConversation({
    ...base,
    locale: "zh-CN",
    items: [
      {
        ...first,
        id: "i-m1-export",
        text: "",
        blocks: [
          { type: "suco.ui", version: 1, payload: conditionalBareFlow, fallbackText: "" },
          { type: "suco.ui", version: 1, payload: unconditionalBareCard, fallbackText: "" },
        ],
      },
    ],
  });

  // Conditional bare-root block falls back to `[suco.ui v1]` + collapsible raw JSON `<details>` instead of promoting `"已获批准"` as a visible fact.
  assert.ok(md.includes("[suco.ui v1]"));
  assert.ok(md.includes("<details>\n<summary>旧版交互源文</summary>"));
  const [beforeDetails, afterDetails = ""] = md.split("<details>");
  assert.equal(beforeDetails!.includes("已获批准"), false);
  assert.equal(beforeDetails!.includes("已付款"), false);
  assert.ok(afterDetails.includes("已获批准"));
  assert.ok(afterDetails.includes("已付款"));
  // Unconditional bare-root card preserves its static title outside `<details>`.
  const outsideDetails = md.replace(/<details>[\s\S]*?<\/details>/g, "");
  assert.ok(outsideDetails.includes("无条件裸根导出卡片"));
});

test("markdown export renders artifact_delivery and rewrites bound short handles to canonical immutable URIs", () => {
  const { base } = openUiExportFixture();
  const first = base.items[0]!;
  const ref = {
    kind: "artifact_revision" as const,
    environmentId: "11111111-1111-4111-8111-111111111111",
    artifactId: "22222222-2222-4222-8222-222222222222",
    revisionId: "33333333-3333-4333-8333-333333333333",
    manifestId: "44444444-4444-4444-8444-444444444444",
    entryPath: "demo.html",
    title: "Demo Preview",
    artifactKind: "html" as const,
    mime: "text/html",
    size: 42,
  };
  const canonical = `suco://artifact/${ref.artifactId}/${ref.revisionId}`;
  const shortHandle = "suco://ref/7-4";
  const items: Parameters<typeof renderConversation>[0]["items"] = [
    {
      id: "u1",
      threadId: first.threadId,
      turnId: first.turnId,
      ordinal: 1,
      createdAt: first.createdAt,
      updatedAt: first.updatedAt,
      kind: "user_message",
      origin: "user",
      text: `Review [Demo](${shortHandle})`,
      resources: [],
      taskId: null,
      references: [],
      inlineAssets: [{ target: shortHandle, ref }],
    },
    {
      id: "d1",
      threadId: first.threadId,
      turnId: first.turnId,
      ordinal: 2,
      createdAt: first.createdAt,
      updatedAt: first.updatedAt,
      kind: "artifact_delivery",
      resources: [ref],
    },
    {
      id: "a1",
      threadId: first.threadId,
      turnId: first.turnId,
      ordinal: 3,
      createdAt: first.createdAt,
      updatedAt: first.updatedAt,
      kind: "assistant_message",
      text: `See [Demo](${shortHandle})`,
      resources: [ref],
      assetTargets: [shortHandle],
    },
  ];
  const zhMd = renderConversation({ ...base, locale: "zh-CN", items });
  assert.ok(zhMd.includes(`Review [Demo](${canonical})`), zhMd);
  assert.ok(zhMd.includes(`- 交付产物：[Demo Preview](${canonical})`), zhMd);
  assert.ok(zhMd.includes(`See [Demo](${canonical})`), zhMd);
  assert.equal(zhMd.includes(shortHandle), false);

  const enMd = renderConversation({ ...base, locale: "en", items });
  assert.ok(enMd.includes(`- Delivered artifact: [Demo Preview](${canonical})`), enMd);
  assert.equal(enMd.includes(shortHandle), false);
});
