import { batch, signal, untracked, windowSize } from "nsh";
import { openConversation } from "../stores/conversations.ts";
import { drawers, layout, type RightTab, SIDEBAR_DRAWER_BELOW, updateLayout } from "../stores/ui.ts";
import {
  activateTab,
  closeTab,
  collapse,
  openTab,
  toggleMaximized,
  type TabRequest,
  type Workbench,
} from "../stores/workbench.ts";
import { DRAWER_BELOW } from "../stores/workbenchLayout.ts";
import { ownerId, panel, shownTab, updateWorkbench, visibleConversation, workbench } from "../stores/workbenchState.ts";
import { activePane, focusPane } from "../features/session/panes.ts";

export const narrow = () => windowSize().width < SIDEBAR_DRAWER_BELOW;
export const compact = () => windowSize().width < DRAWER_BELOW;
export const sidebarShown = () => (narrow() ? drawers().sidebar : layout().sidebarOpen);
export { panel };

export const overviewPopoverOpen = signal(false);
export const overviewPinnedThreadId = signal<string | null>(null);
export const overviewFloatingShown = () => overviewPopoverOpen() && panel().allowPopover;
export const dockedOverviewOnly = () => panel().dockedOverview;

export function toggleSidebar() {
  if (!narrow()) return updateLayout({ sidebarOpen: !layout().sidebarOpen });
  if (panel().drawer) collapseWorkbench();
  drawers.set({ sidebar: !drawers().sidebar });
}

function takeWorkbenchFocus() {
  const side = visibleConversation();
  activePane.set(side ? "side" : "workbench");
  if (side)
    setTimeout(() => {
      if (activePane() === "side" && visibleConversation()?.threadId === side.threadId) focusPane("side");
    }, 0);
}

function reveal(change: (s: Workbench) => Workbench) {
  batch(() => {
    overviewPopoverOpen.set(false);
    if (drawers().sidebar) drawers.set({ sidebar: false });
    updateWorkbench(change);
    const side = visibleConversation();
    if (side) openConversation(side.threadId);
    if (shownTab()) takeWorkbenchFocus();
  });
}

export const showWorkbenchTab = (request: TabRequest, preview = false) => reveal((s) => openTab(s, request, preview));
export const selectTab = (id: number) => reveal((s) => activateTab(s, id));
export const maximizeWorkbench = () => reveal(toggleMaximized);
export const collapseWorkbench = () => updateWorkbench(collapse);

export function closeWorkbenchTab(id: number) {
  batch(() => {
    const active = shownTab()?.id === id;
    updateWorkbench((s) => closeTab(s, id));
    if (active && shownTab()) takeWorkbenchFocus();
    if (!panel().hasTabs && !layout().rightOpen) updateLayout({ rightOpen: true });
  });
}

/** Bring the main conversation into view before a deep link, or inserting diff notes. */
export function revealMain() {
  if (panel().coversMain) collapseWorkbench();
  activePane.set("main");
}

export function pressOverview() {
  if (!panel().overviewFloats) return updateLayout({ rightOpen: !layout().rightOpen });
  if (overviewPopoverOpen()) overviewPopoverOpen.set(false);
  else showOverview();
}

function showOverview() {
  if (!panel().overviewFloats) return updateLayout({ rightOpen: true });
  batch(() => {
    if (compact()) {
      const view = visibleConversation();
      overviewPinnedThreadId.set(view?.kind === "delegation" ? view.threadId : null);
      collapseWorkbench();
    } else if (panel().maximized) updateWorkbench(toggleMaximized);
    overviewPopoverOpen.set(true);
  });
}

export function toggleRightPanel() {
  if (!untracked(ownerId)) return;
  if (overviewPopoverOpen()) return overviewPopoverOpen.set(false);
  if (panel().expanded) return collapseWorkbench();
  const id = workbench()?.activeTabId;
  if (id != null) return selectTab(id);
  pressOverview();
}

export function showTab(tab: RightTab) {
  const sourceThreadId = ownerId();
  if (!sourceThreadId) return;
  if (tab === "overview") return showOverview();
  if (tab === "delegations") return showWorkbenchTab({ kind: tab, sourceThreadId, inspectedChildId: null });
  showWorkbenchTab({ kind: tab, sourceThreadId });
}
