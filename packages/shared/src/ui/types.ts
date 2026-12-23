// Shared constants and TypeScript IR types for Suco Intelligent UI blocks.
// Pure TS: no runtime imports, no Node built-ins, no DOM, no dynamic code evaluation.

import type { EvaluateUiExpressionOptions, UiExprNode, UiExprValue } from "../uiExpression.ts";
import type {
  CompiledUiFlowchartLayout,
  UiFlowDirection,
  UiFlowEdge,
  UiFlowNode,
  UiFlowNodeShape,
} from "../uiFlowchartLayout.ts";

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
export const UI_BLOCK_MAX_CANVASES = 4;
export const UI_CANVAS_MIN_WIDTH = 60;
export const UI_CANVAS_MAX_WIDTH = 1120;
export const UI_CANVAS_MIN_HEIGHT = 40;
export const UI_CANVAS_MAX_HEIGHT = 760;
export const UI_CANVAS_MAX_PRIMITIVES = 96;
export const UI_CANVAS_MAX_TOTAL_PRIMITIVES = 192;
export const UI_CANVAS_MAX_COORD = 10_000;
export const UI_CANVAS_MAX_PATH_LENGTH = 4096;
export const UI_CANVAS_MAX_PATH_COMMANDS = 256;
export const UI_CANVAS_MAX_POLY_POINTS = 64;
export const UI_CANVAS_MAX_DASH_SEGMENTS = 8;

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

export const SUPPORTED_BLOCK_TYPE = "suco.ui";
export const SUPPORTED_BLOCK_VERSION = 1;
export const UI_FENCE_LANGUAGE = "suco-ui";

export const MAX_TABS_ITEMS = 12;
export const MAX_CHOICE_OPTIONS = 24;
export const MAX_DATUM_KEYS = 24;
export const MAX_TEXT_LENGTH = 4096;
export const MAX_SHORT_TEXT_LENGTH = 256;
export const MAX_TEMPLATE_KEY_RAW_LEN = MAX_SHORT_TEXT_LENGTH;

export const MAX_STATE_STRING_LENGTH = 1024;
export const MAX_FALLBACK_LENGTH = 16 * 1024;

export const MIN_CHART_HEIGHT = 60;
export const MAX_CHART_HEIGHT = 1000;
export const MAX_OBJECT_MEASURE_DEPTH = 32;

export const MAX_COLOR_SPEC_TEMPLATE_LEN = 512;

export const NODE_TYPES = new Set([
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
  "canvas",
]);

export const STACK_DIRECTIONS = new Set<UiStackDirection>(["vertical", "horizontal"]);
export const STACK_GAPS = new Set<UiStackGap>(["sm", "md", "lg"]);
export const GRID_COLUMNS = new Set<UiGridColumns>([1, 2, 3, 4]);
export const METRIC_TONES = new Set<UiMetricTone>(["neutral", "positive", "negative", "accent"]);
export const CALLOUT_TONES = new Set<UiCalloutTone>(["info", "success", "warning", "error"]);
export const SEMANTIC_TONES = new Set<UiSemanticTone>(["neutral", "info", "success", "warning", "error", "accent"]);
export const TEXT_VARIANTS = new Set<UiTextVariant>(["body", "muted", "heading", "code"]);
export const TASK_ITEM_STATUSES = new Set<UiTaskItemStatus>(["pending", "in_progress", "done", "failed", "skipped"]);
export const BUTTON_VARIANTS = new Set<UiButtonVariant>(["primary", "secondary", "ghost", "destructive"]);
export const TABULAR_CHART_KINDS = new Set<UiTabularChartKind>(["bar", "line", "area", "pie", "radar"]);
export const CHART_KINDS = new Set<UiChartKind>(["bar", "line", "area", "pie", "radar", "arc", "sankey", "treemap"]);
export const FLOW_DIRECTIONS = new Set<UiFlowDirection>(["TB", "LR"]);
export const FLOW_NODE_SHAPES = new Set<UiFlowNodeShape>(["rect", "rounded", "diamond", "pill"]);
export const CANVAS_PRIMITIVE_KINDS = new Set<UiCanvasPrimitiveKind>([
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "path",
  "arc",
  "text",
]);
export const CANVAS_FILL_RULES = new Set<UiCanvasFillRule>(["nonzero", "evenodd"]);
export const CANVAS_TEXT_WEIGHTS = new Set<UiCanvasTextWeight>([400, 500, 600, 700]);
export const CANVAS_TEXT_ALIGNS = new Set<UiCanvasTextAlign>(["left", "center", "right"]);
export const CANVAS_TEXT_BASELINES = new Set<UiCanvasTextBaseline>(["top", "middle", "bottom", "alphabetic"]);

export const STYLE_ALLOWED_KEYS = new Set([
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
export const STYLE_BORDER_WIDTHS = new Set<UiBorderWidth>([0, 1, 2]);
export const STYLE_RADII = new Set<UiStyleRadius>(["none", "sm", "md", "lg", "xl", "full"]);
export const STYLE_PADDINGS = new Set<UiStylePadding>(["none", "sm", "md", "lg"]);
export const STYLE_ALIGNS = new Set<UiStyleAlign>(["start", "center", "end", "stretch"]);
export const STYLE_JUSTIFIES = new Set<UiStyleJustify>(["start", "center", "end", "between"]);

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
  readonly partial?: boolean;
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

export type UiCanvasPrimitiveKind =
  | "rect"
  | "circle"
  | "ellipse"
  | "line"
  | "polyline"
  | "polygon"
  | "path"
  | "arc"
  | "text";
export type UiCanvasFillRule = "nonzero" | "evenodd";
export type UiCanvasTextWeight = 400 | 500 | 600 | 700;
export type UiCanvasTextAlign = "left" | "center" | "right";
export type UiCanvasTextBaseline = "top" | "middle" | "bottom" | "alphabetic";

export interface UiCanvasPoint {
  readonly x: UiNumericSpec;
  readonly y: UiNumericSpec;
}

export interface UiCanvasPrimitiveBase {
  readonly opacity?: number;
  readonly visibleWhen?: UiBlockCondition;
}

export interface UiCanvasRectPrimitive extends UiCanvasPrimitiveBase {
  readonly kind: "rect";
  readonly x: UiNumericSpec;
  readonly y: UiNumericSpec;
  readonly width: UiNumericSpec;
  readonly height: UiNumericSpec;
  readonly radius?: UiNumericSpec;
  readonly fill?: UiColorSpec;
  readonly stroke?: UiColorSpec;
  readonly strokeWidth?: number;
  readonly dash?: readonly number[];
}

export interface UiCanvasCirclePrimitive extends UiCanvasPrimitiveBase {
  readonly kind: "circle";
  readonly cx: UiNumericSpec;
  readonly cy: UiNumericSpec;
  readonly r: UiNumericSpec;
  readonly fill?: UiColorSpec;
  readonly stroke?: UiColorSpec;
  readonly strokeWidth?: number;
  readonly dash?: readonly number[];
}

export interface UiCanvasEllipsePrimitive extends UiCanvasPrimitiveBase {
  readonly kind: "ellipse";
  readonly cx: UiNumericSpec;
  readonly cy: UiNumericSpec;
  readonly rx: UiNumericSpec;
  readonly ry: UiNumericSpec;
  readonly rotation?: UiNumericSpec;
  readonly fill?: UiColorSpec;
  readonly stroke?: UiColorSpec;
  readonly strokeWidth?: number;
  readonly dash?: readonly number[];
}

export interface UiCanvasLinePrimitive extends UiCanvasPrimitiveBase {
  readonly kind: "line";
  readonly x1: UiNumericSpec;
  readonly y1: UiNumericSpec;
  readonly x2: UiNumericSpec;
  readonly y2: UiNumericSpec;
  readonly stroke: UiColorSpec;
  readonly strokeWidth?: number;
  readonly dash?: readonly number[];
  readonly arrowStart?: boolean;
  readonly arrowEnd?: boolean;
}

export interface UiCanvasPolylinePrimitive extends UiCanvasPrimitiveBase {
  readonly kind: "polyline";
  readonly points: readonly UiCanvasPoint[];
  readonly fill?: UiColorSpec;
  readonly stroke?: UiColorSpec;
  readonly strokeWidth?: number;
  readonly dash?: readonly number[];
  readonly arrowEnd?: boolean;
}

export interface UiCanvasPolygonPrimitive extends UiCanvasPrimitiveBase {
  readonly kind: "polygon";
  readonly points: readonly UiCanvasPoint[];
  readonly fill?: UiColorSpec;
  readonly stroke?: UiColorSpec;
  readonly strokeWidth?: number;
  readonly dash?: readonly number[];
}

export interface UiCanvasPathPrimitive extends UiCanvasPrimitiveBase {
  readonly kind: "path";
  readonly d: string;
  readonly fill?: UiColorSpec;
  readonly fillRule?: UiCanvasFillRule;
  readonly stroke?: UiColorSpec;
  readonly strokeWidth?: number;
  readonly dash?: readonly number[];
}

export interface UiCanvasArcPrimitive extends UiCanvasPrimitiveBase {
  readonly kind: "arc";
  readonly cx: UiNumericSpec;
  readonly cy: UiNumericSpec;
  readonly r: UiNumericSpec;
  readonly startAngle: UiNumericSpec;
  readonly endAngle: UiNumericSpec;
  readonly counterclockwise?: boolean;
  readonly fill?: UiColorSpec;
  readonly stroke?: UiColorSpec;
  readonly strokeWidth?: number;
  readonly dash?: readonly number[];
}

export interface UiCanvasTextPrimitive extends UiCanvasPrimitiveBase {
  readonly kind: "text";
  readonly x: UiNumericSpec;
  readonly y: UiNumericSpec;
  readonly content: string;
  /** Font size in px (`9..48`, defaults to `12` at render time when omitted). */
  readonly size?: number;
  readonly weight?: UiCanvasTextWeight;
  readonly align?: UiCanvasTextAlign;
  readonly baseline?: UiCanvasTextBaseline;
  readonly color?: UiColorSpec;
  readonly maxWidth?: number;
}

export type UiCanvasPrimitive =
  | UiCanvasRectPrimitive
  | UiCanvasCirclePrimitive
  | UiCanvasEllipsePrimitive
  | UiCanvasLinePrimitive
  | UiCanvasPolylinePrimitive
  | UiCanvasPolygonPrimitive
  | UiCanvasPathPrimitive
  | UiCanvasArcPrimitive
  | UiCanvasTextPrimitive;

export interface UiCanvasNode {
  readonly type: "canvas";
  readonly title?: string;
  readonly width: number;
  readonly height: number;
  readonly background?: UiColorSpec;
  readonly primitives: readonly UiCanvasPrimitive[];
  readonly visibleWhen?: UiBlockCondition;
}

export type SvgPathValidationResult =
  | { readonly ok: true; readonly commandCount: number }
  | { readonly ok: false; readonly reason: string };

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
  | UiFlowchartNode
  | UiCanvasNode;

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

export type UiPartialBlockCompileResult =
  | {
      readonly ok: true;
      readonly doc: CompiledUiBlock;
      readonly searchText: string;
      readonly estimatedBytes: number;
      readonly partial: true;
    }
  | {
      readonly ok: false;
      readonly incomplete: true;
      readonly revokePrevious?: boolean;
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

export type UiChartPlotableInput =
  | Pick<UiTabularChartNode, "kind" | "series">
  | Pick<UiArcChartNode, "kind" | "value" | "max">
  | Pick<UiSankeyChartNode, "kind" | "nodes" | "links">
  | Pick<UiTreemapChartNode, "kind" | "items">;

export interface EvaluateUiTemplateOptions extends EvaluateUiExpressionOptions {
  readonly maxLength?: number;
  readonly failedComputed?: ReadonlySet<string>;
}

export interface InterpolateUiTemplateOptions extends EvaluateUiTemplateOptions {
  readonly compiledTemplates?: Readonly<Record<string, CompiledUiTemplate>>;
}

export interface FormatUiButtonSubmitMessageOptions {
  /**
   * When `false`, returns `""` immediately if the rendered `action.message` template trims to empty,
   * never falling back to `payloadKeys` or `action.actionId`. Defaults to `true` for compatibility.
   */
  readonly allowEmptyFallback?: boolean;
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

export interface ProjectAssistantSearchTextOptions {
  readonly maxNativeBlocks?: number;
  readonly streaming?: boolean;
  readonly compile?: (input: string | unknown) => UiBlockCompileResult;
  /** Formats non-`suco-ui` fenced code blocks in the same single scan pass (e.g. applying client code-block folding). */
  readonly formatNonUiCodeFence?: (code: string, language: string) => string;
}
