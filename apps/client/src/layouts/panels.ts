// Showing and hiding the sidebar and the right panel: docked columns in a wide window, drawers below
// `SIDEBAR_DRAWER_BELOW` / `RIGHT_DRAWER_BELOW`. ⌘B, ⌘⇧B, the top bar's tools and ⌘K go through these. The overview
// docks as the right column while nothing else is there, else floats as a small drawer at the conversation's right edge
// (`stores/panelMode.ts`, `OverviewFloatingDrawer`).
import { batch, signal, untracked, windowSize } from "nsh";
import {
  dockedOverviewOnly as dockedOverviewOnlyIn,
  overviewAsPopover as overviewAsPopoverIn,
  overviewPopoverAllowed as overviewPopoverAllowedIn,
  type OverviewAction,
  type PanelState,
  pressOverviewAction,
  rightPanelAction,
  showOverviewAction,
} from "../stores/panelMode.ts";
import {
  drawers,
  layout,
  RIGHT_DRAWER_BELOW,
  type RightTab,
  sideMaximized,
  sideView,
  SIDEBAR_DRAWER_BELOW,
  updateLayout,
} from "../stores/ui.ts";

export const narrow = () => windowSize().width < SIDEBAR_DRAWER_BELOW;
export const compact = () => windowSize().width < RIGHT_DRAWER_BELOW;

export function toggleSidebar() {
  if (narrow()) drawers.set({ ...drawers(), sidebar: !drawers().sidebar });
  else updateLayout({ sidebarOpen: !layout().sidebarOpen });
}

/** The side panel is open (over the right panel, or filling the main view). */
export const sideShown = () => sideView() !== null;

/**
 * Closes the side panel: the right panel shows again as it was under it (closed, if it was). Focus goes back to the
 * main conversation when the side one had it (`AppShell`).
 */
export function closeSide() {
  sideView.set(null);
  sideMaximized.set(false);
}

/** The floating overview (the small drawer at the conversation's right edge) is open. */
export const overviewPopoverOpen = signal(false);
/**
 * The delegation's child conversation the floating overview stays about after ⌘K closed the narrow window's side
 * panel showing it (`floatingOverviewThreadId`); `AppShell` clears it as the overview closes.
 */
export const overviewPinnedThreadId = signal<string | null>(null);

const panelState = (): PanelState => ({
  compact: compact(),
  sideOpen: sideShown(),
  sideMaximized: sideMaximized(),
  rightOpen: layout().rightOpen,
  rightTab: layout().rightTab,
});
/** The overview shows as the popover (the right column holds something else, or the window is narrow). */
export const overviewAsPopover = () => overviewAsPopoverIn(panelState());
/** The floating overview shows: open, while the overview does not dock. */
export const overviewFloatingShown = () => overviewPopoverOpen() && overviewAsPopover();
/** A wide window's right column holds the overview alone, with the panel's tools on its own top bar. */
export const dockedOverviewOnly = () => dockedOverviewOnlyIn(panelState());
/** The popover may stay open now (`AppShell` closes it otherwise). */
export const overviewPopoverAllowed = () => overviewPopoverAllowedIn(panelState(), drawers().right);

function applyOverview(action: OverviewAction) {
  if (action.kind === "popover") overviewPopoverOpen.set(action.open);
  else updateLayout({ rightTab: "overview", rightOpen: action.rightOpen });
}

/** The top bar's overview tool: the popover, or the docked overview, on or off. */
export function pressOverview() {
  applyOverview(pressOverviewAction(untracked(panelState), untracked(overviewPopoverOpen)));
}

/** Shows the overview (⌘K): docked, or as the popover; never hides it. */
export function showOverview() {
  const action = showOverviewAction(untracked(panelState), untracked(drawers).right);
  // At once: `AppShell` drops the pin while the overview is closed or a side panel shows, never in between here.
  batch(() => {
    if (action.restoreSide) sideMaximized.set(false);
    if (action.closeDrawer) {
      // The overview stays about the child conversation the side panel showed, closed with it here.
      const view = untracked(sideView);
      overviewPinnedThreadId.set(view?.kind === "delegation" ? view.threadId : null);
      closeSide();
      drawers.set({ ...untracked(drawers), right: false });
    }
    applyOverview(action);
  });
}

/**
 * ⌘⇧B: closes the overview popover when it is open; with the side panel open, hides it together with the right panel
 * it covers; else the right panel (in a narrow window, the overview's popover while the overview is the Tab picked).
 */
export function toggleRightPanel() {
  switch (rightPanelAction(untracked(panelState), untracked(overviewPopoverOpen))) {
    case "closePopover":
      return overviewPopoverOpen.set(false);
    case "closeSide":
      closeSide();
      if (compact()) drawers.set({ ...drawers(), right: false });
      else updateLayout({ rightOpen: false });
      return;
    case "togglePopover":
      return overviewPopoverOpen.set(true);
    case "toggleDrawer":
      return drawers.set({ ...drawers(), right: !drawers().right });
    case "toggleDocked":
      return updateLayout({ rightOpen: !layout().rightOpen });
  }
}

/** The right panel's "×": closes it (the drawer in a narrow window). */
export function closeRightPanel() {
  if (compact()) drawers.set({ ...drawers(), right: false });
  else updateLayout({ rightOpen: false });
}

export const sidebarShown = () => (narrow() ? drawers().sidebar : layout().sidebarOpen);
export const rightShown = () => (compact() ? drawers().right : layout().rightOpen);

/**
 * A side-panel tool in the top bar: picks its tab, or closes the panel when that tab already shows. Over the side
 * panel, it closes that and shows the tab. The overview's tool has its own way (`pressOverview`).
 */
export function pressTool(tab: RightTab) {
  if (tab === "overview") return pressOverview();
  overviewPopoverOpen.set(false);
  if (sideShown()) {
    closeSide();
    return showTab(tab);
  }
  if (rightShown() && layout().rightTab === tab) return closeRightPanel();
  showTab(tab);
}

/**
 * Shows the right panel on `tab` (closing any side panel over it and the overview popover, opening the right panel
 * if closed). The overview shows docked or as the popover (`showOverview`).
 */
export function showTab(tab: RightTab) {
  if (tab === "overview") return showOverview();
  overviewPopoverOpen.set(false);
  if (sideShown()) closeSide();
  updateLayout({ rightTab: tab });
  if (compact()) drawers.set({ ...drawers(), right: true });
  else updateLayout({ rightOpen: true });
}
