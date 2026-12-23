import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  compilePartialUiBlock,
  compileUiBlock,
  fingerprintUiFenceBody,
  isValidPrecompiledUiEntry,
  precompileStreamingAssistantUiBlocks,
  repairPartialUiJson,
  UI_BLOCK_MAX_RAW_BYTES,
  type PrecompiledUiBlockEntry,
} from "../uiBlockCompiler.ts";

describe("streaming fault-tolerant JSON repair & partial UI compiler", () => {
  test("repairPartialUiJson closes truncated JSON cleanly without altering valid complete JSON", () => {
    const complete = {
      version: 1,
      title: 'Hello "world" \\ line\n中文😀',
      flags: [true, false, null, 0, -42.5, 1.25e-2],
      nested: { emptyObj: {}, emptyArr: [] },
    };
    const completeRaw = JSON.stringify(complete);
    assert.deepEqual(repairPartialUiJson(completeRaw), { ok: true, value: complete });

    const cases: Array<[string, unknown]> = [
      ["{", {}],
      ["[", []],
      ['{"a": 1', { a: 1 }],
      ['{"a": 1,', { a: 1 }],
      ['{"a": 1, "b', { a: 1 }],
      ['{"a": 1, "b"', { a: 1 }],
      ['{"a": 1, "b":', { a: 1 }],
      ['{"a": 1, "b":   ', { a: 1 }],
      ['{"a": "hel', { a: "hel" }],
      ['{"a": "hel\\', { a: "hel" }],
      ['{"a": "hel\\\\', { a: "hel\\" }],
      ['{"a": "hi\\u4e', { a: "hi" }],
      ['{"a": "hi\\u4e2d', { a: "hi中" }],
      ['{"a": "hi\\uD83D', { a: "hi" }],
      ['{"a": "hi\\uD83D\\uDE', { a: "hi" }],
      ['{"a": "hi\\uD83D\\uDE00', { a: "hi😀" }],
      ['{"a": "hi\uD83D', { a: "hi" }],
      ['{"a": tru', { a: true }],
      ['{"a": fal', { a: false }],
      ['{"a": nul', { a: null }],
      ['{"a": 1, "b": -', { a: 1 }],
      ['{"a": 12.', { a: 12 }],
      ['{"a": 1e', { a: 1 }],
      ['{"a": 1e+', { a: 1 }],
      ['{"a": -12.5e-', { a: -12.5 }],
      ["[1, 2, -", [1, 2]],
      ["[1, 2,", [1, 2]],
      ['{"a": [1, {"b": "x", "c": -', { a: [1, { b: "x" }] }],
    ];

    for (const [raw, expected] of cases) {
      assert.deepEqual(repairPartialUiJson(raw), { ok: true, value: expected }, `repair failed for: ${raw}`);
    }

    // Rejects malformed mid-stream JSON, empty input, stack overflow (>64), and oversized payload.
    for (const bad of [
      "",
      "   \n\t ",
      "-",
      '{"a": tru, "b": 1}',
      '{"a": 12., "b": 1}',
      '{"a": 1, }',
      '{"a": 1} extra',
      '{"a": 01}',
      '{"a": "\n"}',
      '{"a": "\\q"}',
      "[".repeat(65),
      '{"a":"' + "x".repeat(UI_BLOCK_MAX_RAW_BYTES) + '"}',
    ]) {
      assert.deepEqual(repairPartialUiJson(bad), { ok: false }, `should reject: ${bad.slice(0, 40)}`);
    }

    // Depth 64 succeeds.
    assert.equal(repairPartialUiJson("[".repeat(64)).ok, true);
  });

  test("compilePartialUiBlock progressively compiles character-by-character without empty shells, raw templates, or guard bypasses", () => {
    const fullDoc = {
      version: 1,
      title: "Streaming Dashboard",
      initialState: { cores: 8 },
      computed: { doubled: "cores * 2" },
      root: {
        type: "stack",
        direction: "vertical",
        gap: "md",
        children: [
          { type: "metric", label: "CPU Cores", value: "{{cores}} / {{doubled}}", tone: "accent" },
          {
            type: "table",
            columns: ["Service", "Latency"],
            rows: [
              ["API", "12ms"],
              ["DB", "4ms"],
            ],
          },
          {
            type: "taskList",
            items: [
              { id: "t1", label: "Compile IR", status: "done" },
              { id: "t2", label: "Render Canvas", status: "in_progress" },
            ],
          },
          {
            type: "canvas",
            width: 300,
            height: 120,
            primitives: [
              { kind: "rect", x: 10, y: 10, width: 80, height: 40, fill: "#2563EB" },
              { kind: "path", d: "M 100 30 L 220 30", stroke: "#059669", strokeWidth: 2 },
            ],
          },
          {
            type: "flowchart",
            direction: "LR",
            nodes: [
              { id: "a", label: "Input" },
              { id: "b", label: "Output" },
            ],
            edges: [{ from: "a", to: "b", label: "flow" }],
          },
        ],
      },
      fallbackText: "Dashboard with CPU cores, latency table, tasks, vector canvas, and flowchart.",
    };

    const json = JSON.stringify(fullDoc);
    let readyCount = 0;
    let firstReadyAt = -1;
    let maxChildrenSeen = 0;

    for (let cut = 1; cut <= json.length; cut++) {
      const prefix = json.slice(0, cut);
      const res = compilePartialUiBlock(prefix);
      if (!res.ok) {
        assert.equal(res.incomplete, true);
        continue;
      }
      assert.equal(res.partial, true);
      if (firstReadyAt === -1) firstReadyAt = cut;
      readyCount += 1;

      // Every emitted partial result MUST pass the strict wire guard!
      const wireEntry = {
        source: "fence" as const,
        index: 0,
        rawHash: fingerprintUiFenceBody(prefix),
        result: {
          ok: true as const,
          doc: res.doc,
          searchText: res.searchText,
          estimatedBytes: res.estimatedBytes,
        },
        partial: true,
      };
      assert.equal(isValidPrecompiledUiEntry(wireEntry), true, `wire guard failed at cut=${cut}`);

      // Must never leak raw unclosed `{{` template syntax in searchText.
      assert.equal(res.searchText.includes("{{"), false, `unclosed template leaked at cut=${cut}: ${res.searchText}`);

      // Root stack must never be empty shell.
      assert.equal(res.doc.root.type, "stack");
      if (res.doc.root.type === "stack") {
        assert.ok(res.doc.root.children.length >= 1, `empty root stack at cut=${cut}`);
        if (res.doc.root.children.length > maxChildrenSeen) {
          maxChildrenSeen = res.doc.root.children.length;
        }
      }
    }

    assert.ok(readyCount > 100, `expected smooth progressive ready frames, got ${readyCount}`);
    assert.ok(firstReadyAt < json.length / 2, "should become renderable well before the entire JSON finishes");
    assert.equal(maxChildrenSeen, 5);
  });

  test("compilePartialUiBlock rejects empty root shells, fails closed on incomplete visibleWhen, and never hides invalid earlier siblings", () => {
    // Empty root shells must return { ok: false, incomplete: true }.
    for (const emptyShell of [
      '{"version":1,"title":"Empty","root":{"type":"stack","children":[',
      '{"version":1,"root":{"type":"grid","columns":2,"children":[]}}',
      '{"version":1,"root":{"type":"card","children":[]}}',
      '{"version":1,"root":{"type":"box","children":[]}}',
      '{"version":1,"root":{"type":"stack","children":[{"type":"text","content":"',
      '{"version":1,"root":{"type":"stack","children":[{"type":"card","children":[{"type":"met',
    ]) {
      assert.deepEqual(compilePartialUiBlock(emptyShell), { ok: false, incomplete: true }, emptyShell);
    }

    // Fail-closed: incomplete visibleWhen on frontier node drops that frontier node rather than showing it.
    const partialVisibleWhen =
      '{"version":1,"initialState":{"show":false},"root":{"type":"stack","children":[{"type":"text","content":"Always"},{"type":"callout","text":"Secret","visibleWhen":{"stateKey":"show"';
    const visRes = compilePartialUiBlock(partialVisibleWhen);
    assert.equal(visRes.ok, true);
    if (visRes.ok) {
      assert.equal(visRes.searchText.includes("Always"), true);
      assert.equal(visRes.searchText.includes("Secret"), false);
    }

    // Invalid earlier (non-frontier) sibling MUST NOT be dropped.
    const badEarlierSibling =
      '{"version":1,"root":{"type":"stack","children":[{"type":"badge","label":"Bad","color":"red"},{"type":"text","content":"Later"';
    assert.deepEqual(compilePartialUiBlock(badEarlierSibling), { ok: false, incomplete: true });

    // Prototype pollution key is rejected even when partial, and flags revokePrevious: true.
    const protoPollute = '{"version":1,"__proto__":{"polluted":true},"root":{"type":"text","content":"Hi"';
    assert.deepEqual(compilePartialUiBlock(protoPollute), { ok: false, incomplete: true, revokePrevious: true });

    // Temporary fallbackText uses title ?? "…" when missing, without weakening compileUiBlock on closed blocks.
    const withoutFallback = '{"version":1,"title":"Live Card","root":{"type":"text","content":"Hello"';
    const partialNoFb = compilePartialUiBlock(withoutFallback);
    assert.equal(partialNoFb.ok, true);
    if (partialNoFb.ok) {
      assert.equal(partialNoFb.doc.fallbackText, "Live Card");
    }
    const untitledNoFb = '{"version":1,"root":{"type":"text","content":"Hello"';
    const partialUntitled = compilePartialUiBlock(untitledNoFb);
    assert.equal(partialUntitled.ok, true);
    if (partialUntitled.ok) {
      assert.equal(partialUntitled.doc.fallbackText, "…");
    }
    // Strict compileUiBlock still rejects incomplete raw JSON.
    assert.equal(compileUiBlock(withoutFallback).ok, false);
  });

  test("precompileStreamingAssistantUiBlocks reuses closed blocks by rawHash, compiles unclosed tail as partial, transitions cleanly on close, and respects 4-block budget", () => {
    assert.deepEqual(precompileStreamingAssistantUiBlocks("plain markdown without ui"), []);
    assert.deepEqual(precompileStreamingAssistantUiBlocks("```ts\nconst x = 1;\n```"), []);

    const block0Body = JSON.stringify({
      version: 1,
      title: "Block 0",
      fallbackText: "Block 0",
      root: { type: "text", content: "Ready 0" },
    });
    const block1PartialBody =
      '{"version":1,"title":"Block 1","root":{"type":"stack","children":[{"type":"metric","label":"M1","value":"42"},{"type":"met';

    const stream1 = `Intro\n\`\`\`suco-ui\n${block0Body}\n\`\`\`\nNext:\n\`\`\`suco-ui\n${block1PartialBody}`;
    const pass1 = precompileStreamingAssistantUiBlocks(stream1);
    assert.equal(pass1.length, 2);
    assert.equal(pass1[0]!.index, 0);
    assert.equal(pass1[0]!.partial, undefined);
    assert.equal(pass1[0]!.result.ok, true);
    assert.equal(pass1[1]!.index, 1);
    assert.equal(pass1[1]!.partial, true);
    assert.equal(pass1[1]!.result.ok, true);
    assert.equal(pass1[1]!.rawHash, fingerprintUiFenceBody(block1PartialBody));
    assert.equal(isValidPrecompiledUiEntry(pass1[1]!), true);

    // Second streaming tick: block 0 MUST reuse exact cached object reference while block 1 updates.
    const prevByHash = new Map<string, PrecompiledUiBlockEntry>(pass1.map((e) => [e.rawHash, e]));
    const block1ClosedBody = JSON.stringify({
      version: 1,
      title: "Block 1",
      fallbackText: "Block 1 full",
      root: {
        type: "stack",
        children: [{ type: "metric", label: "M1", value: "42" }],
      },
    });
    // First test identical body BEFORE closing fence vs AFTER closing fence!
    const stream2Unclosed = `Intro\n\`\`\`suco-ui\n${block0Body}\n\`\`\`\nNext:\n\`\`\`suco-ui\n${block1ClosedBody}`;
    const pass2 = precompileStreamingAssistantUiBlocks(stream2Unclosed, prevByHash);
    assert.equal(pass2.length, 2);
    assert.equal(pass2[0], pass1[0], "closed block 0 must reuse exact cached entry reference");
    assert.equal(pass2[1]!.partial, true);

    // Now closing ``` arrives with identical bodyText (same rawHash): must NOT reuse partial: true entry!
    const prevByHash2 = new Map<string, PrecompiledUiBlockEntry>(pass2.map((e) => [e.rawHash, e]));
    const stream3Closed = `${stream2Unclosed}\n\`\`\``;
    const pass3 = precompileStreamingAssistantUiBlocks(stream3Closed, prevByHash2);
    assert.equal(pass3.length, 2);
    assert.equal(pass3[0], pass1[0], "closed block 0 still reused");
    assert.equal(pass3[1]!.rawHash, pass2[1]!.rawHash);
    assert.equal(pass3[1]!.partial, undefined, "closing fence must transition from partial to final non-partial entry");
    assert.equal(pass3[1]!.result.ok, true);

    // 4-block native budget cap: 5th unclosed fence is ignored.
    const fourClosed = Array.from(
      { length: 4 },
      (_, i) => `\`\`\`suco-ui\n${block0Body.replace("Ready 0", `Ready ${i}`)}\n\`\`\``,
    ).join("\n");
    const fiveFences = `${fourClosed}\n\`\`\`suco-ui\n${block1PartialBody}`;
    const capped = precompileStreamingAssistantUiBlocks(fiveFences);
    assert.equal(capped.length, 4);
    assert.equal(
      capped.every((e) => e.partial === undefined),
      true,
    );
  });

  test("Stage 5b-1 (M1 + S1 + S2 + S4): fail-closed on dangling visibility/filter guards and closed invalid styles, empty visible shells, truncated computed, symmetric multi-fence retention/revocation, and wire partial guard", () => {
    // M1-2: Truncated at `"visibleWhen":` or prefix `"vis` on child -> child dropped, never leaked.
    for (const suffix of ['"visibleWhen":', '"vis']) {
      const res = compilePartialUiBlock(
        `{"root":{"type":"stack","children":[{"type":"text","content":"Public"},{"type":"callout","text":"Secret",${suffix}`,
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.searchText.includes("Public"), true);
        assert.equal(res.searchText.includes("Secret"), false);
      }
    }

    // M1-3: Truncated at `"filterByState":` on chart -> fail-closed with revokePrevious.
    assert.deepEqual(
      compilePartialUiBlock(
        '{"root":{"type":"chart","kind":"bar","xKey":"q","series":[{"key":"v"}],"data":[{"q":"Q1","v":10}],"filterByState":',
      ),
      { ok: false, incomplete: true, revokePrevious: true },
    );

    // M1-6: Closed `style: { opacity: 0 }` over interactive button must NEVER be stripped to bypass invisible_interactive_container.
    assert.deepEqual(
      compilePartialUiBlock(
        '{"root":{"type":"card","children":[{"type":"button","label":"Go","action":{"kind":"submit","actionId":"go","message":"go"}}],"style":{"opacity":0}}}',
      ),
      { ok: false, incomplete: true, revokePrevious: true },
    );

    // M1-7: `style` with forbidden prototype key must NEVER be stripped.
    assert.deepEqual(
      compilePartialUiBlock(
        '{"root":{"type":"box","children":[{"type":"text","content":"ok"}],"style":{"__proto__":{"polluted":true}}}}',
      ),
      { ok: false, incomplete: true, revokePrevious: true },
    );

    // S2-1: Card whose only child is initially hidden by visibleWhen -> empty visible shell -> incomplete + revokePrevious.
    assert.deepEqual(
      compilePartialUiBlock(
        '{"root":{"type":"card","children":[{"type":"text","content":"hello","visibleWhen":{"stateKey":"a","equals":true}}]}}',
      ),
      { ok: false, incomplete: true, revokePrevious: true },
    );

    // S2-2: Root precedes `computed` and `computed.y` is truncated mid-expression (`"y": "x` instead of `"x + 1"`):
    // must drop unfinished `computed.y` rather than evaluating `"x` to 7.
    const truncatedComp = compilePartialUiBlock(
      '{"initialState":{"x":7},"root":{"type":"metric","label":"Y","value":"{{y}}"},"computed":{"y":"x',
    );
    assert.equal(truncatedComp.ok, true);
    if (truncatedComp.ok) {
      assert.equal(truncatedComp.doc.computed, undefined);
      assert.equal(truncatedComp.searchText.includes("7"), false);
    }
    const closedComp = compilePartialUiBlock(
      '{"initialState":{"x":7},"root":{"type":"metric","label":"Y","value":"{{y}}"},"computed":{"y":"x + 1"}}',
    );
    assert.equal(closedComp.ok, true);
    if (closedComp.ok) {
      assert.equal(closedComp.searchText.includes("8"), true);
    }

    // S1: Multi-fence symmetric retention on transient truncation vs active revocation on security gate failure.
    const closed0 = JSON.stringify({
      version: 1,
      fallbackText: "Block 0",
      root: { type: "text", content: "Ready 0" },
    });
    const streamReady = `\`\`\`suco-ui\n${closed0}\n\`\`\`\n\`\`\`suco-ui\n{"root":{"type":"text","content":"Hi "`;
    const passReady = precompileStreamingAssistantUiBlocks(streamReady);
    assert.equal(passReady.length, 2);
    assert.equal(passReady[1]!.partial, true);

    const prevByHash = new Map(passReady.map((e) => [e.rawHash, e]));
    const prevPartialByIndex = new Map([[1, passReady[1]!]]);

    // Transient unclosed template (`Hi {{na`) retains previous partial at index 1!
    const streamTransient = `\`\`\`suco-ui\n${closed0}\n\`\`\`\n\`\`\`suco-ui\n{"root":{"type":"text","content":"Hi {{na`;
    const passRetained = precompileStreamingAssistantUiBlocks(streamTransient, prevByHash, prevPartialByIndex);
    assert.equal(passRetained.length, 2);
    assert.equal(passRetained[1], passReady[1]);

    // Security gate failure (`"visibleWhen":`) actively revokes partial at index 1!
    const streamRevoked = `\`\`\`suco-ui\n${closed0}\n\`\`\`\n\`\`\`suco-ui\n{"root":{"type":"text","content":"Hi ","visibleWhen":`;
    const passRevoked = precompileStreamingAssistantUiBlocks(streamRevoked, prevByHash, prevPartialByIndex);
    assert.equal(passRevoked.length, 1);
    assert.equal(passRevoked[0]!.index, 0);

    // S4: wireGuard rejects partial: true when source !== "fence".
    assert.equal(
      isValidPrecompiledUiEntry({
        ...passReady[1]!,
        source: "block",
      }),
      false,
    );
  });

  test("Stage 5c-1 (M1-R2 + lightweight S2-R2): revokes on canvas primitive visibleWhen truncation, scanner-detected forbidden keys, chart/action/condition compile failures, and obviously invisible canvas shells", () => {
    // M1-R2 (1): Canvas primitive truncated at `"visibleWhen":` propagates revokePrevious: true and revokes prior preview.
    const canvasPathReady =
      '```suco-ui\n{"type":"canvas","width":320,"height":160,"primitives":[{"kind":"path","stroke":"primary","d":"M0 0L100 100"';
    const canvasPass1 = precompileStreamingAssistantUiBlocks(canvasPathReady);
    assert.equal(canvasPass1.length, 1);
    assert.equal(canvasPass1[0]!.partial, true);

    const canvasPathRevokeBody =
      '{"type":"canvas","width":320,"height":160,"primitives":[{"kind":"path","stroke":"primary","d":"M0 0L100 100","visibleWhen":';
    assert.deepEqual(compilePartialUiBlock(canvasPathRevokeBody), {
      ok: false,
      incomplete: true,
      revokePrevious: true,
    });
    const canvasPass2 = precompileStreamingAssistantUiBlocks(
      `\`\`\`suco-ui\n${canvasPathRevokeBody}`,
      new Map(canvasPass1.map((e) => [e.rawHash, e])),
      new Map([[0, canvasPass1[0]!]]),
    );
    assert.deepEqual(canvasPass2, [], "canvas primitive visibleWhen truncation must revoke prior partial path");

    // M1-R2 (2): Scanner detects ALL forbidden keys from FORBIDDEN_KEYS even when rolled back as dangling keys at EOF.
    for (const forbidden of [
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "hasOwnProperty",
      "__defineGetter__",
    ]) {
      assert.deepEqual(
        compilePartialUiBlock(`{"type":"text","content":"secret","${forbidden}":`),
        { ok: false, incomplete: true, revokePrevious: true },
        `dangling forbidden key ${forbidden} must revoke`,
      );
      assert.deepEqual(
        compilePartialUiBlock(`{"type":"text","content":"secret","${forbidden}"`),
        { ok: false, incomplete: true, revokePrevious: true },
        `key-only forbidden key ${forbidden} must revoke`,
      );
    }
    // Benign prefix `"con` (e.g. start of `"content"`) must NOT trigger false-positive forbidden key revocation.
    const benignPrefix = compilePartialUiBlock('{"type":"text","content":"ok","con');
    assert.equal(benignPrefix.ok, true);

    // M1-R2 (3): Closed invalid filterByState / condition / button action trigger revokePrevious: true.
    const chartReady =
      '```suco-ui\n{"root":{"type":"chart","kind":"bar","xKey":"q","series":[{"key":"v"}],"data":[{"q":"Q1","v":10}]';
    const chartPass1 = precompileStreamingAssistantUiBlocks(chartReady);
    assert.equal(chartPass1.length, 1);

    const chartBadFilterBody =
      '{"root":{"type":"chart","kind":"bar","xKey":"q","series":[{"key":"v"}],"data":[{"q":"Q1","v":10}],"filterByState":{}}';
    assert.deepEqual(compilePartialUiBlock(chartBadFilterBody), {
      ok: false,
      incomplete: true,
      revokePrevious: true,
    });
    const chartPass2 = precompileStreamingAssistantUiBlocks(
      `\`\`\`suco-ui\n${chartBadFilterBody}`,
      new Map(chartPass1.map((e) => [e.rawHash, e])),
      new Map([[0, chartPass1[0]!]]),
    );
    assert.deepEqual(chartPass2, [], "invalid closed filterByState must revoke prior unfiltered chart preview");

    assert.deepEqual(compilePartialUiBlock('{"root":{"type":"text","content":"Hi","visibleWhen":{}}}'), {
      ok: false,
      incomplete: true,
      revokePrevious: true,
    });

    // Lightweight S2-R2: Obviously invisible untitled canvas shells return incomplete + revokePrevious.
    const invisibleCanvasCases = [
      // opacity === 0
      '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"rect","x":10,"y":10,"width":40,"height":20,"fill":"primary","opacity":0}]}}',
      // text whose template evaluates to blank (failedComputed)
      '{"initialState":{"s":"' +
        "x".repeat(1000) +
        '"},"computed":{"bad":"s + s + s + s + s"},"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"text","x":10,"y":20,"content":"{{bad}}"}]}}',
      // dynamic geometry cx resolves to undefined (failedComputed)
      '{"initialState":{"s":"' +
        "x".repeat(1000) +
        '"},"computed":{"bad":"s + s + s + s + s"},"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"circle","cx":{"expr":"bad"},"cy":40,"r":10,"fill":"primary"}]}}',
      // explicit dynamic radius resolves to invalid negative value
      '{"initialState":{"r":-5},"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"rect","x":10,"y":10,"width":40,"height":20,"radius":{"expr":"r"},"fill":"primary"}]}}',
      // polyline point dynamic coordinate resolves to undefined
      '{"initialState":{"s":"' +
        "x".repeat(1000) +
        '"},"computed":{"bad":"s + s + s + s + s"},"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"polyline","points":[{"x":{"expr":"bad"},"y":10},{"x":50,"y":50}],"stroke":"primary"}]}}',
      // S2-R3: zero-radius circle, zero-width rect, and transparent-only paint
      '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"circle","cx":25,"cy":30,"r":0,"fill":"primary"}]}}',
      '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"rect","x":0,"y":0,"width":0,"height":20,"fill":"primary"}]}}',
      '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"rect","x":0,"y":0,"width":20,"height":20,"fill":"transparent"}]}}',
      '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"ellipse","cx":20,"cy":20,"rx":10,"ry":0,"fill":"primary"}]}}',
      '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"text","x":10,"y":20,"content":"Ghost","color":"transparent"}]}}',
      // S2: alpha-zero concrete colors and transparent mixColor output must also fail empty-shell check.
      '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"rect","x":10,"y":10,"width":50,"height":45,"fill":"#FFF0"}]}}',
      '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"rect","x":10,"y":10,"width":50,"height":45,"fill":"rgba(255,0,0,0)"}]}}',
      '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"rect","x":10,"y":10,"width":50,"height":45,"fill":{"expr":"mixColor(\'transparent\', \'#fff\', 0)"}}]}}',
    ];
    for (const raw of invisibleCanvasCases) {
      assert.deepEqual(
        compilePartialUiBlock(raw),
        { ok: false, incomplete: true, revokePrevious: true },
        `invisible canvas shell must fail with revokePrevious: ${raw.slice(0, 100)}`,
      );
    }

    // M1: undeclared_button_state_key before trailing initialState must revoke stale preview so newly hidden siblings do not linger.
    const m1Stage1 =
      '```suco-ui\n{"root":{"type":"stack","children":[{"type":"toggle","label":"展开","stateKey":"show"},{"type":"text","content":"明细"';
    const m1Pass1 = precompileStreamingAssistantUiBlocks(m1Stage1);
    assert.equal(m1Pass1.length, 1);
    assert.equal(m1Pass1[0]!.result.ok, true);
    const m1Stage2 =
      m1Stage1 +
      ',"visibleWhen":{"stateKey":"show","equals":true}},{"type":"button","label":"重置","action":{"kind":"set_state","updates":{"count":0}}}]}';
    const m1Pass2 = precompileStreamingAssistantUiBlocks(
      m1Stage2,
      new Map(m1Pass1.map((e) => [e.rawHash, e])),
      new Map([[0, m1Pass1[0]!]]),
    );
    assert.deepEqual(
      m1Pass2,
      [],
      "undeclared_button_state_key must revoke previous preview rather than keeping newly hidden text visible",
    );
    const m1Stage3 = m1Stage2 + ',"initialState":{"count":1}}';
    const m1Pass3 = precompileStreamingAssistantUiBlocks(m1Stage3);
    assert.equal(m1Pass3.length, 1);
    assert.equal(m1Pass3[0]!.result.ok, true);
    if (m1Pass3[0]!.result.ok) {
      assert.equal(m1Pass3[0]!.result.searchText.includes("明细"), false);
      assert.equal(m1Pass3[0]!.result.searchText.includes("重置"), true);
    }

    // Canvas with visible title or at least one visible primitive remains valid.
    assert.equal(
      compilePartialUiBlock(
        '{"root":{"type":"canvas","title":"Plot","width":200,"height":100,"primitives":[{"kind":"rect","x":10,"y":10,"width":40,"height":20,"fill":"primary","opacity":0}]}}',
      ).ok,
      true,
    );
    assert.equal(
      compilePartialUiBlock(
        '{"root":{"type":"canvas","width":200,"height":100,"primitives":[{"kind":"rect","x":10,"y":10,"width":40,"height":20,"fill":"primary","opacity":0},{"kind":"circle","cx":50,"cy":50,"r":10,"fill":"primary"}]}}',
      ).ok,
      true,
    );
  });
});
