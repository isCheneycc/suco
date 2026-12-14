// The instruction files each provider reads for a thread, as far as Suco can tell from where they
// live. Each adapter implements `ruleFiles` using its own discovery logic; `mergeRuleFiles` aggregates and deduplicates
// the results across all registered adapters in stable order (project files first, then user files).
// Only files that exist are listed; nothing is read.
import { readdir, stat } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import type { RuleFile } from "@suco/protocol";

/** Folders above the working folder looked at for ancestor-walking providers, at most. */
const MAX_PARENTS = 8;

const CLAUDE_FILES = ["CLAUDE.md", "CLAUDE.local.md", join(".claude", "CLAUDE.md")];
/** In order of precedence: the first that exists is the one Codex reads. */
const CODEX_FILES = ["AGENTS.override.md", "AGENTS.md"];
const ANTIGRAVITY_PROJECT_FILES = [
  "AGENTS.md",
  "GEMINI.md",
  join(".agents", "AGENTS.md"),
  join(".agents", "GEMINI.md"),
];
const ANTIGRAVITY_USER_FILES = [
  join(".gemini", "AGENTS.md"),
  join(".gemini", "GEMINI.md"),
  join(".gemini", "config", "AGENTS.md"),
  join(".gemini", "config", "GEMINI.md"),
];

async function exists(path: string, kind: "file" | "any" = "file"): Promise<boolean> {
  try {
    const info = await stat(path);
    return kind === "any" || info.isFile();
  } catch {
    return false;
  }
}

/** `dir` and its parents, outermost first, stopping before `home` and after `MAX_PARENTS`. */
function folders(dir: string, home: string): string[] {
  const out: string[] = [];
  for (let i = 0; i <= MAX_PARENTS && dir !== home; i++) {
    out.unshift(dir);
    if (dir === parse(dir).root) break;
    dir = dirname(dir);
  }
  return out;
}

/** The nearest folder at or above `dir` that holds `.git`, `null` when none does. */
async function repositoryTop(dir: string): Promise<string | null> {
  for (;;) {
    if (await exists(join(dir, ".git"), "any")) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `top`, the folders under it on the way to `dir`, and `dir` itself, outermost first. */
function between(top: string, dir: string): string[] {
  const out: string[] = [];
  for (let d = dir; ; d = dirname(d)) {
    out.unshift(d);
    if (d === top || dirname(d) === d) break;
  }
  return out;
}

async function firstExisting(dir: string, names: readonly string[]): Promise<string | null> {
  for (const name of names) if (await exists(join(dir, name))) return join(dir, name);
  return null;
}

/** Claude Code's instruction files: `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md` up to home, plus `~/.claude/CLAUDE.md`. */
export async function claudeRuleFiles({ cwd, home }: { cwd: string | null; home: string }): Promise<RuleFile[]> {
  const out: RuleFile[] = [];
  if (cwd !== null) {
    for (const dir of folders(cwd, home)) {
      for (const name of CLAUDE_FILES) {
        const path = join(dir, name);
        if (await exists(path)) out.push({ path, scope: "project", providers: ["claude"] });
      }
    }
  }
  const user = join(home, ".claude", "CLAUDE.md");
  if (await exists(user)) out.push({ path: user, scope: "user", providers: ["claude"] });
  return out;
}

/** Codex's instruction files: one per folder from repo top down to `cwd` (`AGENTS.override.md` over `AGENTS.md`), plus `codexHome`. */
export async function codexRuleFiles({
  cwd,
  codexHome,
}: {
  cwd: string | null;
  codexHome: string;
}): Promise<RuleFile[]> {
  const out: RuleFile[] = [];
  if (cwd !== null) {
    const top = await repositoryTop(cwd);
    const dirs = top === null ? [cwd] : between(top, cwd);
    for (const dir of dirs) {
      const path = await firstExisting(dir, CODEX_FILES);
      if (path) out.push({ path, scope: "project", providers: ["codex"] });
    }
  }
  const user = await firstExisting(codexHome, CODEX_FILES);
  if (user) out.push({ path: user, scope: "user", providers: ["codex"] });
  return out;
}

async function markdownFilesIn(dir: string): Promise<string[]> {
  try {
    const names = (await readdir(dir)).filter((name) => name.endsWith(".md")).toSorted();
    const out: string[] = [];
    for (const name of names) {
      const path = join(dir, name);
      if (await exists(path)) out.push(path);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Antigravity's instruction files: from repository root down to `cwd` (`AGENTS.md`, `GEMINI.md`,
 * `.agents/{AGENTS,GEMINI}.md`, `.agents/rules/*.md`), plus user files under `~/.gemini/` and `~/.gemini/config/`.
 */
export async function antigravityRuleFiles({ cwd, home }: { cwd: string | null; home: string }): Promise<RuleFile[]> {
  const out: RuleFile[] = [];
  if (cwd !== null) {
    const top = await repositoryTop(cwd);
    const dirs = top === null ? [cwd] : between(top, cwd);
    for (const dir of dirs) {
      for (const rel of ANTIGRAVITY_PROJECT_FILES) {
        const path = join(dir, rel);
        if (await exists(path)) out.push({ path, scope: "project", providers: ["antigravity"] });
      }
      for (const path of await markdownFilesIn(join(dir, ".agents", "rules"))) {
        out.push({ path, scope: "project", providers: ["antigravity"] });
      }
    }
  }
  for (const rel of ANTIGRAVITY_USER_FILES) {
    const path = join(home, rel);
    if (await exists(path)) out.push({ path, scope: "user", providers: ["antigravity"] });
  }
  for (const path of await markdownFilesIn(join(home, ".gemini", "config", "rules"))) {
    out.push({ path, scope: "user", providers: ["antigravity"] });
  }
  return out;
}

/**
 * Aggregates rule files reported by multiple adapters: project files first, then user files, preserving first-seen
 * order and merging `providers` when multiple adapters read the same file in the same scope.
 */
export function mergeRuleFiles(lists: readonly (readonly RuleFile[])[]): RuleFile[] {
  const project = new Map<string, RuleFile>();
  const user = new Map<string, RuleFile>();
  for (const list of lists) {
    for (const file of list) {
      const target = file.scope === "project" ? project : user;
      const existing = target.get(file.path);
      if (!existing) {
        target.set(file.path, { path: file.path, scope: file.scope, providers: [...new Set(file.providers)] });
        continue;
      }
      for (const p of file.providers) {
        if (!existing.providers.includes(p)) existing.providers.push(p);
      }
    }
  }
  return [...project.values(), ...user.values()];
}
