import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLOSED_POPUP,
  closePopup,
  measuredPopup,
  MODEL_PICKER_PREFERRED_HEIGHT,
  openPopup,
  popupExited,
  popupRoom,
  positionPopup,
  scrollWholePicker,
  type PopupPosition,
} from "./popupLayout.ts";

function position(placement: PopupPosition["placement"], y: number, height: number, available: number): PopupPosition {
  return { placement, bounds: { origin: { y }, size: { height } }, available: { height: available } };
}

function side(preferred: "top" | "bottom", top: number, bottom: number, height = MODEL_PICKER_PREFERRED_HEIGHT) {
  const start = openPopup(CLOSED_POPUP, preferred, true);
  assert.equal(start.phase, "measuring");
  const next = measuredPopup(start, start.epoch, preferred, height, { top, bottom });
  assert.equal(next.phase, "open");
  assert.equal(next.originSide, next.lockedPlacement);
  return next.lockedPlacement;
}

describe("pre-open measurement", () => {
  it("uses page coordinates, both safe insets, the popup offset and the window margin", () => {
    assert.deepEqual(
      popupRoom({ pagePosition: { y: 412 }, bounds: { size: { height: 32 } } }, 800, { top: 14, bottom: 8 }),
      { top: 384, bottom: 334 },
    );
  });

  it("opens above an expanded composer even if neither side fits, and below a high trigger", () => {
    assert.equal(side("bottom", 520, 230), "top");
    assert.equal(side("bottom", 350, 230), "top");
    assert.equal(side("top", 160, 360), "bottom");
  });

  it("respects the preferred side at its threshold and when the other side is no better", () => {
    assert.equal(side("bottom", 650, 490), "bottom");
    assert.equal(side("top", 490, 650), "top");
    assert.equal(side("top", 350, 38), "top");
    assert.equal(side("bottom", 194, 194), "bottom");
    assert.equal(side("top", 194, 194), "top");
    assert.equal(side("bottom", 520, 448), "bottom");
    assert.equal(side("bottom", 520, 447), "top");
    assert.equal(side("bottom", 520, 300, 300), "bottom");
    assert.equal(side("bottom", 520, 300, 360), "top");
  });

  it("opens directly without a measurable ref or for lateral menus and falls back on missing geometry", () => {
    assert.equal(openPopup(CLOSED_POPUP, "top", false).phase, "open");
    assert.equal(openPopup(CLOSED_POPUP, "right", true).originSide, "right");
    const start = openPopup(CLOSED_POPUP, "bottom", true);
    assert.deepEqual(measuredPopup(start, start.epoch, "bottom", 300, null), openPopup(CLOSED_POPUP, "bottom", false));
  });
});

describe("popup lifecycle", () => {
  const start = openPopup(CLOSED_POPUP, "bottom", true);
  const open = measuredPopup(start, start.epoch, "bottom", 448, { top: 350, bottom: 230 });
  const capped = positionPopup(open, position("top", 8, 350, 350), 640);
  const closing = closePopup(capped);
  const late = position("bottom", 30, 640, 700);

  it("freezes placement, origin and height through exit, then resets exactly once", () => {
    assert.deepEqual(closing, {
      phase: "closing",
      exitingEpoch: 1,
      epoch: 1,
      lockedPlacement: "top",
      originSide: "top",
      maxHeight: 350,
    });
    assert.equal(closePopup(closing), closing);
    for (const state of [CLOSED_POPUP, start, closing]) assert.equal(positionPopup(state, late, 800), state);
    const closed = popupExited(closing, closing.epoch);
    assert.deepEqual(closed, { phase: "closed", epoch: 1 });
    assert.equal(popupExited(closed, closing.epoch), closed);
    assert.equal(openPopup(closed, "bottom", false).maxHeight, undefined);
  });

  it("tracks actual side and usable height on resize without changing requested placement", () => {
    const resized = positionPopup(capped, position("bottom", 101.5, 300, 650), 600);
    assert.equal(resized.originSide, "bottom");
    assert.equal(resized.lockedPlacement, "top");
    assert.equal(resized.maxHeight, 490);
    assert.equal(positionPopup(resized, position("bottom", 101.5, 300, 650), 600), resized);
    assert.equal(positionPopup(resized, position("top", 40, 100, 0), 600).maxHeight, 132);
    assert.equal(positionPopup(resized, position("left", 40, 100, 118.8), 600).maxHeight, 118);
    assert.equal(positionPopup(resized, position("right", 40, 100, 0), 600).maxHeight, 584);
    assert.equal(positionPopup(resized, position("bottom", 595, 100, 2), 600).maxHeight, 48);
  });

  it("does not accept position updates outside the open phase or reset an already open panel", () => {
    const measuring = openPopup(closing, "bottom", true);
    assert.equal(positionPopup(measuring, late, 800), measuring);
    assert.equal(openPopup(measuring, "top", true), measuring);
    assert.equal(openPopup(capped, "bottom", false), capped);
    assert.equal(closePopup(CLOSED_POPUP), CLOSED_POPUP);
    const flipped = positionPopup(capped, position("bottom", 100, 300, 350), 800);
    assert.equal(flipped.originSide, "bottom");
    assert.equal(flipped.lockedPlacement, "top");
    assert.equal(flipped.maxHeight, capped.maxHeight);
    const leaving = closePopup(flipped);
    assert.equal(positionPopup(leaving, position("top", 50, 200, 150), 300), leaving);
  });

  it("cancels before native open and rejects stale measurement success and failure", () => {
    const cancelled = closePopup(start);
    assert.equal(cancelled.phase, "closed");
    assert.ok(cancelled.epoch > start.epoch);
    const retry = openPopup(cancelled, "top", true);
    for (const state of [cancelled, retry, open]) {
      assert.equal(measuredPopup(state, start.epoch, "bottom", 448, null), state);
      assert.equal(measuredPopup(state, start.epoch, "bottom", 448, { top: 600, bottom: 150 }), state);
    }
  });

  it("keeps the native exit across repeated cancelled measurements until its one cleanup", () => {
    let state = closing;
    for (let i = 0; i < 2; i++) {
      const measuring = openPopup(state, "bottom", true);
      state = closePopup(measuring);
      assert.equal(state.phase, "closing");
      assert.equal(state.exitingEpoch, closing.epoch);
      assert.equal(state.lockedPlacement, "top");
      assert.equal(state.originSide, "top");
      assert.equal(state.maxHeight, 350);
      assert.equal(measuredPopup(state, measuring.epoch, "bottom", 100, null), state);
      assert.equal(popupExited(state, measuring.epoch), state);
    }
    const closed = popupExited(state, closing.epoch);
    assert.deepEqual(closed, { phase: "closed", epoch: state.epoch });
    assert.equal(popupExited(closed, closing.epoch), closed);
  });

  it("finishes the exit during remeasurement without losing the new request or requiring another exit", () => {
    const pending = openPopup(closing, "bottom", true);
    const measuredLater = popupExited(pending, closing.epoch);
    assert.deepEqual(measuredLater, { phase: "measuring", epoch: pending.epoch });
    assert.equal(popupExited(measuredLater, closing.epoch), measuredLater);
    assert.equal(closePopup(measuredLater).phase, "closed");
    assert.equal(measuredPopup(measuredLater, pending.epoch, "bottom", 100, null).phase, "open");
  });

  it("ignores a previous exit after reopening and during a later exit", () => {
    const measuring = openPopup(closing, "bottom", true);
    assert.equal(measuring.maxHeight, 350);
    assert.equal(measuring.lockedPlacement, "top");
    const reopened = measuredPopup(measuring, measuring.epoch, "bottom", 448, { top: 350, bottom: 560 });
    assert.equal(reopened.originSide, "bottom");
    assert.equal(reopened.maxHeight, undefined);
    for (const state of [reopened, closePopup(reopened), openPopup(closing, "top", false)]) {
      assert.equal(popupExited(state, closing.epoch), state);
    }
  });
});

it("keeps fixed controls only with a usable model viewport and resets on close", () => {
  for (const limit of [undefined, 520, 384]) assert.equal(scrollWholePicker(limit), false);
  for (const limit of [383, 230, 180]) assert.equal(scrollWholePicker(limit), true);
});
