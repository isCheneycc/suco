import type { CommandAction } from "@suco/protocol";
import { unwrapShellCommand } from "@suco/shared";

// Shared provider-agnostic shell command semantic normalizer used by Host harnesses
// (Antigravity, Claude Code, future CLI providers) that do not emit structured `commandActions`.
// Strictly conservative: any write, redirection, command substitution, or unrecognized command
// returns `undefined` so the caller falls back to a plain `command` tool call.

const MAX_COMMAND_TITLE_LENGTH = 160;

const READ_COMMANDS = new Set(["cat", "head", "tail", "nl"]);
const SEARCH_COMMANDS = new Set(["grep", "egrep", "fgrep", "rg", "ripgrep", "ag"]);
const FIND_MUTATING_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
]);

const GREP_VALUE_FLAGS = new Set([
  "-e",
  "-f",
  "-m",
  "-A",
  "-B",
  "-C",
  "-g",
  "-t",
  "-T",
  "--regexp",
  "--glob",
  "--type",
  "--type-not",
  "--max-count",
  "--after-context",
  "--before-context",
  "--context",
]);
const HEAD_TAIL_VALUE_FLAGS = new Set(["-n", "-c", "--lines", "--bytes"]);
const NL_VALUE_FLAGS = new Set(["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"]);
const TREE_VALUE_FLAGS = new Set(["-L", "-P", "-I", "--filelimit", "--timefmt", "--charset", "--sort"]);
const UNIQ_VALUE_FLAGS = new Set(["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"]);
const SORT_VALUE_FLAGS = new Set(["-k", "-t", "-T", "-S", "--key", "--field-separator", "--temporary-directory"]);
const CUT_VALUE_FLAGS = new Set(["-b", "-c", "-d", "-f", "--bytes", "--characters", "--delimiter", "--fields"]);

const SED_PRINT_SEGMENT_RE = /^(?:\d+(?:,\s*(?:\d+|\$))?p|p|\d+q|q)$/;

/**
 * Picks the first clean human-readable command title (e.g. Antigravity `toolSummary`, Claude `description`),
 * filtering blanks and titles that merely echo the raw command line.
 */
export function extractCommandTitle(
  candidates: readonly (string | null | undefined)[],
  command: string,
): string | undefined {
  const normalizedCommand = unwrapShellCommand(command).replace(/\s+/g, " ").trim();
  const rawCommand = command.replace(/\s+/g, " ").trim();
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const clean = candidate.replace(/\s+/g, " ").trim();
    if (clean === "") continue;
    if (clean === rawCommand || (normalizedCommand !== "" && clean === normalizedCommand)) continue;
    const chars = [...clean];
    return chars.length <= MAX_COMMAND_TITLE_LENGTH
      ? clean
      : `${chars.slice(0, MAX_COMMAND_TITLE_LENGTH - 1).join("")}…`;
  }
  return undefined;
}

type Token = { kind: "word"; value: string } | { kind: "op"; value: "&&" | ";" | "|" | "unsafe" };

/** Minimal quote-aware shell lexer; treats unquoted newlines as `;` and rejects redirections/substitutions/subshells. */
function tokenizeShell(input: string): Token[] | null {
  const tokens: Token[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;

  const flush = () => {
    if (inWord) {
      tokens.push({ kind: "word", value: current });
      current = "";
      inWord = false;
    }
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "`" || (ch === "$" && input[i + 1] === "(")) {
        return null;
      } else if (ch === "\\" && i + 1 < input.length) {
        current += input[++i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      const next = input[++i]!;
      // Line continuation (`\<newline>`) acts as whitespace, not a command separator.
      if (next === "\n" || next === "\r") continue;
      current += next;
      inWord = true;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      flush();
      const prev = tokens.at(-1);
      if (prev && prev.kind === "word") tokens.push({ kind: "op", value: ";" });
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === ">" || ch === "<" || ch === "`" || ch === "(" || ch === ")") return null;
    if (ch === "$" && input[i + 1] === "(") return null;
    if (ch === "&") {
      if (input[i + 1] === "&") {
        flush();
        tokens.push({ kind: "op", value: "&&" });
        i += 1;
        continue;
      }
      return null;
    }
    if (ch === ";") {
      flush();
      tokens.push({ kind: "op", value: ";" });
      continue;
    }
    if (ch === "|") {
      if (input[i + 1] === "|") return null;
      flush();
      tokens.push({ kind: "op", value: "|" });
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (quote !== null) return null;
  flush();
  return tokens;
}

function baseName(path: string): string {
  return (
    path
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? path
  );
}

/** Strips leading `VAR=val` env assignments from a simple command argv. */
function stripEnvPrefix(argv: readonly string[]): readonly string[] {
  let idx = 0;
  while (idx < argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[idx]!)) idx++;
  return argv.slice(idx);
}

function isPureSedPrintScript(script: string): boolean {
  const parts = script
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  if (parts.length === 0 || parts.length > 2) return false;
  let hasPrint = false;
  for (const part of parts) {
    if (!SED_PRINT_SEGMENT_RE.test(part)) return false;
    if (part.endsWith("p")) hasPrint = true;
  }
  return hasPrint;
}

function parseReadCommand(cmd: string, args: readonly string[]): CommandAction[] | null {
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      if ((cmd === "head" || cmd === "tail") && HEAD_TAIL_VALUE_FLAGS.has(a)) i += 1;
      else if (cmd === "nl" && NL_VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    paths.push(a);
  }
  if (paths.length === 0) return null;
  return paths.map((path) => ({ type: "read", name: baseName(path), path }));
}

function parseSedPrintCommand(args: readonly string[], requireFile: boolean): CommandAction[] | null {
  let quiet = false;
  const scripts: string[] = [];
  const paths: string[] = [];
  let endOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!endOfFlags && a === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && a.startsWith("-")) {
      if (
        a === "-i" ||
        a.startsWith("-i") ||
        a === "--in-place" ||
        a.startsWith("--in-place=") ||
        a === "-f" ||
        a.startsWith("-f") ||
        a === "--file" ||
        a.startsWith("--file=")
      ) {
        return null;
      }
      if (a === "-n" || a === "--quiet" || a === "--silent") {
        quiet = true;
        continue;
      }
      if (a === "-e" || a === "--expression") {
        const next = args[++i];
        if (!next) return null;
        scripts.push(next);
        continue;
      }
      // Reject combined unknown flags that could hide `-i` or `-f`.
      if (a === "-E" || a === "-r") continue;
      return null;
    }
    if (scripts.length === 0) scripts.push(a);
    else paths.push(a);
  }
  if (!quiet || scripts.length === 0) return null;
  if (!scripts.every(isPureSedPrintScript)) return null;
  if (requireFile) {
    if (paths.length === 0) return null;
    return paths.map((path) => ({ type: "read", name: baseName(path), path }));
  }
  return paths.length === 0 ? [] : null;
}

function parseLsCommand(args: readonly string[]): CommandAction[] {
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      paths.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) continue;
    paths.push(a);
  }
  if (paths.length === 0) return [{ type: "list", path: null }];
  return paths.map((path) => ({ type: "list", path }));
}

function parseTreeCommand(args: readonly string[]): CommandAction[] | null {
  const paths: string[] = [];
  let endOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!endOfFlags && a === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && a.startsWith("-")) {
      // Reject `-o` / `--output` (writes output file to disk).
      if (a === "-o" || a.startsWith("-o") || a === "--output" || a.startsWith("--output=")) return null;
      if (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("o")) return null;
      if (TREE_VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    paths.push(a);
  }
  if (paths.length === 0) return [{ type: "list", path: null }];
  return paths.map((path) => ({ type: "list", path }));
}

function parseFindCommand(args: readonly string[]): CommandAction[] | null {
  const paths: string[] = [];
  let pattern: string | null = null;
  let seenExpr = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (FIND_MUTATING_FLAGS.has(a)) return null;
    if (a === "-name" || a === "-iname" || a === "-path" || a === "-ipath") {
      seenExpr = true;
      const next = args[i + 1];
      if (next && pattern === null) pattern = next;
      i += 1;
      continue;
    }
    if (a.startsWith("-") || a === "!" || a === "(" || a === ")") {
      seenExpr = true;
      continue;
    }
    if (!seenExpr) paths.push(a);
  }
  const firstPath = paths[0] ?? null;
  if (pattern !== null) return [{ type: "search", query: pattern, path: firstPath }];
  return [{ type: "list", path: firstPath }];
}

function parseSearchCommand(cmd: string, args: readonly string[]): CommandAction[] | null {
  let query: string | null = null;
  let glob: string | null = null;
  let filesMode = false;
  const paths: string[] = [];
  let endOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!endOfFlags && a === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && a.startsWith("-")) {
      // Reject flags that execute arbitrary external preprocessors (`rg --pre`).
      if (a === "--pre" || a.startsWith("--pre=") || a === "--pre-glob" || a.startsWith("--pre-glob=")) return null;
      if ((cmd === "rg" || cmd === "ripgrep") && a === "--files") {
        filesMode = true;
        continue;
      }
      if ((a === "-e" || a === "--regexp") && i + 1 < args.length) {
        if (query === null) query = args[i + 1]!;
        i += 1;
        continue;
      }
      if ((a === "-g" || a === "--glob") && i + 1 < args.length) {
        if (glob === null) glob = args[i + 1]!;
        i += 1;
        continue;
      }
      if (a.startsWith("--glob=")) {
        if (glob === null) glob = a.slice("--glob=".length);
        continue;
      }
      if (GREP_VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    if (filesMode) paths.push(a);
    else if (query === null) query = a;
    else paths.push(a);
  }
  const firstPath = paths[0] ?? null;
  if (filesMode) {
    return glob !== null ? [{ type: "search", query: glob, path: firstPath }] : [{ type: "list", path: firstPath }];
  }
  return [{ type: "search", query, path: firstPath }];
}

function parseSimpleReadOnlyCommand(rawArgv: readonly string[]): CommandAction[] | null {
  const argv = stripEnvPrefix(rawArgv);
  if (argv.length === 0) return null;
  const cmd = baseName(argv[0]!);
  const args = argv.slice(1);
  if (READ_COMMANDS.has(cmd)) return parseReadCommand(cmd, args);
  if (cmd === "sed") return parseSedPrintCommand(args, true);
  if (cmd === "ls") return parseLsCommand(args);
  if (cmd === "tree") return parseTreeCommand(args);
  if (cmd === "find") return parseFindCommand(args);
  if (SEARCH_COMMANDS.has(cmd)) return parseSearchCommand(cmd, args);
  if (cmd === "git" && args[0] === "grep") return parseSearchCommand("grep", args.slice(1));
  return null;
}

/** Validates a read-only pipe stage (`head`/`tail`/`sort`/`uniq`/`wc`/`cut`/`tr`, strict `sed -n`, or `rg`/`grep`). */
function parsePipeStage(
  rawArgv: readonly string[],
): { kind: "passthrough" } | { kind: "search"; query: string | null } | null {
  const argv = stripEnvPrefix(rawArgv);
  if (argv.length === 0) return null;
  const cmd = baseName(argv[0]!);
  const args = argv.slice(1);

  if (cmd === "sort") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--") return i === args.length - 1 ? { kind: "passthrough" } : null;
      // Reject `-o`, `--output`, and GNU abbreviated prefixes like `--out=file`.
      if (a === "-o" || a.startsWith("-o") || a.startsWith("--o")) return null;
      if (a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("o")) return null;
      if (SORT_VALUE_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      if (!a.startsWith("-")) return null;
    }
    return { kind: "passthrough" };
  }

  if (cmd === "uniq") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--") return i === args.length - 1 ? { kind: "passthrough" } : null;
      if (UNIQ_VALUE_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      // Reject any positional file arguments (the 2nd positional arg writes to disk).
      if (!a.startsWith("-")) return null;
    }
    return { kind: "passthrough" };
  }

  if (cmd === "head" || cmd === "tail") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (HEAD_TAIL_VALUE_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      if (!a.startsWith("-")) return null;
    }
    return { kind: "passthrough" };
  }

  if (cmd === "wc") {
    for (const a of args) {
      if (!a.startsWith("-")) return null;
    }
    return { kind: "passthrough" };
  }

  if (cmd === "cut") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (CUT_VALUE_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      if (!a.startsWith("-")) return null;
    }
    return { kind: "passthrough" };
  }

  if (cmd === "tr") {
    return { kind: "passthrough" };
  }

  if (cmd === "sed") {
    return parseSedPrintCommand(args, false) !== null ? { kind: "passthrough" } : null;
  }

  if (SEARCH_COMMANDS.has(cmd)) {
    const parsed = parseSearchCommand(cmd, args);
    const only = parsed?.[0];
    if (only?.type === "search" && only.path === null) return { kind: "search", query: only.query };
    return null;
  }

  return null;
}

function parsePipeline(stages: readonly (readonly string[])[]): CommandAction[] | null {
  if (stages.length === 0) return null;
  let actions = parseSimpleReadOnlyCommand(stages[0]!);
  if (!actions) return null;
  for (let i = 1; i < stages.length; i++) {
    const stage = parsePipeStage(stages[i]!);
    if (!stage) return null;
    // `rg --files [dir] | rg 'Pattern'` narrows a file listing into a code search with the piped query.
    if (stage.kind === "search" && stage.query !== null && actions.every((a) => a.type === "list")) {
      actions = [{ type: "search", query: stage.query, path: actions[0]?.type === "list" ? actions[0].path : null }];
    }
  }
  return actions;
}

/**
 * Conservatively infers provider-agnostic `CommandAction[]` (`read` / `list` / `search`) from a shell command string.
 * Returns `undefined` when any segment is unknown, mutating, redirected, or ambiguous.
 */
export function inferCommandActions(command: string): CommandAction[] | undefined {
  const unwrapped = unwrapShellCommand(command);
  if (unwrapped === "") return undefined;
  const tokens = tokenizeShell(unwrapped);
  if (!tokens || tokens.length === 0) return undefined;

  // Split by `&&` / `;` (and unquoted newlines) into sequential pipelines, and each pipeline by `|` into stages.
  const pipelines: string[][][] = [];
  let currentPipeline: string[][] = [];
  let currentStage: string[] = [];

  for (const tok of tokens) {
    if (tok.kind === "word") {
      currentStage.push(tok.value);
      continue;
    }
    if (tok.value === "|") {
      if (currentStage.length === 0) return undefined;
      currentPipeline.push(currentStage);
      currentStage = [];
      continue;
    }
    if (tok.value === "&&" || tok.value === ";") {
      if (currentStage.length === 0) continue;
      currentPipeline.push(currentStage);
      pipelines.push(currentPipeline);
      currentPipeline = [];
      currentStage = [];
      continue;
    }
    return undefined;
  }
  if (currentStage.length > 0) {
    currentPipeline.push(currentStage);
    pipelines.push(currentPipeline);
  } else if (currentPipeline.length > 0) {
    return undefined;
  }

  const actions: CommandAction[] = [];
  for (const pipeline of pipelines) {
    const parsed = parsePipeline(pipeline);
    if (!parsed) return undefined;
    actions.push(...parsed);
  }
  return actions.length > 0 ? actions : undefined;
}
