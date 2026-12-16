// What the session's overview panel shows, worked out from the loaded conversation:
// the models that took part, the context the current model last reported, and the provider's own sub-agents.
// Pure (no NSH imports) so node:test can cover it.
import type { ContextCategory, Item, ModelSelection, PermissionMode, Thread, ToolItemStatus } from "@suco/protocol";
import type { ConversationState } from "./conversation.ts";
import { tr } from "./i18n.ts";

export interface ParticipatingModel {
  /** The selection of its latest turn (or the thread's current selection when matched). */
  selection: ModelSelection;
  turns: number;
  /** Input plus output tokens its turns reported. */
  tokens: number;
  running: boolean;
  /** The model the thread's next turn runs with. */
  current: boolean;
  /** Took part only through a task this conversation delegated to it. */
  delegated?: boolean;
}

const keyOf = (s: ModelSelection) => `${s.provider}:${s.model}`;

/** Models in the order they first worked on the thread; only models with at least one turn are listed. */
export function participatingModels(state: ConversationState | null, thread: Thread): ParticipatingModel[] {
  const byKey = new Map<string, ParticipatingModel & { last: number }>();
  const turns = state ? [...state.turns.values()].toSorted((a, b) => a.ordinal - b.ordinal) : [];
  for (const turn of turns) {
    const key = keyOf(turn.model);
    const known = byKey.get(key);
    const tokens = turn.usage ? turn.usage.inputTokens + turn.usage.outputTokens : 0;
    const running = turn.status === "pending" || turn.status === "running";
    if (known) {
      known.selection = turn.model;
      known.turns++;
      known.tokens += tokens;
      known.running ||= running;
    } else {
      byKey.set(key, { selection: turn.model, turns: 1, tokens, running, current: false, last: turn.ordinal });
    }
  }
  const currentKey = keyOf(thread.model);
  const current = byKey.get(currentKey);
  if (current) current.selection = { ...current.selection, ...thread.model };
  return [...byKey.entries()].map(([key, { last: _last, ...model }]) => ({ ...model, current: key === currentKey }));
}

/** An id or a name as one string to compare: `claude-haiku-5-5`, `Haiku 5.5` and `haiku-5.5` all read `haiku-5-5`. */
const comparable = (text: string) =>
  text
    .toLowerCase()
    .replace(/^claude-/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/**
 * The catalog entry a model id is, by its name: its own entry, else one whose id or name the id spells (the catalog
 * lists Claude's `haiku` as "Haiku 5.5", and turns record what it resolves to, `claude-haiku-5-5`). `null` when none.
 */
export function catalogNameOf(id: string, models: readonly { id: string; label: string }[]): string | null {
  const own = models.find((m) => m.id === id);
  if (own) return own.label;
  const key = comparable(id);
  return models.find((m) => comparable(m.id) === key || comparable(m.label) === key)?.label ?? null;
}

/**
 * What tells two ids of one model apart from two models: the full model id the catalog says an alias resolves to
 * (Claude's `default`, `opus` and `claude-opus-5-5` are one model, `ModelInfo.resolvedModel`), a full id an alias
 * resolves to, else the catalog's name for it (`catalogNameOf`), else the id itself.
 */
export function sameModelKey(
  id: string,
  models: readonly { id: string; label: string; resolvedModel?: string | null }[],
): string {
  const resolved = models.find((m) => m.id === id)?.resolvedModel;
  if (resolved) return `model:${comparable(resolved)}`;
  const key = comparable(id);
  if (models.some((m) => m.resolvedModel && comparable(m.resolvedModel) === key)) return `model:${key}`;
  const name = catalogNameOf(id, models);
  return name === null ? `id:${id}` : `name:${name}`;
}

/**
 * One entry a model, where two ids name the same one (an alias such as `haiku` and the id it stands for, as
 * `nameOf` shows them): their turns and tokens added up, running or current if either is, delegated only if both
 * are. When `current` is given, only a participating entry matching `current` under `nameOf` is marked `current`
 * (never adding an unused model), adopting `current`'s latest selection.
 */
export function mergeSameModels(
  models: readonly ParticipatingModel[],
  nameOf: (selection: ModelSelection) => string,
  current?: ModelSelection,
): ParticipatingModel[] {
  const byName = new Map<string, ParticipatingModel>();
  for (const model of models) {
    const key = `${model.selection.provider}:${nameOf(model.selection)}`;
    const known = byName.get(key);
    if (!known) {
      byName.set(key, { ...model });
      continue;
    }
    const delegated = known.delegated === true && model.delegated === true;
    byName.set(key, {
      selection: !known.current && model.current ? model.selection : known.selection,
      turns: known.turns + model.turns,
      tokens: known.tokens + model.tokens,
      running: known.running || model.running,
      current: known.current || model.current,
      ...(delegated ? { delegated } : {}),
    });
  }
  if (!current) return [...byName.values()];
  const currentKey = `${current.provider}:${nameOf(current)}`;
  return [...byName.entries()].map(([key, model]) =>
    key === currentKey
      ? { ...model, selection: { ...model.selection, ...current }, current: true }
      : { ...model, current: false },
  );
}

export interface ContextUsage {
  used: number;
  window: number | null;
  /** What the used tokens are, in `CONTEXT_GROUPS`' order (the empty ones left out); none when the provider does not say. */
  parts: ContextPart[];
}

export interface ContextPart {
  group: ContextGroup;
  tokens: number;
}

/** The four context categories, in the order the bar and its legend show them. */
export const CONTEXT_GROUPS = ["conversation", "tools", "system", "other"] as const;
export type ContextGroup = (typeof CONTEXT_GROUPS)[number];

/** Claude's row ids by group; a row it does not know (a later CLI's, one without an id) is `other`. */
const GROUP_OF: Record<string, ContextGroup> = {
  messages: "conversation",
  system_tools: "tools",
  mcp_tools: "tools",
  custom_agents: "tools",
  skills: "tools",
  system_prompt: "system",
  memory_files: "system",
  mcp_instructions: "system",
};

/** `categories` summed by group, in `CONTEXT_GROUPS`' order, the empty groups left out. */
export function contextParts(categories: readonly ContextCategory[] | undefined): ContextPart[] {
  const sums = new Map<ContextGroup, number>();
  for (const c of categories ?? []) {
    const group = (c.id !== null && GROUP_OF[c.id]) || "other";
    sums.set(group, (sums.get(group) ?? 0) + c.tokens);
  }
  return CONTEXT_GROUPS.flatMap((group) => {
    const tokens = sums.get(group) ?? 0;
    return tokens > 0 ? [{ group, tokens }] : [];
  });
}

/**
 * What the current model's context held after its latest turn that reported it. A turn of another model says
 * nothing about it (a provider switch rebuilds the context), nor does one before `/clear` (pending or done), nor a
 * guest's turn (another model speaking once, in a conversation of its own): passed over.
 */
export function contextUsage(state: ConversationState | null, thread: Thread): ContextUsage | null {
  // `/clear` waits for the next turn: what the old context held says nothing about the new one.
  if (!state || thread.contextClearPending) return null;
  const turns = [...state.turns.values()].toSorted((a, b) => b.ordinal - a.ordinal);
  for (const turn of turns) {
    if (turn.guest) {
      // A guest's first turn after `/clear` is where the thread's own context starts anew too.
      if (turn.freshContext) return null;
      continue;
    }
    if (keyOf(turn.model) !== keyOf(thread.model)) return null;
    const usage = turn.usage;
    if (usage && usage.contextTokens !== null) {
      return { used: usage.contextTokens, window: usage.contextWindow, parts: contextParts(usage.contextCategories) };
    }
    if (turn.freshContext) return null;
  }
  return null;
}

export interface NativeAgent {
  itemId: string;
  /** What it was asked to do: Claude's description, else the start of the prompt. */
  name: string;
  /** Claude's sub-agent type, or the model Codex gave it. */
  type: string | null;
  /** `unknown`: Codex started it but has not said how it is doing since. */
  status: ToolItemStatus | "unknown";
  startedAt: number;
  /** When it was last seen ending; `null` while it runs or when unknown. */
  endedAt: number | null;
  output: string | null;
}

/** The tool names providers use to start a sub-agent of their own: Claude's Task (Agent) tool, Codex's spawnAgent. */
const SPAWN_TOOLS = new Set(["Task", "Agent", "spawn_agent"]);
const NAME_LIMIT = 80;

function field(input: unknown, key: string): string | null {
  if (typeof input !== "object" || input === null) return null;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function record(input: unknown, key: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null) return {};
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0]!.trim();
  return line.length > NAME_LIMIT ? `${line.slice(0, NAME_LIMIT - 1)}…` : line;
}

/** Codex's agent states (`CollabAgentStatus`) as the overview tells them. */
const CODEX_STATES: Record<string, NativeAgent["status"]> = {
  pendingInit: "running",
  running: "running",
  completed: "completed",
  errored: "failed",
  interrupted: "interrupted",
  shutdown: "interrupted",
  notFound: "unknown",
};

type ToolItem = Item & { kind: "tool_call" };
type Report = { status: string | null; message: string | null; at: number };

/**
 * The provider's own sub-agents in the loaded conversation, oldest first. Claude's Task call lasts as
 * long as its agent. Codex's spawnAgent call ends once the agent started: its state comes from the latest Codex
 * agent call (wait, sendInput…) that reported on that agent, by its thread id.
 */
export function nativeAgents(state: ConversationState | null): NativeAgent[] {
  if (!state) return [];
  const tools = [...state.items.values()]
    .filter((i): i is ToolItem => i.kind === "tool_call" && i.tool.kind === "other")
    .toSorted((a, b) => a.ordinal - b.ordinal);
  /** Codex: each agent's latest reported state and when, by its thread id. */
  const reported = new Map<string, Report>();
  for (const item of tools) {
    const name = item.tool.kind === "other" ? item.tool.name : "";
    if (name !== "spawn_agent" && !name.startsWith("collab_")) continue;
    for (const [id, value] of Object.entries(
      record(item.tool.kind === "other" ? item.tool.input : null, "agentsStates"),
    )) {
      reported.set(id, { status: field(value, "status"), message: field(value, "message"), at: item.updatedAt });
    }
  }
  return tools
    .filter((item) => item.tool.kind === "other" && SPAWN_TOOLS.has(item.tool.name))
    .map((item) => agentOf(item, item.tool.kind === "other" ? item.tool.input : null, reported));
}

function agentOf(item: ToolItem, input: unknown, reported: ReadonlyMap<string, Report>): NativeAgent {
  const description = field(input, "description");
  const prompt = field(input, "prompt");
  const base = {
    itemId: item.id,
    name: description ?? (prompt ? firstLine(prompt) : tr("overview.subAgentFallback")),
    type: field(input, "subagent_type") ?? field(input, "model"),
    startedAt: item.createdAt,
  };
  if (item.tool.kind !== "other" || item.tool.name !== "spawn_agent") {
    return {
      ...base,
      status: item.status,
      endedAt: item.status === "running" ? null : item.updatedAt,
      output: item.output,
    };
  }
  // Codex: the spawn call failing or still starting says it all; once started, only reports tell.
  if (item.status !== "completed") {
    return {
      ...base,
      status: item.status,
      endedAt: item.status === "running" ? null : item.updatedAt,
      output: item.output,
    };
  }
  const receivers =
    typeof input === "object" && input !== null ? (input as { receiverThreadIds?: unknown }).receiverThreadIds : null;
  const id = Array.isArray(receivers) && typeof receivers[0] === "string" ? receivers[0] : null;
  const last = id === null ? undefined : reported.get(id);
  const status = last?.status ? (CODEX_STATES[last.status] ?? "unknown") : "unknown";
  return {
    ...base,
    status,
    endedAt: status === "running" || status === "unknown" || !last ? null : last.at,
    output: last?.message ?? null,
  };
}

/** Where the agent may write: `computer` for full access, `none` for plan, else the working folder. */
export function writableScope(mode: PermissionMode): "computer" | "none" | "folder" {
  if (mode === "full") return "computer";
  if (mode === "plan") return "none";
  return "folder";
}
