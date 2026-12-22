import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deferredSwitch,
  MAIN_EDITOR_SLOTS,
  MAIN_LIST_SLOTS,
  MAIN_SLOT_IDLE_MS,
  mainLists,
  nextMainSlotExpiryAt,
  type MainLists,
} from "./threadSwitch.ts";

test("a dequeued frame cannot reopen an old target or clear a newer selection", () => {
  const frames: (() => void)[] = [];
  const opened: string[] = [];
  let selected: string | null = null;
  const pending = deferredSwitch(
    (run) => {
      frames.push(run);
      return () => {};
    },
    (id) => {
      selected = id;
    },
  );
  pending.defer("B", () => opened.push("B"));
  pending.defer("C", () => opened.push("C"));
  frames[0]!();
  assert.equal(selected, "C");
  frames[1]!();
  frames[1]!();
  assert.deepEqual(opened, ["C"]);
  assert.equal(selected, null);
  pending.defer("A", () => opened.push("A"));
  pending.cancel();
  frames[2]!();
  assert.deepEqual(opened, ["C"]);
  assert.equal(selected, null);
});

test("main lists stay in up to 2 native LRU slots by default; misses fill empty slots then evict LRU", () => {
  assert.equal(MAIN_LIST_SLOTS, 2);
  assert.equal(MAIN_EDITOR_SLOTS, 2);
  let current: MainLists | undefined;
  let now = 1_000;
  const show = (id: string, epoch = 1, createdAt = 0, deleted?: string) => {
    now += 100;
    current = mainLists(current, { id, createdAt }, epoch, (key) => key !== deleted, { now });
    return current;
  };
  const first = show("a");
  const second = show("b");
  assert.equal(first.slots.length, 2);
  assert.equal(second.slots[0]?.id, "a");
  assert.equal(second.slots[1]?.id, "b");
  // Touch "a" so "b" becomes least-recently-used.
  assert.equal(show("a").active, 0);
  // 3rd thread evicts LRU ("b" in slot 1) while preserving "a" (slot 0).
  const third = show("c");
  assert.equal(third.active, 1);
  assert.equal(third.slots[0]?.id, "a");
  assert.equal(third.slots[1]?.id, "c");
  // Deleting "a" frees slot 0; next miss reuses slot 0 instead of evicting "c".
  assert.equal(show("c", 1, 0, "a").slots[0], null);
  const fourth = show("d");
  assert.equal(fourth.active, 0);
  assert.equal(fourth.slots[0]?.id, "d");
  assert.equal(fourth.slots[1]?.id, "c");
  // Recreated thread id with newer createdAt replaces its slot.
  const replacement = show("c", 1, 99);
  assert.ok(!replacement.slots.includes(fourth.slots[1]));
  // Epoch bump discards all previous slots.
  const reset = show("d", 2, 0);
  assert.equal(reset.slots.filter(Boolean).length, 1);
  assert.notEqual(reset.slots[reset.active], fourth.slots[0]);
});

test("hidden main slot expires after MAIN_SLOT_IDLE_MS unless guarded by isBusy", () => {
  let busyId: string | null = "a";
  const isBusy = (id: string) => id === busyId;
  let state = mainLists(undefined, { id: "a", createdAt: 1 }, 1, () => true, { now: 1_000, isBusy });
  state = mainLists(state, { id: "b", createdAt: 1 }, 1, () => true, { now: 2_000, isBusy });
  // Busy slot "a" does not expire past 60s.
  assert.equal(nextMainSlotExpiryAt(state, { isBusy }), null);
  state = mainLists(state, { id: "b", createdAt: 1 }, 1, () => true, { now: 2_000 + MAIN_SLOT_IDLE_MS + 10, isBusy });
  assert.equal(state.slots[0]?.id, "a");

  // Once no longer busy, deadline is immediate and next pass evicts slot 0.
  busyId = null;
  assert.equal(nextMainSlotExpiryAt(state, { isBusy }), 2_000 + MAIN_SLOT_IDLE_MS);
  state = mainLists(state, { id: "b", createdAt: 1 }, 1, () => true, { now: 2_000 + MAIN_SLOT_IDLE_MS + 20, isBusy });
  assert.equal(state.slots[0], null);
  assert.equal(state.slots[1]?.id, "b");
});

test("R2-M1: busy overflow slot survives continuous preparation -> send handoff and contracts only once idle", () => {
  const preparing = new Set(["a"]);
  const sending = new Set(["b"]);
  const isBusy = (id: string) => preparing.has(id) || sending.has(id);

  let state = mainLists(undefined, { id: "a", createdAt: 1 }, 1, () => true, {
    now: 1_000,
    isBusy,
    allowBusyOverflow: true,
  });
  state = mainLists(state, { id: "b", createdAt: 1 }, 1, () => true, {
    now: 2_000,
    isBusy,
    allowBusyOverflow: true,
  });
  // Both a (preparing) and b (sending) are busy -> opening c appends overflow slot 2.
  state = mainLists(state, { id: "c", createdAt: 1 }, 1, () => true, {
    now: 3_000,
    isBusy,
    allowBusyOverflow: true,
  });
  assert.equal(state.slots.length, 3);
  assert.equal(state.slots[0]?.id, "a");

  // Continuous handoff: a registers in `sending` BEFORE leaving `preparing` -> slot 0 stays alive.
  sending.add("a");
  preparing.delete("a");
  state = mainLists(state, { id: "c", createdAt: 1 }, 1, () => true, {
    now: 3_100,
    isBusy,
    allowBusyOverflow: true,
  });
  assert.equal(state.slots[0]?.id, "a");

  // Once a finishes sending, overflow contracts slot 0 cleanly.
  sending.delete("a");
  state = mainLists(state, { id: "c", createdAt: 1 }, 1, () => true, {
    now: 3_200,
    isBusy,
    allowBusyOverflow: true,
  });
  assert.equal(state.slots[0], null);
  assert.equal(state.slots[1]?.id, "b");
  assert.equal(state.slots[2]?.id, "c");
});
