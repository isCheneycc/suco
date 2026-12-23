// Interactive control node renderers for `UI_NODE_REGISTRY` (`tabs`, `toggle`, `slider`, `choice`).
import { type JSX, Text, View } from "nsh";
import { Button as BaseButton, Slider, Tab, Tabs } from "nsh/base";
import type { UiChoiceNode, UiSliderNode, UiTabsNode, UiToggleNode } from "@suco/shared";
import { Choice, RADIUS, Toggle } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { clampSliderBounds, clampSliderValue, formatSliderValue } from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";

const CHOICE_INLINE_LIMIT = 5;

function UiTabsView(props: { node: UiTabsNode; ctx: UiNodeRenderContext }) {
  const activeId = () => {
    const raw = props.ctx.state()[props.node.stateKey];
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
                onPress={() => props.ctx.setKey(props.node.stateKey, item().id)}
                class={`cursor-pointer ${RADIUS.md} px-2.5 py-1`}
              >
                <Text class={`${uiText("xs", 500)} ${selected() ? "text-foreground" : "text-muted-foreground"}`}>
                  {props.ctx.formatText(item().label)}
                </Text>
              </Tab>
            );
          }}
        </Each>
      </Tabs>
      <View class="w-full gap-2.5">
        <Each of={activeItem().children}>{(child) => props.ctx.renderNode(child())}</Each>
      </View>
    </View>
  );
}

function UiToggleView(props: { node: UiToggleNode; ctx: UiNodeRenderContext }) {
  const label = () => props.ctx.formatText(props.node.label);
  const description = () => (props.node.description ? props.ctx.formatText(props.node.description) : "");
  const checked = () => Boolean(props.ctx.state()[props.node.stateKey]);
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
      <Toggle label={label()} checked={checked()} onChange={(next) => props.ctx.setKey(props.node.stateKey, next)} />
    </View>
  );
}

function UiSliderView(props: { node: UiSliderNode; ctx: UiNodeRenderContext }) {
  const label = () => props.ctx.formatText(props.node.label);
  const unit = () => (props.node.unit ? props.ctx.formatText(props.node.unit) : undefined);
  // M12: initial/missing state snaps via `@suco/shared` `snapSliderValue` (keeping `max` reachable);
  // live values emitted by NSH `<Slider onChange>` only undergo finite + `[min, max]` range protection.
  const value = () => {
    const current = props.ctx.state()[props.node.stateKey];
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
          {formatSliderValue(value(), unit())}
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
          props.ctx.setKey(props.node.stateKey, clampSliderBounds(numeric, props.node.min, props.node.max));
        }}
      />
    </View>
  );
}

function UiChoiceView(props: { node: UiChoiceNode; ctx: UiNodeRenderContext }) {
  const label = () => (props.node.label ? props.ctx.formatText(props.node.label) : "");
  const activeId = () => {
    const current = props.ctx.state()[props.node.stateKey];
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
              title: props.ctx.formatText(opt.label),
            }))}
            value={activeId()}
            onChange={(next) => props.ctx.setKey(props.node.stateKey, next)}
          />
        }
      >
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={props.node.options} key={(opt) => opt.id}>
            {(opt) => {
              const selected = () => activeId() === opt().id;
              return (
                <BaseButton
                  accessibilityLabel={props.ctx.formatText(opt().label)}
                  selected={selected()}
                  onPress={() => props.ctx.setKey(props.node.stateKey, opt().id)}
                  class={`cursor-pointer ${RADIUS.md} border px-2.5 py-1 ${
                    selected()
                      ? "border-primary/40 bg-primary/12 text-foreground"
                      : "border-border bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <Text class={uiText("xs", 500)}>{props.ctx.formatText(opt().label)}</Text>
                </BaseButton>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function renderUiTabsNode(node: UiTabsNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiTabsView node={node} ctx={ctx} />;
}

export function renderUiToggleNode(node: UiToggleNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiToggleView node={node} ctx={ctx} />;
}

export function renderUiSliderNode(node: UiSliderNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiSliderView node={node} ctx={ctx} />;
}

export function renderUiChoiceNode(node: UiChoiceNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiChoiceView node={node} ctx={ctx} />;
}
