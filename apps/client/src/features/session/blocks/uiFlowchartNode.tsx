// Hybrid native architecture/flowchart renderer for `UI_NODE_REGISTRY` (`flowchart`).
// Draws smooth orthogonal edges, dashed back-edges, open V chevrons, diamond silhouettes, and borderless edge labels
// on a bounded `<Canvas>` layer, overlaid with absolutely positioned native `<View>` + `<Text>` node cards
// for crisp Retina typography and automatic light/dark theme fidelity.
import {
  Canvas,
  type CanvasRenderingContext2D,
  computed,
  type JSX,
  Scroll,
  Text,
  token,
  View,
  type ViewStyle,
} from "nsh";
import type { UiFlowchartNode, UiFlowNode, UiFlowNodeLayout, UiFlowNodeTone, UiFlowPoint } from "@suco/shared";
import { RADIUS } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import {
  clampFlowchartCanvasSize,
  clampFlowchartNodeRect,
  clampFlowchartPoint,
  computeFlowchartArrowTipGap,
  computeFlowchartBend,
  computeFlowchartOpenChevron,
  cssColorToHex,
  FLOWCHART_CHEVRON_SIZE,
  FLOWCHART_EDGE_LABEL_MAX_WIDTH,
  hasDynamicFlowchartEdgeLabels,
  hexWithAlpha,
  insetFlowchartArrowTip,
  insetFlowchartStart,
  resolveFlowchartEdgeLabelPlacement,
  trimPolylineForOpenChevron,
  truncateCanvasLabelText,
} from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";
import { resolveUiColor } from "./uiStyle.ts";

const STATIC_EMPTY_SNAPSHOT = {
  templates: new Map<string, string>(),
  exprValues: new Map<string, never>(),
};

const NODE_TONE_CLASS: Record<UiFlowNodeTone, string> = {
  neutral: "border-border bg-card",
  info: "border-link/50 bg-link/10",
  success: "border-success/50 bg-success/10",
  warning: "border-warning/55 bg-warning/12",
  error: "border-destructive/50 bg-destructive/10",
  accent: "border-primary/55 bg-primary/12",
};

const NODE_SHAPE_CLASS: Record<UiFlowNode["shape"], string> = {
  rect: RADIUS.sm,
  rounded: RADIUS.lg,
  pill: "rounded-full",
  diamond: "",
};

const EDGE_LINE_WIDTH = 1.25;
const EDGE_LABEL_FONT = "500 11px -apple-system, BlinkMacSystemFont, sans-serif";
const EDGE_LABEL_HEIGHT = 16;
const EDGE_LABEL_PAD_X = 4;

function resolveToneCanvasColors(
  tone: UiFlowNodeTone,
  cardBg: string,
  borderColor: string,
): { fill: string; stroke: string } {
  let accent: string | null = null;
  switch (tone) {
    case "info":
      accent = token("link");
      break;
    case "success":
      accent = token("success");
      break;
    case "warning":
      accent = token("warning");
      break;
    case "error":
      accent = token("destructive");
      break;
    case "accent":
      accent = token("primary");
      break;
    case "neutral":
      return { fill: cardBg, stroke: borderColor };
  }
  const accentHex = cssColorToHex(accent);
  return {
    fill: accentHex !== null ? hexWithAlpha(accentHex, 0.14) : cardBg,
    stroke: accentHex !== null ? hexWithAlpha(accentHex, 0.65) : accent,
  };
}

function traceRoundedPolyline(cx: CanvasRenderingContext2D, points: readonly UiFlowPoint[]): void {
  if (points.length < 2) return;
  cx.beginPath();
  cx.moveTo(points[0]!.x, points[0]!.y);
  for (let i = 1; i < points.length - 1; i++) {
    const bend = computeFlowchartBend(points, i);
    if (!bend) {
      cx.lineTo(points[i]!.x, points[i]!.y);
      continue;
    }
    const { entry, entryControl, innerIn, middle, innerOut, exitControl, exit } = bend;
    cx.lineTo(entry.x, entry.y);
    cx.bezierCurveTo(entryControl.x, entryControl.y, innerIn.x, innerIn.y, middle.x, middle.y);
    cx.bezierCurveTo(innerOut.x, innerOut.y, exitControl.x, exitControl.y, exit.x, exit.y);
  }
  const last = trimPolylineForOpenChevron(points, EDGE_LINE_WIDTH).at(-1)!;
  cx.lineTo(last.x, last.y);
}

interface PositionedFlowNode {
  readonly node: UiFlowNode;
  readonly layout: UiFlowNodeLayout;
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export function UiFlowchartView(props: {
  node: UiFlowchartNode;
  formatText?: UiNodeRenderContext["formatText"];
  embedded?: boolean;
  zoomed?: boolean;
}) {
  const formatText = (text: string) => props.formatText?.(text) ?? text;
  const title = () => (props.node.title ? formatText(props.node.title) : "");
  const stage = computed(() => clampFlowchartCanvasSize(props.node.layout.width, props.node.layout.height));
  // S4: only subscribe `<Canvas draw>` to `ctx.snapshot()` when at least one edge label uses a `{{...}}` template.
  const dynamicEdgeLabels = computed(() => hasDynamicFlowchartEdgeLabels(props.node.edges));

  const positionedNodes = computed<readonly PositionedFlowNode[]>(() => {
    const bounds = stage();
    const byId = new Map<string, UiFlowNode>();
    for (const n of props.node.nodes) byId.set(n.id, n);
    const out: PositionedFlowNode[] = [];
    for (const layoutNode of props.node.layout.nodes) {
      const def = byId.get(layoutNode.id);
      if (!def) continue;
      out.push({
        node: def,
        layout: layoutNode,
        rect: clampFlowchartNodeRect(layoutNode, bounds.width, bounds.height),
      });
    }
    return out;
  });

  return (
    <View
      accessibilityLabel={title() || t("uiBlock.flowchartA11y")}
      class={props.embedded ? "w-full" : `w-full gap-2 ${RADIUS.lg} border border-border/80 bg-background/70 p-3`}
    >
      <If when={title() !== ""}>
        <View selectable>
          <Text class={`${uiText(13, 600, 18)} text-foreground`}>{title()}</Text>
        </View>
      </If>
      <Scroll horizontal class="max-w-full self-center" style={{ width: stage().width * (props.zoomed ? 1.5 : 1) }}>
        <View
          style={{
            width: stage().width,
            height: stage().height,
            position: "relative",
            // Reserve the transformed bounds in the scroll content around the center anchor.
            ...(props.zoomed
              ? { scale: 1.5, marginHorizontal: stage().width / 4, marginVertical: stage().height / 4 }
              : {}),
          }}
        >
          <Canvas
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: stage().width,
              height: stage().height,
            }}
            draw={(cx, size) => {
              const bounds = clampFlowchartCanvasSize(size.width || stage().width, size.height || stage().height);
              const borderColor = token("border");
              const mutedFg = token("muted-foreground");
              const cardBg = token("card");
              const canvasBg = token("background");
              const mutedHex = cssColorToHex(mutedFg);
              const forwardStroke = mutedHex !== null ? hexWithAlpha(mutedHex, 0.68) : mutedFg;
              const backStroke = mutedHex !== null ? hexWithAlpha(mutedHex, 0.48) : mutedFg;
              const items = positionedNodes();
              const nodeRects = items.map((item) => item.rect);

              cx.clearRect(0, 0, size.width, size.height);

              // Pass 1: draw crisp vector rhombus silhouettes underneath native text overlays for `diamond` nodes.
              for (const item of items) {
                if (item.node.shape !== "diamond") continue;
                const { x, y, width: w, height: h } = item.rect;
                const customColor = item.node.color
                  ? resolveUiColor(item.node.color, STATIC_EMPTY_SNAPSHOT, false)
                  : undefined;
                const customHex = customColor ? cssColorToHex(customColor) : null;
                const toneColors = customColor
                  ? {
                      fill: customHex !== null ? hexWithAlpha(customHex, 0.14) : cardBg,
                      stroke: customHex ?? customColor,
                    }
                  : resolveToneCanvasColors(item.node.tone, cardBg, borderColor);

                cx.beginPath();
                cx.moveTo(x + w / 2, y);
                cx.lineTo(x + w, y + h / 2);
                cx.lineTo(x + w / 2, y + h);
                cx.lineTo(x, y + h / 2);
                cx.closePath();

                cx.fillStyle = cardBg;
                cx.fill();
                if (toneColors.fill !== cardBg) {
                  cx.fillStyle = toneColors.fill;
                  cx.fill();
                }
                cx.strokeStyle = toneColors.stroke;
                cx.lineWidth = 1.5;
                cx.lineJoin = "round";
                cx.setLineDash([]);
                cx.stroke();
              }

              // Pass 2: draw refined orthogonal rounded polylines and open V chevrons with breathing gap before target borders.
              const nodeMetaById = new Map(
                items.map((item) => [item.node.id, { ...item.rect, shape: item.node.shape }] as const),
              );
              const allDisplayPolylines = props.node.layout.edges.map((e) => {
                const clamped = e.points.map((pt) => clampFlowchartPoint(pt, bounds.width, bounds.height));
                const endPt = clamped[clamped.length - 1];
                const gap = endPt
                  ? computeFlowchartArrowTipGap(endPt, e.arrowDirection, nodeMetaById.get(e.to))
                  : undefined;
                return insetFlowchartStart(
                  insetFlowchartArrowTip(clamped, gap),
                  nodeMetaById.get(e.from)?.shape === "diamond",
                );
              });
              for (let idx = 0; idx < props.node.layout.edges.length; idx++) {
                const edgeLayout = props.node.layout.edges[idx]!;
                const edgeDef = props.node.edges[edgeLayout.edgeIndex];
                const displayPoints = allDisplayPolylines[idx]!;
                if (displayPoints.length < 2) continue;

                const strokeColor = edgeLayout.isBackEdge ? backStroke : forwardStroke;
                const dashed = edgeDef?.dashed === true || edgeLayout.isBackEdge;

                cx.strokeStyle = strokeColor;
                cx.lineWidth = EDGE_LINE_WIDTH;
                cx.lineCap = "round";
                cx.lineJoin = "round";
                cx.setLineDash(dashed ? [5, 4] : []);
                traceRoundedPolyline(cx, displayPoints);
                cx.stroke();

                // Sleek open V chevron anchored at the inset terminal tip; shrink gently on ultra-short scaled turns
                // so wings never touch the preceding perpendicular segment.
                const tip = displayPoints[displayPoints.length - 1]!;
                const prevPt = displayPoints[displayPoints.length - 2]!;
                const terminalLen = Math.hypot(tip.x - prevPt.x, tip.y - prevPt.y);
                const chevronSize =
                  displayPoints.length >= 3 && terminalLen < FLOWCHART_CHEVRON_SIZE + 2
                    ? Math.max(3.5, Math.min(FLOWCHART_CHEVRON_SIZE, terminalLen - 1.5))
                    : FLOWCHART_CHEVRON_SIZE;
                const [wingA, apex, wingB] = computeFlowchartOpenChevron(
                  tip,
                  edgeLayout.arrowDirection,
                  chevronSize,
                  bounds,
                );
                cx.setLineDash([]);
                cx.strokeStyle = strokeColor;
                cx.lineWidth = 1.35;
                cx.lineCap = "round";
                cx.lineJoin = "round";
                cx.beginPath();
                cx.moveTo(wingA.x, wingA.y);
                cx.lineTo(apex.x, apex.y);
                cx.lineTo(wingB.x, wingB.y);
                cx.stroke();
              }

              // Pass 3: draw borderless edge labels (above-line on forward horizontal edges; soft canvas halo otherwise).
              const activeLabelAnchors: { readonly idx: number; readonly pt: UiFlowPoint }[] = [];
              for (let idx = 0; idx < props.node.layout.edges.length; idx++) {
                const edgeLayout = props.node.layout.edges[idx]!;
                const rawLabel = props.node.edges[edgeLayout.edgeIndex]?.label;
                if (!rawLabel || !edgeLayout.labelPoint) continue;
                const text = (dynamicEdgeLabels() ? formatText(rawLabel) : rawLabel).trim();
                if (text === "") continue;
                activeLabelAnchors.push({
                  idx,
                  pt: clampFlowchartPoint(edgeLayout.labelPoint, bounds.width, bounds.height),
                });
              }
              const placedLabelBoxes: {
                readonly x: number;
                readonly y: number;
                readonly width: number;
                readonly height: number;
              }[] = [];

              for (let idx = 0; idx < props.node.layout.edges.length; idx++) {
                const edgeLayout = props.node.layout.edges[idx]!;
                const edgeDef = props.node.edges[edgeLayout.edgeIndex];
                const rawLabel = edgeDef?.label;
                if (!rawLabel || !edgeLayout.labelPoint) continue;

                const text = (dynamicEdgeLabels() ? formatText(rawLabel) : rawLabel).trim();
                if (text === "") continue;

                cx.font = EDGE_LABEL_FONT;
                const measure = (candidate: string) => cx.measureText(candidate).width;
                const desiredW = Math.min(
                  FLOWCHART_EDGE_LABEL_MAX_WIDTH,
                  Math.max(16, Math.ceil(measure(text)) + EDGE_LABEL_PAD_X * 2),
                );
                const otherPolylines = allDisplayPolylines.filter((_, otherIdx) => otherIdx !== idx);
                const peerAnchors = activeLabelAnchors.filter((entry) => entry.idx !== idx).map((entry) => entry.pt);
                const placement = resolveFlowchartEdgeLabelPlacement(
                  { ...edgeLayout, points: allDisplayPolylines[idx]! },
                  nodeRects,
                  desiredW,
                  EDGE_LABEL_HEIGHT,
                  bounds,
                  EDGE_LABEL_PAD_X,
                  otherPolylines,
                  peerAnchors,
                  placedLabelBoxes,
                );
                const { box } = placement;
                if (box.width <= 0 || box.height <= 0) continue;

                const truncated = truncateCanvasLabelText(text, box.textMaxWidth, measure);
                if (truncated === "") continue;
                placedLabelBoxes.push(box);

                if (placement.mode === "inline_halo") {
                  cx.beginPath();
                  cx.roundRect(box.x, box.y, box.width, box.height, 3);
                  cx.fillStyle = canvasBg;
                  cx.fill();
                }

                cx.fillStyle = mutedFg;
                cx.textAlign = "center";
                cx.textBaseline = "middle";
                cx.fillText(truncated, box.centerX, box.centerY + 0.5, box.textMaxWidth);
              }
            }}
          />

          <Each of={positionedNodes()} key={(item) => item.node.id}>
            {(item) => {
              const def = () => item().node;
              const rect = () => item().rect;
              const isDiamond = () => def().shape === "diamond";
              const label = () => formatText(def().label);
              const subtitle = () => (def().subtitle ? formatText(def().subtitle!) : "");
              const customColor = computed(() =>
                def().color ? resolveUiColor(def().color, STATIC_EMPTY_SNAPSHOT, false) : undefined,
              );

              const cardStyle = computed<ViewStyle>(() => {
                const r = rect();
                const base: ViewStyle = {
                  position: "absolute",
                  left: r.x,
                  top: r.y,
                  width: r.width,
                  height: r.height,
                };
                const c = customColor();
                if (!isDiamond() && c) {
                  const hex = cssColorToHex(c);
                  base.borderColor = hex ?? c;
                  base.borderWidth = 1.5;
                  if (hex !== null) {
                    base.backgroundColor = hexWithAlpha(hex, 0.14);
                  }
                }
                return base;
              });

              const cardClass = () => {
                if (isDiamond()) {
                  return "items-center justify-center px-5 py-1";
                }
                return `items-center justify-center border px-2.5 py-1 shadow-2xs ${NODE_SHAPE_CLASS[def().shape]} ${
                  customColor() ? "bg-card" : NODE_TONE_CLASS[def().tone]
                }`;
              };

              return (
                <View selectable class={cardClass()} style={cardStyle()}>
                  <Text class={`line-clamp-2 text-center ${uiText(12, 600, 15)} text-foreground`}>{label()}</Text>
                  <If when={subtitle() !== ""}>
                    <Text class={`line-clamp-1 text-center ${uiText(10.5, 400, 14)} text-muted-foreground`}>
                      {subtitle()}
                    </Text>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}

export function renderUiFlowchartNode(node: UiFlowchartNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiFlowchartView node={node} formatText={ctx.formatText} />;
}
