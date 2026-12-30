// The file index behind the composer's `@` files: Suco's own, not the provider's. In a git
// repository it is `git ls-files` (tracked plus untracked files that are not ignored); elsewhere a walk of the
// directory that skips dependency and build folders. Kept for a short while per directory, so typing a query
// does not list the files again on every key.
import { gitEnvironment } from "../git/environment.ts";
import { realpathSync, type Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { fuzzyFilter } from "@suco/shared";
import type { ProcessSupervisor } from "../processes/supervisor.ts";

/** At most this many files are indexed per directory; more are reported as `truncated`. */
export const FILE_INDEX_MAX_FILES = 100_000;
/** A walk outside git stops after this many files or directories, whichever first. */
const WALK_MAX_ENTRIES = 20_000;
const WALK_MAX_DEPTH = 12;
/** Folders a walk does not enter: dependencies, build output, version control. */
const WALK_SKIPPED = new Set([".git", ".hg", ".svn", "node_modules", "dist", "build", "target", ".next", ".venv"]);
const GIT_TIMEOUT_MS = 10_000;
const DEFAULT_TTL_MS = 10_000;

interface Listing {
  paths: string[];
  truncated: boolean;
}

interface CacheEntry {
  at: number;
  version: string;
  realDir: string;
  listing: Promise<Listing>;
}

function normalizeDir(dir: string): string {
  return resolve(dir);
}

function tryRealpath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function isSameOrSubdir(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

export interface FileIndexOptions {
  supervisor: ProcessSupervisor;
  ttlMs?: number;
  now?: () => number;
}

export class FileIndex {
  readonly #supervisor: ProcessSupervisor;
  readonly #ttlMs: number;
  readonly #now: () => number;
  /** By directory: the listing and when it was taken, or the listing under way. */
  readonly #cache = new Map<string, CacheEntry>();
  /** Monotonic invalidation counter so in-flight listings never repopulate stale results after invalidate(). */
  #epoch = 0;

  constructor(options: FileIndexOptions) {
    this.#supervisor = options.supervisor;
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  /**
   * Invalidates cached listings for `dir` and any cached subdirectories underneath it (matching both logical
   * and resolved realpaths). Omit `dir` to clear all cached directories.
   */
  invalidate(dir?: string): void {
    this.#epoch++;
    if (dir === undefined) {
      this.#cache.clear();
      return;
    }
    const logicalTarget = normalizeDir(dir);
    const realTarget = tryRealpath(dir);
    for (const [key, entry] of this.#cache) {
      if (isSameOrSubdir(normalizeDir(key), logicalTarget) || isSameOrSubdir(entry.realDir, realTarget)) {
        this.#cache.delete(key);
      }
    }
  }

  /** All indexed relative paths under `dir`, reusing the short-lived listing cache when valid. */
  async list(
    dir: string,
    scratch = false,
    version = "",
    fresh = false,
    validateListing?: () => void,
  ): Promise<Listing> {
    // Do not let git discover an enclosing repository in the Host data directory.
    if (scratch) {
      const listing = await walk(dir);
      validateListing?.();
      return listing;
    }
    return this.#listing(dir, version, fresh, validateListing);
  }

  /** The best `limit` files of `dir` for `query`; an empty query gives the first files listed. */
  async search(
    dir: string,
    query: string,
    limit: number,
    scratch = false,
    version = "",
    fresh = false,
    validateListing?: () => void,
  ): Promise<Listing> {
    const listing = await this.list(dir, scratch, version, fresh, validateListing);
    return { paths: fuzzyFilter(listing.paths, query, (p) => p, limit), truncated: listing.truncated };
  }

  #listing(dir: string, version: string, fresh: boolean, validateListing?: () => void): Promise<Listing> {
    const cached = this.#cache.get(dir);
    if (!fresh && cached && cached.version === version && this.#now() - cached.at < this.#ttlMs) {
      return cached.listing;
    }
    const startEpoch = this.#epoch;
    // Every waiter must see the original scan's workspace check before it can use the result.
    const listing = this.#list(dir).then((result) => {
      validateListing?.();
      return result;
    });
    const entry: CacheEntry = { at: this.#now(), version, realDir: tryRealpath(dir), listing };
    this.#cache.set(dir, entry);
    // Evict on failure, or if an invalidation arrived while this listing was in flight.
    listing.then(
      () => {
        if (this.#epoch !== startEpoch && this.#cache.get(dir) === entry) {
          this.#cache.delete(dir);
        }
      },
      () => {
        if (this.#cache.get(dir) === entry) this.#cache.delete(dir);
      },
    );
    return listing;
  }

  async #list(dir: string): Promise<Listing> {
    // Run the two independent `git ls-files` invocations concurrently to cut cold-index latency on large repos.
    const [gitSettled, deletedSettled] = await Promise.allSettled([
      this.#supervisor.run({
        command: "git",
        args: ["-c", "core.quotePath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        label: "git ls-files",
        cwd: dir,
        env: gitEnvironment(),
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024 * 1024,
      }),
      this.#supervisor.run({
        command: "git",
        args: ["-c", "core.quotePath=false", "ls-files", "-z", "--deleted"],
        label: "git ls-files --deleted",
        cwd: dir,
        env: gitEnvironment(),
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024 * 1024,
      }),
    ]);
    if (gitSettled.status === "rejected") {
      // Without git there is no telling which files a repository ignores: a failure, not a walk.
      const error = gitSettled.reason;
      throw new Error(`git ls-files could not start: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    const git = gitSettled.value;
    if (git.code === 0 && !git.timedOut) {
      // Exclude tracked files deleted or renamed in the working tree without staging (R1-9).
      if (deletedSettled.status === "rejected") {
        const error = deletedSettled.reason;
        throw new Error(
          `git ls-files --deleted could not start: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      const deleted = deletedSettled.value;
      if (deleted.code !== 0 || deleted.timedOut) {
        const why = deleted.timedOut ? "timed out" : deleted.stderr.trim().slice(-500) || `exited with ${deleted.code}`;
        throw new Error(`git ls-files --deleted failed: ${why}`);
      }
      const removed = new Set(deleted.stdout.split("\0").filter((p) => p !== ""));
      // `--cached` lists a file once per merge stage while it is in conflict.
      const paths = [...new Set(git.stdout.split("\0").filter((p) => p !== "" && !removed.has(p)))];
      return { paths: paths.slice(0, FILE_INDEX_MAX_FILES), truncated: paths.length > FILE_INDEX_MAX_FILES };
    }
    // Only a folder outside any repository is walked: in one, a git failure must not show files git ignores.
    if (!git.timedOut && /not a git repository/i.test(git.stderr)) return walk(dir);
    const why = git.timedOut ? "timed out" : git.stderr.trim().slice(-500) || `exited with ${git.code}`;
    throw new Error(`git ls-files failed: ${why}`);
  }
}

/** Files under `dir`, breadth first, within the walk's limits. */
async function walk(dir: string): Promise<Listing> {
  const paths: string[] = [];
  let entries = 0;
  let truncated = false;
  let level = [""];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > WALK_MAX_DEPTH) {
      truncated = true;
      break;
    }
    const next: string[] = [];
    for (const relative of level) {
      let children: Dirent[];
      try {
        children = await readdir(join(dir, relative), { withFileTypes: true });
      } catch (error) {
        if (relative === "") throw error; // the directory itself is unreadable: a failure, not an empty list
        continue; // a subfolder that cannot be read is left out
      }
      children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const child of children) {
        if (++entries > WALK_MAX_ENTRIES) return { paths, truncated: true };
        const path = relative === "" ? child.name : `${relative}/${child.name}`;
        if (child.isDirectory()) {
          if (!WALK_SKIPPED.has(child.name)) next.push(path);
        } else if (child.isFile() || child.isSymbolicLink()) {
          paths.push(path);
        }
      }
    }
    level = next;
  }
  return { paths, truncated };
}
