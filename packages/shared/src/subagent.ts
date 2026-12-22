// Shared typed contract and pure helpers for provider-native sub-agent tool payloads.
// Used by both Agent Host (Codex mapping, SessionManager async terminal updates) and Client (overview & tool display)
// so neither side duplicates ad-hoc `Record<string, unknown>` parsing.
// Pure TS: no Node built-ins, no DOM, no eval / new Function.

export interface CodexAgentStateEntry {
  readonly status: string | null;
  readonly message: string | null;
  readonly eventAt?: number;
}

export interface CodexCollabPayload {
  readonly prompt: string | null;
  readonly description?: string | null;
  readonly model: string | null;
  readonly reasoningEffort?: string;
  readonly effort?: string;
  readonly agentPath?: string;
  readonly eventAt?: number;
  readonly receiverThreadIds: readonly string[];
  readonly agentsStates: Readonly<Record<string, CodexAgentStateEntry>>;
}

export interface AsyncSubAgentTerminalUpdate {
  readonly agentId: string;
  readonly status: string;
  readonly message: string | null;
  readonly eventAt: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function rawString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function finitePositiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** True when a stored tool input was truncated by Host's `TOOL_INPUT_LIMIT` cap into `{ truncated: true, ... }`. */
export function isTruncatedToolInput(input: unknown): boolean {
  const rec = asRecord(input);
  return rec !== null && rec.truncated === true;
}

/** Formats a Codex `subAgentActivity.agentPath` (e.g. `"/root/first"` -> `"first"`), returning `null` when empty. */
export function formatNativeAgentPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.trim().replace(/^\/+|\/+$/g, "");
  if (cleaned.startsWith("root/")) cleaned = cleaned.slice("root/".length).replace(/^\/+/, "");
  if (cleaned === "" || cleaned === "root") return null;
  return cleaned;
}

/** True when a provider title is just a placeholder echoing the raw tool name (e.g. `"Run invoke_subagent"`). */
export function isGenericNativeToolTitle(title: string, toolName: string): boolean {
  const normalized = title.replace(/\s+/g, " ").trim().toLowerCase();
  const target = toolName.trim().toLowerCase();
  return target !== "" && (normalized === target || normalized === `run ${target}`);
}

/**
 * Parses a Codex `spawn_agent` / `collab_*` `tool.input` bag into a typed `CodexCollabPayload`.
 * Returns `null` for non-object or Host-truncated inputs so callers never read synthetic truncation fields.
 */
export function parseCodexCollabPayload(rawInput: unknown): CodexCollabPayload | null {
  if (isTruncatedToolInput(rawInput)) return null;
  const rec = asRecord(rawInput);
  if (!rec) return null;

  const receiverThreadIds: string[] = [];
  if (Array.isArray(rec.receiverThreadIds)) {
    for (const entry of rec.receiverThreadIds) {
      const id = nonEmptyString(entry);
      if (id !== null) receiverThreadIds.push(id);
    }
  }

  const stateEntries: Array<[string, CodexAgentStateEntry]> = [];
  const rawStates = asRecord(rec.agentsStates);
  if (rawStates) {
    for (const [id, value] of Object.entries(rawStates)) {
      const stateRec = asRecord(value);
      if (!stateRec) continue;
      const status = nonEmptyString(stateRec.status);
      const message = nonEmptyString(stateRec.message);
      const eventAt = finitePositiveNumber(stateRec.eventAt);
      stateEntries.push([
        id,
        {
          status,
          message,
          ...(eventAt !== null ? { eventAt } : {}),
        },
      ]);
    }
  }
  const agentsStates = Object.fromEntries(stateEntries) as Record<string, CodexAgentStateEntry>;

  const prompt = nonEmptyString(rec.prompt);
  const description = nonEmptyString(rec.description);
  const model = nonEmptyString(rec.model);
  const reasoningEffort = nonEmptyString(rec.reasoningEffort);
  const effort = nonEmptyString(rec.effort);
  const agentPath = rawString(rec.agentPath);
  const eventAt = finitePositiveNumber(rec.eventAt);

  return {
    prompt,
    ...(description !== null ? { description } : {}),
    model,
    ...(reasoningEffort !== null ? { reasoningEffort } : {}),
    ...(effort !== null ? { effort } : {}),
    ...(agentPath !== null && agentPath.trim() !== "" ? { agentPath } : {}),
    ...(eventAt !== null ? { eventAt } : {}),
    receiverThreadIds,
    agentsStates,
  };
}

/**
 * Extracts a normalized async sub-agent terminal update from a Codex `collab_completed` / `collab_interrupted`
 * tool call. Returns `null` when the tool is not an async terminal update or lacks an agent id.
 */
export function extractCodexAsyncTerminalUpdate(
  toolName: string,
  rawInput: unknown,
): AsyncSubAgentTerminalUpdate | null {
  if (toolName !== "collab_completed" && toolName !== "collab_interrupted") return null;
  const payload = parseCodexCollabPayload(rawInput);
  if (!payload) return null;
  const agentId = payload.receiverThreadIds[0] ?? null;
  if (!agentId) return null;
  const entry = payload.agentsStates[agentId];
  return {
    agentId,
    status: entry?.status ?? (toolName === "collab_interrupted" ? "interrupted" : "completed"),
    message: entry?.message ?? null,
    eventAt: entry?.eventAt ?? payload.eventAt ?? null,
  };
}

function isTerminalCodexAgentStatus(status: string | null | undefined): boolean {
  return status === "completed" || status === "errored" || status === "interrupted" || status === "shutdown";
}

/**
 * Immutably merges a late async terminal update into an existing `spawn_agent` tool input if it owns `update.agentId`.
 * - Enforces timestamp monotonicity: rejects updates strictly older than an existing state's timestamp so out-of-order
 *   async notifications never regress a newer terminal state.
 * - Uses `receivedAt` (clamped >= previous timestamp) when the provider omits `eventAt`, preventing overview projection
 *   from falling back to the earlier `spawn_agent` launch timestamp.
 * - Returns `null` when `existingInput` does not match `update.agentId` or when the update is stale/idempotent.
 */
export function mergeCodexAgentStateIntoSpawnInput(
  existingInput: unknown,
  update: AsyncSubAgentTerminalUpdate,
  receivedAt?: number,
): Record<string, unknown> | null {
  const existingRec = asRecord(existingInput);
  if (!existingRec || isTruncatedToolInput(existingRec)) return null;
  const existingPayload = parseCodexCollabPayload(existingRec);
  if (!existingPayload || !existingPayload.receiverThreadIds.includes(update.agentId)) return null;

  const prevEntry = Object.hasOwn(existingPayload.agentsStates, update.agentId)
    ? existingPayload.agentsStates[update.agentId]
    : undefined;
  const prevAt = prevEntry?.eventAt ?? existingPayload.eventAt ?? 0;
  const fallbackAt = finitePositiveNumber(receivedAt);
  const effectiveAt =
    update.eventAt !== null ? update.eventAt : fallbackAt !== null ? Math.max(fallbackAt, prevAt) : null;

  // Reject strictly older updates (either against an explicit prior entry timestamp or an existing terminal state).
  if (effectiveAt !== null && prevAt > 0 && effectiveAt < prevAt) {
    if (prevEntry?.eventAt !== undefined || isTerminalCodexAgentStatus(prevEntry?.status)) {
      return null;
    }
  }

  // Preserve a prior message only when the incoming terminal omits one AND belongs to the same round/status
  // (either upgrading from non-terminal or repeating the same terminal status; never bleed a prior round's output
  // into a different terminal outcome like `completed` -> `interrupted`).
  const canKeepPrevMessage =
    prevEntry !== undefined && (!isTerminalCodexAgentStatus(prevEntry.status) || prevEntry.status === update.status);
  const nextMessage = update.message ?? (canKeepPrevMessage ? prevEntry.message : null);

  // Idempotent no-op check so duplicate notifications don't rewrite history items.
  if (
    prevEntry !== undefined &&
    prevEntry.status === update.status &&
    prevEntry.message === nextMessage &&
    (prevEntry.eventAt ?? null) === effectiveAt
  ) {
    return null;
  }

  const existingRawStates = asRecord(existingRec.agentsStates);
  const nextStates: Record<string, unknown> = existingRawStates
    ? Object.fromEntries(Object.entries(existingRawStates))
    : {};
  nextStates[update.agentId] = {
    status: update.status,
    message: nextMessage,
    ...(effectiveAt !== null ? { eventAt: effectiveAt } : {}),
  };

  return {
    ...existingRec,
    agentsStates: nextStates,
  };
}
