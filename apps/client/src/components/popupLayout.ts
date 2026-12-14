// Geometry is kept for as long as NSH can still draw the popup, including its exit.
export type PopupSide = "top" | "bottom" | "left" | "right";
export type PopupPlacement = Exclude<PopupSide, "left">;
export const POPUP_MARGIN = 8;
export const POPUP_OFFSET = 6;
const MIN_HEIGHT = 48;

export interface PopupPosition {
  placement: PopupSide;
  bounds: { origin: { y: number }; size: { height: number } };
  available: { height: number };
}

export interface PopupLayout {
  phase: "closed" | "measuring" | "open" | "closing";
  epoch: number;
  /** Native exit still owns the geometry while a newer opening is measured. */
  exitingEpoch?: number;
  lockedPlacement?: PopupPlacement;
  originSide?: PopupSide;
  maxHeight?: number;
}

export const CLOSED_POPUP: PopupLayout = { phase: "closed", epoch: 0 };

export function popupRoom(
  anchor: { pagePosition: { y: number }; bounds: { size: { height: number } } },
  windowHeight: number,
  insets: { top: number; bottom: number },
) {
  const gap = POPUP_MARGIN + POPUP_OFFSET;
  return {
    top: anchor.pagePosition.y - insets.top - gap,
    bottom: windowHeight - insets.bottom - anchor.pagePosition.y - anchor.bounds.size.height - gap,
  };
}

function opened(epoch: number, lockedPlacement: PopupPlacement): PopupLayout {
  return { phase: "open", epoch, lockedPlacement, originSide: lockedPlacement };
}

export function openPopup(layout: PopupLayout, preferred: PopupPlacement, measure: boolean): PopupLayout {
  if (layout.phase === "measuring" || layout.phase === "open") return layout;
  const epoch = layout.epoch + 1;
  // On a rapid reopen the previous exit may still be visible until measurement finishes.
  return measure && preferred !== "right" ? { ...layout, phase: "measuring", epoch } : opened(epoch, preferred);
}

export function measuredPopup(
  layout: PopupLayout,
  epoch: number,
  preferred: PopupPlacement,
  preferredHeight: number,
  room: { top: number; bottom: number } | null,
): PopupLayout {
  if (layout.phase !== "measuring" || epoch !== layout.epoch) return layout;
  if (!room || preferred === "right") return opened(epoch, preferred);
  const opposite = preferred === "top" ? "bottom" : "top";
  return opened(epoch, room[preferred] < preferredHeight && room[opposite] > room[preferred] ? opposite : preferred);
}

export function closePopup(layout: PopupLayout): PopupLayout {
  if (layout.phase === "measuring") {
    const epoch = layout.epoch + 1;
    return layout.exitingEpoch === undefined ? { phase: "closed", epoch } : { ...layout, phase: "closing", epoch };
  }
  if (layout.phase === "open") return { ...layout, phase: "closing", exitingEpoch: layout.epoch };
  return layout;
}

export function popupExited(layout: PopupLayout, epoch: number): PopupLayout {
  if (layout.exitingEpoch !== epoch) return layout;
  return { phase: layout.phase === "measuring" ? "measuring" : "closed", epoch: layout.epoch };
}

export function positionPopup(layout: PopupLayout, event: PopupPosition, windowHeight: number): PopupLayout {
  if (layout.phase !== "open") return layout;
  const { placement, bounds, available } = event;
  let room = windowHeight - POPUP_MARGIN * 2;
  const limit = available.height > 0 ? Math.floor(available.height) : room;
  if (placement === "bottom") {
    room = Math.floor(windowHeight - Math.max(POPUP_MARGIN, bounds.origin.y) - POPUP_MARGIN);
  } else if (placement === "top") {
    room = Math.floor(Math.min(windowHeight - POPUP_MARGIN, bounds.origin.y + bounds.size.height) - POPUP_MARGIN);
  }
  const maxHeight = Math.max(MIN_HEIGHT, Math.min(limit, room));
  if (layout.originSide === placement && layout.maxHeight === maxHeight) return layout;
  return { ...layout, originSide: placement, maxHeight };
}

// The model list, tabs and capability controls. In a shorter viewport the fixed sections
// alone can consume ~320pt, so scroll the entire panel to keep every model reachable.
export const MODEL_PICKER_PREFERRED_HEIGHT = 448;
export function scrollWholePicker(heightLimit: number | undefined): boolean {
  return heightLimit !== undefined && heightLimit < 384;
}
