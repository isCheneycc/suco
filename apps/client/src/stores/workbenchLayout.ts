import { isHtmlArtifactResource } from "./surfaceSpecs.ts";
import { visibleTab, type Workbench } from "./workbench.ts";

export const MAIN_MIN = 360;
export const WORKBENCH = { size: 360, min: 360 } as const;
export const FLOATING_OVERVIEW_WIDTH = 360;
export const DRAWER_BELOW = 1100;
const DRAWER_MARGIN = 48;
const HTML_WORKBENCH_MAX = 800;
const HTML_CHAT_PREFERRED_MIN = 480;
const HTML_DRAWER_RATIO = 0.88;

export function workbenchLayout(
  s: Workbench | null,
  windowWidth: number,
  sidebarWidth: number,
  overviewOpen: boolean,
  preferredWidth: number,
) {
  const hasTabs = !!s?.tabs.length;
  const mode = s?.mode ?? "inherit";
  const expanded = s?.mode === "workbench";
  const maximized = expanded && s.maximized;
  const tab = visibleTab(s);
  const htmlPreview = !!tab && "key" in tab && isHtmlArtifactResource(tab.key.resource);
  const compact = windowWidth < DRAWER_BELOW;
  const overviewFloats = compact || expanded;
  const dockedOverview = !overviewFloats && (mode === "inherit" ? overviewOpen : mode === "overview");
  const drawer = expanded && compact && !maximized;
  const contentWidth = windowWidth - sidebarWidth;
  const available = contentWidth - MAIN_MIN;
  let targetWidth = preferredWidth;
  let drawerWidth: number = WORKBENCH.size;
  if (htmlPreview) {
    const autoWidth = Math.min(
      HTML_WORKBENCH_MAX,
      Math.round(contentWidth / 2),
      contentWidth - HTML_CHAT_PREFERRED_MIN,
    );
    targetWidth = s?.htmlWidth ?? Math.max(preferredWidth, autoWidth);
    drawerWidth = Math.min(HTML_WORKBENCH_MAX, Math.round(windowWidth * HTML_DRAWER_RATIO));
  }
  return {
    hasTabs,
    expanded,
    maximized,
    drawer,
    htmlPreview,
    coversMain: maximized || drawer,
    dockedOverview,
    restore: hasTabs && !expanded,
    docked: dockedOverview || (expanded && !drawer),
    overviewFloats,
    allowPopover: overviewFloats && !drawer && !maximized,
    width: Math.max(WORKBENCH.min, Math.min(targetWidth, available)),
    drawerWidth: Math.max(0, Math.min(drawerWidth, windowWidth - DRAWER_MARGIN)),
  };
}

// A folder has no file area to measure yet. Use the resolved panel width;
// non-HTML drawers always use WORKBENCH.size or less, regardless of the saved dock width.
export function fileTreePlacement(
  panel: Pick<ReturnType<typeof workbenchLayout>, "width" | "drawer" | "drawerWidth" | "maximized">,
  measuredWidth?: number,
) {
  const width = measuredWidth ?? (panel.drawer ? panel.drawerWidth : panel.width);
  if (width <= 0) return null;
  return panel.maximized || width >= 520 ? "split" : "drawer";
}

export type TreePlacement = "folder" | "drawer" | "split";

export function afterTreeSelection(
  s: Workbench,
  origin: TreePlacement,
  destination: ReturnType<typeof workbenchLayout>,
): Workbench {
  const placement = origin === "folder" ? fileTreePlacement(destination) : origin;
  return placement === "drawer" ? { ...s, treeOpen: false } : s;
}

/** Keep the overflow trigger outside the measured budget so its appearance never feeds back into the count. */
export function railOverflow(widths: readonly number[], available: number, trigger: number): number {
  if (available <= 0 || widths.some((w) => w <= 0)) return 0;
  let end = 0;
  let fit = 0;
  for (const w of widths) {
    end += (end ? 3 : 0) + w;
    if (end + trigger + 3 <= available) fit++;
  }
  return end <= available + 1 ? 0 : widths.length - fit;
}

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
