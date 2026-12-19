import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRetainedSlotHost } from "./retainedSlot.ts";

describe("createRetainedSlotHost", () => {
  it("stretches active slots and freezes inactive slots at the last laid-out container size", () => {
    const host = createRetainedSlotHost();
    const slot0 = host.slot();
    const slot1 = host.slot();

    // Before first layout, active stretches and never-active hidden slot falls back to full inset.
    assert.deepEqual(slot0.style(true), {
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      width: "auto",
      height: "auto",
      visibility: "visible",
      pointerEvents: "auto",
    });
    assert.deepEqual(slot1.style(false), {
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      width: "auto",
      height: "auto",
      visibility: "hidden",
      pointerEvents: "none",
    });

    host.recordSize({ width: 720, height: 840 });

    // Switch from slot0 to slot1: slot0 freezes at 720x840, slot1 stretches.
    assert.deepEqual(slot0.style(false), {
      left: 0,
      top: 0,
      right: "auto",
      bottom: "auto",
      width: 720,
      height: 840,
      visibility: "hidden",
      pointerEvents: "none",
    });
    assert.equal(slot1.style(true).right, 0);

    // Dragging the divider resizes the container; slot0 stays locked at 720x840 even if re-read.
    host.recordSize({ width: 580, height: 840 });
    host.recordSize({ width: 610, height: 840 });
    assert.deepEqual(slot0.style(false), {
      left: 0,
      top: 0,
      right: "auto",
      bottom: "auto",
      width: 720,
      height: 840,
      visibility: "hidden",
      pointerEvents: "none",
    });

    // Switching back to slot0 restores right:0/bottom:0 and clears frozen dimensions; slot1 freezes at 610x840.
    assert.deepEqual(slot0.style(true), {
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      width: "auto",
      height: "auto",
      visibility: "visible",
      pointerEvents: "auto",
    });
    assert.deepEqual(slot1.style(false), {
      left: 0,
      top: 0,
      right: "auto",
      bottom: "auto",
      width: 610,
      height: 840,
      visibility: "hidden",
      pointerEvents: "none",
    });
  });

  it("ignores zero, negative, and non-finite container measurements (e.g. display:none ancestors)", () => {
    const host = createRetainedSlotHost();
    const slot = host.slot();

    slot.style(true);
    host.recordSize({ width: 0, height: 0 });
    host.recordSize({ width: -10, height: 400 });
    host.recordSize({ width: Number.NaN, height: 400 });
    host.recordSize({ width: Number.POSITIVE_INFINITY, height: 400 });
    assert.equal(host.size(), null);

    // Hiding before any valid measurement falls back to inset rather than collapsing to 0x0.
    assert.equal(slot.style(false).width, "auto");
    assert.equal(slot.style(false).right, 0);

    slot.style(true);
    host.recordSize({ width: 480, height: 800 });
    // Maximizing workbench sets display:none on main panel, which reports 0x0; must retain 480x800.
    host.recordSize({ width: 0, height: 0 });
    assert.deepEqual(host.size(), { width: 480, height: 800 });
    assert.equal(slot.style(false).width, 480);
    assert.equal(slot.style(false).height, 800);
  });
});
