// Pure UTF-16 search match range computation for NSH `<TextView searchMatches={...} currentSearchMatch={...} />`.
// Zero NSH imports so `node:test` verifies ASCII, CJK, emoji surrogate pairs, Greek final sigma / Turkish İ
// case-folding without full-text mapping arrays (S4), and exact NSH `Document::plain_text` + `search::mark`
// UTF-16 cursor alignment so non-drawable code blocks, inline code, formulas, images, custom nodes, and
// footnotes never consume the 128-match highlight quota or drift match positions (M6 / R2-M3).
import type { DocBlock, DocCustomNode, DocInline, MarkdownDocument } from "./fileLinks.ts";

/** Structural mirror of NSH `TextViewRange`: UTF-16 code-unit half-open interval `[start, end)`. */
export interface SearchTextRange {
  readonly start: number;
  readonly end: number;
}

/** Hard ceiling per message to prevent single-character queries (e.g. `"a"`) from generating thousands of highlights. */
export const MAX_TEXT_VIEW_SEARCH_MATCHES = 128;

/** Matches Rust `code.trim_end_matches('\n')` (`nsh-base/src/text_view/document.rs` `Block::write_text`). */
function trimEndNewlinesLength(code: string): number {
  let len = code.length;
  while (len > 0 && code.charCodeAt(len - 1) === 0x0a) len -= 1;
  return len;
}

/** Exact UTF-16 length of a `CustomNode` (`nsh-base/src/text_view/search.rs` `custom_units`). */
function customUnits(node: DocCustomNode): number {
  if (node.content && node.content.length > 0) return inlinesUnits(node.content);
  if (node.children && node.children.length > 0) return blocksUnits(node.children, 2);
  return node.text?.length ?? 0;
}

/** Exact UTF-16 length of an inline node (`nsh-base/src/text_view/search.rs` `inline_units`). */
function inlineUnits(inline: DocInline): number {
  switch (inline.type) {
    case "text":
    case "keyboard":
      return inline.text.length;
    case "code":
      return inline.code.length;
    case "math":
      return inline.tex.length;
    case "strong":
    case "emphasis":
    case "strikethrough":
    case "underline":
    case "highlight":
    case "textStyle":
    case "superscript":
    case "subscript":
    case "small":
    case "link":
      return inlinesUnits(inline.content);
    case "image":
      return inline.alt?.length ?? 0;
    case "break":
      return 1;
    case "footnoteReference":
      // `Document::plain_text` writes `[<index>]`.
      return String(inline.index).length + 2;
    case "custom":
      return customUnits(inline);
  }
}

function inlinesUnits(inlines: readonly DocInline[]): number {
  let total = 0;
  for (const inline of inlines) total += inlineUnits(inline);
  return total;
}

function blocksUnits(blocks: readonly DocBlock[], sep: number): number {
  if (blocks.length === 0) return 0;
  let total = (blocks.length - 1) * sep;
  for (const block of blocks) total += blockUnits(block);
  return total;
}

/** Exact UTF-16 length of a block (`nsh-base/src/text_view/search.rs` `block_units`). */
function blockUnits(block: DocBlock): number {
  switch (block.type) {
    case "paragraph":
    case "heading":
      return inlinesUnits(block.content);
    case "blockquote":
      return blocksUnits(block.children, 2);
    case "list": {
      if (block.items.length === 0) return 0;
      let total = block.items.length - 1;
      for (const item of block.items) total += blocksUnits(item.children, 1);
      return total;
    }
    case "codeBlock":
      return trimEndNewlinesLength(block.code);
    case "math":
      return block.tex.length;
    case "table": {
      const rows: readonly (readonly { content: readonly DocInline[] }[])[] = [
        ...(block.head.length > 0 ? [block.head] : []),
        ...(block.rows ?? []),
      ];
      let total = 0;
      for (let i = 0; i < rows.length; i++) {
        if (i > 0) total += 1;
        const row = rows[i]!;
        for (let j = 0; j < row.length; j++) {
          if (j > 0) total += 1;
          total += inlinesUnits(row[j]!.content);
        }
      }
      return total;
    }
    case "rule":
      return 0;
    case "details":
      return inlinesUnits(block.summary) + (block.children.length > 0 ? 2 + blocksUnits(block.children, 2) : 0);
    case "custom":
      return customUnits(block);
  }
}

/**
 * Walks `doc.blocks` using the exact UTF-16 cursor rules of NSH `Document::plain_text` + `search::mark`
 * (`nsh-base-0.10.1/src/text_view/{document.rs,search.rs}`), returning merged sorted half-open intervals
 * `[start, end)` corresponding to `Inline::Text` nodes that NSH `<TextView>` actually draws search highlights on.
 * Non-drawable regions (`codeBlock`, inline `code`/`keyboard`, `math`, `image`, `break`, `footnoteReference`,
 * `rule`, `custom`, and `footnotes`) advance the cursor deterministically without any text heuristics or `indexOf`.
 */
export function computeDrawableTextSpans(plainText: string, doc: MarkdownDocument): SearchTextRange[] {
  if (plainText === "" || doc.blocks.length === 0) return [];
  const maxLen = plainText.length;
  const spans: SearchTextRange[] = [];
  let cursor = 0;

  const pushDrawable = (start: number, end: number) => {
    const s = Math.min(start, maxLen);
    const e = Math.min(end, maxLen);
    if (e <= s) return;
    const prev = spans.at(-1);
    if (prev && s <= prev.end) {
      if (e > prev.end) spans[spans.length - 1] = { start: prev.start, end: e };
    } else {
      spans.push({ start: s, end: e });
    }
  };

  const walkInlines = (inlines: readonly DocInline[]): void => {
    for (const inline of inlines) {
      if (inline.type === "text") {
        const len = inline.text.length;
        if (len > 0) {
          pushDrawable(cursor, cursor + len);
          cursor += len;
        }
        continue;
      }
      switch (inline.type) {
        case "strong":
        case "emphasis":
        case "strikethrough":
        case "underline":
        case "highlight":
        case "textStyle":
        case "superscript":
        case "subscript":
        case "small":
        case "link":
          walkInlines(inline.content);
          break;
        default:
          cursor += inlineUnits(inline);
          break;
      }
    }
  };

  const walkBlocks = (blocks: readonly DocBlock[], sep: number): void => {
    for (let i = 0; i < blocks.length; i++) {
      if (i > 0) cursor += sep;
      walkBlock(blocks[i]!);
    }
  };

  const walkBlock = (block: DocBlock): void => {
    switch (block.type) {
      case "paragraph":
      case "heading":
        walkInlines(block.content);
        break;
      case "blockquote":
        walkBlocks(block.children, 2);
        break;
      case "list":
        for (let i = 0; i < block.items.length; i++) {
          if (i > 0) cursor += 1;
          walkBlocks(block.items[i]!.children, 1);
        }
        break;
      case "table": {
        const rows: readonly (readonly { content: readonly DocInline[] }[])[] = [
          ...(block.head.length > 0 ? [block.head] : []),
          ...(block.rows ?? []),
        ];
        for (let i = 0; i < rows.length; i++) {
          if (i > 0) cursor += 1;
          const row = rows[i]!;
          for (let j = 0; j < row.length; j++) {
            if (j > 0) cursor += 1;
            walkInlines(row[j]!.content);
          }
        }
        break;
      }
      case "details":
        walkInlines(block.summary);
        if (block.children.length > 0) {
          cursor += 2;
          walkBlocks(block.children, 2);
        }
        break;
      case "codeBlock":
      case "math":
      case "rule":
      case "custom":
        cursor += blockUnits(block);
        break;
    }
  };

  // Matches `Document::plain_text` + `search::mark`: a "\n\n" separator is emitted before any block once
  // earlier blocks have emitted at least one UTF-16 code unit (`cursor > 0`), and `footnotes` are unmarked.
  for (const block of doc.blocks) {
    if (cursor > 0) cursor += 2;
    walkBlock(block);
  }

  return spans;
}

function isRangeDrawable(range: SearchTextRange, drawable: readonly SearchTextRange[], hint: { idx: number }): boolean {
  while (hint.idx < drawable.length && drawable[hint.idx]!.end <= range.start) {
    hint.idx += 1;
  }
  if (hint.idx >= drawable.length) return false;
  const span = drawable[hint.idx]!;
  // A range renders a highlight in NSH `search::mark` iff it overlaps at least one drawable `Inline::Text` span.
  return span.start < range.end && span.end > range.start;
}

/**
 * Resolves sorted match intervals from whole-string `plainText.toLowerCase()` back to original `plainText`
 * UTF-16 boundaries via a single forward cursor scan (O(1) extra memory, zero full-text offset arrays) (S4).
 * Preserves context-sensitive lowercase rules such as Greek final sigma (`"İΟΣ".toLowerCase()` -> `"i\u0307ος"`).
 */
function findMatchesInLowered(
  plainText: string,
  needle: string,
  limit: number,
  drawable: readonly SearchTextRange[] | null,
): SearchTextRange[] {
  const lowered = plainText.toLowerCase();
  const step = needle.length;
  const hint = { idx: 0 };

  // Fast path: 1:1 UTF-16 alignment between `plainText` and `lowered` (ASCII, CJK, emoji, most scripts).
  if (lowered.length === plainText.length) {
    const ranges: SearchTextRange[] = [];
    let cursor = 0;
    while (ranges.length < limit) {
      const idx = lowered.indexOf(needle, cursor);
      if (idx === -1) break;
      const range: SearchTextRange = { start: idx, end: idx + step };
      if (drawable === null || isRangeDrawable(range, drawable, hint)) {
        ranges.push(range);
      }
      cursor = idx + step;
    }
    return ranges;
  }

  // Slow path: whole-string `lowered` differs in UTF-16 length from `plainText` (e.g. `\u0130` -> `i\u0307`).
  // Scan `lowered` in order and advance one O(1) `(origIdx, lowerIdx)` cursor over `plainText` on demand.
  const ranges: SearchTextRange[] = [];
  let matchCursor = 0;
  let origIdx = 0;
  let lowerIdx = 0;

  const advanceToLower = (targetLower: number, inclusiveEnd: boolean): number => {
    let lastEnd = origIdx;
    while (origIdx < plainText.length) {
      const code = plainText.charCodeAt(origIdx);
      const unitLen =
        code >= 0xd800 &&
        code <= 0xdbff &&
        origIdx + 1 < plainText.length &&
        plainText.charCodeAt(origIdx + 1) >= 0xdc00 &&
        plainText.charCodeAt(origIdx + 1) <= 0xdfff
          ? 2
          : 1;
      const pieceLen = plainText.slice(origIdx, origIdx + unitLen).toLowerCase().length;
      const nextLower = lowerIdx + pieceLen;
      if (!inclusiveEnd) {
        if (targetLower < nextLower) return origIdx;
      } else {
        if (targetLower <= nextLower) return origIdx + unitLen;
      }
      origIdx += unitLen;
      lowerIdx = nextLower;
      lastEnd = origIdx;
    }
    return lastEnd;
  };

  while (ranges.length < limit) {
    const idx = lowered.indexOf(needle, matchCursor);
    if (idx === -1) break;
    const matchEndLower = idx + step;
    const origStart = advanceToLower(idx, false);
    const origEnd = advanceToLower(matchEndLower, true);
    if (origEnd > origStart) {
      const range: SearchTextRange = { start: origStart, end: origEnd };
      if (drawable === null || isRangeDrawable(range, drawable, hint)) {
        ranges.push(range);
      }
    }
    matchCursor = matchEndLower;
  }

  return ranges;
}

/**
 * Finds non-overlapping case-insensitive occurrences of `query` inside `plainText` (as returned by
 * `TextView.plainText(doc)`), returning UTF-16 code-unit half-open intervals `[start, end)` capped at `maxMatches`.
 */
export function findTextSearchRanges(
  plainText: string,
  query: string,
  maxMatches = MAX_TEXT_VIEW_SEARCH_MATCHES,
): SearchTextRange[] {
  const trimmed = query.trim();
  const limit = Math.max(0, Math.floor(maxMatches));
  if (trimmed === "" || plainText === "" || limit === 0) return [];
  return findMatchesInLowered(plainText, trimmed.toLowerCase(), limit, null);
}

/**
 * Document-aware variant for NSH `<TextView>` (M6 / R2-M3): filters to drawable prose intervals computed
 * directly from NSH's exact `Document::plain_text` + `search::mark` UTF-16 cursor BEFORE allocating the
 * `maxMatches` (128) highlight quota, so non-drawable code blocks, formulas, images, custom blocks, and
 * footnotes never exhaust the quota or drift offsets.
 */
export function findDocumentSearchRanges(
  plainText: string,
  doc: MarkdownDocument,
  query: string,
  maxMatches = MAX_TEXT_VIEW_SEARCH_MATCHES,
): SearchTextRange[] {
  const trimmed = query.trim();
  const limit = Math.max(0, Math.floor(maxMatches));
  if (trimmed === "" || plainText === "" || limit === 0) return [];
  const drawable = computeDrawableTextSpans(plainText, doc);
  if (drawable.length === 0) return [];
  return findMatchesInLowered(plainText, trimmed.toLowerCase(), limit, drawable);
}
