import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import {
  ATTACHMENT_MAX_BYTES,
  ArtifactRef,
  ResourcePath,
  toWellFormedText,
  type Artifact,
  type ArtifactUpload,
  type PublicationIntent,
  type Thread,
} from "@suco/protocol";
import {
  extractWorkspaceRelativePath,
  hasSensitiveSegment,
  normalizeDarwinPath,
  tryRealpath,
} from "../files/resolveFile.ts";
import type { CommandIdentity, Orchestrator } from "../orchestration/orchestrator.ts";
import { inWorkspaceCheckout, physicalPath } from "../workspaces/checkoutIdentity.ts";
import {
  AttachmentIsFolder,
  AttachmentTooLarge,
  MIME_BY_EXTENSION,
  ResourceIntegrityError,
  contentType,
  digestOf,
  imageMime,
  inside,
  readRegular,
  safeName,
} from "./files.ts";
import { insideCaseAware, matchesDirectoryIdentity, type ResolvedDraftPath } from "./sessionDrafts.ts";

/** Maximum combined UTF-8 size for inline MCP `content` / `files` (safely below `/mcp` 1 MiB body limit). */
export const INLINE_ARTIFACT_MAX_BYTES = 512 * 1024;
export const INLINE_ARTIFACT_MAX_FILES = 64;
export const ARTIFACT_MAX_FILES = 256;
export const MAX_SINGLE_DIR_ENTRIES = 1024;
export const MAX_DIR_SCAN_ENTRIES = 2048;
const MAX_DIR_DEPTH = 32;

const ARTIFACT_MIME_BY_EXTENSION: Record<string, string> = {
  ...MIME_BY_EXTENSION,
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".jsx": "text/plain",
  ".markdown": "text/markdown",
  ".tsv": "text/tab-separated-values",
  // Non-raster image/* triggers image signature checks in ResourceStore.content({ purpose: "image" });
  // store SVG as application/xml so Workbench SourceViewer, download, and browser open all work cleanly.
  ".svg": "application/xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export interface PreparedArtifactEntry {
  path: string;
  mime: string;
  bytes: Buffer;
}

export interface PreparedArtifactPayload {
  title: string;
  kind: Artifact["kind"];
  entryPath: string;
  entries: PreparedArtifactEntry[];
}

export interface ArtifactImportInput {
  title?: string;
  kind?: Artifact["kind"];
  entryPath?: string;
  mime?: string;
  content?: string;
  files?: readonly { path: string; content: string; mime?: string }[];
  path?: string;
  dir?: string;
}

export class ArtifactImportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ArtifactImportError";
  }
}

function isForbiddenSegment(segment: string, platform: NodeJS.Platform): boolean {
  const key = platform === "darwin" ? segment.toLowerCase() : segment;
  return key === ".git" || hasSensitiveSegment(segment, platform);
}

function normalizeEntryPath(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^(?:\.\/)+/, "")
    .normalize("NFC");
  const parsed = ResourcePath.safeParse(cleaned);
  if (!parsed.success) {
    throw new ArtifactImportError(`invalid artifact entry path: ${JSON.stringify(raw)}`);
  }
  for (const part of parsed.data.split("/")) {
    if (isForbiddenSegment(part, process.platform)) {
      throw new ArtifactImportError(`forbidden artifact entry path segment: ${part}`);
    }
  }
  return parsed.data;
}

function assertNoTreeCollision(paths: readonly string[]): void {
  const names = new Map<string, string>();
  const files = new Set<string>();
  for (const path of paths) {
    let prefix = "";
    for (const part of path.split("/")) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const key = prefix.toUpperCase().toLowerCase().normalize("NFC");
      if (files.has(key) || (names.has(key) && (names.get(key) !== prefix || path === prefix))) {
        throw new ArtifactImportError(`colliding artifact entry paths around ${JSON.stringify(path)}`);
      }
      names.set(key, prefix);
      if (path === prefix) files.add(key);
    }
  }
}

export function inferArtifactMime(bytes: Uint8Array, path: string, explicitMime?: string, defaultText = false): string {
  const detectedImage = imageMime(bytes);
  if (detectedImage) return detectedImage;
  const trimmedClaim = explicitMime?.trim();
  if (trimmedClaim) {
    if (/\p{Cc}/u.test(trimmedClaim) || trimmedClaim.length > 200) {
      throw new ArtifactImportError(`invalid mime type: ${JSON.stringify(explicitMime)}`);
    }
    const lower = trimmedClaim.split(";", 1)[0]!.trim().toLowerCase();
    // Never tag non-raster bytes as image/* (e.g. image/svg+xml), because image tickets verify raster signatures.
    if (lower === "image/svg+xml") return "application/xml";
    if (!lower.startsWith("image/")) return contentType(bytes, trimmedClaim);
  }
  const byExt = ARTIFACT_MIME_BY_EXTENSION[extname(path).toLowerCase()];
  if (byExt) return byExt;
  return defaultText ? "text/plain" : "application/octet-stream";
}

export function inferArtifactKind(
  entry: PreparedArtifactEntry,
  totalFiles: number,
  explicitKind?: Artifact["kind"],
): Artifact["kind"] {
  if (explicitKind !== undefined) {
    if (explicitKind === "image" && !imageMime(entry.bytes)) {
      throw new ArtifactImportError(
        `kind "image" requires PNG, JPEG, GIF, or WebP bytes for entry ${JSON.stringify(entry.path)}`,
      );
    }
    return explicitKind;
  }
  if (totalFiles === 1 && imageMime(entry.bytes)) return "image";
  if (entry.mime.split(";", 1)[0]!.trim().toLowerCase() === "text/html") return "html";
  if (totalFiles > 1) return "bundle";
  return "file";
}

function defaultInlineEntryPath(title?: string, kind?: Artifact["kind"], mime?: string): string {
  if (title) {
    const candidate = safeName(title).normalize("NFC");
    if (
      extname(candidate) &&
      ResourcePath.safeParse(candidate).success &&
      !isForbiddenSegment(candidate, process.platform)
    ) {
      return candidate;
    }
  }
  const baseMime = mime?.split(";", 1)[0]?.trim().toLowerCase();
  if (kind === "html" || baseMime === "text/html") return "index.html";
  if (baseMime === "text/markdown") return "document.md";
  if (baseMime === "text/csv") return "data.csv";
  if (baseMime === "application/json") return "data.json";
  return "artifact.txt";
}

function chooseEntryPath(entries: readonly PreparedArtifactEntry[], explicit?: string): string {
  if (explicit !== undefined) {
    const normalized = normalizeEntryPath(explicit);
    if (!entries.some((e) => e.path === normalized)) {
      throw new ArtifactImportError(`entryPath ${JSON.stringify(normalized)} does not match any file in the artifact`);
    }
    return normalized;
  }
  const indexHtml = entries.find((e) => e.path.toLowerCase() === "index.html");
  if (indexHtml) return indexHtml.path;
  const rootHtml = entries.filter((e) => !e.path.includes("/") && /\.html?$/i.test(e.path));
  if (rootHtml.length === 1) return rootHtml[0]!.path;
  if (entries.length === 1) return entries[0]!.path;
  throw new ArtifactImportError("entryPath is required for multi-file artifacts without index.html");
}

function resolveProtectedRoots(roots: readonly string[], platform: NodeJS.Platform): string[] {
  return roots.map((r) => normalizeDarwinPath(physicalPath(r), platform));
}

function assertOutsideProtectedRoots(
  protectedRoots: readonly string[],
  candidatePath: string,
  platform: NodeJS.Platform,
): void {
  const norm = normalizeDarwinPath(candidatePath, platform);
  for (const root of protectedRoots) {
    if (insideCaseAware(root, norm, platform)) {
      throw new ArtifactImportError("cannot import files from Suco managed storage directories");
    }
  }
}

function bindThreadWorkspace(orchestrator: Orchestrator, thread: Thread) {
  const workspace = orchestrator.readModel.workspace(thread.workspaceId);
  if (!workspace || workspace.environmentId !== orchestrator.environmentId || workspace.deliveryState === "removed") {
    return null;
  }
  try {
    return orchestrator.resources.workspaceFiles.bind(workspace);
  } catch {
    return null;
  }
}

function resolveWorkspaceFilePath(
  bound: NonNullable<ReturnType<typeof bindThreadWorkspace>>,
  rawPath: string,
  homeDir: string,
  platform: NodeJS.Platform,
  protectedRoots: readonly string[],
): { repoPath: string; absolutePath: string } | null {
  let rel: string | null = null;
  if (rawPath.startsWith("~/") || isAbsolute(rawPath)) {
    const expanded = rawPath.startsWith("~/")
      ? join(normalizeDarwinPath(tryRealpath(homeDir), platform), rawPath.slice(2))
      : rawPath;
    if (expanded.split("/").includes("..")) return null;
    const normalized = normalizeDarwinPath(resolve(expanded), platform);
    const extracted = extractWorkspaceRelativePath(bound.checkout.workspaceRoot.realpath, normalized, platform);
    if (!extracted.inWorkspace || !extracted.rel) return null;
    rel = extracted.rel;
  } else {
    const trimmed = rawPath.replace(/^(?:\.\/)+/, "").normalize("NFC");
    if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.split("/").includes("..")) return null;
    rel = trimmed;
  }
  for (const part of rel.split("/")) {
    if (isForbiddenSegment(part, platform)) {
      throw new ArtifactImportError(`forbidden workspace path segment: ${part}`);
    }
  }
  try {
    const hit = bound.resolveRegular(rel);
    if (!hit) return null;
    assertOutsideProtectedRoots(protectedRoots, hit.absolutePath, platform);
    for (const part of hit.repoPath.split("/")) {
      if (isForbiddenSegment(part, platform)) {
        throw new ArtifactImportError(`forbidden workspace path segment: ${part}`);
      }
    }
    return hit;
  } catch (error) {
    if (error instanceof ArtifactImportError) throw error;
    if (error instanceof ResourceIntegrityError) {
      throw new ArtifactImportError(error.message, { cause: error });
    }
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new ArtifactImportError(
      `cannot access workspace path: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function resolveWorkspaceSubdir(
  bound: NonNullable<ReturnType<typeof bindThreadWorkspace>>,
  rawDir: string,
  homeDir: string,
  platform: NodeJS.Platform,
  protectedRoots: readonly string[],
  allowSilentDot = false,
): { repoDir: string; absolutePath: string } | null {
  let rel: string | null = null;
  if (rawDir.startsWith("~/") || isAbsolute(rawDir)) {
    const expanded = rawDir.startsWith("~/")
      ? join(normalizeDarwinPath(tryRealpath(homeDir), platform), rawDir.slice(2))
      : rawDir;
    if (expanded.split("/").includes("..")) return null;
    const normalized = normalizeDarwinPath(resolve(expanded), platform);
    const extracted = extractWorkspaceRelativePath(bound.checkout.workspaceRoot.realpath, normalized, platform);
    if (!extracted.inWorkspace) return null;
    if (!extracted.rel) {
      throw new ArtifactImportError(
        "cannot publish the entire workspace root directory as an artifact; pass a subdirectory or use the session draft folder",
      );
    }
    rel = extracted.rel;
  } else {
    const trimmed = rawDir
      .replace(/^(?:\.\/)+/, "")
      .replace(/\/+$/, "")
      .normalize("NFC");
    if (!trimmed || trimmed === ".") {
      if (allowSilentDot) return null;
      throw new ArtifactImportError(
        "cannot publish the entire workspace root directory as an artifact; pass a subdirectory or use the session draft folder",
      );
    }
    if (trimmed === ".." || trimmed.split("/").includes("..")) return null;
    rel = trimmed;
  }

  const rootReal = bound.checkout.workspaceRoot.realpath;
  const parts = rel.split("/").filter(Boolean);
  let current = rootReal;
  for (const part of parts) {
    if (isForbiddenSegment(part, platform)) {
      throw new ArtifactImportError(`forbidden workspace directory segment: ${part}`);
    }
    current = join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info) return null;
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new ArtifactImportError(`workspace directory path is not a real directory: ${rel}`);
    }
    assertOutsideProtectedRoots(protectedRoots, realpathSync.native(current), platform);
  }
  const real = normalizeDarwinPath(realpathSync.native(current), platform);
  assertOutsideProtectedRoots(protectedRoots, real, platform);
  if (!inside(rootReal, real) || !inWorkspaceCheckout(rootReal, real)) {
    throw new ArtifactImportError("workspace directory escaped checkout boundary");
  }
  const repoDir = parts.join("/").normalize("NFC");
  if (!bound.allowed(repoDir)) {
    throw new ArtifactImportError(`workspace directory is not accessible: ${repoDir}`);
  }
  return { repoDir, absolutePath: real };
}

/** Reads at most `MAX_SINGLE_DIR_ENTRIES` entry names via bounded `opendirSync()` before sorting. */
function readBoundedDirNames(currentDir: string, relPrefix: string): string[] {
  const dir = opendirSync(currentDir);
  const names: string[] = [];
  try {
    for (;;) {
      const dirent = dir.readSync();
      if (!dirent) break;
      if (names.length >= MAX_SINGLE_DIR_ENTRIES) {
        throw new ArtifactImportError(
          `directory ${JSON.stringify(relPrefix || ".")} exceeds maximum entries per folder (${MAX_SINGLE_DIR_ENTRIES}); narrow the source directory`,
        );
      }
      names.push(dirent.name);
    }
  } finally {
    dir.closeSync();
  }
  return names.toSorted();
}

function collectDirectoryEntries(
  dirReal: string,
  options: {
    protectedRoots: readonly string[];
    platform: NodeJS.Platform;
    pinnedDraftRoot?: ResolvedDraftPath["threadDir"];
    workspaceCheck?: {
      bound: NonNullable<ReturnType<typeof bindThreadWorkspace>>;
      repoPrefix: string;
    };
  },
): PreparedArtifactEntry[] {
  const entries: PreparedArtifactEntry[] = [];
  let totalBytes = 0;
  let visitedEntries = 0;

  const walk = (currentDir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_DIR_DEPTH) {
      throw new ArtifactImportError(`directory nesting exceeds maximum depth (${MAX_DIR_DEPTH})`);
    }
    if (options.pinnedDraftRoot && !matchesDirectoryIdentity(options.pinnedDraftRoot)) {
      throw new ArtifactImportError("session draft directory changed while importing artifact");
    }
    const dirInfo = lstatSync(currentDir, { throwIfNoEntry: false });
    if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new ArtifactImportError(`unsafe directory encountered while importing artifact: ${relPrefix || "."}`);
    }
    if (options.workspaceCheck) {
      assertOutsideProtectedRoots(options.protectedRoots, realpathSync.native(currentDir), options.platform);
    }

    const names = readBoundedDirNames(currentDir, relPrefix);
    for (const rawName of names) {
      if (rawName === ".DS_Store") continue;
      if (++visitedEntries > MAX_DIR_SCAN_ENTRIES) {
        throw new ArtifactImportError(
          `directory exceeds maximum scanned entries (${MAX_DIR_SCAN_ENTRIES}); narrow the source directory`,
        );
      }
      if (isForbiddenSegment(rawName, options.platform)) {
        throw new ArtifactImportError(`forbidden entry inside artifact directory: ${rawName}`);
      }
      const childAbs = join(currentDir, rawName);
      const childRel = relPrefix ? `${relPrefix}/${rawName}` : rawName;
      const stat = lstatSync(childAbs, { bigint: true });
      if (stat.isSymbolicLink()) {
        throw new ArtifactImportError(`symlinks are not allowed inside artifact directory: ${childRel}`);
      }
      if (stat.isDirectory()) {
        if (options.workspaceCheck) {
          const childReal = realpathSync.native(childAbs);
          assertOutsideProtectedRoots(options.protectedRoots, childReal, options.platform);
          const wsRelDir = `${options.workspaceCheck.repoPrefix}/${normalizeEntryPath(childRel)}`;
          if (!options.workspaceCheck.bound.allowed(wsRelDir)) {
            throw new ArtifactImportError(`workspace directory not allowed: ${wsRelDir}`);
          }
        }
        walk(childAbs, childRel, depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1n) {
        throw new ArtifactImportError(`only regular, non-hardlinked files can be published: ${childRel}`);
      }
      if (entries.length >= ARTIFACT_MAX_FILES) {
        throw new ArtifactImportError(`artifact exceeds maximum file count (${ARTIFACT_MAX_FILES})`);
      }
      if (stat.size > BigInt(ATTACHMENT_MAX_BYTES) || totalBytes + Number(stat.size) > ATTACHMENT_MAX_BYTES) {
        throw new ArtifactImportError(`artifact exceeds maximum total size (${ATTACHMENT_MAX_BYTES} bytes)`);
      }

      const entryPath = normalizeEntryPath(childRel);
      if (options.workspaceCheck) {
        const wsRel = `${options.workspaceCheck.repoPrefix}/${entryPath}`;
        if (!options.workspaceCheck.bound.allowed(wsRel)) {
          throw new ArtifactImportError(`workspace path not allowed: ${wsRel}`);
        }
      }

      let bytes: Buffer;
      try {
        bytes = readRegular(childAbs, undefined, (real) => {
          assertOutsideProtectedRoots(options.protectedRoots, real, options.platform);
          if (options.pinnedDraftRoot && !matchesDirectoryIdentity(options.pinnedDraftRoot)) {
            throw new ResourceIntegrityError("session draft directory changed while reading");
          }
          const normReal = normalizeDarwinPath(real, options.platform);
          if (!inside(dirReal, normReal)) {
            throw new ResourceIntegrityError("file resolved outside source directory");
          }
          if (options.pinnedDraftRoot && !inside(options.pinnedDraftRoot.realpath, normReal)) {
            throw new ResourceIntegrityError("file resolved outside session draft directory");
          }
          if (options.workspaceCheck) {
            const wsRoot = options.workspaceCheck.bound.checkout.workspaceRoot.realpath;
            if (!inside(wsRoot, normReal) || !inWorkspaceCheckout(wsRoot, normReal)) {
              throw new ResourceIntegrityError("file resolved outside workspace checkout");
            }
          }
        });
      } catch (error) {
        if (error instanceof ArtifactImportError) throw error;
        if (error instanceof AttachmentTooLarge) {
          throw new ArtifactImportError(`artifact exceeds maximum total size (${ATTACHMENT_MAX_BYTES} bytes)`, {
            cause: error,
          });
        }
        if (error instanceof ResourceIntegrityError || error instanceof AttachmentIsFolder) {
          throw new ArtifactImportError(error.message, { cause: error });
        }
        throw new ArtifactImportError(
          `failed reading ${childRel}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }

      totalBytes += bytes.length;
      if (totalBytes > ATTACHMENT_MAX_BYTES) {
        throw new ArtifactImportError(`artifact exceeds maximum total size (${ATTACHMENT_MAX_BYTES} bytes)`);
      }
      entries.push({
        path: entryPath,
        mime: inferArtifactMime(bytes, entryPath),
        bytes,
      });
    }
  };

  walk(dirReal, "", 0);
  if (entries.length === 0) {
    throw new ArtifactImportError("artifact directory contains no publishable files");
  }
  assertNoTreeCollision(entries.map((e) => e.path));
  return entries;
}

/**
 * Validates and loads an artifact payload from one of four sources:
 * 1. `content` (single inline text file, ≤ 512 KiB)
 * 2. `files` (inline multi-file bundle, ≤ 64 files, ≤ 512 KiB total)
 * 3. `path` (single file strictly inside THIS thread's `SessionDrafts` or bound `Workspace`)
 * 4. `dir` (directory strictly inside THIS thread's `SessionDrafts` or a bound `Workspace` subdirectory)
 */
export function prepareArtifactPayload(
  orchestrator: Orchestrator,
  thread: Thread,
  input: ArtifactImportInput,
  options: { homeDir?: string; platform?: NodeJS.Platform; fallbackTitle?: string } = {},
): PreparedArtifactPayload {
  const homeDir = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const workspaceProtectedRoots = resolveProtectedRoots(
    [orchestrator.resources.root, orchestrator.drafts.root],
    platform,
  );
  const draftProtectedRoots = resolveProtectedRoots([orchestrator.resources.root], platform);

  const sourceCount =
    Number(input.content !== undefined) +
    Number(input.files !== undefined) +
    Number(input.path !== undefined) +
    Number(input.dir !== undefined);
  if (sourceCount !== 1) {
    throw new ArtifactImportError("provide exactly one of content, files, path, or dir");
  }

  let entries: PreparedArtifactEntry[];
  let entryPath: string;
  let defaultTitle: string;

  if (input.content !== undefined) {
    const bytes = Buffer.from(input.content, "utf8");
    if (bytes.length > INLINE_ARTIFACT_MAX_BYTES) {
      throw new ArtifactImportError(
        `inline content exceeds ${INLINE_ARTIFACT_MAX_BYTES} bytes; write large files to ${orchestrator.drafts.dirFor(thread.id)} and pass path instead`,
      );
    }
    entryPath = input.entryPath
      ? normalizeEntryPath(input.entryPath)
      : defaultInlineEntryPath(input.title, input.kind, input.mime);
    const mime = inferArtifactMime(bytes, entryPath, input.mime, true);
    entries = [{ path: entryPath, mime, bytes }];
    defaultTitle = basename(entryPath);
  } else if (input.files !== undefined) {
    if (input.files.length === 0 || input.files.length > INLINE_ARTIFACT_MAX_FILES) {
      throw new ArtifactImportError(`files must contain between 1 and ${INLINE_ARTIFACT_MAX_FILES} entries`);
    }
    let totalBytes = 0;
    entries = input.files.map((file) => {
      const normalizedPath = normalizeEntryPath(file.path);
      const bytes = Buffer.from(file.content, "utf8");
      totalBytes += bytes.length;
      if (totalBytes > INLINE_ARTIFACT_MAX_BYTES) {
        throw new ArtifactImportError(
          `inline files exceed ${INLINE_ARTIFACT_MAX_BYTES} bytes total; write large bundles to ${orchestrator.drafts.dirFor(thread.id)} and pass dir instead`,
        );
      }
      return {
        path: normalizedPath,
        mime: inferArtifactMime(bytes, normalizedPath, file.mime, true),
        bytes,
      };
    });
    assertNoTreeCollision(entries.map((e) => e.path));
    entryPath = chooseEntryPath(entries, input.entryPath);
    defaultTitle = basename(entryPath);
  } else if (input.path !== undefined) {
    const rawPath = input.path;
    if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\") || /\p{Cc}/u.test(rawPath)) {
      throw new ArtifactImportError(`invalid source path: ${JSON.stringify(rawPath)}`);
    }
    const isAbsOrHome = isAbsolute(rawPath) || rawPath.startsWith("~/");
    const inDraftsRoot = isAbsOrHome && orchestrator.drafts.containsPath(rawPath, homeDir);

    let draftHit: ResolvedDraftPath | null = null;
    try {
      draftHit = orchestrator.drafts.resolvePath(thread.id, rawPath, { homeDir });
    } catch (error) {
      throw new ArtifactImportError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    if (inDraftsRoot && !draftHit) {
      throw new ArtifactImportError("path is outside this conversation's draft folder");
    }
    if (draftHit && draftHit.kind === "dir") {
      throw new ArtifactImportError("path points to a directory; pass dir instead of path");
    }

    const bound = inDraftsRoot ? null : bindThreadWorkspace(orchestrator, thread);
    const workspaceHit =
      bound && !inDraftsRoot
        ? resolveWorkspaceFilePath(bound, rawPath, homeDir, platform, workspaceProtectedRoots)
        : null;

    if (draftHit && workspaceHit && !isAbsOrHome) {
      throw new ArtifactImportError(
        `relative path ${JSON.stringify(rawPath)} exists in both the session draft folder and the workspace; pass an absolute path to disambiguate`,
      );
    }

    const target = draftHit
      ? {
          kind: "draft" as const,
          absolutePath: draftHit.absolutePath,
          name: basename(draftHit.relativePath),
          pinnedDraftRoot: draftHit.threadDir,
        }
      : workspaceHit
        ? { kind: "workspace" as const, absolutePath: workspaceHit.absolutePath, name: basename(workspaceHit.repoPath) }
        : null;
    if (!target) {
      throw new ArtifactImportError(
        `file not found inside this conversation's draft folder (${orchestrator.drafts.dirFor(thread.id)}) or bound workspace`,
      );
    }

    let bytes: Buffer;
    try {
      bytes = readRegular(target.absolutePath, undefined, (real) => {
        if (target.kind === "draft") {
          assertOutsideProtectedRoots(draftProtectedRoots, real, platform);
          if (!matchesDirectoryIdentity(target.pinnedDraftRoot)) {
            throw new ResourceIntegrityError("session draft directory changed while reading");
          }
          const normReal = normalizeDarwinPath(real, platform);
          if (!inside(target.pinnedDraftRoot.realpath, normReal)) {
            throw new ResourceIntegrityError("file resolved outside session draft folder");
          }
        } else if (bound) {
          assertOutsideProtectedRoots(workspaceProtectedRoots, real, platform);
          const normReal = normalizeDarwinPath(real, platform);
          const wsRoot = bound.checkout.workspaceRoot.realpath;
          if (!inside(wsRoot, normReal) || !inWorkspaceCheckout(wsRoot, normReal)) {
            throw new ResourceIntegrityError("file resolved outside workspace checkout");
          }
        }
      });
    } catch (error) {
      if (error instanceof ArtifactImportError) throw error;
      if (error instanceof AttachmentIsFolder) {
        throw new ArtifactImportError("path points to a directory; pass dir instead of path", { cause: error });
      }
      if (error instanceof AttachmentTooLarge) {
        throw new ArtifactImportError(`file exceeds maximum artifact size (${ATTACHMENT_MAX_BYTES} bytes)`, {
          cause: error,
        });
      }
      if (error instanceof ResourceIntegrityError) {
        throw new ArtifactImportError(error.message, { cause: error });
      }
      throw new ArtifactImportError(`failed reading file: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }

    entryPath = input.entryPath ? normalizeEntryPath(input.entryPath) : normalizeEntryPath(safeName(target.name));
    const mime = inferArtifactMime(bytes, entryPath, input.mime);
    entries = [{ path: entryPath, mime, bytes }];
    defaultTitle = basename(entryPath);
  } else {
    const rawDir = input.dir!;
    if (!rawDir || rawDir.includes("\0") || rawDir.includes("\\") || /\p{Cc}/u.test(rawDir)) {
      throw new ArtifactImportError(`invalid source directory: ${JSON.stringify(rawDir)}`);
    }
    const isAbsOrHome = isAbsolute(rawDir) || rawDir.startsWith("~/");
    const inDraftsRoot = isAbsOrHome && orchestrator.drafts.containsPath(rawDir, homeDir);

    let draftHit: ResolvedDraftPath | null = null;
    try {
      draftHit = orchestrator.drafts.resolvePath(thread.id, rawDir, { allowRoot: true, homeDir });
    } catch (error) {
      throw new ArtifactImportError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    if (inDraftsRoot && !draftHit) {
      throw new ArtifactImportError("dir is outside this conversation's draft folder");
    }
    if (draftHit && draftHit.kind !== "dir") {
      throw new ArtifactImportError("dir points to a file; pass path instead of dir");
    }

    const bound = inDraftsRoot ? null : bindThreadWorkspace(orchestrator, thread);
    const workspaceDir =
      bound && !inDraftsRoot
        ? resolveWorkspaceSubdir(bound, rawDir, homeDir, platform, workspaceProtectedRoots, draftHit !== null)
        : null;

    if (draftHit && workspaceDir && !isAbsOrHome) {
      throw new ArtifactImportError(
        `relative dir ${JSON.stringify(rawDir)} exists in both the session draft folder and the workspace; pass an absolute path to disambiguate`,
      );
    }

    if (draftHit) {
      entries = collectDirectoryEntries(draftHit.absolutePath, {
        protectedRoots: draftProtectedRoots,
        platform,
        pinnedDraftRoot: draftHit.threadDir,
      });
      entryPath = chooseEntryPath(entries, input.entryPath);
      defaultTitle = draftHit.relativePath ? basename(draftHit.relativePath) : basename(entryPath);
    } else if (workspaceDir && bound) {
      entries = collectDirectoryEntries(workspaceDir.absolutePath, {
        protectedRoots: workspaceProtectedRoots,
        platform,
        workspaceCheck: { bound, repoPrefix: workspaceDir.repoDir },
      });
      entryPath = chooseEntryPath(entries, input.entryPath);
      defaultTitle = basename(workspaceDir.repoDir);
    } else {
      throw new ArtifactImportError(
        `directory not found inside this conversation's draft folder (${orchestrator.drafts.dirFor(thread.id)}) or a bound workspace subdirectory`,
      );
    }
  }

  const entry = entries.find((e) => e.path === entryPath)!;
  const kind = inferArtifactKind(entry, entries.length, input.kind);
  const rawTitle = input.title?.trim() || options.fallbackTitle || defaultTitle || basename(entryPath);
  const title = [...toWellFormedText(rawTitle)].slice(0, 255).join("");
  if (!title) throw new ArtifactImportError("artifact title must not be empty");
  return { title, kind, entryPath, entries };
}

/**
 * Publishes or revises an artifact via `ResourceStore.publish`, supporting `commandId` idempotency and
 * transactionally cleaning up internal staging copies once done without masking the publish outcome.
 */
export function publishPreparedArtifact(
  orchestrator: Orchestrator,
  params:
    | {
        mode: "create";
        threadId: string;
        turnId: string | null;
        commandId: string;
        actorId: string;
        identity: CommandIdentity;
        payload: PreparedArtifactPayload;
        intent?: PublicationIntent;
        checkExisting?: boolean;
        onCleanupError?: (error: unknown, uploadIds: string[]) => void;
      }
    | {
        mode: "revise";
        artifactId: string;
        expectedHeadRevisionId: string;
        sourceTurnId: string | null;
        commandId: string;
        actorId: string;
        identity: CommandIdentity;
        payload: PreparedArtifactPayload;
        intent?: PublicationIntent;
        checkExisting?: boolean;
        onCleanupError?: (error: unknown, uploadIds: string[]) => void;
      },
): ArtifactRef {
  if (params.checkExisting) {
    const previous = orchestrator.rpcResult(params.commandId, params.identity);
    if (previous !== undefined) return ArtifactRef.parse(previous);
  }

  const staged: ArtifactUpload[] = [];
  try {
    const draftEntries = params.payload.entries.map((entry) => {
      const upload = orchestrator.resources.stageArtifact(entry.bytes, params.actorId);
      staged.push(upload);
      return { path: entry.path, mime: entry.mime, upload };
    });
    const draft = { entryPath: params.payload.entryPath, entries: draftEntries };
    if (params.mode === "create") {
      return orchestrator.resources.publish(
        {
          commandId: params.commandId,
          threadId: params.threadId,
          ...(params.turnId ? { turnId: params.turnId } : {}),
          title: params.payload.title,
          kind: params.payload.kind,
          draft,
        },
        params.identity,
        "agent",
        undefined,
        "deliverable",
        params.intent,
      );
    }
    return orchestrator.resources.publish(
      {
        commandId: params.commandId,
        artifactId: params.artifactId,
        expectedHeadRevisionId: params.expectedHeadRevisionId,
        ...(params.sourceTurnId ? { sourceTurnId: params.sourceTurnId } : {}),
        draft,
      },
      params.identity,
      "agent",
      undefined,
      "deliverable",
      params.intent,
    );
  } finally {
    if (staged.length > 0) {
      try {
        orchestrator.resources.discardArtifactUploads(staged, params.actorId);
      } catch (cleanupError) {
        params.onCleanupError?.(
          cleanupError,
          staged.map((u) => u.uploadId),
        );
      }
    }
  }
}

export function payloadFingerprint(payload: PreparedArtifactPayload) {
  return {
    entryPath: payload.entryPath,
    entries: payload.entries
      .map((e) => [e.path, e.mime, digestOf(e.bytes)] as const)
      .toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  };
}
