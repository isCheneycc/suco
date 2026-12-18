import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

const MAX_EXPANDED = 768 * 1024 * 1024;

export function safeEntry(path: string) {
  return (
    path.length <= 1024 &&
    !/[\\:\p{Cc}]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

function octal(header: Buffer, offset: number, length: number) {
  const text = header
    .toString("latin1", offset, offset + length)
    .replace(/[\0 ]+$/, "")
    .trim();
  if (!/^[0-7]+$/.test(text)) throw new Error("Invalid tar number");
  return parseInt(text, 8);
}

// Inspect and extract with the same parser. No shell, links, devices, extended
// path overrides or second interpretation by a platform-specific tar utility.
async function inspect(file: FileHandle, signal: AbortSignal) {
  const { size } = await file.stat();
  const header = Buffer.alloc(512);
  const entries = [];
  const names = new Set<string>();
  let offset = 0;
  while (offset + 512 <= size) {
    signal.throwIfAborted();
    const read = await file.read(header, 0, 512, offset);
    if (read.bytesRead !== 512) break;
    if (header.every((x) => x === 0)) return entries;
    const sum = octal(header, 148, 8);
    header.fill(32, 148, 156);
    if (header.reduce((n, v) => n + v, 0) !== sum) throw new Error("Invalid tar checksum");
    const field = (start: number, length: number) =>
      new TextDecoder("utf8", { fatal: true }).decode(header.subarray(start, start + length)).split("\0")[0]!;
    const prefix = field(345, 155);
    const type = header[156];
    const directory = type === 53;
    const path = (prefix ? prefix + "/" : "") + field(0, 100).replace(/\/$/, "");
    const length = octal(header, 124, 12);
    if (
      !safeEntry(path) ||
      names.has(path) ||
      names.size >= 10000 ||
      (!directory && type !== 48 && type !== 0) ||
      (directory && length !== 0)
    )
      throw new Error("Unsafe tar entry: " + path);
    names.add(path);
    offset += 512;
    entries.push({ path, directory, length, offset, mode: octal(header, 100, 8) & 0o111 ? 0o700 : 0o600 });
    offset += Math.ceil(length / 512) * 512;
  }
  throw new Error("Truncated tar archive");
}

export async function unpack(archive: string, directory: string, signal: AbortSignal) {
  const tar = archive + ".tar";
  try {
    await pipeline(
      createReadStream(archive),
      createGunzip(),
      async function* (chunks) {
        let total = 0;
        for await (const chunk of chunks) {
          total += chunk.length;
          if (total > MAX_EXPANDED) throw new Error("Expanded archive exceeds limit");
          yield chunk;
        }
      },
      createWriteStream(tar, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    const file = await open(tar, "r");
    const entries = await inspect(file, signal).finally(() => file.close());
    for (const entry of entries) {
      signal.throwIfAborted();
      const target = join(directory, entry.path);
      await mkdir(entry.directory ? target : dirname(target), { recursive: true, mode: 0o700 });
      if (entry.directory) continue;
      if (!entry.length) {
        await (await open(target, "wx", entry.mode)).close();
        continue;
      }
      await pipeline(
        createReadStream(tar, { start: entry.offset, end: entry.offset + entry.length - 1 }),
        createWriteStream(target, { flags: "wx", mode: entry.mode }),
        { signal },
      );
    }
  } finally {
    await unlink(tar).catch(() => {});
  }
}
