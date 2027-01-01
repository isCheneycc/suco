// Pure Mermaid client rendering policy: streaming fence eligibility, native display/zoom layout math,
// bounded busy-retry backoff, and connection/auth/environment transition decisions (no NSH imports).
import { isMermaidDiagramBudgetEligible } from "./mermaid.ts";
import { isValidMermaidSourceInput } from "./mermaidCache.ts";
import type { MarkdownFenceState } from "./rowSpecs.ts";

/** Upper bounds for the inline overview, further constrained by the measured column. */
export const MERMAID_DEFAULT_MAX_WIDTH = 1440;
export const MERMAID_DEFAULT_MAX_HEIGHT = 760;
export const MERMAID_ZOOM_SCALE = 1.5;
/** Safe Retina rasterization ceiling (2400×1600 pt = 4800×3200 px @2x) so zoomed SVGs remain crisp without OOM. */
export const MERMAID_ZOOMED_MAX_WIDTH = 2400;
export const MERMAID_ZOOMED_MAX_HEIGHT = 1600;

/** Bounded delayed retries used strictly when the Host worker reports temporary `busy` saturation. */
export const MERMAID_BUSY_RETRY_DELAYS_MS = [400, 1200] as const;

export type MermaidBlockEligibility =
  | "eligible"
  | "over_budget"
  | "inactive_claim"
  | "live_truncated"
  | "fence_open"
  | "fence_stale"
  | "invalid_source";

export interface MermaidBlockEligibilityInput {
  readonly code: string;
  readonly occurrenceIndex: number;
  readonly isClaimActive?: boolean;
  readonly liveTruncated: boolean;
  readonly fenceState: () => MarkdownFenceState;
}

export function resolveMermaidBlockEligibility(input: MermaidBlockEligibilityInput): MermaidBlockEligibility {
  if (!isMermaidDiagramBudgetEligible(input.occurrenceIndex)) return "over_budget";
  if (input.isClaimActive === false) return "inactive_claim";
  if (input.liveTruncated) return "live_truncated";
  if (!isValidMermaidSourceInput(input.code)) return "invalid_source";
  const state = input.fenceState();
  if (state === "open" || state === "implicit") return "fence_open";
  if (state !== "closed") return "fence_stale";
  return "eligible";
}

export interface MermaidDisplaySize {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly aspectRatio: number;
}

export interface MermaidNaturalSize {
  readonly source: string;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
}

export interface MermaidPlaceholderInput {
  readonly lastSize: MermaidNaturalSize | null;
  readonly currentSource: string;
  readonly hasDisplayed: boolean;
  readonly sourceMode: boolean;
  readonly eligible: boolean;
  readonly hasAuthEnv: boolean;
  readonly visible: boolean;
  readonly loading: boolean;
  readonly zoomed: boolean;
  readonly columnWidth: number;
}

/**
 * Computes exact aspect-ratio-preserving display dimensions for a rendered Mermaid SVG.
 * - Normal mode: fit the entire graph into the message column, without enlarging small diagrams.
 * - Zoomed mode: enlarges by `1.5×` (or up to native 1:1 for huge downscaled diagrams) while staying within
 *   `(2400, 1600)` pt so NSH rasterizes sharp pixels without hitting texture limits.
 */
export function computeMermaidDisplaySize(
  naturalWidth: number,
  naturalHeight: number,
  zoomed: boolean,
  columnWidth?: number,
): MermaidDisplaySize | null {
  if (!Number.isFinite(naturalWidth) || !Number.isFinite(naturalHeight) || naturalWidth <= 0 || naturalHeight <= 0) {
    return null;
  }

  const available =
    columnWidth !== undefined && Number.isFinite(columnWidth) && columnWidth >= 1
      ? Math.floor(columnWidth)
      : MERMAID_DEFAULT_MAX_WIDTH;
  const baseScale = Math.min(1, MERMAID_DEFAULT_MAX_WIDTH / naturalWidth, MERMAID_DEFAULT_MAX_HEIGHT / naturalHeight);
  const scale = zoomed
    ? Math.min(
        Math.max(baseScale * MERMAID_ZOOM_SCALE, 1),
        MERMAID_ZOOMED_MAX_WIDTH / naturalWidth,
        MERMAID_ZOOMED_MAX_HEIGHT / naturalHeight,
      )
    : Math.min(baseScale, available / naturalWidth);

  return {
    width: Math.max(1, Math.round(naturalWidth * scale)),
    height: Math.max(1, Math.round(naturalHeight * scale)),
    scale,
    aspectRatio: naturalWidth / naturalHeight,
  };
}

/**
 * Resolves a lightweight height-preserving placeholder box while a previously rendered Mermaid diagram
 * has temporarily released its native image lease (e.g. when its session is hidden).
 * Holds only natural dimensions with zero image/SVG/Blob memory retention.
 */
export function resolveMermaidPlaceholderSize(input: MermaidPlaceholderInput): MermaidDisplaySize | null {
  if (input.hasDisplayed || input.sourceMode || !input.eligible || !input.hasAuthEnv) return null;
  if (input.visible && !input.loading) return null;
  if (!input.lastSize || input.lastSize.source !== input.currentSource) return null;
  return computeMermaidDisplaySize(
    input.lastSize.naturalWidth,
    input.lastSize.naturalHeight,
    input.zoomed,
    input.columnWidth,
  );
}

export function nextMermaidBusyRetryDelay(
  attempt: number,
  delays: readonly number[] = MERMAID_BUSY_RETRY_DELAYS_MS,
): number | null {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= delays.length) return null;
  return delays[attempt] ?? null;
}

export interface MermaidAuthSnapshot {
  readonly phase: "starting" | "ready" | "reconnecting" | "maintenance" | "incompatible";
  readonly environmentId: string | null;
  readonly hasReadScope: boolean;
}

export interface MermaidAuthTransition {
  readonly action: "keep" | "clear";
  readonly canRequest: boolean;
  readonly activeEnvKey: string | null;
}

/**
 * Governs cache & in-flight retention across Host connection and authorization changes:
 * - Normal transient disconnect (`starting` / `reconnecting`): keeps cached & displayed diagrams and pauses RPCs.
 * - Reconnect to the same authorized environment: keeps cached diagrams and resumes RPCs for visible unfinished blocks.
 * - Environment change, missing/revoked `read` scope, or `incompatible` state: clears all cached diagrams & active URLs.
 */
export function resolveMermaidAuthTransition(
  prevActiveEnvKey: string | null,
  next: MermaidAuthSnapshot,
): MermaidAuthTransition {
  if (next.phase === "incompatible") {
    return {
      action: prevActiveEnvKey !== null ? "clear" : "keep",
      canRequest: false,
      activeEnvKey: null,
    };
  }

  if (next.phase === "ready") {
    if (!next.environmentId || !next.hasReadScope) {
      return {
        action: prevActiveEnvKey !== null ? "clear" : "keep",
        canRequest: false,
        activeEnvKey: null,
      };
    }
    const envChanged = prevActiveEnvKey !== null && prevActiveEnvKey !== next.environmentId;
    return {
      action: envChanged ? "clear" : "keep",
      canRequest: true,
      activeEnvKey: next.environmentId,
    };
  }

  // `starting`, `reconnecting`, or `maintenance`: preserve displayed diagrams across short disconnects.
  return {
    action: "keep",
    canRequest: false,
    activeEnvKey: prevActiveEnvKey,
  };
}
