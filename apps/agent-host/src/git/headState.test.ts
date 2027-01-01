import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createGitTestEnv, git, gitCheckout, write } from "./gitTestEnv.ts";
import { HEAD_STATE_ABSENT, readHeadStates, readIndexStates } from "./headState.ts";

const expectedHead = (dir: string, path: string, mode = "100644") =>
  `${mode}:${git(dir, "rev-parse", "--verify", `HEAD:${path}`).trim()}`;

describe("headState and indexState Git readers", () => {
  test("reads HEAD & stage-0 index across modes, special names, dir-vs-file, unmerged conflicts, and linked worktrees", async (t) => {
    const env = createGitTestEnv(t);
    const dir = env.initRepo();
    const special = [
      "-dash.txt",
      ":(glob)*.txt",
      "star * ? [a].txt",
      "tab\there.txt",
      "line\nbreak.txt",
      "quote ' \" $HOME $(false).txt",
      "中文 路径/子文件.md",
      "dir/nested.txt",
      "exec.sh",
      "conflict.txt",
    ];
    write(dir, Object.fromEntries(special.map((n) => [n, `v1:${n}\n`])));
    chmodSync(join(dir, "exec.sh"), 0o755);
    symlinkSync("-dash.txt", join(dir, "sym.lnk"));
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init");

    const wt = join(env.temp(), "wt");
    git(dir, "worktree", "add", "-q", "-b", "side", wt);
    write(wt, { "conflict.txt": "side\n", "wt-only.txt": "wt\n" });
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "side");

    write(dir, { "conflict.txt": "main\n" });
    git(dir, "add", "conflict.txt");
    git(dir, "commit", "-qm", "main");
    const headOid = git(dir, "rev-parse", "HEAD").trim();
    spawnSync("git", ["merge", "side"], { cwd: dir });
    write(dir, { "staged.txt": "s\n" });
    git(dir, "add", "staged.txt");

    const { supervisor } = env;
    const query = [...special, "sym.lnk", "dir", "staged.txt", "missing.txt"];
    const byHead = await readHeadStates(supervisor, gitCheckout(dir), query);
    assert.deepEqual(byHead, await readHeadStates(supervisor, gitCheckout(dir), query, headOid));
    for (const path of special) {
      assert.equal(byHead.get(path), expectedHead(dir, path, path === "exec.sh" ? "100755" : "100644"));
    }
    assert.equal(byHead.get("sym.lnk"), expectedHead(dir, "sym.lnk", "120000"));
    assert.equal(byHead.get("dir"), HEAD_STATE_ABSENT);
    assert.equal(byHead.get("staged.txt"), HEAD_STATE_ABSENT);
    assert.equal(byHead.get("missing.txt"), HEAD_STATE_ABSENT);

    const index = await readIndexStates(supervisor, gitCheckout(dir), query);
    assert.equal(index.get("staged.txt"), `100644:${git(dir, "rev-parse", "--verify", ":0:staged.txt").trim()}`);
    for (const path of [...special, "sym.lnk"]) {
      if (path === "conflict.txt") {
        assert.equal(index.has(path), false, "unmerged path must stay unknown, never absent");
      } else {
        assert.equal(index.get(path), byHead.get(path));
      }
    }
    assert.equal(index.get("dir"), HEAD_STATE_ABSENT);
    assert.equal(index.get("missing.txt"), HEAD_STATE_ABSENT);

    assert.equal(
      (await readHeadStates(supervisor, gitCheckout(wt), ["wt-only.txt"])).get("wt-only.txt"),
      expectedHead(wt, "wt-only.txt"),
    );
    assert.equal(
      (await readHeadStates(supervisor, gitCheckout(dir), ["wt-only.txt"])).get("wt-only.txt"),
      HEAD_STATE_ABSENT,
    );
  });

  test("distinguishes unborn/orphan HEAD from corrupt refs, missing objects/trees, detached errors, and checkout swaps", async (t) => {
    const env = createGitTestEnv(t);
    const { supervisor } = env;

    const unborn = env.initRepo();
    assert.equal((await readHeadStates(supervisor, gitCheckout(unborn), ["a.txt"])).get("a.txt"), HEAD_STATE_ABSENT);

    const orphan = env.initRepo();
    write(orphan, { "a.txt": "1\n" });
    git(orphan, "add", ".");
    git(orphan, "commit", "-qm", "init");
    git(orphan, "checkout", "-q", "--orphan", "fresh");
    assert.equal((await readHeadStates(supervisor, gitCheckout(orphan), ["a.txt"])).get("a.txt"), HEAD_STATE_ABSENT);

    const cases: Array<() => string> = [
      () => {
        const d = env.initRepo();
        writeFileSync(join(d, ".git/refs/heads/main"), "not-a-sha\n");
        return d;
      },
      () => {
        const d = env.initRepo();
        writeFileSync(join(d, ".git/refs/heads/main"), `${"1".repeat(40)}\n`);
        return d;
      },
      () => {
        const d = env.initRepo();
        writeFileSync(join(d, ".git/HEAD"), `${"2".repeat(40)}\n`);
        return d;
      },
      () => {
        const d = env.initRepo();
        write(d, { "a.txt": "1\n" });
        git(d, "add", ".");
        git(d, "commit", "-qm", "init");
        const tree = git(d, "rev-parse", "HEAD^{tree}").trim();
        rmSync(join(d, ".git/objects", tree.slice(0, 2), tree.slice(2)));
        return d;
      },
    ];
    for (const makeBroken of cases) {
      await assert.rejects(readHeadStates(supervisor, gitCheckout(makeBroken()), ["a.txt"]));
    }

    const id = gitCheckout(unborn);
    await assert.rejects(
      readHeadStates(supervisor, { ...id, root: { ...id.root, ino: "0" } }, ["a.txt"]),
      /checkout changed/,
    );
    await assert.rejects(readHeadStates(supervisor, id, ["../escape.txt"]));
  });

  test("batches deduplicated paths into bounded Git invocations instead of spawning per file", async (t) => {
    const env = createGitTestEnv(t);
    const dir = env.initRepo();
    write(dir, { "f000.txt": "ok\n" });
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init");

    const { supervisor } = env;
    const batches: string[][] = [];
    const origRun = supervisor.run.bind(supervisor);
    const run = t.mock.method(supervisor, "run", (req: Parameters<typeof origRun>[0]) => {
      if (req.args?.includes("ls-tree")) {
        const sep = req.args.indexOf("--");
        if (sep >= 0) batches.push(req.args.slice(sep + 1));
      }
      return origRun(req);
    });

    const paths = Array.from({ length: 250 }, (_, i) => `f${String(i).padStart(3, "0")}.txt`);
    const states = await readHeadStates(supervisor, gitCheckout(dir), [...paths, ...paths]);
    assert.equal(states.size, paths.length);
    assert.equal(states.get("f000.txt"), expectedHead(dir, "f000.txt"));
    assert.equal(states.get(paths.at(-1)!), HEAD_STATE_ABSENT);

    const queried = batches.flat();
    assert.equal(queried.length, paths.length, "duplicate paths must be queried once");
    assert.deepEqual(new Set(queried), new Set(paths));
    assert.ok(run.mock.callCount() <= 3, "resolve HEAD once for both batches of short paths");
    assert.ok(batches.every((batch) => batch.length <= 200));
  });
});
