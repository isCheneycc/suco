import assert from "node:assert/strict";
import { test } from "node:test";
import { createFollowEndStore } from "./readingPosition.ts";

test("createFollowEndStore bounds tracked generations to maxEntries", () => {
  const store = createFollowEndStore(3);
  for (const id of ["t1", "t2", "t3", "t4", "t5"]) store.requestFollowEnd(id);
  assert.equal(store.size(), 3);
  assert.equal(store.followEndSeq("t1"), 0);
  assert.equal(store.followEndSeq("t5"), 1);
});

test("createFollowEndStore increments monotonically and cleans up on delete, reset, and clear", () => {
  const store = createFollowEndStore(4);
  assert.equal(store.requestFollowEnd("a"), 1);
  assert.equal(store.requestFollowEnd("a"), 2);
  assert.equal(store.requestFollowEnd("b"), 1);
  assert.equal(store.requestFollowEnd("c"), 1);

  store.delete("a");
  assert.equal(store.followEndSeq("a"), 0);

  store.reset(new Set(["b"]));
  assert.equal(store.followEndSeq("b"), 1);
  assert.equal(store.followEndSeq("c"), 0);

  store.clear();
  assert.equal(store.size(), 0);
  assert.equal(store.followEndSeq("b"), 0);
});
