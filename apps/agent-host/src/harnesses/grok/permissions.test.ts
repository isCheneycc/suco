import assert from "node:assert/strict";
import { test } from "node:test";
import { GROK_PERMISSION_POLICIES, grokAgentArgs } from "./permissions.ts";

test("Grok selects the native permission policy before agent, independently of ACP collaboration mode", () => {
  for (const [mode, policy] of [
    ["ask", "default"],
    ["auto", "acceptEdits"],
    ["review", "auto"],
    ["full", "default"],
  ] as const) {
    const args = grokAgentArgs(mode);
    assert.deepEqual(args.slice(0, args.indexOf("agent")), ["--no-auto-update", "--permission-mode", policy]);
    assert.equal(GROK_PERMISSION_POLICIES[mode].acp, "default");
  }
  assert.deepEqual(grokAgentArgs(null), ["--no-auto-update", "agent", "--no-leader", "stdio"]);
});

test("read-only Grok sessions combine ACP Ask with isolation from writable MCP tools and subagents", () => {
  const args = grokAgentArgs("plan");
  const flags = args.slice(0, args.indexOf("agent"));
  assert.equal(GROK_PERMISSION_POLICIES.plan.acp, "ask");
  assert.equal(flags[flags.indexOf("--sandbox") + 1], "read-only");
  assert.equal(flags[flags.indexOf("--deny") + 1], "MCPTool");
  assert.ok(flags.includes("--no-subagents"));
  assert.equal(args.includes("--always-approve"), false);
  assert.deepEqual(args.slice(-3), ["agent", "--no-leader", "stdio"]);
});
