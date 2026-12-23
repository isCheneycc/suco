// Pure TS L3 vector canvas geometry clamping, dynamic spec detection, numeric resolution, and arrow helpers.
// Zero NSH imports so `node:test` covers every invariant directly.
import {
  resolveUiNumericValue,
  UI_CANVAS_MAX_COORD,
  UI_CANVAS_MAX_HEIGHT,
  UI_CANVAS_MAX_WIDTH,
  UI_CANVAS_MIN_HEIGHT,
  UI_CANVAS_MIN_WIDTH,
  type UiCanvasNode,
  type UiCanvasPrimitive,
  type UiColorSpec,
  type UiDocumentRenderSnapshot,
  type UiFlowPoint,
  type UiNumericSpec,
} from "@suco/shared";

export { UI_CANVAS_MAX_COORD, UI_CANVAS_MAX_HEIGHT, UI_CANVAS_MAX_WIDTH, UI_CANVAS_MIN_HEIGHT, UI_CANVAS_MIN_WIDTH };

export const UI_CANVAS_DEFAULT_STROKE_WIDTH = 1.5;
export const UI_CANVAS_MIN_STROKE_WIDTH = 0.5;
export const UI_CANVAS_MAX_STROKE_WIDTH = 16;
export const UI_CANVAS_DEFAULT_TEXT_SIZE = 12;

function hasTemplatePlaceholder(value: string | undefined): boolean {
  if (value === undefined) return false;
  const open = value.indexOf("{{");
  return open !== -1 && value.indexOf("}}", open + 2) !== -1;
}

function isDynamicColorSpec(spec: UiColorSpec | undefined): boolean {
  if (spec === undefined) return false;
  if (typeof spec !== "string") return true;
  return hasTemplatePlaceholder(spec);
}

function isDynamicNumericSpec(spec: UiNumericSpec | undefined): boolean {
  return spec !== undefined && typeof spec !== "number";
}

function isDynamicCanvasPrimitive(prim: UiCanvasPrimitive): boolean {
  if (prim.visibleWhen !== undefined) return true;
  switch (prim.kind) {
    case "rect":
      return (
        isDynamicNumericSpec(prim.x) ||
        isDynamicNumericSpec(prim.y) ||
        isDynamicNumericSpec(prim.width) ||
        isDynamicNumericSpec(prim.height) ||
        isDynamicNumericSpec(prim.radius) ||
        isDynamicColorSpec(prim.fill) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "circle":
      return (
        isDynamicNumericSpec(prim.cx) ||
        isDynamicNumericSpec(prim.cy) ||
        isDynamicNumericSpec(prim.r) ||
        isDynamicColorSpec(prim.fill) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "ellipse":
      return (
        isDynamicNumericSpec(prim.cx) ||
        isDynamicNumericSpec(prim.cy) ||
        isDynamicNumericSpec(prim.rx) ||
        isDynamicNumericSpec(prim.ry) ||
        isDynamicNumericSpec(prim.rotation) ||
        isDynamicColorSpec(prim.fill) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "line":
      return (
        isDynamicNumericSpec(prim.x1) ||
        isDynamicNumericSpec(prim.y1) ||
        isDynamicNumericSpec(prim.x2) ||
        isDynamicNumericSpec(prim.y2) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "polyline":
    case "polygon":
      if (isDynamicColorSpec(prim.fill) || isDynamicColorSpec(prim.stroke)) return true;
      for (const pt of prim.points) {
        if (isDynamicNumericSpec(pt.x) || isDynamicNumericSpec(pt.y)) return true;
      }
      return false;
    case "path":
      return isDynamicColorSpec(prim.fill) || isDynamicColorSpec(prim.stroke);
    case "arc":
      return (
        isDynamicNumericSpec(prim.cx) ||
        isDynamicNumericSpec(prim.cy) ||
        isDynamicNumericSpec(prim.r) ||
        isDynamicNumericSpec(prim.startAngle) ||
        isDynamicNumericSpec(prim.endAngle) ||
        isDynamicColorSpec(prim.fill) ||
        isDynamicColorSpec(prim.stroke)
      );
    case "text":
      return (
        isDynamicNumericSpec(prim.x) ||
        isDynamicNumericSpec(prim.y) ||
        hasTemplatePlaceholder(prim.content) ||
        isDynamicColorSpec(prim.color)
      );
    default: {
      const exhaustive: never = prim;
      return exhaustive;
    }
  }
}

/**
 * True when a `canvas` node contains any dynamic `{{...}}` template, `{ expr, ast }` numeric/color spec,
 * or primitive `visibleWhen` condition requiring `<Canvas draw>` to subscribe to `ctx.snapshot()`.
 */
export function hasDynamicCanvasSpecs(node: UiCanvasNode): boolean {
  if (hasTemplatePlaceholder(node.title)) return true;
  if (isDynamicColorSpec(node.background)) return true;
  for (const prim of node.primitives) {
    if (isDynamicCanvasPrimitive(prim)) return true;
  }
  return false;
}

/** Clamps L3 canvas stage dimensions into `[UI_CANVAS_MIN_WIDTH, UI_CANVAS_MAX_WIDTH] × [UI_CANVAS_MIN_HEIGHT, UI_CANVAS_MAX_HEIGHT]`. */
export function clampCanvasDimensions(
  width: number,
  height: number,
): { readonly width: number; readonly height: number } {
  const w = Number.isFinite(width) ? Math.round(width) : UI_CANVAS_MIN_WIDTH;
  const h = Number.isFinite(height) ? Math.round(height) : UI_CANVAS_MIN_HEIGHT;
  return {
    width: Math.min(UI_CANVAS_MAX_WIDTH, Math.max(UI_CANVAS_MIN_WIDTH, w)),
    height: Math.min(UI_CANVAS_MAX_HEIGHT, Math.max(UI_CANVAS_MIN_HEIGHT, h)),
  };
}

/** Clamps primitive opacity into `[0, 1]` (defaults to `1` when omitted or non-finite). */
export function clampCanvasOpacity(opacity: number | undefined): number {
  if (opacity === undefined || !Number.isFinite(opacity)) return 1;
  const clamped = Math.min(1, Math.max(0, opacity));
  return clamped === 0 ? 0 : clamped;
}

/** Clamps primitive stroke width into `[0.5, 16]` (defaults to `1.5` when omitted or non-finite). */
export function clampCanvasStrokeWidth(width: number | undefined): number {
  if (width === undefined || !Number.isFinite(width)) return UI_CANVAS_DEFAULT_STROKE_WIDTH;
  return Math.min(UI_CANVAS_MAX_STROKE_WIDTH, Math.max(UI_CANVAS_MIN_STROKE_WIDTH, width));
}

export interface ResolveCanvasNumericOptions {
  readonly nonNegative?: boolean;
}

/**
 * Evaluates a `UiNumericSpec` against the active render snapshot and validates that it is finite,
 * within `|v| <= UI_CANVAS_MAX_COORD`, and optionally `>= 0` (for widths, heights, and radii).
 * Returns `null` on any missing, invalid, or out-of-range value so the primitive fails closed safely.
 */
export function resolveCanvasNumeric(
  spec: UiNumericSpec | undefined,
  snapshot: Pick<UiDocumentRenderSnapshot, "exprValues">,
  options?: ResolveCanvasNumericOptions,
): number | null {
  if (spec === undefined) return null;
  const val = resolveUiNumericValue(spec, snapshot);
  if (val === undefined || !Number.isFinite(val) || Math.abs(val) > UI_CANVAS_MAX_COORD) {
    return null;
  }
  if (options?.nonNegative && val < 0) return null;
  return val === 0 ? 0 : val;
}

/** Converts degrees to radians safely (non-finite inputs map to `0`). */
export function degToRad(degrees: number): number {
  if (!Number.isFinite(degrees)) return 0;
  const rad = (degrees * Math.PI) / 180;
  return rad === 0 ? 0 : rad;
}

/**
 * Computes an arbitrary-angle sleek open V chevron `[wingA, apex, wingB]` pointing from `from` toward `to`,
 * matching the refined open-V aesthetic used in `flowchart`. Returns `null` for degenerate segments.
 */
export function computeCanvasOpenChevron(
  from: UiFlowPoint,
  to: UiFlowPoint,
  strokeWidth = UI_CANVAS_DEFAULT_STROKE_WIDTH,
): readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint] | null {
  if (!Number.isFinite(from.x) || !Number.isFinite(from.y) || !Number.isFinite(to.x) || !Number.isFinite(to.y)) {
    return null;
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len < 2) return null;

  const safeW = clampCanvasStrokeWidth(strokeWidth);
  const desiredSize = Math.max(6, Math.min(16, 4 + safeW * 2));
  const size = len < desiredSize * 2 ? Math.min(desiredSize, len * 0.45) : desiredSize;
  const halfW = size * 0.68;

  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  const baseX = to.x - ux * size;
  const baseY = to.y - uy * size;

  return [
    { x: baseX + px * halfW, y: baseY + py * halfW },
    { x: to.x, y: to.y },
    { x: baseX - px * halfW, y: baseY - py * halfW },
  ];
}

export interface TrimCanvasSegmentOptions {
  readonly arrowStart?: boolean;
  readonly arrowEnd?: boolean;
  readonly strokeWidth?: number;
}

/**
 * Slightly retracts arrowed endpoints of a segment so round-capped strokes end cleanly inside the open V apex
 * without protruding past the tip or inverting short double-headed arrows.
 */
export function trimCanvasSegmentForArrows(
  start: UiFlowPoint,
  end: UiFlowPoint,
  options: TrimCanvasSegmentOptions = {},
): { readonly start: UiFlowPoint; readonly end: UiFlowPoint } {
  const arrowStart = options.arrowStart === true;
  const arrowEnd = options.arrowEnd === true;
  if (!arrowStart && !arrowEnd) return { start, end };
  if (!Number.isFinite(start.x) || !Number.isFinite(start.y) || !Number.isFinite(end.x) || !Number.isFinite(end.y)) {
    return { start, end };
  }
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len <= 1e-6) return { start, end };

  const safeW = clampCanvasStrokeWidth(options.strokeWidth);
  const maxRatio = arrowStart && arrowEnd ? 0.2 : 0.25;
  const pullBack = Math.min(safeW * 0.6, len * maxRatio);
  if (pullBack <= 0) return { start, end };

  const ux = dx / len;
  const uy = dy / len;
  return {
    start: arrowStart ? { x: start.x + ux * pullBack, y: start.y + uy * pullBack } : start,
    end: arrowEnd ? { x: end.x - ux * pullBack, y: end.y - uy * pullBack } : end,
  };
}

/**
 * Retracts the terminal point of a polyline along its last non-degenerate segment and computes the corresponding
 * open V chevron for `polyline.arrowEnd`.
 */
export function trimCanvasPolylineForArrowEnd(
  points: readonly UiFlowPoint[],
  strokeWidth = UI_CANVAS_DEFAULT_STROKE_WIDTH,
): {
  readonly points: readonly UiFlowPoint[];
  readonly chevron: readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint] | null;
} {
  if (points.length < 2) return { points, chevron: null };
  const last = points[points.length - 1]!;
  let prevIdx = points.length - 2;
  while (prevIdx >= 0) {
    const candidate = points[prevIdx]!;
    if (Math.hypot(last.x - candidate.x, last.y - candidate.y) > 1e-6) break;
    prevIdx -= 1;
  }
  if (prevIdx < 0) return { points, chevron: null };

  const prev = points[prevIdx]!;
  const chevron = computeCanvasOpenChevron(prev, last, strokeWidth);
  if (!chevron) return { points, chevron: null };

  const trimmed = trimCanvasSegmentForArrows(prev, last, { arrowEnd: true, strokeWidth });
  const nextPoints = points.slice(0, prevIdx + 1);
  nextPoints.push(trimmed.end);
  return { points: nextPoints, chevron };
}
