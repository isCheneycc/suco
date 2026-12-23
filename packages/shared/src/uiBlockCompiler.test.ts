import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  checkUiChartPlotable,
  compileUiBlock,
  compileUiTemplate,
  computeUiPercent,
  countUiChartSeriesPoints,
  estimateCompiledUiBlockBytes,
  estimateUiBlockBytes,
  evaluateUiButtonUpdates,
  evaluateUiCondition,
  evaluateUiDocumentRender,
  evaluateUiDocumentScope,
  evaluateUiSnapshotCondition,
  evaluateUiTemplate,
  extractUiBlockSearchText,
  filterUiChartData,
  fingerprintUiBlockEnvelope,
  fingerprintUiFenceBody,
  formatUiButtonSubmitMessage,
  formatUiButtonSubmitMessageStrict,
  formatUiDefaultPercent,
  interpolateUiTemplate,
  isSafeChartNumber,
  isUiColorToken,
  isValidPrecompiledUiEntry,
  isValidUiBackgroundValue,
  isValidUiColorValue,
  MAX_MARKDOWN_CONTAINER_DEPTH,
  normalizeUiBackgroundValue,
  normalizeUiColorValue,
  precompileAssistantUiBlocks,
  projectAssistantSearchText,
  resolveUiColorSpec,
  resolveUiNumericValue,
  scanMarkdownFences,
  snapSliderValue,
  type UiButtonNode,
  type UiChartNode,
  type UiFlowchartNode,
  type UiProgressNode,
  UI_BLOCK_CHART_MAX_ABS,
  UI_BLOCK_CHART_MIN_NONZERO_ABS,
  UI_BLOCK_MAX_CHART_POINTS,
  UI_BLOCK_MAX_CHART_SERIES,
  UI_BLOCK_MAX_COMPUTED_KEYS,
  UI_BLOCK_MAX_DEPTH,
  UI_BLOCK_MAX_FLOWCHARTS,
  UI_BLOCK_MAX_INTERPOLATED_STRING_LEN,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_BLOCK_MAX_NODES,
  UI_BLOCK_MAX_RAW_BYTES,
  UI_BLOCK_MAX_SEARCH_TEXT_CHARS,
  UI_BLOCK_MAX_STATE_KEYS,
  UI_BLOCK_MAX_TABLE_COLS,
  UI_BLOCK_MAX_TABLE_ROWS,
  UI_BLOCK_MAX_TEMPLATE_PARTS,
  UI_BLOCK_MAX_TOTAL_CHART_POINTS,
  UI_BLOCK_MAX_TOTAL_FLOWCHART_EDGES,
  UI_BLOCK_MAX_TOTAL_FLOWCHART_NODES,
  UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS,
  UI_BLOCK_MAX_TOTAL_TABLE_CELLS,
  UI_BLOCK_SLIDER_MAX_ABS,
  UI_BLOCK_SLIDER_MAX_STEPS,
  UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY,
} from "./uiBlockCompiler.ts";

const makeChartPoints = (n: number) => Array.from({ length: n }, (_, i) => ({ x: `p${i}`, y: i }));

const makeSmallFlow = (prefix: string, nCount = 2, eCount = 1) => ({
  type: "flowchart",
  nodes: Array.from({ length: nCount }, (_, i) => ({ id: `${prefix}${i}`, label: `N${i}` })),
  edges: Array.from({ length: eCount }, (_, i) => ({
    from: `${prefix}${i % nCount}`,
    to: `${prefix}${(i + 1) % nCount}`,
  })),
});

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

  test("evaluateUiCondition and interpolateUiTemplate support safe expressions while blocking prototype keys", () => {
    const state = { count: 42, mode: "fast", enabled: true, "my-key": "hyphen" };
    assert.equal(evaluateUiCondition(undefined, state), true);
    assert.equal(evaluateUiCondition({ stateKey: "mode", equals: "fast" }, state), true);
    assert.equal(evaluateUiCondition({ stateKey: "mode", equals: "slow" }, state), false);
    assert.equal(evaluateUiCondition({ expr: "count > 40 && enabled" }, state), true);
    assert.equal(evaluateUiCondition({ expr: "count < 10" }, state), false);
    assert.equal(evaluateUiCondition({ expr: "__proto__" }, state), false);
    assert.equal(
      evaluateUiCondition({ stateKey: "toString", equals: Object.prototype.toString as unknown as string }, state),
      false,
    );
    assert.equal(evaluateUiCondition({ stateKey: "__proto__", equals: "x" }, state), false);

    assert.equal(
      interpolateUiTemplate("Count={{count}}, mode={{ mode }}, on={{enabled}}, h={{my-key}}", state),
      "Count=42, mode=fast, on=true, h=hyphen",
    );
    // Safe AST expressions evaluate cleanly while unknown simple keys and prototype chain names are never leaked.
    assert.equal(
      interpolateUiTemplate(
        "keep={{missing}} expr={{1+1}} fmt={{fixed(count / 4, 1)}} proto={{__proto__}} ctor={{constructor}} str={{toString}}",
        state,
      ),
      "keep={{missing}} expr=2 fmt=10.5 proto={{__proto__}} ctor={{constructor}} str={{toString}}",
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

  test("Stage 1.1: compiles topological computed fields, precompiled template expressions, expr visibleWhen, and computed searchText", () => {
    // Out-of-order computed declarations must be topologically sorted before evaluation.
    const amdahlRes = compileUiBlock({
      title: "Amdahl 模拟器 ({{percent(savedPct, 1)}})",
      fallbackText: "Amdahl 降级文本",
      initialState: { duration: 1200, parallel: 0.4, cores: 3 },
      computed: {
        // Declared BEFORE its dependency `optimized` and `speedup` to verify topological sorting!
        savedPct: "(duration - optimized) / duration",
        optimized: "duration / speedup",
        speedup: "1 / ((1 - parallel) + parallel / cores)",
        accentColor: "hsl(210, 75, clamp(40 + savedPct * 30, 20, 80))",
      },
      root: {
        type: "stack",
        children: [
          {
            type: "metric",
            label: "优化后耗时",
            value: "{{fixed(optimized, 0)}} ms",
            delta: "-{{percent((duration - optimized) / duration, 1)}}",
            tone: "positive",
          },
          {
            type: "callout",
            tone: "info",
            text: "加速显著：{{fixed(speedup, 2)}}x ({{accentColor}})",
            visibleWhen: { expr: "speedup > 1.2" },
          },
          {
            type: "text",
            content: "不会出现在初始搜索中的高倍率提示",
            visibleWhen: { expr: "speedup > 5" },
          },
          {
            type: "slider",
            stateKey: "cores",
            label: "并发核数",
            min: 1,
            max: 16,
            step: 1,
          },
        ],
      },
    });

    assert.equal(amdahlRes.ok, true);
    if (!amdahlRes.ok) return;

    // Verify topological order: speedup -> optimized -> savedPct -> accentColor.
    assert.deepEqual(amdahlRes.doc.computedOrder, ["speedup", "optimized", "savedPct", "accentColor"]);
    assert.ok(amdahlRes.doc.compiledTemplates);
    assert.ok(Object.hasOwn(amdahlRes.doc.compiledTemplates, "{{fixed(optimized, 0)}} ms"));
    assert.ok(Object.hasOwn(amdahlRes.doc.compiledTemplates, "-{{percent((duration - optimized) / duration, 1)}}"));

    // Verify initial scope evaluation (parallel=0.4, cores=3 => speedup = 1 / (0.6 + 0.13333...) = 1.3636..., optimized = 880ms, savedPct = 26.666...%).
    const scope = evaluateUiDocumentScope(amdahlRes.doc, amdahlRes.doc.initialState);
    assert.ok(Math.abs((scope.optimized as number) - 880) < 1e-9);
    assert.ok(Math.abs((scope.savedPct as number) - 320 / 1200) < 1e-9);

    // Search text includes initial computed values ("880 ms", "26.7%") and respects visibleWhen.expr!
    assert.equal(amdahlRes.searchText.includes("880 ms"), true, `searchText=${amdahlRes.searchText}`);
    assert.equal(amdahlRes.searchText.includes("26.7%"), true, `searchText=${amdahlRes.searchText}`);
    assert.equal(amdahlRes.searchText.includes("加速显著：1.36x"), true, `searchText=${amdahlRes.searchText}`);
    assert.equal(amdahlRes.searchText.includes("不会出现在初始搜索中的高倍率提示"), false);

    // Precompiled template evaluation via compileUiTemplate + evaluateUiTemplate.
    const tplRes = compileUiTemplate("Result: {{fixed(optimized, 0)}} ms / {{ { a: 7 }.a }}");
    assert.equal(tplRes.ok, true);
    if (tplRes.ok) {
      assert.equal(
        evaluateUiTemplate(tplRes.template, scope, { state: amdahlRes.doc.initialState }),
        "Result: 880 ms / 7",
      );
    }

    // Updated interactive state re-evaluates computed scope deterministically.
    const updatedScope = evaluateUiDocumentScope(amdahlRes.doc, { ...amdahlRes.doc.initialState, cores: 1 });
    assert.equal(updatedScope.speedup, 1);
    assert.equal(updatedScope.optimized, 1200);
    assert.equal(updatedScope.savedPct, 0);
  });

  test("Stage 1.1: rejects cyclic computed dependencies, key collisions, invalid expressions, and isolates single computed runtime failures", () => {
    // Direct self-cycle
    const selfCycle = compileUiBlock({
      fallbackText: "self cycle fallback",
      computed: { a: "a + 1" },
      root: { type: "text", content: "{{a}}" },
    });
    assert.deepEqual(selfCycle, {
      ok: false,
      reason: "cyclic_computed_dependency",
      fallbackText: "self cycle fallback",
    });

    // Indirect 3-node cycle
    const indirectCycle = compileUiBlock({
      fallbackText: "indirect cycle fallback",
      computed: { a: "b + 1", b: "c + 1", c: "a + 1" },
      root: { type: "text", content: "{{a}}" },
    });
    assert.deepEqual(indirectCycle, {
      ok: false,
      reason: "cyclic_computed_dependency",
      fallbackText: "indirect cycle fallback",
    });

    // Computed key colliding with initialState or control-seeded state key
    const stateCollision = compileUiBlock({
      initialState: { x: 1 },
      computed: { x: "2" },
      root: { type: "text", content: "{{x}}" },
    });
    assert.equal(stateCollision.ok, false);
    if (!stateCollision.ok) assert.equal(stateCollision.reason, "computed_key_conflicts_with_state");

    const controlCollision = compileUiBlock({
      computed: { flag: "1 + 1" },
      root: { type: "toggle", stateKey: "flag", label: "Toggle" },
    });
    assert.equal(controlCollision.ok, false);
    if (!controlCollision.ok) assert.equal(controlCollision.reason, "computed_key_conflicts_with_state");

    // Reserved computed key (`state`, `__proto__`, `eval`)
    for (const badKey of ["state", "__proto__", "eval"]) {
      const r = compileUiBlock(
        `{"fallbackText":"fb","computed":{"${badKey}":"1"},"root":{"type":"text","content":"ok"}}`,
      );
      assert.equal(r.ok, false, `must reject reserved computed key ${badKey}`);
    }

    // > 24 computed keys
    const tooManyComputed: Record<string, string> = {};
    for (let i = 0; i <= UI_BLOCK_MAX_COMPUTED_KEYS; i++) tooManyComputed[`c${i}`] = `${i}`;
    const overComp = compileUiBlock({ computed: tooManyComputed, root: { type: "text", content: "ok" } });
    assert.equal(overComp.ok, false);
    if (!overComp.ok) assert.equal(overComp.reason, "max_computed_keys_exceeded");

    // Invalid computed / condition / template expressions
    const badCompExpr = compileUiBlock({
      fallbackText: "bad expr fb",
      computed: { a: "eval('1')" },
      root: { type: "text", content: "ok" },
    });
    assert.deepEqual(badCompExpr, {
      ok: false,
      reason: "invalid_computed_expression",
      fallbackText: "bad expr fb",
    });

    const badCondExpr = compileUiBlock({
      root: { type: "text", content: "ok", visibleWhen: { expr: "window.alert(1)" } as never },
    });
    assert.equal(badCondExpr.ok, false);
    if (!badCondExpr.ok) assert.equal(badCondExpr.reason, "invalid_condition_expression");

    const mixedCond = compileUiBlock({
      root: { type: "text", content: "ok", visibleWhen: { stateKey: "a", equals: 1, expr: "a === 1" } as never },
    });
    assert.equal(mixedCond.ok, false);
    if (!mixedCond.ok) assert.equal(mixedCond.reason, "invalid_condition");

    const badTemplateExpr = compileUiBlock({
      fallbackText: "bad tpl fb",
      root: { type: "text", content: "{{eval('1')}}" },
    });
    assert.deepEqual(badTemplateExpr, {
      ok: false,
      reason: "invalid_template_expression",
      fallbackText: "bad tpl fb",
    });

    // Runtime failure isolation: one computed key exceeding limits returns null while sibling computed keys succeed!
    const isolated = compileUiBlock({
      initialState: { a: 10, b: 0, s: "x".repeat(1000) },
      computed: {
        divZero: "a / b",
        overflowStr: "s + s + s + s + s",
        healthy: "a * 3",
      },
      root: { type: "text", content: "H={{healthy}} D={{divZero ?? 'N/A'}} O={{overflowStr ?? 'clip'}}" },
    });
    assert.equal(isolated.ok, true);
    if (isolated.ok) {
      const scope = evaluateUiDocumentScope(isolated.doc, isolated.doc.initialState);
      assert.equal(scope.divZero, null);
      assert.equal(scope.overflowStr, null);
      assert.equal(scope.healthy, 30);
      // Stage 5b-1 (S3): divZero is a legitimate null (falls back via ??), whereas overflowStr failed evaluation
      // (entered failedComputed) and therefore propagates failure cleanly to empty template output instead of `clip`.
      const snap = evaluateUiDocumentRender(isolated.doc, isolated.doc.initialState);
      assert.equal(snap.failedComputed.has("divZero"), false);
      assert.equal(snap.failedComputed.has("overflowStr"), true);
      assert.equal(isolated.searchText, "H=30 D=N/A O=");
    }
  });

  test("Stage 1.1: precompileAssistantUiBlocks honors fence-then-block 4-block budget and isValidPrecompiledUiEntry guards wire payloads", () => {
    const markdown = ["Intro", makeUiFence(1), makeUiFence(2)].join("\n");
    const blocks = [
      // Unknown type at index 0: skipped without consuming native budget
      { type: "acme.map", version: 1, payload: { x: 1 }, fallbackText: "map" },
      // Future version at index 1: skipped without consuming native budget
      { type: "suco.ui", version: 2, payload: { future: true }, fallbackText: "v2" },
      // Valid suco.ui v1 at index 2 (budget #3)
      {
        type: "suco.ui",
        version: 1,
        fallbackText: "Block 2",
        payload: {
          initialState: { v: 10 },
          computed: { doubled: "v * 2" },
          root: { type: "text", content: "Val={{doubled}}" },
        },
      },
      // Invalid suco.ui v1 at index 3 (budget #4 -> still precompiled as ok: false!)
      {
        type: "suco.ui",
        version: 1,
        fallbackText: "Broken block 3",
        payload: { computed: { a: "a + 1" }, root: { type: "text", content: "{{a}}" } },
      },
      // Valid suco.ui v1 at index 4 (budget exhausted -> omitted!)
      {
        type: "suco.ui",
        version: 1,
        fallbackText: "Block 4 over cap",
        payload: { root: { type: "text", content: "Should not precompile" } },
      },
    ];

    const precompiled = precompileAssistantUiBlocks(markdown, blocks);
    assert.equal(precompiled.length, 4);
    assert.equal(precompiled[0]!.source, "fence");
    assert.equal(precompiled[0]!.index, 0);
    assert.equal(precompiled[0]!.result.ok, true);
    assert.equal(precompiled[1]!.source, "fence");
    assert.equal(precompiled[1]!.index, 1);
    assert.equal(precompiled[1]!.result.ok, true);
    assert.equal(precompiled[2]!.source, "block");
    assert.equal(precompiled[2]!.index, 2);
    assert.equal(precompiled[2]!.result.ok, true);
    assert.equal(precompiled[3]!.source, "block");
    assert.equal(precompiled[3]!.index, 3);
    assert.equal(precompiled[3]!.result.ok, false);

    // Every legitimate precompiled entry passes zero-Zod wire guard (even after JSON round-trip).
    const roundTripped = JSON.parse(JSON.stringify(precompiled)) as unknown[];
    for (const entry of roundTripped) {
      assert.equal(isValidPrecompiledUiEntry(entry), true);
    }

    // Tampered wire entries must be rejected by isValidPrecompiledUiEntry.
    const validOkEntry = JSON.parse(JSON.stringify(precompiled[2])) as Record<string, unknown>;
    const validDoc = (validOkEntry.result as Record<string, unknown>).doc as Record<string, unknown>;

    // 1. Tampered source / index bounds
    assert.equal(isValidPrecompiledUiEntry({ ...validOkEntry, source: "other" }), false);
    assert.equal(isValidPrecompiledUiEntry({ ...validOkEntry, source: "fence", index: 4 }), false);
    assert.equal(isValidPrecompiledUiEntry({ ...validOkEntry, source: "block", index: 8 }), false);
    assert.equal(isValidPrecompiledUiEntry({ ...validOkEntry, index: -1 }), false);

    // 2. Tampered computed AST injecting unauthorized function `eval`
    const tamperedAst = structuredClone(validOkEntry) as {
      result: { doc: { computed: Record<string, { ast: unknown }> } };
    };
    tamperedAst.result.doc.computed.doubled!.ast = {
      type: "call",
      callee: "eval",
      args: [{ type: "lit", value: "1" }],
    };
    assert.equal(isValidPrecompiledUiEntry(tamperedAst), false);

    // 3. Tampered cyclic computedOrder hiding actual AST dependency despite empty `deps`
    const tamperedCycle = structuredClone(validOkEntry) as {
      result: { doc: { computed: Record<string, unknown>; computedOrder: string[] } };
    };
    tamperedCycle.result.doc.computed = {
      a: { source: "b", ast: { type: "id", name: "b" }, deps: [] },
      b: { source: "a", ast: { type: "id", name: "a" }, deps: [] },
    };
    tamperedCycle.result.doc.computedOrder = ["a", "b"];
    assert.equal(isValidPrecompiledUiEntry(tamperedCycle), false);

    // 4. Tampered nodeCount mismatch
    const tamperedCount = structuredClone(validOkEntry) as { result: { doc: { nodeCount: number } } };
    tamperedCount.result.doc.nodeCount = (validDoc.nodeCount as number) + 1;
    assert.equal(isValidPrecompiledUiEntry(tamperedCount), false);

    // 5. Tampered chart negative pie value
    const tamperedPie = {
      source: "fence",
      index: 0,
      rawHash: "f:1:0000000000000000",
      result: {
        ok: true,
        searchText: "Pie",
        estimatedBytes: 200,
        doc: {
          version: 1,
          fallbackText: "Pie",
          initialState: {},
          nodeCount: 1,
          maxDepth: 1,
          root: {
            type: "chart",
            kind: "pie",
            xKey: "k",
            series: [{ key: "v" }],
            data: [{ k: "A", v: -10 }],
          },
        },
      },
    };
    assert.equal(isValidPrecompiledUiEntry(tamperedPie), false);

    // 6. Missing or invalid rawHash rejected (M6)
    assert.equal(isValidPrecompiledUiEntry({ ...validOkEntry, rawHash: "" }), false);
    assert.equal(isValidPrecompiledUiEntry({ ...validOkEntry, rawHash: undefined }), false);
    assert.equal(isValidPrecompiledUiEntry({ ...validOkEntry, rawHash: "a".repeat(65) }), false);
  });

  test("Stage 1.1b (M1 + M2/M3 + M5 + M6 + S3/S4/S5/S6): primitives-only chart filter, shared render budget, O(N) fence scan, rawHash, round-trip guard, and control/state-dep checks", () => {
    // M1: filterUiChartData rejects null/undefined/NaN/array/object without stringifying collections.
    const filterable = {
      data: [
        { x: "A", y: 1, tag: "null" },
        { x: "B", y: 2, tag: "a,b" },
        { x: "C", y: 3, tag: "[object Object]" },
        { x: "D", y: 4, tag: "us" },
      ],
      filterByState: { stateKey: "pick", field: "tag", allValue: "all" },
    };
    assert.deepEqual(filterUiChartData(filterable, { pick: "us" }), [{ x: "D", y: 4, tag: "us" }]);
    assert.deepEqual(filterUiChartData(filterable, { pick: null }), []);
    assert.deepEqual(filterUiChartData(filterable, { pick: undefined }), []);
    assert.deepEqual(filterUiChartData(filterable, { pick: Number.NaN }), []);
    assert.deepEqual(filterUiChartData(filterable, { pick: ["a", "b"] }), []);
    assert.deepEqual(filterUiChartData(filterable, { pick: { toString: () => "us" } }), []);
    assert.deepEqual(filterUiChartData(filterable, {}), []);

    // M2 + M3: evaluateUiDocumentRender evaluates each unique template ONCE and caps rendered output at 32,768 chars.
    const repeatedTableRes = compileUiBlock({
      initialState: { unit: "ms", val: 42 },
      computed: { doubled: "val * 2" },
      root: {
        type: "table",
        columns: ["Metric"],
        rows: Array.from({ length: 100 }, () => ["{{doubled}} {{unit}}"]),
      },
    });
    assert.equal(repeatedTableRes.ok, true);
    if (repeatedTableRes.ok) {
      const render1 = evaluateUiDocumentRender(repeatedTableRes.doc, repeatedTableRes.doc.initialState);
      assert.equal(render1.budgetExceeded, false);
      assert.equal(render1.templates.size, 1);
      assert.equal(render1.templates.get("{{doubled}} {{unit}}"), "84 ms");
      // S3: estimateCompiledUiBlockBytes matches estimateUiBlockBytes.
      assert.equal(estimateCompiledUiBlockBytes(repeatedTableRes.doc), estimateUiBlockBytes(repeatedTableRes.doc));

      // Interactive state change blowing past 32,768 chars across 100 cells triggers deterministic truncation & budgetExceeded.
      const bigUnit = "X".repeat(500); // (2 + 1 + 500) * 100 = 50,300 > 32,768
      const render2 = evaluateUiDocumentRender(repeatedTableRes.doc, { unit: bigUnit, val: 42 });
      assert.equal(render2.budgetExceeded, true);
      const renderedCell = render2.templates.get("{{doubled}} {{unit}}") ?? "";
      assert.ok(renderedCell.length * 100 <= UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS);
    }

    // M2/M3: isValidPrecompiledUiEntry rejects docs missing a `{{` template from `compiledTemplates` or exceeding expansion cap.
    const validForTamper = precompileAssistantUiBlocks(
      '```suco-ui\n{"initialState":{"k":"ok"},"root":{"type":"text","content":"Val={{k}}"}}\n```',
    )[0]!;
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(validForTamper))), true);
    const missingTpl = structuredClone(validForTamper) as {
      result: { doc: { compiledTemplates?: Record<string, unknown> } };
    };
    delete missingTpl.result.doc.compiledTemplates;
    assert.equal(isValidPrecompiledUiEntry(missingTpl), false);

    // M5: O(N) fence scanner handles 8,000 repeated list markers in linear time (< 100 ms) and caps nesting at 32.
    assert.equal(MAX_MARKDOWN_CONTAINER_DEPTH, 32);
    const pathological = `${"- ".repeat(8000)}text\n${"> ".repeat(8000)}quote`;
    const t0 = performance.now();
    const scanned = scanMarkdownFences(pathological);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 200, `expected linear-time scan (<200ms), took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(scanned.length, 2);
    assert.equal(scanned[0]!.kind, "text");
    assert.equal(scanned[1]!.kind, "text");

    // M6: Deterministic pure-TS fingerprints (key-order invariant for envelopes) & ASCII [ \t] language split.
    assert.equal(fingerprintUiFenceBody('{"a":1}'), fingerprintUiFenceBody('{"a":1}'));
    assert.notEqual(fingerprintUiFenceBody('{"a":1}'), fingerprintUiFenceBody('{"a":2}'));
    assert.equal(
      fingerprintUiBlockEnvelope({ type: "suco.ui", version: 1, payload: { b: 2, a: 1 }, fallbackText: "x" }),
      fingerprintUiBlockEnvelope({ fallbackText: "x", payload: { a: 1, b: 2 }, version: 1, type: "suco.ui" }),
    );
    // Non-ASCII NBSP (\u00A0) does NOT split info-string language (matches markdown-rs ASCII [ \t] rule).
    const nbspFence = scanMarkdownFences("```suco-ui\u00A0meta\n{}\n```");
    assert.equal(nbspFence[0]!.kind, "fence");
    if (nbspFence[0]!.kind === "fence") assert.equal(nbspFence[0]!.language, "suco-ui\u00A0meta");
    const asciiTabFence = scanMarkdownFences("```suco-ui\tmeta\n{}\n```");
    assert.equal(asciiTabFence[0]!.kind, "fence");
    if (asciiTabFence[0]!.kind === "fence") assert.equal(asciiTabFence[0]!.language, "suco-ui");

    // S4: Unified template caps & compile -> JSON round-trip -> guard parity.
    const tooManyPartsTpl = "{{a}}".repeat(UI_BLOCK_MAX_TEMPLATE_PARTS + 1);
    assert.equal(compileUiTemplate(tooManyPartsTpl).ok, false);
    const paddedKeyTpl = `{{${" ".repeat(260)}a}}`;
    assert.equal(compileUiTemplate(paddedKeyTpl).ok, false);
    const emojiDocRes = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({
        initialState: { label: "😀a🚀" },
        computed: { firstEmoji: "label[0]", tail: "slice(label, 1)" },
        root: { type: "text", content: "Raw={{ }} E={{firstEmoji}} T={{tail}}" },
      })}\n\`\`\``,
    );
    assert.equal(emojiDocRes.length, 1);
    assert.equal(emojiDocRes[0]!.result.ok, true);
    if (emojiDocRes[0]!.result.ok) {
      assert.equal(emojiDocRes[0]!.result.searchText, "Raw={{ }} E=😀 T=a🚀");
    }
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(emojiDocRes[0]))), true);

    // S5: `state.<key>` is NOT treated as a computed-to-computed dependency cycle.
    const stateRefDoc = compileUiBlock({
      initialState: { raw: 10 },
      computed: {
        // `state.beta` reads raw state (null), NOT computed `beta`, so alpha <-> beta is NOT a cycle!
        alpha: "(state.beta ?? 5) + raw",
        beta: "alpha * 2",
      },
      root: { type: "text", content: "{{alpha}} / {{beta}}" },
    });
    assert.equal(stateRefDoc.ok, true);
    if (stateRefDoc.ok) {
      assert.deepEqual(stateRefDoc.doc.computedOrder, ["alpha", "beta"]);
      assert.equal(stateRefDoc.searchText, "15 / 30");
    }

    // S6: Inbound guard checks control stateKey existence, type match, and computed non-collision.
    const withToggle = precompileAssistantUiBlocks(
      '```suco-ui\n{"initialState":{"on":true},"root":{"type":"toggle","stateKey":"on","label":"Switch"}}\n```',
    )[0]!;
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(withToggle))), true);
    const wrongToggleType = structuredClone(withToggle) as {
      result: { doc: { initialState: Record<string, unknown> } };
    };
    wrongToggleType.result.doc.initialState.on = "not-a-bool";
    assert.equal(isValidPrecompiledUiEntry(wrongToggleType), false);
    const missingToggleKey = structuredClone(withToggle) as {
      result: { doc: { initialState: Record<string, unknown> } };
    };
    delete missingToggleKey.result.doc.initialState.on;
    assert.equal(isValidPrecompiledUiEntry(missingToggleKey), false);
  });

  test("MF-2: evaluates visibleWhen.expr once per unique expr under shared 4,000-step budget and reuses snapshot.conditions in searchText", () => {
    // 24 distinct condition nodes each summing a 60-element array (~250 steps each => ~6,000 > 4,000 shared budget).
    const nums60 = `[${Array.from({ length: 60 }, (_, i) => i + 1).join(",")}]`;
    const heavyCondNodes = Array.from({ length: 24 }, (_, idx) => ({
      type: "text",
      content: `CondNode-${idx}`,
      visibleWhen: { expr: `sum(arr, x => x + ${idx}) > 0` },
    }));
    const heavyDocRes = compileUiBlock({
      computed: { arr: nums60 },
      root: { type: "stack", children: heavyCondNodes },
    });
    assert.equal(heavyDocRes.ok, true);
    if (!heavyDocRes.ok) return;

    const snap = evaluateUiDocumentRender(heavyDocRes.doc, heavyDocRes.doc.initialState);
    assert.equal(snap.budgetExceeded, true);
    assert.equal(snap.conditions.size, 24);

    // Earlier conditions evaluated before budget ran out are true; later exhausted conditions degrade to null (M1).
    assert.equal(snap.conditions.get("sum(arr, x => x + 0) > 0"), true);
    assert.equal(snap.conditions.get("sum(arr, x => x + 23) > 0"), null);

    // extractUiBlockSearchText reuses snapshot.conditions (does NOT allocate a fresh budget per node).
    assert.equal(heavyDocRes.searchText.includes("CondNode-0"), true);
    assert.equal(heavyDocRes.searchText.includes("CondNode-23"), false);

    // Deduplication: 24 nodes sharing ONE identical heavy expr evaluate it ONLY once (stays well under 4,000 steps!).
    const sharedCondExpr = "sum(arr, x => x + 1) > 0";
    const dedupDocRes = compileUiBlock({
      computed: { arr: nums60 },
      root: {
        type: "stack",
        children: Array.from({ length: 24 }, (_, idx) => ({
          type: "text",
          content: `Shared-${idx}`,
          visibleWhen: { expr: sharedCondExpr },
        })),
      },
    });
    assert.equal(dedupDocRes.ok, true);
    if (!dedupDocRes.ok) return;
    const dedupSnap = evaluateUiDocumentRender(dedupDocRes.doc, dedupDocRes.doc.initialState);
    assert.equal(dedupSnap.budgetExceeded, false);
    assert.equal(dedupSnap.conditions.size, 1);
    assert.equal(dedupSnap.conditions.get(sharedCondExpr), true);
    assert.equal(dedupDocRes.searchText.includes("Shared-23"), true);
  });

  test("MF-3: fingerprintUiBlockEnvelope encodes explicit type/length boundaries with zero collision across adjacent values, quotes, empties, and nested arrays", () => {
    const distinctInputs: unknown[] = [
      // Adjacent numbers
      [[1, 23]],
      [[12, 3]],
      [1, 23],
      [12, 3],
      [1, 2, 3],
      [123],
      // Strings with quotes and delimiter-like payloads
      ["a", "b"],
      ['a""b'],
      ["a;s1:b"],
      ["a", 'b"'],
      { "a:1": "2" },
      { a: "1:2" },
      // Empty / null / falsy / NaN
      [null],
      ["null"],
      [undefined],
      [false],
      [true],
      [0],
      [""],
      [Number.NaN],
      [],
      {},
      // Nested arrays
      [[]],
      [[], []],
      [[[]]],
      [[1], [2]],
      [[1, 2]],
    ];

    const hashes = new Map<string, unknown>();
    for (const input of distinctInputs) {
      const fp = fingerprintUiBlockEnvelope(input);
      assert.equal(
        hashes.has(fp),
        false,
        `fingerprint collision between ${JSON.stringify(hashes.get(fp))} and ${JSON.stringify(input)}: ${fp}`,
      );
      hashes.set(fp, input);
    }

    // Key-order invariance and undefined-property wire equivalence remain intact.
    assert.equal(
      fingerprintUiBlockEnvelope({ a: 1, b: [2, 3], c: undefined }),
      fingerprintUiBlockEnvelope({ b: [2, 3], a: 1 }),
    );
  });

  test("SF-3: compile -> JSON round-trip -> isValidPrecompiledUiEntry accepts 8x4096 text nodes and non-safe static state index keys", () => {
    // 1. 8 text nodes of 4,096 chars each produce searchText of 8*4096 + 7 = 32,775 chars (> 32,768, <= UI_BLOCK_MAX_SEARCH_TEXT_CHARS).
    const eightMaxTextsEnvelope = {
      type: "suco.ui",
      version: 1,
      fallbackText: "8 max texts",
      payload: {
        root: {
          type: "stack",
          children: Array.from({ length: 8 }, (_, i) => ({
            type: "text",
            content: `${i}${"x".repeat(4095)}`,
          })),
        },
      },
    };
    const eightPre = precompileAssistantUiBlocks("", [eightMaxTextsEnvelope]);
    assert.equal(eightPre.length, 1);
    assert.equal(eightPre[0]!.result.ok, true);
    if (eightPre[0]!.result.ok) {
      assert.equal(eightPre[0]!.result.searchText.length, 8 * 4096 + 7);
      assert.ok(eightPre[0]!.result.searchText.length > UI_BLOCK_MAX_TOTAL_INTERPOLATED_CHARS);
      assert.ok(eightPre[0]!.result.searchText.length <= UI_BLOCK_MAX_SEARCH_TEXT_CHARS);
    }
    const eightRoundTripped = JSON.parse(JSON.stringify(eightPre[0])) as unknown;
    assert.equal(isValidPrecompiledUiEntry(eightRoundTripped), true);

    // Inbound guard still rejects spoofed searchText exceeding UI_BLOCK_MAX_SEARCH_TEXT_CHARS.
    const oversizedSearch = structuredClone(eightRoundTripped) as { result: { searchText: string } };
    oversizedSearch.result.searchText = "a".repeat(UI_BLOCK_MAX_SEARCH_TEXT_CHARS + 1);
    assert.equal(isValidPrecompiledUiEntry(oversizedSearch), false);

    // 2. `state["not a key"] ?? 1` and `_missing ?? 2` compile cleanly and survive JSON round-trip + inbound guard.
    const nonSafeKeyEnvelope = {
      type: "suco.ui",
      version: 1,
      fallbackText: "non-safe state key fallback",
      payload: {
        initialState: { "valid-key": 9 },
        computed: {
          a: 'state["not a key"] ?? 1',
          b: "_missing ?? 2",
          c: 'state["valid-key"] ?? 3',
        },
        root: { type: "text", content: "{{a}}-{{b}}-{{c}}" },
      },
    };
    const nonSafePre = precompileAssistantUiBlocks("", [nonSafeKeyEnvelope]);
    assert.equal(nonSafePre.length, 1);
    assert.equal(nonSafePre[0]!.result.ok, true);
    if (nonSafePre[0]!.result.ok) {
      assert.equal(nonSafePre[0]!.result.searchText, "1-2-9");
      assert.deepEqual(nonSafePre[0]!.result.doc.computed?.a?.deps, []);
      assert.deepEqual(nonSafePre[0]!.result.doc.computed?.b?.deps, []);
      assert.deepEqual(nonSafePre[0]!.result.doc.computed?.c?.deps, ["valid-key"]);
    }
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(nonSafePre[0]))), true);

    // 3. Expression referencing > 64 distinct safe deps (<= UI_EXPR_MAX_AST_NODES) also survives round-trip + guard.
    const seventyDepsExpr = `[${Array.from({ length: 70 }, (_, i) => `k${i}`).join(",")}].length`;
    const manyDepsPre = precompileAssistantUiBlocks("", [
      {
        type: "suco.ui",
        version: 1,
        fallbackText: "many deps",
        payload: {
          computed: { total: seventyDepsExpr },
          root: { type: "text", content: "{{total}}" },
        },
      },
    ]);
    assert.equal(manyDepsPre.length, 1);
    assert.equal(manyDepsPre[0]!.result.ok, true);
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(manyDepsPre[0]))), true);
  });

  test("SF-5: scanMarkdownFences accepts fences at exact MAX_MARKDOWN_CONTAINER_DEPTH (32) and downgrades depth 33 to plain text", () => {
    const body = '{"root":{"type":"text","content":"ok"}}';

    // Blockquotes: depth 32 recognized as closed fence.
    const q32 = "> ".repeat(MAX_MARKDOWN_CONTAINER_DEPTH);
    const quote32Md = `${q32}\`\`\`suco-ui\n${q32}${body}\n${q32}\`\`\``;
    const quote32Segs = scanMarkdownFences(quote32Md);
    assert.equal(quote32Segs.length, 1);
    assert.equal(quote32Segs[0]!.kind, "fence");
    if (quote32Segs[0]!.kind === "fence") {
      assert.equal(quote32Segs[0]!.language, "suco-ui");
      assert.equal(quote32Segs[0]!.closed, true);
      assert.deepEqual(quote32Segs[0]!.body, [body]);
    }

    // Blockquotes: depth 33 downgraded to plain text.
    const q33 = "> ".repeat(MAX_MARKDOWN_CONTAINER_DEPTH + 1);
    const quote33Md = `${q33}\`\`\`suco-ui\n${q33}${body}\n${q33}\`\`\``;
    const quote33Segs = scanMarkdownFences(quote33Md);
    assert.equal(quote33Segs.length, 3);
    assert.equal(
      quote33Segs.every((s) => s.kind === "text"),
      true,
    );

    // Nested list markers: depth 32 recognized as closed fence, depth 33 downgraded to plain text.
    const list32Open = "- ".repeat(MAX_MARKDOWN_CONTAINER_DEPTH);
    const list32Pad = "  ".repeat(MAX_MARKDOWN_CONTAINER_DEPTH);
    const list32Md = `${list32Open}\`\`\`suco-ui\n${list32Pad}${body}\n${list32Pad}\`\`\``;
    const list32Segs = scanMarkdownFences(list32Md);
    assert.equal(list32Segs.length, 1);
    assert.equal(list32Segs[0]!.kind, "fence");
    if (list32Segs[0]!.kind === "fence") {
      assert.equal(list32Segs[0]!.language, "suco-ui");
      assert.equal(list32Segs[0]!.closed, true);
      assert.deepEqual(list32Segs[0]!.body, [body]);
    }

    const list33Open = "- ".repeat(MAX_MARKDOWN_CONTAINER_DEPTH + 1);
    const list33Pad = "  ".repeat(MAX_MARKDOWN_CONTAINER_DEPTH + 1);
    const list33Md = `${list33Open}\`\`\`suco-ui\n${list33Pad}${body}\n${list33Pad}\`\`\``;
    const list33Segs = scanMarkdownFences(list33Md);
    assert.equal(
      list33Segs.every((s) => s.kind === "text"),
      true,
    );
  });

  test("Stage 2.1: isValidUiColorValue and isValidUiBackgroundValue accept safe tokens/hex/rgb/hsl/gradients and reject CSS injections", () => {
    const validColors = [
      "primary",
      "chart-1",
      "muted-foreground",
      "success",
      "destructive",
      "transparent",
      "#fff",
      "#fffa",
      "#e76b35",
      "#e76b35cc",
      "rgb(255, 128, 0)",
      "rgba(255, 128, 0, 0.5)",
      "rgb(100% 50% 0% / 50%)",
      "hsl(210, 75%, 45%)",
      "hsla(210deg, 75%, 45%, 0.75)",
      "hsl(-30deg 80% 50% / 0.25)",
    ];
    for (const c of validColors) {
      assert.equal(isValidUiColorValue(c), true, `expected valid color: ${c}`);
      assert.equal(isValidUiBackgroundValue(c), true, `expected valid background: ${c}`);
    }
    assert.equal(isUiColorToken("primary"), true);
    assert.equal(isUiColorToken("chart-6"), true);
    assert.equal(isUiColorToken("transparent"), false);
    assert.equal(isUiColorToken("#fff"), false);

    const validGradients = [
      "linear-gradient(90deg, #e76b35, #0271e3)",
      "linear-gradient(to right, primary, chart-2)",
      "linear-gradient(to bottom right, rgba(255, 0, 0, 0.5) 0%, hsl(210, 80%, 50%) 50%, #112233 100%)",
      "linear-gradient(#111, #222, #333, #444, #555)",
    ];
    for (const g of validGradients) {
      assert.equal(isValidUiColorValue(g), false, `gradient must not pass non-gradient color check: ${g}`);
      assert.equal(isValidUiBackgroundValue(g), true, `expected valid gradient background: ${g}`);
    }

    const maliciousOrInvalid = [
      "",
      "   ",
      "unknown-token",
      "red",
      "#12",
      "#12345",
      "#1234567",
      "#gggggg",
      "rgb(300, 0, 0)",
      "rgba(10, 20, 30, 1.5)",
      "hsl(120, 120%, 50%)",
      "url(https://evil.example/a.png)",
      "var(--primary)",
      "calc(100% - 10px)",
      "expression(alert(1))",
      "#fff; position: fixed",
      '"#fff"',
      "'#fff'",
      "#fff\ncolor: red",
      "linear-gradient(90deg, #111)",
      "linear-gradient(90deg, #111, #222, #333, #444, #555, #666)",
      "linear-gradient(90deg, url(https://evil.example), #fff)",
      "linear-gradient(90deg, #111 120%, #fff)",
      "linear-gradient(90deg, #111, #222); background: red",
      "radial-gradient(#111, #222)",
    ];
    for (const bad of maliciousOrInvalid) {
      assert.equal(isValidUiColorValue(bad), false, `must reject color: ${bad}`);
      assert.equal(isValidUiBackgroundValue(bad), false, `must reject background: ${bad}`);
    }
  });

  test("Stage 2.1: compiles all 21 node types + L2 style overrides + 4 extended charts + flowchart with 100% JSON round-trip wire parity", () => {
    const kitchenSink = {
      version: 1,
      title: "Stage 2.1 综合面板 ({{mode}})",
      fallbackText: "Stage 2.1 综合降级文本",
      initialState: {
        hue: 210,
        sat: 75,
        duration: 1200,
        optimized: 420,
        mode: "balanced",
        activeTab: "overview",
        showExtra: true,
      },
      computed: {
        savedPct: "(duration - optimized) / duration * 100",
        swatchColor: "hsl(hue, sat, 45)",
      },
      root: {
        type: "stack",
        direction: "vertical",
        gap: "md",
        style: { padding: "md", radius: "lg", borderWidth: 1, borderColor: "border" },
        children: [
          {
            type: "grid",
            columns: 2,
            gap: "sm",
            style: { align: "stretch", justify: "between" },
            children: [
              {
                type: "box",
                style: {
                  background: { expr: "hsl(hue, sat, 45)" },
                  borderColor: "hsl({{hue}}, {{sat}}%, 30%)",
                  borderWidth: 2,
                  radius: "md",
                  height: 72,
                  minHeight: 48,
                  width: 240,
                  opacity: 0.95,
                  padding: "sm",
                },
                children: [],
              },
              {
                type: "box",
                style: {
                  background: "linear-gradient(135deg, #e76b35 0%, chart-2 100%)",
                  radius: "xl",
                  padding: "md",
                },
                children: [
                  {
                    type: "badge",
                    label: "实时色块",
                    tone: "accent",
                    color: { expr: "swatchColor" },
                    style: { radius: "full" },
                  },
                ],
              },
            ],
          },
          { type: "divider", label: "核心指标与进度" },
          {
            type: "card",
            title: "性能卡片",
            style: { background: "card", radius: "md" },
            children: [
              {
                type: "metric",
                label: "节省比例",
                value: "{{fixed(savedPct, 1)}}%",
                tone: "positive",
                style: { color: "success" },
              },
              {
                type: "progress",
                label: "优化进度",
                value: "savedPct",
                max: 100,
                valueText: "{{fixed(savedPct, 0)}}%",
                tone: "positive",
                color: { expr: "savedPct > 50 ? 'success' : 'warning'" },
                style: { padding: "sm" },
              },
              {
                type: "text",
                content: "当前模式：{{mode}}",
                variant: "muted",
                style: { color: "muted-foreground" },
              },
            ],
          },
          {
            type: "taskList",
            title: "发布检查清单",
            items: [
              { id: "t1", label: "编译共享 IR", status: "done", detail: "21 节点就绪", progress: 100 },
              { id: "t2", label: "运行 Host 单测", status: "in_progress", progress: 60 },
              { id: "t3", label: "打包 Verify", status: "pending" },
            ],
          },
          {
            type: "radioGroup",
            stateKey: "mode",
            label: "优化策略",
            direction: "horizontal",
            options: [
              { id: "balanced", label: "均衡模式", description: "兼顾延迟与内存" },
              { id: "turbo", label: "极速模式", description: "最高吞吐优先" },
            ],
          },
          {
            type: "stack",
            direction: "horizontal",
            gap: "sm",
            children: [
              {
                type: "button",
                label: "重置默认参数",
                variant: "secondary",
                disabledWhen: { expr: "hue === 210 && mode === 'balanced'" },
                action: {
                  kind: "set_state",
                  updates: {
                    hue: 210,
                    sat: 75,
                    mode: "balanced",
                    optimized: { expr: "round(duration * 0.5)" },
                  },
                },
              },
              {
                type: "button",
                label: "提交配置",
                variant: "primary",
                action: {
                  kind: "submit",
                  actionId: "apply_stage2",
                  message: "应用策略 {{mode}}（节省 {{fixed(savedPct, 1)}}%）",
                  payloadKeys: ["mode", "hue", "savedPct", "mode"],
                },
              },
            ],
          },
          {
            type: "fileRef",
            path: "packages/shared/src/uiFlowchartLayout.ts",
            label: "分层自动布局",
            line: 10,
            endLine: 45,
            detail: "纯 TS 确定性布局引擎",
          },
          {
            type: "tabs",
            stateKey: "activeTab",
            items: [
              {
                id: "overview",
                label: "图表总览",
                children: [
                  {
                    type: "chart",
                    kind: "arc",
                    title: "缓存命中率",
                    value: { expr: "savedPct" },
                    max: 100,
                    valueLabel: "{{fixed(savedPct, 0)}}%",
                    subtitle: "近 5 分钟",
                    color: "chart-1",
                  },
                  {
                    type: "chart",
                    kind: "sankey",
                    title: "Token 流向",
                    nodes: [
                      { id: "prompt", label: "输入 Prompt", color: "chart-1" },
                      { id: "cache", label: "前缀缓存", color: "success" },
                      { id: "gen", label: "生成输出", color: "chart-2" },
                    ],
                    links: [
                      { source: "prompt", target: "cache", value: 600 },
                      { source: "prompt", target: "gen", value: 400 },
                      { source: "cache", target: "gen", value: 300 },
                    ],
                  },
                  {
                    type: "chart",
                    kind: "treemap",
                    title: "包体积分布",
                    items: [
                      { id: "root", label: "Workspace" },
                      { id: "host", label: "Agent Host", parent: "root", value: 420, color: "chart-1" },
                      { id: "shared", label: "Shared IR", parent: "root", value: 180, color: "chart-2" },
                    ],
                  },
                  {
                    type: "chart",
                    kind: "radar",
                    title: "多维评估",
                    xKey: "dim",
                    series: [
                      { key: "cur", label: "当前版本", color: "chart-1" },
                      { key: "base", label: "基线版本", color: "chart-3" },
                    ],
                    data: [
                      { dim: "吞吐", cur: 92, base: 70 },
                      { dim: "安全", cur: 98, base: 85 },
                      { dim: "内存", cur: 90, base: 65 },
                      { dim: "延迟", cur: 88, base: 60 },
                    ],
                  },
                ],
              },
              {
                id: "arch",
                label: "架构图",
                children: [
                  {
                    type: "flowchart",
                    title: "GenUI 预编译链路",
                    direction: "LR",
                    nodes: [
                      { id: "llm", label: "Model", shape: "pill", tone: "info" },
                      { id: "host", label: "Host Compiler", subtitle: "Node 24", shape: "rounded", tone: "accent" },
                      { id: "guard", label: "Wire Guard", shape: "diamond", tone: "warning" },
                      { id: "ui", label: "NSH Native UI", shape: "rect", tone: "success", color: "success" },
                    ],
                    edges: [
                      { from: "llm", to: "host", label: "suco-ui" },
                      { from: "host", to: "guard", label: "precompiledUi" },
                      { from: "guard", to: "ui", label: "O(1) 消费" },
                      { from: "guard", to: "host", label: "失败回退", dashed: true },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    };

    const pre = precompileAssistantUiBlocks(`\`\`\`suco-ui\n${JSON.stringify(kitchenSink)}\n\`\`\``);
    assert.equal(pre.length, 1);
    const entry = pre[0]!;
    assert.equal(entry.result.ok, true);
    if (!entry.result.ok) return;

    // 100% JSON round-trip wire validation parity!
    const roundTripped = JSON.parse(JSON.stringify(entry)) as unknown;
    assert.equal(isValidPrecompiledUiEntry(roundTripped), true);

    const { doc, searchText, estimatedBytes } = entry.result;
    assert.ok(estimatedBytes > 2000);
    assert.equal(estimateCompiledUiBlockBytes(doc), estimatedBytes);

    // Search text includes initially visible nodes (active tab "overview"), excludes inactive tab "arch" and submit message!
    assert.ok(searchText.includes("Stage 2.1 综合面板 (balanced)"));
    assert.ok(searchText.includes("实时色块"));
    assert.ok(searchText.includes("核心指标与进度"));
    assert.ok(searchText.includes("65.0%"));
    assert.ok(searchText.includes("发布检查清单"));
    assert.ok(searchText.includes("编译共享 IR"));
    assert.ok(searchText.includes("兼顾延迟与内存"));
    assert.ok(searchText.includes("提交配置"));
    assert.ok(searchText.includes("packages/shared/src/uiFlowchartLayout.ts"));
    assert.ok(searchText.includes("Token 流向"));
    assert.ok(searchText.includes("前缀缓存"));
    assert.ok(searchText.includes("包体积分布"));
    assert.ok(searchText.includes("多维评估"));
    assert.ok(searchText.includes("吞吐"));
    assert.ok(searchText.includes("架构图")); // Tab bar label is visible
    assert.equal(searchText.includes("Host Compiler"), false); // Inactive tab child hidden initially
    assert.equal(searchText.includes("应用策略 balanced"), false); // Button submit template not visible text

    // Unified render snapshot computes scope, conditions (incl. disabledWhen), exprValues (colors & progress/arc), and templates!
    const snapshot = evaluateUiDocumentRender(doc, doc.initialState);
    assert.equal(snapshot.budgetExceeded, false);
    assert.equal(snapshot.conditions.get("hue === 210 && mode === 'balanced'"), true);
    assert.equal(snapshot.exprValues.get("hsl(hue, sat, 45)"), "hsl(210, 75%, 45%)");
    assert.equal(snapshot.exprValues.get("savedPct"), 65);
    assert.equal(snapshot.exprValues.get("savedPct > 50 ? 'success' : 'warning'"), "success");

    // Color & numeric spec resolvers enforce runtime validity.
    assert.equal(
      resolveUiColorSpec({ expr: "hsl(hue, sat, 45)", ast: { type: "lit", value: "" } }, snapshot, {
        allowGradient: true,
      }),
      "hsl(210, 75%, 45%)",
    );
    assert.equal(resolveUiColorSpec("hsl({{hue}}, {{sat}}%, 30%)", snapshot), "hsl(210, 75%, 30%)");
    assert.equal(resolveUiNumericValue({ expr: "savedPct", ast: { type: "lit", value: 0 } }, snapshot), 65);

    // Unsafe runtime expression output in resolveUiColorSpec is safely ignored (returns undefined).
    const evilSnap = {
      templates: new Map([["{{x}}", "url(https://evil.example)"]]),
      exprValues: new Map<string, string>([["bad", "#fff; position: fixed"]]),
    };
    assert.equal(resolveUiColorSpec("{{x}}", evilSnap, { allowGradient: true }), undefined);
    assert.equal(
      resolveUiColorSpec({ expr: "bad", ast: { type: "lit", value: "" } }, evilSnap, { allowGradient: true }),
      undefined,
    );

    // Evaluate button set_state and submit helpers directly from compiled nodes.
    const rootChildren = doc.root.type === "stack" ? doc.root.children : [];
    const buttonRow = rootChildren[5]!;
    assert.equal(buttonRow.type, "stack");
    const resetBtn = buttonRow.children[0] as UiButtonNode;
    const submitBtn = buttonRow.children[1] as UiButtonNode;
    assert.deepEqual(evaluateUiButtonUpdates(resetBtn.action, doc, { ...doc.initialState, mode: "turbo", hue: 90 }), {
      hue: 210,
      sat: 75,
      mode: "balanced",
      optimized: 600,
    });
    assert.equal(submitBtn.action.kind, "submit");
    if (submitBtn.action.kind === "submit") {
      assert.deepEqual(submitBtn.action.payloadKeys, ["mode", "hue", "savedPct"]); // deduplicated
      const msg = formatUiButtonSubmitMessage(submitBtn.action, snapshot, doc.initialState);
      assert.equal(msg, "应用策略 balanced（节省 65.0%）\n\n- mode: balanced\n- hue: 210\n- savedPct: 65");
    }

    // Arc chart checkUiChartPlotable with snapshot + standalone flowchart searchText extraction.
    const tabsNode = rootChildren[7]!;
    assert.equal(tabsNode.type, "tabs");
    const arcNode = tabsNode.items[0]!.children[0] as UiChartNode;
    assert.deepEqual(checkUiChartPlotable(arcNode, undefined, snapshot), {
      plotable: true,
      arcValue: 65,
      arcMax: 100,
    });
    const flowNode = tabsNode.items[1]!.children[0] as UiFlowchartNode;
    assert.equal(flowNode.layout.nodes.length, 4);
    assert.equal(flowNode.layout.edges.length, 4);
    assert.equal(flowNode.layout.edges[3]!.isBackEdge, true);
  });

  test("Stage 2.1: enforces strict validation for new nodes, extended charts (DAG/cycles/radar/arc fallback), button computed collision, and shared eval budget", () => {
    // 1. Arc chart supports data[0][series[0].key] compatibility form and normalizes to canonical `value`.
    const arcCompat = compileUiBlock({
      root: {
        type: "chart",
        kind: "arc",
        title: "命中率",
        data: [{ k: "hit", pct: 84.5 }],
        series: [{ key: "pct", color: "success" }],
      },
    });
    assert.equal(arcCompat.ok, true);
    if (arcCompat.ok) {
      assert.equal(arcCompat.doc.root.type, "chart");
      if (arcCompat.doc.root.type === "chart" && arcCompat.doc.root.kind === "arc") {
        assert.equal(arcCompat.doc.root.value, 84.5);
        assert.equal(arcCompat.doc.root.max, 100);
        assert.equal(arcCompat.doc.root.color, "success");
      }
      assert.equal(
        isValidPrecompiledUiEntry(
          JSON.parse(JSON.stringify({ source: "fence", index: 0, rawHash: "f:1:0000000100000001", result: arcCompat })),
        ),
        true,
      );
    }

    // 2. Progress supports numeric, `{ expr }`, bare expr string, and `{{expr}}` string.
    for (const valInput of [42, { expr: "a * 2" }, "a * 2", "{{ a * 2 }}"]) {
      const pRes = compileUiBlock({
        initialState: { a: 21 },
        root: { type: "progress", label: "进度", value: valInput, max: 100 },
      });
      assert.equal(pRes.ok, true, `progress value input should compile: ${JSON.stringify(valInput)}`);
      if (pRes.ok) {
        const snap = evaluateUiDocumentRender(pRes.doc, pRes.doc.initialState);
        assert.equal(resolveUiNumericValue((pRes.doc.root as UiProgressNode).value, snap), 42);
      }
    }

    // 3. Sankey MUST reject self-loops, 2-node cycles, 3-node cycles, and disconnected cycles in compile + checkUiChartPlotable.
    const cyclicSankeys = [
      {
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        links: [{ source: "a", target: "a", value: 10 }],
      },
      {
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        links: [
          { source: "a", target: "b", value: 10 },
          { source: "b", target: "a", value: 5 },
        ],
      },
      {
        nodes: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
          { id: "d", label: "D" },
        ],
        links: [
          { source: "a", target: "b", value: 10 },
          { source: "c", target: "d", value: 5 },
          { source: "d", target: "c", value: 5 },
        ],
      },
    ];
    for (const s of cyclicSankeys) {
      const res = compileUiBlock({ root: { type: "chart", kind: "sankey", ...s } });
      assert.equal(res.ok, false);
      assert.deepEqual(checkUiChartPlotable({ kind: "sankey", ...s }), { plotable: false, reason: "cyclic" });
    }

    // 4. Treemap rejects self-parent, parent cycle, dangling parent, and zero positive leaves.
    assert.equal(
      compileUiBlock({
        root: { type: "chart", kind: "treemap", items: [{ id: "a", label: "A", parent: "a", value: 10 }] },
      }).ok,
      false,
    );
    assert.equal(
      compileUiBlock({
        root: {
          type: "chart",
          kind: "treemap",
          items: [
            { id: "a", label: "A", parent: "b", value: 10 },
            { id: "b", label: "B", parent: "a", value: 10 },
          ],
        },
      }).ok,
      false,
    );
    assert.equal(
      compileUiBlock({
        root: {
          type: "chart",
          kind: "treemap",
          items: [{ id: "a", label: "A", parent: "missing", value: 10 }],
        },
      }).ok,
      false,
    );
    assert.equal(
      compileUiBlock({
        root: {
          type: "chart",
          kind: "treemap",
          items: [
            { id: "root", label: "Root", value: 50 },
            { id: "leaf", label: "NoValLeaf", parent: "root" },
          ],
        },
      }).ok,
      false,
    );
    assert.deepEqual(
      checkUiChartPlotable({
        kind: "treemap",
        items: [
          { id: "a", label: "A", parent: "b", value: 10 },
          { id: "b", label: "B", parent: "a", value: 10 },
        ],
      }),
      { plotable: false, reason: "cyclic" },
    );

    // 5. Radar rejects <3 rows, >12 rows, >4 series, negative values, and all-zero plotability.
    assert.equal(
      compileUiBlock({
        root: {
          type: "chart",
          kind: "radar",
          xKey: "dim",
          series: [{ key: "v" }],
          data: [
            { dim: "A", v: 10 },
            { dim: "B", v: 20 },
          ],
        },
      }).ok,
      false,
    );
    assert.equal(
      compileUiBlock({
        root: {
          type: "chart",
          kind: "radar",
          xKey: "dim",
          series: [{ key: "v" }],
          data: [
            { dim: "A", v: -1 },
            { dim: "B", v: 20 },
            { dim: "C", v: 30 },
          ],
        },
      }).ok,
      false,
    );
    assert.deepEqual(
      checkUiChartPlotable({ kind: "radar", series: [{ key: "v" }] }, [
        { dim: "A", v: 0 },
        { dim: "B", v: 0 },
        { dim: "C", v: 0 },
      ]),
      { plotable: false, reason: "non_positive_total" },
    );

    // 6. Button `set_state` rejects key collisions with `computed`, >8 keys, invalid fileRef control chars & endLine < line.
    assert.equal(
      compileUiBlock({
        initialState: { x: 1 },
        computed: { doubled: "x * 2" },
        root: {
          type: "button",
          label: "Bad",
          action: { kind: "set_state", updates: { doubled: 99 } },
        },
      }).ok,
      false,
    );
    assert.equal(
      compileUiBlock({
        root: { type: "fileRef", path: "src/app.ts\u0000evil" },
      }).ok,
      false,
    );
    assert.equal(
      compileUiBlock({
        root: { type: "fileRef", path: "src/app.ts", line: 20, endLine: 10 },
      }).ok,
      false,
    );
    assert.equal(
      compileUiBlock({
        root: { type: "fileRef", path: "src/app.ts", endLine: 10 },
      }).ok,
      false,
    );
    assert.equal(
      compileUiBlock({
        root: {
          type: "box",
          style: { background: "url(https://evil.example){{" },
        },
      }).ok,
      false,
    );
    assert.equal(
      compileUiBlock({
        root: {
          type: "box",
          style: { width: 1201 },
        },
      }).ok,
      false,
    );

    // 7. evaluateUiButtonUpdates clamps slider bounds, filters invalid radioGroup IDs, and aborts atomically on budget exhaustion.
    const sliderDoc = compileUiBlock({
      initialState: { cores: 4, tier: "a" },
      root: {
        type: "stack",
        children: [
          { type: "slider", stateKey: "cores", label: "核数", min: 1, max: 16, step: 2 },
          {
            type: "radioGroup",
            stateKey: "tier",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
          {
            type: "button",
            label: "调整",
            action: {
              kind: "set_state",
              updates: {
                cores: { expr: "cores + 100" },
                tier: "invalid_option",
              },
            },
          },
        ],
      },
    });
    assert.equal(sliderDoc.ok, true);
    if (sliderDoc.ok) {
      const btn = (sliderDoc.doc.root as { children: readonly UiButtonNode[] }).children[2]!;
      // cores clamps to slider max (16); invalid radioGroup option "invalid_option" is dropped!
      assert.deepEqual(evaluateUiButtonUpdates(btn.action, sliderDoc.doc, sliderDoc.doc.initialState), { cores: 16 });
    }

    // 8. Shared UiEvalBudget across computed -> disabledWhen -> exprValues (progress/style) -> templates (submit.message).
    const arr40 = `[${Array.from({ length: 40 }, (_, i) => i).join(",")}]`;
    const heavyExpr = `${arr40}.map(x => x + 1).map(x => x + 1).map(x => x + 1).length`;
    const budgetDoc = compileUiBlock({
      initialState: { x: 1 },
      computed: Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`c${i}`, heavyExpr])),
      root: {
        type: "stack",
        children: [
          {
            type: "box",
            style: { background: { expr: "hsl(x * 10, 80, 50)" } },
            children: [],
          },
          {
            type: "progress",
            value: { expr: "c0 + 10" },
            max: 100,
          },
          {
            type: "button",
            label: "发送",
            disabledWhen: { expr: "x > 0" },
            action: { kind: "submit", actionId: "go", message: "结果={{c0}}" },
          },
        ],
      },
    });
    assert.equal(budgetDoc.ok, true);
    if (budgetDoc.ok) {
      const snap = evaluateUiDocumentRender(budgetDoc.doc, budgetDoc.doc.initialState);
      assert.equal(snap.budgetExceeded, true);
      // Once computed exhausts shared 4,000-step budget, subsequent disabledWhen becomes null (fail-closed disabled),
      // while exprValues and templates degrade cleanly (M1).
      assert.equal(snap.conditions.get("x > 0"), null);
      const btnNode = (budgetDoc.doc.root as { children: readonly UiButtonNode[] }).children[2]!;
      assert.equal(evaluateUiSnapshotCondition(btnNode.disabledWhen, snap, "visible"), false);
      assert.equal(evaluateUiSnapshotCondition(btnNode.disabledWhen, snap, "disabled"), true);
      assert.equal(snap.exprValues.get("hsl(x * 10, 80, 50)"), null);
      assert.equal(snap.exprValues.get("c0 + 10"), null);
      assert.equal(snap.templates.get("结果={{c0}}"), "");
    }
  });

  test("Stage 2.1: isValidPrecompiledUiEntry rejects tampered styles, flowchart bounds, cyclic sankey/treemap, computed button collision, and fileRef NUL", () => {
    const flowPre = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({
        root: {
          type: "flowchart",
          title: "Flow",
          direction: "TB",
          nodes: [
            { id: "a", label: "Start" },
            { id: "b", label: "End" },
          ],
          edges: [{ from: "a", to: "b", label: "go" }],
        },
      })}\n\`\`\``,
    )[0]!;
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(flowPre))), true);

    // Tampered flowchart canvas exceeding 1120x760 must be rejected.
    const badFlow = JSON.parse(JSON.stringify(flowPre)) as {
      result: { doc: { root: { layout: { width: number } } } };
    };
    badFlow.result.doc.root.layout.width = 1200;
    assert.equal(isValidPrecompiledUiEntry(badFlow), false);

    // Tampered style with unknown CSS key must be rejected by inbound guard.
    const styledPre = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({
        root: { type: "box", style: { background: "#fff" }, children: [] },
      })}\n\`\`\``,
    )[0]!;
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(styledPre))), true);
    const badStyle = JSON.parse(JSON.stringify(styledPre)) as {
      result: { doc: { root: { style: Record<string, unknown> } } };
    };
    badStyle.result.doc.root.style.position = "fixed";
    assert.equal(isValidPrecompiledUiEntry(badStyle), false);

    // Tampered sankey with cycle must be rejected by inbound guard.
    const sankeyPre = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({
        root: {
          type: "chart",
          kind: "sankey",
          nodes: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
          links: [{ source: "a", target: "b", value: 10 }],
        },
      })}\n\`\`\``,
    )[0]!;
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(sankeyPre))), true);
    const badSankey = JSON.parse(JSON.stringify(sankeyPre)) as {
      result: { doc: { root: { links: Array<{ source: string; target: string; value: number }> } } };
    };
    badSankey.result.doc.root.links.push({ source: "b", target: "a", value: 5 });
    assert.equal(isValidPrecompiledUiEntry(badSankey), false);

    // Tampered button update colliding with computed key must be rejected by inbound guard.
    const btnPre = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({
        initialState: { x: 1 },
        computed: { c: "x + 1" },
        root: {
          type: "button",
          label: "Reset",
          action: { kind: "set_state", updates: { x: 2 } },
        },
      })}\n\`\`\``,
    )[0]!;
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(btnPre))), true);
    const badBtn = JSON.parse(JSON.stringify(btnPre)) as {
      result: { doc: { root: { action: { updates: Record<string, unknown> } } } };
    };
    badBtn.result.doc.root.action.updates.c = 99;
    assert.equal(isValidPrecompiledUiEntry(badBtn), false);
  });

  test("Stage 2.1b (M1 + M2 + M3 + M5/S6 + M6 + S1 + S4 + S5 + S7): review convergence guardrails and wire parity", () => {
    // M1: evaluateUiSnapshotCondition distinguishes false vs null (fail-closed disable on eval failure/budget/missing).
    const errCondDoc = compileUiBlock({
      initialState: { flag: false },
      root: {
        type: "stack",
        children: [
          {
            type: "button",
            label: "EvalFail",
            disabledWhen: { expr: "[[[[[1]]]]]" },
            action: { kind: "submit", actionId: "dz", message: "ok" },
          },
          {
            type: "button",
            label: "NormalFalse",
            disabledWhen: { expr: "flag" },
            action: { kind: "submit", actionId: "nf", message: "ok" },
          },
        ],
      },
    });
    assert.equal(errCondDoc.ok, true);
    if (errCondDoc.ok) {
      const snap = evaluateUiDocumentRender(errCondDoc.doc, errCondDoc.doc.initialState);
      assert.equal(snap.conditions.get("[[[[[1]]]]]"), null);
      assert.equal(snap.conditions.get("flag"), false);
      const btns = (errCondDoc.doc.root as { children: readonly UiButtonNode[] }).children;
      assert.equal(evaluateUiSnapshotCondition(undefined, snap, "visible"), true);
      assert.equal(evaluateUiSnapshotCondition(undefined, snap, "disabled"), false);
      assert.equal(evaluateUiSnapshotCondition(btns[0]!.disabledWhen, snap, "visible"), false);
      assert.equal(evaluateUiSnapshotCondition(btns[0]!.disabledWhen, snap, "disabled"), true);
      assert.equal(evaluateUiSnapshotCondition(btns[1]!.disabledWhen, snap, "disabled"), false);
      assert.equal(
        evaluateUiSnapshotCondition({ expr: "missing_expr", ast: { type: "lit", value: true } }, snap, "disabled"),
        true,
      );
      assert.equal(
        evaluateUiSnapshotCondition({ expr: "missing_expr", ast: { type: "lit", value: true } }, snap, "visible"),
        false,
      );
    }

    // M2: fileRef.path rejects C1 control chars (\u0085 NEL, \u009F) in compile & inbound wire guard.
    assert.equal(compileUiBlock({ root: { type: "fileRef", path: "src/app\u0085.ts" } }).ok, false);
    assert.equal(compileUiBlock({ root: { type: "fileRef", path: "src/app\u009F.ts" } }).ok, false);
    const validFilePre = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({ root: { type: "fileRef", path: "src/app.ts" } })}\n\`\`\``,
    )[0]!;
    const badFilePre = JSON.parse(JSON.stringify(validFilePre)) as { result: { doc: { root: { path: string } } } };
    badFilePre.result.doc.root.path = "src/app\u0085.ts";
    assert.equal(isValidPrecompiledUiEntry(badFilePre), false);

    // M3: cumulative effectiveOpacity < 0.05 blocks clickjacking across all 7 interactive nodes & inactive tabs,
    // while exact 0.2 * 0.25 = 0.05 and decorative opacity: 0 pass cleanly.
    assert.equal(UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY, 0.05);
    assert.equal(
      compileUiBlock({
        root: {
          type: "box",
          style: { opacity: 0 },
          children: [
            { type: "text", content: "Pure decorative" },
            { type: "badge", label: "Ghost" },
          ],
        },
      }).ok,
      true,
    );
    assert.equal(
      compileUiBlock({
        root: {
          type: "box",
          style: { opacity: 0.2 },
          children: [
            {
              type: "stack",
              style: { opacity: 0.25 },
              children: [
                { type: "button", label: "VisibleEdge", action: { kind: "submit", actionId: "ok", message: "hi" } },
              ],
            },
          ],
        },
      }).ok,
      true,
    );
    for (const badOpacityDoc of [
      {
        root: {
          type: "box",
          style: { opacity: 0.1 },
          children: [
            {
              type: "card",
              style: { opacity: 0.1 },
              children: [{ type: "button", label: "Hidden", action: { kind: "submit", actionId: "x", message: "x" } }],
            },
          ],
        },
      },
      {
        root: {
          type: "box",
          style: { opacity: 0.049 },
          children: [{ type: "fileRef", path: "src/a.ts" }],
        },
      },
      {
        // Interactive button inside INACTIVE tab under cumulative 0.5 * 0.05 = 0.025 must still be rejected!
        root: {
          type: "box",
          style: { opacity: 0.5 },
          children: [
            {
              type: "tabs",
              stateKey: "tab",
              items: [
                { id: "t1", label: "Active", children: [{ type: "text", content: "ok" }] },
                {
                  id: "t2",
                  label: "Inactive",
                  children: [
                    {
                      type: "box",
                      style: { opacity: 0.05 },
                      children: [{ type: "toggle", stateKey: "flag", label: "Stealth" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ]) {
      const res = compileUiBlock(badOpacityDoc);
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, "invisible_interactive_container");
    }
    // Inbound guard also rejects tampered cumulative opacity < 0.05.
    const okOpacityPre = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({
        root: {
          type: "box",
          style: { opacity: 0.5 },
          children: [
            {
              type: "stack",
              style: { opacity: 0.5 },
              children: [{ type: "button", label: "Go", action: { kind: "submit", actionId: "go", message: "go" } }],
            },
          ],
        },
      })}\n\`\`\``,
    )[0]!;
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(okOpacityPre))), true);
    const badOpacityPre = JSON.parse(JSON.stringify(okOpacityPre)) as {
      result: { doc: { root: { style: { opacity: number } } } };
    };
    badOpacityPre.result.doc.root.style.opacity = 0.05; // 0.05 * 0.5 = 0.025 < 0.05
    assert.equal(isValidPrecompiledUiEntry(badOpacityPre), false);

    // M5 + S6: overflow-safe computeUiPercent & formatUiDefaultPercent + default percentage searchText for progress & arc.
    assert.equal(computeUiPercent(1e308, 1), 100);
    assert.equal(computeUiPercent(-5, 100), 0);
    assert.equal(computeUiPercent(0, 100), 0);
    assert.equal(computeUiPercent(65, 100), 65);
    assert.equal(computeUiPercent(Number.NaN, 100), 0);
    assert.equal(formatUiDefaultPercent(65, 100), "65%");
    assert.equal(formatUiDefaultPercent(1e308, 1), "100%");
    const defaultPctDoc = compileUiBlock({
      initialState: { done: 72 },
      root: {
        type: "stack",
        children: [
          { type: "progress", value: 65, max: 100 },
          { type: "progress", value: 30, max: 100, valueText: "30/100 项" },
          { type: "chart", kind: "arc", value: { expr: "done" }, max: 100 },
        ],
      },
    });
    assert.equal(defaultPctDoc.ok, true);
    if (defaultPctDoc.ok) {
      assert.ok(defaultPctDoc.searchText.includes("65%"));
      assert.ok(defaultPctDoc.searchText.includes("30/100 项"));
      assert.equal(defaultPctDoc.searchText.includes("30%"), false); // explicit valueText takes precedence
      assert.ok(defaultPctDoc.searchText.includes("72%"));
    }

    // M6: button set_state only updates declared initialState keys (including keys bound by later sibling controls).
    const undeclaredBtn = compileUiBlock({
      initialState: { known: 1 },
      root: {
        type: "button",
        label: "Bad",
        action: { kind: "set_state", updates: { phantom: 2 } },
      },
    });
    assert.equal(undeclaredBtn.ok, false);
    if (!undeclaredBtn.ok) assert.equal(undeclaredBtn.reason, "undeclared_button_state_key");

    // Reset button placed BEFORE slider still compiles because slider binds `cores` into initialState before post-check!
    const resetBeforeSlider = compileUiBlock({
      root: {
        type: "stack",
        children: [
          { type: "button", label: "Reset", action: { kind: "set_state", updates: { cores: 4 } } },
          { type: "slider", stateKey: "cores", label: "核数", min: 1, max: 16, step: 1 },
        ],
      },
    });
    assert.equal(resetBeforeSlider.ok, true);
    if (resetBeforeSlider.ok) {
      // evaluateUiButtonUpdates defensively ignores undeclared keys even if passed manually.
      assert.deepEqual(
        evaluateUiButtonUpdates(
          { kind: "set_state", updates: { cores: 8, phantom: 99 } },
          resetBeforeSlider.doc,
          resetBeforeSlider.doc.initialState,
        ),
        { cores: 8 },
      );
    }
    // Inbound guard also rejects undeclared button state key.
    const declaredPre = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({
        initialState: { known: 1 },
        root: { type: "button", label: "Ok", action: { kind: "set_state", updates: { known: 2 } } },
      })}\n\`\`\``,
    )[0]!;
    const badDeclaredPre = JSON.parse(JSON.stringify(declaredPre)) as {
      result: { doc: { root: { action: { updates: Record<string, unknown> } } } };
    };
    badDeclaredPre.result.doc.root.action.updates = { undeclared: 2 };
    assert.equal(isValidPrecompiledUiEntry(badDeclaredPre), false);

    // S1: shared stateKey selectors require identical option ID sets (order/labels may vary); wire guard checks initialState membership.
    const sameSetSelectors = compileUiBlock({
      root: {
        type: "stack",
        children: [
          {
            type: "choice",
            stateKey: "plan",
            options: [
              { id: "a", label: "方案 A" },
              { id: "b", label: "方案 B" },
            ],
          },
          {
            type: "radioGroup",
            stateKey: "plan",
            options: [
              { id: "b", label: "Plan Beta" },
              { id: "a", label: "Plan Alpha" },
            ],
          },
        ],
      },
    });
    assert.equal(sameSetSelectors.ok, true);

    const conflictingSelectors = compileUiBlock({
      root: {
        type: "stack",
        children: [
          {
            type: "choice",
            stateKey: "plan",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
          {
            type: "radioGroup",
            stateKey: "plan",
            options: [
              { id: "a", label: "A" },
              { id: "c", label: "C" },
            ],
          },
        ],
      },
    });
    assert.equal(conflictingSelectors.ok, false);
    if (!conflictingSelectors.ok) assert.equal(conflictingSelectors.reason, "conflicting_selector_options");

    const selectorPre = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({
        root: {
          type: "choice",
          stateKey: "plan",
          options: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
        },
      })}\n\`\`\``,
    )[0]!;
    const badSelectorState = JSON.parse(JSON.stringify(selectorPre)) as {
      result: { doc: { initialState: Record<string, unknown> } };
    };
    badSelectorState.result.doc.initialState.plan = "outside_set";
    assert.equal(isValidPrecompiledUiEntry(badSelectorState), false);

    // S4: document-level flowchart budgets (max 2 flowcharts, 32 total nodes, 64 total edges).
    assert.equal(UI_BLOCK_MAX_FLOWCHARTS, 2);
    assert.equal(UI_BLOCK_MAX_TOTAL_FLOWCHART_NODES, 32);
    assert.equal(UI_BLOCK_MAX_TOTAL_FLOWCHART_EDGES, 64);
    assert.equal(
      compileUiBlock({ root: { type: "stack", children: [makeSmallFlow("a"), makeSmallFlow("b")] } }).ok,
      true,
    );
    const threeFlows = compileUiBlock({
      root: { type: "stack", children: [makeSmallFlow("a"), makeSmallFlow("b"), makeSmallFlow("c")] },
    });
    assert.equal(threeFlows.ok, false);
    if (!threeFlows.ok) assert.equal(threeFlows.reason, "max_flowcharts_exceeded");

    const tooManyFlowNodes = compileUiBlock({
      root: { type: "stack", children: [makeSmallFlow("a", 17, 1), makeSmallFlow("b", 16, 1)] },
    });
    assert.equal(tooManyFlowNodes.ok, false);
    if (!tooManyFlowNodes.ok) assert.equal(tooManyFlowNodes.reason, "max_total_flowchart_nodes_exceeded");

    const tooManyFlowEdges = compileUiBlock({
      root: { type: "stack", children: [makeSmallFlow("a", 10, 33), makeSmallFlow("b", 10, 32)] },
    });
    assert.equal(tooManyFlowEdges.ok, false);
    if (!tooManyFlowEdges.ok) assert.equal(tooManyFlowEdges.reason, "max_total_flowchart_edges_exceeded");

    // S5: gradient directions and angle units normalize to lowercase; wire guard enforces canonical normalization.
    assert.equal(
      normalizeUiBackgroundValue("LINEAR-GRADIENT(TO   BOTTOM   RIGHT, #e76b35 0%, RGB(2, 113, 227) 100%)"),
      "linear-gradient(to bottom right, #e76b35 0%, rgb(2, 113, 227) 100%)",
    );
    assert.equal(
      normalizeUiBackgroundValue("linear-gradient(45DEG, HSL(210DEG, 75%, 45%), primary)"),
      "linear-gradient(45deg, hsl(210deg, 75%, 45%), primary)",
    );
    assert.equal(normalizeUiColorValue("HSL(180DEG, 50%, 40%)"), "hsl(180deg, 50%, 40%)");
    const gradPre = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${JSON.stringify({
        root: {
          type: "box",
          style: { background: "LINEAR-GRADIENT(TO RIGHT, #111, #222)" },
          children: [],
        },
      })}\n\`\`\``,
    )[0]!;
    assert.equal(gradPre.result.ok, true);
    if (gradPre.result.ok && gradPre.result.doc.root.type === "box") {
      assert.equal(gradPre.result.doc.root.style?.background, "linear-gradient(to right, #111, #222)");
    }
    assert.equal(isValidPrecompiledUiEntry(JSON.parse(JSON.stringify(gradPre))), true);
    // Tampering back to uppercase fails wire guard; resolveUiColorSpec also normalizes dynamic templates!
    const badGradPre = JSON.parse(JSON.stringify(gradPre)) as {
      result: { doc: { root: { style: { background: string } } } };
    };
    badGradPre.result.doc.root.style.background = "linear-gradient(TO RIGHT, #111, #222)";
    assert.equal(isValidPrecompiledUiEntry(badGradPre), false);
    assert.equal(
      resolveUiColorSpec(
        "linear-gradient({{dir}}, #111, #222)",
        {
          templates: new Map([["linear-gradient({{dir}}, #111, #222)", "linear-gradient(45DEG, #111, #222)"]]),
          exprValues: new Map(),
        },
        { allowGradient: true },
      ),
      "linear-gradient(45deg, #111, #222)",
    );

    // S7: radar validates >= 3 valid non-negative points per series individually (never treats missing keys as 0).
    const sparseRadarRows: readonly Readonly<Record<string, string | number>>[] = [
      { dim: "吞吐", a: 90, b: 80 },
      { dim: "延迟", a: 85, b: 70 },
      { dim: "内存", a: 88 }, // series `b` only has 2 points!
    ];
    assert.deepEqual(checkUiChartPlotable({ kind: "radar", series: [{ key: "a" }, { key: "b" }] }, sparseRadarRows), {
      plotable: false,
      reason: "insufficient_points",
    });
    assert.equal(
      compileUiBlock({
        root: {
          type: "chart",
          kind: "radar",
          xKey: "dim",
          series: [{ key: "a" }, { key: "b" }],
          data: sparseRadarRows,
        },
      }).ok,
      false,
    );
  });

  test("Stage 2.2 (M1): failed computed propagates through indirect computed and conditions while preserving unrelated/legitimate null", () => {
    const compiled = compileUiBlock({
      initialState: { ok: true },
      computed: {
        baseFail: "[[[[[1]]]]]",
        mid: "baseFail === null ? false : true",
        leaf: "!mid",
        safeNull: "10 / 0",
        healthyFalse: "ok === false",
        stateOnly: "state.ok",
      },
      root: {
        type: "stack",
        children: [
          {
            type: "button",
            label: "DirectExpr",
            disabledWhen: { expr: "baseFail === null ? false : true" },
            action: { kind: "submit", actionId: "b1", message: "m1" },
          },
          {
            type: "button",
            label: "IndirectExpr",
            disabledWhen: { expr: "leaf" },
            action: { kind: "submit", actionId: "b2", message: "m2" },
          },
          {
            type: "button",
            label: "StateKeyDirect",
            disabledWhen: { stateKey: "baseFail", equals: true },
            action: { kind: "submit", actionId: "b3", message: "m3" },
          },
          {
            type: "button",
            label: "StateKeyIndirect",
            disabledWhen: { stateKey: "leaf", equals: false },
            action: { kind: "submit", actionId: "b4", message: "m4" },
          },
          {
            type: "button",
            label: "UnrelatedHealthyExpr",
            disabledWhen: { expr: "healthyFalse" },
            action: { kind: "submit", actionId: "b5", message: "m5" },
          },
          {
            type: "button",
            label: "LegitNullExpr",
            disabledWhen: { expr: "safeNull" },
            action: { kind: "submit", actionId: "b6", message: "m6" },
          },
          {
            type: "button",
            label: "UnrelatedStateKey",
            disabledWhen: { stateKey: "ok", equals: false },
            action: { kind: "submit", actionId: "b7", message: "m7" },
          },
          {
            type: "text",
            content: "HiddenFailedIndirect",
            visibleWhen: { expr: "leaf === null" },
          },
          {
            type: "text",
            content: "HiddenFailedStateKey",
            visibleWhen: { stateKey: "mid", equals: false },
          },
          {
            type: "text",
            content: "VisibleLegitNull",
            visibleWhen: { expr: "safeNull === null" },
          },
        ],
      },
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok || compiled.doc.root.type !== "stack") return;

    // evaluateUiDocumentScope propagates computed failures to dependent computed keys without evaluating them.
    const scopeOnly = evaluateUiDocumentScope(compiled.doc, compiled.doc.initialState);
    assert.equal(scopeOnly.baseFail, null);
    assert.equal(scopeOnly.mid, null);
    assert.equal(scopeOnly.leaf, null);
    assert.equal(scopeOnly.safeNull, null);
    assert.equal(scopeOnly.healthyFalse, false);
    assert.equal(scopeOnly.stateOnly, true);

    const snap = evaluateUiDocumentRender(compiled.doc, compiled.doc.initialState);
    assert.equal(snap.budgetExceeded, false);
    assert.deepEqual([...snap.failedComputed].toSorted(), ["baseFail", "leaf", "mid"]);
    assert.equal(snap.scope.baseFail, null);
    assert.equal(snap.scope.mid, null);
    assert.equal(snap.scope.leaf, null);
    assert.equal(snap.scope.safeNull, null);
    assert.equal(snap.scope.healthyFalse, false);

    // Conditions referencing direct or 2nd-level indirect failed computed stay null (never misread as false).
    assert.equal(snap.conditions.get("baseFail === null ? false : true"), null);
    assert.equal(snap.conditions.get("leaf"), null);
    assert.equal(snap.conditions.get("leaf === null"), null);
    assert.equal(snap.conditions.get("healthyFalse"), false);
    assert.equal(snap.conditions.get("safeNull"), false);
    assert.equal(snap.conditions.get("safeNull === null"), true);

    const children = compiled.doc.root.children;
    const directBtn = children[0] as UiButtonNode;
    const indirectBtn = children[1] as UiButtonNode;
    const stateKeyDirectBtn = children[2] as UiButtonNode;
    const stateKeyIndirectBtn = children[3] as UiButtonNode;
    const healthyBtn = children[4] as UiButtonNode;
    const legitNullBtn = children[5] as UiButtonNode;
    const unrelatedStateBtn = children[6] as UiButtonNode;
    const hiddenIndirectText = children[7]!;
    const hiddenStateKeyText = children[8]!;
    const visibleLegitNullText = children[9]!;

    // Direct & indirect failed computed -> fail-closed disabled=true / visible=false.
    assert.equal(evaluateUiSnapshotCondition(directBtn.disabledWhen, snap, "disabled"), true);
    assert.equal(evaluateUiSnapshotCondition(directBtn.disabledWhen, snap, "visible"), false);
    assert.equal(evaluateUiSnapshotCondition(indirectBtn.disabledWhen, snap, "disabled"), true);
    assert.equal(evaluateUiSnapshotCondition(indirectBtn.disabledWhen, snap, "visible"), false);
    assert.equal(evaluateUiSnapshotCondition(stateKeyDirectBtn.disabledWhen, snap, "disabled"), true);
    assert.equal(evaluateUiSnapshotCondition(stateKeyDirectBtn.disabledWhen, snap, "visible"), false);
    assert.equal(evaluateUiSnapshotCondition(stateKeyIndirectBtn.disabledWhen, snap, "disabled"), true);
    assert.equal(evaluateUiSnapshotCondition(stateKeyIndirectBtn.disabledWhen, snap, "visible"), false);

    // Unrelated failed computed and legitimate null/false do NOT disable normal buttons or hide valid nodes.
    assert.equal(evaluateUiSnapshotCondition(healthyBtn.disabledWhen, snap, "disabled"), false);
    assert.equal(evaluateUiSnapshotCondition(legitNullBtn.disabledWhen, snap, "disabled"), false);
    assert.equal(evaluateUiSnapshotCondition(unrelatedStateBtn.disabledWhen, snap, "disabled"), false);
    assert.equal(evaluateUiSnapshotCondition(hiddenIndirectText.visibleWhen, snap, "visible"), false);
    assert.equal(evaluateUiSnapshotCondition(hiddenStateKeyText.visibleWhen, snap, "visible"), false);
    assert.equal(evaluateUiSnapshotCondition(visibleLegitNullText.visibleWhen, snap, "visible"), true);

    // Search text respects fail-closed visibility for failed computed conditions while retaining legitimate null text.
    assert.equal(compiled.searchText.includes("HiddenFailedIndirect"), false);
    assert.equal(compiled.searchText.includes("HiddenFailedStateKey"), false);
    assert.equal(compiled.searchText.includes("VisibleLegitNull"), true);
  });

  test("Stage 2.2 (SF-3): extractUiBlockSearchText omits default arc percentage when dynamic arc is in unsafe_domain", () => {
    const unsafeNegDoc = compileUiBlock({
      initialState: { v: -10 },
      root: {
        type: "chart",
        kind: "arc",
        title: "负值仪表",
        subtitle: "越界副标题",
        value: { expr: "v" },
        max: 100,
      },
    });
    assert.equal(unsafeNegDoc.ok, true);
    if (unsafeNegDoc.ok && unsafeNegDoc.doc.root.type === "chart") {
      const snap = evaluateUiDocumentRender(unsafeNegDoc.doc, unsafeNegDoc.doc.initialState);
      assert.deepEqual(checkUiChartPlotable(unsafeNegDoc.doc.root, undefined, snap), {
        plotable: false,
        reason: "unsafe_domain",
      });
      assert.equal(unsafeNegDoc.searchText.includes("负值仪表"), true);
      assert.equal(unsafeNegDoc.searchText.includes("越界副标题"), true);
      assert.equal(unsafeNegDoc.searchText.includes("0%"), false);
    }

    const unsafeHugeDoc = compileUiBlock({
      initialState: { v: 1e308 },
      root: {
        type: "chart",
        kind: "arc",
        title: "超大仪表",
        subtitle: "溢出副标题",
        value: { expr: "v" },
        max: 100,
      },
    });
    assert.equal(unsafeHugeDoc.ok, true);
    if (unsafeHugeDoc.ok && unsafeHugeDoc.doc.root.type === "chart") {
      const snap = evaluateUiDocumentRender(unsafeHugeDoc.doc, unsafeHugeDoc.doc.initialState);
      assert.deepEqual(checkUiChartPlotable(unsafeHugeDoc.doc.root, undefined, snap), {
        plotable: false,
        reason: "unsafe_domain",
      });
      assert.equal(unsafeHugeDoc.searchText.includes("超大仪表"), true);
      assert.equal(unsafeHugeDoc.searchText.includes("溢出副标题"), true);
      assert.equal(unsafeHugeDoc.searchText.includes("100%"), false);
    }

    // Valid safe-domain dynamic arc values (including 0 and 72) continue to project their rendered default percentage.
    const validArcDoc = compileUiBlock({
      initialState: { zero: 0, pct: 72 },
      root: {
        type: "stack",
        children: [
          { type: "chart", kind: "arc", title: "零值", value: { expr: "zero" }, max: 100 },
          { type: "chart", kind: "arc", title: "正常值", value: { expr: "pct" }, max: 100 },
        ],
      },
    });
    assert.equal(validArcDoc.ok, true);
    if (validArcDoc.ok) {
      assert.equal(validArcDoc.searchText.includes("0%"), true);
      assert.equal(validArcDoc.searchText.includes("72%"), true);
    }
  });

  test("Stage 3b (M4): strict submit message formatting returns empty string on blank template instead of falling back to actionId or payloadKeys", () => {
    const compiled = compileUiBlock({
      initialState: { blank: "   \n\t ", mode: "sqlite", count: 3 },
      root: {
        type: "stack",
        children: [
          {
            type: "button",
            label: "Blank with payload",
            action: {
              kind: "submit",
              actionId: "blank_with_payload",
              message: "{{blank}}",
              payloadKeys: ["mode", "count"],
            },
          },
          {
            type: "button",
            label: "Blank without payload",
            action: {
              kind: "submit",
              actionId: "blank_no_payload",
              message: "{{blank}}",
            },
          },
          {
            type: "button",
            label: "Non-empty with payload",
            action: {
              kind: "submit",
              actionId: "non_empty",
              message: "Proceed with {{mode}}",
              payloadKeys: ["mode", "count"],
            },
          },
        ],
      },
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok || compiled.doc.root.type !== "stack") assert.fail("expected compiled stack");
    const snapshot = evaluateUiDocumentRender(compiled.doc, compiled.doc.initialState);
    const [b1, b2, b3] = compiled.doc.root.children as UiButtonNode[];
    assert.ok(b1?.action.kind === "submit" && b2?.action.kind === "submit" && b3?.action.kind === "submit");

    // Strict mode (both option and convenience wrapper) returns "" on blank templates regardless of payloadKeys.
    assert.equal(
      formatUiButtonSubmitMessage(b1.action, snapshot, compiled.doc.initialState, { allowEmptyFallback: false }),
      "",
    );
    assert.equal(formatUiButtonSubmitMessageStrict(b1.action, snapshot, compiled.doc.initialState), "");
    assert.equal(
      formatUiButtonSubmitMessage(b2.action, snapshot, compiled.doc.initialState, { allowEmptyFallback: false }),
      "",
    );
    assert.equal(formatUiButtonSubmitMessageStrict(b2.action, snapshot, compiled.doc.initialState), "");

    // Default compatibility mode preserves legacy fallback behavior.
    assert.equal(
      formatUiButtonSubmitMessage(b1.action, snapshot, compiled.doc.initialState),
      "- mode: sqlite\n- count: 3",
    );
    assert.equal(formatUiButtonSubmitMessage(b2.action, snapshot, compiled.doc.initialState), "blank_no_payload");

    // Non-empty template formats body + payloadKeys identically in strict and default modes.
    const expected = "Proceed with sqlite\n\n- mode: sqlite\n- count: 3";
    assert.equal(formatUiButtonSubmitMessageStrict(b3.action, snapshot, compiled.doc.initialState), expected);
    assert.equal(formatUiButtonSubmitMessage(b3.action, snapshot, compiled.doc.initialState), expected);
  });

  test("Stage 3b (S6): duplicate submit actionId within one suco-ui block is rejected while distinct blocks may reuse the same actionId", () => {
    // 1. Direct sibling duplicate submit actionId in the same block fails cleanly with duplicate_submit_action_id.
    const dupSiblings = compileUiBlock({
      fallbackText: "Fallback for duplicate submit ids",
      root: {
        type: "stack",
        children: [
          {
            type: "button",
            label: "Confirm A",
            action: { kind: "submit", actionId: "confirm", message: "Choose A" },
          },
          {
            type: "button",
            label: "Confirm B",
            action: { kind: "submit", actionId: "confirm", message: "Choose B" },
          },
        ],
      },
    });
    assert.equal(dupSiblings.ok, false);
    if (!dupSiblings.ok) {
      assert.equal(dupSiblings.reason, "duplicate_submit_action_id");
      assert.equal(dupSiblings.fallbackText, "Fallback for duplicate submit ids");
    }

    // 2. Duplicate submit actionId across tabs of the SAME block is also rejected.
    const dupTabs = compileUiBlock({
      initialState: { tab: "a" },
      root: {
        type: "tabs",
        stateKey: "tab",
        items: [
          {
            id: "a",
            label: "Tab A",
            children: [{ type: "button", label: "Go A", action: { kind: "submit", actionId: "go", message: "Go A" } }],
          },
          {
            id: "b",
            label: "Tab B",
            children: [{ type: "button", label: "Go B", action: { kind: "submit", actionId: "go", message: "Go B" } }],
          },
        ],
      },
    });
    assert.equal(dupTabs.ok, false);
    if (!dupTabs.ok) {
      assert.equal(dupTabs.reason, "duplicate_submit_action_id");
    }

    // 3. Distinct actionIds in the same block succeed, and two independent blocks reusing the same actionId both succeed.
    const cardA = JSON.stringify({
      version: 1,
      fallbackText: "Card A",
      root: {
        type: "stack",
        children: [
          { type: "button", label: "Confirm", action: { kind: "submit", actionId: "confirm", message: "Confirm A" } },
          { type: "button", label: "Cancel", action: { kind: "submit", actionId: "cancel", message: "Cancel A" } },
        ],
      },
    });
    const cardB = JSON.stringify({
      version: 1,
      fallbackText: "Card B",
      root: {
        type: "button",
        label: "Confirm B",
        action: { kind: "submit", actionId: "confirm", message: "Confirm B" },
      },
    });
    const precompiled = precompileAssistantUiBlocks(
      `\`\`\`suco-ui\n${cardA}\n\`\`\`\n\n\`\`\`suco-ui\n${cardB}\n\`\`\``,
    );
    assert.equal(precompiled.length, 2);
    assert.equal(precompiled[0]!.result.ok, true);
    assert.equal(precompiled[1]!.result.ok, true);

    // 4. Inbound precompiled wire validator also rejects crafted duplicate submit actionIds.
    const crafted = JSON.parse(JSON.stringify(precompiled[0]!)) as {
      result: { doc: { root: { children: Array<{ action: { actionId: string } }> } } };
    };
    crafted.result.doc.root.children[1]!.action.actionId = "confirm";
    assert.equal(isValidPrecompiledUiEntry(crafted), false);
  });

  test("Stage 4a: compileUiBlock normalizes unambiguous high-frequency model aliases into canonical IR while rejecting invalid inputs and keeping wire guard strict", () => {
    // 1. text.text -> content, badge.text -> label, callout.content -> text, metric numeric value -> string,
    // numeric style.radius/padding -> enum tokens, flowchart edge source/target -> from/to.
    const normalizedInput = {
      version: 1,
      fallbackText: "Normalized alias summary",
      initialState: { env: "prod" },
      root: {
        type: "stack",
        style: { radius: 8, padding: 12 },
        children: [
          { type: "text", text: "Deploy {{env}}" },
          { type: "badge", text: "Live {{env}}", style: { radius: 999, padding: 4 } },
          { type: "callout", tone: "warning", title: "Notice", content: "Check {{env}} quota" },
          { type: "metric", label: "Count", value: 42 },
          { type: "metric", label: "Zero", value: -0 },
          { type: "metric", label: "Delta", value: -12.5 },
          {
            type: "flowchart",
            direction: "LR",
            nodes: [
              { id: "a", label: "API" },
              { id: "b", label: "DB" },
            ],
            edges: [
              { source: "a", target: "b", label: "write" },
              { from: "b", target: "a", label: "ack" },
              { source: "a", to: "b", label: "retry" },
            ],
          },
        ],
      },
    };

    const res = compileUiBlock(normalizedInput);
    assert.equal(res.ok, true);
    if (!res.ok || res.doc.root.type !== "stack") assert.fail("expected compiled stack");

    assert.deepEqual(res.doc.root.style, { radius: "md", padding: "md" });
    const [textNode, badgeNode, calloutNode, metricInt, metricZero, metricFloat, flowNode] = res.doc.root.children;

    assert.equal(textNode?.type, "text");
    if (textNode?.type === "text") {
      assert.equal(textNode.content, "Deploy {{env}}");
      assert.equal(Object.hasOwn(textNode, "text"), false);
    }
    assert.equal(badgeNode?.type, "badge");
    if (badgeNode?.type === "badge") {
      assert.equal(badgeNode.label, "Live {{env}}");
      assert.deepEqual(badgeNode.style, { radius: "full", padding: "sm" });
      assert.equal(Object.hasOwn(badgeNode, "text"), false);
    }
    assert.equal(calloutNode?.type, "callout");
    if (calloutNode?.type === "callout") {
      assert.equal(calloutNode.text, "Check {{env}} quota");
      assert.equal(Object.hasOwn(calloutNode, "content"), false);
    }
    assert.equal(metricInt?.type, "metric");
    if (metricInt?.type === "metric") assert.equal(metricInt.value, "42");
    assert.equal(metricZero?.type, "metric");
    if (metricZero?.type === "metric") assert.equal(metricZero.value, "0");
    assert.equal(metricFloat?.type, "metric");
    if (metricFloat?.type === "metric") assert.equal(metricFloat.value, "-12.5");
    assert.equal(flowNode?.type, "flowchart");
    if (flowNode?.type === "flowchart") {
      assert.deepEqual(flowNode.edges, [
        { from: "a", to: "b", label: "write" },
        { from: "b", to: "a", label: "ack" },
        { from: "a", to: "b", label: "retry" },
      ]);
      for (const edge of flowNode.edges) {
        assert.equal(Object.hasOwn(edge, "source"), false);
        assert.equal(Object.hasOwn(edge, "target"), false);
      }
      assert.equal(flowNode.layout.edges.length, 3);
    }
    assert.ok(res.searchText.includes("Deploy prod"));
    assert.ok(res.searchText.includes("Live prod"));
    assert.ok(res.searchText.includes("Check prod quota"));
    assert.ok(res.searchText.includes("-12.5"));

    // 2. Canonical fields always take precedence when both canonical and alias keys are supplied.
    const precedence = compileUiBlock({
      root: {
        type: "stack",
        children: [
          { type: "text", content: "Canonical text", text: "Ignored alias" },
          { type: "text", content: "", text: "Ignored when empty canonical" },
          { type: "badge", label: "Canonical badge", text: "Ignored alias" },
          { type: "callout", text: "Canonical callout", content: "Ignored alias" },
          {
            type: "flowchart",
            nodes: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
            edges: [{ from: "a", source: "missing", to: "b", target: "missing" }],
          },
        ],
      },
    });
    assert.equal(precedence.ok, true);
    if (!precedence.ok || precedence.doc.root.type !== "stack") assert.fail("expected canonical precedence to compile");
    const [pText, pEmptyText, pBadge, pCallout, pFlow] = precedence.doc.root.children;
    assert.equal(pText?.type === "text" && pText.content, "Canonical text");
    assert.equal(pEmptyText?.type === "text" && pEmptyText.content, "");
    assert.equal(pBadge?.type === "badge" && pBadge.label, "Canonical badge");
    assert.equal(pCallout?.type === "callout" && pCallout.text, "Canonical callout");
    assert.deepEqual(pFlow?.type === "flowchart" ? pFlow.edges : null, [{ from: "a", to: "b" }]);

    // Invalid canonical value does NOT silently fall back to alias.
    const badCanonicalText = compileUiBlock({ root: { type: "text", content: 123, text: "Fallback" } });
    assert.equal(badCanonicalText.ok, false);
    if (!badCanonicalText.ok) assert.equal(badCanonicalText.reason, "invalid_text_content");
    const badCanonicalBadge = compileUiBlock({ root: { type: "badge", label: "", text: "Fallback" } });
    assert.equal(badCanonicalBadge.ok, false);
    if (!badCanonicalBadge.ok) assert.equal(badCanonicalBadge.reason, "invalid_badge_label");
    const badCanonicalCallout = compileUiBlock({ root: { type: "callout", text: "   ", content: "Fallback" } });
    assert.equal(badCanonicalCallout.ok, false);
    if (!badCanonicalCallout.ok) assert.equal(badCanonicalCallout.reason, "invalid_callout_text");

    // 3. Exact quantization boundaries for numeric style.radius and style.padding.
    for (const [inputRadius, expected] of [
      [0, "none"],
      [-0, "none"],
      [0.5, "sm"],
      [4, "sm"],
      [4.1, "md"],
      [8, "md"],
      [8.1, "lg"],
      [12, "lg"],
      [12.1, "xl"],
      [20, "xl"],
      [20.1, "full"],
      [9999, "full"],
      ["none", "none"],
      ["full", "full"],
    ] as const) {
      const r = compileUiBlock({ root: { type: "box", style: { radius: inputRadius } } });
      assert.equal(r.ok, true, `radius=${String(inputRadius)} should compile`);
      if (r.ok && r.doc.root.type === "box") assert.equal(r.doc.root.style?.radius, expected);
    }

    for (const [inputPadding, expected] of [
      [0, "none"],
      [-0, "none"],
      [0.5, "sm"],
      [6, "sm"],
      [6.1, "md"],
      [12, "md"],
      [12.1, "lg"],
      [16, "lg"],
      [128, "lg"],
      ["none", "none"],
      ["lg", "lg"],
    ] as const) {
      const r = compileUiBlock({ root: { type: "box", style: { padding: inputPadding } } });
      assert.equal(r.ok, true, `padding=${String(inputPadding)} should compile`);
      if (r.ok && r.doc.root.type === "box") assert.equal(r.doc.root.style?.padding, expected);
    }

    // 4. Reject invalid / out-of-range / non-finite values across all 7 normalized fields.
    for (const badRadius of [
      -1,
      -0.01,
      9999.1,
      10000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "8px",
      true,
      null,
    ]) {
      const r = compileUiBlock({ root: { type: "box", style: { radius: badRadius } } });
      assert.equal(r.ok, false, `radius=${String(badRadius)} must fail`);
      if (!r.ok) assert.equal(r.reason, "invalid_style_radius");
    }
    for (const badPadding of [
      -1,
      -0.01,
      128.1,
      129,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "12px",
      "xl",
      true,
      null,
    ]) {
      const r = compileUiBlock({ root: { type: "box", style: { padding: badPadding } } });
      assert.equal(r.ok, false, `padding=${String(badPadding)} must fail`);
      if (!r.ok) assert.equal(r.reason, "invalid_style_padding");
    }
    for (const badMetric of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      true,
      false,
      {},
      null,
      undefined,
    ]) {
      const r = compileUiBlock({ root: { type: "metric", label: "M", value: badMetric } });
      assert.equal(r.ok, false, `metric.value=${String(badMetric)} must fail`);
      if (!r.ok) assert.equal(r.reason, "invalid_metric_value");
    }
    for (const [node, expectedReason] of [
      [{ type: "text", text: 42 }, "invalid_text_content"],
      [{ type: "badge", text: "   " }, "invalid_badge_label"],
      [{ type: "badge", text: 42 }, "invalid_badge_label"],
      [{ type: "callout", content: "   " }, "invalid_callout_text"],
      [{ type: "callout", content: 42 }, "invalid_callout_text"],
      [
        {
          type: "flowchart",
          nodes: [{ id: "a", label: "A" }],
          edges: [{ source: "a", target: "missing" }],
        },
        "invalid_flowchart_edge_ref",
      ],
      [
        {
          type: "flowchart",
          nodes: [{ id: "a", label: "A" }],
          edges: [{ source: 123, target: "a" }],
        },
        "invalid_flowchart_edge",
      ],
    ] as const) {
      const r = compileUiBlock({ root: node });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.reason, expectedReason);
    }

    // 5. Wire guard (`isValidPrecompiledUiEntry` / `isValidCompiledUiBlock`) accepts the canonical compiled IR
    // and strictly rejects every non-canonical alias or numeric style/metric form when injected on the wire.
    const precompiled = precompileAssistantUiBlocks(`\`\`\`suco-ui\n${JSON.stringify(normalizedInput)}\n\`\`\``);
    assert.equal(precompiled.length, 1);
    const baseEntry = precompiled[0]!;
    assert.equal(baseEntry.result.ok, true);
    assert.equal(isValidPrecompiledUiEntry(baseEntry), true);

    const cloneEntry = () => JSON.parse(JSON.stringify(baseEntry)) as Record<string, unknown>;
    const mutateAndReject = (label: string, mutator: (doc: Record<string, unknown>) => void) => {
      const copy = cloneEntry();
      mutator((copy.result as Record<string, unknown>).doc as Record<string, unknown>);
      assert.equal(isValidPrecompiledUiEntry(copy), false, `wire guard must reject ${label}`);
    };

    mutateAndReject("numeric style.radius", (doc) => {
      ((doc.root as Record<string, unknown>).style as Record<string, unknown>).radius = 8;
    });
    mutateAndReject("numeric style.padding", (doc) => {
      ((doc.root as Record<string, unknown>).style as Record<string, unknown>).padding = 12;
    });
    mutateAndReject("text.text alias without content", (doc) => {
      const children = (doc.root as { children: Record<string, unknown>[] }).children;
      delete children[0]!.content;
      children[0]!.text = "Deploy {{env}}";
    });
    mutateAndReject("badge.text alias without label", (doc) => {
      const children = (doc.root as { children: Record<string, unknown>[] }).children;
      delete children[1]!.label;
      children[1]!.text = "Live {{env}}";
    });
    mutateAndReject("callout.content alias without text", (doc) => {
      const children = (doc.root as { children: Record<string, unknown>[] }).children;
      delete children[2]!.text;
      children[2]!.content = "Check {{env}} quota";
    });
    mutateAndReject("numeric metric.value", (doc) => {
      const children = (doc.root as { children: Record<string, unknown>[] }).children;
      children[3]!.value = 42;
    });
    mutateAndReject("flowchart edge source/target alias without from/to", (doc) => {
      const children = (doc.root as { children: Record<string, unknown>[] }).children;
      const flow = children[6] as { edges: Record<string, unknown>[] };
      delete flow.edges[0]!.from;
      delete flow.edges[0]!.to;
      flow.edges[0]!.source = "a";
      flow.edges[0]!.target = "b";
    });
  });
});
