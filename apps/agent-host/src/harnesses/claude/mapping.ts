import { type GoalCommand, type McpServer, parseGoalCommand, type TokenUsage, type ToolCall } from "@suco/protocol";
import { extractCommandTitle, inferCommandActions } from "../commandSemantics.ts";
import { type HarnessEvent, type HarnessGoal, tail, toolImages } from "../contract.ts";
import { claudePlugins } from "./commands.ts";

// Claude Agent SDK messages → normalized events. The SDK's message union is large and partly undeclared
// (command_lifecycle), so messages are read structurally rather than through its types.

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);

/**
 * A `Read` of a file the user attached, asked only because it lies outside the working directories: the user
 * handed it over to be read. Not when one of the user's ask rules asked, and only for the very path the
 * Host gave, still the file it was (`real`: the path with its links resolved, `null` when it is gone).
 */
export function readsAttachedFile(
  toolName: string,
  input: unknown,
  ask: unknown,
  attached: ReadonlySet<string>,
  real: (path: string) => string | null,
): boolean {
  const path = str(obj(input).file_path);
  const why = obj(ask);
  return (
    toolName === "Read" &&
    path !== null &&
    attached.has(path) &&
    // Undeclared in the SDK's types (0.3.337): `workingDir` for a path outside the working directories.
    why.decisionReasonType === "workingDir" &&
    why.matchedAskRule === undefined &&
    real(path) === path
  );
}

function plugins(list: unknown): HarnessEvent[] {
  const found = claudePlugins(list);
  return found ? [{ type: "plugins.updated", plugins: found }] : [];
}

/** Claude Code tool names → Suco tool calls. */
export function claudeTool(name: string, input: unknown): ToolCall {
  const i = obj(input);
  switch (name) {
    case "Bash": {
      const command = str(i.command) ?? "";
      const title = extractCommandTitle([str(i.description)], command);
      const actions = inferCommandActions(command);
      return {
        kind: "command",
        command,
        cwd: null,
        ...(title ? { title } : {}),
        ...(actions ? { actions } : {}),
      };
    }
    case "Write":
    case "Edit":
    case "MultiEdit":
      return { kind: "file_change", changes: [{ path: str(i.file_path) ?? "", change: "modify" }] };
    case "NotebookEdit":
      return { kind: "file_change", changes: [{ path: str(i.notebook_path) ?? "", change: "modify" }] };
    case "WebSearch":
      return { kind: "web_search", query: str(i.query) ?? "" };
    default:
      if (name.startsWith("mcp__")) {
        const [, server = "", ...rest] = name.split("__");
        return { kind: "mcp", server, tool: rest.join("__"), input };
      }
      return { kind: "other", name, input };
  }
}

const MCP_STATES: Record<string, McpServer["state"]> = {
  connected: "connected",
  pending: "starting",
  failed: "failed",
  "needs-auth": "needs_auth",
  disabled: "disabled",
};

export function claudeMcpServers(list: unknown): McpServer[] {
  return arr(list).map((s) => ({
    name: str(s.name) ?? "",
    state: MCP_STATES[str(s.status) ?? ""] ?? "unknown",
    error: str(s.error),
    source: str(s.source) ?? str(s.scope),
    toolCount: Array.isArray(s.tools) ? s.tools.length : null,
  }));
}

/**
 * Per-session mapping state. A turn here spans from the input the Host pushed to the next `result`.
 * Text and thinking blocks are identified by `<message id>:<block ordinal>`, which is the same whether the
 * SDK delivers a message's blocks in one assistant message or one per block, and matches the stream events'
 * content block index.
 */
export class ClaudeSessionMapper {
  readonly #newTurnId: () => string;
  #turnId: string | null = null;
  #messageId: string | null = null;
  readonly #blockOrdinals = new Map<string, number>();
  readonly #openTools = new Map<string, ToolCall>();
  readonly #declined = new Set<string>();
  readonly #steered = new Set<string>();
  #interrupting = false;
  /** The transcript uuid of the turn's latest assistant message (`turn.completed` `anchor`). */
  #anchor: string | null = null;
  readonly #now: () => number;
  /** The session's goal, as far as Claude's messages tell. */
  #goal: HarnessGoal | null = null;
  /** The `/goal` command the running turn's message is, until Claude's answer to it came. */
  #goalCommand: GoalCommand | null = null;
  /** ProposeGoal calls (Claude setting a goal the user asked for), by tool use id: their condition. */
  readonly #goalProposals = new Map<string, string>();

  constructor(newTurnId: () => string, now: () => number = Date.now) {
    this.#newTurnId = newTurnId;
    this.#now = now;
  }

  get goal(): HarnessGoal | null {
    return this.#goal;
  }

  get turnId(): string | null {
    return this.#turnId;
  }

  /** `text`: the message's, read for a `/goal` command. */
  startTurn(turnId: string, inputId: string, text = ""): HarnessEvent[] {
    this.#turnId = turnId;
    this.#interrupting = false;
    this.#anchor = null;
    this.#goalCommand = parseGoalCommand(text);
    return [{ type: "turn.started", turnId, inputIds: [inputId] }];
  }

  expectSteer(inputId: string): void {
    this.#steered.add(inputId);
  }

  /** The Host asked to stop: the coming error result is an interruption, not a failure. */
  markInterrupting(): void {
    this.#interrupting = true;
  }

  /** Suco denied this tool call; its error result means "declined", not "failed". */
  markDeclined(toolUseId: string): void {
    this.#declined.add(toolUseId);
  }

  map(message: unknown): HarnessEvent[] {
    const m = obj(message);
    // Messages of a native subagent carry parent_tool_use_id; they belong to that tool call, not the turn.
    if (m.parent_tool_use_id) return [];
    const turnId = this.#turnId ?? "";
    switch (m.type) {
      case "stream_event":
        return this.#streamEvent(obj(m.event), turnId);
      case "assistant":
        // Its uuid is the transcript entry's: where a copy of the session is cut to keep this turn.
        this.#anchor = str(m.uuid) ?? this.#anchor;
        return this.#assistant(obj(m.message), turnId);
      case "user":
        return [...this.#goalFeedback(obj(m.message)), ...this.#toolResults(obj(m.message), turnId)];
      case "active_goal":
        // Claude Code's own report, where it sends one (SDKActiveGoalMessage): it wins over what the text tells.
        return this.#setGoal(m.value ? claudeGoal(obj(m.value), this.#goal) : null);
      case "result":
        return this.#result(m, turnId);
      case "system":
        if (m.subtype !== "init") return [];
        return [
          ...(Array.isArray(m.mcp_servers)
            ? [{ type: "mcp.updated" as const, servers: claudeMcpServers(m.mcp_servers) }]
            : []),
          ...plugins(m.plugins),
        ];
      case "prompt_suggestion": {
        const text = str(m.suggestion);
        return text ? [{ type: "prompt.suggested", text }] : [];
      }
      case "command_lifecycle": {
        // Undeclared frame (msg_lifecycle_v1): a steered input is "started" once it joins the running turn.
        const uuid = str(m.command_uuid);
        if (m.state === "started" && uuid && this.#steered.delete(uuid)) {
          return [{ type: "input.steered", turnId, inputId: uuid }];
        }
        return [];
      }
      default:
        return [];
    }
  }

  #streamEvent(event: Obj, turnId: string): HarnessEvent[] {
    if (event.type === "message_start") {
      this.#messageId = str(obj(event.message).id);
      return [];
    }
    if (event.type !== "content_block_delta" || !this.#messageId) return [];
    const index = num(event.index) ?? 0;
    const delta = obj(event.delta);
    const itemId = `${this.#messageId}:${index}`;
    if (delta.type === "text_delta" && str(delta.text))
      return [{ type: "message.delta", turnId, itemId, text: delta.text as string }];
    if (delta.type === "thinking_delta" && str(delta.thinking)) {
      return [{ type: "reasoning.delta", turnId, itemId, text: delta.thinking as string }];
    }
    return [];
  }

  #assistant(message: Obj, turnId: string): HarnessEvent[] {
    const messageId = str(message.id) ?? "message";
    const events: HarnessEvent[] = [];
    for (const block of arr(message.content)) {
      const ordinal = this.#blockOrdinals.get(messageId) ?? 0;
      this.#blockOrdinals.set(messageId, ordinal + 1);
      const itemId = `${messageId}:${ordinal}`;
      if (block.type === "text" && str(block.text)) {
        events.push(...this.#goalAnswer(block.text as string));
        events.push({ type: "message.completed", turnId, itemId, text: block.text as string });
      } else if (block.type === "thinking" && str(block.thinking)) {
        events.push({ type: "reasoning.completed", turnId, itemId, text: block.thinking as string });
      } else if (block.type === "tool_use") {
        const toolUseId = str(block.id) ?? itemId;
        const tool = claudeTool(str(block.name) ?? "", block.input);
        const condition = block.name === "ProposeGoal" ? str(obj(block.input).condition) : null;
        if (condition) this.#goalProposals.set(toolUseId, condition);
        this.#openTools.set(toolUseId, tool);
        events.push({ type: "tool.started", turnId, itemId: toolUseId, tool });
      }
    }
    return events;
  }

  #toolResults(message: Obj, turnId: string): HarnessEvent[] {
    const events: HarnessEvent[] = [];
    for (const block of arr(message.content)) {
      if (block.type !== "tool_result") continue;
      const toolUseId = str(block.tool_use_id);
      const proposed = toolUseId ? this.#goalProposals.get(toolUseId) : undefined;
      if (toolUseId && proposed !== undefined) {
        this.#goalProposals.delete(toolUseId);
        if (!block.is_error) events.push(...this.#setGoal(this.#newGoal(proposed)));
      }
      const tool = toolUseId ? this.#openTools.get(toolUseId) : undefined;
      if (!toolUseId || !tool) continue;
      this.#openTools.delete(toolUseId);
      const content =
        typeof block.content === "string"
          ? block.content
          : arr(block.content)
              .flatMap((c) => str(c.text) ?? [])
              .join("\n");
      const declined = this.#declined.delete(toolUseId);
      const images = toolImages(block.content);
      events.push({
        type: "tool.completed",
        turnId,
        itemId: toolUseId,
        tool,
        status: block.is_error ? (declined ? "declined" : this.#interrupting ? "interrupted" : "failed") : "completed",
        output: content ? tail(content) : null,
        ...(images.length > 0 ? { images } : {}),
      });
    }
    return events;
  }

  #newGoal(condition: string): HarnessGoal {
    return { condition, status: "active", iterations: 0, lastReason: null, setAt: this.#now() };
  }

  #setGoal(goal: HarnessGoal | null): HarnessEvent[] {
    if (JSON.stringify(goal) === JSON.stringify(this.#goal)) return [];
    this.#goal = goal;
    return [{ type: "goal.updated", goal }];
  }

  /** Claude Code's answer to the turn's `/goal` command ("Goal set: …", "Goal cleared: …", "No goal set"). */
  #goalAnswer(text: string): HarnessEvent[] {
    const command = this.#goalCommand;
    if (!command) return [];
    this.#goalCommand = null;
    if (command.kind === "set" && text.startsWith("Goal set:")) return this.#setGoal(this.#newGoal(command.condition));
    if (text.startsWith("Goal cleared") || text.startsWith("No goal set")) return this.#setGoal(null);
    return [];
  }

  /**
   * A check that found the goal not met comes back as the Stop hook's feedback, naming the condition (`Stop hook
   * feedback:\n[<condition>]: <reason>`): another round. Other hooks' feedback names theirs.
   */
  #goalFeedback(message: Obj): HarnessEvent[] {
    const goal = this.#goal;
    if (!goal) return [];
    const texts =
      typeof message.content === "string"
        ? [message.content]
        : arr(message.content).flatMap((b) => (b.type === "text" && str(b.text) ? [b.text as string] : []));
    const prefix = `Stop hook feedback:\n[${goal.condition}]: `;
    const feedback = texts.find((t) => t.startsWith(prefix));
    if (feedback === undefined) return [];
    return this.#setGoal({
      ...goal,
      iterations: goal.iterations + 1,
      lastReason: cutReason(feedback.slice(prefix.length).trim() || null),
    });
  }

  #result(m: Obj, turnId: string): HarnessEvent[] {
    const events: HarnessEvent[] = [...this.#openTools.entries()].map(([itemId, tool]) => ({
      type: "tool.completed" as const,
      turnId,
      itemId,
      tool,
      status: "interrupted" as const,
      output: null,
    }));
    this.#openTools.clear();
    const success = m.subtype === "success" && m.is_error !== true;
    const status = success ? "completed" : this.#interrupting ? "interrupted" : "failed";
    const errors = Array.isArray(m.errors) ? m.errors.filter((e) => typeof e === "string").join("; ") : "";
    const error =
      success || status === "interrupted" ? null : errors || str(m.result) || str(m.subtype) || "turn failed";
    // Claude stops only once the goal's check lets it (met, or found impossible, which clears it too); a stopped or
    // failed turn leaves the goal for the next message to go on with.
    if (status === "completed" && this.#goal) events.push(...this.#setGoal(null));
    this.#goalCommand = null;
    this.#goalProposals.clear();
    events.push({ type: "turn.completed", turnId, status, error, usage: usageOf(m), anchor: this.#anchor });
    this.#anchor = null;
    this.#turnId = null;
    this.#interrupting = false;
    this.#blockOrdinals.clear();
    // A steer pushed just as the turn ended did not join it: the CLI runs it as the next turn by itself.
    const leftover = [...this.#steered];
    this.#steered.clear();
    if (leftover.length > 0) {
      this.#turnId = this.#newTurnId();
      events.push({ type: "turn.started", turnId: this.#turnId, inputIds: leftover });
    }
    return events;
  }
}

/** Claude Code's `active_goal` value as Suco shows it; rounds and reasons carry over from what was known. */
function claudeGoal(value: Obj, previous: HarnessGoal | null): HarnessGoal | null {
  const condition = str(value.condition);
  if (!condition) return null;
  return {
    condition,
    status: "active",
    iterations: num(value.iterations) ?? previous?.iterations ?? 0,
    lastReason: cutReason(str(value.last_reason) ?? previous?.lastReason ?? null),
    setAt: num(value.set_at) ?? previous?.setAt ?? 0,
  };
}

/** A goal check's reason, kept short: the hint shows it on one line, the overview in full up to this. */
const GOAL_REASON_LIMIT = 600;
const cutReason = (reason: string | null) =>
  reason === null ? null : reason.length > GOAL_REASON_LIMIT ? `${reason.slice(0, GOAL_REASON_LIMIT - 1)}…` : reason;

function usageOf(result: Obj): TokenUsage | null {
  const usage = obj(result.usage);
  const input = num(usage.input_tokens);
  if (input === null) return null;
  const contextWindow = Object.values(obj(result.modelUsage))
    .map((u) => num(obj(u).contextWindow))
    .find((w): w is number => w !== null && w > 0);
  return {
    inputTokens: input + (num(usage.cache_creation_input_tokens) ?? 0),
    cachedInputTokens: num(usage.cache_read_input_tokens) ?? 0,
    outputTokens: num(usage.output_tokens) ?? 0,
    contextTokens: null,
    contextWindow: contextWindow ?? null,
  };
}
