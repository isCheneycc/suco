import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { compileUiBlock, precompileAssistantUiBlocks, type UiChartNode } from "@suco/shared";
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
  deleteUiBlockState,
  evaluateUiRenderSnapshot,
  evaluateUiScope,
  evaluateUiVisible,
  filterChartData,
  filterCompatibleTouchedKeys,
  formatBoundedJsonPreview,
  formatSliderValue,
  formatUiTableCell,
  formatUiText,
  hashUiBlockContent,
  hashUiBlockInput,
  hexWithAlpha,
  loadUiBlockState,
  loadUiBlockStateSnapshot,
  loadUiBlockTouchedKeys,
  readUiRenderedText,
  reconcileUiBlockState,
  reconcileUiBlockStateSnapshot,
  resolveChartHeight,
  resolveChartSeriesColor,
  resolvePrecompiledUiResult,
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
    const chart = doc.root.children[3]! as UiChartNode;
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
