import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  anchorOwnsScroll,
  anchorSuppressesAway,
  applyFooterGeometry,
  completeAnchorHandoff,
  completeAnchorPositioning,
  createSendIntentTracker,
  detectAnchorExternalScrollUp,
  INITIAL_TURN_ANCHOR_STATE,
  onAnchoredTurnCompleted,
  releaseAnchorOnUserScroll,
  resolveSendFollowRequest,
  startTurnAnchor,
  tryClearOrphanFooter,
} from "./turnAnchor.ts";

describe("turnAnchor state machine & real-geometry rules", () => {
  it("does not activate on short history or reduceMotion, and clears stale footer", () => {
    const shortRes = startTurnAnchor(INITIAL_TURN_ANCHOR_STATE, {
      turnId: "t1",
      userMessageId: "u1",
      viewportHeight: 800,
      contentHeight: 200,
      reduceMotion: false,
    });
    assert.equal(shortRes.activated, false);
    assert.equal(shortRes.state.phase, "following");
    assert.equal(shortRes.state.footerHeight, 0);

    const reducedRes = startTurnAnchor(INITIAL_TURN_ANCHOR_STATE, {
      turnId: "t1",
      userMessageId: "u1",
      viewportHeight: 800,
      contentHeight: 1600,
      reduceMotion: true,
    });
    assert.equal(reducedRes.activated, false);
    assert.equal(reducedRes.state.footerHeight, 0);
  });

  it("activates on long conversation, absorbs late Composer send follow, and allows footer growth on Episode collapse", () => {
    const started = startTurnAnchor(INITIAL_TURN_ANCHOR_STATE, {
      turnId: "t2",
      userMessageId: "u2",
      viewportHeight: 800,
      contentHeight: 1600,
      reduceMotion: false,
    });
    assert.equal(started.activated, true);
    assert.equal(started.state.phase, "positioning");
    assert.equal(started.state.topOffset, 128);
    assert.equal(started.state.footerHeight, 648);
    assert.equal(anchorOwnsScroll(started.state), true);
    assert.equal(anchorSuppressesAway(started.state), true);

    // Late Composer RPC `scrollPaneToEnd` yields to active turn anchor.
    assert.equal(resolveSendFollowRequest(started.state, { messageId: "u2", steer: false }), "absorb_by_anchor");

    const anchored = completeAnchorPositioning(started.state, started.state.generation);
    assert.equal(anchored.phase, "anchored");

    // Episode + 3 preview rows sit at footerTop=420 inside viewportBottom=800 (bottomPadding=16) -> F=364.
    const step1 = applyFooterGeometry(anchored, {
      generation: anchored.generation,
      viewportBottom: 800,
      footerTop: 420,
      bottomPadding: 16,
      turnActive: true,
    });
    assert.equal(step1.kind, "update_footer");
    assert.equal(step1.state.footerHeight, 364);

    // Episode collapses (-70pt): footerTop moves UP to 350 -> footer EXPANDS back to 434pt so eye-line stays anchored.
    const step2 = applyFooterGeometry(step1.state, {
      generation: anchored.generation,
      viewportBottom: 800,
      footerTop: 350,
      bottomPadding: 16,
      turnActive: true,
    });
    assert.equal(step2.kind, "update_footer");
    assert.equal(step2.state.footerHeight, 434);
  });

  it("M3: fast turn.completed during positioning does NOT abort positioning and transitions via real geometry", () => {
    const started = startTurnAnchor(INITIAL_TURN_ANCHOR_STATE, {
      turnId: "t-fast",
      userMessageId: "u-fast",
      viewportHeight: 800,
      contentHeight: 1600,
      reduceMotion: false,
    });
    // Host completes turn BEFORE positioning rAF/340ms finishes.
    const completedEarly = onAnchoredTurnCompleted(started.state, "t-fast");
    assert.equal(completedEarly.phase, "positioning");
    assert.equal(completedEarly.turnCompleted, true);

    // Positioning settles cleanly into anchored, then geometry chooses holding (short) or handoff (long).
    const settled = completeAnchorPositioning(completedEarly, completedEarly.generation);
    assert.equal(settled.phase, "anchored");
    assert.equal(settled.turnCompleted, true);

    const shortHolding = applyFooterGeometry(settled, {
      generation: settled.generation,
      viewportBottom: 800,
      footerTop: 400,
      bottomPadding: 16,
      turnActive: false,
    });
    assert.equal(shortHolding.kind, "update_footer");
    assert.equal(shortHolding.state.phase, "holding");
    assert.equal(shortHolding.state.footerHeight, 384);
  });

  it("M3: post-complete catch-up, structured blocks, or failure card overflowing holding STILL triggers explicit handoff", () => {
    const started = startTurnAnchor(INITIAL_TURN_ANCHOR_STATE, {
      turnId: "t-overflow",
      userMessageId: "u-overflow",
      viewportHeight: 900,
      contentHeight: 1800,
      reduceMotion: false,
    });
    const anchored = completeAnchorPositioning(started.state, started.state.generation);
    const completed = onAnchoredTurnCompleted(anchored, "t-overflow");
    const holding = applyFooterGeometry(completed, {
      generation: completed.generation,
      viewportBottom: 900,
      footerTop: 780,
      bottomPadding: 16,
      turnActive: false,
    });
    assert.equal(holding.kind, "update_footer");
    assert.equal(holding.state.phase, "holding");

    // Final 160ms pacer catch-up / error card pushes footerTop past viewportBottom by 136pt.
    const overflow = applyFooterGeometry(holding.state, {
      generation: holding.state.generation,
      viewportBottom: 900,
      footerTop: 1020,
      bottomPadding: 16,
      turnActive: false,
    });
    assert.equal(overflow.kind, "handoff");
    if (overflow.kind === "handoff") {
      assert.equal(overflow.overshootPx, 136);
      assert.equal(overflow.state.phase, "handoff");
      assert.equal(overflow.state.footerHeight, 0);
      assert.equal(anchorOwnsScroll(overflow.state), false);
      assert.equal(anchorSuppressesAway(overflow.state), true);
      const done = completeAnchorHandoff(overflow.state, overflow.state.generation);
      assert.equal(done.phase, "following");
    }
  });

  it("triggers explicit handoff when a 3-line burst crosses the last 8pt of footer during active streaming", () => {
    const started = startTurnAnchor(INITIAL_TURN_ANCHOR_STATE, {
      turnId: "t3",
      userMessageId: "u3",
      viewportHeight: 800,
      contentHeight: 1600,
      reduceMotion: false,
    });
    const anchored = completeAnchorPositioning(started.state, started.state.generation);
    const almostFull = applyFooterGeometry(anchored, {
      generation: anchored.generation,
      viewportBottom: 800,
      footerTop: 776,
      bottomPadding: 16,
      turnActive: true,
    });
    assert.equal(almostFull.kind, "update_footer");
    assert.equal(almostFull.state.footerHeight, 8);

    const overflow = applyFooterGeometry(almostFull.state, {
      generation: anchored.generation,
      viewportBottom: 800,
      footerTop: 844,
      bottomPadding: 16,
      turnActive: true,
    });
    assert.equal(overflow.kind, "handoff");
    if (overflow.kind === "handoff") {
      assert.equal(overflow.overshootPx, 60);
      assert.equal(overflow.state.phase, "handoff");
      assert.equal(overflow.state.footerHeight, 0);
    }
  });

  it("rejects stale async measurement from previous turn generation", () => {
    const s1 = startTurnAnchor(INITIAL_TURN_ANCHOR_STATE, {
      turnId: "t1",
      userMessageId: "u1",
      viewportHeight: 800,
      contentHeight: 1600,
      reduceMotion: false,
    }).state;
    const s2 = completeAnchorPositioning(
      startTurnAnchor(s1, {
        turnId: "t2",
        userMessageId: "u2",
        viewportHeight: 800,
        contentHeight: 1800,
        reduceMotion: false,
      }).state,
      s1.generation + 1,
    );
    const stale = applyFooterGeometry(s2, {
      generation: s1.generation,
      viewportBottom: 800,
      footerTop: 900,
      bottomPadding: 16,
      turnActive: true,
    });
    assert.equal(stale.kind, "noop");
    assert.equal(stale.state, s2);
  });

  it("M4: protects reading takeover against late Composer RPC echoes and detects keyboard scroll-up without Episode clamp false positives", () => {
    const started = startTurnAnchor(INITIAL_TURN_ANCHOR_STATE, {
      turnId: "t4",
      userMessageId: "u4",
      viewportHeight: 800,
      contentHeight: 1600,
      reduceMotion: false,
    });
    const anchored = completeAnchorPositioning(started.state, started.state.generation);

    // Episode collapse native bottom clamp: scrollY moved up 70pt, but maxOffset - scrollY is 0 (clamped to new bottom).
    assert.equal(
      detectAnchorExternalScrollUp(anchored, {
        prevScrollY: 1400,
        scrollY: 1330,
        viewportHeight: 800,
        contentHeight: 2130,
        followWithin: 24,
      }),
      false,
    );

    // Keyboard Page Up / Arrow Up while anchored: scrollY drops well below maxOffset.
    assert.equal(
      detectAnchorExternalScrollUp(anchored, {
        prevScrollY: 1400,
        scrollY: 1100,
        viewportHeight: 800,
        contentHeight: 2200,
        followWithin: 24,
      }),
      true,
    );

    // User scrolls up before RPC reply arrives: release preserves `userMessageId` so late RPC echo is ignored.
    const reading = releaseAnchorOnUserScroll(anchored, {
      scrollTop: 1350,
      viewportHeight: 800,
      contentHeight: 2200,
    });
    assert.equal(reading.phase, "reading");
    assert.equal(reading.orphanFooterPendingClear, true);
    assert.equal(resolveSendFollowRequest(reading, { messageId: "u4", steer: false }), "ignore_stale_send");
    assert.equal(
      resolveSendFollowRequest(INITIAL_TURN_ANCHOR_STATE, { messageId: "u5", userCancelledSend: true }),
      "ignore_stale_send",
    );

    // Scrolling further up above naturalContentHeight safely reclaims orphan footer.
    const reclaimed = tryClearOrphanFooter(reading, {
      scrollTop: 700,
      viewportHeight: 800,
      contentHeight: 2200,
    });
    assert.equal(reclaimed.orphanFooterPendingClear, false);
    assert.equal(reclaimed.footerHeight, 0);
  });

  it("M1: SendIntentTracker retains intent across turn.requested so subsequent find/locate/switch still rejects late RPC follow", () => {
    const intents = createSendIntentTracker(10_000);

    // 1. Composer registers send intent before RPC resolves.
    intents.beginSend("thread-a", "msg-1", 1000);
    // 2. `turn.requested` arrives BEFORE RPC returns: matches intent WITHOUT deleting it.
    assert.equal(intents.markEventSeen("thread-a", "msg-1", 1050), true);
    // 3. Before RPC resolves, user opens ⌘F / locates / scrolls up (and even switches to thread-b).
    intents.cancelActiveSends("thread-a");
    // 4. Late RPC resolves on thread-a: MUST reject follow-end even if turnAnchor was reset or thread-a is inactive.
    assert.equal(intents.isRpcFollowAllowed("thread-a", "msg-1", 1200), false);
    // Subsequent auto-dequeue or duplicate event for a cancelled send is also rejected.
    assert.equal(intents.markEventSeen("thread-a", "msg-1", 1250), false);
    intents.finishSend("thread-a", "msg-1");

    // Uncancelled send succeeds cleanly and cleans up on finishSend.
    intents.beginSend("thread-a", "msg-2", 2000);
    assert.equal(intents.markEventSeen("thread-a", "msg-2", 2050), true);
    assert.equal(intents.isRpcFollowAllowed("thread-a", "msg-2", 2100), true);
    intents.finishSend("thread-a", "msg-2");

    // Auto-dequeued message that never had an active send intent returns false for markEventSeen.
    assert.equal(intents.markEventSeen("thread-a", "queued-old", 3000), false);
  });
});
