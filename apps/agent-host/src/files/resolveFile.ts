import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import type { FileResolution } from "@suco/protocol";
import { inside, ResourceIntegrityError } from "../resources/files.ts";
import { physicalPath } from "../workspaces/checkoutIdentity.ts";
import type { WorkspaceFileAccess } from "./workspaceFileAccess.ts";

export type BoundWorkspaceFiles = ReturnType<WorkspaceFileAccess["bind"]>;

const SENSITIVE_SEGMENTS = new Set([".ssh", ".gnupg", ".aws"]);
const LOCAL_FILE_URL_RE = /^file:\/\/(?:localhost)?(\/.*)$/i;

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

function isSafeOutsidePath(
  normalized: string,
  managedRoots: readonly string[],
  rootRealpath: string,
  platform: NodeJS.Platform,
): boolean {
  if (hasSensitiveSegment(normalized, platform)) return false;
  let physical: string;
  try {
    // Fail closed when physical path verification throws (EACCES, EPERM, ELOOP, ENOTDIR).
    physical = normalizeDarwinPath(physicalPath(normalized), platform);
  } catch {
    return false;
  }
  if (hasSensitiveSegment(physical, platform)) return false;
  for (const managedRoot of managedRoots) {
    if (insidePath(managedRoot, normalized, platform) || insidePath(managedRoot, physical, platform)) {
      return false;
    }
  }
  // An external symlink whose physical target falls inside the current workspace must never bypass workspace verification.
  return !extractWorkspaceRelativePath(rootRealpath, physical, platform).inWorkspace;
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

function expandHome(path: string, homeDir: string, platform: NodeJS.Platform): string {
  if (!path.startsWith("~/")) return path;
  const home = normalizeDarwinPath(tryRealpath(homeDir), platform);
  return join(home, path.slice(2));
}

function safeResolveRegular(
  bound: BoundWorkspaceFiles,
  rel: string,
): { repoPath: string; absolutePath: string } | null {
  try {
    return bound.resolveRegular(rel);
  } catch (error) {
    if (error instanceof ResourceIntegrityError) return null;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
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
  protectedRoots?: readonly string[];
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export function resolveWorkspaceFile(options: ResolveWorkspaceFileOptions): FileResolution {
  const { bound, resourcesRoot, protectedRoots } = options;
  const managedRootsInput = [resourcesRoot, ...(protectedRoots ?? [])];
  const homeDir = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const rootRealpath = bound.checkout.workspaceRoot.realpath;

  const p = stripFileScheme(options.rawPath);
  if (!p || p.includes("\0") || p.includes("\\") || /\p{Cc}/u.test(p) || p === "~" || p.split("/").includes("..")) {
    return { status: "missing" };
  }

  let absolutePath: string | undefined;
  if (p.startsWith("/") || p.startsWith("~/")) {
    // A workspace-only grant must not probe the home directory or a case-variant root via realpath.
    const expanded =
      !options.allowOutsideWorkspace && p.startsWith("~/")
        ? join(homeDir, p.slice(2))
        : expandHome(p, homeDir, platform);
    absolutePath = normalizeDarwinPath(resolve(expanded), platform);
    if (!options.allowOutsideWorkspace && !inside(rootRealpath, absolutePath)) return { status: "missing" };
  }

  const managed = resolveManagedRoots(managedRootsInput, platform);
  if (!managed.ok) return { status: "missing" };

  let relativePath: string;
  if (absolutePath) {
    const extracted = extractWorkspaceRelativePath(rootRealpath, absolutePath, platform);
    if (!extracted.inWorkspace) {
      if (!isSafeOutsidePath(absolutePath, managed.roots, rootRealpath, platform)) {
        return { status: "missing" };
      }
      return { status: "outside_workspace", absolutePath: canonicalOutsidePath(absolutePath) };
    }
    relativePath = extracted.rel;
  } else {
    relativePath = p.replace(/^(?:\.\/)+/, "").normalize("NFC");
  }

  if (!relativePath || hasSensitiveSegment(relativePath, platform)) return { status: "missing" };
  const exact = safeResolveRegular(bound, relativePath);
  if (
    exact &&
    !hasSensitiveSegment(exact.repoPath, platform) &&
    !isInsideManagedRoots(exact.absolutePath, managed.roots, platform)
  ) {
    return { status: "resolved", repoPath: exact.repoPath, absolutePath: exact.absolutePath };
  }

  return { status: "missing" };
}
