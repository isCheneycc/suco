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
  assert.equal(cold.commands.find((c) => c.name === "linked-skill")?.description, "outside");
  assert.ok(!JSON.stringify(cold.commands).includes("body"));
  assert.ok(!JSON.stringify(cold.commands).includes(root));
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
  const blank = await antigravityCommands(workspace, () => [{ ...advertised, description: "" }], home);
  assert.equal(blank.commands[0]?.description, ""); // The advertised user skill wins over the link.
  const linked = await antigravityCommands(workspace, () => [{ ...advertised, description: "" }], join(root, "empty"));
  assert.equal(linked.commands[0]?.description, "outside");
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
  add(join(nested, "demo"), "name: private-name\ndescription: private");
  symlinkSync(join(nested, "demo"), join(dir, "demo"));
  const result = await antigravityCommands(root, () => null, join(root, "empty"));
  assert.equal(result.error, null);
  const link = result.commands[0];
  assert.ok(link?.kind === "skillFile");
  assert.equal(link.path, ".agent/skills/demo/SKILL.md");
  assert.equal(link.description, "");
  assert.ok(link.identity && /^file:[a-f0-9]{32}$/.test(link.identity));
  assert.ok(!JSON.stringify(result.commands).includes("subrepo"), "identity must not leak nested checkout path");
  assert.deepEqual(
    result.commands.map((c) => [c.name, c.kind]),
    [["demo", "skillFile"]],
  );
});

test("linked skill metadata errors retain the project path without following a second file link", async (t) => {
  const root = makeTempDir("suco-skills-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  const dir = join(workspace, ".agents/skills");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, "redirect"));
  add(join(root, "other"), "name: other\ndescription: private");
  symlinkSync(join(root, "other/SKILL.md"), join(root, "redirect/SKILL.md"));
  symlinkSync(join(root, "redirect"), join(dir, "demo"));
  const result = await antigravityCommands(workspace, () => [], root);
  assert.match(result.error ?? "", /demo\/SKILL.md/);
  assert.equal(result.commands[0]?.description, "");
  assert.equal(result.commands[0]?.kind, "skillFile");
});

test("skills and non-nested external links expose opaque sha256 identities matching ACP-advertised entries", async (t) => {
  const root = makeTempDir("suco-skills-id-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  const dir = join(workspace, ".agents/skills");
  mkdirSync(dir, { recursive: true });
  add(join(dir, "local-skill"), "name: local-skill\ndescription: Local");
  add(join(root, "hub/ext"), "name: ext\ndescription: External");
  symlinkSync(join(root, "hub/ext"), join(dir, "ext"));

  const cold = await antigravityCommands(workspace, () => null, join(root, "empty"));
  const local = cold.commands.find((c) => c.name === "local-skill");
  const ext = cold.commands.find((c) => c.name === "ext");
  assert.ok(local?.identity && /^file:[a-f0-9]{32}$/.test(local.identity));
  assert.ok(ext?.identity && /^file:[a-f0-9]{32}$/.test(ext.identity));
  assert.notEqual(local.identity, ext.identity);
  assert.ok(!JSON.stringify(cold.commands).includes(root), "identity must not leak absolute path");

  const active = await antigravityCommands(
    workspace,
    () => [{ name: "local-skill", kind: "command", description: "", source: "antigravity", argumentHint: null }],
    join(root, "empty"),
  );
  // R1-6: ACP only reports command names, so ACP-advertised commands must NOT claim a disk-scanned file identity.
  assert.equal(active.commands.find((c) => c.name === "local-skill")?.identity, undefined);
  // Unshadowed external project symlinks keep their verified file identity.
  assert.equal(active.commands.find((c) => c.name === "ext")?.identity, ext.identity);
});
