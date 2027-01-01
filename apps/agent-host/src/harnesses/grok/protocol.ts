// Wire types for Grok Build ACP (`grok --no-auto-update agent --no-leader stdio`, ACP v1 over NDJSON stdio).

export type { AcpAvailableCommand } from "../acp/commands.ts";
export type { AcpNotification, AcpServerRequest, JsonRpcErrorObject, JsonRpcId } from "../acp/jsonRpcClient.ts";

export const GROK_ACP_ERROR_CODES = {
  AUTH_REQUIRED: -32000,
  SESSION_NOT_FOUND: -32002,
  RATE_LIMITED: -32003,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export interface GrokMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface GrokConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface GrokConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: GrokConfigOptionValue[];
}

export interface GrokModeInfo {
  id: string;
  name?: string;
  description?: string;
}

export interface GrokSessionNewParams {
  cwd: string;
  mcpServers: GrokMcpServerHttp[];
}

export interface GrokSessionResumeParams {
  sessionId: string;
  cwd: string;
  mcpServers: GrokMcpServerHttp[];
}

export interface GrokSessionOpenResult {
  /** Present on `session/new`; omitted on `session/resume`. */
  sessionId?: string;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name?: string; description?: string }>;
  };
  modes?: {
    currentModeId?: string;
    availableModes?: GrokModeInfo[];
  };
  configOptions?: GrokConfigOption[];
  _meta?: Record<string, unknown>;
}

export interface GrokSessionSetModelResult {
  configOptions?: GrokConfigOption[];
  _meta?: Record<string, unknown>;
}

export interface GrokSessionSetConfigOptionResult {
  configOptions?: GrokConfigOption[];
  _meta?: Record<string, unknown>;
}

export interface GrokSessionSetModeParams {
  sessionId: string;
  modeId: string;
}

export interface GrokSessionSetModeResult {
  currentModeId?: string;
  modeId?: string;
  modes?: { currentModeId?: string; availableModes?: GrokModeInfo[] };
  _meta?: Record<string, unknown>;
}

export type GrokPromptContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface GrokTurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  reasoningTokens?: number;
  thoughtTokens?: number;
}

export interface GrokSessionPromptResult {
  stopReason?: "end_turn" | "cancelled" | "max_tokens" | "refusal" | string;
  usage?: GrokTurnUsage;
  _meta?: { usage?: GrokTurnUsage } & Record<string, unknown>;
}

export interface GrokLocation {
  path?: string;
  line?: number;
}

export interface GrokToolContentDiff {
  type: "diff";
  path?: string;
  oldText?: string | null;
  newText?: string | null;
}

export interface GrokToolContentText {
  type: "content";
  content?: {
    type?: string;
    text?: string;
    data?: string;
    mimeType?: string;
  };
}

export type GrokToolContentBlock = GrokToolContentDiff | GrokToolContentText | Record<string, unknown>;

export interface GrokToolCallPayload {
  sessionUpdate?: "tool_call" | "tool_call_update";
  toolCallId?: string;
  name?: string;
  title?: string;
  args?: Record<string, unknown>;
  rawInput?: unknown;
  rawOutput?: unknown;
  status?: "in_progress" | "pending" | "completed" | "failed" | "cancelled" | string;
  kind?: "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other" | string;
  locations?: GrokLocation[];
  content?: GrokToolContentBlock[];
  _meta?: Record<string, unknown>;
}

export interface GrokPermissionOption {
  optionId: string;
  name?: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface GrokRequestPermissionParams {
  sessionId?: string;
  toolCall?: GrokToolCallPayload;
  options?: GrokPermissionOption[];
  reason?: string;
}

export type GrokRequestPermissionResult =
  | { outcome: { outcome: "selected"; optionId: string } }
  | { outcome: { outcome: "cancelled" } };
