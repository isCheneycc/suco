import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { withFallbackLocale } from "./i18n.ts";
import type { ToolCall } from "@suco/protocol";
import {
  clip,
  commandGroupLabel,
  commandRunningCountDisplay,
  compactionLabel,
  describeTool,
  displayCommand,
  humanizeName,
  isGenericCommandTool,
  isNativeAgentTool,
  shortPath,
  toolActivity,
  toolHasExpandableDetails,
  toolIconKind,
  toolIsMono,
  toolLabel,
  unwrapShellCommand,
} from "./toolDisplay.ts";

const suco = (tool: string, input: unknown = {}): ToolCall => ({ kind: "mcp", server: "suco", tool, input });
const other = (name: string, input: unknown = {}): ToolCall => ({ kind: "other", name, input });

describe("toolLabel", () => {
  test("names Suco's own tools by what they do", () => {
    assert.equal(toolLabel(suco("delegate_task", { task: "x", title: "审查改动" })), "委派「审查改动」");
    assert.equal(toolLabel(suco("delegate_task", { task: "x", title: "  " })), "委派任务");
    assert.equal(toolLabel(suco("task_status", { taskId: "k1" })), "查看委派状态");
    assert.equal(toolLabel(suco("task_followup")), "继续委派任务");
    assert.equal(toolLabel(suco("task_continue")), "继续委派任务");
    assert.equal(toolLabel(suco("task_cancel")), "停止委派任务");
    assert.equal(toolLabel(suco("thread_read")), "读取对话记录");
    assert.equal(toolLabel(suco("capabilities")), "查看可委派的模型");
    assert.equal(toolLabel(suco("brand_new_tool")), "Suco：brand new tool");
  });

  test("names the model invited to reply, by its display name when one is given", () => {
    const invite = suco("invite_reply", { target: { provider: "codex", model: "gpt-6.2-astra" }, message: "?" });
    assert.equal(toolLabel(invite), "邀请 gpt-6.2-astra 回复");
    assert.equal(
      toolLabel(invite, { modelName: (s) => (s.model === "gpt-6.2-astra" ? "GPT-6.2 Astra" : s.model) }),
      "邀请 GPT-6.2 Astra 回复",
    );
    assert.equal(toolLabel(suco("invite_reply", { message: "?" })), "邀请其他模型回复");
    // A malformed provider id: the model id as it came, no name looked up.
    assert.equal(
      toolLabel(suco("invite_reply", { target: { provider: "Bad Provider", model: "m" } }), {
        modelName: () => "never",
      }),
      "邀请 m 回复",
    );
    // An open third-party provider id still resolves through `modelName`.
    assert.equal(
      toolLabel(suco("invite_reply", { target: { provider: "gemini", model: "gemini-4-pro" } }), {
        modelName: (s) => (s.provider === "gemini" ? "Gemini 4 Pro" : s.model),
      }),
      "邀请 Gemini 4 Pro 回复",
    );
  });

  test("names a report to the parent by its summary, cut to one short line", () => {
    assert.equal(
      toolLabel(suco("report_to_parent", { message: "长文", summary: "登录问题已修复" })),
      "向父会话汇报：登录问题已修复",
    );
    assert.equal(toolLabel(suco("report_to_parent", { message: "长文", summary: " \n " })), "向父会话汇报");
    assert.equal(toolLabel(suco("report_to_parent", { message: "长文" })), "向父会话汇报");
    const long = toolLabel(suco("report_to_parent", { message: "x", summary: "汇".repeat(200) }));
    assert.ok(long.startsWith("向父会话汇报：") && long.endsWith("…") && !long.includes("·"), long);
  });

  test("names another server's tool by its server and its name in words", () => {
    assert.equal(toolLabel({ kind: "mcp", server: "yunxiao", tool: "get_issue", input: {} }), "yunxiao：get issue");
    assert.equal(toolLabel({ kind: "mcp", server: "", tool: "list-items", input: null }), "list items");
  });

  test("says what the built-in tools did, with the file, pattern or page they were given", () => {
    assert.equal(toolLabel(other("Read", { file_path: "/Users/me/repo/src/app.ts" })), "读取 src/app.ts");
    assert.equal(toolLabel(other("Read", { file_path: "app.ts" })), "读取 app.ts");
    assert.equal(toolLabel(other("NotebookRead", { notebook_path: "a/b/c.ipynb" })), "读取 b/c.ipynb");
    assert.equal(toolLabel(other("view_image", { path: "/tmp/shot.png" })), "查看图片");
    assert.equal(toolLabel(other("Grep", { pattern: "toolSummary" })), "搜索「toolSummary」");
    assert.equal(toolLabel(other("Glob", { pattern: "**/*.ts" })), "查找文件 **/*.ts");
    assert.equal(toolLabel(other("LS", { path: "/repo/src" })), "列出目录 repo/src");
    assert.equal(toolLabel(other("WebFetch", { url: "https://docs.example.com/a?b=1" })), "访问 docs.example.com");
    assert.equal(toolLabel(other("ToolSearch", { query: "select:Read" })), "加载工具");
    assert.equal(toolLabel(other("Task", { description: "找出调用方", prompt: "…" })), "启动子 Agent：找出调用方");
    assert.equal(toolLabel(other("spawn_agent", { prompt: "Review\nthe diff" })), "启动子 Agent：Review the diff");
    assert.equal(toolLabel(other("spawn_agent", { agentPath: "/root/first", prompt: null })), "启动子 Agent：first");
    assert.equal(
      toolLabel({
        kind: "other",
        name: "invoke_subagent",
        title: "Run invoke_subagent",
        input: { Role: "Calc Logic Reviewer", Prompt: "Check calc.ts" },
        category: "agent",
      }),
      "启动子 Agent：Calc Logic Reviewer",
    );
    assert.equal(toolLabel(other("collab_wait")), "等待子 Agent");
    assert.equal(toolLabel(other("collab_interacted", { agentPath: "/root/first" })), "续接子 Agent：first");
    assert.equal(toolLabel(other("collab_completed", { agentPath: "/root/first" })), "子 Agent 已完成：first");
    assert.equal(toolLabel(other("collab_interrupted", { agentPath: "/root/second" })), "子 Agent 已中断：second");
    assert.equal(toolLabel(other("collab_closeAgent")), "停止子 Agent");
    assert.equal(toolLabel(other("collab_listAgents")), "查看子 Agent");
    assert.equal(toolLabel(other("Skill", { skill: "ui-verification" })), "使用技能 ui-verification");
    assert.equal(toolLabel(other("NotebookEdit", { notebook_path: "n.ipynb" })), "编辑笔记本 n.ipynb");
    assert.equal(toolLabel(other("AskUserQuestion")), "向你确认");
    assert.equal(toolLabel(other("EnterPlanMode")), "进入规划模式");
    assert.equal(toolLabel(other("ExitPlanMode", { plan: "…" })), "退出规划模式");
    assert.equal(toolLabel(other("Mystery_tool")), "Mystery tool");
  });

  test("counts the to-dos done", () => {
    const todos = [{ status: "completed" }, { status: "in_progress" }, { status: "completed" }, null];
    assert.equal(toolLabel(other("TodoWrite", { todos })), "更新待办（2/4）");
    assert.equal(toolLabel(other("TodoWrite", { todos: [] })), "更新待办");
    assert.equal(toolLabel(other("TodoWrite", { todos: "x" })), "更新待办");
  });

  test("falls back to plain words when the input is missing or of another type", () => {
    for (const input of [null, undefined, "text", 3, [], { file_path: 7, pattern: null, url: {}, description: [] }]) {
      assert.equal(toolLabel(other("Read", input)), "读取文件");
      assert.equal(toolLabel(other("Grep", input)), "搜索内容");
      assert.equal(toolLabel(other("Glob", input)), "查找文件");
      assert.equal(toolLabel(other("LS", input)), "列出目录");
      assert.equal(toolLabel(other("WebFetch", input)), "访问网页");
      assert.equal(toolLabel(other("Agent", input)), "启动子 Agent");
      assert.equal(toolLabel(other("Skill", input)), "使用技能");
      assert.equal(toolLabel(other("view_image", input)), "查看图片");
      assert.equal(toolLabel(suco("delegate_task", input)), "委派任务");
      assert.equal(toolLabel(suco("invite_reply", input)), "邀请其他模型回复");
    }
  });

  test("degrades untitled opaque shell commands to generic command label, and names file changes and searches", () => {
    assert.equal(toolLabel({ kind: "command", command: "  pnpm check ", cwd: null }), "运行命令");
    assert.equal(
      withFallbackLocale("en", () => toolLabel({ kind: "command", command: "  pnpm check ", cwd: null })),
      "Run command",
    );
    assert.equal(toolLabel({ kind: "command", command: "   ", cwd: null }), "运行命令");
    assert.equal(isGenericCommandTool({ kind: "command", command: "pnpm check", cwd: null }), true);
    assert.equal(isGenericCommandTool({ kind: "command", command: "pnpm check", cwd: null, title: "检查项目" }), false);
    assert.equal(
      toolLabel({ kind: "file_change", changes: [{ path: "/repo/src/a.ts", change: "add" }] }),
      "新建 src/a.ts",
    );
    assert.equal(toolLabel({ kind: "file_change", changes: [{ path: "", change: "modify" }] }), "修改文件");
    assert.equal(
      toolLabel({
        kind: "file_change",
        changes: [
          { path: "a", change: "modify" },
          { path: "b", change: "delete" },
        ],
      }),
      "改动 2 个文件",
    );
    assert.equal(toolLabel({ kind: "web_search", query: "nsh popover" }), "搜索 nsh popover");
    assert.equal(toolLabel({ kind: "web_search", query: " " }), "搜索网页");
  });

  test("cuts long titles, patterns and paths, never with a middle dot", () => {
    const long = "很".repeat(80);
    const label = toolLabel(suco("delegate_task", { title: long }));
    assert.ok([...label].length < 60);
    assert.ok(label.endsWith("…」"));
    const samples = [
      label,
      toolLabel(other("Grep", { pattern: "x".repeat(200) })),
      toolLabel({ kind: "mcp", server: "s", tool: "a.b_c", input: {} }),
      toolLabel(other("TodoWrite", { todos: [{ status: "completed" }] })),
    ];
    for (const s of samples) assert.ok(!s.includes("·"), s);
  });
});

describe("helpers", () => {
  test("shortPath keeps the last two parts", () => {
    assert.equal(shortPath("/a/b/c/d.ts"), "c/d.ts");
    assert.equal(shortPath("C:\\work\\src\\x.ts"), "src/x.ts");
    assert.equal(shortPath("x.ts"), "x.ts");
    assert.equal(shortPath("/"), "/");
  });

  test("clip cuts by characters", () => {
    assert.equal(clip("abc", 3), "abc");
    assert.equal(clip("abcd", 3), "ab…");
  });

  test("humanizeName turns separators into spaces", () => {
    assert.equal(humanizeName("get_issue"), "get issue");
    assert.equal(humanizeName("list--items__now"), "list items now");
    assert.equal(humanizeName("__"), "未命名工具");
  });
});

describe("toolIconKind", () => {
  test("Suco's tools have the icon of what they do", () => {
    assert.equal(toolIconKind(suco("delegate_task")), "delegate");
    assert.equal(toolIconKind(suco("task_status")), "delegate");
    assert.equal(toolIconKind(suco("thread_read")), "rules");
    assert.equal(toolIconKind(suco("report_to_parent")), "back");
    assert.equal(toolIconKind(suco("invite_reply")), "chat");
    assert.equal(toolIconKind(suco("unknown")), "tool");
    assert.equal(toolIconKind({ kind: "mcp", server: "x", tool: "task_status", input: {} }), "tool");
  });

  test("built-in tools by what they do", () => {
    assert.equal(toolIconKind(other("Grep")), "search");
    assert.equal(toolIconKind(other("Read")), "rules");
    assert.equal(toolIconKind(other("WebFetch")), "globe");
    assert.equal(toolIconKind(other("collab_wait")), "subagent");
    assert.equal(toolIconKind(other("spawn_agent")), "subagent");
    assert.equal(toolIconKind(other("invoke_subagent")), "subagent");
    assert.equal(toolIconKind(other("TodoWrite")), "list");
    assert.equal(toolIconKind(other("ToolSearch")), "tool");
    assert.equal(toolIconKind({ kind: "command", command: "ls", cwd: null }), "terminal");
  });
});

describe("toolActivity", () => {
  test("classifies every provider tool into the closed abstract activity set without leaking raw tool names", () => {
    assert.deepEqual(toolActivity({ kind: "web_search", query: "tsrs" }), {
      kind: "web",
      liveLabel: "搜索网页",
      settledLabel: "搜索网页",
    });
    assert.deepEqual(toolActivity(other("WebFetch", { url: "https://example.com" })), {
      kind: "web",
      liveLabel: "访问网页",
      settledLabel: "访问网页",
    });
    assert.deepEqual(toolActivity({ kind: "other", name: "gemini_web", input: {}, category: "web" }), {
      kind: "web",
      liveLabel: "搜索网页",
      settledLabel: "搜索网页",
    });
    assert.deepEqual(toolActivity(other("Read", { file_path: "a.ts" })), {
      kind: "read",
      liveLabel: "读取文件",
      settledLabel: "读取文件",
    });
    assert.deepEqual(
      toolActivity({
        kind: "command",
        command: "cat a.ts",
        cwd: null,
        actions: [{ type: "read", name: "a.ts", path: "a.ts" }],
      }),
      { kind: "read", liveLabel: "读取文件", settledLabel: "读取文件" },
    );
    assert.deepEqual(toolActivity(other("Grep", { pattern: "foo" })), {
      kind: "search",
      liveLabel: "查找代码",
      settledLabel: "查找代码",
    });
    assert.deepEqual(
      toolActivity({
        kind: "command",
        command: "ls src",
        cwd: null,
        actions: [{ type: "list", path: "src" }],
      }),
      { kind: "search", liveLabel: "查找代码", settledLabel: "查找代码" },
    );
    assert.deepEqual(toolActivity({ kind: "file_change", changes: [{ path: "a.ts", change: "modify" }] }), {
      kind: "edit",
      liveLabel: "修改文件",
      settledLabel: "修改文件",
    });
    assert.deepEqual(toolActivity(other("NotebookEdit", { notebook_path: "a.ipynb" })), {
      kind: "edit",
      liveLabel: "修改文件",
      settledLabel: "修改文件",
    });
    assert.deepEqual(toolActivity({ kind: "command", command: "pnpm check", cwd: null }), {
      kind: "command",
      liveLabel: "运行命令",
      settledLabel: "运行命令",
    });
    assert.deepEqual(toolActivity({ kind: "other", name: "view_image", input: {}, category: "image" }), {
      kind: "image",
      liveLabel: "查看图片",
      settledLabel: "查看图片",
    });
    assert.deepEqual(toolActivity({ kind: "other", name: "image_generation", input: {}, category: "image" }), {
      kind: "image",
      liveLabel: "生成图片",
      settledLabel: "生成图片",
    });
    assert.deepEqual(toolActivity({ kind: "other", name: "Skill", input: {}, category: "skill" }), {
      kind: "skill",
      liveLabel: "加载技能",
      settledLabel: "加载技能",
    });
    assert.deepEqual(toolActivity(other("Skill", { skill: "ui-verification" })), {
      kind: "skill",
      liveLabel: "加载技能",
      settledLabel: "加载技能",
    });
    assert.deepEqual(toolActivity(suco("delegate_task", { title: "a" })), {
      kind: "delegate",
      liveLabel: "等待委派回复",
      settledLabel: "1 个委派",
    });
    assert.deepEqual(toolActivity(other("collab_wait")), {
      kind: "subagent",
      liveLabel: "等待子 Agent",
      settledLabel: "等待子 Agent",
    });
    assert.deepEqual(toolActivity(other("collab_interacted", { agentPath: "/root/first" })), {
      kind: "subagent",
      liveLabel: "续接子 Agent",
      settledLabel: "续接子 Agent",
    });
    assert.deepEqual(toolActivity(other("collab_completed", { agentPath: "/root/first" })), {
      kind: "subagent",
      liveLabel: "子 Agent",
      settledLabel: "子 Agent",
    });
    assert.deepEqual(toolActivity({ kind: "other", name: "custom_agent", input: {}, category: "agent" }), {
      kind: "subagent",
      liveLabel: "启动子 Agent",
      settledLabel: "启动子 Agent",
    });
    assert.deepEqual(toolActivity({ kind: "other", name: "run_workflow", input: {}, category: "agent" }), {
      kind: "workflow",
      liveLabel: "运行工作流",
      settledLabel: "运行工作流",
    });
    assert.deepEqual(toolActivity({ kind: "mcp", server: "suco-verify", tool: "verify_choice", input: {} }), {
      kind: "tool",
      liveLabel: "调用工具",
      settledLabel: "调用工具",
    });
    assert.deepEqual(toolActivity(other("ToolSearch", { query: "Read" })), {
      kind: "tool",
      liveLabel: "调用工具",
      settledLabel: "调用工具",
    });
    assert.deepEqual(toolActivity(other("MysteryTool", {})), {
      kind: "tool",
      liveLabel: "调用工具",
      settledLabel: "调用工具",
    });
  });
});

describe("semantic normalized tool fields", () => {
  test("prefers provider-supplied title, actions, and category when present", () => {
    assert.equal(
      toolLabel({ kind: "command", command: "pnpm check", cwd: null, title: "运行全量检查" }),
      "运行全量检查",
    );
    assert.equal(
      toolLabel({
        kind: "command",
        command: "cat src/app.ts",
        cwd: null,
        actions: [{ type: "read", name: "app.ts", path: "src/app.ts" }],
      }),
      "读取 src/app.ts",
    );
    assert.equal(
      toolLabel({
        kind: "command",
        command: "rg foo src",
        cwd: null,
        actions: [{ type: "search", query: "foo", path: "src" }],
      }),
      "搜索「foo」",
    );
    assert.equal(
      toolLabel({
        kind: "command",
        command: "sleep 1",
        cwd: null,
        actions: [{ type: "unknown", command: "sleep 1" }],
      }),
      "运行命令",
    );
    assert.equal(
      toolLabel({
        kind: "command",
        command: "rg foo src && cat src/a.ts",
        cwd: null,
        actions: [
          { type: "search", query: "foo", path: "src" },
          { type: "read", name: "a.ts", path: "src/a.ts" },
        ],
      }),
      "查找了 2 处",
    );
    assert.equal(
      isGenericCommandTool({
        kind: "command",
        command: "rg foo src && cat src/a.ts",
        cwd: null,
        actions: [
          { type: "search", query: "foo", path: "src" },
          { type: "read", name: "a.ts", path: "src/a.ts" },
        ],
      }),
      false,
    );
    assert.equal(
      toolLabel({ kind: "other", name: "gemini_read_file", input: {}, title: "读取配置", category: "read" }),
      "读取配置",
    );

    assert.equal(
      toolIconKind({
        kind: "command",
        command: "cat src/a.ts",
        cwd: null,
        actions: [{ type: "read", name: "a.ts", path: "src/a.ts" }],
      }),
      "rules",
    );
    assert.equal(
      toolIconKind({
        kind: "command",
        command: "ls src",
        cwd: null,
        actions: [{ type: "list", path: "src" }],
      }),
      "folder",
    );
    assert.equal(toolIconKind({ kind: "web_search", query: "foo" }), "globe");
    assert.equal(toolIconKind({ kind: "other", name: "LS", input: {} }), "folder");
    assert.equal(toolIconKind({ kind: "other", name: "x", input: {}, category: "list" }), "folder");
    assert.equal(toolIconKind({ kind: "other", name: "x", input: {}, category: "web" }), "globe");
    assert.equal(toolIconKind({ kind: "other", name: "x", input: {}, category: "image" }), "fileMedia");
    assert.equal(toolIconKind({ kind: "other", name: "view_image", input: { path: "shot.png" } }), "fileMedia");
    assert.equal(toolIconKind({ kind: "other", name: "x", input: {}, category: "skill" }), "tool");
    assert.equal(toolIconKind({ kind: "other", name: "x", input: {}, category: "agent" }), "subagent");

    assert.equal(toolIsMono({ kind: "command", command: "pnpm check", cwd: null }), false);
    assert.equal(toolIsMono({ kind: "command", command: "pnpm check", cwd: null, title: "运行全量检查" }), false);
    assert.equal(
      toolIsMono({
        kind: "command",
        command: "cat src/a.ts",
        cwd: null,
        actions: [{ type: "read", name: "a.ts", path: "src/a.ts" }],
      }),
      false,
    );
    assert.equal(
      toolIsMono({
        kind: "command",
        command: "sleep 1",
        cwd: null,
        actions: [{ type: "unknown", command: "sleep 1" }],
      }),
      false,
    );
    assert.equal(toolIsMono({ kind: "other", name: "Read", input: {} }), false);

    assert.equal(isNativeAgentTool({ kind: "other", name: "Task", input: {} }), true);
    assert.equal(isNativeAgentTool({ kind: "other", name: "spawn_agent", input: {} }), true);
    assert.equal(isNativeAgentTool({ kind: "other", name: "invoke_subagent", input: {}, category: "agent" }), true);
    assert.equal(isNativeAgentTool({ kind: "other", name: "custom", input: {}, category: "agent" }), true);
    assert.equal(isNativeAgentTool({ kind: "other", name: "run_workflow", input: {}, category: "agent" }), false);
    assert.equal(isNativeAgentTool({ kind: "other", name: "collab_wait", input: {} }), false);
    assert.equal(isNativeAgentTool({ kind: "other", name: "Read", input: {} }), false);

    assert.equal(unwrapShellCommand("/bin/zsh -lc \"printf '%s\\n' suco-verifier\""), "printf '%s\\n' suco-verifier");
    assert.equal(unwrapShellCommand("bash -c 'git log -1 --oneline'"), "git log -1 --oneline");
    assert.equal(
      toolLabel({
        kind: "command",
        command: "/bin/zsh -lc \"printf '%s\\n' suco-verifier\"",
        cwd: null,
        actions: [{ type: "unknown", command: "printf '%s\\n' suco-verifier" }],
      }),
      "运行命令",
    );
    assert.equal(
      displayCommand({
        kind: "command",
        command: "/bin/zsh -lc \"printf '%s\\n' suco-verifier\"",
        cwd: null,
        actions: [{ type: "unknown", command: "printf '%s\\n' suco-verifier" }],
      }),
      "printf '%s\\n' suco-verifier",
    );
    assert.equal(
      displayCommand({
        kind: "command",
        command: '/bin/zsh -lc "echo \\"hello\\""',
        cwd: null,
      }),
      'echo "hello"',
    );

    assert.deepEqual(
      toolActivity({ kind: "other", name: "open_page", input: { url: "https://docs.example.com/a" }, category: "web" }),
      { kind: "web", liveLabel: "访问网页", settledLabel: "访问网页" },
    );
    assert.deepEqual(
      toolActivity({
        kind: "other",
        name: "find_in_page",
        input: { url: "https://docs.example.com/a", pattern: "hook" },
        category: "web",
      }),
      { kind: "web", liveLabel: "访问网页", settledLabel: "访问网页" },
    );
    assert.equal(
      toolLabel({ kind: "other", name: "open_page", input: { url: "https://docs.example.com/a" }, category: "web" }),
      "访问 docs.example.com",
    );
    assert.equal(
      toolLabel({
        kind: "other",
        name: "find_in_page",
        input: { url: "https://docs.example.com/a", pattern: "hook" },
        category: "web",
      }),
      "在 docs.example.com 搜索「hook」",
    );
    assert.equal(
      toolIconKind({ kind: "other", name: "open_page", input: { url: "https://docs.example.com/a" } }),
      "globe",
    );
  });

  test("multi-file read label uses total count phrasing accurately in both zh-CN and en", () => {
    const multiRead = {
      kind: "command" as const,
      command: "cat src/a.ts src/b.ts",
      cwd: null,
      actions: [
        { type: "read" as const, name: "a.ts", path: "src/a.ts" },
        { type: "read" as const, name: "b.ts", path: "src/b.ts" },
      ],
    };
    assert.equal(
      withFallbackLocale("zh-CN", () => toolLabel(multiRead)),
      "读取 src/a.ts 等 2 个文件",
    );
    assert.equal(
      withFallbackLocale("en", () => toolLabel(multiRead)),
      "Read 2 files including src/a.ts",
    );
  });

  test("toolHasExpandableDetails only enables expand when detail content exists (command, file changes, or non-empty output)", () => {
    const base = {
      id: "i1",
      threadId: "t1",
      turnId: "u1",
      ordinal: 1,
      createdAt: 1,
      updatedAt: 1,
      kind: "tool_call" as const,
    };
    // Completed view_image with no output -> non-expandable (thumbnail remains clickable separately).
    assert.equal(
      toolHasExpandableDetails({
        ...base,
        tool: { kind: "other", name: "view_image", input: { path: "shot.png" }, category: "image" },
        status: "completed",
        output: null,
      }),
      false,
    );
    // Failed / declined / interrupted tool with no command, files, or output -> non-expandable (header shows status).
    for (const status of ["failed", "declined", "interrupted"] as const) {
      assert.equal(
        toolHasExpandableDetails({
          ...base,
          tool: { kind: "other", name: "open_page", input: { url: "https://www.openui.com" }, category: "web" },
          status,
          output: null,
        }),
        false,
      );
      assert.equal(
        toolHasExpandableDetails({
          ...base,
          tool: { kind: "other", name: "open_page", input: { url: "https://www.openui.com" }, category: "web" },
          status,
          output: "   \n  ",
        }),
        false,
      );
    }
    // Failed tool or completed tool with actual output -> expandable.
    assert.equal(
      toolHasExpandableDetails({
        ...base,
        tool: { kind: "other", name: "view_image", input: { path: "shot.png" }, category: "image" },
        status: "failed",
        output: "file not found",
      }),
      true,
    );
    assert.equal(
      toolHasExpandableDetails({
        ...base,
        tool: { kind: "other", name: "view_image", input: { path: "shot.png" }, category: "image" },
        status: "completed",
        output: "decoded 1024x768",
      }),
      true,
    );
    // Live streaming output makes an otherwise empty tool expandable.
    assert.equal(
      toolHasExpandableDetails(
        {
          ...base,
          tool: { kind: "mcp", server: "suco", tool: "ping", input: {} },
          status: "running",
          output: null,
        },
        "pong",
      ),
      true,
    );
    // Generic command with raw shell -> expandable so user can inspect `$ <command>`.
    assert.equal(
      toolHasExpandableDetails({
        ...base,
        tool: { kind: "command", command: "pnpm check", cwd: null },
        status: "completed",
        output: null,
      }),
      true,
    );
    // File change with changed paths -> expandable even without text output.
    assert.equal(
      toolHasExpandableDetails({
        ...base,
        tool: { kind: "file_change", changes: [{ path: "src/a.ts", change: "modify" }] },
        status: "completed",
        output: null,
      }),
      true,
    );
    // Single semantic source & localized structured parts (no middle dots).
    const readSem = describeTool({ kind: "other", name: "Read", input: { file_path: "src/Message.tsx" } });
    assert.deepEqual(readSem.liveDisplay, {
      kind: "target",
      actionKey: "read",
      before: "正在读取 ",
      target: "src/Message.tsx",
      after: "",
      text: "正在读取 src/Message.tsx",
    });
    assert.equal(commandGroupLabel(3), "已运行 3 条命令");
    assert.equal(
      withFallbackLocale("en", () => commandGroupLabel(3)),
      "Ran 3 commands",
    );
    assert.equal(
      withFallbackLocale("en", () => commandGroupLabel(1)),
      "Ran 1 command",
    );
    assert.deepEqual(commandRunningCountDisplay(3), {
      kind: "count",
      actionKey: "command_count",
      before: "运行 ",
      count: 3,
      countText: "3",
      after: " 条命令",
      text: "运行 3 条命令",
    });
    assert.deepEqual(
      withFallbackLocale("en", () => commandRunningCountDisplay(1)),
      {
        kind: "count",
        actionKey: "command_count",
        before: "Run ",
        count: 1,
        countText: "1",
        after: " command",
        text: "Run 1 command",
      },
    );
    assert.deepEqual(
      withFallbackLocale("en", () => commandRunningCountDisplay(3)),
      {
        kind: "count",
        actionKey: "command_count",
        before: "Run ",
        count: 3,
        countText: "3",
        after: " commands",
        text: "Run 3 commands",
      },
    );
    assert.equal(compactionLabel("running"), "正在压缩上下文");
    assert.equal(compactionLabel("running", true), "上下文压缩");
    assert.equal(compactionLabel("completed"), "已压缩上下文");
    assert.equal(compactionLabel("failed"), "上下文压缩失败");
    assert.equal(compactionLabel("interrupted"), "上下文压缩已中断");
    assert.equal(
      withFallbackLocale("en", () => compactionLabel("running", true)),
      "Context compaction",
    );
    assert.equal(
      withFallbackLocale("en", () => compactionLabel("completed")),
      "Context compacted",
    );
  });
});
