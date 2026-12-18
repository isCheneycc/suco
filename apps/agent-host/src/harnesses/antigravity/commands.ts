import { shellQuote } from "../cliCommands.ts";

function isHomebrewPath(path: string): boolean {
  return path.includes("/Cellar/") || path.includes("/Caskroom/") || path.includes("/homebrew/Cellar/");
}

/** Copyable terminal commands must select the same binary as the adapter and stay on one line. */
export function antigravityCommand(
  executable: string,
  action: "login" | "update",
  resolvedPath = executable,
): string | null {
  if (action === "update" && (isHomebrewPath(resolvedPath) || isHomebrewPath(executable))) {
    // A PATH-selected brew could target another installation.
    return null;
  }
  if (!executable.startsWith("/") || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(executable)) return null;
  return `${shellQuote(executable)} ${action}`;
}
