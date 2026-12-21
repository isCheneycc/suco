// Pieces the right panel's tabs share: a titled section and a label–value line.
import { uiFont, uiText } from "../../platform/fonts.ts";
import { Text, View, type JSX } from "nsh";
import { Icon, type IconName, TooltipText } from "../../components/index.ts";

export const tokens = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 1000
      ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}K`
      : `${n}`;

export function Section(props: {
  title: string;
  /** Optional subtle info icon beside the title, revealed on hover. */
  hint?: string;
  detail?: string;
  /** A light action at the end of the title line (in place of a line of its own under the section). */
  action?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <View class="gap-1.5 border-b border-border/60 px-4 py-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1">
          <Text class={`${uiText("sm", 500)} text-foreground`}>{props.title}</Text>
          <If when={props.hint}>
            {(text) => (
              <View
                class="group h-4 w-4 items-center justify-center"
                accessibilityLabel={text()}
                tooltip={<TooltipText text={text()} />}
              >
                <Icon name="info" size={12} class="text-faint group-hover:text-muted-foreground" />
              </View>
            )}
          </If>
        </View>
        <If when={props.detail}>{(d) => <Text class={`${uiText("xs")} text-faint`}>{d()}</Text>}</If>
        {props.action}
      </View>
      {props.children}
    </View>
  );
}

export function Line(props: {
  label: string;
  value?: string;
  valueClass?: string;
  mono?: boolean;
  icon?: IconName;
  /** Shown on hover (a project's full path). */
  tooltip?: string;
}) {
  return (
    <View
      class="min-h-7 flex-row items-center gap-2"
      tooltip={
        props.tooltip ? (
          <Text
            class={`rounded-md corner-squircle bg-foreground px-2 py-1 ${uiFont()} ${uiText("xs")} text-background`}
          >
            {props.tooltip}
          </Text>
        ) : undefined
      }
    >
      <If when={props.icon}>{(icon) => <Icon name={icon()} size={16} class="text-muted-foreground" />}</If>
      {/* The label keeps its width; a long value (a path) is the one cut. */}
      <Text class={`shrink-0 ${uiText("sm")} text-foreground`}>{props.label}</Text>
      <If when={props.value}>
        {(v) => (
          <Text
            class={`line-clamp-1 min-w-0 flex-1 text-right ${uiText("sm")} ${props.valueClass ?? "text-muted-foreground"} ${props.mono ? "font-mono" : ""}`}
          >
            {v()}
          </Text>
        )}
      </If>
    </View>
  );
}
