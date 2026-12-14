/** U+2060 WORD JOINER: invisible, and no line may break at it. */
const JOINER = "\u2060";
const HAN = /^\p{Script=Han}$/u;

/**
 * Chinese `text` with its last two characters joined, so a wrapped line never ends with one character alone on the
 * next (Chinese breaks between any two characters). Trailing punctuation stays with them, as line breaking keeps it
 * with the character before. Anything else is left as it is: Latin text breaks between words, and a provider's raw
 * message may end in a sequence that must stay whole (an emoji with modifiers).
 */
export function noOrphan(text: string): string {
  const chars = Array.from(text);
  let end = chars.length;
  while (end > 0 && /^\p{P}$/u.test(chars[end - 1]!)) end--;
  if (end < 3 || !HAN.test(chars[end - 1]!) || !HAN.test(chars[end - 2]!)) return text;
  return [...chars.slice(0, end - 1), JOINER, ...chars.slice(end - 1)].join("");
}
