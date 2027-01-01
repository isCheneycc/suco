import { batch, signal, untracked, windowSize } from "nsh";
import { openConversation } from "../stores/conversations.ts";
import {
  drawers,
  expandGroup,
  layout,
  type RightTab,
  revealRow,
  setSidebarMode,
  SIDEBAR_DRAWER_BELOW,
  unhideProject,
  updateLayout,
} from "../stores/ui.ts";
import {
  activateTab,
  closeTab,
  collapse,
  openTab,
  setOverview,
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

export interface OverviewFocusRequest {
  readonly threadId: string;
  readonly section: "subagents";
  readonly seq: number;
}

let overviewFocusSeq = 0;
export const overviewPopoverOpen = signal(false);
export const overviewPinnedThreadId = signal<string | null>(null);
export const overviewFocusRequest = signal<OverviewFocusRequest | null>(null);
export const overviewFloatingShown = () => overviewPopoverOpen() && panel().allowPopover;
export const dockedOverviewOnly = () => panel().dockedOverview;

export function closeOverviewPopover() {
  batch(() => {
    overviewPopoverOpen.set(false);
    overviewFocusRequest.set(null);
  });
}

export function toggleSidebar() {
  if (!narrow()) return updateLayout({ sidebarOpen: !layout().sidebarOpen });
  if (panel().drawer) collapseWorkbench();
  drawers.set({ sidebar: !drawers().sidebar });
}

export function showSidebar() {
  if (!sidebarShown()) toggleSidebar();
}

export function revealProjectInSidebar(projectId: string, options: { byProject?: boolean } = {}) {
  batch(() => {
    unhideProject(projectId);
    if (options.byProject) setSidebarMode("revealProject");
    showSidebar();
    expandGroup(projectId);
    revealRow.set(`header:${projectId}`);
  });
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
    overviewFocusRequest.set(null);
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
    updateWorkbench((s) => closeTab(s, id, layout().rightOpen));
    if (active && shownTab()) takeWorkbenchFocus();
  });
}

/** Bring the main conversation into view before a deep link, or inserting diff notes. */
export function revealMain() {
  if (panel().coversMain) collapseWorkbench();
  activePane.set("main");
}

function setDockedOverview(open: boolean) {
  batch(() => {
    if (!open) overviewFocusRequest.set(null);
    updateWorkbench((s) => setOverview(s, open));
    if (!panel().hasTabs) updateLayout({ rightOpen: open });
  });
}

export function pressOverview() {
  if (!panel().overviewFloats) return setDockedOverview(!panel().dockedOverview);
  if (overviewPopoverOpen()) closeOverviewPopover();
  else showOverview();
}

/** Opens Overview and scrolls once to Subagents. */
export function openOverviewToSubagents(threadId: string) {
  batch(() => {
    overviewFocusRequest.set({ threadId, section: "subagents", seq: ++overviewFocusSeq });
    showOverview(threadId);
  });
}

function showOverview(threadId?: string) {
  if (!panel().overviewFloats) return setDockedOverview(true);
  batch(() => {
    const view = visibleConversation();
    const target = threadId ?? (view?.kind === "delegation" ? view.threadId : null);
    overviewPinnedThreadId.set(target === ownerId() ? null : target);
    if (compact()) collapseWorkbench();
    else if (panel().maximized) updateWorkbench(toggleMaximized);
    overviewPopoverOpen.set(true);
  });
}

export function restoreWorkbench() {
  const id = workbench()?.activeTabId;
  if (id != null) selectTab(id);
}

export function toggleRightPanel() {
  if (!untracked(ownerId)) return;
  if (overviewPopoverOpen()) return closeOverviewPopover();
  if (panel().expanded) return collapseWorkbench();
  if (panel().dockedOverview) return setDockedOverview(false);
  if (panel().restore) return restoreWorkbench();
  showOverview();
}

export function showTab(tab: RightTab) {
  const sourceThreadId = ownerId();
  if (!sourceThreadId) return;
  if (tab === "overview") return showOverview();
  if (tab === "delegations") return showWorkbenchTab({ kind: tab, sourceThreadId, inspectedChildId: null });
  showWorkbenchTab({ kind: tab, sourceThreadId });
}
