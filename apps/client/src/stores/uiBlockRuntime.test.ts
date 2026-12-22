import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { compileUiBlock } from "@suco/shared";
import { getMemoryGovernorSnapshot, notifyClear, notifyThreadDeleted } from "./memoryGovernor.ts";
import {
  buildPieColorScale,
  buildSinglePointPlotSpec,
  checkUiChartPlotable,
  clampSliderBounds,
  clampSliderValue,
  compileUiBlockCached,
  createInitialUiState,
  createUiBlockCache,
  createUiBlockStateStore,
  filterChartData,
  formatBoundedJsonPreview,
  formatSliderValue,
  formatUiTableCell,
  hashUiBlockContent,
  hashUiBlockInput,
  hexWithAlpha,
  loadUiBlockState,
  resolveChartHeight,
  resolveChartSeriesColor,
  saveUiBlockState,
  snapSliderValue,
  UI_CHART_DEFAULT_HEIGHT,
  UI_CHART_MAX_HEIGHT,
  UI_CHART_MIN_HEIGHT,
  uiBlockStateKey,
  updateUiStateKey,
} from "./uiBlockRuntime.ts";

const SAMPLE_BLOCK = JSON.stringify({
  version: 1,
  title: "Release Metrics",
  initialState: { region: "all", threshold: 50, showDelta: true },
  root: {
    type: "card",
    title: "Q4 Summary",
    children: [
      {
        type: "chart",
        kind: "bar",
        title: "Latency by Region",
        xKey: "label",
        series: [{ key: "ms", label: "P95 (ms)", color: "chart-2" }],
        filterByState: { stateKey: "region", field: "region", allValue: "all" },
        data: [
          { label: "US-East", region: "us", ms: 42 },
          { label: "EU-West", region: "eu", ms: 61 },
          { label: "AP-East", region: "ap", ms: 85 },
        ],
      },
    ],
  },
});

describe("uiBlockRuntime cache, state store & MemoryGovernor", () => {
  test("caches repeated string and structured object compilations, trims under pressure, and clears cleanly", () => {
    const cache = createUiBlockCache({ maxEntries: 4, maxBytes: 128 * 1024 });
    const a = cache.compile(SAMPLE_BLOCK);
    const a2 = cache.compile(SAMPLE_BLOCK);
    assert.equal(a.ok, true);
    assert.strictEqual(a, a2);
    assert.equal(cache.size(), 1);
    assert.ok(cache.estimatedBytes() > 0);

    // Structured ContentBlockEnvelope objects are memoized via WeakMap.
    const env = {
      type: "suco.ui",
      version: 1,
      payload: { version: 1, root: { type: "text", content: "envelope text" } },
      fallbackText: "envelope fallback",
    };
    const e1 = cache.compile(env);
    const e2 = cache.compile(env);
    assert.equal(e1.ok, true);
    assert.strictEqual(e1, e2);

    for (let i = 0; i < 4; i++) {
      cache.compile(JSON.stringify({ version: 1, root: { type: "text", content: `item ${i}` } }));
    }
    assert.equal(cache.size(), 4);

    cache.trim("high");
    assert.ok(cache.size() <= 2);

    cache.trim("critical");
    assert.equal(cache.size(), 0);
    assert.equal(cache.estimatedBytes(), 0);
  });

  test("isolates per-block state by thread + owner + blockIndex + contentHash and evicts via LRU / thread delete (M5)", () => {
    const store = createUiBlockStateStore(3);
    const hash = hashUiBlockContent(SAMPLE_BLOCK);
    const k1 = uiBlockStateKey("t1", "m1", 0, hash);
    const k2 = uiBlockStateKey("t1", "m1", 1, hash);
    const k3 = uiBlockStateKey("t2", "m1", 0, hash);
    const k4 = uiBlockStateKey("t2", "m2", 0, hash);
    assert.notEqual(k1, k2);
    assert.notEqual(k1, k3);

    const doc = { initialState: { tab: "a", count: 1 } };
    store.set(k1, { tab: "b", count: 2 });
    store.set(k2, { tab: "c", count: 3 });
    assert.deepEqual(store.load(k1, doc), { tab: "b", count: 2 });
    assert.deepEqual(store.load(k2, doc), { tab: "c", count: 3 });

    // Adding k3 & k4 past maxEntries (3) evicts the LRU entry (k1 was touched on load -> k2 is older after load(k1)?
    // Wait: load(k2) ran after load(k1), so k1 is oldest -> k1 evicted when k4 arrives).
    store.set(k3, { tab: "x", count: 4 });
    store.set(k4, { tab: "y", count: 5 });
    assert.equal(store.size(), 3);
    assert.equal(store.get(k1), undefined);

    // Deleting thread t2 purges k3 and k4 while keeping t1's k2.
    assert.equal(store.deleteThread("t2"), 2);
    assert.equal(store.size(), 1);
    assert.ok(store.get(k2));

    store.trim("critical");
    assert.equal(store.size(), 0);
  });

  test("registers compiled & state caches with MemoryGovernor and cleans up on notifyThreadDeleted / notifyClear", () => {
    notifyClear();
    const compiled = compileUiBlockCached(SAMPLE_BLOCK);
    assert.equal(compiled.ok, true);

    const stateKey = uiBlockStateKey("thread-alpha", "msg-1", 0, hashUiBlockContent(SAMPLE_BLOCK));
    saveUiBlockState(stateKey, { region: "eu", threshold: 75, showDelta: false });
    assert.equal(loadUiBlockState(stateKey, compiled.doc).region, "eu");

    const before = getMemoryGovernorSnapshot();
    assert.ok((before.caches.find((c) => c.name === "uiBlock.compiled")?.estimatedBytes ?? 0) > 0);
    assert.ok((before.caches.find((c) => c.name === "uiBlock.state")?.estimatedBytes ?? 0) > 0);

    notifyThreadDeleted("thread-alpha");
    assert.equal(loadUiBlockState(stateKey, compiled.doc).region, "all");

    notifyClear();
    const after = getMemoryGovernorSnapshot();
    assert.equal(after.caches.find((c) => c.name === "uiBlock.compiled")?.estimatedBytes, 0);
    assert.equal(after.caches.find((c) => c.name === "uiBlock.state")?.estimatedBytes, 0);
  });

  test("caches compile errors safely without throwing", () => {
    const cache = createUiBlockCache();
    const bad = cache.compile("{not valid json");
    const bad2 = cache.compile("{not valid json");
    assert.equal(bad.ok, false);
    assert.strictEqual(bad, bad2);
  });

  test("R2-M4: object compilations share the same bounded byte LRU (maxEntries: 2 across 12 objects -> size <= 2) and bounded JSON preview stops early", () => {
    const cache = createUiBlockCache({ maxEntries: 2, maxBytes: 128 * 1024 });
    const envelopes = Array.from({ length: 12 }, (_, i) => ({
      type: "suco.ui",
      version: 1,
      payload: { version: 1, root: { type: "text", content: `object block ${i}` } },
      fallbackText: `fallback ${i}`,
    }));
    for (const env of envelopes) {
      const res = cache.compile(env);
      assert.equal(res.ok, true);
    }
    assert.ok(cache.size() <= 2, `expected LRU cache size <= 2, got ${cache.size()}`);
    assert.ok(cache.estimatedBytes() > 0);
    // Repeated lookup of the most recently compiled object hits the LRU cache.
    assert.strictEqual(cache.compile(envelopes[11]!), cache.compile(envelopes[11]!));

    cache.clear();
    assert.equal(cache.size(), 0);
    assert.equal(cache.estimatedBytes(), 0);

    // Bounded preview truncates huge nested objects cleanly at maxChars without building a multi-MB string.
    const huge = {
      type: "vendor.big",
      version: 1,
      payload: { data: Array.from({ length: 10_000 }, (_, i) => `entry-${i}-payload`) },
      fallbackText: "big",
    };
    const preview = formatBoundedJsonPreview(huge, 256);
    assert.ok(preview.endsWith("\n…"));
    assert.ok(preview.length <= 258);
    assert.ok(preview.startsWith('{"type":"vendor.big"'));

    // Streaming zero-alloc hash is deterministic and distinct across different payloads.
    const h1 = hashUiBlockInput(envelopes[0]);
    const h1Repeat = hashUiBlockInput(envelopes[0]);
    const h2 = hashUiBlockInput(envelopes[1]);
    assert.equal(h1, h1Repeat);
    assert.notEqual(h1, h2);
  });

  test("R3-M1: raw string keys and structured object keys use disjoint cache namespaces (no obj:1 collision)", () => {
    const validObj = {
      type: "suco.ui",
      version: 1,
      fallbackText: "from first message",
      payload: {
        version: 1,
        root: { type: "text", content: "from first message" },
      },
    };

    // Order A: structured object first (gets obj:1), then raw string "obj:1" must NOT hit object entry.
    const cacheA = createUiBlockCache();
    const objResA = cacheA.compile(validObj);
    assert.equal(objResA.ok, true);
    const strResA = cacheA.compile("obj:1");
    assert.equal(strResA.ok, false);
    assert.equal(cacheA.has("obj:1"), true);

    // Order B: raw string "obj:1" first, then structured object must NOT hit string's invalid_json entry.
    const cacheB = createUiBlockCache();
    const strResB = cacheB.compile("obj:1");
    assert.equal(strResB.ok, false);
    const objResB = cacheB.compile(validObj);
    assert.equal(objResB.ok, true);
    if (objResB.ok) assert.ok(objResB.searchText.includes("from first message"));
  });
});

describe("uiBlockRuntime state, slider (M12), chart plotability (M1/S2), pie scale (M11), color, and table helpers", () => {
  test("createInitialUiState isolates mutations and updateUiStateKey guards unsafe keys & NaN", () => {
    const compiled = compileUiBlock(SAMPLE_BLOCK);
    assert.equal(compiled.ok, true);
    const state = createInitialUiState(compiled.doc);
    assert.deepEqual(state, { region: "all", threshold: 50, showDelta: true });

    const next = updateUiStateKey(state, "region", "eu");
    assert.equal(next.region, "eu");
    assert.equal(state.region, "all");
    assert.equal(compiled.doc.initialState.region, "all");

    assert.strictEqual(updateUiStateKey(next, "region", "eu"), next);
    assert.strictEqual(updateUiStateKey(next, "__proto__", "bad"), next);
    assert.strictEqual(updateUiStateKey(next, "constructor", "bad"), next);
    assert.strictEqual(updateUiStateKey(next, "threshold", Number.NaN), next);
    assert.strictEqual(updateUiStateKey(next, "threshold", Number.POSITIVE_INFINITY), next);
  });

  test("M12: snapSliderValue keeps max reachable for non-divisible step, and clampSliderBounds avoids re-snapping", () => {
    assert.equal(snapSliderValue(10, 0, 10, 3), 10);
    assert.equal(clampSliderValue(9.8, 0, 10, 3), 10);
    assert.equal(clampSliderValue(0.30000000000000004, 0, 1, 0.1), 0.3);
    assert.equal(clampSliderValue(-10, 0, 100, 5), 0);
    assert.equal(clampSliderValue(150, 0, 100, 5), 100);
    assert.equal(clampSliderValue(Number.NaN, 10, 20, 1), 10);

    // clampSliderBounds keeps NSH-snapped in-range values verbatim without re-snapping.
    assert.equal(clampSliderBounds(9.5, 0, 10), 9.5);
    assert.equal(clampSliderBounds(10, 0, 10), 10);
    assert.equal(clampSliderBounds(-5, 0, 10), 0);
    assert.equal(clampSliderBounds(99, 0, 10), 10);
    assert.equal(clampSliderBounds(Number.NaN, 2, 10), 2);

    assert.equal(formatSliderValue(42, "%"), "42%");
    assert.equal(formatSliderValue(2.5, "×"), "2.5×");
    assert.equal(formatSliderValue(120, "ms"), "120 ms");
    assert.equal(formatSliderValue(7), "7");
  });

  test("M1 + S2: filterChartData, checkUiChartPlotable, and buildSinglePointPlotSpec guard <Plot> safety", () => {
    const lineChart = {
      kind: "line" as const,
      series: [{ key: "ms", label: "Latency" }],
      filterByState: { stateKey: "region", field: "region", allValue: "all" },
      data: [
        { label: "US-1", region: "us", ms: 42 },
        { label: "US-2", region: "us", ms: 58 },
        { label: "EU-1", region: "eu", ms: 61 },
      ],
    };

    const allRows = filterChartData(lineChart, { region: "all" });
    assert.deepEqual(checkUiChartPlotable(lineChart, allRows), { plotable: true });

    // Filtering down to 1 point flags insufficient_points for <Line>/<Area> and builds a safe <Dot> domain.
    const euRows = filterChartData(lineChart, { region: "eu" });
    assert.deepEqual(checkUiChartPlotable(lineChart, euRows), { plotable: false, reason: "insufficient_points" });
    const single = buildSinglePointPlotSpec(lineChart, euRows);
    assert.ok(single);
    assert.equal(single.row.ms, 61);
    assert.equal(single.domain[0], 0);
    assert.ok(single.domain[1] > 61);

    // Single zero point gets safe [0, 1] domain; negative gets padded negative-to-0; empty returns null.
    const zeroSingle = buildSinglePointPlotSpec(lineChart, [{ label: "Z", ms: 0 }]);
    assert.deepEqual(zeroSingle?.domain, [0, 1]);
    const negSingle = buildSinglePointPlotSpec(lineChart, [{ label: "N", ms: -40 }]);
    assert.deepEqual(negSingle?.domain, [-50, 0]);
    assert.equal(buildSinglePointPlotSpec(lineChart, []), null);

    // R2-S2: sparse multi-series line chart reports `singlePointSeries` for series with only 1 valid point.
    const sparseData: readonly Readonly<Record<string, string | number>>[] = [
      { label: "D1", full: 10, sparse: 25 },
      { label: "D2", full: 20 },
      { label: "D3", full: 30 },
    ];
    const sparseChart = {
      kind: "line" as const,
      series: [
        { key: "full", label: "Full" },
        { key: "sparse", label: "Sparse" },
      ],
      data: sparseData,
    };
    const sparseCheck = checkUiChartPlotable(sparseChart, sparseData);
    assert.equal(sparseCheck.plotable, true);
    if (sparseCheck.plotable) {
      assert.deepEqual(sparseCheck.singlePointSeries, ["sparse"]);
    }
  });

  test("M11: buildPieColorScale keeps stable category-to-color mapping across duplicates and filtering", () => {
    const fullData = [
      { seg: "APAC", v: 10 },
      { seg: "EMEA", v: 20 },
      { seg: "APAC", v: 5 },
      { seg: "US", v: 30 },
    ];
    const scale = buildPieColorScale(fullData, "seg", ["#a", "#b", "#c"]);
    assert.deepEqual(scale.domain, ["APAC", "EMEA", "US"]);
    assert.deepEqual(scale.range, ["#a", "#b", "#c"]);
    assert.equal(scale.colorOf("EMEA"), "#b");
    assert.equal(scale.colorOf("US"), "#c");
    assert.equal(scale.colorOf("APAC"), "#a");
  });

  test("resolveChartSeriesColor, hexWithAlpha, resolveChartHeight, and formatUiTableCell handle edge cases", () => {
    const palette = ["#111111", "#222222", "#333333"];
    const tokens = { "chart-2": "#0271e3ff", primary: "#e76b35ff" };

    assert.equal(resolveChartSeriesColor("#abcdef", 0, palette, tokens), "#abcdef");
    assert.equal(resolveChartSeriesColor("chart-2", 0, palette, tokens), "#0271e3ff");
    assert.equal(resolveChartSeriesColor("primary", 1, palette, tokens), "#e76b35ff");
    assert.equal(resolveChartSeriesColor("unknown-token", 1, palette, tokens), "#222222");
    assert.equal(resolveChartSeriesColor(undefined, 4, palette, tokens), "#222222");

    assert.equal(hexWithAlpha("#e76b35", 0.2), "#e76b3533");
    assert.equal(hexWithAlpha("#0271e3ff", 0.5), "#0271e380");
    assert.equal(hexWithAlpha("#abc", 1), "#aabbccff");

    assert.equal(resolveChartHeight(undefined), UI_CHART_DEFAULT_HEIGHT);
    assert.equal(resolveChartHeight(40), UI_CHART_MIN_HEIGHT);
    assert.equal(resolveChartHeight(999), UI_CHART_MAX_HEIGHT);
    assert.equal(resolveChartHeight(260), 260);

    assert.equal(formatUiTableCell(null), "—");
    assert.equal(formatUiTableCell(true), "true");
    assert.equal(formatUiTableCell(false), "false");
    assert.equal(formatUiTableCell(42.5), "42.5");
    assert.equal(formatUiTableCell("ok"), "ok");
  });
});
