import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  layoutUiFlowchart,
  UI_FLOWCHART_MAX_CANVAS_HEIGHT,
  UI_FLOWCHART_MAX_CANVAS_WIDTH,
  UI_FLOWCHART_MAX_EDGES,
  UI_FLOWCHART_MAX_NODES,
  type UiFlowEdge,
  type UiFlowNode,
} from "./uiFlowchartLayout.ts";

const node = (id: string, label: string, subtitle?: string): UiFlowNode => ({
  id,
  label,
  shape: "rounded",
  tone: "neutral",
  ...(subtitle !== undefined ? { subtitle } : {}),
});

function assertBoundedLayout(layout: ReturnType<typeof layoutUiFlowchart>, nodeCount: number, edgeCount: number) {
  assert.ok(Number.isFinite(layout.width) && layout.width > 0 && layout.width <= UI_FLOWCHART_MAX_CANVAS_WIDTH);
  assert.ok(Number.isFinite(layout.height) && layout.height > 0 && layout.height <= UI_FLOWCHART_MAX_CANVAS_HEIGHT);
  assert.equal(layout.nodes.length, nodeCount);
  assert.equal(layout.edges.length, edgeCount);
  for (const n of layout.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.width) && Number.isFinite(n.height));
    assert.ok(n.x >= 0 && n.y >= 0 && n.width > 0 && n.height > 0);
    assert.ok(n.x + n.width <= layout.width + 0.01 && n.y + n.height <= layout.height + 0.01);
  }
  for (const e of layout.edges) {
    assert.ok(e.points.length >= 2);
    for (const p of e.points) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
      assert.ok(p.x >= 0 && p.x <= layout.width && p.y >= 0 && p.y <= layout.height);
    }
  }
}

describe("uiFlowchartLayout", () => {
  test("terminates with finite bounds on sourceless cycles, 2-node loops, and self-loops", () => {
    const loopNodes = [node("plan", "规划"), node("exec", "执行"), node("verify", "验证")];
    const loopEdges: UiFlowEdge[] = [
      { from: "plan", to: "exec" },
      { from: "exec", to: "verify" },
      { from: "verify", to: "plan", label: "重试", dashed: true },
      { from: "exec", to: "exec", label: "自检" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, loopNodes, loopEdges);
      assertBoundedLayout(layout, loopNodes.length, loopEdges.length);
      assert.equal(layout.edges.filter((e) => e.isBackEdge).length, 2);
    }
    const mutualNodes = [node("a", "A"), node("b", "B")];
    const mutualEdges: UiFlowEdge[] = [
      { from: "a", to: "b" },
      { from: "b", to: "a", label: "回退" },
    ];
    const mutual = layoutUiFlowchart("TB", mutualNodes, mutualEdges);
    assertBoundedLayout(mutual, 2, 2);
    assert.equal(mutual.edges.filter((e) => e.isBackEdge).length, 1);
  });

  test("bounds canvas <= 1120x760 with finite coordinates on max-scale 24-node / 48-edge graphs", () => {
    const nodes = Array.from({ length: UI_FLOWCHART_MAX_NODES }, (_, i) =>
      node(`n${i}`, `节点 ${i + 1}`, `说明 ${i + 1}`),
    );
    const chain: UiFlowEdge[] = Array.from({ length: UI_FLOWCHART_MAX_NODES - 1 }, (_, i) => ({
      from: `n${i}`,
      to: `n${i + 1}`,
      label: `e${i}`,
    }));
    const dense: UiFlowEdge[] = [...chain];
    for (let i = 0; dense.length < UI_FLOWCHART_MAX_EDGES; i++) {
      dense.push({
        from: `n${(i * 3 + 5) % UI_FLOWCHART_MAX_NODES}`,
        to: `n${(i * 2) % UI_FLOWCHART_MAX_NODES}`,
        label: `x${i}`,
        dashed: i % 2 === 0,
      });
    }
    for (const dir of ["TB", "LR"] as const) {
      assertBoundedLayout(layoutUiFlowchart(dir, nodes, chain), nodes.length, chain.length);
      assertBoundedLayout(layoutUiFlowchart(dir, nodes, []), nodes.length, 0);
      assertBoundedLayout(layoutUiFlowchart(dir, nodes, dense), nodes.length, dense.length);
    }
  });
});
