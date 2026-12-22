import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { nextSlotExpiryAt, updateSlotPool, type SlotPoolPolicy, type SlotPoolState } from "./slotPool.ts";

describe("slotPool", () => {
  test("maintains stable native slot indices, enforces capacity, and expires hidden slots after idleMs", () => {
    const policy: SlotPoolPolicy<string> = {
      capacity: 2,
      isResident: () => true,
      retention: () => ({ retain: true, idleMs: 60_000 }),
    };

    let state: SlotPoolState<string> | undefined;
    state = updateSlotPool(state, { key: "a", value: "A" }, 1, 1_000, policy);
    assert.equal(state.active, 0);
    assert.equal(state.slots[0]?.key, "a");
    assert.equal(state.slots[0]?.hiddenSince, null);
    assert.equal(nextSlotExpiryAt(state, policy), null);

    // Switch to "b": "a" stays hidden in slot 0 with hiddenSince = 2_000.
    state = updateSlotPool(state, { key: "b", value: "B" }, 1, 2_000, policy);
    assert.equal(state.active, 1);
    assert.equal(state.slots[0]?.key, "a");
    assert.equal(state.slots[0]?.hiddenSince, 2_000);
    assert.equal(state.slots[1]?.key, "b");
    assert.equal(state.slots[1]?.hiddenSince, null);
    assert.equal(nextSlotExpiryAt(state, policy), 62_000);

    // Before expiry: unchanged state returns exact same reference.
    const same = updateSlotPool(state, { key: "b", value: "B" }, 1, 50_000, policy);
    assert.equal(same, state);

    // At 62_000: hidden slot "a" expires and clears to null while "b" remains in slot 1.
    const expired = updateSlotPool(state, { key: "b", value: "B" }, 1, 62_000, policy);
    assert.equal(expired.active, 1);
    assert.equal(expired.slots[0], null);
    assert.equal(expired.slots[1]?.key, "b");
    assert.equal(nextSlotExpiryAt(expired, policy), null);
  });

  test("pins busy hidden slots past idleMs and evicts them once no longer busy", () => {
    const busy = new Set<string>(["a"]);
    const policy: SlotPoolPolicy<string> = {
      capacity: 2,
      isResident: () => true,
      retention: () => ({ retain: true, idleMs: 10_000 }),
      isBusy: (entry) => busy.has(entry.key),
    };

    let state = updateSlotPool(undefined, { key: "a", value: "A" }, 1, 1_000, policy);
    state = updateSlotPool(state, { key: "b", value: "B" }, 1, 2_000, policy);
    // Busy hidden slot is ignored by nextSlotExpiryAt and stays pinned past 12_000.
    assert.equal(nextSlotExpiryAt(state, policy), null);
    state = updateSlotPool(state, { key: "b", value: "B" }, 1, 50_000, policy);
    assert.equal(state.slots[0]?.key, "a");

    // Once busy clears, next update evicts it immediately because 50_000 - 2_000 >= 10_000.
    busy.delete("a");
    assert.equal(nextSlotExpiryAt(state, policy), 12_000);
    state = updateSlotPool(state, { key: "b", value: "B" }, 1, 50_001, policy);
    assert.equal(state.slots[0], null);
  });

  test("enforces immediate unmount (`retain: false`) and per-bucket hidden caps", () => {
    type Item = { kind: "pdf" | "conv" | "diff" };
    const policy: SlotPoolPolicy<Item> = {
      capacity: 3,
      isResident: () => true,
      retention: (entry) => {
        if (entry.value.kind === "pdf") return { retain: false };
        if (entry.value.kind === "conv") return { retain: true, idleMs: 60_000, bucket: "conv", bucketMaxHidden: 1 };
        return { retain: true, idleMs: 8_000, bucket: "diff", bucketMaxHidden: 1 };
      },
    };

    let state = updateSlotPool(undefined, { key: "pdf-1", value: { kind: "pdf" } }, 1, 100, policy);
    // Switching away from pdf unmounts pdf-1 immediately.
    state = updateSlotPool(state, { key: "c-1", value: { kind: "conv" } }, 1, 200, policy);
    assert.equal(state.slots.filter(Boolean).length, 1);
    assert.equal(state.slots[state.active]?.key, "c-1");

    // Open c-2 (c-1 becomes hidden in conv bucket), then open d-1: only 1 hidden conv stays (c-2; c-1 evicted!).
    state = updateSlotPool(state, { key: "c-2", value: { kind: "conv" } }, 1, 300, policy);
    assert.equal(state.slots.filter(Boolean).length, 2);
    state = updateSlotPool(state, { key: "d-1", value: { kind: "diff" } }, 1, 400, policy);
    const keys = state.slots.filter((s): s is NonNullable<typeof s> => s !== null).map((s) => s.key);
    assert.deepEqual(keys.toSorted(), ["c-2", "d-1"]);
  });

  test("supports deactivating all slots (`active = null`) while preserving TTL countdown", () => {
    const policy: SlotPoolPolicy<string> = {
      capacity: 2,
      isResident: () => true,
      retention: () => ({ retain: true, idleMs: 60_000 }),
    };
    let state = updateSlotPool(undefined, { key: "a", value: "A" }, 1, 1_000, policy);
    state = updateSlotPool(state, null, 1, 5_000, policy);
    assert.equal(state.active, -1);
    assert.equal(state.slots[0]?.hiddenSince, 5_000);
    assert.equal(nextSlotExpiryAt(state, policy), 65_000);
    state = updateSlotPool(state, null, 1, 65_000, policy);
    assert.equal(state.slots[0], null);
  });

  test("allowBusyOverflow preserves all busy slots beyond steady-state capacity and contracts once idle", () => {
    const busy = new Set(["a", "b"]);
    const policy: SlotPoolPolicy<string> = {
      capacity: 2,
      isResident: () => true,
      retention: () => ({ retain: true, idleMs: 60_000 }),
      isBusy: (e) => busy.has(e.key),
      allowBusyOverflow: true,
    };

    let state = updateSlotPool(undefined, { key: "a", value: "A" }, 1, 1_000, policy);
    state = updateSlotPool(state, { key: "b", value: "B" }, 1, 2_000, policy);
    // Both a and b are busy; opening c must append an overflow slot rather than evicting a.
    state = updateSlotPool(state, { key: "c", value: "C" }, 1, 3_000, policy);
    assert.equal(state.slots.length, 3);
    assert.equal(state.slots[0]?.key, "a");
    assert.equal(state.slots[1]?.key, "b");
    assert.equal(state.slots[2]?.key, "c");
    assert.equal(state.active, 2);

    // Once a finishes being busy, total occupied drops back to steady-state capacity 2 (a evicted, b and c stay).
    busy.delete("a");
    state = updateSlotPool(state, { key: "c", value: "C" }, 1, 4_000, policy);
    assert.equal(state.slots[0], null);
    assert.equal(state.slots[1]?.key, "b");
    assert.equal(state.slots[2]?.key, "c");

    // Switching back to b and letting c expire shrinks trailing overflow slot back to length 2.
    busy.delete("b");
    state = updateSlotPool(state, { key: "b", value: "B" }, 1, 5_000, policy);
    state = updateSlotPool(state, { key: "b", value: "B" }, 1, 66_000, policy);
    assert.equal(state.slots.length, 2);
    assert.equal(state.slots[1]?.key, "b");
  });
});
