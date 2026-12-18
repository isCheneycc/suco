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

test("main lists stay in their native slots; misses replace the previous conversation", () => {
  let current: MainLists | undefined;
  const show = (id: string, epoch = 1, createdAt = 0, deleted?: string) => {
    current = mainLists(current, { id, createdAt }, epoch, (key) => key !== deleted);
    return current;
  };
  const first = show("a");
  const second = show("b");
  assert.equal(first.slots[0], second.slots[0]);
  assert.equal(show("a").active, 0);
  const third = show("c");
  assert.equal(third.slots[0], first.slots[0]);
  assert.equal(third.slots[1]?.id, "c");
  assert.equal(show("c", 1, 0, "a").slots[0], null);
  const replacement = show("c", 1, 99);
  assert.ok(!replacement.slots.includes(third.slots[1]));
  show("d");
  const reset = show("c", 2, 99);
  assert.equal(reset.slots.filter(Boolean).length, 1);
  assert.notEqual(reset.slots[reset.active], replacement.slots[replacement.active]);
});
