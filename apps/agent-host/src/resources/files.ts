import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  readSync,
  readdirSync,
  writeFileSync,
  lstatSync,
  renameSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { ATTACHMENT_MAX_BYTES, type LocalResourceFile, type ManifestEntry } from "@suco/protocol";
/** Images the providers take as images (both read PNG, JPEG, GIF and WebP). */
const IMAGE_SIGNATURES: { mime: string; test: (b: Uint8Array) => boolean }[] = [
  { mime: "image/png", test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { mime: "image/jpeg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/gif", test: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  {
    mime: "image/webp",
    test: (b) =>
      String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP",
  },
];
/** Larger images go as files: Claude refuses images above 5 MB. */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

export const MIME_BY_EXTENSION: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".pdf": "application/pdf",
  ".html": "text/html",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".zip": "application/zip",
};

/** A file name that is safe as one path part: no folders, no control characters, not empty, at most 255 chars. */
export function safeName(name: string): string {
  const visible = [...basename(name.replaceAll("\\", "/"))].filter((c) => c >= " " && c !== "\u007f").join("");
  const cleaned = visible.trim();
  const usable = cleaned === "" || cleaned === "." || cleaned === ".." ? "attachment" : cleaned;
  return [...usable].slice(0, 255).join("");
}

export class AttachmentTooLarge extends Error {}
export class AttachmentIsFolder extends Error {}
export class ResourceIntegrityError extends Error {}
export class MissingArtifactPath extends Error {}
export const digestOf = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const imageMime = (bytes: Uint8Array) => IMAGE_SIGNATURES.find((s) => s.test(bytes))?.mime;
export const contentType = (bytes: Uint8Array, claim: string) =>
  imageMime(bytes) ??
  (!claim || IMAGE_SIGNATURES.some((s) => s.mime === claim) ? "application/octet-stream" : claim.slice(0, 200));

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs;
}
export function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !rel.startsWith(sep);
}

// A live changes row has no pinned bytes. Check the same descriptor without reading or size-limiting the file.
export function inspectRegular<T>(
  path: string,
  inspect: (fd: number, info: BigIntStats, real: string) => T,
  guard?: (real: string) => void,
): T {
  const before = lstatSync(path, { bigint: true });
  if (before.isDirectory()) throw new AttachmentIsFolder(path + " is a folder");
  if (!before.isFile() || before.nlink !== 1n) throw new ResourceIntegrityError("not a regular, unlinked file");
  const real = realpathSync.native(path);
  guard?.(real);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || !same(before, info)) throw new ResourceIntegrityError("file changed while opening");
    const result = inspect(fd, info, real);
    if (
      !same(info, fstatSync(fd, { bigint: true })) ||
      !same(info, lstatSync(path, { bigint: true })) ||
      real !== realpathSync.native(path)
    )
      throw new ResourceIntegrityError("file changed while reading");
    return result;
  } finally {
    closeSync(fd);
  }
}

export function readRegular(
  path: string,
  expected?: { size: number; digest: string; readOnly?: boolean; evidence?: LocalResourceFile[] },
  guard?: (real: string) => void,
) {
  return inspectRegular(
    path,
    (fd, info, real) => {
      if (expected?.readOnly && info.mode & 0o222n) throw new ResourceIntegrityError("writable resource copy");
      if (info.size > ATTACHMENT_MAX_BYTES)
        throw new AttachmentTooLarge("file exceeds " + ATTACHMENT_MAX_BYTES + " bytes");
      if (expected && info.size !== BigInt(expected.size)) throw new ResourceIntegrityError("resource size mismatch");
      const buffer = Buffer.alloc(Number(info.size) + 1);
      let n = 0;
      while (n < buffer.length) {
        const count = readSync(fd, buffer, n, buffer.length - n, n);
        if (!count) break;
        n += count;
      }
      if (n !== Number(info.size)) throw new ResourceIntegrityError("file changed while reading");
      const bytes = buffer.subarray(0, n);
      if (expected && digestOf(bytes) !== expected.digest) throw new ResourceIntegrityError("resource digest mismatch");
      expected?.evidence?.push({
        path: real,
        dev: String(info.dev),
        ino: String(info.ino),
        digest: expected.digest,
        readOnly: !!expected.readOnly,
      });
      return bytes;
    },
    guard,
  );
}

// Validate each managed parent, including on reads. Never follow a replacement symlink into another tree.
export function managed(root: string, ...parts: string[]) {
  const target = join(root, ...parts);
  if (!inside(root, target) || target === root) throw new ResourceIntegrityError("outside resource store");
  let dir = root;
  for (const part of ["", ...relative(root, dirname(target)).split(sep).filter(Boolean)]) {
    dir = join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new ResourceIntegrityError("unsafe resource directory");
    if (!stat) mkdirSync(dir, { mode: 0o700 });
  }
  return target;
}
export function publish(path: string, bytes: Uint8Array, digest: string) {
  const expected = { digest, size: bytes.byteLength };
  if (lstatSync(path, { throwIfNoEntry: false })) {
    readRegular(path, expected);
    return;
  }
  const part = join(dirname(path), randomUUID() + ".part");
  try {
    writeFileSync(part, bytes, { flag: "wx", mode: 0o400 });
    readRegular(part, expected);
    // Synchronous on the single writer. No interval where a crash can strand two links to the same blob.
    renameSync(part, path);
  } finally {
    if (lstatSync(part, { throwIfNoEntry: false })) unlinkSync(part);
  }
}

// A model can follow paths relative to the entry. Check every file, and refuse all extra paths and links.
export function verifyTree(dir: string, entries: readonly ManifestEntry[], evidence?: LocalResourceFile[]) {
  const files = new Map(entries.map((entry) => [entry.path, entry]));
  const folders = new Set<string>();
  for (const { path } of entries) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1))
      folders.add(path.slice(0, slash));
  }
  const visit = (folder: string, prefix: string) => {
    if (!lstatSync(folder).isDirectory()) throw new ResourceIntegrityError("unsafe artifact directory");
    for (const name of readdirSync(folder)) {
      const key = prefix + name.normalize("NFC");
      // Enumeration may decompose names. Open exactly the manifest spelling the provider will receive.
      if (folders.delete(key)) visit(join(dir, key), key + "/");
      else {
        const entry = files.get(key);
        if (!entry) throw new ResourceIntegrityError("unexpected artifact path");
        readRegular(join(dir, entry.path), {
          size: entry.size,
          digest: entry.blobDigest,
          readOnly: !!evidence,
          evidence,
        });
        files.delete(key);
      }
    }
  };
  visit(dir, "");
  if (files.size || folders.size) throw new MissingArtifactPath("missing artifact path");
}
