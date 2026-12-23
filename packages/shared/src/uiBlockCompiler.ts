// Safe, zero-eval L1 declarative UI IR specification and compiler for Suco Intelligent UI blocks.
// Compiles untrusted JSON strings, objects, or ContentBlockEnvelopes into a strictly bounded,
// whitelisted native component IR suitable for QuickJS and NSH (`nsh/base` + `nsh/base/plot`).
// Pure TS: no Node built-ins, no DOM, no eval / new Function.

import {
  collectUiExpressionComputedDeps,
  compileUiExpression,
  createUiEvalBudget,
  evaluateUiExpression,
  isReservedUiExprIdentifier,
  isValidUiExpressionAst,
  UI_EXPR_MAX_AST_NODES,
  UI_EXPR_MAX_SOURCE_LENGTH,
  type EvaluateUiExpressionOptions,
  type UiEvalBudget,
  type UiExprNode,
  type UiExprValue,
} from "./uiExpression.ts";
import {
  isValidUiFlowchartLayout,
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

export const UI_BLOCK_MAX_RAW_BYTES = 64 * 1024;
export const UI_BLOCK_MAX_DEPTH = 6;
export const UI_BLOCK_MAX_NODES = 64;
export const UI_BLOCK_MAX_STATE_KEYS = 24;
export const UI_BLOCK_MAX_COMPUTED_KEYS = 24;
export const UI_BLOCK_MAX_COMPILED_TEMPLATES = 128;
export const UI_BLOCK_MAX_TEMPLATE_PARTS = 256;
export const MAX_MARKDOWN_CONTAINER_DEPTH = 32;
export const UI_BLOCK_MAX_TABLE_ROWS = 100;
export const UI_BLOCK_MAX_TABLE_COLS = 12;
export const UI_BLOCK_MAX_TOTAL_TABLE_CELLS = 400;
export const UI_BLOCK_MAX_CHART_POINTS = 200;
export const UI_BLOCK_MAX_TOTAL_CHART_POINTS = 300;
export const UI_BLOCK_MAX_CHART_SERIES = 6;
export const UI_BLOCK_MAX_INTERPOLATED_STRING_LEN = 4096;
/** Total rendered UTF-16 character budget (32,768 chars) across all strings in one UI block. */
export const UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS = 32 * 1024;
/** Shared upper bound (65,536 chars) for extracted `searchText` and `isValidPrecompiledUiEntry` inbound guard. */
export const UI_BLOCK_MAX_SEARCH_TEXT_CHARS = 64 * 1024;
export const UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE = 4;

/** Safe magnitude bounds preventing NSH `plot/axis.rs` `10f64.powf(...)` / `usize` tick overflows. */
export const UI_BLOCK_CHART_MIN_NONZERO_ABS = 1e-12;
export const UI_BLOCK_CHART_MAX_ABS = 1e12;
export const UI_BLOCK_SLIDER_MAX_ABS = 1e12;
export const UI_BLOCK_SLIDER_MAX_STEPS = 1_000_000;

export const UI_BLOCK_MAX_TASK_LIST_ITEMS = 32;
export const UI_BLOCK_MAX_RADIO_OPTIONS = 16;
export const UI_BLOCK_MAX_BUTTON_UPDATES = 8;
export const UI_BLOCK_MAX_BUTTON_PAYLOAD_KEYS = 12;
export const UI_BLOCK_MAX_FILE_REF_PATH_LEN = 512;
export const UI_BLOCK_MAX_FILE_REF_LINE = 1_000_000;
export const UI_BLOCK_MIN_SANKEY_NODES = 2;
export const UI_BLOCK_MAX_SANKEY_NODES = 32;
export const UI_BLOCK_MIN_SANKEY_LINKS = 1;
export const UI_BLOCK_MAX_SANKEY_LINKS = 64;
export const UI_BLOCK_MAX_TREEMAP_ITEMS = 64;
export const UI_BLOCK_MIN_RADAR_AXES = 3;
export const UI_BLOCK_MAX_RADAR_AXES = 12;
export const UI_BLOCK_MAX_RADAR_SERIES = 4;
export const UI_STYLE_MAX_WIDTH = 1200;
export const UI_STYLE_MAX_HEIGHT = 600;
export const UI_STYLE_MAX_MIN_HEIGHT = 600;
export const UI_STYLE_MAX_GRADIENT_STOPS = 5;
export const UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY = 0.05;
export const UI_BLOCK_MAX_FLOWCHARTS = 2;
export const UI_BLOCK_MAX_TOTAL_FLOWCHART_NODES = 32;
export const UI_BLOCK_MAX_TOTAL_FLOWCHART_EDGES = 64;

/** Curated Suco design theme token keys allowed in L2 style overrides and chart/node colors. */
export const UI_COLOR_TOKEN_KEYS: ReadonlySet<string> = new Set([
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "action",
  "action-hover",
  "action-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "destructive-hover",
  "destructive-foreground",
  "caution",
  "control-track",
  "control-active",
  "scrim",
  "skill-chip",
  "skill-chip-selected",
  "border",
  "input",
  "ring",
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "chart-6",
  "sidebar",
  "sidebar-foreground",
  "sidebar-primary",
  "sidebar-primary-foreground",
  "sidebar-accent",
  "sidebar-accent-foreground",
  "sidebar-border",
  "sidebar-ring",
  "faint",
  "success",
  "warning",
  "link",
  "link-hover",
  "file",
  "file-hover",
]);

const SUPPORTED_BLOCK_TYPE = "suco.ui";
const SUPPORTED_BLOCK_VERSION = 1;
const UI_FENCE_LANGUAGE = "suco-ui";
const MAX_STRUCTURED_BLOCKS_PER_MESSAGE = 8;
const MAX_PRECOMPILED_ESTIMATED_BYTES = 2 * 1024 * 1024;
const MAX_RAW_HASH_LENGTH = 64;

const MAX_TABS_ITEMS = 12;
const MAX_CHOICE_OPTIONS = 24;
const MAX_DATUM_KEYS = 24;
const MAX_TEXT_LENGTH = 4096;
const MAX_SHORT_TEXT_LENGTH = 256;
const MAX_TEMPLATE_KEY_RAW_LEN = MAX_SHORT_TEXT_LENGTH;
const MAX_TEMPLATE_EXPR_RAW_LEN = UI_EXPR_MAX_SOURCE_LENGTH + 8;
const MAX_STATE_STRING_LENGTH = 1024;
const MAX_FALLBACK_LENGTH = 16 * 1024;
const MAX_RAW_FALLBACK_SNIPPET = 4096;
const MIN_CHART_HEIGHT = 60;
const MAX_CHART_HEIGHT = 1000;
const MAX_OBJECT_MEASURE_DEPTH = 32;
const MAX_SLIDER_FORMATTED_LEN = 24;
const MAX_LINEAR_TICKS_PER_SPAN = 1000;
const MAX_DOMAIN_PRECISION_RATIO = 1e12;
const MAX_COLOR_VALUE_LEN = 96;
const MAX_BACKGROUND_VALUE_LEN = 320;
const MAX_COLOR_SPEC_TEMPLATE_LEN = 512;

const SAFE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SIMPLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEX_COLOR_VALUE_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const NON_NEGATIVE_NUM_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const NON_NEGATIVE_PCT_RE = /^(?:\d+(?:\.\d+)?|\.\d+)%$/;
const HUE_TOKEN_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|turn|rad|grad)?$/i;
const GRADIENT_ANGLE_RE = /^(?:0|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:deg|turn|rad|grad))$/i;
const GRADIENT_DIR_RE =
  /^to\s+(?:top|bottom|left|right|(?:top|bottom)\s+(?:left|right)|(?:left|right)\s+(?:top|bottom))$/i;
const GRADIENT_STOP_PCT_RE = /^(.*?)\s+((?:\d+(?:\.\d+)?|\.\d+)%)$/;
const RAW_HASH_RE = /^[A-Za-z0-9:_-]{1,64}$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNICODE_CONTROL_CHAR_RE = /\p{Cc}/u;
const UI_OPACITY_EPSILON = 1e-12;

function hasControlChar(value: string): boolean {
  return UNICODE_CONTROL_CHAR_RE.test(value);
}

const FORBIDDEN_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const NODE_TYPES = new Set([
  "stack",
  "grid",
  "box",
  "card",
  "divider",
  "metric",
  "callout",
  "text",
  "progress",
  "badge",
  "taskList",
  "table",
  "tabs",
  "toggle",
  "slider",
  "choice",
  "radioGroup",
  "button",
  "fileRef",
  "chart",
  "flowchart",
]);

const STACK_DIRECTIONS = new Set<UiStackDirection>(["vertical", "horizontal"]);
const STACK_GAPS = new Set<UiStackGap>(["sm", "md", "lg"]);
const GRID_COLUMNS = new Set<UiGridColumns>([1, 2, 3, 4]);
const METRIC_TONES = new Set<UiMetricTone>(["neutral", "positive", "negative", "accent"]);
const CALLOUT_TONES = new Set<UiCalloutTone>(["info", "success", "warning", "error"]);
const SEMANTIC_TONES = new Set<UiSemanticTone>(["neutral", "info", "success", "warning", "error", "accent"]);
const TEXT_VARIANTS = new Set<UiTextVariant>(["body", "muted", "heading", "code"]);
const TASK_ITEM_STATUSES = new Set<UiTaskItemStatus>(["pending", "in_progress", "done", "failed", "skipped"]);
const BUTTON_VARIANTS = new Set<UiButtonVariant>(["primary", "secondary", "ghost", "destructive"]);
const TABULAR_CHART_KINDS = new Set<UiTabularChartKind>(["bar", "line", "area", "pie", "radar"]);
const CHART_KINDS = new Set<UiChartKind>(["bar", "line", "area", "pie", "radar", "arc", "sankey", "treemap"]);
const FLOW_DIRECTIONS = new Set<UiFlowDirection>(["TB", "LR"]);
const FLOW_NODE_SHAPES = new Set<UiFlowNodeShape>(["rect", "rounded", "diamond", "pill"]);

const STYLE_ALLOWED_KEYS = new Set([
  "background",
  "color",
  "borderColor",
  "borderWidth",
  "radius",
  "padding",
  "opacity",
  "width",
  "height",
  "minHeight",
  "align",
  "justify",
]);
const STYLE_BORDER_WIDTHS = new Set<UiBorderWidth>([0, 1, 2]);
const STYLE_RADII = new Set<UiStyleRadius>(["none", "sm", "md", "lg", "xl", "full"]);
const STYLE_PADDINGS = new Set<UiStylePadding>(["none", "sm", "md", "lg"]);
const STYLE_ALIGNS = new Set<UiStyleAlign>(["start", "center", "end", "stretch"]);
const STYLE_JUSTIFIES = new Set<UiStyleJustify>(["start", "center", "end", "between"]);

export type UiStatePrimitive = string | number | boolean;
export type UiStateRecord = Record<string, UiStatePrimitive>;

export type UiStackDirection = "vertical" | "horizontal";
export type UiStackGap = "sm" | "md" | "lg";
export type UiGridColumns = 1 | 2 | 3 | 4;
export type UiMetricTone = "neutral" | "positive" | "negative" | "accent";
export type UiCalloutTone = "info" | "success" | "warning" | "error";
export type UiSemanticTone = "neutral" | "info" | "success" | "warning" | "error" | "accent";
export type UiTextVariant = "body" | "muted" | "heading" | "code";
export type UiTaskItemStatus = "pending" | "in_progress" | "done" | "failed" | "skipped";
export type UiButtonVariant = "primary" | "secondary" | "ghost" | "destructive";
export type UiTabularChartKind = "bar" | "line" | "area" | "pie" | "radar";
export type UiChartKind = UiTabularChartKind | "arc" | "sankey" | "treemap";
export type UiTableCell = string | number | boolean | null;

export interface UiCompiledExprRef {
  readonly expr: string;
  readonly ast: UiExprNode;
}

export type UiColorSpec = string | UiCompiledExprRef;
export type UiNumericSpec = number | UiCompiledExprRef;

export type UiBorderWidth = 0 | 1 | 2;
export type UiStyleRadius = "none" | "sm" | "md" | "lg" | "xl" | "full";
export type UiStylePadding = "none" | "sm" | "md" | "lg";
export type UiStyleAlign = "start" | "center" | "end" | "stretch";
export type UiStyleJustify = "start" | "center" | "end" | "between";

export interface UiStyleOverride {
  readonly background?: UiColorSpec;
  readonly color?: UiColorSpec;
  readonly borderColor?: UiColorSpec;
  readonly borderWidth?: UiBorderWidth;
  readonly radius?: UiStyleRadius;
  readonly padding?: UiStylePadding;
  readonly opacity?: number;
  readonly width?: number;
  readonly height?: number;
  readonly minHeight?: number;
  readonly align?: UiStyleAlign;
  readonly justify?: UiStyleJustify;
}

/** Structural shape matching `@suco/protocol`'s `ContentBlockEnvelope` without adding a package dependency. */
export interface UiContentBlockEnvelopeLike {
  readonly type: string;
  readonly version: number;
  readonly payload: unknown;
  readonly fallbackText: string;
}

export interface UiBlockStateCondition {
  readonly stateKey: string;
  readonly equals: UiStatePrimitive;
}

export interface UiBlockExprCondition {
  readonly expr: string;
  readonly ast: UiExprNode;
}

export type UiBlockCondition = UiBlockStateCondition | UiBlockExprCondition;

export interface CompiledUiComputedEntry {
  readonly source: string;
  readonly ast: UiExprNode;
  readonly deps: readonly string[];
}

export type UiTemplatePart =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "key"; readonly key: string; readonly raw: string }
  | { readonly kind: "expr"; readonly source: string; readonly ast: UiExprNode; readonly raw: string };

export interface CompiledUiTemplate {
  readonly parts: readonly UiTemplatePart[];
}

export type UiTemplateCompileResult =
  | { readonly ok: true; readonly template: CompiledUiTemplate }
  | { readonly ok: false; readonly reason: string };

export type UiScopeRecord = Record<string, UiExprValue>;

export type UiSnapshotConditionMode = "visible" | "disabled";

export interface UiDocumentRenderSnapshot {
  readonly scope: UiScopeRecord;
  readonly failedComputed: ReadonlySet<string>;
  readonly templates: ReadonlyMap<string, string>;
  readonly conditions: ReadonlyMap<string, boolean | null>;
  readonly exprValues: ReadonlyMap<string, UiExprValue>;
  readonly budgetExceeded: boolean;
}

export type PrecompiledUiBlockSource = "fence" | "block";

export interface PrecompiledUiBlockEntry {
  readonly source: PrecompiledUiBlockSource;
  readonly index: number;
  readonly rawHash: string;
  readonly result: UiBlockCompileResult;
}

export interface UiStackNode {
  readonly type: "stack";
  readonly direction: UiStackDirection;
  readonly gap: UiStackGap;
  readonly style?: UiStyleOverride;
  readonly visibleWhen?: UiBlockCondition;
  readonly children: readonly UiBlockNode[];
}

export interface UiGridNode {
  readonly type: "grid";
  readonly columns: UiGridColumns;
  readonly gap: UiStackGap;
  readonly style?: UiStyleOverride;
  readonly visibleWhen?: UiBlockCondition;
  readonly children: readonly UiBlockNode[];
}

export interface UiBoxNode {
  readonly type: "box";
  readonly style?: UiStyleOverride;
  readonly visibleWhen?: UiBlockCondition;
  readonly children: readonly UiBlockNode[];
}

export interface UiCardNode {
  readonly type: "card";
  readonly title?: string;
  readonly subtitle?: string;
  readonly style?: UiStyleOverride;
  readonly visibleWhen?: UiBlockCondition;
  readonly children: readonly UiBlockNode[];
}

export interface UiDividerNode {
  readonly type: "divider";
  readonly label?: string;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiMetricNode {
  readonly type: "metric";
  readonly label: string;
  readonly value: string;
  readonly delta?: string;
  readonly tone: UiMetricTone;
  readonly style?: UiStyleOverride;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiCalloutNode {
  readonly type: "callout";
  readonly tone: UiCalloutTone;
  readonly title?: string;
  readonly text: string;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiTextNode {
  readonly type: "text";
  readonly content: string;
  readonly variant: UiTextVariant;
  readonly style?: UiStyleOverride;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiProgressNode {
  readonly type: "progress";
  readonly label?: string;
  readonly value: UiNumericSpec;
  readonly max: number;
  readonly valueText?: string;
  readonly tone: UiMetricTone;
  readonly color?: UiColorSpec;
  readonly style?: UiStyleOverride;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiBadgeNode {
  readonly type: "badge";
  readonly label: string;
  readonly tone: UiSemanticTone;
  readonly color?: UiColorSpec;
  readonly style?: UiStyleOverride;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiTaskListItem {
  readonly id: string;
  readonly label: string;
  readonly status: UiTaskItemStatus;
  readonly detail?: string;
  readonly progress?: number;
}

export interface UiTaskListNode {
  readonly type: "taskList";
  readonly title?: string;
  readonly items: readonly UiTaskListItem[];
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiTableNode {
  readonly type: "table";
  readonly columns: readonly string[];
  readonly rows: readonly (readonly UiTableCell[])[];
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiTabItem {
  readonly id: string;
  readonly label: string;
  readonly children: readonly UiBlockNode[];
}

export interface UiTabsNode {
  readonly type: "tabs";
  readonly stateKey: string;
  readonly items: readonly UiTabItem[];
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiToggleNode {
  readonly type: "toggle";
  readonly stateKey: string;
  readonly label: string;
  readonly description?: string;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiSliderNode {
  readonly type: "slider";
  readonly stateKey: string;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly unit?: string;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiChoiceOption {
  readonly id: string;
  readonly label: string;
}

export interface UiChoiceNode {
  readonly type: "choice";
  readonly stateKey: string;
  readonly label?: string;
  readonly options: readonly UiChoiceOption[];
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiRadioOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface UiRadioGroupNode {
  readonly type: "radioGroup";
  readonly stateKey: string;
  readonly label?: string;
  readonly direction: UiStackDirection;
  readonly options: readonly UiRadioOption[];
  readonly visibleWhen?: UiBlockCondition;
}

export type UiButtonStateUpdateValue = UiStatePrimitive | UiCompiledExprRef;

export interface UiButtonSetStateAction {
  readonly kind: "set_state";
  readonly updates: Readonly<Record<string, UiButtonStateUpdateValue>>;
}

export interface UiButtonSubmitAction {
  readonly kind: "submit";
  readonly actionId: string;
  readonly message: string;
  readonly payloadKeys?: readonly string[];
}

export type UiButtonAction = UiButtonSetStateAction | UiButtonSubmitAction;

export interface UiButtonNode {
  readonly type: "button";
  readonly label: string;
  readonly variant: UiButtonVariant;
  readonly action: UiButtonAction;
  readonly disabledWhen?: UiBlockCondition;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiFileRefNode {
  readonly type: "fileRef";
  readonly path: string;
  readonly label?: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly detail?: string;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiChartSeries {
  readonly key: string;
  readonly label?: string;
  readonly color?: string;
}

export interface UiChartStateFilter {
  readonly stateKey: string;
  readonly field: string;
  readonly allValue?: string;
}

export interface UiChartBaseNode {
  readonly type: "chart";
  readonly title?: string;
  readonly height?: number;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiTabularChartNode extends UiChartBaseNode {
  readonly kind: UiTabularChartKind;
  readonly xKey: string;
  readonly series: readonly UiChartSeries[];
  readonly data: readonly Readonly<Record<string, string | number>>[];
  readonly filterByState?: UiChartStateFilter;
}

export interface UiArcChartNode extends UiChartBaseNode {
  readonly kind: "arc";
  readonly value: UiNumericSpec;
  readonly max: number;
  readonly valueLabel?: string;
  readonly subtitle?: string;
  readonly color?: UiColorSpec;
}

export interface UiSankeyNode {
  readonly id: string;
  readonly label: string;
  readonly color?: string;
}

export interface UiSankeyLink {
  readonly source: string;
  readonly target: string;
  readonly value: number;
}

export interface UiSankeyChartNode extends UiChartBaseNode {
  readonly kind: "sankey";
  readonly nodes: readonly UiSankeyNode[];
  readonly links: readonly UiSankeyLink[];
}

export interface UiTreemapItem {
  readonly id: string;
  readonly label: string;
  readonly parent?: string;
  readonly value?: number;
  readonly color?: string;
}

export interface UiTreemapChartNode extends UiChartBaseNode {
  readonly kind: "treemap";
  readonly items: readonly UiTreemapItem[];
}

export type UiChartNode = UiTabularChartNode | UiArcChartNode | UiSankeyChartNode | UiTreemapChartNode;

export interface UiFlowchartNode {
  readonly type: "flowchart";
  readonly title?: string;
  readonly direction: UiFlowDirection;
  readonly nodes: readonly UiFlowNode[];
  readonly edges: readonly UiFlowEdge[];
  readonly layout: CompiledUiFlowchartLayout;
  readonly visibleWhen?: UiBlockCondition;
}

export type UiBlockNode =
  | UiStackNode
  | UiGridNode
  | UiBoxNode
  | UiCardNode
  | UiDividerNode
  | UiMetricNode
  | UiCalloutNode
  | UiTextNode
  | UiProgressNode
  | UiBadgeNode
  | UiTaskListNode
  | UiTableNode
  | UiTabsNode
  | UiToggleNode
  | UiSliderNode
  | UiChoiceNode
  | UiRadioGroupNode
  | UiButtonNode
  | UiFileRefNode
  | UiChartNode
  | UiFlowchartNode;

export interface CompiledUiBlock {
  readonly version: 1;
  readonly title?: string;
  readonly fallbackText: string;
  readonly initialState: Readonly<UiStateRecord>;
  readonly computed?: Readonly<Record<string, CompiledUiComputedEntry>>;
  readonly computedOrder?: readonly string[];
  readonly compiledTemplates?: Readonly<Record<string, CompiledUiTemplate>>;
  readonly root: UiBlockNode;
  readonly nodeCount: number;
  readonly maxDepth: number;
}

export type UiBlockCompileResult =
  | {
      readonly ok: true;
      readonly doc: CompiledUiBlock;
      readonly searchText: string;
      readonly estimatedBytes: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly fallbackText: string;
    };

export type UiChartPlotability =
  | {
      readonly plotable: true;
      readonly pieTotal?: number;
      readonly arcValue?: number;
      readonly arcMax?: number;
      /** For `line`/`area` charts: series keys having exactly 1 valid numeric point in `rows` (need explicit `<Dot>`). */
      readonly singlePointSeries?: readonly string[];
    }
  | {
      readonly plotable: false;
      readonly reason: "empty" | "insufficient_points" | "non_positive_total" | "unsafe_domain" | "cyclic";
    };

function isWellFormedUnicode(value: string): boolean {
  return !LONE_SURROGATE_RE.test(value);
}

function cutSafeText(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = Math.max(0, max);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

function sanitizeFallbackText(value: string, max = MAX_FALLBACK_LENGTH): string {
  const cut = cutSafeText(value, max);
  return isWellFormedUnicode(cut) ? cut : cut.replace(new RegExp(LONE_SURROGATE_RE.source, "g"), "\uFFFD");
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Exact JSON-serialized UTF-8 byte length of a string (including quotes & escape sequences), aborting past `budget`. */
function jsonEscapedStringBytes(value: string, budget: number): number {
  let bytes = 2;
  if (bytes > budget) return bytes;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code === 0x22 || // "
      code === 0x5c || // \
      code === 0x08 || // \b
      code === 0x0c || // \f
      code === 0x0a || // \n
      code === 0x0d || // \r
      code === 0x09 // \t
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      // Other ASCII control chars escape as `\u00XX` (6 bytes).
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        // Lone high surrogate escapes as `\udXXX` in ES2019 JSON.stringify (6 bytes).
        bytes += 6;
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
    if (bytes > budget) return bytes;
  }
  return bytes;
}

/** True when `key` is safe for literal lookup and cannot touch prototype chain properties. */
export function isSafeUiKey(key: unknown): key is string {
  return typeof key === "string" && SAFE_KEY_RE.test(key) && !FORBIDDEN_KEYS.has(key);
}

/** True when `value` is a whitelisted Suco design theme color token key (e.g. `"primary"`, `"chart-1"`). */
export function isUiColorToken(value: string): boolean {
  return UI_COLOR_TOKEN_KEYS.has(value);
}

function isValidRgbChannelToken(token: string): boolean {
  if (NON_NEGATIVE_PCT_RE.test(token)) {
    const n = Number(token.slice(0, -1));
    return Number.isFinite(n) && n >= 0 && n <= 100;
  }
  if (NON_NEGATIVE_NUM_RE.test(token)) {
    const n = Number(token);
    return Number.isFinite(n) && n >= 0 && n <= 255;
  }
  return false;
}

function isValidAlphaToken(token: string): boolean {
  if (NON_NEGATIVE_PCT_RE.test(token)) {
    const n = Number(token.slice(0, -1));
    return Number.isFinite(n) && n >= 0 && n <= 100;
  }
  if (NON_NEGATIVE_NUM_RE.test(token)) {
    const n = Number(token);
    return Number.isFinite(n) && n >= 0 && n <= 1;
  }
  return false;
}

function isValidPctRange(token: string, lo: number, hi: number): boolean {
  if (!NON_NEGATIVE_PCT_RE.test(token)) return false;
  const n = Number(token.slice(0, -1));
  return Number.isFinite(n) && n >= lo && n <= hi;
}

function isValidHueToken(token: string): boolean {
  if (!HUE_TOKEN_RE.test(token)) return false;
  const numPart = token.replace(/(?:deg|turn|rad|grad)$/i, "");
  const n = Number(numPart);
  return Number.isFinite(n) && Math.abs(n) <= 3600;
}

function parseColorFnArgs(body: string): { readonly parts: readonly string[]; readonly alpha?: string } | null {
  if (body === "") return null;
  if (body.includes(",")) {
    if (body.includes("/")) return null;
    const rawParts = body.split(",").map((p) => p.trim());
    if (rawParts.some((p) => p === "")) return null;
    if (rawParts.length === 3) return { parts: rawParts };
    if (rawParts.length === 4) return { parts: rawParts.slice(0, 3), alpha: rawParts[3]! };
    return null;
  }
  const slashParts = body.split("/");
  if (slashParts.length > 2) return null;
  const parts = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 3) return null;
  if (slashParts.length === 2) {
    const alpha = slashParts[1]!.trim();
    if (alpha === "") return null;
    return { parts, alpha };
  }
  return { parts };
}

/**
 * Normalizes a valid single CSS color value (lowercasing `rgb`/`rgba`/`hsl`/`hsla` function names and
 * hue angle units) or returns `null` if invalid.
 */
export function normalizeUiColorValue(raw: string): string | null {
  if (typeof raw !== "string" || !isWellFormedUnicode(raw) || hasControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COLOR_VALUE_LEN) return null;
  if (trimmed === "transparent" || UI_COLOR_TOKEN_KEYS.has(trimmed)) return trimmed;
  if (HEX_COLOR_VALUE_RE.test(trimmed)) return trimmed;

  const fnMatch = /^(rgba?|hsla?)\(([^()]+)\)$/i.exec(trimmed);
  if (!fnMatch) return null;
  const fn = fnMatch[1]!.toLowerCase();
  const rawBody = fnMatch[2]!.trim();
  const parsed = parseColorFnArgs(rawBody);
  if (!parsed) return null;
  if (parsed.alpha !== undefined && !isValidAlphaToken(parsed.alpha)) return null;

  if (fn === "rgb" || fn === "rgba") {
    if (
      !isValidRgbChannelToken(parsed.parts[0]!) ||
      !isValidRgbChannelToken(parsed.parts[1]!) ||
      !isValidRgbChannelToken(parsed.parts[2]!)
    ) {
      return null;
    }
    return `${fn}(${rawBody})`;
  }
  if (
    !isValidHueToken(parsed.parts[0]!) ||
    !isValidPctRange(parsed.parts[1]!, 0, 100) ||
    !isValidPctRange(parsed.parts[2]!, 0, 100)
  ) {
    return null;
  }
  const normalizedBody = rawBody.replace(/(deg|turn|rad|grad)\b/gi, (u) => u.toLowerCase());
  return `${fn}(${normalizedBody})`;
}

/**
 * Strictly validates a single CSS color value (no gradients, no `url()`, no `var()`, no semicolons/quotes/arbitrary CSS):
 * accepts whitelisted Suco theme token keys, `"transparent"`, `#rgb`/`#rgba`/`#rrggbb`/`#rrggbbaa`,
 * and canonical `rgb(...)`/`rgba(...)`/`hsl(...)`/`hsla(...)`.
 */
export function isValidUiColorValue(raw: string): boolean {
  return normalizeUiColorValue(raw) !== null;
}

function splitTopLevelCommas(body: string): string[] | null {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    if (ch === 0x28 /* ( */) {
      depth += 1;
      if (depth > 1) return null;
    } else if (ch === 0x29 /* ) */) {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === 0x2c /* , */ && depth === 0) {
      out.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) return null;
  out.push(body.slice(start).trim());
  return out;
}

function isValidGradientDirectionOrAngle(arg: string): boolean {
  if (GRADIENT_DIR_RE.test(arg)) return true;
  if (!GRADIENT_ANGLE_RE.test(arg)) return false;
  const numPart = arg.replace(/(?:deg|turn|rad|grad)$/i, "");
  const n = Number(numPart);
  return Number.isFinite(n) && Math.abs(n) <= 3600;
}

function normalizeGradientStop(stop: string): string | null {
  if (stop === "") return null;
  const pctMatch = GRADIENT_STOP_PCT_RE.exec(stop);
  if (pctMatch) {
    const colorPart = pctMatch[1]!.trim();
    const pctPart = pctMatch[2]!;
    if (!isValidPctRange(pctPart, 0, 100)) return null;
    const normColor = normalizeUiColorValue(colorPart);
    return normColor !== null ? `${normColor} ${pctPart}` : null;
  }
  return normalizeUiColorValue(stop);
}

/**
 * Validates and normalizes an L2 background value (single color or controlled `linear-gradient(...)`),
 * lowercasing `linear-gradient`, direction keywords (`TO RIGHT` -> `to right`), and angle units (`45DEG` -> `45deg`)
 * to match NSH `css.rs`. Returns `null` if invalid.
 */
export function normalizeUiBackgroundValue(raw: string): string | null {
  if (typeof raw !== "string" || !isWellFormedUnicode(raw) || hasControlChar(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BACKGROUND_VALUE_LEN) return null;
  const directColor = normalizeUiColorValue(trimmed);
  if (directColor !== null) return directColor;

  const gradMatch = /^linear-gradient\((.*)\)$/i.exec(trimmed);
  if (!gradMatch) return null;
  const args = splitTopLevelCommas(gradMatch[1]!.trim());
  if (!args || args.some((a) => a === "")) return null;

  const hasDirOrAngle = isValidGradientDirectionOrAngle(args[0]!);
  const rawStops = hasDirOrAngle ? args.slice(1) : args;
  if (rawStops.length < 2 || rawStops.length > UI_STYLE_MAX_GRADIENT_STOPS) return null;

  const normalizedArgs: string[] = [];
  if (hasDirOrAngle) {
    normalizedArgs.push(args[0]!.replace(/\s+/g, " ").toLowerCase());
  }
  for (const stop of rawStops) {
    const normStop = normalizeGradientStop(stop);
    if (normStop === null) return null;
    normalizedArgs.push(normStop);
  }
  const normalized = `linear-gradient(${normalizedArgs.join(", ")})`;
  return normalized.length <= MAX_BACKGROUND_VALUE_LEN ? normalized : null;
}

/**
 * Strictly validates an L2 background value: accepts any valid `isValidUiColorValue` OR a controlled
 * `linear-gradient([angle|dir,] stop1, stop2[, ...up to 5 stops])`. Rejects `url()`, quotes, semicolons, etc.
 */
export function isValidUiBackgroundValue(raw: string): boolean {
  return normalizeUiBackgroundValue(raw) !== null;
}

function hasTemplatePlaceholder(value: string): boolean {
  const open = value.indexOf("{{");
  return open !== -1 && value.indexOf("}}", open + 2) !== -1;
}

/**
 * Resolves a compiled `UiColorSpec` (static string, `{{...}}` template, or `{ expr, ast }`) from a
 * precomputed `UiDocumentRenderSnapshot`, returning only validated & normalized values (invalid runtime outputs
 * safely degrade to `undefined`).
 */
export function resolveUiColorSpec(
  spec: UiColorSpec | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "templates" | "exprValues">,
  options?: { readonly allowGradient?: boolean },
): string | undefined {
  if (spec === undefined) return undefined;
  let raw: unknown;
  if (typeof spec === "string") {
    raw = hasTemplatePlaceholder(spec) ? snapshot.templates.get(spec) : spec;
  } else {
    raw = snapshot.exprValues.get(spec.expr);
  }
  if (typeof raw !== "string") return undefined;
  const normalized = options?.allowGradient ? normalizeUiBackgroundValue(raw) : normalizeUiColorValue(raw);
  return normalized ?? undefined;
}

/**
 * Computes a clamped `[0, 100]` percentage without floating-point overflow (M5/S6):
 * checks `value <= 0` -> `0` and `value >= max` -> `100` before dividing so extreme magnitudes
 * such as `value = 1e308, max = 1` never overflow to `Infinity` or `NaN`.
 */
export function computeUiPercent(value: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 0;
  if (value <= 0) return 0;
  if (value >= max) return 100;
  const pct = (value / max) * 100;
  if (!Number.isFinite(pct)) return 100;
  return normalizeZero(Math.min(100, Math.max(0, pct)));
}

/** Formats a clamped default integer percentage label (e.g. `"65%"`) for `progress` and `arc` nodes (M5). */
export function formatUiDefaultPercent(value: number, max: number): string {
  return `${Math.round(computeUiPercent(value, max))}%`;
}

/**
 * Resolves a compiled `UiNumericSpec` (static finite number or `{ expr, ast }`) from a
 * precomputed `UiDocumentRenderSnapshot`. Invalid/non-finite results safely degrade to `undefined`.
 */
export function resolveUiNumericValue(
  spec: UiNumericSpec | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "exprValues">,
): number | undefined {
  if (spec === undefined) return undefined;
  if (typeof spec === "number") {
    return Number.isFinite(spec) ? normalizeZero(spec) : undefined;
  }
  const val = snapshot.exprValues.get(spec.expr);
  return typeof val === "number" && Number.isFinite(val) ? normalizeZero(val) : undefined;
}

/**
 * True when `value` is a finite chart number within safe magnitude bounds (`0` or `1e-12 <= |v| <= 1e12`),
 * avoiding `10f64.powf(...)` / `usize` overflow crashes in native plot axis tick generation.
 */
export function isSafeChartNumber(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  if (value === 0) return true;
  const abs = Math.abs(value);
  return abs >= UI_BLOCK_CHART_MIN_NONZERO_ABS && abs <= UI_BLOCK_CHART_MAX_ABS;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/** Validates that a linear axis domain `[minY, maxY]` yields safe, finite, well-conditioned nice ticks. */
function isSafeLinearDomain(minY: number, maxY: number): boolean {
  if (!Number.isFinite(minY) || !Number.isFinite(maxY) || minY > maxY) return false;
  if (!isSafeChartNumber(minY) || !isSafeChartNumber(maxY)) return false;
  const span = maxY - minY;
  if (!Number.isFinite(span) || span < 0) return false;
  if (span === 0) return true;
  if (span < UI_BLOCK_CHART_MIN_NONZERO_ABS || span > UI_BLOCK_CHART_MAX_ABS * 2) return false;
  const exp = Math.floor(Math.log10(span));
  const pow10 = 10 ** exp;
  if (!Number.isFinite(pow10) || pow10 <= 0) return false;
  const maxAbs = Math.max(Math.abs(minY), Math.abs(maxY));
  if (maxAbs / pow10 > MAX_DOMAIN_PRECISION_RATIO) return false;
  const roughTicks = Math.ceil(span / pow10);
  return Number.isFinite(roughTicks) && roughTicks <= MAX_LINEAR_TICKS_PER_SPAN;
}

/**
 * Snaps a slider value to `[min, max]` and `step` with endpoint snapping consistent with NSH `slider.rs`:
 * compares `lo` against `Math.min(lo + step, max)` so `max` is always reachable even when `(max - min)`
 * is not an exact multiple of `step` (e.g. `snapSliderValue(10, 0, 10, 3) === 10`).
 */
export function snapSliderValue(value: number, min: number, max: number, step?: number): number {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return 0;
  if (!Number.isFinite(value)) return normalizeZero(min);
  const clamped = Math.min(max, Math.max(min, value));
  if (step === undefined || !Number.isFinite(step) || step <= 0) return normalizeZero(clamped);
  if (clamped <= min) return normalizeZero(min);
  if (clamped >= max) return normalizeZero(max);
  const n = Math.floor((clamped - min) / step);
  const lo = Math.max(min, min + n * step);
  const hi = Math.min(lo + step, max);
  const snapped = clamped - lo < hi - clamped ? lo : hi;
  if (snapped === min) return normalizeZero(min);
  if (snapped === max) return normalizeZero(max);
  const rounded = Number(snapped.toPrecision(12));
  return normalizeZero(Math.min(max, Math.max(min, rounded)));
}

/**
 * Filters `chart.data` according to `chart.filterByState` and a local UI state/scope snapshot.
 * Only finite numbers, strings, and booleans are accepted as filter values; `null`, `undefined`,
 * non-finite numbers, arrays, and objects return `[]` without stringifying collections (M1).
 */
export function filterUiChartData(
  chart: Pick<UiTabularChartNode, "data" | "filterByState"> | UiChartNode,
  state: Readonly<Record<string, unknown>>,
): readonly Readonly<Record<string, string | number>>[] {
  if (!("data" in chart)) return [];
  const filter = chart.filterByState;
  if (!filter) return chart.data;
  if (!isSafeUiKey(filter.stateKey) || !isSafeUiKey(filter.field)) return [];
  if (typeof state !== "object" || state === null || !Object.hasOwn(state, filter.stateKey)) return [];
  const activeValue = state[filter.stateKey];
  if (
    typeof activeValue !== "string" &&
    !(typeof activeValue === "number" && Number.isFinite(activeValue)) &&
    typeof activeValue !== "boolean"
  ) {
    return [];
  }
  const activeText = String(activeValue);
  if (filter.allValue !== undefined && activeText === filter.allValue) return chart.data;
  return chart.data.filter((row) => Object.hasOwn(row, filter.field) && String(row[filter.field]) === activeText);
}

/** Counts valid safe numeric points per series key across `rows`. */
export function countUiChartSeriesPoints(
  chart: Pick<UiTabularChartNode, "series"> | UiChartNode,
  rows: readonly Readonly<Record<string, string | number>>[],
): Readonly<Record<string, number>> {
  if (!("series" in chart)) return {};
  const counts: Record<string, number> = {};
  for (const s of chart.series) {
    if (isSafeUiKey(s.key)) counts[s.key] = 0;
  }
  for (const row of rows) {
    for (const s of chart.series) {
      if (!Object.hasOwn(row, s.key) || !isSafeUiKey(s.key)) continue;
      const val = row[s.key];
      if (typeof val === "number" && isSafeChartNumber(val)) {
        counts[s.key] = (counts[s.key] ?? 0) + 1;
      }
    }
  }
  return counts;
}

/** Kahn's topological DAG check verifying a Sankey graph has no self-loops or cycles (required by NSH `Sankey`). */
function isSankeyGraphAcyclic(nodes: readonly UiSankeyNode[], links: readonly UiSankeyLink[]): boolean {
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    if (inDegree.has(n.id)) return false;
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const link of links) {
    if (link.source === link.target) return false;
    if (!inDegree.has(link.source) || !inDegree.has(link.target)) return false;
    adj.get(link.source)!.push(link.target);
    inDegree.set(link.target, (inDegree.get(link.target) ?? 0) + 1);
  }
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    visited += 1;
    for (const v of adj.get(u) ?? []) {
      const next = (inDegree.get(v) ?? 1) - 1;
      inDegree.set(v, next);
      if (next === 0) queue.push(v);
    }
  }
  return visited === nodes.length;
}

type TreemapValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "empty" | "cyclic" | "unsafe_domain" | "non_positive_total" };

function validateTreemapHierarchy(items: readonly UiTreemapItem[]): TreemapValidationResult {
  if (items.length === 0 || items.length > UI_BLOCK_MAX_TREEMAP_ITEMS) {
    return { ok: false, reason: items.length === 0 ? "empty" : "unsafe_domain" };
  }
  const byId = new Map<string, UiTreemapItem>();
  for (const item of items) {
    if (byId.has(item.id)) return { ok: false, reason: "unsafe_domain" };
    if (
      item.value !== undefined &&
      (typeof item.value !== "number" || !isSafeChartNumber(item.value) || item.value <= 0)
    ) {
      return { ok: false, reason: "unsafe_domain" };
    }
    byId.set(item.id, item);
  }

  const hasChildren = new Set<string>();
  for (const item of items) {
    if (item.parent !== undefined) {
      if (item.parent === item.id) return { ok: false, reason: "cyclic" };
      if (!byId.has(item.parent)) return { ok: false, reason: "unsafe_domain" };
      hasChildren.add(item.parent);
    }
  }

  // Detect any parent-chain cycle (`0 = unvisited`, `1 = visiting`, `2 = visited`).
  const state = new Map<string, 0 | 1 | 2>();
  for (const item of items) {
    let cur: string | undefined = item.id;
    const trail: string[] = [];
    while (cur !== undefined) {
      const st = state.get(cur) ?? 0;
      if (st === 1) return { ok: false, reason: "cyclic" };
      if (st === 2) break;
      state.set(cur, 1);
      trail.push(cur);
      cur = byId.get(cur)?.parent;
    }
    for (const id of trail) state.set(id, 2);
  }

  let positiveLeafCount = 0;
  let leafSum = 0;
  for (const item of items) {
    if (hasChildren.has(item.id)) continue;
    if (item.value !== undefined && item.value > 0) {
      positiveLeafCount += 1;
      leafSum += item.value;
    }
  }
  if (positiveLeafCount === 0) return { ok: false, reason: "non_positive_total" };
  if (
    !Number.isFinite(leafSum) ||
    leafSum < UI_BLOCK_CHART_MIN_NONZERO_ABS ||
    leafSum > UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_TREEMAP_ITEMS
  ) {
    return { ok: false, reason: "unsafe_domain" };
  }
  return { ok: true };
}

export type UiChartPlotableInput =
  | Pick<UiTabularChartNode, "kind" | "series">
  | Pick<UiArcChartNode, "kind" | "value" | "max">
  | Pick<UiSankeyChartNode, "kind" | "nodes" | "links">
  | Pick<UiTreemapChartNode, "kind" | "items">;

/**
 * Pure post-filter plot-readiness check for `nsh/base/plot`:
 * validates `bar`/`line`/`area`/`pie`/`radar` rows and domains as well as `arc` gauge values,
 * acyclic `sankey` graphs, and cycle-free positive-leaf `treemap` hierarchies before mounting `<Plot>`.
 */
export function checkUiChartPlotable(
  chart: UiChartPlotableInput,
  rows?: readonly Readonly<Record<string, string | number>>[],
  snapshot?: Pick<UiDocumentRenderSnapshot, "exprValues">,
): UiChartPlotability {
  if (chart.kind === "arc") {
    if (typeof chart.max !== "number" || !isSafeChartNumber(chart.max) || chart.max <= 0) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    let val: unknown;
    if (typeof chart.value === "number") {
      val = chart.value;
    } else {
      val = snapshot?.exprValues.get(chart.value.expr);
    }
    if (val === undefined || val === null) {
      return { plotable: false, reason: "empty" };
    }
    if (typeof val !== "number" || !isSafeChartNumber(val) || val < 0) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    return { plotable: true, arcValue: normalizeZero(val), arcMax: chart.max };
  }

  if (chart.kind === "sankey") {
    if (chart.nodes.length < UI_BLOCK_MIN_SANKEY_NODES || chart.links.length < UI_BLOCK_MIN_SANKEY_LINKS) {
      return { plotable: false, reason: "empty" };
    }
    if (chart.nodes.length > UI_BLOCK_MAX_SANKEY_NODES || chart.links.length > UI_BLOCK_MAX_SANKEY_LINKS) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    let linkSum = 0;
    for (const link of chart.links) {
      if (typeof link.value !== "number" || !isSafeChartNumber(link.value) || link.value <= 0) {
        return { plotable: false, reason: "unsafe_domain" };
      }
      linkSum += link.value;
    }
    if (!Number.isFinite(linkSum) || linkSum > UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_SANKEY_LINKS) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    if (!isSankeyGraphAcyclic(chart.nodes, chart.links)) {
      return { plotable: false, reason: "cyclic" };
    }
    return { plotable: true };
  }

  if (chart.kind === "treemap") {
    const check = validateTreemapHierarchy(chart.items);
    if (!check.ok) return { plotable: false, reason: check.reason };
    return { plotable: true };
  }

  const safeRows = rows ?? [];
  if (safeRows.length === 0 || chart.series.length === 0) {
    return { plotable: false, reason: "empty" };
  }
  if (chart.kind === "pie") {
    if (chart.series.length !== 1) return { plotable: false, reason: "unsafe_domain" };
    const key = chart.series[0]!.key;
    let sum = 0;
    let count = 0;
    for (const row of safeRows) {
      if (!Object.hasOwn(row, key)) continue;
      const val = row[key];
      if (typeof val !== "number" || !isSafeChartNumber(val) || val < 0) {
        return { plotable: false, reason: "unsafe_domain" };
      }
      sum += val;
      count += 1;
    }
    if (count === 0) return { plotable: false, reason: "empty" };
    if (
      !Number.isFinite(sum) ||
      sum < UI_BLOCK_CHART_MIN_NONZERO_ABS ||
      sum > UI_BLOCK_CHART_MAX_ABS * UI_BLOCK_MAX_CHART_POINTS
    ) {
      return { plotable: false, reason: sum <= 0 ? "non_positive_total" : "unsafe_domain" };
    }
    return { plotable: true, pieTotal: sum };
  }

  if (chart.kind === "radar") {
    if (chart.series.length > UI_BLOCK_MAX_RADAR_SERIES || safeRows.length > UI_BLOCK_MAX_RADAR_AXES) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    if (safeRows.length < UI_BLOCK_MIN_RADAR_AXES) {
      return { plotable: false, reason: "insufficient_points" };
    }
    let maxY = 0;
    let numericCount = 0;
    const radarSeriesCounts = new Map<string, number>();
    for (const s of chart.series) radarSeriesCounts.set(s.key, 0);

    for (const row of safeRows) {
      for (const s of chart.series) {
        if (!Object.hasOwn(row, s.key)) continue;
        const val = row[s.key];
        if (typeof val !== "number" || !isSafeChartNumber(val) || val < 0) {
          return { plotable: false, reason: "unsafe_domain" };
        }
        if (val > maxY) maxY = val;
        numericCount += 1;
        radarSeriesCounts.set(s.key, (radarSeriesCounts.get(s.key) ?? 0) + 1);
      }
    }
    if (numericCount === 0) return { plotable: false, reason: "empty" };
    for (const s of chart.series) {
      if ((radarSeriesCounts.get(s.key) ?? 0) < UI_BLOCK_MIN_RADAR_AXES) {
        return { plotable: false, reason: "insufficient_points" };
      }
    }
    if (maxY < UI_BLOCK_CHART_MIN_NONZERO_ABS) {
      return { plotable: false, reason: "non_positive_total" };
    }
    if (!isSafeLinearDomain(0, maxY)) {
      return { plotable: false, reason: "unsafe_domain" };
    }
    return { plotable: true };
  }

  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let numericCount = 0;
  let rowsWithPoint = 0;
  const seriesCounts = new Map<string, number>();
  for (const s of chart.series) seriesCounts.set(s.key, 0);

  for (const row of safeRows) {
    let rowHasPoint = false;
    for (const s of chart.series) {
      if (!Object.hasOwn(row, s.key)) continue;
      const val = row[s.key];
      if (typeof val !== "number" || !isSafeChartNumber(val)) {
        return { plotable: false, reason: "unsafe_domain" };
      }
      if (val < minY) minY = val;
      if (val > maxY) maxY = val;
      numericCount += 1;
      rowHasPoint = true;
      seriesCounts.set(s.key, (seriesCounts.get(s.key) ?? 0) + 1);
    }
    if (rowHasPoint) rowsWithPoint += 1;
  }

  if (numericCount === 0) return { plotable: false, reason: "empty" };
  if ((chart.kind === "line" || chart.kind === "area") && (safeRows.length < 2 || rowsWithPoint < 2)) {
    return { plotable: false, reason: "insufficient_points" };
  }

  const domainMin = chart.kind === "bar" ? Math.min(0, minY) : minY;
  const domainMax = chart.kind === "bar" ? Math.max(0, maxY) : maxY;
  if (!isSafeLinearDomain(domainMin, domainMax)) {
    return { plotable: false, reason: "unsafe_domain" };
  }

  if (chart.kind === "line" || chart.kind === "area") {
    const singlePointSeries: string[] = [];
    for (const s of chart.series) {
      if (seriesCounts.get(s.key) === 1) singlePointSeries.push(s.key);
    }
    if (singlePointSeries.length > 0) {
      return { plotable: true, singlePointSeries };
    }
  }
  return { plotable: true };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function hasForbiddenOwnKey(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

type MeasureStatus = { ok: true; bytes: number } | { ok: false; reason: "payload_too_large" | "circular_reference" };

/**
 * Bounded JSON byte estimator for pre-parsed object inputs: counts exact JSON-escaped UTF-8 bytes
 * for both keys and string values, detects cycles, and aborts immediately once `bytes > limit`.
 */
function measureObjectBytes(root: unknown, limit: number): MeasureStatus {
  const active = new Set<object>();
  let bytes = 0;

  const walk = (value: unknown, depth: number): "ok" | "payload_too_large" | "circular_reference" => {
    if (depth > MAX_OBJECT_MEASURE_DEPTH) return "payload_too_large";
    if (value === null || value === undefined) {
      bytes += 4;
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (typeof value === "boolean") {
      bytes += value ? 4 : 5;
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (typeof value === "number") {
      bytes += Number.isFinite(value) ? String(value).length : 4;
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (typeof value === "string") {
      bytes += jsonEscapedStringBytes(value, limit - bytes);
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (typeof value !== "object") {
      bytes += 4;
      return bytes > limit ? "payload_too_large" : "ok";
    }
    if (active.has(value)) return "circular_reference";
    active.add(value);
    if (Array.isArray(value)) {
      bytes += 2;
      if (bytes > limit) {
        active.delete(value);
        return "payload_too_large";
      }
      for (let i = 0; i < value.length; i++) {
        if (i > 0) bytes += 1;
        if (bytes > limit) {
          active.delete(value);
          return "payload_too_large";
        }
        const status = walk(value[i], depth + 1);
        if (status !== "ok") {
          active.delete(value);
          return status;
        }
      }
    } else {
      bytes += 2;
      if (bytes > limit) {
        active.delete(value);
        return "payload_too_large";
      }
      const keys = Object.keys(value as Record<string, unknown>);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (i > 0) bytes += 1;
        if (bytes > limit) {
          active.delete(value);
          return "payload_too_large";
        }
        bytes += jsonEscapedStringBytes(k, limit - bytes) + 1;
        if (bytes > limit) {
          active.delete(value);
          return "payload_too_large";
        }
        const status = walk((value as Record<string, unknown>)[k], depth + 1);
        if (status !== "ok") {
          active.delete(value);
          return status;
        }
      }
    }
    active.delete(value);
    return bytes > limit ? "payload_too_large" : "ok";
  };

  const status = walk(root, 0);
  return status === "ok" ? { ok: true, bytes } : { ok: false, reason: status };
}

function readTopLevelFallback(obj: unknown, rawStringFallback: string): string {
  if (isPlainObject(obj)) {
    const fb = own(obj, "fallbackText");
    if (typeof fb === "string" && fb.trim() !== "") return sanitizeFallbackText(fb);
    const title = own(obj, "title");
    if (typeof title === "string" && title.trim() !== "") return sanitizeFallbackText(title, MAX_SHORT_TEXT_LENGTH);
    const payload = own(obj, "payload");
    if (isPlainObject(payload)) {
      const payloadFb = own(payload, "fallbackText");
      if (typeof payloadFb === "string" && payloadFb.trim() !== "") return sanitizeFallbackText(payloadFb);
      const payloadTitle = own(payload, "title");
      if (typeof payloadTitle === "string" && payloadTitle.trim() !== "") {
        return sanitizeFallbackText(payloadTitle, MAX_SHORT_TEXT_LENGTH);
      }
    }
  }
  return rawStringFallback;
}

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
  options: { readonly nonNegative?: boolean; readonly safeChartNumber?: boolean } = {},
): UiNumericSpec {
  if (typeof raw === "number") {
    const num = normalizeZero(readFiniteNumber(raw, reason));
    if (options.safeChartNumber) {
      if (!isSafeChartNumber(num)) fail(reason);
    } else if (Math.abs(num) > UI_BLOCK_CHART_MAX_ABS) {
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
        layout.width > UI_FLOWCHART_MAX_CANVAS_WIDTH ||
        layout.height > UI_FLOWCHART_MAX_CANVAS_HEIGHT ||
        !isValidUiFlowchartLayout(layout, nodes, edges)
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

    default:
      fail("unsupported_node_type");
  }
}

// ---------- Precompiled Template Scanner & Evaluator ----------

type RawTemplateToken =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "expr"; readonly raw: string; readonly inner: string };

/**
 * Scans `{{ ... }}` placeholders while respecting quoted string literals and nested `{ ... }` object braces
 * so expressions like `{{ { a: 1 }.a }}` or `{{ "}}" }}` never terminate prematurely.
 */
function scanTemplateTokens(template: string): RawTemplateToken[] {
  const out: RawTemplateToken[] = [];
  const len = template.length;
  let textStart = 0;
  let i = 0;

  while (i < len) {
    if (template.charCodeAt(i) === 0x7b && i + 1 < len && template.charCodeAt(i + 1) === 0x7b) {
      let j = i + 2;
      let braceDepth = 0;
      let quote: number | null = null;
      let closeIdx = -1;

      while (j < len) {
        const c = template.charCodeAt(j);
        if (quote !== null) {
          if (c === 0x5c) {
            j += 2;
            continue;
          }
          if (c === quote) quote = null;
          j += 1;
          continue;
        }
        if (c === 0x22 || c === 0x27) {
          quote = c;
          j += 1;
          continue;
        }
        if (c === 0x7b) {
          braceDepth += 1;
          j += 1;
          continue;
        }
        if (c === 0x7d) {
          if (braceDepth === 0 && j + 1 < len && template.charCodeAt(j + 1) === 0x7d) {
            closeIdx = j;
            break;
          }
          if (braceDepth > 0) braceDepth -= 1;
          j += 1;
          continue;
        }
        j += 1;
      }

      if (closeIdx !== -1) {
        if (i > textStart) {
          out.push({ kind: "text", value: template.slice(textStart, i) });
        }
        out.push({
          kind: "expr",
          raw: template.slice(i, closeIdx + 2),
          inner: template.slice(i + 2, closeIdx),
        });
        i = closeIdx + 2;
        textStart = i;
        continue;
      }
      // Unclosed `{{`: treat the rest as literal text.
      break;
    }
    i += 1;
  }

  if (textStart < len) {
    out.push({ kind: "text", value: template.slice(textStart) });
  }
  return out;
}

/**
 * Compiles a template string containing `{{stateKey}}` and/or safe `{{expr}}` placeholders into a
 * zero-reparse `CompiledUiTemplate`. Enforces the exact same part-count and placeholder-length caps
 * checked by `isValidPrecompiledUiEntry` (S4).
 */
export function compileUiTemplate(template: string, knownKeys?: ReadonlySet<string>): UiTemplateCompileResult {
  if (typeof template !== "string" || !isWellFormedUnicode(template) || template.length > MAX_TEXT_LENGTH) {
    return { ok: false, reason: "invalid_template" };
  }
  if (!template.includes("{{")) {
    return {
      ok: true,
      template: { parts: template === "" ? [] : [{ kind: "text", value: template }] },
    };
  }
  const tokens = scanTemplateTokens(template);
  const parts: UiTemplatePart[] = [];
  const pushPart = (part: UiTemplatePart): boolean => {
    if (parts.length >= UI_BLOCK_MAX_TEMPLATE_PARTS) return false;
    parts.push(part);
    return true;
  };
  for (const tok of tokens) {
    if (tok.kind === "text") {
      if (!pushPart(tok)) return { ok: false, reason: "max_template_parts_exceeded" };
      continue;
    }
    const trimmed = tok.inner.trim();
    if (trimmed === "") {
      if (!pushPart({ kind: "text", value: tok.raw })) return { ok: false, reason: "max_template_parts_exceeded" };
      continue;
    }
    if (knownKeys?.has(trimmed) && isSafeUiKey(trimmed)) {
      if (tok.raw.length > MAX_TEMPLATE_KEY_RAW_LEN) return { ok: false, reason: "template_placeholder_too_long" };
      if (!pushPart({ kind: "key", key: trimmed, raw: tok.raw })) {
        return { ok: false, reason: "max_template_parts_exceeded" };
      }
      continue;
    }
    if (SIMPLE_IDENT_RE.test(trimmed) && isSafeUiKey(trimmed) && !isReservedUiExprIdentifier(trimmed)) {
      if (tok.raw.length > MAX_TEMPLATE_KEY_RAW_LEN) return { ok: false, reason: "template_placeholder_too_long" };
      if (!pushPart({ kind: "key", key: trimmed, raw: tok.raw })) {
        return { ok: false, reason: "max_template_parts_exceeded" };
      }
      continue;
    }
    if (tok.raw.length > MAX_TEMPLATE_EXPR_RAW_LEN) return { ok: false, reason: "template_placeholder_too_long" };
    const exprRes = compileUiExpression(trimmed);
    if (!exprRes.ok) return { ok: false, reason: exprRes.reason };
    if (!pushPart({ kind: "expr", source: trimmed, ast: exprRes.ast, raw: tok.raw })) {
      return { ok: false, reason: "max_template_parts_exceeded" };
    }
  }
  return { ok: true, template: { parts } };
}

function compileUiTemplateLenient(template: string, knownKeys?: ReadonlySet<string>): CompiledUiTemplate {
  const tokens = scanTemplateTokens(template);
  const parts: UiTemplatePart[] = [];
  for (const tok of tokens) {
    if (tok.kind === "text") {
      parts.push(tok);
      continue;
    }
    const trimmed = tok.inner.trim();
    if (trimmed === "") {
      parts.push({ kind: "text", value: tok.raw });
      continue;
    }
    if (knownKeys?.has(trimmed) && isSafeUiKey(trimmed)) {
      parts.push({ kind: "key", key: trimmed, raw: tok.raw });
      continue;
    }
    if (SIMPLE_IDENT_RE.test(trimmed) && isSafeUiKey(trimmed) && !isReservedUiExprIdentifier(trimmed)) {
      parts.push({ kind: "key", key: trimmed, raw: tok.raw });
      continue;
    }
    const exprRes = compileUiExpression(trimmed);
    if (exprRes.ok) {
      parts.push({ kind: "expr", source: trimmed, ast: exprRes.ast, raw: tok.raw });
    } else {
      parts.push({ kind: "text", value: tok.raw });
    }
  }
  return { parts };
}

function formatTemplateValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(normalizeZero(value));
  return "";
}

export interface EvaluateUiTemplateOptions extends EvaluateUiExpressionOptions {
  readonly maxLength?: number;
}

export interface InterpolateUiTemplateOptions extends EvaluateUiTemplateOptions {
  readonly compiledTemplates?: Readonly<Record<string, CompiledUiTemplate>>;
}

/**
 * Evaluates a precompiled `CompiledUiTemplate` against `scope` (state + computed) with zero re-tokenizing
 * and strict output length bounding.
 */
export function evaluateUiTemplate(
  compiled: CompiledUiTemplate,
  scope: Readonly<Record<string, unknown>>,
  options?: EvaluateUiTemplateOptions,
): string {
  const hasScope = typeof scope === "object" && scope !== null;
  const maxLen = Math.max(
    1,
    Math.min(
      UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
      options?.maxLength !== undefined && Number.isFinite(options.maxLength)
        ? Math.floor(options.maxLength)
        : UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
    ),
  );

  let out = "";
  for (const part of compiled.parts) {
    let chunk: string;
    if (part.kind === "text") {
      chunk = part.value;
    } else if (part.kind === "key") {
      if (hasScope && isSafeUiKey(part.key) && Object.hasOwn(scope, part.key)) {
        chunk = formatTemplateValue(scope[part.key]);
      } else {
        chunk = part.raw;
      }
    } else {
      const res = evaluateUiExpression(part.ast, hasScope ? scope : {}, options);
      chunk = res.ok ? formatTemplateValue(res.value) : "";
    }
    if (out.length + chunk.length > maxLen) {
      return cutSafeText(out + chunk, maxLen);
    }
    out += chunk;
  }
  return out;
}

/** Deterministic traversal over every template-eligible string field in a UI block document. */
function visitDocTemplateStrings(doc: Pick<CompiledUiBlock, "title" | "root">, visit: (value: string) => void): void {
  const emit = (value: string | undefined) => {
    if (value !== undefined && value.length > 0) visit(value);
  };
  const emitColorTemplate = (spec: UiColorSpec | undefined) => {
    if (typeof spec === "string" && hasTemplatePlaceholder(spec)) visit(spec);
  };
  const emitStyleTemplates = (style: UiStyleOverride | undefined) => {
    if (!style) return;
    emitColorTemplate(style.background);
    emitColorTemplate(style.color);
    emitColorTemplate(style.borderColor);
  };
  emit(doc.title);
  const walk = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
        emitStyleTemplates(node.style);
        for (const child of node.children) walk(child);
        break;
      case "card":
        emit(node.title);
        emit(node.subtitle);
        emitStyleTemplates(node.style);
        for (const child of node.children) walk(child);
        break;
      case "divider":
        emit(node.label);
        break;
      case "metric":
        emit(node.label);
        emit(node.value);
        emit(node.delta);
        emitStyleTemplates(node.style);
        break;
      case "callout":
        emit(node.title);
        emit(node.text);
        break;
      case "text":
        emit(node.content);
        emitStyleTemplates(node.style);
        break;
      case "progress":
        emit(node.label);
        emit(node.valueText);
        emitColorTemplate(node.color);
        emitStyleTemplates(node.style);
        break;
      case "badge":
        emit(node.label);
        emitColorTemplate(node.color);
        emitStyleTemplates(node.style);
        break;
      case "taskList":
        emit(node.title);
        for (const item of node.items) {
          emit(item.label);
          emit(item.detail);
        }
        break;
      case "table":
        for (const col of node.columns) emit(col);
        for (const row of node.rows) {
          for (const cell of row) {
            if (typeof cell === "string") emit(cell);
          }
        }
        break;
      case "tabs":
        for (const item of node.items) {
          emit(item.label);
          for (const child of item.children) walk(child);
        }
        break;
      case "toggle":
        emit(node.label);
        emit(node.description);
        break;
      case "slider":
        emit(node.label);
        emit(node.unit);
        break;
      case "choice":
        emit(node.label);
        for (const opt of node.options) emit(opt.label);
        break;
      case "radioGroup":
        emit(node.label);
        for (const opt of node.options) {
          emit(opt.label);
          emit(opt.description);
        }
        break;
      case "button":
        emit(node.label);
        if (node.action.kind === "submit") emit(node.action.message);
        break;
      case "fileRef":
        emit(node.label);
        emit(node.detail);
        break;
      case "chart":
        emit(node.title);
        if (node.kind === "arc") {
          emit(node.valueLabel);
          emit(node.subtitle);
          emitColorTemplate(node.color);
        } else if (node.kind === "sankey") {
          for (const n of node.nodes) emit(n.label);
        } else if (node.kind === "treemap") {
          for (const item of node.items) emit(item.label);
        } else {
          for (const s of node.series) emit(s.label);
        }
        break;
      case "flowchart":
        emit(node.title);
        for (const n of node.nodes) {
          emit(n.label);
          emit(n.subtitle);
        }
        for (const e of node.edges) emit(e.label);
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  walk(doc.root);
}

function hasFailedComputedDep(ast: UiExprNode, failedComputed: ReadonlySet<string>): boolean {
  if (failedComputed.size === 0) return false;
  for (const dep of collectUiExpressionComputedDeps(ast)) {
    if (failedComputed.has(dep)) return true;
  }
  return false;
}

function evaluateUiDocumentScopeWithBudget(
  doc: Pick<CompiledUiBlock, "computed" | "computedOrder">,
  state: Readonly<Record<string, unknown>>,
  budget: UiEvalBudget,
): { readonly scope: UiScopeRecord; readonly failedComputed: Set<string> } {
  const scope: UiScopeRecord = {};
  const failedComputed = new Set<string>();
  if (typeof state === "object" && state !== null) {
    for (const key of Object.keys(state)) {
      if (!isSafeUiKey(key)) continue;
      const val = state[key];
      if (typeof val === "string" || typeof val === "boolean" || val === null) {
        scope[key] = val;
      } else if (typeof val === "number" && Number.isFinite(val)) {
        scope[key] = normalizeZero(val);
      }
    }
  }
  if (!doc.computed || !doc.computedOrder || doc.computedOrder.length === 0) {
    return { scope, failedComputed };
  }
  for (const key of doc.computedOrder) {
    if (!isSafeUiKey(key) || !Object.hasOwn(doc.computed, key)) continue;
    if (budget.exceeded) {
      failedComputed.add(key);
      scope[key] = null;
      continue;
    }
    const entry = doc.computed[key]!;
    if (hasFailedComputedDep(entry.ast, failedComputed)) {
      failedComputed.add(key);
      scope[key] = null;
      continue;
    }
    const res = evaluateUiExpression(entry.ast, scope, { state, budget });
    if (budget.exceeded || !res.ok) {
      failedComputed.add(key);
      scope[key] = null;
      continue;
    }
    scope[key] = res.value;
  }
  return { scope, failedComputed };
}

/**
 * Evaluates a compiled document's `state` + topological `computed` expressions into a single flat scope
 * using a shared `UiEvalBudget`. Individual `computed` failures are isolated as `null` and propagate to
 * dependent `computed` entries without wasting budget.
 */
export function evaluateUiDocumentScope(
  doc: Pick<CompiledUiBlock, "computed" | "computedOrder">,
  state: Readonly<Record<string, unknown>>,
): UiScopeRecord {
  return evaluateUiDocumentScopeWithBudget(doc, state, createUiEvalBudget()).scope;
}

/** Deterministic traversal over every `{ expr, ast }` `visibleWhen` and `button.disabledWhen` condition in `root`. */
function visitDocExprConditions(root: UiBlockNode, visit: (cond: UiBlockExprCondition) => void): void {
  const walk = (node: UiBlockNode) => {
    if (node.visibleWhen && "expr" in node.visibleWhen) {
      visit(node.visibleWhen);
    }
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
        if (node.disabledWhen && "expr" in node.disabledWhen) {
          visit(node.disabledWhen);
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
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  walk(root);
}

/** Deterministic traversal over every render-time `{ expr, ast }` value binding (dynamic colors, progress/arc values). */
function visitDocExprRefs(root: UiBlockNode, visit: (ref: UiCompiledExprRef) => void): void {
  const emitColor = (spec: UiColorSpec | undefined) => {
    if (spec !== undefined && typeof spec !== "string") visit(spec);
  };
  const emitNumeric = (spec: UiNumericSpec | undefined) => {
    if (spec !== undefined && typeof spec !== "number") visit(spec);
  };
  const emitStyle = (style: UiStyleOverride | undefined) => {
    if (!style) return;
    emitColor(style.background);
    emitColor(style.color);
    emitColor(style.borderColor);
  };

  const walk = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        emitStyle(node.style);
        for (const child of node.children) walk(child);
        break;
      case "metric":
      case "text":
        emitStyle(node.style);
        break;
      case "progress":
        emitNumeric(node.value);
        emitColor(node.color);
        emitStyle(node.style);
        break;
      case "badge":
        emitColor(node.color);
        emitStyle(node.style);
        break;
      case "tabs":
        for (const item of node.items) {
          for (const child of item.children) walk(child);
        }
        break;
      case "chart":
        if (node.kind === "arc") {
          emitNumeric(node.value);
          emitColor(node.color);
        }
        break;
      case "divider":
      case "callout":
      case "taskList":
      case "table":
      case "toggle":
      case "slider":
      case "choice":
      case "radioGroup":
      case "button":
      case "fileRef":
      case "flowchart":
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  walk(root);
}

const INTERACTIVE_NODE_TYPES = new Set<UiBlockNode["type"]>([
  "button",
  "fileRef",
  "toggle",
  "slider",
  "choice",
  "radioGroup",
  "tabs",
]);

/**
 * Shared cumulative effective-opacity verifier (M3): walks from root multiplying `node.style?.opacity ?? 1`,
 * ensuring no interactive node (`button`, `fileRef`, `toggle`, `slider`, `choice`, `radioGroup`, `tabs`)
 * becomes clickjacking-invisible (`effectiveOpacity < 0.05 - 1e-12`). Recurses into all `tabs` branches.
 */
function hasValidInteractiveOpacity(root: UiBlockNode): boolean {
  const walk = (node: UiBlockNode, parentOpacity: number): boolean => {
    const ownOpacity = "style" in node && node.style?.opacity !== undefined ? node.style.opacity : 1;
    const effectiveOpacity = parentOpacity * ownOpacity;

    if (
      INTERACTIVE_NODE_TYPES.has(node.type) &&
      effectiveOpacity < UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY - UI_OPACITY_EPSILON
    ) {
      return false;
    }

    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        for (const child of node.children) {
          if (!walk(child, effectiveOpacity)) return false;
        }
        return true;
      case "tabs":
        for (const item of node.items) {
          for (const child of item.children) {
            if (!walk(child, effectiveOpacity)) return false;
          }
        }
        return true;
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
      case "button":
      case "fileRef":
      case "chart":
      case "flowchart":
        return true;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  return walk(root, 1);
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
 * Evaluates one immutable `(doc, state)` render snapshot under a single shared `UiEvalBudget` (M1 + M2 + M3 + MF-2):
 * 1. Computes `computed` fields in topological order (isolating individual failures/budget exhaustion as `null`);
 * 2. Evaluates each unique `visibleWhen.expr` and `button.disabledWhen.expr` ONCE into `conditions`
 *    (`boolean` on success, `null` on evaluation failure or budget exhaustion so callers can fail-closed);
 * 3. Evaluates each unique dynamic expression binding (style colors, progress/arc values) ONCE into `exprValues`;
 * 4. Counts deterministic static references of every template in `doc` (including style templates and
 *    `button.action.message`) and evaluates each unique template ONCE under the 32,768 chars output budget.
 */
export function evaluateUiDocumentRender(
  doc: Pick<CompiledUiBlock, "title" | "root" | "computed" | "computedOrder" | "compiledTemplates">,
  state: Readonly<Record<string, unknown>>,
): UiDocumentRenderSnapshot {
  const budget = createUiEvalBudget();
  const { scope, failedComputed } = evaluateUiDocumentScopeWithBudget(doc, state, budget);

  const uniqueConditions = new Map<string, UiExprNode>();
  visitDocExprConditions(doc.root, (cond) => {
    if (!uniqueConditions.has(cond.expr)) {
      uniqueConditions.set(cond.expr, cond.ast);
    }
  });

  const conditions = new Map<string, boolean | null>();
  let budgetExceeded = budget.exceeded;

  for (const [expr, ast] of uniqueConditions) {
    if (budget.exceeded) {
      budgetExceeded = true;
      conditions.set(expr, null);
      continue;
    }
    if (hasFailedComputedDep(ast, failedComputed)) {
      conditions.set(expr, null);
      continue;
    }
    const res = evaluateUiExpression(ast, scope, { state, budget });
    if (budget.exceeded) {
      budgetExceeded = true;
      conditions.set(expr, null);
      continue;
    }
    if (!res.ok) {
      conditions.set(expr, null);
      continue;
    }
    conditions.set(expr, res.value !== null && res.value !== false && res.value !== 0 && res.value !== "");
  }

  const uniqueExprRefs = new Map<string, UiExprNode>();
  visitDocExprRefs(doc.root, (ref) => {
    if (!uniqueExprRefs.has(ref.expr)) {
      uniqueExprRefs.set(ref.expr, ref.ast);
    }
  });

  const exprValues = new Map<string, UiExprValue>();
  for (const [expr, ast] of uniqueExprRefs) {
    if (budget.exceeded) {
      budgetExceeded = true;
      exprValues.set(expr, null);
      continue;
    }
    const res = evaluateUiExpression(ast, scope, { state, budget });
    if (budget.exceeded) {
      budgetExceeded = true;
      exprValues.set(expr, null);
      continue;
    }
    exprValues.set(expr, res.ok ? res.value : null);
  }

  const refCounts = new Map<string, number>();
  let plainChars = 0;
  visitDocTemplateStrings(doc, (value) => {
    if (value.includes("{{")) {
      refCounts.set(value, (refCounts.get(value) ?? 0) + 1);
    } else {
      plainChars += value.length;
    }
  });

  const templates = new Map<string, string>();
  let remainingChars = Math.max(0, UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS - plainChars);
  if (plainChars > UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS) budgetExceeded = true;

  const knownKeys = new Set(Object.keys(scope).filter((k) => isSafeUiKey(k)));

  for (const [rawTemplate, refCount] of refCounts) {
    if (budget.exceeded) {
      budgetExceeded = true;
      templates.set(rawTemplate, "");
      continue;
    }
    const compiled =
      doc.compiledTemplates && Object.hasOwn(doc.compiledTemplates, rawTemplate)
        ? doc.compiledTemplates[rawTemplate]!
        : compileUiTemplateLenient(rawTemplate, knownKeys);

    const rendered = evaluateUiTemplate(compiled, scope, {
      state,
      budget,
      maxLength: UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
    });
    if (budget.exceeded) budgetExceeded = true;

    const totalCost = rendered.length * refCount;
    if (totalCost <= remainingChars) {
      templates.set(rawTemplate, rendered);
      remainingChars -= totalCost;
    } else {
      budgetExceeded = true;
      const maxPerInstance = Math.min(UI_BLOCK_MAX_INTERPOLATED_STRING_LEN, Math.floor(remainingChars / refCount));
      const truncated = maxPerInstance > 0 ? cutSafeText(rendered, maxPerInstance) : "";
      templates.set(rawTemplate, truncated);
      remainingChars = Math.max(0, remainingChars - truncated.length * refCount);
    }
  }

  return { scope, failedComputed, templates, conditions, exprValues, budgetExceeded };
}

interface InternalSliderConstraint {
  readonly min: number;
  readonly max: number;
  readonly step?: number;
}

interface InternalControlConstraints {
  readonly sliders: Map<string, InternalSliderConstraint[]>;
  readonly allowedStrings: Map<string, Set<string>>;
}

function collectControlConstraints(root: UiBlockNode | undefined): InternalControlConstraints | null {
  if (!root) return null;
  const sliders = new Map<string, InternalSliderConstraint[]>();
  const allowedStrings = new Map<string, Set<string>>();

  const intersectAllowed = (key: string, ids: readonly string[]) => {
    const incoming = new Set(ids);
    const existing = allowedStrings.get(key);
    if (!existing) {
      allowedStrings.set(key, incoming);
      return;
    }
    const merged = new Set<string>();
    for (const id of existing) {
      if (incoming.has(id)) merged.add(id);
    }
    allowedStrings.set(key, merged);
  };

  const walk = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        for (const child of node.children) walk(child);
        break;
      case "tabs":
        if (isSafeUiKey(node.stateKey)) {
          intersectAllowed(
            node.stateKey,
            node.items.map((item) => item.id),
          );
        }
        for (const item of node.items) {
          for (const child of item.children) walk(child);
        }
        break;
      case "choice":
      case "radioGroup":
        if (isSafeUiKey(node.stateKey)) {
          intersectAllowed(
            node.stateKey,
            node.options.map((opt) => opt.id),
          );
        }
        break;
      case "slider":
        if (isSafeUiKey(node.stateKey)) {
          let list = sliders.get(node.stateKey);
          if (!list) {
            list = [];
            sliders.set(node.stateKey, list);
          }
          list.push({
            min: node.min,
            max: node.max,
            ...(node.step !== undefined ? { step: node.step } : {}),
          });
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
      case "button":
      case "fileRef":
      case "chart":
      case "flowchart":
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  walk(root);
  return sliders.size > 0 || allowedStrings.size > 0 ? { sliders, allowedStrings } : null;
}

/**
 * O(1) snapshot condition reader with fail-closed semantics (M1):
 * - `mode === "visible"`: unconditional -> `true`; `{ expr }` hitting `null` or missing -> `false` (hidden).
 * - `mode === "disabled"`: unconditional -> `false`; `{ expr }` hitting `null` or missing -> `true` (disabled).
 * - `{ stateKey, equals }`: fails closed if `stateKey` is in `snapshot.failedComputed` (`false` for visible,
 *   `true` for disabled); otherwise compares against `snapshot.scope` via `evaluateUiCondition`.
 */
export function evaluateUiSnapshotCondition(
  condition: UiBlockCondition | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "conditions"> &
    Partial<Pick<UiDocumentRenderSnapshot, "failedComputed">>,
  mode: UiSnapshotConditionMode,
): boolean {
  if (!condition) return mode === "visible";
  if ("expr" in condition) {
    const val = snapshot.conditions.get(condition.expr);
    if (val === true || val === false) return val;
    return mode === "disabled";
  }
  if (snapshot.failedComputed?.has(condition.stateKey)) {
    return mode === "disabled";
  }
  return evaluateUiCondition(condition, snapshot.scope);
}

/**
 * Pure button `set_state` evaluator sharing a single `UiEvalBudget` across `computed` scope and all
 * update expressions. Only updates keys declared in `doc.initialState` (and never `doc.computed`),
 * enforces primitive types & slider/choice domain constraints when `doc.root` is present, and aborts
 * atomically (`{}`) if the budget is exhausted (M6).
 */
export function evaluateUiButtonUpdates(
  action: UiButtonAction,
  doc: Pick<CompiledUiBlock, "initialState" | "computed" | "computedOrder"> & Partial<Pick<CompiledUiBlock, "root">>,
  state: Readonly<Record<string, unknown>>,
  options?: { readonly budget?: UiEvalBudget },
): UiStateRecord {
  if (!action || action.kind !== "set_state") return {};
  const budget = options?.budget ?? createUiEvalBudget();
  const { scope } = evaluateUiDocumentScopeWithBudget(doc, state, budget);
  if (budget.exceeded) return {};

  const constraints = collectControlConstraints(doc.root);
  const keys = Object.keys(action.updates).slice(0, UI_BLOCK_MAX_BUTTON_UPDATES);
  const next: UiStateRecord = {};

  for (const key of keys) {
    if (!isSafeUiKey(key)) continue;
    if (!doc.initialState || !Object.hasOwn(doc.initialState, key)) continue;
    if (doc.computed && Object.hasOwn(doc.computed, key)) continue;
    const entry = action.updates[key];
    if (entry === undefined) continue;

    let rawVal: unknown;
    if (typeof entry === "object" && entry !== null && "ast" in entry) {
      const res = evaluateUiExpression(entry.ast, scope, { state, budget });
      if (budget.exceeded) return {};
      if (!res.ok) continue;
      rawVal = res.value;
    } else {
      rawVal = entry;
    }

    if (!isValidStatePrimitive(rawVal)) continue;
    let resolved: UiStatePrimitive = typeof rawVal === "number" ? normalizeZero(rawVal) : rawVal;
    if (typeof resolved !== typeof doc.initialState[key]) continue;

    if (constraints) {
      if (typeof resolved === "number") {
        const sliderSpecs = constraints.sliders.get(key);
        if (sliderSpecs) {
          for (const spec of sliderSpecs) {
            resolved = snapSliderValue(resolved, spec.min, spec.max, spec.step);
          }
        }
      } else if (typeof resolved === "string") {
        const allowed = constraints.allowedStrings.get(key);
        if (allowed !== undefined && !allowed.has(resolved)) continue;
      }
    }

    next[key] = resolved;
  }

  return next;
}

export interface FormatUiButtonSubmitMessageOptions {
  /**
   * When `false`, returns `""` immediately if the rendered `action.message` template trims to empty,
   * never falling back to `payloadKeys` or `action.actionId`. Defaults to `true` for compatibility.
   */
  readonly allowEmptyFallback?: boolean;
}

/**
 * Pure button `submit` message formatter backed by a precomputed `UiDocumentRenderSnapshot`:
 * reads the rendered `action.message` template in O(1) from `snapshot.templates` (with a bounded fallback
 * if absent) and appends safe primitive `payloadKeys` summary lines when configured.
 */
export function formatUiButtonSubmitMessage(
  action: UiButtonSubmitAction,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "templates">,
  state?: Readonly<Record<string, unknown>>,
  options?: FormatUiButtonSubmitMessageOptions,
): string {
  const rawMessage = typeof action.message === "string" ? action.message : "";
  let base: string;
  if (rawMessage.includes("{{")) {
    const cached = snapshot.templates.get(rawMessage);
    base =
      cached !== undefined
        ? cached
        : interpolateUiTemplate(rawMessage, snapshot.scope, {
            ...(state ? { state } : {}),
            budget: createUiEvalBudget(),
            maxLength: UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
          });
  } else {
    base = rawMessage;
  }
  base = base.trim();
  if (base === "" && options?.allowEmptyFallback === false) {
    return "";
  }

  const payloadLines: string[] = [];
  if (Array.isArray(action.payloadKeys) && action.payloadKeys.length > 0) {
    const seen = new Set<string>();
    const hasState = typeof state === "object" && state !== null;
    for (const key of action.payloadKeys) {
      if (seen.size >= UI_BLOCK_MAX_BUTTON_PAYLOAD_KEYS) break;
      if (!isSafeUiKey(key) || seen.has(key)) continue;
      seen.add(key);

      let val: unknown;
      if (Object.hasOwn(snapshot.scope, key)) {
        val = snapshot.scope[key];
      } else if (hasState && Object.hasOwn(state, key)) {
        val = state[key];
      }

      if (typeof val === "string") {
        const flat = val.replace(/[\r\n]+/g, " ").trim();
        payloadLines.push(`- ${key}: ${flat}`);
      } else if (typeof val === "boolean") {
        payloadLines.push(`- ${key}: ${val ? "true" : "false"}`);
      } else if (typeof val === "number" && Number.isFinite(val)) {
        payloadLines.push(`- ${key}: ${String(normalizeZero(val))}`);
      }
    }
  }

  let combined: string;
  if (base !== "" && payloadLines.length > 0) {
    combined = `${base}\n\n${payloadLines.join("\n")}`;
  } else if (base !== "") {
    combined = base;
  } else if (payloadLines.length > 0) {
    combined = payloadLines.join("\n");
  } else {
    combined = isSafeUiKey(action.actionId) ? action.actionId : "";
  }

  return cutSafeText(combined, UI_BLOCK_MAX_INTERPOLATED_STRING_LEN);
}

/**
 * Strict button `submit` message formatter: returns `""` immediately whenever the rendered `action.message`
 * template trims to empty (never falling back to `payloadKeys` or `action.actionId`).
 */
export function formatUiButtonSubmitMessageStrict(
  action: UiButtonSubmitAction,
  snapshot: Pick<UiDocumentRenderSnapshot, "scope" | "templates">,
  state?: Readonly<Record<string, unknown>>,
): string {
  return formatUiButtonSubmitMessage(action, snapshot, state, { allowEmptyFallback: false });
}

function collectStateKeyMaxLengths(
  root: UiBlockNode,
  initialState: Readonly<UiStateRecord>,
  initialScope: Readonly<UiScopeRecord>,
): Map<string, number> {
  const maxKeyLen = new Map<string, number>();
  const bumpKey = (key: string, len: number) => {
    const prev = maxKeyLen.get(key) ?? 0;
    if (len > prev) maxKeyLen.set(key, len);
  };
  for (const [k, v] of Object.entries(initialState)) {
    bumpKey(k, String(v).length);
  }
  const collectStateBounds = (node: UiBlockNode) => {
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
      case "card":
        for (const child of node.children) collectStateBounds(child);
        break;
      case "tabs":
        for (const item of node.items) {
          bumpKey(node.stateKey, item.id.length);
          for (const child of item.children) collectStateBounds(child);
        }
        break;
      case "toggle":
        bumpKey(node.stateKey, 5); // "false"
        break;
      case "slider":
        bumpKey(node.stateKey, MAX_SLIDER_FORMATTED_LEN);
        break;
      case "choice":
      case "radioGroup":
        for (const opt of node.options) bumpKey(node.stateKey, opt.id.length);
        break;
      case "button":
        if (node.action.kind === "set_state") {
          for (const [k, v] of Object.entries(node.action.updates)) {
            if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
              bumpKey(k, String(v).length);
            }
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
      case "fileRef":
      case "chart":
      case "flowchart":
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };
  collectStateBounds(root);
  for (const [k, v] of Object.entries(initialScope)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      bumpKey(k, String(v).length);
    }
  }
  return maxKeyLen;
}

/**
 * Shared static + initial-computed template expansion budget verifier used by both `compileUiBlock`
 * and `isValidPrecompiledUiEntry` (M2 + M3). Returns `false` when any template is missing or exceeds caps.
 */
function verifyCompiledTemplateExpansionBudget(
  doc: Pick<CompiledUiBlock, "title" | "root" | "initialState" | "computed" | "computedOrder" | "compiledTemplates">,
): boolean {
  const budget = createUiEvalBudget();
  const { scope: initialScope } = evaluateUiDocumentScopeWithBudget(doc, doc.initialState, budget);
  const maxKeyLen = collectStateKeyMaxLengths(doc.root, doc.initialState, initialScope);
  const memoExpandedLen = new Map<string, number>();

  let totalChars = 0;
  let ok = true;

  visitDocTemplateStrings(doc, (value) => {
    if (!ok) return;
    let expandedLen = value.length;
    if (value.includes("{{")) {
      const cached = memoExpandedLen.get(value);
      if (cached !== undefined) {
        expandedLen = cached;
      } else {
        if (!doc.compiledTemplates || !Object.hasOwn(doc.compiledTemplates, value)) {
          ok = false;
          return;
        }
        const compiled = doc.compiledTemplates[value]!;
        let staticLen = 0;
        for (const part of compiled.parts) {
          if (part.kind === "text") {
            staticLen += part.value.length;
          } else if (part.kind === "key") {
            const worst = maxKeyLen.get(part.key);
            staticLen += worst !== undefined ? Math.max(worst, part.raw.length) : part.raw.length;
          } else {
            staticLen += part.raw.length;
          }
          if (staticLen > UI_BLOCK_MAX_INTERPOLATED_STRING_LEN) {
            ok = false;
            return;
          }
        }
        let actualLen = 0;
        for (const part of compiled.parts) {
          if (part.kind === "text") {
            actualLen += part.value.length;
          } else if (part.kind === "key") {
            actualLen += Object.hasOwn(initialScope, part.key)
              ? formatTemplateValue(initialScope[part.key]).length
              : part.raw.length;
          } else {
            const evalRes = evaluateUiExpression(part.ast, initialScope, { state: doc.initialState, budget });
            actualLen += evalRes.ok ? formatTemplateValue(evalRes.value).length : 0;
          }
          if (actualLen > UI_BLOCK_MAX_INTERPOLATED_STRING_LEN) {
            ok = false;
            return;
          }
        }
        expandedLen = Math.max(staticLen, actualLen);
        memoExpandedLen.set(value, expandedLen);
      }
    }
    if (expandedLen > UI_BLOCK_MAX_INTERPOLATED_STRING_LEN) {
      ok = false;
      return;
    }
    totalChars += expandedLen;
    if (totalChars > UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS) {
      ok = false;
    }
  });

  return ok;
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

/**
 * Evaluates a declarative condition (`{ stateKey, equals }` or precompiled `{ expr, ast }`) against `scope`.
 * Zero `eval`; prototype keys never match.
 */
export function evaluateUiCondition(
  condition: UiBlockCondition | { readonly expr: string; readonly ast?: UiExprNode } | undefined,
  scope: Readonly<Record<string, unknown>>,
  options?: EvaluateUiExpressionOptions,
): boolean {
  if (!condition) return true;
  if ("expr" in condition) {
    let ast = condition.ast;
    if (!ast) {
      const compiled = compileUiExpression(condition.expr);
      if (!compiled.ok) return false;
      ast = compiled.ast;
    }
    const res = evaluateUiExpression(ast, scope, options);
    if (!res.ok) return false;
    return res.value !== null && res.value !== false && res.value !== 0 && res.value !== "";
  }
  if (!isSafeUiKey(condition.stateKey)) return false;
  if (typeof scope !== "object" || scope === null || !Object.hasOwn(scope, condition.stateKey)) return false;
  return scope[condition.stateKey] === condition.equals;
}

/**
 * Replaces `{{key}}` and safe `{{expr}}` placeholders against `scope` (state + computed).
 * Uses `options.compiledTemplates` when provided for zero-reparse evaluation; otherwise parses safely on demand.
 * Unknown simple keys and forbidden/prototype keys (`__proto__`, `constructor`, `toString`, …) are never leaked.
 */
export function interpolateUiTemplate(
  template: string,
  scope: Readonly<Record<string, unknown>>,
  options?: InterpolateUiTemplateOptions,
): string {
  if (!template.includes("{{")) return template;
  if (options?.compiledTemplates && Object.hasOwn(options.compiledTemplates, template)) {
    return evaluateUiTemplate(options.compiledTemplates[template]!, scope, options);
  }
  const hasScope = typeof scope === "object" && scope !== null;
  const knownKeys = hasScope ? new Set(Object.keys(scope).filter((k) => isSafeUiKey(k))) : undefined;
  const compiled = compileUiTemplateLenient(template, knownKeys);
  return evaluateUiTemplate(compiled, scope, options);
}

/**
 * Extracts initially visible text of a compiled UI block for `⌘F` search:
 * evaluates one shared render snapshot via `evaluateUiDocumentRender`, respects `visibleWhen`, traverses only
 * each `tabs` control's initially active tab (while keeping all tab bar labels), and applies `chart.filterByState`.
 */
export function extractUiBlockSearchText(doc: CompiledUiBlock): string {
  const render = evaluateUiDocumentRender(doc, doc.initialState);
  const { scope, templates } = render;
  const parts: string[] = [];
  const renderText = (value: string | undefined): string =>
    value === undefined ? "" : (value.includes("{{") ? (templates.get(value) ?? value) : value).trim();
  const push = (value: string | undefined) => {
    const rendered = renderText(value);
    if (rendered !== "") parts.push(rendered);
  };

  push(doc.title);

  const visit = (node: UiBlockNode) => {
    if (!evaluateUiSnapshotCondition(node.visibleWhen, render, "visible")) return;
    switch (node.type) {
      case "stack":
      case "grid":
      case "box":
        for (const child of node.children) visit(child);
        break;
      case "card":
        push(node.title);
        push(node.subtitle);
        for (const child of node.children) visit(child);
        break;
      case "divider":
        push(node.label);
        break;
      case "metric":
        push(node.label);
        push(node.value);
        push(node.delta);
        break;
      case "callout":
        push(node.title);
        push(node.text);
        break;
      case "text":
        push(node.content);
        break;
      case "progress": {
        push(node.label);
        const explicit = renderText(node.valueText);
        if (explicit !== "") {
          parts.push(explicit);
        } else {
          const resolved = resolveUiNumericValue(node.value, render);
          if (resolved !== undefined) parts.push(formatUiDefaultPercent(resolved, node.max));
        }
        break;
      }
      case "badge":
        push(node.label);
        break;
      case "taskList":
        push(node.title);
        for (const item of node.items) {
          push(item.label);
          push(item.detail);
        }
        break;
      case "table":
        for (const col of node.columns) push(col);
        for (const row of node.rows) {
          for (const cell of row) {
            if (cell !== null) push(String(cell));
          }
        }
        break;
      case "tabs": {
        for (const item of node.items) push(item.label);
        const rawActive = Object.hasOwn(scope, node.stateKey) ? scope[node.stateKey] : undefined;
        const active =
          (typeof rawActive === "string" ? node.items.find((item) => item.id === rawActive) : undefined) ??
          node.items[0];
        if (active) {
          for (const child of active.children) visit(child);
        }
        break;
      }
      case "toggle":
        push(node.label);
        push(node.description);
        break;
      case "slider":
        push(node.label);
        push(node.unit);
        break;
      case "choice":
        push(node.label);
        for (const opt of node.options) push(opt.label);
        break;
      case "radioGroup":
        push(node.label);
        for (const opt of node.options) {
          push(opt.label);
          push(opt.description);
        }
        break;
      case "button":
        push(node.label);
        break;
      case "fileRef":
        push(node.label);
        push(node.path);
        push(node.detail);
        break;
      case "chart": {
        push(node.title);
        if (node.kind === "arc") {
          const explicit = renderText(node.valueLabel);
          if (explicit !== "") {
            parts.push(explicit);
          } else {
            const plotability = checkUiChartPlotable(node, undefined, render);
            if (plotability.plotable && plotability.arcValue !== undefined && plotability.arcMax !== undefined) {
              parts.push(formatUiDefaultPercent(plotability.arcValue, plotability.arcMax));
            }
          }
          push(node.subtitle);
          break;
        }
        if (node.kind === "sankey") {
          for (const n of node.nodes) push(n.label);
          break;
        }
        if (node.kind === "treemap") {
          for (const item of node.items) push(item.label);
          break;
        }
        const visibleRows = filterUiChartData(node, scope);
        if (visibleRows.length === 0) break;
        if (node.kind !== "pie") {
          for (const s of node.series) push(s.label ?? s.key);
        }
        const seenLabels = new Set<string>();
        for (const datum of visibleRows) {
          const xVal = Object.hasOwn(datum, node.xKey) ? datum[node.xKey] : undefined;
          if (typeof xVal === "string") {
            const trimmed = xVal.trim();
            if (trimmed !== "" && !seenLabels.has(trimmed)) {
              seenLabels.add(trimmed);
              parts.push(trimmed);
            }
          }
        }
        break;
      }
      case "flowchart":
        push(node.title);
        for (const n of node.nodes) {
          push(n.label);
          push(n.subtitle);
        }
        for (const e of node.edges) push(e.label);
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  };

  visit(doc.root);
  const joined = parts.join(" ").replace(/\s+/g, " ").trim();
  return joined.length <= UI_BLOCK_MAX_SEARCH_TEXT_CHARS
    ? joined
    : cutSafeText(joined, UI_BLOCK_MAX_SEARCH_TEXT_CHARS).trimEnd();
}

// ---------- Shared O(N) CommonMark fence scanner & assistant initial visible search projection (M5/M6/M8) ----------

type ContainerFrame = { kind: "quote" } | { kind: "list"; indent: number };

interface OpenFence {
  depth: number;
  fenceChar: "`" | "~";
  fenceLen: number;
  fenceIndent: number;
  language: string | undefined;
  rawLines: string[];
  body: string[];
}

export type MarkdownFenceSegment =
  | { readonly kind: "text"; readonly raw: string }
  | {
      readonly kind: "fence";
      readonly rawLines: readonly string[];
      readonly language: string | undefined;
      readonly body: readonly string[];
      readonly closed: boolean;
    };

/** Zero-allocation cursor tracking logical offset, tab-expanded column, and split-tab virtual spaces within a line. */
interface LineCursor {
  idx: number;
  col: number;
  pendingSpaces: number;
}

function advanceSpaces(line: string, cur: LineCursor, maxCols: number): number {
  let consumed = 0;
  if (cur.pendingSpaces > 0) {
    const take = Math.min(cur.pendingSpaces, maxCols);
    cur.pendingSpaces -= take;
    cur.col += take;
    consumed += take;
  }
  const len = line.length;
  while (cur.idx < len && consumed < maxCols) {
    const ch = line.charCodeAt(cur.idx);
    if (ch === 0x20) {
      cur.idx += 1;
      cur.col += 1;
      consumed += 1;
    } else if (ch === 0x09) {
      const tabWidth = 4 - (cur.col % 4);
      if (consumed + tabWidth > maxCols) {
        const take = maxCols - consumed;
        cur.idx += 1;
        cur.col += take;
        cur.pendingSpaces = tabWidth - take;
        consumed = maxCols;
        break;
      }
      cur.idx += 1;
      cur.col += tabWidth;
      consumed += tabWidth;
    } else {
      break;
    }
  }
  return consumed;
}

function isBlankFromCursor(line: string, cur: LineCursor): boolean {
  for (let i = cur.idx; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09) return false;
  }
  return true;
}

function hasLeadingSpaceAt(line: string, cur: LineCursor): boolean {
  if (cur.pendingSpaces > 0) return true;
  if (cur.idx >= line.length) return false;
  const c = line.charCodeAt(cur.idx);
  return c === 0x20 || c === 0x09;
}

function materializeFromCursor(line: string, cur: LineCursor): string {
  if (cur.pendingSpaces === 0) return cur.idx === 0 ? line : line.slice(cur.idx);
  return " ".repeat(cur.pendingSpaces) + line.slice(cur.idx);
}

function tryConsumeQuoteMarker(line: string, cur: LineCursor): boolean {
  const savedIdx = cur.idx;
  const savedCol = cur.col;
  const savedPending = cur.pendingSpaces;

  advanceSpaces(line, cur, 3);
  if (cur.pendingSpaces === 0 && cur.idx < line.length && line.charCodeAt(cur.idx) === 0x3e /* '>' */) {
    cur.idx += 1;
    cur.col += 1;
    if (cur.idx < line.length) {
      const next = line.charCodeAt(cur.idx);
      if (next === 0x20) {
        cur.idx += 1;
        cur.col += 1;
      } else if (next === 0x09) {
        const tabWidth = 4 - (cur.col % 4);
        cur.idx += 1;
        cur.col += 1;
        cur.pendingSpaces = Math.max(0, tabWidth - 1);
      }
    }
    return true;
  }

  cur.idx = savedIdx;
  cur.col = savedCol;
  cur.pendingSpaces = savedPending;
  return false;
}

/**
 * O(1)-amortized thematic break check for `-`, `*`, `_`: caches the earliest disqualifying index
 * per marker character on the current line so nested list checks never re-scan the tail O(N) times.
 */
interface ThematicBreakCache {
  dashDisqualifier: number;
  starDisqualifier: number;
  underscoreDisqualifier: number;
}

function isThematicBreakAt(line: string, startIdx: number, cache: ThematicBreakCache): boolean {
  if (startIdx >= line.length) return false;
  const marker = line.charCodeAt(startIdx);
  if (marker !== 0x2d /* - */ && marker !== 0x2a /* * */ && marker !== 0x5f /* _ */) return false;

  const cachedDisq =
    marker === 0x2d ? cache.dashDisqualifier : marker === 0x2a ? cache.starDisqualifier : cache.underscoreDisqualifier;
  if (cachedDisq >= startIdx) return false;

  let count = 0;
  for (let i = startIdx; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === marker) {
      count += 1;
    } else if (c !== 0x20 && c !== 0x09) {
      if (marker === 0x2d) cache.dashDisqualifier = i;
      else if (marker === 0x2a) cache.starDisqualifier = i;
      else cache.underscoreDisqualifier = i;
      return false;
    }
  }
  return count >= 3;
}

function tryConsumeListMarker(
  line: string,
  cur: LineCursor,
  tbCache: ThematicBreakCache,
): { readonly indent: number } | null {
  const savedIdx = cur.idx;
  const savedCol = cur.col;
  const savedPending = cur.pendingSpaces;

  const leadConsumed = advanceSpaces(line, cur, 3);
  if (hasLeadingSpaceAt(line, cur) || cur.idx >= line.length) {
    cur.idx = savedIdx;
    cur.col = savedCol;
    cur.pendingSpaces = savedPending;
    return null;
  }

  const markerStartIdx = cur.idx;
  const ch = line.charCodeAt(markerStartIdx);
  let markerLen = 0;

  if (ch === 0x2d /* - */ || ch === 0x2a /* * */ || ch === 0x2b /* + */) {
    if ((ch === 0x2d || ch === 0x2a) && isThematicBreakAt(line, markerStartIdx, tbCache)) {
      cur.idx = savedIdx;
      cur.col = savedCol;
      cur.pendingSpaces = savedPending;
      return null;
    }
    markerLen = 1;
  } else if (ch >= 0x30 && ch <= 0x39) {
    let digits = 0;
    let p = markerStartIdx;
    while (p < line.length && digits < 9) {
      const dc = line.charCodeAt(p);
      if (dc >= 0x30 && dc <= 0x39) {
        digits += 1;
        p += 1;
      } else {
        break;
      }
    }
    if (p < line.length && (line.charCodeAt(p) === 0x2e /* . */ || line.charCodeAt(p) === 0x29) /* ) */) {
      markerLen = digits + 1;
    }
  }

  if (markerLen === 0) {
    cur.idx = savedIdx;
    cur.col = savedCol;
    cur.pendingSpaces = savedPending;
    return null;
  }

  const afterMarkerIdx = markerStartIdx + markerLen;
  if (afterMarkerIdx < line.length) {
    const afterChar = line.charCodeAt(afterMarkerIdx);
    if (afterChar !== 0x20 && afterChar !== 0x09) {
      cur.idx = savedIdx;
      cur.col = savedCol;
      cur.pendingSpaces = savedPending;
      return null;
    }
  }

  // Relative column within this container (matches original `lead.consumed + marker.length`).
  const markerEnd = leadConsumed + markerLen;
  cur.idx = afterMarkerIdx;
  cur.col += markerLen;

  let spacesCol = 0;
  let relCol = markerEnd;
  while (cur.idx < line.length) {
    const sc = line.charCodeAt(cur.idx);
    if (sc === 0x20) {
      spacesCol += 1;
      relCol += 1;
      cur.idx += 1;
      cur.col += 1;
    } else if (sc === 0x09) {
      const tabWidth = 4 - (relCol % 4);
      spacesCol += tabWidth;
      relCol += tabWidth;
      cur.idx += 1;
      cur.col += tabWidth;
    } else {
      break;
    }
  }

  if (cur.idx >= line.length) {
    return { indent: markerEnd + 1 };
  }
  if (spacesCol >= 5) {
    cur.pendingSpaces = spacesCol - 1;
    return { indent: markerEnd + 1 };
  }
  return { indent: markerEnd + spacesCol };
}

function matchFenceOpenerAt(
  line: string,
  cur: LineCursor,
): {
  fenceChar: "`" | "~";
  fenceLen: number;
  fenceIndent: number;
  language: string | undefined;
} | null {
  const probe: LineCursor = { idx: cur.idx, col: cur.col, pendingSpaces: cur.pendingSpaces };
  const leadConsumed = advanceSpaces(line, probe, 3);
  if (hasLeadingSpaceAt(line, probe) || probe.idx >= line.length) return null;

  const ch = line.charCodeAt(probe.idx);
  if (ch !== 0x60 /* ` */ && ch !== 0x7e /* ~ */) return null;
  let end = probe.idx;
  while (end < line.length && line.charCodeAt(end) === ch) end += 1;
  const fenceLen = end - probe.idx;
  if (fenceLen < 3) return null;

  const fenceChar: "`" | "~" = ch === 0x60 ? "`" : "~";
  // Backtick info strings cannot contain backticks (CommonMark).
  if (fenceChar === "`") {
    for (let i = end; i < line.length; i++) {
      if (line.charCodeAt(i) === 0x60) return null;
    }
  }

  // Trim and split language on ASCII spaces/tabs only (`[ \t]`) to match `markdown-rs` (M6).
  let infoStart = end;
  while (infoStart < line.length) {
    const c = line.charCodeAt(infoStart);
    if (c !== 0x20 && c !== 0x09) break;
    infoStart += 1;
  }
  let langEnd = infoStart;
  while (langEnd < line.length) {
    const c = line.charCodeAt(langEnd);
    if (c === 0x20 || c === 0x09) break;
    langEnd += 1;
  }
  const language = langEnd === infoStart ? undefined : line.slice(infoStart, langEnd);

  return {
    fenceChar,
    fenceLen,
    fenceIndent: leadConsumed,
    language,
  };
}

function isFenceCloserAt(line: string, cur: LineCursor, fenceChar: "`" | "~", fenceLen: number): boolean {
  const probe: LineCursor = { idx: cur.idx, col: cur.col, pendingSpaces: cur.pendingSpaces };
  advanceSpaces(line, probe, 3);
  if (hasLeadingSpaceAt(line, probe) || probe.idx >= line.length) return false;
  const targetCode = fenceChar === "`" ? 0x60 : 0x7e;
  let end = probe.idx;
  while (end < line.length && line.charCodeAt(end) === targetCode) end += 1;
  if (end - probe.idx < fenceLen) return false;
  for (let i = end; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09) return false;
  }
  return true;
}

/**
 * Splits Markdown into plain lines and CommonMark fenced code blocks (top-level, blockquotes, and lists)
 * in strict O(N) time with cursor advancement and `MAX_MARKDOWN_CONTAINER_DEPTH` container nesting cap (M5).
 */
export function scanMarkdownFences(text: string): MarkdownFenceSegment[] {
  // Normalize CRLF and standalone CR line endings identically to NSH `incremental.rs`.
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out: MarkdownFenceSegment[] = [];
  const stack: ContainerFrame[] = [];
  let openFence: OpenFence | null = null;

  const flushFence = (fence: OpenFence, closed: boolean) => {
    out.push({ kind: "fence", rawLines: fence.rawLines, language: fence.language, body: fence.body, closed });
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const cur: LineCursor = { idx: 0, col: 0, pendingSpaces: 0 };
    const tbCache: ThematicBreakCache = { dashDisqualifier: -1, starDisqualifier: -1, underscoreDisqualifier: -1 };
    let matched = 0;

    for (const frame of stack) {
      if (frame.kind === "quote") {
        if (!tryConsumeQuoteMarker(rawLine, cur)) break;
        matched += 1;
      } else {
        if (cur.pendingSpaces === 0 && isBlankFromCursor(rawLine, cur)) {
          cur.idx = rawLine.length;
          matched += 1;
        } else {
          const savedIdx = cur.idx;
          const savedCol = cur.col;
          const savedPending = cur.pendingSpaces;
          const consumed = advanceSpaces(rawLine, cur, frame.indent);
          if (consumed < frame.indent) {
            cur.idx = savedIdx;
            cur.col = savedCol;
            cur.pendingSpaces = savedPending;
            break;
          }
          matched += 1;
        }
      }
    }

    if (openFence !== null) {
      if (matched < openFence.depth) {
        flushFence(openFence, true);
        openFence = null;
        stack.length = matched;
      } else {
        openFence.rawLines.push(rawLine);
        if (isFenceCloserAt(rawLine, cur, openFence.fenceChar, openFence.fenceLen)) {
          flushFence(openFence, true);
          openFence = null;
        } else {
          advanceSpaces(rawLine, cur, openFence.fenceIndent);
          openFence.body.push(materializeFromCursor(rawLine, cur));
        }
        continue;
      }
    } else {
      stack.length = matched;
    }

    let containerOverflow = false;
    while (true) {
      if (tryConsumeQuoteMarker(rawLine, cur)) {
        if (stack.length >= MAX_MARKDOWN_CONTAINER_DEPTH) {
          containerOverflow = true;
          break;
        }
        stack.push({ kind: "quote" });
        continue;
      }
      const l = tryConsumeListMarker(rawLine, cur, tbCache);
      if (l !== null) {
        if (stack.length >= MAX_MARKDOWN_CONTAINER_DEPTH) {
          containerOverflow = true;
          break;
        }
        stack.push({ kind: "list", indent: l.indent });
        continue;
      }
      break;
    }

    if (containerOverflow) {
      stack.length = 0;
      out.push({ kind: "text", raw: rawLine });
      continue;
    }

    const opener = matchFenceOpenerAt(rawLine, cur);
    if (opener) {
      openFence = {
        depth: stack.length,
        fenceChar: opener.fenceChar,
        fenceLen: opener.fenceLen,
        fenceIndent: opener.fenceIndent,
        language: opener.language,
        rawLines: [rawLine],
        body: [],
      };
      continue;
    }

    out.push({ kind: "text", raw: rawLine });
  }

  if (openFence !== null) flushFence(openFence, false);
  return out;
}

/** Extracts only top-level `fallbackText` (or `title`) from a raw `suco-ui` fence string without full IR compilation. */
export function extractRawUiBlockFallbackText(raw: string): string {
  if (raw.length > UI_BLOCK_MAX_RAW_BYTES || utf8ByteLength(raw) > UI_BLOCK_MAX_RAW_BYTES) return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    return readTopLevelFallback(parsed, "");
  } catch {
    return "";
  }
}

export interface ProjectAssistantSearchTextOptions {
  readonly maxNativeBlocks?: number;
  readonly streaming?: boolean;
  readonly compile?: (input: string | unknown) => UiBlockCompileResult;
  /** Formats non-`suco-ui` fenced code blocks in the same single scan pass (e.g. applying client code-block folding). */
  readonly formatNonUiCodeFence?: (code: string, language: string) => string;
}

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
    for (const seg of scanMarkdownFences(text)) {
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

// ---------- Deterministic Pure-TS Fingerprints (M6, Zero Node Built-ins / QuickJS-safe) ----------

function hex8(n: number): string {
  return (n >>> 0).toString(16).padStart(8, "0");
}

/** Dual independent 32-bit FNV-1a / Murmur-style avalanche streamer (64-bit digest, zero allocations). */
function createDualHash() {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  let units = 0;

  const feedCode = (code: number) => {
    units += 1;
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + 0x9e3779b9;
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  };

  const feedStr = (s: string) => {
    units += s.length;
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= code + 0x9e3779b9;
      h2 = Math.imul(h2, 0x85ebca6b);
      h2 ^= h2 >>> 13;
    }
  };

  const finish = (prefix: "f" | "b"): string => {
    h1 ^= h1 >>> 16;
    h1 = Math.imul(h1, 0x7feb352d);
    h1 ^= h1 >>> 15;
    h2 ^= h2 >>> 16;
    h2 = Math.imul(h2, 0x846ca68b);
    h2 ^= h2 >>> 16;
    return `${prefix}:${units.toString(36)}:${hex8(h1)}${hex8(h2)}`;
  };

  return { feedCode, feedStr, finish };
}

/**
 * Computes a deterministic compact pure-TS fingerprint for a raw `suco-ui` fence body string
 * (matches between Host precompilation and QuickJS client verification without Node crypto).
 */
export function fingerprintUiFenceBody(raw: string): string {
  const hasher = createDualHash();
  hasher.feedStr(raw);
  return hasher.finish("f");
}

/**
 * Computes a deterministic compact pure-TS canonical fingerprint for a structured `suco.ui` envelope
 * (streaming sorted-key walk without `JSON.stringify`, cycle-safe, depth-bounded, QuickJS-safe).
 * Every scalar, key, array, and object writes an explicit type tag + length/end delimiter so adjacent
 * primitives, quotes, empty values, and nested structures never collide (MF-3).
 */
export function fingerprintUiBlockEnvelope(envelope: unknown): string {
  const hasher = createDualHash();
  const active = new Set<object>();
  type Frame =
    | { readonly kind: "val"; readonly value: unknown; readonly depth: number }
    | { readonly kind: "exit"; readonly obj: object; readonly close: string }
    | { readonly kind: "key"; readonly key: string };
  const stack: Frame[] = [{ kind: "val", value: envelope, depth: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "exit") {
      active.delete(frame.obj);
      hasher.feedStr(frame.close);
      continue;
    }
    if (frame.kind === "key") {
      hasher.feedCode(0x6b /* 'k' */);
      hasher.feedStr(String(frame.key.length));
      hasher.feedCode(0x3a /* ':' */);
      hasher.feedStr(frame.key);
      hasher.feedCode(0x3b /* ';' */);
      continue;
    }
    const { value, depth } = frame;
    if (value === null) {
      hasher.feedStr("z;");
    } else if (value === undefined) {
      hasher.feedStr("u;");
    } else if (typeof value === "boolean") {
      hasher.feedStr(value ? "b1;" : "b0;");
    } else if (typeof value === "number") {
      if (Number.isFinite(value)) {
        const numStr = String(normalizeZero(value));
        hasher.feedCode(0x6e /* 'n' */);
        hasher.feedStr(String(numStr.length));
        hasher.feedCode(0x3a /* ':' */);
        hasher.feedStr(numStr);
        hasher.feedCode(0x3b /* ';' */);
      } else {
        const numStr = String(value);
        hasher.feedCode(0x4e /* 'N' */);
        hasher.feedStr(String(numStr.length));
        hasher.feedCode(0x3a /* ':' */);
        hasher.feedStr(numStr);
        hasher.feedCode(0x3b /* ';' */);
      }
    } else if (typeof value === "string") {
      hasher.feedCode(0x73 /* 's' */);
      hasher.feedStr(String(value.length));
      hasher.feedCode(0x3a /* ':' */);
      hasher.feedStr(value);
      hasher.feedCode(0x3b /* ';' */);
    } else if (typeof value === "object") {
      if (active.has(value)) {
        hasher.feedStr("C;");
        continue;
      }
      if (depth > MAX_OBJECT_MEASURE_DEPTH) {
        hasher.feedStr("D;");
        continue;
      }
      active.add(value);
      if (Array.isArray(value)) {
        hasher.feedCode(0x61 /* 'a' */);
        hasher.feedStr(String(value.length));
        hasher.feedCode(0x5b /* '[' */);
        stack.push({ kind: "exit", obj: value, close: "];" });
        for (let i = value.length - 1; i >= 0; i--) {
          stack.push({ kind: "val", value: value[i], depth: depth + 1 });
        }
      } else {
        const rec = value as Record<string, unknown>;
        const definedKeys = Object.keys(rec)
          .filter((k) => rec[k] !== undefined)
          .toSorted();
        hasher.feedCode(0x6f /* 'o' */);
        hasher.feedStr(String(definedKeys.length));
        hasher.feedCode(0x7b /* '{' */);
        stack.push({ kind: "exit", obj: value, close: "};" });
        for (let i = definedKeys.length - 1; i >= 0; i--) {
          const k = definedKeys[i]!;
          stack.push({ kind: "val", value: rec[k], depth: depth + 1 });
          stack.push({ kind: "key", key: k });
        }
      }
    } else {
      const kindStr = typeof value;
      hasher.feedCode(0x78 /* 'x' */);
      hasher.feedStr(String(kindStr.length));
      hasher.feedCode(0x3a /* ':' */);
      hasher.feedStr(kindStr);
      hasher.feedCode(0x3b /* ';' */);
    }
  }

  return hasher.finish("b");
}

// ---------- Assistant Message Precompilation & Zero-Zod Wire Guard ----------

/**
 * Precompiles up to `UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE` (4) native UI blocks in an assistant message,
 * strictly in message appearance order: `suco-ui` Markdown fences (`source: "fence"`) first, followed by
 * structured `suco.ui` v1 envelopes (`source: "block"`), sharing the exact same 4-block budget.
 * Each entry includes a deterministic `rawHash` fingerprint so clients verify exact source parity (M6).
 */
export function precompileAssistantUiBlocks(
  text: string,
  blocks?: readonly UiContentBlockEnvelopeLike[],
  maxNativeBlocks = UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
): PrecompiledUiBlockEntry[] {
  let budget = Math.max(0, Math.floor(maxNativeBlocks));
  if (budget === 0) return [];

  const entries: PrecompiledUiBlockEntry[] = [];
  const mayHaveUiFence =
    typeof text === "string" && (text.includes("```") || text.includes("~~~")) && /suco-ui/i.test(text);

  if (mayHaveUiFence) {
    let fenceIndex = 0;
    for (const seg of scanMarkdownFences(text)) {
      if (seg.kind !== "fence") continue;
      if (seg.language?.toLowerCase() !== UI_FENCE_LANGUAGE) continue;
      if (budget <= 0) break;
      budget -= 1;
      const bodyText = seg.body.join("\n");
      entries.push({
        source: "fence",
        index: fenceIndex,
        rawHash: fingerprintUiFenceBody(bodyText),
        result: compileUiBlock(bodyText),
      });
      fenceIndex += 1;
    }
  }

  if (budget > 0 && Array.isArray(blocks) && blocks.length > 0) {
    for (let i = 0; i < blocks.length && budget > 0; i++) {
      const block = blocks[i]!;
      if (block.type === SUPPORTED_BLOCK_TYPE && block.version === SUPPORTED_BLOCK_VERSION) {
        budget -= 1;
        entries.push({
          source: "block",
          index: i,
          rawHash: fingerprintUiBlockEnvelope(block),
          result: compileUiBlock(block),
        });
      }
    }
  }

  return entries;
}

function isValidShortString(value: unknown, allowEmpty = false, maxLen = MAX_SHORT_TEXT_LENGTH): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxLen &&
    isWellFormedUnicode(value) &&
    (allowEmpty || value.trim() !== "")
  );
}

function isValidOptionalShortString(value: unknown, maxLen = MAX_SHORT_TEXT_LENGTH): boolean {
  return value === undefined || isValidShortString(value, true, maxLen);
}

function isValidStatePrimitive(value: unknown): value is UiStatePrimitive {
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= MAX_STATE_STRING_LENGTH && isWellFormedUnicode(value);
  return false;
}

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
  options: { readonly nonNegative?: boolean; readonly safeChartNumber?: boolean } = {},
): boolean {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return false;
    if (options.safeChartNumber) {
      if (!isSafeChartNumber(value)) return false;
    } else if (Math.abs(value) > UI_BLOCK_CHART_MAX_ABS) {
      return false;
    }
    if (options.nonNegative && value < 0) return false;
    return true;
  }
  return isValidCompiledExprRef(value);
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

function isValidCompiledUiBlock(value: unknown): value is CompiledUiBlock {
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

  const result = own(value, "result");
  if (!isPlainObject(result) || hasForbiddenOwnKey(result)) return false;
  const okFlag = own(result, "ok");
  if (typeof okFlag !== "boolean") return false;

  if (!okFlag) {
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
