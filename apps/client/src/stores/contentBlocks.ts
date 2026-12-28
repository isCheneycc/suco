// Pure TS structured content block planning and fallback display text resolution.
// Zero NSH imports, zero dependency on legacy `suco-ui` compiler or runtime state.
import type { ContentBlockEnvelope } from "@suco/protocol/client";
import {
  countNativeUiCandidateFences,
  isCandidateFenceWithinSharedBudget,
  planStructuredContentBlocks,
  type PlannedStructuredContentBlock,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
} from "@suco/shared";

export { isCandidateFenceWithinSharedBudget, type PlannedStructuredContentBlock };

const MAX_RAW_FALLBACK_SNIPPET = 4096;
const LONE_SURROGATE_GLOBAL_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeRawFallbackSnippet(raw: string): string {
  const trimmed = raw.trim();
  let cut = trimmed;
  if (trimmed.length > MAX_RAW_FALLBACK_SNIPPET) {
    let end = MAX_RAW_FALLBACK_SNIPPET;
    const last = trimmed.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    cut = trimmed.slice(0, end);
  }
  return cut.replace(LONE_SURROGATE_GLOBAL_RE, "\uFFFD").trim();
}

/**
 * Distinguishes explicit human-provided `fallbackText` from compiler-generated raw source snippets:
 * when `raw` is provided and `fallbackText` matches the sanitized 4096-char raw snippet produced on
 * missing fallback/malformed input, returns `""` so raw JSON never leaks into chat prose.
 * Explicit fallback prose (including bracketed text like `[1] ...` or `[2026-12-23] ...`) is always preserved.
 */
export function resolveContentBlockFallbackDisplayText(fallbackText: string, raw?: string): string {
  const trimmed = fallbackText.trim();
  if (trimmed === "") return "";
  if (raw !== undefined && trimmed === sanitizeRawFallbackSnippet(raw)) {
    return "";
  }
  return trimmed;
}

/**
 * Counts candidate native UI fences (`suco-ui` + `openui`) in assistant Markdown text using the exact
 * shared `scanNativeUiCandidateFences` rules (used consistently by `Message`, `EpisodeRow`, and `AssistantContentBlocks`).
 */
export function countAssistantNativeUiFences(text: string): number {
  return countNativeUiCandidateFences(text);
}

/**
 * Plans structured `assistant_message.blocks` in original array order while preserving original `blockIndex`
 * and sharing the legacy/OpenUI per-message budget with body candidate fences without letting unknown block
 * types or versions consume the legacy 4-block quota.
 */
export function planAssistantStructuredBlocks<T extends ContentBlockEnvelope>(
  blocks: readonly T[] | undefined,
  sourceTextOrUsedCount: string | number,
  maxNativeBlocks = UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
): PlannedStructuredContentBlock<T>[] {
  const usedNativeFences =
    typeof sourceTextOrUsedCount === "string"
      ? countAssistantNativeUiFences(sourceTextOrUsedCount)
      : sourceTextOrUsedCount;
  return planStructuredContentBlocks(blocks, usedNativeFences, maxNativeBlocks);
}
