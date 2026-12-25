import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkExecutable } from "./environment.ts";

const SAFE_SHELL_ARG = /^[A-Za-z0-9_./~:@=-]+$/;
export function shellQuote(arg: string): string {
  if (SAFE_SHELL_ARG.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

// Only a matching global npm layout can target this exact installation.
// Never resolve node or npm via a possibly unrelated interactive PATH.
export function codexGlobalNpm(executable: string) {
  try {
    const file = realpathSync(executable);
    const suffix = "/lib/node_modules/@openai/codex/bin/codex.js";
    if (!file.endsWith(suffix) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(file)) return null;
    const prefix = file.slice(0, -suffix.length);
    if (!prefix.startsWith("/") || realpathSync(join(prefix, "bin/codex")) !== file) return null;
    const node = join(prefix, "bin/node");
    const npm = join(prefix, "lib/node_modules/npm/bin/npm-cli.js");
    checkExecutable(node);
    if (!statSync(npm).isFile()) return null;
    const command = [node, npm, "install", "--global", "--prefix", prefix, "@openai/codex@latest"]
      .map(shellQuote)
      .join(" ");
    return { prefix, npm, command };
  } catch {
    return null;
  }
}
