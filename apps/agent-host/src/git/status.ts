// The overview's Git section: branch and uncommitted changes of the repository a thread works in, and a
// watch on its `.git` so the client refreshes when a commit, checkout or staging happens. Edits to files themselves
// do not touch `.git`; the client refreshes for those when a turn ends.
import { gitEnvironment } from "./environment.ts";
import { type FSWatcher, watch } from "node:fs";
import { realpath } from "node:fs/promises";
import type { GitStatus } from "@suco/protocol";
import type { Log } from "../log.ts";
import type { ProcessSupervisor, RunResult } from "../processes/supervisor.ts";

const GIT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Changes in `.git` closer together than this are one notice (a commit touches many files). */
const CHANGE_DEBOUNCE_MS = 300;
/** Repositories watched at once; the one asked about longest ago stops being watched first. */
const MAX_WATCHED = 16;
/** Paths in `.git` whose changes do not change the status: objects, logs, locks, Suco's own checkpoint refs. */
const IGNORED = /^(objects|logs)(\/|$)|^refs\/suco(\/|$)|\.lock$/;

export interface GitStatusOptions {
  supervisor: ProcessSupervisor;
  log: Log;
  debounceMs?: number;
}

interface Watched {
  watcher: FSWatcher;
  timer: NodeJS.Timeout | null;
}

export class GitStatusReader {
  readonly #supervisor: ProcessSupervisor;
  readonly #log: Log;
  readonly #debounceMs: number;
  /** By repository top folder, least recently asked first. */
  readonly #watched = new Map<string, Watched>();
  readonly #listeners = new Set<(top: string) => void>();

  constructor(options: GitStatusOptions) {
    this.#supervisor = options.supervisor;
    this.#log = options.log;
    this.#debounceMs = options.debounceMs ?? CHANGE_DEBOUNCE_MS;
  }

  /** Called with a repository's top folder when its `.git` changed. */
  onChanged(listener: (top: string) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The status of the repository `cwd` is in, `null` outside one; watches it from then on. */
  async status(cwd: string): Promise<GitStatus | null> {
    const top = await this.#top(cwd);
    if (top === null) return null;
    const status = await this.#git(top, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]);
    const parsed = parseStatus(status);
    const base = parsed.oid === null ? await this.#emptyTree(top) : "HEAD";
    const numstat = await this.#git(top, ["diff", base, "--numstat", "-z", "--no-renames", "--no-ext-diff"]);
    const lines = parseNumstat(numstat);
    await this.#watch(top);
    return {
      top,
      branch: parsed.branch,
      head: parsed.oid === null ? null : parsed.oid.slice(0, 7),
      added: lines.added,
      removed: lines.removed,
      files: parsed.files,
    };
  }

  /** Watches the repository at `top` (its top folder) as `status` does, for `live.gitChanged`. */
  async watchTop(top: string): Promise<void> {
    await this.#watch(top);
  }

  close(): void {
    for (const watched of this.#watched.values()) this.#unwatch(watched);
    this.#watched.clear();
  }

  async #top(cwd: string): Promise<string | null> {
    const result = await this.#run(cwd, ["rev-parse", "--show-toplevel"]);
    if (result.code === 0 && !result.timedOut) return realpath(result.stdout.replace(/\n$/, ""));
    // Only git's own "not a repository" means none; anything else (a dubious owner, a timeout) is a failure to show.
    if (!result.timedOut && /not a git repository/i.test(result.stderr)) return null;
    const why = result.timedOut ? "timed out" : `exited with ${result.code}`;
    throw new Error(`git rev-parse ${why}: ${result.stderr.trim().slice(-500)}`);
  }

  async #emptyTree(top: string): Promise<string> {
    return (await this.#git(top, ["hash-object", "-t", "tree", "/dev/null"])).trim();
  }

  async #watch(top: string): Promise<void> {
    const known = this.#watched.get(top);
    if (known) {
      // Most recently asked goes last.
      this.#watched.delete(top);
      this.#watched.set(top, known);
      return;
    }
    const gitDir = (await this.#git(top, ["rev-parse", "--absolute-git-dir"])).trim();
    if (this.#watched.has(top)) return;
    let watcher: FSWatcher;
    try {
      watcher = watch(gitDir, { recursive: true, persistent: false });
    } catch (error) {
      this.#log(`cannot watch ${gitDir}`, error);
      return;
    }
    const watched: Watched = { watcher, timer: null };
    watcher.on("change", (_event, name) => {
      const path = typeof name === "string" ? name.split("\\").join("/") : null;
      if (path !== null && IGNORED.test(path)) return;
      if (watched.timer) clearTimeout(watched.timer);
      watched.timer = setTimeout(() => {
        watched.timer = null;
        for (const listener of this.#listeners) listener(top);
      }, this.#debounceMs);
    });
    watcher.on("error", (error) => {
      this.#log(`watching ${gitDir} failed`, error);
      this.#unwatch(watched);
      if (this.#watched.get(top) === watched) this.#watched.delete(top);
    });
    this.#watched.set(top, watched);
    while (this.#watched.size > MAX_WATCHED) {
      const [oldest, entry] = this.#watched.entries().next().value!;
      this.#unwatch(entry);
      this.#watched.delete(oldest);
    }
  }

  #unwatch(watched: Watched): void {
    if (watched.timer) clearTimeout(watched.timer);
    watched.watcher.close();
  }

  async #git(cwd: string, args: string[]): Promise<string> {
    const result = await this.#run(cwd, args);
    if (result.code !== 0 || result.timedOut) {
      const why = result.timedOut ? "timed out" : `exited with ${result.code}`;
      throw new Error(`git ${args[0]} ${why}: ${result.stderr.trim().slice(-500)}`);
    }
    return result.stdout;
  }

  #run(cwd: string, args: string[]): Promise<RunResult> {
    return this.#supervisor.run({
      command: "git",
      args: ["-c", "core.quotePath=false", ...args],
      label: `git ${args[0]}`,
      cwd,
      env: gitEnvironment(),
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    });
  }
}

/** From `git status --porcelain=v2 --branch -z`. `oid`: `null` before the first commit. */
export function parseStatus(out: string): { branch: string | null; oid: string | null; files: number } {
  let branch: string | null = null;
  let oid: string | null = null;
  let files = 0;
  const records = out.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.startsWith("# branch.oid ")) {
      const value = record.slice("# branch.oid ".length);
      oid = value === "(initial)" ? null : value;
    } else if (record.startsWith("# branch.head ")) {
      const value = record.slice("# branch.head ".length);
      branch = value === "(detached)" ? null : value;
    } else if (record.startsWith("1 ") || record.startsWith("u ") || record.startsWith("? ")) {
      files++;
    } else if (record.startsWith("2 ")) {
      files++;
      // A rename or copy: its original path is the next record.
      i++;
    }
  }
  return { branch, oid, files };
}

/** From `git diff --numstat -z --no-renames`; binary files count no lines. */
export function parseNumstat(out: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const record of out.split("\0")) {
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(record);
    if (!match) continue;
    if (match[1] !== "-") added += Number(match[1]);
    if (match[2] !== "-") removed += Number(match[2]);
  }
  return { added, removed };
}
