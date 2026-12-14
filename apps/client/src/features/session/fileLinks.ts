// File paths & links in replies: pressing one opens it in the user's editor. During streaming, inline code
// spans that read as paths become `suco-file:` links; once finalized, `transformDocument` rewrites local file links and
// file-path code spans into inline `file-ref` custom nodes (transparent background, category-tinted 12pt icon, muted
// `:line` suffix, native editor/copy-path context menu) and appends trailing `ext-icon` nodes to external HTTP(S) links.
// Pure (no NSH imports) so node:test can cover it.
import { scanMarkdownFences } from "../../stores/conversation.ts";

/** The scheme of the links made for code spans during streaming: never a real site's. */
export const FILE_LINK_SCHEME = "suco-file:";

/** Custom node names produced by `transformDocument` and rendered by `MarkdownCustomNode`. */
export const FILE_REF_NODE = "file-ref";
export const EXT_ICON_NODE = "ext-icon";

/** Extensions a bare name (no folder) must have to count as a file: `process.env` and `e.g.` are not files. */
const KNOWN_EXTENSIONS = new Set(
  (
    "ts tsx js jsx mjs cjs json jsonc md mdx css scss less html htm yml yaml toml ini rs go py rb java kt kts swift " +
    "c h cc cpp hpp m mm cs php sh zsh bash fish txt lock sql vue svelte astro xml gradle plist csv tsv pdf zip tar gz"
  ).split(" "),
);

const PATH =
  /^(?:~\/|\.{1,2}\/|\/)?(?:[\w.@+-]+\/)*[\w.@+-]*[\w@+-]\.([A-Za-z][A-Za-z0-9]{0,9})(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)?$/;

const LINE_SUFFIX_RE = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/;

export interface FileTarget {
  path: string;
  line?: number;
}

/** Formats a `FileTarget` for clipboard copy ("复制路径") without leaking internal schemes. */
export function formatFileTargetPath(target: FileTarget): string {
  return target.line !== undefined ? `${target.path}:${target.line}` : target.path;
}

/** Splits a display label into its main text and optional trailing `:12` / `:12:3` / `#L12` / `#L12-L20` suffix. */
export function splitLineSuffix(label: string): { base: string; lineSuffix: string } {
  const match = LINE_SUFFIX_RE.exec(label);
  if (!match || match.index === 0) return { base: label, lineSuffix: "" };
  return { base: label.slice(0, match.index), lineSuffix: match[0] };
}

/** True for external web URLs (`http:` / `https:`); excludes anchors (`#...`), `mailto:`, and local paths. */
export const isExternalWebUrl = (url: string): boolean => /^https?:\/\//i.test(url);

/** The 9 file categories mapped to distinct 12/16pt icons and semantic light tints. */
export type FileCategory = "code" | "text" | "config" | "data" | "media" | "shell" | "archive" | "folder" | "file";

export interface FileCategoryMeta {
  readonly icon:
    | "fileCode"
    | "fileText"
    | "fileConfig"
    | "fileData"
    | "fileMedia"
    | "terminal"
    | "archive"
    | "folder"
    | "file";
  readonly color: string;
}

export const FILE_CATEGORY_META: Record<FileCategory, FileCategoryMeta> = {
  code: { icon: "fileCode", color: "text-chart-3" },
  text: { icon: "fileText", color: "text-link" },
  config: { icon: "fileConfig", color: "text-warning" },
  data: { icon: "fileData", color: "text-success" },
  media: { icon: "fileMedia", color: "text-chart-4" },
  shell: { icon: "terminal", color: "text-muted-foreground" },
  archive: { icon: "archive", color: "text-warning" },
  folder: { icon: "folder", color: "text-file" },
  file: { icon: "file", color: "text-file" },
};

const CODE_EXTS = new Set(
  (
    "ts tsx mts cts js jsx mjs cjs rs go py pyi rb java kt kts swift c h cc cpp cxx hpp hxx m mm cs php " +
    "vue svelte astro dart scala ex exs erl hs ml r lua zig nim v clj cljs lisp scm css scss sass less html htm wasm proto"
  ).split(" "),
);
const TEXT_EXTS = new Set("md mdx txt rst org adoc tex rtf doc docx pdf log".split(" "));
const CONFIG_EXTS = new Set(
  (
    "json jsonc json5 yml yaml toml ini cfg conf env properties plist gradle lock " +
    "editorconfig gitignore dockerignore npmrc nvmrc eslintrc prettierrc babelrc"
  ).split(" "),
);
const DATA_EXTS = new Set(
  "sql csv tsv db sqlite sqlite3 parquet avro arrow graphql gql prisma xml ndjson jsonl xls xlsx".split(" "),
);
const MEDIA_EXTS = new Set(
  "png jpg jpeg gif webp svg ico bmp tiff tif avif heic mp4 mov webm mkv avi mp3 wav flac m4a ogg aac woff woff2 ttf otf eot".split(
    " ",
  ),
);
const SHELL_EXTS = new Set("sh bash zsh fish ksh csh bat cmd ps1 psm1 awk sed".split(" "));
const ARCHIVE_EXTS = new Set("zip tar gz tgz bz2 xz 7z rar dmg pkg deb rpm apk ipa jar war ear whl".split(" "));

const TEXT_BASENAMES = new Set([
  "readme",
  "license",
  "licence",
  "changelog",
  "contributing",
  "authors",
  "notice",
  "todo",
]);
const CONFIG_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  "cmakelists.txt",
  "gemfile",
  "podfile",
  "procfile",
  "rakefile",
  "vagrantfile",
  "justfile",
  ".env",
  ".gitignore",
  ".gitattributes",
  ".dockerignore",
  ".npmrc",
  ".nvmrc",
  ".editorconfig",
  ".prettierrc",
  ".eslintrc",
]);

/** Classifies a file path or filename into one of 9 visual categories (pure, case-insensitive). */
export function fileCategory(path: string): FileCategory {
  const clean = path.trim().replace(LINE_SUFFIX_RE, "");
  if (clean.endsWith("/") || clean.endsWith("\\")) return "folder";
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = (slash >= 0 ? clean.slice(slash + 1) : clean).toLowerCase();
  if (base === "") return "file";
  if (CONFIG_BASENAMES.has(base) || base.startsWith(".env.")) return "config";
  if (TEXT_BASENAMES.has(base)) return "text";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "file";
  const ext = base.slice(dot + 1);
  if (CODE_EXTS.has(ext)) return "code";
  if (TEXT_EXTS.has(ext)) return "text";
  if (CONFIG_EXTS.has(ext)) return "config";
  if (DATA_EXTS.has(ext)) return "data";
  if (MEDIA_EXTS.has(ext)) return "media";
  if (SHELL_EXTS.has(ext)) return "shell";
  if (ARCHIVE_EXTS.has(ext)) return "archive";
  return "file";
}

/** A path with an optional line (`:12`, `:12:3`, `#L12`), or `null` when the text does not read as a file. */
export function asFileTarget(text: string): FileTarget | null {
  const match = PATH.exec(text);
  if (!match) return null;
  const hasFolder = text.includes("/");
  if (!hasFolder && !KNOWN_EXTENSIONS.has(match[1]!.toLowerCase())) return null;
  const lineText = match[2] ?? match[3];
  const path = text.replace(LINE_SUFFIX_RE, "");
  return lineText === undefined ? { path } : { path, line: Number(lineText) };
}

/**
 * Turns inline code that reads as a path into a link to it, leaving fenced code and code already in a link
 * text alone. Used during streaming; finalized replies use `transformDocument` instead.
 */
export function linkFilePaths(markdown: string): string {
  const out: string[] = [];
  for (const seg of scanMarkdownFences(markdown)) {
    if (seg.kind === "fence") {
      out.push(seg.rawLines.join("\n"));
      continue;
    }
    // Text already inside a link (its title or address) stays as it is: only the stretches between links change.
    out.push(
      seg.raw
        .split(/(\[[^\]\n]*\]\([^)\n]*\))/)
        .map((part, index) => (index % 2 === 1 ? part : linkCodeSpans(part)))
        .join(""),
    );
  }
  return out.join("\n");
}

function linkCodeSpans(text: string): string {
  return text.replace(/(^|[^`])`([^`\n]+)`(?!`)/g, (whole, before: string, code: string) => {
    const target = asFileTarget(code.trim());
    if (!target) return whole;
    return `${before}[\`${code}\`](${FILE_LINK_SCHEME}${encodeURIComponent(code.trim())})`;
  });
}

function decoded(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/**
 * A link written as a local path (or a `file:` URL), taken as it says: any name, spaces and other scripts included,
 * with or without an extension. The line comes off the raw link first (`#L12` as a fragment, or `:12` / `:12:3`), so
 * an escaped `#` (`%23`) in a name stays part of it.
 */
function localTarget(raw: string): FileTarget | null {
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
    path = rest;
  }
  if (path === "" || /[\n\r]/.test(path)) return null;
  return lineText === undefined ? { path } : { path, line: Number(lineText) };
}

/**
 * What a pressed link opens: a file (from a code span, a `file:` URL, or a link that is a path) or `null` for a link
 * to elsewhere (a web page…), which opens as a URL. A bare name with a line (`README.md:12`) is a file, not a scheme.
 */
export function linkTarget(url: string): FileTarget | null {
  if (url.startsWith(FILE_LINK_SCHEME)) {
    const code = decoded(url.slice(FILE_LINK_SCHEME.length));
    return code === null ? null : asFileTarget(code);
  }
  // `file:///path` and `file://localhost/path`: the path is absolute either way.
  if (url.startsWith("file://")) return localTarget(url.slice("file://".length).replace(/^localhost(?=\/)/i, ""));
  const bare = asFileTarget(url);
  if (bare) return bare;
  // A bare name with a line and no extension (`Makefile:12`) reads like a scheme; a host and port does not count.
  if (/^[\w.@+-]+:\d+(?::\d+)?$/.test(url) && !/^localhost:/i.test(url)) return localTarget(url);
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("#") || url.startsWith("//")) return null;
  return localTarget(url);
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
  /** Convert local file links and file-path inline code spans into `file-ref` custom nodes (default `true`). */
  files?: boolean;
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

/**
 * Whether a file link's anchor label reads as a file path / filename (renders in `codeFont()`) vs natural language
 * prose like `发布脚本说明` or `release script` (keeps `readingFont()`).
 */
export function isPathLikeLabel(label: string, codeOnly: boolean): boolean {
  if (codeOnly) return true;
  const trimmed = label.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return false;
  if (asFileTarget(trimmed) !== null) return true;
  if (trimmed.includes("/") || trimmed.endsWith("/")) return true;
  const base = trimmed.replace(LINE_SUFFIX_RE, "").toLowerCase();
  if (CONFIG_BASENAMES.has(base) || TEXT_BASENAMES.has(base) || base.startsWith(".env.")) return true;
  return /^[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(base);
}

function makeFileRefNode(
  label: string,
  target: FileTarget,
  mono: boolean,
  rawUrl?: string,
): Extract<DocInline, { type: "custom" }> {
  const { base, lineSuffix } = splitLineSuffix(label);
  const category = fileCategory(target.path);
  return {
    type: "custom",
    name: FILE_REF_NODE,
    text: label,
    attributes: {
      path: target.path,
      line: target.line !== undefined ? String(target.line) : "",
      category,
      base,
      lineSuffix,
      mono: mono ? "1" : "0",
      ...(rawUrl !== undefined ? { rawUrl } : {}),
    },
  };
}

function makeExtIconNode(): Extract<DocInline, { type: "custom" }> {
  return { type: "custom", name: EXT_ICON_NODE, text: "" };
}

function transformInlines(inlines: readonly DocInline[], files: boolean): DocInline[] {
  return inlines.map((node): DocInline => {
    switch (node.type) {
      case "code": {
        if (!files) return node;
        const trimmed = node.code.trim();
        const target = asFileTarget(trimmed);
        if (!target) return node;
        return makeFileRefNode(trimmed, target, true);
      }
      case "link": {
        // Pure image links (`[![shot](a.png)](b.png)` or `[![shot](a.png)](https://...)`) stay untouched.
        if (isImageOnlyContent(node.content)) return node;

        if (files && !containsImage(node.content)) {
          const target = linkTarget(node.url);
          if (target) {
            const label = plainInlineText(node.content) || formatFileTargetPath(target);
            const codeOnly = node.content.length === 1 && node.content[0]!.type === "code";
            return makeFileRefNode(label, target, isPathLikeLabel(label, codeOnly), node.url);
          }
        }

        // External HTTP(S) web link: append trailing `↗` icon custom node (zero copyText, not in ⌘C).
        // Do not convert code spans inside a web link into clickable file-refs.
        if (isExternalWebUrl(node.url) && node.content.length > 0) {
          const alreadyTagged =
            node.content.at(-1)?.type === "custom" &&
            (node.content.at(-1) as Extract<DocInline, { type: "custom" }>).name === EXT_ICON_NODE;
          if (alreadyTagged) return node;
          return { ...node, content: [...node.content, makeExtIconNode()] };
        }
        return node;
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
        return { ...node, content: transformInlines(node.content, files) };
      default:
        return node;
    }
  });
}

function transformBlocks(blocks: readonly DocBlock[], files: boolean): DocBlock[] {
  return blocks.map((block): DocBlock => {
    switch (block.type) {
      case "paragraph":
        return { ...block, content: transformInlines(block.content, files) };
      case "heading":
        return { ...block, content: transformInlines(block.content, files) };
      case "blockquote":
        return { ...block, children: transformBlocks(block.children, files) };
      case "list":
        return {
          ...block,
          items: block.items.map((item) => ({ ...item, children: transformBlocks(item.children, files) })),
        };
      case "table":
        return {
          ...block,
          head: block.head.map((cell) => ({ ...cell, content: transformInlines(cell.content, files) })),
          ...(block.rows
            ? {
                rows: block.rows.map((row) =>
                  row.map((cell) => ({ ...cell, content: transformInlines(cell.content, files) })),
                ),
              }
            : {}),
        };
      case "details":
        return {
          ...block,
          summary: transformInlines(block.summary, files),
          children: transformBlocks(block.children, files),
        };
      case "custom":
        return {
          ...block,
          ...(block.content ? { content: transformInlines(block.content, files) } : {}),
          ...(block.children ? { children: transformBlocks(block.children, files) } : {}),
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
 * - When `files` is true (default), converts local file links and file-path inline code spans into `file-ref` nodes.
 * - Appends a trailing `ext-icon` (`↗`) node to external `http:`/`https:` web links (exempting pure-image links and `#anchor`).
 * - Leaves `codeBlock`, `math`, `rule`, and ordinary inline code untouched.
 */
export function transformDocument<D extends MarkdownDocument>(doc: D, options: TransformDocumentOptions = {}): D {
  const files = options.files ?? true;
  return {
    ...doc,
    blocks: transformBlocks(doc.blocks, files),
    ...(doc.footnotes
      ? {
          footnotes: doc.footnotes.map((fn) => ({ ...fn, children: transformBlocks(fn.children, files) })),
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
