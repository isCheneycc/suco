import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { resolveCheckout } from "../workspaces/checkoutIdentity.ts";
import { makeTempDir } from "../temp.ts";
import { ProcessSupervisor } from "../processes/supervisor.ts";
import { openDatabase } from "../storage/db.ts";
import { GitStatusReader, parseNumstat, parseStatus } from "./status.ts";

const checkout = (path: string) => resolveCheckout({ path, kind: "local", environmentId: "test" });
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

test("composer branch info distinguishes plain folders, unborn branches, commits and detached HEAD", async () => {
  const r = reader(),
    dir = repo();
  const plain = makeTempDir("suco-plain-");
  cleanup.push(() => rmSync(plain, { recursive: true, force: true }));
  assert.equal(await r.branchInfo(checkout(realpathSync(plain))), null);
  assert.deepEqual(await r.branchInfo(checkout(dir)), { branch: "main", head: null, atRoot: true });
  git(dir, "commit", "--allow-empty", "-qm", "start");
  const attached = await r.branchInfo(checkout(dir));
  assert.equal(attached?.branch, "main");
  assert.match(attached!.head!, /^[a-f0-9]{40,64}$/);
  git(dir, "checkout", "-q", "--detach");
  assert.deepEqual(await r.branchInfo(checkout(dir)), { ...attached, branch: null });
});

describe("git status reader", () => {
  test("outside a repository: null", async () => {
    const dir = realpathSync(makeTempDir("suco-nogit-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    assert.equal(await reader().status(checkout(dir)), null);
  });

  test("before the first commit, then with changes against HEAD", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
    git(dir, "add", "a.txt");
    const r = reader();
    assert.deepEqual(await r.status(checkout(dir)), {
      top: dir,
      branch: "main",
      head: null,
      added: 2,
      removed: 0,
      files: 1,
    });
    git(dir, "commit", "-q", "-m", "first");
    writeFileSync(join(dir, "a.txt"), "one\n");
    writeFileSync(join(dir, "new.txt"), "x\n");
    const status = await r.status(checkout(dir));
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

  test(
    "working files and staging notify only active leases, including shared checkouts",
    { timeout: 10000 },
    async () => {
      const dir = repo();
      const identity = resolveCheckout({ path: dir, kind: "local", environmentId: "test" });
      assert.equal(identity.kind, "git");
      const r = reader();
      let called = 0;
      const off = r.watchChanges(identity, () => called++);
      let other!: () => void;
      const files = new Promise<void>((resolve) => {
        other = r.watchChanges(identity, resolve);
      });
      off();
      // The initial inventory follows subscription, before editing the working copy.
      await r.status(checkout(dir));
      writeFileSync(join(dir, "a.txt"), "one\n");
      await files;
      assert.equal(called, 0);
      let last!: () => void;
      const index = new Promise<void>((resolve) => {
        last = r.watchChanges(identity, resolve);
      });
      other();
      git(dir, "add", "a.txt");
      await index;
      last();
      last();
    },
  );
});
