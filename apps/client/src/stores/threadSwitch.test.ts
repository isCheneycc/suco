import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryPressureLevel } from "./memoryGovernor.ts";
import {
  deferredSwitch,
  MAIN_LIST_SLOTS,
  mainListRetentionPolicy,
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

test("main lists stay in up to 6 native LRU slots by default; misses fill empty slots then evict LRU", () => {
  let current: MainLists | undefined;
  let now = 1_000;
  const show = (id: string, epoch = 1, createdAt = 0, deleted?: string) => {
    now += 100;
    current = mainLists(
      current,
      { id, createdAt },
      epoch,
      (key, slotCreatedAt) => key !== deleted && (key !== id || slotCreatedAt === createdAt),
      { now },
    );
    return current;
  };
  const ids = ["a", "b", "c", "d", "e", "f"];
  for (const id of ids) show(id);
  assert.equal(current!.slots.length, 6);
  assert.deepEqual(
    current!.slots.map((s) => s?.id),
    ids,
  );
  // Touch "a" so "b" becomes least-recently-used.
  assert.equal(show("a").active, 0);
  // 7th thread evicts LRU ("b" in slot 1) while preserving every other native slot index.
  const seventh = show("g");
  assert.equal(seventh.active, 1);
  assert.deepEqual(
    seventh.slots.map((s) => s?.id),
    ["a", "g", "c", "d", "e", "f"],
  );
  // Deleting "a" frees slot 0; next miss reuses slot 0 instead of evicting "c".
  assert.equal(show("g", 1, 0, "a").slots[0], null);
  const eighth = show("h");
  assert.equal(eighth.active, 0);
  assert.deepEqual(
    eighth.slots.map((s) => s?.id),
    ["h", "g", "c", "d", "e", "f"],
  );
  // Recreated thread id with newer createdAt replaces its slot.
  const prevG = eighth.slots[1] ?? null;
  const replacement = show("g", 1, 99);
  assert.ok(prevG !== null && !replacement.slots.includes(prevG));
  // Epoch bump discards all previous slots.
  const reset = show("h", 2, 0);
  assert.equal(reset.slots.filter(Boolean).length, 1);
  assert.notEqual(reset.slots[reset.active], eighth.slots[0]);
});

test("mainListRetentionPolicy contracts 6 -> 4 -> 2 without busy slots, keeps critical A/B warm until 30s TTL, and regrows cleanly on normal", () => {
  let current: MainLists | undefined;
  let now = 10_000;
  const step = (id: string, pressure: MemoryPressureLevel, advanceMs = 100) => {
    now += advanceMs;
    const policy = mainListRetentionPolicy(pressure);
    current = mainLists(current, { id, createdAt: 0 }, 1, () => true, {
      capacity: MAIN_LIST_SLOTS,
      idleMs: policy.idleMs,
      maxHidden: policy.maxHidden,
      now,
    });
    return current;
  };

  for (const id of ["a", "b", "c", "d", "e", "f"]) step(id, "normal");
  const full = current!;
  assert.equal(full.capacity, MAIN_LIST_SLOTS);
  assert.deepEqual(
    full.slots.map((s) => s?.id),
    ["a", "b", "c", "d", "e", "f"],
  );

  // normal -> high: evict oldest 2 hidden slots ("a", "b"), keeping 4 survivors at exact native indices.
  const high = step("f", "high");
  assert.equal(high.capacity, MAIN_LIST_SLOTS);
  assert.deepEqual(
    high.slots.map((s) => s?.id ?? null),
    [null, null, "c", "d", "e", "f"],
  );
  assert.equal(high.slots[2], full.slots[2]);
  assert.equal(high.slots[3], full.slots[3]);
  assert.equal(high.slots[4], full.slots[4]);
  assert.equal(high.slots[5], full.slots[5]);

  // high -> critical: keep most-recent non-busy hidden slot ("e") + active ("f") = 2 slots at exact indices.
  const critical = step("f", "critical");
  assert.equal(critical.capacity, MAIN_LIST_SLOTS);
  assert.deepEqual(
    critical.slots.map((s) => s?.id ?? null),
    [null, null, null, null, "e", "f"],
  );
  assert.equal(critical.slots[4], full.slots[4]);
  assert.equal(critical.slots[5], full.slots[5]);

  // Immediate A/B switch between "e" and "f" under critical (including 0ms elapsed) stays warm without clearing.
  const switchedToE = step("e", "critical", 0);
  assert.equal(switchedToE.active, 4);
  assert.equal(switchedToE.slots[4]?.id, "e");
  assert.equal(switchedToE.slots[5]?.id, "f");
  const backToF = step("f", "critical", 100);
  assert.equal(backToF.active, 5);
  assert.equal(backToF.slots[4]?.id, "e");
  assert.equal(backToF.slots[5]?.id, "f");

  // Staying on "f" under critical past the 30s TTL expires hidden "e".
  const critPolicy = mainListRetentionPolicy("critical");
  const expiryAt = nextMainSlotExpiryAt(backToF, { idleMs: critPolicy.idleMs });
  assert.equal(expiryAt, now + 30_000);
  const expired = step("f", "critical", 30_000);
  assert.equal(expired.active, 5);
  assert.deepEqual(
    expired.slots.map((s) => s?.id ?? null),
    [null, null, null, null, null, "f"],
  );
  assert.equal(expired.slots[5], backToF.slots[5]);

  // Recovering to normal allows growing back to 6 slots without remounting surviving "f" at index 5.
  for (const id of ["g", "h", "i", "j", "k"]) step(id, "normal");
  assert.equal(current!.slots.filter(Boolean).length, 6);
  assert.equal(current!.slots[5]?.id, "f");
  assert.equal(current!.slots[5]?.epoch, expired.slots[5]?.epoch);
  assert.equal(current!.slots[5]?.createdAt, expired.slots[5]?.createdAt);
});

test("mainListRetentionPolicy protects busy hidden slots across contraction and converges once idle", () => {
  const busy = new Set<string>(["b"]);
  let current: MainLists | undefined;
  let now = 20_000;
  const step = (id: string, pressure: MemoryPressureLevel, advanceMs = 100) => {
    now += advanceMs;
    const policy = mainListRetentionPolicy(pressure);
    current = mainLists(current, { id, createdAt: 0 }, 1, () => true, {
      capacity: MAIN_LIST_SLOTS,
      idleMs: policy.idleMs,
      maxHidden: policy.maxHidden,
      now,
      isBusy: (slotId) => busy.has(slotId),
    });
    return current;
  };

  for (const id of ["a", "b", "c", "d", "e", "f"]) step(id, "normal");
  const full = current!;

  // Under high (maxHidden = 3), evict non-busy "a" and "c", sparing busy "b" at index 1.
  const high = step("f", "high");
  assert.deepEqual(
    high.slots.map((s) => s?.id ?? null),
    [null, "b", null, "d", "e", "f"],
  );
  assert.equal(high.slots[1], full.slots[1]);

  // Under critical (maxHidden = 1), busy "b" remains pinned even past 30s TTL while "d" and "e" are evicted.
  const critical = step("f", "critical", 35_000);
  assert.deepEqual(
    critical.slots.map((s) => s?.id ?? null),
    [null, "b", null, null, null, "f"],
  );
  assert.equal(critical.slots[1], full.slots[1]);
  assert.equal(critical.slots[5], full.slots[5]);

  // Opening "g" under critical keeps busy "b" pinned and evicts non-busy "f".
  const switched = step("g", "critical");
  assert.equal(switched.active, 0);
  assert.equal(switched.slots[0]?.id, "g");
  assert.equal(switched.slots[1], full.slots[1]);
  assert.equal(switched.slots[5], null);

  // Once "b" becomes non-busy, it expires immediately (past critical 30s TTL) and leaves only active "g".
  busy.delete("b");
  const converged = step("g", "critical");
  assert.equal(converged.active, 0);
  assert.deepEqual(
    converged.slots.map((s) => s?.id ?? null),
    ["g", null, null, null, null, null],
  );
});
