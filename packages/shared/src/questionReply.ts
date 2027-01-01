export interface QuestionReplyEntry {
  question: string;
  answer: string;
}

/** Shared Markdown representation for history, handoff and recovered drafts. */
export function formatQuestionReplyText(entries: readonly QuestionReplyEntry[]): string {
  return entries
    .map(({ question, answer }) => {
      const lines = question.replace(/\r\n?/g, "\n").split("\n");
      if (lines.length > 1 && lines.at(-1) === "") lines.pop();
      const title = lines.map((line) => (line ? `> ${line}` : ">")).join("\n");
      return `${title}\n\n${answer}`;
    })
    .join("\n\n");
}

function unquoteTitle(block: string): string | null {
  if (block.includes("\r")) return null;
  const lines = block.split("\n");
  for (const [i, line] of lines.entries()) {
    if (line === ">") lines[i] = "";
    else if (line.startsWith("> ") && line.length > 2) lines[i] = line.slice(2);
    else return null;
  }
  const title = lines.join("\n");
  return title.trim() ? title : null;
}

/**
 * Only for messages with questionReply metadata. A single answer consumes the entire
 * remainder. For multiple questions, an extra quoted paragraph could be user text:
 * require the exact header count or leave the original message intact.
 */
export function parseQuestionReplyText(text: string, questionCount: number): QuestionReplyEntry[] | null {
  const entries: QuestionReplyEntry[] = [];
  let start = 0;
  let answerStart = 0;
  while (true) {
    const end = text.indexOf("\n\n", start);
    if (end < 0) break;
    const question = unquoteTitle(text.slice(start, end));
    if (question !== null) {
      if (entries.length >= questionCount) return null;
      if (entries.length) entries[entries.length - 1]!.answer = text.slice(answerStart, start - 2);
      entries.push({ question, answer: "" });
      answerStart = end + 2;
      if (questionCount === 1) break;
    } else if (start === 0) return null;
    // The first title is certain. A quote immediately following it (e.g. "> 10")
    // must be answer text, since otherwise the first answer would be empty.
    const next = text.indexOf("\n\n>", start === 0 ? answerStart : end);
    if (next < 0) break;
    start = next + 2;
  }
  if (!entries.length || entries.length !== questionCount) return null;
  entries[entries.length - 1]!.answer = text.slice(answerStart);
  return entries.every(({ answer }) => answer.trim()) ? entries : null;
}
