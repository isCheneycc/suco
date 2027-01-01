// The "改动" Tab: a project folder's uncommitted changes against HEAD and one file's diff, read
// with the git CLI only (never written: no index, branch or stash is touched). Paths given in are relative to the
// project folder and checked again on disk, so no spelling or symbolic link reads a file outside it.
import { tryFileKeys } from "../workspaces/checkoutIdentity.ts";
import { gitCommand, type GitCheckout } from "./checkout.ts";
import { gitEnvironment } from "./environment.ts";
import { HEAD_STATE_ABSENT, readHeadStates, tryFormatGitState } from "./headState.ts";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  projectRelativePath,
  type CheckoutIdentity,
  type ChangedFile,
  type ChangedFileStatus,
  type FileToucher,
  GIT_CHANGES_MAX_FILES,
  GIT_FILE_DIFF_MAX_BYTES,
  type GitChanges,
  type GitFileDiff,
} from "@suco/protocol";
import type { ProcessSupervisor } from "../processes/supervisor.ts";

const GIT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_CHARS = 32 * 1024 * 1024;
/** Untracked files larger than this are not read to count their lines. */
const COUNT_MAX_BYTES = 1024 * 1024;
/** What one `git.changes` reads of untracked files at most to count lines; the rest are not counted. */
const COUNT_BUDGET_BYTES = 16 * 1024 * 1024;
/** Bytes looked at for a NUL, as git does, to call a file binary. */
const BINARY_SNIFF_BYTES = 8000;
/** `git diff` as plain as it gets: no colors, external tools or text conversions. */
const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];

/** The folder is in no git repository. */
export class NotRepository extends Error {}

/** A path that leads out of the project folder (through a symbolic link). */
export class OutsideFolder extends Error {}

/** A repository's top folder, the project folder's path in it (`""` or ending in `/`), and the folder's real path. */
interface Scope {
  identity: GitCheckout;
  top: string;
  prefix: string;
  root: string;
}

function scopeOf(identity: CheckoutIdentity): Scope | null {
  if (identity.kind !== "git") return null;
  const top = identity.root.realpath;
  const root = identity.workspaceRoot.realpath;
  // Use the actual spelling, not the case-folded subtree prefix used for ownership.
  const own = relative(top, root);
  if (own === ".." || own.startsWith(`..${sep}`) || isAbsolute(own)) throw new OutsideFolder("invalid checkout root");
  const prefix = own === "" ? "" : `${own.split(sep).join("/")}/`;
  return { top, prefix, root, identity };
}

export type ChangeOwnerEndpoint = {
  path: string;
  physicalKey: string;
  headState?: string;
  indexState?: string;
  checkoutId?: string;
  renameSource?: true;
};

export interface ChangeOwnersResult {
  mine: Set<string>;
  touchedBy: Map<string, FileToucher[]>;
}

type Owners = (endpoints: readonly ChangeOwnerEndpoint[]) => ChangeOwnersResult;

export interface GitChangesReaderOptions {
  supervisor: ProcessSupervisor;
  /** Maximum total bytes read from untracked files to count lines (defaults to 16 MiB). */
  countBudgetBytes?: number;
  /** Optional observability hook invoked right before opening an untracked file for line counting (tests). */
  onCountOpen?: (path: string) => void;
}

export class GitChangesReader {
  readonly #supervisor: ProcessSupervisor;
  readonly #countBudgetBytes: number;
  readonly #onCountOpen?: (path: string) => void;

  constructor(options: GitChangesReaderOptions) {
    this.#supervisor = options.supervisor;
    this.#countBudgetBytes = options.countBudgetBytes ?? COUNT_BUDGET_BYTES;
    this.#onCountOpen = options.onCountOpen;
  }

  async changes(identity: CheckoutIdentity, owners: Owners): Promise<GitChanges> {
    const scope = scopeOf(identity);
    if (!scope) return { state: "notRepo" };
    return this.#read(scope, owners);
  }

  async fileChange(identity: CheckoutIdentity, path: string, owners: Owners): Promise<ChangedFile | null> {
    const scope = scopeOf(identity);
    if (!scope) throw new NotRepository("the conversation's folder is not in a git repository");
    await assertInside(scope.root, path);
    const result = await this.#read(scope, owners, path);
    return result.files[0] ?? null;
  }

  /** Read status with the whole project pathspec even for one file: narrowing it loses rename sources. */
  async #read(scope: Scope, owners: Owners, path?: string) {
    const { top, prefix, identity } = scope;
    const limit = prefix === "" ? [] : ["--", prefix];
    // Run `git status` and `git diff HEAD --numstat` concurrently; unborn repos (no HEAD) fall back to the empty tree.
    // Abort and settle the speculative diff if status fails or finds an unborn repo so no child outlives this call.
    const diffAbort = new AbortController();
    const inventory = this.#inventory(scope);
    const headNumstatPromise = this.#git(
      scope,
      [...DIFF, "HEAD", "--numstat", "-z", "-M", ...limit],
      undefined,
      diffAbort.signal,
    ).then(
      (stdout) => ({ ok: true as const, stdout }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let status: Awaited<typeof inventory>;
    try {
      status = await inventory;
    } catch (error) {
      diffAbort.abort();
      await headNumstatPromise;
      throw error;
    }
    if (status.oid === null) diffAbort.abort();
    const headNumstat = await headNumstatPromise;
    let numstatOut: string;
    if (status.oid === null) {
      const base = (await this.#git(scope, ["hash-object", "-t", "tree", "/dev/null"])).trim();
      numstatOut = await this.#git(scope, [...DIFF, base, "--numstat", "-z", "-M", ...limit]);
    } else if (headNumstat.ok) {
      numstatOut = headNumstat.stdout;
    } else {
      numstatOut = await this.#git(scope, [...DIFF, status.oid, "--numstat", "-z", "-M", ...limit]);
    }
    const counts = parseNumstatFiles(numstatOut);
    // numstat compares the working tree to HEAD. Its rename detection may split an index
    // rename into a deletion and addition. Sum that whole delta once, independently of status.
    let totalAdded: number | null = 0;
    let totalRemoved = 0;
    for (const [name, count] of counts) {
      if (!name.startsWith(prefix)) continue;
      totalAdded += count.added ?? 0;
      totalRemoved += count.removed ?? 0;
    }
    const statusByPath = new Map(status.entries.map((entry) => [entry.path, entry.status]));
    let budget = this.#countBudgetBytes;
    const files: ChangedFile[] = [];
    // Each endpoint has its own Git baseline and physical identity. A staged rename can
    // combine both endpoints into one displayed row, even when two sessions wrote them.
    const endpoints: Array<{
      displayPath: string;
      renameSource?: true;
      repoPath: string;
      headState: string | undefined;
      indexState: string | undefined;
    }> = [];
    for (const entry of status.entries) {
      if (!entry.path.startsWith(prefix) || (path !== undefined && entry.path !== prefix + path)) continue;
      const displayPath = entry.path.slice(prefix.length);
      const source = entry.oldPath?.startsWith(prefix) ? entry.oldPath : null;
      const renameSource = entry.status === "renamed" ? source : null;
      const sourceStatus = renameSource === null ? undefined : statusByPath.get(renameSource);
      endpoints.push({ displayPath, repoPath: entry.path, headState: entry.headState, indexState: entry.indexState });
      // A recreated source has its own row. A copy never consumes its source.
      if (renameSource !== null && sourceStatus === undefined) {
        endpoints.push({
          displayPath,
          repoPath: renameSource,
          renameSource: true,
          headState: entry.oldHeadState,
          indexState: HEAD_STATE_ABSENT,
        });
      }
      let added: number | null = null;
      let removed: number | null = null;
      let binary = false;
      if (entry.status === "untracked") {
        const beyondList = files.length >= GIT_CHANGES_MAX_FILES;
        if (budget <= 0 || (beyondList && totalAdded === null)) {
          added = null;
          removed = null;
          binary = false;
          totalAdded = null;
        } else {
          const counted = await countLines(scope.root, displayPath, budget, this.#onCountOpen);
          budget = counted.budgetExhausted ? 0 : budget - counted.read;
          added = counted.lines;
          removed = counted.lines === null ? null : 0;
          binary = counted.binary;
          if (!binary && totalAdded !== null) totalAdded = added === null ? null : totalAdded + added;
        }
      } else {
        const current = counts.get(entry.path);
        const previous =
          renameSource !== null && (sourceStatus === undefined || sourceStatus === "untracked")
            ? counts.get(renameSource)
            : undefined;
        if (current || previous) {
          binary = !!(current?.binary || previous?.binary);
          if (!binary) {
            added = (current?.added ?? 0) + (previous?.added ?? 0);
            removed = (current?.removed ?? 0) + (previous?.removed ?? 0);
          }
        }
      }
      files.push({
        path: displayPath,
        oldPath: source === null ? null : source.slice(prefix.length),
        status: entry.status,
        staged: entry.staged,
        unstaged: entry.unstaged,
        added,
        removed,
        binary,
        touchedBy: [],
        mine: false,
      });
    }
    const resolvedKeys = tryFileKeys(
      identity,
      endpoints.map((e) => e.repoPath.slice(prefix.length)),
    );
    const missing: string[] = [];
    for (const [i, endpoint] of endpoints.entries()) {
      if (resolvedKeys[i] && endpoint.headState === undefined) missing.push(endpoint.repoPath);
    }
    const lookedUp =
      status.oid !== null && missing.length
        ? await readHeadStates(this.#supervisor, identity, missing, status.oid)
        : null;
    const ownerEndpoints: ChangeOwnerEndpoint[] = [];
    for (const [i, endpoint] of endpoints.entries()) {
      const key = resolvedKeys[i];
      // An unreadable alias (including ELOOP) has no provable owner. Still list the Git entry.
      if (!key) continue;
      const headState =
        status.oid === null ? HEAD_STATE_ABSENT : (endpoint.headState ?? lookedUp?.get(endpoint.repoPath));
      ownerEndpoints.push({
        path: endpoint.displayPath,
        physicalKey: key.physicalKey,
        checkoutId: identity.checkoutId,
        ...(endpoint.renameSource ? { renameSource: true as const } : {}),
        ...(headState !== undefined ? { headState } : {}),
        ...(endpoint.indexState !== undefined ? { indexState: endpoint.indexState } : {}),
      });
    }
    const by = owners(ownerEndpoints);
    for (const file of files) {
      file.touchedBy = by.touchedBy.get(file.path) ?? [];
      file.mine = by.mine.has(file.path);
    }
    const summary = {
      total: files.length,
      mine: files.filter((file) => file.mine).length,
      added: totalAdded,
      removed: totalRemoved,
    };
    return {
      state: "ready" as const,
      top,
      branch: status.branch,
      head: status.oid === null ? null : status.oid.slice(0, 7),
      files: files.slice(0, GIT_CHANGES_MAX_FILES),
      summary,
      total: summary.total,
      truncated: summary.total > GIT_CHANGES_MAX_FILES,
    };
  }

  /**
   * One file's change in the bound workspace against HEAD: `path`, and `oldPath` for a rename, both relative to
   * the folder (already spelled as `projectRelativePath` takes them). An untracked file shows as added. Throws
   * `NotRepository`, or `OutsideFolder` for a path whose folders lead out of the project folder.
   */
  async fileDiff(identity: CheckoutIdentity, path: string, oldPath: string | null = null): Promise<GitFileDiff> {
    const scope = scopeOf(identity);
    if (!scope) throw new NotRepository("the conversation's folder is not in a git repository");
    const { prefix, root } = scope;
    for (const p of oldPath === null ? [path] : [path, oldPath]) await assertInside(root, p);
    // Fast path: scope `git status` to the single target path when `oldPath` is not provided.
    // Modified, deleted, untracked, and unchanged paths can never be staged rename/copy targets;
    // only a staged addition (or explicit `oldPath` verification) falls back to full repo status.
    let status = oldPath === null ? await this.#inventory(scope, prefix + path) : await this.#inventory(scope);
    let entry = status.entries.find((e) => e.path === prefix + path);
    if (
      oldPath === null &&
      entry &&
      ((entry.staged && entry.status === "added") || entry.status === "renamed" || entry.status === "copied")
    ) {
      status = await this.#inventory(scope);
      entry = status.entries.find((e) => e.path === prefix + path);
    }
    if (!entry) {
      await lstat(join(root, path)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      });
      return { path, patch: "", binary: false, truncated: false };
    }
    const source = entry.oldPath?.startsWith(prefix) ? entry.oldPath.slice(prefix.length) : null;
    if (oldPath !== null && oldPath !== source) throw new OutsideFolder("rename source no longer matches");
    if (source !== null) await assertInside(root, source);
    // A copy leaves the source in place. Its edits belong to a separate status entry.
    oldPath = entry.status === "renamed" ? source : null;
    const base = status.oid ?? (await this.#git(scope, ["hash-object", "-t", "tree", "/dev/null"])).trim();
    const targets = [prefix + path, ...(oldPath === null ? [] : [prefix + oldPath])];
    const max = GIT_FILE_DIFF_MAX_BYTES;
    // A literal Git pathspec can still match a subtree. Read the NUL-delimited names and patch
    // from the same diff. If a former file became a directory, exclude those unrelated paths.
    const excluded = new Set<string>();
    for (;;) {
      const specs = [...targets.map((p) => `:(literal)${p}`), ...[...excluded].map((p) => `:(exclude,literal)${p}`)];
      const out = await this.#git(
        scope,
        [...DIFF, "-M", "--patch", "--numstat", "-z", base, "--", ...specs],
        max * 2 + 1,
      );
      if (!out) break;
      const separator = out.indexOf("\0\0");
      if (separator < 0) throw new Error("incomplete Git patch inventory");
      const names = out.slice(0, separator).split("\0");
      const unexpected = new Set<string>();
      for (let i = 0; i < names.length; i++) {
        const name = afterTabCounts(names[i]!);
        const paths = name === "" ? [names[++i], names[++i]] : [name];
        for (const p of paths) {
          if (!p) throw new Error("invalid Git patch path");
          if (!targets.includes(p)) unexpected.add(p);
        }
      }
      if (!unexpected.size) return cutPatch(path, out.slice(separator + 2), max);
      if (excluded.size) throw new Error("file set changed during Git diff");
      for (const other of unexpected) excluded.add(other);
    }
    if (entry.status !== "untracked") return { path, patch: "", binary: false, truncated: false };
    return newFilePatch(root, path, max);
  }

  async #inventory(scope: Scope, targetPath?: string) {
    const pathspec = targetPath ?? (scope.prefix || null);
    const status = parsePorcelain(
      await this.#git(scope, [
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        "--untracked-files=all",
        ...(pathspec ? ["--", pathspec] : []),
      ]),
    );
    // A staged deletion followed by an untracked replacement has two records for one path.
    // Keep the tracked delta (what git diff HEAD returns), preserving its HEAD baseline and counting ownership once.
    const paths = new Map<string, StatusEntry>();
    for (const entry of status.entries) {
      const prior = paths.get(entry.path);
      if (prior) {
        if (prior.status === "untracked" && entry.status !== "untracked") {
          entry.unstaged ||= prior.unstaged;
          paths.set(entry.path, entry);
        } else {
          prior.unstaged ||= entry.unstaged;
        }
      } else paths.set(entry.path, entry);
    }
    // A staged rename removes `oldPath` from the index, so recreating `oldPath` on disk appears as `? oldPath`.
    // Its HEAD baseline is the rename record's `oldHeadState` (`mH`/`hH`), not `"absent"`.
    const renamedSourceHeadState = new Map<string, string | undefined>();
    for (const entry of paths.values()) {
      if (entry.status === "renamed" && entry.oldPath !== null) {
        renamedSourceHeadState.set(entry.oldPath, entry.oldHeadState);
      }
    }
    for (const entry of paths.values()) {
      if (entry.status === "untracked" && renamedSourceHeadState.has(entry.path)) {
        entry.headState = renamedSourceHeadState.get(entry.path);
      }
    }
    return { ...status, entries: [...paths.values()] };
  }

  async #git(scope: Scope, args: string[], maxOutputChars = MAX_OUTPUT_CHARS, signal?: AbortSignal): Promise<string> {
    const result = await this.#supervisor.run({
      // Pathspecs as literal paths: a name with `*` or `:` means only itself.
      ...gitCommand(scope.identity, [
        args.includes("--patch") ? "--no-literal-pathspecs" : "--literal-pathspecs",
        "-c",
        "core.quotePath=false",
        ...args,
      ]),
      label: `git ${args[0]}`,
      env: gitEnvironment(),
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: maxOutputChars,
      signal,
    });
    if (result.code !== 0 || result.timedOut) {
      const why = result.timedOut ? "timed out" : `exited with ${result.code}`;
      throw new Error(`git ${args[0]} ${why}: ${result.stderr.trim().slice(-500)}`);
    }
    if (maxOutputChars === MAX_OUTPUT_CHARS && result.stdout.length >= MAX_OUTPUT_CHARS)
      throw new Error(`git ${args[0]} output exceeded the change inventory limit`);
    return result.stdout;
  }
}

/**
 * `path` (relative to `root`, the project folder's real path) reaches its file through folders inside `root`: a
 * folder on the way that is a symbolic link to elsewhere is refused. The file itself may be a link: git shows a link
 * as its target's name, never what it points to.
 */
async function assertInside(root: string, path: string): Promise<void> {
  if (projectRelativePath(path) === null || isAbsolute(path)) throw new OutsideFolder("invalid workspace path");
  let folder = dirname(join(root, path));
  // The deepest folder on the way that exists (a deleted file's folder may be gone too).
  for (;;) {
    // A folder that is gone is looked past (a deleted file's folder); one that cannot be read is a failure.
    const real = await realpath(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (real !== null) {
      const rel = relative(root, real);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new OutsideFolder(`${path} leads out of the project folder`);
      }
      return;
    }
    const parent = dirname(folder);
    if (parent === folder) return;
    folder = parent;
  }
}

export interface StatusEntry {
  /** Relative to the repository's top folder. */
  path: string;
  oldPath: string | null;
  status: ChangedFileStatus;
  staged: boolean;
  unstaged: boolean;
  /** Path's Git HEAD baseline state (`"absent"` or `"<mode>:<oid>"`) when directly known from porcelain v2. */
  headState?: string;
  /** Path's stage-0 Git index state (`"absent"` or `"<mode>:<oid>"`) when known from porcelain v2 (`1`/`2`/`?`). */
  indexState?: string;
  /** For `2` (rename/copy) entries, `oldPath`'s Git HEAD baseline state (`mH`/`hH`). */
  oldHeadState?: string;
}

/** From `git status --porcelain=v2 --branch -z`: the branch, HEAD (`null` before the first commit) and the files. */
export function parsePorcelain(out: string): { branch: string | null; oid: string | null; entries: StatusEntry[] } {
  let branch: string | null = null;
  let oid: string | null = null;
  const entries: StatusEntry[] = [];
  const records = out.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.startsWith("# branch.oid ")) {
      const value = record.slice("# branch.oid ".length);
      oid = value === "(initial)" ? null : value;
    } else if (record.startsWith("# branch.head ")) {
      const value = record.slice("# branch.head ".length);
      branch = value === "(detached)" ? null : value;
    } else if (record.startsWith("? ")) {
      entries.push({
        path: record.slice(2),
        oldPath: null,
        status: "untracked",
        staged: false,
        unstaged: true,
        headState: HEAD_STATE_ABSENT,
        indexState: HEAD_STATE_ABSENT,
      });
    } else if (record.startsWith("1 ")) {
      // `1 XY sub mH mI mW hH hI path`
      const xy = record.slice(2, 4);
      const fields = record.split(" ");
      const headState = tryFormatGitState(fields[3], fields[6]);
      const indexState = tryFormatGitState(fields[4], fields[7]);
      entries.push({
        path: after(record, 8),
        oldPath: null,
        status: ordinary(xy),
        ...sides(xy),
        ...(headState !== undefined ? { headState } : {}),
        ...(indexState !== undefined ? { indexState } : {}),
      });
    } else if (record.startsWith("2 ")) {
      // `2 XY sub mH mI mW hH hI Xscore path`, then the original path as the next record.
      // `mH`/`hH` describe `oldPath`; `mI`/`hI` describe the new `path` in the index.
      const xy = record.slice(2, 4);
      const fields = record.split(" ");
      const kind = fields[8]?.startsWith("C") ? "copied" : "renamed";
      const oldHeadState = tryFormatGitState(fields[3], fields[6]);
      const indexState = tryFormatGitState(fields[4], fields[7]);
      entries.push({
        path: after(record, 9),
        oldPath: records[++i] ?? null,
        status: kind,
        ...sides(xy),
        ...(indexState !== undefined ? { indexState } : {}),
        ...(oldHeadState !== undefined ? { oldHeadState } : {}),
      });
    } else if (record.startsWith("u ")) {
      // `u XY sub m1 m2 m3 mW h1 h2 h3 path` (no `mH`/`hH` and no stage-0 index entry).
      entries.push({ path: after(record, 10), oldPath: null, status: "conflicted", staged: true, unstaged: true });
    }
  }
  return { branch, oid, entries };
}

/** The record after its first `n` spaces: the path, which may hold spaces itself. */
function after(record: string, n: number): string {
  let at = 0;
  for (let i = 0; i < n; i++) at = record.indexOf(" ", at) + 1;
  return record.slice(at);
}

const sides = (xy: string) => ({ staged: xy[0] !== ".", unstaged: xy[1] !== "." });

/** An ordinary change by its index side, else its working tree side. */
function ordinary(xy: string): ChangedFileStatus {
  const code = xy[0] !== "." ? xy[0] : xy[1];
  if (code === "A") return "added";
  if (code === "D") return "deleted";
  return "modified";
}

function afterTabCounts(record: string) {
  const header = /^(?:\d+|-)\t(?:\d+|-)\t/.exec(record);
  if (!header) throw new Error("invalid Git patch inventory");
  return record.slice(header[0].length);
}

/** From `git diff --numstat -z -M`: lines by (new) path; a binary file counts none. */
export function parseNumstatFiles(
  out: string,
): Map<string, { added: number | null; removed: number | null; binary: boolean }> {
  const counts = new Map<string, { added: number | null; removed: number | null; binary: boolean }>();
  const records = out.split("\0");
  for (let i = 0; i < records.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(records[i]!);
    if (!match) continue;
    // A rename: the counts' record ends with a tab, the old and new paths follow as records of their own.
    let path = match[3]!;
    if (path === "") {
      i += 2;
      path = records[i] ?? "";
    }
    const binary = match[1] === "-";
    counts.set(path, {
      added: binary ? null : Number(match[1]),
      removed: binary ? null : Number(match[2]),
      binary,
    });
  }
  return counts;
}

/** A file opened for reading inside the project folder, a link (its target's name), something else, or gone. */
type Opened =
  | { kind: "file"; handle: FileHandle; size: number }
  | { kind: "link"; target: string }
  | { kind: "other" }
  | { kind: "gone" };

/**
 * Opens `path` (relative to `root`, the project folder's real path) to read it, never through a link: one at its end
 * is reported as a link, and once open, the folders on the way must still lead inside `root` and the path must still
 * name the file opened (a folder swapped for a link meanwhile is refused with `OutsideFolder`). Other errors throw.
 */
async function openInside(root: string, path: string): Promise<Opened> {
  const full = join(root, path);
  let handle: FileHandle;
  try {
    // Not blocking on a FIFO someone left there.
    handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "gone" };
    if (code === "ELOOP" || code === "EMLINK") return { kind: "link", target: await readlink(full) };
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close();
      return { kind: "other" };
    }
    const rel = relative(root, await realpath(dirname(full)));
    const now = await lstat(full);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || now.ino !== stat.ino || now.dev !== stat.dev) {
      throw new OutsideFolder(`${path} leads out of the project folder`);
    }
    return { kind: "file", handle, size: stat.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Up to `size` bytes from the start of an open file. */
async function readHead(handle: FileHandle, size: number): Promise<Buffer> {
  const buffer = Buffer.alloc(size);
  const { bytesRead } = await handle.read(buffer, 0, size, 0);
  return buffer.subarray(0, bytesRead);
}

/** Lines of a new file, unless it is binary, too large, over `budget` or unreadable; `read`: bytes read. */
async function countLines(
  root: string,
  path: string,
  budget: number,
  onOpen?: (path: string) => void,
): Promise<{ lines: number | null; binary: boolean; read: number; budgetExhausted: boolean }> {
  const none = { lines: null, binary: false, read: 0, budgetExhausted: false };
  if (budget <= 0) return { ...none, budgetExhausted: true };
  onOpen?.(path);
  // Only a count: a file that cannot be read is left uncounted (its diff says why).
  const opened = await openInside(root, path).catch(() => null);
  if (opened?.kind === "link") return { lines: 1, binary: false, read: 0, budgetExhausted: false };
  if (opened?.kind !== "file") return none;
  try {
    if (opened.size > COUNT_MAX_BYTES) return none;
    if (opened.size > budget) return { ...none, budgetExhausted: true };
    const bytes = await readHead(opened.handle, opened.size);
    if (isBinary(bytes)) return { lines: null, binary: true, read: bytes.length, budgetExhausted: false };
    return { lines: lineCount(bytes), binary: false, read: bytes.length, budgetExhausted: false };
  } finally {
    await opened.handle.close();
  }
}

const isBinary = (bytes: Buffer) => bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0);

function lineCount(bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  let lines = 0;
  for (const byte of bytes) if (byte === 0x0a) lines++;
  return bytes[bytes.length - 1] === 0x0a ? lines : lines + 1;
}

/**
 * At most `max` bytes of a file's patch, cut before a hunk (`@@`) so every hunk shown is whole; empty when not even
 * the first hunk fits.
 */
export function cutPatch(path: string, out: string, max: number): GitFileDiff {
  const binary = /^Binary files .* differ$/m.test(out) || /^GIT binary patch$/m.test(out);
  const bytes = Buffer.from(out);
  if (bytes.length <= max) return { path, patch: out, binary, truncated: false };
  const marker = Buffer.from("\n@@ ");
  const first = bytes.indexOf(marker);
  let cut = -1;
  for (let at = first; at !== -1 && at + 1 <= max; at = bytes.indexOf(marker, at + 1)) {
    // A hunk starting after the first: everything before it fits.
    if (at > first) cut = at + 1;
  }
  // The first hunk alone, whole, when it fits.
  if (cut === -1) {
    const second = first === -1 ? -1 : bytes.indexOf(marker, first + 1);
    cut = second !== -1 && second + 1 <= max ? second + 1 : -1;
  }
  return { path, patch: cut === -1 ? "" : bytes.subarray(0, cut).toString(), binary, truncated: true };
}

/**
 * An untracked file (relative to `root`) as an added one: its lines, as many as a patch of `max` bytes holds, or a
 * note that it is binary. Gone: no change. A file that cannot be read throws, with the reason.
 */
async function newFilePatch(root: string, path: string, max: number): Promise<GitFileDiff> {
  const opened = await openInside(root, path);
  const unchanged = { path, patch: "", binary: false, truncated: false };
  if (opened.kind === "gone" || opened.kind === "other") return unchanged;
  const mode = opened.kind === "link" ? "120000" : "100644";
  const head = `diff --git a/${path} b/${path}\nnew file mode ${mode}\n`;
  let bytes: Buffer;
  let cut: boolean;
  if (opened.kind === "link") {
    bytes = Buffer.from(opened.target);
    cut = false;
  } else {
    try {
      // The patch is never smaller than the file: more than `max` bytes of it cannot fit anyway.
      bytes = await readHead(opened.handle, Math.min(opened.size, max + 1));
      cut = opened.size > bytes.length || bytes.length > max;
    } finally {
      await opened.handle.close();
    }
  }
  if (isBinary(bytes)) {
    return { path, patch: `${head}Binary files /dev/null and b/${path} differ\n`, binary: true, truncated: false };
  }
  return addedPatch(path, head, bytes.toString(), cut, max);
}

/**
 * The patch adding `text` (the start of the file when `cut`), with as many whole lines as fit in `max` bytes; a line
 * cut short (or a character) never shows. Truncated when lines were left out.
 */
export function addedPatch(path: string, head: string, text: string, cut: boolean, max: number): GitFileDiff {
  const top = `${head}--- /dev/null\n+++ b/${path}\n`;
  let lines = text.split("\n");
  const endsInBreak = text.endsWith("\n");
  if (endsInBreak) lines.pop();
  // The last line of a cut read may be incomplete.
  if (cut && !endsInBreak) lines.pop();
  if (text === "") return { path, patch: head, binary: false, truncated: false };
  const noBreak = "\\ No newline at end of file\n";
  // Room for the hunk header (its counts at their longest) and the note at the end.
  let size = Buffer.byteLength(top) + Buffer.byteLength(`@@ -0,0 +1,${lines.length} @@\n`) + noBreak.length;
  let kept = 0;
  for (const line of lines) {
    const bytes = Buffer.byteLength(line) + 2;
    if (size + bytes > max) break;
    size += bytes;
    kept++;
  }
  const truncated = cut || kept < lines.length;
  lines = lines.slice(0, kept);
  if (lines.length === 0) return { path, patch: "", binary: false, truncated };
  const header = `@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@\n`;
  const body = lines.map((l) => `+${l}\n`).join("");
  const last = !truncated && !endsInBreak ? noBreak : "";
  return { path, patch: `${top}${header}${body}${last}`, binary: false, truncated };
}
