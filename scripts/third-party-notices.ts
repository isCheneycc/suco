// Single source of truth for Agent Host JS and macOS Swift/resource third-party notices.
// Host/Node helpers never read SwiftPM checkouts, keeping standalone Node builds platform-independent.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface NoticeFile {
  readonly fileName: string;
  readonly text: string;
}

export interface HostNotices {
  readonly files: readonly NoticeFile[];
  readonly footer: string;
}

export const HOST_NOTICE_FILES = ["Mermaid.txt", "OpenUI-Lang-Core.txt", "mdast-util-from-markdown.txt"] as const;

const DEFAULT_AGENT_HOST_DIR = fileURLToPath(new URL("../apps/agent-host", import.meta.url));
const ALLOWED_BUNDLES = new Set(["host.mjs", "daemon.mjs"]);

function readNotice(path: string, label: string): string {
  if (!existsSync(path)) throw new Error(`Missing third-party notice for ${label}: ${path}`);
  const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n").trim();
  if (!text) throw new Error(`Empty third-party notice for ${label}: ${path}`);
  return text;
}

function resolvePackageJson(name: string, base: string): string {
  const found = findPackageJSON(name, base);
  if (!found) throw new Error(`Could not resolve package.json for ${name} from ${base}`);
  return realpathSync(found);
}

export function formatNoticeFooter(files: readonly NoticeFile[]): string {
  if (files.length === 0) throw new Error("Cannot format empty third-party notice footer");
  const body = files.map((file) => file.text).join("\n\n");
  if (body.includes("*/")) throw new Error('Cannot embed third-party notices in a block comment: contains "*/"');
  return `/*! Third-party notices\n${body}\n*/`;
}

export function collectHostNotices(agentHostDir = DEFAULT_AGENT_HOST_DIR): HostNotices {
  const hostBase = join(agentHostDir, "package.json");
  const mermaid = resolvePackageJson("mermaid", hostBase);
  const mermaidCore = resolvePackageJson("@mermaid-js/core", mermaid);
  const saxes = resolvePackageJson("saxes", hostBase);
  const xmlchars = resolvePackageJson("xmlchars", saxes);
  const openUiLangCore = resolvePackageJson("@openuidev/lang-core", hostBase);
  const mdast = resolvePackageJson("mdast-util-from-markdown", hostBase);

  const saxesVersion = (JSON.parse(readFileSync(saxes, "utf8")) as { version?: string }).version;
  if (!saxesVersion) throw new Error(`Missing version in ${saxes}`);

  const files: readonly NoticeFile[] = [
    {
      fileName: "Mermaid.txt",
      text: [
        readNotice(join(dirname(mermaid), "LICENSE"), "mermaid"),
        readNotice(join(dirname(mermaid), "THIRD_PARTY_NOTICES"), "mermaid"),
        readNotice(join(dirname(mermaidCore), "THIRD_PARTY_NOTICES"), "@mermaid-js/core"),
        // The saxes npm tarball omits https://github.com/lddubeau/saxes/blob/v6.0.0/LICENSE.
        readNotice(join(agentHostDir, "licenses", `saxes-${saxesVersion}.txt`), `saxes@${saxesVersion}`),
        readNotice(join(dirname(xmlchars), "LICENSE"), "xmlchars"),
      ].join("\n\n"),
    },
    {
      fileName: "OpenUI-Lang-Core.txt",
      text: readNotice(join(dirname(openUiLangCore), "LICENSE"), "@openuidev/lang-core"),
    },
    {
      fileName: "mdast-util-from-markdown.txt",
      text: readNotice(join(dirname(mdast), "license"), "mdast-util-from-markdown"),
    },
  ];

  return { files, footer: formatNoticeFooter(files) };
}

export function writeHostNotices(distDir: string, notices: HostNotices): void {
  const outDir = join(distDir, "licenses");
  mkdirSync(outDir, { recursive: true });
  for (const file of notices.files) {
    writeFileSync(join(outDir, file.fileName), `${file.text}\n`, "utf8");
  }
}

export function assertSelfContainedBundle(distDir: string, entryFile: "host.mjs" | "daemon.mjs"): void {
  const mjsFiles = readdirSync(distDir)
    .filter((file) => file.endsWith(".mjs"))
    .toSorted();
  const unexpected = mjsFiles.filter((file) => !ALLOWED_BUNDLES.has(file));
  if (!mjsFiles.includes(entryFile) || unexpected.length > 0) {
    throw new Error(
      `Expected self-contained single-file Host bundles (host.mjs, daemon.mjs), found: ${mjsFiles.join(", ")}`,
    );
  }
}

function normalizeFooterLines(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n");
}

export function assertBundleContainsNotices(bundlePath: string, notices: HostNotices): void {
  const raw = readFileSync(bundlePath, "utf8");
  const stripped = raw.replace(/\r?\n?\/\/# sourceMappingURL=[^\r\n]+\s*$/, "").trimEnd();
  const start = stripped.lastIndexOf("/*! Third-party notices\n");
  if (start < 0 || !stripped.endsWith("*/")) {
    throw new Error(`Bundle ${bundlePath} is missing the expected third-party notices footer`);
  }
  const actual = stripped.slice(start);
  if (actual.slice(3, -2).includes("*/")) {
    throw new Error(`Bundle ${bundlePath} contains an unexpected block comment terminator inside third-party notices`);
  }
  if (normalizeFooterLines(actual) !== normalizeFooterLines(notices.footer)) {
    throw new Error(`Bundle ${bundlePath} third-party notices footer does not match expected notices`);
  }
}

export function readSwiftResourceBundleMarker(swiftBuildDir: string, config: "release" | "debug"): string {
  const marker = join(swiftBuildDir, `resource-bundle-${config}.txt`);
  const bundlePath = existsSync(marker) ? readFileSync(marker, "utf8").trim() : "";
  if (!bundlePath || !existsSync(bundlePath)) {
    throw new Error(
      `missing OpenUIIntelligentUI resource bundle (expected marker ${marker} -> ${bundlePath || "<empty>"})`,
    );
  }
  const realRoot = realpathSync(swiftBuildDir);
  const realBundle = realpathSync(bundlePath);
  const rel = relative(realRoot, realBundle);
  const segments = rel.split(sep).map((segment) => segment.toLowerCase());
  const opposite = config === "release" ? "debug" : "release";
  if (!rel || rel.startsWith("..") || !segments.includes(config) || segments.includes(opposite)) {
    throw new Error(`SwiftPM resource bundle config mismatch (${config}): ${realBundle}`);
  }
  return realBundle;
}

export function readSwiftOpenUiNotice(swiftBuildDir: string): string {
  return readNotice(join(swiftBuildDir, "checkouts/openui/LICENSE"), "OpenUI Swift");
}

export function readLucideNotice(bundledOpenUiResourcesDir: string): string {
  return readNotice(join(bundledOpenUiResourcesDir, "Contents/Resources/Lucide/LICENSE.txt"), "Lucide");
}

export function readHostDistNotice(hostDistDir: string, fileName: (typeof HOST_NOTICE_FILES)[number]): string {
  return readNotice(join(hostDistDir, "licenses", fileName), fileName);
}
