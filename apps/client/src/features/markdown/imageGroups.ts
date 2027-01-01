// Read-only Markdown AST derivation for assistant reply image grouping.
// Groups synchronously bound, supported image `ResourceRef`s into compact block custom nodes without
// mutating shared cached documents, persisted messages, streaming output, or non-image/dynamic paths.
import type { ResourceRef } from "@suco/protocol/client";
import {
  ASSET_CARD_NODE,
  ASSET_CHIP_NODE,
  type DocBlock,
  type DocInline,
  type MarkdownDocument,
} from "../../stores/fileLinks.ts";
import { hasBoundImage, type MarkdownContext, resolveBoundImage } from "./MarkdownAsset.tsx";

/** Block-level custom node name rendered via `OutputImageGrid` in `nodeRegistry`. */
export const IMAGE_GROUP_NODE = "image-group";
/** 0-based index into the current derived `groups` array. */
export const IMAGE_GROUP_INDEX_ATTR = "index";

export interface MarkdownImageGroupItem {
  readonly attachment: ResourceRef;
  readonly label?: string;
}

export interface DerivedMarkdownImageGroups<TDoc extends MarkdownDocument = MarkdownDocument> {
  readonly document: TDoc;
  readonly groups: readonly (readonly MarkdownImageGroupItem[])[];
}

const EMPTY_GROUPS: readonly (readonly MarkdownImageGroupItem[])[] = Object.freeze([]);

function makeGroupItem(attachment: ResourceRef, rawLabel: string | undefined): MarkdownImageGroupItem {
  const label = rawLabel?.trim();
  return label ? { attachment, label } : { attachment };
}

function isBlankText(node: DocInline): boolean {
  return node.type === "text" && node.text.trim() === "";
}

function extractBoundImage(node: DocInline, context: MarkdownContext): MarkdownImageGroupItem | null {
  if (node.type === "image") {
    const attachment = resolveBoundImage(context, node.src);
    return attachment ? makeGroupItem(attachment, node.alt) : null;
  }
  if (node.type === "custom" && node.name === ASSET_CHIP_NODE) {
    const attachment = resolveBoundImage(context, node.attributes?.rawUrl);
    return attachment ? makeGroupItem(attachment, node.text) : null;
  }
  if (node.type === "strong" || node.type === "emphasis") {
    const nonBlank = node.content.filter((child) => !isBlankText(child));
    if (nonBlank.length === 1) return extractBoundImage(nonBlank[0]!, context);
  }
  return null;
}

function isInterImageSeparator(nodes: readonly DocInline[], start: number, end: number): boolean {
  let raw = "";
  for (let i = start; i < end; i++) {
    const node = nodes[i]!;
    if (node.type === "text") raw += node.text;
    else if (node.type === "break") raw += "\n";
    else return false;
  }
  const trimmed = raw.trim();
  return trimmed === "" || /^[·•∙・|｜/／,，、;；—–]$/.test(trimmed) || (trimmed === "-" && raw !== trimmed);
}

function plainTextOfFormatting(node: DocInline): string | null {
  if (node.type === "text" || node.type === "keyboard") return node.text;
  if (node.type === "code") return node.code;
  if (node.type === "strong" || node.type === "emphasis") {
    let out = "";
    for (const child of node.content) {
      const text = plainTextOfFormatting(child);
      if (text === null) return null;
      out += text;
    }
    return out;
  }
  return null;
}

function isTextLabelPrefix(nodes: readonly DocInline[]): boolean {
  const nonBlank = nodes.filter((node) => !isBlankText(node));
  if (nonBlank.length !== 1) return false;
  const only = nonBlank[0]!;
  if (only.type !== "strong" && only.type !== "emphasis") return false;
  const text = plainTextOfFormatting(only);
  return text !== null && text.trim() !== "";
}

function endsWithColon(node: DocInline | undefined): boolean {
  if (!node || (node.type !== "strong" && node.type !== "emphasis")) return false;
  const text = plainTextOfFormatting(node)?.trimEnd();
  return Boolean(text && (text.endsWith(":") || text.endsWith("：")));
}

function trimPrefixEnd(nodes: readonly DocInline[], stripBreaks: boolean): DocInline[] {
  const out = nodes.slice();
  while (out.length > 0) {
    const tail = out[out.length - 1]!;
    if (tail.type === "break") {
      if (!stripBreaks) break;
      out.pop();
      continue;
    }
    if (tail.type === "text") {
      const trimmed = tail.text.trimEnd();
      if (trimmed === "") {
        out.pop();
        continue;
      }
      if (trimmed !== tail.text) out[out.length - 1] = { type: "text", text: trimmed };
    }
    break;
  }
  return out;
}

function splitParagraphImages(
  content: readonly DocInline[],
  context: MarkdownContext,
): { prefix: DocInline[] | null; images: MarkdownImageGroupItem[] } | null {
  let firstNonBlank = 0;
  while (firstNonBlank < content.length && isBlankText(content[firstNonBlank]!)) firstNonBlank++;
  let lastNonBlank = content.length - 1;
  while (lastNonBlank >= firstNonBlank && isBlankText(content[lastNonBlank]!)) lastNonBlank--;
  if (firstNonBlank > lastNonBlank) return null;

  const lastImage = extractBoundImage(content[lastNonBlank]!, context);
  if (!lastImage) return null;

  const reversed: MarkdownImageGroupItem[] = [lastImage];
  let runStart = lastNonBlank;
  let scan = lastNonBlank - 1;
  while (scan >= firstNonBlank) {
    let candidate = scan;
    while (
      candidate >= firstNonBlank &&
      (content[candidate]!.type === "text" || content[candidate]!.type === "break")
    ) {
      candidate--;
    }
    if (candidate < firstNonBlank) break;
    const prevImage = extractBoundImage(content[candidate]!, context);
    if (!prevImage || !isInterImageSeparator(content, candidate + 1, runStart)) break;
    reversed.push(prevImage);
    runStart = candidate;
    scan = candidate - 1;
  }

  const images = reversed.toReversed();
  if (runStart === firstNonBlank) return { prefix: null, images };

  const rawPrefix = content.slice(0, runStart);
  let trailingStart = rawPrefix.length;
  while (
    trailingStart > 0 &&
    (rawPrefix[trailingStart - 1]!.type === "text" || rawPrefix[trailingStart - 1]!.type === "break")
  ) {
    trailingStart--;
  }
  const beforeTrailing = rawPrefix.slice(0, trailingStart);
  let trailingRaw = "";
  for (let i = trailingStart; i < rawPrefix.length; i++) {
    const node = rawPrefix[i]!;
    trailingRaw += node.type === "break" ? "\n" : node.type === "text" ? node.text : "";
  }
  const hasTrailingBreak = /\n[\s\u00a0\u3000]*$/.test(trailingRaw);
  const trailingTrimmed = trailingRaw.trimEnd();
  const hasColon =
    trailingTrimmed.endsWith(":") ||
    trailingTrimmed.endsWith("：") ||
    (trailingTrimmed === "" && endsWithColon(beforeTrailing.at(-1)));
  const hasLabelLeadIn = trailingTrimmed === "" && isTextLabelPrefix(beforeTrailing);

  if (!hasTrailingBreak && !hasColon && !hasLabelLeadIn) return null;
  const prefix = trimPrefixEnd(rawPrefix, hasTrailingBreak);
  return { prefix: prefix.length > 0 ? prefix : null, images };
}

function rewriteInlineBoundImages(
  inlines: readonly DocInline[],
  context: MarkdownContext,
): { content: DocInline[]; changed: boolean } {
  let changed = false;
  const out = inlines.map((node): DocInline => {
    if (node.type === "image") {
      const bound = resolveBoundImage(context, node.src);
      if (!bound) return node;
      changed = true;
      return {
        type: "custom",
        name: ASSET_CHIP_NODE,
        text: node.alt?.trim() ?? "",
        attributes: { rawUrl: node.src },
      };
    }
    switch (node.type) {
      case "strong":
      case "emphasis":
      case "strikethrough":
      case "underline":
      case "superscript":
      case "subscript":
      case "small":
      case "highlight":
      case "textStyle": {
        const res = rewriteInlineBoundImages(node.content, context);
        if (!res.changed) return node;
        changed = true;
        return { ...node, content: res.content };
      }
      default:
        return node;
    }
  });
  return { content: changed ? out : (inlines as DocInline[]), changed };
}

/**
 * Derives a read-only `TextViewDocument` replacing standalone and lead-in bound image sequences
 * with `IMAGE_GROUP_NODE` custom blocks, and converting remaining ungrouped inline bound images
 * inside paragraphs to compact `ASSET_CHIP_NODE` chips. Returns the original `doc` reference when
 * nothing changes.
 */
export function deriveMarkdownImageGroups<TDoc extends MarkdownDocument>(
  doc: TDoc,
  context: MarkdownContext,
): DerivedMarkdownImageGroups<TDoc> {
  if (!hasBoundImage(context)) {
    return { document: doc, groups: EMPTY_GROUPS };
  }

  const groups: MarkdownImageGroupItem[][] = [];

  const emitGroup = (images: MarkdownImageGroupItem[]): Extract<DocBlock, { type: "custom" }> => {
    const id = groups.length;
    groups.push(images);
    return {
      type: "custom",
      name: IMAGE_GROUP_NODE,
      attributes: { [IMAGE_GROUP_INDEX_ATTR]: String(id) },
    };
  };

  const walkBlocks = (blocks: readonly DocBlock[]): { blocks: DocBlock[]; changed: boolean } => {
    let changed = false;
    const out: DocBlock[] = [];
    let pending: MarkdownImageGroupItem[] = [];

    const flush = () => {
      if (pending.length === 0) return;
      out.push(emitGroup(pending));
      pending = [];
    };

    for (const block of blocks) {
      if (block.type === "custom" && block.name === ASSET_CARD_NODE) {
        const attachment = resolveBoundImage(context, block.attributes?.rawUrl);
        if (attachment) {
          pending.push(makeGroupItem(attachment, block.text));
          changed = true;
          continue;
        }
        flush();
        out.push(block);
        continue;
      }

      if (block.type === "paragraph") {
        const split = splitParagraphImages(block.content, context);
        if (!split) {
          flush();
          const inline = rewriteInlineBoundImages(block.content, context);
          if (inline.changed) {
            changed = true;
            out.push({ ...block, content: inline.content });
          } else {
            out.push(block);
          }
          continue;
        }
        changed = true;
        if (split.prefix) {
          flush();
          const prefix = rewriteInlineBoundImages(split.prefix, context).content;
          out.push({ type: "paragraph", content: prefix, ...(block.align ? { align: block.align } : {}) });
        }
        pending.push(...split.images);
        continue;
      }

      flush();

      if (block.type === "blockquote") {
        const res = walkBlocks(block.children);
        if (res.changed) {
          changed = true;
          out.push({ ...block, children: res.blocks });
        } else {
          out.push(block);
        }
        continue;
      }

      if (block.type === "list") {
        let itemsChanged = false;
        const nextItems = block.items.map((item) => {
          const res = walkBlocks(item.children);
          if (!res.changed) return item;
          itemsChanged = true;
          return { ...item, children: res.blocks };
        });
        if (itemsChanged) {
          changed = true;
          out.push({ ...block, items: nextItems });
        } else {
          out.push(block);
        }
        continue;
      }

      out.push(block);
    }

    flush();
    return { blocks: changed ? out : (blocks as DocBlock[]), changed };
  };

  const res = walkBlocks(doc.blocks);
  return {
    document: res.changed ? ({ ...doc, blocks: res.blocks } as TDoc) : doc,
    groups: groups.length > 0 ? groups : EMPTY_GROUPS,
  };
}
