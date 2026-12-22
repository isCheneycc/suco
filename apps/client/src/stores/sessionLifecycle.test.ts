import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  canReleaseHiddenSession,
  isSessionBusy,
  notifySessionBusyChanged,
  onSessionBusyChange,
  registerHiddenSessionGuard,
  registerSessionBusyGuard,
} from "./sessionLifecycle.ts";

describe("sessionLifecycle unified busy guards", () => {
  test("scopes busy guards per pane and thread while vetoing hidden session release across both panes", () => {
    assert.equal(canReleaseHiddenSession(), true);
    assert.equal(isSessionBusy("main", "t1"), false);
    assert.equal(isSessionBusy("side", "s1"), false);

    let mainBusy = false;
    let sideBusy = true;
    let notifications = 0;
    const unsub = onSessionBusyChange(() => notifications++);
    const stopMain = registerSessionBusyGuard("main", "t1", () => mainBusy);
    const stopSide = registerSessionBusyGuard("side", "s1", () => sideBusy);

    assert.equal(isSessionBusy("main", "t1"), false);
    assert.equal(isSessionBusy("side", "s1"), true);
    assert.equal(canReleaseHiddenSession(), false);

    sideBusy = false;
    notifySessionBusyChanged();
    assert.equal(notifications, 1);
    assert.equal(canReleaseHiddenSession(), true);

    mainBusy = true;
    assert.equal(isSessionBusy("main", "t1"), true);
    assert.equal(canReleaseHiddenSession(), false);

    stopMain();
    assert.equal(notifications, 2);
    assert.equal(isSessionBusy("main", "t1"), false);
    assert.equal(canReleaseHiddenSession(), true);

    stopSide();
    unsub();
  });

  test("legacy registerHiddenSessionGuard continues to veto release cleanly", () => {
    let busy = true;
    const stop = registerHiddenSessionGuard(() => busy);
    assert.equal(canReleaseHiddenSession(), false);
    busy = false;
    assert.equal(canReleaseHiddenSession(), true);
    stop();
  });
});
