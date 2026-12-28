import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMessageScrollTracker, END_SETTLE_WINDOW_MS } from "./messageScroll.ts";

describe("createMessageScrollTracker", () => {
  it("settles immediately for short conversations that fit within the viewport", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    // Real trace: short thread (4 rows, contentH=285, viewH=870)
    assert.deepEqual(tracker.onScroll({ y: 0, contentHeight: 285, viewportHeight: 870 }, false, 100), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 0,
    });
  });

  it("ignores mismatched initialScrollAtEnd reports when measured height exceeds estimated height", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    // Real trace: be023b34 (7 rows, Round 1 ScrollTo=578 paired with Round 2 contentH=2978)
    assert.deepEqual(tracker.onScroll({ y: 578, contentHeight: 2978, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
    // Round 2 ScrollBy settles at end
    assert.deepEqual(tracker.onScroll({ y: 2108, contentHeight: 2978, viewportHeight: 870 }, false, 151), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2108,
    });
    // Frame 2 paced overscan bind settles at new end
    assert.deepEqual(tracker.onScroll({ y: 2162, contentHeight: 3032, viewportHeight: 870 }, false, 205), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2162,
    });
  });

  it("ignores multi-round settling reports including paced overscan intermediate offset", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    // Real trace: thread-c (7 rows, dist 1335.5 -> 48.0 -> 0.0)
    assert.deepEqual(tracker.onScroll({ y: 578, contentHeight: 2783.5, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
    assert.deepEqual(tracker.onScroll({ y: 2133.5, contentHeight: 3051.5, viewportHeight: 870 }, false, 150), {
      kind: "ignore",
    });
    assert.deepEqual(tracker.onScroll({ y: 2181.5, contentHeight: 3051.5, viewportHeight: 870 }, false, 204), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2181.5,
    });
  });

  it("does not exit settling prematurely on an overshot negative distance when estimated height exceeds measured height", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    // Real trace: 73f3146a (22 rows, Round 1 ScrollTo=3578 > maxOffset=3084.5 -> dist=-493.5, then dist=178.5 -> 0)
    assert.deepEqual(tracker.onScroll({ y: 3578, contentHeight: 3954.5, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
    assert.deepEqual(tracker.onScroll({ y: 2513.5, contentHeight: 3562, viewportHeight: 870 }, false, 151), {
      kind: "ignore",
    });
    assert.deepEqual(tracker.onScroll({ y: 2428, contentHeight: 3298, viewportHeight: 870 }, false, 202), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2428,
    });
  });

  it("exits settling immediately when the user starts a trackpad or scrollbar drag", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    tracker.userScrollStart();
    assert.deepEqual(tracker.onScroll({ y: 1500, contentHeight: 3000, viewportHeight: 870 }, false, 100), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 1500,
    });
  });

  it("exits settling immediately when mouse wheel or keyboard scrolls upward at a stable maxOffset", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    assert.deepEqual(tracker.onScroll({ y: 1800, contentHeight: 3000, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
    // Stable contentHeight & viewportHeight, y decreased -> unmistakable upward scroll
    assert.deepEqual(tracker.onScroll({ y: 1650, contentHeight: 3000, viewportHeight: 870 }, false, 130), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 1650,
    });
  });

  it("exits settling after the settle window expires so it never gets stuck", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    assert.deepEqual(tracker.onScroll({ y: 500, contentHeight: 3000, viewportHeight: 870 }, false, 1000), {
      kind: "ignore",
    });
    assert.deepEqual(
      tracker.onScroll({ y: 500, contentHeight: 3200, viewportHeight: 870 }, false, 1000 + END_SETTLE_WINDOW_MS),
      {
        kind: "apply",
        away: true,
        far: true,
        offsetY: 500,
      },
    );
  });

  it("exits settling immediately on programmatic release (find / locate / restoreY)", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();
    tracker.release();

    assert.deepEqual(tracker.onScroll({ y: 400, contentHeight: 3000, viewportHeight: 870 }, false, 100), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 400,
    });
  });

  it("defers a steady-state stale ScrollBy report when maxOffset grows without y moving upward", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();
    assert.deepEqual(tracker.onScroll({ y: 2108, contentHeight: 2978, viewportHeight: 870 }, false, 100), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2108,
    });

    // Late paced overscan or streaming growth: contentHeight jumps before ScrollBy(+400) lands
    assert.deepEqual(tracker.onScroll({ y: 2108, contentHeight: 3378, viewportHeight: 870 }, false, 150), {
      kind: "defer",
      away: true,
      far: true,
      offsetY: 2108,
    });
    // Next throttle tick: ScrollBy lands -> immediately applies at-end (caller cancels deferred timer)
    assert.deepEqual(tracker.onScroll({ y: 2508, contentHeight: 3378, viewportHeight: 870 }, false, 200), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2508,
    });
  });

  it("defers when viewportHeight shrinks (composer grows) without y moving upward, but applies immediately on user drag or upward scroll", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();
    tracker.onScroll({ y: 2108, contentHeight: 2978, viewportHeight: 870 }, false, 100);

    // Composer grows by 100pt -> viewportHeight shrinks to 770 -> maxOffset grew by 100 while y stayed 2108
    assert.deepEqual(tracker.onScroll({ y: 2108, contentHeight: 2978, viewportHeight: 770 }, false, 150), {
      kind: "defer",
      away: true,
      far: false,
      offsetY: 2108,
    });

    // User scrolls up immediately -> applied with zero deferral
    assert.deepEqual(tracker.onScroll({ y: 1800, contentHeight: 2978, viewportHeight: 770 }, false, 170), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 1800,
    });

    // Once already away, content growth is never deferred
    assert.deepEqual(tracker.onScroll({ y: 1800, contentHeight: 3300, viewportHeight: 770 }, true, 220), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 1800,
    });
  });

  it("keeps native end-follow frames pending until the moving end is reached", () => {
    const tracker = createMessageScrollTracker();
    const frame = (y: number, contentHeight: number, time: number) =>
      tracker.onScroll({ y, contentHeight, viewportHeight: 800 }, false, time);
    frame(200, 1000, 0);
    assert.equal(frame(200, 1500, 50).kind, "defer");
    assert.equal(frame(270, 1500, 100).kind, "defer");
    assert.equal(frame(500, 1550, 150).kind, "defer");
    assert.equal(frame(650, 1550, 200).kind, "defer");
    assert.deepEqual(frame(750, 1550, 250), { kind: "apply", away: false, far: false, offsetY: 750 });
  });

  it("immediately reports a stopped or interrupted follow", () => {
    for (const interrupt of ["stop", "up", "drag", "release"]) {
      const tracker = createMessageScrollTracker();
      const frame = (y: number, time: number) =>
        tracker.onScroll({ y, contentHeight: time === 0 ? 1000 : 1500, viewportHeight: 800 }, false, time);
      frame(200, 0);
      assert.equal(frame(270, 50).kind, "defer");
      if (interrupt === "drag") tracker.userScrollStart();
      if (interrupt === "release") tracker.release();
      const y = interrupt === "up" ? 220 : interrupt === "stop" ? 270 : 320;
      assert.deepEqual(frame(y, 100), { kind: "apply", away: true, far: true, offsetY: y }, interrupt);
    }
  });

  it("never defers while the user is actively dragging", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();
    tracker.onScroll({ y: 2108, contentHeight: 2978, viewportHeight: 870 }, false, 100);

    tracker.userScrollStart();
    assert.deepEqual(tracker.onScroll({ y: 2108, contentHeight: 3378, viewportHeight: 870 }, false, 150), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 2108,
    });
    tracker.userScrollEnd();
  });

  it("ignores non-finite or zero-viewport scroll samples", () => {
    const tracker = createMessageScrollTracker();
    assert.deepEqual(tracker.onScroll({ y: 0, contentHeight: 1000, viewportHeight: 0 }, false, 100), {
      kind: "ignore",
    });
    assert.deepEqual(tracker.onScroll({ y: Number.NaN, contentHeight: 1000, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
  });
});
