import { lstatSync, readSync, readdirSync, realpathSync, type BigIntStats } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { projectRelativePath, FILE_PREVIEW_BYTES, ResourcePath, type RpcResult, type Workspace } from "@suco/protocol";
import { checkoutRoot } from "../git/checkout.ts";
import {
  digestOf,
  inspectRegular,
  readRegular,
  MIME_BY_EXTENSION,
  ResourceIntegrityError,
} from "../resources/files.ts";
import { insideCaseAware } from "../resources/sessionDrafts.ts";
import { inWorkspaceCheckout, resolveCheckout, physicalPath, fileVersion } from "../workspaces/checkoutIdentity.ts";
import { normalizeDarwinPath } from "./resolveFile.ts";

const mimes: Record<string, string> = {
  ...MIME_BY_EXTENSION,
  ".markdown": "text/markdown",
  ".tsv": "text/tab-separated-values",
  ".ts": "text/typescript",
  ".js": "text/javascript",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
function metadata(path: string, info: BigIntStats) {
  return {
    size: Number(info.size),
    mime: mimes[extname(path).toLowerCase()] ?? "application/octet-stream",
    revision: digestOf([info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":")),
  };
}
function refuse(): never {
  throw new ResourceIntegrityError("workspace path changed or is unsafe");
}

function readPreview(path: string, fd: number, info: BigIntStats, ifRevision?: string): RpcResult<"files.read"> {
  const meta = metadata(path, info);
  if (ifRevision === meta.revision) return { notModified: true };
  const buffer = Buffer.alloc(Math.min(meta.size, FILE_PREVIEW_BYTES) + 1);
  let n = 0;
  while (n < buffer.length) {
    const count = readSync(fd, buffer, n, buffer.length - n, n);
    if (!count) break;
    n += count;
  }
  if (n !== Math.min(meta.size, buffer.length)) refuse();
  return { ...meta, ...decodePreview(buffer.subarray(0, n), meta.size) };
}

export function decodePreview(buffer: Buffer, size: number) {
  const n = buffer.length;
  const truncated = n > FILE_PREVIEW_BYTES;
  if (!buffer.subarray(0, Math.min(n, 8192)).includes(0)) {
    try {
      // Streaming drops an incomplete trailing scalar only at the preview boundary.
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const text = decoder.decode(buffer.subarray(0, Math.min(n, FILE_PREVIEW_BYTES)), { stream: truncated });
      if (truncated) decoder.decode(buffer.subarray(FILE_PREVIEW_BYTES, n), { stream: n < size });
      return { binary: false as const, text, truncated };
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  return { binary: true as const };
}

// Workspace ids are stable across RPCs. Local and scratch bindings have no persisted checkoutId.
// Remember the physical directory for the lifetime of the Host, including non-Git subdirectories.
export class WorkspaceFileAccess {
  readonly #protectedRoots: readonly string[];
  constructor(resources?: string, extraProtectedRoots: readonly string[] = []) {
    this.#protectedRoots = [resources, ...extraProtectedRoots].filter((r): r is string => Boolean(r));
  }
  readonly #roots = new Map<string, string>();
  #key(w: Workspace) {
    return JSON.stringify([w.environmentId, w.id, w.version, w.createdAt]);
  }
  // Capture already-existing roots at Host startup and immediately after workspace creation.
  // Scratch directories can be materialized lazily. Unavailable roots still fail closed on access.
  observe(w: Workspace) {
    if (w.deliveryState === "removed") return;
    const key = this.#key(w);
    if (this.#roots.has(key)) return;
    try {
      const info = lstatSync(w.path, { bigint: true });
      if (info.isDirectory()) this.#roots.set(key, [info.dev, info.ino].join(":"));
    } catch {
      /* The request checks again and reports the original filesystem error. */
    }
  }
  bind(w: Workspace) {
    // macOS exposes the system temporary directory via /var -> /private/var.
    const canonical = process.platform === "darwin" ? w.path.replace(/^\/(var|tmp)\//, "/private/$1/") : w.path;
    if (w.deliveryState === "removed" || realpathSync.native(w.path) !== canonical) refuse();
    const checkout = resolveCheckout(w);
    const root = checkout.workspaceRoot;
    if (root.realpath !== canonical || (w.checkoutId !== null && w.checkoutId !== checkout.checkoutId)) refuse();
    if (checkout.kind === "git") checkoutRoot(checkout);
    const key = this.#key(w);
    const identity = [root.dev, root.ino].join(":");
    const original = this.#roots.get(key);
    if (original && original !== identity) refuse();
    this.#roots.set(key, identity);
    // The data directory (resources or session drafts) can sit inside a project. Never let a
    // workspace grant substitute for ownership checks on managed resources or session drafts.
    // Re-resolve protected roots on every bind() so lazily created directories stay protected.
    const managedRoots = this.#protectedRoots.map((r) => normalizeDarwinPath(physicalPath(r)));
    const outsideStore = (absolute: string) => {
      const normalized = normalizeDarwinPath(absolute);
      return !managedRoots.some((managedRoot) => insideCaseAware(managedRoot, normalized));
    };
    if (!outsideStore(root.realpath)) refuse();
    // A directory's own .git marker matters too, including for stat and listing its parent.
    function visible(absolute: string, directory: boolean) {
      return (
        outsideStore(absolute) &&
        (!directory ||
          (outsideStore(realpathSync.native(absolute)) &&
            !lstatSync(join(absolute, ".git"), { throwIfNoEntry: false })))
      );
    }
    function allowed(path: string) {
      if (!projectRelativePath(path)) return false;
      const absolute = join(root.realpath, path);
      if (!inWorkspaceCheckout(root.realpath, absolute)) return false;
      const info = lstatSync(absolute, { throwIfNoEntry: false });
      if (!visible(absolute, !!info?.isDirectory())) return false;
      // String paths from the index or Git can outlive the directory they named.
      for (let parent = dirname(absolute); parent !== root.realpath; parent = dirname(parent)) {
        const entry = lstatSync(parent, { throwIfNoEntry: false });
        if (entry && (!entry.isDirectory() || !outsideStore(realpathSync.native(parent)))) return false;
      }
      return true;
    }
    // Track every component from `/` to target. Adjacent ctime changes detect a
    // move/restore with the same inode while ignoring single-level sibling churn.
    function pathGuard(dir: string) {
      const paths: string[] = [];
      for (let p = dirname(root.realpath); p !== root.realpath; p = dirname(p)) {
        paths.push(p);
        if (dirname(p) === p) break;
      }
      paths.reverse();
      let absolute = root.realpath;
      for (const part of ["", ...(dir ? dir.split("/") : [])]) {
        absolute = join(absolute, part);
        paths.push(absolute);
      }
      const rootIdx = paths.indexOf(root.realpath);
      const before = paths.map((path, i) => {
        const info = lstatSync(path, { bigint: true });
        if (
          !info.isDirectory() ||
          (i === rootIdx && (String(info.dev) !== root.dev || String(info.ino) !== root.ino))
        ) {
          refuse();
        }
        if (i > rootIdx && !visible(path, true)) refuse();
        return { path, dev: info.dev, ino: info.ino, ctimeNs: info.ctimeNs };
      });
      if (realpathSync.native(absolute) !== absolute) refuse();
      return {
        target: absolute,
        unchanged() {
          let prevChanged = false;
          for (let i = 0; i < before.length; i++) {
            const prev = before[i]!;
            const info = lstatSync(prev.path, { bigint: true, throwIfNoEntry: false });
            if (!info || !info.isDirectory() || info.dev !== prev.dev || info.ino !== prev.ino) return false;
            if (i > rootIdx && !visible(prev.path, true)) return false;
            const changed = info.ctimeNs !== prev.ctimeNs;
            if (prevChanged && changed) return false;
            prevChanged = changed;
          }
          try {
            return realpathSync.native(absolute) === absolute;
          } catch {
            return false;
          }
        },
      };
    }
    function checked<T>(dir: string, read: (absolute: string) => T): T {
      const guard = pathGuard(dir);
      const result = read(guard.target);
      if (!guard.unchanged()) refuse();
      return result;
    }
    function leaf<T>(path: string, read: (absolute: string, info: BigIntStats) => T) {
      ResourcePath.parse(path);
      try {
        return checked(dirname(path) === "." ? "" : dirname(path), (parent) => {
          const absolute = join(parent, basename(path));
          const info = lstatSync(absolute, { bigint: true });
          if (!visible(absolute, info.isDirectory())) refuse();
          const result = read(absolute, info);
          if (metadata(path, info).revision !== metadata(path, lstatSync(absolute, { bigint: true })).revision)
            refuse();
          return result;
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return null;
      }
    }
    return {
      checkout,
      guardRoot: () => pathGuard(""),
      // File listing cache freshness: reflects binding, checkout, and root directory entries
      // without letting unrelated sibling churn in ancestor directories bust the cache.
      listingVersion: () => digestOf(JSON.stringify([key, identity, checkout.checkoutId, fileVersion(root.realpath)])),
      allowed,
      resolveRegular(candidatePath: string): { repoPath: string; absolutePath: string } | null {
        const normalized = candidatePath.normalize("NFC");
        if (!ResourcePath.safeParse(normalized).success) return null;
        const parts = normalized.split("/");
        let current = root.realpath;
        try {
          for (let i = 0; i < parts.length - 1; i++) {
            const next = join(current, parts[i]!);
            const info = lstatSync(next, { bigint: true, throwIfNoEntry: false });
            if (!info || !info.isDirectory() || !visible(next, true)) return null;
            const real = realpathSync.native(next);
            if (dirname(real) !== current || !visible(real, true)) return null;
            current = real;
          }
          const leafCandidate = join(current, parts[parts.length - 1]!);
          const info = lstatSync(leafCandidate, { bigint: true, throwIfNoEntry: false });
          if (!info || !info.isFile() || info.nlink !== 1n) return null;
          const real = realpathSync.native(leafCandidate);
          if (dirname(real) !== current || !visible(real, false) || !inWorkspaceCheckout(root.realpath, real)) {
            return null;
          }
          const repoPath = relative(root.realpath, real).split(sep).join("/");
          if (
            !ResourcePath.safeParse(repoPath).success ||
            join(root.realpath, repoPath) !== real ||
            !allowed(repoPath)
          ) {
            return null;
          }
          const s = this.stat(repoPath);
          if (!s.exists || s.kind !== "file") return null;
          return { repoPath, absolutePath: real };
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") return null;
          throw error;
        }
      },
      context: () =>
        checked("", () => ({
          workspaceId: w.id,
          environmentId: w.environmentId,
          checkoutId: checkout.checkoutId,
          name: basename(w.path) || w.path,
          git: checkout.kind === "git",
        })),
      listDir(dir: string, cursor = 0, limit = 256): RpcResult<"files.listDir"> {
        if (dir) ResourcePath.parse(dir);
        return checked(dir, (absolute) => {
          const sorted = readdirSync(absolute, { withFileTypes: true }).toSorted(
            (a, b) =>
              Number(b.isDirectory()) - Number(a.isDirectory()) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
          );
          const entries = [];
          let index = cursor;
          while (index < sorted.length && entries.length < limit) {
            const raw = sorted[index++]!.name;
            const name = process.platform === "darwin" ? raw.normalize("NFC") : raw;
            const path = dir ? dir + "/" + name : name;
            if (!ResourcePath.safeParse(path).success) continue;
            const child = join(absolute, raw);
            const info = lstatSync(child, { bigint: true });
            try {
              if (!visible(child, info.isDirectory())) continue;
            } catch (error) {
              // An inaccessible child cannot be checked for a nested checkout.
              // Omit it here. Direct requests still report the permission error.
              const code = (error as NodeJS.ErrnoException).code;
              if (code === "EACCES" || code === "EPERM") continue;
              throw error;
            }
            entries.push({
              name,
              path,
              directory: info.isDirectory(),
              symlink: info.isSymbolicLink(),
              size: Number(info.size),
            });
          }
          return { entries, cursor: index < sorted.length ? index : null };
        });
      },
      preview(path: string, revision: string) {
        const stat = this.stat(path);
        if (!stat.exists || stat.kind !== "file" || stat.revision !== revision) refuse();
        return {
          name: basename(path),
          size: stat.size,
          mime: stat.mime,
          read(start: number, length: number) {
            const bytes = leaf(path, (absolute) =>
              inspectRegular(
                absolute,
                (fd, info) => {
                  if (metadata(path, info).revision !== revision) refuse();
                  return readBlock(fd, start, length);
                },
                (real) => {
                  if (real !== absolute) refuse();
                },
              ),
            );
            if (!bytes) refuse();
            return bytes;
          },
        };
      },
      download(path: string, revision: string) {
        const bytes = leaf(path, (absolute, info) => {
          if (metadata(absolute, info).revision !== revision) refuse();
          return readRegular(absolute, undefined, (real) => {
            if (real !== absolute) refuse();
          });
        });
        if (!bytes) refuse();
        return bytes;
      },
      stat(path: string): RpcResult<"files.stat"> {
        return (
          leaf(path, (absolute, info) => ({
            exists: true as const,
            ...metadata(absolute, info),
            kind: info.isFile()
              ? ("file" as const)
              : info.isDirectory()
                ? ("directory" as const)
                : info.isSymbolicLink()
                  ? ("symlink" as const)
                  : ("other" as const),
          })) ?? { exists: false }
        );
      },
      read(path: string, ifRevision?: string): RpcResult<"files.read"> {
        return (
          leaf(path, (absolute) =>
            inspectRegular(
              absolute,
              (fd, info) => readPreview(path, fd, info, ifRevision),
              (real) => {
                if (real !== absolute) refuse();
              },
            ),
          ) ?? { missing: true }
        );
      },
    };
  }
}

export function readBlock(fd: number, start: number, length: number) {
  const out = Buffer.alloc(length);
  let used = 0;
  while (used < length) {
    const count = readSync(fd, out, used, length - used, start + used);
    if (!count) refuse();
    used += count;
  }
  return out;
}
