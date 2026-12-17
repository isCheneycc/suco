import assert from "node:assert/strict";
import { test } from "node:test";
import { DetectionRecovery } from "./detectionRecovery.ts";

test("cooldowns follow completed failures, plateau at five minutes and reset independently", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen: string[] = [];
  const recovery = new DetectionRecovery((id) => seen.push(id));
  for (const seconds of [3, 5, 15, 30, 60, 60, 300, 300]) {
    recovery.failed("claude");
    t.mock.timers.tick(seconds * 1000 - 1);
    assert.deepEqual(seen, []);
    t.mock.timers.tick(1);
    t.mock.timers.tick(600_000);
    assert.deepEqual(seen.splice(0), ["claude"], "no timer until the next result arrives");
  }
  recovery.failed("claude");
  recovery.failed("codex");
  recovery.reset("claude");
  recovery.failed("claude");
  t.mock.timers.tick(3_000);
  assert.deepEqual(seen, ["codex", "claude"]);
});

test("custom scheduling ignores stale callbacks even after a new timer has replaced them", () => {
  const callbacks: (() => void)[] = [];
  let retries = 0;
  let cancelled = 0;
  const recovery = new DetectionRecovery(() => retries++, {
    delayMs: (_, id) => (id === "codex" ? 17 : 23),
    schedule: (delay, callback) => {
      assert.equal(delay, 17);
      callbacks.push(callback);
      return () => cancelled++;
    },
  });
  recovery.failed("codex");
  recovery.pause("codex");
  assert.equal(cancelled, 1);
  recovery.resume("codex");
  callbacks[0]!();
  assert.equal(retries, 0);
  callbacks[1]!();
  assert.equal(retries, 1);
});
