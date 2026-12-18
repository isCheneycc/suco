import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { unpack } from "./archive.ts";
import type { DistributionDriver, DriverContext, ReleaseInfo, StagedEntry } from "./contract.ts";

const MAX_DOWNLOAD = 256 * 1024 * 1024;
const stable = z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/);

async function response(url: string, signal: AbortSignal, max: number) {
  if (new URL(url).protocol !== "https:") throw new Error("HTTPS required");
  const res = await fetch(url, { redirect: "error", signal });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > max) {
    await res.body?.cancel();
    throw new Error(url + " HTTP " + res.status + " (invalid response or size)");
  }
  return res;
}

async function metadata(url: string, signal: AbortSignal): Promise<unknown> {
  const max = 1024 * 1024;
  const res = await response(url, AbortSignal.any([signal, AbortSignal.timeout(15000)]), max);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body!) {
    size += chunk.length;
    if (size > max) throw new Error("Metadata exceeds limit: " + url);
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

abstract class ArchiveDriver implements DistributionDriver {
  abstract checkLatest(signal: AbortSignal): Promise<ReleaseInfo>;
  abstract allowed(url: string, version: string): boolean;
  async stage(release: ReleaseInfo, directory: string, { signal, progress }: DriverContext) {
    if (!this.allowed(release.url, release.version)) throw new Error("Unexpected artifact URL");
    const archive = join(directory, ".download");
    const hash = createHash("sha512");
    progress({ phase: "download", bytes: 0 });
    const res = await response(release.url, signal, MAX_DOWNLOAD);
    const total = Number(res.headers.get("content-length")) || undefined;
    let bytes = 0,
      last = 0;
    await pipeline(
      res.body!,
      async function* (chunks) {
        for await (const chunk of chunks) {
          bytes += chunk.length;
          if (bytes > MAX_DOWNLOAD) throw new Error("Runtime download exceeds limit");
          hash.update(chunk);
          if (Date.now() - last >= 200) {
            last = Date.now();
            progress({ phase: "download", bytes, total });
          }
          yield chunk;
        }
      },
      createWriteStream(archive, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    if (hash.digest("hex") !== release.sha512) throw new Error("SHA-512 mismatch: " + release.url);
    progress({ phase: "extract" });
    await unpack(archive, directory, signal);
    await unlink(archive);
    return release.entry;
  }
}

export class ArchiveManifestDriver extends ArchiveDriver {
  readonly #manifest: string;
  readonly #url: RegExp;
  readonly #entry: StagedEntry;
  constructor(manifest: string, url: RegExp, entry: StagedEntry) {
    super();
    this.#manifest = manifest;
    this.#url = url;
    this.#entry = entry;
  }
  allowed(url: string, version: string) {
    return this.#url.exec(url)?.[1] === version;
  }
  async checkLatest(signal: AbortSignal) {
    const release = z
      .object({ version: stable, url: z.string(), sha512: z.string().regex(/^[a-f0-9]{128}$/) })
      .parse(await metadata(this.#manifest, signal));
    if (!this.allowed(release.url, release.version)) throw new Error("Unexpected manifest artifact URL");
    return { ...release, entry: this.#entry };
  }
}

/** Platform aliases and self-contained JS packages. No lifecycle scripts, npm, or PATH Node. */
export class NpmPackageDriver extends ArchiveDriver {
  readonly #name: string;
  readonly #entry: StagedEntry;
  readonly #platform?: string;
  constructor(name: string, entry: StagedEntry, platform?: string) {
    super();
    this.#name = name;
    this.#entry = entry;
    this.#platform = platform;
  }
  allowed(url: string, version: string) {
    const filename = this.#name.split("/").at(-1);
    return (
      url ===
      "https://registry.npmjs.org/" +
        this.#name +
        "/-/" +
        filename +
        "-" +
        version +
        (this.#platform ? "-" + this.#platform : "") +
        ".tgz"
    );
  }
  async checkLatest(signal: AbortSignal) {
    const base = "https://registry.npmjs.org/" + this.#name + "/";
    const latest = await metadata(base + "latest", signal);
    const { version, optionalDependencies } = z
      .object({ version: stable, optionalDependencies: z.record(z.string(), z.string()).optional() })
      .parse(latest);
    let artifact = latest;
    let target = version;
    if (this.#platform) {
      target += "-" + this.#platform;
      if (optionalDependencies?.[this.#name + "-" + this.#platform] !== "npm:" + this.#name + "@" + target)
        throw new Error("Missing platform package: " + target);
      artifact = await metadata(base + target, signal);
    }
    const { dist } = z
      .object({
        name: z.literal(this.#name),
        version: z.literal(target),
        dist: z.object({ tarball: z.string(), integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/) }),
      })
      .parse(artifact);
    if (!this.allowed(dist.tarball, version)) throw new Error("Unexpected npm artifact URL");
    return {
      version,
      url: dist.tarball,
      sha512: Buffer.from(dist.integrity.slice(7), "base64").toString("hex"),
      entry: this.#entry,
    };
  }
}
