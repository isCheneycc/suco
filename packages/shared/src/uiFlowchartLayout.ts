// Pure-TypeScript deterministic layered auto-layout for Suco Generative UI `flowchart` nodes.
// Zero external dependencies, zero Node built-ins, zero DOM, zero eval / Intl (QuickJS-safe).
// Executed at compile time (Host precompilation) so the client renders precomputed coordinates directly.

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

const ARROW_DIRECTIONS = new Set<UiFlowArrowDirection>(["up", "down", "left", "right"]);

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
const SELF_LOOP_FIRST_OFFSET = 18;
const SELF_LOOP_STEP = 14;
const SELF_LOOP_CLEARANCE_PAD = 8;

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function round1(value: number): number {
  return normalizeZero(Math.round(value * 10) / 10);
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

function estimateNodeSize(node: UiFlowNode): { readonly width: number; readonly height: number } {
  const labelUnits = estimateTextWidthUnits(node.label.trim());
  const hasSubtitle = node.subtitle !== undefined && node.subtitle.trim() !== "";
  const subUnits = hasSubtitle ? estimateTextWidthUnits(node.subtitle!.trim()) : 0;

  const isDiamond = node.shape === "diamond";
  const isPill = node.shape === "pill";
  const hPad = isDiamond ? 42 : isPill ? 32 : 28;
  const rawWidth = Math.ceil(Math.max(labelUnits * 8.2, subUnits * 6.8) + hPad);

  const minWidth = isDiamond ? 112 : 96;
  const maxWidth = isDiamond ? 210 : 200;
  const width = clamp(rawWidth, minWidth, maxWidth);

  let height: number;
  if (isDiamond) {
    height = hasSubtitle ? 66 : 52;
  } else if (isPill) {
    height = hasSubtitle ? 52 : 38;
  } else {
    height = hasSubtitle ? 58 : 44;
  }
  return { width, height };
}

interface InternalEdge {
  readonly edgeIndex: number;
  readonly fromIdx: number;
  readonly toIdx: number;
  readonly from: string;
  readonly to: string;
  readonly hasLabel: boolean;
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
  readonly order: number;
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
    if (l > 0) totalWidth += spacing.layerGap;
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
    xCursor += colW + spacing.layerGap;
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

function bandOffset(start: number, end: number, slot: number, total: number): number {
  const span = end - start;
  if (span <= 0) return start;
  const ratio = total <= 1 ? 0.5 : 0.22 + 0.56 * (slot / (total - 1));
  return start + span * ratio;
}

interface RawRoutedEdge {
  readonly edgeIndex: number;
  readonly from: string;
  readonly to: string;
  readonly points: UiFlowPoint[];
  readonly arrowDirection: UiFlowArrowDirection;
  readonly labelPoint?: UiFlowPoint;
  readonly isBackEdge: boolean;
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
): {
  readonly routed: RawRoutedEdge[];
  readonly totalWidth: number;
  readonly totalHeight: number;
} {
  // Collect outgoing / incoming non-self-loop edges per node so forward & back-edge ports stay distinct.
  const outEdgesByNode: InternalEdge[][] = Array.from({ length: placed.length }, () => []);
  const inEdgesByNode: InternalEdge[][] = Array.from({ length: placed.length }, () => []);

  for (const edge of internalEdges) {
    if (edge.fromIdx === edge.toIdx) continue;
    outEdgesByNode[edge.fromIdx]!.push(edge);
    inEdgesByNode[edge.toIdx]!.push(edge);
  }

  for (let i = 0; i < placed.length; i++) {
    outEdgesByNode[i]!.sort((a, b) => {
      // Place back-edges toward the outer side (right in TB, bottom in LR) so stems don't cross forward stems.
      if (a.isBackEdge !== b.isBackEdge) return a.isBackEdge ? 1 : -1;
      const pa = placed[a.toIdx]!;
      const pb = placed[b.toIdx]!;
      const crossDiff = direction === "TB" ? pa.x - pb.x : pa.y - pb.y;
      return crossDiff || a.edgeIndex - b.edgeIndex;
    });
    inEdgesByNode[i]!.sort((a, b) => {
      if (a.isBackEdge !== b.isBackEdge) return a.isBackEdge ? 1 : -1;
      const pa = placed[a.fromIdx]!;
      const pb = placed[b.fromIdx]!;
      const crossDiff = direction === "TB" ? pa.x - pb.x : pa.y - pb.y;
      return crossDiff || a.edgeIndex - b.edgeIndex;
    });
  }

  const outSlotMap = new Map<number, { slot: number; total: number }>();
  const inSlotMap = new Map<number, { slot: number; total: number }>();
  for (let i = 0; i < placed.length; i++) {
    const outs = outEdgesByNode[i]!;
    for (let s = 0; s < outs.length; s++) {
      outSlotMap.set(outs[s]!.edgeIndex, { slot: s, total: outs.length });
    }
    const ins = inEdgesByNode[i]!;
    for (let s = 0; s < ins.length; s++) {
      inSlotMap.set(ins[s]!.edgeIndex, { slot: s, total: ins.length });
    }
  }

  // Precompute symmetric elbow ratios for non-crossing opposite-side forks (e.g., left "Yes" & right "No" branches
  // leaving a decision diamond turn at the same mid-gap height instead of staggering unevenly).
  // Track which inter-layer gaps host a mid-gap (0.5) symmetric forward fork so back-edges in the same gap
  // never collide colinearly with the forward fork bar.
  const elbowRatioMap = new Map<number, number>();
  const gapHasMidForwardElbow = new Set<number>();
  for (let i = 0; i < placed.length; i++) {
    const fromNode = placed[i]!;
    const outs = outEdgesByNode[i]!;
    const neg: { edgeIndex: number; minC: number; maxC: number }[] = [];
    const pos: { edgeIndex: number; minC: number; maxC: number }[] = [];
    for (const edge of outs) {
      if (edge.isBackEdge || edge.fromIdx === edge.toIdx) continue;
      const toNode = placed[edge.toIdx]!;
      const outInfo = outSlotMap.get(edge.edgeIndex) ?? { slot: 0, total: 1 };
      const inInfo = inSlotMap.get(edge.edgeIndex) ?? { slot: 0, total: 1 };
      const srcC =
        direction === "TB"
          ? portPosition(fromNode.x, fromNode.width, outInfo.slot, outInfo.total, fromNode.shape)
          : portPosition(fromNode.y, fromNode.height, outInfo.slot, outInfo.total, fromNode.shape);
      const dstC =
        direction === "TB"
          ? portPosition(toNode.x, toNode.width, inInfo.slot, inInfo.total, toNode.shape)
          : portPosition(toNode.y, toNode.height, inInfo.slot, inInfo.total, toNode.shape);
      if (dstC < srcC - 1) {
        neg.push({ edgeIndex: edge.edgeIndex, minC: dstC, maxC: srcC });
      } else if (dstC > srcC + 1) {
        pos.push({ edgeIndex: edge.edgeIndex, minC: srcC, maxC: dstC });
      }
    }
    if (neg.length > 0 && pos.length > 0) {
      const maxNeg = Math.max(...neg.map((e) => e.maxC));
      const minPos = Math.min(...pos.map((e) => e.minC));
      if (maxNeg < minPos - 1) {
        for (let k = 0; k < neg.length; k++) {
          const ratio = neg.length === 1 ? 0.5 : 0.3 + 0.4 * (k / (neg.length - 1));
          elbowRatioMap.set(neg[k]!.edgeIndex, ratio);
          if (Math.abs(ratio - 0.5) < 1e-6) gapHasMidForwardElbow.add(fromNode.layer);
        }
        for (let k = 0; k < pos.length; k++) {
          const ratio = pos.length === 1 ? 0.5 : 0.3 + 0.4 * (k / (pos.length - 1));
          elbowRatioMap.set(pos[k]!.edgeIndex, ratio);
          if (Math.abs(ratio - 0.5) < 1e-6) gapHasMidForwardElbow.add(fromNode.layer);
        }
      }
    }
  }

  // Track max right/bottom bounds INCLUDING reserved self-loop clearance so outer lanes never hit self-loops.
  let maxNodeRight = 0;
  let maxNodeBottom = 0;
  for (const n of placed) {
    const right = n.x + n.width + (direction === "TB" ? selfLoopClearance(selfLoopCounts[n.index] ?? 0) : 0);
    const bottom = n.y + n.height + (direction === "LR" ? selfLoopClearance(selfLoopCounts[n.index] ?? 0) : 0);
    if (right > maxNodeRight) maxNodeRight = right;
    if (bottom > maxNodeBottom) maxNodeBottom = bottom;
  }

  let totalWidth = contentWidth;
  let totalHeight = contentHeight;
  // Single shared outer lane allocator across BOTH back-edges and detoured skip-layer edges (S2).
  let outerLane = 0;
  const nextOuterCoord = (baseMax: number): number => {
    outerLane += 1;
    return baseMax + BACK_EDGE_LANE_SPACING * outerLane;
  };

  // Track per-node self-loop ordinal so multiple self-loops on the same node separate cleanly (S2).
  const seenSelfLoops = new Int32Array(placed.length);

  // Count how many non-self-loop back-edges enter before layer 0 or exit after lastLayer for band staggering.
  const lastLayer = layerSpans.length - 1;
  let beforeFirstCount = 0;
  let afterLastCount = 0;
  const interLayerBackSlots = new Map<number, number>();
  const interLayerHasEnterBack = new Set<number>();
  for (const edge of internalEdges) {
    if (!edge.isBackEdge || edge.fromIdx === edge.toIdx) continue;
    const fromL = placed[edge.fromIdx]!.layer;
    const toL = placed[edge.toIdx]!.layer;
    if (fromL === lastLayer) afterLastCount += 1;
    else interLayerBackSlots.set(fromL, (interLayerBackSlots.get(fromL) ?? 0) + 1);
    if (toL === 0) {
      beforeFirstCount += 1;
    } else {
      interLayerBackSlots.set(toL - 1, (interLayerBackSlots.get(toL - 1) ?? 0) + 1);
      interLayerHasEnterBack.add(toL - 1);
    }
  }
  let beforeFirstUsed = 0;
  let afterLastUsed = 0;
  const interLayerBackUsed = new Map<number, number>();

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
    const totalInGap = Math.max(1, interLayerBackSlots.get(gapAfterLayer) ?? 1);
    const slot = interLayerBackUsed.get(gapAfterLayer) ?? 0;
    interLayerBackUsed.set(gapAfterLayer, slot + 1);
    const spanStart = layerSpans[gapAfterLayer]!.max;
    const spanEnd = layerSpans[gapAfterLayer + 1]!.min;
    const gap = spanEnd - spanStart;
    const hasEnter = interLayerHasEnterBack.has(gapAfterLayer);
    const fullLo = spanStart + 2.5;
    const fullHi = Math.max(fullLo, spanEnd - 2.5);
    const lo = spanStart + 3;
    const hi = hasEnter ? Math.max(lo, spanEnd - Math.min(20, Math.max(14, gap * 0.45))) : spanEnd - 3;
    // `bandOffset` uses 0.56 of `[a, b]`; require enough span to keep multi-back-edge lanes >= 3px apart.
    const minMultiBandSpan = totalInGap > 1 ? (totalInGap - 1) * 5.4 : 0;

    const spreadFull = (slotIdx: number, count: number): number => {
      if (count <= 1) return (fullLo + fullHi) / 2;
      return fullLo + (fullHi - fullLo) * (slotIdx / (count - 1));
    };

    if (gapHasMidForwardElbow.has(gapAfterLayer)) {
      // Reserve center (0.50) for the symmetric forward fork while preserving straight terminal drop for entering back-edges.
      const mid = spanStart + gap * 0.5;
      if (hasEnter) {
        const upperHi = Math.max(lo, Math.min(hi, mid - Math.min(8, gap * 0.22)));
        if (upperHi - lo >= minMultiBandSpan) {
          return bandOffset(lo, upperHi, slot, totalInGap);
        }
      }
      if (totalInGap === 1) {
        return lo + Math.max(0, hi - lo) * 0.8;
      }
      if (totalInGap % 2 === 1) {
        const effectiveSlot = slot < (totalInGap - 1) / 2 ? slot : slot + 1;
        return spreadFull(effectiveSlot, totalInGap + 1);
      }
      return spreadFull(slot, totalInGap);
    }
    if (hi - lo < minMultiBandSpan) {
      return spreadFull(slot, totalInGap);
    }
    return bandOffset(lo, hi, slot, totalInGap);
  };

  const routed: RawRoutedEdge[] = [];

  // Helper: checks whether a straight vertical/horizontal skip segment cuts through any intermediate-layer node.
  const segmentHitsIntermediateNode = (
    fromLayer: number,
    toLayer: number,
    fixedCross: number,
    margin: number,
  ): boolean => {
    const lo = Math.min(fromLayer, toLayer);
    const hi = Math.max(fromLayer, toLayer);
    for (const n of placed) {
      if (n.layer <= lo || n.layer >= hi) continue;
      if (direction === "TB") {
        if (fixedCross >= n.x - margin && fixedCross <= n.x + n.width + margin) return true;
      } else {
        if (fixedCross >= n.y - margin && fixedCross <= n.y + n.height + margin) return true;
      }
    }
    return false;
  };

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
          ...(edge.hasLabel ? { labelPoint: { x: loopX, y: fromNode.y + fromNode.height * (0.5 + labelBias) } } : {}),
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
          ...(edge.hasLabel ? { labelPoint: { x: fromNode.x + fromNode.width * (0.5 + labelBias), y: loopY } } : {}),
          isBackEdge: true,
        });
      }
      continue;
    }

    const outInfo = outSlotMap.get(edge.edgeIndex) ?? { slot: 0, total: 1 };
    const inInfo = inSlotMap.get(edge.edgeIndex) ?? { slot: 0, total: 1 };

    // 2. Back-edge (cycle edge): step into empty inter-layer gap first, then travel via shared outer gutter (S2).
    if (edge.isBackEdge) {
      if (direction === "TB") {
        const sx = portPosition(fromNode.x, fromNode.width, outInfo.slot, outInfo.total, fromNode.shape);
        const sy = nodeBottomY(fromNode, sx);
        const tx = portPosition(toNode.x, toNode.width, inInfo.slot, inInfo.total, toNode.shape);
        const ty = nodeTopY(toNode, tx);
        const exitY = allocateGapCoord(fromNode.layer);
        const enterY = allocateGapCoord(toNode.layer - 1);
        const gutterX = nextOuterCoord(maxNodeRight);
        const points: UiFlowPoint[] = [
          { x: sx, y: sy },
          { x: sx, y: exitY },
          { x: gutterX, y: exitY },
          { x: gutterX, y: enterY },
          { x: tx, y: enterY },
          { x: tx, y: ty },
        ];
        const neededRight = gutterX + spacing.padX;
        if (neededRight > totalWidth) totalWidth = neededRight;
        const neededBottom = exitY + spacing.padY;
        if (neededBottom > totalHeight) totalHeight = neededBottom;
        routed.push({
          edgeIndex: edge.edgeIndex,
          from: edge.from,
          to: edge.to,
          points,
          arrowDirection: "down",
          ...(edge.hasLabel ? { labelPoint: { x: gutterX, y: (exitY + enterY) / 2 } } : {}),
          isBackEdge: true,
        });
      } else {
        const sy = portPosition(fromNode.y, fromNode.height, outInfo.slot, outInfo.total, fromNode.shape);
        const sx = nodeRightX(fromNode, sy);
        const ty = portPosition(toNode.y, toNode.height, inInfo.slot, inInfo.total, toNode.shape);
        const tx = nodeLeftX(toNode, ty);
        const exitX = allocateGapCoord(fromNode.layer);
        const enterX = allocateGapCoord(toNode.layer - 1);
        const gutterY = nextOuterCoord(maxNodeBottom);
        const points: UiFlowPoint[] = [
          { x: sx, y: sy },
          { x: exitX, y: sy },
          { x: exitX, y: gutterY },
          { x: enterX, y: gutterY },
          { x: enterX, y: ty },
          { x: tx, y: ty },
        ];
        const neededRight = exitX + spacing.padX;
        if (neededRight > totalWidth) totalWidth = neededRight;
        const neededBottom = gutterY + spacing.padY;
        if (neededBottom > totalHeight) totalHeight = neededBottom;
        routed.push({
          edgeIndex: edge.edgeIndex,
          from: edge.from,
          to: edge.to,
          points,
          arrowDirection: "right",
          ...(edge.hasLabel ? { labelPoint: { x: (exitX + enterX) / 2, y: gutterY } } : {}),
          isBackEdge: true,
        });
      }
      continue;
    }

    // 3. Forward DAG edge
    if (direction === "TB") {
      const sx = portPosition(fromNode.x, fromNode.width, outInfo.slot, outInfo.total, fromNode.shape);
      const sy = nodeBottomY(fromNode, sx);
      const tx = portPosition(toNode.x, toNode.width, inInfo.slot, inInfo.total, toNode.shape);
      const ty = nodeTopY(toNode, tx);
      const skipsLayers = toNode.layer - fromNode.layer > 1;
      const fromGapStart = layerSpans[fromNode.layer]!.max;
      const fromGapEnd = layerSpans[fromNode.layer + 1]?.min ?? fromGapStart + spacing.layerGap;
      const toGapStart = layerSpans[toNode.layer - 1]?.max ?? ty - spacing.layerGap;
      const toGapEnd = layerSpans[toNode.layer]!.min;
      const elbowRatio =
        elbowRatioMap.get(edge.edgeIndex) ??
        (outInfo.total > 1 ? 0.3 + 0.4 * (outInfo.slot / (outInfo.total - 1)) : 0.5);

      let points: UiFlowPoint[];
      let labelPoint: UiFlowPoint;

      if (skipsLayers && segmentHitsIntermediateNode(fromNode.layer, toNode.layer, tx, 6)) {
        // Detour via shared outer right corridor to avoid crossing through intermediate-layer cards (S2).
        const corridorX = nextOuterCoord(maxNodeRight);
        const outY = fromGapStart + (fromGapEnd - fromGapStart) * 0.4;
        const inY = toGapStart + (toGapEnd - toGapStart) * 0.6;
        points = [
          { x: sx, y: sy },
          { x: sx, y: outY },
          { x: corridorX, y: outY },
          { x: corridorX, y: inY },
          { x: tx, y: inY },
          { x: tx, y: ty },
        ];
        labelPoint = { x: corridorX, y: (outY + inY) / 2 };
        const neededRight = corridorX + spacing.padX;
        if (neededRight > totalWidth) totalWidth = neededRight;
      } else if (Math.abs(sx - tx) < 1) {
        points = [
          { x: sx, y: sy },
          { x: tx, y: ty },
        ];
        labelPoint = { x: sx, y: (sy + ty) / 2 };
      } else {
        const midY = fromGapStart + (fromGapEnd - fromGapStart) * elbowRatio;
        points = [
          { x: sx, y: sy },
          { x: sx, y: midY },
          { x: tx, y: midY },
          { x: tx, y: ty },
        ];
        labelPoint = { x: (sx + tx) / 2, y: midY };
      }

      routed.push({
        edgeIndex: edge.edgeIndex,
        from: edge.from,
        to: edge.to,
        points,
        arrowDirection: "down",
        ...(edge.hasLabel ? { labelPoint } : {}),
        isBackEdge: false,
      });
    } else {
      const sy = portPosition(fromNode.y, fromNode.height, outInfo.slot, outInfo.total, fromNode.shape);
      const sx = nodeRightX(fromNode, sy);
      const ty = portPosition(toNode.y, toNode.height, inInfo.slot, inInfo.total, toNode.shape);
      const tx = nodeLeftX(toNode, ty);
      const skipsLayers = toNode.layer - fromNode.layer > 1;
      const fromGapStart = layerSpans[fromNode.layer]!.max;
      const fromGapEnd = layerSpans[fromNode.layer + 1]?.min ?? fromGapStart + spacing.layerGap;
      const toGapStart = layerSpans[toNode.layer - 1]?.max ?? tx - spacing.layerGap;
      const toGapEnd = layerSpans[toNode.layer]!.min;
      const elbowRatio =
        elbowRatioMap.get(edge.edgeIndex) ??
        (outInfo.total > 1 ? 0.3 + 0.4 * (outInfo.slot / (outInfo.total - 1)) : 0.5);

      let points: UiFlowPoint[];
      let labelPoint: UiFlowPoint;

      if (skipsLayers && segmentHitsIntermediateNode(fromNode.layer, toNode.layer, ty, 6)) {
        const corridorY = nextOuterCoord(maxNodeBottom);
        const outX = fromGapStart + (fromGapEnd - fromGapStart) * 0.4;
        const inX = toGapStart + (toGapEnd - toGapStart) * 0.6;
        points = [
          { x: sx, y: sy },
          { x: outX, y: sy },
          { x: outX, y: corridorY },
          { x: inX, y: corridorY },
          { x: inX, y: ty },
          { x: tx, y: ty },
        ];
        labelPoint = { x: (outX + inX) / 2, y: corridorY };
        const neededBottom = corridorY + spacing.padY;
        if (neededBottom > totalHeight) totalHeight = neededBottom;
      } else if (Math.abs(sy - ty) < 1) {
        points = [
          { x: sx, y: sy },
          { x: tx, y: ty },
        ];
        labelPoint = { x: (sx + tx) / 2, y: sy };
      } else {
        const midX = fromGapStart + (fromGapEnd - fromGapStart) * elbowRatio;
        points = [
          { x: sx, y: sy },
          { x: midX, y: sy },
          { x: midX, y: ty },
          { x: tx, y: ty },
        ];
        labelPoint = { x: midX, y: (sy + ty) / 2 };
      }

      routed.push({
        edgeIndex: edge.edgeIndex,
        from: edge.from,
        to: edge.to,
        points,
        arrowDirection: "right",
        ...(edge.hasLabel ? { labelPoint } : {}),
        isBackEdge: false,
      });
    }
  }

  return { routed, totalWidth, totalHeight };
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
    internalEdges.push({
      edgeIndex: i,
      fromIdx,
      toIdx,
      from: e.from,
      to: e.to,
      hasLabel: e.label !== undefined && e.label.trim() !== "",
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

  let placement = placeNodes(direction, boundedNodes, sizes, layers, selfLoopCounts, defaultSpacing);
  let routing = routeEdges(
    direction,
    placement.placed,
    placement.layerSpans,
    selfLoopCounts,
    internalEdges,
    placement.contentWidth,
    placement.contentHeight,
    defaultSpacing,
  );

  // If widened 72px labeled LR layout overflows canvas limits, try standard 56px LR gap before compact spacing.
  if (
    hasLrEdgeLabel &&
    (routing.totalWidth > UI_FLOWCHART_MAX_CANVAS_WIDTH || routing.totalHeight > UI_FLOWCHART_MAX_CANVAS_HEIGHT)
  ) {
    const standardLrSpacing: SpacingSpec = {
      ...defaultSpacing,
      layerGap: DEFAULT_LR_LAYER_GAP,
    };
    placement = placeNodes(direction, boundedNodes, sizes, layers, selfLoopCounts, standardLrSpacing);
    routing = routeEdges(
      direction,
      placement.placed,
      placement.layerSpans,
      selfLoopCounts,
      internalEdges,
      placement.contentWidth,
      placement.contentHeight,
      standardLrSpacing,
    );
  }

  // If still slightly over canvas bounds (e.g. an 8-node TB or 7-node LR cycle with layer-0 back-edge padding),
  // try a snug spacing tier (TB 36px / LR 44px) that preserves readable edge labels before falling back to 22px compact.
  if (routing.totalWidth > UI_FLOWCHART_MAX_CANVAS_WIDTH || routing.totalHeight > UI_FLOWCHART_MAX_CANVAS_HEIGHT) {
    const snugSpacing: SpacingSpec = {
      padX: SNUG_PAD,
      padY: SNUG_PAD,
      startPadExtra: normalStartPadExtra,
      layerGap: direction === "TB" ? SNUG_TB_LAYER_GAP : SNUG_LR_LAYER_GAP,
      nodeGap: SNUG_NODE_GAP,
    };
    placement = placeNodes(direction, boundedNodes, sizes, layers, selfLoopCounts, snugSpacing);
    routing = routeEdges(
      direction,
      placement.placed,
      placement.layerSpans,
      selfLoopCounts,
      internalEdges,
      placement.contentWidth,
      placement.contentHeight,
      snugSpacing,
    );
  }

  // If natural layout still overflows canvas limits, retry once with compact spacing before proportional scaling.
  if (routing.totalWidth > UI_FLOWCHART_MAX_CANVAS_WIDTH || routing.totalHeight > UI_FLOWCHART_MAX_CANVAS_HEIGHT) {
    const compactSpacing: SpacingSpec = {
      padX: COMPACT_PAD,
      padY: COMPACT_PAD,
      startPadExtra: compactStartPadExtra,
      layerGap: COMPACT_LAYER_GAP,
      nodeGap: COMPACT_NODE_GAP,
    };
    placement = placeNodes(direction, boundedNodes, sizes, layers, selfLoopCounts, compactSpacing);
    routing = routeEdges(
      direction,
      placement.placed,
      placement.layerSpans,
      selfLoopCounts,
      internalEdges,
      placement.contentWidth,
      placement.contentHeight,
      compactSpacing,
    );
  }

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

  const finalNodes: UiFlowNodeLayout[] = placement.placed.map((n) => {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isBoundedPoint(value: unknown, maxX: number, maxY: number): value is UiFlowPoint {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2) return false;
  const x = Object.hasOwn(value, "x") ? value.x : undefined;
  const y = Object.hasOwn(value, "y") ? value.y : undefined;
  return (
    typeof x === "number" &&
    typeof y === "number" &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= 0 &&
    x <= maxX &&
    y >= 0 &&
    y <= maxY
  );
}

/**
 * Strict structural validator for inbound wire `CompiledUiFlowchartLayout` payloads.
 * Verifies finite bounded coordinates (`width <= 1120`, `height <= 760`) and exact 1:1 alignment with `nodes`/`edges`.
 */
export function isValidUiFlowchartLayout(
  value: unknown,
  nodes: readonly UiFlowNode[],
  edges: readonly UiFlowEdge[],
): value is CompiledUiFlowchartLayout {
  if (!isPlainObject(value)) return false;
  const topKeys = Object.keys(value);
  if (topKeys.length !== 4) return false;

  const width = Object.hasOwn(value, "width") ? value.width : undefined;
  const height = Object.hasOwn(value, "height") ? value.height : undefined;
  const layoutNodes = Object.hasOwn(value, "nodes") ? value.nodes : undefined;
  const layoutEdges = Object.hasOwn(value, "edges") ? value.edges : undefined;

  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    width > UI_FLOWCHART_MAX_CANVAS_WIDTH ||
    height <= 0 ||
    height > UI_FLOWCHART_MAX_CANVAS_HEIGHT
  ) {
    return false;
  }

  if (!Array.isArray(layoutNodes) || layoutNodes.length !== nodes.length) return false;
  if (!Array.isArray(layoutEdges) || layoutEdges.length !== edges.length) return false;

  const expectedIds = new Set(nodes.map((n) => n.id));
  const seenIds = new Set<string>();

  for (const item of layoutNodes) {
    if (!isPlainObject(item)) return false;
    if (Object.keys(item).length !== 7) return false;
    const id = Object.hasOwn(item, "id") ? item.id : undefined;
    const x = Object.hasOwn(item, "x") ? item.x : undefined;
    const y = Object.hasOwn(item, "y") ? item.y : undefined;
    const w = Object.hasOwn(item, "width") ? item.width : undefined;
    const h = Object.hasOwn(item, "height") ? item.height : undefined;
    const layer = Object.hasOwn(item, "layer") ? item.layer : undefined;
    const order = Object.hasOwn(item, "order") ? item.order : undefined;

    if (
      typeof id !== "string" ||
      !expectedIds.has(id) ||
      seenIds.has(id) ||
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof w !== "number" ||
      typeof h !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(w) ||
      !Number.isFinite(h) ||
      x < 0 ||
      y < 0 ||
      w <= 0 ||
      h <= 0 ||
      x + w > width + 0.01 ||
      y + h > height + 0.01 ||
      typeof layer !== "number" ||
      !Number.isInteger(layer) ||
      layer < 0 ||
      layer >= UI_FLOWCHART_MAX_NODES ||
      typeof order !== "number" ||
      !Number.isInteger(order) ||
      order < 0 ||
      order >= UI_FLOWCHART_MAX_NODES
    ) {
      return false;
    }
    seenIds.add(id);
  }

  for (let i = 0; i < layoutEdges.length; i++) {
    const item = layoutEdges[i];
    const edge = edges[i]!;
    if (!isPlainObject(item)) return false;
    const edgeIndex = Object.hasOwn(item, "edgeIndex") ? item.edgeIndex : undefined;
    const from = Object.hasOwn(item, "from") ? item.from : undefined;
    const to = Object.hasOwn(item, "to") ? item.to : undefined;
    const points = Object.hasOwn(item, "points") ? item.points : undefined;
    const arrowDirection = Object.hasOwn(item, "arrowDirection") ? item.arrowDirection : undefined;
    const labelPoint = Object.hasOwn(item, "labelPoint") ? item.labelPoint : undefined;
    const isBackEdge = Object.hasOwn(item, "isBackEdge") ? item.isBackEdge : undefined;

    const expectedKeyCount = labelPoint !== undefined ? 7 : 6;
    if (Object.keys(item).length !== expectedKeyCount) return false;

    if (
      edgeIndex !== i ||
      from !== edge.from ||
      to !== edge.to ||
      !Array.isArray(points) ||
      points.length < 2 ||
      points.length > UI_FLOWCHART_MAX_EDGE_POINTS ||
      !points.every((p) => isBoundedPoint(p, width, height)) ||
      typeof arrowDirection !== "string" ||
      !ARROW_DIRECTIONS.has(arrowDirection as UiFlowArrowDirection) ||
      typeof isBackEdge !== "boolean" ||
      (labelPoint !== undefined && !isBoundedPoint(labelPoint, width, height))
    ) {
      return false;
    }
  }

  return true;
}
