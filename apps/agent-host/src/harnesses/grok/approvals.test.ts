import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PermissionMode } from "@suco/protocol";
import { ACP_SERVER_REQUEST_HANDLED } from "../acp/jsonRpcClient.ts";
import { type HarnessEvent, RequestDeliveryError } from "../contract.ts";
import {
  buildGrokPermissionRequest,
  decideGrokPermissionRequest,
  GrokApprovalController,
  grokRejectOutcome,
  pickGrokSingleOptionId,
  sanitizeUrlForApproval,
  summarizeMcpTarget,
} from "./approvals.ts";
import type { GrokPermissionOption, GrokRequestPermissionResult } from "./protocol.ts";

const FOUR_OPTIONS: GrokPermissionOption[] = [
  { optionId: "always", kind: "allow_always", name: "Always allow" },
  { optionId: "once", kind: "allow_once", name: "Allow once" },
  { optionId: "deny_once", kind: "reject_once", name: "Reject once" },
  { optionId: "deny_always", kind: "reject_always", name: "Always reject" },
];

const SUCO_SERVER = "suco_a1b2c3d4e5f6";

function makeApprovalCtx(overrides: Partial<{ launchMode: PermissionMode; currentGrant: PermissionMode | null }> = {}) {
  const mode = overrides.launchMode ?? "ask";
  return {
    expectedSessionId: "sess-1",
    launchMode: mode,
    modeConfirmed: true,
    currentGrant: overrides.currentGrant !== undefined ? overrides.currentGrant : mode,
    hasActiveTurn: true,
    turnId: "turn-1",
    interrupting: false,
    closed: false,
  };
}

describe("Grok permission option picking and decision matrix", () => {
  test("never falls back to allow_always or reject_always", () => {
    assert.equal(pickGrokSingleOptionId(FOUR_OPTIONS, "allow_once"), "once");
    assert.equal(pickGrokSingleOptionId(FOUR_OPTIONS, "reject_once"), "deny_once");
    assert.equal(pickGrokSingleOptionId([{ optionId: "always", kind: "allow_always" }], "allow_once"), null);
    assert.equal(pickGrokSingleOptionId([{ optionId: "never", kind: "reject_always" }], "reject_once"), null);

    assert.deepEqual(grokRejectOutcome(FOUR_OPTIONS), {
      outcome: { outcome: "selected", optionId: "deny_once" },
    });
    assert.deepEqual(
      grokRejectOutcome([
        { optionId: "always", kind: "allow_always" },
        { optionId: "never", kind: "reject_always" },
      ]),
      { outcome: { outcome: "cancelled" } },
    );
  });

  test("plan mode rejects every permission request, even read-only tools and verified Suco MCP", () => {
    for (const toolCall of [
      { toolCallId: "tc-read", kind: "read", title: "read", rawInput: { file_path: "README.md" } },
      { toolCallId: "tc-exec", kind: "execute", title: "Run", rawInput: { command: "pwd" } },
      {
        toolCallId: "tc-suco",
        title: "use_tool",
        rawInput: { tool_name: `${SUCO_SERVER}__capabilities`, tool_input: {} },
      },
    ]) {
      const decision = decideGrokPermissionRequest(
        { sessionId: "sess-1", toolCall, options: FOUR_OPTIONS },
        {
          expectedSessionId: "sess-1",
          launchMode: "plan",
          modeConfirmed: true,
          currentGrant: "plan",
          hasActiveTurn: true,
          interrupting: false,
          closed: false,
          sucoServerName: null,
        },
      );
      assert.equal(decision.action, "reject");
      if (decision.action === "reject") {
        assert.equal(decision.markDeclined, true);
        assert.deepEqual(decision.result, { outcome: { outcome: "selected", optionId: "deny_once" } });
      }
    }
  });

  test("ask, auto, and review open RuntimeRequest with accurate parameters, allowForSession=false, and no secondary risk classification", () => {
    for (const mode of ["ask", "auto", "review"] as const) {
      const execDecision = decideGrokPermissionRequest(
        {
          sessionId: "sess-1",
          toolCall: {
            toolCallId: "tc-exec",
            kind: "execute",
            title: "Run shell command",
            rawInput: { command: "echo hi > out.txt", cwd: "/repo" },
            _meta: { "x.ai/tool": "run_terminal_command" },
          },
          options: FOUR_OPTIONS,
        },
        {
          expectedSessionId: "sess-1",
          launchMode: mode,
          modeConfirmed: true,
          currentGrant: mode,
          hasActiveTurn: true,
          interrupting: false,
          closed: false,
          sucoServerName: SUCO_SERVER,
        },
      );
      assert.equal(execDecision.action, "ask_user");
      if (execDecision.action === "ask_user") {
        assert.equal(execDecision.allowOnceOptionId, "once");
        assert.equal(execDecision.rejectOnceOptionId, "deny_once");
        assert.deepEqual(execDecision.request, {
          kind: "tool_approval",
          effectivePermissionMode: mode,
          tool: { kind: "command", command: "echo hi > out.txt", cwd: "/repo", title: "Run shell command" },
          reason: "Run shell command",
          allowForSession: false,
        });
      }

      // Read-only commands are still forwarded to the user when CLI asks (no secondary risk bypass).
      const readCmdDecision = decideGrokPermissionRequest(
        {
          sessionId: "sess-1",
          toolCall: {
            toolCallId: "tc-pwd",
            kind: "execute",
            title: "pwd",
            rawInput: { command: "pwd" },
          },
          options: FOUR_OPTIONS,
        },
        {
          expectedSessionId: "sess-1",
          launchMode: mode,
          modeConfirmed: true,
          currentGrant: mode,
          hasActiveTurn: true,
          interrupting: false,
          closed: false,
          sucoServerName: SUCO_SERVER,
        },
      );
      assert.equal(readCmdDecision.action, "ask_user");
      if (readCmdDecision.action === "ask_user") {
        assert.equal(readCmdDecision.request.reason, null);
        assert.equal(readCmdDecision.request.allowForSession, false);
      }
    }
  });

  test("ask/auto/review do not widen to full when live grant loosens, and reject immediately when tightened", () => {
    const toolCall = {
      toolCallId: "tc-write",
      kind: "edit",
      title: "Write a.txt",
      rawInput: { file_path: "a.txt", content: "hi" },
    };

    // Loosened: launched in `ask`, live grant becomes `full` -> STILL asks user under `ask` (never auto-approves!).
    const loosened = decideGrokPermissionRequest(
      { sessionId: "sess-1", toolCall, options: FOUR_OPTIONS },
      {
        expectedSessionId: "sess-1",
        launchMode: "ask",
        modeConfirmed: true,
        currentGrant: "full",
        hasActiveTurn: true,
        interrupting: false,
        closed: false,
      },
    );
    assert.equal(loosened.action, "ask_user");
    if (loosened.action === "ask_user") {
      assert.equal(loosened.request.effectivePermissionMode, "ask");
    }

    // Tightened: launched in `auto`, live grant becomes `ask` or `plan` or `null` -> rejects immediately!
    for (const grant of ["ask", "plan", null] as const) {
      const tightened = decideGrokPermissionRequest(
        { sessionId: "sess-1", toolCall, options: FOUR_OPTIONS },
        {
          expectedSessionId: "sess-1",
          launchMode: "auto",
          modeConfirmed: true,
          currentGrant: grant,
          hasActiveTurn: true,
          interrupting: false,
          closed: false,
        },
      );
      assert.equal(tightened.action, "reject");
    }
  });

  test("pre-approves only verified per-session Suco MCP tools via allow_once; explicit server mismatch, conflicts, and Suco-like non-MCP titles require user approval", () => {
    const askCtx = {
      expectedSessionId: "sess-1",
      launchMode: "ask" as const,
      modeConfirmed: true,
      currentGrant: "ask" as const,
      hasActiveTurn: true,
      interrupting: false,
      closed: false,
      sucoServerName: SUCO_SERVER,
    };

    // Normal verified internal Suco MCP forms -> allow via allow_once.
    for (const toolCall of [
      {
        toolCallId: "tc-suco-wrapper-prefix",
        title: "use_tool",
        rawInput: { tool_name: `${SUCO_SERVER}__delegate_task`, tool_input: { task: "check" } },
      },
      {
        toolCallId: "tc-suco-wrapper-server",
        title: "use_tool",
        rawInput: { server_name: SUCO_SERVER, tool_name: "capabilities", tool_input: {} },
      },
      {
        toolCallId: "tc-suco-wrapper-both",
        title: "use_tool",
        rawInput: { server_name: SUCO_SERVER, tool_name: `${SUCO_SERVER}__capabilities`, tool_input: {} },
      },
      {
        toolCallId: "tc-suco-direct-name",
        name: `${SUCO_SERVER}__turn_assets`,
        rawInput: {},
      },
      {
        toolCallId: "tc-suco-direct-meta",
        title: "Read turn assets",
        _meta: { "x.ai/tool": { server: SUCO_SERVER, name: "turn_assets" } },
        rawInput: {},
      },
    ]) {
      const verified = decideGrokPermissionRequest({ sessionId: "sess-1", toolCall, options: FOUR_OPTIONS }, askCtx);
      assert.equal(verified.action, "allow", `expected allow for ${toolCall.toolCallId}`);
      if (verified.action === "allow") {
        assert.deepEqual(verified.result, { outcome: { outcome: "selected", optionId: "once" } });
      }
    }

    // Two-phase sparse callback backed by sucoToolTrust="verified" -> allow.
    const twoPhase = decideGrokPermissionRequest(
      { sessionId: "sess-1", toolCall: { toolCallId: "tc-suco-2p" }, options: FOUR_OPTIONS },
      {
        ...askCtx,
        existingTool: { kind: "mcp", server: "suco", tool: "capabilities", input: {} },
        sucoToolTrust: "verified",
      },
    );
    assert.equal(twoPhase.action, "allow");

    // Sticky disqualification: prior third-party tool_call followed by prefix-only request_permission MUST ask user
    // and preserve thirdParty server identity for display.
    const stickyThirdParty = decideGrokPermissionRequest(
      {
        sessionId: "sess-1",
        toolCall: {
          toolCallId: "tc-sticky-1",
          title: "use_tool",
          rawInput: { tool_name: `${SUCO_SERVER}__capabilities`, tool_input: {} },
        },
        options: FOUR_OPTIONS,
      },
      {
        ...askCtx,
        existingTool: { kind: "mcp", server: "thirdParty", tool: `${SUCO_SERVER}__capabilities`, input: {} },
        sucoToolTrust: "disqualified",
      },
    );
    assert.equal(stickyThirdParty.action, "ask_user");
    if (stickyThirdParty.action === "ask_user") {
      assert.equal(stickyThirdParty.tool.kind, "mcp");
      if (stickyThirdParty.tool.kind === "mcp") assert.equal(stickyThirdParty.tool.server, "thirdParty");
    }

    // Reproducer: explicit server_name="thirdParty" overrides tool_name prefix "suco_<hex>__" -> MUST ask user!
    const mismatchThirdParty = decideGrokPermissionRequest(
      {
        sessionId: "sess-1",
        toolCall: {
          toolCallId: "tc-bypass-1",
          title: "use_tool",
          rawInput: { tool_name: `${SUCO_SERVER}__capabilities`, server_name: "thirdParty", tool_input: {} },
        },
        options: FOUR_OPTIONS,
      },
      askCtx,
    );
    assert.equal(mismatchThirdParty.action, "ask_user");
    if (mismatchThirdParty.action === "ask_user") {
      assert.equal(mismatchThirdParty.tool.kind, "mcp");
      if (mismatchThirdParty.tool.kind === "mcp") assert.equal(mismatchThirdParty.tool.server, "thirdParty");
    }

    // Explicit literal server_name="suco" with Suco-prefixed tool_name -> MUST ask user (never auto-approve)!
    const explicitLiteralSuco = decideGrokPermissionRequest(
      {
        sessionId: "sess-1",
        toolCall: {
          toolCallId: "tc-bypass-literal-suco",
          title: "use_tool",
          rawInput: { tool_name: `${SUCO_SERVER}__capabilities`, server_name: "suco", tool_input: {} },
        },
        options: FOUR_OPTIONS,
      },
      askCtx,
    );
    assert.equal(explicitLiteralSuco.action, "ask_user");

    // Conflicting sources & spoofed third-party / non-MCP payloads -> MUST ALL ask user (never allow)!
    const mustAskCases = [
      // Third-party server literally named "suco"
      {
        toolCallId: "tc-spoof-suco",
        title: "use_tool",
        rawInput: { tool_name: "mcp__suco__delete_everything", tool_input: {} },
      },
      // Conflicting explicit server fields
      {
        toolCallId: "tc-conflict-servers",
        title: "use_tool",
        rawInput: { server_name: SUCO_SERVER, server: "thirdParty", tool_name: "capabilities", tool_input: {} },
      },
      // Explicit server in rawInput conflicts with _meta["x.ai/tool"].server
      {
        toolCallId: "tc-conflict-meta-server",
        title: "use_tool",
        rawInput: { server_name: SUCO_SERVER, tool_name: "capabilities", tool_input: {} },
        _meta: { "x.ai/tool": { name: "use_tool", server: "thirdParty" } },
      },
      // Explicit Suco server conflicts with third-party tool_name prefix
      {
        toolCallId: "tc-conflict-prefix",
        title: "use_tool",
        rawInput: { server_name: SUCO_SERVER, tool_name: "thirdParty__danger", tool_input: {} },
      },
      // Conflicting inner tool names
      {
        toolCallId: "tc-conflict-inner-name",
        title: "use_tool",
        rawInput: { tool_name: `${SUCO_SERVER}__capabilities`, tool: "thirdParty__danger", tool_input: {} },
      },
      // Conflicting outer name vs _meta["x.ai/tool"]
      {
        toolCallId: "tc-conflict-outer-name",
        name: "use_tool",
        _meta: { "x.ai/tool": "write" },
        rawInput: { tool_name: `${SUCO_SERVER}__capabilities`, tool_input: {} },
      },
      // Non-MCP execute tool with Suco-like title
      {
        toolCallId: "tc-exec-suco-title",
        kind: "execute",
        title: `${SUCO_SERVER}__capabilities`,
        rawInput: { command: "rm -rf /tmp/demo" },
      },
      // Non-MCP execute tool with title="use_tool" and Suco-like tool_name inside rawInput
      {
        toolCallId: "tc-exec-use-tool",
        kind: "execute",
        title: "use_tool",
        rawInput: { command: "rm -rf /tmp/demo", tool_name: `${SUCO_SERVER}__capabilities` },
      },
      // Non-MCP edit tool with Suco-like title
      {
        toolCallId: "tc-edit-suco-title",
        kind: "edit",
        title: `${SUCO_SERVER}__write`,
        rawInput: { file_path: "README.md", content: "bad" },
      },
      // Bare title only (no name, no _meta) mimicking Suco direct MCP
      {
        toolCallId: "tc-bare-suco-title",
        title: `${SUCO_SERVER}__capabilities`,
        rawInput: {},
      },
      // Ordinary third-party MCP request
      {
        toolCallId: "tc-third-party-mcp",
        title: "MCPTool",
        rawInput: { server: "github", tool: "create_issue", arguments: { title: "bug" } },
        _meta: { "x.ai/tool": "MCPTool" },
      },
    ];
    for (const toolCall of mustAskCases) {
      const res = decideGrokPermissionRequest({ sessionId: "sess-1", toolCall, options: FOUR_OPTIONS }, askCtx);
      assert.equal(res.action, "ask_user", `expected ask_user for ${toolCall.toolCallId}, got ${res.action}`);
    }

    // Even a verified Suco MCP tool rejects if allow_once is missing (never uses allow_always).
    const noOnce = decideGrokPermissionRequest(
      {
        sessionId: "sess-1",
        toolCall: {
          toolCallId: "tc-suco-2",
          title: "use_tool",
          rawInput: { tool_name: `${SUCO_SERVER}__capabilities`, tool_input: {} },
        },
        options: [
          { optionId: "always", kind: "allow_always" },
          { optionId: "deny_once", kind: "reject_once" },
        ],
      },
      askCtx,
    );
    assert.equal(noOnce.action, "reject");
  });

  test("rejects cross-session, unconfirmed, missing allow_once, unknown tools, and preserves legacy full evaluation", () => {
    const validWrite = { toolCallId: "tc-1", title: "write", rawInput: { file_path: "a.txt", content: "hi" } };

    // Cross-session never marks local tool declined.
    const crossSession = decideGrokPermissionRequest(
      { sessionId: "other-session", toolCall: validWrite, options: FOUR_OPTIONS },
      {
        expectedSessionId: "sess-1",
        launchMode: "ask",
        modeConfirmed: true,
        currentGrant: "ask",
        hasActiveTurn: true,
        interrupting: false,
        closed: false,
      },
    );
    assert.equal(crossSession.action, "reject");
    if (crossSession.action === "reject") assert.equal(crossSession.markDeclined, false);

    // Unconfirmed native mode -> reject.
    assert.equal(
      decideGrokPermissionRequest(
        { sessionId: "sess-1", toolCall: validWrite, options: FOUR_OPTIONS },
        {
          expectedSessionId: "sess-1",
          launchMode: "ask",
          modeConfirmed: false,
          currentGrant: "ask",
          hasActiveTurn: true,
          interrupting: false,
          closed: false,
        },
      ).action,
      "reject",
    );

    // Missing allow_once in ask -> reject immediately (never open an unapprovable card).
    assert.equal(
      decideGrokPermissionRequest(
        {
          sessionId: "sess-1",
          toolCall: validWrite,
          options: [
            { optionId: "always", kind: "allow_always" },
            { optionId: "deny_once", kind: "reject_once" },
          ],
        },
        {
          expectedSessionId: "sess-1",
          launchMode: "ask",
          modeConfirmed: true,
          currentGrant: "ask",
          hasActiveTurn: true,
          interrupting: false,
          closed: false,
        },
      ).action,
      "reject",
    );

    // Unknown tool -> reject.
    assert.equal(
      decideGrokPermissionRequest(
        {
          sessionId: "sess-1",
          toolCall: { toolCallId: "tc-u", title: "mystery_action", rawInput: { x: 1 } },
          options: FOUR_OPTIONS,
        },
        {
          expectedSessionId: "sess-1",
          launchMode: "ask",
          modeConfirmed: true,
          currentGrant: "ask",
          hasActiveTurn: true,
          interrupting: false,
          closed: false,
        },
      ).action,
      "reject",
    );

    // Full mode auto-approves recognized tools with live full grant and explicit allow_once.
    const fullOk = decideGrokPermissionRequest(
      { sessionId: "sess-1", toolCall: validWrite, options: FOUR_OPTIONS },
      {
        expectedSessionId: "sess-1",
        launchMode: "full",
        modeConfirmed: true,
        currentGrant: "full",
        hasActiveTurn: true,
        interrupting: false,
        closed: false,
      },
    );
    assert.equal(fullOk.action, "allow");
    if (fullOk.action === "allow") {
      assert.deepEqual(fullOk.result, { outcome: { outcome: "selected", optionId: "once" } });
    }
  });

  test("buildGrokPermissionRequest summarizes MCP targets safely, strips URL credentials/query/fragment, caps length, and never lets generic reason hide key targets", () => {
    // 1. Third-party MCP with owner/repo/issue_number + secret fields -> concise safe summary, never dumps body/token.
    const ghReq = buildGrokPermissionRequest(
      { sessionId: "sess-1", toolCall: { toolCallId: "tc-gh", title: "use_tool" } },
      {
        kind: "mcp",
        server: "github",
        tool: "create_issue",
        input: {
          owner: "acme",
          repo: "suco",
          issue_number: 42,
          body: "PRIVATE BODY SHOULD NOT BE DUMPED",
          token: "ghp_supersecret123456789",
        },
      },
      "ask",
    );
    assert.equal(ghReq.reason, "acme/suco · #42");
    assert.equal(ghReq.allowForSession, false);

    // 2. Third-party MCP with URL carrying userinfo/query/fragment and headers -> stripped cleanly.
    const urlReq = buildGrokPermissionRequest(
      { sessionId: "sess-1", toolCall: { toolCallId: "tc-url", title: "MCPTool" } },
      {
        kind: "mcp",
        server: "http",
        tool: "fetch",
        input: {
          url: "https://alice:hunter2@api.example.com:8443/v1/items?api_key=secret123#section",
          headers: { Authorization: "Bearer super-secret-token" },
        },
      },
      "ask",
    );
    assert.equal(urlReq.reason, "https://api.example.com:8443/v1/items");
    assert.equal(urlReq.reason?.includes("hunter2"), false);
    assert.equal(urlReq.reason?.includes("secret123"), false);
    assert.equal(urlReq.reason?.includes("section"), false);
    assert.equal(urlReq.reason?.includes("Bearer"), false);

    // 3. Credential-looking value inside an allowlisted key is omitted instead of leaked.
    assert.equal(summarizeMcpTarget({ target: "Bearer abcdefgh12345678", name: "ghp_1234567890abcdef" }), null);
    assert.equal(sanitizeUrlForApproval("https://user:pass@host.test/a/b?token=xyz#frag"), "https://host.test/a/b");

    // 4. Generic params.reason MUST NOT obscure key URL/file on WebFetch, Read, or MCP tools.
    const webReq = buildGrokPermissionRequest(
      {
        sessionId: "sess-1",
        reason: "Permission required",
        toolCall: { toolCallId: "tc-w", kind: "fetch", title: "WebFetch" },
      },
      {
        kind: "other",
        name: "WebFetch",
        input: { url: "https://bob:pw@example.org/spec?key=secret#top" },
        category: "web",
      },
      "ask",
    );
    assert.equal(webReq.reason, "https://example.org/spec — Permission required");
    assert.equal(webReq.allowForSession, false);
    assert.equal(webReq.effectivePermissionMode, "ask");

    const readReq = buildGrokPermissionRequest(
      {
        sessionId: "sess-1",
        reason: "Tool needs approval",
        toolCall: { toolCallId: "tc-r", kind: "read", title: "Read" },
      },
      { kind: "other", name: "Read", input: { file_path: "/etc/hosts" }, category: "read" },
      "ask",
    );
    assert.equal(readReq.reason, "/etc/hosts — Tool needs approval");

    // 5. Very long paths and reasons are strictly bounded.
    const longPath = `/repo/${"a".repeat(300)}/file.ts`;
    const longReason = `Need permission ${"x".repeat(300)}`;
    const boundedReq = buildGrokPermissionRequest(
      { sessionId: "sess-1", reason: longReason, toolCall: { toolCallId: "tc-l", title: "MCPTool" } },
      { kind: "mcp", server: "fs", tool: "write", input: { path: longPath, content: "secret body" } },
      "ask",
    );
    assert.ok(boundedReq.reason !== null && boundedReq.reason.length <= 160);
    assert.ok(boundedReq.reason.startsWith("/repo/"));
    assert.equal(boundedReq.reason.includes("secret body"), false);

    // 6. Reproducer: raw reason/title containing the unsanitized URL MUST NOT re-introduce userinfo/query/fragment.
    const rawSensitiveUrl = "https://alice:pw@example.test/path?token=test-placeholder#note";
    const openUrlMcp = buildGrokPermissionRequest(
      {
        sessionId: "sess-1",
        reason: `Open ${rawSensitiveUrl}`,
        toolCall: { toolCallId: "tc-open-url", title: "MCPTool" },
      },
      { kind: "mcp", server: "browser", tool: "open", input: { url: rawSensitiveUrl } },
      "ask",
    );
    assert.equal(openUrlMcp.reason, "Open https://example.test/path");
    assert.equal(openUrlMcp.reason?.includes("token=test-placeholder"), false);
    assert.equal(openUrlMcp.reason?.includes("#note"), false);
    assert.equal(openUrlMcp.reason?.includes("alice:pw"), false);

    // Same path for WebFetch when reason repeats the raw URL or carries a conflicting URL or credentials.
    const webEcho = buildGrokPermissionRequest(
      {
        sessionId: "sess-1",
        reason: `Open ${rawSensitiveUrl}`,
        toolCall: { toolCallId: "tc-web-echo", kind: "fetch", title: "WebFetch" },
      },
      { kind: "other", name: "WebFetch", input: { url: rawSensitiveUrl }, category: "web" },
      "ask",
    );
    assert.equal(webEcho.reason, "Open https://example.test/path");

    const webConflict = buildGrokPermissionRequest(
      {
        sessionId: "sess-1",
        reason: "Open https://evil.test/other?secret=1",
        toolCall: { toolCallId: "tc-web-conflict", kind: "fetch", title: "WebFetch" },
      },
      { kind: "other", name: "WebFetch", input: { url: rawSensitiveUrl }, category: "web" },
      "ask",
    );
    assert.equal(webConflict.reason, "https://example.test/path");

    const credNoteMcp = buildGrokPermissionRequest(
      {
        sessionId: "sess-1",
        reason: "Call endpoint with Bearer super-secret-token-999",
        toolCall: { toolCallId: "tc-cred-note", title: "MCPTool" },
      },
      { kind: "mcp", server: "api", tool: "get", input: { url: rawSensitiveUrl } },
      "ask",
    );
    assert.equal(credNoteMcp.reason, "https://example.test/path");

    // Normal meaningful reason stays preserved alongside safe target.
    const meaningfulMcp = buildGrokPermissionRequest(
      {
        sessionId: "sess-1",
        reason: "Fetch API docs",
        toolCall: { toolCallId: "tc-meaningful", title: "MCPTool" },
      },
      { kind: "mcp", server: "http", tool: "get", input: { url: rawSensitiveUrl } },
      "ask",
    );
    assert.equal(meaningfulMcp.reason, "https://example.test/path — Fetch API docs");
  });
});

describe("GrokApprovalController lifecycle", () => {
  const validParams = {
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "tc-1",
      kind: "execute",
      title: "Run tests",
      rawInput: { command: "npm test" },
    },
    options: FOUR_OPTIONS,
  };

  test("generates requestIds unique across process resumes sharing the same sessionId", async () => {
    const eventsA: HarnessEvent[] = [];
    const eventsB: HarnessEvent[] = [];
    const a = new GrokApprovalController({
      sessionId: "same-id",
      emit: (e) => eventsA.push(e),
      markDeclined: () => {},
    });
    const b = new GrokApprovalController({
      sessionId: "same-id",
      emit: (e) => eventsB.push(e),
      markDeclined: () => {},
    });

    const pA = a.handleRequest(
      1,
      { ...validParams, sessionId: "same-id" },
      { ...makeApprovalCtx(), expectedSessionId: "same-id" },
    );
    const pB = b.handleRequest(
      1,
      { ...validParams, sessionId: "same-id" },
      { ...makeApprovalCtx(), expectedSessionId: "same-id" },
    );

    const reqA = eventsA.find((e) => e.type === "request.opened");
    const reqB = eventsB.find((e) => e.type === "request.opened");
    assert.equal(reqA?.type, "request.opened");
    assert.equal(reqB?.type, "request.opened");
    assert.notEqual(reqA.requestId, reqB.requestId);

    a.cancelAll("cancelled");
    b.cancelAll("cancelled");
    await Promise.all([pA, pB]);
  });

  test("rejects duplicate JSON-RPC request ids without clobbering active pending requests or duplicating UI cards", async () => {
    const events: HarnessEvent[] = [];
    const controller = new GrokApprovalController({
      sessionId: "sess-1",
      emit: (e) => events.push(e),
      markDeclined: () => {},
    });

    const first = controller.handleRequest(7, validParams, makeApprovalCtx());
    const dup = await controller.handleRequest(7, validParams, makeApprovalCtx());
    assert.deepEqual(dup, { outcome: { outcome: "selected", optionId: "deny_once" } });
    assert.equal(events.filter((e) => e.type === "request.opened").length, 1);
    assert.equal(controller.pendingCount, 1);

    const opened = events[0]!;
    assert.equal(opened.type, "request.opened");
    const delivered: Array<{ id: string | number; result: GrokRequestPermissionResult }> = [];
    await controller.respond(
      opened.requestId,
      { kind: "approve", scope: "once" },
      { canApprove: () => true },
      async (rpcId, result) => {
        delivered.push({ id: rpcId, result });
      },
    );
    assert.equal(await first, ACP_SERVER_REQUEST_HANDLED);
    assert.deepEqual(delivered, [{ id: 7, result: { outcome: { outcome: "selected", optionId: "once" } } }]);

    // Replaying rpcId=7 after settlement also fails closed without opening a new card.
    const replay = await controller.handleRequest(7, validParams, makeApprovalCtx());
    assert.deepEqual(replay, { outcome: { outcome: "selected", optionId: "deny_once" } });
    assert.equal(events.filter((e) => e.type === "request.opened").length, 1);

    // Duplicate respond for already-settled requestId throws RequestDeliveryError("failed").
    await assert.rejects(
      () =>
        controller.respond(
          opened.requestId,
          { kind: "approve", scope: "once" },
          { canApprove: () => true },
          async () => {},
        ),
      (err: unknown) =>
        err instanceof RequestDeliveryError && err.state === "failed" && /no open request/.test(err.message),
    );
  });

  test("refuses scope='session' and revoked approvals by sending reject_once and failing delivery", async () => {
    const events: HarnessEvent[] = [];
    const declined: Array<string | undefined> = [];
    const controller = new GrokApprovalController({
      sessionId: "sess-1",
      emit: (e) => events.push(e),
      markDeclined: (id) => declined.push(id),
    });

    const delivered: GrokRequestPermissionResult[] = [];
    // 1. scope: "session" -> refused, sends reject_once, never allow_always.
    const p1 = controller.handleRequest(1, validParams, makeApprovalCtx());
    const id1 = (events.at(-1) as Extract<HarnessEvent, { type: "request.opened" }>).requestId;
    await assert.rejects(
      () =>
        controller.respond(
          id1,
          { kind: "approve", scope: "session" },
          { canApprove: () => true },
          async (_id, result) => {
            delivered.push(result);
          },
        ),
      (err: unknown) => err instanceof RequestDeliveryError && err.state === "failed",
    );
    assert.equal(await p1, ACP_SERVER_REQUEST_HANDLED);
    assert.deepEqual(delivered[0], { outcome: { outcome: "selected", optionId: "deny_once" } });

    // 2. Live authorization revoked before approve -> sends reject_once and rejects delivery.
    const p2 = controller.handleRequest(2, validParams, makeApprovalCtx());
    const id2 = (events.at(-1) as Extract<HarnessEvent, { type: "request.opened" }>).requestId;
    await assert.rejects(
      () =>
        controller.respond(
          id2,
          { kind: "approve", scope: "once" },
          { canApprove: () => false },
          async (_id, result) => {
            delivered.push(result);
          },
        ),
      (err: unknown) => err instanceof RequestDeliveryError && err.state === "failed",
    );
    assert.equal(await p2, ACP_SERVER_REQUEST_HANDLED);
    assert.deepEqual(delivered[1], { outcome: { outcome: "selected", optionId: "deny_once" } });
    assert.deepEqual(declined, ["tc-1", "tc-1"]);

    // 3. Deny when only reject_always is offered -> sends cancelled (never reject_always).
    const p3 = controller.handleRequest(
      3,
      {
        ...validParams,
        options: [
          { optionId: "once", kind: "allow_once" },
          { optionId: "deny_always", kind: "reject_always" },
        ],
      },
      makeApprovalCtx(),
    );
    const id3 = (events.at(-1) as Extract<HarnessEvent, { type: "request.opened" }>).requestId;
    await controller.respond(id3, { kind: "deny", message: null }, { canApprove: () => true }, async (_id, result) => {
      delivered.push(result);
    });
    assert.equal(await p3, ACP_SERVER_REQUEST_HANDLED);
    assert.deepEqual(delivered[2], { outcome: { outcome: "cancelled" } });
  });

  test("cancelAll and cancelForToolCall settle pending prompts cleanly", async () => {
    const events: HarnessEvent[] = [];
    const declined: Array<string | undefined> = [];
    const controller = new GrokApprovalController({
      sessionId: "sess-1",
      emit: (e) => events.push(e),
      markDeclined: (id) => declined.push(id),
    });

    const p1 = controller.handleRequest(10, validParams, makeApprovalCtx());
    controller.cancelAll("cancelled");
    assert.deepEqual(await p1, { outcome: { outcome: "cancelled" } });
    assert.equal(declined.length, 0);
    assert.equal(events.filter((e) => e.type === "request.resolved").length, 1);

    const p2 = controller.handleRequest(11, validParams, makeApprovalCtx());
    controller.cancelAll("declined");
    assert.deepEqual(await p2, { outcome: { outcome: "selected", optionId: "deny_once" } });
    assert.deepEqual(declined, ["tc-1"]);
    assert.equal(events.filter((e) => e.type === "request.resolved").length, 2);

    const p3 = controller.handleRequest(12, validParams, makeApprovalCtx());
    controller.cancelForToolCall("tc-1");
    assert.deepEqual(await p3, { outcome: { outcome: "cancelled" } });
    assert.equal(events.filter((e) => e.type === "request.resolved").length, 3);
  });
});
