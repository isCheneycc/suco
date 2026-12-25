// Pure layout math for inline images, thumbnails, and the full-window image preview (no NSH imports, covered by node:test).

/** Horizontal chrome around the picture: left + right navigation columns (`w-[60px]` each). */
export const PREVIEW_INSET_X = 120;
/** Vertical chrome around the picture: top bar (`min-h-[52px]`) + middle row top padding (`pt-3` = 12) + bottom bar (`min-h-[60px]`). */
export const PREVIEW_INSET_Y = 124;

/** Maximum bounding box and placeholder dimensions for inline Markdown images in replies. */
export const INLINE_IMAGE_MAX_WIDTH = 460;
export const INLINE_IMAGE_MAX_HEIGHT = 280;
export const INLINE_IMAGE_MIN_SIDE = 48;
export const INLINE_IMAGE_PLACEHOLDER: Size = { width: 220, height: 140 };

export interface Size {
  width: number;
  height: number;
}

export interface PreviewDrawn extends Size {
  fit: "cover" | "contain";
}

export function isValidSize(size: Size | null | undefined): size is Size {
  return (
    size != null && Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0
  );
}

/**
 * Computes the uncropped container box for a conversation thumbnail inside `(maxWidth, height)`.
 * - `square: true` keeps a fixed `height × height` tile with `cover`.
 * - Otherwise scales proportionally to fit `(maxWidth, height)` (default `maxWidth = round(height * 10 / 3)`, i.e.
 *   280 at height 84 and 200 at height 60): wide images shrink in height down to `minHeight` instead of cropping
 *   horizontal edges; only extreme aspect ratios that hit `minWidth`/`minHeight` fall back to `contain`.
 */
export function thumbImageSize(
  natural: Size | null,
  height: number,
  options: { square?: boolean; maxWidth?: number; minWidth?: number; minHeight?: number } = {},
): PreviewDrawn {
  const maxHeight = Number.isFinite(height) && height > 0 ? height : 84;
  if (options.square || !isValidSize(natural)) {
    return { width: maxHeight, height: maxHeight, fit: "cover" };
  }
  const maxWidth =
    options.maxWidth !== undefined && Number.isFinite(options.maxWidth) && options.maxWidth > 0
      ? options.maxWidth
      : Math.round((maxHeight * 10) / 3);
  const minWidth = Math.min(options.minWidth ?? 24, maxWidth);
  const minHeight = Math.min(options.minHeight ?? 36, maxHeight);
  const scaledWidth = (maxHeight * natural.width) / natural.height;
  if (scaledWidth <= maxWidth) {
    const clamped = scaledWidth < minWidth;
    return {
      width: Math.max(minWidth, Math.round(scaledWidth)),
      height: maxHeight,
      fit: clamped ? "contain" : "cover",
    };
  }
  const scaledHeight = (maxWidth * natural.height) / natural.width;
  const clamped = scaledHeight < minHeight;
  return {
    width: maxWidth,
    height: Math.max(minHeight, Math.round(scaledHeight)),
    fit: clamped ? "contain" : "cover",
  };
}

/**
 * Computes the natural-aspect-ratio container box for an inline reply image:
 * - Before pixels load (`natural === null`), returns a compact placeholder (`220 × 140`, clamped to bounds).
 * - Never upscales above 1x natural pixels; scales down proportionally into `(maxWidth, maxHeight)`.
 * - Enforces a minimum side (`minSide`, default 48pt) for tiny or extreme-aspect images, switching to `contain`
 *   whenever clamping breaks the exact aspect ratio.
 */
export function inlineImageSize(
  natural: Size | null,
  options: { maxWidth?: number; maxHeight?: number; minSide?: number } = {},
): PreviewDrawn {
  const maxWidth =
    options.maxWidth !== undefined && Number.isFinite(options.maxWidth) && options.maxWidth > 0
      ? options.maxWidth
      : INLINE_IMAGE_MAX_WIDTH;
  const maxHeight =
    options.maxHeight !== undefined && Number.isFinite(options.maxHeight) && options.maxHeight > 0
      ? options.maxHeight
      : INLINE_IMAGE_MAX_HEIGHT;
  if (!isValidSize(natural)) {
    return {
      width: Math.min(INLINE_IMAGE_PLACEHOLDER.width, maxWidth),
      height: Math.min(INLINE_IMAGE_PLACEHOLDER.height, maxHeight),
      fit: "contain",
    };
  }
  const minSide = options.minSide ?? INLINE_IMAGE_MIN_SIDE;
  const minW = Math.min(minSide, maxWidth);
  const minH = Math.min(minSide, maxHeight);
  const scale = Math.min(1, maxWidth / natural.width, maxHeight / natural.height);
  const rawWidth = natural.width * scale;
  const rawHeight = natural.height * scale;
  const clamped = rawWidth < minW || rawHeight < minH;
  return {
    width: Math.min(maxWidth, Math.max(minW, Math.round(rawWidth))),
    height: Math.min(maxHeight, Math.max(minH, Math.round(rawHeight))),
    fit: clamped ? "contain" : "cover",
  };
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

/** Scale relative to the fitted image, and displacement of its center in viewport points. */
export interface PreviewZoom {
  scale: number;
  x: number;
  y: number;
}

export const FIT_ZOOM: PreviewZoom = { scale: 1, x: 0, y: 0 };

/** Keep each axis centered until it overflows, then stop panning at the image's edge. */
export function constrainPreviewZoom(zoom: PreviewZoom, image: Size, room: Size): PreviewZoom {
  const limit = (offset: number, length: number, available: number) => {
    const edge = Math.max(0, (length * zoom.scale - available) / 2);
    return edge === 0 ? 0 : Math.min(edge, Math.max(-edge, offset));
  };
  return { scale: zoom.scale, x: limit(zoom.x, image.width, room.width), y: limit(zoom.y, image.height, room.height) };
}

/** Keep the pixel under the pointer stationary, subject to the same bounds as a drag. */
export function zoomPreviewAt(
  current: PreviewZoom,
  scale: number,
  pointer: { x: number; y: number },
  image: Size,
  room: Size,
): PreviewZoom {
  const next = Math.max(0.25, Math.min(8, scale));
  const change = 1 - next / current.scale;
  return constrainPreviewZoom(
    {
      scale: next,
      x: current.x + (pointer.x - room.width / 2 - current.x) * change,
      y: current.y + (pointer.y - room.height / 2 - current.y) * change,
    },
    image,
    room,
  );
}

/** One wheel notch or 40 precise points changes magnification by 15%. */
export function previewWheelFactor(delta: number, mode: "lines" | "points"): number {
  return 1.15 ** (-delta / (mode === "lines" ? 1 : 40));
}
