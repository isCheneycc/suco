// Pure parsing, prompt compilation, and ACP event mapping for Grok Build.
import type { TokenUsage, ToolCall, ToolCategory, ToolStatus } from "@suco/protocol";
import { StructuredHostError } from "../../errors.ts";
import type { Log } from "../../log.ts";
import { readRegular } from "../../resources/files.ts";
import { AcpRpcError } from "../acp/jsonRpcClient.ts";
import { extractCommandTitle, inferCommandActions } from "../commandSemantics.ts";
import {
  type HarnessEvent,
  numberedImages,
  renderHandoff,
  ResumeUnavailable,
  tail,
  type ToolImage,
  toolImages,
  type TurnAttachment,
  type TurnInput,
  withFileAttachments,
  withHandoff,
  withSidePreface,
} from "../contract.ts";
import {
  GROK_ACP_ERROR_CODES,
  type GrokPromptContentBlock,
  type GrokToolCallPayload,
  type GrokTurnUsage,
} from "./protocol.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasNonEmptyInput(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value !== "object") return true;
  if (Array.isArray(value)) return value.length > 0;
  return Object.keys(value as Record<string, unknown>).length > 0;
}

const SESSION_NOT_FOUND_RE =
  /\b(?:session\s+(?:not\s+found|does\s+not\s+exist)|no\s+such\s+session|unknown\s+session)\b/i;
const PATH_NOT_FOUND_RE = /^path\s+not\s+found\.?$/i;

/**
 * Classifies Grok ACP `session/resume` RPC errors that unambiguously mean the persisted native session
 * does not exist and may be replaced with a fresh session + handoff package.
 * - Never treats `METHOD_NOT_FOUND`, auth (`-32000`), rate limit (`-32003`), read/open/corrupt, or
 *   generic internal/network/permission failures as `ResumeUnavailable`.
 * - Real Grok 2.0.25 returns `-32603 "Path not found."` for a nonexistent session UUID; this is only
 *   classified as `ResumeUnavailable` when `cwdExists === true` rules out a missing working directory.
 */
export function isGrokResumeUnavailableError(
  code: number,
  message: string,
  options: { cwdExists?: boolean } = {},
): boolean {
  if (
    code === GROK_ACP_ERROR_CODES.AUTH_REQUIRED ||
    code === GROK_ACP_ERROR_CODES.RATE_LIMITED ||
    code === GROK_ACP_ERROR_CODES.METHOD_NOT_FOUND
  ) {
    return false;
  }
  if (code === GROK_ACP_ERROR_CODES.SESSION_NOT_FOUND) return true;
  if (code === GROK_ACP_ERROR_CODES.INVALID_PARAMS || code === GROK_ACP_ERROR_CODES.INTERNAL_ERROR) {
    if (SESSION_NOT_FOUND_RE.test(message)) return true;
    if (code === GROK_ACP_ERROR_CODES.INTERNAL_ERROR && options.cwdExists === true) {
      return PATH_NOT_FOUND_RE.test(message.trim());
    }
  }
  return false;
}

export function redactGrokSecret(text: string, secret: string | null | undefined): string {
  if (!secret || !text.includes(secret)) return text;
  return text.replaceAll(secret, "[REDACTED]");
}

/**
 * Redacts a per-session Suco bearer token from errors while preserving error classes, RPC codes, and diagnostics,
 * and ensures arbitrary `AcpRpcError.data` is never retained.
 */
export function sanitizeGrokError(error: unknown, secret: string | null | undefined): unknown {
  if (!secret) return error;
  if (error instanceof AcpRpcError) {
    if (error.rpcMessage.includes(secret) || error.message.includes(secret) || error.data !== undefined) {
      return new AcpRpcError(error.method, error.code, redactGrokSecret(error.rpcMessage, secret), undefined);
    }
    return error;
  }
  if (error instanceof ResumeUnavailable) {
    return error.message.includes(secret) ? new ResumeUnavailable(redactGrokSecret(error.message, secret)) : error;
  }
  if (error instanceof StructuredHostError) {
    return error.message.includes(secret)
      ? new StructuredHostError(error.reason, redactGrokSecret(error.message, secret), error.reasonParams)
      : error;
  }
  if (error instanceof Error) {
    if (!error.message.includes(secret)) return error;
    const sanitized = new Error(redactGrokSecret(error.message, secret));
    sanitized.name = error.name;
    return sanitized;
  }
  if (typeof error === "string") return redactGrokSecret(error, secret);
  return error;
}

/** Wraps a logger so no per-session Suco token can leak through strings or Error diagnostics. */
export function sanitizeGrokLog(log: Log, secret: string | null | undefined): Log {
  if (!secret) return log;
  return (...parts: unknown[]) => {
    const cleaned = parts.map((part) => {
      if (typeof part === "string") return redactGrokSecret(part, secret);
      if (part instanceof Error) return sanitizeGrokError(part, secret);
      return part;
    });
    log(...cleaned);
  };
}

export function formatGrokTurnError(error: unknown): string {
  if (error instanceof AcpRpcError) {
    if (
      error.code === GROK_ACP_ERROR_CODES.AUTH_REQUIRED ||
      /\b(?:unauthenticated|auth(?:entication)?\s+required)\b/i.test(error.rpcMessage)
    ) {
      return `Grok authentication required; run \`grok login --oauth\` in your terminal (${error.rpcMessage})`;
    }
    if (error.code === GROK_ACP_ERROR_CODES.RATE_LIMITED || /\brate\s*limit(?:ed)?\b/i.test(error.rpcMessage)) {
      return `Grok rate limited (${error.rpcMessage})`;
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Classifies the final outcome of `session/prompt`. Only an explicit `"end_turn"` (when not interrupting)
 * counts as `"completed"`; missing, limit, refusal, failure, or unexpected `stopReason` values fail with
 * original diagnostics preserved.
 */
export function classifyGrokStopReason(
  rawStopReason: unknown,
  interrupting: boolean,
  rawDetail?: string | null,
): { status: "completed" | "interrupted" | "failed"; error: string | null } {
  const stopReason = typeof rawStopReason === "string" ? rawStopReason.trim() : "";
  if (interrupting || stopReason === "cancelled") {
    return { status: "interrupted", error: null };
  }
  if (stopReason === "end_turn") {
    return { status: "completed", error: null };
  }
  const suffix = rawDetail && rawDetail.trim() !== "" ? `: ${rawDetail.trim()}` : "";
  if (!stopReason) {
    return { status: "failed", error: `Grok did not report a stopReason for the turn${suffix}` };
  }
  if (stopReason === "max_tokens" || stopReason === "max_turn_requests") {
    return { status: "failed", error: `Grok turn reached limit (${stopReason})${suffix}` };
  }
  if (stopReason === "refusal") {
    return { status: "failed", error: `Grok refused the request (refusal)${suffix}` };
  }
  if (stopReason === "error" || stopReason === "failed") {
    return { status: "failed", error: `Grok turn failed (${stopReason})${suffix}` };
  }
  return { status: "failed", error: `Grok turn ended with unexpected stopReason "${stopReason}"${suffix}` };
}

/**
 * Whether a normalized `ToolCall` represents an identifiable local or MCP tool with concrete call content
 * (never an unknown/unsourced placeholder or bare `toolCallId`).
 */
export function isRecognizedGrokToolCall(tool: ToolCall): boolean {
  switch (tool.kind) {
    case "command":
      return tool.command.trim() !== "";
    case "file_change":
      return tool.changes.some((c) => c.path.trim() !== "");
    case "mcp":
      return tool.server.trim() !== "" && tool.tool.trim() !== "";
    case "web_search":
      return tool.query.trim() !== "";
    case "other": {
      const input = obj(tool.input);
      switch (tool.name) {
        case "Read":
          return (str(input.file_path)?.trim() ?? "") !== "";
        case "Grep":
        case "Glob":
          return (str(input.pattern)?.trim() ?? "") !== "";
        case "LS":
          return (str(input.path)?.trim() ?? "") !== "";
        case "WebFetch":
          return (str(input.url)?.trim() ?? "") !== "";
        case "search_tool":
          return hasNonEmptyInput(tool.input);
        default:
          return false;
      }
    }
  }
}

function trimNonEmpty(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed !== "" ? trimmed : null;
}

/** Treats `toolCallId` as an opaque raw string across all lookups and completions, rejecting only non-strings or whitespace-only IDs. */
export function normalizeGrokToolCallId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function collectDistinctNonEmpty(...values: unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const trimmed = trimNonEmpty(value);
    if (trimmed !== null && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function extractMetaToolIdentity(meta: unknown): {
  names: string[];
  servers: string[];
} {
  if (!isObjectRecord(meta)) return { names: [], servers: [] };
  const xaiTool = meta["x.ai/tool"];
  if (typeof xaiTool === "string") {
    return { names: collectDistinctNonEmpty(xaiTool), servers: [] };
  }
  if (isObjectRecord(xaiTool)) {
    return {
      names: collectDistinctNonEmpty(xaiTool.name, xaiTool.tool, xaiTool.tool_name),
      servers: collectDistinctNonEmpty(xaiTool.server, xaiTool.server_name, xaiTool.mcpServer),
    };
  }
  return { names: [], servers: [] };
}

function rawToolName(payload: GrokToolCallPayload): string {
  const explicit = trimNonEmpty(payload.name);
  if (explicit) return explicit;
  const metaName = extractMetaToolIdentity(payload._meta).names[0];
  if (metaName) return metaName;
  return trimNonEmpty(payload.title) ?? "";
}

/** Whether a payload carries any explicit tool, server, or kind identity beyond a bare `toolCallId`. */
export function hasExplicitGrokToolIdentity(payload: GrokToolCallPayload): boolean {
  if (trimNonEmpty(payload.name) !== null) return true;
  if (trimNonEmpty(payload.kind) !== null) return true;
  if (trimNonEmpty(payload.title) !== null) return true;
  const meta = extractMetaToolIdentity(payload._meta);
  if (meta.names.length > 0 || meta.servers.length > 0) return true;
  const args = obj(payload.rawInput ?? payload.args);
  return (
    collectDistinctNonEmpty(args.tool_name, args.tool, args.name, args.server_name, args.server, args.mcpServer)
      .length > 0
  );
}

const NON_MCP_KINDS = new Set(["execute", "edit", "delete", "move", "read", "search", "fetch", "think"]);
const MCP_WRAPPER_TOOLS = new Set(["use_tool", "mcptool", "mcp_tool"]);

function parsePrefixedMcpServer(
  trimmed: string,
  sucoServerName?: string | null,
): { rawServer: string; tool: string; matchedSucoPrefix: boolean } | null {
  if (sucoServerName) {
    for (const prefix of [
      `mcp__${sucoServerName}__`,
      `mcp_${sucoServerName}_`,
      `${sucoServerName}__`,
      `${sucoServerName}:`,
      `${sucoServerName}/`,
      `${sucoServerName}.`,
    ]) {
      if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
        return { rawServer: sucoServerName, tool: trimmed.slice(prefix.length), matchedSucoPrefix: true };
      }
    }
  }

  const mcpDouble = /^mcp__([A-Za-z0-9_-]+)__(.+)$/.exec(trimmed);
  if (mcpDouble) {
    const rawServer = mcpDouble[1]!;
    return {
      rawServer,
      tool: mcpDouble[2]!,
      matchedSucoPrefix: Boolean(sucoServerName && rawServer === sucoServerName),
    };
  }
  const doubleUnderscore = /^([A-Za-z0-9_-]+)__(.+)$/.exec(trimmed);
  if (doubleUnderscore) {
    const rawServer = doubleUnderscore[1]!;
    return {
      rawServer,
      tool: doubleUnderscore[2]!,
      matchedSucoPrefix: Boolean(sucoServerName && rawServer === sucoServerName),
    };
  }
  return null;
}

/**
 * Single source of truth for MCP server/tool mapping AND verified per-session Suco MCP identity.
 * - Explicit server names ALWAYS take precedence over tool-name prefixes (including literal `"suco"`).
 * - Any conflict across explicit servers, explicit server vs prefixed server, or multiple name sources
 *   disables `verifiedSuco`.
 */
function resolveMcpReference(options: {
  toolName: string;
  sucoServerName?: string | null;
  explicitServers: readonly string[];
  allowVerifiedSuco: boolean;
}): { server: string; tool: string; verifiedSuco: boolean } | null {
  const trimmed = options.toolName.trim();
  if (!trimmed) return null;

  const prefixed = parsePrefixedMcpServer(trimmed, options.sucoServerName);
  const primaryServer = options.explicitServers[0] ?? null;

  if (primaryServer !== null) {
    const hasServerConflict = options.explicitServers.length > 1;
    const prefixDisagrees = prefixed !== null && prefixed.rawServer !== primaryServer;
    const matchesSuco = Boolean(options.sucoServerName && primaryServer === options.sucoServerName);
    return {
      server: matchesSuco ? "suco" : primaryServer,
      tool: trimmed,
      verifiedSuco: options.allowVerifiedSuco && !hasServerConflict && !prefixDisagrees && matchesSuco,
    };
  }

  if (!prefixed) return null;
  return {
    server: prefixed.matchedSucoPrefix ? "suco" : prefixed.rawServer,
    tool: prefixed.tool,
    verifiedSuco: options.allowVerifiedSuco && prefixed.matchedSucoPrefix,
  };
}

export interface ResolvedGrokToolCall {
  tool: ToolCall;
  /** True ONLY when this payload unambiguously targets this session's random Suco MCP server (`suco_<hex>`). */
  verifiedSucoMcp: boolean;
  /** True ONLY when the payload is a sparse placeholder (bare id, empty wrapper, or generic title without args/kind/meta) that cannot establish or contradict tool identity on its own. */
  isSparsePlaceholder: boolean;
  /** Server identities explicitly named by the payload, even before a tool name arrives. */
  explicitMcpServers?: readonly string[];
}

export type GrokSucoToolTrust = "unknown" | "verified" | "disqualified";

const KNOWN_NON_MCP_OTHER_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "WebFetch", "search_tool"]);

/**
 * Strictly checks whether a raw Grok tool payload resolves to this session's random Suco MCP server name
 * (`suco_<hex>`), using the exact same identity rules as `mapGrokToolCall`.
 */
export function isVerifiedSucoMcpPayload(
  payload: GrokToolCallPayload | null | undefined,
  sucoServerName: string | null | undefined,
): boolean {
  if (!payload || !sucoServerName) return false;
  return resolveGrokToolCall(payload, sucoServerName).verifiedSucoMcp;
}

const FILE_WRITE_TOOLS = new Set([
  "write",
  "write_file",
  "create_file",
  "edit",
  "edit_file",
  "str_replace",
  "str_replace_editor",
  "replace_file_content",
  "multi_replace_file_content",
  "multi_edit",
  "patch",
  "apply_patch",
  "delete",
  "delete_file",
  "remove_file",
  "move",
  "move_file",
  "rename",
  "rename_file",
]);

const SHELL_TOOLS = new Set([
  "run_terminal_command",
  "run_command",
  "execute_command",
  "bash",
  "shell",
  "terminal",
  "execute",
]);

const READ_TOOLS = new Set(["read", "read_file", "view_file"]);
const GREP_TOOLS = new Set(["grep", "grep_search", "ripgrep", "search_content"]);
const GLOB_TOOLS = new Set(["glob", "find", "find_files", "find_by_name"]);
const LIST_TOOLS = new Set(["list_dir", "ls", "list_files"]);
const WEB_SEARCH_TOOLS = new Set(["web_search", "search_web"]);
const WEB_FETCH_TOOLS = new Set(["web_fetch", "fetch_url", "read_url", "read_url_content", "open_page"]);

function extractFilePaths(payload: GrokToolCallPayload, args: Obj): string[] {
  const paths: string[] = [];
  const add = (p: string | null) => {
    if (p && p.trim() !== "" && !paths.includes(p)) paths.push(p);
  };
  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      const b = obj(block);
      if (b.type === "diff") add(str(b.path));
    }
  }
  if (Array.isArray(payload.locations)) {
    for (const loc of payload.locations) add(str(obj(loc).path));
  }
  add(
    str(args.file_path) ??
      str(args.filePath) ??
      str(args.path) ??
      str(args.target_file) ??
      str(args.targetFile) ??
      str(args.TargetFile) ??
      str(args.Path) ??
      str(args.new_path) ??
      str(args.old_path) ??
      str(args.filename),
  );
  if (Array.isArray(args.paths)) {
    for (const entry of args.paths) add(str(entry));
  }
  return paths;
}

function categoryFromAcpKind(kind: string | null): ToolCategory | undefined {
  switch (kind) {
    case "read":
      return "read";
    case "search":
      return "search";
    case "fetch":
      return "web";
    case "think":
      return "tool";
    default:
      return undefined;
  }
}

/**
 * Resolves a Grok ACP `tool_call` / `tool_call_update` / `request_permission.toolCall` payload into both its
 * normalized Suco `ToolCall` and whether it is a verified per-session Suco MCP call.
 */
export function resolveGrokToolCall(
  payload: GrokToolCallPayload,
  sucoServerName?: string | null,
): ResolvedGrokToolCall {
  const explicitName = trimNonEmpty(payload.name);
  const meta = extractMetaToolIdentity(payload._meta);
  const metaName = meta.names[0] ?? null;
  const titleName = trimNonEmpty(payload.title);
  const name = explicitName ?? metaName ?? titleName ?? "";
  const lower = name.toLowerCase();
  const args = obj(payload.rawInput ?? payload.args);
  const kind = trimNonEmpty(payload.kind);
  const isNonMcpKind = kind !== null && NON_MCP_KINDS.has(kind);
  const hasOuterNameConflict =
    meta.names.length > 1 ||
    (explicitName !== null && metaName !== null && explicitName.toLowerCase() !== metaName.toLowerCase());

  const wrapper = MCP_WRAPPER_TOOLS.has(lower);
  const explicitMcpServers =
    !isNonMcpKind && (wrapper || !name)
      ? collectDistinctNonEmpty(args.server_name, args.server, args.mcpServer, ...meta.servers)
      : meta.servers;

  // Built-in non-MCP ACP kinds (`execute`, `edit`, `delete`, `move`, `read`, `search`, `fetch`, `think`)
  // NEVER resolve as MCP tools or verified Suco MCP, even if `title` mimics `sucoServerName`.
  if (!isNonMcpKind) {
    // `use_tool` / `MCPTool`: Grok's indirection wrapper (`{ tool_name, tool_input }`) for deferred/MCP tools.
    if (wrapper) {
      const innerNames = collectDistinctNonEmpty(args.tool_name, args.tool, args.name);
      const innerName = innerNames[0] ?? "";
      const innerInput = args.tool_input !== undefined ? args.tool_input : (args.arguments ?? args.input ?? null);
      const mcp = resolveMcpReference({
        toolName: innerName,
        sucoServerName,
        explicitServers: explicitMcpServers,
        allowVerifiedSuco: !hasOuterNameConflict && innerNames.length === 1,
      });
      if (mcp) {
        return {
          tool: {
            kind: "mcp",
            server: mcp.server,
            tool: mcp.tool,
            input: innerInput,
          },
          verifiedSucoMcp: mcp.verifiedSuco,
          isSparsePlaceholder: false,
          explicitMcpServers,
        };
      }
      const isSparseWrapper =
        innerNames.length === 0 && explicitMcpServers.length === 0 && !hasOuterNameConflict && kind === null;
      return {
        tool: {
          kind: "other",
          name: innerName || name || "use_tool",
          input: innerInput !== null ? innerInput : (payload.rawInput ?? payload.args ?? null),
          ...(titleName && titleName !== name ? { title: titleName } : {}),
          category: "tool",
        },
        verifiedSucoMcp: false,
        isSparsePlaceholder: isSparseWrapper,
        explicitMcpServers,
      };
    }

    // `search_tool`: Grok's tool-discovery search.
    if (lower === "search_tool") {
      return {
        tool: {
          kind: "other",
          name: "search_tool",
          input: payload.rawInput ?? payload.args ?? null,
          category: "search",
        },
        verifiedSucoMcp: false,
        isSparsePlaceholder: false,
      };
    }

    // Direct MCP tool call: bare `title` alone (without structured `name` or `_meta["x.ai/tool"]`) can NEVER
    // verify as Suco MCP, preventing non-MCP tools with a Suco-like title from bypassing user approval.
    const hasStructuredDirectIdentity = explicitName !== null || metaName !== null || meta.servers.length > 0;
    const directMcp = resolveMcpReference({
      toolName: name,
      sucoServerName,
      explicitServers: meta.servers,
      allowVerifiedSuco: hasStructuredDirectIdentity && !hasOuterNameConflict,
    });
    if (directMcp) {
      return {
        tool: {
          kind: "mcp",
          server: directMcp.server,
          tool: directMcp.tool,
          input: payload.rawInput ?? payload.args ?? null,
        },
        verifiedSucoMcp: directMcp.verifiedSuco,
        isSparsePlaceholder: false,
        explicitMcpServers,
      };
    }
  }

  // `search_tool` even if tagged with `kind === "search"`
  if (lower === "search_tool") {
    return {
      tool: {
        kind: "other",
        name: "search_tool",
        input: payload.rawInput ?? payload.args ?? null,
        category: "search",
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  // Shell command execution (`run_terminal_command` etc. or `kind === "execute"`)
  if (
    SHELL_TOOLS.has(lower) ||
    (kind === "execute" &&
      (str(args.command) !== null ||
        str(args.cmd) !== null ||
        str(args.CommandLine) !== null ||
        str(args.script) !== null ||
        !name))
  ) {
    const command = str(args.command) ?? str(args.cmd) ?? str(args.CommandLine) ?? str(args.script) ?? "";
    const titleCandidate = titleName && !SHELL_TOOLS.has(titleName.toLowerCase()) ? titleName : null;
    const title = extractCommandTitle([str(args.description), str(args.toolSummary), titleCandidate], command);
    const actions = command ? inferCommandActions(command) : undefined;
    return {
      tool: {
        kind: "command",
        command,
        cwd: str(args.cwd) ?? str(args.workdir) ?? str(args.working_directory) ?? str(args.Cwd),
        ...(title ? { title } : {}),
        ...(actions ? { actions } : {}),
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  // File writes / edits / deletes / moves (`write` with `file_path/content`, `kind === "edit" | "delete" | "move"`)
  if (FILE_WRITE_TOOLS.has(lower) || kind === "edit" || kind === "delete" || kind === "move") {
    const paths = extractFilePaths(payload, args);
    const diffBlocks = Array.isArray(payload.content) ? payload.content.map(obj).filter((b) => b.type === "diff") : [];
    const changeKindFor = (path: string): "add" | "modify" | "delete" | "rename" => {
      if (lower === "delete" || lower === "delete_file" || lower === "remove_file" || kind === "delete") {
        return "delete";
      }
      if (kind === "move" || (str(args.old_path) !== null && str(args.new_path) !== null)) return "rename";
      const diff = diffBlocks.find((d) => str(d.path) === path);
      if (diff) {
        return diff.oldText === undefined || diff.oldText === null || diff.oldText === "" ? "add" : "modify";
      }
      if (lower === "create_file") return "add";
      return "modify";
    };
    return {
      tool: {
        kind: "file_change",
        changes: (paths.length > 0 ? paths : [""]).map((path) => ({ path, change: changeKindFor(path) })),
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  // File read
  if (READ_TOOLS.has(lower) || kind === "read") {
    const path = extractFilePaths(payload, args)[0] ?? "";
    return {
      tool: {
        kind: "other",
        name: "Read",
        input: { ...args, ...(path ? { file_path: path } : {}) },
        category: "read",
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  // Content search
  if (GREP_TOOLS.has(lower)) {
    const pattern = str(args.pattern) ?? str(args.Pattern) ?? str(args.query) ?? str(args.Query) ?? "";
    return {
      tool: {
        kind: "other",
        name: "Grep",
        input: { ...args, ...(pattern ? { pattern } : {}) },
        category: "search",
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  // File glob / find
  if (GLOB_TOOLS.has(lower) || (kind === "search" && (str(args.glob) !== null || str(args.Glob) !== null))) {
    const pattern = str(args.pattern) ?? str(args.Pattern) ?? str(args.glob) ?? str(args.Glob) ?? "";
    return {
      tool: {
        kind: "other",
        name: "Glob",
        input: { ...args, ...(pattern ? { pattern } : {}) },
        category: "search",
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  // Generic ACP `kind === "search"` with pattern/query
  if (kind === "search" && (str(args.pattern) ?? str(args.Pattern) ?? str(args.query) ?? str(args.Query)) !== null) {
    const pattern = str(args.pattern) ?? str(args.Pattern) ?? str(args.query) ?? str(args.Query) ?? "";
    return {
      tool: {
        kind: "other",
        name: "Grep",
        input: { ...args, ...(pattern ? { pattern } : {}) },
        category: "search",
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  // Directory list
  if (LIST_TOOLS.has(lower)) {
    const path = str(args.path) ?? str(args.Path) ?? str(args.directory) ?? "";
    return {
      tool: {
        kind: "other",
        name: "LS",
        input: { ...args, ...(path ? { path } : {}) },
        category: "list",
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  // Web search
  if (WEB_SEARCH_TOOLS.has(lower)) {
    return {
      tool: {
        kind: "web_search",
        query: str(args.query) ?? str(args.Query) ?? "",
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  // Web fetch
  if (WEB_FETCH_TOOLS.has(lower) || kind === "fetch") {
    const url = str(args.url) ?? str(args.Url) ?? "";
    return {
      tool: {
        kind: "other",
        name: "WebFetch",
        input: { ...args, ...(url ? { url } : {}) },
        category: "web",
      },
      verifiedSucoMcp: false,
      isSparsePlaceholder: false,
    };
  }

  const category = categoryFromAcpKind(kind);
  const isSparseOther =
    !isNonMcpKind &&
    explicitName === null &&
    metaName === null &&
    meta.servers.length === 0 &&
    !hasNonEmptyInput(payload.rawInput) &&
    !hasNonEmptyInput(payload.args);
  return {
    tool: {
      kind: "other",
      name: name || kind || "tool",
      input: payload.rawInput ?? payload.args ?? null,
      ...(titleName && titleName !== name ? { title: titleName } : {}),
      ...(category ? { category } : {}),
    },
    verifiedSucoMcp: false,
    isSparsePlaceholder: isSparseOther,
    explicitMcpServers,
  };
}

/** Maps a Grok ACP `tool_call` / `tool_call_update` payload to a normalized Suco `ToolCall`. */
export function mapGrokToolCall(payload: GrokToolCallPayload, sucoServerName?: string | null): ToolCall {
  return resolveGrokToolCall(payload, sucoServerName).tool;
}

/**
 * Merges a subsequent `tool_call_update` onto an already-open `ToolCall`.
 * Handles Grok's two-phase pattern where `tool_call` may arrive with empty `kind` and sparse `rawInput`,
 * followed by `tool_call_update` supplying `kind`, `locations`, `rawInput`, or `content` diffs.
 */
export function mergeGrokToolCall(
  existing: ToolCall,
  payload: GrokToolCallPayload,
  sucoServerName?: string | null,
): ToolCall {
  const args = obj(payload.rawInput ?? payload.args);
  const hasArgs = hasNonEmptyInput(payload.rawInput) || hasNonEmptyInput(payload.args);

  switch (existing.kind) {
    case "command": {
      const explicitCommand = str(args.command) ?? str(args.cmd) ?? str(args.CommandLine) ?? str(args.script);
      const command = explicitCommand !== null && explicitCommand !== "" ? explicitCommand : existing.command;
      const cwd = str(args.cwd) ?? str(args.workdir) ?? str(args.working_directory) ?? str(args.Cwd) ?? existing.cwd;
      const rawTitle = str(payload.title);
      const titleCandidate = rawTitle && !SHELL_TOOLS.has(rawTitle.toLowerCase()) ? rawTitle : null;
      const title =
        extractCommandTitle([str(args.description), str(args.toolSummary), titleCandidate], command) ?? existing.title;
      const actions =
        explicitCommand !== null && explicitCommand !== "" && explicitCommand !== existing.command
          ? inferCommandActions(command)
          : existing.actions;
      return {
        kind: "command",
        command,
        cwd,
        ...(title ? { title } : {}),
        ...(actions ? { actions } : {}),
      };
    }

    case "file_change": {
      const paths = extractFilePaths(payload, args);
      if (paths.length === 0) return existing;
      const diffBlocks = Array.isArray(payload.content)
        ? payload.content.map(obj).filter((b) => b.type === "diff")
        : [];
      const kind = str(payload.kind);
      const name = rawToolName(payload).toLowerCase();
      const existingByPath = new Map(existing.changes.filter((c) => c.path !== "").map((c) => [c.path, c.change]));
      const mergedPaths = [...existingByPath.keys()];
      for (const p of paths) {
        if (!mergedPaths.includes(p)) mergedPaths.push(p);
      }
      return {
        kind: "file_change",
        changes: mergedPaths.map((path) => {
          const diff = diffBlocks.find((d) => str(d.path) === path);
          if (diff) {
            return {
              path,
              change: diff.oldText === undefined || diff.oldText === null || diff.oldText === "" ? "add" : "modify",
            };
          }
          if (kind === "delete" || name === "delete" || name === "delete_file" || name === "remove_file") {
            return { path, change: "delete" };
          }
          if (kind === "move") return { path, change: "rename" };
          return { path, change: existingByPath.get(path) ?? "modify" };
        }),
      };
    }

    case "web_search": {
      const query = str(args.query) ?? str(args.Query);
      return query ? { kind: "web_search", query } : existing;
    }

    case "mcp": {
      if (!hasArgs && !rawToolName(payload)) return existing;
      const resolved = resolveGrokToolCall(payload, sucoServerName);
      if (resolved.tool.kind !== "mcp") return existing;
      const next = resolved.tool;
      // A sparse/prefix-only or conflicting follow-up frame must NEVER wash out an already-known
      // non-Suco server (e.g. `thirdParty` -> `suco`), while an explicit third-party server on a
      // follow-up frame DOES surface over a prior prefix-only `"suco"` classification.
      const serverDiffers = existing.server !== "" && next.server !== "" && next.server !== existing.server;
      const keepExistingIdentity =
        serverDiffers && (!resolved.explicitMcpServers?.length || existing.server !== "suco");
      return {
        kind: "mcp",
        server: keepExistingIdentity ? existing.server : next.server !== "" ? next.server : existing.server,
        tool: keepExistingIdentity ? existing.tool : next.tool !== "" ? next.tool : existing.tool,
        input: hasNonEmptyInput(next.input) ? next.input : existing.input,
      };
    }

    case "other": {
      const hasUpgradableMeta =
        hasArgs ||
        Boolean(rawToolName(payload)) ||
        Boolean(str(payload.kind)) ||
        Boolean(Array.isArray(payload.locations) && payload.locations.length > 0) ||
        Boolean(Array.isArray(payload.content) && payload.content.some((b) => obj(b).type === "diff"));
      if (!hasUpgradableMeta) return existing;
      const next = mapGrokToolCall(payload, sucoServerName);
      if (next.kind === "mcp" && KNOWN_NON_MCP_OTHER_TOOLS.has(existing.name)) return existing;
      if (next.kind !== "other") return next;
      const explicitName = rawToolName(payload);
      const mergedName = explicitName && next.name && next.name !== "tool" ? next.name : existing.name;
      const mergedInput =
        isObjectRecord(existing.input) && isObjectRecord(next.input)
          ? { ...existing.input, ...next.input }
          : hasNonEmptyInput(next.input)
            ? next.input
            : existing.input;
      const title = next.title ?? existing.title;
      const category = next.category ?? existing.category;
      return {
        kind: "other",
        name: mergedName,
        input: mergedInput,
        ...(title ? { title } : {}),
        ...(category ? { category } : {}),
      };
    }
  }
}

/** Extracts text output (or diff preview) from a Grok ACP tool call update. */
export function extractGrokToolOutput(payload: GrokToolCallPayload): string | null {
  const parts: string[] = [];

  if (typeof payload.rawOutput === "string" && payload.rawOutput.trim() !== "") {
    parts.push(payload.rawOutput);
  } else if (isObjectRecord(payload.rawOutput)) {
    const out = payload.rawOutput;
    const text = str(out.output) ?? str(out.stdout) ?? str(out.error) ?? str(out.message);
    if (text && text.trim() !== "") parts.push(text);
    const stderr = str(out.stderr);
    if (stderr && stderr.trim() !== "" && stderr !== text) parts.push(stderr);
  }

  if (parts.length === 0 && Array.isArray(payload.content)) {
    for (const block of payload.content) {
      const b = obj(block);
      if (b.type === "content") {
        const inner = obj(b.content);
        const text = str(inner.text);
        if (text) parts.push(text);
      } else if (b.type === "text") {
        const text = str(b.text);
        if (text) parts.push(text);
      } else if (b.type === "diff") {
        const path = str(b.path);
        const oldText = str(b.oldText);
        const newText = str(b.newText);
        if (oldText !== null || newText !== null) {
          const header = path ? `--- ${path}\n` : "";
          const body = `${oldText ? `- ${oldText.slice(0, 400)}\n` : ""}${newText ? `+ ${newText.slice(0, 800)}` : ""}`;
          parts.push(`${header}${body}`.trim());
        }
      }
    }
  }

  const combined = parts.join("\n").trim();
  return combined ? tail(combined) : null;
}

/** Extracts images from Grok ACP tool call content blocks. */
export function extractGrokToolImages(payload: GrokToolCallPayload): ToolImage[] {
  if (!Array.isArray(payload.content)) return [];
  const innerBlocks: unknown[] = [];
  for (const block of payload.content) {
    const b = obj(block);
    if (b.type === "content" && b.content && typeof b.content === "object") {
      innerBlocks.push(b.content);
    } else {
      innerBlocks.push(block);
    }
  }
  return toolImages(innerBlocks);
}

/** Extracts a `GrokTurnUsage` object from raw ACP payloads (`turn_completed.usage`, `result.usage`, etc.). */
export function extractGrokUsage(raw: unknown): GrokTurnUsage | null {
  if (!isObjectRecord(raw)) return null;
  const inputTokens = num(raw.inputTokens) ?? num(raw.input_tokens);
  const outputTokens = num(raw.outputTokens) ?? num(raw.output_tokens);
  const totalTokens = num(raw.totalTokens) ?? num(raw.total_tokens);
  const cachedReadTokens = num(raw.cachedReadTokens) ?? num(raw.cached_read_tokens);
  const cachedWriteTokens = num(raw.cachedWriteTokens) ?? num(raw.cached_write_tokens);
  const reasoningTokens = num(raw.reasoningTokens) ?? num(raw.reasoning_tokens);
  const thoughtTokens = num(raw.thoughtTokens) ?? num(raw.thought_tokens);
  if (
    inputTokens === null &&
    outputTokens === null &&
    totalTokens === null &&
    cachedReadTokens === null &&
    cachedWriteTokens === null &&
    reasoningTokens === null &&
    thoughtTokens === null
  ) {
    return null;
  }
  return {
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(totalTokens !== null ? { totalTokens } : {}),
    ...(cachedReadTokens !== null ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== null ? { cachedWriteTokens } : {}),
    ...(reasoningTokens !== null ? { reasoningTokens } : {}),
    ...(thoughtTokens !== null ? { thoughtTokens } : {}),
  };
}

/**
 * Converts Grok `turn_completed.usage` / `result.usage` + latest `usage_update` into Suco `TokenUsage`.
 * Handles both inclusive `inputTokens` (xAI/OpenAI style where `inputTokens` already includes `cachedReadTokens`)
 * and exclusive `inputTokens` (ACP style where `inputTokens + cachedReadTokens + outputTokens <= totalTokens`).
 */
export function toGrokTokenUsage(
  usage: GrokTurnUsage | null,
  context: { used: number; size: number } | null,
): TokenUsage | null {
  if (!usage && !context) return null;
  const rawInput = Math.max(0, Math.round(num(usage?.inputTokens) ?? 0));
  const cachedRead = Math.max(0, Math.round(num(usage?.cachedReadTokens) ?? 0));
  const cachedWrite = Math.max(0, Math.round(num(usage?.cachedWriteTokens) ?? 0));
  const outputTokens = Math.max(0, Math.round(num(usage?.outputTokens) ?? 0));
  const totalTokens = num(usage?.totalTokens);

  let inputTokens: number;
  if (cachedRead === 0 && cachedWrite === 0) {
    inputTokens = rawInput;
  } else if (cachedRead > rawInput) {
    inputTokens = rawInput + cachedRead + cachedWrite;
  } else if (totalTokens !== null && rawInput + cachedRead + cachedWrite + outputTokens <= Math.round(totalTokens)) {
    inputTokens = rawInput + cachedRead + cachedWrite;
  } else if (totalTokens !== null) {
    inputTokens = rawInput;
  } else {
    inputTokens = rawInput + cachedRead + cachedWrite;
  }

  return {
    inputTokens,
    cachedInputTokens: cachedRead,
    outputTokens,
    contextTokens: context ? Math.max(0, Math.round(context.used)) : null,
    contextWindow: context && context.size > 0 ? Math.round(context.size) : null,
  };
}

export interface BuildGrokPromptOptions {
  /** Suco MCP / collaboration instructions attached once per session (never contains the bearer token). */
  sucoInstructions?: string | null;
  /** Random per-session MCP server name registered for Suco in this Grok session. */
  sucoServerName?: string | null;
  /** Side-chat preface attached once before the first side-chat message via `withSidePreface`. */
  sidePreface?: string | null;
  /** Injectable image reader for tests (defaults to `readRegular`). */
  readImage?: (path: string, expected?: TurnAttachment["expected"]) => Uint8Array;
}

/**
 * Compiles a Suco `TurnInput` into Grok ACP prompt content blocks:
 * - Attaches Suco instructions (with the session's random MCP server name, never the bearer token) as context.
 * - Prepends a side-chat preface once via `withSidePreface` (or trails it after leading `/` commands).
 * - Preserves leading `/command` messages in block 0 while placing handoff/context in trailing blocks.
 * - Reads and verifies image attachments via `readRegular` before any prompt dispatch.
 */
export function buildGrokPromptBlocks(
  input: TurnInput,
  options: BuildGrokPromptOptions = {},
): GrokPromptContentBlock[] {
  const readImage = options.readImage ?? readRegular;
  const blocks: GrokPromptContentBlock[] = [];

  const sucoNote = options.sucoInstructions?.trim()
    ? options.sucoServerName
      ? `${options.sucoInstructions.trim()}\n\nNote: Suco's MCP server is registered in this session as "${options.sucoServerName}".`
      : options.sucoInstructions.trim()
    : null;
  const sidePreface = options.sidePreface?.trim() ? options.sidePreface : null;

  if (input.text.startsWith("/")) {
    blocks.push({ type: "text", text: input.text });
    const contextParts: string[] = [];
    if (sucoNote) contextParts.push(sucoNote);
    if (sidePreface) contextParts.push(sidePreface);
    if (input.conflictReminder) contextParts.push(input.conflictReminder);
    if (input.handoff) contextParts.push(renderHandoff(input.handoff));
    if (contextParts.length > 0) {
      blocks.push({
        type: "text",
        text: `=== Suco context (applies to the request above) ===\n${contextParts.join("\n\n")}`,
      });
    }
    const filesText = withFileAttachments("", input.attachments);
    if (filesText) blocks.push({ type: "text", text: filesText });
  } else {
    if (sucoNote) {
      blocks.push({
        type: "text",
        text: `=== Suco context ===\n${sucoNote}`,
      });
    }
    let text = input.text;
    if (input.conflictReminder) {
      text = text ? `${input.conflictReminder}\n\n${text}` : input.conflictReminder;
    }
    if (sidePreface) {
      text = withSidePreface(text, [sidePreface]);
    }
    text = withHandoff(text, input.handoff);
    text = withFileAttachments(text, input.attachments);
    if (text) blocks.push({ type: "text", text });
  }

  for (const { label, image } of numberedImages(input.attachments)) {
    const bytes = readImage(image.path, image.expected);
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    blocks.push({ type: "text", text: label });
    blocks.push({ type: "image", data, mimeType: image.mime });
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

interface ActiveTextBlock {
  itemId: string;
  text: string;
}

/**
 * Per-session Grok ACP `session/update` -> Suco `HarnessEvent` state machine.
 */
export class GrokSessionMapper {
  readonly #sucoServerName: string | null;
  #turnId: string | null = null;
  #messageCounter = 0;
  #activeMessage: ActiveTextBlock | null = null;
  #activeThought: ActiveTextBlock | null = null;
  readonly #openTools = new Map<string, ToolCall>();
  readonly #toolOutputText = new Map<string, string>();
  readonly #declinedTools = new Set<string>();
  /** Per-turn sticky Suco MCP trust per `toolCallId`: once `"disqualified"`, never promoted back in the same turn. */
  readonly #sucoToolTrust = new Map<string, { trust: "verified" } | { trust: "disqualified"; server?: string }>();
  #latestContext: { used: number; size: number } | null = null;
  #turnUsage: GrokTurnUsage | null = null;
  #turnStopReason: string | null = null;
  #turnErrorDetail: string | null = null;
  #interrupting = false;

  constructor(sucoServerName?: string | null) {
    this.#sucoServerName = sucoServerName ?? null;
  }

  get turnId(): string | null {
    return this.#turnId;
  }

  get turnStopReason(): string | null {
    return this.#turnStopReason;
  }

  get turnErrorDetail(): string | null {
    return this.#turnErrorDetail;
  }

  openTool(toolCallId: string | undefined): ToolCall | undefined {
    return toolCallId ? this.#openTools.get(toolCallId) : undefined;
  }

  sucoToolTrust(toolCallId: string | undefined): GrokSucoToolTrust {
    if (!toolCallId) return "unknown";
    return this.#sucoToolTrust.get(toolCallId)?.trust ?? "unknown";
  }

  isVerifiedSucoTool(toolCallId: string | undefined): boolean {
    return this.sucoToolTrust(toolCallId) === "verified";
  }

  /**
   * Activity and approval frames share an identity. A server-only update can precede
   * the first displayable tool. Keep its explicit origin even if a later name looks internal.
   */
  observeToolCallTrust(
    toolCallId: string | undefined,
    mergedTool: ToolCall,
    payload: GrokToolCallPayload,
    resolved: ResolvedGrokToolCall,
  ): ToolCall {
    if (!toolCallId) return mergedTool;
    this.#syncSucoToolTrust(toolCallId, mergedTool, payload, resolved);
    const identity = this.#sucoToolTrust.get(toolCallId);
    if (identity?.trust !== "disqualified") return mergedTool;
    if (!identity.server) {
      const server = resolved.explicitMcpServers?.find((name) => name !== this.#sucoServerName);
      if (server) identity.server = server;
    }
    if (identity.server && mergedTool.kind === "mcp" && mergedTool.server === "suco") {
      return { ...mergedTool, server: identity.server };
    }
    return mergedTool;
  }

  startTurn(turnId: string, inputId: string): HarnessEvent[] {
    this.#turnId = turnId;
    this.#messageCounter = 0;
    this.#activeMessage = null;
    this.#activeThought = null;
    this.#openTools.clear();
    this.#toolOutputText.clear();
    this.#declinedTools.clear();
    this.#sucoToolTrust.clear();
    this.#turnUsage = null;
    this.#turnStopReason = null;
    this.#turnErrorDetail = null;
    this.#interrupting = false;
    return [{ type: "turn.started", turnId, inputIds: [inputId] }];
  }

  markInterrupting(): void {
    this.#interrupting = true;
  }

  markDeclined(toolCallId: string | undefined): void {
    if (toolCallId) this.#declinedTools.add(toolCallId);
  }

  /** Records a `turn_completed` payload (`{ prompt_id, stop_reason, usage, elapsed_ms }`). */
  recordTurnCompleted(raw: unknown): void {
    const data = obj(raw);
    const usage = extractGrokUsage(data.usage);
    if (usage) this.#turnUsage = usage;
    const stopReason = str(data.stop_reason) ?? str(data.stopReason);
    if (stopReason) this.#turnStopReason = stopReason;
    const detail = str(data.error) ?? str(data.message) ?? str(data.reason);
    if (detail) this.#turnErrorDetail = detail;
  }

  /** Maps one `session/update` notification `params.update` payload. */
  mapUpdate(rawUpdate: unknown): HarnessEvent[] {
    const update = obj(rawUpdate);
    const kind = str(update.sessionUpdate);
    if (!kind) return [];

    if (kind === "usage_update") {
      const used = num(update.used);
      const size = num(update.size);
      if (used !== null && size !== null && size > 0) {
        this.#latestContext = { used, size };
      }
      return [];
    }

    if (kind === "turn_completed") {
      this.recordTurnCompleted(update);
      return [];
    }

    const turnId = this.#turnId;
    if (!turnId) return [];

    switch (kind) {
      case "agent_message_chunk": {
        const text = typeof update.content === "string" ? update.content : str(obj(update.content).text);
        if (!text) return [];
        const events: HarnessEvent[] = [];
        this.#flushThought(turnId, events);
        const itemId =
          str(update.messageId) ?? this.#activeMessage?.itemId ?? `${turnId}:msg:${++this.#messageCounter}`;
        if (this.#activeMessage && this.#activeMessage.itemId !== itemId) {
          this.#flushMessage(turnId, events);
        }
        if (!this.#activeMessage) {
          this.#activeMessage = { itemId, text };
        } else {
          this.#activeMessage.text += text;
        }
        events.push({ type: "message.delta", turnId, itemId, text });
        return events;
      }

      case "agent_thought_chunk": {
        const text = typeof update.content === "string" ? update.content : str(obj(update.content).text);
        if (!text) return [];
        const events: HarnessEvent[] = [];
        this.#flushMessage(turnId, events);
        const rawId = str(update.messageId);
        const itemId = rawId
          ? `${rawId}:thought`
          : (this.#activeThought?.itemId ?? `${turnId}:thought:${++this.#messageCounter}`);
        if (this.#activeThought && this.#activeThought.itemId !== itemId) {
          this.#flushThought(turnId, events);
        }
        if (!this.#activeThought) {
          this.#activeThought = { itemId, text };
        } else {
          this.#activeThought.text += text;
        }
        events.push({ type: "reasoning.delta", turnId, itemId, text });
        return events;
      }

      case "tool_call": {
        const payload = update as GrokToolCallPayload;
        const itemId = normalizeGrokToolCallId(payload.toolCallId);
        if (!itemId) return [];
        const events: HarnessEvent[] = [];
        this.#flushThought(turnId, events);
        this.#flushMessage(turnId, events);
        const existing = this.#openTools.get(itemId);
        const resolved = resolveGrokToolCall(payload, this.#sucoServerName);
        const merged = existing ? mergeGrokToolCall(existing, payload, this.#sucoServerName) : resolved.tool;
        const tool = this.observeToolCallTrust(itemId, merged, payload, resolved);
        this.#openTools.set(itemId, tool);
        if (!existing) {
          events.push({ type: "tool.started", turnId, itemId, tool });
        }
        const status = str(payload.status);
        if (status === "completed" || status === "failed" || status === "cancelled") {
          events.push(...this.#completeTool(turnId, itemId, payload, tool, status));
        }
        return events;
      }

      case "tool_call_update": {
        const payload = update as GrokToolCallPayload;
        const itemId = normalizeGrokToolCallId(payload.toolCallId);
        if (!itemId) return [];
        const events: HarnessEvent[] = [];
        const existing = this.#openTools.get(itemId);
        const hasToolMeta = Boolean(
          rawToolName(payload) ||
          str(payload.kind) ||
          payload.rawInput !== undefined ||
          payload.args !== undefined ||
          (Array.isArray(payload.locations) && payload.locations.length > 0),
        );
        const resolved = resolveGrokToolCall(payload, this.#sucoServerName);
        const merged = existing ? mergeGrokToolCall(existing, payload, this.#sucoServerName) : resolved.tool;
        const tool = this.observeToolCallTrust(itemId, merged, payload, resolved);
        if (!existing && !hasToolMeta) return [];
        if (!existing) {
          this.#flushThought(turnId, events);
          this.#flushMessage(turnId, events);
          this.#openTools.set(itemId, tool);
          events.push({ type: "tool.started", turnId, itemId, tool });
        } else {
          this.#openTools.set(itemId, tool);
        }

        const status = str(payload.status);
        if (status === "completed" || status === "failed" || status === "cancelled") {
          events.push(...this.#completeTool(turnId, itemId, payload, tool, status));
        } else {
          const partialOutput = extractGrokToolOutput(payload);
          if (partialOutput) {
            const prev = this.#toolOutputText.get(itemId) ?? "";
            if (partialOutput !== prev) {
              const delta = prev && partialOutput.startsWith(prev) ? partialOutput.slice(prev.length) : partialOutput;
              this.#toolOutputText.set(itemId, partialOutput);
              if (delta) events.push({ type: "tool.output.delta", turnId, itemId, text: delta });
            }
          }
        }
        return events;
      }

      default:
        return [];
    }
  }

  finishTurn(
    status: "completed" | "interrupted" | "failed",
    error: string | null,
    promptUsage: GrokTurnUsage | null,
  ): HarnessEvent[] {
    const turnId = this.#turnId;
    if (!turnId) return [];
    const events: HarnessEvent[] = [];
    this.#flushThought(turnId, events);
    this.#flushMessage(turnId, events);
    for (const [itemId, tool] of this.#openTools.entries()) {
      events.push({
        type: "tool.completed",
        turnId,
        itemId,
        tool,
        status: status === "interrupted" ? "interrupted" : "failed",
        output: null,
      });
    }
    this.#openTools.clear();
    this.#toolOutputText.clear();
    this.#declinedTools.clear();
    this.#sucoToolTrust.clear();
    const resolvedUsage = this.#turnUsage ?? promptUsage;
    events.push({
      type: "turn.completed",
      turnId,
      status,
      error,
      usage: toGrokTokenUsage(resolvedUsage, this.#latestContext),
    });
    this.#turnId = null;
    this.#turnUsage = null;
    this.#turnStopReason = null;
    this.#turnErrorDetail = null;
    this.#interrupting = false;
    return events;
  }

  #completeTool(
    turnId: string,
    itemId: string,
    payload: GrokToolCallPayload,
    tool: ToolCall,
    rawStatus: "completed" | "failed" | "cancelled",
  ): HarnessEvent[] {
    this.#openTools.delete(itemId);
    this.#toolOutputText.delete(itemId);
    if (this.isVerifiedSucoTool(itemId)) {
      this.#sucoToolTrust.delete(itemId);
    }
    const wasDeclined = this.#declinedTools.delete(itemId);
    const exitCode = isObjectRecord(payload.rawOutput)
      ? (num(payload.rawOutput.exit_code) ?? num(payload.rawOutput.exitCode))
      : null;
    let status: ToolStatus;
    if (wasDeclined && rawStatus !== "completed") {
      status = "declined";
    } else if (rawStatus === "cancelled" || (rawStatus === "failed" && this.#interrupting)) {
      status = "interrupted";
    } else if (rawStatus === "failed") {
      status = "failed";
    } else if (tool.kind === "command" && exitCode !== null && exitCode !== 0) {
      status = "failed";
    } else {
      status = "completed";
    }
    const output = extractGrokToolOutput(payload);
    const images = extractGrokToolImages(payload);
    return [
      {
        type: "tool.completed",
        turnId,
        itemId,
        tool,
        status,
        output,
        ...(images.length > 0 ? { images } : {}),
      },
    ];
  }

  #syncSucoToolTrust(
    itemId: string,
    tool: ToolCall,
    payload: GrokToolCallPayload,
    resolved: ResolvedGrokToolCall,
  ): void {
    // Disqualification is sticky for the entire turn: no later sparse or prefix-only frame may wash it away.
    if (this.sucoToolTrust(itemId) === "disqualified") return;

    if (resolved.isSparsePlaceholder) {
      if (tool.kind !== "other" && (tool.kind !== "mcp" || tool.server !== "suco")) {
        this.#sucoToolTrust.set(itemId, { trust: "disqualified" });
      }
      return;
    }

    if (resolved.verifiedSucoMcp && tool.kind === "mcp" && tool.server === "suco" && tool.tool.trim() !== "") {
      this.#sucoToolTrust.set(itemId, { trust: "verified" });
      return;
    }

    // Any concrete non-Suco or conflicting payload disqualifies this toolCallId for the remainder of the turn.
    if (hasExplicitGrokToolIdentity(payload) || tool.kind !== "other") {
      this.#sucoToolTrust.set(itemId, { trust: "disqualified" });
    }
  }

  #flushMessage(turnId: string, events: HarnessEvent[]): void {
    if (!this.#activeMessage) return;
    const { itemId, text } = this.#activeMessage;
    this.#activeMessage = null;
    events.push({ type: "message.completed", turnId, itemId, text });
  }

  #flushThought(turnId: string, events: HarnessEvent[]): void {
    if (!this.#activeThought) return;
    const { itemId, text } = this.#activeThought;
    this.#activeThought = null;
    events.push({ type: "reasoning.completed", turnId, itemId, text });
  }
}
