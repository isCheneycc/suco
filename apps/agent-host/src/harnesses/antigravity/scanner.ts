import { lstatSync, readSync, realpathSync } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { cutText, SKILL_DESCRIPTION_MAX_LENGTH, SKILL_SOURCE_MAX_LENGTH, type ConfiguredMcp } from "@suco/protocol";
import { parse } from "yaml";
import { inspectRegular } from "../../resources/files.ts";
import { contains, inWorkspaceCheckout } from "../../workspaces/checkoutIdentity.ts";
import { hashSkillRealPath, redactSkillPaths } from "../../skills/identity.ts";

const HEADER_LIMIT = 16 * 1024;
const MAX_SKILLS_PER_ROOT = 512;
const MAX_JSON_INHERIT_DEPTH = 8;
const MAX_JSON_BYTES = 256 * 1024;
const PLUGIN_SOURCE_PREFIX = "plugin:";
const MAX_PLUGIN_NAME_LENGTH = SKILL_SOURCE_MAX_LENGTH - PLUGIN_SOURCE_PREFIX.length;

const SKILL_NAME_RE = /^[^\s/\\\p{C}]{1,160}$/u;
const SAFE_ENTRY_NAME_RE = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,159}$/;
const CONTROL_CHAR_RE = /\p{C}/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/** Thrown only for malformed or missing YAML frontmatter after fd-level file integrity checks have passed. */
export class SkillFrontmatterFormatError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SkillFrontmatterFormatError";
  }
}

function canonicalizePath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isIgnorableRootErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR";
}

function isInsideNestedCheckout(workspaceBoundary: string | null, realPath: string): boolean {
  return (
    workspaceBoundary !== null &&
    contains(workspaceBoundary, realPath) &&
    !inWorkspaceCheckout(workspaceBoundary, realPath)
  );
}

function isInsideNestedCheckoutDir(workspaceBoundary: string | null, realDir: string): boolean {
  return (
    workspaceBoundary !== null &&
    contains(workspaceBoundary, realDir) &&
    !inWorkspaceCheckout(workspaceBoundary, join(realDir, "SKILL.md"))
  );
}

function parseFilterList(raw: unknown): { ok: true; list: string[] | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, list: undefined };
  if (!Array.isArray(raw)) return { ok: false };
  const list: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0) return { ok: false };
    list.push(item);
  }
  return { ok: true, list };
}

function normalizePluginName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PLUGIN_NAME_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Reads and parses a bounded regular JSON config file at fd level via `inspectRegular` (resolving symlinks first
 * so local symlinked configs work while preventing FIFO/device hangs and oversized reads).
 */
function readBoundedJsonFile<T>(filePath: string, label: string): { data: T; realPath: string } {
  const resolved = realpathSync(filePath);
  return inspectRegular(resolved, (fd, info, real) => {
    if (info.size > MAX_JSON_BYTES) {
      throw new Error(`${label} exceeds size limit`);
    }
    const bytes = Buffer.alloc(Number(info.size));
    const n = readSync(fd, bytes, 0, bytes.length, 0);
    const raw = bytes.toString("utf8", 0, n);
    try {
      return { data: JSON.parse(raw) as T, realPath: real };
    } catch {
      throw new Error(`${label}: invalid JSON syntax`);
    }
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads global `~/.gemini/config/mcp_config.json`, projecting only `{ name, enabled }`. Never throws or leaks details. */
export function readAntigravityConfiguredMcp(home: string): ConfiguredMcp {
  if (!home) return { state: "error" };
  const filePath = join(home, ".gemini", "config", "mcp_config.json");
  try {
    if (!lstatSync(filePath, { throwIfNoEntry: false })) return { state: "ok", servers: [] };
    const { data } = readBoundedJsonFile<unknown>(filePath, "mcp_config.json");
    if (!isPlainObject(data)) return { state: "error" };
    if (!Object.hasOwn(data, "mcpServers")) return { state: "ok", servers: [] };
    if (!isPlainObject(data.mcpServers)) return { state: "error" };
    const servers: Array<{ name: string; enabled: boolean }> = [];
    for (const [name, entry] of Object.entries(data.mcpServers)) {
      if (!name.trim() || !isPlainObject(entry)) return { state: "error" };
      if (Object.hasOwn(entry, "disabled") && typeof entry.disabled !== "boolean") return { state: "error" };
      servers.push({ name, enabled: entry.disabled !== true });
    }
    return { state: "ok", servers };
  } catch {
    return { state: "error" };
  }
}

/** Internal safe workspace-relative POSIX `SKILL.md` path check (kept out of public protocol). */
export function isSafeRelativeSkillPath(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (value.startsWith("/") || value.startsWith("~") || value.includes("\\") || WINDOWS_DRIVE_RE.test(value)) {
    return false;
  }
  const segments = value.split("/");
  return (
    segments.length >= 2 &&
    segments.at(-1) === "SKILL.md" &&
    segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..")
  );
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  argumentHint: string | null;
  userInvocable: boolean;
  disableModelInvocation: boolean;
  identity: string;
  realPath: string;
}

interface ParsedFrontmatterFields {
  name: string;
  description: string;
  argumentHint: string | null;
  userInvocable: boolean;
  disableModelInvocation: boolean;
}

function parseSkillFrontmatterText(text: string): ParsedFrontmatterFields {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!header) throw new SkillFrontmatterFormatError("missing or oversized SKILL.md front matter");
  let data: Record<string, unknown> | null;
  try {
    data = parse(header[1]!, { maxAliasCount: 0, logLevel: "error", prettyErrors: false }) as Record<
      string,
      unknown
    > | null;
  } catch (error) {
    throw new SkillFrontmatterFormatError(error instanceof Error ? error.message : String(error), { cause: error });
  }
  if (typeof data?.name !== "string" || !data.name.trim()) {
    throw new SkillFrontmatterFormatError("missing skill name");
  }
  const name = data.name.trim();
  if (!SKILL_NAME_RE.test(name)) throw new SkillFrontmatterFormatError("invalid skill name");
  const description =
    typeof data.description === "string" ? cutText(data.description.trim(), SKILL_DESCRIPTION_MAX_LENGTH) : "";
  const rawHint = data["argument-hint"] ?? data.argumentHint;
  const argumentHint = typeof rawHint === "string" && rawHint.trim().length > 0 ? cutText(rawHint.trim(), 256) : null;
  const userInvocable = data["user-invocable"] !== false && data.userInvocable !== false;
  const disableModelInvocation = data["disable-model-invocation"] === true || data.disableModelInvocation === true;
  return { name, description, argumentHint, userInvocable, disableModelInvocation };
}

/**
 * Reads and validates `SKILL.md` YAML frontmatter at fd level via `inspectRegular` (preventing FIFO/device hangs
 * and bounded to `HEADER_LIMIT`), following local symlinks via `realpathSync` while enforcing nested checkout isolation
 * when `nestedCheckoutBoundary` is provided.
 */
export function readSkillFrontmatter(
  skillFilePath: string,
  options: { nestedCheckoutBoundary?: string | null } = {},
): SkillFrontmatter {
  const boundary = options.nestedCheckoutBoundary ? canonicalizePath(options.nestedCheckoutBoundary) : null;
  const resolved = realpathSync(skillFilePath);
  return inspectRegular(resolved, (fd, info, real) => {
    if (isInsideNestedCheckout(boundary, real)) {
      throw new Error("skill resolves inside a nested checkout");
    }
    const bytes = Buffer.alloc(Math.min(HEADER_LIMIT, Number(info.size)));
    const text = bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, 0));
    const parsed = parseSkillFrontmatterText(text);
    return {
      ...parsed,
      identity: hashSkillRealPath(real),
      realPath: real,
    };
  });
}

export interface ScannedSkillEntry {
  name: string;
  description: string;
  argumentHint: string | null;
  userInvocable: boolean;
  disableModelInvocation: boolean;
  source: string;
  identity: string;
  realPath: string;
  /** Present when the entry is a workspace-relative external symlink outside the workspace checkout. */
  externalRelativePath?: string;
}

export interface ScanRootSpec {
  root: string;
  /** Canonical workspace realpath when scanning project roots; `null` for user/global/plugin roots. */
  workspace: string | null;
  /** Enclosing workspace boundary preserved for project `skills.json` roots so nested checkouts stay isolated. */
  nestedCheckoutBoundary?: string | null;
  source: string;
  /** Optional filter from `skills.json` entries. */
  includeOnly?: readonly string[];
  exclude?: readonly string[];
  /** Whether workspace-external symlinks are allowed as project-relative references. */
  allowExternalLinks?: boolean;
}

function matchesIncludeOnly(entryName: string, includeOnly?: readonly string[]): boolean {
  if (!includeOnly || includeOnly.length === 0) return true;
  return includeOnly.some((pattern) => {
    if (typeof pattern !== "string" || pattern.startsWith("/") || pattern.includes("..")) return false;
    return pattern === entryName;
  });
}

function matchesExclude(entryName: string, entryDirPath: string, exclude?: readonly string[]): boolean {
  if (!exclude || exclude.length === 0) return false;
  const normalizedPath = entryDirPath.split(sep).join("/");
  return exclude.some((pattern) => {
    if (typeof pattern !== "string") return false;
    if (!pattern.includes("/")) return pattern === entryName;
    return normalizedPath.endsWith(pattern);
  });
}

/**
 * Scans a single skill root directory (one level deep) using fd-level frontmatter inspection.
 * Individual broken entries (missing `SKILL.md`, dangling symlinks, symlink loops, malformed frontmatter,
 * non-regular files) are silently skipped; `errors` only reports non-missing root-level read failures.
 */
export async function scanSkillRoot(
  spec: ScanRootSpec,
  options: { home?: string } = {},
): Promise<{ entries: ScannedSkillEntry[]; errors: string[] }> {
  const home = options.home ?? homedir();
  const canonicalWorkspace = spec.workspace ? await realpath(spec.workspace).catch(() => spec.workspace!) : null;
  const checkoutBoundary =
    canonicalWorkspace ??
    (spec.nestedCheckoutBoundary
      ? await realpath(spec.nestedCheckoutBoundary).catch(() => spec.nestedCheckoutBoundary!)
      : null);
  const entries: ScannedSkillEntry[] = [];
  const errors: string[] = [];
  const redact = (msg: string) => redactSkillPaths(msg, [canonicalWorkspace, spec.workspace, home, spec.root]);
  const displayPath = (fullPath: string) => {
    const ws = canonicalWorkspace ?? spec.workspace;
    if (ws) {
      const rel = relative(ws, fullPath);
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.split(sep).join("/");
    }
    return redact(fullPath);
  };

  let dir: string;
  try {
    dir = await realpath(spec.root);
  } catch (error) {
    if (!isIgnorableRootErrno(error)) {
      errors.push(`${displayPath(spec.root)}: ${redact(String(error))}`);
    }
    return { entries, errors };
  }

  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (!isIgnorableRootErrno(error)) {
      errors.push(`${displayPath(spec.root)}: ${redact(String(error))}`);
    }
    return { entries, errors };
  }

  if (isInsideNestedCheckoutDir(canonicalWorkspace, dir)) {
    // Physical nested checkout root (e.g. `.agents/.git` or `.agents/skills/.git`): keep isolated.
    return { entries, errors };
  }
  const rootInWorkspace = canonicalWorkspace !== null && inWorkspaceCheckout(canonicalWorkspace, join(dir, "SKILL.md"));
  const rootEscapedViaSymlink = canonicalWorkspace !== null && !contains(canonicalWorkspace, dir);

  for (const entry of dirents.slice(0, MAX_SKILLS_PER_ROOT)) {
    if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith(".")) continue;
    if (!matchesIncludeOnly(entry.name, spec.includeOnly)) continue;
    const entryDir = join(dir, entry.name);
    if (matchesExclude(entry.name, entryDir, spec.exclude)) continue;
    const skillPath = join(entryDir, "SKILL.md");

    try {
      if (!entry.isSymbolicLink() && isInsideNestedCheckoutDir(canonicalWorkspace, entryDir)) {
        // Physical nested checkout skill directory (e.g. `.agents/skills/subrepo/.git`): keep isolated even if its
        // `SKILL.md` is a file-level symlink.
        continue;
      }
      const realSkillPath = await realpath(skillPath);
      const escapesWorkspace = canonicalWorkspace !== null && !inWorkspaceCheckout(canonicalWorkspace, realSkillPath);
      if (escapesWorkspace) {
        const targetInNestedCheckout = isInsideNestedCheckout(canonicalWorkspace, realSkillPath);
        const skillFileIsSymlink =
          !entry.isSymbolicLink() && !rootEscapedViaSymlink ? (await lstat(skillPath)).isSymbolicLink() : false;
        // Nested checkouts only permit explicit directory symlinks (metadata-free); genuinely external targets
        // permit directory symlinks, whole symlinked roots, and file-level SKILL.md symlinks.
        const canUseExternalLink = targetInNestedCheckout
          ? entry.isSymbolicLink()
          : entry.isSymbolicLink() || rootEscapedViaSymlink || skillFileIsSymlink;
        if (!spec.allowExternalLinks || !canUseExternalLink || !SAFE_ENTRY_NAME_RE.test(entry.name)) continue;
        const baseDir = rootInWorkspace ? dir : resolve(spec.root);
        const baseWorkspace = rootInWorkspace ? canonicalWorkspace! : resolve(spec.workspace!);
        const relPath = relative(baseWorkspace, join(baseDir, entry.name, "SKILL.md"))
          .split(sep)
          .join("/");
        if (!isSafeRelativeSkillPath(relPath)) continue;

        const ref = inspectRegular(realSkillPath, (fd, info, real) => {
          const item: ScannedSkillEntry = {
            name: entry.name,
            description: "",
            argumentHint: null,
            userInvocable: true,
            disableModelInvocation: false,
            source: spec.source,
            identity: hashSkillRealPath(real),
            realPath: real,
            externalRelativePath: relPath,
          };
          // Skip reading metadata when the final verified target resides inside a nested checkout.
          if (!isInsideNestedCheckout(checkoutBoundary, real)) {
            const bytes = Buffer.alloc(Math.min(HEADER_LIMIT, Number(info.size)));
            const text = bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, 0));
            const meta = parseSkillFrontmatterText(text);
            item.description = meta.description;
            item.argumentHint = meta.argumentHint;
            item.userInvocable = meta.userInvocable;
            item.disableModelInvocation = meta.disableModelInvocation;
          }
          return item;
        });

        entries.push(ref);
        continue;
      }

      const meta = readSkillFrontmatter(realSkillPath, { nestedCheckoutBoundary: checkoutBoundary });
      entries.push({
        name: meta.name,
        description: meta.description,
        argumentHint: meta.argumentHint,
        userInvocable: meta.userInvocable,
        disableModelInvocation: meta.disableModelInvocation,
        source: spec.source,
        identity: meta.identity,
        realPath: meta.realPath,
      });
    } catch {
      // Silently skip individual broken/missing/dangling/cyclic/unreadable skill entries so they never
      // surface as a global catalog failure banner.
    }
  }

  return { entries, errors };
}

interface SkillsJsonPathEntry {
  path: string;
  include_only?: unknown;
  exclude?: unknown;
}

interface SkillsJsonFile {
  inherits?: SkillsJsonPathEntry[];
  entries?: SkillsJsonPathEntry[];
}

function resolveConfigPath(raw: string, dotDirParent: string, workspaceRoot: string | null, home: string): string {
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  if (isAbsolute(raw)) return raw;
  const relativeToDotParent = resolve(dotDirParent, raw);
  if (!workspaceRoot || relativeToDotParent === workspaceRoot) return relativeToDotParent;
  return relativeToDotParent;
}

/**
 * Parses an Antigravity `skills.json` file (including `inherits` with cycle and depth guards) into
 * resolved `ScanRootSpec` directories ready for `scanSkillRoot`.
 * Missing, oversized, malformed, or cyclic `skills.json` entries are silently skipped.
 */
export async function expandSkillsJson(
  jsonPath: string,
  options: {
    workspace: string | null;
    home: string;
    source: string;
    visited?: Set<string>;
    depth?: number;
  },
): Promise<{ roots: ScanRootSpec[]; errors: string[] }> {
  const depth = options.depth ?? 0;
  const visited = options.visited ?? new Set<string>();
  const roots: ScanRootSpec[] = [];
  const errors: string[] = [];

  if (depth > MAX_JSON_INHERIT_DEPTH) {
    return { roots, errors };
  }

  const canonicalHome = canonicalizePath(options.home);
  const canonicalWorkspace = options.workspace ? canonicalizePath(options.workspace) : null;

  let parsed: SkillsJsonFile;
  let realJsonPath: string;
  try {
    const read = readBoundedJsonFile<SkillsJsonFile>(jsonPath, "skills.json");
    parsed = read.data;
    realJsonPath = read.realPath;
  } catch {
    // Missing, dangling, oversized, malformed, or unreadable single skills.json: silently skip.
    return { roots, errors };
  }

  if (visited.has(realJsonPath)) return { roots, errors };
  visited.add(realJsonPath);

  if (!parsed || typeof parsed !== "object") return { roots, errors };
  // Relative paths resolve against the directory containing the dot-dir (e.g. `.agents/` -> repo root).
  const dotDirParent = dirname(dirname(realJsonPath));

  const resolveEntryDir = async (rawPath: string): Promise<string> => {
    const primary = resolveConfigPath(rawPath, dotDirParent, canonicalWorkspace, canonicalHome);
    if (rawPath.startsWith("/") || rawPath.startsWith("~/") || !canonicalWorkspace) return primary;
    try {
      await stat(primary);
      return primary;
    } catch {
      return resolve(canonicalWorkspace, rawPath);
    }
  };

  if (Array.isArray(parsed.inherits)) {
    for (const inh of parsed.inherits) {
      if (!inh || typeof inh.path !== "string" || !inh.path.trim()) continue;
      const includeOnly = parseFilterList(inh.include_only);
      const exclude = parseFilterList(inh.exclude);
      if (!includeOnly.ok || !exclude.ok) continue;
      const targetJson = await resolveEntryDir(inh.path.trim());
      const child = await expandSkillsJson(targetJson, {
        ...options,
        workspace: canonicalWorkspace,
        home: canonicalHome,
        visited,
        depth: depth + 1,
      });
      errors.push(...child.errors);
      for (const r of child.roots) {
        roots.push({
          ...r,
          includeOnly: includeOnly.list ?? r.includeOnly,
          exclude: [...(r.exclude ?? []), ...(exclude.list ?? [])],
        });
      }
    }
  }

  if (Array.isArray(parsed.entries)) {
    for (const entry of parsed.entries) {
      if (!entry || typeof entry.path !== "string" || !entry.path.trim()) continue;
      const includeOnly = parseFilterList(entry.include_only);
      const exclude = parseFilterList(entry.exclude);
      if (!includeOnly.ok || !exclude.ok) continue;
      const resolvedDir = await resolveEntryDir(entry.path.trim());
      let realDir: string;
      let inWorkspace = false;
      try {
        realDir = await realpath(resolvedDir);
        const dirInfo = await stat(realDir);
        if (!dirInfo.isDirectory()) continue;
        if (isInsideNestedCheckoutDir(canonicalWorkspace, realDir)) {
          // Keep nested checkouts isolated even when referenced via project `skills.json`.
          continue;
        }
        inWorkspace = canonicalWorkspace !== null && inWorkspaceCheckout(canonicalWorkspace, join(realDir, "SKILL.md"));
      } catch {
        continue;
      }
      roots.push({
        root: realDir,
        workspace: inWorkspace ? canonicalWorkspace : null,
        nestedCheckoutBoundary: canonicalWorkspace,
        source: options.source,
        includeOnly: includeOnly.list,
        exclude: exclude.list,
        allowExternalLinks: false,
      });
    }
  }

  return { roots, errors };
}

/**
 * Discovers skills bundled in enabled Antigravity plugins under `<pluginsRoot>/<plugin>/plugin.json`,
 * honoring `<configJsonPath>` `plugins.<dir>.enabled` overrides and `plugin.json`'s `disabled` flag.
 */
export async function discoverAntigravityPluginSkillRoots(
  pluginsRoot: string,
  configJsonPath: string | null,
  home: string,
): Promise<{ roots: ScanRootSpec[]; errors: string[] }> {
  const roots: ScanRootSpec[] = [];
  const errors: string[] = [];
  const canonicalHome = canonicalizePath(home);

  let configOverrides: Record<string, { enabled?: boolean }> = {};
  if (configJsonPath) {
    try {
      const { data: raw } = readBoundedJsonFile<{ plugins?: Record<string, { enabled?: boolean }> }>(
        configJsonPath,
        "config.json",
      );
      if (raw?.plugins && typeof raw.plugins === "object") configOverrides = raw.plugins;
    } catch {
      // Missing or unreadable config.json falls back to plugin.json defaults.
    }
  }

  let dirEntries;
  try {
    dirEntries = await readdir(pluginsRoot, { withFileTypes: true });
  } catch (error) {
    if (!isIgnorableRootErrno(error)) {
      errors.push(`plugins: ${redactSkillPaths(String(error), [canonicalHome, home, pluginsRoot])}`);
    }
    return { roots, errors };
  }

  for (const entry of dirEntries) {
    if ((!entry.isDirectory() && !entry.isSymbolicLink()) || entry.name.startsWith(".")) continue;
    const pluginDir = join(pluginsRoot, entry.name);
    let realPluginDir: string;
    try {
      realPluginDir = await realpath(pluginDir);
    } catch {
      continue;
    }
    const manifestCandidates = [
      join(realPluginDir, "plugin.json"),
      join(realPluginDir, ".antigravity-plugin", "plugin.json"),
      join(realPluginDir, ".gemini-plugin", "plugin.json"),
    ];
    let manifest: { name?: string; disabled?: boolean } | null = null;
    for (const candidate of manifestCandidates) {
      try {
        const read = readBoundedJsonFile<{ name?: string; disabled?: boolean }>(candidate, "plugin.json");
        manifest = read.data;
        break;
      } catch {
        // Try next manifest path.
      }
    }
    if (!manifest) continue;
    const override = Object.hasOwn(configOverrides, entry.name) ? configOverrides[entry.name] : undefined;
    const enabled = typeof override?.enabled === "boolean" ? override.enabled : manifest.disabled !== true;
    if (!enabled) continue;
    const pluginName = normalizePluginName(manifest.name) ?? normalizePluginName(entry.name);
    if (!pluginName) continue;
    const skillsDir = join(realPluginDir, "skills");
    roots.push({
      root: skillsDir,
      workspace: null,
      source: `${PLUGIN_SOURCE_PREFIX}${pluginName}`,
      allowExternalLinks: false,
    });
  }

  return { roots, errors };
}
