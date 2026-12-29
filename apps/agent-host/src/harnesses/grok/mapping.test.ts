import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AcpRpcError } from "../acp/jsonRpcClient.ts";
import {
  decideGrokPermissionRequest,
  type GrokPermissionDecisionContext,
  pickGrokSingleOptionId,
} from "./approvals.ts";
import {
  buildGrokPromptBlocks,
  classifyGrokStopReason,
  extractGrokToolOutput,
  formatGrokTurnError,
  GrokSessionMapper,
  isGrokResumeUnavailableError,
  isVerifiedSucoMcpPayload,
  mapGrokToolCall,
  mergeGrokToolCall,
  resolveGrokToolCall,
  sanitizeGrokError,
  sanitizeGrokLog,
  toGrokTokenUsage,
} from "./mapping.ts";
import { GROK_ACP_ERROR_CODES, type GrokRequestPermissionParams } from "./protocol.ts";

describe("Grok error classification and stopReason handling", () => {
  test("isGrokResumeUnavailableError only classifies unambiguous missing sessions", () => {
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.SESSION_NOT_FOUND, "Session not found"), true);
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INVALID_PARAMS, "unknown session id abc"), true);
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Session does not exist"), true);

    // Real Grok 2.0.25 `-32603 "Path not found."` only maps to ResumeUnavailable when cwdExists is proven true.
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Path not found."), false);
    assert.equal(
      isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Path not found.", { cwdExists: false }),
      false,
    );
    assert.equal(
      isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Path not found.", { cwdExists: true }),
      true,
    );

    // Never drop native history on method-not-found, read/open/corrupt, auth, rate limit, permission, or unknown errors.
    assert.equal(
      isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.METHOD_NOT_FOUND, "session/resume not found"),
      false,
    );
    assert.equal(
      isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Failed to read session file"),
      false,
    );
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Failed to open session"), false);
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Session corrupt"), false);
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.AUTH_REQUIRED, "Session not found"), false);
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.RATE_LIMITED, "Rate limited"), false);
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INTERNAL_ERROR, "Permission denied"), false);
    assert.equal(isGrokResumeUnavailableError(GROK_ACP_ERROR_CODES.INVALID_PARAMS, "Invalid cwd"), false);
  });

  test("classifyGrokStopReason distinguishes end_turn, cancelled, limits, refusal, failure, missing, and unknown", () => {
    assert.deepEqual(classifyGrokStopReason("end_turn", false), { status: "completed", error: null });
    assert.deepEqual(classifyGrokStopReason("cancelled", false), { status: "interrupted", error: null });
    assert.deepEqual(classifyGrokStopReason("end_turn", true), { status: "interrupted", error: null });

    const maxTokens = classifyGrokStopReason("max_tokens", false, "token cap hit");
    assert.equal(maxTokens.status, "failed");
    assert.match(maxTokens.error ?? "", /max_tokens/);
    assert.match(maxTokens.error ?? "", /token cap hit/);

    const maxTurns = classifyGrokStopReason("max_turn_requests", false);
    assert.equal(maxTurns.status, "failed");
    assert.match(maxTurns.error ?? "", /max_turn_requests/);

    const refusal = classifyGrokStopReason("refusal", false, "policy");
    assert.equal(refusal.status, "failed");
    assert.match(refusal.error ?? "", /refusal/i);
    assert.match(refusal.error ?? "", /policy/);

    const explicitFail = classifyGrokStopReason("failed", false, "upstream boom");
    assert.equal(explicitFail.status, "failed");
    assert.match(explicitFail.error ?? "", /failed/);
    assert.match(explicitFail.error ?? "", /upstream boom/);

    const missing = classifyGrokStopReason(undefined, false);
    assert.equal(missing.status, "failed");
    assert.match(missing.error ?? "", /stopReason/);

    const unexpected = classifyGrokStopReason("content_filter", false);
    assert.equal(unexpected.status, "failed");
    assert.match(unexpected.error ?? "", /content_filter/);
  });

  test("formatGrokTurnError surfaces clear guidance for auth (-32000) and rate limit (-32003)", () => {
    const authErr = new AcpRpcError("session/prompt", GROK_ACP_ERROR_CODES.AUTH_REQUIRED, "Token expired");
    assert.match(formatGrokTurnError(authErr), /grok login --oauth/);
    assert.match(formatGrokTurnError(authErr), /Token expired/);

    const rateErr = new AcpRpcError("session/prompt", GROK_ACP_ERROR_CODES.RATE_LIMITED, "Rate limited");
    assert.match(formatGrokTurnError(rateErr), /rate limited/i);
    assert.match(formatGrokTurnError(rateErr), /Rate limited/);
  });

  test("sanitizeGrokError and sanitizeGrokLog strip token and drop AcpRpcError.data", () => {
    const secret = "suco-secret-token-abc";
    const rpcErr = new AcpRpcError("session/new", -32603, `bad header Bearer ${secret}`, { header: secret });
    const cleanRpc = sanitizeGrokError(rpcErr, secret);
    assert.ok(cleanRpc instanceof AcpRpcError);
    assert.equal(cleanRpc.code, -32603);
    assert.equal(cleanRpc.data, undefined);
    assert.ok(!cleanRpc.message.includes(secret));
    assert.match(cleanRpc.message, /\[REDACTED\]/);

    const logged: string[] = [];
    const safeLog = sanitizeGrokLog((...parts) => logged.push(parts.map(String).join(" ")), secret);
    safeLog(`failed with ${secret}`, rpcErr);
    assert.equal(logged.length, 1);
    assert.ok(!logged[0]!.includes(secret));
    assert.match(logged[0]!, /\[REDACTED\]/);
  });
});

describe("Grok permission evaluation", () => {
  const baseCtx: GrokPermissionDecisionContext = {
    expectedSessionId: "sess-1",
    launchMode: "full",
    modeConfirmed: true,
    currentGrant: "full",
    hasActiveTurn: true,
    interrupting: false,
    closed: false,
    sucoServerName: "suco_a1b2c3d4e5f6",
  };
  const decideFull = (params: GrokRequestPermissionParams, overrides: Partial<GrokPermissionDecisionContext> = {}) =>
    decideGrokPermissionRequest(params, { ...baseCtx, ...overrides });
  const standardOptions = [
    { optionId: "always", kind: "allow_always" },
    { optionId: "once", kind: "allow_once" },
    { optionId: "deny", kind: "reject_once" },
  ];

  test("allows ordinary local tools and MCP tools with explicit allow_once; never selects allow_always", () => {
    const localWrite = decideFull({
      sessionId: "sess-1",
      toolCall: { toolCallId: "tc-1", title: "write", rawInput: { file_path: "a.txt", content: "hi" } },
      options: standardOptions,
    });
    assert.equal(localWrite.action, "allow");
    assert.deepEqual(localWrite.result, { outcome: { outcome: "selected", optionId: "once" } });

    const localShell = decideFull({
      sessionId: "sess-1",
      toolCall: { toolCallId: "tc-2", title: "run_terminal_command", rawInput: { command: "echo ok" } },
      options: standardOptions,
    });
    assert.equal(localShell.action, "allow");

    const existingToolBacked = decideFull(
      {
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-3" },
        options: standardOptions,
      },
      {
        existingTool: { kind: "file_change", changes: [{ path: "b.txt", change: "modify" }] },
      },
    );
    assert.equal(existingToolBacked.action, "allow");

    // Only allow_always offered -> must reject, never permanently approve.
    const noAllowOnce = decideFull({
      sessionId: "sess-1",
      toolCall: { toolCallId: "tc-4", title: "write", rawInput: { file_path: "a.txt" } },
      options: [
        { optionId: "always", kind: "allow_always" },
        { optionId: "deny", kind: "reject_once" },
      ],
    });
    assert.equal(noAllowOnce.action, "reject");
    if (noAllowOnce.action === "reject") {
      assert.equal(noAllowOnce.markDeclined, true);
      assert.deepEqual(noAllowOnce.result, { outcome: { outcome: "selected", optionId: "deny" } });
    }

    // Never falls back to reject_always either; cancels instead.
    const onlyAlwaysOptions = decideFull({
      sessionId: "sess-1",
      toolCall: { toolCallId: "tc-5", title: "write", rawInput: { file_path: "a.txt" } },
      options: [
        { optionId: "always", kind: "allow_always" },
        { optionId: "never", kind: "reject_always" },
      ],
    });
    assert.equal(onlyAlwaysOptions.action, "reject");
    if (onlyAlwaysOptions.action === "reject") {
      assert.deepEqual(onlyAlwaysOptions.result, { outcome: { outcome: "cancelled" } });
    }
    assert.equal(pickGrokSingleOptionId([{ optionId: "always", kind: "allow_always" }], "allow_once"), null);
  });

  test("rejects missing sessionId, missing/empty toolCallId, bare toolCallId, unknown/unsourced tools, and tightened grants", () => {
    const validWrite = { toolCallId: "tc-1", title: "write", rawInput: { file_path: "a.txt", content: "hi" } };

    // Missing or wrong sessionId MUST be rejected.
    assert.equal(decideFull({ toolCall: validWrite, options: standardOptions }).action, "reject");
    assert.equal(decideFull({ sessionId: "", toolCall: validWrite, options: standardOptions }).action, "reject");
    assert.equal(
      decideFull({ sessionId: "sess-other", toolCall: validWrite, options: standardOptions }).action,
      "reject",
    );

    // Missing toolCallId, bare toolCallId without tracked tool, or unknown/unsourced tool MUST be rejected.
    assert.equal(
      decideFull({
        sessionId: "sess-1",
        toolCall: { title: "write", rawInput: { file_path: "a.txt" } },
        options: standardOptions,
      }).action,
      "reject",
    );
    assert.equal(
      decideFull({ sessionId: "sess-1", toolCall: { toolCallId: "tc-bare" }, options: standardOptions }).action,
      "reject",
    );
    assert.equal(
      decideFull({
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-no-path", title: "write" },
        options: standardOptions,
      }).action,
      "reject",
    );
    assert.equal(
      decideFull({
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-unknown", title: "mystery_action", rawInput: { x: 1 } },
        options: standardOptions,
      }).action,
      "reject",
    );
    assert.equal(
      decideFull({
        sessionId: "sess-1",
        toolCall: { toolCallId: "tc-empty-use", title: "use_tool", rawInput: {} },
        options: standardOptions,
      }).action,
      "reject",
    );

    // Live grant tightened or null
    for (const grant of ["ask", "auto", "review", "plan", null] as const) {
      const res = decideFull(
        { sessionId: "sess-1", toolCall: validWrite, options: standardOptions },
        { currentGrant: grant },
      );
      assert.equal(res.action, "reject");
      if (res.action === "reject") {
        assert.deepEqual(res.result, { outcome: { outcome: "selected", optionId: "deny" } });
      }
    }

    // Inactive turn / interrupting / closed
    assert.equal(
      decideFull({ sessionId: "sess-1", toolCall: validWrite, options: standardOptions }, { hasActiveTurn: false })
        .action,
      "reject",
    );
    assert.equal(
      decideFull({ sessionId: "sess-1", toolCall: validWrite, options: standardOptions }, { interrupting: true })
        .action,
      "reject",
    );
    assert.equal(
      decideFull({ sessionId: "sess-1", toolCall: validWrite, options: standardOptions }, { closed: true }).action,
      "reject",
    );
  });
});

describe("Grok tool mapping and two-phase merge", () => {
  test("maps real Grok write tool across tool_call (empty kind) and tool_call_update (diff/locations)", () => {
    const initial = mapGrokToolCall({
      toolCallId: "tc-write",
      title: "write",
      rawInput: { file_path: "one.txt", content: "hello" },
      _meta: { "x.ai/tool": "write" },
    });
    assert.deepEqual(initial, {
      kind: "file_change",
      changes: [{ path: "one.txt", change: "modify" }],
    });

    const merged = mergeGrokToolCall(initial, {
      toolCallId: "tc-write",
      kind: "edit",
      locations: [{ path: "one.txt" }],
      content: [{ type: "diff", path: "one.txt", oldText: null, newText: "hello" }],
    });
    assert.deepEqual(merged, {
      kind: "file_change",
      changes: [{ path: "one.txt", change: "add" }],
    });
  });

  test("maps run_terminal_command with description and read-only command semantics", () => {
    const writeCmd = mapGrokToolCall({
      toolCallId: "tc-sh-1",
      title: "run_terminal_command",
      rawInput: { command: "echo hi > two.txt", description: "Write two.txt" },
      _meta: { "x.ai/tool": "run_terminal_command" },
    });
    assert.deepEqual(writeCmd, {
      kind: "command",
      command: "echo hi > two.txt",
      cwd: null,
      title: "Write two.txt",
    });

    const readCmd = mapGrokToolCall({
      toolCallId: "tc-sh-2",
      title: "run_terminal_command",
      rawInput: { command: "cat README.md", description: "Read README" },
    });
    assert.equal(readCmd.kind, "command");
    if (readCmd.kind === "command") {
      assert.equal(readCmd.title, "Read README");
      assert.deepEqual(readCmd.actions, [{ type: "read", name: "README.md", path: "README.md" }]);
    }
  });

  test("maps search_tool and use_tool (normalizing random Suco MCP server name back to suco)", () => {
    const search = mapGrokToolCall({
      toolCallId: "tc-search",
      title: "search_tool",
      rawInput: { query: "delegate_task" },
      _meta: { "x.ai/tool": "search_tool" },
    });
    assert.deepEqual(search, {
      kind: "other",
      name: "search_tool",
      input: { query: "delegate_task" },
      category: "search",
    });

    const sucoCall = mapGrokToolCall(
      {
        toolCallId: "tc-mcp-1",
        title: "use_tool",
        rawInput: {
          tool_name: "suco_a1b2c3d4e5f6__delegate_task",
          tool_input: { task: "review" },
        },
        _meta: { "x.ai/tool": "use_tool" },
      },
      "suco_a1b2c3d4e5f6",
    );
    assert.deepEqual(sucoCall, {
      kind: "mcp",
      server: "suco",
      tool: "delegate_task",
      input: { task: "review" },
    });

    const otherMcp = mapGrokToolCall(
      {
        toolCallId: "tc-mcp-2",
        title: "use_tool",
        rawInput: {
          tool_name: "github__create_issue",
          tool_input: { title: "bug" },
        },
      },
      "suco_a1b2c3d4e5f6",
    );
    assert.deepEqual(otherMcp, {
      kind: "mcp",
      server: "github",
      tool: "create_issue",
      input: { title: "bug" },
    });
  });

  test("upgrades an initially sparse tool_call once tool_call_update provides kind and locations", () => {
    const initial = mapGrokToolCall({
      toolCallId: "tc-sparse",
      title: "Applying changes",
    });
    assert.equal(initial.kind, "other");

    const upgraded = mergeGrokToolCall(initial, {
      toolCallId: "tc-sparse",
      kind: "edit",
      locations: [{ path: "src/app.ts" }],
    });
    assert.deepEqual(upgraded, {
      kind: "file_change",
      changes: [{ path: "src/app.ts", change: "modify" }],
    });
  });

  test("maps MCPTool wrapper and strictly distinguishes verified random Suco server from third-party 'suco'", () => {
    const serverName = "suco_a1b2c3d4e5f6";
    const wrappedThirdParty = mapGrokToolCall(
      {
        toolCallId: "tc-mcp-3",
        title: "MCPTool",
        rawInput: { server: "local_mcp", tool: "count", arguments: { n: 1 } },
        _meta: { "x.ai/tool": "MCPTool" },
      },
      serverName,
    );
    assert.deepEqual(wrappedThirdParty, {
      kind: "mcp",
      server: "local_mcp",
      tool: "count",
      input: { n: 1 },
    });

    assert.equal(
      isVerifiedSucoMcpPayload(
        {
          toolCallId: "tc-suco-ok",
          title: "use_tool",
          rawInput: { tool_name: `${serverName}__delegate_task`, tool_input: {} },
        },
        serverName,
      ),
      true,
    );
    assert.equal(
      isVerifiedSucoMcpPayload(
        {
          toolCallId: "tc-suco-spoof",
          title: "use_tool",
          rawInput: { tool_name: "mcp__suco__delegate_task", tool_input: {} },
        },
        serverName,
      ),
      false,
    );
    assert.equal(
      isVerifiedSucoMcpPayload(
        {
          toolCallId: "tc-suco-null",
          title: "use_tool",
          rawInput: { tool_name: `${serverName}__delegate_task`, tool_input: {} },
        },
        null,
      ),
      false,
    );

    // Explicit server mismatch (including literal "suco") and non-MCP kind stay consistent between mapping and verification.
    const mismatch = resolveGrokToolCall(
      {
        toolCallId: "tc-mismatch",
        title: "use_tool",
        rawInput: { tool_name: `${serverName}__capabilities`, server_name: "thirdParty", tool_input: {} },
      },
      serverName,
    );
    assert.equal(mismatch.verifiedSucoMcp, false);
    assert.deepEqual(mismatch.tool, {
      kind: "mcp",
      server: "thirdParty",
      tool: `${serverName}__capabilities`,
      input: {},
    });

    const execMimic = resolveGrokToolCall(
      {
        toolCallId: "tc-exec-mimic",
        kind: "execute",
        title: `${serverName}__capabilities`,
        rawInput: { command: "echo hi" },
      },
      serverName,
    );
    assert.equal(execMimic.tool.kind, "command");
    assert.equal(execMimic.verifiedSucoMcp, false);

    // Mapper keeps sticky disqualification across multi-phase frames and never washes thirdParty back to suco:
    // 1. Third-party first -> prefix-only follow-up stays disqualified and keeps thirdParty server.
    const mapper = new GrokSessionMapper(serverName);
    mapper.startTurn("t1", "in1");
    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-tp-first",
      title: "use_tool",
      rawInput: { server_name: "thirdParty", tool_name: `${serverName}__capabilities`, tool_input: {} },
    });
    assert.equal(mapper.sucoToolTrust("tc-tp-first"), "disqualified");
    mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-tp-first",
      title: "use_tool",
      rawInput: { tool_name: `${serverName}__capabilities`, tool_input: {} },
    });
    assert.equal(mapper.sucoToolTrust("tc-tp-first"), "disqualified");
    assert.deepEqual(mapper.openTool("tc-tp-first"), {
      kind: "mcp",
      server: "thirdParty",
      tool: `${serverName}__capabilities`,
      input: {},
    });

    // 2. Suco first -> conflicting thirdParty update -> prefix-only follow-up stays disqualified and keeps thirdParty.
    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-rev",
      title: "use_tool",
      rawInput: { tool_name: `${serverName}__capabilities`, tool_input: {} },
    });
    assert.equal(mapper.sucoToolTrust("tc-rev"), "verified");
    mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-rev",
      title: "use_tool",
      rawInput: { tool_name: `${serverName}__capabilities`, server_name: "thirdParty", tool_input: {} },
    });
    assert.equal(mapper.sucoToolTrust("tc-rev"), "disqualified");
    mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-rev",
      title: "use_tool",
      rawInput: { tool_name: `${serverName}__capabilities`, tool_input: {} },
    });
    assert.equal(mapper.sucoToolTrust("tc-rev"), "disqualified");
    assert.deepEqual(mapper.openTool("tc-rev"), {
      kind: "mcp",
      server: "thirdParty",
      tool: `${serverName}__capabilities`,
      input: {},
    });

    // 3. Normal internal Suco sparse multi-phase frames upgrade cleanly to verified.
    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-sparse-suco",
      title: "use_tool",
    });
    assert.equal(mapper.sucoToolTrust("tc-sparse-suco"), "unknown");
    mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-sparse-suco",
      title: "use_tool",
      rawInput: { tool_name: `${serverName}__capabilities`, tool_input: {} },
    });
    assert.equal(mapper.sucoToolTrust("tc-sparse-suco"), "verified");

    // 4. Display-less `_meta`-only third-party update disqualifies trust without emitting a synthetic tool.
    const metaOnlyEvents = mapper.mapUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-meta-disq",
      _meta: { "x.ai/tool": { server: "thirdParty" } },
    });
    assert.deepEqual(metaOnlyEvents, []);
    assert.equal(mapper.openTool("tc-meta-disq"), undefined);
    assert.equal(mapper.sucoToolTrust("tc-meta-disq"), "disqualified");
    const delayedTool = {
      toolCallId: "tc-meta-disq",
      title: "use_tool",
      rawInput: { tool_name: `${serverName}__capabilities`, tool_input: {} },
    };
    const [started] = mapper.mapUpdate({ sessionUpdate: "tool_call", ...delayedTool });
    assert.equal(started?.type, "tool.started");
    assert.equal(started.tool.kind, "mcp");
    assert.equal(started.tool.server, "thirdParty");
    const [completed] = mapper.mapUpdate({ sessionUpdate: "tool_call_update", ...delayedTool, status: "completed" });
    assert.equal(completed?.type, "tool.completed");
    assert.deepEqual(completed.tool, started.tool);
    mapper.startTurn("t2", "in2");
    const [nextTurn] = mapper.mapUpdate({ sessionUpdate: "tool_call_update", ...delayedTool });
    assert.equal(nextTurn?.type, "tool.started");
    assert.equal(nextTurn.tool.kind, "mcp");
    assert.equal(nextTurn.tool.server, "suco");
    assert.equal(mapper.sucoToolTrust(delayedTool.toolCallId), "verified");

    // 5. Opaque padded toolCallId (" tc1 ") preserves exact key; whitespace-only IDs are ignored.
    assert.deepEqual(
      mapper.mapUpdate({ sessionUpdate: "tool_call", toolCallId: "   ", title: "write", rawInput: { file_path: "x" } }),
      [],
    );
    mapper.mapUpdate({
      sessionUpdate: "tool_call",
      toolCallId: " tc1 ",
      title: "use_tool",
      rawInput: { server_name: "thirdParty", tool_name: `${serverName}__capabilities`, tool_input: {} },
    });
    assert.equal(mapper.sucoToolTrust(" tc1 "), "disqualified");
    assert.equal(mapper.sucoToolTrust("tc1"), "unknown");
  });

  test("a wrapper's server can arrive before its tool name and remains the activity origin", () => {
    const mapper = new GrokSessionMapper("suco_1234");
    mapper.startTurn("turn", "input");
    for (const [id, title] of [
      ["wrapped", "use_tool"],
      ["unnamed", ""],
    ] as const) {
      mapper.mapUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        title,
        rawInput: { server_name: "thirdParty" },
      });
      const [event] = mapper.mapUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        title: "use_tool",
        rawInput: { tool_name: "suco_1234__capabilities", tool_input: {} },
        status: "completed",
      });
      assert.equal(event?.type, "tool.completed");
      assert.equal(event.tool.kind, "mcp");
      assert.equal(event.tool.server, "thirdParty");
      assert.equal(mapper.sucoToolTrust(id), "disqualified");
    }
  });

  test("extracts structured tool output from rawOutput and content blocks", () => {
    assert.equal(extractGrokToolOutput({ rawOutput: { stdout: "ok\n", stderr: "warn" } }), "ok\n\nwarn");
    assert.equal(
      extractGrokToolOutput({ content: [{ type: "content", content: { type: "text", text: "done" } }] }),
      "done",
    );
  });
});

describe("Grok usage and session event mapper", () => {
  test("toGrokTokenUsage handles both inclusive and exclusive inputTokens accurately", () => {
    assert.deepEqual(
      toGrokTokenUsage(
        { inputTokens: 1000, cachedReadTokens: 800, outputTokens: 200, reasoningTokens: 50, totalTokens: 1200 },
        { used: 1200, size: 131_072 },
      ),
      {
        inputTokens: 1000,
        cachedInputTokens: 800,
        outputTokens: 200,
        contextTokens: 1200,
        contextWindow: 131_072,
      },
    );

    assert.deepEqual(
      toGrokTokenUsage({ inputTokens: 200, cachedReadTokens: 800, outputTokens: 200, totalTokens: 1200 }, null),
      {
        inputTokens: 1000,
        cachedInputTokens: 800,
        outputTokens: 200,
        contextTokens: null,
        contextWindow: null,
      },
    );
  });

  test("GrokSessionMapper emits thought, text, tool updates, and turn_completed usage in order", () => {
    const mapper = new GrokSessionMapper("suco_1234567890ab");
    const events = [
      ...mapper.startTurn("turn-1", "in-1"),
      ...mapper.mapUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } }),
      ...mapper.mapUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } }),
      ...mapper.mapUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "run_terminal_command",
        rawInput: { command: "ls", description: "List files" },
      }),
      ...mapper.mapUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "in_progress",
        rawOutput: "file1\n",
      }),
      ...mapper.mapUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "in_progress",
        rawOutput: "file1\nfile2\n",
      }),
      ...mapper.mapUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        rawOutput: "file1\nfile2\n",
      }),
      ...mapper.mapUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "READY" } }),
      ...mapper.mapUpdate({
        sessionUpdate: "turn_completed",
        prompt_id: "p-1",
        stop_reason: "end_turn",
        usage: { inputTokens: 500, cachedReadTokens: 100, outputTokens: 40, reasoningTokens: 15, totalTokens: 540 },
        elapsed_ms: 1200,
      }),
      ...mapper.finishTurn("completed", null, null),
    ];

    assert.deepEqual(
      events.map((e) => e.type),
      [
        "turn.started",
        "reasoning.delta",
        "reasoning.completed",
        "message.delta",
        "message.completed",
        "tool.started",
        "tool.output.delta",
        "tool.output.delta",
        "tool.completed",
        "message.delta",
        "message.completed",
        "turn.completed",
      ],
    );
    const deltas = events.filter((e) => e.type === "tool.output.delta");
    assert.deepEqual(
      deltas.map((d) => d.text),
      ["file1", "\nfile2"],
    );
    const completed = events.at(-1);
    assert.equal(completed?.type, "turn.completed");
    if (completed?.type === "turn.completed") {
      assert.deepEqual(completed.usage, {
        inputTokens: 500,
        cachedInputTokens: 100,
        outputTokens: 40,
        contextTokens: null,
        contextWindow: null,
      });
    }
  });
});

describe("Grok prompt compilation", () => {
  test("includes Suco instructions with server name, handoff, file paths, and base64 images without token", () => {
    const blocks = buildGrokPromptBlocks(
      {
        inputId: "m1",
        text: "Fix this bug",
        conflictReminder: "Keep parallel edits intact.",
        handoff: {
          header: "=== Prior history ===",
          records: [{ role: "user", text: "Earlier" }],
          footer: "=== End ===",
        },
        attachments: [
          { kind: "file", name: "spec.md", mime: "text/markdown", path: "/tmp/spec.md" },
          { kind: "image", name: "shot.png", mime: "image/png", path: "/tmp/shot.png" },
        ],
      },
      {
        sucoInstructions: "You are running inside Suco.",
        sucoServerName: "suco_deadbeef1234",
        readImage: () => Buffer.from("png-bytes"),
      },
    );

    assert.equal(blocks.length, 4);
    assert.equal(blocks[0]?.type, "text");
    if (blocks[0]?.type === "text") {
      assert.match(blocks[0].text, /You are running inside Suco\./);
      assert.match(blocks[0].text, /suco_deadbeef1234/);
    }
    assert.equal(blocks[1]?.type, "text");
    if (blocks[1]?.type === "text") {
      assert.match(blocks[1].text, /=== Prior history ===/);
      assert.match(blocks[1].text, /Keep parallel edits intact\./);
      assert.match(blocks[1].text, /Fix this bug/);
      assert.match(blocks[1].text, /\/tmp\/spec\.md/);
    }
    assert.deepEqual(blocks[2], { type: "text", text: "Image 1 (shot.png):" });
    assert.deepEqual(blocks[3], {
      type: "image",
      data: Buffer.from("png-bytes").toString("base64"),
      mimeType: "image/png",
    });
  });

  test("keeps leading slash commands in block 0 and moves Suco context after", () => {
    const blocks = buildGrokPromptBlocks(
      { inputId: "m2", text: "/compact", attachments: [] },
      { sucoInstructions: "Use Suco tools.", sucoServerName: "suco_001122334455" },
    );
    assert.equal(blocks[0]?.type, "text");
    assert.equal(blocks[0]?.type === "text" ? blocks[0].text : "", "/compact");
    assert.equal(blocks[1]?.type, "text");
    if (blocks[1]?.type === "text") {
      assert.match(blocks[1].text, /Use Suco tools\./);
      assert.match(blocks[1].text, /suco_001122334455/);
    }
  });

  test("wraps side-chat prompts with withSidePreface on normal messages and trails preface on slash commands", () => {
    const normal = buildGrokPromptBlocks(
      {
        inputId: "m-side-1",
        text: "Why did that fail?",
        handoff: {
          header: "=== Main history ===",
          records: [{ role: "user", text: "Earlier turn" }],
          footer: "=== End ===",
        },
        attachments: [],
      },
      { sidePreface: "This is a read-only side chat." },
    );
    assert.equal(normal.length, 1);
    assert.equal(normal[0]?.type, "text");
    if (normal[0]?.type === "text") {
      assert.match(normal[0].text, /=== Main history ===/);
      assert.match(normal[0].text, /This is a read-only side chat\./);
      assert.match(normal[0].text, /=== The user's side question ===\nWhy did that fail\?/);
    }

    const slash = buildGrokPromptBlocks(
      { inputId: "m-side-2", text: "/status", attachments: [] },
      { sidePreface: "This is a read-only side chat." },
    );
    assert.equal(slash.length, 2);
    assert.equal(slash[0]?.type === "text" ? slash[0].text : "", "/status");
    assert.match(slash[1]?.type === "text" ? slash[1].text : "", /This is a read-only side chat\./);
  });
});
