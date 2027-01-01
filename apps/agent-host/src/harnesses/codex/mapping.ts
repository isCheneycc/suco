import {
  CHECKLIST_EXPLANATION_MAX_LENGTH,
  CHECKLIST_STEP_TITLE_MAX_LENGTH,
  CHECKLIST_STEPS_MAX,
  cutText,
  formatHostTurnError,
  HOST_TURN_ERROR_CODES,
  isWellFormedText,
  MessageQuestions,
  RuntimeRequest,
  type AssistantMessagePhase,
  type ChecklistStep,
  type ChecklistStepStatus,
  type GoalStatus,
  type McpServer,
  type MessageQuestion,
  type TokenUsage,
  type ToolCall,
  type ToolStatus,
  type UserInputQuestion,
  USER_INPUT_QUESTIONS_MAX,
} from "@suco/protocol";
import { type CodexCollabPayload, unwrapShellCommand } from "@suco/shared";
import {
  type HarnessEvent,
  type HarnessGoal,
  type ReadOnlyCommandAction,
  tail,
  TOOL_STRUCTURED_INPUT_BUDGET,
  type ToolImage,
  toolImages,
} from "../contract.ts";
import type {
  CodexToolItem,
  CodexToolItemType,
  CollabAgentToolCallStatus,
  CommandExecutionStatus,
  McpToolCallStatus,
  Notification,
  PatchApplyStatus,
  ServerRequest,
} from "./protocol.ts";

/** Official codex 0.177.1 TUI non-blocking request timeout: 60s grace + 60s countdown. */
export const CODEX_NON_BLOCKING_TIMEOUT_MS = 120_000;

// Codex app-server notifications → normalized events, per thread.
// Pure apart from the state it keeps for one thread, so recorded frames can drive it in tests.

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

const CODEX_NETWORK_ERROR_VARIANTS = new Set([
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
]);

const isRecord = (v: unknown): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Matches direct Codex 0.180.0 network `codexErrorInfo` object variants only when no HTTP status code is set. */
function isDirectCodexNetworkError(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  const keys = Object.keys(raw);
  if (keys.length !== 1 || !CODEX_NETWORK_ERROR_VARIANTS.has(keys[0]!)) return false;
  const payload = raw[keys[0]!];
  return isRecord(payload) && (payload.httpStatusCode === undefined || payload.httpStatusCode === null);
}

const FILE_CHANGE_KINDS = new Set(["add", "modify", "delete", "rename"]);
const EMPTY_APPROVAL_SCHEMA_KEYS = new Set([
  "$schema",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "title",
  "description",
]);

function isEmptyApprovalSchema(schema: unknown): boolean {
  if (schema === undefined || schema === null) return true;
  if (typeof schema !== "object" || Array.isArray(schema)) return false;
  const s = schema as Obj;
  for (const key of Object.keys(s)) {
    if (!EMPTY_APPROVAL_SCHEMA_KEYS.has(key)) return false;
  }
  if (s.type !== undefined && s.type !== "object") return false;
  if (s.properties !== undefined) {
    if (!s.properties || typeof s.properties !== "object" || Array.isArray(s.properties)) return false;
    if (Object.keys(s.properties).length > 0) return false;
  }
  if (s.required !== undefined) {
    if (!Array.isArray(s.required) || s.required.length > 0) return false;
  }
  if (s.additionalProperties !== undefined && s.additionalProperties !== false) return false;
  return true;
}

function isPlainMcpToolApproval(p: Obj): boolean {
  if (obj(p._meta).codex_approval_kind !== "mcp_tool_call") return false;
  // Never treat URL / non-form modes, explicit URLs, or schemas requesting user input as a plain tool approval.
  if (p.mode !== undefined && p.mode !== null && p.mode !== "form") return false;
  if (p.url !== undefined && p.url !== null && p.url !== "") return false;
  return isEmptyApprovalSchema(p.requestedSchema);
}

/**
 * Codex agent calls are stored with their agents' states, which the overview reads, under the stored input's limit
 * (`TOOL_INPUT_LIMIT`, 8 KiB: past it the input becomes a text preview and the states are lost). Every agent's id and
 * status are kept first; the prompt and the state messages share what is left, cut until the whole input, as JSON,
 * fits within `TOOL_STRUCTURED_INPUT_BUDGET`.
 */
const MAX_AGENTS = 64;

function clip(text: string | null, limit: number): string | null {
  if (text === null || text.length <= limit) return text;
  return limit <= 1 ? null : cutText(text, limit, "…");
}

export function collabInput(item: Obj): CodexCollabPayload {
  const states = Object.entries(obj(item.agentsStates))
    .slice(0, MAX_AGENTS)
    .map(([id, state]) => ({ id, status: str(obj(state).status), message: str(obj(state).message) }));
  const receivers = (Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [])
    .filter((id): id is string => typeof id === "string")
    .slice(0, MAX_AGENTS);
  const reasoningEffort = str(item.reasoningEffort);
  const eventAt = num(item.completedAtMs) ?? num(item.startedAtMs);
  const build = (limit: number): CodexCollabPayload => ({
    prompt: clip(str(item.prompt), limit),
    model: str(item.model),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(eventAt !== null && eventAt > 0 ? { eventAt } : {}),
    receiverThreadIds: receivers,
    agentsStates: Object.fromEntries(states.map((s) => [s.id, { status: s.status, message: clip(s.message, limit) }])),
  });
  for (let limit = 1000; limit > 1; limit = Math.floor(limit / 2)) {
    const input = build(limit);
    if (JSON.stringify(input).length <= TOOL_STRUCTURED_INPUT_BUDGET) return input;
  }
  return build(0);
}

const SUBAGENT_ACTIVITY_STATUS: Record<string, string> = {
  started: "running",
  completed: "completed",
  interrupted: "interrupted",
};

/**
 * Normalizes Codex 0.179+ `subAgentActivity` items into the same `CodexCollabPayload` shape that the overview
 * reads (`receiverThreadIds`, `agentsStates`, `model`, `reasoningEffort`, `agentPath`, and optional `eventAt`).
 * Note: `interacted` is shared by both queued `send_message` (which does not wake an idle agent) and `followup_task`,
 * so it deliberately leaves `agentsStates` empty rather than fabricating `running`.
 */
export function subAgentActivityInput(item: Obj): CodexCollabPayload {
  const kind = str(item.kind) ?? "unknown";
  const agentThreadId = str(item.agentThreadId);
  const agentPath = str(item.agentPath);
  const model = str(item.model);
  const reasoningEffort = str(item.reasoningEffort);
  const eventAt = num(item.completedAtMs) ?? num(item.startedAtMs);
  const status = SUBAGENT_ACTIVITY_STATUS[kind] ?? null;
  return {
    prompt: null,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(agentPath ? { agentPath } : {}),
    ...(eventAt !== null && eventAt > 0 ? { eventAt } : {}),
    receiverThreadIds: agentThreadId ? [agentThreadId] : [],
    agentsStates: agentThreadId && status ? { [agentThreadId]: { status, message: null } } : {},
  };
}

const isActionObject = (v: unknown): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * Normalizes pure read-only Codex `commandActions` into provider-agnostic `ReadOnlyCommandAction[]`.
 * Returns `undefined` when absent, empty, or containing any non-object, `unknown`, or unrecognized entry so a mixed
 * command is never downgraded into a misleading read-only subset.
 */
function commandActionsOf(raw: unknown): ReadOnlyCommandAction[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ReadOnlyCommandAction[] = [];
  for (const entry of raw) {
    if (!isActionObject(entry)) return undefined;
    switch (str(entry.type)) {
      case "read": {
        const path = str(entry.path) ?? "";
        const name =
          str(entry.name) ??
          (path
            .split(/[\\/]+/)
            .filter(Boolean)
            .at(-1) ||
            path);
        out.push({ type: "read", name, path });
        break;
      }
      case "listFiles":
        out.push({ type: "list", path: str(entry.path) });
        break;
      case "search":
        out.push({ type: "search", query: str(entry.query), path: str(entry.path) });
        break;
      case "unknown":
      default:
        return undefined;
    }
  }
  return out;
}

/**
 * Builds a normalized `command` tool call for both `commandExecution` items and approval requests.
 * Promotes a lone `unknown` action's command when the primary command is empty (including wrapped empty shells such
 * as `/bin/zsh -lc ''`), and omits `actions` whenever the array is empty, mixed, or contains non-read-only entries.
 */
function commandToolOf(
  rawCommand: unknown,
  rawCwd: unknown,
  rawActions: unknown,
): Extract<ToolCall, { kind: "command" }> {
  const primary = str(rawCommand) ?? "";
  const cwd = str(rawCwd);
  if (
    Array.isArray(rawActions) &&
    rawActions.length === 1 &&
    isActionObject(rawActions[0]) &&
    str(rawActions[0].type) === "unknown" &&
    unwrapShellCommand(primary) === ""
  ) {
    const fallbackCmd = str(rawActions[0].command) ?? "";
    if (unwrapShellCommand(fallbackCmd) !== "") {
      return { kind: "command", command: fallbackCmd, cwd };
    }
  }
  const actions = commandActionsOf(rawActions);
  return {
    kind: "command",
    command: primary,
    cwd,
    ...(actions ? { actions } : {}),
  };
}

/** Normalizes Codex `agentMessage.phase` into Suco's `AssistantMessagePhase`, omitting unrecognized values. */
export function agentMessagePhaseOf(raw: unknown): AssistantMessagePhase | undefined {
  const phase = str(raw);
  if (phase === "commentary") return "commentary";
  if (phase === "final_answer") return "final";
  return undefined;
}

/**
 * Validates Codex 0.180+ async `agentMessage.questions` into neutral `MessageQuestion[]`.
 * Only normalizes Codex-native wire differences (`delivery === "async"`, rejecting `isSecret`,
 * rejecting explicit empty `options: []` while mapping `null`/`undefined` to `[]`) and delegates
 * all structural/length/Unicode/byte-budget constraints to `MessageQuestions.safeParse`.
 */
export function parseCodexMessageQuestions(
  item: Obj,
  log?: (...parts: unknown[]) => void,
  threadId?: string,
): MessageQuestion[] | undefined {
  if (item.questions === undefined || item.questions === null) return undefined;
  const drop = (reason: string): undefined => {
    log?.(`codex thread ${threadId ?? "?"}: dropping agentMessage.questions (${reason})`);
    return undefined;
  };
  if (item.delivery !== "async") return drop(`delivery is "${String(item.delivery)}", expected "async"`);
  if (!Array.isArray(item.questions)) return drop("questions must be an array");
  const normalized: unknown[] = [];
  for (const rawQ of item.questions) {
    if (!rawQ || typeof rawQ !== "object" || Array.isArray(rawQ)) return drop("question entry is not an object");
    const q = rawQ as Obj;
    if (q.isSecret === true) return drop("secret questions are not supported on message questions");
    if (Array.isArray(q.options) && q.options.length === 0) {
      return drop("question options must be null or a non-empty array");
    }
    normalized.push({
      title: q.title,
      options: q.options === undefined || q.options === null ? [] : q.options,
    });
  }
  const parsed = MessageQuestions.safeParse(normalized);
  if (!parsed.success) return drop(parsed.error.message);
  return parsed.data;
}

type CodexToolItemOf<T extends CodexToolItemType> = Extract<CodexToolItem, { type: T }>;
type CodexStandardItemStatus =
  | CommandExecutionStatus
  | PatchApplyStatus
  | McpToolCallStatus
  | CollabAgentToolCallStatus;

export interface CodexToolStatusContext {
  readonly log?: (...parts: unknown[]) => void;
  readonly threadId?: string;
}

/**
 * Complete anti-corruption codec for one Codex `ThreadItem` tool variant.
 * Keeping `toTool`, `toStatus`, `toOutput`, and `toImages` together per variant prevents adding a new tool
 * variant without declaring its terminal status semantics.
 */
export interface CodexToolCodec<T extends CodexToolItemType> {
  readonly toTool: (item: CodexToolItemOf<T>) => ToolCall;
  readonly toStatus: (item: CodexToolItemOf<T>, ctx?: CodexToolStatusContext) => ToolStatus;
  readonly toOutput?: (item: CodexToolItemOf<T>, streamed: string) => string | null;
  readonly toImages?: (item: CodexToolItemOf<T>) => ToolImage[];
}

export type CodexToolCodecRegistry = {
  readonly [K in CodexToolItemType]: CodexToolCodec<K>;
};

function parseCodexStatus(rawStatus: unknown): ToolStatus | null {
  switch (str(rawStatus)) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "declined":
      return "declined";
    case "inProgress":
    case "interrupted":
      return "interrupted";
    default:
      return null;
  }
}

function mapCodexStatus(
  itemType: CodexToolItemType,
  rawStatus: CodexStandardItemStatus | undefined,
  ctx?: CodexToolStatusContext,
): ToolStatus {
  const parsed = parseCodexStatus(rawStatus);
  if (parsed !== null) return parsed;
  ctx?.log?.(`codex thread ${ctx.threadId ?? "?"}: unexpected ${itemType} completion status "${String(rawStatus)}"`);
  return "interrupted";
}

/** Single registry defining how every supported Codex tool item maps across `item/started` and `item/completed`. */
export const CODEX_TOOL_CODECS: CodexToolCodecRegistry = {
  commandExecution: {
    toTool(item) {
      return commandToolOf(item.command, item.cwd, item.commandActions);
    },
    toStatus(item, ctx) {
      const parsed = parseCodexStatus(item.status);
      const exitCode = num(item.exitCode);
      if (parsed === "completed") {
        return exitCode !== null && exitCode !== 0 ? "failed" : "completed";
      }
      if (parsed !== null) return parsed;
      ctx?.log?.(
        `codex thread ${ctx.threadId ?? "?"}: unexpected commandExecution completion status "${String(item.status)}"`,
      );
      return exitCode !== null && exitCode !== 0 ? "failed" : "interrupted";
    },
    toOutput(item, streamed) {
      const text = str(item.aggregatedOutput) ?? streamed;
      return text ? tail(text) : null;
    },
  },
  fileChange: {
    toTool(item) {
      const changes = Array.isArray(item.changes) ? item.changes.map(obj) : [];
      return {
        kind: "file_change",
        changes: changes.map((c) => {
          const kind = str(obj(c.kind).type) ?? str(c.kind) ?? "modify";
          return { path: str(c.path) ?? "", change: (FILE_CHANGE_KINDS.has(kind) ? kind : "modify") as never };
        }),
      };
    },
    toStatus(item, ctx) {
      return mapCodexStatus("fileChange", item.status, ctx);
    },
  },
  mcpToolCall: {
    toTool(item) {
      return { kind: "mcp", server: str(item.server) ?? "", tool: str(item.tool) ?? "", input: item.arguments ?? null };
    },
    toStatus(item, ctx) {
      const parsed = parseCodexStatus(item.status);
      if (parsed !== null) return parsed;
      ctx?.log?.(
        `codex thread ${ctx.threadId ?? "?"}: unexpected mcpToolCall completion status "${String(item.status)}"`,
      );
      return item.error ? "failed" : "interrupted";
    },
    toOutput(item) {
      const error = item.error ? JSON.stringify(item.error) : null;
      const content = Array.isArray(obj(item.result).content) ? (obj(item.result).content as unknown[]).map(obj) : [];
      const text = content.flatMap((c) => str(c.text) ?? []).join("\n");
      return tail(error ?? text) || null;
    },
    toImages(item) {
      return toolImages(obj(item.result).content);
    },
  },
  webSearch: {
    toTool(item) {
      const action = obj(item.action);
      if (action.type === "openPage") {
        const url = str(action.url) ?? str(item.query) ?? "";
        return { kind: "other", name: "open_page", input: { url }, category: "web" };
      }
      if (action.type === "findInPage") {
        const url = str(action.url) ?? "";
        const pattern = str(action.pattern) ?? "";
        return { kind: "other", name: "find_in_page", input: { url, pattern }, category: "web" };
      }
      return { kind: "web_search", query: str(item.query) ?? str(action.query) ?? "" };
    },
    // Codex `WebSearchItem` carries no wire `status` field: completion on `item/completed` means it finished.
    toStatus: () => "completed",
  },
  // The agent looked at an image file (`view_image`): shown with the image.
  imageView: {
    toTool(item) {
      return { kind: "other", name: "view_image", input: { path: str(item.path) ?? "" }, category: "image" };
    },
    // Codex `imageView` has no wire `status` field: done once it is there.
    toStatus: () => "completed",
    toImages(item) {
      const path = str(item.path);
      return path ? [{ kind: "file", path }] : [];
    },
  },
  // Codex's own image generation: shown with what it made.
  imageGeneration: {
    toTool(item) {
      return { kind: "other", name: "image_generation", input: { prompt: str(item.revisedPrompt) }, category: "image" };
    },
    toStatus(item, ctx) {
      const status = str(item.status);
      if (item.failure || status === "failed") return "failed";
      if (status === "completed") return "completed";
      if (status === "incomplete" || status === "in_progress" || status === "generating") return "interrupted";
      ctx?.log?.(
        `codex thread ${ctx.threadId ?? "?"}: unexpected imageGeneration completion status "${String(item.status)}"`,
      );
      return "interrupted";
    },
    toImages(item) {
      const status = str(item.status);
      if (item.failure || status === "failed") return [];
      // Only a completed imageGeneration result is a deliverable; partial/interrupted images stay captures.
      const role = status === "completed" ? ("deliverable" as const) : ("capture" as const);
      // Where Codex saved it, the image itself (base64) should the file not be there; else the image alone.
      const saved = str(item.savedPath);
      const result = str(item.result) || undefined;
      if (saved) return [{ kind: "file", path: saved, ...(result ? { base64: result } : {}), role }];
      return result ? [{ kind: "bytes", base64: result, role }] : [];
    },
  },
  // Codex's own sub-agents: `spawnAgent` starts one; `wait`, `sendInput`… talk to it.
  collabAgentToolCall: {
    toTool(item) {
      const tool = str(item.tool) ?? "unknown";
      return {
        kind: "other",
        name: tool === "spawnAgent" ? "spawn_agent" : `collab_${tool}`,
        // `agentsStates`: the last known state of each agent it talks to, by its thread id (the overview's status).
        input: collabInput(item),
      };
    },
    toStatus(item, ctx) {
      return mapCodexStatus("collabAgentToolCall", item.status, ctx);
    },
  },
  // Codex 0.179+ native sub-agent lifecycle events (`started` creates the sub-agent; `interacted` / `completed` /
  // `interrupted` report follow-up and terminal updates for the same `agentThreadId`).
  subAgentActivity: {
    toTool(item) {
      const kind = str(item.kind) ?? "unknown";
      return {
        kind: "other",
        name: kind === "started" ? "spawn_agent" : `collab_${kind}`,
        input: subAgentActivityInput(item),
      };
    },
    toStatus(item, ctx) {
      switch (str(item.kind)) {
        case "started":
        case "interacted":
        case "completed":
          return "completed";
        case "interrupted":
          return "interrupted";
        default:
          ctx?.log?.(`codex thread ${ctx.threadId ?? "?"}: unexpected subAgentActivity kind "${String(item.kind)}"`);
          return "interrupted";
      }
    },
  },
};

export function isCodexToolItemType(type: unknown): type is CodexToolItemType {
  return typeof type === "string" && Object.hasOwn(CODEX_TOOL_CODECS, type);
}

function completeCodexTool(
  item: Obj,
  fallback: { type: CodexToolItemType; tool: ToolCall; output: string } | undefined,
  ctx?: CodexToolStatusContext,
): { tool: ToolCall; status: ToolStatus; output: string | null; images: ToolImage[] } | null {
  const hasExplicitType = item.type !== undefined && item.type !== null;
  const recognizedType = isCodexToolItemType(item.type) ? item.type : null;
  if (hasExplicitType && recognizedType === null) {
    if (fallback) {
      ctx?.log?.(
        `codex thread ${ctx.threadId ?? "?"}: ignoring item/completed with unrecognized type "${String(item.type)}" for open ${fallback.type} item`,
      );
    }
    return null;
  }
  const matchedType = recognizedType ?? fallback?.type;
  if (!matchedType) return null;
  const codec = CODEX_TOOL_CODECS[matchedType] as CodexToolCodec<CodexToolItemType>;
  const typed = item as CodexToolItem;
  const tool = recognizedType !== null ? codec.toTool(typed) : fallback!.tool;
  const status = codec.toStatus(typed, ctx);
  const output = codec.toOutput ? codec.toOutput(typed, fallback?.output ?? "") : null;
  const images = codec.toImages ? codec.toImages(typed) : [];
  return { tool, status, output, images };
}

const MCP_AUTH = new Map<string, NonNullable<McpServer["auth"]>>([
  ["oAuth", "oauth"],
  ["bearerToken", "bearer_token"],
  ["notLoggedIn", "not_logged_in"],
  ["unsupported", "unsupported"],
  ["unknown", "unknown"],
]);

interface TrackedMcpServer {
  server: McpServer;
  pushSeq: number;
  startingSeq: number;
}

function mcpConnection(status: string | null): Pick<McpServer, "state" | "inactiveReason"> {
  if (status === "disabled") return { state: "disabled" };
  if (status === "authenticationRequired") return { state: "needs_auth" };
  if (status === "failed" || status === "error") return { state: "failed" };
  if (status === "starting") return { state: "starting" };
  if (status === "connected" || status === "ready") return { state: "connected" };
  if (status === "notStarted") return { state: "unknown", inactiveReason: "not_started" };
  if (status === "cancelled") return { state: "unknown", inactiveReason: "cancelled" };
  return { state: "unknown" };
}

function mapCodexMcpStatus(raw: Obj): TrackedMcpServer | null {
  const name = str(raw.name);
  if (!name) return null;
  const auth = MCP_AUTH.get(str(raw.authStatus) ?? "") ?? "unknown";
  const toolsError = str(raw.toolsError) || undefined;
  const source = str(raw.pluginId) || null;
  const toolCount =
    !toolsError && raw.tools && typeof raw.tools === "object" && !Array.isArray(raw.tools)
      ? Object.keys(raw.tools).length
      : null;
  return {
    server: {
      name,
      ...mcpConnection(str(raw.runtimeStatus)),
      auth,
      ...(toolsError ? { toolsError } : {}),
      error: null,
      source,
      toolCount,
    },
    pushSeq: 0,
    startingSeq: 0,
  };
}

/** A restart invalidates an old discovery error. A ready notification alone says nothing about discovery. */
function mergeMcpStartup(
  base: TrackedMcpServer | undefined,
  push: {
    server: Pick<McpServer, "name" | "state" | "inactiveReason" | "error">;
    pushSeq: number;
    startingSeq: number;
  },
  since: number,
): TrackedMcpServer {
  if (base?.server.state === "disabled") return base;
  const prev = base?.server;
  const { name, state, inactiveReason, error } = push.server;
  const toolsError = push.startingSeq > since ? undefined : prev?.toolsError;
  return {
    server: {
      name,
      state,
      ...(prev?.auth !== undefined ? { auth: prev.auth } : {}),
      ...(inactiveReason ? { inactiveReason } : {}),
      ...(toolsError ? { toolsError } : {}),
      error,
      source: prev?.source ?? null,
      toolCount: prev?.toolCount ?? null,
    },
    pushSeq: push.pushSeq,
    startingSeq: push.startingSeq,
  };
}

/** Codex's goal statuses (`ThreadGoalStatus`); `complete` is no goal any more. */
const GOAL_STATUSES: Record<string, GoalStatus> = {
  active: "active",
  paused: "paused",
  blocked: "blocked",
  usageLimited: "usage_limited",
  budgetLimited: "budget_limited",
};

/**
 * A Codex `ThreadGoal` as Suco shows it, `null` for none or a goal that is complete. The rounds carry over from
 * `previous` while it is the same goal (same objective, set at the same time), as Codex does not count them.
 */
export function codexGoal(raw: unknown, previous: HarnessGoal | null): HarnessGoal | null {
  const goal = obj(raw);
  const condition = str(goal.objective);
  const status = GOAL_STATUSES[str(goal.status) ?? ""];
  if (condition === null || !status) return null;
  const setAt = (num(goal.createdAt) ?? 0) * 1000;
  const same = previous !== null && previous.condition === condition && previous.setAt === setAt;
  return { condition, status, iterations: same ? previous.iterations : 0, lastReason: null, setAt };
}

const CODEX_PLAN_STATUSES: Record<string, ChecklistStepStatus> = {
  pending: "pending",
  inProgress: "in_progress",
  completed: "completed",
};

export class CodexThreadMapper {
  readonly threadId: string;
  readonly #log: ((...parts: unknown[]) => void) | undefined;
  readonly #loginStatus?: (name: string) => McpServer["login"];
  #turnId: string | null = null;
  /** Inputs sent with the turn/start in flight, reported on `turn.started`. */
  #pendingInputIds: string[] = [];
  #userMessagesInTurn = 0;
  #steeredInputIds: string[] = [];
  /** Targeted message-question replies awaiting exact `(clientId, turnId)` confirmation (never confirmed by FIFO). */
  readonly #targetedSteers = new Map<string, string>();
  readonly #openTools = new Map<
    string,
    { type: CodexToolItemType; tool: ToolCall; output: string; terminalStart: boolean }
  >();
  /** fileChange items by id: their approval request carries only the item id. */
  readonly #fileChanges = new Map<string, ToolCall>();
  readonly #mcp = new Map<string, TrackedMcpServer>();
  #mcpPushSeq = 0;
  /** The summary part each reasoning item last streamed text for (`summaryIndex`): a new part is a new paragraph. */
  readonly #summaryParts = new Map<string, number>();
  /** Known `agentMessage` phase reported at `item/started`, attached to streaming deltas before completion. */
  readonly #messagePhases = new Map<string, AssistantMessagePhase>();
  #usage: TokenUsage | null = null;
  #goal: HarnessGoal | null = null;
  /** Latest `additionalDetails` from a `willRetry: true` direct network `error` notification in the active turn. */
  #lastRetryNetworkDetail: string | null = null;

  constructor(
    threadId: string,
    initialGoal: HarnessGoal | null = null,
    log?: (...parts: unknown[]) => void,
    loginStatus?: (name: string) => McpServer["login"],
  ) {
    this.threadId = threadId;
    this.#goal = initialGoal;
    this.#log = log;
    this.#loginStatus = loginStatus;
  }

  get turnId(): string | null {
    return this.#turnId;
  }

  /** The thread's goal as last reported. */
  get goal(): HarnessGoal | null {
    return this.#goal;
  }

  get mcpPushSeq(): number {
    return this.#mcpPushSeq;
  }

  mcpServers(): McpServer[] {
    return Array.from(this.#mcp.values(), ({ server }) => {
      const login = this.#loginStatus?.(server.name);
      return login ? { ...server, login } : server;
    });
  }

  /** Replaces thread MCP servers from a completed `mcpServerStatus/list`, keeping newer in-flight startup pushes. */
  replaceMcpServers(items: readonly Obj[], sincePushSeq: number): McpServer[] {
    const previous = new Map(this.#mcp);
    this.#mcp.clear();
    for (const raw of items) {
      const entry = mapCodexMcpStatus(raw);
      if (entry) this.#mcp.set(entry.server.name, entry);
    }
    for (const [name, tracked] of previous) {
      if (tracked.pushSeq <= sincePushSeq) continue;
      const listed = this.#mcp.get(name);
      this.#mcp.set(name, listed ? mergeMcpStartup(listed, tracked, sincePushSeq) : tracked);
    }
    return this.mcpServers();
  }

  /**
   * Takes a goal Codex answered with (`thread/goal/get`, `thread/goal/set`); events when it changed what is known,
   * or always when `forceEmit` is set (so an explicit read returning `null` clears any stale Host cache).
   */
  takeGoal(raw: unknown, forceEmit = false): HarnessEvent[] {
    const goal = codexGoal(raw, this.#goal);
    const same = JSON.stringify(goal) === JSON.stringify(this.#goal);
    this.#goal = goal;
    return !same || forceEmit ? [{ type: "goal.updated", goal }] : [];
  }

  /** Call before sending turn/start. */
  expectTurn(inputId: string): void {
    this.#pendingInputIds = [inputId];
  }

  /** Undoes `expectTurn` for an input that started no turn (a goal cleared). */
  cancelTurn(): void {
    this.#pendingInputIds = [];
  }

  /** Call after a successful turn/steer; the matching userMessage item reports it. */
  expectSteer(inputId: string): void {
    this.#steeredInputIds.push(inputId);
  }

  /** Undoes `expectSteer` when the steer request failed. */
  cancelSteer(inputId: string): void {
    this.#steeredInputIds = this.#steeredInputIds.filter((id) => id !== inputId);
  }

  /** Registers a targeted reply that may only confirm via exact `userMessage.clientId` on `expectedTurnId`. */
  expectTargetedSteer(inputId: string, expectedTurnId: string): void {
    this.#targetedSteers.set(inputId, expectedTurnId);
  }

  /** Removes a targeted reply expectation when `turn/steer` fails or is rejected. */
  cancelTargetedSteer(inputId: string): void {
    this.#targetedSteers.delete(inputId);
  }

  /** Normalizes one notification addressed to this thread. */
  map(n: Notification): HarnessEvent[] {
    const p = n.params;
    // The goal and MCP startup status belong to the thread, whatever turn they name.
    if (n.method === "thread/goal/updated") return this.takeGoal(p.goal);
    if (n.method === "thread/goal/cleared") return this.takeGoal(null);
    if (n.method === "mcpServer/startupStatus/updated") return this.#mcpStartupStatus(p);
    // A late notification for another turn (one the Host gave up on, then resumed the thread) must not touch the
    // running turn's state: its tools, steers or the turn id itself.
    // Also while a turn/start is in flight and Codex has not reported the new turn yet.
    const about = str(p.turnId) ?? str(obj(p.turn).id);
    const awaiting = this.#turnId !== null || this.#pendingInputIds.length > 0;
    // Codex 0.179+ reports async sub-agent completion/interruption tagged with the originating parent turnId,
    // which may already have ended while a newer turn runs. Allow only atomic `item/completed` terminal events
    // through with their original `turnId` so SessionManager can update the originating turn's spawn item in place.
    const completedSubAgent = n.method === "item/completed" ? obj(p.item) : null;
    const isAsyncSubAgentTerminal =
      completedSubAgent !== null &&
      about !== null &&
      completedSubAgent.type === "subAgentActivity" &&
      (completedSubAgent.kind === "completed" || completedSubAgent.kind === "interrupted");
    // Out-of-turn async sub-agent terminal notifications must bypass `#itemCompleted()` completely so they can
    // never collide with or delete `#openTools` / `#fileChanges` entries belonging to the active turn.
    if (isAsyncSubAgentTerminal && about !== this.#turnId) {
      const itemId = str(completedSubAgent.id);
      const completed = completeCodexTool(completedSubAgent, undefined, this.#statusContext());
      if (!itemId || !completed) return [];
      return [
        {
          type: "tool.completed",
          turnId: about,
          itemId,
          tool: completed.tool,
          status: completed.status,
          output: completed.output,
          ...(completed.images.length > 0 ? { images: completed.images } : {}),
        },
      ];
    }
    if (n.method !== "turn/started" && about && awaiting && about !== this.#turnId) {
      return [];
    }
    switch (n.method) {
      case "turn/started": {
        const turnId = str(obj(p.turn).id);
        if (!turnId) return [];
        this.#turnId = turnId;
        this.#userMessagesInTurn = 0;
        this.#targetedSteers.clear();
        this.#usage = null;
        this.#lastRetryNetworkDetail = null;
        const inputIds = this.#pendingInputIds;
        this.#pendingInputIds = [];
        const events: HarnessEvent[] = [{ type: "turn.started", turnId, inputIds }];
        // Each turn while a goal is active is a round of working towards it (Codex starts them itself).
        if (this.#goal?.status === "active") {
          this.#goal = { ...this.#goal, iterations: this.#goal.iterations + 1 };
          events.push({ type: "goal.updated", goal: this.#goal });
        }
        return events;
      }
      case "error":
        return this.#errorNotification(p);
      case "item/started":
        return this.#itemStarted(obj(p.item), str(p.turnId));
      case "item/agentMessage/delta":
        return this.#delta("message.delta", p);
      case "item/reasoning/summaryTextDelta":
        return this.#summaryDelta(p);
      case "item/reasoning/textDelta":
        return this.#delta("reasoning.delta", p);
      case "item/commandExecution/outputDelta": {
        const itemId = str(p.itemId);
        const delta = str(p.delta);
        if (!itemId || !delta) return [];
        const open = this.#openTools.get(itemId);
        if (open) open.output = tail(open.output + delta, 64 * 1024);
        return [{ type: "tool.output.delta", turnId: str(p.turnId) ?? this.#turnId ?? "", itemId, text: delta }];
      }
      case "item/completed":
        return this.#itemCompleted(obj(p.item), str(p.turnId));
      case "thread/tokenUsage/updated": {
        const usage = obj(p.tokenUsage);
        const last = obj(usage.last);
        this.#usage = {
          inputTokens: num(last.inputTokens) ?? 0,
          cachedInputTokens: num(last.cachedInputTokens) ?? 0,
          outputTokens: num(last.outputTokens) ?? 0,
          contextTokens: num(last.totalTokens),
          contextWindow: num(usage.modelContextWindow),
        };
        return [];
      }
      case "turn/plan/updated":
        return this.#planUpdated(p);
      case "turn/completed":
        return this.#turnCompleted(obj(p.turn));
      case "serverRequest/resolved": {
        const id = p.requestId;
        return id === undefined ? [] : [{ type: "request.resolved", requestId: this.requestId(id as string | number) }];
      }
      default:
        return [];
    }
  }

  /** Suco's id for a server request of this thread (server ids restart per app-server process). */
  requestId(serverId: string | number): string {
    return `${this.threadId}:${serverId}`;
  }

  /** Normalizes an approval, elicitation, or `requestUserInput` request; `null` for kinds Suco does not handle. */
  request(
    request: ServerRequest,
    now = Date.now(),
    nonBlockingTimeoutMs = CODEX_NON_BLOCKING_TIMEOUT_MS,
  ): RuntimeRequest | null {
    const p = request.params;
    switch (request.method) {
      case "item/commandExecution/requestApproval":
        return {
          kind: "tool_approval",
          tool: commandToolOf(p.command, p.cwd, p.commandActions),
          reason: str(p.reason),
          allowForSession: true,
        };
      case "item/fileChange/requestApproval":
        return {
          kind: "tool_approval",
          tool: this.#fileChanges.get(str(p.itemId) ?? "") ?? { kind: "file_change", changes: [] },
          reason: str(p.reason),
          allowForSession: true,
        };
      case "mcpServer/elicitation/request": {
        const meta = obj(p._meta);
        const server = str(p.serverName) ?? "";
        if (isPlainMcpToolApproval(p)) {
          // Remembering the approval for the session is not verified for MCP tools: offer "once" only.
          return {
            kind: "tool_approval",
            tool: { kind: "mcp", server, tool: str(meta.tool_name) ?? "", input: meta.tool_params ?? null },
            reason: str(p.message),
            allowForSession: false,
          };
        }
        return {
          kind: "elicitation",
          server,
          message: str(p.message) ?? "",
          schema: p.requestedSchema ?? null,
          schemaTruncated: false,
          url: p.mode === "url" ? str(p.url) : null,
        };
      }
      case "item/tool/requestUserInput": {
        const turnId = str(p.turnId);
        if (this.#turnId === null || !turnId || turnId !== this.#turnId) {
          this.#log?.(`codex thread ${this.threadId}: dropping item/tool/requestUserInput (turnId mismatch)`);
          return null;
        }
        if (!Array.isArray(p.questions) || p.questions.length === 0 || p.questions.length > USER_INPUT_QUESTIONS_MAX) {
          this.#log?.(`codex thread ${this.threadId}: dropping item/tool/requestUserInput (invalid questions count)`);
          return null;
        }
        const questions: UserInputQuestion[] = [];
        for (const rawQ of p.questions) {
          if (!rawQ || typeof rawQ !== "object" || Array.isArray(rawQ)) return null;
          const q = rawQ as Obj;
          const id = str(q.id);
          const question = str(q.question);
          if (!id || !question) return null;
          const rawHeader = str(q.header);
          const header = rawHeader && rawHeader.trim() !== "" ? rawHeader.trim() : null;
          const rawOptions = Array.isArray(q.options) ? q.options : null;
          if (!rawOptions || rawOptions.length === 0) {
            questions.push({
              id,
              header,
              question,
              mode: "text",
              options: [],
              allowOther: false,
              isSecret: Boolean(q.isSecret),
              required: true,
            });
          } else {
            const options: UserInputQuestion["options"] = [];
            for (const rawOpt of rawOptions) {
              if (!rawOpt || typeof rawOpt !== "object" || Array.isArray(rawOpt)) return null;
              const o = rawOpt as Obj;
              const label = str(o.label);
              if (!label) return null;
              const desc = str(o.description);
              options.push({
                id: label,
                label,
                description: desc && desc.trim() !== "" ? desc : null,
              });
            }
            questions.push({
              id,
              header,
              question,
              mode: "single",
              options,
              allowOther: Boolean(q.isOther),
              isSecret: Boolean(q.isSecret),
              required: true,
            });
          }
        }
        const blocking = p.isBlocking !== false;
        const candidate = {
          kind: "user_input" as const,
          questions,
          blocking,
          autoResolveAt: blocking ? null : now + nonBlockingTimeoutMs,
        };
        const parsed = RuntimeRequest.safeParse(candidate);
        if (!parsed.success) {
          this.#log?.(`codex thread ${this.threadId}: dropping item/tool/requestUserInput (${parsed.error.message})`);
          return null;
        }
        return parsed.data;
      }
      default:
        return null;
    }
  }

  #itemStarted(item: Obj, turnId: string | null): HarnessEvent[] {
    const itemId = str(item.id);
    if (!itemId) return [];
    if (item.type === "userMessage") {
      const clientId = str(item.clientId);
      const eventTurnId = turnId ?? this.#turnId ?? "";
      if (clientId && clientId.length > 0) {
        const expectedTurnId = this.#targetedSteers.get(clientId);
        if (expectedTurnId !== undefined) {
          if (this.#turnId !== null && turnId === expectedTurnId && this.#turnId === expectedTurnId) {
            this.#targetedSteers.delete(clientId);
            return [{ type: "input.steered", turnId, inputId: clientId }];
          }
          return [];
        }
        const ordinaryIdx = this.#steeredInputIds.indexOf(clientId);
        if (ordinaryIdx !== -1) {
          this.#steeredInputIds.splice(ordinaryIdx, 1);
          return [{ type: "input.steered", turnId: eventTurnId, inputId: clientId }];
        }
        // Unknown or mismatched clientId must never confirm targeted replies or shift ordinary steers.
        return [];
      }
      // Missing clientId: never confirms targeted replies, and while any targeted reply is awaiting
      // confirmation do not infer ordinary steer confirmations via FIFO either.
      if (this.#targetedSteers.size > 0) return [];
      this.#userMessagesInTurn++;
      // The first userMessage is the turn's own input; later ones are steered inputs.
      if (this.#userMessagesInTurn > 1) {
        const inputId = this.#steeredInputIds.shift();
        if (inputId) return [{ type: "input.steered", turnId: eventTurnId, inputId }];
      }
      return [];
    }
    if (item.type === "agentMessage") {
      const phase = agentMessagePhaseOf(item.phase);
      if (phase) this.#messagePhases.set(itemId, phase);
      return [];
    }
    if (item.type === "contextCompaction") {
      return [{ type: "compaction.started", turnId: turnId ?? this.#turnId ?? "", itemId }];
    }
    if (!isCodexToolItemType(item.type)) return [];
    const codec = CODEX_TOOL_CODECS[item.type] as CodexToolCodec<CodexToolItemType>;
    const tool = codec.toTool(item as CodexToolItem);
    if (tool.kind === "file_change") this.#fileChanges.set(itemId, tool);
    this.#openTools.set(itemId, {
      type: item.type,
      tool,
      output: "",
      terminalStart: item.type === "commandExecution" && item.source === "unifiedExecStartup" && !!str(item.processId),
    });
    return [{ type: "tool.started", turnId: turnId ?? this.#turnId ?? "", itemId, tool }];
  }

  #itemCompleted(item: Obj, turnId: string | null): HarnessEvent[] {
    const itemId = str(item.id);
    if (!itemId) return [];
    const turn = turnId ?? this.#turnId ?? "";
    switch (item.type) {
      case "agentMessage": {
        const phase = agentMessagePhaseOf(item.phase) ?? this.#messagePhases.get(itemId);
        this.#messagePhases.delete(itemId);
        const questions =
          this.#turnId !== null && turnId === this.#turnId
            ? parseCodexMessageQuestions(item, this.#log, this.threadId)
            : undefined;
        return [
          {
            type: "message.completed",
            turnId: turn,
            itemId,
            text: str(item.text) ?? "",
            ...(phase ? { phase } : {}),
            ...(questions ? { questions } : {}),
          },
        ];
      }
      case "reasoning": {
        this.#summaryParts.delete(itemId);
        // Parts as separate paragraphs, as they streamed (each is a bold title, then maybe a body).
        const summary = (Array.isArray(item.summary) ? item.summary : [])
          .filter((s): s is string => typeof s === "string" && s !== "")
          .join("\n\n");
        return summary ? [{ type: "reasoning.completed", turnId: turn, itemId, text: summary }] : [];
      }
      case "contextCompaction":
        return [{ type: "compaction.completed", turnId: turn, itemId }];
      default: {
        const open = this.#openTools.get(itemId);
        const completed = completeCodexTool(item, open, this.#statusContext());
        if (!completed) return [];
        this.#openTools.delete(itemId);
        this.#fileChanges.delete(itemId);
        return [
          {
            type: "tool.completed",
            turnId: turn,
            itemId,
            tool: completed.tool,
            status: completed.status,
            output: completed.output,
            ...(completed.images.length > 0 ? { images: completed.images } : {}),
          },
        ];
      }
    }
  }

  #mcpStartupStatus(p: Obj): HarnessEvent[] {
    const name = str(p.name);
    if (!name) return [];
    const failureReason = str(p.failureReason);
    const rawStatus = failureReason === "reauthenticationRequired" ? "authenticationRequired" : str(p.status);
    const failed = rawStatus === "failed" || rawStatus === "error";
    const error = str(p.error) || (failed && failureReason) || null;
    const connection = mcpConnection(rawStatus);
    const prev = this.#mcp.get(name);
    const nextSeq = this.#mcpPushSeq + 1;
    const push = {
      server: { name, ...connection, error },
      pushSeq: nextSeq,
      startingSeq: connection.state === "starting" ? nextSeq : (prev?.startingSeq ?? 0),
    };
    const next = mergeMcpStartup(prev, push, this.#mcpPushSeq);
    if (next === prev) return [];
    this.#mcpPushSeq = next.pushSeq;
    this.#mcp.set(name, next);
    return [{ type: "mcp.updated", servers: this.mcpServers() }];
  }

  #statusContext(): CodexToolStatusContext {
    return { log: this.#log, threadId: this.threadId };
  }

  #planUpdated(p: Obj): HarnessEvent[] {
    const turnId = str(p.turnId);
    if (this.#turnId === null || !turnId || turnId !== this.#turnId) return [];
    const drop = (reason: string): HarnessEvent[] => {
      this.#log?.(`codex thread ${this.threadId}: dropping turn/plan/updated (${reason})`);
      return [];
    };
    if (!Array.isArray(p.plan)) return drop("plan is not an array");
    if (p.plan.length > CHECKLIST_STEPS_MAX) return drop(`plan exceeds ${CHECKLIST_STEPS_MAX} steps`);
    const steps: ChecklistStep[] = [];
    for (const raw of p.plan) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return drop("step entry is not an object");
      const entry = raw as Obj;
      const rawStep = str(entry.step);
      if (rawStep === null) return drop("step title is missing");
      const title = rawStep.trim();
      if (title.length === 0 || title.length > CHECKLIST_STEP_TITLE_MAX_LENGTH || !isWellFormedText(title)) {
        return drop("step title is empty, too long, or malformed");
      }
      const status = CODEX_PLAN_STATUSES[str(entry.status) ?? ""];
      if (!status) return drop(`unknown step status "${String(entry.status)}"`);
      steps.push({ title, status });
    }
    let explanation: string | null = null;
    if (p.explanation !== undefined && p.explanation !== null) {
      if (typeof p.explanation !== "string") return drop("explanation is not a string");
      const trimmed = p.explanation.trim();
      if (trimmed.length > CHECKLIST_EXPLANATION_MAX_LENGTH || !isWellFormedText(trimmed)) {
        return drop("explanation is too long or malformed");
      }
      explanation = trimmed.length === 0 ? null : trimmed;
    }
    if (steps.length === 0) explanation = null;
    return [{ type: "checklist.updated", turnId, steps, explanation }];
  }

  #errorNotification(p: Obj): HarnessEvent[] {
    if (p.willRetry !== true) return [];
    const turnId = str(p.turnId);
    if (!turnId || turnId !== this.#turnId) return [];
    const err = obj(p.error);
    const detail = isDirectCodexNetworkError(err.codexErrorInfo) ? str(err.additionalDetails) : null;
    this.#lastRetryNetworkDetail = detail?.trim() ? detail : null;
    return [];
  }

  #turnCompleted(turn: Obj): HarnessEvent[] {
    const turnId = str(turn.id) ?? this.#turnId ?? "";
    const retryNetworkDetail = this.#lastRetryNetworkDetail;
    this.#lastRetryNetworkDetail = null;
    // A successful turn can hand a unified exec terminal back to the user. Its launch
    // is complete even though Codex sends item/completed only when the process exits.
    const events: HarnessEvent[] = [...this.#openTools.entries()].map(([itemId, open]) => ({
      type: "tool.completed",
      turnId,
      itemId,
      tool: open.tool,
      status: turn.status === "completed" && open.terminalStart ? "completed" : "interrupted",
      output: open.output ? tail(open.output) : null,
    }));
    this.#openTools.clear();
    this.#fileChanges.clear();
    this.#summaryParts.clear();
    this.#messagePhases.clear();
    const status = turn.status === "completed" ? "completed" : turn.status === "interrupted" ? "interrupted" : "failed";
    let error: string | null = null;
    if (turn.error) {
      const err = obj(turn.error);
      const rawMessage = str(err.message);
      const isNetwork =
        turn.status === "failed" &&
        (isDirectCodexNetworkError(err.codexErrorInfo) ||
          (err.codexErrorInfo === "other" && retryNetworkDetail !== null && rawMessage === retryNetworkDetail));
      error = isNetwork
        ? formatHostTurnError(HOST_TURN_ERROR_CODES.network, rawMessage || str(err.additionalDetails) || "")
        : (rawMessage ?? JSON.stringify(turn.error));
    }
    events.push({ type: "turn.completed", turnId, status, error, usage: this.#usage });
    this.#turnId = null;
    this.#steeredInputIds = [];
    this.#targetedSteers.clear();
    return events;
  }

  /** A reasoning summary's text: the first text of a later part starts a new paragraph (no `summaryPartAdded` needed). */
  #summaryDelta(p: Obj): HarnessEvent[] {
    const events = this.#delta("reasoning.delta", p);
    const event = events[0];
    if (event?.type !== "reasoning.delta") return events;
    const part = num(p.summaryIndex) ?? 0;
    const last = this.#summaryParts.get(event.itemId);
    this.#summaryParts.set(event.itemId, part);
    return last === undefined || last === part ? events : [{ ...event, text: `\n\n${event.text}` }];
  }

  #delta(type: "message.delta" | "reasoning.delta", p: Obj): HarnessEvent[] {
    const itemId = str(p.itemId);
    const delta = str(p.delta);
    if (!itemId || !delta) return [];
    const phase = type === "message.delta" ? this.#messagePhases.get(itemId) : undefined;
    return [{ type, turnId: str(p.turnId) ?? this.#turnId ?? "", itemId, text: delta, ...(phase ? { phase } : {}) }];
  }
}
