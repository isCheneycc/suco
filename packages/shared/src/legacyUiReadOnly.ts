// Small shared read-only reader for retired legacy `suco-ui` fences and `suco.ui` v1 structured blocks.
// Unidirectionally depends only on `boundedJson.ts` and `staticFlowchart.ts` (zero dependency on legacy
// compiler, expression evaluator, streaming repair, or OpenUI).
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation (QuickJS-safe).

import {
  hasForbiddenOwnKey,
  hasTemplatePlaceholder,
  isPlainObject,
  isWellFormedUnicode,
  MAX_SHORT_TEXT_LENGTH,
  measureObjectBytes,
  own,
  sanitizeFallbackText,
  utf8ByteLength,
} from "./boundedJson.ts";
import {
  parseLegacyStaticFlowchart,
  parseLegacyStaticFlowchartSpec,
  STATIC_FLOWCHART_MAX_RAW_BYTES,
  type StaticFlowchartDiagram,
} from "./staticFlowchart.ts";

export const LEGACY_UI_MAX_RAW_BYTES = STATIC_FLOWCHART_MAX_RAW_BYTES;
const LEGACY_BLOCK_TYPE = "suco.ui";
const LEGACY_BLOCK_VERSION = 1;
const CONTROL_CHAR_RE = /\p{Cc}/u;
// Frozen v1 names only. A node can carry an explicit summary even when it has no title.
const LEGACY_TITLED_NODE_TYPES = new Set(["card", "callout", "taskList", "chart", "flowchart", "canvas"]);
const LEGACY_NODE_TYPES = new Set([
  ...LEGACY_TITLED_NODE_TYPES,
  "stack",
  "grid",
  "box",
  "divider",
  "metric",
  "text",
  "progress",
  "badge",
  "table",
  "tabs",
  "toggle",
  "slider",
  "choice",
  "radioGroup",
  "button",
  "fileRef",
]);

export interface LegacyUiSummary {
  readonly fallbackText: string;
  readonly title?: string;
  /** Human-readable summary following priority: explicit `fallbackText` -> usable static `title` -> `""`. */
  readonly summary: string;
  /** True when the input declares an unknown block type or unsupported version (never peeked into `payload`). */
  readonly unknownFormat?: boolean;
}

export type LegacyUiReadOnlyResult =
  | {
      readonly kind: "static_flowchart";
      readonly diagram: StaticFlowchartDiagram;
      readonly title?: string;
      readonly fallbackText: string;
      readonly summary: string;
      readonly searchText: string;
    }
  | {
      readonly kind: "summary";
      readonly fallbackText: string;
      readonly title?: string;
      readonly summary: string;
      readonly searchText: string;
      readonly reason?: string;
    };

export interface LegacyUiReadOptions {
  /** Whether a compliant static root flowchart may be recognized (false when over per-message budget). */
  readonly allowStaticFlowchart?: boolean;
}

function readCleanFallback(obj: Record<string, unknown>): string {
  const raw = own(obj, "fallbackText");
  if (typeof raw !== "string") return "";
  const sanitized = sanitizeFallbackText(raw).trim();
  return sanitized;
}

function readUsableStaticTitle(obj: Record<string, unknown>): string | undefined {
  const raw = own(obj, "title");
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_SHORT_TEXT_LENGTH) return undefined;
  if (!isWellFormedUnicode(trimmed) || CONTROL_CHAR_RE.test(trimmed) || hasTemplatePlaceholder(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function hasVisibleWhen(obj: Record<string, unknown>): boolean {
  return own(obj, "visibleWhen") !== undefined;
}

function readUnconditionalNodeTitle(node: Record<string, unknown>): string | undefined {
  if (hasVisibleWhen(node)) return undefined;
  const nodeVersion = own(node, "version");
  if (nodeVersion !== undefined && nodeVersion !== LEGACY_BLOCK_VERSION) return undefined;
  const nodeType = own(node, "type");
  if (typeof nodeType !== "string" || !LEGACY_TITLED_NODE_TYPES.has(nodeType)) return undefined;
  return readUsableStaticTitle(node);
}

/**
 * Extracts only the readable read-only summary from a legacy `suco-ui` fence string or `suco.ui` v1
 * structured block without compiling, evaluating expressions, laying out diagrams, or returning raw JSON.
 * - Priority: explicit `fallbackText` -> usable static `title` (no `{{...}}` templates, no conditional node) -> `""`.
 * - Distinct rules for envelopes, wrapped documents, and bare root nodes:
 *   - Envelopes (`payload` or `type === "suco.ui"`) only contribute `fallbackText` and unwrap `suco.ui` v1 `payload`.
 *   - Wrapped documents (`root` without `type`) keep their own static `title`, or fall back to an unconditional titled `root`.
 *   - Bare root nodes (`type` without `root`/`payload`/`initialState`/`computed`) only expose a static `title` when
 *     unconditional (`visibleWhen` absent) and a recognized titled legacy node type.
 *   - Unknown block/node types and unsupported versions never peek into opaque `payload` or `root` fields.
 */
export function readLegacyUiSummary(input: string | unknown): LegacyUiSummary {
  let parsed: unknown;
  if (typeof input === "string") {
    if (input.length > LEGACY_UI_MAX_RAW_BYTES || utf8ByteLength(input) > LEGACY_UI_MAX_RAW_BYTES) {
      return { fallbackText: "", summary: "" };
    }
    try {
      parsed = JSON.parse(input);
    } catch {
      return { fallbackText: "", summary: "" };
    }
  } else {
    parsed = input;
  }

  if (!isPlainObject(parsed)) {
    return { fallbackText: "", summary: "" };
  }

  const topFallback = readCleanFallback(parsed);
  const rawType = own(parsed, "type");
  const rawVersion = own(parsed, "version");
  const hasPayload = Object.hasOwn(parsed, "payload");
  const isEnvelope = hasPayload || rawType === LEGACY_BLOCK_TYPE;

  if (isEnvelope) {
    if (rawType !== LEGACY_BLOCK_TYPE || rawVersion !== LEGACY_BLOCK_VERSION) {
      return { fallbackText: topFallback, summary: topFallback, unknownFormat: true };
    }
  } else if (rawVersion !== undefined && rawVersion !== LEGACY_BLOCK_VERSION) {
    return { fallbackText: topFallback, summary: topFallback, unknownFormat: true };
  }

  if (hasForbiddenOwnKey(parsed)) {
    return { fallbackText: topFallback, summary: topFallback };
  }

  if (typeof input !== "string") {
    const measured = measureObjectBytes(parsed, LEGACY_UI_MAX_RAW_BYTES);
    if (!measured.ok) {
      return { fallbackText: topFallback, summary: topFallback };
    }
  }

  let content: Record<string, unknown> = parsed;
  if (isEnvelope) {
    const payload = own(parsed, "payload");
    if (!isPlainObject(payload) || hasForbiddenOwnKey(payload)) {
      return { fallbackText: topFallback, summary: topFallback };
    }
    if (Object.hasOwn(payload, "payload") || own(payload, "type") === LEGACY_BLOCK_TYPE) {
      return { fallbackText: topFallback, summary: topFallback, unknownFormat: true };
    }
    const payloadVersion = own(payload, "version");
    if (payloadVersion !== undefined && payloadVersion !== LEGACY_BLOCK_VERSION) {
      return { fallbackText: topFallback, summary: topFallback, unknownFormat: true };
    }
    content = payload;
  }

  const contentType = own(content, "type");
  const hasRoot = Object.hasOwn(content, "root");

  // 1. Wrapped legacy document: `{ version?: 1, title?, fallbackText?, initialState?, computed?, root }`.
  if (hasRoot && contentType === undefined) {
    const fallbackText = topFallback !== "" ? topFallback : readCleanFallback(content);
    const rootCandidate = own(content, "root");
    if (!isPlainObject(rootCandidate) || hasForbiddenOwnKey(rootCandidate)) {
      return { fallbackText, summary: fallbackText };
    }
    let title = !hasVisibleWhen(content) ? readUsableStaticTitle(content) : undefined;
    if (title === undefined) {
      title = readUnconditionalNodeTitle(rootCandidate);
    }
    const summary = fallbackText !== "" ? fallbackText : (title ?? "");
    return {
      fallbackText,
      ...(title !== undefined ? { title } : {}),
      summary,
    };
  }

  // 2. Bare root node: `{ type: "<legacyNode>", ... }` (never allowed `initialState` / `computed`).
  if (!hasRoot && typeof contentType === "string") {
    if (!LEGACY_NODE_TYPES.has(contentType)) {
      return { fallbackText: topFallback, summary: topFallback, unknownFormat: true };
    }
    if (Object.hasOwn(content, "initialState") || Object.hasOwn(content, "computed")) {
      return { fallbackText: topFallback, summary: topFallback };
    }
    const fallbackText = topFallback !== "" ? topFallback : readCleanFallback(content);
    const title = readUnconditionalNodeTitle(content);
    const summary = fallbackText !== "" ? fallbackText : (title ?? "");
    return {
      fallbackText,
      ...(title !== undefined ? { title } : {}),
      summary,
    };
  }

  // 3. Unknown or incomplete shape (e.g. non-legacy type with `root`, non-string `type`, or missing `root`/`type`).
  if (contentType !== undefined) {
    return { fallbackText: topFallback, summary: topFallback, unknownFormat: true };
  }
  const fallbackText = topFallback !== "" ? topFallback : readCleanFallback(content);
  return { fallbackText, summary: fallbackText };
}

/**
 * Zero-layout search and export text projection for one legacy `suco-ui` fence or `suco.ui` v1 block:
 * - When `allowStaticFlowchart` is true (within budget) and the block is a compliant static root flowchart,
 *   returns its static flowchart labels/titles via `parseLegacyStaticFlowchartSpec` (no layout computation).
 * - Otherwise returns only the readable summary (`fallbackText` -> usable static `title` -> `""`), never raw JSON.
 */
export function projectLegacyUiSearchText(input: string | unknown, options?: LegacyUiReadOptions): string {
  if (options?.allowStaticFlowchart !== false) {
    const spec = parseLegacyStaticFlowchartSpec(input);
    if (spec.ok) return spec.searchText;
  }
  return readLegacyUiSummary(input).summary;
}

/**
 * Full read-only reader for client display of legacy `suco-ui` fences and `suco.ui` v1 structured blocks:
 * - Compliant in-budget static root flowcharts return a ready `StaticFlowchartDiagram` (via `parseLegacyStaticFlowchart`).
 * - Everything else (dynamic cards/controls/charts, nested or dynamic flowcharts, over-budget or malformed blocks,
 *   unknown formats) returns a clean read-only `summary` entry without misreporting a render failure.
 */
export function readLegacyUiBlock(input: string | unknown, options?: LegacyUiReadOptions): LegacyUiReadOnlyResult {
  let rejectReason: string | undefined;
  if (options?.allowStaticFlowchart !== false) {
    const flow = parseLegacyStaticFlowchart(input);
    if (flow.ok) {
      const summary = flow.fallbackText || flow.title || flow.diagram.title || "";
      return {
        kind: "static_flowchart",
        diagram: flow.diagram,
        ...(flow.title !== undefined ? { title: flow.title } : {}),
        fallbackText: flow.fallbackText,
        summary,
        searchText: flow.searchText,
      };
    }
    rejectReason = flow.reason;
  }

  const info = readLegacyUiSummary(input);
  return {
    kind: "summary",
    fallbackText: info.fallbackText,
    ...(info.title !== undefined ? { title: info.title } : {}),
    summary: info.summary,
    searchText: info.summary,
    ...(rejectReason !== undefined ? { reason: rejectReason } : {}),
  };
}

/**
 * Formats the preserved raw source of a legacy `suco-ui` fence or structured `suco.ui` block for on-demand
 * inspection or copying without mutating the underlying record.
 */
export function formatLegacyUiRawSource(input: string | unknown): string {
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2) ?? "";
  } catch {
    return "";
  }
}
