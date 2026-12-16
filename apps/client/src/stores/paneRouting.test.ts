import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolvePane, routePaneKey, stepThrough } from "./paneRouting.ts";

describe("routePaneKey", () => {
  test("a dialog open takes Esc and keeps the others from the conversations", () => {
    assert.equal(routePaneKey("escape", { modal: true, findOpen: true }), "closeModal");
    assert.equal(routePaneKey("permission", { modal: true, findOpen: false }), "blocked");
    assert.equal(routePaneKey("find", { modal: true, findOpen: false }), "blocked");
  });

  test("Esc closes the pane's find bar before it stops anything", () => {
    assert.equal(routePaneKey("escape", { modal: false, findOpen: true }), "dismissFind");
    assert.equal(routePaneKey("escape", { modal: false, findOpen: false }), "stop");
  });

  test("the permission key and find act on the pane", () => {
    assert.equal(routePaneKey("permission", { modal: false, findOpen: true }), "cycleMode");
    assert.equal(routePaneKey("find", { modal: false, findOpen: true }), "find");
  });
});

describe("resolvePane", () => {
  test("conversation and non-conversation tabs own separate keys even during remount", () => {
    assert.equal(resolvePane("side", "side"), "side");
    assert.equal(resolvePane("main", "side"), "main");
    assert.equal(resolvePane("side", null), "main");
    assert.equal(resolvePane("workbench", null), "main");
    assert.equal(resolvePane("main", "side", true), "side");
    assert.equal(resolvePane("main", "workbench", true), "workbench");
    assert.equal(resolvePane("workbench", "side"), "side");
    assert.equal(resolvePane("side", "workbench"), "workbench");
    assert.equal(resolvePane("main", "workbench"), "main");
    for (const key of ["escape", "permission", "find"] as const) {
      assert.equal(routePaneKey(key, { pane: "workbench", modal: false, findOpen: false }), "blocked");
    }
    assert.equal(routePaneKey("escape", { pane: "workbench", modal: true, findOpen: false }), "closeModal");
  });
});

describe("stepThrough", () => {
  const ids = ["c3", "c2", "c1"];
  test("steps to the neighbor in the list's order", () => {
    assert.equal(stepThrough(ids, "c2", 1), "c1");
    assert.equal(stepThrough(ids, "c2", -1), "c3");
  });
  test("stops at the ends and for an id not listed", () => {
    assert.equal(stepThrough(ids, "c3", -1), null);
    assert.equal(stepThrough(ids, "c1", 1), null);
    assert.equal(stepThrough(ids, "c9", 1), null);
    assert.equal(stepThrough([], "c1", -1), null);
  });
});
