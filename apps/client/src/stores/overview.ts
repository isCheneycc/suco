// What the session's overview panel shows, worked out from the loaded conversation:
// the models that took part, the context the current model last reported, and the provider's own sub-agents.
// Pure (no NSH imports) so node:test can cover it.
import type {
  ContextCategory,
  Effort,
  Item,
  LiveSession,
  ModelSelection,
  ProviderId,
  ProviderSnapshot,
  Task,
  Thread,
  ToolItemStatus,
  Turn,
} from "@suco/protocol/client";
import type { ConversationState } from "./conversation.ts";
import { tr } from "./i18n.ts";
import {
  formatNativeAgentPath,
  isGenericNativeToolTitle,
  isNativeSubagentSpawn,
  isTruncatedToolInput,
  parseAntigravityModelSpec,
  parseCodexCollabPayload,
  parseEffort,
} from "./nativeAgents.ts";
import { EFFORT_ORDER } from "./providerEfforts.ts";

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
  /** Direct delegations using this model, even when the main conversation uses it too. */
  tasks?: Task[];
  /** Distinct concrete reasoning efforts observed across this model's turns/delegations. */
  efforts?: readonly Effort[];
  /** True when at least one turn/delegation ran with an unspecified effort. */
  hasUnspecifiedEffort?: boolean;
}

const keyOf = (s: ModelSelection) => `${s.provider}:${s.model}`;

function sortUniqueEfforts(efforts: Iterable<Effort>): Effort[] {
  const seen = new Set(efforts);
  return EFFORT_ORDER.filter((e) => seen.has(e));
}

function recordTurnEffort(turn: Pick<Turn, "model" | "appliedEffort" | "effortSource">): {
  effort: Effort | null;
  unspecified: boolean;
} {
  if (turn.effortSource !== undefined) {
    return { effort: turn.appliedEffort ?? null, unspecified: turn.effortSource === "unspecified" };
  }
  if (turn.appliedEffort !== undefined) {
    return { effort: turn.appliedEffort, unspecified: turn.appliedEffort === null };
  }
  if (turn.model.effort !== null) {
    return { effort: turn.model.effort, unspecified: false };
  }
  // Legacy historical turn without recorded effortSource: never rewrite history with current settings.
  return { effort: null, unspecified: false };
}

/** Models in the order they first worked on the thread; only models with at least one turn are listed. */
export function participatingModels(state: ConversationState | null, thread: Thread): ParticipatingModel[] {
  const byKey = new Map<string, ParticipatingModel & { last: number; effortSet: Set<Effort>; unspecified: boolean }>();
  const turns = state ? [...state.turns.values()].toSorted((a, b) => a.ordinal - b.ordinal) : [];
  for (const turn of turns) {
    const key = keyOf(turn.model);
    const known = byKey.get(key);
    const tokens = turn.usage ? turn.usage.inputTokens + turn.usage.outputTokens : 0;
    const running = turn.status === "pending" || turn.status === "running";
    const observed = recordTurnEffort(turn);
    if (known) {
      known.selection = turn.model;
      known.turns++;
      known.tokens += tokens;
      known.running ||= running;
      if (observed.effort !== null) known.effortSet.add(observed.effort);
      if (observed.unspecified) known.unspecified = true;
    } else {
      const effortSet = new Set<Effort>();
      if (observed.effort !== null) effortSet.add(observed.effort);
      byKey.set(key, {
        selection: turn.model,
        turns: 1,
        tokens,
        running,
        current: false,
        last: turn.ordinal,
        effortSet,
        unspecified: observed.unspecified,
      });
    }
  }
  const currentKey = keyOf(thread.model);
  const current = byKey.get(currentKey);
  if (current) current.selection = { ...current.selection, ...thread.model };
  return [...byKey.entries()].map(([key, { last: _last, effortSet, unspecified, ...model }]) => {
    const efforts = sortUniqueEfforts(effortSet);
    return {
      ...model,
      current: key === currentKey,
      ...(efforts.length > 0 ? { efforts } : {}),
      ...(unspecified ? { hasUnspecifiedEffort: true } : {}),
    };
  });
}

/**
 * Appends or merges models of delegated tasks started from `threadId` before `mergeSameModels`,
 * gathering actual applied efforts from loaded/active child turns (falling back to `resolveFallback(task.target)`).
 */
export function withDelegatedModels(args: {
  models: readonly ParticipatingModel[];
  threadId: string;
  tasks: Iterable<Task>;
  hasThread: (threadId: string) => boolean;
  childTurns?: (childThreadId: string) => readonly Turn[];
  resolveFallback?: (selection: ModelSelection) => Effort | null;
}): ParticipatingModel[] {
  const out: Array<ParticipatingModel & { effortSet: Set<Effort>; unspecified: boolean }> = args.models.map((m) => ({
    ...m,
    ...(m.tasks ? { tasks: [...m.tasks] } : {}),
    effortSet: new Set(m.efforts ?? []),
    unspecified: Boolean(m.hasUnspecifiedEffort),
  }));
  const upsertDelegated = (
    task: Task,
    selection: ModelSelection,
    running: boolean,
    efforts: ReadonlySet<Effort>,
    unspecified: boolean,
  ) => {
    const known = out.find((m) => m.selection.provider === selection.provider && m.selection.model === selection.model);
    if (known) {
      known.running ||= running;
      (known.tasks ??= []).push(task);
      for (const e of efforts) known.effortSet.add(e);
      if (unspecified) known.unspecified = true;
    } else {
      out.push({
        selection,
        turns: 0,
        tokens: 0,
        running,
        current: false,
        delegated: true,
        tasks: [task],
        effortSet: new Set(efforts),
        unspecified,
      });
    }
  };

  for (const task of args.tasks) {
    if (task.requesterThreadId !== args.threadId || !args.hasThread(task.childThreadId)) continue;
    const matchingTurns = (args.childTurns?.(task.childThreadId) ?? []).filter((t) => t.taskId === task.id);
    if (matchingTurns.length > 0) {
      // Group by each turn's actual `(provider, model)` so follow-ups on another model never contaminate `task.target`.
      const byModel = new Map<
        string,
        { selection: ModelSelection; running: boolean; effortSet: Set<Effort>; unspecified: boolean }
      >();
      for (const turn of matchingTurns) {
        const key = keyOf(turn.model);
        const entry = byModel.get(key) ?? {
          selection: turn.model,
          running: false,
          effortSet: new Set<Effort>(),
          unspecified: false,
        };
        entry.selection = turn.model;
        if (turn.status === "pending" || turn.status === "running") entry.running = true;
        const observed = recordTurnEffort(turn);
        if (observed.effort !== null) entry.effortSet.add(observed.effort);
        if (
          observed.unspecified ||
          (observed.effort === null &&
            turn.effortSource === undefined &&
            turn.appliedEffort === undefined &&
            turn.model.effort === null)
        ) {
          entry.unspecified = true;
        }
        byModel.set(key, entry);
      }
      for (const entry of byModel.values()) {
        upsertDelegated(task, entry.selection, entry.running, entry.effortSet, entry.unspecified);
      }
      continue;
    }

    const modelSelection = task.resultModel ?? task.target;
    const taskEfforts = new Set<Effort>();
    let taskUnspecified = false;
    if (task.resultEffortSource !== undefined) {
      if (task.resultAppliedEffort != null) taskEfforts.add(task.resultAppliedEffort);
      else taskUnspecified = true;
    } else if (task.status === "pending_approval" || task.status === "running") {
      if (modelSelection.effort !== null) {
        taskEfforts.add(modelSelection.effort);
      } else if (args.resolveFallback) {
        const resolved = args.resolveFallback(modelSelection);
        if (resolved !== null) taskEfforts.add(resolved);
        else taskUnspecified = true;
      } else {
        taskUnspecified = true;
      }
    } else if (modelSelection.effort !== null) {
      taskEfforts.add(modelSelection.effort);
    } else {
      // Terminal historical task without recorded resultEffortSource: never rewrite history with current settings.
      taskUnspecified = true;
    }

    upsertDelegated(task, modelSelection, task.status === "running", taskEfforts, taskUnspecified);
  }
  return out.map(({ effortSet, unspecified, ...model }) => {
    const efforts = sortUniqueEfforts(effortSet);
    return {
      ...model,
      ...(efforts.length > 0 ? { efforts } : {}),
      ...(unspecified ? { hasUnspecifiedEffort: true } : {}),
    };
  });
}

/**
 * Formats the reasoning-effort segment for an overview model avatar tooltip:
 * - No effort tiers on the model (e.g. Orchestrator) -> `null` (omitted)
 * - Multiple distinct efforts (or a concrete effort mixed with an unspecified turn) -> `"多个强度"` / `"Multiple efforts"`
 * - Single concrete effort -> `"推理强度 中"` / `"Reasoning Effort Medium"`
 * - Model supports effort tiers, but actual effort is unknown -> `"推理强度 默认"` / `"Reasoning Effort Default"`
 */
export function formatParticipatingEffort(args: {
  model: ParticipatingModel;
  supportsEfforts: boolean;
  fallbackEffort: Effort | null;
  effortLabel: (effort: Effort) => string;
  formatSingle: (label: string) => string;
  multipleLabel: string;
  defaultLabel: string;
}): string | null {
  const { model, supportsEfforts, fallbackEffort, effortLabel, formatSingle, multipleLabel, defaultLabel } = args;
  if (!supportsEfforts) return null;
  const observed = model.efforts ?? [];
  if (observed.length > 1 || (observed.length === 1 && model.hasUnspecifiedEffort)) {
    return multipleLabel;
  }
  if (observed.length === 1) {
    return formatSingle(effortLabel(observed[0]!));
  }
  // When turns ran with unspecified/unrecorded effort, never retroactively overwrite history with current settings.
  if (model.hasUnspecifiedEffort || model.turns > 0) {
    return formatSingle(defaultLabel);
  }
  const single = model.selection.effort ?? fallbackEffort;
  if (single !== null) {
    return formatSingle(effortLabel(single));
  }
  return formatSingle(defaultLabel);
}

/** Compare model ids and display names independently of punctuation and case. */
const comparable = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** Prefer an exact catalog id, then match the normalized id or label. */
export function catalogNameOf(id: string, models: readonly { id: string; label: string }[]): string | null {
  const own = models.find((m) => m.id === id);
  if (own) return own.label;
  const key = comparable(id);
  return models.find((m) => comparable(m.id) === key || comparable(m.label) === key)?.label ?? null;
}

/** Use the resolved model id to group aliases when the provider supplies one. */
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
 * One entry a model, where two ids name the same one (an alias and the id it stands for, as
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
    const mergedEfforts =
      known.efforts !== undefined || model.efforts !== undefined
        ? sortUniqueEfforts([...(known.efforts ?? []), ...(model.efforts ?? [])])
        : undefined;
    const hasUnspecifiedEffort = Boolean(known.hasUnspecifiedEffort || model.hasUnspecifiedEffort);
    byName.set(key, {
      selection: !known.current && model.current ? model.selection : known.selection,
      turns: known.turns + model.turns,
      tokens: known.tokens + model.tokens,
      running: known.running || model.running,
      current: known.current || model.current,
      ...(delegated ? { delegated } : {}),
      ...(known.tasks || model.tasks ? { tasks: [...(known.tasks ?? []), ...(model.tasks ?? [])] } : {}),
      ...(mergedEfforts && mergedEfforts.length > 0 ? { efforts: mergedEfforts } : {}),
      ...(hasUnspecifiedEffort ? { hasUnspecifiedEffort: true } : {}),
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

/** A child can have turns under both an alias and its resolved id. Show it once, active work first. */
export function modelChildTasks(model: ParticipatingModel): Task[] {
  const byChild = new Map(model.tasks?.map((task) => [task.childThreadId, task]));
  return [...byChild.values()].toSorted(
    (a, b) => Number(b.status === "running") - Number(a.status === "running") || b.number - a.number,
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

/** Context row ids by group; a row it does not know (a later CLI's, one without an id) is `other`. */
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

export type NativeAgentStatus = ToolItemStatus | "launched" | "unknown";

export interface NativeAgent {
  itemId: string;
  /** What it was asked to do: Role / description, else the start of the prompt. */
  name: string;
  /** Provider that owns this native sub-agent when identifiable. */
  provider: ProviderId | null;
  /** Sub-agent's model id or label when known. */
  model: string | null;
  /** Sub-agent's reasoning effort when known (never fabricated). */
  effort: Effort | null;
  /** Sub-agent role/type tag (e.g. `research`, `Explore`, or Codex model). */
  type: string | null;
  /** Full task description / prompt for inline expansion before output exists. */
  prompt: string | null;
  /**
   * Lifecycle state:
   * - `launched`: background launch confirmed (Antigravity `invoke_subagent`, or Codex `spawn_agent` / `pendingInit` before running/terminal report)
   * - `unknown`: Codex reported `notFound` or unrecognized state
   */
  status: NativeAgentStatus;
  /** True when the provider does not stream completion updates after a background launch (Antigravity). */
  noFollowUpStatus?: boolean;
  startedAt: number;
  /** Latest known activity timestamp (spawn completion or latest Codex state report), used for overview ordering. */
  lastActivityAt: number;
  /** When it was last seen ending; `null` while running, background-launched, or unknown. */
  endedAt: number | null;
  output: string | null;
}

const NAME_LIMIT = 80;

function field(input: unknown, ...keys: string[]): string | null {
  if (typeof input !== "object" || input === null) return null;
  const rec = input as Record<string, unknown>;
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0]!.trim();
  return line.length > NAME_LIMIT ? `${line.slice(0, NAME_LIMIT - 1)}…` : line;
}

/** Codex's agent states (`CollabAgentStatus`) as the overview tells them. */
const CODEX_STATES: Record<string, NativeAgentStatus> = {
  pendingInit: "launched",
  running: "running",
  completed: "completed",
  errored: "failed",
  interrupted: "interrupted",
  shutdown: "interrupted",
  notFound: "unknown",
};

type ToolItem = Item & { kind: "tool_call" };
type Report = {
  status: string;
  message: string | null;
  at: number;
  ordinal: number;
  startup: boolean;
};

function isTerminalCodexStatus(status: string): boolean {
  return status === "completed" || status === "errored" || status === "interrupted" || status === "shutdown";
}

function compareReportOrder(a: { at: number; ordinal: number }, b: { at: number; ordinal: number }): number {
  return a.at !== b.at ? a.at - b.at : a.ordinal - b.ordinal;
}

function resolveCodexReports(reports: readonly Report[]): Report | undefined {
  if (reports.length === 0) return undefined;
  const nonStartup = reports.filter((r) => !r.startup);
  let winner: Report;
  if (nonStartup.length > 0) {
    winner = nonStartup.reduce((best, cur) => (compareReportOrder(cur, best) >= 0 ? cur : best));
  } else {
    // Only startup snapshots (`pendingInit` / `running` on `spawn_agent`): never downgrade confirmed `running` to `pendingInit`.
    const running = reports.filter((r) => r.status === "running");
    const pool = running.length > 0 ? running : reports;
    winner = pool.reduce((best, cur) => (compareReportOrder(cur, best) >= 0 ? cur : best));
  }
  if (winner.message !== null) return winner;
  // Order-independent same-round message preservation: find the latest report with the same status carrying a
  // message that did not precede a newer `running` round boundary.
  let roundBoundary: { at: number; ordinal: number } | null = null;
  for (const r of reports) {
    if (r.status === "running" && compareReportOrder(r, winner) < 0) {
      if (!roundBoundary || compareReportOrder(r, roundBoundary) > 0) {
        roundBoundary = { at: r.at, ordinal: r.ordinal };
      }
    }
  }
  let bestWithMsg: Report | null = null;
  for (const r of reports) {
    if (r.status !== winner.status || r.message === null) continue;
    if (roundBoundary && compareReportOrder(r, roundBoundary) < 0) continue;
    if (!bestWithMsg || compareReportOrder(r, bestWithMsg) >= 0) bestWithMsg = r;
  }
  return bestWithMsg ? { ...winner, message: bestWithMsg.message } : winner;
}

/**
 * The provider's own sub-agents in the loaded conversation, oldest first:
 * - Codex `spawn_agent`: launch completion yields `"launched"` (including `pendingInit`) until a state report on
 *   `spawn_agent` or a later `collab_*` call reports `running` or a terminal state; reports aggregate
 *   order-independently per `agentThreadId` so late startup snapshots never overwrite terminal states and
 *   message-less terminal reports retain non-null output from the same execution round.
 * - Antigravity `invoke_subagent`: background launch completion yields `"launched"` (`noFollowUpStatus: true`) rather
 *   than falsely claiming `"completed"`.
 */
export function nativeAgents(state: ConversationState | null, thread?: Thread | null): NativeAgent[] {
  if (!state) return [];
  const tools = [...state.items.values()]
    .filter((i): i is ToolItem => i.kind === "tool_call" && i.tool.kind === "other")
    .toSorted((a, b) => a.ordinal - b.ordinal);
  /** Codex: all reported states per agent thread id, plus latest interaction timestamp (e.g. `collab_interacted`). */
  const rawReports = new Map<string, Report[]>();
  const interactedAt = new Map<string, number>();
  for (const item of tools) {
    const name = item.tool.kind === "other" ? item.tool.name : "";
    if (name !== "spawn_agent" && !name.startsWith("collab_")) continue;
    const payload = parseCodexCollabPayload(item.tool.kind === "other" ? item.tool.input : null);
    if (!payload) continue;
    const itemAt = payload.eventAt ?? item.updatedAt;
    if (name === "collab_interacted") {
      for (const id of payload.receiverThreadIds) {
        interactedAt.set(id, Math.max(interactedAt.get(id) ?? 0, itemAt));
      }
    }
    for (const [id, entry] of Object.entries(payload.agentsStates)) {
      if (entry.status === null) continue;
      const report: Report = {
        status: entry.status,
        message: entry.message,
        at: entry.eventAt ?? itemAt,
        ordinal: item.ordinal,
        startup: name === "spawn_agent" && !isTerminalCodexStatus(entry.status),
      };
      const list = rawReports.get(id);
      if (list) list.push(report);
      else rawReports.set(id, [report]);
    }
  }
  const reported = new Map<string, Report>();
  for (const [id, list] of rawReports) {
    const resolved = resolveCodexReports(list);
    if (resolved) reported.set(id, resolved);
  }
  const out: NativeAgent[] = [];
  const codexMetaByThreadId = new Map<
    string,
    { index: number; hasExplicitDescription: boolean; hasAgentPath: boolean; hasPrompt: boolean }
  >();
  for (const item of tools) {
    if (!isNativeSubagentSpawn(item.tool)) continue;
    const input = item.tool.kind === "other" ? item.tool.input : null;
    const parentTurn = state.turns.get(item.turnId) ?? null;
    const produced = agentsOf(item, input, reported, interactedAt, parentTurn, thread ?? null);
    if (item.tool.kind === "other" && item.tool.name === "spawn_agent" && produced.length === 1) {
      const candidate = produced[0]!;
      const payload = parseCodexCollabPayload(input);
      const codexId = payload?.receiverThreadIds[0] ?? null;
      const candHasDesc = Boolean(payload?.description);
      const candHasPath = payload !== null && formatNativeAgentPath(payload.agentPath) !== null;
      const candHasPrompt = Boolean(payload?.prompt);
      const existingMeta = codexId === null ? undefined : codexMetaByThreadId.get(codexId);
      if (existingMeta !== undefined) {
        const prev = out[existingMeta.index]!;
        // Order-independent precedence:
        // - name: explicit description > subAgentActivity agentPath > prompt first line > fallback
        // - model/effort: subAgentActivity (resolved) > legacy spawnAgent (requested)
        // - prompt: whichever entry carries the prompt
        const candNameRank = candHasDesc ? 3 : candHasPath ? 2 : candHasPrompt ? 1 : 0;
        const prevNameRank = existingMeta.hasExplicitDescription
          ? 3
          : existingMeta.hasAgentPath
            ? 2
            : existingMeta.hasPrompt
              ? 1
              : 0;
        const preferCandModel = candHasPath && !existingMeta.hasAgentPath;
        const mergedStatus = candidate.lastActivityAt >= prev.lastActivityAt ? candidate.status : prev.status;
        const mergedEndedAt = candidate.lastActivityAt >= prev.lastActivityAt ? candidate.endedAt : prev.endedAt;
        const mergedModel = preferCandModel ? (candidate.model ?? prev.model) : (prev.model ?? candidate.model);
        const mergedEffort = preferCandModel ? (candidate.effort ?? prev.effort) : (prev.effort ?? candidate.effort);
        out[existingMeta.index] = {
          ...prev,
          name: candNameRank > prevNameRank ? candidate.name : prev.name,
          model: mergedModel,
          effort: mergedEffort,
          type: mergedModel,
          prompt: prev.prompt ?? candidate.prompt,
          status: mergedStatus,
          startedAt: Math.min(prev.startedAt, candidate.startedAt),
          lastActivityAt: Math.max(prev.lastActivityAt, candidate.lastActivityAt),
          endedAt: mergedEndedAt,
          output: candidate.output ?? prev.output,
        };
        existingMeta.hasExplicitDescription ||= candHasDesc;
        existingMeta.hasAgentPath ||= candHasPath;
        existingMeta.hasPrompt ||= candHasPrompt;
        continue;
      }
      out.push(candidate);
      if (codexId !== null) {
        codexMetaByThreadId.set(codexId, {
          index: out.length - 1,
          hasExplicitDescription: candHasDesc,
          hasAgentPath: candHasPath,
          hasPrompt: candHasPrompt,
        });
      }
      continue;
    }
    out.push(...produced);
  }
  return out;
}

function parentFallbackFor(
  provider: ProviderId,
  turn: Turn | null,
  thread: Thread | null,
): { model: string | null; effort: Effort | null } {
  if (turn && turn.model.provider === provider) {
    return { model: turn.model.model, effort: recordTurnEffort(turn).effort };
  }
  if (thread && thread.model.provider === provider) {
    return { model: thread.model.model, effort: thread.model.effort ?? null };
  }
  return { model: null, effort: null };
}

function antigravityAgentOf(
  item: ToolItem,
  entry: unknown,
  itemId: string,
  toolTitle: string | null,
  fallback: { model: string | null; effort: Effort | null },
): NativeAgent {
  const truncated = isTruncatedToolInput(entry);
  const role = truncated ? null : field(entry, "Role", "role", "Description", "description");
  const prompt = truncated ? null : field(entry, "Prompt", "prompt");
  const typeName = truncated ? null : field(entry, "TypeName", "typeName");
  const rawModel =
    !truncated && typeof entry === "object" && entry !== null
      ? ((entry as Record<string, unknown>).Model ?? (entry as Record<string, unknown>).model)
      : undefined;
  const parsed = truncated ? { model: null, effort: null } : parseAntigravityModelSpec(rawModel, fallback);
  const meaningfulTitle = toolTitle && !isGenericNativeToolTitle(toolTitle, "invoke_subagent") ? toolTitle : null;
  const name = role ?? meaningfulTitle ?? (prompt ? firstLine(prompt) : tr("overview.subAgentFallback"));

  if (item.status === "completed") {
    return {
      itemId,
      name,
      provider: "antigravity",
      model: parsed.model,
      effort: parsed.effort,
      type: typeName,
      prompt,
      status: "launched",
      noFollowUpStatus: true,
      startedAt: item.createdAt,
      lastActivityAt: item.updatedAt,
      endedAt: null,
      output: null,
    };
  }
  return {
    itemId,
    name,
    provider: "antigravity",
    model: parsed.model,
    effort: parsed.effort,
    type: typeName,
    prompt,
    status: item.status,
    startedAt: item.createdAt,
    lastActivityAt: item.updatedAt,
    endedAt: item.status === "running" ? null : item.updatedAt,
    output: item.status === "running" ? null : item.output,
  };
}

function agentsOf(
  item: ToolItem,
  input: unknown,
  reported: ReadonlyMap<string, Report>,
  interactedAt: ReadonlyMap<string, number>,
  parentTurn: Turn | null,
  thread: Thread | null,
): NativeAgent[] {
  const toolName = item.tool.kind === "other" ? item.tool.name : "";
  const toolTitle = item.tool.kind === "other" && item.tool.title?.trim() ? item.tool.title.trim() : null;

  if (toolName === "invoke_subagent") {
    const fallback = parentFallbackFor("antigravity", parentTurn, thread);
    const batch =
      typeof input === "object" && input !== null && Array.isArray((input as { Subagents?: unknown }).Subagents)
        ? ((input as { Subagents: unknown[] }).Subagents as unknown[])
        : null;
    if (batch && batch.length > 0) {
      return batch.map((entry, idx) =>
        antigravityAgentOf(item, entry, `${item.id}:${idx}`, batch.length === 1 ? toolTitle : null, fallback),
      );
    }
    return [antigravityAgentOf(item, input, item.id, toolTitle, fallback)];
  }

  if (toolName === "spawn_agent") {
    const payload = parseCodexCollabPayload(input);
    const prompt = payload?.prompt ?? null;
    const description = payload?.description ?? null;
    const pathName = payload ? formatNativeAgentPath(payload.agentPath) : null;
    const model = payload?.model ?? null;
    const effort = payload ? parseEffort(payload.reasoningEffort ?? payload.effort) : null;
    const base = {
      itemId: item.id,
      name: description ?? pathName ?? (prompt ? firstLine(prompt) : tr("overview.subAgentFallback")),
      provider: "codex" as const,
      model,
      effort,
      type: model,
      prompt,
      startedAt: item.createdAt,
    };
    if (item.status !== "completed") {
      return [
        {
          ...base,
          status: item.status,
          lastActivityAt: item.updatedAt,
          endedAt: item.status === "running" ? null : item.updatedAt,
          output: item.output,
        },
      ];
    }
    const id = payload?.receiverThreadIds[0] ?? null;
    const last = id === null ? undefined : reported.get(id);
    const touchedAt = id === null ? 0 : (interactedAt.get(id) ?? 0);
    if (!last) {
      return [
        {
          ...base,
          status: "launched",
          lastActivityAt: Math.max(item.updatedAt, touchedAt),
          endedAt: null,
          output: null,
        },
      ];
    }
    const status = CODEX_STATES[last.status] ?? "unknown";
    return [
      {
        ...base,
        status,
        lastActivityAt: Math.max(item.updatedAt, last.at, touchedAt),
        endedAt: status === "running" || status === "launched" || status === "unknown" ? null : last.at,
        output: last.message ?? null,
      },
    ];
  }

  const truncated = isTruncatedToolInput(input);
  const description = truncated ? null : field(input, "description", "Role", "role");
  const prompt = truncated ? null : field(input, "prompt", "Prompt");
  const model = truncated ? null : field(input, "model");
  const provider = parentTurn?.model.provider ?? thread?.model.provider ?? null;
  return [
    {
      itemId: item.id,
      name: description ?? toolTitle ?? (prompt ? firstLine(prompt) : tr("overview.subAgentFallback")),
      provider,
      model,
      effort: null,
      type: truncated ? null : (field(input, "subagent_type") ?? model),
      prompt,
      status: item.status,
      startedAt: item.createdAt,
      lastActivityAt: item.updatedAt,
      endedAt: item.status === "running" ? null : item.updatedAt,
      output: item.output,
    },
  ];
}

/**
 * Overview display order for native sub-agents:
 * 1. Confirmed `running` agents first (most recent activity first).
 * 2. All other states (`launched`, `completed`, `failed`, `declined`, `interrupted`, `unknown`) by most recent
 *    activity (`lastActivityAt`) descending; ties keep newer-created entries first.
 * `launched` and `unknown` intentionally do NOT get `running` top pinning.
 */
export function orderOverviewAgents(agents: readonly NativeAgent[]): NativeAgent[] {
  return agents
    .map((agent, index) => ({ agent, index }))
    .toSorted((a, b) => {
      const aRun = a.agent.status === "running" ? 1 : 0;
      const bRun = b.agent.status === "running" ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      if (a.agent.lastActivityAt !== b.agent.lastActivityAt) return b.agent.lastActivityAt - a.agent.lastActivityAt;
      return b.index - a.index;
    })
    .map((entry) => entry.agent);
}

/** During a turn the running provider owns the policy. An idle process may be replaced before the next turn. */
export function writableScope(
  thread: Pick<Thread, "model" | "permissionMode">,
  session?: Pick<LiveSession, "state" | "provider" | "appliedPermissionMode">,
  active?: Pick<Turn, "model" | "status">,
  snapshots?:
    | readonly (Pick<ProviderSnapshot, "provider"> & {
        capabilities: Pick<ProviderSnapshot["capabilities"], "writableScope">;
      })[]
    | null,
): "computer" | "none" | "folder" | "provider_policy" | "unconfirmed" {
  if (session?.state === "opening" || (session?.state === "open" && session.appliedPermissionMode === null)) {
    return "unconfirmed";
  }
  if (
    active &&
    (active.status !== "running" || session?.state !== "open" || active.model.provider !== session.provider)
  ) {
    return "unconfirmed";
  }
  const mode = active ? session?.appliedPermissionMode : thread.permissionMode;
  if (!mode) return "unconfirmed";
  if (mode === "full") return "computer";
  if (mode === "plan") return "none";
  const provider = (active ?? thread).model.provider;
  const scope = snapshots?.find((s) => s.provider === provider)?.capabilities.writableScope;
  if (scope === "workspace") return "folder";
  if (scope === "provider_policy") return "provider_policy";
  return "unconfirmed";
}
