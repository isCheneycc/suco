// Where the overview shows: docked as the right column of a wide window while nothing else is there, or
// floating ("popover" here) as a small drawer at the conversation's right edge once the right column holds something
// else (a side chat, a delegation's child conversation, delegations, changes) or the window is narrow; it never
// takes their place nor fills a drawer. What the overview tool, ⌘K and ⌘⇧B do in each case. Pure, for node:test;
// `layouts/panels.ts` applies it.
export interface PanelState {
  /** The window is narrow: the right panel is a drawer (`RIGHT_DRAWER_BELOW`). */
  compact: boolean;
  /** The side panel shows (a side chat or a delegation's child conversation). */
  sideOpen: boolean;
  /** The side panel fills the main view (the conversation and its top bar hidden). */
  sideMaximized: boolean;
  /** The docked right panel is open (`layout().rightOpen`; a wide window's). */
  rightOpen: boolean;
  /** The right panel's Tab (`RightTab` of `stores/ui.ts`, which node:test cannot load). */
  rightTab: string;
}

/** The right column holds something other than the overview (wide), or the side panel shows. */
export const rightHasOtherContent = (s: PanelState): boolean =>
  s.sideOpen || (!s.compact && s.rightOpen && s.rightTab !== "overview");

/** The overview shows as a popover, not docked. */
export const overviewAsPopover = (s: PanelState): boolean => s.compact || rightHasOtherContent(s);

/** A wide window's right column holds the overview alone: the panel's tools go on its own top bar. */
export const dockedOverviewOnly = (s: PanelState): boolean =>
  !s.compact && !s.sideOpen && s.rightOpen && s.rightTab === "overview";

/**
 * A narrow window's right drawer (modal, over the whole window) shows: the side panel, or the right panel's Tab.
 * `drawerOpen`: `drawers().right`.
 */
const coveringDrawer = (s: PanelState, drawerOpen: boolean): boolean =>
  s.compact && (s.sideOpen || drawerShowsTab(s, drawerOpen));

/**
 * The popover may stay open: it is the overview's way of showing now, its tool can be seen (the top bar is hidden
 * while the side panel fills the main view), and no narrow window's drawer covers it (the window narrowed with the
 * side panel open beside it).
 */
export const overviewPopoverAllowed = (s: PanelState, drawerOpen: boolean): boolean =>
  overviewAsPopover(s) && !(s.sideOpen && s.sideMaximized) && !coveringDrawer(s, drawerOpen);

export type OverviewAction =
  /** Open or close the popover; the right column stays as it is. */
  | { kind: "popover"; open: boolean }
  /** Dock the overview as the right column (`rightOpen`), or put it away. */
  | { kind: "dock"; rightOpen: boolean };

/** The top bar's overview tool: toggles the popover, or the docked overview. */
export function pressOverviewAction(s: PanelState, popoverOpen: boolean): OverviewAction {
  if (overviewAsPopover(s)) return { kind: "popover", open: !popoverOpen };
  return { kind: "dock", rightOpen: !dockedOverviewOnly(s) };
}

/**
 * ⌘K's "查看概览": shows the overview, never hides it. Over a side panel filling a wide window's main view it is
 * restored first (`restoreSide`) so the popover has its tool to show with; in a narrow window the right drawer (the
 * side panel's there, restored or not) closes instead (`closeDrawer`), as it would cover the popover.
 */
export function showOverviewAction(
  s: PanelState,
  drawerOpen: boolean,
): OverviewAction & { restoreSide: boolean; closeDrawer: boolean } {
  const restoreSide = !s.compact && s.sideOpen && s.sideMaximized;
  const closeDrawer = coveringDrawer(s, drawerOpen);
  if (overviewAsPopover(s)) return { kind: "popover", open: true, restoreSide, closeDrawer };
  return { kind: "dock", rightOpen: true, restoreSide, closeDrawer };
}

export type RightPanelAction =
  | "closePopover"
  /** Closes the side panel and the right panel under it. */
  | "closeSide"
  | "togglePopover"
  | "toggleDrawer"
  | "toggleDocked";

/**
 * ⌘⇧B: closes the overview popover when it is open; else, with the side panel open, hides it with the right panel;
 * in a narrow window the overview (which never fills the drawer) is its popover, any other Tab the drawer; in a wide
 * one the docked right panel.
 */
export function rightPanelAction(s: PanelState, popoverOpen: boolean): RightPanelAction {
  if (popoverOpen) return "closePopover";
  if (s.sideOpen) return "closeSide";
  if (s.compact) return s.rightTab === "overview" ? "togglePopover" : "toggleDrawer";
  return "toggleDocked";
}

/** The right drawer shows the right panel (narrow window): never for the overview, which is the popover's. */
export const drawerShowsTab = (s: PanelState, drawerOpen: boolean): boolean =>
  s.compact && drawerOpen && s.rightTab !== "overview";

/**
 * The conversation the overview popover is about (the one looked at): a delegation's child conversation
 * while the side panel shows it (and it is there), else the main one; a side chat is the main conversation's aside.
 */
export function overviewThreadId(
  mainThreadId: string,
  side: { kind: "delegation" | "side"; threadId: string } | null,
  exists: (threadId: string) => boolean,
): string {
  return side?.kind === "delegation" && exists(side.threadId) ? side.threadId : mainThreadId;
}

/**
 * The conversation the floating overview is about: the delegation's child conversation ⌘K pinned it to (`pinned`:
 * it closed the narrow window's side panel showing that one, so the side panel no longer says), while no side panel
 * shows and it is there; else the one looked at (`overviewThreadId`): a side panel opened since says.
 */
export function floatingOverviewThreadId(
  mainThreadId: string,
  side: { kind: "delegation" | "side"; threadId: string } | null,
  pinned: string | null,
  exists: (threadId: string) => boolean,
): string {
  return side === null && pinned !== null && exists(pinned) ? pinned : overviewThreadId(mainThreadId, side, exists);
}
