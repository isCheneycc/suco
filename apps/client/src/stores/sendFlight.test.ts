import assert from "node:assert/strict";
import test from "node:test";
import { createSendFlightCoordinator, type FlightState } from "./sendFlight.ts";

type TestTarget = { waiting: boolean; topOffset: number | null };
type TestState = FlightState<Record<string, never>, TestTarget, Record<string, never>>;

function createHarness() {
  let latest: TestState | null = null;
  const state = createSendFlightCoordinator<Record<string, never>, TestTarget, Record<string, never>>((next) => {
    latest = next;
  });
  return {
    state,
    latest: () => latest,
    hiddenMessageId: () => (latest && latest.phase !== "origin" ? latest.messageId : null),
  };
}

test("expired or interrupted sends never conceal a later delivery", () => {
  const { state, hiddenMessageId, latest } = createHarness();
  const target: TestTarget = { waiting: true, topOffset: null };
  const first = state.beginOrigin("a", "1", {}, 0);
  state.armEvent("a", "1", target, 5000);
  assert.equal(hiddenMessageId(), null);
  const second = state.beginOrigin("a", "2", {}, 5010);
  state.armEvent("b", "2", target, 5011);
  assert.equal(hiddenMessageId(), null);
  state.armEvent("a", "2", target, 5012);
  state.releaseOrigin(second);
  state.cancel(first);
  assert.equal(hiddenMessageId(), "2");
  // Measuring expires after 450ms; startActive must expire it and clear ownership instead of activating.
  state.startActive(second, {}, 6101);
  assert.equal(hiddenMessageId(), null);
  assert.equal(latest(), null);
});

test("a pane has one owner even when completion races a second send", () => {
  const { state, hiddenMessageId } = createHarness();
  const send = (id: string) => {
    const gen = state.beginOrigin("a", id, {}, 0);
    state.armEvent("a", id, { waiting: false, topOffset: null }, 10);
    state.startActive(gen, {}, 20);
    return gen;
  };
  const first = send("1");
  const second = send("2");
  state.cancel(first);
  state.cancelThread("b");
  assert.equal(hiddenMessageId(), "2");
  state.cancel(second);
  assert.equal(hiddenMessageId(), null);
  send("3");
  state.cancelThread("a");
  assert.equal(hiddenMessageId(), null);
});

test("withdrawal or edit cancels only the matching session and message, even before delivery", () => {
  const { state, hiddenMessageId } = createHarness();
  const target: TestTarget = { waiting: true, topOffset: null };
  state.beginOrigin("a", "1", {}, 0);
  state.cancelMessage("a", "1");
  state.armEvent("a", "1", target, 1);
  assert.equal(hiddenMessageId(), null);

  const gen = state.beginOrigin("a", "2", {}, 2);
  state.armEvent("a", "2", target, 3);
  state.cancelMessage("b", "2");
  state.cancelMessage("a", "1");
  assert.equal(hiddenMessageId(), "2");
  state.startActive(gen, {}, 4);
  state.cancelMessage("a", "2");
  assert.equal(hiddenMessageId(), null);
});

test("promotion cancels queued ownership in either started phase and preserves a fresh direct send", () => {
  const { state, hiddenMessageId, latest } = createHarness();
  const owner = () => {
    const next = latest();
    if (!next || next.phase === "origin") return null;
    return { phase: next.phase, waiting: next.phase === "measuring" ? next.target.waiting : next.waiting };
  };
  for (const active of [false, true]) {
    const gen = state.beginOrigin("a", "1", {}, 0);
    state.armEvent("a", "1", { waiting: true, topOffset: null }, 1);
    assert.deepEqual(owner(), { phase: "measuring", waiting: true });
    if (active) {
      state.startActive(gen, {}, 2);
      assert.deepEqual(owner(), { phase: "active", waiting: true });
    }
    state.cancelStartedMessage("b", "1");
    state.cancelStartedMessage("a", "2");
    assert.equal(hiddenMessageId(), "1");
    state.cancelStartedMessage("a", "1");
    assert.equal(hiddenMessageId(), null);
    state.startActive(gen, {}, 3);
    assert.equal(owner(), null);
  }
  const direct = state.beginOrigin("a", "1", {}, 4);
  state.cancelStartedMessage("a", "1");
  state.armEvent("a", "1", { waiting: false, topOffset: null }, 5);
  assert.deepEqual(owner(), { phase: "measuring", waiting: false });
  state.startActive(direct, {}, 6);
  assert.deepEqual(owner(), { phase: "active", waiting: false });
});
