// Interactive control node renderers for `UI_NODE_REGISTRY`
// (`tabs`, `toggle`, `slider`, `choice`, `radioGroup`, `button`).
import { type JSX, Text, View } from "nsh";
import { Button as BaseButton, Radio, RadioGroup, Slider, Tab, Tabs } from "nsh/base";
import type {
  UiButtonNode,
  UiChoiceNode,
  UiRadioGroupNode,
  UiSliderNode,
  UiStateRecord,
  UiTabsNode,
  UiToggleNode,
} from "@suco/shared";
import { Button, Choice, RADIUS, Toggle } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import { validateUiActionMessageText } from "../../../stores/uiActions.ts";
import {
  applyUiButtonStateUpdates,
  clampSliderBounds,
  clampSliderValue,
  evaluateUiDisabled,
  formatSliderValue,
  formatUiButtonSubmitMessageStrict,
} from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";

const CHOICE_INLINE_LIMIT = 5;
const EMPTY_TOUCHED: ReadonlySet<string> = new Set();

function UiTabsView(props: { node: UiTabsNode; ctx: UiNodeRenderContext }) {
  const isReadOnly = () => props.ctx.readOnly === true || props.ctx.isPartial === true;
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
                disabled={isReadOnly()}
                onPress={() => {
                  if (!isReadOnly()) props.ctx.setKey(props.node.stateKey, item().id);
                }}
                class={`group cursor-pointer ${RADIUS.md} px-2.5 py-1 transition-colors duration-150 hover:bg-foreground/6 selected:hover:bg-transparent disabled:cursor-default disabled:opacity-65 focus-visible:outline-2 focus-visible:outline-ring`}
              >
                <Text
                  class={`${uiText("xs", 500)} transition-colors duration-150 ${
                    selected() ? "text-foreground" : "text-muted-foreground group-hover:text-foreground"
                  }`}
                >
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
  const isReadOnly = () => props.ctx.readOnly === true || props.ctx.isPartial === true;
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
      <Toggle
        label={label()}
        checked={checked()}
        disabled={isReadOnly()}
        onChange={(next) => {
          if (!isReadOnly()) props.ctx.setKey(props.node.stateKey, next);
        }}
      />
    </View>
  );
}

function UiSliderView(props: { node: UiSliderNode; ctx: UiNodeRenderContext }) {
  const isReadOnly = () => props.ctx.readOnly === true || props.ctx.isPartial === true;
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
        disabled={isReadOnly()}
        trackClass="h-6 w-full cursor-pointer justify-center disabled:cursor-default disabled:opacity-60"
        indicatorClass="h-1.5 w-full rounded-full bg-muted-foreground/25 transition-colors duration-150 group-hover:bg-muted-foreground/38"
        rangeClass="h-1.5 rounded-full bg-primary transition-colors duration-150 group-hover:bg-action-hover"
        thumbClass="size-4 cursor-grab rounded-full border-2 border-primary/80 bg-card shadow-sm transition duration-150 ease-out-strong group-hover:border-primary group-hover:outline-4 group-hover:outline-primary/15 hover:border-primary hover:outline-4 hover:outline-primary/20 hover:shadow-md motion-safe:hover:scale-[1.15] active:cursor-grabbing active:border-primary data-dragging:cursor-grabbing data-dragging:border-primary data-dragging:outline-4 data-dragging:outline-primary/25 data-dragging:shadow-md motion-safe:data-dragging:scale-[1.2] disabled:cursor-default focus-visible:outline-2 focus-visible:outline-ring"
        onChange={({ value: raw }) => {
          if (isReadOnly()) return;
          const numeric = Array.isArray(raw) ? raw[0] : raw;
          props.ctx.setKey(props.node.stateKey, clampSliderBounds(numeric, props.node.min, props.node.max));
        }}
      />
    </View>
  );
}

function UiChoiceView(props: { node: UiChoiceNode; ctx: UiNodeRenderContext }) {
  const isReadOnly = () => props.ctx.readOnly === true || props.ctx.isPartial === true;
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
            disabled={isReadOnly()}
            onChange={(next) => {
              if (!isReadOnly()) props.ctx.setKey(props.node.stateKey, next);
            }}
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
                  disabled={isReadOnly()}
                  onPress={() => {
                    if (!isReadOnly()) props.ctx.setKey(props.node.stateKey, opt().id);
                  }}
                  class={`cursor-pointer ${RADIUS.md} border px-2.5 py-1 transition-colors duration-150 motion-safe:active:scale-[0.97] disabled:cursor-default disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-ring ${
                    selected()
                      ? "border-primary/45 bg-primary/12 text-foreground hover:border-primary/65 hover:bg-primary/18"
                      : "border-border bg-muted/40 text-muted-foreground hover:border-foreground/20 hover:bg-accent hover:text-foreground"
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

function UiRadioGroupView(props: { node: UiRadioGroupNode; ctx: UiNodeRenderContext }) {
  const isReadOnly = () => props.ctx.readOnly === true || props.ctx.isPartial === true;
  const label = () => (props.node.label ? props.ctx.formatText(props.node.label) : "");
  const horizontal = props.node.direction === "horizontal";
  const activeId = () => {
    const current = props.ctx.state()[props.node.stateKey];
    const matched = typeof current === "string" ? props.node.options.find((opt) => opt.id === current) : undefined;
    return matched ? matched.id : props.node.options[0]!.id;
  };

  return (
    <View class="w-full gap-1.5">
      <If when={label() !== ""}>
        <Text class={`${uiText("xs", 500)} text-muted-foreground`}>{label()}</Text>
      </If>
      <RadioGroup
        accessibilityLabel={label() || t("uiBlock.radioGroupA11y")}
        axis={props.node.direction}
        class={horizontal ? "w-full flex-row flex-wrap gap-2" : "w-full gap-1.5"}
      >
        <Each of={props.node.options} key={(opt) => opt.id}>
          {(opt) => {
            const optLabel = () => props.ctx.formatText(opt().label);
            const optDesc = () => (opt().description ? props.ctx.formatText(opt().description!) : "");
            return (
              <Radio
                checked={activeId() === opt().id}
                disabled={isReadOnly()}
                onChange={({ checked }) => {
                  if (checked && !isReadOnly()) props.ctx.setKey(props.node.stateKey, opt().id);
                }}
                class={`group cursor-pointer flex-row items-start gap-2.5 ${RADIUS.lg} border border-border/80 bg-muted/25 px-3 py-2 transition-colors duration-150 hover:border-foreground/20 hover:bg-accent checked:border-primary checked:bg-primary/8 checked:hover:border-primary checked:hover:bg-primary/14 disabled:cursor-default disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-ring ${
                  horizontal ? "min-w-[140px] flex-1" : "w-full"
                }`}
              >
                <View class="mt-0.5 size-4 shrink-0 items-center justify-center rounded-full border border-input transition-colors duration-150 group-hover:border-primary/60 group-checked:border-primary">
                  <View class="size-2 rounded-full bg-transparent group-checked:bg-primary" />
                </View>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class={`${uiText(13, 500, 18)} text-foreground`}>{optLabel()}</Text>
                  <If when={optDesc() !== ""}>
                    <Text class={`${uiText("xs", 400, 16)} text-muted-foreground`}>{optDesc()}</Text>
                  </If>
                </View>
              </Radio>
            );
          }}
        </Each>
      </RadioGroup>
    </View>
  );
}

function UiButtonView(props: { node: UiButtonNode; ctx: UiNodeRenderContext }) {
  const isReadOnly = () => props.ctx.readOnly === true || props.ctx.isPartial === true;
  const baseLabel = () => props.ctx.formatText(props.node.label);
  const submitted = () =>
    props.node.action.kind === "submit" && props.ctx.isActionSubmitted?.(props.node.action.actionId) === true;
  const pending = () =>
    props.node.action.kind === "submit" && props.ctx.isActionPending?.(props.node.action.actionId) === true;
  const unavailable = () => props.node.action.kind === "submit" && !props.ctx.onSubmitAction;
  const strictMessage = () =>
    props.node.action.kind === "submit"
      ? formatUiButtonSubmitMessageStrict(props.node.action, props.ctx.snapshot(), props.ctx.state())
      : "";
  const invalidSubmitText = () =>
    props.node.action.kind === "submit" && validateUiActionMessageText(strictMessage()) !== "ok";
  // M1 + M3 + M4 + S1 + M3-R2: disable all buttons in read-only mode (partial or truncated live snapshot) and read disabled display/guard from same snapshot.
  const disabled = () =>
    isReadOnly() ||
    submitted() ||
    pending() ||
    unavailable() ||
    invalidSubmitText() ||
    evaluateUiDisabled(props.node.disabledWhen, props.ctx.snapshot());
  const displayLabel = () => (submitted() ? t("uiBlock.actionSubmittedLabel", { label: baseLabel() }) : baseLabel());

  const handlePress = () => {
    if (isReadOnly()) return;
    const snap = props.ctx.snapshot();
    if (submitted() || pending() || unavailable() || evaluateUiDisabled(props.node.disabledWhen, snap)) return;
    const action = props.node.action;
    if (action.kind === "set_state") {
      const result = applyUiButtonStateUpdates(props.ctx.doc(), props.ctx.state(), EMPTY_TOUCHED, action);
      if (result.changedKeys.length === 0) return;
      const patch: UiStateRecord = {};
      for (const key of result.changedKeys) {
        patch[key] = result.state[key]!;
      }
      props.ctx.setKeys(patch);
      return;
    }
    const formatted = formatUiButtonSubmitMessageStrict(action, snap, props.ctx.state());
    if (validateUiActionMessageText(formatted) !== "ok") return;
    props.ctx.onSubmitAction?.(action, formatted);
  };

  return (
    <Button
      label={displayLabel()}
      variant={props.node.variant}
      icon={submitted() ? "check" : undefined}
      size="sm"
      disabled={disabled()}
      onPress={handlePress}
      class="self-start"
    />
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

export function renderUiRadioGroupNode(node: UiRadioGroupNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiRadioGroupView node={node} ctx={ctx} />;
}

export function renderUiButtonNode(node: UiButtonNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiButtonView node={node} ctx={ctx} />;
}
