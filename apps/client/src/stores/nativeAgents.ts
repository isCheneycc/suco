// Single source of truth for identifying provider-native sub-agent tools and parsing their model/effort metadata.
// Pure (no NSH imports) so node:test covers every path.
import { Effort, type ToolCall } from "@suco/protocol/client";
export {
  type CodexAgentStateEntry,
  type CodexCollabPayload,
  formatNativeAgentPath,
  isGenericNativeToolTitle,
  isTruncatedToolInput,
  parseCodexCollabPayload,
} from "@suco/shared";

export type NativeAgentToolKind = "spawn" | "collab" | "workflow";

const SPAWN_TOOL_NAMES = new Set(["spawn_agent", "invoke_subagent", "Task", "Agent"]);
const VALID_EFFORTS = new Set<string>(Effort.options);
const PAREN_EFFORT_RE = /^(.+?)\s*\((low|medium|high|xhigh|max|ultra)\)$/i;

const ANTIGRAVITY_MODEL_ALIASES: Record<string, string> = {
  flash: "Flash",
  flash_lite: "Flash Lite",
  pro: "Pro",
};

/**
 * Classifies provider-native agent-related tools while keeping Suco MCP `delegate_task` completely separate:
 * - `"spawn"`: launches a native sub-agent (`spawn_agent`, `invoke_subagent`, legacy `Task`/`Agent`, or `category: "agent"`)
 * - `"collab"`: Codex follow-up / status polling tools (`collab_*`) that update existing sub-agents without creating rows
 * - `"workflow"`: workflow runners (`run_workflow`) that are not single sub-agent instances
 */
export function nativeAgentToolKind(tool: ToolCall): NativeAgentToolKind | null {
  if (tool.kind !== "other") return null;
  if (tool.name === "run_workflow") return "workflow";
  if (tool.name.startsWith("collab_")) return "collab";
  if (SPAWN_TOOL_NAMES.has(tool.name) || tool.category === "agent") return "spawn";
  return null;
}

/** Whether `tool` spawns a provider-native sub-agent (never Suco's own `delegate_task`, never `run_workflow`). */
export function isNativeSubagentSpawn(tool: ToolCall): boolean {
  return nativeAgentToolKind(tool) === "spawn";
}

/** Whether `tool` runs a provider-native workflow (`run_workflow`). */
export function isNativeWorkflowTool(tool: ToolCall): boolean {
  return nativeAgentToolKind(tool) === "workflow";
}

/** Parses a known reasoning effort string, returning `null` when absent or unrecognized. */
export function parseEffort(raw: unknown): Effort | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  return VALID_EFFORTS.has(normalized) ? (normalized as Effort) : null;
}

export interface ParsedSubagentModel {
  model: string | null;
  effort: Effort | null;
  inherited: boolean;
}

/**
 * Parses Antigravity `invoke_subagent` `Model` input:
 * - omitted / `"inherit"` -> inherits parent turn's model & effort
 * - `"Gemini Neon (High)"` / `"Gemini Carbon (Medium)"` -> splits display name and effort
 * - `"flash"` / `"flash_lite"` / `"pro"` -> tier label with unknown (`null`) effort
 * - any other explicit string -> preserved verbatim with `effort: null`
 */
export function parseAntigravityModelSpec(
  raw: unknown,
  fallback: { model: string | null; effort: Effort | null },
): ParsedSubagentModel {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed === "" || trimmed.toLowerCase() === "inherit") {
    return { model: fallback.model, effort: fallback.effort, inherited: true };
  }
  const paren = PAREN_EFFORT_RE.exec(trimmed);
  if (paren) {
    return {
      model: paren[1]!.trim(),
      effort: paren[2]!.toLowerCase() as Effort,
      inherited: false,
    };
  }
  const alias = ANTIGRAVITY_MODEL_ALIASES[trimmed.toLowerCase()];
  if (alias) return { model: alias, effort: null, inherited: false };
  return { model: trimmed, effort: null, inherited: false };
}
