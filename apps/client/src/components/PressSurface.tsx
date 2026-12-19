import { View, type JSX, type PressEvent } from "nsh";

/** NSH delivers Return, Space and assistive activation through onPress (clickCount 0).
 * A second onKeyDown handler would activate twice. Pointer modifiers are on event.modifiers. */
export function PressSurface(props: {
  accessibilityLabel: string;
  onPress: (event: PressEvent) => void;
  onPressDown?: (event: PressEvent) => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  selected?: boolean;
  disabled?: boolean;
  class?: string;
  tooltip?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <View
      role="button"
      desktop={{ windowDrag: false }}
      focusable={!props.disabled}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ selected: props.selected }}
      tooltip={props.tooltip}
      onPress={(event) => {
        if (!props.disabled) props.onPress(event);
      }}
      onPressDown={
        props.onPressDown
          ? (event) => {
              if (!props.disabled) props.onPressDown?.(event);
            }
          : undefined
      }
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
      class={`cursor-pointer hover:bg-accent selected:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40 ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}
