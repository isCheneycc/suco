// Folders the user names to add as projects: picked, dropped from the file manager, or pasted. Pure, so
// node:test covers it.
import type { Project, Workspace } from "@suco/protocol/client";

/** Whether a dropped or pasted `file:` URL is a folder's: the file manager ends a folder's URL with `/`. */
export function isFolderUrl(uri: string): boolean {
  return /^file:\/\/.*\/$/i.test(uri.trim());
}

/** The local path of a dropped `file:` URL, or `null` for anything else. */
export function pathOfFileUrl(uri: string): string | null {
  const match = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(uri.trim());
  if (!match) return null;
  try {
    return trimSlash(decodeURIComponent(match[1]!));
  } catch {
    return null;
  }
}

/**
 * A pasted path as the Host takes it: quotes and a trailing slash dropped, a shell's escaped spaces undone. `~`
 * stays for the Host to expand. `null` when nothing is left.
 */
export function pastedPath(text: string): string | null {
  let path = text.trim();
  if (/^(['"]).*\1$/.test(path)) path = path.slice(1, -1);
  path = path.replace(/\\ /g, " ");
  if (path.startsWith("file://")) return pathOfFileUrl(path);
  path = trimSlash(path);
  return path === "" ? null : path;
}

/** The folder's own name: what a new project is called. */
export function folderName(path: string): string {
  const name = trimSlash(path).split("/").at(-1) ?? "";
  return name === "" || name === "~" ? path : name;
}

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") || "/" : path);

const TAKEN_PROJECT_SUFFIX = / is already project ([^\s]+)$/;

function normalizeComparablePath(raw: string, homeDir?: string): string {
  let path = raw;
  if (homeDir) {
    const home = trimSlash(homeDir);
    if (path === "~") path = home;
    else if (path.startsWith("~/")) path = home === "/" ? path.slice(1) : `${home}${path.slice(1)}`;
  }
  return trimSlash(path);
}

/**
 * Resolves the existing project when the Host rejects `project.create` with `project_path_taken`:
 * first reads the project id at the end of the Host's error message (verified against `projects`),
 * then falls back to matching `path` (expanding `~` with `homeDir`) against default workspace paths
 * only when a single unique project matches.
 */
export function findTakenProject(
  projects: ReadonlyMap<string, Project>,
  workspaces: ReadonlyMap<string, Workspace>,
  path: string,
  errorMessage?: string,
  homeDir?: string,
): Project | null {
  const match = errorMessage ? TAKEN_PROJECT_SUFFIX.exec(errorMessage) : null;
  if (match) {
    const byId = projects.get(match[1]!);
    if (byId) return byId;
  }
  const target = normalizeComparablePath(path, homeDir);
  if (target === "") return null;
  let found: Project | null = null;
  for (const project of projects.values()) {
    const wsPath = workspaces.get(project.defaultWorkspaceId)?.path;
    if (wsPath !== undefined && normalizeComparablePath(wsPath) === target) {
      if (found !== null) return null;
      found = project;
    }
  }
  return found;
}
