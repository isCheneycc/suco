import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createMessageScrollTracker,
  END_SETTLE_CHECK_DELAY_MS,
  END_SETTLE_WINDOW_MS,
  FAR,
  FOLLOW_WITHIN,
  MAX_END_SETTLE_RETRIES,
} from "./messageScroll.ts";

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

  it("retries bounded times and marks endFailed when the settle window expires during intermediate scroll reports", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    // Continuous intermediate scroll reports advancing toward bottom (100pt short at 400ms):
    // must enter the shared bounded retry budget and surface endFailed=true instead of silently dropping followingEnd.
    assert.deepEqual(tracker.onScroll({ y: 700, contentHeight: 2000, viewportHeight: 800 }, false, 0), {
      kind: "ignore",
    });
    for (let t = 50; t <= 350; t += 50) {
      assert.deepEqual(tracker.onScroll({ y: 700 + t, contentHeight: 2000, viewportHeight: 800 }, false, t), {
        kind: "ignore",
      });
    }
    for (let attempt = 1; attempt <= MAX_END_SETTLE_RETRIES; attempt++) {
      assert.deepEqual(
        tracker.onScroll({ y: 1100, contentHeight: 2000, viewportHeight: 800 }, false, attempt * END_SETTLE_WINDOW_MS),
        { kind: "retry_end" },
      );
    }
    assert.deepEqual(
      tracker.onScroll(
        { y: 1100, contentHeight: 2000, viewportHeight: 800 },
        false,
        (MAX_END_SETTLE_RETRIES + 1) * END_SETTLE_WINDOW_MS,
      ),
      {
        kind: "apply",
        away: true,
        far: false,
        offsetY: 1100,
        endFailed: true,
      },
    );
    assert.equal(tracker.isSettling(), false);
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

  it("retries up to MAX_END_SETTLE_RETRIES via onSettleTimeout when expectEnd stops short with no further onScroll, then exposes real away/far", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();
    assert.equal(tracker.isSettling(), true);

    // Stuck at ~15% of a long conversation; first scroll report is ignored inside the 400ms settle window.
    assert.deepEqual(tracker.onScroll({ y: 1500, contentHeight: 10870, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });

    // No subsequent onScroll arrives: settle timeout fires bounded retries.
    for (let attempt = 1; attempt <= MAX_END_SETTLE_RETRIES; attempt++) {
      assert.deepEqual(tracker.onSettleTimeout(100 + attempt * END_SETTLE_CHECK_DELAY_MS), {
        kind: "retry_end",
      });
      assert.equal(tracker.isSettling(), true);
    }

    // After retries are exhausted, exposes the true away/far state with endFailed so `↓` is guaranteed to appear.
    assert.deepEqual(tracker.onSettleTimeout(100 + (MAX_END_SETTLE_RETRIES + 1) * END_SETTLE_CHECK_DELAY_MS), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 1500,
      endFailed: true,
    });
    assert.equal(tracker.isSettling(), false);
    assert.deepEqual(tracker.onSettleTimeout(2000), { kind: "noop" });
  });

  it("M1: enforces 24/25/200/201pt boundaries and marks endFailed=true when retries exhaust in the 25-200pt zone", () => {
    const boundary = createMessageScrollTracker();
    // viewportHeight=800, contentHeight=2000 -> rawMax=1200
    assert.deepEqual(
      boundary.onScroll({ y: 1200 - FOLLOW_WITHIN, contentHeight: 2000, viewportHeight: 800 }, false, 100),
      {
        kind: "apply",
        away: false,
        far: false,
        offsetY: 1176,
      },
    );
    assert.deepEqual(
      boundary.onScroll({ y: 1200 - (FOLLOW_WITHIN + 1), contentHeight: 2000, viewportHeight: 800 }, false, 150),
      {
        kind: "apply",
        away: true,
        far: false,
        offsetY: 1175,
      },
    );
    assert.deepEqual(boundary.onScroll({ y: 1200 - FAR, contentHeight: 2000, viewportHeight: 800 }, true, 200), {
      kind: "apply",
      away: true,
      far: false,
      offsetY: 1000,
    });
    assert.deepEqual(boundary.onScroll({ y: 1200 - (FAR + 1), contentHeight: 2000, viewportHeight: 800 }, true, 250), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 999,
    });

    // Idle session stuck 100pt above bottom: away=true, far=false, endFailed=true forces `↓` visible.
    const stuckMid = createMessageScrollTracker();
    stuckMid.expectEnd();
    assert.deepEqual(stuckMid.onScroll({ y: 1100, contentHeight: 2000, viewportHeight: 800 }, false, 100), {
      kind: "ignore",
    });
    for (let attempt = 1; attempt <= MAX_END_SETTLE_RETRIES; attempt++) {
      assert.deepEqual(stuckMid.onSettleTimeout(100 + attempt * END_SETTLE_CHECK_DELAY_MS), { kind: "retry_end" });
    }
    assert.deepEqual(stuckMid.onSettleTimeout(100 + (MAX_END_SETTLE_RETRIES + 1) * END_SETTLE_CHECK_DELAY_MS), {
      kind: "apply",
      away: true,
      far: false,
      offsetY: 1100,
      endFailed: true,
    });

    // When a retry actually reaches the bottom, endFailed is not set.
    const recovered = createMessageScrollTracker();
    recovered.expectEnd();
    recovered.onScroll({ y: 1100, contentHeight: 2000, viewportHeight: 800 }, false, 100);
    assert.deepEqual(recovered.onSettleTimeout(260), { kind: "retry_end" });
    assert.deepEqual(recovered.onScrollEnd(1200, 320), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 1200,
    });
  });

  it("recovers cleanly when a retry_end succeeds on a later onScroll or onScrollEnd", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    assert.deepEqual(tracker.onScroll({ y: 1500, contentHeight: 10870, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
    assert.deepEqual(tracker.onSettleTimeout(260), { kind: "retry_end" });
    // Retry triggers scrollToEnd which lands at the true bottom.
    assert.deepEqual(tracker.onScrollEnd(10000, 310), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 10000,
    });
    assert.equal(tracker.isSettling(), false);
  });

  it("handles onScrollEnd during settling: retries bounded times when stuck, then surfaces away/far", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();

    // No geometry yet -> noop.
    assert.deepEqual(tracker.onScrollEnd(1500, 100), { kind: "noop" });

    assert.deepEqual(tracker.onScroll({ y: 1500, contentHeight: 10870, viewportHeight: 870 }, false, 120), {
      kind: "ignore",
    });
    for (let attempt = 1; attempt <= MAX_END_SETTLE_RETRIES; attempt++) {
      assert.deepEqual(tracker.onScrollEnd(1500, 120 + attempt * 50), { kind: "retry_end" });
    }
    assert.deepEqual(tracker.onScrollEnd(1500, 500), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 1500,
      endFailed: true,
    });
    assert.equal(tracker.isSettling(), false);
  });

  it("exits settling with settled_unchanged when onSettleTimeout fires with no geometry yet", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();
    assert.deepEqual(tracker.onSettleTimeout(260), { kind: "settled_unchanged" });
    assert.equal(tracker.isSettling(), false);
  });

  it("uses onContentSizeChange to arm settle checks while followingEnd without corrupting steady-state growth deferral", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();
    // Before viewport height is known, content size alone cannot compute distance.
    assert.deepEqual(tracker.onContentSizeChange(3000), { shouldArmSettleCheck: false });

    assert.deepEqual(tracker.onScroll({ y: 2100, contentHeight: 3000, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
    // Content grows further while settling -> asks caller to arm settle check and updates known height.
    assert.deepEqual(tracker.onContentSizeChange(5000), { shouldArmSettleCheck: true });
    assert.deepEqual(tracker.onSettleTimeout(260), { kind: "retry_end" });

    // Reach bottom at new height -> exits settling but keeps followingEnd=true.
    assert.deepEqual(tracker.onScroll({ y: 4130, contentHeight: 5000, viewportHeight: 870 }, false, 300), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 4130,
    });
    assert.equal(tracker.isSettling(), false);

    // M2-A: post-atEnd content growth still arms a closed-loop settle check AND preserves steady-state ScrollBy deferral.
    assert.deepEqual(tracker.onContentSizeChange(5400), { shouldArmSettleCheck: true });
    assert.deepEqual(tracker.onScroll({ y: 4130, contentHeight: 5400, viewportHeight: 870 }, false, 350), {
      kind: "defer",
      away: true,
      far: true,
      offsetY: 4130,
    });

    // Once the user scrolls away, followingEnd ends so further content growth does not arm settle checks.
    assert.deepEqual(tracker.onScroll({ y: 3000, contentHeight: 5400, viewportHeight: 870 }, false, 380), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 3000,
    });
    assert.deepEqual(tracker.onContentSizeChange(6000), { shouldArmSettleCheck: false });
  });

  it("M2: closes the blind spot after early atEnd when content grows without onScroll, sharing the bounded retry budget", () => {
    const tracker = createMessageScrollTracker();
    tracker.expectEnd();
    assert.deepEqual(tracker.onScroll({ y: 2130, contentHeight: 3000, viewportHeight: 870 }, false, 100), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2130,
    });

    // Content grows with NO subsequent onScroll (native follow_pin missed).
    assert.deepEqual(tracker.onContentSizeChange(4200), { shouldArmSettleCheck: true });
    assert.deepEqual(tracker.onSettleTimeout(260), { kind: "retry_end" });

    // Continuous onContentSizeChange events must NOT reset settleRetries.
    assert.deepEqual(tracker.onContentSizeChange(4500), { shouldArmSettleCheck: true });
    assert.deepEqual(tracker.onSettleTimeout(420), { kind: "retry_end" });
    assert.deepEqual(tracker.onContentSizeChange(4800), { shouldArmSettleCheck: true });
    assert.deepEqual(tracker.onSettleTimeout(580), { kind: "retry_end" });
    assert.deepEqual(tracker.onContentSizeChange(5100), { shouldArmSettleCheck: true });
    assert.deepEqual(tracker.onSettleTimeout(740), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 2130,
      endFailed: true,
    });
    // Exhaustion exits followingEnd so further content growth stops retrying.
    assert.deepEqual(tracker.onContentSizeChange(5400), { shouldArmSettleCheck: false });
  });

  it("M2: distinguishes short fits lists from long stuck-at-top lists via setViewportHeight + onContentSizeChange without any onScroll", () => {
    // Short list: fits within viewport -> immediately resolves as at-end without retrying.
    const shortList = createMessageScrollTracker();
    shortList.expectEnd();
    shortList.setViewportHeight(870);
    assert.deepEqual(shortList.onContentSizeChange(285), { shouldArmSettleCheck: false });
    assert.deepEqual(shortList.onSettleTimeout(260), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 0,
    });

    // Long list stuck at y=0 with no onScroll -> retries up to MAX_END_SETTLE_RETRIES then surfaces endFailed=true.
    const longList = createMessageScrollTracker();
    longList.expectEnd();
    longList.setViewportHeight(870);
    assert.deepEqual(longList.onContentSizeChange(4000), { shouldArmSettleCheck: true });
    for (let attempt = 1; attempt <= MAX_END_SETTLE_RETRIES; attempt++) {
      assert.deepEqual(longList.onSettleTimeout(100 + attempt * END_SETTLE_CHECK_DELAY_MS), { kind: "retry_end" });
    }
    assert.deepEqual(longList.onSettleTimeout(100 + (MAX_END_SETTLE_RETRIES + 1) * END_SETTLE_CHECK_DELAY_MS), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 0,
      endFailed: true,
    });
  });

  it("M2: expectEnd preserves same-instance geometry and only resetGeometry clears it", () => {
    const tracker = createMessageScrollTracker();
    tracker.onScroll({ y: 500, contentHeight: 3000, viewportHeight: 870 }, true, 100);

    // Clicking ↓ calls expectEnd(); if scrollToEnd emits zero onScroll events, known geometry still detects being stuck at y=500.
    tracker.expectEnd();
    for (let attempt = 1; attempt <= MAX_END_SETTLE_RETRIES; attempt++) {
      assert.deepEqual(tracker.onSettleTimeout(200 + attempt * END_SETTLE_CHECK_DELAY_MS), { kind: "retry_end" });
    }
    assert.deepEqual(tracker.onSettleTimeout(200 + (MAX_END_SETTLE_RETRIES + 1) * END_SETTLE_CHECK_DELAY_MS), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 500,
      endFailed: true,
    });

    // Replacing/unmounting the List clears cached geometry via resetGeometry().
    tracker.resetGeometry();
    tracker.expectEnd();
    assert.deepEqual(tracker.onScrollEnd(500, 900), { kind: "noop" });
    assert.deepEqual(tracker.onSettleTimeout(1060), { kind: "settled_unchanged" });
  });

  it("N1: ignores overshot onScrollEnd during settling and preserves steady-state defer on same-offset onScrollEnd", () => {
    // Overshot negative distance on onScrollEnd during settling must NOT exit settling prematurely.
    const overshotTracker = createMessageScrollTracker();
    overshotTracker.expectEnd();
    assert.deepEqual(overshotTracker.onScroll({ y: 3578, contentHeight: 3954.5, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
    assert.deepEqual(overshotTracker.onScrollEnd(3578, 120), { kind: "noop" });
    assert.equal(overshotTracker.isSettling(), true);
    // Once real measured stop arrives at bottom, settles cleanly.
    assert.deepEqual(overshotTracker.onScrollEnd(3084.5, 180), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 3084.5,
    });
    assert.equal(overshotTracker.isSettling(), false);

    // Steady-state defer: same-offset onScrollEnd returns noop so the 80ms anti-flash timer stays in charge.
    const deferTracker = createMessageScrollTracker();
    deferTracker.onScroll({ y: 2130, contentHeight: 3000, viewportHeight: 870 }, false, 100);
    assert.equal(
      deferTracker.onScroll({ y: 2130, contentHeight: 3400, viewportHeight: 870 }, false, 150).kind,
      "defer",
    );
    assert.deepEqual(deferTracker.onScrollEnd(2130, 165), { kind: "noop" });
    // Once offset advances to the new bottom, onScrollEnd applies immediately.
    assert.deepEqual(deferTracker.onScrollEnd(2530, 190), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2530,
    });
  });

  it("M3: userWheelUp immediately aborts settling and followingEnd even without prior samples or during height growth", () => {
    // Without any prior onScroll sample: wheel up right after expectEnd prevents any retry_end.
    const coldWheel = createMessageScrollTracker();
    coldWheel.expectEnd();
    coldWheel.setViewportHeight(870);
    coldWheel.onContentSizeChange(5000);
    coldWheel.userWheelUp();
    assert.equal(coldWheel.isSettling(), false);
    assert.deepEqual(coldWheel.onContentSizeChange(5500), { shouldArmSettleCheck: false });
    assert.deepEqual(coldWheel.onSettleTimeout(260), { kind: "noop" });

    // Upward wheel paired with simultaneous content growth applies away immediately instead of ignoring or retrying.
    const growthWheel = createMessageScrollTracker();
    growthWheel.expectEnd();
    assert.deepEqual(growthWheel.onScroll({ y: 2130, contentHeight: 3000, viewportHeight: 870 }, false, 100), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2130,
    });
    growthWheel.userWheelUp();
    assert.deepEqual(growthWheel.onScroll({ y: 2000, contentHeight: 3600, viewportHeight: 870 }, false, 130), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 2000,
    });
    assert.deepEqual(growthWheel.onSettleTimeout(300), { kind: "noop" });
  });

  it("cancels settling retries immediately on user drag, upward wheel scroll, release, or deactivate", () => {
    // 1. Drag start cancels retries immediately and onScrollEnd clears dragging and applies final stop point.
    const dragTracker = createMessageScrollTracker();
    dragTracker.expectEnd();
    assert.deepEqual(dragTracker.onScroll({ y: 1500, contentHeight: 5000, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
    assert.deepEqual(dragTracker.onSettleTimeout(260), { kind: "retry_end" });
    dragTracker.userScrollStart();
    assert.equal(dragTracker.isSettling(), false);
    assert.deepEqual(dragTracker.onSettleTimeout(420), { kind: "noop" });
    assert.deepEqual(dragTracker.onScrollEnd(1200, 450), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 1200,
    });
    // Dragging was cleared by onScrollEnd, so steady-state growth deferral works again once back at end.
    assert.deepEqual(dragTracker.onScroll({ y: 4130, contentHeight: 5000, viewportHeight: 870 }, true, 500), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 4130,
    });
    assert.deepEqual(dragTracker.onScroll({ y: 4130, contentHeight: 5500, viewportHeight: 870 }, false, 550), {
      kind: "defer",
      away: true,
      far: true,
      offsetY: 4130,
    });

    // 2. Upward wheel scroll during settling cancels retries.
    const wheelTracker = createMessageScrollTracker();
    wheelTracker.expectEnd();
    assert.deepEqual(wheelTracker.onScroll({ y: 1500, contentHeight: 5000, viewportHeight: 870 }, false, 100), {
      kind: "ignore",
    });
    assert.deepEqual(wheelTracker.onSettleTimeout(260), { kind: "retry_end" });
    assert.deepEqual(wheelTracker.onScroll({ y: 1300, contentHeight: 5000, viewportHeight: 870 }, false, 290), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 1300,
    });
    assert.equal(wheelTracker.isSettling(), false);
    assert.deepEqual(wheelTracker.onSettleTimeout(450), { kind: "noop" });

    // 3. release() and deactivate() both abort settling cleanly.
    const releaseTracker = createMessageScrollTracker();
    releaseTracker.expectEnd();
    releaseTracker.onScroll({ y: 1500, contentHeight: 5000, viewportHeight: 870 }, false, 100);
    releaseTracker.release();
    assert.equal(releaseTracker.isSettling(), false);
    assert.deepEqual(releaseTracker.onSettleTimeout(260), { kind: "noop" });

    const deactivateTracker = createMessageScrollTracker();
    deactivateTracker.expectEnd();
    deactivateTracker.onScroll({ y: 1500, contentHeight: 5000, viewportHeight: 870 }, false, 100);
    deactivateTracker.deactivate();
    assert.equal(deactivateTracker.isSettling(), false);
    assert.deepEqual(deactivateTracker.onSettleTimeout(260), { kind: "noop" });
    assert.deepEqual(deactivateTracker.onContentSizeChange(5400), { shouldArmSettleCheck: false });
    // deactivate keeps same-instance geometry; resetGeometry clears it.
    deactivateTracker.resetGeometry();
    assert.deepEqual(deactivateTracker.onScrollEnd(1500, 300), { kind: "noop" });
  });

  it("reconciles steady-state inertial stop and post-growth settle via onScrollEnd", () => {
    const tracker = createMessageScrollTracker();
    tracker.onScroll({ y: 2130, contentHeight: 3000, viewportHeight: 870 }, false, 100);
    // Content grows; onScroll deferred, then onScrollEnd confirms it actually settled at the new bottom.
    assert.equal(tracker.onScroll({ y: 2130, contentHeight: 3400, viewportHeight: 870 }, false, 150).kind, "defer");
    assert.deepEqual(tracker.onScrollEnd(2530, 190), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 2530,
    });

    // User scrolls up with inertia and stops midway.
    tracker.onScroll({ y: 1800, contentHeight: 3400, viewportHeight: 870 }, false, 250);
    assert.deepEqual(tracker.onScrollEnd(1200, 340), {
      kind: "apply",
      away: true,
      far: true,
      offsetY: 1200,
    });
  });

  it("R2-M1/M2/S1: preserves endFailed across late same-offset onScrollEnd, handles post-growth onScrollEnd, and rearms when viewportHeight arrives after timeout", () => {
    // 1. M1: retries exhaust at 100pt short -> endFailed=true; late same-offset onScrollEnd returns away=true without resetting failure.
    const m1 = createMessageScrollTracker();
    m1.expectEnd();
    assert.deepEqual(m1.onScroll({ y: 1100, contentHeight: 2000, viewportHeight: 800 }, false, 0), { kind: "ignore" });
    for (let attempt = 1; attempt <= MAX_END_SETTLE_RETRIES; attempt++) {
      assert.deepEqual(m1.onSettleTimeout(attempt * 160), { kind: "retry_end" });
    }
    assert.deepEqual(m1.onSettleTimeout(640), {
      kind: "apply",
      away: true,
      far: false,
      offsetY: 1100,
      endFailed: true,
    });
    const lateEnd = m1.onScrollEnd(1100, 660);
    assert.deepEqual(lateEnd, { kind: "apply", away: true, far: false, offsetY: 1100 });
    assert.equal(lateEnd.kind === "apply" && lateEnd.away, true);

    // 2. M2-A: early atEnd -> content grows -> late old-offset onScrollEnd still enters bounded retry + endFailed.
    const m2a = createMessageScrollTracker();
    m2a.expectEnd();
    assert.deepEqual(m2a.onScroll({ y: 1100, contentHeight: 1900, viewportHeight: 800 }, false, 0), {
      kind: "apply",
      away: false,
      far: false,
      offsetY: 1100,
    });
    assert.deepEqual(m2a.onContentSizeChange(2000), { shouldArmSettleCheck: true });
    for (let attempt = 1; attempt <= MAX_END_SETTLE_RETRIES; attempt++) {
      assert.deepEqual(m2a.onScrollEnd(1100, attempt * 90), { kind: "retry_end" });
    }
    assert.deepEqual(m2a.onScrollEnd(1100, 400), {
      kind: "apply",
      away: true,
      far: false,
      offsetY: 1100,
      endFailed: true,
    });

    // 3. S1: content size arrives before viewport height, initial timeout fires first, then setViewportHeight arms check.
    const s1 = createMessageScrollTracker();
    s1.expectEnd();
    assert.deepEqual(s1.onContentSizeChange(4000), { shouldArmSettleCheck: false });
    assert.deepEqual(s1.onSettleTimeout(160), { kind: "settled_unchanged" });
    assert.deepEqual(s1.setViewportHeight(800), { shouldArmSettleCheck: true });
    assert.deepEqual(s1.onSettleTimeout(320), { kind: "retry_end" });
  });
});
