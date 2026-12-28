// O(N) CommonMark fence scanner, deterministic OpenUI content fingerprints, and shared native UI
// candidate / structured block eligibility rules.
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation (QuickJS-safe).

import {
  MAX_MARKDOWN_CONTAINER_DEPTH,
  OPENUI_FENCE_LANGUAGE,
  OPENUI_FORMAT_VERSION,
  SUPPORTED_BLOCK_TYPE,
  SUPPORTED_BLOCK_VERSION,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_FENCE_LANGUAGE,
  type MarkdownFenceSegment,
  type NativeUiCandidateFence,
  type OpenUiFenceVersionStatus,
  type UiContentBlockEnvelopeLike,
} from "./types.ts";

// ---------- Shared O(N) CommonMark fence scanner & assistant initial visible search projection (M5/M6/M8) ----------

type ContainerFrame = { kind: "quote" } | { kind: "list"; indent: number };

type RawBlockSpec =
  | { readonly kind: "html_comment" }
  | { readonly kind: "html_raw_tag" }
  | { readonly kind: "html_pi" }
  | { readonly kind: "html_decl" }
  | { readonly kind: "html_cdata" }
  | { readonly kind: "math_flow"; readonly fenceLen: number };

interface OpenRawBlock {
  readonly depth: number;
  readonly spec: RawBlockSpec;
}

interface OpenFence {
  depth: number;
  openerEnd: number;
  openerTerminated: boolean;
  fenceChar: "`" | "~";
  fenceLen: number;
  fenceIndent: number;
  language: string | undefined;
  info: string;
  rawLines: string[];
  body: string[];
}

/** Zero-allocation cursor tracking logical offset, tab-expanded column, and split-tab virtual spaces within a line. */
interface LineCursor {
  idx: number;
  col: number;
  pendingSpaces: number;
}

function advanceSpaces(line: string, cur: LineCursor, maxCols: number): number {
  let consumed = 0;
  if (cur.pendingSpaces > 0) {
    const take = Math.min(cur.pendingSpaces, maxCols);
    cur.pendingSpaces -= take;
    cur.col += take;
    consumed += take;
  }
  const len = line.length;
  while (cur.idx < len && consumed < maxCols) {
    const ch = line.charCodeAt(cur.idx);
    if (ch === 0x20) {
      cur.idx += 1;
      cur.col += 1;
      consumed += 1;
    } else if (ch === 0x09) {
      const tabWidth = 4 - (cur.col % 4);
      if (consumed + tabWidth > maxCols) {
        const take = maxCols - consumed;
        cur.idx += 1;
        cur.col += take;
        cur.pendingSpaces = tabWidth - take;
        consumed = maxCols;
        break;
      }
      cur.idx += 1;
      cur.col += tabWidth;
      consumed += tabWidth;
    } else {
      break;
    }
  }
  return consumed;
}

function isBlankFromCursor(line: string, cur: LineCursor): boolean {
  for (let i = cur.idx; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09) return false;
  }
  return true;
}

function hasLeadingSpaceAt(line: string, cur: LineCursor): boolean {
  if (cur.pendingSpaces > 0) return true;
  if (cur.idx >= line.length) return false;
  const c = line.charCodeAt(cur.idx);
  return c === 0x20 || c === 0x09;
}

function materializeFromCursor(line: string, cur: LineCursor): string {
  if (cur.pendingSpaces === 0) return cur.idx === 0 ? line : line.slice(cur.idx);
  return " ".repeat(cur.pendingSpaces) + line.slice(cur.idx);
}

function tryConsumeQuoteMarker(line: string, cur: LineCursor): boolean {
  const savedIdx = cur.idx;
  const savedCol = cur.col;
  const savedPending = cur.pendingSpaces;

  advanceSpaces(line, cur, 3);
  if (cur.pendingSpaces === 0 && cur.idx < line.length && line.charCodeAt(cur.idx) === 0x3e /* '>' */) {
    cur.idx += 1;
    cur.col += 1;
    if (cur.idx < line.length) {
      const next = line.charCodeAt(cur.idx);
      if (next === 0x20) {
        cur.idx += 1;
        cur.col += 1;
      } else if (next === 0x09) {
        const tabWidth = 4 - (cur.col % 4);
        cur.idx += 1;
        cur.col += 1;
        cur.pendingSpaces = Math.max(0, tabWidth - 1);
      }
    }
    return true;
  }

  cur.idx = savedIdx;
  cur.col = savedCol;
  cur.pendingSpaces = savedPending;
  return false;
}

/**
 * O(1)-amortized thematic break check for `-`, `*`, `_`: caches the earliest disqualifying index
 * per marker character on the current line so nested list checks never re-scan the tail O(N) times.
 */
interface ThematicBreakCache {
  dashDisqualifier: number;
  starDisqualifier: number;
  underscoreDisqualifier: number;
}

function isThematicBreakAt(line: string, startIdx: number, cache: ThematicBreakCache): boolean {
  if (startIdx >= line.length) return false;
  const marker = line.charCodeAt(startIdx);
  if (marker !== 0x2d /* - */ && marker !== 0x2a /* * */ && marker !== 0x5f /* _ */) return false;

  const cachedDisq =
    marker === 0x2d ? cache.dashDisqualifier : marker === 0x2a ? cache.starDisqualifier : cache.underscoreDisqualifier;
  if (cachedDisq >= startIdx) return false;

  let count = 0;
  for (let i = startIdx; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === marker) {
      count += 1;
    } else if (c !== 0x20 && c !== 0x09) {
      if (marker === 0x2d) cache.dashDisqualifier = i;
      else if (marker === 0x2a) cache.starDisqualifier = i;
      else cache.underscoreDisqualifier = i;
      return false;
    }
  }
  return count >= 3;
}

function tryConsumeListMarker(
  line: string,
  cur: LineCursor,
  tbCache: ThematicBreakCache,
): { readonly indent: number } | null {
  const savedIdx = cur.idx;
  const savedCol = cur.col;
  const savedPending = cur.pendingSpaces;

  const leadConsumed = advanceSpaces(line, cur, 3);
  if (hasLeadingSpaceAt(line, cur) || cur.idx >= line.length) {
    cur.idx = savedIdx;
    cur.col = savedCol;
    cur.pendingSpaces = savedPending;
    return null;
  }

  const markerStartIdx = cur.idx;
  const ch = line.charCodeAt(markerStartIdx);
  let markerLen = 0;

  if (ch === 0x2d /* - */ || ch === 0x2a /* * */ || ch === 0x2b /* + */) {
    if ((ch === 0x2d || ch === 0x2a) && isThematicBreakAt(line, markerStartIdx, tbCache)) {
      cur.idx = savedIdx;
      cur.col = savedCol;
      cur.pendingSpaces = savedPending;
      return null;
    }
    markerLen = 1;
  } else if (ch >= 0x30 && ch <= 0x39) {
    let digits = 0;
    let p = markerStartIdx;
    while (p < line.length && digits < 9) {
      const dc = line.charCodeAt(p);
      if (dc >= 0x30 && dc <= 0x39) {
        digits += 1;
        p += 1;
      } else {
        break;
      }
    }
    if (p < line.length && (line.charCodeAt(p) === 0x2e /* . */ || line.charCodeAt(p) === 0x29) /* ) */) {
      markerLen = digits + 1;
    }
  }

  if (markerLen === 0) {
    cur.idx = savedIdx;
    cur.col = savedCol;
    cur.pendingSpaces = savedPending;
    return null;
  }

  const afterMarkerIdx = markerStartIdx + markerLen;
  if (afterMarkerIdx < line.length) {
    const afterChar = line.charCodeAt(afterMarkerIdx);
    if (afterChar !== 0x20 && afterChar !== 0x09) {
      cur.idx = savedIdx;
      cur.col = savedCol;
      cur.pendingSpaces = savedPending;
      return null;
    }
  }

  // Relative column within this container (matches original `lead.consumed + marker.length`).
  const markerEnd = leadConsumed + markerLen;
  cur.idx = afterMarkerIdx;
  cur.col += markerLen;

  let spacesCol = 0;
  let relCol = markerEnd;
  while (cur.idx < line.length) {
    const sc = line.charCodeAt(cur.idx);
    if (sc === 0x20) {
      spacesCol += 1;
      relCol += 1;
      cur.idx += 1;
      cur.col += 1;
    } else if (sc === 0x09) {
      const tabWidth = 4 - (relCol % 4);
      spacesCol += tabWidth;
      relCol += tabWidth;
      cur.idx += 1;
      cur.col += tabWidth;
    } else {
      break;
    }
  }

  if (cur.idx >= line.length) {
    return { indent: markerEnd + 1 };
  }
  if (spacesCol >= 5) {
    cur.pendingSpaces = spacesCol - 1;
    return { indent: markerEnd + 1 };
  }
  return { indent: markerEnd + spacesCol };
}

function matchFenceOpenerAt(
  line: string,
  cur: LineCursor,
): {
  fenceChar: "`" | "~";
  fenceLen: number;
  fenceIndent: number;
  language: string | undefined;
  info: string;
} | null {
  const probe: LineCursor = { idx: cur.idx, col: cur.col, pendingSpaces: cur.pendingSpaces };
  const leadConsumed = advanceSpaces(line, probe, 3);
  if (hasLeadingSpaceAt(line, probe) || probe.idx >= line.length) return null;

  const ch = line.charCodeAt(probe.idx);
  if (ch !== 0x60 /* ` */ && ch !== 0x7e /* ~ */) return null;
  let end = probe.idx;
  while (end < line.length && line.charCodeAt(end) === ch) end += 1;
  const fenceLen = end - probe.idx;
  if (fenceLen < 3) return null;

  const fenceChar: "`" | "~" = ch === 0x60 ? "`" : "~";
  // Backtick info strings cannot contain backticks (CommonMark).
  if (fenceChar === "`") {
    for (let i = end; i < line.length; i++) {
      if (line.charCodeAt(i) === 0x60) return null;
    }
  }

  // Trim and split language on ASCII spaces/tabs only (`[ \t]`) to match `markdown-rs` (M6).
  let infoStart = end;
  while (infoStart < line.length) {
    const c = line.charCodeAt(infoStart);
    if (c !== 0x20 && c !== 0x09) break;
    infoStart += 1;
  }
  let langEnd = infoStart;
  while (langEnd < line.length) {
    const c = line.charCodeAt(langEnd);
    if (c === 0x20 || c === 0x09) break;
    langEnd += 1;
  }
  const language = langEnd === infoStart ? undefined : line.slice(infoStart, langEnd);
  const info = language === undefined ? "" : line.slice(langEnd).trim();

  return {
    fenceChar,
    fenceLen,
    fenceIndent: leadConsumed,
    language,
    info,
  };
}

function isFenceCloserAt(line: string, cur: LineCursor, fenceChar: "`" | "~", fenceLen: number): boolean {
  const probe: LineCursor = { idx: cur.idx, col: cur.col, pendingSpaces: cur.pendingSpaces };
  advanceSpaces(line, probe, 3);
  if (hasLeadingSpaceAt(line, probe) || probe.idx >= line.length) return false;
  const targetCode = fenceChar === "`" ? 0x60 : 0x7e;
  let end = probe.idx;
  while (end < line.length && line.charCodeAt(end) === targetCode) end += 1;
  if (end - probe.idx < fenceLen) return false;
  for (let i = end; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09) return false;
  }
  return true;
}

function isMathFlowCloserAt(line: string, cur: LineCursor, fenceLen: number): boolean {
  const probe: LineCursor = { idx: cur.idx, col: cur.col, pendingSpaces: cur.pendingSpaces };
  advanceSpaces(line, probe, 3);
  if (hasLeadingSpaceAt(line, probe) || probe.idx >= line.length) return false;
  let end = probe.idx;
  while (end < line.length && line.charCodeAt(end) === 0x24 /* $ */) end += 1;
  if (end - probe.idx < fenceLen) return false;
  for (let i = end; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09) return false;
  }
  return true;
}

const RAW_HTML_OPEN_RE = /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const RAW_HTML_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_DECL_OPEN_RE = /^<![A-Za-z]/;

/**
 * Matches CommonMark HTML blocks Types 1–5 (`<!--`, `<pre/script/style/textarea>`, `<?`, `<!A`, `<![CDATA[`)
 * and `markdown-rs` block math flow openers (`$$+` without `$` in the trailing info string).
 * Intentionally excludes `<details>` / `<div>` so Markdown blocks inside `<details>` continue to parse normally.
 */
function matchRawBlockOpenerAt(
  line: string,
  cur: LineCursor,
): { readonly spec: RawBlockSpec; readonly closedOnSameLine: boolean } | null {
  const probe: LineCursor = { idx: cur.idx, col: cur.col, pendingSpaces: cur.pendingSpaces };
  advanceSpaces(line, probe, 3);
  if (hasLeadingSpaceAt(line, probe) || probe.idx >= line.length) return null;

  const first = line.charCodeAt(probe.idx);
  if (first === 0x3c /* < */) {
    const rest = line.slice(probe.idx);
    if (rest.startsWith("<!--")) {
      return { spec: { kind: "html_comment" }, closedOnSameLine: rest.includes("-->") };
    }
    if (rest.startsWith("<![CDATA[")) {
      return { spec: { kind: "html_cdata" }, closedOnSameLine: rest.includes("]]>") };
    }
    if (rest.startsWith("<?")) {
      return { spec: { kind: "html_pi" }, closedOnSameLine: rest.includes("?>") };
    }
    if (HTML_DECL_OPEN_RE.test(rest)) {
      return { spec: { kind: "html_decl" }, closedOnSameLine: rest.includes(">") };
    }
    if (RAW_HTML_OPEN_RE.test(rest)) {
      return { spec: { kind: "html_raw_tag" }, closedOnSameLine: RAW_HTML_CLOSE_RE.test(rest) };
    }
    return null;
  }

  if (first === 0x24 /* $ */) {
    let end = probe.idx;
    while (end < line.length && line.charCodeAt(end) === 0x24) end += 1;
    const fenceLen = end - probe.idx;
    if (fenceLen < 2) return null;
    // Matches `markdown-rs` `raw_flow` math construct: opening info string cannot contain `$`
    // (single-line `$$a + b$$` is inline display math, not a multi-line math flow block).
    for (let i = end; i < line.length; i++) {
      if (line.charCodeAt(i) === 0x24) return null;
    }
    return { spec: { kind: "math_flow", fenceLen }, closedOnSameLine: false };
  }

  return null;
}

function isRawBlockClosedOnLine(line: string, cur: LineCursor, spec: RawBlockSpec): boolean {
  switch (spec.kind) {
    case "html_comment":
      return line.indexOf("-->", cur.idx) !== -1;
    case "html_raw_tag":
      return RAW_HTML_CLOSE_RE.test(line.slice(cur.idx));
    case "html_pi":
      return line.indexOf("?>", cur.idx) !== -1;
    case "html_decl":
      return line.indexOf(">", cur.idx) !== -1;
    case "html_cdata":
      return line.indexOf("]]>", cur.idx) !== -1;
    case "math_flow":
      return isMathFlowCloserAt(line, cur, spec.fenceLen);
  }
}

/**
 * Splits Markdown into plain lines and CommonMark fenced code blocks (top-level, blockquotes, and lists)
 * in strict O(N) time with cursor advancement, `MAX_MARKDOWN_CONTAINER_DEPTH` container nesting cap (M5),
 * and CommonMark Types 1–5 raw HTML / HTML comment / `markdown-rs` math flow exclusion so fences inside
 * comments, raw HTML tags, or math blocks never consume native UI budgets or produce false slots.
 */
export function scanMarkdownFences(text: string, { streaming = false } = {}): MarkdownFenceSegment[] {
  const out: MarkdownFenceSegment[] = [];
  const occurrences = new Map<string, number>();
  const stack: ContainerFrame[] = [];
  let openFence: OpenFence | null = null;
  let openRawBlock: OpenRawBlock | null = null;

  const flushFence = (fence: OpenFence, closed: boolean) => {
    const { openerEnd, openerTerminated, fenceChar, fenceLen, rawLines, language, info, body } = fence;
    const key = language?.toLowerCase() ?? "";
    const occurrenceIndex = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrenceIndex + 1);
    out.push({
      kind: "fence",
      openerEnd,
      openerTerminated,
      occurrenceIndex,
      fenceChar,
      fenceLen,
      rawLines,
      language,
      info,
      body,
      closed,
    });
  };

  // Split like NSH, retaining original offsets even with mixed CRLF, CR and LF.
  let lineStart = 0;
  for (const rawLine of text.split(/\r\n?|\n/)) {
    const lineEnd = lineStart + rawLine.length;
    lineStart = Math.min(text.length, lineEnd + (text.startsWith("\r\n", lineEnd) ? 2 : 1));
    const cur: LineCursor = { idx: 0, col: 0, pendingSpaces: 0 };
    const tbCache: ThematicBreakCache = { dashDisqualifier: -1, starDisqualifier: -1, underscoreDisqualifier: -1 };
    let matched = 0;

    for (const frame of stack) {
      if (frame.kind === "quote") {
        if (!tryConsumeQuoteMarker(rawLine, cur)) break;
        matched += 1;
      } else {
        if (cur.pendingSpaces === 0 && isBlankFromCursor(rawLine, cur)) {
          cur.idx = rawLine.length;
          matched += 1;
        } else {
          const savedIdx = cur.idx;
          const savedCol = cur.col;
          const savedPending = cur.pendingSpaces;
          const consumed = advanceSpaces(rawLine, cur, frame.indent);
          if (consumed < frame.indent) {
            cur.idx = savedIdx;
            cur.col = savedCol;
            cur.pendingSpaces = savedPending;
            break;
          }
          matched += 1;
        }
      }
    }

    if (openFence !== null) {
      if (matched < openFence.depth) {
        // A newline or a partially received quote prefix is not yet a container exit.
        // Another newline or outside content resolves the ambiguity on the next scan.
        if (streaming && lineEnd === text.length && isBlankFromCursor(rawLine, cur)) break;
        flushFence(openFence, true);
        openFence = null;
        stack.length = matched;
      } else {
        openFence.rawLines.push(rawLine);
        if (isFenceCloserAt(rawLine, cur, openFence.fenceChar, openFence.fenceLen)) {
          flushFence(openFence, true);
          openFence = null;
        } else {
          advanceSpaces(rawLine, cur, openFence.fenceIndent);
          openFence.body.push(materializeFromCursor(rawLine, cur));
        }
        continue;
      }
    } else if (openRawBlock !== null) {
      if (matched < openRawBlock.depth) {
        if (streaming && lineEnd === text.length && isBlankFromCursor(rawLine, cur)) break;
        openRawBlock = null;
        stack.length = matched;
      } else {
        out.push(
          openRawBlock.spec.kind === "html_comment"
            ? { kind: "text", raw: rawLine, hidden: true }
            : { kind: "text", raw: rawLine },
        );
        if (isRawBlockClosedOnLine(rawLine, cur, openRawBlock.spec)) {
          openRawBlock = null;
        }
        continue;
      }
    } else {
      stack.length = matched;
    }

    let containerOverflow = false;
    while (true) {
      if (tryConsumeQuoteMarker(rawLine, cur)) {
        if (stack.length >= MAX_MARKDOWN_CONTAINER_DEPTH) {
          containerOverflow = true;
          break;
        }
        stack.push({ kind: "quote" });
        continue;
      }
      const l = tryConsumeListMarker(rawLine, cur, tbCache);
      if (l !== null) {
        if (stack.length >= MAX_MARKDOWN_CONTAINER_DEPTH) {
          containerOverflow = true;
          break;
        }
        stack.push({ kind: "list", indent: l.indent });
        continue;
      }
      break;
    }

    if (containerOverflow) {
      stack.length = 0;
      out.push({ kind: "text", raw: rawLine });
      continue;
    }

    const rawOpener = matchRawBlockOpenerAt(rawLine, cur);
    if (rawOpener) {
      out.push(
        rawOpener.spec.kind === "html_comment"
          ? { kind: "text", raw: rawLine, hidden: true }
          : { kind: "text", raw: rawLine },
      );
      if (!rawOpener.closedOnSameLine) {
        openRawBlock = { depth: stack.length, spec: rawOpener.spec };
      }
      continue;
    }

    const opener = matchFenceOpenerAt(rawLine, cur);
    if (opener) {
      openFence = {
        depth: stack.length,
        openerEnd: lineStart,
        openerTerminated: lineEnd < text.length,
        fenceChar: opener.fenceChar,
        fenceLen: opener.fenceLen,
        fenceIndent: opener.fenceIndent,
        language: opener.language,
        info: opener.info,
        rawLines: [rawLine],
        body: [],
      };
      continue;
    }

    out.push({ kind: "text", raw: rawLine });
  }

  if (openFence !== null) flushFence(openFence, false);
  return out;
}

// ---------- Deterministic Pure-TS OpenUI Fingerprints (Zero Node Built-ins / QuickJS-safe) ----------

function hex8(n: number): string {
  return (n >>> 0).toString(16).padStart(8, "0");
}

/** Dual independent 32-bit FNV-1a / Murmur-style avalanche streamer (64-bit digest, zero allocations). */
function createDualHash() {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  let units = 0;

  const feedStr = (s: string) => {
    units += s.length;
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= code + 0x9e3779b9;
      h2 = Math.imul(h2, 0x85ebca6b);
      h2 ^= h2 >>> 13;
    }
  };

  const finish = (prefix: "f"): string => {
    h1 ^= h1 >>> 16;
    h1 = Math.imul(h1, 0x7feb352d);
    h1 ^= h1 >>> 15;
    h2 ^= h2 >>> 16;
    h2 = Math.imul(h2, 0x846ca68b);
    h2 ^= h2 >>> 16;
    return `${prefix}:${units.toString(36)}:${hex8(h1)}${hex8(h2)}`;
  };

  return { feedStr, finish };
}

// ---------- OpenUI Version Parsing & Shared Native UI Eligibility ----------

/**
 * Classifies the trailing info string of an ```` ```openui ```` fence:
 * - While streaming, an unterminated opening line (`openerTerminated === false`) returns `"pending"` so
 *   ```` ```openui ```` is never prematurely treated as v1 before ` v2` can arrive.
 * - Empty info or exact `"v1"` (case-insensitive) resolves to Suco OpenUI format version 1.
 * - Any other version token or extra parameter (`"v2"`, `"v1 extra"`) resolves to `"unsupported"` and degrades.
 */
export function parseOpenUiFenceVersion(
  info: string | undefined,
  options?: { readonly streaming?: boolean; readonly openerTerminated?: boolean },
): OpenUiFenceVersionStatus {
  if (options?.streaming === true && options.openerTerminated === false) {
    return { kind: "pending" };
  }
  const trimmed = (info ?? "").trim();
  if (trimmed === "" || trimmed.toLowerCase() === `v${OPENUI_FORMAT_VERSION}`) {
    return { kind: "supported", version: OPENUI_FORMAT_VERSION };
  }
  return { kind: "unsupported", info: trimmed };
}

/**
 * Computes a deterministic compact pure-TS fingerprint for an ```` ```openui ```` fence body + format version
 * (line-ending normalized, matching between Host transient `openUiSearch` and QuickJS client verification).
 */
export function fingerprintOpenUiFenceBody(raw: string, version: number = OPENUI_FORMAT_VERSION): string {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const hasher = createDualHash();
  hasher.feedStr(`v${version}\u0000`);
  hasher.feedStr(normalized);
  return hasher.finish("f");
}

export interface MarkdownNativeUiScanResult {
  readonly segments: readonly MarkdownFenceSegment[];
  readonly candidates: readonly NativeUiCandidateFence[];
  readonly candidateBySegment: ReadonlyMap<Extract<MarkdownFenceSegment, { kind: "fence" }>, NativeUiCandidateFence>;
}

/**
 * Single-pass CommonMark fence scan paired with shared native UI candidate classification
 * (`suco-ui` and `openui` sharing the same per-message native budget while preserving language-specific
 * occurrence indices and unknown/oversized budget occupancy).
 */
export function scanMarkdownWithNativeUiCandidates(
  text: string,
  options?: { readonly streaming?: boolean; readonly maxNativeBlocks?: number },
): MarkdownNativeUiScanResult {
  const maxNativeBlocks = Math.max(0, Math.floor(options?.maxNativeBlocks ?? UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE));
  const streaming = options?.streaming === true;
  const segments = scanMarkdownFences(text, { streaming });
  const candidates: NativeUiCandidateFence[] = [];
  const candidateBySegment = new Map<Extract<MarkdownFenceSegment, { kind: "fence" }>, NativeUiCandidateFence>();
  let budgetIndex = 0;

  for (const seg of segments) {
    if (seg.kind !== "fence") continue;
    const lang = seg.language?.toLowerCase();
    if (lang !== UI_FENCE_LANGUAGE && lang !== OPENUI_FENCE_LANGUAGE) continue;
    const withinBudget = budgetIndex < maxNativeBlocks;
    const candidate: NativeUiCandidateFence = {
      kind: lang,
      budgetIndex,
      withinBudget,
      occurrenceIndex: seg.occurrenceIndex,
      segment: seg,
      ...(lang === OPENUI_FENCE_LANGUAGE
        ? {
            openUiVersion: parseOpenUiFenceVersion(seg.info, {
              streaming,
              openerTerminated: seg.openerTerminated,
            }),
          }
        : {}),
    };
    candidates.push(candidate);
    candidateBySegment.set(seg, candidate);
    budgetIndex += 1;
  }

  return { segments, candidates, candidateBySegment };
}

/**
 * Scans all native UI candidate fences (`suco-ui` and `openui`) in message appearance order, separating:
 * - shared per-message native budget (`budgetIndex` across both languages; unknown/oversized candidate fences still
 *   consume a slot so subsequent blocks never shift eligibility), from
 * - language-specific identity (`occurrenceIndex`: `fence` for `suco-ui`, `openuiFence` for `openui`).
 */
export function scanNativeUiCandidateFences(
  text: string,
  options?: { readonly streaming?: boolean; readonly maxNativeBlocks?: number },
): NativeUiCandidateFence[] {
  if (typeof text !== "string" || (!text.includes("```") && !text.includes("~~~"))) return [];
  const lower = text.toLowerCase();
  if (!lower.includes(UI_FENCE_LANGUAGE) && !lower.includes(OPENUI_FENCE_LANGUAGE)) return [];

  return [...scanMarkdownWithNativeUiCandidates(text, options).candidates];
}

/**
 * Counts all candidate native UI fences (`suco-ui` and `openui`) in Markdown body text using the exact
 * shared `scanNativeUiCandidateFences` rules (ignoring Mermaid, code blocks, HTML comments, and indented footnotes).
 */
export function countNativeUiCandidateFences(
  text: string,
  options?: { readonly streaming?: boolean; readonly maxNativeBlocks?: number },
): number {
  return scanNativeUiCandidateFences(text, options).length;
}

/**
 * Checks whether a native UI candidate fence (`suco-ui` or `openui`) at `occurrenceIndex` falls within
 * the shared per-message native budget across both fence languages.
 */
export function isCandidateFenceWithinSharedBudget(
  text: string | undefined,
  kind: "suco-ui" | "openui",
  occurrenceIndex: number,
  streaming = false,
  maxNativeBlocks = UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
): boolean {
  if (!Number.isInteger(occurrenceIndex) || occurrenceIndex < 0) return false;
  const effectiveMax = Number.isFinite(maxNativeBlocks) ? Math.max(0, Math.floor(maxNativeBlocks)) : 0;
  if (occurrenceIndex >= effectiveMax) return false;
  if (!text) return true;
  const candidates = scanNativeUiCandidateFences(text, { streaming, maxNativeBlocks: effectiveMax });
  const match = candidates.find((entry) => entry.kind === kind && entry.occurrenceIndex === occurrenceIndex);
  return match ? match.withinBudget : false;
}

export type PlannedStructuredContentBlock<T extends UiContentBlockEnvelopeLike = UiContentBlockEnvelopeLike> =
  | { readonly kind: "legacy_ui_v1"; readonly block: T; readonly blockIndex: number }
  | { readonly kind: "legacy_ui_v1_over_budget"; readonly block: T; readonly blockIndex: number }
  | { readonly kind: "unsupported_type"; readonly block: T; readonly blockIndex: number }
  | { readonly kind: "unsupported_version"; readonly block: T; readonly blockIndex: number };

/**
 * Plans structured `assistant_message.blocks` appended after Markdown body text in original array order:
 * - Preserves each entry's original `blockIndex` (`0..blocks.length - 1`) for wire/action parity.
 * - Only known `suco.ui` v1 entries consume remaining slots of the legacy/OpenUI shared per-message budget.
 * - Unknown block types and unsupported versions never consume the legacy 4-block budget and degrade to summaries.
 */
export function planStructuredContentBlocks<T extends UiContentBlockEnvelopeLike>(
  blocks: readonly T[] | undefined,
  usedNativeFenceCount: number,
  maxNativeBlocks = UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
): PlannedStructuredContentBlock<T>[] {
  if (!Array.isArray(blocks) || blocks.length === 0) return [];
  const cap = Math.max(0, Math.floor(maxNativeBlocks));
  const used = Math.max(0, Math.floor(usedNativeFenceCount));
  let remaining = Math.max(0, cap - used);

  return blocks.map((block, blockIndex): PlannedStructuredContentBlock<T> => {
    if (block.type !== SUPPORTED_BLOCK_TYPE) {
      return { kind: "unsupported_type", block, blockIndex };
    }
    if (block.version !== SUPPORTED_BLOCK_VERSION) {
      return { kind: "unsupported_version", block, blockIndex };
    }
    if (remaining <= 0) {
      return { kind: "legacy_ui_v1_over_budget", block, blockIndex };
    }
    remaining -= 1;
    return { kind: "legacy_ui_v1", block, blockIndex };
  });
}
