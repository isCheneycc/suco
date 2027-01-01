// Shared canonical path helpers for provider workspace folder trust (Codex, Grok Build, and future providers).
import { realpath, stat } from "node:fs/promises";

/**
 * Strips redundant trailing platform path separators while preserving filesystem roots (`/` or `C:\`)
 * and keeping legal path characters such as trailing spaces or (on POSIX) literal backslashes intact.
 */
export function normalizeTrustFolderPath(folderPath: string): string {
  if (folderPath.length <= 1) return folderPath;
  if (process.platform === "win32") {
    if (/^[A-Za-z]:[/\\]+$/.test(folderPath)) return `${folderPath.slice(0, 2)}\\`;
    return folderPath.replace(/[/\\]+$/, "") || folderPath[0]!;
  }
  return folderPath.replace(/\/+$/, "") || "/";
}

/** Verifies `dirPath` exists and is a directory, returning its normalized canonical realpath. */
export async function resolveCanonicalDirectory(dirPath: string): Promise<string> {
  const info = await stat(dirPath);
  if (!info.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${dirPath}`);
  }
  return normalizeTrustFolderPath(await realpath(dirPath));
}
