import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { makeTempDir } from "./temp.ts";

function sandbox(t: TestContext): string {
  const dir = makeTempDir("suco-cleanup-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function child(tmp: string, end = "") {
  const script = `
    import { writeSync } from "node:fs";
    import { makeTempDir } from ${JSON.stringify(new URL("./temp.ts", import.meta.url).href)};
    writeSync(1, makeTempDir("suco-fixture-"));
    ${end}
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TMPDIR: tmp },
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return result;
}

test("the exit hook cleans even when setup throws before registering a teardown", (t) => {
  const dir = sandbox(t);
  for (const end of ["", 'throw new Error("setup failed")']) {
    const result = child(dir, end);
    assert.equal(result.status, end ? 1 : 0, result.stderr);
    if (end) assert.match(result.stderr, /setup failed/);
    assert.ok(result.stdout.startsWith(dir));
    assert.equal(existsSync(dirname(dirname(result.stdout))), false);
  }
});

test("the next process reclaims SIGKILL leftovers without following links or touching live runs", (t) => {
  const dir = sandbox(t);
  const killed = child(dir, 'process.kill(process.pid, "SIGKILL")');
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  assert.ok(existsSync(killed.stdout));
  const run = dirname(dirname(killed.stdout));
  const base = dirname(run);
  const live = join(base, `run-${process.pid}-abcdef`, "owned-v1");
  mkdirSync(live, { recursive: true, mode: 0o700 });
  const keep = join(dir, "suco-scratch-abcdef");
  mkdirSync(keep);
  writeFileSync(join(keep, "keep"), "belongs to somebody else");
  symlinkSync(keep, join(killed.stdout, "link"));
  const unmarked = mkdtempSync(run.slice(0, -6));
  symlinkSync(keep, join(unmarked, "owned-v1"));
  const next = child(dir);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stderr, "");
  assert.equal(existsSync(run), false);
  assert.ok(existsSync(live));
  assert.ok(existsSync(join(unmarked, "owned-v1")));
  assert.deepEqual(readdirSync(keep), ["keep"]);
});

test("a symlink in place of the private namespace is refused", (t) => {
  const dir = sandbox(t);
  const outside = sandbox(t);
  symlinkSync(outside, join(dir, `suco-tmp-${process.getuid?.()}`));
  const result = child(dir);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unsafe Suco temporary directory/);
  assert.deepEqual(readdirSync(outside), []);
});
