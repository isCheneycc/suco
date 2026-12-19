import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposerSend, createDraftRevision } from "./composerSend.ts";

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

test("native changes captured before the next revision callback keep an accepted send from clearing new input", () => {
  const send = new ComposerSend(31);
  let native = 1;
  let saved: number | undefined = 31;
  const guard = createDraftRevision(
    () => native,
    () => saved,
  );
  guard.markSaved();
  const capture = () =>
    guard.capture(() => {
      send.onEdit();
      saved = (saved ?? 0) + 1;
      guard.markSaved();
    });
  capture();
  assert.ok(send.canClear(saved));
  native++;
  capture();
  assert.equal(send.canClear(saved), false);
  capture();
  assert.equal(saved, 32);
  // The source of a promotion was already moved, or the user cleared all drafts.
  native++;
  saved = undefined;
  capture();
  assert.equal(saved, undefined);
});

test("selection-only revision bumps do not trigger recordEdit or block clearing an accepted send", () => {
  const send = new ComposerSend(10);
  let native = 1;
  let saved: number | undefined = 10;
  let doc = "hello";
  let savedDoc = "hello";
  let recorded = 0;
  const guard = createDraftRevision(
    () => native,
    () => saved,
    () => doc !== savedDoc,
  );
  guard.markSaved();

  // Caret move / selection change bumps native revision without changing doc.
  native++;
  assert.equal(guard.changed(), false);
  guard.capture(() => {
    recorded++;
    send.onEdit();
    saved = (saved ?? 0) + 1;
    savedDoc = doc;
    guard.markSaved();
  });
  assert.equal(recorded, 0);
  assert.ok(send.canClear(saved));

  // Real edit bumps native revision and changes doc.
  native++;
  doc = "hello!";
  assert.equal(guard.changed(), true);
  guard.capture(() => {
    recorded++;
    send.onEdit();
    saved = (saved ?? 0) + 1;
    savedDoc = doc;
    guard.markSaved();
  });
  assert.equal(recorded, 1);
  assert.equal(send.canClear(saved), false);
});
