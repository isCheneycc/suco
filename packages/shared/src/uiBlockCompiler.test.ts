import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  checkUiChartPlotable,
  compileUiBlock,
  compileUiTemplate,
  countUiChartSeriesPoints,
  estimateCompiledUiBlockBytes,
  estimateUiBlockBytes,
  evaluateUiCondition,
  evaluateUiDocumentRender,
  evaluateUiDocumentScope,
  evaluateUiTemplate,
  extractUiBlockSearchText,
  filterUiChartData,
  fingerprintUiBlockEnvelope,
  fingerprintUiFenceBody,
  interpolateUiTemplate,
  isSafeChartNumber,
  isValidPrecompiledUiEntry,
  MAX_MARKDOWN_CONTAINER_DEPTH,
  precompileAssistantUiBlocks,
  projectAssistantSearchText,
  scanMarkdownFences,
  snapSliderValue,
  UI_BLOCK_CHART_MAX_ABS,
  UI_BLOCK_CHART_MIN_NONZERO_ABS,
  UI_BLOCK_MAX_CHART_POINTS,
  UI_BLOCK_MAX_CHART_SERIES,
  UI_BLOCK_MAX_COMPUTED_KEYS,
  UI_BLOCK_MAX_DEPTH,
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
      assert.equal(isolated.searchText, "H=30 D=N/A O=clip");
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

    // Earlier conditions evaluated before budget ran out are true; later exhausted conditions degrade to false.
    assert.equal(snap.conditions.get("sum(arr, x => x + 0) > 0"), true);
    assert.equal(snap.conditions.get("sum(arr, x => x + 23) > 0"), false);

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
});
