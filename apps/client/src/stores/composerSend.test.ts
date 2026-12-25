import assert from "node:assert/strict";
import { test } from "node:test";
import { ComposerSend, createDraftRevision } from "./composerSend.ts";
import { createDraftPersistence, threadDraftKey } from "./drafts.ts";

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

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
    async removeItem(key: string) {
      map.delete(key);
    },
  };
}

const docOf = (text: string) => ({
  source: true,
  json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
});

test("R3: deferred auto-recovery waits for active ComposerSend settle without breaking revision protection", async () => {
  const store = createDraftPersistence({ storage: memoryStorage(), debounceMs: 0 });
  const key = threadDraftKey("t1");

  // 1. Send succeeds: deferring A keeps submitted rev valid so M clears, then A drains into clean draft.
  await store.set(key, docOf("M"), "M", { immediate: true });
  const revM = store.get(key)!.rev;
  const prepSuccess = new ComposerSend(revM);
  const sendSuccess = new ComposerSend(revM);
  prepSuccess.deferInsert("> Q1\n\nA1");
  prepSuccess.deferInsert("> Q2\n\nA2");
  // Empty strings are ignored; neither token was dirtied mid-flight.
  prepSuccess.deferInsert("");
  assert.equal(prepSuccess.canClear(store.get(key)!.rev), true);
  assert.equal(sendSuccess.canClear(store.get(key)!.rev), true);

  await store.delete(key, { immediate: true, expectedRev: store.get(key)!.rev });
  assert.equal(store.get(key), undefined);
  const drained = prepSuccess.drainDeferredInserts();
  assert.equal(drained, "> Q1\n\nA1\n\n> Q2\n\nA2");
  assert.equal(prepSuccess.drainDeferredInserts(), null);
  await store.set(key, docOf(drained), drained, { immediate: true });
  assert.equal(store.get(key)?.text, "> Q1\n\nA1\n\n> Q2\n\nA2");

  // 2. Send fails: M stays untouched, then A appends onto preserved M.
  await store.set(key, docOf("M"), "M", { immediate: true });
  const prepFail = new ComposerSend(store.get(key)!.rev);
  prepFail.deferInsert("> Q\n\nA");
  const afterFail = prepFail.drainDeferredInserts();
  assert.equal(afterFail, "> Q\n\nA");
  const combined = `${store.get(key)!.text}\n\n${afterFail}`;
  await store.set(key, docOf(combined), combined, { immediate: true });
  assert.equal(store.get(key)?.text, "M\n\n> Q\n\nA");

  // 3. Manual edit during send still blocks clearSent (revision protection preserved), while deferred A still drains.
  await store.set(key, docOf("M"), "M", { immediate: true });
  const revBeforeEdit = store.get(key)!.rev;
  const prepEdited = new ComposerSend(revBeforeEdit);
  const sendEdited = new ComposerSend(revBeforeEdit);
  prepEdited.onEdit();
  sendEdited.onEdit();
  await store.set(key, docOf("M + E"), "M + E", { immediate: true });
  prepEdited.deferInsert("> Q\n\nA");
  assert.equal(prepEdited.canClear(store.get(key)!.rev), false);
  assert.equal(sendEdited.canClear(store.get(key)!.rev), false);
  assert.equal(prepEdited.drainDeferredInserts(), "> Q\n\nA");
});
