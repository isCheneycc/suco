import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { makeTempDir } from "../temp.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { deferred } from "../testing/fixtures.ts";
import { FileIndex } from "./fileIndex.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, string>): string {
  const dir = makeTempDir("suco-files-");
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function index(now = () => Date.now()) {
  return new FileIndex({ supervisor: new ProcessSupervisor(openDatabase(":memory:"), () => {}), now });
}

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });

describe("file index", () => {
  test("in a git repository: tracked and untracked files, not ignored ones", async () => {
    const dir = folder({
      ".gitignore": "dist/\n",
      "src/host.ts": "",
      "src/notes 中文.md": "",
      "dist/host.mjs": "",
      "new.txt": "",
    });
    git(dir, "init", "-q");
    git(dir, "add", ".gitignore", "src");
    const all = await index().search(dir, "", 100);
    assert.deepEqual(all.paths.toSorted(), [".gitignore", "new.txt", "src/host.ts", "src/notes 中文.md"]);
    assert.equal(all.truncated, false);
    assert.deepEqual((await index().search(dir, "host", 10)).paths, ["src/host.ts"]);
  });

  test("outside git: the folder's files, without dependency folders", async () => {
    const dir = folder({ "a.ts": "", "lib/b.ts": "", "node_modules/x/index.js": "", "lib/.git/HEAD": "" });
    assert.deepEqual((await index().search(dir, "", 100)).paths, ["a.ts", "lib/b.ts"]);
  });

  test("a folder that cannot be read fails rather than looking empty", async () => {
    await assert.rejects(index().search(join(tmpdir(), "suco-files-missing-folder"), "", 10));
  });

  test("a listing is reused for a while, then taken again", async () => {
    let clock = 0;
    const files = index(() => clock);
    const dir = folder({ "one.ts": "" });
    assert.deepEqual((await files.search(dir, "", 10)).paths, ["one.ts"]);
    writeFileSync(join(dir, "two.ts"), "");
    clock = 5_000;
    assert.deepEqual((await files.search(dir, "", 10)).paths, ["one.ts"]);
    clock = 20_000;
    assert.deepEqual((await files.search(dir, "", 10)).paths, ["one.ts", "two.ts"]);
  });
  test("a git that cannot start is a failure, not a walk that would show ignored files", async () => {
    const dir = folder({ "a.txt": "" });
    const supervisor = new ProcessSupervisor(openDatabase(":memory:"), () => {});
    supervisor.run = () => Promise.reject(new Error("spawn git ENOENT"));
    await assert.rejects(new FileIndex({ supervisor }).search(dir, "", 10), /could not start: spawn git ENOENT/);
  });
});

test("scratch search cannot discover an enclosing repository or inherit its ignore rules", async () => {
  const dir = folder({ ".gitignore": "scratch/\n", "scratch/local.ts": "ok", "outside.ts": "outside" });
  git(dir, "init", "-q");
  const files = index();
  const scratch = join(dir, "scratch");
  assert.deepEqual((await files.search(scratch, "", 10, true)).paths, ["local.ts"]);
});

test("P2-04: invalidate and fresh bypass stale 10s cache on nested create, rename, and delete", async () => {
  let clock = 1_000;
  const files = index(() => clock);
  const dir = folder({ "src/existing.ts": "1" });
  git(dir, "init", "-q");
  git(dir, "add", "src/existing.ts");

  // Initial miss inside existing src/ subdirectory.
  assert.deepEqual((await files.search(dir, "newFeature.ts", 10, false, "v1")).paths, []);

  // Create newFeature.ts inside src/ within TTL while version stays "v1".
  writeFileSync(join(dir, "src/newFeature.ts"), "export const x = 1;");
  clock += 1_000;
  // Cached result is still stale without invalidation or fresh flag.
  assert.deepEqual((await files.search(dir, "newFeature.ts", 10, false, "v1")).paths, []);

  // fresh=true immediately finds the new file and updates cache.
  assert.deepEqual((await files.search(dir, "newFeature.ts", 10, false, "v1", true)).paths, ["src/newFeature.ts"]);

  // Rename and invalidate(dir): same query without changing keyword immediately reflects rename.
  renameSync(join(dir, "src/newFeature.ts"), join(dir, "src/renamedFeature.ts"));
  files.invalidate(dir);
  assert.deepEqual((await files.search(dir, "newFeature.ts", 10, false, "v1")).paths, []);
  assert.deepEqual((await files.search(dir, "renamedFeature.ts", 10, false, "v1")).paths, ["src/renamedFeature.ts"]);

  // Delete and invalidate parent directory: subdirectory cache is also cleared.
  const sub = join(dir, "src");
  assert.deepEqual((await files.search(sub, "renamedFeature.ts", 10, false, "v1")).paths, ["renamedFeature.ts"]);
  unlinkSync(join(dir, "src/renamedFeature.ts"));
  files.invalidate(dir);
  assert.deepEqual((await files.search(sub, "renamedFeature.ts", 10, false, "v1")).paths, []);
});

test("P2-04: invalidate during an in-flight listing prevents stale results from sticking in cache", async () => {
  let clock = 1_000;
  const dir = folder({ "src/a.ts": "1" });
  const supervisor = new ProcessSupervisor(openDatabase(":memory:"), () => {});
  const gate = deferred();
  let calls = 0;
  supervisor.run = async (spec) => {
    if (spec.args?.includes("--deleted")) {
      return { code: 0, stdout: "", stderr: "", timedOut: false, signal: null };
    }
    calls++;
    if (calls === 1) {
      await gate.promise;
      return { code: 0, stdout: "src/a.ts\0", stderr: "", timedOut: false, signal: null };
    }
    return { code: 0, stdout: "src/a.ts\0src/fresh.ts\0", stderr: "", timedOut: false, signal: null };
  };
  const files = new FileIndex({ supervisor, now: () => clock });
  const first = files.search(dir, "fresh", 10, false, "v1");
  // Invalidation arrives while first listing is still running.
  files.invalidate(dir);
  gate.resolve();
  assert.deepEqual((await first).paths, []);
  // Next search must not reuse the invalidated in-flight listing.
  assert.deepEqual((await files.search(dir, "fresh", 10, false, "v1")).paths, ["src/fresh.ts"]);
  assert.equal(calls, 2);
});

test("validateListing rejection fails coalesced concurrent waiters and evicts the cached entry", async () => {
  const dir = folder({ "src/a.ts": "1" });
  const supervisor = new ProcessSupervisor(openDatabase(":memory:"), () => {});
  const gate = deferred();
  let calls = 0;
  supervisor.run = async (spec) => {
    if (spec.args?.includes("--deleted")) {
      return { code: 0, stdout: "", stderr: "", timedOut: false, signal: null };
    }
    calls++;
    if (calls === 1) {
      await gate.promise;
      return { code: 0, stdout: "temporary.txt\0", stderr: "", timedOut: false, signal: null };
    }
    return { code: 0, stdout: "real.txt\0", stderr: "", timedOut: false, signal: null };
  };
  const files = new FileIndex({ supervisor });
  const first = files.search(dir, "", 10, false, "v1", false, () => {
    throw new Error("workspace changed");
  });
  const second = files.search(dir, "", 10, false, "v1", false, () => {});
  gate.resolve();
  await assert.rejects(first, /workspace changed/);
  await assert.rejects(second, /workspace changed/);
  assert.deepEqual((await files.search(dir, "", 10, false, "v1")).paths, ["real.txt"]);
  assert.equal(calls, 2);
});

test("R1-9: unstaged deletion and rename of committed tracked files vanish immediately on invalidate / fresh", async () => {
  let clock = 1_000;
  const files = index(() => clock);
  const dir = folder({ "src/keep.ts": "keep", "src/deleteMe.ts": "del", "src/renameMe.ts": "ren" });
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@suco.dev");
  git(dir, "config", "user.name", "Suco Test");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "initial");

  assert.deepEqual((await files.search(dir, "", 20, false, "v1")).paths.toSorted(), [
    "src/deleteMe.ts",
    "src/keep.ts",
    "src/renameMe.ts",
  ]);

  // Unstaged delete of a committed tracked file.
  unlinkSync(join(dir, "src/deleteMe.ts"));
  assert.deepEqual((await files.search(dir, "deleteMe", 20, false, "v1", true)).paths, []);

  // Unstaged rename of a committed tracked file (old path disappears, new path appears).
  renameSync(join(dir, "src/renameMe.ts"), join(dir, "src/renamedNow.ts"));
  files.invalidate(dir);
  assert.deepEqual((await files.search(dir, "renameMe", 20, false, "v1")).paths, []);
  assert.deepEqual((await files.search(dir, "renamedNow", 20, false, "v1")).paths, ["src/renamedNow.ts"]);
  assert.deepEqual((await files.search(dir, "", 20, false, "v1")).paths.toSorted(), [
    "src/keep.ts",
    "src/renamedNow.ts",
  ]);
});
