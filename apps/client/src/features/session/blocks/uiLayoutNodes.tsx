// Layout and display node renderers for `UI_NODE_REGISTRY`
// (`stack`, `grid`, `box`, `card`, `divider`, `metric`, `callout`, `text`, `progress`, `badge`).
import { computed, type JSX, Text, token, View, type ViewStyle } from "nsh";
import { Progress } from "nsh/base";
import type {
  UiBadgeNode,
  UiBoxNode,
  UiCalloutNode,
  UiCardNode,
  UiDividerNode,
  UiGridNode,
  UiMetricNode,
  UiProgressNode,
  UiSemanticTone,
  UiStackGap,
  UiStackNode,
  UiTextNode,
} from "@suco/shared";
import { Icon, type IconName, RADIUS } from "../../../components/index.ts";
import { codeFont, codeText, uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import {
  computeChildEffectiveOpacity,
  cssColorToHex,
  formatUiDefaultPercent,
  hexWithAlpha,
  isInteractiveOpacityAllowed,
  resolveProgressPercent,
  resolveUiNumericValue,
  UI_INTERACTIVE_NODE_TYPES,
} from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";
import { mergeNshViewStyle, resolveUiColor, resolveUiStyle, toNshTextStyle, toNshViewStyle } from "./uiStyle.ts";

const STACK_GAP_CLASS: Record<UiStackGap, string> = {
  sm: "gap-2",
  md: "gap-3",
  lg: "gap-4",
};

const GRID_GAP_PX: Record<UiStackGap, number> = {
  sm: 8,
  md: 12,
  lg: 16,
};

const METRIC_DELTA_CLASS: Record<UiMetricNode["tone"], string> = {
  neutral: "text-muted-foreground",
  positive: "text-success",
  negative: "text-destructive",
  accent: "text-primary",
};

const PROGRESS_INDICATOR_CLASS: Record<UiProgressNode["tone"], string> = {
  neutral: "bg-foreground/70",
  positive: "bg-success",
  negative: "bg-destructive",
  accent: "bg-primary",
};

const BADGE_TONE_CLASS: Record<UiSemanticTone, { box: string; text: string }> = {
  neutral: { box: "border-border bg-muted/70", text: "text-muted-foreground" },
  info: { box: "border-link/30 bg-link/12", text: "text-link" },
  success: { box: "border-success/30 bg-success/12", text: "text-success" },
  warning: { box: "border-warning/30 bg-warning/12", text: "text-warning" },
  error: { box: "border-destructive/30 bg-destructive/12", text: "text-destructive" },
  accent: { box: "border-primary/30 bg-primary/12", text: "text-primary" },
};

const CALLOUT_STYLE: Record<UiCalloutNode["tone"], { box: string; icon: IconName; iconClass: string }> = {
  info: { box: "border-link/30 bg-link/10", icon: "info", iconClass: "text-link" },
  success: { box: "border-success/30 bg-success/10", icon: "checkCircle", iconClass: "text-success" },
  warning: { box: "border-warning/30 bg-warning/10", icon: "warning", iconClass: "text-warning" },
  error: { box: "border-destructive/30 bg-destructive/10", icon: "alertCircle", iconClass: "text-destructive" },
};

function isChildRenderable(child: UiStackNode["children"][number], ctx: UiNodeRenderContext, opacity: number): boolean {
  if (UI_INTERACTIVE_NODE_TYPES.has(child.type) && !isInteractiveOpacityAllowed(opacity)) return false;
  return ctx.isVisible(child.visibleWhen);
}

function UiStackView(props: { node: UiStackNode; ctx: UiNodeRenderContext }) {
  const horizontal = props.node.direction === "horizontal";
  const gap = STACK_GAP_CLASS[props.node.gap];
  const resolved = computed(() => resolveUiStyle(props.node.style, props.ctx.snapshot()));
  const childOpacity = computeChildEffectiveOpacity(props.ctx.effectiveOpacity, props.node.style?.opacity);
  const widthClass = () => (resolved().view.width !== undefined ? "" : "w-full");
  if (!horizontal) {
    return (
      <View class={`${widthClass()} ${gap}`} style={toNshViewStyle(resolved())}>
        <Each of={props.node.children}>{(child) => props.ctx.renderNode(child(), childOpacity)}</Each>
      </View>
    );
  }
  return (
    <View class={`${widthClass()} flex-row flex-wrap items-stretch ${gap}`} style={toNshViewStyle(resolved())}>
      <Each of={props.node.children}>
        {(child) => (
          <If when={isChildRenderable(child(), props.ctx, childOpacity)}>
            <View class="min-w-[140px] flex-1">{props.ctx.renderNode(child(), childOpacity)}</View>
          </If>
        )}
      </Each>
    </View>
  );
}

function UiGridView(props: { node: UiGridNode; ctx: UiNodeRenderContext }) {
  const resolved = computed(() => resolveUiStyle(props.node.style, props.ctx.snapshot()));
  const childOpacity = computeChildEffectiveOpacity(props.ctx.effectiveOpacity, props.node.style?.opacity);
  const gridStyle = computed<ViewStyle>(() => ({
    display: "grid",
    gridTemplateColumns: `repeat(${props.node.columns}, minmax(0, 1fr))`,
    gap: GRID_GAP_PX[props.node.gap],
    ...(resolved().hasViewStyle ? (resolved().view as ViewStyle) : {}),
  }));
  const widthClass = () => (resolved().view.width !== undefined ? "" : "w-full");
  return (
    <View class={widthClass()} style={gridStyle()}>
      <Each of={props.node.children}>
        {(child) => (
          <If when={isChildRenderable(child(), props.ctx, childOpacity)}>
            <View class="min-w-0">{props.ctx.renderNode(child(), childOpacity)}</View>
          </If>
        )}
      </Each>
    </View>
  );
}

function UiBoxView(props: { node: UiBoxNode; ctx: UiNodeRenderContext }) {
  const resolved = computed(() => resolveUiStyle(props.node.style, props.ctx.snapshot()));
  const childOpacity = computeChildEffectiveOpacity(props.ctx.effectiveOpacity, props.node.style?.opacity);
  const boxStyle = computed<ViewStyle | undefined>(() => {
    const r = resolved();
    if (!r.hasViewStyle) return undefined;
    const v = r.view;
    const out: ViewStyle = { ...(v as ViewStyle) };
    if (v.borderColor !== undefined && v.borderWidth === undefined) {
      out.borderWidth = 1;
    } else if (v.borderWidth !== undefined && v.borderWidth > 0 && v.borderColor === undefined) {
      out.borderColor = token("border");
    }
    return out;
  });
  const widthClass = () => (resolved().view.width !== undefined ? "" : "w-full");
  return (
    <View class={widthClass()} style={boxStyle()}>
      <If when={props.node.children.length > 0}>
        <Each of={props.node.children}>{(child) => props.ctx.renderNode(child(), childOpacity)}</Each>
      </If>
    </View>
  );
}

function UiCardView(props: { node: UiCardNode; ctx: UiNodeRenderContext }) {
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const subtitle = () => (props.node.subtitle ? props.ctx.formatText(props.node.subtitle) : "");
  const resolved = computed(() => resolveUiStyle(props.node.style, props.ctx.snapshot()));
  const childOpacity = computeChildEffectiveOpacity(props.ctx.effectiveOpacity, props.node.style?.opacity);
  const widthClass = () => (resolved().view.width !== undefined ? "" : "w-full");
  return (
    <View
      class={`${widthClass()} gap-3 ${RADIUS.xl} border border-border bg-card p-3.5`}
      style={toNshViewStyle(resolved())}
    >
      <If when={title() !== "" || subtitle() !== ""}>
        <View selectable class="gap-0.5">
          <If when={title() !== ""}>
            <Text class={`${uiText(14, 600, 20)} text-foreground`} style={toNshTextStyle(resolved())}>
              {title()}
            </Text>
          </If>
          <If when={subtitle() !== ""}>
            <Text class={`${uiText("xs", 400, 17)} text-muted-foreground`}>{subtitle()}</Text>
          </If>
        </View>
      </If>
      <If when={props.node.children.length > 0}>
        <View class="gap-2.5">
          <Each of={props.node.children}>{(child) => props.ctx.renderNode(child(), childOpacity)}</Each>
        </View>
      </If>
    </View>
  );
}

function UiDividerView(props: { node: UiDividerNode; ctx: UiNodeRenderContext }) {
  const label = () => (props.node.label ? props.ctx.formatText(props.node.label).trim() : "");
  return (
    <If when={label() !== ""} else={<View class="my-1 h-px w-full bg-border" />}>
      <View class="my-1 w-full flex-row items-center gap-2.5">
        <View class="h-px flex-1 bg-border" />
        <Text class={`shrink-0 ${uiText("xs", 500)} text-muted-foreground`}>{label()}</Text>
        <View class="h-px flex-1 bg-border" />
      </View>
    </If>
  );
}

function UiMetricView(props: { node: UiMetricNode; ctx: UiNodeRenderContext }) {
  const label = () => props.ctx.formatText(props.node.label);
  const value = () => props.ctx.formatText(props.node.value);
  const delta = () => (props.node.delta ? props.ctx.formatText(props.node.delta) : "");
  const resolved = computed(() => resolveUiStyle(props.node.style, props.ctx.snapshot()));
  return (
    <View
      selectable
      class={`gap-0.5 ${RADIUS.lg} border border-border/80 bg-muted/40 px-3 py-2.5`}
      style={toNshViewStyle(resolved())}
    >
      <Text class={`line-clamp-1 ${uiText("xs")} text-muted-foreground`}>{label()}</Text>
      <Text
        class={`${uiText(20, 600, 26)} tabular-nums ${props.node.tone === "accent" ? "text-primary" : "text-foreground"}`}
        style={toNshTextStyle(resolved())}
      >
        {value()}
      </Text>
      <If when={delta() !== ""}>
        <Text class={`${uiText("xs", 500)} tabular-nums ${METRIC_DELTA_CLASS[props.node.tone]}`}>{delta()}</Text>
      </If>
    </View>
  );
}

function UiCalloutView(props: { node: UiCalloutNode; ctx: UiNodeRenderContext }) {
  const style = CALLOUT_STYLE[props.node.tone];
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const body = () => props.ctx.formatText(props.node.text);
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

function UiTextView(props: { node: UiTextNode; ctx: UiNodeRenderContext }) {
  const text = () => props.ctx.formatText(props.node.content);
  const resolved = computed(() => resolveUiStyle(props.node.style, props.ctx.snapshot()));
  if (props.node.variant === "code") {
    return (
      <View
        class={`${RADIUS.md} border border-border/70 bg-muted px-2.5 py-1.5`}
        style={toNshViewStyle(resolved())}
        selectable
      >
        <Text class={`${codeFont()} ${codeText()} text-foreground`} style={toNshTextStyle(resolved())}>
          {text()}
        </Text>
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
    <View selectable style={toNshViewStyle(resolved())}>
      <Text class={textClass} style={toNshTextStyle(resolved())}>
        {text()}
      </Text>
    </View>
  );
}

function UiProgressView(props: { node: UiProgressNode; ctx: UiNodeRenderContext }) {
  const resolved = computed(() => resolveUiStyle(props.node.style, props.ctx.snapshot()));
  const percent = computed(() => resolveProgressPercent(props.node.value, props.node.max, props.ctx.snapshot()));
  const customColor = computed(() => resolveUiColor(props.node.color, props.ctx.snapshot(), false));
  const label = () => (props.node.label ? props.ctx.formatText(props.node.label) : "");
  const valueText = () => {
    if (props.node.valueText !== undefined) return props.ctx.formatText(props.node.valueText);
    const val = resolveUiNumericValue(props.node.value, props.ctx.snapshot());
    return val !== undefined ? formatUiDefaultPercent(val, props.node.max) : "0%";
  };
  const widthClass = () => (resolved().view.width !== undefined ? "" : "w-full");

  return (
    <View class={`${widthClass()} gap-1.5`} style={toNshViewStyle(resolved())}>
      <View class="flex-row items-center justify-between gap-2">
        <If when={label() !== ""} else={<View class="flex-1" />}>
          <Text class={`min-w-0 flex-1 ${uiText(13, 500, 18)} text-foreground`} style={toNshTextStyle(resolved())}>
            {label()}
          </Text>
        </If>
        <Text class={`shrink-0 ${uiText("xs", 500)} tabular-nums text-muted-foreground`}>{valueText()}</Text>
      </View>
      <Progress
        accessibilityLabel={label() || t("uiBlock.progressA11y")}
        value={percent()}
        trackClass="h-2 w-full overflow-hidden rounded-full bg-control-track"
        indicatorClass={`h-2 rounded-full ${PROGRESS_INDICATOR_CLASS[props.node.tone]}`}
        indicatorStyle={customColor() ? { backgroundColor: customColor() } : undefined}
      />
    </View>
  );
}

function UiBadgeView(props: { node: UiBadgeNode; ctx: UiNodeRenderContext }) {
  const label = () => props.ctx.formatText(props.node.label);
  const resolved = computed(() => resolveUiStyle(props.node.style, props.ctx.snapshot()));
  const customColor = computed(() => resolveUiColor(props.node.color, props.ctx.snapshot(), false));
  const tone = BADGE_TONE_CLASS[props.node.tone];

  const badgeViewStyle = computed<ViewStyle | undefined>(() => {
    const color = customColor();
    let base: ViewStyle | undefined;
    if (color) {
      const hex = cssColorToHex(color);
      base =
        hex !== null
          ? { backgroundColor: hexWithAlpha(hex, 0.14), borderColor: hexWithAlpha(hex, 0.38) }
          : { borderColor: color };
    }
    return mergeNshViewStyle(base, toNshViewStyle(resolved()));
  });

  const badgeTextStyle = computed(() => {
    const override = toNshTextStyle(resolved());
    if (override) return override;
    const color = customColor();
    return color ? { color } : undefined;
  });

  return (
    <View
      selectable
      class={`self-start flex-row items-center rounded-full border px-2 py-0.5 ${customColor() ? "bg-muted/40" : tone.box}`}
      style={badgeViewStyle()}
    >
      <Text
        class={`line-clamp-1 ${uiText("xs", 500, 16)} ${customColor() ? "text-foreground" : tone.text}`}
        style={badgeTextStyle()}
      >
        {label()}
      </Text>
    </View>
  );
}

export function renderUiStackNode(node: UiStackNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiStackView node={node} ctx={ctx} />;
}

export function renderUiGridNode(node: UiGridNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiGridView node={node} ctx={ctx} />;
}

export function renderUiBoxNode(node: UiBoxNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiBoxView node={node} ctx={ctx} />;
}

export function renderUiCardNode(node: UiCardNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiCardView node={node} ctx={ctx} />;
}

export function renderUiDividerNode(node: UiDividerNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiDividerView node={node} ctx={ctx} />;
}

export function renderUiMetricNode(node: UiMetricNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiMetricView node={node} ctx={ctx} />;
}

export function renderUiCalloutNode(node: UiCalloutNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiCalloutView node={node} ctx={ctx} />;
}

export function renderUiTextNode(node: UiTextNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiTextView node={node} ctx={ctx} />;
}

export function renderUiProgressNode(node: UiProgressNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiProgressView node={node} ctx={ctx} />;
}

export function renderUiBadgeNode(node: UiBadgeNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiBadgeView node={node} ctx={ctx} />;
}
