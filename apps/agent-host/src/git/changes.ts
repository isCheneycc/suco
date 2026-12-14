// The "改动" Tab: a project folder's uncommitted changes against HEAD and one file's diff, read
// with the git CLI only (never written: no index, branch or stash is touched). Paths given in are relative to the
// project folder and checked again on disk, so no spelling or symbolic link reads a file outside it.
import { fileKeys } from "../workspaces/checkoutIdentity.ts";
import { gitEnvironment } from "./environment.ts";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  type FileIdentity,
  type CheckoutIdentity,
  type ChangedFile,
  type ChangedFileStatus,
  type FileToucher,
  GIT_CHANGES_MAX_FILES,
  GIT_FILE_DIFF_MAX_BYTES,
  type GitChanges,
  type GitFileDiff,
} from "@suco/protocol";
import type { ProcessSupervisor, RunResult } from "../processes/supervisor.ts";
import type { GitStatusReader } from "./status.ts";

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
  top: string;
  prefix: string;
  root: string;
}

export class GitChangesReader {
  readonly #supervisor: ProcessSupervisor;
  readonly #status: GitStatusReader | undefined;

  constructor(options: { supervisor: ProcessSupervisor; git?: GitStatusReader }) {
    this.#supervisor = options.supervisor;
    this.#status = options.git;
  }

  /**
   * The uncommitted changes in `cwd` (a project folder), tracked and untracked, at most `GIT_CHANGES_MAX_FILES`.
   * `owners`: who changed each listed file, and which the conversation asked about changed. The repository's `.git` is
   * watched from then on (`live.gitChanged`).
   */
  async changes(
    cwd: string,
    owners: (paths: string[], keys: FileIdentity[]) => { touchedBy: Map<string, FileToucher[]>; mine: Set<string> },
    identity?: CheckoutIdentity,
  ): Promise<GitChanges> {
    const scope = await this.#scope(cwd);
    if (!scope) return { state: "notRepo" };
    const { top, prefix } = scope;
    const limit = prefix === "" ? [] : ["--", prefix];
    const status = parsePorcelain(
      await this.#git(top, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", ...limit]),
    );
    const base =
      status.oid === null ? (await this.#git(top, ["hash-object", "-t", "tree", "/dev/null"])).trim() : "HEAD";
    const counts = parseNumstatFiles(await this.#git(top, [...DIFF, base, "--numstat", "-z", "-M", ...limit]));
    const own = status.entries.filter((e) => e.path.startsWith(prefix));
    const listed = own.slice(0, GIT_CHANGES_MAX_FILES);
    let budget = COUNT_BUDGET_BYTES;
    const files: ChangedFile[] = [];
    for (const entry of listed) {
      let added: number | null = null;
      let removed: number | null = null;
      let binary = false;
      if (entry.status === "untracked") {
        const counted = await countLines(scope.root, entry.path.slice(prefix.length), budget);
        budget -= counted.read;
        added = counted.lines;
        removed = counted.lines === null ? null : 0;
        binary = counted.binary;
      } else {
        const count = counts.get(entry.path);
        if (count) {
          added = count.added;
          removed = count.removed;
          binary = count.binary;
        }
      }
      files.push({
        path: entry.path.slice(prefix.length),
        oldPath: entry.oldPath === null ? null : stripPrefix(entry.oldPath, prefix),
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
    const paths: string[] = [];
    const keys: FileIdentity[] = [];
    for (const file of files) {
      if (identity) {
        // An unreadable alias (including ELOOP) has no provable owner. Still list the Git entry.
        try {
          keys.push(fileKeys(identity, [file.path])[0]!);
        } catch {
          continue;
        }
      }
      paths.push(file.path);
    }
    const by = owners(paths, keys);
    for (const file of files) {
      file.touchedBy = by.touchedBy.get(file.path) ?? [];
      file.mine = by.mine.has(file.path);
    }
    await this.#status?.watchTop(top);
    return {
      state: "ready",
      top,
      branch: status.branch,
      head: status.oid === null ? null : status.oid.slice(0, 7),
      files,
      total: own.length,
      truncated: own.length > listed.length,
    };
  }

  /**
   * One file's change in `cwd` (a project folder) against HEAD: `path`, and `oldPath` for a rename, both relative to
   * the folder (already spelled as `projectRelativePath` takes them). An untracked file shows as added. Throws
   * `NotRepository`, or `OutsideFolder` for a path whose folders lead out of the project folder.
   */
  async fileDiff(cwd: string, path: string, oldPath: string | null = null): Promise<GitFileDiff> {
    const scope = await this.#scope(cwd);
    if (!scope) throw new NotRepository("the conversation's folder is not in a git repository");
    const { top, prefix, root } = scope;
    for (const p of oldPath === null ? [path] : [path, oldPath]) await assertInside(root, p);
    const head = await this.#run(top, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    const base = head.code === 0 ? "HEAD" : (await this.#git(top, ["hash-object", "-t", "tree", "/dev/null"])).trim();
    const specs = [prefix + path, ...(oldPath === null ? [] : [prefix + oldPath])];
    const max = GIT_FILE_DIFF_MAX_BYTES;
    const out = await this.#git(top, [...DIFF, "-M", base, "--", ...specs], max * 2 + 1);
    if (out !== "") return cutPatch(path, out, max);
    const untracked = (await this.#git(top, ["ls-files", "--others", "--exclude-standard", "-z", "--", prefix + path]))
      .split("\0")
      .includes(prefix + path);
    // Neither changed nor new as git sees it: no change, if it is there or gone; a file git could not look at (a
    // folder it may not read) is a failure, with the reason.
    if (!untracked) {
      await lstat(join(root, path)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      });
      return { path, patch: "", binary: false, truncated: false };
    }
    return newFilePatch(root, path, max);
  }

  /** `null`: not in a repository. The prefix comes from the real paths, never parsed from git's output. */
  async #scope(cwd: string): Promise<Scope | null> {
    const result = await this.#run(cwd, ["rev-parse", "--show-toplevel"]);
    if (result.code !== 0 || result.timedOut) {
      // Only git's own "not a repository" means none; anything else (a dubious owner, a timeout) is a failure.
      if (!result.timedOut && /not a git repository/i.test(result.stderr)) return null;
      const why = result.timedOut ? "timed out" : `exited with ${result.code}`;
      throw new Error(`git rev-parse ${why}: ${result.stderr.trim().slice(-500)}`);
    }
    const top = await realpath(result.stdout.replace(/\n$/, ""));
    const root = await realpath(cwd);
    const own = relative(top, root);
    if (own === ".." || own.startsWith(`..${sep}`) || isAbsolute(own)) return null;
    const prefix = own === "" ? "" : `${own.split(sep).join("/")}/`;
    return { top, prefix, root };
  }

  async #git(cwd: string, args: string[], maxOutputChars = MAX_OUTPUT_CHARS): Promise<string> {
    const result = await this.#run(cwd, args, maxOutputChars);
    if (result.code !== 0 || result.timedOut) {
      const why = result.timedOut ? "timed out" : `exited with ${result.code}`;
      throw new Error(`git ${args[0]} ${why}: ${result.stderr.trim().slice(-500)}`);
    }
    return result.stdout;
  }

  #run(cwd: string, args: string[], maxOutputBytes = MAX_OUTPUT_CHARS): Promise<RunResult> {
    return this.#supervisor.run({
      command: "git",
      // Pathspecs as literal paths: a name with `*` or `:` means only itself.
      args: ["--literal-pathspecs", "-c", "core.quotePath=false", ...args],
      label: `git ${args[0]}`,
      cwd,
      env: gitEnvironment(),
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes,
    });
  }
}

const stripPrefix = (path: string, prefix: string) => (path.startsWith(prefix) ? path.slice(prefix.length) : path);

/**
 * `path` (relative to `root`, the project folder's real path) reaches its file through folders inside `root`: a
 * folder on the way that is a symbolic link to elsewhere is refused. The file itself may be a link: git shows a link
 * as its target's name, never what it points to.
 */
async function assertInside(root: string, path: string): Promise<void> {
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
      entries.push({ path: record.slice(2), oldPath: null, status: "untracked", staged: false, unstaged: true });
    } else if (record.startsWith("1 ")) {
      // `1 XY sub mH mI mW hH hI path`
      const xy = record.slice(2, 4);
      entries.push({ path: after(record, 8), oldPath: null, status: ordinary(xy), ...sides(xy) });
    } else if (record.startsWith("2 ")) {
      // `2 XY sub mH mI mW hH hI Xscore path`, then the original path as the next record.
      const xy = record.slice(2, 4);
      const kind = record.split(" ")[8]?.startsWith("C") ? "copied" : "renamed";
      entries.push({ path: after(record, 9), oldPath: records[++i] ?? null, status: kind, ...sides(xy) });
    } else if (record.startsWith("u ")) {
      // `u XY sub m1 m2 m3 mW h1 h2 h3 path`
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
): Promise<{ lines: number | null; binary: boolean; read: number }> {
  const none = { lines: null, binary: false, read: 0 };
  // Only a count: a file that cannot be read is left uncounted (its diff says why).
  const opened = await openInside(root, path).catch(() => null);
  if (opened?.kind === "link") return { lines: 1, binary: false, read: 0 };
  if (opened?.kind !== "file") return none;
  try {
    if (opened.size > COUNT_MAX_BYTES || opened.size > budget) return none;
    const bytes = await readHead(opened.handle, opened.size);
    if (isBinary(bytes)) return { lines: null, binary: true, read: bytes.length };
    return { lines: lineCount(bytes), binary: false, read: bytes.length };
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
