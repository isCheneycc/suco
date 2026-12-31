// Pure logical-position, visible-ordinal fallback, and thumb-geometry helpers for the long-session history scrollbar.
// Uses real 1-based thread entry ordinals (never turn ordinals) so the scrollbar's denominator stays stable
// across sliding-window page loads and trims while still respecting true endpoints, short pages, collapsed
// multi-tool folds, single super-tall rows, and full-screen live/ephemeral tail rows.
import { type ConversationRow, type ConversationState, highestOrdinal } from "./conversation.ts";
import { type EntryOrdinalRange, rowEntryOrdinalRange, stateHasNewer } from "./historyAnchor.ts";

export interface HistoryScrollMetricsInput {
  /** First visible real entry ordinal (1-based, not turn ordinal). */
  readonly firstOrdinal: number;
  /** Last visible real entry ordinal (1-based, not turn ordinal). */
  readonly lastOrdinal: number;
  /** Highest known valid entry ordinal across the entire session (1-based). */
  readonly totalOrdinal: number;
  /** Current native scroll offset from the top of the loaded window (pt). */
  readonly top: number;
  /** Visible viewport height (pt). */
  readonly viewport: number;
  /** Real content height of the currently loaded window (pt), excluding artificial trailing spacers. */
  readonly content: number;
  /** Whether unloaded older history exists above the loaded window. */
  readonly hasMore: boolean;
  /** Whether unloaded newer history exists below the loaded window. */
  readonly hasNewer: boolean;
}

export interface HistoryScrollMetrics {
  /** Normalized scroll position across the full logical session, in `[0, 1]`. */
  readonly progress: number;
  /** Logical thumb size ratio relative to the track, in `(0, 1]`. Component enforces minimum pixel height. */
  readonly fraction: number;
}

export interface HistoryThumbLayout {
  /** Resolved thumb height in points (clamped to `[minThumbHeight, trackHeight]`). */
  readonly height: number;
  /** Resolved thumb offset from the top of the track in points, in `[0, travel]`. */
  readonly top: number;
  /** Available vertical travel distance (`trackHeight - height`, in points, `>= 0`). */
  readonly travel: number;
}

/** Minimum visible/grabbable thumb height (pt), matching macOS overlay scrollbars. */
export const HISTORY_SCROLLBAR_MIN_THUMB_HEIGHT = 32;

/** Width of the right-edge pointer hit strip (pt) inside the scrollbar wrapper container. */
export const HISTORY_SCROLLBAR_HIT_WIDTH = 14;

/** Top and bottom inset (pt) of the scrollbar track inside its wrapper container (`inset-y-1`). */
export const HISTORY_SCROLLBAR_TRACK_INSET_Y = 4;

/** Pixel tolerance (pt) for detecting true top/bottom edges and zero-overflow fits. */
const EDGE_EPSILON = 1;

/**
 * Upper cap on `fraction` whenever unloaded pages exist (`hasMore || hasNewer`), preventing a short page
 * dominated by a single collapsed multi-tool fold from filling the entire track and locking dragging.
 */
const MAX_PAGED_FRACTION = 0.5;

function clamp(value: number, min: number, max: number): number {
  if (value <= min) return min;
  if (value >= max) return max;
  return value;
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function validOrdinal(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 1 ? value : null;
}

function isTailEphemeralRow(row: ConversationRow): boolean {
  switch (row.kind) {
    case "live":
    case "thinking":
    case "waiting":
    case "queued":
    case "queueHeld":
      return true;
    default:
      return false;
  }
}

function rowScrollbarOrdinalRange(row: ConversationRow, state: ConversationState): EntryOrdinalRange | null {
  const direct = rowEntryOrdinalRange(row);
  if (direct !== null) {
    const min = validOrdinal(direct.min);
    const max = validOrdinal(direct.max);
    if (min !== null && max !== null && max >= min) return { min, max };
  }
  if (row.kind === "live") {
    const recorded =
      validOrdinal(state.items.get(row.key)?.ordinal) ?? validOrdinal(state.items.get(row.live.itemId)?.ordinal);
    if (recorded !== null) return { min: recorded, max: recorded };
  } else if (row.kind === "episode") {
    let min: number | null = null;
    let max: number | null = null;
    for (const step of row.steps) {
      if (step.kind !== "live_reasoning") continue;
      const recorded =
        validOrdinal(state.items.get(step.key)?.ordinal) ?? validOrdinal(state.items.get(step.live.itemId)?.ordinal);
      if (recorded === null) continue;
      if (min === null || recorded < min) min = recorded;
      if (max === null || recorded > max) max = recorded;
    }
    if (min !== null && max !== null) return { min, max };
  }
  return null;
}

/**
 * Resolves the inclusive `[firstOrdinal, lastOrdinal]` entry-ordinal span for scrollbar metrics across the
 * currently visible rows `[firstIndex..lastIndex]`:
 * 1. Real entry ordinals on visible rows (including `live` / `live_reasoning` rows already recorded in `state.items`).
 * 2. When all visible rows are unnumbered (e.g. a full-screen streaming `live` / `thinking` row or structural
 *    separator), approximates from the nearest numbered neighbors in `rows` or the current window's own known
 *    ordinal boundaries (`state.oldestOrdinal` / `highestOrdinal(state)`), never fabricating a historical page's
 *    position from the global tail.
 */
export function historyScrollbarRange(
  rows: readonly ConversationRow[],
  firstIndex: number,
  lastIndex: number,
  state: ConversationState,
): { readonly firstOrdinal: number; readonly lastOrdinal: number } | null {
  if (rows.length === 0 || !Number.isInteger(firstIndex) || !Number.isInteger(lastIndex)) return null;
  const start = Math.max(0, Math.min(firstIndex, lastIndex));
  const end = Math.min(rows.length - 1, Math.max(firstIndex, lastIndex));
  if (start > end) return null;

  let firstOrdinal: number | null = null;
  let lastOrdinal: number | null = null;
  for (let i = start; i <= end; i++) {
    const range = rowScrollbarOrdinalRange(rows[i]!, state);
    if (range === null) continue;
    if (firstOrdinal === null || range.min < firstOrdinal) firstOrdinal = range.min;
    if (lastOrdinal === null || range.max > lastOrdinal) lastOrdinal = range.max;
  }
  if (firstOrdinal !== null && lastOrdinal !== null) {
    return { firstOrdinal, lastOrdinal };
  }

  let prevRange: EntryOrdinalRange | null = null;
  for (let i = start - 1; i >= 0; i--) {
    const range = rowScrollbarOrdinalRange(rows[i]!, state);
    if (range !== null) {
      prevRange = range;
      break;
    }
  }

  let nextRange: EntryOrdinalRange | null = null;
  for (let i = end + 1; i < rows.length; i++) {
    const range = rowScrollbarOrdinalRange(rows[i]!, state);
    if (range !== null) {
      nextRange = range;
      break;
    }
  }

  if (prevRange !== null && nextRange !== null) {
    return {
      firstOrdinal: Math.min(prevRange.max, nextRange.min),
      lastOrdinal: Math.max(prevRange.max, nextRange.min),
    };
  }

  const windowLow = validOrdinal(state.oldestOrdinal);
  const windowHigh = validOrdinal(highestOrdinal(state));

  if (prevRange !== null) {
    const edge = windowHigh !== null ? Math.max(prevRange.max, windowHigh) : prevRange.max;
    return { firstOrdinal: edge, lastOrdinal: edge };
  }
  if (nextRange !== null) {
    const edge = windowLow !== null ? Math.min(nextRange.min, windowLow) : nextRange.min;
    return { firstOrdinal: edge, lastOrdinal: edge };
  }

  if (windowLow === null && windowHigh === null) return null;
  if (windowLow === null) return { firstOrdinal: windowHigh!, lastOrdinal: windowHigh! };
  if (windowHigh === null) return { firstOrdinal: windowLow, lastOrdinal: windowLow };

  let allTailEphemeral = true;
  for (let i = start; i <= end; i++) {
    if (!isTailEphemeralRow(rows[i]!)) {
      allTailEphemeral = false;
      break;
    }
  }
  if (allTailEphemeral && !stateHasNewer(state)) {
    return { firstOrdinal: windowHigh, lastOrdinal: windowHigh };
  }
  return {
    firstOrdinal: Math.min(windowLow, windowHigh),
    lastOrdinal: Math.max(windowLow, windowHigh),
  };
}

/**
 * Computes full-session logical scrollbar metrics `{ progress, fraction }` from the visible real entry ordinal
 * range and current native window scroll geometry. Returns `null` when the geometry or ordinal inputs are invalid.
 */
export function historyScrollMetrics(input: HistoryScrollMetricsInput): HistoryScrollMetrics | null {
  const { firstOrdinal, lastOrdinal, totalOrdinal, top, viewport, content, hasMore, hasNewer } = input;
  if (
    !Number.isFinite(firstOrdinal) ||
    !Number.isFinite(lastOrdinal) ||
    !Number.isFinite(totalOrdinal) ||
    !Number.isFinite(top) ||
    !Number.isFinite(viewport) ||
    !Number.isFinite(content)
  ) {
    return null;
  }
  if (viewport <= 0 || content <= 0 || totalOrdinal < 1 || firstOrdinal < 1 || lastOrdinal < firstOrdinal) {
    return null;
  }

  const hasUnloaded = hasMore || hasNewer;
  const maxOffset = Math.max(0, content - viewport);
  const clampedTop = clamp(top, 0, maxOffset);
  const atWindowTop = clampedTop <= EDGE_EPSILON;
  const atWindowBottom = maxOffset - clampedTop <= EDGE_EPSILON;

  // Everything in the session fits in one viewport with no unloaded pages on either side.
  if (!hasUnloaded && maxOffset <= EDGE_EPSILON) {
    return { progress: 0, fraction: 1 };
  }

  // Keep logical bounds strictly consistent with `hasMore`/`hasNewer` even if `totalOrdinal` lags a live arrival,
  // preventing a virtual window's fake top or fake bottom from snapping to 0 or 1.
  const effectiveTotal = Math.max(totalOrdinal, hasNewer ? lastOrdinal + 1 : lastOrdinal);
  const visibleSpan = lastOrdinal - firstOrdinal + 1;
  const before = hasMore ? Math.max(1, firstOrdinal - 1) : firstOrdinal - 1;
  const after = Math.max(hasNewer ? 1 : 0, effectiveTotal - lastOrdinal);
  const logicalTotal = before + visibleSpan + after;

  // `viewport / content` is an exact physical upper bound because the loaded window is a subset of the session;
  // taking `min(ordinalFraction, windowFraction)` prevents a collapsed fold spanning hundreds of tool ordinals
  // from inflating the thumb across the track, while `ordinalFraction` keeps long-session sizing stable on paging.
  const ordinalFraction = visibleSpan / logicalTotal;
  const windowFraction = Math.min(1, viewport / content);
  const fraction = clamp(
    hasUnloaded
      ? Math.min(ordinalFraction, windowFraction, MAX_PAGED_FRACTION)
      : Math.min(ordinalFraction, windowFraction),
    Number.MIN_VALUE,
    1,
  );

  // Exact true boundaries (only when the corresponding unloaded flag is false).
  if (!hasMore && atWindowTop) {
    return { progress: 0, fraction };
  }
  if (!hasNewer && atWindowBottom) {
    return { progress: 1, fraction };
  }

  let progress: number;
  const outside = before + after;
  if (outside <= 0) {
    // All session ordinals are within the visible span (e.g. single super-tall row or single expanded episode).
    progress = maxOffset > 0 ? clampedTop / maxOffset : 0;
  } else if (!hasMore && before === 0) {
    // Scrolling down inside a tall leading row/span while still at `firstOrdinal === 1`:
    // `clampedTop` is invariant to appends/tail-trims, and capping at `1 / (1 + after)` preserves monotonicity.
    const topStep = 1 / (1 + after);
    progress = (clampedTop / (clampedTop + viewport)) * topStep;
  } else if (!hasNewer && after === 0) {
    // Scrolling up inside a tall trailing row/span while still at `lastOrdinal === effectiveTotal`:
    // `remainingBottom = maxOffset - clampedTop` is invariant to prepends/head-trims, and `1 / (before + 1)` preserves monotonicity.
    const remainingBottom = Math.max(0, maxOffset - clampedTop);
    const bottomStep = 1 / (before + 1);
    progress = 1 - (remainingBottom / (remainingBottom + viewport)) * bottomStep;
  } else {
    // Interior of the session: strictly depends on real visible ordinals and totalOrdinal,
    // so off-screen page prepends/appends/trims produce zero thumb jump.
    progress = before / outside;
  }

  return {
    progress: clamp01(progress),
    fraction,
  };
}

/**
 * Converts normalized scrollbar `progress` (`0..1`) into a 1-based target entry ordinal for centered navigation.
 * Endpoints are exact: `<= 0` maps to `1`, `>= 1` maps to `Math.floor(totalOrdinal)`.
 */
export function historyScrollTarget(progress: number, totalOrdinal: number): number {
  if (!Number.isFinite(totalOrdinal) || totalOrdinal <= 1) return 1;
  const maxOrdinal = Math.floor(totalOrdinal);
  if (maxOrdinal <= 1) return 1;
  if (!Number.isFinite(progress) || progress <= 0) return 1;
  if (progress >= 1) return maxOrdinal;
  return 1 + Math.round(progress * (maxOrdinal - 1));
}

/**
 * Resolves pixel thumb height, vertical offset, and draggable travel distance inside a track of `trackHeight` pt.
 * Returns `null` if the track or metrics are invalid.
 */
export function historyThumbLayout(
  metrics: HistoryScrollMetrics,
  trackHeight: number,
  minThumbHeight = HISTORY_SCROLLBAR_MIN_THUMB_HEIGHT,
): HistoryThumbLayout | null {
  if (
    !Number.isFinite(trackHeight) ||
    trackHeight <= 0 ||
    !Number.isFinite(metrics.progress) ||
    !Number.isFinite(metrics.fraction) ||
    metrics.fraction <= 0
  ) {
    return null;
  }
  const floor = Number.isFinite(minThumbHeight) && minThumbHeight > 0 ? Math.min(minThumbHeight, trackHeight) : 0;
  const fraction = clamp01(metrics.fraction);
  const height = Math.min(trackHeight, Math.max(floor, trackHeight * fraction));
  const travel = Math.max(0, trackHeight - height);
  const top = clamp01(metrics.progress) * travel;
  return { height, top, travel };
}

/**
 * Tests whether a container-local point `(localX, localY)` falls inside the right-edge scrollbar hit strip.
 * Returns the Y coordinate relative to the inset track (`0..trackHeight`), or `null` when outside.
 */
export function historyScrollbarTrackY(
  localX: number,
  localY: number,
  containerWidth: number,
  containerHeight: number,
  hitWidth = HISTORY_SCROLLBAR_HIT_WIDTH,
  insetY = HISTORY_SCROLLBAR_TRACK_INSET_Y,
): number | null {
  if (
    !Number.isFinite(localX) ||
    !Number.isFinite(localY) ||
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    !Number.isFinite(hitWidth) ||
    !Number.isFinite(insetY) ||
    containerWidth <= 0 ||
    hitWidth <= 0 ||
    insetY < 0 ||
    containerHeight <= insetY * 2
  ) {
    return null;
  }
  const stripLeft = Math.max(0, containerWidth - hitWidth);
  if (localX < stripLeft || localX > containerWidth) return null;
  const trackHeight = containerHeight - insetY * 2;
  const trackY = localY - insetY;
  if (trackY < 0 || trackY > trackHeight) return null;
  return trackY;
}

/**
 * Computes dragged progress from a frozen drag origin (`startProgress`), vertical pointer delta (`deltaY` pt),
 * and frozen thumb travel distance (`travel` pt).
 */
export function historyThumbDragProgress(startProgress: number, deltaY: number, travel: number): number {
  const base = Number.isFinite(startProgress) ? clamp01(startProgress) : 0;
  if (!Number.isFinite(deltaY) || !Number.isFinite(travel) || travel <= 0) return base;
  return clamp01(base + deltaY / travel);
}

/**
 * Computes target progress when pressing directly on the track outside the thumb, centering the thumb on `locationY`.
 */
export function historyTrackClickProgress(locationY: number, thumbHeight: number, trackHeight: number): number {
  if (
    !Number.isFinite(locationY) ||
    !Number.isFinite(thumbHeight) ||
    !Number.isFinite(trackHeight) ||
    trackHeight <= 0
  ) {
    return 0;
  }
  const clampedThumb = clamp(thumbHeight, 0, trackHeight);
  const travel = trackHeight - clampedThumb;
  if (travel <= 0) return 0;
  return clamp01((locationY - clampedThumb / 2) / travel);
}

/**
 * Computes the next progress value for an assistive-technology page step (`"older"` toward 0, `"newer"` toward 1).
 */
export function historyScrollbarStep(metrics: HistoryScrollMetrics, direction: "older" | "newer"): number {
  const base = Number.isFinite(metrics.progress) ? clamp01(metrics.progress) : 0;
  const rawFraction = Number.isFinite(metrics.fraction) && metrics.fraction > 0 ? metrics.fraction : 0.1;
  const step = clamp(rawFraction, 0.05, 0.25);
  return clamp01(direction === "older" ? base - step : base + step);
}
