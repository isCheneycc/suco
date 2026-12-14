import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createModalDismissTracker } from "./modalDismiss.ts";

describe("createModalDismissTracker", () => {
  test("dismisses a main-window popup when a modal opens over it", () => {
    const tracker = createModalDismissTracker();
    assert.equal(tracker.sync(false, 0), false);
    assert.equal(tracker.sync(true, 0), false);
    assert.equal(tracker.sync(true, 0), false, "same epoch stays open");
    assert.equal(tracker.sync(true, 1), true, "newer modal dismisses popup opened at epoch 0");
    assert.equal(tracker.sync(false, 1), false, "closed state clears tracker");
  });

  test("keeps a popup opened inside an already-open modal alive until an even newer modal opens", () => {
    const tracker = createModalDismissTracker();
    // SettingsDialog already opened (seq = 1); Choice / ModelPicker inside Settings mounts closed, then opens at seq = 1.
    assert.equal(tracker.sync(false, 1), false);
    assert.equal(tracker.sync(true, 1), false, "opened inside Settings must not self-dismiss");
    assert.equal(tracker.sync(true, 1), false, "remains open while Settings stays at epoch 1");
    // CommandPalette opens over Settings (seq = 2).
    assert.equal(tracker.sync(true, 2), true, "newer modal over Settings dismisses the inner popup");
    assert.equal(tracker.sync(false, 2), false);
  });

  test("does not fire when a popup was manually closed before a modal opens", () => {
    const tracker = createModalDismissTracker();
    assert.equal(tracker.sync(true, 0), false);
    assert.equal(tracker.sync(false, 0), false);
    assert.equal(tracker.sync(false, 1), false, "already closed popup must not dismiss again");
  });

  test("handles repeated open/close cycles across incrementing modal epochs", () => {
    const tracker = createModalDismissTracker();
    // Cycle 1: open at epoch 0, dismissed at epoch 1
    assert.equal(tracker.sync(true, 0), false);
    assert.equal(tracker.sync(true, 1), true);
    assert.equal(tracker.sync(false, 1), false);

    // Cycle 2: reopened at epoch 1 (e.g. quota opened from CommandPalette after closing it — seq stays 1)
    assert.equal(tracker.sync(true, 1), false);
    assert.equal(tracker.sync(true, 1), false);
    // Dismissed when a new modal opens (seq = 2)
    assert.equal(tracker.sync(true, 2), true);
    assert.equal(tracker.sync(false, 2), false);

    // Cycle 3: opened already at epoch 3 (mounts open), stays open until epoch 4
    const mountedOpen = createModalDismissTracker();
    assert.equal(mountedOpen.sync(true, 3), false);
    assert.equal(mountedOpen.sync(true, 4), true);
  });
});
