// Turn checkpoints: before a turn runs in a git repository, the working tree
// (tracked files and untracked ones that are not ignored) is saved as a hidden ref, `refs/suco/checkpoints/<turn>`,
// with a temporary index so the user's staging area, branch and history stay as they are. "Undo this turn"
// puts the files back as they were then: changed and deleted files are restored, files the turn added are removed.
// Ignored files are never touched.
import { cutTextTail, type TurnChangeSet, type TurnFileChange } from "@suco/protocol";
import { parseDelta, repoPaths } from "./delta.ts";
import type { GitCheckout } from "../git/checkout.ts";
import { gitEnvironment } from "../git/environment.ts";
import { HEAD_STATE_ABSENT, readHeadStates, readIndexStates } from "../git/headState.ts";
import { statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import type { Log } from "../log.ts";
import type { ProcessSupervisor, RunResult } from "../processes/supervisor.ts";
import { processTempRoot } from "../temp.ts";

// Record ignored *names* only as digests, never contents. Normalization errs towards refusing a deletion.
const ignoredKey = (path: string) =>
  createHash("sha256").update(path.replace(/\/$/, "").normalize("NFD").toLowerCase()).digest("hex");
const IGNORED_HEADER = "Suco ignored path hashes v1";

const OUTPUT_LIMIT = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const REF_PREFIX = "refs/suco/checkpoints/";
/** Paths per `git checkout-index` call: well under the argument limit. */
const PATHS_PER_CALL = 200;
/** `git diff` as plain as it gets: no colors, external tools, text conversions or rename pairs. */
const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];

export interface FileChange {
  /** Relative to the repository's top folder, with `/`. */
  path: string;
  /** What undoing does to it: `restore` puts back the saved content, `remove` deletes a file the turn added. */
  action: "restore" | "remove";
}

/** The id the files at the end of `turnId` are saved under (`save`), for a write-scope check. */
export const endCheckpoint = (turnId: string) => `${turnId}:end`;

export class CheckpointUnavailable extends Error {}

/** The files changed since the preview the user confirmed: they confirm again. */
export class CheckpointStale extends Error {}

/** A repository's top folder, `cwd`'s path in it (`""` or ending in `/`), and `cwd` itself. */
interface Scope {
  gitDir: string;
  fingerprint: string;
  top: string;
  prefix: string;
  cwd: string;
}

/** Paths in each step are project-relative. The final changes stay repository-relative for checkout-index. */
export interface RestoreChain {
  head: string;
  top: string;
  prefix: string;
  steps: {
    changeSetId?: string;
    captureVersion?: number;
    turnId: string;
    before: string;
    end: string;
    paths: string[];
  }[];
  changes: FileChange[];
}

export interface CaptureBaselines {
  headStates: Map<string, string>;
  indexStates?: Map<string, string>;
}

export class Checkpoints {
  readonly #supervisor: ProcessSupervisor;
  readonly #log: Log;
  readonly #environmentId: string;

  constructor(options: { supervisor: ProcessSupervisor; log: Log; environmentId?: string }) {
    this.#environmentId = options.environmentId ?? "standalone";
    this.#supervisor = options.supervisor;
    this.#log = options.log;
  }

  /**
   * Saves the working tree under `cwd` before `turnId` runs. `false` outside a git repository (nothing to undo
   * later). Only `cwd`'s part of the repository counts: a project in a subfolder never undoes files beside it.
   */
  async save(cwd: string, turnId: string): Promise<boolean> {
    const scope = await this.#scope(cwd);
    if (!scope) return false;
    const flags = await this.#git(scope.cwd, ["ls-files", "-v", "-z", "--", "."]);
    if (flags.split("\0").some((entry) => /^[a-zS] /.test(entry))) {
      throw new CheckpointUnavailable("the index hides working tree changes");
    }
    const tree = await this.#snapshot(scope);
    const { top } = scope;
    const title = `Suco checkpoint ${scope.fingerprint} before turn ${turnId}`;
    const commit = turnId.endsWith(":end")
      ? await this.#git(top, ["commit-tree", tree, "-m", title])
      : await this.#commitStart(scope, tree, title);
    await this.#git(top, ["update-ref", "--no-deref", ref(turnId), commit.trim()]);
    return true;
  }

  /** A file absent from Git's tree may have existed, ignored, before the turn. Keep that negative evidence
   * in the same checkpoint commit. Collapsed ignored directories protect all their descendants. */
  async #commitStart({ cwd, top }: Scope, tree: string, title: string): Promise<string> {
    const out = await this.#git(cwd, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
      "--",
      ".",
    ]);
    const hashes = out.split("\0").filter(Boolean).map(ignoredKey);
    const file = join(processTempRoot(), `checkpoint-${randomUUID()}`);
    try {
      await writeFile(file, [title, "", IGNORED_HEADER, ...hashes, ""].join("\n"), { flag: "wx" });
      return await this.#git(top, ["commit-tree", tree, "-F", resolve(file)]);
    } finally {
      await rm(file, { force: true });
    }
  }

  async #verifyRemovals(scope: Scope, first: string, changes: FileChange[]): Promise<void> {
    const removals = changes.filter((c) => c.action === "remove");
    if (!removals.length) return;
    const body = await this.#git(scope.top, ["show", "-s", "--format=%b", ref(first)]);
    const [header, ...keys] = body.trimEnd().split("\n");
    if (header !== IGNORED_HEADER || keys.some((key) => !/^[0-9a-f]{64}$/.test(key))) {
      throw new CheckpointUnavailable("checkpoint lacks a complete ignored path record");
    }
    const ignored = new Set(keys);
    for (const change of removals) {
      let path = change.path.slice(scope.prefix.length);
      while (path !== ".") {
        if (ignored.has(ignoredKey(path))) throw new CheckpointUnavailable("file was ignored before turn");
        path = dirname(path);
      }
    }
  }

  /** Shared Git directories can contain checkpoints belonging to other environments and worktrees.
   * Only collect commits authenticated by this workspace fingerprint and their exact derived names. */
  async gc(cwd: string, roots: () => { refs: Set<string>; turnIds: string[] }): Promise<number> {
    const scope = await this.#scope(cwd);
    if (!scope) return 0;
    const raw = await this.#git(scope.top, [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(symref)%00%(subject)",
      REF_PREFIX,
    ]);
    const live = roots();
    for (const id of live.turnIds) {
      live.refs.add(ref(id));
      live.refs.add(ref(endCheckpoint(id)));
    }
    let removed = 0;
    for (const line of raw.split("\n")) {
      const [name, oid, symref, subject] = line.split("\0");
      const title = `Suco checkpoint ${scope.fingerprint} before turn `;
      if (
        !name ||
        !/^refs\/suco\/checkpoints\/[0-9a-f]{40}$/.test(name) ||
        !oid ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) ||
        symref !== "" ||
        !subject?.startsWith(title) ||
        name !== ref(subject.slice(title.length)) ||
        live.refs.has(name)
      )
        continue;
      // Do not follow a symbolic ref, or delete a ref changed since enumeration.
      await this.#git(scope.top, ["update-ref", "--no-deref", "-d", name, oid]);
      removed++;
    }
    return removed;
  }

  async capture(cwd: string, turnId: string) {
    const { scope, saved } = await this.#saved(cwd, turnId);
    const end = await this.#tree(scope, endCheckpoint(turnId));
    const raw = await this.#git(scope.top, [
      "diff-tree",
      "--raw",
      "-r",
      "--no-abbrev",
      "-z",
      "-M",
      "--no-ext-diff",
      "--no-textconv",
      saved,
      end,
      ...(scope.prefix ? ["--", scope.prefix] : []),
    ]);
    return {
      beforeRef: ref(turnId),
      afterRef: ref(endCheckpoint(turnId)),
      beforeTree: saved,
      afterTree: end,
      scopePrefix: scope.prefix,
      delta: parseDelta(raw, scope.prefix),
    };
  }

  /**
   * Reads Git `HEAD` baselines for `delta` paths, and stage-0 index baselines only for endpoints where `after == HEAD`
   * and the index differs from `HEAD`. Logs diagnostics and omits unavailable fields on I/O error rather than
   * fabricating `"absent"` or harming capture/restore safety.
   */
  async captureBaselines(
    identity: GitCheckout,
    delta: readonly Pick<TurnFileChange, "repoPath" | "oldRepoPath" | "afterPresent" | "afterMode" | "afterDigest">[],
    turnId: string,
  ): Promise<CaptureBaselines | null> {
    if (delta.length === 0) return null;
    let headStates: Map<string, string>;
    try {
      headStates = await readHeadStates(this.#supervisor, identity, delta.flatMap(repoPaths));
    } catch (error) {
      this.#log(`turn ${turnId}: failed to read Git HEAD baselines`, error);
      return null;
    }
    const indexPaths: string[] = [];
    for (const file of delta) {
      const afterState = file.afterPresent ? `${file.afterMode}:${file.afterDigest}` : HEAD_STATE_ABSENT;
      if (headStates.get(file.repoPath) === afterState) indexPaths.push(file.repoPath);
      if (file.oldRepoPath !== null && headStates.get(file.oldRepoPath) === HEAD_STATE_ABSENT) {
        indexPaths.push(file.oldRepoPath);
      }
    }
    if (indexPaths.length === 0) return { headStates };
    try {
      const rawIndex = await readIndexStates(this.#supervisor, identity, indexPaths);
      const indexStates = new Map<string, string>();
      for (const [path, state] of rawIndex) {
        if (state !== headStates.get(path)) indexStates.set(path, state);
      }
      return indexStates.size > 0 ? { headStates, indexStates } : { headStates };
    } catch (error) {
      this.#log(`turn ${turnId}: failed to read Git index baselines`, error);
      return { headStates };
    }
  }

  /** Compare only immutable, validated trees. Literal pathspecs still match directories, so guard
   * against a file replaced by a directory including unowned descendants. */
  async taskPatch(cwd: string, set: TurnChangeSet, files: TurnFileChange[], maxBytes: number) {
    const { scope, saved } = await this.#saved(cwd, set.turnId);
    const end = await this.#tree(scope, endCheckpoint(set.turnId));
    if (!matchesCapture(set, saved, end, scope.prefix)) throw new CheckpointStale("capture changed");
    const paths: string[] = [];
    let pathBytes = 0;
    let truncated = false;
    for (const file of files) {
      const pair = repoPaths(file);
      pathBytes += Buffer.byteLength(JSON.stringify(pair));
      if (pathBytes > 100_000 || !maxBytes) {
        truncated = true;
        break;
      }
      paths.push(...pair);
    }
    if (!paths.length) return { patch: "", truncated };
    const args = [saved, end, "--", ...paths];
    const names = await this.#git(scope.top, [...DIFF, "--name-only", "-z", ...args]);
    const actual = new Set(names.split("\0").filter(Boolean));
    if (actual.size !== paths.length || paths.some((p) => !actual.has(p)))
      throw new CheckpointUnavailable("ambiguous task paths");
    const patch = await this.#git(
      scope.top,
      [...DIFF, "-M", "--src-prefix=a/", "--dst-prefix=b/", ...args],
      {},
      maxBytes + 16,
    );
    // Include the next file header in the read so a complete patch ending exactly at
    // the budget survives. Count JSON escapes too, even for control-heavy text.
    if (Buffer.byteLength(JSON.stringify(patch)) - 2 <= maxBytes) return { patch, truncated };
    let cut = 0;
    for (const match of patch.matchAll(/^diff --git /gm)) {
      const bytes = Buffer.byteLength(JSON.stringify(patch.slice(cut, match.index))) - 2;
      if (bytes > maxBytes) break;
      maxBytes -= bytes;
      cut = match.index;
    }
    return { patch: patch.slice(0, cut), truncated: true };
  }

  /** Removes a saved checkpoint ref if present. No-op outside a git repository or when already gone. */
  async drop(cwd: string, turnId: string): Promise<void> {
    const scope = await this.#scope(cwd);
    if (!scope) return;
    await this.#git(scope.top, ["update-ref", "--no-deref", "-d", ref(turnId)]);
  }

  /** Read-only diagnostic comparison. Only RestoreSafety can authorize a write. */
  async compare(cwd: string, turnId: string) {
    const { scope, saved } = await this.#saved(cwd, turnId);
    const current = await this.#snapshot(scope);
    const changes = await this.#changes(scope, saved, current);
    await replacedFolders(scope.top, changes);
    return { changes, saved, current, top: scope.top };
  }

  // HEAD belongs to a worktree. Include its symbolic name (even on an unborn branch) and
  // resolved commit in the preview, without splitting the stable checkout identity on branch changes.
  async checkoutHead(top: string, gitDir: string): Promise<string> {
    const file = join(gitDir, "HEAD");
    const before = await stat(file, { bigint: true });
    const name = await readFile(file, "utf8");
    const result = await this.#run(top, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const after = await stat(file, { bigint: true });
    if (before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) throw new CheckpointStale("HEAD changed");
    if (result.timedOut || (result.code !== 0 && !(result.code === 1 && name.startsWith("ref: "))))
      throw new CheckpointUnavailable("cannot resolve HEAD");
    return JSON.stringify([name, result.stdout.trim(), String(after.ino), String(after.ctimeNs)]);
  }

  /** Recheck the worktree HEAD file between the Git read and the actual synchronous replacement/commit. */
  assertHeadFile(gitDir: string, head: string) {
    const [, , ino, ctime] = JSON.parse(head);
    const info = statSync(join(gitDir, "HEAD"), { bigint: true });
    if (String(info.ino) !== ino || String(info.ctimeNs) !== ctime) throw new CheckpointStale("HEAD changed");
  }

  /** Every gap must be empty *within the project*. Git compares modes and blob ids, including absent entries. */
  async restoreChain(cwd: string, turnIds: string[]): Promise<RestoreChain> {
    const scope = await this.#scope(cwd);
    if (!scope || !turnIds.length) throw new CheckpointUnavailable("no project checkpoint");
    const head = await this.checkoutHead(scope.top, scope.gitDir);
    const steps: RestoreChain["steps"] = [];
    for (const turnId of turnIds) {
      const before = await this.#tree(scope, turnId);
      const end = await this.#tree(scope, endCheckpoint(turnId));
      const last = steps.at(-1);
      if (last && (await this.#names(scope, last.end, before)).length) throw new CheckpointStale("gap between turns");
      steps.push({ turnId, before, end, paths: await this.#names(scope, before, end) });
    }
    const saved = steps[0]!.before;
    const end = steps.at(-1)!.end;
    // A copied index can hide changes to assume-unchanged or skip-worktree entries from Git add.
    const flags = await this.#git(scope.cwd, ["ls-files", "-v", "-z", "--", "."]);
    if (flags.split("\0").some((entry) => /^[a-zS] /.test(entry))) {
      throw new CheckpointUnavailable("the index hides working tree changes");
    }
    if ((await this.#names(scope, end, await this.#snapshot(scope))).length) {
      throw new CheckpointStale("the working tree changed after the last turn");
    }
    const changes = await this.#changes(scope, saved, end);
    // In particular, a previously visible file that became ignored must not silently disappear from a batch.
    if (changes.length !== (await this.#names(scope, saved, end)).length) {
      throw new CheckpointUnavailable("not every changed file can be restored");
    }
    await this.#verifyRemovals(scope, turnIds[0]!, changes);
    await replacedFolders(scope.top, changes);
    // A deleted path may now have an ignored symlink as an ancestor. Never follow it out of the project.
    const checked = new Set<string>();
    for (const { path } of changes) {
      if (path.includes("\ufffd")) throw new CheckpointUnavailable("ambiguous Git path encoding");
      let parent = dirname(inside(scope.top, path));
      while (parent !== scope.top && !checked.has(parent)) {
        checked.add(parent);
        const entry = await lstat(parent).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
          return null;
        });
        if (entry?.isSymbolicLink()) throw new CheckpointUnavailable("a parent folder is a symlink");
        if (entry?.isDirectory()) {
          const nested = await lstat(join(parent, ".git")).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return null;
          });
          if (nested) throw new CheckpointUnavailable("a parent folder now belongs to another checkout");
        }
        parent = dirname(parent);
      }
    }
    return { head, top: scope.top, prefix: scope.prefix, steps, changes };
  }

  async restoreDelta(chain: RestoreChain) {
    const raw = await this.#git(chain.top, [
      "diff-tree",
      "-r",
      "--raw",
      "--no-abbrev",
      "-z",
      "--no-renames",
      chain.steps[0]!.before,
      chain.steps.at(-1)!.end,
      ...(chain.prefix ? ["--", chain.prefix] : []),
    ]);
    const entries = parseDelta(raw, chain.prefix);
    if (
      entries.length !== chain.changes.length ||
      entries.some((f) => [f.beforeMode, f.afterMode].some((m) => m && m !== "100644" && m !== "100755"))
    )
      throw new CheckpointUnavailable("unsafe restore entries");
    return entries;
  }

  /** Materialize only the approved paths, through Git's checkout conversions, in a private directory. */
  async stage(top: string, tree: string, paths: string[], staging: string) {
    if (!paths.length) return;
    await this.#withIndex(top, null, async (env) => {
      await this.#git(top, ["read-tree", tree], env);
      for (let i = 0; i < paths.length; i += PATHS_PER_CALL) {
        await this.#git(
          top,
          ["checkout-index", `--prefix=${staging}/`, "--", ...paths.slice(i, i + PATHS_PER_CALL)],
          env,
        );
      }
    });
  }

  /**
   * The unified diff from the checkpoint before `turnId` to the files now, in `cwd`'s part of the repository
   * (diagnostic only, never used to attribute a task). At most `maxBytes`, cut between files; `files`
   * counts them all. Throws `CheckpointUnavailable` when there is no checkpoint.
   */
  async diff(
    cwd: string,
    turnId: string,
    maxBytes: number,
  ): Promise<{ patch: string; files: number; truncated: boolean }> {
    const { scope, saved } = await this.#saved(cwd, turnId);
    const current = await this.#snapshot(scope);
    const limit = scope.prefix === "" ? [] : ["--", scope.prefix];
    const base = DIFF.concat(saved, current);
    // Counted on their own: the patch below is read only as far as it can be shown.
    const files = (await this.#names(scope, saved, current)).length;
    // Twice the budget is enough to know whether more follows; output past the cap is dropped by the supervisor.
    const out = await this.#git(scope.top, [...base, ...limit], {}, maxBytes * 2 + 1);
    const starts = [...out.matchAll(/^diff --git /gm)].map((m) => m.index);
    if (Buffer.byteLength(out) <= maxBytes) return { patch: out, files, truncated: starts.length < files };
    // Whole files only, as many as fit.
    let size = 0;
    let end = 0;
    for (const [i, start] of starts.entries()) {
      const next = starts[i + 1] ?? out.length;
      const bytes = Buffer.byteLength(out.slice(start, next));
      // The last file read may be cut by the cap: it never fits, since the cap is past the budget.
      if (size + bytes > maxBytes) break;
      size += bytes;
      end = next;
    }
    return { patch: out.slice(0, end), files, truncated: true };
  }

  /**
   * The files changed in the project from the checkpoint of `turnId` to the one saved as `until` (`endCheckpoint`),
   * or to the files now; relative to the project folder, no patch. Throws `CheckpointUnavailable` when either
   * checkpoint is missing.
   */
  async changedPaths(cwd: string, turnId: string, until?: string): Promise<string[]> {
    const { scope, saved } = await this.#saved(cwd, turnId);
    if (!until) return this.#names(scope, saved, await this.#snapshot(scope));
    const end = await this.#tree(scope, until);
    return this.#names(scope, saved, end);
  }

  async #names(scope: Scope, saved: string, current: string): Promise<string[]> {
    const limit = scope.prefix === "" ? [] : ["--", scope.prefix];
    const names = await this.#git(scope.top, [...DIFF, saved, current, "--name-only", "-z", ...limit]);
    // `prefix` is where the project is in the repository, with a trailing slash.
    return names
      .split("\0")
      .filter((n) => n !== "")
      .map((n) => (n.startsWith(scope.prefix) ? n.slice(scope.prefix.length) : n));
  }

  async #saved(cwd: string, turnId: string): Promise<{ scope: Scope; saved: string }> {
    const scope = await this.#scope(cwd);
    if (!scope) throw new CheckpointUnavailable("the conversation's folder is not a git repository");
    return { scope, saved: await this.#tree(scope, turnId) };
  }

  async #tree(scope: Scope, turnId: string): Promise<string> {
    // Checkpoint refs live in the common Git directory. Bind them to the originating checkout
    // and workspace directory, including when a new worktree takes over the old path.
    const found = await this.#run(scope.top, ["show", "-s", "--no-show-signature", "--format=%T%n%s", ref(turnId)]);
    if (found.code !== 0 || found.timedOut) throw new CheckpointUnavailable("this turn has no checkpoint");
    const [tree, subject] = found.stdout.split("\n");
    if (!tree || subject !== `Suco checkpoint ${scope.fingerprint} before turn ${turnId}`)
      throw new CheckpointStale("checkpoint belongs to another checkout");
    return tree;
  }

  async #changes({ top, prefix }: Scope, saved: string, current: string): Promise<FileChange[]> {
    const limit = prefix === "" ? [] : ["--", prefix];
    const out = await this.#git(top, [
      "diff-tree",
      "-r",
      "-z",
      "--no-renames",
      "--name-status",
      saved,
      current,
      ...limit,
    ]);
    const parts = out.split("\0").filter((p) => p !== "");
    const changes: FileChange[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i]!;
      const path = parts[i + 1]!;
      // Only the project's own files, whatever git made of the pathspec.
      if (!path.startsWith(prefix)) continue;
      inside(top, path);
      // Gone from the snapshot but still a file on disk: ignored since (a .gitignore the turn changed), never
      // touched. A folder there instead is the turn's (a file became a folder): `replacedFolders` checks it.
      if (status === "D") {
        const entry = await lstat(join(top, path)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
          return null;
        });
        if (entry && !entry.isDirectory()) continue;
      }
      // Added since the checkpoint: the turn (or someone) made it, so undoing removes it.
      changes.push({ path, action: status === "A" ? "remove" : "restore" });
    }
    return changes;
  }

  /**
   * The working tree as a tree object, through a temporary index seeded from the real one (faster to hash). Only
   * the scope's folder is read; the rest of the tree is the index as it is.
   */
  async #snapshot({ top, cwd }: Scope): Promise<string> {
    const real = (await this.#git(top, ["rev-parse", "--git-path", "index"])).trim();
    return this.#withIndex(top, isAbsolute(real) ? real : join(top, real), async (env) => {
      await this.#git(cwd, ["add", "-A", "--", "."], env);
      return (await this.#git(top, ["write-tree"], env)).trim();
    });
  }

  async #withIndex<T>(top: string, seed: string | null, work: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    // These copies must not survive a killed Host in the user's persistent conversation scratch directory.
    const index = join(processTempRoot(), `index-${randomUUID()}`);
    try {
      if (seed) await seedIndex(seed, index);
      return await work({ GIT_INDEX_FILE: index });
    } finally {
      await rm(index, { force: true });
      await rm(`${index}.lock`, { force: true });
    }
  }

  /**
   * The repository `cwd` is in and where in it, or `null` when it is in none (or git is missing). The prefix is
   * worked out from the real paths here, not parsed from git's output: a folder name may hold any character.
   */
  async #scope(cwd: string): Promise<Scope | null> {
    try {
      const result = await this.#run(cwd, ["rev-parse", "--show-toplevel"]);
      if (result.code !== 0) return null;
      const top = await realpath(result.stdout.replace(/\n$/, ""));
      const own = relative(top, await realpath(cwd));
      if (own === ".." || own.startsWith(`..${sep}`) || isAbsolute(own)) return null;
      const prefix = own === "" ? "" : `${own.split(sep).join("/")}/`;
      const identity = resolveCheckout({ environmentId: this.#environmentId, path: cwd, kind: "local" });
      if (identity.kind !== "git" || identity.root.realpath !== top) throw new Error("ambiguous checkout");
      const fingerprint = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
      return { top, prefix, cwd, fingerprint, gitDir: identity.gitDir.realpath };
    } catch (error) {
      this.#log("git could not start for checkpoints", error);
      return null;
    }
  }

  async #git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, maxOutputBytes?: number): Promise<string> {
    const result = await this.#run(cwd, args, env, maxOutputBytes);
    if (result.code !== 0 || result.timedOut) {
      const why = result.timedOut ? "timed out" : `exited with ${result.code}`;
      throw new Error(`git ${args[0]} ${why}: ${cutTextTail(result.stderr.trim(), 500)}`);
    }
    if (maxOutputBytes === undefined && result.stdout.length >= OUTPUT_LIMIT) {
      throw new CheckpointUnavailable("incomplete Git output");
    }
    return result.stdout;
  }

  #run(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, maxOutputBytes = OUTPUT_LIMIT): Promise<RunResult> {
    return this.#supervisor.run({
      command: "git",
      // Pathspecs as literal paths: a name with `*` or `:` means only itself.
      args: ["--literal-pathspecs", "-c", "core.quotePath=false", "-c", "commit.gpgSign=false", ...args],
      label: `git ${args[0]}`,
      cwd,
      env: {
        ...gitEnvironment(),
        GIT_NO_REPLACE_OBJECTS: "1",
        // `commit-tree` needs an identity; these commits are Suco's own, never on a branch.
        GIT_AUTHOR_NAME: "Suco",
        GIT_AUTHOR_EMAIL: "suco@localhost",
        GIT_COMMITTER_NAME: "Suco",
        GIT_COMMITTER_EMAIL: "suco@localhost",
        ...env,
      },
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes,
    });
  }
}

/** Turn ids are Suco's, but a ref name has its own rules: a digest always fits them. */
const ref = (turnId: string) => `${REF_PREFIX}${createHash("sha256").update(turnId).digest("hex").slice(0, 40)}`;

export function matchesCapture(set: TurnChangeSet, before: string, end: string, prefix: string) {
  return (
    set.beforeRef === ref(set.turnId) &&
    set.afterRef === ref(endCheckpoint(set.turnId)) &&
    set.beforeTree === before &&
    set.afterTree === end &&
    set.scopePrefix === prefix
  );
}

/**
 * Folders standing where a file to restore was. Each must hold only files the turn added (they are removed), or
 * undoing would delete something it never saved: then nothing is undone (`CheckpointUnavailable`).
 */
async function replacedFolders(top: string, changes: FileChange[]): Promise<string[]> {
  const removing = new Set(changes.filter((c) => c.action === "remove").map((c) => c.path));
  const folders: string[] = [];
  for (const change of changes) {
    if (change.action !== "restore") continue;
    const full = inside(top, change.path);
    const entry = await lstat(full).catch(() => null);
    if (!entry?.isDirectory()) continue;
    const entries = await readdir(full, { recursive: true, withFileTypes: true });
    const kept = entries.find(
      (e) => !e.isDirectory() && !removing.has(relative(top, join(e.parentPath, e.name)).split(sep).join("/")),
    );
    if (kept) {
      throw new CheckpointUnavailable(
        `${change.path} is now a folder holding files the turn did not add (${relative(full, join(kept.parentPath, kept.name))})`,
      );
    }
    folders.push(full);
  }
  return folders;
}

/**
 * Copies the real index with its times. Git trusts a file whose size and time match its index entry, except one
 * changed within the index's own timestamp ("racily clean"), which it reads again: a copy dated now would hide a
 * file rewritten right after it was staged. Rounding the time down only makes git read more files again.
 */
async function seedIndex(seed: string, index: string): Promise<void> {
  const times = await stat(seed, { bigint: true }).catch(() => null);
  if (!times) return; // no index yet (a new repository): start empty
  await copyFile(seed, index);
  // Whole seconds, in integers: a float of milliseconds can round up past the real time.
  const seconds = Number(times.mtimeNs / 1_000_000_000n);
  await utimes(index, seconds, seconds);
}

/** A path git reported, made absolute; one that would leave the repository is refused. */
function inside(top: string, path: string): string {
  const full = resolve(top, path);
  if (full !== top && !full.startsWith(top + sep)) throw new Error(`${path} is outside the repository`);
  return full;
}
