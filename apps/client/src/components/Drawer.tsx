import { uiFont } from "../platform/fonts.ts";
import { Sheet } from "nsh/base";
import { cleanup, effect, keymap, type JSX } from "nsh";
import { SURFACE } from "./surfaces.ts";

/** A panel that slides over the window from one side (narrow windows). */
export function Drawer(props: {
  open: boolean;
  side: "left" | "right";
  width: number;
  label: string;
  onClose: () => void;
  /** A conversation in a drawer owns Escape just like a docked conversation. */
  onEscape?: () => void;
  children?: JSX.Element;
}) {
  // Esc closes it. The window's own Esc (the pane router, `features/session/panes.ts`) is bound first and would take
  // it from the sheet (NSH 0.9); bound later while it is open, this comes first. Not over a focused field: a
  // conversation's editor in it keeps its Esc (it stops that conversation's turn).
  effect(() => {
    if (!props.open) return;
    cleanup(keymap.bind("escape", () => (props.onEscape ?? props.onClose)()));
  });
  return (
    <Sheet
      open={props.open}
      side={props.side}
      closeOnEscape={!props.onEscape}
      accessibilityLabel={props.label}
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      popupClass={`h-full border-border shadow-lg ${props.side === "left" ? "bg-sidebar" : "bg-background"} ${uiFont()}`}
      popupStyle={{ width: props.width }}
      backdropClass={SURFACE.backdrop}
    >
      {props.children}
    </Sheet>
  );
}
