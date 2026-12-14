import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import type { CheckoutIdentity, Workspace } from "@suco/protocol";
import { gitEnvironment } from "../git/environment.ts";
import { CommandRejected } from "../orchestration/types.ts";
import type { ProcessSupervisor, RunResult } from "../processes/supervisor.ts";
import { resolveCheckout } from "./checkoutIdentity.ts";

type GitCheckout = Extract<CheckoutIdentity, { kind: "git" }>;
export function checkout(w: Workspace): GitCheckout {
  const id = resolveCheckout(w);
  if (id.kind !== "git" || w.kind === "scratch")
    throw new CommandRejected("not_git_repository", "source must be a Git checkout");
  if (w.checkoutId && id.checkoutId !== w.checkoutId)
    throw new CommandRejected("invalid_workspace", "checkout identity changed");
  return id;
}
export function repoKey(id: GitCheckout) {
  return id.gitCommonDir.dev + ":" + id.gitCommonDir.ino;
}

/** Serialize branch/index administration only. Ordinary turns never enter this gate. */
export class CommonRepoGate {
  readonly #tails = new Map<string, Promise<void>>();
  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.#tails.get(key);
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#tails.set(key, next);
    try {
      await before;
      return await work();
    } finally {
      release();
      if (this.#tails.get(key) === next) this.#tails.delete(key);
    }
  }
}

export function unmanaged(cause?: unknown): never {
  throw new CommandRejected(
    "not_managed_worktree",
    "not a verified managed worktree" + (cause ? ": " + String(cause) : ""),
  );
}

function directory(path: string, create = false) {
  if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (realpathSync.native(path) !== path) unmanaged();
  } finally {
    closeSync(fd);
  }
}

/** The canonical data directory is owned by the Host. Never accept a client path component. */
export class ManagedPaths {
  readonly #data: string;
  readonly #environment: string;
  constructor(dataDir: string, environment: string) {
    this.#data = realpathSync.native(dataDir);
    this.#environment = environment;
  }
  get root() {
    return join(this.#data, "worktrees");
  }
  path(id: string, create = false) {
    if (!/^[0-9a-f-]{36}$/.test(id)) unmanaged();
    const base = this.root;
    const root = join(base, this.#environment);
    directory(base, create);
    directory(root, create);
    return join(root, id);
  }
  verify(w: Workspace) {
    try {
      if (
        !w.managed ||
        w.environmentId !== this.#environment ||
        w.kind !== "worktree" ||
        !w.checkoutId ||
        !w.branch ||
        !w.baseRef ||
        w.deliveryState === "removed" ||
        this.path(w.id) !== w.path
      )
        unmanaged();
      directory(w.path);
      const id = checkout(w);
      if (id.root.realpath !== w.path || id.gitDir.realpath !== join(id.gitCommonDir.realpath, "worktrees", w.id))
        unmanaged();
      return id;
    } catch (error) {
      return unmanaged(error);
    }
  }
  // No recursive cleanup, including in crash recovery.
  discardEmpty(id: string, path: string) {
    if (this.path(id) !== path) unmanaged();
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    directory(path);
    rmdirSync(path);
  }
}

const limit = 4 * 1024 * 1024;
export class WorktreeGit {
  readonly #processes: ProcessSupervisor;
  constructor(processes: ProcessSupervisor) {
    this.#processes = processes;
  }
  async run(cwd: string, ...args: string[]) {
    const result = await this.#processes.run({
      cwd,
      command: "git",
      args: [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "merge.autoStash=false",
        "-c",
        "rerere.enabled=false",
        ...args,
      ],
      timeoutMs: 120000,
      maxOutputBytes: limit,
      label: "worktree " + args[0],
      env: { ...gitEnvironment(), GIT_TERMINAL_PROMPT: "0", GIT_MERGE_AUTOEDIT: "no", GIT_NO_REPLACE_OBJECTS: "1" },
    });
    if (result.timedOut || result.signal || result.stdout.length >= limit) this.fail(result);
    return result;
  }
  fail(result: RunResult): never {
    throw new CommandRejected(
      "worktree_failed",
      result.stderr.trim() || result.stdout.slice(0, 1024) || "Git command failed or output exceeded limit",
    );
  }
  async read(cwd: string, ...args: string[]) {
    const result = await this.run(cwd, ...args);
    if (result.code !== 0) this.fail(result);
    return result.stdout.replace(/\n$/, "");
  }
  async branch(path: string) {
    const result = await this.run(path, "symbolic-ref", "--quiet", "HEAD");
    if (result.code === 1) return null;
    if (result.code !== 0) this.fail(result);
    const ref = result.stdout.trim();
    return ref.startsWith("refs/heads/") ? ref.slice(11) : null;
  }
  async head(path: string, ref = "HEAD") {
    const result = await this.run(path, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}");
    if (result.code !== 0)
      throw new CommandRejected("invalid_base_ref", result.stderr.trim() || "cannot resolve base commit");
    return result.stdout.trim();
  }
  async status(path: string) {
    // Assume-unchanged and skip-worktree entries can hide local edits from status and worktree remove.
    const hidden = (await this.read(path, "ls-files", "-v", "-z")).split("\0").some((line) => /^[a-zS] /.test(line));
    const entries = (
      await this.read(
        path,
        "status",
        "--porcelain=v1",
        "--no-renames",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
        "--ignored=matching",
      )
    )
      .split("\0")
      .filter(Boolean);
    return {
      dirty: hidden || entries.some((e) => !e.startsWith("!! ")),
      changedCount: entries.filter((e) => !e.startsWith("!! ")).length,
      untrackedCount: entries.filter((e) => e.startsWith("?? ")).length,
      ignored: entries.some((e) => e.startsWith("!! ")),
    };
  }
  async ancestor(path: string, head: string, target: string) {
    const result = await this.run(path, "merge-base", "--is-ancestor", head, target);
    if (result.code !== 0 && result.code !== 1) this.fail(result);
    return result.code === 0;
  }
}
