// Pure TypeScript helpers usable by both the Host and the NSH client:
// no DOM, no Node built-ins, no eval / new Function.
export * from "./assert.ts";
export { utf8ByteLength } from "./boundedJson.ts";
export * from "./fuzzy.ts";
export * from "./image.ts";
export * from "./legacyUiReadOnly.ts";
export * from "./questionReply.ts";
export * from "./shell.ts";
export * from "./staticFlowchart.ts";
export * from "./subagent.ts";
export * from "./title.ts";
export { cssColorToHex, hexWithAlpha, normalizeUiColorValue, UI_COLOR_TOKEN_KEYS } from "./ui/color.ts";
export {
  countNativeUiCandidateFences,
  fingerprintOpenUiFenceBody,
  isCandidateFenceWithinSharedBudget,
  parseOpenUiFenceVersion,
  planStructuredContentBlocks,
  scanMarkdownFences,
  scanMarkdownWithNativeUiCandidates,
  scanNativeUiCandidateFences,
  type MarkdownNativeUiScanResult,
  type PlannedStructuredContentBlock,
} from "./ui/fence.ts";
export { projectAssistantSearchText } from "./ui/search.ts";
export {
  MAX_MARKDOWN_CONTAINER_DEPTH,
  OPENUI_FENCE_LANGUAGE,
  OPENUI_FORMAT_VERSION,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_BLOCK_MAX_RAW_BYTES,
  type MarkdownFenceSegment,
  type NativeUiCandidateFence,
  type OpenUiFenceVersionStatus,
  type ProjectAssistantSearchTextOptions,
  type UiContentBlockEnvelopeLike,
} from "./ui/types.ts";
export * from "./uiFlowchartLayout.ts";
export * from "./wrap.ts";
export { compareSemver, isNewerVersion } from "./semver.ts";
