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

interface FlowTurn {
  readonly start: number;
  readonly end: number;
  at: number;
}

// Route across a whole layer gap at once. For parallel branches the outer stem
// turns first, so its bar doesn't cut through the next stem. Disjoint spans
// share a track, keeping opposite sides of a fork symmetric.
function placeTurns(turns: FlowTurn[], start: number, end: number): void {
  turns.sort((a, b) => {
    const left = a.end < a.start;
    const otherLeft = b.end < b.start;
    if (left !== otherLeft) return left ? -1 : 1;
    return left ? a.start - b.start : b.start - a.start;
  });
  const overlaps = (a: FlowTurn, b: FlowTurn) =>
    Math.max(a.start, a.end) + 2 >= Math.min(b.start, b.end) &&
    Math.max(b.start, b.end) + 2 >= Math.min(a.start, a.end);
  const tracks: FlowTurn[][] = [];
  for (const turn of turns) {
    if (!turns.some((other) => other !== turn && overlaps(turn, other))) {
      turn.at = (start + end) / 2;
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
    const at = intervals === 0 ? start + gap / 2 : first + sourceInset + stride * i;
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

/**
 * Reserve side exits before assigning ordinary forward slots. Only move a layer
 * when the whole fork is known: unrelated siblings keep their crossing order.
 * Coordinates are transposed for LR so both directions use the same rules.
 */
function placeForks(
  tb: boolean,
  placed: readonly PlacedNode[],
  incoming: readonly InternalEdge[][],
  outgoing: readonly InternalEdge[][],
  selfLoops: readonly number[],
  spacing: SpacingSpec,
) {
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

  // Without an unambiguous continuation, use opposite vertices for a
  // balanced binary decision. Leave congested layers to the general router.
  for (const n of placed) {
    const outs = outgoing[n.index]!;
    if (
      n.shape !== "diamond" ||
      outs.length !== 2 ||
      layers[n.layer]!.length !== 1 ||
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
    left[axis] = center(n) - offset - size(left) / 2;
    right[axis] = center(n) + offset - size(right) / 2;
    for (const e of outs) sideExits.add(e.edgeIndex);
  }

  // Rebase the whole drawing, not the spine, onto its padded bounds.
  const pad = tb ? spacing.padX : spacing.padY;
  const min = Math.min(...placed.map((n) => n[axis]));
  for (const n of placed) n[axis] += pad - min;
  for (const [idx, lane] of bypassLanes) bypassLanes.set(idx, lane + pad - min);
  const extent =
    pad +
    Math.max(
      ...bypassLanes.values(),
      ...placed.map((n) => n[axis] + size(n) + selfLoopClearance(selfLoops[n.index] ?? 0)),
    );
  return { sideExits, bypassLanes, extent };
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

  // Work in cross-axis and flow-axis coordinates for both TB and LR.
  const tb = direction === "TB";
  const point = (cross: number, along: number): UiFlowPoint => (tb ? { x: cross, y: along } : { x: along, y: cross });
  const crossStart = (n: PlacedNode) => (tb ? n.x : n.y);
  const crossSize = (n: PlacedNode) => (tb ? n.width : n.height);
  const center = (n: PlacedNode) => crossStart(n) + crossSize(n) / 2;
  const {
    sideExits,
    bypassLanes,
    extent: crossExtent,
  } = placeForks(tb, placed, inEdgesByNode, outEdgesByNode, selfLoopCounts, spacing);
  const span = (e: InternalEdge) => placed[e.toIdx]!.layer - placed[e.fromIdx]!.layer;
  const nearSide = (e: InternalEdge) => center(placed[e.fromIdx]!) + center(placed[e.toIdx]!) < crossExtent;
  const portOrder = (e: InternalEdge, opposite: number) => {
    if (e.isBackEdge) return crossExtent * 2;
    if (span(e) > 1) return nearSide(e) ? -span(e) : crossExtent + span(e);
    return center(placed[opposite]!);
  };
  for (const outs of outEdgesByNode) {
    outs.sort((a, b) => portOrder(a, a.toIdx) - portOrder(b, b.toIdx) || a.edgeIndex - b.edgeIndex);
  }
  for (const ins of inEdgesByNode) {
    ins.sort((a, b) => portOrder(a, a.fromIdx) - portOrder(b, b.fromIdx) || a.edgeIndex - b.edgeIndex);
  }

  const outSlotMap = new Map<number, { slot: number; total: number }>();
  const inSlotMap = new Map<number, { slot: number; total: number }>();
  for (let i = 0; i < placed.length; i++) {
    const outs = outEdgesByNode[i]!.filter((e) => !sideExits.has(e.edgeIndex));
    for (let s = 0; s < outs.length; s++) {
      outSlotMap.set(outs[s]!.edgeIndex, { slot: s, total: outs.length });
    }
    const ins = inEdgesByNode[i]!.filter((e) => !bypassLanes.has(e.edgeIndex));
    // Earlier exits travel farther out so that no later branch crosses them.
    if (ins.length > 1 && ins.every((e) => sideExits.has(e.edgeIndex))) ins.sort((a, b) => span(a) - span(b));
    for (let s = 0; s < ins.length; s++) {
      inSlotMap.set(ins[s]!.edgeIndex, { slot: s, total: ins.length });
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

  for (const lane of bypassLanes.values()) {
    if (tb) maxNodeRight = Math.max(maxNodeRight, lane);
    else maxNodeBottom = Math.max(maxNodeBottom, lane);
  }
  let totalWidth = tb ? crossExtent : contentWidth;
  let totalHeight = tb ? contentHeight : crossExtent;
  // Single shared outer lane allocator across BOTH back-edges and detoured skip-layer edges (S2).
  let outerLane = 0;
  const nextOuterCoord = (baseMax: number): number => {
    outerLane += 1;
    return baseMax + BACK_EDGE_LANE_SPACING * outerLane;
  };

  const port = (node: PlacedNode, info: { slot: number; total: number }) =>
    portPosition(crossStart(node), crossSize(node), info.slot, info.total, node.shape);
  const turnsByGap = layerSpans.map((): FlowTurn[] => []);
  const turnInGap = (layer: number, start: number, end: number): FlowTurn => {
    const turn = { start, end, at: 0 };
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
          : 12;
    return Math.abs(cross - center(node)) <= crossSize(node) / 2 - inset;
  };
  const forward = new Map<number, { source: number; target: number; turns: FlowTurn[] }>();
  const corridors: { cross: number; first: number; last: number }[] = [];
  let nearLanes = 0;
  const sideRoutes = new Map<number, RawRoutedEdge>();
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
      return !e.labelWidth || pitch >= labelHalfSpan + 6;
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
    if (clear(source, first, source === target ? last : last - 1)) lane = source;
    else if (source !== target && clear(target, first + 1, last)) lane = target;
    else {
      lane = nearSide(e)
        ? (tb ? spacing.padX : spacing.padY) - BACK_EDGE_LANE_SPACING * ++nearLanes
        : nextOuterCoord(tb ? maxNodeRight : maxNodeBottom);
      if (tb) totalWidth = Math.max(totalWidth, lane + spacing.padX);
      else totalHeight = Math.max(totalHeight, lane + spacing.padY);
    }
    if (first < last) corridors.push({ cross: lane, first, last });
    const turns: FlowTurn[] = [];
    if (source !== lane) turns.push(turnInGap(first, source, lane));
    if (lane !== target) turns.push(turnInGap(last, lane, target));
    forward.set(e.edgeIndex, { source, target, turns });
  }
  for (const [layer, turns] of turnsByGap.entries()) {
    if (!turns.length) continue;
    const start = layerSpans[layer]!.max;
    const end = layerSpans[layer + 1]!.min;
    placeTurns(turns, start, end);
  }

  // Track per-node self-loop ordinal so multiple self-loops on the same node separate cleanly (S2).
  const seenSelfLoops = new Int32Array(placed.length);

  // Count how many non-self-loop back-edges enter before layer 0 or exit after lastLayer for band staggering.
  const lastLayer = layerSpans.length - 1;
  let beforeFirstCount = 0;
  const interLayerBackSlots = new Map<number, number>();
  const interLayerHasEnterBack = new Set<number>();
  for (const edge of internalEdges) {
    if (!edge.isBackEdge || edge.fromIdx === edge.toIdx) continue;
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

  const routed: RawRoutedEdge[] = [];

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
          ...(edge.labelWidth ? { labelPoint: { x: gutterX, y: (exitY + enterY) / 2 } } : {}),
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
          ...(edge.labelWidth ? { labelPoint: { x: (exitX + enterX) / 2, y: gutterY } } : {}),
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
    const begin = tb ? nodeBottomY(fromNode, source) : nodeRightX(fromNode, source);
    const end = tb ? nodeTopY(toNode, target) : nodeLeftX(toNode, target);
    const points = [point(source, begin)];
    let labelPoint = point(source, (begin + end) / 2);
    if (exit) {
      points.push(point(source, exit.at), point(exit.end, exit.at));
      labelPoint = point((source + exit.end) / 2, exit.at);
      if (entry) {
        points.push(point(entry.start, entry.at), point(target, entry.at));
        labelPoint = point(entry.start, (exit.at + entry.at) / 2);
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

  // Translate the whole drawing together to preserve the original canvas padding.
  if (nearLanes > 0) {
    const offset = nearLanes * BACK_EDGE_LANE_SPACING;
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
    if (tb) totalWidth += offset;
    else totalHeight += offset;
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
      labelWidth: e.label?.trim() ? Math.min(160, estimateTextWidthUnits(e.label.trim()) * 6.4 + 8) : 0,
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
