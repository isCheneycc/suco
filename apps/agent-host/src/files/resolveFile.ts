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

function tryPhysicalPath(path: string): string {
  try {
    return physicalPath(path);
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

export function isSensitivePath(
  path: string,
  resourcesRoot?: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalized = normalizeDarwinPath(resolve(path), platform);
  const physical = normalizeDarwinPath(tryPhysicalPath(normalized), platform);
  if (hasSensitiveSegment(normalized, platform) || hasSensitiveSegment(physical, platform)) return true;
  if (resourcesRoot) {
    const managed = normalizeDarwinPath(tryPhysicalPath(resourcesRoot), platform);
    if (inside(managed, normalized) || inside(managed, physical)) return true;
  }
  return false;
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

function stripFileScheme(raw: string): string {
  if (!raw.startsWith("file://")) return raw;
  const withoutScheme = raw.slice("file://".length).replace(/^localhost(?=\/)/i, "");
  try {
    return decodeURIComponent(withoutScheme);
  } catch {
    return withoutScheme;
  }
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
  homeDir: string,
  platform: NodeJS.Platform,
): string | null {
  const path = stripFileScheme(raw);
  if (!path || path.includes("\0") || path.includes("\\") || /\p{Cc}/u.test(path)) return null;
  if (path.startsWith("/") || path.startsWith("~/")) {
    const expanded = expandHome(path, homeDir, platform);
    const extracted = extractWorkspaceRelativePath(rootRealpath, expanded, platform);
    return extracted.inWorkspace && extracted.rel ? extracted.rel : null;
  }
  const cleaned = path.replace(/^(?:\.\/)+/, "").normalize("NFC");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.split("/").includes("..")) return null;
  return cleaned;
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
  const normalizedTarget = targetName.normalize("NFC");
  const normalizedCandidates: string[] = [];
  for (const raw of candidates) {
    const rel = candidateToWorkspaceRel(raw, rootRealpath, homeDir, platform);
    if (rel) normalizedCandidates.push(rel);
  }

  const collect = (caseInsensitive: boolean): ResolvedWorkspaceHit[] => {
    const hits = new Map<string, ResolvedWorkspaceHit>();
    const targetKey = caseInsensitive ? normalizedTarget.toLowerCase() : normalizedTarget;
    for (const rel of normalizedCandidates) {
      const base = basename(rel).normalize("NFC");
      const baseKey = caseInsensitive ? base.toLowerCase() : base;
      if (baseKey !== targetKey) continue;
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

function canonicalOutsidePath(normalized: string): string {
  try {
    const info = lstatSync(normalized, { throwIfNoEntry: false });
    if (info && !info.isSymbolicLink()) return realpathSync.native(normalized);
  } catch {
    /* keep normalized path when external target cannot be inspected */
  }
  return normalized;
}

export interface ResolveWorkspaceFileOptions {
  bound: BoundWorkspaceFiles;
  rawPath: string;
  allowOutsideWorkspace?: boolean;
  resourcesRoot?: string;
  threadPaths?: () => readonly string[];
  listWorkspaceFiles?: () => Promise<{ paths: readonly string[]; bound: BoundWorkspaceFiles }>;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export async function resolveWorkspaceFile(options: ResolveWorkspaceFileOptions): Promise<FileResolution> {
  const { bound, resourcesRoot, threadPaths, listWorkspaceFiles } = options;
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
    const extracted = extractWorkspaceRelativePath(rootRealpath, normalized, platform);
    if (extracted.inWorkspace) {
      if (!extracted.rel || hasSensitiveSegment(extracted.rel, platform)) return { status: "missing" };
      const hit = safeResolveRegular(bound, extracted.rel);
      if (!hit || hasSensitiveSegment(hit.repoPath, platform)) return { status: "missing" };
      return { status: "resolved", repoPath: hit.repoPath, absolutePath: hit.absolutePath };
    }
    if (isSensitivePath(normalized, resourcesRoot, platform)) return { status: "missing" };
    return { status: "outside_workspace", absolutePath: canonicalOutsidePath(normalized) };
  }

  const cleaned = p.replace(/^(?:\.\/)+/, "").normalize("NFC");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.split("/").includes("..")) {
    return { status: "missing" };
  }
  if (hasSensitiveSegment(cleaned, platform)) return { status: "missing" };

  const exact = safeResolveRegular(bound, cleaned);
  if (exact && !hasSensitiveSegment(exact.repoPath, platform)) {
    return { status: "resolved", repoPath: exact.repoPath, absolutePath: exact.absolutePath };
  }

  if (cleaned.includes("/")) return { status: "missing" };

  if (threadPaths) {
    const touched = disambiguateBareFilename(bound, cleaned, threadPaths(), rootRealpath, homeDir, platform);
    if (touched.length === 1) {
      return { status: "resolved", repoPath: touched[0]!.repoPath, absolutePath: touched[0]!.absolutePath };
    }
  }

  if (!listWorkspaceFiles) return { status: "missing" };

  const { paths, bound: freshBound } = await listWorkspaceFiles();
  const freshRoot = freshBound.checkout.workspaceRoot.realpath;
  const indexed = disambiguateBareFilename(freshBound, cleaned, paths, freshRoot, homeDir, platform);
  if (indexed.length === 0) return { status: "missing" };
  if (indexed.length === 1) {
    return { status: "resolved", repoPath: indexed[0]!.repoPath, absolutePath: indexed[0]!.absolutePath };
  }
  return {
    status: "ambiguous",
    query: cleaned,
    count: indexed.length,
    candidates: indexed.slice(0, AMBIGUOUS_CANDIDATES_LIMIT).map((hit) => hit.repoPath),
  };
}
