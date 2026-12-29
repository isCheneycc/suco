// Per-session Grok Build permission evaluation and async user-approval lifecycle.
import { randomUUID } from "node:crypto";
import type { PermissionMode, RuntimeAnswer, RuntimeRequest, ToolCall } from "@suco/protocol";
import { atLeastAsStrict } from "@suco/protocol";
import { ACP_SERVER_REQUEST_HANDLED, type JsonRpcId } from "../acp/jsonRpcClient.ts";
import { type HarnessEvent, RequestDeliveryError } from "../contract.ts";
import {
  type GrokSucoToolTrust,
  isRecognizedGrokToolCall,
  mergeGrokToolCall,
  normalizeGrokToolCallId,
  type ResolvedGrokToolCall,
  resolveGrokToolCall,
} from "./mapping.ts";
import type {
  GrokPermissionOption,
  GrokRequestPermissionParams,
  GrokRequestPermissionResult,
  GrokToolCallPayload,
} from "./protocol.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

const MAX_REASON_LENGTH = 160;
const MAX_TARGET_SEGMENT_LENGTH = 80;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const EMBEDDED_URL_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>)\]]+/g;
const INLINE_CREDENTIAL_RE =
  /\b(?:Bearer|Basic)\s+\S+|\b(?:ghp|gho|ghu|ghs|github_pat|xai|sk|AKIA)[_-]?[A-Za-z0-9]{8,}/i;
const USERINFO_IN_TEXT_RE = /(?:^|\s)[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s@]+@/;
const QUERY_SECRET_RE =
  /(?:^|[\s?&])(?:token|api[_-]?key|access[_-]?token|secret|password|passwd|auth|authorization|sig|signature)=[^\s&#]+/i;
const GENERIC_MCP_TITLES = new Set(["use_tool", "mcptool", "mcp_tool"]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clipText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  if (limit <= 1) return value.slice(0, Math.max(0, limit));
  let cut = limit - 1;
  const code = value.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return `${value.slice(0, cut)}…`;
}

function cleanSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Strips userinfo, query parameters, and fragments from a URL so approval summaries never expose
 * embedded credentials, API keys, or tokens while keeping scheme + host + path recognizable.
 */
export function sanitizeUrlForApproval(raw: string): string | null {
  const cleaned = cleanSingleLine(raw);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === "file:") {
      return parsed.pathname ? clipText(parsed.pathname, MAX_TARGET_SEGMENT_LENGTH) : null;
    }
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    if (parsed.host) {
      return clipText(`${parsed.protocol}//${parsed.host}${path}`, MAX_TARGET_SEGMENT_LENGTH);
    }
    return path ? clipText(`${parsed.protocol}${path}`, MAX_TARGET_SEGMENT_LENGTH) : null;
  } catch {
    const withoutQuery = cleaned.split(/[?#]/, 1)[0] ?? "";
    const withoutUserinfo = withoutQuery.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]*@/, "$1");
    if (!withoutUserinfo || INLINE_CREDENTIAL_RE.test(withoutUserinfo)) return null;
    return clipText(withoutUserinfo, MAX_TARGET_SEGMENT_LENGTH);
  }
}

function sanitizeSafeTargetValue(
  value: unknown,
  options: { asUrl?: boolean; hashNumber?: boolean } = {},
): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return `${options.hashNumber ? "#" : ""}${String(value)}`;
  }
  if (typeof value !== "string") return null;
  const cleaned = cleanSingleLine(value);
  if (!cleaned) return null;
  if (options.asUrl || URL_SCHEME_RE.test(cleaned)) {
    return sanitizeUrlForApproval(cleaned);
  }
  if (INLINE_CREDENTIAL_RE.test(cleaned) || USERINFO_IN_TEXT_RE.test(cleaned)) return null;
  const formatted = options.hashNumber && /^\d+$/.test(cleaned) ? `#${cleaned}` : cleaned;
  return clipText(formatted, MAX_TARGET_SEGMENT_LENGTH);
}

const MCP_URL_KEYS = ["url", "uri", "href", "endpoint", "base_url", "baseUrl"] as const;
const MCP_PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_path",
  "targetPath",
  "target_file",
  "targetFile",
  "filename",
  "directory",
  "dir",
  "cwd",
  "workdir",
] as const;
const MCP_REPO_KEYS = ["repo", "repository", "project", "project_id", "projectId", "workspace"] as const;
const MCP_OWNER_KEYS = ["owner", "org", "organization", "namespace"] as const;
const MCP_NUMBER_KEYS = ["issue_number", "issueNumber", "pull_number", "pullNumber", "pr", "issue"] as const;
const MCP_TARGET_KEYS = [
  "branch",
  "ref",
  "channel",
  "table",
  "collection",
  "index",
  "bucket",
  "database",
  "db",
  "service",
  "host",
  "hostname",
  "domain",
  "target",
  "resource",
  "title",
  "name",
  "id",
] as const;

function firstSafeField(
  input: Obj,
  keys: readonly string[],
  options?: { asUrl?: boolean; hashNumber?: boolean },
): string | null {
  for (const key of keys) {
    if (!Object.hasOwn(input, key)) continue;
    const val = sanitizeSafeTargetValue(input[key], options);
    if (val) return val;
  }
  return null;
}

/**
 * Extracts a short, safe target summary from an MCP tool's top-level input using a strict allowlist
 * (URLs stripped of userinfo/query/fragment, paths, owner/repo, target names). Never dumps arbitrary parameters.
 */
export function summarizeMcpTarget(input: unknown): string | null {
  if (!isObjectRecord(input)) return null;
  const segments: string[] = [];
  const add = (value: string | null) => {
    if (!value || segments.includes(value) || segments.length >= 2) return;
    segments.push(value);
  };

  const url = firstSafeField(input, MCP_URL_KEYS, { asUrl: true });
  add(url);

  const owner = firstSafeField(input, MCP_OWNER_KEYS);
  const repo = firstSafeField(input, MCP_REPO_KEYS);
  if (owner && repo && !repo.includes("/")) {
    add(clipText(`${owner}/${repo}`, MAX_TARGET_SEGMENT_LENGTH));
  } else {
    add(repo);
  }

  add(firstSafeField(input, MCP_PATH_KEYS));
  add(firstSafeField(input, MCP_NUMBER_KEYS, { hashNumber: true }));
  add(firstSafeField(input, MCP_TARGET_KEYS));

  if (segments.length === 0) return null;
  return clipText(segments.join(" · "), MAX_REASON_LENGTH);
}

/**
 * Sanitizes a free-text `reason`/`title` note used alongside MCP or `other` tool targets:
 * strips userinfo/query/fragment from every embedded URL and rejects text still carrying obvious credentials.
 */
function sanitizeReasonNote(raw: string | null): { text: string; urls: string[] } | null {
  if (!raw) return null;
  const cleaned = cleanSingleLine(raw);
  if (!cleaned) return null;
  const urls: string[] = [];
  let badUrl = false;
  const replaced = cleaned.replace(EMBEDDED_URL_RE, (match) => {
    const safe = sanitizeUrlForApproval(match);
    if (!safe) {
      badUrl = true;
      return "";
    }
    urls.push(safe);
    return safe;
  });
  if (badUrl) return null;
  const normalized = cleanSingleLine(replaced);
  if (!normalized) return null;
  if (
    INLINE_CREDENTIAL_RE.test(normalized) ||
    USERINFO_IN_TEXT_RE.test(normalized) ||
    QUERY_SECRET_RE.test(normalized)
  ) {
    return null;
  }
  return { text: normalized, urls };
}

function combineTargetAndNote(target: string | null, note: string | null): string | null {
  const safeNote = sanitizeReasonNote(note);
  if (target && safeNote) {
    // If `target` is a URL and the note mentions a conflicting URL, prefer only the verified safe target.
    if (URL_SCHEME_RE.test(target) && safeNote.urls.some((u) => u.toLowerCase() !== target.toLowerCase())) {
      return clipText(target, MAX_REASON_LENGTH);
    }
    if (safeNote.text.toLowerCase() === target.toLowerCase()) {
      return clipText(target, MAX_REASON_LENGTH);
    }
    if (safeNote.text.toLowerCase().includes(target.toLowerCase())) {
      return clipText(safeNote.text, MAX_REASON_LENGTH);
    }
    return clipText(`${target} — ${safeNote.text}`, MAX_REASON_LENGTH);
  }
  if (target) return clipText(target, MAX_REASON_LENGTH);
  if (safeNote) return clipText(safeNote.text, MAX_REASON_LENGTH);
  return null;
}

/**
 * Picks an explicit single-use option id matching `kind` (`allow_once` or `reject_once`).
 * Returns `null` when absent — NEVER falls back to `allow_always`, `reject_always`, or a fabricated id.
 */
export function pickGrokSingleOptionId(
  options: readonly GrokPermissionOption[] | undefined,
  kind: "allow_once" | "reject_once",
): string | null {
  if (!Array.isArray(options)) return null;
  for (const option of options) {
    if (option && option.kind === kind && typeof option.optionId === "string" && option.optionId.trim() !== "") {
      return option.optionId;
    }
  }
  return null;
}

/** Rejects a permission prompt using `reject_once` when offered, else `cancelled` (never `reject_always`). */
export function grokRejectOutcome(options: readonly GrokPermissionOption[] | undefined): GrokRequestPermissionResult {
  const rejectOnce = pickGrokSingleOptionId(options, "reject_once");
  return rejectOnce !== null
    ? { outcome: { outcome: "selected", optionId: rejectOnce } }
    : { outcome: { outcome: "cancelled" } };
}

function rejectOutcomeFromOptionId(rejectOnceOptionId: string | null): GrokRequestPermissionResult {
  return rejectOnceOptionId !== null
    ? { outcome: { outcome: "selected", optionId: rejectOnceOptionId } }
    : { outcome: { outcome: "cancelled" } };
}

function grokPermissionReason(params: GrokRequestPermissionParams, tool: ToolCall): string | null {
  const rawExplicit = str(params.reason);
  const explicitReason = rawExplicit ? cleanSingleLine(rawExplicit) || null : null;
  const rawTitleStr = str(params.toolCall?.title);
  const rawTitle = rawTitleStr ? cleanSingleLine(rawTitleStr) || null : null;

  switch (tool.kind) {
    case "command": {
      if (explicitReason) return clipText(explicitReason, MAX_REASON_LENGTH);
      if (tool.title && tool.title.trim() !== "" && tool.title.trim() !== tool.command.trim()) {
        return clipText(cleanSingleLine(tool.title), MAX_REASON_LENGTH);
      }
      if (rawTitle && rawTitle !== tool.command.trim()) return clipText(rawTitle, MAX_REASON_LENGTH);
      return null;
    }
    case "file_change": {
      if (explicitReason) return clipText(explicitReason, MAX_REASON_LENGTH);
      const onlyPath = tool.changes.length === 1 ? tool.changes[0]!.path.trim() : null;
      if (rawTitle && rawTitle !== onlyPath) return clipText(rawTitle, MAX_REASON_LENGTH);
      return null;
    }
    case "mcp": {
      const qualified = `${tool.server}.${tool.tool}`;
      const informativeTitle =
        rawTitle && rawTitle !== qualified && rawTitle !== tool.tool && !GENERIC_MCP_TITLES.has(rawTitle.toLowerCase())
          ? rawTitle
          : null;
      const target = summarizeMcpTarget(tool.input);
      return combineTargetAndNote(target, explicitReason ?? informativeTitle);
    }
    case "web_search": {
      if (explicitReason) return clipText(explicitReason, MAX_REASON_LENGTH);
      if (rawTitle && rawTitle !== tool.query.trim()) return clipText(rawTitle, MAX_REASON_LENGTH);
      return null;
    }
    case "other": {
      // `ApprovalDock` renders only `tool.name` for `other`, so always keep key file/URL/pattern visible
      // even when a generic `params.reason` is supplied.
      const input = obj(tool.input);
      const urlDetail = str(input.url) ? sanitizeUrlForApproval(str(input.url)!) : null;
      const pathDetail = sanitizeSafeTargetValue(input.file_path ?? input.path);
      const patternDetail = sanitizeSafeTargetValue(input.pattern ?? input.query);
      const keyTarget =
        urlDetail ??
        (patternDetail && pathDetail && patternDetail !== pathDetail
          ? clipText(`${patternDetail} (${pathDetail})`, MAX_TARGET_SEGMENT_LENGTH)
          : (pathDetail ?? patternDetail));
      const fallbackTitle = rawTitle && rawTitle !== tool.name ? rawTitle : null;
      return combineTargetAndNote(keyTarget, explicitReason ?? fallbackTitle);
    }
  }
}

/**
 * Builds a Suco `tool_approval` `RuntimeRequest` for a Grok permission callback.
 * Always sets `allowForSession: false` so Grok's permanent `allow_always` option is never offered or used.
 */
export function buildGrokPermissionRequest(
  params: GrokRequestPermissionParams,
  tool: ToolCall,
  effectivePermissionMode: PermissionMode,
): Extract<RuntimeRequest, { kind: "tool_approval" }> {
  return {
    kind: "tool_approval",
    effectivePermissionMode,
    tool,
    reason: grokPermissionReason(params, tool),
    allowForSession: false,
  };
}

export interface GrokPermissionDecisionContext {
  expectedSessionId: string;
  launchMode: PermissionMode;
  modeConfirmed: boolean;
  currentGrant: PermissionMode | null;
  hasActiveTurn: boolean;
  interrupting: boolean;
  closed: boolean;
  sucoServerName?: string | null;
  /** Already-tracked tool call for `toolCall.toolCallId` in the current turn, if any. */
  existingTool?: ToolCall;
  /** Per-turn sticky Suco MCP trust tracked by `GrokSessionMapper` for `toolCall.toolCallId`. */
  sucoToolTrust?: GrokSucoToolTrust;
  /** Records trust and returns the tool with any earlier explicit origin restored for display. */
  onToolObserved?: (
    toolCallId: string,
    mergedTool: ToolCall,
    payload: GrokToolCallPayload,
    resolved: ResolvedGrokToolCall,
  ) => ToolCall;
}

export type GrokPermissionDecision =
  | { action: "allow"; result: GrokRequestPermissionResult }
  | { action: "reject"; result: GrokRequestPermissionResult; markDeclined: boolean }
  | {
      action: "ask_user";
      tool: ToolCall;
      toolCallId: string;
      allowOnceOptionId: string;
      rejectOnceOptionId: string | null;
      request: Extract<RuntimeRequest, { kind: "tool_approval" }>;
    };

/**
 * Evaluates a Grok ACP `session/request_permission` callback across all 5 permission modes.
 * - Cross-session, unconfirmed, closed, inactive, interrupting, tightened/revoked, unknown/bare tool, or
 *   missing `allow_once` requests always fail closed (`reject_once` or `cancelled`).
 * - `plan` rejects every permission request.
 * - `full` auto-approves with `allow_once` only when live grant is still `"full"` and the tool is recognized.
 * - `ask`, `auto`, `review` pre-approve verified per-session Suco MCP tools via `allow_once` (Suco enforces its
 *   own policy) and forward all other recognized tool requests to the user without secondary risk classification.
 */
export function decideGrokPermissionRequest(
  params: GrokRequestPermissionParams,
  ctx: GrokPermissionDecisionContext,
): GrokPermissionDecision {
  const reject = (markDeclined = true): GrokPermissionDecision => ({
    action: "reject",
    markDeclined,
    result: grokRejectOutcome(params.options),
  });

  // Cross-session or missing sessionId: never accept and never mark a local tool call declined.
  if (typeof params.sessionId !== "string" || params.sessionId !== ctx.expectedSessionId) {
    return reject(false);
  }
  if (ctx.closed || ctx.interrupting || !ctx.hasActiveTurn || !ctx.modeConfirmed) {
    return reject();
  }
  if (ctx.launchMode === "plan") {
    return reject();
  }
  if (ctx.currentGrant === null || ctx.currentGrant === "plan" || !atLeastAsStrict(ctx.launchMode, ctx.currentGrant)) {
    return reject();
  }
  if (ctx.launchMode === "full" && ctx.currentGrant !== "full") {
    return reject();
  }
  if (!isObjectRecord(params.toolCall)) {
    return reject();
  }
  const toolCallId = normalizeGrokToolCallId(params.toolCall.toolCallId);
  if (!toolCallId) {
    return reject();
  }
  const payloadResolution = resolveGrokToolCall(params.toolCall, ctx.sucoServerName);
  const resolvedTool = ctx.existingTool
    ? mergeGrokToolCall(ctx.existingTool, params.toolCall, ctx.sucoServerName)
    : payloadResolution.tool;
  const displayTool =
    ctx.onToolObserved?.(toolCallId, resolvedTool, params.toolCall, payloadResolution) ?? resolvedTool;
  if (!isRecognizedGrokToolCall(resolvedTool)) {
    return reject();
  }

  const allowOnce = pickGrokSingleOptionId(params.options, "allow_once");
  if (allowOnce === null) {
    return reject();
  }

  if (ctx.launchMode === "full") {
    return {
      action: "allow",
      result: { outcome: { outcome: "selected", optionId: allowOnce } },
    };
  }

  // Once a `toolCallId` has been disqualified in this turn (e.g. third-party explicit server or conflicting
  // identity), no subsequent prefix-only or sparse permission frame may promote it back to verified Suco MCP.
  const priorConflict =
    ctx.sucoToolTrust === "disqualified" ||
    (ctx.existingTool !== undefined &&
      ((ctx.existingTool.kind !== "mcp" && ctx.existingTool.kind !== "other") ||
        (ctx.existingTool.kind === "mcp" && ctx.existingTool.server !== "suco")));
  const verifiedSuco =
    !priorConflict &&
    Boolean(ctx.sucoServerName) &&
    resolvedTool.kind === "mcp" &&
    resolvedTool.server === "suco" &&
    resolvedTool.tool.trim() !== "" &&
    (payloadResolution.verifiedSucoMcp || (ctx.sucoToolTrust === "verified" && payloadResolution.isSparsePlaceholder));
  if (verifiedSuco) {
    return {
      action: "allow",
      result: { outcome: { outcome: "selected", optionId: allowOnce } },
    };
  }

  return {
    action: "ask_user",
    tool: displayTool,
    toolCallId,
    allowOnceOptionId: allowOnce,
    rejectOnceOptionId: pickGrokSingleOptionId(params.options, "reject_once"),
    request: buildGrokPermissionRequest(params, displayTool, ctx.launchMode),
  };
}

interface PendingApproval {
  requestId: string;
  rpcId: JsonRpcId;
  turnId: string;
  toolCallId: string;
  allowOnceOptionId: string;
  rejectOnceOptionId: string | null;
  resolve: (value: unknown) => void;
  settled: boolean;
}

export interface GrokApprovalControllerOptions {
  sessionId: string;
  emit: (event: HarnessEvent) => void;
  markDeclined: (toolCallId: string | undefined) => void;
  /** Per-process-instance unique token so requestIds never collide across session resumes. */
  instanceId?: string;
}

export interface GrokApprovalHandleContext extends GrokPermissionDecisionContext {
  turnId: string | null;
}

export interface GrokApprovalReplyContext {
  /** Re-evaluated right when the user's answer arrives; must be true to grant `allow_once`. */
  canApprove: (turnId: string) => boolean;
}

/**
 * Owns pending Grok `session/request_permission` callbacks for one runtime process:
 * - Generates request IDs unique across process restarts / session resumes.
 * - Rejects duplicate JSON-RPC request IDs on the same connection without clobbering active entries.
 * - Delivers single-use allow/reject replies via `client.reply`, re-checking live authorization before allowing.
 * - Cancels or declines all pending prompts atomically on interrupt, tightening, mode drift, turn end, fail, or close.
 */
export class GrokApprovalController {
  readonly #sessionId: string;
  readonly #instanceId: string;
  readonly #emit: (event: HarnessEvent) => void;
  readonly #markDeclined: (toolCallId: string | undefined) => void;
  readonly #pending = new Map<string, PendingApproval>();
  readonly #seenRpcIds = new Set<string>();
  #seq = 0;

  constructor(options: GrokApprovalControllerOptions) {
    this.#sessionId = options.sessionId;
    this.#instanceId = options.instanceId ?? randomUUID();
    this.#emit = options.emit;
    this.#markDeclined = options.markDeclined;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  handleRequest(
    rpcId: JsonRpcId,
    params: GrokRequestPermissionParams,
    ctx: GrokApprovalHandleContext,
  ): Promise<unknown> {
    const rpcKey = `${typeof rpcId}:${String(rpcId)}`;
    if (this.#seenRpcIds.has(rpcKey)) {
      return Promise.resolve(grokRejectOutcome(params.options));
    }
    this.#seenRpcIds.add(rpcKey);

    const decision = decideGrokPermissionRequest(params, ctx);
    if (decision.action === "allow") {
      return Promise.resolve(decision.result);
    }
    if (decision.action === "reject") {
      if (decision.markDeclined) {
        const toolCallId = isObjectRecord(params.toolCall)
          ? normalizeGrokToolCallId(params.toolCall.toolCallId)
          : undefined;
        this.#markDeclined(toolCallId);
      }
      return Promise.resolve(decision.result);
    }

    const turnId = ctx.turnId;
    if (!turnId) {
      this.#markDeclined(decision.toolCallId);
      return Promise.resolve(grokRejectOutcome(params.options));
    }

    const requestId = `${this.#sessionId}:${this.#instanceId}:${++this.#seq}`;
    return new Promise<unknown>((resolve) => {
      this.#pending.set(requestId, {
        requestId,
        rpcId,
        turnId,
        toolCallId: decision.toolCallId,
        allowOnceOptionId: decision.allowOnceOptionId,
        rejectOnceOptionId: decision.rejectOnceOptionId,
        resolve,
        settled: false,
      });
      this.#emit({
        type: "request.opened",
        turnId,
        requestId,
        request: decision.request,
      });
    });
  }

  async respond(
    requestId: string,
    answer: RuntimeAnswer,
    ctx: GrokApprovalReplyContext,
    reply: (rpcId: JsonRpcId, result: GrokRequestPermissionResult) => Promise<void>,
  ): Promise<void> {
    const pending = this.#pending.get(requestId);
    if (!pending || pending.settled) {
      throw new RequestDeliveryError("failed", `no open request ${requestId}`);
    }
    pending.settled = true;
    this.#pending.delete(requestId);

    if (answer.kind === "approve") {
      if (answer.scope !== "once") {
        this.#markDeclined(pending.toolCallId);
        await this.#deliver(pending, rejectOutcomeFromOptionId(pending.rejectOnceOptionId), reply).catch(() => {});
        throw new RequestDeliveryError(
          "failed",
          `Grok Build only supports one-time approval (refused scope "${answer.scope}")`,
        );
      }
      if (!ctx.canApprove(pending.turnId)) {
        this.#markDeclined(pending.toolCallId);
        await this.#deliver(pending, rejectOutcomeFromOptionId(pending.rejectOnceOptionId), reply).catch(() => {});
        throw new RequestDeliveryError("failed", `approval for request ${requestId} is no longer valid`);
      }
      await this.#deliver(pending, { outcome: { outcome: "selected", optionId: pending.allowOnceOptionId } }, reply);
      return;
    }

    this.#markDeclined(pending.toolCallId);
    await this.#deliver(pending, rejectOutcomeFromOptionId(pending.rejectOnceOptionId), reply);
  }

  cancelAll(mode: "cancelled" | "declined", options: { emitResolved?: boolean; turnId?: string } = {}): void {
    const emitResolved = options.emitResolved ?? true;
    for (const [requestId, pending] of this.#pending) {
      if (pending.settled) continue;
      if (options.turnId !== undefined && pending.turnId !== options.turnId) continue;
      pending.settled = true;
      this.#pending.delete(requestId);
      if (mode === "declined") {
        this.#markDeclined(pending.toolCallId);
        pending.resolve(rejectOutcomeFromOptionId(pending.rejectOnceOptionId));
      } else {
        pending.resolve({ outcome: { outcome: "cancelled" } } satisfies GrokRequestPermissionResult);
      }
      if (emitResolved) {
        this.#emit({ type: "request.resolved", requestId, status: "cancelled" });
      }
    }
  }

  /** Cancels any pending approval belonging to a tool call that has already terminated on the CLI. */
  cancelForToolCall(toolCallId: string, options: { emitResolved?: boolean } = {}): void {
    const emitResolved = options.emitResolved ?? true;
    for (const [requestId, pending] of this.#pending) {
      if (pending.settled || pending.toolCallId !== toolCallId) continue;
      pending.settled = true;
      this.#pending.delete(requestId);
      pending.resolve({ outcome: { outcome: "cancelled" } } satisfies GrokRequestPermissionResult);
      if (emitResolved) {
        this.#emit({ type: "request.resolved", requestId, status: "cancelled" });
      }
    }
  }

  async #deliver(
    pending: PendingApproval,
    result: GrokRequestPermissionResult,
    reply: (rpcId: JsonRpcId, payload: GrokRequestPermissionResult) => Promise<void>,
  ): Promise<void> {
    try {
      await reply(pending.rpcId, result);
    } finally {
      pending.resolve(ACP_SERVER_REQUEST_HANDLED);
    }
  }
}
