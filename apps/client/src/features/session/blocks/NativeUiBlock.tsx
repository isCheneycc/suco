// Intelligent UI L1 native zero-WebView renderer for validated `suco-ui` blocks.
// Renders all 11 whitelisted declarative nodes (`stack`, `card`, `metric`, `callout`, `text`, `table`, `tabs`,
// `toggle`, `slider`, `choice`, `chart` via GPU-accelerated `nsh/base/plot`) backed by local signal state,
// guarded by an isolated `<ErrorBoundary>` with graceful `fallbackText` degradation.
import { computed, effect, ErrorBoundary, type JSX, Scroll, signal, Text, token, untracked, View } from "nsh";
import {
  Button as BaseButton,
  Slider,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
} from "nsh/base";
import { Area, Bar, Dot, Grid, Line, Pie, Plot, PlotAxis } from "nsh/base/plot";
import { type ContentBlockEnvelope, UI_BLOCK_TYPE, UI_BLOCK_VERSION } from "@suco/protocol/client";
import {
  type CompiledUiBlock,
  evaluateUiCondition,
  interpolateUiTemplate,
  type UiBlockNode,
  type UiCalloutNode,
  type UiCardNode,
  type UiChartNode,
  type UiChoiceNode,
  type UiMetricNode,
  type UiSliderNode,
  type UiStackNode,
  type UiStatePrimitive,
  type UiStateRecord,
  type UiTableNode,
  type UiTabsNode,
  type UiTextNode,
  type UiToggleNode,
} from "@suco/shared";
import { Button, Choice, Icon, type IconName, RADIUS, ThinkingOrb, Toggle } from "../../../components/index.ts";
import { codeFont, codeText, uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { describeFailure } from "../../../services/host.ts";
import {
  buildPieColorScale,
  buildSinglePointPlotSpec,
  checkUiChartPlotable,
  clampSliderBounds,
  clampSliderValue,
  compileUiBlockCached,
  DEFAULT_CHART_TOKEN_KEYS,
  filterChartData,
  formatBoundedJsonPreview,
  formatSliderValue,
  formatUiTableCell,
  hashUiBlockInput,
  hexWithAlpha,
  loadUiBlockState,
  normalizePieCategory,
  resolveChartHeight,
  resolveChartSeriesColor,
  saveUiBlockState,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  uiBlockStateKey,
  updateUiStateKey,
} from "../../../stores/uiBlockRuntime.ts";

interface UiRenderEnv {
  readonly state: () => Readonly<UiStateRecord>;
  readonly setKey: (key: string, value: UiStatePrimitive) => void;
}

const STACK_GAP_CLASS: Record<UiStackNode["gap"], string> = {
  sm: "gap-2",
  md: "gap-3",
  lg: "gap-4",
};

const METRIC_DELTA_CLASS: Record<UiMetricNode["tone"], string> = {
  neutral: "text-muted-foreground",
  positive: "text-success",
  negative: "text-destructive",
  accent: "text-primary",
};

const CALLOUT_STYLE: Record<UiCalloutNode["tone"], { box: string; icon: IconName; iconClass: string }> = {
  info: { box: "border-link/30 bg-link/10", icon: "info", iconClass: "text-link" },
  success: { box: "border-success/30 bg-success/10", icon: "checkCircle", iconClass: "text-success" },
  warning: { box: "border-warning/30 bg-warning/10", icon: "warning", iconClass: "text-warning" },
  error: { box: "border-destructive/30 bg-destructive/10", icon: "alertCircle", iconClass: "text-destructive" },
};

const CHOICE_INLINE_LIMIT = 5;

/** Gentle streaming placeholder shown while a ```` ```suco-ui ```` block has not closed yet. */
export function UiBlockStreamingPlaceholder() {
  return (
    <View class={`my-1.5 flex-row items-center gap-2 ${RADIUS.xl} border border-border/80 bg-muted/40 px-3.5 py-2.5`}>
      <ThinkingOrb size={14} />
      <Text class={`${uiText("xs")} text-muted-foreground`}>{t("uiBlock.building")}</Text>
    </View>
  );
}

const EMPTY_SERIES_SET: ReadonlySet<string> = new Set();

/** Graceful degraded card when a `suco-ui` / content block fails validation, exceeds budget, or hits a render error. */
export function UiBlockFallbackCard(props: {
  fallbackText: string;
  /** Raw fenced string payload, if applicable (sliced lazily on expand). */
  raw?: string;
  /** Structured payload/envelope serialized lazily & incrementally to a bounded compact preview ONLY when expanded (R2-M4). */
  rawValue?: unknown;
  detail?: string;
  onRetry?: () => void;
}) {
  const showRaw = signal(false);
  const hasRaw = () => (props.raw !== undefined && props.raw.trim() !== "") || props.rawValue !== undefined;
  const rawPreview = computed(() => {
    if (!showRaw()) return "";
    if (props.rawValue !== undefined) return formatBoundedJsonPreview(props.rawValue, 4096);
    return formatBoundedJsonPreview(props.raw ?? "", 4096);
  });
  return (
    <View selectable class={`my-1.5 gap-2 ${RADIUS.xl} border border-border bg-muted/40 px-3.5 py-3`}>
      <View class="flex-row items-center gap-2">
        <Icon name="warning" size={14} class="shrink-0 text-warning" />
        <Text class={`min-w-0 flex-1 ${uiText("xs", 500)} text-foreground`}>{t("uiBlock.fallbackTitle")}</Text>
        <If when={props.onRetry}>
          {(retry) => <Button label={t("common.retry")} variant="ghost" size="sm" compact onPress={retry()} />}
        </If>
        <If when={hasRaw()}>
          <BaseButton
            accessibilityLabel={showRaw() ? t("uiBlock.hideRaw") : t("uiBlock.showRaw")}
            expanded={showRaw()}
            onPress={() => showRaw.set(!untracked(showRaw))}
            class={`cursor-pointer ${RADIUS.md} px-1.5 py-0.5 hover:bg-accent`}
          >
            <Text class={`${uiText("xs")} text-muted-foreground`}>
              {showRaw() ? t("uiBlock.hideRaw") : t("uiBlock.showRaw")}
            </Text>
          </BaseButton>
        </If>
      </View>
      <If when={props.fallbackText.trim() !== ""}>
        <Text class={`${uiText(13, 400, 19)} text-foreground`}>{props.fallbackText}</Text>
      </If>
      <If when={props.detail}>{(detail) => <Text class={`${uiText("xs")} text-faint`}>{detail()}</Text>}</If>
      <If when={showRaw()}>
        <View class={`${RADIUS.md} border border-border/70 bg-background/80 px-2.5 py-2`} selectable>
          <Text class={`${codeFont()} ${codeText()} text-muted-foreground`}>{rawPreview()}</Text>
        </View>
      </If>
    </View>
  );
}

function UiBlockErrorFallback(props: {
  error: unknown;
  reset: () => void;
  identity: () => string;
  input: () => string | ContentBlockEnvelope;
  fallbackText: string;
}) {
  const failedIdentity = untracked(props.identity);
  effect(() => {
    if (props.identity() !== failedIdentity) props.reset();
  });
  return (
    <UiBlockFallbackCard
      fallbackText={props.fallbackText}
      raw={(() => {
        const v = props.input();
        return typeof v === "string" ? v : undefined;
      })()}
      rawValue={(() => {
        const v = props.input();
        return typeof v === "string" ? undefined : v;
      })()}
      detail={t("uiBlock.renderError", { error: describeFailure(props.error) })}
      onRetry={props.reset}
    />
  );
}

function renderNode(node: UiBlockNode, env: UiRenderEnv): JSX.Element {
  return (
    <If when={evaluateUiCondition(node.visibleWhen, env.state())}>
      {(() => {
        switch (node.type) {
          case "stack":
            return <UiStackView node={node} env={env} />;
          case "card":
            return <UiCardView node={node} env={env} />;
          case "metric":
            return <UiMetricView node={node} env={env} />;
          case "callout":
            return <UiCalloutView node={node} env={env} />;
          case "text":
            return <UiTextView node={node} env={env} />;
          case "table":
            return <UiTableView node={node} env={env} />;
          case "tabs":
            return <UiTabsView node={node} env={env} />;
          case "toggle":
            return <UiToggleView node={node} env={env} />;
          case "slider":
            return <UiSliderView node={node} env={env} />;
          case "choice":
            return <UiChoiceView node={node} env={env} />;
          case "chart":
            return <UiChartView node={node} env={env} />;
        }
      })()}
    </If>
  );
}

function UiStackView(props: { node: UiStackNode; env: UiRenderEnv }) {
  const horizontal = props.node.direction === "horizontal";
  const gap = STACK_GAP_CLASS[props.node.gap];
  if (!horizontal) {
    return (
      <View class={`w-full ${gap}`}>
        <Each of={props.node.children}>{(child) => renderNode(child(), props.env)}</Each>
      </View>
    );
  }
  return (
    <View class={`w-full flex-row flex-wrap items-stretch ${gap}`}>
      <Each of={props.node.children}>
        {(child) => (
          <If when={evaluateUiCondition(child().visibleWhen, props.env.state())}>
            <View class="min-w-[140px] flex-1">{renderNode(child(), props.env)}</View>
          </If>
        )}
      </Each>
    </View>
  );
}

function UiCardView(props: { node: UiCardNode; env: UiRenderEnv }) {
  const title = () => (props.node.title ? interpolateUiTemplate(props.node.title, props.env.state()) : "");
  const subtitle = () => (props.node.subtitle ? interpolateUiTemplate(props.node.subtitle, props.env.state()) : "");
  return (
    <View class={`w-full gap-3 ${RADIUS.xl} border border-border bg-card p-3.5`}>
      <If when={title() !== "" || subtitle() !== ""}>
        <View selectable class="gap-0.5">
          <If when={title() !== ""}>
            <Text class={`${uiText(14, 600, 20)} text-foreground`}>{title()}</Text>
          </If>
          <If when={subtitle() !== ""}>
            <Text class={`${uiText("xs", 400, 17)} text-muted-foreground`}>{subtitle()}</Text>
          </If>
        </View>
      </If>
      <If when={props.node.children.length > 0}>
        <View class="gap-2.5">
          <Each of={props.node.children}>{(child) => renderNode(child(), props.env)}</Each>
        </View>
      </If>
    </View>
  );
}

function UiMetricView(props: { node: UiMetricNode; env: UiRenderEnv }) {
  const label = () => interpolateUiTemplate(props.node.label, props.env.state());
  const value = () => interpolateUiTemplate(props.node.value, props.env.state());
  const delta = () => (props.node.delta ? interpolateUiTemplate(props.node.delta, props.env.state()) : "");
  return (
    <View selectable class={`gap-0.5 ${RADIUS.lg} border border-border/80 bg-muted/40 px-3 py-2.5`}>
      <Text class={`line-clamp-1 ${uiText("xs")} text-muted-foreground`}>{label()}</Text>
      <Text
        class={`${uiText(20, 600, 26)} tabular-nums ${props.node.tone === "accent" ? "text-primary" : "text-foreground"}`}
      >
        {value()}
      </Text>
      <If when={delta() !== ""}>
        <Text class={`${uiText("xs", 500)} tabular-nums ${METRIC_DELTA_CLASS[props.node.tone]}`}>{delta()}</Text>
      </If>
    </View>
  );
}

function UiCalloutView(props: { node: UiCalloutNode; env: UiRenderEnv }) {
  const style = CALLOUT_STYLE[props.node.tone];
  const title = () => (props.node.title ? interpolateUiTemplate(props.node.title, props.env.state()) : "");
  const body = () => interpolateUiTemplate(props.node.text, props.env.state());
  return (
    <View selectable class={`flex-row items-start gap-2.5 ${RADIUS.lg} border px-3 py-2.5 ${style.box}`}>
      <View class="h-5 shrink-0 items-center justify-center">
        <Icon name={style.icon} size={14} class={style.iconClass} />
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <If when={title() !== ""}>
          <Text class={`${uiText(13, 600, 19)} text-foreground`}>{title()}</Text>
        </If>
        <Text class={`${uiText(13, 400, 19)} text-foreground`}>{body()}</Text>
      </View>
    </View>
  );
}

function UiTextView(props: { node: UiTextNode; env: UiRenderEnv }) {
  const text = () => interpolateUiTemplate(props.node.content, props.env.state());
  if (props.node.variant === "code") {
    return (
      <View class={`${RADIUS.md} border border-border/70 bg-muted px-2.5 py-1.5`} selectable>
        <Text class={`${codeFont()} ${codeText()} text-foreground`}>{text()}</Text>
      </View>
    );
  }
  const textClass =
    props.node.variant === "heading"
      ? `${uiText(14, 600, 20)} text-foreground`
      : props.node.variant === "muted"
        ? `${uiText("xs", 400, 18)} text-muted-foreground`
        : `${uiText(13.5, 400, 20)} text-foreground`;
  return (
    <View selectable>
      <Text class={textClass}>{text()}</Text>
    </View>
  );
}

function UiTableView(props: { node: UiTableNode; env: UiRenderEnv }) {
  const formatCell = (cell: UiTableNode["rows"][number][number] | undefined): string => {
    if (cell === undefined) return "—";
    if (typeof cell === "string") return interpolateUiTemplate(cell, props.env.state());
    return formatUiTableCell(cell);
  };
  return (
    <Scroll horizontal class={`w-full ${RADIUS.lg} border border-border bg-background/60`}>
      <Table accessibilityLabel={t("uiBlock.tableA11y")} class="min-w-full">
        <TableHeader class="border-b border-border bg-muted/60">
          <TableRow class="flex-row">
            <Each of={props.node.columns}>
              {(col) => (
                <TableHead class="min-w-[96px] flex-1 px-3 py-2">
                  <Text class={`${uiText("xs", 600)} text-muted-foreground`}>
                    {interpolateUiTemplate(col(), props.env.state())}
                  </Text>
                </TableHead>
              )}
            </Each>
          </TableRow>
        </TableHeader>
        <TableBody>
          <Each of={props.node.rows}>
            {(row, idx) => (
              <TableRow
                class={`flex-row border-b border-border/60 last:border-b-0 ${idx() % 2 === 1 ? "bg-muted/25" : ""}`}
              >
                <Each of={props.node.columns}>
                  {(_col, colIdx) => (
                    <TableCell class="min-w-[96px] flex-1 px-3 py-2">
                      <View selectable>
                        <Text class={`${uiText(13, 400, 18)} tabular-nums text-foreground`}>
                          {formatCell(row()[colIdx()])}
                        </Text>
                      </View>
                    </TableCell>
                  )}
                </Each>
              </TableRow>
            )}
          </Each>
        </TableBody>
      </Table>
    </Scroll>
  );
}

function UiTabsView(props: { node: UiTabsNode; env: UiRenderEnv }) {
  const activeId = () => {
    const raw = props.env.state()[props.node.stateKey];
    const match = typeof raw === "string" ? props.node.items.find((item) => item.id === raw) : undefined;
    return match ? match.id : props.node.items[0]!.id;
  };
  const activeItem = () => props.node.items.find((item) => item.id === activeId()) ?? props.node.items[0]!;
  return (
    <View class="w-full gap-2.5">
      <Tabs
        orientation="horizontal"
        accessibilityLabel={t("uiBlock.tabsA11y")}
        class={`self-start flex-row items-center ${RADIUS.lg} bg-muted p-0.5`}
        indicatorClass={`inset-y-0.5 ${RADIUS.md} bg-card shadow-xs`}
      >
        <Each of={props.node.items} key={(item) => item.id}>
          {(item) => {
            const selected = () => activeId() === item().id;
            return (
              <Tab
                selected={selected()}
                onPress={() => props.env.setKey(props.node.stateKey, item().id)}
                class={`cursor-pointer ${RADIUS.md} px-2.5 py-1`}
              >
                <Text class={`${uiText("xs", 500)} ${selected() ? "text-foreground" : "text-muted-foreground"}`}>
                  {interpolateUiTemplate(item().label, props.env.state())}
                </Text>
              </Tab>
            );
          }}
        </Each>
      </Tabs>
      <View class="w-full gap-2.5">
        <Each of={activeItem().children}>{(child) => renderNode(child(), props.env)}</Each>
      </View>
    </View>
  );
}

function UiToggleView(props: { node: UiToggleNode; env: UiRenderEnv }) {
  const label = () => interpolateUiTemplate(props.node.label, props.env.state());
  const description = () =>
    props.node.description ? interpolateUiTemplate(props.node.description, props.env.state()) : "";
  const checked = () => Boolean(props.env.state()[props.node.stateKey]);
  return (
    <View
      class={`flex-row items-center justify-between gap-3 ${RADIUS.lg} border border-border/70 bg-muted/30 px-3 py-2`}
    >
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class={`${uiText(13, 500, 18)} text-foreground`}>{label()}</Text>
        <If when={description() !== ""}>
          <Text class={`${uiText("xs", 400, 16)} text-muted-foreground`}>{description()}</Text>
        </If>
      </View>
      <Toggle label={label()} checked={checked()} onChange={(next) => props.env.setKey(props.node.stateKey, next)} />
    </View>
  );
}

function UiSliderView(props: { node: UiSliderNode; env: UiRenderEnv }) {
  const label = () => interpolateUiTemplate(props.node.label, props.env.state());
  // M12: initial/missing state snaps via `@suco/shared` `snapSliderValue` (keeping `max` reachable);
  // live values emitted by NSH `<Slider onChange>` only undergo finite + `[min, max]` range protection.
  const value = () => {
    const current = props.env.state()[props.node.stateKey];
    if (typeof current === "number" && Number.isFinite(current)) {
      return clampSliderBounds(current, props.node.min, props.node.max);
    }
    return clampSliderValue(props.node.min, props.node.min, props.node.max, props.node.step);
  };
  const step = props.node.step ?? 1;
  return (
    <View class="w-full gap-1">
      <View class="flex-row items-center justify-between gap-2">
        <Text class={`${uiText(13, 500, 18)} text-foreground`}>{label()}</Text>
        <Text class={`${uiText("xs", 500)} tabular-nums text-muted-foreground`}>
          {formatSliderValue(value(), props.node.unit)}
        </Text>
      </View>
      <Slider
        accessibilityLabel={label()}
        min={props.node.min}
        max={props.node.max}
        step={step}
        value={value()}
        trackClass="h-6 w-full justify-center"
        indicatorClass="h-1.5 w-full rounded-full bg-muted-foreground/25"
        rangeClass="h-1.5 rounded-full bg-primary"
        thumbClass="size-4 rounded-full border border-border bg-card shadow-xs focus-visible:outline-2 focus-visible:outline-ring"
        onChange={({ value: raw }) => {
          const numeric = Array.isArray(raw) ? raw[0] : raw;
          props.env.setKey(props.node.stateKey, clampSliderBounds(numeric, props.node.min, props.node.max));
        }}
      />
    </View>
  );
}

function UiChoiceView(props: { node: UiChoiceNode; env: UiRenderEnv }) {
  const label = () => (props.node.label ? interpolateUiTemplate(props.node.label, props.env.state()) : "");
  const activeId = () => {
    const current = props.env.state()[props.node.stateKey];
    const matched = typeof current === "string" ? props.node.options.find((opt) => opt.id === current) : undefined;
    return matched ? matched.id : props.node.options[0]!.id;
  };
  const inline = props.node.options.length <= CHOICE_INLINE_LIMIT;
  return (
    <View class="w-full gap-1.5">
      <If when={label() !== ""}>
        <Text class={`${uiText("xs", 500)} text-muted-foreground`}>{label()}</Text>
      </If>
      <If
        when={inline}
        else={
          <Choice
            label={label() || t("uiBlock.choiceA11y")}
            items={props.node.options.map((opt) => ({
              value: opt.id,
              title: interpolateUiTemplate(opt.label, props.env.state()),
            }))}
            value={activeId()}
            onChange={(next) => props.env.setKey(props.node.stateKey, next)}
          />
        }
      >
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={props.node.options} key={(opt) => opt.id}>
            {(opt) => {
              const selected = () => activeId() === opt().id;
              return (
                <BaseButton
                  accessibilityLabel={interpolateUiTemplate(opt().label, props.env.state())}
                  selected={selected()}
                  onPress={() => props.env.setKey(props.node.stateKey, opt().id)}
                  class={`cursor-pointer ${RADIUS.md} border px-2.5 py-1 ${
                    selected()
                      ? "border-primary/40 bg-primary/12 text-foreground"
                      : "border-border bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <Text class={uiText("xs", 500)}>{interpolateUiTemplate(opt().label, props.env.state())}</Text>
                </BaseButton>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

type ChartDatum = Readonly<Record<string, string | number>>;

function UiChartView(props: { node: UiChartNode; env: UiRenderEnv }) {
  const hoveredIndex = signal<number | null>(null);
  const title = () => (props.node.title ? interpolateUiTemplate(props.node.title, props.env.state()) : "");
  const rows = computed<ChartDatum[]>(() => [...filterChartData(props.node, props.env.state())]);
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
            {`${first.label ?? first.key}: ${numeric}${pct}`}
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
                <Text class={`${uiText("xs")} text-muted-foreground`}>{s().label ?? s().key}</Text>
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
                            <Text class={`${uiText("xs")} text-muted-foreground`}>{s().label ?? s().key}</Text>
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
                    <Text class={`${uiText("xs")} text-muted-foreground`}>{s().label ?? s().key}</Text>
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

function CompiledUiBlockView(props: { doc: CompiledUiBlock; stateKey: string }) {
  const localState = signal<Readonly<UiStateRecord>>(
    loadUiBlockState(
      untracked(() => props.stateKey),
      untracked(() => props.doc),
    ),
  );
  let lastKey = untracked(() => props.stateKey);
  let lastDoc = untracked(() => props.doc);
  effect(() => {
    const nextKey = props.stateKey;
    const nextDoc = props.doc;
    if (nextKey === lastKey && nextDoc === lastDoc) return;
    lastKey = nextKey;
    lastDoc = nextDoc;
    localState.set(loadUiBlockState(nextKey, nextDoc));
  });
  const env: UiRenderEnv = {
    state: localState,
    setKey: (key, value) => {
      const current = untracked(localState);
      const next = updateUiStateKey(current, key, value);
      if (next === current) return;
      localState.set(next);
      saveUiBlockState(
        untracked(() => props.stateKey),
        next,
      );
    },
  };
  const topTitle = () => (props.doc.title ? interpolateUiTemplate(props.doc.title, localState()) : "");
  return (
    <View class="my-1.5 w-full gap-2">
      <If when={topTitle() !== "" && props.doc.root.type !== "card"}>
        <View selectable>
          <Text class={`${uiText(14, 600, 20)} text-foreground`}>{topTitle()}</Text>
        </View>
      </If>
      {renderNode(props.doc.root, env)}
    </View>
  );
}

/**
 * Compiles and renders an untrusted `suco-ui` block (raw fenced JSON string or structured `ContentBlockEnvelope`)
 * into native NSH components + `nsh/base/plot` GPU charts. Interactive state persists per
 * `${threadId}\0${owner}\0${blockIndex}\0${contentHash}` in a bounded LRU registered with `MemoryGovernor` (M5).
 */
export function NativeUiBlock(props: {
  input: string | ContentBlockEnvelope;
  threadId?: string;
  owner?: string;
  blockIndex?: number;
}) {
  const compiled = computed(() => compileUiBlockCached(props.input));
  const contentHash = computed(() => hashUiBlockInput(props.input));
  const stateKey = computed(() => uiBlockStateKey(props.threadId, props.owner, props.blockIndex ?? 0, contentHash()));

  return (
    <ErrorBoundary
      fallback={(error, reset) => {
        const current = untracked(compiled);
        const fallbackText = current.ok ? current.doc.fallbackText : current.fallbackText;
        return (
          <UiBlockErrorFallback
            error={error}
            reset={reset}
            identity={stateKey}
            input={() => props.input}
            fallbackText={fallbackText}
          />
        );
      }}
    >
      {/* M3: native `<View>` wrapper restores dynamic tracking inside NSH `<ErrorBoundary>` (`untracked_with`). */}
      <View class="w-full">
        {(() => {
          const result = compiled();
          if (!result.ok) {
            return (
              <UiBlockFallbackCard
                fallbackText={result.fallbackText}
                raw={typeof props.input === "string" ? props.input : undefined}
                rawValue={typeof props.input === "string" ? undefined : props.input}
                detail={t("uiBlock.invalidReason", { reason: result.reason })}
              />
            );
          }
          return <CompiledUiBlockView doc={result.doc} stateKey={stateKey()} />;
        })()}
      </View>
    </ErrorBoundary>
  );
}

type PlannedStructuredBlock =
  | { readonly kind: "native"; readonly block: ContentBlockEnvelope; readonly blockIndex: number }
  | { readonly kind: "over_budget"; readonly block: ContentBlockEnvelope; readonly blockIndex: number }
  | { readonly kind: "unsupported_type"; readonly block: ContentBlockEnvelope; readonly blockIndex: number }
  | { readonly kind: "unsupported_version"; readonly block: ContentBlockEnvelope; readonly blockIndex: number };

/**
 * Renders structured `assistant_message.blocks` below reply Markdown (M13), sharing the per-message
 * `UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE` (4) native budget with fenced ```` ```suco-ui ```` blocks (M2).
 * Unknown block types, unsupported versions, and over-budget blocks degrade cleanly to `fallbackText`.
 */
export function AssistantContentBlocks(props: {
  threadId?: string;
  owner?: string;
  blocks: readonly ContentBlockEnvelope[];
  /** Number of fenced ```` ```suco-ui ```` blocks already rendered in the same message's Markdown body. */
  fencedUiCount: number;
}) {
  const planned = computed<readonly PlannedStructuredBlock[]>(() => {
    let remaining = Math.max(0, UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE - props.fencedUiCount);
    return props.blocks.map((block, idx) => {
      const blockIndex = props.fencedUiCount + idx;
      if (block.type !== UI_BLOCK_TYPE) {
        return { kind: "unsupported_type", block, blockIndex };
      }
      if (block.version !== UI_BLOCK_VERSION) {
        return { kind: "unsupported_version", block, blockIndex };
      }
      if (remaining <= 0) {
        return { kind: "over_budget", block, blockIndex };
      }
      remaining -= 1;
      return { kind: "native", block, blockIndex };
    });
  });

  return (
    <If when={props.blocks.length > 0}>
      <View class="w-full gap-1.5 pt-1">
        <Each of={planned()}>
          {(entry) => {
            const item = entry();
            if (item.kind === "native") {
              return (
                <NativeUiBlock
                  input={item.block}
                  threadId={props.threadId}
                  owner={props.owner}
                  blockIndex={item.blockIndex}
                />
              );
            }
            const detail =
              item.kind === "unsupported_type"
                ? t("uiBlock.unsupportedType", { type: item.block.type })
                : item.kind === "unsupported_version"
                  ? t("uiBlock.unsupportedVersion", { version: item.block.version })
                  : t("uiBlock.budgetExceeded", { max: UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE });
            return <UiBlockFallbackCard fallbackText={item.block.fallbackText} rawValue={item.block} detail={detail} />;
          }}
        </Each>
      </View>
    </If>
  );
}
