import { accessSync, constants } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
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

/**
 * The PATH the user's own terminal would have. An app launched from Finder gets a minimal PATH, so the
 * provider CLIs, and the git, node and other tools they run, are found through the login shell instead.
 * Falls back to the Host's PATH plus the usual install locations when the shell cannot be asked.
 */
export async function loginShellPath(processes: ProcessSupervisor): Promise<string> {
  const shell = process.env.SHELL || "/bin/zsh";
  const fallback = [process.env.PATH ?? "", join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin"]
    .filter(Boolean)
    .join(":");
  try {
    // Markers around the value: rc files may print banners.
    const result = await processes.run({
      command: shell,
      args: ["-lc", 'printf "__SUCO_PATH__%s__SUCO_PATH__" "$PATH"'],
      label: "login shell PATH",
      timeoutMs: 10_000,
    });
    const match = /__SUCO_PATH__(.*)__SUCO_PATH__/s.exec(result.stdout);
    if (result.code === 0 && match?.[1]) return `${match[1]}:${fallback}`;
  } catch {
    // fall through
  }
  return fallback;
}

/** First executable named `name` on `path`, or `null`. */
export function findExecutable(name: string, path: string): string | null {
  for (const dir of path.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}
