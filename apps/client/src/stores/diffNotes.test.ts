import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  addNote,
  clearNotes,
  type DiffNote,
  editNote,
  type NoteDrafts,
  noteLocation,
  notesMarkdown,
  notesOf,
  removeNote,
} from "./diffNotes.ts";

const note = (id: string, patch: Partial<DiffNote> = {}): DiffNote => ({
  id,
  path: "src/a.ts",
  side: "new",
  start: 3,
  end: 3,
  code: "const a = 1;",
  body: `note ${id}`,
  ...patch,
});

describe("diff notes (PRD §7.2 N)", () => {
  test("added, edited, removed and cleared per conversation; empty words are not kept", () => {
    let drafts: NoteDrafts = new Map();
    drafts = addNote(drafts, "t1", note("n1"));
    drafts = addNote(drafts, "t1", note("n2", { path: "b.md", start: null, end: null, side: null, code: null }));
    drafts = addNote(drafts, "t2", note("n3"));
    drafts = addNote(drafts, "t1", note("blank", { body: "   " }));
    assert.deepEqual(
      notesOf(drafts, "t1").map((n) => n.id),
      ["n1", "n2"],
    );
    drafts = editNote(drafts, "t1", "n1", "  changed  ");
    assert.equal(notesOf(drafts, "t1")[0]?.body, "changed");
    drafts = editNote(drafts, "t1", "n2", "");
    assert.deepEqual(
      notesOf(drafts, "t1").map((n) => n.id),
      ["n1"],
      "emptied: removed",
    );
    drafts = removeNote(drafts, "t1", "n1");
    assert.equal(drafts.has("t1"), false);
    assert.equal(notesOf(drafts, "t2").length, 1, "another conversation's drafts stay");
    drafts = addNote(drafts, "t2", note("n4"));
    const kept = clearNotes(drafts, "t2", ["n3"]);
    assert.deepEqual(
      notesOf(kept, "t2").map((n) => n.id),
      ["n4"],
      "only the notes a message took",
    );
    assert.equal(clearNotes(drafts, "t2").has("t2"), false);
    assert.equal(removeNote(drafts, "t9", "x"), drafts, "nothing to change: the same map");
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
});
