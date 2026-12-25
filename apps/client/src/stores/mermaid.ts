// A deliberately small Mermaid grammar. Consume every statement or keep the original code block.
// Labels are literal text, never Suco UI templates, HTML, links or executable Mermaid directives.
import {
  layoutUiFlowchart,
  UI_FLOWCHART_MAX_EDGES,
  UI_FLOWCHART_MAX_NODES,
  type UiFlowchartNode,
  type UiFlowEdge,
  type UiFlowNode,
} from "@suco/shared";

const shapes = [
  ["([", "])", "pill"],
  ["[", "]", "rect"],
  ["(", ")", "rounded"],
  ["{", "}", "diamond"],
] as const;

export function parseMermaidFlowchart(source: string): UiFlowchartNode | null {
  if (source.length > 16384) return null;
  let rest = source.trimStart();
  const nodes = new Map<string, UiFlowNode>();
  const edges: UiFlowEdge[] = [];

  function advance(count: number) {
    rest = rest.slice(count).replace(/^[ \t]+/, "");
  }

  function take(token: string): boolean {
    if (!rest.startsWith(token)) return false;
    advance(token.length);
    return true;
  }

  function label(end: string): string | null {
    const quoted = take('"');
    const index = rest.indexOf(quoted ? '"' : end);
    if (index <= 0 || index > 120) return null;
    const text = rest.slice(0, index);
    if (!text.trim() || /[\r\n`]|<[^>]*>/.test(text) || (!quoted && /[[\]{}()"|]/.test(text))) return null;
    advance(index + (quoted ? 1 : 0));
    return take(end) ? text.trim() : null;
  }

  function node(): string | null {
    const id = /^[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*/u.exec(rest)?.[0];
    if (
      !id ||
      id.length > 80 ||
      /^(end|subgraph|direction|style|classDef|class|click|linkStyle|graph|flowchart)$/i.test(id)
    )
      return null;
    advance(id.length);
    for (const [open, close, shape] of shapes) {
      if (!take(open)) continue;
      // Other Mermaid shapes (e.g. parallelograms) must not silently turn into rectangles.
      if (open === "[" && /^[/\\]/.test(rest)) return null;
      const text = label(close);
      if (!text) return null;
      nodes.set(id, { id, label: text, shape, tone: "neutral" });
      return id;
    }
    if (!nodes.has(id)) nodes.set(id, { id, label: id, shape: "rect", tone: "neutral" });
    return id;
  }

  function skipComments(): boolean {
    rest = rest.trimStart();
    while (rest.startsWith("%%")) {
      if (rest.startsWith("%%{")) return false;
      const newline = rest.indexOf("\n");
      rest = newline < 0 ? "" : rest.slice(newline + 1).trimStart();
    }
    return true;
  }

  if (!skipComments()) return null;
  const header = /^(?:flowchart|graph)[ \t]+(TD|TB|LR)(?=[ \t]*[;\r\n])/.exec(rest);
  if (!header) return null;
  const direction = header[1] === "LR" ? "LR" : "TB";
  advance(header[0].length);
  take(";");

  while (rest) {
    if (!skipComments()) return null;
    if (!rest) break;
    let from = node();
    if (!from || nodes.size > UI_FLOWCHART_MAX_NODES) return null;
    while (rest.startsWith("--") || rest.startsWith("-.->")) {
      if (edges.length >= UI_FLOWCHART_MAX_EDGES) return null;
      const dashed = take("-.->");
      let text: string | null = null;
      if (dashed || take("-->")) {
        if (take("|")) {
          text = label("|");
          if (!text) return null;
        }
      } else {
        if (!take("--") || rest.startsWith("-")) return null;
        text = label("-->");
        if (!text) return null;
      }
      const to = node();
      if (!to || nodes.size > UI_FLOWCHART_MAX_NODES) return null;
      edges.push({ from, to, ...(text ? { label: text } : {}), ...(dashed ? { dashed } : {}) });
      from = to;
    }
    if (rest && !take(";") && !/^[\r\n]/.test(rest)) return null;
  }

  if (!nodes.size) return null;
  const definitions = [...nodes.values()];
  try {
    const layout = layoutUiFlowchart(direction, definitions, edges);
    return { type: "flowchart", direction, nodes: definitions, edges, layout };
  } catch (error) {
    // The bounded native layout may reject a graph with too many return lanes.
    console.warn("Mermaid layout failed", error);
    return null;
  }
}
