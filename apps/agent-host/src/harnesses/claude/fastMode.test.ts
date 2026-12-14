import assert from "node:assert/strict";
import { test } from "node:test";
import { settleFastMode } from "./fastMode.ts";

/** Answers in turn, then keeps the last; counts re-reads and the time waited. */
function rereads(...answers: unknown[]) {
  const state = { calls: 0, waited: 0 };
  return {
    state,
    reread: async () => answers[Math.min(state.calls++, answers.length - 1)],
    wait: async (ms: number) => {
      state.waited += ms;
    },
  };
}

test("a reason in the first answer is final: unavailable, no re-read", async () => {
  const r = rereads();
  const result = await settleFastMode(
    { fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" },
    r.reread,
    { wait: r.wait },
  );
  assert.deepEqual(result, { available: false, reason: "extra_usage_disabled" });
  assert.equal(r.state.calls, 0);
});

test("off with no reason is the account check still running: re-reads until the reason comes", async () => {
  const r = rereads(
    { fast_mode_state: "off" },
    { fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" },
  );
  const result = await settleFastMode({ fast_mode_state: "off" }, r.reread, { wait: r.wait, intervalMs: 300 });
  assert.deepEqual(result, { available: false, reason: "extra_usage_disabled" });
  assert.equal(r.state.calls, 2);
  assert.equal(r.state.waited, 600);
});

test("on or cooldown once checked: available", async () => {
  for (const settled of ["on", "cooldown"]) {
    const r = rereads({ fast_mode_state: settled });
    const result = await settleFastMode({ fast_mode_state: "off" }, r.reread, { wait: r.wait });
    assert.deepEqual(result, { available: true, reason: null }, settled);
  }
});

test("a pending reason keeps waiting like none", async () => {
  const r = rereads({ fast_mode_state: "on" });
  const result = await settleFastMode({ fast_mode_state: "off", fast_mode_disabled_reason: "pending" }, r.reread, {
    wait: r.wait,
  });
  assert.deepEqual(result, { available: true, reason: null });
  assert.equal(r.state.calls, 1);
});

test("no answer within the budget: unknown, not taken for available or unavailable", async () => {
  const r = rereads({ fast_mode_state: "off" });
  const result = await settleFastMode({ fast_mode_state: "off" }, r.reread, {
    wait: r.wait,
    budgetMs: 1_000,
    intervalMs: 250,
  });
  assert.deepEqual(result, { available: null, reason: null });
  assert.equal(r.state.calls, 4);
  assert.equal(r.state.waited, 1_000);
});

test("a CLI that reports no state: the reason alone decides, without waiting", async () => {
  const r = rereads();
  assert.deepEqual(await settleFastMode({}, r.reread, { wait: r.wait }), { available: true, reason: null });
  assert.deepEqual(await settleFastMode({ fast_mode_disabled_reason: "free" }, r.reread, { wait: r.wait }), {
    available: false,
    reason: "free",
  });
  assert.equal(r.state.calls, 0);
});
