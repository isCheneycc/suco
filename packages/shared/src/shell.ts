// Pure shell command string helpers shared by Host harnesses and the NSH client.

const SHELL_PREFIX_RE = /^(?:(?:\/usr\/bin\/env\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh)\s+-[a-zA-Z]*c\s+/;

/**
 * Strips an outer shell invocation wrapper (`/bin/zsh -lc "..."`, `bash -lc '...'`, `sh -c ...`) ONLY when the
 * entire string is a single wrapped shell command (never across trailing `&& ...` or separate quoted tokens).
 */
export function unwrapShellCommand(command: string): string {
  const trimmed = command.trim();
  const prefix = SHELL_PREFIX_RE.exec(trimmed);
  if (!prefix) return trimmed;
  const rest = trimmed.slice(prefix[0].length);
  if (rest.length < 2) return trimmed;
  const quote = rest[0];
  if (quote !== "'" && quote !== '"') return trimmed;

  if (quote === "'") {
    let out = "";
    let i = 1;
    while (i < rest.length) {
      const ch = rest[i]!;
      if (ch === "'") {
        // Handle POSIX single-quote escape idiom `'\''` inside a single shell argument.
        if (rest.slice(i, i + 4) === "'\\''") {
          out += "'";
          i += 4;
          continue;
        }
        return i === rest.length - 1 ? out.trim() : trimmed;
      }
      out += ch;
      i += 1;
    }
    return trimmed;
  }

  // Double-quoted wrapper: only unwrap if the opening `"` closes at the very end of the string.
  let out = "";
  let i = 1;
  while (i < rest.length) {
    const ch = rest[i]!;
    if (ch === "\\") {
      if (i + 1 >= rest.length) return trimmed;
      const next = rest[i + 1]!;
      out += next === '"' || next === "\\" || next === "$" || next === "`" ? next : `\\${next}`;
      i += 2;
      continue;
    }
    if (ch === '"') {
      return i === rest.length - 1 ? out.trim() : trimmed;
    }
    out += ch;
    i += 1;
  }
  return trimmed;
}
