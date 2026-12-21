import { Button } from "nsh/base";
import { Icon, type IconName, type IconSize } from "./Icon.tsx";
import { PRESS_ICON } from "./motion.ts";
import { RADIUS } from "./surfaces.ts";
import { TooltipText } from "./Tooltip.tsx";

const sizes = {
  "2xs": { box: `h-5 w-5 ${RADIUS.sm}`, iconSize: 12 },
  xs: { box: `h-6 w-6 ${RADIUS.md}`, iconSize: 12 },
  sm: { box: `h-7 w-7 ${RADIUS.md}`, iconSize: 16 },
  md: { box: `h-8 w-8 ${RADIUS.lg}`, iconSize: 16 },
} as const;
export type IconButtonSize = keyof typeof sizes;

export interface IconButtonProps {
  icon: IconName;
  label: string;
  size?: IconButtonSize;
  /** Narrower md hit box for tight top bars. */
  compact?: boolean;
  iconSize?: IconSize;
  disabled?: boolean;
  /** Show the accessible label, or a shorter hint, on hover. */
  tooltip?: boolean | string;
  tooltipPlacement?: "top" | "bottom" | "left" | "right";
  tooltipAlign?: "start" | "center" | "end";
  class?: string;
}

export function iconButtonSize(props: IconButtonProps): IconSize {
  return props.iconSize ?? sizes[props.size ?? "md"].iconSize;
}

export function iconButtonClass(props: IconButtonProps) {
  const size = props.size ?? "md";
  const box = size === "md" && props.compact ? `h-8 w-7 ${RADIUS.lg}` : sizes[size].box;
  return `group shrink-0 items-center justify-center ${box} text-muted-foreground hover:bg-accent hover:text-foreground selected:bg-accent selected:text-foreground disabled:opacity-40 ${PRESS_ICON} ${props.class ?? ""}`;
}

export function iconButtonTooltip(props: IconButtonProps) {
  return props.tooltip ? (
    <TooltipText
      text={typeof props.tooltip === "string" ? props.tooltip : props.label}
      placement={props.tooltipPlacement}
      align={props.tooltipAlign}
    />
  ) : undefined;
}

/** A square icon-only button. */
export function IconButton(
  props: IconButtonProps & { onPress?: () => void; onPressDown?: () => void; selected?: boolean },
) {
  return (
    <Button
      accessibilityLabel={props.label}
      onPress={props.onPress}
      onPressDown={props.onPressDown}
      disabled={props.disabled}
      selected={props.selected}
      tooltip={iconButtonTooltip(props)}
      class={iconButtonClass(props)}
    >
      <Icon name={props.icon} size={iconButtonSize(props)} />
    </Button>
  );
}
