import { View } from "nsh";
import { Icon, type IconSize } from "./Icon.tsx";

/** A disclosure arrow: it points right while closed and turns down as it opens (at once with reduced motion). What it
 * opens shows and goes at once; only the arrow moves. */
export function Chevron(props: {
  open: boolean;
  size: IconSize;
  /** The arrow's color classes (`text-faint` by default). */
  tint?: string;
  /** Layout classes for the arrow's box. */
  class?: string;
}) {
  return (
    <View
      class={`transition-transform duration-150 ease-out-strong motion-reduce:transition-none ${props.class ?? ""}`}
      style={{ transform: [{ rotate: props.open ? "90deg" : "0deg" }] }}
    >
      <Icon name="chevronRight" size={props.size} class={props.tint ?? "text-faint"} />
    </View>
  );
}
