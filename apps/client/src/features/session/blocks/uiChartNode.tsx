// GPU-accelerated chart node renderer for `UI_NODE_REGISTRY` (`chart` via `nsh/base/plot`).
import { computed, type JSX, signal, Text, token, View } from "nsh";
import { Area, Bar, Dot, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
import type { UiChartNode } from "@suco/shared";
import { RADIUS } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import {
  buildPieColorScale,
  buildSinglePointPlotSpec,
  checkUiChartPlotable,
  DEFAULT_CHART_TOKEN_KEYS,
  filterChartData,
  hexWithAlpha,
  normalizePieCategory,
  resolveChartHeight,
  resolveChartSeriesColor,
} from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";

const EMPTY_SERIES_SET: ReadonlySet<string> = new Set();

type ChartDatum = Readonly<Record<string, string | number>>;

function UiChartView(props: { node: UiChartNode; ctx: UiNodeRenderContext }) {
  const hoveredIndex = signal<number | null>(null);
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const seriesLabel = (s: UiChartNode["series"][number]): string => (s.label ? props.ctx.formatText(s.label) : s.key);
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

  const seriesColor = (color: string | undefined, idx: number): string =>
    resolveChartSeriesColor(color, idx, palette(), semanticColors());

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

  const nonPlotableMessage = () => {
    const p = plotability();
    return !p.plotable && p.reason === "empty" ? t("uiBlock.chartEmpty") : t("uiBlock.chartUnsafe");
  };

  return (
    <View class={`w-full gap-2 ${RADIUS.lg} border border-border/80 bg-background/70 p-3`}>
      <If when={title() !== ""}>
        <View selectable>
          <Text class={`${uiText(13, 600, 18)} text-foreground`}>{title()}</Text>
        </View>
      </If>
      <If
        when={plotability().plotable}
        else={
          <If
            when={singlePoint()}
            else={
              <View class="items-center justify-center py-6">
                <Text class={`${uiText("xs")} text-faint`}>{nonPlotableMessage()}</Text>
              </View>
            }
          >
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
    </View>
  );
}

export function renderUiChartNode(node: UiChartNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiChartView node={node} ctx={ctx} />;
}
