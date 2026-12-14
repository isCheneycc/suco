// The file index behind the composer's `@` files: Suco's own, not the provider's. In a git
// repository it is `git ls-files` (tracked plus untracked files that are not ignored); elsewhere a walk of the
// directory that skips dependency and build folders. Kept for a short while per directory, so typing a query
// does not list the files again on every key.
import { gitEnvironment } from "../git/environment.ts";
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fuzzyFilter } from "@suco/shared";
import type { ProcessSupervisor, RunResult } from "../processes/supervisor.ts";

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
  readonly #cache = new Map<string, { at: number; listing: Promise<Listing> }>();

  constructor(options: FileIndexOptions) {
    this.#supervisor = options.supervisor;
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  /** The best `limit` files of `dir` for `query`; an empty query gives the first files listed. */
  async search(dir: string, query: string, limit: number, scratch = false): Promise<Listing> {
    // Do not let git discover an enclosing repository in the Host data directory.
    const listing = scratch ? await walk(dir) : await this.#listing(dir);
    return { paths: fuzzyFilter(listing.paths, query, (p) => p, limit), truncated: listing.truncated };
  }

  #listing(dir: string): Promise<Listing> {
    const cached = this.#cache.get(dir);
    if (cached && this.#now() - cached.at < this.#ttlMs) return cached.listing;
    const listing = this.#list(dir);
    const entry = { at: this.#now(), listing };
    this.#cache.set(dir, entry);
    // A failed listing is not kept: the next query tries again.
    listing.catch(() => {
      if (this.#cache.get(dir) === entry) this.#cache.delete(dir);
    });
    return listing;
  }

  async #list(dir: string): Promise<Listing> {
    let git: RunResult;
    try {
      git = await this.#supervisor.run({
        command: "git",
        args: ["-c", "core.quotePath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        label: "git ls-files",
        cwd: dir,
        env: gitEnvironment(),
        timeoutMs: GIT_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024 * 1024,
      });
    } catch (error) {
      // Without git there is no telling which files a repository ignores: a failure, not a walk.
      throw new Error(`git ls-files could not start: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    if (git.code === 0 && !git.timedOut) {
      // `--cached` lists a file once per merge stage while it is in conflict.
      const paths = [...new Set(git.stdout.split("\0").filter((p) => p !== ""))];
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
