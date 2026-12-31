import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Item, LiveItem, Turn } from "@suco/protocol/client";
import type { ConversationRow, ConversationState } from "./conversation.ts";
import {
  HISTORY_SCROLLBAR_MIN_THUMB_HEIGHT,
  historyScrollMetrics,
  historyScrollTarget,
  historyScrollbarRange,
  historyScrollbarStep,
  historyScrollbarTrackY,
  historyThumbDragProgress,
  historyThumbLayout,
  historyTrackClickProgress,
  type HistoryScrollMetricsInput,
} from "./historyScrollbar.ts";

const MODEL = { provider: "codex", model: "gpt-5", effort: null, speed: null, ultracode: false } as const;

function makeTurn(id: string, ordinal: number): Turn {
  return {
    id,
    threadId: "t1",
    ordinal,
    status: "running",
    workspaceId: "w",
    workspaceVersion: 1,
    requestedBy: "user",
    model: MODEL,
    freshContext: false,
    undoneAt: null,
    handoff: null,
    checklist: null,
    taskId: null,
    generation: null,
    guest: null,
    nativeTurnId: null,
    interruptRequestedAt: null,
    error: null,
    usage: null,
    createdAt: ordinal,
    startedAt: ordinal,
    completedAt: null,
  };
}

function makeItem(id: string, ordinal: number, turnId = "turn-1"): Extract<Item, { kind: "assistant_message" }> {
  return {
    id,
    threadId: "t1",
    turnId,
    ordinal,
    kind: "assistant_message",
    createdAt: ordinal,
    updatedAt: ordinal,
    text: `msg-${ordinal}`,
  };
}

function makeItemRow(item: Item): ConversationRow {
  return {
    kind: "item",
    key: item.id,
    item,
    turn: undefined,
    liveOutput: null,
  };
}

function makeLiveRow(itemId: string, kind: LiveItem["kind"] = "assistant_message"): ConversationRow {
  const live: LiveItem = {
    itemId,
    threadId: "t1",
    turnId: "turn-live",
    kind,
    text: "streaming...",
    truncated: false,
  };
  return { kind: "live", key: itemId, live };
}

function makeState(overrides: Partial<ConversationState> = {}): ConversationState {
  return {
    threadId: "t1",
    sequence: 1,
    turns: new Map(),
    items: new Map(),
    requests: new Map(),
    hasMore: false,
    oldestOrdinal: null,
    ...overrides,
  };
}

function makeInput(overrides: Partial<HistoryScrollMetricsInput> = {}): HistoryScrollMetricsInput {
  return {
    firstOrdinal: 1400,
    lastOrdinal: 1425,
    totalOrdinal: 2000,
    top: 4000,
    viewport: 700,
    content: 12000,
    hasMore: true,
    hasNewer: true,
    ...overrides,
  };
}

describe("historyScrollMetrics", () => {
  test("stays completely stable when off-screen older/newer pages load or trim", () => {
    // Reproduces the 500-turn regression where native scrollbar jumped from 4% to 53%
    // as an older page prepended and the newer tail trimmed while visible entries stayed the same.
    const beforePaging = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1400,
        lastOrdinal: 1425,
        totalOrdinal: 2000,
        top: 80, // near top of loaded window (~0.7% of window)
        content: 12000,
        viewport: 700,
        hasMore: true,
        hasNewer: true,
      }),
    );
    const afterPrependAndTrim = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1400,
        lastOrdinal: 1425,
        totalOrdinal: 2000,
        top: 5600, // shifted to middle of new window (~53% of window)
        content: 11200,
        viewport: 700,
        hasMore: true,
        hasNewer: true,
      }),
    );
    const afterGrowWindow = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1400,
        lastOrdinal: 1425,
        totalOrdinal: 2000,
        top: 14000,
        content: 24000,
        viewport: 700,
        hasMore: true,
        hasNewer: true,
      }),
    );

    assert.ok(beforePaging);
    assert.ok(afterPrependAndTrim);
    assert.ok(afterGrowWindow);
    assert.equal(beforePaging.progress, afterPrependAndTrim.progress);
    assert.equal(beforePaging.progress, afterGrowWindow.progress);
    assert.equal(beforePaging.fraction, afterPrependAndTrim.fraction);
    assert.equal(beforePaging.fraction, afterGrowWindow.fraction);
    assert.ok(beforePaging.progress > 0.69 && beforePaging.progress < 0.72);
  });

  test("reports exact 0 at true top and exact 1 at true bottom, including with rubber-band overscroll", () => {
    const trueTop = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1,
        lastOrdinal: 20,
        totalOrdinal: 2000,
        top: 0,
        hasMore: false,
        hasNewer: true,
      }),
    );
    assert.ok(trueTop);
    assert.equal(trueTop.progress, 0);
    assert.ok(trueTop.fraction > 0 && trueTop.fraction < 1);

    // Filtered/hidden entry #1 so earliest visible row starts at ordinal 3, still at true top (`!hasMore`).
    const filteredTrueTop = historyScrollMetrics(
      makeInput({
        firstOrdinal: 3,
        lastOrdinal: 20,
        totalOrdinal: 2000,
        top: -24, // macOS rubber-band bounce past top
        hasMore: false,
        hasNewer: true,
      }),
    );
    assert.ok(filteredTrueTop);
    assert.equal(filteredTrueTop.progress, 0);

    const trueBottom = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1981,
        lastOrdinal: 2000,
        totalOrdinal: 2000,
        top: 11300, // content(12000) - viewport(700)
        hasMore: true,
        hasNewer: false,
      }),
    );
    assert.ok(trueBottom);
    assert.equal(trueBottom.progress, 1);

    // Rubber-band bounce past bottom & trailing hidden entry.
    const bouncedBottom = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1980,
        lastOrdinal: 1998,
        totalOrdinal: 2000,
        top: 11340,
        hasMore: true,
        hasNewer: false,
      }),
    );
    assert.ok(bouncedBottom);
    assert.equal(bouncedBottom.progress, 1);
  });

  test("does not snap to 0 or 1 at a virtual window's fake top or fake bottom", () => {
    const fakeTop = historyScrollMetrics(
      makeInput({
        firstOrdinal: 600,
        lastOrdinal: 620,
        totalOrdinal: 2000,
        top: 0,
        hasMore: true,
        hasNewer: true,
      }),
    );
    assert.ok(fakeTop);
    assert.ok(fakeTop.progress > 0.25 && fakeTop.progress < 0.35);

    const fakeTopBounced = historyScrollMetrics(
      makeInput({
        firstOrdinal: 600,
        lastOrdinal: 620,
        totalOrdinal: 2000,
        top: -30,
        hasMore: true,
        hasNewer: true,
      }),
    );
    assert.deepEqual(fakeTopBounced, fakeTop);

    const fakeBottom = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1400,
        lastOrdinal: 1420,
        totalOrdinal: 2000,
        top: 11300,
        hasMore: true,
        hasNewer: true,
      }),
    );
    assert.ok(fakeBottom);
    assert.ok(fakeBottom.progress > 0.65 && fakeBottom.progress < 0.75);

    // Defensive: even if `lastOrdinal === totalOrdinal` while `hasNewer` is still true, never report 1.
    const staleTotalFakeBottom = historyScrollMetrics(
      makeInput({
        firstOrdinal: 990,
        lastOrdinal: 1000,
        totalOrdinal: 1000,
        top: 11300,
        hasMore: true,
        hasNewer: true,
      }),
    );
    assert.ok(staleTotalFakeBottom);
    assert.ok(staleTotalFakeBottom.progress < 1);

    // Defensive: even if `firstOrdinal === 1` while `hasMore` is still true, never report 0.
    const staleFloorFakeTop = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1,
        lastOrdinal: 15,
        totalOrdinal: 1000,
        top: 0,
        hasMore: true,
        hasNewer: true,
      }),
    );
    assert.ok(staleFloorFakeTop);
    assert.ok(staleFloorFakeTop.progress > 0);
  });

  test("handles short pages (content <= viewport) across top, middle, bottom, and full-fit sessions", () => {
    // Short middle page inside a long session: neither endpoint, small draggable fraction.
    const shortMiddle = historyScrollMetrics(
      makeInput({
        firstOrdinal: 995,
        lastOrdinal: 1005,
        totalOrdinal: 2000,
        top: 0,
        content: 240,
        viewport: 700,
        hasMore: true,
        hasNewer: true,
      }),
    );
    assert.ok(shortMiddle);
    assert.ok(shortMiddle.progress > 0.45 && shortMiddle.progress < 0.55);
    assert.ok(shortMiddle.fraction > 0 && shortMiddle.fraction < 0.05);

    // Short oldest page: true top.
    const shortTop = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1,
        lastOrdinal: 6,
        totalOrdinal: 2000,
        top: 0,
        content: 180,
        viewport: 700,
        hasMore: false,
        hasNewer: true,
      }),
    );
    assert.ok(shortTop);
    assert.equal(shortTop.progress, 0);
    assert.ok(shortTop.fraction > 0 && shortTop.fraction < 0.05);

    // Short newest page: true bottom.
    const shortBottom = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1995,
        lastOrdinal: 2000,
        totalOrdinal: 2000,
        top: 0,
        content: 220,
        viewport: 700,
        hasMore: true,
        hasNewer: false,
      }),
    );
    assert.ok(shortBottom);
    assert.equal(shortBottom.progress, 1);
    assert.ok(shortBottom.fraction > 0 && shortBottom.fraction < 0.05);

    // Full session fits with no unloaded pages: fraction is 1 (not scrollable).
    const fullFit = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1,
        lastOrdinal: 8,
        totalOrdinal: 8,
        top: 0,
        content: 400,
        viewport: 700,
        hasMore: false,
        hasNewer: false,
      }),
    );
    assert.deepEqual(fullFit, { progress: 0, fraction: 1 });
  });

  test("prevents collapsed folds spanning many tools from filling the whole track", () => {
    // Collapsed 350-tool fold rendered as a 36pt bar inside an 8000pt window.
    const collapsedInTallWindow = historyScrollMetrics(
      makeInput({
        firstOrdinal: 95,
        lastOrdinal: 460,
        totalOrdinal: 500,
        top: 2000,
        viewport: 700,
        content: 8000,
        hasMore: true,
        hasNewer: true,
      }),
    );
    assert.ok(collapsedInTallWindow);
    // Must be bounded by viewport / content (700 / 8000 = 0.0875), NOT 366 / 500 = 0.732.
    assert.ok(collapsedInTallWindow.fraction <= 700 / 8000 + 1e-9);

    // Short page dominated by a huge collapsed fold while unloaded pages still exist:
    // capped strictly below 1 so the scrollbar remains draggable.
    const collapsedInShortPagedWindow = historyScrollMetrics(
      makeInput({
        firstOrdinal: 2,
        lastOrdinal: 499,
        totalOrdinal: 500,
        top: 0,
        viewport: 700,
        content: 300,
        hasMore: true,
        hasNewer: true,
      }),
    );
    assert.ok(collapsedInShortPagedWindow);
    assert.ok(collapsedInShortPagedWindow.fraction <= 0.5);
  });

  test("handles single super-tall rows smoothly and monotonically", () => {
    // 1) Single-entry session with 5000pt content.
    const singleStart = historyScrollMetrics({
      firstOrdinal: 1,
      lastOrdinal: 1,
      totalOrdinal: 1,
      top: 0,
      viewport: 700,
      content: 5000,
      hasMore: false,
      hasNewer: false,
    });
    const singleMid = historyScrollMetrics({
      firstOrdinal: 1,
      lastOrdinal: 1,
      totalOrdinal: 1,
      top: 2150,
      viewport: 700,
      content: 5000,
      hasMore: false,
      hasNewer: false,
    });
    const singleEnd = historyScrollMetrics({
      firstOrdinal: 1,
      lastOrdinal: 1,
      totalOrdinal: 1,
      top: 4300,
      viewport: 700,
      content: 5000,
      hasMore: false,
      hasNewer: false,
    });
    assert.ok(singleStart && singleMid && singleEnd);
    assert.equal(singleStart.progress, 0);
    assert.equal(singleMid.progress, 0.5);
    assert.equal(singleEnd.progress, 1);
    assert.ok(Math.abs(singleMid.fraction - 700 / 5000) < 1e-9);

    // 2) Two super-tall rows (5000pt each): progress stays smooth and monotonic across the boundary.
    const samples = [
      { firstOrdinal: 1, lastOrdinal: 1, top: 0 },
      { firstOrdinal: 1, lastOrdinal: 1, top: 1500 },
      { firstOrdinal: 1, lastOrdinal: 1, top: 4300 },
      { firstOrdinal: 1, lastOrdinal: 2, top: 4301 },
      { firstOrdinal: 1, lastOrdinal: 2, top: 5000 },
      { firstOrdinal: 2, lastOrdinal: 2, top: 5001 },
      { firstOrdinal: 2, lastOrdinal: 2, top: 7500 },
      { firstOrdinal: 2, lastOrdinal: 2, top: 9300 },
    ].map((s) =>
      historyScrollMetrics({
        ...s,
        totalOrdinal: 2,
        viewport: 700,
        content: 10000,
        hasMore: false,
        hasNewer: false,
      }),
    );
    for (let i = 0; i < samples.length; i++) {
      assert.ok(samples[i]);
      if (i > 0) {
        assert.ok(
          samples[i]!.progress >= samples[i - 1]!.progress,
          `expected monotonic progress at step ${i}: ${samples[i - 1]!.progress} -> ${samples[i]!.progress}`,
        );
      }
    }
    assert.equal(samples[0]!.progress, 0);
    assert.equal(samples.at(-1)!.progress, 1);

    // 3) Super-tall trailing row at bottom of a long session stays invariant when older pages prepend.
    const tallBottomBefore = historyScrollMetrics(
      makeInput({
        firstOrdinal: 2000,
        lastOrdinal: 2000,
        totalOrdinal: 2000,
        top: 6000,
        content: 10000, // maxOffset = 9300, remainingBottom = 3300
        viewport: 700,
        hasMore: true,
        hasNewer: false,
      }),
    );
    const tallBottomAfterPrepend = historyScrollMetrics(
      makeInput({
        firstOrdinal: 2000,
        lastOrdinal: 2000,
        totalOrdinal: 2000,
        top: 11000, // +5000pt prepended above
        content: 15000, // maxOffset = 14300, remainingBottom = 3300 (unchanged!)
        viewport: 700,
        hasMore: true,
        hasNewer: false,
      }),
    );
    assert.ok(tallBottomBefore && tallBottomAfterPrepend);
    assert.ok(tallBottomBefore.progress < 1);
    assert.equal(tallBottomBefore.progress, tallBottomAfterPrepend.progress);

    // 4) Super-tall leading row at top of a long session stays invariant when newer tail pages trim.
    const tallTopBefore = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1,
        lastOrdinal: 1,
        totalOrdinal: 2000,
        top: 1400,
        content: 14000,
        viewport: 700,
        hasMore: false,
        hasNewer: true,
      }),
    );
    const tallTopAfterTailTrim = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1,
        lastOrdinal: 1,
        totalOrdinal: 2000,
        top: 1400,
        content: 8000, // newer tail trimmed off-screen
        viewport: 700,
        hasMore: false,
        hasNewer: true,
      }),
    );
    assert.ok(tallTopBefore && tallTopAfterTailTrim);
    assert.ok(tallTopBefore.progress > 0 && tallTopBefore.progress < 0.001);
    assert.equal(tallTopBefore.progress, tallTopAfterTailTrim.progress);
  });

  test("handles live arrivals where lastOrdinal momentarily exceeds cached totalOrdinal", () => {
    const lagged = historyScrollMetrics(
      makeInput({
        firstOrdinal: 1990,
        lastOrdinal: 2003,
        totalOrdinal: 2000,
        top: 11300,
        content: 12000,
        viewport: 700,
        hasMore: true,
        hasNewer: false,
      }),
    );
    assert.ok(lagged);
    assert.equal(lagged.progress, 1);
    assert.ok(lagged.fraction > 0 && lagged.fraction < 1);
  });

  test("remains monotonic when scrolling down through normal rows and a collapsed fold", () => {
    const steps: Array<[number, number]> = [
      [1, 20],
      [21, 45],
      [80, 100],
      [81, 400], // collapsed fold 101..400 enters viewport
      [90, 410],
      [401, 425], // collapsed fold exits top
      [980, 1000],
    ];
    let prev = -1;
    for (const [firstOrdinal, lastOrdinal] of steps) {
      const m = historyScrollMetrics(
        makeInput({
          firstOrdinal,
          lastOrdinal,
          totalOrdinal: 1000,
          top: firstOrdinal === 1 ? 0 : lastOrdinal === 1000 ? 11300 : 5000,
          hasMore: firstOrdinal > 1,
          hasNewer: lastOrdinal < 1000,
        }),
      );
      assert.ok(m);
      assert.ok(m.progress >= prev, `non-monotonic at [${firstOrdinal}, ${lastOrdinal}]: ${prev} -> ${m.progress}`);
      prev = m.progress;
    }
    assert.equal(prev, 1);
  });

  test("returns null for invalid or unmeasured inputs", () => {
    assert.equal(historyScrollMetrics(makeInput({ viewport: 0 })), null);
    assert.equal(historyScrollMetrics(makeInput({ viewport: -100 })), null);
    assert.equal(historyScrollMetrics(makeInput({ content: 0 })), null);
    assert.equal(historyScrollMetrics(makeInput({ content: -50 })), null);
    assert.equal(historyScrollMetrics(makeInput({ totalOrdinal: 0 })), null);
    assert.equal(historyScrollMetrics(makeInput({ totalOrdinal: -5 })), null);
    assert.equal(historyScrollMetrics(makeInput({ firstOrdinal: 0 })), null);
    assert.equal(historyScrollMetrics(makeInput({ firstOrdinal: 500, lastOrdinal: 400 })), null);
    assert.equal(historyScrollMetrics(makeInput({ top: Number.NaN })), null);
    assert.equal(historyScrollMetrics(makeInput({ viewport: Number.POSITIVE_INFINITY })), null);
    assert.equal(historyScrollMetrics(makeInput({ totalOrdinal: Number.NaN })), null);
  });
});

describe("historyScrollTarget & round-trip consistency", () => {
  test("maps endpoints accurately and clamps out-of-range or abnormal inputs", () => {
    assert.equal(historyScrollTarget(0, 500), 1);
    assert.equal(historyScrollTarget(-0.5, 500), 1);
    assert.equal(historyScrollTarget(1, 500), 500);
    assert.equal(historyScrollTarget(1.5, 500), 500);
    assert.equal(historyScrollTarget(0.5, 501), 251);
    assert.equal(historyScrollTarget(0.25, 2001), 501);
    assert.equal(historyScrollTarget(0.75, 2001), 1501);

    // Degenerate and non-finite inputs stay valid 1-based integers.
    assert.equal(historyScrollTarget(0.5, 1), 1);
    assert.equal(historyScrollTarget(0.5, 0), 1);
    assert.equal(historyScrollTarget(0.5, -10), 1);
    assert.equal(historyScrollTarget(0.5, Number.NaN), 1);
    assert.equal(historyScrollTarget(0.5, Number.POSITIVE_INFINITY), 1);
    assert.equal(historyScrollTarget(Number.NaN, 500), 1);
    assert.equal(historyScrollTarget(1, 500.8), 500);
  });

  test("round-trips drag progress -> target ordinal -> centered visible range -> metrics progress", () => {
    const totalOrdinal = 2000;
    const windowSize = 20;
    const testPoints = [0, 0.05, 0.15, 0.25, 0.5, 0.75, 0.9, 1];

    for (const p of testPoints) {
      const target = historyScrollTarget(p, totalOrdinal);
      let firstOrdinal: number;
      let lastOrdinal: number;
      let hasMore: boolean;
      let hasNewer: boolean;
      let top: number;

      if (p === 0) {
        firstOrdinal = 1;
        lastOrdinal = windowSize;
        hasMore = false;
        hasNewer = true;
        top = 0;
      } else if (p === 1) {
        firstOrdinal = totalOrdinal - windowSize + 1;
        lastOrdinal = totalOrdinal;
        hasMore = true;
        hasNewer = false;
        top = 11300;
      } else {
        const half = Math.floor(windowSize / 2);
        firstOrdinal = Math.max(1, Math.min(totalOrdinal - windowSize + 1, target - half));
        lastOrdinal = firstOrdinal + windowSize - 1;
        hasMore = firstOrdinal > 1;
        hasNewer = lastOrdinal < totalOrdinal;
        top = 5000;
      }

      const m = historyScrollMetrics({
        firstOrdinal,
        lastOrdinal,
        totalOrdinal,
        top,
        viewport: 700,
        content: 12000,
        hasMore,
        hasNewer,
      });
      assert.ok(m);
      if (p === 0) {
        assert.equal(m.progress, 0);
      } else if (p === 1) {
        assert.equal(m.progress, 1);
      } else {
        assert.ok(
          Math.abs(m.progress - p) <= 0.01,
          `round-trip drift too large for p=${p}: target=${target}, got ${m.progress}`,
        );
      }
    }
  });
});

describe("thumb geometry and drag helpers", () => {
  test("enforces minimum thumb height and exact bounds", () => {
    const tiny = historyThumbLayout({ progress: 0.5, fraction: 0.002 }, 600);
    assert.ok(tiny);
    assert.equal(tiny.height, HISTORY_SCROLLBAR_MIN_THUMB_HEIGHT);
    assert.equal(tiny.travel, 600 - 32);
    assert.equal(tiny.top, (600 - 32) / 2);

    const atTop = historyThumbLayout({ progress: 0, fraction: 0.1 }, 600);
    assert.deepEqual(atTop, { height: 60, top: 0, travel: 540 });

    const atBottom = historyThumbLayout({ progress: 1, fraction: 0.1 }, 600);
    assert.deepEqual(atBottom, { height: 60, top: 540, travel: 540 });

    // Very short track clamps thumb height to trackHeight with zero travel.
    const cramped = historyThumbLayout({ progress: 0.5, fraction: 0.2 }, 20);
    assert.deepEqual(cramped, { height: 20, top: 0, travel: 0 });

    // Invalid inputs return null.
    assert.equal(historyThumbLayout({ progress: 0.5, fraction: 0.1 }, 0), null);
    assert.equal(historyThumbLayout({ progress: 0.5, fraction: 0 }, 600), null);
    assert.equal(historyThumbLayout({ progress: Number.NaN, fraction: 0.1 }, 600), null);
  });

  test("drag progress freezes origin & travel and reaches exact 0 and 1", () => {
    assert.equal(historyThumbDragProgress(0.5, 0, 500), 0.5);
    assert.equal(historyThumbDragProgress(0.5, 250, 500), 1);
    assert.equal(historyThumbDragProgress(0.5, 400, 500), 1);
    assert.equal(historyThumbDragProgress(0.5, -250, 500), 0);
    assert.equal(historyThumbDragProgress(0.5, -400, 500), 0);
    assert.equal(historyThumbDragProgress(0.2, 100, 500), 0.4);
    assert.equal(historyThumbDragProgress(0.3, Number.NaN, 500), 0.3);
    assert.equal(historyThumbDragProgress(0.3, 100, 0), 0.3);
  });

  test("track click centers thumb on pointer and clamps to endpoints", () => {
    assert.equal(historyTrackClickProgress(0, 40, 440), 0);
    assert.equal(historyTrackClickProgress(20, 40, 440), 0);
    assert.equal(historyTrackClickProgress(220, 40, 440), 0.5);
    assert.equal(historyTrackClickProgress(420, 40, 440), 1);
    assert.equal(historyTrackClickProgress(500, 40, 440), 1);
    assert.equal(historyTrackClickProgress(100, 440, 440), 0);
  });

  test("accessibility page step moves monotonically and clamps at 0 and 1", () => {
    assert.equal(historyScrollbarStep({ progress: 0.5, fraction: 0.1 }, "older"), 0.4);
    assert.equal(historyScrollbarStep({ progress: 0.5, fraction: 0.1 }, "newer"), 0.6);
    assert.equal(historyScrollbarStep({ progress: 0.02, fraction: 0.005 }, "older"), 0);
    assert.equal(historyScrollbarStep({ progress: 0.98, fraction: 0.005 }, "newer"), 1);
    // Tiny fraction uses 5% minimum step; large fraction caps at 25%.
    assert.ok(Math.abs(historyScrollbarStep({ progress: 0.5, fraction: 0.001 }, "newer") - 0.55) < 1e-9);
    assert.ok(Math.abs(historyScrollbarStep({ progress: 0.5, fraction: 0.5 }, "newer") - 0.75) < 1e-9);
  });

  test("parent-container hit test matches only the right inset track strip", () => {
    // 800x700 container, default hitWidth=14 (x in [786, 800]), insetY=4 (y in [4, 696], trackHeight=692).
    assert.equal(historyScrollbarTrackY(785.9, 100, 800, 700), null);
    assert.equal(historyScrollbarTrackY(400, 100, 800, 700), null);
    assert.equal(historyScrollbarTrackY(800.1, 100, 800, 700), null);
    assert.equal(historyScrollbarTrackY(792, 3.5, 800, 700), null);
    assert.equal(historyScrollbarTrackY(792, 696.5, 800, 700), null);

    assert.equal(historyScrollbarTrackY(786, 4, 800, 700), 0);
    assert.equal(historyScrollbarTrackY(795, 104, 800, 700), 100);
    assert.equal(historyScrollbarTrackY(800, 696, 800, 700), 692);

    // Invalid geometry never matches.
    assert.equal(historyScrollbarTrackY(Number.NaN, 100, 800, 700), null);
    assert.equal(historyScrollbarTrackY(795, 100, 0, 700), null);
    assert.equal(historyScrollbarTrackY(795, 4, 800, 8), null);
  });
});

describe("historyScrollbarRange", () => {
  test("prefers real visible entry ordinals over surrounding rows", () => {
    const i100 = makeItem("i-100", 100);
    const i105 = makeItem("i-105", 105);
    const i110 = makeItem("i-110", 110);
    const rows: ConversationRow[] = [
      makeItemRow(i100),
      makeItemRow(i105),
      makeLiveRow("live-unrecorded"),
      { kind: "thinking", key: "thinking", turn: makeTurn("turn-live", 10) },
      makeItemRow(i110),
    ];
    const state = makeState({
      items: new Map([
        [i100.id, i100],
        [i105.id, i105],
        [i110.id, i110],
      ]),
      hasMore: true,
      oldestOrdinal: 100,
    });

    assert.deepEqual(historyScrollbarRange(rows, 1, 3, state), { firstOrdinal: 105, lastOrdinal: 105 });
    assert.deepEqual(historyScrollbarRange(rows, 0, 4, state), { firstOrdinal: 100, lastOrdinal: 110 });
  });

  test("resolves a full-screen recorded live row via state.items.get(row.key)?.ordinal", () => {
    const i1999 = makeItem("i-1999", 1999);
    const recordedLive = makeItem("live-2001", 2001);
    const rows: ConversationRow[] = [
      makeItemRow(i1999),
      makeLiveRow("live-2001"),
      { kind: "thinking", key: "thinking", turn: makeTurn("turn-live", 500) },
    ];
    const state = makeState({
      items: new Map([
        [i1999.id, i1999],
        [recordedLive.id, recordedLive],
      ]),
      hasMore: true,
      oldestOrdinal: 1900,
    });

    // Only the live + thinking rows are visible on screen.
    assert.deepEqual(historyScrollbarRange(rows, 1, 2, state), { firstOrdinal: 2001, lastOrdinal: 2001 });
  });

  test("resolves a full-screen live_reasoning episode via recorded state.items", () => {
    const recordedReasoning = makeItem("r-2002", 2002);
    const rows: ConversationRow[] = [
      {
        kind: "episode",
        key: "ep-live",
        episodeId: "ep-1",
        live: true,
        spinning: true,
        summary: "Thinking",
        outcomes: [],
        steps: [
          {
            kind: "live_reasoning",
            key: "r-2002",
            live: {
              itemId: "r-2002",
              threadId: "t1",
              turnId: "turn-live",
              kind: "reasoning",
              text: "reasoning...",
              truncated: false,
            },
          },
        ],
        images: [],
        innerKeys: ["r-2002"],
      },
    ];
    const state = makeState({
      items: new Map([[recordedReasoning.id, recordedReasoning]]),
      hasMore: true,
      oldestOrdinal: 1950,
    });

    assert.deepEqual(historyScrollbarRange(rows, 0, 0, state), { firstOrdinal: 2002, lastOrdinal: 2002 });
  });

  test("approximates full-screen unrecorded live/thinking tail from preceding window entry without returning null", () => {
    const i1998 = makeItem("i-1998", 1998);
    const i2000 = makeItem("i-2000", 2000);
    const rows: ConversationRow[] = [
      makeItemRow(i1998),
      makeItemRow(i2000),
      makeLiveRow("live-unrecorded"),
      { kind: "thinking", key: "thinking", turn: makeTurn("turn-live", 500) },
    ];
    const state = makeState({
      items: new Map([
        [i1998.id, i1998],
        [i2000.id, i2000],
      ]),
      hasMore: true,
      oldestOrdinal: 1900,
    });

    const visible = historyScrollbarRange(rows, 2, 3, state);
    assert.deepEqual(visible, { firstOrdinal: 2000, lastOrdinal: 2000 });

    // Feeds cleanly into historyScrollMetrics at both true bottom and scrolled-up positions inside the live row.
    const atBottom = historyScrollMetrics({
      ...visible!,
      totalOrdinal: 2000,
      top: 11300,
      viewport: 700,
      content: 12000,
      hasMore: true,
      hasNewer: false,
    });
    assert.ok(atBottom);
    assert.equal(atBottom.progress, 1);

    const scrolledUpInsideLive = historyScrollMetrics({
      ...visible!,
      totalOrdinal: 2000,
      top: 9500,
      viewport: 700,
      content: 12000,
      hasMore: true,
      hasNewer: false,
    });
    assert.ok(scrolledUpInsideLive);
    assert.ok(scrolledUpInsideLive.progress > 0.99 && scrolledUpInsideLive.progress < 1);
  });

  test("approximates unnumbered interior/boundary rows on a detached historical page without fabricating global tail", () => {
    const i501 = makeItem("i-501", 501);
    const i540 = makeItem("i-540", 540);
    const i541 = makeItem("i-541", 541);
    const i600 = makeItem("i-600", 600);
    const turn = makeTurn("turn-50", 50);
    const rows: ConversationRow[] = [
      { kind: "switch", key: "sw-top", turn, from: null, otherConversation: false },
      makeItemRow(i501),
      makeItemRow(i540),
      { kind: "divider", key: "div-mid" },
      makeItemRow(i541),
      makeItemRow(i600),
      { kind: "turnEnd", key: "end-bot", turn },
    ];
    // Detached historical window [500..600] out of a 2000-entry session.
    const state = makeState({
      items: new Map([
        [i501.id, i501],
        [i540.id, i540],
        [i541.id, i541],
        [i600.id, i600],
      ]),
      hasMore: true,
      hasNewer: true,
      oldestOrdinal: 500,
      newestOrdinal: 600,
    });

    // Leading unnumbered banner -> current window floor (500), never 0 or global tail 2000.
    assert.deepEqual(historyScrollbarRange(rows, 0, 0, state), { firstOrdinal: 500, lastOrdinal: 500 });

    // Middle unnumbered divider -> bracketed by adjacent real rows [540, 541].
    assert.deepEqual(historyScrollbarRange(rows, 3, 3, state), { firstOrdinal: 540, lastOrdinal: 541 });

    // Trailing unnumbered turnEnd -> current window ceiling (600), never global tail 2000.
    const trailing = historyScrollbarRange(rows, 6, 6, state);
    assert.deepEqual(trailing, { firstOrdinal: 600, lastOrdinal: 600 });
    const metrics = historyScrollMetrics({
      ...trailing!,
      totalOrdinal: 2000,
      top: 11300,
      viewport: 700,
      content: 12000,
      hasMore: true,
      hasNewer: true,
    });
    assert.ok(metrics);
    assert.ok(metrics.progress > 0.25 && metrics.progress < 0.35);
  });

  test("falls back to current window bounds when every row in rows is unnumbered, and returns null when state has no ordinals", () => {
    const turn = makeTurn("turn-1", 1);

    // Detached historical window with only structural rows -> uses its own [500, 600] bounds.
    const detachedState = makeState({
      hasMore: true,
      hasNewer: true,
      oldestOrdinal: 500,
      newestOrdinal: 600,
    });
    assert.deepEqual(
      historyScrollbarRange(
        [
          { kind: "divider", key: "d1" },
          { kind: "switch", key: "s1", turn, from: null, otherConversation: false },
        ],
        0,
        1,
        detachedState,
      ),
      { firstOrdinal: 500, lastOrdinal: 600 },
    );

    // Live tail window where only live + thinking are rendered -> anchors to window tail (2000), not oldestOrdinal (1900).
    const liveTailState = makeState({
      hasMore: true,
      oldestOrdinal: 1900,
      newestOrdinal: 2000,
    });
    assert.deepEqual(
      historyScrollbarRange(
        [makeLiveRow("live-only"), { kind: "thinking", key: "thinking", turn }],
        0,
        1,
        liveTailState,
      ),
      { firstOrdinal: 2000, lastOrdinal: 2000 },
    );

    // Brand-new session with zero persisted ordinals -> returns null so caller can keep native scrollbar.
    const emptyState = makeState({ hasMore: false, oldestOrdinal: null });
    assert.equal(historyScrollbarRange([{ kind: "thinking", key: "thinking", turn }], 0, 0, emptyState), null);
    assert.equal(historyScrollbarRange([], 0, 0, liveTailState), null);
    assert.equal(historyScrollbarRange([makeLiveRow("x")], Number.NaN, 0, liveTailState), null);
  });
});
