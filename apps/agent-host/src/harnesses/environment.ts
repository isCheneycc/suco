import { accessSync, constants, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Log } from "../log.ts";
import type { ProcessSupervisor } from "../processes/supervisor.ts";

/**
 * Fills in who the user is when the app started the Host without it: NSH passes only HOME, LANG, PATH and TMPDIR,
 * and Claude Code finds its keychain credentials by user name, so without USER it reports being signed out.
 * Variables already set are kept.
 */
export function completeUserEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  let user: { username: string; shell: string | null };
  try {
    user = userInfo({ encoding: "utf8" });
  } catch {
    return; // no passwd entry: leave the environment as it is
  }
  env.USER ||= user.username;
  env.LOGNAME ||= user.username;
  if (user.shell) env.SHELL ||= user.shell;
}

/** A single lazy PATH for both adapters and the updater. Simultaneous refreshes share a pending shell read. */
export function createShellPath(read: () => Promise<string>) {
  let cached: Promise<string> | undefined;
  let refreshing = false;
  return {
    get: () => {
      if (!cached) {
        const next = read();
        cached = next;
        void next.then(
          () => {
            if (cached === next) refreshing = false;
          },
          () => {
            if (cached === next) {
              cached = undefined;
              refreshing = false;
            }
          },
        );
      }
      return cached;
    },
    invalidate: () => {
      // Supersede a pending background read, but share one new read across concurrent explicit refreshes.
      if (refreshing) return;
      refreshing = true;
      cached = undefined;
    },
  };
}

/** Finder gives us a minimal PATH. Interactive startup files (e.g. ~/.zshrc) may set up additional CLIs. */
export async function loginShellPath(processes: Pick<ProcessSupervisor, "run">, log?: Log): Promise<string> {
  const shell = process.env.SHELL || "/bin/zsh";
  const read = async (flags: string, timeoutMs: number) => {
    const label = `shell PATH (${flags})`;
    try {
      // Read only the delimited value, ignoring startup banners and never importing other shell variables.
      const result = await processes.run({
        command: shell,
        args: [flags, 'printf "__SUCO_PATH__%s__SUCO_PATH__" "$PATH"'],
        cwd: homedir(),
        env: { ...process.env, HISTFILE: "/dev/null" },
        label,
        timeoutMs,
      });
      const match = /__SUCO_PATH__(.*?)__SUCO_PATH__/s.exec(result.stdout);
      if (!result.timedOut && result.code === 0 && match?.[1]) return match[1];
      log?.(label, result.timedOut ? "timed out" : `no PATH (exit ${result.code})`);
    } catch (error) {
      log?.(label, error);
    }
    return "";
  };
  // Both are login shells. Only retry when interactive startup fails, with a bounded total wait.
  const paths = [(await read("-ilc", 4_000)) || (await read("-lc", 1_500))];
  paths.push(process.env.PATH ?? "", join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin");
  // Relative entries would resolve against the project's working directory when the CLI runs.
  return [...new Set(paths.flatMap((path) => path.split(":")).filter(isAbsolute))].join(":");
}

export function checkExecutable(file: string): void {
  if (!statSync(file).isFile()) throw new Error(`${file} is not a regular file`);
  accessSync(file, constants.X_OK);
}

/** First executable named `name` on `path`, or `null`. */
export function findExecutable(name: string, path: string): string | null {
  for (const dir of path.split(":")) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try {
      checkExecutable(candidate);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}
