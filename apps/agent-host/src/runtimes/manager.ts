import { join, basename } from "node:path";
import { mkdir } from "node:fs/promises";
import type { ProviderRuntimePreference, ProviderUpdateInfo } from "@suco/protocol";
import { checkExecutable, findExecutable } from "../harnesses/environment.ts";
import type { Log } from "../log.ts";
import type {
  ProviderRuntimeSpec,
  RuntimeLaunchSpec,
  RuntimeObservation,
  RuntimeResolver,
  RuntimeTransaction,
  RuntimeUpdater,
} from "./contract.ts";
import { StructuredHostError } from "../errors.ts";
import { inspectExternal, inspectFileIdentity } from "./cliUpdate.ts";
import { compareSemver, isNewerVersion } from "@suco/shared";
import { launchAt, RuntimeStore, type Release } from "./store.ts";

function externalLaunch(path: string, source: "custom" | "system"): RuntimeLaunchSpec {
  return { command: path, displayPath: path, source, argsPrefix: [], managedVersion: null };
}

function tryInspectFileIdentity(filePath: string) {
  try {
    return inspectFileIdentity(filePath);
  } catch {
    return null;
  }
}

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
    return externalLaunch(path, pref.mode);
  }

  async observe(provider: string, pref: ProviderRuntimePreference): Promise<RuntimeObservation> {
    const { spec } = this.#slot(provider);
    const signal = AbortSignal.timeout(20_000);
    let launch: RuntimeLaunchSpec | null;
    let version: string;
    let initialIdentity: string | undefined;
    const missing = { launch: null, version: null, resolvedPath: null, fileIdentity: null };
    if (pref.mode === "system" && spec.probeSystem) {
      // Some CLIs require a compatibility check while walking PATH. Reuse that version.
      const probe = await spec.probeSystem(signal);
      if (!probe) return missing;
      launch = externalLaunch(probe.executable, "system");
      version = probe.version;
      initialIdentity = probe.fileIdentity;
    } else {
      launch = await this.resolve(provider, pref);
      if (!launch) return missing;
      initialIdentity = inspectFileIdentity(launch.displayPath)?.fileIdentity;
      try {
        version = await spec.probeVersion(launch, signal);
      } catch (error) {
        if (
          !signal.aborted &&
          initialIdentity &&
          !(error instanceof StructuredHostError && error.reason === "provider_install_changed") &&
          tryInspectFileIdentity(launch.displayPath)?.fileIdentity !== initialIdentity
        ) {
          throw new StructuredHostError("provider_install_changed", "CLI changed during version check");
        }
        throw error;
      }
    }
    signal.throwIfAborted();
    const file = initialIdentity ? tryInspectFileIdentity(launch.displayPath) : inspectFileIdentity(launch.displayPath);
    if (initialIdentity && initialIdentity !== file?.fileIdentity) {
      throw new StructuredHostError("provider_install_changed", "CLI changed during version check");
    }
    if (!version.trim()) throw new Error("CLI version probe returned empty version: " + launch.displayPath);
    return {
      launch,
      version: version.trim(),
      fileIdentity: file?.fileIdentity ?? null,
      resolvedPath: file?.resolvedPath ?? null,
    };
  }

  isCurrent(observation: RuntimeObservation): boolean {
    if (!observation.launch || !observation.fileIdentity) return true;
    try {
      const file = inspectFileIdentity(observation.launch.displayPath);
      if (!file) return false;
      if (observation.resolvedPath !== null && file.resolvedPath !== observation.resolvedPath) return false;
      return file.fileIdentity === observation.fileIdentity;
    } catch {
      return false;
    }
  }

  lease(provider: string, launch: RuntimeLaunchSpec) {
    return this.#slot(provider).store.lease(launch);
  }

  async check(
    provider: string,
    version: string | null,
    executable: string | null,
    source: RuntimeLaunchSpec["source"] | null,
  ): Promise<ProviderUpdateInfo> {
    const spec = this.#slots.get(provider)?.spec;
    const driver = spec?.distribution;
    const result = {
      canUpdate: source === "managed",
      checkedAt: Date.now(),
      latestVersion: null,
      hasUpdate: false,
      error: null,
    };
    try {
      const external =
        spec && executable && version && (source === "system" || source === "custom")
          ? inspectExternal(spec, executable, source, version)?.plan
          : null;
      if (external?.run) result.canUpdate = true;
      const signal = AbortSignal.timeout(20000);
      const latestVersion = external?.checkLatest
        ? await external.checkLatest(signal)
        : driver
          ? (await driver.checkLatest(signal)).version
          : null;
      return { ...result, latestVersion, hasUpdate: isNewerVersion(version, latestVersion) };
    } catch (error) {
      return { ...result, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async runUpdate(provider: string, tx: RuntimeTransaction) {
    const { spec, store } = this.#slot(provider);
    const driver = spec.distribution;

    if (this.#busy.has(provider)) throw new Error("Runtime busy");
    this.#busy.add(provider);
    try {
      if (tx.external) {
        const target = tx.external;
        if (tx.action !== "update" || !tx.currentVersion) throw new Error("Invalid external update");
        tx.authorize();
        await tx.drain();
        const pref =
          target.source === "system"
            ? { mode: "system" as const }
            : { mode: "custom" as const, path: target.executable };
        const launch = await this.resolve(provider, pref);
        if (!launch || launch.command !== target.executable)
          throw new StructuredHostError("provider_install_changed", "CLI path changed: " + target.executable);
        const path = await this.#path();
        const entry = inspectExternal(spec, launch.command, target.source, tx.currentVersion);
        if (!entry?.plan.run || entry.identity !== target.identity)
          throw new StructuredHostError("provider_install_changed", "CLI installation changed: " + launch.command);
        tx.authorize();
        tx.signal.throwIfAborted();
        await entry.plan.run(tx.signal, path);
        tx.authorize();
        // The registry's mandatory re-detection verifies both the original entry and version.
        return;
      }
      if (!driver) throw new Error("Unsupported runtime");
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
