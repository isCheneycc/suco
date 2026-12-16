import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { withFallbackLocale } from "./i18n.ts";
import {
  addNote,
  clearNotes,
  type DiffNote,
  finishEditor,
  restoreNotes,
  forgetNotes,
  startEditor,
  writeEditor,
  type NoteEditor,
  type NoteState,
  type NoteDrafts,
  noteLocation,
  notesMarkdown,
  notesOf,
} from "./diffNotes.ts";

const note = (id: string, patch: Partial<DiffNote> = {}): DiffNote => ({
  id,
  revision: 1,
  path: "src/a.ts",
  side: "new",
  start: 3,
  end: 3,
  code: "const a = 1;",
  body: `note ${id}`,
  ...patch,
});

describe("diff notes (PRD §7.2 N)", () => {
  test("added, removed and cleared per conversation; empty words are not kept", () => {
    let drafts: NoteDrafts = new Map();
    drafts = addNote(drafts, "t1", note("n1"));
    drafts = addNote(drafts, "t1", note("n2", { path: "b.md", start: null, end: null, side: null, code: null }));
    drafts = addNote(drafts, "t2", note("n3"));
    drafts = addNote(drafts, "t1", note("blank", { body: "   " }));
    assert.deepEqual(
      notesOf(drafts, "t1").map((n) => n.id),
      ["n1", "n2"],
    );
    drafts = clearNotes(drafts, "t1", notesOf(drafts, "t1"));
    assert.equal(drafts.has("t1"), false);
    assert.equal(notesOf(drafts, "t2").length, 1, "another conversation's drafts stay");
    drafts = addNote(drafts, "t2", note("n4"));
    const kept = clearNotes(drafts, "t2", [note("n3")]);
    assert.deepEqual(
      notesOf(kept, "t2").map((n) => n.id),
      ["n4"],
      "only the notes a message took",
    );
    assert.equal(clearNotes(drafts, "t2", notesOf(drafts, "t2")).has("t2"), false);
    assert.equal(clearNotes(drafts, "t9", [note("x")]), drafts, "nothing to change: the same map");
  });

  test("editor slots survive file, range and thread switches. A stale save or cancel cannot consume new words", () => {
    const a: NoteEditor = { ...note("a"), threadId: "t", editing: null };
    let state: NoteState = { drafts: new Map(), editors: new Map() };
    for (const editor of [
      a,
      { ...a, id: "b", path: "b" },
      { ...a, id: "c", end: 5 },
      { ...a, id: "d", threadId: "other" },
    ])
      state = startEditor(state, editor);
    state = writeEditor(state, a, "new words");
    assert.equal(startEditor(state, { ...a, id: "duplicate" }), state);
    assert.equal(state.editors.size, 4);
    assert.equal(finishEditor(state, a, "save"), state);
    assert.equal(finishEditor(state, a, "cancel"), state);
    const current = [...state.editors.values()][0]!;
    state = finishEditor(state, current, "save");
    assert.equal(state.editors.size, 3);
    assert.equal(notesOf(state.drafts, "t")[0]?.body, "new words");
    state = startEditor(state, { ...a, id: "replacement" });
    assert.equal(finishEditor(state, current, "cancel"), state);
  });

  test("a send consumes only its snapshot, whether an edit is saved before or after the response", () => {
    const original = note("n");
    const editing: NoteEditor = { ...original, threadId: "t", editing: original, id: "editor", body: "updated" };
    const state = startEditor({ drafts: addNote(new Map(), "t", original), editors: new Map() }, editing);
    const saved = finishEditor(state, editing, "save");
    const late = clearNotes(saved.drafts, "t", [original]);
    assert.deepEqual(notesOf(late, "t"), [{ ...original, revision: 2, body: "updated" }]);
    const consumed = clearNotes(state.drafts, "t", [original]);
    const after = finishEditor({ ...state, drafts: consumed }, editing, "save");
    assert.equal(notesOf(after.drafts, "t")[0]?.body, "updated");
    assert.equal(clearNotes(after.drafts, "t", [original]), after.drafts);
  });

  test("clear and undo rebinds the open editor without a duplicate or an old send consuming the restore", () => {
    const original = note("n");
    const editing: NoteEditor = { ...original, id: "editor", threadId: "t", editing: original, body: "updated" };
    const cleared = startEditor({ drafts: new Map(), editors: new Map() }, editing);
    const restored = restoreNotes(cleared, "t", [original]);
    const afterSend = clearNotes(restored.drafts, "t", [original]);
    assert.equal(notesOf(afterSend, "t").length, 1);
    const saved = finishEditor(restored, [...restored.editors.values()][0]!, "save");
    const message = notesMarkdown(notesOf(saved.drafts, "t"));
    assert.match(message, /updated/);
    assert.doesNotMatch(message, /note n/);
    assert.equal(notesOf(saved.drafts, "t").length, 1);
    const early = finishEditor(cleared, editing, "save");
    assert.equal(notesOf(restoreNotes(early, "t", [original]).drafts, "t").length, 1);
  });

  test("forgetting a deleted conversation drops its notes and open editors, even off screen", () => {
    let state: NoteState = { drafts: new Map(), editors: new Map() };
    for (const threadId of ["a", "b"]) {
      state = startEditor(
        { ...state, drafts: addNote(state.drafts, threadId, note(threadId)) },
        { ...note("edit-" + threadId), threadId, editing: null },
      );
    }
    const next = forgetNotes(state, "a");
    assert.deepEqual(notesOf(next.drafts, "a"), []);
    assert.deepEqual(notesOf(next.drafts, "b"), [note("b")]);
    assert.deepEqual(
      [...next.editors.values()].map((d) => d.threadId),
      ["b"],
    );
  });

  test("where a note is: one line, a range, a removed line, the whole file", () => {
    assert.equal(noteLocation(note("a")), "第 3 行");
    assert.equal(noteLocation(note("b", { end: 5 })), "第 3–5 行");
    assert.equal(noteLocation(note("c", { side: "old" })), "第 3 行（改动前）");
    assert.equal(noteLocation(note("d", { start: null, end: null, side: null })), "整个文件");
  });

  test("as one message: by file in first-noted order, the code fenced past its own backticks", () => {
    const md = notesMarkdown([
      note("n1", { body: "check expiry first" }),
      note("n2", { path: "README.md", start: null, end: null, side: null, code: null, body: "keep the intro" }),
      note("n3", { start: 7, end: 8, code: "x = ```weird```\ny", body: "two lines" }),
    ]);
    assert.equal(
      md,
      [
        "对当前改动的批注：",
        "`src/a.ts` 第 3 行\n```\nconst a = 1;\n```\ncheck expiry first",
        "`src/a.ts` 第 7–8 行\n````\nx = ```weird```\ny\n````\ntwo lines",
        "`README.md` 整个文件\nkeep the intro",
      ].join("\n\n"),
    );
    assert.match(notesMarkdown([note("p", { path: "a`b.ts" })]), /^对当前改动的批注：\n\n``a`b\.ts`` 第 3 行/);
  });

  test("notesMarkdown stays locale-independent for model input while noteLocation localizes for UI", () => {
    const sample = [
      note("n1", { body: "check expiry first" }),
      note("n2", { path: "README.md", start: null, end: null, side: null, code: null, body: "keep the intro" }),
      note("n3", { start: 7, end: 8, side: "old", code: "const x = 1;", body: "old range" }),
    ];
    const zhMd = withFallbackLocale("zh-CN", () => notesMarkdown(sample));
    const enMd = withFallbackLocale("en", () => notesMarkdown(sample));
    assert.equal(enMd, zhMd);

    withFallbackLocale("en", () => {
      assert.equal(noteLocation(note("a")), "Line 3");
      assert.equal(noteLocation(note("b", { end: 5 })), "Lines 3–5");
      assert.equal(noteLocation(note("c", { side: "old" })), "Line 3 (before)");
      assert.equal(noteLocation(note("d", { start: null, end: null, side: null })), "Whole file");
    });
  });
});
