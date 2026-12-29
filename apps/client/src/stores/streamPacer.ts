// Client-side adaptive presentation pacer for streaming assistant Markdown text.
// Pure TS (zero `nsh` imports) so `node:test` can verify burst smoothing, full Unicode grapheme safety,
// character-budget code-fence line batching, bounded catch-up, drag-selection pause, and authoritative snap.
import { scanMarkdownFences } from "@suco/shared";

export interface StreamPacerOptions {
  /** Target presentation lag window (ms) used to absorb upstream Provider burst jitter. */
  readonly targetLagMs: number;
  /** Upper bound on display lag (ms): arrival-deadline controller guarantees every char lands within this budget. */
  readonly maxLagMs: number;
  /** Minimum interval (ms) between commits (16ms matches Host `LIVE_FLUSH_MS` / 60Hz native display cadence). */
  readonly commitIntervalMs: number;
  /** Maximum catch-up duration (ms) allowed after plain prose completes with a remaining backlog. */
  readonly catchUpCeilingMs: number;
  /** Small trailing backlog (UTF-16 code units) snapped immediately upon unpaused completion. */
  readonly immediateSnapRemainder: number;
  /** Target character count for the immediate first readable slice (0ms wait on first delta). */
  readonly initialSliceChars: number;
  /** Brief wait budget (ms) inside an open code fence before flushing an unfinished partial code line. */
  readonly codeHalfLineWaitMs: number;
}

export const STREAM_PACER_DEFAULTS: StreamPacerOptions = {
  targetLagMs: 100,
  maxLagMs: 250,
  commitIntervalMs: 16,
  catchUpCeilingMs: 160,
  immediateSnapRemainder: 4,
  initialSliceChars: 4,
  codeHalfLineWaitMs: 140,
};

export interface StreamPacerStep {
  readonly text: string;
  readonly shownLen: number;
  readonly changed: boolean;
  /** True while buffered characters remain and the pacer is not paused (caller should keep scheduling rAF). */
  readonly active: boolean;
  readonly catchingUp: boolean;
  readonly lagMs: number;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Returns true if `text` contains any unpaired UTF-16 surrogate code unit (invalid UTF-8 for native bridge). */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 >= text.length || !isLowSurrogate(text.charCodeAt(i + 1))) return true;
      i++;
    } else if (isLowSurrogate(code)) {
      return true;
    }
  }
  return false;
}

function codePointAtIndex(text: string, index: number): { cp: number; size: number } {
  const first = text.charCodeAt(index);
  if (isHighSurrogate(first) && index + 1 < text.length) {
    const second = text.charCodeAt(index + 1);
    if (isLowSurrogate(second)) {
      return {
        cp: ((first - 0xd800) << 10) + (second - 0xdc00) + 0x10000,
        size: 2,
      };
    }
  }
  return { cp: first, size: 1 };
}

function prevCodePointAt(text: string, endIndex: number): { cp: number; start: number } {
  const last = text.charCodeAt(endIndex - 1);
  if (isLowSurrogate(last) && endIndex >= 2) {
    const prev = text.charCodeAt(endIndex - 2);
    if (isHighSurrogate(prev)) {
      return {
        cp: ((prev - 0xd800) << 10) + (last - 0xdc00) + 0x10000,
        start: endIndex - 2,
      };
    }
  }
  return { cp: last, start: endIndex - 1 };
}

// Covers ALL Unicode combining marks (`\p{Mark}` = Mn | Mc | Me, including Japanese dakuten U+3099/U+309A,
// Arabic harakat U+064E, Latin diacritics, Devanagari/Thai marks), plus variation selectors, keycap, skin tones, and tags.
// Supported natively by QuickJS (`unicode_general_category` + `unicode_prop` in NSH 0.11.1) and Node 24.
const UNICODE_MARK_RE = /^\p{Mark}$/u;

function isGraphemeExtend(cp: number): boolean {
  if (cp < 0x80) return false;
  if (
    cp === 0xfe0e ||
    cp === 0xfe0f ||
    cp === 0x200c ||
    cp === 0x20e3 ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff) ||
    (cp >= 0xe0020 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return true;
  }
  return UNICODE_MARK_RE.test(String.fromCodePoint(cp));
}

const isRegionalIndicator = (cp: number) => cp >= 0x1f1e6 && cp <= 0x1f1ff;
const ZWJ = 0x200d;

/**
 * Advances past one complete safe grapheme cluster starting at `index` without relying on `Intl.Segmenter`
 * (which QuickJS does not provide). Preserves surrogate pairs, all Unicode combining marks (`\p{Mark}`),
 * variation selectors, skin-tone modifiers, regional indicator flag pairs, and ZWJ emoji sequences.
 */
export function nextGraphemeBoundary(text: string, index: number): number {
  if (index >= text.length) return text.length;
  let pos = index;
  const first = codePointAtIndex(text, pos);
  pos += first.size;

  // Regional indicator flag pair (two consecutive RI code points).
  if (isRegionalIndicator(first.cp) && pos < text.length) {
    const second = codePointAtIndex(text, pos);
    if (isRegionalIndicator(second.cp)) pos += second.size;
  }

  while (pos < text.length) {
    const next = codePointAtIndex(text, pos);
    if (isGraphemeExtend(next.cp)) {
      pos += next.size;
      continue;
    }
    if (next.cp === ZWJ) {
      pos += next.size;
      if (pos < text.length) {
        const joined = codePointAtIndex(text, pos);
        pos += joined.size;
      }
      continue;
    }
    break;
  }
  return pos;
}

/**
 * Finds a guaranteed grapheme-boundary anchor at or before `index` in O(cluster length),
 * walking back past surrogates, combining marks, variation selectors, skin-tone modifiers,
 * ZWJ chains, and consecutive regional indicator runs.
 */
function findSafeClusterAnchor(text: string, index: number): number {
  let anchor = Math.max(0, Math.min(index, text.length));
  if (anchor === 0 || anchor === text.length) return anchor;

  if (isLowSurrogate(text.charCodeAt(anchor)) && isHighSurrogate(text.charCodeAt(anchor - 1))) {
    anchor--;
  }

  while (anchor > 0) {
    const cur = anchor < text.length ? codePointAtIndex(text, anchor).cp : -1;
    const prev = prevCodePointAt(text, anchor);
    if (
      isGraphemeExtend(cur) ||
      cur === ZWJ ||
      isGraphemeExtend(prev.cp) ||
      prev.cp === ZWJ ||
      isRegionalIndicator(prev.cp)
    ) {
      anchor = prev.start;
      continue;
    }
    break;
  }
  return anchor;
}

/**
 * Aligns an arbitrary UTF-16 offset `index` to a valid grapheme boundary in `text`.
 * - `"forward"` (default): returns the smallest grapheme boundary `>= index`.
 * - `"backward"`: returns the largest grapheme boundary `<= index`.
 */
export function alignGraphemeBoundary(
  text: string,
  index: number,
  direction: "forward" | "backward" = "forward",
): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;

  let pos = findSafeClusterAnchor(text, index);
  let prev = pos;
  while (pos < index) {
    prev = pos;
    const next = nextGraphemeBoundary(text, pos);
    if (next <= pos) break;
    pos = next;
  }
  return direction === "backward" && pos > index ? prev : pos;
}

/** Advances `fromIdx` by at least `desiredUnits` UTF-16 code units, snapping cleanly to a grapheme boundary. */
export function stepGraphemeSafe(text: string, fromIdx: number, desiredUnits: number): number {
  if (fromIdx >= text.length) return text.length;
  const start = alignGraphemeBoundary(text, fromIdx, "backward");
  const target = Math.min(text.length, start + Math.max(1, desiredUnits));
  let pos = start;
  while (pos < target) {
    const next = nextGraphemeBoundary(text, pos);
    if (next <= pos) break;
    pos = next;
  }
  return pos;
}

const ASCII_WORD_RE = /[A-Za-z0-9_-]/;
const ATTACH_PUNCT_RE = /[，。、；：！？,.;:!?）)》」』”’]/;

export interface FenceScanState {
  cursor: number;
  openChar: string | null;
  openLen: number;
}

export function createFenceScanState(): FenceScanState {
  return { cursor: 0, openChar: null, openLen: 0 };
}

function parseFenceLine(
  text: string,
  lineStart: number,
  lineEnd: number,
): { char: string; count: number; info: string } | null {
  let i = lineStart;
  let spaces = 0;
  while (i < lineEnd && text[i] === " " && spaces < 4) {
    i++;
    spaces++;
  }
  if (spaces >= 4 || i >= lineEnd) return null;
  const ch = text[i]!;
  if (ch !== "`" && ch !== "~") return null;
  let count = 0;
  while (i + count < lineEnd && text[i + count] === ch) count++;
  if (count < 3) return null;
  return { char: ch, count, info: text.slice(i + count, lineEnd) };
}

function isClosingFenceLine(
  text: string,
  lineStart: number,
  lineEnd: number,
  openChar: string,
  openLen: number,
): boolean {
  const fence = parseFenceLine(text, lineStart, lineEnd);
  return fence !== null && fence.char === openChar && fence.count >= openLen && fence.info.trim() === "";
}

/**
 * Incrementally advances fenced-code-block open/close tracking up to complete lines ending at or before `uptoIdx`.
 * Amortized O(delta) across streaming updates (no O(N^2) rescanning from index 0).
 */
export function advanceFenceScan(state: FenceScanState, text: string, uptoIdx: number): FenceScanState {
  const limit = Math.min(uptoIdx, text.length);
  if (limit < state.cursor) {
    state.cursor = 0;
    state.openChar = null;
    state.openLen = 0;
  }
  let lineStart = state.cursor;
  while (lineStart < limit) {
    const nl = text.indexOf("\n", lineStart);
    if (nl === -1 || nl >= limit) break;
    const fence = parseFenceLine(text, lineStart, nl);
    if (fence) {
      if (state.openChar === null) {
        if (fence.char !== "`" || !fence.info.includes("`")) {
          state.openChar = fence.char;
          state.openLen = fence.count;
        }
      } else if (fence.char === state.openChar && fence.count >= state.openLen && fence.info.trim() === "") {
        state.openChar = null;
        state.openLen = 0;
      }
    }
    lineStart = nl + 1;
  }
  state.cursor = lineStart;
  return state;
}

/**
 * Checks whether `text.slice(0, uptoIdx)` currently sits inside an unclosed fenced code block
 * (lines beginning with 0–3 spaces followed by 3+ backticks or tildes).
 */
export function isInsideOpenCodeFence(text: string, uptoIdx: number): boolean {
  const state = advanceFenceScan(createFenceScanState(), text, uptoIdx);
  if (state.openChar !== null) return true;
  const limit = Math.min(uptoIdx, text.length);
  if (state.cursor < limit) {
    const fence = parseFenceLine(text, state.cursor, limit);
    if (fence && (fence.char !== "`" || !fence.info.includes("`"))) return true;
  }
  return false;
}

/**
 * Checks whether Markdown text contains any fenced block (including inside blockquotes or lists)
 * by reusing Suco's shared CommonMark fence scanner (`@suco/shared`).
 */
export function hasMarkdownFence(text: string): boolean {
  if (!text.includes("```") && !text.includes("~~~")) return false;
  return scanMarkdownFences(text).some((seg) => seg.kind === "fence");
}

function avoidBreakingArrivedToken(target: string, start: number, end: number): number {
  if (end >= target.length) return target.length;
  const prev = target[end - 1];
  const next = target[end];
  if ((prev === "*" && next === "*") || (prev === "~" && next === "~")) {
    return end + 1;
  }
  const scanStart = Math.max(start, end - 36);
  const windowText = target.slice(scanStart, end);
  const lastOpenBracket = windowText.lastIndexOf("[");
  if (lastOpenBracket !== -1 && windowText.indexOf(")", lastOpenBracket) === -1) {
    const closeParen = target.indexOf(")", end);
    if (closeParen !== -1 && closeParen - (scanStart + lastOpenBracket) <= 72) {
      const newlineBeforeClose = target.indexOf("\n", scanStart + lastOpenBracket);
      if (newlineBeforeClose === -1 || newlineBeforeClose > closeParen) {
        return closeParen + 1;
      }
    }
  }
  return end;
}

/** Finds the start index of the first opening fence line strictly within `(start, end]`, if any. */
function findOpeningFenceBetween(target: string, start: number, end: number): number {
  const limit = Math.min(end, target.length);
  const firstNl = target.indexOf("\n", start);
  if (firstNl === -1) return -1;
  let lineStart = firstNl + 1;
  while (lineStart < limit) {
    let lineEnd = target.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = target.length;
    const fence = parseFenceLine(target, lineStart, lineEnd);
    if (fence && (fence.char !== "`" || !fence.info.includes("`"))) {
      return lineStart;
    }
    if (lineEnd >= limit) break;
    lineStart = lineEnd + 1;
  }
  return -1;
}

export interface AdvancePacerOptions {
  /** Precomputed fence scan state at `shownLen` (avoids rescanning from index 0). */
  readonly fenceState?: Readonly<FenceScanState>;
  /** When false inside an open code fence without a newline yet, holds the partial line briefly. */
  readonly allowPartialCodeLine?: boolean;
}

/**
 * Computes the next safe display end index:
 * - Inside fenced code blocks: consumes complete lines up to `desiredChars` character budget (always taking
 *   at least one complete line if available), stops immediately at a closing fence line so trailing prose
 *   never bypasses pacing, and independently honors `allowPartialCodeLine` for any unfinished trailing half-line.
 * - In prose: advances on full Unicode grapheme clusters, finishes short ASCII words (+7 chars),
 *   attaches trailing punctuation, stops cleanly before opening fences, and preserves arrived links / `**`.
 */
export function advancePacerIndex(
  target: string,
  shownLen: number,
  desiredChars: number,
  options?: AdvancePacerOptions,
): number {
  if (shownLen >= target.length) return target.length;

  const atLineStart = shownLen === 0 || target[shownLen - 1] === "\n";
  const allowPartialCodeLine = options?.allowPartialCodeLine ?? true;
  const fence = options?.fenceState ?? advanceFenceScan(createFenceScanState(), target, shownLen);
  const openChar = fence.openChar;
  const openLen = fence.openLen;

  // Reveal opening fence line whole when starting a new fenced code block.
  if (openChar === null && atLineStart) {
    const nl = target.indexOf("\n", shownLen);
    const lineEnd = nl === -1 ? target.length : nl;
    const opened = parseFenceLine(target, shownLen, lineEnd);
    if (opened && (opened.char !== "`" || !opened.info.includes("`"))) {
      if (nl !== -1) return nl + 1;
      return allowPartialCodeLine ? target.length : shownLen;
    }
  }

  if (openChar !== null) {
    let idx = shownLen;
    let tookFullLine = false;
    while (idx < target.length) {
      const nl = target.indexOf("\n", idx);
      if (nl === -1) {
        // Never leak an unfinished trailing half-line in the same commit as earlier complete lines;
        // if no complete line existed, wait unless `allowPartialCodeLine` is enabled (completing or timeout).
        if (tookFullLine) return idx;
        return allowPartialCodeLine ? alignGraphemeBoundary(target, target.length, "forward") : shownLen;
      }
      const lineStart = idx;
      idx = nl + 1;
      tookFullLine = true;
      // Stop immediately after a closing fence line so subsequent prose enters normal prose pacing.
      if (isClosingFenceLine(target, lineStart, nl, openChar, openLen)) {
        return idx;
      }
      if (idx - shownLen >= desiredChars) {
        return idx;
      }
    }
    return idx;
  }

  let end = stepGraphemeSafe(target, shownLen, desiredChars);
  // Finish short ASCII words/identifiers (up to +7 chars) so English tokens don't break awkwardly.
  if (end < target.length && ASCII_WORD_RE.test(target[end - 1]!) && ASCII_WORD_RE.test(target[end]!)) {
    let scan = end;
    while (scan < target.length && scan - end < 7 && ASCII_WORD_RE.test(target[scan]!)) scan++;
    if (scan === target.length || !ASCII_WORD_RE.test(target[scan]!)) {
      end = scan;
    }
  }
  end = alignGraphemeBoundary(target, end, "forward");

  if (end < target.length && ATTACH_PUNCT_RE.test(target[end]!)) {
    end = nextGraphemeBoundary(target, end);
  }
  end = avoidBreakingArrivedToken(target, shownLen, end);
  end = alignGraphemeBoundary(target, end, "forward");

  const fenceStart = findOpeningFenceBetween(target, shownLen, end);
  if (fenceStart > shownLen) {
    return fenceStart;
  }

  return Math.min(target.length, end);
}

interface ArrivalSample {
  readonly len: number;
  readonly t: number;
}

/**
 * Stateful per-message adaptive stream pacer.
 * Starts with `initialText` already displayed (`shownLen === initialText.length`) so cold mounts,
 * session switches, reconnect snapshots, or cell recycling never replay existing text from zero.
 */
export class StreamPacer {
  readonly #options: StreamPacerOptions;
  #target: string;
  #shownLen: number;
  #emaCharsPerSec = 58;
  #lastArrivalMs = 0;
  #lastCommitMs = 0;
  #completingAtMs: number | null = null;
  #paused = false;
  #arrivals: ArrivalSample[] = [];
  #fence = createFenceScanState();

  constructor(initialText = "", options: Partial<StreamPacerOptions> = {}) {
    this.#options = { ...STREAM_PACER_DEFAULTS, ...options };
    this.#target = initialText;
    this.#shownLen = initialText.length;
    if (initialText.length > 0) {
      advanceFenceScan(this.#fence, initialText, initialText.length);
    }
  }

  get target(): string {
    return this.#target;
  }

  get shownLen(): number {
    return this.#shownLen;
  }

  get shownText(): string {
    return this.#shownLen >= this.#target.length ? this.#target : this.#target.slice(0, this.#shownLen);
  }

  get backlog(): number {
    return Math.max(0, this.#target.length - this.#shownLen);
  }

  get catchingUp(): boolean {
    return this.#completingAtMs !== null && this.backlog > 0;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /** Resets the pacer cleanly when reused for a new message identity or live baseline (`shownLen === initialText.length`). */
  reset(initialText = ""): void {
    this.#target = initialText;
    this.#shownLen = initialText.length;
    this.#emaCharsPerSec = 58;
    this.#lastArrivalMs = 0;
    this.#lastCommitMs = 0;
    this.#completingAtMs = null;
    this.#paused = false;
    this.#arrivals = [];
    this.#fence = createFenceScanState();
    if (initialText.length > 0) {
      advanceFenceScan(this.#fence, initialText, initialText.length);
    }
  }

  /** Pauses or resumes paced advancement (e.g. while user drags a text selection) without snapping. */
  setPaused(paused: boolean, nowMs?: number): void {
    if (this.#paused === paused) return;
    this.#paused = paused;
    if (!paused && nowMs !== undefined) {
      this.#lastCommitMs = nowMs;
      if (this.#completingAtMs !== null) {
        this.#completingAtMs = nowMs;
      }
    }
  }

  /** Immediately exposes all arrived text and clears completion/backlog state. */
  snap(): StreamPacerStep {
    const changed = this.#shownLen !== this.#target.length;
    this.#shownLen = this.#target.length;
    this.#completingAtMs = null;
    this.#arrivals = [];
    advanceFenceScan(this.#fence, this.#target, this.#shownLen);
    return {
      text: this.#target,
      shownLen: this.#shownLen,
      changed,
      active: false,
      catchingUp: false,
      lagMs: 0,
    };
  }

  /**
   * Updates the authoritative target text. Non-prefix authoritative edits snap immediately.
   * When backlog resumes from zero after an idle pause, resets `#lastCommitMs = nowMs` so idle silence
   * is never accumulated into a giant first-frame step.
   */
  setTarget(nextText: string, nowMs: number): StreamPacerStep {
    if (nextText === this.#target) {
      return {
        text: this.shownText,
        shownLen: this.#shownLen,
        changed: false,
        active: this.backlog > 0 && !this.#paused,
        catchingUp: this.catchingUp,
        lagMs: this.#computeLag(nowMs),
      };
    }

    const prevTarget = this.#target;
    const prevBacklog = this.backlog;
    const isAppend = nextText.length >= prevTarget.length && nextText.startsWith(prevTarget);
    if (!isAppend) {
      this.#target = nextText;
      this.#shownLen = nextText.length;
      this.#completingAtMs = null;
      this.#arrivals = [];
      this.#lastArrivalMs = nowMs;
      this.#lastCommitMs = nowMs;
      this.#fence = createFenceScanState();
      advanceFenceScan(this.#fence, nextText, this.#shownLen);
      return {
        text: nextText,
        shownLen: this.#shownLen,
        changed: true,
        active: false,
        catchingUp: false,
        lagMs: 0,
      };
    }

    const added = nextText.length - prevTarget.length;
    this.#target = nextText;
    if (added > 0) {
      if (this.#lastArrivalMs > 0) {
        const dtSec = Math.max(0.016, (nowMs - this.#lastArrivalMs) / 1000);
        const instRate = Math.min(720, added / dtSec);
        this.#emaCharsPerSec = this.#emaCharsPerSec * 0.7 + instRate * 0.3;
      }
      this.#lastArrivalMs = nowMs;
      this.#arrivals.push({ len: nextText.length, t: nowMs });
      if (this.#arrivals.length > 64) this.#arrivals.shift();
      // M3: when waking from an idle pause (0 backlog), re-anchor the commit clock to `nowMs`
      // so idle time never inflates the first step of a post-pause burst.
      if (prevBacklog === 0) {
        this.#lastCommitMs = nowMs;
      }
    }

    // First readable slice emerges immediately with 0ms artificial wait.
    if (prevTarget.length === 0 && nextText.length > 0 && !this.#paused) {
      const firstEnd = advancePacerIndex(nextText, 0, this.#options.initialSliceChars, {
        fenceState: this.#fence,
        allowPartialCodeLine: false,
      });
      this.#shownLen = firstEnd;
      advanceFenceScan(this.#fence, this.#target, this.#shownLen);
      this.#lastCommitMs = nowMs;
      this.#pruneArrivals();
      return {
        text: this.shownText,
        shownLen: this.#shownLen,
        changed: firstEnd > 0,
        active: this.backlog > 0,
        catchingUp: this.catchingUp,
        lagMs: this.#computeLag(nowMs),
      };
    }

    return {
      text: this.shownText,
      shownLen: this.#shownLen,
      changed: false,
      active: this.backlog > 0 && !this.#paused,
      catchingUp: this.catchingUp,
      lagMs: this.#computeLag(nowMs),
    };
  }

  /**
   * Begins bounded catch-up when plain prose finishes streaming.
   * Respects drag-selection pause (`#paused`): never mutates text while the user is dragging a selection.
   * Snaps immediately when unpaused and the remaining backlog is tiny (`<= immediateSnapRemainder`).
   */
  markCompleting(nowMs: number): StreamPacerStep {
    if (this.#completingAtMs === null) {
      this.#completingAtMs = nowMs;
    }
    if (this.#paused) {
      return {
        text: this.shownText,
        shownLen: this.#shownLen,
        changed: false,
        active: false,
        catchingUp: this.backlog > 0,
        lagMs: this.#computeLag(nowMs),
      };
    }
    if (this.backlog <= this.#options.immediateSnapRemainder) {
      return this.snap();
    }
    return {
      text: this.shownText,
      shownLen: this.#shownLen,
      changed: false,
      active: this.backlog > 0,
      catchingUp: true,
      lagMs: this.#computeLag(nowMs),
    };
  }

  /** Advances the display cursor for frame timestamp `nowMs`. */
  step(nowMs: number): StreamPacerStep {
    const backlog = this.backlog;
    if (backlog <= 0) {
      this.#completingAtMs = null;
      this.#arrivals = [];
      return {
        text: this.#target,
        shownLen: this.#shownLen,
        changed: false,
        active: false,
        catchingUp: false,
        lagMs: 0,
      };
    }
    if (this.#paused) {
      return {
        text: this.shownText,
        shownLen: this.#shownLen,
        changed: false,
        active: false,
        catchingUp: this.#completingAtMs !== null,
        lagMs: this.#computeLag(nowMs),
      };
    }

    const sinceCommit = this.#lastCommitMs > 0 ? nowMs - this.#lastCommitMs : this.#options.commitIntervalMs;
    if (sinceCommit < this.#options.commitIntervalMs) {
      return {
        text: this.shownText,
        shownLen: this.#shownLen,
        changed: false,
        active: true,
        catchingUp: this.#completingAtMs !== null,
        lagMs: this.#computeLag(nowMs),
      };
    }

    const dtSec = Math.min(0.05, Math.max(0.012, sinceCommit / 1000));
    const lagMs = this.#computeLag(nowMs);

    // Arrival-deadline continuous rate controller:
    // - `hardRate`: spreads any burst evenly across the remaining `maxLagMs` budget so every character
    //   lands strictly within `maxLagMs` with zero sudden cliff at the threshold.
    // - `softRate` (capped by comfortable reading flow): targets `targetLagMs` for steady normal streams.
    let hardRate = 0;
    let softRate = 0;
    for (const sample of this.#arrivals) {
      const need = sample.len - this.#shownLen;
      if (need <= 0) continue;
      const hardRemain = Math.max(dtSec, (sample.t + this.#options.maxLagMs - nowMs) / 1000);
      const softRemain = Math.max(dtSec, (sample.t + this.#options.targetLagMs - nowMs) / 1000);
      hardRate = Math.max(hardRate, need / hardRemain);
      softRate = Math.max(softRate, need / softRemain);
    }
    const comfortCap = Math.max(52, Math.min(180, this.#emaCharsPerSec * 1.15));
    let desiredRate = Math.max(hardRate, Math.min(comfortCap, softRate));
    if (desiredRate <= 0) {
      desiredRate = Math.max(48, backlog / (this.#options.targetLagMs / 1000));
    }

    const completing = this.#completingAtMs !== null;
    if (completing) {
      const elapsed = nowMs - this.#completingAtMs!;
      if (elapsed >= this.#options.catchUpCeilingMs) {
        return this.snap();
      }
      const remainSec = Math.max(dtSec, (this.#options.catchUpCeilingMs - elapsed) / 1000);
      desiredRate = Math.max(desiredRate, backlog / remainSec);
    }

    advanceFenceScan(this.#fence, this.#target, this.#shownLen);
    const allowPartialCodeLine = completing || lagMs >= this.#options.codeHalfLineWaitMs;
    const desiredChars = Math.max(1, Math.ceil(desiredRate * dtSec));
    const nextShown = advancePacerIndex(this.#target, this.#shownLen, desiredChars, {
      fenceState: this.#fence,
      allowPartialCodeLine,
    });
    const changed = nextShown !== this.#shownLen;
    this.#shownLen = nextShown;
    if (changed) {
      advanceFenceScan(this.#fence, this.#target, this.#shownLen);
    }
    this.#lastCommitMs = nowMs;
    this.#pruneArrivals();

    if (this.backlog <= 0) {
      this.#completingAtMs = null;
      this.#arrivals = [];
    }

    return {
      text: this.shownText,
      shownLen: this.#shownLen,
      changed,
      active: this.backlog > 0,
      catchingUp: this.#completingAtMs !== null && this.backlog > 0,
      lagMs: this.#computeLag(nowMs),
    };
  }

  #pruneArrivals(): void {
    while (this.#arrivals.length > 0 && this.#arrivals[0]!.len <= this.#shownLen) {
      this.#arrivals.shift();
    }
  }

  #computeLag(nowMs: number): number {
    if (this.backlog <= 0) return 0;
    const oldest = this.#arrivals[0];
    return oldest ? Math.max(0, Math.round(nowMs - oldest.t)) : 0;
  }
}
