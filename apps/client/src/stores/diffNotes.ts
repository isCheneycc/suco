// Notes on diff lines for the agent: drafts kept per conversation, in memory only, across the
// files of the "改动" Tab, until they are put into the composer or sent as a message. Pure (no NSH imports) so
// node:test can cover it.

/** One note: on lines of a file's diff, or (`start` null) on the file as a whole. */
export interface DiffNote {
  id: string;
  revision: number;
  /** Relative to the project folder. */
  path: string;
  /** The side its lines are on: `new` (the file now), `old` (lines the change removed); `null` with no lines. */
  side: "old" | "new" | null;
  /** Lines from 1, both included; `null` for the whole file. */
  start: number | null;
  end: number | null;
  /** The lines' text as the diff shows them, when it shows them. */
  code: string | null;
  body: string;
}

/** Each conversation's drafts, in the order they were written. */
export type NoteDrafts = ReadonlyMap<string, readonly DiffNote[]>;

function withNotes(drafts: NoteDrafts, threadId: string, notes: readonly DiffNote[]): NoteDrafts {
  const next = new Map(drafts);
  if (notes.length === 0) next.delete(threadId);
  else next.set(threadId, notes);
  return next;
}

export const notesOf = (drafts: NoteDrafts, threadId: string): readonly DiffNote[] => drafts.get(threadId) ?? [];

/** Adds a note; one with no words is not kept. */
export function addNote(drafts: NoteDrafts, threadId: string, note: DiffNote): NoteDrafts {
  if (note.body.trim() === "") return drafts;
  return withNotes(drafts, threadId, [...notesOf(drafts, threadId), { ...note, body: note.body.trim() }]);
}

type Version = Pick<DiffNote, "id" | "revision">;
const matches = (a: Version, b: Version) => a.id === b.id && a.revision === b.revision;

/** Only consume the versions actually inserted, sent, deleted, or cleared. */
export function clearNotes(drafts: NoteDrafts, threadId: string, taken: readonly Version[]): NoteDrafts {
  const notes = notesOf(drafts, threadId);
  const kept = notes.filter((n) => !taken.some((item) => matches(n, item)));
  return kept.length === notes.length ? drafts : withNotes(drafts, threadId, kept);
}

export interface NoteEditor extends DiffNote {
  threadId: string;
  editing: Version | null;
}

export type NoteEditors = ReadonlyMap<string, NoteEditor>;
export interface NoteState {
  drafts: NoteDrafts;
  editors: NoteEditors;
}

/** Undo restores the identity but never reuses a version that a send may still consume. */
export function restoreNotes(state: NoteState, threadId: string, taken: readonly DiffNote[]): NoteState {
  const present = new Set(notesOf(state.drafts, threadId).map((n) => n.id));
  const editors = new Map(state.editors);
  let drafts = state.drafts;
  for (const original of taken) {
    if (present.has(original.id)) continue; // saved in the meantime
    const restored = { ...original, revision: original.revision + 1 };
    drafts = addNote(drafts, threadId, restored);
    for (const [key, editor] of editors) {
      if (editor.threadId === threadId && editor.editing && matches(editor.editing, original))
        editors.set(key, {
          ...editor,
          revision: editor.revision + 1,
          editing: { id: restored.id, revision: restored.revision },
        });
    }
  }
  return { drafts, editors };
}

export function forgetNotes(state: NoteState, threadId: string): NoteState {
  const editors = new Map([...state.editors].filter(([, editor]) => editor.threadId !== threadId));
  return { drafts: withNotes(state.drafts, threadId, []), editors };
}

const editorKey = (d: NoteEditor) => JSON.stringify([d.threadId, d.path, d.side, d.start, d.end, d.editing?.id]);

export function startEditor(state: NoteState, editor: NoteEditor): NoteState {
  const key = editorKey(editor);
  if (state.editors.has(key)) return state;
  return { ...state, editors: new Map(state.editors).set(key, editor) };
}

export function writeEditor(state: NoteState, editor: NoteEditor, body: string): NoteState {
  const key = editorKey(editor);
  const current = state.editors.get(key);
  if (!current || !matches(current, editor)) return state;
  return { ...state, editors: new Map(state.editors).set(key, { ...current, body, revision: current.revision + 1 }) };
}

export function finishEditor(state: NoteState, editor: NoteEditor, action: "save" | "cancel"): NoteState {
  const key = editorKey(editor);
  const current = state.editors.get(key);
  if (!current || !matches(current, editor)) return state;
  let drafts = state.drafts;
  if (action === "save") {
    const { threadId, editing, ...note } = current;
    if (!note.body.trim()) return state;
    const notes = notesOf(drafts, threadId);
    const original = editing && notes.find((n) => n.id === editing.id);
    if (original && editing) {
      if (!matches(original, editing)) return state;
      drafts = withNotes(
        drafts,
        threadId,
        notes.map((n) => (n === original ? { ...original, body: note.body.trim(), revision: n.revision + 1 } : n)),
      );
    } else {
      // A send may already have consumed the original while this editor was open.
      drafts = addNote(drafts, threadId, editing ? { ...note, id: editing.id, revision: editing.revision + 1 } : note);
    }
  }
  const editors = new Map(state.editors);
  editors.delete(key);
  return { drafts, editors };
}

import { tr } from "./i18n.ts";

/** Where a note is, localized for UI display in note cards and editors. */
export function noteLocation(note: DiffNote): string {
  if (note.start === null) return tr("changes.noteWholeFile");
  const lines =
    note.end !== null && note.end !== note.start
      ? tr("changes.noteLines", { start: note.start, end: note.end })
      : tr("changes.noteLine", { line: note.start });
  return note.side === "old" ? tr("changes.noteOldSide", { lines }) : lines;
}

/** Stable, locale-independent location header serialized into Markdown sent to the model. */
function serializedNoteLocation(note: DiffNote): string {
  if (note.start === null) return "整个文件";
  const lines =
    note.end !== null && note.end !== note.start ? `第 ${note.start}–${note.end} 行` : `第 ${note.start} 行`;
  return note.side === "old" ? `${lines}（改动前）` : lines;
}

/** A fence longer than any run of backticks in `code`, so the code cannot close it. */
function fence(code: string): string {
  const longest = Math.max(0, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

/** A path as inline code, its backticks kept inside. */
function inlineCode(path: string): string {
  const longest = Math.max(0, ...[...path.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  const pad = path.startsWith("`") || path.endsWith("`") ? " " : "";
  return `${ticks}${pad}${path}${pad}${ticks}`;
}

/**
 * The notes as one Markdown message sent to the model: each file and lines, the code they are on, then the note;
 * by file, in the order the files were first noted. Intentionally locale-independent.
 */
export function notesMarkdown(notes: readonly DiffNote[]): string {
  const order: string[] = [];
  for (const note of notes) if (!order.includes(note.path)) order.push(note.path);
  const blocks = order.flatMap((path) =>
    notes
      .filter((n) => n.path === path)
      .map((note) => {
        const head = `${inlineCode(path)} ${serializedNoteLocation(note)}`;
        const code = note.code === null ? [] : [fence(note.code), note.code, fence(note.code)];
        return [head, ...code, note.body].join("\n");
      }),
  );
  return ["对当前改动的批注：", ...blocks].join("\n\n");
}
