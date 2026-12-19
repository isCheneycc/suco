// Freezes a hidden keep-alive slot at its last laid-out dimensions so dragging a resizable divider or resizing the
// window never reflows and re-typesets inactive `<List>` / `<TextView>` trees on every frame, while avoiding
// `display: none`'s layout teardown cost when switching back at an unchanged size.

export interface SlotDimensions {
  readonly width: number;
  readonly height: number;
}

export interface RetainedSlotStyle {
  readonly left: 0;
  readonly top: 0;
  readonly right: 0 | "auto";
  readonly bottom: 0 | "auto";
  readonly width: number | "auto";
  readonly height: number | "auto";
  readonly visibility: "visible" | "hidden";
  readonly pointerEvents: "auto" | "none";
}

export interface RetainedSlotController {
  style(active: boolean): RetainedSlotStyle;
}

export interface RetainedSlotHost {
  /** Records the slot container's current positive finite size (ignores `0×0` reports from hidden ancestors). */
  recordSize(size: SlotDimensions): void;
  /** Last recorded positive finite container size, or `null` before first layout. */
  size(): SlotDimensions | null;
  /** Creates an independent per-slot controller bound to this container's size. */
  slot(): RetainedSlotController;
}

const ACTIVE_STYLE: RetainedSlotStyle = {
  left: 0,
  top: 0,
  right: 0,
  bottom: 0,
  width: "auto",
  height: "auto",
  visibility: "visible",
  pointerEvents: "auto",
};

const HIDDEN_FALLBACK_STYLE: RetainedSlotStyle = {
  left: 0,
  top: 0,
  right: 0,
  bottom: 0,
  width: "auto",
  height: "auto",
  visibility: "hidden",
  pointerEvents: "none",
};

function isPositiveFinite(size: SlotDimensions): boolean {
  return Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0;
}

export function createRetainedSlotHost(): RetainedSlotHost {
  let current: SlotDimensions | null = null;

  return {
    recordSize(size) {
      if (!isPositiveFinite(size)) return;
      if (current !== null && current.width === size.width && current.height === size.height) return;
      current = { width: size.width, height: size.height };
    },
    size() {
      return current;
    },
    slot() {
      let wasActive = false;
      let frozen: SlotDimensions | null = null;
      return {
        style(active) {
          if (active) {
            wasActive = true;
            frozen = null;
            return ACTIVE_STYLE;
          }
          if (wasActive) {
            wasActive = false;
            if (current !== null) frozen = current;
          }
          if (frozen === null) return HIDDEN_FALLBACK_STYLE;
          return {
            left: 0,
            top: 0,
            right: "auto",
            bottom: "auto",
            width: frozen.width,
            height: frozen.height,
            visibility: "hidden",
            pointerEvents: "none",
          };
        },
      };
    },
  };
}
