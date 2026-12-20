import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ResourcePath } from "@suco/protocol";
import { hasSensitiveSegment, normalizeDarwinPath, tryRealpath } from "../files/resolveFile.ts";
import { physicalPath } from "../workspaces/checkoutIdentity.ts";
import { inside, ResourceIntegrityError } from "./files.ts";

export interface DirectoryIdentity {
  realpath: string;
  dev: bigint;
  ino: bigint;
}

export interface ResolvedDraftPath {
  kind: "file" | "dir";
  absolutePath: string;
  /** NFC-normalized POSIX path relative to the thread's draft root (`""` when `allowRoot` matched the draft dir itself). */
  relativePath: string;
  /** Pinned physical identity of the thread's draft root verified at resolution time. */
  threadDir: DirectoryIdentity;
}

export interface ResolveDraftOptions {
  allowRoot?: boolean;
  homeDir?: string;
}

export interface DraftSweepResult {
  removed: string[];
  preservedUnknown: string[];
}

const DRAFT_KEY_LENGTH = 32;
const DRAFT_KEY_RE = /^[0-9a-f]{32}$/;

/** Deterministic, filesystem-safe directory segment for a thread ID (client IDs never enter disk paths directly). */
export function draftThreadKey(threadId: string): string {
  return createHash("sha256").update(threadId).digest("hex").slice(0, DRAFT_KEY_LENGTH);
}

function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0") &&
    !/\p{Cc}/u.test(segment)
  );
}

function isForbiddenDraftSegment(segment: string, platform: NodeJS.Platform): boolean {
  const key = platform === "darwin" ? segment.toLowerCase() : segment;
  return key === ".git" || hasSensitiveSegment(segment, platform);
}

export function insideCaseAware(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (inside(root, candidate)) return true;
  if (platform === "darwin") {
    return inside(root.normalize("NFC").toLowerCase(), candidate.normalize("NFC").toLowerCase());
  }
  return false;
}

/**
 * Verifies that `resourcesRoot` and `draftsRoot` resolve to physically disjoint paths (neither equal nor nested
 * inside the other, accounting for symlinks, non-existent leaf paths, macOS `/var`↔`/private/var`, and case folding).
 */
export function assertDisjointManagedRoots(
  resourcesRoot: string,
  draftsRoot: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const resPhys = normalizeDarwinPath(physicalPath(resourcesRoot), platform);
  const draftPhys = normalizeDarwinPath(physicalPath(draftsRoot), platform);
  if (insideCaseAware(resPhys, draftPhys, platform) || insideCaseAware(draftPhys, resPhys, platform)) {
    throw new ResourceIntegrityError(
      `draftsRoot (${draftsRoot}) and resourcesRoot (${resourcesRoot}) overlap physically; refusing to start`,
    );
  }
}

export function matchesDirectoryIdentity(identity: DirectoryIdentity): boolean {
  const stat = lstatSync(identity.realpath, { bigint: true, throwIfNoEntry: false });
  return Boolean(
    stat && stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === identity.dev && stat.ino === identity.ino,
  );
}

interface VerifiedDirChain {
  identity: DirectoryIdentity;
  logicalPath: string;
}

/**
 * Walks an existing directory chain from `base` through `segments`, refusing symlinks or non-directories.
 * Returns `null` if any segment does not yet exist; throws `ResourceIntegrityError` if any segment is unsafe.
 */
function walkExistingDirChain(
  base: string,
  segments: readonly string[],
  platform: NodeJS.Platform,
): VerifiedDirChain | null {
  const baseStat = lstatSync(base, { bigint: true, throwIfNoEntry: false });
  if (!baseStat) return null;
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
    throw new ResourceIntegrityError(`unsafe draft root directory: ${base}`);
  }
  let current = base;
  let lastStat = baseStat;
  for (const part of segments) {
    if (!isSafeSegment(part)) throw new ResourceIntegrityError(`invalid draft segment: ${JSON.stringify(part)}`);
    current = join(current, part);
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ResourceIntegrityError(`unsafe draft directory component: ${current}`);
    }
    lastStat = stat;
  }
  const real = normalizeDarwinPath(realpathSync.native(current), platform);
  const finalStat = lstatSync(real, { bigint: true });
  if (
    !finalStat.isDirectory() ||
    finalStat.isSymbolicLink() ||
    finalStat.dev !== lastStat.dev ||
    finalStat.ino !== lastStat.ino
  ) {
    throw new ResourceIntegrityError(`draft directory changed during verification: ${current}`);
  }
  return {
    identity: { realpath: real, dev: finalStat.dev, ino: finalStat.ino },
    logicalPath: normalizeDarwinPath(resolve(current), platform),
  };
}

/**
 * Ensures every directory from `base` through `segments` exists as a real, non-symlink directory (`mode: 0o700`).
 * Never creates symlinks and never follows a symlink placed inside `base`.
 */
function ensureRealDirChain(base: string, segments: readonly string[], platform: NodeJS.Platform): DirectoryIdentity {
  const baseStat = lstatSync(base, { bigint: true, throwIfNoEntry: false });
  if (baseStat) {
    if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) {
      throw new ResourceIntegrityError(`unsafe draft root directory: ${base}`);
    }
  } else {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const created = lstatSync(base, { bigint: true });
    if (!created.isDirectory() || created.isSymbolicLink()) {
      throw new ResourceIntegrityError(`unsafe draft root directory: ${base}`);
    }
  }
  let current = base;
  let lastStat = lstatSync(base, { bigint: true });
  for (const part of segments) {
    if (!isSafeSegment(part)) throw new ResourceIntegrityError(`invalid draft segment: ${JSON.stringify(part)}`);
    current = join(current, part);
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (stat) {
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new ResourceIntegrityError(`unsafe draft directory component: ${current}`);
      }
      lastStat = stat;
    } else {
      mkdirSync(current, { mode: 0o700 });
      lastStat = lstatSync(current, { bigint: true });
      if (!lastStat.isDirectory() || lastStat.isSymbolicLink()) {
        throw new ResourceIntegrityError(`unsafe draft directory component: ${current}`);
      }
    }
  }
  const real = normalizeDarwinPath(realpathSync.native(current), platform);
  const finalStat = lstatSync(real, { bigint: true });
  if (
    !finalStat.isDirectory() ||
    finalStat.isSymbolicLink() ||
    finalStat.dev !== lastStat.dev ||
    finalStat.ino !== lastStat.ino
  ) {
    throw new ResourceIntegrityError(`draft directory changed during creation: ${current}`);
  }
  return { realpath: real, dev: finalStat.dev, ino: finalStat.ino };
}

/**
 * Ephemeral per-session staging area (`<draftsRoot>/<environmentId>/<hash(threadId)>/`).
 *
 * Agents write large HTML prototypes, generated images, charts, or multi-file bundles here before
 * publishing them into Suco's immutable `ResourceStore` (`Artifact`). Directories are created lazily,
 * wiped immediately on `thread.deleted`, conservatively orphan-swept on startup/retention, and cleaned
 * on `data.clear` while preserving any threads created after clear committed.
 */
export class SessionDrafts {
  readonly root: string;
  readonly environmentId: string;
  readonly #platform: NodeJS.Platform;

  constructor(root: string, environmentId: string, platform: NodeJS.Platform = process.platform) {
    if (!isSafeSegment(environmentId)) {
      throw new ResourceIntegrityError(`invalid environmentId for SessionDrafts: ${JSON.stringify(environmentId)}`);
    }
    this.root = root;
    this.environmentId = environmentId;
    this.#platform = platform;
  }

  /** Pure path computation for a thread's draft folder (does not touch disk). */
  dirFor(threadId: string): string {
    return join(this.root, this.environmentId, draftThreadKey(threadId));
  }

  /** Returns true if `candidatePath` falls anywhere under this `SessionDrafts` root (any thread or environment). */
  containsPath(candidatePath: string, homeDir: string = homedir()): boolean {
    const expanded = candidatePath.startsWith("~/")
      ? join(normalizeDarwinPath(tryRealpath(homeDir), this.#platform), candidatePath.slice(2))
      : candidatePath;
    if (!isAbsolute(expanded)) return false;
    const normalized = normalizeDarwinPath(resolve(expanded), this.#platform);
    const rootNormalized = normalizeDarwinPath(resolve(this.root), this.#platform);
    if (insideCaseAware(rootNormalized, normalized, this.#platform)) return true;
    const rootPhysical = normalizeDarwinPath(physicalPath(this.root), this.#platform);
    if (insideCaseAware(rootPhysical, normalized, this.#platform)) return true;
    return false;
  }

  /** Lazily creates and validates `<draftsRoot>/<environmentId>/<threadKey>/`, returning its canonical realpath. */
  ensureDir(threadId: string): string {
    return ensureRealDirChain(this.root, [this.environmentId, draftThreadKey(threadId)], this.#platform).realpath;
  }

  /**
   * Resolves `candidatePath` (absolute, `~/…`, or relative to the thread's draft dir) strictly inside
   * `threadId`'s own draft directory. Refuses symlinks, hardlinked files (`nlink !== 1`), `.git`, sensitive
   * segments, and paths belonging to other threads. Returns `null` when the path does not fall inside this
   * thread's existing draft directory or does not exist.
   */
  resolvePath(threadId: string, candidatePath: string, options: ResolveDraftOptions = {}): ResolvedDraftPath | null {
    if (
      !candidatePath ||
      candidatePath.includes("\0") ||
      candidatePath.includes("\\") ||
      /\p{Cc}/u.test(candidatePath)
    ) {
      return null;
    }
    const verified = walkExistingDirChain(this.root, [this.environmentId, draftThreadKey(threadId)], this.#platform);
    if (!verified) return null;
    const threadDir = verified.identity;
    const threadDirReal = threadDir.realpath;
    const threadDirLogical = verified.logicalPath;

    let candidateAbs: string;
    if (candidatePath.startsWith("~/")) {
      const home = normalizeDarwinPath(tryRealpath(options.homeDir ?? homedir()), this.#platform);
      candidateAbs = resolve(join(home, candidatePath.slice(2)));
    } else if (isAbsolute(candidatePath)) {
      if (candidatePath.split("/").includes("..")) return null;
      candidateAbs = resolve(candidatePath);
    } else {
      const trimmed = candidatePath.replace(/^(?:\.\/)+/, "");
      if (trimmed === "" || trimmed === ".") {
        candidateAbs = threadDirReal;
      } else {
        if (trimmed.split("/").includes("..")) return null;
        candidateAbs = resolve(threadDirReal, trimmed);
      }
    }

    const normalized = normalizeDarwinPath(candidateAbs, this.#platform);
    const relFromReal =
      this.#relativeInside(threadDirReal, normalized) ??
      (threadDirLogical !== threadDirReal ? this.#relativeInside(threadDirLogical, normalized) : null);
    if (relFromReal === null) return null;
    if (relFromReal === "") {
      return options.allowRoot ? { kind: "dir", absolutePath: threadDirReal, relativePath: "", threadDir } : null;
    }

    const segments = relFromReal.split("/").filter(Boolean);
    let current = threadDirReal;
    let lastStat: ReturnType<typeof lstatSync> | undefined;
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      if (!isSafeSegment(segment) || isForbiddenDraftSegment(segment, this.#platform)) {
        throw new ResourceIntegrityError(`forbidden draft path segment: ${segment}`);
      }
      current = join(current, segment);
      const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
      if (!stat) return null;
      if (stat.isSymbolicLink()) {
        throw new ResourceIntegrityError(`symlinks are not allowed inside session drafts: ${segment}`);
      }
      if (i < segments.length - 1 && !stat.isDirectory()) {
        return null;
      }
      lastStat = stat;
    }

    if (!lastStat) return null;
    if (!matchesDirectoryIdentity(threadDir)) {
      throw new ResourceIntegrityError("thread draft directory changed during path resolution");
    }
    const real = normalizeDarwinPath(realpathSync.native(current), this.#platform);
    const verifiedRel = this.#relativeInside(threadDirReal, real);
    if (verifiedRel === null || verifiedRel === "") {
      throw new ResourceIntegrityError("draft target resolved outside thread draft directory");
    }
    if (lastStat.isDirectory()) {
      return { kind: "dir", absolutePath: real, relativePath: verifiedRel.normalize("NFC"), threadDir };
    }
    if (!lastStat.isFile() || lastStat.nlink !== 1n) {
      throw new ResourceIntegrityError("draft entry must be a regular, non-hardlinked file");
    }
    return { kind: "file", absolutePath: real, relativePath: verifiedRel.normalize("NFC"), threadDir };
  }

  /**
   * Materializes a writable tree inside a freshly created, exclusive subdirectory `<prefix>-<rand8>/`
   * under `<draftDir>/` (never overwriting prior unpublished draft edits). Re-verifies every parent
   * directory on each write (no cached directory trust), writes via `O_CREAT | O_EXCL | O_NOFOLLOW`,
   * and rolls back ONLY the newly created directory on failure when its pinned identity still matches.
   */
  extractDraftTree(
    threadId: string,
    prefix: string,
    entries: readonly { path: string; bytes: Uint8Array }[],
    options: { beforeWriteEntry?: (entryPath: string, targetDir: string) => void } = {},
  ): string {
    if (!isSafeSegment(prefix) || isForbiddenDraftSegment(prefix, this.#platform)) {
      throw new ResourceIntegrityError(`invalid draft target folder prefix: ${prefix}`);
    }
    const threadDir = ensureRealDirChain(this.root, [this.environmentId, draftThreadKey(threadId)], this.#platform);

    let targetDir = "";
    let targetId: DirectoryIdentity | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const folderName = `${prefix}-${randomBytes(4).toString("hex")}`;
      const candidate = join(threadDir.realpath, folderName);
      if (!matchesDirectoryIdentity(threadDir)) {
        throw new ResourceIntegrityError("thread draft directory changed before extraction");
      }
      try {
        mkdirSync(candidate, { mode: 0o700 });
        const stat = lstatSync(candidate, { bigint: true });
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw new ResourceIntegrityError(`unsafe extracted draft directory: ${folderName}`);
        }
        const real = normalizeDarwinPath(realpathSync.native(candidate), this.#platform);
        if (!inside(threadDir.realpath, real) || dirname(real) !== threadDir.realpath) {
          throw new ResourceIntegrityError("extracted draft directory escaped thread draft root");
        }
        targetDir = real;
        targetId = { realpath: real, dev: stat.dev, ino: stat.ino };
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST" && attempt < 7) continue;
        throw error;
      }
    }
    if (!targetId) throw new ResourceIntegrityError("could not allocate unique draft extraction directory");

    const verifyParentChain = (parentParts: readonly string[]): DirectoryIdentity[] => {
      if (!matchesDirectoryIdentity(threadDir)) {
        throw new ResourceIntegrityError("thread draft directory changed during extraction");
      }
      if (!matchesDirectoryIdentity(targetId!)) {
        throw new ResourceIntegrityError("extraction directory changed during extraction");
      }
      const chain: DirectoryIdentity[] = [threadDir, targetId!];
      let current = targetId!.realpath;
      for (const part of parentParts) {
        if (!isSafeSegment(part) || isForbiddenDraftSegment(part, this.#platform)) {
          throw new ResourceIntegrityError(`forbidden draft entry segment: ${part}`);
        }
        current = join(current, part);
        const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
        if (!stat) {
          mkdirSync(current, { mode: 0o700 });
          const created = lstatSync(current, { bigint: true });
          if (!created.isDirectory() || created.isSymbolicLink()) {
            throw new ResourceIntegrityError(`unsafe draft subdirectory: ${part}`);
          }
          chain.push({ realpath: current, dev: created.dev, ino: created.ino });
        } else {
          if (!stat.isDirectory() || stat.isSymbolicLink()) {
            throw new ResourceIntegrityError(`unsafe draft subdirectory: ${part}`);
          }
          chain.push({ realpath: current, dev: stat.dev, ino: stat.ino });
        }
      }
      return chain;
    };

    try {
      for (const entry of entries) {
        const cleanPath = ResourcePath.parse(entry.path.normalize("NFC"));
        const parts = cleanPath.split("/");
        for (const part of parts) {
          if (!isSafeSegment(part) || isForbiddenDraftSegment(part, this.#platform)) {
            throw new ResourceIntegrityError(`forbidden draft entry path: ${cleanPath}`);
          }
        }
        options.beforeWriteEntry?.(cleanPath, targetDir);
        const parentParts = parts.slice(0, -1);
        const chain = verifyParentChain(parentParts);
        const dest = join(targetId.realpath, cleanPath);
        if (!inside(targetId.realpath, dest) || dest === targetId.realpath) {
          throw new ResourceIntegrityError("draft output path escaped target folder");
        }

        const fd = openSync(
          dest,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          const info = fstatSync(fd, { bigint: true });
          if (!info.isFile() || info.nlink !== 1n) {
            throw new ResourceIntegrityError(`unsafe extracted draft file: ${cleanPath}`);
          }
          let offset = 0;
          while (offset < entry.bytes.byteLength) {
            offset += writeSync(fd, entry.bytes, offset, entry.bytes.byteLength - offset);
          }
          const after = fstatSync(fd, { bigint: true });
          if (after.dev !== info.dev || after.ino !== info.ino || after.nlink !== 1n) {
            throw new ResourceIntegrityError(`extracted draft file changed during write: ${cleanPath}`);
          }
        } finally {
          closeSync(fd);
        }

        // Re-verify every directory in the chain kept its exact (dev, ino) identity (allowing legitimate ctimeNs updates from our own writes).
        for (const dirId of chain) {
          if (!matchesDirectoryIdentity(dirId)) {
            throw new ResourceIntegrityError("draft directory identity changed during extraction");
          }
        }
        const destReal = normalizeDarwinPath(realpathSync.native(dest), this.#platform);
        if (!inside(targetId.realpath, destReal)) {
          throw new ResourceIntegrityError("extracted draft file resolved outside target folder");
        }
      }
      return targetDir;
    } catch (error) {
      // Only remove the newly allocated directory when BOTH threadDir and targetId still match their pinned identities.
      if (matchesDirectoryIdentity(threadDir) && matchesDirectoryIdentity(targetId)) {
        try {
          rmSync(targetId.realpath, { recursive: true, force: true });
        } catch {
          /* preserve original extraction error */
        }
      }
      throw error;
    }
  }

  /** Immediately deletes a single thread's draft folder after pinning and re-verifying the environment dir identity. */
  removeThread(threadId: string): boolean {
    const verifiedEnv = walkExistingDirChain(this.root, [this.environmentId], this.#platform);
    if (!verifiedEnv) return false;
    const key = draftThreadKey(threadId);
    const target = join(verifiedEnv.identity.realpath, key);
    const stat = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!stat) return false;
    if (!matchesDirectoryIdentity(verifiedEnv.identity)) {
      throw new ResourceIntegrityError("draft environment directory changed before thread cleanup");
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ResourceIntegrityError(`unsafe thread draft entry (not a real directory): ${key}`);
    }
    rmSync(target, { recursive: true, force: true });
    return true;
  }

  /**
   * Conservatively removes only verified thread draft directories (`^[0-9a-f]{32}$`, real directories)
   * whose thread is not in `liveThreadIds` (which MUST include archived threads). Unknown files, unknown
   * directory names, and symlinks are preserved without deletion and returned in `preservedUnknown`.
   */
  sweepOrphans(liveThreadIds: Iterable<string>): DraftSweepResult {
    return this.#pruneNonLive(liveThreadIds, false);
  }

  /**
   * Recoverable `data.clear` draft cleanup: preserves any currently live (including archived) threads created
   * after clear committed, removes all non-live verified draft directories, and removes the empty environment
   * container directory when no live threads or preserved unknown entries remain.
   */
  clearNonLive(liveThreadIds: Iterable<string>): DraftSweepResult {
    return this.#pruneNonLive(liveThreadIds, true);
  }

  #pruneNonLive(liveThreadIds: Iterable<string>, removeEmptyEnvDir: boolean): DraftSweepResult {
    const verifiedEnv = walkExistingDirChain(this.root, [this.environmentId], this.#platform);
    if (!verifiedEnv) return { removed: [], preservedUnknown: [] };
    const envId = verifiedEnv.identity;
    const keep = new Set<string>();
    for (const id of liveThreadIds) keep.add(draftThreadKey(id));
    const removed: string[] = [];
    const preservedUnknown: string[] = [];

    for (const name of readdirSync(envId.realpath).toSorted()) {
      if (name === ".DS_Store") continue;
      if (keep.has(name)) continue;
      const entryPath = join(envId.realpath, name);
      const stat = lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
      if (!stat) continue;
      if (!DRAFT_KEY_RE.test(name) || !stat.isDirectory() || stat.isSymbolicLink()) {
        preservedUnknown.push(name);
        continue;
      }
      if (!matchesDirectoryIdentity(envId)) {
        throw new ResourceIntegrityError("draft environment directory changed during cleanup");
      }
      rmSync(entryPath, { recursive: true, force: true });
      removed.push(name);
    }

    if (removeEmptyEnvDir && keep.size === 0 && preservedUnknown.length === 0) {
      if (!matchesDirectoryIdentity(envId)) {
        throw new ResourceIntegrityError("draft environment directory changed before container removal");
      }
      try {
        rmdirSync(envId.realpath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
      }
    }

    return { removed, preservedUnknown };
  }

  #relativeInside(rootReal: string, normalizedCandidate: string): string | null {
    if (normalizedCandidate === rootReal) return "";
    if (inside(rootReal, normalizedCandidate)) {
      return relative(rootReal, normalizedCandidate).split(sep).join("/");
    }
    if (this.#platform === "darwin") {
      const rootParts = rootReal.split("/").filter(Boolean);
      const candParts = normalizedCandidate.split("/").filter(Boolean);
      if (candParts.length >= rootParts.length) {
        const prefix = "/" + candParts.slice(0, rootParts.length).join("/");
        if (
          prefix.normalize("NFC").toLowerCase() === rootReal.normalize("NFC").toLowerCase() &&
          normalizeDarwinPath(tryRealpath(prefix), this.#platform) === rootReal
        ) {
          return candParts.slice(rootParts.length).join("/");
        }
      }
    }
    return null;
  }
}
