import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "../temp.ts";
import { codexUpgradeCommand } from "./cliCommands.ts";
import { antigravityCommand } from "./antigravity/commands.ts";

test("a copied update command binds npm, node and the global prefix to the detected Codex", (t) => {
  const root = realpathSync(makeTempDir("suco-cli-commands-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prefix = join(root, "node 26");
  const module = join(prefix, "lib/node_modules");
  const bin = join(prefix, "bin");
  const file = join(module, "@openai/codex/bin/codex.js");
  const executable = join(bin, "codex");
  mkdirSync(join(module, "@openai/codex/bin"), { recursive: true });
  mkdirSync(join(module, "npm/bin"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(file, "");
  symlinkSync(file, executable);
  assert.equal(codexUpgradeCommand(executable), null);
  writeFileSync(join(module, "npm/bin/npm-cli.js"), "");
  assert.equal(codexUpgradeCommand(executable), null);
  writeFileSync(join(bin, "node"), "", { mode: 0o755 });
  assert.equal(
    codexUpgradeCommand(executable),
    `'${bin}/node' '${module}/npm/bin/npm-cli.js' install --global --prefix '${prefix}' @openai/codex@latest`,
  );
  rmSync(executable);
  writeFileSync(executable, "");
  assert.equal(codexUpgradeCommand(executable), null);
  assert.equal(codexUpgradeCommand(file), null);
  assert.equal(antigravityCommand("/another/bin/agy", "update", "/another/Cellar/antigravity/1/bin/agy"), null);
  assert.equal(antigravityCommand("/custom bin/agy", "update"), "'/custom bin/agy' update");
});
