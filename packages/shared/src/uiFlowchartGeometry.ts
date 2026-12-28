// Shared by routing and drawing. Text measurement is supplied by the caller.
export const UI_FLOWCHART_MAX_NODES = 24;
export const UI_FLOWCHART_MAX_EDGES = 48;
export const UI_FLOWCHART_MAX_CANVAS_WIDTH = 1120;
export const UI_FLOWCHART_MAX_CANVAS_HEIGHT = 760;
export const UI_FLOWCHART_MAX_EDGE_POINTS = 12;

export type UiFlowDirection = "TB" | "LR";
export type UiFlowNodeShape = "rect" | "rounded" | "diamond" | "pill";
export type UiFlowNodeTone = "neutral" | "info" | "success" | "warning" | "error" | "accent";
export type UiFlowArrowDirection = "up" | "down" | "left" | "right";

export interface UiFlowNode {
  readonly id: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly shape: UiFlowNodeShape;
  readonly tone: UiFlowNodeTone;
  readonly color?: string;
}

export interface UiFlowEdge {
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly dashed?: boolean;
}

export interface UiFlowPoint {
  readonly x: number;
  readonly y: number;
}

export interface UiFlowNodeLayout {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly layer: number;
  readonly order: number;
}

export interface UiFlowEdgeLayout {
  readonly edgeIndex: number;
  readonly from: string;
  readonly to: string;
  readonly points: readonly UiFlowPoint[];
  readonly arrowDirection: UiFlowArrowDirection;
  readonly labelPoint?: UiFlowPoint;
  readonly isBackEdge: boolean;
}

export interface CompiledUiFlowchartLayout {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly UiFlowNodeLayout[];
  readonly edges: readonly UiFlowEdgeLayout[];
}

// Both layout estimates and measured canvas labels use the same box and endpoint clearances.
export const FLOWCHART_CHEVRON_SIZE = 6;
export const FLOWCHART_ARROW_TIP_GAP = 4;
export const FLOWCHART_EDGE_LABEL_HEIGHT = 16;
export const FLOWCHART_EDGE_LABEL_PAD_X = 4;
export const FLOWCHART_EDGE_LABEL_MAX_WIDTH = 160;
export const FLOWCHART_LABEL_NODE_GAP = 2;

export function flowchartEdgeLabelWidth(textWidth: number): number {
  return Math.min(FLOWCHART_EDGE_LABEL_MAX_WIDTH, Math.max(16, Math.ceil(textWidth) + FLOWCHART_EDGE_LABEL_PAD_X * 2));
}

export function isDynamicFlowchartEdgeLabel(label: string | undefined): boolean {
  if (!label) return false;
  const open = label.indexOf("{{");
  return open !== -1 && label.indexOf("}}", open + 2) !== -1;
}

export const FLOWCHART_ABOVE_LINE_MIN_LENGTH = 12;
export const FLOWCHART_ABOVE_LINE_GAP = 5;

const FLOWCHART_CHEVRON_HALF_WIDTH_RATIO = 0.683;
export const FLOWCHART_STRAIGHT_LEAD = 3;
const FLOWCHART_MIN_INLINE_LABEL_WIDTH = 14;
const FLOWCHART_TERMINAL_ARROW_CLEARANCE = FLOWCHART_CHEVRON_SIZE + 2;
const FLOWCHART_TERMINAL_SOURCE_CLEARANCE = 4;
const FLOWCHART_PEER_LABEL_GAP = 6;
const FLOWCHART_ARROW_HALO_MARGIN = 1.5;

function clampFinite(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  const clamped = Math.min(hi, Math.max(lo, value));
  return clamped === 0 ? 0 : clamped;
}

/** Clamps flowchart canvas dimensions strictly inside `[1, 1120] × [1, 760]`. */
export function clampFlowchartCanvasSize(
  width: number,
  height: number,
): { readonly width: number; readonly height: number } {
  const w = Number.isFinite(width) && width > 0 ? Math.ceil(width) : 120;
  const h = Number.isFinite(height) && height > 0 ? Math.ceil(height) : 80;
  return {
    width: Math.min(UI_FLOWCHART_MAX_CANVAS_WIDTH, Math.max(1, w)),
    height: Math.min(UI_FLOWCHART_MAX_CANVAS_HEIGHT, Math.max(1, h)),
  };
}

/** Clamps a 2D point into `[0, canvasWidth] × [0, canvasHeight]`. */
export function clampFlowchartPoint(point: UiFlowPoint, canvasWidth: number, canvasHeight: number): UiFlowPoint {
  const maxW = Math.max(0, Number.isFinite(canvasWidth) ? canvasWidth : 0);
  const maxH = Math.max(0, Number.isFinite(canvasHeight) ? canvasHeight : 0);
  return {
    x: clampFinite(point.x, 0, maxW),
    y: clampFinite(point.y, 0, maxH),
  };
}

/** Clamps a positioned flowchart node card rectangle strictly within `[0, canvasWidth] × [0, canvasHeight]`. */
export function clampFlowchartNodeRect(
  rect: Pick<UiFlowNodeLayout, "x" | "y" | "width" | "height">,
  canvasWidth: number,
  canvasHeight: number,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  const maxW = Math.max(1, Number.isFinite(canvasWidth) ? canvasWidth : 1);
  const maxH = Math.max(1, Number.isFinite(canvasHeight) ? canvasHeight : 1);
  const x = clampFinite(rect.x, 0, Math.max(0, maxW - 1));
  const y = clampFinite(rect.y, 0, Math.max(0, maxH - 1));
  const width = clampFinite(rect.width, 1, Math.max(1, maxW - x));
  const height = clampFinite(rect.height, 1, Math.max(1, maxH - y));
  return { x, y, width, height };
}

/**
 * Computes the 3 polyline vertices `[wingA, tip, wingB]` for a sleek open V chevron pointing along
 * `direction` (`"up" | "down" | "left" | "right"`), optionally clamped within canvas `bounds`.
 */
export function computeFlowchartOpenChevron(
  tip: UiFlowPoint,
  direction: UiFlowArrowDirection,
  size = FLOWCHART_CHEVRON_SIZE,
  bounds?: { readonly width: number; readonly height: number },
): readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint] {
  const len = clampFinite(size, 2, 16);
  const halfW = Math.round(len * 0.68 * 10) / 10;
  const tx = Number.isFinite(tip.x) ? tip.x : 0;
  const ty = Number.isFinite(tip.y) ? tip.y : 0;
  const apex: UiFlowPoint = { x: tx, y: ty };

  let raw: readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint];
  switch (direction) {
    case "down":
      raw = [{ x: tx - halfW, y: ty - len }, apex, { x: tx + halfW, y: ty - len }];
      break;
    case "up":
      raw = [{ x: tx - halfW, y: ty + len }, apex, { x: tx + halfW, y: ty + len }];
      break;
    case "right":
      raw = [{ x: tx - len, y: ty - halfW }, apex, { x: tx - len, y: ty + halfW }];
      break;
    case "left":
      raw = [{ x: tx + len, y: ty - halfW }, apex, { x: tx + len, y: ty + halfW }];
      break;
  }

  if (!bounds) return raw;
  return [
    clampFlowchartPoint(raw[0], bounds.width, bounds.height),
    clampFlowchartPoint(raw[1], bounds.width, bounds.height),
    clampFlowchartPoint(raw[2], bounds.width, bounds.height),
  ];
}

/**
 * Computes the visual breathing pullback for an open V chevron tip entering `targetNode`:
 * - Standard rectangular / rounded / pill nodes use `FLOWCHART_ARROW_TIP_GAP` (4px).
 * - Wide or tall `diamond` nodes automatically widen the pullback along shallow sloped edges so neither chevron
 *   wing pokes inside the rhombus (`|x - cx|/hw + |y - cy|/hh >= 1`).
 */
export function computeFlowchartArrowTipGap(
  end: UiFlowPoint,
  arrowDirection: UiFlowArrowDirection,
  targetNode?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly shape: "rect" | "rounded" | "diamond" | "pill";
  },
  baseGap = FLOWCHART_ARROW_TIP_GAP,
  chevronSize = FLOWCHART_CHEVRON_SIZE,
): number {
  const safeBase = Number.isFinite(baseGap) && baseGap > 0 ? baseGap : FLOWCHART_ARROW_TIP_GAP;
  if (!targetNode || targetNode.shape !== "diamond" || targetNode.width <= 0 || targetNode.height <= 0) {
    return safeBase;
  }
  const hw = targetNode.width / 2;
  const hh = targetNode.height / 2;
  const cx = targetNode.x + hw;
  const cy = targetNode.y + hh;
  const halfW = chevronSize * FLOWCHART_CHEVRON_HALF_WIDTH_RATIO;

  if (arrowDirection === "right" || arrowDirection === "left") {
    const deltaCross = Math.min(Math.abs(end.y - cy), halfW);
    if (deltaCross <= 0.01) return safeBase;
    const needed = deltaCross * (hw / hh) - chevronSize + 2;
    return Math.max(safeBase, Math.ceil(needed));
  }
  const deltaCross = Math.min(Math.abs(end.x - cx), halfW);
  if (deltaCross <= 0.01) return safeBase;
  const needed = deltaCross * (hh / hw) - chevronSize + 2;
  return Math.max(safeBase, Math.ceil(needed));
}

/**
 * Pulls the terminal arrowhead endpoint back from the destination node border by `gap` px so open V chevrons
 * have clean breathing room instead of poking directly into card or diamond borders.
 * Never inverts or shrinks short terminal segments below the chevron size.
 */
export function insetFlowchartArrowTip(
  points: readonly UiFlowPoint[],
  gap = FLOWCHART_ARROW_TIP_GAP,
): readonly UiFlowPoint[] {
  if (points.length < 2) return points;
  const prev = points[points.length - 2]!;
  const end = points[points.length - 1]!;
  const dx = end.x - prev.x;
  const dy = end.y - prev.y;
  const segLen = Math.hypot(dx, dy);
  if (!Number.isFinite(segLen) || segLen <= FLOWCHART_CHEVRON_SIZE) return points;
  const safeGap = Number.isFinite(gap) && gap > 0 ? gap : 0;
  const pullBack = Math.min(safeGap, segLen - FLOWCHART_CHEVRON_SIZE);
  if (pullBack <= 0) return points;
  const insetEnd: UiFlowPoint = {
    x: end.x - (dx / segLen) * pullBack,
    y: end.y - (dy / segLen) * pullBack,
  };
  return [...points.slice(0, -1), insetEnd];
}

/** Inset only after tip clearance is known. A short line spends its space on the arrow first. */
export function insetFlowchartStart(points: readonly UiFlowPoint[], diamond: boolean): readonly UiFlowPoint[] {
  const [start, next] = points;
  if (!start || !next) return points;
  const dx = next.x - start.x;
  const dy = next.y - start.y;
  const length = Math.hypot(dx, dy);
  const reserve = points.length === 2 ? FLOWCHART_CHEVRON_SIZE + 4 : 2 * FLOWCHART_STRAIGHT_LEAD;
  if (!Number.isFinite(length) || length <= reserve) return points;
  // The canvas diamond stroke extends beyond its vertex, unlike a card's inset border.
  const inset = Math.min(diamond ? 4 : 3, length - reserve);
  return [{ x: start.x + (dx / length) * inset, y: start.y + (dy / length) * inset }, ...points.slice(1)];
}

export interface ClampedFlowchartLabelBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly textMaxWidth: number;
}

/**
 * Clamps an edge-label pill box centered at `center` so both its width (`<= Math.min(160, Math.max(0, canvasWidth - 4))`)
 * and position stay strictly inside the flowchart canvas even on narrow canvases (S2).
 */
export function clampFlowchartLabelBox(
  center: UiFlowPoint,
  desiredWidth: number,
  desiredHeight: number,
  canvasWidth: number,
  canvasHeight: number,
  margin = 2,
  padX = 6,
): ClampedFlowchartLabelBox {
  const safeMargin = Number.isFinite(margin) && margin >= 0 ? margin : 2;
  const safePadX = Number.isFinite(padX) && padX >= 0 ? padX : 6;
  const safeCanvasW = Number.isFinite(canvasWidth) && canvasWidth > 0 ? canvasWidth : 0;
  const safeCanvasH = Number.isFinite(canvasHeight) && canvasHeight > 0 ? canvasHeight : 0;

  const maxBoxW = Math.min(FLOWCHART_EDGE_LABEL_MAX_WIDTH, Math.max(0, safeCanvasW - safeMargin * 2));
  const maxBoxH = Math.max(0, safeCanvasH - safeMargin * 2);
  const width = Math.min(maxBoxW, Math.max(0, Number.isFinite(desiredWidth) ? desiredWidth : 0));
  const height = Math.min(maxBoxH, Math.max(0, Number.isFinite(desiredHeight) ? desiredHeight : 0));

  const maxX = Math.max(safeMargin, safeCanvasW - width - safeMargin);
  const maxY = Math.max(safeMargin, safeCanvasH - height - safeMargin);
  const x = width > 0 ? clampFinite(center.x - width / 2, safeMargin, maxX) : safeMargin;
  const y = height > 0 ? clampFinite(center.y - height / 2, safeMargin, maxY) : safeMargin;
  const textMaxWidth = Math.max(0, width - safePadX * 2);

  return {
    x,
    y,
    width,
    height,
    centerX: x + width / 2,
    centerY: y + height / 2,
    textMaxWidth,
  };
}

/**
 * Truncates a canvas label string to fit `maxWidth` using `measureWidth`, appending `"…"` at code-point
 * boundaries so narrow flowchart canvases never overflow edge-label pills or split surrogate pairs (S2).
 */
export function truncateCanvasLabelText(
  text: string,
  maxWidth: number,
  measureWidth: (candidate: string) => number,
): string {
  if (text === "" || !Number.isFinite(maxWidth) || maxWidth <= 0) return "";
  if (measureWidth(text) <= maxWidth) return text;
  const ellipsis = "…";
  if (measureWidth(ellipsis) > maxWidth) return "";

  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = `${chars.slice(0, mid).join("")}${ellipsis}`;
    if (measureWidth(candidate) <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo > 0 ? `${chars.slice(0, lo).join("")}${ellipsis}` : ellipsis;
}

export type FlowchartEdgeLabelMode = "above_line" | "beside_line" | "inline_halo";

export interface FlowchartEdgeLabelPlacement {
  readonly mode: FlowchartEdgeLabelMode;
  readonly box: ClampedFlowchartLabelBox;
}

export interface FlowchartPeerLabel extends UiFlowPoint {
  readonly width?: number;
}

function distanceSqPointToSegment(p: UiFlowPoint, a: UiFlowPoint, b: UiFlowPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) {
    const ex = p.x - a.x;
    const ey = p.y - a.y;
    return ex * ex + ey * ey;
  }
  const ratio = clampFinite(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1);
  const projX = a.x + ratio * dx;
  const projY = a.y + ratio * dy;
  const ex = p.x - projX;
  const ey = p.y - projY;
  return ex * ex + ey * ey;
}

interface ClosestPolylineSegment {
  readonly index: number;
  readonly p0: UiFlowPoint;
  readonly p1: UiFlowPoint;
}

function findClosestPolylineSegment(
  points: readonly UiFlowPoint[],
  target: UiFlowPoint,
): ClosestPolylineSegment | null {
  if (points.length < 2) return null;
  let best: ClosestPolylineSegment | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  let bestLenSq = -1;

  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const distSq = distanceSqPointToSegment(target, p0, p1);
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const lenSq = dx * dx + dy * dy;
    if (distSq < bestDistSq - 1e-9 || (Math.abs(distSq - bestDistSq) <= 1e-9 && lenSq > bestLenSq)) {
      bestDistSq = distSq;
      bestLenSq = lenSq;
      best = { index: i, p0, p1 };
    }
  }
  return best;
}

function rectsOverlapWithMargin(
  a: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  b: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  margin: number,
): boolean {
  return (
    a.x < b.x + b.width + margin &&
    a.x + a.width > b.x - margin &&
    a.y < b.y + b.height + margin &&
    a.y + a.height > b.y - margin
  );
}

/** Native nodes paint over the label canvas. Ignore overlap confined to the halo padding. */
export function flowchartLabelOverlapsNode(box: ClampedFlowchartLabelBox, nodes: readonly UiFlowNodeLayout[]): boolean {
  const text = { ...box, x: box.centerX - box.textMaxWidth / 2, width: box.textMaxWidth };
  return nodes.some((node) => rectsOverlapWithMargin(text, node, 0));
}

/** Liang-Barsky segment vs expanded axis-aligned rectangle intersection test. */
function segmentIntersectsRect(
  a: UiFlowPoint,
  b: UiFlowPoint,
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  margin: number,
): boolean {
  const minX = rect.x - margin;
  const maxX = rect.x + rect.width + margin;
  const minY = rect.y - margin;
  const maxY = rect.y + rect.height + margin;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) <= 1e-9) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, a.x - minX) && clip(dx, maxX - a.x) && clip(-dy, a.y - minY) && clip(dy, maxY - a.y) && t0 <= t1;
}

function computePolylineArrowBounds(
  points: readonly UiFlowPoint[],
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null {
  if (points.length < 2) return null;
  const prev = points[points.length - 2]!;
  const end = points[points.length - 1]!;
  const dx = end.x - prev.x;
  const dy = end.y - prev.y;
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len <= 1e-6) return null;
  const ux = dx / len;
  const uy = dy / len;
  const bx = end.x - ux * FLOWCHART_CHEVRON_SIZE;
  const by = end.y - uy * FLOWCHART_CHEVRON_SIZE;
  const halfW = FLOWCHART_CHEVRON_SIZE * FLOWCHART_CHEVRON_HALF_WIDTH_RATIO;
  const px = -uy * halfW;
  const py = ux * halfW;
  const w1x = bx + px;
  const w1y = by + py;
  const w2x = bx - px;
  const w2y = by - py;
  const minX = Math.min(end.x, w1x, w2x);
  const maxX = Math.max(end.x, w1x, w2x);
  const minY = Math.min(end.y, w1y, w2y);
  const maxY = Math.max(end.y, w1y, w2y);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

const EMPTY_LABEL_BOX = (anchor: UiFlowPoint): ClampedFlowchartLabelBox => ({
  x: anchor.x,
  y: anchor.y,
  width: 0,
  height: 0,
  centerX: anchor.x,
  centerY: anchor.y,
  textMaxWidth: 0,
});

/**
 * Resolves borderless edge-label placement on a flowchart `<Canvas>`:
 * - Forward horizontal segments (`|p0.y - p1.y| < 1 && |p1.x - p0.x| >= 12`, `!isBackEdge`) float above the
 *   line (`offsetY = -(boxH / 2 + 5)`) when strictly inside the canvas (`y >= 2`), clear of all node cards
 *   (+2px margin), clear of other edge segments (+2px margin), and clear of previously placed labels.
 * - Forward vertical segments and short elbows prefer text beside the stem. Other collisions fall back to `inline_halo`.
 * - Terminal horizontal and vertical `inline_halo` boxes reserve chevron clearance (`FLOWCHART_CHEVRON_SIZE + 2`
 *   on the arrow end and `4px` on the source end), shifting vertically when room permits or returning `width: 0`
 *   on ultra-compact segments so labels never obscure the open V chevron.
 * - Same-band labels share the available width, yielding unused space to wider peers so paired fork labels
 *   never paint over each other, with `occupiedLabelBoxes` as a final non-overlap guard.
 */
export function resolveFlowchartEdgeLabelPlacement(
  edgeLayout: Pick<UiFlowEdgeLayout, "points" | "labelPoint" | "isBackEdge">,
  nodes: readonly Pick<UiFlowNodeLayout, "x" | "y" | "width" | "height">[],
  boxW: number,
  boxH: number,
  bounds: { readonly width: number; readonly height: number },
  padX = FLOWCHART_EDGE_LABEL_PAD_X,
  otherEdgePolylines?: readonly (readonly UiFlowPoint[])[],
  peerLabelPoints?: readonly FlowchartPeerLabel[],
  occupiedLabelBoxes?: readonly {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }[],
): FlowchartEdgeLabelPlacement {
  const clampedPoints = edgeLayout.points.map((pt) => clampFlowchartPoint(pt, bounds.width, bounds.height));
  const rawAnchor = edgeLayout.labelPoint ?? clampedPoints[Math.floor(clampedPoints.length / 2)] ?? { x: 0, y: 0 };
  const anchor = clampFlowchartPoint(rawAnchor, bounds.width, bounds.height);
  const closest = findClosestPolylineSegment(clampedPoints, anchor);
  const closestHorizontal = closest !== null && Math.abs(closest.p0.y - closest.p1.y) < 1;
  const closestVertical = closest !== null && Math.abs(closest.p0.x - closest.p1.x) < 1;
  const closestIsTerminal = closest !== null && closest.index === clampedPoints.length - 2;

  const capWidthForPeers = (requestedW: number, centerY: number): number => {
    let capped = requestedW;
    if (peerLabelPoints && peerLabelPoints.length > 0) {
      for (const peer of peerLabelPoints) {
        if (Math.abs(peer.y - anchor.y) < boxH + 2) {
          const dx = Math.abs(peer.x - anchor.x);
          const available = dx - FLOWCHART_PEER_LABEL_GAP;
          const maxForPeer = Math.floor(available + Math.max(0, available - (peer.width ?? available)));
          if (maxForPeer >= FLOWCHART_MIN_INLINE_LABEL_WIDTH && maxForPeer < capped) {
            capped = maxForPeer;
          }
        }
      }
    }
    if (occupiedLabelBoxes && occupiedLabelBoxes.length > 0) {
      const halfH = boxH / 2;
      for (const occ of occupiedLabelBoxes) {
        if (centerY + halfH > occ.y - 2 && centerY - halfH < occ.y + occ.height + 2) {
          if (anchor.x >= occ.x - 2 && anchor.x <= occ.x + occ.width + 2) {
            return 0;
          }
          const distEdge = anchor.x < occ.x ? occ.x - anchor.x - 4 : anchor.x - (occ.x + occ.width) - 4;
          const maxForOcc = Math.floor(distEdge * 2);
          if (maxForOcc < capped) capped = maxForOcc;
        }
      }
    }
    return capped;
  };

  const arrowBounds = computePolylineArrowBounds(clampedPoints);

  const buildInlineBox = (): ClampedFlowchartLabelBox => {
    let effectiveW = boxW;
    let centerY = anchor.y;

    if (closestVertical && closestIsTerminal && closest !== null) {
      const goingDown = closest.p1.y >= closest.p0.y;
      const clearMinY = goingDown
        ? closest.p0.y + FLOWCHART_TERMINAL_SOURCE_CLEARANCE
        : closest.p1.y + FLOWCHART_TERMINAL_ARROW_CLEARANCE;
      const clearMaxY = goingDown
        ? closest.p1.y - FLOWCHART_TERMINAL_ARROW_CLEARANCE
        : closest.p0.y - FLOWCHART_TERMINAL_SOURCE_CLEARANCE;
      if (clearMaxY - clearMinY < boxH) {
        return EMPTY_LABEL_BOX(anchor);
      }
      centerY = clampFinite(anchor.y, clearMinY + boxH / 2, clearMaxY - boxH / 2);
    }

    // A dynamic label can outgrow its planned side exit. Keep the inline
    // fallback between the source and the first bend even after scaling.
    if (closestHorizontal && closest?.index === 0 && !closestIsTerminal && !edgeLayout.isBackEdge) {
      const room = Math.min(Math.abs(anchor.x - closest.p0.x), Math.abs(closest.p1.x - anchor.x));
      effectiveW = Math.min(effectiveW, 2 * (room - FLOWCHART_TERMINAL_SOURCE_CLEARANCE));
    }
    if (closestHorizontal && closestIsTerminal && closest !== null) {
      const distToArrow = Math.abs(closest.p1.x - anchor.x) - FLOWCHART_TERMINAL_ARROW_CLEARANCE;
      const distToStart = Math.abs(anchor.x - closest.p0.x) - FLOWCHART_TERMINAL_SOURCE_CLEARANCE;
      const maxInlineW = Math.floor(2 * Math.min(distToArrow, distToStart));
      if (maxInlineW < FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
        return EMPTY_LABEL_BOX(anchor);
      }
      effectiveW = Math.min(effectiveW, maxInlineW);
    }

    effectiveW = capWidthForPeers(effectiveW, centerY);
    if (effectiveW < FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
      return EMPTY_LABEL_BOX(anchor);
    }

    let box = clampFlowchartLabelBox(
      { x: anchor.x, y: centerY },
      effectiveW,
      boxH,
      bounds.width,
      bounds.height,
      2,
      padX,
    );
    if (arrowBounds && rectsOverlapWithMargin(box, arrowBounds, FLOWCHART_ARROW_HALO_MARGIN)) {
      const arrowLeft = arrowBounds.x - FLOWCHART_ARROW_HALO_MARGIN;
      const arrowRight = arrowBounds.x + arrowBounds.width + FLOWCHART_ARROW_HALO_MARGIN;
      const clearHalfW =
        anchor.x < arrowLeft ? arrowLeft - anchor.x : anchor.x > arrowRight ? anchor.x - arrowRight : 0;
      const narrowedW = Math.min(effectiveW, Math.floor(clearHalfW * 2));
      if (narrowedW < FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
        return EMPTY_LABEL_BOX(anchor);
      }
      box = clampFlowchartLabelBox({ x: anchor.x, y: centerY }, narrowedW, boxH, bounds.width, bounds.height, 2, padX);
      if (rectsOverlapWithMargin(box, arrowBounds, FLOWCHART_ARROW_HALO_MARGIN)) {
        return EMPTY_LABEL_BOX(anchor);
      }
    }
    if (occupiedLabelBoxes && occupiedLabelBoxes.some((occ) => rectsOverlapWithMargin(box, occ, 1))) {
      return EMPTY_LABEL_BOX(anchor);
    }
    return box;
  };

  const inlineBox = buildInlineBox();
  if (edgeLayout.isBackEdge || boxW <= 0 || boxH <= 0) {
    return { mode: "inline_halo", box: inlineBox };
  }

  if (
    closest !== null &&
    closestHorizontal &&
    Math.abs(closest.p1.x - closest.p0.x) >= FLOWCHART_ABOVE_LINE_MIN_LENGTH
  ) {
    const clampedH = Math.min(Math.max(0, bounds.height - 4), Math.max(0, Number.isFinite(boxH) ? boxH : 0));
    const offsetY = -(clampedH / 2 + FLOWCHART_ABOVE_LINE_GAP);
    const candidateCenterY = anchor.y + offsetY;
    const rawTop = candidateCenterY - clampedH / 2;
    const fitsCanvasY = clampedH > 0 && rawTop >= 2 && rawTop + clampedH <= bounds.height - 2;
    const peerCappedW = capWidthForPeers(boxW, candidateCenterY);
    let aboveW = peerCappedW;
    if (fitsCanvasY && aboveW >= FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
      const gap = FLOWCHART_LABEL_NODE_GAP;
      for (const node of nodes) {
        if (rawTop + clampedH > node.y - gap && rawTop < node.y + node.height + gap) {
          if (anchor.x >= node.x - gap && anchor.x <= node.x + node.width + gap) {
            aboveW = 0;
            break;
          }
          const dist = anchor.x < node.x ? node.x - anchor.x - gap : anchor.x - (node.x + node.width) - gap;
          aboveW = Math.min(aboveW, Math.floor(dist * 2));
        }
      }
      if (aboveW < peerCappedW && (aboveW < 44 || (!closestIsTerminal && aboveW < inlineBox.width))) {
        aboveW = 0;
      }
    }
    if (fitsCanvasY && aboveW >= FLOWCHART_MIN_INLINE_LABEL_WIDTH) {
      const candidateBox = clampFlowchartLabelBox(
        { x: anchor.x, y: candidateCenterY },
        aboveW,
        boxH,
        bounds.width,
        bounds.height,
        2,
        padX,
      );
      if (candidateBox.width > 0 && candidateBox.height > 0) {
        const collidesNode = nodes.some((node) => rectsOverlapWithMargin(candidateBox, node, FLOWCHART_LABEL_NODE_GAP));
        const collidesOccupied =
          !collidesNode &&
          Boolean(occupiedLabelBoxes && occupiedLabelBoxes.some((occ) => rectsOverlapWithMargin(candidateBox, occ, 2)));
        let collidesEdge = false;
        if (!collidesNode && !collidesOccupied) {
          for (let i = 0; i < clampedPoints.length - 1; i++) {
            if (i === closest.index) continue;
            if (segmentIntersectsRect(clampedPoints[i]!, clampedPoints[i + 1]!, candidateBox, 2)) {
              collidesEdge = true;
              break;
            }
          }
        }
        if (!collidesNode && !collidesOccupied && !collidesEdge && otherEdgePolylines) {
          outer: for (const poly of otherEdgePolylines) {
            for (let i = 0; i < poly.length - 1; i++) {
              if (segmentIntersectsRect(poly[i]!, poly[i + 1]!, candidateBox, 2)) {
                collidesEdge = true;
                break outer;
              }
            }
          }
        }
        if (!collidesNode && !collidesOccupied && !collidesEdge) {
          return { mode: "above_line", box: candidateBox };
        }
      }
    }
  }

  const canPlaceBeside = (box: ClampedFlowchartLabelBox) => {
    const blocked = (line: readonly UiFlowPoint[]) => {
      const margin = line === clampedPoints ? 1 : 2;
      const arrow = computePolylineArrowBounds(line);
      return (
        (arrow && rectsOverlapWithMargin(box, arrow, margin)) ||
        line.some((p, i) => i > 0 && segmentIntersectsRect(line[i - 1]!, p, box, margin))
      );
    };
    return (
      box.width >= boxW &&
      box.height >= boxH &&
      !nodes.some((n) => rectsOverlapWithMargin(box, n, 2)) &&
      !occupiedLabelBoxes?.some((other) => rectsOverlapWithMargin(box, other, 2)) &&
      !blocked(clampedPoints) &&
      !otherEdgePolylines?.some(blocked)
    );
  };
  // Prefer either side of the stem at the original anchor.
  if (closestVertical && closest && Math.abs(closest.p1.y - closest.p0.y) >= boxH + 8) {
    const besideAt = (y: number) => {
      for (const side of [1, -1]) {
        const x = anchor.x + side * (boxW / 2 + 5);
        const box = clampFlowchartLabelBox({ x, y }, boxW, boxH, bounds.width, bounds.height, 2, padX);
        if (Math.abs(box.centerX - x) <= 1 && canPlaceBeside(box)) return box;
      }
      return null;
    };
    const beside = besideAt(anchor.y);
    if (beside) return { mode: "beside_line", box: beside };

    // A halo is painted over the arrows. If it would hide another tip, try
    // one line above or below, keeping the whole label on this same stem.
    const hidesArrow = otherEdgePolylines?.some((line) => {
      const arrow = computePolylineArrowBounds(line);
      return arrow && rectsOverlapWithMargin(inlineBox, arrow, FLOWCHART_ARROW_HALO_MARGIN);
    });
    if (hidesArrow) {
      const top = Math.min(closest.p0.y, closest.p1.y) + boxH / 2;
      const bottom = Math.max(closest.p0.y, closest.p1.y) - boxH / 2;
      for (const y of [anchor.y - boxH, anchor.y + boxH]) {
        if (y < top || y > bottom) continue;
        const box = besideAt(y);
        if (box) return { mode: "beside_line", box };
      }
    }
    // When both nodes flank the stem, try the outside of either elbow
    // before letting the inline label cover a node.
    if (
      !closestIsTerminal &&
      closest.index > 0 &&
      nodes.some((node) => rectsOverlapWithMargin(inlineBox, node, FLOWCHART_LABEL_NODE_GAP))
    ) {
      const offset = Math.sign(closest.p0.y - closest.p1.y) * (boxH / 2);
      for (const y of [closest.p0.y + offset, closest.p1.y - offset]) {
        const box = besideAt(y);
        if (box) return { mode: "beside_line", box };
      }
    }
  }

  // A halo as wide as the elbow erases the connection between the stems.
  // Keep the text tucked inside the bend under its bar when possible.
  const tip = clampedPoints.at(-1);
  if (
    closest &&
    closestHorizontal &&
    closest.index === clampedPoints.length - 3 &&
    tip &&
    tip.x === closest.p1.x &&
    tip.y > closest.p1.y &&
    (inlineBox.width < boxW ||
      (inlineBox.x <= Math.min(closest.p0.x, tip.x) + 2 &&
        inlineBox.x + inlineBox.width >= Math.max(closest.p0.x, tip.x) - 2))
  ) {
    const outside = Math.sign(closest.p1.x - closest.p0.x);
    for (const side of [-outside, outside]) {
      const x = tip.x + side * (boxW / 2 + FLOWCHART_TERMINAL_ARROW_CLEARANCE);
      const y = Math.max((tip.y + closest.p1.y) / 2, closest.p1.y + boxH / 2 + (side === outside ? 0 : 2));
      const box = clampFlowchartLabelBox({ x, y }, boxW, boxH, bounds.width, bounds.height, 2, padX);
      if (Math.abs(box.centerX - tip.x) < boxW / 2 + FLOWCHART_TERMINAL_ARROW_CLEARANCE || !canPlaceBeside(box))
        continue;
      return { mode: "beside_line", box };
    }
  }

  return { mode: "inline_halo", box: inlineBox };
}

type DrawingNode = Pick<UiFlowNodeLayout, "x" | "y" | "width" | "height" | "id"> & { readonly shape: UiFlowNodeShape };

/** Resolve the same inset paths, placement order and occupied boxes for a routing candidate
 * and for the final canvas. An empty displayed label still counts as a loss when comparing routes. */
export function resolveFlowchartDrawing(
  edges: readonly UiFlowEdgeLayout[],
  nodes: readonly DrawingNode[],
  bounds: Pick<CompiledUiFlowchartLayout, "width" | "height">,
  labelAt: (edgeIndex: number) => string | undefined,
  measure: (text: string) => number,
) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const paths = edges.map((e) => {
    const points = e.points.map((pt) => clampFlowchartPoint(pt, bounds.width, bounds.height));
    const tip = points.at(-1);
    const gap = tip ? computeFlowchartArrowTipGap(tip, e.arrowDirection, byId.get(e.to)) : undefined;
    return insetFlowchartStart(insetFlowchartArrowTip(points, gap), byId.get(e.from)?.shape === "diamond");
  });
  const active = edges.flatMap((edge, idx) => {
    if (!edge.labelPoint) return [];
    const text = labelAt(edge.edgeIndex)?.trim();
    if (!text) return [];
    const anchor = clampFlowchartPoint(edge.labelPoint, bounds.width, bounds.height);
    return [{ edge, idx, text, peer: { ...anchor, width: flowchartEdgeLabelWidth(measure(text)) } }];
  });
  // Place fixed return labels first so movable labels can avoid their actual boxes.
  const occupied: ClampedFlowchartLabelBox[] = [];
  const labels = active
    .toSorted((a, b) => Number(b.edge.isBackEdge) - Number(a.edge.isBackEdge))
    .map((entry) => {
      const { edge, idx, text, peer } = entry;
      const placement = resolveFlowchartEdgeLabelPlacement(
        { ...edge, points: paths[idx]! },
        nodes,
        peer.width,
        FLOWCHART_EDGE_LABEL_HEIGHT,
        bounds,
        FLOWCHART_EDGE_LABEL_PAD_X,
        paths.filter((_, i) => i !== idx),
        active.filter((other) => other !== entry).map((other) => other.peer),
        occupied,
      );
      const { box } = placement;
      const displayed = box.width > 0 && box.height > 0 ? truncateCanvasLabelText(text, box.textMaxWidth, measure) : "";
      if (displayed) occupied.push(box);
      return { ...placement, text: displayed, truncated: displayed !== text };
    });
  return { paths, labels };
}
