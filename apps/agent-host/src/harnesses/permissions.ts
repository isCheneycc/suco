import type { PermissionMode, Settings } from "@suco/protocol";
import type { PermissionOverrides } from "./codex/protocol.ts";

// Native mappings also cover the internal and persisted read-only plan mode.

/** Claude Agent SDK permission modes. `full` needs the session launched with allowDangerouslySkipPermissions. */
export type ClaudePermissionMode = "plan" | "default" | "acceptEdits" | "auto" | "bypassPermissions";

export const CLAUDE_PERMISSION_MODES: Record<PermissionMode, ClaudePermissionMode> = {
  plan: "plan",
  ask: "default",
  auto: "acceptEdits",
  review: "auto",
  full: "bypassPermissions",
};

/** When a mode cannot be applied, the closest stricter one (never emulate, fall back stricter). */
export const STRICTER: Record<PermissionMode, PermissionMode | null> = {
  full: "review",
  review: "auto",
  auto: "ask",
  ask: "plan",
  plan: null,
};

/** Is `applied` the requested mode or one of its stricter fallbacks? */
export function atLeastAsStrict(applied: PermissionMode | null, requested: PermissionMode): boolean {
  for (let mode: PermissionMode | null = requested; mode; mode = STRICTER[mode]) if (mode === applied) return true;
  return false;
}

/**
 * The mode a delegated child gets: the one the agent asked for, else the requester's.
 * With delegated models set to always ask, it is ask at the loosest, whatever was asked for: a stricter mode
 * stays.
 */
export function delegatedMode(
  requester: PermissionMode,
  settings: Pick<Settings, "delegationPermission">,
  requested: PermissionMode | null = null,
): PermissionMode {
  const mode = requested ?? requester;
  if (settings.delegationPermission === "inherit") return mode;
  return atLeastAsStrict(mode, "ask") ? mode : "ask";
}

/**
 * Codex overrides for a mode. Sent on every turn, because the user's config.toml may say approval "never",
 * full access or Fast, which a thread would otherwise inherit.
 * - ask uses `untrusted`: with `on-request` commands may run without ever asking.
 * - full uses granular approval with only MCP elicitations on: with plain `never`, Codex refuses browser and
 *   app access requests before the client sees them (and hard-forbids `rm -f` style commands).
 *   `CodexSession.handleRequest` then auto-accepts `mcp_tool_call` approval elicitations and non-managed
 *   `item/commandExecution/requestApproval` prompts in `full` mode while still forwarding form/URL elicitations,
 *   `user_input`, `fileChange`, and managed human checkpoints to the user.
 */
type CodexExecutionPolicy = Pick<PermissionOverrides, "approvalPolicy" | "approvalsReviewer"> & {
  sandbox: PermissionOverrides["sandboxPolicy"]["type"];
};

/** One source for the execution overrides and the native setting displayed to the user. */
export const CODEX_EXECUTION_POLICIES: Record<PermissionMode, CodexExecutionPolicy> = {
  plan: { sandbox: "readOnly", approvalPolicy: "on-request", approvalsReviewer: "user" },
  ask: { sandbox: "readOnly", approvalPolicy: "untrusted", approvalsReviewer: "user" },
  auto: { sandbox: "workspaceWrite", approvalPolicy: "on-request", approvalsReviewer: "user" },
  review: { sandbox: "workspaceWrite", approvalPolicy: "on-request", approvalsReviewer: "auto_review" },
  full: {
    sandbox: "dangerFullAccess",
    approvalPolicy: {
      granular: {
        sandbox_approval: false,
        rules: false,
        skill_approval: false,
        request_permissions: false,
        mcp_elicitations: true,
      },
    },
    approvalsReviewer: "user",
  },
};

export function codexPermissionOverrides(
  mode: PermissionMode,
  cwd: string,
  model: string,
  effort: string | null,
): PermissionOverrides {
  const { sandbox, approvalPolicy, approvalsReviewer } = CODEX_EXECUTION_POLICIES[mode];
  const sandboxPolicy: PermissionOverrides["sandboxPolicy"] =
    sandbox === "workspaceWrite"
      ? {
          type: sandbox,
          writableRoots: [cwd],
          networkAccess: false,
          excludeTmpdirEnvVar: false,
          excludeSlashTmp: false,
        }
      : sandbox === "readOnly"
        ? { type: sandbox, networkAccess: false }
        : { type: sandbox };
  return {
    approvalPolicy,
    approvalsReviewer,
    sandboxPolicy,
    collaborationMode: {
      mode: mode === "plan" ? "plan" : "default",
      settings: { model, reasoning_effort: effort, developer_instructions: null },
    },
  };
}
