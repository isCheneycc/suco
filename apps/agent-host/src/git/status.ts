// Read-only Git status and shared, explicitly leased working tree and Git metadata watchers.
import { gitEnvironment } from "./environment.ts";
import { type FSWatcher, watch } from "node:fs";
import { checkoutRoot, gitCommand, type GitCheckout } from "./checkout.ts";
import type { CheckoutIdentity, GitStatus } from "@suco/protocol";
import type { Log } from "../log.ts";
import type { ProcessSupervisor } from "../processes/supervisor.ts";

const GIT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Changes in `.git` closer together than this are one notice (a commit touches many files). */
const CHANGE_DEBOUNCE_MS = 300;
/** Paths in `.git` whose changes do not change the status: objects, logs, locks, Suco's own checkpoint refs. */
const IGNORED = /^(objects|logs)(\/|$)|^refs\/suco(\/|$)|\.lock$/;

export interface GitStatusOptions {
  supervisor: ProcessSupervisor;
  log: Log;
  debounceMs?: number;
}

interface Watched {
  watchers: FSWatcher[];
  listeners: Set<() => void>;
  timer: NodeJS.Timeout | null;
}

export class GitStatusReader {
  readonly #supervisor: ProcessSupervisor;
  readonly #log: Log;
  readonly #debounceMs: number;
  /** Alias paths share one lease group. Linked checkouts have different Git directories. */
  readonly #watched = new Map<string, Watched>();

  constructor(options: GitStatusOptions) {
    this.#supervisor = options.supervisor;
    this.#log = options.log;
    this.#debounceMs = options.debounceMs ?? CHANGE_DEBOUNCE_MS;
  }

  /** The composer needs no file list, diff, untracked enumeration or upstream counts. */
  async branchInfo(identity: CheckoutIdentity) {
    if (identity.kind !== "git") return null;
    const raw = await this.#git(identity, ["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "-uno", "-z"]);
    const { branch, oid } = parseStatus(raw);
    if (!branch && !oid) throw new Error("Git did not return a branch or commit");
    return { branch, head: oid, atRoot: !identity.subtreePrefix };
  }

  async status(identity: CheckoutIdentity): Promise<GitStatus | null> {
    if (identity.kind !== "git") return null;
    const top = identity.root.realpath;
    const status = await this.#git(identity, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]);
    const parsed = parseStatus(status);
    const base = parsed.oid === null ? await this.#emptyTree(identity) : "HEAD";
    const numstat = await this.#git(identity, ["diff", base, "--numstat", "-z", "--no-renames", "--no-ext-diff"]);
    const lines = parseNumstat(numstat);

    return {
      top,
      branch: parsed.branch,
      head: parsed.oid === null ? null : parsed.oid.slice(0, 7),
      added: lines.added,
      removed: lines.removed,
      files: parsed.files,
    };
  }

  watchChanges(identity: GitCheckout, notify: () => void): () => void {
    checkoutRoot(identity);
    const root = identity.workspaceRoot.realpath;
    const key = JSON.stringify([identity.checkoutId, root]);
    const group = this.#watched.get(key) ?? this.#start(key, root, identity.gitDir.realpath);
    const listener = () => notify();
    group.listeners.add(listener);
    return () => {
      if (!group.listeners.delete(listener) || group.listeners.size) return;
      this.#unwatch(group);
      this.#watched.delete(key);
    };
  }

  close(): void {
    for (const watched of this.#watched.values()) this.#unwatch(watched);
    this.#watched.clear();
  }

  async #emptyTree(identity: GitCheckout): Promise<string> {
    return (await this.#git(identity, ["hash-object", "-t", "tree", "/dev/null"])).trim();
  }

  #start(key: string, root: string, gitDir: string): Watched {
    const group: Watched = { watchers: [], listeners: new Set(), timer: null };
    const schedule = () => {
      group.timer ??= setTimeout(() => {
        group.timer = null;
        for (const listener of group.listeners) listener();
      }, this.#debounceMs);
    };
    try {
      for (const dir of [root, gitDir]) {
        const watcher = watch(dir, { recursive: true, persistent: false });
        group.watchers.push(watcher);
        watcher.on("change", (_event, name) => {
          const path = name?.toString();
          if (path && (dir === gitDir ? IGNORED : /^(?:\.git|\.suco-dev)(?:\/|$)/).test(path)) return;
          schedule();
        });
        watcher.on("error", (error) => {
          this.#log(`watching ${dir} failed`, error);
          schedule();
        });
      }
    } catch (error) {
      this.#unwatch(group);
      throw error;
    }
    this.#watched.set(key, group);
    return group;
  }

  #unwatch(watched: Watched): void {
    if (watched.timer) clearTimeout(watched.timer);
    watched.listeners.clear();
    for (const watcher of watched.watchers) watcher.close();
  }

  async #git(identity: GitCheckout, args: string[]): Promise<string> {
    const result = await this.#supervisor.run({
      ...gitCommand(identity, ["-c", "core.quotePath=false", ...args]),
      label: `git ${args[0]}`,
      env: gitEnvironment(),
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    });
    if (result.code !== 0 || result.timedOut) {
      const why = result.timedOut ? "timed out" : `exited with ${result.code}`;
      throw new Error(`git ${args[0]} ${why}: ${result.stderr.trim().slice(-500)}`);
    }
    return result.stdout;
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
