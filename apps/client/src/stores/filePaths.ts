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
