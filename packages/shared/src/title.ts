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

/** Supported locales for default fork title generation (defaults to `"zh-CN"`). */
export type ForkTitleLocale = "zh-CN" | "en";

/** Suffix added to a fork's title from its source's when the user gave none (zh-CN). */
export const FORK_TITLE_SUFFIX = "（分叉）";
/** Suffix added to a fork's title from its source's when the user gave none (en). */
export const FORK_TITLE_SUFFIX_EN = " (Fork)";

const TRAILING_FORK_SUFFIX = /(?:\s*（分叉）|\s+\(Fork\))+$/i;
const SOLE_FORK_SUFFIX = /^(?:（分叉）|\(Fork\))(?:\s*(?:（分叉）|\(Fork\)))*$/i;

export function forkTitleSuffix(locale?: ForkTitleLocale): string {
  return locale === "en" ? FORK_TITLE_SUFFIX_EN : FORK_TITLE_SUFFIX;
}

function sliceCodePoints(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  let kept = "";
  for (const ch of text) {
    if (kept.length + ch.length > maxLength) break;
    kept += ch;
  }
  return kept;
}

/**
 * The title of a fork the user left untitled: its source's with the creation locale's fork suffix
 * (`（分叉）` or ` (Fork)`), stripping any existing trailing fork suffix to prevent stacking (including after
 * truncation), and cutting the source (never inside a character) so both fit `maxLength` UTF-16 units; `""` for an
 * untitled source.
 */
export function forkTitle(sourceTitle: string, maxLength = 200, locale?: ForkTitleLocale): string {
  if (maxLength <= 0) return "";
  const title = sourceTitle.trim();
  if (title === "") return "";
  if (SOLE_FORK_SUFFIX.test(title)) return sliceCodePoints(title, maxLength);
  const stripped = title.replace(TRAILING_FORK_SUFFIX, "").trimEnd();
  if (stripped === "") return sliceCodePoints(title, maxLength);
  const suffix = forkTitleSuffix(locale);
  const room = maxLength - suffix.length;
  if (room <= 0) return sliceCodePoints(title, maxLength);
  const cut = sliceCodePoints(stripped, room).trimEnd();
  if (cut === "" || SOLE_FORK_SUFFIX.test(cut)) return cut || sliceCodePoints(title, maxLength);
  const normalized = cut.replace(TRAILING_FORK_SUFFIX, "").trimEnd();
  if (normalized === "") return cut;
  return `${normalized}${suffix}`;
}
