import { join, basename } from "node:path";
import { mkdir } from "node:fs/promises";
import type { ProviderRuntimePreference, ProviderUpdateInfo } from "@suco/protocol";
import { checkExecutable, findExecutable } from "../harnesses/environment.ts";
import type { Log } from "../log.ts";
import type {
  ProviderRuntimeSpec,
  RuntimeLaunchSpec,
  RuntimeResolver,
  RuntimeTransaction,
  RuntimeUpdater,
} from "./contract.ts";
import { compareSemver, isNewerVersion } from "./semver.ts";
import { launchAt, RuntimeStore, type Release } from "./store.ts";

export function systemPath(names: readonly string[], path: string) {
  for (const name of names) {
    const candidate = findExecutable(name, path);
    if (candidate) return candidate;
  }
  return null;
}

export class ProviderRuntimeManager implements RuntimeResolver, RuntimeUpdater {
  readonly #slots = new Map<string, { spec: ProviderRuntimeSpec; store: RuntimeStore }>();
  readonly #busy = new Set<string>();
  readonly #path: () => Promise<string>;
  readonly #log: Log;
  constructor(specs: readonly ProviderRuntimeSpec[], dataDir: string, path: () => Promise<string>, log: Log) {
    this.#path = path;
    this.#log = log;
    for (const spec of specs) {
      const store = new RuntimeStore(join(dataDir, "runtimes", spec.provider));
      this.#slots.set(spec.provider, { spec, store });
      void store.recover().catch((error) => log("runtime recovery failed", error));
    }
  }
  #slot(provider: string) {
    const slot = this.#slots.get(provider);
    if (!slot) throw new Error("Unknown runtime: " + provider);
    return slot;
  }
  installed(provider: string) {
    const { store } = this.#slot(provider);
    return {
      managedVersion: store.read("active")?.version ?? null,
      previousVersion: store.read("previous")?.version ?? null,
    };
  }
  validate(provider: string, pref: ProviderRuntimePreference) {
    const { spec, store } = this.#slot(provider);
    if (pref.mode === "custom") {
      if (!(spec.customNames ?? spec.systemBinaryNames).includes(basename(pref.path)))
        throw new Error("Unexpected CLI name: " + pref.path);
      checkExecutable(pref.path);
    }
    if (pref.mode === "managed" && (!spec.distribution || !store.read("active")))
      throw new Error("Managed runtime unavailable");
  }
  async resolve(provider: string, pref: ProviderRuntimePreference) {
    const { spec, store } = this.#slot(provider);
    this.validate(provider, pref);
    if (pref.mode === "managed") return store.launch(store.read("active")!);
    const path =
      pref.mode === "custom"
        ? pref.path
        : spec.resolveSystem
          ? await spec.resolveSystem()
          : systemPath(spec.systemBinaryNames, await this.#path());
    if (!path) return null;
    return {
      command: path,
      displayPath: path,
      source: pref.mode === "custom" ? "custom" : "system",
      argsPrefix: [],
      managedVersion: null,
    } satisfies RuntimeLaunchSpec;
  }
  lease(provider: string, launch: RuntimeLaunchSpec) {
    return this.#slot(provider).store.lease(launch);
  }

  async check(
    provider: string,
    version: string | null,
    _path: string | null,
    source: RuntimeLaunchSpec["source"] | null,
  ): Promise<ProviderUpdateInfo> {
    const driver = this.#slots.get(provider)?.spec.distribution;
    const result = {
      canUpdate: source === "managed",
      checkedAt: Date.now(),
      latestVersion: null,
      hasUpdate: false,
      error: null,
    };
    if (!driver) return result;
    try {
      const { version: latestVersion } = await driver.checkLatest(AbortSignal.timeout(20000));
      return { ...result, latestVersion, hasUpdate: isNewerVersion(version, latestVersion) };
    } catch (error) {
      return { ...result, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async runUpdate(provider: string, tx: RuntimeTransaction) {
    const { spec, store } = this.#slot(provider);
    const driver = spec.distribution;
    if (!driver) throw new Error("Unsupported runtime");
    if (this.#busy.has(provider)) throw new Error("Runtime busy");
    this.#busy.add(provider);
    try {
      await store.stage(async (staging) => {
        tx.authorize();
        const active = store.read("active");
        let release: Release;
        let prepared: string | undefined;
        if (tx.action === "rollback") {
          const previous = store.read("previous");
          if (!previous) throw new Error("No previous runtime");
          release = previous;
        } else {
          tx.progress({ phase: "check" });
          const latest = await driver.checkLatest(tx.signal);
          if (active && !isNewerVersion(active.version, latest.version)) {
            release = active;
          } else {
            if (tx.currentVersion && isNewerVersion(latest.version, tx.currentVersion))
              throw new Error("Refusing runtime downgrade");
            prepared = join(staging, "payload");
            await mkdir(prepared, { mode: 0o700 });
            const entry = await driver.stage(latest, prepared, tx);
            release = { entry, version: latest.version, sha512: latest.sha512, installedAt: Date.now() };
          }
          if (tx.currentVersion && isNewerVersion(release.version, tx.currentVersion))
            throw new Error("Refusing runtime downgrade");
        }
        tx.signal.throwIfAborted();
        tx.progress({ phase: "verify" });
        const launch = prepared ? launchAt(prepared, release.entry, release.version) : store.launch(release);
        const version = await spec.probeVersion(launch, tx.signal);
        if (version !== release.version || (compareSemver(version, spec.minimumVersion) ?? -1) < 0)
          throw new Error(
            "CLI version " + version + " (expected " + release.version + ", minimum " + spec.minimumVersion + ")",
          );
        if (prepared) store.complete(prepared, release);
        tx.authorize();
        await tx.drain();
        tx.authorize();
        tx.signal.throwIfAborted();
        tx.progress({ phase: "switch" });
        store.commit(staging, release, tx.activate, prepared);
      });
      await store.collect().catch((error) => this.#log("runtime cleanup failed", error));
    } finally {
      this.#busy.delete(provider);
    }
  }
}
