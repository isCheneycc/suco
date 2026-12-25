import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import { runCliUpdate, selfUpdate } from "../../runtimes/cliUpdate.ts";
import type { ExternalUpdate } from "../../runtimes/contract.ts";
import { codexGlobalNpm, shellQuote } from "../cliCommands.ts";
import { findExecutable } from "../environment.ts";

const dedicatedManifest = z.strictObject({
  dependencies: z.strictObject({ "@openai/codex": z.string().regex(/^[~^]?\d+\.\d+\.\d+$/) }),
});

/** Codex's npm self-updater always uses -g. Only target a known, single-purpose local prefix. */
export function codexUpdate(
  processes: Pick<ProcessSupervisor, "run">,
  executable: string,
  resolved: string,
  home = homedir(),
): ExternalUpdate {
  const prefix = join(home, ".local/share/codex-cli");
  if (resolved === join(prefix, "node_modules/@openai/codex/bin/codex.js")) {
    const manifest = join(prefix, "package.json");
    if (
      realpathSync(manifest) !== manifest ||
      realpathSync(join(prefix, "node_modules/.bin/codex")) !== resolved ||
      !dedicatedManifest.safeParse(JSON.parse(readFileSync(manifest, "utf8"))).success
    )
      return {};
    const args = [
      "install",
      "--prefix",
      prefix,
      "--global=false",
      "--workspaces=false",
      "--ignore-scripts",
      "@openai/codex@latest",
    ];
    return {
      manualCommand: ["npm", ...args].map(shellQuote).join(" "),
      async run(signal, path) {
        const npm = findExecutable("npm", path);
        if (!npm) throw new Error("npm: executable not found");
        await runCliUpdate(processes, npm, args, signal, { ...process.env, PATH: path });
      },
    };
  }

  const global = codexGlobalNpm(executable);
  if (global) {
    const { prefix: root, command: manualCommand } = global;
    const bin = join(root, "bin");
    const npm = findExecutable("npm", bin);
    if (!npm || realpathSync(npm) !== realpathSync(global.npm)) {
      return { manualCommand };
    }
    // Pin the same Node, npm and global prefix even when Suco inherited a different PATH.
    return {
      manualCommand,
      ...selfUpdate(processes, executable, (path) => ({
        ...process.env,
        PATH: bin + ":" + path,
        npm_config_prefix: root,
      })),
    };
  }

  const releases = join(process.env.CODEX_HOME || join(home, ".codex"), "packages/standalone/releases");
  if (resolved.startsWith(releases + "/") && resolved.endsWith("/bin/codex") && executable !== resolved) {
    return selfUpdate(processes, executable);
  }
  return {};
}
