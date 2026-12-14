import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { makeTempDir } from "../temp.ts";
import { antigravityRuleFiles, claudeRuleFiles, codexRuleFiles, mergeRuleFiles } from "./files.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tree(files: string[]): string {
  const root = realpathSync(makeTempDir("suco-rules-"));
  dirs.push(root);
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "");
  }
  return root;
}

test("Codex: the repository's top down, the override over AGENTS.md; Claude: up to home; then user files", async () => {
  const root = tree([
    "home/AGENTS.md",
    "home/.claude/CLAUDE.md",
    "home/.codex/AGENTS.md",
    "home/.codex/AGENTS.override.md",
    "home/outside/AGENTS.md",
    "home/outside/CLAUDE.md",
    "home/outside/repo/.git/HEAD",
    "home/outside/repo/AGENTS.md",
    "home/outside/repo/app/AGENTS.md",
    "home/outside/repo/app/AGENTS.override.md",
    "home/outside/repo/app/CLAUDE.md",
    "home/outside/repo/app/.claude/CLAUDE.md",
  ]);
  const home = join(root, "home");
  const cwd = join(home, "outside", "repo", "app");
  const files = mergeRuleFiles([
    await codexRuleFiles({ cwd, codexHome: join(home, ".codex") }),
    await claudeRuleFiles({ cwd, home }),
  ]);
  assert.deepEqual(
    files.map((f) => [f.path.slice(home.length + 1), f.scope, f.providers.join()]),
    [
      ["outside/repo/AGENTS.md", "project", "codex"],
      ["outside/repo/app/AGENTS.override.md", "project", "codex"],
      ["outside/CLAUDE.md", "project", "claude"],
      ["outside/repo/app/CLAUDE.md", "project", "claude"],
      ["outside/repo/app/.claude/CLAUDE.md", "project", "claude"],
      [".codex/AGENTS.override.md", "user", "codex"],
      [".claude/CLAUDE.md", "user", "claude"],
    ],
  );
});

test("outside a repository Codex reads the working folder alone", async () => {
  const root = tree(["home/work/AGENTS.md", "home/work/app/AGENTS.md"]);
  const home = join(root, "home");
  const files = await codexRuleFiles({ cwd: join(home, "work", "app"), codexHome: join(home, ".codex") });
  assert.deepEqual(
    files.map((f) => f.path.slice(home.length + 1)),
    ["work/app/AGENTS.md"],
  );
});

test("Codex's repository top may be the home folder itself, or far above the working folder", async () => {
  const root = tree(["home/.git/HEAD", "home/AGENTS.md", "home/a/b/c/d/e/f/g/h/i/j/AGENTS.md"]);
  const home = join(root, "home");
  const cwd = join(home, "a/b/c/d/e/f/g/h/i/j");
  const files = await codexRuleFiles({ cwd, codexHome: join(root, "codex") });
  assert.deepEqual(
    files.map((f) => f.path.slice(home.length + 1)),
    ["AGENTS.md", "a/b/c/d/e/f/g/h/i/j/AGENTS.md"],
  );
});

test("without a project only user files apply", async () => {
  const root = tree(["home/.claude/CLAUDE.md"]);
  const home = join(root, "home");
  const files = mergeRuleFiles([
    await codexRuleFiles({ cwd: null, codexHome: join(home, ".codex") }),
    await claudeRuleFiles({ cwd: null, home }),
  ]);
  assert.deepEqual(
    files.map((f) => f.scope),
    ["user"],
  );
});

test("mergeRuleFiles deduplicates shared paths across providers and keeps project before user", () => {
  const merged = mergeRuleFiles([
    [
      { path: "/repo/AGENTS.md", scope: "project", providers: ["codex"] },
      { path: "/home/.codex/AGENTS.md", scope: "user", providers: ["codex"] },
    ],
    [
      { path: "/repo/AGENTS.md", scope: "project", providers: ["opencode"] },
      { path: "/repo/GEMINI.md", scope: "project", providers: ["gemini"] },
      { path: "/home/.gemini/GEMINI.md", scope: "user", providers: ["gemini"] },
    ],
  ]);
  assert.deepEqual(merged, [
    { path: "/repo/AGENTS.md", scope: "project", providers: ["codex", "opencode"] },
    { path: "/repo/GEMINI.md", scope: "project", providers: ["gemini"] },
    { path: "/home/.codex/AGENTS.md", scope: "user", providers: ["codex"] },
    { path: "/home/.gemini/GEMINI.md", scope: "user", providers: ["gemini"] },
  ]);
});

test("Antigravity: repo root down to cwd (AGENTS/GEMINI/.agents/rules) plus ~/.gemini user rules, deduplicated with Codex", async () => {
  const root = tree([
    "home/.codex/AGENTS.md",
    "home/.gemini/AGENTS.md",
    "home/.gemini/GEMINI.md",
    "home/.gemini/config/AGENTS.md",
    "home/.gemini/config/GEMINI.md",
    "home/.gemini/config/rules/b.md",
    "home/.gemini/config/rules/a.md",
    "home/.gemini/config/rules/ignore.txt",
    "home/outside/AGENTS.md",
    "home/outside/repo/.git/HEAD",
    "home/outside/repo/AGENTS.md",
    "home/outside/repo/GEMINI.md",
    "home/outside/repo/.agents/AGENTS.md",
    "home/outside/repo/.agents/GEMINI.md",
    "home/outside/repo/.agents/rules/02-style.md",
    "home/outside/repo/.agents/rules/01-arch.md",
    "home/outside/repo/app/GEMINI.md",
  ]);
  const home = join(root, "home");
  const cwd = join(home, "outside", "repo", "app");
  const merged = mergeRuleFiles([
    await codexRuleFiles({ cwd, codexHome: join(home, ".codex") }),
    await antigravityRuleFiles({ cwd, home }),
  ]);
  assert.deepEqual(
    merged.map((f) => [f.path.slice(home.length + 1), f.scope, f.providers.join()]),
    [
      ["outside/repo/AGENTS.md", "project", "codex,antigravity"],
      ["outside/repo/GEMINI.md", "project", "antigravity"],
      ["outside/repo/.agents/AGENTS.md", "project", "antigravity"],
      ["outside/repo/.agents/GEMINI.md", "project", "antigravity"],
      ["outside/repo/.agents/rules/01-arch.md", "project", "antigravity"],
      ["outside/repo/.agents/rules/02-style.md", "project", "antigravity"],
      ["outside/repo/app/GEMINI.md", "project", "antigravity"],
      [".codex/AGENTS.md", "user", "codex"],
      [".gemini/AGENTS.md", "user", "antigravity"],
      [".gemini/GEMINI.md", "user", "antigravity"],
      [".gemini/config/AGENTS.md", "user", "antigravity"],
      [".gemini/config/GEMINI.md", "user", "antigravity"],
      [".gemini/config/rules/a.md", "user", "antigravity"],
      [".gemini/config/rules/b.md", "user", "antigravity"],
    ],
  );

  // Without a project only user files apply.
  const userOnly = await antigravityRuleFiles({ cwd: null, home });
  assert.ok(userOnly.length > 0 && userOnly.every((f) => f.scope === "user"));
});
