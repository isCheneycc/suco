import type { Workbench } from "./workbench.ts";

export const MAIN_MIN = 360;
export const WORKBENCH = { size: 480, min: 360 } as const;
export const FLOATING_OVERVIEW_WIDTH = 360;
export const DRAWER_BELOW = 1100;

export function workbenchLayout(
  s: Pick<Workbench, "tabs" | "mode" | "maximized"> | null,
  windowWidth: number,
  sidebarWidth: number,
  overviewOpen: boolean,
  preferredWidth = Number(WORKBENCH.size),
) {
  const hasTabs = !!s?.tabs.length;
  const mode = s?.mode ?? "inherit";
  const expanded = s?.mode === "workbench";
  const maximized = expanded && s.maximized;
  const compact = windowWidth < DRAWER_BELOW;
  const overviewFloats = compact || expanded;
  const dockedOverview = !overviewFloats && (mode === "inherit" ? overviewOpen : mode === "overview");
  const drawer = expanded && compact && !maximized;
  const bounds = WORKBENCH;
  const available = windowWidth - sidebarWidth - MAIN_MIN;
  // The dock owns its width. Tabs (including the file tree) adapt to that space.
  return {
    hasTabs,
    expanded,
    maximized,
    drawer,
    coversMain: maximized || drawer,
    dockedOverview,
    restore: hasTabs && !expanded,
    docked: dockedOverview || (expanded && !drawer),
    overviewFloats,
    allowPopover: overviewFloats && !drawer && !maximized,
    width: Math.max(bounds.min, Math.min(preferredWidth, available)),
    bounds,
  };
}

// A folder has no file area to measure yet. Use the shared dock width;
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
