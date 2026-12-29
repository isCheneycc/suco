import type { PermissionMode } from "@suco/protocol";

// Grok selects its permission policy at process launch. ACP's "ask" is a separate, read-only
// collaboration mode. Full Access keeps approvals local to this session via allow_once.
export const GROK_PERMISSION_POLICIES = {
  plan: { permission: "default", acp: "ask" },
  ask: { permission: "default", acp: "default" },
  auto: { permission: "acceptEdits", acp: "default" },
  review: { permission: "auto", acp: "default" },
  full: { permission: "default", acp: "default" },
} as const satisfies Record<PermissionMode, { permission: string; acp: string }>;

/** null is the short-lived discovery process, which never accepts prompts. */
export function grokAgentArgs(mode: PermissionMode | null): string[] {
  const args = ["--no-auto-update"];
  if (mode !== null) {
    const policy = GROK_PERMISSION_POLICIES[mode];
    args.push("--permission-mode", policy.permission);
    if (policy.acp === "ask") {
      // Ask still exposes MCP and subagents, including servers configured independently of Suco.
      args.push("--sandbox", "read-only", "--deny", "MCPTool", "--no-subagents", "--no-memory");
    }
  }
  return [...args, "agent", "--no-leader", "stdio"];
}
