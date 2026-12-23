// Pure TS chart helpers (height, series colors, Pie, SinglePoint, Progress, Arc, Sankey, Treemap, Radar)
// for Intelligent UI blocks. Zero NSH / Intl imports so `node:test` covers every invariant directly.
import {
  checkUiChartPlotable,
  computeUiPercent,
  filterUiChartData,
  formatUiDefaultPercent,
  isSafeChartNumber,
  isUiColorToken,
  normalizeUiColorValue,
  resolveUiNumericValue,
  UI_BLOCK_CHART_MIN_NONZERO_ABS,
  type UiChartNode,
  type UiChartPlotability,
  type UiDocumentRenderSnapshot,
  type UiNumericSpec,
  type UiSankeyChartNode,
  type UiTabularChartNode,
  type UiTreemapChartNode,
} from "@suco/shared";
import { cssColorToHex, sanitizeResolvedTokenColor, type UiTokenColorResolver } from "./uiBlockStyle.ts";

export {
  checkUiChartPlotable,
  computeUiPercent,
  filterUiChartData as filterChartData,
  formatUiDefaultPercent,
  resolveUiNumericValue,
  type UiChartPlotability,
};

export const UI_CHART_DEFAULT_HEIGHT = 220;
export const UI_CHART_MIN_HEIGHT = 120;
export const UI_CHART_MAX_HEIGHT = 480;

export const DEFAULT_CHART_TOKEN_KEYS = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6"] as const;

export const SEMANTIC_CHART_COLOR_KEYS = new Set([
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "chart-6",
  "primary",
  "success",
  "warning",
  "destructive",
  "link",
  "file",
  "muted-foreground",
  "foreground",
]);

/** Clamps a chart height into comfortable inline-message bounds. */
export function resolveChartHeight(height: number | undefined): number {
  if (height === undefined || !Number.isFinite(height)) return UI_CHART_DEFAULT_HEIGHT;
  return Math.round(Math.min(UI_CHART_MAX_HEIGHT, Math.max(UI_CHART_MIN_HEIGHT, height)));
}

/**
 * Resolves a chart series color from an explicit CSS color (`#hex`, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `transparent`),
 * a known theme token name (`chart-1`..`chart-6`, `primary`, `success`, …), or falls back safely to the chart palette slot.
 * Normalizes concrete CSS colors to `#rrggbb` / `#rrggbbaa` via `cssColorToHex` while preserving alpha (S5).
 */
export function resolveChartSeriesColor(
  color: string | undefined,
  seriesIndex: number,
  palette: readonly string[],
  semanticColors?: Readonly<Record<string, string>>,
  resolveToken?: UiTokenColorResolver,
): string {
  const fallback = palette.length > 0 ? palette[Math.abs(seriesIndex) % palette.length]! : "#e76b35";
  if (!color) return fallback;
  const trimmed = color.trim();
  if (semanticColors && SEMANTIC_CHART_COLOR_KEYS.has(trimmed) && Object.hasOwn(semanticColors, trimmed)) {
    const resolved = semanticColors[trimmed];
    if (resolved) return cssColorToHex(resolved) ?? resolved;
  }
  if (isUiColorToken(trimmed) && resolveToken) {
    const resolved = sanitizeResolvedTokenColor(resolveToken(trimmed));
    if (resolved) return cssColorToHex(resolved) ?? resolved;
  }
  const hex = cssColorToHex(trimmed);
  if (hex !== null) return hex;
  return fallback;
}

/** Normalizes a pie chart row's category label consistently for both `<Pie color>` and its legend (M11). */
export function normalizePieCategory(row: Readonly<Record<string, string | number>>, xKey: string): string {
  const raw = Object.hasOwn(row, xKey) ? row[xKey] : undefined;
  if (raw === undefined) return "";
  const text = String(raw).trim();
  return text === "" ? String(raw) : text;
}

export interface PieColorScaleSpec {
  readonly domain: string[];
  readonly range: string[];
  readonly colorOf: (category: string) => string;
}

/**
 * Builds a single deterministic `OrdinalScale` shared by `<Pie>` and its legend across the chart's full unfiltered
 * dataset (M11): preserves stable category-to-color mapping even when duplicate categories appear or filters narrow
 * the active subset.
 */
export function buildPieColorScale(
  allData: readonly Readonly<Record<string, string | number>>[],
  xKey: string,
  palette: readonly string[],
): PieColorScaleSpec {
  const safePalette = palette.length > 0 ? [...palette] : ["#e76b35"];
  const domain: string[] = [];
  const colorByCategory = new Map<string, string>();
  for (const row of allData) {
    const cat = normalizePieCategory(row, xKey);
    if (colorByCategory.has(cat)) continue;
    const color = safePalette[domain.length % safePalette.length]!;
    domain.push(cat);
    colorByCategory.set(cat, color);
  }
  return {
    domain,
    range: domain.map((cat) => colorByCategory.get(cat)!),
    colorOf(category) {
      return colorByCategory.get(category) ?? safePalette[0]!;
    },
  };
}

export interface SinglePointPlotSpec {
  readonly row: Readonly<Record<string, string | number>>;
  readonly domain: [number, number];
}

/**
 * Builds a safe `<Dot>` plot specification when a `line` / `area` chart is filtered down to a single valid point (S2).
 * Guarantees a strictly non-zero, finite, magnitude-safe Y domain so `<Plot>` never receives a degenerate range.
 */
export function buildSinglePointPlotSpec(
  chart: Pick<UiTabularChartNode, "kind" | "series"> | UiChartNode,
  rows: readonly Readonly<Record<string, string | number>>[],
): SinglePointPlotSpec | null {
  if ((chart.kind !== "line" && chart.kind !== "area") || !("series" in chart)) return null;
  let validRow: Readonly<Record<string, string | number>> | null = null;
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    let rowHasPoint = false;
    for (const s of chart.series) {
      if (!Object.hasOwn(row, s.key)) continue;
      const val = row[s.key];
      if (typeof val !== "number" || !isSafeChartNumber(val)) return null;
      if (val < minVal) minVal = val;
      if (val > maxVal) maxVal = val;
      rowHasPoint = true;
    }
    if (rowHasPoint) {
      if (validRow !== null) return null; // More than one valid row -> not single-point.
      validRow = row;
    }
  }
  if (!validRow || !Number.isFinite(minVal) || !Number.isFinite(maxVal)) return null;
  let lo: number;
  let hi: number;
  if (minVal === maxVal) {
    if (minVal === 0) {
      lo = 0;
      hi = 1;
    } else if (minVal > 0) {
      lo = 0;
      const padded = minVal * 1.25;
      hi = isSafeChartNumber(padded) ? padded : minVal;
    } else {
      hi = 0;
      const padded = minVal * 1.25;
      lo = isSafeChartNumber(padded) ? padded : minVal;
    }
  } else {
    lo = Math.min(0, minVal);
    hi = Math.max(0, maxVal);
  }
  const span = hi - lo;
  if (
    !Number.isFinite(span) ||
    span < UI_BLOCK_CHART_MIN_NONZERO_ABS ||
    !isSafeChartNumber(lo) ||
    !isSafeChartNumber(hi)
  ) {
    return null;
  }
  return { row: validRow, domain: [lo, hi] };
}

/** Resolves a `progress` node's dynamic `value / max` into an overflow-safe clamped `0..100` percentage (M5/S6). */
export function resolveProgressPercent(
  valueSpec: UiNumericSpec,
  max: number,
  snapshot: Pick<UiDocumentRenderSnapshot, "exprValues">,
): number {
  const val = resolveUiNumericValue(valueSpec, snapshot);
  if (val === undefined) return 0;
  return computeUiPercent(val, max);
}

export interface ArcGaugeMetrics {
  readonly ratio: number;
  readonly endAngle: number;
  readonly percent: number;
  readonly defaultLabel: string;
}

/** Computes overflow-safe clamped `[0, 1]` ratio, radians end angle (`[0, 2π]`), and default percent label (M5/S6). */
export function resolveArcGaugeMetrics(value: number, max: number): ArcGaugeMetrics {
  const pct = computeUiPercent(value, max);
  const ratio = pct / 100;
  const safeRatio = ratio === 0 ? 0 : ratio;
  return {
    ratio: safeRatio,
    endAngle: safeRatio * Math.PI * 2,
    percent: Math.round(pct),
    defaultLabel: formatUiDefaultPercent(value, max),
  };
}

function trimFixed1(n: number): string {
  return String(Number(n.toFixed(1)));
}

/** Zero-`Intl` compact numeric formatter for Treemap / Sankey value labels (QuickJS-safe). */
export function formatCompactChartNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const v = value === 0 ? 0 : value;
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${trimFixed1(v / 1e9)}B`;
  if (abs >= 1e6) return `${trimFixed1(v / 1e6)}M`;
  if (abs >= 1e4) return `${trimFixed1(v / 1e3)}k`;
  return String(Number(v.toPrecision(10)));
}

export interface SankeyPlotNodeDatum {
  readonly id: string;
  readonly displayLabel: string;
  readonly color?: string;
  readonly inflow: number;
  readonly outflow: number;
  readonly throughput: number;
}

export interface SankeyPlotLinkDatum {
  readonly source: number;
  readonly target: number;
  readonly value: number;
}

export interface SankeyPlotData {
  readonly nodes: SankeyPlotNodeDatum[];
  readonly links: SankeyPlotLinkDatum[];
}

export interface SankeyLayoutParams {
  readonly plotable: boolean;
  readonly maxColNodes: number;
  readonly height: number;
  readonly nodePadding: number;
  /** Minimum remaining vertical space for nodes/flows in any column (`height - (colNodes - 1) * nodePadding`). */
  readonly availableNodeHeight: number;
  /** Worst-case vertical flow scale (`availableNodeHeight / colTotalValue`), strictly `> 0` when `plotable`. */
  readonly ky: number;
}

const SANKEY_PALETTE_FILL_CLASS = [
  "fill-chart-1",
  "fill-chart-2",
  "fill-chart-3",
  "fill-chart-4",
  "fill-chart-5",
  "fill-chart-6",
] as const;

const SANKEY_TOKEN_FILL_CLASS: Readonly<Record<string, string>> = {
  "chart-1": "fill-chart-1",
  "chart-2": "fill-chart-2",
  "chart-3": "fill-chart-3",
  "chart-4": "fill-chart-4",
  "chart-5": "fill-chart-5",
  "chart-6": "fill-chart-6",
  primary: "fill-primary",
  secondary: "fill-secondary-foreground",
  accent: "fill-accent-foreground",
  action: "fill-action",
  success: "fill-success",
  warning: "fill-warning",
  destructive: "fill-destructive",
  caution: "fill-caution",
  link: "fill-link",
  file: "fill-file",
  "muted-foreground": "fill-muted-foreground",
  foreground: "fill-foreground",
};

/**
 * Resolves a Sankey node's Tailwind `fill-*` class from a theme token key or any valid CSS color
 * (`#hex`, `rgb()`, `rgba()`, `hsl()`, `hsla()`, `transparent` -> normalized `fill-[#rrggbb(aa)]`, S5).
 */
export function resolveSankeyNodeFillClass(color: string | undefined, index: number): string {
  const fallback = SANKEY_PALETTE_FILL_CLASS[Math.abs(index) % SANKEY_PALETTE_FILL_CLASS.length]!;
  if (!color) return fallback;
  const trimmed = color.trim();
  if (Object.hasOwn(SANKEY_TOKEN_FILL_CLASS, trimmed)) return SANKEY_TOKEN_FILL_CLASS[trimmed]!;
  if (isUiColorToken(trimmed)) return `fill-${trimmed}`;
  const hex = cssColorToHex(trimmed);
  if (hex !== null) return `fill-[${hex}]`;
  return fallback;
}

function computeSankeyColumnStats(
  layers: readonly number[],
  throughputs: Float64Array,
): { readonly maxColNodes: number; readonly columns: { count: number; totalValue: number }[] } {
  const byCol = new Map<number, { count: number; totalValue: number }>();
  let maxColNodes = 0;
  for (let i = 0; i < layers.length; i++) {
    const col = layers[i]!;
    let entry = byCol.get(col);
    if (!entry) {
      entry = { count: 0, totalValue: 0 };
      byCol.set(col, entry);
    }
    entry.count += 1;
    entry.totalValue += throughputs[i] ?? 0;
    if (entry.count > maxColNodes) maxColNodes = entry.count;
  }
  return { maxColNodes, columns: [...byCol.values()] };
}

function evaluateSankeyScale(
  height: number,
  nodePadding: number,
  columnSets: readonly (readonly { count: number; totalValue: number }[])[],
): { readonly minAvailable: number; readonly minKy: number } {
  let minAvailable = Number.POSITIVE_INFINITY;
  let minKy = Number.POSITIVE_INFINITY;
  for (const cols of columnSets) {
    for (const col of cols) {
      const avail = height - Math.max(0, col.count - 1) * nodePadding;
      if (avail < minAvailable) minAvailable = avail;
      if (col.totalValue > 0) {
        const colKy = avail / col.totalValue;
        if (colKy < minKy) minKy = colKy;
      }
    }
  }
  return {
    minAvailable: Number.isFinite(minAvailable) ? minAvailable : 0,
    minKy: Number.isFinite(minKy) ? minKy : 0,
  };
}

/**
 * Computes DAG column counts (under both longest-path and `nodeAlign: "justify"` layering) and dynamically
 * chooses `height` (`<= 480pt`) and `nodePadding` (`1..10pt`) so NSH `<Sankey>` always keeps `ky > 0` (M4).
 * Returns `{ plotable: false }` if even `480pt` height with `nodePadding = 1` cannot keep `ky > 0`.
 */
export function resolveSankeyLayoutParams(
  chart: Pick<UiSankeyChartNode, "nodes" | "links" | "height">,
): SankeyLayoutParams {
  const baseHeight = resolveChartHeight(chart.height);
  const n = chart.nodes.length;
  if (n < 2 || chart.links.length === 0) {
    return { plotable: false, maxColNodes: n, height: baseHeight, nodePadding: 10, availableNodeHeight: 0, ky: 0 };
  }

  const indexById = new Map<string, number>();
  for (let i = 0; i < n; i++) indexById.set(chart.nodes[i]!.id, i);

  const adj: number[][] = Array.from({ length: n }, () => []);
  const inDegree = new Int32Array(n);
  const inflows = new Float64Array(n);
  const outflows = new Float64Array(n);
  let validLinkCount = 0;

  for (const link of chart.links) {
    const src = indexById.get(link.source);
    const tgt = indexById.get(link.target);
    if (src === undefined || tgt === undefined || src === tgt) continue;
    if (!Number.isFinite(link.value) || link.value <= 0) continue;
    adj[src]!.push(tgt);
    inDegree[tgt] = (inDegree[tgt] ?? 0) + 1;
    outflows[src] = (outflows[src] ?? 0) + link.value;
    inflows[tgt] = (inflows[tgt] ?? 0) + link.value;
    validLinkCount += 1;
  }

  if (validLinkCount === 0) {
    return { plotable: false, maxColNodes: n, height: baseHeight, nodePadding: 10, availableNodeHeight: 0, ky: 0 };
  }

  const queue: number[] = [];
  for (let i = 0; i < n; i++) {
    if (inDegree[i] === 0) queue.push(i);
  }
  const layer = Array.from<number>({ length: n }).fill(0);
  let visited = 0;
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    visited += 1;
    const nextLayer = layer[u]! + 1;
    for (const v of adj[u]!) {
      if (nextLayer > layer[v]!) layer[v] = nextLayer;
      inDegree[v] = (inDegree[v] ?? 1) - 1;
      if (inDegree[v] === 0) queue.push(v);
    }
  }

  if (visited !== n) {
    return { plotable: false, maxColNodes: n, height: baseHeight, nodePadding: 10, availableNodeHeight: 0, ky: 0 };
  }

  let maxLayer = 0;
  for (let i = 0; i < n; i++) {
    if (layer[i]! > maxLayer) maxLayer = layer[i]!;
  }
  const justifiedLayer = layer.map((l, i) => (adj[i]!.length === 0 ? maxLayer : l));

  const throughputs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    throughputs[i] = Math.max(inflows[i] ?? 0, outflows[i] ?? 0);
  }

  const naturalStats = computeSankeyColumnStats(layer, throughputs);
  const justifiedStats = computeSankeyColumnStats(justifiedLayer, throughputs);
  const maxColNodes = Math.max(naturalStats.maxColNodes, justifiedStats.maxColNodes);
  const columnSets = [naturalStats.columns, justifiedStats.columns] as const;

  const hasExplicitHeight = chart.height !== undefined && Number.isFinite(chart.height);
  let height = baseHeight;
  if (!hasExplicitHeight && maxColNodes > 1) {
    // Auto-raise default height within `UI_CHART_MAX_HEIGHT` when a column is dense so nodes stay legible.
    const comfortableHeight = Math.ceil((maxColNodes * 8) / 0.6);
    height = Math.min(UI_CHART_MAX_HEIGHT, Math.max(height, comfortableHeight));
  }

  let nodePadding =
    maxColNodes <= 1 ? 10 : Math.max(1, Math.min(10, Math.floor((height * 0.4) / Math.max(1, maxColNodes - 1))));

  let scale = evaluateSankeyScale(height, nodePadding, columnSets);
  if (scale.minAvailable <= 0 || scale.minKy <= 0) {
    height = UI_CHART_MAX_HEIGHT;
    nodePadding = 1;
    scale = evaluateSankeyScale(height, nodePadding, columnSets);
    if (scale.minAvailable <= 0 || scale.minKy <= 0) {
      return {
        plotable: false,
        maxColNodes,
        height: UI_CHART_MAX_HEIGHT,
        nodePadding: 1,
        availableNodeHeight: Math.max(0, scale.minAvailable),
        ky: 0,
      };
    }
  }

  return {
    plotable: true,
    maxColNodes,
    height,
    nodePadding,
    availableNodeHeight: scale.minAvailable,
    ky: scale.minKy,
  };
}

/** Converts string-ID `UiSankeyChartNode` nodes & links into 0-based numeric indices for NSH `<Sankey>`. */
export function buildSankeyPlotData(
  chart: Pick<UiSankeyChartNode, "nodes" | "links">,
  formatLabel: (raw: string) => string,
): SankeyPlotData {
  const indexById = new Map<string, number>();
  const inflows = new Float64Array(chart.nodes.length);
  const outflows = new Float64Array(chart.nodes.length);

  for (let i = 0; i < chart.nodes.length; i++) {
    indexById.set(chart.nodes[i]!.id, i);
  }

  const links: SankeyPlotLinkDatum[] = [];
  for (const link of chart.links) {
    const source = indexById.get(link.source);
    const target = indexById.get(link.target);
    if (source === undefined || target === undefined || source === target) continue;
    if (!Number.isFinite(link.value) || link.value <= 0) continue;
    links.push({ source, target, value: link.value });
    outflows[source] = (outflows[source] ?? 0) + link.value;
    inflows[target] = (inflows[target] ?? 0) + link.value;
  }

  const nodes: SankeyPlotNodeDatum[] = chart.nodes.map((node, i) => {
    const inflow = inflows[i] ?? 0;
    const outflow = outflows[i] ?? 0;
    const normalizedColor = node.color !== undefined ? (normalizeUiColorValue(node.color) ?? undefined) : undefined;
    return {
      id: node.id,
      displayLabel: formatLabel(node.label),
      ...(normalizedColor !== undefined ? { color: normalizedColor } : {}),
      inflow,
      outflow,
      throughput: Math.max(inflow, outflow),
    };
  });

  return { nodes, links };
}

export interface TreemapPlotDatum {
  readonly id: string;
  readonly displayLabel: string;
  readonly parent: string;
  readonly parentLabel?: string;
  readonly value: number;
  readonly isGroup: boolean;
}

export interface TreemapPlotSpec {
  readonly data: TreemapPlotDatum[];
  readonly domain: string[];
  readonly range: string[];
  readonly hasGroups: boolean;
}

/**
 * Prepares hierarchical `UiTreemapChartNode` data and a deterministic ordinal `colorScale` for NSH `<Treemap>`:
 * explicit `item.color` wins (normalized to hex via `cssColorToHex`, S5); otherwise leaves inherit their top-level
 * group's palette color (or slot index when flat).
 */
export function buildTreemapPlotSpec(
  items: UiTreemapChartNode["items"],
  formatLabel: (raw: string) => string,
  palette: readonly string[],
  resolveToken: UiTokenColorResolver,
): TreemapPlotSpec {
  const safePalette = palette.length > 0 ? palette : ["#e76b35"];
  const byId = new Map<string, UiTreemapChartNode["items"][number]>();
  const labelById = new Map<string, string>();
  const groupIds = new Set<string>();

  for (const item of items) {
    byId.set(item.id, item);
    labelById.set(item.id, formatLabel(item.label));
    if (item.parent !== undefined) groupIds.add(item.parent);
  }

  const rootGroupIndex = new Map<string, number>();
  const findRootId = (id: string): string => {
    let cur = id;
    const seen = new Set<string>();
    while (!seen.has(cur)) {
      seen.add(cur);
      const p = byId.get(cur)?.parent;
      if (p === undefined || !byId.has(p)) return cur;
      cur = p;
    }
    return cur;
  };

  const resolveItemColor = (rawColor: string | undefined): string | undefined => {
    if (!rawColor) return undefined;
    const trimmed = rawColor.trim();
    if (isUiColorToken(trimmed)) {
      const tokenColor = sanitizeResolvedTokenColor(resolveToken(trimmed));
      return tokenColor ? (cssColorToHex(tokenColor) ?? tokenColor) : undefined;
    }
    return cssColorToHex(trimmed) ?? undefined;
  };

  const domain: string[] = [];
  const range: string[] = [];
  const data: TreemapPlotDatum[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const rootId = findRootId(item.id);
    let slot = rootGroupIndex.get(rootId);
    if (slot === undefined) {
      slot = rootGroupIndex.size;
      rootGroupIndex.set(rootId, slot);
    }
    const rootItem = byId.get(rootId);
    const color =
      resolveItemColor(item.color) ?? resolveItemColor(rootItem?.color) ?? safePalette[slot % safePalette.length]!;
    domain.push(item.id);
    range.push(color);
    data.push({
      id: item.id,
      displayLabel: labelById.get(item.id) ?? item.label,
      parent: item.parent ?? "",
      ...(item.parent !== undefined ? { parentLabel: labelById.get(item.parent) } : {}),
      value: item.value ?? 0,
      isGroup: groupIds.has(item.id),
    });
  }

  return { data, domain, range, hasGroups: groupIds.size > 0 };
}

export interface RadarSpokeLabel {
  readonly index: number;
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly align: "left" | "center" | "right";
}

export interface RadarMetrics {
  readonly domainMax: number;
  readonly rings: readonly number[];
}

/** Computes a safe `[0, domainMax]` scale and 4 evenly spaced concentric polygon rings for NSH `<RadialGrid>`. */
export function computeRadarMetrics(
  series: UiTabularChartNode["series"],
  rows: readonly Readonly<Record<string, string | number>>[],
): RadarMetrics {
  let maxVal = 0;
  for (const row of rows) {
    for (const s of series) {
      if (!Object.hasOwn(row, s.key)) continue;
      const val = row[s.key];
      if (typeof val === "number" && Number.isFinite(val) && val > maxVal) {
        maxVal = val;
      }
    }
  }
  const safeMax = maxVal > 0 && Number.isFinite(maxVal) ? maxVal : 1;
  return {
    domainMax: safeMax,
    rings: [safeMax * 0.25, safeMax * 0.5, safeMax * 0.75, safeMax],
  };
}

/** Computes perimeter label coordinates matching NSH `<RadialLine>` angles (radians clockwise from 12 o'clock). */
export function computeRadarSpokeLabels(
  labels: readonly string[],
  centerX: number,
  centerY: number,
  radius: number,
): RadarSpokeLabel[] {
  const n = labels.length;
  if (n === 0 || !Number.isFinite(radius) || radius <= 0) return [];
  const out: RadarSpokeLabel[] = [];
  for (let i = 0; i < n; i++) {
    const angle = (i / n) * Math.PI * 2;
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    const x = centerX + radius * sin;
    const y = centerY - radius * cos;
    const align: RadarSpokeLabel["align"] = Math.abs(sin) < 0.2 ? "center" : sin > 0 ? "left" : "right";
    out.push({
      index: i,
      text: labels[i]!,
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      align,
    });
  }
  return out;
}
