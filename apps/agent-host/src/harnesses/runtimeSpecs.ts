import { StructuredHostError } from "../errors.ts";
import { selfUpdate } from "../runtimes/cliUpdate.ts";
import { codexUpdate } from "./codex/update.ts";
import { cleanAntigravityUpdateEnv } from "./antigravity/acpClient.ts";
import { antigravityCommand } from "./antigravity/commands.ts";
import type { ProcessSupervisor } from "../processes/supervisor.ts";
import type { ProviderRuntimeSpec } from "../runtimes/contract.ts";
import { ArchiveManifestDriver, NpmPackageDriver } from "../runtimes/drivers.ts";
import { probeAntigravityVersion, type AntigravityCliContext } from "./antigravity/cli.ts";
import { grokEnv, probeGrokVersion } from "./grok/cli.ts";
import { MINIMUM_VERSIONS, readVersionOutput } from "./versions.ts";

const { platform, arch } = process;
const supported = (platform === "darwin" || platform === "linux") && (arch === "x64" || arch === "arm64");
const target =
  (arch === "arm64" ? "aarch64" : "x86_64") + (platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl");

function versionProbe(processes: ProcessSupervisor, path?: () => Promise<string>): ProviderRuntimeSpec["probeVersion"] {
  return async (launch, signal) => {
    signal.throwIfAborted();
    const shellPath = path ? await path() : undefined;
    signal.throwIfAborted();
    const result = await processes.run({
      command: launch.command,
      args: [...launch.argsPrefix, "--version"],
      env: { ...process.env, ...(shellPath !== undefined ? { PATH: shellPath } : {}), ...launch.env },
      label: "CLI --version",
      signal,
      timeoutMs: 15000,
      maxOutputBytes: 16384,
    });
    const parsed = readVersionOutput(launch.displayPath, result);
    if ("error" in parsed) throw new Error(parsed.error);
    return parsed.version;
  };
}

export function codexRuntime(processes: ProcessSupervisor, path?: () => Promise<string>): ProviderRuntimeSpec {
  return {
    provider: "codex",
    minimumVersion: MINIMUM_VERSIONS.codex,
    systemBinaryNames: ["codex"],
    resolveExternalUpdate: (file, resolved) => codexUpdate(processes, file, resolved),
    probeVersion: versionProbe(processes, path),
    distribution: supported
      ? new NpmPackageDriver(
          "@openai/codex",
          { kind: "native", path: "package/vendor/" + target + "/bin/codex" },
          platform + "-" + arch,
        )
      : null,
  };
}

export function antigravityRuntime(ctx: AntigravityCliContext): ProviderRuntimeSpec {
  const name = platform + "_" + (arch === "arm64" ? "arm64" : "amd64");
  const archiveName =
    platform +
    "-" +
    (arch === "arm64" ? "arm" : "x64") +
    "/cli_" +
    (platform === "darwin" ? "mac" : "linux") +
    "_" +
    arch;
  const url = new RegExp(
    "^https://storage\\.googleapis\\.com/antigravity-public/antigravity-cli/(\\d+\\.\\d+\\.\\d+)-\\d+/" +
      archiveName +
      "\\.tar\\.gz$",
  );
  const probe = async (path?: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const result = await probeAntigravityVersion(ctx, path, signal);
    signal?.throwIfAborted();
    if (result.state === "error") {
      if (result.reason) throw new StructuredHostError(result.reason, result.message);
      throw new Error(result.message);
    }
    return result.state === "ok" ? result : null;
  };
  return {
    provider: "antigravity",
    minimumVersion: MINIMUM_VERSIONS.antigravity,
    systemBinaryNames: ["agy"],
    customNames: ["agy", "antigravity"],
    resolveExternalUpdate(file, resolved) {
      const manualCommand = antigravityCommand(file, "update", resolved);
      return manualCommand ? { manualCommand, ...selfUpdate(ctx.processes, file, cleanAntigravityUpdateEnv) } : {};
    },
    distribution: supported
      ? new ArchiveManifestDriver(
          "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/" + name + ".json",
          url,
          { kind: "native", path: "antigravity" },
        )
      : null,
    resolveSystem: async () => (await probe())?.executable ?? null,
    probeSystem: (signal) => probe(undefined, signal),
    probeVersion: async (launch, signal) => {
      const result = await probe(launch.command, signal);
      if (!result) throw new Error("Missing staged CLI");
      return result.version;
    },
  };
}

export function grokRuntime(processes: ProcessSupervisor, path?: () => Promise<string>): ProviderRuntimeSpec {
  return {
    provider: "grok",
    minimumVersion: MINIMUM_VERSIONS.grok,
    systemBinaryNames: ["grok"],
    distribution: null,
    probeVersion: async (launch, signal) => {
      signal.throwIfAborted();
      const shellPath = path ? await path() : (process.env.PATH ?? "");
      signal.throwIfAborted();
      const probe = await probeGrokVersion(
        processes,
        { ...grokEnv(shellPath), ...launch.env },
        launch.command,
        signal,
        launch.argsPrefix,
      );
      signal.throwIfAborted();
      if (probe.state !== "ok") throw new Error(probe.state === "error" ? probe.message : "Missing Grok CLI");
      return probe.version;
    },
  };
}
