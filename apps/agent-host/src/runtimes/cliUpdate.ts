import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ProcessSupervisor } from "../processes/supervisor.ts";
import type { ExternalUpdate, ProviderRuntimeSpec } from "./contract.ts";

/** Resolve locally again immediately before execution. A symlink can change without a version change. */
export function inspectExternal(
  spec: ProviderRuntimeSpec,
  executable: string,
  source: "system" | "custom",
  version: string,
) {
  if (!spec.resolveExternalUpdate || !isAbsolute(executable)) return null;
  const resolved = realpathSync(executable);
  const { dev, ino, mtimeMs } = statSync(resolved);
  return {
    identity: createHash("sha256")
      .update(JSON.stringify([spec.provider, source, executable, resolved, version, dev, ino, mtimeMs]))
      .digest("hex"),
    plan: spec.resolveExternalUpdate(executable, resolved),
  };
}

export async function runCliUpdate(
  processes: Pick<ProcessSupervisor, "run">,
  command: string,
  args: readonly string[],
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
) {
  const label = command + " update";
  const result = await processes.run({
    command,
    args,
    signal,
    env,
    label,
    cwd: "/",
    timeoutMs: 480_000,
    maxOutputBytes: 16_384,
  });
  if (result.code !== 0 || result.timedOut) {
    const reason = result.timedOut ? "timeout" : (result.signal ?? "exit " + result.code);
    throw new Error(label + " (" + reason + "): " + (result.stderr.trim() || result.stdout.trim()));
  }
}

export function selfUpdate(
  processes: Pick<ProcessSupervisor, "run">,
  executable: string,
  env: (path: string) => NodeJS.ProcessEnv = (path) => ({ ...process.env, PATH: path }),
): ExternalUpdate {
  return { run: (signal, path) => runCliUpdate(processes, executable, ["update"], signal, env(path)) };
}
