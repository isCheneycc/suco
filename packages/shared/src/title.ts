// Conversation titles: until a small model names it, a conversation is called by the start of
// its first message.

/** Characters of the first message a default title keeps (the first 20). */
export const DEFAULT_TITLE_LENGTH = 20;
/** A generated title longer than this is cut. */
export const GENERATED_TITLE_MAX_LENGTH = 40;

const firstChars = (text: string, n: number) => [...text].slice(0, n).join("");

/**
 * The first message's first 20 characters, spaces and line breaks collapsed; a message with only attachments is
 * named after the first one. `""` when there is neither.
 */
export function defaultThreadTitle(text: string, attachmentNames: readonly string[]): string {
  const words = text.replace(/\s+/g, " ").trim();
  if (words !== "") return firstChars(words, DEFAULT_TITLE_LENGTH);
  return firstChars(attachmentNames[0]?.trim() ?? "", DEFAULT_TITLE_LENGTH);
}

/** A model's answer as a title: its first line, without quotes, a heading mark or a trailing full stop. */
export function cleanGeneratedTitle(answer: string): string {
  const line = answer.trim().split(/\r?\n/)[0] ?? "";
  const bare = line
    .replace(/^#+\s*/, "")
    // A label before the title: "Title:", "标题：", or the prompt's words echoed ("Chinese title, at most 20
    // characters:"). A title of its own may have a colon ("Fix title bar: focus loss", "修复标题栏：窗口失焦").
    .replace(/^(?:标题|title|[a-z]+ title,[^:：\n]{0,60})\s*[:：]\s*(?=\S)/i, "")
    .replace(/[。.]+$/, "")
    .replace(/^["'“‘「《]+|["'”’」》]+$/g, "")
    .replace(/[。.]+$/, "")
    .trim();
  return firstChars(bare, GENERATED_TITLE_MAX_LENGTH);
}

/** Suffix added to a fork's title from its source's when the user gave none. */
export const FORK_TITLE_SUFFIX = "（分叉）";

/**
 * The title of a fork the user left untitled: its source's with `FORK_TITLE_SUFFIX`, the source's cut (never inside
 * a character) so both fit `maxLength` UTF-16 units; `""` for an untitled source (named then as a new conversation).
 */
export function forkTitle(sourceTitle: string, maxLength = 200): string {
  const title = sourceTitle.trim();
  if (title === "") return "";
  const room = maxLength - FORK_TITLE_SUFFIX.length;
  let kept = "";
  for (const ch of title) {
    if (kept.length + ch.length > room) break;
    kept += ch;
  }
  return `${kept.trimEnd()}${FORK_TITLE_SUFFIX}`;
}
