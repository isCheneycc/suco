// Stroke shaping specific to the static flowchart canvas renderer.
import { FLOWCHART_CHEVRON_SIZE, FLOWCHART_STRAIGHT_LEAD, type UiFlowPoint } from "@suco/shared";
export {
  UI_FLOWCHART_MAX_CANVAS_WIDTH,
  UI_FLOWCHART_MAX_CANVAS_HEIGHT,
  FLOWCHART_CHEVRON_SIZE,
  FLOWCHART_ARROW_TIP_GAP,
  FLOWCHART_EDGE_LABEL_MAX_WIDTH,
  clampFlowchartCanvasSize,
  clampFlowchartPoint,
  clampFlowchartNodeRect,
  computeFlowchartOpenChevron,
  computeFlowchartArrowTipGap,
  insetFlowchartArrowTip,
  insetFlowchartStart,
  type ClampedFlowchartLabelBox,
  clampFlowchartLabelBox,
  truncateCanvasLabelText,
  type FlowchartEdgeLabelMode,
  type FlowchartEdgeLabelPlacement,
  type FlowchartPeerLabel,
  resolveFlowchartEdgeLabelPlacement,
} from "@suco/shared";

const FLOWCHART_BEND_REACH = 16;
function endBendRoom(length: number): number {
  return Math.max(length / 2, length - FLOWCHART_STRAIGHT_LEAD);
}

/**
 * Round an orthogonal turn on the displayed path, before trimming the stroke
 * at the arrow tip. Only interior legs have to share space with a second bend.
 */
export function computeFlowchartBend(points: readonly UiFlowPoint[], index: number) {
  const prev = points[index - 1];
  const corner = points[index];
  const next = points[index + 1];
  if (!prev || !corner || !next) return null;
  const dx = prev.x - corner.x;
  const dy = prev.y - corner.y;
  const ex = next.x - corner.x;
  const ey = next.y - corner.y;
  if (dx * ex + dy * ey !== 0) return null;

  const incoming = Math.hypot(dx, dy);
  const outgoing = Math.hypot(ex, ey);
  const reach = Math.min(
    FLOWCHART_BEND_REACH,
    index === 1 ? endBendRoom(incoming) : incoming / 2,
    index === points.length - 2 ? endBendRoom(outgoing - FLOWCHART_CHEVRON_SIZE) : outgoing / 2,
  );
  // Below one point the round stroke join already covers the bend.
  if (reach < 1) return null;

  // Two mirrored cubics. Each straight meets three collinear controls
  // (zero curvature). The midpoint bisects the two inner controls, so the
  // curves share a tangent and, by reflection, the same curvature there.
  const at = (a: number, b: number) => ({
    x: corner.x + reach * (a * (dx / incoming) + b * (ex / outgoing)),
    y: corner.y + reach * (a * (dy / incoming) + b * (ey / outgoing)),
  });
  return {
    entry: at(1, 0),
    entryControl: at(7 / 8, 0),
    innerIn: at(1 / 2, 0),
    middle: at(1 / 4, 1 / 4),
    innerOut: at(0, 1 / 2),
    exitControl: at(0, 7 / 8),
    exit: at(0, 1),
  };
}

/**
 * Slightly retracts only the terminal endpoint of a polyline (`min(lineWidth * 0.6, segLen * 0.25)`)
 * so a round-capped line ends cleanly inside an open V chevron apex without protruding past the tip.
 */
export function trimPolylineForOpenChevron(points: readonly UiFlowPoint[], lineWidth = 1.25): readonly UiFlowPoint[] {
  if (points.length < 2) return points;
  const prev = points[points.length - 2]!;
  const end = points[points.length - 1]!;
  const dx = end.x - prev.x;
  const dy = end.y - prev.y;
  const segLen = Math.hypot(dx, dy);
  if (!Number.isFinite(segLen) || segLen < 1) return points;
  const safeLineWidth = Number.isFinite(lineWidth) && lineWidth > 0 ? Math.min(lineWidth, 16) : 0;
  const pullBack = Math.min(safeLineWidth * 0.6, segLen * 0.25);
  if (pullBack <= 0) return points;
  const trimmedEnd: UiFlowPoint = {
    x: end.x - (dx / segLen) * pullBack,
    y: end.y - (dy / segLen) * pullBack,
  };
  return [...points.slice(0, -1), trimmedEnd];
}
