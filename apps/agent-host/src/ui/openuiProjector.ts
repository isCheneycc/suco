// Bounded, side-effect-free, taint-propagating deterministic initial visible text projector for OpenUI blocks.
// Used by Host SQLite FTS5 (`suco_assistant_search_text`), global ⌘K search, Markdown export, and transient
// `openUiSearch` wire projection for client ⌘F. Never executes queries, mutations, network calls, or clock/RNG.
import { OPENUI_FENCE_LANGUAGE, type OpenUiSearchEntry } from "@suco/protocol";
import { fingerprintOpenUiFenceBody, scanNativeUiCandidateFences, UI_BLOCK_MAX_RAW_BYTES } from "@suco/shared";
import { parseOpenUiProgram } from "./openuiAst.ts";
import {
  BoundedOpenUiEvaluator,
  OPENUI_PROJECTOR_MAX_EACH_ITEMS,
  OPENUI_PROJECTOR_MAX_EVAL_DEPTH,
  OPENUI_PROJECTOR_MAX_EVAL_STEPS,
  OPENUI_PROJECTOR_MAX_OUTPUT_CHARS,
  OPENUI_PROJECTOR_MAX_RENDER_NODES,
  OPENUI_PROJECTOR_MAX_STRING_CHARS,
} from "./openuiEvaluation.ts";
import { evalBuiltinFunction } from "./openuiFunctions.ts";
import { isSupportedOpenUiEntryRoot } from "./openuiPolicy.ts";
import { collectVisibleText } from "./openuiVisibleText.ts";

export {
  OPENUI_PROJECTOR_MAX_EACH_ITEMS,
  OPENUI_PROJECTOR_MAX_EVAL_DEPTH,
  OPENUI_PROJECTOR_MAX_EVAL_STEPS,
  OPENUI_PROJECTOR_MAX_OUTPUT_CHARS,
  OPENUI_PROJECTOR_MAX_RENDER_NODES,
  OPENUI_PROJECTOR_MAX_STRING_CHARS,
};

/**
 * Deterministically projects one OpenUI Lang block to its initially visible searchable text under strict
 * pre-parse, policy, and evaluation budgets. Never throws, never triggers side effects, rejects unsupported
 * dynamic roots identically to Swift, and skips volatile or semantically truncated values.
 */
export function projectOpenUiInitialVisibleText(source: string): string {
  if (typeof source !== "string" || source.trim().length === 0) return "";
  if (Buffer.byteLength(source, "utf8") > UI_BLOCK_MAX_RAW_BYTES) return "";
  try {
    const parsed = parseOpenUiProgram(source, { strict: false });
    if (!parsed.ok || !isSupportedOpenUiEntryRoot(parsed.program)) return "";
    const evaluator = new BoundedOpenUiEvaluator(parsed.program, evalBuiltinFunction);
    const rootVal = evaluator.evaluateEntry();
    return collectVisibleText(rootVal);
  } catch {
    return "";
  }
}

/**
 * Projects all eligible ```` ```openui ```` fences in an assistant message (honoring the shared 4-block native
 * UI budget with `suco-ui` fences) into transient wire `OpenUiSearchEntry` records for client `⌘F`.
 */
export function projectAssistantOpenUiSearchEntries(text: string): OpenUiSearchEntry[] {
  if (typeof text !== "string" || (!text.includes("```") && !text.includes("~~~"))) return [];
  if (!/openui/i.test(text)) return [];
  const entries: OpenUiSearchEntry[] = [];
  for (const candidate of scanNativeUiCandidateFences(text)) {
    if (candidate.kind !== OPENUI_FENCE_LANGUAGE) continue;
    if (!candidate.withinBudget || candidate.openUiVersion?.kind !== "supported") continue;
    const code = candidate.segment.body.join("\n");
    if (Buffer.byteLength(code, "utf8") > UI_BLOCK_MAX_RAW_BYTES) continue;
    entries.push({
      index: candidate.occurrenceIndex,
      rawHash: fingerprintOpenUiFenceBody(code, candidate.openUiVersion.version),
      text: projectOpenUiInitialVisibleText(code),
    });
  }
  return entries;
}
