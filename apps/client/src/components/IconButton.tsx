import { Button } from "nsh/base";
import { Icon, type IconName, type IconSize } from "./Icon.tsx";
import { PRESS_ICON } from "./motion.ts";
import { TooltipText } from "./Tooltip.tsx";

/** A square icon-only button. `label` is its accessible name (and what a tooltip would say). */
export function IconButton(props: {
  icon: IconName;
  label: string;
  onPress?: () => void;
  size?: "sm" | "md";
  /** Narrower horizontal hit box (`w-7` while keeping `h-8` and the 16pt icon), for tight top bars. */
  compact?: boolean;
  /** The icon's size when the default (16) is not the one. */
  iconSize?: IconSize;
  selected?: boolean;
  disabled?: boolean;
  /** Shows `label` on hover, where the icon alone may not say what pressing it does. */
  tooltip?: boolean;
  /** Where the hover tip opens relative to the button (`"bottom"` in a window's top bar, so the top edge does not clip it). */
  tooltipPlacement?: "top" | "bottom" | "left" | "right";
  tooltipAlign?: "start" | "center" | "end";
  class?: string;
}) {
  const box = () =>
    props.size === "sm" ? "h-7 w-7 rounded-md" : props.compact ? "h-8 w-7 rounded-lg" : "h-8 w-8 rounded-lg";
  return (
    <Button
      accessibilityLabel={props.label}
      onPress={props.onPress}
      disabled={props.disabled}
      selected={props.selected}
      tooltip={
        props.tooltip ? (
          <TooltipText text={props.label} placement={props.tooltipPlacement} align={props.tooltipAlign} />
        ) : undefined
      }
      class={`group items-center justify-center ${box()} text-muted-foreground hover:bg-accent hover:text-foreground selected:bg-accent selected:text-foreground disabled:opacity-40 ${PRESS_ICON} ${props.class ?? ""}`}
    >
      <Icon name={props.icon} size={props.iconSize ?? 16} />
    </Button>
  );
}
