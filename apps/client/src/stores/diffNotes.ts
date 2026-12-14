// Notes on diff lines for the agent: drafts kept per conversation, in memory only, across the
// files of the "改动" Tab, until they are put into the composer or sent as a message. Pure (no NSH imports) so
// node:test can cover it.

/** One note: on lines of a file's diff, or (`start` null) on the file as a whole. */
export interface DiffNote {
  id: string;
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

/** New words for a note; emptied, it goes. */
export function editNote(drafts: NoteDrafts, threadId: string, id: string, body: string): NoteDrafts {
  const notes = notesOf(drafts, threadId);
  if (!notes.some((n) => n.id === id)) return drafts;
  if (body.trim() === "") return removeNote(drafts, threadId, id);
  return withNotes(
    drafts,
    threadId,
    notes.map((n) => (n.id === id ? { ...n, body: body.trim() } : n)),
  );
}

export function removeNote(drafts: NoteDrafts, threadId: string, id: string): NoteDrafts {
  const notes = notesOf(drafts, threadId);
  if (!notes.some((n) => n.id === id)) return drafts;
  return withNotes(
    drafts,
    threadId,
    notes.filter((n) => n.id !== id),
  );
}

/** Drops the conversation's drafts; with `ids`, only those (the ones a message took, not any written since). */
export function clearNotes(drafts: NoteDrafts, threadId: string, ids?: readonly string[]): NoteDrafts {
  if (!drafts.has(threadId)) return drafts;
  if (!ids) return withNotes(drafts, threadId, []);
  const gone = new Set(ids);
  return withNotes(
    drafts,
    threadId,
    notesOf(drafts, threadId).filter((n) => !gone.has(n.id)),
  );
}

/** Where a note is, as the message says it. */
export function noteLocation(note: DiffNote): string {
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
 * The notes as one Markdown message: each file and lines, the code they are on, then the note; by file, in the order
 * the files were first noted.
 */
export function notesMarkdown(notes: readonly DiffNote[]): string {
  const order: string[] = [];
  for (const note of notes) if (!order.includes(note.path)) order.push(note.path);
  const blocks = order.flatMap((path) =>
    notes
      .filter((n) => n.path === path)
      .map((note) => {
        const head = `${inlineCode(path)} ${noteLocation(note)}`;
        const code = note.code === null ? [] : [fence(note.code), note.code, fence(note.code)];
        return [head, ...code, note.body].join("\n");
      }),
  );
  return ["对当前改动的批注：", ...blocks].join("\n\n");
}
