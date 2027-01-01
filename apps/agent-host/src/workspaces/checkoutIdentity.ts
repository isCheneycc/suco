import { createHash } from "node:crypto";
import { lstatSync, opendirSync, readSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { opendir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inspectRegular } from "../resources/files.ts";
import type { CheckoutIdentity, FileIdentity, Workspace } from "@suco/protocol";

type Location = Pick<Workspace, "environmentId" | "path" | "kind">;
type Directory = CheckoutIdentity["root"];
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function directory(path: string): Directory {
  const realpath = realpathSync.native(path);
  const info = statSync(realpath, { bigint: true });
  if (!info.isDirectory()) throw new Error(`not a directory: ${path}`);
  return { realpath, dev: String(info.dev), ino: String(info.ino) };
}

/** A change after the tool completed invalidates the observation even at the same path.
 * Use lstat to version the link itself. Only a digest goes into the internal log. */
export function fileVersion(path: string) {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return entry
    ? hash(String(entry.dev), String(entry.ino), String(entry.ctimeNs), String(entry.size), String(entry.mode))
    : hash("absent");
}

/** Resolve dangling links and missing suffixes too. Access errors and cycles are never evidence of disjointness. */
export function physicalPath(path: string, hops = 0): string {
  if (hops > 40) throw new Error("too many symbolic links");
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return physicalPath(resolve(parent, readlinkSync(path)), hops + 1);
    }
    return join(physicalPath(parent, hops), basename(path));
  }
}

// Probe alternate spellings on the target filesystem without writing a probe file.
// The spelling of a mount point belongs to its parent volume, not the mounted one.
function probeCase(parent: string, name: string): boolean | undefined {
  const alt = name.replace(/[a-zA-Z]/, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
  if (alt === name) return undefined;
  const info = lstatSync(join(parent, name), { bigint: true });
  // Two distinct names on a case-sensitive volume can be hard links to the same file.
  // Directory link counts also include child directories, so only test other entries.
  if (!info.isDirectory() && info.nlink !== 1n) return undefined;
  const candidate = lstatSync(join(parent, alt), { bigint: true, throwIfNoEntry: false });
  if (candidate && !candidate.isDirectory() && candidate.nlink !== 1n) return undefined;
  return candidate?.dev === info.dev && candidate.ino === info.ino;
}

function caseInsensitive(root: Pick<Directory, "dev" | "realpath">): boolean {
  let path = root.realpath;
  while (dirname(path) !== path && String(statSync(dirname(path), { bigint: true }).dev) === root.dev) {
    const result = probeCase(dirname(path), basename(path));
    if (result !== undefined) return result;
    path = dirname(path);
  }
  const entries = opendirSync(path);
  try {
    for (let i = 0; i < 64; i++) {
      const entry = entries.readSync();
      if (!entry) break;
      const result = probeCase(path, entry.name);
      if (result !== undefined) return result;
    }
  } finally {
    entries.closeSync();
  }
  throw new Error(`unknown filesystem case rules at ${root.realpath}`);
}

function targetCaseInsensitive(full: string, cache: Map<string, boolean>, devCache?: Map<string, boolean>): boolean {
  let parent = dirname(full);
  for (;;) {
    const known = cache.get(parent);
    if (known !== undefined) return known;
    const info = statSync(parent, { bigint: true, throwIfNoEntry: false });
    if (info) {
      if (!info.isDirectory()) throw new Error(`not a directory: ${parent}`);
      const dev = String(info.dev);
      const byDev = devCache?.get(dev);
      const fold = byDev !== undefined ? byDev : caseInsensitive({ realpath: parent, dev });
      devCache?.set(dev, fold);
      cache.set(parent, fold);
      return fold;
    }
    if (dirname(parent) === parent) throw new Error(`missing volume for ${full}`);
    parent = dirname(parent);
  }
}

function normalize(path: string, fold: boolean) {
  // macOS volumes preserve different spellings of canonically equivalent names.
  const name = process.platform === "darwin" ? path.normalize("NFC") : path;
  return fold ? name.toLowerCase() : name;
}

export function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

// Git files and commondir hold one path. Never block a Host request on a special file or unbounded read.
function metadata(path: string) {
  return inspectRegular(path, (fd, info) => {
    if (info.size > 65536n) throw new Error("checkout metadata too large");
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error("truncated checkout metadata");
      offset += count;
    }
    return bytes.toString("utf8").replace(/[\r\n]+$/, "");
  });
}
export function resolveCheckout(workspace: Location): CheckoutIdentity {
  const { environmentId } = workspace;
  const workspaceRoot = directory(workspace.path);
  let top = workspaceRoot.realpath;
  for (;;) {
    const marker = join(top, ".git");
    const entry = lstatSync(marker, { throwIfNoEntry: false });
    if (entry) {
      // Git's gitfile is relative to the directory holding it. Linked worktrees each have
      // their own gitfile and gitDir, while commondir names the shared object/ref store.
      let path = marker;
      if (entry.isFile()) {
        const line = metadata(marker);
        if (!line.startsWith("gitdir: ")) throw new Error(`invalid gitfile: ${marker}`);
        path = resolve(top, line.slice(8));
      } else if (!entry.isDirectory()) throw new Error(`invalid git directory: ${marker}`);
      const gitDir = directory(path);
      const common = join(gitDir.realpath, "commondir");
      const gitCommonDir = lstatSync(common, { throwIfNoEntry: false })
        ? directory(resolve(gitDir.realpath, metadata(common)))
        : gitDir;
      if (workspace.kind === "scratch" && (!contains(top, gitDir.realpath) || !contains(top, gitCommonDir.realpath)))
        break;
      if (
        !statSync(join(gitDir.realpath, "HEAD"), { throwIfNoEntry: false })?.isFile() ||
        !statSync(join(gitCommonDir.realpath, "objects"), { throwIfNoEntry: false })?.isDirectory()
      )
        throw new Error(`incomplete git directory: ${marker}`);
      const root = directory(top);
      return {
        kind: "git",
        environmentId,
        root,
        workspaceRoot,
        gitDir,
        gitCommonDir,
        checkoutId: hash(environmentId, "git", gitDir, root),
        subtreePrefix: normalize(relative(top, workspaceRoot.realpath).split(sep).join("/"), caseInsensitive(root)),
      };
    }
    if (workspace.kind === "scratch" || dirname(top) === top) break;
    top = dirname(top);
  }
  return {
    kind: "directory",
    environmentId,
    root: workspaceRoot,
    workspaceRoot,
    subtreePrefix: "",
    checkoutId: hash(environmentId, "directory", workspaceRoot),
  };
}

/** The identity of a plain directory changes with every subfolder. Check the intervening
 * boundaries directly, including gitfiles, invalid markers and repositories inside scratch. */
export function inWorkspaceCheckout(root: string, real: string) {
  if (!contains(root, real) || root === real) return false;
  for (let dir = dirname(real); dir !== root; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return false;
  }
  return true;
}

/** Checkout identity survives branch switches. Execution in a managed checkout does not. */
export function assertManagedCheckout(w: Workspace) {
  const id = resolveCheckout(w);
  if (
    !w.managed ||
    w.deliveryState === "removed" ||
    !w.branch ||
    id.kind !== "git" ||
    id.checkoutId !== w.checkoutId ||
    id.root.realpath !== w.path ||
    id.gitDir.realpath !== join(id.gitCommonDir.realpath, "worktrees", w.id)
  )
    throw new Error("managed checkout or branch changed");
  let head: string;
  let rawGitdir: string;
  try {
    head = metadata(join(id.gitDir.realpath, "HEAD"));
    rawGitdir = metadata(join(id.gitDir.realpath, "gitdir"));
  } catch {
    throw new Error("managed checkout or branch changed");
  }
  if (
    head !== "ref: refs/heads/" + w.branch ||
    !rawGitdir ||
    resolve(id.gitDir.realpath, rawGitdir) !== join(w.path, ".git")
  )
    throw new Error("managed checkout or branch changed");
  return id;
}

function resolvePhysicalCached(resolvedPath: string, parentReal: Map<string, string>): string {
  const parent = dirname(resolvedPath);
  if (parent === resolvedPath) return physicalPath(resolvedPath);
  const leafInfo = lstatSync(resolvedPath, { throwIfNoEntry: false });
  if (leafInfo?.isSymbolicLink()) return physicalPath(resolvedPath);
  let realParent = parentReal.get(parent);
  if (realParent === undefined) {
    try {
      realParent = realpathSync.native(parent);
      parentReal.set(parent, realParent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return physicalPath(resolvedPath);
      throw error;
    }
  }
  return join(realParent, basename(resolvedPath));
}

function computeFileKey(
  identity: CheckoutIdentity,
  path: string,
  caseRules: Map<string, boolean>,
  devCaseRules: Map<string, boolean>,
  parentReal: Map<string, string>,
): FileIdentity {
  const { environmentId, checkoutId, root, workspaceRoot } = identity;
  const full = resolvePhysicalCached(resolve(workspaceRoot.realpath, path), parentReal);
  const fold = targetCaseInsensitive(full, caseRules, devCaseRules);
  const canonical = normalize(full, fold);
  return {
    fileKey: hash(environmentId, checkoutId, normalize(relative(root.realpath, full).split(sep).join("/"), fold)),
    physicalKey: hash(environmentId, canonical),
  };
}

/** Use checkout-relative keys normally. Real paths also meet across nested repositories,
 * non-Git roots, and links into a different checkout. Keep both opaque on the wire. */
export function fileKeys(identity: CheckoutIdentity, paths: readonly string[]): FileIdentity[] {
  const caseRules = new Map<string, boolean>();
  const devCaseRules = new Map<string, boolean>();
  const parentReal = new Map<string, string>();
  return paths.map((path) => computeFileKey(identity, path, caseRules, devCaseRules, parentReal));
}

/**
 * Batch-safe variant of `fileKeys`: shares volume case-rule and parent realpath caches across the batch
 * while isolating per-file errors (such as ELOOP or EACCES) as `null`.
 */
export function tryFileKeys(identity: CheckoutIdentity, paths: readonly string[]): (FileIdentity | null)[] {
  const caseRules = new Map<string, boolean>();
  const devCaseRules = new Map<string, boolean>();
  const parentReal = new Map<string, string>();
  return paths.map((path) => {
    try {
      return computeFileKey(identity, path, caseRules, devCaseRules, parentReal);
    } catch {
      return null;
    }
  });
}

export function overlap(a: CheckoutIdentity, b: CheckoutIdentity): boolean {
  if (a.environmentId !== b.environmentId) return false;
  const left = a.workspaceRoot;
  const right = b.workspaceRoot;
  if (left.dev === right.dev && left.ino === right.ino) return true;
  if (a.checkoutId === b.checkoutId)
    return contains(a.subtreePrefix, b.subtreePrefix) || contains(b.subtreePrefix, a.subtreePrefix);
  // An outer checkout can include another repository. Never equate siblings by gitCommonDir.
  return contains(left.realpath, right.realpath) || contains(right.realpath, left.realpath);
}

/** A running turn can write through links anywhere below its cwd, including untracked and ignored
 * folders. Restores themselves reject symlink ancestors, so only walk the writer's side. Never
 * infer isolation from an unreadable tree, a cyclic link, or an exhausted traversal budget. */
export async function writerOverlaps(writer: CheckoutIdentity, target: CheckoutIdentity): Promise<boolean> {
  if (writer.environmentId !== target.environmentId) return false;
  if (overlap(writer, target)) return true;
  const root = target.workspaceRoot.realpath;
  const pending = [writer.workspaceRoot.realpath];
  const visited = new Set<string>();
  let remaining = 500_000;
  try {
    while (pending.length) {
      const dir = pending.pop()!;
      if (visited.has(dir)) continue;
      visited.add(dir);
      const entries = await opendir(dir, { bufferSize: 256 });
      for await (const entry of entries) {
        if (--remaining < 0) return true;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) pending.push(path);
        if (!entry.isSymbolicLink()) continue;
        const dest = physicalPath(path);
        if (contains(root, dest) || contains(dest, root)) return true;
        const info = await stat(dest).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (info?.isDirectory()) pending.push(dest);
      }
    }
    return false;
  } catch {
    return true;
  }
}
