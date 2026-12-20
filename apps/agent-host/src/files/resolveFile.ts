import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import type { FileResolution } from "@suco/protocol";
import { inside, ResourceIntegrityError } from "../resources/files.ts";
import { physicalPath } from "../workspaces/checkoutIdentity.ts";
import type { WorkspaceFileAccess } from "./workspaceFileAccess.ts";

export type BoundWorkspaceFiles = ReturnType<WorkspaceFileAccess["bind"]>;
export type ResolvedWorkspaceHit = { repoPath: string; absolutePath: string };

const SENSITIVE_SEGMENTS = new Set([".ssh", ".gnupg", ".aws"]);
const AMBIGUOUS_CANDIDATES_LIMIT = 20;
const MENTIONED_TEXT_SCAN_MAX = 200_000;
const LOCAL_FILE_URL_RE = /^file:\/\/(?:localhost)?(\/.*)$/i;
const MENTIONED_FILE_URL_RE = /file:\/\/(?:localhost)?(\/[^\s"'`<>()[\]{}「」『』【】（）《》，。、；：！？]+)/gi;
const MENTIONED_MD_LINK_RE = /\]\(((?:~\/|\/)[^)\r\n]+)\)/g;
const MENTIONED_QUOTED_PATH_RE = /(["'`])((?:~\/|\/)[^"'`\r\n]+)\1/g;
const MENTIONED_ESCAPED_PATH_RE =
  /(?<![\p{L}\p{N}.:/@%\\-])((?:~\/|\/)(?:[\p{L}\p{N}.@+_-]|\\ )+(?:\/(?:[\p{L}\p{N}.@+_-]|\\ )+)*\/?(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?)/gu;
const MENTIONED_PATH_RE =
  /(?<![\p{L}\p{N}.:/@%\\-])((?:~\/[\p{L}\p{N}.@+_-]+(?:\/[\p{L}\p{N}.@+_-]+)*|\/[\p{L}\p{N}.@+_-]+(?:\/[\p{L}\p{N}.@+_-]+)+)\/?(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?)/gu;
const LINE_SUFFIX_RE = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/;
const UNSAFE_QUOTED_PATH_RE = /[;|&<>$\n\r「」『』【】（）《》，。、；：！？]|\/\/| --/;

/**
 * Extracts explicit absolute (`/…`), home (`~/…`), and local `file://…` file paths mentioned in text
 * (assistant/user messages or shell commands), prioritizing explicit boundaries (file URLs, Markdown links,
 * quoted paths, shell-escaped spaces) before conservative plain-text scanning to avoid truncated prefixes.
 */
export function extractMentionedPaths(text: string): string[] {
  if (!text) return [];
  const sample = text.length > MENTIONED_TEXT_SCAN_MAX ? text.slice(0, MENTIONED_TEXT_SCAN_MAX) : text;
  const seen = new Set<string>();
  const consumed: [number, number][] = [];

  const overlapsConsumed = (start: number, end: number) => consumed.some(([a, b]) => start < b && end > a);
  const markConsumed = (start: number, end: number) => {
    consumed.push([start, end]);
  };
  const add = (raw: string, decodePercent: boolean) => {
    let stripped = raw
      .replace(/[.,;:]+$/, "")
      .replace(LINE_SUFFIX_RE, "")
      .replace(/[.,;:]+$/, "");
    if (decodePercent) {
      try {
        stripped = decodeURIComponent(stripped);
      } catch {
        return;
      }
    }
    if (!stripped || stripped.endsWith("/") || stripped.length > 4096) return;
    if (stripped.includes("\0") || stripped.includes("\\") || /\p{Cc}/u.test(stripped)) return;
    if (stripped.split("/").includes("..")) return;
    if (stripped.startsWith("/") && !/^\/[^/]+\/[^/]+/.test(stripped)) return;
    seen.add(stripped);
  };

  // 1. Local file:// URLs (keep raw so stripFileScheme decodes percent-encoding exactly once).
  for (const match of sample.matchAll(MENTIONED_FILE_URL_RE)) {
    const raw = match[0];
    const start = match.index ?? 0;
    if (!raw) continue;
    markConsumed(start, start + raw.length);
    add(raw, false);
  }

  // 2. Markdown link targets like [guide](/Users/alice/My%20Docs/skills.json#L12).
  for (const match of sample.matchAll(MENTIONED_MD_LINK_RE)) {
    const raw = match[1];
    const full = match[0];
    const matchStart = match.index ?? 0;
    if (!raw || !full) continue;
    const targetStart = matchStart + 2;
    const targetEnd = targetStart + raw.length;
    if (overlapsConsumed(targetStart, targetEnd)) continue;
    if (raw.includes("://")) continue;
    markConsumed(targetStart, targetEnd);
    add(raw, true);
  }

  // 3. Quoted or backtick-wrapped paths like "/Users/alice/My Docs/skills-hub/manifest.yaml".
  for (const match of sample.matchAll(MENTIONED_QUOTED_PATH_RE)) {
    const raw = match[2];
    const matchStart = match.index ?? 0;
    if (!raw) continue;
    const targetStart = matchStart + 1;
    const targetEnd = targetStart + raw.length;
    if (overlapsConsumed(targetStart, targetEnd)) continue;
    if (UNSAFE_QUOTED_PATH_RE.test(raw)) continue;
    markConsumed(targetStart, targetEnd);
    add(raw, false);
  }

  // 4. Shell backslash-escaped space paths like /Users/alice/My\ Docs/skills-hub/manifest.yaml.
  for (const match of sample.matchAll(MENTIONED_ESCAPED_PATH_RE)) {
    const raw = match[1];
    const start = match.index ?? 0;
    if (!raw || !raw.includes("\\ ")) continue;
    const end = start + raw.length;
    if (overlapsConsumed(start, end)) continue;
    markConsumed(start, end);
    add(raw.replaceAll("\\ ", " "), false);
  }

  // 5. Plain unquoted paths in remaining text; reject prefixes truncated at %XX or backslash escapes.
  for (const match of sample.matchAll(MENTIONED_PATH_RE)) {
    const raw = match[1];
    const start = match.index ?? 0;
    if (!raw) continue;
    const end = start + raw.length;
    if (overlapsConsumed(start, end)) continue;
    const tail = sample.slice(end, end + 3);
    if (/^%[0-9a-fA-F]{2}/.test(tail) || tail.startsWith("\\ ")) continue;
    add(raw, false);
  }

  return [...seen];
}

export function normalizeDarwinPath(path: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? path.replace(/^\/(var|tmp)(?=\/|$)/, "/private/$1") : path;
}

export function tryRealpath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function hasSensitiveSegment(path: string, platform: NodeJS.Platform = process.platform): boolean {
  for (const part of path.split("/")) {
    const key = platform === "darwin" ? part.toLowerCase() : part;
    if (SENSITIVE_SEGMENTS.has(key)) return true;
  }
  return false;
}

function insidePath(root: string, candidate: string, platform: NodeJS.Platform): boolean {
  if (inside(root, candidate)) return true;
  if (platform === "darwin") {
    return inside(root.normalize("NFC").toLowerCase(), candidate.normalize("NFC").toLowerCase());
  }
  return false;
}

function resolveManagedRoots(
  roots: readonly (string | undefined)[],
  platform: NodeJS.Platform,
): { ok: true; roots: string[] } | { ok: false } {
  const out: string[] = [];
  for (const root of roots) {
    if (!root) continue;
    try {
      out.push(normalizeDarwinPath(physicalPath(root), platform));
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, roots: out };
}

function isInsideManagedRoots(candidate: string, managedRoots: readonly string[], platform: NodeJS.Platform): boolean {
  if (managedRoots.length === 0) return false;
  const normalized = normalizeDarwinPath(resolve(candidate), platform);
  let physical: string;
  try {
    physical = normalizeDarwinPath(physicalPath(normalized), platform);
  } catch {
    return true;
  }
  for (const managedRoot of managedRoots) {
    if (insidePath(managedRoot, normalized, platform) || insidePath(managedRoot, physical, platform)) {
      return true;
    }
  }
  return false;
}

function inspectPhysicalOutsidePath(
  normalized: string,
  managedRoots: readonly string[],
  rootRealpath: string | null,
  platform: NodeJS.Platform,
): { safe: true; physical: string } | { safe: false } {
  if (hasSensitiveSegment(normalized, platform)) return { safe: false };
  let physical: string;
  try {
    // Fail closed when physical path verification throws (EACCES, EPERM, ELOOP, ENOTDIR).
    physical = normalizeDarwinPath(physicalPath(normalized), platform);
  } catch {
    return { safe: false };
  }
  if (hasSensitiveSegment(physical, platform)) return { safe: false };
  for (const managedRoot of managedRoots) {
    if (insidePath(managedRoot, normalized, platform) || insidePath(managedRoot, physical, platform)) {
      return { safe: false };
    }
  }
  // An external symlink whose physical target falls inside the current workspace must never bypass workspace verification.
  if (rootRealpath && extractWorkspaceRelativePath(rootRealpath, physical, platform).inWorkspace) {
    return { safe: false };
  }
  return { safe: true, physical };
}

export function isSensitivePath(
  path: string,
  resourcesRoot?: string,
  platform: NodeJS.Platform = process.platform,
  protectedRoots?: readonly string[],
): boolean {
  const normalized = normalizeDarwinPath(resolve(path), platform);
  const managed = resolveManagedRoots([resourcesRoot, ...(protectedRoots ?? [])], platform);
  if (!managed.ok) return true;
  return !inspectPhysicalOutsidePath(normalized, managed.roots, null, platform).safe;
}

/**
 * Extracts a workspace-relative path if `candidateAbsolute` falls inside `rootRealpath`.
 * Handles macOS APFS case-insensitive root spelling without following arbitrary symlinks into the workspace.
 */
export function extractWorkspaceRelativePath(
  rootRealpath: string,
  candidateAbsolute: string,
  platform: NodeJS.Platform = process.platform,
): { inWorkspace: true; rel: string } | { inWorkspace: false } {
  const normalized = normalizeDarwinPath(resolve(candidateAbsolute), platform);
  if (normalized === rootRealpath) return { inWorkspace: true, rel: "" };
  if (inside(rootRealpath, normalized)) {
    return { inWorkspace: true, rel: relative(rootRealpath, normalized).split(sep).join("/") };
  }
  if (platform === "darwin") {
    const rootParts = rootRealpath.split("/").filter(Boolean);
    const candParts = normalized.split("/").filter(Boolean);
    if (candParts.length >= rootParts.length) {
      const candPrefix = "/" + candParts.slice(0, rootParts.length).join("/");
      if (
        candPrefix.normalize("NFC").toLowerCase() === rootRealpath.normalize("NFC").toLowerCase() &&
        tryRealpath(candPrefix) === rootRealpath
      ) {
        return { inWorkspace: true, rel: candParts.slice(rootParts.length).join("/") };
      }
    }
  }
  return { inWorkspace: false };
}

function stripFileScheme(raw: string): string | null {
  if (!/^file:/i.test(raw)) return raw;
  const match = LOCAL_FILE_URL_RE.exec(raw);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

function expandHomeFromResolved(path: string, resolvedHome: string): string {
  if (!path.startsWith("~/")) return path;
  return join(resolvedHome, path.slice(2));
}

function expandHome(path: string, homeDir: string, platform: NodeJS.Platform): string {
  if (!path.startsWith("~/")) return path;
  const home = normalizeDarwinPath(tryRealpath(homeDir), platform);
  return join(home, path.slice(2));
}

function safeResolveRegular(bound: BoundWorkspaceFiles, rel: string): ResolvedWorkspaceHit | null {
  try {
    return bound.resolveRegular(rel);
  } catch (error) {
    if (error instanceof ResourceIntegrityError) return null;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

function candidateToWorkspaceRel(
  raw: string,
  rootRealpath: string,
  resolvedHome: string,
  platform: NodeJS.Platform,
): string | null {
  const path = stripFileScheme(raw);
  if (!path || path.includes("\0") || path.includes("\\") || /\p{Cc}/u.test(path)) return null;
  if (path.startsWith("/") || path.startsWith("~/")) {
    const expanded = expandHomeFromResolved(path, resolvedHome);
    const extracted = extractWorkspaceRelativePath(rootRealpath, expanded, platform);
    return extracted.inWorkspace && extracted.rel ? extracted.rel : null;
  }
  const cleaned = path.replace(/^(?:\.\/)+/, "").normalize("NFC");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.split("/").includes("..")) return null;
  return cleaned;
}

function matchesPathSuffix(candidatePath: string, targetPath: string, caseInsensitive: boolean): boolean {
  const cand = caseInsensitive ? candidatePath.normalize("NFC").toLowerCase() : candidatePath.normalize("NFC");
  const target = caseInsensitive ? targetPath.normalize("NFC").toLowerCase() : targetPath.normalize("NFC");
  return cand === target || cand.endsWith(`/${target}`);
}

/**
 * Matches a workspace-relative path or bare filename against `candidates` by exact segment-boundary suffix
 * first, then case-insensitive suffix on macOS. Every match is verified through `bound.resolveRegular`.
 */
export function disambiguateWorkspacePath(
  bound: BoundWorkspaceFiles,
  targetPath: string,
  candidates: readonly string[],
  rootRealpath: string,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): ResolvedWorkspaceHit[] {
  const normalizedTarget = targetPath.normalize("NFC");
  let resolvedHome: string | null = null;
  const getHome = () => (resolvedHome ??= normalizeDarwinPath(tryRealpath(homeDir), platform));
  const normalizedCandidates: string[] = [];
  for (const raw of candidates) {
    const rel = candidateToWorkspaceRel(raw, rootRealpath, raw.startsWith("~/") ? getHome() : homeDir, platform);
    if (rel) normalizedCandidates.push(rel);
  }

  const collect = (caseInsensitive: boolean): ResolvedWorkspaceHit[] => {
    const hits = new Map<string, ResolvedWorkspaceHit>();
    for (const rel of normalizedCandidates) {
      if (!matchesPathSuffix(rel, normalizedTarget, caseInsensitive)) continue;
      if (hasSensitiveSegment(rel, platform)) continue;
      const hit = safeResolveRegular(bound, rel);
      if (hit && !hasSensitiveSegment(hit.repoPath, platform)) {
        hits.set(hit.repoPath, hit);
      }
    }
    return [...hits.values()].toSorted((a, b) => (a.repoPath < b.repoPath ? -1 : a.repoPath > b.repoPath ? 1 : 0));
  };

  const exact = collect(false);
  if (exact.length > 0 || platform !== "darwin") return exact;
  return collect(true);
}

/**
 * Matches a bare filename (no `/`) against `candidates` by exact basename first, then
 * case-insensitive basename on macOS. Every match is verified through `bound.resolveRegular`.
 */
export function disambiguateBareFilename(
  bound: BoundWorkspaceFiles,
  targetName: string,
  candidates: readonly string[],
  rootRealpath: string,
  homeDir: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): ResolvedWorkspaceHit[] {
  return disambiguateWorkspacePath(bound, targetName, candidates, rootRealpath, homeDir, platform);
}

function canonicalOutsidePath(normalized: string): string {
  try {
    const info = lstatSync(normalized, { throwIfNoEntry: false });
    if (info && !info.isSymbolicLink()) return realpathSync.native(normalized);
  } catch {
    /* keep normalized path when external target cannot be inspected */
  }
  return normalized;
}

/**
 * Matches a bare filename or relative suffix against external absolute/`~/` candidates from the thread.
 * Pre-filters by basename without filesystem I/O, caches per-request home and resource root resolution,
 * and rejects sensitive paths as well as external symlinks whose physical targets fall inside the workspace.
 */
function disambiguateExternalPath(
  targetPath: string,
  candidates: readonly string[],
  rootRealpath: string,
  managedRootsInput: readonly (string | undefined)[],
  homeDir: string,
  platform: NodeJS.Platform,
): string[] {
  const managed = resolveManagedRoots(managedRootsInput, platform);
  if (!managed.ok) return [];

  const normalizedTarget = targetPath.normalize("NFC");
  const targetBase = basename(normalizedTarget).normalize("NFC");
  const targetBaseFold = platform === "darwin" ? targetBase.toLowerCase() : targetBase;
  const resolvedHome = normalizeDarwinPath(tryRealpath(homeDir), platform);

  const normalizedCandidates: { normalized: string; canonical: string }[] = [];
  const seenNormalized = new Set<string>();
  for (const raw of candidates) {
    const path = stripFileScheme(raw);
    if (!path || path.includes("\0") || path.includes("\\") || /\p{Cc}/u.test(path) || path === "~") continue;
    if (!path.startsWith("/") && !path.startsWith("~/")) continue;
    if (path.split("/").includes("..")) continue;
    const expanded = expandHomeFromResolved(path, resolvedHome);
    const normalized = normalizeDarwinPath(resolve(expanded), platform);
    if (seenNormalized.has(normalized)) continue;
    seenNormalized.add(normalized);

    // Basename pre-filter (zero I/O): canonicalOutsidePath preserves leaf symlinks, so basename stays invariant
    // even when parent directories are symlink aliases.
    const candBase = basename(normalized).normalize("NFC");
    const candBaseFold = platform === "darwin" ? candBase.toLowerCase() : candBase;
    if (candBaseFold !== targetBaseFold) continue;

    if (extractWorkspaceRelativePath(rootRealpath, normalized, platform).inWorkspace) continue;
    if (!inspectPhysicalOutsidePath(normalized, managed.roots, rootRealpath, platform).safe) continue;
    normalizedCandidates.push({ normalized, canonical: canonicalOutsidePath(normalized) });
  }

  const collect = (caseInsensitive: boolean): string[] => {
    const hits = new Set<string>();
    for (const entry of normalizedCandidates) {
      if (
        matchesPathSuffix(entry.normalized, normalizedTarget, caseInsensitive) ||
        matchesPathSuffix(entry.canonical, normalizedTarget, caseInsensitive)
      ) {
        hits.add(entry.canonical);
      }
    }
    return [...hits];
  };

  let matches = collect(false);
  if (matches.length === 0 && platform === "darwin") {
    matches = collect(true);
  }
  if (matches.length <= 1) return matches;

  const existing = matches.filter((p) => {
    try {
      return lstatSync(p, { throwIfNoEntry: false }) !== undefined;
    } catch {
      return false;
    }
  });
  return existing.length > 0 ? existing : matches;
}

export interface ResolveWorkspaceFileOptions {
  bound: BoundWorkspaceFiles;
  rawPath: string;
  allowOutsideWorkspace?: boolean;
  resourcesRoot?: string;
  protectedRoots?: readonly string[];
  threadPaths?: () => readonly string[];
  externalMentionedPaths?: () => readonly string[];
  listWorkspaceFiles?: () => Promise<{ paths: readonly string[]; bound: BoundWorkspaceFiles }>;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export async function resolveWorkspaceFile(options: ResolveWorkspaceFileOptions): Promise<FileResolution> {
  const { bound, resourcesRoot, protectedRoots, threadPaths, externalMentionedPaths, listWorkspaceFiles } = options;
  const managedRootsInput = [resourcesRoot, ...(protectedRoots ?? [])];
  const homeDir = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const rootRealpath = bound.checkout.workspaceRoot.realpath;

  const p = stripFileScheme(options.rawPath);
  if (!p || p.includes("\0") || p.includes("\\") || /\p{Cc}/u.test(p) || p === "~") {
    return { status: "missing" };
  }

  if (p.startsWith("/") || p.startsWith("~/")) {
    // A workspace-only grant must not probe the home directory or a case-variant root via realpath.
    const expanded =
      !options.allowOutsideWorkspace && p.startsWith("~/")
        ? join(homeDir, p.slice(2))
        : expandHome(p, homeDir, platform);
    const normalized = normalizeDarwinPath(resolve(expanded), platform);
    if (!options.allowOutsideWorkspace && !inside(rootRealpath, normalized)) return { status: "missing" };
    const managed = resolveManagedRoots(managedRootsInput, platform);
    if (!managed.ok) return { status: "missing" };
    const extracted = extractWorkspaceRelativePath(rootRealpath, normalized, platform);
    if (extracted.inWorkspace) {
      if (!extracted.rel || hasSensitiveSegment(extracted.rel, platform)) return { status: "missing" };
      const hit = safeResolveRegular(bound, extracted.rel);
      if (
        !hit ||
        hasSensitiveSegment(hit.repoPath, platform) ||
        isInsideManagedRoots(hit.absolutePath, managed.roots, platform)
      ) {
        return { status: "missing" };
      }
      return { status: "resolved", repoPath: hit.repoPath, absolutePath: hit.absolutePath };
    }
    if (!inspectPhysicalOutsidePath(normalized, managed.roots, rootRealpath, platform).safe) {
      return { status: "missing" };
    }
    return { status: "outside_workspace", absolutePath: canonicalOutsidePath(normalized) };
  }

  const managed = resolveManagedRoots(managedRootsInput, platform);
  if (!managed.ok) return { status: "missing" };

  const cleaned = p.replace(/^(?:\.\/)+/, "").normalize("NFC");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.split("/").includes("..")) {
    return { status: "missing" };
  }
  if (hasSensitiveSegment(cleaned, platform)) return { status: "missing" };

  const exact = safeResolveRegular(bound, cleaned);
  if (
    exact &&
    !hasSensitiveSegment(exact.repoPath, platform) &&
    !isInsideManagedRoots(exact.absolutePath, managed.roots, platform)
  ) {
    return { status: "resolved", repoPath: exact.repoPath, absolutePath: exact.absolutePath };
  }

  const rawThreadPaths = threadPaths ? threadPaths() : null;
  let touchedWorkspaceHits: ResolvedWorkspaceHit[] = [];
  if (rawThreadPaths) {
    touchedWorkspaceHits = disambiguateWorkspacePath(
      bound,
      cleaned,
      rawThreadPaths,
      rootRealpath,
      homeDir,
      platform,
    ).filter((hit) => !isInsideManagedRoots(hit.absolutePath, managed.roots, platform));
    if (touchedWorkspaceHits.length === 1) {
      return {
        status: "resolved",
        repoPath: touchedWorkspaceHits[0]!.repoPath,
        absolutePath: touchedWorkspaceHits[0]!.absolutePath,
      };
    }
  }

  let effectiveRoot = rootRealpath;
  if (listWorkspaceFiles) {
    const { paths, bound: freshBound } = await listWorkspaceFiles();
    effectiveRoot = freshBound.checkout.workspaceRoot.realpath;
    const indexed = disambiguateWorkspacePath(freshBound, cleaned, paths, effectiveRoot, homeDir, platform).filter(
      (hit) => !isInsideManagedRoots(hit.absolutePath, managed.roots, platform),
    );
    if (touchedWorkspaceHits.length > 1) {
      const merged = new Map<string, ResolvedWorkspaceHit>();
      for (const hit of touchedWorkspaceHits) merged.set(hit.repoPath, hit);
      for (const hit of indexed) merged.set(hit.repoPath, hit);
      const combined = [...merged.values()].toSorted((a, b) =>
        a.repoPath < b.repoPath ? -1 : a.repoPath > b.repoPath ? 1 : 0,
      );
      return {
        status: "ambiguous",
        query: cleaned.slice(0, 255),
        count: combined.length,
        candidates: combined.slice(0, AMBIGUOUS_CANDIDATES_LIMIT).map((hit) => hit.repoPath),
      };
    }
    if (indexed.length === 1) {
      return { status: "resolved", repoPath: indexed[0]!.repoPath, absolutePath: indexed[0]!.absolutePath };
    }
    if (indexed.length > 1) {
      return {
        status: "ambiguous",
        query: cleaned.slice(0, 255),
        count: indexed.length,
        candidates: indexed.slice(0, AMBIGUOUS_CANDIDATES_LIMIT).map((hit) => hit.repoPath),
      };
    }
  }

  if (touchedWorkspaceHits.length > 1) {
    return {
      status: "ambiguous",
      query: cleaned.slice(0, 255),
      count: touchedWorkspaceHits.length,
      candidates: touchedWorkspaceHits.slice(0, AMBIGUOUS_CANDIDATES_LIMIT).map((hit) => hit.repoPath),
    };
  }

  if (options.allowOutsideWorkspace) {
    if (rawThreadPaths) {
      const toolHits = disambiguateExternalPath(
        cleaned,
        rawThreadPaths,
        effectiveRoot,
        managedRootsInput,
        homeDir,
        platform,
      );
      if (toolHits.length === 1) return { status: "outside_workspace", absolutePath: toolHits[0]! };
      if (toolHits.length > 1) return { status: "missing" };
    }
    if (externalMentionedPaths) {
      const mentionedHits = disambiguateExternalPath(
        cleaned,
        externalMentionedPaths(),
        effectiveRoot,
        managedRootsInput,
        homeDir,
        platform,
      );
      if (mentionedHits.length === 1) return { status: "outside_workspace", absolutePath: mentionedHits[0]! };
    }
  }

  return { status: "missing" };
}
