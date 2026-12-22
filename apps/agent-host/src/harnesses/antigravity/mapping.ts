// Pure parsing and mapping for Antigravity CLI outputs and ACP session updates.
import {
  CHECKLIST_EXPLANATION_MAX_LENGTH,
  CHECKLIST_STEP_TITLE_MAX_LENGTH,
  CHECKLIST_STEPS_MAX,
  isWellFormedText,
  RuntimeRequest,
  type ChecklistStep,
  type ChecklistStepStatus,
  type Effort,
  type ModelInfo,
  type NativeCommand,
  type PermissionMode,
  type Plugin,
  type Quota,
  type QuotaWindow,
  type RuntimeAnswer,
  type TokenUsage,
  type ToolCall,
  type ToolCategory,
  type ToolStatus,
  type UserInputOption,
  type UserInputQuestion,
} from "@suco/protocol";
import { extractCommandTitle, inferCommandActions } from "../commandSemantics.ts";
import { type HarnessEvent, tail, type ToolImage, toolImages } from "../contract.ts";
import {
  ACP_ERROR_CODES,
  type AcpAvailableCommand,
  type AcpPermissionModeId,
  type AcpPermissionOption,
  type AcpToolCallPayload,
  type AcpTurnUsage,
  type ElicitationCreateParams,
  type ElicitationCreateResult,
  type RequestPermissionParams,
} from "./protocol.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);

const ANSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "g");

const EFFORT_ORDER: readonly Effort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max|ultra)$/;
const LABEL_EFFORT_SUFFIX_RE = /\s*\((?:Low|Medium|High|XHigh|Extra|Max|Ultra)\)\s*$/i;

const FIVE_HOURS_MINS = 300;
const WEEKLY_MINS = 10_080;

export interface ParsedLoginStatus {
  status: "logged_in" | "not_logged_in" | "unknown";
  loggedIn: boolean;
  label: string | null;
  plan: string | null;
  billing: "subscription" | "api_key" | "third_party" | "unknown";
  rawMessage: string;
}

const NOT_LOGGED_IN_RE =
  /\b(?:not\s+(?:currently\s+)?(?:signed|logged)\s+in|not\s+authenticated|unauthenticated|no\s+(?:signed-in|authenticated)\b|login\s+required|signed\s+out)\b/i;

const SIGNED_IN_AS_RE = /^Signed in as\s+([^\s(]+)(?:\s*\(([^)]+)\))?\.?$/im;
const EXPLICIT_LOGGED_IN_RE =
  /^(?:(?:You are\s+)?(?:signed|logged)\s+in(?:\s+(?:as|via|with)\b.*|\.?)|Authenticated(?:\s+(?:as|via|with)\b.*|\.?))$/im;

/**
 * Parses `agy login --status` output (e.g. `Signed in as user@example.com (Google OAuth).`).
 * Never logs or exposes credentials. Distinguishes explicit signed-in, explicit signed-out, and unknown/error output.
 */
export function parseLoginStatus(stdout: string, stderr = ""): ParsedLoginStatus {
  const combined = `${stdout}\n${stderr}`.replace(ANSI_PATTERN, "").trim();
  if (!combined) {
    return {
      status: "unknown",
      loggedIn: false,
      label: null,
      plan: null,
      billing: "unknown",
      rawMessage: "",
    };
  }
  if (NOT_LOGGED_IN_RE.test(combined)) {
    return {
      status: "not_logged_in",
      loggedIn: false,
      label: null,
      plan: null,
      billing: "unknown",
      rawMessage: combined,
    };
  }
  const signedIn = SIGNED_IN_AS_RE.exec(combined);
  if (signedIn) {
    const label = signedIn[1]?.replace(/\.$/, "").trim() || null;
    const method = signedIn[2]?.trim() ?? "";
    const lowerMethod = method.toLowerCase();
    const billing =
      lowerMethod.includes("oauth") || lowerMethod.includes("google")
        ? "subscription"
        : lowerMethod.includes("api")
          ? "api_key"
          : "unknown";
    return { status: "logged_in", loggedIn: true, label, plan: null, billing, rawMessage: combined };
  }
  if (EXPLICIT_LOGGED_IN_RE.test(combined)) {
    const lower = combined.toLowerCase();
    const billing =
      lower.includes("api key") || lower.includes("api_key")
        ? "api_key"
        : lower.includes("oauth") || lower.includes("google")
          ? "subscription"
          : "unknown";
    return { status: "logged_in", loggedIn: true, label: null, plan: null, billing, rawMessage: combined };
  }
  return {
    status: "unknown",
    loggedIn: false,
    label: null,
    plan: null,
    billing: "unknown",
    rawMessage: combined,
  };
}

/**
 * Parses `agy models` stdout into Suco `ModelInfo[]`.
 * Strictly keeps first-party Gemini models (`id.startsWith("gemini-")`) and never exposes third-party `claude-*` / `gpt-*` models.
 * Aggregates `-low`/`-medium`/`-high`/`-xhigh`/`-max`/`-ultra` suffixes into base models with `efforts[]`.
 */
export function parseModelsOutput(stdout: string): ModelInfo[] {
  const cleaned = stdout.replace(ANSI_PATTERN, "");
  const entries = new Map<
    string,
    {
      id: string;
      label: string;
      efforts: Set<Effort>;
      order: number;
    }
  >();
  let order = 0;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    // Spinner lines may use `\r` before the real row on the same line.
    const segment = rawLine.split("\r").at(-1)?.trim() ?? "";
    if (!segment) continue;
    const match = /^([a-z0-9][a-z0-9._-]*)\s{2,}(.+)$/.exec(segment) ?? /^([a-z0-9][a-z0-9._-]*)\s+(.+)$/.exec(segment);
    if (!match) continue;
    const fullId = match[1]!;
    const rawLabel = match[2]!.trim();
    if (!fullId.startsWith("gemini-")) continue;

    const suffix = EFFORT_SUFFIX_RE.exec(fullId);
    const baseId = suffix ? suffix[1]! : fullId;
    const effort = suffix ? (suffix[2] as Effort) : null;
    const baseLabel = effort ? rawLabel.replace(LABEL_EFFORT_SUFFIX_RE, "").trim() || baseId : rawLabel;

    let item = entries.get(baseId);
    if (!item) {
      item = { id: baseId, label: baseLabel, efforts: new Set<Effort>(), order: order++ };
      entries.set(baseId, item);
    }
    if (effort) item.efforts.add(effort);
  }

  const ordered = [...entries.values()].toSorted((a, b) => a.order - b.order);
  const defaultId = ordered.some((m) => m.id === "gemini-4-neon") ? "gemini-4-neon" : ordered[0]?.id;

  return ordered.map((item) => {
    const efforts = EFFORT_ORDER.filter((e) => item.efforts.has(e));
    // `agy models` does not report a model's default effort; return null honestly and let the registry/middle layer enrich it.
    return {
      id: item.id,
      label: item.label,
      efforts,
      defaultEffort: null,
      speeds: [],
      isDefault: item.id === defaultId,
    };
  });
}

/** Parses `agy plugin list --json` output into Suco `Plugin[]`. */
export function parsePluginsJson(stdout: string): Plugin[] {
  const cleaned = stdout.replace(ANSI_PATTERN, "").trim();
  if (!cleaned) return [];
  const parsed = JSON.parse(cleaned);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(obj(parsed).plugins)
      ? (obj(parsed).plugins as unknown[])
      : [];
  const out: Plugin[] = [];
  for (const raw of list) {
    const item = obj(raw);
    if (item.enabled === false) continue;
    const name = str(item.name) ?? str(item.id);
    if (!name) continue;
    out.push({
      id: str(item.id) ?? name,
      name,
      version: str(item.version),
    });
  }
  return out;
}

function isoToMs(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function clampPercent(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Math.max(0, Math.min(100, rounded));
}

/**
 * Parses `agy usage --json` output into Suco `Quota`.
 * Only maps first-party Gemini buckets (`gemini-5h`, `gemini-weekly`), ignoring 3P buckets.
 */
export function parseUsageJson(stdout: string, now: number): Quota {
  const cleaned = stdout.replace(ANSI_PATTERN, "").trim();
  if (!cleaned) {
    return { state: "unavailable", message: "empty response from agy usage --json", updatedAt: now };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (error) {
    return {
      state: "unavailable",
      message: `invalid JSON from agy usage: ${error instanceof Error ? error.message : String(error)}`,
      updatedAt: now,
    };
  }
  const root = obj(parsed);
  if (root.status && root.status !== "SUCCESS") {
    return {
      state: "unavailable",
      message: str(root.response) ?? `agy usage status: ${String(root.status)}`,
      updatedAt: now,
    };
  }
  const groups = arr(obj(obj(root.command).data).groups);
  const buckets = groups.flatMap((g) => arr(g.buckets));
  const byId = new Map<string, Obj>();
  for (const bucket of buckets) {
    const id = str(bucket.id);
    if (id) byId.set(id, bucket);
  }

  const windows: QuotaWindow[] = [];
  const addWindow = (id: "gemini-5h" | "gemini-weekly", durationMins: number) => {
    const bucket = byId.get(id);
    if (!bucket) return;
    const remaining = num(bucket.remaining_fraction);
    if (remaining === null) return;
    windows.push({
      id,
      durationMins,
      usedPercent: clampPercent((1 - remaining) * 100),
      resetsAt: isoToMs(str(bucket.reset_time)),
      scope: null,
    });
  };

  addWindow("gemini-5h", FIVE_HOURS_MINS);
  addWindow("gemini-weekly", WEEKLY_MINS);

  if (windows.length === 0) {
    return { state: "unavailable", message: "no Gemini quota windows reported by agy usage", updatedAt: now };
  }
  return { state: "ok", plan: null, windows, credits: null, updatedAt: now };
}

/**
 * Suco 5 permission modes → Antigravity ACP modeId.
 * `full` maps to ACP `"default"` (with session-level auto-approval in the permission callback) rather than `"auto"`,
 * because ACP `"auto"` wraps commands in Antigravity's Seatbelt sandbox and blocks `$HOME/.*` binaries such as `rg`.
 */
export function acpModeForPermission(mode: PermissionMode): AcpPermissionModeId {
  switch (mode) {
    case "plan":
      return "plan";
    case "ask":
    case "full":
      return "default";
    case "auto":
      return "accept-edits";
    case "review":
      return "auto";
  }
}

/** Whether an ACP tool call is the native Antigravity `update_steps` checklist tool (matched strictly by exact name). */
export function isChecklistStepToolCall(toolCall: AcpToolCallPayload | null | undefined): boolean {
  return str(toolCall?.name) === "update_steps";
}

/** Whether an ACP tool call is the native Antigravity `ask_question` interactive prompt tool (strict exact name). */
export function isAskQuestionToolCall(toolCall: AcpToolCallPayload | null | undefined): boolean {
  return str(toolCall?.name) === "ask_question";
}

/**
 * Display/deduplication-only matcher for companion `ask_question` tool rows (including title-only frames where ACP
 * omits `name`). NEVER use this for permission decisions — permission checks must strictly use `isAskQuestionToolCall`.
 */
export function isAskQuestionDisplayCall(toolCall: AcpToolCallPayload | null | undefined): boolean {
  if (isAskQuestionToolCall(toolCall)) return true;
  if (str(toolCall?.name) !== null) return false;
  const title = str(toolCall?.title)?.trim().toLowerCase();
  return title === "ask_question" || title === "ask question";
}

/**
 * Picks an explicit single-use `allow_once` option id from ACP permission options.
 * Returns `null` when absent — never falls back to `allow_always`.
 */
export function pickAllowOnceOptionId(options: readonly AcpPermissionOption[] | undefined): string | null {
  return (options ?? []).find((o) => o.kind === "allow_once")?.optionId ?? null;
}

/**
 * Picks an explicit single-use `reject_once` option id from ACP permission options.
 * Returns `null` when absent — never falls back to `reject_always`.
 */
export function pickRejectOnceOptionId(options: readonly AcpPermissionOption[] | undefined): string | null {
  return (options ?? []).find((o) => o.kind === "reject_once")?.optionId ?? null;
}

/**
 * Picks a single-use allow option id for explicit `"once"` user approval without ever escalating to `allow_always`.
 * Returns `null` when ACP supplied options with no single-use allow option.
 */
export function pickSingleAllowOptionId(options: readonly AcpPermissionOption[] | undefined): string | null {
  const list = options ?? [];
  if (list.length === 0) return "allow";
  return (
    list.find((o) => o.kind === "allow_once")?.optionId ??
    list.find((o) => o.optionId === "allow" && !o.kind)?.optionId ??
    null
  );
}

const ANTIGRAVITY_STEP_STATUSES: Record<string, ChecklistStepStatus> = {
  pending: "pending",
  in_progress: "in_progress",
  done: "completed",
  completed: "completed",
  skipped: "skipped",
  failed: "failed",
};

/** Parses raw `update_steps` args into validated checklist steps and explanation, or `null` if malformed. */
export function parseAntigravityChecklist(
  rawArgs: unknown,
): { steps: ChecklistStep[]; explanation: string | null } | null {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return null;
  const input = rawArgs as Obj;
  if (!Array.isArray(input.steps) || input.steps.length > CHECKLIST_STEPS_MAX) return null;
  const steps: ChecklistStep[] = [];
  for (const raw of input.steps) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const entry = raw as Obj;
    const rawTitle = str(entry.title);
    if (rawTitle === null) return null;
    const title = rawTitle.trim();
    if (title.length === 0 || title.length > CHECKLIST_STEP_TITLE_MAX_LENGTH || !isWellFormedText(title)) return null;
    const status = ANTIGRAVITY_STEP_STATUSES[str(entry.status) ?? ""];
    if (!status) return null;
    steps.push({ title, status });
  }
  let explanation: string | null = null;
  if (input.explanation !== undefined && input.explanation !== null) {
    if (typeof input.explanation !== "string") return null;
    const trimmed = input.explanation.trim();
    if (trimmed.length > CHECKLIST_EXPLANATION_MAX_LENGTH || !isWellFormedText(trimmed)) return null;
    explanation = trimmed.length === 0 ? null : trimmed;
  }
  if (steps.length === 0) explanation = null;
  return { steps, explanation };
}

/**
 * Whether an ACP tool call targets Suco's own MCP server, supporting both:
 * 1. `eagerMcpServers: ["suco"]` (`mcp_suco_<tool>`)
 * 2. lazy MCP fallback (`call_mcp_tool` with `ServerName === "suco"`)
 */
export function isSucoMcpToolCall(toolCall: AcpToolCallPayload | null | undefined): boolean {
  if (!toolCall) return false;
  const name = str(toolCall.name) ?? "";
  if (name.startsWith("mcp_suco_")) return true;
  if (name === "call_mcp_tool") {
    const args = obj(toolCall.args ?? toolCall.rawInput);
    return str(args.ServerName) === "suco";
  }
  return false;
}

const READ_ONLY_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "read_resource",
  "list_resources",
  "grep",
  "grep_search",
  "find",
  "find_by_name",
  "glob",
  "list_dir",
  "ls",
  "search_web",
  "web_search",
  "read_url_content",
  "fetch_url",
  "open_page",
]);

const READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think"]);

/** Whether a tool call is purely read-only (safe to ask/allow even under plan mode). */
export function isReadOnlyToolCall(toolCall: AcpToolCallPayload | null | undefined): boolean {
  if (!toolCall) return false;
  const name = str(toolCall.name) ?? "";
  if (READ_ONLY_TOOL_NAMES.has(name)) return true;
  const kind = str(toolCall.kind) ?? "";
  return READ_ONLY_KINDS.has(kind);
}

/**
 * Picks the ACP `optionId` matching the intended decision from `options` by `kind`,
 * falling back cleanly to known ids (`allow` / `deny`) so hard-coded names never break.
 */
export function pickPermissionOptionId(
  options: readonly AcpPermissionOption[] | undefined,
  decision: "allow" | "allow_session" | "deny",
): string {
  const list = options ?? [];
  if (decision === "allow_session") {
    return (
      list.find((o) => o.kind === "allow_always")?.optionId ??
      list.find((o) => o.kind === "allow_once")?.optionId ??
      list.find((o) => o.optionId === "allow")?.optionId ??
      "allow"
    );
  }
  if (decision === "allow") {
    return (
      list.find((o) => o.kind === "allow_once")?.optionId ??
      list.find((o) => o.kind === "allow_always")?.optionId ??
      list.find((o) => o.optionId === "allow")?.optionId ??
      "allow"
    );
  }
  return (
    list.find((o) => o.kind === "reject_once")?.optionId ??
    list.find((o) => o.kind === "reject_always")?.optionId ??
    list.find((o) => o.optionId === "deny")?.optionId ??
    "deny"
  );
}

export function hasSessionAllowOption(options: readonly AcpPermissionOption[] | undefined): boolean {
  return (options ?? []).some((o) => o.kind === "allow_always");
}

/** Recognizes resume-unavailable ACP errors (`-32603` Failed to read session, `-32002` Session not found). */
export function isResumeUnavailableError(code: number, message: string): boolean {
  if (code === ACP_ERROR_CODES.INTERNAL_ERROR && /failed to read session/i.test(message)) return true;
  if (code === ACP_ERROR_CODES.SESSION_NOT_FOUND && /session not found/i.test(message)) return true;
  return false;
}

/** Recognizes ACP authentication-required / expired errors (`-32000`). */
export function isAuthError(code: number, message: string): boolean {
  return code === ACP_ERROR_CODES.AUTH_REQUIRED || /auth|login|unauthenticated|credential/i.test(message);
}

/**
 * Parses ACP `available_commands_update` items into Suco `NativeCommand[]` (with `/` prefix semantics).
 * Returns `null` when the payload is malformed (not an array, or a non-empty array with zero valid entries)
 * so callers can distinguish a valid empty list `[]` from malformed updates without wiping cached commands.
 */
export function parseAvailableCommands(raw: unknown): NativeCommand[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) return [];
  const out: NativeCommand[] = [];
  for (const entry of raw) {
    const cmd = entry as AcpAvailableCommand;
    const rawName = str(cmd?.name)?.trim() ?? "";
    if (!rawName) continue;
    const name = rawName.startsWith("/") ? rawName.slice(1) : rawName;
    if (!name) continue;
    out.push({
      name,
      description: str(cmd?.description) ?? "",
      argumentHint: str(obj(cmd?.input).hint),
      kind: "command",
      source: "antigravity",
    });
  }
  return out.length > 0 ? out : null;
}

function stripToolSummary(input: Obj): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(input)) {
    if (k !== "toolSummary") out[k] = v;
  }
  return out;
}

function extractFilePaths(payload: AcpToolCallPayload, args: Obj): string[] {
  const paths: string[] = [];
  const add = (p: string | null) => {
    if (p && !paths.includes(p)) paths.push(p);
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
  add(str(args.Path) ?? str(args.path) ?? str(args.TargetFile) ?? str(args.file_path));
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

const SUBAGENT_INPUT_BUDGET = 7 * 1024;
const SUBAGENT_BATCH_MAX = 16;

function clipUtf16(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 1) return text.slice(0, Math.max(0, limit));
  let cut = limit - 1;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut--;
  return `${text.slice(0, cut)}…`;
}

/** Filters generic ACP placeholder titles like `"Run invoke_subagent"` so structured `Role`/`Description` wins. */
function nonGenericAgentTitle(raw: string | null, toolName: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.toLowerCase();
  const target = toolName.toLowerCase();
  if (normalized === target || normalized === `run ${target}`) return null;
  return trimmed;
}

/**
 * Keeps Antigravity `invoke_subagent` input safely below Host's 8192-char `capInput()` threshold without losing
 * structured metadata (`TypeName`, `Role`, `Model`, `Description`, `Workspace`) when `Prompt` is very long.
 * Short inputs pass through untouched.
 */
export function capSubagentInput(args: Obj): Obj {
  if ((JSON.stringify(args)?.length ?? 0) <= SUBAGENT_INPUT_BUDGET) return args;

  const compactEntry = (entry: Obj, promptLimit: number): Obj => {
    const out: Obj = {};
    for (const [k, v] of Object.entries(entry)) {
      if ((k === "Prompt" || k === "prompt") && typeof v === "string") {
        if (promptLimit > 0) out[k] = clipUtf16(v, promptLimit);
      } else if (typeof v === "string") {
        out[k] = clipUtf16(v, Math.min(256, Math.max(64, promptLimit)));
      } else if (typeof v === "boolean" || typeof v === "number" || v === null) {
        out[k] = v;
      }
    }
    return out;
  };

  const minimalEntry = (entry: Obj): Obj => {
    const role = str(entry.Role) ?? str(entry.role);
    const model = str(entry.Model) ?? str(entry.model);
    const typeName = str(entry.TypeName) ?? str(entry.typeName);
    return {
      ...(typeName ? { TypeName: clipUtf16(typeName, 64) } : {}),
      ...(role ? { Role: clipUtf16(role, 128) } : {}),
      ...(model ? { Model: clipUtf16(model, 128) } : {}),
    };
  };

  const build = (promptLimit: number): Obj => {
    if (Array.isArray(args.Subagents)) {
      const entries = args.Subagents.slice(0, SUBAGENT_BATCH_MAX).map((e) => compactEntry(obj(e), promptLimit));
      return { Subagents: entries };
    }
    return compactEntry(args, promptLimit);
  };

  for (let limit = 4096; limit >= 64; limit = Math.floor(limit / 2)) {
    const candidate = build(limit);
    if ((JSON.stringify(candidate)?.length ?? 0) <= SUBAGENT_INPUT_BUDGET) return candidate;
  }
  const minimal = build(0);
  if ((JSON.stringify(minimal)?.length ?? 0) <= SUBAGENT_INPUT_BUDGET) return minimal;
  if (Array.isArray(args.Subagents)) {
    return { Subagents: args.Subagents.slice(0, SUBAGENT_BATCH_MAX).map((e) => minimalEntry(obj(e))) };
  }
  return minimalEntry(args);
}

/** Maps an ACP `tool_call` / `tool_call_update` / `request_permission.toolCall` to a normalized Suco `ToolCall`. */
export function mapAcpToolCall(payload: AcpToolCallPayload): ToolCall {
  const name = str(payload.name) ?? "";
  const args = obj(payload.args ?? payload.rawInput);
  const kind = str(payload.kind);

  // Suco eager MCP tools (`mcp_suco_<tool>`)
  if (name.startsWith("mcp_suco_")) {
    return {
      kind: "mcp",
      server: "suco",
      tool: name.slice("mcp_suco_".length),
      input: stripToolSummary(args),
    };
  }
  // Lazy MCP tool invocation (`call_mcp_tool`)
  if (name === "call_mcp_tool") {
    return {
      kind: "mcp",
      server: str(args.ServerName) ?? "",
      tool: str(args.ToolName) ?? "",
      input: args.Arguments ?? null,
    };
  }
  // Shell command execution
  if (
    name === "run_command" ||
    (kind === "execute" && (str(args.CommandLine) !== null || str(args.command) !== null))
  ) {
    const command = str(args.CommandLine) ?? str(args.command) ?? str(payload.title) ?? "";
    const title = extractCommandTitle([str(args.toolSummary), str(payload.title)], command);
    const actions = inferCommandActions(command);
    return {
      kind: "command",
      command,
      cwd: str(args.Cwd) ?? str(args.cwd),
      ...(title ? { title } : {}),
      ...(actions ? { actions } : {}),
    };
  }
  // File edits / writes / deletes
  if (
    name === "edit_file" ||
    name === "write_file" ||
    name === "replace_file_content" ||
    name === "multi_replace_file_content" ||
    name === "delete_file" ||
    kind === "edit" ||
    kind === "delete"
  ) {
    const paths = extractFilePaths(payload, args);
    const diffBlocks = Array.isArray(payload.content) ? payload.content.map(obj).filter((b) => b.type === "diff") : [];
    const changeKindFor = (path: string): "add" | "modify" | "delete" => {
      if (name === "delete_file" || kind === "delete") return "delete";
      const diff = diffBlocks.find((d) => str(d.path) === path);
      if (diff && (diff.oldText === undefined || diff.oldText === null || diff.oldText === "")) return "add";
      if (name === "write_file" && args.Overwrite !== true && args.Append !== true && diffBlocks.length === 0)
        return "add";
      return "modify";
    };
    return {
      kind: "file_change",
      changes: (paths.length > 0 ? paths : [""]).map((path) => ({ path, change: changeKindFor(path) })),
    };
  }
  // File reads
  if (name === "read_file" || name === "view_file") {
    const path = extractFilePaths(payload, args)[0] ?? "";
    return {
      kind: "other",
      name: "Read",
      input: { ...args, ...(path ? { file_path: path } : {}) },
      category: "read",
    };
  }
  // Content search
  if (name === "grep" || name === "grep_search" || name === "ripgrep") {
    const pattern = str(args.Pattern) ?? str(args.pattern) ?? str(args.Query) ?? str(args.query) ?? "";
    return {
      kind: "other",
      name: "Grep",
      input: { ...args, ...(pattern ? { pattern } : {}) },
      category: "search",
    };
  }
  // File search
  if (name === "find" || name === "find_by_name" || name === "glob") {
    const pattern = str(args.Pattern) ?? str(args.pattern) ?? str(args.Glob) ?? "";
    return {
      kind: "other",
      name: "Glob",
      input: { ...args, ...(pattern ? { pattern } : {}) },
      category: "search",
    };
  }
  // Directory listing
  if (name === "list_dir" || name === "ls") {
    const path = str(args.Path) ?? str(args.path) ?? str(args.DirectoryPath) ?? "";
    return {
      kind: "other",
      name: "LS",
      input: { ...args, ...(path ? { path } : {}) },
      category: "list",
    };
  }
  // Web search
  if (name === "search_web" || name === "web_search") {
    return {
      kind: "web_search",
      query: str(args.query) ?? str(args.Query) ?? str(payload.title) ?? "",
    };
  }
  // Web fetch
  if (name === "read_url_content" || name === "fetch_url" || name === "open_page") {
    const url = str(args.url) ?? str(args.Url) ?? "";
    return {
      kind: "other",
      name: "WebFetch",
      input: { ...args, ...(url ? { url } : {}) },
      category: "web",
    };
  }
  // Native subagent / workflow
  if (name === "invoke_subagent" || name === "run_workflow") {
    const title = nonGenericAgentTitle(str(payload.title), name) ?? str(args.Role) ?? str(args.Description);
    return {
      kind: "other",
      name,
      input: name === "invoke_subagent" ? capSubagentInput(args) : args,
      ...(title ? { title } : {}),
      category: "agent",
    };
  }
  const category = categoryFromAcpKind(kind);
  return {
    kind: "other",
    name: name || kind || "tool",
    input: payload.args ?? payload.rawInput ?? null,
    ...(str(payload.title) ? { title: str(payload.title)! } : {}),
    ...(category ? { category } : {}),
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasNonEmptyInput(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value !== "object") return true;
  if (Array.isArray(value)) return value.length > 0;
  return Object.keys(value as Record<string, unknown>).length > 0;
}

/**
 * Merges a partial `tool_call` / `tool_call_update` payload onto an already-open `ToolCall` without degrading
 * structured semantics:
 * - Never downgrades an already structured tool (`command` / `file_change` / `web_search` / `mcp`) into `other`.
 * - For `command`, only replaces `command` / recomputes `actions` when explicit `CommandLine` / `command` arrives
 *   (never letting an incremental `title` or output `content` overwrite the command).
 * - For `other` (including subagents), shallow-merges object inputs so partial updates keep `TypeName` / `Role`.
 */
export function mergeAcpToolCall(existing: ToolCall, payload: AcpToolCallPayload): ToolCall {
  const args = obj(payload.args ?? payload.rawInput);
  const hasArgs = hasNonEmptyInput(payload.args) || hasNonEmptyInput(payload.rawInput);

  switch (existing.kind) {
    case "command": {
      const explicitCommand = str(args.CommandLine) ?? str(args.command);
      const command = explicitCommand !== null && explicitCommand !== "" ? explicitCommand : existing.command;
      const cwd = str(args.Cwd) ?? str(args.cwd) ?? existing.cwd;
      const title = extractCommandTitle([str(args.toolSummary), str(payload.title)], command) ?? existing.title;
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
      const next = mapAcpToolCall(payload);
      return next.kind === "file_change" && next.changes.some((c) => c.path !== "") ? next : existing;
    }
    case "web_search": {
      const query = str(args.query) ?? str(args.Query);
      return query ? { kind: "web_search", query } : existing;
    }
    case "mcp": {
      if (!hasArgs && !str(payload.name)) return existing;
      const next = mapAcpToolCall(payload);
      if (next.kind !== "mcp") return existing;
      return {
        kind: "mcp",
        server: next.server !== "" ? next.server : existing.server,
        tool: next.tool !== "" ? next.tool : existing.tool,
        input: hasNonEmptyInput(next.input) ? next.input : existing.input,
      };
    }
    case "other": {
      const hasUpgradableMeta = hasArgs || Boolean(str(payload.name)) || Boolean(str(payload.kind));
      if (!hasUpgradableMeta && !str(payload.title)) return existing;
      if (hasUpgradableMeta) {
        const next = mapAcpToolCall(payload);
        // Allow an initially unknown/fallback `other` tool to upgrade into a richer structured kind once args arrive.
        if (next.kind !== "other") return next;
        const explicitNextName = str(payload.name)?.trim() || "";
        const mergedName = explicitNextName
          ? next.name && next.name !== "tool"
            ? next.name
            : existing.name
          : existing.name;
        const rawMergedInput =
          isObjectRecord(existing.input) && isObjectRecord(next.input)
            ? { ...existing.input, ...next.input }
            : hasNonEmptyInput(next.input)
              ? next.input
              : existing.input;
        const mergedInput =
          mergedName === "invoke_subagent" && isObjectRecord(rawMergedInput)
            ? capSubagentInput(rawMergedInput)
            : rawMergedInput;
        const isNativeAgentOrWorkflow = mergedName === "invoke_subagent" || mergedName === "run_workflow";
        const nextTitle = isNativeAgentOrWorkflow ? nonGenericAgentTitle(next.title ?? null, mergedName) : next.title;
        const existingTitle = isNativeAgentOrWorkflow
          ? nonGenericAgentTitle(existing.title ?? null, mergedName)
          : existing.title;
        const fallbackTitle =
          isNativeAgentOrWorkflow && isObjectRecord(mergedInput)
            ? (str(mergedInput.Role) ?? str(mergedInput.Description))
            : null;
        const title = nextTitle ?? existingTitle ?? fallbackTitle;
        const category = next.category ?? existing.category;
        return {
          kind: "other",
          name: mergedName,
          input: mergedInput,
          ...(title ? { title } : {}),
          ...(category ? { category } : {}),
        };
      }
      const isNativeAgentOrWorkflow = existing.name === "invoke_subagent" || existing.name === "run_workflow";
      const nextTitle = isNativeAgentOrWorkflow
        ? nonGenericAgentTitle(str(payload.title), existing.name)
        : str(payload.title);
      const title = nextTitle ?? existing.title;
      return title === existing.title ? existing : { ...existing, title };
    }
  }
}

/** Extracts text output (or diff preview) from a completed/failed ACP tool call update. */
export function extractToolOutput(payload: AcpToolCallPayload): string | null {
  const parts: string[] = [];

  if (typeof payload.rawOutput === "string" && payload.rawOutput.trim() !== "") {
    parts.push(payload.rawOutput);
  } else if (payload.rawOutput && typeof payload.rawOutput === "object") {
    const out = obj(payload.rawOutput);
    const text = str(out.output) ?? str(out.error) ?? str(out.message);
    if (text) parts.push(text);
  }

  if (parts.length === 0 && Array.isArray(payload.content)) {
    for (const block of payload.content) {
      const b = obj(block);
      if (b.type === "content") {
        const inner = obj(b.content);
        const text = str(inner.text);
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

/** Extracts images from ACP tool call content blocks. */
export function extractToolImages(payload: AcpToolCallPayload): ToolImage[] {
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

/** Accumulates two ACP `result.usage` payloads (used when concurrent steer splits one turn across multiple prompts). */
export function mergeAcpUsage(prev: AcpTurnUsage | null, next: AcpTurnUsage | null | undefined): AcpTurnUsage | null {
  if (!next) return prev;
  if (!prev) return { ...next };
  return {
    inputTokens: (prev.inputTokens ?? 0) + (next.inputTokens ?? 0),
    outputTokens: (prev.outputTokens ?? 0) + (next.outputTokens ?? 0),
    cachedReadTokens: (prev.cachedReadTokens ?? 0) + (next.cachedReadTokens ?? 0),
    cachedWriteTokens: (prev.cachedWriteTokens ?? 0) + (next.cachedWriteTokens ?? 0),
    thoughtTokens: (prev.thoughtTokens ?? 0) + (next.thoughtTokens ?? 0),
    totalTokens: (prev.totalTokens ?? 0) + (next.totalTokens ?? 0),
  };
}

/**
 * Converts ACP `result.usage` + latest `usage_update` into Suco `TokenUsage`.
 * `cachedReadTokens` is separate from `inputTokens` (so total input = `inputTokens + cachedReadTokens + cachedWriteTokens`),
 * while `thoughtTokens` is already included inside `outputTokens`.
 */
export function toTokenUsage(
  usage: AcpTurnUsage | null,
  context: { used: number; size: number } | null,
): TokenUsage | null {
  if (!usage && !context) return null;
  const uncachedInput = Math.max(0, Math.round(num(usage?.inputTokens) ?? 0));
  const cachedRead = Math.max(0, Math.round(num(usage?.cachedReadTokens) ?? 0));
  const cachedWrite = Math.max(0, Math.round(num(usage?.cachedWriteTokens) ?? 0));
  const outputTokens = Math.max(0, Math.round(num(usage?.outputTokens) ?? 0));
  return {
    inputTokens: uncachedInput + cachedRead + cachedWrite,
    cachedInputTokens: cachedRead,
    outputTokens,
    contextTokens: context ? Math.max(0, Math.round(context.used)) : null,
    contextWindow: context && context.size > 0 ? Math.round(context.size) : null,
  };
}

/** Builds a Suco `RuntimeRequest` for an ACP `session/request_permission` prompt. */
export function permissionRuntimeRequest(params: RequestPermissionParams): RuntimeRequest {
  const tool = mapAcpToolCall(params.toolCall ?? {});
  return {
    kind: "tool_approval",
    tool,
    reason: str(params.reason) ?? str(params.toolCall?.title),
    allowForSession: hasSessionAllowOption(params.options),
  };
}

export interface AntigravityUserInputFieldMeta {
  questionId: string;
  mainKey: string | null;
  otherKey: string | null;
  mode: "single" | "multiple" | "text";
}

export interface AntigravityUserInputMeta {
  fields: AntigravityUserInputFieldMeta[];
}

const NATIVE_QUESTION_KEY_RE = /^q([1-9]\d*)(_other)?$/;
const UNSUPPORTED_SCHEMA_COMBINATORS = [
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependencies",
  "$ref",
  "patternProperties",
] as const;

const isPlainObject = (v: unknown): v is Obj => Boolean(v && typeof v === "object" && !Array.isArray(v));

const ALLOWED_TOP_LEVEL_KEYS = new Set(["$schema", "type", "properties", "required", "title", "description"]);
const ALLOWED_OTHER_KEYS = new Set(["type", "title", "description"]);
const ALLOWED_SINGLE_KEYS = new Set(["type", "title", "description", "oneOf"]);
const ALLOWED_MULTI_KEYS = new Set(["type", "title", "description", "items"]);
const ALLOWED_MULTI_ITEMS_KEYS = new Set(["type", "anyOf"]);
const ALLOWED_OPTION_KEYS = new Set(["const", "title", "description"]);

function hasOnlyAllowedKeys(value: Obj, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined && !allowed.has(key)) return false;
  }
  return true;
}

function parseConstOptions(rawList: unknown): UserInputOption[] | null {
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  const out: UserInputOption[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!isPlainObject(item) || !hasOnlyAllowedKeys(item, ALLOWED_OPTION_KEYS)) return null;
    const id = str(item.const);
    if (!id || seen.has(id)) return null;
    seen.add(id);
    const label = str(item.title) ?? id;
    const desc = str(item.description);
    out.push({ id, label, description: desc && desc.trim() !== "" ? desc : null });
  }
  return out;
}

function tryParseNativeAskQuestion(
  params: ElicitationCreateParams,
): { runtime: Extract<RuntimeRequest, { kind: "user_input" }>; meta: AntigravityUserInputMeta } | null {
  if (params.mode !== "form") return null;
  const schema = params.requestedSchema;
  if (
    !isPlainObject(schema) ||
    schema.type !== "object" ||
    hasUnsupportedTopLevelSchema(schema) ||
    !hasOnlyAllowedKeys(schema, ALLOWED_TOP_LEVEL_KEYS)
  ) {
    return null;
  }
  if (!isPlainObject(schema.properties)) return null;
  const propKeys = Object.keys(schema.properties);
  if (propKeys.length === 0) return null;

  const grouped = new Map<number, { mainKey: string | null; otherKey: string | null }>();
  for (const key of propKeys) {
    const match = NATIVE_QUESTION_KEY_RE.exec(key);
    if (!match) return null;
    const n = Number(match[1]);
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    const isOther = match[2] === "_other";
    const entry = grouped.get(n) ?? { mainKey: null, otherKey: null };
    if (isOther) entry.otherKey = key;
    else entry.mainKey = key;
    grouped.set(n, entry);
  }

  const requiredSet = new Set<string>();
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return null;
    for (const k of schema.required) {
      if (typeof k !== "string" || !Object.hasOwn(schema.properties, k)) return null;
      requiredSet.add(k);
    }
  }
  const indices = [...grouped.keys()].toSorted((a, b) => a - b);
  const questions: UserInputQuestion[] = [];
  const fields: AntigravityUserInputFieldMeta[] = [];

  for (const n of indices) {
    const { mainKey, otherKey } = grouped.get(n)!;
    const main = mainKey ? schema.properties[mainKey] : undefined;
    const other = otherKey ? schema.properties[otherKey] : undefined;

    // Cross-field `required` on a combined `qN` + `qN_other` pair cannot be safely expressed by `user_input`
    // (selecting "other" omits `qN`, and selecting a preset omits `qN_other`), so fall back to generic elicitation.
    if (mainKey && otherKey && (requiredSet.has(mainKey) || requiredSet.has(otherKey))) {
      return null;
    }

    if (other !== undefined) {
      if (!isPlainObject(other) || other.type !== "string" || !hasOnlyAllowedKeys(other, ALLOWED_OTHER_KEYS)) {
        return null;
      }
    }

    if (main !== undefined) {
      if (!isPlainObject(main)) return null;
      if (main.type === "string" && hasOnlyAllowedKeys(main, ALLOWED_SINGLE_KEYS)) {
        const options = parseConstOptions(main.oneOf);
        if (!options) return null;
        const questionId = mainKey!;
        const explicitQuestion = str(main.title) ?? str(main.description);
        questions.push({
          id: questionId,
          header: null,
          question: explicitQuestion ?? `问题 ${n}`,
          ...(explicitQuestion === null ? { questionFallback: { kind: "question_number", number: n } } : {}),
          mode: "single",
          options,
          allowOther: otherKey !== null,
          isSecret: false,
          required: requiredSet.has(questionId),
        });
        fields.push({ questionId, mainKey, otherKey, mode: "single" });
        continue;
      }
      if (
        main.type === "array" &&
        hasOnlyAllowedKeys(main, ALLOWED_MULTI_KEYS) &&
        isPlainObject(main.items) &&
        hasOnlyAllowedKeys(main.items, ALLOWED_MULTI_ITEMS_KEYS) &&
        (main.items.type === undefined || main.items.type === "string")
      ) {
        const options = parseConstOptions(main.items.anyOf);
        if (!options) return null;
        const questionId = mainKey!;
        const explicitQuestion = str(main.title) ?? str(main.description);
        questions.push({
          id: questionId,
          header: null,
          question: explicitQuestion ?? `问题 ${n}`,
          ...(explicitQuestion === null ? { questionFallback: { kind: "question_number", number: n } } : {}),
          mode: "multiple",
          options,
          allowOther: otherKey !== null,
          isSecret: false,
          required: requiredSet.has(questionId),
        });
        fields.push({ questionId, mainKey, otherKey, mode: "multiple" });
        continue;
      }
      return null;
    }

    if (other !== undefined && otherKey !== null) {
      const otherObj = other as Obj;
      const explicitQuestion = str(otherObj.title);
      questions.push({
        id: otherKey,
        header: null,
        question: explicitQuestion || "请输入回复",
        ...(!explicitQuestion ? { questionFallback: { kind: "reply_prompt" } } : {}),
        mode: "text",
        options: [],
        allowOther: false,
        isSecret: false,
        required: requiredSet.has(otherKey),
      });
      fields.push({ questionId: otherKey, mainKey: null, otherKey, mode: "text" });
      continue;
    }

    return null;
  }

  const promptMessage = str(params.message);
  const parsed = RuntimeRequest.safeParse({
    kind: "user_input",
    questions,
    blocking: true,
    promptMessage: promptMessage && promptMessage.trim() !== "" ? promptMessage : null,
  });
  if (!parsed.success || parsed.data.kind !== "user_input") return null;
  return { runtime: parsed.data, meta: { fields } };
}

function hasUnsupportedTopLevelSchema(schema: unknown): boolean {
  if (!isPlainObject(schema)) return false;
  for (const key of UNSUPPORTED_SCHEMA_COMBINATORS) {
    if (schema[key] !== undefined) return true;
  }
  return false;
}

/**
 * Normalizes an Antigravity ACP `elicitation/create` server request:
 * - Native `agy` `ask_question` form (`q1..qN` / `qN_other`) -> `user_input` with encoding metadata.
 * - Any other form or URL elicitation -> generic `elicitation` (keeping `schemaTruncated: false` so storage truncation
 *   and unsupported schema constraints stay distinct; unsupported constraints are rejected by `validateElicitationAnswer`
 *   and flagged as unsupported in the client form).
 */
export function parseAntigravityElicitation(params: ElicitationCreateParams): {
  runtime: RuntimeRequest;
  meta: AntigravityUserInputMeta | null;
} {
  const native = tryParseNativeAskQuestion(params);
  if (native) return native;
  const meta = obj(params._meta);
  const server = str(meta.serverName) ?? str(meta.server) ?? "Antigravity";
  return {
    runtime: {
      kind: "elicitation",
      server,
      message: str(params.message) ?? "",
      schema: params.requestedSchema ?? null,
      schemaTruncated: false,
      url: params.mode === "url" ? str(params.url) : null,
    },
    meta: null,
  };
}

/** Encodes a `user_input` answer back into Antigravity ACP `elicitation/create` result form. */
export function encodeAntigravityUserInputAnswer(
  meta: AntigravityUserInputMeta,
  answer: RuntimeAnswer,
): ElicitationCreateResult {
  if (answer.kind !== "user_input") return { action: "cancel" };
  if (answer.action === "decline") return { action: "decline" };
  if (answer.action === "cancel") return { action: "cancel" };

  const content: Record<string, unknown> = {};
  for (const field of meta.fields) {
    if (!Object.hasOwn(answer.answers, field.questionId)) continue;
    const entry = answer.answers[field.questionId];
    if (!entry) continue;
    const hasText = entry.text !== null && entry.text.trim() !== "";
    if (field.mode === "single") {
      if (entry.optionIds.length === 1 && field.mainKey) {
        content[field.mainKey] = entry.optionIds[0];
      } else if (hasText && field.otherKey) {
        // Omit `qN` when answering via `qN_other` so an empty string never violates `oneOf`.
        content[field.otherKey] = entry.text;
      }
    } else if (field.mode === "multiple") {
      if (entry.optionIds.length > 0 && field.mainKey) {
        content[field.mainKey] = [...entry.optionIds];
      }
      if (hasText && field.otherKey) {
        content[field.otherKey] = entry.text;
      }
    } else if (field.mode === "text") {
      if (hasText && field.otherKey) {
        content[field.otherKey] = entry.text;
      }
    }
  }
  return { action: "accept", content };
}

/** Encodes a generic `elicitation` answer for Antigravity ACP `elicitation/create`. */
export function encodeAntigravityGenericElicitationAnswer(answer: RuntimeAnswer): ElicitationCreateResult {
  if (answer.kind === "elicitation") {
    if (answer.action === "accept") return { action: "accept", content: answer.content ?? {} };
    return { action: answer.action };
  }
  return { action: "cancel" };
}

interface ActiveTextBlock {
  itemId: string;
  text: string;
}

/**
 * Per-session ACP `session/update` → Suco `HarnessEvent` state machine.
 * Splits assistant text chunks by `messageId` (and on `tool_call` boundaries) so pre-tool progress and
 * post-tool final answers are stored as separate assistant message items.
 */
export class AntigravitySessionMapper {
  readonly #log: ((...parts: unknown[]) => void) | undefined;
  #turnId: string | null = null;
  #messageCounter = 0;
  #activeMessage: ActiveTextBlock | null = null;
  #activeThought: ActiveTextBlock | null = null;
  readonly #openTools = new Map<string, ToolCall>();
  readonly #declinedTools = new Set<string>();
  /** Intercepted native `update_steps` calls in this turn: first-seen seq, latest args, and whether still open. */
  readonly #stepCalls = new Map<string, { seq: number; args: unknown; open: boolean }>();
  /** Tool call ids deduplicated from timeline / stripped of provider echo (`ask_question` UI correlation only). */
  readonly #questionCalls = new Map<string, { open: boolean }>();
  /** Tool call ids strictly verified by exact native tool `name === "ask_question"` (used for permission checks). */
  readonly #verifiedQuestionCalls = new Set<string>();
  #stepCallSeq = 0;
  #lastCommittedStepSeq = 0;
  #latestContext: { used: number; size: number } | null = null;
  #availableCommands: NativeCommand[] | null = null;
  #interrupting = false;

  constructor(log?: (...parts: unknown[]) => void) {
    this.#log = log;
  }

  get turnId(): string | null {
    return this.#turnId;
  }

  get availableCommands(): NativeCommand[] | null {
    return this.#availableCommands;
  }

  /** Tool call ids currently in progress in this turn (used to distinguish pre-steer tool completions from new steer work). */
  get openToolIds(): ReadonlySet<string> {
    const ids = new Set(this.#openTools.keys());
    for (const [id, entry] of this.#stepCalls.entries()) {
      if (entry.open) ids.add(id);
    }
    for (const [id, entry] of this.#questionCalls.entries()) {
      if (entry.open) ids.add(id);
    }
    return ids;
  }

  /** Registers a strictly verified native `ask_question` call (exact `name === "ask_question"`). */
  registerVerifiedQuestionCall(toolCallId: string | undefined): void {
    if (!this.#turnId || !toolCallId) return;
    this.#verifiedQuestionCalls.add(toolCallId);
    this.registerQuestionDedup(toolCallId);
  }

  /** Registers an `ask_question` toolCallId for timeline deduplication & output suppression only (never for auth). */
  registerQuestionDedup(toolCallId: string | undefined): void {
    if (!this.#turnId || !toolCallId) return;
    if (!this.#questionCalls.has(toolCallId)) {
      this.#questionCalls.set(toolCallId, { open: true });
    }
  }

  /** Whether `toolCallId` was strictly verified as native `name === "ask_question"` in this turn (safe for auth). */
  isVerifiedQuestionToolCall(toolCallId: string | undefined): boolean {
    return Boolean(toolCallId && this.#verifiedQuestionCalls.has(toolCallId));
  }

  /** Registers an intercepted `update_steps` call (e.g. when permission arrives before `tool_call`). */
  registerStepCall(toolCallId: string | undefined, rawArgs?: unknown): void {
    if (!this.#turnId || !toolCallId) return;
    const existing = this.#stepCalls.get(toolCallId);
    if (existing) {
      if (rawArgs !== undefined) existing.args = rawArgs;
      return;
    }
    this.#stepCalls.set(toolCallId, { seq: ++this.#stepCallSeq, args: rawArgs, open: true });
  }

  /** Whether `toolCallId` was recognized as a native `update_steps` call in this turn. */
  isStepToolCall(toolCallId: string | undefined): boolean {
    return Boolean(toolCallId && this.#stepCalls.has(toolCallId));
  }

  startTurn(turnId: string, inputId: string): HarnessEvent[] {
    this.#turnId = turnId;
    this.#messageCounter = 0;
    this.#activeMessage = null;
    this.#activeThought = null;
    this.#openTools.clear();
    this.#declinedTools.clear();
    this.#stepCalls.clear();
    this.#questionCalls.clear();
    this.#verifiedQuestionCalls.clear();
    this.#stepCallSeq = 0;
    this.#lastCommittedStepSeq = 0;
    this.#interrupting = false;
    return [{ type: "turn.started", turnId, inputIds: [inputId] }];
  }

  markInterrupting(): void {
    this.#interrupting = true;
  }

  markDeclined(toolCallId: string | undefined): void {
    if (toolCallId) this.#declinedTools.add(toolCallId);
  }

  /** Maps one `session/update` notification `params.update` payload. */
  mapUpdate(rawUpdate: unknown): HarnessEvent[] {
    const update = obj(rawUpdate);
    const kind = str(update.sessionUpdate);
    if (!kind) return [];

    if (kind === "available_commands_update") {
      const parsed = parseAvailableCommands(update.availableCommands);
      if (parsed !== null) {
        this.#availableCommands = parsed;
        return [{ type: "commands.updated", names: parsed.map((command) => command.name) }];
      }
      return [];
    }

    if (kind === "usage_update") {
      const used = num(update.used);
      const size = num(update.size);
      if (used !== null && size !== null && size > 0) {
        this.#latestContext = { used, size };
      }
      return [];
    }

    const turnId = this.#turnId;
    if (!turnId) return [];

    switch (kind) {
      case "agent_message_chunk": {
        const text = str(obj(update.content).text);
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
        const text = str(obj(update.content).text);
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
        const payload = update as AcpToolCallPayload;
        const itemId = str(payload.toolCallId);
        if (!itemId) return [];
        const events: HarnessEvent[] = [];
        this.#flushThought(turnId, events);
        this.#flushMessage(turnId, events);
        if (isChecklistStepToolCall(payload) || this.#stepCalls.has(itemId)) {
          this.#handleStepCall(turnId, itemId, payload, events);
          return events;
        }
        if (isAskQuestionToolCall(payload)) {
          this.#verifiedQuestionCalls.add(itemId);
        }
        if (isAskQuestionDisplayCall(payload) || this.#questionCalls.has(itemId)) {
          this.#handleQuestionCall(turnId, itemId, payload, events);
          return events;
        }
        const existing = this.#openTools.get(itemId);
        const tool = existing ? mergeAcpToolCall(existing, payload) : mapAcpToolCall(payload);
        if (!existing) {
          this.#openTools.set(itemId, tool);
          events.push({ type: "tool.started", turnId, itemId, tool });
        } else {
          this.#openTools.set(itemId, tool);
        }
        const status = str(payload.status);
        if (status === "completed" || status === "failed" || status === "cancelled") {
          events.push(...this.#completeTool(turnId, itemId, payload, tool, status));
        }
        return events;
      }

      case "tool_call_update": {
        const payload = update as AcpToolCallPayload;
        const itemId = str(payload.toolCallId);
        if (!itemId) return [];
        const events: HarnessEvent[] = [];
        if (isChecklistStepToolCall(payload) || this.#stepCalls.has(itemId)) {
          if (!this.#stepCalls.has(itemId)) {
            this.#flushThought(turnId, events);
            this.#flushMessage(turnId, events);
          }
          this.#handleStepCall(turnId, itemId, payload, events);
          return events;
        }
        if (isAskQuestionToolCall(payload)) {
          this.#verifiedQuestionCalls.add(itemId);
        }
        if (isAskQuestionDisplayCall(payload) || this.#questionCalls.has(itemId)) {
          if (!this.#questionCalls.has(itemId)) {
            this.#flushThought(turnId, events);
            this.#flushMessage(turnId, events);
          }
          this.#handleQuestionCall(turnId, itemId, payload, events);
          return events;
        }
        const existing = this.#openTools.get(itemId);
        const hasToolMeta = Boolean(str(payload.name) || str(payload.kind) || payload.args || payload.rawInput);
        const tool = existing ? mergeAcpToolCall(existing, payload) : hasToolMeta ? mapAcpToolCall(payload) : undefined;
        if (!tool) return [];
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
    usage: AcpTurnUsage | null,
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
    this.#declinedTools.clear();
    this.#stepCalls.clear();
    this.#questionCalls.clear();
    this.#verifiedQuestionCalls.clear();
    this.#stepCallSeq = 0;
    this.#lastCommittedStepSeq = 0;
    events.push({
      type: "turn.completed",
      turnId,
      status,
      error,
      usage: toTokenUsage(usage, this.#latestContext),
    });
    this.#turnId = null;
    this.#interrupting = false;
    return events;
  }

  #handleQuestionCall(turnId: string, itemId: string, payload: AcpToolCallPayload, events: HarnessEvent[]): void {
    let entry = this.#questionCalls.get(itemId);
    if (!entry) {
      entry = { open: true };
      this.#questionCalls.set(itemId, entry);
    }
    const status = str(payload.status);
    if (status === "completed" || status === "failed" || status === "cancelled") {
      entry.open = false;
      this.#declinedTools.delete(itemId);
      // If a generic tool row was already opened before native elicitation correlated `itemId`, close it cleanly
      // with `output: null` (never persisting any echoed provider output) so no dangling spinner remains.
      const existing = this.#openTools.get(itemId);
      if (existing) {
        this.#openTools.delete(itemId);
        events.push({
          type: "tool.completed",
          turnId,
          itemId,
          tool: existing,
          status: status === "failed" ? "failed" : status === "cancelled" ? "interrupted" : "completed",
          output: null,
        });
      }
    }
  }

  #handleStepCall(turnId: string, itemId: string, payload: AcpToolCallPayload, events: HarnessEvent[]): void {
    const rawArgs = payload.args !== undefined ? payload.args : payload.rawInput;
    let entry = this.#stepCalls.get(itemId);
    if (!entry) {
      entry = { seq: ++this.#stepCallSeq, args: rawArgs, open: true };
      this.#stepCalls.set(itemId, entry);
    } else if (rawArgs !== undefined) {
      entry.args = rawArgs;
    }
    const status = str(payload.status);
    if (status === "completed" || status === "failed" || status === "cancelled") {
      entry.open = false;
      this.#declinedTools.delete(itemId);
      if (status !== "completed") return;
      const parsed = parseAntigravityChecklist(entry.args);
      if (!parsed) {
        this.#log?.(`antigravity: dropping malformed update_steps payload for ${itemId}`);
        return;
      }
      if (entry.seq <= this.#lastCommittedStepSeq) return;
      this.#lastCommittedStepSeq = entry.seq;
      events.push({
        type: "checklist.updated",
        turnId,
        steps: parsed.steps,
        explanation: parsed.explanation,
      });
    }
  }

  #completeTool(
    turnId: string,
    itemId: string,
    payload: AcpToolCallPayload,
    tool: ToolCall,
    rawStatus: string,
  ): HarnessEvent[] {
    this.#openTools.delete(itemId);
    const declined = this.#declinedTools.delete(itemId);
    const exitCode =
      payload.rawOutput && typeof payload.rawOutput === "object" ? num(obj(payload.rawOutput).exit_code) : null;
    let status: ToolStatus;
    if (declined) {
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
    const images = extractToolImages(payload);
    return [
      {
        type: "tool.completed",
        turnId,
        itemId,
        tool,
        status,
        output: extractToolOutput(payload),
        ...(images.length > 0 ? { images } : {}),
      },
    ];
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
