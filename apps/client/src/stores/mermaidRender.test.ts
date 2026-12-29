import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MERMAID_MAX_SOURCE_LENGTH } from "@suco/protocol/client";
import {
  computeMermaidDisplaySize,
  MERMAID_DEFAULT_MAX_HEIGHT,
  MERMAID_DEFAULT_MAX_WIDTH,
  MERMAID_ZOOMED_MAX_HEIGHT,
  MERMAID_ZOOMED_MAX_WIDTH,
  nextMermaidBusyRetryDelay,
  resolveMermaidAuthTransition,
  resolveMermaidBlockEligibility,
  resolveMermaidPlaceholderSize,
} from "./mermaidRender.ts";
import { MERMAID_MAX_DIAGRAMS_PER_MESSAGE } from "./mermaid.ts";
import {
  createStreamingFenceIndexTracker,
  markdownFenceSnapshot,
  markdownFenceState,
  projectStreamingMarkdown,
} from "./rowSpecs.ts";

describe("mermaidRender eligibility", () => {
  test("only complete matching fences render, including repeated source and interrupted final messages", () => {
    const code = "sequenceDiagram\nAlice->>Bob: hi";
    const mixed = "~~~mermaid\n" + code + "\n~~~\n\n~~~openui\nroot = Text(1)\n~~~\n~~~Mermaid\n" + code;
    for (const project of [projectStreamingMarkdown, (text: string) => markdownFenceSnapshot(text, false)]) {
      const check = (text: string, occurrenceIndex: number, body = code) => {
        const snapshot = project(text);
        const block = { language: "mermaid", occurrenceIndex, code: body };
        return resolveMermaidBlockEligibility({
          ...block,
          liveTruncated: false,
          fenceState: () => markdownFenceState(snapshot, block),
        });
      };
      assert.equal(check(mixed, 0), "eligible");
      assert.equal(check(mixed, 1), "fence_open");
      assert.equal(check(mixed + "\n~~", 1), "fence_open");
      assert.equal(check(mixed + "\n~~~", 1), "eligible");
      assert.equal(check(mixed + "\n~~~", 1, "flowchart LR"), "fence_stale");
      assert.equal(check(mixed + "\n~~~", 2), "fence_stale");
    }
  });

  test("leaving a quote or list cannot substitute for the actual Mermaid closer", () => {
    const code = "graph LR\nA-->B";
    for (const [prefix, indent, fence] of [
      ["> ", "> ", "~~~"],
      ["- ", "  ", "```"],
    ] as const) {
      const start = prefix + fence + "mermaid\n" + indent + "graph LR\n" + indent + "A-->B";
      for (const project of [projectStreamingMarkdown, (text: string) => markdownFenceSnapshot(text, false)]) {
        for (const suffix of ["", "\n", "\n外部正文", "\n" + indent + fence]) {
          const snapshot = project(start + suffix);
          const block = { language: "mermaid", occurrenceIndex: 0, code };
          const result = resolveMermaidBlockEligibility({
            ...block,
            liveTruncated: false,
            fenceState: () => markdownFenceState(snapshot, block),
          });
          assert.equal(result, suffix.endsWith(fence) ? "eligible" : "fence_open", JSON.stringify(start + suffix));
        }
      }
    }
  });

  test("repeated streaming claims only compare bodies within the renderer budget", () => {
    const code = "graph LR\nA-->B";
    const count = 128;
    const snapshot = projectStreamingMarkdown(("~~~mermaid\n" + code + "\n~~~\n").repeat(count));
    let reads = 0;
    const source = {
      text: snapshot.text,
      fences: snapshot.fences.map((fence) => ({
        ...fence,
        get body() {
          reads++;
          return fence.body;
        },
      })),
    };
    const tracker = createStreamingFenceIndexTracker();
    const limit = MERMAID_MAX_DIAGRAMS_PER_MESSAGE;
    const claims = Array.from({ length: count }, () => tracker.claim(source, "mermaid", code, limit));
    assert.ok(reads <= count * limit, String(reads));
    for (const [index, claim] of claims.entries()) {
      assert.equal(claim.index, index < limit ? index : -1);
      assert.equal(claim.isActive(), index < limit);
    }
    tracker.clear();
    assert.ok(claims.every((claim) => !claim.isActive()));
  });

  test("a streaming revision shares one fence array and skips work for ineligible blocks", () => {
    const code = "graph LR\nA-->B";
    const snapshot = projectStreamingMarkdown(("~~~mermaid\n" + code + "\n~~~\n").repeat(12) + "正文");
    const fences = snapshot.fences;
    let reads = 0;
    for (let occurrenceIndex = 0; occurrenceIndex < 12; occurrenceIndex++) {
      const block = { language: "mermaid", occurrenceIndex, code };
      const result = resolveMermaidBlockEligibility({
        ...block,
        liveTruncated: false,
        fenceState: () => {
          reads++;
          assert.equal(snapshot.fences, fences);
          return markdownFenceState(snapshot, block);
        },
      });
      assert.equal(result, occurrenceIndex < 4 ? "eligible" : "over_budget");
    }
    assert.equal(reads, 4);
    const input = { code, occurrenceIndex: 0, liveTruncated: false, fenceState: () => assert.fail("unexpected scan") };
    assert.equal(resolveMermaidBlockEligibility({ ...input, isClaimActive: false }), "inactive_claim");
    assert.equal(resolveMermaidBlockEligibility({ ...input, liveTruncated: true }), "live_truncated");
  });

  test("enforces independent 4-block budget, streaming closure, claim liveness, and source validity", () => {
    // Non-flowchart Mermaid diagrams are eligible once closed (no legacy flowchart-only gate).
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "sequenceDiagram\nAlice->>Bob: Hello",
        occurrenceIndex: 0,
        liveTruncated: false,
        fenceState: () => "closed",
      }),
      "eligible",
    );

    // Budget caps at 4 per message (indices 0..3).
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "erDiagram\nUSER ||--o{ ORDER : places",
        occurrenceIndex: 3,
        liveTruncated: false,
        fenceState: () => "closed",
      }),
      "eligible",
    );
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "erDiagram\nUSER ||--o{ ORDER : places",
        occurrenceIndex: 4,
        liveTruncated: false,
        fenceState: () => "closed",
      }),
      "over_budget",
    );
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "graph LR\nA-->B",
        occurrenceIndex: -1,
        liveTruncated: false,
        fenceState: () => "closed",
      }),
      "over_budget",
    );

    // Revoked streaming claim or truncated live prefix blocks rendering.
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "graph LR\nA-->B",
        occurrenceIndex: 0,
        isClaimActive: false,
        liveTruncated: false,
        fenceState: () => "closed",
      }),
      "inactive_claim",
    );
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "graph LR\nA-->B",
        occurrenceIndex: 0,
        liveTruncated: true,
        fenceState: () => "closed",
      }),
      "live_truncated",
    );

    // Streaming unclosed fence stays on raw source; once closed, renders immediately while message continues streaming.
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "flowchart TD\nA-->B",
        occurrenceIndex: 0,
        liveTruncated: false,
        fenceState: () => "open",
      }),
      "fence_open",
    );
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "flowchart TD\nA-->B",
        occurrenceIndex: 0,
        liveTruncated: false,
        fenceState: () => "stale",
      }),
      "fence_stale",
    );
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "flowchart TD\nA-->B",
        occurrenceIndex: 0,
        liveTruncated: false,
        fenceState: () => "closed",
      }),
      "eligible",
    );

    // Invalid sources short-circuit without RPC.
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "   \n ",
        occurrenceIndex: 0,
        liveTruncated: false,
        fenceState: () => "closed",
      }),
      "invalid_source",
    );
    assert.equal(
      resolveMermaidBlockEligibility({
        code: "a".repeat(MERMAID_MAX_SOURCE_LENGTH + 1),
        occurrenceIndex: 0,
        liveTruncated: false,
        fenceState: () => "closed",
      }),
      "invalid_source",
    );
  });
});

const size = (width: number, zoomed = false) => computeMermaidDisplaySize(1200, 360, zoomed, width);

describe("mermaidRender display sizing and zoom", () => {
  test("fits the full overview to the measured column without changing the requested zoom", () => {
    assert.equal(size(810.8)?.width, 810);
    assert.equal(size(810.8)?.height, 243);
    assert.equal(size(360)?.width, 360);
    assert.equal(size(1600)?.width, 1200);
    assert.equal(size(0)?.width, 1200);
    assert.deepEqual(size(360, true), size(1600, true));
  });

  test("preserves native size for narrow and wide diagrams and enlarges cleanly when zoomed", () => {
    const narrow = computeMermaidDisplaySize(320, 140, false);
    assert.ok(narrow);
    assert.equal(narrow.width, 320);
    assert.equal(narrow.height, 140);
    assert.equal(narrow.scale, 1);

    const narrowZoom = computeMermaidDisplaySize(320, 140, true);
    assert.ok(narrowZoom);
    assert.equal(narrowZoom.width, 480);
    assert.equal(narrowZoom.height, 210);
    assert.equal(narrowZoom.scale, 1.5);

    const wide = computeMermaidDisplaySize(1050, 280, false);
    assert.ok(wide);
    assert.equal(wide.width, 1050);
    assert.equal(wide.height, 280);

    const wideZoom = computeMermaidDisplaySize(1050, 280, true);
    assert.ok(wideZoom);
    assert.equal(wideZoom.width, 1575);
    assert.equal(wideZoom.height, 420);
  });

  test("scales huge diagrams proportionally in default mode and enlarges safely within rasterization ceiling when zoomed", () => {
    const huge = computeMermaidDisplaySize(2200, 1400, false);
    assert.ok(huge);
    assert.ok(huge.width <= MERMAID_DEFAULT_MAX_WIDTH);
    assert.equal(huge.height, MERMAID_DEFAULT_MAX_HEIGHT);
    assert.ok(Math.abs(huge.width / huge.height - 2200 / 1400) < 0.01);

    const hugeZoom = computeMermaidDisplaySize(2200, 1400, true);
    assert.ok(hugeZoom);
    assert.equal(hugeZoom.width, 2200);
    assert.equal(hugeZoom.height, 1400);

    const ultra = computeMermaidDisplaySize(4000, 2000, false);
    assert.ok(ultra);
    assert.equal(ultra.width, MERMAID_DEFAULT_MAX_WIDTH);
    assert.equal(ultra.height, 720);

    const ultraZoom = computeMermaidDisplaySize(4000, 2000, true);
    assert.ok(ultraZoom);
    assert.equal(ultraZoom.width, MERMAID_ZOOMED_MAX_WIDTH);
    assert.equal(ultraZoom.height, 1200);
    assert.ok(ultraZoom.height <= MERMAID_ZOOMED_MAX_HEIGHT);
    assert.ok(ultraZoom.width > ultra.width);

    for (const [w, h] of [
      [0, 100],
      [100, 0],
      [-10, 50],
      [Number.NaN, 50],
      [100, Number.POSITIVE_INFINITY],
    ]) {
      assert.equal(computeMermaidDisplaySize(w!, h!, false), null);
    }
  });

  test("bounds busy retry backoff schedule", () => {
    assert.equal(nextMermaidBusyRetryDelay(0), 400);
    assert.equal(nextMermaidBusyRetryDelay(1), 1200);
    assert.equal(nextMermaidBusyRetryDelay(2), null);
    assert.equal(nextMermaidBusyRetryDelay(-1), null);
    assert.equal(nextMermaidBusyRetryDelay(0.5), null);
  });
});

describe("mermaidRender auth and environment transitions", () => {
  test("preserves displayed diagrams across transient disconnect/reconnect to the same environment", () => {
    const t0 = resolveMermaidAuthTransition(null, { phase: "starting", environmentId: null, hasReadScope: false });
    assert.deepEqual(t0, { action: "keep", canRequest: false, activeEnvKey: null });

    const t1 = resolveMermaidAuthTransition(t0.activeEnvKey, {
      phase: "ready",
      environmentId: "env-a",
      hasReadScope: true,
    });
    assert.deepEqual(t1, { action: "keep", canRequest: true, activeEnvKey: "env-a" });

    // Short disconnect: keep cached/displayed diagrams and pause new requests.
    const t2 = resolveMermaidAuthTransition(t1.activeEnvKey, {
      phase: "reconnecting",
      environmentId: null,
      hasReadScope: false,
    });
    assert.deepEqual(t2, { action: "keep", canRequest: false, activeEnvKey: "env-a" });

    // A new welcome may arrive before subscriptions are ready. Keep the old diagram but issue no requests.
    assert.deepEqual(
      resolveMermaidAuthTransition(t2.activeEnvKey, {
        phase: "reconnecting",
        environmentId: "env-a",
        hasReadScope: true,
      }),
      t2,
    );
    // Reconnect to same authorized environment: keep cache and resume visible unfinished diagrams.
    const t3 = resolveMermaidAuthTransition(t2.activeEnvKey, {
      phase: "ready",
      environmentId: "env-a",
      hasReadScope: true,
    });
    assert.deepEqual(t3, { action: "keep", canRequest: true, activeEnvKey: "env-a" });
  });

  test("clears cache and active URLs on environment change, read scope loss, or incompatible state", () => {
    const missing = resolveMermaidAuthTransition("env-a", { phase: "ready", environmentId: null, hasReadScope: false });
    assert.deepEqual(missing, { action: "clear", canRequest: false, activeEnvKey: null });
    const switched = resolveMermaidAuthTransition("env-a", {
      phase: "ready",
      environmentId: "env-b",
      hasReadScope: true,
    });
    assert.deepEqual(switched, { action: "clear", canRequest: true, activeEnvKey: "env-b" });

    const revoked = resolveMermaidAuthTransition("env-b", {
      phase: "ready",
      environmentId: "env-b",
      hasReadScope: false,
    });
    assert.deepEqual(revoked, { action: "clear", canRequest: false, activeEnvKey: null });

    const incompatible = resolveMermaidAuthTransition("env-a", {
      phase: "incompatible",
      environmentId: null,
      hasReadScope: false,
    });
    assert.deepEqual(incompatible, { action: "clear", canRequest: false, activeEnvKey: null });
  });
});

describe("mermaidRender hidden placeholder sizing", () => {
  test("preserves exact display dimensions while hidden lease is released or while visible diagram is loading", () => {
    const hiddenBase = {
      lastSize: { source: "graph LR\nA-->B", naturalWidth: 1200, naturalHeight: 360 },
      currentSource: "graph LR\nA-->B",
      hasDisplayed: false,
      sourceMode: false,
      eligible: true,
      hasAuthEnv: true,
      visible: false,
      loading: false,
      zoomed: false,
      columnWidth: 810.8,
    } as const;

    const ph = resolveMermaidPlaceholderSize(hiddenBase);
    assert.deepEqual(ph, computeMermaidDisplaySize(1200, 360, false, 810.8));
    assert.deepEqual(
      resolveMermaidPlaceholderSize({ ...hiddenBase, zoomed: true }),
      computeMermaidDisplaySize(1200, 360, true, 810.8),
    );
    // Visible + actively loading/retrying holds height to prevent flashing back to source code.
    assert.deepEqual(
      resolveMermaidPlaceholderSize({ ...hiddenBase, visible: true, loading: true }),
      computeMermaidDisplaySize(1200, 360, false, 810.8),
    );
  });

  test("M5: exits blank placeholder immediately when visible and not loading (failure, exhausted retry, or lease failure)", () => {
    const base = {
      lastSize: { source: "graph LR\nA-->B", naturalWidth: 800, naturalHeight: 400 },
      currentSource: "graph LR\nA-->B",
      hasDisplayed: false,
      sourceMode: false,
      eligible: true,
      hasAuthEnv: true,
      visible: true,
      loading: false,
      zoomed: false,
      columnWidth: 640,
    } as const;

    // Visible with no in-flight request or busy retry must return null so <CodeBlock> fallback renders.
    assert.equal(resolveMermaidPlaceholderSize(base), null);

    // Recovering into a new visible load or hiding again resumes placeholder sizing if lastSize is still present.
    assert.deepEqual(
      resolveMermaidPlaceholderSize({ ...base, loading: true }),
      computeMermaidDisplaySize(800, 400, false, 640),
    );
    assert.deepEqual(
      resolveMermaidPlaceholderSize({ ...base, visible: false }),
      computeMermaidDisplaySize(800, 400, false, 640),
    );
  });

  test("returns null when live image is shown, source tab is active, source changed, or block is ineligible/unauthed", () => {
    const base = {
      lastSize: { source: "graph LR\nA-->B", naturalWidth: 800, naturalHeight: 400 },
      currentSource: "graph LR\nA-->B",
      hasDisplayed: false,
      sourceMode: false,
      eligible: true,
      hasAuthEnv: true,
      visible: false,
      loading: false,
      zoomed: false,
      columnWidth: 640,
    } as const;

    assert.equal(resolveMermaidPlaceholderSize({ ...base, hasDisplayed: true }), null);
    assert.equal(resolveMermaidPlaceholderSize({ ...base, sourceMode: true }), null);
    assert.equal(resolveMermaidPlaceholderSize({ ...base, eligible: false }), null);
    assert.equal(resolveMermaidPlaceholderSize({ ...base, hasAuthEnv: false }), null);
    assert.equal(resolveMermaidPlaceholderSize({ ...base, lastSize: null }), null);
    assert.equal(resolveMermaidPlaceholderSize({ ...base, currentSource: "graph TD\nA-->C" }), null);
  });
});
