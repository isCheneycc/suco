import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLiveEntranceTracker, isPostReplayLiveEvent } from "./liveEntrance.ts";

describe("isPostReplayLiveEvent", () => {
  it("rejects replay events inclusive of head and mismatched sync generations", () => {
    assert.equal(isPostReplayLiveEvent(10, { head: 10, generation: 1 }, 1), false);
    assert.equal(isPostReplayLiveEvent(9, { head: 10, generation: 1 }, 1), false);
    assert.equal(isPostReplayLiveEvent(11, { head: 10, generation: 1 }, 1), true);
    assert.equal(isPostReplayLiveEvent(11, { head: null, generation: 1 }, 1), false);
    assert.equal(isPostReplayLiveEvent(11, { head: 10, generation: 2 }, 1), false);
  });
});

describe("createLiveEntranceTracker", () => {
  it("grants are consumed at most once and expire after TTL", () => {
    const tracker = createLiveEntranceTracker(2000);
    tracker.grantUser("u1", 1000);
    assert.equal(tracker.consumeUser("u1", 1500), true);
    assert.equal(tracker.consumeUser("u1", 1501), false);

    tracker.grantUser("u2", 1000);
    assert.equal(tracker.consumeUser("u2", 3001), false);
  });

  it("deduplicates assistant entrance grants per turnId so multiple commentary items do not re-bounce", () => {
    const tracker = createLiveEntranceTracker(2000);
    tracker.grantAssistant("a1", "turn-1", 1000);
    tracker.grantAssistant("a2", "turn-1", 1200);
    assert.equal(tracker.consumeAssistant("a1", 1300), true);
    assert.equal(tracker.consumeAssistant("a2", 1300), false);
  });

  it("M5 & S2: distinguishes fresh live-born owners and pre-seeded blocks from cold-mount / reconnect snapshots", () => {
    const tracker = createLiveEntranceTracker(2000);
    // Unseeded tracker rejects fresh claims (prevents replay before mount baseline exists).
    assert.equal(tracker.claimFreshLiveAssistant("a-existing", true), false);

    // Seed baseline on cold mount / tab switch with an already-streaming owner `a-existing`.
    tracker.seedKnownAssistants(["a-existing", "a-hist"]);
    assert.equal(tracker.claimFreshLiveAssistant("a-existing", true), false);
    assert.equal(tracker.claimFreshLiveAssistant("a-hist", false), false);

    // Pre-seed existing code blocks of `a-existing`: existing blocks never re-animate, only later blocks do.
    tracker.seedOwnerBlocks("a-existing", ["code:0", "code:1"]);
    assert.equal(tracker.consumeBlock("a-existing", "code:0", true), false);
    assert.equal(tracker.consumeBlock("a-existing", "code:1", true), false);
    assert.equal(tracker.consumeBlock("a-existing", "code:2", true), true);
    assert.equal(tracker.consumeBlock("a-existing", "code:2", true), false);

    // Brand-new streaming assistant owner claims fresh birth exactly once (safe across cell recycling).
    assert.equal(tracker.claimFreshLiveAssistant("a-brand-new", true), true);
    assert.equal(tracker.claimFreshLiveAssistant("a-brand-new", true), false);
    assert.equal(tracker.consumeBlock("a-brand-new", "code:0", true), true);
    assert.equal(tracker.consumeBlock("a-brand-new", "code:0", true), false);

    // Historical non-live owner never animates blocks.
    assert.equal(tracker.consumeBlock("a-hist", "code:0", false), false);
  });
});
