import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, parseVersion } from "./versions.ts";

test("parses CLI version output and compares numerically", () => {
  assert.equal(parseVersion("2.1.337 (Claude Code)"), "2.1.337");
  assert.equal(parseVersion("codex-cli 0.172.0"), "0.172.0");
  assert.equal(parseVersion("no version here"), null);
  assert.equal(compareVersions("2.1.337", "2.1.40"), 1);
  assert.equal(compareVersions("0.172.0", "0.172.0"), 0);
  assert.equal(compareVersions("0.99.9", "0.172.0"), -1);
});
