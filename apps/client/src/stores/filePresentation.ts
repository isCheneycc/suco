// Visual classification only. Navigation and preview eligibility are decided separately.
const LINE_SUFFIX_RE = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/;

/** Splits a display label into its main text and optional trailing `:12` / `:12:3` / `#L12` / `#L12-L20` suffix. */
export function splitLineSuffix(label: string): { base: string; lineSuffix: string } {
  const match = LINE_SUFFIX_RE.exec(label);
  if (!match || match.index === 0) return { base: label, lineSuffix: "" };
  return { base: label.slice(0, match.index), lineSuffix: match[0] };
}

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

export interface FileTone {
  readonly text: string;
  readonly hoverText: string;
  readonly bg: string;
  readonly border: string;
}

const configTone = {
  text: "text-file-config",
  hoverText: "group-hover:text-file-config-hover",
  bg: "bg-file-config",
  border: "border-file-config",
};

export const FILE_CATEGORY_TONE: Record<FileCategory, FileTone> = {
  pdf: {
    text: "text-file-pdf",
    hoverText: "group-hover:text-file-pdf-hover",
    bg: "bg-file-pdf",
    border: "border-file-pdf",
  },
  code: {
    text: "text-file-code",
    hoverText: "group-hover:text-file-code-hover",
    bg: "bg-file-code",
    border: "border-file-code",
  },
  text: {
    text: "text-file-doc",
    hoverText: "group-hover:text-file-doc-hover",
    bg: "bg-file-doc",
    border: "border-file-doc",
  },
  config: configTone,
  data: {
    text: "text-file-data",
    hoverText: "group-hover:text-file-data-hover",
    bg: "bg-file-data",
    border: "border-file-data",
  },
  media: {
    text: "text-file-media",
    hoverText: "group-hover:text-file-media-hover",
    bg: "bg-file-media",
    border: "border-file-media",
  },
  shell: {
    text: "text-file-shell",
    hoverText: "group-hover:text-file-shell-hover",
    bg: "bg-file-shell",
    border: "border-file-shell",
  },
  archive: configTone,
  folder: {
    text: "text-file-folder",
    hoverText: "group-hover:text-file-folder-hover",
    bg: "bg-file-folder",
    border: "border-file-folder",
  },
  file: { text: "text-file", hoverText: "group-hover:text-file-hover", bg: "bg-file", border: "border-file" },
};

const categoryIcons = {
  pdf: "fileText",
  code: "fileCode",
  text: "fileText",
  config: "fileConfig",
  data: "fileData",
  media: "fileMedia",
  shell: "terminal",
  archive: "archive",
  folder: "folder",
  file: "file",
} as const satisfies Record<FileCategory, string>;

export function fileIcon(path: string, category = fileCategory(path)) {
  if (category === "config" && /\.json[5c]?$/i.test(path.trim().replace(LINE_SUFFIX_RE, ""))) return "fileJson";
  return categoryIcons[category];
}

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

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatResourceSubtitle(metaPath: string, mime: string | undefined, bytes: number): string {
  const fmt = fileFormatLabel(metaPath, mime);
  const sz = formatFileSize(bytes);
  return fmt ? `${fmt} · ${sz}` : sz;
}

/**
 * Whether a file link's anchor label reads as a file path / filename (renders in `codeFont()`) vs natural language
 * prose like `发布脚本说明` or `release script` (keeps `readingFont()`).
 */
export function isPathLikeLabel(label: string): boolean {
  const trimmed = label.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return false;
  if (trimmed.includes("/") || trimmed.endsWith("/")) return true;
  const base = trimmed.replace(LINE_SUFFIX_RE, "").toLowerCase();
  if (CONFIG_BASENAMES.has(base) || TEXT_BASENAMES.has(base) || base.startsWith(".env.")) return true;
  return /^[\w.@+-]+\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(base);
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
  if (/[^\s.](?:\.7z|\.[A-Za-z][A-Za-z0-9]{0,9})$/.test(trimmed)) return true;
  return isPathLikeLabel(trimmed);
}
