import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { checkout, createGitTestEnv, git, gitCheckout, type GitTestEnv, write } from "./gitTestEnv.ts";
import { createTrailingDebounce, GitStatusReader, type GitStatusOptions, parseNumstat, parseStatus } from "./status.ts";

function reader(env: GitTestEnv, options?: Omit<GitStatusOptions, "supervisor" | "log">) {
  const r = new GitStatusReader({
    supervisor: env.supervisor,
    log: () => {},
    debounceMs: 20,
    ...options,
  });
  env.onClose(() => r.close());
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

test("composer branch info distinguishes plain folders, unborn branches, commits and detached HEAD", async (t) => {
  const env = createGitTestEnv(t);
  const r = reader(env);
  const dir = env.initRepo();
  const plain = env.temp();
  assert.equal(await r.branchInfo(checkout(plain)), null);
  assert.deepEqual(await r.branchInfo(checkout(dir)), { branch: "main", head: null, atRoot: true });
  git(dir, "commit", "--allow-empty", "-qm", "start");
  const attached = await r.branchInfo(checkout(dir));
  assert.equal(attached?.branch, "main");
  assert.match(attached!.head!, /^[a-f0-9]{40,64}$/);
  git(dir, "checkout", "-q", "--detach");
  assert.deepEqual(await r.branchInfo(checkout(dir)), { ...attached, branch: null });
});

describe("git status reader", () => {
  test("outside a repository: null", async (t) => {
    const env = createGitTestEnv(t);
    const dir = env.temp();
    assert.equal(await reader(env).status(checkout(dir)), null);
  });

  test("before the first commit, then with changes against HEAD", async (t) => {
    const env = createGitTestEnv(t);
    const dir = env.initRepo();
    write(dir, { "a.txt": "one\ntwo\n" });
    git(dir, "add", "a.txt");
    const r = reader(env);
    assert.deepEqual(await r.status(checkout(dir)), {
      top: dir,
      branch: "main",
      head: null,
      added: 2,
      removed: 0,
      files: 1,
    });
    git(dir, "commit", "-q", "-m", "first");
    write(dir, { "a.txt": "one\n", "new.txt": "x\n" });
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
    async (t) => {
      const env = createGitTestEnv(t);
      const dir = env.initRepo();
      const identity = gitCheckout(dir);
      const r = reader(env);
      let called = 0;
      const off = r.watchChanges(identity, () => called++);
      let other!: () => void;
      const files = new Promise<void>((resolve) => {
        other = r.watchChanges(identity, () => resolve());
      });
      off();
      // The initial inventory follows subscription, before editing the working copy.
      await r.status(checkout(dir));
      write(dir, { "a.txt": "one\n" });
      await files;
      assert.equal(called, 0);
      let last!: () => void;
      const index = new Promise<void>((resolve) => {
        last = r.watchChanges(identity, () => resolve());
      });
      other();
      git(dir, "add", "a.txt");
      await index;
      last();
      last();
    },
  );

  test("gitignored working-tree files still notify watchers for live file previews", { timeout: 10000 }, async (t) => {
    const env = createGitTestEnv(t);
    const dir = env.initRepo();
    write(dir, { ".gitignore": "ignored/\n" });
    git(dir, "add", ".gitignore");
    git(dir, "commit", "-qm", "ignore rule");
    mkdirSync(join(dir, "ignored"), { recursive: true });
    const identity = gitCheckout(dir);
    const r = reader(env, { debounceMs: 20, maxWaitMs: 100 });
    let off!: () => void;
    const notified = new Promise<void>((resolve) => {
      off = r.watchChanges(identity, () => resolve());
    });
    await r.status(checkout(dir));
    write(dir, { "ignored/preview.log": "updated\n" });
    await notified;
    assert.equal((await r.status(checkout(dir)))?.files, 0);
    off();
  });

  test("watcher error tears down the group once, notifies watchLost, and isolates re-acquired leases", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const env = createGitTestEnv(t);
    const dir = env.initRepo();
    const identity = gitCheckout(dir);
    const watchers: Array<EventEmitter & { closes: number; close(): void }> = [];
    const r = reader(env, {
      debounceMs: 50,
      maxWaitMs: 120,
      watch: () => {
        const watcher = Object.assign(new EventEmitter(), {
          closes: 0,
          close() {
            watcher.closes++;
          },
        });
        watchers.push(watcher);
        return watcher;
      },
    });

    const seenA: Array<boolean | undefined> = [];
    const seenB: Array<boolean | undefined> = [];
    const stopA = r.watchChanges(identity, (lost) => seenA.push(lost));
    const stopB = r.watchChanges(identity, (lost) => seenB.push(lost));
    assert.equal(watchers.length, 2);

    // Queue a debounced change, then fail one watcher and trigger a second error on its sibling.
    watchers[0]!.emit("change", "change", "a.txt");
    watchers[0]!.emit("error", new Error("EIO"));
    watchers[1]!.emit("error", new Error("EIO"));

    assert.deepEqual(seenA, [true]);
    assert.deepEqual(seenB, [true]);
    assert.deepEqual(
      watchers.map((w) => w.closes),
      [1, 1],
    );
    // Pending debounce timer was cancelled and no automatic retry opened new watchers.
    t.mock.timers.tick(500);
    assert.deepEqual(seenA, [true]);
    assert.deepEqual(seenB, [true]);
    assert.equal(watchers.length, 2);

    // Re-acquiring opens a fresh group; stale stops from the failed group must not touch it.
    const seenC: Array<boolean | undefined> = [];
    const stopC = r.watchChanges(identity, (lost) => seenC.push(lost));
    assert.equal(watchers.length, 4);
    stopA();
    stopB();
    stopA();
    assert.deepEqual(
      watchers.slice(2).map((w) => w.closes),
      [0, 0],
    );

    watchers[2]!.emit("change", "change", "b.txt");
    t.mock.timers.tick(50);
    assert.deepEqual(seenC, [undefined]);
    assert.deepEqual(seenA, [true]);
    assert.deepEqual(seenB, [true]);

    stopC();
    assert.deepEqual(
      watchers.slice(2).map((w) => w.closes),
      [1, 1],
    );
  });
});

describe("trailing debounce with maxWait", () => {
  test("resets trailing window, caps sustained bursts at maxWait without double-fire, and cleans up on dispose", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    const debounce = createTrailingDebounce(() => calls++, 50, 120);

    // Burst resets trailing window rather than firing at the initial 50ms leading mark.
    debounce.schedule();
    t.mock.timers.tick(30);
    debounce.schedule();
    t.mock.timers.tick(30);
    assert.equal(calls, 0);
    t.mock.timers.tick(20);
    assert.equal(calls, 1);
    t.mock.timers.tick(200);
    assert.equal(calls, 1);

    // Sustained writes hit maxWait at 120ms and cancel the pending trailing timer (140ms).
    for (let i = 0; i < 4; i++) {
      debounce.schedule();
      t.mock.timers.tick(30);
    }
    assert.equal(calls, 2);
    t.mock.timers.tick(100);
    assert.equal(calls, 2);

    // Dispose clears both pending timers and ignores late callbacks.
    debounce.schedule();
    t.mock.timers.tick(20);
    debounce.dispose();
    debounce.schedule();
    t.mock.timers.tick(200);
    assert.equal(calls, 2);
  });
});
