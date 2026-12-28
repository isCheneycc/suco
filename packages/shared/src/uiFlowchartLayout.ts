// Pure-TypeScript deterministic layered auto-layout for Suco Generative UI `flowchart` nodes.
// Zero external dependencies, zero Node built-ins, zero DOM, zero eval / Intl (QuickJS-safe).
// Executed at compile time (Host precompilation) so the client renders precomputed coordinates directly.

import {
  UI_FLOWCHART_MAX_NODES,
  UI_FLOWCHART_MAX_EDGES,
  UI_FLOWCHART_MAX_CANVAS_WIDTH,
  UI_FLOWCHART_MAX_CANVAS_HEIGHT,
  type UiFlowDirection,
  type UiFlowNodeShape,
  type UiFlowNode,
  type UiFlowEdge,
  type UiFlowPoint,
  type UiFlowNodeLayout,
  type UiFlowEdgeLayout,
  type CompiledUiFlowchartLayout,
  FLOWCHART_CHEVRON_SIZE,
  FLOWCHART_ARROW_TIP_GAP,
  FLOWCHART_EDGE_LABEL_HEIGHT,
  FLOWCHART_EDGE_LABEL_PAD_X,
  FLOWCHART_EDGE_LABEL_MAX_WIDTH,
  FLOWCHART_LABEL_NODE_GAP,
  flowchartEdgeLabelWidth,
  flowchartLabelOverlapsNode,
  isDynamicFlowchartEdgeLabel,
  FLOWCHART_ABOVE_LINE_MIN_LENGTH,
  FLOWCHART_ABOVE_LINE_GAP,
  resolveFlowchartDrawing,
} from "./uiFlowchartGeometry.ts";
export * from "./uiFlowchartGeometry.ts";

const DEFAULT_PAD_X = 24;
const DEFAULT_PAD_Y = 24;
const DEFAULT_TB_LAYER_GAP = 48;
const DEFAULT_LR_LAYER_GAP = 56;
const DEFAULT_LR_LABELED_LAYER_GAP = 72;
const DEFAULT_TB_NODE_GAP = 28;
const DEFAULT_LR_NODE_GAP = 24;
const SNUG_PAD = 16;
const SNUG_TB_LAYER_GAP = 36;
const SNUG_LR_LAYER_GAP = 48;
const SNUG_NODE_GAP = 18;
const COMPACT_PAD = 12;
const COMPACT_LAYER_GAP = 22;
const COMPACT_NODE_GAP = 12;
const BACK_EDGE_LANE_SPACING = 20;
const OUTER_TRACK_FLOW_GAP = 10;
const OUTER_TRACK_COMPACT_FLOW_GAP = 6;
const OUTER_LABEL_NODE_GAP = 8;
const OUTER_LABEL_LR_TOP_GAP = 18;
const OUTER_LABEL_STROKE_GAP = 8;
const OUTER_LABEL_PEER_GAP = 10;
const OUTER_LABEL_CANVAS_PAD = 10;
const OUTER_LABEL_FLOW_GAP = 6;
const MIN_SIDE_PORT_PITCH = 13;
const SELF_LOOP_FIRST_OFFSET = 18;
const SELF_LOOP_STEP = 14;
const SELF_LOOP_CLEARANCE_PAD = 8;
// Reserve the tip gap (4), chevron (6) and bend/lead (5) before the target.
const COMPACT_TURN_START_CLEARANCE = 7;
const COMPACT_TURN_END_CLEARANCE = FLOWCHART_ARROW_TIP_GAP + FLOWCHART_CHEVRON_SIZE + 5;
const EDGE_LABEL_UNIT_PX = 6.4;
// Straight LR edges inset up to 4px at the source and 4px at the arrow tip;
// above_line needs >= 12px visible segment length, plus chevron + shaft clearance.
const LR_STRAIGHT_START_INSET = 4;
const LR_STRAIGHT_LABEL_SLACK = 4;
const LR_ABOVE_LINE_TOP_OFFSET = FLOWCHART_EDGE_LABEL_HEIGHT + FLOWCHART_ABOVE_LINE_GAP;
const LR_ABOVE_LINE_MIN_CENTER_Y = LR_ABOVE_LINE_TOP_OFFSET + 2;
const DIAMOND_MIN_WIDTH = 112;
const DIAMOND_MAX_WIDTH = 256;
const DIAMOND_MIN_HEIGHT = 52;
const DIAMOND_MIN_HEIGHT_SUBTITLE = 66;
const DIAMOND_MAX_HEIGHT = 136;
const DIAMOND_ASPECT = 2.2;
const DIAMOND_INSET_X = 12;
const DIAMOND_INSET_Y = 6;
const DIAMOND_LABEL_FONT_SIZE = 12;
const DIAMOND_LABEL_LINE_HEIGHT = 15;
const DIAMOND_SUBTITLE_FONT_SIZE = 10.5;
const DIAMOND_SUBTITLE_LINE_HEIGHT = 14;
const DIAMOND_LABEL_UNIT_PX = 8.2;
const DIAMOND_SUBTITLE_UNIT_PX = 6.8;
// Leave some slack for uneven word breaks when estimating the longer of two lines.
const DIAMOND_TWO_LINE_WRAP_FACTOR = 0.56;

interface UiFlowDiamondTextMetrics {
  readonly labelLineHeight: number;
  readonly subtitleLineHeight: number;
  readonly labelFontSize: number;
  readonly subtitleFontSize: number;
}

const DEFAULT_DIAMOND_METRICS: UiFlowDiamondTextMetrics = {
  labelFontSize: DIAMOND_LABEL_FONT_SIZE,
  subtitleFontSize: DIAMOND_SUBTITLE_FONT_SIZE,
  labelLineHeight: DIAMOND_LABEL_LINE_HEIGHT,
  subtitleLineHeight: DIAMOND_SUBTITLE_LINE_HEIGHT,
};

export interface UiFlowDiamondTextBox {
  readonly width: number;
  readonly height: number;
  readonly labelMaxLines: 1 | 2;
  readonly showSubtitle: boolean;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function round1(value: number): number {
  return normalizeZero(Math.round(value * 10) / 10);
}

function floor1(value: number): number {
  return normalizeZero(Math.floor(value * 10) / 10);
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/**
 * Estimates visual width units of a label string (CJK/wide code points ~1.75x ASCII) without DOM/canvas APIs.
 */
function estimateTextWidthUnits(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        units += 1.75;
        i += 1;
        continue;
      }
    }
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0x3000 && code <= 0x303f)
    ) {
      units += 1.75;
    } else if (
      code === 0x69 || // i
      code === 0x6c || // l
      code === 0x49 || // I
      code === 0x31 || // 1
      code === 0x2e || // .
      code === 0x2c || // ,
      code === 0x3a || // :
      code === 0x3b || // ;
      code === 0x21 || // !
      code === 0x7c || // |
      code === 0x20 // space
    ) {
      units += 0.55;
    } else if ((code >= 0x41 && code <= 0x5a) || code === 0x57 || code === 0x4d) {
      units += 1.05;
    } else {
      units += 0.9;
    }
  }
  return units;
}

function diamondInscribedTextWidth(width: number, height: number, contentHeight: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0;
  const paddedHeight = contentHeight + DIAMOND_INSET_Y;
  if (paddedHeight >= height) return 0;
  return floor1(Math.max(0, width * (1 - paddedHeight / height) - DIAMOND_INSET_X));
}

function sizeDiamondForBox(
  textWidth: number,
  contentHeight: number,
  minHeight: number,
): { readonly width: number; readonly height: number; readonly fits: boolean } {
  const w = Math.ceil(textWidth) + DIAMOND_INSET_X;
  const h = contentHeight + DIAMOND_INSET_Y;
  const width = clamp(Math.ceil(w + DIAMOND_ASPECT * h), DIAMOND_MIN_WIDTH, DIAMOND_MAX_WIDTH);
  const remaining = 1 - w / width;
  const rawHeight = remaining > 0 ? Math.ceil(h / remaining) : DIAMOND_MAX_HEIGHT;
  const height = clamp(rawHeight, minHeight, DIAMOND_MAX_HEIGHT);
  return { width, height, fits: remaining > 0 && rawHeight <= DIAMOND_MAX_HEIGHT };
}

/**
 * Computes the centered inscribed text box and line budget inside a rendered diamond `(width, height)`
 * using the rhombus invariant `w / W + h / H <= 1`. Prefers single-line label (+ subtitle), only wrapping
 * the label to 2 lines when it overflows 1 line, 2 lines provide strictly more capacity, and an otherwise
 * complete subtitle is not truncated. Drops the subtitle only when 1+1 has no positive geometric space.
 */
export function resolveUiFlowchartDiamondTextBox(
  width: number,
  height: number,
  label: string,
  subtitle?: string,
  metrics = DEFAULT_DIAMOND_METRICS,
): UiFlowDiamondTextBox {
  const { labelLineHeight, subtitleLineHeight, labelFontSize, subtitleFontSize } = metrics;
  const sub = subtitle?.trim() ?? "";
  const available = (h: number) => diamondInscribedTextWidth(width, height, h);
  const bothHeight = labelLineHeight + subtitleLineHeight;
  const showSubtitle = sub !== "" && available(bothHeight) > 0;
  const singleHeight = showSubtitle ? bothHeight : labelLineHeight;
  const singleWidth = available(singleHeight);
  const doubleHeight = singleHeight + labelLineHeight;
  const doubleWidth = available(doubleHeight);
  const labelPx =
    estimateTextWidthUnits(label.trim()) * DIAMOND_LABEL_UNIT_PX * (labelFontSize / DIAMOND_LABEL_FONT_SIZE);
  const subPx = showSubtitle
    ? estimateTextWidthUnits(sub) * DIAMOND_SUBTITLE_UNIT_PX * (subtitleFontSize / DIAMOND_SUBTITLE_FONT_SIZE)
    : 0;
  if (labelPx > singleWidth && doubleWidth * 2 > singleWidth && (subPx > singleWidth || subPx <= doubleWidth)) {
    return { width: doubleWidth, height: doubleHeight, labelMaxLines: 2, showSubtitle };
  }
  if (singleWidth > 0) return { width: singleWidth, height: singleHeight, labelMaxLines: 1, showSubtitle };

  // Extreme axis compression can leave less than a line. Fit the title without padding.
  const fallbackHeight = height > labelLineHeight ? labelLineHeight : height / 2;
  return {
    width: height > 0 ? floor1(width * (1 - fallbackHeight / height)) : 0,
    height: fallbackHeight,
    labelMaxLines: 1,
    showSubtitle: false,
  };
}

function estimateNodeSize(node: UiFlowNode): { readonly width: number; readonly height: number } {
  const labelUnits = estimateTextWidthUnits(node.label.trim());
  const hasSubtitle = node.subtitle !== undefined && node.subtitle.trim() !== "";
  const subUnits = hasSubtitle ? estimateTextWidthUnits(node.subtitle!.trim()) : 0;

  if (node.shape === "diamond") {
    const labelPx = labelUnits * DIAMOND_LABEL_UNIT_PX;
    const subPx = hasSubtitle ? subUnits * DIAMOND_SUBTITLE_UNIT_PX : 0;
    const singleContentH = DIAMOND_LABEL_LINE_HEIGHT + (hasSubtitle ? DIAMOND_SUBTITLE_LINE_HEIGHT : 0);
    const minHeight = hasSubtitle ? DIAMOND_MIN_HEIGHT_SUBTITLE : DIAMOND_MIN_HEIGHT;
    const single = sizeDiamondForBox(Math.max(labelPx, subPx), singleContentH, minHeight);
    if (single.fits) return { width: single.width, height: single.height };

    const maxSingleW = diamondInscribedTextWidth(DIAMOND_MAX_WIDTH, DIAMOND_MAX_HEIGHT, singleContentH);
    const twoLineContentH = singleContentH + DIAMOND_LABEL_LINE_HEIGHT;
    const maxTwoLineW = diamondInscribedTextWidth(DIAMOND_MAX_WIDTH, DIAMOND_MAX_HEIGHT, twoLineContentH);
    const subtitlePreserved = !hasSubtitle || subPx > maxSingleW || subPx <= maxTwoLineW;
    if (labelPx > maxSingleW && maxTwoLineW * 2 > maxSingleW && subtitlePreserved) {
      const twoLine = sizeDiamondForBox(
        Math.max(labelPx * DIAMOND_TWO_LINE_WRAP_FACTOR, subPx),
        twoLineContentH,
        minHeight,
      );
      return { width: twoLine.width, height: twoLine.height };
    }
    return { width: single.width, height: single.height };
  }

  const isPill = node.shape === "pill";
  const hPad = isPill ? 32 : 28;
  const rawWidth = Math.ceil(Math.max(labelUnits * 8.2, subUnits * 6.8) + hPad);
  const width = clamp(rawWidth, 96, 200);
  const height = isPill ? (hasSubtitle ? 52 : 38) : hasSubtitle ? 58 : 44;
  return { width, height };
}

function requiredLrGap(textWidth: number): number {
  const boxWidth = flowchartEdgeLabelWidth(textWidth);
  const endpointMin =
    LR_STRAIGHT_START_INSET +
    FLOWCHART_ARROW_TIP_GAP +
    Math.max(FLOWCHART_ABOVE_LINE_MIN_LENGTH, FLOWCHART_CHEVRON_SIZE + 3);
  return Math.max(endpointMin, boxWidth + FLOWCHART_LABEL_NODE_GAP * 2) + LR_STRAIGHT_LABEL_SLACK;
}

interface InternalEdge {
  readonly edgeIndex: number;
  readonly fromIdx: number;
  readonly toIdx: number;
  readonly from: string;
  readonly to: string;
  // Only static labels can be budgeted before rendering.
  readonly straightGap?: number;
  readonly staticLabel?: string;
  readonly labelWidth: number;
  isBackEdge: boolean;
}

/**
 * Marks cycle-forming back edges using deterministic DFS so the remaining graph is guaranteed acyclic.
 * Explores natural source nodes (in-degree 0) before other nodes to preserve intuitive flow direction.
 */
function classifyBackEdges(nodeCount: number, internalEdges: InternalEdge[]): void {
  const outEdges: InternalEdge[][] = Array.from({ length: nodeCount }, () => []);
  const inDegree = new Int32Array(nodeCount);

  for (const edge of internalEdges) {
    if (edge.fromIdx === edge.toIdx) {
      edge.isBackEdge = true;
      continue;
    }
    outEdges[edge.fromIdx]!.push(edge);
    inDegree[edge.toIdx] = (inDegree[edge.toIdx] ?? 0) + 1;
  }

  // 0 = unvisited, 1 = on recursion stack, 2 = finished
  const state = new Uint8Array(nodeCount);

  const visit = (startIdx: number) => {
    const stack: { node: number; nextEdge: number }[] = [{ node: startIdx, nextEdge: 0 }];
    state[startIdx] = 1;

    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const edges = outEdges[top.node]!;
      if (top.nextEdge < edges.length) {
        const edge = edges[top.nextEdge]!;
        top.nextEdge += 1;
        const target = edge.toIdx;
        if (state[target] === 1) {
          edge.isBackEdge = true;
        } else if (state[target] === 0) {
          state[target] = 1;
          stack.push({ node: target, nextEdge: 0 });
        }
      } else {
        state[top.node] = 2;
        stack.pop();
      }
    }
  };

  for (let i = 0; i < nodeCount; i++) {
    if (inDegree[i] === 0 && state[i] === 0) visit(i);
  }
  for (let i = 0; i < nodeCount; i++) {
    if (state[i] === 0) visit(i);
  }
}

/**
 * Longest-path layer assignment on the acyclic DAG, followed by pulling pure source nodes
 * closer to their earliest consumer to avoid unnecessarily stretched incoming arrows.
 */
function assignLayers(nodeCount: number, internalEdges: readonly InternalEdge[]): number[][] {
  const dagOut: number[][] = Array.from({ length: nodeCount }, () => []);
  const dagInDegree = new Int32Array(nodeCount);

  for (const edge of internalEdges) {
    if (edge.isBackEdge) continue;
    dagOut[edge.fromIdx]!.push(edge.toIdx);
    dagInDegree[edge.toIdx] = (dagInDegree[edge.toIdx] ?? 0) + 1;
  }

  const remainingIn = Int32Array.from(dagInDegree);
  const queue: number[] = [];
  for (let i = 0; i < nodeCount; i++) {
    if (remainingIn[i] === 0) queue.push(i);
  }

  const topo: number[] = [];
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    topo.push(u);
    for (const v of dagOut[u]!) {
      remainingIn[v] = (remainingIn[v] ?? 1) - 1;
      if (remainingIn[v] === 0) queue.push(v);
    }
  }

  const layer = new Int32Array(nodeCount);
  for (const u of topo) {
    const nextLayer = layer[u]! + 1;
    for (const v of dagOut[u]!) {
      if (nextLayer > layer[v]!) layer[v] = nextLayer;
    }
  }

  // Pull pure source nodes right above their earliest child layer so side inputs sit compactly.
  for (let i = 0; i < nodeCount; i++) {
    if (dagInDegree[i] === 0 && dagOut[i]!.length > 0) {
      let minChildLayer = Number.POSITIVE_INFINITY;
      for (const v of dagOut[i]!) {
        if (layer[v]! < minChildLayer) minChildLayer = layer[v]!;
      }
      if (Number.isFinite(minChildLayer) && minChildLayer > layer[i]! + 1) {
        layer[i] = minChildLayer - 1;
      }
    }
  }

  let maxLayer = 0;
  for (let i = 0; i < nodeCount; i++) {
    if (layer[i]! > maxLayer) maxLayer = layer[i]!;
  }

  const layers: number[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (let i = 0; i < nodeCount; i++) {
    layers[layer[i]!]!.push(i);
  }
  return layers;
}

/**
 * 2-round forward/backward barycenter heuristic to reduce edge crossings within each layer.
 */
function reduceCrossingsBarycenter(
  nodeCount: number,
  layers: number[][],
  internalEdges: readonly InternalEdge[],
): void {
  const preds: number[][] = Array.from({ length: nodeCount }, () => []);
  const succs: number[][] = Array.from({ length: nodeCount }, () => []);

  for (const edge of internalEdges) {
    if (edge.isBackEdge) continue;
    preds[edge.toIdx]!.push(edge.fromIdx);
    succs[edge.fromIdx]!.push(edge.toIdx);
  }

  const order = new Int32Array(nodeCount);
  const syncOrder = (l: number) => {
    const arr = layers[l]!;
    for (let i = 0; i < arr.length; i++) order[arr[i]!] = i;
  };
  for (let l = 0; l < layers.length; l++) syncOrder(l);

  const bary = new Float64Array(nodeCount);

  for (let round = 0; round < 2; round++) {
    // Forward sweep: order each layer by average position of predecessors.
    for (let l = 1; l < layers.length; l++) {
      const arr = layers[l]!;
      if (arr.length <= 1) continue;
      for (const u of arr) {
        const ps = preds[u]!;
        if (ps.length === 0) {
          bary[u] = order[u]!;
        } else {
          let sum = 0;
          for (const p of ps) sum += order[p]!;
          bary[u] = sum / ps.length;
        }
      }
      arr.sort((a, b) => bary[a]! - bary[b]! || a - b);
      syncOrder(l);
    }

    // Backward sweep: order each layer by average position of successors.
    for (let l = layers.length - 2; l >= 0; l--) {
      const arr = layers[l]!;
      if (arr.length <= 1) continue;
      for (const u of arr) {
        const ss = succs[u]!;
        if (ss.length === 0) {
          bary[u] = order[u]!;
        } else {
          let sum = 0;
          for (const s of ss) sum += order[s]!;
          bary[u] = sum / ss.length;
        }
      }
      arr.sort((a, b) => bary[a]! - bary[b]! || a - b);
      syncOrder(l);
    }
  }
}

interface PlacedNode {
  readonly id: string;
  readonly index: number;
  readonly shape: UiFlowNodeShape;
  readonly layer: number;
  order: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface SpacingSpec {
  readonly padX: number;
  readonly padY: number;
  readonly startPadExtra: number;
  readonly layerGap: number;
  readonly layerGaps?: readonly number[];
  readonly nodeGap: number;
}

interface LayerSpan {
  readonly min: number;
  readonly max: number;
}

function selfLoopClearance(count: number): number {
  if (count <= 0) return 0;
  return SELF_LOOP_FIRST_OFFSET + (count - 1) * SELF_LOOP_STEP + SELF_LOOP_CLEARANCE_PAD;
}

function placeNodes(
  direction: UiFlowDirection,
  nodes: readonly UiFlowNode[],
  sizes: readonly { readonly width: number; readonly height: number }[],
  layers: readonly (readonly number[])[],
  selfLoopCounts: readonly number[],
  spacing: SpacingSpec,
): {
  readonly placed: PlacedNode[];
  readonly layerSpans: readonly LayerSpan[];
  readonly contentWidth: number;
  readonly contentHeight: number;
} {
  const placed: PlacedNode[] = Array.from({ length: nodes.length });
  const layerSpans: LayerSpan[] = [];

  if (direction === "TB") {
    const layerWidths: number[] = [];
    const layerHeights: number[] = [];
    let maxRowWidth = 0;
    let totalHeight = 0;

    for (let l = 0; l < layers.length; l++) {
      const arr = layers[l]!;
      let rowW = 0;
      let rowH = 0;
      for (let i = 0; i < arr.length; i++) {
        const idx = arr[i]!;
        const sz = sizes[idx]!;
        rowW += sz.width + selfLoopClearance(selfLoopCounts[idx] ?? 0);
        if (i > 0) rowW += spacing.nodeGap;
        if (sz.height > rowH) rowH = sz.height;
      }
      layerWidths.push(rowW);
      layerHeights.push(rowH);
      if (rowW > maxRowWidth) maxRowWidth = rowW;
      totalHeight += rowH;
      if (l > 0) totalHeight += spacing.layerGap;
    }

    let yCursor = spacing.padY + spacing.startPadExtra;
    for (let l = 0; l < layers.length; l++) {
      const arr = layers[l]!;
      const rowW = layerWidths[l]!;
      const rowH = layerHeights[l]!;
      let xCursor = spacing.padX + (maxRowWidth - rowW) / 2;
      layerSpans.push({ min: yCursor, max: yCursor + rowH });

      for (let ord = 0; ord < arr.length; ord++) {
        const idx = arr[ord]!;
        const sz = sizes[idx]!;
        placed[idx] = {
          id: nodes[idx]!.id,
          index: idx,
          shape: nodes[idx]!.shape,
          layer: l,
          order: ord,
          x: xCursor,
          y: yCursor + (rowH - sz.height) / 2,
          width: sz.width,
          height: sz.height,
        };
        xCursor += sz.width + selfLoopClearance(selfLoopCounts[idx] ?? 0) + spacing.nodeGap;
      }
      yCursor += rowH + spacing.layerGap;
    }

    return {
      placed,
      layerSpans,
      contentWidth: spacing.padX * 2 + maxRowWidth,
      contentHeight: spacing.padY * 2 + spacing.startPadExtra + totalHeight,
    };
  }

  // "LR"
  const layerWidths: number[] = [];
  const layerHeights: number[] = [];
  let maxColHeight = 0;
  let totalWidth = 0;

  for (let l = 0; l < layers.length; l++) {
    const arr = layers[l]!;
    let colW = 0;
    let colH = 0;
    for (let i = 0; i < arr.length; i++) {
      const idx = arr[i]!;
      const sz = sizes[idx]!;
      colH += sz.height + selfLoopClearance(selfLoopCounts[idx] ?? 0);
      if (i > 0) colH += spacing.nodeGap;
      if (sz.width > colW) colW = sz.width;
    }
    layerWidths.push(colW);
    layerHeights.push(colH);
    if (colH > maxColHeight) maxColHeight = colH;
    totalWidth += colW;
    if (l > 0) totalWidth += spacing.layerGaps?.[l - 1] ?? spacing.layerGap;
  }

  let xCursor = spacing.padX + spacing.startPadExtra;
  for (let l = 0; l < layers.length; l++) {
    const arr = layers[l]!;
    const colW = layerWidths[l]!;
    const colH = layerHeights[l]!;
    let yCursor = spacing.padY + (maxColHeight - colH) / 2;
    layerSpans.push({ min: xCursor, max: xCursor + colW });

    for (let ord = 0; ord < arr.length; ord++) {
      const idx = arr[ord]!;
      const sz = sizes[idx]!;
      placed[idx] = {
        id: nodes[idx]!.id,
        index: idx,
        shape: nodes[idx]!.shape,
        layer: l,
        order: ord,
        x: xCursor + (colW - sz.width) / 2,
        y: yCursor,
        width: sz.width,
        height: sz.height,
      };
      yCursor += sz.height + selfLoopClearance(selfLoopCounts[idx] ?? 0) + spacing.nodeGap;
    }
    xCursor += colW + (spacing.layerGaps?.[l] ?? spacing.layerGap);
  }

  return {
    placed,
    layerSpans,
    contentWidth: spacing.padX * 2 + spacing.startPadExtra + totalWidth,
    contentHeight: spacing.padY * 2 + maxColHeight,
  };
}

function portPosition(start: number, size: number, slot: number, total: number, shape?: UiFlowNodeShape): number {
  if (total <= 1) return start + size / 2;
  if (shape === "diamond") {
    return start + size * (0.32 + 0.36 * (slot / (total - 1)));
  }
  return start + size * (0.2 + 0.6 * (slot / (total - 1)));
}

function nodeBottomY(node: PlacedNode, px: number): number {
  if (node.shape !== "diamond" || node.width <= 0) return node.y + node.height;
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  const ratio = clamp(Math.abs(px - cx) / (node.width / 2), 0, 1);
  return cy + (node.height / 2) * (1 - ratio);
}

function nodeTopY(node: PlacedNode, px: number): number {
  if (node.shape !== "diamond" || node.width <= 0) return node.y;
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  const ratio = clamp(Math.abs(px - cx) / (node.width / 2), 0, 1);
  return cy - (node.height / 2) * (1 - ratio);
}

function nodeRightX(node: PlacedNode, py: number): number {
  if (node.shape !== "diamond" || node.height <= 0) return node.x + node.width;
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  const ratio = clamp(Math.abs(py - cy) / (node.height / 2), 0, 1);
  return cx + (node.width / 2) * (1 - ratio);
}

function nodeLeftX(node: PlacedNode, py: number): number {
  if (node.shape !== "diamond" || node.height <= 0) return node.x;
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;
  const ratio = clamp(Math.abs(py - cy) / (node.height / 2), 0, 1);
  return cx - (node.width / 2) * (1 - ratio);
}

function sidePortBounds(node: PlacedNode, tb: boolean): { readonly start: number; readonly span: number } {
  const alongStart = tb ? node.y : node.x;
  const alongSize = tb ? node.height : node.width;
  if (node.shape === "diamond" || (node.shape === "pill" && tb)) {
    return { start: alongStart + alongSize / 2, span: 0 };
  }
  const inset = node.shape === "pill" ? Math.min(node.width, node.height) / 2 : alongSize * 0.2;
  const span = Math.max(0, alongSize - inset * 2);
  return { start: alongStart + (alongSize - span) / 2, span };
}

function sidePortAtPos(node: PlacedNode, slot: number, total: number, tb: boolean): number {
  const { start, span } = sidePortBounds(node, tb);
  if (total <= 1 || span <= 0) return start + span / 2;
  return start + span * (slot / (total - 1));
}

function bandOffset(start: number, end: number, slot: number, total: number): number {
  const span = end - start;
  if (span <= 0) return start;
  const ratio = total <= 1 ? 0.5 : 0.22 + 0.56 * (slot / (total - 1));
  return start + span * ratio;
}

interface FlowTurn {
  readonly start: number;
  readonly end: number;
  readonly outerEntry: boolean;
  readonly preferEndClearance: boolean;
  at: number;
}

// Route across a whole layer gap at once. For parallel branches the outer stem
// turns first, so its bar doesn't cut through the next stem. Disjoint spans
// share a track, keeping opposite sides of a fork symmetric.
function placeTurns(turns: FlowTurn[], start: number, end: number, hasReturnLanes: boolean): void {
  turns.sort((a, b) => {
    // Turn outward before the other lane comes back in, separating opposing turns.
    if (a.outerEntry !== b.outerEntry) return a.outerEntry ? 1 : -1;
    const left = a.end < a.start;
    const otherLeft = b.end < b.start;
    if (left !== otherLeft) return left ? -1 : 1;
    return left ? a.start - b.start : b.start - a.start;
  });
  const overlaps = (a: FlowTurn, b: FlowTurn) =>
    Math.max(a.start, a.end) + 2 >= Math.min(b.start, b.end) &&
    Math.max(b.start, b.end) + 2 >= Math.min(a.start, a.end);
  const mid = (start + end) / 2;
  const compactAt = Math.min(mid, Math.max(start + COMPACT_TURN_START_CLEARANCE, end - COMPACT_TURN_END_CLEARANCE));
  const tracks: FlowTurn[][] = [];
  for (const turn of turns) {
    if (!turns.some((other) => other !== turn && overlaps(turn, other))) {
      turn.at = !hasReturnLanes && turn.preferEndClearance ? compactAt : mid;
      continue;
    }
    let track = tracks.length;
    while (track > 0 && !tracks[track - 1]!.some((other) => overlaps(turn, other))) track--;
    (tracks[track] ??= []).push(turn);
  }
  const gap = end - start;
  const first = start + Math.min(10, gap * 0.25);
  const last = end - Math.min(20, gap * 0.45);
  // Keep half a 16px inline label plus 2px clear of the adjacent stroke.
  // Use spare room for the arrow approach first, then the source bend.
  const intervals = tracks.length - 1;
  const spare = Math.max(0, last - first - 10 * intervals);
  const targetInset = Math.min(5, spare);
  const sourceInset = Math.min(5, spare - targetInset);
  const stride = intervals > 0 ? (last - first - sourceInset - targetInset) / intervals : 0;
  for (const [i, track] of tracks.entries()) {
    const at = intervals === 0 ? mid : first + sourceInset + stride * i;
    for (const turn of track) turn.at = at;
  }
}

// Pack return lanes into the free intervals left by all forward turns. Keep
// the arrow approach clear unless the compact gap cannot fit even 3px lanes.
function placeReturnLanes(
  turns: readonly FlowTurn[],
  start: number,
  end: number,
  count: number,
  entering: boolean,
): number[] {
  const occupied = turns.map((turn) => turn.at).toSorted((a, b) => a - b);
  const clearance = entering ? Math.min(20, Math.max(14, (end - start) * 0.45)) : 3;
  const pack = (step: number, limit: number) => {
    const lanes: number[] = [];
    let pos = start + Math.max(2, step);
    for (let i = 0; i < count; i++) {
      for (const at of occupied) {
        if (at >= pos + step) break;
        pos = Math.max(pos, at + step);
      }
      if (pos > limit) break;
      lanes.push(pos);
      pos += step;
    }
    return lanes;
  };
  for (let step = 10; step >= 3; step--) {
    const lanes = pack(step, end - clearance);
    if (lanes.length === count) return lanes;
  }
  // Dense gaps can use the full band down to the layout’s 0.1px precision.
  for (let tenths = 30; tenths > 0; tenths--) {
    const lanes = pack(tenths / 10, end - 2);
    if (lanes.length === count) return lanes;
  }
  throw new Error("Flowchart layer gap is too narrow for return lanes");
}

function lrEdgeHorizontalRoom(
  from: PlacedNode,
  to: PlacedNode,
  layerSpans: readonly LayerSpan[],
  nodeGap: number,
  scaleY: number,
): number {
  const colGap = layerSpans[to.layer]!.min - layerSpans[from.layer]!.max;
  // Under heavy vertical scaling, above_line can extend past a short node's vertical band
  // into a wider sibling's column; fall back conservatively to the column-to-column gap.
  const siblingClear =
    (Math.min(from.height, to.height) * 0.5 + nodeGap) * scaleY >= LR_ABOVE_LINE_TOP_OFFSET + FLOWCHART_LABEL_NODE_GAP;
  if (!siblingClear) return colGap;
  return Math.max(colGap, to.x - (from.x + from.width));
}

interface StructuralForks {
  readonly sideExits: ReadonlySet<number>;
  readonly bypassLanes: ReadonlyMap<number, number>;
  readonly rows: readonly (readonly PlacedNode[])[];
}

/**
 * Phase 1: Structural fork and shared-exit placement.
 * Reserves side exits before assigning ordinary forward slots. Only moves a layer
 * when the whole fork is known so unrelated siblings keep their crossing order.
 */
function placeStructuralForks(
  tb: boolean,
  placed: readonly PlacedNode[],
  incoming: readonly InternalEdge[][],
  outgoing: readonly InternalEdge[][],
  selfLoops: readonly number[],
  spacing: SpacingSpec,
): StructuralForks {
  const axis = tb ? "x" : "y";
  const size = (n: PlacedNode) => (tb ? n.width : n.height);
  const center = (n: PlacedNode) => n[axis] + size(n) / 2;
  const layers: PlacedNode[][] = [];
  for (const n of placed) (layers[n.layer] ??= []).push(n);
  const sideExits = new Set<number>();
  const bypassLanes = new Map<number, number>();
  const clearance = (e: InternalEdge) => (tb ? e.labelWidth + 18 : e.labelWidth ? 36 : 18);

  // A shortcut and the final step both reach the same exit. Keep the
  // exclusive continuation on axis even if the shared exit was listed first.
  for (const exit of placed) {
    const row = layers[exit.layer]!;
    const entries = incoming[exit.index]!;
    if (row.length > 2 || entries.length < 2 || entries.some((e) => e.isBackEdge) || selfLoops[exit.index]) continue;
    const next = row.find((n) => n !== exit);
    if (next && (outgoing[exit.index]!.length || incoming[next.index]!.length !== 1 || selfLoops[next.index])) continue;
    const first = Math.min(...entries.map((e) => placed[e.fromIdx]!.layer));
    if (first >= exit.layer - 1) continue;
    const tail = layers[exit.layer - 1]![0]!;
    if (!entries.some((e) => e.fromIdx === tail.index)) continue;
    const start = layers[first]![0]!;
    // Returning to the same spine requires a free side vertex on each end.
    if (
      !next &&
      (entries.length !== 2 || outgoing[exit.index]!.length > 1 || outgoing[exit.index]!.some((e) => e.isBackEdge))
    )
      continue;
    // A singleton chain proves reachability without relying on path length,
    // node labels, array order, or styling to distinguish the branches.
    const chain = layers.slice(first, exit.layer);
    const isolated = chain.every((layer, i) => {
      const n = layer[0]!;
      const following = chain[i + 1]?.[0] ?? next ?? exit;
      const outs = outgoing[n.index]!;
      const branches = outs.filter((e) => e.toIdx !== following.index);
      return (
        layer.length === 1 &&
        !selfLoops[n.index] &&
        outs.every((e) => !e.isBackEdge) &&
        outs.length - branches.length === 1 &&
        branches.length <= 1 &&
        branches.every((e) => e.toIdx === exit.index)
      );
    });
    if (!isolated) continue;
    const mid = center(tail);
    const reach = Math.max(...chain.map(([n]) => size(n!) / 2));
    if (!next) {
      const shortcut = entries.find((e) => e.fromIdx === start.index)!;
      sideExits.add(shortcut.edgeIndex);
      bypassLanes.set(shortcut.edgeIndex, mid + Math.max(reach, size(exit) / 2) + clearance(shortcut));
      continue;
    }
    next[axis] = mid - size(next) / 2;
    next.order = 0;
    exit.order = 1;
    const nearPort = portPosition(0, size(exit), 0, entries.length, exit.shape);
    const run = Math.max(...entries.map(clearance));
    exit[axis] = mid + Math.max(size(next) / 2 + spacing.nodeGap, reach + run - nearPort);
    for (const e of entries) sideExits.add(e.edgeIndex);
  }

  const pad = tb ? spacing.padX : spacing.padY;
  const crossLimit = (tb ? UI_FLOWCHART_MAX_CANVAS_WIDTH : UI_FLOWCHART_MAX_CANVAS_HEIGHT) - 2 * pad;
  // Without an unambiguous continuation, use opposite vertices for a
  // balanced binary decision. Place parents first so nested forks use their final center.
  for (const n of layers.flat()) {
    const outs = outgoing[n.index]!;
    if (
      n.shape !== "diamond" ||
      outs.length !== 2 ||
      selfLoops[n.index] ||
      outs.some((e) => e.isBackEdge || sideExits.has(e.edgeIndex))
    )
      continue;
    const children = outs.map((e) => placed[e.toIdx]!).toSorted((a, b) => a.order - b.order);
    const [left, right] = children;
    if (
      !left ||
      !right ||
      left === right ||
      layers[n.layer + 1]?.length !== 2 ||
      children.some(
        (child) => child.layer !== n.layer + 1 || selfLoops[child.index] || incoming[child.index]!.length !== 1,
      )
    )
      continue;
    const offset = Math.max(
      size(n) / 2 + Math.max(...outs.map(clearance)),
      (size(left) + size(right)) / 4 + spacing.nodeGap / 2,
    );
    // A nested decision can reuse the space beside a completed branch.
    // Keep the turn clear of its sibling and avoid scaling a deep tree.
    const row = layers[n.layer]!;
    if (row.length > 1) {
      if (row.length !== 2 || !incoming[n.index]!.some((e) => sideExits.has(e.edgeIndex))) continue;
      const sibling = row.find((other) => other !== n)!;
      if (outgoing[sibling.index]!.length || selfLoops[sibling.index]) continue;
      const room = Math.abs(center(sibling) - center(n)) - size(sibling) / 2;
      if (room < offset + OUTER_LABEL_NODE_GAP) continue;
      const lo = Math.min(center(n) - offset - size(left) / 2, ...placed.map((p) => p[axis]));
      const hi = Math.max(center(n) + offset + size(right) / 2, ...placed.map((p) => p[axis] + size(p)));
      if (hi - lo > crossLimit) continue;
    }
    left[axis] = center(n) - offset - size(left) / 2;
    right[axis] = center(n) + offset - size(right) / 2;
    for (const e of outs) sideExits.add(e.edgeIndex);
  }

  const rows = layers.map((row) => row.toSorted((a, b) => a.order - b.order));
  return { sideExits, bypassLanes, rows };
}

interface ReturnPortPlan {
  readonly mode: "flow" | "side";
  readonly side?: "near" | "far";
  readonly symmetricSkipSide: "near" | "far";
  readonly ordered: readonly InternalEdge[];
  readonly returnGaps: ReadonlySet<number>;
  readonly usesStartPadExtra: boolean;
  readonly outerReturnMinimum: number;
  readonly nearOuterMinimum: number;
  readonly usesFlowPort: (edge: InternalEdge) => boolean;
  readonly sidePortAt?: (node: PlacedNode, edge: InternalEdge) => number;
}

function countPackedOuterTracks(
  intervals: readonly { readonly start: number; readonly end: number }[],
  flowGap: number,
): number {
  const tracks: { start: number; end: number }[][] = [];
  for (const iv of intervals) {
    const free = tracks.find((track) =>
      track.every((other) => iv.end + flowGap <= other.start || other.end + flowGap <= iv.start),
    );
    if (free) free.push(iv);
    else tracks.push([iv]);
  }
  return tracks.length;
}

/**
 * Phase 2: Return-port planning.
 * Produces a small, deterministic set of return-port plans (always the flow-port baseline,
 * plus eligible near/far side-port plans). Each plan declares exact port & gap occupancy
 * so alignment and routing share one source of truth.
 */
function planReturnPortCandidates(
  tb: boolean,
  placed: readonly PlacedNode[],
  layerSpans: readonly LayerSpan[],
  rows: readonly (readonly PlacedNode[])[],
  internalEdges: readonly InternalEdge[],
  sideExits: ReadonlySet<number>,
  bypassLanes: ReadonlyMap<number, number>,
  selfLoopCounts: readonly number[],
  spacing: SpacingSpec,
): readonly ReturnPortPlan[] {
  const backEdges = internalEdges.filter((e) => e.isBackEdge && e.fromIdx !== e.toIdx);
  const flowGap = spacing.nodeGap === COMPACT_NODE_GAP ? OUTER_TRACK_COMPACT_FLOW_GAP : OUTER_TRACK_FLOW_GAP;
  const lastLayer = layerSpans.length - 1;

  const flowReturnGaps = new Set<number>();
  let flowBackToLayer0 = false;
  const flowIntervals: { start: number; end: number }[] = [];
  for (const edge of backEdges) {
    const fromL = placed[edge.fromIdx]!.layer;
    const toL = placed[edge.toIdx]!.layer;
    if (fromL < lastLayer) flowReturnGaps.add(fromL);
    if (toL === 0) flowBackToLayer0 = true;
    else flowReturnGaps.add(toL - 1);
    const a = layerSpans[fromL]!.max;
    const b = layerSpans[toL]!.min;
    const halfAlong = edge.labelWidth ? (tb ? FLOWCHART_EDGE_LABEL_HEIGHT : edge.labelWidth) / 2 : 0;
    const mid = (a + b) / 2;
    flowIntervals.push({ start: Math.min(a, b, mid - halfAlong), end: Math.max(a, b, mid + halfAlong) });
  }
  const flowPlan: ReturnPortPlan = {
    mode: "flow",
    symmetricSkipSide: "far",
    ordered: backEdges,
    returnGaps: flowReturnGaps,
    usesStartPadExtra: flowBackToLayer0,
    outerReturnMinimum: countPackedOuterTracks(flowIntervals, flowGap) * BACK_EDGE_LANE_SPACING,
    nearOuterMinimum: 0,
    usesFlowPort: () => true,
  };
  if (backEdges.length === 0) return [flowPlan];

  const crossStart = (n: PlacedNode) => (tb ? n.x : n.y);
  const crossSize = (n: PlacedNode) => (tb ? n.width : n.height);
  const center = (n: PlacedNode) => crossStart(n) + crossSize(n) / 2;
  const span = (e: InternalEdge) => placed[e.toIdx]!.layer - placed[e.fromIdx]!.layer;
  const minCross = Math.min(...placed.map(crossStart));
  const maxCross = Math.max(
    ...bypassLanes.values(),
    ...placed.map((n) => crossStart(n) + crossSize(n) + selfLoopClearance(selfLoopCounts[n.index] ?? 0)),
  );
  const midCross2 = minCross + maxCross;

  // Short returns stay inside longer ones; outgoing ports precede reversed incoming ports.
  const ordered = backEdges.toSorted(
    (a, b) => span(b) - span(a) || placed[a.toIdx]!.layer - placed[b.toIdx]!.layer || a.edgeIndex - b.edgeIndex,
  );
  const ports = placed.map((): InternalEdge[] => []);
  for (const e of ordered) {
    ports[e.fromIdx]!.push(e);
    ports[e.toIdx]!.push(e);
  }
  const touched = placed.filter((n) => ports[n.index]!.length > 0);
  const touchedSet = new Set(touched.map((n) => n.index));
  for (const node of touched) {
    const list = ports[node.index]!;
    if (sidePortBounds(node, tb).span < (list.length - 1) * MIN_SIDE_PORT_PITCH) return [flowPlan];
    ports[node.index] = [
      ...list.filter((e) => e.fromIdx === node.index),
      ...list.filter((e) => e.toIdx === node.index).toReversed(),
    ];
  }

  const minBackLayer = Math.min(...touched.map((n) => n.layer));
  const maxBackLayer = Math.max(...touched.map((n) => n.layer));
  const canReachNear = touched.every((n) => rows[n.layer]![0] === n);
  const canReachFar = touched.every((n) => rows[n.layer]!.at(-1) === n);
  let nearBusy = false;
  let farBusy = false;
  let hasSymmetricSkip = false;
  for (const n of placed) {
    if (
      selfLoopCounts[n.index]! > 0 &&
      (touchedSet.has(n.index) || (n.layer >= minBackLayer && n.layer <= maxBackLayer && rows[n.layer]!.at(-1) === n))
    ) {
      farBusy = true;
      break;
    }
  }
  for (const e of internalEdges) {
    if (e.isBackEdge || e.fromIdx === e.toIdx) continue;
    const fromL = placed[e.fromIdx]!.layer;
    const toL = placed[e.toIdx]!.layer;
    const overlapsSpan = fromL < maxBackLayer && toL > minBackLayer;
    if (bypassLanes.has(e.edgeIndex)) {
      if (fromL <= maxBackLayer && toL >= minBackLayer) farBusy = true;
    } else if (sideExits.has(e.edgeIndex)) {
      const eSide = center(placed[e.toIdx]!) > center(placed[e.fromIdx]!) ? "far" : "near";
      if (touchedSet.has(e.fromIdx) || overlapsSpan) {
        if (eSide === "far") farBusy = true;
        else nearBusy = true;
      }
    } else if (span(e) > 1 && overlapsSpan) {
      const diff = center(placed[e.fromIdx]!) + center(placed[e.toIdx]!) - midCross2;
      if (diff < -0.5) nearBusy = true;
      else if (diff > 0.5) farBusy = true;
      else hasSymmetricSkip = true;
    }
  }

  const sidePortAt = (node: PlacedNode, edge: InternalEdge) => {
    const list = ports[node.index]!;
    return sidePortAtPos(node, list.indexOf(edge), list.length, tb);
  };
  const sideIntervals = ordered.map((edge) => {
    const a = sidePortAt(placed[edge.fromIdx]!, edge);
    const b = sidePortAt(placed[edge.toIdx]!, edge);
    const halfAlong = edge.labelWidth ? (tb ? FLOWCHART_EDGE_LABEL_HEIGHT : edge.labelWidth) / 2 : 0;
    const mid = (a + b) / 2;
    return { start: Math.min(a, b, mid - halfAlong), end: Math.max(a, b, mid + halfAlong) };
  });
  const sideOuterMinimum = countPackedOuterTracks(sideIntervals, flowGap) * BACK_EDGE_LANE_SPACING;
  const emptyGaps: ReadonlySet<number> = new Set();

  const candidates: ReturnPortPlan[] = [flowPlan];
  const makeSidePlan = (side: "near" | "far", symmetricSkipSide: "near" | "far"): ReturnPortPlan => ({
    mode: "side",
    side,
    symmetricSkipSide,
    ordered,
    returnGaps: emptyGaps,
    usesStartPadExtra: false,
    outerReturnMinimum: sideOuterMinimum,
    nearOuterMinimum: side === "near" ? sideOuterMinimum : 0,
    usesFlowPort: (e) => !e.isBackEdge || e.fromIdx === e.toIdx,
    sidePortAt,
  });

  // Symmetric midpoint skips conventionally take the far side when near is free for returns,
  // but yield to the free near side when all returns are constrained to the far boundary.
  if (canReachFar && !farBusy) {
    if (!hasSymmetricSkip) {
      candidates.push(makeSidePlan("far", "far"));
    } else if (!canReachNear && !nearBusy) {
      candidates.push(makeSidePlan("far", "near"));
    }
  }
  if (canReachNear && !nearBusy) {
    candidates.push(makeSidePlan("near", "far"));
  }
  return candidates;
}

function estimateLrScaleX(
  tb: boolean,
  placed: readonly PlacedNode[],
  layerSpans: readonly LayerSpan[],
  internalEdges: readonly InternalEdge[],
  plan: ReturnPortPlan,
  contentWidth: number,
  padX: number,
): number {
  if (tb || layerSpans.length === 0) return 1;
  let estimatedLrWidth = contentWidth;
  const lastIdx = layerSpans.length - 1;
  let afterLastBackCount = 0;
  for (const edge of internalEdges) {
    if (
      edge.isBackEdge &&
      edge.fromIdx !== edge.toIdx &&
      plan.usesFlowPort(edge) &&
      placed[edge.fromIdx]!.layer === lastIdx
    ) {
      afterLastBackCount += 1;
    }
  }
  if (afterLastBackCount > 0) {
    estimatedLrWidth = Math.max(contentWidth, layerSpans[lastIdx]!.max + 10 + (afterLastBackCount - 1) * 8 + padX);
  }
  return estimatedLrWidth > UI_FLOWCHART_MAX_CANVAS_WIDTH ? UI_FLOWCHART_MAX_CANVAS_WIDTH / estimatedLrWidth : 1;
}

/**
 * Phase 3: Continuation alignment.
 * Aligns adjacent 1-out -> 1-in continuation segments along their predecessor's cross axis using
 * the active return-port plan's real port occupancy, occupied inter-layer gaps, and reserved
 * outer return-track budget so side-ported returns never falsely lock straight main-axis links
 * while wide tails never expand into outer return tracks and trigger compression.
 */
function alignContinuations(
  tb: boolean,
  placed: readonly PlacedNode[],
  layerSpans: readonly LayerSpan[],
  rows: readonly (readonly PlacedNode[])[],
  incoming: readonly InternalEdge[][],
  outgoing: readonly InternalEdge[][],
  selfLoops: readonly number[],
  sideExits: ReadonlySet<number>,
  bypassLanes: Map<number, number>,
  plan: ReturnPortPlan,
  spacing: SpacingSpec,
  effectiveScaleX: number,
): number {
  const axis = tb ? "x" : "y";
  const size = (n: PlacedNode) => (tb ? n.width : n.height);
  const center = (n: PlacedNode) => n[axis] + size(n) / 2;
  const pad = tb ? spacing.padX : spacing.padY;
  const crossLimit = (tb ? UI_FLOWCHART_MAX_CANVAS_WIDTH : UI_FLOWCHART_MAX_CANVAS_HEIGHT) - 2 * pad;
  const effectiveCrossLimit = crossLimit - plan.outerReturnMinimum;

  const crossSpanWith = (overrides?: ReadonlyMap<PlacedNode, number>) => {
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    for (const p of placed) {
      const pos = overrides?.get(p) ?? p[axis];
      if (pos < lo) lo = pos;
      const endPos = pos + size(p) + selfLoopClearance(selfLoops[p.index] ?? 0);
      if (endPos > hi) hi = endPos;
    }
    for (const lane of bypassLanes.values()) {
      if (lane < lo) lo = lane;
      if (lane > hi) hi = lane;
    }
    return { lo, span: hi - lo };
  };
  const initialCrossHeight = crossSpanWith().span + 2 * pad + plan.outerReturnMinimum;
  const effectiveScaleY =
    !tb && initialCrossHeight > UI_FLOWCHART_MAX_CANVAS_HEIGHT
      ? UI_FLOWCHART_MAX_CANVAS_HEIGHT / initialCrossHeight
      : 1;
  const ordinary = (edge: InternalEdge) =>
    !edge.isBackEdge && !sideExits.has(edge.edgeIndex) && !bypassLanes.has(edge.edgeIndex);
  const activeOut = (node: PlacedNode) => outgoing[node.index]!.filter((e) => plan.usesFlowPort(e));
  const activeIn = (node: PlacedNode) => incoming[node.index]!.filter((e) => plan.usesFlowPort(e));
  const fits = (node: PlacedNode, pos: number) => {
    const row = rows[node.layer]!;
    const i = row.indexOf(node);
    const prev = row[i - 1];
    const next = row[i + 1];
    if (prev && pos < prev[axis] + size(prev) + selfLoopClearance(selfLoops[prev.index] ?? 0) + spacing.nodeGap)
      return false;
    return !next || pos + size(node) + spacing.nodeGap <= next[axis];
  };

  // A move across an unlabelled link can also straighten the *next* condition.
  // Stage changes through the last consecutive labelled link, then apply them together.
  function alignFrom(anchor: PlacedNode): boolean {
    const target = center(anchor);
    const moves = new Map<PlacedNode, number>();
    let from = anchor;
    let needsLabel = false;
    for (;;) {
      const fromOuts = activeOut(from);
      if (fromOuts.length !== 1) return false;
      const edge = fromOuts[0]!;
      const to = placed[edge.toIdx]!;
      if (
        !ordinary(edge) ||
        to.layer !== from.layer + 1 ||
        activeIn(to).length !== 1 ||
        selfLoops[from.index] ||
        selfLoops[to.index]
      )
        return false;
      if (edge.labelWidth) {
        if (
          tb ||
          plan.returnGaps.has(from.layer) ||
          !edge.straightGap ||
          lrEdgeHorizontalRoom(from, to, layerSpans, spacing.nodeGap, effectiveScaleY) * effectiveScaleX <
            edge.straightGap
        )
          return false;
        needsLabel = true;
      }
      const pos = target - size(to) / 2;
      if (Math.abs(pos - to[axis]) < 0.01) break;
      if (!fits(to, pos)) return false;
      moves.set(to, pos);
      const outs = activeOut(to);
      if (!outs.length) break;
      if (outs.length !== 1 || !ordinary(outs[0]!)) return false;
      if (!outs[0]!.labelWidth) break;
      from = to;
    }
    if (!moves.size) return false;
    const bounds = crossSpanWith(moves);
    if (bounds.span > effectiveCrossLimit && bounds.span > crossSpanWith().span) return false;
    if (needsLabel && (pad + plan.nearOuterMinimum + target - bounds.lo) * effectiveScaleY < LR_ABOVE_LINE_MIN_CENTER_Y)
      return false;
    for (const [node, pos] of moves) node[axis] = pos;
    return true;
  }

  // A later sibling may free room for an earlier one in the same layer.
  for (const row of rows) {
    for (let pass = 0; pass < row.length; pass++) {
      let moved = false;
      for (const anchor of row) if (alignFrom(anchor)) moved = true;
      if (!moved) break;
    }
  }

  // Rebase the whole drawing, not the spine, onto its padded bounds.
  const min = Math.min(...placed.map((n) => n[axis]));
  for (const n of placed) n[axis] += pad - min;
  for (const [idx, lane] of bypassLanes) bypassLanes.set(idx, lane + pad - min);
  return (
    pad +
    Math.max(
      ...bypassLanes.values(),
      ...placed.map((n) => n[axis] + size(n) + selfLoopClearance(selfLoops[n.index] ?? 0)),
    )
  );
}

interface OuterEdge {
  readonly edgeIndex: number;
  readonly alongMin: number;
  readonly alongMax: number;
  readonly halfCross: number;
  readonly halfAlong: number;
  labelAlong: number;
}

// Side ports can cross layer centers. Also try the usable ends of their trunk.
function labelPositions(edge: OuterEdge, layers: readonly LayerSpan[], sidePorts: boolean): number[] {
  const mid = edge.labelAlong;
  const candidates = [mid];
  const inset = edge.halfAlong + OUTER_LABEL_FLOW_GAP;
  const lo = edge.alongMin + inset;
  const hi = edge.alongMax - inset;
  if (!edge.halfAlong || lo >= hi) return candidates;
  for (const span of layers) {
    if (span.max < lo || span.min > hi) continue;
    const at = clamp((span.min + span.max) / 2, lo, hi);
    if (Math.abs(at - mid) >= 0.5) candidates.push(at);
  }
  if (sidePorts) candidates.push(lo, hi);
  return candidates;
}

// Work along the flow and across it, so both TB and LR use the same clearances.
// A track can be shared when the two trunks and their labels are disjoint.
function planOuterSide(
  edges: readonly OuterEdge[],
  layers: readonly LayerSpan[],
  pad: number,
  flowGap: number,
  sideLabels?: readonly { along: number; halfAlong: number; gap: number }[],
) {
  const tracks: { edges: OuterEdge[]; distance: number }[] = [];
  const start = (e: OuterEdge) => Math.min(e.alongMin, e.labelAlong - e.halfAlong);
  const end = (e: OuterEdge) => Math.max(e.alongMax, e.labelAlong + e.halfAlong);
  for (const edge of edges) {
    const free = tracks.find((track) =>
      track.edges.every((other) => end(edge) + flowGap <= start(other) || end(other) + flowGap <= start(edge)),
    );
    if (free) free.edges.push(edge);
    else tracks.push({ edges: [edge], distance: 0 });
  }

  const bars = tracks.flatMap((track, index) =>
    track.edges.flatMap((edge) => [
      { edge, index, at: edge.alongMin },
      { edge, index, at: edge.alongMax },
    ]),
  );
  const overlapsLabel = (line: OuterEdge, center: number, half: number) =>
    half > 0 && line.alongMax >= center - half - 2 && line.alongMin <= center + half + 2;

  // Place tracks from the nodes outwards. A label needs room beside a
  // neighboring stroke, or beside the full label if their heights overlap.
  let extent = 0;
  let previousDistance = 0;
  for (const [index, track] of tracks.entries()) {
    const base = previousDistance + BACK_EDGE_LANE_SPACING;
    for (const edge of track.edges) {
      const candidates = labelPositions(edge, layers, !!sideLabels).map((at) => {
        let outerHits = 0;
        let innerHits = 0;
        let peerHits = 0;
        let distance = Math.max(base, edge.halfCross + OUTER_LABEL_NODE_GAP);
        if (sideLabels && edge.halfCross) {
          for (const label of sideLabels) {
            if (Math.abs(label.along - at) < edge.halfAlong + label.halfAlong + 2)
              distance = Math.max(distance, edge.halfCross + label.gap);
          }
        }
        for (const bar of bars) {
          if (bar.edge === edge || Math.abs(bar.at - at) > edge.halfAlong + 2) continue;
          if (bar.index > index) outerHits++;
          else innerHits++;
        }
        for (let i = 0; i < index; i++) {
          const inner = tracks[i]!;
          for (const peer of inner.edges) {
            if (overlapsLabel(edge, peer.labelAlong, peer.halfAlong)) {
              distance = Math.max(distance, inner.distance + peer.halfCross + OUTER_LABEL_STROKE_GAP);
            }
            if (overlapsLabel(peer, at, edge.halfAlong)) {
              distance = Math.max(distance, inner.distance + edge.halfCross + OUTER_LABEL_STROKE_GAP);
            }
            if (
              edge.halfAlong &&
              peer.halfAlong &&
              Math.abs(peer.labelAlong - at) < peer.halfAlong + edge.halfAlong + OUTER_LABEL_FLOW_GAP
            ) {
              peerHits++;
              distance = Math.max(distance, inner.distance + peer.halfCross + edge.halfCross + OUTER_LABEL_PEER_GAP);
            }
          }
        }
        return { at, distance, outerHits, innerHits, peerHits, offset: Math.abs(at - edge.labelAlong) };
      });
      // Prefer clear crossings, then a compact drawing, then staggered peers and the midpoint.
      const best = candidates.toSorted(
        (a, b) =>
          a.outerHits - b.outerHits ||
          round1(a.distance) - round1(b.distance) ||
          a.peerHits - b.peerHits ||
          a.innerHits - b.innerHits ||
          a.offset - b.offset,
      )[0]!;
      edge.labelAlong = best.at;
      track.distance = Math.max(track.distance, best.distance);
    }
    previousDistance = track.distance;
    const margin = Math.max(pad, ...track.edges.map((e) => e.halfCross + OUTER_LABEL_CANVAS_PAD));
    extent = Math.max(extent, track.distance + margin - pad);
  }
  const minimum = tracks.length * BACK_EDGE_LANE_SPACING;
  return { tracks, minimum, extra: extent - minimum };
}

interface RouteEdgesResult {
  readonly placed: PlacedNode[];
  readonly layerSpans: LayerSpan[];
  readonly routed: UiFlowEdgeLayout[];
  readonly totalWidth: number;
  readonly totalHeight: number;
  readonly returnGaps: ReadonlyMap<number, number>;
}

interface RoutedCandidate extends RouteEdgesResult {
  readonly outerLabelCompression: number;
  readonly plan: ReturnPortPlan;
}

interface CandidateScore {
  readonly nodeInteriorHits: number;
  readonly minScale: number;
  readonly areaScale: number;
  readonly missingLabels: number;
  readonly obscuredLabels: number;
  readonly truncatedLabels: number;
  readonly outerLabelCompression: number;
  readonly shortTerminalCount: number;
  readonly colinear: number;
  readonly totalCrossings: number;
  readonly backCrossings: number;
  readonly forwardBends: number;
  readonly totalBends: number;
  readonly crossSize: number;
  readonly flowSize: number;
  readonly backEdgeLength: number;
  readonly sideRank: number;
}

function orthogonalSegmentHitsRect(
  p0: UiFlowPoint,
  p1: UiFlowPoint,
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  margin: number,
): boolean {
  const rx1 = rect.x - margin;
  const rx2 = rect.x + rect.width + margin;
  const ry1 = rect.y - margin;
  const ry2 = rect.y + rect.height + margin;
  if (rx1 >= rx2 || ry1 >= ry2) return false;
  if (Math.abs(p0.y - p1.y) < 1e-4) {
    return p0.y > ry1 && p0.y < ry2 && Math.max(p0.x, p1.x) > rx1 && Math.min(p0.x, p1.x) < rx2;
  }
  if (Math.abs(p0.x - p1.x) < 1e-4) {
    return p0.x > rx1 && p0.x < rx2 && Math.max(p0.y, p1.y) > ry1 && Math.min(p0.y, p1.y) < ry2;
  }
  return false;
}

function scoreRoutedCandidate(
  candidate: RoutedCandidate,
  tb: boolean,
  internalEdges: readonly InternalEdge[],
): CandidateScore {
  const { placed, totalWidth, totalHeight, outerLabelCompression, plan } = candidate;
  const scaleX = totalWidth > UI_FLOWCHART_MAX_CANVAS_WIDTH ? UI_FLOWCHART_MAX_CANVAS_WIDTH / totalWidth : 1;
  const scaleY = totalHeight > UI_FLOWCHART_MAX_CANVAS_HEIGHT ? UI_FLOWCHART_MAX_CANVAS_HEIGHT / totalHeight : 1;
  const minScale = Math.min(scaleX, scaleY);
  const areaScale = scaleX * scaleY;
  const layout = finalizeLayout(candidate);
  const { nodes: scaledNodes, edges: scaledEdges } = layout;

  let nodeInteriorHits = 0;
  let shortTerminalCount = 0;
  let forwardBends = 0;
  let totalBends = 0;
  let backEdgeLength = 0;
  const segments: {
    readonly edge: UiFlowEdgeLayout;
    readonly horizontal: boolean;
    readonly fixed: number;
    readonly min: number;
    readonly max: number;
  }[] = [];

  for (const edge of scaledEdges) {
    const { points } = edge;
    const bends = Math.max(0, points.length - 2);
    totalBends += bends;
    if (!edge.isBackEdge) forwardBends += bends;
    if (points.length >= 2) {
      const a = points[points.length - 2]!;
      const b = points[points.length - 1]!;
      if (Math.hypot(b.x - a.x, b.y - a.y) < FLOWCHART_ARROW_TIP_GAP + FLOWCHART_CHEVRON_SIZE - 0.1) {
        shortTerminalCount += 1;
      }
    }
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i]!;
      const p1 = points[i + 1]!;
      if (edge.isBackEdge) backEdgeLength += Math.hypot(p1.x - p0.x, p1.y - p0.y);
      for (const n of scaledNodes) {
        if (n.id === edge.from || n.id === edge.to) continue;
        if (orthogonalSegmentHitsRect(p0, p1, n, -0.5)) nodeInteriorHits += 1;
      }
      const horizontal = Math.abs(p0.y - p1.y) < 0.05;
      const vertical = Math.abs(p0.x - p1.x) < 0.05;
      if (horizontal || vertical) {
        segments.push({
          edge,
          horizontal,
          fixed: horizontal ? p0.y : p0.x,
          min: horizontal ? Math.min(p0.x, p1.x) : Math.min(p0.y, p1.y),
          max: horizontal ? Math.max(p0.x, p1.x) : Math.max(p0.y, p1.y),
        });
      }
    }
  }

  let colinear = 0;
  let totalCrossings = 0;
  let backCrossings = 0;
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i]!;
    for (let j = i + 1; j < segments.length; j++) {
      const b = segments[j]!;
      if (a.edge === b.edge) continue;
      if (a.horizontal === b.horizontal) {
        if (Math.abs(a.fixed - b.fixed) < 0.05 && Math.max(a.min, b.min) < Math.min(a.max, b.max) - 0.05) {
          colinear += 1;
        }
      } else {
        const h = a.horizontal ? a : b;
        const v = a.horizontal ? b : a;
        if (h.min + 0.05 < v.fixed && v.fixed < h.max - 0.05 && v.min + 0.05 < h.fixed && h.fixed < v.max - 0.05) {
          totalCrossings += 1;
          if (a.edge.isBackEdge || b.edge.isBackEdge) backCrossings += 1;
        }
      }
    }
  }

  let missingLabels = 0;
  let obscuredLabels = 0;
  let truncatedLabels = 0;
  if (internalEdges.some((e) => e.staticLabel)) {
    const text = new Map(internalEdges.map((e) => [e.edgeIndex, e.staticLabel]));
    const { labels } = resolveFlowchartDrawing(
      scaledEdges,
      scaledNodes.map((node, i) => ({ ...node, shape: placed[i]!.shape })),
      layout,
      (i) => text.get(i),
      (label) => estimateTextWidthUnits(label) * EDGE_LABEL_UNIT_PX,
    );
    for (const label of labels) {
      if (!label.text || (label.truncated && label.text === "…")) missingLabels++;
      else if (flowchartLabelOverlapsNode(label.box, scaledNodes)) obscuredLabels++;
      else if (label.truncated) truncatedLabels++;
    }
  }

  return {
    nodeInteriorHits,
    minScale,
    areaScale,
    missingLabels,
    obscuredLabels,
    truncatedLabels,
    outerLabelCompression,
    shortTerminalCount,
    colinear,
    totalCrossings,
    backCrossings,
    forwardBends,
    totalBends,
    crossSize: tb ? totalWidth : totalHeight,
    flowSize: tb ? totalHeight : totalWidth,
    backEdgeLength,
    sideRank: plan.mode === "side" ? (plan.side === "far" ? 0 : 1) : 2,
  };
}

function compareTolerance(diff: number, eps = 1e-6): number {
  return Math.abs(diff) <= eps ? 0 : diff < 0 ? -1 : 1;
}

function compareCandidateScores(a: CandidateScore, b: CandidateScore): number {
  return (
    a.nodeInteriorHits - b.nodeInteriorHits ||
    a.missingLabels - b.missingLabels ||
    a.obscuredLabels - b.obscuredLabels ||
    a.truncatedLabels - b.truncatedLabels ||
    (a.minScale < 1 ? 1 : 0) - (b.minScale < 1 ? 1 : 0) ||
    compareTolerance(b.minScale - a.minScale, 1e-5) ||
    compareTolerance(b.areaScale - a.areaScale, 1e-5) ||
    compareTolerance(a.outerLabelCompression - b.outerLabelCompression, 0.05) ||
    a.shortTerminalCount - b.shortTerminalCount ||
    a.colinear - b.colinear ||
    a.totalCrossings - b.totalCrossings ||
    a.backCrossings - b.backCrossings ||
    a.forwardBends - b.forwardBends ||
    a.totalBends - b.totalBends ||
    compareTolerance(a.crossSize - b.crossSize, 0.05) ||
    compareTolerance(a.flowSize - b.flowSize, 0.05) ||
    compareTolerance(a.backEdgeLength - b.backEdgeLength, 0.5) ||
    a.sideRank - b.sideRank
  );
}

/**
 * Phase 4: Route all edges for a single concrete ReturnPortPlan on an isolated copy of placed nodes.
 */
function routeWithReturnPlan(
  direction: UiFlowDirection,
  basePlaced: readonly PlacedNode[],
  baseLayerSpans: readonly LayerSpan[],
  baseRows: readonly (readonly PlacedNode[])[],
  selfLoopCounts: readonly number[],
  internalEdges: readonly InternalEdge[],
  inEdgesByNode: readonly InternalEdge[][],
  outEdgesByNode: readonly InternalEdge[][],
  sideExits: ReadonlySet<number>,
  baseBypassLanes: ReadonlyMap<number, number>,
  plan: ReturnPortPlan,
  baseContentWidth: number,
  baseContentHeight: number,
  spacing: SpacingSpec,
): RoutedCandidate {
  const tb = direction === "TB";
  const dropStartPad = !plan.usesStartPadExtra && spacing.startPadExtra > 0 ? spacing.startPadExtra : 0;
  const placed: PlacedNode[] = basePlaced.map((n) => ({
    ...n,
    x: tb ? n.x : n.x - dropStartPad,
    y: tb ? n.y - dropStartPad : n.y,
  }));
  const layerSpans: LayerSpan[] = baseLayerSpans.map((s) => ({
    min: s.min - dropStartPad,
    max: s.max - dropStartPad,
  }));
  const rows: PlacedNode[][] = baseRows.map((row) => row.map((n) => placed[n.index]!));
  const bypassLanes = new Map<number, number>(baseBypassLanes);
  const contentWidth = tb ? baseContentWidth : baseContentWidth - dropStartPad;
  const contentHeight = tb ? baseContentHeight - dropStartPad : baseContentHeight;

  const point = (cross: number, along: number): UiFlowPoint => (tb ? { x: cross, y: along } : { x: along, y: cross });
  const crossStart = (n: PlacedNode) => (tb ? n.x : n.y);
  const crossSize = (n: PlacedNode) => (tb ? n.width : n.height);
  const center = (n: PlacedNode) => crossStart(n) + crossSize(n) / 2;

  const effectiveScaleX = estimateLrScaleX(tb, placed, layerSpans, internalEdges, plan, contentWidth, spacing.padX);
  const crossExtent = alignContinuations(
    tb,
    placed,
    layerSpans,
    rows,
    inEdgesByNode,
    outEdgesByNode,
    selfLoopCounts,
    sideExits,
    bypassLanes,
    plan,
    spacing,
    effectiveScaleX,
  );

  const span = (e: InternalEdge) => placed[e.toIdx]!.layer - placed[e.fromIdx]!.layer;
  const nearSide = (e: InternalEdge) => {
    const diff = center(placed[e.fromIdx]!) + center(placed[e.toIdx]!) - crossExtent;
    if (Math.abs(diff) <= 0.5) return plan.symmetricSkipSide === "near";
    return diff < 0;
  };
  const portOrder = (e: InternalEdge, opposite: number) => {
    if (e.isBackEdge) return crossExtent * 2;
    if (span(e) > 1) return nearSide(e) ? -span(e) : crossExtent + span(e);
    return center(placed[opposite]!);
  };
  const sortedOut = outEdgesByNode.map((outs) =>
    outs.toSorted((a, b) => portOrder(a, a.toIdx) - portOrder(b, b.toIdx) || a.edgeIndex - b.edgeIndex),
  );
  const sortedIn = inEdgesByNode.map((ins) =>
    ins.toSorted((a, b) => portOrder(a, a.fromIdx) - portOrder(b, b.fromIdx) || a.edgeIndex - b.edgeIndex),
  );

  const outSlotMap = new Map<number, { slot: number; total: number }>();
  const inSlotMap = new Map<number, { slot: number; total: number }>();
  for (let i = 0; i < placed.length; i++) {
    const outs = sortedOut[i]!.filter((e) => !sideExits.has(e.edgeIndex) && plan.usesFlowPort(e));
    for (let s = 0; s < outs.length; s++) {
      outSlotMap.set(outs[s]!.edgeIndex, { slot: s, total: outs.length });
    }
    const ins = sortedIn[i]!.filter((e) => !bypassLanes.has(e.edgeIndex) && plan.usesFlowPort(e));
    // Earlier exits travel farther out so that no later branch crosses them.
    if (ins.length > 1 && ins.every((e) => sideExits.has(e.edgeIndex))) ins.sort((a, b) => span(a) - span(b));
    for (let s = 0; s < ins.length; s++) {
      inSlotMap.set(ins[s]!.edgeIndex, { slot: s, total: ins.length });
    }
  }

  // alignContinuations already includes the self-loop and bypass clearances on the far side.
  const crossPad = tb ? spacing.padX : spacing.padY;
  const nearAnchor = crossPad;
  const farAnchor = crossExtent - crossPad;
  const isSideReturn = plan.mode === "side";

  const port = (node: PlacedNode, info: { slot: number; total: number }) =>
    portPosition(crossStart(node), crossSize(node), info.slot, info.total, node.shape);
  const turnsByGap = layerSpans.map((): FlowTurn[] => []);
  const turnInGap = (
    layer: number,
    start: number,
    end: number,
    outerEntry = false,
    preferEndClearance = false,
  ): FlowTurn => {
    const turn = { start, end, outerEntry, preferEndClearance, at: 0 };
    turnsByGap[layer]!.push(turn);
    return turn;
  };
  // Ports may slide along a flat card edge, never off its corners.
  const canAnchor = (node: PlacedNode, cross: number) => {
    const inset =
      node.shape === "diamond"
        ? crossSize(node) / 2
        : node.shape === "pill"
          ? Math.min(node.width, node.height) / 2
          : Math.min(12, crossSize(node) * 0.2);
    return Math.abs(cross - center(node)) <= crossSize(node) / 2 - inset + 1e-6;
  };
  const forward = new Map<number, { source: number; target: number; turns: FlowTurn[] }>();
  const corridors: { cross: number; first: number; last: number }[] = [];
  let nearPlaceholders = 0;
  let farPlaceholders = 0;
  const sideRoutes = new Map<number, UiFlowEdgeLayout>();
  const flowCenter = (n: PlacedNode) => (tb ? n.y + n.height / 2 : n.x + n.width / 2);
  for (const e of internalEdges) {
    if (!sideExits.has(e.edgeIndex)) continue;
    const from = placed[e.fromIdx]!;
    const to = placed[e.toIdx]!;
    const lane = bypassLanes.get(e.edgeIndex);
    const target = lane ?? port(to, inSlotMap.get(e.edgeIndex)!);
    const source = crossStart(from) + (target > center(from) ? crossSize(from) : 0);
    const along = flowCenter(from);
    const end = lane !== undefined ? flowCenter(to) : tb ? nodeTopY(to, target) : nodeLeftX(to, target);
    const points = [point(source, along), point(target, along), point(target, end)];
    if (lane !== undefined) points.push(point(crossStart(to) + crossSize(to), end));
    const labelPoint = point((source + target) / 2, along);
    sideRoutes.set(e.edgeIndex, {
      edgeIndex: e.edgeIndex,
      from: e.from,
      to: e.to,
      points,
      arrowDirection: lane !== undefined ? (tb ? "left" : "up") : tb ? "down" : "right",
      isBackEdge: false,
      ...(e.labelWidth ? { labelPoint } : {}),
    });
    corridors.push({ cross: target, first: from.layer, last: to.layer - 1 });
  }
  // Plan short routes first to keep their corridors clear.
  const ordered = internalEdges
    .filter((e) => !e.isBackEdge && e.fromIdx !== e.toIdx && !sideExits.has(e.edgeIndex))
    .toSorted((a, b) => span(a) - span(b));
  const pendingForwardOuter: { readonly edge: InternalEdge; readonly side: "near" | "far" }[] = [];
  for (const e of ordered) {
    const from = placed[e.fromIdx]!;
    const to = placed[e.toIdx]!;
    const outInfo = outSlotMap.get(e.edgeIndex)!;
    const inInfo = inSlotMap.get(e.edgeIndex)!;
    let source = port(from, outInfo);
    let target = port(to, inInfo);
    const first = from.layer;
    const last = to.layer - 1;
    const labelHalfSpan = e.labelWidth ? (tb ? e.labelWidth / 2 : 8) : 0;
    const clear = (cross: number, startGap: number, endGap: number) => {
      if (first === last) return true;
      const margin = startGap === first && endGap === last ? labelHalfSpan + 6 : 6;
      if (
        placed.some(
          (n) =>
            n.layer > first &&
            n.layer <= last &&
            cross >= crossStart(n) - margin &&
            cross <= crossStart(n) + crossSize(n) + selfLoopClearance(selfLoopCounts[n.index] ?? 0) + margin,
        )
      ) {
        return false;
      }
      if (corridors.some((c) => c.first < last && c.last > first && Math.abs(cross - c.cross) < margin)) return false;
      for (let gap = startGap; gap <= endGap; gap++) {
        if (turnsByGap[gap]!.some((t) => cross >= Math.min(t.start, t.end) && cross <= Math.max(t.start, t.end))) {
          return false;
        }
      }
      return true;
    };

    // Reserve the label's cross-axis footprint before aligning a branch.
    // The canvas measures the final text, including dynamic substitutions.
    const canContinue = (node: PlacedNode, info: { slot: number; total: number }) => {
      if (info.total === 1) return true;
      // Branches on the sloped sides of a decision should turn symmetrically.
      if (node.shape === "diamond") return false;
      const pitch = port(node, { ...info, slot: 1 }) - port(node, { ...info, slot: 0 });
      // A horizontal approach can use the same pitch as side ports when
      // aligning a single output to one of several incoming arrows.
      const required = isSideReturn && !tb && outInfo.total === 1 ? MIN_SIDE_PORT_PITCH : labelHalfSpan + 6;
      return !e.labelWidth || pitch >= required;
    };
    if (outInfo.total === 1 && canAnchor(from, target) && canContinue(to, inInfo) && clear(target, first, last)) {
      source = target;
    } else if (
      inInfo.total === 1 &&
      canAnchor(to, source) &&
      canContinue(from, outInfo) &&
      clear(source, first, last)
    ) {
      target = source;
    }

    // Snap small mismatches between two shared ports only inside a slot's
    // own third of the pitch, leaving room for adjacent stems and labels.
    const delta = Math.abs(target - source);
    if (
      first === last &&
      delta > 0 &&
      delta <= 8 &&
      outInfo.total > 1 &&
      inInfo.total > 1 &&
      canAnchor(to, source) &&
      canContinue(from, outInfo) &&
      canContinue(to, inInfo) &&
      delta * 3 <= port(to, { slot: 1, total: inInfo.total }) - port(to, { slot: 0, total: inInfo.total })
    ) {
      target = source;
    }

    // Prefer a straight run, then a single crossbar at the last or first
    // gap. Pay for an outside lane only if neither endpoint can continue.
    let lane: number;
    let isOuter = false;
    if (clear(source, first, source === target ? last : last - 1)) lane = source;
    else if (source !== target && clear(target, first + 1, last)) lane = target;
    else {
      isOuter = true;
      const side: "near" | "far" = nearSide(e) ? "near" : "far";
      lane =
        side === "near"
          ? nearAnchor - BACK_EDGE_LANE_SPACING * ++nearPlaceholders
          : farAnchor + BACK_EDGE_LANE_SPACING * ++farPlaceholders;
      pendingForwardOuter.push({ edge: e, side });
    }
    if (first < last) corridors.push({ cross: lane, first, last });
    const turns: FlowTurn[] = [];
    if (source !== lane) turns.push(turnInGap(first, source, lane));
    if (lane !== target) {
      const hasGapLabel = source === lane && e.labelWidth > 0;
      const lrSourceFlanked =
        !tb &&
        hasGapLabel &&
        rows[last]!.some((n) => {
          const midCross = (lane + target) / 2;
          const halfBand = FLOWCHART_EDGE_LABEL_HEIGHT / 2 + 2;
          return midCross + halfBand > crossStart(n) && midCross - halfBand < crossStart(n) + crossSize(n);
        });
      const preferEndClearance = !(hasGapLabel && (tb || lrSourceFlanked));
      turns.push(turnInGap(last, lane, target, isOuter && isSideReturn, preferEndClearance));
    }
    forward.set(e.edgeIndex, { source, target, turns });
  }

  // Count how many non-self-loop back-edges enter before layer 0 or exit after lastLayer for band staggering.
  const lastLayer = layerSpans.length - 1;
  let beforeFirstCount = 0;
  const interLayerBackSlots = new Map<number, number>();
  const interLayerHasEnterBack = new Set<number>();
  for (const edge of isSideReturn ? [] : plan.ordered) {
    const fromL = placed[edge.fromIdx]!.layer;
    const toL = placed[edge.toIdx]!.layer;
    if (fromL !== lastLayer) interLayerBackSlots.set(fromL, (interLayerBackSlots.get(fromL) ?? 0) + 1);
    if (toL === 0) {
      beforeFirstCount += 1;
    } else {
      interLayerBackSlots.set(toL - 1, (interLayerBackSlots.get(toL - 1) ?? 0) + 1);
      interLayerHasEnterBack.add(toL - 1);
    }
  }

  for (const [layer, turns] of turnsByGap.entries()) {
    if (!turns.length) continue;
    const start = layerSpans[layer]!.max;
    const end = layerSpans[layer + 1]!.min;
    placeTurns(turns, start, end, interLayerBackSlots.has(layer));
  }

  // Track per-node self-loop ordinal so multiple self-loops on the same node separate cleanly (S2).
  const seenSelfLoops = new Int32Array(placed.length);
  let beforeFirstUsed = 0;
  let afterLastUsed = 0;
  const returnLanes = new Map<number, number[]>();
  for (const [layer, count] of interLayerBackSlots) {
    returnLanes.set(
      layer,
      placeReturnLanes(
        turnsByGap[layer]!,
        layerSpans[layer]!.max,
        layerSpans[layer + 1]!.min,
        count,
        interLayerHasEnterBack.has(layer),
      ),
    );
  }

  const allocateGapCoord = (gapAfterLayer: number): number => {
    if (gapAfterLayer < 0) {
      const slot = beforeFirstUsed++;
      const spanMin = layerSpans[0]!.min;
      // Reserve ample straight terminal drop (24px normal, >=14px compact) so rounded corner + open V chevron + 4px
      // breathing gap never collide or detach on back-edges returning into layer 0.
      const minEntryDrop = Math.min(24, Math.max(14, spanMin - 12));
      const lo = Math.min(8, Math.max(4, spanMin * 0.2));
      const hi = Math.max(lo, spanMin - minEntryDrop);
      return bandOffset(lo, hi, slot, Math.max(1, beforeFirstCount));
    }
    if (gapAfterLayer >= lastLayer) {
      const slot = afterLastUsed++;
      const base = layerSpans[lastLayer]!.max;
      return base + 10 + slot * 8;
    }
    return returnLanes.get(gapAfterLayer)!.shift()!;
  };

  // The gap turns are fixed now. Pack forward detours and returns together.
  const outerEdge = (edge: InternalEdge, a: number, b: number): OuterEdge => ({
    edgeIndex: edge.edgeIndex,
    alongMin: Math.min(a, b),
    alongMax: Math.max(a, b),
    labelAlong: (a + b) / 2,
    halfCross: edge.labelWidth ? (tb ? edge.labelWidth : FLOWCHART_EDGE_LABEL_HEIGHT) / 2 : 0,
    halfAlong: edge.labelWidth ? (tb ? FLOWCHART_EDGE_LABEL_HEIGHT : edge.labelWidth) / 2 : 0,
  });
  const near: OuterEdge[] = [];
  const far: OuterEdge[] = [];
  for (const { edge, side } of pendingForwardOuter) {
    const [exit, entry] = forward.get(edge.edgeIndex)!.turns;
    (side === "near" ? near : far).push(outerEdge(edge, exit!.at, entry!.at));
  }
  const backEdgeCoords = new Map<number, { exitAlong: number; enterAlong: number }>();
  const returnTracks = plan.side === "near" ? near : far;
  for (const edge of plan.ordered) {
    const from = placed[edge.fromIdx]!;
    const to = placed[edge.toIdx]!;
    const exitAlong = plan.sidePortAt ? plan.sidePortAt(from, edge) : allocateGapCoord(from.layer);
    const enterAlong = plan.sidePortAt ? plan.sidePortAt(to, edge) : allocateGapCoord(to.layer - 1);
    backEdgeCoords.set(edge.edgeIndex, { exitAlong, enterAlong });
    returnTracks.push(outerEdge(edge, exitAlong, enterAlong));
  }

  // Spend only spare canvas space on labels so they never trigger node scaling.
  const flowGap = spacing.nodeGap === COMPACT_NODE_GAP ? OUTER_TRACK_COMPACT_FLOW_GAP : OUTER_TRACK_FLOW_GAP;
  // A straight link may put its label near or beyond the outermost node boundary.
  // Reserve space only where a side return actually runs beside that text.
  const sideLabels = isSideReturn
    ? ordered.flatMap((e) => {
        const route = forward.get(e.edgeIndex)!;
        if (!e.labelWidth || route.turns.length) return [];
        const from = placed[e.fromIdx]!;
        const to = placed[e.toIdx]!;
        const isNear = plan.side === "near";
        if (!tb) {
          if (!isNear) return [];
          const inset = route.source - nearAnchor;
          const gap = OUTER_LABEL_LR_TOP_GAP - Math.max(0, inset - 22);
          if (gap <= 0) return [];
          const along = (nodeRightX(from, route.source) + nodeLeftX(to, route.target)) / 2;
          return [{ along, halfAlong: e.labelWidth / 2, gap }];
        }
        const inset = isNear ? route.source - nearAnchor : farAnchor - route.source;
        const gap = e.labelWidth / 2 + OUTER_LABEL_PEER_GAP - inset;
        if (gap <= 0) return [];
        const along = (nodeBottomY(from, route.source) + nodeTopY(to, route.target)) / 2;
        return [{ along, halfAlong: FLOWCHART_EDGE_LABEL_HEIGHT / 2, gap }];
      })
    : undefined;
  const nearPlan = planOuterSide(near, layerSpans, crossPad, flowGap, returnTracks === near ? sideLabels : undefined);
  const farPlan = planOuterSide(far, layerSpans, crossPad, flowGap, returnTracks === far ? sideLabels : undefined);
  const minimum = crossExtent + nearPlan.minimum + farPlan.minimum;
  const extra = nearPlan.extra + farPlan.extra;
  const limit = tb ? UI_FLOWCHART_MAX_CANVAS_WIDTH : UI_FLOWCHART_MAX_CANVAS_HEIGHT;
  const expansion = Math.min(extra, Math.max(0, limit - minimum));
  const outerLabelCompression = Math.max(0, extra - expansion);
  const ratio = extra > 0 ? expansion / extra : 0;
  const nearFinalShift = nearPlan.minimum + nearPlan.extra * ratio;
  const resolvedOuter = new Map<number, { lane: number; labelAlong: number }>();
  for (const outerPlan of [nearPlan, farPlan]) {
    for (const [index, track] of outerPlan.tracks.entries()) {
      const base = (index + 1) * BACK_EDGE_LANE_SPACING;
      const distance = base + (track.distance - base) * ratio;
      const lane = outerPlan === nearPlan ? nearAnchor - distance : farAnchor + distance;
      for (const edge of track.edges) resolvedOuter.set(edge.edgeIndex, { lane, labelAlong: edge.labelAlong });
    }
  }
  const fullCross = minimum + expansion;
  let totalWidth = tb ? fullCross : contentWidth;
  let totalHeight = tb ? contentHeight : fullCross;

  const routed: UiFlowEdgeLayout[] = [];

  for (const edge of internalEdges) {
    const fromNode = placed[edge.fromIdx]!;
    const toNode = placed[edge.toIdx]!;

    // 1. Self-loop: compact reserved expansion + ordinal separation for multiple self-loops on the same node (S2).
    if (edge.fromIdx === edge.toIdx) {
      const loopIdx = seenSelfLoops[edge.fromIdx]!;
      seenSelfLoops[edge.fromIdx] = loopIdx + 1;
      const reach = SELF_LOOP_FIRST_OFFSET + loopIdx * SELF_LOOP_STEP;
      const spread = Math.min(0.18 + loopIdx * 0.08, 0.42);
      const labelBias = loopIdx === 0 ? 0 : loopIdx % 2 === 1 ? -0.18 : 0.18;

      if (direction === "TB") {
        const rightBound = fromNode.x + fromNode.width;
        const loopX = rightBound + reach;
        const y1 = fromNode.y + fromNode.height * (0.5 - spread);
        const y2 = fromNode.y + fromNode.height * (0.5 + spread);
        const x1 = nodeRightX(fromNode, y1);
        const x2 = nodeRightX(fromNode, y2);
        const points: UiFlowPoint[] = [
          { x: x1, y: y1 },
          { x: loopX, y: y1 },
          { x: loopX, y: y2 },
          { x: x2, y: y2 },
        ];
        const neededRight = loopX + spacing.padX;
        if (neededRight > totalWidth) totalWidth = neededRight;
        routed.push({
          edgeIndex: edge.edgeIndex,
          from: edge.from,
          to: edge.to,
          points,
          arrowDirection: "left",
          ...(edge.labelWidth ? { labelPoint: { x: loopX, y: fromNode.y + fromNode.height * (0.5 + labelBias) } } : {}),
          isBackEdge: true,
        });
      } else {
        const bottomBound = fromNode.y + fromNode.height;
        const loopY = bottomBound + reach;
        const x1 = fromNode.x + fromNode.width * (0.5 - spread);
        const x2 = fromNode.x + fromNode.width * (0.5 + spread);
        const y1 = nodeBottomY(fromNode, x1);
        const y2 = nodeBottomY(fromNode, x2);
        const points: UiFlowPoint[] = [
          { x: x1, y: y1 },
          { x: x1, y: loopY },
          { x: x2, y: loopY },
          { x: x2, y: y2 },
        ];
        const neededBottom = loopY + spacing.padY;
        if (neededBottom > totalHeight) totalHeight = neededBottom;
        routed.push({
          edgeIndex: edge.edgeIndex,
          from: edge.from,
          to: edge.to,
          points,
          arrowDirection: "up",
          ...(edge.labelWidth ? { labelPoint: { x: fromNode.x + fromNode.width * (0.5 + labelBias), y: loopY } } : {}),
          isBackEdge: true,
        });
      }
      continue;
    }

    const outInfo = outSlotMap.get(edge.edgeIndex) ?? { slot: 0, total: 1 };
    const inInfo = inSlotMap.get(edge.edgeIndex) ?? { slot: 0, total: 1 };

    // 2. Back-edge (cycle edge): direct side-port outer channel when eligible, else inter-layer gap + outer gutter.
    if (edge.isBackEdge) {
      const { exitAlong, enterAlong } = backEdgeCoords.get(edge.edgeIndex)!;
      const { lane, labelAlong } = resolvedOuter.get(edge.edgeIndex)!;
      if (isSideReturn) {
        const isNear = plan.side === "near";
        const border = tb ? (isNear ? nodeLeftX : nodeRightX) : isNear ? nodeTopY : nodeBottomY;
        routed.push({
          edgeIndex: edge.edgeIndex,
          from: edge.from,
          to: edge.to,
          points: [
            point(border(fromNode, exitAlong), exitAlong),
            point(lane, exitAlong),
            point(lane, enterAlong),
            point(border(toNode, enterAlong), enterAlong),
          ],
          arrowDirection: tb ? (isNear ? "right" : "left") : isNear ? "down" : "up",
          ...(edge.labelWidth ? { labelPoint: point(lane, labelAlong) } : {}),
          isBackEdge: true,
        });
        continue;
      }
      if (direction === "TB") {
        const sx = portPosition(fromNode.x, fromNode.width, outInfo.slot, outInfo.total, fromNode.shape);
        const sy = nodeBottomY(fromNode, sx);
        const tx = portPosition(toNode.x, toNode.width, inInfo.slot, inInfo.total, toNode.shape);
        const ty = nodeTopY(toNode, tx);
        const points: UiFlowPoint[] = [
          { x: sx, y: sy },
          { x: sx, y: exitAlong },
          { x: lane, y: exitAlong },
          { x: lane, y: enterAlong },
          { x: tx, y: enterAlong },
          { x: tx, y: ty },
        ];
        const neededBottom = exitAlong + spacing.padY;
        if (neededBottom > totalHeight) totalHeight = neededBottom;
        routed.push({
          edgeIndex: edge.edgeIndex,
          from: edge.from,
          to: edge.to,
          points,
          arrowDirection: "down",
          ...(edge.labelWidth ? { labelPoint: { x: lane, y: labelAlong } } : {}),
          isBackEdge: true,
        });
      } else {
        const sy = portPosition(fromNode.y, fromNode.height, outInfo.slot, outInfo.total, fromNode.shape);
        const sx = nodeRightX(fromNode, sy);
        const ty = portPosition(toNode.y, toNode.height, inInfo.slot, inInfo.total, toNode.shape);
        const tx = nodeLeftX(toNode, ty);
        const points: UiFlowPoint[] = [
          { x: sx, y: sy },
          { x: exitAlong, y: sy },
          { x: exitAlong, y: lane },
          { x: enterAlong, y: lane },
          { x: enterAlong, y: ty },
          { x: tx, y: ty },
        ];
        const neededRight = exitAlong + spacing.padX;
        if (neededRight > totalWidth) totalWidth = neededRight;
        routed.push({
          edgeIndex: edge.edgeIndex,
          from: edge.from,
          to: edge.to,
          points,
          arrowDirection: "right",
          ...(edge.labelWidth ? { labelPoint: { x: labelAlong, y: lane } } : {}),
          isBackEdge: true,
        });
      }
      continue;
    }

    const sideRoute = sideRoutes.get(edge.edgeIndex);
    if (sideRoute) {
      routed.push(sideRoute);
      continue;
    }
    const { source, target, turns } = forward.get(edge.edgeIndex)!;
    const [exit, entry] = turns;
    const outer = resolvedOuter.get(edge.edgeIndex);
    const begin = tb ? nodeBottomY(fromNode, source) : nodeRightX(fromNode, source);
    const end = tb ? nodeTopY(toNode, target) : nodeLeftX(toNode, target);
    const points = [point(source, begin)];
    let labelPoint = point(source, (begin + end) / 2);
    if (exit) {
      const turnCross = outer ? outer.lane : exit.end;
      points.push(point(source, exit.at), point(turnCross, exit.at));
      labelPoint = point((source + turnCross) / 2, exit.at);
      if (entry) {
        const entryCross = outer ? outer.lane : entry.start;
        points.push(point(entryCross, entry.at), point(target, entry.at));
        labelPoint = point(entryCross, outer ? outer.labelAlong : (exit.at + entry.at) / 2);
      } else if (!tb && edge.straightGap && span(edge) > 1 && Math.abs(source - target) < FLOWCHART_EDGE_LABEL_HEIGHT) {
        // A short crossbar cannot carry the label. The horizontal leg crossing
        // the skipped columns already has a clear corridor.
        const firstLonger = exit.at - begin >= end - exit.at;
        const start = firstLonger ? begin : exit.at;
        const finish = firstLonger ? exit.at : end;
        if ((finish - start) * effectiveScaleX >= edge.straightGap) {
          labelPoint = point(firstLonger ? source : target, (start + finish) / 2);
        }
      }
    }
    points.push(point(target, end));
    routed.push({
      edgeIndex: edge.edgeIndex,
      from: edge.from,
      to: edge.to,
      points,
      arrowDirection: tb ? "down" : "right",
      ...(edge.labelWidth ? { labelPoint } : {}),
      isBackEdge: false,
    });
  }

  // Translate the whole drawing together to preserve canvas padding on the near side.
  if (nearFinalShift > 0) {
    const offset = nearFinalShift;
    const axis = tb ? "x" : "y";
    for (const n of placed) n[axis] += offset;
    const shift = (p: UiFlowPoint) => ({ ...p, [axis]: p[axis] + offset });
    for (const [i, edge] of routed.entries()) {
      routed[i] = {
        ...edge,
        points: edge.points.map(shift),
        ...(edge.labelPoint ? { labelPoint: shift(edge.labelPoint) } : {}),
      };
    }
  }
  return {
    placed,
    layerSpans,
    routed,
    totalWidth,
    totalHeight,
    returnGaps: interLayerBackSlots,
    outerLabelCompression,
    plan,
  };
}

function routeEdges(
  direction: UiFlowDirection,
  placed: readonly PlacedNode[],
  layerSpans: readonly LayerSpan[],
  selfLoopCounts: readonly number[],
  internalEdges: readonly InternalEdge[],
  contentWidth: number,
  contentHeight: number,
  spacing: SpacingSpec,
): RouteEdgesResult {
  // Collect outgoing / incoming non-self-loop edges per node so forward & back-edge ports stay distinct.
  const outEdgesByNode: InternalEdge[][] = Array.from({ length: placed.length }, () => []);
  const inEdgesByNode: InternalEdge[][] = Array.from({ length: placed.length }, () => []);
  for (const edge of internalEdges) {
    if (edge.fromIdx === edge.toIdx) continue;
    outEdgesByNode[edge.fromIdx]!.push(edge);
    inEdgesByNode[edge.toIdx]!.push(edge);
  }

  const tb = direction === "TB";
  const { sideExits, bypassLanes, rows } = placeStructuralForks(
    tb,
    placed,
    inEdgesByNode,
    outEdgesByNode,
    selfLoopCounts,
    spacing,
  );
  const plans = planReturnPortCandidates(
    tb,
    placed,
    layerSpans,
    rows,
    internalEdges,
    sideExits,
    bypassLanes,
    selfLoopCounts,
    spacing,
  );

  let best: RoutedCandidate | null = null;
  let bestScore: CandidateScore | null = null;
  for (const plan of plans) {
    const candidate = routeWithReturnPlan(
      direction,
      placed,
      layerSpans,
      rows,
      selfLoopCounts,
      internalEdges,
      inEdgesByNode,
      outEdgesByNode,
      sideExits,
      bypassLanes,
      plan,
      contentWidth,
      contentHeight,
      spacing,
    );
    if (plans.length === 1) {
      best = candidate;
      break;
    }
    const score = scoreRoutedCandidate(candidate, tb, internalEdges);
    if (!best || !bestScore || compareCandidateScores(score, bestScore) < 0) {
      best = candidate;
      bestScore = score;
    }
  }

  const chosen = best!;
  return {
    placed: chosen.placed,
    layerSpans: chosen.layerSpans,
    routed: chosen.routed,
    totalWidth: chosen.totalWidth,
    totalHeight: chosen.totalHeight,
    returnGaps: chosen.returnGaps,
  };
}

// Only simple horizontal connections can yield width. A bent continuation is a
// candidate if both endpoints have a single port on this link; verify its actual
// route after allocation before accepting any reduction.
function planCompactLrGaps(
  placement: ReturnType<typeof placeNodes>,
  routing: RouteEdgesResult,
  edges: readonly InternalEdge[],
  spacing: SpacingSpec,
) {
  const { placed, layerSpans } = placement;
  const base = spacing.layerGap;
  const scaleX = Math.min(1, UI_FLOWCHART_MAX_CANVAS_WIDTH / routing.totalWidth);
  const scaleY = Math.min(1, UI_FLOWCHART_MAX_CANVAS_HEIGHT / routing.totalHeight);
  const spare = base - Math.ceil(COMPACT_LAYER_GAP / scaleX);
  if (spare <= 0) return;
  const gaps = Array<number>(layerSpans.length - 1).fill(base);
  const blocked = new Set(routing.returnGaps.keys());
  const candidates = new Set<number>();
  const pending = new Set<number>();
  const demands: { gap: number; extra: number; index: number }[] = [];
  for (const [index, edge] of edges.entries()) {
    const from = placed[edge.fromIdx]!;
    const to = placed[edge.toIdx]!;
    const gap = from.layer;
    if (to.layer !== gap + 1 || edge.isBackEdge) {
      for (let g = Math.min(gap, to.layer); g < Math.max(gap, to.layer); g++) blocked.add(g);
      continue;
    }
    const path = routing.routed[index]!;
    const straight = path.points.length === 2;
    const continuation =
      path.points.length === 4 &&
      path.arrowDirection === "right" &&
      !edges.some((other) => other !== edge && (other.fromIdx === edge.fromIdx || other.toIdx === edge.toIdx));
    if (!straight && !continuation) {
      blocked.add(gap);
      continue;
    }
    if (!edge.labelWidth) {
      candidates.add(gap);
      if (!straight) pending.add(gap);
      continue;
    }
    blocked.add(gap);
    if (!edge.straightGap) continue;
    if (straight && path.points[0]!.y * scaleY < LR_ABOVE_LINE_MIN_CENTER_Y) continue;
    const current = lrEdgeHorizontalRoom(from, to, layerSpans, spacing.nodeGap, scaleY);
    const extra = Math.ceil(edge.straightGap / scaleX - current);
    if (extra > 0) demands.push({ gap, extra, index });
  }

  // Fund complete labels, smallest shortfall first. Share the cost evenly.
  const available = [...candidates].filter((g) => !blocked.has(g)).toSorted((a, b) => a - b);
  const selected: number[] = [];
  let borrowed = 0;
  for (const { gap, extra, index } of demands.toSorted((a, b) => a.extra - b.extra || a.gap - b.gap)) {
    const cost = base + extra - gaps[gap]!;
    if (cost <= 0 || borrowed + cost > spare * available.length) continue;
    gaps[gap] = base + extra;
    selected.push(index);
    borrowed += cost;
  }
  if (!borrowed) return;
  // Avoid making affordable labels depend on a separate bend straightening.
  const straight = available.filter((g) => !pending.has(g));
  const donors = borrowed <= spare * straight.length ? straight : available;
  for (const [i, g] of donors.entries()) {
    gaps[g] = base - Math.floor(borrowed / donors.length) - (i < borrowed % donors.length ? 1 : 0);
  }
  const valid = (result: RouteEdgesResult) => {
    if (
      result.totalWidth > routing.totalWidth ||
      result.totalHeight > Math.max(UI_FLOWCHART_MAX_CANVAS_HEIGHT, routing.totalHeight)
    )
      return false;
    for (const g of result.returnGaps.keys()) if (gaps[g]! < base) return false;
    for (const [i, edge] of edges.entries()) {
      if (edge.isBackEdge) continue;
      const g = placed[edge.fromIdx]!.layer;
      if (gaps[g]! < base && result.routed[i]!.points.length !== 2) return false;
    }
    return selected.every((i) => result.routed[i]!.points.length === 2);
  };
  return { gaps, valid };
}

/**
 * Computes a deterministic, strictly bounded layered flowchart layout (`width <= 1120`, `height <= 760`).
 * Safely handles cycles via DFS back-edge detection, minimizes crossings via 2-round barycenter ordering,
 * estimates compact card dimensions, and outputs exact node boxes + orthogonal polyline edge anchors.
 */
export function layoutUiFlowchart(
  direction: UiFlowDirection,
  nodes: readonly UiFlowNode[],
  edges: readonly UiFlowEdge[],
): CompiledUiFlowchartLayout {
  if (nodes.length === 0) {
    return { width: 120, height: 80, nodes: [], edges: [] };
  }

  const boundedNodes = nodes.slice(0, UI_FLOWCHART_MAX_NODES);
  const indexById = new Map<string, number>();
  for (let i = 0; i < boundedNodes.length; i++) {
    indexById.set(boundedNodes[i]!.id, i);
  }

  const boundedEdges = edges.slice(0, UI_FLOWCHART_MAX_EDGES);
  const internalEdges: InternalEdge[] = [];
  for (let i = 0; i < boundedEdges.length; i++) {
    const e = boundedEdges[i]!;
    const fromIdx = indexById.get(e.from);
    const toIdx = indexById.get(e.to);
    if (fromIdx === undefined || toIdx === undefined) continue;
    const trimmedLabel = e.label?.trim() ?? "";
    const staticLabel = trimmedLabel && !isDynamicFlowchartEdgeLabel(trimmedLabel) ? trimmedLabel : undefined;
    const textWidth = estimateTextWidthUnits(trimmedLabel) * EDGE_LABEL_UNIT_PX;
    internalEdges.push({
      edgeIndex: i,
      fromIdx,
      toIdx,
      from: e.from,
      to: e.to,
      straightGap: staticLabel ? requiredLrGap(textWidth) : undefined,
      staticLabel,
      labelWidth: trimmedLabel
        ? Math.min(FLOWCHART_EDGE_LABEL_MAX_WIDTH, textWidth + FLOWCHART_EDGE_LABEL_PAD_X * 2)
        : 0,
      isBackEdge: false,
    });
  }

  classifyBackEdges(boundedNodes.length, internalEdges);
  const layers = assignLayers(boundedNodes.length, internalEdges);
  reduceCrossingsBarycenter(boundedNodes.length, layers, internalEdges);

  const sizes = boundedNodes.map(estimateNodeSize);
  const selfLoopCounts = Array.from<number>({ length: boundedNodes.length }).fill(0);
  for (const edge of internalEdges) {
    if (edge.fromIdx === edge.toIdx) {
      selfLoopCounts[edge.fromIdx] = (selfLoopCounts[edge.fromIdx] ?? 0) + 1;
    }
  }

  const layer0Set = new Set(layers[0] ?? []);
  let backToLayer0Count = 0;
  for (const edge of internalEdges) {
    if (edge.isBackEdge && edge.fromIdx !== edge.toIdx && layer0Set.has(edge.toIdx)) {
      backToLayer0Count += 1;
    }
  }
  const normalStartPadExtra = backToLayer0Count > 0 ? 14 + Math.min(4, backToLayer0Count - 1) * 10 : 0;
  const compactStartPadExtra = backToLayer0Count > 0 ? 12 + Math.min(3, backToLayer0Count - 1) * 8 : 0;

  const hasLrEdgeLabel = direction === "LR" && boundedEdges.some((e) => e.label !== undefined && e.label.trim() !== "");
  const defaultSpacing: SpacingSpec = {
    padX: DEFAULT_PAD_X,
    padY: DEFAULT_PAD_Y,
    startPadExtra: normalStartPadExtra,
    layerGap:
      direction === "TB" ? DEFAULT_TB_LAYER_GAP : hasLrEdgeLabel ? DEFAULT_LR_LABELED_LAYER_GAP : DEFAULT_LR_LAYER_GAP,
    nodeGap: direction === "TB" ? DEFAULT_TB_NODE_GAP : DEFAULT_LR_NODE_GAP,
  };

  function layout(spacing: SpacingSpec) {
    const placement = placeNodes(direction, boundedNodes, sizes, layers, selfLoopCounts, spacing);
    const routing = routeEdges(
      direction,
      placement.placed,
      placement.layerSpans,
      selfLoopCounts,
      internalEdges,
      placement.contentWidth,
      placement.contentHeight,
      spacing,
    );
    return {
      placement: { ...placement, placed: routing.placed, layerSpans: routing.layerSpans },
      routing,
    };
  }
  let { placement, routing } = layout(defaultSpacing);
  const overflows = () =>
    routing.totalWidth > UI_FLOWCHART_MAX_CANVAS_WIDTH || routing.totalHeight > UI_FLOWCHART_MAX_CANVAS_HEIGHT;
  if (hasLrEdgeLabel && overflows()) {
    ({ placement, routing } = layout({ ...defaultSpacing, layerGap: DEFAULT_LR_LAYER_GAP }));
  }
  if (overflows()) {
    ({ placement, routing } = layout({
      padX: SNUG_PAD,
      padY: SNUG_PAD,
      startPadExtra: normalStartPadExtra,
      layerGap: direction === "TB" ? SNUG_TB_LAYER_GAP : SNUG_LR_LAYER_GAP,
      nodeGap: SNUG_NODE_GAP,
    }));
  }
  if (overflows()) {
    const overflow = Math.max(0, routing.totalWidth - UI_FLOWCHART_MAX_CANVAS_WIDTH);
    const layerGap =
      hasLrEdgeLabel && layers.length > 1
        ? Math.max(COMPACT_LAYER_GAP, SNUG_LR_LAYER_GAP - Math.ceil(overflow / (layers.length - 1)))
        : COMPACT_LAYER_GAP;
    const compact: SpacingSpec = {
      padX: COMPACT_PAD,
      padY: COMPACT_PAD,
      startPadExtra: compactStartPadExtra,
      layerGap,
      nodeGap: COMPACT_NODE_GAP,
    };
    ({ placement, routing } = layout(compact));
    if (layerGap > COMPACT_LAYER_GAP) {
      const plan = planCompactLrGaps(placement, routing, internalEdges, compact);
      if (plan) {
        const candidate = layout({ ...compact, layerGaps: plan.gaps });
        if (plan.valid(candidate.routing)) ({ placement, routing } = candidate);
      }
    }
  }

  return finalizeLayout(routing);
}

function finalizeLayout(routing: RouteEdgesResult): CompiledUiFlowchartLayout {
  const scaleX =
    routing.totalWidth > UI_FLOWCHART_MAX_CANVAS_WIDTH ? UI_FLOWCHART_MAX_CANVAS_WIDTH / routing.totalWidth : 1;
  const scaleY =
    routing.totalHeight > UI_FLOWCHART_MAX_CANVAS_HEIGHT ? UI_FLOWCHART_MAX_CANVAS_HEIGHT / routing.totalHeight : 1;

  const finalWidth = Math.min(UI_FLOWCHART_MAX_CANVAS_WIDTH, Math.max(1, Math.ceil(routing.totalWidth * scaleX)));
  const finalHeight = Math.min(UI_FLOWCHART_MAX_CANVAS_HEIGHT, Math.max(1, Math.ceil(routing.totalHeight * scaleY)));

  const clampPoint = (p: UiFlowPoint): UiFlowPoint => ({
    x: round1(clamp(p.x * scaleX, 0, finalWidth)),
    y: round1(clamp(p.y * scaleY, 0, finalHeight)),
  });

  const finalNodes: UiFlowNodeLayout[] = routing.placed.map((n) => {
    const x = round1(clamp(n.x * scaleX, 0, Math.max(0, finalWidth - 1)));
    const y = round1(clamp(n.y * scaleY, 0, Math.max(0, finalHeight - 1)));
    let width = round1(clamp(n.width * scaleX, 1, Math.max(1, finalWidth - x)));
    let height = round1(clamp(n.height * scaleY, 1, Math.max(1, finalHeight - y)));
    if (x + width > finalWidth) width = round1(Math.max(1, Math.floor((finalWidth - x) * 10) / 10));
    if (y + height > finalHeight) height = round1(Math.max(1, Math.floor((finalHeight - y) * 10) / 10));
    return {
      id: n.id,
      x,
      y,
      width,
      height,
      layer: n.layer,
      order: n.order,
    };
  });

  const finalEdges: UiFlowEdgeLayout[] = routing.routed.map((e) => ({
    edgeIndex: e.edgeIndex,
    from: e.from,
    to: e.to,
    points: e.points.map(clampPoint),
    arrowDirection: e.arrowDirection,
    ...(e.labelPoint ? { labelPoint: clampPoint(e.labelPoint) } : {}),
    isBackEdge: e.isBackEdge,
  }));

  return {
    width: finalWidth,
    height: finalHeight,
    nodes: finalNodes,
    edges: finalEdges,
  };
}
