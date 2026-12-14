import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Log } from "./log.ts";

// Only disposable data goes here. Never walk the system temp directory or infer ownership from a "suco-" prefix.
const uid = process.getuid?.();
const payload = "owned-v1";
let root: string | undefined;

function privateDirectory(path: string): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return !!info?.isDirectory() && info.uid === uid && (info.mode & 0o077) === 0;
}

function namespace(): string {
  const path = join(tmpdir(), `suco-tmp-${uid}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!privateDirectory(path)) throw new Error(`unsafe Suco temporary directory: ${path}`);
  return path;
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Only a missing process is proof. Leave permission errors and reused PIDs alone.
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function removeRun(run: string): void {
  if (!privateDirectory(dirname(run)) || !privateDirectory(run)) return;
  const data = join(run, payload);
  if (privateDirectory(data)) {
    rmSync(data, { recursive: true, force: true });
  } else if (readdirSync(run).length > 0) {
    return; // Unknown contents, or a symlink in place of our marker.
  }
  // Only the marked subtree was ours. Never recursively delete anything else in the parent.
  rmdirSync(run);
}

/** NSH can SIGKILL the Host. Recover abandoned runs on the next launch, including after interrupted removal. */
export function reapTemporaryRuns(log: Log): void {
  try {
    const base = namespace();
    for (const name of readdirSync(base)) {
      const match = /^run-([1-9]\d{0,9})-[a-zA-Z0-9]{6}$/.exec(name);
      if (!match || !gone(Number(match[1]))) continue;
      try {
        removeRun(join(base, name));
      } catch (error) {
        // Two test workers can discover the same dead process at once.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") log("cleaning abandoned Suco run failed", error);
      }
    }
  } catch (error) {
    log("checking abandoned Suco runs failed", error);
  }
}

/** One safety net per process, also for failed test setup. Callers still release each fixture as soon as possible. */
export function processTempRoot(): string {
  if (root) return root;
  reapTemporaryRuns(console.error);
  const run = mkdtempSync(join(namespace(), `run-${process.pid}-`));
  process.once("exit", () => {
    try {
      removeRun(run);
    } catch (error) {
      console.error("cleaning Suco temporary directory failed", error);
    }
  });
  const dir = join(run, payload);
  mkdirSync(dir, { mode: 0o700 });
  root = dir;
  return dir;
}

export function makeTempDir(prefix: string): string {
  if (!/^suco-[a-zA-Z0-9-]+-$/.test(prefix)) throw new Error(`invalid Suco temporary prefix: ${prefix}`);
  return mkdtempSync(join(processTempRoot(), prefix));
}
