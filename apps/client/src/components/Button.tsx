import { uiText } from "../platform/fonts.ts";
import type { ThemeColorToken } from "../stores/theme.ts";
import { type JSX, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon, type IconName } from "./Icon.tsx";
import { PRESS } from "./motion.ts";
import { DotMatrix } from "./Running.tsx";
import { RADIUS } from "./surfaces.ts";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "destructive"
  | "destructive-outline"
  | "ghost-destructive";

const VARIANTS: Record<ButtonVariant, { box: string; text: string; spinner: ThemeColorToken }> = {
  primary: { box: "bg-action hover:bg-action-hover", text: "text-action-foreground", spinner: "action-foreground" },
  /**
   * A soft fill and no outline. In dark themes the secondary token is a hair off the card, so a wash of the text color
   * keeps it visible on a card as on the page.
   */
  secondary: {
    box: "bg-secondary hover:bg-foreground/10 dark:bg-foreground/10 dark:hover:bg-foreground/20",
    text: "text-foreground",
    spinner: "foreground",
  },
  ghost: { box: "hover:bg-accent", text: "text-foreground", spinner: "foreground" },
  destructive: {
    box: "bg-destructive hover:bg-destructive-hover",
    text: "text-destructive-foreground",
    spinner: "destructive-foreground",
  },
  /** A destructive action that is not the main one. */
  "destructive-outline": {
    box: "bg-card border border-destructive/50 hover:bg-destructive/10",
    text: "text-destructive",
    spinner: "destructive",
  },
  /** Beside a ghost button: faint until hovered, then the danger color. */
  "ghost-destructive": {
    box: "hover:bg-destructive/10",
    text: "text-muted-foreground hover:text-destructive",
    spinner: "muted-foreground",
  },
};

export function Button(props: {
  label: string;
  onPress?: () => void;
  variant?: ButtonVariant;
  icon?: IconName;
  size?: "sm" | "md";
  compact?: boolean;
  tooltip?: JSX.Element;
  disabled?: boolean;
  busy?: boolean;
  class?: string;
}) {
  const small = () => props.size === "sm";
  const dimensions = () =>
    small() ? `min-h-7 shrink-0 ${RADIUS.md} ${props.compact ? "px-1.5" : "px-2.5"}` : `min-h-8 ${RADIUS.lg} px-3`;
  const v = () => VARIANTS[props.variant ?? "secondary"];
  return (
    <BaseButton
      accessibilityLabel={props.label}
      tooltip={props.tooltip}
      onPress={props.onPress}
      disabled={props.disabled || props.busy}
      busy={props.busy}
      class={`${dimensions()} relative flex-row items-center justify-center gap-1.5 ${props.busy ? "disabled:opacity-80" : "disabled:opacity-50"} ${PRESS} ${v().box} ${v().text} ${props.class ?? ""}`}
    >
      <If when={props.icon}>
        {(icon) => <Icon name={icon()} size={small() ? 12 : 16} class={props.busy ? "opacity-0" : undefined} />}
      </If>
      <Text class={`${uiText(small() ? 12 : "sm", 500)} ${props.busy ? "opacity-0" : ""}`}>{props.label}</Text>
      <If when={props.busy}>
        <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
          <DotMatrix size={small() ? 12 : 14} token={v().spinner} />
        </View>
      </If>
    </BaseButton>
  );
}
