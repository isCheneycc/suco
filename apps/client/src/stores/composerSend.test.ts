import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposerSend, createDraftRevision } from "./composerSend.ts";

test("ComposerSend.canClear requires both an unedited token and an unchanged revision", () => {
  const unedited = new ComposerSend(31);
  assert.equal(unedited.canClear(31), true);
  assert.equal(unedited.canClear(32), false);
  assert.equal(unedited.canClear(null), false);

  const edited = new ComposerSend(31);
  edited.onEdit();
  assert.equal(edited.canClear(31), false);

  const emptyDraft = new ComposerSend(null);
  assert.equal(emptyDraft.canClear(null), true);
  assert.equal(emptyDraft.canClear(1), false);
  emptyDraft.onEdit();
  assert.equal(emptyDraft.canClear(null), false);
});

test("ComposerSend defers non-empty inserts in order without affecting canClear and drains once", () => {
  const send = new ComposerSend(5);
  assert.equal(send.drainDeferredInserts(), null);
  send.deferInsert("");
  assert.equal(send.drainDeferredInserts(), null);

  send.deferInsert("first");
  send.deferInsert("");
  send.deferInsert("second");
  assert.equal(send.canClear(5), true);
  assert.equal(send.drainDeferredInserts(), "first\n\nsecond");
  assert.equal(send.drainDeferredInserts(), null);
  assert.equal(send.canClear(5), true);

  send.onEdit();
  send.deferInsert("third");
  assert.equal(send.canClear(5), false);
  assert.equal(send.drainDeferredInserts(), "third");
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
