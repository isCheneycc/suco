import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  acpModeForPermission,
  AntigravitySessionMapper,
  capSubagentInput,
  isAuthError,
  isResumeUnavailableError,
  isSucoMcpToolCall,
  mapAcpToolCall,
  mergeAcpToolCall,
  mergeAcpUsage,
  parseAntigravityElicitation,
  parseAvailableCommands,
  parseLoginStatus,
  parseModelsOutput,
  parsePluginsJson,
  parseUsageJson,
  pickPermissionOptionId,
  toTokenUsage,
} from "./mapping.ts";

describe("antigravity CLI output parsers", () => {
  test("parseModelsOutput strictly keeps Gemini models, strips spinner/ANSI, and aggregates efforts", () => {
    const raw = [
      "\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)",
      "gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)",
      "gemini-4-neon-medium           Gemini 4 Neon (Medium)",
      "gemini-4-neon-low              Gemini 4 Neon (Low)",
      "gemini-4-carbon-medium         Gemini 4 Carbon (Medium)",
      "gemini-4-carbon-high           Gemini 4 Carbon (High)",
      "gemini-4-carbon-low            Gemini 4 Carbon (Low)",
      "gemini-4-hydrogen-high         Gemini 4 Hydrogen (High)",
      "gemini-4-hydrogen-xhigh        Gemini 4 Hydrogen (XHigh)",
      "gemini-4-hydrogen-medium       Gemini 4 Hydrogen (Medium)",
      "gemini-4-hydrogen-low          Gemini 4 Hydrogen (Low)",
      "gemini-pro-orchestrator-neon   Orchestrator (Neon)",
      "gemini-pro-orchestrator        Orchestrator (Carbon)",
      "gemini-pro-orchestrator-argon  Orchestrator (Argon)",
      "claude-opus-5-5-low            Claude Opus 5.5 (Low)",
      "claude-opus-5-5-high           Claude Opus 5.5 (High)",
      "claude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)",
      "gpt-6-luna-low                 GPT-6 Luna (Low)",
    ].join("\n");

    const models = parseModelsOutput(raw);
    assert.deepEqual(
      models.map((m) => ({
        id: m.id,
        label: m.label,
        efforts: m.efforts,
        defaultEffort: m.defaultEffort,
        isDefault: m.isDefault,
      })),
      [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          efforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: null,
          isDefault: true,
        },
        {
          id: "gemini-4-carbon",
          label: "Gemini 4 Carbon",
          efforts: ["low", "medium", "high"],
          defaultEffort: null,
          isDefault: false,
        },
        {
          id: "gemini-4-hydrogen",
          label: "Gemini 4 Hydrogen",
          efforts: ["low", "medium", "high", "xhigh"],
          defaultEffort: null,
          isDefault: false,
        },
        {
          id: "gemini-pro-orchestrator-neon",
          label: "Orchestrator (Neon)",
          efforts: [],
          defaultEffort: null,
          isDefault: false,
        },
        {
          id: "gemini-pro-orchestrator",
          label: "Orchestrator (Carbon)",
          efforts: [],
          defaultEffort: null,
          isDefault: false,
        },
        {
          id: "gemini-pro-orchestrator-argon",
          label: "Orchestrator (Argon)",
          efforts: [],
          defaultEffort: null,
          isDefault: false,
        },
      ],
    );
    assert.ok(models.every((m) => m.id.startsWith("gemini-")));
  });

  test("parseModelsOutput returns defaultEffort null honestly when CLI reports no default", () => {
    const models = parseModelsOutput(
      "gemini-4-mini-low   Gemini 4 Mini (Low)\ngemini-4-mini-medium   Gemini 4 Mini (Medium)\n",
    );
    assert.equal(models.length, 1);
    assert.deepEqual(models[0]?.efforts, ["low", "medium"]);
    assert.equal(models[0]?.defaultEffort, null);
    assert.equal(models[0]?.isDefault, true);
  });

  test("parseUsageJson maps gemini-5h and gemini-weekly and ignores 3p buckets", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.18,
                  reset_time: "2026-12-13T06:49:53Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.6,
                  reset_time: "2026-12-10T16:37:28Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
                { id: "3p-5h", window: "5h", remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    });
    const quota = parseUsageJson(raw, 12345);
    assert.equal(quota.state, "ok");
    assert.deepEqual(quota.windows, [
      {
        id: "gemini-5h",
        durationMins: 300,
        usedPercent: 40,
        resetsAt: Date.parse("2026-12-10T16:37:28Z"),
        scope: null,
      },
      {
        id: "gemini-weekly",
        durationMins: 10080,
        usedPercent: 82,
        resetsAt: Date.parse("2026-12-13T06:49:53Z"),
        scope: null,
      },
    ]);
  });

  test("parseUsageJson returns unavailable on non-SUCCESS or missing buckets", () => {
    assert.equal(parseUsageJson("", 100).state, "unavailable");
    assert.equal(parseUsageJson("{bad json", 100).state, "unavailable");
    assert.equal(
      parseUsageJson(JSON.stringify({ status: "ERROR", response: "API key mode" }), 100).state,
      "unavailable",
    );
    assert.equal(
      parseUsageJson(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }), 100).state,
      "unavailable",
    );
  });

  test("parseLoginStatus distinguishes OAuth, API key, signed-out, and unknown error outputs", () => {
    const oauth = parseLoginStatus("Signed in as alice@example.com (Google OAuth).\n");
    assert.deepEqual(
      { status: oauth.status, loggedIn: oauth.loggedIn, label: oauth.label, billing: oauth.billing },
      { status: "logged_in", loggedIn: true, label: "alice@example.com", billing: "subscription" },
    );

    const apiKey = parseLoginStatus("Signed in as key-user (Gemini API key).");
    assert.equal(apiKey.status, "logged_in");
    assert.equal(apiKey.loggedIn, true);
    assert.equal(apiKey.billing, "api_key");

    for (const signedOut of [
      "Not signed in. Run `agy login`.",
      "Not currently signed in.",
      "No authenticated account.",
      "Error: unauthenticated",
      "User is not authenticated.",
      "Not logged in",
    ]) {
      const parsed = parseLoginStatus(signedOut);
      assert.equal(parsed.status, "not_logged_in", signedOut);
      assert.equal(parsed.loggedIn, false, signedOut);
    }

    for (const unknownText of ["dial tcp: network unreachable", "Cannot verify authenticated status right now"]) {
      const unknown = parseLoginStatus(unknownText);
      assert.equal(unknown.status, "unknown", unknownText);
      assert.equal(unknown.loggedIn, false, unknownText);
    }
  });

  test("parsePluginsJson parses enabled plugins and skips disabled ones", () => {
    const raw = JSON.stringify([
      { name: "figma", enabled: true, version: "2.2.239" },
      { name: "disabled-one", enabled: false, version: "1.0.0" },
    ]);
    assert.deepEqual(parsePluginsJson(raw), [{ id: "figma", name: "figma", version: "2.2.239" }]);
    assert.deepEqual(parsePluginsJson(""), []);
  });
});

describe("antigravity permissions, MCP detection, and errors", () => {
  test("isSucoMcpToolCall recognizes both eager mcp_suco_* and lazy call_mcp_tool forms", () => {
    assert.equal(isSucoMcpToolCall({ name: "mcp_suco_delegate_task", args: { title: "x" } }), true);
    assert.equal(
      isSucoMcpToolCall({
        name: "call_mcp_tool",
        args: { ServerName: "suco", ToolName: "delegate_task", Arguments: {} },
      }),
      true,
    );
    assert.equal(
      isSucoMcpToolCall({
        name: "call_mcp_tool",
        args: { ServerName: "figma", ToolName: "get_file", Arguments: {} },
      }),
      false,
    );
    assert.equal(isSucoMcpToolCall({ name: "run_command", args: { CommandLine: "ls" } }), false);
  });

  test("5-tier permission mode mapping matches S12", () => {
    assert.equal(acpModeForPermission("plan"), "plan");
    assert.equal(acpModeForPermission("ask"), "default");
    assert.equal(acpModeForPermission("auto"), "accept-edits");
    assert.equal(acpModeForPermission("review"), "auto");
    assert.equal(acpModeForPermission("full"), "default");
  });

  test("pickPermissionOptionId selects by option kind dynamically", () => {
    const customOptions = [
      { optionId: "permit_1", kind: "allow_once" },
      { optionId: "permit_all", kind: "allow_always" },
      { optionId: "refuse_1", kind: "reject_once" },
    ];
    assert.equal(pickPermissionOptionId(customOptions, "allow"), "permit_1");
    assert.equal(pickPermissionOptionId(customOptions, "allow_session"), "permit_all");
    assert.equal(pickPermissionOptionId(customOptions, "deny"), "refuse_1");
    assert.equal(pickPermissionOptionId(undefined, "allow"), "allow");
    assert.equal(pickPermissionOptionId(undefined, "deny"), "deny");
  });

  test("error classification distinguishes ResumeUnavailable and auth errors", () => {
    assert.equal(
      isResumeUnavailableError(-32603, "Failed to read session abc; retry, or load it with session/load"),
      true,
    );
    assert.equal(isResumeUnavailableError(-32002, "Session not found: abc"), true);
    assert.equal(isResumeUnavailableError(-32603, "Some other internal error"), false);
    assert.equal(isAuthError(-32000, "Authentication required"), true);
  });

  test("parseAvailableCommands strips leading slash and maps hints", () => {
    const commands = parseAvailableCommands([
      { name: "goal", description: "Run goal", input: { hint: "<condition>" } },
      { name: "/compact", description: "Compact" },
    ]);
    assert.deepEqual(commands, [
      { name: "goal", description: "Run goal", argumentHint: "<condition>", kind: "command", source: "antigravity" },
      { name: "compact", description: "Compact", argumentHint: null, kind: "command", source: "antigravity" },
    ]);
    assert.deepEqual(parseAvailableCommands([]), []);
    assert.equal(parseAvailableCommands(null), null);
    assert.equal(parseAvailableCommands([{}]), null);
    assert.equal(parseAvailableCommands([{ name: "/" }, { name: "  " }]), null);
  });
});

describe("AntigravitySessionMapper", () => {
  test("splits assistant messages by messageId and tool_call boundaries and maps thoughts", () => {
    const mapper = new AntigravitySessionMapper();
    const events = [
      ...mapper.startTurn("t1", "m1"),
      ...mapper.mapUpdate({
        sessionUpdate: "agent_thought_chunk",
        messageId: "step-1",
        content: { type: "text", text: "Think " },
      }),
      ...mapper.mapUpdate({
        sessionUpdate: "agent_thought_chunk",
        messageId: "step-1",
        content: { type: "text", text: "more" },
      }),
      ...mapper.mapUpdate({
        sessionUpdate: "agent_message_chunk",
        messageId: "step-1",
        content: { type: "text", text: "Checking file..." },
      }),
      ...mapper.mapUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        name: "read_file",
        status: "in_progress",
        kind: "read",
        locations: [{ path: "/repo/a.ts" }],
        args: { Path: "/repo/a.ts" },
      }),
      ...mapper.mapUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        name: "read_file",
        status: "completed",
        kind: "read",
        rawOutput: "file body",
      }),
      ...mapper.mapUpdate({
        sessionUpdate: "agent_message_chunk",
        messageId: "step-2",
        content: { type: "text", text: "All done." },
      }),
      ...mapper.mapUpdate({ sessionUpdate: "usage_update", used: 15_733, size: 1_048_576 }),
      ...mapper.finishTurn("completed", null, {
        inputTokens: 19_812,
        cachedReadTokens: 26_684,
        cachedWriteTokens: 0,
        outputTokens: 384,
        thoughtTokens: 210,
        totalTokens: 46_880,
      }),
    ];

    assert.deepEqual(
      events.map((e) => e.type),
      [
        "turn.started",
        "reasoning.delta",
        "reasoning.delta",
        "reasoning.completed",
        "message.delta",
        "message.completed",
        "tool.started",
        "tool.completed",
        "message.delta",
        "message.completed",
        "turn.completed",
      ],
    );

    const msgs = events.filter((e) => e.type === "message.completed");
    assert.deepEqual(
      msgs.map((m) => ({ itemId: m.itemId, text: m.text })),
      [
        { itemId: "step-1", text: "Checking file..." },
        { itemId: "step-2", text: "All done." },
      ],
    );

    const done = events.at(-1);
    assert.equal(done?.type, "turn.completed");
    assert.deepEqual(done.usage, {
      inputTokens: 19_812 + 26_684,
      cachedInputTokens: 26_684,
      outputTokens: 384,
      contextTokens: 15_733,
      contextWindow: 1_048_576,
    });
  });

  test("maps edit_file diff/locations and run_command exit_code properly", () => {
    const editTool = mapAcpToolCall({
      name: "edit_file",
      kind: "edit",
      locations: [{ path: "/repo/sample.txt" }],
      content: [{ type: "diff", path: "/repo/sample.txt", oldText: "a", newText: "b" }],
    });
    assert.deepEqual(editTool, {
      kind: "file_change",
      changes: [{ path: "/repo/sample.txt", change: "modify" }],
    });

    const addTool = mapAcpToolCall({
      name: "write_file",
      kind: "edit",
      locations: [{ path: "/repo/new.txt" }],
      content: [{ type: "diff", path: "/repo/new.txt", oldText: "", newText: "hello" }],
    });
    assert.deepEqual(addTool, {
      kind: "file_change",
      changes: [{ path: "/repo/new.txt", change: "add" }],
    });

    const mapper = new AntigravitySessionMapper();
    mapper.startTurn("t1", "m1");
    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      name: "run_command",
      kind: "execute",
      status: "in_progress",
      args: { CommandLine: "exit 2" },
    });
    const completed = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      name: "run_command",
      kind: "execute",
      status: "completed",
      args: { CommandLine: "exit 2" },
      rawOutput: { output: "boom", exit_code: 2 },
    });
    assert.equal(completed[0]?.type, "tool.completed");
    assert.equal(completed[0].status, "failed");
    assert.equal(completed[0].output, "boom");

    const searchCmd = mapAcpToolCall({
      name: "run_command",
      kind: "execute",
      args: {
        CommandLine: "grep -rn EpisodeRow apps/client/src | head -n 20",
        toolSummary: "Search EpisodeRow usage",
      },
    });
    assert.deepEqual(searchCmd, {
      kind: "command",
      command: "grep -rn EpisodeRow apps/client/src | head -n 20",
      cwd: null,
      title: "Search EpisodeRow usage",
      actions: [{ type: "search", query: "EpisodeRow", path: "apps/client/src" }],
    });

    const researchAgent = mapAcpToolCall({
      name: "invoke_subagent",
      args: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Inspect rendering flow" },
    });
    assert.deepEqual(researchAgent, {
      kind: "other",
      name: "invoke_subagent",
      input: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Inspect rendering flow" },
      title: "Codebase Researcher",
      category: "agent",
    });

    // Generic ACP placeholder titles like "Run invoke_subagent" must not shadow structured Role/Description.
    const genericTitledAgent = mapAcpToolCall({
      name: "invoke_subagent",
      title: "Run invoke_subagent",
      args: { TypeName: "research", Role: "Calc Logic Reviewer", Prompt: "Inspect calc.ts" },
    });
    assert.equal(genericTitledAgent.kind === "other" && genericTitledAgent.title, "Calc Logic Reviewer");

    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "sub-generic-title-1",
      name: "invoke_subagent",
      title: "Run invoke_subagent",
      status: "in_progress",
      args: { TypeName: "research", Role: "Readme Inspector", Prompt: "Read README" },
    });
    const genericDone = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-generic-title-1",
      title: "Run invoke_subagent",
      status: "completed",
      rawOutput: { output: "Launched" },
    });
    assert.equal(
      genericDone[0]?.type === "tool.completed" && genericDone[0].tool.kind === "other" && genericDone[0].tool.title,
      "Readme Inspector",
    );

    // S2: Incremental update omitting `name` with `kind: "other"` must preserve `invoke_subagent` identity and metadata.
    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "sub-kind-only-1",
      name: "invoke_subagent",
      status: "in_progress",
      args: { TypeName: "research", Role: "Flash Worker", Model: "flash", Prompt: "Check" },
    });
    const kindOnlyDone = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-kind-only-1",
      kind: "other",
      status: "completed",
      rawOutput: { output: "Launched" },
    });
    assert.equal(kindOnlyDone[0]?.type, "tool.completed");
    assert.equal(kindOnlyDone[0].tool.kind === "other" && kindOnlyDone[0].tool.name, "invoke_subagent");
    assert.equal(kindOnlyDone[0].tool.kind === "other" && kindOnlyDone[0].tool.title, "Flash Worker");

    // Partial completion `tool_call_update` frames (name/kind/status/output only) preserve initial tool semantics.
    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-read-1",
      name: "run_command",
      kind: "execute",
      status: "in_progress",
      args: { CommandLine: "cat foo.ts", toolSummary: "Inspect foo.ts" },
    });
    const readDone = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-read-1",
      name: "run_command",
      kind: "execute",
      status: "completed",
      rawOutput: { output: "export const foo = 1;", exit_code: 0 },
    });
    assert.equal(readDone[0]?.type, "tool.completed");
    assert.deepEqual(readDone[0].tool, {
      kind: "command",
      command: "cat foo.ts",
      cwd: null,
      title: "Inspect foo.ts",
      actions: [{ type: "read", name: "foo.ts", path: "foo.ts" }],
    });

    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "sub-research-1",
      name: "invoke_subagent",
      status: "in_progress",
      args: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Inspect rendering flow" },
    });
    const researchDone = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "sub-research-1",
      name: "invoke_subagent",
      status: "completed",
      rawInput: { status: "done" },
      rawOutput: { output: "Done" },
    });
    assert.equal(researchDone[0]?.type, "tool.completed");
    assert.deepEqual(researchDone[0].tool, {
      kind: "other",
      name: "invoke_subagent",
      input: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Inspect rendering flow", status: "done" },
      title: "Codebase Researcher",
      category: "agent",
    });

    // Incremental updates carrying only `content`, `title`, or partial `cwd` never corrupt `command` or `actions`.
    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-partial-1",
      name: "run_command",
      kind: "execute",
      status: "in_progress",
      args: { CommandLine: "cat a.ts", toolSummary: "Read a.ts" },
    });
    mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-partial-1",
      content: [{ type: "text", text: "streaming..." }],
    });
    mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-partial-1",
      name: "run_command",
      title: "Read file",
    });
    const partialDone = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-partial-1",
      kind: "execute",
      rawInput: { cwd: "src" },
      status: "completed",
      rawOutput: { output: "ok", exit_code: 0 },
    });
    assert.equal(partialDone[0]?.type, "tool.completed");
    assert.deepEqual(partialDone[0].tool, {
      kind: "command",
      command: "cat a.ts",
      cwd: "src",
      title: "Read file",
      actions: [{ type: "read", name: "a.ts", path: "a.ts" }],
    });
  });

  test("mergeAcpUsage sums partial steer usages cleanly", () => {
    const merged = mergeAcpUsage(
      { inputTokens: 1000, cachedReadTokens: 2000, outputTokens: 100, thoughtTokens: 20, totalTokens: 3100 },
      { inputTokens: 500, cachedReadTokens: 2500, outputTokens: 50, thoughtTokens: 10, totalTokens: 3050 },
    );
    assert.deepEqual(toTokenUsage(merged, { used: 3050, size: 1_048_576 }), {
      inputTokens: 6000,
      cachedInputTokens: 4500,
      outputTokens: 150,
      contextTokens: 3050,
      contextWindow: 1_048_576,
    });
  });

  test("update_steps intercepts exact native tool only, commits on completed with seq guard, flushes narration, and tracks openToolIds", () => {
    const logs: unknown[][] = [];
    const mapper = new AntigravitySessionMapper((...parts) => logs.push(parts));
    mapper.startTurn("t1", "in-1");

    // Narration chunk before update_steps must flush when update_steps arrives.
    mapper.mapUpdate({
      sessionUpdate: "agent_message_chunk",
      messageId: "m1",
      content: { type: "text", text: "先整理步骤" },
    });

    // Permission-first registration caches args and seq=1 before tool_call arrives.
    mapper.registerStepCall("step-1", {
      steps: [
        { title: "读协议", status: "done" },
        { title: "写实现", status: "in_progress" },
      ],
    });
    assert.equal(mapper.isStepToolCall("step-1"), true);
    assert.ok(mapper.openToolIds.has("step-1"));

    // tool_call_update omits name and args while in_progress -> does NOT emit tool.started or checklist.updated.
    const inProg = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "step-1",
      status: "in_progress",
    });
    assert.deepEqual(inProg, []);
    assert.ok(mapper.openToolIds.has("step-1"));

    // Newer step-2 arrives as first-frame completed -> flushes message, commits seq=2, emits checklist.updated, removes from openToolIds.
    const step2Events = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "step-2",
      name: "update_steps",
      status: "completed",
      args: {
        steps: [
          { title: "读协议", status: "completed" },
          { title: "写实现", status: "done" },
          { title: "跳过旧步骤", status: "skipped" },
          { title: "验证失败项", status: "failed" },
          { title: "最后收尾", status: "pending" },
        ],
        explanation: "进入下一阶段",
      },
    });
    assert.deepEqual(step2Events, [
      { type: "message.completed", turnId: "t1", itemId: "m1", text: "先整理步骤" },
      {
        type: "checklist.updated",
        turnId: "t1",
        explanation: "进入下一阶段",
        steps: [
          { title: "读协议", status: "completed" },
          { title: "写实现", status: "completed" },
          { title: "跳过旧步骤", status: "skipped" },
          { title: "验证失败项", status: "failed" },
          { title: "最后收尾", status: "pending" },
        ],
      },
    ]);
    assert.equal(mapper.openToolIds.has("step-2"), false);

    // Late completion of older step-1 (seq=1 <= lastCommittedStepSeq=2) MUST be dropped and removed from openToolIds.
    const lateStep1 = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "step-1",
      status: "completed",
    });
    assert.deepEqual(lateStep1, []);
    assert.equal(mapper.openToolIds.has("step-1"), false);

    // Repeating identical content on step-3 (seq=3) still advances lastCommittedStepSeq=3 so an earlier pending call cannot overwrite.
    mapper.registerStepCall("step-3a", { steps: [{ title: "旧", status: "pending" }] });
    const step3b = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "step-3b",
      name: "update_steps",
      status: "completed",
      args: { steps: [{ title: "读协议", status: "completed" }] },
    });
    assert.equal(step3b.length, 1);
    assert.equal(step3b[0]?.type, "checklist.updated");
    assert.deepEqual(
      mapper.mapUpdate({ sessionUpdate: "tool_call_update", toolCallId: "step-3a", status: "completed" }),
      [],
    );

    // Explicit clear `steps: []` emits empty checklist.
    const cleared = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "step-4",
      name: "update_steps",
      status: "completed",
      args: { steps: [], explanation: "should clear" },
    });
    assert.deepEqual(cleared, [{ type: "checklist.updated", turnId: "t1", steps: [], explanation: null }]);

    // Malformed payload drops and logs; failed/cancelled calls remove from openToolIds without emitting checklist or tool events.
    const beforeLogs = logs.length;
    assert.deepEqual(
      mapper.mapUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "step-bad",
        name: "update_steps",
        status: "completed",
        args: { steps: [{ title: "  ", status: "pending" }] },
      }),
      [],
    );
    assert.equal(logs.length, beforeLogs + 1);
    assert.equal(mapper.openToolIds.has("step-bad"), false);

    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "step-open",
      name: "update_steps",
      status: "in_progress",
      args: { steps: [{ title: "挂起中", status: "in_progress" }] },
    });
    assert.ok(mapper.openToolIds.has("step-open"));

    // Look-alike tools (title="update_steps", kind="think", mcp_suco_update_steps) MUST NOT be intercepted.
    const lookalike1 = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "other-1",
      name: "think_tool",
      title: "update_steps",
      kind: "think",
      status: "in_progress",
    });
    assert.equal(lookalike1[0]?.type, "tool.started");
    const lookalike2 = mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "mcp-1",
      name: "mcp_suco_update_steps",
      status: "in_progress",
    });
    assert.equal(lookalike2[0]?.type, "tool.started");

    // finishTurn closes normal open tools, but MUST NOT synthesize tool.completed for intercepted step-open!
    const finished = mapper.finishTurn("completed", null, null);
    assert.ok(finished.some((e) => e.type === "tool.completed" && e.itemId === "other-1"));
    assert.ok(finished.some((e) => e.type === "tool.completed" && e.itemId === "mcp-1"));
    assert.ok(!finished.some((e) => e.type === "tool.completed" && e.itemId === "step-open"));
    assert.equal(mapper.openToolIds.size, 0);
  });

  test("parseAntigravityElicitation sets questionFallback only when provider omits title/description", () => {
    const mapped = parseAntigravityElicitation({
      sessionId: "s-1",
      elicitationId: "e-fb",
      mode: "form",
      message: "Please answer",
      requestedSchema: {
        type: "object",
        properties: {
          q1: { type: "string", oneOf: [{ const: "a", title: "A" }] },
          q2: { type: "string", title: "问题 2", oneOf: [{ const: "b", title: "B" }] },
          q3_other: { type: "string" },
          q4_other: { type: "string", title: "请输入回复" },
        },
      },
    });
    assert.equal(mapped.runtime.kind, "user_input");
    assert.equal(mapped.runtime.questions.length, 4);
    assert.deepEqual(mapped.runtime.questions[0]?.questionFallback, { kind: "question_number", number: 1 });
    assert.equal(mapped.runtime.questions[1]?.questionFallback, undefined);
    assert.equal(mapped.runtime.questions[1]?.question, "问题 2");
    assert.deepEqual(mapped.runtime.questions[2]?.questionFallback, { kind: "reply_prompt" });
    assert.equal(mapped.runtime.questions[3]?.questionFallback, undefined);
    assert.equal(mapped.runtime.questions[3]?.question, "请输入回复");
  });

  test("capSubagentInput preserves structured metadata for oversized invoke_subagent prompts while leaving short inputs untouched", () => {
    const shortInput = {
      TypeName: "research",
      Role: "Codebase Researcher",
      Model: "Gemini Neon (High)",
      Prompt: "Inspect auth flow",
    };
    assert.equal(capSubagentInput(shortInput), shortInput);

    const hugePrompt = "请检查模块状态。".repeat(1500); // > 12,000 UTF-16 chars (> Host 8192 capInput threshold)
    const mapped = mapAcpToolCall({
      name: "invoke_subagent",
      args: {
        TypeName: "self",
        Role: "Journal Engineer",
        Model: "Gemini Neon (XHigh)",
        Prompt: hugePrompt,
      },
    });
    assert.equal(mapped.kind, "other");
    assert.equal(mapped.name, "invoke_subagent");
    assert.ok(JSON.stringify(mapped.input).length <= 7 * 1024);
    const rec = mapped.input as Record<string, unknown>;
    assert.equal(rec.TypeName, "self");
    assert.equal(rec.Role, "Journal Engineer");
    assert.equal(rec.Model, "Gemini Neon (XHigh)");
    assert.equal(typeof rec.Prompt, "string");
    assert.ok((rec.Prompt as string).endsWith("…"));

    // Incremental update arriving with a huge Prompt also stays under budget after mergeAcpToolCall.
    const initial = mapAcpToolCall({
      name: "invoke_subagent",
      args: { TypeName: "self", Role: "Snapshot Engineer", Model: "flash" },
    });
    const merged = mergeAcpToolCall(initial, {
      args: { Prompt: hugePrompt },
    });
    assert.equal(merged.kind, "other");
    assert.ok(JSON.stringify(merged.input).length <= 7 * 1024);
    const mergedRec = merged.input as Record<string, unknown>;
    assert.equal(mergedRec.TypeName, "self");
    assert.equal(mergedRec.Role, "Snapshot Engineer");
    assert.equal(mergedRec.Model, "flash");

    // Batch Subagents arrays also stay under budget while preserving Role/Model per entry.
    const batchCapped = capSubagentInput({
      Subagents: Array.from({ length: 6 }, (_, i) => ({
        TypeName: "self",
        Role: `Worker ${i}`,
        Model: "Gemini Carbon (Medium)",
        Prompt: "x".repeat(3000),
      })),
    });
    assert.ok(JSON.stringify(batchCapped).length <= 7 * 1024);
    const entries = (batchCapped as { Subagents: Array<Record<string, unknown>> }).Subagents;
    assert.equal(entries.length, 6);
    assert.equal(entries[0]?.Role, "Worker 0");
    assert.equal(entries[5]?.Model, "Gemini Carbon (Medium)");
  });
});
