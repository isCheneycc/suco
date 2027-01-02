import { shouldMiddleTruncateFileLabel } from "./filePresentation.ts";

// Both streamed and settled replies use the same explicit file, delivery, port and web link rules.
// Pure (no NSH imports) so node:test can cover it.

/** Custom node names produced by `transformDocument` and rendered by `MarkdownCustomNode`. */
export const LOCAL_PORT_NODE = "local-port";

export function localPort(url: string): number | null {
  const match = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(?:[/?#]|$)/i.exec(url);
  const port = Number(match?.[1]);
  return port > 0 && port <= 65535 ? port : null;
}

export const WEB_ICON_NODE = "web-icon";
/** Internal attribute stamped on inline custom nodes inside non-body blocks (`h1`–`h6`, `table`, `th`). */
export const INLINE_BLOCK_ATTR = "__sucoBlock";
/** Internal attributes stamped on inline `model` custom nodes that need visual breathing room beside adjacent text/chips. */
export const INLINE_GAP_LEFT_ATTR = "__sucoGapLeft";
export const INLINE_GAP_RIGHT_ATTR = "__sucoGapRight";
export const FILE_REF_NODE = "file-ref";
export const ASSET_CARD_NODE = "asset-card";
export const ASSET_CHIP_NODE = "asset-chip";
function assetLink(url: string) {
  if (url.startsWith("suco://")) return true;
  const target = linkTarget(url);
  return (
    !!target &&
    !target.line &&
    /\.(pdf|html?|csv|tsv|zip|tar|gz|7z|docx?|xlsx?|pptx?|odt|ods|png|jpe?g|gif|webp|mp4|mov|mp3|wav)$/i.test(
      target.path,
    )
  );
}

export interface FileTarget {
  path: string;
  line?: number;
}

/** Formats a `FileTarget` for clipboard copy ("复制路径") without leaking internal schemes. */
export function formatFileTargetPath(target: FileTarget): string {
  return target.line !== undefined ? `${target.path}:${target.line}` : target.path;
}

/** True for external web URLs (`http:` / `https:`); excludes anchors (`#...`), `mailto:`, and local paths. */
export const isExternalWebUrl = (url: string): boolean => /^https?:\/\//i.test(url);

/**
 * A link written as a local path (or a `file:` URL), taken as it says: any name, spaces and other scripts included,
 * with or without an extension. The line comes off the raw link first (`#L12` as a fragment, or `:12` / `:12:3`), so
 * an escaped `#` (`%23`) in a name stays part of it.
 */
function localTarget(raw: string, fileUrl = false): FileTarget | null {
  const hash = raw.indexOf("#");
  const fragment = hash === -1 ? "" : raw.slice(hash + 1);
  let rest = hash === -1 ? raw : raw.slice(0, hash);
  let lineText = /^L(\d+)(?:-L?\d+)?$/.exec(fragment)?.[1];
  if (lineText === undefined) {
    const colon = /:(\d+)(?::\d+)?$/.exec(rest);
    if (colon) {
      lineText = colon[1];
      rest = rest.slice(0, colon.index);
    }
  }
  let path: string;
  try {
    path = decodeURIComponent(rest);
  } catch {
    if (fileUrl) return null;
    path = rest;
  }
  if (path === "" || /[\n\r]/.test(path)) return null;
  return lineText === undefined ? { path } : { path, line: Number(lineText) };
}

/**
 * What a pressed link opens: a file (a `file:` URL, or a link that is a path) or `null` for a link
 * to elsewhere (a web page…), which opens as a URL. A bare name with a line (`README.md:12`) is a file, not a scheme.
 */
export function linkTarget(url: string): FileTarget | null {
  // `file:///path` and `file://localhost/path` (case-insensitive scheme): accept local authority only.
  if (/^file:/i.test(url)) {
    const match = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(url);
    return match ? localTarget(match[1]!, true) : null;
  }
  // A bare name with a line (`README.md:12`, `Makefile:12`) reads like a scheme; a host and port does not count.
  if (/^[\w.@+-]+:\d+(?::\d+)?$/.test(url) && !/^localhost:/i.test(url)) return localTarget(url);
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("#") || url.startsWith("//")) return null;
  return localTarget(url);
}

/** Only an explicit host path can be handed off to local file navigation after asset resolution. */
export function isHostFilePath(path: string): boolean {
  return (
    (path.startsWith("/") || path.startsWith("~/")) &&
    !path.endsWith("/") &&
    !path.split("/").includes("..") &&
    !/[\\\p{Cc}]/u.test(path)
  );
}

// ---------- AST transformation for finalized NSH TextViewDocument ----------
// Structural mirrors of `nsh/base`'s `TextViewDocument` / `TextViewBlock` / `TextViewInline` (no NSH import so
// `tsconfig.test.json` and `node:test` can cover all AST transformations cleanly).

export interface DocCustomNode {
  name: string;
  attributes?: Record<string, string>;
  text?: string;
  data?: unknown;
  children?: DocBlock[];
  content?: DocInline[];
}

export type DocInline =
  | { type: "text"; text: string }
  | {
      type: "strong" | "emphasis" | "strikethrough" | "underline" | "superscript" | "subscript" | "small";
      content: DocInline[];
    }
  | { type: "highlight"; content: DocInline[]; color?: string }
  | { type: "textStyle"; content: DocInline[]; color?: string }
  | { type: "code"; code: string }
  | { type: "keyboard"; text: string }
  | { type: "link"; url: string; title?: string; content: DocInline[] }
  | {
      type: "image";
      src: string;
      alt?: string;
      title?: string;
      width?: number | `${number}%`;
      height?: number | `${number}%`;
    }
  | { type: "math"; tex: string }
  | { type: "break" }
  | { type: "footnoteReference"; label: string; index: number }
  | ({ type: "custom" } & DocCustomNode);

export type DocBlock =
  | { type: "paragraph"; content: DocInline[]; align?: "left" | "center" | "right" }
  | {
      type: "heading";
      level: 1 | 2 | 3 | 4 | 5 | 6;
      content: DocInline[];
      anchor?: string;
      align?: "left" | "center" | "right";
    }
  | { type: "blockquote"; children: DocBlock[]; alert?: "note" | "tip" | "important" | "warning" | "caution" }
  | {
      type: "list";
      ordered?: boolean;
      start?: number;
      loose?: boolean;
      items: { checked?: boolean; children: DocBlock[] }[];
    }
  | {
      type: "codeBlock";
      id?: string;
      language?: string;
      meta?: string;
      code: string;
      content?: DocInline[];
      wrap?: boolean;
    }
  | { type: "math"; tex: string }
  | {
      type: "table";
      align?: ("none" | "left" | "center" | "right")[];
      head: { content: DocInline[]; colspan?: number }[];
      rows?: { content: DocInline[]; colspan?: number }[][];
    }
  | { type: "rule" }
  | { type: "details"; open?: boolean; summary: DocInline[]; children: DocBlock[] }
  | ({ type: "custom" } & DocCustomNode);

export interface DocFootnote {
  label: string;
  index: number;
  children: DocBlock[];
}

export interface MarkdownDocument {
  blocks: DocBlock[];
  footnotes?: DocFootnote[];
}

export interface TransformDocumentOptions {
  /** Convert explicit local file/asset links into `file-ref` / `asset-*` nodes (default `true`). */
  files?: boolean;
  /**
   * Compact inline-chip mode for user message bubbles: converts Markdown images (`![alt](target)`) and local
   * file/asset links (`[label](report.pdf)`, `[a](src/a.ts)`) into inline chips (`file-ref` or `asset-chip` for
   * `suco://` URIs) without promoting them to block cards.
   */
  inlineFileLinks?: boolean;
  /** Raw source of the current stream. Only its trailing block may still grow. */
  streamingSource?: string;
}

/** True when inline content consists solely of image(s) (matching NSH's `only_images` exemption). */
function isImageOnlyContent(content: readonly DocInline[]): boolean {
  if (content.length === 0) return false;
  return content.every((node) => {
    if (node.type === "image") return true;
    if (node.type === "link") return isImageOnlyContent(node.content);
    return false;
  });
}

/** True when inline content contains any image node (e.g. mixed image + text inside a link). */
function containsImage(content: readonly DocInline[]): boolean {
  for (const node of content) {
    if (node.type === "image") return true;
    if ("content" in node && Array.isArray(node.content) && containsImage(node.content)) return true;
  }
  return false;
}

/** Extracts plain text from an inline tree to build the `file-ref` display label. */
function plainInlineText(content: readonly DocInline[]): string {
  let out = "";
  for (const node of content) {
    switch (node.type) {
      case "text":
        out += node.text;
        break;
      case "code":
        out += node.code;
        break;
      case "keyboard":
        out += node.text;
        break;
      case "break":
        out += "\n";
        break;
      case "custom":
        out += node.content ? plainInlineText(node.content) : (node.text ?? "");
        break;
      default:
        if ("content" in node && Array.isArray(node.content)) out += plainInlineText(node.content);
        break;
    }
  }
  return out;
}

function makeFileRefNode(
  label: string,
  target: FileTarget,
  rawUrl: string,
  media = false,
): Extract<DocInline, { type: "custom" }> {
  return {
    type: "custom",
    name: FILE_REF_NODE,
    text: label,
    attributes: {
      path: target.path,
      ...(target.line !== undefined ? { line: String(target.line) } : {}),
      rawUrl,
      ...(media ? { media: "1" } : {}),
    },
  };
}

function fileNameFromUrl(url: string): string {
  const clean = url.split(/[?#]/)[0]!;
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const tail = slash >= 0 ? clean.slice(slash + 1) : clean;
  try {
    return decodeURIComponent(tail) || url;
  } catch {
    return tail || url;
  }
}

/** Plain text of an inline subtree including image alt/filename fallbacks (used for user-bubble inline chips). */
function plainInlineTextWithImages(content: readonly DocInline[]): string {
  let out = "";
  for (const node of content) {
    if (node.type === "image") {
      out += node.alt?.trim() || fileNameFromUrl(node.src);
    } else if ("content" in node && Array.isArray(node.content)) {
      out += plainInlineTextWithImages(node.content);
    } else {
      out += plainInlineText([node]);
    }
  }
  return out;
}

type NonBodyBlockKind = "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "table" | "th";

function makeUserImageChip(url: string, label: string, blockKind?: NonBodyBlockKind, media = true): DocInline {
  const text = label.trim() || fileNameFromUrl(url) || url;
  if (url.startsWith("suco://")) {
    return {
      type: "custom",
      name: ASSET_CHIP_NODE,
      text,
      attributes: { rawUrl: url },
    };
  }
  const target = linkTarget(url);
  if (target) return makeFileRefNode(text, target, url, media);
  if (isExternalWebUrl(url)) {
    return withWebIcon({ type: "link", url, content: [{ type: "text", text }] }, blockKind);
  }
  return { type: "text", text };
}

function flattenImagesToText(inlines: readonly DocInline[]): DocInline[] {
  return inlines.map((node): DocInline => {
    if (node.type === "image") {
      return { type: "text", text: node.alt?.trim() || fileNameFromUrl(node.src) };
    }
    if ("content" in node && Array.isArray(node.content)) {
      return { ...node, content: flattenImagesToText(node.content) } as DocInline;
    }
    return node;
  });
}

function stampInlineBlock(node: DocInline, blockKind?: NonBodyBlockKind): DocInline {
  if (!blockKind || node.type !== "custom") return node;
  return { ...node, attributes: { ...node.attributes, [INLINE_BLOCK_ATTR]: blockKind } };
}

// Keep the label in the native link for selection, search, wrapping and the URL menu.
// An empty decorative node contributes no UTF-16 units to the document.
function withWebIcon(link: Extract<DocInline, { type: "link" }>, blockKind?: NonBodyBlockKind): DocInline {
  const icon = stampInlineBlock({ type: "custom", name: WEB_ICON_NODE, text: "" }, blockKind);
  return { ...link, content: [icon, ...link.content] };
}

function transformInlines(
  inlines: readonly DocInline[],
  files: boolean,
  inlineFileLinks: boolean,
  streamingSource?: string,
  blockKind?: NonBodyBlockKind,
): DocInline[] {
  return inlines.map((node, index): DocInline => {
    const end = index === inlines.length - 1 ? streamingSource : undefined;
    switch (node.type) {
      case "custom":
        return stampInlineBlock(node, blockKind);
      case "image": {
        if (!inlineFileLinks) return node;
        return stampInlineBlock(makeUserImageChip(node.src, node.alt ?? "", blockKind, true), blockKind);
      }
      case "link": {
        // Bare autolinks can be recognised before the last digit of a port arrives.
        if (end?.endsWith(node.url) && plainInlineText(node.content) === node.url)
          return { type: "text", text: node.url };
        // Pure image links (`[![shot](a.png)](b.png)` or `[![shot](a.png)](source.ts)`):
        // replies keep them untouched; user bubbles render them as compact inline chips or external links
        // without marking the outer link target as Markdown image syntax (`media`).
        if (isImageOnlyContent(node.content)) {
          if (!inlineFileLinks) return node;
          const label = plainInlineTextWithImages(node.content);
          return stampInlineBlock(makeUserImageChip(node.url, label, blockKind, false), blockKind);
        }

        if (files && !containsImage(node.content)) {
          if (assetLink(node.url))
            return stampInlineBlock(
              {
                type: "custom",
                name: ASSET_CHIP_NODE,
                text: plainInlineText(node.content),
                attributes: { rawUrl: node.url },
              },
              blockKind,
            );
          const target = linkTarget(node.url);
          if (target) {
            const label = plainInlineText(node.content) || formatFileTargetPath(target);
            return stampInlineBlock(makeFileRefNode(label, target, node.url), blockKind);
          }
        }

        if (!files && inlineFileLinks) {
          const label = containsImage(node.content)
            ? plainInlineTextWithImages(node.content)
            : plainInlineText(node.content);
          if (node.url.startsWith("suco://")) {
            return stampInlineBlock(
              {
                type: "custom",
                name: ASSET_CHIP_NODE,
                text: label.trim() || fileNameFromUrl(node.url),
                attributes: { rawUrl: node.url },
              },
              blockKind,
            );
          }
          const target = linkTarget(node.url);
          if (target) {
            const resolvedLabel = label || formatFileTargetPath(target);
            return stampInlineBlock(makeFileRefNode(resolvedLabel, target, node.url), blockKind);
          }
        }

        if (!inlineFileLinks && containsImage(node.content)) return node;
        const link =
          inlineFileLinks && containsImage(node.content)
            ? { ...node, content: flattenImagesToText(node.content) }
            : node;
        const port = files && !inlineFileLinks ? localPort(link.url) : null;
        if (port !== null)
          return stampInlineBlock(
            {
              type: "custom",
              name: LOCAL_PORT_NODE,
              text: plainInlineText(link.content) || link.url,
              attributes: { rawUrl: link.url, port: String(port) },
            },
            blockKind,
          );
        return isExternalWebUrl(link.url) && link.content.length ? withWebIcon(link, blockKind) : link;
      }
      case "strong":
      case "emphasis":
      case "strikethrough":
      case "underline":
      case "superscript":
      case "subscript":
      case "small":
      case "highlight":
      case "textStyle":
        return { ...node, content: transformInlines(node.content, files, inlineFileLinks, end, blockKind) };
      default:
        return node;
    }
  });
}

// Characters that already provide visual separation before a model chip (opening brackets/quotes and fullwidth
// CJK punctuation with built-in trailing whitespace).
export const NO_GAP_LEFT_CHARS: ReadonlySet<string> = new Set("([{\"'‘“（【「『《〈〔，。、：；！？—…·");
// Characters that already provide visual separation after a model chip (closing brackets/quotes, punctuation, and
// fullwidth opening brackets/quotes with built-in leading whitespace).
const NO_GAP_RIGHT_CHARS = new Set(")]}'\"’”）】」』》〉〕,.;:!?，。、：；！？—…·（【「『《〈〔“‘");

type VisibleInlineToken =
  | { kind: "text"; text: string }
  | { kind: "break" }
  | { kind: "model"; modelIndex: number }
  | { kind: "chip" };

function isTransparentInlineWrapper(node: DocInline): node is Extract<
  DocInline,
  {
    type:
      | "strong"
      | "emphasis"
      | "strikethrough"
      | "underline"
      | "superscript"
      | "subscript"
      | "small"
      | "highlight"
      | "textStyle"
      | "link";
  }
> {
  switch (node.type) {
    case "strong":
    case "emphasis":
    case "strikethrough":
    case "underline":
    case "superscript":
    case "subscript":
    case "small":
    case "highlight":
    case "textStyle":
    case "link":
      return true;
    default:
      return false;
  }
}

function hasModelInline(inlines: readonly DocInline[]): boolean {
  for (const node of inlines) {
    if (node.type === "custom" && node.name === "model") return true;
    if (isTransparentInlineWrapper(node) && hasModelInline(node.content)) return true;
  }
  return false;
}

function needsGapBefore(prev: VisibleInlineToken | undefined): boolean {
  if (!prev || prev.kind === "break" || prev.kind === "model") return false;
  if (prev.kind === "chip") return true;
  const lastChar = [...prev.text].at(-1);
  if (!lastChar) return false;
  return !/\s/u.test(lastChar) && !NO_GAP_LEFT_CHARS.has(lastChar);
}

function needsGapAfter(next: VisibleInlineToken | undefined): boolean {
  if (!next || next.kind === "break") return false;
  if (next.kind === "model" || next.kind === "chip") return true;
  const firstChar = [...next.text][0];
  if (!firstChar) return false;
  return !/\s/u.test(firstChar) && !NO_GAP_RIGHT_CHARS.has(firstChar);
}

/**
 * Stamps conditional visual spacing attributes (`INLINE_GAP_LEFT_ATTR` / `INLINE_GAP_RIGHT_ATTR`) on inline `model`
 * nodes based on their adjacent visible tokens across transparent formatting wrappers, without inserting spaces or
 * mutating text/copy offsets.
 */
export function stampModelInlineGaps(inlines: DocInline[]): DocInline[] {
  if (!hasModelInline(inlines)) return inlines;

  const tokens: VisibleInlineToken[] = [];
  let modelCount = 0;
  const collect = (nodes: readonly DocInline[]) => {
    for (const node of nodes) {
      if (isTransparentInlineWrapper(node)) {
        collect(node.content);
        continue;
      }
      switch (node.type) {
        case "text":
          if (node.text !== "") tokens.push({ kind: "text", text: node.text });
          break;
        case "code":
          if (node.code !== "") tokens.push({ kind: "text", text: node.code });
          break;
        case "math":
          if (node.tex !== "") tokens.push({ kind: "text", text: node.tex });
          break;
        case "break":
          tokens.push({ kind: "break" });
          break;
        case "custom":
          if (node.name === WEB_ICON_NODE) break;
          if (node.name === "model") {
            tokens.push({ kind: "model", modelIndex: modelCount++ });
          } else if (node.name === "command") {
            if (node.text) tokens.push({ kind: "text", text: node.text });
          } else {
            tokens.push({ kind: "chip" });
          }
          break;
        case "image":
        case "footnoteReference":
        case "keyboard":
          tokens.push({ kind: "chip" });
          break;
      }
    }
  };
  collect(inlines);

  const gaps: { left: boolean; right: boolean }[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== "model") continue;
    gaps[token.modelIndex] = {
      left: needsGapBefore(tokens[i - 1]),
      right: needsGapAfter(tokens[i + 1]),
    };
  }

  let nextModel = 0;
  const rewrite = (nodes: DocInline[]): DocInline[] => {
    let changed = false;
    const out = nodes.map((node): DocInline => {
      if (isTransparentInlineWrapper(node)) {
        const nextContent = rewrite(node.content);
        if (nextContent !== node.content) {
          changed = true;
          return { ...node, content: nextContent };
        }
        return node;
      }
      if (node.type === "custom" && node.name === "model") {
        const gap = gaps[nextModel++] ?? { left: false, right: false };
        if (!gap.left && !gap.right) return node;
        changed = true;
        return {
          ...node,
          attributes: {
            ...node.attributes,
            ...(gap.left ? { [INLINE_GAP_LEFT_ATTR]: "1" } : {}),
            ...(gap.right ? { [INLINE_GAP_RIGHT_ATTR]: "1" } : {}),
          },
        };
      }
      return node;
    });
    return changed ? out : nodes;
  };

  return rewrite(inlines);
}

function transformBlockInlines(
  inlines: readonly DocInline[],
  files: boolean,
  inlineFileLinks: boolean,
  streamingSource?: string,
  blockKind?: NonBodyBlockKind,
): DocInline[] {
  return stampModelInlineGaps(transformInlines(inlines, files, inlineFileLinks, streamingSource, blockKind));
}

function transformBlocks(
  blocks: readonly DocBlock[],
  files: boolean,
  inlineFileLinks: boolean,
  streamingSource?: string,
): DocBlock[] {
  return blocks.map((block, index): DocBlock => {
    const end = index === blocks.length - 1 ? streamingSource : undefined;
    switch (block.type) {
      case "paragraph": {
        const content = transformBlockInlines(block.content, files, inlineFileLinks, end);
        // A following word or soft break can still make this a sentence.
        if (files && (end === undefined || /\n[ \t]*\r?\n[ \t]*$/.test(end))) {
          const nonBlank = content.filter((n) => n.type !== "text" || n.text.trim());
          if (nonBlank.length === 1 && nonBlank[0]!.type === "custom" && nonBlank[0]!.name === ASSET_CHIP_NODE)
            return { ...nonBlank[0]!, name: ASSET_CARD_NODE };
        }
        return { ...block, content };
      }
      case "heading": {
        const level = Math.min(6, Math.max(1, Math.round(block.level || 4))) as 1 | 2 | 3 | 4 | 5 | 6;
        return { ...block, content: transformBlockInlines(block.content, files, inlineFileLinks, end, `h${level}`) };
      }
      case "blockquote":
        return { ...block, children: transformBlocks(block.children, files, inlineFileLinks, end) };
      case "list":
        return {
          ...block,
          items: block.items.map((item, i) => ({
            ...item,
            children: transformBlocks(
              item.children,
              files,
              inlineFileLinks,
              i === block.items.length - 1 ? end : undefined,
            ),
          })),
        };
      case "table":
        return {
          ...block,
          head: block.head.map((cell, i) => ({
            ...cell,
            content: transformBlockInlines(
              cell.content,
              files,
              inlineFileLinks,
              !block.rows?.length && i === block.head.length - 1 ? end : undefined,
              "th",
            ),
          })),
          ...(block.rows
            ? {
                rows: block.rows.map((row, i, rows) =>
                  row.map((cell, j) => ({
                    ...cell,
                    content: transformBlockInlines(
                      cell.content,
                      files,
                      inlineFileLinks,
                      i === rows.length - 1 && j === row.length - 1 ? end : undefined,
                      "table",
                    ),
                  })),
                ),
              }
            : {}),
        };
      case "details":
        return {
          ...block,
          summary: transformBlockInlines(block.summary, files, inlineFileLinks),
          children: transformBlocks(block.children, files, inlineFileLinks, end),
        };
      case "custom":
        return {
          ...block,
          ...(block.content ? { content: transformBlockInlines(block.content, files, inlineFileLinks, end) } : {}),
          ...(block.children ? { children: transformBlocks(block.children, files, inlineFileLinks, end) } : {}),
        };
      case "codeBlock":
      case "math":
      case "rule":
        return block;
    }
  });
}

/**
 * Recursively transforms a parsed `TextViewDocument`:
 * - When `files` is true (default), converts explicit local file/asset links into `file-ref` / `asset-*` nodes.
 * - When `files` is false and `inlineFileLinks` is true (user message bubbles), converts images and local file/asset links
 *   into compact inline chips without promoting block cards.
 * - Leaves inline code, `codeBlock`, `math`, and `rule` untouched.
 */
export function transformDocument<D extends MarkdownDocument>(doc: D, options: TransformDocumentOptions = {}): D {
  const files = options.files ?? true;
  const inlineFileLinks = options.inlineFileLinks ?? false;
  if (!files && !inlineFileLinks) return doc;
  return {
    ...doc,
    blocks: transformBlocks(doc.blocks, files, inlineFileLinks, options.streamingSource),
    ...(doc.footnotes
      ? {
          footnotes: doc.footnotes.map((fn) => ({
            ...fn,
            children: transformBlocks(fn.children, files, inlineFileLinks),
          })),
        }
      : {}),
  };
}

/** Plain reading preview for collapsed plans, from the same Markdown tree as the expanded view. */
export function markdownSummary(document: MarkdownDocument): string {
  const lines: string[] = [];
  function visit(blocks: DocBlock[]) {
    for (const block of blocks) {
      if (lines.length >= 4) return;
      switch (block.type) {
        case "heading":
        case "paragraph":
          lines.push(plainInlineText(block.content).trim());
          break;
        case "blockquote":
          visit(block.children);
          break;
        case "list":
          for (const item of block.items) {
            visit(item.children);
            if (lines.length >= 4) return;
          }
          break;
        case "details":
          lines.push(plainInlineText(block.summary));
          visit(block.children);
          break;
        case "codeBlock":
          lines.push(block.code);
          break;
        case "math":
          lines.push(block.tex);
          break;
        case "table":
          for (const row of [block.head, ...(block.rows ?? [])]) {
            lines.push(row.map((cell) => plainInlineText(cell.content)).join("  "));
            if (lines.length >= 4) return;
          }
          break;
        case "custom":
          if (block.text) lines.push(block.text);
          if (block.children) visit(block.children);
          break;
        case "rule":
          break;
      }
    }
  }
  visit(document.blocks);
  return lines.filter(Boolean).join("\n");
}

/** Default maximum width (pt) for inline `file-ref` / `asset-chip` attachments inside replies (`!inBubble`). */
export const INLINE_REF_MAX_WIDTH = 260;
/** Default maximum width (pt) for inline `file-ref` / `asset-chip` attachments inside user bubbles (`inBubble`). */
export const INLINE_REF_BUBBLE_MAX_WIDTH = 260;
const INLINE_REF_MIN_WIDTH = 120;
const INLINE_REF_TRAILING_RESERVE = 32;
const INLINE_REF_BUBBLE_RESERVE = 24;
const INLINE_REF_DEFAULT_CHROME_WIDTH = 26;

const BASE_FILE_EXTENSION_RE = /[^\s.](?:\.(?:test|spec|d))?(?:\.7z|\.[A-Za-z][A-Za-z0-9]{0,9})$/;

/**
 * Computes the horizontal width ceiling (pt) for inline `file-ref` / `asset-chip` attachments:
 * caps at `260pt` in replies and user bubbles and shrinks cleanly inside narrower containers.
 */
export function inlineRefMaxWidth(
  containerWidth?: number,
  inBubble = false,
  ceiling = inBubble ? INLINE_REF_BUBBLE_MAX_WIDTH : INLINE_REF_MAX_WIDTH,
): number {
  if (containerWidth === undefined || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return ceiling;
  }
  const available = Math.floor(containerWidth);
  if (available <= 0) return ceiling;
  const reserve = inBubble ? INLINE_REF_BUBBLE_RESERVE : INLINE_REF_TRAILING_RESERVE;
  const reserved = Math.max(INLINE_REF_MIN_WIDTH, available - reserve);
  return Math.min(ceiling, available, reserved);
}

function isWideCodePoint(code: number): boolean {
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      code >= 0x1f300)
  );
}

function estimateCharWidth(ch: string, mono: boolean, fontSize: number): number {
  if (ch === "…") return fontSize * (mono ? 0.78 : 0.88);
  const code = ch.codePointAt(0) ?? 0;
  if (isWideCodePoint(code)) return fontSize * (mono ? 1.08 : 1.04);
  // Bundled Katagami Mono advances slightly wider than standard 0.6em (~0.66em); keep conservative so native
  // `line-clamp-1` never clips the preserved extension or `:line` suffix.
  if (mono) return fontSize * 0.68;
  if ("ilI1.,:;'!|/()- ".includes(ch)) return fontSize * 0.36;
  if ("mwMW@%".includes(ch)) return fontSize * 0.86;
  if (code >= 0x41 && code <= 0x5a) return fontSize * 0.68;
  return fontSize * 0.56;
}

function estimateTextWidth(text: string, mono: boolean, fontSize: number): number {
  let width = 0;
  for (const ch of text) width += estimateCharWidth(ch, mono, fontSize);
  return width;
}

function estimateLineSuffixWidth(lineSuffix: string, mono: boolean, fontSize: number): number {
  if (mono) return estimateTextWidth(lineSuffix, true, fontSize);
  // `InlineFileLabel` renders line suffixes at `90%` font size with `tabular-nums`, where every digit (`0`-`9`)
  // shares a uniform tabular advance (~0.623em in bundled Figtree Regular) and `:` advances ~0.253em.
  const suffixSize = fontSize * 0.9;
  let width = 0;
  for (const ch of lineSuffix) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x30 && code <= 0x39) width += suffixSize * 0.63;
    else if (ch === ":") width += suffixSize * 0.27;
    else width += estimateCharWidth(ch, false, suffixSize);
  }
  return width;
}

export interface TruncateInlineFileLabelOptions {
  /** Total available width (pt) of the inline attachment box (including icon and horizontal padding). */
  maxWidth: number;
  /** True when rendered in monospace (`codeFont()`); false when rendered in proportional `readingFont()`. */
  mono: boolean;
  /** Font size in pt (e.g. `codeStyle().size` or reply reading size). */
  fontSize: number;
  /** Optional trailing `:12` / `#L12` suffix rendered alongside `base` (reserved untouched from the width budget). */
  lineSuffix?: string;
  /** Non-text horizontal chrome width in pt (12pt icon + gap + padding; defaults to 24pt). */
  chromeWidth?: number;
}

/**
 * Pre-truncates an inline file/asset display label to fit within `maxWidth` so the rendered `<View>` wraps tightly
 * around the resulting text (`fit-content`) without CoreText/Taffy leaving dead whitespace on the right edge.
 * For file paths and filenames with extensions, truncates in the middle while prioritizing the full basename and
 * document suffix; for natural-language prose anchors without extensions, truncates cleanly at the end.
 */
export function truncateInlineFileLabel(base: string, options: TruncateInlineFileLabelOptions): string {
  const { maxWidth, mono, fontSize, lineSuffix = "", chromeWidth = INLINE_REF_DEFAULT_CHROME_WIDTH } = options;
  if (!base || !Number.isFinite(maxWidth) || maxWidth <= 0 || !Number.isFinite(fontSize) || fontSize <= 0) {
    return base;
  }
  const suffixWidth = lineSuffix ? estimateLineSuffixWidth(lineSuffix, mono, fontSize) : 0;
  const budget = maxWidth - chromeWidth - suffixWidth;
  if (budget <= 0) return base;
  if (estimateTextWidth(base, mono, fontSize) <= budget) return base;

  const middle = shouldMiddleTruncateFileLabel(lineSuffix ? `${base}${lineSuffix}` : base, mono);
  if (!middle) {
    const chars = Array.from(base);
    if (chars.length <= 1) return base;
    const ellipsisWidth = estimateCharWidth("…", mono, fontSize);
    let used = ellipsisWidth;
    let count = 0;
    for (let i = 0; i < chars.length; i++) {
      const next = estimateCharWidth(chars[i]!, mono, fontSize);
      if (count > 0 && used + next > budget) break;
      used += next;
      count += 1;
    }
    return count >= chars.length ? base : `${chars.slice(0, count).join("")}…`;
  }

  const extMatch = BASE_FILE_EXTENSION_RE.exec(base);
  const ext = extMatch ? extMatch[0].slice(1) : "";
  const stem = ext ? base.slice(0, base.length - ext.length) : base;
  const chars = Array.from(stem);
  if (chars.length <= 1) return base;

  const format = (h: number, t: number) =>
    `${chars.slice(0, h).join("")}…${t > 0 ? chars.slice(chars.length - t).join("") : ""}${ext}`;
  const fits = (candidate: string) => estimateTextWidth(candidate, mono, fontSize) <= budget;

  let head = 1;
  let tail = 0;

  // Preserve the entire basename (`/filename.ext`) when it fits before growing the leading directory prefix.
  const slashIdx = Math.max(chars.lastIndexOf("/"), chars.lastIndexOf("\\"));
  if (slashIdx >= 0) {
    const baseTail = chars.length - slashIdx;
    if (baseTail < chars.length && fits(format(1, baseTail))) {
      tail = baseTail;
    }
  }

  if (!fits(format(head, tail))) {
    if (ext && fits(`…${ext}`)) return `…${ext}`;
    return format(1, 0);
  }

  // Grow both ends with a slight tail bias so filename characters remain legible before early directory characters.
  while (head + tail < chars.length - 1) {
    const preferHead = tail > head * 1.35;
    if (preferHead && fits(format(head + 1, tail))) {
      head += 1;
    } else if (fits(format(head, tail + 1))) {
      tail += 1;
    } else if (!preferHead && fits(format(head + 1, tail))) {
      head += 1;
    } else {
      break;
    }
  }

  return format(head, tail);
}

/**
 * Counts block-level custom extension nodes named `name` inside a finalized `MarkdownDocument` AST (R2-M5),
 * walking `blocks`, `blockquote`, `list`, `details`, `custom.children`, and `footnotes` in document order.
 */
export function countDocumentCustomBlocks(document: MarkdownDocument, name: string): number {
  let count = 0;
  const walk = (blocks: readonly DocBlock[]) => {
    for (const block of blocks) {
      if (block.type === "custom") {
        if (block.name === name) count += 1;
        if (block.children) walk(block.children);
      } else if (block.type === "blockquote" || block.type === "details") {
        walk(block.children);
      } else if (block.type === "list") {
        for (const item of block.items) walk(item.children);
      }
    }
  };
  walk(document.blocks);
  if (document.footnotes) {
    for (const fn of document.footnotes) walk(fn.children);
  }
  return count;
}
