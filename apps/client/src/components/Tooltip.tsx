import { uiFont, uiText } from "../platform/fonts.ts";
import { Text, type TextStyle } from "nsh";
import { Tooltip, type TooltipProps } from "nsh/base";
import { fontSmoothingClass } from "../stores/ui.ts";
import { TOOLTIP_ENDING, TOOLTIP_MOTION, TOOLTIP_STARTING } from "./motion.ts";
import { RADIUS } from "./surfaces.ts";

/** Maximum width shared by text tooltips so long descriptions, paths, and errors wrap cleanly inside the viewport. */
const TOOLTIP_MAX_WIDTH = "max-w-[320px]";

function lineStyle(limit: number | undefined): TextStyle | undefined {
  return limit && limit > 0 ? { numberOfLines: limit } : undefined;
}

/** A hover tip (a view's `tooltip`): light text on the foreground color, readable in light and dark; it fades in, and
 * out quicker. */
export function TooltipText(props: {
  text: string;
  /** Optional secondary text rendered below `text` (e.g. a skill's description under its full name). */
  detail?: string;
  /** Clamp `text` to at most this many lines (with trailing ellipsis). Omit to show all lines. */
  maxLines?: number;
  /** Clamp `detail` to at most this many lines (with trailing ellipsis). Omit to show all lines. */
  detailMaxLines?: number;
  fixedTypography?: boolean;
  placement?: TooltipProps["placement"];
  align?: TooltipProps["align"];
  offset?: TooltipProps["offset"];
}) {
  const detail = () => props.detail?.trim() ?? "";
  const primaryTypography = () =>
    props.fixedTypography ? (detail() ? "text-xs font-medium" : "text-xs") : uiText("xs", detail() ? 500 : 400);
  const secondaryTypography = () => (props.fixedTypography ? "text-xs" : uiText("xs"));
  return (
    <Tooltip
      placement={props.placement}
      align={props.align}
      offset={props.offset}
      class={`${TOOLTIP_MAX_WIDTH} flex-col ${detail() ? "gap-0.5 px-2.5 py-1.5" : "px-2 py-1"} ${RADIUS.md} bg-foreground ${TOOLTIP_MOTION} ${props.fixedTypography ? fontSmoothingClass() : uiFont()}`}
      startingClass={TOOLTIP_STARTING}
      endingClass={TOOLTIP_ENDING}
    >
      <Text style={lineStyle(props.maxLines)} class={`min-w-0 ${primaryTypography()} text-background`}>
        {props.text}
      </Text>
      <If when={detail()}>
        {(body) => (
          <Text style={lineStyle(props.detailMaxLines)} class={`min-w-0 ${secondaryTypography()} text-background/80`}>
            {body()}
          </Text>
        )}
      </If>
    </Tooltip>
  );
}
