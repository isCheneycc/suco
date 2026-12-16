import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposerSend } from "./composerSend.ts";

test("an accepted send clears an unchanged draft even after remount or moving Home to a thread", () => {
  const draft = new ComposerSend(31);
  assert.ok(draft.canClear(31));
  assert.equal(draft.canClear(32), false);
  assert.equal(draft.canClear(null), false);
});

test("an edit recorded by a replacement editor survives even a second remount with no stored draft", () => {
  const pending = new Map([
    ["child", new ComposerSend(null)],
    ["main", new ComposerSend(null)],
  ]);
  pending.get("child")!.onEdit();
  assert.equal(pending.get("child")!.canClear(null), false);
  assert.ok(pending.get("main")!.canClear(null));
  assert.equal(pending.get("main")!.canClear(1), false);
});
