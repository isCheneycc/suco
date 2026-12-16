import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * Computes an opaque, machine-path-free identity token for a canonical `SKILL.md` realpath.
 * Used by provider catalogs to confirm whether two providers/workspaces point to the exact same skill file
 * without leaking absolute local paths to clients or persisted records.
 */
export function hashSkillRealPath(realPath: string): string {
  return `file:${createHash("sha256").update(realPath).digest("hex").slice(0, 32)}`;
}

/** Resolves symlinks when the file exists on disk; falls back to normalized path for virtual/test paths. */
export async function skillFileIdentity(filePath: string): Promise<string> {
  try {
    return hashSkillRealPath(await realpath(filePath));
  } catch {
    return hashSkillRealPath(resolve(filePath));
  }
}
