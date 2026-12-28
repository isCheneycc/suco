// Native renderer for read-only legacy root flowcharts.
// Draws smooth orthogonal edges, dashed back-edges, open V chevrons, diamond silhouettes, and borderless edge labels
// on a bounded `<Canvas>` layer, overlaid with absolutely positioned native `<View>` + `<Text>` node cards
// for crisp Retina typography and automatic light/dark theme fidelity.
// Zero dependency on legacy UI compilation, expression evaluation, or OpenUI.
import {
  Canvas,
  type CanvasRenderingContext2D,
  computed,
  Scroll,
  Text,
  token,
  type Tokens,
  View,
  type ViewStyle,
} from "nsh";
import {
  cssColorToHex,
  hexWithAlpha,
  normalizeUiColorValue,
  resolveFlowchartDrawing,
  resolveUiFlowchartDiamondTextBox,
  type StaticFlowchartDiagram,
  UI_COLOR_TOKEN_KEYS,
  type UiFlowNode,
  type UiFlowNodeLayout,
  type UiFlowNodeTone,
  type UiFlowPoint,
} from "@suco/shared";
import { RADIUS } from "../../../components/index.ts";
import { uiText, uiTextMetrics } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import {
  clampFlowchartCanvasSize,
  clampFlowchartNodeRect,
  computeFlowchartBend,
  computeFlowchartOpenChevron,
  FLOWCHART_CHEVRON_SIZE,
  trimPolylineForOpenChevron,
} from "../../../stores/uiFlowchartGeometry.ts";

type ColorTokenKey = {
  [K in keyof Tokens]: Tokens[K] extends string ? K : never;
}[keyof Tokens];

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

function resolveStaticNodeColor(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const normalized = normalizeUiColorValue(raw);
  if (!normalized) return undefined;
  if (UI_COLOR_TOKEN_KEYS.has(normalized)) {
    const val = token(normalized as ColorTokenKey);
    return typeof val === "string" ? val : undefined;
  }
  return normalized;
}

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

export function StaticFlowchartView(props: { diagram: StaticFlowchartDiagram; embedded?: boolean; zoomed?: boolean }) {
  const title = () => props.diagram.title ?? "";
  const stage = computed(() => clampFlowchartCanvasSize(props.diagram.layout.width, props.diagram.layout.height));

  const positionedNodes = computed<readonly PositionedFlowNode[]>(() => {
    const bounds = stage();
    const byId = new Map<string, UiFlowNode>();
    for (const n of props.diagram.nodes) byId.set(n.id, n);
    const out: PositionedFlowNode[] = [];
    for (const layoutNode of props.diagram.layout.nodes) {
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

              cx.clearRect(0, 0, size.width, size.height);

              // Pass 1: draw crisp vector rhombus silhouettes underneath native text overlays for `diamond` nodes.
              for (const item of items) {
                if (item.node.shape !== "diamond") continue;
                const { x, y, width: w, height: h } = item.rect;
                const customColor = resolveStaticNodeColor(item.node.color);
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
              cx.font = EDGE_LABEL_FONT;
              const { paths: allDisplayPolylines, labels } = resolveFlowchartDrawing(
                props.diagram.layout.edges,
                items.map(({ node, rect }) => ({ ...rect, id: node.id, shape: node.shape })),
                bounds,
                (index) => props.diagram.edges[index]?.label,
                (text) => cx.measureText(text).width,
              );
              for (let idx = 0; idx < props.diagram.layout.edges.length; idx++) {
                const edgeLayout = props.diagram.layout.edges[idx]!;
                const edgeDef = props.diagram.edges[edgeLayout.edgeIndex];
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
              for (const { box, mode, text } of labels) {
                if (!text) continue;
                if (mode === "inline_halo") {
                  cx.beginPath();
                  cx.roundRect(box.x, box.y, box.width, box.height, 3);
                  cx.fillStyle = canvasBg;
                  cx.fill();
                }

                cx.fillStyle = mutedFg;
                cx.textAlign = "center";
                cx.textBaseline = "middle";
                cx.fillText(text, box.centerX, box.centerY + 0.5, box.textMaxWidth);
              }
            }}
          />

          <Each of={positionedNodes()} key={(item) => item.node.id}>
            {(item) => {
              const def = () => item().node;
              const rect = () => item().rect;
              const isDiamond = () => def().shape === "diamond";
              const label = () => def().label;
              const subtitle = () => def().subtitle ?? "";
              const customColor = computed(() => resolveStaticNodeColor(def().color));
              const diamondTextBox = computed(() => {
                if (!isDiamond()) return null;
                const r = rect();
                const labelMetric = uiTextMetrics(12, 600, 15);
                const subtitleMetric = uiTextMetrics(10.5, 400, 14);
                return resolveUiFlowchartDiamondTextBox(r.width, r.height, label(), subtitle(), {
                  labelLineHeight: labelMetric.lineHeight,
                  subtitleLineHeight: subtitleMetric.lineHeight,
                  labelFontSize: labelMetric.size,
                  subtitleFontSize: subtitleMetric.size,
                });
              });

              const cardStyle = computed<ViewStyle>(() => {
                const r = rect();
                const base: ViewStyle = {
                  position: "absolute",
                  left: r.x,
                  top: r.y,
                  width: r.width,
                  height: r.height,
                };
                const box = diamondTextBox();
                if (box) {
                  base.paddingHorizontal = (r.width - box.width) / 2;
                  base.height = box.height;
                  base.top = r.y + (r.height - box.height) / 2;
                  return base;
                }
                const c = customColor();
                if (c) {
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
                  return "items-center justify-center overflow-hidden";
                }
                return `items-center justify-center border px-2.5 py-1 shadow-2xs ${NODE_SHAPE_CLASS[def().shape]} ${
                  customColor() ? "bg-card" : NODE_TONE_CLASS[def().tone]
                }`;
              };

              const labelClampClass = () => (diamondTextBox()?.labelMaxLines === 1 ? "line-clamp-1" : "line-clamp-2");
              const showSubtitle = () => subtitle() !== "" && (diamondTextBox()?.showSubtitle ?? true);

              return (
                <View selectable class={cardClass()} style={cardStyle()}>
                  <Text class={`${labelClampClass()} text-center ${uiText(12, 600, 15)} text-foreground`}>
                    {label()}
                  </Text>
                  <If when={showSubtitle()}>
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
