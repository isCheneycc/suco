// Shared initial visible search projection for assistant messages (used by Host `thread.search` and client `rowSpecs`).
// Uses the zero-layout read-only legacy reader for `suco-ui` fences and `suco.ui` v1 structured blocks (zero dependency
// on legacy compilation or expression evaluation), delegates eligible `openui` fences to `options.projectOpenUi`, and
// preserves the shared per-message native budget, unknown block fallback summaries, and single-pass non-UI code fences.
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation.

import { sanitizeFallbackText, utf8ByteLength } from "../boundedJson.ts";
import { projectLegacyUiSearchText } from "../legacyUiReadOnly.ts";
import {
  fingerprintOpenUiFenceBody,
  planStructuredContentBlocks,
  scanMarkdownWithNativeUiCandidates,
} from "./fence.ts";
import {
  OPENUI_FENCE_LANGUAGE,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_BLOCK_MAX_RAW_BYTES,
  UI_FENCE_LANGUAGE,
  type ProjectAssistantSearchTextOptions,
  type UiContentBlockEnvelopeLike,
} from "./types.ts";

/**
 * Shared initial visible search projection for assistant messages (used by Host `thread.search` and client `rowSpecs`):
 * replaces ```` ```suco-ui ```` fenced blocks and `suco.ui` v1 structured blocks with read-only visible summaries or
 * zero-layout static root flowchart text (never indexing raw JSON or evaluating legacy expressions), projects eligible
 * ```` ```openui ```` fenced blocks through `options.projectOpenUi` while sharing the exact same 4-block native budget
 * via `scanNativeUiCandidateFences`, and appends structured `blocks` in original array order.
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
  const projectOpenUi = opts.projectOpenUi;
  const formatNonUiCodeFence = opts.formatNonUiCodeFence;
  const hasBlocks = Array.isArray(blocks) && blocks.length > 0;
  const mayHaveFences = text.includes("```") || text.includes("~~~");
  const mayHaveHiddenComments = text.includes("<!--");

  if (!mayHaveFences && !mayHaveHiddenComments && !hasBlocks) return text;

  let usedNativeFences = 0;
  const out: string[] = [];

  if (!mayHaveFences && !mayHaveHiddenComments) {
    if (text !== "") out.push(text);
  } else {
    const scanned = scanMarkdownWithNativeUiCandidates(text, { streaming, maxNativeBlocks });
    usedNativeFences = scanned.candidates.length;
    for (const seg of scanned.segments) {
      if (seg.kind === "text") {
        if (!seg.hidden) out.push(seg.raw);
        continue;
      }
      const code = seg.body.join("\n");
      const candidate = scanned.candidateBySegment.get(seg);
      if (candidate?.kind === UI_FENCE_LANGUAGE) {
        if (streaming && !seg.closed) continue;
        const projected = projectLegacyUiSearchText(code, { allowStaticFlowchart: candidate.withinBudget });
        if (projected.trim() !== "") out.push(projected);
        continue;
      }
      if (candidate?.kind === OPENUI_FENCE_LANGUAGE) {
        if (streaming && !seg.closed) continue;
        const version = candidate.openUiVersion;
        const withinBytes = utf8ByteLength(code) <= UI_BLOCK_MAX_RAW_BYTES;
        if (candidate.withinBudget && version?.kind === "supported" && withinBytes) {
          if (projectOpenUi) {
            const rawHash = fingerprintOpenUiFenceBody(code, version.version);
            const projected = projectOpenUi(code, candidate.occurrenceIndex, rawHash, version);
            if (typeof projected === "string" && projected.trim() !== "") {
              out.push(projected);
            }
          }
        }
        // Unsupported versions, over-budget, and oversized OpenUI fences degrade safely without executing OpenUI
        // projection or indexing unrendered raw source directives.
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
    for (const planned of planStructuredContentBlocks(blocks, usedNativeFences, maxNativeBlocks)) {
      if (planned.kind === "legacy_ui_v1") {
        const projected = projectLegacyUiSearchText(planned.block, { allowStaticFlowchart: true });
        if (projected.trim() !== "") out.push(projected);
      } else if (planned.kind === "legacy_ui_v1_over_budget") {
        const projected = projectLegacyUiSearchText(planned.block, { allowStaticFlowchart: false });
        if (projected.trim() !== "") out.push(projected);
      } else if (typeof planned.block.fallbackText === "string" && planned.block.fallbackText.trim() !== "") {
        out.push(sanitizeFallbackText(planned.block.fallbackText));
      }
    }
  }

  return out.join("\n");
}
