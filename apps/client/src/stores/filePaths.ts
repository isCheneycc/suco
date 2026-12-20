/** Joins a workspace root path with a workspace-relative `repoPath`, or returns `null` when unavailable. */
export function workspaceAbsolutePath(workspacePath: string | null | undefined, repoPath: string): string | null {
  const base = workspacePath?.replace(/\/+$/, "");
  if (!base) return null;
  return `${base}/${repoPath.replace(/^\/+/, "")}`;
}

/** Resolves an absolute, `~/`, or workspace-relative path for external editor launch and path copying. */
export function resolveEditorPath(path: string, base: string | null): string | null {
  if (path.startsWith("/")) return path;
  if (path === "~" || path.startsWith("~/")) {
    const home = base ? /^(\/(?:Users|home)\/[^/]+)(?:\/|$)/.exec(base)?.[1] : undefined;
    if (!home) return null;
    return path === "~" ? home : `${home}/${path.slice(2)}`;
  }
  if (base === null || path.startsWith("~")) return null;
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\.\//, "")}`;
}

/** Normalizes a POSIX absolute path (collapses slashes and `.`/`..`; expands `/var`/`/tmp` to `/private/*` on macOS). */
function normalizePosixSegments(path: string, darwin: boolean): string[] | null {
  if (!path.startsWith("/")) return null;
  const normalized = darwin ? path.replace(/^\/(var|tmp)(?=\/|$)/, "/private/$1") : path;
  const out: string[] = [];
  for (const part of normalized.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out;
}

/**
 * Computes a POSIX relative path from `fromDir` (absolute workspace root) to `targetPath` (absolute file path),
 * including `../` traversal when `targetPath` sits outside `fromDir`. Pure (no Node imports, QuickJS-safe).
 */
export function relativePosixPath(
  fromDir: string | null | undefined,
  targetPath: string,
  options?: { darwin?: boolean },
): string | null {
  if (!fromDir) return null;
  const darwin = options?.darwin === true;
  const fromParts = normalizePosixSegments(fromDir, darwin);
  const toParts = normalizePosixSegments(targetPath, darwin);
  if (!fromParts || !toParts) return null;
  let shared = 0;
  while (shared < fromParts.length && shared < toParts.length && fromParts[shared] === toParts[shared]) {
    shared++;
  }
  const up = fromParts.length - shared;
  const relParts: string[] = [];
  for (let i = 0; i < up; i++) relParts.push("..");
  for (let i = shared; i < toParts.length; i++) relParts.push(toParts[i]!);
  return relParts.length === 0 ? "." : relParts.join("/");
}

/** Computes absolute/relative copy targets for inline file links rendered without an active `threadId`. */
export function fallbackFileCopyTargets(
  path: string,
  folder: string | null,
  line?: number,
): { absolutePath: string | null; relativePath: string | null } {
  const withLine = (target: string) => (line !== undefined ? `${target}:${line}` : target);
  if (path.startsWith("/") || path.startsWith("~/")) {
    return { absolutePath: withLine(resolveEditorPath(path, folder) ?? path), relativePath: null };
  }
  const abs = resolveEditorPath(path, folder);
  return {
    absolutePath: abs ? withLine(abs) : null,
    relativePath: withLine(path),
  };
}
