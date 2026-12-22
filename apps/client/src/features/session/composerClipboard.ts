// NSH renders copy/cut from a static schema. Bind each trusted tag as it enters the editor, before
// it can be copied. Only the opaque reference and the visible fields travel through HTML.
import { type DocNode, type DocSlice, TAG_NODE } from "../../stores/composerText.ts";

type Attrs = Record<string, unknown>;
const MAX_REFERENCES = 4096;

export function createTagClipboard(newReference: () => string) {
  const originals = new Map<string, Attrs>();

  function bindAttrs(attrs: Attrs, workspace?: string): Attrs {
    const clipboardRef = newReference();
    const bound: Attrs = { ...attrs, clipboardRef };
    if (attrs.kind === "skill") {
      // Re-copying a pending paste must not make it a selection in its temporary destination.
      bound.skillWorkspace = attrs.skillWorkspace ?? workspace ?? null;
    }
    if (originals.size >= MAX_REFERENCES) originals.delete(originals.keys().next().value!);
    originals.set(clipboardRef, { ...bound });
    return bound;
  }

  /** Only for Suco-created nodes (menu, model lock changes, restored drafts and history). */
  function bind(node: DocNode, workspace?: string): DocNode {
    if (node.type === TAG_NODE && node.attrs) return { ...node, attrs: bindAttrs(node.attrs, workspace) };
    if (!node.content) return node;
    return { ...node, content: node.content.map((child) => bind(child, workspace)) };
  }

  function restore(slice: DocSlice): DocSlice {
    const walk = (node: DocNode): DocNode[] => {
      if (node.type !== TAG_NODE) return [node.content ? { ...node, content: node.content.flatMap(walk) } : node];
      const attrs = node.attrs;
      const original = typeof attrs?.clipboardRef === "string" ? originals.get(attrs.clipboardRef) : undefined;
      if (
        !original ||
        original.kind !== attrs?.kind ||
        original.text !== attrs?.text ||
        original.label !== attrs?.label
      ) {
        // HTML-only fallback. handlePaste prefers the actual plain text flavor for the entire slice.
        const raw = attrs?.text || attrs?.label;
        return typeof raw === "string" && raw ? [{ type: "text", text: raw }] : [];
      }
      // Never merge DOM attributes, even when the reference is valid. In particular an ACP
      // command with no file identity stays identity-less through every copy.
      const restored = { ...original };
      if (original.kind === "model") restored.restored = true;
      if (original.kind === "skill") restored.pastedSkill = true;
      return [{ type: TAG_NODE, attrs: restored }];
    };
    return slice.content ? { ...slice, content: slice.content.flatMap(walk) } : slice;
  }

  return { bind, bindAttrs, restore, clear: () => originals.clear() };
}

/**
 * NSH 0.9 awaits transformPasted before handlePaste. Compare the entire transformed slice to
 * text/plain, using copy's one line per textblock (including empty blocks) and verbatim tag text.
 * Sending's formatter would instead insert spaces at skill boundaries and escape Markdown.
 */
export function plainTagFallback(slice: DocSlice, clipboard: { text: string; html: string }): string | null {
  const { html, text } = clipboard;
  if (!text) return null;
  // Count the marker itself. An earlier quoted attribute may contain ">", and the parser may
  // have dropped a malformed tag or converted an untrusted tag to text alongside valid ones.
  const markers = html.match(/\sdata-suco-tag(?=[\s=>])/gi)?.length ?? 0;
  if (!markers) return null;

  let tags = 0;
  const lines: string[] = [];
  let line: string | null = null;
  const walk = (node: DocNode) => {
    if (node.type === TAG_NODE) {
      tags++;
      line = (line ?? "") + String(node.attrs?.text ?? "");
    } else if (node.type === "text" || node.type === "hardBreak") {
      line = (line ?? "") + (node.type === "text" ? (node.text ?? "") : "\n");
    } else {
      if (line !== null) lines.push(line);
      line = node.type === "paragraph" || node.type === "heading" || node.type === "codeBlock" ? "" : null;
      node.content?.forEach(walk);
    }
  };
  slice.content?.forEach(walk);
  if (line !== null) lines.push(line);
  return tags === markers && lines.join("\n") === text.replace(/\r\n/g, "\n") ? null : text;
}

/**
 * Selecting an entire paragraph copies a closed block. Paste its verified inline nodes at the
 * caret so a preceding /side or /btw stays on the same line as the first selected skill.
 */
export function inlineSkillPaste(slice: DocSlice): DocNode[] | null {
  if (slice.openStart || slice.openEnd || slice.content?.length !== 1) return null;
  const block = slice.content[0]!;
  if (block.type !== "paragraph" || !block.content) return null;
  if (block.content.some((node) => node.type !== TAG_NODE && node.type !== "text")) return null;
  return block.content.some(
    (node) => node.type === TAG_NODE && node.attrs?.kind === "skill" && node.attrs.pastedSkill === true,
  )
    ? block.content
    : null;
}
