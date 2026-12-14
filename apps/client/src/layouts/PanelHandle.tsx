// A panel boundary's handle (`ResizablePanelGroup`'s `renderHandle`). From macOS 27, in the hidden title bar's strip
// at the window's top (32 pt), AppKit hands a press only to a view that can become first responder, which NSH's views
// are only when they are key stops (`onPress` or `focusable`); over any other view the window server drags the window
// before NSH sees the press, whatever `windowDrag` says. NSH's band (9 pt across) is none, so pressing the line there
// moved the window instead of the boundary. This view covers the band (`HANDLE_CLASS`) and is `focusable`: the press
// reaches NSH, where `windowDrag: false` keeps it from dragging the window and the band takes the drag. The line itself,
// 1 pt in the middle: the border's color, the ring's under the pointer, the primary while pressed or dragged.
import { View, windowSize } from "nsh";
import type { ResizeHandleContext } from "nsh/base";

/** The handle's indicator: the band's whole width, clipping what is drawn in it to the boundary's length. */
export const HANDLE_CLASS = "w-[9px] overflow-hidden";

export function PanelHandle(handle: ResizeHandleContext) {
  // Under the pointer: this view's own hover (`group`), the view the pointer is over now that it can take presses
  // (the band's state stays idle then, and after a release with the pointer still on it).
  const tone =
    handle.state === "pressed" || handle.state === "dragging"
      ? "bg-primary"
      : handle.state === "hovered"
        ? "bg-ring"
        : "bg-border group-hover:bg-ring";
  // What `renderHandle` draws sits in a wrapper of no size, so it cannot fill the indicator by flex or percentages:
  // it is as tall as the window instead, and the indicator cuts it to the boundary. Screen readers have the band
  // (adjustable, labeled): this view stays out of their way.
  return (
    <View
      focusable
      importantForAccessibility="no"
      desktop={{ windowDrag: false }}
      class="group w-[9px] items-center"
      style={{ height: windowSize().height }}
    >
      <View class={`w-px flex-1 ${tone}`} />
    </View>
  );
}
