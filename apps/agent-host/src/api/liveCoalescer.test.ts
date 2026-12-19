import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LiveDelta } from "@suco/protocol";
import { LiveDeltaCoalescer } from "./liveCoalescer.ts";

function delta(partial: Partial<LiveDelta> & { text: string }): LiveDelta {
  return {
    threadId: "t1",
    turnId: "turn1",
    itemId: "item1",
    kind: "assistant_message",
    ...partial,
  };
}

describe("LiveDeltaCoalescer", () => {
  test("merges rapid deltas for the same item into one frame while preserving distinct items", () => {
    const emitted: LiveDelta[] = [];
    let scheduled: (() => void) | null = null;
    let cleared = 0;
    const coalescer = new LiveDeltaCoalescer((d) => emitted.push(d), {
      windowMs: 16,
      setTimer: (fn) => {
        scheduled = fn;
        return 1;
      },
      clearTimer: () => {
        cleared++;
        scheduled = null;
      },
    });

    coalescer.push(delta({ text: "Hel" }));
    coalescer.push(delta({ text: "lo " }));
    coalescer.push(delta({ itemId: "item2", kind: "reasoning", text: "think" }));
    coalescer.push(delta({ text: "world" }));
    assert.equal(emitted.length, 0);
    assert.equal(coalescer.pendingCount, 2);

    scheduled!();
    assert.equal(cleared, 0);
    assert.deepEqual(
      emitted.map((d) => [d.itemId, d.kind, d.text]),
      [
        ["item1", "assistant_message", "Hello world"],
        ["item2", "reasoning", "think"],
      ],
    );
    assert.equal(coalescer.pendingCount, 0);
  });

  test("flushes synchronously before phase change or oversized burst", () => {
    const emitted: LiveDelta[] = [];
    let timerCount = 0;
    const coalescer = new LiveDeltaCoalescer((d) => emitted.push(d), {
      windowMs: 16,
      maxChars: 10,
      setTimer: () => ++timerCount,
      clearTimer: () => {},
    });

    coalescer.push(delta({ text: "abc", phase: "commentary" }));
    coalescer.push(delta({ text: "def", phase: "final" }));
    assert.deepEqual(emitted, [delta({ text: "abc", phase: "commentary" })]);
    assert.equal(coalescer.pendingCount, 1);

    // Reaching maxChars flushes synchronously.
    coalescer.push(delta({ text: "12345678", phase: "final" }));
    assert.deepEqual(emitted, [
      delta({ text: "abc", phase: "commentary" }),
      delta({ text: "def12345678", phase: "final" }),
    ]);
    assert.equal(coalescer.pendingCount, 0);
  });

  test("flush drains in insertion order and clear discards pending deltas without emitting", () => {
    const emitted: LiveDelta[] = [];
    let cleared = 0;
    const coalescer = new LiveDeltaCoalescer((d) => emitted.push(d), {
      windowMs: 16,
      setTimer: () => 42,
      clearTimer: () => {
        cleared++;
      },
    });

    coalescer.push(delta({ threadId: "t1", text: "a" }));
    coalescer.push(delta({ threadId: "t2", text: "b" }));
    coalescer.flush();
    assert.equal(cleared, 1);
    assert.deepEqual(
      emitted.map((d) => [d.threadId, d.text]),
      [
        ["t1", "a"],
        ["t2", "b"],
      ],
    );

    coalescer.push(delta({ threadId: "t3", text: "dropped" }));
    coalescer.clear();
    assert.equal(cleared, 2);
    assert.equal(coalescer.pendingCount, 0);
    assert.equal(emitted.length, 2);
  });
});
