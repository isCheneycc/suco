// Projects a canonical user-bubble `TextViewDocument` into a display document whose Han <-> ASCII/digit
// boundaries carry `{ type: "textStyle", content: [{ type: "text", text }] }` spans (styled with
// `MIXED_SPACING_CLASS` on `MessageText`). Pure (no NSH imports) and non-mutating: cached canonical
// documents stay untouched, and search / selection / copy offsets stay bit-for-bit identical.
import type { DocBlock, DocInline, MarkdownDocument } from "../../stores/fileLinks.ts";
import { type MixedSpacingRange, mixedSpacingRanges } from "../../stores/mixedTextSpacing.ts";

type TextNode = Extract<DocInline, { type: "text" }>;
type ContainerInline = Extract<DocInline, { content: DocInline[] }>;
type RunLeaf = { readonly node: TextNode; readonly start: number; readonly end: number };

function spacingContainer(node: DocInline): { node: ContainerInline; isolated: boolean } | undefined {
  switch (node.type) {
    case "strong":
    case "emphasis":
    case "strikethrough":
    case "underline":
    case "highlight":
    case "small":
      return { node, isolated: false };
    case "link":
    case "superscript":
    case "subscript":
      return { node, isolated: true };
    default:
      return undefined;
  }
}

function assignRanges(
  leaves: readonly RunLeaf[],
  ranges: readonly MixedSpacingRange[],
  replacements: Map<TextNode, DocInline[]>,
): void {
  let r = 0;
  for (const { node, start, end } of leaves) {
    if (r >= ranges.length) break;
    if (ranges[r]!.from >= end) continue;
    const { text } = node;
    const pieces: DocInline[] = [];
    let cursor = 0;
    while (r < ranges.length && ranges[r]!.from < end) {
      const from = Math.max(cursor, ranges[r]!.from - start);
      const to = Math.min(text.length, ranges[r]!.to - start);
      if (from > cursor) pieces.push({ type: "text", text: text.slice(cursor, from) });
      if (to > from) {
        pieces.push({ type: "textStyle", content: [{ type: "text", text: text.slice(from, to) }] });
        cursor = to;
      }
      if (ranges[r]!.to <= end) r += 1;
      else break;
    }
    if (cursor < text.length) pieces.push({ type: "text", text: text.slice(cursor) });
    replacements.set(node, pieces);
  }
}

function spaceInlines(inlines: DocInline[]): DocInline[] {
  if (inlines.length === 0) return inlines;
  const replacements = new Map<TextNode, DocInline[]>();
  let hasIsolated = false;
  let run: RunLeaf[] = [];
  let runLen = 0;

  const flushRun = () => {
    if (run.length === 0) return;
    const text = run.length === 1 ? run[0]!.node.text : run.map((leaf) => leaf.node.text).join("");
    const ranges = mixedSpacingRanges(text);
    if (ranges.length > 0) assignRanges(run, ranges, replacements);
    run = [];
    runLen = 0;
  };

  const collect = (nodes: readonly DocInline[]) => {
    for (const node of nodes) {
      if (node.type === "text") {
        if (node.text.length === 0) continue;
        const start = runLen;
        runLen += node.text.length;
        run.push({ node, start, end: runLen });
        continue;
      }
      const container = spacingContainer(node);
      if (container && !container.isolated) {
        collect(container.node.content);
      } else {
        flushRun();
        if (container) hasIsolated = true;
      }
    }
  };

  collect(inlines);
  flushRun();
  if (replacements.size === 0 && !hasIsolated) return inlines;

  const rewrite = (nodes: readonly DocInline[]): DocInline[] => {
    const out: DocInline[] = [];
    for (const node of nodes) {
      if (node.type === "text") {
        const pieces = replacements.get(node);
        if (pieces) for (const piece of pieces) out.push(piece);
        else out.push(node);
        continue;
      }
      const container = spacingContainer(node);
      if (!container) {
        out.push(node);
        continue;
      }
      const { content } = container.node;
      out.push({ ...container.node, content: container.isolated ? spaceInlines(content) : rewrite(content) });
    }
    return out;
  };

  return rewrite(inlines);
}

const spaceCell = <C extends { content: DocInline[] }>(cell: C): C => ({
  ...cell,
  content: spaceInlines(cell.content),
});

function spaceBlock(block: DocBlock): DocBlock {
  switch (block.type) {
    case "paragraph":
    case "heading":
      return { ...block, content: spaceInlines(block.content) };
    case "blockquote":
      return { ...block, children: block.children.map(spaceBlock) };
    case "list":
      return { ...block, items: block.items.map((item) => ({ ...item, children: item.children.map(spaceBlock) })) };
    case "table":
      return {
        ...block,
        head: block.head.map(spaceCell),
        ...(block.rows ? { rows: block.rows.map((row) => row.map(spaceCell)) } : {}),
      };
    case "details":
      return { ...block, summary: spaceInlines(block.summary), children: block.children.map(spaceBlock) };
    case "codeBlock":
    case "math":
    case "rule":
    case "custom":
      return block;
  }
}

/**
 * Pure non-mutating projection wrapping left-side mixed-script boundary characters in `textStyle`
 * spans across transparent formatting wrappers while leaving code, custom nodes, and links isolated.
 */
function applyBubbleMixedSpacing<D extends MarkdownDocument>(doc: D): D {
  return {
    ...doc,
    blocks: doc.blocks.map(spaceBlock),
    ...(doc.footnotes
      ? { footnotes: doc.footnotes.map((fn) => ({ ...fn, children: fn.children.map(spaceBlock) })) }
      : {}),
  };
}

// Per-canonical-document memoization keeps the shared `documentCache` unpolluted and preserves
// stable object identity (`documentIdentity`) for `<TextView>` rendering and active-search keys.
const spacedDocuments = new WeakMap<MarkdownDocument, MarkdownDocument>();

export function cachedBubbleSpacingDocument<D extends MarkdownDocument>(doc: D): D {
  if (doc.blocks.length === 0 && !doc.footnotes?.length) return doc;
  const cached = spacedDocuments.get(doc);
  if (cached) return cached as D;
  const projected = applyBubbleMixedSpacing(doc);
  spacedDocuments.set(doc, projected);
  return projected;
}
