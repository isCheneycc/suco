// Native L3 freeform vector drawing renderer for `UI_NODE_REGISTRY` (`canvas`, 22nd node type).
// Renders all 9 validated `UiCanvasPrimitive` kinds on NSH's native `<Canvas>` + `Path2D` with per-instance Path2D
// caching, zero-subscription static optimization, automatic light/dark theme fidelity via `token()`, and open V chevrons.
import { Canvas, type CanvasRenderingContext2D, computed, type JSX, Path2D, Scroll, Text, token, View } from "nsh";
import type {
  UiCanvasNode,
  UiCanvasPoint,
  UiCanvasPrimitive,
  UiColorSpec,
  UiDocumentRenderSnapshot,
  UiFlowPoint,
} from "@suco/shared";
import { RADIUS } from "../../../components/index.ts";
import { uiText } from "../../../platform/fonts.ts";
import { t } from "../../../platform/i18n.ts";
import {
  clampCanvasDimensions,
  clampCanvasOpacity,
  clampCanvasStrokeWidth,
  computeCanvasOpenChevron,
  degToRad,
  evaluateUiVisible,
  hasDynamicCanvasSpecs,
  resolveCanvasNumeric,
  trimCanvasPolylineForArrowEnd,
  trimCanvasSegmentForArrows,
  UI_CANVAS_DEFAULT_TEXT_SIZE,
} from "../../../stores/uiBlockRuntime.ts";
import type { UiNodeRenderContext } from "./uiNodeContext.ts";
import { resolveUiColor } from "./uiStyle.ts";

type CanvasSnapshot = Pick<
  UiDocumentRenderSnapshot,
  "scope" | "failedComputed" | "templates" | "conditions" | "exprValues"
>;

const STATIC_EMPTY_SNAPSHOT: CanvasSnapshot = {
  scope: {},
  failedComputed: new Set<string>(),
  templates: new Map<string, string>(),
  conditions: new Map<string, boolean | null>(),
  exprValues: new Map<string, never>(),
};

const CANVAS_FONT_FAMILY = "-apple-system, BlinkMacSystemFont, sans-serif";

function resolveCanvasPaint(spec: UiColorSpec | undefined, snap: CanvasSnapshot): string | undefined {
  if (spec === undefined) return undefined;
  const color = resolveUiColor(spec, snap, false);
  if (!color || color.trim().toLowerCase() === "transparent") return undefined;
  return color;
}

function resolveCanvasPoints(points: readonly UiCanvasPoint[], snap: CanvasSnapshot): UiFlowPoint[] | null {
  const resolved: UiFlowPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i]!;
    const x = resolveCanvasNumeric(pt.x, snap);
    const y = resolveCanvasNumeric(pt.y, snap);
    if (x === null || y === null) return null;
    resolved.push({ x, y });
  }
  return resolved;
}

function drawOpenChevron(
  cx: CanvasRenderingContext2D,
  chevron: readonly [UiFlowPoint, UiFlowPoint, UiFlowPoint],
  strokeColor: string,
  strokeWidth: number,
): void {
  const [wingA, apex, wingB] = chevron;
  cx.setLineDash([]);
  cx.strokeStyle = strokeColor;
  cx.lineWidth = strokeWidth;
  cx.lineCap = "round";
  cx.lineJoin = "round";
  cx.beginPath();
  cx.moveTo(wingA.x, wingA.y);
  cx.lineTo(apex.x, apex.y);
  cx.lineTo(wingB.x, wingB.y);
  cx.stroke();
}

function drawCanvasPrimitive(
  cx: CanvasRenderingContext2D,
  prim: UiCanvasPrimitive,
  snap: CanvasSnapshot,
  paths: ReadonlyMap<string, Path2D | null>,
  formatText: (raw: string) => string,
): void {
  if (!evaluateUiVisible(prim.visibleWhen, snap)) return;

  const alpha = clampCanvasOpacity(prim.opacity);
  if (alpha <= 0) return;

  cx.save();
  try {
    cx.globalAlpha = alpha;

    if (prim.kind === "text") {
      const x = resolveCanvasNumeric(prim.x, snap);
      const y = resolveCanvasNumeric(prim.y, snap);
      if (x === null || y === null) return;
      const content = formatText(prim.content);
      if (content === "") return;

      let fillColor: string;
      if (prim.color !== undefined) {
        const resolved = resolveUiColor(prim.color, snap, false);
        if (resolved !== undefined && resolved.trim().toLowerCase() === "transparent") return;
        fillColor = resolved ?? token("foreground");
      } else {
        fillColor = token("foreground");
      }

      const size =
        prim.size !== undefined && Number.isFinite(prim.size)
          ? Math.min(48, Math.max(9, prim.size))
          : UI_CANVAS_DEFAULT_TEXT_SIZE;
      const weight = prim.weight ?? 400;
      cx.font = `${weight} ${size}px ${CANVAS_FONT_FAMILY}`;
      cx.textAlign = prim.align ?? "left";
      cx.textBaseline = prim.baseline ?? "alphabetic";
      cx.fillStyle = fillColor;
      if (prim.maxWidth !== undefined && Number.isFinite(prim.maxWidth) && prim.maxWidth > 0) {
        cx.fillText(content, x, y, prim.maxWidth);
      } else {
        cx.fillText(content, x, y);
      }
      return;
    }

    const strokeWidth = clampCanvasStrokeWidth(prim.strokeWidth);
    cx.lineWidth = strokeWidth;
    cx.lineCap = "round";
    cx.lineJoin = "round";
    cx.setLineDash(prim.dash && prim.dash.length > 0 ? [...prim.dash] : []);

    switch (prim.kind) {
      case "rect": {
        const x = resolveCanvasNumeric(prim.x, snap);
        const y = resolveCanvasNumeric(prim.y, snap);
        const w = resolveCanvasNumeric(prim.width, snap, { nonNegative: true });
        const h = resolveCanvasNumeric(prim.height, snap, { nonNegative: true });
        if (x === null || y === null || w === null || h === null || w <= 0 || h <= 0) return;

        // S3: dynamic `rect.radius` failing evaluation (or negative/out-of-range) fails closed consistently with other geometry fields.
        let radius = 0;
        if (prim.radius !== undefined) {
          const rawRadius = resolveCanvasNumeric(prim.radius, snap, { nonNegative: true });
          if (rawRadius === null) return;
          radius = rawRadius > 0 ? Math.min(rawRadius, w / 2, h / 2) : 0;
        }
        const fillColor = resolveCanvasPaint(prim.fill, snap);
        const strokeColor = resolveCanvasPaint(prim.stroke, snap);
        if (!fillColor && !strokeColor) return;

        cx.beginPath();
        if (radius > 0) cx.roundRect(x, y, w, h, radius);
        else cx.rect(x, y, w, h);

        if (fillColor) {
          cx.fillStyle = fillColor;
          cx.fill();
        }
        if (strokeColor) {
          cx.strokeStyle = strokeColor;
          cx.stroke();
        }
        return;
      }

      case "circle": {
        const cxVal = resolveCanvasNumeric(prim.cx, snap);
        const cyVal = resolveCanvasNumeric(prim.cy, snap);
        const r = resolveCanvasNumeric(prim.r, snap, { nonNegative: true });
        if (cxVal === null || cyVal === null || r === null || r <= 0) return;

        const fillColor = resolveCanvasPaint(prim.fill, snap);
        const strokeColor = resolveCanvasPaint(prim.stroke, snap);
        if (!fillColor && !strokeColor) return;

        cx.beginPath();
        cx.arc(cxVal, cyVal, r, 0, Math.PI * 2);
        if (fillColor) {
          cx.fillStyle = fillColor;
          cx.fill();
        }
        if (strokeColor) {
          cx.strokeStyle = strokeColor;
          cx.stroke();
        }
        return;
      }

      case "ellipse": {
        const cxVal = resolveCanvasNumeric(prim.cx, snap);
        const cyVal = resolveCanvasNumeric(prim.cy, snap);
        const rx = resolveCanvasNumeric(prim.rx, snap, { nonNegative: true });
        const ry = resolveCanvasNumeric(prim.ry, snap, { nonNegative: true });
        const rotDeg = prim.rotation !== undefined ? resolveCanvasNumeric(prim.rotation, snap) : 0;
        if (cxVal === null || cyVal === null || rx === null || ry === null || rotDeg === null || rx <= 0 || ry <= 0) {
          return;
        }

        const fillColor = resolveCanvasPaint(prim.fill, snap);
        const strokeColor = resolveCanvasPaint(prim.stroke, snap);
        if (!fillColor && !strokeColor) return;

        cx.beginPath();
        cx.ellipse(cxVal, cyVal, rx, ry, degToRad(rotDeg), 0, Math.PI * 2);
        if (fillColor) {
          cx.fillStyle = fillColor;
          cx.fill();
        }
        if (strokeColor) {
          cx.strokeStyle = strokeColor;
          cx.stroke();
        }
        return;
      }

      case "line": {
        const x1 = resolveCanvasNumeric(prim.x1, snap);
        const y1 = resolveCanvasNumeric(prim.y1, snap);
        const x2 = resolveCanvasNumeric(prim.x2, snap);
        const y2 = resolveCanvasNumeric(prim.y2, snap);
        const strokeColor = resolveCanvasPaint(prim.stroke, snap);
        if (x1 === null || y1 === null || x2 === null || y2 === null || !strokeColor) return;

        const p1: UiFlowPoint = { x: x1, y: y1 };
        const p2: UiFlowPoint = { x: x2, y: y2 };
        const trimmed = trimCanvasSegmentForArrows(p1, p2, {
          arrowStart: prim.arrowStart,
          arrowEnd: prim.arrowEnd,
          strokeWidth,
        });

        cx.strokeStyle = strokeColor;
        cx.beginPath();
        cx.moveTo(trimmed.start.x, trimmed.start.y);
        cx.lineTo(trimmed.end.x, trimmed.end.y);
        cx.stroke();

        if (prim.arrowStart === true) {
          const chevron = computeCanvasOpenChevron(p2, p1, strokeWidth);
          if (chevron) drawOpenChevron(cx, chevron, strokeColor, strokeWidth);
        }
        if (prim.arrowEnd === true) {
          const chevron = computeCanvasOpenChevron(p1, p2, strokeWidth);
          if (chevron) drawOpenChevron(cx, chevron, strokeColor, strokeWidth);
        }
        return;
      }

      case "polyline": {
        const pts = resolveCanvasPoints(prim.points, snap);
        if (!pts || pts.length < 2) return;

        const fillColor = resolveCanvasPaint(prim.fill, snap);
        const strokeColor = resolveCanvasPaint(prim.stroke, snap);
        if (!fillColor && !strokeColor) return;

        if (fillColor) {
          cx.beginPath();
          cx.moveTo(pts[0]!.x, pts[0]!.y);
          for (let i = 1; i < pts.length; i++) cx.lineTo(pts[i]!.x, pts[i]!.y);
          cx.fillStyle = fillColor;
          cx.fill();
        }

        if (strokeColor) {
          if (prim.arrowEnd === true) {
            const { points: strokePts, chevron } = trimCanvasPolylineForArrowEnd(pts, strokeWidth);
            cx.beginPath();
            cx.moveTo(strokePts[0]!.x, strokePts[0]!.y);
            for (let i = 1; i < strokePts.length; i++) cx.lineTo(strokePts[i]!.x, strokePts[i]!.y);
            cx.strokeStyle = strokeColor;
            cx.stroke();
            if (chevron) drawOpenChevron(cx, chevron, strokeColor, strokeWidth);
          } else {
            cx.beginPath();
            cx.moveTo(pts[0]!.x, pts[0]!.y);
            for (let i = 1; i < pts.length; i++) cx.lineTo(pts[i]!.x, pts[i]!.y);
            cx.strokeStyle = strokeColor;
            cx.stroke();
          }
        }
        return;
      }

      case "polygon": {
        const pts = resolveCanvasPoints(prim.points, snap);
        if (!pts || pts.length < 3) return;

        const fillColor = resolveCanvasPaint(prim.fill, snap);
        const strokeColor = resolveCanvasPaint(prim.stroke, snap);
        if (!fillColor && !strokeColor) return;

        cx.beginPath();
        cx.moveTo(pts[0]!.x, pts[0]!.y);
        for (let i = 1; i < pts.length; i++) cx.lineTo(pts[i]!.x, pts[i]!.y);
        cx.closePath();

        if (fillColor) {
          cx.fillStyle = fillColor;
          cx.fill();
        }
        if (strokeColor) {
          cx.strokeStyle = strokeColor;
          cx.stroke();
        }
        return;
      }

      case "path": {
        const path2d = paths.get(prim.d) ?? null;
        if (!path2d) return;

        const fillColor = resolveCanvasPaint(prim.fill, snap);
        const strokeColor = resolveCanvasPaint(prim.stroke, snap);
        if (!fillColor && !strokeColor) return;

        if (fillColor) {
          cx.fillStyle = fillColor;
          cx.fill(path2d, prim.fillRule ?? "nonzero");
        }
        if (strokeColor) {
          cx.strokeStyle = strokeColor;
          cx.stroke(path2d);
        }
        return;
      }

      case "arc": {
        const cxVal = resolveCanvasNumeric(prim.cx, snap);
        const cyVal = resolveCanvasNumeric(prim.cy, snap);
        const r = resolveCanvasNumeric(prim.r, snap, { nonNegative: true });
        const startDeg = resolveCanvasNumeric(prim.startAngle, snap);
        const endDeg = resolveCanvasNumeric(prim.endAngle, snap);
        if (cxVal === null || cyVal === null || r === null || startDeg === null || endDeg === null || r <= 0) {
          return;
        }

        const fillColor = resolveCanvasPaint(prim.fill, snap);
        const strokeColor = resolveCanvasPaint(prim.stroke, snap);
        if (!fillColor && !strokeColor) return;

        cx.beginPath();
        cx.arc(cxVal, cyVal, r, degToRad(startDeg), degToRad(endDeg), prim.counterclockwise === true);
        if (fillColor) {
          cx.fillStyle = fillColor;
          cx.fill();
        }
        if (strokeColor) {
          cx.strokeStyle = strokeColor;
          cx.stroke();
        }
        return;
      }

      default: {
        const exhaustive: never = prim;
        return exhaustive;
      }
    }
  } finally {
    cx.restore();
  }
}

function UiCanvasView(props: { node: UiCanvasNode; ctx: UiNodeRenderContext }) {
  const title = () => (props.node.title ? props.ctx.formatText(props.node.title) : "");
  const dims = computed(() => clampCanvasDimensions(props.node.width, props.node.height));
  const dynamic = computed(() => hasDynamicCanvasSpecs(props.node));

  // Component-local Path2D cache: rebuilt only when `props.node` changes, safely isolating malformed paths.
  const pathCache = computed<ReadonlyMap<string, Path2D | null>>(() => {
    const map = new Map<string, Path2D | null>();
    for (const prim of props.node.primitives) {
      if (prim.kind !== "path" || map.has(prim.d)) continue;
      try {
        map.set(prim.d, new Path2D(prim.d));
      } catch {
        map.set(prim.d, null);
      }
    }
    return map;
  });

  return (
    <View
      accessibilityLabel={title() || t("uiBlock.canvasA11y")}
      class={`w-full gap-2 ${RADIUS.lg} border border-border/80 bg-background/70 p-3`}
    >
      <If when={title() !== ""}>
        <View selectable>
          <Text class={`${uiText(13, 600, 18)} text-foreground`}>{title()}</Text>
        </View>
      </If>
      <Scroll horizontal class="max-w-full self-center" style={{ width: dims().width }}>
        <Canvas
          style={{
            width: dims().width,
            height: dims().height,
          }}
          draw={(cx, size) => {
            const isDynamic = dynamic();
            const snap: CanvasSnapshot = isDynamic ? props.ctx.snapshot() : STATIC_EMPTY_SNAPSHOT;
            const paths = pathCache();
            const w = size.width > 0 ? size.width : dims().width;
            const h = size.height > 0 ? size.height : dims().height;

            cx.clearRect(0, 0, w, h);

            if (props.node.background !== undefined) {
              const bg = resolveCanvasPaint(props.node.background, snap);
              if (bg) {
                cx.fillStyle = bg;
                cx.fillRect(0, 0, w, h);
              }
            }

            const formatText = isDynamic ? (raw: string) => props.ctx.formatText(raw) : (raw: string) => raw;
            for (const prim of props.node.primitives) {
              drawCanvasPrimitive(cx, prim, snap, paths, formatText);
            }
          }}
        />
      </Scroll>
    </View>
  );
}

export function renderUiCanvasNode(node: UiCanvasNode, ctx: UiNodeRenderContext): JSX.Element {
  return <UiCanvasView node={node} ctx={ctx} />;
}
