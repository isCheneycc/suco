import assert from "node:assert/strict";
import test from "node:test";
import { createSendFlightCoordinator } from "./sendFlight.ts";

test("expired or interrupted sends never conceal a later delivery", () => {
  const state = createSendFlightCoordinator(() => {});
  const target = { waiting: true, topOffset: null };
  const first = state.beginOrigin("a", "1", {}, 0);
  state.armEvent("a", "1", target, 5000);
  assert.equal(state.hiddenMessageId, null);
  const second = state.beginOrigin("a", "2", {}, 5010);
  state.armEvent("b", "2", target, 5011);
  assert.equal(state.hiddenMessageId, null);
  state.armEvent("a", "2", target, 5012);
  state.releaseOrigin(second);
  state.cancel(first);
  assert.equal(state.hiddenMessageId, "2");
  state.expire(6100);
  state.startActive(second, {}, 6101);
  assert.equal(state.hiddenMessageId, null);
});

test("a pane has one owner even when completion races a second send", () => {
  const state = createSendFlightCoordinator(() => {});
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
  assert.equal(state.hiddenMessageId, "2");
  state.cancel(second);
  assert.equal(state.hiddenMessageId, null);
  send("3");
  state.cancelThread("a");
  assert.equal(state.hiddenMessageId, null);
});

test("withdrawal or edit cancels only the matching session and message, even before delivery", () => {
  const state = createSendFlightCoordinator(() => {});
  const target = { waiting: true, topOffset: null };
  state.beginOrigin("a", "1", {}, 0);
  state.cancelMessage("a", "1");
  state.armEvent("a", "1", target, 1);
  assert.equal(state.hiddenMessageId, null);

  const gen = state.beginOrigin("a", "2", {}, 2);
  state.armEvent("a", "2", target, 3);
  state.cancelMessage("b", "2");
  state.cancelMessage("a", "1");
  assert.equal(state.hiddenMessageId, "2");
  state.startActive(gen, {}, 4);
  state.cancelMessage("a", "2");
  assert.equal(state.hiddenMessageId, null);
});

test("promotion cancels queued ownership in either started phase and preserves a fresh direct send", () => {
  let owner: { phase: string; waiting: boolean } | null = null;
  const state = createSendFlightCoordinator((next) => {
    if (!next || next.phase === "origin") owner = null;
    else owner = { phase: next.phase, waiting: next.phase === "measuring" ? next.target.waiting : next.waiting };
  });
  for (const active of [false, true]) {
    const gen = state.beginOrigin("a", "1", {}, 0);
    state.armEvent("a", "1", { waiting: true, topOffset: null }, 1);
    assert.deepEqual(owner, { phase: "measuring", waiting: true });
    if (active) {
      state.startActive(gen, {}, 2);
      assert.deepEqual(owner, { phase: "active", waiting: true });
    }
    state.cancelStartedMessage("b", "1");
    state.cancelStartedMessage("a", "2");
    assert.equal(state.hiddenMessageId, "1");
    state.cancelStartedMessage("a", "1");
    assert.equal(state.hiddenMessageId, null);
    state.startActive(gen, {}, 3);
    assert.equal(owner, null);
  }
  const direct = state.beginOrigin("a", "1", {}, 4);
  state.cancelStartedMessage("a", "1");
  state.armEvent("a", "1", { waiting: false, topOffset: null }, 5);
  assert.deepEqual(owner, { phase: "measuring", waiting: false });
  state.startActive(direct, {}, 6);
  assert.deepEqual(owner, { phase: "active", waiting: false });
});
