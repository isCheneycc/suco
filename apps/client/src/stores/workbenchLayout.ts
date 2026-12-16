import type { Workbench } from "./workbench.ts";

export const MAIN_MIN = 400;
export const WORKBENCH = { size: 480, min: 360, max: 640 } as const;
export const OVERVIEW = { size: 360, min: 260, max: 560 } as const;
export const DRAWER_BELOW = 1100;

export function workbenchLayout(
  s: Pick<Workbench, "tabs" | "open" | "maximized" | "width" | "treeOpen" | "activeTabId"> | null,
  windowWidth: number,
  sidebarWidth: number,
  overviewOpen: boolean,
  overviewWidth = Number(OVERVIEW.size),
  preferredWidth = Number(WORKBENCH.size),
) {
  const hasTabs = !!s?.tabs.length;
  const expanded = hasTabs && s.open;
  const maximized = expanded && s.maximized;
  const compact = windowWidth < DRAWER_BELOW;
  const dockedOverview = !hasTabs && !compact && overviewOpen;
  const drawer = expanded && compact && !maximized;
  const bounds = hasTabs ? WORKBENCH : OVERVIEW;
  const available = windowWidth - sidebarWidth - MAIN_MIN;
  const tree = expanded && s.treeOpen && s.tabs.some((t) => t.id === s.activeTabId && t.kind === "file");
  const preferred = hasTabs
    ? (s.width ?? (tree && !compact ? Math.max(620, preferredWidth) : preferredWidth))
    : overviewWidth;
  return {
    hasTabs,
    expanded,
    maximized,
    drawer,
    coversMain: maximized || drawer,
    dockedOverview,
    restore: hasTabs && !expanded,
    docked: dockedOverview || (expanded && !drawer),
    overviewFloats: compact || hasTabs,
    allowPopover: (compact || hasTabs) && !drawer && !maximized,
    width: Math.max(bounds.min, Math.min(bounds.max, preferred, available)),
    bounds,
  };
}

// A folder has no file area to measure yet. Use the destination panel after it borrows width;
// the outer Drawer always uses WORKBENCH.size or less, regardless of the saved dock width.
export function fileTreePlacement(
  panel: Pick<ReturnType<typeof workbenchLayout>, "width" | "drawer" | "maximized">,
  measuredWidth?: number,
) {
  const width = measuredWidth ?? (panel.drawer ? WORKBENCH.size : panel.width);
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
