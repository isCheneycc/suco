import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  FLOWCHART_EDGE_LABEL_MAX_WIDTH,
  flowchartEdgeLabelWidth,
  isDynamicFlowchartEdgeLabel,
  layoutUiFlowchart,
  resolveUiFlowchartDiamondTextBox,
  UI_FLOWCHART_MAX_CANVAS_HEIGHT,
  UI_FLOWCHART_MAX_CANVAS_WIDTH,
  UI_FLOWCHART_MAX_EDGES,
  UI_FLOWCHART_MAX_NODES,
  type UiFlowEdge,
  type UiFlowNode,
} from "./uiFlowchartLayout.ts";

function makeNode(
  id: string,
  label: string,
  extra?: Partial<Pick<UiFlowNode, "subtitle" | "shape" | "tone" | "color">>,
): UiFlowNode {
  return {
    id,
    label,
    shape: extra?.shape ?? "rounded",
    tone: extra?.tone ?? "neutral",
    ...(extra?.subtitle !== undefined ? { subtitle: extra.subtitle } : {}),
    ...(extra?.color !== undefined ? { color: extra.color } : {}),
  };
}

function assertLayoutValidAndRoundTrips(
  layout: ReturnType<typeof layoutUiFlowchart>,
  nodes: readonly UiFlowNode[],
  edges: readonly UiFlowEdge[],
) {
  assert.ok(layout.width > 0 && layout.width <= UI_FLOWCHART_MAX_CANVAS_WIDTH, `width=${layout.width}`);
  assert.ok(layout.height > 0 && layout.height <= UI_FLOWCHART_MAX_CANVAS_HEIGHT, `height=${layout.height}`);
  assert.equal(layout.nodes.length, nodes.length);
  assert.equal(layout.edges.length, edges.length);
  for (const n of layout.nodes) {
    assert.ok(n.x >= 0 && n.y >= 0 && n.width > 0 && n.height > 0);
    assert.ok(n.x + n.width <= layout.width + 0.01, `node ${n.id} exceeds width`);
    assert.ok(n.y + n.height <= layout.height + 0.01, `node ${n.id} exceeds height`);
  }
  for (const e of layout.edges) {
    assert.ok(e.points.length >= 2);
    for (const p of e.points) {
      assert.ok(p.x >= 0 && p.x <= layout.width && p.y >= 0 && p.y <= layout.height);
    }
    if (e.labelPoint) {
      assert.ok(
        e.labelPoint.x >= 0 && e.labelPoint.x <= layout.width && e.labelPoint.y >= 0 && e.labelPoint.y <= layout.height,
      );
    }
  }
  const roundTripped = JSON.parse(JSON.stringify(layout)) as unknown;
  assert.deepEqual(roundTripped, layout);
}

function estimateTestBoxWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += ch.charCodeAt(0) > 127 ? 11 : 6.5;
  return Math.min(160, Math.max(16, Math.ceil(w) + 8));
}

function testRectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
  margin = 0,
): boolean {
  return (
    a.x < b.x + b.width + margin &&
    a.x + a.width > b.x - margin &&
    a.y < b.y + b.height + margin &&
    a.y + a.height > b.y - margin
  );
}

function testSegHitsRect(
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  r: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    Math.max(p0.x, p1.x) > r.x &&
    Math.min(p0.x, p1.x) < r.x + r.width &&
    Math.max(p0.y, p1.y) > r.y &&
    Math.min(p0.y, p1.y) < r.y + r.height
  );
}

function assertOuterLabelsClear(
  layout: ReturnType<typeof layoutUiFlowchart>,
  edges: readonly UiFlowEdge[],
  outerIndices: readonly number[],
  tag: string,
): void {
  const boxes: { edgeIdx: number; x: number; y: number; width: number; height: number }[] = [];
  for (const idx of outerIndices) {
    const edgeLayout = layout.edges[idx]!;
    const text = edges[edgeLayout.edgeIndex]?.label?.trim();
    assert.ok(text && edgeLayout.labelPoint, `${tag}: missing labelPoint on outer edge ${idx}`);
    const width = estimateTestBoxWidth(text);
    const height = 16;
    const box = {
      edgeIdx: idx,
      x: edgeLayout.labelPoint.x - width / 2,
      y: edgeLayout.labelPoint.y - height / 2,
      width,
      height,
    };
    assert.ok(
      box.x >= 2 && box.x + box.width <= layout.width - 2 && box.y >= 2 && box.y + box.height <= layout.height - 2,
      `${tag}: outer label "${text}" clipped canvas bounds (${box.x}..${box.x + box.width}, ${box.y}..${box.y + box.height}) in ${layout.width}x${layout.height}`,
    );
    for (const node of layout.nodes) {
      assert.equal(testRectsOverlap(box, node, 1), false, `${tag}: outer label "${text}" overlaps node ${node.id}`);
    }
    for (let otherIdx = 0; otherIdx < layout.edges.length; otherIdx++) {
      if (otherIdx === idx) continue;
      const pts = layout.edges[otherIdx]!.points;
      for (let s = 0; s < pts.length - 1; s++) {
        assert.equal(
          testSegHitsRect(pts[s]!, pts[s + 1]!, box),
          false,
          `${tag}: outer label "${text}" intersects edge ${otherIdx} seg #${s}`,
        );
      }
    }
    for (const prev of boxes) {
      assert.equal(
        testRectsOverlap(box, prev, 4),
        false,
        `${tag}: outer label "${text}" overlaps outer label on edge ${prev.edgeIdx}`,
      );
    }
    boxes.push(box);
  }
}

function fourStateGraph() {
  const stateNodes = [
    makeNode("inherit", "继承设备偏好", { subtitle: "inherit", shape: "rect" }),
    makeNode("overview", "停靠概览", { subtitle: "overview", shape: "rect" }),
    makeNode("closed", "右栏收起", { subtitle: "closed · 可保留标签", shape: "rect" }),
    makeNode("workbench", "工作台展开", { subtitle: "workbench", shape: "rect" }),
  ];
  const stateEdges: UiFlowEdge[] = [
    { from: "inherit", to: "overview", label: "默认显示" },
    { from: "inherit", to: "closed", label: "默认隐藏" },
    { from: "overview", to: "closed", label: "收起概览" },
    { from: "overview", to: "workbench", label: "打开文件标签" },
    { from: "closed", to: "workbench", label: "恢复标签" },
    { from: "closed", to: "overview", label: "点击概览" },
    { from: "workbench", to: "closed", label: "收起工作台" },
    { from: "workbench", to: "overview", label: "关闭最后标签页" },
  ];
  const reorderedStateEdges: UiFlowEdge[] = [
    stateEdges[0]!,
    stateEdges[2]!,
    stateEdges[4]!,
    stateEdges[3]!,
    stateEdges[1]!,
    stateEdges[7]!,
    stateEdges[6]!,
    stateEdges[5]!,
  ];
  return { stateNodes, stateEdges, reorderedStateEdges };
}

function countOrthogonalCrossingsAndOverlaps(layout: ReturnType<typeof layoutUiFlowchart>) {
  const segments = layout.edges.flatMap((edge) =>
    edge.points.slice(1).map((end, i) => {
      const start = edge.points[i]!;
      const horizontal = start.y === end.y;
      const axis = horizontal ? "x" : "y";
      return {
        edge,
        horizontal,
        fixed: horizontal ? start.y : start.x,
        min: Math.min(start[axis], end[axis]),
        max: Math.max(start[axis], end[axis]),
      };
    }),
  );
  let total = 0;
  let involvingBackEdge = 0;
  let colinear = 0;
  for (const [i, a] of segments.entries()) {
    for (const b of segments.slice(i + 1)) {
      if (a.edge === b.edge) continue;
      if (a.horizontal === b.horizontal) {
        if (a.fixed === b.fixed && Math.max(a.min, b.min) < Math.min(a.max, b.max)) colinear++;
      } else if (a.min < b.fixed && b.fixed < a.max && b.min < a.fixed && a.fixed < b.max) {
        total++;
        if (a.edge.isBackEdge || b.edge.isBackEdge) involvingBackEdge++;
      }
    }
  }
  return { total, involvingBackEdge, colinear };
}

function lrLayerGapsOf(lay: ReturnType<typeof layoutUiFlowchart>, ids: readonly string[]) {
  return ids.slice(1).map((id, i) => {
    const a = lay.nodes.find((n) => n.id === ids[i]!)!;
    const b = lay.nodes.find((n) => n.id === id)!;
    return Math.round((b.x - (a.x + a.width)) * 10) / 10;
  });
}

function makeForkContinuationEdges(tailLabel: string): UiFlowEdge[] {
  return [
    { from: "0", to: "1" },
    { from: "1", to: "2" },
    { from: "1", to: "3" },
    { from: "1", to: "4" },
    { from: "2", to: "5" },
    { from: "3", to: "6" },
    { from: "6", to: "7", label: tailLabel },
  ];
}

function makeBlockedTailEdges(bcLabel?: string): UiFlowEdge[] {
  return [
    { from: "root", to: "a0" },
    { from: "root", to: "a1" },
    { from: "root", to: "a2" },
    { from: "a0", to: "b0" },
    { from: "a1", to: "b1", label: "是" },
    { from: "b0", to: "c0" },
    { from: "b1", to: "c1", ...(bcLabel ? { label: bcLabel } : {}) },
    { from: "c0", to: "d0" },
    { from: "c0", to: "d1" },
  ];
}

function makeScaledContinuationEdges(lbl: string): UiFlowEdge[] {
  return [
    ...Array.from({ length: 6 }, (_, i) => ({ from: `s${i}`, to: `s${i + 1}` })),
    { from: "s6", to: "f0" },
    { from: "s6", to: "f1" },
    { from: "s6", to: "f2" },
    { from: "f0", to: "m0" },
    { from: "f1", to: "m1" },
    { from: "m1", to: "end", label: lbl },
  ];
}

describe("uiFlowchartLayout", () => {
  test("lays out single-node and linear DAG flowcharts deterministically in TB and LR directions", () => {
    const single = [makeNode("start", "入口节点", { shape: "pill", tone: "accent" })];
    const singleTb = layoutUiFlowchart("TB", single, []);
    const singleTbAgain = layoutUiFlowchart("TB", single, []);
    assert.deepEqual(singleTb, singleTbAgain);
    assertLayoutValidAndRoundTrips(singleTb, single, []);
    assert.equal(singleTb.nodes[0]!.layer, 0);
    assert.equal(singleTb.nodes[0]!.order, 0);

    const nodes = [
      makeNode("client", "NSH Client", { subtitle: "QuickJS UI", shape: "rounded", tone: "info" }),
      makeNode("host", "Agent Host", { subtitle: "Fastify + SQLite", shape: "rect", tone: "accent" }),
      makeNode("check", "安全校验?", { shape: "diamond", tone: "warning" }),
      makeNode("render", "GPU 渲染", { shape: "pill", tone: "success" }),
    ];
    const edges: UiFlowEdge[] = [
      { from: "client", to: "host", label: "WS RPC" },
      { from: "host", to: "check", label: "预编译 IR" },
      { from: "check", to: "render", label: "通过" },
    ];

    const tb = layoutUiFlowchart("TB", nodes, edges);
    assertLayoutValidAndRoundTrips(tb, nodes, edges);
    const tbById = new Map(tb.nodes.map((n) => [n.id, n]));
    assert.equal(tbById.get("client")!.layer, 0);
    assert.equal(tbById.get("host")!.layer, 1);
    assert.equal(tbById.get("check")!.layer, 2);
    assert.equal(tbById.get("render")!.layer, 3);
    assert.ok(tbById.get("client")!.y < tbById.get("host")!.y);
    assert.ok(tbById.get("host")!.y < tbById.get("check")!.y);
    assert.ok(tbById.get("check")!.y < tbById.get("render")!.y);
    assert.ok(tb.edges.every((e) => e.arrowDirection === "down" && !e.isBackEdge && e.labelPoint !== undefined));

    const lr = layoutUiFlowchart("LR", nodes, edges);
    assertLayoutValidAndRoundTrips(lr, nodes, edges);
    const lrById = new Map(lr.nodes.map((n) => [n.id, n]));
    assert.ok(lrById.get("client")!.x < lrById.get("host")!.x);
    assert.ok(lrById.get("host")!.x < lrById.get("check")!.x);
    assert.ok(lrById.get("check")!.x < lrById.get("render")!.x);
    assert.ok(lr.edges.every((e) => e.arrowDirection === "right" && !e.isBackEdge && e.labelPoint !== undefined));
  });

  test("safely detects and routes cycles (2-node loop, 3-node sourceless cycle, and self-loop) without hanging", () => {
    const loopNodes = [
      makeNode("plan", "规划"),
      makeNode("exec", "执行"),
      makeNode("verify", "验证", { shape: "diamond" }),
    ];
    const loopEdges: UiFlowEdge[] = [
      { from: "plan", to: "exec" },
      { from: "exec", to: "verify" },
      { from: "verify", to: "plan", label: "重试", dashed: true },
      { from: "exec", to: "exec", label: "自检" },
    ];

    const tb = layoutUiFlowchart("TB", loopNodes, loopEdges);
    assertLayoutValidAndRoundTrips(tb, loopNodes, loopEdges);
    assert.equal(tb.edges[0]!.isBackEdge, false);
    assert.equal(tb.edges[1]!.isBackEdge, false);
    assert.equal(tb.edges[2]!.isBackEdge, true);
    // `exec` carries a far-side self-loop, so `verify -> plan` routes cleanly on the free near side (4 points, 0 crossings).
    assert.equal(tb.edges[2]!.points.length, 4);
    assert.equal(tb.edges[2]!.arrowDirection, "right");
    assert.equal(countOrthogonalCrossingsAndOverlaps(tb).total, 0);
    assert.ok(tb.edges[2]!.labelPoint !== undefined);
    assert.equal(tb.edges[3]!.isBackEdge, true);
    assert.equal(tb.edges[3]!.arrowDirection, "left");
    assert.ok(tb.edges[3]!.labelPoint !== undefined);

    const lr = layoutUiFlowchart("LR", loopNodes, loopEdges);
    assertLayoutValidAndRoundTrips(lr, loopNodes, loopEdges);
    assert.equal(lr.edges[2]!.isBackEdge, true);
    assert.equal(lr.edges[2]!.points.length, 4);
    assert.equal(lr.edges[2]!.arrowDirection, "down");
    assert.equal(countOrthogonalCrossingsAndOverlaps(lr).total, 0);
    assert.equal(lr.edges[3]!.isBackEdge, true);
    assert.equal(lr.edges[3]!.arrowDirection, "up");

    // 2-node mutual loop with no in-degree-0 source node.
    const mutualNodes = [makeNode("a", "A"), makeNode("b", "B")];
    const mutualEdges: UiFlowEdge[] = [
      { from: "a", to: "b" },
      { from: "b", to: "a", label: "回退" },
    ];
    const mutual = layoutUiFlowchart("TB", mutualNodes, mutualEdges);
    assertLayoutValidAndRoundTrips(mutual, mutualNodes, mutualEdges);
    assert.equal(mutual.edges.filter((e) => e.isBackEdge).length, 1);
  });

  test("reduces edge crossings via 2-round barycenter ordering and detours skip-layer edges cleanly", () => {
    // Deliberately list C before D in layer 1 while edges cross: A -> D, B -> C.
    const nodes = [
      makeNode("a", "Source A"),
      makeNode("b", "Source B"),
      makeNode("c", "Target C"),
      makeNode("d", "Target D"),
    ];
    const edges: UiFlowEdge[] = [
      { from: "a", to: "d" },
      { from: "b", to: "c" },
    ];
    const layout = layoutUiFlowchart("TB", nodes, edges);
    assertLayoutValidAndRoundTrips(layout, nodes, edges);
    const byId = new Map(layout.nodes.map((n) => [n.id, n]));
    // A (order 0) connects to D, B (order 1) connects to C -> barycenter places D before C (zero crossings).
    assert.ok(byId.get("a")!.order < byId.get("b")!.order);
    assert.ok(byId.get("d")!.order < byId.get("c")!.order);
    assert.ok(byId.get("d")!.x < byId.get("c")!.x);

    // Multi-layer skip edge A -> C over blocking node B detours cleanly via outer corridor (6 points).
    const skipNodes = [makeNode("a", "Step 1"), makeNode("b", "Step 2"), makeNode("c", "Step 3")];
    const skipEdges: UiFlowEdge[] = [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
      { from: "a", to: "c", label: "快路径" },
    ];
    const skipLayout = layoutUiFlowchart("TB", skipNodes, skipEdges);
    assertLayoutValidAndRoundTrips(skipLayout, skipNodes, skipEdges);
    assert.equal(skipLayout.edges[2]!.isBackEdge, false);
    assert.ok(skipLayout.edges[2]!.points.length >= 4);
    assert.ok(skipLayout.edges[2]!.labelPoint !== undefined);
  });

  test("a shared exit leaves the exclusive continuation straight in both directions and either input order", () => {
    const nodes = [
      makeNode("check", "condition", { shape: "diamond" }),
      makeNode("write", "next step"),
      makeNode("exit", "common", { shape: "pill" }),
      makeNode("end", "other", { tone: "error" }),
    ];
    const edges = [
      { from: "check", to: "exit", label: "skip" },
      { from: "check", to: "write" },
      { from: "write", to: "exit", label: "stop" },
      { from: "write", to: "end" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const cross = dir === "TB" ? "x" : "y";
      const along = dir === "TB" ? "y" : "x";
      for (const order of [edges, edges.toReversed()]) {
        const layout = layoutUiFlowchart(dir, nodes, order);
        assertLayoutValidAndRoundTrips(layout, nodes, order);
        const [check, write, exit, end] = layout.nodes;
        const center = (n: (typeof layout.nodes)[number]) => n[cross] + (dir === "TB" ? n.width : n.height) / 2;
        assert.equal(center(check!), center(write!));
        assert.equal(center(check!), center(end!));
        assert.ok(center(exit!) > center(end!));
        for (const edge of layout.edges.filter((e) => e.to !== "exit")) {
          assert.equal(edge.points.length, 2);
          for (const p of edge.points) assert.equal(p[cross], center(check!));
        }
        const bypass = layout.edges.find((e) => e.from === "check" && e.to === "exit")!.points;
        const stop = layout.edges.find((e) => e.from === "write" && e.to === "exit")!.points;
        assert.equal(bypass[0]![along], bypass[1]![along]);
        assert.equal(stop[0]![along], stop[1]![along]);
        assert.ok(bypass[1]![cross] > stop[1]![cross], "outer route must not cut through the inner branch");
      }
    }
  });

  test("a direct shortcut rejoins from the side, but a longer branch alone cannot claim the spine", () => {
    const nodes = [
      makeNode("a", "decision", { shape: "diamond" }),
      makeNode("b", "b"),
      makeNode("c", "c"),
      makeNode("d", "d"),
    ];
    for (const dir of ["TB", "LR"] as const) {
      const cross = dir === "TB" ? "x" : "y";
      const along = dir === "TB" ? "y" : "x";
      const bypass = layoutUiFlowchart(dir, nodes.slice(0, 3), [
        { from: "a", to: "b" },
        { from: "b", to: "c" },
        { from: "a", to: "c" },
      ]);
      assert.equal(bypass.edges[2]!.arrowDirection, dir === "TB" ? "left" : "up");
      assert.ok(bypass.edges.slice(0, 2).every((e) => e.points.length === 2));
      const fork = layoutUiFlowchart(dir, nodes, [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "c", to: "d" },
      ]);
      const first = fork.nodes[0]!;
      const [left, right] = fork.edges;
      assert.equal(left!.points[0]![cross], first[cross]);
      assert.equal(right!.points[0]![cross], first[cross] + (dir === "TB" ? first.width : first.height));
      for (const e of [left!, right!]) assert.equal(e.points[0]![along], e.points[1]![along]);
    }
  });

  test("nested decisions use free opposite vertices even when the layer gap is compact", () => {
    const nodes = ["start", "first", "stop", "second", "skip", "act", "finish"].map((id) =>
      makeNode(id, "A long label to require compact spacing", {
        shape: id === "first" || id === "second" ? "diamond" : "rounded",
        subtitle: id,
      }),
    );
    const edges = [
      { from: "start", to: "first" },
      { from: "first", to: "stop", label: "No" },
      { from: "first", to: "second", label: "Yes" },
      { from: "second", to: "skip", label: "No" },
      { from: "second", to: "act", label: "Yes" },
      { from: "act", to: "finish" },
    ];
    for (const order of [nodes, nodes.toReversed()]) {
      const layout = layoutUiFlowchart("LR", order, edges);
      assertLayoutValidAndRoundTrips(layout, order, edges);
      const decision = layout.nodes.find((node) => node.id === "second")!;
      const stop = layout.nodes.find((node) => node.id === "stop")!;
      const branches = layout.edges.filter((edge) => edge.from === "second");
      assert.deepEqual(
        new Set(branches.map((edge) => edge.points[0]!.y)),
        new Set([decision.y, decision.y + decision.height]),
      );
      for (const edge of branches) {
        const bend = edge.points.at(-2)!;
        assert.ok(edge.points.at(-1)!.x - bend.x > 20, "leave room for the rounded elbow and arrow");
        assert.ok(bend.y < stop.y || bend.y > stop.y + stop.height, "clear the terminal sibling");
      }
    }
  });

  test("repeated nested forks do not squeeze the nodes along the cross axis", () => {
    const nodes = Array.from({ length: 23 }, (_, i) =>
      makeNode(String(i), "condition", { shape: i % 2 || i === 22 ? "rounded" : "diamond", subtitle: "detail" }),
    );
    const edges = nodes.slice(1).map((node, i) => ({
      from: String(i - (i % 2)),
      to: node.id,
      label: i % 2 ? "Yes" : "No",
    }));
    for (const dir of ["TB", "LR"] as const) {
      const axis = dir === "TB" ? "width" : "height";
      const short = layoutUiFlowchart(dir, nodes.slice(0, 3), edges.slice(0, 2));
      const deep = layoutUiFlowchart(dir, nodes, edges);
      assertLayoutValidAndRoundTrips(deep, nodes, edges);
      assert.equal(deep.nodes[0]![axis], short.nodes[0]![axis]);
    }
  });

  test("keeps nearly aligned ports straight on asymmetric forks", () => {
    const nodes = [
      makeNode("root", "root"),
      makeNode("l", "l"),
      makeNode("m", "m"),
      makeNode("r", "r", { subtitle: "delegate_task" }),
    ];
    const edges = ["l", "m", "r"].map((to) => ({ from: "root", to }));
    const { edges: paths } = layoutUiFlowchart("TB", nodes, edges);
    assert.equal(paths[1]!.points.length, 2);
    assert.equal(paths[1]!.points[0]!.x, paths[1]!.points[1]!.x);
    assert.equal(paths[0]!.points[1]!.y, paths[2]!.points[1]!.y);
  });

  test("separates overlapping spans across forks, merges and nested bypasses in either direction", () => {
    const nodes = ["root", "direct", "invite", "split", "guest", "a", "b", "c", "join", "end"].map((id) =>
      makeNode(id, id),
    );
    const edges = [
      ...["direct", "invite", "split"].map((to) => ({ from: "root", to })),
      { from: "invite", to: "guest" },
      ...["a", "b", "c"].map((to) => ({ from: "split", to })),
      ...["a", "b", "c"].map((from) => ({ from, to: "join" })),
      ...["direct", "guest", "join"].map((from) => ({ from, to: "end" })),
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, nodes, edges);
      assertLayoutValidAndRoundTrips(layout, nodes, edges);
      const cross = dir === "TB" ? "x" : "y";
      const along = dir === "TB" ? "y" : "x";
      const bars: { lo: number; hi: number; at: number }[] = [];
      for (const { points, from, to } of layout.edges) {
        for (let i = 1; i < points.length; i++) {
          const a = points[i - 1]!;
          const b = points[i]!;
          if (a[cross] === b[cross]) continue;
          assert.equal(a[along], b[along]);
          const lo = Math.min(a[cross], b[cross]);
          const hi = Math.max(a[cross], b[cross]);
          for (const bar of bars) {
            if (bar.hi > lo && bar.lo < hi)
              assert.ok(Math.abs(bar.at - a[along]) >= 6, `${dir} crowded ${from} -> ${to}`);
          }
          bars.push({ lo, hi, at: a[along] });
        }
      }
      const left = Math.min(...layout.nodes.map((node) => node[cross]));
      assert.ok(layout.edges.find((edge) => edge.from === "direct")!.points[2]![cross] < left);
    }
  });

  test("a clear source corridor crosses skipped layers before turning, while a labeled merge stays on its axis", () => {
    const nodes = ["start", "bypass", "a", "b", "c", "merge", "output"].map((id) =>
      makeNode(id, id, {
        subtitle: id === "merge" ? "状态查询 · 追问 · 整合" : id === "output" ? "文字 · 代码 · 图表 · 交付物" : "item",
      }),
    );
    const edges = [
      ...["bypass", "a", "b", "c"].map((to) => ({ from: "start", to })),
      ...["a", "b", "c"].map((from) => ({ from, to: "merge" })),
      { from: "start", to: "output" },
      { from: "bypass", to: "output" },
      { from: "merge", to: "output", label: "主模型汇总回复" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, nodes, edges);
      const cross = dir === "TB" ? "x" : "y";
      const along = dir === "TB" ? "y" : "x";
      const merge = layout.nodes.find((n) => n.id === "merge")!;
      const bypass = layout.edges.find((e) => e.from === "bypass")!;
      const last = layout.edges.find((e) => e.from === "merge")!;
      assert.equal(bypass.points.length, 4);
      assert.equal(bypass.points[0]![cross], bypass.points[1]![cross]);
      assert.ok(bypass.points[1]![along] > merge[along] + (dir === "TB" ? merge.height : merge.width));
      assert.equal(last.points.length, 2);
      assert.equal(last.points[0]![cross], last.points[1]![cross]);
      assert.equal(last.labelPoint![cross], last.points[0]![cross]);
    }
  });

  test("keeps returning edges clear of off-center bypasses and ordinary branches", () => {
    const nodes = Array.from("0123", (id) => makeNode(id, id, { shape: "rect" }));
    // Opposing returns (3->1 on near, 2->0 on far) genuinely block single-side ports so 3->1 uses gap 0 in both TB & LR.
    const blockedPairs = ["01", "02", "13", "31", "20", "03"] as const;
    for (const dir of ["TB", "LR"] as const) {
      const edges = blockedPairs.map((pair) => ({ from: pair[0]!, to: pair[1]! }));
      const layout = layoutUiFlowchart(dir, nodes, edges);
      const along = dir === "TB" ? "y" : "x";
      const returning = layout.edges[3]!;
      assert.ok(returning.isBackEdge);
      assert.equal(returning.points.length, 6);
      const entry = returning.points[3]![along];
      for (const branch of layout.edges.filter((e) => e.from === "0")) {
        const distance = Math.abs(entry - branch.points[1]![along]);
        assert.ok(distance >= 6, `${dir}: return passes within ${distance}px of 0 -> ${branch.to}`);
      }
      assert.ok(returning.points[5]![along] - entry >= 20);
    }
    // Single-side free TB case (3->2 on far, symmetric skip 0->3 yields to near) eliminates the crossing cleanly.
    const freeTb = layoutUiFlowchart(
      "TB",
      nodes,
      ["01", "02", "23", "32", "03"].map((p) => ({ from: p[0]!, to: p[1]! })),
    );
    assert.equal(countOrthogonalCrossingsAndOverlaps(freeTb).total, 0);
    assert.equal(freeTb.edges[3]!.points.length, 4);
  });

  test("strictly bounds canvas dimensions <= 1120x760 on max-scale 24-node chains, wide fan-outs, and 48-edge graphs", () => {
    const chainNodes = Array.from({ length: UI_FLOWCHART_MAX_NODES }, (_, i) =>
      makeNode(`n${i}`, `阶段节点 ${i + 1}`, { subtitle: `详细说明子标题 ${i + 1}` }),
    );
    const chainEdges: UiFlowEdge[] = Array.from({ length: UI_FLOWCHART_MAX_NODES - 1 }, (_, i) => ({
      from: `n${i}`,
      to: `n${i + 1}`,
      label: `e${i}`,
    }));
    assertLayoutValidAndRoundTrips(layoutUiFlowchart("TB", chainNodes, chainEdges), chainNodes, chainEdges);
    assertLayoutValidAndRoundTrips(layoutUiFlowchart("LR", chainNodes, chainEdges), chainNodes, chainEdges);

    // 24-node wide single layer (no edges)
    assertLayoutValidAndRoundTrips(layoutUiFlowchart("TB", chainNodes, []), chainNodes, []);
    assertLayoutValidAndRoundTrips(layoutUiFlowchart("LR", chainNodes, []), chainNodes, []);

    // 24 nodes + 48 edges including back-edges and fan-out/fan-in
    const denseEdges: UiFlowEdge[] = [];
    for (let i = 0; i < UI_FLOWCHART_MAX_NODES - 1 && denseEdges.length < UI_FLOWCHART_MAX_EDGES; i++) {
      denseEdges.push({ from: `n${i}`, to: `n${i + 1}`, label: `f${i}` });
    }
    for (let i = 0; denseEdges.length < UI_FLOWCHART_MAX_EDGES; i++) {
      const from = `n${(i * 3 + 5) % UI_FLOWCHART_MAX_NODES}`;
      const to = `n${(i * 2) % UI_FLOWCHART_MAX_NODES}`;
      denseEdges.push({ from, to, label: `x${i}`, dashed: i % 2 === 0 });
    }
    assertLayoutValidAndRoundTrips(layoutUiFlowchart("TB", chainNodes, denseEdges), chainNodes, denseEdges);
    assertLayoutValidAndRoundTrips(layoutUiFlowchart("LR", chainNodes, denseEdges), chainNodes, denseEdges);
  });

  test("Stage 2.1b (S2): back-edges, skip-edges, and multiple self-loops never cut through unrelated node interiors or share gutter lanes", () => {
    const EPS = 0.5;
    const segmentHitsRectInterior = (
      p1: { readonly x: number; readonly y: number },
      p2: { readonly x: number; readonly y: number },
      rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
    ): boolean => {
      const rx1 = rect.x + EPS;
      const rx2 = rect.x + rect.width - EPS;
      const ry1 = rect.y + EPS;
      const ry2 = rect.y + rect.height - EPS;
      if (rx1 >= rx2 || ry1 >= ry2) return false;

      if (Math.abs(p1.y - p2.y) < 1e-6) {
        // Horizontal segment
        if (p1.y <= ry1 || p1.y >= ry2) return false;
        const sx1 = Math.min(p1.x, p2.x);
        const sx2 = Math.max(p1.x, p2.x);
        return sx2 > rx1 && sx1 < rx2;
      }
      if (Math.abs(p1.x - p2.x) < 1e-6) {
        // Vertical segment
        if (p1.x <= rx1 || p1.x >= rx2) return false;
        const sy1 = Math.min(p1.y, p2.y);
        const sy2 = Math.max(p1.y, p2.y);
        return sy2 > ry1 && sy1 < ry2;
      }
      return false;
    };

    const assertNoUnrelatedInteriorCrossings = (layout: ReturnType<typeof layoutUiFlowchart>, label: string) => {
      for (const edge of layout.edges) {
        for (let i = 0; i < edge.points.length - 1; i++) {
          const p1 = edge.points[i]!;
          const p2 = edge.points[i + 1]!;
          for (const node of layout.nodes) {
            if (node.id === edge.from || node.id === edge.to) continue;
            assert.equal(
              segmentHitsRectInterior(p1, p2, node),
              false,
              `${label}: edge ${edge.from}->${edge.to} seg #${i} (${p1.x},${p1.y})->(${p2.x},${p2.y}) intersects unrelated node ${node.id}`,
            );
          }
        }
      }
    };

    // 1. A -> B, A -> C, B -> A (TB and LR): B is on the free near boundary so B -> A takes a 4-point side port
    //    with 0 crossings, while a genuinely flanked middle branch M (A -> B/M/C, M -> A) falls back to 6-point inter-layer gap!
    const branchNodes = [makeNode("a", "Router"), makeNode("b", "Worker B"), makeNode("c", "Sibling C")];
    const branchEdges: UiFlowEdge[] = [
      { from: "a", to: "b" },
      { from: "a", to: "c" },
      { from: "b", to: "a", label: "retry", dashed: true },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, branchNodes, branchEdges);
      assertLayoutValidAndRoundTrips(layout, branchNodes, branchEdges);
      assertNoUnrelatedInteriorCrossings(layout, `branch-${dir}`);
      assert.equal(layout.edges[2]!.isBackEdge, true);
      assert.equal(layout.edges[2]!.points.length, 4);
      assert.equal(countOrthogonalCrossingsAndOverlaps(layout).total, 0);
    }
    const midBranchNodes = [
      makeNode("a", "Router"),
      makeNode("b", "Left B"),
      makeNode("m", "Middle M"),
      makeNode("c", "Right C"),
    ];
    const midBranchEdges: UiFlowEdge[] = [
      { from: "a", to: "b" },
      { from: "a", to: "m" },
      { from: "a", to: "c" },
      { from: "m", to: "a", label: "retry", dashed: true },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, midBranchNodes, midBranchEdges);
      assertLayoutValidAndRoundTrips(layout, midBranchNodes, midBranchEdges);
      assertNoUnrelatedInteriorCrossings(layout, `mid-branch-${dir}`);
      assert.equal(layout.edges[3]!.isBackEdge, true);
      assert.equal(layout.edges[3]!.points.length, 6);
    }

    // 2. Multiple self-loops on B alongside sibling C (TB and LR): zero intrusion into C + distinct polylines & labelPoints!
    const loopNodes = [makeNode("a", "Start"), makeNode("b", "Retryable"), makeNode("c", "Adjacent C")];
    const loopEdges: UiFlowEdge[] = [
      { from: "a", to: "b" },
      { from: "a", to: "c" },
      { from: "b", to: "b", label: "poll" },
      { from: "b", to: "b", label: "backoff" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, loopNodes, loopEdges);
      assertLayoutValidAndRoundTrips(layout, loopNodes, loopEdges);
      assertNoUnrelatedInteriorCrossings(layout, `multi-selfloop-${dir}`);
      const s1 = layout.edges[2]!;
      const s2 = layout.edges[3]!;
      assert.notDeepEqual(s1.points, s2.points, `${dir} multiple self-loops must have distinct polylines`);
      assert.ok(s1.labelPoint && s2.labelPoint);
      assert.notDeepEqual(s1.labelPoint, s2.labelPoint, `${dir} multiple self-loops must have distinct labelPoints`);
    }

    // 3. Combined skip-layer edge + back-edge (A -> B -> C, A -> C, C -> A): opposite outer gutters & 0 crossings!
    const comboNodes = [makeNode("a", "Ingress"), makeNode("b", "Middle"), makeNode("c", "Sink")];
    const comboEdges: UiFlowEdge[] = [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
      { from: "a", to: "c", label: "skip" },
      { from: "c", to: "a", label: "loop", dashed: true },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, comboNodes, comboEdges);
      assertLayoutValidAndRoundTrips(layout, comboNodes, comboEdges);
      assertNoUnrelatedInteriorCrossings(layout, `combo-${dir}`);
      const skipEdge = layout.edges[2]!;
      const backEdge = layout.edges[3]!;
      assert.equal(skipEdge.points.length, 6);
      assert.equal(backEdge.points.length, 4);
      assert.equal(countOrthogonalCrossingsAndOverlaps(layout).total, 0);
      // Skip edge uses far outer corridor (points[2]), back-edge uses opposite near outer corridor (points[1]).
      if (dir === "TB") {
        assert.notEqual(skipEdge.points[2]!.x, backEdge.points[1]!.x);
      } else {
        assert.notEqual(skipEdge.points[2]!.y, backEdge.points[1]!.y);
      }
    }
  });

  test("widens LR layerGap to 72px when any edge carries a non-blank label while keeping unlabeled LR at 56px and TB at 48px", () => {
    const nodes = [makeNode("a", "Input"), makeNode("b", "Output")];
    const unlabeledLr = layoutUiFlowchart("LR", nodes, [{ from: "a", to: "b" }]);
    const blankLabeledLr = layoutUiFlowchart("LR", nodes, [{ from: "a", to: "b", label: "   " }]);
    const labeledLr = layoutUiFlowchart("LR", nodes, [{ from: "a", to: "b", label: "HTTP" }]);
    const labeledTb = layoutUiFlowchart("TB", nodes, [{ from: "a", to: "b", label: "HTTP" }]);

    assertLayoutValidAndRoundTrips(unlabeledLr, nodes, [{ from: "a", to: "b" }]);
    assertLayoutValidAndRoundTrips(blankLabeledLr, nodes, [{ from: "a", to: "b", label: "   " }]);
    assertLayoutValidAndRoundTrips(labeledLr, nodes, [{ from: "a", to: "b", label: "HTTP" }]);
    assertLayoutValidAndRoundTrips(labeledTb, nodes, [{ from: "a", to: "b", label: "HTTP" }]);

    assert.equal(
      Math.round((unlabeledLr.nodes[1]!.x - (unlabeledLr.nodes[0]!.x + unlabeledLr.nodes[0]!.width)) * 10) / 10,
      56,
    );
    assert.equal(
      Math.round((blankLabeledLr.nodes[1]!.x - (blankLabeledLr.nodes[0]!.x + blankLabeledLr.nodes[0]!.width)) * 10) /
        10,
      56,
    );
    assert.equal(
      Math.round((labeledLr.nodes[1]!.x - (labeledLr.nodes[0]!.x + labeledLr.nodes[0]!.width)) * 10) / 10,
      72,
    );
    assert.equal(
      Math.round((labeledTb.nodes[1]!.y - (labeledTb.nodes[0]!.y + labeledTb.nodes[0]!.height)) * 10) / 10,
      48,
    );

    // 7 min-width (96px) labeled LR nodes in a chain overflow 72px (1152px > 1120px) and step down to 56px (1056px)
    // instead of collapsing straight to 22px compact spacing.
    const chain7Nodes = Array.from({ length: 7 }, (_, i) => makeNode(`c${i}`, `N${i}`));
    const chain7Edges: UiFlowEdge[] = Array.from({ length: 6 }, (_, i) => ({
      from: `c${i}`,
      to: `c${i + 1}`,
      label: `e${i}`,
    }));
    const chain7 = layoutUiFlowchart("LR", chain7Nodes, chain7Edges);
    assertLayoutValidAndRoundTrips(chain7, chain7Nodes, chain7Edges);
    assert.equal(chain7.width, 1056);
    assert.equal(Math.round((chain7.nodes[1]!.x - (chain7.nodes[0]!.x + chain7.nodes[0]!.width)) * 10) / 10, 56);
  });

  test("anchors diamond ports cleanly on the exact rhombus perimeter and aligns symmetric left/right branch elbows", () => {
    const nodes = [
      makeNode("run", "执行发布检查"),
      makeNode("check", "检查通过?", { shape: "diamond", tone: "warning" }),
      makeNode("prod", "发布到生产环境", { tone: "success" }),
      makeNode("fix", "修复问题", { tone: "error" }),
    ];
    const edges: UiFlowEdge[] = [
      { from: "run", to: "check" },
      { from: "check", to: "prod", label: "是" },
      { from: "check", to: "fix", label: "否" },
      { from: "fix", to: "run", label: "重新检查", dashed: true },
    ];
    const tb = layoutUiFlowchart("TB", nodes, edges);
    assertLayoutValidAndRoundTrips(tb, nodes, edges);

    const check = tb.nodes.find((n) => n.id === "check")!;
    const cx = check.x + check.width / 2;
    const cy = check.y + check.height / 2;
    const hw = check.width / 2;
    const hh = check.height / 2;

    const yesEdge = tb.edges[1]!;
    const noEdge = tb.edges[2]!;
    // Both branch start points lie strictly on the diamond rhombus boundary: |dx|/hw + |dy|/hh === 1 (no air gap!).
    for (const branch of [yesEdge, noEdge]) {
      const start = branch.points[0]!;
      const boundarySum = Math.abs(start.x - cx) / hw + Math.abs(start.y - cy) / hh;
      assert.ok(
        Math.abs(boundarySum - 1) < 0.03,
        `expected start (${start.x}, ${start.y}) on diamond boundary, got sum=${boundarySum}`,
      );
      assert.ok(start.y < check.y + check.height - 4, "separate diamond branches must clear the bottom vertex");
    }
    // Opposite-side forks turn at the exact same mid-gap Y coordinate (symmetric branches).
    assert.equal(yesEdge.points[1]!.y, noEdge.points[1]!.y);
    assert.equal(yesEdge.labelPoint!.y, noEdge.labelPoint!.y);

    // LR diamond decision branches also lie on exact rhombus right edge and turn at symmetric mid-gap X.
    const lrNodes = [
      makeNode("check", "检查通过?", { shape: "diamond", tone: "warning" }),
      makeNode("ok", "发布", { tone: "success" }),
      makeNode("err", "回滚", { tone: "error" }),
    ];
    const lrEdges: UiFlowEdge[] = [
      { from: "check", to: "ok", label: "是" },
      { from: "check", to: "err", label: "否" },
    ];
    const lr = layoutUiFlowchart("LR", lrNodes, lrEdges);
    assertLayoutValidAndRoundTrips(lr, lrNodes, lrEdges);
    const lrCheck = lr.nodes.find((n) => n.id === "check")!;
    const lcx = lrCheck.x + lrCheck.width / 2;
    const lcy = lrCheck.y + lrCheck.height / 2;
    const lhw = lrCheck.width / 2;
    const lhh = lrCheck.height / 2;
    for (const branch of lr.edges) {
      const start = branch.points[0]!;
      const boundarySum = Math.abs(start.x - lcx) / lhw + Math.abs(start.y - lcy) / lhh;
      assert.ok(Math.abs(boundarySum - 1) < 0.03, `LR diamond start off boundary: sum=${boundarySum}`);
    }
    assert.equal(lr.edges[0]!.points[1]!.x, lr.edges[1]!.points[1]!.x);

    // Must fix #1 regression: symmetric fork in gap 0 (D -> A, D -> B) + opposing returns (X -> A, Y -> B)
    // that genuinely block single-side ports so both re-enter via gap 0, keeping D -> A / D -> B symmetric while
    // offsetting return lanes away from their horizontal bar (zero colinearity) and preserving >= 20px drop.
    const loopForkNodes = [
      makeNode("d", "检查通过?", { shape: "diamond", tone: "warning" }),
      makeNode("a", "分支 A"),
      makeNode("b", "分支 B"),
      makeNode("x", "后续 X"),
      makeNode("y", "后续 Y"),
    ];
    const loopForkEdges: UiFlowEdge[] = [
      { from: "d", to: "a", label: "是" },
      { from: "d", to: "b", label: "否" },
      { from: "a", to: "x" },
      { from: "b", to: "y" },
      { from: "x", to: "a", label: "重试 A", dashed: true },
      { from: "y", to: "b", label: "重试 B", dashed: true },
    ];
    const loopForkTb = layoutUiFlowchart("TB", loopForkNodes, loopForkEdges);
    assertLayoutValidAndRoundTrips(loopForkTb, loopForkNodes, loopForkEdges);
    const forkLeftY = loopForkTb.edges[0]!.points[1]!.y;
    const forkRightY = loopForkTb.edges[1]!.points[1]!.y;
    const backEnterY = loopForkTb.edges[4]!.points[3]!.y;
    assert.equal(forkLeftY, forkRightY);
    assert.equal(loopForkTb.edges[4]!.points.length, 6);
    assert.ok(
      Math.abs(backEnterY - forkLeftY) >= 8,
      `back-edge enterY=${backEnterY} must stay separated from symmetric forkY=${forkLeftY}`,
    );
    // Back-edge entering an inter-layer node must also retain >= 20px straight terminal drop above the target.
    const backTargetA = loopForkTb.nodes.find((n) => n.id === "a")!;
    assert.ok(
      backTargetA.y - backEnterY >= 20,
      `inter-layer back-edge drop too short: target.y=${backTargetA.y}, enterY=${backEnterY}`,
    );
    // When only one outer branch loops back (`x -> a`), the free near side eliminates all 3 crossings.
    const singleLoopFork = layoutUiFlowchart("TB", loopForkNodes.slice(0, 4), [
      { from: "d", to: "a", label: "是" },
      { from: "d", to: "b", label: "否" },
      { from: "a", to: "x" },
      { from: "x", to: "a", label: "重试", dashed: true },
    ]);
    assert.equal(singleLoopFork.edges[3]!.points.length, 4);
    assert.equal(countOrthogonalCrossingsAndOverlaps(singleLoopFork).total, 0);

    // Back-edge returning into layer 0 (`fix -> run`) must reserve top start padding so its terminal vertical drop
    // is >= 24px (leaving >= 20px after 4px tip gap; chevron never collides with the rounded corner).
    const backToTop = tb.edges[3]!;
    const runNode = tb.nodes.find((n) => n.id === "run")!;
    const topDrop = backToTop.points[backToTop.points.length - 1]!.y - backToTop.points[backToTop.points.length - 2]!.y;
    assert.ok(runNode.y >= 36, `expected reserved top padding for layer-0 back-edge, got runNode.y=${runNode.y}`);
    assert.ok(topDrop >= 24, `layer-0 back-edge terminal drop too short: ${topDrop}`);

    // R4 Must fix: TB 8-node cycle (with 1 subtitle node) and LR 7-node cycle (with 1 wider node) must step down
    // to snug spacing (TB 36px / LR 44px) instead of jumping straight to 22px compact spacing.
    const tb8Nodes = Array.from({ length: 8 }, (_, i) =>
      makeNode(`t${i}`, `阶段 ${i + 1}`, i === 0 ? { subtitle: "初始化配置" } : undefined),
    );
    const tb8Edges: UiFlowEdge[] = [
      ...Array.from({ length: 7 }, (_, i) => ({ from: `t${i}`, to: `t${i + 1}`, label: `步${i + 1}` })),
      { from: "t7", to: "t0", label: "重试", dashed: true },
    ];
    const tb8 = layoutUiFlowchart("TB", tb8Nodes, tb8Edges);
    assertLayoutValidAndRoundTrips(tb8, tb8Nodes, tb8Edges);
    const tb8Gap = tb8.nodes[1]!.y - (tb8.nodes[0]!.y + tb8.nodes[0]!.height);
    assert.ok(tb8Gap >= 34, `TB 8-node cycle should preserve snug gap >= 34px, got ${tb8Gap}`);

    const lr7Nodes = Array.from({ length: 7 }, (_, i) =>
      makeNode(`l${i}`, i === 0 ? "构建流水线入口服务" : `节点${i + 1}`),
    );
    const lr7Edges: UiFlowEdge[] = [
      ...Array.from({ length: 6 }, (_, i) => ({ from: `l${i}`, to: `l${i + 1}`, label: `流${i + 1}` })),
      { from: "l6", to: "l0", label: "回退", dashed: true },
    ];
    const lr7 = layoutUiFlowchart("LR", lr7Nodes, lr7Edges);
    assertLayoutValidAndRoundTrips(lr7, lr7Nodes, lr7Edges);
    const lr7Gap = lr7.nodes[1]!.x - (lr7.nodes[0]!.x + lr7.nodes[0]!.width);
    assert.ok(lr7Gap >= 48, `LR 7-node cycle should preserve snug gap >= 48px, got ${lr7Gap}`);

    // R4/R5 Should fix #1/#2: genuine compact (<=22px) TB gap with 5 entering back-edges keeps >= 3px separation between lanes.
    const compact5BackNodes = [
      makeNode("d", "检查?", { shape: "diamond" }),
      makeNode("a", "分支 A"),
      makeNode("b", "分支 B"),
      ...Array.from({ length: 9 }, (_, i) => makeNode(`s${i + 1}`, `步骤 ${i + 1}`)),
    ];
    const compact5BackEdges: UiFlowEdge[] = [
      { from: "d", to: "a", label: "是" },
      { from: "d", to: "b", label: "否" },
      { from: "a", to: "s1" },
      ...Array.from({ length: 8 }, (_, i) => ({ from: `s${i + 1}`, to: `s${i + 2}` })),
      { from: "s5", to: "a", dashed: true },
      { from: "s6", to: "a", dashed: true },
      { from: "s7", to: "a", dashed: true },
      { from: "s8", to: "a", dashed: true },
      { from: "s9", to: "a", dashed: true },
    ];
    const compact5Back = layoutUiFlowchart("TB", compact5BackNodes, compact5BackEdges);
    assertLayoutValidAndRoundTrips(compact5Back, compact5BackNodes, compact5BackEdges);
    const compactGap =
      compact5Back.nodes.find((n) => n.id === "a")!.y -
      (compact5Back.nodes.find((n) => n.id === "d")!.y + compact5Back.nodes.find((n) => n.id === "d")!.height);
    assert.ok(compactGap <= 22.5, `expected compact gap <= 22.5px, got ${compactGap}`);
    const backYs = compact5Back.edges
      .slice(-5)
      .map((e) => e.points[3]!.y)
      .toSorted((a, b) => a - b);
    for (let i = 0; i < backYs.length - 1; i++) {
      assert.ok(backYs[i + 1]! - backYs[i]! >= 3, `back-edge lane gap ${i}-${i + 1} too tight: ${backYs.join(", ")}`);
    }
  });

  test("allocates outer corridor label space across multi-skip and multi-back-edge graphs in TB and LR without bloating unlabeled graphs", () => {
    // 1. 4-state graph with 2 skip edges + 3 back-edges (original & reordered) in both TB and LR.
    const { stateNodes, stateEdges, reorderedStateEdges } = fourStateGraph();
    const unlabeledStateEdges: UiFlowEdge[] = stateEdges.map(({ from, to }) => ({ from, to }));

    for (const dir of ["TB", "LR"] as const) {
      const labeled = layoutUiFlowchart(dir, stateNodes, stateEdges);
      assertLayoutValidAndRoundTrips(labeled, stateNodes, stateEdges);
      assertOuterLabelsClear(labeled, stateEdges, [1, 3, 5, 6, 7], `4-state-${dir}`);

      const reordered = layoutUiFlowchart(dir, stateNodes, reorderedStateEdges);
      assertLayoutValidAndRoundTrips(reordered, stateNodes, reorderedStateEdges);
      assertOuterLabelsClear(reordered, reorderedStateEdges, [3, 4, 5, 6, 7], `4-state-reordered-${dir}`);

      // Unlabeled version stays compact and does not bloat with label spacing.
      const unlabeled = layoutUiFlowchart(dir, stateNodes, unlabeledStateEdges);
      assertLayoutValidAndRoundTrips(unlabeled, stateNodes, unlabeledStateEdges);
      if (dir === "TB") {
        assert.ok(unlabeled.width < labeled.width - 80, `unlabeled TB=${unlabeled.width} vs labeled=${labeled.width}`);
      } else {
        assert.ok(unlabeled.height <= labeled.height, `unlabeled LR=${unlabeled.height} vs labeled=${labeled.height}`);
      }
    }

    // 2. Single long-labeled back-edge clears both the node column and the canvas edge in TB & LR.
    const singleBackNodes = [makeNode("a", "输入校验"), makeNode("b", "执行任务"), makeNode("c", "结果确认")];
    const singleBackEdges: UiFlowEdge[] = [
      { from: "a", to: "b", label: "提交" },
      { from: "b", to: "c", label: "完成" },
      { from: "c", to: "a", label: "失败后重新校验" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, singleBackNodes, singleBackEdges);
      assertLayoutValidAndRoundTrips(layout, singleBackNodes, singleBackEdges);
      assertOuterLabelsClear(layout, singleBackEdges, [2], `single-back-${dir}`);
    }

    // 3. Both near-side and far-side labeled outer corridors stay clear on both sides in TB & LR.
    const twoColNodes = [
      makeNode("a", "开始"),
      makeNode("b1", "左分支"),
      makeNode("b2", "右分支"),
      makeNode("c1", "左处理"),
      makeNode("c2", "右处理"),
      makeNode("d", "结束"),
    ];
    const twoColEdges: UiFlowEdge[] = [
      { from: "a", to: "b1" },
      { from: "a", to: "b2" },
      { from: "b1", to: "c1" },
      { from: "b2", to: "c2" },
      { from: "c1", to: "d" },
      { from: "c2", to: "d" },
      { from: "a", to: "c1", label: "跳过左分支" },
      { from: "a", to: "c2", label: "跳过右分支" },
      { from: "c1", to: "b1", label: "左分支重试" },
      { from: "c2", to: "b2", label: "右分支重试" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, twoColNodes, twoColEdges);
      assertLayoutValidAndRoundTrips(layout, twoColNodes, twoColEdges);
      assertOuterLabelsClear(layout, twoColEdges, [6, 7, 8, 9], `two-col-${dir}`);
    }
  });

  test("packs disjoint outer trunks and caps outer label expansion to canvas headroom without shrinking nodes", () => {
    // 1. 10-node chain with 8 staggered 2-layer back-edges reuses tracks instead of allocating 8 separate columns/rows.
    const chain10 = Array.from({ length: 10 }, (_, i) => makeNode(`n${i}`, `阶段 ${i}`));
    const back8Edges: UiFlowEdge[] = [
      ...Array.from({ length: 9 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
      ...Array.from({ length: 8 }, (_, i) => ({ from: `n${i + 2}`, to: `n${i}`, label: `回退到阶段${i}重试` })),
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, chain10, back8Edges);
      assertLayoutValidAndRoundTrips(layout, chain10, back8Edges);
      const trackCoords = new Set(layout.edges.slice(9).map((e) => (dir === "TB" ? e.points[2]!.x : e.points[2]!.y)));
      assert.ok(trackCoords.size <= 4, `${dir}: expected disjoint back-edges to reuse tracks, got ${trackCoords.size}`);
    }

    // 2. Wide 5-column TB graph + 6 overlapping long-labeled back-edges compresses only outer label allowance so nodes never shrink.
    const wideNodes = [
      makeNode("s", "统一入口网关"),
      ...Array.from({ length: 5 }, (_, i) => makeNode(`w${i}`, `并行处理服务节点 ${i}`, { shape: "rect" })),
      makeNode("e", "结果汇总输出"),
    ];
    const wideLabeledEdges: UiFlowEdge[] = [
      ...Array.from({ length: 5 }, (_, i) => ({ from: "s", to: `w${i}` })),
      ...Array.from({ length: 5 }, (_, i) => ({ from: `w${i}`, to: "e" })),
      ...Array.from({ length: 6 }, (_, i) => ({ from: "e", to: "s", label: `全链路异常回退重试路径${i}` })),
    ];
    const wideUnlabeledEdges: UiFlowEdge[] = wideLabeledEdges.map(({ from, to }) => ({ from, to }));
    const wideLabeled = layoutUiFlowchart("TB", wideNodes, wideLabeledEdges);
    const wideUnlabeled = layoutUiFlowchart("TB", wideNodes, wideUnlabeledEdges);
    assertLayoutValidAndRoundTrips(wideLabeled, wideNodes, wideLabeledEdges);
    assert.deepEqual(
      wideLabeled.nodes.map((n) => n.width),
      wideUnlabeled.nodes.map((n) => n.width),
      "outer label expansion must not force proportional node shrinking",
    );
    const wideTracks = wideLabeled.edges
      .slice(-6)
      .map((e) => e.points[2]!.x)
      .toSorted((a, b) => a - b);
    for (let i = 1; i < wideTracks.length; i++) {
      assert.ok(wideTracks[i]! - wideTracks[i - 1]! >= 19.9, `compressed tracks too tight: ${wideTracks.join(", ")}`);
    }

    // 3. 20 simultaneously overlapping long-labeled back-edges stay within 1120x760 and keep nodes at full width.
    const triNodes = [makeNode("a", "阶段一"), makeNode("b", "阶段二"), makeNode("c", "阶段三")];
    const dense20Labeled: UiFlowEdge[] = [
      { from: "a", to: "b" },
      { from: "b", to: "c" },
      ...Array.from({ length: 20 }, (_, i) => ({ from: "c", to: "a", label: `非常长的并发回退链路标签${i}` })),
    ];
    const dense20Unlabeled: UiFlowEdge[] = dense20Labeled.map(({ from, to }) => ({ from, to }));
    for (const dir of ["TB", "LR"] as const) {
      const labeled = layoutUiFlowchart(dir, triNodes, dense20Labeled);
      const unlabeled = layoutUiFlowchart(dir, triNodes, dense20Unlabeled);
      assertLayoutValidAndRoundTrips(labeled, triNodes, dense20Labeled);
      assert.deepEqual(
        labeled.nodes.map((n) => ({ w: n.width, h: n.height })),
        unlabeled.nodes.map((n) => ({ w: n.width, h: n.height })),
        `${dir}: 20 overlapping labeled back-edges must not shrink nodes`,
      );
    }
  });

  test("routes multi-return loops onto the free side with nested side ports, eliminating back-edge crossings regardless of input order", () => {
    const { stateNodes, stateEdges, reorderedStateEdges } = fourStateGraph();
    for (const dir of ["TB", "LR"] as const) {
      const cross = dir === "TB" ? "x" : "y";
      const along = dir === "TB" ? "y" : "x";
      for (const [variant, edges] of [
        ["ordered", stateEdges],
        ["reordered", reorderedStateEdges],
      ] as const) {
        const layout = layoutUiFlowchart(dir, stateNodes, edges);
        assertLayoutValidAndRoundTrips(layout, stateNodes, edges);
        const stats = countOrthogonalCrossingsAndOverlaps(layout);
        assert.equal(stats.colinear, 0, `${dir} ${variant}: unexpected colinear overlap`);
        assert.equal(stats.involvingBackEdge, 0, `${dir} ${variant}: back-edges must not cross any line`);
        assert.ok(stats.total <= 1, `${dir} ${variant}: expected <= 1 total crossing, got ${stats.total}`);

        // Main-spine edges freed from back-edge ports remain straight 2-point lines.
        for (const [from, to] of [
          ["inherit", "overview"],
          ["closed", "workbench"],
        ] as const) {
          const edge = layout.edges.find((e) => e.from === from && e.to === to)!;
          assert.equal(edge.points.length, 2, `${dir} ${variant}: ${from}->${to} should be straight`);
          assert.equal(edge.points[0]![cross], edge.points[1]![cross]);
        }

        // Back-edges enter directly from the free near side, short spans inner and long spans outer,
        // with outgoing ports separated cleanly before incoming ports on shared nodes.
        const closedToOverview = layout.edges.find((e) => e.from === "closed" && e.to === "overview")!;
        const workToClosed = layout.edges.find((e) => e.from === "workbench" && e.to === "closed")!;
        const workToOverview = layout.edges.find((e) => e.from === "workbench" && e.to === "overview")!;
        for (const b of [closedToOverview, workToClosed, workToOverview]) {
          assert.equal(b.isBackEdge, true);
          assert.equal(b.points.length, 4);
          assert.equal(b.arrowDirection, dir === "TB" ? "right" : "down");
        }
        assert.ok(
          workToOverview.points[1]![cross] < closedToOverview.points[1]![cross],
          `${dir} ${variant}: longer back-edge must sit outside shorter back-edge`,
        );
        assert.equal(closedToOverview.points[1]![cross], workToClosed.points[1]![cross]);
        assert.ok(
          workToClosed.points[3]![along] - closedToOverview.points[0]![along] >= 13,
          `${dir} ${variant}: outgoing and incoming side ports on closed must stay distinct`,
        );
        assert.ok(
          closedToOverview.points[3]![along] - workToOverview.points[3]![along] >= 13,
          `${dir} ${variant}: outer incoming port on overview must sit before inner incoming port`,
        );
        assert.ok(
          workToOverview.points[0]![along] - workToClosed.points[0]![along] >= 13,
          `${dir} ${variant}: inner outgoing port on workbench must sit before outer outgoing port`,
        );
      }
    }
  });

  test("respects shape, self-loop, and multi-column boundaries when choosing side-port back-edge routing", () => {
    // 1. Pure multi-back-edge chain (0 forward skips) keeps back-edges on the conventional far side with 0 crossings.
    const chainNodes = [makeNode("a", "草稿"), makeNode("b", "审核"), makeNode("c", "发布"), makeNode("d", "归档")];
    const chainEdges: UiFlowEdge[] = [
      { from: "a", to: "b", label: "提交" },
      { from: "b", to: "c", label: "通过" },
      { from: "c", to: "d", label: "完成" },
      { from: "b", to: "a", label: "打回草稿" },
      { from: "c", to: "b", label: "退回审核" },
      { from: "d", to: "a", label: "重新编辑" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, chainNodes, chainEdges);
      assertLayoutValidAndRoundTrips(layout, chainNodes, chainEdges);
      const stats = countOrthogonalCrossingsAndOverlaps(layout);
      assert.equal(stats.total, 0, `chain-3back ${dir}: expected 0 crossings, got ${stats.total}`);
      assert.equal(stats.colinear, 0);
      for (const b of layout.edges.slice(3)) {
        assert.equal(b.points.length, 4);
        assert.equal(b.arrowDirection, dir === "TB" ? "left" : "up");
      }
      assertOuterLabelsClear(layout, chainEdges, [3, 4, 5], `chain-3back-${dir}`);
    }

    // 2. Far-side self-loop shifts multi-back-edges onto the free near side with 0 crossings.
    const selfLoopNodes = [
      makeNode("a", "初始化", { shape: "rect" }),
      makeNode("b", "运行中", { shape: "rect" }),
      makeNode("c", "校验", { shape: "rect" }),
    ];
    const selfLoopEdges: UiFlowEdge[] = [
      { from: "a", to: "b", label: "启动" },
      { from: "b", to: "c", label: "检查" },
      { from: "b", to: "b", label: "自检" },
      { from: "b", to: "a", label: "重置" },
      { from: "c", to: "a", label: "完全回退" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, selfLoopNodes, selfLoopEdges);
      assertLayoutValidAndRoundTrips(layout, selfLoopNodes, selfLoopEdges);
      const stats = countOrthogonalCrossingsAndOverlaps(layout);
      assert.equal(stats.total, 0, `selfloop-multi-back ${dir}: expected 0 crossings`);
      assert.equal(stats.colinear, 0);
      for (const b of layout.edges.slice(3)) {
        assert.equal(b.points.length, 4);
        assert.equal(b.arrowDirection, dir === "TB" ? "right" : "down");
      }
    }

    // 3. Diamond / TB pill allow 1 centered side port, while >=2 ports on a TB pill safely fall back to 6-point routing,
    // and LR pill keeps multiple ports inside its flat top/bottom segment.
    const shapeNodes = [
      makeNode("a", "开始", { shape: "pill", tone: "accent" }),
      makeNode("b", "判定?", { shape: "diamond", tone: "warning" }),
      makeNode("c", "执行", { shape: "rounded" }),
      makeNode("d", "结束", { shape: "pill", tone: "success" }),
    ];
    const onePortEdges: UiFlowEdge[] = [
      { from: "a", to: "b", label: "进入" },
      { from: "b", to: "c", label: "通过" },
      { from: "c", to: "d", label: "完成" },
      { from: "a", to: "c", label: "直达" },
      { from: "b", to: "a", label: "重试入口" },
      { from: "d", to: "c", label: "重新执行" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const layout = layoutUiFlowchart(dir, shapeNodes, onePortEdges);
      assertLayoutValidAndRoundTrips(layout, shapeNodes, onePortEdges);
      assert.equal(countOrthogonalCrossingsAndOverlaps(layout).total, 0);
      const bToA = layout.edges[4]!;
      const bNode = layout.nodes[1]!;
      assert.equal(bToA.points.length, 4);
      if (dir === "TB") {
        assert.equal(bToA.points[0]!.x, bNode.x);
        assert.equal(bToA.points[0]!.y, bNode.y + bNode.height / 2);
      } else {
        assert.equal(bToA.points[0]!.x, bNode.x + bNode.width / 2);
        assert.equal(bToA.points[0]!.y, bNode.y);
      }
    }
    const twoPortOnPillEdges: UiFlowEdge[] = [...onePortEdges, { from: "d", to: "a", label: "回起点" }];
    const tbPillFallback = layoutUiFlowchart("TB", shapeNodes, twoPortOnPillEdges);
    assertLayoutValidAndRoundTrips(tbPillFallback, shapeNodes, twoPortOnPillEdges);
    assert.equal(tbPillFallback.edges[4]!.points.length, 6, "TB pill with >=2 back ports must fall back to 6-point");

    const lrPillSide = layoutUiFlowchart("LR", shapeNodes, twoPortOnPillEdges);
    assertLayoutValidAndRoundTrips(lrPillSide, shapeNodes, twoPortOnPillEdges);
    assert.equal(countOrthogonalCrossingsAndOverlaps(lrPillSide).total, 0);
    const pillA = lrPillSide.nodes[0]!;
    const flatLeft = pillA.x + pillA.height / 2 - 0.1;
    const flatRight = pillA.x + pillA.width - pillA.height / 2 + 0.1;
    for (const edge of [lrPillSide.edges[4]!, lrPillSide.edges[6]!]) {
      assert.equal(edge.points.length, 4);
      const entryX = edge.points[3]!.x;
      assert.ok(
        entryX >= flatLeft && entryX <= flatRight,
        `LR pill port ${entryX} left flat span [${flatLeft},${flatRight}]`,
      );
    }

    // 4. Multi-column reachability: when all touched endpoints sit on the near boundary of their own layers
    //    (s, l, e), side-port routing eliminates the crossings cleanly (4 points, 0 crossings); when opposing
    //    branches (l and r) both return, neither side is unobstructed so routing falls back cleanly to 6-point.
    const multiColNodes = [
      makeNode("s", "入口"),
      makeNode("l", "左支路", { shape: "rect" }),
      makeNode("r", "右支路", { shape: "rect" }),
      makeNode("e", "汇合"),
    ];
    const nearReachableEdges: UiFlowEdge[] = [
      { from: "s", to: "l", label: "A" },
      { from: "s", to: "r", label: "B" },
      { from: "l", to: "e" },
      { from: "r", to: "e" },
      { from: "l", to: "s", label: "左重试" },
      { from: "e", to: "s", label: "全局重试" },
    ];
    const blockedOpposingEdges: UiFlowEdge[] = [
      { from: "s", to: "l", label: "A" },
      { from: "s", to: "r", label: "B" },
      { from: "l", to: "e" },
      { from: "r", to: "e" },
      { from: "l", to: "s", label: "左重试" },
      { from: "r", to: "s", label: "右重试" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const reachable = layoutUiFlowchart(dir, multiColNodes, nearReachableEdges);
      assertLayoutValidAndRoundTrips(reachable, multiColNodes, nearReachableEdges);
      assert.equal(reachable.edges[4]!.points.length, 4);
      assert.equal(reachable.edges[5]!.points.length, 4);
      assert.equal(countOrthogonalCrossingsAndOverlaps(reachable).total, 0);

      const blocked = layoutUiFlowchart(dir, multiColNodes, blockedOpposingEdges);
      assertLayoutValidAndRoundTrips(blocked, multiColNodes, blockedOpposingEdges);
      assert.equal(blocked.edges[4]!.points.length, 6);
      assert.equal(blocked.edges[5]!.points.length, 6);
    }
  });

  const sevenNodes: UiFlowNode[] = [
    makeNode("n0", "会话开始规划 / 改动", { subtitle: "Host 读取同仓库活跃投影", shape: "pill", tone: "neutral" }),
    makeNode("n1", "有其他活跃 / 未提交会话?", {
      subtitle: "含同 checkout 与同仓 worktree",
      shape: "diamond",
      tone: "info",
    }),
    makeNode("n2", "零噪音全速推进", { subtitle: "不注入提示，不消耗 token", tone: "success" }),
    makeNode("n3", "撞到同模块或高扇出层?", {
      subtitle: "如 protocol / shared / schema",
      shape: "diamond",
      tone: "warning",
    }),
    makeNode("n4", "模块正交，直接并行", { subtitle: "各自推进，互不阻塞", tone: "success" }),
    makeNode("n5", "按需读取意图 / 轻量对齐", { subtitle: "看目标与契约变更，或发信确认", tone: "error" }),
    makeNode("n6", "决策一致后实施", { subtitle: "继续处理后续任务", tone: "neutral" }),
  ];
  const unlabeledEdges: UiFlowEdge[] = [
    { from: "n0", to: "n1" },
    { from: "n1", to: "n2", label: "否" },
    { from: "n1", to: "n3", label: "是（轻提示注入）" },
    { from: "n3", to: "n4", label: "否" },
    { from: "n3", to: "n5", label: "是" },
    { from: "n5", to: "n6" },
  ];

  test("sizes diamonds from the inscribed text rectangle and computes matching diamond text boxes across scales and font metrics", () => {
    const layout = layoutUiFlowchart("LR", sevenNodes, unlabeledEdges);
    assertLayoutValidAndRoundTrips(layout, sevenNodes, unlabeledEdges);
    const n1 = layout.nodes.find((n) => n.id === "n1")!;
    const n3 = layout.nodes.find((n) => n.id === "n3")!;
    assert.ok(layout.width < UI_FLOWCHART_MAX_CANVAS_WIDTH, "avoid global compression");

    for (const [def, lay] of [
      [sevenNodes[1]!, n1],
      [sevenNodes[3]!, n3],
    ] as const) {
      const box = resolveUiFlowchartDiamondTextBox(lay.width, lay.height, def.label, def.subtitle);
      assert.ok(box.width >= 150, "room for the original mixed-script labels");
      assert.equal(box.labelMaxLines, 1);
      assert.equal(box.showSubtitle, true);
      assert.ok((box.width + 12) / lay.width + (box.height + 6) / lay.height <= 1.0001);
    }

    // Short labels stay compact rather than jumping to max diamond bounds.
    const shortDiamonds = [
      makeNode("s0", "?", { shape: "diamond" }),
      makeNode("s1", "有活跃会话?", { shape: "diamond" }),
      makeNode("s2", "同一模块?", { subtitle: "检查改动范围", shape: "diamond" }),
    ];
    const shortLayout = layoutUiFlowchart("LR", shortDiamonds, []);
    assertLayoutValidAndRoundTrips(shortLayout, shortDiamonds, []);
    for (const node of shortLayout.nodes) {
      assert.ok(node.width < n1.width && node.height < n1.height);
    }

    // Extreme labels guard against w/W >= 1 division by zero and cap at 256x136.
    const extremeDiamonds = [
      makeNode("e0", "一二三四五六七八九十一二三四五六七", { shape: "diamond" }),
      makeNode("e1", "超".repeat(120), { subtitle: "短副标题", shape: "diamond" }),
      makeNode("e2", "超".repeat(120), { subtitle: "含同 checkout 与同仓 worktree", shape: "diamond" }),
    ];
    const extremeLayout = layoutUiFlowchart("TB", extremeDiamonds, []);
    assertLayoutValidAndRoundTrips(extremeLayout, extremeDiamonds, []);
    for (const n of extremeLayout.nodes) {
      assert.ok(n.width >= 112 && n.width <= 256 && n.height >= 52 && n.height <= 136);
    }

    // Two-line selection: chooses 2+1 only when label overflows 1 line, 2-line capacity is larger,
    // and an otherwise complete subtitle is not truncated.
    const wrapsWithShortSub = resolveUiFlowchartDiamondTextBox(
      256,
      136,
      "当前分支是否存在未解决的合并冲突需要人工介入?",
      "检查 git status",
    );
    assert.equal(wrapsWithShortSub.labelMaxLines, 2);
    assert.equal(wrapsWithShortSub.showSubtitle, true);
    assert.ok((wrapsWithShortSub.width + 12) / 256 + (wrapsWithShortSub.height + 6) / 136 <= 1.0001);

    const protectsCompleteSub = resolveUiFlowchartDiamondTextBox(
      256,
      136,
      "当前分支是否存在未解决的合并冲突需要人工介入?",
      "含同 checkout 与同仓 worktree",
    );
    assert.equal(protectsCompleteSub.labelMaxLines, 1);
    assert.equal(protectsCompleteSub.showSubtitle, true);

    // Compact 112x66 diamond: 2*w21 < w11 so stays 1+1 even for an overflowing label.
    const noCapacityGain = resolveUiFlowchartDiamondTextBox(112, 66, "一个明显放不下的长标题?", "短");
    assert.equal(noCapacityGain.labelMaxLines, 1);
    assert.equal(noCapacityGain.showSubtitle, true);

    // Enlarged UI font metrics (16pt UI -> 14/18 label, 12.5/17 subtitle) reactively tighten the inscribed box.
    const enlarged = resolveUiFlowchartDiamondTextBox(
      n1.width,
      n1.height,
      sevenNodes[1]!.label,
      sevenNodes[1]!.subtitle,
      {
        labelFontSize: 14,
        labelLineHeight: 18,
        subtitleFontSize: 12.5,
        subtitleLineHeight: 17,
      },
    );
    assert.equal(enlarged.showSubtitle, true);
    assert.equal(enlarged.labelMaxLines, 2);
    assert.ok((enlarged.width + 12) / n1.width + (enlarged.height + 6) / n1.height <= 1.0001);

    // No arbitrary 44/72 heuristic cutoff: small positive inscribed width keeps subtitle,
    // and subtitle is dropped only when 1+1 has zero geometric space.
    const narrowPositive = resolveUiFlowchartDiamondTextBox(120, 46, "状态?", "详情");
    assert.equal(narrowPositive.showSubtitle, true);
    assert.ok(narrowPositive.width > 0 && narrowPositive.width < 20);

    const noSubSpace = resolveUiFlowchartDiamondTextBox(180, 36, "有其他活跃会话?", "含 worktree");
    assert.equal(noSubSpace.showSubtitle, false);
    assert.equal(noSubSpace.labelMaxLines, 1);
    assert.ok(noSubSpace.width > 0);
    assert.ok((noSubSpace.width + 12) / 180 + (noSubSpace.height + 6) / 36 <= 1.0001);

    const degenerateFlat = resolveUiFlowchartDiamondTextBox(100, 12, "极扁菱形", "副标题");
    assert.equal(degenerateFlat.showSubtitle, false);
    assert.equal(degenerateFlat.labelMaxLines, 1);
    assert.ok(degenerateFlat.width > 0);
  });

  test("aligns simple adjacent unlabeled continuations layer-by-layer in LR and TB while protecting labels, siblings, cross-axis limits, and nested structures", () => {
    for (const dir of ["LR", "TB"] as const) {
      const cross = dir === "TB" ? "x" : "y";
      const crossSize = (n: { readonly width: number; readonly height: number }) => (dir === "TB" ? n.width : n.height);
      for (const order of [sevenNodes, sevenNodes.toReversed()]) {
        const lay = layoutUiFlowchart(dir, order, unlabeledEdges);
        assertLayoutValidAndRoundTrips(lay, order, unlabeledEdges);
        const n5 = lay.nodes.find((n) => n.id === "n5")!;
        const n6 = lay.nodes.find((n) => n.id === "n6")!;
        const e56 = lay.edges.find((e) => e.from === "n5" && e.to === "n6")!;
        assert.equal(n5[cross] + crossSize(n5) / 2, n6[cross] + crossSize(n6) / 2);
        assert.equal(e56.points.length, 2, `${dir}: unlabeled n5->n6 should be straight`);
      }

      // Multi-hop continuation chain propagates alignment layer-by-layer (n5 -> n6 -> n7).
      const chainNodes = [...sevenNodes, makeNode("n7", "收尾验证", { subtitle: "确认结果" })];
      const chainEdges = [...unlabeledEdges, { from: "n6", to: "n7" }];
      const chainLay = layoutUiFlowchart(dir, chainNodes, chainEdges);
      assertLayoutValidAndRoundTrips(chainLay, chainNodes, chainEdges);
      const cn5 = chainLay.nodes.find((n) => n.id === "n5")!;
      const cn6 = chainLay.nodes.find((n) => n.id === "n6")!;
      const cn7 = chainLay.nodes.find((n) => n.id === "n7")!;
      assert.equal(cn5[cross] + crossSize(cn5) / 2, cn6[cross] + crossSize(cn6) / 2);
      assert.equal(cn6[cross] + crossSize(cn6) / 2, cn7[cross] + crossSize(cn7) / 2);
      assert.equal(chainLay.edges.find((e) => e.from === "n6" && e.to === "n7")!.points.length, 2);

      // Labeled continuation must NOT be forced straight.
      const labeledEdges = unlabeledEdges.map((e, i) => (i === 5 ? { ...e, label: "完成对齐" } : e));
      const labeledLay = layoutUiFlowchart(dir, sevenNodes, labeledEdges);
      assertLayoutValidAndRoundTrips(labeledLay, sevenNodes, labeledEdges);
      const le56 = labeledLay.edges.find((e) => e.from === "n5" && e.to === "n6")!;
      assert.equal(le56.points.length, 4, `${dir}: labeled n5->n6 must preserve turn for label room`);
    }

    // Single-node layer cross-axis guard: aligning a wide single-node continuation onto a narrow outer
    // predecessor must not exceed crossLimit and force cross-axis scaling.
    const wideGuardNodes = [
      makeNode("root", "入口"),
      ...Array.from({ length: 8 }, (_, i) => makeNode(`c${i}`, `支路${i}`)),
      makeNode("tail", "非常长的单节点收尾说明卡片标题内容"),
    ];
    const wideGuardEdges: UiFlowEdge[] = [
      ...Array.from({ length: 8 }, (_, i) => ({ from: "root", to: `c${i}` })),
      { from: "c7", to: "tail" },
    ];
    const baselineWithoutTail = layoutUiFlowchart("TB", wideGuardNodes.slice(0, 9), wideGuardEdges.slice(0, 8));
    const withWideTail = layoutUiFlowchart("TB", wideGuardNodes, wideGuardEdges);
    assertLayoutValidAndRoundTrips(withWideTail, wideGuardNodes, wideGuardEdges);
    assert.equal(
      withWideTail.nodes.find((n) => n.id === "c0")!.width,
      baselineWithoutTail.nodes.find((n) => n.id === "c0")!.width,
      "single-node continuation must not cause extra cross-axis compression",
    );

    // Multi-node layer sibling guard: must preserve sibling order & gap and never push fixed siblings.
    const sibNodes = [
      makeNode("root", "判断?", { shape: "diamond" }),
      makeNode("left", "左"),
      makeNode("right", "右"),
      makeNode("c1", "很长的左延续节点名称"),
      makeNode("c2", "很长的右固定节点名称"),
    ];
    const sibEdges: UiFlowEdge[] = [
      { from: "root", to: "left", label: "A" },
      { from: "root", to: "right", label: "B" },
      { from: "left", to: "c1" },
      { from: "right", to: "c2", label: "固定" },
    ];
    const sibLay = layoutUiFlowchart("TB", sibNodes, sibEdges);
    assertLayoutValidAndRoundTrips(sibLay, sibNodes, sibEdges);
    const c1 = sibLay.nodes.find((n) => n.id === "c1")!;
    const c2 = sibLay.nodes.find((n) => n.id === "c2")!;
    assert.ok(
      c1.x + c1.width + 20 <= c2.x,
      `siblings collided or lost gap: c1=[${c1.x},${c1.x + c1.width}], c2=${c2.x}`,
    );

    // Nested fork protection: a diamond followed by balanced children keeps its symmetric fork intact.
    const nestedNodes = [
      makeNode("a", "首判?", { shape: "diamond" }),
      makeNode("b", "直接结束"),
      makeNode("c", "中间步骤"),
      makeNode("d", "二判?", { shape: "diamond" }),
      makeNode("e", "分支一"),
      makeNode("f", "分支二"),
    ];
    const nestedEdges: UiFlowEdge[] = [
      { from: "a", to: "b", label: "否" },
      { from: "a", to: "c", label: "是" },
      { from: "c", to: "d" },
      { from: "d", to: "e", label: "甲" },
      { from: "d", to: "f", label: "乙" },
    ];
    const nestedLay = layoutUiFlowchart("LR", nestedNodes, nestedEdges);
    assertLayoutValidAndRoundTrips(nestedLay, nestedNodes, nestedEdges);
    const dNode = nestedLay.nodes.find((n) => n.id === "d")!;
    const eNode = nestedLay.nodes.find((n) => n.id === "e")!;
    const fNode = nestedLay.nodes.find((n) => n.id === "f")!;
    const dCenter = dNode.y + dNode.height / 2;
    assert.ok(
      Math.abs((eNode.y + eNode.height / 2 + fNode.y + fNode.height / 2) / 2 - dCenter) < 0.2,
      "nested diamond fork must stay centered around its diamond parent",
    );
  });

  test("a returning branch does not push its wide tail into the space reserved for the return lane", () => {
    const nodes = [1, 1, 10, 10, 10, 11, 11, 12].map((length, i) => makeNode(String(i), "字".repeat(length)));
    const layout = layoutUiFlowchart("TB", nodes, [
      ...nodes.slice(1, 7).map(({ id }) => ({ from: "0", to: id })),
      { from: "1", to: "7" },
      { from: "7", to: "0" },
    ]);
    const tail = nodes.at(-1)!;
    assert.equal(layout.nodes.at(-1)!.width, layoutUiFlowchart("TB", [tail], []).nodes[0]!.width);
  });

  test("reserves 15px terminal clearance on compact single-track turns while keeping loose gaps, TB labeled bars, LR source-flanked labels, and multi-track/return gaps intact", () => {
    // 1. 7-node LR graph with labeled n5 -> n6 ("完成对齐") in compact 22px gap shifts turn to start+7 / end-15.
    const sevenTaggedEdges = unlabeledEdges.map((e) => (e.to === "n6" ? { ...e, label: "完成对齐" } : e));
    const sevenTagged = layoutUiFlowchart("LR", sevenNodes, sevenTaggedEdges);
    assertLayoutValidAndRoundTrips(sevenTagged, sevenNodes, sevenTaggedEdges);

    const taggedEdge = sevenTagged.edges[5]!;
    assert.equal(taggedEdge.points.length, 4);
    assert.equal(taggedEdge.points[1]!.x - taggedEdge.points[0]!.x, 7);
    assert.equal(taggedEdge.points[3]!.x - taggedEdge.points[2]!.x, 15);
    assert.equal(taggedEdge.labelPoint!.x, taggedEdge.points[1]!.x);

    // 2. Normal loose gaps stay centered (56px/72px LR, 48px TB).
    const looseNodes = [
      makeNode("a", "起点"),
      makeNode("b", "分支一"),
      makeNode("c", "分支二"),
      makeNode("d", "分支三"),
    ];
    const looseEdges: UiFlowEdge[] = [
      { from: "a", to: "b" },
      { from: "a", to: "c" },
      { from: "a", to: "d" },
    ];
    for (const dir of ["TB", "LR"] as const) {
      const along = dir === "TB" ? "y" : "x";
      const lay = layoutUiFlowchart(dir, looseNodes, looseEdges);
      const outerEdge = lay.edges[0]!;
      assert.equal(outerEdge.points.length, 4);
      const startLeg = outerEdge.points[1]![along] - outerEdge.points[0]![along];
      const endLeg = outerEdge.points[3]![along] - outerEdge.points[2]![along];
      assert.equal(startLeg, endLeg, `${dir}: loose gap turn must remain centered`);
    }

    // 3. Compact 22px TB 3-way fork: unlabeled shifts to 7/15 while labeled horizontal bars stay centered 11/11.
    const tbCompactNodes = [
      makeNode("r", "分发"),
      makeNode("a", "左支路处理节点"),
      makeNode("mid", "中支路处理节点"),
      makeNode("b", "右支路处理节点"),
      makeNode("m", "汇合"),
      ...Array.from({ length: 7 }, (_, i) => makeNode(`t${i}`, `阶段节点 ${i}`)),
    ];
    const tbUnlabeled = layoutUiFlowchart("TB", tbCompactNodes, [
      { from: "r", to: "a" },
      { from: "r", to: "mid" },
      { from: "r", to: "b" },
      { from: "a", to: "m" },
      { from: "mid", to: "m" },
      { from: "b", to: "m" },
      { from: "m", to: "t0" },
      ...Array.from({ length: 6 }, (_, i) => ({ from: `t${i}`, to: `t${i + 1}` })),
    ]);
    for (const [from, to] of [
      ["r", "a"],
      ["r", "b"],
      ["a", "m"],
      ["b", "m"],
    ] as const) {
      const e = tbUnlabeled.edges.find((edge) => edge.from === from && edge.to === to)!;
      assert.equal(e.points[1]!.y - e.points[0]!.y, 7);
      assert.equal(e.points[3]!.y - e.points[2]!.y, 15);
    }

    const tbLabeled = layoutUiFlowchart("TB", tbCompactNodes, [
      { from: "r", to: "a", label: "甲" },
      { from: "r", to: "mid" },
      { from: "r", to: "b", label: "乙" },
      { from: "a", to: "m", label: "汇甲" },
      { from: "mid", to: "m" },
      { from: "b", to: "m", label: "汇乙" },
      { from: "m", to: "t0" },
      ...Array.from({ length: 6 }, (_, i) => ({ from: `t${i}`, to: `t${i + 1}` })),
    ]);
    for (const [from, to] of [
      ["r", "a"],
      ["r", "b"],
      ["a", "m"],
      ["b", "m"],
    ] as const) {
      const e = tbLabeled.edges.find((edge) => edge.from === from && edge.to === to)!;
      assert.equal(e.points[1]!.y - e.points[0]!.y, 11, `TB labeled ${from}->${to} must stay centered`);
      assert.equal(e.points[3]!.y - e.points[2]!.y, 11);
    }

    // 4. Compact 22px LR source-flanked labeled turn stays centered 11/11 while unlabeled turns in the same graph shift 7/15.
    const lrFlankNodes = [
      makeNode("p0", "初始化项目上下文与规则"),
      makeNode("p1", "读取同仓库活跃会话投影"),
      makeNode("p2", "校验所有模块依赖与边界"),
      makeNode("p3", "并发派发任务与路由分流"),
      makeNode("sTop", "上源处理分支"),
      makeNode("sMid", "中源处理分支"),
      makeNode("sBot", "下源处理分支"),
      makeNode("tTop", "上目标汇合点"),
      makeNode("tMid", "中目标汇合点"),
    ];
    const lrFlank = layoutUiFlowchart("LR", lrFlankNodes, [
      { from: "p0", to: "p1" },
      { from: "p1", to: "p2" },
      { from: "p2", to: "p3" },
      { from: "p3", to: "sTop" },
      { from: "p3", to: "sMid" },
      { from: "p3", to: "sBot" },
      { from: "sTop", to: "tTop" },
      { from: "sBot", to: "tTop", label: "是" },
      { from: "sBot", to: "tMid" },
    ]);
    const flankedEdge = lrFlank.edges.find((e) => e.from === "sBot" && e.to === "tTop")!;
    assert.equal(flankedEdge.points[1]!.x - flankedEdge.points[0]!.x, 11);
    assert.equal(flankedEdge.points[3]!.x - flankedEdge.points[2]!.x, 11);
    const unlabeledLrEdge = lrFlank.edges.find((e) => e.from === "p3" && e.to === "sTop")!;
    assert.equal(unlabeledLrEdge.points[1]!.x - unlabeledLrEdge.points[0]!.x, 7);
    assert.equal(unlabeledLrEdge.points[3]!.x - unlabeledLrEdge.points[2]!.x, 15);

    // 5. Compact 22px gap with overlapping multi-track turns keeps distinct tracks, and a compact gap
    // shared with an inter-layer back-edge keeps the forward turn centered so return lanes are not squeezed.
    const multiTrackNodes = [
      makeNode("p0", "初始化项目上下文与规则"),
      makeNode("p1", "读取活跃会话投影数据"),
      makeNode("p2", "校验模块依赖与边界"),
      makeNode("p3", "并发派发路由分流节点"),
      makeNode("v0", "目标一"),
      makeNode("v1", "目标二"),
      makeNode("v2", "目标三"),
      makeNode("v3", "目标四"),
      makeNode("end", "汇总输出阶段节点"),
    ];
    const multiTrackEdges: UiFlowEdge[] = [
      { from: "p0", to: "p1" },
      { from: "p1", to: "p2" },
      { from: "p2", to: "p3" },
      { from: "p3", to: "v0" },
      { from: "p3", to: "v1" },
      { from: "p3", to: "v2" },
      { from: "p3", to: "v3" },
      { from: "v0", to: "end" },
      { from: "v1", to: "end" },
      { from: "v2", to: "end" },
      { from: "v3", to: "end" },
    ];
    const multiTrackLay = layoutUiFlowchart("LR", multiTrackNodes, multiTrackEdges);
    assertLayoutValidAndRoundTrips(multiTrackLay, multiTrackNodes, multiTrackEdges);
    const fanOutXs = multiTrackLay.edges
      .slice(3, 7)
      .filter((e) => e.points.length >= 4)
      .map((e) => e.points[1]!.x);
    assert.equal(fanOutXs.length, 4);
    assert.equal(new Set(fanOutXs).size, 2, `multi-track compact 4-way fan-out should keep 2 tracks: ${fanOutXs}`);
    const [trackA, trackB] = [...new Set(fanOutXs)].toSorted((a, b) => a - b);
    assert.ok(trackB! - trackA! >= 6, `multi-track compact gap tracks squeezed: ${trackA}, ${trackB}`);

    const compactBackNodes = [
      makeNode("r", "入口分发"),
      makeNode("a", "左支路节点名称"),
      makeNode("mid", "中支路节点名称"),
      makeNode("b", "右支路节点名称"),
      ...Array.from({ length: 8 }, (_, i) => makeNode(`s${i}`, `阶段节点 ${i}`)),
    ];
    // Opposing returns (`s3 -> a` on near and `b -> r` on far) genuinely force gap 0 to carry an inter-layer
    // return lane, keeping the compact forward turn centered at 11px and return lane separated >= 3px.
    const compactBackEdges: UiFlowEdge[] = [
      { from: "r", to: "a" },
      { from: "r", to: "mid" },
      { from: "r", to: "b" },
      { from: "a", to: "s0" },
      ...Array.from({ length: 7 }, (_, i) => ({ from: `s${i}`, to: `s${i + 1}` })),
      { from: "s3", to: "a", dashed: true },
      { from: "b", to: "r", dashed: true },
    ];
    const compactBackLay = layoutUiFlowchart("TB", compactBackNodes, compactBackEdges);
    assertLayoutValidAndRoundTrips(compactBackLay, compactBackNodes, compactBackEdges);
    const sharedGapForward = compactBackLay.edges[0]!;
    const sharedGapBack = compactBackLay.edges[11]!;
    assert.equal(sharedGapBack.points.length, 6);
    assert.equal(sharedGapForward.points[1]!.y - sharedGapForward.points[0]!.y, 11);
    assert.ok(Math.abs(sharedGapBack.points[3]!.y - sharedGapForward.points[1]!.y) >= 3);
  });

  test("exports shared edge-label width and dynamic template helpers with consistent bounds", () => {
    assert.equal(flowchartEdgeLabelWidth(0), 16);
    assert.equal(flowchartEdgeLabelWidth(4), 16);
    assert.equal(flowchartEdgeLabelWidth(11), 19);
    assert.equal(flowchartEdgeLabelWidth(44), 52);
    assert.equal(flowchartEdgeLabelWidth(44.1), 53);
    assert.equal(flowchartEdgeLabelWidth(240), FLOWCHART_EDGE_LABEL_MAX_WIDTH);

    assert.equal(isDynamicFlowchartEdgeLabel(undefined), false);
    assert.equal(isDynamicFlowchartEdgeLabel(""), false);
    assert.equal(isDynamicFlowchartEdgeLabel("完成对齐"), false);
    assert.equal(isDynamicFlowchartEdgeLabel("{single}"), false);
    assert.equal(isDynamicFlowchartEdgeLabel("{{unclosed"), false);
    assert.equal(isDynamicFlowchartEdgeLabel("{{status}}"), true);
    assert.equal(isDynamicFlowchartEdgeLabel("超过 {{limit}} 次"), true);
  });

  test("reallocates compact LR adjacent layer gaps strictly within baseline width while protecting bends, skips, back-edges, dynamic labels, and impossible long labels", () => {
    const chainNodes = [
      "读取同仓库活跃会话投影",
      "按当前文件重叠程度分类",
      "检查是否影响其他工作区",
      "等待对方确认最新的契约",
      "检查并提交当前会话改动",
    ].map((label, i) => makeNode(String(i), label));
    const baseChainEdges: UiFlowEdge[] = chainNodes.slice(1).map((n, i) => ({ from: String(i), to: n.id }));
    const plain = layoutUiFlowchart("LR", chainNodes, baseChainEdges);
    const chainIds = chainNodes.map((n) => n.id);

    // 1. Works at every position (not only tail), exceeds 48px cap, keeps total width === 1110 and donor gaps >= 22px.
    for (const index of [0, 1, 2, 3]) {
      const edges = baseChainEdges.map((e, i) => (i === index ? { ...e, label: "完成对齐" } : e));
      const lay = layoutUiFlowchart("LR", chainNodes, edges);
      assertLayoutValidAndRoundTrips(lay, chainNodes, edges);
      assert.equal(lay.width, 1110);
      assert.equal(lay.nodes[0]!.width, plain.nodes[0]!.width);
      const gaps = lrLayerGapsOf(lay, chainIds);
      assert.equal(
        gaps.reduce((sum, g) => sum + g, 0),
        156,
        `idx=${index}: total gap sum must match 4*39 baseline`,
      );
      assert.ok(gaps[index]! >= 56, `idx=${index}: labeled gap ${gaps[index]} must be >= 56px`);
      for (let g = 0; g < gaps.length; g++) {
        if (g !== index) assert.ok(gaps[g]! >= 22 && gaps[g]! < 39, `idx=${index} donor gap ${g}=${gaps[g]}`);
      }
    }

    // 2. Dynamic {{...}} labels never drive width prediction and never act as donors.
    const dynamicOnlyEdges = baseChainEdges.map((e, i) => (i === 3 ? { ...e, label: "{{status}}" } : e));
    const dynamicOnly = layoutUiFlowchart("LR", chainNodes, dynamicOnlyEdges);
    assertLayoutValidAndRoundTrips(dynamicOnly, chainNodes, dynamicOnlyEdges);
    assert.deepEqual(lrLayerGapsOf(dynamicOnly, chainIds), [39, 39, 39, 39]);

    const mixedDynamicEdges = baseChainEdges.map((e, i) =>
      i === 0 ? { ...e, label: "完成对齐" } : i === 2 ? { ...e, label: "{{nextStep}}" } : e,
    );
    const mixedDynamic = layoutUiFlowchart("LR", chainNodes, mixedDynamicEdges);
    assertLayoutValidAndRoundTrips(mixedDynamic, chainNodes, mixedDynamicEdges);
    const mixedDynamicGaps = lrLayerGapsOf(mixedDynamic, chainIds);
    assert.equal(mixedDynamic.width, 1110);
    assert.ok(mixedDynamicGaps[0]! >= 56, `static gap 0 should expand: ${mixedDynamicGaps}`);
    assert.equal(mixedDynamicGaps[2], 39, `dynamic gap 2 must not be shrunk: ${mixedDynamicGaps}`);
    assert.ok(mixedDynamicGaps[1]! >= 22 && mixedDynamicGaps[3]! >= 22);

    // 3. Impossible ultra-long condition does not pointlessly drain donor gaps,
    //    while an affordable condition in the same chain is still funded without draining for the impossible one.
    const ultraLongLabel = "确认所有跨模块契约与状态投影已完全同步后再提交";
    const impossibleEdges = baseChainEdges.map((e, i) => (i === 3 ? { ...e, label: ultraLongLabel } : e));
    const impossible = layoutUiFlowchart("LR", chainNodes, impossibleEdges);
    assertLayoutValidAndRoundTrips(impossible, chainNodes, impossibleEdges);
    assert.deepEqual(lrLayerGapsOf(impossible, chainIds), [39, 39, 39, 39]);

    const mixedImpossibleEdges = baseChainEdges.map((e, i) =>
      i === 0 ? { ...e, label: "完成对齐" } : i === 3 ? { ...e, label: ultraLongLabel } : e,
    );
    const mixedImpossible = layoutUiFlowchart("LR", chainNodes, mixedImpossibleEdges);
    assertLayoutValidAndRoundTrips(mixedImpossible, chainNodes, mixedImpossibleEdges);
    const mixedImpGaps = lrLayerGapsOf(mixedImpossible, chainIds);
    assert.equal(mixedImpossible.width, 1110);
    assert.ok(mixedImpGaps[0]! >= 56, `affordable gap 0 should be funded: ${mixedImpGaps}`);
    assert.equal(mixedImpGaps[3], 39, `impossible gap 3 must not drain donors: ${mixedImpGaps}`);
    assert.ok(mixedImpGaps[1]! > 22 && mixedImpGaps[2]! > 22, `donors should retain spare room: ${mixedImpGaps}`);

    // 4. Skip-layer span protects crossed gaps (0 and 1); only untouched simple gap 2 donates for a 3-char label.
    const skipEdges: UiFlowEdge[] = [
      ...baseChainEdges.map((e, i) => (i === 3 ? { ...e, label: "已完成" } : e)),
      { from: "0", to: "2" },
    ];
    const skipLay = layoutUiFlowchart("LR", chainNodes, skipEdges);
    assertLayoutValidAndRoundTrips(skipLay, chainNodes, skipEdges);
    const skipGaps = lrLayerGapsOf(skipLay, chainIds);
    assert.equal(skipGaps[0], 39, `skip-covered gap 0 must stay protected: ${skipGaps}`);
    assert.equal(skipGaps[1], 39, `skip-covered gap 1 must stay protected: ${skipGaps}`);
    assert.ok(skipGaps[2]! >= 22 && skipGaps[2]! < 39, `untouched gap 2 should donate: ${skipGaps}`);
    assert.ok(skipGaps[3]! >= 48, `labeled gap 3 should expand: ${skipGaps}`);

    // 5. Partial back-edge + bent multi-track fork ("等待确认", step-45[2]): 4->3 takes the free top side port
    //    (0 crossings, no wasted after-last gutter -> 39px uniform gaps), while fork & skip gaps remain unshrunk;
    //    when a second opposing return (`6->2`) forces flow-port fallback, return gaps remain protected too.
    const backForkNodes = [
      "读取同仓库活跃会话投影",
      "按当前文件重叠程度分类",
      "检查是否影响其他工作区",
      "等待对方确认最新的契约",
      "检查并提交当前会话改动",
      "写入当前工作区活动记录",
      "更新其他工作区中的状态",
    ].map((label, i) => makeNode(String(i), label));
    const backForkEdges: UiFlowEdge[] = [
      { from: "0", to: "1" },
      { from: "1", to: "2" },
      { from: "2", to: "3", label: "等待确认" },
      { from: "3", to: "4" },
      { from: "2", to: "5" },
      { from: "2", to: "6" },
      { from: "2", to: "4" },
      { from: "4", to: "3" },
    ];
    const backForkLay = layoutUiFlowchart("LR", backForkNodes, backForkEdges);
    assertLayoutValidAndRoundTrips(backForkLay, backForkNodes, backForkEdges);
    assert.equal(backForkLay.width, 1110);
    assert.equal(countOrthogonalCrossingsAndOverlaps(backForkLay).total, 0);
    assert.deepEqual(lrLayerGapsOf(backForkLay, ["0", "1", "2", "3", "4"]), [39, 39, 39, 39]);
    assert.equal(backForkLay.edges[2]!.points.length, 4);
    assert.equal(backForkLay.edges[7]!.points.length, 4);
    assert.equal(backForkLay.edges[7]!.arrowDirection, "down");

    const blockedBackForkEdges: UiFlowEdge[] = [...backForkEdges, { from: "6", to: "2" }];
    const blockedBackForkLay = layoutUiFlowchart("LR", backForkNodes, blockedBackForkEdges);
    assertLayoutValidAndRoundTrips(blockedBackForkLay, backForkNodes, blockedBackForkEdges);
    assert.equal(blockedBackForkLay.edges[7]!.points.length, 6);
    assert.equal(blockedBackForkLay.edges[8]!.points.length, 6);
    assert.equal(blockedBackForkLay.edges[2]!.points.length, 4);
    assert.deepEqual(lrLayerGapsOf(blockedBackForkLay, ["0", "1", "2", "3", "4"]), [37, 37, 37, 37]);

    // 5b. Unrelated side-port back-edge (`1->0`) keeps its spanned gap 0 protected while gaps 1 & 2 donate to fund `3->4`.
    const sideDonorEdges: UiFlowEdge[] = [
      ...baseChainEdges.map((e, i) => (i === 3 ? { ...e, label: "完成对齐" } : e)),
      { from: "1", to: "0", dashed: true },
    ];
    const sideDonorLay = layoutUiFlowchart("LR", chainNodes, sideDonorEdges);
    assertLayoutValidAndRoundTrips(sideDonorLay, chainNodes, sideDonorEdges);
    assert.equal(sideDonorLay.width, 1110);
    assert.equal(countOrthogonalCrossingsAndOverlaps(sideDonorLay).total, 0);
    assert.equal(sideDonorLay.edges[4]!.points.length, 4);
    assert.equal(sideDonorLay.edges[3]!.points.length, 2);
    const sideDonorGaps = lrLayerGapsOf(sideDonorLay, chainIds);
    assert.equal(sideDonorGaps[0], 39, `side-port back-edge span gap 0 must stay protected: ${sideDonorGaps}`);
    assert.ok(sideDonorGaps[1]! >= 22 && sideDonorGaps[1]! < 39);
    assert.ok(sideDonorGaps[2]! >= 22 && sideDonorGaps[2]! < 39);
    assert.ok(sideDonorGaps[3]! >= 56, `labeled tail gap 3 should expand: ${sideDonorGaps}`);

    // 6. Non-compact LR (72px) and TB remain unaffected by compact LR reallocation.
    const shortLr = layoutUiFlowchart("LR", chainNodes.slice(0, 3), [
      { from: "0", to: "1" },
      { from: "1", to: "2", label: "完成对齐" },
    ]);
    assert.deepEqual(lrLayerGapsOf(shortLr, ["0", "1", "2"]), [72, 72]);

    const tbCompactNodes = Array.from({ length: 12 }, (_, i) => makeNode(`tb${i}`, `阶段节点 ${i}`));
    const tbCompactEdges: UiFlowEdge[] = Array.from({ length: 11 }, (_, i) => ({
      from: `tb${i}`,
      to: `tb${i + 1}`,
      ...(i === 10 ? { label: "完成对齐" } : {}),
    }));
    const tbCompact = layoutUiFlowchart("TB", tbCompactNodes, tbCompactEdges);
    assertLayoutValidAndRoundTrips(tbCompact, tbCompactNodes, tbCompactEdges);
    const tbGap0 = tbCompact.nodes[1]!.y - (tbCompact.nodes[0]!.y + tbCompact.nodes[0]!.height);
    const tbGapLast = tbCompact.nodes[11]!.y - (tbCompact.nodes[10]!.y + tbCompact.nodes[10]!.height);
    assert.ok(Math.abs(tbGap0 - tbGapLast) < 0.2, `TB gaps must stay uniform: first=${tbGap0}, last=${tbGapLast}`);
  });

  test("aligns LR static labeled continuation segments when clear and backs off to safe boundaries on tight, dynamic, scaled, or blocked tails", () => {
    const forkNodes = [
      "读取同仓库活跃会话投影",
      "按当前文件重叠程度分类",
      "无交集",
      "检查是否影响其他工作区",
      "已冲突",
      "并行",
      "等待对方确认最新的契约",
      "检查并提交当前会话改动",
    ].map((label, i) => makeNode(String(i), label));
    // 1. Screenshot fork case ("是"): node 6 moves up 28px into 3->6->7 spine in both input orders, 1110x180.
    const forkEdges = makeForkContinuationEdges("是");
    for (const order of [forkNodes, forkNodes.toReversed()]) {
      const lay = layoutUiFlowchart("LR", order, forkEdges);
      assertLayoutValidAndRoundTrips(lay, order, forkEdges);
      assert.equal(lay.width, 1110);
      assert.equal(lay.height, 180);
      const n3 = lay.nodes.find((n) => n.id === "3")!;
      const n6 = lay.nodes.find((n) => n.id === "6")!;
      const n7 = lay.nodes.find((n) => n.id === "7")!;
      assert.equal(n6.y, n3.y);
      assert.equal(n7.y, n3.y);
      for (const edge of [lay.edges[5]!, lay.edges[6]!]) {
        assert.equal(edge.points.length, 2);
        assert.equal(edge.points[0]!.y, edge.points[1]!.y);
      }
      assert.equal(lay.edges[6]!.labelPoint!.y, n6.y + n6.height / 2);
    }

    // 2. Longer static label ("完成对齐") on the same continuation unlocks via donor reallocation
    //    while keeping the multi-way fork gap (Gap 1) intact at 39px and total canvas at 1110x180.
    const forkLongEdges = makeForkContinuationEdges("完成对齐");
    const forkLong = layoutUiFlowchart("LR", forkNodes, forkLongEdges);
    assertLayoutValidAndRoundTrips(forkLong, forkNodes, forkLongEdges);
    assert.equal(forkLong.width, 1110);
    assert.equal(forkLong.height, 180);
    const fl1 = forkLong.nodes.find((n) => n.id === "1")!;
    const fl3 = forkLong.nodes.find((n) => n.id === "3")!;
    const fl6 = forkLong.nodes.find((n) => n.id === "6")!;
    const fl7 = forkLong.nodes.find((n) => n.id === "7")!;
    assert.equal(fl3.x - (fl1.x + fl1.width), 39, "fork gap 1 must stay protected at 39px");
    assert.ok(fl7.x - (fl6.x + fl6.width) >= 56, "tail labeled gap must expand >= 56px");
    assert.equal(forkLong.edges[5]!.points.length, 2);
    assert.equal(forkLong.edges[6]!.points.length, 2);

    // 3. Dynamic {{...}} or impossible ultra-long label on 6->7 keeps 6 off 7's spine so 6->7 stays a safe 4-point bend.
    for (const unsafeLabel of ["{{condition}}", "确认所有跨模块契约与状态投影已完全同步后再提交"]) {
      const unsafeEdges = makeForkContinuationEdges(unsafeLabel);
      const lay = layoutUiFlowchart("LR", forkNodes, unsafeEdges);
      assertLayoutValidAndRoundTrips(lay, forkNodes, unsafeEdges);
      const n0 = lay.nodes.find((n) => n.id === "0")!;
      const n1 = lay.nodes.find((n) => n.id === "1")!;
      const n6 = lay.nodes.find((n) => n.id === "6")!;
      const n7 = lay.nodes.find((n) => n.id === "7")!;
      assert.equal(n1.x - (n0.x + n0.width), 39, `${unsafeLabel}: must not drain donor gap 0`);
      assert.notEqual(n6.y, n7.y, `${unsafeLabel}: must not align 6 onto 7 and lose bent label room`);
      assert.equal(lay.edges[6]!.points.length, 4, `${unsafeLabel}: must keep 4-point bent route`);
    }

    // 4. Out-of-chain labeled edge protection: when 6->7 has "完成对齐" in a 22px gap (no room, no surplus),
    //    6 MUST NOT align to 3 (which shares y with 7) or it would silently turn 6->7 into a 22px straight line.
    const tightForkNodes = [...forkNodes, makeNode("8", "校验并归档变更日志记录")];
    const tightForkEdges: UiFlowEdge[] = [...makeForkContinuationEdges("完成对齐"), { from: "7", to: "8" }];
    const tightFork = layoutUiFlowchart("LR", tightForkNodes, tightForkEdges);
    assertLayoutValidAndRoundTrips(tightFork, tightForkNodes, tightForkEdges);
    const tf6 = tightFork.nodes.find((n) => n.id === "6")!;
    const tf7 = tightFork.nodes.find((n) => n.id === "7")!;
    assert.notEqual(tf6.y, tf7.y, "tight 22px gap must not align 6 with 7");
    assert.equal(tightFork.edges[6]!.points.length, 4, "tight 22px 6->7 must retain bent route");

    // 5. Blocked tail backoff across a labeled edge vs a safe unlabeled boundary:
    //    b0 moves up to y=24 freeing b1 to reach a1 (y=92), while tall diamond c0 blocks c1 from reaching y=92.
    //    - With labeled b1->c1 ("通过"), b1 backs off (stays y=126) so it never disturbs the blocked labeled edge.
    //    - With unlabeled b1->c1, b1 stops cleanly at the safe unlabeled boundary and aligns a1->b1 ("是") to y=92.
    const blockedTailNodes = [
      makeNode("root", "入口"),
      makeNode("a0", "甲分支"),
      makeNode("a1", "乙分支"),
      makeNode("a2", "丙分支"),
      makeNode("b0", "上步一"),
      makeNode("b1", "中段步"),
      makeNode("c0", "上方很占高度的固定判断节点?", { shape: "diamond", subtitle: "高度较大" }),
      makeNode("c1", "尾段步"),
      makeNode("d0", "终一"),
      makeNode("d1", "终二"),
    ];
    const blockedLabeledLay = layoutUiFlowchart("LR", blockedTailNodes, makeBlockedTailEdges("通过"));
    assertLayoutValidAndRoundTrips(blockedLabeledLay, blockedTailNodes, makeBlockedTailEdges("通过"));
    const blA1 = blockedLabeledLay.nodes.find((n) => n.id === "a1")!;
    const blB1 = blockedLabeledLay.nodes.find((n) => n.id === "b1")!;
    const blC0 = blockedLabeledLay.nodes.find((n) => n.id === "c0")!;
    const blC1 = blockedLabeledLay.nodes.find((n) => n.id === "c1")!;
    assert.notEqual(blB1.y, blA1.y, "blocked labeled tail c1 must back off b1 as well");
    assert.equal(blockedLabeledLay.edges[4]!.points.length, 4);
    assert.ok(blC1.y >= blC0.y + blC0.height + 24 - 0.1, "sibling gap must stay intact");

    const blockedUnlabeledLay = layoutUiFlowchart("LR", blockedTailNodes, makeBlockedTailEdges());
    assertLayoutValidAndRoundTrips(blockedUnlabeledLay, blockedTailNodes, makeBlockedTailEdges());
    const buA1 = blockedUnlabeledLay.nodes.find((n) => n.id === "a1")!;
    const buB1 = blockedUnlabeledLay.nodes.find((n) => n.id === "b1")!;
    const buC0 = blockedUnlabeledLay.nodes.find((n) => n.id === "c0")!;
    const buC1 = blockedUnlabeledLay.nodes.find((n) => n.id === "c1")!;
    assert.equal(buB1.y, buA1.y, "safe unlabeled b1->c1 boundary lets b1 align a1->b1");
    assert.equal(blockedUnlabeledLay.edges[4]!.points.length, 2);
    assert.ok(buC1.y >= buC0.y + buC0.height + 24 - 0.1, "c1 remains safely clear of c0");

    // Out-of-chain merge protection: 6->merge has label "是" into a 2-in merge node, so 6 backs off.
    const mergeNodes = forkNodes.slice(0, 8);
    const mergeEdges: UiFlowEdge[] = [
      { from: "0", to: "1" },
      { from: "1", to: "2" },
      { from: "1", to: "3" },
      { from: "1", to: "4" },
      { from: "2", to: "5" },
      { from: "3", to: "6" },
      { from: "5", to: "7" },
      { from: "6", to: "7", label: "是" },
    ];
    const mergeLay = layoutUiFlowchart("LR", mergeNodes, mergeEdges);
    assertLayoutValidAndRoundTrips(mergeLay, mergeNodes, mergeEdges);
    const m3 = mergeLay.nodes.find((n) => n.id === "3")!;
    const m6 = mergeLay.nodes.find((n) => n.id === "6")!;
    assert.notEqual(m6.y, m3.y, "must not move endpoint 6 of an out-of-chain labeled edge into merge 7");

    // 6. Effective horizontal scaling (scaleX < 1): narrow node m1 beside wide sibling m0 has 74px unscaled room
    //    before end (>= 61px for "完成对齐"), but under scaleX < 1 its rendered gap drops to ~37.6px:
    //    - "完成对齐" (needs >= 61px) MUST stay bent because scaled room is insufficient.
    //    - "是" (needs 28px <= 37.6px) STILL aligns cleanly into a 2-point straight line.
    const scaledNodes = [
      ...Array.from({ length: 7 }, (_, i) => makeNode(`s${i}`, `较长的前置处理阶段节点名称${i}`)),
      makeNode("f0", "很宽的兄弟节点支撑整列宽度"),
      makeNode("f1", "中"),
      makeNode("f2", "下"),
      makeNode("m0", "很宽的兄弟节点支撑整列宽度"),
      makeNode("m1", "短"),
      makeNode("end", "检查并提交当前会话改动"),
    ];
    const scaledLong = layoutUiFlowchart("LR", scaledNodes, makeScaledContinuationEdges("完成对齐"));
    assertLayoutValidAndRoundTrips(scaledLong, scaledNodes, makeScaledContinuationEdges("完成对齐"));
    const slM1 = scaledLong.nodes.find((n) => n.id === "m1")!;
    const slEnd = scaledLong.nodes.find((n) => n.id === "end")!;
    const scaledRenderedGap = slEnd.x - (slM1.x + slM1.width);
    assert.ok(
      scaledRenderedGap > 30 && scaledRenderedGap < 45,
      `expected scaled gap ~37.6px, got ${scaledRenderedGap}`,
    );
    assert.equal(scaledLong.edges.at(-1)!.points.length, 4, "scaled-down gap cannot fit 完成对齐 straight");

    const scaledShort = layoutUiFlowchart("LR", scaledNodes, makeScaledContinuationEdges("是"));
    assertLayoutValidAndRoundTrips(scaledShort, scaledNodes, makeScaledContinuationEdges("是"));
    const ssM1 = scaledShort.nodes.find((n) => n.id === "m1")!;
    const ssEnd = scaledShort.nodes.find((n) => n.id === "end")!;
    assert.equal(ssM1.y, ssEnd.y, "scaled-down ~37.6px gap still fits short static label 是");
    assert.equal(scaledShort.edges.at(-1)!.points.length, 2);
  });

  test("routes single-side free returns without locking main-axis continuations across original, mirrored, TB, labeled, and genuinely blocked graphs", () => {
    const branchReturnNodes = [
      "读取同仓库活跃会话投影",
      "按当前文件重叠程度分类",
      "无交集",
      "检查是否影响其他工作区",
      "已冲突",
      "并行",
      "等待对方确认最新的契约",
      "检查并提交当前会话改动",
    ].map((label, i) => makeNode(String(i), label));
    const branchReturnEdges: UiFlowEdge[] = [...makeForkContinuationEdges("是"), { from: "5", to: "0" }];

    // 1. step-45[4] ("分支与返回路径"): 5 and 6 align up by 28px, 5->0 returns over top (near) in 4 points
    //    with 0 crossings, 2->5 / 3->6 / 6->7 are all straight, canvas stays 1110x200.
    const orig = layoutUiFlowchart("LR", branchReturnNodes, branchReturnEdges);
    assertLayoutValidAndRoundTrips(orig, branchReturnNodes, branchReturnEdges);
    assert.equal(orig.width, 1110);
    assert.equal(orig.height, 200);
    assert.deepEqual(countOrthogonalCrossingsAndOverlaps(orig), { total: 0, involvingBackEdge: 0, colinear: 0 });
    const o0 = orig.nodes.find((n) => n.id === "0")!;
    const o2 = orig.nodes.find((n) => n.id === "2")!;
    const o3 = orig.nodes.find((n) => n.id === "3")!;
    const o5 = orig.nodes.find((n) => n.id === "5")!;
    const o6 = orig.nodes.find((n) => n.id === "6")!;
    const o7 = orig.nodes.find((n) => n.id === "7")!;
    assert.equal(o5.y, o2.y);
    assert.equal(o6.y, o3.y);
    assert.equal(o7.y, o3.y);
    for (const edge of [orig.edges[4]!, orig.edges[5]!, orig.edges[6]!]) {
      assert.equal(edge.points.length, 2, `${edge.from}->${edge.to} must be straight`);
      assert.equal(edge.points[0]!.y, edge.points[1]!.y);
    }
    const origBack = orig.edges[7]!;
    assert.equal(origBack.isBackEdge, true);
    assert.equal(origBack.points.length, 4);
    assert.equal(origBack.arrowDirection, "down");
    assert.equal(origBack.points[0]!.y, o5.y);
    assert.equal(origBack.points[3]!.y, o0.y);
    assert.ok(origBack.points[1]!.y < o2.y && origBack.points[1]!.y < o5.y);

    // 2. Vertical mirror (branch 2->5 at bottom): 5 and 6 align down by 28px, 5->0 returns along bottom (far)
    //    in 4 points with 0 crossings, all three continuations stay straight, canvas stays 1110x200.
    const mirroredNodes = [
      branchReturnNodes[0]!,
      branchReturnNodes[1]!,
      branchReturnNodes[4]!,
      branchReturnNodes[3]!,
      branchReturnNodes[2]!,
      branchReturnNodes[6]!,
      branchReturnNodes[5]!,
      branchReturnNodes[7]!,
    ];
    const mirrored = layoutUiFlowchart("LR", mirroredNodes, branchReturnEdges);
    assertLayoutValidAndRoundTrips(mirrored, mirroredNodes, branchReturnEdges);
    assert.equal(mirrored.width, 1110);
    assert.equal(mirrored.height, 200);
    assert.deepEqual(countOrthogonalCrossingsAndOverlaps(mirrored), { total: 0, involvingBackEdge: 0, colinear: 0 });
    const m0 = mirrored.nodes.find((n) => n.id === "0")!;
    const m2 = mirrored.nodes.find((n) => n.id === "2")!;
    const m3 = mirrored.nodes.find((n) => n.id === "3")!;
    const m5 = mirrored.nodes.find((n) => n.id === "5")!;
    const m6 = mirrored.nodes.find((n) => n.id === "6")!;
    const m7 = mirrored.nodes.find((n) => n.id === "7")!;
    assert.equal(m5.y, m2.y);
    assert.equal(m6.y, m3.y);
    assert.equal(m7.y, m3.y);
    for (const edge of [mirrored.edges[4]!, mirrored.edges[5]!, mirrored.edges[6]!]) {
      assert.equal(edge.points.length, 2, `mirrored ${edge.from}->${edge.to} must be straight`);
      assert.equal(edge.points[0]!.y, edge.points[1]!.y);
    }
    const mirroredBack = mirrored.edges[7]!;
    assert.equal(mirroredBack.points.length, 4);
    assert.equal(mirroredBack.arrowDirection, "up");
    assert.equal(mirroredBack.points[0]!.y, m5.y + m5.height);
    assert.equal(mirroredBack.points[3]!.y, m0.y + m0.height);

    // 3. Labeled return on original and mirrored graphs keeps outer label clear with 0 crossings, and TB also routes cleanly.
    const labeledReturnEdges = branchReturnEdges.map((e, i) => (i === 7 ? { ...e, label: "回到起点重试" } : e));
    for (const [tag, nodes] of [
      ["orig-labeled-back", branchReturnNodes],
      ["mirror-labeled-back", mirroredNodes],
    ] as const) {
      const lay = layoutUiFlowchart("LR", nodes, labeledReturnEdges);
      assertLayoutValidAndRoundTrips(lay, nodes, labeledReturnEdges);
      assert.equal(countOrthogonalCrossingsAndOverlaps(lay).total, 0);
      assert.equal(lay.edges[7]!.points.length, 4);
      assertOuterLabelsClear(lay, labeledReturnEdges, [7], tag);
    }
    const tbReturn = layoutUiFlowchart("TB", branchReturnNodes, branchReturnEdges);
    assertLayoutValidAndRoundTrips(tbReturn, branchReturnNodes, branchReturnEdges);
    assert.deepEqual(countOrthogonalCrossingsAndOverlaps(tbReturn), { total: 0, involvingBackEdge: 0, colinear: 0 });
    assert.equal(tbReturn.edges[7]!.points.length, 4);
    assert.equal(tbReturn.edges[7]!.arrowDirection, "right");

    // 4. Genuinely blocked opposing returns (`5->0` and `4->0`) fall back to flow-port routing and keep
    //    return-gap protection active so `6->7 ("是")` stays safely bent instead of colliding with the vertical drop.
    const blockedReturnEdges: UiFlowEdge[] = [...branchReturnEdges, { from: "4", to: "0" }];
    const blockedReturn = layoutUiFlowchart("LR", branchReturnNodes, blockedReturnEdges);
    assertLayoutValidAndRoundTrips(blockedReturn, branchReturnNodes, blockedReturnEdges);
    assert.equal(blockedReturn.edges[7]!.points.length, 6);
    assert.equal(blockedReturn.edges[8]!.points.length, 6);
    assert.equal(blockedReturn.edges[6]!.points.length, 4, "flow-port return in gap 3 must protect labeled 6->7");

    // 5. True bottom mirror of step-45[2]: symmetric midpoint skip `2->4` yields to free near (top)
    //    so `4->3` takes far (bottom) with 0 crossings and 1110x220 canvas.
    const mirror2Nodes = [
      "读取同仓库活跃会话投影",
      "按当前文件重叠程度分类",
      "检查是否影响其他工作区",
      "更新其他工作区中的状态",
      "写入当前工作区活动记录",
      "等待对方确认最新的契约",
      "检查并提交当前会话改动",
    ].map((label, i) => makeNode(["0", "1", "2", "6", "5", "3", "4"][i]!, label));
    const mirror2Edges: UiFlowEdge[] = [
      { from: "0", to: "1" },
      { from: "1", to: "2" },
      { from: "2", to: "3", label: "等待确认" },
      { from: "3", to: "4" },
      { from: "2", to: "6" },
      { from: "6", to: "4" },
      { from: "2", to: "5" },
      { from: "5", to: "4" },
      { from: "2", to: "4" },
      { from: "4", to: "3", dashed: true },
    ];
    const mirror2 = layoutUiFlowchart("LR", mirror2Nodes, mirror2Edges);
    assertLayoutValidAndRoundTrips(mirror2, mirror2Nodes, mirror2Edges);
    assert.equal(mirror2.width, 1110);
    assert.equal(mirror2.height, 220);
    assert.deepEqual(countOrthogonalCrossingsAndOverlaps(mirror2), { total: 0, involvingBackEdge: 0, colinear: 0 });
    assert.equal(mirror2.edges[9]!.points.length, 4);
    assert.equal(mirror2.edges[9]!.arrowDirection, "up");
    assert.ok(mirror2.edges[8]!.points[2]!.y < mirror2.nodes.find((n) => n.id === "6")!.y);

    // 6. Outer return-track reservation prevents wide-tail compression even when the back-edge sits on a sibling
    //    or when two overlapping back-edges need 2 tracks, and occupied diamond side-exit vertices force 6-point fallback.
    const wideTailNodes = [1, 1, 10, 10, 10, 11, 11, 12].map((length, i) => makeNode(String(i), "字".repeat(length)));
    const expectedTailWidth = layoutUiFlowchart("TB", [wideTailNodes.at(-1)!], []).nodes[0]!.width;
    for (const extraBacks of [
      [{ from: "6", to: "0" }],
      [
        { from: "7", to: "0" },
        { from: "6", to: "0" },
      ],
    ] as const) {
      const lay = layoutUiFlowchart("TB", wideTailNodes, [
        ...wideTailNodes.slice(1, 7).map(({ id }) => ({ from: "0", to: id })),
        { from: "1", to: "7" },
        ...extraBacks,
      ]);
      assert.equal(lay.nodes.at(-1)!.width, expectedTailWidth);
    }

    const occupiedDiamondNodes = [
      makeNode("s", "入口"),
      makeNode("d", "条件?", { shape: "diamond" }),
      makeNode("a", "分支一"),
      makeNode("b", "分支二"),
      makeNode("x", "后续"),
    ];
    const occupiedDiamondEdges: UiFlowEdge[] = [
      { from: "s", to: "d" },
      { from: "d", to: "a", label: "是" },
      { from: "d", to: "b", label: "否" },
      { from: "a", to: "x" },
      { from: "x", to: "d", label: "重判", dashed: true },
    ];
    const occupiedDiamond = layoutUiFlowchart("TB", occupiedDiamondNodes, occupiedDiamondEdges);
    assertLayoutValidAndRoundTrips(occupiedDiamond, occupiedDiamondNodes, occupiedDiamondEdges);
    assert.equal(occupiedDiamond.edges[4]!.points.length, 6);
    assert.equal(occupiedDiamond.edges[4]!.arrowDirection, "down");
  });
});
