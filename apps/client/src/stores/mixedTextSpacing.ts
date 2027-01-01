// Pure visual spacing detection for adjacent Han (Chinese) and Latin/digit boundaries.
// Never mutates or inserts characters into text: callers apply `MIXED_SPACING_CLASS`
// strictly as a presentation-layer style over each returned left-character UTF-16 range.

/** Apple-style 0.125em tracking (1.75pt at 14pt) applied to the character before a mixed-script boundary. */
export const MIXED_SPACING_CLASS = "tracking-[0.125em]";

/** Half-open UTF-16 interval `[from, to)` of characters requiring extra trailing kerning. */
export interface MixedSpacingRange {
  from: number;
  to: number;
}

const OTHER = 0;
const HAN = 1;
const LATIN_OR_DIGIT = 2;

const HAN_CHAR = /^\p{Script=Han}$/u;
const LATIN_LETTER = /^(?=\p{Script=Latin})\p{L}$/u;
const COMBINING_MARK = /^\p{M}$/u;

// A slash alone may separate words (CPU/GPU). Skip explicit paths and URLs, including
// mixed-script segments, plus filenames ending in an extension. Stop at prose delimiters.
const TOKEN = /[^\s\uFFFC`<>"'()[\]{}，。！？、；：“”‘’（）【】《》]+/gu;
const PATH_PREFIX = /https?:\/\/|file:\/\/|(?:~|\.\.?)\/|[a-z]:\\|^\/(?=[^/])|^[\w.@+-]+\/(?=[^/])/i;
const FILE_SUFFIX = /[^.\s]\.[a-z][a-z0-9]{0,9}(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/i;

function pathStart(token: string): number {
  if (token.includes("/") || token.includes("\\")) {
    const path = PATH_PREFIX.exec(token);
    if (path) return path.index;
  }
  // A filename ending an unspaced sentence is ambiguous. Keep the preceding prose,
  // including the Han/Latin boundary in "更新Node.js", visible to the scanner.
  if (FILE_SUFFIX.test(token)) {
    const name = /(?<![\w@+-])[\w@+-]+$/.exec(token.slice(0, token.lastIndexOf(".")));
    if (!name || name.index === 0) return 0;
    return name.index + 1;
  }
  return -1;
}

function classifyBase(text: string, start: number, end: number, cp: number): number {
  if (cp <= 0x7a) {
    return (cp >= 0x61 && cp <= 0x7a) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x30 && cp <= 0x39)
      ? LATIN_OR_DIGIT
      : OTHER;
  }
  if (cp >= 0x4e00 && cp <= 0x9fff) return HAN;
  if (cp < 0x00c0 || (cp >= 0xff00 && cp <= 0xffef)) return OTHER;
  const ch = text.slice(start, end);
  if (cp >= 0x2e80 && HAN_CHAR.test(ch)) return HAN;
  return LATIN_LETTER.test(ch) ? LATIN_OR_DIGIT : OTHER;
}

function isTrailingMark(cp: number, ch: string): boolean {
  if ((cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) return true;
  return COMBINING_MARK.test(ch);
}

function scanSegment(text: string, from: number, to: number, ranges: MixedSpacingRange[]): void {
  if (to - from < 2) return;
  let prevKind = OTHER;
  let prevStart = from;

  for (let start = from; start < to;) {
    const cp = text.codePointAt(start)!;
    let end = start + (cp > 0xffff ? 2 : 1);
    let kind = classifyBase(text, start, end, cp);

    while (end < to) {
      const nextCode = text.charCodeAt(end);
      if (nextCode < 0x0300 || (nextCode >= 0x4e00 && nextCode <= 0x9fff)) break;
      const nextCp = text.codePointAt(end)!;
      const nextEnd = end + (nextCp > 0xffff ? 2 : 1);
      if (!isTrailingMark(nextCp, text.slice(end, nextEnd))) break;
      if (nextCp === 0x20e3) kind = OTHER; // keycap emoji (e.g. 1️⃣) is not a digit
      end = nextEnd;
    }

    if ((prevKind === HAN && kind === LATIN_OR_DIGIT) || (prevKind === LATIN_OR_DIGIT && kind === HAN)) {
      const last = ranges.at(-1);
      if (last?.to === prevStart) last.to = start;
      else ranges.push({ from: prevStart, to: start });
    }
    prevKind = kind;
    prevStart = start;
    start = end;
  }
}

/**
 * Returns ordered, non-overlapping UTF-16 half-open ranges covering the characters immediately to the left
 * of an adjacent Han ↔ Latin/digit boundary in `text`, excluding URLs and file paths.
 *
 * Existing spaces, punctuation, fullwidth Latin/digits, emoji (including keycap emoji like `1️⃣`), and
 * other scripts are never spaced. Surrogate pairs and trailing combining marks / variation selectors stay
 * grouped with their base character so returned ranges never split a UTF-16 pair or cluster.
 */
export function mixedSpacingRanges(text: string): MixedSpacingRange[] {
  const len = text.length;
  if (len < 2) return [];
  const ranges: MixedSpacingRange[] = [];
  if (!text.includes(".") && !text.includes("/") && !text.includes("\\")) {
    scanSegment(text, 0, len, ranges);
    return ranges;
  }
  let cursor = 0;
  for (const match of text.matchAll(TOKEN)) {
    const token = match[0];
    const path = pathStart(token);
    if (path === -1) continue;
    const start = match.index + path;
    if (start > cursor) scanSegment(text, cursor, start, ranges);
    cursor = match.index + token.length;
  }
  if (cursor < len) scanSegment(text, cursor, len, ranges);
  return ranges;
}
