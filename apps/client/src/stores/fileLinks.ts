// Both streamed and settled replies use the same file, delivery, port and web link rules.
// Pure (no NSH imports) so node:test can cover it.
import { scanMarkdownFences } from "./conversation.ts";

/** The scheme of the links made by linkFilePaths: never a real site's. */
export const FILE_LINK_SCHEME = "suco-file:";

/** Custom node names produced by `transformDocument` and rendered by `MarkdownCustomNode`. */
export const LOCAL_PORT_NODE = "local-port";

export function localPort(url: string): number | null {
  const match = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(?:[/?#]|$)/i.exec(url);
  const port = Number(match?.[1]);
  return port > 0 && port <= 65535 ? port : null;
}

export const WEB_ICON_NODE = "web-icon";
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

/** The 10 file categories mapped to distinct 12/16pt icons, semantic tints, and soft badge fills. */
export type FileCategory =
  | "pdf"
  | "code"
  | "text"
  | "config"
  | "data"
  | "media"
  | "shell"
  | "archive"
  | "folder"
  | "file";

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
  readonly badgeBg: string;
}

export const FILE_CATEGORY_META: Record<FileCategory, FileCategoryMeta> = {
  pdf: { icon: "fileText", color: "text-destructive", badgeBg: "bg-destructive/15" },
  code: { icon: "fileCode", color: "text-chart-3", badgeBg: "bg-chart-3/15" },
  text: { icon: "fileText", color: "text-link", badgeBg: "bg-link/15" },
  config: { icon: "fileConfig", color: "text-warning", badgeBg: "bg-warning/15" },
  data: { icon: "fileData", color: "text-success", badgeBg: "bg-success/15" },
  media: { icon: "fileMedia", color: "text-chart-4", badgeBg: "bg-chart-4/15" },
  shell: { icon: "terminal", color: "text-muted-foreground", badgeBg: "bg-foreground/10" },
  archive: { icon: "archive", color: "text-warning", badgeBg: "bg-warning/15" },
  folder: { icon: "folder", color: "text-file", badgeBg: "bg-file/15" },
  file: { icon: "file", color: "text-file", badgeBg: "bg-file/15" },
};

const CODE_EXTS = new Set(
  (
    "ts tsx mts cts js jsx mjs cjs rs go py pyi rb java kt kts swift c h cc cpp cxx hpp hxx m mm cs php " +
    "vue svelte astro dart scala ex exs erl hs ml r lua zig nim v clj cljs lisp scm css scss sass less html htm wasm proto"
  ).split(" "),
);
const TEXT_EXTS = new Set("md mdx txt rst org adoc tex rtf doc docx log".split(" "));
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

function categoryFromMime(mime?: string): FileCategory | null {
  if (!mime) return null;
  const normalized = mime.toLowerCase().split(";")[0]!.trim();
  if (!normalized) return null;
  if (normalized === "application/pdf") return "pdf";
  if (normalized.startsWith("image/") || normalized.startsWith("video/") || normalized.startsWith("audio/")) {
    return "media";
  }
  if (
    normalized === "text/csv" ||
    normalized === "text/tab-separated-values" ||
    normalized.includes("spreadsheet") ||
    normalized.includes("excel")
  ) {
    return "data";
  }
  if (
    normalized === "text/html" ||
    normalized === "text/css" ||
    normalized === "text/javascript" ||
    normalized === "application/javascript"
  ) {
    return "code";
  }
  if (normalized === "application/json" || normalized === "application/yaml" || normalized === "text/yaml") {
    return "config";
  }
  if (
    normalized === "application/zip" ||
    normalized === "application/gzip" ||
    normalized === "application/x-tar" ||
    normalized === "application/x-7z-compressed"
  ) {
    return "archive";
  }
  if (
    normalized.startsWith("text/") ||
    normalized.includes("wordprocessingml") ||
    normalized === "application/msword"
  ) {
    return "text";
  }
  return null;
}

/** Classifies a file path or filename (with optional MIME fallback) into one of 10 visual categories (pure, case-insensitive). */
export function fileCategory(path: string, mime?: string): FileCategory {
  const clean = path.trim().replace(LINE_SUFFIX_RE, "");
  if (clean.endsWith("/") || clean.endsWith("\\")) return "folder";
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = (slash >= 0 ? clean.slice(slash + 1) : clean).toLowerCase();
  if (base === "") return categoryFromMime(mime) ?? "file";
  if (CONFIG_BASENAMES.has(base) || base.startsWith(".env.")) return "config";
  if (TEXT_BASENAMES.has(base)) return "text";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return categoryFromMime(mime) ?? "file";
  const ext = base.slice(dot + 1);
  if (ext === "pdf") return "pdf";
  if (CODE_EXTS.has(ext)) return "code";
  if (TEXT_EXTS.has(ext)) return "text";
  if (CONFIG_EXTS.has(ext)) return "config";
  if (DATA_EXTS.has(ext)) return "data";
  if (MEDIA_EXTS.has(ext)) return "media";
  if (SHELL_EXTS.has(ext)) return "shell";
  if (ARCHIVE_EXTS.has(ext)) return "archive";
  return categoryFromMime(mime) ?? "file";
}

const MIME_FORMAT_LABELS: Record<string, string> = {
  "application/pdf": "PDF",
  "text/html": "HTML",
  "text/csv": "CSV",
  "text/tab-separated-values": "TSV",
  "text/plain": "TXT",
  "text/markdown": "MD",
  "application/json": "JSON",
  "application/zip": "ZIP",
  "application/gzip": "GZ",
  "application/x-tar": "TAR",
  "application/x-7z-compressed": "7Z",
};

/**
 * Resolves the underlying file path used to infer icon category and format label for a resource reference:
 * prefers explicit `filePath`, then artifact `memberPath ?? entryPath` (ignoring customizable display `title`),
 * then workspace `repoPath` or input `name`.
 */
export function resourceMetaPath(
  ref:
    | { kind: "artifact_revision"; entryPath: string; memberPath?: string }
    | { kind: "workspace_file"; repoPath: string; name: string }
    | { kind: "user_input"; name: string },
  filePath?: string,
): string {
  if (filePath) return filePath;
  if (ref.kind === "artifact_revision") return ref.memberPath ?? ref.entryPath;
  if (ref.kind === "workspace_file") return ref.repoPath || ref.name;
  return ref.name;
}

/** Short uppercase format label for an attachment card subtitle (e.g. `PDF`, `CSV`, `HTML`), or `""` when unknown. */
export function fileFormatLabel(path: string, mime?: string): string {
  const clean = path.trim().replace(LINE_SUFFIX_RE, "");
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1);
    if (/[A-Za-z]/.test(ext) && /^[A-Za-z0-9]{1,8}$/.test(ext)) return ext.toUpperCase();
  }
  if (!mime) return "";
  const normalized = mime.toLowerCase().split(";")[0]!.trim();
  if (Object.hasOwn(MIME_FORMAT_LABELS, normalized)) return MIME_FORMAT_LABELS[normalized]!;
  if (normalized.startsWith("image/")) {
    const sub = normalized.slice("image/".length).replace(/^x-/, "").split("+")[0]!;
    if (/[a-z]/.test(sub) && /^[a-z0-9]{1,8}$/.test(sub)) return sub.toUpperCase();
  }
  return "";
}

/** A path with an optional line (`:12`, `:12:3`, `#L12`), or `null` when the text does not read as a file. */
export function asFileTarget(text: string): FileTarget | null {
  if (!text.includes(".")) return null;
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
 * text alone. For parsed replies use `transformDocument` instead.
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
  // `file:///path` and `file://localhost/path` (case-insensitive scheme): accept local authority only.
  if (/^file:/i.test(url)) {
    const match = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(url);
    return match ? localTarget(match[1]!) : null;
  }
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
  /** Convert local file links and file-path inline code spans into `file-ref` / `asset-*` nodes (default `true`). */
  files?: boolean;
  /**
   * Compact inline-chip mode for user message bubbles: converts Markdown images (`![alt](target)`) and local
   * file/asset links (`[label](report.pdf)`, `[a](src/a.ts)`) into inline chips (`file-ref` or `asset-chip` for
   * `suco://` URIs) without promoting them to block cards or rewriting inline code spans.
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
  categoryOverride?: FileCategory,
): Extract<DocInline, { type: "custom" }> {
  const { base, lineSuffix } = splitLineSuffix(label);
  const category = categoryOverride ?? fileCategory(target.path);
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

function makeUserMediaOrLinkChip(url: string, label: string, preferMedia: boolean, codeOnly = false): DocInline {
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
  if (target) {
    const inferred = fileCategory(target.path);
    const category: FileCategory = preferMedia && inferred === "file" ? "media" : inferred;
    return makeFileRefNode(text, target, isPathLikeLabel(text, codeOnly), url, category);
  }
  if (isExternalWebUrl(url)) {
    return withWebIcon({ type: "link", url, content: [{ type: "text", text }] });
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

// Keep the label in the native link for selection, search, wrapping and the URL menu.
// An empty decorative node contributes no UTF-16 units to the document.
function withWebIcon(link: Extract<DocInline, { type: "link" }>): DocInline {
  return { ...link, content: [{ type: "custom", name: WEB_ICON_NODE, text: "" }, ...link.content] };
}

// NSH displays the label of an unfinished link without its brackets or
// destination. A code span there is a label, not a target we can open.
// Once the link is complete NSH supplies a link node with the real URL.
function pendingCodeLabel(source: string, code: string): boolean {
  const span = source.lastIndexOf("`" + code + "`");
  if (span < 0) return false;
  const open = source.lastIndexOf("[", span);
  if (open < 0 || open < source.lastIndexOf("]", span)) return false;
  const close = source.indexOf("]", span + code.length + 2);
  return close < 0 || close === source.length - 1 || source[close + 1] === "(";
}

function transformInlines(
  inlines: readonly DocInline[],
  files: boolean,
  inlineFileLinks: boolean,
  streamingSource?: string,
): DocInline[] {
  const labelSource = streamingSource?.includes("[") ? streamingSource : undefined;
  // A completed link can repeat an earlier, independent file path.
  const lastLink = labelSource ? inlines.findLastIndex((node) => node.type === "link") : -1;
  return inlines.map((node, index): DocInline => {
    const end = index === inlines.length - 1 ? streamingSource : undefined;
    switch (node.type) {
      case "code": {
        if (!files) return node;
        // NSH repairs an open code span. Its apparent filename can still grow.
        if (end !== undefined && !end.endsWith("`") && end.trimEnd().endsWith(node.code.trimEnd())) return node;
        const trimmed = node.code.trim();
        const target = asFileTarget(trimmed);
        if (!target) return node;
        if (labelSource && index > lastLink && pendingCodeLabel(labelSource, node.code)) return node;
        return makeFileRefNode(trimmed, target, true);
      }
      case "image": {
        if (!inlineFileLinks) return node;
        return makeUserMediaOrLinkChip(node.src, node.alt ?? "", true);
      }
      case "link": {
        // Bare autolinks can be recognised before the last digit of a port arrives.
        if (end?.endsWith(node.url) && plainInlineText(node.content) === node.url)
          return { type: "text", text: node.url };
        // Pure image links (`[![shot](a.png)](b.png)` or `[![shot](a.png)](https://...)`):
        // replies keep them untouched; user bubbles render them as compact inline chips or external links.
        if (isImageOnlyContent(node.content)) {
          if (!inlineFileLinks) return node;
          const label = plainInlineTextWithImages(node.content);
          return makeUserMediaOrLinkChip(node.url, label, true);
        }

        if (files && !containsImage(node.content)) {
          if (assetLink(node.url))
            return {
              type: "custom",
              name: ASSET_CHIP_NODE,
              text: plainInlineText(node.content),
              attributes: { rawUrl: node.url },
            };
          const target = linkTarget(node.url);
          if (target) {
            const label = plainInlineText(node.content) || formatFileTargetPath(target);
            const codeOnly = node.content.length === 1 && node.content[0]!.type === "code";
            return makeFileRefNode(label, target, isPathLikeLabel(label, codeOnly), node.url);
          }
        }

        if (!files && inlineFileLinks) {
          const label = containsImage(node.content)
            ? plainInlineTextWithImages(node.content)
            : plainInlineText(node.content);
          if (node.url.startsWith("suco://")) {
            return {
              type: "custom",
              name: ASSET_CHIP_NODE,
              text: label.trim() || fileNameFromUrl(node.url),
              attributes: { rawUrl: node.url },
            };
          }
          const target = linkTarget(node.url);
          if (target) {
            const resolvedLabel = label || formatFileTargetPath(target);
            const codeOnly = node.content.length === 1 && node.content[0]!.type === "code";
            return makeFileRefNode(resolvedLabel, target, isPathLikeLabel(resolvedLabel, codeOnly), node.url);
          }
        }

        // Preserve link labels, including code spans that would otherwise become file references.
        if (!inlineFileLinks && containsImage(node.content)) return node;
        const link =
          inlineFileLinks && containsImage(node.content)
            ? { ...node, content: flattenImagesToText(node.content) }
            : node;
        const port = files && !inlineFileLinks ? localPort(link.url) : null;
        if (port !== null)
          return {
            type: "custom",
            name: LOCAL_PORT_NODE,
            text: plainInlineText(link.content) || link.url,
            attributes: { rawUrl: link.url, port: String(port) },
          };
        return isExternalWebUrl(link.url) && link.content.length ? withWebIcon(link) : link;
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
        return { ...node, content: transformInlines(node.content, files, inlineFileLinks, end) };
      default:
        return node;
    }
  });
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
        const content = transformInlines(block.content, files, inlineFileLinks, end);
        // A following word or soft break can still make this a sentence.
        if (files && (end === undefined || /\n[ \t]*\r?\n[ \t]*$/.test(end))) {
          const nonBlank = content.filter((n) => n.type !== "text" || n.text.trim());
          if (nonBlank.length === 1 && nonBlank[0]!.type === "custom" && nonBlank[0]!.name === ASSET_CHIP_NODE)
            return { ...nonBlank[0]!, name: ASSET_CARD_NODE };
        }
        return { ...block, content };
      }
      case "heading":
        return { ...block, content: transformInlines(block.content, files, inlineFileLinks, end) };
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
            content: transformInlines(
              cell.content,
              files,
              inlineFileLinks,
              !block.rows?.length && i === block.head.length - 1 ? end : undefined,
            ),
          })),
          ...(block.rows
            ? {
                rows: block.rows.map((row, i, rows) =>
                  row.map((cell, j) => ({
                    ...cell,
                    content: transformInlines(
                      cell.content,
                      files,
                      inlineFileLinks,
                      i === rows.length - 1 && j === row.length - 1 ? end : undefined,
                    ),
                  })),
                ),
              }
            : {}),
        };
      case "details":
        return {
          ...block,
          summary: transformInlines(block.summary, files, inlineFileLinks),
          children: transformBlocks(block.children, files, inlineFileLinks, end),
        };
      case "custom":
        return {
          ...block,
          ...(block.content ? { content: transformInlines(block.content, files, inlineFileLinks, end) } : {}),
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
 * - When `files` is true (default), converts local file links and file-path inline code spans into `file-ref` / `asset-*` nodes.
 * - When `files` is false and `inlineFileLinks` is true (user message bubbles), converts images and local file/asset links
 *   into compact inline chips without promoting block cards or converting inline code spans.
 * - Leaves `codeBlock`, `math`, `rule`, and ordinary inline code untouched.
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

const LABEL_FILE_EXTENSION_RE = /[^\s.](?:\.7z|\.[A-Za-z][A-Za-z0-9]{0,9})(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/;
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

/**
 * Whether an inline file/asset label should truncate in the middle (`…` preserving head + tail/extension)
 * rather than at the end: covers ASCII paths, CJK/spaced filenames with extensions, and `:line` / `#L` suffixes.
 */
export function shouldMiddleTruncateFileLabel(label: string, mono = false): boolean {
  if (mono) return true;
  const trimmed = label.trim();
  if (trimmed === "") return false;
  if (LINE_SUFFIX_RE.test(trimmed)) return true;
  if (trimmed.includes("/") || trimmed.includes("\\")) return true;
  if (LABEL_FILE_EXTENSION_RE.test(trimmed)) return true;
  return isPathLikeLabel(trimmed, false);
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
  const suffixWidth = lineSuffix ? estimateTextWidth(lineSuffix, mono, fontSize) : 0;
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
