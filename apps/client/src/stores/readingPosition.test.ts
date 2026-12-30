import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ANCHOR_RECONCILE_TOLERANCE,
  createReadingPositionStore,
  decideDeferredReadingRestore,
  FOLLOW_END_POSITION,
  type ReadingPosition,
  readingPositionFromSaved,
  resolveInitialListScroll,
  shouldReconcileAnchor,
} from "./readingPosition.ts";

describe("readingPositionFromSaved", () => {
  it("returns followEnd when saved is missing or belongs to another thread", () => {
    assert.deepEqual(readingPositionFromSaved(undefined, "t-1"), FOLLOW_END_POSITION);
    assert.deepEqual(
      readingPositionFromSaved({ targetThreadId: "t-2", y: 300, anchorKey: "item:1", anchorOffset: 10 }, "t-1"),
      FOLLOW_END_POSITION,
    );
  });

  it("converts matching SavedReadingPosition with anchor, memberKey, ordinal, offset, far, fresh, and endMark", () => {
    assert.deepEqual(
      readingPositionFromSaved({ targetThreadId: "t-1", y: 420, anchorKey: "item:m-5", anchorOffset: 18 }, "t-1"),
      {
        mode: "reading",
        anchor: { key: "item:m-5", offset: 18 },
        offsetY: 420,
        far: false,
        fresh: false,
      },
    );
    assert.deepEqual(
      readingPositionFromSaved(
        {
          targetThreadId: "t-1",
          y: null,
          anchorKey: "item:m-5",
          anchorOffset: 18,
          far: true,
          fresh: true,
          endMessage: "item:m-20",
          endRow: "item:m-21",
        },
        "t-1",
      ),
      {
        mode: "reading",
        anchor: { key: "item:m-5", offset: 18 },
        offsetY: null,
        far: true,
        fresh: true,
        endMark: { message: "item:m-20", row: "item:m-21" },
      },
    );
    assert.deepEqual(
      readingPositionFromSaved(
        {
          targetThreadId: "t-1",
          y: null,
          anchorKey: "ep:1",
          anchorOffset: 14,
          anchorMemberKey: "item:inner-1",
          anchorOrdinal: 42,
        },
        "t-1",
      ),
      {
        mode: "reading",
        anchor: { key: "ep:1", offset: 14, memberKey: "item:inner-1", ordinal: 42 },
        offsetY: null,
        far: false,
        fresh: false,
      },
    );
  });

  it("handles missing anchor, missing anchorOffset, zero offset, null y, and non-finite inputs", () => {
    assert.deepEqual(readingPositionFromSaved({ targetThreadId: "t-1", y: 0 }, "t-1"), {
      mode: "reading",
      anchor: null,
      offsetY: 0,
      far: false,
      fresh: false,
    });
    assert.deepEqual(readingPositionFromSaved({ targetThreadId: "t-1", y: 120, anchorKey: "item:k" }, "t-1"), {
      mode: "reading",
      anchor: { key: "item:k", offset: 0 },
      offsetY: 120,
      far: false,
      fresh: false,
    });
    assert.deepEqual(
      readingPositionFromSaved(
        { targetThreadId: "t-1", y: Number.NaN, anchorKey: "item:k", anchorOffset: Number.POSITIVE_INFINITY },
        "t-1",
      ),
      {
        mode: "reading",
        anchor: { key: "item:k", offset: 0 },
        offsetY: null,
        far: false,
        fresh: false,
      },
    );
    assert.deepEqual(readingPositionFromSaved({ targetThreadId: "t-1", y: Number.NaN }, "t-1"), FOLLOW_END_POSITION);
    assert.deepEqual(readingPositionFromSaved({ targetThreadId: "t-1", y: null }, "t-1"), FOLLOW_END_POSITION);
  });
});

describe("createReadingPositionStore", () => {
  it("keeps only surviving stable anchors on reconnect and none on device clear", () => {
    const positions = createReadingPositionStore();
    const anchor = { key: "line", ordinal: 710, offset: 13 };
    for (const id of ["here", "deleted"]) {
      positions.set(id, { mode: "reading", offsetY: 18200, anchor, far: true });
    }
    positions.requestFollowEnd("sent");
    positions.reset(new Set(["here", "sent"]));
    assert.deepEqual(positions.get("here"), { mode: "reading", offsetY: null, anchor, far: true });
    assert.equal(positions.get("deleted").mode, "followEnd");
    assert.equal(positions.followEndSeq("sent"), 1);
    positions.reset();
    assert.equal(positions.size(), 0);
    assert.equal(positions.followEndSeq("sent"), 0);
  });

  it("returns followEnd for unknown threads and deletes entries when set back to followEnd", () => {
    const store = createReadingPositionStore(4);
    assert.deepEqual(store.get("t-1"), FOLLOW_END_POSITION);
    assert.equal(store.size(), 0);

    store.set("t-1", { mode: "reading", anchor: { key: "item:3", offset: 12 }, offsetY: 900, far: true });
    assert.equal(store.size(), 1);
    assert.deepEqual(store.get("t-1"), {
      mode: "reading",
      anchor: { key: "item:3", offset: 12 },
      offsetY: 900,
      far: true,
    });

    store.set("t-1", FOLLOW_END_POSITION);
    assert.equal(store.size(), 0);
    assert.deepEqual(store.get("t-1"), FOLLOW_END_POSITION);

    // Degenerate reading position with neither anchor nor offsetY is not stored.
    store.set("t-2", { mode: "reading", anchor: null, offsetY: null, far: true });
    assert.equal(store.size(), 0);
  });

  it("enforces LRU eviction and refreshes recency on set and get", () => {
    const store = createReadingPositionStore(2);
    store.set("a", { mode: "reading", anchor: { key: "row:a", offset: 0 }, offsetY: 100, far: false });
    store.set("b", { mode: "reading", anchor: { key: "row:b", offset: 0 }, offsetY: 200, far: true });
    // Access "a" so "b" becomes least recently used.
    assert.equal(store.get("a").mode, "reading");

    store.set("c", { mode: "reading", anchor: { key: "row:c", offset: 0 }, offsetY: 300, far: false });
    assert.equal(store.size(), 2);
    assert.deepEqual(store.get("b"), FOLLOW_END_POSITION);
    assert.equal(store.get("a").mode, "reading");
    assert.equal(store.get("c").mode, "reading");

    // Re-setting "a" refreshes it above "c".
    store.set("a", { mode: "reading", anchor: { key: "row:a2", offset: 4 }, offsetY: 150, far: true });
    store.set("d", { mode: "reading", anchor: { key: "row:d", offset: 0 }, offsetY: 400, far: false });
    assert.deepEqual(store.get("c"), FOLLOW_END_POSITION);
    assert.equal(store.get("a").mode, "reading");
    assert.equal(store.get("d").mode, "reading");
  });

  it("invalidates offsetY on eviction/trim while preserving anchors (including memberKey/ordinal) and degrading offset-only entries", () => {
    const store = createReadingPositionStore(8);
    store.set("anchored", {
      mode: "reading",
      anchor: { key: "item:42", offset: 14, memberKey: "m:42", ordinal: 42 },
      offsetY: 5000,
      far: true,
    });
    store.set("offset-only", { mode: "reading", anchor: null, offsetY: 3000, far: false });
    store.set("untouched", { mode: "reading", anchor: { key: "item:9", offset: 0 }, offsetY: 800, far: false });

    store.invalidateOffsets(["anchored", "offset-only", "missing"]);

    assert.deepEqual(store.get("anchored"), {
      mode: "reading",
      anchor: { key: "item:42", offset: 14, memberKey: "m:42", ordinal: 42 },
      offsetY: null,
      far: true,
    });
    assert.deepEqual(store.get("offset-only"), FOLLOW_END_POSITION);
    assert.deepEqual(store.get("untouched"), {
      mode: "reading",
      anchor: { key: "item:9", offset: 0 },
      offsetY: 800,
      far: false,
    });
    assert.equal(store.size(), 2);
  });

  it("supports delete, clear, fresh/endMark persistence, and requestFollowEnd generation tracking", () => {
    const store = createReadingPositionStore(4);
    store.set("a", {
      mode: "reading",
      anchor: { key: "r1", offset: 4 },
      offsetY: 100,
      far: true,
      fresh: true,
      endMark: { message: "m-10", row: "r-11" },
    });
    assert.deepEqual(store.get("a"), {
      mode: "reading",
      anchor: { key: "r1", offset: 4 },
      offsetY: 100,
      far: true,
      fresh: true,
      endMark: { message: "m-10", row: "r-11" },
    });

    // requestFollowEnd drops the stored reading position and bumps followEndSeq monotonically.
    assert.equal(store.followEndSeq("a"), 0);
    assert.equal(store.requestFollowEnd("a"), 1);
    assert.equal(store.followEndSeq("a"), 1);
    assert.deepEqual(store.get("a"), FOLLOW_END_POSITION);
    assert.equal(store.requestFollowEnd("a"), 2);
    assert.equal(store.followEndSeq("a"), 2);

    store.set("b", { mode: "reading", anchor: { key: "r2", offset: 0 }, offsetY: 200, far: true });
    assert.equal(store.requestFollowEnd("b"), 1);
    store.delete("a");
    assert.equal(store.followEndSeq("a"), 0);
    assert.equal(store.followEndSeq("b"), 1);
    store.clear();
    assert.equal(store.size(), 0);
    assert.equal(store.followEndSeq("b"), 0);
    assert.deepEqual(store.get("b"), FOLLOW_END_POSITION);
  });
});

describe("resolveInitialListScroll", () => {
  const rows = ["item:1", "item:2", "item:3", "item:4"];

  it("opens followEnd at the end with no restore required", () => {
    assert.deepEqual(resolveInitialListScroll(FOLLOW_END_POSITION, rows, true), {
      initialScrollAtEnd: true,
      initialScrollIndex: undefined,
      needsRestore: false,
      initialAway: false,
      initialFar: false,
    });
  });

  it("mounts directly at anchorIndex when anchor exists in ready rows (avoids bottom flash)", () => {
    assert.deepEqual(
      resolveInitialListScroll(
        { mode: "reading", anchor: { key: "item:3", offset: 24 }, offsetY: 1400, far: true },
        rows,
        true,
      ),
      {
        initialScrollAtEnd: false,
        initialScrollIndex: 2,
        needsRestore: true,
        initialAway: true,
        initialFar: true,
      },
    );
    // Also accepts row objects directly without allocating an intermediate string[] key array.
    assert.deepEqual(
      resolveInitialListScroll(
        { mode: "reading", anchor: { key: "item:3", offset: 24 }, offsetY: 1400, far: true },
        rows.map((key) => ({ key })),
        true,
      ),
      {
        initialScrollAtEnd: false,
        initialScrollIndex: 2,
        needsRestore: true,
        initialAway: true,
        initialFar: true,
      },
    );
  });

  it("falls back to offsetY restore when anchor is absent but offsetY is still valid", () => {
    assert.deepEqual(
      resolveInitialListScroll(
        { mode: "reading", anchor: { key: "item:removed", offset: 10 }, offsetY: 950, far: false },
        rows,
        true,
      ),
      {
        initialScrollAtEnd: false,
        initialScrollIndex: undefined,
        needsRestore: true,
        initialAway: true,
        initialFar: false,
      },
    );
  });

  it("gracefully degrades to followEnd when anchor is outside trimmed page and offsetY was invalidated", () => {
    assert.deepEqual(
      resolveInitialListScroll(
        { mode: "reading", anchor: { key: "item:trimmed", offset: 10 }, offsetY: null, far: true },
        rows,
        true,
      ),
      {
        initialScrollAtEnd: true,
        initialScrollIndex: undefined,
        needsRestore: false,
        initialAway: false,
        initialFar: false,
      },
    );
  });

  it("holds initialScrollAtEnd false when anchor needs direct seek, and supports custom memberKey resolver", () => {
    assert.deepEqual(
      resolveInitialListScroll(
        {
          mode: "reading",
          anchor: { key: "ep:old", offset: 10, memberKey: "item:inner-5", ordinal: 50 },
          offsetY: null,
          far: true,
        },
        rows,
        true,
        {
          findIndex: () => -1,
          needsSeek: (a) => a.ordinal === 50,
        },
      ),
      {
        initialScrollAtEnd: false,
        initialScrollIndex: undefined,
        needsRestore: true,
        initialAway: true,
        initialFar: true,
      },
    );
    assert.deepEqual(
      resolveInitialListScroll(
        {
          mode: "reading",
          anchor: { key: "ep:old", offset: 10, memberKey: "item:3", ordinal: 50 },
          offsetY: null,
          far: true,
        },
        rows,
        true,
        {
          findIndex: (a) => (a.memberKey === "item:3" ? 2 : -1),
        },
      ),
      {
        initialScrollAtEnd: false,
        initialScrollIndex: 2,
        needsRestore: true,
        initialAway: true,
        initialFar: true,
      },
    );
  });

  it("waits for restore when rows are not ready yet", () => {
    assert.deepEqual(
      resolveInitialListScroll(
        { mode: "reading", anchor: { key: "item:3", offset: 12 }, offsetY: null, far: true },
        [],
        false,
      ),
      {
        initialScrollAtEnd: false,
        initialScrollIndex: undefined,
        needsRestore: true,
        initialAway: true,
        initialFar: true,
      },
    );
    assert.deepEqual(
      resolveInitialListScroll(
        { mode: "reading", anchor: { key: "item:3", offset: 12 }, offsetY: 500, far: false },
        rows,
        false,
      ),
      {
        initialScrollAtEnd: false,
        initialScrollIndex: undefined,
        needsRestore: true,
        initialAway: true,
        initialFar: false,
      },
    );
  });
});

describe("shouldReconcileAnchor", () => {
  it("skips reconciliation when measured index matches and offset drift is within tolerance", () => {
    assert.equal(shouldReconcileAnchor({ index: 5, offset: 20 }, 5, 20), false);
    assert.equal(shouldReconcileAnchor({ index: 5, offset: 20 + ANCHOR_RECONCILE_TOLERANCE }, 5, 20), false);
    assert.equal(shouldReconcileAnchor({ index: 5, offset: 20 - ANCHOR_RECONCILE_TOLERANCE }, 5, 20), false);
  });

  it("requests reconciliation on null measurement, index mismatch, or drift exceeding tolerance", () => {
    assert.equal(shouldReconcileAnchor(null, 5, 20), true);
    assert.equal(shouldReconcileAnchor({ index: 4, offset: 20 }, 5, 20), true);
    assert.equal(shouldReconcileAnchor({ index: 5, offset: 20 + ANCHOR_RECONCILE_TOLERANCE + 0.1 }, 5, 20), true);
    assert.equal(shouldReconcileAnchor({ index: 5, offset: 20 - ANCHOR_RECONCILE_TOLERANCE - 0.1 }, 5, 20), true);
    assert.equal(shouldReconcileAnchor({ index: 5, offset: Number.NaN }, 5, 20), true);
    assert.equal(shouldReconcileAnchor({ index: 5, offset: 21 }, 5, 20, 0.5), true);
  });
});

describe("decideDeferredReadingRestore", () => {
  const savedA037: ReadingPosition = {
    mode: "reading",
    anchor: { key: "item:A037", offset: 14, memberKey: "item:A037", ordinal: 37 },
    offsetY: null,
    far: true,
    fresh: false,
  };

  it("resumes saved reading position when cold-mount explicit locate is dismissed in-flight or after failure", () => {
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: savedA037,
        reason: "dismiss",
        cancelledExplicitSeek: true,
        active: true,
        followEndRequested: false,
        forbidden: false,
      }),
      { kind: "resume", position: savedA037 },
    );

    // Rollback strictly above the saved anchor ordinal (e.g. fromOrdinal 500 > 37) leaves A037 valid.
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: savedA037,
        reason: "dismiss",
        cancelledExplicitSeek: true,
        active: true,
        followEndRequested: false,
        forbidden: false,
        rolledBackFromOrdinal: 500,
      }),
      { kind: "resume", position: savedA037 },
    );
  });

  it("keeps deferred reading position across explicit retry of the same cold-mount locate", () => {
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: savedA037,
        reason: "retry",
        cancelledExplicitSeek: true,
        active: true,
        followEndRequested: false,
        forbidden: false,
      }),
      { kind: "keep" },
    );
  });

  it("never overrides scroll, find, jump-to-end, send, superseding locate, success, hidden, forbidden, rollback, or ordinary non-seek cancel", () => {
    for (const reason of ["scroll", "find", "end", "send", "superseded", "succeeded", "hidden"] as const) {
      assert.deepEqual(
        decideDeferredReadingRestore({
          deferredPosition: savedA037,
          reason,
          cancelledExplicitSeek: true,
          active: true,
          followEndRequested: false,
          forbidden: false,
        }),
        { kind: "clear" },
        `expected clear for reason=${reason}`,
      );
    }

    // No explicit seek was cancelled (e.g. locate already landed or non-seek dismiss).
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: savedA037,
        reason: "dismiss",
        cancelledExplicitSeek: false,
        active: true,
        followEndRequested: false,
        forbidden: false,
      }),
      { kind: "clear" },
    );

    // Inactive / hidden view.
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: savedA037,
        reason: "dismiss",
        cancelledExplicitSeek: true,
        active: false,
        followEndRequested: false,
        forbidden: false,
      }),
      { kind: "clear" },
    );

    // Follow-end requested (send / jump-to-end).
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: savedA037,
        reason: "dismiss",
        cancelledExplicitSeek: true,
        active: true,
        followEndRequested: true,
        forbidden: false,
      }),
      { kind: "clear" },
    );

    // Permission lost (`forbidden`).
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: savedA037,
        reason: "dismiss",
        cancelledExplicitSeek: true,
        active: true,
        followEndRequested: false,
        forbidden: true,
      }),
      { kind: "clear" },
    );

    // Rollback invalidated A037 (`fromOrdinal <= 37`), or invalidated an offset-only / ordinal-less position.
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: savedA037,
        reason: "dismiss",
        cancelledExplicitSeek: true,
        active: true,
        followEndRequested: false,
        forbidden: false,
        rolledBackFromOrdinal: 37,
      }),
      { kind: "clear" },
    );
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: { mode: "reading", anchor: null, offsetY: 800, far: true },
        reason: "dismiss",
        cancelledExplicitSeek: true,
        active: true,
        followEndRequested: false,
        forbidden: false,
        rolledBackFromOrdinal: 500,
      }),
      { kind: "clear" },
    );

    // Null or followEnd deferred position.
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: null,
        reason: "dismiss",
        cancelledExplicitSeek: true,
        active: true,
        followEndRequested: false,
        forbidden: false,
      }),
      { kind: "clear" },
    );
    assert.deepEqual(
      decideDeferredReadingRestore({
        deferredPosition: FOLLOW_END_POSITION,
        reason: "dismiss",
        cancelledExplicitSeek: true,
        active: true,
        followEndRequested: false,
        forbidden: false,
      }),
      { kind: "clear" },
    );
  });
});
