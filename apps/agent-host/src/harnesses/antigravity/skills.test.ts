import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "../../temp.ts";
import { antigravityCommands } from "./skills.ts";

function add(folder: string, header: string) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), "---\n" + header + "\n---\nbody");
}

test("passive discovery keeps project and global precedence and only offers external links as local references", async (t) => {
  const root = makeTempDir("suco-skills-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const workspace = join(root, "repo");
  const dir = join(workspace, ".agents", "skills");
  add(join(home, ".gemini/config/skills/shared"), "name: shared");
  add(join(home, ".gemini/config/skills/user"), "name: personal");
  add(join(dir, "alias"), 'name: "shared"\ndescription: >-\n  Project\n  description');
  add(join(dir, "bad"), "name: [");
  add(join(root, "hub"), "name: external\ndescription: outside");
  symlinkSync(join(root, "hub"), join(dir, "linked-skill"));
  add(join(home, ".gemini/config/skills/linked-skill"), "name: linked-skill");
  const cold = await antigravityCommands(workspace, () => null, home);
  assert.match(cold.error ?? "", /bad\/SKILL.md/);
  assert.deepEqual(cold.commands.map((c) => c.name).toSorted(), ["linked-skill", "personal", "shared"]);
  assert.equal(cold.commands.find((c) => c.name === "shared")?.description, "Project description");
  assert.equal(cold.commands.find((c) => c.name === "linked-skill")?.kind, "skillFile");
  assert.equal(JSON.stringify(cold).includes("outside"), false);
  const global = await antigravityCommands(null, () => null, home);
  assert.deepEqual(global.commands.map((c) => c.name).toSorted(), ["linked-skill", "personal", "shared"]);
  assert.equal(global.error, null);
  const empty = await antigravityCommands(workspace, () => [], home);
  assert.deepEqual(
    empty.commands.map((c) => c.kind),
    ["skillFile"],
  );
  const advertised = {
    name: "linked-skill",
    kind: "command" as const,
    description: "ACP",
    source: "antigravity",
    argumentHint: null,
  };
  const active = await antigravityCommands(workspace, () => [advertised, advertised], home);
  assert.deepEqual(
    active.commands.map((c) => [c.name, c.kind, c.description]),
    [["linked-skill", "skill", "ACP"]],
  );
});

test("a link into a nested checkout exposes only a project file reference", async (t) => {
  const root = makeTempDir("suco-skills-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, ".agent/skills");
  const nested = join(root, "subrepo");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(nested, ".git"), { recursive: true });
  add(join(nested, "demo"), "name: private-name");
  symlinkSync(join(nested, "demo"), join(dir, "demo"));
  const result = await antigravityCommands(root, () => null, join(root, "empty"));
  assert.equal(result.error, null);
  const link = result.commands[0];
  assert.ok(link?.kind === "skillFile");
  assert.equal(link.path, ".agent/skills/demo/SKILL.md");
  assert.deepEqual(
    result.commands.map((c) => [c.name, c.kind]),
    [["demo", "skillFile"]],
  );
});
