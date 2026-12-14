// Pure layout math for the full-window image preview (no NSH imports, covered by node:test).

/** Horizontal chrome around the picture: left + right navigation columns (`w-[60px]` each). */
export const PREVIEW_INSET_X = 120;
/** Vertical chrome around the picture: top bar (`min-h-[52px]`) + middle row top padding (`pt-3` = 12) + bottom bar (`min-h-[60px]`). */
export const PREVIEW_INSET_Y = 124;

export interface Size {
  width: number;
  height: number;
}

export interface PreviewDrawn extends Size {
  fit: "cover" | "contain";
}

/** Synchronously estimates the picture container's box from the window size for the preview's first frame. */
export function estimatedPreviewRoom(window: Size): Size | null {
  if (!Number.isFinite(window.width) || !Number.isFinite(window.height)) return null;
  const width = Math.max(0, window.width - PREVIEW_INSET_X);
  const height = Math.max(0, window.height - PREVIEW_INSET_Y);
  return width > 0 && height > 0 ? { width, height } : null;
}

const ROOM_MATCH_TOLERANCE = 2;

/** Whether `actual` (from `onLayout`) matches the preview room expected for `window`, filtering out NSH 0.9's
 * initial default-viewport (390×844) layout pass before macOS attaches a Dialog to its `<Window>`. */
export function matchesPreviewRoom(actual: Size, window: Size): boolean {
  const expected = estimatedPreviewRoom(window);
  if (!expected) return false;
  return (
    Math.abs(actual.width - expected.width) <= ROOM_MATCH_TOLERANCE &&
    Math.abs(actual.height - expected.height) <= ROOM_MATCH_TOLERANCE
  );
}

/** Computes the aspect-ratio-preserving display size (never upscaling above 1x) inside `room`. */
export function previewDrawnSize(room: Size | null, natural: Size | null): PreviewDrawn | null {
  if (!room || !natural) return null;
  if (
    !Number.isFinite(room.width) ||
    !Number.isFinite(room.height) ||
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    room.width <= 0 ||
    room.height <= 0 ||
    natural.width <= 0 ||
    natural.height <= 0
  ) {
    return null;
  }
  const scale = Math.min(1, room.width / natural.width, room.height / natural.height);
  const rawWidth = natural.width * scale;
  const rawHeight = natural.height * scale;
  // Exact floating-point dimensions match the image's own aspect ratio, so `cover` draws uncropped at rest while
  // smoothly revealing cropped edges during a shared-element open from a square or capped thumbnail. Fall back to
  // `contain` only when a sub-1pt degenerate dimension is clamped up to 1.
  const clamped = rawWidth < 1 || rawHeight < 1;
  return {
    width: Math.max(1, rawWidth),
    height: Math.max(1, rawHeight),
    fit: clamped ? "contain" : "cover",
  };
}
