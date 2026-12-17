// The subset of the `codex app-server` protocol Suco uses, written from the types that
// `codex app-server generate-ts --experimental` produced for codex-cli 0.172.0. Inbound frames are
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
