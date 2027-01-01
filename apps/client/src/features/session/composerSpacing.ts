// Pure ProseMirror-to-decoration mapper for mixed Han/Latin visual spacing in the composer.
// Positions match NSH's ProseMirror UTF-16 indexing: text = UTF-16 length, leaf nodes (`tag`, `hardBreak`,
// `horizontalRule`, `image`) = 1, container/textblock nodes = content + 2.
import { type DocNode, sourceCodeLines, TAG_NODE } from "../../stores/composerText.ts";
import { MIXED_SPACING_CLASS, mixedSpacingRanges } from "../../stores/mixedTextSpacing.ts";

/** Plugin key registered on each composer `RichEditorSession`. */
export const MIXED_SPACING_PLUGIN_KEY = "mixedTextSpacing";

/** Structurally compatible with `RichDecoration` (`kind: "inline"`). */
export interface ComposerSpacingDecoration {
  from: number;
  to: number;
  kind: "inline";
  attrs: { class: string };
}

const ATTRS = { class: MIXED_SPACING_CLASS };
const LEAF_NODES = new Set([TAG_NODE, "hardBreak", "horizontalRule", "image"]);
const TEXTBLOCK_NODES = new Set(["paragraph", "heading"]);

function nodeSize(node: DocNode): number {
  if (node.type === "text") return (node.text ?? "").length;
  if (LEAF_NODES.has(node.type)) return 1;
  let total = 0;
  for (const child of node.content ?? []) total += nodeSize(child);
  return total + 2;
}

/**
 * Flattens a textblock's inline children into a string whose UTF-16 length equals its ProseMirror
 * content size. `hardBreak` becomes `"\n"`; inline leaves (`tag`) and formatted `code` marks become
 * equal-length `"\uFFFC"` placeholders so offsets stay exact and spacing never crosses them.
 */
function collectTextblock(children: readonly DocNode[], source: boolean): string {
  if (children.length === 0) return "";
  let out = "";
  for (const child of children) {
    if (child.type === "text") {
      const text = child.text ?? "";
      out += !source && child.marks?.some((m) => m.type === "code") ? "\uFFFC".repeat(text.length) : text;
    } else if (child.type === "hardBreak") {
      out += "\n";
    } else {
      out += "\uFFFC".repeat(nodeSize(child));
    }
  }
  return out;
}

function pushDecorations(text: string, basePos: number, out: ComposerSpacingDecoration[]): void {
  for (const r of mixedSpacingRanges(text)) {
    out.push({ from: basePos + r.from, to: basePos + r.to, kind: "inline", attrs: ATTRS });
  }
}

function pushSourceLine(line: string, linePos: number, out: ComposerSpacingDecoration[]): void {
  if (!line.includes("`")) {
    pushDecorations(line, linePos, out);
    return;
  }
  // Pair whole backtick runs once. Retrying a regex at every tick of an unclosed run is quadratic.
  const ticks = Array.from(line.matchAll(/`+/g));
  const next = new Map<number, number>();
  const closing: (number | undefined)[] = [];
  for (let i = ticks.length - 1; i >= 0; i--) {
    const size = ticks[i]![0].length;
    closing[i] = next.get(size);
    next.set(size, i);
  }
  let start = 0;
  for (let i = 0; i < ticks.length; i++) {
    const open = ticks[i]!;
    const end = closing[i];
    if (end === undefined || line[open.index - 1] === "\\") continue;
    pushDecorations(line.slice(start, open.index), linePos + start, out);
    const close = ticks[end]!;
    start = close.index + close[0].length;
    i = end;
  }
  pushDecorations(line.slice(start), linePos + start, out);
}

/** Computes inline tracking decorations for every mixed Han/Latin boundary in a composer document. */
export function mixedSpacingDecorations(doc: DocNode, source: boolean): ComposerSpacingDecoration[] {
  const children = doc.content;
  if (!children || children.length === 0) return [];
  const out: ComposerSpacingDecoration[] = [];
  const lines: string[] = [];
  const starts: number[] = [];

  const visit = (node: DocNode, pos: number): number => {
    if (node.type === "text") return (node.text ?? "").length;
    if (LEAF_NODES.has(node.type)) return 1;
    if (node.type === "codeBlock") return nodeSize(node);
    if (TEXTBLOCK_NODES.has(node.type)) {
      const text = collectTextblock(node.content ?? [], source);
      if (source) {
        let linePos = pos + 1;
        // sourceDoc splits on LF, leaving a CR at the end of a CRLF paragraph.
        // Count the original UTF-16 units even where two characters form one break.
        for (const line of text.replace(/\r$/, "").split(/(\r\n?|\n)/)) {
          if (line !== "\n" && line !== "\r" && line !== "\r\n") {
            lines.push(line);
            starts.push(linePos);
          }
          linePos += line.length;
        }
      } else if (text.length > 0) {
        pushDecorations(text, pos + 1, out);
      }
      return text.length + 2;
    }
    let childPos = pos + 1;
    for (const child of node.content ?? []) childPos += visit(child, childPos);
    return childPos - pos + 1;
  };

  let pos = 0;
  for (const child of children) pos += visit(child, pos);
  if (source) {
    const code = sourceCodeLines(lines);
    for (const [i, line] of lines.entries()) {
      if (line && !code.has(i)) pushSourceLine(line, starts[i]!, out);
    }
  }
  return out;
}
