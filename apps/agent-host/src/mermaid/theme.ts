import { checkColor, checkStyle, pathBuilder, type SvgNode, type SvgTree } from "@mermaid-js/core/svg";
import type { RpcParams } from "@suco/protocol";
import type { ExtensionPlugin, MermaidConfig } from "mermaid";

type Theme = RpcParams<"mermaid.render">["theme"];
const palettes = {
  light: {
    ink: "#34383c",
    card: "#ffffff",
    border: "#cbd0d6",
    line: "#828991",
    group: "#f8f9fa",
    outline: "#cfd4db",
    label: "#ecf4ff",
    labelBorder: "#b1cbea",
    accentInk: "#24578e",
    note: "#faf6eb",
    noteBorder: "#d9c9a8",
    dotted: "#508781",
    reply: "#527fae",
  },
  dark: {
    ink: "#e2e4e6",
    card: "#2b2c2e",
    border: "#5b6067",
    line: "#a2a7ae",
    group: "#232425",
    outline: "#51565d",
    label: "#203852",
    labelBorder: "#476686",
    accentInk: "#bfddff",
    note: "#363127",
    noteBorder: "#71634a",
    dotted: "#77bdb0",
    reply: "#8cb9e8",
  },
} satisfies Record<Theme, Record<string, string>>;
type Palette = (typeof palettes)[Theme];
const baseTheme = { light: "redux", dark: "redux-dark" } as const;

// Mermaid repeats these twelve slots. Keep the hue order across appearances and
// enough contrast for the single text color shared by every slice.
const pieColors = {
  light: {
    pie1: "#94bdf0",
    pie2: "#84d1bb",
    pie3: "#f6c379",
    pie4: "#bba8e9",
    pie5: "#ee9e99",
    pie6: "#86d3e6",
    pie7: "#b7cf7c",
    pie8: "#ecaace",
    pie9: "#97a9c6",
    pie10: "#f4aa77",
    pie11: "#70b4ac",
    pie12: "#e6d676",
  },
  dark: {
    pie1: "#315e94",
    pie2: "#206556",
    pie3: "#795423",
    pie4: "#594786",
    pie5: "#8c4048",
    pie6: "#245e73",
    pie7: "#4a612a",
    pie8: "#813f69",
    pie9: "#485574",
    pie10: "#844728",
    pie11: "#2d5051",
    pie12: "#695f1d",
  },
};

function config(mode: Theme) {
  const p = palettes[mode];
  const dark = mode === "dark";
  const critical = dark ? "#f09b92" : "#c45147";
  // Gantt section bands are painted at 20% opacity by the renderer.
  const band = dark ? "#8096b0" : "#acc5df";
  const common = {
    fontSize: 14,
    dropShadow: "none",
    strokeWidth: 1.25,
    textColor: p.ink,
    nodeTextColor: p.ink,
    mainBkg: p.card,
    nodeBorder: p.border,
    lineColor: p.line,
  };
  const arrows = {
    arrowheadLength: 7,
    arrowheadWidth: 8,
    arrowheadGap: 2,
  };
  const groups = { clusterBkg: p.group, clusterBorder: p.outline, clusterStrokeWidth: 1 };
  // Both table renderers also use nodeBorder for their internal rules.
  const tables = { ...common, ...groups, nodeBorder: p.line, titleColor: p.ink };
  const notes = { noteBkgColor: p.note, noteBorderColor: p.noteBorder, noteTextColor: p.ink };
  const base = {
    theme: baseTheme[mode],
    darkMode: dark,
    fontFamily: "Helvetica Neue, PingFang SC, sans-serif",
  } satisfies MermaidConfig;
  return {
    flowchart: {
      ...base,
      flowchart: { minNodeWidth: 72, padding: 11, nodeSpacing: 44, rankSpacing: 44 },
      themeVariables: {
        ...common,
        ...arrows,
        ...groups,
        flowchartEdgeLabelBackground: p.label,
        flowchartEdgeLabelColor: p.ink,
        radius: 14,
        diamondRadius: 5,
      },
    },
    state: {
      ...base,
      themeVariables: {
        ...common,
        ...arrows,
        ...notes,
        radius: 8,
        stateChoiceRadius: 2,
        stateCompositePalette: false,
        compositeTitleBackground: p.card,
        compositeTitleColor: p.ink,
        compositeBackground: p.group,
        altBackground: p.card,
        stateEdgeLabelBackground: p.label,
        transitionLabelColor: p.ink,
      },
    },
    sequence: {
      ...base,
      sequence: { width: 128, height: 46, diagramMarginX: 18 },
      themeVariables: {
        ...common,
        ...arrows,
        ...notes,
        actorBkg: p.label,
        actorBorder: p.labelBorder,
        actorTextColor: p.accentInk,
        actorLineColor: p.border,
        actorRadius: 11,
        actorGlyphBand: 0,
        actorFooterPadding: 0,
        signalColor: p.line,
        signalTextColor: p.ink,
        sequenceNumberColor: p.accentInk,
      },
    },
    classDiagram: {
      ...base,
      themeVariables: {
        ...tables,
        ...notes,
        classText: p.ink,
        classEdgeLabelBackground: p.label,
        classEdgeLabelColor: p.ink,
      },
    },
    er: {
      ...base,
      themeVariables: {
        ...tables,
        rowOdd: p.card,
        rowEven: p.group,
        erMarkerFill: p.card,
        erEdgeLabelBackground: p.label,
        erEdgeLabelColor: p.ink,
      },
    },
    gantt: {
      ...base,
      // Keep the SDK's row height so long plans still fit the static SVG area budget.
      gantt: { fontSize: 14, sectionFontSize: 14, leftPadding: 100 },
      themeVariables: {
        titleColor: p.ink,
        textColor: p.ink,
        sectionBkgColor: band,
        altSectionBkgColor: p.card,
        sectionBkgColor2: band,
        excludeBkgColor: dark ? "#393b40" : "#e8ebef",
        gridColor: p.outline,
        todayLineColor: critical,
        vertLineColor: p.accentInk,
        taskBkgColor: p.label,
        taskBorderColor: p.reply,
        activeTaskBkgColor: dark ? "#204e47" : "#c1ebdf",
        activeTaskBorderColor: p.dotted,
        doneTaskBkgColor: dark ? "#40444a" : "#e1e5ea",
        doneTaskBorderColor: p.line,
        critBkgColor: dark ? "#632f38" : "#fbd9d4",
        critBorderColor: critical,
        taskTextColor: p.ink,
        taskTextDarkColor: p.ink,
        taskTextOutsideColor: p.ink,
        critTextColor: p.ink,
      },
    },
    pie: {
      ...base,
      themeVariables: {
        ...pieColors[mode],
        pieSectionTextColor: dark ? "#ffffff" : "#192634",
        pieTitleTextColor: p.ink,
        pieLegendTextColor: p.ink,
        pieStrokeColor: p.card,
        pieStrokeWidth: 1.5,
        pieOuterStrokeColor: p.border,
        pieOuterStrokeWidth: 1,
        pieOpacity: 1,
      },
    },
  } satisfies Record<string, MermaidConfig>;
}

const custom = { light: config("light"), dark: config("dark") };
const standard = {
  light: { theme: "default", darkMode: false },
  dark: { theme: "dark", darkMode: true },
} satisfies Record<Theme, MermaidConfig>;

// Other families derive categorical colors and even text ink from these same variables.
export function diagramTheme(type: string, mode: Theme, hasEmbeds: boolean): MermaidConfig {
  // Mermaid 13 shares one theme across the whole block tree, even between unrelated families.
  if (hasEmbeds) return standard[mode];
  if (type === "stateDiagram") return custom[mode].state;
  if (type === "sequence" || type === "classDiagram" || type === "er" || type === "gantt" || type === "pie") {
    return custom[mode][type];
  }
  if (type === "flowchart-v2" || type === "flowchart-elk") return custom[mode].flowchart;
  return standard[mode];
}

const dash = checkStyle(["stroke-dasharray:5 4"]).shape["stroke-dasharray"];

function readPoint(pair: string | undefined) {
  const [x, y, extra] = pair?.split(",") ?? [];
  if (!x?.trim() || !y?.trim() || extra !== undefined) return;
  const point = [Number(x), Number(y)] as const;
  return point.every(Number.isFinite) ? point : undefined;
}

// Mermaid 13 point markers are tip, wing, wing. Leave other shapes and encodings alone.
function openPoint(tree: SvgTree, marker: SvgNode, color: string) {
  const d = tree.getAttr(marker, "d");
  if (!d || !d.startsWith("M") || !d.endsWith("Z") || d.length > 128) return;
  const points = d.slice(1, -1).split("L");
  if (points.length !== 3) return;
  const [tip, a, b] = points.map(readPoint);
  if (!tip || !a || !b) return;
  // The engine trims the shaft to just inside the triangle's base. Extend it to the tip.
  const path = pathBuilder()
    .moveTo(...a)
    .lineTo(...tip)
    .lineTo(...b)
    .moveTo((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
    .lineTo(...tip)
    .done();
  tree.setAttr(marker, "d", path);
  tree.setAttr(marker, "stroke", checkColor(color));
  tree.setAttr(marker, "stroke-linejoin", "round");
  tree.setAttr(marker, "fill", "none");
}

function styleLink(tree: SvgTree, edge: SvgNode, p: Palette) {
  const kind = tree.getAttr(edge, "class") ?? "";
  if (!kind.includes("edge-thickness-normal")) return;
  const children = tree.children(edge);
  const shaft = children.find((n) => tree.tag(n) === "path" && !tree.getAttr(n, "class"));
  if (
    shaft === undefined ||
    tree.getAttr(shaft, "stroke-width") ||
    tree.getAttr(shaft, "stroke") ||
    tree.getAttr(shaft, "opacity") ||
    tree.getAttr(shaft, "stroke-opacity")
  ) {
    return;
  }
  const dotted = kind.includes("edge-pattern-dotted");
  const color = dotted ? p.dotted : p.line;
  if (dotted) tree.setAttr(shaft, "stroke", checkColor(color));
  for (const child of children) {
    if (
      tree.getAttr(child, "class") !== "marker" ||
      tree.getAttr(child, "fill") !== p.line ||
      tree.getAttr(child, "opacity") ||
      tree.getAttr(child, "fill-opacity")
    ) {
      continue;
    }
    if (dotted) tree.setAttr(child, "fill", checkColor(color));
    if (tree.tag(child) === "path" && tree.getAttr(child, "stroke") === "none") openPoint(tree, child, color);
  }
  return tree.getAttr(edge, "data-id");
}

// Flowchart links and state transitions share Mermaid's shaft, marker and label primitives.
function styleLinks(tree: SvgTree, p: Palette, role: "flowchart-link" | "transition") {
  // A linkStyle can explicitly request the same stroke as the theme. Only style labels
  // of edges whose shaft inherited its paint, identified by Mermaid's shared data-id.
  const defaultLinks = new Set<string>();
  for (const edge of tree.find({ tag: "g", class: role })) {
    const id = styleLink(tree, edge, p);
    if (id) defaultLinks.add(id);
  }
  styleEdgeLabels(tree, p, defaultLinks);
}

// UML and ER label borders inherit the relationship stroke. Their end markers
// carry cardinality and type, so never treat the relationships as flow arrows.
function styleEdgeLabels(tree: SvgTree, p: Palette, defaultLinks?: ReadonlySet<string>) {
  for (const group of tree.find({ tag: "g", class: "edgeLabel" })) {
    const id = tree.getAttr(group, "data-id");
    const rect = tree.children(group).find((n) => tree.tag(n) === "rect");
    if (rect === undefined || tree.getAttr(group, "class")?.split(" ", 1)[0] !== "edgeLabel") continue;
    if (!defaultLinks && tree.getAttr(rect, "stroke") !== p.line) continue;
    const height = Number(tree.getAttr(rect, "height"));
    if (height > 0) tree.setAttr(rect, "rx", Math.min(12, height / 2));
    if (!defaultLinks || (id && defaultLinks.has(id))) tree.setAttr(rect, "stroke", checkColor(p.labelBorder));
  }
}

// Only decorate existing primitives. Keep all node boxes, routes and label positions owned by Mermaid.
function styleFlowchart(tree: SvgTree, p: Palette) {
  styleLinks(tree, p, "flowchart-link");
  for (const group of tree.find({ tag: "g" })) {
    const role = tree.getAttr(group, "class")?.split(" ", 1)[0];
    if (role !== "node" && role !== "cluster") continue;
    const children = tree.children(group);
    const rect = children.find((n) => tree.tag(n) === "rect");
    if (rect === undefined) continue;
    if (role === "node") {
      // A framed subroutine, for example, also has a rect but its rules meet square corners.
      if (
        tree.getAttr(rect, "rx") ||
        tree.getAttr(rect, "ry") ||
        children.some((n) => n !== rect && tree.tag(n) !== "text")
      ) {
        continue;
      }
      tree.setAttr(rect, "rx", 7);
    } else {
      if (!tree.getAttr(rect, "rx") && !tree.getAttr(rect, "ry")) tree.setAttr(rect, "rx", 16);
      if (!tree.getAttr(rect, "stroke-dasharray")) tree.setAttr(rect, "stroke-dasharray", dash);
    }
  }
}

// Only the filled synchronous head has three vertices and a 1px outline in Mermaid 13.
// Keep the tip fixed even for self calls, without changing async, cross or half heads.
function compactSignalHead(tree: SvgTree, head: SvgNode) {
  if (tree.getAttr(head, "stroke-width") !== "1") return;
  const points = tree.getAttr(head, "points")?.split(" ");
  if (points?.length !== 3) return;
  const [a, tip, b] = points.map(readPoint);
  if (!a || !tip || !b) return;
  const wing = ([x, y]: typeof a) => [tip[0] + (x - tip[0]) * 0.72, tip[1] + (y - tip[1]) * 0.72];
  tree.setAttr(head, "points", [...wing(a), ...tip, ...wing(b)]);
  tree.setAttr(head, "stroke", "none");
}

function styleSequence(tree: SvgTree, p: Palette) {
  // The SDK shares signalColor between the line and disc. Keep its radius for multi-digit numbers.
  for (const disc of tree.find({ tag: "circle", class: "sequenceNumberCircle" })) {
    tree.setAttr(disc, "fill", checkColor(p.label));
    tree.setAttr(disc, "stroke", checkColor(p.labelBorder));
    tree.setAttr(disc, "stroke-width", 1);
  }
  for (const line of tree.find({ tag: "line", class: "actor-line" })) {
    tree.setAttr(line, "stroke-width", 1);
    tree.setAttr(line, "stroke-dasharray", dash);
  }
  const reply = checkColor(p.reply);
  for (const line of tree.find({ class: "messageLine1" })) {
    const parent = tree.parent(line);
    if (parent === undefined || tree.getAttr(parent, "class") !== "message") continue;
    tree.setAttr(line, "stroke", reply);
    for (const head of tree.children(parent)) {
      if (tree.getAttr(head, "class") !== "arrowhead") continue;
      if (tree.getAttr(head, "stroke") && tree.getAttr(head, "stroke") !== "none") tree.setAttr(head, "stroke", reply);
      if (tree.tag(head) === "polygon" && tree.getAttr(head, "fill") !== "none") tree.setAttr(head, "fill", reply);
    }
  }
  for (const head of tree.find({ tag: "polygon", class: "arrowhead" })) compactSignalHead(tree, head);
}

export const diagramStyle: ExtensionPlugin = {
  kind: "extension",
  id: "suco-diagram-style",
  postRender(tree, ctx) {
    const mode = ctx.config.darkMode ? "dark" : "light";
    // The flowchart plugin also handles other detectors such as swimlane.
    if (ctx.config.theme !== baseTheme[mode]) return;
    const p = palettes[mode];
    if (ctx.diagram === "flowchart") styleFlowchart(tree, p);
    if (ctx.diagram === "state") styleLinks(tree, p, "transition");
    if (ctx.diagram === "sequence") styleSequence(tree, p);
    if (ctx.diagram === "class" || ctx.diagram === "er") styleEdgeLabels(tree, p);
    if (ctx.diagram === "gantt" && mode === "dark") {
      // Mermaid 13 hardcodes navy for linked task labels, even in static output.
      for (const label of tree.find({ class: "clickable" })) {
        if (
          tree.getAttr(label, "fill") === "#003163" &&
          tree.getAttr(label, "class")?.startsWith("clickable taskText")
        ) {
          tree.setAttr(label, "fill", checkColor(p.ink));
        }
      }
    }
  },
};
