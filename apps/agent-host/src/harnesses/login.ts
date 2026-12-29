import { homedir } from "node:os";
import type { ProcessSupervisor } from "../processes/supervisor.ts";
import { checkExecutable } from "./environment.ts";

export function createCliLogin(
  processes: ProcessSupervisor,
  options: {
    args?: readonly string[];
    shellPath: () => Promise<string>;
    home?: string;
    environment?: (path: string) => NodeJS.ProcessEnv;
  },
) {
  return async ({
    executable,
    signal,
    authorize,
  }: {
    executable: string;
    signal: AbortSignal;
    authorize: () => void;
  }) => {
    const path = await options.shellPath();
    const env = options.environment?.(path) ?? { ...process.env, PATH: path };
    signal.throwIfAborted();
    authorize();
    checkExecutable(executable);
    const child = processes.spawn({
      command: executable,
      args: options.args ?? ["login"],
      label: "CLI login",
      cwd: options.home ?? homedir(),
      env,
      stdio: "ignore",
    });
    const stop = () => void processes.stop(child, 500);
    signal.addEventListener("abort", stop, { once: true });
    try {
      const result = await child.exited;
      signal.throwIfAborted();
      if (result.code !== 0) throw new Error("Login exited with " + (result.code ?? result.signal));
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };
}
