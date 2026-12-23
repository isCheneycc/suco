// GPU-accelerated chart node renderer for `UI_NODE_REGISTRY` (`chart` via `nsh/base/plot`).
// Supports all 8 chart kinds: `bar`, `line`, `area`, `pie`, `arc`, `sankey`, `treemap`, and `radar`.
import { computed, type JSX, Scroll, signal, Text, token, View } from "nsh";
import {
  Arc,
  Area,
  Bar,
  Dot,
  Grid,
  Line,
  Pie,
  Plot,
  PlotAxis,
  RadialGrid,
  RadialLine,
  Sankey,
  Treemap,
} from "nsh/base/plot";
import type {
  UiArcChartNode,
  UiChartNode,
  UiChartPlotability,
  UiSankeyChartNode,
  UiTabularChartNode,
  UiTreemapChartNode,
} from "@suco/shared";
import { RADIUS } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import {
  buildPieColorScale,
  buildSankeyPlotData,
  buildSinglePointPlotSpec,
  buildTreemapPlotSpec,
  checkUiChartPlotable,
  computeRadarMetrics,
  computeRadarSpokeLabels,
  cssColorToHex,
  DEFAULT_CHART_TOKEN_KEYS,
  filterChartData,
  formatCompactChartNumber,
  hexWithAlpha,
  normalizePieCategory,
  resolveArcGaugeMetrics,
  resolveChartHeight,
  resolveChartSeriesColor,
  resolveSankeyLayoutParams,
  resolveSankeyNodeFillClass,
  type SankeyPlotNodeDatum,
  type TreemapPlotDatum,
} from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";
import { resolveUiColor, resolveUiThemeToken } from "./uiStyle.ts";

const EMPTY_SERIES_SET: ReadonlySet<string> = new Set();
const EMPTY_ARC_DATA: Record<string, never>[] = [];
const TAU = Math.PI * 2;
const ARC_DEFAULT_HEIGHT = 188;

type ChartDatum = Readonly<Record<string, string | number>>;

function useReactiveChartPalette() {
  const palette = computed<string[]>(() => DEFAULT_CHART_TOKEN_KEYS.map((key) => token(key)));
  const semanticColors = computed<Record<string, string>>(() => ({
    "chart-1": token("chart-1"),
    "chart-2": token("chart-2"),
    "chart-3": token("chart-3"),
    "chart-4": token("chart-4"),
    "chart-5": token("chart-5"),
    "chart-6": token("chart-6"),
    primary: token("primary"),
    success: token("success"),
    warning: token("warning"),
    destructive: token("destructive"),
    link: token("link"),
    file: token("file"),
    "muted-foreground": token("muted-foreground"),
    foreground: token("foreground"),
  }));
  return { palette, semanticColors };
}

function nonPlotableMessage(plotability: UiChartPlotability): string {
  if (plotability.plotable) return "";
  if (plotability.reason === "empty") return t("uiBlock.chartEmpty");
  if (plotability.reason === "cyclic") return t("uiBlock.chartCyclic");
  return t("uiBlock.chartUnsafe");
}

function ChartCardShell(props: { title: string; children: JSX.Element }) {
  return (
    <View class={`w-full gap-2 ${RADIUS.lg} border border-border/80 bg-background/70 p-3`}>
      <If when={props.title !== ""}>
        <View selectable>
          <Text class={`${uiText(13, 600, 18)} text-foreground`}>{props.title}</Text>
        </View>
      </If>
      {props.children}
    </View>
  );
}

function ChartEmptyState(props: { message: string }) {
  return (
    <View class="items-center justify-center py-6">
      <Text class={`${uiText("xs")} text-faint`}>{props.message}</Text>
    </View>
  );
}

function UiArcChartView(props: { node: UiArcChartNode; ctx: UiNodeRenderContext }) {
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const plotability = computed(() => checkUiChartPlotable(props.node, undefined, props.ctx.snapshot()));
  const metrics = computed(() => {
    const p = plotability();
    if (!p.plotable || p.arcValue === undefined || p.arcMax === undefined) {
      return { ratio: 0, endAngle: 0, percent: 0, defaultLabel: "0%" };
    }
    return resolveArcGaugeMetrics(p.arcValue, p.arcMax);
  });
  const arcColor = computed(() => {
    const resolved = resolveUiColor(props.node.color, props.ctx.snapshot(), false) ?? token("chart-1");
    return cssColorToHex(resolved) ?? resolved;
  });
  const centerValue = () =>
    props.node.valueLabel !== undefined ? props.ctx.formatText(props.node.valueLabel) : metrics().defaultLabel;
  const subtitle = () => (props.node.subtitle ? props.ctx.formatText(props.node.subtitle) : "");
  const arcHeight = props.node.height !== undefined ? resolveChartHeight(props.node.height) : ARC_DEFAULT_HEIGHT;

  return (
    <ChartCardShell title={title()}>
      <If when={plotability().plotable} else={<ChartEmptyState message={nonPlotableMessage(plotability())} />}>
        <View class="relative w-full items-center justify-center" style={{ height: arcHeight }}>
          <Plot<Record<string, never>>
            data={EMPTY_ARC_DATA}
            interactive={false}
            accessibilityLabel={title() || t("uiBlock.chartA11y")}
            class="w-full"
            style={{ height: arcHeight }}
          >
            <Arc
              startAngle={0}
              endAngle={TAU}
              innerRadius="68%"
              outerRadius="88%"
              style={{ fill: token("control-track") }}
            />
            <If when={metrics().endAngle > 0.001}>
              <Arc
                startAngle={0}
                endAngle={metrics().endAngle}
                innerRadius="68%"
                outerRadius="88%"
                cornerRadius={metrics().ratio < 0.999 ? 6 : 0}
                style={{ fill: arcColor() }}
              />
            </If>
          </Plot>
          <View class="absolute inset-0 items-center justify-center px-10" style={{ pointerEvents: "none" }}>
            <Text class={`line-clamp-1 ${uiText(22, 600, 28)} tabular-nums text-foreground`}>{centerValue()}</Text>
            <If when={subtitle() !== ""}>
              <Text class={`line-clamp-2 text-center ${uiText("xs", 400, 16)} text-muted-foreground`}>
                {subtitle()}
              </Text>
            </If>
          </View>
        </View>
      </If>
    </ChartCardShell>
  );
}

function UiSankeyChartView(props: { node: UiSankeyChartNode; ctx: UiNodeRenderContext }) {
  const hoveredIndex = signal<number | null>(null);
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const plotability = computed(() => checkUiChartPlotable(props.node));
  const sankeyLayout = computed(() => resolveSankeyLayoutParams(props.node));
  const sankeyData = computed(() => buildSankeyPlotData(props.node, (raw) => props.ctx.formatText(raw)));
  const canPlot = () => plotability().plotable && sankeyLayout().plotable;
  const fallbackMessage = () => (plotability().plotable ? t("uiBlock.chartUnsafe") : nonPlotableMessage(plotability()));

  const hoveredNode = () => {
    const idx = hoveredIndex();
    if (idx === null || idx < 0) return null;
    const nodes = sankeyData().nodes;
    return idx < nodes.length ? nodes[idx]! : null;
  };

  const tooltip = () => {
    const node = hoveredNode();
    if (!node) return undefined;
    return (
      <View class={`gap-0.5 ${RADIUS.md} border border-border bg-popover px-2.5 py-1.5 shadow-sm`}>
        <Text class={`${uiText("xs", 600)} text-popover-foreground`}>{node.displayLabel}</Text>
        <If when={node.inflow > 0}>
          <Text class={`${uiText("xs")} tabular-nums text-muted-foreground`}>
            {`${t("uiBlock.sankeyInflow")}: ${formatCompactChartNumber(node.inflow)}`}
          </Text>
        </If>
        <If when={node.outflow > 0}>
          <Text class={`${uiText("xs")} tabular-nums text-muted-foreground`}>
            {`${t("uiBlock.sankeyOutflow")}: ${formatCompactChartNumber(node.outflow)}`}
          </Text>
        </If>
      </View>
    );
  };

  return (
    <ChartCardShell title={title()}>
      <If when={canPlot()} else={<ChartEmptyState message={fallbackMessage()} />}>
        <View class="w-full px-14 py-3">
          <Plot<SankeyPlotNodeDatum>
            data={sankeyData().nodes}
            interactive
            accessibilityLabel={title() || t("uiBlock.chartA11y")}
            tooltipPlacement="pointer"
            tooltipOffset={10}
            tooltipContent={tooltip()}
            onHoverChange={({ index }) => hoveredIndex.set(index)}
            class="w-full"
            style={{ height: sankeyLayout().height }}
          >
            <Sankey<SankeyPlotNodeDatum>
              links={sankeyData().links}
              nodeWidth={14}
              nodePadding={sankeyLayout().nodePadding}
              nodeCornerRadius={3}
              hoverDim={0.7}
              nodeClass={(d, index) => resolveSankeyNodeFillClass(d.color, index)}
              linkClass="fill-foreground/15"
              nodeLabel="displayLabel"
              valueLabel={(_d, val) => formatCompactChartNumber(val)}
              nodeLabelClass={`${uiText("xs")} px-2 text-muted-foreground max-w-[92px] truncate`}
              valueLabelClass={`${uiText("xs", 600)} tabular-nums text-foreground`}
            />
          </Plot>
        </View>
      </If>
    </ChartCardShell>
  );
}

function UiTreemapChartView(props: { node: UiTreemapChartNode; ctx: UiNodeRenderContext }) {
  const hoveredIndex = signal<number | null>(null);
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const plotability = computed(() => checkUiChartPlotable(props.node));
  const { palette } = useReactiveChartPalette();
  const spec = computed(() =>
    buildTreemapPlotSpec(props.node.items, (raw) => props.ctx.formatText(raw), palette(), resolveUiThemeToken),
  );
  const chartHeight = resolveChartHeight(props.node.height);

  const hoveredItem = () => {
    const idx = hoveredIndex();
    if (idx === null || idx < 0) return null;
    const rows = spec().data;
    return idx < rows.length ? rows[idx]! : null;
  };

  const tooltip = () => {
    const item = hoveredItem();
    if (!item) return undefined;
    return (
      <View class={`gap-0.5 ${RADIUS.md} border border-border bg-popover px-2.5 py-1.5 shadow-sm`}>
        <Text class={`${uiText("xs", 600)} text-popover-foreground`}>{item.displayLabel}</Text>
        <If when={item.parentLabel}>{(parent) => <Text class={`${uiText("xs")} text-faint`}>{parent()}</Text>}</If>
        <If when={!item.isGroup && item.value > 0}>
          <Text class={`${uiText("xs", 500)} tabular-nums text-muted-foreground`}>
            {formatCompactChartNumber(item.value)}
          </Text>
        </If>
      </View>
    );
  };

  return (
    <ChartCardShell title={title()}>
      <If when={plotability().plotable} else={<ChartEmptyState message={nonPlotableMessage(plotability())} />}>
        <View class="w-full py-1">
          <Plot<TreemapPlotDatum>
            data={spec().data}
            colorScale={{ type: "ordinal", domain: spec().domain, range: spec().range }}
            interactive
            accessibilityLabel={title() || t("uiBlock.chartA11y")}
            tooltipPlacement="pointer"
            tooltipOffset={10}
            tooltipContent={tooltip()}
            onHoverChange={({ index }) => hoveredIndex.set(index)}
            class="w-full"
            style={{ height: chartHeight }}
          >
            <Treemap<TreemapPlotDatum>
              id="id"
              parent="parent"
              value="value"
              color="id"
              cornerRadii={4}
              paddingInner={spec().hasGroups ? [4, 2] : 3}
              paddingOuter={spec().hasGroups ? 3 : 0}
              paddingTop={spec().hasGroups ? 20 : 0}
              groupClass={spec().hasGroups ? "fill-muted/70 stroke-border" : undefined}
              label="displayLabel"
              valueLabel={(_d, val) => formatCompactChartNumber(val)}
              groupLabel="displayLabel"
              labelClass={`${uiText("xs", 500)} p-1.5 text-foreground data-dark:text-white`}
              valueLabelClass={`${uiText("xs")} tabular-nums text-foreground/80 data-dark:text-white/85`}
              groupLabelClass={`${uiText("xs", 600)} px-1.5 py-0.5 text-muted-foreground`}
              inactiveOpacity={0.35}
              hoverClass="rounded-sm outline-2 outline-foreground"
            />
          </Plot>
        </View>
      </If>
    </ChartCardShell>
  );
}

function UiRadarChartView(props: { node: UiTabularChartNode; ctx: UiNodeRenderContext }) {
  const hoveredIndex = signal<number | null>(null);
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const seriesLabel = (s: UiTabularChartNode["series"][number]): string =>
    s.label ? props.ctx.formatText(s.label) : s.key;
  const rows = computed<ChartDatum[]>(() => [...filterChartData(props.node, props.ctx.scope())]);
  const plotability = computed(() => checkUiChartPlotable(props.node, rows()));
  const radarMetrics = computed(() => computeRadarMetrics(props.node.series, rows()));
  const { palette, semanticColors } = useReactiveChartPalette();
  const seriesColor = (color: string | undefined, idx: number): string =>
    resolveChartSeriesColor(color, idx, palette(), semanticColors(), resolveUiThemeToken);

  const radarDiameter = resolveChartHeight(props.node.height);
  const labelPadX = 68;
  const labelPadY = 22;
  const stageWidth = radarDiameter + labelPadX * 2;
  const stageHeight = radarDiameter + labelPadY * 2;

  const axisLabels = computed<readonly string[]>(() =>
    rows().map((row) => (Object.hasOwn(row, props.node.xKey) ? String(row[props.node.xKey]) : "")),
  );
  const spokeLabels = computed(() =>
    computeRadarSpokeLabels(axisLabels(), stageWidth / 2, stageHeight / 2, (radarDiameter / 2) * 0.89),
  );

  const hoveredRow = () => {
    const idx = hoveredIndex();
    if (idx === null || idx < 0) return null;
    const list = rows();
    return idx < list.length ? list[idx]! : null;
  };

  const tooltip = () => {
    const row = hoveredRow();
    if (!row) return undefined;
    const axisName = Object.hasOwn(row, props.node.xKey) ? String(row[props.node.xKey]) : "";
    return (
      <View class={`gap-1 ${RADIUS.md} border border-border bg-popover px-2.5 py-1.5 shadow-sm`}>
        <If when={axisName !== ""}>
          <Text class={`${uiText("xs", 600)} text-popover-foreground`}>{axisName}</Text>
        </If>
        <Each of={props.node.series}>
          {(s, idx) => {
            const val = Object.hasOwn(row, s().key) ? row[s().key] : undefined;
            return (
              <View class="flex-row items-center gap-1.5">
                <View class="size-2 shrink-0 rounded-full" style={{ backgroundColor: seriesColor(s().color, idx()) }} />
                <Text class={`${uiText("xs")} text-muted-foreground`}>{seriesLabel(s())}</Text>
                <Text class={`${uiText("xs", 500)} tabular-nums text-popover-foreground`}>
                  {val === undefined ? "—" : String(val)}
                </Text>
              </View>
            );
          }}
        </Each>
      </View>
    );
  };

  return (
    <ChartCardShell title={title()}>
      <If when={plotability().plotable} else={<ChartEmptyState message={nonPlotableMessage(plotability())} />}>
        <Scroll horizontal class="w-full">
          <View class="min-w-full items-center py-0.5">
            <View class="relative" style={{ width: stageWidth, height: stageHeight }}>
              <Plot<ChartDatum>
                data={rows()}
                yScale={{ type: "linear", domain: [0, radarMetrics().domainMax] }}
                interactive
                accessibilityLabel={title() || t("uiBlock.chartA11y")}
                dotClass="size-2 rounded-full border-2 border-card bg-primary"
                tooltipPlacement="pointer"
                tooltipOffset={10}
                tooltipContent={tooltip()}
                onHoverChange={({ index }) => hoveredIndex.set(index)}
                style={{
                  position: "absolute",
                  left: labelPadX,
                  top: labelPadY,
                  width: radarDiameter,
                  height: radarDiameter,
                }}
              >
                <RadialGrid
                  rings={[...radarMetrics().rings]}
                  spokes
                  outerRadius="76%"
                  class="stroke-border/80"
                  style={{ strokeWidth: 1 }}
                />
                <Each of={props.node.series}>
                  {(s, idx) => {
                    const color = () => seriesColor(s().color, idx());
                    return (
                      <RadialLine<ChartDatum>
                        radius={s().key}
                        outerRadius="76%"
                        closed
                        dot
                        dotClass="size-1.5 rounded-full"
                        dotStyle={{ backgroundColor: color() }}
                        style={{ stroke: color(), strokeWidth: 2, fill: hexWithAlpha(color(), 0.18) }}
                        hoverDotStyle={{ backgroundColor: color() }}
                      />
                    );
                  }}
                </Each>
              </Plot>
              <Each of={spokeLabels()}>
                {(lbl) => {
                  const boxWidth = () => (lbl().align === "center" ? 96 : 64);
                  const boxLeft = () => {
                    const item = lbl();
                    if (item.align === "center") return item.x - 48;
                    if (item.align === "left") return item.x + 2;
                    return item.x - 66;
                  };
                  const textAlignClass = () =>
                    lbl().align === "center" ? "text-center" : lbl().align === "left" ? "text-left" : "text-right";
                  return (
                    <View
                      style={{
                        position: "absolute",
                        left: boxLeft(),
                        top: lbl().y - 8,
                        width: boxWidth(),
                        pointerEvents: "none",
                      }}
                    >
                      <Text class={`line-clamp-1 ${textAlignClass()} ${uiText(11, 500, 15)} text-muted-foreground`}>
                        {lbl().text}
                      </Text>
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
        </Scroll>
        <View class="flex-row flex-wrap items-center gap-x-3 gap-y-1 pt-0.5">
          <Each of={props.node.series}>
            {(s, idx) => (
              <View class="flex-row items-center gap-1.5">
                <View class="size-2 shrink-0 rounded-full" style={{ backgroundColor: seriesColor(s().color, idx()) }} />
                <Text class={`${uiText("xs")} text-muted-foreground`}>{seriesLabel(s())}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </ChartCardShell>
  );
}

function UiTabularChartView(props: { node: UiTabularChartNode; ctx: UiNodeRenderContext }) {
  const hoveredIndex = signal<number | null>(null);
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const seriesLabel = (s: UiTabularChartNode["series"][number]): string =>
    s.label ? props.ctx.formatText(s.label) : s.key;
  // Filter against `scope()` so `filterByState.stateKey` seamlessly supports both raw `state` and `computed` keys.
  const rows = computed<ChartDatum[]>(() => [...filterChartData(props.node, props.ctx.scope())]);
  // M1 + S2: always gate `<Plot>` through `checkUiChartPlotable` so unsafe domains, zero totals, or empty rows
  // never reach NSH `<Plot>`; single-point line/area data falls back to an explicit `<Dot>` plot.
  const plotability = computed(() => checkUiChartPlotable(props.node, rows()));
  const singlePoint = computed(() => {
    const p = plotability();
    return !p.plotable && p.reason === "insufficient_points" ? buildSinglePointPlotSpec(props.node, rows()) : null;
  });
  // R2-S2: sparse multi-series line/area charts where a specific series has only 1 valid point render an explicit
  // `<Dot>` marker for that series so it remains visible alongside multi-point series.
  const singlePointSeriesSet = computed<ReadonlySet<string>>(() => {
    const p = plotability();
    if (!p.plotable || !p.singlePointSeries || p.singlePointSeries.length === 0) return EMPTY_SERIES_SET;
    return new Set(p.singlePointSeries);
  });
  const chartHeight = resolveChartHeight(props.node.height);

  // Reactive palette & semantic token map: automatically follows light/dark appearance and custom theme.json.
  const { palette, semanticColors } = useReactiveChartPalette();
  const seriesColor = (color: string | undefined, idx: number): string =>
    resolveChartSeriesColor(color, idx, palette(), semanticColors(), resolveUiThemeToken);

  // M11: shared deterministic OrdinalScale over the full unfiltered dataset keeps pie slices and legend in sync
  // across duplicate categories and active filters.
  const pieScale = computed(() => buildPieColorScale(props.node.data, props.node.xKey, palette()));
  const pieLegendCategories = computed<readonly string[]>(() => {
    if (props.node.kind !== "pie") return [];
    const valueKey = props.node.series[0]!.key;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const row of rows()) {
      const val = Object.hasOwn(row, valueKey) ? row[valueKey] : undefined;
      if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) continue;
      const cat = normalizePieCategory(row, props.node.xKey);
      if (seen.has(cat)) continue;
      seen.add(cat);
      out.push(cat);
    }
    return out;
  });

  const hoveredRow = () => {
    const idx = hoveredIndex();
    if (idx === null || idx < 0) return null;
    const sp = singlePoint();
    if (sp) return idx === 0 ? sp.row : null;
    const list = rows();
    return idx < list.length ? list[idx]! : null;
  };

  const pieTotal = computed(() => {
    const p = plotability();
    if (p.plotable && p.pieTotal !== undefined) return p.pieTotal;
    return 0;
  });

  const tooltip = () => {
    const row = hoveredRow();
    if (!row) return undefined;
    const xLabel = Object.hasOwn(row, props.node.xKey) ? String(row[props.node.xKey]) : "";
    if (props.node.kind === "pie") {
      const first = props.node.series[0]!;
      const rawVal = Object.hasOwn(row, first.key) ? row[first.key] : undefined;
      const numeric = typeof rawVal === "number" ? rawVal : 0;
      const total = pieTotal();
      const pct = total > 0 ? ` (${Math.round((numeric / total) * 100)}%)` : "";
      return (
        <View class={`gap-0.5 ${RADIUS.md} border border-border bg-popover px-2.5 py-1.5 shadow-sm`}>
          <Text class={`${uiText("xs", 600)} text-popover-foreground`}>{xLabel}</Text>
          <Text class={`${uiText("xs")} tabular-nums text-muted-foreground`}>
            {`${seriesLabel(first)}: ${numeric}${pct}`}
          </Text>
        </View>
      );
    }
    return (
      <View class={`gap-1 ${RADIUS.md} border border-border bg-popover px-2.5 py-1.5 shadow-sm`}>
        <If when={xLabel !== ""}>
          <Text class={`${uiText("xs", 600)} text-popover-foreground`}>{xLabel}</Text>
        </If>
        <Each of={props.node.series}>
          {(s, idx) => {
            const val = Object.hasOwn(row, s().key) ? row[s().key] : undefined;
            return (
              <View class="flex-row items-center gap-1.5">
                <View class="size-2 shrink-0 rounded-full" style={{ backgroundColor: seriesColor(s().color, idx()) }} />
                <Text class={`${uiText("xs")} text-muted-foreground`}>{seriesLabel(s())}</Text>
                <Text class={`${uiText("xs", 500)} tabular-nums text-popover-foreground`}>
                  {val === undefined ? "—" : String(val)}
                </Text>
              </View>
            );
          }}
        </Each>
      </View>
    );
  };

  // M11: wrap `formatXTick` inside a `computed` depending on `xLabels` so filtering passes a fresh function
  // reference to NSH `<PlotAxis format={...}>` and immediately refreshes axis tick labels.
  const xLabels = computed<readonly string[]>(() =>
    rows().map((row) => (Object.hasOwn(row, props.node.xKey) ? String(row[props.node.xKey]) : "")),
  );
  const formatXTick = computed<(val: number) => string>(() => {
    const labels = xLabels();
    return (val: number) => labels[Math.round(val)] ?? "";
  });
  const formatSingleXTick = computed<(val: number) => string>(() => {
    const sp = singlePoint();
    const label = sp && Object.hasOwn(sp.row, props.node.xKey) ? String(sp.row[props.node.xKey]) : "";
    return (val: number) => (Math.round(val) === 0 ? label : "");
  });

  return (
    <ChartCardShell title={title()}>
      <If
        when={plotability().plotable}
        else={
          <If when={singlePoint()} else={<ChartEmptyState message={nonPlotableMessage(plotability())} />}>
            {(sp) => (
              <>
                <View class="w-full pb-6 pl-11 pr-3 pt-2">
                  <Plot<ChartDatum>
                    data={[sp().row]}
                    xScale={{ type: "band", paddingInner: 0.4, paddingOuter: 0.4 }}
                    yScale={{ type: "linear", domain: sp().domain }}
                    interactive
                    accessibilityLabel={title() || t("uiBlock.chartA11y")}
                    dotClass="size-2.5 rounded-full border-2 border-card bg-primary"
                    tooltipPlacement="top"
                    tooltipOffset={8}
                    tooltipContent={tooltip()}
                    onHoverChange={({ index }) => hoveredIndex.set(index)}
                    class="w-full"
                    style={{ height: chartHeight }}
                  >
                    <Grid ticks={4} class="stroke-border/70" style={{ strokeWidth: 1 }} />
                    <PlotAxis placement="left" ticks={4} labelClass={`${uiText("xs")} pr-2 tabular-nums text-faint`} />
                    <PlotAxis
                      placement="bottom"
                      ticks={1}
                      format={formatSingleXTick()}
                      labelClass={`${uiText("xs")} pt-1.5 text-faint`}
                    />
                    <Each of={props.node.series}>
                      {(s, idx) => {
                        const color = () => seriesColor(s().color, idx());
                        return (
                          <Dot<ChartDatum>
                            value={s().key}
                            r={5}
                            style={{ fill: color() }}
                            hoverDotStyle={{ backgroundColor: color() }}
                          />
                        );
                      }}
                    </Each>
                  </Plot>
                </View>
                <View class="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
                  <View class="flex-row flex-wrap items-center gap-x-3 gap-y-1">
                    <Each of={props.node.series}>
                      {(s, idx) => {
                        const val = () => (Object.hasOwn(sp().row, s().key) ? sp().row[s().key] : undefined);
                        return (
                          <View class="flex-row items-center gap-1.5">
                            <View
                              class="size-2 shrink-0 rounded-full"
                              style={{ backgroundColor: seriesColor(s().color, idx()) }}
                            />
                            <Text class={`${uiText("xs")} text-muted-foreground`}>{seriesLabel(s())}</Text>
                            <Text class={`${uiText("xs", 500)} tabular-nums text-foreground`}>
                              {val() === undefined ? "—" : String(val())}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                  <Text class={`${uiText("xs")} text-faint`}>{t("uiBlock.chartSinglePoint")}</Text>
                </View>
              </>
            )}
          </If>
        }
      >
        <If
          when={props.node.kind === "pie"}
          else={
            <View class="w-full pb-6 pl-11 pr-3 pt-2">
              <Plot<ChartDatum>
                data={rows()}
                xScale={
                  props.node.kind === "bar"
                    ? { type: "band", paddingInner: 0.28, paddingOuter: 0.14, maxBandWidth: 48, groupPadding: 0.14 }
                    : { type: "point" }
                }
                yScale={{ type: "linear" }}
                interactive
                accessibilityLabel={title() || t("uiBlock.chartA11y")}
                crossLineClass={props.node.kind === "bar" ? "w-full rounded-sm bg-foreground/5" : "w-px bg-border"}
                dotClass="size-2 rounded-full border-2 border-card bg-primary"
                tooltipPlacement="top"
                tooltipOffset={8}
                tooltipContent={tooltip()}
                onHoverChange={({ index }) => hoveredIndex.set(index)}
                class="w-full"
                style={{ height: chartHeight }}
              >
                <Grid ticks={4} class="stroke-border/70" style={{ strokeWidth: 1 }} />
                <PlotAxis placement="left" ticks={4} labelClass={`${uiText("xs")} pr-2 tabular-nums text-faint`} />
                <PlotAxis
                  placement="bottom"
                  ticks={Math.min(rows().length, 6)}
                  format={formatXTick()}
                  labelClass={`${uiText("xs")} pt-1.5 text-faint`}
                />
                <Each of={props.node.series}>
                  {(s, idx) => {
                    const color = () => seriesColor(s().color, idx());
                    if (props.node.kind === "bar") {
                      return (
                        <Bar<ChartDatum>
                          value={s().key}
                          cornerRadii={{ topLeft: 4, topRight: 4 }}
                          inactiveOpacity={0.45}
                          style={{ fill: color() }}
                        />
                      );
                    }
                    const isSparseSinglePoint = () => singlePointSeriesSet().has(s().key);
                    if (props.node.kind === "area") {
                      return (
                        <If
                          when={isSparseSinglePoint()}
                          else={
                            <Area<ChartDatum>
                              y1={s().key}
                              curve="natural"
                              style={{ fill: hexWithAlpha(color(), 0.22), stroke: color(), strokeWidth: 2 }}
                              hoverDotStyle={{ backgroundColor: color() }}
                            />
                          }
                        >
                          <Dot<ChartDatum>
                            value={s().key}
                            r={4.5}
                            style={{ fill: color() }}
                            hoverDotStyle={{ backgroundColor: color() }}
                          />
                        </If>
                      );
                    }
                    return (
                      <If
                        when={isSparseSinglePoint()}
                        else={
                          <Line<ChartDatum>
                            y={s().key}
                            curve="natural"
                            style={{ stroke: color(), strokeWidth: 2 }}
                            hoverDotStyle={{ backgroundColor: color() }}
                          />
                        }
                      >
                        <Dot<ChartDatum>
                          value={s().key}
                          r={4.5}
                          style={{ fill: color() }}
                          hoverDotStyle={{ backgroundColor: color() }}
                        />
                      </If>
                    );
                  }}
                </Each>
              </Plot>
            </View>
          }
        >
          <View class="w-full items-center py-1">
            <Plot<ChartDatum>
              data={rows()}
              colorScale={{ type: "ordinal", domain: pieScale().domain, range: pieScale().range }}
              interactive
              accessibilityLabel={title() || t("uiBlock.chartA11y")}
              tooltipPlacement="pointer"
              tooltipOffset={10}
              tooltipContent={tooltip()}
              onHoverChange={({ index }) => hoveredIndex.set(index)}
              class="w-full"
              style={{ height: chartHeight }}
            >
              <Pie<ChartDatum>
                value={props.node.series[0]!.key}
                color={(d) => normalizePieCategory(d, props.node.xKey)}
                innerRadius="52%"
                outerRadius="88%"
                padAngle={0.025}
                cornerRadius={4}
                hoverLift={5}
                hoverDim={0.35}
              />
            </Plot>
          </View>
        </If>
        <View class="flex-row flex-wrap items-center gap-x-3 gap-y-1 pt-0.5">
          <If
            when={props.node.kind === "pie"}
            else={
              <Each of={props.node.series}>
                {(s, idx) => (
                  <View class="flex-row items-center gap-1.5">
                    <View
                      class="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: seriesColor(s().color, idx()) }}
                    />
                    <Text class={`${uiText("xs")} text-muted-foreground`}>{seriesLabel(s())}</Text>
                  </View>
                )}
              </Each>
            }
          >
            <Each of={pieLegendCategories()}>
              {(cat, idx) => (
                <View class="flex-row items-center gap-1.5">
                  <View class="size-2 shrink-0 rounded-full" style={{ backgroundColor: pieScale().colorOf(cat()) }} />
                  <Text class={`${uiText("xs")} text-muted-foreground`}>{cat() || `#${idx() + 1}`}</Text>
                </View>
              )}
            </Each>
          </If>
        </View>
      </If>
    </ChartCardShell>
  );
}

export function renderUiChartNode(node: UiChartNode, ctx: UiNodeRenderContext): JSX.Element {
  switch (node.kind) {
    case "arc":
      return <UiArcChartView node={node} ctx={ctx} />;
    case "sankey":
      return <UiSankeyChartView node={node} ctx={ctx} />;
    case "treemap":
      return <UiTreemapChartView node={node} ctx={ctx} />;
    case "radar":
      return <UiRadarChartView node={node} ctx={ctx} />;
    case "bar":
    case "line":
    case "area":
    case "pie":
      return <UiTabularChartView node={node} ctx={ctx} />;
  }
}
