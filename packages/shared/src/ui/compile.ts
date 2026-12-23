// Raw JSON/object/envelope compiler with 7 canonical normalizations, node/style/computed compilation,
// template precompilation & expansion budget checks, and in-memory IR byte estimation.
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation.

import {
  collectUiExpressionComputedDeps,
  compileUiExpression,
  isReservedUiExprIdentifier,
  UI_EXPR_MAX_SOURCE_LENGTH,
  type UiExprNode,
} from "../uiExpression.ts";
import {
  layoutUiFlowchart,
  UI_FLOWCHART_MAX_CANVAS_HEIGHT,
  UI_FLOWCHART_MAX_CANVAS_WIDTH,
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
import {
  compileUiTemplate,
  extractUiBlockSearchText,
  MAX_TEMPLATE_EXPR_RAW_LEN,
  verifyCompiledTemplateExpansionBudget,
  visitDocTemplateStrings,
} from "./eval.ts";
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
  isValidUiColorValue,
  isWellFormedUnicode,
  measureObjectBytes,
  normalizeUiBackgroundValue,
  normalizeUiColorValue,
  normalizeZero,
  own,
  readTopLevelFallback,
  sanitizeFallbackText,
  snapSliderValue,
  utf8ByteLength,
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
  MAX_SHORT_TEXT_LENGTH,
  MAX_STATE_STRING_LENGTH,
  MAX_TABS_ITEMS,
  MAX_TEXT_LENGTH,
  METRIC_TONES,
  MIN_CHART_HEIGHT,
  NODE_TYPES,
  SEMANTIC_TONES,
  STACK_DIRECTIONS,
  STACK_GAPS,
  STYLE_ALIGNS,
  STYLE_BORDER_WIDTHS,
  STYLE_JUSTIFIES,
  STYLE_PADDINGS,
  STYLE_RADII,
  SUPPORTED_BLOCK_TYPE,
  SUPPORTED_BLOCK_VERSION,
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
  UI_BLOCK_MAX_NODES,
  UI_BLOCK_MAX_RADAR_AXES,
  UI_BLOCK_MAX_RADAR_SERIES,
  UI_BLOCK_MAX_RADIO_OPTIONS,
  UI_BLOCK_MAX_RAW_BYTES,
  UI_BLOCK_MAX_SANKEY_LINKS,
  UI_BLOCK_MAX_SANKEY_NODES,
  UI_BLOCK_MAX_STATE_KEYS,
  UI_BLOCK_MAX_TABLE_COLS,
  UI_BLOCK_MAX_TABLE_ROWS,
  UI_BLOCK_MAX_TASK_LIST_ITEMS,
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
  type CompiledUiComputedEntry,
  type CompiledUiTemplate,
  type UiBlockCompileResult,
  type UiBlockCondition,
  type UiBlockNode,
  type UiBorderWidth,
  type UiButtonAction,
  type UiButtonStateUpdateValue,
  type UiButtonVariant,
  type UiCalloutTone,
  type UiCanvasPoint,
  type UiCanvasPrimitive,
  type UiCanvasPrimitiveKind,
  type UiChartKind,
  type UiChartSeries,
  type UiChartStateFilter,
  type UiChoiceOption,
  type UiColorSpec,
  type UiCompiledExprRef,
  type UiGridColumns,
  type UiMetricTone,
  type UiNumericSpec,
  type UiRadioOption,
  type UiSankeyLink,
  type UiSankeyNode,
  type UiSemanticTone,
  type UiStackDirection,
  type UiStackGap,
  type UiStatePrimitive,
  type UiStateRecord,
  type UiStyleAlign,
  type UiStyleJustify,
  type UiStyleOverride,
  type UiStylePadding,
  type UiStyleRadius,
  type UiTabItem,
  type UiTableCell,
  type UiTabularChartKind,
  type UiTaskItemStatus,
  type UiTaskListItem,
  type UiTextVariant,
  type UiTreemapItem,
} from "./types.ts";

const MAX_RAW_FALLBACK_SNIPPET = 4096;

class CompileError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

function fail(reason: string): never {
  throw new CompileError(reason);
}

function readString(value: unknown, reason: string, maxLen: number, allowEmpty = false): string {
  if (typeof value !== "string" || !isWellFormedUnicode(value) || value.length > maxLen) fail(reason);
  if (!allowEmpty && value.trim() === "") fail(reason);
  return value;
}

function readOptionalString(value: unknown, reason: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined;
  return readString(value, reason, maxLen, true);
}

function readFiniteNumber(value: unknown, reason: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(reason);
  return value;
}

function readStatePrimitive(value: unknown, reason: string): UiStatePrimitive {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(reason);
    return normalizeZero(value);
  }
  if (typeof value === "string") {
    if (!isWellFormedUnicode(value) || value.length > MAX_STATE_STRING_LENGTH) fail(reason);
    return value;
  }
  fail(reason);
}

function compileColorSpec(raw: unknown, allowGradient: boolean, reason: string): UiColorSpec {
  if (typeof raw === "string") {
    if (!isWellFormedUnicode(raw) || raw.length > MAX_COLOR_SPEC_TEMPLATE_LEN) fail(reason);
    if (hasTemplatePlaceholder(raw)) {
      if (raw.trim() === "") fail(reason);
      return raw;
    }
    const normalized = allowGradient ? normalizeUiBackgroundValue(raw) : normalizeUiColorValue(raw);
    if (normalized === null) fail(reason);
    return normalized;
  }
  if (isPlainObject(raw) && !hasForbiddenOwnKey(raw) && Object.hasOwn(raw, "expr")) {
    if (Object.keys(raw).length !== 1) fail(reason);
    const expr = readString(own(raw, "expr"), reason, UI_EXPR_MAX_SOURCE_LENGTH);
    const compiled = compileUiExpression(expr);
    if (!compiled.ok) fail(reason);
    return { expr, ast: compiled.ast };
  }
  fail(reason);
}

function compileNumericSpec(
  raw: unknown,
  reason: string,
  options: { readonly nonNegative?: boolean; readonly safeChartNumber?: boolean; readonly maxAbs?: number } = {},
): UiNumericSpec {
  if (typeof raw === "number") {
    const num = normalizeZero(readFiniteNumber(raw, reason));
    const maxAbs = options.maxAbs ?? UI_BLOCK_CHART_MAX_ABS;
    if (options.safeChartNumber) {
      if (!isSafeChartNumber(num)) fail(reason);
    } else if (Math.abs(num) > maxAbs) {
      fail(reason);
    }
    if (options.nonNegative && num < 0) fail(reason);
    return num;
  }
  if (typeof raw === "string") {
    if (!isWellFormedUnicode(raw) || raw.length > MAX_TEMPLATE_EXPR_RAW_LEN) fail(reason);
    let source = raw.trim();
    if (source.startsWith("{{") && source.endsWith("}}")) {
      source = source.slice(2, -2).trim();
    }
    if (source === "" || source.length > UI_EXPR_MAX_SOURCE_LENGTH) fail(reason);
    const compiled = compileUiExpression(source);
    if (!compiled.ok) fail(reason);
    return { expr: source, ast: compiled.ast };
  }
  if (isPlainObject(raw) && !hasForbiddenOwnKey(raw) && Object.hasOwn(raw, "expr")) {
    if (Object.keys(raw).length !== 1) fail(reason);
    const expr = readString(own(raw, "expr"), reason, UI_EXPR_MAX_SOURCE_LENGTH);
    const compiled = compileUiExpression(expr);
    if (!compiled.ok) fail(reason);
    return { expr, ast: compiled.ast };
  }
  fail(reason);
}

const UI_STYLE_MAX_NUMERIC_RADIUS = 9999;
const UI_STYLE_MAX_NUMERIC_PADDING = 128;

function normalizeStyleRadius(raw: unknown): UiStyleRadius {
  if (typeof raw === "string") {
    if (STYLE_RADII.has(raw as UiStyleRadius)) return raw as UiStyleRadius;
    fail("invalid_style_radius");
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= UI_STYLE_MAX_NUMERIC_RADIUS) {
    if (raw === 0) return "none";
    if (raw <= 4) return "sm";
    if (raw <= 8) return "md";
    if (raw <= 12) return "lg";
    if (raw <= 20) return "xl";
    return "full";
  }
  fail("invalid_style_radius");
}

function normalizeStylePadding(raw: unknown): UiStylePadding {
  if (typeof raw === "string") {
    if (STYLE_PADDINGS.has(raw as UiStylePadding)) return raw as UiStylePadding;
    fail("invalid_style_padding");
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= UI_STYLE_MAX_NUMERIC_PADDING) {
    if (raw === 0) return "none";
    if (raw <= 6) return "sm";
    if (raw <= 12) return "md";
    return "lg";
  }
  fail("invalid_style_padding");
}

function compileStyleOverride(raw: unknown): UiStyleOverride | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw) || hasForbiddenOwnKey(raw)) fail("invalid_style");

  const out: {
    background?: UiColorSpec;
    color?: UiColorSpec;
    borderColor?: UiColorSpec;
    borderWidth?: UiBorderWidth;
    radius?: UiStyleRadius;
    padding?: UiStylePadding;
    opacity?: number;
    width?: number;
    height?: number;
    minHeight?: number;
    align?: UiStyleAlign;
    justify?: UiStyleJustify;
  } = {};
  let hasAny = false;

  const rawBg = own(raw, "background");
  if (rawBg !== undefined) {
    out.background = compileColorSpec(rawBg, true, "invalid_style_background");
    hasAny = true;
  }
  const rawColor = own(raw, "color");
  if (rawColor !== undefined) {
    out.color = compileColorSpec(rawColor, false, "invalid_style_color");
    hasAny = true;
  }
  const rawBorderColor = own(raw, "borderColor");
  if (rawBorderColor !== undefined) {
    out.borderColor = compileColorSpec(rawBorderColor, false, "invalid_style_border_color");
    hasAny = true;
  }
  const rawBorderWidth = own(raw, "borderWidth");
  if (rawBorderWidth !== undefined) {
    if (typeof rawBorderWidth !== "number" || !STYLE_BORDER_WIDTHS.has(rawBorderWidth as UiBorderWidth)) {
      fail("invalid_style_border_width");
    }
    out.borderWidth = rawBorderWidth as UiBorderWidth;
    hasAny = true;
  }
  const rawRadius = own(raw, "radius");
  if (rawRadius !== undefined) {
    out.radius = normalizeStyleRadius(rawRadius);
    hasAny = true;
  }
  const rawPadding = own(raw, "padding");
  if (rawPadding !== undefined) {
    out.padding = normalizeStylePadding(rawPadding);
    hasAny = true;
  }
  const rawOpacity = own(raw, "opacity");
  if (rawOpacity !== undefined) {
    const op = normalizeZero(readFiniteNumber(rawOpacity, "invalid_style_opacity"));
    if (op < 0 || op > 1) fail("invalid_style_opacity");
    out.opacity = op;
    hasAny = true;
  }
  const rawWidth = own(raw, "width");
  if (rawWidth !== undefined) {
    const w = readFiniteNumber(rawWidth, "invalid_style_dimension");
    if (w < 1 || w > UI_STYLE_MAX_WIDTH) fail("invalid_style_dimension");
    out.width = w;
    hasAny = true;
  }
  const rawHeight = own(raw, "height");
  if (rawHeight !== undefined) {
    const h = readFiniteNumber(rawHeight, "invalid_style_dimension");
    if (h < 1 || h > UI_STYLE_MAX_HEIGHT) fail("invalid_style_dimension");
    out.height = h;
    hasAny = true;
  }
  const rawMinHeight = own(raw, "minHeight");
  if (rawMinHeight !== undefined) {
    const mh = readFiniteNumber(rawMinHeight, "invalid_style_dimension");
    if (mh < 1 || mh > UI_STYLE_MAX_MIN_HEIGHT) fail("invalid_style_dimension");
    out.minHeight = mh;
    hasAny = true;
  }
  const rawAlign = own(raw, "align");
  if (rawAlign !== undefined) {
    if (typeof rawAlign !== "string" || !STYLE_ALIGNS.has(rawAlign as UiStyleAlign)) {
      fail("invalid_style_align");
    }
    out.align = rawAlign as UiStyleAlign;
    hasAny = true;
  }
  const rawJustify = own(raw, "justify");
  if (rawJustify !== undefined) {
    if (typeof rawJustify !== "string" || !STYLE_JUSTIFIES.has(rawJustify as UiStyleJustify)) {
      fail("invalid_style_justify");
    }
    out.justify = rawJustify as UiStyleJustify;
    hasAny = true;
  }

  return hasAny ? out : undefined;
}

function compileCondition(raw: unknown): UiBlockCondition | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw) || hasForbiddenOwnKey(raw)) fail("invalid_condition");
  if (Object.hasOwn(raw, "expr")) {
    if (Object.hasOwn(raw, "stateKey") || Object.hasOwn(raw, "equals")) fail("invalid_condition");
    const expr = readString(own(raw, "expr"), "invalid_condition_expression", UI_EXPR_MAX_SOURCE_LENGTH);
    const compiled = compileUiExpression(expr);
    if (!compiled.ok) fail("invalid_condition_expression");
    return { expr, ast: compiled.ast };
  }
  const stateKey = own(raw, "stateKey");
  if (!isSafeUiKey(stateKey)) fail("invalid_condition_state_key");
  const equals = readStatePrimitive(own(raw, "equals"), "invalid_condition_value");
  return { stateKey, equals };
}

function compileComputedSection(
  rawComputed: unknown,
  state: Readonly<UiStateRecord>,
): {
  readonly computed: Readonly<Record<string, CompiledUiComputedEntry>>;
  readonly computedOrder: readonly string[];
} | null {
  if (rawComputed === undefined) return null;
  if (!isPlainObject(rawComputed) || hasForbiddenOwnKey(rawComputed)) fail("invalid_computed");
  const keys = Object.keys(rawComputed);
  if (keys.length === 0) return null;
  if (keys.length > UI_BLOCK_MAX_COMPUTED_KEYS) fail("max_computed_keys_exceeded");

  const computed: Record<string, CompiledUiComputedEntry> = {};
  for (const key of keys) {
    if (!isSafeUiKey(key) || isReservedUiExprIdentifier(key)) fail("invalid_computed_key");
    if (Object.hasOwn(state, key)) fail("computed_key_conflicts_with_state");
    const source = readString(rawComputed[key], "invalid_computed_expression", UI_EXPR_MAX_SOURCE_LENGTH);
    const compiled = compileUiExpression(source);
    if (!compiled.ok) fail("invalid_computed_expression");
    computed[key] = { source, ast: compiled.ast, deps: compiled.deps };
  }

  // Deterministic Kahn's topological sort over unqualified scope deps only (excludes explicit `state.<key>` refs).
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const key of keys) {
    inDegree.set(key, 0);
    dependents.set(key, []);
  }
  for (const key of keys) {
    const entry = computed[key]!;
    const seenInternal = new Set<string>();
    for (const dep of collectUiExpressionComputedDeps(entry.ast)) {
      if (!Object.hasOwn(computed, dep)) continue;
      if (dep === key) fail("cyclic_computed_dependency");
      if (seenInternal.has(dep)) continue;
      seenInternal.add(dep);
      inDegree.set(key, (inDegree.get(key) ?? 0) + 1);
      dependents.get(dep)!.push(key);
    }
  }

  const queue: string[] = [];
  for (const key of keys) {
    if (inDegree.get(key) === 0) queue.push(key);
  }
  const computedOrder: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++]!;
    computedOrder.push(current);
    for (const next of dependents.get(current) ?? []) {
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) queue.push(next);
    }
  }
  if (computedOrder.length !== keys.length) fail("cyclic_computed_dependency");

  return { computed, computedOrder };
}

interface CompileContext {
  nodeCount: number;
  maxDepth: number;
  totalTableCells: number;
  totalChartPoints: number;
  totalFlowcharts: number;
  totalFlowchartNodes: number;
  totalFlowchartEdges: number;
  totalCanvases: number;
  totalCanvasPrimitives: number;
  state: UiStateRecord;
  stateKeyCount: number;
  selectorOptions: Map<string, Set<string>>;
  seenSubmitActionIds: Set<string>;
}

function registerSelectorOptions(ctx: CompileContext, stateKey: string, optionIds: ReadonlySet<string>): void {
  const existing = ctx.selectorOptions.get(stateKey);
  if (!existing) {
    ctx.selectorOptions.set(stateKey, new Set(optionIds));
    return;
  }
  if (existing.size !== optionIds.size) fail("conflicting_selector_options");
  for (const id of existing) {
    if (!optionIds.has(id)) fail("conflicting_selector_options");
  }
}

function bindStateKey(
  ctx: CompileContext,
  stateKey: string,
  defaultValue: UiStatePrimitive,
  validValues?: Set<string>,
) {
  if (Object.hasOwn(ctx.state, stateKey)) {
    const existing = ctx.state[stateKey];
    if (typeof existing !== typeof defaultValue) fail("invalid_state_value");
    if (validValues && typeof existing === "string" && !validValues.has(existing)) {
      fail("invalid_state_value");
    }
    return;
  }
  if (ctx.stateKeyCount >= UI_BLOCK_MAX_STATE_KEYS) fail("max_state_keys_exceeded");
  ctx.state[stateKey] = defaultValue;
  ctx.stateKeyCount += 1;
}

function compileChildren(raw: unknown, depth: number, ctx: CompileContext): UiBlockNode[] {
  if (!Array.isArray(raw)) fail("invalid_children");
  if (raw.length > UI_BLOCK_MAX_NODES) fail("max_nodes_exceeded");
  const out: UiBlockNode[] = [];
  for (const child of raw) {
    out.push(compileNode(child, depth + 1, ctx));
  }
  return out;
}

function validateLinearChartRowsDomain(
  kind: "bar" | "line" | "area" | "radar",
  series: readonly UiChartSeries[],
  rows: readonly Readonly<Record<string, string | number>>[],
  requireMinRadarPerSeries = false,
): void {
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let count = 0;
  const seriesCounts = requireMinRadarPerSeries && kind === "radar" ? new Map<string, number>() : null;
  if (seriesCounts) {
    for (const s of series) seriesCounts.set(s.key, 0);
  }
  for (const row of rows) {
    for (const s of series) {
      if (!Object.hasOwn(row, s.key)) continue;
      const val = row[s.key];
      if (typeof val !== "number" || !isSafeChartNumber(val)) fail("unsafe_chart_number");
      if (kind === "radar" && val < 0) fail("invalid_radar_value");
      if (val < minY) minY = val;
      if (val > maxY) maxY = val;
      count += 1;
      if (seriesCounts) seriesCounts.set(s.key, (seriesCounts.get(s.key) ?? 0) + 1);
    }
  }
  if (seriesCounts) {
    for (const s of series) {
      if ((seriesCounts.get(s.key) ?? 0) < UI_BLOCK_MIN_RADAR_AXES) fail("invalid_radar_data");
    }
  }
  if (count === 0) return;
  const domainMin = kind === "bar" || kind === "radar" ? Math.min(0, minY) : minY;
  const domainMax = kind === "bar" || kind === "radar" ? Math.max(0, maxY) : maxY;
  if (!isSafeLinearDomain(domainMin, domainMax)) fail("unsafe_chart_domain");
}

function compileCanvasNum(raw: unknown, nonNegative = false): UiNumericSpec {
  return compileNumericSpec(raw, "invalid_canvas_number", { nonNegative, maxAbs: UI_CANVAS_MAX_COORD });
}

function compileCanvasPoints(raw: unknown, minPoints: number): UiCanvasPoint[] {
  if (!Array.isArray(raw) || raw.length < minPoints || raw.length > UI_CANVAS_MAX_POLY_POINTS) {
    fail("invalid_canvas_points");
  }
  const points: UiCanvasPoint[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_canvas_points");
    points.push({
      x: compileCanvasNum(own(entry, "x")),
      y: compileCanvasNum(own(entry, "y")),
    });
  }
  return points;
}

function compileCanvasPaint(raw: Record<string, unknown>): {
  readonly fill?: UiColorSpec;
  readonly stroke?: UiColorSpec;
  readonly strokeWidth?: number;
  readonly dash?: readonly number[];
} {
  const rawFill = own(raw, "fill");
  const fill = rawFill !== undefined ? compileColorSpec(rawFill, false, "invalid_canvas_color") : undefined;
  const rawStroke = own(raw, "stroke");
  const stroke = rawStroke !== undefined ? compileColorSpec(rawStroke, false, "invalid_canvas_color") : undefined;
  const rawStrokeWidth = own(raw, "strokeWidth");
  let strokeWidth: number | undefined;
  if (rawStrokeWidth !== undefined) {
    if (!isValidCanvasStrokeWidth(rawStrokeWidth)) fail("invalid_canvas_stroke_width");
    strokeWidth = normalizeZero(rawStrokeWidth);
  }
  const rawDash = own(raw, "dash");
  let dash: number[] | undefined;
  if (rawDash !== undefined) {
    if (!isValidCanvasDash(rawDash)) fail("invalid_canvas_dash");
    dash = rawDash.map(normalizeZero);
  }
  return {
    ...(fill !== undefined ? { fill } : {}),
    ...(stroke !== undefined ? { stroke } : {}),
    ...(strokeWidth !== undefined ? { strokeWidth } : {}),
    ...(dash !== undefined ? { dash } : {}),
  };
}

function compileCanvasPrimitive(raw: unknown): UiCanvasPrimitive {
  if (!isPlainObject(raw) || hasForbiddenOwnKey(raw)) fail("invalid_canvas_primitive");
  const rawKind = own(raw, "kind");
  if (typeof rawKind !== "string" || !CANVAS_PRIMITIVE_KINDS.has(rawKind as UiCanvasPrimitiveKind)) {
    fail("invalid_canvas_primitive_kind");
  }
  const kind = rawKind as UiCanvasPrimitiveKind;

  const rawOpacity = own(raw, "opacity");
  let opacity: number | undefined;
  if (rawOpacity !== undefined) {
    if (!isValidCanvasOpacity(rawOpacity)) fail("invalid_canvas_opacity");
    opacity = normalizeZero(rawOpacity);
  }
  const visibleWhen = compileCondition(own(raw, "visibleWhen"));
  const base = {
    ...(opacity !== undefined ? { opacity } : {}),
    ...(visibleWhen ? { visibleWhen } : {}),
  };

  switch (kind) {
    case "rect": {
      const x = compileCanvasNum(own(raw, "x"));
      const y = compileCanvasNum(own(raw, "y"));
      const width = compileCanvasNum(own(raw, "width"), true);
      const height = compileCanvasNum(own(raw, "height"), true);
      const rawRadius = own(raw, "radius");
      const radius = rawRadius !== undefined ? compileCanvasNum(rawRadius, true) : undefined;
      const paint = compileCanvasPaint(raw);
      if (paint.fill === undefined && paint.stroke === undefined) fail("missing_canvas_paint");
      return {
        kind: "rect",
        x,
        y,
        width,
        height,
        ...(radius !== undefined ? { radius } : {}),
        ...paint,
        ...base,
      };
    }

    case "circle": {
      const cx = compileCanvasNum(own(raw, "cx"));
      const cy = compileCanvasNum(own(raw, "cy"));
      const r = compileCanvasNum(own(raw, "r"), true);
      const paint = compileCanvasPaint(raw);
      if (paint.fill === undefined && paint.stroke === undefined) fail("missing_canvas_paint");
      return {
        kind: "circle",
        cx,
        cy,
        r,
        ...paint,
        ...base,
      };
    }

    case "ellipse": {
      const cx = compileCanvasNum(own(raw, "cx"));
      const cy = compileCanvasNum(own(raw, "cy"));
      const rx = compileCanvasNum(own(raw, "rx"), true);
      const ry = compileCanvasNum(own(raw, "ry"), true);
      const rawRot = own(raw, "rotation");
      const rotation = rawRot !== undefined ? compileCanvasNum(rawRot) : undefined;
      const paint = compileCanvasPaint(raw);
      if (paint.fill === undefined && paint.stroke === undefined) fail("missing_canvas_paint");
      return {
        kind: "ellipse",
        cx,
        cy,
        rx,
        ry,
        ...(rotation !== undefined ? { rotation } : {}),
        ...paint,
        ...base,
      };
    }

    case "line": {
      const x1 = compileCanvasNum(own(raw, "x1"));
      const y1 = compileCanvasNum(own(raw, "y1"));
      const x2 = compileCanvasNum(own(raw, "x2"));
      const y2 = compileCanvasNum(own(raw, "y2"));
      const rawStroke = own(raw, "stroke");
      if (rawStroke === undefined) fail("missing_canvas_line_stroke");
      const stroke = compileColorSpec(rawStroke, false, "invalid_canvas_color");
      const rawStrokeWidth = own(raw, "strokeWidth");
      let strokeWidth: number | undefined;
      if (rawStrokeWidth !== undefined) {
        if (!isValidCanvasStrokeWidth(rawStrokeWidth)) fail("invalid_canvas_stroke_width");
        strokeWidth = normalizeZero(rawStrokeWidth);
      }
      const rawDash = own(raw, "dash");
      let dash: number[] | undefined;
      if (rawDash !== undefined) {
        if (!isValidCanvasDash(rawDash)) fail("invalid_canvas_dash");
        dash = rawDash.map(normalizeZero);
      }
      const rawArrowStart = own(raw, "arrowStart");
      if (rawArrowStart !== undefined && typeof rawArrowStart !== "boolean") fail("invalid_canvas_arrow");
      const rawArrowEnd = own(raw, "arrowEnd");
      if (rawArrowEnd !== undefined && typeof rawArrowEnd !== "boolean") fail("invalid_canvas_arrow");
      const rawArrow = own(raw, "arrow");
      if (rawArrow !== undefined && typeof rawArrow !== "boolean") fail("invalid_canvas_arrow");
      const arrowEnd = rawArrowEnd !== undefined ? rawArrowEnd : rawArrow;
      return {
        kind: "line",
        x1,
        y1,
        x2,
        y2,
        stroke,
        ...(strokeWidth !== undefined ? { strokeWidth } : {}),
        ...(dash !== undefined ? { dash } : {}),
        ...(rawArrowStart !== undefined ? { arrowStart: rawArrowStart } : {}),
        ...(arrowEnd !== undefined ? { arrowEnd } : {}),
        ...base,
      };
    }

    case "polyline": {
      const points = compileCanvasPoints(own(raw, "points"), 2);
      const paint = compileCanvasPaint(raw);
      if (paint.fill === undefined && paint.stroke === undefined) fail("missing_canvas_paint");
      const rawArrowEnd = own(raw, "arrowEnd");
      if (rawArrowEnd !== undefined && typeof rawArrowEnd !== "boolean") fail("invalid_canvas_arrow");
      return {
        kind: "polyline",
        points,
        ...paint,
        ...(rawArrowEnd !== undefined ? { arrowEnd: rawArrowEnd } : {}),
        ...base,
      };
    }

    case "polygon": {
      const points = compileCanvasPoints(own(raw, "points"), 3);
      const paint = compileCanvasPaint(raw);
      if (paint.fill === undefined && paint.stroke === undefined) fail("missing_canvas_paint");
      return {
        kind: "polygon",
        points,
        ...paint,
        ...base,
      };
    }

    case "path": {
      const rawD = own(raw, "d");
      if (typeof rawD !== "string" || !validateSvgPathData(rawD).ok) fail("invalid_canvas_path");
      const rawFillRule = own(raw, "fillRule");
      if (rawFillRule !== undefined && !isValidCanvasFillRule(rawFillRule)) fail("invalid_canvas_fill_rule");
      const paint = compileCanvasPaint(raw);
      if (paint.fill === undefined && paint.stroke === undefined) fail("missing_canvas_paint");
      return {
        kind: "path",
        d: rawD,
        ...(rawFillRule !== undefined ? { fillRule: rawFillRule } : {}),
        ...paint,
        ...base,
      };
    }

    case "arc": {
      const cx = compileCanvasNum(own(raw, "cx"));
      const cy = compileCanvasNum(own(raw, "cy"));
      const r = compileCanvasNum(own(raw, "r"), true);
      const startAngle = compileCanvasNum(own(raw, "startAngle"));
      const endAngle = compileCanvasNum(own(raw, "endAngle"));
      const rawCcw = own(raw, "counterclockwise");
      if (rawCcw !== undefined && typeof rawCcw !== "boolean") fail("invalid_canvas_arc");
      const paint = compileCanvasPaint(raw);
      if (paint.fill === undefined && paint.stroke === undefined) fail("missing_canvas_paint");
      return {
        kind: "arc",
        cx,
        cy,
        r,
        startAngle,
        endAngle,
        ...(rawCcw !== undefined ? { counterclockwise: rawCcw } : {}),
        ...paint,
        ...base,
      };
    }

    case "text": {
      const x = compileCanvasNum(own(raw, "x"));
      const y = compileCanvasNum(own(raw, "y"));
      const content = readString(own(raw, "content"), "invalid_canvas_text", MAX_TEXT_LENGTH, false);
      const rawSize = own(raw, "size");
      if (rawSize !== undefined && !isValidCanvasTextSize(rawSize)) fail("invalid_canvas_text_size");
      const rawWeight = own(raw, "weight");
      if (rawWeight !== undefined && !isValidCanvasTextWeight(rawWeight)) fail("invalid_canvas_text_weight");
      const rawAlign = own(raw, "align");
      if (rawAlign !== undefined && !isValidCanvasTextAlign(rawAlign)) fail("invalid_canvas_text_align");
      const rawBaseline = own(raw, "baseline");
      if (rawBaseline !== undefined && !isValidCanvasTextBaseline(rawBaseline)) fail("invalid_canvas_text_baseline");
      const rawColor = own(raw, "color");
      const color = rawColor !== undefined ? compileColorSpec(rawColor, false, "invalid_canvas_color") : undefined;
      const rawMaxWidth = own(raw, "maxWidth");
      if (rawMaxWidth !== undefined && !isValidCanvasTextMaxWidth(rawMaxWidth)) fail("invalid_canvas_text_max_width");
      return {
        kind: "text",
        x,
        y,
        content,
        ...(rawSize !== undefined ? { size: normalizeZero(rawSize) } : {}),
        ...(rawWeight !== undefined ? { weight: rawWeight } : {}),
        ...(rawAlign !== undefined ? { align: rawAlign } : {}),
        ...(rawBaseline !== undefined ? { baseline: rawBaseline } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(rawMaxWidth !== undefined ? { maxWidth: normalizeZero(rawMaxWidth) } : {}),
        ...base,
      };
    }
  }
}

function compileNode(raw: unknown, depth: number, ctx: CompileContext): UiBlockNode {
  if (depth > UI_BLOCK_MAX_DEPTH) fail("max_depth_exceeded");
  ctx.nodeCount += 1;
  if (ctx.nodeCount > UI_BLOCK_MAX_NODES) fail("max_nodes_exceeded");
  if (depth > ctx.maxDepth) ctx.maxDepth = depth;

  if (!isPlainObject(raw)) fail("invalid_node");
  if (hasForbiddenOwnKey(raw)) fail("forbidden_key");

  const type = own(raw, "type");
  if (typeof type !== "string" || !NODE_TYPES.has(type)) fail("unsupported_node_type");

  const visibleWhen = compileCondition(own(raw, "visibleWhen"));

  switch (type) {
    case "stack": {
      const rawDir = own(raw, "direction");
      const direction: UiStackDirection = rawDir === undefined ? "vertical" : (rawDir as UiStackDirection);
      if (typeof direction !== "string" || !STACK_DIRECTIONS.has(direction)) fail("invalid_stack_direction");
      const rawGap = own(raw, "gap");
      const gap: UiStackGap = rawGap === undefined ? "md" : (rawGap as UiStackGap);
      if (typeof gap !== "string" || !STACK_GAPS.has(gap)) fail("invalid_stack_gap");
      const style = compileStyleOverride(own(raw, "style"));
      const children = compileChildren(own(raw, "children"), depth, ctx);
      return {
        type: "stack",
        direction,
        gap,
        ...(style ? { style } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
        children,
      };
    }

    case "grid": {
      const rawCols = own(raw, "columns");
      const columns: UiGridColumns = rawCols === undefined ? 2 : (rawCols as UiGridColumns);
      if (typeof columns !== "number" || !GRID_COLUMNS.has(columns)) fail("invalid_grid_columns");
      const rawGap = own(raw, "gap");
      const gap: UiStackGap = rawGap === undefined ? "md" : (rawGap as UiStackGap);
      if (typeof gap !== "string" || !STACK_GAPS.has(gap)) fail("invalid_grid_gap");
      const style = compileStyleOverride(own(raw, "style"));
      const children = compileChildren(own(raw, "children"), depth, ctx);
      return {
        type: "grid",
        columns,
        gap,
        ...(style ? { style } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
        children,
      };
    }

    case "box": {
      const style = compileStyleOverride(own(raw, "style"));
      const rawChildren = own(raw, "children");
      const children = rawChildren === undefined ? [] : compileChildren(rawChildren, depth, ctx);
      return {
        type: "box",
        ...(style ? { style } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
        children,
      };
    }

    case "card": {
      const title = readOptionalString(own(raw, "title"), "invalid_card_title", MAX_SHORT_TEXT_LENGTH);
      const subtitle = readOptionalString(own(raw, "subtitle"), "invalid_card_subtitle", MAX_SHORT_TEXT_LENGTH);
      const style = compileStyleOverride(own(raw, "style"));
      const children = compileChildren(own(raw, "children"), depth, ctx);
      return {
        type: "card",
        ...(title !== undefined ? { title } : {}),
        ...(subtitle !== undefined ? { subtitle } : {}),
        ...(style ? { style } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
        children,
      };
    }

    case "divider": {
      const label = readOptionalString(own(raw, "label"), "invalid_divider_label", MAX_SHORT_TEXT_LENGTH);
      return {
        type: "divider",
        ...(label !== undefined ? { label } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "metric": {
      const label = readString(own(raw, "label"), "invalid_metric_label", MAX_SHORT_TEXT_LENGTH);
      const rawValue = own(raw, "value");
      const normalizedValue =
        typeof rawValue === "number" && Number.isFinite(rawValue) ? String(rawValue === 0 ? 0 : rawValue) : rawValue;
      const value = readString(normalizedValue, "invalid_metric_value", MAX_SHORT_TEXT_LENGTH, true);
      const delta = readOptionalString(own(raw, "delta"), "invalid_metric_delta", MAX_SHORT_TEXT_LENGTH);
      const rawTone = own(raw, "tone");
      const tone: UiMetricTone = rawTone === undefined ? "neutral" : (rawTone as UiMetricTone);
      if (typeof tone !== "string" || !METRIC_TONES.has(tone)) fail("invalid_metric_tone");
      const style = compileStyleOverride(own(raw, "style"));
      return {
        type: "metric",
        label,
        value,
        ...(delta !== undefined ? { delta } : {}),
        tone,
        ...(style ? { style } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "callout": {
      const rawTone = own(raw, "tone");
      const tone: UiCalloutTone = rawTone === undefined ? "info" : (rawTone as UiCalloutTone);
      if (typeof tone !== "string" || !CALLOUT_TONES.has(tone)) fail("invalid_callout_tone");
      const title = readOptionalString(own(raw, "title"), "invalid_callout_title", MAX_SHORT_TEXT_LENGTH);
      const rawText = own(raw, "text");
      const text = readString(
        rawText !== undefined ? rawText : own(raw, "content"),
        "invalid_callout_text",
        MAX_TEXT_LENGTH,
      );
      return {
        type: "callout",
        tone,
        ...(title !== undefined ? { title } : {}),
        text,
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "text": {
      const rawContent = own(raw, "content");
      const content = readString(
        rawContent !== undefined ? rawContent : own(raw, "text"),
        "invalid_text_content",
        MAX_TEXT_LENGTH,
        true,
      );
      const rawVariant = own(raw, "variant");
      const variant: UiTextVariant = rawVariant === undefined ? "body" : (rawVariant as UiTextVariant);
      if (typeof variant !== "string" || !TEXT_VARIANTS.has(variant)) fail("invalid_text_variant");
      const style = compileStyleOverride(own(raw, "style"));
      return {
        type: "text",
        content,
        variant,
        ...(style ? { style } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "progress": {
      const label = readOptionalString(own(raw, "label"), "invalid_progress_label", MAX_SHORT_TEXT_LENGTH);
      const value = compileNumericSpec(own(raw, "value"), "invalid_progress_value");
      const rawMax = own(raw, "max");
      const max = rawMax === undefined ? 100 : normalizeZero(readFiniteNumber(rawMax, "invalid_progress_max"));
      if (!isSafeChartNumber(max) || max <= 0) fail("invalid_progress_max");
      const valueText = readOptionalString(own(raw, "valueText"), "invalid_progress_value_text", MAX_SHORT_TEXT_LENGTH);
      const rawTone = own(raw, "tone");
      const tone: UiMetricTone = rawTone === undefined ? "neutral" : (rawTone as UiMetricTone);
      if (typeof tone !== "string" || !METRIC_TONES.has(tone)) fail("invalid_progress_tone");
      const rawColor = own(raw, "color");
      const color = rawColor !== undefined ? compileColorSpec(rawColor, false, "invalid_progress_color") : undefined;
      const style = compileStyleOverride(own(raw, "style"));
      return {
        type: "progress",
        ...(label !== undefined ? { label } : {}),
        value,
        max,
        ...(valueText !== undefined ? { valueText } : {}),
        tone,
        ...(color !== undefined ? { color } : {}),
        ...(style ? { style } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "badge": {
      const rawLabel = own(raw, "label");
      const label = readString(
        rawLabel !== undefined ? rawLabel : own(raw, "text"),
        "invalid_badge_label",
        MAX_SHORT_TEXT_LENGTH,
      );
      const rawTone = own(raw, "tone");
      const tone: UiSemanticTone = rawTone === undefined ? "neutral" : (rawTone as UiSemanticTone);
      if (typeof tone !== "string" || !SEMANTIC_TONES.has(tone)) fail("invalid_badge_tone");
      const rawColor = own(raw, "color");
      const color = rawColor !== undefined ? compileColorSpec(rawColor, false, "invalid_badge_color") : undefined;
      const style = compileStyleOverride(own(raw, "style"));
      return {
        type: "badge",
        label,
        tone,
        ...(color !== undefined ? { color } : {}),
        ...(style ? { style } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "taskList": {
      const title = readOptionalString(own(raw, "title"), "invalid_task_list_title", MAX_SHORT_TEXT_LENGTH);
      const rawItems = own(raw, "items");
      if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > UI_BLOCK_MAX_TASK_LIST_ITEMS) {
        fail("invalid_task_list_items");
      }
      const seenIds = new Set<string>();
      const items: UiTaskListItem[] = [];
      for (const entry of rawItems) {
        if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_task_list_item");
        const id = readString(own(entry, "id"), "invalid_task_list_item", MAX_SHORT_TEXT_LENGTH);
        if (seenIds.has(id)) fail("duplicate_task_item_id");
        seenIds.add(id);
        const label = readString(own(entry, "label"), "invalid_task_list_item", MAX_SHORT_TEXT_LENGTH);
        const rawStatus = own(entry, "status");
        const status: UiTaskItemStatus = rawStatus === undefined ? "pending" : (rawStatus as UiTaskItemStatus);
        if (typeof status !== "string" || !TASK_ITEM_STATUSES.has(status)) fail("invalid_task_item_status");
        const detail = readOptionalString(own(entry, "detail"), "invalid_task_list_item", MAX_TEXT_LENGTH);
        const rawProgress = own(entry, "progress");
        let progress: number | undefined;
        if (rawProgress !== undefined) {
          progress = normalizeZero(readFiniteNumber(rawProgress, "invalid_task_item_progress"));
          if (progress < 0 || progress > 100) fail("invalid_task_item_progress");
        }
        items.push({
          id,
          label,
          status,
          ...(detail !== undefined ? { detail } : {}),
          ...(progress !== undefined ? { progress } : {}),
        });
      }
      return {
        type: "taskList",
        ...(title !== undefined ? { title } : {}),
        items,
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "table": {
      const rawCols = own(raw, "columns");
      if (!Array.isArray(rawCols) || rawCols.length === 0) fail("invalid_table_columns");
      if (rawCols.length > UI_BLOCK_MAX_TABLE_COLS) fail("max_table_cols_exceeded");
      const columns = rawCols.map((col) => readString(col, "invalid_table_columns", MAX_SHORT_TEXT_LENGTH, true));

      const rawRows = own(raw, "rows");
      if (!Array.isArray(rawRows)) fail("invalid_table_rows");
      if (rawRows.length > UI_BLOCK_MAX_TABLE_ROWS) fail("max_table_rows_exceeded");

      // Count rendered grid cells (`rows * columns`, including empty rows `[]`) against the whole-block budget.
      ctx.totalTableCells += rawRows.length * columns.length;
      if (ctx.totalTableCells > UI_BLOCK_MAX_TOTAL_TABLE_CELLS) fail("max_total_table_cells_exceeded");

      const rows: UiTableCell[][] = [];
      for (const rawRow of rawRows) {
        if (!Array.isArray(rawRow)) fail("invalid_table_row");
        if (rawRow.length > columns.length) fail("table_row_too_wide");
        const cells: UiTableCell[] = [];
        for (const cell of rawRow) {
          if (cell === null || typeof cell === "boolean") {
            cells.push(cell);
          } else if (typeof cell === "number") {
            cells.push(normalizeZero(readFiniteNumber(cell, "invalid_table_cell")));
          } else if (typeof cell === "string") {
            cells.push(readString(cell, "invalid_table_cell", MAX_TEXT_LENGTH, true));
          } else {
            fail("invalid_table_cell");
          }
        }
        rows.push(cells);
      }
      return {
        type: "table",
        columns,
        rows,
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "tabs": {
      const stateKey = own(raw, "stateKey");
      if (!isSafeUiKey(stateKey)) fail("invalid_state_key");
      const rawItems = own(raw, "items");
      if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_TABS_ITEMS) {
        fail("invalid_tabs_items");
      }
      const seenIds = new Set<string>();
      const items: UiTabItem[] = [];
      for (const entry of rawItems) {
        if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_tabs_item");
        const id = readString(own(entry, "id"), "invalid_tabs_item", MAX_SHORT_TEXT_LENGTH);
        if (seenIds.has(id)) fail("duplicate_tab_id");
        seenIds.add(id);
        const label = readString(own(entry, "label"), "invalid_tabs_item", MAX_SHORT_TEXT_LENGTH);
        const children = compileChildren(own(entry, "children"), depth, ctx);
        items.push({ id, label, children });
      }
      registerSelectorOptions(ctx, stateKey, seenIds);
      bindStateKey(ctx, stateKey, items[0]!.id, seenIds);
      return {
        type: "tabs",
        stateKey,
        items,
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "toggle": {
      const stateKey = own(raw, "stateKey");
      if (!isSafeUiKey(stateKey)) fail("invalid_state_key");
      const label = readString(own(raw, "label"), "invalid_toggle_label", MAX_SHORT_TEXT_LENGTH);
      const description = readOptionalString(own(raw, "description"), "invalid_toggle_description", MAX_TEXT_LENGTH);
      bindStateKey(ctx, stateKey, false);
      return {
        type: "toggle",
        stateKey,
        label,
        ...(description !== undefined ? { description } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "slider": {
      const stateKey = own(raw, "stateKey");
      if (!isSafeUiKey(stateKey)) fail("invalid_state_key");
      const label = readString(own(raw, "label"), "invalid_slider_label", MAX_SHORT_TEXT_LENGTH);
      const min = normalizeZero(readFiniteNumber(own(raw, "min"), "invalid_slider_bounds"));
      const max = normalizeZero(readFiniteNumber(own(raw, "max"), "invalid_slider_bounds"));
      if (Math.abs(min) > UI_BLOCK_SLIDER_MAX_ABS || Math.abs(max) > UI_BLOCK_SLIDER_MAX_ABS) {
        fail("invalid_slider_bounds");
      }
      const span = max - min;
      if (!Number.isFinite(span) || !(span > 0) || span < UI_BLOCK_CHART_MIN_NONZERO_ABS) {
        fail("invalid_slider_bounds");
      }
      const rawStep = own(raw, "step");
      let step: number | undefined;
      if (rawStep !== undefined) {
        step = readFiniteNumber(rawStep, "invalid_slider_step");
        const stepCount = span / step;
        if (!(step > 0) || step > span || !Number.isFinite(stepCount) || stepCount > UI_BLOCK_SLIDER_MAX_STEPS) {
          fail("invalid_slider_step");
        }
      }
      const unit = readOptionalString(own(raw, "unit"), "invalid_slider_unit", 32);
      bindStateKey(ctx, stateKey, min);
      const current = ctx.state[stateKey] as number;
      ctx.state[stateKey] = snapSliderValue(current, min, max, step);
      return {
        type: "slider",
        stateKey,
        label,
        min,
        max,
        ...(step !== undefined ? { step } : {}),
        ...(unit !== undefined ? { unit } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "choice": {
      const stateKey = own(raw, "stateKey");
      if (!isSafeUiKey(stateKey)) fail("invalid_state_key");
      const label = readOptionalString(own(raw, "label"), "invalid_choice_label", MAX_SHORT_TEXT_LENGTH);
      const rawOptions = own(raw, "options");
      if (!Array.isArray(rawOptions) || rawOptions.length === 0 || rawOptions.length > MAX_CHOICE_OPTIONS) {
        fail("invalid_choice_options");
      }
      const seenIds = new Set<string>();
      const options: UiChoiceOption[] = [];
      for (const entry of rawOptions) {
        if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_choice_option");
        const id = readString(own(entry, "id"), "invalid_choice_option", MAX_SHORT_TEXT_LENGTH);
        if (seenIds.has(id)) fail("duplicate_choice_id");
        seenIds.add(id);
        const optLabel = readString(own(entry, "label"), "invalid_choice_option", MAX_SHORT_TEXT_LENGTH);
        options.push({ id, label: optLabel });
      }
      registerSelectorOptions(ctx, stateKey, seenIds);
      bindStateKey(ctx, stateKey, options[0]!.id, seenIds);
      return {
        type: "choice",
        stateKey,
        ...(label !== undefined ? { label } : {}),
        options,
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "radioGroup": {
      const stateKey = own(raw, "stateKey");
      if (!isSafeUiKey(stateKey)) fail("invalid_state_key");
      const label = readOptionalString(own(raw, "label"), "invalid_radio_label", MAX_SHORT_TEXT_LENGTH);
      const rawDir = own(raw, "direction");
      const direction: UiStackDirection = rawDir === undefined ? "vertical" : (rawDir as UiStackDirection);
      if (typeof direction !== "string" || !STACK_DIRECTIONS.has(direction)) fail("invalid_radio_direction");
      const rawOptions = own(raw, "options");
      if (!Array.isArray(rawOptions) || rawOptions.length === 0 || rawOptions.length > UI_BLOCK_MAX_RADIO_OPTIONS) {
        fail("invalid_radio_options");
      }
      const seenIds = new Set<string>();
      const options: UiRadioOption[] = [];
      for (const entry of rawOptions) {
        if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_radio_option");
        const id = readString(own(entry, "id"), "invalid_radio_option", MAX_SHORT_TEXT_LENGTH);
        if (seenIds.has(id)) fail("duplicate_radio_id");
        seenIds.add(id);
        const optLabel = readString(own(entry, "label"), "invalid_radio_option", MAX_SHORT_TEXT_LENGTH);
        const description = readOptionalString(own(entry, "description"), "invalid_radio_option", MAX_TEXT_LENGTH);
        options.push({ id, label: optLabel, ...(description !== undefined ? { description } : {}) });
      }
      registerSelectorOptions(ctx, stateKey, seenIds);
      bindStateKey(ctx, stateKey, options[0]!.id, seenIds);
      return {
        type: "radioGroup",
        stateKey,
        ...(label !== undefined ? { label } : {}),
        direction,
        options,
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "button": {
      const label = readString(own(raw, "label"), "invalid_button_label", MAX_SHORT_TEXT_LENGTH);
      const rawVariant = own(raw, "variant");
      const variant: UiButtonVariant = rawVariant === undefined ? "secondary" : (rawVariant as UiButtonVariant);
      if (typeof variant !== "string" || !BUTTON_VARIANTS.has(variant)) fail("invalid_button_variant");
      const disabledWhen = compileCondition(own(raw, "disabledWhen"));
      const rawAction = own(raw, "action");
      if (!isPlainObject(rawAction) || hasForbiddenOwnKey(rawAction)) fail("invalid_button_action");
      const kind = own(rawAction, "kind");
      let action: UiButtonAction;
      if (kind === "set_state") {
        const rawUpdates = own(rawAction, "updates");
        if (!isPlainObject(rawUpdates) || hasForbiddenOwnKey(rawUpdates)) fail("invalid_button_updates");
        const keys = Object.keys(rawUpdates);
        if (keys.length === 0 || keys.length > UI_BLOCK_MAX_BUTTON_UPDATES) fail("invalid_button_updates");
        const updates: Record<string, UiButtonStateUpdateValue> = {};
        for (const k of keys) {
          if (!isSafeUiKey(k)) fail("invalid_button_update_key");
          const val = rawUpdates[k];
          if (isPlainObject(val)) {
            if (hasForbiddenOwnKey(val) || !Object.hasOwn(val, "expr") || Object.keys(val).length !== 1) {
              fail("invalid_button_update_value");
            }
            const expr = readString(own(val, "expr"), "invalid_button_update_expression", UI_EXPR_MAX_SOURCE_LENGTH);
            const compiled = compileUiExpression(expr);
            if (!compiled.ok) fail("invalid_button_update_expression");
            updates[k] = { expr, ast: compiled.ast };
          } else {
            updates[k] = readStatePrimitive(val, "invalid_button_update_value");
          }
        }
        action = { kind: "set_state", updates };
      } else if (kind === "submit") {
        const actionId = own(rawAction, "actionId");
        if (!isSafeUiKey(actionId)) fail("invalid_button_action_id");
        if (ctx.seenSubmitActionIds.has(actionId)) fail("duplicate_submit_action_id");
        ctx.seenSubmitActionIds.add(actionId);
        const message = readString(own(rawAction, "message"), "invalid_button_message", MAX_TEXT_LENGTH);
        const rawPayloadKeys = own(rawAction, "payloadKeys");
        let payloadKeys: string[] | undefined;
        if (rawPayloadKeys !== undefined) {
          if (!Array.isArray(rawPayloadKeys) || rawPayloadKeys.length > UI_BLOCK_MAX_BUTTON_PAYLOAD_KEYS) {
            fail("invalid_button_payload_keys");
          }
          const seen = new Set<string>();
          const deduped: string[] = [];
          for (const k of rawPayloadKeys) {
            if (!isSafeUiKey(k)) fail("invalid_button_payload_keys");
            if (!seen.has(k)) {
              seen.add(k);
              deduped.push(k);
            }
          }
          if (deduped.length > 0) payloadKeys = deduped;
        }
        action = {
          kind: "submit",
          actionId,
          message,
          ...(payloadKeys ? { payloadKeys } : {}),
        };
      } else {
        fail("invalid_button_action");
      }
      return {
        type: "button",
        label,
        variant,
        action,
        ...(disabledWhen ? { disabledWhen } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "fileRef": {
      const path = readString(own(raw, "path"), "invalid_file_ref_path", UI_BLOCK_MAX_FILE_REF_PATH_LEN);
      if (hasControlChar(path)) fail("invalid_file_ref_path");
      const label = readOptionalString(own(raw, "label"), "invalid_file_ref_label", MAX_SHORT_TEXT_LENGTH);
      const rawLine = own(raw, "line");
      let line: number | undefined;
      if (rawLine !== undefined) {
        if (
          typeof rawLine !== "number" ||
          !Number.isInteger(rawLine) ||
          rawLine < 1 ||
          rawLine > UI_BLOCK_MAX_FILE_REF_LINE
        ) {
          fail("invalid_file_ref_line");
        }
        line = rawLine;
      }
      const rawEndLine = own(raw, "endLine");
      let endLine: number | undefined;
      if (rawEndLine !== undefined) {
        if (
          line === undefined ||
          typeof rawEndLine !== "number" ||
          !Number.isInteger(rawEndLine) ||
          rawEndLine < line ||
          rawEndLine > UI_BLOCK_MAX_FILE_REF_LINE
        ) {
          fail("invalid_file_ref_line");
        }
        endLine = rawEndLine;
      }
      const detail = readOptionalString(own(raw, "detail"), "invalid_file_ref_detail", MAX_TEXT_LENGTH);
      return {
        type: "fileRef",
        path,
        ...(label !== undefined ? { label } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
        ...(detail !== undefined ? { detail } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "chart": {
      const kind = own(raw, "kind");
      if (typeof kind !== "string" || !CHART_KINDS.has(kind as UiChartKind)) fail("invalid_chart_kind");
      const chartKind = kind as UiChartKind;
      const title = readOptionalString(own(raw, "title"), "invalid_chart_title", MAX_SHORT_TEXT_LENGTH);
      const rawHeight = own(raw, "height");
      let height: number | undefined;
      if (rawHeight !== undefined) {
        height = readFiniteNumber(rawHeight, "invalid_chart_height");
        if (height < MIN_CHART_HEIGHT || height > MAX_CHART_HEIGHT) fail("invalid_chart_height");
      }

      if (chartKind === "arc") {
        ctx.totalChartPoints += 1;
        if (ctx.totalChartPoints > UI_BLOCK_MAX_TOTAL_CHART_POINTS) fail("max_total_chart_points_exceeded");

        let value: UiNumericSpec;
        let fallbackColor: string | undefined;
        const rawValue = own(raw, "value");
        if (rawValue !== undefined) {
          value = compileNumericSpec(rawValue, "invalid_arc_value", { nonNegative: true, safeChartNumber: true });
        } else {
          const rawData = own(raw, "data");
          const rawSeries = own(raw, "series");
          if (
            !Array.isArray(rawData) ||
            rawData.length === 0 ||
            !Array.isArray(rawSeries) ||
            rawSeries.length === 0 ||
            !isPlainObject(rawData[0]) ||
            hasForbiddenOwnKey(rawData[0]) ||
            !isPlainObject(rawSeries[0]) ||
            hasForbiddenOwnKey(rawSeries[0])
          ) {
            fail("invalid_arc_value");
          }
          const seriesKey = own(rawSeries[0], "key");
          if (!isSafeUiKey(seriesKey) || !Object.hasOwn(rawData[0], seriesKey)) fail("invalid_arc_value");
          value = compileNumericSpec(rawData[0][seriesKey], "invalid_arc_value", {
            nonNegative: true,
            safeChartNumber: true,
          });
          const sColor = own(rawSeries[0], "color");
          const normSColor = typeof sColor === "string" ? normalizeUiColorValue(sColor) : null;
          if (normSColor !== null) fallbackColor = normSColor;
        }

        const rawMax = own(raw, "max");
        const max = rawMax === undefined ? 100 : normalizeZero(readFiniteNumber(rawMax, "invalid_arc_max"));
        if (!isSafeChartNumber(max) || max <= 0) fail("invalid_arc_max");

        const valueLabel = readOptionalString(own(raw, "valueLabel"), "invalid_arc_label", MAX_SHORT_TEXT_LENGTH);
        const subtitle = readOptionalString(own(raw, "subtitle"), "invalid_arc_subtitle", MAX_SHORT_TEXT_LENGTH);
        const rawColor = own(raw, "color");
        const color = rawColor !== undefined ? compileColorSpec(rawColor, false, "invalid_chart_color") : fallbackColor;

        return {
          type: "chart",
          kind: "arc",
          ...(title !== undefined ? { title } : {}),
          ...(height !== undefined ? { height } : {}),
          value,
          max,
          ...(valueLabel !== undefined ? { valueLabel } : {}),
          ...(subtitle !== undefined ? { subtitle } : {}),
          ...(color !== undefined ? { color } : {}),
          ...(visibleWhen ? { visibleWhen } : {}),
        };
      }

      if (chartKind === "sankey") {
        const rawNodes = own(raw, "nodes");
        if (
          !Array.isArray(rawNodes) ||
          rawNodes.length < UI_BLOCK_MIN_SANKEY_NODES ||
          rawNodes.length > UI_BLOCK_MAX_SANKEY_NODES
        ) {
          fail("invalid_sankey_nodes");
        }
        const seenNodeIds = new Set<string>();
        const nodes: UiSankeyNode[] = [];
        for (const entry of rawNodes) {
          if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_sankey_node");
          const id = readString(own(entry, "id"), "invalid_sankey_node", MAX_SHORT_TEXT_LENGTH);
          if (seenNodeIds.has(id)) fail("duplicate_sankey_node_id");
          seenNodeIds.add(id);
          const label = readString(own(entry, "label"), "invalid_sankey_node", MAX_SHORT_TEXT_LENGTH);
          const rawColor = own(entry, "color");
          let color: string | undefined;
          if (rawColor !== undefined) {
            const normColor = typeof rawColor === "string" ? normalizeUiColorValue(rawColor) : null;
            if (normColor === null) fail("invalid_chart_color");
            color = normColor;
          }
          nodes.push({ id, label, ...(color !== undefined ? { color } : {}) });
        }

        const rawLinks = own(raw, "links");
        if (
          !Array.isArray(rawLinks) ||
          rawLinks.length < UI_BLOCK_MIN_SANKEY_LINKS ||
          rawLinks.length > UI_BLOCK_MAX_SANKEY_LINKS
        ) {
          fail("invalid_sankey_links");
        }
        ctx.totalChartPoints += rawLinks.length;
        if (ctx.totalChartPoints > UI_BLOCK_MAX_TOTAL_CHART_POINTS) fail("max_total_chart_points_exceeded");

        const links: UiSankeyLink[] = [];
        let linkSum = 0;
        for (const entry of rawLinks) {
          if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_sankey_link");
          const source = readString(own(entry, "source"), "invalid_sankey_link", MAX_SHORT_TEXT_LENGTH);
          const target = readString(own(entry, "target"), "invalid_sankey_link", MAX_SHORT_TEXT_LENGTH);
          if (!seenNodeIds.has(source) || !seenNodeIds.has(target)) fail("invalid_sankey_link_ref");
          if (source === target) fail("cyclic_sankey_graph");
          const val = normalizeZero(readFiniteNumber(own(entry, "value"), "invalid_sankey_value"));
          if (!isSafeChartNumber(val) || val <= 0) fail("invalid_sankey_value");
          linkSum += val;
          links.push({ source, target, value: val });
        }
        if (!Number.isFinite(linkSum) || linkSum > UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_SANKEY_LINKS) {
          fail("unsafe_chart_domain");
        }
        if (!isSankeyGraphAcyclic(nodes, links)) fail("cyclic_sankey_graph");

        return {
          type: "chart",
          kind: "sankey",
          ...(title !== undefined ? { title } : {}),
          ...(height !== undefined ? { height } : {}),
          nodes,
          links,
          ...(visibleWhen ? { visibleWhen } : {}),
        };
      }

      if (chartKind === "treemap") {
        const rawItems = own(raw, "items");
        if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > UI_BLOCK_MAX_TREEMAP_ITEMS) {
          fail("invalid_treemap_items");
        }
        ctx.totalChartPoints += rawItems.length;
        if (ctx.totalChartPoints > UI_BLOCK_MAX_TOTAL_CHART_POINTS) fail("max_total_chart_points_exceeded");

        const seenIds = new Set<string>();
        const items: UiTreemapItem[] = [];
        for (const entry of rawItems) {
          if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_treemap_item");
          const id = readString(own(entry, "id"), "invalid_treemap_item", MAX_SHORT_TEXT_LENGTH);
          if (seenIds.has(id)) fail("duplicate_treemap_item_id");
          seenIds.add(id);
          const label = readString(own(entry, "label"), "invalid_treemap_item", MAX_SHORT_TEXT_LENGTH);
          const rawParent = own(entry, "parent");
          let parent: string | undefined;
          if (rawParent !== undefined) {
            parent = readString(rawParent, "invalid_treemap_parent", MAX_SHORT_TEXT_LENGTH);
          }
          const rawVal = own(entry, "value");
          let value: number | undefined;
          if (rawVal !== undefined) {
            value = normalizeZero(readFiniteNumber(rawVal, "invalid_treemap_value"));
            if (!isSafeChartNumber(value) || value <= 0) fail("invalid_treemap_value");
          }
          const rawColor = own(entry, "color");
          let color: string | undefined;
          if (rawColor !== undefined) {
            const normColor = typeof rawColor === "string" ? normalizeUiColorValue(rawColor) : null;
            if (normColor === null) fail("invalid_chart_color");
            color = normColor;
          }
          items.push({
            id,
            label,
            ...(parent !== undefined ? { parent } : {}),
            ...(value !== undefined ? { value } : {}),
            ...(color !== undefined ? { color } : {}),
          });
        }
        const check = validateTreemapHierarchy(items);
        if (!check.ok) {
          if (check.reason === "cyclic") fail("cyclic_treemap_hierarchy");
          if (check.reason === "non_positive_total") fail("invalid_treemap_leaves");
          fail("invalid_treemap_items");
        }

        return {
          type: "chart",
          kind: "treemap",
          ...(title !== undefined ? { title } : {}),
          ...(height !== undefined ? { height } : {}),
          items,
          ...(visibleWhen ? { visibleWhen } : {}),
        };
      }

      // Tabular charts: bar | line | area | pie | radar
      const tabularKind = chartKind as UiTabularChartKind;
      const xKey = own(raw, "xKey");
      if (!isSafeUiKey(xKey)) fail("invalid_chart_x_key");

      const rawSeries = own(raw, "series");
      if (!Array.isArray(rawSeries) || rawSeries.length === 0) fail("invalid_chart_series");
      if (rawSeries.length > UI_BLOCK_MAX_CHART_SERIES) fail("max_chart_series_exceeded");
      if (tabularKind === "pie" && rawSeries.length !== 1) fail("invalid_pie_series");
      if (tabularKind === "radar" && rawSeries.length > UI_BLOCK_MAX_RADAR_SERIES) fail("max_radar_series_exceeded");
      const seenSeriesKeys = new Set<string>();
      const series: UiChartSeries[] = [];
      for (const entry of rawSeries) {
        if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_chart_series");
        const key = own(entry, "key");
        if (!isSafeUiKey(key)) fail("invalid_chart_series_key");
        if (seenSeriesKeys.has(key)) fail("duplicate_chart_series_key");
        seenSeriesKeys.add(key);
        const sLabel = readOptionalString(own(entry, "label"), "invalid_chart_series", MAX_SHORT_TEXT_LENGTH);
        const rawColor = own(entry, "color");
        let color: string | undefined;
        if (rawColor !== undefined) {
          if (typeof rawColor !== "string" || !isValidUiColorValue(rawColor)) fail("invalid_chart_color");
          color = rawColor.trim();
        }
        series.push({
          key,
          ...(sLabel !== undefined ? { label: sLabel } : {}),
          ...(color !== undefined ? { color } : {}),
        });
      }

      const rawData = own(raw, "data");
      if (!Array.isArray(rawData)) fail("invalid_chart_data");
      if (rawData.length > UI_BLOCK_MAX_CHART_POINTS) fail("max_chart_points_exceeded");
      if (
        tabularKind === "radar" &&
        (rawData.length < UI_BLOCK_MIN_RADAR_AXES || rawData.length > UI_BLOCK_MAX_RADAR_AXES)
      ) {
        fail("invalid_radar_data");
      }
      ctx.totalChartPoints += rawData.length;
      if (ctx.totalChartPoints > UI_BLOCK_MAX_TOTAL_CHART_POINTS) fail("max_total_chart_points_exceeded");

      const data: Record<string, string | number>[] = [];
      for (const entry of rawData) {
        if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_chart_datum");
        const keys = Object.keys(entry);
        if (keys.length > MAX_DATUM_KEYS) fail("invalid_chart_datum");
        if (!Object.hasOwn(entry, xKey)) fail("missing_chart_x_value");
        const row: Record<string, string | number> = {};
        for (const k of keys) {
          if (!isSafeUiKey(k)) fail("invalid_chart_datum_key");
          const val = entry[k];
          if (typeof val === "number") {
            const num = readFiniteNumber(val, "invalid_chart_datum_value");
            if (!isSafeChartNumber(num)) fail("unsafe_chart_number");
            row[k] = normalizeZero(num);
          } else if (typeof val === "string") {
            row[k] = readString(val, "invalid_chart_datum_value", MAX_SHORT_TEXT_LENGTH, true);
          } else {
            fail("invalid_chart_datum_value");
          }
        }
        for (const s of series) {
          if (Object.hasOwn(row, s.key) && typeof row[s.key] !== "number") {
            fail("invalid_chart_series_value");
          }
        }
        data.push(row);
      }

      const rawFilter = own(raw, "filterByState");
      let filterByState: UiChartStateFilter | undefined;
      if (rawFilter !== undefined) {
        if (!isPlainObject(rawFilter) || hasForbiddenOwnKey(rawFilter)) fail("invalid_chart_filter");
        const fStateKey = own(rawFilter, "stateKey");
        const field = own(rawFilter, "field");
        if (!isSafeUiKey(fStateKey) || !isSafeUiKey(field)) fail("invalid_chart_filter");
        const allValue = readOptionalString(own(rawFilter, "allValue"), "invalid_chart_filter", MAX_SHORT_TEXT_LENGTH);
        filterByState = {
          stateKey: fStateKey,
          field,
          ...(allValue !== undefined ? { allValue } : {}),
        };
      }

      if (tabularKind === "pie") {
        const pieKey = series[0]!.key;
        let pieSum = 0;
        let pieCount = 0;
        for (const row of data) {
          if (!Object.hasOwn(row, pieKey)) continue;
          const val = row[pieKey] as number;
          if (val < 0) fail("invalid_pie_value");
          pieSum += val;
          pieCount += 1;
        }
        if (
          pieCount > 0 &&
          (!Number.isFinite(pieSum) ||
            pieSum < UI_BLOCK_CHART_MIN_NONZERO_ABS ||
            pieSum > UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_CHART_POINTS)
        ) {
          fail("invalid_pie_total");
        }
      } else {
        validateLinearChartRowsDomain(tabularKind, series, data, tabularKind === "radar");
        if (filterByState) {
          const groups = new Map<string, Record<string, string | number>[]>();
          for (const row of data) {
            if (!Object.hasOwn(row, filterByState.field)) continue;
            const gKey = String(row[filterByState.field]);
            let list = groups.get(gKey);
            if (!list) {
              list = [];
              groups.set(gKey, list);
            }
            list.push(row);
          }
          for (const subset of groups.values()) {
            validateLinearChartRowsDomain(tabularKind, series, subset);
          }
        }
      }

      return {
        type: "chart",
        kind: tabularKind,
        ...(title !== undefined ? { title } : {}),
        ...(height !== undefined ? { height } : {}),
        xKey,
        series,
        data,
        ...(filterByState ? { filterByState } : {}),
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "flowchart": {
      ctx.totalFlowcharts += 1;
      if (ctx.totalFlowcharts > UI_BLOCK_MAX_FLOWCHARTS) fail("max_flowcharts_exceeded");
      const title = readOptionalString(own(raw, "title"), "invalid_flowchart_title", MAX_SHORT_TEXT_LENGTH);
      const rawDir = own(raw, "direction");
      const direction: UiFlowDirection = rawDir === undefined ? "TB" : (rawDir as UiFlowDirection);
      if (typeof direction !== "string" || !FLOW_DIRECTIONS.has(direction)) fail("invalid_flowchart_direction");

      const rawNodes = own(raw, "nodes");
      if (!Array.isArray(rawNodes) || rawNodes.length === 0 || rawNodes.length > UI_FLOWCHART_MAX_NODES) {
        fail("invalid_flowchart_nodes");
      }
      ctx.totalFlowchartNodes += rawNodes.length;
      if (ctx.totalFlowchartNodes > UI_BLOCK_MAX_TOTAL_FLOWCHART_NODES) fail("max_total_flowchart_nodes_exceeded");
      const seenIds = new Set<string>();
      const nodes: UiFlowNode[] = [];
      for (const entry of rawNodes) {
        if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_flowchart_node");
        const id = readString(own(entry, "id"), "invalid_flowchart_node", MAX_SHORT_TEXT_LENGTH);
        if (seenIds.has(id)) fail("duplicate_flowchart_node_id");
        seenIds.add(id);
        const label = readString(own(entry, "label"), "invalid_flowchart_node", MAX_SHORT_TEXT_LENGTH);
        const subtitle = readOptionalString(own(entry, "subtitle"), "invalid_flowchart_node", MAX_SHORT_TEXT_LENGTH);
        const rawShape = own(entry, "shape");
        const shape: UiFlowNodeShape = rawShape === undefined ? "rounded" : (rawShape as UiFlowNodeShape);
        if (typeof shape !== "string" || !FLOW_NODE_SHAPES.has(shape)) fail("invalid_flowchart_node_shape");
        const rawTone = own(entry, "tone");
        const tone: UiFlowNodeTone = rawTone === undefined ? "neutral" : (rawTone as UiFlowNodeTone);
        if (typeof tone !== "string" || !SEMANTIC_TONES.has(tone)) fail("invalid_flowchart_node_tone");
        const rawColor = own(entry, "color");
        let color: string | undefined;
        if (rawColor !== undefined) {
          const normColor = typeof rawColor === "string" ? normalizeUiColorValue(rawColor) : null;
          if (normColor === null) fail("invalid_flowchart_color");
          color = normColor;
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

      const rawEdges = own(raw, "edges");
      const edges: UiFlowEdge[] = [];
      if (rawEdges !== undefined) {
        if (!Array.isArray(rawEdges) || rawEdges.length > UI_FLOWCHART_MAX_EDGES) fail("invalid_flowchart_edges");
        ctx.totalFlowchartEdges += rawEdges.length;
        if (ctx.totalFlowchartEdges > UI_BLOCK_MAX_TOTAL_FLOWCHART_EDGES) fail("max_total_flowchart_edges_exceeded");
        for (const entry of rawEdges) {
          if (!isPlainObject(entry) || hasForbiddenOwnKey(entry)) fail("invalid_flowchart_edge");
          const rawFrom = own(entry, "from");
          const rawTo = own(entry, "to");
          const from = readString(
            rawFrom !== undefined ? rawFrom : own(entry, "source"),
            "invalid_flowchart_edge",
            MAX_SHORT_TEXT_LENGTH,
          );
          const to = readString(
            rawTo !== undefined ? rawTo : own(entry, "target"),
            "invalid_flowchart_edge",
            MAX_SHORT_TEXT_LENGTH,
          );
          if (!seenIds.has(from) || !seenIds.has(to)) fail("invalid_flowchart_edge_ref");
          const label = readOptionalString(own(entry, "label"), "invalid_flowchart_edge", MAX_SHORT_TEXT_LENGTH);
          const rawDashed = own(entry, "dashed");
          let dashed: boolean | undefined;
          if (rawDashed !== undefined) {
            if (typeof rawDashed !== "boolean") fail("invalid_flowchart_edge");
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

      const layout = layoutUiFlowchart(direction, nodes, edges);
      if (
        !Number.isFinite(layout.width) ||
        !Number.isFinite(layout.height) ||
        layout.width <= 0 ||
        layout.height <= 0 ||
        layout.width > UI_FLOWCHART_MAX_CANVAS_WIDTH ||
        layout.height > UI_FLOWCHART_MAX_CANVAS_HEIGHT
      ) {
        fail("invalid_flowchart_layout");
      }

      return {
        type: "flowchart",
        ...(title !== undefined ? { title } : {}),
        direction,
        nodes,
        edges,
        layout,
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    case "canvas": {
      ctx.totalCanvases += 1;
      if (ctx.totalCanvases > UI_BLOCK_MAX_CANVASES) fail("max_canvases_exceeded");
      const title = readOptionalString(own(raw, "title"), "invalid_canvas_title", MAX_SHORT_TEXT_LENGTH);
      const rawWidth = own(raw, "width");
      const rawHeight = own(raw, "height");
      if (!isValidCanvasWidth(rawWidth) || !isValidCanvasHeight(rawHeight)) fail("invalid_canvas_dimensions");
      const rawBg = own(raw, "background");
      const background = rawBg !== undefined ? compileColorSpec(rawBg, false, "invalid_canvas_background") : undefined;
      const rawPrimitives = own(raw, "primitives");
      if (
        !Array.isArray(rawPrimitives) ||
        rawPrimitives.length === 0 ||
        rawPrimitives.length > UI_CANVAS_MAX_PRIMITIVES
      ) {
        fail("invalid_canvas_primitives");
      }
      ctx.totalCanvasPrimitives += rawPrimitives.length;
      if (ctx.totalCanvasPrimitives > UI_CANVAS_MAX_TOTAL_PRIMITIVES) fail("max_total_canvas_primitives_exceeded");
      const primitives: UiCanvasPrimitive[] = [];
      for (const entry of rawPrimitives) {
        primitives.push(compileCanvasPrimitive(entry));
      }
      return {
        type: "canvas",
        ...(title !== undefined ? { title } : {}),
        width: normalizeZero(rawWidth),
        height: normalizeZero(rawHeight),
        ...(background !== undefined ? { background } : {}),
        primitives,
        ...(visibleWhen ? { visibleWhen } : {}),
      };
    }

    default:
      fail("unsupported_node_type");
  }
}

function validateButtonUpdateKeys(
  root: UiBlockNode,
  state: Readonly<UiStateRecord>,
  computed: Readonly<Record<string, CompiledUiComputedEntry>> | undefined,
): void {
  const walk = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        for (const child of node.children) walk(child);
        break;
      case "tabs":
        for (const item of node.items) {
          for (const child of item.children) walk(child);
        }
        break;
      case "button":
        if (node.action.kind === "set_state") {
          for (const k of Object.keys(node.action.updates)) {
            if (computed && Object.hasOwn(computed, k)) fail("button_update_conflicts_with_computed");
            if (!Object.hasOwn(state, k)) fail("undeclared_button_state_key");
          }
        }
        break;
      case "divider":
      case "metric":
      case "callout":
      case "text":
      case "progress":
      case "badge":
      case "taskList":
      case "table":
      case "toggle":
      case "slider":
      case "choice":
      case "radioGroup":
      case "fileRef":
      case "chart":
      case "flowchart":
      case "canvas":
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  walk(root);
}

/**
 * Precompiles all `{{ ... }}` templates in the document and validates both static worst-case state expansion
 * and initial computed expansion against `UI_BLOCK_MAX_INTERPOLATED_STRING_LEN` and
 * `UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS`.
 */
function compileAndCheckTemplates(
  title: string | undefined,
  root: UiBlockNode,
  initialState: Readonly<UiStateRecord>,
  computed: Readonly<Record<string, CompiledUiComputedEntry>> | undefined,
  computedOrder: readonly string[] | undefined,
): Readonly<Record<string, CompiledUiTemplate>> | undefined {
  const knownKeys = new Set<string>(Object.keys(initialState));
  if (computed) {
    for (const k of Object.keys(computed)) knownKeys.add(k);
  }

  const compiledTemplates: Record<string, CompiledUiTemplate> = {};
  let compiledTemplateCount = 0;

  visitDocTemplateStrings({ title, root }, (value) => {
    if (!value.includes("{{")) return;
    if (Object.hasOwn(compiledTemplates, value)) return;
    const res = compileUiTemplate(value, knownKeys);
    if (!res.ok) fail("invalid_template_expression");
    compiledTemplateCount += 1;
    if (compiledTemplateCount > UI_BLOCK_MAX_COMPILED_TEMPLATES) {
      fail("max_compiled_templates_exceeded");
    }
    compiledTemplates[value] = res.template;
  });

  const finalTemplates = compiledTemplateCount > 0 ? compiledTemplates : undefined;
  if (
    !verifyCompiledTemplateExpansionBudget({
      title,
      root,
      initialState,
      computed,
      computedOrder,
      compiledTemplates: finalTemplates,
    })
  ) {
    fail("template_expansion_too_large");
  }

  return finalTemplates;
}

const DOC_OVERHEAD_BYTES = 128;
const NODE_OVERHEAD_BYTES = 96;
const RECORD_OVERHEAD_BYTES = 48;
const ARRAY_OVERHEAD_BYTES = 32;
const AST_NODE_OVERHEAD_BYTES = 48;

function strMemBytes(value: string | undefined): number {
  return value ? value.length * 2 : 0;
}

function exprAstBytes(node: UiExprNode): number {
  let bytes = AST_NODE_OVERHEAD_BYTES;
  switch (node.type) {
    case "lit":
      bytes += typeof node.value === "string" ? strMemBytes(node.value) : 8;
      break;
    case "id":
      bytes += strMemBytes(node.name);
      break;
    case "array":
      bytes += ARRAY_OVERHEAD_BYTES;
      for (const item of node.items) bytes += exprAstBytes(item);
      break;
    case "object":
      bytes += ARRAY_OVERHEAD_BYTES;
      for (const entry of node.entries)
        bytes += RECORD_OVERHEAD_BYTES + strMemBytes(entry.key) + exprAstBytes(entry.value);
      break;
    case "member":
      bytes += strMemBytes(node.property) + exprAstBytes(node.object);
      break;
    case "index":
      bytes += exprAstBytes(node.object) + exprAstBytes(node.index);
      break;
    case "unary":
      bytes += exprAstBytes(node.arg);
      break;
    case "binary":
    case "logical":
      bytes += exprAstBytes(node.left) + exprAstBytes(node.right);
      break;
    case "cond":
      bytes += exprAstBytes(node.test) + exprAstBytes(node.consequent) + exprAstBytes(node.alternate);
      break;
    case "call":
      bytes += strMemBytes(node.callee) + ARRAY_OVERHEAD_BYTES;
      for (const arg of node.args) bytes += exprAstBytes(arg);
      break;
    case "method":
      bytes += strMemBytes(node.method) + ARRAY_OVERHEAD_BYTES + exprAstBytes(node.target);
      for (const arg of node.args) bytes += exprAstBytes(arg);
      break;
    case "arrow":
      bytes += ARRAY_OVERHEAD_BYTES + exprAstBytes(node.body);
      for (const p of node.params) bytes += strMemBytes(p);
      break;
  }
  return bytes;
}

function conditionBytes(condition: UiBlockCondition | undefined): number {
  if (!condition) return 0;
  if ("expr" in condition) {
    return RECORD_OVERHEAD_BYTES + strMemBytes(condition.expr) + exprAstBytes(condition.ast);
  }
  return (
    RECORD_OVERHEAD_BYTES +
    strMemBytes(condition.stateKey) +
    (typeof condition.equals === "string" ? strMemBytes(condition.equals) : 8)
  );
}

function exprRefBytes(ref: UiCompiledExprRef): number {
  return RECORD_OVERHEAD_BYTES + strMemBytes(ref.expr) + exprAstBytes(ref.ast);
}

function colorSpecBytes(spec: UiColorSpec | undefined): number {
  if (spec === undefined) return 0;
  return typeof spec === "string" ? strMemBytes(spec) : exprRefBytes(spec);
}

function numericSpecBytes(spec: UiNumericSpec): number {
  return typeof spec === "number" ? 8 : exprRefBytes(spec);
}

function styleOverrideBytes(style: UiStyleOverride | undefined): number {
  if (!style) return 0;
  return (
    RECORD_OVERHEAD_BYTES +
    colorSpecBytes(style.background) +
    colorSpecBytes(style.color) +
    colorSpecBytes(style.borderColor) +
    strMemBytes(style.radius) +
    strMemBytes(style.padding) +
    strMemBytes(style.align) +
    strMemBytes(style.justify) +
    48
  );
}

/**
 * Estimates in-memory JS footprint of a `CompiledUiBlock` (including `computed` & `compiledTemplates` ASTs)
 * for Host LRU and client `MemoryGovernor` / `conversationBudget` byte accounting (S3).
 */
export function estimateCompiledUiBlockBytes(doc: CompiledUiBlock): number {
  let bytes = DOC_OVERHEAD_BYTES + strMemBytes(doc.title) + strMemBytes(doc.fallbackText) + RECORD_OVERHEAD_BYTES;
  for (const [k, v] of Object.entries(doc.initialState)) {
    bytes += strMemBytes(k) + (typeof v === "string" ? strMemBytes(v) : 8) + 16;
  }
  if (doc.computed) {
    bytes += RECORD_OVERHEAD_BYTES;
    for (const [k, entry] of Object.entries(doc.computed)) {
      bytes +=
        RECORD_OVERHEAD_BYTES +
        strMemBytes(k) +
        strMemBytes(entry.source) +
        exprAstBytes(entry.ast) +
        ARRAY_OVERHEAD_BYTES;
      for (const dep of entry.deps) bytes += strMemBytes(dep) + 8;
    }
  }
  if (doc.computedOrder) {
    bytes += ARRAY_OVERHEAD_BYTES;
    for (const k of doc.computedOrder) bytes += strMemBytes(k) + 8;
  }
  if (doc.compiledTemplates) {
    bytes += RECORD_OVERHEAD_BYTES;
    for (const [k, tpl] of Object.entries(doc.compiledTemplates)) {
      bytes += RECORD_OVERHEAD_BYTES + strMemBytes(k) + ARRAY_OVERHEAD_BYTES;
      for (const part of tpl.parts) {
        bytes += RECORD_OVERHEAD_BYTES;
        if (part.kind === "text") {
          bytes += strMemBytes(part.value);
        } else if (part.kind === "key") {
          bytes += strMemBytes(part.key) + strMemBytes(part.raw);
        } else {
          bytes += strMemBytes(part.source) + strMemBytes(part.raw) + exprAstBytes(part.ast);
        }
      }
    }
  }

  const visit = (node: UiBlockNode) => {
    bytes += NODE_OVERHEAD_BYTES + conditionBytes(node.visibleWhen);
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
        bytes += styleOverrideBytes(node.style) + ARRAY_OVERHEAD_BYTES;
        for (const child of node.children) visit(child);
        break;
      case "card":
        bytes +=
          strMemBytes(node.title) + strMemBytes(node.subtitle) + styleOverrideBytes(node.style) + ARRAY_OVERHEAD_BYTES;
        for (const child of node.children) visit(child);
        break;
      case "divider":
        bytes += strMemBytes(node.label);
        break;
      case "metric":
        bytes +=
          strMemBytes(node.label) + strMemBytes(node.value) + strMemBytes(node.delta) + styleOverrideBytes(node.style);
        break;
      case "callout":
        bytes += strMemBytes(node.title) + strMemBytes(node.text);
        break;
      case "text":
        bytes += strMemBytes(node.content) + styleOverrideBytes(node.style);
        break;
      case "progress":
        bytes +=
          strMemBytes(node.label) +
          strMemBytes(node.valueText) +
          numericSpecBytes(node.value) +
          colorSpecBytes(node.color) +
          styleOverrideBytes(node.style) +
          16;
        break;
      case "badge":
        bytes += strMemBytes(node.label) + colorSpecBytes(node.color) + styleOverrideBytes(node.style);
        break;
      case "taskList":
        bytes += strMemBytes(node.title) + ARRAY_OVERHEAD_BYTES;
        for (const item of node.items) {
          bytes +=
            RECORD_OVERHEAD_BYTES + strMemBytes(item.id) + strMemBytes(item.label) + strMemBytes(item.detail) + 24;
        }
        break;
      case "table":
        bytes += ARRAY_OVERHEAD_BYTES * 2;
        for (const col of node.columns) bytes += strMemBytes(col) + 8;
        for (const row of node.rows) {
          bytes += ARRAY_OVERHEAD_BYTES;
          for (const cell of row) {
            bytes += typeof cell === "string" ? strMemBytes(cell) : 8;
          }
        }
        break;
      case "tabs":
        bytes += strMemBytes(node.stateKey) + ARRAY_OVERHEAD_BYTES;
        for (const item of node.items) {
          bytes += RECORD_OVERHEAD_BYTES + strMemBytes(item.id) + strMemBytes(item.label) + ARRAY_OVERHEAD_BYTES;
          for (const child of item.children) visit(child);
        }
        break;
      case "toggle":
        bytes += strMemBytes(node.stateKey) + strMemBytes(node.label) + strMemBytes(node.description);
        break;
      case "slider":
        bytes += strMemBytes(node.stateKey) + strMemBytes(node.label) + strMemBytes(node.unit) + 32;
        break;
      case "choice":
        bytes += strMemBytes(node.stateKey) + strMemBytes(node.label) + ARRAY_OVERHEAD_BYTES;
        for (const opt of node.options) {
          bytes += RECORD_OVERHEAD_BYTES + strMemBytes(opt.id) + strMemBytes(opt.label);
        }
        break;
      case "radioGroup":
        bytes += strMemBytes(node.stateKey) + strMemBytes(node.label) + ARRAY_OVERHEAD_BYTES;
        for (const opt of node.options) {
          bytes += RECORD_OVERHEAD_BYTES + strMemBytes(opt.id) + strMemBytes(opt.label) + strMemBytes(opt.description);
        }
        break;
      case "button":
        bytes += strMemBytes(node.label) + conditionBytes(node.disabledWhen) + RECORD_OVERHEAD_BYTES;
        if (node.action.kind === "set_state") {
          bytes += RECORD_OVERHEAD_BYTES;
          for (const [k, v] of Object.entries(node.action.updates)) {
            bytes +=
              strMemBytes(k) +
              (typeof v === "object" && v !== null ? exprRefBytes(v) : typeof v === "string" ? strMemBytes(v) : 8) +
              16;
          }
        } else {
          bytes += strMemBytes(node.action.actionId) + strMemBytes(node.action.message);
          if (node.action.payloadKeys) {
            bytes += ARRAY_OVERHEAD_BYTES;
            for (const k of node.action.payloadKeys) bytes += strMemBytes(k) + 8;
          }
        }
        break;
      case "fileRef":
        bytes += strMemBytes(node.path) + strMemBytes(node.label) + strMemBytes(node.detail) + 24;
        break;
      case "chart":
        bytes += strMemBytes(node.title);
        if (node.kind === "arc") {
          bytes +=
            numericSpecBytes(node.value) +
            strMemBytes(node.valueLabel) +
            strMemBytes(node.subtitle) +
            colorSpecBytes(node.color) +
            24;
        } else if (node.kind === "sankey") {
          bytes += ARRAY_OVERHEAD_BYTES * 2;
          for (const n of node.nodes) {
            bytes += RECORD_OVERHEAD_BYTES + strMemBytes(n.id) + strMemBytes(n.label) + strMemBytes(n.color);
          }
          for (const link of node.links) {
            bytes += RECORD_OVERHEAD_BYTES + strMemBytes(link.source) + strMemBytes(link.target) + 16;
          }
        } else if (node.kind === "treemap") {
          bytes += ARRAY_OVERHEAD_BYTES;
          for (const item of node.items) {
            bytes +=
              RECORD_OVERHEAD_BYTES +
              strMemBytes(item.id) +
              strMemBytes(item.label) +
              strMemBytes(item.parent) +
              strMemBytes(item.color) +
              16;
          }
        } else {
          bytes += strMemBytes(node.xKey) + ARRAY_OVERHEAD_BYTES * 2;
          for (const s of node.series) {
            bytes += RECORD_OVERHEAD_BYTES + strMemBytes(s.key) + strMemBytes(s.label) + strMemBytes(s.color);
          }
          for (const datum of node.data) {
            bytes += RECORD_OVERHEAD_BYTES;
            for (const [k, v] of Object.entries(datum)) {
              bytes += strMemBytes(k) + (typeof v === "string" ? strMemBytes(v) : 8) + 16;
            }
          }
          if (node.filterByState) {
            bytes +=
              RECORD_OVERHEAD_BYTES +
              strMemBytes(node.filterByState.stateKey) +
              strMemBytes(node.filterByState.field) +
              strMemBytes(node.filterByState.allValue);
          }
        }
        break;
      case "flowchart":
        bytes += strMemBytes(node.title) + RECORD_OVERHEAD_BYTES + ARRAY_OVERHEAD_BYTES * 4;
        for (const n of node.nodes) {
          bytes +=
            RECORD_OVERHEAD_BYTES +
            strMemBytes(n.id) +
            strMemBytes(n.label) +
            strMemBytes(n.subtitle) +
            strMemBytes(n.color) +
            24;
        }
        for (const e of node.edges) {
          bytes += RECORD_OVERHEAD_BYTES + strMemBytes(e.from) + strMemBytes(e.to) + strMemBytes(e.label) + 16;
        }
        for (const ln of node.layout.nodes) {
          bytes += RECORD_OVERHEAD_BYTES + strMemBytes(ln.id) + 48;
        }
        for (const le of node.layout.edges) {
          bytes +=
            RECORD_OVERHEAD_BYTES +
            strMemBytes(le.from) +
            strMemBytes(le.to) +
            ARRAY_OVERHEAD_BYTES +
            le.points.length * (RECORD_OVERHEAD_BYTES + 16) +
            (le.labelPoint ? RECORD_OVERHEAD_BYTES + 16 : 0) +
            24;
        }
        break;
      case "canvas":
        bytes += strMemBytes(node.title) + colorSpecBytes(node.background) + ARRAY_OVERHEAD_BYTES + 24;
        for (const prim of node.primitives) {
          bytes += RECORD_OVERHEAD_BYTES + conditionBytes(prim.visibleWhen) + 24;
          switch (prim.kind) {
            case "rect":
              bytes +=
                numericSpecBytes(prim.x) +
                numericSpecBytes(prim.y) +
                numericSpecBytes(prim.width) +
                numericSpecBytes(prim.height) +
                (prim.radius !== undefined ? numericSpecBytes(prim.radius) : 0) +
                colorSpecBytes(prim.fill) +
                colorSpecBytes(prim.stroke) +
                (prim.dash ? ARRAY_OVERHEAD_BYTES + prim.dash.length * 8 : 0);
              break;
            case "circle":
              bytes +=
                numericSpecBytes(prim.cx) +
                numericSpecBytes(prim.cy) +
                numericSpecBytes(prim.r) +
                colorSpecBytes(prim.fill) +
                colorSpecBytes(prim.stroke) +
                (prim.dash ? ARRAY_OVERHEAD_BYTES + prim.dash.length * 8 : 0);
              break;
            case "ellipse":
              bytes +=
                numericSpecBytes(prim.cx) +
                numericSpecBytes(prim.cy) +
                numericSpecBytes(prim.rx) +
                numericSpecBytes(prim.ry) +
                (prim.rotation !== undefined ? numericSpecBytes(prim.rotation) : 0) +
                colorSpecBytes(prim.fill) +
                colorSpecBytes(prim.stroke) +
                (prim.dash ? ARRAY_OVERHEAD_BYTES + prim.dash.length * 8 : 0);
              break;
            case "line":
              bytes +=
                numericSpecBytes(prim.x1) +
                numericSpecBytes(prim.y1) +
                numericSpecBytes(prim.x2) +
                numericSpecBytes(prim.y2) +
                colorSpecBytes(prim.stroke) +
                (prim.dash ? ARRAY_OVERHEAD_BYTES + prim.dash.length * 8 : 0);
              break;
            case "polyline":
            case "polygon":
              bytes +=
                ARRAY_OVERHEAD_BYTES +
                colorSpecBytes(prim.fill) +
                colorSpecBytes(prim.stroke) +
                (prim.dash ? ARRAY_OVERHEAD_BYTES + prim.dash.length * 8 : 0);
              for (const pt of prim.points) {
                bytes += RECORD_OVERHEAD_BYTES + numericSpecBytes(pt.x) + numericSpecBytes(pt.y);
              }
              break;
            case "path":
              bytes +=
                strMemBytes(prim.d) +
                strMemBytes(prim.fillRule) +
                colorSpecBytes(prim.fill) +
                colorSpecBytes(prim.stroke) +
                (prim.dash ? ARRAY_OVERHEAD_BYTES + prim.dash.length * 8 : 0);
              break;
            case "arc":
              bytes +=
                numericSpecBytes(prim.cx) +
                numericSpecBytes(prim.cy) +
                numericSpecBytes(prim.r) +
                numericSpecBytes(prim.startAngle) +
                numericSpecBytes(prim.endAngle) +
                colorSpecBytes(prim.fill) +
                colorSpecBytes(prim.stroke) +
                (prim.dash ? ARRAY_OVERHEAD_BYTES + prim.dash.length * 8 : 0);
              break;
            case "text":
              bytes +=
                numericSpecBytes(prim.x) +
                numericSpecBytes(prim.y) +
                strMemBytes(prim.content) +
                strMemBytes(prim.align) +
                strMemBytes(prim.baseline) +
                colorSpecBytes(prim.color) +
                24;
              break;
          }
        }
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };

  visit(doc.root);
  return bytes;
}

/** Backward-compatible alias for `estimateCompiledUiBlockBytes`. */
export const estimateUiBlockBytes = estimateCompiledUiBlockBytes;

/**
 * Compiles a raw JSON string, plain document object, or `ContentBlockEnvelope` (`type: "suco.ui", version: 1`)
 * into a strictly validated `CompiledUiBlock`. Never throws an uncaught exception.
 */
export function compileUiBlock(input: string | unknown): UiBlockCompileResult {
  const rawStringFallback =
    typeof input === "string" ? sanitizeFallbackText(input.trim(), MAX_RAW_FALLBACK_SNIPPET) : "";
  let fallbackText = rawStringFallback;

  try {
    let parsed: unknown;
    if (typeof input === "string") {
      if (input.length > UI_BLOCK_MAX_RAW_BYTES || utf8ByteLength(input) > UI_BLOCK_MAX_RAW_BYTES) {
        return { ok: false, reason: "payload_too_large", fallbackText: rawStringFallback };
      }
      try {
        parsed = JSON.parse(input);
      } catch {
        return { ok: false, reason: "invalid_json", fallbackText: rawStringFallback };
      }
    } else {
      parsed = input;
    }

    if (!isPlainObject(parsed)) {
      return { ok: false, reason: "invalid_input", fallbackText: rawStringFallback };
    }

    fallbackText = readTopLevelFallback(parsed, rawStringFallback);

    if (typeof input !== "string") {
      const measured = measureObjectBytes(parsed, UI_BLOCK_MAX_RAW_BYTES);
      if (!measured.ok) {
        return { ok: false, reason: measured.reason, fallbackText };
      }
    }

    if (hasForbiddenOwnKey(parsed)) {
      return { ok: false, reason: "forbidden_key", fallbackText };
    }

    // Distinguish wrapped ContentBlockEnvelope vs direct document vs bare root node.
    let docCandidate: Record<string, unknown>;
    const rawType = own(parsed, "type");
    const hasPayload = Object.hasOwn(parsed, "payload");
    const isEnvelope =
      hasPayload || (typeof rawType === "string" && !NODE_TYPES.has(rawType) && rawType !== SUPPORTED_BLOCK_TYPE);

    if (isEnvelope) {
      if (rawType !== SUPPORTED_BLOCK_TYPE) {
        return { ok: false, reason: "unsupported_block_type", fallbackText };
      }
      const envVersion = own(parsed, "version");
      if (envVersion !== SUPPORTED_BLOCK_VERSION) {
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
    if (docVersion !== undefined && docVersion !== SUPPORTED_BLOCK_VERSION) {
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
      typeof own(docCandidate, "type") === "string" &&
      NODE_TYPES.has(own(docCandidate, "type") as string) &&
      !Object.hasOwn(docCandidate, "initialState") &&
      !Object.hasOwn(docCandidate, "computed")
    ) {
      rootCandidate = docCandidate;
      isBareRootNode = true;
    } else {
      return { ok: false, reason: "missing_root", fallbackText };
    }

    const title = isBareRootNode
      ? undefined
      : readOptionalString(own(docCandidate, "title"), "invalid_title", MAX_SHORT_TEXT_LENGTH);

    const state: UiStateRecord = {};
    let stateKeyCount = 0;
    const rawInitialState = isBareRootNode ? undefined : own(docCandidate, "initialState");
    if (rawInitialState !== undefined) {
      if (!isPlainObject(rawInitialState)) {
        fail("invalid_initial_state");
      }
      const keys = Object.keys(rawInitialState);
      if (keys.length > UI_BLOCK_MAX_STATE_KEYS) fail("max_state_keys_exceeded");
      for (const k of keys) {
        if (!isSafeUiKey(k)) fail("invalid_state_key");
        state[k] = readStatePrimitive(rawInitialState[k], "invalid_state_value");
        stateKeyCount += 1;
      }
    }

    const ctx: CompileContext = {
      nodeCount: 0,
      maxDepth: 0,
      totalTableCells: 0,
      totalChartPoints: 0,
      totalFlowcharts: 0,
      totalFlowchartNodes: 0,
      totalFlowchartEdges: 0,
      totalCanvases: 0,
      totalCanvasPrimitives: 0,
      state,
      stateKeyCount,
      selectorOptions: new Map(),
      seenSubmitActionIds: new Set(),
    };

    const root = compileNode(rootCandidate, 1, ctx);
    if (!hasValidInteractiveOpacity(root)) fail("invisible_interactive_container");
    const rawComputed = isBareRootNode ? undefined : own(docCandidate, "computed");
    const compiledComputed = compileComputedSection(rawComputed, ctx.state);
    validateButtonUpdateKeys(root, ctx.state, compiledComputed?.computed);
    const compiledTemplates = compileAndCheckTemplates(
      title,
      root,
      ctx.state,
      compiledComputed?.computed,
      compiledComputed?.computedOrder,
    );

    const parsedFallback = isPlainObject(parsed) ? own(parsed, "fallbackText") : undefined;
    const docFallback = !isBareRootNode ? own(docCandidate, "fallbackText") : undefined;
    const explicitFallback =
      typeof parsedFallback === "string" && parsedFallback.trim() !== ""
        ? parsedFallback
        : typeof docFallback === "string" && docFallback.trim() !== ""
          ? docFallback
          : undefined;

    const tentativeDoc: CompiledUiBlock = {
      version: SUPPORTED_BLOCK_VERSION,
      ...(title !== undefined ? { title } : {}),
      fallbackText: explicitFallback !== undefined ? sanitizeFallbackText(explicitFallback) : "",
      initialState: ctx.state,
      ...(compiledComputed
        ? { computed: compiledComputed.computed, computedOrder: compiledComputed.computedOrder }
        : {}),
      ...(compiledTemplates ? { compiledTemplates } : {}),
      root,
      nodeCount: ctx.nodeCount,
      maxDepth: ctx.maxDepth,
    };

    const searchText = extractUiBlockSearchText(tentativeDoc);
    const finalDoc: CompiledUiBlock =
      tentativeDoc.fallbackText !== ""
        ? tentativeDoc
        : { ...tentativeDoc, fallbackText: sanitizeFallbackText(searchText) };

    const estimatedBytes = estimateUiBlockBytes(finalDoc);

    return {
      ok: true,
      doc: finalDoc,
      searchText,
      estimatedBytes,
    };
  } catch (error) {
    if (error instanceof CompileError) {
      return { ok: false, reason: error.reason, fallbackText };
    }
    return { ok: false, reason: "internal_compile_error", fallbackText };
  }
}
