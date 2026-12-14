import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { makeTempDir } from "../temp.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { GitStatusReader, parseNumstat, parseStatus } from "./status.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const done of cleanup.splice(0)) done();
});

function repo(): string {
  const dir = realpathSync(makeTempDir("suco-git-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgSign=false", ...args], {
    cwd: dir,
    stdio: "ignore",
  });

function reader(debounceMs = 20) {
  const r = new GitStatusReader({
    supervisor: new ProcessSupervisor(openDatabase(":memory:"), () => {}),
    log: () => {},
    debounceMs,
  });
  cleanup.push(() => r.close());
  return r;
}

describe("git status parsing", () => {
  test("branch, head, and files of every kind, a rename counted once", () => {
    const out = [
      "# branch.oid 0123456789abcdef",
      "# branch.head feature/x",
      "1 .M N... 100644 100644 100644 a b src/a.ts",
      "2 R. N... 100644 100644 100644 a b R100 new name.ts",
      "old name.ts",
      "u UU N... 1 2 3 4 a b c conflict.ts",
      "? untracked 中文.md",
      "! ignored.log",
      "",
    ].join("\0");
    assert.deepEqual(parseStatus(out), { branch: "feature/x", oid: "0123456789abcdef", files: 4 });
  });

  test("before the first commit and on a detached HEAD", () => {
    assert.deepEqual(parseStatus("# branch.oid (initial)\0# branch.head main\0"), {
      branch: "main",
      oid: null,
      files: 0,
    });
    assert.equal(parseStatus("# branch.oid abc\0# branch.head (detached)\0").branch, null);
  });

  test("numstat sums lines and skips binary files", () => {
    assert.deepEqual(parseNumstat("3\t1\ta.ts\0-\t-\timage.png\x000\t7\tb.ts\0"), { added: 3, removed: 8 });
  });
});

describe("git status reader", () => {
  test("outside a repository: null", async () => {
    const dir = realpathSync(makeTempDir("suco-nogit-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    assert.equal(await reader().status(dir), null);
  });

  test("before the first commit, then with changes against HEAD", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
    git(dir, "add", "a.txt");
    const r = reader();
    assert.deepEqual(await r.status(dir), { top: dir, branch: "main", head: null, added: 2, removed: 0, files: 1 });
    git(dir, "commit", "-q", "-m", "first");
    writeFileSync(join(dir, "a.txt"), "one\n");
    writeFileSync(join(dir, "new.txt"), "x\n");
    const status = await r.status(dir);
    assert.equal(status?.branch, "main");
    assert.match(status?.head ?? "", /^[0-9a-f]{7}$/);
    assert.deepEqual(
      { added: status?.added, removed: status?.removed, files: status?.files },
      {
        added: 0,
        removed: 1,
        files: 2,
      },
    );
  });

  test("says when .git changes", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "one\n");
    const r = reader();
    await r.status(dir);
    const changed = new Promise<string>((resolve) => r.onChanged(resolve));
    git(dir, "add", "a.txt");
    assert.equal(await changed, dir);
  });
});
