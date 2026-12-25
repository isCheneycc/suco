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
    assert.equal(tb.edges[2]!.arrowDirection, "down");
    assert.ok(tb.edges[2]!.labelPoint !== undefined);
    assert.equal(tb.edges[3]!.isBackEdge, true);
    assert.equal(tb.edges[3]!.arrowDirection, "left");
    assert.ok(tb.edges[3]!.labelPoint !== undefined);

    const lr = layoutUiFlowchart("LR", loopNodes, loopEdges);
    assertLayoutValidAndRoundTrips(lr, loopNodes, loopEdges);
    assert.equal(lr.edges[2]!.isBackEdge, true);
    assert.equal(lr.edges[2]!.arrowDirection, "right");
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
    for (const [dir, pairs] of [
      ["TB", ["01", "02", "23", "32", "03"]],
      ["LR", ["01", "02", "13", "31", "20", "03"]],
    ] as const) {
      const edges = pairs.map((pair) => ({ from: pair[0]!, to: pair[1]! }));
      const layout = layoutUiFlowchart(dir, nodes, edges);
      const along = dir === "TB" ? "y" : "x";
      const returning = layout.edges[3]!;
      assert.ok(returning.isBackEdge);
      const entry = returning.points[3]![along];
      for (const branch of layout.edges.filter((e) => e.from === "0")) {
        const distance = Math.abs(entry - branch.points[1]![along]);
        assert.ok(distance >= 6, `${dir}: return passes within ${distance}px of 0 -> ${branch.to}`);
      }
      assert.ok(returning.points[5]![along] - entry >= 20);
    }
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

    // 1. A -> B, A -> C, B -> A (TB and LR): back-edge B -> A steps into inter-layer gap and never crosses C!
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
      assert.equal(layout.edges[2]!.points.length, 6);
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

    // 3. Combined skip-layer edge + back-edge (A -> B -> C, A -> C, C -> A): distinct outer gutter coordinates & 0 crossings!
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
      assert.equal(backEdge.points.length, 6);
      // Outer corridor segments are points[2] -> points[3]: must use strictly distinct outer coordinates!
      if (dir === "TB") {
        assert.notEqual(skipEdge.points[2]!.x, backEdge.points[2]!.x);
      } else {
        assert.notEqual(skipEdge.points[2]!.y, backEdge.points[2]!.y);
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

    // Must fix #1 regression: symmetric fork in gap 0 (D -> A, D -> B) + back-edge re-entering A via gap 0 (X -> A)
    // must keep D -> A / D -> B symmetric while offsetting X -> A away from their horizontal bar (zero colinearity).
    const loopForkNodes = [
      makeNode("d", "检查通过?", { shape: "diamond", tone: "warning" }),
      makeNode("a", "分支 A"),
      makeNode("b", "分支 B"),
      makeNode("x", "后续 X"),
    ];
    const loopForkEdges: UiFlowEdge[] = [
      { from: "d", to: "a", label: "是" },
      { from: "d", to: "b", label: "否" },
      { from: "a", to: "x" },
      { from: "x", to: "a", label: "重试", dashed: true },
    ];
    const loopForkTb = layoutUiFlowchart("TB", loopForkNodes, loopForkEdges);
    assertLayoutValidAndRoundTrips(loopForkTb, loopForkNodes, loopForkEdges);
    const forkLeftY = loopForkTb.edges[0]!.points[1]!.y;
    const forkRightY = loopForkTb.edges[1]!.points[1]!.y;
    const backEnterY = loopForkTb.edges[3]!.points[3]!.y;
    assert.equal(forkLeftY, forkRightY);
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
});
