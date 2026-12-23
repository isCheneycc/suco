import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  compileUiBlock,
  estimateCompiledUiBlockBytes,
  evaluateUiDocumentRender,
  evaluateUiSnapshotCondition,
  extractUiBlockSearchText,
  fingerprintUiFenceBody,
  isValidPrecompiledUiEntry,
  resolveUiColorSpec,
  resolveUiNumericValue,
  UI_BLOCK_MAX_CANVASES,
  UI_CANVAS_MAX_COORD,
  UI_CANVAS_MAX_DASH_SEGMENTS,
  UI_CANVAS_MAX_HEIGHT,
  UI_CANVAS_MAX_PATH_COMMANDS,
  UI_CANVAS_MAX_PATH_LENGTH,
  UI_CANVAS_MAX_POLY_POINTS,
  UI_CANVAS_MAX_PRIMITIVES,
  UI_CANVAS_MAX_TOTAL_PRIMITIVES,
  UI_CANVAS_MAX_WIDTH,
  UI_CANVAS_MIN_HEIGHT,
  UI_CANVAS_MIN_WIDTH,
  validateSvgPathData,
} from "../uiBlockCompiler.ts";

describe("L3 vector canvas primitive & SVG path validator", () => {
  test("validateSvgPathData accepts all 20 SVG commands, implicit moveto->lineto, compact numbers, and compact arc flags", () => {
    const validCases: Array<[string, number]> = [
      ["M 0 0 L 10 20 Z", 3],
      ["m 10,20 30,40 -5-5 z", 4],
      ["M0 0H100V50h-20v-10Z", 6],
      ["M0 0 C 10 20, 30 40, 50 60 S 70 80 90 100", 3],
      ["M0 0 c1 2 3 4 5 6 s7 8 9 10 Q11 12 13 14 q1 2 3 4 T20 20 t5 5", 7],
      ["a1 1 0 0110 10", 1],
      ["M0 0 a1 1 0 0110 10 2 2 0 10-5-5", 3],
      ["M0 0 A 25 25 0 01,50 50", 2],
      ["M10. 20. L-10.5.5e2 .25-.75", 3],
      [`M ${UI_CANVAS_MAX_COORD} ${-UI_CANVAS_MAX_COORD} L 0 0`, 2],
      ["M0 0" + " L1 1".repeat(UI_CANVAS_MAX_PATH_COMMANDS - 1), UI_CANVAS_MAX_PATH_COMMANDS],
    ];

    for (const [d, expectedCount] of validCases) {
      const res = validateSvgPathData(d);
      assert.deepEqual(res, { ok: true, commandCount: expectedCount }, `expected valid path: ${d}`);
    }
  });

  test("validateSvgPathData rejects illegal commands, bad arc flags, truncated args, out-of-range coords, over-limit commands/length, and control chars", () => {
    const invalidCases: string[] = [
      "",
      "   ",
      "10 20",
      "M 0 0 X 10 10",
      "M",
      "M 10",
      "M 0 0 L 10",
      "M 0 0 C 1 2 3 4 5",
      "M 0 0 Q 1 2 3",
      "M 0 0 A 10 10 0 0 1 20",
      "M 0 0 A 10 10 0 2 1 20 20",
      "a1 1 0 0210 10",
      "M 0 0 Z 10 10",
      "M,0 0",
      "M 0 0,",
      "M 0,,0",
      "M 0 0, L 10 10",
      "M 0 0 L 1e 0",
      "M 0 0 L 1e+ 0",
      "M 0 0 L . 0",
      `M 0 0 L ${UI_CANVAS_MAX_COORD + 1} 0`,
      `M 0 0 L ${-(UI_CANVAS_MAX_COORD + 0.01)} 0`,
      "M 0 0 L 1e309 0",
      "M0 0" + " L1 1".repeat(UI_CANVAS_MAX_PATH_COMMANDS),
      "M 0 0 " + " ".repeat(UI_CANVAS_MAX_PATH_LENGTH),
      "M 0 0\nL 10 10",
      "M 0 0\tL 10 10",
      "M 0 0\u0000L 10 10",
      "M 0 0\uD800",
    ];

    for (const d of invalidCases) {
      const res = validateSvgPathData(d);
      assert.equal(res.ok, false, `expected invalid path: ${JSON.stringify(d.slice(0, 60))}`);
    }
  });

  test("compiles all 9 canvas primitives with dynamic expressions, normalizes line.arrow, evaluates render snapshot & searchText, and round-trips through wireGuard", () => {
    const rawDoc = {
      version: 1,
      title: "Spring-Mass Vector Diagram",
      fallbackText: "Interactive vector diagram of a spring-mass oscillator.",
      initialState: { offset: 40, showForce: true, accent: "#2563EB" },
      computed: {
        massX: "120 + offset",
        forceLabel: "'F = ' + fixed(offset * 0.5, 1) + ' N'",
      },
      root: {
        type: "canvas",
        title: "Oscillator {{offset}}px",
        width: 480,
        height: 220,
        background: "card",
        primitives: [
          {
            kind: "rect",
            x: { expr: "massX" },
            y: 70,
            width: 64,
            height: 64,
            radius: 8,
            fill: { expr: "accent" },
            stroke: "#1d4ed8",
            strokeWidth: 2,
            opacity: 0.9,
          },
          {
            kind: "circle",
            cx: 40,
            cy: 102,
            r: 12,
            fill: "muted",
            stroke: "border",
            strokeWidth: 1.5,
          },
          {
            kind: "ellipse",
            cx: 380,
            cy: 102,
            rx: 28,
            ry: 16,
            rotation: "{{offset}}",
            stroke: "chart-2",
            dash: [4, 2],
          },
          {
            kind: "line",
            x1: 52,
            y1: 102,
            x2: { expr: "massX" },
            y2: 102,
            stroke: "foreground",
            strokeWidth: 2,
            arrowStart: false,
            arrow: true,
          },
          {
            kind: "polyline",
            points: [
              { x: 52, y: 102 },
              { x: 80, y: 88 },
              { x: { expr: "massX" }, y: 102 },
            ],
            stroke: "warning",
            strokeWidth: 1.5,
            arrowEnd: true,
          },
          {
            kind: "polygon",
            points: [
              { x: 10, y: 170 },
              { x: 30, y: 150 },
              { x: 50, y: 170 },
            ],
            fill: "rgba(37, 99, 235, 0.25)",
            stroke: "#2563EB",
          },
          {
            kind: "path",
            d: "M 20 20 Q 100 5 180 20 a10 10 0 0115 10 Z",
            fill: "transparent",
            fillRule: "evenodd",
            stroke: "chart-3",
            strokeWidth: 1.5,
            dash: [6, 3, 2, 3],
          },
          {
            kind: "arc",
            cx: 300,
            cy: 102,
            r: 24,
            startAngle: 0,
            endAngle: { expr: "offset * 4" },
            counterclockwise: false,
            stroke: "success",
            strokeWidth: 3,
          },
          {
            kind: "text",
            x: { expr: "massX + 32" },
            y: 52,
            content: "{{forceLabel}}",
            size: 14,
            weight: 600,
            align: "center",
            baseline: "middle",
            color: "{{accent}}",
            maxWidth: 160,
            visibleWhen: { stateKey: "showForce", equals: true },
          },
          {
            kind: "text",
            x: 20,
            y: 200,
            content: "Hidden note",
            visibleWhen: { expr: "offset > 100" },
          },
        ],
      },
    };

    const rawText = JSON.stringify(rawDoc);
    const compiled = compileUiBlock(rawText);
    assert.equal(compiled.ok, true, compiled.ok ? "" : compiled.reason);
    if (!compiled.ok) return;

    assert.equal(compiled.doc.root.type, "canvas");
    if (compiled.doc.root.type !== "canvas") return;
    assert.equal(compiled.doc.root.primitives.length, 10);

    // Compile-time normalization: `line.arrow: true` -> `arrowEnd: true`, no `arrow` key on compiled IR.
    const linePrim = compiled.doc.root.primitives[3]!;
    assert.equal(linePrim.kind, "line");
    if (linePrim.kind === "line") {
      assert.equal(linePrim.arrowEnd, true);
      assert.equal("arrow" in linePrim, false);
    }

    // Unified render snapshot evaluates all numeric/color/template/visibleWhen specs under shared budget.
    const render = evaluateUiDocumentRender(compiled.doc, compiled.doc.initialState);
    assert.equal(render.budgetExceeded, false);
    assert.equal(render.failedComputed.size, 0);
    const rectPrim = compiled.doc.root.primitives[0]!;
    assert.equal(rectPrim.kind, "rect");
    if (rectPrim.kind === "rect") {
      assert.equal(resolveUiNumericValue(rectPrim.x, render), 160);
      assert.equal(resolveUiColorSpec(rectPrim.fill, render), "#2563EB");
    }
    const textPrim = compiled.doc.root.primitives[8]!;
    const hiddenPrim = compiled.doc.root.primitives[9]!;
    assert.equal(evaluateUiSnapshotCondition(textPrim.visibleWhen, render, "visible"), true);
    assert.equal(evaluateUiSnapshotCondition(hiddenPrim.visibleWhen, render, "visible"), false);
    assert.equal(render.templates.get("{{forceLabel}}"), "F = 20.0 N");
    if (textPrim.kind === "text") {
      assert.equal(resolveUiColorSpec(textPrim.color, render), "#2563EB");
    }

    // Search text includes canvas title and initially visible text primitive, excluding hidden text primitive.
    const searchText = extractUiBlockSearchText(compiled.doc);
    assert.ok(searchText.includes("Oscillator 40px"));
    assert.ok(searchText.includes("F = 20.0 N"));
    assert.equal(searchText.includes("Hidden note"), false);

    // Byte estimation accounts for canvas primitives.
    const singlePrimCompiled = compileUiBlock({
      root: {
        type: "canvas",
        width: 100,
        height: 100,
        primitives: [{ kind: "rect", x: 0, y: 0, width: 10, height: 10, fill: "#000" }],
      },
    });
    assert.equal(singlePrimCompiled.ok, true);
    if (singlePrimCompiled.ok) {
      assert.ok(
        estimateCompiledUiBlockBytes(compiled.doc) > estimateCompiledUiBlockBytes(singlePrimCompiled.doc) + 500,
      );
    }

    // Wire round-trip passes isValidPrecompiledUiEntry.
    const wireEntry = JSON.parse(
      JSON.stringify({
        source: "fence",
        index: 0,
        rawHash: fingerprintUiFenceBody(rawText),
        result: compiled,
      }),
    ) as unknown;
    assert.equal(isValidPrecompiledUiEntry(wireEntry), true);

    // Wire guard strictly rejects unnormalized `arrow` key on `line`.
    const tamperedArrow = structuredClone(wireEntry) as {
      result: { doc: { root: { primitives: Array<Record<string, unknown>> } } };
    };
    tamperedArrow.result.doc.root.primitives[3]!.arrow = true;
    assert.equal(isValidPrecompiledUiEntry(tamperedArrow), false);

    // Wire guard strictly rejects tampered invalid SVG path.
    const tamperedPath = structuredClone(wireEntry) as {
      result: { doc: { root: { primitives: Array<Record<string, unknown>> } } };
    };
    tamperedPath.result.doc.root.primitives[6]!.d = "M 0 0 X 10 10";
    assert.equal(isValidPrecompiledUiEntry(tamperedPath), false);

    // Wire guard rejects partial: true when result.ok is false.
    assert.equal(
      isValidPrecompiledUiEntry({
        source: "fence",
        index: 0,
        rawHash: "f:1:0123456789abcdef",
        result: { ok: false, reason: "invalid_json", fallbackText: "" },
        partial: true,
      }),
      false,
    );
  });

  test("enforces canvas count, primitive count, dimension, coordinate, dash, paint, and text bounds symmetrically", () => {
    const validRect = { kind: "rect", x: 0, y: 0, width: 20, height: 20, fill: "#2563EB" };
    const makeCanvas = (overrides: Record<string, unknown> = {}) => ({
      type: "canvas",
      width: 200,
      height: 120,
      primitives: [validRect],
      ...overrides,
    });

    // Exact bounds pass.
    assert.equal(
      compileUiBlock({ root: makeCanvas({ width: UI_CANVAS_MIN_WIDTH, height: UI_CANVAS_MIN_HEIGHT }) }).ok,
      true,
    );
    assert.equal(
      compileUiBlock({ root: makeCanvas({ width: UI_CANVAS_MAX_WIDTH, height: UI_CANVAS_MAX_HEIGHT }) }).ok,
      true,
    );
    assert.equal(
      compileUiBlock({
        root: {
          type: "stack",
          children: Array.from({ length: UI_BLOCK_MAX_CANVASES }, () => makeCanvas()),
        },
      }).ok,
      true,
    );

    const invalidRoots: Array<[string, Record<string, unknown>]> = [
      [
        "too many canvases",
        { type: "stack", children: Array.from({ length: UI_BLOCK_MAX_CANVASES + 1 }, () => makeCanvas()) },
      ],
      ["width too small", makeCanvas({ width: UI_CANVAS_MIN_WIDTH - 1 })],
      ["width too large", makeCanvas({ width: UI_CANVAS_MAX_WIDTH + 1 })],
      ["height too small", makeCanvas({ height: UI_CANVAS_MIN_HEIGHT - 1 })],
      ["height too large", makeCanvas({ height: UI_CANVAS_MAX_HEIGHT + 1 })],
      ["empty primitives", makeCanvas({ primitives: [] })],
      [
        "too many primitives per canvas",
        makeCanvas({ primitives: Array.from({ length: UI_CANVAS_MAX_PRIMITIVES + 1 }, () => validRect) }),
      ],
      [
        "too many total primitives across block",
        {
          type: "stack",
          children: [
            makeCanvas({ primitives: Array.from({ length: UI_CANVAS_MAX_PRIMITIVES }, () => validRect) }),
            makeCanvas({ primitives: Array.from({ length: UI_CANVAS_MAX_PRIMITIVES }, () => validRect) }),
            makeCanvas({ primitives: [validRect] }),
          ],
        },
      ],
      [
        "rect missing fill and stroke",
        makeCanvas({ primitives: [{ kind: "rect", x: 0, y: 0, width: 10, height: 10 }] }),
      ],
      [
        "rect negative width",
        makeCanvas({ primitives: [{ kind: "rect", x: 0, y: 0, width: -1, height: 10, fill: "#000" }] }),
      ],
      [
        "rect coord over max",
        makeCanvas({
          primitives: [{ kind: "rect", x: UI_CANVAS_MAX_COORD + 1, y: 0, width: 10, height: 10, fill: "#000" }],
        }),
      ],
      ["line missing stroke", makeCanvas({ primitives: [{ kind: "line", x1: 0, y1: 0, x2: 10, y2: 10 }] })],
      ["CSS named color rejected", makeCanvas({ primitives: [{ kind: "circle", cx: 10, cy: 10, r: 5, fill: "red" }] })],
      ["strokeWidth out of range", makeCanvas({ primitives: [{ ...validRect, stroke: "#000", strokeWidth: 20 }] })],
      [
        "dash too many segments",
        makeCanvas({
          primitives: [
            { ...validRect, stroke: "#000", dash: Array.from({ length: UI_CANVAS_MAX_DASH_SEGMENTS + 1 }, () => 2) },
          ],
        }),
      ],
      ["dash segment too small", makeCanvas({ primitives: [{ ...validRect, stroke: "#000", dash: [0.1] }] })],
      ["opacity out of range", makeCanvas({ primitives: [{ ...validRect, opacity: 1.1 }] })],
      [
        "polyline < 2 points",
        makeCanvas({ primitives: [{ kind: "polyline", points: [{ x: 0, y: 0 }], stroke: "#000" }] }),
      ],
      [
        "polygon < 3 points",
        makeCanvas({
          primitives: [
            {
              kind: "polygon",
              points: [
                { x: 0, y: 0 },
                { x: 1, y: 1 },
              ],
              fill: "#000",
            },
          ],
        }),
      ],
      [
        "polygon > max points",
        makeCanvas({
          primitives: [
            {
              kind: "polygon",
              points: Array.from({ length: UI_CANVAS_MAX_POLY_POINTS + 1 }, (_, i) => ({ x: i, y: i })),
              fill: "#000",
            },
          ],
        }),
      ],
      ["text empty content", makeCanvas({ primitives: [{ kind: "text", x: 10, y: 10, content: "   " }] })],
      ["text size too small", makeCanvas({ primitives: [{ kind: "text", x: 10, y: 10, content: "hi", size: 8 }] })],
      ["text weight invalid", makeCanvas({ primitives: [{ kind: "text", x: 10, y: 10, content: "hi", weight: 800 }] })],
      [
        "text maxWidth too small",
        makeCanvas({ primitives: [{ kind: "text", x: 10, y: 10, content: "hi", maxWidth: 8 }] }),
      ],
      ["canvas background gradient rejected", makeCanvas({ background: "linear-gradient(#000, #fff)" })],
    ];

    assert.equal(UI_CANVAS_MAX_TOTAL_PRIMITIVES, 192);
    for (const [label, root] of invalidRoots) {
      const res = compileUiBlock({ root });
      assert.equal(res.ok, false, `expected failure for: ${label}`);
    }
  });

  test("Stage 5b-1 (M5): validates cumulative relative SVG coordinates, reflected control points, Z subpath reset, and SVG F.6.5/F.6.6 arc radius scaling overflow", () => {
    // M5 counterexample 1: tiny rx with huge ry scales ry to ~5e41 -> f32 Infinity in CoreGraphics!
    const arcOverflow = validateSvgPathData("M0 0 A1e-36 10000 0 0 1 100 0");
    assert.deepEqual(arcOverflow, { ok: false, reason: "arc_geometry_overflow" });
    assert.equal(
      compileUiBlock({
        root: {
          type: "canvas",
          width: 200,
          height: 100,
          primitives: [{ kind: "path", d: "M0 0 A1e-36 10000 0 0 1 100 0", stroke: "#2563EB" }],
        },
      }).ok,
      false,
    );

    // Subnormal / f32-underflow tiny radii also fail arc_geometry_overflow.
    assert.deepEqual(validateSvgPathData("M0 0 A1e-200 100 0 0 1 10 0"), {
      ok: false,
      reason: "arc_geometry_overflow",
    });
    assert.deepEqual(validateSvgPathData("M0 0 A1e-5 10000 0 0 1 100 0"), {
      ok: false,
      reason: "arc_geometry_overflow",
    });
    assert.deepEqual(validateSvgPathData("M0 0 A1e-20 100 0 0 1 0 100"), {
      ok: false,
      reason: "arc_geometry_overflow",
    });

    // M5 counterexample 2: relative coordinates accumulating beyond UI_CANVAS_MAX_COORD (10,000).
    for (const overflowPath of [
      "M10000 0 h10000",
      "M0 10000 v1",
      "M-10000 0 l-1 0",
      "M8000 0 c5000 0 0 0 0 0",
      "M8000 0 q5000 0 0 0",
      "M0 0 C0 0 -10000 0 10000 0 S0 0 0 0",
      "M0 0 Q-10000 0 10000 0 T0 0",
      "M9000 0 a10 10 0 0 1 2000 0",
    ]) {
      assert.deepEqual(validateSvgPathData(overflowPath), { ok: false, reason: "coord_out_of_range" }, overflowPath);
    }

    // Valid edge cases: Z resets pen back to subpath start; large normal arcs and degenerate zero-radius arcs pass.
    assert.equal(validateSvgPathData("M10000 0 h-10000 Z h-10000").ok, true);
    assert.equal(validateSvgPathData("M0 0 A10000 10000 0 0 1 10 0").ok, true);
    assert.equal(validateSvgPathData("M0 0 a1 1 0 0110 10").ok, true);
    assert.equal(validateSvgPathData("M0 0 A0 10 0 0 1 100 0").ok, true);
    assert.equal(validateSvgPathData("M50 50 A10 10 0 0 1 50 50").ok, true);

    // Wire guard symmetrically rejects tampered cumulative overflow / arc overflow paths.
    const valid = compileUiBlock({
      root: {
        type: "canvas",
        width: 200,
        height: 100,
        primitives: [{ kind: "path", d: "M0 0 L10 10", stroke: "#2563EB" }],
      },
    });
    assert.equal(valid.ok, true);
    if (!valid.ok) return;
    for (const tamperedD of ["M0 0 A1e-36 10000 0 0 1 100 0", "M10000 0 h10000"]) {
      const wire = JSON.parse(
        JSON.stringify({ source: "fence", index: 0, rawHash: "f:1:0123456789abcdef", result: valid }),
      ) as { result: { doc: { root: { primitives: Array<{ d: string }> } } } };
      wire.result.doc.root.primitives[0]!.d = tamperedD;
      assert.equal(isValidPrecompiledUiEntry(wire), false, `wire guard should reject ${tamperedD}`);
    }
  });

  test("Stage 5b-1 (S3): propagates failedComputed to canvas numeric/color expressions and templates while keeping legitimate null fallbacks", () => {
    const compiled = compileUiBlock({
      initialState: { s: "x".repeat(1000) },
      computed: {
        bad: "s + s + s + s + s", // exceeds 4096 string limit -> enters failedComputed
        legitNull: "null", // succeeds with value null -> NOT in failedComputed
      },
      root: {
        type: "canvas",
        width: 300,
        height: 160,
        primitives: [
          {
            kind: "circle",
            cx: { expr: "bad ?? 42" },
            cy: 40,
            r: 10,
            fill: { expr: "bad === null ? 'primary' : 'muted'" },
          },
          {
            kind: "circle",
            cx: { expr: "legitNull ?? 42" },
            cy: 80,
            r: 10,
            fill: { expr: "legitNull === null ? 'primary' : 'muted'" },
          },
          {
            kind: "text",
            x: 20,
            y: 120,
            content: "{{bad ?? 'OK'}}",
            color: "{{bad === null ? 'primary' : 'muted'}}",
          },
          {
            kind: "text",
            x: 20,
            y: 140,
            content: "{{legitNull ?? 'OK'}}",
            color: "{{legitNull === null ? 'primary' : 'muted'}}",
          },
        ],
      },
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok || compiled.doc.root.type !== "canvas") return;

    const snap = evaluateUiDocumentRender(compiled.doc, compiled.doc.initialState);
    assert.equal(snap.failedComputed.has("bad"), true);
    assert.equal(snap.failedComputed.has("legitNull"), false);

    const [badCircle, okCircle, badText, okText] = compiled.doc.root.primitives;
    assert.ok(badCircle?.kind === "circle" && okCircle?.kind === "circle");
    assert.ok(badText?.kind === "text" && okText?.kind === "text");

    // Failed computed must NOT be written into exprValues and must degrade to undefined / empty string.
    assert.equal(snap.exprValues.has("bad ?? 42"), false);
    assert.equal(snap.exprValues.has("bad === null ? 'primary' : 'muted'"), false);
    assert.equal(resolveUiNumericValue(badCircle.cx, snap), undefined);
    assert.equal(resolveUiColorSpec(badCircle.fill, snap), undefined);
    assert.equal(snap.templates.get("{{bad ?? 'OK'}}"), "");
    assert.equal(resolveUiColorSpec(badText.color, snap), undefined);

    // Legitimate null continues to support `??` and `=== null` fallbacks cleanly.
    assert.equal(resolveUiNumericValue(okCircle.cx, snap), 42);
    assert.equal(resolveUiColorSpec(okCircle.fill, snap), "primary");
    assert.equal(snap.templates.get("{{legitNull ?? 'OK'}}"), "OK");
    assert.equal(resolveUiColorSpec(okText.color, snap), "primary");
  });

  test("Stage 5c-1 (M5-R2): aligns SVG path cumulative state with f32 semantics and rejects sub-1e-6 non-zero arc radii before coincident-endpoint return", () => {
    // Astra R2 counterexample: in f64 the 4 relative `h.00048828125` moves reach `8192.001953125` (coincident endpoint),
    // but in f32 (NSH Rust `parse_svg_path`) `8192 + 0.00048828125` rounds to even back to `8192`.
    const astraCounterexample =
      "M8192 0 h.00048828125 h.00048828125 h.00048828125 h.00048828125 A2e-38 10000 0 0 1 8192.001953125 0";
    assert.deepEqual(validateSvgPathData(astraCounterexample), { ok: false, reason: "arc_geometry_overflow" });

    // Pure f32 ULP drift counterexample whose raw radius `1e-6` passes the lower bound floor, proving Math.fround catches drift!
    const f32DriftOnly =
      "M8192 0 h.00048828125 h.00048828125 h.00048828125 h.00048828125 A1e-6 10000 0 0 1 8192.001953125 0";
    assert.deepEqual(validateSvgPathData(f32DriftOnly), { ok: false, reason: "arc_geometry_overflow" });

    // Sub-1e-6 non-zero arc radii rejected even when endpoints coincide (checked before coincident short-circuit).
    assert.deepEqual(validateSvgPathData("M50 50 A1e-7 10 0 0 1 50 50"), {
      ok: false,
      reason: "arc_geometry_overflow",
    });
    assert.deepEqual(validateSvgPathData("M50 50 A1e-46 10 0 0 1 50 50"), {
      ok: false,
      reason: "arc_geometry_overflow",
    });
    assert.deepEqual(validateSvgPathData("M50 50 A10 -5e-7 0 0 1 50 50"), {
      ok: false,
      reason: "arc_geometry_overflow",
    });

    // Both compileUiBlock and isValidPrecompiledUiEntry reject the Astra counterexample.
    assert.equal(
      compileUiBlock({
        root: {
          type: "canvas",
          width: 240,
          height: 120,
          primitives: [{ kind: "path", d: astraCounterexample, stroke: "#2563EB" }],
        },
      }).ok,
      false,
    );

    const valid = compileUiBlock({
      root: {
        type: "canvas",
        width: 240,
        height: 120,
        primitives: [{ kind: "path", d: "M0 0 L10 10", stroke: "#2563EB" }],
      },
    });
    assert.equal(valid.ok, true);
    if (valid.ok) {
      for (const tamperedD of [astraCounterexample, f32DriftOnly, "M50 50 A1e-7 10 0 0 1 50 50"]) {
        const wire = JSON.parse(
          JSON.stringify({ source: "fence", index: 0, rawHash: "f:1:0123456789abcdef", result: valid }),
        ) as { result: { doc: { root: { primitives: Array<{ d: string }> } } } };
        wire.result.doc.root.primitives[0]!.d = tamperedD;
        assert.equal(isValidPrecompiledUiEntry(wire), false, `wire guard should reject ${tamperedD}`);
      }
    }

    // Legitimate common paths, zero-radius straight-line arcs, and exact 1e-6 floor with tiny chord still pass.
    assert.equal(validateSvgPathData("M0 0 A1e-6 1e-6 0 0 1 1e-6 0").ok, true);
    assert.equal(validateSvgPathData("M0 0 A0 10 0 0 1 50 0").ok, true);
    assert.equal(validateSvgPathData("M10 10 C20 0 40 0 50 10 S80 20 90 10 Q100 0 110 10 T130 10 Z").ok, true);
  });

  test("Stage 5c-3 (M5-R3): rejects exact f32 half-ULP midpoints causing dec->f64->f32 double-rounding drift while allowing normal decimals and small arcs", () => {
    const prefix32 = "M0 0h" + "8192.0004882812501 -8192 ".repeat(32);
    const midpointCases = [
      "M8192.0004882812501 0 A1e-6 10000 0 0 1 8192 0",
      "M8192.0004882812501 0 h1808",
      `${prefix32}A.01 10000 0 0 1 -.1875 0`,
      `${prefix32}h10000`,
    ];
    for (const d of midpointCases) {
      assert.deepEqual(validateSvgPathData(d), { ok: false, reason: "invalid_number" }, `should reject ${d}`);
      assert.equal(
        compileUiBlock({
          root: { type: "canvas", width: 240, height: 120, primitives: [{ kind: "path", d, stroke: "#2563EB" }] },
        }).ok,
        false,
      );
      const valid = compileUiBlock({
        root: {
          type: "canvas",
          width: 240,
          height: 120,
          primitives: [{ kind: "path", d: "M0 0 L10 10", stroke: "#2563EB" }],
        },
      });
      assert.equal(valid.ok, true);
      if (valid.ok) {
        const wire = JSON.parse(
          JSON.stringify({ source: "fence", index: 0, rawHash: "f:1:0123456789abcdef", result: valid }),
        ) as { result: { doc: { root: { primitives: Array<{ d: string }> } } } };
        wire.result.doc.root.primitives[0]!.d = d;
        assert.equal(isValidPrecompiledUiEntry(wire), false, `wire guard should reject ${d}`);
      }
    }

    // Legitimate decimals, exact binary fractions, and small `.001` arcs remain allowed.
    assert.equal(validateSvgPathData("M0 0 h.00048828125").ok, true);
    assert.equal(validateSvgPathData("M0 0 A.001 .001 0 0 1 .002 0").ok, true);
    assert.equal(validateSvgPathData("M0.1 0.2 L12.34 56.78 C3.14159 2.71828 10.5 20.5 30 40").ok, true);
  });
});
