import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ToolCall } from "@suco/protocol";
import { classifyToolActivity } from "./activityClassifier.ts";
import { toolActivity, toolIconKind } from "./toolDisplay.ts";

describe("activityClassifier", () => {
  test("classifies read, search, web, edit, command, and unknown MCP tools consistently across providers", () => {
    const read = classifyToolActivity({
      kind: "other",
      name: "Read",
      input: { file_path: "apps/client/src/features/session/EpisodeRow.tsx" },
      category: "read",
    });
    assert.equal(read.action, "read");
    assert.equal(read.icon, "rules");
    assert.equal(read.categoryLabel, "读取文件");
    assert.equal(read.detailLabel, "读取 session/EpisodeRow.tsx");

    const webSearch = classifyToolActivity({ kind: "web_search", query: "NSH scrolling reveal" });
    assert.equal(webSearch.action, "web");
    assert.equal(webSearch.icon, "globe");
    assert.equal(webSearch.categoryLabel, "搜索网页");
    assert.equal(webSearch.detailLabel, "搜索 NSH scrolling reveal");

    const webFetch = classifyToolActivity({
      kind: "other",
      name: "WebFetch",
      input: { url: "https://nsh.dev/docs/scrolling" },
      category: "web",
    });
    assert.equal(webFetch.action, "web");
    assert.equal(webFetch.icon, "globe");
    assert.equal(webFetch.categoryLabel, "访问网页");
    assert.equal(webFetch.detailLabel, "访问 nsh.dev");

    const edit = classifyToolActivity({
      kind: "file_change",
      changes: [{ path: "apps/client/src/stores/episodes.ts", change: "modify" }],
    });
    assert.equal(edit.action, "edit");
    assert.equal(edit.icon, "diff");
    assert.equal(edit.categoryLabel, "修改文件");
    assert.equal(edit.detailLabel, "修改 stores/episodes.ts");

    const titledCmd = classifyToolActivity({
      kind: "command",
      command: "git status --short",
      cwd: null,
      title: "Check git status",
    });
    assert.equal(titledCmd.action, "command");
    assert.equal(titledCmd.icon, "terminal");
    assert.equal(titledCmd.categoryLabel, "运行命令");
    assert.equal(titledCmd.detailLabel, "Check git status");

    const mixedReadSearchCmd: ToolCall = {
      kind: "command",
      command: "ls src && cat package.json",
      cwd: null,
      title: "Inspect project layout",
      actions: [
        { type: "list", path: "src" },
        { type: "read", name: "package.json", path: "package.json" },
      ],
    };
    const mixedClassified = classifyToolActivity(mixedReadSearchCmd);
    assert.equal(mixedClassified.action, "search");
    assert.equal(mixedClassified.icon, "search");
    assert.equal(mixedClassified.categoryLabel, "查找代码");
    assert.equal(mixedClassified.detailLabel, "Inspect project layout");
    // Base helpers stay aligned with the classifier across live, expanded, and summary surfaces.
    assert.equal(toolActivity(mixedReadSearchCmd).kind, "search");
    assert.equal(toolIconKind(mixedReadSearchCmd), "search");

    // Untitled mixed read + search command stays aligned without falling back to raw shell or generic command merging.
    const untitledMixed: ToolCall = {
      kind: "command",
      command: "rg foo src && sed -n '1,20p' src/a.ts",
      cwd: null,
      actions: [
        { type: "search", query: "foo", path: "src" },
        { type: "read", name: "a.ts", path: "src/a.ts" },
      ],
    };
    const untitledMixedClassified = classifyToolActivity(untitledMixed);
    assert.equal(untitledMixedClassified.action, "search");
    assert.equal(untitledMixedClassified.icon, "search");
    assert.equal(untitledMixedClassified.detailLabel, "查找了 2 处");
    assert.equal(untitledMixedClassified.liveDisplay.text, "正在查找 2 处");
    assert.equal(untitledMixedClassified.isGenericCommand, false);

    // Opaque technical shell command degrades cleanly and is flagged for command grouping.
    const opaqueShell = classifyToolActivity({ kind: "command", command: "pnpm check && git status", cwd: null });
    assert.equal(opaqueShell.action, "command");
    assert.equal(opaqueShell.icon, "terminal");
    assert.equal(opaqueShell.detailLabel, "运行命令");
    assert.equal(opaqueShell.liveDisplay.text, "正在运行命令");
    assert.equal(opaqueShell.isGenericCommand, true);

    const mcp = classifyToolActivity({ kind: "mcp", server: "figma", tool: "get_design_context", input: {} });
    assert.equal(mcp.action, "tool");
    assert.equal(mcp.icon, "tool");
    assert.equal(mcp.categoryLabel, "调用工具");
    assert.equal(mcp.detailLabel, "figma：get design context");
  });

  test("distinguishes research subagents (Antigravity / Claude) while keeping Codex spawn_agent and general subagents as subagent (separate from Suco delegate)", () => {
    const agyResearch = classifyToolActivity({
      kind: "other",
      name: "invoke_subagent",
      input: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Map render path" },
      title: "Codebase Researcher",
      category: "agent",
    });
    assert.equal(agyResearch.action, "research");
    assert.equal(agyResearch.icon, "search");
    assert.equal(agyResearch.categoryLabel, "调研");
    assert.equal(agyResearch.detailLabel, "调研：Codebase Researcher");

    const claudeExplore = classifyToolActivity({
      kind: "other",
      name: "Agent",
      input: { subagent_type: "Explore", description: "Check auth middleware" },
    });
    assert.equal(claudeExplore.action, "research");
    assert.equal(claudeExplore.icon, "search");
    assert.equal(claudeExplore.detailLabel, "调研：Check auth middleware");

    // Matches actual Codex Host `collabInput()` output shape (prompt/model/reasoningEffort/receiverThreadIds/agentsStates).
    const codexSpawn = classifyToolActivity({
      kind: "other",
      name: "spawn_agent",
      input: {
        prompt: "Trace SQLite queries",
        model: "gpt-6.2-sol",
        reasoningEffort: "high",
        receiverThreadIds: [],
        agentsStates: {},
      },
    });
    assert.equal(codexSpawn.action, "subagent");
    assert.equal(codexSpawn.icon, "subagent");
    assert.equal(codexSpawn.categoryLabel, "启动子 Agent");

    const generalSubagent = classifyToolActivity({
      kind: "other",
      name: "invoke_subagent",
      input: { TypeName: "self", Role: "Implementation Worker" },
      title: "Implementation Worker",
      category: "agent",
    });
    assert.equal(generalSubagent.action, "subagent");
    assert.equal(generalSubagent.icon, "subagent");
    assert.equal(generalSubagent.categoryLabel, "启动子 Agent");

    const workflow = classifyToolActivity({
      kind: "other",
      name: "run_workflow",
      input: { Description: "Parallel audit" },
      title: "Parallel audit",
      category: "agent",
    });
    assert.equal(workflow.action, "workflow");
    assert.equal(workflow.categoryLabel, "运行工作流");
  });
});
