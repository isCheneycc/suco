// Layout and display node renderers for `UI_NODE_REGISTRY` (`stack`, `card`, `metric`, `callout`, `text`).
import { type JSX, Text, View } from "nsh";
import type { UiCalloutNode, UiCardNode, UiMetricNode, UiStackNode, UiTextNode } from "@suco/shared";
import { Icon, type IconName, RADIUS } from "../../../components/index.ts";
import { codeFont, codeText, uiText } from "../../../platform/fonts.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";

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

function UiStackView(props: { node: UiStackNode; ctx: UiNodeRenderContext }) {
  const horizontal = props.node.direction === "horizontal";
  const gap = STACK_GAP_CLASS[props.node.gap];
  if (!horizontal) {
    return (
      <View class={`w-full ${gap}`}>
        <Each of={props.node.children}>{(child) => props.ctx.renderNode(child())}</Each>
      </View>
    );
  }
  return (
    <View class={`w-full flex-row flex-wrap items-stretch ${gap}`}>
      <Each of={props.node.children}>
        {(child) => (
          <If when={props.ctx.isVisible(child().visibleWhen)}>
            <View class="min-w-[140px] flex-1">{props.ctx.renderNode(child())}</View>
          </If>
        )}
      </Each>
    </View>
  );
}

function UiCardView(props: { node: UiCardNode; ctx: UiNodeRenderContext }) {
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const subtitle = () => (props.node.subtitle ? props.ctx.formatText(props.node.subtitle) : "");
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
          <Each of={props.node.children}>{(child) => props.ctx.renderNode(child())}</Each>
        </View>
      </If>
    </View>
  );
}

function UiMetricView(props: { node: UiMetricNode; ctx: UiNodeRenderContext }) {
  const label = () => props.ctx.formatText(props.node.label);
  const value = () => props.ctx.formatText(props.node.value);
  const delta = () => (props.node.delta ? props.ctx.formatText(props.node.delta) : "");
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

export function renderUiStackNode(node: UiStackNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiStackView node={node} ctx={ctx} />;
}

export function renderUiCardNode(node: UiCardNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiCardView node={node} ctx={ctx} />;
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
