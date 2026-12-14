// `pnpm dev`: runs the NSH client (nsh run: a client change reloads on ⌘R, NSH 0.9), which spawns the Agent Host from source itself, exactly
// as the packaged app does (data in.suco-dev-v3/). When the Host's sources or the shared packages
// change, this script ends the running Host and the client's supervisor starts a fresh one (its normal recovery
// path). Ctrl-C, or the client exiting, stops everything; the client's exit code becomes this script's.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { watch } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const HOST_ENTRY = `${root}apps/agent-host/src/main.ts`;
const WATCHED = ["apps/agent-host/src", "packages/protocol/src", "packages/shared/src"];
const KILL_AFTER_MS = 3000;
let stopping = false;

/** Pids of Hosts started from this checkout: the client runs exactly `node <HOST_ENTRY>`. */
function hostPids(): number[] {
  // The whole command line, anchored: an editor that has the entry file open must not match.
  const pattern = `^node ${HOST_ENTRY.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
  const result = spawnSync("pgrep", ["-f", pattern], { encoding: "utf8" });
  return result.stdout
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

function killHosts(): number {
  const pids = hostPids();
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  return pids.length;
}

function restartHost(reason: string) {
  if (killHosts() > 0) console.error(`[dev] ${reason}, restarting the Host`);
}

const client: ChildProcess = spawn("nsh", ["run", "App.tsx"], { cwd: `${root}apps/client`, stdio: "inherit" });
client.on("error", (error) => {
  console.error(`[dev] client failed to start: ${error.message}`);
  stop(1);
});
client.on("exit", (code, signal) => {
  if (!stopping) console.error(`[dev] client exited (${signal ?? `code ${code}`})`);
  stop(code ?? 1);
});

let debounce: NodeJS.Timeout | null = null;
const watchers = WATCHED.map((dir) =>
  watch(`${root}${dir}`, { recursive: true }, (_event, file) => {
    if (!file?.endsWith(".ts") || file.endsWith(".test.ts")) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => restartHost(`${dir}/${file} changed`), 150);
  }),
);

function stop(exitCode: number) {
  if (stopping) return;
  stopping = true;
  process.exitCode = exitCode;
  if (debounce) clearTimeout(debounce);
  for (const w of watchers) w.close();
  if (client.exitCode === null && client.signalCode === null) {
    client.kill("SIGTERM");
    setTimeout(() => client.kill("SIGKILL"), KILL_AFTER_MS).unref();
  }
  // The Host exits on its own once the client's stdin pipe closes; this covers a client killed hard.
  setTimeout(killHosts, 500);
}

process.once("SIGINT", () => stop(0));
process.once("SIGTERM", () => stop(0));
