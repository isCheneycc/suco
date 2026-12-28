// Shared constants and pure TypeScript types for Suco Markdown fence scanning, native UI eligibility,
// and assistant message search projection.
// Pure TS: zero runtime imports, no Node built-ins, no DOM, no dynamic code evaluation (QuickJS-safe).

export const UI_BLOCK_MAX_RAW_BYTES = 64 * 1024;
export const MAX_MARKDOWN_CONTAINER_DEPTH = 32;
export const UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE = 4;

export const SUPPORTED_BLOCK_TYPE = "suco.ui";
export const SUPPORTED_BLOCK_VERSION = 1;
export const UI_FENCE_LANGUAGE = "suco-ui";
export const OPENUI_FENCE_LANGUAGE = "openui";
export const OPENUI_FORMAT_VERSION = 1;

export interface UiContentBlockEnvelopeLike {
  readonly type: string;
  readonly version: number;
  readonly payload: unknown;
  readonly fallbackText: string;
}

export type OpenUiFenceVersionStatus =
  | { readonly kind: "supported"; readonly version: 1 }
  | { readonly kind: "pending" }
  | { readonly kind: "unsupported"; readonly info: string };

export type MarkdownFenceSegment =
  | { readonly kind: "text"; readonly raw: string; readonly hidden?: true }
  | {
      readonly kind: "fence";
      /** Exclusive UTF-16 offset of the opening line, including its original line ending if received. */
      readonly openerEnd: number;
      /** True iff the opening fence line ended with a newline (or body lines followed); false for an unterminated trailing opener line. */
      readonly openerTerminated: boolean;
      /** Zero-based among fences of the same case-insensitive language. */
      readonly occurrenceIndex: number;
      readonly fenceChar: "`" | "~";
      readonly fenceLen: number;
      readonly rawLines: readonly string[];
      readonly language: string | undefined;
      /** Trimmed info string following `language` on the opening fence line (e.g. `"v1"`, `"v2"`, or `""`). */
      readonly info: string;
      readonly body: readonly string[];
      readonly closed: boolean;
    };

export interface NativeUiCandidateFence {
  readonly kind: "suco-ui" | "openui";
  /** Shared zero-based slot across all native UI candidate fences in message appearance order. */
  readonly budgetIndex: number;
  /** True iff `budgetIndex < maxNativeBlocks` (unknown/oversized fences still occupy their budget slot). */
  readonly withinBudget: boolean;
  /** Language-specific zero-based occurrence index (identity: `fence` for `suco-ui`, `openuiFence` for `openui`). */
  readonly occurrenceIndex: number;
  readonly segment: Extract<MarkdownFenceSegment, { kind: "fence" }>;
  readonly openUiVersion?: OpenUiFenceVersionStatus;
}

export interface ProjectAssistantSearchTextOptions {
  readonly maxNativeBlocks?: number;
  readonly streaming?: boolean;
  /**
   * Projects one eligible ```` ```openui ```` fence body to deterministic initial visible text.
   * Return `null` to omit (e.g. when client awaits Host transient projection); return `""` for empty output.
   */
  readonly projectOpenUi?: (
    code: string,
    occurrenceIndex: number,
    rawHash: string,
    version: OpenUiFenceVersionStatus,
  ) => string | null;
  /** Formats non-UI fenced code blocks in the same single scan pass (e.g. applying client code-block folding). */
  readonly formatNonUiCodeFence?: (code: string, language: string) => string;
}
