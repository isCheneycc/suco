import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { safeEntry } from "./archive.ts";
import type { RuntimeLaunchSpec, StagedEntry } from "./contract.ts";

const manifest = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  sha512: z.string().regex(/^[a-f0-9]{128}$/),
  entry: z.object({ path: z.string().refine(safeEntry), kind: z.enum(["node", "native"]) }),
  installedAt: z.number(),
});
export type Release = z.infer<typeof manifest>;
const id = (release: Release) => release.version + "-" + release.sha512.slice(0, 20);
type Pointer = "active" | "previous";
const releaseName = z.string().regex(/^\d+\.\d+\.\d+-[a-f0-9]{20}$/);
const pointers = z.object({ active: releaseName, previous: releaseName.nullable() });
const marker = ".install-complete.json";

export function launchAt(dir: string, entry: StagedEntry, version: string): RuntimeLaunchSpec {
  if (!safeEntry(entry.path)) throw new Error("Invalid runtime entry");
  const displayPath = join(dir, entry.path);
  const js = entry.kind === "node";
  return {
    command: js ? process.execPath : displayPath,
    argsPrefix: js ? [displayPath] : [],
    source: "managed",
    displayPath,
    managedVersion: version,
  };
}

export class RuntimeStore {
  readonly root: string;
  readonly #leases = new Map<string, number>();
  constructor(root: string) {
    this.root = root;
  }

  async recover() {
    const staging = join(this.root, "staging");
    if (!existsSync(staging)) return;
    for (const name of readdirSync(staging)) {
      const pid = /^(\d+)-[a-f0-9-]{36}$/.exec(name)?.[1];
      if (!pid) continue;
      try {
        process.kill(Number(pid), 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH")
          await rm(join(staging, name), { recursive: true, force: true });
      }
    }
  }

  async stage<T>(run: (dir: string) => Promise<T>): Promise<T> {
    const dir = join(this.root, "staging", process.pid + "-" + randomUUID());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      return await run(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  #dir(release: Release) {
    return join(this.root, "releases", id(release));
  }
  read(which: Pointer): Release | null {
    const pointer = join(this.root, "active.json");
    if (!existsSync(pointer)) return null;
    const pair = pointers.parse(JSON.parse(readFileSync(pointer, "utf8")));
    const name = pair[which];
    if (!name || (which === "previous" && name === pair.active)) return null;
    const release = manifest.parse(JSON.parse(readFileSync(join(this.root, "releases", name, marker), "utf8")));
    if (id(release) !== name) throw new Error("Runtime pointer mismatch");
    return release;
  }
  launch(release: Release) {
    return launchAt(this.#dir(release), release.entry, release.version);
  }
  complete(dir: string, release: Release) {
    writeFileSync(join(dir, marker), JSON.stringify(manifest.parse(release)), { flag: "wx", mode: 0o600 });
  }

  // All pointer writes and renames run synchronously after the final authorization
  // check. A kill leaves either the old or a fully verified new active release.
  commit(staging: string, release: Release, activate: () => void, prepared?: string) {
    const previous = this.read("previous");
    const active = this.read("active");
    const dir = this.#dir(release);
    if (prepared) {
      mkdirSync(join(this.root, "releases"), { recursive: true, mode: 0o700 });
      if (!existsSync(dir)) renameSync(prepared, dir);
      else {
        const existing = manifest.parse(JSON.parse(readFileSync(join(dir, marker), "utf8")));
        if (
          existing.sha512 !== release.sha512 ||
          existing.version !== release.version ||
          existing.entry.path !== release.entry.path ||
          existing.entry.kind !== release.entry.kind
        )
          throw new Error("Runtime release conflict");
      }
    }
    // Both pointers are a single durable decision. Publishing them separately
    // loses the rollback target if the Host dies between the two renames.
    const write = (current: Release | null, prior: Release | null) => {
      const target = join(this.root, "active.json");
      if (!current) {
        rmSync(target, { force: true });
        return;
      }
      const file = join(staging, randomUUID());
      writeFileSync(file, JSON.stringify({ active: id(current), previous: prior ? id(prior) : null }), {
        flag: "wx",
        mode: 0o600,
      });
      renameSync(file, target);
    };
    const changed = !active || id(active) !== id(release);
    if (changed) write(release, active);
    try {
      activate();
    } catch (error) {
      if (changed) write(active, previous);
      throw error;
    }
  }

  lease(launch: RuntimeLaunchSpec) {
    const active = this.read("active");
    if (!active || this.launch(active).displayPath !== launch.displayPath)
      throw new Error("Runtime changed before lease");
    const key = id(active);
    this.#leases.set(key, (this.#leases.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.#leases.get(key)! - 1;
      if (count) this.#leases.set(key, count);
      else this.#leases.delete(key);
    };
  }

  async collect() {
    const keep = new Set([this.read("active"), this.read("previous")].flatMap((value) => (value ? [id(value)] : [])));
    const root = join(this.root, "releases");
    if (!existsSync(root)) return;
    for (const name of readdirSync(root)) {
      if (!/^\d+\.\d+\.\d+-[a-f0-9]{20}$/.test(name) || keep.has(name) || this.#leases.has(name)) continue;
      await rm(join(root, name), { recursive: true, force: true });
    }
  }
}
