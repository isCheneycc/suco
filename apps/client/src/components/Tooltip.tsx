import { uiFont, uiText } from "../platform/fonts.ts";
import { Text } from "nsh";
import { Tooltip, type TooltipProps } from "nsh/base";
import { fontSmoothingClass } from "../stores/ui.ts";
import { TOOLTIP_ENDING, TOOLTIP_MOTION, TOOLTIP_STARTING } from "./motion.ts";
import { RADIUS } from "./surfaces.ts";

/** A hover tip (a view's `tooltip`): light text on the foreground color, readable in light and dark; it fades in, and
 * out quicker. */
export function TooltipText(props: {
  text: string;
  fixedTypography?: boolean;
  placement?: TooltipProps["placement"];
  align?: TooltipProps["align"];
}) {
  return (
    <Tooltip
      placement={props.placement}
      align={props.align}
      class={`${RADIUS.md} bg-foreground px-2 py-1 ${TOOLTIP_MOTION} ${props.fixedTypography ? fontSmoothingClass() : uiFont()}`}
      startingClass={TOOLTIP_STARTING}
      endingClass={TOOLTIP_ENDING}
    >
      <Text class={`${props.fixedTypography ? "text-xs" : uiText("xs")} text-background`}>{props.text}</Text>
    </Tooltip>
  );
}
