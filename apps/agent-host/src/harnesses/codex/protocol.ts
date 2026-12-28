// The subset of the `codex app-server` protocol Suco uses, written from the types that
// `codex app-server generate-ts` produced (updated through codex-cli 0.180.0). Inbound frames are
// parsed defensively (fields read with fallbacks), so a newer CLI that adds fields does not break the adapter.

export type AskForApproval =
  | "untrusted"
  | "on-request"
  | "never"
  | {
      granular: {
        sandbox_approval: boolean;
        rules: boolean;
        skill_approval: boolean;
        request_permissions: boolean;
        mcp_elicitations: boolean;
      };
    };

export type ApprovalsReviewer = "user" | "auto_review" | "guardian_subagent";

export type SandboxPolicy =
  | { type: "dangerFullAccess" }
  | { type: "readOnly"; networkAccess: boolean }
  | {
      type: "workspaceWrite";
      writableRoots: string[];
      networkAccess: boolean;
      excludeTmpdirEnvVar: boolean;
      excludeSlashTmp: boolean;
    };

export interface CollaborationMode {
  mode: "plan" | "default";
  settings: { model: string; reasoning_effort: string | null; developer_instructions: null };
}

/** What a turn's input holds: text, verified skills, and images Codex reads from local paths. */
export type UserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "localImage"; path: string }
  | { type: "skill"; name: string; path: string };

/** Overrides sent on every turn/start (and thread/start, resume) so nothing is inherited from config.toml. */
export interface PermissionOverrides {
  approvalPolicy: AskForApproval;
  approvalsReviewer: ApprovalsReviewer;
  sandboxPolicy: SandboxPolicy;
  collaborationMode: CollaborationMode;
}

/** A JSON-RPC request the server sends to the client (approvals, elicitations). */
export interface ServerRequest {
  id: string | number;
  method: string;
  params: Record<string, unknown>;
}

export interface Notification {
  method: string;
  params: Record<string, unknown>;
}

/** JSON-RPC error code for "no active turn to steer" and other invalid requests. */
export const INVALID_REQUEST = -32600;
/** JSON-RPC error code when the server does not implement a method (e.g. older Codex without `plugin/installed`). */
export const METHOD_NOT_FOUND = -32601;
/** JSON-RPC error code when method parameters are rejected (e.g. unsupported `marketplaceKinds` filter). */
export const INVALID_PARAMS = -32602;

/** Status enums for Codex `ThreadItem` variants that carry an explicit wire `status` field (codex-cli 0.180.0). */
export type CommandExecutionStatus = "inProgress" | "completed" | "failed" | "declined";
export type PatchApplyStatus = "inProgress" | "completed" | "failed" | "declined";
export type McpToolCallStatus = "inProgress" | "completed" | "failed";
export type CollabAgentToolCallStatus = "inProgress" | "completed" | "failed" | "interrupted";
export type SubAgentActivityKind = "started" | "interacted" | "completed" | "interrupted";

export type CodexCommandExecutionItem = {
  type: "commandExecution";
  id?: string;
  command?: string;
  cwd?: string | null;
  processId?: string | null;
  source?: string;
  status?: CommandExecutionStatus;
  commandActions?: unknown;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
};

export type CodexFileChangeItem = {
  type: "fileChange";
  id?: string;
  changes?: unknown;
  status?: PatchApplyStatus;
};

export type CodexMcpToolCallItem = {
  type: "mcpToolCall";
  id?: string;
  server?: string;
  tool?: string;
  status?: McpToolCallStatus;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
};

export type CodexWebSearchItem = {
  type: "webSearch";
  id?: string;
  query?: string;
  action?: unknown;
  results?: unknown;
};

export type CodexImageViewItem = {
  type: "imageView";
  id?: string;
  path?: string;
};

export type CodexImageGenerationItem = {
  type: "imageGeneration";
  id?: string;
  status?: string;
  revisedPrompt?: string | null;
  failure?: unknown;
  savedPath?: string | null;
  result?: string | null;
};

export type CodexCollabAgentToolCallItem = {
  type: "collabAgentToolCall";
  id?: string;
  tool?: string;
  status?: CollabAgentToolCallStatus;
  prompt?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  receiverThreadIds?: unknown;
  agentsStates?: unknown;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
};

export type CodexSubAgentActivityItem = {
  type: "subAgentActivity";
  id?: string;
  kind?: SubAgentActivityKind;
  agentThreadId?: string;
  agentPath?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  startedAtMs?: number | null;
  completedAtMs?: number | null;
};

/**
 * Narrow discriminated union of the Codex `ThreadItem` variants Suco maps into `ToolCall` items.
 * Variants without a wire `status` field (`webSearch`, `imageView`, `subAgentActivity`) intentionally omit `status`
 * so codecs cannot accidentally read a non-existent property.
 */
export type CodexToolItem =
  | CodexCommandExecutionItem
  | CodexFileChangeItem
  | CodexMcpToolCallItem
  | CodexWebSearchItem
  | CodexImageViewItem
  | CodexImageGenerationItem
  | CodexCollabAgentToolCallItem
  | CodexSubAgentActivityItem;

export type CodexToolItemType = CodexToolItem["type"];
