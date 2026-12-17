import { constants, lstatSync } from "node:fs";
import { copyFile, link, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Log } from "../../log.ts";
import type { ProcessSupervisor } from "../../processes/supervisor.ts";
import { makeTempDir } from "../../temp.ts";
import { checkExecutable } from "../environment.ts";
import { cleanAntigravityEnv } from "./acpClient.ts";

const INSTALL_URL = "https://antigravity.google/cli/install.sh";
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

// Only fixed messages constructed here, never an arbitrary error, CLI output or URL.
class SetupDiagnostic extends Error {}

export function setupDiagnostic(error: unknown): string {
  if (error instanceof SetupDiagnostic) return error.message;
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code ?? (error.cause as NodeJS.ErrnoException | null)?.code;
    if (typeof code === "string" && /^E[A-Z_0-9]{1,35}$/.test(code)) return code;
  }
  return "setup error";
}

export interface SetupRequest {
  action: "install" | "login";
  executable: string | null;
  signal: AbortSignal;
  authorize: () => void;
}

export type AntigravitySetup = (request: SetupRequest) => Promise<void>;

/** No shell interpolation, caller-supplied arguments, browser URLs or sign-in output cross the RPC boundary. */
export function createAntigravitySetup(
  processes: ProcessSupervisor,
  options: { shellPath: () => Promise<string>; log: Log; home?: string; fetch?: typeof fetch },
): AntigravitySetup {
  const home = options.home ?? homedir();
  return async ({ action, executable, signal, authorize }) => {
    const guard = () => {
      signal.throwIfAborted();
      authorize();
    };
    const run = async (command: string, args: string[], env: NodeJS.ProcessEnv, shellIntegration = false) => {
      guard();
      const child = processes.spawn({
        command,
        args,
        label: `Antigravity ${action}`,
        cwd: home,
        env,
        stdio: "ignore",
      });
      const stop = () => void processes.stop(child, 500);
      signal.addEventListener("abort", stop, { once: true });
      try {
        const result = await child.exited;
        guard();
        if (result.code !== 0) {
          const exit = result.code ?? result.signal;
          // The official installer treats shell configuration as optional. Detection verifies the binary itself.
          if (shellIntegration) options.log(`Antigravity shell integration exited with ${exit}`);
          else throw new SetupDiagnostic(`Antigravity ${action} exited with ${exit}`);
        }
      } finally {
        signal.removeEventListener("abort", stop);
      }
    };
    if (action === "login") {
      if (!executable || !isAbsolute(executable)) throw new SetupDiagnostic("Missing detected Antigravity CLI");
      checkExecutable(executable);
      return run(executable, ["login"], cleanAntigravityEnv(await options.shellPath()));
    }

    guard();
    const bin = join(home, ".local/bin");
    const target = join(bin, "agy");
    if (lstatSync(target, { throwIfNoEntry: false })) throw new SetupDiagnostic("Antigravity install target exists");
    const staging = makeTempDir("suco-agy-install-");
    try {
      const response = await (options.fetch ?? fetch)(INSTALL_URL, { redirect: "error", signal });
      if (!response.ok) throw new SetupDiagnostic(`Antigravity installer HTTP ${response.status}`);
      const script = await response.text();
      if (!script.startsWith("#!/bin/bash") || script.length > 256 * 1024)
        throw new SetupDiagnostic("Unexpected installer");
      const file = join(staging, "install.sh");
      await writeFile(file, script, { flag: "wx", mode: 0o600 });
      // The official script runs "agy install" itself. Keep that first shell integration in a disposable HOME.
      const env = { PATH: SYSTEM_PATH, LANG: "en_US.UTF-8", SHELL: process.env.SHELL || "/bin/sh" };
      await run("/bin/bash", [file], { ...env, HOME: staging });
      const source = join(staging, ".local/bin/agy");
      if (!lstatSync(source).isFile()) throw new SetupDiagnostic("Unexpected installer output");
      checkExecutable(source);
      await mkdir(bin, { recursive: true });
      guard();
      // Publish without replacing a file or symlink created while the installer was downloading.
      try {
        await link(source, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        guard();
        await copyFile(source, target, constants.COPYFILE_EXCL);
      }
      await run(target, ["install"], { ...env, HOME: home }, true);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  };
}
