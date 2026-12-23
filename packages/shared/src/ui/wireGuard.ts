// Zero-Zod structural runtime guards for inbound wire CompiledUiBlock & PrecompiledUiBlockEntry payloads.
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation.

import {
  collectUiExpressionComputedDeps,
  isReservedUiExprIdentifier,
  isValidUiExpressionAst,
  UI_EXPR_MAX_AST_NODES,
  UI_EXPR_MAX_SOURCE_LENGTH,
  type UiExprNode,
} from "../uiExpression.ts";
import {
  isValidUiFlowchartLayout,
  UI_FLOWCHART_MAX_EDGES,
  UI_FLOWCHART_MAX_NODES,
  type UiFlowDirection,
  type UiFlowEdge,
  type UiFlowNode,
  type UiFlowNodeShape,
  type UiFlowNodeTone,
} from "../uiFlowchartLayout.ts";
import {
  isValidCanvasDash,
  isValidCanvasFillRule,
  isValidCanvasHeight,
  isValidCanvasOpacity,
  isValidCanvasStrokeWidth,
  isValidCanvasTextAlign,
  isValidCanvasTextBaseline,
  isValidCanvasTextMaxWidth,
  isValidCanvasTextSize,
  isValidCanvasTextWeight,
  isValidCanvasWidth,
  validateSvgPathData,
} from "./canvas.ts";
import { MAX_TEMPLATE_EXPR_RAW_LEN, verifyCompiledTemplateExpansionBudget } from "./eval.ts";
import {
  hasControlChar,
  hasForbiddenOwnKey,
  hasTemplatePlaceholder,
  hasValidInteractiveOpacity,
  isPlainObject,
  isSafeChartNumber,
  isSafeLinearDomain,
  isSafeUiKey,
  isSankeyGraphAcyclic,
  isValidOptionalShortString,
  isValidShortString,
  isValidStatePrimitive,
  isValidUiColorValue,
  normalizeUiBackgroundValue,
  normalizeUiColorValue,
  own,
  validateTreemapHierarchy,
} from "./primitives.ts";
import {
  BUTTON_VARIANTS,
  CALLOUT_TONES,
  CANVAS_PRIMITIVE_KINDS,
  CHART_KINDS,
  FLOW_DIRECTIONS,
  FLOW_NODE_SHAPES,
  GRID_COLUMNS,
  MAX_CHART_HEIGHT,
  MAX_CHOICE_OPTIONS,
  MAX_COLOR_SPEC_TEMPLATE_LEN,
  MAX_DATUM_KEYS,
  MAX_FALLBACK_LENGTH,
  MAX_TABS_ITEMS,
  MAX_TEMPLATE_KEY_RAW_LEN,
  MAX_TEXT_LENGTH,
  METRIC_TONES,
  MIN_CHART_HEIGHT,
  NODE_TYPES,
  SEMANTIC_TONES,
  STACK_DIRECTIONS,
  STACK_GAPS,
  STYLE_ALIGNS,
  STYLE_ALLOWED_KEYS,
  STYLE_BORDER_WIDTHS,
  STYLE_JUSTIFIES,
  STYLE_PADDINGS,
  STYLE_RADII,
  SUPPORTED_BLOCK_VERSION,
  TABULAR_CHART_KINDS,
  TASK_ITEM_STATUSES,
  TEXT_VARIANTS,
  UI_BLOCK_CHART_MAX_ABS,
  UI_BLOCK_CHART_MIN_NONZERO_ABS,
  UI_BLOCK_MAX_BUTTON_PAYLOAD_KEYS,
  UI_BLOCK_MAX_BUTTON_UPDATES,
  UI_BLOCK_MAX_CANVASES,
  UI_BLOCK_MAX_CHART_POINTS,
  UI_BLOCK_MAX_CHART_SERIES,
  UI_BLOCK_MAX_COMPILED_TEMPLATES,
  UI_BLOCK_MAX_COMPUTED_KEYS,
  UI_BLOCK_MAX_DEPTH,
  UI_BLOCK_MAX_FILE_REF_LINE,
  UI_BLOCK_MAX_FILE_REF_PATH_LEN,
  UI_BLOCK_MAX_FLOWCHARTS,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_BLOCK_MAX_NODES,
  UI_BLOCK_MAX_RADAR_AXES,
  UI_BLOCK_MAX_RADAR_SERIES,
  UI_BLOCK_MAX_RADIO_OPTIONS,
  UI_BLOCK_MAX_SANKEY_LINKS,
  UI_BLOCK_MAX_SANKEY_NODES,
  UI_BLOCK_MAX_SEARCH_TEXT_CHARS,
  UI_BLOCK_MAX_STATE_KEYS,
  UI_BLOCK_MAX_TABLE_COLS,
  UI_BLOCK_MAX_TABLE_ROWS,
  UI_BLOCK_MAX_TASK_LIST_ITEMS,
  UI_BLOCK_MAX_TEMPLATE_PARTS,
  UI_BLOCK_MAX_TOTAL_CHART_POINTS,
  UI_BLOCK_MAX_TOTAL_FLOWCHART_EDGES,
  UI_BLOCK_MAX_TOTAL_FLOWCHART_NODES,
  UI_BLOCK_MAX_TOTAL_TABLE_CELLS,
  UI_BLOCK_MAX_TREEMAP_ITEMS,
  UI_BLOCK_MIN_RADAR_AXES,
  UI_BLOCK_MIN_SANKEY_LINKS,
  UI_BLOCK_MIN_SANKEY_NODES,
  UI_BLOCK_SLIDER_MAX_ABS,
  UI_BLOCK_SLIDER_MAX_STEPS,
  UI_CANVAS_MAX_COORD,
  UI_CANVAS_MAX_POLY_POINTS,
  UI_CANVAS_MAX_PRIMITIVES,
  UI_CANVAS_MAX_TOTAL_PRIMITIVES,
  UI_STYLE_MAX_HEIGHT,
  UI_STYLE_MAX_MIN_HEIGHT,
  UI_STYLE_MAX_WIDTH,
  type CompiledUiBlock,
  type CompiledUiTemplate,
  type PrecompiledUiBlockEntry,
  type UiBlockNode,
  type UiBorderWidth,
  type UiButtonVariant,
  type UiCalloutTone,
  type UiCanvasPrimitiveKind,
  type UiChartKind,
  type UiChartSeries,
  type UiCompiledExprRef,
  type UiGridColumns,
  type UiMetricTone,
  type UiSankeyLink,
  type UiSankeyNode,
  type UiSemanticTone,
  type UiStackDirection,
  type UiStackGap,
  type UiStyleAlign,
  type UiStyleJustify,
  type UiStylePadding,
  type UiStyleRadius,
  type UiTabularChartKind,
  type UiTaskItemStatus,
  type UiTextVariant,
  type UiTreemapItem,
} from "./types.ts";

const MAX_STRUCTURED_BLOCKS_PER_MESSAGE = 8;
const MAX_PRECOMPILED_ESTIMATED_BYTES = 2 * 1024 * 1024;
const MAX_RAW_HASH_LENGTH = 64;

const RAW_HASH_RE = /^[A-Za-z0-9:_-]{1,64}$/;

function isValidCompiledExprRef(value: unknown): value is UiCompiledExprRef {
  if (!isPlainObject(value) || hasForbiddenOwnKey(value)) return false;
  if (Object.keys(value).length !== 2) return false;
  return (
    isValidShortString(own(value, "expr"), false, UI_EXPR_MAX_SOURCE_LENGTH) &&
    isValidUiExpressionAst(own(value, "ast"))
  );
}

function isValidCompiledColorSpec(value: unknown, allowGradient: boolean): boolean {
  if (typeof value === "string") {
    if (!isValidShortString(value, false, MAX_COLOR_SPEC_TEMPLATE_LEN)) return false;
    if (hasTemplatePlaceholder(value)) return true;
    const normalized = allowGradient ? normalizeUiBackgroundValue(value) : normalizeUiColorValue(value);
    return normalized !== null && normalized === value;
  }
  return isValidCompiledExprRef(value);
}

function isValidCompiledNumericSpec(
  value: unknown,
  options: { readonly nonNegative?: boolean; readonly safeChartNumber?: boolean; readonly maxAbs?: number } = {},
): boolean {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return false;
    const maxAbs = options.maxAbs ?? UI_BLOCK_CHART_MAX_ABS;
    if (options.safeChartNumber) {
      if (!isSafeChartNumber(value)) return false;
    } else if (Math.abs(value) > maxAbs) {
      return false;
    }
    if (options.nonNegative && value < 0) return false;
    return true;
  }
  return isValidCompiledExprRef(value);
}

const CANVAS_PRIMITIVE_ALLOWED_KEYS: Readonly<Record<UiCanvasPrimitiveKind, ReadonlySet<string>>> = {
  rect: new Set([
    "kind",
    "x",
    "y",
    "width",
    "height",
    "radius",
    "fill",
    "stroke",
    "strokeWidth",
    "dash",
    "opacity",
    "visibleWhen",
  ]),
  circle: new Set(["kind", "cx", "cy", "r", "fill", "stroke", "strokeWidth", "dash", "opacity", "visibleWhen"]),
  ellipse: new Set([
    "kind",
    "cx",
    "cy",
    "rx",
    "ry",
    "rotation",
    "fill",
    "stroke",
    "strokeWidth",
    "dash",
    "opacity",
    "visibleWhen",
  ]),
  line: new Set([
    "kind",
    "x1",
    "y1",
    "x2",
    "y2",
    "stroke",
    "strokeWidth",
    "dash",
    "arrowStart",
    "arrowEnd",
    "opacity",
    "visibleWhen",
  ]),
  polyline: new Set(["kind", "points", "fill", "stroke", "strokeWidth", "dash", "arrowEnd", "opacity", "visibleWhen"]),
  polygon: new Set(["kind", "points", "fill", "stroke", "strokeWidth", "dash", "opacity", "visibleWhen"]),
  path: new Set(["kind", "d", "fill", "fillRule", "stroke", "strokeWidth", "dash", "opacity", "visibleWhen"]),
  arc: new Set([
    "kind",
    "cx",
    "cy",
    "r",
    "startAngle",
    "endAngle",
    "counterclockwise",
    "fill",
    "stroke",
    "strokeWidth",
    "dash",
    "opacity",
    "visibleWhen",
  ]),
  text: new Set([
    "kind",
    "x",
    "y",
    "content",
    "size",
    "weight",
    "align",
    "baseline",
    "color",
    "maxWidth",
    "opacity",
    "visibleWhen",
  ]),
};

function isValidCanvasNumericSpec(value: unknown, nonNegative = false): boolean {
  return isValidCompiledNumericSpec(value, { nonNegative, maxAbs: UI_CANVAS_MAX_COORD });
}

function isValidCompiledCanvasPoints(value: unknown, minPoints: number): boolean {
  if (!Array.isArray(value) || value.length < minPoints || value.length > UI_CANVAS_MAX_POLY_POINTS) return false;
  return value.every((pt) => {
    if (!isPlainObject(pt) || hasForbiddenOwnKey(pt)) return false;
    const keys = Object.keys(pt);
    if (keys.length !== 2) return false;
    return isValidCanvasNumericSpec(own(pt, "x")) && isValidCanvasNumericSpec(own(pt, "y"));
  });
}

function isValidCompiledCanvasPaint(prim: Record<string, unknown>, requireFillOrStroke: boolean): boolean {
  const fill = own(prim, "fill");
  const stroke = own(prim, "stroke");
  const strokeWidth = own(prim, "strokeWidth");
  const dash = own(prim, "dash");
  if (requireFillOrStroke && fill === undefined && stroke === undefined) return false;
  if (fill !== undefined && !isValidCompiledColorSpec(fill, false)) return false;
  if (stroke !== undefined && !isValidCompiledColorSpec(stroke, false)) return false;
  if (strokeWidth !== undefined && !isValidCanvasStrokeWidth(strokeWidth)) return false;
  if (dash !== undefined && !isValidCanvasDash(dash)) return false;
  return true;
}

function isValidCompiledCanvasPrimitive(value: unknown): boolean {
  if (!isPlainObject(value) || hasForbiddenOwnKey(value)) return false;
  const rawKind = own(value, "kind");
  if (typeof rawKind !== "string" || !CANVAS_PRIMITIVE_KINDS.has(rawKind as UiCanvasPrimitiveKind)) return false;
  const kind = rawKind as UiCanvasPrimitiveKind;
  const allowedKeys = CANVAS_PRIMITIVE_ALLOWED_KEYS[kind];
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) return false;
  }

  const opacity = own(value, "opacity");
  if (opacity !== undefined && !isValidCanvasOpacity(opacity)) return false;
  if (!isValidCompiledCondition(own(value, "visibleWhen"))) return false;

  switch (kind) {
    case "rect": {
      const radius = own(value, "radius");
      return (
        isValidCanvasNumericSpec(own(value, "x")) &&
        isValidCanvasNumericSpec(own(value, "y")) &&
        isValidCanvasNumericSpec(own(value, "width"), true) &&
        isValidCanvasNumericSpec(own(value, "height"), true) &&
        (radius === undefined || isValidCanvasNumericSpec(radius, true)) &&
        isValidCompiledCanvasPaint(value, true)
      );
    }
    case "circle":
      return (
        isValidCanvasNumericSpec(own(value, "cx")) &&
        isValidCanvasNumericSpec(own(value, "cy")) &&
        isValidCanvasNumericSpec(own(value, "r"), true) &&
        isValidCompiledCanvasPaint(value, true)
      );
    case "ellipse": {
      const rotation = own(value, "rotation");
      return (
        isValidCanvasNumericSpec(own(value, "cx")) &&
        isValidCanvasNumericSpec(own(value, "cy")) &&
        isValidCanvasNumericSpec(own(value, "rx"), true) &&
        isValidCanvasNumericSpec(own(value, "ry"), true) &&
        (rotation === undefined || isValidCanvasNumericSpec(rotation)) &&
        isValidCompiledCanvasPaint(value, true)
      );
    }
    case "line": {
      const stroke = own(value, "stroke");
      const strokeWidth = own(value, "strokeWidth");
      const dash = own(value, "dash");
      const arrowStart = own(value, "arrowStart");
      const arrowEnd = own(value, "arrowEnd");
      return (
        isValidCanvasNumericSpec(own(value, "x1")) &&
        isValidCanvasNumericSpec(own(value, "y1")) &&
        isValidCanvasNumericSpec(own(value, "x2")) &&
        isValidCanvasNumericSpec(own(value, "y2")) &&
        stroke !== undefined &&
        isValidCompiledColorSpec(stroke, false) &&
        (strokeWidth === undefined || isValidCanvasStrokeWidth(strokeWidth)) &&
        (dash === undefined || isValidCanvasDash(dash)) &&
        (arrowStart === undefined || typeof arrowStart === "boolean") &&
        (arrowEnd === undefined || typeof arrowEnd === "boolean")
      );
    }
    case "polyline": {
      const arrowEnd = own(value, "arrowEnd");
      return (
        isValidCompiledCanvasPoints(own(value, "points"), 2) &&
        isValidCompiledCanvasPaint(value, true) &&
        (arrowEnd === undefined || typeof arrowEnd === "boolean")
      );
    }
    case "polygon":
      return isValidCompiledCanvasPoints(own(value, "points"), 3) && isValidCompiledCanvasPaint(value, true);
    case "path": {
      const d = own(value, "d");
      const fillRule = own(value, "fillRule");
      return (
        typeof d === "string" &&
        validateSvgPathData(d).ok &&
        (fillRule === undefined || isValidCanvasFillRule(fillRule)) &&
        isValidCompiledCanvasPaint(value, true)
      );
    }
    case "arc": {
      const ccw = own(value, "counterclockwise");
      return (
        isValidCanvasNumericSpec(own(value, "cx")) &&
        isValidCanvasNumericSpec(own(value, "cy")) &&
        isValidCanvasNumericSpec(own(value, "r"), true) &&
        isValidCanvasNumericSpec(own(value, "startAngle")) &&
        isValidCanvasNumericSpec(own(value, "endAngle")) &&
        (ccw === undefined || typeof ccw === "boolean") &&
        isValidCompiledCanvasPaint(value, true)
      );
    }
    case "text": {
      const size = own(value, "size");
      const weight = own(value, "weight");
      const align = own(value, "align");
      const baseline = own(value, "baseline");
      const color = own(value, "color");
      const maxWidth = own(value, "maxWidth");
      return (
        isValidCanvasNumericSpec(own(value, "x")) &&
        isValidCanvasNumericSpec(own(value, "y")) &&
        isValidShortString(own(value, "content"), false, MAX_TEXT_LENGTH) &&
        (size === undefined || isValidCanvasTextSize(size)) &&
        (weight === undefined || isValidCanvasTextWeight(weight)) &&
        (align === undefined || isValidCanvasTextAlign(align)) &&
        (baseline === undefined || isValidCanvasTextBaseline(baseline)) &&
        (color === undefined || isValidCompiledColorSpec(color, false)) &&
        (maxWidth === undefined || isValidCanvasTextMaxWidth(maxWidth))
      );
    }
  }
}

function isValidCompiledStyleOverride(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObject(value) || hasForbiddenOwnKey(value)) return false;
  for (const key of Object.keys(value)) {
    if (!STYLE_ALLOWED_KEYS.has(key)) return false;
  }
  const bg = own(value, "background");
  if (bg !== undefined && !isValidCompiledColorSpec(bg, true)) return false;
  const color = own(value, "color");
  if (color !== undefined && !isValidCompiledColorSpec(color, false)) return false;
  const borderColor = own(value, "borderColor");
  if (borderColor !== undefined && !isValidCompiledColorSpec(borderColor, false)) return false;
  const borderWidth = own(value, "borderWidth");
  if (
    borderWidth !== undefined &&
    (typeof borderWidth !== "number" || !STYLE_BORDER_WIDTHS.has(borderWidth as UiBorderWidth))
  ) {
    return false;
  }
  const radius = own(value, "radius");
  if (radius !== undefined && (typeof radius !== "string" || !STYLE_RADII.has(radius as UiStyleRadius))) {
    return false;
  }
  const padding = own(value, "padding");
  if (padding !== undefined && (typeof padding !== "string" || !STYLE_PADDINGS.has(padding as UiStylePadding))) {
    return false;
  }
  const opacity = own(value, "opacity");
  if (
    opacity !== undefined &&
    (typeof opacity !== "number" || !Number.isFinite(opacity) || opacity < 0 || opacity > 1)
  ) {
    return false;
  }
  const width = own(value, "width");
  if (
    width !== undefined &&
    (typeof width !== "number" || !Number.isFinite(width) || width < 1 || width > UI_STYLE_MAX_WIDTH)
  ) {
    return false;
  }
  const height = own(value, "height");
  if (
    height !== undefined &&
    (typeof height !== "number" || !Number.isFinite(height) || height < 1 || height > UI_STYLE_MAX_HEIGHT)
  ) {
    return false;
  }
  const minHeight = own(value, "minHeight");
  if (
    minHeight !== undefined &&
    (typeof minHeight !== "number" ||
      !Number.isFinite(minHeight) ||
      minHeight < 1 ||
      minHeight > UI_STYLE_MAX_MIN_HEIGHT)
  ) {
    return false;
  }
  const align = own(value, "align");
  if (align !== undefined && (typeof align !== "string" || !STYLE_ALIGNS.has(align as UiStyleAlign))) {
    return false;
  }
  const justify = own(value, "justify");
  if (justify !== undefined && (typeof justify !== "string" || !STYLE_JUSTIFIES.has(justify as UiStyleJustify))) {
    return false;
  }
  return true;
}

function isValidCompiledCondition(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObject(value) || hasForbiddenOwnKey(value)) return false;
  if (Object.hasOwn(value, "expr")) {
    if (Object.hasOwn(value, "stateKey") || Object.hasOwn(value, "equals")) return false;
    const expr = own(value, "expr");
    const ast = own(value, "ast");
    return isValidShortString(expr, false, UI_EXPR_MAX_SOURCE_LENGTH) && isValidUiExpressionAst(ast);
  }
  return isSafeUiKey(own(value, "stateKey")) && isValidStatePrimitive(own(value, "equals"));
}

function isValidCompiledTemplate(value: unknown): value is CompiledUiTemplate {
  if (!isPlainObject(value) || hasForbiddenOwnKey(value)) return false;
  const parts = own(value, "parts");
  if (!Array.isArray(parts) || parts.length > UI_BLOCK_MAX_TEMPLATE_PARTS) return false;
  for (const part of parts) {
    if (!isPlainObject(part) || hasForbiddenOwnKey(part)) return false;
    const kind = own(part, "kind");
    if (kind === "text") {
      if (!isValidShortString(own(part, "value"), true, MAX_TEXT_LENGTH)) return false;
    } else if (kind === "key") {
      if (!isSafeUiKey(own(part, "key")) || !isValidShortString(own(part, "raw"), false, MAX_TEMPLATE_KEY_RAW_LEN)) {
        return false;
      }
    } else if (kind === "expr") {
      if (
        !isValidShortString(own(part, "source"), false, UI_EXPR_MAX_SOURCE_LENGTH) ||
        !isValidShortString(own(part, "raw"), false, MAX_TEMPLATE_EXPR_RAW_LEN) ||
        !isValidUiExpressionAst(own(part, "ast"))
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

export function isValidCompiledUiBlock(value: unknown): value is CompiledUiBlock {
  if (!isPlainObject(value) || hasForbiddenOwnKey(value)) return false;
  if (own(value, "version") !== SUPPORTED_BLOCK_VERSION) return false;
  if (!isValidOptionalShortString(own(value, "title"))) return false;
  if (!isValidShortString(own(value, "fallbackText"), true, MAX_FALLBACK_LENGTH)) return false;

  const rawState = own(value, "initialState");
  if (!isPlainObject(rawState) || hasForbiddenOwnKey(rawState)) return false;
  const stateKeys = Object.keys(rawState);
  if (stateKeys.length > UI_BLOCK_MAX_STATE_KEYS) return false;
  for (const k of stateKeys) {
    if (!isSafeUiKey(k) || !isValidStatePrimitive(rawState[k])) return false;
  }

  const rawComputed = own(value, "computed");
  const rawOrder = own(value, "computedOrder");
  const computedKeySet = new Set<string>();
  if ((rawComputed === undefined) !== (rawOrder === undefined)) return false;
  if (rawComputed !== undefined) {
    if (!isPlainObject(rawComputed) || hasForbiddenOwnKey(rawComputed)) return false;
    if (!Array.isArray(rawOrder)) return false;
    const compKeys = Object.keys(rawComputed);
    if (compKeys.length === 0 || compKeys.length > UI_BLOCK_MAX_COMPUTED_KEYS || rawOrder.length !== compKeys.length) {
      return false;
    }
    const compAstMap = new Map<string, UiExprNode>();
    for (const k of compKeys) {
      if (!isSafeUiKey(k) || isReservedUiExprIdentifier(k) || Object.hasOwn(rawState, k)) return false;
      const entry = rawComputed[k];
      if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) return false;
      const src = own(entry, "source");
      const ast = own(entry, "ast");
      const deps = own(entry, "deps");
      if (
        !isValidShortString(src, false, UI_EXPR_MAX_SOURCE_LENGTH) ||
        !isValidUiExpressionAst(ast) ||
        !Array.isArray(deps) ||
        deps.length > UI_EXPR_MAX_AST_NODES ||
        !deps.every((d) => typeof d === "string" && isSafeUiKey(d))
      ) {
        return false;
      }
      compAstMap.set(k, ast);
      computedKeySet.add(k);
    }
    // Verify `computedOrder` is a valid acyclic topological permutation over unqualified scope deps (S5).
    const resolved = new Set<string>();
    for (const k of rawOrder) {
      if (typeof k !== "string" || !compAstMap.has(k) || resolved.has(k)) return false;
      const actualScopeDeps = collectUiExpressionComputedDeps(compAstMap.get(k)!);
      for (const dep of actualScopeDeps) {
        if (compAstMap.has(dep) && !resolved.has(dep)) return false;
      }
      resolved.add(k);
    }
  }

  // Lightweight control stateKey validator (S6): safe key, present in initialState with matching type, no computed clash.
  const isValidControlStateKey = (key: unknown, expectedType: "string" | "boolean" | "number"): key is string =>
    isSafeUiKey(key) &&
    Object.hasOwn(rawState, key) &&
    !computedKeySet.has(key) &&
    typeof rawState[key] === expectedType;

  const rawTemplates = own(value, "compiledTemplates");
  if (rawTemplates !== undefined) {
    if (!isPlainObject(rawTemplates) || hasForbiddenOwnKey(rawTemplates)) return false;
    const tplKeys = Object.keys(rawTemplates);
    if (tplKeys.length > UI_BLOCK_MAX_COMPILED_TEMPLATES) return false;
    for (const k of tplKeys) {
      if (!isValidShortString(k, false, MAX_TEXT_LENGTH) || !isValidCompiledTemplate(rawTemplates[k])) return false;
    }
  }

  const declaredNodeCount = own(value, "nodeCount");
  const declaredMaxDepth = own(value, "maxDepth");
  if (
    typeof declaredNodeCount !== "number" ||
    !Number.isInteger(declaredNodeCount) ||
    declaredNodeCount < 1 ||
    declaredNodeCount > UI_BLOCK_MAX_NODES ||
    typeof declaredMaxDepth !== "number" ||
    !Number.isInteger(declaredMaxDepth) ||
    declaredMaxDepth < 1 ||
    declaredMaxDepth > UI_BLOCK_MAX_DEPTH
  ) {
    return false;
  }

  const active = new Set<object>();
  let nodeCount = 0;
  let maxDepth = 0;
  let totalTableCells = 0;
  let totalChartPoints = 0;
  let totalFlowcharts = 0;
  let totalFlowchartNodes = 0;
  let totalFlowchartEdges = 0;
  let totalCanvases = 0;
  let totalCanvasPrimitives = 0;
  const selectorOptions = new Map<string, Set<string>>();
  const seenSubmitActionIds = new Set<string>();

  const checkSelectorOptions = (stateKey: string, optionIds: Set<string>): boolean => {
    const initialVal = rawState[stateKey];
    if (typeof initialVal !== "string" || !optionIds.has(initialVal)) return false;
    const existing = selectorOptions.get(stateKey);
    if (!existing) {
      selectorOptions.set(stateKey, new Set(optionIds));
      return true;
    }
    if (existing.size !== optionIds.size) return false;
    for (const id of existing) {
      if (!optionIds.has(id)) return false;
    }
    return true;
  };

  const validateNode = (node: unknown, depth: number): boolean => {
    if (depth > UI_BLOCK_MAX_DEPTH) return false;
    if (!isPlainObject(node) || hasForbiddenOwnKey(node) || active.has(node)) return false;
    nodeCount += 1;
    if (nodeCount > UI_BLOCK_MAX_NODES) return false;
    if (depth > maxDepth) maxDepth = depth;

    const type = own(node, "type");
    if (typeof type !== "string" || !NODE_TYPES.has(type)) return false;
    if (!isValidCompiledCondition(own(node, "visibleWhen"))) return false;

    active.add(node);
    let ok = false;

    switch (type) {
      case "stack": {
        const dir = own(node, "direction");
        const gap = own(node, "gap");
        const children = own(node, "children");
        if (
          typeof dir === "string" &&
          STACK_DIRECTIONS.has(dir as UiStackDirection) &&
          typeof gap === "string" &&
          STACK_GAPS.has(gap as UiStackGap) &&
          isValidCompiledStyleOverride(own(node, "style")) &&
          Array.isArray(children) &&
          children.length <= UI_BLOCK_MAX_NODES
        ) {
          ok = children.every((c) => validateNode(c, depth + 1));
        }
        break;
      }
      case "grid": {
        const cols = own(node, "columns");
        const gap = own(node, "gap");
        const children = own(node, "children");
        if (
          typeof cols === "number" &&
          GRID_COLUMNS.has(cols as UiGridColumns) &&
          typeof gap === "string" &&
          STACK_GAPS.has(gap as UiStackGap) &&
          isValidCompiledStyleOverride(own(node, "style")) &&
          Array.isArray(children) &&
          children.length <= UI_BLOCK_MAX_NODES
        ) {
          ok = children.every((c) => validateNode(c, depth + 1));
        }
        break;
      }
      case "box": {
        const children = own(node, "children");
        if (
          isValidCompiledStyleOverride(own(node, "style")) &&
          Array.isArray(children) &&
          children.length <= UI_BLOCK_MAX_NODES
        ) {
          ok = children.every((c) => validateNode(c, depth + 1));
        }
        break;
      }
      case "card": {
        const children = own(node, "children");
        if (
          isValidOptionalShortString(own(node, "title")) &&
          isValidOptionalShortString(own(node, "subtitle")) &&
          isValidCompiledStyleOverride(own(node, "style")) &&
          Array.isArray(children) &&
          children.length <= UI_BLOCK_MAX_NODES
        ) {
          ok = children.every((c) => validateNode(c, depth + 1));
        }
        break;
      }
      case "divider": {
        ok = isValidOptionalShortString(own(node, "label"));
        break;
      }
      case "metric": {
        const tone = own(node, "tone");
        ok =
          isValidShortString(own(node, "label")) &&
          isValidShortString(own(node, "value"), true) &&
          isValidOptionalShortString(own(node, "delta")) &&
          typeof tone === "string" &&
          METRIC_TONES.has(tone as UiMetricTone) &&
          isValidCompiledStyleOverride(own(node, "style"));
        break;
      }
      case "callout": {
        const tone = own(node, "tone");
        ok =
          typeof tone === "string" &&
          CALLOUT_TONES.has(tone as UiCalloutTone) &&
          isValidOptionalShortString(own(node, "title")) &&
          isValidShortString(own(node, "text"), false, MAX_TEXT_LENGTH);
        break;
      }
      case "text": {
        const variant = own(node, "variant");
        ok =
          isValidShortString(own(node, "content"), true, MAX_TEXT_LENGTH) &&
          typeof variant === "string" &&
          TEXT_VARIANTS.has(variant as UiTextVariant) &&
          isValidCompiledStyleOverride(own(node, "style"));
        break;
      }
      case "progress": {
        const max = own(node, "max");
        const tone = own(node, "tone");
        const color = own(node, "color");
        ok =
          isValidOptionalShortString(own(node, "label")) &&
          isValidCompiledNumericSpec(own(node, "value")) &&
          typeof max === "number" &&
          isSafeChartNumber(max) &&
          max > 0 &&
          isValidOptionalShortString(own(node, "valueText")) &&
          typeof tone === "string" &&
          METRIC_TONES.has(tone as UiMetricTone) &&
          (color === undefined || isValidCompiledColorSpec(color, false)) &&
          isValidCompiledStyleOverride(own(node, "style"));
        break;
      }
      case "badge": {
        const tone = own(node, "tone");
        const color = own(node, "color");
        ok =
          isValidShortString(own(node, "label")) &&
          typeof tone === "string" &&
          SEMANTIC_TONES.has(tone as UiSemanticTone) &&
          (color === undefined || isValidCompiledColorSpec(color, false)) &&
          isValidCompiledStyleOverride(own(node, "style"));
        break;
      }
      case "taskList": {
        const items = own(node, "items");
        if (
          isValidOptionalShortString(own(node, "title")) &&
          Array.isArray(items) &&
          items.length > 0 &&
          items.length <= UI_BLOCK_MAX_TASK_LIST_ITEMS
        ) {
          const seen = new Set<string>();
          ok = items.every((item) => {
            if (!isPlainObject(item) || hasForbiddenOwnKey(item)) return false;
            const id = own(item, "id");
            const label = own(item, "label");
            const status = own(item, "status");
            const detail = own(item, "detail");
            const progress = own(item, "progress");
            if (
              !isValidShortString(id) ||
              seen.has(id) ||
              !isValidShortString(label) ||
              typeof status !== "string" ||
              !TASK_ITEM_STATUSES.has(status as UiTaskItemStatus) ||
              !isValidOptionalShortString(detail, MAX_TEXT_LENGTH) ||
              (progress !== undefined &&
                (typeof progress !== "number" || !Number.isFinite(progress) || progress < 0 || progress > 100))
            ) {
              return false;
            }
            seen.add(id);
            return true;
          });
        }
        break;
      }
      case "table": {
        const cols = own(node, "columns");
        const rows = own(node, "rows");
        if (
          Array.isArray(cols) &&
          cols.length > 0 &&
          cols.length <= UI_BLOCK_MAX_TABLE_COLS &&
          cols.every((c) => isValidShortString(c, true)) &&
          Array.isArray(rows) &&
          rows.length <= UI_BLOCK_MAX_TABLE_ROWS
        ) {
          totalTableCells += rows.length * cols.length;
          if (totalTableCells <= UI_BLOCK_MAX_TOTAL_TABLE_CELLS) {
            ok = rows.every(
              (row) =>
                Array.isArray(row) &&
                row.length <= cols.length &&
                row.every(
                  (cell) =>
                    cell === null ||
                    typeof cell === "boolean" ||
                    (typeof cell === "number" && Number.isFinite(cell)) ||
                    isValidShortString(cell, true, MAX_TEXT_LENGTH),
                ),
            );
          }
        }
        break;
      }
      case "tabs": {
        const stateKey = own(node, "stateKey");
        const items = own(node, "items");
        if (
          isValidControlStateKey(stateKey, "string") &&
          Array.isArray(items) &&
          items.length > 0 &&
          items.length <= MAX_TABS_ITEMS
        ) {
          const seen = new Set<string>();
          const itemsOk = items.every((item) => {
            if (!isPlainObject(item) || hasForbiddenOwnKey(item)) return false;
            const id = own(item, "id");
            const label = own(item, "label");
            const children = own(item, "children");
            if (
              !isValidShortString(id) ||
              seen.has(id) ||
              !isValidShortString(label) ||
              !Array.isArray(children) ||
              children.length > UI_BLOCK_MAX_NODES
            ) {
              return false;
            }
            seen.add(id);
            return children.every((c) => validateNode(c, depth + 1));
          });
          ok = itemsOk && checkSelectorOptions(stateKey, seen);
        }
        break;
      }
      case "toggle":
        ok =
          isValidControlStateKey(own(node, "stateKey"), "boolean") &&
          isValidShortString(own(node, "label")) &&
          isValidOptionalShortString(own(node, "description"), MAX_TEXT_LENGTH);
        break;
      case "slider": {
        const min = own(node, "min");
        const max = own(node, "max");
        const step = own(node, "step");
        if (
          isValidControlStateKey(own(node, "stateKey"), "number") &&
          isValidShortString(own(node, "label")) &&
          isValidOptionalShortString(own(node, "unit"), 32) &&
          typeof min === "number" &&
          typeof max === "number" &&
          Number.isFinite(min) &&
          Number.isFinite(max) &&
          Math.abs(min) <= UI_BLOCK_SLIDER_MAX_ABS &&
          Math.abs(max) <= UI_BLOCK_SLIDER_MAX_ABS &&
          max - min >= UI_BLOCK_CHART_MIN_NONZERO_ABS
        ) {
          const span = max - min;
          ok =
            step === undefined ||
            (typeof step === "number" &&
              Number.isFinite(step) &&
              step > 0 &&
              step <= span &&
              span / step <= UI_BLOCK_SLIDER_MAX_STEPS);
        }
        break;
      }
      case "choice": {
        const stateKey = own(node, "stateKey");
        const options = own(node, "options");
        if (
          isValidControlStateKey(stateKey, "string") &&
          isValidOptionalShortString(own(node, "label")) &&
          Array.isArray(options) &&
          options.length > 0 &&
          options.length <= MAX_CHOICE_OPTIONS
        ) {
          const seen = new Set<string>();
          const optsOk = options.every((opt) => {
            if (!isPlainObject(opt) || hasForbiddenOwnKey(opt)) return false;
            const id = own(opt, "id");
            const label = own(opt, "label");
            if (!isValidShortString(id) || seen.has(id) || !isValidShortString(label)) return false;
            seen.add(id);
            return true;
          });
          ok = optsOk && checkSelectorOptions(stateKey, seen);
        }
        break;
      }
      case "radioGroup": {
        const stateKey = own(node, "stateKey");
        const dir = own(node, "direction");
        const options = own(node, "options");
        if (
          isValidControlStateKey(stateKey, "string") &&
          isValidOptionalShortString(own(node, "label")) &&
          typeof dir === "string" &&
          STACK_DIRECTIONS.has(dir as UiStackDirection) &&
          Array.isArray(options) &&
          options.length > 0 &&
          options.length <= UI_BLOCK_MAX_RADIO_OPTIONS
        ) {
          const seen = new Set<string>();
          const optsOk = options.every((opt) => {
            if (!isPlainObject(opt) || hasForbiddenOwnKey(opt)) return false;
            const id = own(opt, "id");
            const label = own(opt, "label");
            if (
              !isValidShortString(id) ||
              seen.has(id) ||
              !isValidShortString(label) ||
              !isValidOptionalShortString(own(opt, "description"), MAX_TEXT_LENGTH)
            ) {
              return false;
            }
            seen.add(id);
            return true;
          });
          ok = optsOk && checkSelectorOptions(stateKey, seen);
        }
        break;
      }
      case "button": {
        const variant = own(node, "variant");
        const action = own(node, "action");
        if (
          isValidShortString(own(node, "label")) &&
          typeof variant === "string" &&
          BUTTON_VARIANTS.has(variant as UiButtonVariant) &&
          isValidCompiledCondition(own(node, "disabledWhen")) &&
          isPlainObject(action) &&
          !hasForbiddenOwnKey(action)
        ) {
          const kind = own(action, "kind");
          if (kind === "set_state") {
            const updates = own(action, "updates");
            if (Object.keys(action).length === 2 && isPlainObject(updates) && !hasForbiddenOwnKey(updates)) {
              const keys = Object.keys(updates);
              ok =
                keys.length > 0 &&
                keys.length <= UI_BLOCK_MAX_BUTTON_UPDATES &&
                keys.every((k) => {
                  if (!isSafeUiKey(k) || !Object.hasOwn(rawState, k) || computedKeySet.has(k)) return false;
                  const val = updates[k];
                  return isValidStatePrimitive(val) || isValidCompiledExprRef(val);
                });
            }
          } else if (kind === "submit") {
            const actionId = own(action, "actionId");
            const message = own(action, "message");
            const payloadKeys = own(action, "payloadKeys");
            const expectedKeys = payloadKeys !== undefined ? 4 : 3;
            if (
              Object.keys(action).length === expectedKeys &&
              isSafeUiKey(actionId) &&
              !seenSubmitActionIds.has(actionId) &&
              isValidShortString(message, false, MAX_TEXT_LENGTH)
            ) {
              seenSubmitActionIds.add(actionId);
              if (payloadKeys === undefined) {
                ok = true;
              } else if (
                Array.isArray(payloadKeys) &&
                payloadKeys.length > 0 &&
                payloadKeys.length <= UI_BLOCK_MAX_BUTTON_PAYLOAD_KEYS
              ) {
                const seen = new Set<string>();
                ok = payloadKeys.every((k) => {
                  if (!isSafeUiKey(k) || seen.has(k)) return false;
                  seen.add(k);
                  return true;
                });
              }
            }
          }
        }
        break;
      }
      case "fileRef": {
        const path = own(node, "path");
        const line = own(node, "line");
        const endLine = own(node, "endLine");
        ok =
          isValidShortString(path, false, UI_BLOCK_MAX_FILE_REF_PATH_LEN) &&
          !hasControlChar(path) &&
          isValidOptionalShortString(own(node, "label")) &&
          isValidOptionalShortString(own(node, "detail"), MAX_TEXT_LENGTH) &&
          (line === undefined ||
            (typeof line === "number" && Number.isInteger(line) && line >= 1 && line <= UI_BLOCK_MAX_FILE_REF_LINE)) &&
          (endLine === undefined ||
            (typeof line === "number" &&
              typeof endLine === "number" &&
              Number.isInteger(endLine) &&
              endLine >= line &&
              endLine <= UI_BLOCK_MAX_FILE_REF_LINE));
        break;
      }
      case "chart": {
        const kind = own(node, "kind");
        const height = own(node, "height");
        const baseOk =
          typeof kind === "string" &&
          CHART_KINDS.has(kind as UiChartKind) &&
          isValidOptionalShortString(own(node, "title")) &&
          (height === undefined ||
            (typeof height === "number" &&
              Number.isFinite(height) &&
              height >= MIN_CHART_HEIGHT &&
              height <= MAX_CHART_HEIGHT));
        if (!baseOk) break;

        if (kind === "arc") {
          totalChartPoints += 1;
          const max = own(node, "max");
          const color = own(node, "color");
          ok =
            totalChartPoints <= UI_BLOCK_MAX_TOTAL_CHART_POINTS &&
            isValidCompiledNumericSpec(own(node, "value"), { nonNegative: true, safeChartNumber: true }) &&
            typeof max === "number" &&
            isSafeChartNumber(max) &&
            max > 0 &&
            isValidOptionalShortString(own(node, "valueLabel")) &&
            isValidOptionalShortString(own(node, "subtitle")) &&
            (color === undefined || isValidCompiledColorSpec(color, false));
          break;
        }

        if (kind === "sankey") {
          const nodes = own(node, "nodes");
          const links = own(node, "links");
          if (
            Array.isArray(nodes) &&
            nodes.length >= UI_BLOCK_MIN_SANKEY_NODES &&
            nodes.length <= UI_BLOCK_MAX_SANKEY_NODES &&
            Array.isArray(links) &&
            links.length >= UI_BLOCK_MIN_SANKEY_LINKS &&
            links.length <= UI_BLOCK_MAX_SANKEY_LINKS
          ) {
            totalChartPoints += links.length;
            if (totalChartPoints <= UI_BLOCK_MAX_TOTAL_CHART_POINTS) {
              const seenNodeIds = new Set<string>();
              const nodesOk = nodes.every((n) => {
                if (!isPlainObject(n) || hasForbiddenOwnKey(n)) return false;
                const id = own(n, "id");
                const label = own(n, "label");
                const color = own(n, "color");
                if (!isValidShortString(id) || seenNodeIds.has(id) || !isValidShortString(label)) return false;
                if (color !== undefined && (typeof color !== "string" || !isValidUiColorValue(color))) return false;
                seenNodeIds.add(id);
                return true;
              });
              let linkSum = 0;
              const linksOk =
                nodesOk &&
                links.every((l) => {
                  if (!isPlainObject(l) || hasForbiddenOwnKey(l)) return false;
                  const src = own(l, "source");
                  const tgt = own(l, "target");
                  const val = own(l, "value");
                  if (
                    typeof src !== "string" ||
                    typeof tgt !== "string" ||
                    !seenNodeIds.has(src) ||
                    !seenNodeIds.has(tgt) ||
                    src === tgt ||
                    typeof val !== "number" ||
                    !isSafeChartNumber(val) ||
                    val <= 0
                  ) {
                    return false;
                  }
                  linkSum += val;
                  return true;
                });
              ok =
                linksOk &&
                Number.isFinite(linkSum) &&
                linkSum <= UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_SANKEY_LINKS &&
                isSankeyGraphAcyclic(nodes as unknown as UiSankeyNode[], links as unknown as UiSankeyLink[]);
            }
          }
          break;
        }

        if (kind === "treemap") {
          const items = own(node, "items");
          if (Array.isArray(items) && items.length > 0 && items.length <= UI_BLOCK_MAX_TREEMAP_ITEMS) {
            totalChartPoints += items.length;
            if (totalChartPoints <= UI_BLOCK_MAX_TOTAL_CHART_POINTS) {
              const seenIds = new Set<string>();
              const itemsOk = items.every((item) => {
                if (!isPlainObject(item) || hasForbiddenOwnKey(item)) return false;
                const id = own(item, "id");
                const label = own(item, "label");
                const parent = own(item, "parent");
                const val = own(item, "value");
                const color = own(item, "color");
                if (!isValidShortString(id) || seenIds.has(id) || !isValidShortString(label)) return false;
                if (parent !== undefined && !isValidShortString(parent)) return false;
                if (val !== undefined && (typeof val !== "number" || !isSafeChartNumber(val) || val <= 0)) {
                  return false;
                }
                if (color !== undefined && (typeof color !== "string" || !isValidUiColorValue(color))) return false;
                seenIds.add(id);
                return true;
              });
              ok = itemsOk && validateTreemapHierarchy(items as unknown as UiTreemapItem[]).ok;
            }
          }
          break;
        }

        // Tabular charts: bar | line | area | pie | radar
        if (!TABULAR_CHART_KINDS.has(kind as UiTabularChartKind)) break;
        const xKey = own(node, "xKey");
        const series = own(node, "series");
        const data = own(node, "data");
        const filter = own(node, "filterByState");
        if (
          isSafeUiKey(xKey) &&
          Array.isArray(series) &&
          series.length > 0 &&
          series.length <= UI_BLOCK_MAX_CHART_SERIES &&
          (kind !== "pie" || series.length === 1) &&
          (kind !== "radar" || series.length <= UI_BLOCK_MAX_RADAR_SERIES) &&
          Array.isArray(data) &&
          data.length <= UI_BLOCK_MAX_CHART_POINTS &&
          (kind !== "radar" || (data.length >= UI_BLOCK_MIN_RADAR_AXES && data.length <= UI_BLOCK_MAX_RADAR_AXES))
        ) {
          totalChartPoints += data.length;
          if (totalChartPoints <= UI_BLOCK_MAX_TOTAL_CHART_POINTS) {
            const seenSeries = new Set<string>();
            const seriesOk = series.every((s) => {
              if (!isPlainObject(s) || hasForbiddenOwnKey(s)) return false;
              const k = own(s, "key");
              const c = own(s, "color");
              if (!isSafeUiKey(k) || seenSeries.has(k) || !isValidOptionalShortString(own(s, "label"))) return false;
              if (c !== undefined && (typeof c !== "string" || !isValidUiColorValue(c))) return false;
              seenSeries.add(k);
              return true;
            });
            const dataOk =
              seriesOk &&
              data.every((row) => {
                if (!isPlainObject(row) || hasForbiddenOwnKey(row)) return false;
                const rowKeys = Object.keys(row);
                if (rowKeys.length > MAX_DATUM_KEYS || !Object.hasOwn(row, xKey)) return false;
                for (const rk of rowKeys) {
                  if (!isSafeUiKey(rk)) return false;
                  const rv = row[rk];
                  if (typeof rv === "number") {
                    if (!isSafeChartNumber(rv)) return false;
                  } else if (!isValidShortString(rv, true)) {
                    return false;
                  }
                }
                for (const sk of seenSeries) {
                  if (Object.hasOwn(row, sk) && typeof row[sk] !== "number") return false;
                }
                return true;
              });
            const filterOk =
              filter === undefined ||
              (isPlainObject(filter) &&
                !hasForbiddenOwnKey(filter) &&
                isSafeUiKey(own(filter, "stateKey")) &&
                isSafeUiKey(own(filter, "field")) &&
                isValidOptionalShortString(own(filter, "allValue")));
            let domainOk = false;
            if (dataOk && filterOk) {
              const typedSeries = series as unknown as readonly UiChartSeries[];
              const typedData = data as unknown as readonly Readonly<Record<string, string | number>>[];
              if (kind === "pie") {
                const pieKey = typedSeries[0]!.key;
                let pieSum = 0;
                let pieCount = 0;
                domainOk = true;
                for (const row of typedData) {
                  if (!Object.hasOwn(row, pieKey)) continue;
                  const val = row[pieKey] as number;
                  if (val < 0) {
                    domainOk = false;
                    break;
                  }
                  pieSum += val;
                  pieCount += 1;
                }
                if (
                  domainOk &&
                  pieCount > 0 &&
                  (!Number.isFinite(pieSum) ||
                    pieSum < UI_BLOCK_CHART_MIN_NONZERO_ABS ||
                    pieSum > UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_CHART_POINTS)
                ) {
                  domainOk = false;
                }
              } else {
                const checkLinearRows = (
                  rows: readonly Readonly<Record<string, string | number>>[],
                  requireMinRadarPerSeries: boolean,
                ) => {
                  let minY = Number.POSITIVE_INFINITY;
                  let maxY = Number.NEGATIVE_INFINITY;
                  let count = 0;
                  const radarCounts = requireMinRadarPerSeries && kind === "radar" ? new Map<string, number>() : null;
                  if (radarCounts) {
                    for (const s of typedSeries) radarCounts.set(s.key, 0);
                  }
                  for (const row of rows) {
                    for (const s of typedSeries) {
                      if (!Object.hasOwn(row, s.key)) continue;
                      const val = row[s.key];
                      if (typeof val !== "number" || !isSafeChartNumber(val)) return false;
                      if (kind === "radar" && val < 0) return false;
                      if (val < minY) minY = val;
                      if (val > maxY) maxY = val;
                      count += 1;
                      if (radarCounts) radarCounts.set(s.key, (radarCounts.get(s.key) ?? 0) + 1);
                    }
                  }
                  if (radarCounts) {
                    for (const s of typedSeries) {
                      if ((radarCounts.get(s.key) ?? 0) < UI_BLOCK_MIN_RADAR_AXES) return false;
                    }
                  }
                  if (count === 0) return true;
                  const domainMin = kind === "bar" || kind === "radar" ? Math.min(0, minY) : minY;
                  const domainMax = kind === "bar" || kind === "radar" ? Math.max(0, maxY) : maxY;
                  return isSafeLinearDomain(domainMin, domainMax);
                };
                domainOk = checkLinearRows(typedData, kind === "radar");
                if (domainOk && filter) {
                  const field = (filter as { field: string }).field;
                  const groups = new Map<string, Readonly<Record<string, string | number>>[]>();
                  for (const row of typedData) {
                    if (!Object.hasOwn(row, field)) continue;
                    const gKey = String(row[field]);
                    let list = groups.get(gKey);
                    if (!list) {
                      list = [];
                      groups.set(gKey, list);
                    }
                    list.push(row);
                  }
                  for (const subset of groups.values()) {
                    if (!checkLinearRows(subset, false)) {
                      domainOk = false;
                      break;
                    }
                  }
                }
              }
            }
            ok = domainOk;
          }
        }
        break;
      }
      case "flowchart": {
        totalFlowcharts += 1;
        if (totalFlowcharts > UI_BLOCK_MAX_FLOWCHARTS) break;
        const dir = own(node, "direction");
        const nodes = own(node, "nodes");
        const edges = own(node, "edges");
        const layout = own(node, "layout");
        if (
          isValidOptionalShortString(own(node, "title")) &&
          typeof dir === "string" &&
          FLOW_DIRECTIONS.has(dir as UiFlowDirection) &&
          Array.isArray(nodes) &&
          nodes.length > 0 &&
          nodes.length <= UI_FLOWCHART_MAX_NODES &&
          Array.isArray(edges) &&
          edges.length <= UI_FLOWCHART_MAX_EDGES
        ) {
          totalFlowchartNodes += nodes.length;
          totalFlowchartEdges += edges.length;
          if (
            totalFlowchartNodes > UI_BLOCK_MAX_TOTAL_FLOWCHART_NODES ||
            totalFlowchartEdges > UI_BLOCK_MAX_TOTAL_FLOWCHART_EDGES
          ) {
            break;
          }
          const seenIds = new Set<string>();
          const nodesOk = nodes.every((n) => {
            if (!isPlainObject(n) || hasForbiddenOwnKey(n)) return false;
            const id = own(n, "id");
            const label = own(n, "label");
            const subtitle = own(n, "subtitle");
            const shape = own(n, "shape");
            const tone = own(n, "tone");
            const color = own(n, "color");
            if (
              !isValidShortString(id) ||
              seenIds.has(id) ||
              !isValidShortString(label) ||
              !isValidOptionalShortString(subtitle) ||
              typeof shape !== "string" ||
              !FLOW_NODE_SHAPES.has(shape as UiFlowNodeShape) ||
              typeof tone !== "string" ||
              !SEMANTIC_TONES.has(tone as UiFlowNodeTone) ||
              (color !== undefined && (typeof color !== "string" || !isValidUiColorValue(color)))
            ) {
              return false;
            }
            seenIds.add(id);
            return true;
          });
          const edgesOk =
            nodesOk &&
            edges.every((e) => {
              if (!isPlainObject(e) || hasForbiddenOwnKey(e)) return false;
              const from = own(e, "from");
              const to = own(e, "to");
              const label = own(e, "label");
              const dashed = own(e, "dashed");
              return (
                typeof from === "string" &&
                typeof to === "string" &&
                seenIds.has(from) &&
                seenIds.has(to) &&
                isValidOptionalShortString(label) &&
                (dashed === undefined || typeof dashed === "boolean")
              );
            });
          ok =
            edgesOk &&
            isValidUiFlowchartLayout(layout, nodes as unknown as UiFlowNode[], edges as unknown as UiFlowEdge[]);
        }
        break;
      }
      case "canvas": {
        totalCanvases += 1;
        if (totalCanvases > UI_BLOCK_MAX_CANVASES) break;
        const background = own(node, "background");
        const primitives = own(node, "primitives");
        if (
          isValidOptionalShortString(own(node, "title")) &&
          isValidCanvasWidth(own(node, "width")) &&
          isValidCanvasHeight(own(node, "height")) &&
          (background === undefined || isValidCompiledColorSpec(background, false)) &&
          Array.isArray(primitives) &&
          primitives.length > 0 &&
          primitives.length <= UI_CANVAS_MAX_PRIMITIVES
        ) {
          totalCanvasPrimitives += primitives.length;
          if (totalCanvasPrimitives <= UI_CANVAS_MAX_TOTAL_PRIMITIVES) {
            ok = primitives.every(isValidCompiledCanvasPrimitive);
          }
        }
        break;
      }
      default:
        ok = false;
    }

    active.delete(node);
    return ok;
  };

  if (!validateNode(own(value, "root"), 1)) return false;
  if (nodeCount !== declaredNodeCount || maxDepth !== declaredMaxDepth) return false;
  if (!hasValidInteractiveOpacity(own(value, "root") as UiBlockNode)) return false;
  // Require every `{{` template string in `doc` to exist in `compiledTemplates` and pass expansion caps (M2/M3).
  return verifyCompiledTemplateExpansionBudget(value as unknown as CompiledUiBlock);
}

/**
 * Zero-Zod structural runtime guard for inbound wire `PrecompiledUiBlockEntry` payloads.
 * Verifies outer source/index/rawHash bounds as well as deep `CompiledUiBlock` and `UiExprNode` AST invariants
 * so the client can safely accept Host-precompiled blocks and fall back to local compilation on any mismatch.
 */
export function isValidPrecompiledUiEntry(value: unknown): value is PrecompiledUiBlockEntry {
  if (!isPlainObject(value) || hasForbiddenOwnKey(value)) return false;
  const source = own(value, "source");
  const index = own(value, "index");
  const rawHash = own(value, "rawHash");
  if (source !== "fence" && source !== "block") return false;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return false;
  if (source === "fence" && index >= UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE) return false;
  if (source === "block" && index >= MAX_STRUCTURED_BLOCKS_PER_MESSAGE) return false;
  if (typeof rawHash !== "string" || rawHash.length > MAX_RAW_HASH_LENGTH || !RAW_HASH_RE.test(rawHash)) {
    return false;
  }

  const partial = own(value, "partial");
  if (partial !== undefined && typeof partial !== "boolean") return false;
  if (partial === true && source !== "fence") return false;

  const result = own(value, "result");
  if (!isPlainObject(result) || hasForbiddenOwnKey(result)) return false;
  const okFlag = own(result, "ok");
  if (typeof okFlag !== "boolean") return false;

  if (!okFlag) {
    if (partial === true) return false;
    return (
      isValidShortString(own(result, "reason"), false, 128) &&
      isValidShortString(own(result, "fallbackText"), true, MAX_FALLBACK_LENGTH)
    );
  }

  const searchText = own(result, "searchText");
  const estimatedBytes = own(result, "estimatedBytes");
  if (
    !isValidShortString(searchText, true, UI_BLOCK_MAX_SEARCH_TEXT_CHARS) ||
    typeof estimatedBytes !== "number" ||
    !Number.isInteger(estimatedBytes) ||
    estimatedBytes < 0 ||
    estimatedBytes > MAX_PRECOMPILED_ESTIMATED_BYTES
  ) {
    return false;
  }

  return isValidCompiledUiBlock(own(result, "doc"));
}
