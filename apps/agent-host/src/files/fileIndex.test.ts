import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { makeTempDir } from "../temp.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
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
