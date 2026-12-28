// Pure static flowchart model and bounded read-only parser for legacy root-level `flowchart` blocks.
// Zero dependency on legacy UI compilation, expression evaluation, streaming repair, or OpenUI.
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation.

import {
  cutSafeText,
  hasForbiddenOwnKey,
  hasTemplatePlaceholder,
  isPlainObject,
  isWellFormedUnicode,
  MAX_SHORT_TEXT_LENGTH,
  measureObjectBytes,
  own,
  readTopLevelFallback,
  utf8ByteLength,
} from "./boundedJson.ts";
import { normalizeUiColorValue } from "./ui/color.ts";
import {
  layoutUiFlowchart,
  UI_FLOWCHART_MAX_CANVAS_HEIGHT,
  UI_FLOWCHART_MAX_CANVAS_WIDTH,
  UI_FLOWCHART_MAX_EDGES,
  UI_FLOWCHART_MAX_NODES,
  type CompiledUiFlowchartLayout,
  type UiFlowDirection,
  type UiFlowEdge,
  type UiFlowNode,
  type UiFlowNodeShape,
  type UiFlowNodeTone,
} from "./uiFlowchartLayout.ts";

export const STATIC_FLOWCHART_MAX_RAW_BYTES = 64 * 1024;
const MAX_SEARCH_TEXT_CHARS = 64 * 1024;
const LEGACY_BLOCK_TYPE = "suco.ui";
const LEGACY_BLOCK_VERSION = 1;

const FLOW_DIRECTIONS = new Set<UiFlowDirection>(["TB", "LR"]);
const FLOW_NODE_SHAPES = new Set<UiFlowNodeShape>(["rect", "rounded", "diamond", "pill"]);
const FLOW_NODE_TONES = new Set<UiFlowNodeTone>(["neutral", "info", "success", "warning", "error", "accent"]);

/** Pure static flowchart graph specification before layout (safe for zero-layout search indexing & export). */
export interface StaticFlowchartSpec {
  readonly title?: string;
  readonly direction: UiFlowDirection;
  readonly nodes: readonly UiFlowNode[];
  readonly edges: readonly UiFlowEdge[];
}

/** Static diagram for read-only legacy root flowcharts. */
export interface StaticFlowchartDiagram extends StaticFlowchartSpec {
  readonly layout: CompiledUiFlowchartLayout;
}

export type LegacyStaticFlowchartSpecResult =
  | {
      readonly ok: true;
      readonly spec: StaticFlowchartSpec;
      /** Optional outer document title when present on the legacy wrapper. */
      readonly title?: string;
      readonly fallbackText: string;
      readonly searchText: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly fallbackText: string;
    };

export type LegacyStaticFlowchartParseResult =
  | {
      readonly ok: true;
      readonly diagram: StaticFlowchartDiagram;
      /** Optional outer document title when present on the legacy wrapper. */
      readonly title?: string;
      readonly fallbackText: string;
      readonly searchText: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly fallbackText: string;
    };

class ParseReject extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

function reject(reason: string): never {
  throw new ParseReject(reason);
}

function readStaticString(value: unknown, reason: string, allowEmpty = false): string {
  if (typeof value !== "string" || !isWellFormedUnicode(value) || value.length > MAX_SHORT_TEXT_LENGTH) {
    reject(reason);
  }
  if (!allowEmpty && value.trim() === "") reject(reason);
  if (hasTemplatePlaceholder(value)) reject("dynamic_template_not_supported");
  return value;
}

function readOptionalStaticString(value: unknown, reason: string): string | undefined {
  if (value === undefined) return undefined;
  return readStaticString(value, reason, true);
}

function readNodeTone(value: unknown): UiFlowNodeTone {
  if (value === undefined) return "neutral";
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(value)) {
    reject("invalid_flowchart_node_tone");
  }
  const lower = value.toLowerCase() as UiFlowNodeTone;
  return FLOW_NODE_TONES.has(lower) ? lower : "neutral";
}

function assertEmptyStaticSection(value: unknown, dynamicReason: string, invalidReason: string): void {
  if (value === undefined) return;
  if (!isPlainObject(value) || hasForbiddenOwnKey(value)) reject(invalidReason);
  if (Object.keys(value).length > 0) reject(dynamicReason);
}

/** Extracts concise searchable text from a static flowchart spec or diagram (titles, node labels/subtitles, edge labels). */
export function extractStaticFlowchartSearchText(
  diagram: Pick<StaticFlowchartSpec, "title" | "nodes" | "edges">,
  outerTitle?: string,
): string {
  const parts: string[] = [];
  const push = (text: string | undefined) => {
    if (!text) return;
    const trimmed = text.trim();
    if (trimmed !== "") parts.push(trimmed);
  };
  if (outerTitle && outerTitle.trim() !== diagram.title?.trim()) {
    push(outerTitle);
  }
  push(diagram.title);
  for (const node of diagram.nodes) {
    push(node.label);
    push(node.subtitle);
  }
  for (const edge of diagram.edges) {
    push(edge.label);
  }
  const joined = parts.join(" ").replace(/\s+/g, " ").trim();
  return joined.length <= MAX_SEARCH_TEXT_CHARS ? joined : cutSafeText(joined, MAX_SEARCH_TEXT_CHARS);
}

/**
 * Bounded zero-layout validator and text extractor for historical `suco-ui` fence JSON or `suco.ui` v1
 * structured blocks whose root is a purely static `flowchart`:
 * - Rejects unknown block types, unsupported versions, nested flowcharts (`root.type !== "flowchart"`),
 *   `initialState` keys, `computed` keys, `visibleWhen`, `{{...}}` templates, dynamic color expressions,
 *   or any oversized/malformed input.
 * - Never computes geometric layout so search indexing, backfill, and Markdown export stay O(nodes + edges).
 */
export function parseLegacyStaticFlowchartSpec(input: string | unknown): LegacyStaticFlowchartSpecResult {
  let fallbackText = "";
  try {
    let parsed: unknown;
    if (typeof input === "string") {
      if (input.length > STATIC_FLOWCHART_MAX_RAW_BYTES || utf8ByteLength(input) > STATIC_FLOWCHART_MAX_RAW_BYTES) {
        return { ok: false, reason: "payload_too_large", fallbackText: "" };
      }
      try {
        parsed = JSON.parse(input);
      } catch {
        return { ok: false, reason: "invalid_json", fallbackText: "" };
      }
    } else {
      parsed = input;
    }

    if (!isPlainObject(parsed)) {
      return { ok: false, reason: "invalid_input", fallbackText: "" };
    }

    fallbackText = readTopLevelFallback(parsed, "");

    if (typeof input !== "string") {
      const measured = measureObjectBytes(parsed, STATIC_FLOWCHART_MAX_RAW_BYTES);
      if (!measured.ok) {
        return { ok: false, reason: measured.reason, fallbackText };
      }
    }

    if (hasForbiddenOwnKey(parsed)) {
      return { ok: false, reason: "forbidden_key", fallbackText };
    }

    let docCandidate: Record<string, unknown>;
    const rawType = own(parsed, "type");
    const hasPayload = Object.hasOwn(parsed, "payload");
    const isEnvelope =
      hasPayload || (rawType !== undefined && rawType !== "flowchart" && rawType !== LEGACY_BLOCK_TYPE);

    if (isEnvelope) {
      if (rawType !== LEGACY_BLOCK_TYPE) {
        return { ok: false, reason: "unsupported_block_type", fallbackText };
      }
      const envVersion = own(parsed, "version");
      if (envVersion !== LEGACY_BLOCK_VERSION) {
        const reason =
          typeof envVersion === "number" && Number.isInteger(envVersion) && envVersion >= 1
            ? "unsupported_version"
            : "invalid_version";
        return { ok: false, reason, fallbackText };
      }
      const payload = own(parsed, "payload");
      if (!isPlainObject(payload)) {
        return { ok: false, reason: "invalid_payload", fallbackText };
      }
      if (hasForbiddenOwnKey(payload)) {
        return { ok: false, reason: "forbidden_key", fallbackText };
      }
      docCandidate = payload;
    } else {
      docCandidate = parsed;
    }

    const docVersion = own(docCandidate, "version");
    if (docVersion !== undefined && docVersion !== LEGACY_BLOCK_VERSION) {
      const reason =
        typeof docVersion === "number" && Number.isInteger(docVersion) && docVersion >= 1
          ? "unsupported_version"
          : "invalid_version";
      return { ok: false, reason, fallbackText };
    }

    let rootCandidate: unknown;
    let isBareRootNode = false;
    if (Object.hasOwn(docCandidate, "root")) {
      rootCandidate = own(docCandidate, "root");
    } else if (
      own(docCandidate, "type") === "flowchart" &&
      !Object.hasOwn(docCandidate, "initialState") &&
      !Object.hasOwn(docCandidate, "computed")
    ) {
      rootCandidate = docCandidate;
      isBareRootNode = true;
    } else {
      return { ok: false, reason: "missing_root", fallbackText };
    }

    if (!isBareRootNode) {
      assertEmptyStaticSection(
        own(docCandidate, "initialState"),
        "dynamic_state_not_supported",
        "invalid_initial_state",
      );
      assertEmptyStaticSection(own(docCandidate, "computed"), "dynamic_computed_not_supported", "invalid_computed");
    }

    const docTitle = isBareRootNode ? undefined : readOptionalStaticString(own(docCandidate, "title"), "invalid_title");

    if (!isPlainObject(rootCandidate) || hasForbiddenOwnKey(rootCandidate)) {
      return { ok: false, reason: "invalid_root", fallbackText };
    }
    if (own(rootCandidate, "type") !== "flowchart") {
      return { ok: false, reason: "non_flowchart_root", fallbackText };
    }
    if (own(rootCandidate, "visibleWhen") !== undefined) {
      return { ok: false, reason: "dynamic_condition_not_supported", fallbackText };
    }

    const title = readOptionalStaticString(own(rootCandidate, "title"), "invalid_flowchart_title");
    const rawDir = own(rootCandidate, "direction");
    const direction: UiFlowDirection = rawDir === undefined ? "TB" : (rawDir as UiFlowDirection);
    if (typeof direction !== "string" || !FLOW_DIRECTIONS.has(direction)) {
      reject("invalid_flowchart_direction");
    }

    const rawNodes = own(rootCandidate, "nodes");
    if (!Array.isArray(rawNodes) || rawNodes.length === 0 || rawNodes.length > UI_FLOWCHART_MAX_NODES) {
      reject("invalid_flowchart_nodes");
    }

    const seenIds = new Set<string>();
    const nodes: UiFlowNode[] = [];
    for (const entry of rawNodes) {
      if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) reject("invalid_flowchart_node");
      const id = readStaticString(own(entry, "id"), "invalid_flowchart_node");
      if (seenIds.has(id)) reject("duplicate_flowchart_node_id");
      seenIds.add(id);
      const label = readStaticString(own(entry, "label"), "invalid_flowchart_node");
      const subtitle = readOptionalStaticString(own(entry, "subtitle"), "invalid_flowchart_node");
      const rawShape = own(entry, "shape");
      const shape: UiFlowNodeShape = rawShape === undefined ? "rounded" : (rawShape as UiFlowNodeShape);
      if (typeof shape !== "string" || !FLOW_NODE_SHAPES.has(shape)) reject("invalid_flowchart_node_shape");
      const tone = readNodeTone(own(entry, "tone"));
      const rawColor = own(entry, "color");
      let color: string | undefined;
      if (rawColor !== undefined) {
        if (typeof rawColor !== "string") reject("invalid_flowchart_color");
        if (hasTemplatePlaceholder(rawColor)) reject("dynamic_template_not_supported");
        const normalized = normalizeUiColorValue(rawColor);
        if (normalized === null) reject("invalid_flowchart_color");
        color = normalized;
      }
      nodes.push({
        id,
        label,
        ...(subtitle !== undefined ? { subtitle } : {}),
        shape,
        tone,
        ...(color !== undefined ? { color } : {}),
      });
    }

    const rawEdges = own(rootCandidate, "edges");
    const edges: UiFlowEdge[] = [];
    if (rawEdges !== undefined) {
      if (!Array.isArray(rawEdges) || rawEdges.length > UI_FLOWCHART_MAX_EDGES) reject("invalid_flowchart_edges");
      for (const entry of rawEdges) {
        if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) reject("invalid_flowchart_edge");
        const rawFrom = own(entry, "from");
        const rawTo = own(entry, "to");
        const from = readStaticString(rawFrom !== undefined ? rawFrom : own(entry, "source"), "invalid_flowchart_edge");
        const to = readStaticString(rawTo !== undefined ? rawTo : own(entry, "target"), "invalid_flowchart_edge");
        if (!seenIds.has(from) || !seenIds.has(to)) reject("invalid_flowchart_edge_ref");
        const label = readOptionalStaticString(own(entry, "label"), "invalid_flowchart_edge");
        const rawDashed = own(entry, "dashed");
        let dashed: boolean | undefined;
        if (rawDashed !== undefined) {
          if (typeof rawDashed !== "boolean") reject("invalid_flowchart_edge");
          dashed = rawDashed;
        }
        edges.push({
          from,
          to,
          ...(label !== undefined ? { label } : {}),
          ...(dashed !== undefined ? { dashed } : {}),
        });
      }
    }

    const spec: StaticFlowchartSpec = {
      ...(title !== undefined && title !== "" ? { title } : {}),
      direction,
      nodes,
      edges,
    };
    const normalizedDocTitle = docTitle !== undefined && docTitle.trim() !== "" ? docTitle : undefined;
    const searchText = extractStaticFlowchartSearchText(spec, normalizedDocTitle);

    return {
      ok: true,
      spec,
      ...(normalizedDocTitle !== undefined ? { title: normalizedDocTitle } : {}),
      fallbackText,
      searchText,
    };
  } catch (error) {
    if (error instanceof ParseReject) {
      return { ok: false, reason: error.reason, fallbackText };
    }
    return { ok: false, reason: "invalid_flowchart", fallbackText };
  }
}

/**
 * Bounded read-only parser + layout builder for historical `suco-ui` fence JSON or `suco.ui` v1
 * structured blocks whose root is a purely static `flowchart`.
 * Directly computes `CompiledUiFlowchartLayout` via `layoutUiFlowchart` so display views reuse the
 * native static flowchart renderer without depending on legacy compilation or evaluation.
 */
export function parseLegacyStaticFlowchart(input: string | unknown): LegacyStaticFlowchartParseResult {
  const parsed = parseLegacyStaticFlowchartSpec(input);
  if (!parsed.ok) return parsed;

  let layout: CompiledUiFlowchartLayout;
  try {
    layout = layoutUiFlowchart(parsed.spec.direction, parsed.spec.nodes, parsed.spec.edges);
  } catch {
    return { ok: false, reason: "invalid_flowchart_layout", fallbackText: parsed.fallbackText };
  }
  if (
    !Number.isFinite(layout.width) ||
    !Number.isFinite(layout.height) ||
    layout.width <= 0 ||
    layout.height <= 0 ||
    layout.width > UI_FLOWCHART_MAX_CANVAS_WIDTH ||
    layout.height > UI_FLOWCHART_MAX_CANVAS_HEIGHT
  ) {
    return { ok: false, reason: "invalid_flowchart_layout", fallbackText: parsed.fallbackText };
  }

  const diagram: StaticFlowchartDiagram = {
    ...parsed.spec,
    layout,
  };
  return {
    ok: true,
    diagram,
    ...(parsed.title !== undefined ? { title: parsed.title } : {}),
    fallbackText: parsed.fallbackText,
    searchText: parsed.searchText,
  };
}
