import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  compileUiBlock,
  layoutUiFlowchart,
  precompileAssistantUiBlocks,
  precompileStreamingAssistantUiBlocks,
  type UiArcChartNode,
  type UiButtonNode,
  type UiCanvasNode,
  type UiFlowchartNode,
  type UiProgressNode,
  type UiSankeyChartNode,
  type UiStyleOverride,
  type UiTabularChartNode,
  type UiTreemapChartNode,
} from "@suco/shared";
import { createLiveUiStore, isVerifiedLiveUiEntry } from "./liveUi.ts";
import { getMemoryGovernorSnapshot, notifyClear, notifyThreadDeleted } from "./memoryGovernor.ts";
import {
  applyUiButtonStateUpdates,
  buildPieColorScale,
  buildSankeyPlotData,
  buildSinglePointPlotSpec,
  buildTreemapPlotSpec,
  checkUiChartPlotable,
  clampCanvasDimensions,
  clampCanvasOpacity,
  clampCanvasStrokeWidth,
  clampFlowchartCanvasSize,
  clampFlowchartLabelBox,
  clampFlowchartNodeRect,
  clampFlowchartPoint,
  clampSliderBounds,
  clampSliderValue,
  compileUiBlockCached,
  computeCanvasOpenChevron,
  computeChildEffectiveOpacity,
  computeFlowchartArrowTipGap,
  computeFlowchartArrowTriangle,
  computeFlowchartOpenChevron,
  computeRadarMetrics,
  computeRadarSpokeLabels,
  computeUiPercent,
  createInitialUiState,
  createUiBlockCache,
  createUiBlockStateStore,
  cssColorToHex,
  degToRad,
  deleteUiBlockState,
  evaluateUiDisabled,
  evaluateUiRenderSnapshot,
  evaluateUiScope,
  evaluateUiVisible,
  filterChartData,
  filterCompatibleTouchedKeys,
  FLOWCHART_ARROW_TIP_GAP,
  FLOWCHART_CHEVRON_SIZE,
  formatBoundedJsonPreview,
  formatCompactChartNumber,
  formatFileRefDisplay,
  formatSliderValue,
  formatUiButtonSubmitMessage,
  formatUiDefaultPercent,
  formatUiTableCell,
  formatUiText,
  hasDynamicCanvasSpecs,
  hasDynamicFlowchartEdgeLabels,
  hashUiBlockContent,
  hashUiBlockInput,
  hexWithAlpha,
  insetFlowchartArrowTip,
  isInteractiveOpacityAllowed,
  isLinearGradientColor,
  loadUiBlockState,
  loadUiBlockStateSnapshot,
  loadUiBlockTouchedKeys,
  readUiRenderedText,
  reconcileUiBlockState,
  reconcileUiBlockStateSnapshot,
  resolveArcGaugeMetrics,
  resolveCanvasNumeric,
  resolveChartHeight,
  resolveChartSeriesColor,
  resolveFlowchartEdgeLabelPlacement,
  resolvePrecompiledUiResult,
  resolveProgressPercent,
  resolveSankeyLayoutParams,
  resolveSankeyNodeFillClass,
  resolveStreamingPartialUiResult,
  resolveUiColorForClient,
  resolveUiFallbackDisplayText,
  resolveUiFenceRenderMode,
  resolveUiStyleProps,
  saveUiBlockState,
  snapSliderValue,
  trimCanvasPolylineForArrowEnd,
  trimCanvasSegmentForArrows,
  trimPolylineForArrowhead,
  trimPolylineForOpenChevron,
  truncateCanvasLabelText,
  UI_CANVAS_MAX_COORD,
  UI_CANVAS_MAX_HEIGHT,
  UI_CANVAS_MAX_WIDTH,
  UI_CANVAS_MIN_HEIGHT,
  UI_CANVAS_MIN_WIDTH,
  UI_CHART_DEFAULT_HEIGHT,
  UI_CHART_MAX_HEIGHT,
  UI_CHART_MIN_HEIGHT,
  UI_FLOWCHART_MAX_CANVAS_HEIGHT,
  UI_FLOWCHART_MAX_CANVAS_WIDTH,
  UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY,
  UI_INTERACTIVE_NODE_TYPES,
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

function compileChoiceDoc(ids: readonly [string, string]) {
  const res = compileUiBlock({
    version: 1,
    initialState: { pick: ids[0] },
    root: {
      type: "choice",
      stateKey: "pick",
      options: [
        { id: ids[0], label: ids[0].toUpperCase() },
        { id: ids[1], label: ids[1].toUpperCase() },
      ],
    },
  });
  assert.equal(res.ok, true);
  if (!res.ok) throw new Error("unreachable");
  return res.doc;
}

function compileSliderChoiceDoc(ids: readonly [string, string], max: number) {
  const res = compileUiBlock({
    version: 1,
    initialState: { limit: 2, pick: ids[0] },
    root: {
      type: "stack",
      children: [
        { type: "slider", stateKey: "limit", label: "Limit", min: 0, max, step: 2 },
        {
          type: "choice",
          stateKey: "pick",
          options: [
            { id: ids[0], label: ids[0] },
            { id: ids[1], label: ids[1] },
          ],
        },
      ],
    },
  });
  assert.equal(res.ok, true);
  if (!res.ok) throw new Error("unreachable");
  return res.doc;
}

describe("uiBlockRuntime precompiledUi resolution (M6), cache, stable state store (S1/S2) & MemoryGovernor", () => {
  test("Stage 1.2b (M6): resolvePrecompiledUiResult verifies rawHash parity for fence & block and falls back on fence misalignment or tampering", () => {
    const brokenFenceBody = "{broken json";
    const markdown = `Intro\n\n\`\`\`suco-ui\n${SAMPLE_BLOCK}\n\`\`\`\n\n\`\`\`suco-ui\n${brokenFenceBody}\n\`\`\``;
    const structuredBlocks = [
      {
        type: "vendor.other",
        version: 1,
        payload: { raw: 1 },
        fallbackText: "vendor fallback",
      },
      {
        type: "suco.ui",
        version: 1,
        payload: {
          version: 1,
          initialState: { n: 4 },
          computed: { doubled: "n * 2" },
          root: { type: "metric", label: "Doubled", value: "{{doubled}}" },
        },
        fallbackText: "Doubled 8",
      },
    ];

    const precompiled = precompileAssistantUiBlocks(markdown, structuredBlocks);
    assert.equal(precompiled.length, 3);

    // Valid fence #0 (ok: true) and fence #1 (ok: false precompiled error) both hit cleanly when raw input matches.
    const fence0 = resolvePrecompiledUiResult(precompiled, "fence", 0, SAMPLE_BLOCK);
    assert.ok(fence0 && fence0.ok);
    assert.equal(fence0.doc.title, "Release Metrics");

    const fence1 = resolvePrecompiledUiResult(precompiled, "fence", 1, brokenFenceBody);
    assert.ok(fence1 && !fence1.ok);
    assert.equal(fence1.reason, "invalid_json");

    // Structured block keeps original array index 1 (skipping index 0 vendor block) and matches canonical envelope hash.
    assert.equal(resolvePrecompiledUiResult(precompiled, "block", 0, structuredBlocks[0]), null);
    const block1 = resolvePrecompiledUiResult(precompiled, "block", 1, structuredBlocks[1]);
    assert.ok(block1 && block1.ok);
    assert.equal(block1.doc.computedOrder?.[0], "doubled");

    // M6 fence misalignment regression: if client parsed a different fence at index 0 (e.g. entity-escaped suco&#45;ui
    // shifted indices relative to Host), rawHash mismatch rejects the misaligned entry so caller falls back locally!
    const shiftedFenceA = JSON.stringify({
      version: 1,
      title: "Fence A (Shifted)",
      root: { type: "text", content: "Actual Fence A body" },
    });
    assert.equal(resolvePrecompiledUiResult(precompiled, "fence", 0, shiftedFenceA), null);
    const fallbackA = compileUiBlockCached(shiftedFenceA);
    assert.ok(fallbackA.ok && fallbackA.doc.title === "Fence A (Shifted)");

    // Structured block payload drift rejects stale precompiled entry.
    const mutatedBlock = {
      ...structuredBlocks[1]!,
      payload: {
        version: 1,
        initialState: { n: 9 },
        computed: { doubled: "n * 2" },
        root: { type: "metric", label: "Doubled", value: "{{doubled}}" },
      },
    };
    assert.equal(resolvePrecompiledUiResult(precompiled, "block", 1, mutatedBlock), null);

    // Missing, type-mismatched, or out-of-range lookups return null.
    assert.equal(resolvePrecompiledUiResult(undefined, "fence", 0, SAMPLE_BLOCK), null);
    assert.equal(resolvePrecompiledUiResult([], "fence", 0, SAMPLE_BLOCK), null);
    assert.equal(resolvePrecompiledUiResult(precompiled, "fence", 2, SAMPLE_BLOCK), null);
    assert.equal(resolvePrecompiledUiResult(precompiled, "fence", -1, SAMPLE_BLOCK), null);
    assert.equal(resolvePrecompiledUiResult(precompiled, "fence", 1.5, SAMPLE_BLOCK), null);
    assert.equal(resolvePrecompiledUiResult(precompiled, "fence", 0, structuredBlocks[1]), null);
    assert.equal(resolvePrecompiledUiResult(precompiled, "block", 1, SAMPLE_BLOCK), null);

    // Tampering with AST/nodeCount/rawHash/forbidden keys causes rejection -> null fallback.
    const tamperedHash = structuredClone(precompiled);
    (tamperedHash[0] as { rawHash: string }).rawHash = "f:0:0000000000000000";
    assert.equal(resolvePrecompiledUiResult(tamperedHash, "fence", 0, SAMPLE_BLOCK), null);

    const missingHash = [{ source: "fence", index: 0, result: precompiled[0]!.result }];
    assert.equal(resolvePrecompiledUiResult(missingHash, "fence", 0, SAMPLE_BLOCK), null);

    const tamperedNodeCount = structuredClone(precompiled);
    if (tamperedNodeCount[0]!.result.ok) {
      (tamperedNodeCount[0]!.result.doc as { nodeCount: number }).nodeCount = 99;
    }
    assert.equal(resolvePrecompiledUiResult(tamperedNodeCount, "fence", 0, SAMPLE_BLOCK), null);

    const tamperedExpr = structuredClone(precompiled);
    if (tamperedExpr[2]!.result.ok && tamperedExpr[2]!.result.doc.computed?.doubled) {
      (tamperedExpr[2]!.result.doc.computed.doubled as { ast: unknown }).ast = {
        type: "call",
        callee: "eval",
        args: [],
      };
    }
    assert.equal(resolvePrecompiledUiResult(tamperedExpr, "block", 1, structuredBlocks[1]), null);

    const tamperedProto = [
      Object.defineProperty(
        { source: "fence", index: 0, rawHash: precompiled[0]!.rawHash, result: precompiled[0]!.result },
        "__proto__",
        { value: {}, enumerable: true },
      ),
    ];
    assert.equal(resolvePrecompiledUiResult(tamperedProto, "fence", 0, SAMPLE_BLOCK), null);
  });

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

  test("Stage 1.2: stable state key anchors by (threadId, itemId, source, blockIndex), preserves user edits across content updates, and cleans up by exact thread prefix", () => {
    const store = createUiBlockStateStore(4);
    const kFence0 = uiBlockStateKey("t1", "m1", "fence", 0);
    const kFence1 = uiBlockStateKey("t1", "m1", "fence", 1);
    const kBlock0 = uiBlockStateKey("t1", "m1", "block", 0);
    const kThread10 = uiBlockStateKey("t10", "m1", "fence", 0);
    const kOtherThread = uiBlockStateKey("t2", "m1", "fence", 0);
    assert.ok(kFence0 && kFence1 && kBlock0 && kThread10 && kOtherThread);

    // Fence #0 and block #0 never collide; same thread+item+source+index stays identical across content changes.
    assert.notEqual(kFence0, kFence1);
    assert.notEqual(kFence0, kBlock0);
    assert.notEqual(kFence0, kThread10);
    assert.equal(kFence0, uiBlockStateKey("t1", "m1", "fence", 0));

    // User adjusts slider `threshold` from 50 -> 80 (touched = {"threshold"}), leaving `region` untouched.
    const v1Doc = { initialState: { region: "all", threshold: 50, legacyFlag: true } };
    store.set(kFence0, { region: "all", threshold: 80, legacyFlag: true }, new Set(["threshold"]));
    assert.deepEqual(store.load(kFence0, v1Doc), { region: "all", threshold: 80, legacyFlag: true });

    // Streaming/incremental update changes default `region` ("all" -> "eu"), default `threshold` (50 -> 60),
    // drops `legacyFlag`, and adds `mode: "fast"`. User's dragged `threshold: 80` MUST survive!
    const v2Doc = { initialState: { region: "eu", threshold: 60, mode: "fast" } };
    const snap = store.loadSnapshot(kFence0, v2Doc);
    assert.deepEqual(snap.state, { region: "eu", threshold: 80, mode: "fast" });
    assert.deepEqual([...snap.touched], ["threshold"]);

    // Legacy save without `touched` preserves all type-compatible keys while cleaning removed/retyped keys.
    store.set(kBlock0, { tab: "details", count: 9, stale: "gone", flipped: "text" });
    assert.deepEqual(store.load(kBlock0, { initialState: { tab: "summary", count: 1, flipped: 42, added: true } }), {
      tab: "details",
      count: 9,
      flipped: 42,
      added: true,
    });

    store.set(kThread10, { x: 1 }, new Set(["x"]));
    store.set(kOtherThread, { y: 2 }, new Set(["y"]));
    assert.equal(store.size(), 4);

    // Deleting thread "t1" MUST NOT match "t10"!
    assert.equal(store.deleteThread("t1"), 2);
    assert.equal(store.size(), 2);
    assert.equal(store.get(kFence0), undefined);
    assert.equal(store.get(kBlock0), undefined);
    assert.deepEqual(store.get(kThread10), { x: 1 });
    assert.deepEqual(store.get(kOtherThread), { y: 2 });

    // Reset with liveThreadIds keeps only live threads.
    store.reset(new Set(["t10"]));
    assert.equal(store.size(), 1);
    assert.deepEqual(store.get(kThread10), { x: 1 });
    assert.equal(store.get(kOtherThread), undefined);

    store.trim("critical");
    assert.equal(store.size(), 0);
  });

  test("Stage 1.2b (S2): anonymous identity returns null key and never reads or writes the shared state cache", () => {
    assert.equal(uiBlockStateKey(undefined, "m1", "fence", 0), null);
    assert.equal(uiBlockStateKey("t1", undefined, "fence", 0), null);
    assert.equal(uiBlockStateKey("", "m1", "fence", 0), null);
    assert.equal(uiBlockStateKey("t1", "", "block", 0), null);
    assert.equal(uiBlockStateKey("   ", "m1", "fence", 0), null);
    assert.equal(uiBlockStateKey("t1", "   ", "fence", 0), null);
    assert.equal(uiBlockStateKey("t1\0bad", "m1", "fence", 0), null);
    assert.equal(uiBlockStateKey("t1", "m1\0bad", "fence", 0), null);

    const store = createUiBlockStateStore(8);
    const doc = { initialState: { tab: "a", n: 5 } };
    const anonymousLegacyKey = ["", "", "fence", "0"].join("\0");
    const blankOwnerKey = ["t1", "", "fence", "0"].join("\0");

    // Anonymous `null` and malformed `"\u0000\u0000fence\u00000"` keys MUST be completely ignored by the shared store.
    store.set(null, { tab: "b", n: 9 }, new Set(["tab", "n"]));
    store.set(anonymousLegacyKey, { tab: "b", n: 9 }, new Set(["tab", "n"]));
    store.set(blankOwnerKey, { tab: "b", n: 9 }, new Set(["tab", "n"]));
    assert.equal(store.size(), 0);
    assert.equal(store.estimatedBytes(), 0);
    assert.equal(store.get(null), undefined);
    assert.equal(store.get(anonymousLegacyKey), undefined);
    assert.deepEqual(store.load(null, doc), { tab: "a", n: 5 });
    assert.deepEqual(store.load(anonymousLegacyKey, doc), { tab: "a", n: 5 });
    assert.equal(store.delete(null), false);
    assert.equal(store.delete(anonymousLegacyKey), false);

    // Default global store also refuses anonymous writes cleanly.
    notifyClear();
    saveUiBlockState(null, { tab: "b", n: 9 }, new Set(["tab"]));
    assert.equal(getMemoryGovernorSnapshot().caches.find((c) => c.name === "uiBlock.state")?.estimatedBytes, 0);
    assert.deepEqual(loadUiBlockState(null, doc), { tab: "a", n: 5 });
    assert.equal(loadUiBlockTouchedKeys(null), undefined);
    assert.equal(deleteUiBlockState(null), false);
  });

  test("Stage 1.2b (S1): reconcileUiBlockState normalizes slider bounds/step and resets removed choice/tabs IDs while pruning stale touched keys", () => {
    const newCompiled = compileUiBlock({
      version: 1,
      initialState: {
        limit: 4,
        level: 2,
        region: "us",
        activeTab: "overview",
      },
      computed: {
        doubledLimit: "limit * 2",
      },
      root: {
        type: "stack",
        direction: "vertical",
        gap: "md",
        children: [
          { type: "slider", stateKey: "limit", label: "Limit", min: 0, max: 10, step: 2 },
          { type: "slider", stateKey: "level", label: "Level", min: 0, max: 10, step: 2 },
          {
            type: "choice",
            stateKey: "region",
            label: "Region",
            options: [
              { id: "us", label: "US" },
              { id: "eu", label: "EU" },
            ],
          },
          {
            type: "tabs",
            stateKey: "activeTab",
            items: [
              {
                id: "overview",
                label: "Overview",
                children: [{ type: "metric", label: "Doubled", value: "{{doubledLimit}}" }],
              },
              {
                id: "details",
                label: "Details",
                children: [{ type: "text", content: "Details" }],
              },
            ],
          },
        ],
      },
    });
    assert.equal(newCompiled.ok, true);
    const { doc } = newCompiled;

    // User previously set:
    // - limit = 90 (exceeds new [0..10, step 2] -> must clamp to 10!)
    // - level = 5 (off-step for [0..10, step 2] -> must snap to 6!)
    // - region = "ap" (removed from choice options -> must fall back to "us" AND clear touched!)
    // - activeTab = "legacy" (removed from tabs -> must fall back to "overview" AND clear touched!)
    const prevSaved = { limit: 90, level: 5, region: "ap", activeTab: "legacy" };
    const prevTouched = new Set(["limit", "level", "region", "activeTab"]);

    // 1. Direct incremental update path (`reconcileUiBlockStateSnapshot`).
    const incSnap = reconcileUiBlockStateSnapshot(prevSaved, doc, prevTouched);
    assert.deepEqual(incSnap.state, {
      limit: 10,
      level: 6,
      region: "us",
      activeTab: "overview",
    });
    assert.deepEqual([...incSnap.touched].toSorted(), ["level", "limit"]);

    // Computed & rendered templates MUST observe normalized `limit = 10` (doubled = 20), NEVER `90` (180)!
    const renderSnap = evaluateUiRenderSnapshot(doc, incSnap.state);
    assert.equal(renderSnap.scope.limit, 10);
    assert.equal(renderSnap.scope.doubledLimit, 20);
    assert.equal(readUiRenderedText(renderSnap, "{{doubledLimit}}"), "20");

    // 2. Mount recovery path (`store.loadSnapshot`) uses the exact same normalization logic and syncs back to LRU.
    const store = createUiBlockStateStore(4);
    const key = uiBlockStateKey("t1", "m1", "fence", 0)!;
    store.set(key, prevSaved, prevTouched);
    const mountSnap = store.loadSnapshot(key, doc);
    assert.deepEqual(mountSnap.state, incSnap.state);
    assert.deepEqual([...mountSnap.touched].toSorted(), ["level", "limit"]);
    assert.deepEqual(store.get(key), incSnap.state);
    assert.deepEqual([...(store.getTouched(key) ?? [])].toSorted(), ["level", "limit"]);

    // 3. Valid retained choice/tab IDs (`region = "eu"`, `activeTab = "details"`) stay preserved & touched.
    const validSnap = reconcileUiBlockStateSnapshot(
      { limit: 8, level: 4, region: "eu", activeTab: "details" },
      doc,
      new Set(["region", "activeTab"]),
    );
    assert.deepEqual(validSnap.state, { limit: 4, level: 2, region: "eu", activeTab: "details" });
    assert.deepEqual([...validSnap.touched].toSorted(), ["activeTab", "region"]);

    // 4. Pure helper overloads with optional `doc` stay in sync.
    assert.deepEqual(reconcileUiBlockState(prevSaved, doc.initialState, prevTouched, doc), incSnap.state);
    assert.deepEqual([...filterCompatibleTouchedKeys(prevTouched, prevSaved, doc.initialState, doc)].toSorted(), [
      "level",
      "limit",
    ]);
  });

  test("SF-1: loadSnapshot syncs normalized state back to LRU and deletes emptied entries so stale values never resurrect", () => {
    const docAB = compileChoiceDoc(["a", "b"]);
    const docCD = compileChoiceDoc(["c", "d"]);
    const store = createUiBlockStateStore(8);
    const key = uiBlockStateKey("t1", "m1", "fence", 0)!;

    // 0. Loading an untouched doc never populates the LRU cache.
    const untouched = store.loadSnapshot(key, docAB);
    assert.deepEqual(untouched.state, { pick: "a" });
    assert.equal(untouched.touched.size, 0);
    assert.equal(store.size(), 0);

    // 1. User selects "b" -> persisted in LRU.
    store.set(key, { pick: "b" }, new Set(["pick"]));
    assert.equal(store.size(), 1);

    // 2. Document updates to only offer ["c", "d"] -> resets to "c", clears touched, and deletes the stale LRU entry.
    const cdSnap = store.loadSnapshot(key, docCD);
    assert.deepEqual(cdSnap.state, { pick: "c" });
    assert.equal(cdSnap.touched.size, 0);
    assert.equal(store.size(), 0);
    assert.equal(store.get(key), undefined);
    assert.equal(store.getTouched(key), undefined);

    // 3. Document later offers ["a", "b"] again -> old "b" MUST NOT resurrect, and untouched doc stays uncached.
    const abAgain = store.loadSnapshot(key, docAB);
    assert.deepEqual(abAgain.state, { pick: "a" });
    assert.equal(abAgain.touched.size, 0);
    assert.equal(store.size(), 0);

    // 4. Partial pruning writes normalized state + trimmed touched back to LRU, preventing dropped keys from resurrecting.
    const comboAB = compileSliderChoiceDoc(["a", "b"], 100);
    const comboCD = compileSliderChoiceDoc(["c", "d"], 10);
    store.set(key, { limit: 90, pick: "b" }, new Set(["limit", "pick"]));

    const partialSnap = store.loadSnapshot(key, comboCD);
    assert.deepEqual(partialSnap.state, { limit: 10, pick: "c" });
    assert.deepEqual([...partialSnap.touched], ["limit"]);
    // Mutating the returned touched set must not corrupt the cached copy.
    partialSnap.touched.add("pick");
    assert.deepEqual([...(store.getTouched(key) ?? [])], ["limit"]);
    assert.deepEqual(store.get(key), { limit: 10, pick: "c" });

    // Loading comboAB next retains normalized `limit: 10` but does NOT resurrect stale `pick: "b"`.
    const afterPartial = store.loadSnapshot(key, comboAB);
    assert.deepEqual(afterPartial.state, { limit: 10, pick: "a" });
    assert.deepEqual([...afterPartial.touched], ["limit"]);
  });

  test("reconcileUiBlockState and filterCompatibleTouchedKeys handle type changes, removals, additions, and unsafe keys", () => {
    const saved = {
      slider: 72,
      tab: "perf",
      removed: "old",
      retyped: "was-string",
      nanNum: Number.NaN,
    };
    const nextInitial = {
      slider: 50,
      tab: "overview",
      retyped: 100,
      added: false,
    };

    // With explicit touched set: touched compatible key (`slider`) kept, untouched (`tab`) adopts new default,
    // type-changed (`retyped`) resets, removed (`removed`) dropped, new (`added`) seeded.
    const touched = new Set(["slider", "removed", "retyped", "__proto__"]);
    assert.deepEqual(reconcileUiBlockState(saved, nextInitial, touched), {
      slider: 72,
      tab: "overview",
      retyped: 100,
      added: false,
    });
    assert.deepEqual([...filterCompatibleTouchedKeys(touched, saved, nextInitial)], ["slider"]);

    // Without touched set: all compatible saved keys kept.
    assert.deepEqual(reconcileUiBlockState(saved, nextInitial), {
      slider: 72,
      tab: "perf",
      retyped: 100,
      added: false,
    });

    // Undefined saved state seeds straight from initialState.
    assert.deepEqual(reconcileUiBlockState(undefined, nextInitial, new Set(["slider"])), nextInitial);
  });

  test("registers compiled & state caches (including touchedKeys) with MemoryGovernor and cleans up on notifyThreadDeleted / notifyClear", () => {
    notifyClear();
    const compiled = compileUiBlockCached(SAMPLE_BLOCK);
    assert.equal(compiled.ok, true);

    const stateKey = uiBlockStateKey("thread-alpha", "msg-1", "fence", 0);
    assert.ok(stateKey);
    saveUiBlockState(stateKey, { region: "eu", threshold: 75, showDelta: false }, new Set(["region", "threshold"]));
    assert.equal(loadUiBlockState(stateKey, compiled.doc).region, "eu");
    assert.deepEqual([...(loadUiBlockTouchedKeys(stateKey) ?? [])], ["region", "threshold"]);

    const before = getMemoryGovernorSnapshot();
    assert.ok((before.caches.find((c) => c.name === "uiBlock.compiled")?.estimatedBytes ?? 0) > 0);
    assert.ok((before.caches.find((c) => c.name === "uiBlock.state")?.estimatedBytes ?? 0) > 0);

    const snap = loadUiBlockStateSnapshot(stateKey, compiled.doc);
    assert.equal(snap.state.threshold, 75);
    assert.equal(snap.touched.has("region"), true);

    assert.equal(deleteUiBlockState(stateKey), true);
    assert.equal(loadUiBlockTouchedKeys(stateKey), undefined);

    saveUiBlockState(stateKey, { region: "ap", threshold: 90, showDelta: true }, new Set(["region"]));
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
    assert.equal(hashUiBlockContent(SAMPLE_BLOCK), hashUiBlockInput(SAMPLE_BLOCK));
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

describe("Stage 1.2 + 1.2b unified renderSnapshot (M2/M3), Amdahl + HSL expressions, visibleWhen.expr, and computed chart filter", () => {
  test("evaluates Amdahl's law computed chain, HSL color expressions, single-snapshot O(1) templates, conditions, and chart filtering end-to-end", () => {
    const compiled = compileUiBlock({
      version: 1,
      title: "Amdahl & Color Lab ({{cores}} cores)",
      initialState: {
        p: 0.8,
        cores: 4,
        hue: 210,
        sat: 80,
        light: 50,
        regionMode: "auto",
      },
      computed: {
        serial: "1 - p",
        speedup: "1 / (serial + p / cores)",
        efficiency: "speedup / cores",
        swatchHex: "hsl(hue, sat, light)",
        tintHex: "mixColor(swatchHex, '#ffffff', 0.5)",
        effectiveRegion: "regionMode === 'auto' ? 'eu' : regionMode",
      },
      root: {
        type: "card",
        title: "Parallel Speedup",
        subtitle: "P={{percent(p, 0)}} · Accent {{swatchHex}} -> {{tintHex}}",
        children: [
          {
            type: "metric",
            label: "Amdahl Speedup",
            value: "{{fixed(speedup, 2)}}x",
            delta: "Efficiency {{percent(efficiency, 1)}}",
            tone: "positive",
          },
          {
            type: "callout",
            tone: "warning",
            title: "High Core Count",
            text: "At {{state.cores}} cores, serial fraction {{percent(serial, 0)}} dominates.",
            visibleWhen: { expr: "speedup >= 3.5 && state.cores >= 16" },
          },
          {
            type: "table",
            columns: ["Metric", "Value"],
            rows: [
              ["Speedup", "{{fixed(speedup, 2)}}x"],
              ["Color", "{{swatchHex}}"],
            ],
          },
          {
            type: "chart",
            kind: "bar",
            title: "Region Latency ({{effectiveRegion}})",
            xKey: "label",
            series: [{ key: "ms", label: "P95 ({{effectiveRegion}})" }],
            filterByState: { stateKey: "effectiveRegion", field: "region", allValue: "all" },
            data: [
              { label: "US-1", region: "us", ms: 40 },
              { label: "EU-1", region: "eu", ms: 65 },
            ],
          },
        ],
      },
    });
    assert.equal(compiled.ok, true);
    const { doc } = compiled;
    assert.equal(doc.root.type, "card");

    // 1. Initial state via unified `evaluateUiRenderSnapshot` (M2 + M3).
    const state1 = createInitialUiState(doc);
    const snap1 = evaluateUiRenderSnapshot(doc, state1);
    const scope1 = snap1.scope;
    assert.equal(snap1.budgetExceeded, false);
    assert.equal(scope1.speedup, 2.5);
    assert.equal(scope1.efficiency, 0.625);
    assert.equal(scope1.swatchHex, "hsl(210, 80%, 50%)");
    assert.equal(scope1.tintHex, "#8cbff2");
    assert.equal(scope1.effectiveRegion, "eu");
    assert.deepEqual(evaluateUiScope(doc, state1), scope1);

    const metric = doc.root.children[0]!;
    const callout = doc.root.children[1]!;
    const table = doc.root.children[2]!;
    const chart = doc.root.children[3]! as UiTabularChartNode;
    assert.equal(metric.type, "metric");
    assert.equal(callout.type, "callout");
    assert.equal(table.type, "table");

    // Static strings pass through O(1); dynamic templates read straight from `snap1.templates`.
    assert.equal(readUiRenderedText(snap1, "Parallel Speedup"), "Parallel Speedup");
    assert.equal(
      readUiRenderedText(snap1, doc.root.subtitle!),
      `P=80% · Accent ${scope1.swatchHex} -> ${scope1.tintHex}`,
    );
    assert.equal(readUiRenderedText(snap1, metric.value), "2.50x");
    assert.equal(readUiRenderedText(snap1, metric.delta!), "Efficiency 62.5%");
    assert.equal(readUiRenderedText(snap1, table.rows[0]![1] as string), "2.50x");
    assert.equal(formatUiText(doc, metric.value, scope1, state1), "2.50x");
    assert.equal(evaluateUiVisible(callout.visibleWhen, snap1), false);

    // Chart filtered by `computed` key `effectiveRegion` ("auto" -> "eu").
    const euRows = filterChartData(chart, scope1);
    assert.equal(euRows.length, 1);
    assert.equal(euRows[0]!.label, "EU-1");
    assert.equal(readUiRenderedText(snap1, chart.series[0]!.label!), "P95 (eu)");

    // 2. Reactive update: cores -> 16, hue -> 120, regionMode -> "all".
    let state2 = updateUiStateKey(state1, "cores", 16);
    state2 = updateUiStateKey(state2, "hue", 120);
    state2 = updateUiStateKey(state2, "regionMode", "all");
    const snap2 = evaluateUiRenderSnapshot(doc, state2);
    const scope2 = snap2.scope;

    // speedup = 1 / (0.2 + 0.8/16) = 4.0, efficiency = 0.25 (IEEE-754 float tolerance).
    assert.ok(Math.abs(Number(scope2.speedup) - 4) < 1e-12);
    assert.ok(Math.abs(Number(scope2.efficiency) - 0.25) < 1e-12);
    assert.notEqual(scope2.swatchHex, scope1.swatchHex);
    assert.notEqual(scope2.tintHex, scope1.tintHex);
    assert.equal(readUiRenderedText(snap2, metric.value), "4.00x");
    assert.equal(readUiRenderedText(snap2, metric.delta!), "Efficiency 25.0%");
    assert.equal(evaluateUiVisible(callout.visibleWhen, snap2), true);
    assert.equal(readUiRenderedText(snap2, callout.text), "At 16 cores, serial fraction 20% dominates.");
    assert.equal(filterChartData(chart, scope2).length, 2);
  });

  test("MF-2: evaluateUiVisible reads { expr } O(1) from snapshot.conditions without re-evaluating and shares 4,000-step budget", () => {
    const nums60 = `[${Array.from({ length: 60 }, (_, i) => i + 1).join(",")}]`;
    const compiled = compileUiBlock({
      version: 1,
      initialState: { flag: "on" },
      computed: { arr: nums60 },
      root: {
        type: "stack",
        children: [
          { type: "text", content: "StateCond", visibleWhen: { stateKey: "flag", equals: "on" } },
          ...Array.from({ length: 24 }, (_, idx) => ({
            type: "text",
            content: `Item-${idx}`,
            visibleWhen: { expr: `sum(arr, x => x + ${idx}) > 0` },
          })),
        ],
      },
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok || compiled.doc.root.type !== "stack") return;

    const snap = evaluateUiRenderSnapshot(compiled.doc, createInitialUiState(compiled.doc));
    assert.equal(snap.budgetExceeded, true);

    const stateNode = compiled.doc.root.children[0]!;
    const firstExprNode = compiled.doc.root.children[1]!;
    const lastExprNode = compiled.doc.root.children[24]!;

    // Unconditional and { stateKey, equals } remain lightweight against snapshot.scope.
    assert.equal(evaluateUiVisible(undefined, snap), true);
    assert.equal(evaluateUiVisible(stateNode.visibleWhen, snap), true);
    assert.equal(evaluateUiVisible({ stateKey: "flag", equals: "off" }, snap), false);

    // { expr } reads O(1) from snapshot.conditions: early condition is true, budget-exhausted condition is false.
    assert.equal(evaluateUiVisible(firstExprNode.visibleWhen, snap), true);
    assert.equal(evaluateUiVisible(lastExprNode.visibleWhen, snap), false);

    // Proves zero re-evaluation: overriding snapshot.conditions directly controls evaluateUiVisible output.
    const exprCond = firstExprNode.visibleWhen!;
    assert.equal(evaluateUiVisible(exprCond, { scope: snap.scope, conditions: new Map() }), false);
    assert.equal(
      evaluateUiVisible(exprCond, {
        scope: {},
        conditions: new Map([["expr" in exprCond ? exprCond.expr : "", true]]),
      }),
      true,
    );
  });

  test("Stage 1.2b (M2/M3): evaluateUiRenderSnapshot caps runtime template expansion under the 32,768 chars total block budget", () => {
    const compiled = compileUiBlock({
      version: 1,
      initialState: { expand: false },
      computed: {
        // Starts tiny (`"ok"`) at compile time, then expands to 200 chars * 200 cells = 40,000 chars > 32,768 chars on toggle!
        cellVal: "expand ? join(map(slice([1,2,3,4,5,6,7,8,9,10], 0, 10), x => '01234567890123456789'), '') : 'ok'",
      },
      root: {
        type: "table",
        columns: ["C1", "C2"],
        rows: Array.from({ length: 100 }, () => ["{{cellVal}}", "{{cellVal}}"]),
      },
    });
    assert.equal(compiled.ok, true);
    const { doc } = compiled;

    const initialSnap = evaluateUiRenderSnapshot(doc, createInitialUiState(doc));
    assert.equal(initialSnap.budgetExceeded, false);
    assert.equal(readUiRenderedText(initialSnap, "{{cellVal}}"), "ok");

    const expandedSnap = evaluateUiRenderSnapshot(doc, { expand: true });
    assert.equal(expandedSnap.budgetExceeded, true);
    const rendered = readUiRenderedText(expandedSnap, "{{cellVal}}");
    assert.ok(rendered.length > 0 && rendered.length * 200 <= 32 * 1024);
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

describe("Stage 2.2: radioGroup/grid/box reconciliation, button batch updates, L2 style/color, extended charts, and flowchart geometry", () => {
  test("reconcileUiBlockStateSnapshot validates radioGroup options and clamps sliders nested inside grid/box", () => {
    const compiled = compileUiBlock({
      version: 1,
      initialState: { plan: "pro", quality: 50 },
      root: {
        type: "grid",
        columns: 2,
        gap: "md",
        children: [
          {
            type: "box",
            style: { padding: "sm", radius: "md" },
            children: [
              {
                type: "radioGroup",
                stateKey: "plan",
                direction: "vertical",
                options: [
                  { id: "starter", label: "Starter" },
                  { id: "pro", label: "Pro", description: "Recommended" },
                ],
              },
            ],
          },
          {
            type: "slider",
            stateKey: "quality",
            label: "Quality",
            min: 0,
            max: 100,
            step: 10,
          },
        ],
      },
    });
    assert.equal(compiled.ok, true);

    // Valid radioGroup selection is kept; slider is snapped to grid/box-nested constraint.
    const validSnap = reconcileUiBlockStateSnapshot(
      { plan: "starter", quality: 73 },
      compiled.doc,
      new Set(["plan", "quality"]),
    );
    assert.deepEqual(validSnap.state, { plan: "starter", quality: 70 });
    assert.deepEqual([...validSnap.touched].toSorted(), ["plan", "quality"]);

    // Removed radioGroup option falls back to initialState ("pro") and clears stale touched key.
    const staleSnap = reconcileUiBlockStateSnapshot(
      { plan: "enterprise", quality: 140 },
      compiled.doc,
      new Set(["plan", "quality"]),
    );
    assert.deepEqual(staleSnap.state, { plan: "pro", quality: 100 });
    assert.equal(staleSnap.touched.has("plan"), false);
    assert.equal(staleSnap.touched.has("quality"), true);
  });

  test("applyUiButtonStateUpdates clamps sliders, validates options, skips unchanged/invalid keys, and updates touched strictly for changed keys", () => {
    const compiled = compileUiBlock({
      version: 1,
      initialState: { ratio: 40, mode: "fast", locked: false },
      computed: { doubled: "ratio * 2" },
      root: {
        type: "stack",
        children: [
          { type: "slider", stateKey: "ratio", label: "Ratio", min: 0, max: 100, step: 5 },
          {
            type: "radioGroup",
            stateKey: "mode",
            options: [
              { id: "fast", label: "Fast" },
              { id: "safe", label: "Safe" },
            ],
          },
          {
            type: "button",
            label: "Boost",
            variant: "primary",
            disabledWhen: { expr: "locked" },
            action: {
              kind: "set_state",
              updates: {
                ratio: { expr: "ratio + 80" }, // 40 + 80 = 120 -> clamped to 100
                mode: "safe",
              },
            },
          },
          {
            type: "button",
            label: "Invalid Option",
            variant: "secondary",
            action: {
              kind: "set_state",
              updates: {
                mode: "nonexistent", // rejected by radioGroup domain
                ratio: 40, // unchanged
              },
            },
          },
          {
            type: "button",
            label: "Confirm",
            variant: "primary",
            action: {
              kind: "submit",
              actionId: "confirm_plan",
              message: "Apply {{mode}} mode at {{ratio}}%",
              payloadKeys: ["mode", "ratio", "doubled"],
            },
          },
        ],
      },
    });
    assert.equal(compiled.ok, true);
    assert.equal(compiled.doc.root.type, "stack");

    const boostBtn = compiled.doc.root.children[2] as UiButtonNode;
    const invalidBtn = compiled.doc.root.children[3] as UiButtonNode;
    const submitBtn = compiled.doc.root.children[4] as UiButtonNode;

    const initialState = createInitialUiState(compiled.doc);
    const initialTouched = new Set<string>();

    // Disabled condition reads snapshot accurately.
    const snapUnlocked = evaluateUiRenderSnapshot(compiled.doc, initialState);
    assert.equal(evaluateUiDisabled(boostBtn.disabledWhen, snapUnlocked), false);
    assert.equal(evaluateUiDisabled(undefined, snapUnlocked), false);
    const snapLocked = evaluateUiRenderSnapshot(compiled.doc, { ...initialState, locked: true });
    assert.equal(evaluateUiDisabled(boostBtn.disabledWhen, snapLocked), true);

    // Boost action clamps ratio to 100 and switches mode to "safe", marking both touched.
    const res1 = applyUiButtonStateUpdates(compiled.doc, initialState, initialTouched, boostBtn.action);
    assert.deepEqual(res1.state, { ratio: 100, mode: "safe", locked: false });
    assert.deepEqual([...res1.changedKeys].toSorted(), ["mode", "ratio"]);
    assert.deepEqual([...res1.touched].toSorted(), ["mode", "ratio"]);

    // Applying Boost again produces 0 changed keys and keeps exact state reference.
    const resRepeat = applyUiButtonStateUpdates(compiled.doc, res1.state, res1.touched, boostBtn.action);
    assert.strictEqual(resRepeat.state, res1.state);
    assert.deepEqual(resRepeat.changedKeys, []);

    // Invalid radioGroup option and unchanged ratio leave state & touched untouched.
    const resInvalid = applyUiButtonStateUpdates(compiled.doc, initialState, initialTouched, invalidBtn.action);
    assert.strictEqual(resInvalid.state, initialState);
    assert.deepEqual(resInvalid.changedKeys, []);
    assert.equal(resInvalid.touched.size, 0);

    // Submit action does not mutate state and formats structured payload cleanly.
    const resSubmit = applyUiButtonStateUpdates(compiled.doc, res1.state, res1.touched, submitBtn.action);
    assert.strictEqual(resSubmit.state, res1.state);
    assert.deepEqual(resSubmit.changedKeys, []);
    assert.equal(submitBtn.action.kind, "submit");
    const snapAfter = evaluateUiRenderSnapshot(compiled.doc, res1.state);
    const formatted = formatUiButtonSubmitMessage(submitBtn.action, snapAfter, res1.state);
    assert.equal(formatted, "Apply safe mode at 100%\n\n- mode: safe\n- ratio: 100\n- doubled: 200");
  });

  test("resolveUiColorForClient and resolveUiStyleProps safely map tokens, gradients, expressions, and drop unsafe/out-of-range styles", () => {
    const tokens: Record<string, string> = {
      primary: "#e76b35",
      "chart-1": "#ff9361",
      "chart-2": "#2997ff",
      border: "#353535",
      foreground: "#dcdcdc",
      badToken: "red; background: url(evil)",
    };
    const resolveToken = (key: string) => (Object.hasOwn(tokens, key) ? tokens[key] : undefined);

    const compiled = compileUiBlock({
      version: 1,
      initialState: { hue: 210 },
      computed: { swatch: "hsl(hue, 75, 52)" },
      root: {
        type: "box",
        style: {
          background: { expr: "swatch" },
          borderColor: "border",
          borderWidth: 1,
          radius: "lg",
          padding: "md",
          opacity: 0.9,
          width: 240,
          height: 80,
          minHeight: 40,
          align: "center",
          justify: "between",
          color: "foreground",
        },
        children: [],
      },
    });
    assert.equal(compiled.ok, true);
    assert.equal(compiled.doc.root.type, "box");

    const snap = evaluateUiRenderSnapshot(compiled.doc, compiled.doc.initialState);
    const resolved = resolveUiStyleProps(compiled.doc.root.style, snap, resolveToken);
    assert.equal(resolved.hasViewStyle, true);
    assert.equal(resolved.hasTextStyle, true);
    assert.equal(resolved.view.backgroundColor, "hsl(210, 75%, 52%)");
    assert.equal(resolved.view.backgroundImage, undefined);
    assert.equal(resolved.view.borderColor, "#353535");
    assert.equal(resolved.view.borderWidth, 1);
    assert.equal(resolved.view.borderRadius, 8);
    assert.equal(resolved.view.padding, 12);
    assert.equal(resolved.view.opacity, 0.9);
    assert.equal(resolved.view.width, 240);
    assert.equal(resolved.view.height, 80);
    assert.equal(resolved.view.minHeight, 40);
    assert.equal(resolved.view.alignItems, "center");
    assert.equal(resolved.view.justifyContent, "space-between");
    assert.equal(resolved.text.color, "#dcdcdc");

    // Gradients map exclusively to backgroundImage and resolve theme token stops.
    const gradResolved = resolveUiStyleProps(
      {
        background: "linear-gradient(135deg, chart-1 0%, chart-2 100%)",
        color: "linear-gradient(90deg, #fff, #000)", // disallowed on color!
      },
      snap,
      resolveToken,
    );
    assert.equal(gradResolved.view.backgroundColor, undefined);
    assert.equal(gradResolved.view.backgroundImage, "linear-gradient(135deg, #ff9361 0%, #2997ff 100%)");
    assert.equal(isLinearGradientColor(gradResolved.view.backgroundImage), true);
    assert.equal(gradResolved.text.color, undefined);
    assert.equal(gradResolved.hasTextStyle, false);

    // Gradient with an unresolvable token stop fails closed to undefined.
    assert.equal(
      resolveUiColorForClient("linear-gradient(to right, primary, chart-6)", snap, resolveToken, true),
      undefined,
    );

    // Out-of-bounds, malformed, and arbitrary CSS fields are silently ignored.
    const hostile = {
      background: "url(https://evil.example/x.png)",
      borderColor: "rgb(999, 0, 0)",
      borderWidth: 5,
      radius: "massive",
      padding: "huge",
      opacity: 1.5,
      width: 5000,
      height: 0,
      minHeight: -10,
      align: "baseline",
      justify: "around",
      position: "fixed",
      zIndex: 99999,
      filter: "blur(99px)",
    } as unknown as UiStyleOverride;
    const hostileResolved = resolveUiStyleProps(hostile, snap, resolveToken);
    assert.equal(hostileResolved.hasViewStyle, false);
    assert.equal(hostileResolved.hasTextStyle, false);
    assert.deepEqual(hostileResolved.view, {});
    assert.deepEqual(hostileResolved.text, {});
  });

  test("progress, arc gauge, sankey, treemap, radar, and fileRef pure helpers handle dynamic expressions and edge cases", () => {
    const compiled = compileUiBlock({
      version: 1,
      initialState: { done: 3, total: 4 },
      root: {
        type: "stack",
        children: [
          {
            type: "progress",
            label: "Tasks",
            value: { expr: "done" },
            max: 4,
            tone: "positive",
          },
          {
            type: "chart",
            kind: "arc",
            title: "Completion",
            value: { expr: "done * 25" },
            max: 100,
            valueLabel: "{{done}}/4",
          },
          {
            type: "chart",
            kind: "sankey",
            title: "Flow",
            nodes: [
              { id: "in", label: "Input ({{done}})" },
              { id: "mid", label: "Engine", color: "chart-2" },
              { id: "out", label: "Output" },
            ],
            links: [
              { source: "in", target: "mid", value: 120 },
              { source: "mid", target: "out", value: 90 },
            ],
          },
          {
            type: "chart",
            kind: "treemap",
            title: "Bundle Size",
            items: [
              { id: "app", label: "App", color: "chart-3" },
              { id: "ui", label: "UI", parent: "app", value: 45 },
              { id: "store", label: "Store", parent: "app", value: 25 },
              { id: "vendor", label: "Vendor", value: 80 },
            ],
          },
          {
            type: "chart",
            kind: "radar",
            title: "Profile",
            xKey: "axis",
            series: [{ key: "score", label: "Score" }],
            data: [
              { axis: "Speed", score: 85 },
              { axis: "Safety", score: 95 },
              { axis: "Memory", score: 80 },
              { axis: "DX", score: 90 },
            ],
          },
        ],
      },
    });
    assert.equal(compiled.ok, true);
    assert.equal(compiled.doc.root.type, "stack");

    const snap = evaluateUiRenderSnapshot(compiled.doc, compiled.doc.initialState);
    const progressNode = compiled.doc.root.children[0] as UiProgressNode;
    const arcNode = compiled.doc.root.children[1] as UiArcChartNode;
    const sankeyNode = compiled.doc.root.children[2] as UiSankeyChartNode;
    const treemapNode = compiled.doc.root.children[3] as UiTreemapChartNode;
    const radarNode = compiled.doc.root.children[4] as UiTabularChartNode;

    // Progress percentage (clamped 0..100).
    assert.equal(resolveProgressPercent(progressNode.value, progressNode.max, snap), 75);
    assert.equal(resolveProgressPercent(150, 100, snap), 100);
    assert.equal(resolveProgressPercent(-10, 100, snap), 0);
    assert.equal(resolveProgressPercent(10, 0, snap), 0);

    // Arc plotability & angle metrics.
    const arcPlotable = checkUiChartPlotable(arcNode, undefined, snap);
    assert.equal(arcPlotable.plotable, true);
    if (arcPlotable.plotable) {
      const m = resolveArcGaugeMetrics(arcPlotable.arcValue!, arcPlotable.arcMax!);
      assert.equal(m.ratio, 0.75);
      assert.equal(m.percent, 75);
      assert.ok(Math.abs(m.endAngle - Math.PI * 1.5) < 1e-9);
    }
    assert.deepEqual(resolveArcGaugeMetrics(500, 100), {
      ratio: 1,
      endAngle: Math.PI * 2,
      percent: 100,
      defaultLabel: "100%",
    });
    assert.deepEqual(resolveArcGaugeMetrics(-5, 100), {
      ratio: 0,
      endAngle: 0,
      percent: 0,
      defaultLabel: "0%",
    });

    // Sankey plot data mapping & throughput calculation.
    assert.deepEqual(checkUiChartPlotable(sankeyNode), { plotable: true });
    const sankeyData = buildSankeyPlotData(sankeyNode, (raw) => readUiRenderedText(snap, raw));
    assert.equal(sankeyData.nodes.length, 3);
    assert.equal(sankeyData.nodes[0]!.displayLabel, "Input (3)");
    assert.equal(sankeyData.nodes[0]!.outflow, 120);
    assert.equal(sankeyData.nodes[1]!.inflow, 120);
    assert.equal(sankeyData.nodes[1]!.outflow, 90);
    assert.equal(sankeyData.nodes[1]!.throughput, 120);
    assert.deepEqual(sankeyData.links, [
      { source: 0, target: 1, value: 120 },
      { source: 1, target: 2, value: 90 },
    ]);

    // Treemap hierarchical color inheritance & token resolution.
    assert.deepEqual(checkUiChartPlotable(treemapNode), { plotable: true });
    const treemapSpec = buildTreemapPlotSpec(
      treemapNode.items,
      (raw) => raw,
      ["#111111", "#222222"],
      (key) => (key === "chart-3" ? "#59b5ac" : undefined),
    );
    assert.equal(treemapSpec.hasGroups, true);
    assert.deepEqual(treemapSpec.domain, ["app", "ui", "store", "vendor"]);
    assert.deepEqual(treemapSpec.range, ["#59b5ac", "#59b5ac", "#59b5ac", "#222222"]);
    assert.equal(treemapSpec.data[0]!.isGroup, true);
    assert.equal(treemapSpec.data[1]!.parentLabel, "App");

    // Radar metrics & 12-o'clock clockwise spoke labels.
    assert.deepEqual(checkUiChartPlotable(radarNode, radarNode.data), { plotable: true });
    const rMetrics = computeRadarMetrics(radarNode.series, radarNode.data);
    assert.equal(rMetrics.domainMax, 95);
    assert.deepEqual(rMetrics.rings, [23.75, 47.5, 71.25, 95]);
    const spokes = computeRadarSpokeLabels(["Top", "Right", "Bottom", "Left"], 100, 100, 50);
    assert.equal(spokes.length, 4);
    assert.deepEqual(spokes[0], { index: 0, text: "Top", x: 100, y: 50, align: "center" });
    assert.deepEqual(spokes[1], { index: 1, text: "Right", x: 150, y: 100, align: "left" });
    assert.deepEqual(spokes[2], { index: 2, text: "Bottom", x: 100, y: 150, align: "center" });
    assert.deepEqual(spokes[3], { index: 3, text: "Left", x: 50, y: 100, align: "right" });

    // Compact number formatter (zero Intl).
    assert.equal(formatCompactChartNumber(42), "42");
    assert.equal(formatCompactChartNumber(12500), "12.5k");
    assert.equal(formatCompactChartNumber(2_400_000), "2.4M");
    assert.equal(formatCompactChartNumber(1_500_000_000), "1.5B");

    // FileRef display formatting.
    assert.deepEqual(formatFileRefDisplay("src/index.ts", undefined, 12, 28), {
      title: "src/index.ts",
      lineSuffix: ":12-28",
    });
    assert.deepEqual(formatFileRefDisplay("src/index.ts", "Entry", 42), {
      title: "Entry",
      lineSuffix: ":42",
      subPath: "src/index.ts",
    });
    assert.deepEqual(formatFileRefDisplay("src/index.ts", "index.ts:42", 42), {
      title: "index.ts:42",
      lineSuffix: "",
      subPath: "src/index.ts",
    });
  });

  test("flowchart geometry helpers compute exact arrowheads for all 4 directions, trim polylines, and clamp canvas/node/label bounds", () => {
    // Canvas size clamping inside [1, 1120] x [1, 760].
    assert.deepEqual(clampFlowchartCanvasSize(400, 300), { width: 400, height: 300 });
    assert.deepEqual(clampFlowchartCanvasSize(5000, 3000), {
      width: UI_FLOWCHART_MAX_CANVAS_WIDTH,
      height: UI_FLOWCHART_MAX_CANVAS_HEIGHT,
    });
    assert.deepEqual(clampFlowchartCanvasSize(Number.NaN, -10), { width: 120, height: 80 });

    // Point and node rectangle clamping.
    assert.deepEqual(clampFlowchartPoint({ x: -20, y: 900 }, 400, 300), { x: 0, y: 300 });
    assert.deepEqual(clampFlowchartNodeRect({ x: 380, y: 270, width: 120, height: 60 }, 400, 300), {
      x: 380,
      y: 270,
      width: 20,
      height: 30,
    });

    // Arrowhead triangles for all 4 directions.
    const down = computeFlowchartArrowTriangle({ x: 100, y: 80 }, "down", 10);
    assert.deepEqual(down, [
      { x: 100, y: 80 },
      { x: 94.8, y: 70 },
      { x: 105.2, y: 70 },
    ]);

    const up = computeFlowchartArrowTriangle({ x: 100, y: 80 }, "up", 10);
    assert.deepEqual(up, [
      { x: 100, y: 80 },
      { x: 94.8, y: 90 },
      { x: 105.2, y: 90 },
    ]);

    const right = computeFlowchartArrowTriangle({ x: 100, y: 80 }, "right", 10);
    assert.deepEqual(right, [
      { x: 100, y: 80 },
      { x: 90, y: 74.8 },
      { x: 90, y: 85.2 },
    ]);

    const left = computeFlowchartArrowTriangle({ x: 100, y: 80 }, "left", 10);
    assert.deepEqual(left, [
      { x: 100, y: 80 },
      { x: 110, y: 74.8 },
      { x: 110, y: 85.2 },
    ]);

    // Clamped arrowhead near canvas boundary stays inside bounds.
    const clampedArrow = computeFlowchartArrowTriangle({ x: 2, y: 2 }, "down", 10, { width: 100, height: 100 });
    for (const pt of clampedArrow) {
      assert.ok(pt.x >= 0 && pt.x <= 100 && pt.y >= 0 && pt.y <= 100);
    }

    // Polyline trim pulls back only the final endpoint along its incoming vector.
    const trimmedDown = trimPolylineForArrowhead(
      [
        { x: 50, y: 10 },
        { x: 50, y: 60 },
      ],
      8,
    );
    assert.equal(trimmedDown.length, 2);
    assert.deepEqual(trimmedDown[0], { x: 50, y: 10 });
    assert.equal(trimmedDown[1]!.x, 50);
    assert.ok(trimmedDown[1]!.y < 60 && trimmedDown[1]!.y > 50);

    // Label pill clamping near top-left & bottom-right corners.
    const topLeftPill = clampFlowchartLabelBox({ x: 0, y: 0 }, 60, 18, 200, 120, 2);
    assert.equal(topLeftPill.x, 2);
    assert.equal(topLeftPill.y, 2);
    const bottomRightPill = clampFlowchartLabelBox({ x: 200, y: 120 }, 60, 18, 200, 120, 2);
    assert.equal(bottomRightPill.x, 138);
    assert.equal(bottomRightPill.y, 100);

    // End-to-end compile + precompile verification of a cyclic flowchart node.
    const flowBlock = JSON.stringify({
      version: 1,
      root: {
        type: "flowchart",
        title: "Retry Pipeline",
        direction: "LR",
        nodes: [
          { id: "start", label: "Start", shape: "pill", tone: "info" },
          { id: "check", label: "Valid?", shape: "diamond", tone: "warning" },
          { id: "done", label: "Done", shape: "rounded", tone: "success" },
        ],
        edges: [
          { from: "start", to: "check", label: "submit" },
          { from: "check", to: "done", label: "yes" },
          { from: "check", to: "start", label: "retry", dashed: true },
        ],
      },
    });
    const compiled = compileUiBlock(flowBlock);
    assert.equal(compiled.ok, true);
    assert.equal(compiled.doc.root.type, "flowchart");
    const flowNode = compiled.doc.root as UiFlowchartNode;
    assert.equal(flowNode.layout.nodes.length, 3);
    assert.equal(flowNode.layout.edges.length, 3);
    assert.equal(flowNode.layout.edges[2]!.isBackEdge, true);

    const precompiled = precompileAssistantUiBlocks(`\`\`\`suco-ui\n${flowBlock}\n\`\`\``);
    const resolved = resolvePrecompiledUiResult(precompiled, "fence", 0, flowBlock);
    assert.ok(resolved && resolved.ok);
    assert.equal(resolved.doc.root.type, "flowchart");
  });
});

describe("Stage 2.2b: M1/M3/M4/M5/S2/S4/S5/S6 client convergence regressions", () => {
  test("M1: evaluateUiDisabled fails closed on null/missing/budget-exhausted snapshot conditions while evaluateUiVisible hides", () => {
    const failedSnap = {
      scope: {},
      conditions: new Map<string, boolean | null>([
        ["eval_err", null],
        ["ok_false", false],
        ["ok_true", true],
      ]),
    };

    // Fail-closed: eval error (`null`) or missing expression disables buttons and hides visibleWhen nodes.
    assert.equal(evaluateUiDisabled({ expr: "eval_err", ast: { type: "lit", value: false } }, failedSnap), true);
    assert.equal(evaluateUiDisabled({ expr: "missing_expr", ast: { type: "lit", value: false } }, failedSnap), true);
    assert.equal(evaluateUiVisible({ expr: "eval_err", ast: { type: "lit", value: true } }, failedSnap), false);
    assert.equal(evaluateUiVisible({ expr: "missing_expr", ast: { type: "lit", value: true } }, failedSnap), false);

    // Explicit booleans and unconditional defaults behave normally.
    assert.equal(evaluateUiDisabled(undefined, failedSnap), false);
    assert.equal(evaluateUiVisible(undefined, failedSnap), true);
    assert.equal(evaluateUiDisabled({ expr: "ok_false", ast: { type: "lit", value: false } }, failedSnap), false);
    assert.equal(evaluateUiDisabled({ expr: "ok_true", ast: { type: "lit", value: true } }, failedSnap), true);

    // End-to-end budget exhaustion on a compiled button's disabledWhen -> snapshot stores null -> disabled=true.
    const nums60 = `[${Array.from({ length: 60 }, (_, i) => i + 1).join(",")}]`;
    const compiled = compileUiBlock({
      version: 1,
      initialState: { ok: true },
      computed: { arr: nums60 },
      root: {
        type: "stack",
        children: [
          ...Array.from({ length: 24 }, (_, idx) => ({
            type: "text" as const,
            content: `Item-${idx}`,
            visibleWhen: { expr: `sum(arr, x => x + ${idx}) > 0` },
          })),
          {
            type: "button",
            label: "Danger",
            variant: "destructive",
            disabledWhen: { expr: "sum(arr, x => x + 99) < 0" },
            action: { kind: "submit", actionId: "danger", message: "run" },
          },
        ],
      },
    });
    assert.equal(compiled.ok, true);
    assert.equal(compiled.doc.root.type, "stack");
    const exhaustedSnap = evaluateUiRenderSnapshot(compiled.doc, compiled.doc.initialState);
    assert.equal(exhaustedSnap.budgetExceeded, true);
    const btn = compiled.doc.root.children[24] as UiButtonNode;
    assert.equal(exhaustedSnap.conditions.get("sum(arr, x => x + 99) < 0"), null);
    assert.equal(evaluateUiDisabled(btn.disabledWhen, exhaustedSnap), true);
  });

  test("M3: cumulative effectiveOpacity defense-in-depth covers all 7 interactive node types", () => {
    assert.deepEqual([...UI_INTERACTIVE_NODE_TYPES].toSorted(), [
      "button",
      "choice",
      "fileRef",
      "radioGroup",
      "slider",
      "tabs",
      "toggle",
    ]);
    assert.equal(UI_INTERACTIVE_MIN_EFFECTIVE_OPACITY, 0.05);

    const nestedLow = computeChildEffectiveOpacity(computeChildEffectiveOpacity(1, 0.2), 0.2);
    assert.ok(Math.abs(nestedLow - 0.04) < 1e-12);
    assert.equal(isInteractiveOpacityAllowed(nestedLow), false);
    assert.equal(isInteractiveOpacityAllowed(0), false);
    assert.equal(isInteractiveOpacityAllowed(Number.NaN), false);

    const boundary = computeChildEffectiveOpacity(computeChildEffectiveOpacity(1, 0.2), 0.25);
    assert.ok(Math.abs(boundary - 0.05) < 1e-12);
    assert.equal(isInteractiveOpacityAllowed(boundary), true);
    assert.equal(isInteractiveOpacityAllowed(1), true);
  });

  test("M4: resolveSankeyLayoutParams keeps ky > 0 for Astra 1->23 (220pt) and 13-same-col (120pt) samples and degrades impossible columns", () => {
    // Astra sample 1: 1 source -> 23 sinks at explicit height 220pt (fixed nodePadding=10 used to produce ky=0).
    const nodes23 = [
      { id: "src", label: "Source" },
      ...Array.from({ length: 23 }, (_, i) => ({ id: `t${i}`, label: `Sink ${i}` })),
    ];
    const links23 = Array.from({ length: 23 }, (_, i) => ({ source: "src", target: `t${i}`, value: 10 }));
    const layout220 = resolveSankeyLayoutParams({ nodes: nodes23, links: links23, height: 220 });
    assert.equal(layout220.plotable, true);
    assert.equal(layout220.maxColNodes, 23);
    assert.equal(layout220.height, 220);
    assert.equal(layout220.nodePadding, 4);
    assert.equal(layout220.availableNodeHeight, 132);
    assert.ok(layout220.ky > 0 && Math.abs(layout220.ky - 132 / 230) < 1e-9);

    // Same 1->23 graph with default height auto-raises height within UI_CHART_MAX_HEIGHT (480) for legibility.
    const layoutDefault = resolveSankeyLayoutParams({ nodes: nodes23, links: links23 });
    assert.equal(layoutDefault.plotable, true);
    assert.ok(layoutDefault.height > 220 && layoutDefault.height <= UI_CHART_MAX_HEIGHT);
    assert.ok(layoutDefault.ky > 0);

    // Astra sample 2: 13 same-column sinks at explicit height 120pt (fixed nodePadding=10 used to produce ky=0).
    const nodes13 = [
      { id: "src", label: "Source" },
      ...Array.from({ length: 13 }, (_, i) => ({ id: `s${i}`, label: `Col ${i}` })),
    ];
    const links13 = Array.from({ length: 13 }, (_, i) => ({ source: "src", target: `s${i}`, value: 10 }));
    const layout120 = resolveSankeyLayoutParams({ nodes: nodes13, links: links13, height: 120 });
    assert.equal(layout120.plotable, true);
    assert.equal(layout120.maxColNodes, 13);
    assert.equal(layout120.height, 120);
    assert.equal(layout120.nodePadding, 4);
    assert.equal(layout120.availableNodeHeight, 72);
    assert.ok(layout120.ky > 0 && Math.abs(layout120.ky - 72 / 130) < 1e-9);

    // Impossible column density (> 480 nodes at 480pt even with nodePadding=1) fails closed to plotable=false.
    const nodes500 = [
      { id: "src", label: "Source" },
      ...Array.from({ length: 500 }, (_, i) => ({ id: `x${i}`, label: `X${i}` })),
    ];
    const links500 = Array.from({ length: 500 }, (_, i) => ({ source: "src", target: `x${i}`, value: 1 }));
    const layoutImpossible = resolveSankeyLayoutParams({ nodes: nodes500, links: links500 });
    assert.equal(layoutImpossible.plotable, false);
    assert.equal(layoutImpossible.ky, 0);
  });

  test("M5 + S6: progress and arc percent calculations never overflow to Infinity/0% on extreme magnitudes", () => {
    const emptySnap = { exprValues: new Map() };
    assert.equal(computeUiPercent(1e308, 1), 100);
    assert.equal(formatUiDefaultPercent(1e308, 1), "100%");
    assert.equal(resolveProgressPercent(1e308, 1, emptySnap), 100);
    assert.equal(resolveProgressPercent(0.5e308, 1e308, emptySnap), 50);

    const extremeArc = resolveArcGaugeMetrics(1e308, 1);
    assert.deepEqual(extremeArc, {
      ratio: 1,
      endAngle: Math.PI * 2,
      percent: 100,
      defaultLabel: "100%",
    });
  });

  test("S2 + S4: narrow flowchart canvas clamps label pill strictly inside canvas, truncates text safely, and detects dynamic edge labels", () => {
    // 144pt wide canvas with a 160pt desired label box must clamp width to 140pt and stay inside [2, 142].
    const narrowPill = clampFlowchartLabelBox({ x: 110, y: 40 }, 160, 18, 144, 80, 2, 6);
    assert.equal(narrowPill.width, 140);
    assert.equal(narrowPill.x, 2);
    assert.equal(narrowPill.x + narrowPill.width, 142);
    assert.ok(narrowPill.x + narrowPill.width <= 144 - 2);
    assert.equal(narrowPill.textMaxWidth, 128);

    // Monospace 8px/char measure: truncates cleanly with ellipsis within available text width without splitting emoji.
    const charWidth = 8;
    const monoMeasure = (s: string) => Array.from(s).length * charWidth;
    const truncated = truncateCanvasLabelText("very-long-transition-label-🚀-ok", 80, monoMeasure);
    assert.ok(truncated.endsWith("…"));
    assert.ok(monoMeasure(truncated) <= 80);
    assert.equal(truncateCanvasLabelText("ok", 80, monoMeasure), "ok");
    assert.equal(truncateCanvasLabelText("hello", 0, monoMeasure), "");
    const emojiTrunc = truncateCanvasLabelText("🚀🔥✨🎉", 24, monoMeasure);
    assert.equal(emojiTrunc, "🚀🔥…");

    // S4: static flowchart edges do not require snapshot reads inside Canvas draw; templates do.
    assert.equal(
      hasDynamicFlowchartEdgeLabels([{ label: "next" }, { label: undefined }, { label: "open {{ only" }]),
      false,
    );
    assert.equal(hasDynamicFlowchartEdgeLabels([{ label: "step {{count}}" }]), true);
  });

  test("S5: cssColorToHex, multiplicative hexWithAlpha, and all chart color resolvers preserve RGB/RGBA/HSL/HSLA colors and alpha", () => {
    assert.equal(cssColorToHex("#abc"), "#aabbcc");
    assert.equal(cssColorToHex("#abcd"), "#aabbccdd");
    assert.equal(cssColorToHex("transparent"), "#00000000");
    assert.equal(cssColorToHex("rgb(200, 0, 0)"), "#c80000");
    assert.equal(cssColorToHex("rgba(200, 0, 0, 0.5)"), "#c8000080");
    assert.equal(cssColorToHex("rgb(200 0 0 / 50%)"), "#c8000080");
    assert.equal(cssColorToHex("hsl(24, 65%, 55%)"), "#d77d42");
    assert.equal(cssColorToHex("hsla(24, 65%, 55%, 0.5)"), "#d77d4280");
    assert.equal(cssColorToHex("hsl(0.5turn 100% 50%)"), "#00ffff");
    assert.equal(cssColorToHex("hsl(200grad, 100%, 50%)"), "#00ffff");
    assert.equal(cssColorToHex("primary"), null);
    assert.equal(cssColorToHex("linear-gradient(90deg, #fff, #000)"), null);

    // Multiplicative alpha: semi-transparent hex/rgba/hsla retains multiplied alpha rather than overwriting.
    assert.equal(hexWithAlpha("#c8000080", 0.5), "#c8000040");
    assert.equal(hexWithAlpha("rgba(200, 0, 0, 0.5)", 0.5), "#c8000040");
    assert.equal(hexWithAlpha("rgb(200, 0, 0)", 0.2), "#c8000033");
    assert.equal(hexWithAlpha("hsl(24, 65%, 55%)", 0.2), "#d77d4233");

    // Chart series colors (bar/line/area/radar).
    const palette = ["#111111", "#222222"];
    assert.equal(resolveChartSeriesColor("rgb(200, 0, 0)", 0, palette), "#c80000");
    assert.equal(resolveChartSeriesColor("rgba(200, 0, 0, 0.5)", 0, palette), "#c8000080");
    assert.equal(resolveChartSeriesColor("hsl(24, 65%, 55%)", 0, palette), "#d77d42");

    // Sankey fill classes convert RGB/RGBA/HSL/HSLA to hex Tailwind arbitrary fills.
    assert.equal(resolveSankeyNodeFillClass("rgb(200, 0, 0)", 0), "fill-[#c80000]");
    assert.equal(resolveSankeyNodeFillClass("rgba(200, 0, 0, 0.5)", 0), "fill-[#c8000080]");
    assert.equal(resolveSankeyNodeFillClass("hsl(24, 65%, 55%)", 0), "fill-[#d77d42]");
    assert.equal(resolveSankeyNodeFillClass("chart-3", 0), "fill-chart-3");

    // Treemap items normalize RGB/RGBA/HSL/HSLA to hex (inheriting parent group color as normalized hex).
    const treemap = buildTreemapPlotSpec(
      [
        { id: "grp", label: "Group", color: "rgba(200, 0, 0, 0.5)" },
        { id: "child", label: "Child", parent: "grp", value: 30 },
        { id: "other", label: "Other", value: 20, color: "hsl(24, 65%, 55%)" },
      ],
      (s) => s,
      palette,
      () => undefined,
    );
    assert.deepEqual(treemap.range, ["#c8000080", "#c8000080", "#d77d42"]);
  });

  test("M1 (R2): evaluateUiRenderSnapshot propagates failed computed to direct/indirect/stateKey conditions without disabling unrelated buttons", () => {
    const compiled = compileUiBlock({
      version: 1,
      initialState: { ok: true },
      computed: {
        broken: "[[[[[1]]]]]",
        mid: "broken === null ? false : true",
        leaf: "!mid",
        safeNull: "10 / 0",
        healthyFalse: "ok === false",
      },
      root: {
        type: "stack",
        children: [
          {
            type: "button",
            label: "DirectBroken",
            disabledWhen: { expr: "broken" },
            action: { kind: "submit", actionId: "d1", message: "m1" },
          },
          {
            type: "button",
            label: "IndirectBroken",
            disabledWhen: { expr: "leaf" },
            action: { kind: "submit", actionId: "d2", message: "m2" },
          },
          {
            type: "button",
            label: "StateKeyBroken",
            disabledWhen: { stateKey: "leaf", equals: true },
            action: { kind: "submit", actionId: "d3", message: "m3" },
          },
          {
            type: "button",
            label: "HealthyExpr",
            disabledWhen: { expr: "healthyFalse" },
            action: { kind: "submit", actionId: "d4", message: "m4" },
          },
          {
            type: "button",
            label: "HealthyStateKey",
            disabledWhen: { stateKey: "ok", equals: false },
            action: { kind: "submit", actionId: "d5", message: "m5" },
          },
          {
            type: "button",
            label: "LegitNull",
            disabledWhen: { expr: "safeNull" },
            action: { kind: "submit", actionId: "d6", message: "m6" },
          },
        ],
      },
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok || compiled.doc.root.type !== "stack") return;

    const snap = evaluateUiRenderSnapshot(compiled.doc, createInitialUiState(compiled.doc));
    assert.equal(snap.budgetExceeded, false);
    assert.deepEqual([...snap.failedComputed].toSorted(), ["broken", "leaf", "mid"]);

    const [directBtn, indirectBtn, stateKeyBtn, healthyExprBtn, healthyStateBtn, legitNullBtn] = compiled.doc.root
      .children as readonly UiButtonNode[];

    assert.equal(evaluateUiDisabled(directBtn!.disabledWhen, snap), true);
    assert.equal(evaluateUiVisible(directBtn!.disabledWhen, snap), false);
    assert.equal(evaluateUiDisabled(indirectBtn!.disabledWhen, snap), true);
    assert.equal(evaluateUiVisible(indirectBtn!.disabledWhen, snap), false);
    assert.equal(evaluateUiDisabled(stateKeyBtn!.disabledWhen, snap), true);
    assert.equal(evaluateUiVisible(stateKeyBtn!.disabledWhen, snap), false);

    // Unrelated failed computed does not disable healthy buttons or legitimate null conditions.
    assert.equal(evaluateUiDisabled(healthyExprBtn!.disabledWhen, snap), false);
    assert.equal(evaluateUiDisabled(healthyStateBtn!.disabledWhen, snap), false);
    assert.equal(evaluateUiDisabled(legitNullBtn!.disabledWhen, snap), false);

    // Partial snapshot stub carrying `failedComputed` is also accepted by runtime readers.
    const partialStub = {
      scope: { broken: null, ok: true },
      conditions: new Map<string, boolean | null>(),
      failedComputed: new Set(["broken"]),
    };
    assert.equal(evaluateUiDisabled({ stateKey: "broken", equals: true }, partialStub), true);
    assert.equal(evaluateUiVisible({ stateKey: "broken", equals: true }, partialStub), false);
    assert.equal(evaluateUiDisabled({ stateKey: "ok", equals: false }, partialStub), false);
    assert.equal(evaluateUiVisible({ stateKey: "ok", equals: true }, partialStub), true);
  });

  test("SF-2: resolveSankeyLayoutParams places isolated nodes into the last column to match NSH Justify (1 source + 16 sinks + 15 isolated at 120pt)", () => {
    const nodes = [
      { id: "src", label: "Source" },
      ...Array.from({ length: 16 }, (_, i) => ({ id: `sink_${i}`, label: `Sink ${i}` })),
      ...Array.from({ length: 15 }, (_, i) => ({ id: `iso_${i}`, label: `Isolated ${i}` })),
    ];
    const links = Array.from({ length: 16 }, (_, i) => ({ source: "src", target: `sink_${i}`, value: 10 }));

    const layout = resolveSankeyLayoutParams({ nodes, links, height: 120 });
    assert.equal(layout.plotable, true);
    assert.equal(layout.maxColNodes, 31);
    assert.equal(layout.height, 120);
    assert.equal(layout.nodePadding, 1);
    assert.equal(layout.availableNodeHeight, 90);
    assert.equal(layout.ky > 0 && Math.abs(layout.ky - 90 / 160) < 1e-9, true);
  });

  test("flowchart open V chevron, micro-trim, and borderless edge-label placement cover 4 directions, above-line float, fallback, and narrow clamp", () => {
    assert.equal(FLOWCHART_CHEVRON_SIZE, 6);

    // 4-direction open V chevron geometry ([wingA, tip, wingB]) with default size = 6 (halfW = 4.1).
    assert.deepEqual(computeFlowchartOpenChevron({ x: 100, y: 80 }, "down"), [
      { x: 95.9, y: 74 },
      { x: 100, y: 80 },
      { x: 104.1, y: 74 },
    ]);
    assert.deepEqual(computeFlowchartOpenChevron({ x: 100, y: 80 }, "up"), [
      { x: 95.9, y: 86 },
      { x: 100, y: 80 },
      { x: 104.1, y: 86 },
    ]);
    assert.deepEqual(computeFlowchartOpenChevron({ x: 100, y: 80 }, "right"), [
      { x: 94, y: 75.9 },
      { x: 100, y: 80 },
      { x: 94, y: 84.1 },
    ]);
    assert.deepEqual(computeFlowchartOpenChevron({ x: 100, y: 80 }, "left"), [
      { x: 106, y: 75.9 },
      { x: 100, y: 80 },
      { x: 106, y: 84.1 },
    ]);

    // Chevron bounds clamping near canvas corner.
    const clampedChevron = computeFlowchartOpenChevron({ x: 2, y: 2 }, "down", 10, { width: 100, height: 100 });
    for (const pt of clampedChevron) {
      assert.ok(pt.x >= 0 && pt.x <= 100 && pt.y >= 0 && pt.y <= 100);
    }

    // Micro-trim pulls back by min(lineWidth * 0.6, segLen * 0.25).
    const trimmedLong = trimPolylineForOpenChevron(
      [
        { x: 20, y: 50 },
        { x: 100, y: 50 },
      ],
      1.25,
    );
    assert.deepEqual(trimmedLong, [
      { x: 20, y: 50 },
      { x: 99.25, y: 50 },
    ]);
    const trimmedShort = trimPolylineForOpenChevron(
      [
        { x: 20, y: 50 },
        { x: 22, y: 50 },
      ],
      1.25,
    );
    assert.deepEqual(trimmedShort, [
      { x: 20, y: 50 },
      { x: 21.5, y: 50 },
    ]);

    // Forward horizontal segment floats above the line (offsetY = -(16/2 + 5) = -13) without breaking the line.
    const lrNodes = [
      { x: 24, y: 30, width: 100, height: 44 },
      { x: 196, y: 30, width: 100, height: 44 },
    ];
    const above = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 124, y: 52 },
          { x: 196, y: 52 },
        ],
        labelPoint: { x: 160, y: 52 },
        isBackEdge: false,
      },
      lrNodes,
      44,
      16,
      { width: 320, height: 110 },
      4,
    );
    assert.equal(above.mode, "above_line");
    assert.equal(above.box.centerX, 160);
    assert.equal(above.box.centerY, 39);
    assert.equal(above.box.y, 31);
    assert.equal(above.box.y + above.box.height, 47);

    // Top-clipped horizontal edge (rawY = 14 - 16 - 5 = -7 < 2) automatically falls back to inline_halo.
    const topClipped = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 80, y: 14 },
          { x: 220, y: 14 },
        ],
        labelPoint: { x: 150, y: 14 },
        isBackEdge: false,
      },
      [],
      44,
      16,
      { width: 320, height: 110 },
      4,
    );
    assert.equal(topClipped.mode, "inline_halo");
    assert.ok(topClipped.box.y >= 2);

    // Horizontal edge colliding with an overhead node (+2px margin) automatically falls back to inline_halo.
    const blockedByNode = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 124, y: 52 },
          { x: 196, y: 52 },
        ],
        labelPoint: { x: 160, y: 52 },
        isBackEdge: false,
      },
      [...lrNodes, { x: 130, y: 10, width: 60, height: 20 }],
      44,
      16,
      { width: 320, height: 110 },
      4,
    );
    assert.equal(blockedByNode.mode, "inline_halo");
    assert.equal(blockedByNode.box.centerY, 52);

    // Vertical forward edge, back-edge, and short (< 12px) horizontal edge all use inline_halo.
    const vertical = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 100, y: 20 },
          { x: 100, y: 90 },
        ],
        labelPoint: { x: 100, y: 55 },
        isBackEdge: false,
      },
      [],
      44,
      16,
      { width: 240, height: 120 },
      4,
    );
    assert.equal(vertical.mode, "inline_halo");

    const backEdge = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 60, y: 90 },
          { x: 200, y: 90 },
        ],
        labelPoint: { x: 130, y: 90 },
        isBackEdge: true,
      },
      [],
      44,
      16,
      { width: 260, height: 120 },
      4,
    );
    assert.equal(backEdge.mode, "inline_halo");

    // Narrow canvas clamps width and horizontal bounds cleanly while preserving padX = 4.
    const narrow = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 10, y: 50 },
          { x: 70, y: 50 },
        ],
        labelPoint: { x: 40, y: 50 },
        isBackEdge: false,
      },
      [],
      140,
      16,
      { width: 80, height: 100 },
      4,
    );
    assert.equal(narrow.mode, "above_line");
    assert.equal(narrow.box.x, 2);
    assert.equal(narrow.box.width, 76);
    assert.equal(narrow.box.x + narrow.box.width, 78);
    assert.equal(narrow.box.textMaxWidth, 68);
  });

  test("flowchart edge-label placement avoids parallel/self edge collisions and reserves chevron clearance on compact horizontal inline halos", () => {
    // 1. Parallel LR edges (y = 32.8 / 46 / 59.2): middle edge's above_line box would cross the upper edge -> inline_halo.
    const upperEdge = [
      { x: 120, y: 32.8 },
      { x: 192, y: 32.8 },
    ];
    const middleEdge = [
      { x: 120, y: 46 },
      { x: 192, y: 46 },
    ];
    const lowerEdge = [
      { x: 120, y: 59.2 },
      { x: 192, y: 59.2 },
    ];
    const middlePlacement = resolveFlowchartEdgeLabelPlacement(
      { points: middleEdge, labelPoint: { x: 156, y: 46 }, isBackEdge: false },
      [],
      36,
      16,
      { width: 320, height: 120 },
      4,
      [upperEdge, lowerEdge],
    );
    assert.equal(middlePlacement.mode, "inline_halo");
    assert.equal(middlePlacement.box.centerY, 46);

    // Upper edge has nothing above it -> cleanly floats above_line.
    const upperPlacement = resolveFlowchartEdgeLabelPlacement(
      { points: upperEdge, labelPoint: { x: 156, y: 32.8 }, isBackEdge: false },
      [],
      36,
      16,
      { width: 320, height: 120 },
      4,
      [middleEdge, lowerEdge],
    );
    assert.equal(upperPlacement.mode, "above_line");

    // 2. TB elbow polyline whose own vertical stub passes above the horizontal bar -> falls back to inline_halo.
    const tbElbow = [
      { x: 140, y: 20 },
      { x: 140, y: 60 },
      { x: 100, y: 60 },
      { x: 100, y: 100 },
    ];
    const elbowPlacement = resolveFlowchartEdgeLabelPlacement(
      { points: tbElbow, labelPoint: { x: 128, y: 60 }, isBackEdge: false },
      [],
      36,
      16,
      { width: 240, height: 140 },
      4,
    );
    assert.equal(elbowPlacement.mode, "inline_halo");

    // 3. Compact 22px horizontal edge (x = 108..130): inline_halo reserves FLOWCHART_CHEVRON_SIZE*2 + 4 = 16px,
    // leaving 6px < 14px minimum -> width = 0 so the open V chevron (x = 124..130) is never obscured.
    const compactNodes = [
      { x: 12, y: 12, width: 96, height: 44 },
      { x: 130, y: 12, width: 96, height: 44 },
    ];
    const compactPlacement = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 108, y: 34 },
          { x: 130, y: 34 },
        ],
        labelPoint: { x: 119, y: 34 },
        isBackEdge: false,
      },
      compactNodes,
      30,
      16,
      { width: 240, height: 68 },
      4,
    );
    assert.equal(compactPlacement.mode, "inline_halo");
    assert.equal(compactPlacement.box.width, 0);
    assert.equal(compactPlacement.box.textMaxWidth, 0);

    // 4. Standard 56px & 72px LR forward edges trim `above_line` cleanly between flanking cards (52px / 68px, unbroken line)
    // instead of prematurely kicking moderate labels down to a narrower `inline_halo`; forced `inline_halo` still caps
    // width to preserve chevron clearance (40px un-inset / 32px after 4px tip inset).
    const standardNodes = [
      { x: 24, y: 12, width: 96, height: 44 },
      { x: 176, y: 12, width: 96, height: 44 },
    ];
    const trimmedAbove56 = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 120, y: 34 },
          { x: 176, y: 34 },
        ],
        labelPoint: { x: 148, y: 34 },
        isBackEdge: false,
      },
      standardNodes,
      64,
      16,
      { width: 300, height: 68 },
      4,
    );
    assert.equal(trimmedAbove56.mode, "above_line");
    assert.equal(trimmedAbove56.box.width, 52);
    assert.equal(trimmedAbove56.box.textMaxWidth, 44);

    const lr72Nodes = [
      { x: 24, y: 24, width: 96, height: 44 },
      { x: 192, y: 24, width: 96, height: 44 },
    ];
    const trimmedAbove72 = resolveFlowchartEdgeLabelPlacement(
      {
        points: insetFlowchartArrowTip([
          { x: 120, y: 46 },
          { x: 192, y: 46 },
        ]),
        labelPoint: { x: 156, y: 46 },
        isBackEdge: false,
      },
      lr72Nodes,
      78,
      16,
      { width: 320, height: 92 },
      4,
    );
    assert.equal(trimmedAbove72.mode, "above_line");
    assert.equal(trimmedAbove72.box.width, 68);
    assert.equal(trimmedAbove72.box.textMaxWidth, 60);

    // R5 Must fix: 7-node LR cycle (snug 48px gap) keeps 41px labels as unbroken `above_line` (textMaxWidth = 33).
    const lr7Cycle = layoutUiFlowchart(
      "LR",
      Array.from({ length: 7 }, (_, i) => ({
        id: `n${i}`,
        label: i === 0 ? "构建流水线入口服务" : `节点${i + 1}`,
        shape: "rounded" as const,
        tone: "neutral" as const,
      })),
      [
        ...Array.from({ length: 6 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}`, label: "待审核" })),
        { from: "n6", to: "n0", label: "回退", dashed: true },
      ],
    );
    const lr7Polys = lr7Cycle.edges.map((e) => insetFlowchartArrowTip(e.points));
    for (let idx = 0; idx < 6; idx++) {
      const p = resolveFlowchartEdgeLabelPlacement(
        { ...lr7Cycle.edges[idx]!, points: lr7Polys[idx]! },
        lr7Cycle.nodes,
        41,
        16,
        { width: lr7Cycle.width, height: lr7Cycle.height },
        4,
        lr7Polys.filter((_, otherIdx) => otherIdx !== idx),
      );
      assert.equal(p.mode, "above_line");
      assert.equal(p.box.width, 41);
      assert.equal(p.box.textMaxWidth, 33);
    }

    // R4 Should fix #3: non-terminal TB elbow whose `above_line` would be trimmed narrower than `inline_halo`
    // (e.g. 53px vs full 74px) must prefer full-width `inline_halo` instead of unnecessarily shrinking text.
    const wideDiamondElbow = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 160, y: 62 },
          { x: 160, y: 100 },
          { x: 80, y: 100 },
          { x: 80, y: 124 },
        ],
        labelPoint: { x: 120, y: 100 },
        isBackEdge: false,
      },
      [{ x: 148.5, y: 24, width: 157, height: 66 }],
      74,
      16,
      { width: 420, height: 200 },
      4,
    );
    assert.equal(wideDiamondElbow.mode, "inline_halo");
    assert.equal(wideDiamondElbow.box.width, 74);
    assert.equal(wideDiamondElbow.box.textMaxWidth, 66);

    const cappedInline = resolveFlowchartEdgeLabelPlacement(
      {
        points: [
          { x: 120, y: 34 },
          { x: 176, y: 34 },
        ],
        labelPoint: { x: 148, y: 34 },
        isBackEdge: true,
      },
      standardNodes,
      64,
      16,
      { width: 300, height: 68 },
      4,
    );
    assert.equal(cappedInline.mode, "inline_halo");
    assert.equal(cappedInline.box.width, 40);
    assert.equal(cappedInline.box.textMaxWidth, 32);
    assert.ok(cappedInline.box.x + cappedInline.box.width <= 176 - FLOWCHART_CHEVRON_SIZE - 2);

    // 5. Real 3-node TB diamond branch layout: both opposite-side branches turn at symmetric mid-gap Y,
    // and their labels sit cleanly visible (either floating above unbroken horizontal bars or inline without 16px deduction).
    const tbBranchLayout = layoutUiFlowchart(
      "TB",
      [
        { id: "check", label: "检查通过?", shape: "diamond", tone: "warning" },
        { id: "fail", label: "修复问题", shape: "rect", tone: "error" },
        { id: "pass", label: "生成安装包", shape: "rect", tone: "success" },
      ],
      [
        { from: "check", to: "fail", label: "不通过" },
        { from: "check", to: "pass", label: "已通过" },
      ],
    );
    const tbBounds = { width: tbBranchLayout.width, height: tbBranchLayout.height };
    const tbAllPolylines = tbBranchLayout.edges.map((e) => insetFlowchartArrowTip(e.points));
    for (let idx = 0; idx < tbBranchLayout.edges.length; idx++) {
      const edgeLayout = tbBranchLayout.edges[idx]!;
      const placement = resolveFlowchartEdgeLabelPlacement(
        { ...edgeLayout, points: tbAllPolylines[idx]! },
        tbBranchLayout.nodes,
        42,
        16,
        tbBounds,
        4,
        tbAllPolylines.filter((_, otherIdx) => otherIdx !== idx),
      );
      assert.equal(placement.box.width, 42);
      assert.equal(placement.box.textMaxWidth, 34);
    }

    // 6. insetFlowchartArrowTip gives all 4 directions a 4px breathing gap while guarding ultra-short segments.
    assert.equal(FLOWCHART_ARROW_TIP_GAP, 4);
    assert.deepEqual(
      insetFlowchartArrowTip([
        { x: 100, y: 50 },
        { x: 172, y: 50 },
      ]),
      [
        { x: 100, y: 50 },
        { x: 168, y: 50 },
      ],
    );
    assert.deepEqual(
      insetFlowchartArrowTip([
        { x: 50, y: 20 },
        { x: 50, y: 68 },
      ]),
      [
        { x: 50, y: 20 },
        { x: 50, y: 64 },
      ],
    );
    // Short 8px segment only insets by 2px so remaining shaft stays >= FLOWCHART_CHEVRON_SIZE (6px).
    assert.deepEqual(
      insetFlowchartArrowTip([
        { x: 10, y: 20 },
        { x: 18, y: 20 },
      ]),
      [
        { x: 10, y: 20 },
        { x: 16, y: 20 },
      ],
    );
    // Degenerate 5px segment (<= FLOWCHART_CHEVRON_SIZE) does not inset or invert.
    assert.deepEqual(
      insetFlowchartArrowTip([
        { x: 10, y: 20 },
        { x: 15, y: 20 },
      ]),
      [
        { x: 10, y: 20 },
        { x: 15, y: 20 },
      ],
    );
    // Forced inline_halo on a 56px LR edge after 4px tip inset (120..172, anchor=148) still reserves chevron clearance (width = 32).
    const insetStandardInline = resolveFlowchartEdgeLabelPlacement(
      {
        points: insetFlowchartArrowTip([
          { x: 120, y: 34 },
          { x: 176, y: 34 },
        ]),
        labelPoint: { x: 148, y: 34 },
        isBackEdge: true,
      },
      standardNodes,
      64,
      16,
      { width: 300, height: 68 },
      4,
    );
    assert.equal(insetStandardInline.mode, "inline_halo");
    assert.equal(insetStandardInline.box.width, 32);
    assert.ok(insetStandardInline.box.x + insetStandardInline.box.width <= 172 - FLOWCHART_CHEVRON_SIZE - 2);

    // 7. Must fix #2: 9-node TB chain now fits snug 36px spacing keeping all labels visible clear of chevrons,
    // while an 11-node TB chain triggers genuine 22px compact spacing where vertical terminal inline_halo omits
    // the label (width=0) instead of painting over the open V chevron.
    const chain9Tb = layoutUiFlowchart(
      "TB",
      Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, label: `阶段 ${i + 1}`, shape: "rounded", tone: "neutral" })),
      Array.from({ length: 8 }, (_, i) => ({ from: `t${i}`, to: `t${i + 1}`, label: `步${i + 1}` })),
    );
    const chain9Polys = chain9Tb.edges.map((e) => insetFlowchartArrowTip(e.points));
    const firstSnugTb = resolveFlowchartEdgeLabelPlacement(
      { ...chain9Tb.edges[0]!, points: chain9Polys[0]! },
      chain9Tb.nodes,
      36,
      16,
      { width: chain9Tb.width, height: chain9Tb.height },
      4,
      chain9Polys.slice(1),
    );
    assert.equal(firstSnugTb.box.width, 36);
    assert.ok(firstSnugTb.box.y + firstSnugTb.box.height <= chain9Polys[0]![1]!.y - FLOWCHART_CHEVRON_SIZE - 2);

    const chain11Tb = layoutUiFlowchart(
      "TB",
      Array.from({ length: 11 }, (_, i) => ({
        id: `c${i}`,
        label: `阶段 ${i + 1}`,
        shape: "rounded",
        tone: "neutral",
      })),
      Array.from({ length: 10 }, (_, i) => ({ from: `c${i}`, to: `c${i + 1}`, label: `步${i + 1}` })),
    );
    const chain11Polys = chain11Tb.edges.map((e) => insetFlowchartArrowTip(e.points));
    const firstCompactTb = resolveFlowchartEdgeLabelPlacement(
      { ...chain11Tb.edges[0]!, points: chain11Polys[0]! },
      chain11Tb.nodes,
      36,
      16,
      { width: chain11Tb.width, height: chain11Tb.height },
      4,
      chain11Polys.slice(1),
    );
    assert.equal(firstCompactTb.box.width, 0);

    // Medium 32px vertical terminal segment (y=56..84 after 4px inset, chevron y=78..84, clear [60, 76]):
    // shifts centerY up so the 16px label fits cleanly above the chevron without covering it.
    const shiftedVert = resolveFlowchartEdgeLabelPlacement(
      {
        points: insetFlowchartArrowTip([
          { x: 100, y: 56 },
          { x: 100, y: 88 },
        ]),
        labelPoint: { x: 100, y: 72 },
        isBackEdge: false,
      },
      [],
      40,
      16,
      { width: 200, height: 140 },
      4,
    );
    assert.equal(shiftedVert.mode, "inline_halo");
    assert.equal(shiftedVert.box.width, 40);
    assert.ok(shiftedVert.box.y + shiftedVert.box.height <= 84 - FLOWCHART_CHEVRON_SIZE - 2);

    // 8. Must fix #3: symmetric TB diamond fork with long 110x16 labels must cap symmetrically with >= 6px gap (zero overlap).
    const longPeerAnchors = tbBranchLayout.edges.map((e) => e.labelPoint!);
    const longPlaced: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }[] =
      [];
    for (let idx = 0; idx < tbBranchLayout.edges.length; idx++) {
      const p = resolveFlowchartEdgeLabelPlacement(
        { ...tbBranchLayout.edges[idx]!, points: tbAllPolylines[idx]! },
        tbBranchLayout.nodes,
        110,
        16,
        tbBounds,
        4,
        tbAllPolylines.filter((_, otherIdx) => otherIdx !== idx),
        longPeerAnchors.filter((_, otherIdx) => otherIdx !== idx),
        longPlaced,
      );
      assert.ok(p.box.width >= 30, `expected readable capped label width, got ${p.box.width}`);
      longPlaced.push(p.box);
    }
    assert.equal(longPlaced.length, 2);
    const [leftBox, rightBox] =
      longPlaced[0]!.x <= longPlaced[1]!.x ? [longPlaced[0]!, longPlaced[1]!] : [longPlaced[1]!, longPlaced[0]!];
    assert.ok(
      leftBox.x + leftBox.width + 4 <= rightBox.x,
      `symmetric fork labels must not overlap: left=[${leftBox.x},${leftBox.x + leftBox.width}], right=[${rightBox.x},${rightBox.x + rightBox.width}]`,
    );

    // 9. Should fix #1: wide 210x52 diamond horizontal arrival expands arrow tip gap so neither chevron wing enters the rhombus.
    const wideDiamond = { x: 100, y: 40, width: 210, height: 52, shape: "diamond" as const };
    const cx = wideDiamond.x + wideDiamond.width / 2;
    const cy = wideDiamond.y + wideDiamond.height / 2;
    const hw = wideDiamond.width / 2;
    const hh = wideDiamond.height / 2;
    const entryY = wideDiamond.y + wideDiamond.height * 0.32;
    const entryX = cx - hw * (1 - Math.abs(entryY - cy) / hh);
    const dynamicGap = computeFlowchartArrowTipGap({ x: entryX, y: entryY }, "right", wideDiamond);
    assert.ok(dynamicGap >= 12, `expected dynamic gap >= 12 for 210x52 diamond, got ${dynamicGap}`);
    const insetWide = insetFlowchartArrowTip(
      [
        { x: 20, y: entryY },
        { x: entryX, y: entryY },
      ],
      dynamicGap,
    );
    const chevron = computeFlowchartOpenChevron(insetWide[1]!, "right");
    for (const pt of chevron) {
      const rhombusMetric = Math.abs(pt.x - cx) / hw + Math.abs(pt.y - cy) / hh;
      assert.ok(rhombusMetric >= 1, `chevron point (${pt.x},${pt.y}) entered wide diamond: metric=${rhombusMetric}`);
    }

    // 10. R2 Must fix: compact TB diamond fork (D->A, D->B, A->1..7) with 52x16 elbow labels must never paint inline_halo over its own chevron.
    const compactForkNodes = [
      { id: "d", label: "检查通过?", shape: "diamond" as const, tone: "warning" as const },
      { id: "a", label: "分支 A", shape: "rounded" as const, tone: "neutral" as const },
      { id: "b", label: "分支 B", shape: "rounded" as const, tone: "neutral" as const },
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `n${i + 1}`,
        label: `步骤 ${i + 1}`,
        shape: "rounded" as const,
        tone: "neutral" as const,
      })),
    ];
    const compactForkEdges = [
      { from: "d", to: "a", label: "通过分支" },
      { from: "d", to: "b", label: "拒绝分支" },
      { from: "a", to: "n1" },
      ...Array.from({ length: 6 }, (_, i) => ({ from: `n${i + 1}`, to: `n${i + 2}` })),
    ];
    const compactFork = layoutUiFlowchart("TB", compactForkNodes, compactForkEdges);
    const compactForkPolys = compactFork.edges.map((e) => insetFlowchartArrowTip(e.points));
    for (const branchIdx of [0, 1] as const) {
      const edgeLayout = compactFork.edges[branchIdx]!;
      const poly = compactForkPolys[branchIdx]!;
      const placement = resolveFlowchartEdgeLabelPlacement(
        { ...edgeLayout, points: poly },
        compactFork.nodes,
        52,
        16,
        { width: compactFork.width, height: compactFork.height },
        4,
        compactForkPolys.filter((_, i) => i !== branchIdx),
      );
      if (placement.box.width > 0 && placement.mode === "inline_halo") {
        const chev = computeFlowchartOpenChevron(poly[poly.length - 1]!, edgeLayout.arrowDirection);
        const chevMinX = Math.min(...chev.map((p) => p.x));
        const chevMaxX = Math.max(...chev.map((p) => p.x));
        const chevMinY = Math.min(...chev.map((p) => p.y));
        const chevMaxY = Math.max(...chev.map((p) => p.y));
        const overlapsChevron =
          placement.box.x < chevMaxX + 1 &&
          placement.box.x + placement.box.width > chevMinX - 1 &&
          placement.box.y < chevMaxY + 1 &&
          placement.box.y + placement.box.height > chevMinY - 1;
        assert.equal(overlapsChevron, false, `compact fork branch #${branchIdx} halo overlaps chevron`);
      }
    }

    // 11. R2 Should fix: extreme vertically compressed wide diamond (210x20.6) needs > 32px pullback so self-loop chevron wings stay outside.
    const flatDiamond = { x: 20, y: 10, width: 210, height: 20.6, shape: "diamond" as const };
    const fcx = flatDiamond.x + flatDiamond.width / 2;
    const fcy = flatDiamond.y + flatDiamond.height / 2;
    const fhw = flatDiamond.width / 2;
    const fhh = flatDiamond.height / 2;
    const loopEndY = flatDiamond.y + flatDiamond.height * 0.76;
    const loopEndX = fcx + fhw * (1 - Math.abs(loopEndY - fcy) / fhh);
    const flatGap = computeFlowchartArrowTipGap({ x: loopEndX, y: loopEndY }, "left", flatDiamond);
    assert.ok(flatGap > 32, `expected dynamic gap > 32 for 210x20.6 diamond, got ${flatGap}`);
    const insetFlat = insetFlowchartArrowTip(
      [
        { x: loopEndX + flatGap + 20, y: loopEndY },
        { x: loopEndX, y: loopEndY },
      ],
      flatGap,
    );
    for (const pt of computeFlowchartOpenChevron(insetFlat[1]!, "left")) {
      const metric = Math.abs(pt.x - fcx) / fhw + Math.abs(pt.y - fcy) / fhh;
      assert.ok(metric >= 1, `flat diamond self-loop wing entered rhombus: metric=${metric}`);
    }
  });

  test("resolveUiFallbackDisplayText strips compiler raw snippets while preserving explicit human prose including bracketed prefixes", () => {
    assert.equal(resolveUiFallbackDisplayText(""), "");
    assert.equal(resolveUiFallbackDisplayText("   "), "");

    // Compiler raw-input fallbacks (malformed JSON, valid JSON without fallbackText/title, non-object JSON, >4096 chars).
    const malformedRaw = '  {"version": 1, "root": {';
    const malformedRes = compileUiBlock(malformedRaw);
    assert.equal(malformedRes.ok, false);
    assert.equal(resolveUiFallbackDisplayText(malformedRes.fallbackText, malformedRaw), "");

    const missingFallbackRaw = '{"version":1,"root":{"type":"unknown_node"}}';
    const missingFallbackRes = compileUiBlock(missingFallbackRaw);
    assert.equal(missingFallbackRes.ok, false);
    assert.equal(resolveUiFallbackDisplayText(missingFallbackRes.fallbackText, missingFallbackRaw), "");

    const arrayRaw = '[{"id":"a"}]';
    const arrayRes = compileUiBlock(arrayRaw);
    assert.equal(arrayRes.ok, false);
    assert.equal(resolveUiFallbackDisplayText(arrayRes.fallbackText, arrayRaw), "");

    const hugeRaw = `{"version":1,"pad":"${"x".repeat(4500)}","root":{"type":"bad"}}`;
    const hugeRes = compileUiBlock(hugeRaw);
    assert.equal(hugeRes.ok, false);
    assert.equal(resolveUiFallbackDisplayText(hugeRes.fallbackText, hugeRaw), "");

    // Explicit human-provided fallbackText is ALWAYS preserved, even with numeric/date bracket prefixes.
    const bracketedNumberRaw = '{"version":1,"fallbackText":"[1] 请先保存，再重试","root":{"type":"bad"}}';
    const bracketedNumberRes = compileUiBlock(bracketedNumberRaw);
    assert.equal(bracketedNumberRes.ok, false);
    assert.equal(
      resolveUiFallbackDisplayText(bracketedNumberRes.fallbackText, bracketedNumberRaw),
      "[1] 请先保存，再重试",
    );

    const bracketedDateRaw = '{"version":1,"fallbackText":"[2026-12-23] 复核完成","root":{"type":"bad"}}';
    const bracketedDateRes = compileUiBlock(bracketedDateRaw);
    assert.equal(bracketedDateRes.ok, false);
    assert.equal(
      resolveUiFallbackDisplayText(bracketedDateRes.fallbackText, bracketedDateRaw),
      "[2026-12-23] 复核完成",
    );

    // Direct explicit fallback strings without raw source (e.g. structured ContentBlockEnvelope).
    assert.equal(resolveUiFallbackDisplayText("[1] 请先保存，再重试"), "[1] 请先保存，再重试");
    assert.equal(resolveUiFallbackDisplayText("[2026-12-23] 复核完成"), "[2026-12-23] 复核完成");
    assert.equal(
      resolveUiFallbackDisplayText("本轮共完成 18 个任务，还有 2 个任务待处理。"),
      "本轮共完成 18 个任务，还有 2 个任务待处理。",
    );
    assert.equal(resolveUiFallbackDisplayText("  [Summary]: 18 tasks completed  "), "[Summary]: 18 tasks completed");
  });
});

describe("Stage 5.2: streaming partial resolution and L3 vector canvas runtime helpers", () => {
  test("resolvePrecompiledUiResult rejects partial entries while resolveStreamingPartialUiResult validates and hits partial fences", () => {
    const partialBody =
      '{"version":1,"title":"Stream","root":{"type":"card","title":"Live","children":[{"type":"text","content":"Hello"}]';
    const streamingMd = `\`\`\`suco-ui\n${partialBody}`;
    const entries = precompileStreamingAssistantUiBlocks(streamingMd);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.partial, true);
    assert.equal(entries[0]!.result.ok, true);

    // Closed/final resolver MUST reject partial === true even if rawHash happens to match!
    assert.equal(resolvePrecompiledUiResult(entries, "fence", 0, partialBody), null);

    // Streaming partial resolver hits index 0 without checking rawHash against fast-growing block.code.
    const hit = resolveStreamingPartialUiResult(entries, 0);
    assert.ok(hit !== null && hit.ok === true);
    assert.equal(hit.doc.title, "Stream");

    // Out-of-range or mismatched index returns null.
    assert.equal(resolveStreamingPartialUiResult(entries, 1), null);
    assert.equal(resolveStreamingPartialUiResult(entries, -1), null);
    assert.equal(resolveStreamingPartialUiResult(entries, 4), null);
    assert.equal(resolveStreamingPartialUiResult(entries, 0.5), null);

    // Non-partial closed entry is NOT returned by resolveStreamingPartialUiResult.
    const closedMd = `\`\`\`suco-ui\n{"version":1,"fallbackText":"ok","root":{"type":"text","content":"Final"}}\n\`\`\``;
    const closedEntries = precompileStreamingAssistantUiBlocks(closedMd);
    assert.equal(closedEntries.length, 1);
    assert.equal(closedEntries[0]!.partial, undefined);
    assert.equal(resolveStreamingPartialUiResult(closedEntries, 0), null);

    // Tampered partial entry (bad nodeCount, non-fence source, ok: false, prototype pollution) MUST be rejected.
    const tamperedNodeCount = structuredClone(entries);
    if (tamperedNodeCount[0]!.result.ok) {
      (tamperedNodeCount[0]!.result.doc as { nodeCount: number }).nodeCount = 999;
    }
    assert.equal(resolveStreamingPartialUiResult(tamperedNodeCount, 0), null);

    const wrongSource = [{ ...structuredClone(entries[0]!), source: "block" }];
    assert.equal(resolveStreamingPartialUiResult(wrongSource, 0), null);

    const failedPartial = [
      {
        source: "fence",
        index: 0,
        rawHash: entries[0]!.rawHash,
        partial: true,
        result: { ok: false, reason: "bad", fallbackText: "x" },
      },
    ];
    assert.equal(resolveStreamingPartialUiResult(failedPartial, 0), null);
  });

  test("hasDynamicCanvasSpecs distinguishes purely static 9-primitive canvases from dynamic templates, expressions, and visibleWhen", () => {
    const staticCompile = compileUiBlock(
      JSON.stringify({
        version: 1,
        fallbackText: "Static vector diagram",
        root: {
          type: "canvas",
          title: "Static Diagram",
          width: 400,
          height: 240,
          background: "card",
          primitives: [
            { kind: "rect", x: 10, y: 10, width: 80, height: 40, radius: 6, fill: "primary", stroke: "border" },
            { kind: "circle", cx: 140, cy: 40, r: 20, fill: "#3b82f6" },
            { kind: "ellipse", cx: 220, cy: 40, rx: 30, ry: 18, rotation: 30, stroke: "chart-2" },
            { kind: "line", x1: 20, y1: 100, x2: 180, y2: 100, stroke: "foreground", arrowStart: true, arrowEnd: true },
            {
              kind: "polyline",
              points: [
                { x: 20, y: 140 },
                { x: 90, y: 120 },
                { x: 160, y: 140 },
              ],
              stroke: "success",
              arrowEnd: true,
            },
            {
              kind: "polygon",
              points: [
                { x: 220, y: 100 },
                { x: 260, y: 140 },
                { x: 200, y: 150 },
              ],
              fill: "warning",
            },
            { kind: "path", d: "M 280 80 L 340 80 Q 360 110 340 140 Z", fill: "chart-4", fillRule: "evenodd" },
            { kind: "arc", cx: 320, cy: 190, r: 24, startAngle: 0, endAngle: 270, stroke: "link" },
            { kind: "text", x: 20, y: 210, content: "Static Label", weight: 600, align: "left", baseline: "middle" },
          ],
        },
      }),
    );
    assert.equal(staticCompile.ok, true);
    const staticCanvas = staticCompile.doc.root as UiCanvasNode;
    assert.equal(hasDynamicCanvasSpecs(staticCanvas), false);

    // Dynamic title template -> true
    assert.equal(hasDynamicCanvasSpecs({ ...staticCanvas, title: "Angle {{deg}}°" }), true);
    // Dynamic background template -> true
    assert.equal(hasDynamicCanvasSpecs({ ...staticCanvas, background: "{{bg}}" }), true);
    // Dynamic text content template -> true
    const withDynText = compileUiBlock(
      JSON.stringify({
        version: 1,
        initialState: { v: 42 },
        fallbackText: "dyn text",
        root: {
          type: "canvas",
          width: 200,
          height: 100,
          primitives: [{ kind: "text", x: 10, y: 20, content: "Val={{v}}" }],
        },
      }),
    );
    assert.equal(withDynText.ok, true);
    assert.equal(hasDynamicCanvasSpecs(withDynText.doc.root as UiCanvasNode), true);

    // Dynamic numeric expr + visibleWhen + dynamic color expr -> true
    const withDynExpr = compileUiBlock(
      JSON.stringify({
        version: 1,
        initialState: { radius: 24, show: true },
        fallbackText: "dyn circle",
        root: {
          type: "canvas",
          width: 240,
          height: 160,
          primitives: [
            {
              kind: "circle",
              cx: 120,
              cy: 80,
              r: { expr: "radius * 1.5" },
              fill: { expr: "show ? 'primary' : 'muted'" },
              visibleWhen: { stateKey: "show", equals: true },
            },
          ],
        },
      }),
    );
    assert.equal(withDynExpr.ok, true);
    const dynCanvas = withDynExpr.doc.root as UiCanvasNode;
    assert.equal(hasDynamicCanvasSpecs(dynCanvas), true);

    const snap = evaluateUiRenderSnapshot(withDynExpr.doc, { radius: 24, show: true });
    const circle = dynCanvas.primitives[0]!;
    assert.equal(circle.kind, "circle");
    assert.equal(resolveCanvasNumeric(circle.r, snap, { nonNegative: true }), 36);
    assert.equal(
      resolveUiColorForClient(circle.fill, snap, (tok) => (tok === "primary" ? "#ff5500" : undefined)),
      "#ff5500",
    );
  });

  test("canvas numeric validation, clamping, degToRad, and arbitrary-angle open V chevron geometry", () => {
    const emptySnap = { exprValues: new Map<string, never>() };

    // Dimensions, opacity, strokeWidth clamping.
    assert.deepEqual(clampCanvasDimensions(10, 10), { width: UI_CANVAS_MIN_WIDTH, height: UI_CANVAS_MIN_HEIGHT });
    assert.deepEqual(clampCanvasDimensions(9999, 9999), { width: UI_CANVAS_MAX_WIDTH, height: UI_CANVAS_MAX_HEIGHT });
    assert.deepEqual(clampCanvasDimensions(Number.NaN, Number.POSITIVE_INFINITY), {
      width: UI_CANVAS_MIN_WIDTH,
      height: UI_CANVAS_MIN_HEIGHT,
    });
    assert.equal(clampCanvasOpacity(undefined), 1);
    assert.equal(clampCanvasOpacity(-0.2), 0);
    assert.equal(clampCanvasOpacity(1.5), 1);
    assert.equal(clampCanvasOpacity(0.45), 0.45);
    assert.equal(clampCanvasStrokeWidth(undefined), 1.5);
    assert.equal(clampCanvasStrokeWidth(0.1), 0.5);
    assert.equal(clampCanvasStrokeWidth(30), 16);

    // Numeric safety checks (finite, <= UI_CANVAS_MAX_COORD, optional nonNegative).
    assert.equal(resolveCanvasNumeric(-0, emptySnap), 0);
    assert.equal(Object.is(resolveCanvasNumeric(-0, emptySnap), 0), true);
    assert.equal(resolveCanvasNumeric(UI_CANVAS_MAX_COORD, emptySnap), UI_CANVAS_MAX_COORD);
    assert.equal(resolveCanvasNumeric(UI_CANVAS_MAX_COORD + 1, emptySnap), null);
    assert.equal(resolveCanvasNumeric(-UI_CANVAS_MAX_COORD - 1, emptySnap), null);
    assert.equal(resolveCanvasNumeric(Number.NaN, emptySnap), null);
    assert.equal(resolveCanvasNumeric(-5, emptySnap), -5);
    assert.equal(resolveCanvasNumeric(-5, emptySnap, { nonNegative: true }), null);
    assert.equal(resolveCanvasNumeric(0, emptySnap, { nonNegative: true }), 0);

    // degToRad conversions.
    assert.equal(degToRad(0), 0);
    assert.equal(degToRad(Number.NaN), 0);
    assert.ok(Math.abs(degToRad(90) - Math.PI / 2) < 1e-12);
    assert.ok(Math.abs(degToRad(-180) + Math.PI) < 1e-12);

    // Arbitrary-angle open V chevron geometry (horizontal right + 45° diagonal + degenerate).
    const rightChevron = computeCanvasOpenChevron({ x: 0, y: 50 }, { x: 100, y: 50 }, 1.5);
    assert.ok(rightChevron !== null);
    assert.deepEqual(rightChevron[1], { x: 100, y: 50 });
    assert.ok(rightChevron[0].x < 100 && rightChevron[2].x < 100);
    assert.ok(Math.abs((rightChevron[0].y + rightChevron[2].y) / 2 - 50) < 1e-9);
    assert.ok(rightChevron[0].y > 50 && rightChevron[2].y < 50);

    const diagChevron = computeCanvasOpenChevron({ x: 0, y: 0 }, { x: 100, y: 100 }, 2);
    assert.ok(diagChevron !== null);
    assert.deepEqual(diagChevron[1], { x: 100, y: 100 });
    // Both wings should sit equidistant from the apex and behind the tip along (1, 1).
    const d0 = Math.hypot(diagChevron[0].x - 100, diagChevron[0].y - 100);
    const d2 = Math.hypot(diagChevron[2].x - 100, diagChevron[2].y - 100);
    assert.ok(Math.abs(d0 - d2) < 1e-9);
    assert.ok(diagChevron[0].x + diagChevron[0].y < 200);
    assert.ok(diagChevron[2].x + diagChevron[2].y < 200);

    // Degenerate zero-length / tiny segment produces null chevron.
    assert.equal(computeCanvasOpenChevron({ x: 10, y: 10 }, { x: 10, y: 10 }), null);
    assert.equal(computeCanvasOpenChevron({ x: 10, y: 10 }, { x: 11, y: 10 }), null);

    // Segment trimming for arrows preserves direction and never inverts short double-headed arrows.
    const unchanged = trimCanvasSegmentForArrows({ x: 0, y: 0 }, { x: 100, y: 0 });
    assert.deepEqual(unchanged, { start: { x: 0, y: 0 }, end: { x: 100, y: 0 } });

    const bothShort = trimCanvasSegmentForArrows(
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { arrowStart: true, arrowEnd: true, strokeWidth: 8 },
    );
    assert.ok(bothShort.start.x > 0 && bothShort.start.x < bothShort.end.x && bothShort.end.x < 4);

    // Polyline arrow trimming skips trailing duplicate points to compute true terminal direction.
    const polyRes = trimCanvasPolylineForArrowEnd(
      [
        { x: 0, y: 0 },
        { x: 0, y: 50 },
        { x: 60, y: 50 },
        { x: 60, y: 50 },
      ],
      1.5,
    );
    assert.ok(polyRes.chevron !== null);
    assert.deepEqual(polyRes.chevron[1], { x: 60, y: 50 });
    assert.ok(polyRes.points[polyRes.points.length - 1]!.x < 60);
    assert.equal(polyRes.points[polyRes.points.length - 1]!.y, 50);

    // All-identical polyline degrades cleanly with no chevron.
    const degPoly = trimCanvasPolylineForArrowEnd([
      { x: 5, y: 5 },
      { x: 5, y: 5 },
    ]);
    assert.equal(degPoly.chevron, null);
  });

  test("Stage 5b-2 (M4): preserveUnknownTouched retains user-touched keys pruned during partial streaming until authoritative doc arrives", () => {
    const store = createUiBlockStateStore(8);
    const key = uiBlockStateKey("t-m4", "item-m4", "fence", 0)!;

    // 1. User toggled `keep = true` (stored as touched in shared cache).
    store.set(key, { keep: true, mode: "fast" }, new Set(["keep"]));

    // 2. Partial streaming doc temporarily prunes `keep` (e.g. its toggle/visibleWhen wasn't finished streaming yet).
    const partialDoc = {
      initialState: { mode: "slow", extra: 1 },
    };
    const partialSnap = store.loadSnapshot(key, partialDoc, { preserveUnknownTouched: true });
    assert.equal(partialSnap.state.keep, true, "touched key pruned from partial doc must survive in state");
    assert.equal(partialSnap.state.mode, "slow", "untouched key adopts partial doc default");
    assert.equal(partialSnap.state.extra, 1);
    assert.deepEqual([...partialSnap.touched], ["keep"]);
    // Shared store must NOT be mutated or pruned during partial load.
    assert.deepEqual(store.get(key), { keep: true, mode: "fast" });
    assert.deepEqual([...(store.getTouched(key) ?? [])], ["keep"]);

    // 3. Subsequent partial update still omitting `keep` keeps `keep: true` in component-local reconciliation too.
    const partialSnap2 = reconcileUiBlockStateSnapshot(
      partialSnap.state,
      { initialState: { mode: "medium", extra: 2 } },
      partialSnap.touched,
      { preserveUnknownTouched: true },
    );
    assert.equal(partialSnap2.state.keep, true);
    assert.deepEqual([...partialSnap2.touched], ["keep"]);

    // 4. Final authoritative closed doc restores `keep` with default `false`: user's `keep = true` survives!
    const finalDoc = {
      initialState: { keep: false, mode: "medium", extra: 2 },
    };
    const finalSnap = reconcileUiBlockStateSnapshot(partialSnap2.state, finalDoc, partialSnap2.touched);
    assert.equal(finalSnap.state.keep, true);
    assert.equal(finalSnap.state.mode, "medium");
    assert.deepEqual([...finalSnap.touched], ["keep"]);

    // 5. Conversely, when an authoritative closed doc genuinely removes `keep`, default mode drops it cleanly.
    const removedFinal = reconcileUiBlockStateSnapshot(
      partialSnap2.state,
      { initialState: { mode: "medium" } },
      partialSnap2.touched,
    );
    assert.equal(Object.hasOwn(removedFinal.state, "keep"), false);
    assert.equal(removedFinal.touched.size, 0);
  });

  test("Stage 5b-2 (S3 + S6): failedComputed dynamic rect.radius returns null (fail-closed) and verified liveUi entries hit fast path safely", () => {
    // S3: dynamic rect.radius referencing a failed computed expression evaluates to null (not 0).
    const compiled = compileUiBlock(
      JSON.stringify({
        version: 1,
        initialState: { denom: 0 },
        computed: { badRadius: "10 / denom" },
        fallbackText: "rect fallback",
        root: {
          type: "canvas",
          width: 200,
          height: 120,
          primitives: [
            {
              kind: "rect",
              x: 10,
              y: 10,
              width: 80,
              height: 40,
              radius: { expr: "badRadius" },
              fill: "primary",
            },
          ],
        },
      }),
    );
    assert.equal(compiled.ok, true);
    const snap = evaluateUiRenderSnapshot(compiled.doc, { denom: 0 });
    const rectPrim = (compiled.doc.root as UiCanvasNode).primitives[0]!;
    assert.equal(rectPrim.kind, "rect");
    assert.equal(resolveCanvasNumeric(rectPrim.radius, snap, { nonNegative: true }), null);

    // S6: verified entries ingested via liveUi store resolve cleanly; cloned/tampered entries still fail closed.
    const liveStore = createLiveUiStore();
    const partialRaw =
      '```suco-ui\n{"version":1,"title":"Fast","root":{"type":"card","title":"Fast","children":[{"type":"text","content":"OK"}]';
    const closedBody = '{"version":1,"fallbackText":"ok","root":{"type":"text","content":"Done"}}';
    const closedRaw = `\`\`\`suco-ui\n${closedBody}\n\`\`\``;
    liveStore.set({
      threadId: "t-s6",
      turnId: "turn-s6",
      itemId: "item-p",
      entries: [...precompileStreamingAssistantUiBlocks(partialRaw)],
    });
    liveStore.set({
      threadId: "t-s6",
      turnId: "turn-s6",
      itemId: "item-c",
      entries: [...precompileStreamingAssistantUiBlocks(closedRaw)],
    });

    const verifiedPartial = liveStore.get("item-p")!;
    const verifiedClosed = liveStore.get("item-c")!;
    assert.equal(isVerifiedLiveUiEntry(verifiedPartial[0]), true);
    assert.equal(isVerifiedLiveUiEntry(verifiedClosed[0]), true);

    const partialRes = resolveStreamingPartialUiResult(verifiedPartial, 0);
    assert.ok(partialRes !== null && partialRes.ok && partialRes.doc.title === "Fast");
    const closedRes = resolvePrecompiledUiResult(verifiedClosed, "fence", 0, closedBody);
    assert.ok(closedRes !== null && closedRes.ok);

    // Tampered unverified clone still triggers deep validation and fails closed.
    const tamperedClone = structuredClone(verifiedPartial);
    assert.equal(isVerifiedLiveUiEntry(tamperedClone[0]), false);
    if (tamperedClone[0] && (tamperedClone[0].result as { ok: boolean }).ok) {
      (tamperedClone[0].result as { doc: { nodeCount: number } }).doc.nodeCount = 999;
    }
    assert.equal(resolveStreamingPartialUiResult(tamperedClone, 0), null);
  });

  test("Stage 5c-2 (M3-R2): separates usePartialIR from readOnly across all 4 states and forces anonymous stateKey for liveTruncated snapshots", () => {
    // 1. Normal unclosed streaming fence: partial IR + read-only + stable owner.
    assert.deepEqual(resolveUiFenceRenderMode({ isUnclosed: true, liveTruncated: false, owner: "item-1" }), {
      usePartialIR: true,
      readOnly: true,
      owner: "item-1",
    });

    // 2. Normal closed streaming fence: strict compile + interactive + stable owner.
    assert.deepEqual(resolveUiFenceRenderMode({ isUnclosed: false, liveTruncated: false, owner: "item-1" }), {
      usePartialIR: false,
      readOnly: false,
      owner: "item-1",
    });

    // 3. Truncated streaming snapshot, closed fence: strict compile (shows full card!) + read-only + anonymous owner.
    const truncatedMode = resolveUiFenceRenderMode({ isUnclosed: false, liveTruncated: true, owner: "item-1" });
    assert.deepEqual(truncatedMode, {
      usePartialIR: false,
      readOnly: true,
      owner: undefined,
    });
    const truncatedKey = uiBlockStateKey("t-m3", truncatedMode.owner, "fence", 0);
    assert.equal(truncatedKey, null, "truncated live fence MUST produce anonymous null stateKey");

    // 4. Authoritative finalized message: strict compile + interactive + real owner, zero cross-block state pollution.
    const store = createUiBlockStateStore(8);
    // Any attempted write from truncated anonymous preview is strictly refused by S2 store guard.
    store.set(truncatedKey, { flag: true }, new Set(["flag"]));
    assert.equal(store.size(), 0);

    const finalizedA = resolveUiFenceRenderMode({ isUnclosed: false, liveTruncated: false, owner: "item-1" });
    const keyA = uiBlockStateKey("t-m3", finalizedA.owner, "fence", 0)!;
    const keyB = uiBlockStateKey("t-m3", finalizedA.owner, "fence", 1)!;
    assert.notEqual(keyA, keyB);

    const docA = { initialState: { flag: false } };
    const docB = { initialState: { flag: false } };
    assert.deepEqual(store.load(keyA, docA), { flag: false });
    assert.deepEqual(store.load(keyB, docB), { flag: false });

    // User interacts with Fence B (index 1); Fence A (index 0) remains completely isolated.
    store.set(keyB, { flag: true }, new Set(["flag"]));
    assert.deepEqual(store.load(keyA, docA), { flag: false });
    assert.deepEqual(store.load(keyB, docB), { flag: true });
  });
});
