// Wire types for Antigravity ACP (`agy acp`, ACP v1 over NDJSON stdio, tested against agy 1.5.28).

export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface AcpNotification {
  method: string;
  params: Record<string, unknown>;
}

export interface AcpServerRequest {
  id: JsonRpcId;
  method: string;
  params: Record<string, unknown>;
}

export const ACP_ERROR_CODES = {
  AUTH_REQUIRED: -32000,
  SESSION_NOT_FOUND: -32002,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export interface InitializeParams {
  protocolVersion: 1;
  clientCapabilities: {
    fs?: { readTextFile?: boolean; writeTextFile?: boolean };
    terminal?: boolean;
    elicitation?: { form?: Record<string, never>; url?: Record<string, never> };
  };
  clientInfo: {
    name: string;
    version: string;
  };
}

export interface InitializeResult {
  protocolVersion?: number;
  agentInfo?: { name?: string; version?: string };
  agentCapabilities?: Record<string, unknown>;
  authMethods?: Array<{ id?: string; name?: string }>;
}

export interface AcpMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface AntigravitySessionMeta {
  antigravity?: {
    eagerMcpServers?: string[];
    systemPrompt?: {
      append?: string;
    };
  };
}

export interface SessionNewParams {
  cwd: string;
  mcpServers: AcpMcpServerHttp[];
  _meta?: AntigravitySessionMeta;
}

export interface SessionResumeParams {
  sessionId: string;
  cwd: string;
  mcpServers: AcpMcpServerHttp[];
  _meta?: AntigravitySessionMeta;
}

export interface SessionForkParams {
  sessionId: string;
  cwd: string;
  mcpServers?: AcpMcpServerHttp[];
  _meta?: AntigravitySessionMeta;
}

export interface SessionCloseParams {
  sessionId: string;
}

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
}

export interface AcpModeInfo {
  id: string;
  name?: string;
  description?: string;
}

export interface SessionOpenResult {
  sessionId: string;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name?: string; description?: string }>;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: AcpModeInfo[];
  };
  configOptions?: AcpConfigOption[];
  _meta?: {
    antigravity?: {
      tier?: { name?: string; id?: string; upgradeUri?: string };
    };
  };
}

export type AcpPromptContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface SessionPromptParams {
  sessionId: string;
  prompt: AcpPromptContentBlock[];
}

export interface AcpTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface SessionPromptResult {
  stopReason?: "end_turn" | "cancelled" | "max_tokens" | "refusal" | string;
  usage?: AcpTurnUsage;
}

export interface SessionCancelParams {
  sessionId: string;
}

export type AcpPermissionModeId = "default" | "accept-edits" | "auto" | "plan";

export interface SessionSetModeParams {
  sessionId: string;
  modeId: AcpPermissionModeId;
}

export interface SessionSetConfigOptionParams {
  sessionId: string;
  configId: "model" | "thought_level" | "mode" | string;
  value: string;
}

export interface AcpLocation {
  path?: string;
  line?: number;
}

export interface AcpToolContentDiff {
  type: "diff";
  path?: string;
  oldText?: string;
  newText?: string;
}

export interface AcpToolContentText {
  type: "content";
  content?: {
    type?: string;
    text?: string;
    data?: string;
    mimeType?: string;
  };
}

export type AcpToolContentBlock = AcpToolContentDiff | AcpToolContentText | Record<string, unknown>;

export interface AcpToolCallPayload {
  sessionUpdate?: "tool_call" | "tool_call_update";
  toolCallId?: string;
  name?: string;
  args?: Record<string, unknown>;
  status?: "in_progress" | "pending" | "completed" | "failed" | "cancelled" | string;
  kind?: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other" | string;
  title?: string;
  locations?: AcpLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: AcpToolContentBlock[];
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface RequestPermissionParams {
  sessionId: string;
  toolCall?: AcpToolCallPayload;
  options?: AcpPermissionOption[];
  reason?: string;
}

export type RequestPermissionResult =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };

export interface ElicitationCreateParams {
  sessionId: string;
  mode?: "form" | "url" | string;
  message?: string;
  requestedSchema?: unknown;
  url?: string;
  elicitationId?: string;
  _meta?: Record<string, unknown>;
}

export type ElicitationCreateResult =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

export interface AcpAvailableCommand {
  name?: string;
  description?: string;
  input?: { hint?: string };
}

export interface AcpUsageUpdate {
  sessionUpdate: "usage_update";
  used?: number;
  size?: number;
}

export interface AcpMessageChunkUpdate {
  sessionUpdate: "agent_message_chunk" | "agent_thought_chunk";
  messageId?: string;
  content?: { type?: string; text?: string };
}
