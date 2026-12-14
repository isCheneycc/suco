// Folders the user names to add as projects: picked, dropped from the file manager, or pasted. Pure, so
// node:test covers it.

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

const trimSlash = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
