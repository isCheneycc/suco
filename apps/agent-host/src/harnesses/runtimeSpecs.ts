import { realpathSync } from "node:fs";
import { codexUpgradeCommand } from "./cliCommands.ts";
import { antigravityCommand } from "./antigravity/commands.ts";
import type { ProcessSupervisor } from "../processes/supervisor.ts";
import type { ProviderRuntimeSpec } from "../runtimes/contract.ts";
import { ArchiveManifestDriver, NpmPackageDriver } from "../runtimes/drivers.ts";
import { probeAntigravityVersion, type AntigravityCliContext } from "./antigravity/cli.ts";
import { MINIMUM_VERSIONS, readVersionOutput } from "./versions.ts";

const { platform, arch } = process;
const supported = (platform === "darwin" || platform === "linux") && (arch === "x64" || arch === "arm64");
const target =
  (arch === "arm64" ? "aarch64" : "x86_64") + (platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl");

function versionProbe(processes: ProcessSupervisor): ProviderRuntimeSpec["probeVersion"] {
  return async (launch, signal) => {
    signal.throwIfAborted();
    const result = await processes.run({
      command: launch.command,
      args: [...launch.argsPrefix, "--version"],
      env: { ...process.env, ...launch.env },
      label: "CLI --version",
      timeoutMs: 15000,
      maxOutputBytes: 16384,
    });
    const parsed = readVersionOutput(launch.displayPath, result);
    if ("error" in parsed) throw new Error(parsed.error);
    return parsed.version;
  };
}

export function codexRuntime(processes: ProcessSupervisor): ProviderRuntimeSpec {
  return {
    provider: "codex",
    minimumVersion: MINIMUM_VERSIONS.codex,
    systemBinaryNames: ["codex"],
    manualUpgrade: codexUpgradeCommand,
    probeVersion: versionProbe(processes),
    distribution: supported
      ? new NpmPackageDriver(
          "@openai/codex",
          { kind: "native", path: "package/vendor/" + target + "/bin/codex" },
          platform + "-" + arch,
        )
      : null,
  };
}

export function claudeRuntime(processes: ProcessSupervisor): ProviderRuntimeSpec {
  return {
    provider: "claude",
    minimumVersion: MINIMUM_VERSIONS.claude,
    systemBinaryNames: ["claude"],
    probeVersion: versionProbe(processes),
    distribution: null,
  };
}

export function antigravityRuntime(ctx: AntigravityCliContext): ProviderRuntimeSpec {
  const name = platform + "_" + (arch === "arm64" ? "arm64" : "amd64");
  const file =
    platform +
    "-" +
    (arch === "arm64" ? "arm" : "x64") +
    "/cli_" +
    (platform === "darwin" ? "mac" : "linux") +
    "_" +
    arch;
  const url = new RegExp(
    "^https://storage\\.googleapis\\.com/antigravity-public/antigravity-cli/(\\d+\\.\\d+\\.\\d+)-\\d+/" +
      file +
      "\\.tar\\.gz$",
  );
  const probe = async (path?: string) => {
    const result = await probeAntigravityVersion(ctx, path);
    if (result.state === "error") throw new Error(result.message);
    return result.state === "ok" ? result : null;
  };
  return {
    provider: "antigravity",
    minimumVersion: MINIMUM_VERSIONS.antigravity,
    systemBinaryNames: ["agy"],
    customNames: ["agy", "antigravity"],
    manualUpgrade(executable) {
      try {
        return antigravityCommand(executable, "update", realpathSync(executable));
      } catch {
        return null;
      }
    },
    distribution: supported
      ? new ArchiveManifestDriver(
          "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/" + name + ".json",
          url,
          { kind: "native", path: "antigravity" },
        )
      : null,
    resolveSystem: async () => (await probe())?.executable ?? null,
    probeVersion: async (launch) => {
      const result = await probe(launch.command);
      if (!result) throw new Error("Missing staged CLI");
      return result.version;
    },
  };
}
