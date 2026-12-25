import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  checkUiChartPlotable,
  compileUiBlock,
  evaluateUiButtonUpdates,
  evaluateUiDocumentRender,
  evaluateUiSnapshotCondition,
  extractUiBlockSearchText,
  filterUiChartData,
  formatUiButtonSubmitMessage,
  resolveUiColorSpec,
  resolveUiNumericValue,
  type UiBlockNode,
  type UiCanvasPrimitive,
  type UiChartNode,
  type UiNumericSpec,
} from "@suco/shared";
import { buildGenUiInstructions, GENUI_REFERENCE_TOPICS, getGenUiReference } from "./uiPrompt.ts";
import { estimateTokens } from "../sessions/handoff.ts";

function extractSucoUiFences(markdown: string): string[] {
  const blocks: string[] = [];
  const re = /```suco-ui\r?\n([\s\S]*?)\r?\n```/g;
  for (let match = re.exec(markdown); match !== null; match = re.exec(markdown)) {
    blocks.push(match[1]!);
  }
  return blocks;
}

function distanceToInterval(p: number, a: number, b: number): number {
  return Math.max(0, Math.min(a, b) - p, p - Math.max(a, b));
}

function findButtons(root: UiBlockNode): Extract<UiBlockNode, { type: "button" }>[] {
  const out: Extract<UiBlockNode, { type: "button" }>[] = [];
  const walk = (node: UiBlockNode) => {
    if (node.type === "button") {
      out.push(node);
      return;
    }
    if (node.type === "stack" || node.type === "grid" || node.type === "box" || node.type === "card") {
      for (const child of node.children) walk(child);
    } else if (node.type === "tabs") {
      for (const item of node.items) {
        for (const child of item.children) walk(child);
      }
    }
  };
  walk(root);
  return out;
}

function findCharts(root: UiBlockNode): UiChartNode[] {
  const out: UiChartNode[] = [];
  const walk = (node: UiBlockNode) => {
    if (node.type === "chart") {
      out.push(node);
      return;
    }
    if (node.type === "stack" || node.type === "grid" || node.type === "box" || node.type === "card") {
      for (const child of node.children) walk(child);
    } else if (node.type === "tabs") {
      for (const item of node.items) {
        for (const child of item.children) walk(child);
      }
    }
  };
  walk(root);
  return out;
}

describe("Generative UI prompt & reference documentation", () => {
  test("buildGenUiInstructions stays compact (~500-680 tokens), positive, and documents exact fields, style tokens, and reference reminder", () => {
    const text = buildGenUiInstructions();
    const estTokens = estimateTokens(text);
    // Concise ~500-680 token budget (~2000-2750 chars).
    assert.ok(
      estTokens >= 500 && estTokens <= 680,
      `unexpected instructions token estimate: ${estTokens} (${text.length} chars)`,
    );
    assert.match(text, /first-class communication medium alongside Markdown/i);
    assert.match(text, /cognitive effort/i);
    assert.match(text, /Markdown[^.]*simple numbered steps/i);
    assert.match(text, /prefer[^.]*`flowchart`[^.]*branches[^.]*merging paths/i);
    assert.match(text, /ASCII[^.]*Unicode[^.]*only on request/i);
    assert.match(text, /publish_artifact/);
    assert.match(text, /```suco-ui/);
    assert.match(text, /fallbackText/);
    assert.match(text, /suco_ui_reference/);
    for (const nodeType of [
      "stack",
      "grid",
      "box",
      "card",
      "divider",
      "metric",
      "callout",
      "text",
      "progress",
      "badge",
      "taskList",
      "table",
      "tabs",
      "toggle",
      "slider",
      "choice",
      "radioGroup",
      "button",
      "fileRef",
      "chart",
      "flowchart",
      "canvas",
    ]) {
      assert.ok(text.includes(`\`${nodeType}\``), `instructions should mention node type ${nodeType}`);
    }
    // Explicit high-frequency field names & valid style tokens to eliminate 0-tool guessing errors.
    for (const snippet of [
      'content:"..."',
      'label:"..."',
      'value:"..."',
      'text:"..."',
      '"none"|"sm"|"md"|"lg"|"xl"|"full"',
      '"none"|"sm"|"md"|"lg"',
      "`borderWidth`(`0|1|2`)",
      "edges:[{from,to,label?}]",
      'action:{kind:"submit",actionId,message,payloadKeys?}|{kind:"set_state",updates}',
      'reject CSS named colors like `"red"`',
      "validates on the first try",
    ]) {
      assert.ok(text.includes(snippet), `instructions should include ${snippet}`);
    }
  });

  test("getGenUiReference covers every topic, defaults to overview, and documents exact compiler constraints", () => {
    assert.equal(getGenUiReference(), getGenUiReference("overview"));
    for (const topic of GENUI_REFERENCE_TOPICS) {
      const ref = getGenUiReference(topic);
      assert.ok(ref.length > 200, `topic ${topic} should have substantive reference text`);
    }

    // S7.1: metric.value recommends formatted string/template while noting finite numbers are normalized.
    const layoutRef = getGenUiReference("layout");
    assert.match(layoutRef, /metric.*value: string.*prefer a formatted string or "\{\{expr\}\}" template/i);

    // S7.2: charts and flowchart color guidance explicitly lists supported formats and rejects CSS named colors.
    const chartsRef = getGenUiReference("charts");
    assert.match(chartsRef, /#hex.*rgb\(\).*hsl\(\)/i);
    assert.match(chartsRef, /CSS named colors like `"red"` are rejected/i);
    const flowRef = getGenUiReference("flowchart");
    assert.match(flowRef, /#hex.*rgb\(\).*hsl\(\)/i);
    assert.match(flowRef, /CSS named colors like `"red"` are rejected/i);

    // Stage 5.1: canvas reference documents all 9 primitives, SVG path whitelist, and color constraints.
    const canvasRef = getGenUiReference("canvas");
    for (const kind of ["rect", "circle", "ellipse", "line", "polyline", "polygon", "path", "arc", "text"]) {
      assert.ok(canvasRef.includes(`\`${kind}\``), `canvas reference should document primitive kind ${kind}`);
    }
    assert.match(canvasRef, /M\/m\/L\/l\/H\/h\/V\/v\/C\/c\/S\/s\/Q\/q\/T\/t\/A\/a\/Z\/z/);
    assert.match(canvasRef, /CSS named colors like `"red"` are rejected/i);

    // S7.4: slider documents minimum span `max - min >= 1e-12`.
    const controlsRef = getGenUiReference("controls");
    assert.match(controlsRef, /max - min >= 1e-12/);

    // S7.5: min/max document max 8 direct args and array fallback.
    const exprRef = getGenUiReference("expressions");
    for (const fn of ["hsl", "rgb", "mixColor", "clamp", "fixed", "percent", "filter", "map", "sum", "sortBy"]) {
      assert.ok(exprRef.includes(fn), `expressions reference should document ${fn}`);
    }
    assert.match(exprRef, /min\(a,b,\.\.\.\)` \(at most 8 direct args; use `min\(arr\)`/);
    assert.match(exprRef, /max\(a,b,\.\.\.\)` \(at most 8 direct args; use `max\(arr\)`/);
  });

  test("canvas reference preserves vector length, direction and component projections over the slider range", () => {
    const [example] = extractSucoUiFences(getGenUiReference("canvas"));
    assert.ok(example);
    const compiled = compileUiBlock(example);
    if (!compiled.ok) assert.fail(compiled.reason);
    const { doc } = compiled;
    assert.ok(doc.root.type === "stack");
    const slider = doc.root.children.find((node) => node.type === "slider");
    const canvas = doc.root.children.find((node) => node.type === "canvas");
    assert.ok(slider && canvas);
    assert.deepEqual([slider.min, slider.max], [0, 90]);
    let magnitude: number | undefined;
    for (let angle = slider.min; angle <= slider.max; angle += slider.step ?? 1) {
      const snap = evaluateUiDocumentRender(doc, { ...doc.initialState, [slider.stateKey]: angle });
      assert.equal(snap.failedComputed.size, 0);
      assert.equal(snap.budgetExceeded, false);
      const value = (spec: UiNumericSpec) => {
        const n = resolveUiNumericValue(spec, snap);
        assert.ok(n !== undefined);
        return n;
      };
      const visible: UiCanvasPrimitive[] = canvas.primitives.filter((p) =>
        evaluateUiSnapshotCondition(p.visibleWhen, snap, "visible"),
      );
      const lines = visible.filter((p) => p.kind === "line");
      const vectors = lines.filter((line) => line.arrowEnd);
      const force = vectors.find((v) => value(v.x1) !== value(v.x2) && value(v.y1) !== value(v.y2)) ?? vectors[0];
      assert.ok(force);
      const x = value(force.x1);
      const y = value(force.y1);
      const dx = value(force.x2) - x;
      const dy = y - value(force.y2);
      magnitude ??= Math.hypot(dx, dy);
      assert.ok(magnitude > 0 && Math.abs(Math.hypot(dx, dy) - magnitude) < 1e-8);
      assert.ok(Math.abs((Math.atan2(dy, dx) * 180) / Math.PI - angle) < 1e-8);
      for (const dot of visible.filter((p) => p.kind === "circle")) {
        assert.deepEqual([value(dot.cx), value(dot.cy)], [x, y]);
      }
      if (angle === 0 || angle === 90) {
        assert.equal(vectors.length, 1);
        continue;
      }
      assert.equal(vectors.length, 3);
      for (const v of vectors) {
        assert.deepEqual([value(v.x1), value(v.y1)], [x, y]);
        assert.equal(v.dash, undefined);
      }
      assert.ok(vectors.some((v) => value(v.x2) === x && value(v.y2) === value(force.y2)));
      assert.ok(vectors.some((v) => value(v.y2) === y && value(v.x2) === value(force.x2)));
      const arc = visible.find((p) => p.kind === "arc");
      assert.ok(arc && value(arc.r) < dx, `angle arc crosses the vertical projection at ${angle}°`);
      for (const p of visible) {
        if (p.kind === "text" && p.content.endsWith("°")) {
          assert.ok(value(p.x) + 14 < value(force.x2), `angle label touches the projection at ${angle}°`);
        }
      }
      const guides = lines.filter((line) => line.dash);
      if (angle === doc.initialState[slider.stateKey]) assert.equal(guides.length, 2);
      for (const guide of guides) {
        const [x1, x2] = [value(guide.x1), value(guide.x2)];
        const [y1, y2] = [value(guide.y1), value(guide.y2)];
        assert.ok((x1 === x2) !== (y1 === y2), "expected a non-empty axis-aligned projection");
        for (const v of vectors) {
          const gap = Math.hypot(distanceToInterval(value(v.x2), x1, x2), distanceToInterval(value(v.y2), y1, y2));
          assert.ok(gap >= 6, `guide touches an arrow at ${angle}°`);
        }
      }
    }
  });

  test("every suco-ui JSON example across all reference topics compiles cleanly, renders without failure, and all chart nodes are initially plotable", () => {
    const fencesByTopic = new Map<string, string[]>();
    let totalChartsChecked = 0;

    for (const topic of GENUI_REFERENCE_TOPICS) {
      const fences = extractSucoUiFences(getGenUiReference(topic));
      fencesByTopic.set(topic, fences);
      for (let i = 0; i < fences.length; i++) {
        const compiled = compileUiBlock(fences[i]!);
        if (!compiled.ok) {
          assert.fail(`topic "${topic}" example #${i + 1} failed to compile: ${compiled.reason}`);
        }
        const snapshot = evaluateUiDocumentRender(compiled.doc, compiled.doc.initialState);
        assert.equal(snapshot.budgetExceeded, false, `topic "${topic}" example #${i + 1} exceeded render budget`);
        assert.equal(snapshot.failedComputed.size, 0, `topic "${topic}" example #${i + 1} had failed computed entries`);
        const searchText = extractUiBlockSearchText(compiled.doc);
        assert.ok(searchText.trim().length > 20, `topic "${topic}" example #${i + 1} should produce searchText`);

        for (const chart of findCharts(compiled.doc.root)) {
          totalChartsChecked += 1;
          const rows = "data" in chart ? filterUiChartData(chart, snapshot.scope) : undefined;
          const plotability = checkUiChartPlotable(chart, rows, snapshot);
          assert.equal(
            plotability.plotable,
            true,
            `topic "${topic}" example #${i + 1} chart "${chart.title ?? chart.kind}" must be plotable in initial state (got ${JSON.stringify(plotability)})`,
          );
        }
      }
    }

    assert.ok(totalChartsChecked >= 1, "expected at least one chart node verified across reference topics");

    // Charts topic example: initial state ("all") and each specific region option filter to plotable rows.
    const chartFences = fencesByTopic.get("charts") ?? [];
    assert.ok(chartFences.length >= 1, "charts topic should include a complete compilable suco-ui example");
    const chartCompiled = compileUiBlock(chartFences[0]!);
    if (!chartCompiled.ok) assert.fail(`charts example failed to compile: ${chartCompiled.reason}`);
    const chartNode = findCharts(chartCompiled.doc.root)[0];
    assert.ok(chartNode && "data" in chartNode && chartNode.filterByState !== undefined);
    const initialSnap = evaluateUiDocumentRender(chartCompiled.doc, chartCompiled.doc.initialState);
    assert.equal(filterUiChartData(chartNode, initialSnap.scope).length, 4);
    for (const region of ["us", "eu"]) {
      const regionSnap = evaluateUiDocumentRender(chartCompiled.doc, { ...chartCompiled.doc.initialState, region });
      const filtered = filterUiChartData(chartNode, regionSnap.scope);
      assert.equal(filtered.length, 2, `region=${region} should yield 2 rows`);
      assert.equal(checkUiChartPlotable(chartNode, filtered, regionSnap).plotable, true);
    }

    // Examples topic: 4 complete working examples with interactive behavior assertions.
    const exampleFences = fencesByTopic.get("examples") ?? [];
    assert.equal(
      exampleFences.length,
      4,
      "expected 4 complete working examples (palette, Amdahl, flowchart, decision card)",
    );

    const compiledDocs = exampleFences.map((raw, idx) => {
      const compiled = compileUiBlock(raw);
      if (!compiled.ok) assert.fail(`example #${idx + 1} failed to compile: ${compiled.reason}`);
      const snapshot = evaluateUiDocumentRender(compiled.doc, compiled.doc.initialState);
      const searchText = extractUiBlockSearchText(compiled.doc);
      return { doc: compiled.doc, snapshot, searchText };
    });

    // Example 1: Color palette resolves dynamic HSL & mixColor specs cleanly.
    const palette = compiledDocs[0]!;
    assert.match(palette.searchText, /Brand Accent Palette/);
    const updatedPalette = evaluateUiDocumentRender(palette.doc, { hue: 145, sat: 70, light: 42 });
    assert.equal(updatedPalette.failedComputed.size, 0);
    assert.equal(
      resolveUiColorSpec({ expr: "customColor", ast: palette.doc.computed!.customColor!.ast }, updatedPalette),
      "hsl(145, 70%, 42%)",
    );
    assert.match(String(updatedPalette.scope.tintColor), /^#[0-9a-f]{6}$/);

    // Example 2: Amdahl's Law simulator computes speedup and supports set_state preset button.
    const amdahl = compiledDocs[1]!;
    assert.match(amdahl.searchText, /Amdahl's Law Speedup Simulator/);
    assert.ok(typeof amdahl.snapshot.scope.speedup === "number" && amdahl.snapshot.scope.speedup > 3.3);
    const amdahlButtons = findButtons(amdahl.doc.root);
    const presetBtn = amdahlButtons.find((b) => b.action.kind === "set_state");
    assert.ok(presetBtn);
    const presetUpdates = evaluateUiButtonUpdates(presetBtn.action, amdahl.doc, amdahl.doc.initialState);
    assert.deepEqual(presetUpdates, { parallelPct: 95, cores: 16 });
    const afterPreset = evaluateUiDocumentRender(amdahl.doc, { ...amdahl.doc.initialState, ...presetUpdates });
    assert.ok(
      typeof afterPreset.scope.speedup === "number" &&
        afterPreset.scope.speedup > (amdahl.snapshot.scope.speedup as number),
    );

    // Example 3: Architecture flowchart compiles with deterministic layout for all 5 nodes & 5 edges.
    const flow = compiledDocs[2]!;
    assert.match(flow.searchText, /Request Processing Pipeline/);
    assert.equal(flow.doc.root.type, "stack");
    const flowNode = flow.doc.root.type === "stack" ? flow.doc.root.children[0] : undefined;
    assert.ok(flowNode && flowNode.type === "flowchart");
    assert.equal(flowNode.layout.nodes.length, 5);
    assert.equal(flowNode.layout.edges.length, 5);

    // Example 4: Decision card submit button formats visible reply + payloadKeys cleanly.
    const decision = compiledDocs[3]!;
    assert.match(decision.searchText, /Choose Persistence Strategy/);
    const submitBtn = findButtons(decision.doc.root).find((b) => b.action.kind === "submit");
    assert.ok(submitBtn && submitBtn.action.kind === "submit");
    const formatted = formatUiButtonSubmitMessage(submitBtn.action, decision.snapshot, decision.doc.initialState);
    assert.match(formatted, /SQLite \(WAL\)/);
    assert.match(formatted, /- engine: sqlite/);
    assert.match(formatted, /- migrations: true/);
    assert.match(formatted, /- durability: Crash-safe on disk/);
  });
});
