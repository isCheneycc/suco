// Provider-agnostic tool activity classification: maps any `ToolCall` onto the closed `ActivityActionKind`
// vocabulary (`ActivityKind | "research"`), sharing `describeTool` from `toolDisplay.ts` as the single semantic
// source of truth so icon, category, label, live structured display, and command-merge eligibility stay aligned.
// Pure (no NSH imports) so `node:test` covers every classification path.
import type { ToolCall } from "@suco/protocol/client";
import { tr } from "./i18n.ts";
import { formatNativeAgentPath, isGenericNativeToolTitle } from "./nativeAgents.ts";
import {
  type ActivityKind,
  clip,
  describeTool,
  isNativeAgentTool,
  LIVE_SLOT_MARKER,
  type LiveHeadlineDisplay,
  plainHeadlineDisplay,
  targetHeadlineDisplay,
  type ToolIconKind,
  type ToolLabelOptions,
} from "./toolDisplay.ts";

/** Closed provider-agnostic semantic action vocabulary for live indicators. */
export type ActivityActionKind = ActivityKind | "research";

export type ToolActionKind = Exclude<ActivityActionKind, "thinking">;

export interface ClassifiedToolAction {
  readonly action: ToolActionKind;
  readonly icon: ToolIconKind;
  /** Coarse provider-agnostic status phrase (e.g. "读取文件", "搜索网页", "调研"). */
  readonly categoryLabel: string;
  /** Specific human-readable action + target for expanded rows (e.g. "读取 EpisodeRow.tsx"). */
  readonly detailLabel: string;
  /** Single localized structured representation for live single-line header rendering and search. */
  readonly liveDisplay: LiveHeadlineDisplay;
  /** True only for opaque/generic shell commands eligible for consecutive command merging & live ordinal counting. */
  readonly isGenericCommand: boolean;
}

const RESEARCH_SUBAGENT_TYPES = new Set(["research", "researcher", "explore", "explorer", "codebase_researcher"]);
const RESEARCH_ROLE_PATTERN = /\b(?:research(?:er)?|explor(?:e|er))\b|调研|探索/i;

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const v = record[key];
    if (typeof v !== "string") continue;
    const trimmed = v.replace(/\s+/g, " ").trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

function isResearchSubagent(tool: Extract<ToolCall, { kind: "other" }>): boolean {
  if (!isNativeAgentTool(tool)) return false;
  const input = recordOf(tool.input);
  const subType = stringField(input, "TypeName", "subagent_type", "agent_type", "agentType", "type");
  if (subType && RESEARCH_SUBAGENT_TYPES.has(subType.toLowerCase())) return true;
  const role = stringField(input, "Role", "role");
  if (role && RESEARCH_ROLE_PATTERN.test(role)) return true;
  if (tool.title && RESEARCH_ROLE_PATTERN.test(tool.title)) return true;
  return false;
}

function researchTopic(tool: Extract<ToolCall, { kind: "other" }>): string | null {
  const input = recordOf(tool.input);
  const rawTitle = tool.title?.replace(/\s+/g, " ").trim() || null;
  const explicitTitle = rawTitle && !isGenericNativeToolTitle(rawTitle, tool.name) ? rawTitle : null;
  return (
    stringField(input, "description", "Description", "Role", "role") ??
    formatNativeAgentPath(input.agentPath) ??
    explicitTitle ??
    stringField(input, "Prompt", "prompt")
  );
}

/**
 * Classifies a `ToolCall` into a provider-agnostic activity descriptor:
 * - Read-only research/exploration subagents map to `"research"`.
 * - Everything else delegates directly to `describeTool` in `toolDisplay.ts`.
 */
export function classifyToolActivity(tool: ToolCall, options?: ToolLabelOptions): ClassifiedToolAction {
  if (tool.kind === "other" && isResearchSubagent(tool)) {
    const topic = researchTopic(tool);
    const clipped = topic ? clip(topic) : null;
    return {
      action: "research",
      icon: "search",
      categoryLabel: tr("tools.activity.research"),
      detailLabel: clipped ? tr("tools.other.researchNamed", { topic: clipped }) : tr("tools.other.researchDefault"),
      liveDisplay: clipped
        ? targetHeadlineDisplay("research", tr("tools.live.researchingTarget", { target: LIVE_SLOT_MARKER }), clipped)
        : plainHeadlineDisplay("research", tr("tools.live.researching")),
      isGenericCommand: false,
    };
  }
  const sem = describeTool(tool, options);
  return {
    action: sem.activity.kind,
    icon: sem.icon,
    categoryLabel: sem.activity.liveLabel,
    detailLabel: sem.label,
    liveDisplay: sem.liveDisplay,
    isGenericCommand: sem.isGenericCommand,
  };
}
