// O(N) CommonMark fence scanner, raw fallbackText extraction, deterministic pure-TS content fingerprints,
// and assistant message precompilation for Suco Intelligent UI blocks.
// Pure TS: no Node built-ins, no DOM, no dynamic code evaluation.

import { compileUiBlock } from "./compile.ts";
import { normalizeZero, readTopLevelFallback, utf8ByteLength } from "./primitives.ts";
import {
  MAX_MARKDOWN_CONTAINER_DEPTH,
  MAX_OBJECT_MEASURE_DEPTH,
  SUPPORTED_BLOCK_TYPE,
  SUPPORTED_BLOCK_VERSION,
  UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
  UI_BLOCK_MAX_RAW_BYTES,
  UI_FENCE_LANGUAGE,
  type MarkdownFenceSegment,
  type PrecompiledUiBlockEntry,
  type UiContentBlockEnvelopeLike,
} from "./types.ts";

// ---------- Shared O(N) CommonMark fence scanner & assistant initial visible search projection (M5/M6/M8) ----------

type ContainerFrame = { kind: "quote" } | { kind: "list"; indent: number };

interface OpenFence {
  depth: number;
  openerEnd: number;
  fenceChar: "`" | "~";
  fenceLen: number;
  fenceIndent: number;
  language: string | undefined;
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

  return {
    fenceChar,
    fenceLen,
    fenceIndent: leadConsumed,
    language,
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

/**
 * Splits Markdown into plain lines and CommonMark fenced code blocks (top-level, blockquotes, and lists)
 * in strict O(N) time with cursor advancement and `MAX_MARKDOWN_CONTAINER_DEPTH` container nesting cap (M5).
 * A live prefix can end partway through the next line's container markers.
 */
export function scanMarkdownFences(text: string, { streaming = false } = {}): MarkdownFenceSegment[] {
  const out: MarkdownFenceSegment[] = [];
  const occurrences = new Map<string, number>();
  const stack: ContainerFrame[] = [];
  let openFence: OpenFence | null = null;

  const flushFence = (fence: OpenFence, closed: boolean) => {
    const { openerEnd, fenceChar, fenceLen, rawLines, language, body } = fence;
    const key = language?.toLowerCase() ?? "";
    const occurrenceIndex = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrenceIndex + 1);
    out.push({ kind: "fence", openerEnd, occurrenceIndex, fenceChar, fenceLen, rawLines, language, body, closed });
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

    const opener = matchFenceOpenerAt(rawLine, cur);
    if (opener) {
      openFence = {
        depth: stack.length,
        openerEnd: lineStart,
        fenceChar: opener.fenceChar,
        fenceLen: opener.fenceLen,
        fenceIndent: opener.fenceIndent,
        language: opener.language,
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

/** Extracts only top-level `fallbackText` (or `title`) from a raw `suco-ui` fence string without full IR compilation. */
export function extractRawUiBlockFallbackText(raw: string): string {
  if (raw.length > UI_BLOCK_MAX_RAW_BYTES || utf8ByteLength(raw) > UI_BLOCK_MAX_RAW_BYTES) return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    return readTopLevelFallback(parsed, "");
  } catch {
    return "";
  }
}

// ---------- Deterministic Pure-TS Fingerprints (M6, Zero Node Built-ins / QuickJS-safe) ----------

function hex8(n: number): string {
  return (n >>> 0).toString(16).padStart(8, "0");
}

/** Dual independent 32-bit FNV-1a / Murmur-style avalanche streamer (64-bit digest, zero allocations). */
function createDualHash() {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  let units = 0;

  const feedCode = (code: number) => {
    units += 1;
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + 0x9e3779b9;
    h2 = Math.imul(h2, 0x85ebca6b);
    h2 ^= h2 >>> 13;
  };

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

  const finish = (prefix: "f" | "b"): string => {
    h1 ^= h1 >>> 16;
    h1 = Math.imul(h1, 0x7feb352d);
    h1 ^= h1 >>> 15;
    h2 ^= h2 >>> 16;
    h2 = Math.imul(h2, 0x846ca68b);
    h2 ^= h2 >>> 16;
    return `${prefix}:${units.toString(36)}:${hex8(h1)}${hex8(h2)}`;
  };

  return { feedCode, feedStr, finish };
}

/**
 * Computes a deterministic compact pure-TS fingerprint for a raw `suco-ui` fence body string
 * (matches between Host precompilation and QuickJS client verification without Node crypto).
 */
export function fingerprintUiFenceBody(raw: string): string {
  const hasher = createDualHash();
  hasher.feedStr(raw);
  return hasher.finish("f");
}

/**
 * Computes a deterministic compact pure-TS canonical fingerprint for a structured `suco.ui` envelope
 * (streaming sorted-key walk without `JSON.stringify`, cycle-safe, depth-bounded, QuickJS-safe).
 * Every scalar, key, array, and object writes an explicit type tag + length/end delimiter so adjacent
 * primitives, quotes, empty values, and nested structures never collide (MF-3).
 */
export function fingerprintUiBlockEnvelope(envelope: unknown): string {
  const hasher = createDualHash();
  const active = new Set<object>();
  type Frame =
    | { readonly kind: "val"; readonly value: unknown; readonly depth: number }
    | { readonly kind: "exit"; readonly obj: object; readonly close: string }
    | { readonly kind: "key"; readonly key: string };
  const stack: Frame[] = [{ kind: "val", value: envelope, depth: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "exit") {
      active.delete(frame.obj);
      hasher.feedStr(frame.close);
      continue;
    }
    if (frame.kind === "key") {
      hasher.feedCode(0x6b /* 'k' */);
      hasher.feedStr(String(frame.key.length));
      hasher.feedCode(0x3a /* ':' */);
      hasher.feedStr(frame.key);
      hasher.feedCode(0x3b /* ';' */);
      continue;
    }
    const { value, depth } = frame;
    if (value === null) {
      hasher.feedStr("z;");
    } else if (value === undefined) {
      hasher.feedStr("u;");
    } else if (typeof value === "boolean") {
      hasher.feedStr(value ? "b1;" : "b0;");
    } else if (typeof value === "number") {
      if (Number.isFinite(value)) {
        const numStr = String(normalizeZero(value));
        hasher.feedCode(0x6e /* 'n' */);
        hasher.feedStr(String(numStr.length));
        hasher.feedCode(0x3a /* ':' */);
        hasher.feedStr(numStr);
        hasher.feedCode(0x3b /* ';' */);
      } else {
        const numStr = String(value);
        hasher.feedCode(0x4e /* 'N' */);
        hasher.feedStr(String(numStr.length));
        hasher.feedCode(0x3a /* ':' */);
        hasher.feedStr(numStr);
        hasher.feedCode(0x3b /* ';' */);
      }
    } else if (typeof value === "string") {
      hasher.feedCode(0x73 /* 's' */);
      hasher.feedStr(String(value.length));
      hasher.feedCode(0x3a /* ':' */);
      hasher.feedStr(value);
      hasher.feedCode(0x3b /* ';' */);
    } else if (typeof value === "object") {
      if (active.has(value)) {
        hasher.feedStr("C;");
        continue;
      }
      if (depth > MAX_OBJECT_MEASURE_DEPTH) {
        hasher.feedStr("D;");
        continue;
      }
      active.add(value);
      if (Array.isArray(value)) {
        hasher.feedCode(0x61 /* 'a' */);
        hasher.feedStr(String(value.length));
        hasher.feedCode(0x5b /* '[' */);
        stack.push({ kind: "exit", obj: value, close: "];" });
        for (let i = value.length - 1; i >= 0; i--) {
          stack.push({ kind: "val", value: value[i], depth: depth + 1 });
        }
      } else {
        const rec = value as Record<string, unknown>;
        const definedKeys = Object.keys(rec)
          .filter((k) => rec[k] !== undefined)
          .toSorted();
        hasher.feedCode(0x6f /* 'o' */);
        hasher.feedStr(String(definedKeys.length));
        hasher.feedCode(0x7b /* '{' */);
        stack.push({ kind: "exit", obj: value, close: "};" });
        for (let i = definedKeys.length - 1; i >= 0; i--) {
          const k = definedKeys[i]!;
          stack.push({ kind: "val", value: rec[k], depth: depth + 1 });
          stack.push({ kind: "key", key: k });
        }
      }
    } else {
      const kindStr = typeof value;
      hasher.feedCode(0x78 /* 'x' */);
      hasher.feedStr(String(kindStr.length));
      hasher.feedCode(0x3a /* ':' */);
      hasher.feedStr(kindStr);
      hasher.feedCode(0x3b /* ';' */);
    }
  }

  return hasher.finish("b");
}

// ---------- Assistant Message Precompilation & Zero-Zod Wire Guard ----------

/**
 * Precompiles up to `UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE` (4) native UI blocks in an assistant message,
 * strictly in message appearance order: `suco-ui` Markdown fences (`source: "fence"`) first, followed by
 * structured `suco.ui` v1 envelopes (`source: "block"`), sharing the exact same 4-block budget.
 * Each entry includes a deterministic `rawHash` fingerprint so clients verify exact source parity (M6).
 */
export function precompileAssistantUiBlocks(
  text: string,
  blocks?: readonly UiContentBlockEnvelopeLike[],
  maxNativeBlocks = UI_BLOCK_MAX_NATIVE_BLOCKS_PER_MESSAGE,
): PrecompiledUiBlockEntry[] {
  let budget = Math.max(0, Math.floor(maxNativeBlocks));
  if (budget === 0) return [];

  const entries: PrecompiledUiBlockEntry[] = [];
  const mayHaveUiFence =
    typeof text === "string" && (text.includes("```") || text.includes("~~~")) && /suco-ui/i.test(text);

  if (mayHaveUiFence) {
    for (const seg of scanMarkdownFences(text)) {
      if (seg.kind !== "fence") continue;
      if (seg.language?.toLowerCase() !== UI_FENCE_LANGUAGE) continue;
      if (budget <= 0) break;
      budget -= 1;
      const bodyText = seg.body.join("\n");
      entries.push({
        source: "fence",
        index: seg.occurrenceIndex,
        rawHash: fingerprintUiFenceBody(bodyText),
        result: compileUiBlock(bodyText),
      });
    }
  }

  if (budget > 0 && Array.isArray(blocks) && blocks.length > 0) {
    for (let i = 0; i < blocks.length && budget > 0; i++) {
      const block = blocks[i]!;
      if (block.type === SUPPORTED_BLOCK_TYPE && block.version === SUPPORTED_BLOCK_VERSION) {
        budget -= 1;
        entries.push({
          source: "block",
          index: i,
          rawHash: fingerprintUiBlockEnvelope(block),
          result: compileUiBlock(block),
        });
      }
    }
  }

  return entries;
}
