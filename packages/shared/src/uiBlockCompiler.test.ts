import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  checkUiChartPlotable,
  compileUiBlock,
  countUiChartSeriesPoints,
  estimateUiBlockBytes,
  evaluateUiCondition,
  extractUiBlockSearchText,
  filterUiChartData,
  interpolateUiTemplate,
  isSafeChartNumber,
  projectAssistantSearchText,
  scanMarkdownFences,
  snapSliderValue,
  UI_BLOCK_CHART_MAX_ABS,
  UI_BLOCK_CHART_MIN_NONZERO_ABS,
  UI_BLOCK_MAX_CHART_POINTS,
  UI_BLOCK_MAX_CHART_SERIES,
  UI_BLOCK_MAX_DEPTH,
  UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_BLOCK_MAX_NODES,
  UI_BLOCK_MAX_RAW_BYTES,
  UI_BLOCK_MAX_STATE_KEYS,
  UI_BLOCK_MAX_TABLE_COLS,
  UI_BLOCK_MAX_TABLE_ROWS,
  UI_BLOCK_MAX_TOTAL_CHART_POINTS,
  UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS,
  UI_BLOCK_MAX_TOTAL_TABLE_CELLS,
  UI_BLOCK_SLIDER_MAX_ABS,
  UI_BLOCK_SLIDER_MAX_STEPS,
} from "./uiBlockCompiler.ts";

const makeChartPoints = (n: number) => Array.from({ length: n }, (_, i) => ({ x: `p${i}`, y: i }));

const makeUiFence = (n: number) =>
  [
    "```suco-ui",
    JSON.stringify({
      initialState: { tag: `v${n}` },
      fallbackText: `Fallback-${n}`,
      root: { type: "text", content: `Rendered-${n}-{{tag}}` },
    }),
    "```",
  ].join("\n");

describe("uiBlockCompiler", () => {
  test("compiles full dashboard with all 11 node types, controls, chart, and wrapped ContentBlockEnvelope", () => {
    const envelope = {
      type: "suco.ui",
      version: 1,
      fallbackText: "Q1 内存优化总览：空载 59 MB",
      payload: {
        title: "内存治理仪表盘",
        initialState: {
          region: "all",
          showAlert: true,
          threshold: 80,
          activeTab: "chart",
        },
        root: {
          type: "stack",
          gap: "lg",
          children: [
            {
              type: "stack",
              direction: "horizontal",
              gap: "sm",
              children: [
                { type: "metric", label: "空载内存", value: "59 MB", delta: "-8.2%", tone: "positive" },
                { type: "metric", label: "告警阈值", value: "{{threshold}} MB", tone: "accent" },
              ],
            },
            {
              type: "callout",
              tone: "warning",
              title: "预算提醒",
              text: "超过 {{threshold}} MB 时自动回收冷槽位",
              visibleWhen: { stateKey: "showAlert", equals: true },
            },
            {
              type: "card",
              title: "交互参数",
              subtitle: "本地声明式状态（零 eval）",
              children: [
                { type: "toggle", stateKey: "showAlert", label: "显示预算提醒", description: "切换提示卡片" },
                { type: "slider", stateKey: "threshold", label: "阈值", min: 50, max: 200, step: 10, unit: "MB" },
                {
                  type: "choice",
                  stateKey: "region",
                  label: "视图维度",
                  options: [
                    { id: "all", label: "全部" },
                    { id: "warm", label: "热槽" },
                  ],
                },
              ],
            },
            {
              type: "tabs",
              stateKey: "activeTab",
              items: [
                {
                  id: "chart",
                  label: "趋势图",
                  children: [
                    {
                      type: "chart",
                      kind: "line",
                      title: "10 轮切换内存走势",
                      height: 240,
                      xKey: "round",
                      series: [{ key: "mb", label: "物理内存", color: "#3b82f6" }],
                      data: [
                        { round: "R1", mb: 94, scope: "warm" },
                        { round: "R10", mb: 184, scope: "warm" },
                      ],
                      filterByState: { stateKey: "region", field: "scope", allValue: "all" },
                    },
                  ],
                },
                {
                  id: "table",
                  label: "明细表",
                  children: [
                    { type: "text", content: "各阶段采样明细", variant: "heading" },
                    {
                      type: "table",
                      columns: ["阶段", "占用 (MB)", "通过"],
                      rows: [
                        ["冷启动", 59, true],
                        ["10 轮切换", 184, null],
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    };

    const res = compileUiBlock(JSON.stringify(envelope));
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.equal(res.doc.version, 1);
    assert.equal(res.doc.title, "内存治理仪表盘");
    assert.equal(res.doc.fallbackText, "Q1 内存优化总览：空载 59 MB");
    assert.deepEqual(res.doc.initialState, {
      region: "all",
      showAlert: true,
      threshold: 80,
      activeTab: "chart",
    });
    assert.equal(res.doc.nodeCount, 13);
    assert.equal(res.doc.maxDepth, 3);
    assert.ok(res.estimatedBytes > 500);
    assert.equal(res.estimatedBytes, estimateUiBlockBytes(res.doc));

    // M8: searchText includes initially visible headings/metrics/tab headers/active tab content,
    // and excludes hidden inactive-tab children.
    assert.equal(res.searchText, extractUiBlockSearchText(res.doc));
    for (const expected of [
      "内存治理仪表盘",
      "空载内存",
      "59 MB",
      "80 MB",
      "超过 80 MB 时自动回收冷槽位",
      "趋势图",
      "明细表",
      "10 轮切换内存走势",
      "物理内存",
      "R10",
    ]) {
      assert.ok(res.searchText.includes(expected), `searchText should contain ${expected}`);
    }
    for (const hidden of ["各阶段采样明细", "冷启动"]) {
      assert.equal(res.searchText.includes(hidden), false, `searchText must exclude inactive tab text: ${hidden}`);
    }
  });

  test("M12: snapSliderValue matches NSH slider.rs endpoint snapping and compileUiBlock reuses it", () => {
    assert.equal(snapSliderValue(10, 0, 10, 3), 10);
    assert.equal(snapSliderValue(9.6, 0, 10, 3), 10);
    assert.equal(snapSliderValue(9.5, 0, 10, 3), 10);
    assert.equal(snapSliderValue(9.4, 0, 10, 3), 9);
    assert.equal(snapSliderValue(7, 0, 10, 3), 6);
    assert.equal(snapSliderValue(0, 0, 10, 3), 0);
    assert.equal(snapSliderValue(-5, 0, 10, 3), 0);
    assert.equal(snapSliderValue(99, 0, 10, 3), 10);
    assert.equal(snapSliderValue(0.3, 0, 1, 0.1), 0.3);
    assert.equal(snapSliderValue(Number.NaN, 2, 8, 1), 2);

    const res = compileUiBlock({
      initialState: { zoom: 999, bucket: 10, offset: 7 },
      root: {
        type: "stack",
        children: [
          { type: "toggle", stateKey: "compact", label: "Compact" },
          { type: "slider", stateKey: "zoom", label: "Zoom", min: 10, max: 100 },
          { type: "slider", stateKey: "bucket", label: "Bucket", min: 0, max: 10, step: 3 },
          { type: "slider", stateKey: "offset", label: "Offset", min: 0, max: 10, step: 3 },
          {
            type: "choice",
            stateKey: "env",
            options: [
              { id: "dev", label: "Dev" },
              { id: "prod", label: "Prod" },
            ],
          },
          {
            type: "tabs",
            stateKey: "panel",
            items: [{ id: "summary", label: "Summary", children: [{ type: "text", content: "OK" }] }],
          },
        ],
      },
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.deepEqual(res.doc.initialState, {
      compact: false,
      zoom: 100,
      bucket: 10,
      offset: 6,
      env: "dev",
      panel: "summary",
    });
    assert.ok(res.doc.fallbackText.includes("Compact"));
  });

  test("M1 + S2: enforces chart number magnitudes, subset domain safety, pie constraints, slider bounds, and plotability check", () => {
    assert.equal(isSafeChartNumber(0), true);
    assert.equal(isSafeChartNumber(UI_BLOCK_CHART_MIN_NONZERO_ABS), true);
    assert.equal(isSafeChartNumber(-UI_BLOCK_CHART_MAX_ABS), true);
    assert.equal(isSafeChartNumber(1e-13), false);
    assert.equal(isSafeChartNumber(1e13), false);
    assert.equal(isSafeChartNumber(1e308), false);
    assert.equal(isSafeChartNumber(1e-300), false);

    // Rejects extreme chart numbers (prevents NSH plot/axis.rs 10f64.powf(310) panic).
    for (const badVal of [1e308, -1e308, 1e13, 1e-13, 1e-300]) {
      const r = compileUiBlock({
        root: {
          type: "chart",
          kind: "line",
          xKey: "x",
          series: [{ key: "y" }],
          data: [
            { x: "A", y: badVal },
            { x: "B", y: 1 },
          ],
        },
      });
      assert.equal(r.ok, false, `must reject unsafe chart number ${badVal}`);
    }

    // Rejects poorly conditioned linear domain both on full data and inside a filterByState subset.
    const unsafeSubset = compileUiBlock({
      initialState: { group: "all" },
      root: {
        type: "chart",
        kind: "line",
        xKey: "x",
        series: [{ key: "y" }],
        data: [
          { x: "A", y: 0, g: "base" },
          { x: "B", y: 1e12 - 1e-3, g: "tight" },
          { x: "C", y: 1e12, g: "tight" },
        ],
        filterByState: { stateKey: "group", field: "g", allValue: "all" },
      },
    });
    assert.equal(unsafeSubset.ok, false);
    if (!unsafeSubset.ok) assert.equal(unsafeSubset.reason, "unsafe_chart_domain");

    // Pie constraints: exactly 1 series, non-negative slices, positive safe total.
    const multiPie = compileUiBlock({
      root: {
        type: "chart",
        kind: "pie",
        xKey: "k",
        series: [{ key: "a" }, { key: "b" }],
        data: [{ k: "x", a: 1, b: 2 }],
      },
    });
    assert.equal(multiPie.ok, false);
    if (!multiPie.ok) assert.equal(multiPie.reason, "invalid_pie_series");

    const negPie = compileUiBlock({
      root: { type: "chart", kind: "pie", xKey: "k", series: [{ key: "a" }], data: [{ k: "x", a: -1 }] },
    });
    assert.equal(negPie.ok, false);
    if (!negPie.ok) assert.equal(negPie.reason, "invalid_pie_value");

    const zeroPie = compileUiBlock({
      root: {
        type: "chart",
        kind: "pie",
        xKey: "k",
        series: [{ key: "a" }],
        data: [
          { k: "x", a: 0 },
          { k: "y", a: 0 },
        ],
      },
    });
    assert.equal(zeroPie.ok, false);
    if (!zeroPie.ok) assert.equal(zeroPie.reason, "invalid_pie_total");

    // Pure post-filter plotability helper catches empty, 1-point line/area, and non-positive filtered pie.
    assert.deepEqual(checkUiChartPlotable({ kind: "bar", series: [{ key: "y" }] }, []), {
      plotable: false,
      reason: "empty",
    });
    assert.deepEqual(checkUiChartPlotable({ kind: "line", series: [{ key: "y" }] }, [{ x: "A", y: 10 }]), {
      plotable: false,
      reason: "insufficient_points",
    });
    assert.deepEqual(checkUiChartPlotable({ kind: "area", series: [{ key: "y" }] }, [{ x: "A", y: 10 }]), {
      plotable: false,
      reason: "insufficient_points",
    });
    assert.deepEqual(checkUiChartPlotable({ kind: "bar", series: [{ key: "y" }] }, [{ x: "A", y: 10 }]), {
      plotable: true,
    });
    assert.deepEqual(checkUiChartPlotable({ kind: "pie", series: [{ key: "y" }] }, [{ x: "A", y: 0 }]), {
      plotable: false,
      reason: "non_positive_total",
    });
    assert.deepEqual(
      checkUiChartPlotable({ kind: "pie", series: [{ key: "y" }] }, [
        { x: "A", y: 30 },
        { x: "B", y: 70 },
      ]),
      { plotable: true, pieTotal: 100 },
    );

    // S2: slider magnitude and step-count limits.
    for (const badSlider of [
      { type: "slider", stateKey: "s", label: "S", min: -UI_BLOCK_SLIDER_MAX_ABS * 2, max: 10 },
      { type: "slider", stateKey: "s", label: "S", min: 0, max: UI_BLOCK_SLIDER_MAX_ABS * 2 },
      { type: "slider", stateKey: "s", label: "S", min: 0, max: UI_BLOCK_SLIDER_MAX_STEPS + 1, step: 1 },
      { type: "slider", stateKey: "s", label: "S", min: 0, max: 1e-13 },
    ]) {
      assert.equal(compileUiBlock({ root: badSlider }).ok, false, `must reject unsafe slider`);
    }
  });

  test("M2 + S1: enforces escaped JSON byte measurement, total table cells (incl. empty rows), total chart points, and worst-case template expansion", () => {
    // S1: object filled with ASCII control chars `\u0001` (6 bytes each in JSON) must exceed 64 KiB cap.
    const escapedBoom = compileUiBlock({
      fallbackText: "escaped too big",
      root: {
        type: "stack",
        children: Array.from({ length: 4 }, () => ({ type: "text", content: "\u0001".repeat(3000) })),
      },
    });
    assert.equal(escapedBoom.ok, false);
    if (!escapedBoom.ok) {
      assert.equal(escapedBoom.reason, "payload_too_large");
      assert.equal(escapedBoom.fallbackText, "escaped too big");
    }

    // M2: cumulative table cells capped at 400 (including empty rows `[]` counted by `columns.length`).
    const emptyRowsAmplification = compileUiBlock({
      root: {
        type: "stack",
        children: Array.from({ length: 4 }, () => ({
          type: "table",
          columns: Array.from({ length: 10 }, (_, i) => `c${i}`),
          rows: Array.from({ length: 11 }, () => []),
        })),
      },
    });
    // 4 tables * 11 rows * 10 cols = 440 > 400.
    assert.equal(emptyRowsAmplification.ok, false);
    if (!emptyRowsAmplification.ok) assert.equal(emptyRowsAmplification.reason, "max_total_table_cells_exceeded");

    const exactTableCells = compileUiBlock({
      root: {
        type: "table",
        columns: Array.from({ length: 10 }, (_, i) => `c${i}`),
        rows: Array.from({ length: UI_BLOCK_MAX_TOTAL_TABLE_CELLS / 10 }, () => []),
      },
    });
    assert.equal(exactTableCells.ok, true);

    // M2: cumulative chart points capped at 300 across multiple charts.
    const twoChartsOk = compileUiBlock({
      root: {
        type: "stack",
        children: [
          { type: "chart", kind: "bar", xKey: "x", series: [{ key: "y" }], data: makeChartPoints(150) },
          {
            type: "chart",
            kind: "bar",
            xKey: "x",
            series: [{ key: "y" }],
            data: makeChartPoints(UI_BLOCK_MAX_TOTAL_CHART_POINTS - 150),
          },
        ],
      },
    });
    assert.equal(twoChartsOk.ok, true);
    const twoChartsTooBig = compileUiBlock({
      root: {
        type: "stack",
        children: [
          { type: "chart", kind: "bar", xKey: "x", series: [{ key: "y" }], data: makeChartPoints(160) },
          { type: "chart", kind: "bar", xKey: "x", series: [{ key: "y" }], data: makeChartPoints(150) },
        ],
      },
    });
    assert.equal(twoChartsTooBig.ok, false);
    if (!twoChartsTooBig.ok) assert.equal(twoChartsTooBig.reason, "max_total_chart_points_exceeded");

    // M2: single-string template expansion (> 4096 chars) rejected both on initialState and on interactive choice ids.
    const initialExpansionBoom = compileUiBlock({
      initialState: { big: "A".repeat(1000) },
      root: { type: "text", content: "{{big}}".repeat(5) },
    });
    assert.equal(initialExpansionBoom.ok, false);
    if (!initialExpansionBoom.ok) assert.equal(initialExpansionBoom.reason, "template_expansion_too_large");

    const interactiveChoiceBoom = compileUiBlock({
      initialState: { pick: "a" },
      root: {
        type: "stack",
        children: [
          {
            type: "choice",
            stateKey: "pick",
            options: [
              { id: "a", label: "Short" },
              { id: "X".repeat(250), label: "Long" },
            ],
          },
          // Only 17 chars under initialState, but 4250 > 4096 once the user selects option 2!
          { type: "text", content: "{{pick}}".repeat(Math.ceil(UI_BLOCK_MAX_INTERPOLATED_STRING_LEN / 250)) },
        ],
      },
    });
    assert.equal(interactiveChoiceBoom.ok, false);
    if (!interactiveChoiceBoom.ok) assert.equal(interactiveChoiceBoom.reason, "template_expansion_too_large");

    // M2: whole-block cumulative template expansion (> 32768 chars) rejected even when each node is <= 4096.
    const totalExpansionBoom = compileUiBlock({
      initialState: { chunk: "Z".repeat(1000) },
      root: {
        type: "stack",
        children: Array.from({ length: Math.floor(UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS / 4000) + 1 }, () => ({
          type: "text",
          content: "{{chunk}}".repeat(4),
        })),
      },
    });
    assert.equal(totalExpansionBoom.ok, false);
    if (!totalExpansionBoom.ok) assert.equal(totalExpansionBoom.reason, "template_expansion_too_large");
  });

  test("M8: extractUiBlockSearchText & projectAssistantSearchText project only initial visible text with shared 4-block budget", () => {
    const docRes = compileUiBlock({
      title: "Footprint ({{mode}})",
      initialState: { mode: "compact", showHidden: false, region: "west", tab: "a" },
      root: {
        type: "stack",
        children: [
          { type: "text", content: "Visible body" },
          { type: "text", content: "Secret hidden text", visibleWhen: { stateKey: "showHidden", equals: true } },
          {
            type: "tabs",
            stateKey: "tab",
            items: [
              { id: "a", label: "Tab A", children: [{ type: "text", content: "Active tab content" }] },
              { id: "b", label: "Tab B", children: [{ type: "text", content: "Inactive tab secret" }] },
            ],
          },
          {
            type: "chart",
            kind: "bar",
            title: "Regional Usage",
            xKey: "city",
            series: [{ key: "v", label: "MB" }],
            data: [
              { city: "Seattle", v: 40, reg: "west" },
              { city: "Boston", v: 80, reg: "east" },
            ],
            filterByState: { stateKey: "region", field: "reg", allValue: "all" },
          },
        ],
      },
    });
    assert.equal(docRes.ok, true);
    if (!docRes.ok) return;

    assert.equal(docRes.searchText.includes("Footprint (compact)"), true);
    assert.equal(docRes.searchText.includes("Visible body"), true);
    assert.equal(docRes.searchText.includes("Active tab content"), true);
    assert.equal(docRes.searchText.includes("Tab B"), true); // tab bar header stays visible
    assert.equal(docRes.searchText.includes("Seattle"), true);
    assert.equal(docRes.searchText.includes("Secret hidden text"), false);
    assert.equal(docRes.searchText.includes("Inactive tab secret"), false);
    assert.equal(docRes.searchText.includes("Boston"), false);
    assert.deepEqual(
      filterUiChartData(
        {
          data: [
            { city: "Seattle", v: 40, reg: "west" },
            { city: "Boston", v: 80, reg: "east" },
          ],
          filterByState: { stateKey: "region", field: "reg", allValue: "all" },
        },
        { region: "west" },
      ),
      [{ city: "Seattle", v: 40, reg: "west" }],
    );

    // projectAssistantSearchText replaces suco-ui fences, drops raw JSON keys, appends structured blocks,
    // and enforces the shared 4-native-block budget (blocks #5+ degrade to fallbackText only).
    const markdown = ["Intro paragraph", makeUiFence(1), makeUiFence(2), makeUiFence(3)].join("\n");
    const structuredBlocks = [
      {
        type: "suco.ui",
        version: 1,
        fallbackText: "Fallback-4",
        payload: { initialState: { tag: "v4" }, root: { type: "text", content: "Rendered-4-{{tag}}" } },
      },
      {
        type: "suco.ui",
        version: 1,
        fallbackText: "Fallback-5-budget-cap",
        payload: { initialState: { tag: "v5" }, root: { type: "text", content: "Rendered-5-{{tag}}" } },
      },
      {
        type: "acme.map",
        version: 1,
        fallbackText: "Beijing Map Fallback",
        payload: { secretCoordKey: 123 },
      },
    ];
    assert.equal(UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE, 4);
    const projected = projectAssistantSearchText(markdown, structuredBlocks);
    assert.equal(projected.includes("Intro paragraph"), true);
    assert.equal(projected.includes("Rendered-1-v1"), true);
    assert.equal(projected.includes("Rendered-2-v2"), true);
    assert.equal(projected.includes("Rendered-3-v3"), true);
    assert.equal(projected.includes("Rendered-4-v4"), true);
    // 5th native UI block exceeds budget of 4 -> only fallbackText appears, not Rendered-5-v5.
    assert.equal(projected.includes("Fallback-5-budget-cap"), true);
    assert.equal(projected.includes("Rendered-5-v5"), false);
    // Unknown block type contributes fallbackText only, never raw payload keys.
    assert.equal(projected.includes("Beijing Map Fallback"), true);
    assert.equal(projected.includes("secretCoordKey"), false);
    // Raw JSON schema keys from fences never leak into projected search text.
    assert.equal(projected.includes("initialState"), false);
  });

  test("R2-M5: scanMarkdownFences normalizes standalone CR (\\r) line endings identically to NSH incremental.rs", () => {
    const sixCrFences = Array.from(
      { length: 6 },
      (_, i) => `\`\`\`suco-ui\r{"version":1,"root":{"type":"text","content":"Block-${i + 1}"}}\r\`\`\``,
    ).join("\r");
    const segments = scanMarkdownFences(sixCrFences);
    const fences = segments.filter((s) => s.kind === "fence");
    assert.equal(fences.length, 6);
    for (let i = 0; i < 6; i++) {
      assert.equal(fences[i]!.language, "suco-ui");
      assert.equal(fences[i]!.closed, true);
      assert.equal(fences[i]!.body.join("\n").includes(`Block-${i + 1}`), true);
    }

    // Shared 4-block budget applies accurately across standalone CR fences too.
    const projected = projectAssistantSearchText(sixCrFences);
    assert.equal(projected.includes("Block-1"), true);
    assert.equal(projected.includes("Block-4"), true);
    assert.equal(projected.includes("Block-5"), false);
    assert.equal(projected.includes("Block-6"), false);
  });

  test("R2-S1: projectAssistantSearchText delegates non-UI fences to formatNonUiCodeFence in one pass without compiling nested 4-backtick suco-ui examples", () => {
    const fourBacktickExample = [
      "How to embed a widget:",
      "````markdown",
      "```suco-ui",
      '{"initialState":{"mode":"demo"},"title":"Example ({{mode}})","root":{"type":"text","content":"InnerDocBody"}}',
      "```",
      "````",
      "```suco-ui",
      '{"initialState":{"mode":"live"},"title":"Real ({{mode}})","root":{"type":"text","content":"RealWidgetBody"}}',
      "```",
    ].join("\n");

    const seenNonUi: Array<{ language: string; code: string }> = [];
    const projected = projectAssistantSearchText(fourBacktickExample, undefined, {
      formatNonUiCodeFence(code, language) {
        seenNonUi.push({ language, code });
        return `[folded:${language}] ${code.split("\n")[0]}`;
      },
    });

    // Only the outer 4-backtick markdown fence hit formatNonUiCodeFence; inner suco-ui example was never compiled.
    assert.equal(seenNonUi.length, 1);
    assert.equal(seenNonUi[0]!.language, "markdown");
    assert.equal(seenNonUi[0]!.code.includes("```suco-ui"), true);
    assert.equal(projected.includes("[folded:markdown] ```suco-ui"), true);
    assert.equal(projected.includes("Example (demo)"), false);
    // The real top-level suco-ui block after it still compiled normally.
    assert.equal(projected.includes("Real (live)"), true);
    assert.equal(projected.includes("RealWidgetBody"), true);
  });

  test("R2-S2: checkUiChartPlotable reports singlePointSeries for sparse multi-series line/area charts", () => {
    const sparseMultiSeries = {
      kind: "line" as const,
      series: [{ key: "a" }, { key: "b" }, { key: "c" }],
    };
    const sparseRows: Readonly<Record<string, string | number>>[] = [
      { x: "R1", a: 10, b: 5 },
      { x: "R2", a: 20 },
      { x: "R3", a: 30 },
    ];
    assert.deepEqual(countUiChartSeriesPoints(sparseMultiSeries, sparseRows), { a: 3, b: 1, c: 0 });
    assert.deepEqual(checkUiChartPlotable(sparseMultiSeries, sparseRows), {
      plotable: true,
      singlePointSeries: ["b"],
    });

    // When both sparse series have 1 point on different rows (2 distinct x positions), both are reported for <Dot>.
    const disjointSingleRows: Readonly<Record<string, string | number>>[] = [
      { x: "R1", a: 10 },
      { x: "R2", b: 20 },
    ];
    assert.deepEqual(checkUiChartPlotable({ kind: "area", series: [{ key: "a" }, { key: "b" }] }, disjointSingleRows), {
      plotable: true,
      singlePointSeries: ["a", "b"],
    });

    // Dense multi-series line chart has no singlePointSeries property.
    const denseRows = [
      { x: "R1", a: 10, b: 5 },
      { x: "R2", a: 20, b: 15 },
    ];
    assert.deepEqual(checkUiChartPlotable({ kind: "line", series: [{ key: "a" }, { key: "b" }] }, denseRows), {
      plotable: true,
    });
  });

  test("accepts bare root node convenience form", () => {
    const res = compileUiBlock({ type: "metric", label: "Latency", value: "12 ms" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.doc.root.type, "metric");
    assert.equal(res.doc.root.tone, "neutral");
    assert.equal(res.doc.nodeCount, 1);
    assert.equal(res.doc.maxDepth, 1);
  });

  test("enforces raw byte, depth, node count, state key, table, and chart limits", () => {
    // 1. Raw byte limit (> 64 KiB) for both string and object inputs.
    const bigText = "a".repeat(UI_BLOCK_MAX_RAW_BYTES + 1);
    const overStr = compileUiBlock(JSON.stringify({ root: { type: "text", content: bigText } }));
    assert.equal(overStr.ok, false);
    if (!overStr.ok) assert.equal(overStr.reason, "payload_too_large");

    const overObj = compileUiBlock({
      fallbackText: "Too big object",
      root: {
        type: "table",
        columns: ["c"],
        rows: Array.from({ length: 40 }, () => ["x".repeat(2000)]),
      },
    });
    assert.equal(overObj.ok, false);
    if (!overObj.ok) {
      assert.equal(overObj.reason, "payload_too_large");
      assert.equal(overObj.fallbackText, "Too big object");
    }

    // 2. Depth boundary: depth == 6 passes, depth == 7 fails.
    const buildNested = (depth: number): Record<string, unknown> =>
      depth === 1 ? { type: "text", content: "leaf" } : { type: "stack", children: [buildNested(depth - 1)] };
    const maxDepthOk = compileUiBlock({ root: buildNested(UI_BLOCK_MAX_DEPTH) });
    assert.equal(maxDepthOk.ok, true);
    const maxDepthBad = compileUiBlock({ root: buildNested(UI_BLOCK_MAX_DEPTH + 1) });
    assert.equal(maxDepthBad.ok, false);
    if (!maxDepthBad.ok) assert.equal(maxDepthBad.reason, "max_depth_exceeded");

    // 3. Node count boundary: 64 passes, 65 fails.
    const exactNodes = compileUiBlock({
      root: {
        type: "stack",
        children: Array.from({ length: UI_BLOCK_MAX_NODES - 1 }, (_, i) => ({ type: "text", content: `n${i}` })),
      },
    });
    assert.equal(exactNodes.ok, true);
    const tooManyNodes = compileUiBlock({
      root: {
        type: "stack",
        children: Array.from({ length: UI_BLOCK_MAX_NODES }, (_, i) => ({ type: "text", content: `n${i}` })),
      },
    });
    assert.equal(tooManyNodes.ok, false);
    if (!tooManyNodes.ok) assert.equal(tooManyNodes.reason, "max_nodes_exceeded");

    // 4. State keys boundary: > 24 fails (including auto-seeded control keys).
    const state24: Record<string, boolean> = {};
    for (let i = 0; i < UI_BLOCK_MAX_STATE_KEYS; i++) state24[`k${i}`] = false;
    assert.equal(compileUiBlock({ initialState: state24, root: { type: "text", content: "ok" } }).ok, true);
    const state25 = { ...state24, extra: true };
    const overState = compileUiBlock({ initialState: state25, root: { type: "text", content: "no" } });
    assert.equal(overState.ok, false);
    if (!overState.ok) assert.equal(overState.reason, "max_state_keys_exceeded");
    const overSeededState = compileUiBlock({
      initialState: state24,
      root: { type: "toggle", stateKey: "newKey", label: "Toggle" },
    });
    assert.equal(overSeededState.ok, false);
    if (!overSeededState.ok) assert.equal(overSeededState.reason, "max_state_keys_exceeded");

    // 5. Table rows/cols boundaries.
    const tooManyCols = compileUiBlock({
      root: {
        type: "table",
        columns: Array.from({ length: UI_BLOCK_MAX_TABLE_COLS + 1 }, (_, i) => `c${i}`),
        rows: [],
      },
    });
    assert.equal(tooManyCols.ok, false);
    if (!tooManyCols.ok) assert.equal(tooManyCols.reason, "max_table_cols_exceeded");

    const tooManyRows = compileUiBlock({
      root: {
        type: "table",
        columns: ["a"],
        rows: Array.from({ length: UI_BLOCK_MAX_TABLE_ROWS + 1 }, (_, i) => [i]),
      },
    });
    assert.equal(tooManyRows.ok, false);
    if (!tooManyRows.ok) assert.equal(tooManyRows.reason, "max_table_rows_exceeded");

    // 6. Chart series/points boundaries.
    const tooManySeries = compileUiBlock({
      root: {
        type: "chart",
        kind: "bar",
        xKey: "x",
        series: Array.from({ length: UI_BLOCK_MAX_CHART_SERIES + 1 }, (_, i) => ({ key: `s${i}` })),
        data: [],
      },
    });
    assert.equal(tooManySeries.ok, false);
    if (!tooManySeries.ok) assert.equal(tooManySeries.reason, "max_chart_series_exceeded");

    const tooManyPoints = compileUiBlock({
      root: {
        type: "chart",
        kind: "line",
        xKey: "x",
        series: [{ key: "y" }],
        data: Array.from({ length: UI_BLOCK_MAX_CHART_POINTS + 1 }, (_, i) => ({ x: `p${i}`, y: i })),
      },
    });
    assert.equal(tooManyPoints.ok, false);
    if (!tooManyPoints.ok) assert.equal(tooManyPoints.reason, "max_chart_points_exceeded");
  });

  test("blocks prototype pollution keys, unsafe colors, non-finite numbers, and invalid slider ranges", () => {
    for (const badJson of [
      '{"initialState":{"__proto__":true},"root":{"type":"text","content":"x"}}',
      '{"initialState":{"constructor":"x"},"root":{"type":"text","content":"x"}}',
      '{"initialState":{"toString":"x"},"root":{"type":"text","content":"x"}}',
      '{"root":{"type":"toggle","stateKey":"__proto__","label":"Bad"}}',
      '{"root":{"type":"text","content":"x","visibleWhen":{"stateKey":"constructor","equals":"x"}}}',
      '{"root":{"type":"chart","kind":"bar","xKey":"__proto__","series":[{"key":"y"}],"data":[]}}',
      '{"root":{"type":"chart","kind":"bar","xKey":"x","series":[{"key":"y"}],"data":[{"x":"a","y":1,"__proto__":2}]}}',
      '{"__proto__":{"polluted":1},"root":{"type":"text","content":"x"}}',
    ]) {
      const res = compileUiBlock(badJson);
      assert.equal(res.ok, false, `must reject prototype key payload: ${badJson}`);
    }

    // Non-finite numbers (NaN, Infinity, -Infinity) must be rejected everywhere.
    const nonFiniteCases: unknown[] = [
      { initialState: { n: Number.NaN }, root: { type: "text", content: "x" } },
      { initialState: { n: Number.POSITIVE_INFINITY }, root: { type: "text", content: "x" } },
      { root: { type: "slider", stateKey: "s", label: "S", min: 0, max: Number.POSITIVE_INFINITY } },
      { root: { type: "slider", stateKey: "s", label: "S", min: 10, max: 10 } },
      { root: { type: "slider", stateKey: "s", label: "S", min: 10, max: 5 } },
      { root: { type: "slider", stateKey: "s", label: "S", min: 0, max: 10, step: 0 } },
      { root: { type: "slider", stateKey: "s", label: "S", min: 0, max: 10, step: -1 } },
      { root: { type: "slider", stateKey: "s", label: "S", min: 0, max: 10, step: 20 } },
      { root: { type: "table", columns: ["a"], rows: [[Number.NaN]] } },
      {
        root: {
          type: "chart",
          kind: "bar",
          xKey: "x",
          series: [{ key: "y" }],
          data: [{ x: "a", y: Number.NEGATIVE_INFINITY }],
        },
      },
      {
        root: {
          type: "chart",
          kind: "bar",
          xKey: "x",
          series: [{ key: "y", color: "javascript:alert(1)" }],
          data: [{ x: "a", y: 1 }],
        },
      },
    ];
    for (const c of nonFiniteCases) {
      assert.equal(compileUiBlock(c).ok, false, `must reject invalid numeric/color case`);
    }
  });

  test("degrades gracefully with fallbackText on unknown version, unknown block type, invalid JSON, circular object, or throwing getter", () => {
    const v2 = compileUiBlock({
      type: "suco.ui",
      version: 2,
      fallbackText: "请升级客户端以查看新版交互组件",
      payload: { futuristic: true },
    });
    assert.deepEqual(v2, {
      ok: false,
      reason: "unsupported_version",
      fallbackText: "请升级客户端以查看新版交互组件",
    });

    const otherBlock = compileUiBlock({
      type: "suco.map",
      version: 1,
      fallbackText: "北京 39.9N 116.4E",
      payload: { lat: 39.9, lng: 116.4 },
    });
    assert.deepEqual(otherBlock, {
      ok: false,
      reason: "unsupported_block_type",
      fallbackText: "北京 39.9N 116.4E",
    });

    const badJson = compileUiBlock("{broken json");
    assert.equal(badJson.ok, false);
    if (!badJson.ok) {
      assert.equal(badJson.reason, "invalid_json");
      assert.equal(badJson.fallbackText, "{broken json");
    }

    const circular: Record<string, unknown> = { fallbackText: "循环对象降级" };
    circular.self = circular;
    const circRes = compileUiBlock(circular);
    assert.deepEqual(circRes, {
      ok: false,
      reason: "circular_reference",
      fallbackText: "循环对象降级",
    });

    const hostile = {};
    Object.defineProperty(hostile, "root", {
      enumerable: true,
      get() {
        throw new Error("getter boom");
      },
    });
    const hostileRes = compileUiBlock(hostile);
    assert.equal(hostileRes.ok, false);
    if (!hostileRes.ok) assert.equal(hostileRes.reason, "internal_compile_error");
  });

  test("evaluateUiCondition and interpolateUiTemplate perform literal own-property lookup only", () => {
    const state = { count: 42, mode: "fast", enabled: true };
    assert.equal(evaluateUiCondition(undefined, state), true);
    assert.equal(evaluateUiCondition({ stateKey: "mode", equals: "fast" }, state), true);
    assert.equal(evaluateUiCondition({ stateKey: "mode", equals: "slow" }, state), false);
    assert.equal(
      evaluateUiCondition({ stateKey: "toString", equals: Object.prototype.toString as unknown as string }, state),
      false,
    );
    assert.equal(evaluateUiCondition({ stateKey: "__proto__", equals: "x" }, state), false);

    assert.equal(
      interpolateUiTemplate("Count={{count}}, mode={{ mode }}, on={{enabled}}", state),
      "Count=42, mode=fast, on=true",
    );
    // Unknown keys, expressions, and prototype chain names are never evaluated or leaked.
    assert.equal(
      interpolateUiTemplate(
        "keep={{missing}} expr={{1+1}} proto={{__proto__}} ctor={{constructor}} str={{toString}}",
        state,
      ),
      "keep={{missing}} expr={{1+1}} proto={{__proto__}} ctor={{constructor}} str={{toString}}",
    );
    // Even if a caller passes a crafted object with own prototype keys, forbidden keys are still ignored.
    const crafted = JSON.parse('{"__proto__":"pwn","constructor":"pwn","toString":"pwn","ok":"yes"}') as Record<
      string,
      unknown
    >;
    assert.equal(
      interpolateUiTemplate("{{__proto__}}|{{constructor}}|{{toString}}|{{ok}}", crafted),
      "{{__proto__}}|{{constructor}}|{{toString}}|yes",
    );
  });
});
