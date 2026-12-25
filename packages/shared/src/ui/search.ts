// Initial visible search text extraction and assistant message search projection for Suco Intelligent UI blocks.
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation.

import { compileUiBlock } from "./compile.ts";
import { extractRawUiBlockFallbackText, scanMarkdownFences } from "./fence.ts";
import { sanitizeFallbackText } from "./primitives.ts";
import {
  SUPPORTED_BLOCK_TYPE,
  SUPPORTED_BLOCK_VERSION,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_FENCE_LANGUAGE,
  type ProjectAssistantSearchTextOptions,
  type UiContentBlockEnvelopeLike,
} from "./types.ts";

export { extractUiBlockSearchText } from "./eval.ts";

/**
 * Shared initial visible search projection for assistant messages (used by Host `thread.search` and client `rowSpecs`):
 * replaces ```` ```suco-ui ```` fenced blocks with compiled initially-visible `searchText` (or `fallbackText` on error
 * or once the shared per-message native block budget is exhausted), and appends structured `blocks` search/fallback text.
 */
export function projectAssistantSearchText(
  text: string,
  blocks?: readonly UiContentBlockEnvelopeLike[],
  maxNativeBlocksOrOptions?: number | ProjectAssistantSearchTextOptions,
): string {
  const opts: ProjectAssistantSearchTextOptions =
    typeof maxNativeBlocksOrOptions === "number"
      ? { maxNativeBlocks: maxNativeBlocksOrOptions }
      : (maxNativeBlocksOrOptions ?? {});
  const maxNativeBlocks = Math.max(0, Math.floor(opts.maxNativeBlocks ?? UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE));
  const streaming = opts.streaming === true;
  const compile = opts.compile ?? compileUiBlock;
  const formatNonUiCodeFence = opts.formatNonUiCodeFence;
  const hasBlocks = Array.isArray(blocks) && blocks.length > 0;
  const mayHaveFences = text.includes("```") || text.includes("~~~");

  if (!mayHaveFences && !hasBlocks) return text;

  let nativeBudget = maxNativeBlocks;
  const out: string[] = [];

  if (!mayHaveFences) {
    if (text !== "") out.push(text);
  } else {
    for (const seg of scanMarkdownFences(text, { streaming })) {
      if (seg.kind === "text") {
        out.push(seg.raw);
        continue;
      }
      const code = seg.body.join("\n");
      if (seg.language?.toLowerCase() === UI_FENCE_LANGUAGE) {
        if (streaming && !seg.closed) continue;
        let projected: string;
        if (nativeBudget > 0) {
          nativeBudget -= 1;
          const compiled = compile(code);
          projected = compiled.ok ? compiled.searchText : compiled.fallbackText;
        } else {
          projected = extractRawUiBlockFallbackText(code);
        }
        if (projected.trim() !== "") out.push(projected);
        continue;
      }
      if (formatNonUiCodeFence) {
        const formatted = formatNonUiCodeFence(code, seg.language ?? "");
        if (formatted !== "") out.push(formatted);
      } else {
        out.push(seg.rawLines.join("\n"));
      }
    }
  }

  if (hasBlocks) {
    for (const block of blocks) {
      if (block.type === SUPPORTED_BLOCK_TYPE && block.version === SUPPORTED_BLOCK_VERSION && nativeBudget > 0) {
        nativeBudget -= 1;
        const compiled = compile(block);
        const projected = compiled.ok ? compiled.searchText : compiled.fallbackText;
        if (projected.trim() !== "") out.push(projected);
      } else if (typeof block.fallbackText === "string" && block.fallbackText.trim() !== "") {
        out.push(sanitizeFallbackText(block.fallbackText));
      }
    }
  }

  return out.join("\n");
}
