import assert from "node:assert/strict";
import { test } from "node:test";
import { deferredSwitch, mainLists, type MainLists } from "./threadSwitch.ts";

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

test("main lists stay in up to 3 native LRU slots; misses fill empty slots then evict LRU", () => {
  let current: MainLists | undefined;
  const show = (id: string, epoch = 1, createdAt = 0, deleted?: string) => {
    current = mainLists(current, { id, createdAt }, epoch, (key) => key !== deleted);
    return current;
  };
  const first = show("a");
  const second = show("b");
  const third = show("c");
  assert.equal(first.slots[0], second.slots[0]);
  assert.equal(third.slots[0]?.id, "a");
  assert.equal(third.slots[1]?.id, "b");
  assert.equal(third.slots[2]?.id, "c");
  // Touch "a" so "b" becomes least-recently-used.
  assert.equal(show("a").active, 0);
  // 4th thread evicts LRU ("b" in slot 1) while preserving "a" (slot 0) and "c" (slot 2).
  const fourth = show("d");
  assert.equal(fourth.active, 1);
  assert.equal(fourth.slots[0], first.slots[0]);
  assert.equal(fourth.slots[1]?.id, "d");
  assert.equal(fourth.slots[2], third.slots[2]);
  // Deleting "a" frees slot 0; next miss reuses the empty slot instead of evicting "c".
  assert.equal(show("d", 1, 0, "a").slots[0], null);
  const fifth = show("e");
  assert.equal(fifth.active, 0);
  assert.equal(fifth.slots[0]?.id, "e");
  assert.equal(fifth.slots[1]?.id, "d");
  assert.equal(fifth.slots[2]?.id, "c");
  // Recreated thread id with newer createdAt replaces its slot.
  const replacement = show("d", 1, 99);
  assert.ok(!replacement.slots.includes(fourth.slots[1]));
  // Epoch bump discards all previous slots.
  const reset = show("c", 2, 0);
  assert.equal(reset.slots.filter(Boolean).length, 1);
  assert.notEqual(reset.slots[reset.active], third.slots[2]);
});
