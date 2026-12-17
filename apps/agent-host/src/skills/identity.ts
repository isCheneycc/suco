import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

export type SkillIdentityTier = "file" | "native" | "session";

const TIER_RANK: Readonly<Record<SkillIdentityTier, number>> = {
  file: 3,
  native: 2,
  session: 1,
};

const OPAQUE_IDENTITY_RE = /^(file|native|session):([a-f0-9]{16,64})$/;

/** Computes an opaque `file:<32hex>` identity from a canonical `SKILL.md` realpath (never leaks host paths). */
export function hashSkillRealPath(realPath: string): string {
  return `file:${createHash("sha256").update(realPath).digest("hex").slice(0, 32)}`;
}

/** Computes an opaque `native:<32hex>` identity for a provider-announced command/skill without a verified disk path. */
export function hashNativeSkillIdentity(provider: string, source: string | null, name: string): string {
  const payload = `native\0${provider}\0${source ?? ""}\0${name}`;
  return `native:${createHash("sha256").update(payload).digest("hex").slice(0, 32)}`;
}

/** Computes an opaque `session:<32hex>` identity for a session-scoped dynamic command without a verified disk path. */
export function hashSessionSkillIdentity(provider: string, sessionId: string, name: string): string {
  const payload = `session\0${provider}\0${sessionId}\0${name}`;
  return `session:${createHash("sha256").update(payload).digest("hex").slice(0, 32)}`;
}

/** Resolves symlinks when the file exists on disk; falls back to normalized path for virtual/test paths. */
export async function skillFileIdentity(filePath: string): Promise<string> {
  try {
    return hashSkillRealPath(await realpath(filePath));
  } catch {
    return hashSkillRealPath(resolve(filePath));
  }
}

/** Parses the tier (`file`, `native`, or `session`) of an opaque skill identity, or `null` if malformed. */
export function parseSkillIdentityTier(identity: string | null | undefined): SkillIdentityTier | null {
  if (!identity) return null;
  const match = OPAQUE_IDENTITY_RE.exec(identity);
  return match ? (match[1] as SkillIdentityTier) : null;
}

/**
 * Prevents silent evidence downgrade: a stronger identity tier (`file` > `native` > `session`) must never be
 * silently matched or replaced by a weaker tier (for example, matching a `file:` selection to a `native:` or
 * `session:` entry without disk confirmation).
 */
export function isIdentityDowngrade(
  expected: string | null | undefined,
  candidate: string | null | undefined,
): boolean {
  const expectedTier = parseSkillIdentityTier(expected);
  if (!expectedTier) return false;
  const candidateTier = parseSkillIdentityTier(candidate);
  if (!candidateTier) return true;
  return TIER_RANK[candidateTier] < TIER_RANK[expectedTier];
}

// Redacts quoted absolute paths per matching delimiter (allowing internal other-quote chars like O'Brien, spaces,
// and `file:///` URIs), unquoted `file:///` URIs, known single-segment Unix roots (e.g. /etc, /Users), and any
// multi-segment POSIX/Windows absolute path, while leaving single-segment slash commands (/review), relative paths
// (bad/SKILL.md), and HTTP(S) URLs untouched.
const DOUBLE_QUOTED_ABS_PATH_RE = /"((?:file:\/\/\/|\/(?![/])|[A-Za-z]:[\\/])[^"\r\n]*\/[^"\r\n]*)"/gi;
const SINGLE_QUOTED_ABS_PATH_RE = /'((?:file:\/\/\/|\/(?![/])|[A-Za-z]:[\\/])[^'\r\n]*\/[^'\r\n]*)'/gi;
const BACKTICK_QUOTED_ABS_PATH_RE = /`((?:file:\/\/\/|\/(?![/])|[A-Za-z]:[\\/])[^`\r\n]*\/[^`\r\n]*)`/gi;
const FILE_URI_RE = /file:\/\/\/[^\s"'`)\],:;]*/gi;
const UNIX_ABS_PATH_RE =
  /(?:^|[\s"'`(:[=])(\/(?:(?:Users|home|private|var|tmp|etc|opt|usr|Library|System|Volumes|root|mnt|srv)(?:\/[^\s"'`)\],:;]*)*|(?![/])[^\s"'`)\],:;/]+(?:\/[^\s"'`)\],:;]+)+))/g;
const WIN_ABS_PATH_RE = /(?:^|[\s"'`(:[=])([A-Za-z]:[\\/][^\s"'`)\],:;]*)/g;

/**
 * Redacts absolute local machine paths from error or diagnostic messages before returning them across RPC,
 * protocol events, or persisted turn errors.
 */
export function redactSkillPaths(message: string, knownPaths: readonly (string | null | undefined)[] = []): string {
  let out = message;
  const sorted = [...new Set(knownPaths.filter((p): p is string => Boolean(p && p.length > 0)))].toSorted(
    (a, b) => b.length - a.length,
  );
  for (const path of sorted) {
    out = out.split(path).join("<path>");
  }
  out = out.replace(DOUBLE_QUOTED_ABS_PATH_RE, '"<path>"');
  out = out.replace(SINGLE_QUOTED_ABS_PATH_RE, "'<path>'");
  out = out.replace(BACKTICK_QUOTED_ABS_PATH_RE, "`<path>`");
  out = out.replace(FILE_URI_RE, "<path>");
  out = out.replace(
    UNIX_ABS_PATH_RE,
    (full, captured: string) => full.slice(0, full.length - captured.length) + "<path>",
  );
  out = out.replace(
    WIN_ABS_PATH_RE,
    (full, captured: string) => full.slice(0, full.length - captured.length) + "<path>",
  );
  return out;
}
